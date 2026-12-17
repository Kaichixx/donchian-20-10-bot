"""Unit tests for bot/quant_engine.py and bot/crypto_turnover_bot.py."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from bot import common, crypto_turnover_bot, quant_engine


def _make_ohlcv(n: int = 80, drift: float = 0.003, start: float = 100.0) -> pd.DataFrame:
    idx = pd.date_range("2026-12-01", periods=n, freq="h", tz="UTC")
    closes = [start * ((1.0 + drift) ** i) for i in range(n)]
    close_s = pd.Series(closes, index=idx)
    high_s = close_s * 1.012
    low_s = close_s * 0.988
    open_s = close_s * 0.998
    vol_s = pd.Series(np.full(n, 1000.0), index=idx)
    return pd.DataFrame(
        {"Open": open_s, "High": high_s, "Low": low_s, "Close": close_s, "Volume": vol_s},
        index=idx,
    )


def test_kalman_filter_smooths_single_bar_spike():
    raw = [0.60, 0.61, 0.60, 0.62, 0.25, 0.61]
    res = quant_engine.kalman_filter_logit(raw)
    assert len(res) == len(raw)
    # Single-bar drop to 0.25 should be damped by Kalman filter (stays well above 0.25)
    assert res[4]["kalman_p"] > 0.40
    assert res[4]["kalman_p"] < 0.62


def test_compute_turnover_score_rewards_faster_capital_turnover():
    fast = quant_engine.compute_turnover_score(
        p_up=0.65, tp_pct=0.03, sl_pct=0.015, fee_pct=0.001, hold_hours=5.0
    )
    slow = quant_engine.compute_turnover_score(
        p_up=0.65, tp_pct=0.05, sl_pct=0.015, fee_pct=0.001, hold_hours=20.0
    )
    assert fast["positive_edge"] is True
    assert slow["positive_edge"] is True
    assert fast["score_bps_per_hr"] > slow["score_bps_per_hr"]


def test_compute_turnover_score_flags_negative_edge():
    bad = quant_engine.compute_turnover_score(
        p_up=0.35, tp_pct=0.02, sl_pct=0.02, fee_pct=0.0025, hold_hours=8.0
    )
    assert bad["positive_edge"] is False
    assert bad["score_bps_per_hr"] < 0


def test_factor_ensemble_directionality():
    bull = quant_engine.compute_factor_ensemble(
        ref_distance_pct=2.0, trend_distance_pct=8.0, rsi2=70.0, ibs=0.85, atr_pct=2.0, mode="crypto"
    )
    bear = quant_engine.compute_factor_ensemble(
        ref_distance_pct=-4.0, trend_distance_pct=-8.0, rsi2=20.0, ibs=0.10, atr_pct=9.0, mode="crypto"
    )
    assert bull["p_up"] > 0.55
    assert bear["p_up"] < 0.45
    assert len(bull["factors"]) == 6


def test_parse_crypto_client_order_id():
    cid = common.make_client_order_id("crypto_", "entry", "BTC/USD")
    assert cid.startswith("crypto_")
    assert common.parse_bot_from_client_order_id(cid) == "crypto_turnover"


def test_crypto_turnover_bot_dry_run_publishes_privacy_safe_snapshots(tmp_path: Path):
    uptrend_df = _make_ohlcv(n=80, drift=0.004, start=100.0)
    downtrend_df = _make_ohlcv(n=80, drift=-0.004, start=100.0)

    def fake_fetcher(yf_sym: str):
        return uptrend_df if yf_sym in {"BTC-USD", "SOL-USD"} else downtrend_df

    client = common.AlpacaClient(api_key="", secret_key="")
    snap = crypto_turnover_bot.run_bot(
        alpaca=client,
        alloc_pct=0.20,
        data_dir=tmp_path,
        bar_fetcher=fake_fetcher,
    )

    assert snap["bot_id"] == "crypto_turnover"
    assert snap["summary"]["total_tickers"] == len(crypto_turnover_bot.CRYPTO_PAIRS)
    assert snap["summary"]["skipped_negative_edge"] >= 1

    # Verify manifest, bot snapshot, and quant_telemetry.json were written and are valid JSON
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert any(b["id"] == "crypto_turnover" for b in manifest["bots"])

    telemetry = json.loads((tmp_path / "quant_telemetry.json").read_text(encoding="utf-8"))
    assert telemetry["summary"]["total_candidates"] == len(crypto_turnover_bot.CRYPTO_PAIRS)
    assert "crypto_turnover" in telemetry["kalman_by_bot"]
    assert "crypto_turnover" in telemetry["ensembles_by_bot"]
    assert len(telemetry["decision_trace"]) >= 1

    # Strict privacy guard check
    common.assert_public_snapshot_safe(snap)
    common.assert_public_snapshot_safe(telemetry)


@pytest.mark.parametrize("sym,expected", [("BTCUSD", "BTC/USD"), ("ETH/USD", "ETH/USD"), ("SOL-USD", "SOL/USD")])
def test_normalize_crypto_symbol(sym: str, expected: str):
    assert crypto_turnover_bot._normalize_alpaca_crypto_symbol(sym) == expected


def test_turbo_margin_bot_detects_long_and_short_and_publishes_telemetry(tmp_path: Path):
    from bot import turbo_margin_bot

    cid = common.make_client_order_id("turbo_", "short", "TQQQ")
    assert cid.startswith("turbo_")
    assert common.parse_bot_from_client_order_id(cid) == "turbo_margin"

    up_df = _make_ohlcv(n=70, drift=0.004, start=50.0)
    down_df = _make_ohlcv(n=70, drift=-0.004, start=50.0)

    def fake_fetcher(sym: str):
        return up_df if sym in {"TQQQ", "SOXL", "NVDA"} else down_df

    client = common.AlpacaClient(api_key="", secret_key="")
    snap = turbo_margin_bot.run_bot(
        alpaca=client,
        data_dir=tmp_path,
        bar_fetcher=fake_fetcher,
    )
    assert snap["bot_id"] == "turbo_margin"
    assert snap["summary"]["long_signals"] >= 1
    assert snap["summary"]["short_signals"] >= 1
    common.assert_public_snapshot_safe(snap)

    telemetry = json.loads((tmp_path / "quant_telemetry.json").read_text(encoding="utf-8"))
    sides = {r["side"] for r in telemetry["ranked_entries"]}
    assert "LONG" in sides and "SHORT" in sides
