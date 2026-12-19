/**
 * Pure state, bot attribution, safety guard, and formatting helpers for Quant Desk Mission Control.
 * Zero DOM dependency so Node.js unit tests can import and verify directly.
 */

export const STORAGE_KEYS = Object.freeze({
  keyId: "qd_alpaca_paper_key_id",
  secretKey: "qd_alpaca_paper_secret_key",
  kaiKeyId: "qd_alpaca_kai_key_id",
  kaiSecretKey: "qd_alpaca_kai_secret_key",
  councilKeyId: "qd_alpaca_council_key_id",
  councilSecretKey: "qd_alpaca_council_secret_key",
  activeAccount: "qd_active_account_slot",
  refreshMs: "qd_refresh_interval_ms",
  period: "qd_chart_period",
  githubPat: "qd_github_pat",
  githubPatSessionOnly: "qd_github_pat_session_only",
  soundAlerts: "qd_sound_alerts",
  theme: "qd_hud_theme",
  compactMode: "qd_hud_compact_mode",
  auditLog: "qd_hud_audit_log",
  tradeNotes: "qd_hud_trade_notes",
  alertRules: "qd_hud_alert_rules",
  aiProvider: "qd_ai_provider",
  aiApiKey: "qd_ai_api_key",
  aiSessionOnly: "qd_ai_key_session_only",
  aiModel: "qd_ai_model",
  aiBaseUrl: "qd_ai_base_url",
  aiVoiceSettings: "qd_ai_voice_settings",
});

export function normalizeSymbolKey(symbol) {
  return String(symbol || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export const BOT_META = Object.freeze({
  donchian: Object.freeze({
    id: "donchian",
    label: "DONCHIAN",
    name: "Donchian 20/10 Trend",
    prefix: "donchian_",
    allocationPct: 50,
  }),
  mean_reversion: Object.freeze({
    id: "mean_reversion",
    label: "MEANREV",
    name: "Connors RSI(2) + IBS",
    prefix: "meanrev_",
    allocationPct: 30,
  }),
  crypto_turnover: Object.freeze({
    id: "crypto_turnover",
    label: "CRYPTO",
    name: "Crypto Turnover + Kalman",
    prefix: "crypto_",
    allocationPct: 40,
  }),
  turbo_margin: Object.freeze({
    id: "turbo_margin",
    label: "TURBO",
    name: "Turbo Margin L/S (Full Force)",
    prefix: "turbo_",
    allocationPct: 300,
  }),
  council: Object.freeze({
    id: "council",
    label: "COUNCIL",
    name: "7-Agent AI Council",
    prefix: "council_",
    allocationPct: 100,
  }),
  manual: Object.freeze({
    id: "manual",
    label: "MANUAL",
    name: "Manual / Untagged",
    prefix: null,
    allocationPct: 0,
  }),
});

export const OPEN_ORDER_STATUSES = new Set([
  "new",
  "accepted",
  "pending_new",
  "accepted_for_bidding",
  "partially_filled",
  "held",
  "stopped",
  "calculated",
  "pending_replace",
]);

/**
 * Safely parse a numeric value, returning `fallback` for null/empty/NaN/Infinity.
 */
export function safeFloat(val, fallback = 0) {
  if (val === null || val === undefined || val === "") {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Floor a share quantity to 6 decimal places so attributed shares never exceed live shares.
 */
export function floorQty(qty) {
  const n = safeFloat(qty, 0);
  if (n <= 0) {
    return 0;
  }
  return Math.floor(n * 1_000_000) / 1_000_000;
}

/**
 * Parse an ISO-8601 UTC timestamp into epoch milliseconds (or -Infinity if invalid).
 */
export function parseIsoUtcMs(ts) {
  if (!ts) {
    return Number.NEGATIVE_INFINITY;
  }
  const raw = String(ts).trim();
  if (!raw) {
    return Number.NEGATIVE_INFINITY;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * Map an Alpaca `client_order_id` to 'donchian', 'mean_reversion', 'crypto_turnover', 'turbo_margin', or 'manual'.
 * Matches `bot/common.py:parse_bot_from_client_order_id` exact prefix rules.
 */
export function parseBotFromClientOrderId(clientOrderId) {
  if (clientOrderId === null || clientOrderId === undefined) {
    return "manual";
  }
  const cid = String(clientOrderId).trim().toLowerCase();
  if (!cid) {
    return "manual";
  }
  if (cid.startsWith("donchian_")) {
    return "donchian";
  }
  if (cid.startsWith("meanrev_")) {
    return "mean_reversion";
  }
  if (cid.startsWith("crypto_")) {
    return "crypto_turnover";
  }
  if (cid.startsWith("turbo_")) {
    return "turbo_margin";
  }
  if (cid.startsWith("council_")) {
    return "council";
  }
  return "manual";
}

function getOrderTimestampMs(order) {
  const raw =
    order?.filled_at ||
    order?.updated_at ||
    order?.submitted_at ||
    order?.created_at ||
    null;
  return parseIsoUtcMs(raw);
}

/**
 * Check if an Alpaca order is currently open/active (cancelable).
 */
export function isOrderOpen(order) {
  const status = String(order?.status || "").trim().toLowerCase();
  return OPEN_ORDER_STATUSES.has(status);
}

/**
 * Reconstruct per-bot owned share counts and active stop-loss metadata for each live position.
 * Mirrors `bot/common.py:compute_bot_owned_shares` chronological UTC replay, partial-fill
 * inclusion (`filled_qty > 0`, `status !== "rejected"`), and floor clamping.
 */
export function attributePositions(positions = [], orders = []) {
  const safePositions = Array.isArray(positions) ? positions : [];
  const safeOrders = Array.isArray(orders) ? orders : [];

  // 1. Replay non-rejected executed orders in ascending UTC chronological order
  const executed = safeOrders
    .map((order, idx) => ({ order, idx, ts: getOrderTimestampMs(order) }))
    .filter(({ order }) => {
      const status = String(order?.status || "").trim().toLowerCase();
      return status !== "rejected" && safeFloat(order?.filled_qty, 0) > 0;
    })
    .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));

  // ledger[normSym] = { long: {...}, signed: {...} }
  const ledger = new Map();
  for (const { order } of executed) {
    const sym = normalizeSymbolKey(order?.symbol);
    if (!sym) {
      continue;
    }
    const bot = parseBotFromClientOrderId(order?.client_order_id);
    const side = String(order?.side || "").trim().toLowerCase();
    const qty = safeFloat(order?.filled_qty, 0);
    if (!ledger.has(sym)) {
      ledger.set(sym, {
        long: { donchian: 0, mean_reversion: 0, crypto_turnover: 0, turbo_margin: 0, council: 0, manual: 0 },
        signed: { donchian: 0, mean_reversion: 0, crypto_turnover: 0, turbo_margin: 0, council: 0, manual: 0 },
      });
    }
    const rec = ledger.get(sym);
    if (side === "buy") {
      rec.long[bot] = (rec.long[bot] || 0) + qty;
      rec.signed[bot] = (rec.signed[bot] || 0) + qty;
    } else if (side === "sell") {
      rec.long[bot] = Math.max(0, (rec.long[bot] || 0) - qty);
      rec.signed[bot] = (rec.signed[bot] || 0) - qty;
    }
  }

  // 2. Index active open stop-loss & take-profit orders per normalized symbol
  const stopsBySymbol = new Map();
  const tpsBySymbol = new Map();
  for (const order of safeOrders) {
    if (!isOrderOpen(order)) {
      continue;
    }
    const sym = normalizeSymbolKey(order?.symbol);
    if (!sym) {
      continue;
    }
    const side = String(order?.side || "").trim().toLowerCase();
    const stopPrice = safeFloat(order?.stop_price, 0);
    const limitPrice = safeFloat(order?.limit_price, 0);
    if (stopPrice > 0) {
      if (!stopsBySymbol.has(sym)) {
        stopsBySymbol.set(sym, []);
      }
      stopsBySymbol.get(sym).push({
        id: order.id || "",
        side,
        bot: parseBotFromClientOrderId(order?.client_order_id),
        stopPrice,
        qty: safeFloat(order?.qty, 0),
      });
    } else if (limitPrice > 0) {
      if (!tpsBySymbol.has(sym)) {
        tpsBySymbol.set(sym, []);
      }
      tpsBySymbol.get(sym).push({
        id: order.id || "",
        side,
        bot: parseBotFromClientOrderId(order?.client_order_id),
        tpPrice: limitPrice,
        qty: safeFloat(order?.qty, 0),
      });
    }
  }

  // 3. Attribute each live position
  return safePositions.map((pos) => {
    const symbol = String(pos?.symbol || "").trim().toUpperCase();
    const symKey = normalizeSymbolKey(symbol);
    const qty = safeFloat(pos?.qty, 0);
    const isShort = qty < 0;
    const absQty = Math.abs(qty);
    const avgEntryPrice = safeFloat(pos?.avg_entry_price, 0);
    const currentPrice = safeFloat(pos?.current_price, 0);
    const marketValue = safeFloat(pos?.market_value, absQty * currentPrice);
    const unrealizedPl = safeFloat(pos?.unrealized_pl, 0);
    const unrealizedPlpc = safeFloat(pos?.unrealized_plpc, 0);

    const rec = ledger.get(symKey);
    const rawLedger = !rec
      ? { donchian: 0, mean_reversion: 0, crypto_turnover: 0, turbo_margin: 0, manual: 0 }
      : isShort
      ? {
          donchian: Math.max(0, -rec.signed.donchian),
          mean_reversion: Math.max(0, -rec.signed.mean_reversion),
          crypto_turnover: Math.max(0, -rec.signed.crypto_turnover),
          turbo_margin: Math.max(0, -rec.signed.turbo_margin),
          council: Math.max(0, -rec.signed.council),
          manual: Math.max(0, -rec.signed.manual),
        }
      : rec.long;

    const donchianQty = floorQty(Math.min(rawLedger.donchian || 0, absQty));
    const remainingAfterDonchian = Math.max(0, absQty - donchianQty);
    const meanRevQty = floorQty(
      Math.min(rawLedger.mean_reversion || 0, remainingAfterDonchian)
    );
    const remainingAfterMeanRev = Math.max(0, remainingAfterDonchian - meanRevQty);
    const cryptoQty = floorQty(
      Math.min(rawLedger.crypto_turnover || 0, remainingAfterMeanRev)
    );
    const remainingAfterCrypto = Math.max(0, remainingAfterMeanRev - cryptoQty);
    const turboQty = floorQty(
      Math.min(rawLedger.turbo_margin || 0, remainingAfterCrypto)
    );
    const remainingAfterTurbo = Math.max(0, remainingAfterCrypto - turboQty);
    const councilQty = floorQty(
      Math.min(rawLedger.council || 0, remainingAfterTurbo)
    );
    const remainingForManual = floorQty(
      Math.max(0, absQty - donchianQty - meanRevQty - cryptoQty - turboQty - councilQty)
    );

    const botShares = {};
    const bots = [];

    if (donchianQty > 0) {
      botShares.donchian = donchianQty;
      bots.push("donchian");
    }
    if (meanRevQty > 0) {
      botShares.mean_reversion = meanRevQty;
      bots.push("mean_reversion");
    }
    if (cryptoQty > 0) {
      botShares.crypto_turnover = cryptoQty;
      bots.push("crypto_turnover");
    }
    if (turboQty > 0) {
      botShares.turbo_margin = turboQty;
      bots.push("turbo_margin");
    }
    if (councilQty > 0) {
      botShares.council = councilQty;
      bots.push("council");
    }
    if (remainingForManual > 0 || bots.length === 0) {
      const manualQty = bots.length === 0 ? floorQty(absQty) : remainingForManual;
      if (manualQty > 0 || bots.length === 0) {
        botShares.manual = manualQty;
        bots.push("manual");
      }
    }

    const closeSide = isShort ? "buy" : "sell";
    const activeStops = (stopsBySymbol.get(symKey) || []).filter(
      (s) => s.side === closeSide
    );
    let stopPrice = null;
    let stopDistPct = null;
    if (activeStops.length > 0) {
      stopPrice = isShort
        ? activeStops.reduce((minPx, s) => (s.stopPrice < minPx ? s.stopPrice : minPx), Number.POSITIVE_INFINITY)
        : activeStops.reduce((maxPx, s) => (s.stopPrice > maxPx ? s.stopPrice : maxPx), 0);
      if (currentPrice > 0 && stopPrice > 0 && Number.isFinite(stopPrice)) {
        stopDistPct = isShort
          ? ((currentPrice - stopPrice) / currentPrice) * 100
          : ((stopPrice - currentPrice) / currentPrice) * 100;
      }
    }

    const activeTps = (tpsBySymbol.get(symKey) || []).filter(
      (t) => t.side === closeSide
    );
    let tpPrice = null;
    let tpDistPct = null;
    if (activeTps.length > 0) {
      tpPrice = isShort
        ? activeTps.reduce((maxPx, t) => (t.tpPrice > maxPx ? t.tpPrice : maxPx), 0)
        : activeTps.reduce((minPx, t) => (t.tpPrice < minPx ? t.tpPrice : minPx), Number.POSITIVE_INFINITY);
      if (currentPrice > 0 && tpPrice > 0 && Number.isFinite(tpPrice)) {
        tpDistPct = isShort
          ? ((currentPrice - tpPrice) / currentPrice) * 100
          : ((tpPrice - currentPrice) / currentPrice) * 100;
      }
    }

    return {
      symbol,
      side: isShort ? "short" : "long",
      qty,
      avgEntryPrice,
      currentPrice,
      marketValue,
      unrealizedPl,
      unrealizedPlpc,
      bots,
      botShares,
      isShared: bots.length > 1,
      stopPrice,
      stopDistPct,
      activeStops,
      tpPrice,
      tpDistPct,
      activeTps,
    };
  });
}

/**
 * Filter Alpaca orders by bot attribution ('all' | 'donchian' | 'mean_reversion' | 'manual').
 */
export function filterOrdersByBot(orders = [], filter = "all") {
  const safeOrders = Array.isArray(orders) ? orders : [];
  const norm = String(filter || "all").trim().toLowerCase();
  if (!norm || norm === "all") {
    return safeOrders;
  }
  return safeOrders.filter(
    (order) => parseBotFromClientOrderId(order?.client_order_id) === norm
  );
}

/**
 * Load Alpaca Paper API credentials from a Web Storage-compatible object.
 */
export function normalizeAccountSlot(slot = "main") {
  const s = String(slot || "main").trim().toLowerCase();
  if (s === "kai") return "kai";
  if (s === "council") return "council";
  return "main";
}

function _credKeysForSlot(slot = "main") {
  const clean = normalizeAccountSlot(slot);
  if (clean === "kai") {
    return { keyId: STORAGE_KEYS.kaiKeyId, secretKey: STORAGE_KEYS.kaiSecretKey };
  }
  if (clean === "council") {
    return { keyId: STORAGE_KEYS.councilKeyId, secretKey: STORAGE_KEYS.councilSecretKey };
  }
  return { keyId: STORAGE_KEYS.keyId, secretKey: STORAGE_KEYS.secretKey };
}

export function loadActiveAccountSlot(storage) {
  try {
    return normalizeAccountSlot(storage?.getItem?.(STORAGE_KEYS.activeAccount) || "main");
  } catch {
    return "main";
  }
}

export function saveActiveAccountSlot(storage, slot) {
  try {
    storage?.setItem?.(STORAGE_KEYS.activeAccount, normalizeAccountSlot(slot));
  } catch {
    // Ignore storage errors
  }
}

export function loadCredentials(storage, slot = "main") {
  if (!storage || typeof storage.getItem !== "function") {
    return { keyId: "", secretKey: "" };
  }
  const keys = _credKeysForSlot(slot);
  try {
    const keyId = String(storage.getItem(keys.keyId) || "").trim();
    const secretKey = String(storage.getItem(keys.secretKey) || "").trim();
    return { keyId, secretKey };
  } catch {
    return { keyId: "", secretKey: "" };
  }
}

/**
 * Save Alpaca Paper API credentials to a Web Storage-compatible object.
 */
export function saveCredentials(storage, keyId, secretKey, slot = "main") {
  if (!storage || typeof storage.setItem !== "function") {
    return false;
  }
  const cleanKey = String(keyId || "").trim();
  const cleanSecret = String(secretKey || "").trim();
  if (!cleanKey || !cleanSecret) {
    return false;
  }
  const keys = _credKeysForSlot(slot);
  try {
    storage.setItem(keys.keyId, cleanKey);
    storage.setItem(keys.secretKey, cleanSecret);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove Alpaca Paper API credentials from a Web Storage-compatible object.
 */
export function clearCredentials(storage, slot = "main") {
  if (!storage || typeof storage.removeItem !== "function") {
    return;
  }
  const keys = _credKeysForSlot(slot);
  try {
    storage.removeItem(keys.keyId);
    storage.removeItem(keys.secretKey);
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Safety-locked Control Mode state machine.
 * Enforces Read-Only by default (`unlocked: false`), explicit unlock confirmation,
 * and one-time per-action confirmation tokens before any write can execute.
 */
export function createControlGuard() {
  let unlocked = false;
  let pending = null;
  let seq = 0;

  return {
    isUnlocked() {
      return unlocked;
    },

    unlock(confirmed = false) {
      if (confirmed !== true) {
        throw new Error("Explicit confirmation is required to unlock Control Mode.");
      }
      unlocked = true;
      pending = null;
      return true;
    },

    lock() {
      unlocked = false;
      pending = null;
      return false;
    },

    getPendingAction() {
      return pending ? { ...pending } : null;
    },

    cancelPendingAction() {
      pending = null;
    },

    requestAction(action) {
      if (!unlocked) {
        throw new Error("Control Mode is locked (Read-Only). Unlock Control Mode first.");
      }
      if (!action || typeof action !== "object" || !action.type) {
        throw new Error("Invalid control action payload.");
      }
      seq += 1;
      const token = `confirm_${seq}_${Date.now()}`;
      pending = { token, action: { ...action } };
      return { token, action: { ...action } };
    },

    async executeAction(token, executor) {
      if (!unlocked) {
        throw new Error("Control Mode is locked (Read-Only). Write blocked.");
      }
      if (!pending || !token || pending.token !== token) {
        throw new Error("Action confirmation token is missing or expired.");
      }
      if (typeof executor !== "function") {
        throw new Error("Action executor must be a function.");
      }
      const confirmedAction = pending.action;
      pending = null; // Consume token immediately to prevent double-execution
      return await executor(confirmedAction);
    },
  };
}

/**
 * Format dual Istanbul (TR) and New York (NY) clocks using Intl.DateTimeFormat.
 */
export function formatDualClock(date = new Date()) {
  const dt = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const timeOpts = {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  };
  const dateOpts = {
    weekday: "short",
    month: "short",
    day: "2-digit",
  };

  const tr = new Intl.DateTimeFormat("en-GB", {
    ...timeOpts,
    timeZone: "Europe/Istanbul",
  }).format(dt);
  const ny = new Intl.DateTimeFormat("en-GB", {
    ...timeOpts,
    timeZone: "America/New_York",
  }).format(dt);
  const trDate = new Intl.DateTimeFormat("en-US", {
    ...dateOpts,
    timeZone: "Europe/Istanbul",
  }).format(dt);
  const nyDate = new Intl.DateTimeFormat("en-US", {
    ...dateOpts,
    timeZone: "America/New_York",
  }).format(dt);

  return { tr, ny, trDate, nyDate };
}

/**
 * Strict URL sanitizer for external news links: allows ONLY http:// and https://.
 * Blocks javascript:, data:, vbscript:, file:, and malformed URLs.
 */
export function sanitizeUrl(url) {
  if (typeof url !== "string") {
    return null;
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
});

/**
 * Escape untrusted dynamic text before interpolating into HTML strings.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function formatCurrency(value, decimals = 2) {
  const n = safeFloat(value, Number.NaN);
  if (!Number.isFinite(n)) {
    return "—";
  }
  const abs = Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

export function formatSignedCurrency(value, decimals = 2) {
  const n = safeFloat(value, Number.NaN);
  if (!Number.isFinite(n)) {
    return "—";
  }
  const abs = Math.abs(n).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  if (n > 0) {
    return `+$${abs}`;
  }
  if (n < 0) {
    return `-$${abs}`;
  }
  return `$${abs}`;
}

export function formatSignedPercent(value, decimals = 2) {
  const n = safeFloat(value, Number.NaN);
  if (!Number.isFinite(n)) {
    return "—";
  }
  const prefix = n > 0 ? "+" : "";
  return `${prefix}${n.toFixed(decimals)}%`;
}

export function formatNumber(value, decimals = 2) {
  const n = safeFloat(value, Number.NaN);
  if (!Number.isFinite(n)) {
    return "—";
  }
  return n.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatQty(value) {
  const n = safeFloat(value, Number.NaN);
  if (!Number.isFinite(n)) {
    return "—";
  }
  if (Math.abs(n - Math.round(n)) < 1e-6) {
    return String(Math.round(n));
  }
  return Number(n.toFixed(4)).toString();
}

export function formatTimestampTR(isoStr) {
  const ms = parseIsoUtcMs(isoStr);
  if (!Number.isFinite(ms)) {
    return "—";
  }
  const dt = new Date(ms);
  return new Intl.DateTimeFormat("en-GB", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Europe/Istanbul",
  }).format(dt);
}

export function isGithubPatSessionOnly(storage) {
  try {
    return String(storage?.getItem?.(STORAGE_KEYS.githubPatSessionOnly) || "0") === "1";
  } catch {
    return false;
  }
}

export function loadGithubPat(storage, sessionStore = null) {
  try {
    const sessVal = String(sessionStore?.getItem?.(STORAGE_KEYS.githubPat) || "").trim();
    if (sessVal) return sessVal;
    return String(storage?.getItem?.(STORAGE_KEYS.githubPat) || "").trim();
  } catch {
    return "";
  }
}

export function saveGithubPat(storage, pat, { sessionOnly = false, sessionStore = null } = {}) {
  const clean = String(pat || "").trim();
  if (!clean) return false;
  try {
    if (sessionOnly && sessionStore?.setItem) {
      sessionStore.setItem(STORAGE_KEYS.githubPat, clean);
      storage?.removeItem?.(STORAGE_KEYS.githubPat);
      storage?.setItem?.(STORAGE_KEYS.githubPatSessionOnly, "1");
      return true;
    }
    if (!storage?.setItem) return false;
    storage.setItem(STORAGE_KEYS.githubPat, clean);
    storage.setItem(STORAGE_KEYS.githubPatSessionOnly, "0");
    sessionStore?.removeItem?.(STORAGE_KEYS.githubPat);
    return true;
  } catch {
    return false;
  }
}

export function clearGithubPat(storage, sessionStore = null) {
  try {
    storage?.removeItem?.(STORAGE_KEYS.githubPat);
    storage?.removeItem?.(STORAGE_KEYS.githubPatSessionOnly);
    sessionStore?.removeItem?.(STORAGE_KEYS.githubPat);
  } catch {
    // Ignore storage access errors
  }
}

export const DEFAULT_AI_VOICE_SETTINGS = Object.freeze({
  autoSpeak: true,
  handsFree: false,
  language: "auto",
  rate: 1.05,
  voiceName: "",
  includeLiveContext: true,
  micEngine: "auto",
});

export function loadAiConfig(localStore, sessionStore = null) {
  const provider =
    String(localStore?.getItem?.(STORAGE_KEYS.aiProvider) || "").trim() === "openai_compat"
      ? "openai_compat"
      : "gemini";
  const defaultModel = provider === "openai_compat" ? "gpt-4o-mini" : "gemini-3.5-flash-lite";
  const defaultBaseUrl =
    provider === "openai_compat"
      ? "https://api.openai.com/v1"
      : "https://generativelanguage.googleapis.com/v1beta";

  let sessionOnly = false;
  let apiKey = "";
  try {
    sessionOnly = String(localStore?.getItem?.(STORAGE_KEYS.aiSessionOnly) || "0") === "1";
    const sessKey = String(sessionStore?.getItem?.(STORAGE_KEYS.aiApiKey) || "").trim();
    const locKey = String(localStore?.getItem?.(STORAGE_KEYS.aiApiKey) || "").trim();
    apiKey = sessionOnly ? sessKey : locKey || sessKey;
  } catch {
    apiKey = "";
  }

  let model = defaultModel;
  let baseUrl = defaultBaseUrl;
  let voice = { ...DEFAULT_AI_VOICE_SETTINGS };
  try {
    const savedModel = String(localStore?.getItem?.(STORAGE_KEYS.aiModel) || "").trim();
    if (savedModel) model = savedModel;
    const savedBase = String(localStore?.getItem?.(STORAGE_KEYS.aiBaseUrl) || "").trim();
    if (savedBase) baseUrl = savedBase;
    const rawVoice = localStore?.getItem?.(STORAGE_KEYS.aiVoiceSettings);
    if (rawVoice) {
      const parsed = JSON.parse(rawVoice);
      if (parsed && typeof parsed === "object") {
        voice = {
          autoSpeak: parsed.autoSpeak !== false,
          handsFree: Boolean(parsed.handsFree),
          language: ["auto", "en-US", "tr-TR"].includes(parsed.language) ? parsed.language : "auto",
          rate: Math.max(0.75, Math.min(1.5, safeFloat(parsed.rate, DEFAULT_AI_VOICE_SETTINGS.rate))),
          voiceName: String(parsed.voiceName || ""),
          includeLiveContext: parsed.includeLiveContext !== false,
          micEngine: ["auto", "webspeech", "gemini_audio"].includes(parsed.micEngine)
            ? parsed.micEngine
            : "auto",
        };
      }
    }
  } catch {
    // Keep defaults on malformed JSON/storage errors
  }

  return {
    provider,
    sessionOnly,
    apiKey,
    model,
    baseUrl,
    voice,
  };
}

export function saveAiConfig(localStore, config = {}, { sessionStore = null } = {}) {
  try {
    const provider = config?.provider === "openai_compat" ? "openai_compat" : "gemini";
    const defaultModel = provider === "openai_compat" ? "gpt-4o-mini" : "gemini-3.5-flash-lite";
    const defaultBaseUrl =
      provider === "openai_compat"
        ? "https://api.openai.com/v1"
        : "https://generativelanguage.googleapis.com/v1beta";
    const sessionOnly = Boolean(config?.sessionOnly);
    const model = String(config?.model || "").trim() || defaultModel;
    const baseUrl = String(config?.baseUrl || "").trim() || defaultBaseUrl;
    const vIn = config?.voice && typeof config.voice === "object" ? config.voice : {};
    const voice = {
      autoSpeak: vIn.autoSpeak !== false,
      handsFree: Boolean(vIn.handsFree),
      language: ["auto", "en-US", "tr-TR"].includes(vIn.language) ? vIn.language : "auto",
      rate: Math.max(0.75, Math.min(1.5, safeFloat(vIn.rate, DEFAULT_AI_VOICE_SETTINGS.rate))),
      voiceName: String(vIn.voiceName || ""),
      includeLiveContext: vIn.includeLiveContext !== false,
      micEngine: ["auto", "webspeech", "gemini_audio"].includes(vIn.micEngine)
        ? vIn.micEngine
        : "auto",
    };

    localStore?.setItem?.(STORAGE_KEYS.aiProvider, provider);
    localStore?.setItem?.(STORAGE_KEYS.aiModel, model);
    localStore?.setItem?.(STORAGE_KEYS.aiBaseUrl, baseUrl);
    localStore?.setItem?.(STORAGE_KEYS.aiSessionOnly, sessionOnly ? "1" : "0");
    localStore?.setItem?.(STORAGE_KEYS.aiVoiceSettings, JSON.stringify(voice));

    if (config?.apiKey !== undefined) {
      const cleanKey = String(config.apiKey || "").trim();
      if (!cleanKey) {
        localStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
        sessionStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
      } else if (sessionOnly) {
        if (!sessionStore?.setItem) return false;
        sessionStore.setItem(STORAGE_KEYS.aiApiKey, cleanKey);
        localStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
      } else {
        if (!localStore?.setItem) return false;
        localStore.setItem(STORAGE_KEYS.aiApiKey, cleanKey);
        sessionStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function clearAiCredentials(localStore, sessionStore = null) {
  try {
    localStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
    sessionStore?.removeItem?.(STORAGE_KEYS.aiApiKey);
  } catch {
    // Ignore storage access errors
  }
}

export function loadSoundAlerts(storage) {
  try {
    return String(storage?.getItem?.(STORAGE_KEYS.soundAlerts) || "1") !== "0";
  } catch {
    return true;
  }
}

export function saveSoundAlerts(storage, enabled) {
  try {
    storage?.setItem?.(STORAGE_KEYS.soundAlerts, enabled ? "1" : "0");
  } catch {
    // Ignore storage access errors
  }
}

export function loadTheme(storage) {
  try {
    const t = String(storage?.getItem?.(STORAGE_KEYS.theme) || "blood").toLowerCase();
    return t === "contrast" || t === "light" ? t : "blood";
  } catch {
    return "blood";
  }
}

export function saveTheme(storage, theme) {
  try {
    const norm = theme === "contrast" || theme === "light" ? theme : "blood";
    storage?.setItem?.(STORAGE_KEYS.theme, norm);
  } catch {
    // Ignore storage access errors
  }
}

export function loadCompactMode(storage) {
  try {
    return String(storage?.getItem?.(STORAGE_KEYS.compactMode) || "0") === "1";
  } catch {
    return false;
  }
}

export function saveCompactMode(storage, enabled) {
  try {
    storage?.setItem?.(STORAGE_KEYS.compactMode, enabled ? "1" : "0");
  } catch {
    // Ignore storage access errors
  }
}

export function loadAlertRules(storage) {
  const defaults = { fill: true, stopHit: true, heartbeatFail: true, drawdownPct: 2.5 };
  try {
    const raw = storage?.getItem?.(STORAGE_KEYS.alertRules);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      fill: parsed?.fill !== false,
      stopHit: parsed?.stopHit !== false,
      heartbeatFail: parsed?.heartbeatFail !== false,
      drawdownPct: Math.max(0.5, safeFloat(parsed?.drawdownPct, 2.5)),
    };
  } catch {
    return defaults;
  }
}

export function saveAlertRules(storage, rules) {
  try {
    storage?.setItem?.(STORAGE_KEYS.alertRules, JSON.stringify(rules));
  } catch {
    // Ignore storage access errors
  }
}

export function loadAuditLog(storage) {
  try {
    const raw = storage?.getItem?.(STORAGE_KEYS.auditLog);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendAuditEntry(storage, entry) {
  const existing = loadAuditLog(storage);
  const next = [
    {
      ts: new Date().toISOString(),
      account: String(entry?.account || "main").toUpperCase(),
      action: String(entry?.action || "action"),
      symbol: String(entry?.symbol || "—"),
      status: String(entry?.status || "ok"),
      detail: String(entry?.detail || "").slice(0, 220),
    },
    ...existing,
  ].slice(0, 200);
  try {
    storage?.setItem?.(STORAGE_KEYS.auditLog, JSON.stringify(next));
  } catch {
    // Ignore storage access errors
  }
  return next;
}

export function clearAuditLog(storage) {
  try {
    storage?.removeItem?.(STORAGE_KEYS.auditLog);
  } catch {
    // Ignore storage access errors
  }
}

export function exportAuditCsv(entries = []) {
  const cols = ["ts", "account", "action", "symbol", "status", "detail"];
  const esc = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const lines = [cols.join(",")];
  for (const row of Array.isArray(entries) ? entries : []) {
    lines.push(cols.map((c) => esc(row?.[c])).join(","));
  }
  return lines.join("\n");
}

export function exportAuditJson(entries = []) {
  return JSON.stringify(Array.isArray(entries) ? entries : [], null, 2);
}

export function loadTradeNotes(storage) {
  try {
    const raw = storage?.getItem?.(STORAGE_KEYS.tradeNotes);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveTradeNote(storage, tradeId, note) {
  const notes = loadTradeNotes(storage);
  const cleanId = String(tradeId || "").trim();
  if (!cleanId) return notes;
  const cleanNote = String(note || "").trim();
  if (cleanNote) {
    notes[cleanId] = cleanNote.slice(0, 500);
  } else {
    delete notes[cleanId];
  }
  try {
    storage?.setItem?.(STORAGE_KEYS.tradeNotes, JSON.stringify(notes));
  } catch {
    // Ignore storage access errors
  }
  return notes;
}

/**
 * Compute pre-trade share count, notional exposure, buying power impact,
 * square-root market-impact slippage estimate, and estimated dollar risk to stop-loss.
 */
export function computeOrderImpact({
  symbol = "",
  side = "buy",
  qtyMode = "shares",
  rawQty = 0,
  price = 0,
  equity = 0,
  buyingPower = 0,
  stopPrice = null,
  atrDistPct = 2.0,
  advDollars = null,
  sigmaDaily = null,
} = {}) {
  const cleanSym = String(symbol || "").trim().toUpperCase();
  const isCrypto = cleanSym.includes("/") || (cleanSym.endsWith("USD") && cleanSym.length >= 6);
  const px = Math.max(0, safeFloat(price, 0));
  const eq = Math.max(0, safeFloat(equity, 0));
  const bp = Math.max(0, safeFloat(buyingPower, eq));
  const qIn = Math.max(0, safeFloat(rawQty, 0));
  const mode = String(qtyMode || "shares").toLowerCase();

  let notional = 0;
  let shares = 0;
  if (mode === "notional") {
    notional = qIn;
    shares = px > 0 ? notional / px : 0;
  } else if (mode === "pct_equity") {
    notional = eq * (qIn / 100);
    shares = px > 0 ? notional / px : 0;
  } else {
    shares = qIn;
    notional = shares * px;
  }

  const bpImpactPct = bp > 0 ? (notional / bp) * 100 : 0;
  const eqPct = eq > 0 ? (notional / eq) * 100 : 0;

  const stop = safeFloat(stopPrice, 0);
  let dollarRisk = 0;
  if (stop > 0 && px > 0 && shares > 0) {
    dollarRisk = Math.abs(px - stop) * shares;
  } else if (notional > 0) {
    dollarRisk = notional * (Math.max(0.25, safeFloat(atrDistPct, 2.0)) / 100);
  }
  const riskPctOfEquity = eq > 0 ? (dollarRisk / eq) * 100 : 0;

  const estAdv = Math.max(100_000, safeFloat(advDollars, isCrypto ? 15_000_000 : 40_000_000));
  const sigD = Math.max(0.004, safeFloat(sigmaDaily, isCrypto ? 0.028 : 0.015));
  const spreadBps = isCrypto ? 10.0 : 4.0;
  const slippageBps =
    notional > 0 ? Math.min(250, 0.1 * sigD * Math.sqrt(notional / estAdv) * 10_000) : 0;
  const estCostUsd = notional * ((spreadBps * 0.5 + slippageBps) / 10_000);

  const warnings = [];
  if (bp > 0 && notional > bp) {
    warnings.push("Order notional exceeds available buying power.");
  }
  if (!cleanSym) {
    warnings.push("Symbol is empty.");
  }
  if (shares <= 0 && notional <= 0) {
    warnings.push("Enter a positive quantity or notional size.");
  }

  return {
    symbol: cleanSym,
    side: String(side || "buy").toLowerCase(),
    shares,
    notional,
    bpImpactPct,
    eqPct,
    dollarRisk,
    riskPctOfEquity,
    spreadBps: Number(spreadBps.toFixed(1)),
    slippageBps: Number(slippageBps.toFixed(2)),
    estCostUsd: Number(estCostUsd.toFixed(2)),
    warnings,
  };
}

/**
 * Evaluate portfolio intraday loss against configured Max Daily Drawdown %.
 */
export function checkCircuitBreaker({ account = null, maxDailyLossPct = 0 } = {}) {
  const limitAbs = Math.max(0, Math.abs(safeFloat(maxDailyLossPct, 0)));
  const equity = safeFloat(account?.equity, 0);
  const lastEquity = safeFloat(account?.last_equity ?? account?.equity, equity);
  const dayPnl = equity - lastEquity;
  const dayPnlPct = lastEquity > 0 ? (dayPnl / lastEquity) * 100 : 0;
  const tripped = limitAbs > 0 && lastEquity > 0 && dayPnlPct <= -limitAbs;

  return {
    tripped,
    dayPnl,
    dayPnlPct,
    limitPct: -limitAbs,
    message: tripped
      ? `DAILY LOSS CIRCUIT BREAKER TRIPPED (${dayPnlPct.toFixed(2)}% <= -${limitAbs.toFixed(2)}%) — Bot entries paused.`
      : "",
  };
}

/**
 * Compute live Portfolio Heat and 'What If All Stops Hit' risk from attributed positions.
 */
export function computeLivePortfolioHeat({
  attributedPositions = [],
  equity = 0,
  unstoppedFallbackPct = 0.04,
} = {}) {
  const safeEq = Math.max(0, safeFloat(equity, 0));
  let totalRiskUsd = 0;
  let whatIfAllStopsHitUsd = 0;
  let stoppedCount = 0;
  let unstoppedCount = 0;

  for (const pos of Array.isArray(attributedPositions) ? attributedPositions : []) {
    const absQty = Math.abs(safeFloat(pos?.qty, 0));
    const curPx = Math.max(0, safeFloat(pos?.currentPrice, 0));
    const stopPx = pos?.stopPrice !== null && pos?.stopPrice !== undefined ? safeFloat(pos.stopPrice, 0) : 0;
    if (absQty <= 0 || curPx <= 0) continue;

    if (stopPx > 0) {
      const lossPerShare =
        pos.side === "short" ? Math.max(0, stopPx - curPx) : Math.max(0, curPx - stopPx);
      const rUsd = absQty * lossPerShare;
      totalRiskUsd += rUsd;
      whatIfAllStopsHitUsd += rUsd;
      stoppedCount += 1;
    } else {
      const fallbackUsd = absQty * curPx * unstoppedFallbackPct;
      totalRiskUsd += fallbackUsd;
      unstoppedCount += 1;
    }
  }

  return {
    heatPct: safeEq > 0 ? (totalRiskUsd / safeEq) * 100 : 0,
    totalRiskUsd,
    whatIfAllStopsHitUsd,
    whatIfAllStopsHitPct: safeEq > 0 ? (whatIfAllStopsHitUsd / safeEq) * 100 : 0,
    stoppedCount,
    unstoppedCount,
  };
}

/**
 * Group open positions by GICS Sector / Crypto using evidence sectorMap.
 */
export function computeSectorExposure({
  positions = [],
  equity = 0,
  sectorMap = {},
} = {}) {
  const safeEq = Math.max(1, safeFloat(equity, 0));
  const totals = new Map();
  for (const pos of Array.isArray(positions) ? positions : []) {
    const sym = String(pos?.symbol || "").trim().toUpperCase();
    const norm = normalizeSymbolKey(sym);
    const mv = Math.abs(safeFloat(pos?.market_value ?? pos?.marketValue, 0));
    if (!sym || mv <= 0) continue;
    const isCrypto =
      String(pos?.asset_class || "").toLowerCase() === "crypto" ||
      sym.includes("/") ||
      (sym.endsWith("USD") && sym.length >= 6);
    const sec =
      sectorMap?.[sym] ||
      sectorMap?.[norm] ||
      (isCrypto ? "Crypto" : "Other Equities");
    totals.set(sec, (totals.get(sec) || 0) + mv);
  }
  return Array.from(totals.entries())
    .map(([sector, value]) => ({
      sector,
      value,
      pctEq: (value / safeEq) * 100,
    }))
    .sort((a, b) => b.value - a.value);
}

/**
 * Pair filled chronological buy/sell orders into realized round-trip Trade Journal entries.
 */
export function pairClosedTradesForJournal(orders = []) {
  const filled = (Array.isArray(orders) ? orders : [])
    .map((o, idx) => ({
      o,
      idx,
      tsMs: parseIsoUtcMs(o?.filled_at || o?.updated_at || o?.submitted_at || o?.created_at),
    }))
    .filter(
      ({ o }) =>
        String(o?.status || "").trim().toLowerCase() === "filled" &&
        safeFloat(o?.filled_qty, 0) > 0 &&
        safeFloat(o?.filled_avg_price, 0) > 0
    )
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));

  const lots = new Map(); // normSym -> { side, qty, avgPx, bot, openedAt }
  const closed = [];

  for (const { o } of filled) {
    const rawSym = String(o.symbol || "").trim().toUpperCase();
    const key = normalizeSymbolKey(rawSym);
    const orderSide = String(o.side || "").trim().toLowerCase();
    const qty = safeFloat(o.filled_qty, 0);
    const px = safeFloat(o.filled_avg_price, 0);
    const bot = parseBotFromClientOrderId(o.client_order_id);
    const ts = o.filled_at || o.updated_at || o.submitted_at || "";

    const cur = lots.get(key);
    if (!cur || cur.qty <= 1e-8) {
      lots.set(key, { symbol: rawSym, side: orderSide, qty, avgPx: px, bot, openedAt: ts });
      continue;
    }

    if (cur.side === orderSide) {
      const nextQty = cur.qty + qty;
      cur.avgPx = (cur.avgPx * cur.qty + px * qty) / nextQty;
      cur.qty = nextQty;
      continue;
    }

    const matchQty = Math.min(cur.qty, qty);
    const isLong = cur.side === "buy";
    const pnlUsd = isLong ? (px - cur.avgPx) * matchQty : (cur.avgPx - px) * matchQty;
    const costBasis = cur.avgPx * matchQty;
    const pnlPct = costBasis > 0 ? (pnlUsd / costBasis) * 100 : 0;

    closed.push({
      id: String(o.id || `${key}_${ts}_${closed.length}`),
      symbol: cur.symbol || rawSym,
      side: isLong ? "long" : "short",
      bot: bot !== "manual" ? bot : cur.bot,
      qty: matchQty,
      entryPx: cur.avgPx,
      exitPx: px,
      pnlUsd,
      pnlPct,
      entryAt: cur.openedAt,
      exitAt: ts,
    });

    const rem = qty - matchQty;
    if (cur.qty - matchQty > 1e-8) {
      cur.qty -= matchQty;
    } else if (rem > 1e-8) {
      lots.set(key, { symbol: rawSym, side: orderSide, qty: rem, avgPx: px, bot, openedAt: ts });
    } else {
      lots.delete(key);
    }
  }

  return closed.reverse();
}


