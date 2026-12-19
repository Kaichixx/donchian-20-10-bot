/**
 * Direct browser Alpaca Paper API client + realistic deterministic Demo Mode snapshot provider.
 * Zero DOM dependency so Node.js tests can verify with mocked fetch.
 */

export const PAPER_BASE_URL = "https://paper-api.alpaca.markets";
export const DATA_BASE_URL = "https://data.alpaca.markets";

export const PERIOD_TIMEFRAME_MAP = Object.freeze({
  "1D": "5Min",
  "1W": "15Min",
  "1M": "1D",
  "3M": "1D",
});

export const CHART_TIMEFRAME_MAP = Object.freeze({
  "1Min": "1Min",
  "5Min": "5Min",
  "15Min": "15Min",
  "1H": "1H",
  "1D": "1D",
});

const KNOWN_CRYPTO_BASES = new Set([
  "BTC", "ETH", "SOL", "AVAX", "LINK", "DOGE", "LTC", "UNI", "AAVE",
  "BCH", "DOT", "XRP", "ADA", "SHIB", "MATIC", "CRV", "SUSHI", "MKR",
  "GRT", "BAT", "ALGO", "XTZ", "XLM", "ATOM", "FIL", "NEAR", "APT",
  "ARB", "OP", "SUI", "PEPE",
]);

export function isCryptoSymbol(symbol) {
  const clean = String(symbol || "").trim().toUpperCase();
  if (!clean) return false;
  if (clean.includes("/")) return true;
  for (const quote of ["USDT", "USDC", "USD"]) {
    if (clean.endsWith(quote) && clean.length > quote.length) {
      const base = clean.slice(0, -quote.length);
      if (KNOWN_CRYPTO_BASES.has(base)) return true;
    }
  }
  return false;
}

export function formatCryptoPair(symbol) {
  const clean = String(symbol || "").trim().toUpperCase();
  if (!clean) return "";
  if (clean.includes("/")) return clean;
  for (const quote of ["USDT", "USDC", "USD"]) {
    if (clean.endsWith(quote) && clean.length > quote.length) {
      return `${clean.slice(0, -quote.length)}/${quote}`;
    }
  }
  return `${clean}/USD`;
}

export class AlpacaApiError extends Error {
  constructor(message, { status = 0, code = "API_ERROR" } = {}) {
    super(message);
    this.name = "AlpacaApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Redact any accidental echo of API keys or secrets from error strings.
 */
function redactSecrets(text, keyId, secretKey) {
  let out = String(text || "");
  if (keyId && keyId.length >= 4) {
    out = out.split(keyId).join("[REDACTED_KEY]");
  }
  if (secretKey && secretKey.length >= 4) {
    out = out.split(secretKey).join("[REDACTED_SECRET]");
  }
  return out;
}

export class AlpacaBrowserClient {
  constructor({
    keyId,
    secretKey,
    baseUrl = PAPER_BASE_URL,
    dataBaseUrl = DATA_BASE_URL,
    fetchImpl = null,
  } = {}) {
    this.keyId = String(keyId || "").trim();
    this.secretKey = String(secretKey || "").trim();
    this.baseUrl = String(baseUrl || PAPER_BASE_URL).replace(/\/+$/, "");
    this.dataBaseUrl = String(dataBaseUrl || DATA_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl =
      fetchImpl ||
      (typeof globalThis.fetch === "function"
        ? (...args) => globalThis.fetch(...args)
        : null);
  }

  hasCredentials() {
    return Boolean(this.keyId && this.secretKey);
  }

  _buildHeaders({ requireAuth = true, hasBody = false } = {}) {
    if (requireAuth && !this.hasCredentials()) {
      throw new AlpacaApiError("Alpaca Paper API keys are not configured.", {
        status: 0,
        code: "MISSING_KEYS",
      });
    }
    const headers = {
      Accept: "application/json",
    };
    if (this.hasCredentials()) {
      headers["APCA-API-KEY-ID"] = this.keyId;
      headers["APCA-API-SECRET-KEY"] = this.secretKey;
    }
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  async _request(method, path, params = null, options = {}) {
    if (typeof this.fetchImpl !== "function") {
      throw new AlpacaApiError("Fetch API is not available in this environment.", {
        status: 0,
        code: "NO_FETCH",
      });
    }

    const { body = null, baseUrl = null, requireAuth = true } = options || {};
    const root = String(baseUrl || this.baseUrl).replace(/\/+$/, "");
    const url = new URL(`${root}${path}`);
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const hasBody = body !== null && body !== undefined;
    const init = {
      method,
      headers: this._buildHeaders({ requireAuth, hasBody }),
    };
    if (hasBody) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetchImpl(url.toString(), init);
    } catch (err) {
      const cleanMsg = redactSecrets(err?.message || "Network error", this.keyId, this.secretKey);
      throw new AlpacaApiError(
        `Network/CORS error contacting Alpaca Paper API: ${cleanMsg}`,
        { status: 0, code: "NETWORK_ERROR" }
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new AlpacaApiError(
        "Authentication failed (401/403). Verify your Alpaca Paper API Key ID and Secret Key.",
        { status: response.status, code: "AUTH_ERROR" }
      );
    }

    if (response.status === 429) {
      throw new AlpacaApiError(
        "Alpaca API rate limit reached (429). Auto-refresh will retry shortly.",
        { status: 429, code: "RATE_LIMIT" }
      );
    }

    if (response.status === 204) {
      return null;
    }

    const text = typeof response.text === "function" ? await response.text() : "";

    if (!response.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.message || parsed?.error || text;
      } catch {
        // Use raw text
      }
      const safeDetail = redactSecrets(detail, this.keyId, this.secretKey).slice(0, 220);
      throw new AlpacaApiError(
        `Alpaca ${method} ${path} failed (${response.status}): ${safeDetail || "Unknown error"}`,
        { status: response.status, code: "HTTP_ERROR" }
      );
    }

    if (!text) {
      return null;
    }

    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async getAccount() {
    return this._request("GET", "/v2/account");
  }

  async getClock() {
    return this._request("GET", "/v2/clock");
  }

  async getPositions() {
    const data = await this._request("GET", "/v2/positions");
    return Array.isArray(data) ? data : [];
  }

  async getOrders(limit = 100) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const data = await this._request("GET", "/v2/orders", {
      status: "all",
      limit: safeLimit,
      direction: "desc",
    });
    return Array.isArray(data) ? data : [];
  }

  async getPortfolioHistory(period = "1M") {
    const cleanPeriod = Object.prototype.hasOwnProperty.call(PERIOD_TIMEFRAME_MAP, period)
      ? period
      : "1M";
    const timeframe = PERIOD_TIMEFRAME_MAP[cleanPeriod];
    return this._request("GET", "/v2/account/portfolio/history", {
      period: cleanPeriod,
      timeframe,
    });
  }

  async submitOrder(orderPayload) {
    const raw = orderPayload && typeof orderPayload === "object" ? orderPayload : {};
    const symbol = String(raw.symbol || "").trim().toUpperCase();
    const side = String(raw.side || "").trim().toLowerCase();
    if (!symbol) {
      throw new AlpacaApiError("Symbol is required to place an order.", {
        status: 400,
        code: "INVALID_SYMBOL",
      });
    }
    if (side !== "buy" && side !== "sell") {
      throw new AlpacaApiError("Order side must be 'buy' or 'sell'.", {
        status: 400,
        code: "INVALID_SIDE",
      });
    }

    const payload = {
      symbol: isCryptoSymbol(symbol) ? formatCryptoPair(symbol) : symbol,
      side,
      type: String(raw.type || "market").toLowerCase(),
      time_in_force: String(raw.time_in_force || (isCryptoSymbol(symbol) ? "gtc" : "day")).toLowerCase(),
    };
    if (raw.qty != null && raw.qty !== "") payload.qty = String(raw.qty);
    if (raw.notional != null && raw.notional !== "") payload.notional = String(raw.notional);
    if (raw.limit_price != null && raw.limit_price !== "") payload.limit_price = String(raw.limit_price);
    if (raw.stop_price != null && raw.stop_price !== "") payload.stop_price = String(raw.stop_price);
    if (raw.extended_hours !== undefined) payload.extended_hours = Boolean(raw.extended_hours);
    payload.client_order_id =
      String(raw.client_order_id || "").trim() ||
      `manual_${symbol.replace(/[^A-Z0-9]/g, "")}_${Date.now()}`;

    if (raw.order_class) {
      payload.order_class = String(raw.order_class).toLowerCase();
    }
    if (raw.take_profit && typeof raw.take_profit === "object") {
      payload.take_profit = { limit_price: String(raw.take_profit.limit_price) };
    } else if (raw.takeProfitPrice != null && raw.takeProfitPrice !== "") {
      payload.take_profit = { limit_price: String(raw.takeProfitPrice) };
    }
    if (raw.stop_loss && typeof raw.stop_loss === "object") {
      payload.stop_loss = { stop_price: String(raw.stop_loss.stop_price) };
      if (raw.stop_loss.limit_price != null) {
        payload.stop_loss.limit_price = String(raw.stop_loss.limit_price);
      }
    } else if (raw.stopLossPrice != null && raw.stopLossPrice !== "") {
      payload.stop_loss = { stop_price: String(raw.stopLossPrice) };
    }
    if ((payload.take_profit || payload.stop_loss) && !payload.order_class && !isCryptoSymbol(symbol)) {
      payload.order_class = payload.take_profit && payload.stop_loss ? "bracket" : "oto";
    }

    return this._request("POST", "/v2/orders", null, { body: payload });
  }

  async replaceOrder(orderId, patch = {}) {
    const cleanId = String(orderId || "").trim();
    if (!cleanId) {
      throw new AlpacaApiError("Order ID is required to replace an order.", {
        status: 400,
        code: "INVALID_ORDER_ID",
      });
    }
    const payload = {};
    for (const key of ["qty", "time_in_force", "limit_price", "stop_price", "trail", "client_order_id"]) {
      if (patch?.[key] !== undefined && patch?.[key] !== null && patch?.[key] !== "") {
        payload[key] = String(patch[key]);
      }
    }
    return this._request("PATCH", `/v2/orders/${encodeURIComponent(cleanId)}`, null, {
      body: payload,
    });
  }

  async closePosition(symbol, opts = {}) {
    const cleanSymbol = String(symbol || "").trim().toUpperCase();
    if (!cleanSymbol) {
      throw new AlpacaApiError("Symbol is required to close a position.", {
        status: 400,
        code: "INVALID_SYMBOL",
      });
    }
    const params = {};
    if (opts?.percentage != null && opts.percentage !== "") {
      params.percentage = String(opts.percentage);
    } else if (opts?.qty != null && opts.qty !== "") {
      params.qty = String(opts.qty);
    } else if (opts?.cancelOrders !== false) {
      params.cancel_orders = "true";
    }
    return this._request(
      "DELETE",
      `/v2/positions/${encodeURIComponent(cleanSymbol)}`,
      params
    );
  }

  async cancelOrder(orderId) {
    const cleanId = String(orderId || "").trim();
    if (!cleanId) {
      throw new AlpacaApiError("Order ID is required to cancel an order.", {
        status: 400,
        code: "INVALID_ORDER_ID",
      });
    }
    return this._request("DELETE", `/v2/orders/${encodeURIComponent(cleanId)}`);
  }

  async cancelAllOrders() {
    return this._request("DELETE", "/v2/orders");
  }

  async flattenAll() {
    return this._request("DELETE", "/v2/positions", { cancel_orders: "true" });
  }

  async getBars(symbol = "SPY", timeframe = "15Min", limit = 80, { basePrice = null } = {}) {
    const cleanSymbol = String(symbol || "SPY").trim().toUpperCase();
    const tf = CHART_TIMEFRAME_MAP[timeframe] || "15Min";
    const safeLimit = Math.max(10, Math.min(250, Math.round(Number(limit) || 80)));
    const crypto = isCryptoSymbol(cleanSymbol);

    const lookbackDaysMap = {
      "1Min": 4,
      "5Min": 7,
      "15Min": 14,
      "1H": 45,
      "1D": Math.max(180, Math.ceil(safeLimit * 1.7)),
    };
    const daysBack = lookbackDaysMap[tf] || 30;
    const startIso = new Date(Date.now() - daysBack * 86400_000).toISOString();

    if (crypto) {
      const pair = formatCryptoPair(cleanSymbol);
      const data = await this._request(
        "GET",
        "/v1beta3/crypto/us/bars",
        {
          symbols: pair,
          timeframe: tf,
          start: startIso,
          limit: String(safeLimit),
          sort: "desc",
        },
        { baseUrl: this.dataBaseUrl, requireAuth: false }
      );
      const rawBars = Array.isArray(data?.bars?.[pair]) ? data.bars[pair] : [];
      const bars = rawBars
        .slice()
        .reverse()
        .map((b) => ({
          t: b.t,
          o: Number(b.o),
          h: Number(b.h),
          l: Number(b.l),
          c: Number(b.c),
          v: Number(b.v || 0),
        }))
        .filter((b) => Number.isFinite(b.c));
      return { symbol: pair, timeframe: tf, bars, source: "alpaca-crypto" };
    }

    if (!this.hasCredentials()) {
      return {
        symbol: cleanSymbol,
        timeframe: tf,
        bars: generateDemoBars(cleanSymbol, tf, safeLimit, basePrice),
        source: "demo",
      };
    }

    const data = await this._request(
      "GET",
      `/v2/stocks/${encodeURIComponent(cleanSymbol)}/bars`,
      {
        timeframe: tf,
        start: startIso,
        limit: String(safeLimit),
        feed: "iex",
        adjustment: "split",
        sort: "desc",
      },
      { baseUrl: this.dataBaseUrl, requireAuth: true }
    );
    const rawBars = Array.isArray(data?.bars) ? data.bars : [];
    const bars = rawBars
      .slice()
      .reverse()
      .map((b) => ({
        t: b.t,
        o: Number(b.o),
        h: Number(b.h),
        l: Number(b.l),
        c: Number(b.c),
        v: Number(b.v || 0),
      }))
      .filter((b) => Number.isFinite(b.c));

    if (!bars.length) {
      return {
        symbol: cleanSymbol,
        timeframe: tf,
        bars: generateDemoBars(cleanSymbol, tf, safeLimit, basePrice),
        source: "demo-fallback",
      };
    }
    return { symbol: cleanSymbol, timeframe: tf, bars, source: "alpaca-iex" };
  }
}

/**
 * Build deterministic equity history series for Demo Mode across 1D / 1W / 1M / 3M and all 3 accounts.
 */
function buildDemoHistory(period = "1M", accountSlot = "main") {
  const slot = String(accountSlot || "main").trim().toLowerCase();
  const slotConfigs = {
    main: {
      endEq: 112846.4,
      "1D": { count: 24, stepSec: 900, base: 111120.0, drift: 62.5, amp: 240 },
      "1W": { count: 32, stepSec: 3600 * 4, base: 108450.0, drift: 122.0, amp: 460 },
      "1M": { count: 30, stepSec: 86400, base: 103900.0, drift: 265.0, amp: 780 },
      "3M": { count: 45, stepSec: 86400 * 2, base: 98400.0, drift: 295.0, amp: 1250 },
    },
    kai: {
      endEq: 1148920.5,
      "1D": { count: 24, stepSec: 900, base: 1116400.0, drift: 1180.0, amp: 3200 },
      "1W": { count: 32, stepSec: 3600 * 4, base: 1084200.0, drift: 1920.0, amp: 6400 },
      "1M": { count: 30, stepSec: 86400, base: 1026500.0, drift: 3750.0, amp: 11200 },
      "3M": { count: 45, stepSec: 86400 * 2, base: 968000.0, drift: 3820.0, amp: 16800 },
    },
    council: {
      endEq: 1064258.0,
      "1D": { count: 24, stepSec: 900, base: 1048900.0, drift: 580.0, amp: 1900 },
      "1W": { count: 32, stepSec: 3600 * 4, base: 1029400.0, drift: 1010.0, amp: 3600 },
      "1M": { count: 30, stepSec: 86400, base: 1004200.0, drift: 1850.0, amp: 5900 },
      "3M": { count: 45, stepSec: 86400 * 2, base: 991500.0, drift: 1520.0, amp: 8900 },
    },
  };

  const slotCfg = slotConfigs[slot] || slotConfigs.main;
  const cfg = slotCfg[period] || slotCfg["1M"];
  const endEpoch = 1797698400; // Deterministic anchor: 2026-12-19T16:40:00Z
  const timestamp = [];
  const equity = [];

  for (let i = 0; i < cfg.count; i += 1) {
    const ts = endEpoch - (cfg.count - 1 - i) * cfg.stepSec;
    const wave = Math.sin(i * 0.65) * cfg.amp + Math.cos(i * 0.31) * (cfg.amp * 0.45);
    const val = i === cfg.count - 1
      ? slotCfg.endEq
      : Number((cfg.base + i * cfg.drift + wave).toFixed(2));
    timestamp.push(ts);
    equity.push(val);
  }

  return {
    timestamp,
    equity,
    base_value: cfg.base,
    timeframe: PERIOD_TIMEFRAME_MAP[period] || "1H",
  };
}

function buildDemoPosition(symbol, qty, avgEntry, currentPrice) {
  const q = Number(qty);
  const avg = Number(avgEntry);
  const cur = Number(currentPrice);
  const isShort = q < 0;
  const absQ = Math.abs(q);
  const mv = q * cur;
  const uPl = isShort ? absQ * (avg - cur) : absQ * (cur - avg);
  const uPlpc = avg > 0 ? (isShort ? (avg - cur) / avg : (cur - avg) / avg) : 0;
  return {
    symbol,
    qty: String(qty),
    avg_entry_price: avg.toFixed(2),
    current_price: cur.toFixed(2),
    market_value: mv.toFixed(2),
    unrealized_pl: uPl.toFixed(2),
    unrealized_plpc: uPlpc.toFixed(6),
  };
}

/**
 * Realistic, deterministic multi-account Demo Mode snapshot showcasing simultaneous
 * multi-bot trading across MAIN ($100K), KAI ($1M Full-Force), and COUNCIL (7-Agent AI).
 */
export function getDemoSnapshot(period = "1M", accountSlot = "main") {
  const slot = String(accountSlot || "main").trim().toLowerCase();
  const normalizedSlot = slot === "kai" || slot === "council" ? slot : "main";

  const clock = {
    timestamp: "2026-12-19T16:40:00Z",
    is_open: true,
    next_open: "2026-12-21T14:30:00Z",
    next_close: "2026-12-19T21:00:00Z",
  };

  if (normalizedSlot === "kai") {
    const account = {
      id: "demo-kai-account",
      account_number: "DEMO-KAI-1M",
      status: "ACTIVE",
      currency: "USD",
      equity: "1148920.50",
      last_equity: "1116400.00",
      buying_power: "3184200.00",
      cash: "284600.00",
      portfolio_value: "1148920.50",
    };
    const positions = [
      buildDemoPosition("NVDA", 1250, 138.4, 144.8),
      buildDemoPosition("BTC/USD", 2.4, 93100.0, 96420.0),
      buildDemoPosition("TSLA", -280, 369.5, 358.4),
      buildDemoPosition("SPY", 260, 690.5, 696.15),
      buildDemoPosition("ETH/USD", 38, 3475.0, 3625.0),
      buildDemoPosition("AVGO", 620, 182.2, 189.5),
      buildDemoPosition("SOL/USD", 420, 208.9, 218.4),
    ];
    const orders = [
      // Open protective stops & take-profits
      { id: "kai-ord-001", client_order_id: "turbo_stop_NVDA_20261219143800_k1a1", symbol: "NVDA", side: "sell", type: "stop", qty: "1250", filled_qty: "0", stop_price: "133.50", status: "new", submitted_at: "2026-12-19T14:38:00Z", updated_at: "2026-12-19T14:38:00Z" },
      { id: "kai-ord-002", client_order_id: "turbo_tp_NVDA_20261219143805_k1a2", symbol: "NVDA", side: "sell", type: "limit", qty: "1250", filled_qty: "0", limit_price: "156.20", status: "new", submitted_at: "2026-12-19T14:38:05Z", updated_at: "2026-12-19T14:38:05Z" },
      { id: "kai-ord-003", client_order_id: "crypto_stop_BTCUSD_20261219081000_k1b1", symbol: "BTC/USD", side: "sell", type: "stop", qty: "2.4", filled_qty: "0", stop_price: "91400.00", status: "new", submitted_at: "2026-12-19T08:10:00Z", updated_at: "2026-12-19T08:10:00Z" },
      { id: "kai-ord-004", client_order_id: "crypto_tp_BTCUSD_20261219081005_k1b2", symbol: "BTC/USD", side: "sell", type: "limit", qty: "2.4", filled_qty: "0", limit_price: "102500.00", status: "new", submitted_at: "2026-12-19T08:10:05Z", updated_at: "2026-12-19T08:10:05Z" },
      { id: "kai-ord-005", client_order_id: "turbo_stop_TSLA_20261218193000_k1c1", symbol: "TSLA", side: "buy", type: "stop", qty: "280", filled_qty: "0", stop_price: "382.50", status: "new", submitted_at: "2026-12-18T19:30:00Z", updated_at: "2026-12-18T19:30:00Z" },
      { id: "kai-ord-006", client_order_id: "turbo_tp_TSLA_20261218193005_k1c2", symbol: "TSLA", side: "buy", type: "limit", qty: "280", filled_qty: "0", limit_price: "338.00", status: "new", submitted_at: "2026-12-18T19:30:05Z", updated_at: "2026-12-18T19:30:05Z" },
      { id: "kai-ord-007", client_order_id: "donchian_stop_SPY_20261218144000_k1d1", symbol: "SPY", side: "sell", type: "stop", qty: "160", filled_qty: "0", stop_price: "669.40", status: "accepted", submitted_at: "2026-12-18T14:40:00Z", updated_at: "2026-12-18T14:40:00Z" },
      { id: "kai-ord-008", client_order_id: "meanrev_stop_SPY_20261218144200_k1d2", symbol: "SPY", side: "sell", type: "stop", qty: "100", filled_qty: "0", stop_price: "675.20", status: "new", submitted_at: "2026-12-18T14:42:00Z", updated_at: "2026-12-18T14:42:00Z" },
      { id: "kai-ord-009", client_order_id: "crypto_stop_ETHUSD_20261219062500_k1e1", symbol: "ETH/USD", side: "sell", type: "stop", qty: "38", filled_qty: "0", stop_price: "3360.00", status: "new", submitted_at: "2026-12-19T06:25:00Z", updated_at: "2026-12-19T06:25:00Z" },
      { id: "kai-ord-010", client_order_id: "donchian_stop_AVGO_20261217150200_k1f1", symbol: "AVGO", side: "sell", type: "stop", qty: "620", filled_qty: "0", stop_price: "174.80", status: "held", submitted_at: "2026-12-17T15:02:00Z", updated_at: "2026-12-17T15:02:00Z" },
      { id: "kai-ord-011", client_order_id: "crypto_stop_SOLUSD_20261217180500_k1g1", symbol: "SOL/USD", side: "sell", type: "stop", qty: "420", filled_qty: "0", stop_price: "199.50", status: "new", submitted_at: "2026-12-17T18:05:00Z", updated_at: "2026-12-17T18:05:00Z" },
      // Filled entry orders matching current positions
      { id: "kai-ord-101", client_order_id: "turbo_entry_NVDA_20261219143700_k2a1", symbol: "NVDA", side: "buy", type: "market", qty: "1250", filled_qty: "1250", filled_avg_price: "138.40", status: "filled", submitted_at: "2026-12-19T14:37:00Z", filled_at: "2026-12-19T14:37:02Z" },
      { id: "kai-ord-102", client_order_id: "crypto_entry_BTCUSD_20261219080900_k2b1", symbol: "BTC/USD", side: "buy", type: "market", qty: "2.4", filled_qty: "2.4", filled_avg_price: "93100.00", status: "filled", submitted_at: "2026-12-19T08:09:00Z", filled_at: "2026-12-19T08:09:03Z" },
      { id: "kai-ord-103", client_order_id: "turbo_short_TSLA_20261218192900_k2c1", symbol: "TSLA", side: "sell", type: "market", qty: "280", filled_qty: "280", filled_avg_price: "369.50", status: "filled", submitted_at: "2026-12-18T19:29:00Z", filled_at: "2026-12-18T19:29:02Z" },
      { id: "kai-ord-104", client_order_id: "donchian_entry_SPY_20261218143900_k2d1", symbol: "SPY", side: "buy", type: "market", qty: "160", filled_qty: "160", filled_avg_price: "689.90", status: "filled", submitted_at: "2026-12-18T14:39:00Z", filled_at: "2026-12-18T14:39:02Z" },
      { id: "kai-ord-105", client_order_id: "meanrev_entry_SPY_20261218144100_k2d2", symbol: "SPY", side: "buy", type: "market", qty: "100", filled_qty: "100", filled_avg_price: "691.46", status: "filled", submitted_at: "2026-12-18T14:41:00Z", filled_at: "2026-12-18T14:41:01Z" },
      { id: "kai-ord-106", client_order_id: "crypto_entry_ETHUSD_20261219062400_k2e1", symbol: "ETH/USD", side: "buy", type: "market", qty: "38", filled_qty: "38", filled_avg_price: "3475.00", status: "filled", submitted_at: "2026-12-19T06:24:00Z", filled_at: "2026-12-19T06:24:02Z" },
      { id: "kai-ord-107", client_order_id: "donchian_entry_AVGO_20261217150000_k2f1", symbol: "AVGO", side: "buy", type: "market", qty: "620", filled_qty: "620", filled_avg_price: "182.20", status: "filled", submitted_at: "2026-12-17T15:00:00Z", filled_at: "2026-12-17T15:00:02Z" },
      { id: "kai-ord-108", client_order_id: "crypto_entry_SOLUSD_20261217180400_k2g1", symbol: "SOL/USD", side: "buy", type: "market", qty: "420", filled_qty: "420", filled_avg_price: "208.90", status: "filled", submitted_at: "2026-12-17T18:04:00Z", filled_at: "2026-12-17T18:04:02Z" },
      // Closed round-trips for Trade Journal
      { id: "kai-ord-201", client_order_id: "turbo_exit_COIN_20261217201500_k3a2", symbol: "COIN", side: "sell", type: "market", qty: "320", filled_qty: "320", filled_avg_price: "281.40", status: "filled", submitted_at: "2026-12-17T20:15:00Z", filled_at: "2026-12-17T20:15:02Z" },
      { id: "kai-ord-202", client_order_id: "turbo_entry_COIN_20261216151000_k3a1", symbol: "COIN", side: "buy", type: "market", qty: "320", filled_qty: "320", filled_avg_price: "268.90", status: "filled", submitted_at: "2026-12-16T15:10:00Z", filled_at: "2026-12-16T15:10:02Z" },
      { id: "kai-ord-203", client_order_id: "donchian_exit_AMD_20261216194500_k3b2", symbol: "AMD", side: "sell", type: "market", qty: "480", filled_qty: "480", filled_avg_price: "152.30", status: "filled", submitted_at: "2026-12-16T19:45:00Z", filled_at: "2026-12-16T19:45:01Z" },
      { id: "kai-ord-204", client_order_id: "donchian_entry_AMD_20261214145000_k3b1", symbol: "AMD", side: "buy", type: "market", qty: "480", filled_qty: "480", filled_avg_price: "145.60", status: "filled", submitted_at: "2026-12-14T14:50:00Z", filled_at: "2026-12-14T14:50:02Z" },
      { id: "kai-ord-205", client_order_id: "crypto_exit_SOLUSD_20261216110000_k3c2", symbol: "SOL/USD", side: "sell", type: "market", qty: "300", filled_qty: "300", filled_avg_price: "207.80", status: "filled", submitted_at: "2026-12-16T11:00:00Z", filled_at: "2026-12-16T11:00:02Z" },
      { id: "kai-ord-206", client_order_id: "crypto_entry_SOLUSD_20261214091500_k3c1", symbol: "SOL/USD", side: "buy", type: "market", qty: "300", filled_qty: "300", filled_avg_price: "196.20", status: "filled", submitted_at: "2026-12-14T09:15:00Z", filled_at: "2026-12-14T09:15:02Z" },
    ];
    return { mode: "demo", account, clock, positions, orders, history: buildDemoHistory(period, "kai") };
  }

  if (normalizedSlot === "council") {
    const account = {
      id: "demo-council-account",
      account_number: "DEMO-COUNCIL-7STEP",
      status: "ACTIVE",
      currency: "USD",
      equity: "1064258.00",
      last_equity: "1048900.00",
      buying_power: "2128516.00",
      cash: "469804.00",
      portfolio_value: "1064258.00",
    };
    const positions = [
      buildDemoPosition("BTC/USD", 2.2, 94100.0, 96420.0),
      buildDemoPosition("NVDA", 1100, 140.5, 144.8),
      buildDemoPosition("MSFT", 360, 431.8, 438.2),
      buildDemoPosition("GLD", 250, 332.9, 335.09),
    ];
    const orders = [
      // Protective stops & take-profits for COUNCIL positions
      { id: "cn-ord-001", client_order_id: "council_stop_BTCUSD_20261219101600_c1a1", symbol: "BTC/USD", side: "sell", type: "stop", qty: "2.2", filled_qty: "0", stop_price: "91850.00", status: "new", submitted_at: "2026-12-19T10:16:00Z", updated_at: "2026-12-19T10:16:00Z" },
      { id: "cn-ord-002", client_order_id: "council_tp_BTCUSD_20261219101605_c1a2", symbol: "BTC/USD", side: "sell", type: "limit", qty: "2.2", filled_qty: "0", limit_price: "101200.00", status: "new", submitted_at: "2026-12-19T10:16:05Z", updated_at: "2026-12-19T10:16:05Z" },
      { id: "cn-ord-003", client_order_id: "council_stop_NVDA_20261218173200_c1b1", symbol: "NVDA", side: "sell", type: "stop", qty: "1100", filled_qty: "0", stop_price: "136.40", status: "new", submitted_at: "2026-12-18T17:32:00Z", updated_at: "2026-12-18T17:32:00Z" },
      { id: "cn-ord-004", client_order_id: "council_tp_NVDA_20261218173205_c1b2", symbol: "NVDA", side: "sell", type: "limit", qty: "1100", filled_qty: "0", limit_price: "154.00", status: "new", submitted_at: "2026-12-18T17:32:05Z", updated_at: "2026-12-18T17:32:05Z" },
      { id: "cn-ord-005", client_order_id: "council_stop_MSFT_20261218144500_c1c1", symbol: "MSFT", side: "sell", type: "stop", qty: "360", filled_qty: "0", stop_price: "420.50", status: "accepted", submitted_at: "2026-12-18T14:45:00Z", updated_at: "2026-12-18T14:45:00Z" },
      { id: "cn-ord-006", client_order_id: "council_stop_GLD_20261217201800_c1d1", symbol: "GLD", side: "sell", type: "stop", qty: "250", filled_qty: "0", stop_price: "326.80", status: "held", submitted_at: "2026-12-17T20:18:00Z", updated_at: "2026-12-17T20:18:00Z" },
      // Filled entries
      { id: "cn-ord-101", client_order_id: "council_entry_BTCUSD_20261219101530_c2a1", symbol: "BTC/USD", side: "buy", type: "market", qty: "2.2", filled_qty: "2.2", filled_avg_price: "94100.00", status: "filled", submitted_at: "2026-12-19T10:15:30Z", filled_at: "2026-12-19T10:15:32Z" },
      { id: "cn-ord-102", client_order_id: "council_entry_NVDA_20261218173100_c2b1", symbol: "NVDA", side: "buy", type: "market", qty: "1100", filled_qty: "1100", filled_avg_price: "140.50", status: "filled", submitted_at: "2026-12-18T17:31:00Z", filled_at: "2026-12-18T17:31:02Z" },
      { id: "cn-ord-103", client_order_id: "council_entry_MSFT_20261218144400_c2c1", symbol: "MSFT", side: "buy", type: "market", qty: "360", filled_qty: "360", filled_avg_price: "431.80", status: "filled", submitted_at: "2026-12-18T14:44:00Z", filled_at: "2026-12-18T14:44:02Z" },
      { id: "cn-ord-104", client_order_id: "council_entry_GLD_20261217201700_c2d1", symbol: "GLD", side: "buy", type: "market", qty: "250", filled_qty: "250", filled_avg_price: "332.90", status: "filled", submitted_at: "2026-12-17T20:17:00Z", filled_at: "2026-12-17T20:17:02Z" },
      // Closed round-trips for Trade Journal
      { id: "cn-ord-201", client_order_id: "council_exit_ETHUSD_20261218082000_c3a2", symbol: "ETH/USD", side: "sell", type: "market", qty: "45", filled_qty: "45", filled_avg_price: "3610.00", status: "filled", submitted_at: "2026-12-18T08:20:00Z", filled_at: "2026-12-18T08:20:02Z" },
      { id: "cn-ord-202", client_order_id: "council_entry_ETHUSD_20261216161000_c3a1", symbol: "ETH/USD", side: "buy", type: "market", qty: "45", filled_qty: "45", filled_avg_price: "3480.00", status: "filled", submitted_at: "2026-12-16T16:10:00Z", filled_at: "2026-12-16T16:10:02Z" },
      { id: "cn-ord-203", client_order_id: "council_exit_AMZN_20261217193000_c3b2", symbol: "AMZN", side: "sell", type: "market", qty: "400", filled_qty: "400", filled_avg_price: "249.40", status: "filled", submitted_at: "2026-12-17T19:30:00Z", filled_at: "2026-12-17T19:30:01Z" },
      { id: "cn-ord-204", client_order_id: "council_entry_AMZN_20261215152000_c3b1", symbol: "AMZN", side: "buy", type: "market", qty: "400", filled_qty: "400", filled_avg_price: "243.10", status: "filled", submitted_at: "2026-12-15T15:20:00Z", filled_at: "2026-12-15T15:20:02Z" },
      { id: "cn-ord-205", client_order_id: "council_exit_SPY_20261216201000_c3c2", symbol: "SPY", side: "sell", type: "market", qty: "180", filled_qty: "180", filled_avg_price: "691.20", status: "filled", submitted_at: "2026-12-16T20:10:00Z", filled_at: "2026-12-16T20:10:01Z" },
      { id: "cn-ord-206", client_order_id: "council_entry_SPY_20261214174000_c3c1", symbol: "SPY", side: "buy", type: "market", qty: "180", filled_qty: "180", filled_avg_price: "694.80", status: "filled", submitted_at: "2026-12-14T17:40:00Z", filled_at: "2026-12-14T17:40:02Z" },
    ];
    return { mode: "demo", account, clock, positions, orders, history: buildDemoHistory(period, "council") };
  }

  // Default: MAIN ($100K Core Multi-Bot Paper Account)
  const account = {
    id: "demo-paper-account",
    account_number: "DEMO-MAIN-100K",
    status: "ACTIVE",
    currency: "USD",
    equity: "112846.40",
    last_equity: "111120.00",
    buying_power: "286420.00",
    cash: "34910.60",
    portfolio_value: "112846.40",
  };

  const positions = [
    buildDemoPosition("SPY", 40, 691.8, 696.15),
    buildDemoPosition("NVDA", 95, 139.2, 144.8),
    buildDemoPosition("BTC/USD", 0.18, 93850.0, 96420.0),
    buildDemoPosition("AMZN", 48, 245.1, 250.29),
    buildDemoPosition("QQQ", 22, 518.4, 521.95),
    buildDemoPosition("ETH/USD", 2.6, 3490.0, 3625.0),
    buildDemoPosition("GLD", 20, 336.5, 335.09),
  ];

  const orders = [
    // Open protective stop & take-profit orders (preserving shared SPY attribution)
    { id: "demo-ord-001", client_order_id: "donchian_stop_SPY_20261219143800_a1b2", symbol: "SPY", side: "sell", type: "stop", qty: "25", filled_qty: "0", stop_price: "663.84", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T14:38:00Z", updated_at: "2026-12-19T14:38:00Z" },
    { id: "demo-ord-002", client_order_id: "meanrev_stop_SPY_20261219144110_c3d4", symbol: "SPY", side: "sell", type: "stop", qty: "15", filled_qty: "0", stop_price: "674.20", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T14:41:10Z", updated_at: "2026-12-19T14:41:10Z" },
    { id: "demo-ord-003", client_order_id: "donchian_stop_AMZN_20261218143740_e5f6", symbol: "AMZN", side: "sell", type: "stop", qty: "48", filled_qty: "0", stop_price: "229.46", filled_avg_price: null, status: "held", submitted_at: "2026-12-18T14:37:40Z", updated_at: "2026-12-18T14:37:40Z" },
    { id: "demo-ord-004", client_order_id: "meanrev_stop_QQQ_20261219144020_7a8b", symbol: "QQQ", side: "sell", type: "stop", qty: "22", filled_qty: "0", stop_price: "504.10", filled_avg_price: null, status: "accepted", submitted_at: "2026-12-19T14:40:20Z", updated_at: "2026-12-19T14:40:20Z" },
    { id: "demo-ord-012", client_order_id: "turbo_stop_NVDA_20261219144510_t1a1", symbol: "NVDA", side: "sell", type: "stop", qty: "95", filled_qty: "0", stop_price: "134.80", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T14:45:10Z", updated_at: "2026-12-19T14:45:10Z" },
    { id: "demo-ord-013", client_order_id: "turbo_tp_NVDA_20261219144515_t1a2", symbol: "NVDA", side: "sell", type: "limit", qty: "95", filled_qty: "0", limit_price: "155.50", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T14:45:15Z", updated_at: "2026-12-19T14:45:15Z" },
    { id: "demo-ord-014", client_order_id: "crypto_stop_BTCUSD_20261219062400_c1b1", symbol: "BTC/USD", side: "sell", type: "stop", qty: "0.18", filled_qty: "0", stop_price: "91900.00", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T06:24:00Z", updated_at: "2026-12-19T06:24:00Z" },
    { id: "demo-ord-015", client_order_id: "crypto_tp_BTCUSD_20261219062405_c1b2", symbol: "BTC/USD", side: "sell", type: "limit", qty: "0.18", filled_qty: "0", limit_price: "101800.00", filled_avg_price: null, status: "new", submitted_at: "2026-12-19T06:24:05Z", updated_at: "2026-12-19T06:24:05Z" },
    { id: "demo-ord-016", client_order_id: "crypto_stop_ETHUSD_20261218221000_c1c1", symbol: "ETH/USD", side: "sell", type: "stop", qty: "2.6", filled_qty: "0", stop_price: "3380.00", filled_avg_price: null, status: "new", submitted_at: "2026-12-18T22:10:00Z", updated_at: "2026-12-18T22:10:00Z" },
    { id: "demo-ord-017", client_order_id: "manual_stop_GLD_20261217151200_m1d1", symbol: "GLD", side: "sell", type: "stop", qty: "20", filled_qty: "0", stop_price: "329.50", filled_avg_price: null, status: "new", submitted_at: "2026-12-17T15:12:00Z", updated_at: "2026-12-17T15:12:00Z" },
    // Filled entry orders matching current positions
    { id: "demo-ord-005", client_order_id: "meanrev_entry_SPY_20261219144005_9c0d", symbol: "SPY", side: "buy", type: "market", qty: "15", filled_qty: "15", filled_avg_price: "693.10", status: "filled", submitted_at: "2026-12-19T14:40:05Z", filled_at: "2026-12-19T14:40:06Z" },
    { id: "demo-ord-006", client_order_id: "meanrev_entry_QQQ_20261219144000_1e2f", symbol: "QQQ", side: "buy", type: "market", qty: "22", filled_qty: "22", filled_avg_price: "518.40", status: "filled", submitted_at: "2026-12-19T14:40:00Z", filled_at: "2026-12-19T14:40:02Z" },
    { id: "demo-ord-007", client_order_id: "donchian_entry_SPY_20261218143710_3a4b", symbol: "SPY", side: "buy", type: "market", qty: "25", filled_qty: "25", filled_avg_price: "691.02", status: "filled", submitted_at: "2026-12-18T14:37:10Z", filled_at: "2026-12-18T14:37:12Z" },
    { id: "demo-ord-008", client_order_id: "donchian_entry_AMZN_20261218143705_5c6d", symbol: "AMZN", side: "buy", type: "market", qty: "48", filled_qty: "48", filled_avg_price: "245.10", status: "filled", submitted_at: "2026-12-18T14:37:05Z", filled_at: "2026-12-18T14:37:08Z" },
    { id: "demo-ord-009", client_order_id: "manual-web-order-9912", symbol: "GLD", side: "buy", type: "market", qty: "20", filled_qty: "20", filled_avg_price: "336.50", status: "filled", submitted_at: "2026-12-17T15:10:00Z", filled_at: "2026-12-17T15:10:03Z" },
    { id: "demo-ord-018", client_order_id: "turbo_entry_NVDA_20261219144500_t2a1", symbol: "NVDA", side: "buy", type: "market", qty: "95", filled_qty: "95", filled_avg_price: "139.20", status: "filled", submitted_at: "2026-12-19T14:45:00Z", filled_at: "2026-12-19T14:45:02Z" },
    { id: "demo-ord-019", client_order_id: "crypto_entry_BTCUSD_20261219062300_c2b1", symbol: "BTC/USD", side: "buy", type: "market", qty: "0.18", filled_qty: "0.18", filled_avg_price: "93850.00", status: "filled", submitted_at: "2026-12-19T06:23:00Z", filled_at: "2026-12-19T06:23:02Z" },
    { id: "demo-ord-020", client_order_id: "crypto_entry_ETHUSD_20261218220900_c2c1", symbol: "ETH/USD", side: "buy", type: "market", qty: "2.6", filled_qty: "2.6", filled_avg_price: "3490.00", status: "filled", submitted_at: "2026-12-18T22:09:00Z", filled_at: "2026-12-18T22:09:02Z" },
    // Matched chronological round-trip closed trades for Trade Journal
    { id: "demo-ord-201", client_order_id: "donchian_exit_MSFT_20261218193000_d1a2", symbol: "MSFT", side: "sell", type: "market", qty: "28", filled_qty: "28", filled_avg_price: "438.90", status: "filled", submitted_at: "2026-12-18T19:30:00Z", filled_at: "2026-12-18T19:30:02Z" },
    { id: "demo-ord-202", client_order_id: "donchian_entry_MSFT_20261215144500_d1a1", symbol: "MSFT", side: "buy", type: "market", qty: "28", filled_qty: "28", filled_avg_price: "426.40", status: "filled", submitted_at: "2026-12-15T14:45:00Z", filled_at: "2026-12-15T14:45:02Z" },
    { id: "demo-ord-203", client_order_id: "crypto_exit_SOLUSD_20261218094500_c3a2", symbol: "SOL/USD", side: "sell", type: "market", qty: "42", filled_qty: "42", filled_avg_price: "218.20", status: "filled", submitted_at: "2026-12-18T09:45:00Z", filled_at: "2026-12-18T09:45:02Z" },
    { id: "demo-ord-204", client_order_id: "crypto_entry_SOLUSD_20261216111500_c3a1", symbol: "SOL/USD", side: "buy", type: "market", qty: "42", filled_qty: "42", filled_avg_price: "204.50", status: "filled", submitted_at: "2026-12-16T11:15:00Z", filled_at: "2026-12-16T11:15:02Z" },
    { id: "demo-ord-205", client_order_id: "meanrev_exit_META_20261217185500_m3a2", symbol: "META", side: "sell", type: "market", qty: "16", filled_qty: "16", filled_avg_price: "596.40", status: "filled", submitted_at: "2026-12-17T18:55:00Z", filled_at: "2026-12-17T18:55:02Z" },
    { id: "demo-ord-206", client_order_id: "meanrev_entry_META_20261216144200_m3a1", symbol: "META", side: "buy", type: "market", qty: "16", filled_qty: "16", filled_avg_price: "587.20", status: "filled", submitted_at: "2026-12-16T14:42:00Z", filled_at: "2026-12-16T14:42:02Z" },
    { id: "demo-ord-207", client_order_id: "turbo_cover_TSLA_20261216171000_t3a2", symbol: "TSLA", side: "buy", type: "market", qty: "24", filled_qty: "24", filled_avg_price: "354.80", status: "filled", submitted_at: "2026-12-16T17:10:00Z", filled_at: "2026-12-16T17:10:02Z" },
    { id: "demo-ord-208", client_order_id: "turbo_short_TSLA_20261215162000_t3a1", symbol: "TSLA", side: "sell", type: "market", qty: "24", filled_qty: "24", filled_avg_price: "366.30", status: "filled", submitted_at: "2026-12-15T16:20:00Z", filled_at: "2026-12-15T16:20:02Z" },
    { id: "demo-ord-010", client_order_id: "donchian_exit_XLP_20261215143720_8e9f", symbol: "XLP", side: "sell", type: "market", qty: "35", filled_qty: "35", filled_avg_price: "87.95", status: "filled", submitted_at: "2026-12-15T14:37:20Z", filled_at: "2026-12-15T14:37:22Z" },
    { id: "demo-ord-011", client_order_id: "donchian_stop_XLP_20261214143750_0a1b", symbol: "XLP", side: "sell", type: "stop", qty: "35", filled_qty: "0", stop_price: "84.15", status: "canceled", submitted_at: "2026-12-14T14:37:50Z", updated_at: "2026-12-15T14:37:19Z" },
  ];

  return {
    mode: "demo",
    account,
    clock,
    positions,
    orders,
    history: buildDemoHistory(period, "main"),
  };
}

/**
 * Deterministic synthetic OHLCV bar generator for Demo Mode and fallback chart rendering.
 */
export function generateDemoBars(
  symbol = "SPY",
  timeframe = "15Min",
  limit = 80,
  basePrice = null
) {
  const clean = String(symbol || "SPY").trim().toUpperCase();
  const count = Math.max(10, Math.min(250, Math.round(Number(limit) || 80)));
  let seed = 0;
  for (let i = 0; i < clean.length; i += 1) {
    seed = (seed * 31 + clean.charCodeAt(i)) % 1000003;
  }
  const defaults = {
    SPY: 696.15,
    QQQ: 521.95,
    AAPL: 229.0,
    NVDA: 144.8,
    MSFT: 438.2,
    META: 596.4,
    AMZN: 250.29,
    GLD: 335.09,
    TSLA: 358.4,
    AVGO: 189.5,
    COIN: 281.4,
    "BTC/USD": 96420,
    BTCUSD: 96420,
    "ETH/USD": 3625,
    ETHUSD: 3625,
    "SOL/USD": 218.4,
    SOLUSD: 218.4,
  };
  const anchor = Number.isFinite(Number(basePrice)) && Number(basePrice) > 0
    ? Number(basePrice)
    : defaults[clean] || 100 + (seed % 240);

  const stepMsMap = {
    "1Min": 60_000,
    "5Min": 300_000,
    "15Min": 900_000,
    "1H": 3_600_000,
    "1D": 86_400_000,
  };
  const stepMs = stepMsMap[timeframe] || 900_000;
  const volScale = isCryptoSymbol(clean) ? 0.011 : timeframe === "1D" ? 0.015 : 0.0048;

  // Pseudo-random LCG for deterministic bars per symbol
  let state = seed || 1337;
  const nextRand = () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };

  const nowMs = Date.now();
  const alignedEnd = Math.floor(nowMs / stepMs) * stepMs;
  const bars = [];
  let price = anchor * (0.95 + (seed % 7) * 0.006);

  for (let i = count - 1; i >= 0; i -= 1) {
    const t = new Date(alignedEnd - i * stepMs).toISOString();
    const wave = Math.sin((count - i) / 7 + (seed % 11)) * volScale * 0.45;
    const shock = (nextRand() - 0.485) * volScale * 1.4;
    const open = price;
    const close = Math.max(0.01, open * (1 + wave + shock));
    const wickUp = Math.abs(nextRand() * volScale * 0.75) * Math.max(open, close);
    const wickDown = Math.abs(nextRand() * volScale * 0.75) * Math.min(open, close);
    const high = Math.max(open, close) + wickUp;
    const low = Math.max(0.001, Math.min(open, close) - wickDown);
    const volume = Math.round((850 + nextRand() * 4800) * (anchor > 1000 ? 0.05 : 12));
    bars.push({
      t,
      o: Number(open.toFixed(4)),
      h: Number(high.toFixed(4)),
      l: Number(low.toFixed(4)),
      c: Number(close.toFixed(4)),
      v: volume,
    });
    price = close;
  }
  return bars;
}

