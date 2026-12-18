/**
 * Main Mission Control Panel controller.
 * Manages live/demo mode, non-overlapping polling loop, dual TR/NY clock,
 * public JSON snapshot loading, and safety-locked Control Mode workflows.
 */

import { AlpacaBrowserClient, getDemoSnapshot } from "./alpaca.js?v=20261217h";
import { computeChartMetrics, renderEquityCurveSvg } from "./chart.js";
import {
  attributePositions,
  clearCredentials,
  createControlGuard,
  escapeHtml,
  filterOrdersByBot,
  formatCurrency,
  formatDualClock,
  formatSignedCurrency,
  formatSignedPercent,
  formatTimestampTR,
  loadActiveAccountSlot,
  loadCredentials,
  safeFloat,
  saveActiveAccountSlot,
  saveCredentials,
  STORAGE_KEYS,
} from "./state.js";
import {
  renderBriefingParts,
  renderDonchianRowsHtml,
  renderMeanRevRowsHtml,
  renderOrdersHtml,
  renderPositionsHtml,
} from "./ui.js";
import {
  renderActivityMatrixHtml,
  renderCryptoRadarRowsHtml,
  renderDecisionTraceHtml,
  renderEnsembleGaugeHtml,
  renderInventoryBarHtml,
  renderKalmanChartSvg,
  renderTickerTapeHtml,
  renderTurnoverRankerHtml,
} from "./quant_ui.js";

const controlGuard = createControlGuard();

const RISK_STORAGE_KEY = "qd_risk_pressure_config";

const RISK_PRESETS = {
  safe: { label: "SAFE", leverage: 1.0, slotPct: 20, kalmanTrigger: 58, atrStop: 2.5 },
  balanced: { label: "BALANCED", leverage: 1.5, slotPct: 25, kalmanTrigger: 56, atrStop: 2.0 },
  aggressive: { label: "AGGRESSIVE", leverage: 2.0, slotPct: 30, kalmanTrigger: 54, atrStop: 1.5 },
  full_force: { label: "FULL FORCE", leverage: 3.0, slotPct: 35, kalmanTrigger: 52, atrStop: 1.0 },
  overdrive: { label: "BLOOD OVERDRIVE", leverage: 4.0, slotPct: 45, kalmanTrigger: 50, atrStop: 0.8 },
};

const state = {
  mode: "demo", // 'live' | 'demo'
  activeAccount: "main", // 'main' | 'kai'
  client: null,
  refreshMs: 10000,
  chartPeriod: "1M",
  orderFilter: "all",
  quantFilter: "all",
  donchianSearch: "",
  donchianSort: "signal",
  inFlight: false,
  pollTimer: null,
  clockTimer: null,
  confirmCallback: null,
  account: null,
  clock: null,
  positions: [],
  orders: [],
  history: null,
  riskConfig: { ...RISK_PRESETS.full_force, preset: "full_force" },
  publicData: {
    manifest: null,
    donchian: null,
    mean_reversion: null,
    crypto_turnover: null,
    briefing: null,
    quant_telemetry: null,
  },
};

const el = (id) => document.getElementById(id);

function showBanner(message, variant = "info") {
  const banner = el("status-banner");
  const text = el("status-banner-text");
  if (!banner || !text) return;
  banner.classList.remove("hidden", "is-info", "is-error", "is-success");
  banner.classList.add(`is-${variant}`);
  text.textContent = message;
}

function hideBanner() {
  const banner = el("status-banner");
  if (banner) banner.classList.add("hidden");
}

function updateDualClock() {
  const clocks = formatDualClock(new Date());
  const trEl = el("clock-tr");
  const nyEl = el("clock-ny");
  if (trEl) trEl.textContent = clocks.tr;
  if (nyEl) nyEl.textContent = clocks.ny;
}

function updateModeAndControlUi() {
  const modeBadge = el("mode-badge");
  const slotLabel = state.activeAccount === "kai" ? "KAI" : "MAIN";
  if (modeBadge) {
    if (state.mode === "live") {
      modeBadge.textContent = `LIVE · ${slotLabel}`;
      modeBadge.className = "badge badge-live";
    } else {
      modeBadge.textContent = `DEMO · ${slotLabel}`;
      modeBadge.className = "badge badge-demo";
    }
  }
  const mainHas = Boolean(loadCredentials(globalThis.localStorage, "main").keyId);
  const kaiHas = Boolean(loadCredentials(globalThis.localStorage, "kai").keyId);
  el("account-switcher")
    ?.querySelectorAll("button[data-account]")
    .forEach((b) => {
      const slot = b.getAttribute("data-account");
      const isActive = slot === state.activeAccount;
      b.classList.toggle("active", isActive);
      const hasKey = slot === "kai" ? kaiHas : mainHas;
      b.textContent = `${slot.toUpperCase()} ${hasKey ? "●" : "○"}`;
    });

  const unlocked = controlGuard.isUnlocked();
  const toggleBtn = el("btn-control-toggle");
  const flattenBtn = el("btn-flatten-all");

  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", String(unlocked));
    toggleBtn.textContent = unlocked ? "🔓 Control Unlocked" : "🔒 Read-Only";
    toggleBtn.classList.toggle("btn-control-unlocked", unlocked);
  }
  if (flattenBtn) {
    flattenBtn.classList.toggle("hidden", !unlocked);
  }
}

function renderPortfolioSection() {
  const acc = state.account;
  const clk = state.clock;

  const marketBadge = el("market-status-badge");
  if (marketBadge) {
    if (clk?.is_open === true) {
      marketBadge.textContent = "MARKET OPEN";
      marketBadge.className = "badge badge-open";
    } else if (clk?.is_open === false) {
      marketBadge.textContent = "MARKET CLOSED";
      marketBadge.className = "badge badge-closed";
    } else {
      marketBadge.textContent = "MARKET —";
      marketBadge.className = "badge badge-closed";
    }
  }

  const equity = safeFloat(acc?.equity, Number.NaN);
  const lastEquity = safeFloat(acc?.last_equity, Number.NaN);
  const dayPnl = Number.isFinite(equity) && Number.isFinite(lastEquity) ? equity - lastEquity : Number.NaN;
  const dayPnlPct = Number.isFinite(dayPnl) && lastEquity > 0 ? (dayPnl / lastEquity) * 100 : Number.NaN;

  const kpiEquity = el("kpi-equity");
  const kpiAccountMeta = el("kpi-account-meta");
  const kpiDayPnl = el("kpi-day-pnl");
  const kpiDayPnlPct = el("kpi-day-pnl-pct");
  const kpiBp = el("kpi-buying-power");
  const kpiCash = el("kpi-cash");
  const kpiPos = el("kpi-positions");
  const kpiPosSub = el("kpi-positions-sub");

  if (kpiEquity) kpiEquity.textContent = formatCurrency(equity);
  if (kpiAccountMeta) {
    kpiAccountMeta.textContent =
      state.mode === "live"
        ? `Paper · ${acc?.account_number || "Connected"}`
        : "Simulated Paper Account";
  }
  if (kpiDayPnl) {
    kpiDayPnl.textContent = formatSignedCurrency(dayPnl);
    kpiDayPnl.className = `kpi-value num ${Number.isFinite(dayPnl) && dayPnl >= 0 ? "pos" : "neg"}`;
  }
  if (kpiDayPnlPct) {
    kpiDayPnlPct.textContent = formatSignedPercent(dayPnlPct);
    kpiDayPnlPct.className = `kpi-sub num ${Number.isFinite(dayPnlPct) && dayPnlPct >= 0 ? "pos" : "neg"}`;
  }
  if (kpiBp) kpiBp.textContent = formatCurrency(acc?.buying_power);
  if (kpiCash) kpiCash.textContent = formatCurrency(acc?.cash);

  const attributed = attributePositions(state.positions, state.orders);
  const sharedCount = attributed.filter((p) => p.isShared).length;
  if (kpiPos) kpiPos.textContent = String(attributed.length);
  if (kpiPosSub) {
    kpiPosSub.textContent =
      sharedCount > 0 ? `${sharedCount} shared across bots` : "Multi-Bot Ledger";
  }

  const posCountEl = el("positions-count");
  if (posCountEl) posCountEl.textContent = String(attributed.length);

  const invContainer = el("inventory-bar-container");
  if (invContainer) {
    invContainer.innerHTML = renderInventoryBarHtml(acc, state.positions);
  }

  const posContainer = el("positions-container");
  if (posContainer) {
    posContainer.innerHTML = renderPositionsHtml(attributed, controlGuard.isUnlocked());
  }

  const filteredOrders = filterOrdersByBot(state.orders, state.orderFilter);
  const ordersCountEl = el("orders-count");
  if (ordersCountEl) ordersCountEl.textContent = String(filteredOrders.length);

  const ordersContainer = el("orders-container");
  if (ordersContainer) {
    ordersContainer.innerHTML = renderOrdersHtml(filteredOrders, controlGuard.isUnlocked());
  }

  renderEquityChartSection();
  if (typeof renderRiskPressurePanel === "function") {
    renderRiskPressurePanel();
  }
}

function renderEquityChartSection() {
  const statsEl = el("chart-stats");
  const containerEl = el("equity-chart-container");
  const metrics = computeChartMetrics(state.history);

  if (statsEl) {
    const retClass = metrics.returnUsd >= 0 ? "pos" : "neg";
    statsEl.innerHTML = `
      <span class="chart-stat">
        <span class="muted">Period Return:</span>
        <strong class="mono ${retClass}">${escapeHtml(formatSignedCurrency(metrics.returnUsd))} (${escapeHtml(formatSignedPercent(metrics.returnPct))})</strong>
      </span>
      <span class="chart-stat">
        <span class="muted">Max Drawdown:</span>
        <strong class="mono neg">${escapeHtml(metrics.maxDrawdownPct.toFixed(2))}%</strong>
      </span>
      <span class="chart-stat">
        <span class="muted">Points:</span>
        <strong class="mono">${escapeHtml(String(metrics.points.length))}</strong>
      </span>
    `;
  }

  if (containerEl) {
    containerEl.innerHTML = renderEquityCurveSvg(state.history, { width: 680, height: 210 });
  }
}

function renderDonchianCard() {
  const data = state.publicData.donchian;
  const summaryEl = el("donchian-summary");
  const updatedEl = el("donchian-updated");
  const tbodyEl = el("donchian-table-body");

  if (!data) {
    if (tbodyEl) {
      tbodyEl.innerHTML = `<tr><td colspan="8" class="empty-state">Donchian snapshot unavailable.</td></tr>`;
    }
    return;
  }

  const sum = data.summary || {};
  if (updatedEl) updatedEl.textContent = formatTimestampTR(data.updated_at);
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span class="summary-pill">Tickers: <strong class="mono">${escapeHtml(String(sum.total_tickers ?? 0))}</strong></span>
      <span class="summary-pill">Bull &gt;200: <strong class="mono pos">${escapeHtml(String(sum.bull_regime_count ?? 0))}</strong></span>
      <span class="summary-pill">Buy: <strong class="mono pos">${escapeHtml(String(sum.buy_signals ?? 0))}</strong></span>
      <span class="summary-pill">Exit: <strong class="mono neg">${escapeHtml(String(sum.exit_signals ?? 0))}</strong></span>
    `;
  }
  if (tbodyEl) {
    tbodyEl.innerHTML = renderDonchianRowsHtml(data.signals, {
      search: state.donchianSearch,
      sort: state.donchianSort,
    });
  }
}

function renderMeanRevCard() {
  const data = state.publicData.mean_reversion;
  const summaryEl = el("meanrev-summary");
  const updatedEl = el("meanrev-updated");
  const tbodyEl = el("meanrev-table-body");

  if (!data) {
    if (tbodyEl) {
      tbodyEl.innerHTML = `<tr><td colspan="8" class="empty-state">Mean-Reversion snapshot unavailable.</td></tr>`;
    }
    return;
  }

  const sum = data.summary || {};
  if (updatedEl) updatedEl.textContent = formatTimestampTR(data.updated_at);
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span class="summary-pill">Tickers: <strong class="mono">${escapeHtml(String(sum.total_tickers ?? 0))}</strong></span>
      <span class="summary-pill">Bull &gt;200: <strong class="mono pos">${escapeHtml(String(sum.bull_regime_count ?? 0))}</strong></span>
      <span class="summary-pill">Buy: <strong class="mono pos">${escapeHtml(String(sum.buy_signals ?? 0))}</strong></span>
      <span class="summary-pill">Exit: <strong class="mono neg">${escapeHtml(String(sum.exit_signals ?? 0))}</strong></span>
    `;
  }
  if (tbodyEl) {
    tbodyEl.innerHTML = renderMeanRevRowsHtml(data.signals);
  }
}

function renderBriefingCard() {
  const data = state.publicData.briefing;
  const updatedEl = el("briefing-updated");
  if (updatedEl) updatedEl.textContent = formatTimestampTR(data?.updated_at);

  const parts = renderBriefingParts(data || {});
  const vixEl = el("briefing-vix");
  const idxEl = el("briefing-indices");
  const brdEl = el("briefing-breadth");
  const newsEl = el("briefing-headlines");

  if (vixEl) vixEl.innerHTML = parts.vixHtml;
  if (idxEl) idxEl.innerHTML = parts.indicesHtml;
  if (brdEl) brdEl.innerHTML = parts.breadthHtml;
  if (newsEl) newsEl.innerHTML = parts.headlinesHtml;
}

function renderCryptoCard() {
  const data = state.publicData.crypto_turnover;
  const summaryEl = el("crypto-summary");
  const updatedEl = el("crypto-updated");
  const tbodyEl = el("crypto-table-body");

  if (!data) {
    if (tbodyEl) {
      tbodyEl.innerHTML = `<tr><td colspan="7" class="empty-state">Crypto Turnover snapshot will populate on next run.</td></tr>`;
    }
    return;
  }

  const sum = data.summary || {};
  if (updatedEl) updatedEl.textContent = formatTimestampTR(data.updated_at);
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span class="summary-pill">Pairs: <strong class="mono">${escapeHtml(String(sum.total_tickers ?? 0))}</strong></span>
      <span class="summary-pill">Bull &gt;50EMA: <strong class="mono pos">${escapeHtml(String(sum.bull_regime_count ?? 0))}</strong></span>
      <span class="summary-pill">BUY: <strong class="mono pos">${escapeHtml(String(sum.buy_signals ?? 0))}</strong></span>
      <span class="summary-pill">Skipped Neg: <strong class="mono neg">${escapeHtml(String(sum.skipped_negative_edge ?? 0))}</strong></span>
    `;
  }
  if (tbodyEl) {
    tbodyEl.innerHTML = renderCryptoRadarRowsHtml(data.tickers);
  }
}

function renderQuantTelemetryPanels() {
  const tel = state.publicData.quant_telemetry;
  const filter = state.quantFilter || "all";
  const preferredBot = filter === "all" ? "crypto_turnover" : filter;

  const updatedEl = el("quant-updated");
  if (updatedEl) updatedEl.textContent = formatTimestampTR(tel?.updated_at);

  const edgeBadge = el("turnover-edge-badge");
  if (edgeBadge) {
    const pos = tel?.summary?.positive_edge_count ?? 0;
    const skip = tel?.summary?.skipped_negative_edge ?? 0;
    edgeBadge.textContent = `${pos} pos / ${skip} skip`;
  }

  const rankEl = el("turnover-ranker-container");
  if (rankEl) {
    rankEl.innerHTML = renderTurnoverRankerHtml(tel, filter);
  }

  const ensEl = el("ensemble-gauge-container");
  if (ensEl) {
    ensEl.innerHTML = renderEnsembleGaugeHtml(tel, preferredBot);
  }

  const kalmanEl = el("kalman-chart-container");
  if (kalmanEl) {
    kalmanEl.innerHTML = renderKalmanChartSvg(tel, preferredBot);
  }

  const traceList = Array.isArray(tel?.decision_trace) ? tel.decision_trace : [];
  const traceCountEl = el("trace-count");
  if (traceCountEl) traceCountEl.textContent = String(traceList.length);

  const traceEl = el("decision-trace-container");
  if (traceEl) {
    traceEl.innerHTML = renderDecisionTraceHtml(tel, filter);
  }

  const matrixEl = el("activity-matrix-container");
  if (matrixEl) {
    matrixEl.innerHTML = renderActivityMatrixHtml(tel);
  }

  const tickerEl = el("hud-ticker-container");
  if (tickerEl) {
    tickerEl.innerHTML = renderTickerTapeHtml(tel, state.publicData.briefing);
  }
}

async function fetchJsonSafe(path) {
  const cacheBust = `t=${Date.now()}`;
  const sep = path.includes("?") ? "&" : "?";
  const resp = await fetch(`${path}${sep}${cacheBust}`, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} for ${path}`);
  }
  return resp.json();
}

async function loadPublicSnapshots() {
  try {
    const manifest = await fetchJsonSafe("./data/manifest.json");
    state.publicData.manifest = manifest;
    const bots = Array.isArray(manifest?.bots) ? manifest.bots : [];

    await Promise.all(
      bots.map(async (botMeta) => {
        if (!botMeta?.id || !botMeta?.data_file) return;
        const cleanPath = String(botMeta.data_file).replace(/^\/+/, "");
        try {
          const payload = await fetchJsonSafe(`./${cleanPath}`);
          state.publicData[botMeta.id] = payload;
        } catch {
          // Keep previous or empty state on individual bot fetch error
        }
      })
    );
  } catch {
    // Fallback direct fetches if manifest failed
    const fallbacks = [
      ["donchian", "./data/bots/donchian.json"],
      ["mean_reversion", "./data/bots/mean_reversion.json"],
      ["crypto_turnover", "./data/bots/crypto_turnover.json"],
      ["briefing", "./data/bots/briefing.json"],
    ];
    await Promise.all(
      fallbacks.map(async ([id, path]) => {
        try {
          state.publicData[id] = await fetchJsonSafe(path);
        } catch {
          // Ignore
        }
      })
    );
  }

  try {
    state.publicData.quant_telemetry = await fetchJsonSafe("./data/quant_telemetry.json");
  } catch {
    // Optional telemetry file may not exist before first run
  }

  renderQuantTelemetryPanels();
  renderDonchianCard();
  renderMeanRevCard();
  renderCryptoCard();
  renderBriefingCard();
}

async function refreshPortfolioData() {
  if (state.inFlight) {
    return;
  }
  state.inFlight = true;

  try {
    if (state.mode === "live" && state.client?.hasCredentials()) {
      const [account, clock, positions, orders, history] = await Promise.all([
        state.client.getAccount(),
        state.client.getClock(),
        state.client.getPositions(),
        state.client.getOrders(100),
        state.client.getPortfolioHistory(state.chartPeriod),
      ]);
      state.account = account;
      state.clock = clock;
      state.positions = positions;
      state.orders = orders;
      state.history = history;
      hideBanner();
    } else {
      const demo = getDemoSnapshot(state.chartPeriod);
      state.mode = "demo";
      state.account = demo.account;
      state.clock = demo.clock;
      state.positions = demo.positions;
      state.orders = demo.orders;
      state.history = demo.history;
    }

    const syncEl = el("last-sync");
    if (syncEl) {
      syncEl.textContent = `Sync: ${formatDualClock(new Date()).tr} TR`;
    }

    updateModeAndControlUi();
    renderPortfolioSection();
  } catch (err) {
    showBanner(err?.message || "Failed to refresh Alpaca Paper data.", "error");
  } finally {
    state.inFlight = false;
  }
}

function schedulePolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.refreshMs > 0) {
    state.pollTimer = setInterval(() => {
      refreshPortfolioData();
    }, state.refreshMs);
  }
}

/* ---------- Modals ---------- */

function openKeysModal(slotArg) {
  const modal = el("modal-keys");
  const keyInput = el("input-key-id");
  const secretInput = el("input-secret-key");
  const slotSel = el("modal-account-slot");
  const errEl = el("keys-error");
  if (!modal) return;

  const slot = typeof slotArg === "string" ? (slotArg === "kai" ? "kai" : "main") : state.activeAccount;
  state.activeAccount = slot;
  if (slotSel) slotSel.value = slot;

  const titleEl = el("modal-keys-title");
  if (titleEl) {
    titleEl.textContent = `Connect Alpaca Paper Keys (${slot.toUpperCase()})`;
  }
  const saved = loadCredentials(globalThis.localStorage, slot);
  if (keyInput) keyInput.value = saved.keyId;
  if (secretInput) secretInput.value = saved.secretKey;
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  modal.classList.remove("hidden");
  if (keyInput) keyInput.focus();
}

function closeKeysModal() {
  const modal = el("modal-keys");
  if (modal) modal.classList.add("hidden");
}

function openConfirmModal({ title, message, details, confirmLabel = "Confirm & Execute", onConfirm }) {
  const modal = el("modal-confirm");
  const titleEl = el("confirm-title");
  const msgEl = el("confirm-message");
  const detailsEl = el("confirm-details");
  const proceedBtn = el("btn-confirm-proceed");

  if (!modal) return;
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (detailsEl) detailsEl.textContent = details;
  if (proceedBtn) proceedBtn.textContent = confirmLabel;

  state.confirmCallback = onConfirm;
  modal.classList.remove("hidden");
}

function closeConfirmModal() {
  const modal = el("modal-confirm");
  if (modal) modal.classList.add("hidden");
  state.confirmCallback = null;
  controlGuard.cancelPendingAction();
}

/* ---------- Control Mode Action Execution ---------- */

function requestControlAction(action, { title, message, details }) {
  if (!controlGuard.isUnlocked()) {
    showBanner("Control Mode is locked (Read-Only). Unlock Control Mode first.", "error");
    return;
  }

  const { token } = controlGuard.requestAction(action);

  openConfirmModal({
    title,
    message,
    details,
    confirmLabel: "Confirm & Execute",
    onConfirm: async () => {
      try {
        await controlGuard.executeAction(token, async (confirmed) => {
          if (state.mode !== "live" || !state.client?.hasCredentials()) {
            // Demo mode simulation
            if (confirmed.type === "close_position") {
              state.positions = state.positions.filter((p) => p.symbol !== confirmed.symbol);
              showBanner(`[DEMO] Simulated Close Position for ${confirmed.symbol}.`, "success");
            } else if (confirmed.type === "cancel_order") {
              state.orders = state.orders.map((o) =>
                o.id === confirmed.orderId ? { ...o, status: "canceled" } : o
              );
              showBanner(`[DEMO] Simulated Cancel Order ${confirmed.orderId}.`, "success");
            } else if (confirmed.type === "flatten_all") {
              state.positions = [];
              state.orders = state.orders.map((o) =>
                o.status === "new" || o.status === "accepted" || o.status === "held"
                  ? { ...o, status: "canceled" }
                  : o
              );
              showBanner("[DEMO] Simulated Emergency Flatten All.", "success");
            }
            renderPortfolioSection();
            return;
          }

          // Live Alpaca Paper API execution
          if (confirmed.type === "close_position") {
            await state.client.closePosition(confirmed.symbol);
            showBanner(`Closed position ${confirmed.symbol} and canceled open orders.`, "success");
          } else if (confirmed.type === "cancel_order") {
            await state.client.cancelOrder(confirmed.orderId);
            showBanner(`Canceled order ${confirmed.orderId}.`, "success");
          } else if (confirmed.type === "flatten_all") {
            await state.client.flattenAll();
            showBanner("Emergency Flatten All executed on Paper account.", "success");
          }
          await refreshPortfolioData();
        });
      } catch (err) {
        showBanner(err?.message || "Control action failed.", "error");
      }
    },
  });
}

/* ---------- Event Wiring ---------- */

function computeRiskPressurePct(cfg) {
  const levScore = ((cfg.leverage - 1.0) / 3.0) * 50; // 0..50
  const slotScore = ((cfg.slotPct - 10) / 40) * 20; // 0..20
  const kalmanScore = ((65 - cfg.kalmanTrigger) / 15) * 18; // 0..18
  const atrScore = ((3.0 - cfg.atrStop) / 2.2) * 12; // 0..12
  return Math.max(5, Math.min(100, Math.round(levScore + slotScore + kalmanScore + atrScore)));
}

function renderRiskPressurePanel() {
  const cfg = state.riskConfig;
  const pct = computeRiskPressurePct(cfg);
  const label =
    pct >= 90 ? "BLOOD OVERDRIVE" : pct >= 70 ? "FULL FORCE" : pct >= 48 ? "AGGRESSIVE" : pct >= 28 ? "BALANCED" : "SAFE";

  const badge = el("risk-pressure-badge");
  if (badge) badge.textContent = `PRESSURE ${pct}% · ${label}`;

  const fill = el("risk-pressure-fill");
  if (fill) fill.style.width = `${pct}%`;

  const kpiSleeve = el("kpi-sleeve");
  if (kpiSleeve) kpiSleeve.textContent = `${label} (${cfg.leverage.toFixed(1)}x)`;

  const equity = safeFloat(state.account?.equity, 100000);
  const maxDeploy = equity * cfg.leverage;
  const deployEl = el("risk-deploy-readout");
  if (deployEl) {
    deployEl.textContent = `Max Paper Deploy: ~${formatCurrency(maxDeploy, 0)} · Slot: ${cfg.slotPct}% · Trigger: p≥${cfg.kalmanTrigger}%`;
  }

  const setVal = (id, text) => {
    const node = el(id);
    if (node) node.textContent = text;
  };
  setVal("val-leverage", `${cfg.leverage.toFixed(1)}x`);
  setVal("val-slot", `${cfg.slotPct}%`);
  setVal("val-kalman", `${cfg.kalmanTrigger}%`);
  setVal("val-atr", `${cfg.atrStop.toFixed(1)}× ATR`);

  const setSlider = (id, v) => {
    const node = el(id);
    if (node) node.value = String(v);
  };
  setSlider("slider-leverage", cfg.leverage);
  setSlider("slider-slot", cfg.slotPct);
  setSlider("slider-kalman", cfg.kalmanTrigger);
  setSlider("slider-atr", cfg.atrStop);

  el("risk-presets")
    ?.querySelectorAll("button[data-preset]")
    .forEach((b) => b.classList.toggle("active", b.getAttribute("data-preset") === cfg.preset));
}

function saveRiskConfig() {
  try {
    globalThis.localStorage?.setItem(RISK_STORAGE_KEY, JSON.stringify(state.riskConfig));
  } catch {
    // Ignore
  }
}

function loadRiskConfig() {
  try {
    const raw = globalThis.localStorage?.getItem(RISK_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      state.riskConfig = {
        ...RISK_PRESETS.full_force,
        ...parsed,
        leverage: Math.max(1.0, Math.min(4.0, safeFloat(parsed.leverage, 3.0))),
        slotPct: Math.max(10, Math.min(50, safeFloat(parsed.slotPct, 35))),
        kalmanTrigger: Math.max(50, Math.min(65, safeFloat(parsed.kalmanTrigger, 52))),
        atrStop: Math.max(0.8, Math.min(3.0, safeFloat(parsed.atrStop, 1.0))),
      };
    }
  } catch {
    // Ignore
  }
}

async function switchAccountSlot(nextSlot, { openModalIfEmpty = true } = {}) {
  const cleanSlot = nextSlot === "kai" ? "kai" : "main";
  state.activeAccount = cleanSlot;
  saveActiveAccountSlot(globalThis.localStorage, cleanSlot);
  const creds = loadCredentials(globalThis.localStorage, cleanSlot);
  if (creds.keyId && creds.secretKey) {
    state.client = new AlpacaBrowserClient(creds);
    state.mode = "live";
    showBanner(`Switched to ${cleanSlot.toUpperCase()} Alpaca Paper account.`, "success");
    updateModeAndControlUi();
    state.inFlight = false;
    await refreshPortfolioData();
  } else {
    state.client = null;
    state.mode = "demo";
    updateModeAndControlUi();
    state.inFlight = false;
    await refreshPortfolioData();
    showBanner(
      `${cleanSlot.toUpperCase()} has no saved Paper keys in this browser yet — paste your ${cleanSlot.toUpperCase()} keys below to connect live.`,
      "info"
    );
    if (openModalIfEmpty) {
      openKeysModal(cleanSlot);
    }
  }
}


function bindEvents() {
  el("btn-dismiss-banner")?.addEventListener("click", hideBanner);

  el("btn-refresh")?.addEventListener("click", () => {
    refreshPortfolioData();
    loadPublicSnapshots();
  });

  el("refresh-interval")?.addEventListener("change", (ev) => {
    const ms = Number(ev.target.value) || 0;
    state.refreshMs = ms;
    try {
      globalThis.localStorage?.setItem(STORAGE_KEYS.refreshMs, String(ms));
    } catch {
      // Ignore
    }
    schedulePolling();
  });

  // 1-Click MAIN / KAI Account Switcher
  el("account-switcher")?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-account]");
    if (!btn) return;
    const nextSlot = btn.getAttribute("data-account") === "kai" ? "kai" : "main";
    await switchAccountSlot(nextSlot, { openModalIfEmpty: true });
  });

  // Modal account slot dropdown sync
  el("modal-account-slot")?.addEventListener("change", (ev) => {
    const slot = ev.target.value === "kai" ? "kai" : "main";
    state.activeAccount = slot;
    saveActiveAccountSlot(globalThis.localStorage, slot);
    const saved = loadCredentials(globalThis.localStorage, slot);
    const keyInput = el("input-key-id");
    const secretInput = el("input-secret-key");
    const titleEl = el("modal-keys-title");
    if (keyInput) keyInput.value = saved.keyId;
    if (secretInput) secretInput.value = saved.secretKey;
    if (titleEl) titleEl.textContent = `Connect Alpaca Paper Keys (${slot.toUpperCase()})`;
    updateModeAndControlUi();
  });

  // Risk & Force Pressure presets + sliders
  el("risk-presets")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-preset]");
    if (!btn) return;
    const key = btn.getAttribute("data-preset");
    if (!key || !RISK_PRESETS[key]) return;
    state.riskConfig = { ...RISK_PRESETS[key], preset: key };
    saveRiskConfig();
    renderRiskPressurePanel();
  });

  const bindRiskSlider = (id, prop, parseFn) => {
    el(id)?.addEventListener("input", (ev) => {
      state.riskConfig[prop] = parseFn(ev.target.value);
      state.riskConfig.preset = "custom";
      saveRiskConfig();
      renderRiskPressurePanel();
    });
  };
  bindRiskSlider("slider-leverage", "leverage", (v) => Number(v));
  bindRiskSlider("slider-slot", "slotPct", (v) => Number(v));
  bindRiskSlider("slider-kalman", "kalmanTrigger", (v) => Number(v));
  bindRiskSlider("slider-atr", "atrStop", (v) => Number(v));

  el("btn-copy-risk-vars")?.addEventListener("click", async () => {
    const cfg = state.riskConfig;
    const text = [
      `TURBO_MAX_LEVERAGE=${cfg.leverage.toFixed(1)}`,
      `TURBO_MAX_SLOT_PCT=${(cfg.slotPct / 100).toFixed(2)}`,
      `CRYPTO_ALLOC_PCT=${Math.min(0.6, cfg.slotPct / 100).toFixed(2)}`,
      `DONCHIAN_ALLOC_PCT=0.50`,
    ].join("\n");
    try {
      await navigator.clipboard?.writeText(text);
      showBanner("Copied GitHub Repo Variables to clipboard! Paste into Settings → Variables → Actions.", "success");
    } catch {
      showBanner(`Set these in GitHub Variables: ${text.replace(/\n/g, " | ")}`, "info");
    }
  });

  el("btn-connect-keys")?.addEventListener("click", () => openKeysModal(state.activeAccount));
  el("btn-close-keys-modal")?.addEventListener("click", closeKeysModal);

  el("btn-demo-mode")?.addEventListener("click", () => {
    state.mode = "demo";
    state.client = null;
    closeKeysModal();
    showBanner("Switched to Demo Mode (simulated multi-bot portfolio).", "info");
    refreshPortfolioData();
  });

  el("btn-clear-keys")?.addEventListener("click", () => {
    clearCredentials(globalThis.localStorage, state.activeAccount);
    state.mode = "demo";
    state.client = null;
    const keyInput = el("input-key-id");
    const secretInput = el("input-secret-key");
    if (keyInput) keyInput.value = "";
    if (secretInput) secretInput.value = "";
    closeKeysModal();
    showBanner(`Cleared saved ${state.activeAccount.toUpperCase()} Paper keys. Running in Demo Mode.`, "info");
    refreshPortfolioData();
  });

  el("form-keys")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const keyId = el("input-key-id")?.value.trim() || "";
    const secretKey = el("input-secret-key")?.value.trim() || "";
    const errEl = el("keys-error");
    const submitBtn = el("btn-validate-keys");

    if (!keyId || !secretKey) {
      if (errEl) {
        errEl.textContent = "Both API Key ID and Secret Key are required.";
        errEl.classList.remove("hidden");
      }
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Validating...";
    }
    if (errEl) errEl.classList.add("hidden");

    try {
      const candidate = new AlpacaBrowserClient({ keyId, secretKey });
      await candidate.getAccount();
      saveCredentials(globalThis.localStorage, keyId, secretKey, state.activeAccount);
      state.client = candidate;
      state.mode = "live";
      closeKeysModal();
      showBanner(`Connected directly to ${state.activeAccount.toUpperCase()} Alpaca Paper API.`, "success");
      await refreshPortfolioData();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Key validation failed.";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Validate & Connect";
      }
    }
  });

  // Safety-Locked Control Mode Toggle
  el("btn-control-toggle")?.addEventListener("click", () => {
    if (controlGuard.isUnlocked()) {
      controlGuard.lock();
      updateModeAndControlUi();
      renderPortfolioSection();
      showBanner("Control Mode locked. Dashboard is now Read-Only.", "info");
      return;
    }

    openConfirmModal({
      title: "Unlock Safety-Locked Control Mode?",
      message:
        "Unlocking Control Mode enables live write buttons (Close Position, Cancel Order, Emergency Flatten All). Every individual action will still require a separate confirmation.",
      details: `Mode: ${state.mode === "live" ? "LIVE ALPACA PAPER ACCOUNT" : "DEMO MODE (Simulated)"}\nDefault safety lock: Read-Only`,
      confirmLabel: "Unlock Control Mode",
      onConfirm: () => {
        controlGuard.unlock(true);
        updateModeAndControlUi();
        renderPortfolioSection();
        showBanner("Control Mode unlocked. Every write action still requires confirmation.", "info");
      },
    });
  });

  el("btn-flatten-all")?.addEventListener("click", () => {
    requestControlAction(
      { type: "flatten_all" },
      {
        title: "Confirm Emergency Flatten All",
        message: "This will liquidate ALL open positions and cancel ALL open orders.",
        details: `Action: DELETE /v2/positions?cancel_orders=true\nOpen Positions: ${state.positions.length}\nMode: ${state.mode.toUpperCase()}`,
      }
    );
  });

  el("btn-confirm-cancel")?.addEventListener("click", closeConfirmModal);
  el("btn-confirm-proceed")?.addEventListener("click", async () => {
    const cb = state.confirmCallback;
    const modal = el("modal-confirm");
    if (modal) modal.classList.add("hidden");
    state.confirmCallback = null;
    if (typeof cb === "function") {
      await cb();
    }
  });

  // Delegated Close Position action
  el("positions-container")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-action='close-position']");
    if (!btn) return;
    const symbol = btn.getAttribute("data-symbol") || "";
    if (!symbol) return;
    requestControlAction(
      { type: "close_position", symbol },
      {
        title: `Confirm Close Position: ${symbol}`,
        message: `Close the entire ${symbol} position and cancel its open orders?`,
        details: `Action: DELETE /v2/positions/${symbol}?cancel_orders=true\nMode: ${state.mode.toUpperCase()}`,
      }
    );
  });

  // Delegated Cancel Order action
  el("orders-container")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-action='cancel-order']");
    if (!btn) return;
    const orderId = btn.getAttribute("data-order-id") || "";
    const symbol = btn.getAttribute("data-symbol") || "";
    if (!orderId) return;
    requestControlAction(
      { type: "cancel_order", orderId, symbol },
      {
        title: `Confirm Cancel Order (${symbol || "Order"})`,
        message: "Cancel this open order immediately?",
        details: `Action: DELETE /v2/orders/${orderId}\nSymbol: ${symbol || "—"}\nMode: ${state.mode.toUpperCase()}`,
      }
    );
  });

  // Order bot filter pills
  el("order-filters")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-filter]");
    if (!btn) return;
    state.orderFilter = btn.getAttribute("data-filter") || "all";
    el("order-filters")
      ?.querySelectorAll("button[data-filter]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    renderPortfolioSection();
  });

  // Quant telemetry bot filter pills
  el("quant-bot-filters")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-qfilter]");
    if (!btn) return;
    state.quantFilter = btn.getAttribute("data-qfilter") || "all";
    el("quant-bot-filters")
      ?.querySelectorAll("button[data-qfilter]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    renderQuantTelemetryPanels();
  });

  // Chart timeframe tabs
  el("chart-period-tabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-period]");
    if (!btn) return;
    state.chartPeriod = btn.getAttribute("data-period") || "1M";
    el("chart-period-tabs")
      ?.querySelectorAll("button[data-period]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    refreshPortfolioData();
  });

  // Donchian search & sort
  el("donchian-search")?.addEventListener("input", (ev) => {
    state.donchianSearch = ev.target.value || "";
    renderDonchianCard();
  });

  el("donchian-sort")?.addEventListener("change", (ev) => {
    state.donchianSort = ev.target.value || "signal";
    renderDonchianCard();
  });
}

function initPwaAndInstallUi() {
  const installBtn = el("btn-install-app");
  const installModal = el("modal-install-app");
  const closeInstallBtn = el("btn-close-install-modal");
  const triggerPwaBtn = el("btn-trigger-pwa-install");

  const isStandalone = Boolean(
    globalThis.matchMedia?.("(display-mode: standalone)")?.matches ||
      globalThis.navigator?.standalone === true ||
      globalThis.Capacitor
  );

  if (isStandalone && installBtn) {
    installBtn.classList.add("hidden");
  }

  let deferredPrompt = null;

  globalThis.addEventListener?.("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredPrompt = ev;
    if (triggerPwaBtn && !isStandalone) {
      triggerPwaBtn.classList.remove("hidden");
    }
  });

  globalThis.addEventListener?.("appinstalled", () => {
    deferredPrompt = null;
    installBtn?.classList.add("hidden");
    triggerPwaBtn?.classList.add("hidden");
    installModal?.classList.add("hidden");
    showBanner("T Core installed on your home screen!", "success");
  });

  installBtn?.addEventListener("click", () => {
    installModal?.classList.remove("hidden");
  });

  closeInstallBtn?.addEventListener("click", () => {
    installModal?.classList.add("hidden");
  });

  installModal?.addEventListener("click", (ev) => {
    if (ev.target === installModal) {
      installModal.classList.add("hidden");
    }
  });

  triggerPwaBtn?.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice?.outcome === "accepted") {
        installModal?.classList.add("hidden");
      }
    } catch {
      // Ignore prompt rejection
    } finally {
      deferredPrompt = null;
      triggerPwaBtn.classList.add("hidden");
    }
  });

  const nav = globalThis.navigator;
  const loc = globalThis.location;
  if (
    nav &&
    "serviceWorker" in nav &&
    !globalThis.Capacitor &&
    loc &&
    (loc.protocol === "https:" || loc.hostname === "localhost")
  ) {
    globalThis.addEventListener?.("load", () => {
      nav.serviceWorker.register("./sw.js").catch(() => {
        // Non-fatal in restricted environments
      });
    });
  }
}

function init() {
  // Restore saved refresh interval if present
  try {
    const savedRefresh = globalThis.localStorage?.getItem(STORAGE_KEYS.refreshMs);
    if (savedRefresh !== null && savedRefresh !== "") {
      const parsed = Number(savedRefresh);
      if (Number.isFinite(parsed) && parsed >= 0) {
        state.refreshMs = parsed;
        const sel = el("refresh-interval");
        if (sel) sel.value = String(parsed);
      }
    }
  } catch {
    // Ignore
  }

  // Restore active account slot & saved Alpaca Paper credentials if present
  state.activeAccount = loadActiveAccountSlot(globalThis.localStorage);
  const creds = loadCredentials(globalThis.localStorage, state.activeAccount);
  if (creds.keyId && creds.secretKey) {
    state.client = new AlpacaBrowserClient(creds);
    state.mode = "live";
  } else {
    state.mode = "demo";
  }

  loadRiskConfig();
  bindEvents();
  initPwaAndInstallUi();
  updateDualClock();
  state.clockTimer = setInterval(updateDualClock, 1000);

  updateModeAndControlUi();
  renderRiskPressurePanel();
  loadPublicSnapshots();
  refreshPortfolioData();
  schedulePolling();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
