/**
 * Main Mission Control Panel controller.
 * Manages live/demo mode, non-overlapping polling loop, dual TR/NY clock,
 * public JSON snapshot loading, and safety-locked Control Mode workflows.
 */

import {
  AlpacaBrowserClient,
  formatCryptoPair,
  generateDemoBars,
  getDemoSnapshot,
  isCryptoSymbol,
} from "./alpaca.js?v=20261226a";
import { computeChartMetrics, renderEquityCurveSvg } from "./chart.js?v=20261226a";
import {
  formatBarReadoutHtml,
  renderCandlestickChartSvg,
} from "./live_chart.js?v=20261226a";
import {
  GitHubActionsClient,
  summarizeBotHeartbeats,
  WORKFLOW_FILES,
} from "./github_api.js?v=20261226a";
import {
  appendAuditEntry,
  attributePositions,
  checkCircuitBreaker,
  clearAiCredentials,
  clearAuditLog,
  clearCredentials,
  clearGithubPat,
  computeLivePortfolioHeat,
  computeOrderImpact,
  computeSectorExposure,
  createControlGuard,
  escapeHtml,
  exportAuditCsv,
  exportAuditJson,
  filterOrdersByBot,
  formatCurrency,
  formatDualClock,
  formatQty,
  formatSignedCurrency,
  formatSignedPercent,
  formatTimestampTR,
  loadActiveAccountSlot,
  loadAiConfig,
  loadAlertRules,
  loadAuditLog,
  loadCompactMode,
  loadCredentials,
  loadGithubPat,
  loadSoundAlerts,
  loadTheme,
  loadTradeNotes,
  normalizeAccountSlot,
  normalizeSymbolKey,
  pairClosedTradesForJournal,
  safeFloat,
  saveActiveAccountSlot,
  saveAiConfig,
  saveAlertRules,
  saveCompactMode,
  saveCredentials,
  saveGithubPat,
  saveSoundAlerts,
  saveTheme,
  saveTradeNote,
  STORAGE_KEYS,
} from "./state.js?v=20261226a";
import {
  renderAgentCouncilHtml,
  renderBotOrchestrationHtml,
  renderBriefingParts,
  renderDonchianRowsHtml,
  renderMeanRevRowsHtml,
  renderOrdersHtml,
  renderPositionsHtml,
} from "./ui.js?v=20261226a";
import {
  renderActivityMatrixHtml,
  renderCryptoRadarRowsHtml,
  renderDecisionTraceHtml,
  renderEnsembleGaugeHtml,
  renderInventoryBarHtml,
  renderKalmanChartSvg,
  renderTickerTapeHtml,
  renderTurnoverRankerHtml,
} from "./quant_ui.js?v=20261226a";
import {
  renderCalibrationHtml,
  renderResearchLibraryHtml,
  renderRiskDashboardHtml,
  renderSleevePerformanceHtml,
  renderTradeJournalHtml,
  renderWalkForwardHeatmapHtml,
} from "./evidence_ui.js?v=20261226a";
import {
  AI_PROVIDERS,
  AI_QUICK_PROMPTS,
  AiAssistantClient,
  buildHudContextSummary,
  buildLocalQuantReply,
  buildSystemInstruction,
  detectSpeechLang,
  prepareTextForSpeech,
  renderAiMessagesHtml,
} from "./ai_assistant.js?v=20261226a";

const controlGuard = createControlGuard();

const RISK_STORAGE_KEY = "qd_risk_pressure_config";

const COUNCIL_PROVIDER_DEFAULTS = Object.freeze({
  gemini: Object.freeze({ agentModel: "gemini-4-hydrogen", judgeModel: "gemini-3.8-flash" }),
  openai: Object.freeze({ agentModel: "gpt-6.3-astra", judgeModel: "gpt-6.3-astra" }),
  anthropic: Object.freeze({ agentModel: "claude-opus-5-5", judgeModel: "claude-opus-5-5" }),
  openrouter: Object.freeze({ agentModel: "google/gemini-4-neon", judgeModel: "anthropic/claude-opus-5-5" }),
});

const RISK_PRESETS = {
  safe: { label: "SAFE", leverage: 1.0, slotPct: 20, kalmanTrigger: 58, atrStop: 2.5 },
  balanced: { label: "BALANCED", leverage: 1.5, slotPct: 25, kalmanTrigger: 56, atrStop: 2.0 },
  aggressive: { label: "AGGRESSIVE", leverage: 2.0, slotPct: 30, kalmanTrigger: 54, atrStop: 1.5 },
  full_force: { label: "FULL FORCE", leverage: 3.0, slotPct: 35, kalmanTrigger: 52, atrStop: 1.0 },
  overdrive: { label: "BLOOD OVERDRIVE", leverage: 4.0, slotPct: 45, kalmanTrigger: 50, atrStop: 0.8 },
};

const DEFAULT_GUARDRAILS = {
  riskPerTradePct: 1.0,
  maxDailyLossPct: 0,
  maxOpenPositions: 0,
  maxPortfolioHeatPct: 6.0,
  drawdownScaleMaxPct: 10.0,
  blacklist: "",
  donchianAllocPct: 50,
  meanrevAllocPct: 30,
  cryptoAllocPct: 40,
  councilProvider: "gemini",
  councilAgentModel: "gemini-4-hydrogen",
  councilJudgeModel: "gemini-3.8-flash",
  holdCryptoTrades: false,
  pausedBots: {
    turbo_margin: false,
    crypto_turnover: false,
    donchian: false,
    mean_reversion: false,
    council: false,
  },
};

const state = {
  mode: "demo", // 'live' | 'demo'
  activeAccount: "main", // 'main' | 'kai' | 'council'
  demoDirtySlot: null,
  client: null,
  githubClient: new GitHubActionsClient(),
  refreshMs: 10000,
  chartPeriod: "1M",
  orderFilter: "all",
  quantFilter: "all",
  donchianSearch: "",
  donchianSort: "signal",
  inFlight: false,
  pollTimer: null,
  chartTimer: null,
  slowTimer: null,
  clockTimer: null,
  confirmCallback: null,
  confirmRequiredPhrase: "",
  account: null,
  clock: null,
  positions: [],
  orders: [],
  history: null,
  heartbeats: [],
  soundAlerts: true,
  alertRules: { fill: true, stopHit: true, heartbeatFail: true, drawdownPct: 2.5 },
  auditLog: [],
  tradeNotes: {},
  editingTradeId: null,
  patSessionOnly: false,
  theme: "blood",
  compactMode: false,
  evidenceTab: "performance",
  wfStrategy: "donchian",
  seenFilledOrderIds: new Set(),
  seenFailedRunIds: new Set(),
  fillsSeeded: false,
  ddAlertFired: false,
  editingSltpPos: null,
  liveChart: {
    symbol: "BTC/USD",
    timeframe: "15Min",
    bars: [],
    source: "demo",
    hoverIdx: null,
    loading: false,
    lastFetchMs: 0,
  },
  riskConfig: {
    ...RISK_PRESETS.full_force,
    ...DEFAULT_GUARDRAILS,
    pausedBots: { ...DEFAULT_GUARDRAILS.pausedBots },
    preset: "full_force",
  },
  publicData: {
    manifest: null,
    donchian: null,
    mean_reversion: null,
    crypto_turnover: null,
    briefing: null,
    quant_telemetry: null,
    evidence: null,
  },
  ai: {
    config: loadAiConfig(globalThis.localStorage, globalThis.sessionStorage),
    client: null,
    messages: [],
    busy: false,
    voiceState: "idle",
    interimText: "",
    recognition: null,
    mediaRecorder: null,
    mediaStream: null,
    audioChunks: [],
    maxRecordTimer: null,
    handsFreeTimer: null,
    ttsWatchdogTimer: null,
    ttsUnlocked: false,
    lastError: "",
    availableVoices: [],
    collapsed: false,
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
  const slotLabel = normalizeAccountSlot(state.activeAccount).toUpperCase();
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
  const councilHas = Boolean(loadCredentials(globalThis.localStorage, "council").keyId);
  el("account-switcher")
    ?.querySelectorAll("button[data-account]")
    .forEach((b) => {
      const slot = normalizeAccountSlot(b.getAttribute("data-account"));
      const isActive = slot === normalizeAccountSlot(state.activeAccount);
      b.classList.toggle("active", isActive);
      const hasKey = slot === "kai" ? kaiHas : slot === "council" ? councilHas : mainHas;
      b.textContent = `${slot.toUpperCase()} ${hasKey ? "●" : "○"}`;
    });

  const unlocked = controlGuard.isUnlocked();
  const hasPat = Boolean(state.githubClient?.hasToken?.());
  const toggleBtn = el("btn-control-toggle");
  const flattenBtn = el("btn-flatten-all");
  const sleeveBar = el("sleeve-flatten-bar");
  const cancelAllBtn = el("btn-cancel-all-orders");
  const ticketBadge = el("ticket-mode-badge");
  const ghBtn = el("btn-github-sync");
  const ghStatusBadge = el("gh-sync-status-badge");
  const soundBtn = el("btn-sound-alerts");

  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", String(unlocked));
    toggleBtn.textContent = unlocked ? "🔓 Control Unlocked" : "🔒 Read-Only";
    toggleBtn.classList.toggle("btn-control-unlocked", unlocked);
  }
  if (flattenBtn) flattenBtn.classList.toggle("hidden", !unlocked);
  if (sleeveBar) sleeveBar.classList.toggle("hidden", !unlocked);
  if (cancelAllBtn) cancelAllBtn.classList.toggle("hidden", !unlocked);
  if (ticketBadge) {
    ticketBadge.textContent = unlocked
      ? `ARMED · ${state.mode === "live" ? "LIVE PAPER" : "DEMO SIM"}`
      : "LOCKED · READ-ONLY";
    ticketBadge.className = unlocked ? "badge badge-live" : "badge badge-closed";
  }
  if (ghBtn) {
    ghBtn.textContent = hasPat ? "⚙ GitHub Sync ●" : "⚙ GitHub Sync";
  }
  if (ghStatusBadge) {
    ghStatusBadge.textContent = hasPat ? "GITHUB · PAT SYNC READY" : "GITHUB · PUBLIC READ";
    ghStatusBadge.className = hasPat ? "badge badge-open" : "badge badge-neutral";
  }
  if (soundBtn) {
    soundBtn.setAttribute("aria-pressed", String(state.soundAlerts));
    soundBtn.textContent = state.soundAlerts ? "🔔 Alerts ON" : "🔕 Alerts OFF";
  }
  if (typeof renderBotOrchestration === "function") {
    renderBotOrchestration();
  }
}

function playFillChime() {
  if (!state.soundAlerts) return;
  try {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [880, 1174.66].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.08, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.2);
    });
  } catch {
    // Ignore blocked audio contexts in background tabs
  }
}

function checkNewFills(orders = []) {
  const filledOrders = (Array.isArray(orders) ? orders : []).filter(
    (o) => String(o?.status || "").toLowerCase() === "filled" && o?.id
  );
  if (!state.fillsSeeded) {
    for (const o of filledOrders) {
      state.seenFilledOrderIds.add(String(o.id));
    }
    state.fillsSeeded = true;
    return;
  }
  const freshFills = [];
  const freshStops = [];
  for (const o of filledOrders) {
    const id = String(o.id);
    if (!state.seenFilledOrderIds.has(id)) {
      state.seenFilledOrderIds.add(id);
      const oType = String(o.type || "").toLowerCase();
      const cid = String(o.client_order_id || "").toLowerCase();
      const isStop = oType === "stop" || oType === "stop_limit" || cid.includes("_stop_") || cid.includes("_sl_");
      if (isStop) {
        freshStops.push(o);
      } else {
        freshFills.push(o);
      }
    }
  }
  const rules = state.alertRules || {};
  if (freshStops.length > 0 && state.soundAlerts && rules.stopHit !== false) {
    const st = freshStops[0];
    const px = safeFloat(st.filled_avg_price, 0);
    const qtyText = formatQty(st.filled_qty ?? st.qty);
    showBanner(`STOP HIT ALERT: ${st.symbol} (${qtyText} sh @ ${formatCurrency(px)})`, "error");
    playFillChime();
  } else if (freshFills.length > 0 && state.soundAlerts && rules.fill !== false) {
    const first = freshFills[0];
    const px = safeFloat(first.filled_avg_price, 0);
    const qtyText = formatQty(first.filled_qty ?? first.qty);
    const msg =
      freshFills.length === 1
        ? `LIVE FILL: ${String(first.side || "").toUpperCase()} ${qtyText} ${first.symbol} @ ${formatCurrency(px)}`
        : `${freshFills.length} NEW FILLS EXECUTED (${first.symbol} +${freshFills.length - 1} more)`;
    showBanner(msg, "success");
    playFillChime();
  }
}

function renderCircuitBreakerBanner() {
  const banner = el("circuit-breaker-banner");
  const textEl = el("circuit-breaker-text");
  const pushBtn = el("btn-breaker-push-pause");
  if (!banner || !textEl) return;

  const status = checkCircuitBreaker({
    account: state.account,
    maxDailyLossPct: state.riskConfig.maxDailyLossPct,
  });
  const warnThresh = Math.max(0.5, safeFloat(state.alertRules?.drawdownPct, 2.5));
  if (state.soundAlerts && status.dayPnlPct <= -warnThresh && !state.ddAlertFired) {
    state.ddAlertFired = true;
    showBanner(
      `DRAWDOWN RULE ALERT: Day P&L ${status.dayPnlPct.toFixed(2)}% crossed -${warnThresh.toFixed(1)}% threshold.`,
      "error"
    );
    playFillChime();
  } else if (status.dayPnlPct > -warnThresh * 0.5) {
    state.ddAlertFired = false;
  }

  if (status.tripped) {
    textEl.textContent = `⚠ ${status.message} (${formatSignedCurrency(status.dayPnl)})`;
    banner.classList.remove("hidden");
    if (pushBtn) {
      pushBtn.classList.toggle("hidden", !state.githubClient?.hasToken?.());
    }
  } else {
    banner.classList.add("hidden");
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
    const demoSlotLabels = {
      main: "DEMO · Core Multi-Bot ($100K)",
      kai: "DEMO · KAI Full-Force ($1M)",
      council: "DEMO · 7-Agent AI Isolated ($1M)",
    };
    const slotKey = normalizeAccountSlot(state.activeAccount);
    kpiAccountMeta.textContent =
      state.mode === "live"
        ? `Paper · ${acc?.account_number || "Connected"}`
        : demoSlotLabels[slotKey] || "DEMO · Core Multi-Bot ($100K)";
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

  renderCircuitBreakerBanner();
  renderChartSymbolChips();
  renderLiveChart();
  updateOrderTicketPreview();
  renderEquityChartSection();
  if (typeof renderRiskPressurePanel === "function") {
    renderRiskPressurePanel();
  }
  if (typeof renderRiskDashboard === "function") {
    renderRiskDashboard();
  }
  if (typeof renderEvidenceSuite === "function") {
    renderEvidenceSuite();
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
      tbodyEl.innerHTML = `<tr><td colspan="9" class="empty-state">Donchian snapshot unavailable.</td></tr>`;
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
      tbodyEl.innerHTML = `<tr><td colspan="9" class="empty-state">Mean-Reversion snapshot unavailable.</td></tr>`;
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
      tbodyEl.innerHTML = `<tr><td colspan="8" class="empty-state">Crypto Turnover snapshot will populate on next run.</td></tr>`;
    }
    return;
  }

  const sum = data.summary || {};
  const cryptoHeld = Boolean(state.riskConfig?.holdCryptoTrades || data.crypto_hold);
  if (updatedEl) updatedEl.textContent = formatTimestampTR(data.updated_at);
  if (summaryEl) {
    const holdPill = cryptoHeld
      ? `<span class="summary-pill"><strong class="mono" style="color:#fcd34d;">🛡 CRYPTO HELD (NO TRADES)</strong></span>`
      : "";
    summaryEl.innerHTML = `
      ${holdPill}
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
      ["council", "./data/bots/council.json"],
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

  try {
    state.publicData.evidence = await fetchJsonSafe("./data/evidence.json");
  } catch {
    // Optional evidence snapshot may not exist before first workflow generation
  }

  renderQuantTelemetryPanels();
  renderBotOrchestration();
  renderAgentCouncil();
  renderDonchianCard();
  renderMeanRevCard();
  renderCryptoCard();
  renderBriefingCard();
  renderRiskDashboard();
  renderEvidenceSuite();
}

async function refreshPortfolioData({ forceDemoReset = false } = {}) {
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
      checkNewFills(orders);
    } else {
      const activeSlot = normalizeAccountSlot(state.activeAccount);
      const demo = getDemoSnapshot(state.chartPeriod, activeSlot);
      state.mode = "demo";
      if (state.demoDirtySlot === activeSlot && !forceDemoReset) {
        state.clock = demo.clock;
        state.history = demo.history;
      } else {
        state.account = demo.account;
        state.clock = demo.clock;
        state.positions = demo.positions;
        state.orders = demo.orders;
        state.history = demo.history;
        state.demoDirtySlot = null;
        checkNewFills(demo.orders);
      }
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
  if (state.chartTimer) {
    clearInterval(state.chartTimer);
    state.chartTimer = null;
  }
  if (state.slowTimer) {
    clearInterval(state.slowTimer);
    state.slowTimer = null;
  }
  if (state.refreshMs > 0) {
    state.pollTimer = setInterval(() => {
      refreshPortfolioData();
    }, state.refreshMs);
  }
  state.chartTimer = setInterval(() => {
    loadLiveChartBars();
  }, 15000);
  state.slowTimer = setInterval(() => {
    loadPublicSnapshots();
    refreshGitHubHeartbeats();
  }, 60000);
}

/* ---------- Live Candlestick Chart & Symbol Helpers ---------- */

function findSymbolReferencePrice(symbol) {
  const target = normalizeSymbolKey(symbol);
  if (!target) return 0;

  if (normalizeSymbolKey(state.liveChart.symbol) === target && state.liveChart.bars.length > 0) {
    const lastBar = state.liveChart.bars[state.liveChart.bars.length - 1];
    if (safeFloat(lastBar?.c, 0) > 0) return safeFloat(lastBar.c, 0);
  }

  for (const p of state.positions || []) {
    if (normalizeSymbolKey(p?.symbol) === target) {
      const px = safeFloat(p?.current_price, 0);
      if (px > 0) return px;
    }
  }

  const telRows = state.publicData.quant_telemetry?.ranked_candidates || [];
  for (const r of telRows) {
    if (normalizeSymbolKey(r?.symbol) === target && safeFloat(r?.close ?? r?.price, 0) > 0) {
      return safeFloat(r.close ?? r.price, 0);
    }
  }
  for (const list of [
    state.publicData.crypto_turnover?.tickers,
    state.publicData.donchian?.signals,
    state.publicData.mean_reversion?.signals,
  ]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (normalizeSymbolKey(item?.symbol) === target && safeFloat(item?.close, 0) > 0) {
        return safeFloat(item.close, 0);
      }
    }
  }
  return 0;
}

function getChartQuickSymbols() {
  const seen = new Set();
  const list = [];
  const pushSym = (raw) => {
    const clean = String(raw || "").trim().toUpperCase();
    const key = normalizeSymbolKey(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push(isCryptoSymbol(clean) ? formatCryptoPair(clean) : clean);
  };
  for (const p of state.positions || []) pushSym(p?.symbol);
  for (const s of ["BTC/USD", "ETH/USD", "SOL/USD", "SPY", "NVDA", "TSLA", "AAPL"]) pushSym(s);
  return list.slice(0, 10);
}

function renderChartSymbolChips() {
  const container = el("chart-symbol-chips");
  if (!container) return;
  const activeKey = normalizeSymbolKey(state.liveChart.symbol);
  container.innerHTML = getChartQuickSymbols()
    .map((sym) => {
      const isAct = normalizeSymbolKey(sym) === activeKey;
      return `<button type="button" class="chart-chip-btn mono ${isAct ? "active" : ""}" data-chart-symbol="${escapeHtml(sym)}">${escapeHtml(sym)}</button>`;
    })
    .join("");
}

function renderLiveChart() {
  const container = el("live-chart-container");
  const readout = el("live-chart-readout");
  if (!container) return;

  const { symbol, timeframe, bars, source, hoverIdx } = state.liveChart;
  const symKey = normalizeSymbolKey(symbol);
  const attributed = attributePositions(state.positions, state.orders);
  const activePos = attributed.find((p) => normalizeSymbolKey(p.symbol) === symKey) || null;

  const idx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < bars.length
      ? hoverIdx
      : bars.length > 0
      ? bars.length - 1
      : -1;
  const activeBar = idx >= 0 ? bars[idx] : null;
  const prevBar = idx > 0 ? bars[idx - 1] : null;

  if (readout) {
    readout.innerHTML = formatBarReadoutHtml({
      bar: activeBar,
      symbol,
      timeframe,
      source,
      prevClose: prevBar?.c ?? null,
    });
  }

  container.innerHTML = renderCandlestickChartSvg({
    symbol,
    timeframe,
    bars,
    entryPrice: activePos?.avgEntryPrice || null,
    stopLoss: activePos?.stopPrice || null,
    takeProfit: activePos?.tpPrice || null,
    activeIdx: hoverIdx,
    width: 880,
    height: 310,
  });
}

async function loadLiveChartBars({ force = false } = {}) {
  if (state.liveChart.loading && !force) return;
  state.liveChart.loading = true;
  const sym = state.liveChart.symbol || "BTC/USD";
  const tf = state.liveChart.timeframe || "15Min";
  const refPrice = findSymbolReferencePrice(sym) || null;
  const reader = state.client || new AlpacaBrowserClient();

  try {
    const res = await reader.getBars(sym, tf, 80, { basePrice: refPrice });
    state.liveChart.bars = Array.isArray(res?.bars) ? res.bars : [];
    state.liveChart.source = res?.source || "demo";
    state.liveChart.lastFetchMs = Date.now();
  } catch {
    state.liveChart.bars = generateDemoBars(sym, tf, 80, refPrice);
    state.liveChart.source = "demo-fallback";
  } finally {
    state.liveChart.loading = false;
    state.liveChart.hoverIdx = null;
    renderChartSymbolChips();
    renderLiveChart();
    updateOrderTicketPreview();
  }
}

function selectChartSymbol(rawSymbol, { scroll = false } = {}) {
  const clean = String(rawSymbol || "").trim().toUpperCase();
  if (!clean) return;
  const normalized = isCryptoSymbol(clean) ? formatCryptoPair(clean) : clean;
  state.liveChart.symbol = normalized;
  state.liveChart.hoverIdx = null;
  const inp = el("chart-symbol-input");
  if (inp) inp.value = normalized;
  renderChartSymbolChips();
  loadLiveChartBars({ force: true });
  if (scroll) {
    el("live-chart-card")?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }
}

/* ---------- Bot Orchestration, Guardrails & GitHub Sync ---------- */

function buildRiskEnvMap() {
  const cfg = state.riskConfig;
  const paused = cfg.pausedBots || {};
  return {
    TURBO_MAX_LEVERAGE: cfg.leverage.toFixed(1),
    TURBO_MAX_SLOT_PCT: (cfg.slotPct / 100).toFixed(2),
    KALMAN_ENTRY_TRIGGER: String(Math.round(cfg.kalmanTrigger)),
    ATR_STOP_MULT: cfg.atrStop.toFixed(1),
    RISK_PER_TRADE_PCT: safeFloat(cfg.riskPerTradePct, 1.0).toFixed(2),
    DONCHIAN_ALLOC_PCT: (Math.max(0, safeFloat(cfg.donchianAllocPct, 50)) / 100).toFixed(2),
    MEANREV_ALLOC_PCT: (Math.max(0, safeFloat(cfg.meanrevAllocPct, 30)) / 100).toFixed(2),
    CRYPTO_ALLOC_PCT: (Math.max(0, safeFloat(cfg.cryptoAllocPct, 40)) / 100).toFixed(2),
    MAX_DAILY_LOSS_PCT: String(Math.max(0, safeFloat(cfg.maxDailyLossPct, 0))),
    MAX_OPEN_POSITIONS: String(Math.max(0, Math.round(safeFloat(cfg.maxOpenPositions, 0)))),
    MAX_PORTFOLIO_HEAT_PCT: String(Math.max(0, safeFloat(cfg.maxPortfolioHeatPct, 6.0))),
    DRAWDOWN_SCALE_MAX_PCT: String(Math.max(0, safeFloat(cfg.drawdownScaleMaxPct, 10.0))),
    TICKER_BLACKLIST: String(cfg.blacklist || "").trim().toUpperCase(),
    BOT_PAUSED_TURBO: paused.turbo_margin ? "true" : "false",
    BOT_PAUSED_CRYPTO: paused.crypto_turnover ? "true" : "false",
    BOT_PAUSED_DONCHIAN: paused.donchian ? "true" : "false",
    BOT_PAUSED_MEANREV: paused.mean_reversion ? "true" : "false",
    BOT_PAUSED_COUNCIL: paused.council ? "true" : "false",
    HOLD_CRYPTO_TRADES: cfg.holdCryptoTrades ? "true" : "false",
    COUNCIL_PROVIDER: String(cfg.councilProvider || "gemini").toLowerCase(),
    COUNCIL_RESEARCH_MODEL: String(cfg.councilAgentModel || "gemini-4-hydrogen").trim(),
    COUNCIL_AGENT_MODEL: String(cfg.councilAgentModel || "gemini-4-hydrogen").trim(),
    COUNCIL_JUDGE_MODEL: String(cfg.councilJudgeModel || "gemini-3.8-flash").trim(),
  };
}

function renderHoldCryptoButtons() {
  const held = Boolean(state.riskConfig?.holdCryptoTrades);
  const label = held ? "🛡 Holding Crypto: ON" : "✋ Hold Crypto: OFF";
  for (const id of ["btn-hold-crypto", "btn-card-hold-crypto"]) {
    const btn = el(id);
    if (!btn) continue;
    btn.textContent = label;
    btn.setAttribute("aria-pressed", held ? "true" : "false");
    btn.classList.toggle("btn-warning", held);
  }
}

async function toggleHoldCryptoTrades() {
  const next = !Boolean(state.riskConfig?.holdCryptoTrades);
  state.riskConfig.holdCryptoTrades = next;
  saveRiskConfig();
  renderHoldCryptoButtons();
  renderCryptoCard();

  if (state.githubClient?.hasToken?.()) {
    try {
      await state.githubClient.upsertRepoVariable("HOLD_CRYPTO_TRADES", next ? "true" : "false");
      recordAudit(
        "hold_crypto_trades",
        "CRYPTO",
        "ok",
        next ? "Set HOLD_CRYPTO_TRADES=true on GitHub" : "Set HOLD_CRYPTO_TRADES=false on GitHub"
      );
      showBanner(
        next
          ? "Crypto trades ON HOLD in GitHub Actions (holding existing coins, no buys/sells)."
          : "Crypto hold released in GitHub Actions.",
        "success"
      );
    } catch (err) {
      recordAudit("hold_crypto_trades", "CRYPTO", "error", err?.message || "Sync failed");
      showBanner(err?.message || "Failed to sync HOLD_CRYPTO_TRADES to GitHub.", "error");
    }
  } else {
    recordAudit(
      "hold_crypto_trades",
      "CRYPTO",
      "local",
      next ? "Hold Crypto enabled locally (no GitHub PAT)" : "Hold Crypto disabled locally (no GitHub PAT)"
    );
    showBanner(
      next
        ? "Crypto trades set to HOLD locally — add GitHub PAT in ⚙ GitHub Sync or set HOLD_CRYPTO_TRADES=true in GitHub Variables to sync bots."
        : "Crypto hold released locally — add GitHub PAT in ⚙ GitHub Sync to sync bots.",
      "info"
    );
  }
}

function applyPulledVars(varMap = {}) {
  const cfg = state.riskConfig;
  const numFrom = (k, def, min, max) => {
    if (varMap[k] === undefined) return def;
    const v = Number(varMap[k]);
    return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def;
  };
  cfg.leverage = numFrom("TURBO_MAX_LEVERAGE", cfg.leverage, 1.0, 4.0);
  if (varMap.TURBO_MAX_SLOT_PCT !== undefined) {
    const raw = Number(varMap.TURBO_MAX_SLOT_PCT);
    if (Number.isFinite(raw)) {
      cfg.slotPct = Math.max(10, Math.min(50, Math.round(raw <= 1 ? raw * 100 : raw)));
    }
  }
  if (varMap.KALMAN_ENTRY_TRIGGER !== undefined) {
    const raw = Number(varMap.KALMAN_ENTRY_TRIGGER);
    if (Number.isFinite(raw)) {
      cfg.kalmanTrigger = Math.max(50, Math.min(65, Math.round(raw <= 1 ? raw * 100 : raw)));
    }
  }
  cfg.atrStop = numFrom("ATR_STOP_MULT", cfg.atrStop, 0.8, 3.0);
  cfg.riskPerTradePct = numFrom("RISK_PER_TRADE_PCT", cfg.riskPerTradePct ?? 1.0, 0.25, 3.0);
  if (varMap.DONCHIAN_ALLOC_PCT !== undefined) {
    const raw = Number(varMap.DONCHIAN_ALLOC_PCT);
    if (Number.isFinite(raw)) cfg.donchianAllocPct = Math.round(raw <= 1 ? raw * 100 : raw);
  }
  if (varMap.MEANREV_ALLOC_PCT !== undefined) {
    const raw = Number(varMap.MEANREV_ALLOC_PCT);
    if (Number.isFinite(raw)) cfg.meanrevAllocPct = Math.round(raw <= 1 ? raw * 100 : raw);
  }
  if (varMap.CRYPTO_ALLOC_PCT !== undefined) {
    const raw = Number(varMap.CRYPTO_ALLOC_PCT);
    if (Number.isFinite(raw)) cfg.cryptoAllocPct = Math.round(raw <= 1 ? raw * 100 : raw);
  }
  cfg.maxDailyLossPct = numFrom("MAX_DAILY_LOSS_PCT", cfg.maxDailyLossPct, 0, 25);
  cfg.maxOpenPositions = Math.round(numFrom("MAX_OPEN_POSITIONS", cfg.maxOpenPositions, 0, 50));
  cfg.maxPortfolioHeatPct = numFrom("MAX_PORTFOLIO_HEAT_PCT", cfg.maxPortfolioHeatPct ?? 6.0, 0, 30);
  cfg.drawdownScaleMaxPct = numFrom("DRAWDOWN_SCALE_MAX_PCT", cfg.drawdownScaleMaxPct ?? 10.0, 0, 30);
  if (varMap.TICKER_BLACKLIST !== undefined) {
    cfg.blacklist = String(varMap.TICKER_BLACKLIST || "").trim().toUpperCase();
  }
  if (varMap.COUNCIL_PROVIDER && COUNCIL_PROVIDER_DEFAULTS[String(varMap.COUNCIL_PROVIDER).toLowerCase()]) {
    cfg.councilProvider = String(varMap.COUNCIL_PROVIDER).toLowerCase();
  }
  if (varMap.COUNCIL_AGENT_MODEL) {
    cfg.councilAgentModel = String(varMap.COUNCIL_AGENT_MODEL).trim();
  }
  if (varMap.COUNCIL_JUDGE_MODEL) {
    cfg.councilJudgeModel = String(varMap.COUNCIL_JUDGE_MODEL).trim();
  }
  const parseBool = (v) => ["1", "true", "yes", "on"].includes(String(v || "").trim().toLowerCase());
  if (varMap.HOLD_CRYPTO_TRADES !== undefined) {
    cfg.holdCryptoTrades = parseBool(varMap.HOLD_CRYPTO_TRADES);
  }
  cfg.pausedBots = {
    turbo_margin: varMap.BOT_PAUSED_TURBO !== undefined ? parseBool(varMap.BOT_PAUSED_TURBO) : Boolean(cfg.pausedBots?.turbo_margin),
    crypto_turnover: varMap.BOT_PAUSED_CRYPTO !== undefined ? parseBool(varMap.BOT_PAUSED_CRYPTO) : Boolean(cfg.pausedBots?.crypto_turnover),
    donchian: varMap.BOT_PAUSED_DONCHIAN !== undefined ? parseBool(varMap.BOT_PAUSED_DONCHIAN) : Boolean(cfg.pausedBots?.donchian),
    mean_reversion: varMap.BOT_PAUSED_MEANREV !== undefined ? parseBool(varMap.BOT_PAUSED_MEANREV) : Boolean(cfg.pausedBots?.mean_reversion),
    council: varMap.BOT_PAUSED_COUNCIL !== undefined ? parseBool(varMap.BOT_PAUSED_COUNCIL) : Boolean(cfg.pausedBots?.council),
  };
  cfg.preset = "custom";
  saveRiskConfig();
  renderRiskPressurePanel();
  renderHoldCryptoButtons();
  renderCryptoCard();
  renderBotOrchestration();
  renderAgentCouncil();
  renderRiskDashboard();
}

function renderAgentCouncil() {
  const data = state.publicData.council;
  const badge = el("council-status-badge");
  const updatedEl = el("council-updated");
  const container = el("agent-council-container");
  const provSel = el("select-council-provider");
  const agentInp = el("input-council-agent-model");
  const judgeInp = el("input-council-judge-model");

  const cfg = state.riskConfig;
  if (provSel && document.activeElement !== provSel) {
    provSel.value = cfg.councilProvider || "gemini";
  }
  if (agentInp && document.activeElement !== agentInp) {
    agentInp.value = cfg.councilAgentModel || "gemini-4-hydrogen";
  }
  if (judgeInp && document.activeElement !== judgeInp) {
    judgeInp.value = cfg.councilJudgeModel || "gemini-3.8-flash";
  }

  const hasPat = Boolean(state.githubClient?.hasToken?.());
  const unlocked = controlGuard.isUnlocked();
  const dryBtn = el("btn-run-council-dry");
  const liveBtn = el("btn-run-council-live");
  const pushBtn = el("btn-push-council-models");
  if (dryBtn) dryBtn.disabled = !hasPat || !unlocked;
  if (liveBtn) liveBtn.disabled = !hasPat || !unlocked;
  if (pushBtn) pushBtn.disabled = !hasPat;

  if (badge) {
    const st = String(data?.status || "awaiting_keys").toLowerCase();
    if (st === "ok") {
      badge.textContent = "COUNCIL · LIVE PAPER";
      badge.className = "badge badge-open";
    } else if (st === "dry_run") {
      badge.textContent = "COUNCIL · DRY RUN";
      badge.className = "badge badge-demo";
    } else {
      badge.textContent = "COUNCIL · SETUP NEEDED";
      badge.className = "badge badge-neutral";
    }
  }
  if (updatedEl) {
    updatedEl.textContent = data?.updated_at ? formatTimestampTR(data.updated_at) : "—";
  }
  if (container) {
    container.innerHTML = renderAgentCouncilHtml(data, {
      hasPat,
      controlUnlocked: unlocked,
    });
  }
}

function renderBotOrchestration() {
  const container = el("bot-orchestration-grid");
  if (!container) return;
  container.innerHTML = renderBotOrchestrationHtml({
    heartbeats: state.heartbeats,
    manifest: state.publicData.manifest,
    pausedBots: state.riskConfig.pausedBots || {},
    hasPat: Boolean(state.githubClient?.hasToken?.()),
    controlUnlocked: controlGuard.isUnlocked(),
  });
  renderAgentCouncil();
}

async function refreshGitHubHeartbeats() {
  try {
    const runs = await state.githubClient.fetchWorkflowRuns({ perPage: 18 });
    state.heartbeats = summarizeBotHeartbeats(runs);
    if (state.soundAlerts && state.alertRules?.heartbeatFail !== false) {
      for (const hb of state.heartbeats) {
        if (hb.status === "completed" && hb.conclusion === "failure" && hb.runId && !state.seenFailedRunIds.has(hb.runId)) {
          state.seenFailedRunIds.add(hb.runId);
          showBanner(`BOT HEARTBEAT ALERT: ${hb.label} run #${hb.runNumber || hb.runId} failed.`, "error");
        }
      }
    }
    renderBotOrchestration();
  } catch {
    renderBotOrchestration();
  }
}

/* ---------- Manual Order Ticket & Pre-Trade Preview ---------- */

function expandOrderTicket(show = true) {
  const body = el("order-ticket-body");
  const btn = el("btn-toggle-ticket");
  if (!body || !btn) return;
  body.classList.toggle("hidden", !show);
  btn.setAttribute("aria-expanded", String(show));
  btn.textContent = show ? "▴ Collapse" : "▾ Expand Ticket";
}

function computeTicketImpact() {
  const sym = el("ticket-symbol")?.value?.trim().toUpperCase() || "";
  const side = el("ticket-side")?.value || "buy";
  const qtyMode = el("ticket-qty-mode")?.value || "shares";
  const rawQty = safeFloat(el("ticket-qty")?.value, 0);
  const limitPx = safeFloat(el("ticket-limit-price")?.value, 0);
  const stopPx = safeFloat(el("ticket-stop-price")?.value, 0);
  const slPx = safeFloat(el("ticket-sl-price")?.value, 0);
  const refPx = limitPx > 0 ? limitPx : stopPx > 0 ? stopPx : findSymbolReferencePrice(sym);

  const impact = computeOrderImpact({
    symbol: sym,
    side: side === "short" ? "sell" : side,
    qtyMode,
    rawQty,
    price: refPx,
    equity: safeFloat(state.account?.equity, 100000),
    buyingPower: safeFloat(state.account?.buying_power ?? state.account?.equity, 100000),
    stopPrice: slPx > 0 ? slPx : null,
    atrDistPct: safeFloat(state.riskConfig?.atrStop, 1.0) * 1.5,
  });

  const blacklistSet = new Set(
    String(state.riskConfig.blacklist || "")
      .split(",")
      .map((s) => normalizeSymbolKey(s))
      .filter(Boolean)
  );
  if (sym && blacklistSet.has(normalizeSymbolKey(sym))) {
    impact.warnings.push(`${sym} is in your Ticker Blacklist!`);
  }
  return { ...impact, refPrice: refPx };
}

function updateOrderTicketPreview() {
  const box = el("ticket-impact-metrics");
  if (!box) return;
  const info = computeTicketImpact();
  const warnText = info.warnings.length > 0 ? `<span class="neg">⚠ ${escapeHtml(info.warnings[0])}</span>` : "";
  box.innerHTML = `
    <span>Px ~<strong class="mono">${info.refPrice > 0 ? escapeHtml(formatCurrency(info.refPrice)) : "MKT"}</strong></span>
    <span>Est Shares: <strong class="mono">${escapeHtml(formatQty(info.shares))}</strong></span>
    <span>Notional: <strong class="mono">${escapeHtml(formatCurrency(info.notional))}</strong></span>
    <span>Est Cost: <strong class="mono">${escapeHtml(formatCurrency(info.estCostUsd))}</strong> (${info.spreadBps}+${info.slippageBps}bp)</span>
    <span>BP Impact: <strong class="mono">${info.bpImpactPct.toFixed(1)}%</strong></span>
    <span>Risk to SL: <strong class="mono neg">${escapeHtml(formatCurrency(info.dollarRisk))}</strong> (${info.riskPctOfEquity.toFixed(2)}% Eq)</span>
    ${warnText}
  `;
}

function openOrderTicketForSymbol({ symbol = "SPY", side = "buy", price = "", stopPrice = "" } = {}) {
  const cleanSym = String(symbol || "").trim().toUpperCase();
  const formatted = isCryptoSymbol(cleanSym) ? formatCryptoPair(cleanSym) : cleanSym;
  expandOrderTicket(true);

  if (el("ticket-symbol")) el("ticket-symbol").value = formatted;
  if (el("ticket-side")) el("ticket-side").value = side === "short" ? "short" : side === "sell" ? "sell" : "buy";
  if (el("ticket-tif")) el("ticket-tif").value = isCryptoSymbol(formatted) ? "gtc" : "day";

  const px = safeFloat(price, 0) || findSymbolReferencePrice(formatted);
  if (el("ticket-qty-mode") && el("ticket-qty")) {
    const slotDollar = Math.max(100, safeFloat(state.account?.equity, 100000) * (safeFloat(state.riskConfig.slotPct, 25) / 100) * 0.25);
    if (px > 0 && !isCryptoSymbol(formatted)) {
      el("ticket-qty-mode").value = "shares";
      el("ticket-qty").value = String(Math.max(1, Math.floor(slotDollar / px)));
    } else {
      el("ticket-qty-mode").value = "notional";
      el("ticket-qty").value = String(Math.round(slotDollar));
    }
  }

  const sl = safeFloat(stopPrice, 0);
  if (el("ticket-sl-price")) {
    if (sl > 0 && !isCryptoSymbol(formatted)) {
      el("ticket-sl-price").value = sl.toFixed(2);
    } else {
      el("ticket-sl-price").value = "";
    }
  }
  if (el("ticket-tp-price")) {
    if (px > 0 && sl > 0 && !isCryptoSymbol(formatted)) {
      const dist = Math.abs(px - sl);
      const tp = side === "short" ? Math.max(0.01, px - dist * 2) : px + dist * 2;
      el("ticket-tp-price").value = tp.toFixed(2);
    } else {
      el("ticket-tp-price").value = "";
    }
  }

  updateOrderTicketPreview();
  el("order-ticket-card")?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

/* ---------- Modals ---------- */

function openKeysModal(slotArg) {
  const modal = el("modal-keys");
  const keyInput = el("input-key-id");
  const secretInput = el("input-secret-key");
  const slotSel = el("modal-account-slot");
  const errEl = el("keys-error");
  if (!modal) return;

  const slot = typeof slotArg === "string" ? normalizeAccountSlot(slotArg) : normalizeAccountSlot(state.activeAccount);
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

function openConfirmModal({
  title,
  message,
  details,
  confirmLabel = "Confirm & Execute",
  requirePhrase = "",
  onConfirm,
}) {
  const modal = el("modal-confirm");
  const titleEl = el("confirm-title");
  const msgEl = el("confirm-message");
  const detailsEl = el("confirm-details");
  const proceedBtn = el("btn-confirm-proceed");
  const phraseWrap = el("confirm-phrase-wrap");
  const phraseLabel = el("confirm-phrase-label");
  const phraseInp = el("input-confirm-phrase");

  if (!modal) return;
  const req = String(requirePhrase || "").trim();
  state.confirmRequiredPhrase = req;
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (detailsEl) detailsEl.textContent = details;
  if (proceedBtn) {
    proceedBtn.textContent = confirmLabel;
    proceedBtn.disabled = Boolean(req);
  }
  if (phraseWrap) phraseWrap.classList.toggle("hidden", !req);
  if (phraseLabel && req) {
    phraseLabel.innerHTML = `Type <strong>${escapeHtml(req)}</strong> to enable execution:`;
  }
  if (phraseInp) {
    phraseInp.value = "";
    phraseInp.placeholder = req ? `Type ${req}` : "";
  }

  state.confirmCallback = onConfirm;
  modal.classList.remove("hidden");
  if (req && phraseInp) phraseInp.focus();
}

function closeConfirmModal() {
  const modal = el("modal-confirm");
  if (modal) modal.classList.add("hidden");
  if (el("confirm-phrase-wrap")) el("confirm-phrase-wrap").classList.add("hidden");
  if (el("input-confirm-phrase")) el("input-confirm-phrase").value = "";
  if (el("btn-confirm-proceed")) el("btn-confirm-proceed").disabled = false;
  state.confirmRequiredPhrase = "";
  state.confirmCallback = null;
  controlGuard.cancelPendingAction();
}

/* ---------- Control Mode Action Execution ---------- */

function requestControlAction(action, { title, message, details, requirePhrase = "" }) {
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
    requirePhrase,
    onConfirm: async () => {
      const targetSym =
        action.symbol ||
        action.payload?.symbol ||
        action.sleeveLabel ||
        action.label ||
        action.workflow ||
        "ACCOUNT";
      try {
        await controlGuard.executeAction(token, async (confirmed) => {
          // GitHub workflow triggers execute via GitHub REST API regardless of Alpaca Demo/Live mode
          if (confirmed.type === "run_workflow") {
            await state.githubClient.triggerWorkflow(confirmed.workflow, {
              ref: "main",
              inputs: confirmed.inputs || {},
            });
            recordAudit("run_workflow", confirmed.label || confirmed.workflow, "ok", JSON.stringify(confirmed.inputs || {}));
            showBanner(`Dispatched ${confirmed.workflow} (${confirmed.label || "bot"}) on GitHub Actions.`, "success");
            setTimeout(() => refreshGitHubHeartbeats(), 2500);
            return;
          }
          if (confirmed.type === "run_all_workflows") {
            const slot = normalizeAccountSlot(state.activeAccount) === "kai" ? "kai" : "main";
            await state.githubClient.triggerWorkflow(WORKFLOW_FILES.turbo_margin, {
              ref: "main",
              inputs: { account: slot },
            });
            await state.githubClient.triggerWorkflow(WORKFLOW_FILES.crypto_turnover, {
              ref: "main",
              inputs: { account: slot },
            });
            await state.githubClient.triggerWorkflow(WORKFLOW_FILES.daily_trade, {
              ref: "main",
              inputs: { bot: "all", account: slot },
            });
            recordAudit("run_all_workflows", "ALL_BOTS", "ok", `Dispatched all 3 workflows on ${slot.toUpperCase()}`);
            showBanner(`Dispatched all 3 workflows for ${slot.toUpperCase()} on GitHub Actions.`, "success");
            setTimeout(() => refreshGitHubHeartbeats(), 2500);
            return;
          }

          if (state.mode !== "live" || !state.client?.hasCredentials()) {
            // Demo mode simulation
            if (confirmed.type === "close_position") {
              state.positions = state.positions.filter((p) => p.symbol !== confirmed.symbol);
              showBanner(`[DEMO] Simulated Close Position for ${confirmed.symbol}.`, "success");
            } else if (confirmed.type === "trim_position") {
              const frac = Math.max(0, Math.min(1, 1 - safeFloat(confirmed.pct, 0) / 100));
              state.positions = state.positions
                .map((p) =>
                  p.symbol === confirmed.symbol
                    ? { ...p, qty: String(floorQtyOrZero(safeFloat(p.qty, 0) * frac)) }
                    : p
                )
                .filter((p) => Math.abs(safeFloat(p.qty, 0)) > 1e-6);
              showBanner(`[DEMO] Simulated ${confirmed.pct}% trim on ${confirmed.symbol}.`, "success");
            } else if (confirmed.type === "edit_sltp") {
              const cancelSet = new Set(confirmed.cancelIds || []);
              state.orders = state.orders.filter((o) => !cancelSet.has(o.id));
              const closeSide = confirmed.isShort ? "buy" : "sell";
              const nowIso = new Date().toISOString();
              if (confirmed.stopPrice > 0) {
                state.orders.unshift({
                  id: `demo-sl-${Date.now()}`,
                  client_order_id: `manual_sl_${Date.now()}`,
                  symbol: confirmed.symbol,
                  side: closeSide,
                  type: "stop",
                  qty: String(confirmed.qty),
                  filled_qty: "0",
                  stop_price: String(confirmed.stopPrice),
                  status: "new",
                  submitted_at: nowIso,
                });
              }
              if (confirmed.tpPrice > 0) {
                state.orders.unshift({
                  id: `demo-tp-${Date.now()}`,
                  client_order_id: `manual_tp_${Date.now()}`,
                  symbol: confirmed.symbol,
                  side: closeSide,
                  type: "limit",
                  qty: String(confirmed.qty),
                  filled_qty: "0",
                  limit_price: String(confirmed.tpPrice),
                  status: "new",
                  submitted_at: nowIso,
                });
              }
              showBanner(`[DEMO] Simulated SL/TP update for ${confirmed.symbol}.`, "success");
            } else if (confirmed.type === "flatten_sleeve") {
              const targetSyms = new Set((confirmed.targets || []).map((t) => t.symbol));
              state.positions = state.positions.filter((p) => !targetSyms.has(p.symbol));
              showBanner(`[DEMO] Simulated Flatten Sleeve (${confirmed.sleeveLabel}).`, "success");
            } else if (confirmed.type === "cancel_order") {
              state.orders = state.orders.map((o) =>
                o.id === confirmed.orderId ? { ...o, status: "canceled" } : o
              );
              showBanner(`[DEMO] Simulated Cancel Order ${confirmed.orderId}.`, "success");
            } else if (confirmed.type === "cancel_all_orders") {
              state.orders = state.orders.map((o) =>
                o.status === "new" || o.status === "accepted" || o.status === "held" || o.status === "pending_new"
                  ? { ...o, status: "canceled" }
                  : o
              );
              showBanner("[DEMO] Simulated Cancel All Open Orders.", "success");
            } else if (confirmed.type === "manual_order") {
              const p = confirmed.payload || {};
              state.orders.unshift({
                id: `demo-man-${Date.now()}`,
                client_order_id: p.client_order_id || `manual_${Date.now()}`,
                symbol: p.symbol,
                side: p.side,
                type: p.type,
                qty: p.qty || String(formatQty(confirmed.impact?.shares || 1)),
                filled_qty: p.type === "market" ? p.qty || String(formatQty(confirmed.impact?.shares || 1)) : "0",
                filled_avg_price: p.type === "market" ? String(confirmed.impact?.refPrice || 100) : null,
                limit_price: p.limit_price || null,
                stop_price: p.stop_price || null,
                status: p.type === "market" ? "filled" : "new",
                submitted_at: new Date().toISOString(),
              });
              showBanner(`[DEMO] Simulated ${String(p.side || "").toUpperCase()} ${p.symbol} order.`, "success");
            } else if (confirmed.type === "flatten_all") {
              state.positions = [];
              state.orders = state.orders.map((o) =>
                o.status === "new" || o.status === "accepted" || o.status === "held"
                  ? { ...o, status: "canceled" }
                  : o
              );
              showBanner("[DEMO] Simulated Emergency Flatten All.", "success");
            }
            state.demoDirtySlot = normalizeAccountSlot(state.activeAccount);
            recordAudit(confirmed.type, targetSym, "ok", "[DEMO] Simulated control action");
            renderPortfolioSection();
            return;
          }

          // Live Alpaca Paper API execution
          if (confirmed.type === "close_position") {
            await state.client.closePosition(confirmed.symbol);
            showBanner(`Closed position ${confirmed.symbol} and canceled open orders.`, "success");
          } else if (confirmed.type === "trim_position") {
            await state.client.closePosition(confirmed.symbol, { percentage: confirmed.pct });
            showBanner(`Submitted ${confirmed.pct}% trim on ${confirmed.symbol}.`, "success");
          } else if (confirmed.type === "edit_sltp") {
            for (const oldId of confirmed.cancelIds || []) {
              if (!oldId) continue;
              try {
                await state.client.cancelOrder(oldId);
              } catch {
                // Already filled/canceled
              }
            }
            const closeSide = confirmed.isShort ? "buy" : "sell";
            const fmtPx = (v) => (v >= 1 ? Number(v).toFixed(2) : Number(v).toFixed(4));
            const qtyStr = String(confirmed.qty);
            if (confirmed.stopPrice > 0 && confirmed.tpPrice > 0 && !isCryptoSymbol(confirmed.symbol)) {
              await state.client.submitOrder({
                symbol: confirmed.symbol,
                side: closeSide,
                qty: qtyStr,
                type: "limit",
                time_in_force: "gtc",
                order_class: "oco",
                take_profit: { limit_price: fmtPx(confirmed.tpPrice) },
                stop_loss: { stop_price: fmtPx(confirmed.stopPrice) },
                client_order_id: `manual_oco_${Date.now()}`,
              });
            } else {
              if (confirmed.stopPrice > 0) {
                await state.client.submitOrder({
                  symbol: confirmed.symbol,
                  side: closeSide,
                  qty: qtyStr,
                  type: "stop",
                  stop_price: fmtPx(confirmed.stopPrice),
                  time_in_force: "gtc",
                  client_order_id: `manual_sl_${Date.now()}`,
                });
              }
              if (confirmed.tpPrice > 0) {
                await state.client.submitOrder({
                  symbol: confirmed.symbol,
                  side: closeSide,
                  qty: qtyStr,
                  type: "limit",
                  limit_price: fmtPx(confirmed.tpPrice),
                  time_in_force: "gtc",
                  client_order_id: `manual_tp_${Date.now()}`,
                });
              }
            }
            showBanner(`Updated protective SL/TP orders on ${confirmed.symbol}.`, "success");
          } else if (confirmed.type === "flatten_sleeve") {
            const targets = confirmed.targets || [];
            for (const t of targets) {
              if (t.full) {
                await state.client.closePosition(t.symbol);
              } else {
                await state.client.closePosition(t.symbol, { qty: String(t.qty) });
              }
            }
            showBanner(`Flattened ${targets.length} position(s) in ${confirmed.sleeveLabel} sleeve.`, "success");
          } else if (confirmed.type === "cancel_order") {
            await state.client.cancelOrder(confirmed.orderId);
            showBanner(`Canceled order ${confirmed.orderId}.`, "success");
          } else if (confirmed.type === "cancel_all_orders") {
            await state.client.cancelAllOrders();
            showBanner("Canceled all open orders on Paper account.", "success");
          } else if (confirmed.type === "manual_order") {
            const res = await state.client.submitOrder(confirmed.payload);
            showBanner(
              `Order submitted: ${String(confirmed.payload?.side || "").toUpperCase()} ${confirmed.payload?.symbol} (${res?.status || "accepted"}).`,
              "success"
            );
          } else if (confirmed.type === "flatten_all") {
            await state.client.flattenAll();
            showBanner("Emergency Flatten All executed on Paper account.", "success");
          }
          recordAudit(confirmed.type, targetSym, "ok", `[LIVE] Executed ${confirmed.type}`);
          await refreshPortfolioData();
        });
      } catch (err) {
        recordAudit(action.type, targetSym, "error", err?.message || "Control action failed");
        showBanner(err?.message || "Control action failed.", "error");
      }
    },
  });
}

function floorQtyOrZero(n) {
  return n > 0 ? Math.floor(n * 10000) / 10000 : -Math.floor(Math.abs(n) * 10000) / 10000;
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
    deployEl.textContent = `Max Paper Deploy: ~${formatCurrency(maxDeploy, 0)} · Risk/Trade: ${safeFloat(cfg.riskPerTradePct, 1.0).toFixed(2)}% Eq · Heat Cap: ${safeFloat(cfg.maxPortfolioHeatPct, 6.0)}% · Slot: ${cfg.slotPct}%`;
  }

  const setVal = (id, text) => {
    const node = el(id);
    if (node) node.textContent = text;
  };
  setVal("val-leverage", `${cfg.leverage.toFixed(1)}x`);
  setVal("val-slot", `${cfg.slotPct}%`);
  setVal("val-kalman", `${cfg.kalmanTrigger}%`);
  setVal("val-atr", `${cfg.atrStop.toFixed(1)}× ATR`);
  setVal("val-risk-pct", `${safeFloat(cfg.riskPerTradePct, 1.0).toFixed(2)}% Eq`);

  const setInput = (id, v) => {
    const node = el(id);
    if (node && document.activeElement !== node) node.value = String(v);
  };
  setInput("slider-leverage", cfg.leverage);
  setInput("slider-slot", cfg.slotPct);
  setInput("slider-kalman", cfg.kalmanTrigger);
  setInput("slider-atr", cfg.atrStop);
  setInput("slider-risk-pct", cfg.riskPerTradePct ?? 1.0);
  setInput("input-max-daily-loss", cfg.maxDailyLossPct ?? 0);
  setInput("input-max-positions", cfg.maxOpenPositions ?? 0);
  setInput("input-max-heat", cfg.maxPortfolioHeatPct ?? 6.0);
  setInput("input-dd-scale", cfg.drawdownScaleMaxPct ?? 10.0);
  setInput("input-blacklist", cfg.blacklist ?? "");
  setInput("input-alloc-donchian", cfg.donchianAllocPct ?? 50);
  setInput("input-alloc-meanrev", cfg.meanrevAllocPct ?? 30);
  setInput("input-alloc-crypto", cfg.cryptoAllocPct ?? 40);

  el("risk-presets")
    ?.querySelectorAll("button[data-preset]")
    .forEach((b) => b.classList.toggle("active", b.getAttribute("data-preset") === cfg.preset));

  renderHoldCryptoButtons();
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
        ...DEFAULT_GUARDRAILS,
        ...parsed,
        leverage: Math.max(1.0, Math.min(4.0, safeFloat(parsed.leverage, 3.0))),
        slotPct: Math.max(10, Math.min(50, safeFloat(parsed.slotPct, 35))),
        kalmanTrigger: Math.max(50, Math.min(65, safeFloat(parsed.kalmanTrigger, 52))),
        atrStop: Math.max(0.8, Math.min(3.0, safeFloat(parsed.atrStop, 1.0))),
        riskPerTradePct: Math.max(0.25, Math.min(3.0, safeFloat(parsed.riskPerTradePct, 1.0))),
        maxDailyLossPct: Math.max(0, Math.min(25, safeFloat(parsed.maxDailyLossPct, 0))),
        maxOpenPositions: Math.max(0, Math.min(50, Math.round(safeFloat(parsed.maxOpenPositions, 0)))),
        maxPortfolioHeatPct: Math.max(0, Math.min(30, safeFloat(parsed.maxPortfolioHeatPct, 6.0))),
        drawdownScaleMaxPct: Math.max(0, Math.min(30, safeFloat(parsed.drawdownScaleMaxPct, 10.0))),
        blacklist: String(parsed.blacklist || "").trim().toUpperCase(),
        donchianAllocPct: Math.max(0, Math.min(100, safeFloat(parsed.donchianAllocPct, 50))),
        meanrevAllocPct: Math.max(0, Math.min(100, safeFloat(parsed.meanrevAllocPct, 30))),
        cryptoAllocPct: Math.max(0, Math.min(100, safeFloat(parsed.cryptoAllocPct, 40))),
        holdCryptoTrades: Boolean(parsed.holdCryptoTrades),
        pausedBots: {
          ...DEFAULT_GUARDRAILS.pausedBots,
          ...(parsed.pausedBots && typeof parsed.pausedBots === "object" ? parsed.pausedBots : {}),
        },
      };
    }
  } catch {
    // Ignore
  }
}

function syncLiveChartToActivePositions() {
  const held = Array.isArray(state.positions) ? state.positions : [];
  if (!held.length) return;
  const curKey = normalizeSymbolKey(state.liveChart.symbol);
  const alreadyHeld = held.some((p) => normalizeSymbolKey(p?.symbol) === curKey);
  if (!alreadyHeld) {
    const first = String(held[0]?.symbol || "").trim().toUpperCase();
    if (first) {
      state.liveChart.symbol = isCryptoSymbol(first) ? formatCryptoPair(first) : first;
      state.liveChart.hoverIdx = null;
    }
  }
}

async function switchAccountSlot(nextSlot, { openModalIfEmpty = true } = {}) {
  const wasDemo = state.mode !== "live" || !state.client?.hasCredentials();
  const cleanSlot = normalizeAccountSlot(nextSlot);
  state.activeAccount = cleanSlot;
  state.demoDirtySlot = null;
  saveActiveAccountSlot(globalThis.localStorage, cleanSlot);
  const creds = loadCredentials(globalThis.localStorage, cleanSlot);
  if (creds.keyId && creds.secretKey) {
    state.client = new AlpacaBrowserClient(creds);
    state.mode = "live";
    showBanner(`Switched to ${cleanSlot.toUpperCase()} Alpaca Paper account.`, "success");
    updateModeAndControlUi();
    state.inFlight = false;
    await refreshPortfolioData();
    syncLiveChartToActivePositions();
    renderChartSymbolChips();
    loadLiveChartBars({ force: true });
  } else {
    state.client = null;
    state.mode = "demo";
    updateModeAndControlUi();
    state.inFlight = false;
    await refreshPortfolioData({ forceDemoReset: true });
    syncLiveChartToActivePositions();
    renderChartSymbolChips();
    loadLiveChartBars({ force: true });
    if (wasDemo) {
      const demoLabels = {
        main: "DEMO · MAIN ($100K Core Multi-Bot Portfolio)",
        kai: "DEMO · KAI ($1M Full-Force Portfolio)",
        council: "DEMO · COUNCIL ($1M · 7-Agent AI Isolated)",
      };
      showBanner(
        `${demoLabels[cleanSlot] || `DEMO · ${cleanSlot.toUpperCase()}`} — click Connect Alpaca Keys anytime to link live Paper API.`,
        "info"
      );
    } else {
      showBanner(
        `${cleanSlot.toUpperCase()} has no saved Paper keys in this browser yet — paste your ${cleanSlot.toUpperCase()} keys below to connect live.`,
        "info"
      );
      if (openModalIfEmpty) {
        openKeysModal(cleanSlot);
      }
    }
  }
}


function bindEvents() {
  el("btn-dismiss-banner")?.addEventListener("click", hideBanner);

  el("btn-refresh")?.addEventListener("click", () => {
    refreshPortfolioData({ forceDemoReset: true });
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
    const nextSlot = normalizeAccountSlot(btn.getAttribute("data-account"));
    await switchAccountSlot(nextSlot, { openModalIfEmpty: true });
  });

  // Modal account slot dropdown sync
  el("modal-account-slot")?.addEventListener("change", (ev) => {
    const slot = normalizeAccountSlot(ev.target.value);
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
    state.riskConfig = { ...state.riskConfig, ...RISK_PRESETS[key], preset: key };
    saveRiskConfig();
    renderRiskPressurePanel();
    renderRiskDashboard();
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
  bindRiskSlider("slider-risk-pct", "riskPerTradePct", (v) => Number(v));

  const bindGuardrailInput = (id, prop, parseFn) => {
    el(id)?.addEventListener("input", (ev) => {
      state.riskConfig[prop] = parseFn(ev.target.value);
      state.riskConfig.preset = "custom";
      saveRiskConfig();
      renderCircuitBreakerBanner();
      updateOrderTicketPreview();
      renderRiskDashboard();
    });
  };
  bindGuardrailInput("input-max-daily-loss", "maxDailyLossPct", (v) => Math.max(0, safeFloat(v, 0)));
  bindGuardrailInput("input-max-positions", "maxOpenPositions", (v) => Math.max(0, Math.round(safeFloat(v, 0))));
  bindGuardrailInput("input-max-heat", "maxPortfolioHeatPct", (v) => Math.max(0, Math.min(30, safeFloat(v, 6))));
  bindGuardrailInput("input-dd-scale", "drawdownScaleMaxPct", (v) => Math.max(0, Math.min(30, safeFloat(v, 10))));
  bindGuardrailInput("input-blacklist", "blacklist", (v) => String(v || "").toUpperCase());
  bindGuardrailInput("input-alloc-donchian", "donchianAllocPct", (v) => Math.max(0, Math.min(100, safeFloat(v, 50))));
  bindGuardrailInput("input-alloc-meanrev", "meanrevAllocPct", (v) => Math.max(0, Math.min(100, safeFloat(v, 30))));
  bindGuardrailInput("input-alloc-crypto", "cryptoAllocPct", (v) => Math.max(0, Math.min(100, safeFloat(v, 40))));

  el("btn-copy-risk-vars")?.addEventListener("click", async () => {
    const vars = buildRiskEnvMap();
    const text = Object.entries(vars)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    try {
      await navigator.clipboard?.writeText(text);
      showBanner(`Copied ${Object.keys(vars).length} GitHub Repo Variables to clipboard!`, "success");
    } catch {
      showBanner(`Set these in GitHub Variables: ${text.replace(/\n/g, " | ")}`, "info");
    }
  });

  el("btn-push-github-vars")?.addEventListener("click", () => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal("Save a GitHub PAT with Actions & Variables write access first to push config directly.");
      return;
    }
    const varMap = buildRiskEnvMap();
    const previewLines = Object.entries(varMap).map(([k, v]) => `${k} = ${v}`).join("\n");
    openConfirmModal({
      title: "Push Config Variables to GitHub Actions?",
      message: `Upsert ${Object.keys(varMap).length} Repository Variables on Kaichixx/donchian-20-10-bot for upcoming scheduled & manual bot runs:`,
      details: previewLines,
      confirmLabel: "Push to GitHub",
      onConfirm: async () => {
        try {
          const res = await state.githubClient.syncVariables(varMap);
          recordAudit("push_github_vars", "GITHUB", "ok", `Pushed ${res.count} Actions variables`);
          showBanner(`Pushed ${res.count} variables to GitHub Actions Variables cleanly.`, "success");
        } catch (err) {
          recordAudit("push_github_vars", "GITHUB", "error", err?.message || "Push failed");
          showBanner(err?.message || "Failed to push GitHub variables.", "error");
        }
      },
    });
  });

  el("btn-pull-github-vars")?.addEventListener("click", async () => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal("Save a GitHub PAT first to pull live Repository Variables.");
      return;
    }
    try {
      const vars = await state.githubClient.getRepoVariables();
      applyPulledVars(vars);
      showBanner(`Pulled ${Object.keys(vars).length} GitHub Actions variables into HUD.`, "success");
    } catch (err) {
      showBanner(err?.message || "Failed to pull GitHub variables.", "error");
    }
  });

  el("btn-breaker-push-pause")?.addEventListener("click", () => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal();
      return;
    }
    openConfirmModal({
      title: "Circuit Breaker: Pause All Scheduled Bots?",
      message: "Push BOT_PAUSED_TURBO=true, BOT_PAUSED_CRYPTO=true, BOT_PAUSED_DONCHIAN=true, and BOT_PAUSED_MEANREV=true to GitHub?",
      details: "Repo: Kaichixx/donchian-20-10-bot\nAction: PATCH/POST Actions Variables",
      confirmLabel: "Pause Bots on GitHub",
      onConfirm: async () => {
        try {
          state.riskConfig.pausedBots = {
            turbo_margin: true,
            crypto_turnover: true,
            donchian: true,
            mean_reversion: true,
          };
          saveRiskConfig();
          renderBotOrchestration();
          await state.githubClient.syncVariables(buildRiskEnvMap());
          recordAudit("circuit_breaker_pause_all", "ALL_BOTS", "ok", "Paused all 4 scheduled bots on GitHub");
          showBanner("All 4 bots marked PAUSED in GitHub Actions Variables.", "success");
        } catch (err) {
          recordAudit("circuit_breaker_pause_all", "ALL_BOTS", "error", err?.message || "Pause push failed");
          showBanner(err?.message || "Failed to push pause flags.", "error");
        }
      },
    });
  });

  el("btn-hold-crypto")?.addEventListener("click", () => toggleHoldCryptoTrades());
  el("btn-card-hold-crypto")?.addEventListener("click", () => toggleHoldCryptoTrades());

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
        requirePhrase: "FLATTEN",
      }
    );
  });

  el("btn-confirm-cancel")?.addEventListener("click", closeConfirmModal);
  el("btn-confirm-proceed")?.addEventListener("click", async () => {
    const req = String(state.confirmRequiredPhrase || "").trim();
    if (req) {
      const entered = String(el("input-confirm-phrase")?.value || "").trim().toUpperCase();
      if (entered !== req.toUpperCase()) {
        showBanner(`Type "${req}" exactly to unlock execution.`, "error");
        return;
      }
    }
    const cb = state.confirmCallback;
    const modal = el("modal-confirm");
    if (modal) modal.classList.add("hidden");
    state.confirmCallback = null;
    state.confirmRequiredPhrase = "";
    if (typeof cb === "function") {
      await cb();
    }
  });

  // Delegated Position actions: Close 100%, Partial Trim (25%/50%), Modify SL/TP
  el("positions-container")?.addEventListener("click", (ev) => {
    const closeBtn = ev.target.closest("button[data-action='close-position']");
    if (closeBtn) {
      const symbol = closeBtn.getAttribute("data-symbol") || "";
      if (!symbol) return;
      requestControlAction(
        { type: "close_position", symbol },
        {
          title: `Confirm Close Position: ${symbol}`,
          message: `Close the entire ${symbol} position and cancel its open orders?`,
          details: `Action: DELETE /v2/positions/${symbol}?cancel_orders=true\nMode: ${state.mode.toUpperCase()}`,
        }
      );
      return;
    }

    const trimBtn = ev.target.closest("button[data-action='trim-position']");
    if (trimBtn) {
      const symbol = trimBtn.getAttribute("data-symbol") || "";
      const pct = safeFloat(trimBtn.getAttribute("data-pct"), 25);
      if (!symbol) return;
      const pos = (state.positions || []).find((p) => normalizeSymbolKey(p?.symbol) === normalizeSymbolKey(symbol));
      const estShares = Math.abs(safeFloat(pos?.qty, 0)) * (pct / 100);
      const estVal = Math.abs(safeFloat(pos?.market_value, 0)) * (pct / 100);
      requestControlAction(
        { type: "trim_position", symbol, pct },
        {
          title: `Confirm Partial Trim (${pct}%): ${symbol}`,
          message: `Liquidate ${pct}% of your ${symbol} position?`,
          details: `Action: DELETE /v2/positions/${symbol}?percentage=${pct}\nEst. Shares: ${formatQty(estShares)}\nEst. Notional: ${formatCurrency(estVal)}\nMode: ${state.mode.toUpperCase()}`,
        }
      );
      return;
    }

    const sltpBtn = ev.target.closest("button[data-action='edit-sltp']");
    if (sltpBtn) {
      const symbol = sltpBtn.getAttribute("data-symbol") || "";
      if (symbol) openEditSltpModal(symbol);
    }
  });

  // Flatten by Sleeve bar
  el("sleeve-flatten-bar")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-action='flatten-sleeve']");
    if (!btn) return;
    const sleeveId = btn.getAttribute("data-sleeve") || "";
    if (!sleeveId) return;

    const attributed = attributePositions(state.positions, state.orders);
    const targets = [];
    for (const pos of attributed) {
      const owned = safeFloat(pos.botShares?.[sleeveId], 0);
      if (owned > 0) {
        targets.push({
          symbol: pos.symbol,
          qty: owned,
          full: !pos.isShared,
        });
      }
    }
    if (targets.length === 0) {
      showBanner(`No attributed open positions found in the ${sleeveId.toUpperCase()} sleeve.`, "info");
      return;
    }
    const summaryLines = targets
      .map((t) => `${t.symbol}: ${formatQty(t.qty)} ${t.full ? "(100% close)" : "(sleeve share trim)"}`)
      .join("\n");
    requestControlAction(
      { type: "flatten_sleeve", sleeveId, sleeveLabel: sleeveId.toUpperCase(), targets },
      {
        title: `Flatten Sleeve: ${sleeveId.toUpperCase()}`,
        message: `Close/trim ${targets.length} position attribution(s) belonging to ${sleeveId.toUpperCase()}?`,
        details: `${summaryLines}\nMode: ${state.mode.toUpperCase()}`,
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

  // Cancel All Open Orders
  el("btn-cancel-all-orders")?.addEventListener("click", () => {
    const openCount = (state.orders || []).filter((o) =>
      ["new", "accepted", "held", "pending_new", "partially_filled"].includes(String(o?.status || "").toLowerCase())
    ).length;
    requestControlAction(
      { type: "cancel_all_orders" },
      {
        title: "Confirm Cancel All Open Orders",
        message: "Cancel every open/working order without closing existing positions?",
        details: `Action: DELETE /v2/orders\nOpen Orders: ${openCount}\nMode: ${state.mode.toUpperCase()}`,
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

  // Live Candlestick Chart Controls & Crosshair Interaction
  el("live-chart-tf-tabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-tf]");
    if (!btn) return;
    state.liveChart.timeframe = btn.getAttribute("data-tf") || "15Min";
    el("live-chart-tf-tabs")
      ?.querySelectorAll("button[data-tf]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    loadLiveChartBars({ force: true });
  });

  el("btn-chart-load")?.addEventListener("click", () => {
    selectChartSymbol(el("chart-symbol-input")?.value || "BTC/USD");
  });

  el("chart-symbol-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      selectChartSymbol(ev.target.value || "BTC/USD");
    }
  });

  el("btn-chart-trade")?.addEventListener("click", () => {
    openOrderTicketForSymbol({
      symbol: state.liveChart.symbol || "SPY",
      side: "buy",
      price: findSymbolReferencePrice(state.liveChart.symbol),
    });
  });

  const handleChartHover = (target) => {
    const col = target?.closest?.(".chart-hit-col[data-bar-idx]");
    if (!col) return;
    const idx = Number(col.getAttribute("data-bar-idx"));
    if (!Number.isInteger(idx) || idx < 0 || idx >= state.liveChart.bars.length) return;
    if (state.liveChart.hoverIdx !== idx) {
      state.liveChart.hoverIdx = idx;
      const readout = el("live-chart-readout");
      if (readout) {
        readout.innerHTML = formatBarReadoutHtml({
          bar: state.liveChart.bars[idx],
          symbol: state.liveChart.symbol,
          timeframe: state.liveChart.timeframe,
          source: state.liveChart.source,
          prevClose: idx > 0 ? state.liveChart.bars[idx - 1]?.c : null,
        });
      }
    }
  };
  el("live-chart-container")?.addEventListener("mousemove", (ev) => handleChartHover(ev.target));
  el("live-chart-container")?.addEventListener("click", (ev) => handleChartHover(ev.target));
  el("live-chart-container")?.addEventListener("mouseleave", () => {
    if (state.liveChart.hoverIdx !== null) {
      state.liveChart.hoverIdx = null;
      renderLiveChart();
    }
  });

  // Manual Order Ticket Controls
  el("btn-toggle-ticket")?.addEventListener("click", () => {
    const isHidden = el("order-ticket-body")?.classList.contains("hidden");
    expandOrderTicket(Boolean(isHidden));
    updateOrderTicketPreview();
  });

  ["ticket-symbol", "ticket-side", "ticket-qty-mode", "ticket-qty", "ticket-type", "ticket-tif", "ticket-limit-price", "ticket-stop-price", "ticket-tp-price", "ticket-sl-price"].forEach(
    (id) => {
      el(id)?.addEventListener("input", updateOrderTicketPreview);
      el(id)?.addEventListener("change", updateOrderTicketPreview);
    }
  );

  el("btn-ticket-auto-atr")?.addEventListener("click", () => {
    const sym = el("ticket-symbol")?.value?.trim().toUpperCase() || "";
    const side = el("ticket-side")?.value || "buy";
    const px = findSymbolReferencePrice(sym);
    if (px <= 0) {
      showBanner(`Unable to determine current price for ${sym || "symbol"} — load chart or enter Limit price.`, "info");
      return;
    }
    const atrMult = safeFloat(state.riskConfig.atrStop, 1.0);
    const stopDist = px * (0.015 * atrMult);
    const tpDist = stopDist * 2.0;
    const decimals = px >= 1 ? 2 : 4;
    const sl = side === "short" ? px + stopDist : Math.max(0.0001, px - stopDist);
    const tp = side === "short" ? Math.max(0.0001, px - tpDist) : px + tpDist;
    if (el("ticket-sl-price")) el("ticket-sl-price").value = sl.toFixed(decimals);
    if (el("ticket-tp-price")) el("ticket-tp-price").value = tp.toFixed(decimals);
    updateOrderTicketPreview();
  });

  el("form-order-ticket")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const symRaw = el("ticket-symbol")?.value?.trim().toUpperCase() || "";
    const uiSide = el("ticket-side")?.value || "buy";
    const qtyMode = el("ticket-qty-mode")?.value || "shares";
    const rawQty = safeFloat(el("ticket-qty")?.value, 0);
    const orderType = el("ticket-type")?.value || "market";
    const tif = el("ticket-tif")?.value || "day";
    const limitPx = safeFloat(el("ticket-limit-price")?.value, 0);
    const stopPx = safeFloat(el("ticket-stop-price")?.value, 0);
    const tpPx = safeFloat(el("ticket-tp-price")?.value, 0);
    const slPx = safeFloat(el("ticket-sl-price")?.value, 0);

    if (!symRaw || rawQty <= 0) {
      showBanner("Symbol and positive quantity/size are required.", "error");
      return;
    }
    if (uiSide === "short" && isCryptoSymbol(symRaw)) {
      showBanner("Short selling is not supported on Alpaca Crypto pairs.", "error");
      return;
    }

    const impact = computeTicketImpact();
    const apiSide = uiSide === "short" ? "sell" : uiSide;
    const crypto = isCryptoSymbol(symRaw);
    const payload = {
      symbol: crypto ? formatCryptoPair(symRaw) : symRaw,
      side: apiSide,
      type: orderType,
      time_in_force: crypto ? (tif === "ioc" ? "ioc" : "gtc") : tif,
    };

    const hasBracket = !crypto && (tpPx > 0 || slPx > 0);
    if (qtyMode === "shares") {
      payload.qty = String(rawQty);
    } else if (orderType === "market" && !hasBracket && uiSide !== "short" && tif === "day") {
      payload.notional = String(Number(impact.notional).toFixed(2));
    } else if (impact.shares > 0) {
      payload.qty = crypto ? String(Number(impact.shares.toFixed(4))) : String(Math.max(1, Math.floor(impact.shares)));
    } else {
      showBanner("Enter Limit/Trigger price or switch to Shares mode when reference price is unavailable.", "error");
      return;
    }

    if (limitPx > 0) payload.limit_price = String(limitPx);
    if (stopPx > 0) payload.stop_price = String(stopPx);
    if (hasBracket) {
      if (tpPx > 0) payload.take_profit = { limit_price: String(tpPx) };
      if (slPx > 0) payload.stop_loss = { stop_price: String(slPx) };
      payload.order_class = tpPx > 0 && slPx > 0 ? "bracket" : "oto";
      if (!crypto && Number(payload.qty) > 0) {
        payload.qty = String(Math.max(1, Math.floor(Number(payload.qty))));
      }
    }

    const warnLine = impact.warnings.length > 0 ? `\nWARNINGS: ${impact.warnings.join(" | ")}` : "";
    const impactLines = [
      `Order: ${uiSide.toUpperCase()} ${payload.qty ? `${payload.qty} sh` : `$${payload.notional}`} ${payload.symbol} (${orderType.toUpperCase()} ${payload.time_in_force.toUpperCase()})`,
      `Est. Notional: ${formatCurrency(impact.notional)} (${impact.bpImpactPct.toFixed(1)}% of Buying Power)`,
      `Est. Cost (Sprd+Slip): ${formatCurrency(impact.estCostUsd)} (${impact.spreadBps}bp sprd + ${impact.slippageBps}bp slip)`,
      `Est. Risk to SL: ${formatCurrency(impact.dollarRisk)} (${impact.riskPctOfEquity.toFixed(2)}% Equity)`,
      tpPx > 0 ? `Take-Profit: ${formatCurrency(tpPx)}` : null,
      slPx > 0 ? `Stop-Loss: ${formatCurrency(slPx)}` : null,
      `Mode: ${state.mode.toUpperCase()}`,
    ]
      .filter(Boolean)
      .join("\n");

    requestControlAction(
      { type: "manual_order", payload, impact },
      {
        title: `Pre-Trade Review · ${uiSide.toUpperCase()} ${payload.symbol}`,
        message: "Inspect share size, notional impact, and stop risk before submitting order:",
        details: `${impactLines}${warnLine}`,
      }
    );
  });

  // Bot Orchestration: Per-Sleeve Kill Switches & Run Now Workflow Dispatch
  el("bot-orchestration-grid")?.addEventListener("click", (ev) => {
    const pauseBtn = ev.target.closest("button[data-action='toggle-bot-pause']");
    if (pauseBtn) {
      const botId = pauseBtn.getAttribute("data-bot-id") || "";
      if (!botId) return;
      state.riskConfig.pausedBots = {
        ...(state.riskConfig.pausedBots || {}),
        [botId]: !state.riskConfig.pausedBots?.[botId],
      };
      saveRiskConfig();
      renderBotOrchestration();
      showBanner(
        `${botId.toUpperCase()} set to ${state.riskConfig.pausedBots[botId] ? "PAUSED" : "ACTIVE"} locally (click ⬆ Push to GitHub to sync bots).`,
        "info"
      );
      return;
    }

    const runBtn = ev.target.closest("button[data-action='run-workflow']");
    if (runBtn) {
      if (!state.githubClient?.hasToken?.()) {
        openGithubSyncModal("Save a GitHub PAT with Actions write access to dispatch bot runs.");
        return;
      }
      const wf = runBtn.getAttribute("data-workflow") || "";
      const botId = runBtn.getAttribute("data-bot-id") || "";
      const isCouncil = wf === WORKFLOW_FILES.agent_council;
      const slot = normalizeAccountSlot(state.activeAccount) === "kai" ? "kai" : "main";
      const inputs = isCouncil ? { dry_run: "false", asset_scope: "both" } : { account: slot };
      if (wf === WORKFLOW_FILES.daily_trade) {
        inputs.bot = botId === "mean_reversion" ? "mean_reversion" : botId === "donchian" ? "donchian" : "all";
      }
      requestControlAction(
        { type: "run_workflow", workflow: wf, label: botId.toUpperCase(), inputs },
        {
          title: `Dispatch Workflow: ${wf}`,
          message: isCouncil
            ? "Trigger an immediate 7-Agent AI Council cycle on the isolated COUNCIL account?"
            : `Trigger an immediate scan & execution cycle for ${botId.toUpperCase()} on ${slot.toUpperCase()}?`,
          details: `Workflow: ${wf}\nBranch: main\nInputs: ${JSON.stringify(inputs)}`,
        }
      );
    }
  });

  el("btn-refresh-heartbeats")?.addEventListener("click", () => {
    refreshGitHubHeartbeats();
    showBanner("Refreshed GitHub Actions heartbeat statuses.", "info");
  });

  el("btn-run-all-bots")?.addEventListener("click", () => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal("Save a GitHub PAT with Actions write access to dispatch all bots.");
      return;
    }
    const slot = normalizeAccountSlot(state.activeAccount) === "kai" ? "kai" : "main";
    requestControlAction(
      { type: "run_all_workflows", account: slot },
      {
        title: `Dispatch All 3 Bot Workflows (${slot.toUpperCase()})`,
        message: "Trigger Turbo Margin L/S, Crypto Turnover 24/7, and Equities Desk workflows now?",
        details: `Target Account: ${slot.toUpperCase()}\nWorkflows: turbo_margin.yml, crypto_turnover.yml, daily_trade.yml`,
      }
    );
  });

  // 7-Agent Frontier AI Council Controls
  el("select-council-provider")?.addEventListener("change", (ev) => {
    const prov = String(ev.target.value || "gemini").toLowerCase();
    const defs = COUNCIL_PROVIDER_DEFAULTS[prov] || COUNCIL_PROVIDER_DEFAULTS.gemini;
    state.riskConfig.councilProvider = prov;
    state.riskConfig.councilAgentModel = defs.agentModel;
    state.riskConfig.councilJudgeModel = defs.judgeModel;
    if (el("input-council-agent-model")) el("input-council-agent-model").value = defs.agentModel;
    if (el("input-council-judge-model")) el("input-council-judge-model").value = defs.judgeModel;
    saveRiskConfig();
    renderAgentCouncil();
  });

  el("input-council-agent-model")?.addEventListener("change", (ev) => {
    const val = String(ev.target.value || "").trim() || "gemini-4-hydrogen";
    state.riskConfig.councilAgentModel = val;
    saveRiskConfig();
  });

  el("input-council-judge-model")?.addEventListener("change", (ev) => {
    const val = String(ev.target.value || "").trim() || "gemini-3.8-flash";
    state.riskConfig.councilJudgeModel = val;
    saveRiskConfig();
  });

  el("btn-push-council-models")?.addEventListener("click", async () => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal("Save a GitHub PAT with Variables write access to push Council model settings.");
      return;
    }
    const prov = String(el("select-council-provider")?.value || state.riskConfig.councilProvider || "gemini").toLowerCase();
    const agentModel = String(el("input-council-agent-model")?.value || state.riskConfig.councilAgentModel || "gemini-4-hydrogen").trim();
    const judgeModel = String(el("input-council-judge-model")?.value || state.riskConfig.councilJudgeModel || "gemini-3.8-flash").trim();
    state.riskConfig.councilProvider = prov;
    state.riskConfig.councilAgentModel = agentModel;
    state.riskConfig.councilJudgeModel = judgeModel;
    saveRiskConfig();
    const btn = el("btn-push-council-models");
    if (btn) btn.disabled = true;
    try {
      await state.githubClient.syncVariables({
        COUNCIL_PROVIDER: prov,
        COUNCIL_RESEARCH_MODEL: agentModel,
        COUNCIL_AGENT_MODEL: agentModel,
        COUNCIL_JUDGE_MODEL: judgeModel,
      });
      recordAudit("sync_council_models", "COUNCIL", "ok", `${prov} (${agentModel} / ${judgeModel})`);
      showBanner(`Saved Council models to GitHub (${prov}: ${agentModel} / ${judgeModel}).`, "success");
    } catch (err) {
      showBanner(err?.message || "Failed to push Council model settings.", "error");
    } finally {
      if (btn) btn.disabled = !state.githubClient?.hasToken?.();
    }
  });

  const dispatchCouncil = (dryRun) => {
    if (!state.githubClient?.hasToken?.()) {
      openGithubSyncModal("Save a GitHub PAT with Actions write access to dispatch the 7-Agent Council.");
      return;
    }
    const inputs = { dry_run: dryRun ? "true" : "false", asset_scope: "both" };
    requestControlAction(
      { type: "run_workflow", workflow: WORKFLOW_FILES.agent_council, label: dryRun ? "COUNCIL DRY-RUN" : "COUNCIL LIVE", inputs },
      {
        title: dryRun ? "Dispatch 7-Agent Council (Dry-Run)" : "Dispatch 7-Agent Council (COUNCIL Account)",
        message: dryRun
          ? "Run full Research → 5 Agents → Judge debate without submitting any Alpaca orders?"
          : "Run full 7-Agent Council and execute approved ATR-sized trades on the isolated COUNCIL Paper account?",
        details: `Workflow: ${WORKFLOW_FILES.agent_council}\nAccount: COUNCIL (isolated)\nProvider: ${state.riskConfig.councilProvider || "gemini"}\nModels: ${state.riskConfig.councilAgentModel || "gemini-4-hydrogen"} / ${state.riskConfig.councilJudgeModel || "gemini-3.8-flash"}\nInputs: ${JSON.stringify(inputs)}`,
      }
    );
  };
  el("btn-run-council-dry")?.addEventListener("click", () => dispatchCouncil(true));
  el("btn-run-council-live")?.addEventListener("click", () => dispatchCouncil(false));

  // Sound / Fill Alerts toggle
  el("btn-sound-alerts")?.addEventListener("click", () => {
    state.soundAlerts = !state.soundAlerts;
    saveSoundAlerts(globalThis.localStorage, state.soundAlerts);
    updateModeAndControlUi();
    if (state.soundAlerts) playFillChime();
  });

  // Typed phrase gate for dangerous Emergency Flatten confirmation
  el("input-confirm-phrase")?.addEventListener("input", (ev) => {
    const req = String(state.confirmRequiredPhrase || "").trim();
    const btn = el("btn-confirm-proceed");
    if (!req || !btn) return;
    btn.disabled = String(ev.target.value || "").trim().toUpperCase() !== req.toUpperCase();
  });

  // Theme Switcher (Blood / Contrast / Light)
  el("btn-theme-cycle")?.addEventListener("click", () => {
    const idx = THEME_CYCLE.indexOf(state.theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    applyTheme(next);
    saveTheme(globalThis.localStorage, next);
  });

  // Compact Mobile Summary Toggle
  el("btn-compact-mode")?.addEventListener("click", () => {
    const next = !state.compactMode;
    applyCompactMode(next);
    saveCompactMode(globalThis.localStorage, next);
  });

  // Audit Log Modal & CSV/JSON Exports
  el("btn-audit-log")?.addEventListener("click", openAuditModal);
  el("btn-close-audit-modal")?.addEventListener("click", closeAuditModal);
  el("modal-audit-log")?.addEventListener("click", (ev) => {
    if (ev.target === el("modal-audit-log")) closeAuditModal();
  });
  el("btn-export-audit-csv")?.addEventListener("click", () => {
    downloadTextFile(
      `t-core-audit-${new Date().toISOString().slice(0, 10)}.csv`,
      exportAuditCsv(state.auditLog),
      "text/csv;charset=utf-8"
    );
  });
  el("btn-export-audit-json")?.addEventListener("click", () => {
    downloadTextFile(
      `t-core-audit-${new Date().toISOString().slice(0, 10)}.json`,
      exportAuditJson(state.auditLog),
      "application/json;charset=utf-8"
    );
  });
  el("btn-clear-audit-log")?.addEventListener("click", () => {
    clearAuditLog(globalThis.localStorage);
    state.auditLog = [];
    renderAuditModal();
    showBanner("Cleared HUD audit history from browser storage.", "info");
  });

  // Per-Event Alert Rules Modal
  el("btn-alert-rules")?.addEventListener("click", openAlertRulesModal);
  el("btn-close-alert-rules-modal")?.addEventListener("click", closeAlertRulesModal);
  el("modal-alert-rules")?.addEventListener("click", (ev) => {
    if (ev.target === el("modal-alert-rules")) closeAlertRulesModal();
  });
  el("form-alert-rules")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    state.alertRules = {
      fill: Boolean(el("chk-rule-fill")?.checked),
      stopHit: Boolean(el("chk-rule-stop")?.checked),
      heartbeatFail: Boolean(el("chk-rule-heartbeat")?.checked),
      drawdownPct: Math.max(0.5, safeFloat(el("input-rule-drawdown")?.value, 2.5)),
    };
    saveAlertRules(globalThis.localStorage, state.alertRules);
    state.ddAlertFired = false;
    closeAlertRulesModal();
    showBanner("Saved per-event alert rules.", "success");
  });

  // Evidence Suite Tabs & Walk-Forward Strategy Toggle
  el("evidence-tabs")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-evtab]");
    if (!btn) return;
    state.evidenceTab = btn.getAttribute("data-evtab") || "performance";
    el("evidence-tabs")
      ?.querySelectorAll("button[data-evtab]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    renderEvidenceSuite();
  });

  el("wf-strategy-toggle")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-wfstrat]");
    if (!btn) return;
    state.wfStrategy = btn.getAttribute("data-wfstrat") || "donchian";
    el("wf-strategy-toggle")
      ?.querySelectorAll("button[data-wfstrat]")
      .forEach((b) => b.classList.toggle("active", b === btn));
    renderEvidenceSuite();
  });

  // Closed Trade Journal Note Modal
  el("btn-close-trade-note-modal")?.addEventListener("click", closeTradeNoteModal);
  el("modal-trade-note")?.addEventListener("click", (ev) => {
    if (ev.target === el("modal-trade-note")) closeTradeNoteModal();
  });
  el("form-trade-note")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!state.editingTradeId) return;
    const text = el("input-trade-note")?.value || "";
    state.tradeNotes = saveTradeNote(globalThis.localStorage, state.editingTradeId, text);
    closeTradeNoteModal();
    renderEvidenceSuite();
    showBanner("Saved trade journal note locally.", "success");
  });

  // GitHub PAT Modal
  el("btn-github-sync")?.addEventListener("click", () => openGithubSyncModal());
  el("btn-close-github-modal")?.addEventListener("click", closeGithubSyncModal);
  el("btn-clear-github-pat")?.addEventListener("click", () => {
    clearGithubPat(globalThis.localStorage, globalThis.sessionStorage);
    state.githubClient = new GitHubActionsClient();
    state.patSessionOnly = false;
    const inp = el("input-github-pat");
    if (inp) inp.value = "";
    closeGithubSyncModal();
    updateModeAndControlUi();
    recordAudit("clear_github_pat", "GITHUB", "ok", "Cleared PAT from browser storage");
    showBanner("Cleared saved GitHub PAT from browser storage.", "info");
  });
  el("form-github-pat")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const raw = el("input-github-pat")?.value?.trim() || "";
    const sessionOnly = Boolean(el("chk-pat-session-only")?.checked);
    const errEl = el("github-sync-error");
    const btn = el("btn-save-github-pat");
    if (!raw) {
      if (errEl) {
        errEl.textContent = "Enter a valid GitHub Personal Access Token.";
        errEl.classList.remove("hidden");
      }
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Verifying...";
    }
    if (errEl) errEl.classList.add("hidden");
    try {
      const candidate = new GitHubActionsClient({ token: raw });
      await candidate.getRepoVariables({ perPage: 10 });
      saveGithubPat(globalThis.localStorage, raw, {
        sessionOnly,
        sessionStore: globalThis.sessionStorage,
      });
      state.patSessionOnly = sessionOnly;
      state.githubClient = candidate;
      closeGithubSyncModal();
      updateModeAndControlUi();
      refreshGitHubHeartbeats();
      recordAudit(
        "save_github_pat",
        "GITHUB",
        "ok",
        `Verified fine-grained PAT (${sessionOnly ? "sessionStorage" : "localStorage"})`
      );
      showBanner(
        `GitHub PAT verified (${sessionOnly ? "session-only" : "persistent"})! Remote Sync & Run Now triggers are active.`,
        "success"
      );
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Failed to verify GitHub PAT.";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Save & Verify PAT";
      }
    }
  });

  // Edit SL/TP Modal
  el("btn-close-sltp-modal")?.addEventListener("click", closeEditSltpModal);
  el("form-edit-sltp")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const pos = state.editingSltpPos;
    if (!pos) return;
    const stopPrice = safeFloat(el("input-sltp-stop")?.value, 0);
    const tpPrice = safeFloat(el("input-sltp-tp")?.value, 0);
    const cancelIds = [
      ...(pos.activeStops || []).map((s) => s.id),
      ...(pos.activeTps || []).map((t) => t.id),
    ].filter(Boolean);
    if (stopPrice <= 0 && tpPrice <= 0 && cancelIds.length === 0) {
      showBanner("Enter a Stop-Loss or Take-Profit price.", "error");
      return;
    }
    closeEditSltpModal();
    requestControlAction(
      {
        type: "edit_sltp",
        symbol: pos.symbol,
        isShort: pos.qty < 0,
        qty: Math.abs(pos.qty),
        stopPrice,
        tpPrice,
        cancelIds,
      },
      {
        title: `Update SL / TP: ${pos.symbol}`,
        message: `Cancel ${cancelIds.length} existing protective order(s) and submit updated exits for ${formatQty(Math.abs(pos.qty))} ${pos.symbol}?`,
        details: [
          `Position: ${formatQty(pos.qty)} ${pos.symbol} @ Avg ${formatCurrency(pos.avgEntryPrice)}`,
          stopPrice > 0 ? `New Stop-Loss: ${formatCurrency(stopPrice)}` : "Stop-Loss: NONE",
          tpPrice > 0 ? `New Take-Profit: ${formatCurrency(tpPrice)}` : "Take-Profit: NONE",
          `Mode: ${state.mode.toUpperCase()}`,
        ].join("\n"),
      }
    );
  });

  // Global delegated Chart Symbol clicks, Lightning Quick-Trade launcher, & Journal Note editor
  document.addEventListener("click", (ev) => {
    const chartBtn = ev.target.closest("[data-chart-symbol]");
    if (chartBtn) {
      const sym = chartBtn.getAttribute("data-chart-symbol") || "";
      if (sym) selectChartSymbol(sym, { scroll: !chartBtn.closest("#live-chart-card") });
      return;
    }

    const qtBtn = ev.target.closest("button[data-action='quick-trade']");
    if (qtBtn) {
      const symbol = qtBtn.getAttribute("data-symbol") || "";
      const side = qtBtn.getAttribute("data-side") || "buy";
      const price = qtBtn.getAttribute("data-price") || "";
      const stopPrice = qtBtn.getAttribute("data-stop") || "";
      if (symbol) {
        selectChartSymbol(symbol, { scroll: false });
        openOrderTicketForSymbol({ symbol, side, price, stopPrice });
      }
      return;
    }

    const noteBtn = ev.target.closest("button[data-action='edit-trade-note']");
    if (noteBtn) {
      const tradeId = noteBtn.getAttribute("data-trade-id") || "";
      const summaryText = noteBtn.getAttribute("data-summary") || "";
      if (tradeId) openTradeNoteModal(tradeId, summaryText);
    }
  });

  // AI Voice Copilot (Jarvis Link) Controls & Modal
  el("btn-ai-copilot")?.addEventListener("click", () => {
    const card = el("ai-copilot-card");
    if (card) {
      state.ai.collapsed = false;
      renderAiCopilotUi();
      card.scrollIntoView?.({ behavior: "smooth", block: "start" });
      if (!state.ai.client?.hasKey?.()) {
        openAiLinkModal();
      } else {
        el("input-ai-prompt")?.focus();
      }
    }
  });

  el("btn-ai-link-key")?.addEventListener("click", () => openAiLinkModal());
  el("btn-close-ai-modal")?.addEventListener("click", closeAiLinkModal);
  el("modal-ai-link")?.addEventListener("click", (ev) => {
    if (ev.target === el("modal-ai-link")) closeAiLinkModal();
  });

  el("btn-ai-clear-chat")?.addEventListener("click", () => {
    stopAllVoiceActivity({ endHandsFree: false });
    state.ai.messages = [];
    setAiInlineError("");
    renderAiCopilotUi();
  });

  el("btn-toggle-ai-card")?.addEventListener("click", () => {
    state.ai.collapsed = !state.ai.collapsed;
    renderAiCopilotUi();
  });

  el("btn-ai-talk")?.addEventListener("click", () => {
    unlockSpeechSynthesis();
    startVoiceCapture();
  });

  el("btn-ai-handsfree")?.addEventListener("click", () => {
    unlockSpeechSynthesis();
    const next = !state.ai.config.voice.handsFree;
    state.ai.config.voice.handsFree = next;
    if (next) state.ai.config.voice.autoSpeak = true;
    saveAiVoicePrefs();
    renderAiCopilotUi();
    if (next) {
      startVoiceCapture();
    } else {
      stopAllVoiceActivity({ endHandsFree: true });
    }
  });

  el("btn-ai-stop-voice")?.addEventListener("click", () => {
    stopAllVoiceActivity({ endHandsFree: true });
  });

  el("btn-ai-autospeak")?.addEventListener("click", () => {
    unlockSpeechSynthesis();
    state.ai.config.voice.autoSpeak = !state.ai.config.voice.autoSpeak;
    if (!state.ai.config.voice.autoSpeak) {
      globalThis.speechSynthesis?.cancel?.();
      if (state.ai.voiceState === "speaking") state.ai.voiceState = "idle";
    }
    saveAiVoicePrefs();
    renderAiCopilotUi();
  });

  el("select-ai-lang")?.addEventListener("change", (ev) => {
    state.ai.config.voice.language = ev.target.value || "auto";
    saveAiVoicePrefs();
  });

  el("select-ai-mic-engine")?.addEventListener("change", (ev) => {
    state.ai.config.voice.micEngine = ev.target.value || "auto";
    saveAiVoicePrefs();
  });

  el("select-ai-tts-voice")?.addEventListener("change", (ev) => {
    state.ai.config.voice.voiceName = ev.target.value || "";
    saveAiVoicePrefs();
  });

  el("slider-ai-rate")?.addEventListener("input", (ev) => {
    state.ai.config.voice.rate = safeFloat(ev.target.value, 1.05);
    if (el("val-ai-rate")) el("val-ai-rate").textContent = `${state.ai.config.voice.rate.toFixed(2)}x`;
  });
  el("slider-ai-rate")?.addEventListener("change", () => {
    saveAiVoicePrefs();
  });

  el("chk-ai-live-context")?.addEventListener("change", (ev) => {
    state.ai.config.voice.includeLiveContext = Boolean(ev.target.checked);
    saveAiVoicePrefs();
  });

  el("ai-quick-prompts")?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-ai-prompt]");
    if (!btn) return;
    unlockSpeechSynthesis();
    const pid = btn.getAttribute("data-ai-prompt") || "";
    const found = AI_QUICK_PROMPTS.find((q) => q.id === pid);
    if (found) {
      submitAiTurn({ text: found.prompt, viaVoice: Boolean(state.ai.config.voice.autoSpeak) });
    }
  });

  el("form-ai-chat")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    unlockSpeechSynthesis();
    const inp = el("input-ai-prompt");
    const txt = String(inp?.value || "").trim();
    if (!txt) return;
    if (inp) inp.value = "";
    submitAiTurn({ text: txt, viaVoice: false });
  });

  el("ai-chat-thread")?.addEventListener("click", (ev) => {
    const speakBtn = ev.target.closest("button[data-action='ai-speak-msg']");
    if (speakBtn) {
      unlockSpeechSynthesis();
      const idx = Number(speakBtn.getAttribute("data-msg-idx"));
      const msg = Number.isInteger(idx) ? state.ai.messages[idx] : null;
      if (msg?.text) speakAiText(msg.text, { resumeHandsFree: false });
      return;
    }
    const linkBtn = ev.target.closest("button[data-action='ai-open-link']");
    if (linkBtn) {
      openAiLinkModal();
      return;
    }
    const ticketBtn = ev.target.closest("button[data-action='ai-load-ticket']");
    if (ticketBtn) {
      const sym = ticketBtn.getAttribute("data-symbol") || "";
      const side = ticketBtn.getAttribute("data-side") || "buy";
      if (sym) {
        selectChartSymbol(sym, { scroll: false });
        openOrderTicketForSymbol({ symbol: sym, side });
      }
    }
  });

  el("select-ai-provider")?.addEventListener("change", (ev) => {
    const prov = ev.target.value === "openai_compat" ? "openai_compat" : "gemini";
    const meta = AI_PROVIDERS[prov];
    populateAiModelOptions(prov, meta.defaultModel);
    if (el("input-ai-custom-model")) el("input-ai-custom-model").value = "";
    if (el("input-ai-base-url")) el("input-ai-base-url").value = meta.defaultBaseUrl;
    if (el("ai-link-error")) el("ai-link-error").classList.add("hidden");
    if (el("ai-link-success")) el("ai-link-success").classList.add("hidden");
  });

  el("btn-ai-fetch-models")?.addEventListener("click", async () => {
    const { prov, apiKey, baseUrl } = readAiModalForm();
    const errEl = el("ai-link-error");
    const okEl = el("ai-link-success");
    const btn = el("btn-ai-fetch-models");
    if (errEl) errEl.classList.add("hidden");
    if (okEl) okEl.classList.add("hidden");
    if (btn) btn.disabled = true;
    try {
      const probe = new AiAssistantClient({ provider: prov, apiKey, baseUrl });
      const models = await probe.listModels();
      if (models.length > 0) {
        const curModel = el("select-ai-model")?.value || AI_PROVIDERS[prov].defaultModel;
        populateAiModelOptions(prov, curModel, models);
      }
      if (okEl) {
        okEl.textContent = `Loaded ${models.length} accessible models from ${prov === "gemini" ? "Google AI Studio" : "endpoint"}.`;
        okEl.classList.remove("hidden");
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Failed to fetch models.";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  el("btn-clear-ai-key")?.addEventListener("click", () => {
    clearAiCredentials(globalThis.localStorage, globalThis.sessionStorage);
    state.ai.config.apiKey = "";
    syncAiClientFromConfig();
    setAiInlineError("");
    if (el("input-ai-api-key")) el("input-ai-api-key").value = "";
    if (el("ai-link-error")) el("ai-link-error").classList.add("hidden");
    if (el("ai-link-success")) el("ai-link-success").classList.add("hidden");
    renderAiCopilotUi();
    showBanner("AI API key cleared. Local Quant Voice remains active.", "info");
  });

  el("btn-save-ai-direct")?.addEventListener("click", () => {
    const { prov, meta, apiKey, model, baseUrl, sessionOnly } = readAiModalForm();
    const errEl = el("ai-link-error");
    if (errEl) errEl.classList.add("hidden");
    try {
      const client = new AiAssistantClient({ provider: prov, apiKey, model, baseUrl });
      if (!client.hasKey()) {
        throw new Error("Paste an API key first (or use localhost for keyless local LLM).");
      }
      const nextCfg = {
        ...state.ai.config,
        provider: prov,
        apiKey,
        sessionOnly,
        model,
        baseUrl: client.baseUrl,
      };
      if (!saveAiConfig(globalThis.localStorage, nextCfg, { sessionStore: globalThis.sessionStorage })) {
        throw new Error("Could not store AI key in browser storage.");
      }
      state.ai.config = loadAiConfig(globalThis.localStorage, globalThis.sessionStorage);
      syncAiClientFromConfig();
      setAiInlineError("");
      renderAiCopilotUi();
      closeAiLinkModal();
      showBanner(`Saved ${meta.label} (${model}) without connection test.`, "success");
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Could not save settings.";
        errEl.classList.remove("hidden");
      }
    }
  });

  el("form-ai-link")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const { prov, meta, apiKey, model, baseUrl, sessionOnly } = readAiModalForm();
    const errEl = el("ai-link-error");
    const okEl = el("ai-link-success");
    const saveBtn = el("btn-save-ai-link");
    if (errEl) errEl.classList.add("hidden");
    if (okEl) okEl.classList.add("hidden");
    if (saveBtn) saveBtn.disabled = true;

    try {
      const testClient = new AiAssistantClient({ provider: prov, apiKey, model, baseUrl });
      const probe = await testClient.testConnection();
      const verifiedModel = probe.resolvedModel || model;
      const nextCfg = {
        ...state.ai.config,
        provider: prov,
        apiKey,
        sessionOnly,
        model: verifiedModel,
        baseUrl: testClient.baseUrl,
      };
      const saved = saveAiConfig(globalThis.localStorage, nextCfg, {
        sessionStore: globalThis.sessionStorage,
      });
      if (!saved) {
        throw new Error("Could not store AI key in browser storage.");
      }
      state.ai.config = loadAiConfig(globalThis.localStorage, globalThis.sessionStorage);
      syncAiClientFromConfig();
      setAiInlineError("");
      renderAiCopilotUi();
      closeAiLinkModal();
      showBanner(
        `Linked & verified ${meta.label} (${verifiedModel})${sessionOnly ? " [session-only]" : ""}.`,
        "success"
      );
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Connection test failed.";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });
}

function readAiModalForm() {
  const prov = el("select-ai-provider")?.value === "openai_compat" ? "openai_compat" : "gemini";
  const meta = AI_PROVIDERS[prov];
  const enteredKey = String(el("input-ai-api-key")?.value || "").trim();
  const apiKey = enteredKey || state.ai.config.apiKey || "";
  const customModel = String(el("input-ai-custom-model")?.value || "").trim();
  const selectedModel = String(el("select-ai-model")?.value || "").trim();
  const model = customModel || selectedModel || meta.defaultModel;
  const baseUrl = String(el("input-ai-base-url")?.value || "").trim() || meta.defaultBaseUrl;
  const sessionOnly = Boolean(el("chk-ai-session-only")?.checked);
  return { prov, meta, apiKey, model, baseUrl, sessionOnly };
}

function syncAiClientFromConfig() {
  state.ai.client = new AiAssistantClient({
    provider: state.ai.config.provider,
    apiKey: state.ai.config.apiKey,
    model: state.ai.config.model,
    baseUrl: state.ai.config.baseUrl,
  });
}

function saveAiVoicePrefs() {
  saveAiConfig(globalThis.localStorage, state.ai.config, {
    sessionStore: globalThis.sessionStorage,
  });
}

function setAiInlineError(msg = "") {
  const clean = String(msg || "").trim();
  state.ai.lastError = clean;
  const box = el("ai-inline-error");
  if (!box) return;
  if (clean) {
    box.textContent = clean;
    box.classList.remove("hidden");
  } else {
    box.textContent = "";
    box.classList.add("hidden");
  }
}

function unlockSpeechSynthesis() {
  if (state.ai.ttsUnlocked) return;
  try {
    const synth = globalThis.speechSynthesis;
    const Utter = globalThis.SpeechSynthesisUtterance;
    synth?.resume?.();
    if (synth && Utter) {
      const silent = new Utter(" ");
      silent.volume = 0;
      silent.rate = 2;
      synth.speak(silent);
      state.ai.ttsUnlocked = true;
    }
  } catch {
    // Non-fatal in headless / restricted environments
  }
}

function getSpeechRecognitionCtor() {
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
}

function populateAiModelOptions(provider, activeModel = "", fetchedModels = null) {
  const sel = el("select-ai-model");
  if (!sel) return;
  const provMeta = AI_PROVIDERS[provider === "openai_compat" ? "openai_compat" : "gemini"];
  const baseList =
    Array.isArray(fetchedModels) && fetchedModels.length > 0
      ? fetchedModels
      : provMeta.models;
  const items = [...baseList];
  if (activeModel && !items.some((m) => m.id === activeModel)) {
    items.unshift({ id: activeModel, label: `${activeModel} (Active)` });
  }
  sel.innerHTML = items
    .map(
      (m) =>
        `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName || m.label || m.id)}</option>`
    )
    .join("");
  if (activeModel) {
    sel.value = activeModel;
  }
}

function openAiLinkModal(hintMsg = "") {
  const modal = el("modal-ai-link");
  if (!modal) return;
  const cfg = state.ai.config;
  if (el("select-ai-provider")) el("select-ai-provider").value = cfg.provider;
  if (el("input-ai-api-key")) el("input-ai-api-key").value = cfg.apiKey || "";
  if (el("chk-ai-session-only")) el("chk-ai-session-only").checked = Boolean(cfg.sessionOnly);
  if (el("input-ai-base-url")) el("input-ai-base-url").value = cfg.baseUrl || AI_PROVIDERS[cfg.provider].defaultBaseUrl;
  populateAiModelOptions(cfg.provider, cfg.model);
  if (el("input-ai-custom-model")) {
    const presetIds = AI_PROVIDERS[cfg.provider].models.map((m) => m.id);
    el("input-ai-custom-model").value = presetIds.includes(cfg.model) ? "" : cfg.model;
  }
  const errEl = el("ai-link-error");
  const okEl = el("ai-link-success");
  if (okEl) okEl.classList.add("hidden");
  if (errEl) {
    if (hintMsg) {
      errEl.textContent = hintMsg;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }
  modal.classList.remove("hidden");
}

function closeAiLinkModal() {
  el("modal-ai-link")?.classList.add("hidden");
}

function populateTtsVoices() {
  const synth = globalThis.speechSynthesis;
  const sel = el("select-ai-tts-voice");
  if (!synth || !sel) return;
  const voices = synth.getVoices?.() || [];
  state.ai.availableVoices = voices;
  const preferred = state.ai.config.voice.voiceName || "";
  const sorted = [...voices].sort((a, b) => {
    const score = (v) =>
      /^tr/i.test(v.lang) ? 0 : /^en/i.test(v.lang) ? 1 : 2;
    const d = score(a) - score(b);
    return d !== 0 ? d : String(a.name).localeCompare(String(b.name));
  });
  sel.innerHTML =
    `<option value="">System Default Voice</option>` +
    sorted
      .map(
        (v) =>
          `<option value="${escapeHtml(v.name)}">${escapeHtml(`${v.name} (${v.lang})`)}</option>`
      )
      .join("");
  if (preferred && sorted.some((v) => v.name === preferred)) {
    sel.value = preferred;
  }
}

function renderAiCopilotUi() {
  const cfg = state.ai.config;
  const hasKey = Boolean(state.ai.client?.hasKey?.());
  const vState = state.ai.voiceState || "idle";

  const hdrBtn = el("btn-ai-copilot");
  if (hdrBtn) {
    hdrBtn.textContent = hasKey ? "🎙 AI Copilot ●" : "🎙 AI Copilot ○";
  }

  const badge = el("ai-status-badge");
  if (badge) {
    if (hasKey) {
      badge.textContent = `${cfg.provider === "gemini" ? "GEMINI" : "AI"} · ${cfg.model}`;
      badge.className = "badge badge-live";
    } else {
      badge.textContent = "LOCAL VOICE · LINK GEMINI";
      badge.className = "badge badge-demo";
    }
  }

  const errBox = el("ai-inline-error");
  if (errBox) {
    if (state.ai.lastError) {
      errBox.textContent = state.ai.lastError;
      errBox.classList.remove("hidden");
    } else {
      errBox.classList.add("hidden");
    }
  }

  const bodyEl = el("ai-copilot-body");
  const toggleBtn = el("btn-toggle-ai-card");
  if (bodyEl && toggleBtn) {
    bodyEl.classList.toggle("hidden", Boolean(state.ai.collapsed));
    toggleBtn.setAttribute("aria-expanded", String(!state.ai.collapsed));
    toggleBtn.textContent = state.ai.collapsed ? "▾ Expand" : "▴ Collapse";
  }

  const stage = el("ai-voice-stage");
  const orb = el("ai-voice-orb");
  for (const cls of ["is-idle", "is-listening", "is-thinking", "is-speaking"]) {
    stage?.classList.remove(cls);
    orb?.classList.remove(cls);
  }
  stage?.classList.add(`is-${vState}`);
  orb?.classList.add(`is-${vState}`);

  const stateLbl = el("ai-voice-state-text");
  if (stateLbl) {
    if (vState === "listening") {
      stateLbl.textContent =
        state.ai.mediaRecorder?.state === "recording"
          ? "RECORDING AUDIO · TAP SEND MIC WHEN DONE"
          : "LISTENING · SPEAK NOW...";
    } else if (vState === "thinking") {
      stateLbl.textContent = "THINKING · JARVIS ANALYZING TELEMETRY...";
    } else if (vState === "speaking") {
      stateLbl.textContent = "SPEAKING · TAP STOP OR TALK TO INTERRUPT";
    } else if (!hasKey) {
      stateLbl.textContent = "LOCAL QUANT VOICE READY · LINK GEMINI FOR FULL AI";
    } else if (cfg.voice.handsFree) {
      stateLbl.textContent = `HANDS-FREE ARMED · ${cfg.model.toUpperCase()}`;
    } else {
      stateLbl.textContent = `ONLINE · ${cfg.model.toUpperCase()}`;
    }
  }

  const interimEl = el("ai-interim-transcript");
  if (interimEl) {
    interimEl.textContent =
      state.ai.interimText ||
      (hasKey
        ? "Tap 🎙 Tap to Talk (or 📞 Hands-Free) to speak in English or Türkçe."
        : "Voice briefings work offline now via Local Quant — click ⚙ Link Gemini / AI for full Gemini AI.");
  }

  const talkBtn = el("btn-ai-talk");
  if (talkBtn) {
    const isListening = vState === "listening";
    talkBtn.disabled = state.ai.busy;
    talkBtn.classList.toggle("is-active", isListening);
    talkBtn.textContent = isListening ? "⏹ Send / Stop Mic" : "🎙 Tap to Talk";
  }

  const hfBtn = el("btn-ai-handsfree");
  if (hfBtn) {
    hfBtn.setAttribute("aria-pressed", String(Boolean(cfg.voice.handsFree)));
    hfBtn.classList.toggle("is-active", Boolean(cfg.voice.handsFree));
    hfBtn.textContent = cfg.voice.handsFree ? "📞 Hands-Free ON" : "📞 Hands-Free";
  }

  const stopBtn = el("btn-ai-stop-voice");
  if (stopBtn) {
    const active = vState === "listening" || vState === "speaking" || cfg.voice.handsFree;
    stopBtn.classList.toggle("hidden", !active);
  }

  const autoBtn = el("btn-ai-autospeak");
  if (autoBtn) {
    const on = cfg.voice.autoSpeak !== false;
    autoBtn.setAttribute("aria-pressed", String(on));
    autoBtn.textContent = on ? "🔊 Voice ON" : "🔇 Voice OFF";
  }

  if (el("select-ai-lang")) el("select-ai-lang").value = cfg.voice.language || "auto";
  if (el("select-ai-mic-engine")) el("select-ai-mic-engine").value = cfg.voice.micEngine || "auto";
  if (el("slider-ai-rate")) el("slider-ai-rate").value = String(cfg.voice.rate || 1.05);
  if (el("val-ai-rate")) el("val-ai-rate").textContent = `${safeFloat(cfg.voice.rate, 1.05).toFixed(2)}x`;
  if (el("chk-ai-live-context")) {
    el("chk-ai-live-context").checked = cfg.voice.includeLiveContext !== false;
  }

  const threadEl = el("ai-chat-thread");
  if (threadEl) {
    threadEl.innerHTML = renderAiMessagesHtml(state.ai.messages);
    threadEl.scrollTop = threadEl.scrollHeight;
  }
}

function stopAllVoiceActivity({ endHandsFree = false } = {}) {
  if (state.ai.handsFreeTimer) {
    clearTimeout(state.ai.handsFreeTimer);
    state.ai.handsFreeTimer = null;
  }
  if (state.ai.maxRecordTimer) {
    clearTimeout(state.ai.maxRecordTimer);
    state.ai.maxRecordTimer = null;
  }
  if (state.ai.ttsWatchdogTimer) {
    clearTimeout(state.ai.ttsWatchdogTimer);
    state.ai.ttsWatchdogTimer = null;
  }
  if (state.ai.recognition) {
    try {
      state.ai.recognition._cancelledByUser = true;
      state.ai.recognition.abort();
    } catch {
      // Ignore abort errors
    }
    state.ai.recognition = null;
  }
  if (state.ai.mediaRecorder) {
    try {
      state.ai.mediaRecorder._cancelledByUser = true;
      if (state.ai.mediaRecorder.state === "recording") {
        state.ai.mediaRecorder.stop();
      }
    } catch {
      // Ignore stop errors
    }
    state.ai.mediaRecorder = null;
  }
  if (state.ai.mediaStream) {
    try {
      state.ai.mediaStream.getTracks().forEach((t) => t.stop());
    } catch {
      // Ignore track stop errors
    }
    state.ai.mediaStream = null;
  }
  try {
    globalThis.speechSynthesis?.cancel?.();
  } catch {
    // Ignore synth errors
  }
  if (endHandsFree) {
    state.ai.config.voice.handsFree = false;
    saveAiVoicePrefs();
  }
  state.ai.voiceState = state.ai.busy ? "thinking" : "idle";
  state.ai.interimText = "";
  renderAiCopilotUi();
}

function speakAiText(rawText, { resumeHandsFree = false } = {}) {
  const cleaned = prepareTextForSpeech(rawText);
  if (!cleaned) return;
  const synth = globalThis.speechSynthesis;
  const Utter = globalThis.SpeechSynthesisUtterance;
  if (!synth || !Utter) {
    if (resumeHandsFree && state.ai.config.voice.handsFree && !state.ai.busy) {
      state.ai.handsFreeTimer = setTimeout(() => startVoiceCapture(), 450);
    }
    return;
  }

  try {
    synth.cancel();
    synth.resume?.();
  } catch {
    // Ignore cancel failures
  }

  if (state.ai.ttsWatchdogTimer) {
    clearTimeout(state.ai.ttsWatchdogTimer);
    state.ai.ttsWatchdogTimer = null;
  }

  const lang = detectSpeechLang(cleaned, state.ai.config.voice.language);
  const utter = new Utter(cleaned);
  utter.lang = lang;
  utter.rate = Math.max(0.75, Math.min(1.5, safeFloat(state.ai.config.voice.rate, 1.05)));

  const voices = state.ai.availableVoices?.length ? state.ai.availableVoices : synth.getVoices?.() || [];
  const chosenName = state.ai.config.voice.voiceName || "";
  const exactVoice = chosenName ? voices.find((v) => v.name === chosenName) : null;
  const langPrefix = lang.slice(0, 2).toLowerCase();
  const langVoice = voices.find((v) => String(v.lang || "").toLowerCase().startsWith(langPrefix));
  if (exactVoice) {
    utter.voice = exactVoice;
  } else if (langVoice) {
    utter.voice = langVoice;
  }

  state.ai.voiceState = "speaking";
  state.ai.interimText = cleaned.slice(0, 140);
  renderAiCopilotUi();

  let finished = false;
  const onDone = () => {
    if (finished) return;
    finished = true;
    if (state.ai.ttsWatchdogTimer) {
      clearTimeout(state.ai.ttsWatchdogTimer);
      state.ai.ttsWatchdogTimer = null;
    }
    if (state.ai.voiceState === "speaking") {
      state.ai.voiceState = "idle";
    }
    state.ai.interimText = "";
    renderAiCopilotUi();
    if (resumeHandsFree && state.ai.config.voice.handsFree && !state.ai.busy) {
      state.ai.handsFreeTimer = setTimeout(() => startVoiceCapture(), 450);
    }
  };
  utter.onend = onDone;
  utter.onerror = onDone;
  state.ai.ttsWatchdogTimer = setTimeout(onDone, Math.max(12000, cleaned.length * 110));
  synth.speak(utter);
}

async function startMediaRecorderCapture(noticeText = "") {
  if (state.ai.config.provider !== "gemini" || !state.ai.client?.hasKey?.()) {
    const errMsg =
      "Android WebView / raw mic recording requires a linked Google Gemini API key (or tap Quick Prompts / type below for Local Quant answers).";
    state.ai.config.voice.handsFree = false;
    saveAiVoicePrefs();
    setAiInlineError(errMsg);
    renderAiCopilotUi();
    openAiLinkModal(errMsg);
    return;
  }

  const mediaDevices = globalThis.navigator?.mediaDevices;
  const Recorder = globalThis.MediaRecorder;
  if (!mediaDevices?.getUserMedia || !Recorder) {
    const errMsg = "Microphone MediaRecorder API is unavailable in this browser. Type below or tap a Quick Prompt.";
    setAiInlineError(errMsg);
    renderAiCopilotUi();
    return;
  }

  try {
    setAiInlineError("");
    const stream = await mediaDevices.getUserMedia({ audio: true });
    state.ai.mediaStream = stream;
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
    const chosenMime = candidates.find((m) => Recorder.isTypeSupported?.(m)) || "";
    const recorder = chosenMime ? new Recorder(stream, { mimeType: chosenMime }) : new Recorder(stream);
    state.ai.mediaRecorder = recorder;
    state.ai.audioChunks = [];
    state.ai.voiceState = "listening";
    state.ai.interimText =
      noticeText || "Recording voice for Gemini · Tap ⏹ Send / Stop Mic when finished...";
    renderAiCopilotUi();

    recorder.ondataavailable = (ev) => {
      if (ev?.data && ev.data.size > 0) {
        state.ai.audioChunks.push(ev.data);
      }
    };

    recorder.onstop = () => {
      if (state.ai.maxRecordTimer) {
        clearTimeout(state.ai.maxRecordTimer);
        state.ai.maxRecordTimer = null;
      }
      const cancelled = Boolean(recorder._cancelledByUser);
      const chunks = state.ai.audioChunks.slice();
      state.ai.audioChunks = [];
      state.ai.mediaRecorder = null;
      if (state.ai.mediaStream) {
        state.ai.mediaStream.getTracks().forEach((t) => t.stop());
        state.ai.mediaStream = null;
      }
      if (cancelled || chunks.length === 0) {
        state.ai.voiceState = "idle";
        state.ai.interimText = "";
        renderAiCopilotUi();
        return;
      }
      const mimeType = recorder.mimeType || chosenMime || "audio/webm";
      const blob = new Blob(chunks, { type: mimeType });
      const reader = new FileReader();
      reader.onloadend = () => {
        const resultStr = String(reader.result || "");
        const b64 = resultStr.includes(",") ? resultStr.split(",")[1] : resultStr;
        submitAiTurn({ text: "", audioData: b64, audioMimeType: mimeType, viaVoice: true });
      };
      reader.readAsDataURL(blob);
    };

    recorder.start();
    state.ai.maxRecordTimer = setTimeout(() => {
      if (state.ai.mediaRecorder?.state === "recording") {
        state.ai.mediaRecorder.stop();
      }
    }, 20000);
  } catch (err) {
    state.ai.voiceState = "idle";
    state.ai.interimText = "";
    state.ai.config.voice.handsFree = false;
    saveAiVoicePrefs();
    const errMsg = `Microphone permission failed: ${err?.message || "Permission denied"}. On Android, allow Microphone for T Core in App Settings.`;
    setAiInlineError(errMsg);
    renderAiCopilotUi();
    showBanner(errMsg, "error");
  }
}

async function startVoiceCapture() {
  if (state.ai.busy) return;

  // Toggle stop when user taps Talk button while already capturing
  if (state.ai.voiceState === "listening") {
    if (state.ai.mediaRecorder?.state === "recording") {
      if (state.ai.maxRecordTimer) {
        clearTimeout(state.ai.maxRecordTimer);
        state.ai.maxRecordTimer = null;
      }
      state.ai.mediaRecorder.stop();
      return;
    }
    if (state.ai.recognition) {
      try {
        state.ai.recognition.stop();
      } catch {
        stopAllVoiceActivity({ endHandsFree: false });
      }
      return;
    }
  }

  try {
    globalThis.speechSynthesis?.cancel?.();
  } catch {
    // Ignore synth cancel errors
  }

  const isCapacitor = Boolean(globalThis.Capacitor);
  const SR = getSpeechRecognitionCtor();
  const micEngine = state.ai.config.voice.micEngine || "auto";
  const hasGeminiKey =
    state.ai.config.provider === "gemini" && Boolean(state.ai.client?.hasKey?.());

  // Inside Capacitor Android WebView, webkitSpeechRecognition fails silently or bypasses BridgeWebChromeClient;
  // route auto mode directly to getUserMedia -> Gemini Native Audio when Gemini is linked.
  if (micEngine === "auto" && isCapacitor && hasGeminiKey) {
    await startMediaRecorderCapture("Android App Mic · Recording for Gemini (tap ⏹ Send / Stop Mic when done)...");
    return;
  }

  const useWebSpeech =
    micEngine === "webspeech" ? Boolean(SR) : micEngine === "gemini_audio" ? false : Boolean(SR);

  if (useWebSpeech && SR) {
    const rec = new SR();
    rec.lang = state.ai.config.voice.language === "tr-TR" ? "tr-TR" : "en-US";
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let finalTranscript = "";
    state.ai.recognition = rec;
    state.ai.voiceState = "listening";
    state.ai.interimText = "Listening...";
    setAiInlineError("");
    renderAiCopilotUi();

    rec.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex || 0; i < (ev.results?.length || 0); i += 1) {
        const res = ev.results[i];
        const part = String(res?.[0]?.transcript || "");
        if (res?.isFinal) {
          finalTranscript += `${part} `;
        } else {
          interim += part;
        }
      }
      state.ai.interimText = (finalTranscript + interim).trim() || "Listening...";
      renderAiCopilotUi();
    };

    rec.onerror = (ev) => {
      const code = String(ev?.error || "");
      if (rec._cancelledByUser || code === "aborted") return;
      state.ai.recognition = null;
      state.ai.voiceState = "idle";
      state.ai.interimText = "";

      const canFallbackToAudio =
        hasGeminiKey &&
        micEngine !== "webspeech" &&
        ["network", "service-not-allowed", "audio-capture", "language-not-supported", "not-allowed"].includes(code);

      if (canFallbackToAudio) {
        startMediaRecorderCapture(
          `Web Speech (${code}) unavailable — switched to Gemini Audio recording. Speak now & tap ⏹ Send / Stop Mic.`
        );
        return;
      }

      if (code === "not-allowed" || code === "service-not-allowed") {
        state.ai.config.voice.handsFree = false;
        saveAiVoicePrefs();
      }
      if (code !== "no-speech") {
        const errMsg = `Voice recognition error (${code}). Type below or switch Mic Engine to Gemini Native Audio.`;
        setAiInlineError(errMsg);
        showBanner(errMsg, "error");
      }
      renderAiCopilotUi();
    };

    rec.onend = () => {
      state.ai.recognition = null;
      if (rec._cancelledByUser) return;
      const spoken = (finalTranscript || (state.ai.interimText !== "Listening..." ? state.ai.interimText : "")).trim();
      state.ai.interimText = "";
      if (spoken) {
        submitAiTurn({ text: spoken, viaVoice: true });
      } else {
        state.ai.voiceState = "idle";
        renderAiCopilotUi();
      }
    };

    try {
      rec.start();
    } catch (err) {
      state.ai.recognition = null;
      state.ai.voiceState = "idle";
      renderAiCopilotUi();
      if (hasGeminiKey && micEngine !== "webspeech") {
        await startMediaRecorderCapture("Speech recognition fallback · Recording voice for Gemini...");
      } else {
        const errMsg = `Could not start Speech Recognition (${err?.message || "unsupported"}). Type below or link Gemini.`;
        setAiInlineError(errMsg);
        showBanner(errMsg, "error");
      }
    }
    return;
  }

  await startMediaRecorderCapture();
}

async function submitAiTurn({ text = "", audioData = null, audioMimeType = "audio/webm", viaVoice = false } = {}) {
  const cleanText = String(text || "").trim();
  if (state.ai.busy || (!cleanText && !audioData)) return;

  const tsLabel = formatTimestampTR(new Date().toISOString());
  setAiInlineError("");
  state.ai.messages.push({
    role: "user",
    text: cleanText || "🎙 [Voice Audio Message]",
    tsLabel,
  });
  state.ai.messages = state.ai.messages.slice(-24);
  state.ai.busy = true;
  state.ai.voiceState = "thinking";
  state.ai.interimText = "Analyzing live portfolio telemetry...";
  renderAiCopilotUi();

  const attributed = attributePositions(state.positions, state.orders);
  const eq = safeFloat(state.account?.equity, 100000);
  const snapshot = {
    mode: state.mode,
    activeAccount: state.activeAccount,
    account: state.account,
    attributedPositions: attributed,
    orders: state.orders,
    riskConfig: state.riskConfig,
    circuitBreaker: checkCircuitBreaker({
      account: state.account,
      maxDailyLossPct: state.riskConfig.maxDailyLossPct,
    }),
    portfolioHeat: computeLivePortfolioHeat({ attributedPositions: attributed, equity: eq }),
    publicData: state.publicData,
  };

  if (!state.ai.client?.hasKey?.()) {
    state.ai.busy = false;
    state.ai.voiceState = "idle";
    state.ai.interimText = "";
    if (audioData) {
      const errMsg =
        "Voice audio recording requires a linked Gemini API key (text & Web Speech work offline in Local Quant mode). Click ⚙ Link Gemini / AI.";
      state.ai.messages.push({ role: "error", text: errMsg, tsLabel });
      setAiInlineError(errMsg);
      renderAiCopilotUi();
      openAiLinkModal(errMsg);
      return;
    }

    const localText = buildLocalQuantReply(cleanText || "briefing", snapshot, {
      language: state.ai.config.voice.language || "auto",
    });
    state.ai.messages.push({
      role: "assistant",
      text: localText,
      model: "LOCAL QUANT",
      tsLabel,
    });
    state.ai.messages = state.ai.messages.slice(-24);
    renderAiCopilotUi();
    if (viaVoice || state.ai.config.voice.autoSpeak) {
      speakAiText(localText, { resumeHandsFree: Boolean(state.ai.config.voice.handsFree) });
    }
    return;
  }

  try {
    const ctxSummary = buildHudContextSummary(snapshot);
    const voiceMode = Boolean(
      viaVoice || state.ai.config.voice.handsFree || state.ai.config.voice.autoSpeak
    );
    const systemPrompt = buildSystemInstruction(ctxSummary, {
      voiceMode,
      language: state.ai.config.voice.language || "auto",
      controlUnlocked: controlGuard.isUnlocked(),
      includeLiveContext: state.ai.config.voice.includeLiveContext !== false,
    });

    const apiMessages = state.ai.messages.slice(0, -1).filter((m) => m.role !== "error");
    apiMessages.push({
      role: "user",
      text:
        cleanText ||
        (audioData
          ? "Listen to my spoken voice question and respond directly."
          : "Provide a brief update."),
    });

    const reply = await state.ai.client.sendMessage({
      messages: apiMessages,
      systemPrompt,
      audioData,
      audioMimeType,
    });

    if (reply.fallbackFrom && reply.model && reply.model !== state.ai.config.model) {
      state.ai.config.model = reply.model;
      saveAiVoicePrefs();
      syncAiClientFromConfig();
    }

    state.ai.messages.push({
      role: "assistant",
      text: reply.text,
      model: reply.model,
      fallbackFrom: reply.fallbackFrom || "",
      tsLabel: formatTimestampTR(new Date().toISOString()),
    });
    state.ai.messages = state.ai.messages.slice(-24);
    recordAudit("ai_query", state.activeAccount.toUpperCase(), "ok", `${reply.provider}:${reply.model}`);
    state.ai.busy = false;
    state.ai.voiceState = "idle";
    state.ai.interimText = "";
    renderAiCopilotUi();

    if (viaVoice || state.ai.config.voice.autoSpeak) {
      speakAiText(reply.text, { resumeHandsFree: Boolean(state.ai.config.voice.handsFree) });
    }
  } catch (err) {
    const errMsg = err?.message || "AI Copilot request failed.";
    if (err?.status === 401 || err?.status === 403 || err?.code === "MISSING_KEY") {
      state.ai.config.voice.handsFree = false;
      saveAiVoicePrefs();
    }
    state.ai.busy = false;
    state.ai.voiceState = "idle";
    state.ai.interimText = "";
    state.ai.messages.push({
      role: "error",
      text: errMsg,
      tsLabel: formatTimestampTR(new Date().toISOString()),
    });
    state.ai.messages = state.ai.messages.slice(-24);
    setAiInlineError(errMsg);
    renderAiCopilotUi();
    showBanner(errMsg, "error");
  }
}

function initAiCopilot() {
  state.ai.config = loadAiConfig(globalThis.localStorage, globalThis.sessionStorage);
  syncAiClientFromConfig();
  populateTtsVoices();
  if (globalThis.speechSynthesis) {
    globalThis.speechSynthesis.onvoiceschanged = populateTtsVoices;
  }
  renderAiCopilotUi();
}

function openGithubSyncModal(hintMsg = "") {
  const modal = el("modal-github-sync");
  const inp = el("input-github-pat");
  const sessChk = el("chk-pat-session-only");
  const errEl = el("github-sync-error");
  if (!modal) return;
  if (inp) inp.value = loadGithubPat(globalThis.localStorage, globalThis.sessionStorage);
  if (sessChk) sessChk.checked = Boolean(state.patSessionOnly);
  if (errEl) {
    if (hintMsg) {
      errEl.textContent = hintMsg;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
  }
  modal.classList.remove("hidden");
}

function closeGithubSyncModal() {
  el("modal-github-sync")?.classList.add("hidden");
}

function openEditSltpModal(symbol) {
  const attributed = attributePositions(state.positions, state.orders);
  const pos = attributed.find((p) => normalizeSymbolKey(p.symbol) === normalizeSymbolKey(symbol));
  if (!pos) return;
  state.editingSltpPos = pos;

  if (el("sltp-symbol-label")) el("sltp-symbol-label").textContent = pos.symbol;
  if (el("sltp-current-info")) {
    el("sltp-current-info").textContent = `Qty: ${formatQty(pos.qty)} · Current: ${formatCurrency(pos.currentPrice)} · Cur SL: ${pos.stopPrice ? formatCurrency(pos.stopPrice) : "None"} · Cur TP: ${pos.tpPrice ? formatCurrency(pos.tpPrice) : "None"}`;
  }
  if (el("input-sltp-stop")) el("input-sltp-stop").value = pos.stopPrice ? String(pos.stopPrice) : "";
  if (el("input-sltp-tp")) el("input-sltp-tp").value = pos.tpPrice ? String(pos.tpPrice) : "";
  el("modal-edit-sltp")?.classList.remove("hidden");
}

function closeEditSltpModal() {
  el("modal-edit-sltp")?.classList.add("hidden");
  state.editingSltpPos = null;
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

const THEME_CYCLE = ["blood", "contrast", "light"];
const THEME_LABELS = {
  blood: "Theme: Blood",
  contrast: "Theme: Contrast",
  light: "Theme: Light",
};

function applyTheme(theme) {
  const clean = THEME_CYCLE.includes(theme) ? theme : "blood";
  state.theme = clean;
  if (typeof document !== "undefined") {
    if (clean === "blood") {
      document.documentElement.removeAttribute("data-theme");
    } else {
      document.documentElement.setAttribute("data-theme", clean);
    }
  }
  const btn = el("btn-theme-cycle");
  if (btn) btn.textContent = THEME_LABELS[clean] || "Theme: Blood";
}

function applyCompactMode(enabled) {
  state.compactMode = Boolean(enabled);
  if (typeof document !== "undefined") {
    document.body.classList.toggle("compact-mode", state.compactMode);
  }
  const btn = el("btn-compact-mode");
  if (btn) {
    btn.setAttribute("aria-pressed", String(state.compactMode));
    btn.textContent = state.compactMode ? "Full View" : "Summary";
  }
}

function recordAudit(action, symbol = "—", status = "ok", detail = "") {
  state.auditLog = appendAuditEntry(globalThis.localStorage, {
    account: state.activeAccount,
    action,
    symbol,
    status,
    detail,
  });
}

function downloadTextFile(filename, content, mime = "text/plain;charset=utf-8") {
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    showBanner("Browser prevented file download.", "error");
  }
}

function renderAuditModal() {
  const box = el("audit-log-container");
  if (!box) return;
  const rows = state.auditLog || [];
  if (!rows.length) {
    box.innerHTML = `<div class="empty-state">No HUD actions recorded yet. Every order, flatten, SL/TP edit, and GitHub push is logged here.</div>`;
    return;
  }
  const trs = rows
    .map(
      (r) => `
      <tr>
        <td class="mono muted">${escapeHtml(formatTimestampTR(r.ts))}</td>
        <td class="mono"><strong>${escapeHtml(r.account || "MAIN")}</strong></td>
        <td class="mono">${escapeHtml(r.action || "—")}</td>
        <td class="mono">${escapeHtml(r.symbol || "—")}</td>
        <td class="mono ${r.status === "error" ? "neg" : "pos"}">${escapeHtml(r.status || "ok")}</td>
        <td class="mono muted">${escapeHtml(r.detail || "")}</td>
      </tr>
    `
    )
    .join("");
  box.innerHTML = `
    <table class="data-table audit-table">
      <thead>
        <tr>
          <th>Time (TR)</th>
          <th>Acct</th>
          <th>Action</th>
          <th>Symbol</th>
          <th>Status</th>
          <th>Detail</th>
        </tr>
      </thead>
      <tbody>${trs}</tbody>
    </table>
  `;
}

function openAuditModal() {
  state.auditLog = loadAuditLog(globalThis.localStorage);
  renderAuditModal();
  el("modal-audit-log")?.classList.remove("hidden");
}

function closeAuditModal() {
  el("modal-audit-log")?.classList.add("hidden");
}

function openAlertRulesModal() {
  const r = state.alertRules || {};
  if (el("chk-rule-fill")) el("chk-rule-fill").checked = r.fill !== false;
  if (el("chk-rule-stop")) el("chk-rule-stop").checked = r.stopHit !== false;
  if (el("chk-rule-heartbeat")) el("chk-rule-heartbeat").checked = r.heartbeatFail !== false;
  if (el("input-rule-drawdown")) el("input-rule-drawdown").value = String(safeFloat(r.drawdownPct, 2.5));
  el("modal-alert-rules")?.classList.remove("hidden");
}

function closeAlertRulesModal() {
  el("modal-alert-rules")?.classList.add("hidden");
}

function openTradeNoteModal(tradeId, summaryText = "") {
  state.editingTradeId = String(tradeId || "");
  if (!state.editingTradeId) return;
  if (el("trade-note-summary")) el("trade-note-summary").textContent = summaryText || state.editingTradeId;
  if (el("input-trade-note")) el("input-trade-note").value = state.tradeNotes?.[state.editingTradeId] || "";
  el("modal-trade-note")?.classList.remove("hidden");
  el("input-trade-note")?.focus();
}

function closeTradeNoteModal() {
  el("modal-trade-note")?.classList.add("hidden");
  state.editingTradeId = null;
}

function renderRiskDashboard() {
  const box = el("risk-dashboard-container");
  if (!box) return;
  const eq = safeFloat(state.account?.equity, 100000);
  const attributed = attributePositions(state.positions, state.orders);
  const heat = computeLivePortfolioHeat({
    attributedPositions: attributed,
    equity: eq,
  });
  const secMap = state.publicData.evidence?.portfolio_risk?.sector_map || {};
  const sectorExposure = computeSectorExposure({
    positions: state.positions,
    equity: eq,
    sectorMap: secMap,
  });
  const maxHeat = safeFloat(state.riskConfig.maxPortfolioHeatPct, 6.0);
  const badge = el("risk-evidence-badge");
  if (badge) {
    badge.textContent = `HEAT ${heat.heatPct.toFixed(1)}% / ${maxHeat > 0 ? `${maxHeat}% CAP` : "UNLIM"}`;
    badge.className = `badge ${maxHeat > 0 && heat.heatPct >= maxHeat ? "badge-neg" : "badge-neutral"}`;
  }
  box.innerHTML = renderRiskDashboardHtml({
    heat,
    sectorExposure,
    evidence: state.publicData.evidence,
    maxHeatPct: maxHeat,
  });
}

function renderEvidenceSuite() {
  const ev = state.publicData.evidence;
  const srcBadge = el("evidence-source-badge");
  if (srcBadge) {
    srcBadge.textContent = ev
      ? `${String(ev.data_source || "live").toUpperCase()} · ${formatTimestampTR(ev.updated_at)}`
      : "NO EVIDENCE.JSON";
  }

  const tabs = ["performance", "walkforward", "calibration", "research", "journal"];
  const curTab = tabs.includes(state.evidenceTab) ? state.evidenceTab : "performance";
  for (const t of tabs) {
    el(`evidence-tab-${t}`)?.classList.toggle("hidden", t !== curTab);
  }
  el("wf-strategy-toggle")?.classList.toggle("hidden", curTab !== "walkforward");

  if (curTab === "performance" && el("evidence-tab-performance")) {
    el("evidence-tab-performance").innerHTML = renderSleevePerformanceHtml(ev);
  } else if (curTab === "walkforward" && el("evidence-tab-walkforward")) {
    el("evidence-tab-walkforward").innerHTML = renderWalkForwardHeatmapHtml(ev, state.wfStrategy);
  } else if (curTab === "calibration" && el("evidence-tab-calibration")) {
    el("evidence-tab-calibration").innerHTML = renderCalibrationHtml(ev);
  } else if (curTab === "research" && el("evidence-tab-research")) {
    el("evidence-tab-research").innerHTML = renderResearchLibraryHtml(ev);
  } else if (curTab === "journal" && el("evidence-tab-journal")) {
    const closed = pairClosedTradesForJournal(state.orders);
    el("evidence-tab-journal").innerHTML = renderTradeJournalHtml(closed, state.tradeNotes);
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

  // Restore saved GitHub PAT, sound preference, theme, compact view, alert rules, audit log & trade notes
  try {
    state.patSessionOnly =
      String(globalThis.localStorage?.getItem(STORAGE_KEYS.githubPatSessionOnly) || "0") === "1";
  } catch {
    state.patSessionOnly = false;
  }
  state.githubClient = new GitHubActionsClient({
    token: loadGithubPat(globalThis.localStorage, globalThis.sessionStorage),
  });
  state.soundAlerts = loadSoundAlerts(globalThis.localStorage);
  state.theme = loadTheme(globalThis.localStorage);
  state.compactMode = loadCompactMode(globalThis.localStorage);
  state.alertRules = loadAlertRules(globalThis.localStorage);
  state.auditLog = loadAuditLog(globalThis.localStorage);
  state.tradeNotes = loadTradeNotes(globalThis.localStorage);

  applyTheme(state.theme);
  applyCompactMode(state.compactMode);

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
  initAiCopilot();
  updateDualClock();
  state.clockTimer = setInterval(updateDualClock, 1000);

  updateModeAndControlUi();
  renderRiskPressurePanel();
  renderHoldCryptoButtons();
  renderBotOrchestration();
  renderRiskDashboard();
  renderEvidenceSuite();
  loadPublicSnapshots();
  refreshPortfolioData();
  loadLiveChartBars({ force: true });
  refreshGitHubHeartbeats();
  schedulePolling();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
