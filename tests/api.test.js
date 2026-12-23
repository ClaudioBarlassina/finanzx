const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../auth");
const { createServer } = require("../server");

function createMemoryStore() {
  const users = [];
  const sessions = [];
  const households = [];
  const commitments = [];
  const payments = [];
  const movements = [];

  return {
    async findUserByEmail(email) {
      return users.find((u) => u.email === email) || null;
    },
    async findUserById(id) {
      return users.find((u) => u.id === id) || null;
    },
    async createUserWithHousehold({ user, household }) {
      households.push({ ...household });
      users.push({ ...user });
      return { user, household };
    },
    async createSession(session) {
      sessions.push({ ...session });
    },
    async findSessionByTokenHash(tokenHash) {
      return sessions.find((s) => s.tokenHash === tokenHash && new Date(s.expiresAt).getTime() > Date.now()) || null;
    },
    async deleteSessionByTokenHash(tokenHash) {
      const idx = sessions.findIndex((s) => s.tokenHash === tokenHash);
      if (idx !== -1) sessions.splice(idx, 1);
    },
    async getHouseholdContext(householdId) {
      const household = households.find((h) => h.id === householdId);
      if (!household) return null;
      const members = users
        .filter((u) => u.householdId === householdId)
        .map((u) => ({ id: u.id, name: u.name, email: u.email }));
      return {
        household: {
          id: household.id,
          name: household.name,
          inviteCode: household.inviteCode,
          ownerId: household.ownerId
        },
        members
      };
    },
    async joinHouseholdByInviteCode({ userId, inviteCode }) {
      const target = households.find((h) => h.inviteCode === inviteCode);
      if (!target) return null;
      const user = users.find((u) => u.id === userId);
      if (user) user.householdId = target.id;
      if (!target.memberIds.includes(userId)) target.memberIds.push(userId);
      return this.getHouseholdContext(target.id);
    },
    async regenerateInviteCode({ householdId, inviteCode }) {
      const target = households.find((h) => h.id === householdId);
      if (target) target.inviteCode = inviteCode;
      return this.getHouseholdContext(householdId);
    },
    async getHouseholdData(householdId) {
      const context = await this.getHouseholdContext(householdId);
      return {
        commitments: commitments.filter((c) => c.householdId === householdId).map(({ householdId: _h, ...rest }) => rest),
        movements: movements.filter((m) => m.householdId === householdId).map(({ householdId: _h, ...rest }) => rest),
        paid: payments.filter((p) => p.householdId === householdId).map((p) => `${p.commitmentId}:${p.month}`),
        household: context ? context.household : null,
        members: context ? context.members : []
      };
    },
    async createCommitment(householdId, doc) {
      commitments.push({ ...doc, householdId });
      return doc;
    },
    async updateCommitment(householdId, id, fields) {
      const item = commitments.find((c) => c.householdId === householdId && c.id === id);
      if (!item) return null;
      Object.assign(item, fields);
      const { householdId: _h, ...rest } = item;
      return rest;
    },
    async deleteCommitment(householdId, id) {
      const idx = commitments.findIndex((c) => c.householdId === householdId && c.id === id);
      if (idx === -1) return false;
      commitments.splice(idx, 1);
      for (let i = payments.length - 1; i >= 0; i -= 1) {
        if (payments[i].householdId === householdId && payments[i].commitmentId === id) {
          payments.splice(i, 1);
        }
      }
      for (let i = movements.length - 1; i >= 0; i -= 1) {
        if (movements[i].householdId === householdId && movements[i].source === "commitment" && movements[i].commitmentId === id) {
          movements.splice(i, 1);
        }
      }
      return true;
    },
    async togglePayment(householdId, commitmentId, month, userId, paidDate) {
      const commitment = commitments.find((c) => c.householdId === householdId && c.id === commitmentId);
      if (!commitment) return null;
      const movementId = `commit:${commitmentId}:${month}`;
      const idx = payments.findIndex((p) => p.householdId === householdId && p.commitmentId === commitmentId && p.month === month);
      if (idx !== -1) {
        payments.splice(idx, 1);
        const movementIdx = movements.findIndex((m) => m.householdId === householdId && m.id === movementId);
        if (movementIdx !== -1) movements.splice(movementIdx, 1);
        return { paid: false, key: `${commitmentId}:${month}` };
      }
      payments.push({ householdId, commitmentId, month, paidBy: userId, paidAt: new Date() });
      movements.push({
        id: movementId,
        householdId,
        title: commitment.title,
        amount: commitment.amount,
        type: "expense",
        category: "Compromisos",
        date: paidDate || new Date().toISOString().slice(0, 10),
        source: "commitment",
        commitmentId,
        commitmentMonth: month,
        createdBy: userId
      });
      return { paid: true, key: `${commitmentId}:${month}` };
    },
    async createMovement(householdId, doc) {
      movements.push({ ...doc, householdId });
      return doc;
    },
    async updateMovement(householdId, id, fields) {
      const item = movements.find((m) => m.householdId === householdId && m.id === id);
      if (!item) return null;
      Object.assign(item, fields);
      const { householdId: _h, ...rest } = item;
      return rest;
    },
    async deleteMovement(householdId, id) {
      const idx = movements.findIndex((m) => m.householdId === householdId && m.id === id);
      if (idx === -1) return false;
      movements.splice(idx, 1);
      return true;
    },
    async importData(householdId, userId, { commitments: incC, movements: incM, paid: incP }) {
      for (const item of incC) {
        if (!commitments.some((c) => c.householdId === householdId && c.id === item.id)) {
          commitments.push({ ...item, householdId, createdBy: userId });
        }
      }
      for (const item of incM) {
        if (!movements.some((m) => m.householdId === householdId && m.id === item.id)) {
          movements.push({ ...item, householdId, createdBy: userId });
        }
      }
      for (const p of incP) {
        if (!payments.some((x) => x.householdId === householdId && x.commitmentId === p.commitmentId && x.month === p.month)) {
          payments.push({ householdId, commitmentId: p.commitmentId, month: p.month, paidBy: userId });
        }
      }
      return this.getHouseholdData(householdId);
    }
  };
}

async function startTestServer(state) {
  const server = createServer({ getStoreState: async () => state });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test("auth helpers hash passwords, verify them, and normalize invite codes", () => {
  const hash = auth.hashPassword("secreto123");
  assert.equal(auth.verifyPassword("secreto123", hash), true);
  assert.equal(auth.verifyPassword("otra-clave", hash), false);

  const code = auth.generateInviteCode();
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(auth.normalizeInviteCode(code.replace("-", "").toLowerCase()), code);
  assert.equal(auth.normalizeInviteCode("123"), "");
});

test("static file allowlist exposes public assets and blocks backend/env files", async () => {
  const srv = await startTestServer({ configured: false, store: null, error: "MONGODB_URI no configurada" });
  try {
    const okHtml = await fetch(`${srv.baseUrl}/`);
    assert.equal(okHtml.status, 200);
    const html = await okHtml.text();
    for (const selector of [
      'id="auth-gate"',
      'id="register-form"',
      'id="login-form"',
      'id="auth-section"',
      'id="open-auth-gate-button"',
      'id="household-section"'
    ]) {
      assert.ok(html.includes(selector), `La pantalla de autenticación debe incluir ${selector}`);
    }
    assert.match(html, /<section id="auth-gate" class="auth-gate">/);
    assert.match(html, /id="auth-switch-link" type="button" data-auth-tab="register"/);
    assert.match(html, /<form id="login-form" class="gate-form">/);
    assert.match(html, /<div class="app-shell" hidden>/);
    assert.doesNotMatch(html, /Usar sin cuenta en este dispositivo|continue-local-button/);
    assert.match(html, /Para crear una cuenta o iniciar sesi/i);
    assert.match(html, /Despu/i);
    assert.doesNotMatch(html, /Tus datos se guardan en tu base de datos MongoDB configurada para FinanzX/);
    assert.doesNotMatch(html, /MongoDB en memoria|se borran cuando se detiene/i);
    assert.doesNotMatch(html, /en la nube/i);
    assert.equal((html.match(/data-theme-toggle/g) || []).length, 2);

    for (const blocked of ["/server.js", "/db.js", "/auth.js", "/.env", "/package.json"]) {
      const res = await fetch(`${srv.baseUrl}${blocked}`);
      assert.equal(res.status, 404, `${blocked} debería devolver 404`);
    }

    const health = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.dbConfigured, false);
    assert.equal(health.dbConnected, false);
  } finally {
    await srv.close();
  }
});

test("full multi-user household API flow: register, CRUD, import, invite join, logout", async () => {
  const store = createMemoryStore();
  const srv = await startTestServer({ configured: true, store, error: null });

  try {
    const unauth = await fetch(`${srv.baseUrl}/api/data`);
    assert.equal(unauth.status, 401);

    const regA = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Claudio", householdName: "Casa", email: "claudio@example.com", password: "password1" })
    });
    assert.equal(regA.status, 201);
    const cookieA = regA.headers.get("set-cookie").split(";")[0];
    const bodyA = await regA.json();
    assert.equal(bodyA.household.name, "Casa");
    const inviteCode = bodyA.household.inviteCode;

    const createCommitment = await fetch(`${srv.baseUrl}/api/commitments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        id: "c1",
        title: "Alquiler",
        amount: 450000,
        dueDay: 10,
        startMonth: "2026-12",
        mode: "recurring"
      })
    });
    assert.equal(createCommitment.status, 201);

    const toggle = await fetch(`${srv.baseUrl}/api/commitments/c1/toggle-paid`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ month: "2026-12" })
    });
    assert.equal(toggle.status, 200);
    assert.equal((await toggle.json()).paid, true);

    const createMovement = await fetch(`${srv.baseUrl}/api/movements`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        id: "m1",
        title: "Supermercado",
        amount: 32500,
        type: "expense",
        category: "Comida",
        date: "2026-12-06"
      })
    });
    assert.equal(createMovement.status, 201);

    const updateMovement = await fetch(`${srv.baseUrl}/api/movements/m1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        title: "Supermercado mayorista",
        amount: 40000,
        type: "expense",
        category: "Comida",
        date: "2026-12-06"
      })
    });
    assert.equal(updateMovement.status, 200);
    assert.equal((await updateMovement.json()).movement.amount, 40000);

    const regB = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ana", email: "ana@example.com", password: "password2" })
    });
    assert.equal(regB.status, 201);

    const loginB = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ana@example.com", password: "password2" })
    });
    assert.equal(loginB.status, 200);
    assert.equal((await loginB.json()).user.email, "ana@example.com");
    const loginCookieB = loginB.headers.get("set-cookie").split(";")[0];

    const joinB = await fetch(`${srv.baseUrl}/api/household/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: loginCookieB },
      body: JSON.stringify({ inviteCode })
    });
    assert.equal(joinB.status, 200);
    const sharedData = await joinB.json();
    assert.equal(sharedData.commitments.length, 1);
    assert.equal(sharedData.movements.length, 1);
    assert.deepEqual(sharedData.paid, ["c1:2026-12"]);
    assert.equal(sharedData.members.length, 2);

    const delCommitment = await fetch(`${srv.baseUrl}/api/commitments/c1`, {
      method: "DELETE",
      headers: { Cookie: loginCookieB }
    });
    assert.equal(delCommitment.status, 200);

    const dataAfterDelete = await fetch(`${srv.baseUrl}/api/data`, {
      headers: { Cookie: cookieA }
    }).then((r) => r.json());
    assert.equal(dataAfterDelete.commitments.length, 0);
    assert.equal(dataAfterDelete.paid.length, 0);

    const logoutA = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookieA }
    });
    assert.equal(logoutA.status, 200);

    const meAfterLogout = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookieA }
    }).then((r) => r.json());
    assert.equal(meAfterLogout.authenticated, false);
  } finally {
    await srv.close();
  }
});
