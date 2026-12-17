/**
 * Direct browser Alpaca Paper API client + realistic deterministic Demo Mode snapshot provider.
 * Zero DOM dependency so Node.js tests can verify with mocked fetch.
 */

export const PAPER_BASE_URL = "https://paper-api.alpaca.markets";

export const PERIOD_TIMEFRAME_MAP = Object.freeze({
  "1D": "5Min",
  "1W": "15Min",
  "1M": "1H",
  "3M": "1D",
});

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
    fetchImpl = null,
  } = {}) {
    this.keyId = String(keyId || "").trim();
    this.secretKey = String(secretKey || "").trim();
    this.baseUrl = String(baseUrl || PAPER_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl =
      fetchImpl ||
      (typeof globalThis.fetch === "function"
        ? (...args) => globalThis.fetch(...args)
        : null);
  }

  hasCredentials() {
    return Boolean(this.keyId && this.secretKey);
  }

  _buildHeaders() {
    if (!this.hasCredentials()) {
      throw new AlpacaApiError("Alpaca Paper API keys are not configured.", {
        status: 0,
        code: "MISSING_KEYS",
      });
    }
    return {
      "APCA-API-KEY-ID": this.keyId,
      "APCA-API-SECRET-KEY": this.secretKey,
      Accept: "application/json",
    };
  }

  async _request(method, path, params = null) {
    if (typeof this.fetchImpl !== "function") {
      throw new AlpacaApiError("Fetch API is not available in this environment.", {
        status: 0,
        code: "NO_FETCH",
      });
    }

    const url = new URL(`${this.baseUrl}${path}`);
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    let response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers: this._buildHeaders(),
      });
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

  async closePosition(symbol) {
    const cleanSymbol = String(symbol || "").trim().toUpperCase();
    if (!cleanSymbol) {
      throw new AlpacaApiError("Symbol is required to close a position.", {
        status: 400,
        code: "INVALID_SYMBOL",
      });
    }
    return this._request(
      "DELETE",
      `/v2/positions/${encodeURIComponent(cleanSymbol)}`,
      { cancel_orders: "true" }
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

  async flattenAll() {
    return this._request("DELETE", "/v2/positions", { cancel_orders: "true" });
  }
}

/**
 * Build deterministic equity history series for Demo Mode across 1D / 1W / 1M / 3M.
 */
function buildDemoHistory(period = "1M") {
  const configs = {
    "1D": { count: 24, stepSec: 900, base: 100009.48, drift: 18.5, amp: 145 },
    "1W": { count: 32, stepSec: 3600 * 4, base: 99320.0, drift: 36.2, amp: 280 },
    "1M": { count: 30, stepSec: 86400, base: 97840.0, drift: 88.0, amp: 460 },
    "3M": { count: 45, stepSec: 86400 * 2, base: 94600.0, drift: 130.5, amp: 740 },
  };
  const cfg = configs[period] || configs["1M"];
  const endEpoch = 1797525600; // Deterministic anchor: 2026-12-17T16:40:00Z
  const timestamp = [];
  const equity = [];

  for (let i = 0; i < cfg.count; i += 1) {
    const ts = endEpoch - (cfg.count - 1 - i) * cfg.stepSec;
    const wave = Math.sin(i * 0.65) * cfg.amp + Math.cos(i * 0.31) * (cfg.amp * 0.45);
    const val = i === cfg.count - 1
      ? 100482.6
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

/**
 * Realistic, deterministic Demo Mode snapshot showcasing simultaneous multi-bot trading
 * (including shared SPY held by both Donchian 20/10 and Connors Mean-Reversion).
 */
export function getDemoSnapshot(period = "1M") {
  const account = {
    id: "demo-paper-account",
    account_number: "DEMO-PAPER",
    status: "ACTIVE",
    currency: "USD",
    equity: "100482.60",
    last_equity: "100009.48",
    buying_power: "268410.20",
    cash: "42158.40",
    portfolio_value: "100482.60",
  };

  const clock = {
    timestamp: "2026-12-17T16:40:00Z",
    is_open: true,
    next_open: "2026-12-18T14:30:00Z",
    next_close: "2026-12-17T21:00:00Z",
  };

  const positions = [
    {
      symbol: "SPY",
      qty: "40",
      avg_entry_price: "691.80",
      current_price: "696.15",
      market_value: "27846.00",
      unrealized_pl: "174.00",
      unrealized_plpc: "0.006288",
    },
    {
      symbol: "AMZN",
      qty: "48",
      avg_entry_price: "245.10",
      current_price: "250.29",
      market_value: "12013.92",
      unrealized_pl: "249.12",
      unrealized_plpc: "0.021175",
    },
    {
      symbol: "QQQ",
      qty: "22",
      avg_entry_price: "518.40",
      current_price: "521.95",
      market_value: "11482.90",
      unrealized_pl: "78.10",
      unrealized_plpc: "0.006848",
    },
    {
      symbol: "GLD",
      qty: "20",
      avg_entry_price: "336.50",
      current_price: "335.09",
      market_value: "6701.80",
      unrealized_pl: "-28.20",
      unrealized_plpc: "-0.004190",
    },
  ];

  const orders = [
    {
      id: "demo-ord-001",
      client_order_id: "donchian_stop_SPY_20261217143800_a1b2",
      symbol: "SPY",
      side: "sell",
      type: "stop",
      qty: "25",
      filled_qty: "0",
      stop_price: "663.84",
      filled_avg_price: null,
      status: "new",
      submitted_at: "2026-12-17T14:38:00Z",
      updated_at: "2026-12-17T14:38:00Z",
    },
    {
      id: "demo-ord-002",
      client_order_id: "meanrev_stop_SPY_20261217144110_c3d4",
      symbol: "SPY",
      side: "sell",
      type: "stop",
      qty: "15",
      filled_qty: "0",
      stop_price: "674.20",
      filled_avg_price: null,
      status: "new",
      submitted_at: "2026-12-17T14:41:10Z",
      updated_at: "2026-12-17T14:41:10Z",
    },
    {
      id: "demo-ord-003",
      client_order_id: "donchian_stop_AMZN_20261216143740_e5f6",
      symbol: "AMZN",
      side: "sell",
      type: "stop",
      qty: "48",
      filled_qty: "0",
      stop_price: "229.46",
      filled_avg_price: null,
      status: "held",
      submitted_at: "2026-12-16T14:37:40Z",
      updated_at: "2026-12-16T14:37:40Z",
    },
    {
      id: "demo-ord-004",
      client_order_id: "meanrev_stop_QQQ_20261217144020_7a8b",
      symbol: "QQQ",
      side: "sell",
      type: "stop",
      qty: "22",
      filled_qty: "0",
      stop_price: "504.10",
      filled_avg_price: null,
      status: "accepted",
      submitted_at: "2026-12-17T14:40:20Z",
      updated_at: "2026-12-17T14:40:20Z",
    },
    {
      id: "demo-ord-005",
      client_order_id: "meanrev_entry_SPY_20261217144005_9c0d",
      symbol: "SPY",
      side: "buy",
      type: "market",
      qty: "15",
      filled_qty: "15",
      filled_avg_price: "693.10",
      status: "filled",
      submitted_at: "2026-12-17T14:40:05Z",
      filled_at: "2026-12-17T14:40:06Z",
    },
    {
      id: "demo-ord-006",
      client_order_id: "meanrev_entry_QQQ_20261217144000_1e2f",
      symbol: "QQQ",
      side: "buy",
      type: "market",
      qty: "22",
      filled_qty: "22",
      filled_avg_price: "518.40",
      status: "filled",
      submitted_at: "2026-12-17T14:40:00Z",
      filled_at: "2026-12-17T14:40:02Z",
    },
    {
      id: "demo-ord-007",
      client_order_id: "donchian_entry_SPY_20261216143710_3a4b",
      symbol: "SPY",
      side: "buy",
      type: "market",
      qty: "25",
      filled_qty: "25",
      filled_avg_price: "691.02",
      status: "filled",
      submitted_at: "2026-12-16T14:37:10Z",
      filled_at: "2026-12-16T14:37:12Z",
    },
    {
      id: "demo-ord-008",
      client_order_id: "donchian_entry_AMZN_20261216143705_5c6d",
      symbol: "AMZN",
      side: "buy",
      type: "market",
      qty: "48",
      filled_qty: "48",
      filled_avg_price: "245.10",
      status: "filled",
      submitted_at: "2026-12-16T14:37:05Z",
      filled_at: "2026-12-16T14:37:08Z",
    },
    {
      id: "demo-ord-009",
      client_order_id: "manual-web-order-9912",
      symbol: "GLD",
      side: "buy",
      type: "market",
      qty: "20",
      filled_qty: "20",
      filled_avg_price: "336.50",
      status: "filled",
      submitted_at: "2026-12-15T15:10:00Z",
      filled_at: "2026-12-15T15:10:03Z",
    },
    {
      id: "demo-ord-010",
      client_order_id: "donchian_exit_XLP_20261215143720_8e9f",
      symbol: "XLP",
      side: "sell",
      type: "market",
      qty: "35",
      filled_qty: "35",
      filled_avg_price: "87.95",
      status: "filled",
      submitted_at: "2026-12-15T14:37:20Z",
      filled_at: "2026-12-15T14:37:22Z",
    },
    {
      id: "demo-ord-011",
      client_order_id: "donchian_stop_XLP_20261212143750_0a1b",
      symbol: "XLP",
      side: "sell",
      type: "stop",
      qty: "35",
      filled_qty: "0",
      stop_price: "84.15",
      status: "canceled",
      submitted_at: "2026-12-12T14:37:50Z",
      updated_at: "2026-12-15T14:37:19Z",
    },
  ];

  return {
    mode: "demo",
    account,
    clock,
    positions,
    orders,
    history: buildDemoHistory(period),
  };
}
