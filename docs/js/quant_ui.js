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
      const sym = String(r?.symbol || "—");
      const score = safeFloat(r?.score_bps_per_hr, 0);
      const pKalman = safeFloat(r?.p_kalman, 0.5) * 100;
      const edgePct = safeFloat(r?.expected_edge_pct, 0);
      const isPos = Boolean(r?.positive_edge) && score > 0;
      const scoreCls = isPos ? "pos" : "neg";
      const statusBadge = isPos
        ? `<span class="badge badge-open">${escapeHtml(String(r?.signal || "RANKED"))}</span>`
        : `<span class="badge badge-skip">SKIP NEG EDGE</span>`;

      const side = String(r?.side || "LONG").toUpperCase();
      const tradeSide = side === "SHORT" ? "sell" : "buy";
      const sideBadge =
        side === "SHORT"
          ? `<span class="badge badge-skip" style="margin-left:4px;">SHORT</span>`
          : `<span class="badge badge-neutral" style="margin-left:4px;">LONG</span>`;

      return `
        <tr class="${isPos ? "" : "row-muted"}">
          <td class="mono muted">#${i + 1}</td>
          <td class="mono"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(sym)}"><strong>${escapeHtml(sym)}</strong></button>${sideBadge}</td>
          <td>${renderBotBadge(r?.bot)}</td>
          <td class="num mono">${formatNumber(pKalman, 1)}%</td>
          <td class="num mono ${scoreCls}">${edgePct >= 0 ? "+" : ""}${formatNumber(edgePct, 2)}%</td>
          <td class="num mono ${scoreCls}">
            <div>${score >= 0 ? "+" : ""}${formatNumber(score, 2)} <span class="muted" style="font-size:0.72rem;">bps/h</span></div>
            ${renderScoreBar(score, maxAbs)}
          </td>
          <td>${statusBadge}</td>
          <td><button type="button" class="btn btn-xs btn-exec" data-action="quick-trade" data-symbol="${escapeHtml(sym)}" data-side="${tradeSide}" data-bot="${escapeHtml(String(r?.bot || ""))}" data-price="${safeFloat(r?.close ?? r?.price, "")}" data-stop="${safeFloat(r?.stop_price, "")}" title="Pre-fill ticket for ${escapeHtml(sym)}">⚡</button></td>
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
          <th>Trade</th>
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
  const ringColor = pUp >= 0.56 ? "#22c55e" : pUp <= 0.45 ? "#f43f5e" : "#f59e0b";

  // Build 36 radial decision spokes around the JARVIS core (proportional to p_Up vs p_Down)
  const spokeCount = 36;
  const upSpokes = Math.round(spokeCount * pUp);
  const spokesSvg = Array.from({ length: spokeCount }, (_, i) => {
    const angle = (i / spokeCount) * Math.PI * 2 - Math.PI / 2;
    const isUpSpoke = i < upSpokes;
    const innerR = 52;
    const outerR = isUpSpoke ? 64 : 59;
    const x1 = (70 + Math.cos(angle) * innerR).toFixed(1);
    const y1 = (70 + Math.sin(angle) * innerR).toFixed(1);
    const x2 = (70 + Math.cos(angle) * outerR).toFixed(1);
    const y2 = (70 + Math.sin(angle) * outerR).toFixed(1);
    const stroke = isUpSpoke ? "#22c55e" : "#f43f5e";
    const opacity = isUpSpoke ? "0.9" : "0.55";
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="2" stroke-linecap="round" opacity="${opacity}" />`;
  }).join("");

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
        <svg viewBox="0 0 140 140" class="ensemble-ring-svg" role="img" aria-label="Ensemble consensus ${pUpPct}% up">
          <g class="jarvis-orbit-slow">
            <circle cx="70" cy="70" r="67" fill="none" stroke="rgba(220,38,38,0.45)" stroke-width="1.2" stroke-dasharray="6 4" />
            ${spokesSvg}
          </g>
          <g class="jarvis-orbit-rev">
            <circle cx="70" cy="70" r="35" fill="none" stroke="rgba(255,30,66,0.42)" stroke-width="1" stroke-dasharray="3 5" />
          </g>
          <circle cx="70" cy="70" r="${radius}" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="7"></circle>
          <circle
            cx="70" cy="70" r="${radius}"
            fill="none"
            stroke="${ringColor}"
            stroke-width="7"
            stroke-linecap="round"
            stroke-dasharray="${upArc.toFixed(1)} ${circumference.toFixed(1)}"
            transform="rotate(-90 70 70)"
          ></circle>
          <text x="70" y="67" text-anchor="middle" fill="#f8fafc" font-size="16" font-weight="700" class="mono">${pUpPct}%</text>
          <text x="70" y="82" text-anchor="middle" fill="#fca5a5" font-size="8.5" class="mono">p_Up CORE</text>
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
    byBot.turbo_margin ||
    byBot.crypto_turnover ||
    byBot.donchian ||
    byBot.mean_reversion ||
    [];

  if (!Array.isArray(series) || series.length < 2) {
    return `<div class="empty-state">Kalman probability curve needs at least 2 observations.</div>`;
  }

  const w = 520;
  const h = 154;
  const padL = 36;
  const padR = 14;
  const padT = 16;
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
  const kalmanCoords = series.map((pt, i) => [mapX(i).toFixed(1), mapY(pt.kalman_p).toFixed(1)]);
  const kalmanPoints = kalmanCoords.map(([x, y]) => `${x},${y}`).join(" ");
  const areaPoints = `${padL},${(h - padB).toFixed(1)} ${kalmanPoints} ${kalmanCoords[kalmanCoords.length - 1][0]},${(h - padB).toFixed(1)}`;

  const y50 = mapY(0.5).toFixed(1);
  const y56 = mapY(0.56).toFixed(1);
  const latest = series[series.length - 1];
  const latestX = mapX(series.length - 1).toFixed(1);
  const latestY = mapY(latest.kalman_p).toFixed(1);
  const latestPct = formatNumber(safeFloat(latest.kalman_p, 0.5) * 100, 1);

  return `
    <svg viewBox="0 0 ${w} ${h}" class="kalman-svg" role="img" aria-label="Kalman filter probability curve, latest ${latestPct}%">
      <defs>
        <linearGradient id="kalmanAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#dc2626" stop-opacity="0.38" />
          <stop offset="100%" stop-color="#dc2626" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${y50}" x2="${w - padR}" y2="${y50}" stroke="rgba(148,163,184,0.25)" stroke-dasharray="3 3" />
      <line x1="${padL}" y1="${y56}" x2="${w - padR}" y2="${y56}" stroke="rgba(34,197,94,0.38)" stroke-dasharray="4 3" />
      <text x="4" y="${Number(y50) + 3}" fill="#94a3b8" font-size="9" class="mono">50%</text>
      <text x="4" y="${Number(y56) + 3}" fill="#4ade80" font-size="9" class="mono">56%</text>
      <polygon points="${areaPoints}" fill="url(#kalmanAreaGrad)" />
      <polyline fill="none" stroke="rgba(245,158,11,0.45)" stroke-width="1.3" stroke-dasharray="3 3" points="${rawPoints}" />
      <polyline fill="none" stroke="#ef4444" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${kalmanPoints}" />
      <circle cx="${latestX}" cy="${latestY}" r="4" fill="none" stroke="#ff1e42" stroke-width="1.6" class="kalman-ping" />
      <circle cx="${latestX}" cy="${latestY}" r="3.8" fill="#fca5a5" stroke="#050203" stroke-width="1.5" />
      <text x="${w - padR}" y="12" text-anchor="end" fill="#fca5a5" font-size="10" class="mono">Kalman p = ${latestPct}%</text>
      <text x="${padL}" y="${h - 5}" fill="#9ca3af" font-size="9" class="mono">Amber dashed: raw p · Blood-Red glow: 1D Logit Kalman (Q=0.06, R=0.30)</text>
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
        .map((t, idx) => {
          const action = String(t?.action || "LOG").toUpperCase();
          const score = safeFloat(t?.score_bps_per_hr, 0);
          const pKalman = safeFloat(t?.p_kalman, 0.5) * 100;
          let actionCls = "badge-neutral";
          let itemCls = "";
          if (action.includes("BUY") || action.includes("LONG")) {
            actionCls = "badge-open";
            itemCls = "trace-buy";
          } else if (action.includes("EXIT")) {
            actionCls = "badge-demo";
            itemCls = "trace-exit";
          } else if (action.includes("SKIP") || action.includes("SHORT")) {
            actionCls = "badge-skip";
            itemCls = "trace-skip";
          }

          return `
            <li class="trace-item ${itemCls}">
              <div class="trace-top">
                <span class="trace-time mono muted">${escapeHtml(formatTimestampTR(t?.timestamp))}</span>
                ${renderBotBadge(t?.bot)}
                <strong class="mono">${escapeHtml(String(t?.symbol || "—"))}</strong>
                <span class="badge ${actionCls}">${escapeHtml(action)}</span>
                <span class="mono ${score >= 0 ? "pos" : "neg"}" style="margin-left:auto;font-size:0.78rem;">
                  ${score >= 0 ? "+" : ""}${formatNumber(score, 2)} bps/h · p=${formatNumber(pKalman, 1)}%
                </span>
              </div>
              <div class="trace-reason mono">&gt; ${escapeHtml(String(t?.reason || ""))}${idx === 0 ? `<span class="trace-cursor" aria-hidden="true"></span>` : ""}</div>
            </li>
          `;
        })
        .join("")}
    </ul>
  `;
}

/**
 * Render the Live Signal Activity Heatmap Matrix (inspired by the video's amber/emerald/crimson grid).
 */
export function renderActivityMatrixHtml(telemetry) {
  const rows = Array.isArray(telemetry?.ranked_entries) ? telemetry.ranked_entries : [];
  if (rows.length === 0) {
    return `<div class="empty-state">Signal activity matrix will populate after scan.</div>`;
  }

  // Deduplicate by symbol (keep highest absolute turnover score)
  const bySym = new Map();
  for (const r of rows) {
    const sym = String(r?.symbol || "").toUpperCase();
    if (!sym) continue;
    const cur = bySym.get(sym);
    if (!cur || Math.abs(safeFloat(r?.score_bps_per_hr, 0)) > Math.abs(safeFloat(cur?.score_bps_per_hr, 0))) {
      bySym.set(sym, r);
    }
  }

  const cells = Array.from(bySym.values())
    .sort((a, b) => safeFloat(b?.score_bps_per_hr, 0) - safeFloat(a?.score_bps_per_hr, 0))
    .slice(0, 24)
    .map((r) => {
      const score = safeFloat(r?.score_bps_per_hr, 0);
      const pPct = formatNumber(safeFloat(r?.p_kalman, 0.5) * 100, 0);
      const side = String(r?.side || "LONG").toUpperCase();
      let cellCls = "cell-cold";
      if (score >= 12) cellCls = side === "SHORT" ? "cell-hot-short" : "cell-hot-long";
      else if (score > 0) cellCls = "cell-warm";

      const scoreCls = score > 0 ? "pos" : "neg";
      const title = `${r.symbol} (${side}) | Kalman ${pPct}% | ${score >= 0 ? "+" : ""}${formatNumber(score, 2)} bps/h`;
      return `
        <div class="matrix-cell ${cellCls}" title="${escapeHtml(title)}">
          <span class="matrix-sym mono">${escapeHtml(String(r.symbol).replace("/USD", ""))}</span>
          <span class="matrix-score mono ${scoreCls}">${score >= 0 ? "+" : ""}${formatNumber(score, 1)}</span>
        </div>
      `;
    })
    .join("");

  return `<div class="matrix-grid">${cells}</div>`;
}

/**
 * Render the Live Scrolling HUD Ticker Tape items.
 */
export function renderTickerTapeHtml(telemetry, briefing) {
  const items = [];
  const vixVal = briefing?.vix?.value;
  const vixRegime = briefing?.vix?.regime;
  if (vixVal !== undefined && vixVal !== null) {
    items.push(
      `<span class="hud-ticker-item mono"><strong style="color:#fbbf24;">VIX</strong> ${formatNumber(vixVal, 2)} <span class="badge badge-neutral">${escapeHtml(String(vixRegime || ""))}</span></span>`
    );
  }

  const ranked = Array.isArray(telemetry?.ranked_entries) ? telemetry.ranked_entries : [];
  for (const r of ranked.slice(0, 10)) {
    const score = safeFloat(r?.score_bps_per_hr, 0);
    const pPct = formatNumber(safeFloat(r?.p_kalman, 0.5) * 100, 1);
    const side = String(r?.side || "LONG").toUpperCase();
    const arrow = score > 0 ? "▲" : "▼";
    const cls = score > 0 ? "pos" : "neg";
    items.push(
      `<span class="hud-ticker-item mono"><strong>${escapeHtml(String(r.symbol))}</strong> <span class="muted">${escapeHtml(side)}</span> <span class="${cls}">${arrow} ${score >= 0 ? "+" : ""}${formatNumber(score, 1)} bps/h</span> <span class="muted">p=${pPct}%</span></span>`
    );
  }

  if (items.length === 0) {
    items.push(`<span class="hud-ticker-item mono">T CORE // TELEMETRY LINK ACTIVE // AWAITING MARKET SCAN</span>`);
  }

  const joined = items.join(`<span class="hud-ticker-sep">//</span>`);
  // Duplicate once for seamless infinite CSS marquee scroll
  return `<div class="hud-ticker-track">${joined}<span class="hud-ticker-sep">//</span>${joined}</div>`;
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
    return `<tr><td colspan="8" class="empty-state">No Crypto Turnover snapshot yet.</td></tr>`;
  }

  return tickers
    .map((t) => {
      const sym = String(t?.symbol || "—");
      const score = safeFloat(t?.score_bps_per_hr, 0);
      const pKalman = safeFloat(t?.p_kalman, 0.5) * 100;
      const sig = String(t?.signal || "WATCH").toUpperCase();
      let badgeCls = "badge-neutral";
      if (sig === "BUY") badgeCls = "badge-open";
      else if (sig === "EXIT") badgeCls = "badge-demo";
      else if (sig === "SKIP_NEG_EDGE") badgeCls = "badge-skip";

      return `
        <tr>
          <td class="mono"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(sym)}"><strong>${escapeHtml(sym)}</strong></button></td>
          <td class="num mono">${formatCurrency(t?.close)}</td>
          <td class="num mono">${formatCurrency(t?.ema50)}</td>
          <td class="num mono">${formatNumber(pKalman, 1)}%</td>
          <td class="num mono ${score > 0 ? "pos" : "neg"}">${score >= 0 ? "+" : ""}${formatNumber(score, 2)}</td>
          <td class="num mono">${formatCurrency(t?.stop_price)}</td>
          <td><span class="badge ${badgeCls}">${escapeHtml(sig)}</span></td>
          <td><button type="button" class="btn btn-xs btn-exec" data-action="quick-trade" data-symbol="${escapeHtml(sym)}" data-side="buy" data-bot="crypto_turnover" data-price="${safeFloat(t?.close, "")}" data-stop="${safeFloat(t?.stop_price, "")}" title="Pre-fill ticket for ${escapeHtml(sym)}">⚡</button></td>
        </tr>
      `;
    })
    .join("");
}
