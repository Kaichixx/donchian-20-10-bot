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
  if (botId === "council") {
    return `<span class="badge badge-council">COUNCIL</span>`;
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
    if (pos.botShares.turbo_margin > 0) {
      parts.push(`TB ${formatQty(pos.botShares.turbo_margin)}`);
    }
    if (pos.botShares.council > 0) {
      parts.push(`CN ${formatQty(pos.botShares.council)}`);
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
 * Close / trim / SL-TP buttons are rendered ONLY when `controlUnlocked === true`.
 */
export function renderPositionsHtml(attributedPositions = [], controlUnlocked = false) {
  if (!Array.isArray(attributedPositions) || attributedPositions.length === 0) {
    return `<div class="empty-state">No open positions in account.</div>`;
  }

  const rows = attributedPositions
    .map((pos) => {
      const pnlClass = pos.unrealizedPl >= 0 ? "pos" : "neg";
      const stopParts = [];
      if (pos.stopPrice !== null && pos.stopPrice !== undefined) {
        stopParts.push(`<span class="mono">SL ${escapeHtml(formatCurrency(pos.stopPrice))}</span>`);
        stopParts.push(
          `<span class="share-breakdown mono ${pos.stopDistPct !== null && Math.abs(pos.stopDistPct) < 2 ? "neg" : "muted"}">${escapeHtml(formatSignedPercent(pos.stopDistPct))}</span>`
        );
      }
      if (pos.tpPrice !== null && pos.tpPrice !== undefined) {
        stopParts.push(`<span class="share-breakdown mono pos">TP ${escapeHtml(formatCurrency(pos.tpPrice))}</span>`);
      }
      const stopCell = stopParts.length > 0 ? stopParts.join("") : `<span class="muted">No Stop</span>`;

      const actionCell = controlUnlocked
        ? `<td class="pos-actions-cell">
             <button type="button" class="btn btn-secondary btn-xs" data-action="trim-position" data-symbol="${escapeHtml(pos.symbol)}" data-pct="25" title="Trim 25%">25%</button>
             <button type="button" class="btn btn-secondary btn-xs" data-action="trim-position" data-symbol="${escapeHtml(pos.symbol)}" data-pct="50" title="Trim 50%">50%</button>
             <button type="button" class="btn btn-secondary btn-xs" data-action="edit-sltp" data-symbol="${escapeHtml(pos.symbol)}" title="Edit Stop-Loss / Take-Profit">SL/TP</button>
             <button type="button" class="btn btn-danger btn-xs" data-action="close-position" data-symbol="${escapeHtml(pos.symbol)}">Close</button>
           </td>`
        : "";

      return `
        <tr>
          <td class="symbol-cell"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(pos.symbol)}">${escapeHtml(pos.symbol)}</button></td>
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
    return `<tr><td colspan="9" class="empty-state">No Donchian signals match filter.</td></tr>`;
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
      const sym = String(s?.symbol || "—");
      const dist = safeFloat(s?.dist_to_hi20_pct, Number.NaN);
      const distClass = Number.isFinite(dist) && dist >= -2 ? "pos" : "muted";
      return `
        <tr>
          <td class="symbol-cell"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(sym)}">${escapeHtml(sym)}</button></td>
          <td class="num">${escapeHtml(formatNumber(s?.close))}</td>
          <td class="num ${s?.bull_regime ? "pos" : "muted"}">${escapeHtml(formatNumber(s?.sma200))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.hi20))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.lo10))}</td>
          <td class="num ${distClass}">${escapeHtml(formatSignedPercent(dist))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.stop_px))}</td>
          <td>${renderSignalBadge(s?.action, s?.buy_signal, s?.exit_signal)}</td>
          <td><button type="button" class="btn btn-xs btn-exec" data-action="quick-trade" data-symbol="${escapeHtml(sym)}" data-side="buy" data-bot="donchian" data-price="${safeFloat(s?.close, "")}" data-stop="${safeFloat(s?.stop_px, "")}" title="Pre-fill ticket for ${escapeHtml(sym)}">⚡</button></td>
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
    return `<tr><td colspan="9" class="empty-state">Awaiting first scheduled Mean-Reversion scan.</td></tr>`;
  }

  return signals
    .map((s) => {
      const sym = String(s?.symbol || "—");
      const rsi2 = safeFloat(s?.rsi2, Number.NaN);
      const ibs = safeFloat(s?.ibs, Number.NaN);
      const rsiClass = Number.isFinite(rsi2) && rsi2 < 10 ? "pos" : Number.isFinite(rsi2) && rsi2 > 70 ? "neg" : "";
      const ibsClass = Number.isFinite(ibs) && ibs < 0.2 ? "pos" : "";
      return `
        <tr>
          <td class="symbol-cell"><button type="button" class="btn-link mono" data-chart-symbol="${escapeHtml(sym)}">${escapeHtml(sym)}</button></td>
          <td class="num">${escapeHtml(formatNumber(s?.close))}</td>
          <td class="num ${s?.bull_regime ? "pos" : "muted"}">${escapeHtml(formatNumber(s?.sma200))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.sma5))}</td>
          <td class="num ${rsiClass}">${escapeHtml(formatNumber(rsi2, 1))}</td>
          <td class="num ${ibsClass}">${escapeHtml(formatNumber(ibs, 2))}</td>
          <td class="num">${escapeHtml(formatNumber(s?.stop_px))}</td>
          <td>${renderSignalBadge(s?.action, s?.buy_signal, s?.exit_signal)}</td>
          <td><button type="button" class="btn btn-xs btn-exec" data-action="quick-trade" data-symbol="${escapeHtml(sym)}" data-side="buy" data-bot="mean_reversion" data-price="${safeFloat(s?.close, "")}" data-stop="${safeFloat(s?.stop_px, "")}" title="Pre-fill ticket for ${escapeHtml(sym)}">⚡</button></td>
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

/**
 * Render Bot Orchestration & Heartbeat cards (workflow status, ON/PAUSE kill switch, Run Now trigger).
 */
export function renderBotOrchestrationHtml({
  heartbeats = [],
  manifest = null,
  pausedBots = {},
  hasPat = false,
  controlUnlocked = false,
} = {}) {
  const bots = [
    {
      id: "turbo_margin",
      label: "TURBO L/S",
      envKey: "BOT_PAUSED_TURBO",
      workflow: "turbo_margin.yml",
      schedule: "Every 30m RTH",
      heartbeatKey: "turbo_margin",
    },
    {
      id: "crypto_turnover",
      label: "CRYPTO 24/7",
      envKey: "BOT_PAUSED_CRYPTO",
      workflow: "crypto_turnover.yml",
      schedule: "Hourly 24/7",
      heartbeatKey: "crypto_turnover",
    },
    {
      id: "donchian",
      label: "DONCHIAN 20/10",
      envKey: "BOT_PAUSED_DONCHIAN",
      workflow: "daily_trade.yml",
      schedule: "Daily RTH",
      heartbeatKey: "daily_trade",
    },
    {
      id: "mean_reversion",
      label: "MEAN-REV RSI(2)",
      envKey: "BOT_PAUSED_MEANREV",
      workflow: "daily_trade.yml",
      schedule: "Daily RTH",
      heartbeatKey: "daily_trade",
    },
    {
      id: "council",
      label: "7-AGENT COUNCIL",
      envKey: "BOT_PAUSED_COUNCIL",
      workflow: "agent_council.yml",
      schedule: "3x/day + Wknd",
      heartbeatKey: "agent_council",
    },
  ];

  const hbByKey = new Map((Array.isArray(heartbeats) ? heartbeats : []).map((h) => [h.key, h]));
  const manifestById = new Map(
    (Array.isArray(manifest?.bots) ? manifest.bots : []).map((m) => [m.id, m])
  );

  return bots
    .map((b) => {
      const paused = Boolean(pausedBots?.[b.id]);
      const hb = hbByKey.get(b.heartbeatKey);
      const mBot = manifestById.get(b.id);
      let statusBadge = `<span class="badge badge-neutral">WAIT</span>`;
      let timeText = "No runs fetched";
      if (hb && hb.status !== "unknown") {
        if (hb.running) {
          statusBadge = `<span class="badge badge-demo">RUNNING</span>`;
        } else if (hb.ok) {
          statusBadge = `<span class="badge badge-open">OK · #${escapeHtml(String(hb.runNumber || ""))}</span>`;
        } else {
          statusBadge = `<span class="badge badge-exit">${escapeHtml(String(hb.conclusion || "FAIL").toUpperCase())}</span>`;
        }
        if (hb.updatedAt) {
          timeText = formatTimestampTR(hb.updatedAt);
        }
      } else if (mBot) {
        const mStatus = String(mBot.status || "").toLowerCase();
        if (mStatus === "ok") {
          statusBadge = `<span class="badge badge-open">OK · SYNC</span>`;
        } else if (mStatus === "dry_run") {
          statusBadge = `<span class="badge badge-demo">DRY RUN</span>`;
        }
        const mTs = mBot.last_run_at || mBot.updated_at;
        if (mTs) {
          timeText = formatTimestampTR(mTs);
        }
      }

      const toggleCls = paused ? "btn-warning" : "btn-ghost-pos";
      const toggleText = paused ? "PAUSED" : "ACTIVE";
      const runDisabled = !hasPat || !controlUnlocked;
      const runTitle = !hasPat
        ? "Add GitHub PAT in GitHub Sync to trigger remotely"
        : !controlUnlocked
        ? "Unlock Control Mode first"
        : `Trigger ${b.workflow} now`;

      return `
        <div class="orch-bot-tile ${paused ? "orch-bot-paused" : ""}">
          <div class="orch-bot-top">
            <span class="orch-bot-name">${escapeHtml(b.label)}</span>
            ${statusBadge}
          </div>
          <div class="orch-bot-meta mono">${escapeHtml(b.schedule)} · ${escapeHtml(timeText)}</div>
          <div class="orch-bot-actions">
            <button type="button" class="btn btn-xs ${toggleCls}" data-action="toggle-bot-pause" data-bot-id="${escapeHtml(b.id)}">${toggleText}</button>
            <button type="button" class="btn btn-xs btn-primary" data-action="run-workflow" data-workflow="${escapeHtml(b.workflow)}" data-bot-id="${escapeHtml(b.id)}" ${runDisabled ? "disabled" : ""} title="${escapeHtml(runTitle)}">▶ Run Now</button>
          </div>
        </div>
      `;
    })
    .join("");
}

export function renderAgentCouncilHtml(councilData = null, { hasPat = false, controlUnlocked = false } = {}) {
  if (!councilData) {
    return `<div class="empty-state">7-Agent AI Council snapshot not loaded yet. Refresh or click <strong>🧪 Dry-Run Debate</strong> once secrets are configured.</div>`;
  }

  const status = String(councilData.status || "awaiting_keys").toLowerCase();
  const provider = String(councilData.provider || "gemini").toUpperCase();
  const models = councilData.models || {};
  const summary = councilData.summary || {};
  const missing = Array.isArray(councilData.missing_secrets) ? councilData.missing_secrets : [];

  const metaStrip = `
    <div class="council-meta-strip">
      <span class="summary-pill">Provider: <strong class="mono">${escapeHtml(provider)}</strong></span>
      <span class="summary-pill">Research/Agents: <strong class="mono">${escapeHtml(String(models.agents || "gemini-4-hydrogen"))}</strong></span>
      <span class="summary-pill">Judge: <strong class="mono">${escapeHtml(String(models.judge || "gemini-3.8-flash"))}</strong></span>
      <span class="summary-pill">Regime: <strong class="mono">${escapeHtml(String(summary.regime || "—"))}</strong></span>
      <span class="summary-pill">Stance: <strong class="mono">${escapeHtml(String(summary.portfolio_stance || "—"))}</strong></span>
      <span class="summary-pill">Pitches: <strong class="mono">${escapeHtml(String(summary.proposals_count ?? 0))}</strong></span>
      <span class="summary-pill">Approved: <strong class="mono pos">${escapeHtml(String(summary.approved_count ?? 0))}</strong></span>
    </div>
  `;

  if (status === "awaiting_keys" || missing.length > 0) {
    const roster = Array.isArray(councilData.roster) ? councilData.roster : [];
    const missingItems = missing
      .map((name) => `<span class="badge badge-demo mono">${escapeHtml(String(name))}</span>`)
      .join(" ");
    const rosterCards = roster
      .map(
        (r) => `
        <div class="council-agent-card">
          <div class="council-agent-top">
            <span class="council-agent-name">${escapeHtml(String(r.name || r.id || "Agent"))}</span>
            <span class="badge badge-council">${escapeHtml(String(r.role || "agent").toUpperCase())}</span>
          </div>
          <div class="council-agent-meta mono">${escapeHtml(String(r.model || models.agents || ""))}</div>
          ${r.focus ? `<div class="council-agent-note">${escapeHtml(String(r.focus))}</div>` : ""}
        </div>`
      )
      .join("");
    return `
      ${metaStrip}
      <div class="council-stage">
        <div class="council-stage-title">Setup Checklist · Isolated 3rd Alpaca Account (COUNCIL)</div>
        <p class="muted" style="margin:4px 0 10px;font-size:0.84rem;">
          Add these GitHub Repository Secrets in <code>Kaichixx/donchian-20-10-bot</code> (Settings → Secrets and variables → Actions) to activate the 7-Agent AI Council without touching MAIN or KAI:
        </p>
        <div class="controls-bar" style="gap:6px;flex-wrap:wrap;margin-bottom:8px;">${missingItems}</div>
        <p class="muted" style="margin:0;font-size:0.78rem;">
          ${hasPat && controlUnlocked ? "Once added, click <strong>🧪 Dry-Run Debate</strong> above to test all 7 agents before placing trades." : "Tip: Connect GitHub Sync and unlock Control Mode to dispatch Dry-Run / Live cycles from this card."}
        </p>
      </div>
      ${rosterCards ? `<div class="council-agents-grid">${rosterCards}</div>` : ""}
    `;
  }

  const brief = councilData.research_brief;
  const briefHtml = brief
    ? `
      <div class="council-stage">
        <div class="council-stage-head">
          <span class="council-stage-title">Stage 1 · Market Research Agent</span>
          <span class="badge ${brief.status === "ok" ? "badge-open" : "badge-exit"}">${escapeHtml(String(brief.regime || brief.status || "—"))}</span>
        </div>
        <p style="margin:6px 0;font-size:0.86rem;">${escapeHtml(String(brief.summary || "No research summary."))}</p>
        <div class="council-meta-strip" style="margin-top:6px;">
          ${(brief.top_opportunities || []).map((sym) => `<span class="badge badge-council mono">OPP ${escapeHtml(String(sym))}</span>`).join("")}
          ${(brief.key_risks || []).slice(0, 3).map((rk) => `<span class="summary-pill">⚠ ${escapeHtml(String(rk))}</span>`).join("")}
        </div>
      </div>
    `
    : "";

  const reports = Array.isArray(councilData.agent_reports) ? councilData.agent_reports : [];
  const agentsHtml = reports.length
    ? `
      <div class="council-stage">
        <div class="council-stage-title">Stage 2 · 5 Specialized Trade-Suggestion Agents</div>
        <div class="council-agents-grid">
          ${reports
            .map((r) => {
              const props = Array.isArray(r.proposals) ? r.proposals : [];
              const propHtml = props.length
                ? props
                    .map(
                      (p) => `
                      <div class="council-pitch">
                        <div class="council-pitch-head">
                          <strong class="mono">${escapeHtml(String(p.side || "buy").toUpperCase())} ${escapeHtml(String(p.symbol || ""))}</strong>
                          <span class="mono muted">${escapeHtml(String(p.confidence_pct ?? 0))}% · SL ${escapeHtml(String(p.stop_atr_mult ?? 2))}x</span>
                        </div>
                        <div class="council-agent-note">${escapeHtml(String(p.thesis || ""))}</div>
                      </div>`
                    )
                    .join("")
                : `<div class="muted" style="font-size:0.78rem;margin-top:6px;">No trade pitched this cycle.</div>`;
              const stanceCls = r.status === "error" ? "badge-exit" : r.stance === "BULLISH" ? "badge-open" : r.stance === "BEARISH" ? "badge-exit" : "badge-neutral";
              return `
                <div class="council-agent-card">
                  <div class="council-agent-top">
                    <span class="council-agent-name">${escapeHtml(String(r.name || r.id || "Agent"))}</span>
                    <span class="badge ${stanceCls}">${escapeHtml(String(r.stance || "NEUTRAL"))}</span>
                  </div>
                  <div class="council-agent-meta mono">${escapeHtml(String(r.model || ""))}</div>
                  ${r.note ? `<div class="council-agent-note">${escapeHtml(String(r.note))}</div>` : ""}
                  ${propHtml}
                </div>
              `;
            })
            .join("")}
        </div>
      </div>
    `
    : "";

  const judge = councilData.judge_verdict || {};
  const execResults = Array.isArray(councilData.execution_results) ? councilData.execution_results : [];
  const rowsHtml = execResults.length
    ? execResults
        .map((res) => {
          const isApprove = String(res.verdict || "").toUpperCase() === "APPROVE";
          const rowCls = isApprove ? "council-verdict-approve" : "council-verdict-reject";
          const allocTxt = safeFloat(res.planned_notional_pct, 0) > 0 ? `${safeFloat(res.planned_notional_pct, 0).toFixed(1)}%` : "—";
          return `
            <tr class="${rowCls}">
              <td class="mono"><strong>${escapeHtml(String(res.symbol || ""))}</strong></td>
              <td class="mono">${escapeHtml(String(res.side || "").toUpperCase())}</td>
              <td><span class="badge ${isApprove ? "badge-open" : "badge-exit"}">${escapeHtml(String(res.verdict || "REJECT"))}</span></td>
              <td class="mono">${escapeHtml(String(res.execution_status || "—"))}</td>
              <td class="mono">${escapeHtml(allocTxt)}</td>
              <td style="font-size:0.8rem;">${escapeHtml(String(res.note || ""))}</td>
            </tr>
          `;
        })
        .join("")
    : `<tr><td colspan="6" class="empty-state">No judge decisions recorded in the latest cycle.</td></tr>`;

  const judgeHtml = `
    <div class="council-stage">
      <div class="council-stage-head">
        <span class="council-stage-title">Stage 3 · Chief Risk Judge Verdict &amp; Execution</span>
        <span class="badge badge-council">${escapeHtml(String(judge.portfolio_stance || "HOLD_CASH"))}</span>
      </div>
      ${judge.verdict_summary ? `<p style="margin:6px 0 10px;font-size:0.85rem;">${escapeHtml(String(judge.verdict_summary))}</p>` : ""}
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Symbol</th>
              <th>Side</th>
              <th>Verdict</th>
              <th>Execution</th>
              <th>Alloc %</th>
              <th>Judge / Guardrail Rationale</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  return `${metaStrip}${briefHtml}${agentsHtml}${judgeHtml}`;
}

