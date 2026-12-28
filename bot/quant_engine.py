"""
Quant Desk Quantitative Engine: Multi-Factor Ensemble, Kalman Filter, Capital-Turnover Ranker,
and Decision Trace telemetry.

Provides real, deterministic math shared across Donchian, Mean-Reversion, and Crypto Turnover bots:
- Multi-Factor Logit Ensemble: ln(p_Up / p_Down) = F_0 + eta * sum(w_i * f_i(x))
- 1D Scalar Kalman Filter on logit(p) to smooth noisy single-bar probability flips
- Capital-Turnover Ranker: Score = (p * TP_pct - (1 - p) * SL_pct - fee_pct) / hold_hours
  Negative score => automatically skipped (no trade)
- Privacy-safe public telemetry writer (`docs/data/quant_telemetry.json`)
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from bot import common

EPS = 1e-6
MAX_TRACE_ENTRIES = 80
MAX_KALMAN_POINTS = 32


def _clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(val)))


def prob_to_logit(p: float) -> float:
    """Convert probability p in (0, 1) to log-odds ln(p / (1 - p))."""
    p_c = _clamp(p, 0.02, 0.98)
    return math.log(p_c / (1.0 - p_c))


def logit_to_prob(z: float) -> float:
    """Convert log-odds z to probability p in (0, 1)."""
    z_c = _clamp(z, -6.0, 6.0)
    return 1.0 / (1.0 + math.exp(-z_c))


def kalman_filter_logit(
    raw_probs: list[float],
    process_var: float = 0.06,
    measurement_var: float = 0.30,
) -> list[dict[str, float]]:
    """
    1D scalar Kalman filter operating in logit space z = ln(p / (1 - p)).

    Smooths noisy single-bar raw probability estimates so one outlier candle cannot flip
    the trading signal. Returns a list of dicts with `raw_p`, `kalman_p`, `raw_logit`,
    `kalman_logit`, and `gain`.
    """
    if not raw_probs:
        return []

    q = max(float(process_var), 1e-6)
    r = max(float(measurement_var), 1e-6)

    x_est = prob_to_logit(raw_probs[0])
    p_err = 1.0
    out: list[dict[str, float]] = []

    for raw_p in raw_probs:
        z_meas = prob_to_logit(raw_p)
        # Predict step
        p_pred = p_err + q
        # Update step
        k_gain = p_pred / (p_pred + r)
        x_est = x_est + k_gain * (z_meas - x_est)
        p_err = (1.0 - k_gain) * p_pred
        out.append(
            {
                "raw_p": round(_clamp(raw_p, 0.02, 0.98), 4),
                "kalman_p": round(logit_to_prob(x_est), 4),
                "raw_logit": round(z_meas, 4),
                "kalman_logit": round(x_est, 4),
                "gain": round(k_gain, 4),
            }
        )
    return out


def load_event_shock_overrides() -> dict[str, float]:
    """
    Load optional manual event-shock overrides from `EVENT_SHOCK_OVERRIDES` env var.
    Example JSON: {"NVDA": -0.80, "TSLA": -0.50}
    Values are clamped to [-1.0, 1.0]. Returns {} on empty or invalid JSON.
    """
    raw = os.getenv("EVENT_SHOCK_OVERRIDES", "").strip()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    if not isinstance(parsed, dict):
        return {}
    out: dict[str, float] = {}
    for key, val in parsed.items():
        sym = str(key or "").strip().upper()
        if not sym:
            continue
        try:
            num = float(val)
        except (ValueError, TypeError):
            continue
        if math.isfinite(num):
            out[sym] = round(_clamp(num, -1.0, 1.0), 4)
    return out


def compute_event_shock(
    close_series: pd.Series | list[float] | np.ndarray,
    volume_series: pd.Series | list[float] | np.ndarray | None = None,
    *,
    symbol: str = "",
    manual_shock: float | None = None,
    jump_z_threshold: float = 2.5,
) -> dict[str, Any]:
    """
    Quantify unpredictable / idiosyncratic event-shock risk ("black swan / scandal shock"):
    - Detects sudden price-return jumps (|ret_z| >= jump_z_threshold) weighted by relative volume.
    - Measures historical jump frequency and excess kurtosis over the last 60 returns
      to penalize repeat-crash / fat-tail tickers.
    - Supports manual news/scandal overrides via `manual_shock` or `EVENT_SHOCK_OVERRIDES`.
    """
    closes = pd.to_numeric(pd.Series(close_series), errors="coerce").dropna().reset_index(drop=True)
    rets = closes.pct_change().dropna()

    latest_ret_z = 0.0
    jump_freq = 0.0
    excess_kurtosis = 0.0
    rvol = 1.0
    bar_shock = 0.0

    if len(rets) >= 20:
        recent_20 = rets.tail(20)
        std_20 = float(recent_20.std(ddof=0) or 0.0)
        if std_20 > 1e-8:
            latest_ret_z = float(rets.iloc[-1]) / std_20

        # Rolling jump z-scores over trailing 60 returns
        tail_rets = rets.tail(60)
        roll_std = rets.rolling(20).std(ddof=0).shift(1).reindex(tail_rets.index)
        fallback_std = float(tail_rets.std(ddof=0) or 0.0)
        eff_std = roll_std.fillna(fallback_std)
        eff_std = eff_std.where(eff_std > 1e-8)
        z_series = (tail_rets / eff_std).replace([np.inf, -np.inf], np.nan).dropna()
        if len(z_series) > 0:
            jump_freq = float((z_series.abs() >= float(jump_z_threshold)).mean())
            if len(tail_rets) >= 10 and fallback_std > 1e-8:
                m4 = float(((tail_rets - float(tail_rets.mean())) ** 4).mean())
                kurt = (m4 / (fallback_std ** 4)) - 3.0
                if math.isfinite(kurt):
                    excess_kurtosis = _clamp(kurt, 0.0, 12.0)

    if volume_series is not None:
        vols = pd.to_numeric(pd.Series(volume_series), errors="coerce").dropna().reset_index(drop=True)
        if len(vols) >= 20:
            vol_mean = float(vols.iloc[-21:-1].mean() if len(vols) >= 21 else vols.tail(20).mean())
            last_vol = float(vols.iloc[-1])
            if vol_mean > 0.0 and math.isfinite(last_vol):
                rvol = _clamp(last_vol / vol_mean, 0.0, 20.0)

    if abs(latest_ret_z) >= float(jump_z_threshold):
        vol_boost = min(1.5, math.sqrt(max(rvol, 1.0)))
        bar_shock = _clamp((latest_ret_z / 5.0) * vol_boost, -1.0, 1.0)

    resolved_manual: float | None = None
    if manual_shock is not None and math.isfinite(float(manual_shock)):
        resolved_manual = _clamp(float(manual_shock), -1.0, 1.0)
    elif symbol:
        overrides = load_event_shock_overrides()
        sym_key = str(symbol).strip().upper()
        if sym_key in overrides:
            resolved_manual = overrides[sym_key]

    if resolved_manual is not None:
        event_shock = _clamp(resolved_manual + 0.25 * bar_shock, -1.0, 1.0)
    else:
        event_shock = bar_shock

    unpredictability_score = _clamp(
        0.45 * min(1.0, jump_freq * 8.0)
        + 0.25 * min(1.0, excess_kurtosis / 8.0)
        + 0.30 * abs(event_shock),
        0.0,
        1.0,
    )
    tail_risk_mult = round(1.0 + 0.75 * unpredictability_score, 4)
    shock_size_scale = round(max(0.35, 1.0 - 0.55 * unpredictability_score), 4)

    return {
        "event_shock": round(event_shock, 4),
        "bar_shock": round(bar_shock, 4),
        "manual_shock": round(resolved_manual, 4) if resolved_manual is not None else None,
        "latest_ret_z": round(latest_ret_z, 3),
        "rvol": round(rvol, 3),
        "jump_freq": round(jump_freq, 4),
        "excess_kurtosis": round(excess_kurtosis, 3),
        "unpredictability_score": round(unpredictability_score, 4),
        "tail_risk_mult": tail_risk_mult,
        "shock_size_scale": shock_size_scale,
    }


def compute_factor_ensemble(
    *,
    ref_distance_pct: float = 0.0,
    trend_distance_pct: float = 0.0,
    rsi2: float | None = None,
    ibs: float | None = None,
    atr_pct: float = 2.0,
    vix_level: float | None = None,
    event_shock: float = 0.0,
    unpredictability_score: float = 0.0,
    mode: str = "trend",
    eta: float = 0.22,
) -> dict[str, Any]:
    """
    Multi-factor logit ensemble:
        ln(p_Up / p_Down) = F_0 + eta * sum_i (weight_i * f_i(x))

    `mode`:
      - 'trend': rewards breakouts above reference level & strong 200 SMA trend
      - 'mean_reversion': rewards oversold RSI(2)/IBS dips inside an uptrend
      - 'crypto': blends breakout proximity, EMA trend, short-term pullback, and vol regime
    """
    # Normalize each feature to [-2.0, +2.0]
    if mode == "mean_reversion":
        f_ref = _clamp(-ref_distance_pct / 2.5, -2.0, 2.0)
        f_trend = _clamp(trend_distance_pct / 5.0, -2.0, 2.0)
        f_rsi = _clamp((50.0 - float(rsi2)) / 22.0, -2.0, 2.0) if rsi2 is not None else 0.0
        f_ibs = _clamp((0.50 - float(ibs)) * 4.0, -2.0, 2.0) if ibs is not None else 0.0
    elif mode == "crypto":
        f_ref = _clamp(ref_distance_pct / 2.0, -2.0, 2.0)
        f_trend = _clamp(trend_distance_pct / 3.0, -2.0, 2.0)
        f_rsi = _clamp((float(rsi2) - 50.0) / 25.0, -1.5, 1.5) if rsi2 is not None else 0.0
        f_ibs = _clamp((float(ibs) - 0.50) * 3.0, -1.5, 1.5) if ibs is not None else 0.0
    else:  # trend (Donchian)
        f_ref = _clamp((ref_distance_pct + 2.0) / 3.0, -2.0, 2.0)
        f_trend = _clamp(trend_distance_pct / 6.0, -2.0, 2.0)
        f_rsi = _clamp((float(rsi2) - 45.0) / 30.0, -1.5, 1.5) if rsi2 is not None else 0.0
        f_ibs = _clamp((float(ibs) - 0.45) * 2.5, -1.5, 1.5) if ibs is not None else 0.0

    # Volatility regime factor: moderate volatility is constructive, extreme spikes penalize
    if atr_pct <= 0.4:
        f_vol = -0.35
    elif atr_pct <= 4.5:
        f_vol = 0.45
    elif atr_pct <= 8.0:
        f_vol = -0.25
    else:
        f_vol = -1.10

    if vix_level is not None and vix_level > 0:
        if vix_level < 16:
            f_macro = 0.55
        elif vix_level < 22:
            f_macro = 0.10
        elif vix_level < 30:
            f_macro = -0.45 if mode == "trend" else 0.35
        else:
            f_macro = -1.10 if mode == "trend" else 0.15
    else:
        f_macro = 0.0

    weighted_factors = [
        {"name": "Ref Level Δ", "raw": round(f_ref, 3), "weight": 1.35},
        {"name": "Trend Regime", "raw": round(f_trend, 3), "weight": 1.45},
        {"name": "Momentum / RSI(2)", "raw": round(f_rsi, 3), "weight": 1.05},
        {"name": "Bar State (IBS)", "raw": round(f_ibs, 3), "weight": 0.90},
        {"name": "Volatility (ATR%)", "raw": round(f_vol, 3), "weight": 0.75},
        {"name": "Macro / VIX", "raw": round(f_macro, 3), "weight": 0.65},
    ]
    shock_val = _clamp(event_shock, -1.0, 1.0)
    unpred_val = _clamp(unpredictability_score, 0.0, 1.0)
    if abs(shock_val) > 1e-9:
        weighted_factors.append(
            {"name": "Event / Shock", "raw": round(_clamp(shock_val * 2.0, -2.0, 2.0), 3), "weight": 1.25}
        )

    total_contrib = 0.0
    votes_up = 0
    votes_down = 0
    factors_out: list[dict[str, Any]] = []

    for item in weighted_factors:
        contrib = float(eta) * item["weight"] * item["raw"]
        total_contrib += contrib
        if contrib > 0.015:
            vote = "UP"
            votes_up += 1
        elif contrib < -0.015:
            vote = "DOWN"
            votes_down += 1
        else:
            vote = "NEUTRAL"
        factors_out.append(
            {
                "name": item["name"],
                "value": item["raw"],
                "weight": item["weight"],
                "contribution": round(contrib, 4),
                "vote": vote,
            }
        )

    logit = total_contrib
    p_up = logit_to_prob(logit)
    p_down = 1.0 - p_up
    total_votes = len(factors_out)

    return {
        "mode": mode,
        "eta": eta,
        "raw_logit": round(logit, 4),
        "p_up": round(p_up, 4),
        "p_down": round(p_down, 4),
        "votes_up": votes_up,
        "votes_down": votes_down,
        "total_votes": total_votes,
        "consensus_pct": round(p_up * 100.0, 1),
        "event_shock": round(shock_val, 4),
        "unpredictability_score": round(unpred_val, 4),
        "factors": factors_out,
    }


def estimate_sqrt_slippage(
    sigma_daily: float,
    order_notional: float,
    adv_dollars: float,
    impact_c: float = 0.10,
) -> float:
    """Square-root market impact slippage model: c * sigma_daily * sqrt(order_size / ADV)."""
    if sigma_daily <= 0 or order_notional <= 0 or adv_dollars <= 0 or impact_c <= 0:
        return 0.0
    raw = float(impact_c) * float(sigma_daily) * math.sqrt(float(order_notional) / float(adv_dollars))
    return round(_clamp(raw, 0.0, 0.05), 6)


def compute_turnover_score(
    *,
    p_up: float,
    tp_pct: float,
    sl_pct: float,
    fee_pct: float = 0.001,
    hold_hours: float = 24.0,
    spread_pct: float = 0.0,
    slippage_pct: float | None = None,
    order_notional: float = 0.0,
    adv_dollars: float = 0.0,
    sigma_daily: float | None = None,
    impact_c: float = 0.10,
    sigma_trade: float | None = None,
    sample_n: int | None = None,
    confidence_z: float = 1.28,
    unpredictability_score: float = 0.0,
) -> dict[str, Any]:
    """
    Cost- & Confidence-Aware Capital-Turnover Ranker:
        total_cost = fee + slippage + spread / 2
        tail_mult = 1 + 0.5 * unpredictability_score
        EV = p * TP - (1 - p) * (SL * tail_mult) - total_cost
        p_low = p - z * sqrt(p * (1 - p) / n)
        EV_lcb = p_low * TP - (1 - p_low) * (SL * tail_mult) - total_cost
        Score = EV / hold_hours  (and risk-adjusted bps/(hr * sigma))

    Skips trades whenever EV <= 0 or lower-confidence EV <= 0.
    """
    p = _clamp(p_up, 0.01, 0.99)
    tp = max(float(tp_pct), 0.0001)
    sl = max(float(sl_pct), 0.0001)
    fee = max(float(fee_pct), 0.0)
    spread = max(float(spread_pct), 0.0)
    tau = max(float(hold_hours), 0.25)
    unpred = _clamp(unpredictability_score, 0.0, 1.0)
    tail_mult = 1.0 + 0.5 * unpred
    sl_eff = sl * tail_mult

    if slippage_pct is not None:
        slip = max(float(slippage_pct), 0.0)
    else:
        sig_d = float(sigma_daily) if sigma_daily is not None else max(sl * 0.5, 0.01)
        slip = estimate_sqrt_slippage(sig_d, order_notional, adv_dollars, impact_c=impact_c)

    total_cost = fee + slip + (spread * 0.5)
    expected_edge = (p * tp) - ((1.0 - p) * sl_eff) - total_cost

    if sample_n is not None and int(sample_n) > 0:
        se = math.sqrt(p * (1.0 - p) / float(sample_n))
        p_low = _clamp(p - max(0.0, float(confidence_z)) * se, 0.01, p)
    else:
        p_low = p
    expected_edge_lcb = (p_low * tp) - ((1.0 - p_low) * sl_eff) - total_cost

    score = expected_edge / tau
    score_bps_hr = score * 10_000.0
    vol_norm = max(float(sigma_trade) if sigma_trade is not None else (sl * 0.5), 0.005)
    risk_adj_score_bps = (expected_edge / (tau * vol_norm)) * 100.0

    return {
        "p_up": round(p, 4),
        "p_low": round(p_low, 4),
        "tp_pct": round(tp * 100.0, 2),
        "sl_pct": round(sl * 100.0, 2),
        "fee_pct": round(fee * 100.0, 3),
        "spread_pct": round(spread * 100.0, 3),
        "slippage_pct": round(slip * 100.0, 3),
        "total_cost_pct": round(total_cost * 100.0, 3),
        "hold_hours": round(tau, 2),
        "unpredictability_score": round(unpred, 4),
        "tail_risk_mult": round(tail_mult, 4),
        "expected_edge_pct": round(expected_edge * 100.0, 3),
        "expected_edge_lcb_pct": round(expected_edge_lcb * 100.0, 3),
        "score": round(score, 8),
        "score_bps_per_hr": round(score_bps_hr, 2),
        "risk_adj_score_bps": round(risk_adj_score_bps, 2),
        "positive_edge": bool(expected_edge > 0.0 and expected_edge_lcb > 0.0),
    }


def rank_candidates(candidates: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Sort candidate setups descending by `score_bps_per_hr` and classify positive vs skipped.
    """
    ranked = sorted(
        candidates,
        key=lambda c: float(c.get("score_bps_per_hr", -1e9)),
        reverse=True,
    )
    positive_count = 0
    skipped_count = 0
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(ranked, start=1):
        row = dict(item)
        row["rank"] = idx
        is_pos = bool(row.get("positive_edge", float(row.get("score_bps_per_hr", 0)) > 0))
        if is_pos:
            positive_count += 1
            row.setdefault("rank_status", "POSITIVE_EDGE")
        else:
            skipped_count += 1
            row["rank_status"] = "SKIP_NEG_EDGE"
        out.append(row)

    return {
        "ranked": out,
        "total_candidates": len(out),
        "positive_count": positive_count,
        "skipped_negative_edge": skipped_count,
    }


def make_trace_entry(
    *,
    bot: str,
    symbol: str,
    action: str,
    score_bps_per_hr: float,
    p_kalman: float,
    reason: str,
    timestamp: str | None = None,
) -> dict[str, Any]:
    """Create a privacy-safe Decision Trace entry."""
    return {
        "timestamp": timestamp or common.utc_now_iso(),
        "bot": bot,
        "symbol": symbol,
        "action": action,
        "score_bps_per_hr": round(float(score_bps_per_hr), 2),
        "p_kalman": round(_clamp(p_kalman, 0.0, 1.0), 4),
        "reason": str(reason)[:180],
    }


def merge_and_write_quant_telemetry(
    *,
    bot_id: str,
    ranked_entries: list[dict[str, Any]],
    kalman_series: list[dict[str, Any]] | None = None,
    ensemble_spotlight: dict[str, Any] | None = None,
    trace_entries: list[dict[str, Any]] | None = None,
    data_dir: Path | None = None,
    updated_at: str | None = None,
) -> Path:
    """
    Merge a bot's quant telemetry (ranked entries, Kalman curve, ensemble spotlight,
    and decision trace) into `docs/data/quant_telemetry.json` with strict privacy enforcement.
    """
    base_dir = Path(data_dir) if data_dir is not None else common.DOCS_DATA_DIR
    target = base_dir / "quant_telemetry.json"
    now_iso = updated_at or common.utc_now_iso()

    existing: dict[str, Any] = {}
    if target.exists():
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                existing = loaded
        except (OSError, ValueError, TypeError):
            existing = {}

    # Replace only this bot's ranked entries, keep other bots' entries fresh
    prev_ranked = [
        r
        for r in (existing.get("ranked_entries") or [])
        if isinstance(r, dict) and r.get("bot") != bot_id
    ]
    merged_ranked_raw = prev_ranked + list(ranked_entries)
    ranking_result = rank_candidates(merged_ranked_raw)

    # Merge Kalman series per bot (keep last MAX_KALMAN_POINTS per bot)
    kalman_by_bot: dict[str, Any] = dict(existing.get("kalman_by_bot") or {})
    if kalman_series:
        kalman_by_bot[bot_id] = kalman_series[-MAX_KALMAN_POINTS:]

    # Merge ensemble spotlights per bot
    ensembles_by_bot: dict[str, Any] = dict(existing.get("ensembles_by_bot") or {})
    if ensemble_spotlight:
        ensembles_by_bot[bot_id] = ensemble_spotlight

    # Prepend new trace entries and cap total size
    prev_trace = [
        t
        for t in (existing.get("decision_trace") or [])
        if isinstance(t, dict)
    ]
    new_trace = list(trace_entries or [])
    combined_trace = (new_trace + prev_trace)[:MAX_TRACE_ENTRIES]

    payload = {
        "schema_version": common.SCHEMA_VERSION,
        "updated_at": now_iso,
        "formula": {
            "ensemble": "ln(p_Up / p_Down) = F_0 + eta * sum(w_i * f_i(x))",
            "turnover": "Score = (p * TP% - (1 - p) * SL% - fee%) / hold_hours",
            "kalman": "1D scalar Kalman filter in logit space (Q=0.06, R=0.30)",
        },
        "summary": {
            "total_candidates": ranking_result["total_candidates"],
            "positive_edge_count": ranking_result["positive_count"],
            "skipped_negative_edge": ranking_result["skipped_negative_edge"],
            "active_bots": sorted(
                {str(r.get("bot")) for r in ranking_result["ranked"] if r.get("bot")}
            ),
        },
        "ranked_entries": ranking_result["ranked"],
        "kalman_by_bot": kalman_by_bot,
        "ensembles_by_bot": ensembles_by_bot,
        "decision_trace": combined_trace,
    }

    return common._atomic_write_json(target, payload)


def publish_bot_quant_telemetry(
    *,
    bot_id: str,
    signals: list[dict[str, Any]],
    mode: str = "trend",
    hold_hours: float = 120.0,
    data_dir: Path | None = None,
    updated_at: str | None = None,
) -> Path | None:
    """
    Compute multi-factor ensemble, Kalman-filtered probability, Capital-Turnover score,
    and Decision Trace entries from a bot's standard signal list and merge into
    `docs/data/quant_telemetry.json`.
    """
    if not signals:
        return None

    now_iso = updated_at or common.utc_now_iso()
    ranked_entries: list[dict[str, Any]] = []
    trace_entries: list[dict[str, Any]] = []
    best_ensemble: dict[str, Any] | None = None
    best_score = -1e9
    raw_probs_for_kalman: list[float] = []

    for s in signals:
        sym = str(s.get("symbol") or "")
        close = float(s.get("close") or 0.0)
        if not sym or close <= 0:
            continue
        sma200 = float(s.get("sma200") or close)
        atr = float(s.get("atr") or close * 0.018)
        atr_pct = (atr / close * 100.0) if close > 0 else 1.8

        if mode == "mean_reversion":
            sma5 = float(s.get("sma5") or close)
            ref_dist_pct = ((close - sma5) / sma5 * 100.0) if sma5 > 0 else 0.0
            tp_pct = max(abs((sma5 - close) / close), 1.5 * (atr / close))
            sl_pct = max(2.5 * (atr / close), 0.008)
            rsi2 = float(s.get("rsi2")) if s.get("rsi2") is not None else None
            ibs = float(s.get("ibs")) if s.get("ibs") is not None else None
        else:
            hi20 = float(s.get("hi20") or close)
            ref_dist_pct = ((close - hi20) / hi20 * 100.0) if hi20 > 0 else 0.0
            tp_pct = max(4.0 * (atr / close), 0.03)
            sl_pct = max(2.5 * (atr / close), 0.015)
            rsi2 = None
            ibs = None

        trend_dist_pct = ((close - sma200) / sma200 * 100.0) if sma200 > 0 else 0.0

        ens = compute_factor_ensemble(
            ref_distance_pct=ref_dist_pct,
            trend_distance_pct=trend_dist_pct,
            rsi2=rsi2,
            ibs=ibs,
            atr_pct=atr_pct,
            mode=mode,
        )
        raw_probs_for_kalman.append(ens["p_up"])

        turnover = compute_turnover_score(
            p_up=ens["p_up"],
            tp_pct=tp_pct,
            sl_pct=sl_pct,
            fee_pct=0.0005,
            hold_hours=hold_hours,
        )

        sig_label = str(s.get("action") or s.get("signal") or "WAIT")
        if s.get("buy_signal") and not turnover["positive_edge"]:
            sig_label = "SKIP_NEG_EDGE"

        ranked_entries.append(
            {
                "bot": bot_id,
                "symbol": sym,
                "side": "LONG",
                "close": round(close, 2),
                "p_raw": ens["p_up"],
                "p_kalman": ens["p_up"],
                "tp_pct": turnover["tp_pct"],
                "sl_pct": turnover["sl_pct"],
                "hold_hours": turnover["hold_hours"],
                "expected_edge_pct": turnover["expected_edge_pct"],
                "score_bps_per_hr": turnover["score_bps_per_hr"],
                "positive_edge": turnover["positive_edge"],
                "signal": sig_label,
            }
        )

        if turnover["score_bps_per_hr"] > best_score:
            best_score = turnover["score_bps_per_hr"]
            best_ensemble = {"symbol": sym, "bot": bot_id, "p_kalman": ens["p_up"], **ens}

        if s.get("buy_signal"):
            action_name = "BUY_SIGNAL" if turnover["positive_edge"] else "SKIP_NEG_EDGE"
            reason = (
                f"Positive turnover ({turnover['score_bps_per_hr']:+.2f} bps/h, p={ens['p_up']*100:.1f}%)"
                if turnover["positive_edge"]
                else f"Skipped negative edge ({turnover['score_bps_per_hr']:+.2f} bps/h)"
            )
            trace_entries.append(
                make_trace_entry(
                    bot=bot_id,
                    symbol=sym,
                    action=action_name,
                    score_bps_per_hr=turnover["score_bps_per_hr"],
                    p_kalman=ens["p_up"],
                    reason=reason,
                    timestamp=now_iso,
                )
            )
        elif not turnover["positive_edge"] and len(trace_entries) < 4:
            trace_entries.append(
                make_trace_entry(
                    bot=bot_id,
                    symbol=sym,
                    action="SKIP_NEG_EDGE",
                    score_bps_per_hr=turnover["score_bps_per_hr"],
                    p_kalman=ens["p_up"],
                    reason=f"Filtered out: negative turnover ({turnover['score_bps_per_hr']:+.2f} bps/h)",
                    timestamp=now_iso,
                )
            )

    kalman_steps = kalman_filter_logit(raw_probs_for_kalman) if raw_probs_for_kalman else []
    kalman_series = [
        {
            "t": ranked_entries[i]["symbol"],
            "raw_p": kalman_steps[i]["raw_p"],
            "kalman_p": kalman_steps[i]["kalman_p"],
        }
        for i in range(min(len(kalman_steps), len(ranked_entries)))
    ]

    return merge_and_write_quant_telemetry(
        bot_id=bot_id,
        ranked_entries=ranked_entries,
        kalman_series=kalman_series,
        ensemble_spotlight=best_ensemble,
        trace_entries=trace_entries[:8],
        data_dir=data_dir,
        updated_at=now_iso,
    )


# ==========================================================================
# Position Sizing, Volatility Targeting, Kelly & Regime Scaling
# ==========================================================================


def atr_position_size(
    *,
    equity: float,
    close: float,
    atr: float,
    risk_per_trade_pct: float = 1.0,
    sl_atr_mult: float = 2.5,
    max_slot_dollars: float | None = None,
    fractional: bool = False,
    drawdown_scale: float = 1.0,
    regime_scale: float = 1.0,
    shock_scale: float = 1.0,
    kelly_cap_pct: float | None = None,
) -> dict[str, Any]:
    """
    ATR risk-based position sizing:
        shares = (Equity * risk_per_trade * drawdown_scale * regime_scale * shock_scale) / (k * ATR)
    Capped by `max_slot_dollars * shock_scale` (and optional `kelly_cap_pct * Equity`).
    """
    safe_eq = max(0.0, float(equity or 0.0))
    safe_close = max(0.0, float(close or 0.0))
    safe_atr = max(0.0, float(atr or 0.0))
    if safe_eq <= 0.0 or safe_close <= 0.0:
        return {
            "shares": 0.0 if fractional else 0,
            "notional": 0.0,
            "risk_dollars": 0.0,
            "target_risk_dollars": 0.0,
            "stop_distance": 0.0,
            "effective_risk_pct": 0.0,
            "capped_by": "invalid_input",
        }

    dd_s = _clamp(drawdown_scale, 0.0, 2.0)
    reg_s = _clamp(regime_scale, 0.0, 2.0)
    shk_s = _clamp(shock_scale, 0.0, 1.5)
    target_risk = safe_eq * (max(0.0, float(risk_per_trade_pct)) / 100.0) * dd_s * reg_s * shk_s
    k_mult = max(0.1, float(sl_atr_mult))
    stop_dist = max(k_mult * safe_atr, safe_close * 0.002)

    raw_shares = target_risk / stop_dist
    capped_by = "atr_risk"

    if max_slot_dollars is not None:
        slot_cap = max(0.0, float(max_slot_dollars)) * shk_s
        slot_shares = slot_cap / safe_close
        if slot_shares < raw_shares:
            raw_shares = slot_shares
            capped_by = "max_slot"

    if kelly_cap_pct is not None and float(kelly_cap_pct) >= 0.0:
        k_cap_dollars = safe_eq * _clamp(float(kelly_cap_pct), 0.0, 1.0)
        k_shares = k_cap_dollars / safe_close
        if k_shares < raw_shares:
            raw_shares = k_shares
            capped_by = "kelly"

    if fractional:
        shares: float | int = math.floor(max(0.0, raw_shares) * 1_000_000) / 1_000_000
    else:
        shares = math.floor(max(0.0, raw_shares))

    notional = float(shares) * safe_close
    actual_risk = float(shares) * stop_dist
    eff_risk_pct = (actual_risk / safe_eq) * 100.0 if safe_eq > 0 else 0.0

    return {
        "shares": shares,
        "notional": round(notional, 2),
        "risk_dollars": round(actual_risk, 2),
        "target_risk_dollars": round(target_risk, 2),
        "stop_distance": round(stop_dist, 4),
        "effective_risk_pct": round(eff_risk_pct, 4),
        "capped_by": capped_by,
    }


def compute_volatility_target_weight(
    sigma_ann: float,
    target_vol: float = 0.15,
    max_weight: float = 1.0,
) -> float:
    """Inverse-volatility position/sleeve weight: min(max_weight, target_vol / sigma_ann)."""
    if sigma_ann <= 0.0 or target_vol <= 0.0:
        return 0.0
    return round(min(float(max_weight), float(target_vol) / max(float(sigma_ann), 0.01)), 4)


def compute_vol_target_leverage(
    portfolio_vol: float,
    target_vol: float = 0.20,
    l_cap: float = 3.0,
) -> float:
    """Leverage scaling by portfolio annualized volatility: min(L_cap, target_vol / sigma_p)."""
    if portfolio_vol <= 0.0 or target_vol <= 0.0:
        return 1.0
    return round(_clamp(float(target_vol) / max(float(portfolio_vol), 0.01), 0.1, float(l_cap)), 4)


def compute_fractional_kelly(
    p_win: float,
    avg_win_r: float,
    avg_loss_r: float = 1.0,
    fraction: float = 0.25,
    max_cap: float = 0.50,
) -> float:
    """Fractional Kelly allocation fraction: fraction * (p - (1 - p) / (avg_win / avg_loss))."""
    p = _clamp(p_win, 0.01, 0.99)
    b = max(float(avg_win_r), 0.01) / max(float(avg_loss_r), 0.01)
    f_star = p - (1.0 - p) / b
    return round(_clamp(max(0.0, f_star) * max(0.0, float(fraction)), 0.0, float(max_cap)), 4)


def compute_drawdown_scale(current_dd_pct: float, max_dd_pct: float = 15.0) -> float:
    """Gradual size reduction during drawdown: max(0, 1 - |DD| / DD_max)."""
    if max_dd_pct <= 0.0:
        return 1.0
    dd = abs(float(current_dd_pct))
    return round(max(0.0, min(1.0, 1.0 - dd / float(max_dd_pct))), 4)


def compute_vix_regime_scale(
    vix_level: float | None,
    vix_median: float = 18.0,
    lo: float = 0.5,
    hi: float = 1.2,
) -> float:
    """Regime scaling by VIX: clip(VIX_median / VIX, lo, hi)."""
    if vix_level is None or float(vix_level) <= 0.0:
        return 1.0
    return round(_clamp(float(vix_median) / float(vix_level), lo, hi), 4)


# ==========================================================================
# Signal Quality & Dynamic Exit Formulas
# ==========================================================================


def compute_adx(
    high: pd.Series,
    low: pd.Series,
    close: pd.Series,
    period: int = 14,
) -> pd.Series:
    """Compute Wilder ADX(14) trend-strength series."""
    h = pd.Series(high, dtype=float)
    lo = pd.Series(low, dtype=float)
    c = pd.Series(close, dtype=float)
    up_move = h.diff()
    down_move = -lo.diff()
    plus_dm = np.where((up_move > down_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((down_move > up_move) & (down_move > 0), down_move, 0.0)

    tr = pd.concat(
        [
            h - lo,
            (h - c.shift(1)).abs(),
            (lo - c.shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)

    alpha = 1.0 / max(2, int(period))
    atr_s = tr.ewm(alpha=alpha, adjust=False).mean().replace(0.0, np.nan)
    plus_di = 100.0 * pd.Series(plus_dm, index=h.index).ewm(alpha=alpha, adjust=False).mean() / atr_s
    minus_di = 100.0 * pd.Series(minus_dm, index=h.index).ewm(alpha=alpha, adjust=False).mean() / atr_s
    di_sum = (plus_di + minus_di).replace(0.0, np.nan)
    dx = 100.0 * (plus_di - minus_di).abs() / di_sum
    adx = dx.ewm(alpha=alpha, adjust=False).mean().fillna(0.0)
    return adx


def compute_rvol(volume: pd.Series, period: int = 20) -> pd.Series:
    """Relative volume ratio: Volume / SMA(Volume, period)."""
    v = pd.Series(volume, dtype=float)
    sma_v = v.rolling(max(2, int(period)), min_periods=1).mean().replace(0.0, np.nan)
    return (v / sma_v).fillna(1.0)


def compute_breakout_z(close: float, hi_level: float, atr: float) -> float:
    """ATR-normalized Donchian breakout strength: (Close - Highest20) / ATR14."""
    if atr <= 0.0:
        return 0.0
    return round((float(close) - float(hi_level)) / float(atr), 4)


def compute_ou_half_life(close_series: pd.Series | np.ndarray | list[float]) -> float | None:
    """
    Ornstein-Uhlenbeck half-life via OLS on delta_P_t = a + b * P_{t-1}:
        half_life = -ln(2) / b
    Returns None when series is non-reverting (b >= 0) or too short.
    """
    arr = np.asarray(close_series, dtype=float)
    arr = arr[np.isfinite(arr)]
    if len(arr) < 15:
        return None
    y = np.diff(arr)
    x = arr[:-1]
    x_var = np.var(x)
    if x_var <= 1e-12:
        return None
    b = float(np.cov(x, y, ddof=0)[0, 1] / x_var)
    if b >= -1e-6:
        return None
    hl = -math.log(2.0) / b
    return round(min(hl, 500.0), 2)


def compute_hurst_exponent(
    close_series: pd.Series | np.ndarray | list[float],
    max_lag: int = 20,
) -> float:
    """
    Estimate Hurst exponent H from log(std(P_{t+tau} - P_t)) vs log(tau):
      H > 0.5 => trend persistence | H < 0.5 => mean reversion | ~0.5 => random walk.
    """
    arr = np.asarray(close_series, dtype=float)
    arr = arr[np.isfinite(arr) & (arr > 0)]
    if len(arr) < 30:
        return 0.5
    log_p = np.log(arr)
    upper_lag = min(int(max_lag), max(4, len(log_p) // 3))
    lags = list(range(2, upper_lag + 1))
    tau_list: list[float] = []
    valid_lags: list[int] = []
    for lag in lags:
        diffs = log_p[lag:] - log_p[:-lag]
        sd = float(np.std(diffs))
        if sd > 1e-9:
            tau_list.append(math.sqrt(sd))
            valid_lags.append(lag)
    if len(valid_lags) < 3:
        return 0.5
    poly = np.polyfit(np.log(valid_lags), np.log(tau_list), 1)
    h_est = float(poly[0]) * 2.0
    return round(_clamp(h_est, 0.05, 0.95), 4)


def compute_chandelier_stop(
    extreme_since_entry: float,
    atr: float,
    k: float = 2.5,
    side: str = "long",
) -> float:
    """Chandelier trailing stop: Highest_High - k*ATR (long) or Lowest_Low + k*ATR (short)."""
    is_short = str(side).lower() == "short"
    dist = max(0.0, float(k)) * max(0.0, float(atr))
    if is_short:
        return round(float(extreme_since_entry) + dist, 4)
    return round(max(0.01, float(extreme_since_entry) - dist), 4)


def compute_trailing_breakeven_stop(
    entry_px: float,
    current_px: float,
    initial_stop: float,
    trigger_r: float = 1.5,
    side: str = "long",
) -> float:
    """Move protective stop to entry price once unrealized gain reaches `trigger_r` * initial risk."""
    is_short = str(side).lower() == "short"
    risk = abs(float(entry_px) - float(initial_stop))
    if risk <= 0.0:
        return round(float(initial_stop), 4)
    gain = (float(entry_px) - float(current_px)) if is_short else (float(current_px) - float(entry_px))
    r_now = gain / risk
    if r_now >= float(trigger_r):
        if is_short:
            return round(min(float(initial_stop), float(entry_px)), 4)
        return round(max(float(initial_stop), float(entry_px)), 4)
    return round(float(initial_stop), 4)


def should_time_stop(
    bars_held: int,
    half_life: float | None,
    mult: float = 2.0,
    unrealized_r: float = 0.0,
) -> bool:
    """Time stop: exit after N = mult * half_life bars if position shows <= 0.25R progress."""
    if half_life is None or float(half_life) <= 0.0:
        return False
    max_bars = max(2, math.ceil(float(mult) * float(half_life)))
    return bool(int(bars_held) >= max_bars and float(unrealized_r) <= 0.25)


# ==========================================================================
# Probability Calibration (Brier, LogLoss, Reliability, Platt) & Kalman MLE
# ==========================================================================


def brier_score(probs: list[float], outcomes: list[int | float]) -> float:
    """Mean squared probability error: (1/N) * sum((p_i - y_i)^2)."""
    if not probs or len(probs) != len(outcomes):
        return 0.25
    p_arr = np.clip(np.asarray(probs, dtype=float), 0.001, 0.999)
    y_arr = np.asarray(outcomes, dtype=float)
    return round(float(np.mean((p_arr - y_arr) ** 2)), 6)


def log_loss_score(probs: list[float], outcomes: list[int | float]) -> float:
    """Binary cross-entropy log loss."""
    if not probs or len(probs) != len(outcomes):
        return 0.693147
    p_arr = np.clip(np.asarray(probs, dtype=float), 1e-5, 1.0 - 1e-5)
    y_arr = np.asarray(outcomes, dtype=float)
    loss = -(y_arr * np.log(p_arr) + (1.0 - y_arr) * np.log(1.0 - p_arr))
    return round(float(np.mean(loss)), 6)


def reliability_buckets(
    probs: list[float],
    outcomes: list[int | float],
    n_buckets: int = 10,
) -> list[dict[str, Any]]:
    """Bin predictions into decile/percentile buckets comparing predicted vs actual win rate."""
    if not probs or len(probs) != len(outcomes):
        return []
    p_arr = np.clip(np.asarray(probs, dtype=float), 0.0, 1.0)
    y_arr = np.asarray(outcomes, dtype=float)
    bins = max(2, int(n_buckets))
    edges = np.linspace(0.0, 1.0, bins + 1)
    out: list[dict[str, Any]] = []
    for i in range(bins):
        lo, hi = float(edges[i]), float(edges[i + 1])
        mask = (p_arr >= lo) & (p_arr < hi if i < bins - 1 else p_arr <= hi)
        cnt = int(np.sum(mask))
        if cnt > 0:
            out.append(
                {
                    "bucket": f"{round(lo * 100)}-{round(hi * 100)}%",
                    "lo": round(lo, 2),
                    "hi": round(hi, 2),
                    "count": cnt,
                    "pred_mean": round(float(np.mean(p_arr[mask])), 4),
                    "actual_rate": round(float(np.mean(y_arr[mask])), 4),
                }
            )
    return out


def apply_platt_scaling(p: float, a: float, b: float) -> float:
    """Calibrated probability via Platt logistic transform in logit space."""
    z = prob_to_logit(p)
    return round(1.0 / (1.0 + math.exp(-_clamp(float(a) * z + float(b), -8.0, 8.0))), 6)


def fit_platt_scaling(
    probs: list[float],
    outcomes: list[int | float],
    lr: float = 0.08,
    steps: int = 500,
    l2: float = 0.01,
) -> dict[str, float]:
    """Fit logistic calibration parameters (a, b) minimizing regularized LogLoss on logit(p)."""
    if not probs or len(probs) != len(outcomes) or len(probs) < 8:
        return {"a": 1.0, "b": 0.0}
    z_arr = np.asarray([prob_to_logit(p) for p in probs], dtype=float)
    y_arr = np.asarray(outcomes, dtype=float)
    a = 1.0
    b = 0.0
    n = float(len(y_arr))
    for _ in range(int(steps)):
        logits = np.clip(a * z_arr + b, -10.0, 10.0)
        preds = 1.0 / (1.0 + np.exp(-logits))
        err = preds - y_arr
        grad_a = float(np.sum(err * z_arr) / n + l2 * (a - 1.0))
        grad_b = float(np.sum(err) / n + l2 * b)
        a -= lr * grad_a
        b -= lr * grad_b
    a = _clamp(a, 0.05, 5.0)
    b = _clamp(b, -3.0, 3.0)
    return {"a": round(a, 4), "b": round(b, 4)}


def tune_kalman_qr_mle(raw_probs: list[float]) -> dict[str, float]:
    """
    Tune local-level Kalman filter (Q, R) by maximizing 1-step-ahead Gaussian
    innovation log-likelihood in logit space.
    """
    if len(raw_probs) < 10:
        return {"q": 0.06, "r": 0.30, "log_likelihood": 0.0}
    zs = [prob_to_logit(p) for p in raw_probs]
    best_ll = float("-inf")
    best_q, best_r = 0.06, 0.30
    for q in (0.01, 0.03, 0.06, 0.12, 0.25):
        for r in (0.05, 0.15, 0.30, 0.50, 0.80):
            x_est = zs[0]
            p_err = 1.0
            ll = 0.0
            for z in zs[1:]:
                p_pred = p_err + q
                s_var = max(p_pred + r, 1e-6)
                innov = z - x_est
                ll += -0.5 * (math.log(2.0 * math.pi * s_var) + (innov * innov) / s_var)
                k = p_pred / s_var
                x_est = x_est + k * innov
                p_err = (1.0 - k) * p_pred
            if ll > best_ll:
                best_ll = ll
                best_q, best_r = q, r
    return {"q": best_q, "r": best_r, "log_likelihood": round(best_ll, 4)}


# ==========================================================================
# Portfolio Heat, VaR/CVaR, Ledoit-Wolf Shrinkage & Performance Metrics
# ==========================================================================


def compute_portfolio_heat(
    positions: list[dict[str, Any]],
    open_orders: list[dict[str, Any]],
    equity: float,
    unstopped_fallback_pct: float = 0.04,
) -> dict[str, Any]:
    """
    Compute live Portfolio Heat and 'what if all stops hit' dollar risk across positions.
    Matches open stop orders to positions via `common.normalize_symbol_key`.
    """
    safe_eq = max(0.0, float(equity or 0.0))
    open_statuses = {
        "new", "accepted", "pending_new", "accepted_for_bidding",
        "partially_filled", "held", "stopped", "calculated", "pending_replace",
    }
    stops_by_sym: dict[str, list[tuple[str, float]]] = {}
    for o in open_orders or []:
        st = str(o.get("status") or "").strip().lower()
        if st and st not in open_statuses:
            continue
        sp = float(o.get("stop_price") or 0.0)
        if sp <= 0.0:
            continue
        key = common.normalize_symbol_key(o.get("symbol") or "")
        side = str(o.get("side") or "").strip().lower()
        if key:
            stops_by_sym.setdefault(key, []).append((side, sp))

    per_pos: list[dict[str, Any]] = []
    total_risk = 0.0
    stopped_risk = 0.0
    for p in positions or []:
        sym = str(p.get("symbol") or "").upper()
        key = common.normalize_symbol_key(sym)
        qty = float(p.get("qty") or 0.0)
        abs_qty = abs(qty)
        if abs_qty <= 0.0:
            continue
        cur_px = float(p.get("current_price") or p.get("avg_entry_price") or 0.0)
        is_short = qty < 0
        close_side = "buy" if is_short else "sell"
        matching = [sp for side, sp in stops_by_sym.get(key, []) if side == close_side]

        stop_px = None
        if matching:
            stop_px = min(matching) if is_short else max(matching)

        if stop_px is not None and cur_px > 0.0:
            loss_per_sh = max(0.0, stop_px - cur_px) if is_short else max(0.0, cur_px - stop_px)
            risk_usd = abs_qty * loss_per_sh
            stopped_risk += risk_usd
            has_stop = True
        else:
            risk_usd = abs_qty * cur_px * float(unstopped_fallback_pct)
            has_stop = False

        total_risk += risk_usd
        per_pos.append(
            {
                "symbol": sym,
                "side": "short" if is_short else "long",
                "qty": qty,
                "current_px": round(cur_px, 4),
                "stop_px": round(stop_px, 4) if stop_px is not None else None,
                "has_stop": has_stop,
                "risk_usd": round(risk_usd, 2),
                "risk_pct_eq": round((risk_usd / safe_eq) * 100.0, 2) if safe_eq > 0 else 0.0,
            }
        )

    heat_pct = (total_risk / safe_eq) * 100.0 if safe_eq > 0 else 0.0
    stopped_pct = (stopped_risk / safe_eq) * 100.0 if safe_eq > 0 else 0.0
    return {
        "heat_pct": round(heat_pct, 2),
        "total_risk_usd": round(total_risk, 2),
        "what_if_all_stops_hit_usd": round(stopped_risk, 2),
        "what_if_all_stops_hit_pct": round(stopped_pct, 2),
        "per_position": per_pos,
    }


def compute_historical_var_cvar(
    returns: list[float] | np.ndarray | pd.Series,
    alpha: float = 0.05,
) -> dict[str, float]:
    """Historical Value-at-Risk and Conditional VaR (Expected Shortfall) in percent."""
    arr = np.asarray(returns, dtype=float)
    arr = arr[np.isfinite(arr)]
    if len(arr) < 5:
        return {"var_pct": 0.0, "cvar_pct": 0.0}
    q = float(np.quantile(arr, _clamp(alpha, 0.005, 0.25)))
    tail = arr[arr <= q]
    cvar = float(np.mean(tail)) if len(tail) > 0 else q
    return {
        "var_pct": round(max(0.0, -q * 100.0), 2),
        "cvar_pct": round(max(0.0, -cvar * 100.0), 2),
    }


def ledoit_wolf_shrinkage_cov(
    returns_df: pd.DataFrame | np.ndarray,
    weights: np.ndarray | list[float] | None = None,
) -> dict[str, Any]:
    """
    Ledoit-Wolf style shrinkage toward diagonal target cov matrix:
        Sigma_shrunk = (1 - lam) * S + lam * diag(S)
    Returns shrinkage coefficient, correlation matrix, and portfolio annualized vol %.
    """
    if isinstance(returns_df, pd.DataFrame):
        clean = returns_df.dropna(how="any")
        cols = [str(c) for c in clean.columns]
        x = clean.to_numpy(dtype=float)
    else:
        x = np.asarray(returns_df, dtype=float)
        cols = [f"A{i}" for i in range(x.shape[1])] if x.ndim == 2 else []

    if x.ndim != 2 or x.shape[0] < 5 or x.shape[1] < 2:
        return {"shrinkage": 0.0, "symbols": cols, "corr": [], "portfolio_vol_ann_pct": 0.0}

    n, p = x.shape
    xc = x - np.mean(x, axis=0, keepdims=True)
    s_cov = (xc.T @ xc) / float(max(n - 1, 1))
    diag_s = np.diag(np.diag(s_cov))

    # Simplified Ledoit-Wolf shrinkage intensity toward diagonal
    off_norm_sq = float(np.sum((s_cov - diag_s) ** 2))
    lam = _clamp(0.15 + (p / max(n, 1)) * 0.35, 0.05, 0.65) if off_norm_sq > 0 else 0.0
    shrunk = (1.0 - lam) * s_cov + lam * diag_s

    std = np.sqrt(np.maximum(np.diag(shrunk), 1e-12))
    corr = shrunk / np.outer(std, std)
    corr = np.clip(corr, -1.0, 1.0)
    np.fill_diagonal(corr, 1.0)

    if weights is None:
        w = np.full(p, 1.0 / p)
    else:
        w = np.asarray(weights, dtype=float)
        w_sum = float(np.sum(np.abs(w)))
        w = w / w_sum if w_sum > 0 else np.full(p, 1.0 / p)

    port_var = float(max(0.0, w.T @ shrunk @ w))
    ann_vol_pct = math.sqrt(port_var * 252.0) * 100.0

    return {
        "shrinkage": round(lam, 4),
        "symbols": cols,
        "corr": [[round(float(corr[i, j]), 3) for j in range(p)] for i in range(p)],
        "portfolio_vol_ann_pct": round(ann_vol_pct, 2),
    }


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(float(z) / math.sqrt(2.0)))


def compute_performance_metrics(
    daily_returns: list[float] | np.ndarray | pd.Series,
    trade_r_multiples: list[float] | None = None,
    rf_annual: float = 0.0,
    n_trials: int = 1,
    periods_per_year: int = 252,
) -> dict[str, Any]:
    """
    Compute portfolio & trade-level evidence metrics:
      Sharpe, Sortino, Calmar, Max Drawdown, CAGR, t-stat, Deflated Sharpe Ratio,
      Win Rate, Avg Win R, Avg Loss R, Expectancy R, Profit Factor, SQN.
    """
    ret = np.asarray(daily_returns, dtype=float)
    ret = ret[np.isfinite(ret)]
    n_days = len(ret)

    if n_days >= 2:
        cum = np.cumprod(1.0 + ret)
        total_ret_pct = (cum[-1] - 1.0) * 100.0
        years = max(n_days / float(periods_per_year), 1.0 / float(periods_per_year))
        cagr = ((max(cum[-1], 1e-6)) ** (1.0 / years) - 1.0) if cum[-1] > 0 else -1.0
        cagr_pct = cagr * 100.0

        peaks = np.maximum.accumulate(np.insert(cum, 0, 1.0))[1:]
        dds = (cum / np.maximum(peaks, 1e-9)) - 1.0
        max_dd_pct = abs(float(np.min(dds))) * 100.0

        rf_daily = rf_annual / float(periods_per_year)
        excess = ret - rf_daily
        std_d = float(np.std(excess, ddof=1))
        sharpe = (float(np.mean(excess)) / std_d) * math.sqrt(periods_per_year) if std_d > 1e-12 else 0.0

        downside = excess[excess < 0.0]
        down_std = float(np.sqrt(np.mean(downside ** 2))) if len(downside) > 0 else 0.0
        sortino = (float(np.mean(excess)) / down_std) * math.sqrt(periods_per_year) if down_std > 1e-12 else sharpe
        ann_vol_pct = std_d * math.sqrt(periods_per_year) * 100.0
        calmar = (cagr_pct / max(max_dd_pct, 0.01)) if max_dd_pct > 0 else 0.0
        sharpe_t_stat = sharpe * math.sqrt(years)

        # Deflated Sharpe Ratio probability vs expected max SR over N parameter trials
        k_trials = max(1, int(n_trials))
        sr_bench = 0.0 if k_trials <= 1 else math.sqrt(2.0 * math.log(k_trials)) / math.sqrt(max(n_days / 21.0, 1.0))
        sr_std = math.sqrt(max(1.0 / max(n_days - 1, 1), 1e-6))
        dsr = _norm_cdf((sharpe - sr_bench) / max(sr_std * math.sqrt(periods_per_year) * 0.15, 0.25))
    else:
        total_ret_pct = cagr_pct = max_dd_pct = sharpe = sortino = ann_vol_pct = calmar = sharpe_t_stat = 0.0
        dsr = 0.5

    trades = [float(r) for r in (trade_r_multiples or []) if math.isfinite(float(r))]
    n_trades = len(trades)
    if n_trades > 0:
        wins = [r for r in trades if r > 0.0]
        losses = [abs(r) for r in trades if r <= 0.0]
        win_rate = len(wins) / float(n_trades)
        loss_rate = 1.0 - win_rate
        avg_win_r = float(np.mean(wins)) if wins else 0.0
        avg_loss_r = float(np.mean(losses)) if losses else 0.0
        avg_r = float(np.mean(trades))
        expectancy_r = win_rate * avg_win_r - loss_rate * avg_loss_r
        gross_win = float(np.sum(wins))
        gross_loss = float(np.sum(losses))
        profit_factor = (gross_win / gross_loss) if gross_loss > 1e-9 else (10.0 if gross_win > 0 else 0.0)
        r_std = float(np.std(trades, ddof=1)) if n_trades >= 2 else 1.0
        sqn = (math.sqrt(n_trades) * avg_r / r_std) if r_std > 1e-9 else 0.0
    else:
        win_rate = avg_win_r = avg_loss_r = avg_r = expectancy_r = profit_factor = sqn = 0.0

    return {
        "total_return_pct": round(total_ret_pct, 2),
        "cagr_pct": round(cagr_pct, 2),
        "ann_vol_pct": round(ann_vol_pct, 2),
        "max_drawdown_pct": round(max_dd_pct, 2),
        "sharpe": round(sharpe, 3),
        "sortino": round(sortino, 3),
        "calmar": round(calmar, 3),
        "sharpe_t_stat": round(sharpe_t_stat, 2),
        "deflated_sharpe": round(dsr, 3),
        "win_rate_pct": round(win_rate * 100.0, 1),
        "avg_win_r": round(avg_win_r, 3),
        "avg_loss_r": round(avg_loss_r, 3),
        "avg_r": round(avg_r, 3),
        "expectancy_r": round(expectancy_r, 3),
        "profit_factor": round(profit_factor, 2),
        "sqn": round(sqn, 2),
        "n_trades": n_trades,
    }


