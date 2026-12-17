/**
 * Pure state, bot attribution, safety guard, and formatting helpers for Quant Desk Mission Control.
 * Zero DOM dependency so Node.js unit tests can import and verify directly.
 */

export const STORAGE_KEYS = Object.freeze({
  keyId: "qd_alpaca_paper_key_id",
  secretKey: "qd_alpaca_paper_secret_key",
  kaiKeyId: "qd_alpaca_kai_key_id",
  kaiSecretKey: "qd_alpaca_kai_secret_key",
  activeAccount: "qd_active_account_slot",
  refreshMs: "qd_refresh_interval_ms",
  period: "qd_chart_period",
});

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

  // ledger[symbol] = { donchian: number, mean_reversion: number, manual: number }
  const ledger = new Map();
  for (const { order } of executed) {
    const sym = String(order?.symbol || "").trim().toUpperCase();
    if (!sym) {
      continue;
    }
    const bot = parseBotFromClientOrderId(order?.client_order_id);
    const side = String(order?.side || "").trim().toLowerCase();
    const qty = safeFloat(order?.filled_qty, 0);
    if (!ledger.has(sym)) {
      ledger.set(sym, { donchian: 0, mean_reversion: 0, crypto_turnover: 0, manual: 0 });
    }
    const entry = ledger.get(sym);
    if (side === "buy") {
      entry[bot] = (entry[bot] || 0) + qty;
    } else if (side === "sell") {
      entry[bot] = Math.max(0, (entry[bot] || 0) - qty);
    }
  }

  // 2. Index active open stop-loss orders per symbol
  const stopsBySymbol = new Map();
  for (const order of safeOrders) {
    if (!isOrderOpen(order)) {
      continue;
    }
    const side = String(order?.side || "").trim().toLowerCase();
    const stopPrice = safeFloat(order?.stop_price, 0);
    if (side !== "sell" || stopPrice <= 0) {
      continue;
    }
    const sym = String(order?.symbol || "").trim().toUpperCase();
    if (!sym) {
      continue;
    }
    if (!stopsBySymbol.has(sym)) {
      stopsBySymbol.set(sym, []);
    }
    stopsBySymbol.get(sym).push({
      id: order.id || "",
      bot: parseBotFromClientOrderId(order?.client_order_id),
      stopPrice,
      qty: safeFloat(order?.qty, 0),
    });
  }

  // 3. Attribute each live position
  return safePositions.map((pos) => {
    const symbol = String(pos?.symbol || "").trim().toUpperCase();
    const qty = safeFloat(pos?.qty, 0);
    const absQty = Math.abs(qty);
    const avgEntryPrice = safeFloat(pos?.avg_entry_price, 0);
    const currentPrice = safeFloat(pos?.current_price, 0);
    const marketValue = safeFloat(pos?.market_value, absQty * currentPrice);
    const unrealizedPl = safeFloat(pos?.unrealized_pl, 0);
    const unrealizedPlpc = safeFloat(pos?.unrealized_plpc, 0);

    const rawLedger = ledger.get(symbol) || {
      donchian: 0,
      mean_reversion: 0,
      crypto_turnover: 0,
      manual: 0,
    };

    const donchianQty = floorQty(Math.min(rawLedger.donchian, absQty));
    const remainingAfterDonchian = Math.max(0, absQty - donchianQty);
    const meanRevQty = floorQty(
      Math.min(rawLedger.mean_reversion, remainingAfterDonchian)
    );
    const remainingAfterMeanRev = Math.max(0, remainingAfterDonchian - meanRevQty);
    const cryptoQty = floorQty(
      Math.min(rawLedger.crypto_turnover || 0, remainingAfterMeanRev)
    );
    const remainingForManual = floorQty(
      Math.max(0, absQty - donchianQty - meanRevQty - cryptoQty)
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
    if (remainingForManual > 0 || bots.length === 0) {
      const manualQty = bots.length === 0 ? floorQty(absQty) : remainingForManual;
      if (manualQty > 0 || bots.length === 0) {
        botShares.manual = manualQty;
        bots.push("manual");
      }
    }

    const activeStops = stopsBySymbol.get(symbol) || [];
    let stopPrice = null;
    let stopDistPct = null;
    if (activeStops.length > 0) {
      // Show the closest protective stop (highest stop price for a long position)
      stopPrice = activeStops.reduce(
        (maxPx, s) => (s.stopPrice > maxPx ? s.stopPrice : maxPx),
        0
      );
      if (currentPrice > 0 && stopPrice > 0) {
        stopDistPct = ((stopPrice - currentPrice) / currentPrice) * 100;
      }
    }

    return {
      symbol,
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
function _credKeysForSlot(slot = "main") {
  return String(slot || "main").toLowerCase() === "kai"
    ? { keyId: STORAGE_KEYS.kaiKeyId, secretKey: STORAGE_KEYS.kaiSecretKey }
    : { keyId: STORAGE_KEYS.keyId, secretKey: STORAGE_KEYS.secretKey };
}

export function loadActiveAccountSlot(storage) {
  try {
    const v = String(storage?.getItem?.(STORAGE_KEYS.activeAccount) || "main").toLowerCase();
    return v === "kai" ? "kai" : "main";
  } catch {
    return "main";
  }
}

export function saveActiveAccountSlot(storage, slot) {
  try {
    storage?.setItem?.(STORAGE_KEYS.activeAccount, slot === "kai" ? "kai" : "main");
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
