const path = require("node:path");
const { createRequestHandler } = require("../server");
const { loadEnvFile, connectMongo } = require("../db");

// Load env from project root for local/dev contexts; on Vercel env vars are injected.
loadEnvFile(path.join(__dirname, "..", ".env"));
loadEnvFile();

const mongoUri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || "finanzx";
const configured = Boolean(mongoUri && String(mongoUri).trim());

let cachedState = {
  configured,
  store: null,
  error: configured ? "Conectando a MongoDB..." : "MONGODB_URI no está configurada."
};
let connectingPromise = null;

async function getStoreState() {
  if (cachedState.store) return cachedState;
  if (!configured) return cachedState;
  if (!connectingPromise) {
    connectingPromise = connectMongo({ uri: mongoUri, dbName })
      .then((result) => {
        cachedState = { configured: true, store: result.store, dbName: result.dbName, error: null };
        return cachedState;
      })
      .catch((error) => {
        console.error("No se pudo conectar a MongoDB:", error.message);
        cachedState = { configured: true, store: null, error: error.message };
        return cachedState;
      })
      .finally(() => {
        connectingPromise = null;
      });
  }
  return connectingPromise;
}

const handler = createRequestHandler({ getStoreState });

module.exports = async function apiHandler(req, res) {
  try {
    return await handler(req, res);
  } catch (error) {
    console.error('API handler error:', error && (error.stack || error.message || error));
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Error interno en la función API.', detail: String((error && error.message) || error) }));
    }
  }
};
