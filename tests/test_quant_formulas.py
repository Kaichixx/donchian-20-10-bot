"""Unit tests for institutional quantitative formulas and extended risk guardrails."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import numpy as np
import pandas as pd
import pytest

from bot import common, quant_engine


def test_atr_position_size_respects_risk_slot_kelly_and_invalid_inputs():
    res = quant_engine.atr_position_size(
        equity=100_000.0,
        close=100.0,
        atr=2.0,
        risk_per_trade_pct=1.0,
        sl_atr_mult=2.5,
        max_slot_dollars=35_000.0,
    )
    # 1% of 100k = $1000 risk; stop dist = 2.5 * 2 = $5 => 200 shares ($20,000 notional)
    assert res["shares"] == 200
    assert res["notional"] == 20_000.0
    assert res["risk_dollars"] == 1_000.0
    assert res["capped_by"] == "atr_risk"

    # Tight stop capped by max_slot
    capped = quant_engine.atr_position_size(
        equity=100_000.0,
        close=100.0,
        atr=0.5,
        risk_per_trade_pct=2.0,
        sl_atr_mult=1.0,
        max_slot_dollars=10_000.0,
    )
    assert capped["shares"] == 100
    assert capped["capped_by"] == "max_slot"

    # Fractional crypto mode and Kelly cap
    crypto = quant_engine.atr_position_size(
        equity=100_000.0,
        close=50_000.0,
        atr=1_500.0,
        risk_per_trade_pct=1.0,
        sl_atr_mult=1.5,
        fractional=True,
        kelly_cap_pct=0.05,
    )
    assert 0.0 < crypto["shares"] <= 0.1
    assert crypto["capped_by"] == "kelly"

    bad = quant_engine.atr_position_size(equity=0.0, close=100.0, atr=2.0)
    assert bad["shares"] == 0
    assert bad["capped_by"] == "invalid_input"


def test_vol_targeting_kelly_drawdown_and_vix_scales():
    assert quant_engine.compute_volatility_target_weight(0.30, target_vol=0.15) == pytest.approx(0.5, rel=1e-4)
    assert quant_engine.compute_vol_target_leverage(0.10, target_vol=0.20, l_cap=3.0) == pytest.approx(2.0, rel=1e-4)

    kelly = quant_engine.compute_fractional_kelly(p_win=0.60, avg_win_r=1.5, avg_loss_r=1.0, fraction=0.25)
    # f* = 0.6 - 0.4/1.5 = 0.3333; quarter Kelly ~ 0.0833
    assert 0.08 <= kelly <= 0.09
    assert quant_engine.compute_fractional_kelly(p_win=0.25, avg_win_r=1.0, avg_loss_r=1.0) == 0.0

    assert quant_engine.compute_drawdown_scale(current_dd_pct=5.0, max_dd_pct=10.0) == 0.5
    assert quant_engine.compute_drawdown_scale(current_dd_pct=15.0, max_dd_pct=10.0) == 0.0
    assert quant_engine.compute_vix_regime_scale(36.0, vix_median=18.0, lo=0.5, hi=1.2) == 0.5
    assert quant_engine.compute_vix_regime_scale(10.0, vix_median=18.0, lo=0.5, hi=1.2) == 1.2
    assert quant_engine.compute_vix_regime_scale(None) == 1.0


def test_slippage_and_cost_confidence_aware_turnover_score():
    slip = quant_engine.estimate_sqrt_slippage(sigma_daily=0.02, order_notional=100_000.0, adv_dollars=10_000_000.0, impact_c=0.10)
    # 0.10 * 0.02 * sqrt(0.01) = 0.0002 (2 bps)
    assert slip == pytest.approx(0.0002, rel=1e-4)

    thin = quant_engine.compute_turnover_score(
        p_up=0.58,
        tp_pct=0.04,
        sl_pct=0.03,
        fee_pct=0.001,
        spread_pct=0.002,
        order_notional=25_000.0,
        adv_dollars=500_000.0,
        sigma_daily=0.03,
        hold_hours=24.0,
        sample_n=5,
        confidence_z=1.28,
    )
    deep = quant_engine.compute_turnover_score(
        p_up=0.58,
        tp_pct=0.04,
        sl_pct=0.03,
        fee_pct=0.001,
        spread_pct=0.0002,
        order_notional=25_000.0,
        adv_dollars=500_000_000.0,
        sigma_daily=0.015,
        hold_hours=24.0,
        sample_n=500,
        confidence_z=1.28,
    )
    assert thin["p_low"] < deep["p_low"]
    assert thin["slippage_pct"] > deep["slippage_pct"]
    assert thin["positive_edge"] is False
    assert deep["positive_edge"] is True
    assert "risk_adj_score_bps" in deep


def test_signal_quality_and_exit_formulas():
    n = 120
    t = np.arange(n, dtype=float)
    trend = 100.0 + t * 0.5
    high = pd.Series(trend + 1.5)
    low = pd.Series(trend - 1.5)
    close = pd.Series(trend)
    vol = pd.Series(np.concatenate([np.full(n - 1, 1000.0), [2500.0]]))

    adx = quant_engine.compute_adx(high, low, close, period=14)
    assert float(adx.iloc[-1]) > 25.0

    rvol = quant_engine.compute_rvol(vol, period=20)
    assert float(rvol.iloc[-1]) > 2.0

    assert quant_engine.compute_breakout_z(close=105.0, hi_level=100.0, atr=2.5) == 2.0

    # Mean-reverting AR(1) series for half-life & Hurst < 0.5
    rng = np.random.default_rng(42)
    mr = [100.0]
    for _ in range(180):
        mr.append(100.0 + 0.65 * (mr[-1] - 100.0) + float(rng.normal(0.0, 0.5)))
    hl = quant_engine.compute_ou_half_life(mr)
    assert hl is not None and 0.5 < hl < 10.0
    assert quant_engine.compute_hurst_exponent(trend) > quant_engine.compute_hurst_exponent(mr)

    assert quant_engine.compute_chandelier_stop(extreme_since_entry=120.0, atr=2.0, k=2.5, side="long") == 115.0
    assert quant_engine.compute_chandelier_stop(extreme_since_entry=80.0, atr=2.0, k=2.5, side="short") == 85.0

    # Trailing breakeven triggers at +1.5R
    assert quant_engine.compute_trailing_breakeven_stop(100.0, 103.5, 98.0, trigger_r=1.5, side="long") == 100.0
    assert quant_engine.compute_trailing_breakeven_stop(100.0, 101.0, 98.0, trigger_r=1.5, side="long") == 98.0

    assert quant_engine.should_time_stop(bars_held=10, half_life=4.0, mult=2.0, unrealized_r=0.1) is True
    assert quant_engine.should_time_stop(bars_held=10, half_life=4.0, mult=2.0, unrealized_r=0.8) is False


def test_calibration_kalman_mle_heat_var_lw_and_metrics():
    probs = [0.2, 0.3, 0.7, 0.8, 0.85, 0.15, 0.65, 0.4, 0.9, 0.1] * 3
    outcomes = [0, 0, 1, 1, 1, 0, 1, 0, 1, 0] * 3

    bs = quant_engine.brier_score(probs, outcomes)
    ll = quant_engine.log_loss_score(probs, outcomes)
    assert bs < 0.08
    assert ll < 0.35

    buckets = quant_engine.reliability_buckets(probs, outcomes, n_buckets=5)
    assert len(buckets) >= 3
    assert buckets[-1]["actual_rate"] > buckets[0]["actual_rate"]

    platt = quant_engine.fit_platt_scaling(probs, outcomes)
    assert platt["a"] > 0.0
    cal_hi = quant_engine.apply_platt_scaling(0.85, platt["a"], platt["b"])
    cal_lo = quant_engine.apply_platt_scaling(0.15, platt["a"], platt["b"])
    assert cal_hi > cal_lo

    mle = quant_engine.tune_kalman_qr_mle(probs)
    assert mle["q"] in (0.01, 0.03, 0.06, 0.12, 0.25)
    assert mle["r"] in (0.05, 0.15, 0.30, 0.50, 0.80)

    heat = quant_engine.compute_portfolio_heat(
        positions=[
            {"symbol": "SPY", "qty": "100", "current_price": "500.0"},
            {"symbol": "BTC/USD", "qty": "0.5", "current_price": "60000.0"},
        ],
        open_orders=[
            {"symbol": "SPY", "side": "sell", "stop_price": "490.0", "status": "new"},
        ],
        equity=100_000.0,
        unstopped_fallback_pct=0.04,
    )
    # SPY stop risk = 100 * (500-490) = 1000; BTC unstopped fallback = 30000 * 0.04 = 1200 => 2200 (2.2%)
    assert heat["what_if_all_stops_hit_usd"] == 1_000.0
    assert heat["total_risk_usd"] == 2_200.0
    assert heat["heat_pct"] == 2.2

    var_res = quant_engine.compute_historical_var_cvar([-0.04, -0.02, -0.01, 0.01, 0.02, 0.03, 0.01, -0.03, 0.0, 0.02])
    assert var_res["cvar_pct"] >= var_res["var_pct"] > 0.0

    rng = np.random.default_rng(7)
    base = rng.normal(0.0005, 0.01, size=60)
    ret_df = pd.DataFrame({"SPY": base, "QQQ": base * 1.2 + rng.normal(0, 0.002, 60)})
    lw = quant_engine.ledoit_wolf_shrinkage_cov(ret_df)
    assert lw["symbols"] == ["SPY", "QQQ"]
    assert 0.0 < lw["shrinkage"] < 1.0
    assert lw["corr"][0][1] > 0.7

    metrics = quant_engine.compute_performance_metrics(
        daily_returns=ret_df["SPY"].tolist(),
        trade_r_multiples=[1.8, -1.0, 2.2, 0.5, -0.8, 1.4],
        n_trials=10,
    )
    assert metrics["n_trades"] == 6
    assert metrics["profit_factor"] > 1.5
    assert 0.0 <= metrics["deflated_sharpe"] <= 1.0


def test_data_freshness_and_extended_entry_guardrails(monkeypatch):
    now = datetime(2026, 12, 18, 15, 0, tzinfo=UTC)
    assert common.check_data_freshness(now - timedelta(minutes=5), max_age_minutes=15, now_utc=now)["fresh"] is True
    stale = common.check_data_freshness(now - timedelta(minutes=45), max_age_minutes=15, now_utc=now)
    assert stale["fresh"] is False

    monkeypatch.setenv("MAX_PORTFOLIO_HEAT_PCT", "3.0")
    monkeypatch.setenv("DRAWDOWN_SCALE_MAX_PCT", "10.0")
    monkeypatch.setenv("RISK_PER_TRADE_PCT", "1.5")

    res_heat = common.check_entry_guardrails(
        account={"equity": "98000", "last_equity": "100000"},
        positions=[{"symbol": "SPY", "qty": "100", "current_price": "500"}],
        open_orders=[{"symbol": "SPY", "side": "sell", "stop_price": "460", "status": "new"}],
        bot_id="donchian",
    )
    # 100 * (500-460) = $4000 heat on $98k equity => 4.08% >= 3.0% cap; dd = -2% -> dd_scale = 0.8
    assert res_heat["allowed"] is False
    assert res_heat["action"] == "MAX_HEAT_CAP"
    assert res_heat["drawdown_scale"] == 0.8
    assert res_heat["risk_per_trade_pct"] == 1.5

    res_stale = common.check_entry_guardrails(
        account={"equity": "100000", "last_equity": "100000"},
        positions=[],
        bot_id="donchian",
        data_age_minutes=90.0,
        max_data_age_minutes=30.0,
    )
    assert res_stale["allowed"] is False
    assert res_stale["action"] == "STALE_DATA_HALT"
