/**
 * Pure HTML/SVG renderers for the Quant Desk Terminal panels:
 * - Capital-Turnover Ranked Entries table (with horizontal score bars & skipped neg-edge badges)
 * - Multi-Factor Ensemble radial consensus ring + factor contribution waterfall
 * - State-Space Kalman Filter probability SVG chart (raw vs Kalman-smoothed p_Up)
 * - Decision Trace live execution / skip log
 * - Portfolio Inventory Exposure bar (Equities / Crypto / Cash)
 * - 24/7 Crypto Turnover + Kalman Radar rows
 *
 * Zero DOM dependency so Node.js unit tests can import and verify directly.
 */

import { escapeHtml, formatCurrency, formatNumber, formatTimestampTR, safeFloat } from "./state.js";
import { renderBotBadge } from "./ui.js";

function renderScoreBar(scoreBps, maxAbs) {
  const safeMax = Math.max(maxAbs, 1);
  const pct = Math.min(100, Math.round((Math.abs(scoreBps) / safeMax) * 100));
  const cls = scoreBps > 0 ? "score-bar-pos" : "score-bar-neg";
  return `
    <div class="score-bar-track" aria-hidden="true">
      <div class="score-bar-fill ${cls}" style="width:${pct}%"></div>
    </div>
  `;
}

/**
 * Render the Capital-Turnover Ranked Entries table.
 */
export function renderTurnoverRankerHtml(telemetry, botFilter = "all") {
  const allRows = Array.isArray(telemetry?.ranked_entries) ? telemetry.ranked_entries : [];
  const normFilter = String(botFilter || "all").toLowerCase();
  const rows =
    normFilter === "all"
      ? allRows
      : allRows.filter((r) => String(r?.bot || "").toLowerCase() === normFilter);

  if (rows.length === 0) {
    return `<div class="empty-state">No ranked candidates available yet for this filter.</div>`;
  }

  const maxAbs = rows.reduce(
    (m, r) => Math.max(m, Math.abs(safeFloat(r?.score_bps_per_hr, 0))),
    1
  );

  const bodyHtml = rows
    .slice(0, 14)
    .map((r, i) => {
      const score = safeFloat(r?.score_bps_per_hr, 0);
      const pKalman = safeFloat(r?.p_kalman, 0.5) * 100;
      const edgePct = safeFloat(r?.expected_edge_pct, 0);
      const isPos = Boolean(r?.positive_edge) && score > 0;
      const scoreCls = isPos ? "pos" : "neg";
      const statusBadge = isPos
        ? `<span class="badge badge-open">${escapeHtml(String(r?.signal || "RANKED"))}</span>`
        : `<span class="badge badge-skip">SKIP NEG EDGE</span>`;

      const side = String(r?.side || "LONG").toUpperCase();
      const sideBadge =
        side === "SHORT"
          ? `<span class="badge badge-skip" style="margin-left:4px;">SHORT</span>`
          : `<span class="badge badge-neutral" style="margin-left:4px;">LONG</span>`;

      return `
        <tr class="${isPos ? "" : "row-muted"}">
          <td class="mono muted">#${i + 1}</td>
          <td class="mono"><strong>${escapeHtml(String(r?.symbol || "—"))}</strong>${sideBadge}</td>
          <td>${renderBotBadge(r?.bot)}</td>
          <td class="num mono">${formatNumber(pKalman, 1)}%</td>
          <td class="num mono ${scoreCls}">${edgePct >= 0 ? "+" : ""}${formatNumber(edgePct, 2)}%</td>
          <td class="num mono ${scoreCls}">
            <div>${score >= 0 ? "+" : ""}${formatNumber(score, 2)} <span class="muted" style="font-size:0.72rem;">bps/h</span></div>
            ${renderScoreBar(score, maxAbs)}
          </td>
          <td>${statusBadge}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <table class="data-table">
      <thead>
        <tr>
          <th>#</th>
          <th>Symbol</th>
          <th>Bot</th>
          <th class="num">Kalman p</th>
          <th class="num">Exp Edge</th>
          <th class="num">Turnover Score</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>${bodyHtml}</tbody>
    </table>
  `;
}

/**
 * Render the Multi-Factor Ensemble radial gauge + factor breakdown.
 */
export function renderEnsembleGaugeHtml(telemetry, preferredBot = "turbo_margin") {
  const byBot = telemetry?.ensembles_by_bot || {};
  const ens =
    byBot[preferredBot] ||
    byBot.turbo_margin ||
    byBot.crypto_turnover ||
    byBot.donchian ||
    byBot.mean_reversion ||
    null;

  if (!ens) {
    return `<div class="empty-state">Ensemble telemetry will populate after the next bot scan.</div>`;
  }

  const pUp = safeFloat(ens.p_kalman ?? ens.p_up, 0.5);
  const pUpPct = Math.round(pUp * 1000) / 10;
  const pDownPct = Math.round((1 - pUp) * 1000) / 10;
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const upArc = Math.max(0, Math.min(circumference, circumference * pUp));
  const ringColor = pUp >= 0.56 ? "#22c55e" : pUp <= 0.45 ? "#ef4444" : "#f59e0b";

  const factors = Array.isArray(ens.factors) ? ens.factors : [];
  const factorRows = factors
    .map((f) => {
      const contrib = safeFloat(f?.contribution, 0);
      const barPct = Math.min(100, Math.round((Math.abs(contrib) / 0.65) * 100));
      const isUp = contrib >= 0;
      const cls = contrib > 0.015 ? "pos" : contrib < -0.015 ? "neg" : "muted";
      return `
        <div class="factor-row">
          <span class="factor-name">${escapeHtml(String(f?.name || ""))}</span>
          <div class="factor-bar-track">
            <div class="factor-bar-fill ${isUp ? "score-bar-pos" : "score-bar-neg"}" style="width:${barPct}%"></div>
          </div>
          <span class="factor-val mono ${cls}">${contrib >= 0 ? "+" : ""}${formatNumber(contrib, 3)}</span>
        </div>
      `;
    })
    .join("");

  return `
    <div class="ensemble-layout">
      <div class="ensemble-ring-wrap">
        <svg viewBox="0 0 110 110" class="ensemble-ring-svg" role="img" aria-label="Ensemble consensus ${pUpPct}% up">
          <circle cx="55" cy="55" r="${radius}" fill="none" stroke="rgba(148,163,184,0.18)" stroke-width="10"></circle>
          <circle
            cx="55" cy="55" r="${radius}"
            fill="none"
            stroke="${ringColor}"
            stroke-width="10"
            stroke-linecap="round"
            stroke-dasharray="${upArc.toFixed(1)} ${circumference.toFixed(1)}"
            transform="rotate(-90 55 55)"
          ></circle>
          <text x="55" y="51" text-anchor="middle" fill="#e2e8f0" font-size="16" font-weight="700" class="mono">${pUpPct}%</text>
          <text x="55" y="67" text-anchor="middle" fill="#94a3b8" font-size="9" class="mono">p_Up</text>
        </svg>
        <div class="ensemble-meta">
          <div class="mono"><strong>${escapeHtml(String(ens.symbol || "—"))}</strong> ${renderBotBadge(ens.bot)}</div>
          <div class="muted" style="font-size:0.75rem;">
            Up ${escapeHtml(String(ens.votes_up ?? 0))} / Down ${escapeHtml(String(ens.votes_down ?? 0))} · Logit <span class="mono">${formatNumber(ens.raw_logit, 3)}</span>
          </div>
          <div class="consensus-split-bar" title="p_Up ${pUpPct}% vs p_Down ${pDownPct}%">
            <div class="consensus-up" style="width:${pUpPct}%"></div>
            <div class="consensus-down" style="width:${pDownPct}%"></div>
          </div>
        </div>
      </div>
      <div class="factor-list">
        <div class="formula-chip mono">ln(p_Up / p_Down) = F₀ + η · Σ wᵢ fᵢ(x)</div>
        ${factorRows}
      </div>
    </div>
  `;
}

/**
 * Render the 1D Logit Kalman Filter probability SVG chart (raw noisy p vs Kalman-smoothed p).
 */
export function renderKalmanChartSvg(telemetry, preferredBot = "crypto_turnover") {
  const byBot = telemetry?.kalman_by_bot || {};
  const series =
    byBot[preferredBot] ||
    byBot.crypto_turnover ||
    byBot.donchian ||
    byBot.mean_reversion ||
    [];

  if (!Array.isArray(series) || series.length < 2) {
    return `<div class="empty-state">Kalman probability curve needs at least 2 observations.</div>`;
  }

  const w = 520;
  const h = 150;
  const padL = 36;
  const padR = 14;
  const padT = 14;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const yMin = 0.2;
  const yMax = 0.85;
  const mapX = (idx) => padL + (idx / (series.length - 1)) * plotW;
  const mapY = (p) => {
    const clamped = Math.max(yMin, Math.min(yMax, safeFloat(p, 0.5)));
    return padT + ((yMax - clamped) / (yMax - yMin)) * plotH;
  };

  const rawPoints = series
    .map((pt, i) => `${mapX(i).toFixed(1)},${mapY(pt.raw_p).toFixed(1)}`)
    .join(" ");
  const kalmanPoints = series
    .map((pt, i) => `${mapX(i).toFixed(1)},${mapY(pt.kalman_p).toFixed(1)}`)
    .join(" ");

  const y50 = mapY(0.5).toFixed(1);
  const y56 = mapY(0.56).toFixed(1);
  const latest = series[series.length - 1];
  const latestX = mapX(series.length - 1).toFixed(1);
  const latestY = mapY(latest.kalman_p).toFixed(1);
  const latestPct = formatNumber(safeFloat(latest.kalman_p, 0.5) * 100, 1);

  return `
    <svg viewBox="0 0 ${w} ${h}" class="kalman-svg" role="img" aria-label="Kalman filter probability curve, latest ${latestPct}%">
      <line x1="${padL}" y1="${y50}" x2="${w - padR}" y2="${y50}" stroke="rgba(148,163,184,0.28)" stroke-dasharray="3 3" />
      <line x1="${padL}" y1="${y56}" x2="${w - padR}" y2="${y56}" stroke="rgba(34,197,94,0.35)" stroke-dasharray="4 3" />
      <text x="4" y="${Number(y50) + 3}" fill="#94a3b8" font-size="9" class="mono">50%</text>
      <text x="4" y="${Number(y56) + 3}" fill="#4ade80" font-size="9" class="mono">56%</text>
      <polyline fill="none" stroke="rgba(148,163,184,0.45)" stroke-width="1.5" stroke-dasharray="3 3" points="${rawPoints}" />
      <polyline fill="none" stroke="#38bdf8" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" points="${kalmanPoints}" />
      <circle cx="${latestX}" cy="${latestY}" r="3.8" fill="#38bdf8" stroke="#0f172a" stroke-width="1.5" />
      <text x="${w - padR}" y="12" text-anchor="end" fill="#38bdf8" font-size="10" class="mono">Kalman p = ${latestPct}%</text>
      <text x="${padL}" y="${h - 5}" fill="#64748b" font-size="9" class="mono">Dashed: raw p · Solid: 1D Logit Kalman (Q=0.06, R=0.30)</text>
    </svg>
  `;
}

/**
 * Render the Decision Trace live feed.
 */
export function renderDecisionTraceHtml(telemetry, botFilter = "all") {
  const allTrace = Array.isArray(telemetry?.decision_trace) ? telemetry.decision_trace : [];
  const normFilter = String(botFilter || "all").toLowerCase();
  const rows =
    normFilter === "all"
      ? allTrace
      : allTrace.filter((t) => String(t?.bot || "").toLowerCase() === normFilter);

  if (rows.length === 0) {
    return `<div class="empty-state">No decision trace events logged yet.</div>`;
  }

  return `
    <ul class="trace-list">
      ${rows
        .slice(0, 18)
        .map((t) => {
          const action = String(t?.action || "LOG").toUpperCase();
          const score = safeFloat(t?.score_bps_per_hr, 0);
          const pKalman = safeFloat(t?.p_kalman, 0.5) * 100;
          let actionCls = "badge-neutral";
          if (action.includes("BUY")) actionCls = "badge-open";
          else if (action.includes("EXIT")) actionCls = "badge-demo";
          else if (action.includes("SKIP")) actionCls = "badge-skip";

          return `
            <li class="trace-item">
              <div class="trace-top">
                <span class="trace-time mono muted">${escapeHtml(formatTimestampTR(t?.timestamp))}</span>
                ${renderBotBadge(t?.bot)}
                <strong class="mono">${escapeHtml(String(t?.symbol || "—"))}</strong>
                <span class="badge ${actionCls}">${escapeHtml(action)}</span>
                <span class="mono ${score >= 0 ? "pos" : "neg"}" style="margin-left:auto;font-size:0.78rem;">
                  ${score >= 0 ? "+" : ""}${formatNumber(score, 2)} bps/h · p=${formatNumber(pKalman, 1)}%
                </span>
              </div>
              <div class="trace-reason">${escapeHtml(String(t?.reason || ""))}</div>
            </li>
          `;
        })
        .join("")}
    </ul>
  `;
}

/**
 * Render the Portfolio Inventory Exposure stacked bar (Equities / Crypto / Cash).
 */
export function renderInventoryBarHtml(account, positions = []) {
  const equity = Math.max(safeFloat(account?.equity, 0), 0);
  const cash = Math.max(safeFloat(account?.cash, 0), 0);
  if (equity <= 0) {
    return "";
  }

  let cryptoVal = 0;
  let equityVal = 0;
  for (const p of Array.isArray(positions) ? positions : []) {
    const mv = Math.abs(safeFloat(p?.market_value ?? p?.marketValue, 0));
    const sym = String(p?.symbol || "").toUpperCase();
    const assetClass = String(p?.asset_class || "").toLowerCase();
    if (assetClass === "crypto" || sym.includes("/") || sym.endsWith("USD") && sym.length >= 6) {
      cryptoVal += mv;
    } else {
      equityVal += mv;
    }
  }

  const total = Math.max(equityVal + cryptoVal + cash, 1);
  const eqPct = Math.round((equityVal / total) * 1000) / 10;
  const crPct = Math.round((cryptoVal / total) * 1000) / 10;
  const cashPct = Math.max(0, Math.round((100 - eqPct - crPct) * 10) / 10);

  return `
    <div class="inventory-box" aria-label="Portfolio inventory exposure">
      <div class="inventory-legend">
        <span><i class="inv-dot inv-eq"></i>Equities <strong class="mono">${formatCurrency(equityVal)}</strong> (${eqPct}%)</span>
        <span><i class="inv-dot inv-cr"></i>Crypto <strong class="mono">${formatCurrency(cryptoVal)}</strong> (${crPct}%)</span>
        <span><i class="inv-dot inv-cash"></i>Cash <strong class="mono">${formatCurrency(cash)}</strong> (${cashPct}%)</span>
      </div>
      <div class="inventory-track">
        <div class="inv-seg inv-eq" style="width:${eqPct}%"></div>
        <div class="inv-seg inv-cr" style="width:${crPct}%"></div>
        <div class="inv-seg inv-cash" style="width:${cashPct}%"></div>
      </div>
    </div>
  `;
}

/**
 * Render rows for the 24/7 Crypto Turnover + Kalman Radar table.
 */
export function renderCryptoRadarRowsHtml(tickers = []) {
  if (!Array.isArray(tickers) || tickers.length === 0) {
    return `<tr><td colspan="7" class="empty-state">No Crypto Turnover snapshot yet.</td></tr>`;
  }

  return tickers
    .map((t) => {
      const score = safeFloat(t?.score_bps_per_hr, 0);
      const pKalman = safeFloat(t?.p_kalman, 0.5) * 100;
      const sig = String(t?.signal || "WATCH").toUpperCase();
      let badgeCls = "badge-neutral";
      if (sig === "BUY") badgeCls = "badge-open";
      else if (sig === "EXIT") badgeCls = "badge-demo";
      else if (sig === "SKIP_NEG_EDGE") badgeCls = "badge-skip";

      return `
        <tr>
          <td class="mono"><strong>${escapeHtml(String(t?.symbol || "—"))}</strong></td>
          <td class="num mono">${formatCurrency(t?.close)}</td>
          <td class="num mono">${formatCurrency(t?.ema50)}</td>
          <td class="num mono">${formatNumber(pKalman, 1)}%</td>
          <td class="num mono ${score > 0 ? "pos" : "neg"}">${score >= 0 ? "+" : ""}${formatNumber(score, 2)}</td>
          <td class="num mono">${formatCurrency(t?.stop_price)}</td>
          <td><span class="badge ${badgeCls}">${escapeHtml(sig)}</span></td>
        </tr>
      `;
    })
    .join("");
}
