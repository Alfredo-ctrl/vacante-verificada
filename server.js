const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, "data");
const VACANTES_FILE = path.join(DATA_DIR, "vacantes.json");
const EVENTOS_FILE = path.join(DATA_DIR, "eventos.json");
const INDEX_FILE = path.join(__dirname, "public", "index.html");
const MAX_BODY_BYTES = 64 * 1024;
const CONSULTA_COOLDOWN_MS = 5000;
const WEBHOOK_TOLERANCIA_SEG = 300;
const ultimaConsultaPorVacante = new Map();

function getPrecio() {
  const val = process.env.PRECIO_PUBLICACION;
  return val && val.trim() ? val.trim() : "0.01";
}

function getPeyBaseUrl() {
  const val = process.env.PEY_API_BASE;
  const base = val && val.trim() ? val.trim() : "https://api.pey.mx";
  return base.replace(/\/+$/, "");
}

function tienePey() {
  return Boolean(process.env.PEY_API_KEY && process.env.PEY_API_KEY.trim());
}

// Vacantes de ejemplo para que el tablero no arranque vacío en la demo.
// Van marcadas con ejemplo:true y la página las señala como tales.
function vacantesSemilla() {
  const ahora = Date.now();
  const hace = (horas) => new Date(ahora - horas * 3600 * 1000).toISOString();
  const base = [
    ["Taller Hermanos Treviño", "Ayudante de mecánico", "Guadalupe", 10500,
      "Lunes a sábado de 8 a 5. Se aprende frenos, suspensión y afinación. No se pide experiencia, sí ganas de trabajar.", 5, "VV-418207"],
    ["Refaccionaria El Puente", "Capturista de almacén", "Juárez", 9800,
      "Captura de entradas y salidas en Excel, conteo de inventario los viernes. Horario de 9 a 6.", 26, "VV-392114"],
    ["Soldaduras y Estructuras Rangel", "Ayudante de soldador", "Apodaca", 12000,
      "Apoyo en taller de estructuras metálicas. Se da equipo de protección. Turno de día.", 49, "VV-377540"],
    ["Clínica Dental Sonríe", "Recepcionista", "San Nicolás de los Garza", 9000,
      "Atención a pacientes, agenda de citas y cobro en caja. Medio tiempo por las tardes, ideal para estudiante.", 73, "VV-351982"],
    ["Panadería La Espiga de Oro", "Ayudante de producción", "Monterrey", 9200,
      "Apoyo en horneado y empaque. Entrada a las 5 de la mañana, salida a la 1. Transporte de la zona centro.", 96, "VV-330671"],
    ["Torno y Maquinados del Norte", "Practicante de maquinado CNC", "Santa Catarina", 8000,
      "Prácticas para estudiantes de técnico en máquinas y herramientas. Apoyo económico mensual y constancia.", 121, "VV-314258"],
  ];
  return base.map(([empresa, puesto, ciudad, sueldo, descripcion, horas, folio], i) => ({
    id: `ejemplo${i + 1}`,
    folio,
    estado: "publicada",
    empresa,
    puesto,
    ciudad,
    sueldo,
    descripcion,
    monto: getPrecio(),
    concepto: "Publicación verificada",
    num_ref: null,
    cobro_id: null,
    qr_string: null,
    qr_imagen: null,
    cobro_error: null,
    transaction_id: null,
    ejemplo: true,
    creada_en: hace(horas + 1),
    publicada_en: hace(horas),
  }));
}

function asegurarDatos() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(VACANTES_FILE)) {
    const semilla = process.env.SIN_SEMILLA === "1" ? [] : vacantesSemilla();
    fs.writeFileSync(VACANTES_FILE, JSON.stringify(semilla, null, 2) + "\n", "utf8");
  }
}

function leerJsonArray(filePath) {
  asegurarDatos();
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function guardarJsonArray(filePath, items) {
  asegurarDatos();
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function generarId() {
  return crypto.randomBytes(4).toString("hex");
}

function generarFolio() {
  const num = crypto.randomInt(100000, 1000000);
  return `VV-${num}`;
}

function derivarNumRef(id) {
  const num = parseInt(String(id).slice(-6), 16);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return (num % 9999999) + 1;
}

function responderJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function leerBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let terminado = false;

    req.on("data", (chunk) => {
      if (terminado) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        terminado = true;
        const err = new Error("Payload demasiado grande");
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (terminado) return;
      const rawBuffer = Buffer.concat(chunks);
      const raw = rawBuffer.toString("utf8");
      if (!raw.trim()) {
        const err = new Error("JSON vacío");
        err.status = 400;
        reject(err);
        return;
      }
      try {
        const json = JSON.parse(raw);
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          const err = new Error("Se esperaba un objeto JSON");
          err.status = 400;
          reject(err);
          return;
        }
        resolve({ rawBuffer, raw, json });
      } catch {
        const err = new Error("JSON inválido");
        err.status = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (!terminado) reject(err);
    });
  });
}

// Crea el QR CoDi en pey (POST /codi/qr).
async function crearCobroPey(vacante) {
  const apiKey = process.env.PEY_API_KEY.trim();
  const endpoint = `${getPeyBaseUrl()}/codi/qr`;
  const amount = parseFloat(vacante.monto);

  const payload = {
    amount: Number.isFinite(amount) ? amount : 0.01,
    concept: "Publicación verificada",
    expiration: 3600,
    numRef: String(vacante.num_ref),
    generateImage: true,
    metadata: {
      vacante_id: vacante.id,
    },
  };

  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });

  const texto = await resp.text();
  let data = {};
  try {
    data = texto ? JSON.parse(texto) : {};
  } catch {
    data = { raw: texto };
  }

  if (!resp.ok) {
    const msg =
      data.message ||
      (data.error && typeof data.error === "object" ? data.error.message : data.error) ||
      (Array.isArray(data.errors) ? data.errors.map((e) => e.message || e).join(", ") : null) ||
      `Error HTTP ${resp.status} de pey`;
    console.error(`pey /codi/qr respondió ${resp.status}: ${msg}`);
    throw new Error(msg);
  }

  return {
    cobro_id: data.id || null,
    qr_string: data.qrString || null,
    qr_imagen: data.qrImage ?? null,
  };
}

// Consulta transacciones del QR CoDi por si el webhook no llegó a tiempo.
async function consultarCobroPey(cobroId) {
  const apiKey = process.env.PEY_API_KEY.trim();
  const endpoint = `${getPeyBaseUrl()}/transaction/codi/qr/${encodeURIComponent(cobroId)}`;

  const resp = await fetch(endpoint, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(5000),
  });

  if (!resp.ok) return [];
  const data = await resp.json();
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  if (data && Array.isArray(data.data)) return data.data;
  return [];
}

function vistaPublica(v) {
  return {
    id: v.id,
    folio: v.folio,
    empresa: v.empresa,
    puesto: v.puesto,
    ciudad: v.ciudad,
    sueldo: v.sueldo,
    descripcion: v.descripcion,
    ejemplo: Boolean(v.ejemplo),
    creada_en: v.creada_en,
    publicada_en: v.publicada_en,
  };
}

function vistaEstado(v) {
  return {
    id: v.id,
    folio: v.folio,
    estado: v.estado,
    empresa: v.empresa,
    puesto: v.puesto,
    ciudad: v.ciudad,
    sueldo: v.sueldo,
    descripcion: v.descripcion,
    monto: v.monto,
    concepto: v.concepto,
    num_ref: v.num_ref || null,
    cobro_id: v.cobro_id || null,
    qr_string: v.qr_string || null,
    qr_imagen: v.qr_imagen ?? null,
    cobro_error: v.cobro_error || null,
    cobro_expira_en: v.cobro_expira_en || null,
    transaction_id: v.transaction_id || null,
    creada_en: v.creada_en,
    publicada_en: v.publicada_en,
  };
}

// Verifica firma Standard Webhooks: HMAC-SHA256 base64 sobre "${id}.${timestamp}.${rawBody}".
function verificarFirmaWebhook(rawBuffer, headers) {
  const secret = process.env.PEY_WEBHOOK_SECRET;
  if (!secret || !secret.trim()) {
    return { valida: true, estado: "sin verificar" };
  }

  const webhookId = headers["webhook-id"];
  const webhookTimestamp = headers["webhook-timestamp"];
  const webhookSignature = headers["webhook-signature"];

  if (
    typeof webhookId !== "string" || !webhookId.trim() ||
    typeof webhookTimestamp !== "string" || !webhookTimestamp.trim() ||
    typeof webhookSignature !== "string" || !webhookSignature.trim()
  ) {
    return { valida: false, estado: "rechazado" };
  }

  const ts = Number(webhookTimestamp.trim());
  if (!Number.isFinite(ts)) {
    return { valida: false, estado: "rechazado" };
  }

  const ahoraSeg = Math.floor(Date.now() / 1000);
  if (Math.abs(ahoraSeg - ts) > WEBHOOK_TOLERANCIA_SEG) {
    return { valida: false, estado: "rechazado" };
  }

  const claveRaw = secret.trim().replace(/^whsec_/, "");
  const clave = Buffer.from(claveRaw, "base64");
  if (clave.length === 0) {
    return { valida: false, estado: "rechazado" };
  }

  const esperada = crypto
    .createHmac("sha256", clave)
    .update(`${webhookId.trim()}.${webhookTimestamp.trim()}.`, "utf8")
    .update(rawBuffer)
    .digest("base64");
  const bufEsperada = Buffer.from(esperada, "utf8");

  const entradas = webhookSignature.trim().split(/\s+/);
  for (const entrada of entradas) {
    const idx = entrada.indexOf(",");
    if (idx === -1) continue;
    const version = entrada.slice(0, idx);
    const firma = entrada.slice(idx + 1);
    if (version !== "v1" || !firma) continue;

    const bufRecibida = Buffer.from(firma, "utf8");
    if (bufRecibida.length === bufEsperada.length && crypto.timingSafeEqual(bufRecibida, bufEsperada)) {
      return { valida: true, estado: "valida" };
    }
  }

  return { valida: false, estado: "rechazado" };
}

function buscarVacanteParaPago(vacantes, vacanteIdMeta, codiQrId) {
  if (vacanteIdMeta !== undefined && vacanteIdMeta !== null && String(vacanteIdMeta).trim()) {
    const porId = vacantes.find((v) => v.id === String(vacanteIdMeta).trim());
    if (porId) return porId;
  }
  if (codiQrId !== undefined && codiQrId !== null && String(codiQrId).trim()) {
    return vacantes.find((v) => v.cobro_id && String(v.cobro_id) === String(codiQrId).trim()) || null;
  }
  return null;
}

function publicarVacante(vacante, confirmacionResumen) {
  if (vacante.estado !== "publicada") {
    vacante.estado = "publicada";
    vacante.folio = vacante.folio || generarFolio();
    vacante.publicada_en = vacante.publicada_en || new Date().toISOString();
  }
  if (confirmacionResumen) {
    if (confirmacionResumen.transaction_id) {
      vacante.transaction_id = confirmacionResumen.transaction_id;
    }
    vacante.confirmacion = confirmacionResumen;
  }
}

async function handleCrearVacante(req, res) {
  let body;
  try {
    ({ json: body } = await leerBody(req));
  } catch (err) {
    return responderJson(res, err.status || 400, { error: err.message });
  }

  const empresa = typeof body.empresa === "string" ? body.empresa.trim() : "";
  const puesto = typeof body.puesto === "string" ? body.puesto.trim() : "";
  const ciudad = typeof body.ciudad === "string" ? body.ciudad.trim() : "";
  const descripcion = typeof body.descripcion === "string" ? body.descripcion.trim() : "";

  if (!empresa) {
    return responderJson(res, 400, { error: "El campo empresa es obligatorio" });
  }
  if (!puesto) {
    return responderJson(res, 400, { error: "El campo puesto es obligatorio" });
  }

  let sueldo = null;
  if (body.sueldo !== undefined && body.sueldo !== null && body.sueldo !== "") {
    const num = Number(body.sueldo);
    if (!Number.isFinite(num) || num < 0 || num > 500000) {
      return responderJson(res, 400, { error: "Revisa el sueldo: parece que se fue un cero de más." });
    }
    sueldo = num;
  }

  const id = generarId();
  const monto = getPrecio();
  const vacante = {
    id,
    folio: null,
    estado: "pendiente_pago",
    empresa: empresa.slice(0, 120),
    puesto: puesto.slice(0, 120),
    ciudad: ciudad.slice(0, 80),
    sueldo,
    descripcion: descripcion.slice(0, 500),
    monto,
    concepto: "Publicación verificada",
    num_ref: derivarNumRef(id),
    cobro_id: null,
    qr_string: null,
    qr_imagen: null,
    cobro_error: null,
    cobro_expira_en: new Date(Date.now() + 3600 * 1000).toISOString(),
    transaction_id: null,
    creada_en: new Date().toISOString(),
    publicada_en: null,
  };

  const modoPey = tienePey();

  if (modoPey) {
    try {
      const cobro = await crearCobroPey(vacante);
      vacante.cobro_id = cobro.cobro_id;
      vacante.qr_string = cobro.qr_string;
      vacante.qr_imagen = cobro.qr_imagen;
    } catch (err) {
      vacante.cobro_error = err.message || "No se pudo generar el cobro en pey";
      console.error(`[cobro] error al crear cobro para ${vacante.id}: ${vacante.cobro_error}`);
    }
  }

  const vacantes = leerJsonArray(VACANTES_FILE);
  vacantes.push(vacante);
  guardarJsonArray(VACANTES_FILE, vacantes);

  console.log(`[vacante] creada ${vacante.id} (${vacante.empresa} - ${vacante.puesto}) modo=${modoPey ? "pey" : "demo"}`);

  return responderJson(res, 201, {
    ...vistaEstado(vacante),
    demo: !modoPey,
  });
}

// Si pey falló al crear el cobro, la empresa puede pedir otro QR sin
// registrar la vacante otra vez.
async function handleReintentarCobro(req, res, id) {
  if (!tienePey()) {
    return responderJson(res, 404, { error: "Endpoint no disponible en modo demo" });
  }
  const vacantes = leerJsonArray(VACANTES_FILE);
  const vacante = vacantes.find((v) => v.id === id);
  if (!vacante) {
    return responderJson(res, 404, { error: "Vacante no encontrada" });
  }
  if (vacante.estado === "publicada") {
    return responderJson(res, 200, { ...vistaEstado(vacante), demo: false });
  }
  try {
    const cobro = await crearCobroPey(vacante);
    vacante.cobro_id = cobro.cobro_id;
    vacante.qr_string = cobro.qr_string;
    vacante.qr_imagen = cobro.qr_imagen;
    vacante.cobro_error = null;
    vacante.cobro_expira_en = new Date(Date.now() + 3600 * 1000).toISOString();
  } catch (err) {
    vacante.cobro_error = err.message || "No se pudo generar el cobro en pey";
    console.error(`[cobro] reintento falló para ${vacante.id}: ${vacante.cobro_error}`);
  }
  guardarJsonArray(VACANTES_FILE, vacantes);
  return responderJson(res, 200, { ...vistaEstado(vacante), demo: false });
}

function handleConfirmarDemo(req, res, id) {
  if (tienePey()) {
    return responderJson(res, 404, { error: "Endpoint no disponible con llave real" });
  }

  const vacantes = leerJsonArray(VACANTES_FILE);
  const vacante = vacantes.find((v) => v.id === id);
  if (!vacante) {
    return responderJson(res, 404, { error: "Vacante no encontrada" });
  }

  publicarVacante(vacante, {
    origen: "demo",
    confirmada_en: new Date().toISOString(),
  });
  guardarJsonArray(VACANTES_FILE, vacantes);

  console.log(`[demo] vacante ${vacante.id} publicada con folio ${vacante.folio}`);
  return responderJson(res, 200, { ...vistaEstado(vacante), demo: true });
}

async function handleWebhookPey(req, res) {
  let rawBuffer;
  let payload;
  try {
    ({ rawBuffer, json: payload } = await leerBody(req));
  } catch (err) {
    return responderJson(res, err.status || 400, { error: err.message });
  }

  const firma = verificarFirmaWebhook(rawBuffer, req.headers);
  if (!firma.valida) {
    const eventos = leerJsonArray(EVENTOS_FILE);
    eventos.push({
      recibido_en: new Date().toISOString(),
      firma_estado: firma.estado,
      rechazado: true,
      encontrada: false,
      nota: "Firma inválida rechazada",
      payload,
    });
    guardarJsonArray(EVENTOS_FILE, eventos);
    console.warn("[webhook] firma inválida rechazada");
    return responderJson(res, 401, { error: "Firma inválida" });
  }

  const tipo = typeof payload.type === "string" ? payload.type : "";
  const codiQrId = payload.codiQrId || null;
  const vacanteIdMeta =
    payload.metadata && typeof payload.metadata === "object" ? payload.metadata.vacante_id : null;

  const vacantes = leerJsonArray(VACANTES_FILE);
  const vacante = buscarVacanteParaPago(vacantes, vacanteIdMeta, codiQrId);
  const tiposConfirmados = new Set(["codi.qr.payment_received", "codi.pn.payment_received"]);

  let nota = "Evento registrado";

  if (!vacante) {
    nota = "Vacante no encontrada para las referencias recibidas";
  } else if (vacante.estado === "publicada") {
    nota = `Vacante ${vacante.id} ya estaba publicada`;
  } else if (tiposConfirmados.has(tipo)) {
    const montoPagado = Number(payload.amount);
    const precioEsperado = parseFloat(vacante.monto || getPrecio());

    if (Number.isFinite(montoPagado) && Number.isFinite(precioEsperado) && montoPagado >= precioEsperado) {
      publicarVacante(vacante, {
        fuente: "webhook",
        tipo_evento: tipo,
        cobro_id: codiQrId || vacante.cobro_id || null,
        transaction_id: payload.transactionId || null,
        amount: montoPagado,
        confirmada_en: payload.datePaid || new Date().toISOString(),
      });
      guardarJsonArray(VACANTES_FILE, vacantes);
      ultimaConsultaPorVacante.delete(vacante.id);
      nota = `Vacante ${vacante.id} publicada (${vacante.folio})`;
      console.log(`[webhook] ${nota}`);
    } else {
      nota = `Monto insuficiente o inválido para vacante ${vacante.id}`;
    }
  } else {
    nota = `Evento ${tipo || "desconocido"} ignorado para vacante ${vacante.id}`;
  }

  const eventos = leerJsonArray(EVENTOS_FILE);
  eventos.push({
    recibido_en: new Date().toISOString(),
    firma_estado: firma.estado,
    encontrada: Boolean(vacante),
    vacante_id: vacante ? vacante.id : null,
    nota,
    payload,
  });
  guardarJsonArray(EVENTOS_FILE, eventos);

  return responderJson(res, 200, { ok: true });
}

function handleListarVacantes(res) {
  const vacantes = leerJsonArray(VACANTES_FILE);
  const publicadas = vacantes
    .filter((v) => v.estado === "publicada")
    .sort((a, b) => {
      const fa = a.publicada_en || a.creada_en || "";
      const fb = b.publicada_en || b.creada_en || "";
      return fb.localeCompare(fa);
    })
    .map(vistaPublica);

  return responderJson(res, 200, publicadas);
}

async function handleEstadoVacante(res, id) {
  let vacantes = leerJsonArray(VACANTES_FILE);
  let vacante = vacantes.find((v) => v.id === id);
  if (!vacante) {
    return responderJson(res, 404, { error: "Vacante no encontrada" });
  }

  if (vacante.estado !== "publicada" && tienePey() && vacante.cobro_id) {
    const ahora = Date.now();
    const ultima = ultimaConsultaPorVacante.get(vacante.id) || 0;

    if (ahora - ultima >= CONSULTA_COOLDOWN_MS) {
      ultimaConsultaPorVacante.set(vacante.id, ahora);
      try {
        const items = await consultarCobroPey(vacante.cobro_id);
        const precioEsperado = parseFloat(vacante.monto || getPrecio());
        const pagado = items.find(
          (item) =>
            item &&
            item.status === "PAID" &&
            Number.isFinite(Number(item.amount)) &&
            Number(item.amount) >= precioEsperado
        );

        if (pagado) {
          vacantes = leerJsonArray(VACANTES_FILE);
          const actual = vacantes.find((v) => v.id === id);
          if (actual) {
            if (actual.estado !== "publicada") {
              publicarVacante(actual, {
                fuente: "consulta",
                cobro_id: actual.cobro_id,
                transaction_id: pagado.transactionId || pagado.id || null,
                amount: Number(pagado.amount),
                confirmada_en: pagado.datePaid || new Date().toISOString(),
              });
              guardarJsonArray(VACANTES_FILE, vacantes);
              console.log(`[consulta] vacante ${actual.id} publicada (${actual.folio})`);
            }
            ultimaConsultaPorVacante.delete(actual.id);
            vacante = actual;
          }
        }
      } catch {
        // Si falla la consulta a pey, devolvemos el estado guardado sin romper el polling
      }
    }
  }

  return responderJson(res, 200, { ...vistaEstado(vacante), demo: !tienePey() });
}

function handleIndex(res) {
  fs.readFile(INDEX_FILE, "utf8", (err, html) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("No se pudo cargar la página");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const method = req.method;

  try {
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return handleIndex(res);
    }

    if (method === "GET" && pathname === "/api/estado") {
      return responderJson(res, 200, {
        ok: true,
        modo: tienePey() ? "pey" : "demo",
        precio: getPrecio(),
      });
    }

    if (method === "GET" && pathname === "/api/vacantes") {
      return handleListarVacantes(res);
    }

    if (method === "POST" && pathname === "/api/vacantes") {
      return await handleCrearVacante(req, res);
    }

    const matchReintento = pathname.match(/^\/api\/vacantes\/([a-zA-Z0-9_-]+)\/reintentar-cobro$/);
    if (method === "POST" && matchReintento) {
      return await handleReintentarCobro(req, res, matchReintento[1]);
    }

    const matchDemo = pathname.match(/^\/api\/vacantes\/([a-zA-Z0-9_-]+)\/confirmar-demo$/);
    if (method === "POST" && matchDemo) {
      return handleConfirmarDemo(req, res, matchDemo[1]);
    }

    const matchVacante = pathname.match(/^\/api\/vacantes\/([a-zA-Z0-9_-]+)$/);
    if (method === "GET" && matchVacante) {
      return await handleEstadoVacante(res, matchVacante[1]);
    }

    if (method === "POST" && pathname === "/webhooks/pey") {
      return await handleWebhookPey(req, res);
    }

    return responderJson(res, 404, { error: "Ruta no encontrada" });
  } catch (err) {
    console.error(`[error] ${method} ${pathname}:`, err.message);
    return responderJson(res, 500, { error: "Error interno del servidor" });
  }
});

asegurarDatos();

server.listen(PORT, () => {
  console.log(`Vacante Verificada escuchando en http://localhost:${PORT} (modo ${tienePey() ? "pey" : "demo"})`);
});
