/**
 * Pure zero-DOM HTML/SVG renderers for T Core Evidence Suite, Calibration Report,
 * Walk-Forward Heatmaps, Live Risk Dashboard, and Closed Trade Journal.
 */

import {
  escapeHtml,
  formatCurrency,
  formatQty,
  formatSignedCurrency,
  formatSignedPercent,
  formatTimestampTR,
  safeFloat,
} from "./state.js?v=20261217j";
import { renderBotBadge } from "./ui.js?v=20261217j";

const CURVE_META = [
  { key: "combined", group: "sleeves", label: "Combined Multi-Sleeve", color: "#fbbf24", width: 2.3 },
  { key: "donchian", group: "sleeves", label: "Donchian 20/10", color: "#38bdf8", width: 1.8 },
  { key: "mean_reversion", group: "sleeves", label: "MeanRev RSI(2)", color: "#a855f7", width: 1.8 },
  { key: "crypto_turnover", group: "sleeves", label: "Crypto Turnover", color: "#10b981", width: 1.8 },
  { key: "spy_bh", group: "benchmarks", label: "SPY B&H", color: "#94a3b8", width: 1.4, dash: "4 3" },
  { key: "btc_bh", group: "benchmarks", label: "BTC B&H", color: "#fb7185", width: 1.4, dash: "4 3" },
];

export function renderSleevePerformanceSvg(evidence, { width = 880, height = 240 } = {}) {
  const series = [];
  for (const spec of CURVE_META) {
    const curve = evidence?.[spec.group]?.[spec.key]?.nav_curve;
    if (Array.isArray(curve) && curve.length >= 2) {
      series.push({ ...spec, points: curve });
    }
  }
  if (!series.length) {
    return `<div class="empty-state">No historical backtest curve available yet (evidence.json missing).</div>`;
  }

  const pad = { top: 16, right: 64, bottom: 24, left: 16 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  let minV = Infinity;
  let maxV = -Infinity;
  let maxLen = 2;
  for (const s of series) {
    if (s.points.length > maxLen) maxLen = s.points.length;
    for (const pt of s.points) {
      const v = safeFloat(pt?.nav, 100);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }
  const span = Math.max(maxV - minV, 5);
  const yMin = minV - span * 0.08;
  const yMax = maxV + span * 0.08;
  const yOf = (v) => pad.top + plotH - ((v - yMin) / Math.max(yMax - yMin, 1e-6)) * plotH;

  let gridSvg = "";
  for (let i = 0; i <= 4; i += 1) {
    const val = yMin + ((yMax - yMin) * i) / 4;
    const y = yOf(val).toFixed(1);
    gridSvg += `<line x1="${pad.left}" y1="${y}" x2="${pad.left + plotW}" y2="${y}" stroke="rgba(255,255,255,0.08)" stroke-dasharray="3 3" />`;
    gridSvg += `<text x="${pad.left + plotW + 6}" y="${Number(y) + 3}" fill="#a88c94" font-size="10" font-family="ui-monospace, monospace">${val.toFixed(0)}</text>`;
  }

  const baselineY = yOf(100);
  if (baselineY >= pad.top && baselineY <= pad.top + plotH) {
    gridSvg += `<line x1="${pad.left}" y1="${baselineY.toFixed(1)}" x2="${pad.left + plotW}" y2="${baselineY.toFixed(1)}" stroke="rgba(255,255,255,0.2)" stroke-dasharray="2 4" />`;
  }

  let pathsSvg = "";
  for (const s of series) {
    const pts = s.points
      .map((pt, idx) => {
        const x = pad.left + (idx / Math.max(s.points.length - 1, 1)) * plotW;
        const y = yOf(safeFloat(pt?.nav, 100));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    const dashAttr = s.dash ? ` stroke-dasharray="${s.dash}"` : "";
    pathsSvg += `<polyline fill="none" stroke="${s.color}" stroke-width="${s.width}"${dashAttr} points="${pts}" />`;
  }

  const firstDates = series[0].points;
  const startDt = firstDates[0]?.t || "";
  const endDt = firstDates[firstDates.length - 1]?.t || "";
  const legendHtml = series
    .map(
      (s) =>
        `<span class="ev-legend-item"><i style="background:${s.color};"></i>${escapeHtml(s.label)}</span>`
    )
    .join("");

  return `
    <div class="ev-legend-row">${legendHtml}</div>
    <svg class="equity-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Normalized backtest sleeve vs benchmark curves">
      <rect x="0" y="0" width="${width}" height="${height}" fill="rgba(12,7,11,0.72)" rx="10" />
      ${gridSvg}
      ${pathsSvg}
      <text x="${pad.left}" y="${height - 6}" fill="#8f727b" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(startDt)}</text>
      <text x="${pad.left + plotW}" y="${height - 6}" text-anchor="end" fill="#8f727b" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(endDt)}</text>
    </svg>
  `;
}

export function renderSleevePerformanceHtml(evidence) {
  if (!evidence) {
    return `<div class="empty-state">Loading walk-forward backtest &amp; benchmark metrics...</div>`;
  }
  const chartSvg = renderSleevePerformanceSvg(evidence);
  const rows = [];
  for (const spec of CURVE_META) {
    const obj = evidence?.[spec.group]?.[spec.key];
    if (!obj) continue;
    const m = obj.metrics || {};
    const ret = safeFloat(m.total_return_pct, 0);
    const sr = safeFloat(m.sharpe, 0);
    rows.push(`
      <tr>
        <td><strong style="color:${spec.color};">${escapeHtml(obj.label || spec.label)}</strong></td>
        <td class="num mono ${ret >= 0 ? "pos" : "neg"}">${escapeHtml(formatSignedPercent(ret))}</td>
        <td class="num mono">${escapeHtml(formatSignedPercent(safeFloat(m.cagr_pct, 0)))}</td>
        <td class="num mono neg">-${safeFloat(m.max_drawdown_pct, 0).toFixed(2)}%</td>
        <td class="num mono ${sr >= 1 ? "pos" : sr < 0 ? "neg" : ""}">${sr.toFixed(2)}</td>
        <td class="num mono">${safeFloat(m.sortino, 0).toFixed(2)}</td>
        <td class="num mono">${safeFloat(m.calmar, 0).toFixed(2)}</td>
        <td class="num mono">${safeFloat(m.win_rate_pct, 0).toFixed(1)}%</td>
        <td class="num mono">${safeFloat(m.expectancy_r, 0).toFixed(2)}R</td>
        <td class="num mono">${safeFloat(m.profit_factor, 0).toFixed(2)}</td>
        <td class="num mono">${safeFloat(m.sqn, 0).toFixed(2)}</td>
        <td class="num mono muted">${safeFloat(m.sharpe_t_stat, 0).toFixed(2)}</td>
        <td class="num mono">${(safeFloat(m.deflated_sharpe, 0.5) * 100).toFixed(0)}%</td>
      </tr>
    `);
  }

  return `
    ${chartSvg}
    <div class="table-wrap" style="margin-top:10px;">
      <table class="data-table">
        <thead>
          <tr>
            <th>Sleeve / Benchmark</th>
            <th class="num">Return</th>
            <th class="num">CAGR</th>
            <th class="num">Max DD</th>
            <th class="num">Sharpe</th>
            <th class="num">Sortino</th>
            <th class="num">Calmar</th>
            <th class="num">Win %</th>
            <th class="num">Exp R</th>
            <th class="num">PF</th>
            <th class="num">SQN</th>
            <th class="num">t-stat</th>
            <th class="num">DSR</th>
          </tr>
        </thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </div>
  `;
}

export function renderWalkForwardHeatmapHtml(evidence, strategy = "donchian") {
  const cleanStrat = strategy === "mean_reversion" ? "mean_reversion" : "donchian";
  const hm = evidence?.heatmaps?.[cleanStrat];
  const wf = evidence?.walk_forward?.[cleanStrat] || [];
  if (!hm && !wf.length) {
    return `<div class="empty-state">No walk-forward / parameter heatmap data loaded yet.</div>`;
  }

  let heatmapHtml = "";
  if (hm && Array.isArray(hm.cells) && hm.cells.length > 0) {
    const cellMap = new Map(hm.cells.map((c) => [`${c.row}|${c.col}`, c]));
    const cols = hm.cols || [];
    const rows = hm.rows || [];
    const headerCells = cols.map((c) => `<th class="num">${escapeHtml(c)}</th>`).join("");
    const bodyRows = rows
      .map((r) => {
        const tds = cols
          .map((c) => {
            const cell = cellMap.get(`${r}|${c}`);
            if (!cell) return `<td class="num muted">—</td>`;
            const sr = safeFloat(cell.sharpe, 0);
            const cls =
              sr >= 1.2
                ? "hm-cell-hi"
                : sr >= 0.4
                ? "hm-cell-mid"
                : sr >= 0
                ? "hm-cell-flat"
                : "hm-cell-neg";
            return `
              <td class="num mono ${cls}">
                <div><strong>${sr.toFixed(2)}</strong></div>
                <div class="hm-sub">${escapeHtml(formatSignedPercent(cell.total_return_pct, 1))} · ${cell.n_trades}t</div>
              </td>
            `;
          })
          .join("");
        return `<tr><td class="mono"><strong>${escapeHtml(r)}</strong></td>${tds}</tr>`;
      })
      .join("");

    heatmapHtml = `
      <div class="ev-subhead">
        <span>Parameter Sensitivity Heatmap (Sharpe / Return / Trades · ${hm.n_trials || hm.cells.length} trials checked for DSR)</span>
      </div>
      <div class="table-wrap">
        <table class="data-table hm-table">
          <thead><tr><th>Param</th>${headerCells}</tr></thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
    `;
  }

  const wfRows = wf
    .map((w) => {
      const testSr = safeFloat(w.test_sharpe, 0);
      const testRet = safeFloat(w.test_return_pct, 0);
      return `
        <tr>
          <td class="mono">#${w.window}</td>
          <td class="mono">${escapeHtml(w.test_start)} → ${escapeHtml(w.test_end)}</td>
          <td class="mono"><span class="badge badge-neutral">${escapeHtml(w.selected)}</span></td>
          <td class="num mono">${safeFloat(w.train_sharpe, 0).toFixed(2)}</td>
          <td class="num mono ${testSr >= 0.5 ? "pos" : testSr < 0 ? "neg" : ""}">${testSr.toFixed(2)}</td>
          <td class="num mono ${testRet >= 0 ? "pos" : "neg"}">${escapeHtml(formatSignedPercent(testRet))}</td>
          <td class="num mono neg">-${safeFloat(w.test_max_dd_pct, 0).toFixed(1)}%</td>
          <td class="num mono">${safeFloat(w.test_win_rate_pct, 0).toFixed(1)}%</td>
        </tr>
      `;
    })
    .join("");

  const wfHtml = `
    <div class="ev-subhead" style="margin-top:12px;">
      <span>Walk-Forward Out-of-Sample Windows (Parameters fitted strictly on prior Train window)</span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Win</th>
            <th>OOS Period</th>
            <th>Selected</th>
            <th class="num">Train SR</th>
            <th class="num">OOS SR</th>
            <th class="num">OOS Return</th>
            <th class="num">OOS MaxDD</th>
            <th class="num">Win %</th>
          </tr>
        </thead>
        <tbody>${wfRows || `<tr><td colspan="8" class="empty-state">Insufficient history for walk-forward splits.</td></tr>`}</tbody>
      </table>
    </div>
  `;

  return `${heatmapHtml}${wfHtml}`;
}

export function renderCalibrationChartSvg(calibration, { width = 560, height = 240 } = {}) {
  const pad = { top: 18, right: 20, bottom: 28, left: 40 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const xOf = (p) => pad.left + Math.max(0, Math.min(1, p)) * plotW;
  const yOf = (y) => pad.top + plotH - Math.max(0, Math.min(1, y)) * plotH;

  let grid = `<line x1="${xOf(0)}" y1="${yOf(0)}" x2="${xOf(1)}" y2="${yOf(1)}" stroke="rgba(255,255,255,0.35)" stroke-dasharray="4 4" stroke-width="1.2" />`;
  for (const tick of [0.2, 0.4, 0.6, 0.8]) {
    const x = xOf(tick).toFixed(1);
    const y = yOf(tick).toFixed(1);
    grid += `<line x1="${pad.left}" y1="${y}" x2="${pad.left + plotW}" y2="${y}" stroke="rgba(255,255,255,0.06)" />`;
    grid += `<text x="${pad.left - 6}" y="${Number(y) + 3}" text-anchor="end" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${Math.round(tick * 100)}%</text>`;
    grid += `<text x="${x}" y="${height - 8}" text-anchor="middle" fill="#94a3b8" font-size="9" font-family="ui-monospace, monospace">${Math.round(tick * 100)}%</text>`;
  }

  const curves = [
    { key: "reliability_raw", label: "Raw Ensemble", color: "#94a3b8" },
    { key: "reliability_kalman", label: "Kalman Logit", color: "#fbbf24" },
    { key: "reliability_platt", label: "Platt Calibrated", color: "#10b981" },
  ];

  let linesSvg = "";
  for (const c of curves) {
    const buckets = calibration?.[c.key];
    if (!Array.isArray(buckets) || !buckets.length) continue;
    const pts = buckets
      .map((b) => `${xOf(safeFloat(b.pred_mean, 0.5)).toFixed(1)},${yOf(safeFloat(b.actual_rate, 0.5)).toFixed(1)}`)
      .join(" ");
    linesSvg += `<polyline fill="none" stroke="${c.color}" stroke-width="2" points="${pts}" />`;
    for (const b of buckets) {
      linesSvg += `<circle cx="${xOf(safeFloat(b.pred_mean, 0.5)).toFixed(1)}" cy="${yOf(safeFloat(b.actual_rate, 0.5)).toFixed(1)}" r="3.4" fill="${c.color}" />`;
    }
  }

  return `
    <svg class="equity-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Probability calibration reliability curve">
      <rect x="0" y="0" width="${width}" height="${height}" fill="rgba(12,7,11,0.72)" rx="10" />
      ${grid}
      ${linesSvg}
      <text x="${pad.left + plotW / 2}" y="${height - 2}" text-anchor="middle" fill="#cbd5e1" font-size="9">Predicted Win Probability p (dashed = perfect 45° calibration)</text>
    </svg>
  `;
}

export function renderCalibrationHtml(evidence) {
  const cal = evidence?.calibration;
  if (!cal || !cal.sample_count) {
    return `<div class="empty-state">No out-of-sample probability calibration data available yet.</div>`;
  }
  const kalMle = cal.kalman_mle || {};
  const platt = cal.platt_params || {};
  const chart = renderCalibrationChartSvg(cal);
  const buckets = Array.isArray(cal.reliability_kalman) ? cal.reliability_kalman : [];
  const rows = buckets
    .map(
      (b) => `
        <tr>
          <td class="mono">${escapeHtml(b.bucket)}</td>
          <td class="num mono">${b.count}</td>
          <td class="num mono">${(safeFloat(b.pred_mean, 0) * 100).toFixed(1)}%</td>
          <td class="num mono ${safeFloat(b.actual_rate, 0) >= 0.5 ? "pos" : "neg"}">${(safeFloat(b.actual_rate, 0) * 100).toFixed(1)}%</td>
        </tr>
      `
    )
    .join("");

  return `
    <div class="risk-kpi-grid" style="margin-bottom:10px;">
      <div class="guardrail-field">
        <span>Brier Score (Lower Better · 0.25=Coin)</span>
        <strong class="mono">Raw ${safeFloat(cal.raw_brier, 0.25).toFixed(4)} → Kal ${safeFloat(cal.kalman_brier, 0.25).toFixed(4)} → Platt <span class="pos">${safeFloat(cal.platt_brier, 0.25).toFixed(4)}</span></strong>
      </div>
      <div class="guardrail-field">
        <span>OOS Log Loss (Baseline ${safeFloat(cal.base_rate, 0.5).toFixed(2)})</span>
        <strong class="mono">Raw ${safeFloat(cal.raw_log_loss, 0.69).toFixed(4)} → Platt ${safeFloat(cal.platt_log_loss, 0.69).toFixed(4)}</strong>
      </div>
      <div class="guardrail-field">
        <span>Kalman MLE &amp; Platt Fit (OOS N=${cal.oos_count})</span>
        <strong class="mono">Q=${safeFloat(kalMle.q, 0.06)} R=${safeFloat(kalMle.r, 0.30)} · Platt (a=${safeFloat(platt.a, 1).toFixed(2)}, b=${safeFloat(platt.b, 0).toFixed(2)})</strong>
      </div>
    </div>
    <div class="cal-split-grid">
      <div>${chart}</div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Kalman Bucket</th><th class="num">N</th><th class="num">Pred p</th><th class="num">Actual Win%</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="4" class="empty-state">Insufficient calibration buckets.</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;
}

export function renderRiskDashboardHtml({
  heat = {},
  sectorExposure = [],
  evidence = null,
  maxHeatPct = 6.0,
} = {}) {
  const hPct = safeFloat(heat?.heatPct, 0);
  const hUsd = safeFloat(heat?.totalRiskUsd, 0);
  const stopUsd = safeFloat(heat?.whatIfAllStopsHitUsd, 0);
  const stopPct = safeFloat(heat?.whatIfAllStopsHitPct, 0);
  const capPct = maxHeatPct > 0 ? maxHeatPct : 6.0;
  const combM = evidence?.sleeves?.combined?.metrics || {};
  const lwCov = evidence?.portfolio_risk?.correlation || {};

  const heatCls = hPct >= capPct ? "neg" : hPct >= capPct * 0.7 ? "" : "pos";

  const secHtml = sectorExposure.length
    ? sectorExposure
        .slice(0, 8)
        .map(
          (s) => `
            <div class="sector-bar-row">
              <span class="mono">${escapeHtml(s.sector)}</span>
              <div class="sector-track"><div class="sector-fill" style="width:${Math.min(100, s.pctEq).toFixed(1)}%"></div></div>
              <span class="mono num">${formatCurrency(s.value, 0)} (${s.pctEq.toFixed(1)}%)</span>
            </div>
          `
        )
        .join("")
    : `<div class="empty-state">No open positions to classify by sector/crypto.</div>`;

  let corrHtml = `<div class="empty-state">Correlation matrix will load with evidence snapshot.</div>`;
  const syms = lwCov.symbols || [];
  const mat = lwCov.corr || [];
  if (syms.length >= 2 && mat.length === syms.length) {
    const head = syms.map((s) => `<th class="num">${escapeHtml(s.replace("-USD", ""))}</th>`).join("");
    const body = syms
      .map((s, i) => {
        const tds = mat[i]
          .map((val, j) => {
            const v = safeFloat(val, 0);
            const cls =
              i === j
                ? "hm-cell-flat"
                : v >= 0.7
                ? "hm-cell-neg"
                : v <= -0.2
                ? "hm-cell-hi"
                : "";
            return `<td class="num mono ${cls}">${v.toFixed(2)}</td>`;
          })
          .join("");
        return `<tr><td class="mono"><strong>${escapeHtml(s.replace("-USD", ""))}</strong></td>${tds}</tr>`;
      })
      .join("");
    corrHtml = `
      <div class="table-wrap">
        <table class="data-table corr-table">
          <thead><tr><th>Corr</th>${head}</tr></thead>
          <tbody>${body}</tbody>
        </table>
      </div>
    `;
  }

  return `
    <div class="risk-kpi-grid">
      <div class="guardrail-field">
        <span>Portfolio Heat (Open Risk / Equity)</span>
        <strong class="mono ${heatCls}">${hPct.toFixed(2)}% (${formatCurrency(hUsd, 0)}) · Cap ${capPct}%</strong>
      </div>
      <div class="guardrail-field">
        <span>What If All Stops Hit Now</span>
        <strong class="mono neg">-${formatCurrency(stopUsd, 0)} (-${stopPct.toFixed(2)}% Eq) · ${heat.stoppedCount || 0} stopped / ${heat.unstoppedCount || 0} unstopped</strong>
      </div>
      <div class="guardrail-field">
        <span>Historical 95% VaR / CVaR (Daily)</span>
        <strong class="mono neg">-${safeFloat(combM.var_95_pct, 0).toFixed(2)}% VaR · -${safeFloat(combM.cvar_95_pct, 0).toFixed(2)}% CVaR</strong>
      </div>
      <div class="guardrail-field">
        <span>Ledoit-Wolf Shrinkage Vol (λ=${safeFloat(lwCov.shrinkage, 0).toFixed(2)})</span>
        <strong class="mono">${safeFloat(lwCov.portfolio_vol_ann_pct, 0).toFixed(1)}% Ann. Basket Vol</strong>
      </div>
    </div>

    <div class="risk-lower-grid">
      <div>
        <div class="ev-subhead"><span>Live Sector &amp; Crypto Exposure</span></div>
        <div class="sector-bars-list">${secHtml}</div>
      </div>
      <div>
        <div class="ev-subhead"><span>Ledoit-Wolf Correlation Matrix (Red ≥ 0.70 clustered bets)</span></div>
        ${corrHtml}
      </div>
    </div>
  `;
}

export function renderTradeJournalHtml(closedTrades = [], notesMap = {}) {
  if (!Array.isArray(closedTrades) || !closedTrades.length) {
    return `<div class="empty-state">No closed round-trip trades found in recent order history yet.</div>`;
  }

  const rows = closedTrades
    .slice(0, 40)
    .map((t) => {
      const note = notesMap?.[t.id] || "";
      const pnlCls = t.pnlUsd >= 0 ? "pos" : "neg";
      return `
        <tr>
          <td class="mono"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(t.symbol)}"><strong>${escapeHtml(t.symbol)}</strong></button></td>
          <td>${renderBotBadge(t.bot)}</td>
          <td class="num mono">${escapeHtml(formatQty(t.qty))}</td>
          <td class="num mono">${formatCurrency(t.entryPx)} → ${formatCurrency(t.exitPx)}</td>
          <td class="num mono ${pnlCls}">
            ${escapeHtml(formatSignedCurrency(t.pnlUsd))}
            <span class="share-breakdown">${escapeHtml(formatSignedPercent(t.pnlPct))}</span>
          </td>
          <td class="mono muted">${escapeHtml(formatTimestampTR(t.exitAt))}</td>
          <td class="mono muted" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(note)}">${note ? escapeHtml(note) : "—"}</td>
          <td><button type="button" class="btn btn-xs" data-action="edit-trade-note" data-trade-id="${escapeHtml(t.id)}" data-symbol="${escapeHtml(t.symbol)}" data-summary="${escapeHtml(`${t.side.toUpperCase()} ${formatQty(t.qty)} ${t.symbol}: ${formatCurrency(t.entryPx)} -> ${formatCurrency(t.exitPx)} (${formatSignedCurrency(t.pnlUsd)})`)}">Note</button></td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Bot</th>
            <th class="num">Qty</th>
            <th class="num">Entry → Exit</th>
            <th class="num">Realized P&amp;L</th>
            <th>Closed</th>
            <th>Notes</th>
            <th>Edit</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}
