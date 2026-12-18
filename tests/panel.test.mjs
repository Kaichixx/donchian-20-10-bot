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
