// Pruebas del flujo completo con un pey falso en localhost.
// Correr: node pruebas.js
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PUERTO_APP = 3210;
const PUERTO_PEY = 3211;
const SECRETO = "whsec_" + Buffer.from("clave-de-prueba-para-firmar").toString("base64");

let fallas = 0;
function revisar(nombre, condicion) {
  console.log((condicion ? "ok   " : "FALLA") + " " + nombre);
  if (!condicion) fallas++;
}

// pey falso: crea QR y responde transacciones según el estado que le digamos
let transaccionPagada = false;
const peyFalso = http.createServer((req, res) => {
  let cuerpo = "";
  req.on("data", (c) => (cuerpo += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/codi/qr") {
      const datos = JSON.parse(cuerpo || "{}");
      revisar("pey recibe metadata con vacante_id", Boolean(datos.metadata && datos.metadata.vacante_id));
      revisar("pey recibe monto 0.01", datos.amount === 0.01);
      res.end(JSON.stringify({ id: "qr_prueba_1", qrString: "CODI-PRUEBA", qrImage: null }));
    } else if (req.method === "GET" && req.url.startsWith("/transaction/codi/qr/")) {
      res.end(JSON.stringify(transaccionPagada
        ? [{ status: "PAID", amount: 0.01, transactionId: "tx_1", datePaid: new Date().toISOString() }]
        : []));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
});

function firmar(cuerpo) {
  const id = "msg_prueba";
  const ts = String(Math.floor(Date.now() / 1000));
  const clave = Buffer.from(SECRETO.replace(/^whsec_/, ""), "base64");
  const firma = crypto.createHmac("sha256", clave).update(`${id}.${ts}.${cuerpo}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": "v1," + firma };
}

async function pedir(ruta, opciones = {}) {
  const resp = await fetch(`http://localhost:${PUERTO_APP}${ruta}`, opciones);
  const texto = await resp.text();
  let datos = null;
  try { datos = JSON.parse(texto); } catch { /* html */ }
  return { status: resp.status, datos, texto };
}

async function main() {
  await new Promise((r) => peyFalso.listen(PUERTO_PEY, r));

  // Copia temporal de la app para no tocar los datos reales
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vv-pruebas-"));
  fs.cpSync(__dirname, tmp, { recursive: true, filter: (src) => !src.includes(`${path.sep}data`) });
  fs.mkdirSync(path.join(tmp, "data"), { recursive: true });

  const app = spawn("node", ["server.js"], {
    cwd: tmp,
    env: {
      ...process.env,
      PORT: String(PUERTO_APP),
      PEY_API_KEY: "llave-de-prueba",
      PEY_API_BASE: `http://localhost:${PUERTO_PEY}`,
      PEY_WEBHOOK_SECRET: SECRETO,
      PRECIO_PUBLICACION: "0.01",
    },
    stdio: "ignore",
  });

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const r = await pedir("/api/estado");
        if (r.status === 200) break;
      } catch { /* todavía no arranca */ }
      await new Promise((r) => setTimeout(r, 100));
    }

    const portada = await pedir("/");
    revisar("la portada carga", portada.status === 200 && portada.texto.includes("Vacante Verificada"));

    const tablero0 = await pedir("/api/vacantes");
    revisar("el tablero arranca con ejemplos marcados", tablero0.datos.length >= 5 && tablero0.datos.every((v) => v.ejemplo));

    const creada = await pedir("/api/vacantes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ empresa: "Taller de prueba", puesto: "Ayudante", ciudad: "Juárez", sueldo: 10000, descripcion: "Prueba" }),
    });
    revisar("se crea la vacante pendiente con QR", creada.status === 201 && creada.datos.estado === "pendiente_pago" && creada.datos.qr_string === "CODI-PRUEBA");
    revisar("el cobro trae hora de vencimiento", Boolean(creada.datos.cobro_expira_en));
    const id = creada.datos.id;

    const tablero1 = await pedir("/api/vacantes");
    revisar("sin pagar no sale en el tablero", !tablero1.datos.some((v) => v.id === id));

    const payload = JSON.stringify({
      type: "codi.qr.payment_received",
      codiQrId: "qr_prueba_1",
      amount: 0.01,
      transactionId: "tx_1",
      datePaid: new Date().toISOString(),
      metadata: { vacante_id: id },
    });

    const firmaMala = await pedir("/webhooks/pey", {
      method: "POST",
      headers: { "Content-Type": "application/json", "webhook-id": "x", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,firmafalsa" },
      body: payload,
    });
    revisar("webhook con firma mala se rechaza (401)", firmaMala.status === 401);

    const estado1 = await pedir(`/api/vacantes/${id}`);
    revisar("con firma mala sigue pendiente", estado1.datos.estado === "pendiente_pago");

    const firmaBuena = await pedir("/webhooks/pey", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...firmar(payload) },
      body: payload,
    });
    revisar("webhook con firma buena se acepta", firmaBuena.status === 200);

    const estado2 = await pedir(`/api/vacantes/${id}`);
    revisar("queda publicada con folio", estado2.datos.estado === "publicada" && /^VV-\d{6}$/.test(estado2.datos.folio));

    const repetido = await pedir("/webhooks/pey", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...firmar(payload) },
      body: payload,
    });
    const estado3 = await pedir(`/api/vacantes/${id}`);
    revisar("webhook repetido no duplica folio", repetido.status === 200 && estado3.datos.folio === estado2.datos.folio);

    const tablero2 = await pedir("/api/vacantes");
    revisar("ya sale en el tablero", tablero2.datos.some((v) => v.id === id));

    // Respaldo por consulta: otra vacante, sin webhook, pey dice PAID
    const creada2 = await pedir("/api/vacantes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ empresa: "Otro taller", puesto: "Capturista", ciudad: "Apodaca" }),
    });
    transaccionPagada = true;
    const estado4 = await pedir(`/api/vacantes/${creada2.datos.id}`);
    revisar("respaldo por consulta publica si pey ya cobró", estado4.datos.estado === "publicada");

    const invalida = await pedir("/api/vacantes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ empresa: "", puesto: "" }),
    });
    revisar("sin empresa ni puesto da error claro", invalida.status === 400);
  } finally {
    app.kill();
    peyFalso.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(fallas === 0 ? "\nTodo pasó." : `\n${fallas} prueba(s) fallaron.`);
  process.exit(fallas === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
