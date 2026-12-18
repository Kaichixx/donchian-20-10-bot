"""Offline deterministic tests for walk-forward backtests, heatmaps, calibration, and privacy compliance."""

from __future__ import annotations

from datetime import UTC, datetime

import numpy as np
import pandas as pd

from bot import common, evidence_engine


def _mock_offline_downloader(symbol: str, period: str = "2y", interval: str = "1d") -> pd.DataFrame:
    df = evidence_engine._generate_synthetic_ohlcv(symbol, n_bars=420)
    # Mix deterministic trend/pullback regimes cleanly
    idx = pd.bdate_range(end=datetime(2026, 12, 17, tzinfo=UTC).date(), periods=len(df), tz="UTC")
    df.index = idx
    rng = np.random.default_rng(abs(hash(symbol)) % 10_000)
    df["Close"] = df["Close"] * (1.0 + rng.normal(0.0, 0.001, len(df)))
    return df


def test_evidence_engine_generates_complete_privacy_safe_json(tmp_path):
    payload = evidence_engine.run_evidence_engine(
        data_dir=tmp_path,
        downloader=_mock_offline_downloader,
        period="2y",
    )

    out_file = tmp_path / "evidence.json"
    assert out_file.exists()
    common.assert_public_snapshot_safe(payload)

    assert set(payload["sleeves"].keys()) == {"donchian", "mean_reversion", "crypto_turnover", "combined"}
    assert set(payload["benchmarks"].keys()) == {"spy_bh", "btc_bh"}
    assert len(payload["sleeves"]["combined"]["nav_curve"]) >= 10
    assert payload["heatmaps"]["donchian"]["n_trials"] == 20
    assert payload["heatmaps"]["mean_reversion"]["n_trials"] == 16
    assert len(payload["heatmaps"]["donchian"]["cells"]) == 20
    assert len(payload["heatmaps"]["mean_reversion"]["cells"]) == 16
    assert 0.0 <= payload["heatmaps"]["donchian"]["pbo"]["pbo_pct"] <= 100.0
    assert 0.0 <= payload["heatmaps"]["mean_reversion"]["pbo"]["pbo_pct"] <= 100.0
    assert len(payload["walk_forward"]["donchian"]) >= 1
    assert payload["calibration"]["sample_count"] > 50
    assert 0.0 <= payload["calibration"]["platt_brier"] <= 1.0
    assert "meta_label" in payload["calibration"]["triple_barrier_models"]
    assert 0.0 <= payload["calibration"]["meta_brier"] <= 1.0
    assert len(payload["calibration"]["reliability_meta"]) >= 1
    assert len(payload["portfolio_risk"]["correlation"]["symbols"]) == 10
    assert len(payload["portfolio_risk"]["correlation"]["corr"]) == 10

    lab = payload["research_lab"]
    assert len(lab["papers"]) == 6
    assert len(lab["side_by_side"]) == 4
    assert "latest_weights" in lab["hrp"]
    assert "hrp_metrics" in lab["hrp"]
    assert "ew_metrics" in lab["hrp"]
    assert "latest_signals" in lab["tsmom"]
    assert lab["gmm_regime"]["current_regime"] in {"Steady State", "Inflation / Trend", "Walking on Ice", "Crisis"}
    assert "models" in lab["meta_labeling"]
    assert "donchian" in lab["overfitting_pbo"]
    assert "mean_reversion" in lab["overfitting_pbo"]
