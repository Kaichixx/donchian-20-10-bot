"""Offline deterministic unit tests for bot/quant_research.py white-paper implementations."""

from __future__ import annotations

from datetime import UTC, datetime

import numpy as np
import pandas as pd

from bot import quant_research


def _make_bars(
    seed: int,
    n_bars: int = 240,
    drift: float = 0.0005,
    vol: float = 0.015,
    base_px: float = 100.0,
) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    idx = pd.bdate_range(end=datetime(2026, 12, 17, tzinfo=UTC).date(), periods=n_bars, tz="UTC")
    rets = rng.normal(drift, vol, n_bars)
    # Add periodic pullbacks + breakouts so both trend & mean-rev setups appear cleanly
    for i in range(40, n_bars, 25):
        rets[i : min(n_bars, i + 3)] -= vol * 1.4
        if i + 4 < n_bars:
            rets[i + 4 : min(n_bars, i + 8)] += vol * 1.3
    close = base_px * np.cumprod(1.0 + rets)
    high = close * (1.0 + np.abs(rng.normal(0.006, 0.004, n_bars)))
    low = close * (1.0 - np.abs(rng.normal(0.006, 0.004, n_bars)))
    open_ = np.roll(close, 1)
    open_[0] = base_px
    vol_s = 1_000_000.0 * (1.0 + np.abs(rng.normal(0.0, 0.4, n_bars)))
    return pd.DataFrame(
        {"Open": open_, "High": high, "Low": low, "Close": close, "Volume": vol_s},
        index=idx,
    )


def test_hrp_weights_penalize_correlated_cluster_and_backtest_runs():
    rng = np.random.default_rng(42)
    idx = pd.bdate_range(end=datetime(2026, 12, 17, tzinfo=UTC).date(), periods=220, tz="UTC")
    f1 = rng.normal(0.0004, 0.025, 220)
    ret_df = pd.DataFrame(
        {
            "A1": f1 + rng.normal(0.0, 0.004, 220),
            "A2": f1 + rng.normal(0.0, 0.004, 220),
            "B": rng.normal(0.0003, 0.015, 220),
            "C_LOW": rng.normal(0.0002, 0.006, 220),
        },
        index=idx,
    )

    hrp = quant_research.compute_hrp_weights(ret_df)
    weights = hrp["weights"]
    assert abs(sum(weights.values()) - 1.0) < 1e-4
    assert len(hrp["ordered_symbols"]) == 4
    assert hrp["hrp_vol_ann_pct"] <= hrp["ew_vol_ann_pct"]
    assert weights["C_LOW"] > weights["A1"]

    bt = quant_research.backtest_hrp_vs_equal_weight(ret_df, lookback=60, rebalance_every=15)
    assert bt["oos_days"] >= 150
    assert len(bt["hrp_nav_curve"]) >= 10
    assert len(bt["ew_nav_curve"]) >= 10
    assert bt["delta"]["verdict"] in {"READY TO PROMOTE", "SHADOW ONLY"}


def test_aqr_man_tsmom_causal_backtest():
    bars = {
        "SPY": _make_bars(1, n_bars=240, drift=0.0007, vol=0.011, base_px=500.0),
        "QQQ": _make_bars(2, n_bars=240, drift=0.0009, vol=0.016, base_px=420.0),
        "GLD": _make_bars(3, n_bars=240, drift=0.0004, vol=0.010, base_px=240.0),
        "NVDA": _make_bars(4, n_bars=240, drift=0.0012, vol=0.025, base_px=130.0),
    }
    res = quant_research.backtest_aqr_man_tsmom(bars, list(bars.keys()))
    assert len(res["daily_returns"]) >= 150
    assert len(res["nav_curve"]) >= 10
    assert "sharpe" in res["metrics"]
    assert "max_drawdown_pct" in res["metrics"]
    assert len(res["latest_signals"]) == 4
    assert all(sig["ewma_ann_vol_pct"] > 0 for sig in res["latest_signals"])


def test_two_sigma_diagonal_gmm_and_walk_forward_regime():
    rng = np.random.default_rng(17)
    x_calm = rng.normal([0.05, 0.12, 0.00, 0.25], [0.02, 0.02, 0.02, 0.05], (120, 4))
    x_crisis = rng.normal([-0.10, 0.42, -0.02, 0.80], [0.04, 0.06, 0.04, 0.06], (80, 4))
    x_all = np.vstack([x_calm, x_crisis])

    model = quant_research.fit_diagonal_gmm(x_all, n_components=4)
    probs = quant_research.predict_gmm_proba(x_all[-5:], model)
    assert probs.shape == (5, 4)
    assert np.allclose(np.sum(probs, axis=1), 1.0, atol=1e-5)

    bars = {
        "SPY": _make_bars(10, n_bars=240, drift=0.0005, vol=0.012, base_px=500.0),
        "QQQ": _make_bars(11, n_bars=240, drift=0.0007, vol=0.015, base_px=430.0),
        "GLD": _make_bars(12, n_bars=240, drift=0.0003, vol=0.009, base_px=250.0),
        "XLE": _make_bars(13, n_bars=240, drift=0.0002, vol=0.017, base_px=90.0),
    }
    spy_ret = bars["SPY"]["Close"].pct_change().fillna(0.0)
    dates = [str(d.date()) for d in spy_ret.index]
    gmm_oos = quant_research.run_two_sigma_regime_model(bars, dates, spy_ret.tolist())

    assert gmm_oos["current_regime"] in {"Steady State", "Inflation / Trend", "Walking on Ice", "Crisis"}
    assert abs(sum(gmm_oos["probabilities"].values()) - 1.0) < 1e-2
    assert 0.30 <= gmm_oos["current_risk_scale"] <= 1.10
    assert gmm_oos["oos_days"] >= 50
    assert gmm_oos["verdict"] in {"READY TO PROMOTE", "SHADOW ONLY"}


def test_triple_barrier_meta_labeling_and_jane_street_utility():
    assert quant_research.compute_jane_street_utility([0.01] * 25) > 0.0
    neg_u = quant_research.compute_jane_street_utility([-0.01] * 25)
    assert neg_u == 0.0
    assert str(neg_u) != "-0.0"

    bars = {
        "SPY": _make_bars(21, n_bars=260, drift=0.0006, vol=0.014, base_px=500.0),
        "QQQ": _make_bars(22, n_bars=260, drift=0.0008, vol=0.018, base_px=420.0),
        "NVDA": _make_bars(23, n_bars=260, drift=0.0010, vol=0.025, base_px=130.0),
        "BTC-USD": _make_bars(24, n_bars=260, drift=0.0009, vol=0.030, base_px=80000.0),
    }
    res = quant_research.evaluate_triple_barrier_meta_labeling(
        bars,
        list(bars.keys()),
        max_hold=8,
        embargo_bars=5,
    )
    assert res["total_events"] >= 40
    assert res["oos_events"] >= 10
    assert set(res["models"].keys()) == {"raw_logit", "kalman_logit", "platt_logit", "meta_label"}
    for m in res["models"].values():
        assert 0.0 <= m["brier"] <= 1.0
        assert m["log_loss"] > 0.0
        # 10% daily portfolio scaling prevents artificial ~98% single-trade compounding distortion
        assert 0.0 <= m["max_dd_pct"] < 80.0
    assert len(res["feature_weights"]) == 9
    assert res["verdict"] in {"READY TO PROMOTE", "SHADOW ONLY"}


def test_cscv_pbo_distinguishes_robust_and_short_inputs():
    rng = np.random.default_rng(99)
    robust_trials = rng.normal(0.0025, 0.010, (160, 6))
    pbo_ok = quant_research.compute_cscv_pbo(robust_trials, n_blocks=8)
    assert pbo_ok["n_splits"] == 70
    assert pbo_ok["n_trials"] == 6
    assert 0.0 <= pbo_ok["pbo_pct"] <= 100.0
    assert pbo_ok["overfit_risk"] in {"LOW", "MODERATE", "HIGH"}

    short = quant_research.compute_cscv_pbo(np.zeros((10, 3)), n_blocks=8)
    assert short["n_splits"] == 0
    assert short["overfit_risk"] == "UNKNOWN"
