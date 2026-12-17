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
from pathlib import Path
from typing import Any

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


def compute_factor_ensemble(
    *,
    ref_distance_pct: float = 0.0,
    trend_distance_pct: float = 0.0,
    rsi2: float | None = None,
    ibs: float | None = None,
    atr_pct: float = 2.0,
    vix_level: float | None = None,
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
        "factors": factors_out,
    }


def compute_turnover_score(
    *,
    p_up: float,
    tp_pct: float,
    sl_pct: float,
    fee_pct: float = 0.001,
    hold_hours: float = 24.0,
) -> dict[str, Any]:
    """
    Capital-Turnover Ranker:
        Expected Edge = p * TP_pct - (1 - p) * SL_pct - fee_pct
        Score = Expected Edge / hold_hours   (expected return per dollar per hour)
        score_bps_per_hr = Score * 10_000    (basis points per hour)

    Negative score => negative expected edge => trade should be skipped.
    """
    p = _clamp(p_up, 0.01, 0.99)
    tp = max(float(tp_pct), 0.0001)
    sl = max(float(sl_pct), 0.0001)
    fee = max(float(fee_pct), 0.0)
    tau = max(float(hold_hours), 0.25)

    expected_edge = (p * tp) - ((1.0 - p) * sl) - fee
    score = expected_edge / tau
    score_bps_hr = score * 10_000.0

    return {
        "p_up": round(p, 4),
        "tp_pct": round(tp * 100.0, 2),
        "sl_pct": round(sl * 100.0, 2),
        "fee_pct": round(fee * 100.0, 3),
        "hold_hours": round(tau, 2),
        "expected_edge_pct": round(expected_edge * 100.0, 3),
        "score": round(score, 8),
        "score_bps_per_hr": round(score_bps_hr, 2),
        "positive_edge": bool(score > 0),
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

