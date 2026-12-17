/**
 * Zero-dependency interactive SVG Portfolio Equity Curve renderer.
 * Pure functions — zero DOM dependency, resilient to empty/single-point/flat/NaN data.
 */

import { formatCurrency, formatSignedCurrency, formatSignedPercent, safeFloat } from "./state.js";

/**
 * Clean portfolio history series and compute return & max drawdown metrics.
 */
export function computeChartMetrics(history) {
  const rawEquity = Array.isArray(history?.equity) ? history.equity : [];
  const rawTimestamps = Array.isArray(history?.timestamp) ? history.timestamp : [];

  const points = [];
  for (let i = 0; i < rawEquity.length; i += 1) {
    const val = safeFloat(rawEquity[i], Number.NaN);
    if (!Number.isFinite(val)) {
      continue;
    }
    const ts = safeFloat(rawTimestamps[i], i);
    points.push({ ts, equity: val });
  }

  if (points.length === 0) {
    return {
      points: [],
      startEquity: null,
      endEquity: null,
      minEquity: null,
      maxEquity: null,
      baseValue: null,
      returnUsd: 0,
      returnPct: 0,
      maxDrawdownPct: 0,
    };
  }

  const startEquity = points[0].equity;
  const endEquity = points[points.length - 1].equity;
  const baseCandidate = safeFloat(history?.base_value, Number.NaN);
  const baseValue =
    Number.isFinite(baseCandidate) && baseCandidate > 0 ? baseCandidate : startEquity;

  let minEquity = points[0].equity;
  let maxEquity = points[0].equity;
  let peak = points[0].equity;
  let maxDrawdownPct = 0;

  for (const pt of points) {
    if (pt.equity < minEquity) minEquity = pt.equity;
    if (pt.equity > maxEquity) maxEquity = pt.equity;
    if (pt.equity > peak) {
      peak = pt.equity;
    } else if (peak > 0) {
      const dd = ((pt.equity - peak) / peak) * 100;
      if (dd < maxDrawdownPct) {
        maxDrawdownPct = dd;
      }
    }
  }

  const returnUsd = endEquity - baseValue;
  const returnPct = baseValue > 0 ? (returnUsd / baseValue) * 100 : 0;

  return {
    points,
    startEquity,
    endEquity,
    minEquity,
    maxEquity,
    baseValue,
    returnUsd,
    returnPct,
    maxDrawdownPct,
  };
}

/**
 * Render a clean, valid SVG string for the portfolio equity curve.
 * Handles empty, single-point, flat, and NaN-containing series without producing NaN coordinates.
 */
export function renderEquityCurveSvg(history, options = {}) {
  const width = Math.max(240, safeFloat(options.width, 640));
  const height = Math.max(120, safeFloat(options.height, 210));
  const padLeft = 14;
  const padRight = 76;
  const padTop = 18;
  const padBottom = 26;
  const plotW = Math.max(10, width - padLeft - padRight);
  const plotH = Math.max(10, height - padTop - padBottom);

  const metrics = computeChartMetrics(history);

  if (metrics.points.length === 0) {
    return [
      `<svg class="equity-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Portfolio equity curve unavailable">`,
      `  <rect x="0" y="0" width="${width}" height="${height}" fill="transparent" />`,
      `  <line x1="${padLeft}" y1="${(height / 2).toFixed(1)}" x2="${(width - padLeft).toFixed(1)}" y2="${(height / 2).toFixed(1)}" stroke="#243047" stroke-dasharray="4 4" stroke-width="1" />`,
      `  <text x="${(width / 2).toFixed(1)}" y="${(height / 2 - 8).toFixed(1)}" text-anchor="middle" fill="#94a3b8" font-size="12" font-family="ui-monospace, monospace">No equity history available for this timeframe</text>`,
      `</svg>`,
    ].join("\n");
  }

  const isPositive = metrics.returnUsd >= 0;
  const strokeColor = isPositive ? "#10b981" : "#f43f5e";
  const gradId = isPositive ? "eqGradPos" : "eqGradNeg";

  const minVal = Math.min(metrics.minEquity, metrics.baseValue);
  const maxVal = Math.max(metrics.maxEquity, metrics.baseValue);
  const span = maxVal - minVal;
  const isFlat = span < 1e-6;
  const yMin = isFlat ? minVal - 1 : minVal - span * 0.08;
  const yMax = isFlat ? maxVal + 1 : maxVal + span * 0.08;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const mapY = (val) => {
    const ratio = (val - yMin) / ySpan;
    return padTop + plotH * (1 - ratio);
  };

  const count = metrics.points.length;
  const coords = metrics.points.map((pt, idx) => {
    const x =
      count === 1
        ? padLeft + plotW / 2
        : padLeft + (idx / (count - 1)) * plotW;
    const y = mapY(pt.equity);
    return { x, y, equity: pt.equity };
  });

  // If only 1 point, draw a horizontal segment across the plot so it renders visibly
  const lineCoords =
    coords.length === 1
      ? [
          { x: padLeft, y: coords[0].y, equity: coords[0].equity },
          { x: padLeft + plotW, y: coords[0].y, equity: coords[0].equity },
        ]
      : coords;

  const polylinePoints = lineCoords
    .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");

  const firstPt = lineCoords[0];
  const lastPt = lineCoords[lineCoords.length - 1];
  const bottomY = (padTop + plotH).toFixed(1);
  const areaPoints = `${firstPt.x.toFixed(1)},${bottomY} ${polylinePoints} ${lastPt.x.toFixed(1)},${bottomY}`;

  const baselineY = mapY(metrics.baseValue);
  const maxLabelY = padTop + 10;
  const minLabelY = padTop + plotH - 2;
  const lastLabelY = Math.max(padTop + 10, Math.min(padTop + plotH - 4, lastPt.y + 4));
  const labelX = (padLeft + plotW + 6).toFixed(1);

  const ariaSummary = `Portfolio equity curve: ${formatCurrency(metrics.endEquity)}, return ${formatSignedCurrency(metrics.returnUsd)} (${formatSignedPercent(metrics.returnPct)}), max drawdown ${metrics.maxDrawdownPct.toFixed(2)}%`;

  return [
    `<svg class="equity-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${ariaSummary}">`,
    `  <defs>`,
    `    <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">`,
    `      <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.32" />`,
    `      <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.01" />`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <line x1="${padLeft}" y1="${padTop}" x2="${(padLeft + plotW).toFixed(1)}" y2="${padTop}" stroke="#1f2937" stroke-width="1" />`,
    `  <line x1="${padLeft}" y1="${bottomY}" x2="${(padLeft + plotW).toFixed(1)}" y2="${bottomY}" stroke="#1f2937" stroke-width="1" />`,
    `  <line x1="${padLeft}" y1="${baselineY.toFixed(1)}" x2="${(padLeft + plotW).toFixed(1)}" y2="${baselineY.toFixed(1)}" stroke="#475569" stroke-dasharray="4 4" stroke-width="1" />`,
    `  <polygon points="${areaPoints}" fill="url(#${gradId})" />`,
    `  <polyline points="${polylinePoints}" fill="none" stroke="${strokeColor}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />`,
    `  <circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="3.8" fill="${strokeColor}" stroke="#0b0f17" stroke-width="1.5" />`,
    `  <text x="${labelX}" y="${maxLabelY.toFixed(1)}" fill="#94a3b8" font-size="10.5" font-family="ui-monospace, monospace">${formatCurrency(metrics.maxEquity, 0)}</text>`,
    `  <text x="${labelX}" y="${minLabelY.toFixed(1)}" fill="#94a3b8" font-size="10.5" font-family="ui-monospace, monospace">${formatCurrency(metrics.minEquity, 0)}</text>`,
    `  <text x="${labelX}" y="${lastLabelY.toFixed(1)}" fill="${strokeColor}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">${formatCurrency(metrics.endEquity, 0)}</text>`,
    `  <text x="${padLeft}" y="${(height - 7).toFixed(1)}" fill="#64748b" font-size="10.5" font-family="ui-monospace, monospace">Base ${formatCurrency(metrics.baseValue, 0)} · Return ${formatSignedCurrency(metrics.returnUsd)} (${formatSignedPercent(metrics.returnPct)}) · Max DD ${metrics.maxDrawdownPct.toFixed(2)}%</text>`,
    `</svg>`,
  ].join("\n");
}
