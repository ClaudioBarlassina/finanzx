const STORAGE_KEY = "finanzx-data-v1";
const SESSION_META_KEY = "finanzx-session-v1";
const CLOUD_CACHE_KEY = "finanzx-cloud-cache-v1";
const OUTBOX_FALLBACK_KEY = "finanzx-outbox-v1";
const IDB_NAME = "finanzx-local-v1";
const IDB_VERSION = 1;

const screen = document.querySelector("#screen");
const toast = document.querySelector("#toast");
const monthLabel = document.querySelector("#month-label");
const warning = document.querySelector("#storage-warning");
const commitmentDialog = document.querySelector("#commitment-dialog");
const movementDialog = document.querySelector("#movement-dialog");
const accountDialog = document.querySelector("#account-dialog");
const accountTrigger = document.querySelector("#account-trigger");
const syncStatusLabel = document.querySelector("#sync-status-label");
const authGate = document.querySelector("#auth-gate");
const appShell = document.querySelector(".app-shell");
const THEME_STORAGE_KEY = "finanzx-theme-v1";

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
    const darkMode = theme === "dark";
    const label = darkMode ? "Activar tema claro" : "Activar tema oscuro";
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(darkMode));
    button.title = label;
  });
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = theme === "dark" ? "#101713" : "#165c43";
}

let currentTheme = "light";
try {
  currentTheme = localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
} catch (error) {
  console.warn("No se pudo leer la preferencia de tema de FinanzX.", error);
}
applyTheme(currentTheme);

document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
  button.addEventListener("click", () => {
    currentTheme = currentTheme === "dark" ? "light" : "dark";
    applyTheme(currentTheme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, currentTheme);
    } catch (error) {
      console.error("No se pudo guardar la preferencia de tema de FinanzX.", error);
      showToast("No se pudo guardar la preferencia de tema.");
    }
  });
});

const today = new Date();
let selectedMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
let currentView = "inicio";
let toastTimer;
let storageIssue = "";
let idbPromise = null;
let flushingOutbox = false;

const emptyData = () => ({ commitments: [], movements: [], paid: [] });

function loadCachedSession() {
  try {
    const raw = localStorage.getItem(SESSION_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.user && parsed.household ? parsed : null;
  } catch {
    return null;
  }
}

function saveCachedSession(sessionMeta) {
  try {
    if (!sessionMeta) {
      localStorage.removeItem(SESSION_META_KEY);
      return;
    }
    localStorage.setItem(SESSION_META_KEY, JSON.stringify({
      user: sessionMeta.user,
      household: sessionMeta.household,
      members: sessionMeta.members || []
    }));
  } catch {
    // Ignorar error de cuota
  }
}

function loadCloudCacheFallback() {
  try {
    const raw = localStorage.getItem(CLOUD_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.commitments) || !Array.isArray(parsed.movements) || !Array.isArray(parsed.paid)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveCloudCacheFallback(nextData) {
  try {
    if (!nextData) {
      localStorage.removeItem(CLOUD_CACHE_KEY);
      return;
    }
    localStorage.setItem(CLOUD_CACHE_KEY, JSON.stringify(nextData));
  } catch {
    // Ignorar error de cuota
  }
}

function loadOutboxFallback() {
  try {
    const raw = localStorage.getItem(OUTBOX_FALLBACK_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveOutboxFallback(queue) {
  try {
    localStorage.setItem(OUTBOX_FALLBACK_KEY, JSON.stringify(queue));
  } catch {
    // Ignorar error de cuota
  }
}

const initialSession = loadCachedSession();
let authState = {
  dbConfigured: true,
  dbConnected: false,
  authenticated: Boolean(initialSession),
  user: initialSession ? initialSession.user : null,
  household: initialSession ? initialSession.household : null,
  members: initialSession ? initialSession.members : []
};
if (initialSession) {
  authGate.hidden = true;
  appShell.hidden = false;
}

let outboxCount = loadOutboxFallback().length;
let data = initialSession ? (loadCloudCacheFallback() || emptyData()) : loadLocalData();

const iconPaths = {
  calendar: '<rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M7.5 3.5v3M16.5 3.5v3M3.5 9.5h17M8 13h.01M12 13h.01M16 13h.01M8 17h.01M12 17h.01"/>',
  movement: '<path d="M7 4v16M4 7l3-3 3 3M17 20V4m-3 13 3 3 3-3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>'
};

function iconSvg(name, className = "icon-svg") {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" aria-hidden="true">${iconPaths[name]}</svg>`;
}

function loadLocalData() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (!saved) return emptyData();

  try {
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed.commitments) || !Array.isArray(parsed.movements) || !Array.isArray(parsed.paid)) {
      throw new Error("El formato de los datos guardados no es válido.");
    }
    return parsed;
  } catch (error) {
    console.error("No se pudieron leer los datos guardados de FinanzX.", error);
    storageIssue = "No se pudieron leer los datos guardados. No se modificaron; revisá el almacenamiento de este dispositivo antes de continuar.";
    return emptyData();
  }
}

function hasLocalBackupData() {
  const local = loadLocalData();
  return local.commitments.length > 0 || local.movements.length > 0;
}

function openIdb() {
  if (!("indexedDB" in window)) return Promise.resolve(null);
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("snapshots")) {
        db.createObjectStore("snapshots", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("outbox")) {
        db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return idbPromise;
}

async function idbGetSnapshot(key) {
  const db = await openIdb();
  if (!db) return loadCloudCacheFallback();
  return new Promise((resolve) => {
    const tx = db.transaction("snapshots", "readonly");
    const req = tx.objectStore("snapshots").get(key);
    req.onsuccess = () => resolve(req.result ? req.result.data : loadCloudCacheFallback());
    req.onerror = () => resolve(loadCloudCacheFallback());
  });
}

async function idbPutSnapshot(key, snapshotData) {
  saveCloudCacheFallback(snapshotData);
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    const tx = db.transaction("snapshots", "readwrite");
    tx.objectStore("snapshots").put({ key, data: snapshotData, updatedAt: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

async function idbGetOutbox() {
  const db = await openIdb();
  if (!db) return loadOutboxFallback();
  return new Promise((resolve) => {
    const tx = db.transaction("outbox", "readonly");
    const req = tx.objectStore("outbox").getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      saveOutboxFallback(items);
      resolve(items);
    };
    req.onerror = () => resolve(loadOutboxFallback());
  });
}

async function idbPushOutbox(entry) {
  const item = { ...entry, createdAt: Date.now() };
  const db = await openIdb();
  if (!db) {
    const fallback = loadOutboxFallback();
    fallback.push({ ...item, seq: Date.now() + Math.random() });
    saveOutboxFallback(fallback);
    outboxCount = fallback.length;
    updateSyncPill();
    return;
  }
  await new Promise((resolve) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").add(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  outboxCount = (await idbGetOutbox()).length;
  updateSyncPill();
}

async function idbDeleteOutbox(seq) {
  const db = await openIdb();
  if (!db) {
    const filtered = loadOutboxFallback().filter((item) => item.seq !== seq);
    saveOutboxFallback(filtered);
    outboxCount = filtered.length;
    updateSyncPill();
    return;
  }
  await new Promise((resolve) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").delete(seq);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  outboxCount = (await idbGetOutbox()).length;
  updateSyncPill();
}

async function idbClearOutbox() {
  saveOutboxFallback([]);
  const db = await openIdb();
  if (!db) {
    outboxCount = 0;
    updateSyncPill();
    return;
  }
  await new Promise((resolve) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  outboxCount = 0;
  updateSyncPill();
}

function householdSnapshotKey() {
  return authState.household ? `household:${authState.household.id}` : "local";
}

async function apiFetch(url, options = {}) {
  const config = {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  };
  let response;
  try {
    response = await fetch(url, config);
  } catch (error) {
    const networkError = new Error("Sin conexión con el servidor.");
    networkError.isNetwork = true;
    throw networkError;
  }

  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }

  if (!response.ok) {
    const err = new Error(body.error || "No se pudo completar la operación.");
    err.status = response.status;
    throw err;
  }
  return body;
}

function updateSyncPill() {
  if (!accountTrigger || !syncStatusLabel) return;
  if (!authState.authenticated) {
    accountTrigger.dataset.state = "auth-required";
    syncStatusLabel.textContent = "Iniciá sesión";
    return;
  }
  if (!navigator.onLine) {
    accountTrigger.dataset.state = "offline";
    syncStatusLabel.textContent = outboxCount ? `Sin red · ${outboxCount}` : "Sin conexión";
    return;
  }
  if (outboxCount > 0) {
    accountTrigger.dataset.state = "pending";
    syncStatusLabel.textContent = `${outboxCount} pendiente${outboxCount === 1 ? "" : "s"}`;
    return;
  }
  accountTrigger.dataset.state = "synced";
  syncStatusLabel.textContent = authState.household ? authState.household.name : "Sincronizado";
}

function showAuthGate() {
  if (accountDialog.open) accountDialog.close();
  updateAuthGateStatus();
  authGate.hidden = false;
  appShell.hidden = true;
}

function updateAuthGateStatus() {
  const statusBanner = document.querySelector("#gate-status-banner");
  if (!authState.dbConfigured) {
    console.warn("MongoDB no está configurada en el servidor.");
    statusBanner.hidden = false;
    statusBanner.textContent = "Este servidor no tiene MongoDB configurada. Configurá MONGODB_URI para habilitar cuentas y sincronización.";
  } else if (!navigator.onLine || !authState.dbConnected) {
    statusBanner.hidden = false;
    statusBanner.textContent = navigator.onLine
      ? "La base de datos se está iniciando. Esperá un momento y volvé a intentar."
      : "Necesitás conexión para crear una cuenta o iniciar sesión; luego podrás volver a usar FinanzX sin conexión en este dispositivo.";
  } else {
    statusBanner.hidden = true;
    statusBanner.textContent = "";
  }
}

function hideAuthGate() {
  authGate.hidden = true;
  appShell.hidden = false;
}

function renderAccountDialog() {
  const statusBanner = document.querySelector("#account-status-banner");
  const authSection = document.querySelector("#auth-section");
  const householdSection = document.querySelector("#household-section");
  const title = document.querySelector("#account-dialog-title");

  if (!authState.dbConfigured) {
    console.warn("MongoDB no está configurada en el servidor.");
    statusBanner.hidden = false;
    statusBanner.textContent = "Este servidor no tiene MongoDB configurada. Configurá MONGODB_URI para habilitar cuentas y sincronización.";
  } else if (!navigator.onLine || !authState.dbConnected) {
    statusBanner.hidden = false;
    statusBanner.textContent = outboxCount > 0
      ? `Sin conexión con el servidor. Tenés ${outboxCount} cambio${outboxCount === 1 ? "" : "s"} guardado${outboxCount === 1 ? "" : "s"} localmente que se sincronizarán al volver internet.`
      : "Sin conexión con el servidor. Estás viendo los últimos datos guardados y podés seguir cargando cambios.";
  } else if (outboxCount > 0) {
    statusBanner.hidden = false;
    statusBanner.textContent = `Tenés ${outboxCount} cambio${outboxCount === 1 ? "" : "s"} pendiente${outboxCount === 1 ? "" : "s"} de sincronizar.`;
  } else {
    statusBanner.hidden = true;
    statusBanner.textContent = "";
  }

  if (!authState.authenticated) {
    title.textContent = "Sincronización de datos";
    authSection.hidden = false;
    householdSection.hidden = true;
    return;
  }

  title.textContent = "Tu cuenta y hogar";
  authSection.hidden = true;
  householdSection.hidden = false;

  document.querySelector("#account-user-name").textContent = authState.user.name;
  document.querySelector("#account-user-email").textContent = authState.user.email;
  document.querySelector("#account-household-name").textContent = authState.household ? authState.household.name : "Mi hogar";
  document.querySelector("#household-invite-code").textContent = authState.household ? authState.household.inviteCode : "—";

  const membersList = document.querySelector("#household-members-list");
  membersList.innerHTML = (authState.members || []).map((member) => (
    `<li><span>${escapeHtml(member.name)}</span><span>${escapeHtml(member.email)}</span></li>`
  )).join("");

  document.querySelector("#import-local-card").hidden = !hasLocalBackupData();
}

function money(value) {
  return new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    maximumFractionDigits: 2
  }).format(value);
}

function monthDate(month) {
  return new Date(`${month}-01T12:00:00`);
}

function formatMonth(month) {
  return new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric" }).format(monthDate(month));
}

function monthNumber(month) {
  const [year, value] = month.split("-").map(Number);
  return year * 12 + value - 1;
}

function monthFromDate(date) {
  return date.slice(0, 7);
}

function dateInputValue(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function commitmentMovementId(commitmentId, month) {
  return `commit:${commitmentId}:${month}`;
}

function buildCommitmentMovement(commitment, month, date) {
  return {
    id: commitmentMovementId(commitment.id, month),
    title: commitment.title,
    amount: commitment.amount,
    type: "expense",
    category: "Compromisos",
    date,
    source: "commitment",
    commitmentId: commitment.id,
    commitmentMonth: month
  };
}

function paymentsForMonth(month) {
  return data.commitments
    .filter((commitment) => {
      const offset = monthNumber(month) - monthNumber(commitment.startMonth);
      if (offset < 0) return false;
      if (commitment.mode === "once") return offset === 0;
      if (commitment.mode === "installments") return offset < commitment.installments;
      return true;
    })
    .map((commitment) => {
      const offset = monthNumber(month) - monthNumber(commitment.startMonth);
      return {
        ...commitment,
        offset,
        paid: data.paid.includes(`${commitment.id}:${month}`)
      };
    })
    .sort((a, b) => a.dueDay - b.dueDay || a.title.localeCompare(b.title, "es"));
}

function movementsForMonth(month) {
  return data.movements
    .filter((movement) => monthFromDate(movement.date) === month)
    .sort((a, b) => b.date.localeCompare(a.date));
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3000);
}

function emptyState(icon, title, message, actionLabel, action) {
  return `<div class="empty-state">
    <div class="empty-icon">${iconSvg(icon, "empty-icon-svg")}</div>
    <h3>${title}</h3>
    <p>${message}</p>
    ${actionLabel ? `<button class="button button-secondary button-small" type="button" data-action="${action}">${actionLabel}</button>` : ""}
  </div>`;
}

function commitmentRow(payment, month) {
  const installmentLabel = payment.mode === "installments"
    ? `Cuota ${payment.offset + 1} de ${payment.installments}`
    : payment.mode === "recurring" ? "Recurrente mensual" : "Pago único";
  const statusLabel = payment.paid ? "Pagado" : `Vence el ${payment.dueDay}`;
  return `<article class="commitment-row${payment.paid ? " is-paid" : ""}">
    <div class="date-badge"><strong>${payment.dueDay}</strong><span>${new Intl.DateTimeFormat("es-AR", { month: "short" }).format(monthDate(month)).replace(".", "")}</span></div>
    <div class="row-copy">
      <p class="row-title">${escapeHtml(payment.title)}</p>
      <p class="row-caption">${installmentLabel}</p>
      <span class="status-pill ${payment.paid ? "done" : ""}">${statusLabel}</span>
    </div>
    <div class="row-trailing">
      <span class="row-amount ${payment.paid ? "paid" : ""}">${money(payment.amount)}</span>
      <div class="row-controls">
        <button class="row-edit" type="button" data-edit-commitment="${escapeHtml(payment.id)}" aria-label="Editar ${escapeHtml(payment.title)}">${iconSvg("edit")}</button>
        <button class="row-action${payment.paid ? " is-done" : ""}" type="button" data-toggle-payment="${escapeHtml(payment.id)}" aria-label="${payment.paid ? "Marcar pendiente" : "Marcar pagado"}: ${escapeHtml(payment.title)}">${payment.paid ? "Deshacer" : "Pagar"}</button>
      </div>
    </div>
  </article>`;
}

function movementRow(movement) {
  const income = movement.type === "income";
  const tone = income ? "income" : "expense";
  const date = new Date(`${movement.date}T12:00:00`);
  const day = new Intl.DateTimeFormat("es-AR", { day: "2-digit" }).format(date);
  const month = new Intl.DateTimeFormat("es-AR", { month: "short" }).format(date).replace(".", "");
  return `<article class="movement-row">
    <div class="date-badge ${tone}"><strong>${day}</strong><span>${month}</span></div>
    <div class="row-copy"><p class="row-title">${escapeHtml(movement.title)}</p><p class="row-caption">${escapeHtml(movement.category)}</p></div>
    <div class="row-trailing">
      <span class="row-amount ${tone}">${income ? "+" : "−"}${money(movement.amount)}</span>
      <div class="row-controls">
        <button class="row-edit" type="button" data-edit-movement="${escapeHtml(movement.id)}" aria-label="Editar ${escapeHtml(movement.title)}">${iconSvg("edit")}</button>
      </div>
    </div>
  </article>`;
}

function renderHome() {
  const payments = paymentsForMonth(selectedMonth);
  const movements = movementsForMonth(selectedMonth);
  const income = movements.filter((item) => item.type === "income").reduce((sum, item) => sum + item.amount, 0);
  const expenses = movements.filter((item) => item.type === "expense").reduce((sum, item) => sum + item.amount, 0);
  const balance = income - expenses;
  const dueTotal = payments.reduce((sum, item) => sum + item.amount, 0);
  const pendingTotal = payments.filter((item) => !item.paid).reduce((sum, item) => sum + item.amount, 0);

  return `<div class="summary-grid">
    <article class="summary-card balance${balance < 0 ? " negative" : ""}"><span class="summary-label">BALANCE DEL MES</span><strong class="summary-value">${money(balance)}</strong><span class="summary-foot">Ingresos menos gastos registrados</span></article>
    <article class="summary-card income"><span class="summary-label">INGRESOS</span><strong class="summary-value">${money(income)}</strong><span class="summary-foot">En ${formatMonth(selectedMonth)}</span></article>
    <article class="summary-card expense"><span class="summary-label">GASTOS</span><strong class="summary-value">${money(expenses)}</strong><span class="summary-foot">En ${formatMonth(selectedMonth)}</span></article>
  </div>
  <div class="content-grid">
    <section class="panel">
      <div class="panel-heading">
        <div><h2>Pagos de ${formatMonth(selectedMonth)}</h2><p>Total del mes: ${money(dueTotal)} · Pendiente: ${money(pendingTotal)}</p></div>
        <button class="text-button" type="button" data-view="agenda">Ver agenda</button>
      </div>
      <div class="commitment-list">${payments.length
        ? payments.map((payment) => commitmentRow(payment, selectedMonth)).join("")
        : emptyState("calendar", "Tu agenda empieza acá", "Agregá cuotas y compromisos para ver cuánto tenés que pagar cada mes.", "Agregar compromiso", "add-commitment")}</div>
    </section>
    <aside class="panel">
      <div class="panel-heading"><div><h2>Accesos rápidos</h2><p>Registrá algo en segundos</p></div></div>
      <div class="quick-actions">
        <button class="quick-action" type="button" data-action="add-movement"><span class="quick-action-icon">${iconSvg("plus")}</span><span><strong>Nuevo movimiento</strong><small>Ingresos y gastos del día</small></span></button>
        <button class="quick-action" type="button" data-action="add-commitment"><span class="quick-action-icon">${iconSvg("calendar")}</span><span><strong>Nuevo compromiso</strong><small>Cuotas, servicios y pagos</small></span></button>
      </div>
    </aside>
  </div>`;
}

function renderAgenda() {
  const payments = paymentsForMonth(selectedMonth);
  const total = payments.reduce((sum, item) => sum + item.amount, 0);
  const pending = payments.filter((item) => !item.paid).reduce((sum, item) => sum + item.amount, 0);
  const paidCount = payments.filter((item) => item.paid).length;
  const paidPercent = total > 0 ? Math.round(((total - pending) / total) * 100) : 0;
  return `<div class="agenda-toolbar"><p>Cuotas y compromisos de ${formatMonth(selectedMonth)}</p><button class="button button-primary" type="button" data-action="add-commitment">${iconSvg("plus")} Agregar compromiso</button></div>
    <section class="agenda-total">
      <div class="agenda-total-top"><div><p>Total a pagar este mes</p><strong>${money(total)}</strong></div><div class="pending-note">Pendiente de pago<br><strong>${money(pending)}</strong></div></div>
      ${payments.length ? `<div class="agenda-progress-wrap"><div class="agenda-progress-meta"><span>${paidCount} de ${payments.length} pagos cubiertos</span><span>${paidPercent}% pagado</span></div><div class="agenda-progress-track" aria-hidden="true"><div class="agenda-progress-fill" style="width: ${paidPercent}%"></div></div></div>` : ""}
    </section>
    <section class="panel">
      <div class="panel-heading"><div><h2>Detalle de pagos</h2><p>Marcá cada pago para actualizar lo pendiente</p></div></div>
      <div class="commitment-list">${payments.length
        ? payments.map((payment) => commitmentRow(payment, selectedMonth)).join("")
        : emptyState("calendar", "No hay pagos este mes", "Cuando agregues un compromiso, sus cuotas aparecerán acá automáticamente.", "Agregar compromiso", "add-commitment")}</div>
    </section>`;
}

function renderMovements() {
  const movements = movementsForMonth(selectedMonth);
  const income = movements.filter((item) => item.type === "income").reduce((sum, item) => sum + item.amount, 0);
  const expenses = movements.filter((item) => item.type === "expense").reduce((sum, item) => sum + item.amount, 0);
  const balance = income - expenses;
  return `<div class="agenda-toolbar"><p>Ingresos y gastos de ${formatMonth(selectedMonth)}</p><button class="button button-primary" type="button" data-action="add-movement">${iconSvg("plus")} Agregar movimiento</button></div>
    <div class="summary-grid">
      <article class="summary-card balance${balance < 0 ? " negative" : ""}"><span class="summary-label">BALANCE DEL MES</span><strong class="summary-value">${money(balance)}</strong><span class="summary-foot">En ${formatMonth(selectedMonth)}</span></article>
      <article class="summary-card income"><span class="summary-label">INGRESOS</span><strong class="summary-value">${money(income)}</strong></article>
      <article class="summary-card expense"><span class="summary-label">GASTOS</span><strong class="summary-value">${money(expenses)}</strong></article>
    </div>
    <section class="panel"><div class="panel-heading"><div><h2>Movimientos</h2><p>Ordenados por fecha</p></div></div>
      <div class="movement-list">${movements.length
        ? movements.map(movementRow).join("")
        : emptyState("movement", "Todavía no hay movimientos", "Registrá un ingreso o gasto para empezar a ordenar tu economía.", "Agregar movimiento", "add-movement")}</div>
    </section>`;
}

function render() {
  monthLabel.textContent = formatMonth(selectedMonth);
  warning.hidden = !storageIssue;
  warning.textContent = storageIssue;
  document.querySelectorAll(".nav-item, .top-nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === currentView);
    if (item.dataset.view === currentView) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  updateSyncPill();
  screen.innerHTML = currentView === "agenda" ? renderAgenda()
    : currentView === "movimientos" ? renderMovements()
      : renderHome();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function openCommitmentDialog(existing = null) {
  const form = document.querySelector("#commitment-form");
  const deleteBtn = document.querySelector("#delete-commitment");
  const titleEl = document.querySelector("#commitment-dialog-title");
  form.reset();

  if (existing) {
    titleEl.textContent = "Editar compromiso";
    form.elements.id.value = existing.id;
    form.elements.title.value = existing.title;
    form.elements.mode.value = existing.mode;
    form.elements.amount.value = existing.amount;
    form.elements.dueDay.value = existing.dueDay;
    form.elements.startMonth.value = existing.startMonth;
    form.elements.installments.value = existing.installments || 3;
    document.querySelector("#installments-field").hidden = existing.mode !== "installments";
    deleteBtn.hidden = false;
  } else {
    titleEl.textContent = "Agregar compromiso";
    form.elements.id.value = "";
    form.elements.startMonth.value = selectedMonth;
    form.elements.dueDay.value = "10";
    form.elements.installments.value = "3";
    document.querySelector("#installments-field").hidden = true;
    deleteBtn.hidden = true;
  }
  commitmentDialog.showModal();
  form.elements.title.focus();
}

function openMovementDialog(existing = null) {
  const form = document.querySelector("#movement-form");
  const deleteBtn = document.querySelector("#delete-movement");
  const titleEl = document.querySelector("#movement-dialog-title");
  form.reset();

  if (existing) {
    titleEl.textContent = "Editar movimiento";
    form.elements.id.value = existing.id;
    form.elements.title.value = existing.title;
    form.elements.type.value = existing.type;
    form.elements.amount.value = existing.amount;
    form.elements.category.value = existing.category;
    form.elements.date.value = existing.date;
    deleteBtn.hidden = false;
  } else {
    titleEl.textContent = "Agregar movimiento";
    form.elements.id.value = "";
    form.elements.date.value = `${selectedMonth}-${String(today.getDate()).padStart(2, "0")}`;
    deleteBtn.hidden = true;
  }
  movementDialog.showModal();
  form.elements.title.focus();
}

async function sendMutationToServer(type, payload) {
  switch (type) {
    case "commitment:create":
      return apiFetch("/api/commitments", { method: "POST", body: JSON.stringify(payload) });
    case "commitment:update":
      return apiFetch(`/api/commitments/${encodeURIComponent(payload.id)}`, { method: "PATCH", body: JSON.stringify(payload) });
    case "commitment:delete":
      return apiFetch(`/api/commitments/${encodeURIComponent(payload.id)}`, { method: "DELETE" });
    case "commitment:toggle":
      return apiFetch(`/api/commitments/${encodeURIComponent(payload.id)}/toggle-paid`, {
        method: "POST",
        body: JSON.stringify({ month: payload.month, date: payload.date })
      });
    case "movement:create":
      return apiFetch("/api/movements", { method: "POST", body: JSON.stringify(payload) });
    case "movement:update":
      return apiFetch(`/api/movements/${encodeURIComponent(payload.id)}`, { method: "PATCH", body: JSON.stringify(payload) });
    case "movement:delete":
      return apiFetch(`/api/movements/${encodeURIComponent(payload.id)}`, { method: "DELETE" });
    default:
      return null;
  }
}

async function persistChange(mutationType, payload) {
  if (!authState.authenticated) {
    showAuthGate();
    showToast("Iniciá sesión para usar FinanzX.");
    return { queued: false };
  }

  await idbPutSnapshot(householdSnapshotKey(), data);
  render();

  if (!navigator.onLine) {
    authState.dbConnected = false;
    await idbPushOutbox({ type: mutationType, payload });
    return { queued: true };
  }

  try {
    await sendMutationToServer(mutationType, payload);
    authState.dbConnected = true;
    updateSyncPill();
    return { queued: false };
  } catch (error) {
    if (error.status === 401) {
      authState.authenticated = false;
      authState.user = null;
      authState.household = null;
      authState.members = [];
      saveCachedSession(null);
      saveCloudCacheFallback(null);
      data = emptyData();
      render();
      showAuthGate();
      showToast("Tu sesión venció. Iniciá sesión para continuar.");
      return { queued: false };
    }
    if (error.isNetwork || error.status === 503 || error.status >= 500) {
      authState.dbConnected = false;
      await idbPushOutbox({ type: mutationType, payload });
      return { queued: true };
    }
    showToast(error.message);
    await refreshCloudData();
    return { queued: false };
  }
}

async function flushOutbox() {
  if (!authState.authenticated || !navigator.onLine || flushingOutbox) return 0;
  flushingOutbox = true;
  let flushed = 0;
  try {
    const queue = await idbGetOutbox();
    outboxCount = queue.length;
    updateSyncPill();

    for (const item of queue) {
      try {
        await sendMutationToServer(item.type, item.payload);
        await idbDeleteOutbox(item.seq);
        flushed += 1;
      } catch (error) {
        if (error.isNetwork || error.status === 503 || error.status >= 500 || error.status === 401) {
          authState.dbConnected = false;
          break;
        }
        await idbDeleteOutbox(item.seq);
      }
    }
  } finally {
    flushingOutbox = false;
    outboxCount = (await idbGetOutbox()).length;
    updateSyncPill();
  }
  return flushed;
}

async function refreshCloudData({ notifyIfFlushed = false } = {}) {
  if (!authState.authenticated) return { synced: false, flushed: 0 };
  if (!navigator.onLine) {
    authState.dbConnected = false;
    updateSyncPill();
    return { synced: false, flushed: 0 };
  }

  const flushed = await flushOutbox();
  if (outboxCount > 0) {
    return { synced: false, flushed };
  }

  try {
    const cloud = await apiFetch("/api/data", { method: "GET" });
    data = {
      commitments: cloud.commitments || [],
      movements: cloud.movements || [],
      paid: cloud.paid || []
    };
    if (cloud.household) authState.household = cloud.household;
    if (cloud.members) authState.members = cloud.members;
    authState.dbConnected = true;
    saveCachedSession(authState);
    await idbPutSnapshot(householdSnapshotKey(), data);
    render();
    if (accountDialog.open) renderAccountDialog();
    if (notifyIfFlushed && flushed > 0) {
      showToast("Conexión recuperada: se sincronizaron tus cambios.");
    }
    return { synced: true, flushed };
  } catch (error) {
    if (error.status === 401) {
      authState.authenticated = false;
      authState.user = null;
      authState.household = null;
      authState.members = [];
      saveCachedSession(null);
      saveCloudCacheFallback(null);
      data = emptyData();
      render();
      showAuthGate();
      return { synced: false, flushed };
    }
    authState.dbConnected = false;
    updateSyncPill();
    const cached = await idbGetSnapshot(householdSnapshotKey());
    if (cached) {
      data = cached;
      render();
    }
    return { synced: false, flushed };
  }
}

async function bootstrapCloud() {
  if (location.protocol === "file:") return;
  if (authState.authenticated) hideAuthGate();
  const queue = await idbGetOutbox();
  outboxCount = queue.length;

  if (authState.authenticated && !loadCloudCacheFallback()) {
    const cached = await idbGetSnapshot(householdSnapshotKey());
    if (cached) {
      data = cached;
      render();
    }
  } else {
    updateSyncPill();
  }

  if (!navigator.onLine) {
    authState.dbConnected = false;
    if (!authState.authenticated) showAuthGate();
    updateAuthGateStatus();
    updateSyncPill();
    return;
  }

  try {
    const health = await apiFetch("/api/health", { method: "GET" });
    authState.dbConfigured = Boolean(health.dbConfigured);
    authState.dbConnected = Boolean(health.dbConnected);

    if (!health.dbConnected) {
      if (!authState.authenticated) {
        showAuthGate();
        updateAuthGateStatus();
      }
      updateSyncPill();
      return;
    }

    const me = await apiFetch("/api/auth/me", { method: "GET" });
    if (me.authenticated) {
      authState.authenticated = true;
      authState.user = me.user;
      authState.household = me.household;
      authState.members = me.members || [];
      saveCachedSession(authState);
      hideAuthGate();
      await refreshCloudData({ notifyIfFlushed: true });
    } else {
      authState.authenticated = false;
      authState.user = null;
      authState.household = null;
      authState.members = [];
      saveCachedSession(null);
      saveCloudCacheFallback(null);
      data = emptyData();
      render();
      showAuthGate();
    }
  } catch {
    authState.dbConnected = false;
    if (!authState.authenticated) {
      showAuthGate();
      updateAuthGateStatus();
    }
    updateSyncPill();
  }
}

async function togglePayment(id) {
  const key = `${id}:${selectedMonth}`;
  const wasPaid = data.paid.includes(key);
  const paidDate = dateInputValue();
  const movementId = commitmentMovementId(id, selectedMonth);

  if (wasPaid) {
    data.paid = data.paid.filter((item) => item !== key);
    data.movements = data.movements.filter((item) => item.id !== movementId);
  } else {
    const commitment = data.commitments.find((item) => item.id === id);
    if (!commitment) return;
    data.paid = [...data.paid, key];
    data.movements = data.movements.filter((item) => item.id !== movementId);
    data.movements.push(buildCommitmentMovement(commitment, selectedMonth, paidDate));
  }

  const res = await persistChange("commitment:toggle", { id, month: selectedMonth, date: paidDate });
  if (res.queued) {
    showToast("Guardado sin internet. Se sincronizará al volver la conexión.");
  }
}

document.addEventListener("click", (event) => {
  const target = event.target.closest("button");
  if (!target) return;

  if (target.dataset.view) {
    currentView = target.dataset.view;
    render();
  }
  if (target.dataset.action === "add-commitment") openCommitmentDialog();
  if (target.dataset.action === "add-movement") openMovementDialog();
  if (target.dataset.action === "open-account") {
    renderAccountDialog();
    accountDialog.showModal();
  }
  if (target.id === "open-auth-gate-button") {
    accountDialog.close();
    showAuthGate();
  }
  if (target.dataset.togglePayment) togglePayment(target.dataset.togglePayment);
  if (target.dataset.editCommitment) {
    const found = data.commitments.find((item) => item.id === target.dataset.editCommitment);
    if (found) openCommitmentDialog(found);
  }
  if (target.dataset.editMovement) {
    const found = data.movements.find((item) => item.id === target.dataset.editMovement);
    if (found) openMovementDialog(found);
  }
  if (target.dataset.authTab) {
    const isRegister = target.dataset.authTab === "register";
    document.querySelector("#login-form").hidden = isRegister;
    document.querySelector("#register-form").hidden = !isRegister;
    const copy = isRegister
      ? { title: "Creá tu cuenta", subtitle: "Completá tus datos para empezar." }
      : { title: "Iniciá sesión", subtitle: "" };
    const title = document.querySelector("#auth-gate-title");
    const subtitle = document.querySelector("#auth-gate-subtitle");
    const switchPrompt = document.querySelector("#auth-switch-prompt");
    const switchLink = document.querySelector("#auth-switch-link");
    if (title) title.textContent = copy.title;
    if (subtitle) {
      subtitle.textContent = copy.subtitle;
      subtitle.hidden = !copy.subtitle;
    }
    if (switchPrompt) switchPrompt.textContent = isRegister ? "¿Ya tenés cuenta?" : "¿No tenés cuenta?";
    if (switchLink) {
      switchLink.dataset.authTab = isRegister ? "login" : "register";
      switchLink.textContent = isRegister ? "Iniciá sesión" : "Creá una";
    }
    if (title) {
      title.setAttribute("tabindex", "-1");
      title.focus({ preventScroll: true });
    }
  }
});

document.querySelectorAll(".close-dialog").forEach((button) => {
  button.addEventListener("click", () => button.closest("dialog").close());
});

document.querySelectorAll("[data-password-toggle]").forEach((button) => {
  button.addEventListener("click", () => {
    const field = button.closest(".password-field");
    const input = field ? field.querySelector("input") : null;
    if (!input) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.setAttribute("aria-pressed", String(show));
    button.setAttribute("aria-label", show ? "Ocultar contraseña" : "Mostrar contraseña");
  });
});

document.querySelector("#previous-month").addEventListener("click", () => {
  const date = monthDate(selectedMonth);
  date.setMonth(date.getMonth() - 1);
  selectedMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  render();
});

document.querySelector("#next-month").addEventListener("click", () => {
  const date = monthDate(selectedMonth);
  date.setMonth(date.getMonth() + 1);
  selectedMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  render();
});

document.querySelector("#commitment-form").addEventListener("change", (event) => {
  if (event.target.name === "mode") {
    document.querySelector("#installments-field").hidden = event.target.value !== "installments";
  }
});

document.querySelector("#commitment-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  const existingId = String(values.get("id") || "").trim();
  const mode = String(values.get("mode"));
  const commitment = {
    id: existingId || crypto.randomUUID(),
    title: String(values.get("title")).trim(),
    amount: Number(values.get("amount")),
    dueDay: Number(values.get("dueDay")),
    startMonth: String(values.get("startMonth")),
    mode,
    installments: mode === "installments" ? Number(values.get("installments")) : 1
  };
  if (!commitment.title || commitment.amount <= 0 || !commitment.startMonth
    || commitment.dueDay < 1 || commitment.dueDay > 31
    || (mode === "installments" && commitment.installments < 2)) {
    showToast("Revisá los datos del compromiso.");
    return;
  }

  if (existingId) {
    data.commitments = data.commitments.map((item) => (item.id === existingId ? commitment : item));
  } else {
    data.commitments.push(commitment);
    currentView = "agenda";
  }
  selectedMonth = commitment.startMonth;
  commitmentDialog.close();
  const res = await persistChange(existingId ? "commitment:update" : "commitment:create", commitment);
  if (res.queued) {
    showToast("Guardado sin internet. Se sincronizará al volver la conexión.");
  } else {
    showToast(existingId ? "Compromiso actualizado." : "Compromiso agregado a la agenda.");
  }
});

document.querySelector("#delete-commitment").addEventListener("click", async () => {
  const id = document.querySelector("#commitment-form").elements.id.value;
  if (!id) return;
  data.commitments = data.commitments.filter((item) => item.id !== id);
  data.paid = data.paid.filter((key) => !key.startsWith(`${id}:`));
  commitmentDialog.close();
  const res = await persistChange("commitment:delete", { id });
  showToast(res.queued ? "Eliminado localmente. Se sincronizará al volver internet." : "Compromiso eliminado.");
});

document.querySelector("#movement-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  const existingId = String(values.get("id") || "").trim();
  const movement = {
    id: existingId || crypto.randomUUID(),
    title: String(values.get("title")).trim(),
    amount: Number(values.get("amount")),
    type: String(values.get("type")),
    category: String(values.get("category")),
    date: String(values.get("date"))
  };
  if (existingId) {
    const previous = data.movements.find((item) => item.id === existingId);
    if (previous && previous.source === "commitment") {
      movement.source = previous.source;
      movement.commitmentId = previous.commitmentId;
      movement.commitmentMonth = previous.commitmentMonth;
    }
  }
  if (!movement.title || movement.amount <= 0 || !movement.date) {
    showToast("Revisá los datos del movimiento.");
    return;
  }

  if (existingId) {
    data.movements = data.movements.map((item) => (item.id === existingId ? movement : item));
  } else {
    data.movements.push(movement);
    currentView = "movimientos";
  }
  selectedMonth = monthFromDate(movement.date);
  movementDialog.close();
  const res = await persistChange(existingId ? "movement:update" : "movement:create", movement);
  if (res.queued) {
    showToast("Guardado sin internet. Se sincronizará al volver la conexión.");
  } else {
    showToast(existingId ? "Movimiento actualizado." : "Movimiento guardado.");
  }
});

document.querySelector("#delete-movement").addEventListener("click", async () => {
  const id = document.querySelector("#movement-form").elements.id.value;
  if (!id) return;
  data.movements = data.movements.filter((item) => item.id !== id);
  movementDialog.close();
  const res = await persistChange("movement:delete", { id });
  showToast(res.queued ? "Eliminado localmente. Se sincronizará al volver internet." : "Movimiento eliminado.");
});

function setSubmitBusy(form, busy, label) {
  const submit = form.querySelector('button[type="submit"]');
  if (!submit) return;
  if (busy) {
    submit.dataset.idleLabel = submit.textContent;
    submit.textContent = label;
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
  } else {
    if (submit.dataset.idleLabel) submit.textContent = submit.dataset.idleLabel;
    delete submit.dataset.idleLabel;
    submit.disabled = false;
    submit.removeAttribute("aria-busy");
  }
}

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  setSubmitBusy(form, true, "Ingresando…");
  try {
    const result = await apiFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: String(values.get("email")),
        password: String(values.get("password"))
      })
    });
    authState.authenticated = true;
    authState.dbConfigured = true;
    authState.dbConnected = true;
    authState.user = result.user;
    authState.household = result.household;
    authState.members = result.members || [];
    saveCachedSession(authState);
    hideAuthGate();
    await refreshCloudData();
    renderAccountDialog();
    showToast(`Bienvenido, ${result.user.name}.`);
  } catch (error) {
    showToast(error.message);
  } finally {
    setSubmitBusy(form, false, "");
  }
});

document.querySelector("#register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  setSubmitBusy(form, true, "Creando…");
  try {
    const result = await apiFetch("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        name: String(values.get("name")),
        householdName: String(values.get("householdName")),
        email: String(values.get("email")),
        password: String(values.get("password"))
      })
    });
    authState.authenticated = true;
    authState.dbConfigured = true;
    authState.dbConnected = true;
    authState.user = result.user;
    authState.household = result.household;
    authState.members = result.members || [];
    saveCachedSession(authState);
    hideAuthGate();
    data = emptyData();
    await idbPutSnapshot(householdSnapshotKey(), data);
    render();
    renderAccountDialog();
    showToast("Cuenta y hogar creados.");
  } catch (error) {
    showToast(error.message);
  } finally {
    setSubmitBusy(form, false, "");
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  try {
    await apiFetch("/api/auth/logout", { method: "POST" });
  } catch {
    // Limpiar sesión local igualmente
  }
  await idbClearOutbox();
  saveCachedSession(null);
  saveCloudCacheFallback(null);
  authState.authenticated = false;
  authState.user = null;
  authState.household = null;
  authState.members = [];
  data = emptyData();
  render();
  renderAccountDialog();
  showAuthGate();
  showToast("Sesión cerrada. Iniciá sesión para continuar.");
});

document.querySelector("#copy-invite-button").addEventListener("click", async () => {
  if (!authState.household?.inviteCode) return;
  try {
    await navigator.clipboard.writeText(authState.household.inviteCode);
    showToast("Código de invitación copiado.");
  } catch {
    showToast(`Código: ${authState.household.inviteCode}`);
  }
});

document.querySelector("#regenerate-invite-button").addEventListener("click", async () => {
  try {
    const result = await apiFetch("/api/household/regenerate-code", { method: "POST" });
    authState.household = result.household;
    authState.members = result.members || [];
    renderAccountDialog();
    showToast("Se generó un nuevo código.");
  } catch (error) {
    showToast(error.message);
  }
});

document.querySelector("#join-household-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const inviteCode = String(new FormData(form).get("inviteCode") || "").trim();
  try {
    const cloud = await apiFetch("/api/household/join", {
      method: "POST",
      body: JSON.stringify({ inviteCode })
    });
    authState.household = cloud.household;
    authState.members = cloud.members || [];
    saveCachedSession(authState);
    data = {
      commitments: cloud.commitments || [],
      movements: cloud.movements || [],
      paid: cloud.paid || []
    };
    await idbClearOutbox();
    await idbPutSnapshot(householdSnapshotKey(), data);
    form.reset();
    render();
    renderAccountDialog();
    showToast(`Te uniste a ${cloud.household.name}.`);
  } catch (error) {
    showToast(error.message);
  }
});

document.querySelector("#import-local-button").addEventListener("click", async () => {
  const local = loadLocalData();
  try {
    const cloud = await apiFetch("/api/sync/import", {
      method: "POST",
      body: JSON.stringify(local)
    });
    data = {
      commitments: cloud.commitments || [],
      movements: cloud.movements || [],
      paid: cloud.paid || []
    };
    await idbPutSnapshot(householdSnapshotKey(), data);
    localStorage.removeItem(STORAGE_KEY);
    render();
    renderAccountDialog();
    showToast("Datos locales importados al hogar.");
  } catch (error) {
    showToast(error.message);
  }
});

document.querySelector("#sync-now-button").addEventListener("click", async () => {
  if (!navigator.onLine) {
    showToast("Seguís sin internet. Tus datos locales están guardados.");
    return;
  }
  const result = await refreshCloudData({ notifyIfFlushed: false });
  if (result.synced) {
    showToast("Datos actualizados desde el servidor.");
  } else {
    showToast("No se pudo conectar ahora. Se reintentará automáticamente.");
  }
});

document.querySelector("#export-backup-button").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 10);
  link.href = url;
  link.download = `finanzx-respaldo-${stamp}.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast("Copia de seguridad descargada.");
});

window.addEventListener("online", () => {
  updateSyncPill();
  refreshCloudData({ notifyIfFlushed: true });
});

window.addEventListener("offline", () => {
  authState.dbConnected = false;
  updateSyncPill();
  if (accountDialog.open) renderAccountDialog();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && navigator.onLine && authState.authenticated) {
    refreshCloudData({ notifyIfFlushed: true });
  }
});

setInterval(() => {
  if (document.visibilityState === "visible" && navigator.onLine && authState.authenticated && outboxCount > 0) {
    refreshCloudData({ notifyIfFlushed: true });
  }
}, 45000);

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((error) => {
      console.error("No se pudo registrar el modo sin conexión de FinanzX.", error);
      showToast("No se pudo activar el modo sin conexión.");
    });
  });
}

render();
bootstrapCloud();

