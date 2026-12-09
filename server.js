const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const auth = require("./auth");
const { loadEnvFile, connectMongo } = require("./db");

const root = __dirname;
const MAX_BODY_BYTES = 1024 * 1024;
const STATIC_ALLOWLIST = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/styles.css", "styles.css"],
  ["/client.js", "client.js"],
  ["/sw.js", "sw.js"],
  ["/manifest.webmanifest", "manifest.webmanifest"],
  ["/icon.svg", "icon.svg"]
]);

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function sendJson(response, statusCode, payload, extraHeaders = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...extraHeaders
  });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    if (request.body && typeof request.body === "object" && !Buffer.isBuffer(request.body)) {
      resolve(request.body);
      return;
    }
    if (typeof request.body === "string") {
      try {
        resolve(request.body ? JSON.parse(request.body) : {});
      } catch {
        reject(Object.assign(new Error("JSON inválido."), { statusCode: 400 }));
      }
      return;
    }

    let bytes = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("El cuerpo de la solicitud es demasiado grande."), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("JSON inválido."), { statusCode: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function isValidMonth(value) {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function isValidDate(value) {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value);
}

function sanitizeCommitmentInput(body, { allowMissingId = true } = {}) {
  const title = String(body.title || "").trim().slice(0, 60);
  const amount = Number(body.amount);
  const dueDay = Number(body.dueDay);
  const startMonth = String(body.startMonth || "").trim();
  const mode = String(body.mode || "once");
  const validModes = new Set(["once", "installments", "recurring"]);
  const installments = mode === "installments" ? Number(body.installments) : 1;

  if (!title || !Number.isFinite(amount) || amount <= 0 || !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31
    || !isValidMonth(startMonth) || !validModes.has(mode)
    || (mode === "installments" && (!Number.isInteger(installments) || installments < 2 || installments > 600))) {
    return null;
  }

  const rawId = typeof body.id === "string" ? body.id.trim() : "";
  const id = rawId && rawId.length <= 80 ? rawId : (allowMissingId ? crypto.randomUUID() : "");
  if (!id) return null;

  return { id, title, amount, dueDay, startMonth, mode, installments };
}

function sanitizeMovementInput(body, { allowMissingId = true } = {}) {
  const title = String(body.title || "").trim().slice(0, 60);
  const amount = Number(body.amount);
  const type = String(body.type || "");
  const category = String(body.category || "Otros").trim().slice(0, 40) || "Otros";
  const date = String(body.date || "").trim();

  if (!title || !Number.isFinite(amount) || amount <= 0 || !["expense", "income"].includes(type) || !isValidDate(date)) {
    return null;
  }

  const rawId = typeof body.id === "string" ? body.id.trim() : "";
  const id = rawId && rawId.length <= 120 ? rawId : (allowMissingId ? crypto.randomUUID() : "");
  if (!id) return null;

  const doc = { id, title, amount, type, category, date };
  const commitmentId = typeof body.commitmentId === "string" ? body.commitmentId.trim() : "";
  if (body.source === "commitment" && commitmentId && commitmentId.length <= 80 && isValidMonth(body.commitmentMonth)) {
    doc.source = "commitment";
    doc.commitmentId = commitmentId;
    doc.commitmentMonth = body.commitmentMonth;
  }
  return doc;
}

function isRequestSecure(request) {
  return request.socket.encrypted || request.headers["x-forwarded-proto"] === "https";
}

function sanitizeUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    householdId: user.householdId
  };
}

function createRequestHandler({ getStoreState }) {
  async function authenticate(request, store) {
    const cookies = auth.parseCookies(request.headers.cookie);
    const token = cookies[auth.SESSION_COOKIE];
    if (!token) return null;
    const tokenHash = auth.hashToken(token);
    const session = await store.findSessionByTokenHash(tokenHash);
    if (!session) return null;
    const user = await store.findUserById(session.userId);
    if (!user) return null;
    return { user, tokenHash };
  }

  async function issueSession(request, store, userId) {
    const { token, tokenHash, expiresAt } = auth.createSessionToken();
    await store.createSession({ tokenHash, userId, expiresAt, createdAt: new Date() });
    return auth.formatSessionCookie(token, Math.floor(auth.SESSION_TTL_MS / 1000), isRequestSecure(request));
  }

  return async function handleRequest(request, response) {
    let url;
    try {
      url = new URL(request.url, "http://localhost");
    } catch {
      sendJson(response, 400, { error: "URL inválida." });
      return;
    }

    const pathname = decodeURIComponent(url.pathname);

    if (!pathname.startsWith("/api/")) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, 405, { error: "Método no permitido." });
        return;
      }
      const mapped = STATIC_ALLOWLIST.get(pathname);
      if (!mapped) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found");
        return;
      }
      const filePath = path.join(root, mapped);
      fs.readFile(filePath, (error, content) => {
        if (error) {
          response.writeHead(error.code === "ENOENT" ? 404 : 500);
          response.end("Unable to read file");
          return;
        }
        response.writeHead(200, {
          "Content-Type": CONTENT_TYPES[path.extname(filePath)] || "application/octet-stream",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "same-origin"
        });
        response.end(request.method === "HEAD" ? undefined : content);
      });
      return;
    }

    const state = await getStoreState();

    if (request.method === "GET" && pathname === "/api/health") {
      sendJson(response, 200, {
        ok: true,
        dbConfigured: state.configured,
        dbConnected: Boolean(state.store),
        error: state.error || null
      });
      return;
    }

    if (!state.store) {
      sendJson(response, 503, {
        error: state.error || "La base de datos no está disponible. Intentá de nuevo en unos segundos."
      });
      return;
    }

    const store = state.store;

    try {
      if (request.method === "GET" && pathname === "/api/auth/me") {
        const current = await authenticate(request, store);
        if (!current) {
          sendJson(response, 200, { authenticated: false });
          return;
        }
        const context = await store.getHouseholdContext(current.user.householdId);
        sendJson(response, 200, {
          authenticated: true,
          user: sanitizeUser(current.user),
          household: context ? context.household : null,
          members: context ? context.members : []
        });
        return;
      }

      if (request.method === "POST" && pathname === "/api/auth/register") {
        const body = await readJsonBody(request);
        const name = String(body.name || "").trim().slice(0, 60);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const householdName = String(body.householdName || "").trim().slice(0, 60) || `Hogar de ${name || "FinanzX"}`;

        if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 6) {
          sendJson(response, 400, { error: "Completá nombre, un email válido y una contraseña de al menos 6 caracteres." });
          return;
        }

        const existing = await store.findUserByEmail(email);
        if (existing) {
          sendJson(response, 409, { error: "Ya existe una cuenta registrada con ese email." });
          return;
        }

        const userId = crypto.randomUUID();
        const householdId = crypto.randomUUID();
        const now = new Date();
        const user = {
          id: userId,
          name,
          email,
          passwordHash: auth.hashPassword(password),
          householdId,
          createdAt: now
        };
        const household = {
          id: householdId,
          name: householdName,
          ownerId: userId,
          memberIds: [userId],
          inviteCode: auth.generateInviteCode(),
          createdAt: now
        };

        await store.createUserWithHousehold({ user, household });
        const cookie = await issueSession(request, store, userId);
        sendJson(response, 201, {
          user: sanitizeUser(user),
          household: {
            id: household.id,
            name: household.name,
            inviteCode: household.inviteCode,
            ownerId: household.ownerId
          },
          members: [{ id: user.id, name: user.name, email: user.email }]
        }, { "Set-Cookie": cookie });
        return;
      }

      if (request.method === "POST" && pathname === "/api/auth/login") {
        const body = await readJsonBody(request);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const user = await store.findUserByEmail(email);
        if (!user || !auth.verifyPassword(password, user.passwordHash)) {
          sendJson(response, 401, { error: "Email o contraseña incorrectos." });
          return;
        }
        const cookie = await issueSession(request, store, user.id);
        const context = await store.getHouseholdContext(user.householdId);
        sendJson(response, 200, {
          user: sanitizeUser(user),
          household: context ? context.household : null,
          members: context ? context.members : []
        }, { "Set-Cookie": cookie });
        return;
      }

      if (request.method === "POST" && pathname === "/api/auth/logout") {
        const cookies = auth.parseCookies(request.headers.cookie);
        const token = cookies[auth.SESSION_COOKIE];
        if (token) {
          await store.deleteSessionByTokenHash(auth.hashToken(token));
        }
        sendJson(response, 200, { ok: true }, {
          "Set-Cookie": auth.formatSessionCookie("", 0, isRequestSecure(request))
        });
        return;
      }

      const current = await authenticate(request, store);
      if (!current) {
        sendJson(response, 401, { error: "Iniciá sesión para continuar." });
        return;
      }
      const { user } = current;
      const householdId = user.householdId;

      if (request.method === "GET" && pathname === "/api/data") {
        const payload = await store.getHouseholdData(householdId);
        sendJson(response, 200, payload);
        return;
      }

      if (request.method === "POST" && pathname === "/api/household/join") {
        const body = await readJsonBody(request);
        const inviteCode = auth.normalizeInviteCode(body.inviteCode);
        if (!inviteCode) {
          sendJson(response, 400, { error: "Ingresá un código de invitación válido (8 caracteres)." });
          return;
        }
        const context = await store.joinHouseholdByInviteCode({ userId: user.id, inviteCode });
        if (!context) {
          sendJson(response, 404, { error: "No encontramos un hogar con ese código de invitación." });
          return;
        }
        const data = await store.getHouseholdData(context.household.id);
        sendJson(response, 200, data);
        return;
      }

      if (request.method === "POST" && pathname === "/api/household/regenerate-code") {
        const context = await store.regenerateInviteCode({
          householdId,
          inviteCode: auth.generateInviteCode()
        });
        sendJson(response, 200, context);
        return;
      }

      if (request.method === "POST" && pathname === "/api/commitments") {
        const body = await readJsonBody(request);
        const doc = sanitizeCommitmentInput(body);
        if (!doc) {
          sendJson(response, 400, { error: "Revisá los datos del compromiso." });
          return;
        }
        const created = await store.createCommitment(householdId, {
          ...doc,
          createdBy: user.id,
          createdAt: new Date()
        });
        sendJson(response, 201, { commitment: created });
        return;
      }

      const commitmentMatch = pathname.match(/^\/api\/commitments\/([^/]+)$/);
      if (commitmentMatch && request.method === "PATCH") {
        const id = commitmentMatch[1];
        const body = await readJsonBody(request);
        const fields = sanitizeCommitmentInput({ ...body, id }, { allowMissingId: false });
        if (!fields) {
          sendJson(response, 400, { error: "Revisá los datos del compromiso." });
          return;
        }
        const { id: _ignored, ...updates } = fields;
        const updated = await store.updateCommitment(householdId, id, updates);
        if (!updated) {
          sendJson(response, 404, { error: "Compromiso no encontrado." });
          return;
        }
        sendJson(response, 200, { commitment: updated });
        return;
      }

      if (commitmentMatch && request.method === "DELETE") {
        const removed = await store.deleteCommitment(householdId, commitmentMatch[1]);
        if (!removed) {
          sendJson(response, 404, { error: "Compromiso no encontrado." });
          return;
        }
        sendJson(response, 200, { ok: true });
        return;
      }

      const toggleMatch = pathname.match(/^\/api\/commitments\/([^/]+)\/toggle-paid$/);
      if (toggleMatch && request.method === "POST") {
        const body = await readJsonBody(request);
        if (!isValidMonth(body.month)) {
          sendJson(response, 400, { error: "Mes inválido." });
          return;
        }
        const rawDate = body.date === undefined || body.date === null ? "" : String(body.date).trim();
        if (rawDate && !isValidDate(rawDate)) {
          sendJson(response, 400, { error: "Fecha inválida." });
          return;
        }
        const result = await store.togglePayment(householdId, toggleMatch[1], body.month, user.id, rawDate || undefined);
        if (!result) {
          sendJson(response, 404, { error: "Compromiso no encontrado." });
          return;
        }
        sendJson(response, 200, result);
        return;
      }

      if (request.method === "POST" && pathname === "/api/movements") {
        const body = await readJsonBody(request);
        const doc = sanitizeMovementInput(body);
        if (!doc) {
          sendJson(response, 400, { error: "Revisá los datos del movimiento." });
          return;
        }
        const created = await store.createMovement(householdId, {
          ...doc,
          createdBy: user.id,
          createdAt: new Date()
        });
        sendJson(response, 201, { movement: created });
        return;
      }

      const movementMatch = pathname.match(/^\/api\/movements\/([^/]+)$/);
      if (movementMatch && request.method === "PATCH") {
        const id = movementMatch[1];
        const body = await readJsonBody(request);
        const fields = sanitizeMovementInput({ ...body, id }, { allowMissingId: false });
        if (!fields) {
          sendJson(response, 400, { error: "Revisá los datos del movimiento." });
          return;
        }
        const { id: _ignored, ...updates } = fields;
        const updated = await store.updateMovement(householdId, id, updates);
        if (!updated) {
          sendJson(response, 404, { error: "Movimiento no encontrado." });
          return;
        }
        sendJson(response, 200, { movement: updated });
        return;
      }

      if (movementMatch && request.method === "DELETE") {
        const removed = await store.deleteMovement(householdId, movementMatch[1]);
        if (!removed) {
          sendJson(response, 404, { error: "Movimiento no encontrado." });
          return;
        }
        sendJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && pathname === "/api/sync/import") {
        const body = await readJsonBody(request);
        const rawCommitments = Array.isArray(body.commitments) ? body.commitments : [];
        const rawMovements = Array.isArray(body.movements) ? body.movements : [];
        const rawPaid = Array.isArray(body.paid) ? body.paid : [];

        const validCommitments = rawCommitments
          .map((item) => sanitizeCommitmentInput(item))
          .filter(Boolean);
        const validMovements = rawMovements
          .map((item) => sanitizeMovementInput(item))
          .filter(Boolean);
        const validPaid = rawPaid
          .map((key) => {
            if (typeof key !== "string") return null;
            const sep = key.lastIndexOf(":");
            if (sep <= 0) return null;
            const commitmentId = key.slice(0, sep);
            const month = key.slice(sep + 1);
            return isValidMonth(month) ? { commitmentId, month } : null;
          })
          .filter(Boolean);

        const data = await store.importData(householdId, user.id, {
          commitments: validCommitments,
          movements: validMovements,
          paid: validPaid
        });
        sendJson(response, 200, data);
        return;
      }

      sendJson(response, 404, { error: "Ruta no encontrada." });
    } catch (error) {
      if (error && error.statusCode) {
        sendJson(response, error.statusCode, { error: error.message });
        return;
      }
      if (error && error.code === 11000) {
        sendJson(response, 409, { error: "El registro ya existe." });
        return;
      }
      console.error("Error en FinanzX API:", error);
      sendJson(response, 500, { error: "Error interno del servidor." });
    }
  };
}

function createServer({ getStoreState }) {
  return http.createServer(createRequestHandler({ getStoreState }));
}

async function startServer() {
  loadEnvFile();
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || "0.0.0.0";
  const mongoUri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB || "finanzx";

  let cachedState = {
    configured: Boolean(mongoUri && String(mongoUri).trim()),
    store: null,
    error: mongoUri ? "Conectando a MongoDB..." : "MONGODB_URI no está configurada."
  };
  let connectingPromise = null;
  let cleanupPromise = null;

  async function getStoreState() {
    if (cachedState.store) return cachedState;
    if (!cachedState.configured) return cachedState;
    if (!connectingPromise) {
      connectingPromise = connectMongo({ uri: mongoUri, dbName })
        .then((result) => {
          cachedState = { configured: true, store: result.store, close: result.close, dbName: result.dbName, error: null };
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

  const server = createServer({ getStoreState });
  async function closeResources() {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (connectingPromise) await connectingPromise.catch(() => {});
        if (cachedState.close) await cachedState.close();
      })();
    }
    return cleanupPromise;
  }

  server.on("close", () => {
    closeResources().catch((error) => {
      console.error("No se pudo cerrar la conexión a MongoDB:", error.message);
    });
  });

  const shutdown = () => server.close();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  server.listen(port, host, () => {
    const shownHost = host === "0.0.0.0" ? "localhost" : host;
    console.log(`FinanzX disponible en http://${shownHost}:${port}`);
  });
  getStoreState().then((state) => {
    if (state.store) {
      console.log(`Conectado a MongoDB (base: ${state.dbName || dbName}).`);
    } else if (state.error) {
      console.warn(`MongoDB no conectado: ${state.error}`);
    }
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createServer,
  createRequestHandler,
  sanitizeCommitmentInput,
  sanitizeMovementInput
};
