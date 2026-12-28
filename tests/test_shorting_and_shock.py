"""Unit tests for event-shock / unpredictability math, math-gated Donchian shorting, and chunked crypto exits."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import pytest

from bot import common, crypto_turnover_bot, donchian_bot, quant_engine


def _make_ohlcv(closes: list[float], volumes: list[float] | None = None, spread: float = 1.0, start: str = "2026-01-02") -> pd.DataFrame:
    dates = pd.bdate_range(start=start, periods=len(closes))
    close_arr = np.array(closes, dtype=float)
    vol_arr = np.array(volumes, dtype=float) if volumes is not None else np.full(len(closes), 1_000_000.0)
    return pd.DataFrame(
        {
            "Open": close_arr,
            "High": close_arr + spread,
            "Low": close_arr - spread,
            "Close": close_arr,
            "Volume": vol_arr,
        },
        index=dates,
    )


def test_compute_event_shock_calm_vs_crash_vs_repeat_jumps_and_manual(monkeypatch):
    # Calm drifting series
    calm_closes = [100.0 * (1.001 ** i) for i in range(90)]
    calm = quant_engine.compute_event_shock(calm_closes)
    assert calm["event_shock"] == 0.0
    assert calm["bar_shock"] == 0.0
    assert calm["manual_shock"] is None
    assert calm["unpredictability_score"] < 0.2
    assert calm["shock_size_scale"] > 0.85

    # Sudden crash jump on heavy volume
    crash_closes = list(calm_closes[:-1]) + [calm_closes[-2] * 0.82]
    crash_vols = [1_000_000.0] * 89 + [4_000_000.0]
    crash = quant_engine.compute_event_shock(crash_closes, crash_vols, symbol="NVDA")
    assert crash["bar_shock"] < -0.5
    assert crash["event_shock"] < -0.5
    assert crash["rvol"] > 2.0
    assert crash["unpredictability_score"] > calm["unpredictability_score"]
    assert crash["shock_size_scale"] < calm["shock_size_scale"]

    # Manual override via EVENT_SHOCK_OVERRIDES env var
    monkeypatch.setenv("EVENT_SHOCK_OVERRIDES", '{"NVDA": -0.80}')
    manual = quant_engine.compute_event_shock(calm_closes, symbol="NVDA")
    assert manual["manual_shock"] == -0.8
    assert manual["event_shock"] == -0.8
    assert manual["unpredictability_score"] > calm["unpredictability_score"]

    # Repeated crashes -> high jump_freq / kurtosis -> smaller shock_size_scale
    rng_closes = [100.0]
    for i in range(1, 90):
        step = -0.14 if i in {35, 50, 65, 80} else (0.002 if i % 2 == 0 else -0.001)
        rng_closes.append(rng_closes[-1] * (1.0 + step))
    monkeypatch.delenv("EVENT_SHOCK_OVERRIDES", raising=False)
    repeat_crash = quant_engine.compute_event_shock(rng_closes, symbol="SCANDAL")
    assert repeat_crash["jump_freq"] > calm["jump_freq"]
    assert repeat_crash["shock_size_scale"] < calm["shock_size_scale"]
    assert repeat_crash["tail_risk_mult"] > 1.0


def test_factor_ensemble_negative_event_shock_raises_p_down():
    base = quant_engine.compute_factor_ensemble(
        ref_distance_pct=-1.0, trend_distance_pct=-2.0, atr_pct=2.0, mode="trend"
    )
    shocked = quant_engine.compute_factor_ensemble(
        ref_distance_pct=-1.0, trend_distance_pct=-2.0, atr_pct=2.0, event_shock=-0.8, mode="trend"
    )
    assert len(base["factors"]) == 6
    assert len(shocked["factors"]) == 7
    assert shocked["p_down"] > base["p_down"]
    assert shocked["p_up"] < base["p_up"]


def test_turnover_score_penalizes_unpredictability():
    calm = quant_engine.compute_turnover_score(
        p_up=0.60, tp_pct=0.04, sl_pct=0.025, fee_pct=0.001, hold_hours=24.0, unpredictability_score=0.0
    )
    risky = quant_engine.compute_turnover_score(
        p_up=0.60, tp_pct=0.04, sl_pct=0.025, fee_pct=0.001, hold_hours=24.0, unpredictability_score=0.8
    )
    assert calm["tail_risk_mult"] == 1.0
    assert risky["tail_risk_mult"] > 1.0
    assert risky["expected_edge_pct"] < calm["expected_edge_pct"]


def test_atr_position_size_respects_shock_scale():
    full = quant_engine.atr_position_size(equity=100_000.0, close=100.0, atr=2.0, shock_scale=1.0)
    shrunk = quant_engine.atr_position_size(equity=100_000.0, close=100.0, atr=2.0, shock_scale=0.5)
    assert shrunk["shares"] == full["shares"] // 2


def test_donchian_short_signal_math_gated_and_blocks_crypto(monkeypatch):
    # Steady bear market below 200 SMA, then sharp breakdown below 20D low
    closes = list(np.linspace(220.0, 120.0, 219)) + [100.0]
    vols = [1_000_000.0] * 219 + [3_000_000.0]
    df = _make_ohlcv(closes, volumes=vols, spread=1.0)
    now_ny = datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York"))

    # Default ALLOW_SHORTS=false -> never emits SHORT (existing 10D low EXIT action)
    monkeypatch.delenv("ALLOW_SHORTS", raising=False)
    off = donchian_bot.compute_signals_from_df("NVDA", df, now_ny=now_ny)
    assert off["short_signal"] is False
    assert off["action"] == "EXIT"

    # ALLOW_SHORTS=true -> math-gated SHORT fires on equity
    monkeypatch.setenv("ALLOW_SHORTS", "true")
    monkeypatch.setenv("SHORT_MIN_PROB", "0.55")
    on = donchian_bot.compute_signals_from_df("NVDA", df, now_ny=now_ny)
    assert on["bull_regime"] is False
    assert on["short_signal"] is True
    assert on["action"] == "SHORT"
    assert on["short_stop_px"] > on["close"]
    assert on["event_shock"] < 0

    # Never short crypto even when ALLOW_SHORTS=true
    crypto = donchian_bot.compute_signals_from_df("BTC/USD", df, now_ny=now_ny)
    assert crypto["short_signal"] is False


def test_compute_bot_short_shares_and_cover_exit():
    class _MockShortClient(common.AlpacaClient):
        def __init__(self):
            super().__init__(api_key="k", secret_key="s")
            self.submitted: list[dict] = []
            self.canceled: list[str] = []

        def cancel_order(self, order_id: str) -> None:
            self.canceled.append(order_id)

        def submit_order(self, payload: dict) -> dict:
            self.submitted.append(payload)
            return {"id": "cov-1", "status": "accepted"}

    orders = [
        {"symbol": "NVDA", "side": "sell", "status": "filled", "filled_qty": "12", "filled_at": "2026-12-18T15:00:00Z", "client_order_id": "donchian_short_NVDA_1"},
        {"symbol": "NVDA", "side": "buy", "status": "filled", "filled_qty": "2", "filled_at": "2026-12-19T15:00:00Z", "client_order_id": "donchian_cover_NVDA_1"},
        {"symbol": "NVDA", "side": "sell", "status": "filled", "filled_qty": "5", "filled_at": "2026-12-19T16:00:00Z", "client_order_id": "turbo_short_NVDA_1"},
    ]
    positions = [{"symbol": "NVDA", "qty": "-15", "current_price": "130.00"}]
    owned_shorts = common.compute_bot_short_shares(orders, positions, "donchian_")
    assert owned_shorts == {"NVDA": 10.0}

    client = _MockShortClient()
    open_orders = [
        {"id": "don-ss", "symbol": "NVDA", "side": "buy", "client_order_id": "donchian_shortstop_NVDA_1"},
        {"id": "tur-ss", "symbol": "NVDA", "side": "buy", "client_order_id": "turbo_shortstop_NVDA_1"},
    ]
    common.submit_bot_exit(client, "NVDA", 10.0, "donchian_", open_orders=open_orders, settle_sec=0, side="buy")
    assert client.canceled == ["don-ss"]
    assert len(client.submitted) == 1
    assert client.submitted[0]["side"] == "buy"
    assert client.submitted[0]["qty"] == "10"
    assert "_cover_" in client.submitted[0]["client_order_id"]


def test_crypto_exit_chunks_large_notional(tmp_path):
    class _MockCryptoClient(common.AlpacaClient):
        def __init__(self):
            super().__init__(api_key="k", secret_key="s")
            self.submitted: list[dict] = []

        def get_account(self) -> dict:
            return {"equity": "1000000.0", "cash": "50000.0", "buying_power": "50000.0"}

        def get_positions(self) -> list[dict]:
            return [{"symbol": "LINKUSD", "qty": "30000", "current_price": "7.50", "market_value": "225000"}]

        def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict]:
            if status == "open":
                return []
            return [
                {
                    "symbol": "LINK/USD",
                    "side": "buy",
                    "status": "filled",
                    "filled_qty": "30000",
                    "filled_at": "2026-12-18T10:00:00Z",
                    "client_order_id": "crypto_entry_LINKUSD_1",
                }
            ]

        def submit_order(self, payload: dict) -> dict:
            self.submitted.append(payload)
            return {"id": f"ord-{len(self.submitted)}", "status": "accepted"}

    # Downtrend -> SKIP_NEG_EDGE / EXIT triggers chunked sell of 30,000 LINK (~$225k)
    idx = pd.date_range("2026-12-01", periods=80, freq="h", tz="UTC")
    closes = [10.0 * (0.996 ** i) for i in range(80)]
    cs = pd.Series(closes, index=idx)
    down_df = pd.DataFrame(
        {"Open": cs, "High": cs * 1.01, "Low": cs * 0.99, "Close": cs, "Volume": np.full(80, 1_000_000.0)},
        index=idx,
    )

    client = _MockCryptoClient()
    crypto_turnover_bot.run_bot(
        alpaca=client,
        alloc_pct=0.95,
        data_dir=tmp_path,
        bar_fetcher=lambda yf_sym: down_df if yf_sym == "LINK-USD" else None,
    )
    sells = [o for o in client.submitted if o["side"] == "sell" and o["symbol"] == "LINK/USD"]
    assert len(sells) == 2
    assert sum(float(o["qty"]) for o in sells) == pytest.approx(30000.0, abs=1e-4)
    last_px = float(closes[-1])
    for o in sells:
        assert float(o["qty"]) * last_px <= crypto_turnover_bot.MAX_ORDER_NOTIONAL_DOLLARS + 0.01
