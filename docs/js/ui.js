/**
 * Pure HTML-template renderers for Quant Desk Mission Control.
 * Every dynamic value is strictly escaped via `escapeHtml`, and every URL is validated via `sanitizeUrl`.
 */

import {
  escapeHtml,
  formatCurrency,
  formatNumber,
  formatQty,
  formatSignedCurrency,
  formatSignedPercent,
  formatTimestampTR,
  isOrderOpen,
  parseBotFromClientOrderId,
  safeFloat,
  sanitizeUrl,
} from "./state.js";

export function renderBotBadge(botId) {
  if (botId === "donchian") {
    return `<span class="badge badge-donchian">DONCHIAN</span>`;
  }
  if (botId === "mean_reversion") {
    return `<span class="badge badge-meanrev">MEANREV</span>`;
  }
  if (botId === "crypto_turnover") {
    return `<span class="badge badge-crypto">CRYPTO</span>`;
  }
  if (botId === "turbo_margin") {
    return `<span class="badge badge-turbo">TURBO L/S</span>`;
  }
  return `<span class="badge badge-manual">MANUAL</span>`;
}

function renderPositionAttribution(pos) {
  if (pos.isShared) {
    const parts = [];
    if (pos.botShares.donchian > 0) {
      parts.push(`DON ${formatQty(pos.botShares.donchian)}`);
    }
    if (pos.botShares.mean_reversion > 0) {
      parts.push(`MR ${formatQty(pos.botShares.mean_reversion)}`);
    }
    if (pos.botShares.crypto_turnover > 0) {
      parts.push(`CR ${formatQty(pos.botShares.crypto_turnover)}`);
    }
    if (pos.botShares.manual > 0) {
      parts.push(`MAN ${formatQty(pos.botShares.manual)}`);
    }
    const badges = pos.bots.map((b) => renderBotBadge(b)).join(" ");
    return `
      <div>
        <span class="badge badge-shared">SHARED</span> ${badges}
        <span class="share-breakdown mono">${escapeHtml(parts.join(" · "))}</span>
      </div>
    `;
  }
  const primary = pos.bots[0] || "manual";
  return renderBotBadge(primary);
}

/**
 * Render Simultaneous Open Positions table HTML.
 * Close buttons are rendered ONLY when `controlUnlocked === true`.
 */
export function renderPositionsHtml(attributedPositions = [], controlUnlocked = false) {
  if (!Array.isArray(attributedPositions) || attributedPositions.length === 0) {
    return `<div class="empty-state">No open positions in account.</div>`;
  }

  const rows = attributedPositions
    .map((pos) => {
      const pnlClass = pos.unrealizedPl >= 0 ? "pos" : "neg";
      const stopCell =
        pos.stopPrice !== null
          ? `<span class="mono">${escapeHtml(formatCurrency(pos.stopPrice))}</span>
             <span class="share-breakdown mono ${pos.stopDistPct !== null && pos.stopDistPct > -2 ? "neg" : "muted"}">${escapeHtml(formatSignedPercent(pos.stopDistPct))}</span>`
          : `<span class="muted">No Stop</span>`;

      const actionCell = controlUnlocked
        ? `<td><button type="button" class="btn btn-danger btn-xs" data-action="close-position" data-symbol="${escapeHtml(pos.symbol)}">Close</button></td>`
        : "";

      return `
        <tr>
          <td class="symbol-cell">${escapeHtml(pos.symbol)}</td>
          <td>${renderPositionAttribution(pos)}</td>
          <td class="num">${escapeHtml(formatQty(pos.qty))}</td>
          <td class="num">${escapeHtml(formatCurrency(pos.avgEntryPrice))}</td>
          <td class="num">${escapeHtml(formatCurrency(pos.currentPrice))}</td>
          <td class="num ${pnlClass}">
            ${escapeHtml(formatSignedCurrency(pos.unrealizedPl))}
            <span class="share-breakdown ${pnlClass}">${escapeHtml(formatSignedPercent(pos.unrealizedPlpc * 100))}</span>
          </td>
          <td class="num">${stopCell}</td>
          ${actionCell}
        </tr>
      `;
    })
    .join("");

  const actionHeader = controlUnlocked ? `<th>Action</th>` : "";

  return `
    <table class="data-table">
      <thead>
        <tr>
          <th>Symbol</th>
          <th>Bot</th>
          <th class="num">Qty</th>
          <th class="num">Avg Entry</th>
          <th class="num">Price</th>
          <th class="num">Unrealized P&amp;L</th>
          <th class="num">Stop / Dist</th>
          ${actionHeader}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function getOrderStatusBadgeClass(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "filled") return "badge-filled";
  if (s === "canceled" || s === "expired" || s === "replaced") return "badge-canceled";
  if (s === "rejected") return "badge-rejected";
  return "badge-open-order";
}

/**
 * Render Live Simultaneous Trade & Order Stream table HTML.
 * Cancel buttons are rendered ONLY when `controlUnlocked === true` AND the order is open.
 */
export function renderOrdersHtml(orders = [], controlUnlocked = false) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return `<div class="empty-state">No orders match the selected filter.</div>`;
  }

  const rows = orders
    .map((order) => {
      const bot = parseBotFromClientOrderId(order?.client_order_id);
      const side = String(order?.side || "").trim().toUpperCase();
      const sideClass = side === "BUY" ? "badge-buy" : "badge-sell";
      const type = String(order?.type || "").trim().toUpperCase();
      const status = String(order?.status || "unknown").trim().toUpperCase();
      const statusClass = getOrderStatusBadgeClass(status);
      const open = isOrderOpen(order);

      const filledPx = safeFloat(order?.filled_avg_price, Number.NaN);
      const stopPx = safeFloat(order?.stop_price, Number.NaN);
      const limitPx = safeFloat(order?.limit_price, Number.NaN);
      const displayPrice = Number.isFinite(filledPx) && filledPx > 0
        ? formatCurrency(filledPx)
        : Number.isFinite(stopPx) && stopPx > 0
          ? `Stop ${formatCurrency(stopPx)}`
          : Number.isFinite(limitPx) && limitPx > 0
            ? `Lmt ${formatCurrency(limitPx)}`
            : "MKT";

      const tsRaw =
        order?.filled_at ||
        order?.updated_at ||
        order?.submitted_at ||
        order?.created_at ||
        "";

      const actionCell = controlUnlocked
        ? `<td>${
            open
              ? `<button type="button" class="btn btn-danger btn-xs" data-action="cancel-order" data-order-id="${escapeHtml(order?.id || "")}" data-symbol="${escapeHtml(order?.symbol || "")}">Cancel</button>`
              : `<span class="muted">—</span>`
          }</td>`
        : "";

      return `
        <tr>
          <td>${renderBotBadge(bot)}</td>
          <td class="symbol-cell">${escapeHtml(order?.symbol || "—")}</td>
          <td><span class="badge ${sideClass}">${escapeHtml(side || "—")}</span></td>
          <td class="mono">${escapeHtml(type || "—")}</td>
          <td class="num">${escapeHtml(formatQty(order?.filled_qty > 0 ? order.filled_qty : order?.qty))}</td>
          <td class="num">${escapeHtml(displayPrice)}</td>
          <td><span class="badge ${statusClass}">${escapeHtml(status)}</span></td>
          <td class="mono muted">${escapeHtml(formatTimestampTR(tsRaw))}</td>
          ${actionCell}
        </tr>
      `;
    })
    .join("");

  const actionHeader = controlUnlocked ? `<th>Action</th>` : "";

  return `
    <table class="data-table">
      <thead>
        <tr>
          <th>Bot</th>
          <th>Symbol</th>
          <th>Side</th>
          <th>Type</th>
          <th class="num">Qty</th>
          <th class="num">Price</th>
          <th>Status</th>
          <th>Time (TR)</th>
          ${actionHeader}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderSignalBadge(action, buySignal, exitSignal) {
  const label = String(action || "WAIT").trim();
  if (buySignal || label.toUpperCase().includes("BUY")) {
    return `<span class="badge badge-buy">${escapeHtml(label)}</span>`;
  }
  if (exitSignal || label.toUpperCase().includes("EXIT")) {
    return `<span class="badge badge-exit">${escapeHtml(label)}</span>`;
  }
  if (label.toUpperCase().includes("WAIT")) {
    return `<span class="badge badge-wait">${escapeHtml(label)}</span>`;
  }
  return `<span class="badge badge-neutral">${escapeHtml(label)}</span>`;
}

/**
 * Render Donchian 20/10 Trend Radar table rows with search & sort.
 */
export function renderDonchianRowsHtml(signals = [], { search = "", sort = "signal" } = {}) {
  const list = Array.isArray(signals) ? [...signals] : [];
  const query = String(search || "").trim().toUpperCase();
  const filtered = query
    ? list.filter((s) => String(s?.symbol || "").toUpperCase().includes(query))
    : list;

  if (filtered.length === 0) {
    return `<tr><td colspan="8" class="empty-state">No Donchian signals match filter.</td></tr>`;
  }

  const priorityScore = (s) => {
    if (s?.buy_signal) return 0;
    if (s?.exit_signal) return 1;
    if (s?.bull_regime) return 2;
    return 3;
  };

  filtered.sort((a, b) => {
    if (sort === "symbol") {
      return String(a?.symbol || "").localeCompare(String(b?.symbol || ""));
    }
    if (sort === "dist") {
      return safeFloat(b?.dist_to_hi20_pct, -999) - safeFloat(a?.dist_to_hi20_pct, -999);
    }
    const pDiff = priorityScore(a) - priorityScore(b);
    if (pDiff !== 0) return pDiff;
    return safeFloat(b?.dist_to_hi20_pct, -999) - safeFloat(a?.dist_to_hi20_pct, -999);
  });

  return filtered
    .map((s) => {
      const dist = safeFloat(s?.dist_to_hi20_pct, Number.NaN);
      const distClass = Number.isFinite(dist) && dist >= -2 ? "pos" : "muted";
      return `
        <tr>
          <td class="symbol-cell">${escapeHtml(s?.symbol || "—")}</td>
          <td class="num">${escapeHtml(formatNumber(s?.close))}</td>
          <td class="num ${s?.bull_regime ? "pos" : "muted"}">${escapeHtml(formatNumber(s?.sma200))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.hi20))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.lo10))}</td>
          <td class="num ${distClass}">${escapeHtml(formatSignedPercent(dist))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.stop_px))}</td>
          <td>${renderSignalBadge(s?.action, s?.buy_signal, s?.exit_signal)}</td>
        </tr>
      `;
    })
    .join("");
}

/**
 * Render Connors RSI(2) + IBS Mean-Reversion Radar table rows.
 */
export function renderMeanRevRowsHtml(signals = []) {
  if (!Array.isArray(signals) || signals.length === 0) {
    return `<tr><td colspan="8" class="empty-state">Awaiting first scheduled Mean-Reversion scan.</td></tr>`;
  }

  return signals
    .map((s) => {
      const rsi2 = safeFloat(s?.rsi2, Number.NaN);
      const ibs = safeFloat(s?.ibs, Number.NaN);
      const rsiClass = Number.isFinite(rsi2) && rsi2 < 10 ? "pos" : Number.isFinite(rsi2) && rsi2 > 70 ? "neg" : "";
      const ibsClass = Number.isFinite(ibs) && ibs < 0.2 ? "pos" : "";
      return `
        <tr>
          <td class="symbol-cell">${escapeHtml(s?.symbol || "—")}</td>
          <td class="num">${escapeHtml(formatNumber(s?.close))}</td>
          <td class="num ${s?.bull_regime ? "pos" : "muted"}">${escapeHtml(formatNumber(s?.sma200))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.sma5))}</td>
          <td class="num ${rsiClass}">${escapeHtml(formatNumber(rsi2, 1))}</td>
          <td class="num ${ibsClass}">${escapeHtml(formatNumber(ibs, 2))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.stop_px))}</td>
          <td>${renderSignalBadge(s?.action, s?.buy_signal, s?.exit_signal)}</td>
        </tr>
      `;
    })
    .join("");
}

function getVixBadgeClass(regime) {
  const r = String(regime || "UNKNOWN").trim().toUpperCase();
  if (r === "CALM") return "badge-calm";
  if (r === "ELEVATED") return "badge-elevated";
  if (r === "STRESS") return "badge-stress";
  if (r === "PANIC") return "badge-panic";
  return "badge-unknown";
}

/**
 * Render VIX Regime, Index Trend Badges, Breadth Bar, and Sanitized News Headlines.
 */
export function renderBriefingParts(briefing) {
  const vix = briefing?.vix || {};
  const regime = String(vix.regime || "UNKNOWN").trim().toUpperCase();
  const vixVal = safeFloat(vix.value, Number.NaN);
  const vixChg = safeFloat(vix.change_pct, Number.NaN);

  const vixHtml = `
    <div class="vix-hero">
      <div>
        <div class="kpi-label">CBOE VIX Index</div>
        <div class="vix-value mono">
          ${Number.isFinite(vixVal) ? escapeHtml(formatNumber(vixVal, 2)) : "—"}
          ${
            Number.isFinite(vixVal) && Number.isFinite(vixChg)
              ? `<span class="${vixChg > 0 ? "neg" : "pos"}" style="font-size:0.85rem; margin-left:6px;">${escapeHtml(formatSignedPercent(vixChg))}</span>`
              : ""
          }
        </div>
        <p class="vix-desc">${escapeHtml(vix.description || "Volatility regime monitor.")}</p>
      </div>
      <span class="badge ${getVixBadgeClass(regime)}">${escapeHtml(regime)}</span>
    </div>
  `;

  const indices = Array.isArray(briefing?.indices) ? briefing.indices : [];
  const indicesHtml =
    indices.length > 0
      ? indices
          .map((idx) => {
            const chg = safeFloat(idx?.change_pct, Number.NaN);
            const trendClass = idx?.above_sma200 ? "badge-buy" : "badge-exit";
            const trendLabel = idx?.above_sma200 ? ">200" : "<200";
            return `
              <div class="index-chip">
                <div class="index-chip-top">
                  <span>${escapeHtml(idx?.symbol || "—")}</span>
                  <span class="badge ${trendClass}" style="padding:2px 6px;font-size:0.65rem;">${trendLabel}</span>
                </div>
                <div class="mono" style="font-size:0.82rem;">${escapeHtml(formatNumber(idx?.close))}</div>
                <div class="mono ${Number.isFinite(chg) && chg >= 0 ? "pos" : "neg"}" style="font-size:0.74rem;">
                  ${escapeHtml(formatSignedPercent(chg))}
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="empty-state" style="grid-column:1/-1;padding:10px;">Awaiting market index snapshot.</div>`;

  const breadth = briefing?.breadth || {};
  const above = safeFloat(breadth.above_sma200, 0);
  const total = Math.max(0, safeFloat(breadth.total, 17));
  const pct = Math.max(0, Math.min(100, safeFloat(breadth.pct, total > 0 ? (above / total) * 100 : 0)));

  const breadthHtml = `
    <div class="breadth-box">
      <div class="breadth-header">
        <span>17-Ticker Market Breadth (&gt;200 SMA)</span>
        <strong class="mono">${escapeHtml(String(above))}/${escapeHtml(String(total))} (${escapeHtml(pct.toFixed(1))}%)</strong>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${escapeHtml(pct.toFixed(0))}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-fill" style="width:${escapeHtml(pct.toFixed(1))}%"></div>
      </div>
    </div>
  `;

  const headlines = Array.isArray(briefing?.headlines) ? briefing.headlines : [];
  const headlinesHtml =
    headlines.length > 0
      ? `<ul class="headlines-list">${headlines
          .map((item) => {
            const safeHref = sanitizeUrl(item?.link);
            const titleText = escapeHtml(item?.title || "Untitled headline");
            const titleNode = safeHref
              ? `<a class="headline-link" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${titleText}</a>`
              : `<span class="headline-link">${titleText}</span>`;
            const metaParts = [];
            if (item?.symbol) metaParts.push(escapeHtml(item.symbol));
            if (item?.publisher) metaParts.push(escapeHtml(item.publisher));
            if (item?.published_at) metaParts.push(escapeHtml(formatTimestampTR(item.published_at)));
            return `
              <li class="headline-item">
                ${titleNode}
                <div class="headline-meta mono">${metaParts.join(" · ")}</div>
              </li>
            `;
          })
          .join("")}</ul>`
      : `<div class="empty-state" style="padding:10px;">No market headlines in current snapshot.</div>`;

  return { vixHtml, indicesHtml, breadthHtml, headlinesHtml };
}
