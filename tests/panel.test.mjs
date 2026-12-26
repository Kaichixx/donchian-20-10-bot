import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AlpacaApiError,
  AlpacaBrowserClient,
  getDemoSnapshot,
  PERIOD_TIMEFRAME_MAP,
} from "../docs/js/alpaca.js";
import { computeChartMetrics, renderEquityCurveSvg } from "../docs/js/chart.js";
import {
  attributePositions,
  clearCredentials,
  createControlGuard,
  escapeHtml,
  filterOrdersByBot,
  formatDualClock,
  loadCredentials,
  parseBotFromClientOrderId,
  sanitizeUrl,
  saveCredentials,
} from "../docs/js/state.js";
import {
  renderBriefingParts,
  renderDonchianRowsHtml,
  renderMeanRevRowsHtml,
  renderOrdersHtml,
  renderPositionsHtml,
} from "../docs/js/ui.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

/* --------------------------------------------------------------------------
 * 1. parseBotFromClientOrderId
 * -------------------------------------------------------------------------- */
test("parseBotFromClientOrderId maps prefixes, whitespace, case, and collisions accurately", () => {
  assert.equal(parseBotFromClientOrderId("donchian_entry_SPY_20261217143700_a1b2"), "donchian");
  assert.equal(parseBotFromClientOrderId("  DONCHIAN_stop_QQQ_20261217_00ff  "), "donchian");
  assert.equal(parseBotFromClientOrderId("meanrev_entry_SPY_20261217144000_9c0d"), "mean_reversion");
  assert.equal(parseBotFromClientOrderId("  MeanRev_Exit_AAPL_20261217_beef "), "mean_reversion");

  // Prefix collisions & invalid/empty inputs must fall back to manual
  assert.equal(parseBotFromClientOrderId("donchian2_entry_SPY"), "manual");
  assert.equal(parseBotFromClientOrderId("meanrev2_entry_SPY"), "manual");
  assert.equal(parseBotFromClientOrderId("donchian"), "manual");
  assert.equal(parseBotFromClientOrderId("meanrev"), "manual");
  assert.equal(parseBotFromClientOrderId("manual-order-123"), "manual");
  assert.equal(parseBotFromClientOrderId(""), "manual");
  assert.equal(parseBotFromClientOrderId("   "), "manual");
  assert.equal(parseBotFromClientOrderId(null), "manual");
  assert.equal(parseBotFromClientOrderId(undefined), "manual");
});

/* --------------------------------------------------------------------------
 * 2. attributePositions (shared tickers, partial fills, same-second UTC, stops, manual)
 * -------------------------------------------------------------------------- */
test("attributePositions reconstructs shared SPY across Donchian & MeanRev with stops", () => {
  const positions = [
    {
      symbol: "SPY",
      qty: "40",
      avg_entry_price: "690.00",
      current_price: "700.00",
      market_value: "28000.00",
      unrealized_pl: "400.00",
      unrealized_plpc: "0.01449",
    },
    {
      symbol: "GLD",
      qty: "10",
      avg_entry_price: "330.00",
      current_price: "335.00",
      market_value: "3350.00",
      unrealized_pl: "50.00",
      unrealized_plpc: "0.01515",
    },
  ];

  // Provided in reverse chronological order (as Alpaca direction=desc returns)
  const orders = [
    // Open stops
    {
      id: "stop-mr",
      client_order_id: "meanrev_stop_SPY_20261217144100_1111",
      symbol: "SPY",
      side: "sell",
      type: "stop",
      qty: "15",
      filled_qty: "0",
      stop_price: "679.00",
      status: "new",
      submitted_at: "2026-12-17T14:41:00Z",
    },
    {
      id: "stop-don",
      client_order_id: "donchian_stop_SPY_20261217143800_2222",
      symbol: "SPY",
      side: "sell",
      type: "stop",
      qty: "25",
      filled_qty: "0",
      stop_price: "665.00",
      status: "accepted",
      submitted_at: "2026-12-17T14:38:00Z",
    },
    // Rejected order with filled_qty must be ignored
    {
      id: "rej-1",
      client_order_id: "donchian_entry_SPY_20261217144000_ffff",
      symbol: "SPY",
      side: "buy",
      qty: "99",
      filled_qty: "99",
      status: "rejected",
      filled_at: "2026-12-17T14:40:00Z",
    },
    // Partially-filled canceled order must still count filled_qty (15)
    {
      id: "mr-buy",
      client_order_id: "meanrev_entry_SPY_20261217144000_3333",
      symbol: "SPY",
      side: "buy",
      qty: "20",
      filled_qty: "15",
      status: "canceled",
      filled_at: "2026-12-17T14:40:00Z",
    },
    // Same-second UTC sell after buy (replay order + clamp)
    {
      id: "don-sell",
      client_order_id: "donchian_exit_SPY_20261216143700_4444",
      symbol: "SPY",
      side: "sell",
      qty: "5",
      filled_qty: "5",
      status: "expired",
      filled_at: "2026-12-16T14:37:00.500Z",
    },
    {
      id: "don-buy",
      client_order_id: "donchian_entry_SPY_20261216143700_5555",
      symbol: "SPY",
      side: "buy",
      qty: "30",
      filled_qty: "30",
      status: "filled",
      filled_at: "2026-12-16T14:37:00.100Z",
    },
  ];

  const attributed = attributePositions(positions, orders);
  assert.equal(attributed.length, 2);

  const spy = attributed.find((p) => p.symbol === "SPY");
  assert.ok(spy);
  assert.equal(spy.isShared, true);
  assert.deepEqual(spy.bots, ["donchian", "mean_reversion"]);
  assert.equal(spy.botShares.donchian, 25);
  assert.equal(spy.botShares.mean_reversion, 15);
  assert.equal(spy.stopPrice, 679);
  assert.ok(Math.abs(spy.stopDistPct - -3.0) < 1e-6);
  assert.equal(spy.activeStops.length, 2);

  const gld = attributed.find((p) => p.symbol === "GLD");
  assert.ok(gld);
  assert.equal(gld.isShared, false);
  assert.deepEqual(gld.bots, ["manual"]);
  assert.equal(gld.botShares.manual, 10);
  assert.equal(gld.stopPrice, null);
  assert.equal(gld.stopDistPct, null);
});

/* --------------------------------------------------------------------------
 * 3. filterOrdersByBot & Credential Storage
 * -------------------------------------------------------------------------- */
test("filterOrdersByBot filters orders cleanly by bot attribution", () => {
  const orders = [
    { id: "1", client_order_id: "donchian_entry_SPY_1" },
    { id: "2", client_order_id: "meanrev_entry_QQQ_2" },
    { id: "3", client_order_id: "custom_manual_3" },
    { id: "4", client_order_id: null },
  ];

  assert.equal(filterOrdersByBot(orders, "all").length, 4);
  assert.deepEqual(
    filterOrdersByBot(orders, "donchian").map((o) => o.id),
    ["1"]
  );
  assert.deepEqual(
    filterOrdersByBot(orders, "mean_reversion").map((o) => o.id),
    ["2"]
  );
  assert.deepEqual(
    filterOrdersByBot(orders, "manual").map((o) => o.id),
    ["3", "4"]
  );
});

test("saveCredentials / loadCredentials / clearCredentials manage storage cleanly", () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  assert.deepEqual(loadCredentials(mockStorage), { keyId: "", secretKey: "" });
  assert.equal(saveCredentials(mockStorage, "PKTEST123", "SECRET456"), true);
  assert.deepEqual(loadCredentials(mockStorage), {
    keyId: "PKTEST123",
    secretKey: "SECRET456",
  });

  clearCredentials(mockStorage);
  assert.deepEqual(loadCredentials(mockStorage), { keyId: "", secretKey: "" });
});

/* --------------------------------------------------------------------------
 * 4. AlpacaBrowserClient (mocked fetch, encoding, error handling, no secret leak)
 * -------------------------------------------------------------------------- */
test("AlpacaBrowserClient sends auth headers, encodes URLs, and maps endpoints", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    };
  };

  const client = new AlpacaBrowserClient({
    keyId: "PK_MY_TEST_KEY",
    secretKey: "SUPER_SECRET_VALUE_999",
    fetchImpl: mockFetch,
  });

  await client.getAccount();
  await client.getClock();
  await client.getPositions();
  await client.getOrders(50);
  await client.getPortfolioHistory("1W");
  await client.closePosition("BRK/B");
  await client.cancelOrder("ord/123");
  await client.flattenAll();

  assert.equal(calls.length, 8);
  assert.equal(calls[0].url, "https://paper-api.alpaca.markets/v2/account");
  assert.equal(calls[0].init.headers["APCA-API-KEY-ID"], "PK_MY_TEST_KEY");
  assert.equal(calls[0].init.headers["APCA-API-SECRET-KEY"], "SUPER_SECRET_VALUE_999");

  assert.equal(calls[1].url, "https://paper-api.alpaca.markets/v2/clock");
  assert.equal(calls[2].url, "https://paper-api.alpaca.markets/v2/positions");
  assert.match(calls[3].url, /\/v2\/orders\?status=all&limit=50&direction=desc$/);
  assert.match(
    calls[4].url,
    new RegExp(`/v2/account/portfolio/history\\?period=1W&timeframe=${PERIOD_TIMEFRAME_MAP["1W"]}$`)
  );
  assert.equal(calls[5].init.method, "DELETE");
  assert.equal(
    calls[5].url,
    "https://paper-api.alpaca.markets/v2/positions/BRK%2FB?cancel_orders=true"
  );
  assert.equal(calls[6].init.method, "DELETE");
  assert.equal(calls[6].url, "https://paper-api.alpaca.markets/v2/orders/ord%2F123");
  assert.equal(calls[7].init.method, "DELETE");
  assert.equal(
    calls[7].url,
    "https://paper-api.alpaca.markets/v2/positions?cancel_orders=true"
  );
});

test("AlpacaBrowserClient handles 401/403 and redacts secrets on error", async () => {
  const secret = "TOP_SECRET_DO_NOT_LEAK_777";
  const authFailClient = new AlpacaBrowserClient({
    keyId: "PK_BAD_KEY",
    secretKey: secret,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ message: `forbidden ${secret}` }),
    }),
  });

  await assert.rejects(
    () => authFailClient.getAccount(),
    (err) => {
      assert.ok(err instanceof AlpacaApiError);
      assert.equal(err.status, 403);
      assert.equal(err.code, "AUTH_ERROR");
      assert.equal(err.message.includes(secret), false);
      return true;
    }
  );

  const serverFailClient = new AlpacaBrowserClient({
    keyId: "PK_BAD_KEY",
    secretKey: secret,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      text: async () => `Upstream error echoing ${secret}`,
    }),
  });

  await assert.rejects(
    () => serverFailClient.getPositions(),
    (err) => {
      assert.ok(err instanceof AlpacaApiError);
      assert.equal(err.status, 500);
      assert.equal(err.message.includes(secret), false);
      assert.equal(err.message.includes("[REDACTED_SECRET]"), true);
      return true;
    }
  );
});

/* --------------------------------------------------------------------------
 * 5. Demo Mode Snapshot Validity
 * -------------------------------------------------------------------------- */
test("getDemoSnapshot returns valid multi-bot data with shared SPY attribution", () => {
  for (const period of ["1D", "1W", "1M", "3M"]) {
    const snap = getDemoSnapshot(period);
    assert.equal(snap.mode, "demo");
    assert.ok(Number(snap.account.equity) > 0);
    assert.equal(typeof snap.clock.is_open, "boolean");
    assert.ok(snap.positions.length >= 3);
    assert.ok(snap.orders.length >= 6);
    assert.ok(Array.isArray(snap.history.equity) && snap.history.equity.length > 5);

    const attributed = attributePositions(snap.positions, snap.orders);
    const spy = attributed.find((p) => p.symbol === "SPY");
    assert.ok(spy);
    assert.equal(spy.isShared, true);
    assert.deepEqual(spy.bots, ["donchian", "mean_reversion"]);
    assert.equal(spy.botShares.donchian, 25);
    assert.equal(spy.botShares.mean_reversion, 15);
  }
});

/* --------------------------------------------------------------------------
 * 6. createControlGuard (Safety-Locked Control Mode)
 * -------------------------------------------------------------------------- */
test("createControlGuard enforces Read-Only default, unlock confirmation, and one-time action tokens", async () => {
  const guard = createControlGuard();
  assert.equal(guard.isUnlocked(), false);

  // Blocked while locked
  assert.throws(() => guard.requestAction({ type: "close_position", symbol: "SPY" }), /locked/i);
  assert.throws(() => guard.unlock(false), /confirmation/i);
  assert.equal(guard.isUnlocked(), false);

  // Explicit unlock
  assert.equal(guard.unlock(true), true);
  assert.equal(guard.isUnlocked(), true);

  // Request action -> execute once -> second execution with same token fails
  const { token } = guard.requestAction({ type: "close_position", symbol: "SPY" });
  let executedCount = 0;
  const result = await guard.executeAction(token, async (act) => {
    executedCount += 1;
    return `closed:${act.symbol}`;
  });
  assert.equal(result, "closed:SPY");
  assert.equal(executedCount, 1);

  await assert.rejects(() => guard.executeAction(token, async () => "replay"), /expired|missing/i);

  // Relock blocks subsequent actions
  guard.lock();
  assert.equal(guard.isUnlocked(), false);
  assert.throws(() => guard.requestAction({ type: "flatten_all" }), /locked/i);
});

/* --------------------------------------------------------------------------
 * 7. renderEquityCurveSvg (normal, flat, empty, single-point, NaN resilience)
 * -------------------------------------------------------------------------- */
test("renderEquityCurveSvg renders valid SVG without NaN across all edge cases", () => {
  const cases = [
    {
      name: "normal",
      history: {
        timestamp: [1, 2, 3, 4],
        equity: [100000, 100500, 99800, 101200],
        base_value: 100000,
      },
    },
    {
      name: "flat",
      history: {
        timestamp: [1, 2, 3],
        equity: [100000, 100000, 100000],
        base_value: 100000,
      },
    },
    {
      name: "single-point",
      history: {
        timestamp: [1],
        equity: [100250],
        base_value: 100000,
      },
    },
    {
      name: "empty",
      history: {
        timestamp: [],
        equity: [],
      },
    },
    {
      name: "nan-resilience",
      history: {
        timestamp: [1, 2, 3, 4],
        equity: [Number.NaN, null, 100100, "bad", 100400],
        base_value: Number.NaN,
      },
    },
  ];

  for (const c of cases) {
    const svg = renderEquityCurveSvg(c.history);
    assert.ok(svg.includes("<svg"), `${c.name} should render <svg>`);
    assert.ok(svg.includes("</svg>"), `${c.name} should close </svg>`);
    assert.equal(svg.includes("NaN"), false, `${c.name} must never contain NaN`);
    assert.equal(svg.includes("Infinity"), false, `${c.name} must never contain Infinity`);
  }

  const metrics = computeChartMetrics({
    timestamp: [1, 2, 3, 4],
    equity: [100000, 110000, 99000, 105000],
    base_value: 100000,
  });
  assert.equal(metrics.returnUsd, 5000);
  assert.equal(metrics.returnPct, 5);
  assert.equal(metrics.maxDrawdownPct, -10);
});

/* --------------------------------------------------------------------------
 * 8. formatDualClock, sanitizeUrl, escapeHtml, and UI Safety Gates
 * -------------------------------------------------------------------------- */
test("formatDualClock produces valid HH:MM:SS strings for Istanbul (TR) and New York (NY)", () => {
  const fixedDate = new Date("2026-12-17T15:30:45Z");
  const clocks = formatDualClock(fixedDate);
  assert.match(clocks.tr, /^\d{2}:\d{2}:\d{2}$/);
  assert.match(clocks.ny, /^\d{2}:\d{2}:\d{2}$/);
  // In December: TR is UTC+3 (18:30:45), NY is UTC-5 (10:30:45)
  assert.equal(clocks.tr, "18:30:45");
  assert.equal(clocks.ny, "10:30:45");
});

test("sanitizeUrl & escapeHtml block XSS payloads", () => {
  assert.equal(sanitizeUrl("https://finance.yahoo.com/news/test"), "https://finance.yahoo.com/news/test");
  assert.equal(sanitizeUrl("http://example.com/path"), "http://example.com/path");
  assert.equal(sanitizeUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeUrl("  JAVASCRIPT:alert(1)"), null);
  assert.equal(sanitizeUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeUrl("vbscript:msgbox(1)"), null);
  assert.equal(sanitizeUrl("not a url"), null);

  const escaped = escapeHtml(`<script>alert("xss" & 'test')</script>`);
  assert.equal(escaped.includes("<script>"), false);
  assert.equal(
    escaped,
    "&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;test&#39;)&lt;/script&gt;"
  );
});

test("UI renderers gate write buttons on controlUnlocked and sanitize malicious briefing data", () => {
  const snap = getDemoSnapshot("1M");
  const attributed = attributePositions(snap.positions, snap.orders);

  const posLocked = renderPositionsHtml(attributed, false);
  assert.equal(posLocked.includes('data-action="close-position"'), false);

  const posUnlocked = renderPositionsHtml(attributed, true);
  assert.equal(posUnlocked.includes('data-action="close-position"'), true);

  const ordLocked = renderOrdersHtml(snap.orders, false);
  assert.equal(ordLocked.includes('data-action="cancel-order"'), false);

  const ordUnlocked = renderOrdersHtml(snap.orders, true);
  assert.equal(ordUnlocked.includes('data-action="cancel-order"'), true);

  const parts = renderBriefingParts({
    vix: { value: 18.2, change_pct: 2.5, regime: "ELEVATED", description: "<img src=x onerror=alert(1)>" },
    indices: [],
    breadth: { above_sma200: 10, total: 17, pct: 58.8 },
    headlines: [
      {
        title: "<script>evil()</script> Market Update",
        publisher: "Wire",
        link: "javascript:alert(1)",
        published_at: "2026-12-17T15:00:00Z",
      },
      {
        title: "Safe Headline",
        publisher: "Reuters",
        link: "https://example.com/article",
        published_at: "2026-12-17T15:05:00Z",
      },
    ],
  });

  assert.equal(parts.vixHtml.includes("<img"), false);
  assert.equal(parts.headlinesHtml.includes("<script>"), false);
  assert.equal(parts.headlinesHtml.includes("javascript:"), false);
  assert.equal(parts.headlinesHtml.includes('href="https://example.com/article"'), true);
});

/* --------------------------------------------------------------------------
 * 9. Contract E2E Compatibility Test (Actual docs/data/*.json & docs/index.html)
 * -------------------------------------------------------------------------- */
test("Contract E2E: actual docs/data snapshots and docs/index.html match panel expectations", () => {
  const manifest = JSON.parse(readFileSync(resolve(ROOT, "docs/data/manifest.json"), "utf8"));
  assert.equal(manifest.schema_version, "1.0");
  assert.ok(Array.isArray(manifest.bots) && manifest.bots.length >= 3);

  const botIds = manifest.bots.map((b) => b.id);
  for (const requiredId of ["donchian", "mean_reversion", "briefing"]) {
    assert.ok(botIds.includes(requiredId), `manifest missing ${requiredId}`);
  }

  for (const bot of manifest.bots) {
    const filePath = resolve(ROOT, "docs", bot.data_file);
    const payload = JSON.parse(readFileSync(filePath, "utf8"));
    assert.equal(payload.schema_version, "1.0");
    assert.equal(payload.bot_id, bot.id);

    if (bot.id === "donchian") {
      assert.ok(payload.summary && typeof payload.summary.total_tickers === "number");
      assert.ok(Array.isArray(payload.signals));
      const rows = renderDonchianRowsHtml(payload.signals);
      assert.ok(rows.includes("<tr"));
    } else if (bot.id === "mean_reversion") {
      assert.ok(payload.summary && typeof payload.summary.total_tickers === "number");
      assert.ok(Array.isArray(payload.signals));
      const rows = renderMeanRevRowsHtml(payload.signals);
      assert.ok(rows.includes("<tr"));
    } else if (bot.id === "briefing") {
      assert.ok(payload.vix && typeof payload.vix.regime === "string");
      assert.ok(payload.breadth && typeof payload.breadth.total === "number");
      assert.ok(Array.isArray(payload.headlines));
      const parts = renderBriefingParts(payload);
      assert.ok(parts.vixHtml.includes("CBOE VIX Index"));
      assert.ok(parts.breadthHtml.includes("Market Breadth"));
    }
  }

  const indexHtml = readFileSync(resolve(ROOT, "docs/index.html"), "utf8");

  // Zero external CDN script or stylesheet dependencies
  assert.equal(/<(script|link)[^>]+https?:\/\//i.test(indexHtml), false);

  // Module entrypoint and stylesheet (allow optional ?v=... cache-busting query)
  assert.match(indexHtml, /<script type="module" src="\.\/js\/app\.js(\?[^"]*)?"><\/script>/);
  assert.match(indexHtml, /<link rel="stylesheet" href="\.\/styles\.css(\?[^"]*)?" \/>/);

  // Required DOM IDs referenced by app.js
  const requiredIds = [
    "mode-badge",
    "market-status-badge",
    "clock-tr",
    "clock-ny",
    "refresh-interval",
    "btn-refresh",
    "btn-connect-keys",
    "btn-control-toggle",
    "btn-flatten-all",
    "kpi-equity",
    "kpi-day-pnl",
    "kpi-buying-power",
    "kpi-cash",
    "kpi-positions",
    "positions-container",
    "orders-container",
    "order-filters",
    "equity-chart-container",
    "chart-period-tabs",
    "donchian-table-body",
    "donchian-search",
    "donchian-sort",
    "meanrev-table-body",
    "briefing-vix",
    "briefing-indices",
    "briefing-breadth",
    "briefing-headlines",
    "modal-keys",
    "input-key-id",
    "input-secret-key",
    "modal-confirm",
    "btn-confirm-proceed",
  ];
  for (const id of requiredIds) {
    assert.ok(indexHtml.includes(`id="${id}"`), `docs/index.html must include id="${id}"`);
  }
});

// ---------- Quant Engine Terminal & Crypto Attribution Tests ----------
import {
  renderCryptoRadarRowsHtml,
  renderDecisionTraceHtml,
  renderEnsembleGaugeHtml,
  renderInventoryBarHtml,
  renderKalmanChartSvg,
  renderTurnoverRankerHtml,
} from "../docs/js/quant_ui.js";

test("parseBotFromClientOrderId maps crypto_ prefix to crypto_turnover", () => {
  assert.equal(parseBotFromClientOrderId("crypto_entry_BTCUSD_20261217120000_abcd"), "crypto_turnover");
  assert.equal(parseBotFromClientOrderId("CRYPTO_EXIT_SOLUSD_20261217120500_1234"), "crypto_turnover");
});

test("quant_ui renderers produce valid HTML/SVG and escape untrusted input", () => {
  const telemetry = {
    summary: { positive_edge_count: 1, skipped_negative_edge: 1 },
    ranked_entries: [
      {
        bot: "crypto_turnover",
        symbol: "SOL/USD",
        p_kalman: 0.64,
        expected_edge_pct: 1.42,
        score_bps_per_hr: 17.75,
        positive_edge: true,
        signal: "BUY",
      },
      {
        bot: "crypto_turnover",
        symbol: "<script>alert(1)</script>",
        p_kalman: 0.38,
        expected_edge_pct: -0.65,
        score_bps_per_hr: -8.1,
        positive_edge: false,
        signal: "SKIP_NEG_EDGE",
      },
    ],
    ensembles_by_bot: {
      crypto_turnover: {
        symbol: "SOL/USD",
        bot: "crypto_turnover",
        p_kalman: 0.64,
        raw_logit: 0.58,
        votes_up: 5,
        votes_down: 1,
        factors: [{ name: "Ref Level Δ", contribution: 0.25, vote: "UP" }],
      },
    },
    kalman_by_bot: {
      crypto_turnover: [
        { t: "1", raw_p: 0.52, kalman_p: 0.52 },
        { t: "2", raw_p: 0.68, kalman_p: 0.59 },
        { t: "3", raw_p: 0.65, kalman_p: 0.62 },
      ],
    },
    decision_trace: [
      {
        timestamp: "2026-12-17T22:00:00Z",
        bot: "crypto_turnover",
        symbol: "SOL/USD",
        action: "BUY",
        score_bps_per_hr: 17.75,
        p_kalman: 0.64,
        reason: "Ranked #1 positive edge",
      },
    ],
  };

  const rankHtml = renderTurnoverRankerHtml(telemetry, "all");
  assert.ok(rankHtml.includes("SOL/USD"));
  assert.ok(rankHtml.includes("SKIP NEG EDGE"));
  assert.ok(!rankHtml.includes("<script>alert(1)</script>"));

  const ensHtml = renderEnsembleGaugeHtml(telemetry, "crypto_turnover");
  assert.ok(ensHtml.includes("64%"));
  assert.ok(ensHtml.includes("SOL/USD"));

  const kalmanSvg = renderKalmanChartSvg(telemetry, "crypto_turnover");
  assert.ok(kalmanSvg.includes("<svg"));
  assert.ok(kalmanSvg.includes("Kalman p = 62.0%"));

  const traceHtml = renderDecisionTraceHtml(telemetry, "all");
  assert.ok(traceHtml.includes("Ranked #1 positive edge"));

  const invHtml = renderInventoryBarHtml(
    { equity: 100000, cash: 70000 },
    [
      { symbol: "SPY", market_value: 20000, asset_class: "us_equity" },
      { symbol: "BTC/USD", market_value: 10000, asset_class: "crypto" },
    ]
  );
  assert.ok(invHtml.includes("Equities"));
  assert.ok(invHtml.includes("Crypto"));
  assert.ok(invHtml.includes("Cash"));

  const cryptoRows = renderCryptoRadarRowsHtml([
    { symbol: "BTC/USD", close: 95000, ema50: 93000, p_kalman: 0.61, score_bps_per_hr: 12.5, stop_price: 92000, signal: "BUY" },
  ]);
  assert.ok(cryptoRows.includes("BTC/USD"));
  assert.ok(cryptoRows.includes("BUY"));
});

// ---------- T Core PWA & Mobile Wrapper Contract Tests ----------
test("T Core PWA manifest, icons, service worker, index.html, and Capacitor config meet contract", () => {
  const manifestPath = resolve(ROOT, "docs/manifest.webmanifest");
  assert.ok(existsSync(manifestPath), "docs/manifest.webmanifest must exist");
  const pwaManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(pwaManifest.name, "T Core");
  assert.equal(pwaManifest.short_name, "T Core");
  assert.equal(pwaManifest.display, "standalone");
  assert.ok(Array.isArray(pwaManifest.icons) && pwaManifest.icons.length >= 3);
  for (const icon of pwaManifest.icons) {
    const iconFile = resolve(ROOT, "docs", String(icon.src).replace(/^\.\//, ""));
    assert.ok(existsSync(iconFile), `Missing manifest icon file: ${iconFile}`);
  }

  const swPath = resolve(ROOT, "docs/sw.js");
  assert.ok(existsSync(swPath), "docs/sw.js must exist");
  const swSrc = readFileSync(swPath, "utf8");
  assert.ok(swSrc.includes("url.origin !== self.location.origin"), "sw.js must skip cross-origin requests");

  const indexHtml = readFileSync(resolve(ROOT, "docs/index.html"), "utf8");
  assert.ok(indexHtml.includes("<title>T Core</title>"));
  assert.ok(indexHtml.includes("./manifest.webmanifest"));
  assert.ok(indexHtml.includes("apple-touch-icon"));
  assert.ok(indexHtml.includes('id="btn-install-app"'));
  assert.ok(indexHtml.includes('id="modal-install-app"'));

  const capConfigPath = resolve(ROOT, "mobile/capacitor.config.json");
  assert.ok(existsSync(capConfigPath), "mobile/capacitor.config.json must exist");
  const capConfig = JSON.parse(readFileSync(capConfigPath, "utf8"));
  assert.equal(capConfig.appName, "T Core");
  assert.equal(capConfig.appId, "com.kaichixx.tcore");
});

// ---------- Live Candlestick Charts, Execution Controls & GitHub Sync Tests ----------
import {
  formatCryptoPair,
  generateDemoBars,
  isCryptoSymbol,
} from "../docs/js/alpaca.js";
import {
  computeEma,
  formatBarReadoutHtml,
  renderCandlestickChartSvg,
} from "../docs/js/live_chart.js";
import {
  GitHubActionsClient,
  summarizeBotHeartbeats,
} from "../docs/js/github_api.js";
import {
  appendAuditEntry,
  checkCircuitBreaker,
  clearAiCredentials,
  clearAuditLog,
  clearGithubPat,
  computeLivePortfolioHeat,
  computeOrderImpact,
  computeSectorExposure,
  exportAuditCsv,
  exportAuditJson,
  loadAiConfig,
  loadAuditLog,
  loadGithubPat,
  loadTradeNotes,
  normalizeSymbolKey,
  pairClosedTradesForJournal,
  saveAiConfig,
  saveGithubPat,
  saveTradeNote,
} from "../docs/js/state.js";
import { renderAgentCouncilHtml, renderBotOrchestrationHtml } from "../docs/js/ui.js";
import {
  renderCalibrationHtml,
  renderResearchLibraryHtml,
  renderRiskDashboardHtml,
  renderSleevePerformanceHtml,
  renderTradeJournalHtml,
  renderWalkForwardHeatmapHtml,
} from "../docs/js/evidence_ui.js";
import {
  AiAssistantClient,
  GEMINI_FALLBACK_MODELS,
  buildHudContextSummary,
  buildLocalQuantReply,
  buildSystemInstruction,
  detectSpeechLang,
  extractSuggestedTicketAction,
  normalizeGeminiContents,
  prepareTextForSpeech,
  renderAiMessagesHtml,
  sanitizeAiBaseUrl,
} from "../docs/js/ai_assistant.js";

test("computeOrderImpact and checkCircuitBreaker validate risk math cleanly", () => {
  const impShares = computeOrderImpact({
    symbol: "NVDA",
    side: "buy",
    qtyMode: "shares",
    rawQty: 100,
    price: 140,
    equity: 100000,
    buyingPower: 200000,
    stopPrice: 133,
  });
  assert.equal(impShares.shares, 100);
  assert.equal(impShares.notional, 14000);
  assert.ok(Math.abs(impShares.bpImpactPct - 7) < 1e-6);
  assert.equal(impShares.dollarRisk, 700);
  assert.equal(impShares.warnings.length, 0);

  const impNotional = computeOrderImpact({
    symbol: "AAPL",
    side: "buy",
    qtyMode: "pct_equity",
    rawQty: 300,
    price: 200,
    equity: 100000,
    buyingPower: 150000,
  });
  assert.equal(impNotional.notional, 300000);
  assert.ok(impNotional.warnings.some((w) => w.includes("buying power")));

  const tripped = checkCircuitBreaker({
    account: { equity: "96500", last_equity: "100000" },
    maxDailyLossPct: 2.5,
  });
  assert.equal(tripped.tripped, true);
  assert.ok(tripped.message.includes("CIRCUIT BREAKER"));

  const ok = checkCircuitBreaker({
    account: { equity: "99000", last_equity: "100000" },
    maxDailyLossPct: 2.5,
  });
  assert.equal(ok.tripped, false);

  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  assert.equal(saveGithubPat(storage, "ghp_secret123"), true);
  assert.equal(loadGithubPat(storage), "ghp_secret123");
  clearGithubPat(storage);
  assert.equal(loadGithubPat(storage), "");
});

test("attributePositions normalizes crypto symbols and attributes turbo_margin short + TP orders", () => {
  assert.equal(normalizeSymbolKey("LINK/USD"), "LINKUSD");
  const positions = [
    { symbol: "LINKUSD", qty: "50", avg_entry_price: "20", current_price: "22", market_value: "1100", unrealized_pl: "100", unrealized_plpc: "0.10" },
    { symbol: "TSLA", qty: "-10", avg_entry_price: "360", current_price: "345", market_value: "-3450", unrealized_pl: "150", unrealized_plpc: "0.043" },
  ];
  const orders = [
    { id: "c1", client_order_id: "crypto_entry_LINKUSD_1", symbol: "LINK/USD", side: "buy", filled_qty: "50", status: "filled", filled_at: "2026-12-17T10:00:00Z" },
    { id: "c2", client_order_id: "crypto_stop_LINKUSD_1", symbol: "LINK/USD", side: "sell", qty: "50", stop_price: "19.5", status: "new" },
    { id: "t1", client_order_id: "turbo_short_TSLA_1", symbol: "TSLA", side: "sell", filled_qty: "10", status: "filled", filled_at: "2026-12-17T11:00:00Z" },
    { id: "t2", client_order_id: "turbo_sl_TSLA_1", symbol: "TSLA", side: "buy", qty: "10", stop_price: "372", status: "new" },
    { id: "t3", client_order_id: "turbo_tp_TSLA_1", symbol: "TSLA", side: "buy", qty: "10", limit_price: "320", status: "new" },
  ];

  const attributed = attributePositions(positions, orders);
  const linkPos = attributed.find((p) => p.symbol === "LINKUSD");
  assert.equal(linkPos.bots[0], "crypto_turnover");
  assert.equal(linkPos.botShares.crypto_turnover, 50);
  assert.equal(linkPos.stopPrice, 19.5);

  const tslaPos = attributed.find((p) => p.symbol === "TSLA");
  assert.equal(tslaPos.side, "short");
  assert.equal(tslaPos.bots[0], "turbo_margin");
  assert.equal(tslaPos.botShares.turbo_margin, 10);
  assert.equal(tslaPos.stopPrice, 372);
  assert.equal(tslaPos.tpPrice, 320);
});

test("live_chart renders candlestick SVG with EMA, volume, overlays, and escapes XSS", () => {
  const bars = generateDemoBars("BTC/USD", "15Min", 40, 95000);
  assert.equal(bars.length, 40);
  const ema = computeEma(bars.map((b) => b.c), 20);
  assert.equal(ema.length, 40);

  const svg = renderCandlestickChartSvg({
    symbol: "BTC/USD",
    timeframe: "15Min",
    bars,
    entryPrice: bars[20].c,
    stopLoss: bars[20].c * 0.98,
    takeProfit: bars[20].c * 1.04,
    activeIdx: 15,
  });
  assert.ok(svg.includes("<svg"));
  assert.ok(svg.includes("ENTRY "));
  assert.ok(svg.includes("SL "));
  assert.ok(svg.includes("TP "));
  assert.ok(!svg.includes("NaN"));

  const emptySvg = renderCandlestickChartSvg({
    symbol: '<img src=x onerror=alert(1)>',
    bars: [],
  });
  assert.equal(emptySvg.includes("<img src=x"), false);
  assert.ok(emptySvg.includes("&lt;img"));

  const readout = formatBarReadoutHtml({ bar: bars[0], symbol: "BTC/USD", timeframe: "15Min", source: "alpaca-crypto" });
  assert.ok(readout.includes("LIVE CRYPTO"));
  assert.ok(readout.includes("BTC/USD"));
});

test("AlpacaBrowserClient supports orders, partial closes, cancelAll, and getBars", async () => {
  assert.equal(isCryptoSymbol("BTCUSD"), true);
  assert.equal(isCryptoSymbol("AAPL"), false);
  assert.equal(formatCryptoPair("BTCUSD"), "BTC/USD");

  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes("/v1beta3/crypto/us/bars")) {
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            bars: {
              "BTC/USD": [
                { t: "2026-12-18T06:15:00Z", o: 44800, h: 44900, l: 44750, c: 44850, v: 2 },
                { t: "2026-12-18T06:00:00Z", o: 44700, h: 44820, l: 44690, c: 44800, v: 3 },
              ],
            },
          }),
      };
    }
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ id: "ord-1", status: "accepted" }),
    };
  };

  const client = new AlpacaBrowserClient({
    keyId: "PKTEST123",
    secretKey: "SKTEST456",
    fetchImpl: mockFetch,
  });

  await client.submitOrder({
    symbol: "AAPL",
    side: "buy",
    qty: "10",
    type: "market",
    takeProfitPrice: "250",
    stopLossPrice: "215",
  });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body.order_class, "bracket");
  assert.equal(calls[0].body.take_profit.limit_price, "250");

  await client.closePosition("AAPL", { percentage: 25 });
  assert.ok(calls[1].url.includes("percentage=25"));
  assert.equal(calls[1].url.includes("cancel_orders=true"), false);

  await client.cancelAllOrders();
  assert.equal(calls[2].method, "DELETE");
  assert.ok(calls[2].url.endsWith("/v2/orders"));

  const barsRes = await client.getBars("BTCUSD", "15Min", 2);
  assert.equal(barsRes.source, "alpaca-crypto");
  assert.equal(barsRes.bars.length, 2);
  assert.equal(barsRes.bars[0].t, "2026-12-18T06:00:00Z"); // reversed to chronological order
});

test("GitHubActionsClient syncs variables (PATCH->404->POST), triggers workflows, redacts PAT, and renders orchestration", async () => {
  const calls = [];
  const secretToken = "ghp_super_secret_token_value";
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (opts.method === "PATCH" && url.includes("MAX_OPEN_POSITIONS")) {
      return { status: 404, ok: false, text: async () => JSON.stringify({ message: "Not Found" }) };
    }
    if (opts.method === "GET" && url.includes("/actions/runs")) {
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            workflow_runs: [
              { path: ".github/workflows/turbo_margin.yml", status: "completed", conclusion: "success", run_number: 42, updated_at: "2026-12-18T06:00:00Z" },
            ],
          }),
      };
    }
    if (opts.method === "GET" && url.includes("fail-auth")) {
      throw new Error(`bad ${secretToken}`);
    }
    return { status: 204, ok: true, text: async () => "" };
  };

  const gh = new GitHubActionsClient({ token: secretToken, fetchImpl: mockFetch });
  const runs = await gh.fetchWorkflowRuns();
  const hb = summarizeBotHeartbeats(runs);
  assert.equal(hb.find((x) => x.key === "turbo_margin").ok, true);
  assert.equal(hb.find((x) => x.key === "turbo_margin").runNumber, 42);

  const res = await gh.syncVariables({ MAX_OPEN_POSITIONS: "12" });
  assert.equal(res.count, 1);
  assert.equal(res.updated[0].action, "created");

  await gh.triggerWorkflow("turbo_margin.yml", { inputs: { account: "kai" } });
  const dispatchCall = calls.find((c) => c.url.includes("/dispatches"));
  assert.equal(dispatchCall.method, "POST");
  assert.equal(dispatchCall.body.inputs.account, "kai");

  await assert.rejects(
    () => gh._request("GET", "/fail-auth"),
    (err) => err.message.includes("[REDACTED_PAT]") && !err.message.includes(secretToken)
  );

  const orchHtml = renderBotOrchestrationHtml({
    heartbeats: hb,
    pausedBots: { turbo_margin: true },
    hasPat: true,
    controlUnlocked: true,
  });
  assert.ok(orchHtml.includes("PAUSED"));
  assert.ok(orchHtml.includes("OK · #42"));
  assert.ok(orchHtml.includes('data-action="run-workflow"'));
});

test("Execution Terminal DOM IDs and v11 service worker contract match", () => {
  const indexHtml = readFileSync(resolve(ROOT, "docs/index.html"), "utf8");
  const swSrc = readFileSync(resolve(ROOT, "docs/sw.js"), "utf8");
  const appSrc = readFileSync(resolve(ROOT, "docs/js/app.js"), "utf8");
  assert.ok(swSrc.includes("t-core-hud-v11"));
  assert.ok(indexHtml.includes("?v=20261226a"));
  assert.equal(/<(script|link)[^>]+https?:\/\//i.test(indexHtml), false);

  for (const id of [
    "circuit-breaker-banner",
    "order-ticket-card",
    "form-order-ticket",
    "live-chart-card",
    "live-chart-container",
    "agent-council-card",
    "agent-council-container",
    "select-council-provider",
    "input-council-agent-model",
    "input-council-judge-model",
    "btn-push-council-models",
    "btn-run-council-dry",
    "btn-run-council-live",
    "bot-orchestration-card",
    "bot-orchestration-grid",
    "sleeve-flatten-bar",
    "btn-cancel-all-orders",
    "modal-github-sync",
    "modal-edit-sltp",
    "btn-push-github-vars",
    "btn-pull-github-vars",
    "risk-dashboard-card",
    "evidence-suite-card",
    "evidence-tabs",
    "evidence-tab-research",
    "confirm-phrase-wrap",
    "input-confirm-phrase",
    "chk-pat-session-only",
    "modal-audit-log",
    "modal-alert-rules",
    "modal-trade-note",
    "btn-theme-cycle",
    "btn-compact-mode",
    "slider-risk-pct",
    "input-max-heat",
    "input-dd-scale",
    "btn-ai-copilot",
    "ai-copilot-card",
    "ai-voice-orb",
    "btn-ai-talk",
    "btn-ai-handsfree",
    "btn-ai-stop-voice",
    "btn-ai-link-key",
    "ai-inline-error",
    "form-ai-chat",
    "modal-ai-link",
    "form-ai-link",
    "input-ai-api-key",
    "chk-ai-session-only",
    "btn-save-ai-direct",
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing execution terminal DOM id="${id}"`);
  }

  assert.ok(appSrc.includes('requirePhrase: "FLATTEN"'));
  assert.ok(appSrc.includes('inputs.bot = botId === "mean_reversion" ? "mean_reversion"'));
});

test("computeOrderImpact slippage, computeLivePortfolioHeat, sector exposure, and closed journal pairing work accurately", () => {
  const costImp = computeOrderImpact({
    symbol: "BTC/USD",
    side: "buy",
    qtyMode: "notional",
    rawQty: 50000,
    price: 50000,
    equity: 100000,
    buyingPower: 150000,
    stopPrice: 48000,
  });
  assert.equal(costImp.spreadBps, 10);
  assert.ok(costImp.slippageBps > 0);
  assert.ok(costImp.estCostUsd > 25);

  const heat = computeLivePortfolioHeat({
    attributedPositions: [
      { symbol: "NVDA", side: "long", qty: 100, currentPrice: 140, stopPrice: 133 },
      { symbol: "BTC/USD", side: "long", qty: 0.5, currentPrice: 60000, stopPrice: null },
    ],
    equity: 100000,
    unstoppedFallbackPct: 0.04,
  });
  assert.equal(heat.stoppedCount, 1);
  assert.equal(heat.unstoppedCount, 1);
  assert.equal(heat.whatIfAllStopsHitUsd, 700);
  assert.equal(heat.totalRiskUsd, 1900);
  assert.ok(Math.abs(heat.heatPct - 1.9) < 1e-6);

  const sectors = computeSectorExposure({
    positions: [
      { symbol: "NVDA", market_value: "20000", asset_class: "us_equity" },
      { symbol: "BTC/USD", market_value: "15000", asset_class: "crypto" },
    ],
    equity: 100000,
    sectorMap: { NVDA: "Semiconductors", "BTC/USD": "Crypto" },
  });
  assert.equal(sectors[0].sector, "Semiconductors");
  assert.equal(sectors[0].pctEq, 20);
  assert.equal(sectors[1].sector, "Crypto");

  const closed = pairClosedTradesForJournal([
    {
      id: "e1",
      symbol: "SPY",
      side: "buy",
      status: "filled",
      filled_qty: "10",
      filled_avg_price: "500",
      filled_at: "2026-12-17T10:00:00Z",
      client_order_id: "donchian_entry_SPY_1",
    },
    {
      id: "x1",
      symbol: "SPY",
      side: "sell",
      status: "filled",
      filled_qty: "10",
      filled_avg_price: "525",
      filled_at: "2026-12-17T16:00:00Z",
      client_order_id: "donchian_exit_SPY_1",
    },
  ]);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].bot, "donchian");
  assert.equal(closed[0].pnlUsd, 250);
  assert.ok(Math.abs(closed[0].pnlPct - 5) < 1e-6);
});

test("Audit log CSV/JSON exports, Trade Notes, and Session-Only PAT isolation work safely", () => {
  const mkStore = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  };
  const local = mkStore();
  const sess = mkStore();

  saveGithubPat(local, "github_pat_session_secret", { sessionOnly: true, sessionStore: sess });
  assert.equal(loadGithubPat(local), "");
  assert.equal(loadGithubPat(local, sess), "github_pat_session_secret");
  clearGithubPat(local, sess);
  assert.equal(loadGithubPat(local, sess), "");

  appendAuditEntry(local, { account: "kai", action: "flatten_all", symbol: "ACCOUNT", status: "ok", detail: 'Quote "test"' });
  const logs = loadAuditLog(local);
  assert.equal(logs.length, 1);
  const csv = exportAuditCsv(logs);
  assert.ok(csv.includes('"flatten_all"'));
  assert.ok(csv.includes('""test""'));
  const jsonTxt = exportAuditJson(logs);
  assert.ok(JSON.parse(jsonTxt)[0].account === "KAI");
  clearAuditLog(local);
  assert.equal(loadAuditLog(local).length, 0);

  saveTradeNote(local, "x1", "Strong RVOL confirmation");
  assert.equal(loadTradeNotes(local).x1, "Strong RVOL confirmation");
});

test("evidence_ui renderers produce Performance, Heatmap, Calibration, Risk & Journal HTML and escape XSS", () => {
  const sampleEvidence = {
    data_source: "yfinance-live",
    updated_at: "2026-12-18T00:00:00Z",
    sleeves: {
      donchian: { label: "Donchian 20/10", nav_curve: [{ t: "2025-01-01", nav: 100 }, { t: "2026-01-01", nav: 118 }], metrics: { total_return_pct: 18, cagr_pct: 18, max_drawdown_pct: 6.2, sharpe: 1.4, sortino: 2.1, calmar: 2.9, win_rate_pct: 48, expectancy_r: 0.35, profit_factor: 1.85, sqn: 2.1, sharpe_t_stat: 1.9, deflated_sharpe: 0.92 } },
      combined: { label: "Combined", nav_curve: [{ t: "2025-01-01", nav: 100 }, { t: "2026-01-01", nav: 114 }], metrics: { var_95_pct: 1.6, cvar_95_pct: 2.4 } },
    },
    benchmarks: {
      spy_bh: { label: "SPY B&H", nav_curve: [{ t: "2025-01-01", nav: 100 }, { t: "2026-01-01", nav: 112 }], metrics: { total_return_pct: 12 } },
    },
    heatmaps: {
      donchian: { rows: ["E20"], cols: ["X10"], n_trials: 9, cells: [{ row: "E20", col: "X10", sharpe: 1.35, total_return_pct: 16.5, n_trades: 24 }] },
    },
    walk_forward: {
      donchian: [{ window: 1, test_start: "2025-06-01", test_end: "2025-09-01", selected: "E20/X10", train_sharpe: 1.4, test_sharpe: 1.1, test_return_pct: 5.2, test_max_dd_pct: 3.1, test_win_rate_pct: 52 }],
    },
    calibration: {
      sample_count: 500,
      oos_count: 200,
      base_rate: 0.54,
      raw_brier: 0.241,
      kalman_brier: 0.232,
      platt_brier: 0.221,
      raw_log_loss: 0.67,
      platt_log_loss: 0.63,
      kalman_mle: { q: 0.03, r: 0.15 },
      platt_params: { a: 1.15, b: 0.04 },
      reliability_kalman: [{ bucket: "50-62%", count: 60, pred_mean: 0.56, actual_rate: 0.58 }],
      reliability_platt: [{ bucket: "50-62%", count: 60, pred_mean: 0.57, actual_rate: 0.58 }],
    },
    portfolio_risk: {
      correlation: { shrinkage: 0.18, symbols: ["SPY", "QQQ"], corr: [[1.0, 0.85], [0.85, 1.0]], portfolio_vol_ann_pct: 17.5 },
    },
  };

  const perfHtml = renderSleevePerformanceHtml(sampleEvidence);
  assert.ok(perfHtml.includes("<svg"));
  assert.ok(perfHtml.includes("Donchian 20/10"));
  assert.ok(perfHtml.includes("SPY B&amp;H"));

  const wfHtml = renderWalkForwardHeatmapHtml(sampleEvidence, "donchian");
  assert.ok(wfHtml.includes("hm-cell-hi"));
  assert.ok(wfHtml.includes("E20/X10"));

  const calHtml = renderCalibrationHtml(sampleEvidence);
  assert.ok(calHtml.includes("0.2210"));
  assert.ok(calHtml.includes("Q=0.03 R=0.15"));

  const riskHtml = renderRiskDashboardHtml({
    heat: { heatPct: 2.1, totalRiskUsd: 2100, whatIfAllStopsHitUsd: 1500, whatIfAllStopsHitPct: 1.5, stoppedCount: 2, unstoppedCount: 1 },
    sectorExposure: [{ sector: "Semiconductors", value: 20000, pctEq: 20 }],
    evidence: sampleEvidence,
    maxHeatPct: 6,
  });
  assert.ok(riskHtml.includes("Semiconductors"));
  assert.ok(riskHtml.includes("0.85"));

  const xssJournal = renderTradeJournalHtml(
    [{ id: "t1", symbol: "<img src=x onerror=alert(1)>", side: "long", bot: "donchian", qty: 5, entryPx: 10, exitPx: 12, pnlUsd: 10, pnlPct: 20, exitAt: "2026-12-18T00:00:00Z" }],
    { t1: "<script>evil()</script>" }
  );
  assert.equal(xssJournal.includes("<img src=x"), false);
  assert.equal(xssJournal.includes("<script>evil"), false);
  assert.ok(xssJournal.includes("&lt;img src=x"));
});

test("renderResearchLibraryHtml renders OOS proofs, verdicts, papers and blocks XSS/javascript links", () => {
  assert.ok(renderResearchLibraryHtml(null).includes("empty-state"));

  const researchEvidence = {
    research_lab: {
      overfitting_pbo: {
        donchian: { pbo_pct: 42.9, overfit_risk: "MODERATE" },
        mean_reversion: { pbo_pct: 21.4, overfit_risk: "LOW" },
      },
      gmm_regime: {
        current_regime: "Steady State",
        current_risk_scale: 1.02,
        probabilities: {
          "Steady State": 0.72,
          "Inflation / Trend": 0.15,
          "Walking on Ice": 0.08,
          Crisis: 0.05,
        },
      },
      hrp: {
        ordered_symbols: ["GLD", "SPY"],
        latest_weights: { GLD: 0.65, SPY: 0.35 },
        hrp_vol_ann_pct: 9.8,
        ew_vol_ann_pct: 14.2,
      },
      tsmom: {
        latest_signals: [
          { symbol: "SPY", tsmom_z: 1.45, ewma_ann_vol_pct: 13.5, target_weight_pct: 18.2 },
        ],
      },
      meta_labeling: {
        embargo_bars: 10,
        oos_events: 240,
        brier_improvement_vs_raw: 0.021,
        feature_weights: [{ feature: "adx_14", weight: 0.412 }],
      },
      side_by_side: [
        {
          domain: "Portfolio Allocation",
          baseline_name: "1/N Equal Weight",
          baseline_sharpe: 0.45,
          baseline_dd_pct: 22.0,
          baseline_ret_pct: 8.5,
          research_name: "Lopez de Prado HRP",
          research_sharpe: 1.15,
          research_dd_pct: 12.5,
          research_ret_pct: 19.4,
          metric_unit: "pct",
          verdict: "READY TO PROMOTE",
        },
        {
          domain: "Probability Gate",
          baseline_name: "Raw Logit",
          baseline_sharpe: 0.2,
          baseline_dd_pct: 15.0,
          baseline_ret_pct: 1.5,
          research_name: "Triple-Barrier Meta",
          research_sharpe: 0.8,
          research_dd_pct: 8.0,
          research_ret_pct: 6.4,
          metric_unit: "util",
          verdict: "READY TO PROMOTE",
        },
      ],
      papers: [
        {
          firm: "Two Sigma",
          title: "Unsupervised GMM Regimes",
          authors_year: "2024",
          target_sleeve: "Portfolio Regime Gate",
          verdict: "SHADOW ONLY",
          formula_summary: "4-state diagonal GMM",
          proof_summary: "OOS Sharpe +0.05",
          url: "https://example.org/paper",
          blog_url: "javascript:alert(1)",
        },
        {
          firm: "<img src=x onerror=alert(1)>",
          title: "<script>bad()</script>",
          authors_year: "2025",
          target_sleeve: "Test",
          verdict: "DIAGNOSTIC",
          formula_summary: "f(x)",
          proof_summary: "test",
          url: "javascript:alert(2)",
        },
      ],
    },
  };

  const html = renderResearchLibraryHtml(researchEvidence);
  assert.ok(html.includes("Two Sigma"));
  assert.ok(html.includes("READY TO PROMOTE"));
  assert.ok(html.includes("https://example.org/paper"));
  assert.ok(html.includes("Brier Saved +0.0210"));
  assert.ok(html.includes("18.2%"));
  assert.ok(html.includes("&lt;img src=x"));
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(html.includes("<script>bad"), false);
  assert.equal(html.includes("javascript:alert"), false);
});

test("saveAiConfig / loadAiConfig / clearAiCredentials isolate sessionOnly keys and preserve voice settings", () => {
  const mkStore = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  };
  const local = mkStore();
  const sess = mkStore();
  assert.equal(loadAiConfig(local, sess).model, "gemini-3.5-flash-lite");

  assert.equal(
    saveAiConfig(
      local,
      {
        provider: "gemini",
        apiKey: "AIza_secret_test_key_1234",
        sessionOnly: true,
        model: "gemini-4-hydrogen",
        voice: { language: "tr-TR", handsFree: true, rate: 1.15 },
      },
      { sessionStore: sess }
    ),
    true
  );

  // Secret must ONLY live in sessionStore when sessionOnly=true
  assert.equal(local.getItem("qd_ai_api_key"), null);
  assert.equal(sess.getItem("qd_ai_api_key"), "AIza_secret_test_key_1234");
  const loadedSess = loadAiConfig(local, sess);
  assert.equal(loadedSess.apiKey, "AIza_secret_test_key_1234");
  assert.equal(loadedSess.sessionOnly, true);
  assert.equal(loadedSess.model, "gemini-4-hydrogen");
  assert.equal(loadedSess.voice.language, "tr-TR");
  assert.equal(loadedSess.voice.handsFree, true);

  // Switching to persistent local storage wipes sessionStore copy
  saveAiConfig(
    local,
    {
      provider: "openai_compat",
      apiKey: "sk-persistent-9876",
      sessionOnly: false,
      model: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      voice: { language: "en-US", handsFree: false, rate: 1.0 },
    },
    { sessionStore: sess }
  );
  assert.equal(sess.getItem("qd_ai_api_key"), null);
  assert.equal(loadAiConfig(local, sess).apiKey, "sk-persistent-9876");

  clearAiCredentials(local, sess);
  const afterClear = loadAiConfig(local, sess);
  assert.equal(afterClear.apiKey, "");
  assert.equal(afterClear.voice.language, "en-US");
});

test("AiAssistantClient calls Gemini & OpenAI-compat safely, sends audio inlineData, redacts secrets, and validates URLs", async () => {
  assert.equal(sanitizeAiBaseUrl("https://generativelanguage.googleapis.com/v1beta/"), "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(sanitizeAiBaseUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1");
  assert.equal(sanitizeAiBaseUrl("javascript:alert(1)", "https://fallback.example/v1"), "https://fallback.example/v1");
  assert.equal(sanitizeAiBaseUrl("http://evil.example.com/v1", "https://fallback.example/v1"), "https://fallback.example/v1");

  const calls = [];
  const geminiSecret = "AIzaSuperSecretGeminiKey999";
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes("/models?") || url.endsWith("/models")) {
      return {
        status: 200,
        ok: true,
        text: async () =>
          JSON.stringify({
            models: [
              { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
            ],
          }),
      };
    }
    if (url.includes("trigger-err")) {
      return {
        status: 403,
        ok: false,
        text: async () => JSON.stringify({ error: { message: `Denied for ${geminiSecret}` } }),
      };
    }
    if (url.includes("chat/completions")) {
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ choices: [{ message: { content: "OpenAI-compat ok." } }] }),
      };
    }
    return {
      status: 200,
      ok: true,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "internal reasoning should not speak" },
                  { text: "NVDA trend intact. [TICKET symbol=nvda side=BUY]" },
                ],
              },
            },
          ],
        }),
    };
  };

  const gem = new AiAssistantClient({ provider: "gemini", apiKey: geminiSecret, model: "gemini-3.8-flash", fetchImpl: mockFetch });
  const models = await gem.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "gemini-3.8-flash");
  assert.equal(calls[0].headers["x-goog-api-key"], geminiSecret);
  assert.equal(calls[0].url.includes(geminiSecret), false);

  const reply = await gem.sendMessage({
    messages: [{ role: "user", text: "What about NVDA?" }],
    systemPrompt: "SYSTEM",
    audioData: "data:audio/webm;base64,ZmFrZWF1ZGlv",
    audioMimeType: "audio/webm;codecs=opus",
  });
  assert.equal(reply.text, "NVDA trend intact. [TICKET symbol=nvda side=BUY]");
  const reqBody = calls[1].body;
  assert.equal(reqBody.systemInstruction.parts[0].text, "SYSTEM");
  assert.equal(reqBody.contents[0].parts[1].inlineData.mimeType, "audio/webm");
  assert.equal(reqBody.contents[0].parts[1].inlineData.data, "ZmFrZWF1ZGlv");
  assert.equal(reqBody.generationConfig.maxOutputTokens, 4096);
  assert.equal(reqBody.generationConfig.thinkingConfig?.thinkingLevel, "LOW");
  assert.equal(reqBody.generationConfig.temperature, undefined);

  const errClient = new AiAssistantClient({
    provider: "gemini",
    apiKey: geminiSecret,
    model: "trigger-err",
    fetchImpl: mockFetch,
  });
  await assert.rejects(
    () => errClient.sendMessage({ messages: [{ role: "user", text: "hi" }] }),
    (err) => err.message.includes("[REDACTED_AI_KEY]") && !err.message.includes(geminiSecret)
  );

  const oai = new AiAssistantClient({
    provider: "openai_compat",
    apiKey: "sk-test-oai-1234",
    model: "gpt-4o-mini",
    fetchImpl: mockFetch,
  });
  const oaiReply = await oai.sendMessage({ messages: [{ role: "user", text: "hi" }], systemPrompt: "SYS" });
  assert.equal(oaiReply.text, "OpenAI-compat ok.");
  assert.equal(calls[calls.length - 1].headers.Authorization, "Bearer sk-test-oai-1234");
});

test("Gemini normalization, thinking/MAX_TOKENS retries, 429 fallback, and testConnection ping work", async () => {
  assert.ok(Array.isArray(GEMINI_FALLBACK_MODELS));
  assert.equal(GEMINI_FALLBACK_MODELS[0], "gemini-3.5-flash-lite");

  const normalized = normalizeGeminiContents([
    { role: "assistant", text: "Stale leading greeting" },
    { role: "user", text: "First user turn" },
    { role: "error", text: "Previous transient error" },
    { role: "user", text: "Retry after error" },
    { role: "assistant", text: "Model reply" },
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].role, "user");
  assert.equal(normalized[0].parts.length, 2);
  assert.equal(normalized[1].role, "model");

  // 1) Lite model omits thinkingConfig and testConnection runs both /models and :generateContent
  const pingCalls = [];
  const liteClient = new AiAssistantClient({
    provider: "gemini",
    apiKey: "AIzaTestLite999",
    model: "gemini-3.5-flash-lite",
    fetchImpl: async (url, opts) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      pingCalls.push({ url, method: opts.method, body });
      if (url.includes("/models?") || url.endsWith("/models")) {
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({
              models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }],
            }),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "OK" }] } }] }),
      };
    },
  });
  const pingResult = await liteClient.testConnection();
  assert.equal(pingResult.ok, true);
  assert.equal(pingResult.resolvedModel, "gemini-3.5-flash-lite");
  assert.ok(pingCalls.some((c) => c.url.includes("/models")));
  const genPing = pingCalls.find((c) => c.url.includes(":generateContent"));
  assert.ok(genPing);
  assert.equal(genPing.body.generationConfig.thinkingConfig, undefined);

  // 2) HTTP 400 rejecting thinkingConfig retries cleanly without thinkingConfig
  let thinkAttempts = 0;
  const retry400Client = new AiAssistantClient({
    provider: "gemini",
    apiKey: "AIzaTest400",
    model: "gemini-3.8-flash",
    fetchImpl: async (_url, opts) => {
      thinkAttempts += 1;
      const body = JSON.parse(opts.body);
      if (thinkAttempts === 1) {
        assert.equal(body.generationConfig.thinkingConfig?.thinkingLevel, "LOW");
        return {
          status: 400,
          ok: false,
          text: async () => JSON.stringify({ error: { message: 'Unknown name "thinkingConfig": Cannot find field.' } }),
        };
      }
      assert.equal(body.generationConfig.thinkingConfig, undefined);
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Recovered after 400" }] } }] }),
      };
    },
  });
  const r400 = await retry400Client.sendMessage({ messages: [{ role: "user", text: "status" }] });
  assert.equal(r400.text, "Recovered after 400");
  assert.equal(thinkAttempts, 2);

  // 3) MAX_TOKENS with empty parts retries once and succeeds
  let maxTokAttempts = 0;
  const retryMaxTokClient = new AiAssistantClient({
    provider: "gemini",
    apiKey: "AIzaTestMaxTok",
    model: "gemini-3.8-flash",
    fetchImpl: async () => {
      maxTokAttempts += 1;
      if (maxTokAttempts === 1) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({
            candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ thought: true, text: "thinking..." }] } }],
            usageMetadata: { thoughtsTokenCount: 700 },
          }),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Recovered after MAX_TOKENS" }] } }] }),
      };
    },
  });
  const rMaxTok = await retryMaxTokClient.sendMessage({ messages: [{ role: "user", text: "brief" }], disableFallback: true });
  assert.equal(rMaxTok.text, "Recovered after MAX_TOKENS");
  assert.equal(maxTokAttempts, 2);

  // 4) Rate limit 429 automatically falls back to working Gemini model and reports fallbackFrom
  const triedModels = [];
  const fallbackClient = new AiAssistantClient({
    provider: "gemini",
    apiKey: "AIzaTestFallback",
    model: "gemini-3.8-flash",
    fetchImpl: async (url) => {
      const m = url.match(/models\/([^:]+):generateContent/);
      if (m) triedModels.push(m[1]);
      if (url.includes("gemini-3.8-flash:generateContent")) {
        return {
          status: 429,
          ok: false,
          text: async () => JSON.stringify({ error: { message: "Quota exceeded for gemini-3.8-flash" } }),
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Fallback answer ok" }] } }] }),
      };
    },
  });
  const fbReply = await fallbackClient.sendMessage({ messages: [{ role: "user", text: "hello" }] });
  assert.equal(fbReply.text, "Fallback answer ok");
  assert.equal(fbReply.model, "gemini-3.5-flash-lite");
  assert.equal(fbReply.fallbackFrom, "gemini-3.8-flash");
  assert.deepEqual(triedModels, ["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
});

test("AI telemetry summary, speech helpers, ticket parser, and thread renderer work safely", () => {
  const summary = buildHudContextSummary({
    mode: "live",
    activeAccount: "kai",
    account: { equity: "1025000", last_equity: "1000000", buying_power: "2400000", cash: "450000" },
    attributedPositions: [{ symbol: "NVDA", side: "long", qty: 100, avgEntryPrice: 130, currentPrice: 140, unrealizedPl: 1000, unrealizedPlpc: 0.077, stopPrice: 125, tpPrice: 165, bots: ["donchian"] }],
    orders: [],
    riskConfig: { label: "FULL FORCE", leverage: 3, slotPct: 35, pausedBots: { mean_reversion: true } },
    portfolioHeat: { heatPct: 2.1, totalRiskUsd: 21500, whatIfAllStopsHitUsd: 15000, whatIfAllStopsHitPct: 1.46, stoppedCount: 1, unstoppedCount: 0 },
    publicData: {
      briefing: { date: "2026-12-18", vix: { close: 18.4 }, regime: "RISK ON", news: [{ title: "Fed steady" }] },
      evidence: {
        calibration: { platt_brier: 0.248, meta_brier: 0.264 },
        research_lab: {
          gmm_regime: { current_regime: "Crisis", current_risk_scale: 0.35 },
          overfitting_pbo: { donchian: { pbo_pct: 78.6 }, mean_reversion: { pbo_pct: 50.0 } },
          side_by_side: [{ domain: "Portfolio Allocation", research_name: "HRP", research_sharpe: 1.32, baseline_sharpe: 0.12, verdict: "READY TO PROMOTE" }],
        },
      },
    },
  });
  assert.ok(summary.includes("LIVE · KAI"));
  assert.ok(summary.includes("NVDA"));
  assert.ok(summary.includes("READY TO PROMOTE"));
  assert.equal(summary.includes("PKTEST"), false);

  const sysPrompt = buildSystemInstruction(summary, { voiceMode: true, language: "tr-TR" });
  assert.ok(sysPrompt.includes("VOICE OUTPUT MODE"));
  assert.ok(sysPrompt.includes("Turkish"));

  assert.equal(detectSpeechLang("Bugün hesap ve risk özeti nedir?", "auto"), "tr-TR");
  assert.equal(detectSpeechLang("Give me a quick risk briefing.", "auto"), "en-US");
  assert.equal(prepareTextForSpeech("**Alert:** Buy [NVDA](https://x) now [TICKET symbol=NVDA side=buy]"), "Alert: Buy NVDA now");
  assert.deepEqual(extractSuggestedTicketAction("Prep order [TICKET symbol=btc/usd side=SHORT]"), { symbol: "BTC/USD", side: "short" });

  const threadHtml = renderAiMessagesHtml([
    { role: "user", text: "<script>alert(1)</script>", tsLabel: "10:00" },
    { role: "assistant", text: 'Use <img src=x onerror=alert(1)> cautiously [TICKET symbol=SPY side=buy]', model: "gemini-3.5-flash-lite", fallbackFrom: "gemini-3.8-flash", tsLabel: "10:01" },
    { role: "error", text: "Quota <img src=x> exceeded", model: "gemini-3.8-flash", tsLabel: "10:02" },
  ]);
  assert.equal(threadHtml.includes("<script>"), false);
  assert.equal(threadHtml.includes("<img src=x"), false);
  assert.ok(threadHtml.includes("&lt;script&gt;"));
  assert.ok(threadHtml.includes("&lt;img src=x&gt;"));
  assert.ok(threadHtml.includes('data-action="ai-load-ticket"'));
  assert.ok(threadHtml.includes('data-symbol="SPY"'));
  assert.ok(threadHtml.includes('data-side="buy"'));
  assert.ok(threadHtml.includes("ai-msg-error"));
  assert.ok(threadHtml.includes('data-action="ai-open-link"'));
  assert.ok(threadHtml.includes("gemini-3.5-flash-lite (fallback)"));
  assert.equal(threadHtml.includes("[TICKET symbol=SPY"), false);

  const localSnap = {
    mode: "live",
    activeAccount: "kai",
    account: { equity: "1025000", last_equity: "1000000", buying_power: "2400000", cash: "450000" },
    attributedPositions: [{ symbol: "NVDA", side: "long", qty: 100, avgEntryPrice: 130, currentPrice: 140, unrealizedPl: 1000, unrealizedPlpc: 0.077, stopPrice: 125, tpPrice: 165, bots: ["donchian"] }],
    orders: [],
    riskConfig: { label: "FULL FORCE", leverage: 3, slotPct: 35, pausedBots: { mean_reversion: true } },
    portfolioHeat: { heatPct: 2.1, totalRiskUsd: 21500, whatIfAllStopsHitUsd: 15000, whatIfAllStopsHitPct: 1.46, stoppedCount: 1, unstoppedCount: 0 },
    publicData: { briefing: { date: "2026-12-18", vix: { close: 18.4 }, regime: "RISK ON" } },
  };
  const enLocal = buildLocalQuantReply("Give me a quick portfolio and risk summary", localSnap);
  assert.ok(enLocal.length > 20);
  assert.ok(enLocal.includes("NVDA") || enLocal.includes("1,025,000") || enLocal.includes("$"));

  const trLocal = buildLocalQuantReply("Bugün hesap ve risk özeti nedir?", localSnap, { language: "tr-TR" });
  assert.ok(trLocal.length > 20);
  assert.ok(trLocal.toLowerCase().includes("risk") || trLocal.includes("KAI") || trLocal.includes("15,000"));
});





test("Command sidebar nav targets and option proxies resolve to real HUD elements", async () => {
  const { SIDEBAR_NAV, SIDEBAR_ACTIONS, renderSidebarHtml } = await import("../docs/js/sidebar.js");
  const indexHtml = readFileSync(resolve(ROOT, "docs/index.html"), "utf8");
  assert.ok(indexHtml.includes('src="./js/sidebar.js?v=20261226a"'));
  assert.ok(SIDEBAR_NAV.length >= 10);
  for (const n of SIDEBAR_NAV) {
    if (n.target.startsWith("#")) {
      assert.ok(indexHtml.includes(`id="${n.target.slice(1)}"`), `Missing sidebar target ${n.target}`);
    } else {
      assert.ok(indexHtml.includes(n.target.replace(/^\./, "")), `Missing sidebar class target ${n.target}`);
    }
  }
  for (const a of SIDEBAR_ACTIONS) {
    assert.ok(indexHtml.includes(`id="${a.proxy}"`), `Missing proxied button ${a.proxy}`);
  }
  const html = renderSidebarHtml();
  assert.ok(html.includes('data-sb-nav="overview"'));
  assert.ok(html.includes('id="btn-sidebar-collapse"'));
  assert.ok(html.includes("releases/tag/android-latest"));
  assert.equal(/<script/i.test(html), false);
});

test("COUNCIL 3rd account slot, order attribution, heartbeat, and renderAgentCouncilHtml work safely", async () => {
  const {
    normalizeAccountSlot,
    loadActiveAccountSlot,
    saveActiveAccountSlot,
    saveCredentials,
    loadCredentials,
    clearCredentials,
    parseBotFromClientOrderId,
  } = await import("../docs/js/state.js");
  const { summarizeBotHeartbeats } = await import("../docs/js/github_api.js");

  const mkStore = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  };
  const store = mkStore();
  assert.equal(normalizeAccountSlot("council"), "council");
  assert.equal(normalizeAccountSlot("KAI"), "kai");
  assert.equal(normalizeAccountSlot("unknown"), "main");

  saveActiveAccountSlot(store, "council");
  assert.equal(loadActiveAccountSlot(store), "council");
  saveCredentials(store, "PK_COUNCIL_123", "SEC_COUNCIL_456", "council");
  assert.equal(loadCredentials(store, "council").keyId, "PK_COUNCIL_123");
  assert.equal(loadCredentials(store, "main").keyId, "");
  assert.equal(loadCredentials(store, "kai").keyId, "");
  clearCredentials(store, "council");
  assert.equal(loadCredentials(store, "council").keyId, "");

  assert.equal(parseBotFromClientOrderId("council_buy_BTCUSD_20261219160000_ab12"), "council");

  const hbs = summarizeBotHeartbeats([
    { path: ".github/workflows/agent_council.yml", status: "completed", conclusion: "success", run_number: 7, updated_at: "2026-12-19T16:05:00Z" },
  ]);
  const cHb = hbs.find((h) => h.key === "agent_council");
  assert.ok(cHb);
  assert.equal(cHb.ok, true);
  assert.equal(cHb.runNumber, 7);

  const awaitingHtml = renderAgentCouncilHtml({
    status: "awaiting_keys",
    provider: "gemini",
    models: { agents: "gemini-4-neon", judge: "gemini-4-carbon" },
    missing_secrets: ["ALPACA_API_KEY_COUNCIL", "GEMINI_API_KEY"],
    roster: [{ id: "chief_judge", name: "Chief Risk Judge", role: "judge", model: "gemini-4-carbon" }],
    summary: { proposals_count: 0, approved_count: 0, regime: "WAITING", portfolio_stance: "AWAITING_KEYS" },
  });
  assert.ok(awaitingHtml.includes("ALPACA_API_KEY_COUNCIL"));
  assert.ok(awaitingHtml.includes("gemini-4-carbon"));

  const xssHtml = renderAgentCouncilHtml({
    status: "ok",
    provider: "gemini",
    models: { agents: "gemini-4-neon", judge: "gemini-4-carbon" },
    missing_secrets: [],
    summary: { proposals_count: 1, approved_count: 1, regime: "RISK_ON", portfolio_stance: "SELECTIVE" },
    research_brief: { status: "ok", regime: "RISK_ON", summary: "<script>alert(1)</script>", top_opportunities: ["BTC/USD"], key_risks: [] },
    agent_reports: [{ id: "trend_hunter", name: "Trend", model: "gemini-4-neon", stance: "BULLISH", note: "<img src=x onerror=alert(1)>", proposals: [{ symbol: "BTC/USD", side: "buy", confidence_pct: 75, stop_atr_mult: 2.0, thesis: "Breakout" }] }],
    judge_verdict: { portfolio_stance: "SELECTIVE", verdict_summary: "Approved <b>BTC</b>" },
    execution_results: [{ symbol: "BTC/USD", side: "buy", verdict: "APPROVE", execution_status: "SUBMITTED", planned_notional_pct: 12.5, note: "Clean edge" }],
  });
  assert.equal(xssHtml.includes("<script>"), false);
  assert.equal(xssHtml.includes("<img src=x"), false);
  assert.ok(xssHtml.includes("&lt;script&gt;"));
  assert.ok(xssHtml.includes("council-verdict-approve"));
});

test("Investor Demo snapshots span MAIN, KAI ($1M + short), and COUNCIL with closed journal trades", () => {
  const mainSnap = getDemoSnapshot("1M", "main");
  const kaiSnap = getDemoSnapshot("1M", "kai");
  const councilSnap = getDemoSnapshot("1M", "council");

  assert.equal(mainSnap.account.account_number, "DEMO-MAIN-100K");
  assert.equal(kaiSnap.account.account_number, "DEMO-KAI-1M");
  assert.equal(councilSnap.account.account_number, "DEMO-COUNCIL-7STEP");

  assert.ok(Number(mainSnap.account.equity) > 100000 && Number(mainSnap.account.equity) < 200000);
  assert.ok(Number(kaiSnap.account.equity) > 1000000);
  assert.ok(Number(councilSnap.account.equity) > 1000000);

  for (const period of ["1D", "1W", "1M", "3M"]) {
    for (const [slot, expectedEq] of [
      ["main", 112846.4],
      ["kai", 1148920.5],
      ["council", 1064258.0],
    ]) {
      const s = getDemoSnapshot(period, slot);
      assert.equal(s.history.equity[s.history.equity.length - 1], expectedEq, `${slot} ${period} endEq`);
    }
  }

  // MAIN shared SPY attribution + multi-bot coverage
  const mainAttr = attributePositions(mainSnap.positions, mainSnap.orders);
  const mainSpy = mainAttr.find((p) => p.symbol === "SPY");
  assert.equal(mainSpy?.isShared, true);
  assert.ok(mainAttr.some((p) => p.bots.includes("turbo_margin")));
  assert.ok(mainAttr.some((p) => p.bots.includes("crypto_turnover")));
  assert.ok(mainAttr.some((p) => p.bots.includes("manual")));

  // KAI active short TSLA + shared SPY + 7 positions
  const kaiAttr = attributePositions(kaiSnap.positions, kaiSnap.orders);
  assert.equal(kaiAttr.length, 7);
  const kaiTsla = kaiAttr.find((p) => p.symbol === "TSLA");
  assert.equal(kaiTsla?.side, "short");
  assert.ok(kaiTsla?.stopPrice > Number(kaiTsla?.currentPrice));

  // COUNCIL 100% council_ attribution
  const councilAttr = attributePositions(councilSnap.positions, councilSnap.orders);
  assert.equal(councilAttr.length, 4);
  assert.ok(councilAttr.every((p) => p.bots.includes("council")));

  // Non-empty Trade Journal round-trips on all 3 accounts
  assert.ok(pairClosedTradesForJournal(mainSnap.orders).length >= 3);
  assert.ok(pairClosedTradesForJournal(kaiSnap.orders).length >= 3);
  assert.ok(pairClosedTradesForJournal(councilSnap.orders).length >= 3);
});

test("renderBotOrchestrationHtml falls back to manifest.json when live heartbeats are empty", () => {
  const html = renderBotOrchestrationHtml({
    heartbeats: [],
    manifest: {
      bots: [
        { id: "turbo_margin", status: "ok", last_run_at: "2026-12-18T21:58:14Z" },
        { id: "crypto_turnover", status: "ok", last_run_at: "2026-12-19T06:22:13Z" },
        { id: "council", status: "dry_run", updated_at: "2026-12-19T10:14:34Z" },
      ],
    },
    pausedBots: {},
    hasPat: false,
    controlUnlocked: false,
  });
  assert.ok(html.includes("OK · SYNC"));
  assert.ok(html.includes("DRY RUN"));
  assert.equal(html.includes("No runs fetched"), true); // unconfigured bots (donchian/meanrev) still show WAIT
});

test("Jarvis AI Copilot reads live briefing.vix.value/regime, ranked_entries, and 7-Agent Council telemetry", () => {
  const livePub = {
    briefing: {
      updated_at: "2026-12-18T19:13:30Z",
      vix: { value: 20.38, regime: "STRESS" },
      headlines: [{ title: "Tech rallies on cooling inflation" }],
    },
    quant_telemetry: {
      ranked_entries: [
        { symbol: "NVDL", bot: "turbo_margin", side: "LONG", p_kalman: 0.69, score_bps_per_hr: 60.8 },
      ],
    },
    council: {
      status: "dry_run",
      summary: { proposals_count: 6, approved_count: 1, regime: "NEUTRAL", portfolio_stance: "SELECTIVE" },
      judge_verdict: { portfolio_stance: "SELECTIVE", verdict_summary: "Approved BTC/USD mean reversion." },
      execution_results: [
        { symbol: "BTC/USD", side: "buy", verdict: "APPROVE" },
        { symbol: "ETH/USD", side: "buy", verdict: "REJECT" },
      ],
    },
  };
  const snap = {
    mode: "demo",
    activeAccount: "council",
    account: { equity: "106425.80", last_equity: "104890.00", buying_power: "212851.60", cash: "46980.40" },
    attributedPositions: [],
    orders: [],
    portfolioHeat: { heatPct: 2.3, totalRiskUsd: 2450, whatIfAllStopsHitUsd: 2450, whatIfAllStopsHitPct: 2.3, stoppedCount: 4, unstoppedCount: 0 },
    publicData: livePub,
  };

  const ctx = buildHudContextSummary(snap);
  assert.ok(ctx.includes("VIX=20.38 (STRESS)"));
  assert.ok(ctx.includes("Tech rallies on cooling inflation"));
  assert.ok(ctx.includes("NVDL"));
  assert.ok(ctx.includes("7-AGENT AI COUNCIL"));
  assert.ok(ctx.includes("BUY BTC/USD"));

  const sigReply = buildLocalQuantReply("What are the top signals?", snap);
  assert.ok(sigReply.includes("NVDL"));

  const councilEn = buildLocalQuantReply("Give me the 7-agent council verdict", snap);
  assert.ok(councilEn.includes("NEUTRAL"));
  assert.ok(councilEn.includes("BUY BTC/USD"));

  const councilTr = buildLocalQuantReply("7 ajanlı konsey kararı nedir?", snap, { language: "tr-TR" });
  assert.ok(councilTr.includes("Konsey"));
  assert.ok(councilTr.includes("BTC/USD"));

  const briefReply = buildLocalQuantReply("Quick summary", snap);
  assert.ok(briefReply.includes("20.4"));
  assert.ok(briefReply.includes("STRESS"));
});

test("Hold Crypto Trades buttons and HOLD_CRYPTO_TRADES variable sync contract", () => {
  const indexHtml = readFileSync(resolve(ROOT, "docs/index.html"), "utf8");
  const appJs = readFileSync(resolve(ROOT, "docs/js/app.js"), "utf8");
  assert.ok(indexHtml.includes('id="btn-hold-crypto"'), "docs/index.html must include #btn-hold-crypto");
  assert.ok(indexHtml.includes('id="btn-card-hold-crypto"'), "docs/index.html must include #btn-card-hold-crypto");
  assert.ok(appJs.includes("HOLD_CRYPTO_TRADES"), "docs/js/app.js must sync HOLD_CRYPTO_TRADES");
  assert.ok(appJs.includes("toggleHoldCryptoTrades"), "docs/js/app.js must define toggleHoldCryptoTrades");
  assert.ok(appJs.includes("CRYPTO HELD (NO TRADES)"), "docs/js/app.js must display hold pill on Crypto card");
});


