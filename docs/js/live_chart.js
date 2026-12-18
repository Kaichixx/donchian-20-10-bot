/**
 * Pure SVG live candlestick chart renderer with EMA(20), volume histogram,
 * Entry/SL/TP overlays, and interactive bar hit-targets.
 * Zero DOM dependency so Node.js tests can verify output cleanly.
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatPriceCompact(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "—";
  const abs = Math.abs(num);
  if (abs >= 1000) {
    return num.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  if (abs >= 1) return num.toFixed(2);
  if (abs >= 0.01) return num.toFixed(4);
  return num.toFixed(6);
}

export function formatVolumeCompact(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0";
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  if (num >= 1) return String(Math.round(num));
  return num.toFixed(4);
}

export function computeEma(values, period = 20) {
  if (!Array.isArray(values) || !values.length) return [];
  const p = Math.max(2, Number(period) || 20);
  const k = 2 / (p + 1);
  const result = [];
  let prev = null;
  for (let i = 0; i < values.length; i += 1) {
    const val = Number(values[i]);
    if (!Number.isFinite(val)) {
      result.push(prev);
      continue;
    }
    if (prev === null) {
      prev = val;
    } else {
      prev = val * k + prev * (1 - k);
    }
    result.push(prev);
  }
  return result;
}

function formatBarTimestamp(iso, timeframe = "15Min") {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  if (timeframe === "1D") {
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return dt.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatBarReadoutHtml({
  bar,
  symbol = "SPY",
  timeframe = "15Min",
  source = "demo",
  prevClose = null,
} = {}) {
  if (!bar) {
    return `<span class="chart-readout-muted">${escapeHtml(symbol)} · ${escapeHtml(timeframe)} · awaiting bars</span>`;
  }
  const close = Number(bar.c);
  const open = Number(bar.o);
  const high = Number(bar.h);
  const low = Number(bar.l);
  const ref = Number.isFinite(Number(prevClose)) && Number(prevClose) > 0 ? Number(prevClose) : open;
  const chgPct = ref > 0 ? ((close - ref) / ref) * 100 : 0;
  const chgClass = chgPct >= 0 ? "val-pos" : "val-neg";
  const sign = chgPct >= 0 ? "+" : "";

  const sourceLabel =
    source === "alpaca-crypto"
      ? "LIVE CRYPTO"
      : source === "alpaca-iex"
      ? "ALPACA IEX"
      : source === "demo-fallback"
      ? "SIM FALLBACK"
      : "DEMO BARS";

  const timeLabel = formatBarTimestamp(bar.t, timeframe);
  return `
    <span class="chart-readout-sym">${escapeHtml(symbol)}</span>
    <span class="chart-source-pill">${escapeHtml(sourceLabel)}</span>
    <span class="chart-readout-time">${escapeHtml(timeLabel)}</span>
    <span class="chart-readout-kv">O <b>$${formatPriceCompact(open)}</b></span>
    <span class="chart-readout-kv">H <b>$${formatPriceCompact(high)}</b></span>
    <span class="chart-readout-kv">L <b>$${formatPriceCompact(low)}</b></span>
    <span class="chart-readout-kv">C <b class="${chgClass}">$${formatPriceCompact(close)} (${sign}${chgPct.toFixed(2)}%)</b></span>
    <span class="chart-readout-kv">V <b>${formatVolumeCompact(bar.v)}</b></span>
  `;
}

export function renderCandlestickChartSvg({
  symbol = "SPY",
  timeframe = "15Min",
  bars = [],
  entryPrice = null,
  stopLoss = null,
  takeProfit = null,
  activeIdx = null,
  width = 880,
  height = 310,
} = {}) {
  const safeBars = Array.isArray(bars)
    ? bars.filter(
        (b) =>
          b &&
          Number.isFinite(Number(b.o)) &&
          Number.isFinite(Number(b.h)) &&
          Number.isFinite(Number(b.l)) &&
          Number.isFinite(Number(b.c))
      )
    : [];

  if (!safeBars.length) {
    return `
      <svg class="live-candle-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Live candlestick chart">
        <rect x="0" y="0" width="${width}" height="${height}" fill="rgba(12, 8, 12, 0.72)" rx="10" />
        <text x="${width / 2}" y="${height / 2}" text-anchor="middle" fill="#b48a94" font-size="13" font-family="ui-monospace, monospace">
          No candlestick bars available for ${escapeHtml(symbol)} (${escapeHtml(timeframe)})
        </text>
      </svg>
    `;
  }

  const pad = { top: 18, right: 78, bottom: 24, left: 12 };
  const plotW = Math.max(120, width - pad.left - pad.right);
  const innerH = Math.max(120, height - pad.top - pad.bottom);
  const priceH = Math.round(innerH * 0.76);
  const volTop = pad.top + priceH + 8;
  const volH = Math.max(22, height - pad.bottom - volTop);

  let rawMin = Infinity;
  let rawMax = -Infinity;
  let maxVol = 1;
  for (const b of safeBars) {
    if (b.l < rawMin) rawMin = b.l;
    if (b.h > rawMax) rawMax = b.h;
    if ((b.v || 0) > maxVol) maxVol = b.v;
  }

  const overlays = [
    { key: "ENTRY", price: Number(entryPrice), color: "#38bdf8" },
    { key: "SL", price: Number(stopLoss), color: "#ff2e4c" },
    { key: "TP", price: Number(takeProfit), color: "#10b981" },
  ].filter((o) => Number.isFinite(o.price) && o.price > 0);

  // Include overlay levels in Y-scale if within +/- 25% of visible range
  const span0 = Math.max(rawMax - rawMin, rawMax * 0.004 || 1);
  for (const ov of overlays) {
    if (ov.price >= rawMin - span0 * 1.2 && ov.price <= rawMax + span0 * 1.2) {
      if (ov.price < rawMin) rawMin = ov.price;
      if (ov.price > rawMax) rawMax = ov.price;
    }
  }

  const span = Math.max(rawMax - rawMin, rawMax * 0.004 || 0.01);
  const yMin = rawMin - span * 0.08;
  const yMax = rawMax + span * 0.08;
  const yOf = (price) =>
    pad.top + priceH - ((price - yMin) / Math.max(yMax - yMin, 1e-9)) * priceH;

  const stepX = plotW / safeBars.length;
  const bodyW = Math.max(2, Math.min(12, stepX * 0.64));
  const xCenterOf = (idx) => pad.left + stepX * idx + stepX / 2;

  // Gridlines + Y-axis labels
  const gridLevels = 4;
  let gridSvg = "";
  for (let g = 0; g <= gridLevels; g += 1) {
    const frac = g / gridLevels;
    const price = yMin + (yMax - yMin) * frac;
    const y = yOf(price).toFixed(1);
    gridSvg += `<line x1="${pad.left}" y1="${y}" x2="${pad.left + plotW}" y2="${y}" stroke="rgba(255, 68, 92, 0.12)" stroke-dasharray="3 4" />`;
    gridSvg += `<text x="${pad.left + plotW + 6}" y="${Number(y) + 3}" fill="#a88c94" font-size="10" font-family="ui-monospace, monospace">${formatPriceCompact(price)}</text>`;
  }

  // Time labels along bottom
  const labelCount = Math.min(5, safeBars.length);
  let xLabelsSvg = "";
  if (labelCount >= 2) {
    for (let k = 0; k < labelCount; k += 1) {
      const idx = Math.round((k * (safeBars.length - 1)) / (labelCount - 1));
      const cx = xCenterOf(idx).toFixed(1);
      const lbl = formatBarTimestamp(safeBars[idx].t, timeframe);
      xLabelsSvg += `<text x="${cx}" y="${height - 6}" text-anchor="middle" fill="#8f727b" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(lbl)}</text>`;
    }
  }

  // EMA(20) overlay path
  const closes = safeBars.map((b) => b.c);
  const ema20 = computeEma(closes, 20);
  const emaPts = ema20
    .map((val, i) => (val === null ? null : `${xCenterOf(i).toFixed(1)},${yOf(val).toFixed(1)}`))
    .filter(Boolean);
  const emaSvg =
    emaPts.length > 1
      ? `<polyline fill="none" stroke="rgba(245, 158, 11, 0.88)" stroke-width="1.6" points="${emaPts.join(" ")}" />`
      : "";

  // Volume bars + Candlesticks + interactive columns
  let volSvg = "";
  let candlesSvg = "";
  let hitTargetsSvg = "";
  for (let i = 0; i < safeBars.length; i += 1) {
    const b = safeBars[i];
    const bullish = b.c >= b.o;
    const color = bullish ? "#10b981" : "#ff2e4c";
    const volFill = bullish ? "rgba(16, 185, 129, 0.28)" : "rgba(255, 46, 76, 0.30)";
    const cx = xCenterOf(i);
    const vH = Math.max(1.5, ((b.v || 0) / Math.max(maxVol, 1e-9)) * (volH - 2));
    const vY = volTop + volH - vH;
    volSvg += `<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${vY.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${vH.toFixed(1)}" fill="${volFill}" rx="0.6" />`;

    const yH = yOf(b.h);
    const yL = yOf(b.l);
    const yO = yOf(b.o);
    const yC = yOf(b.c);
    const bTop = Math.min(yO, yC);
    const bHeight = Math.max(1.6, Math.abs(yC - yO));

    candlesSvg += `<line x1="${cx.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="1.15" />`;
    candlesSvg += `<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${bTop.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bHeight.toFixed(1)}" fill="${color}" rx="0.8" />`;

    const isHover = activeIdx === i;
    if (isHover) {
      hitTargetsSvg += `<line x1="${cx.toFixed(1)}" y1="${pad.top}" x2="${cx.toFixed(1)}" y2="${volTop + volH}" stroke="rgba(255, 255, 255, 0.32)" stroke-dasharray="3 3" />`;
    }
    hitTargetsSvg += `<rect class="chart-hit-col" data-bar-idx="${i}" x="${(pad.left + i * stepX).toFixed(1)}" y="${pad.top}" width="${stepX.toFixed(2)}" height="${priceH + volH + 8}" fill="transparent" />`;
  }

  // Position overlays (Entry, SL, TP)
  let overlaySvg = "";
  for (const ov of overlays) {
    if (ov.price < yMin || ov.price > yMax) continue;
    const y = yOf(ov.price).toFixed(1);
    overlaySvg += `<line x1="${pad.left}" y1="${y}" x2="${pad.left + plotW}" y2="${y}" stroke="${ov.color}" stroke-width="1.2" stroke-dasharray="5 3" />`;
    overlaySvg += `<rect x="${pad.left + 4}" y="${Number(y) - 10}" width="78" height="14" rx="3" fill="rgba(12, 8, 12, 0.88)" stroke="${ov.color}" stroke-width="0.8" />`;
    overlaySvg += `<text x="${pad.left + 8}" y="${Number(y)}" fill="${ov.color}" font-size="9" font-weight="700" font-family="ui-monospace, monospace">${ov.key} ${formatPriceCompact(ov.price)}</text>`;
  }

  // Latest close line + Y-axis badge
  const last = safeBars[safeBars.length - 1];
  const lastY = yOf(last.c);
  const lastColor = last.c >= last.o ? "#10b981" : "#ff2e4c";
  const lastCx = xCenterOf(safeBars.length - 1);
  const lastBadgeSvg = `
    <line x1="${pad.left}" y1="${lastY.toFixed(1)}" x2="${pad.left + plotW}" y2="${lastY.toFixed(1)}" stroke="${lastColor}" stroke-opacity="0.48" stroke-dasharray="2 3" />
    <circle class="chart-live-dot" cx="${lastCx.toFixed(1)}" cy="${lastY.toFixed(1)}" r="3.2" fill="${lastColor}" />
    <rect x="${pad.left + plotW + 2}" y="${(lastY - 9).toFixed(1)}" width="72" height="18" rx="4" fill="${lastColor}" />
    <text x="${pad.left + plotW + 38}" y="${(lastY + 3).toFixed(1)}" text-anchor="middle" fill="#09070a" font-size="10" font-weight="700" font-family="ui-monospace, monospace">${formatPriceCompact(last.c)}</text>
  `;

  return `
    <svg class="live-candle-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(symbol)} ${escapeHtml(timeframe)} candlestick chart">
      <rect x="0" y="0" width="${width}" height="${height}" fill="rgba(12, 7, 11, 0.78)" rx="10" />
      <line x1="${pad.left}" y1="${volTop - 4}" x2="${pad.left + plotW}" y2="${volTop - 4}" stroke="rgba(255, 68, 92, 0.14)" />
      ${gridSvg}
      ${volSvg}
      ${emaSvg}
      ${overlaySvg}
      ${candlesSvg}
      ${lastBadgeSvg}
      ${xLabelsSvg}
      ${hitTargetsSvg}
    </svg>
  `;
}
