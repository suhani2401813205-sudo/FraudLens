/*
 * live-store.js
 * -----------------------------------------------------------------------
 * Included on all four pages. Responsibilities:
 *   1. Connect to the Node backend via Socket.io and show connection status
 *   2. Keep a rolling window of recent transactions in localStorage, so
 *      every page (not just Live Monitor) can read live/recent data —
 *      even right after a full page navigation, which loses in-memory JS state
 *   3. Highlight the active sidebar link based on <body data-page="...">
 *   4. Dispatch DOM events ("fraudlens:init", "fraudlens:transaction") that
 *      each page's own script listens for, to render its own UI
 *
 * Change this if the Node backend runs somewhere other than localhost:5000
 */
// Change this in js/config.js after deploying — not here.
const NODE_URL = window.FRAUDLENS_NODE_URL || "http://localhost:5000";
const STORE_KEY = "fraudlens_transactions";
const SELECTED_KEY = "fraudlens_selected";
const SETTINGS_KEY = "fraudlens_settings";
const MAX_STORED = 200; // rolling window cap

// ---------- Risk threshold settings (editable on the Alerts & Rules page) ----------
const DEFAULT_SETTINGS = { mediumThreshold: 40, highThreshold: 75 };

function getSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings(partial) {
  const merged = { ...getSettings(), ...partial };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  return merged;
}

// ---------- Formatting / risk helpers (shared by every page) ----------
// Thresholds are read fresh each call, so changing them on the Alerts &
// Rules page immediately affects every page's risk pills, KPI counts,
// and ring detection — no page-specific threshold logic anywhere else.
function riskPillClass(riskScore) {
  const { mediumThreshold, highThreshold } = getSettings();
  if (riskScore >= highThreshold) return "high";
  if (riskScore >= mediumThreshold) return "medium";
  return "low";
}
function riskLabel(cls) {
  return cls === "high" ? "High" : cls === "medium" ? "Medium" : "Low";
}
function formatINR(n) {
  return "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

// ---------- Persistent store (localStorage-backed) ----------
function getStoredTransactions() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || [];
  } catch {
    return [];
  }
}

// Wipes the stored transaction history (e.g. old duplicates from before
// de-duplication existed, or just to start a fresh demo). Does NOT
// reload the page — callers should re-render/reset their own UI after.
function clearStore() {
  localStorage.removeItem(STORE_KEY);
}

function addStoredTransaction(txn) {
  const list = getStoredTransactions();

  // De-dupe: the same transaction (same step/accounts/amount) showing up
  // again — e.g. because replay.py was re-run — would otherwise inflate
  // Network View's "connections" count and total-moved figures with
  // repeats of the same real transaction, not genuinely new activity.
  const isDuplicate = list.some((existing) =>
    existing.step === txn.step &&
    existing.nameOrig === txn.nameOrig &&
    existing.nameDest === txn.nameDest &&
    existing.amount === txn.amount
  );
  if (isDuplicate) return null; // signal to callers: don't count/render/notify this one

  // Give each transaction a stable-enough id for this session (no real
  // transaction id exists upstream yet) so pages can key off it.
  txn._id = `${txn.step}-${txn.nameOrig}-${txn.nameDest}-${Date.now()}`;
  // Store the REAL arrival time once, here — not recomputed every time
  // a row is rendered. Without this, reopening/reloading the page makes
  // every stored row show the reload moment as its "Time", not when it
  // actually arrived.
  txn._receivedAt = Date.now();
  list.unshift(txn);
  if (list.length > MAX_STORED) list.length = MAX_STORED;
  localStorage.setItem(STORE_KEY, JSON.stringify(list));
  return txn;
}

function setSelectedTransaction(txn) {
  sessionStorage.setItem(SELECTED_KEY, JSON.stringify(txn));
}
function getSelectedTransaction() {
  try {
    return JSON.parse(sessionStorage.getItem(SELECTED_KEY));
  } catch {
    return null;
  }
}

// ---------- Local UI settings (per-browser preferences, not backend state) ----------
const LOCAL_SETTINGS_KEY = "fraudlens_local_settings";
const DEFAULT_LOCAL_SETTINGS = { showShap: true, notifyBrowser: false };

function getLocalSettings() {
  try {
    return { ...DEFAULT_LOCAL_SETTINGS, ...JSON.parse(localStorage.getItem(LOCAL_SETTINGS_KEY)) };
  } catch {
    return { ...DEFAULT_LOCAL_SETTINGS };
  }
}
function setLocalSetting(key, value) {
  const current = getLocalSettings();
  current[key] = value;
  localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(current));
  return current;
}

async function enableBrowserNotifications() {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  const permission = await Notification.requestPermission();
  return permission === "granted";
}

function maybeNotify(txn) {
  const settings = getLocalSettings();
  if (!settings.notifyBrowser) return;
  if ((txn.risk_score || 0) < 75) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;

  new Notification("FraudLens — High risk transaction", {
    body: `${txn.nameOrig} → ${txn.nameDest} · ${formatINR(txn.amount)} · risk ${txn.risk_score}%`,
  });
}

// Every row/card that represents a transaction should call this so
// clicking it anywhere in the app goes to the same Transaction Detail page.
function goToDetail(txn) {
  setSelectedTransaction(txn);
  window.location.href = "transaction.html";
}

// ---------- Sidebar active-state ----------
function highlightActiveNav() {
  const current = document.body.dataset.page;
  document.querySelectorAll(".nav-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.page === current);
  });
}

// ---------- Socket.io connection (shared status indicator) ----------
function initLiveStore() {
  highlightActiveNav();

  const statusDot = document.getElementById("live-dot");
  const statusText = document.getElementById("stream-status-text");

  function setStatus(connected, message) {
    if (statusDot) statusDot.classList.toggle("offline", !connected);
    if (statusText) statusText.textContent = message;
  }

  // Let the page render whatever it already has in storage immediately,
  // before any new socket events arrive (important after a page navigation).
  document.dispatchEvent(new CustomEvent("fraudlens:init", { detail: getStoredTransactions() }));

  if (typeof io === "undefined") {
    setStatus(false, "Socket.io library failed to load");
    return;
  }

  // Render's free tier sleeps when idle; the first connection can take up to a minute.
  setStatus(false, "Waking up servers… this can take up to a minute");

  const socket = io(NODE_URL);

  function streamLabel() {
    return window.__demoMode === "fraud"
      ? "Demo mode · fraud patterns injected"
      : "Simulated stream · normal traffic";
  }

  socket.on("connect", async () => {
    setStatus(true, "Connected — starting simulated stream");
    // Start the (normal-traffic) stream so the dashboard is alive on first view.
    // Idempotent: harmless if it is already running.
    try {
      await fetch(`${NODE_URL}/api/demo/start`, { method: "POST" });
      const status = await (await fetch(`${NODE_URL}/api/demo/status`)).json();
      window.__demoMode = status.mode;
      document.dispatchEvent(new CustomEvent("fraudlens:demoStatus", { detail: status }));
    } catch {
      /* the socket status text already tells the user what is going on */
    }
  });
  socket.on("disconnect", () => setStatus(false, "Disconnected — reconnecting…"));
  socket.on("connect_error", () => setStatus(false, "Waking up servers… this can take up to a minute"));

  // routes/predict.js emits io.emit("transaction", {...transaction, ...result})
  socket.on("transaction", (txn) => {
    setStatus(true, streamLabel());
    const stored = addStoredTransaction(txn);
    if (!stored) return; // duplicate — already in the store, don't double-count it anywhere
    maybeNotify(stored);
    document.dispatchEvent(new CustomEvent("fraudlens:transaction", { detail: stored }));
  });

  // routes/actions.js emits io.emit("action", record) when any analyst
  // takes an action (Hold/Review/False positive) on any open page
  socket.on("action", (record) => {
    document.dispatchEvent(new CustomEvent("fraudlens:action", { detail: record }));
  });

  // routes/settings.js emits io.emit("settings", settings) when the
  // detection toggle changes — keeps every open page in sync
  socket.on("settings", (settings) => {
    document.dispatchEvent(new CustomEvent("fraudlens:settings", { detail: settings }));
  });

  // routes/demo.js emits io.emit("demoStatus", {running, startedAt}) when
  // the bundled "Run Live Demo" button starts/finishes a self-contained run
  socket.on("demoStatus", (status) => {
    window.__demoMode = status.mode;
    setStatus(true, streamLabel());
    document.dispatchEvent(new CustomEvent("fraudlens:demoStatus", { detail: status }));
  });
}

async function fetchBackendSettings() {
  const response = await fetch(`${NODE_URL}/api/settings`);
  if (!response.ok) throw new Error(`Failed to load settings (${response.status})`);
  return response.json();
}

async function updateBackendSettings(partial) {
  const response = await fetch(`${NODE_URL}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(partial),
  });
  if (!response.ok) throw new Error(`Failed to update settings (${response.status})`);
  return response.json();
}

// ---------- Analyst actions (Hold / Send for review / Mark as false positive) ----------
async function submitAction(action, transaction) {
  const response = await fetch(`${NODE_URL}/api/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, transaction }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${response.status})`);
  }
  return response.json();
}

async function fetchRecentActions(limit = 20) {
  const response = await fetch(`${NODE_URL}/api/actions?limit=${limit}`);
  if (!response.ok) throw new Error(`Failed to load actions (${response.status})`);
  return response.json();
}

// ---------- Demo mode triggers (backend simulates the stream — no local terminal needed) ----------
async function startLiveDemo() { // switch to fraud-injection mode
  const response = await fetch(`${NODE_URL}/api/demo/inject`, { method: "POST" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not start demo (${response.status})`);
  return body;
}

async function stopLiveDemo() { // back to normal traffic (the stream itself keeps running)
  const response = await fetch(`${NODE_URL}/api/demo/normal`, { method: "POST" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Could not switch to normal traffic (${response.status})`);
  return body;
}

document.addEventListener("DOMContentLoaded", initLiveStore);