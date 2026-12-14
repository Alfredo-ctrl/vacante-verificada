# Vacante Verificada

Cobro y confirmación de vacantes para bolsas de trabajo de estudiantes.

La empresa registra su vacante y paga la publicación con un QR de CoDi
generado con el API de pey. Mientras no pague, la vacante no aparece en el
tablero. Cuando pey confirma el pago por webhook, se publica sola con su
folio. Al estudiante no se le cobra nada.

Lo armé porque antes llevaba una bolsa de trabajo en una escuela técnica de
Nuevo León y todo era a mano: cobrar por transferencia, revisar capturas y
checar qué empresas sí existían. Esto automatiza esa parte: el pago
confirmado es la prueba de que hay una empresa real detrás.

## Cómo correrlo

Solo necesita Node.js 18 o más nuevo. No usa paquetes externos, no hay que
instalar nada.

```bash
node server.js
```

Abre `http://localhost:3000`. Si no pones `PEY_API_KEY`, arranca en modo
demo: el tablero trae vacantes de ejemplo marcadas como tales y puedes
simular la confirmación del pago con un botón, para probar el flujo sin
llave real.

Con Node 20+ puedes cargar un `.env` local directo:

```bash
node --env-file=.env server.js
```

Las vacantes se guardan en `data/vacantes.json` y los webhooks recibidos en
`data/eventos.json`. Se crean solos al arrancar.

## Variables de entorno

- `PEY_API_KEY`: llave de pey para cobrar con CoDi de verdad. Si falta,
  entra en modo demo.
- `PEY_API_BASE`: URL base del API de pey (por defecto `https://api.pey.mx`).
- `PEY_WEBHOOK_SECRET`: secreto que muestra el portal de pey al registrar el
  webhook (empieza con `whsec_`). Con él se revisa la firma de cada aviso.
- `PRECIO_PUBLICACION`: lo que cuesta publicar una vacante en MXN (por
  defecto `0.01`, para que la prueba cueste un centavo).
- `PORT`: puerto donde escucha el servidor (por defecto `3000`).
- `SIN_SEMILLA`: con `1` el tablero arranca sin las vacantes de ejemplo.

## Cómo se conecta con pey

Al registrar una vacante se crea el cobro con `POST /codi/qr`, mandando el
monto, el concepto y en `metadata` el id de la vacante. La respuesta trae el
QR que se le muestra a la empresa; dura una hora.

En el portal de pey se registra esta URL para las notificaciones:

```text
POST https://tu-dominio/webhooks/pey
```

Cuando llega el evento `codi.qr.payment_received`, el servidor revisa la
firma (Standard Webhooks), checa que el monto cuadre, le pone folio a la
vacante y la sube al tablero. Si el webhook se tarda, también consulta las
transacciones del QR en `GET /transaction/codi/qr/{id}` mientras la página
espera la confirmación.

## Pruebas

```bash
node pruebas.js
```

Levanta un pey falso en localhost y prueba el flujo completo: crear la
vacante, que sin pagar no salga en el tablero, webhook con firma mala y con
firma buena, folio sin duplicar y el respaldo por consulta.
