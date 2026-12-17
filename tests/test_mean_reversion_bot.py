"""Deterministic offline unit tests for bot/mean_reversion_bot.py."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from bot import mean_reversion_bot
from bot.common import AlpacaClient, assert_public_snapshot_safe


def _make_ohlcv(
    closes: list[float],
    highs: list[float] | None = None,
    lows: list[float] | None = None,
    start: str = "2026-01-02",
) -> pd.DataFrame:
    dates = pd.bdate_range(start=start, periods=len(closes))
    c = np.array(closes, dtype=float)
    h = np.array(highs, dtype=float) if highs is not None else c + 1.0
    lo = np.array(lows, dtype=float) if lows is not None else c - 1.0
    return pd.DataFrame({"Open": c, "High": h, "Low": lo, "Close": c, "Volume": 1_000_000}, index=dates)


def test_mean_reversion_rsi2_dip_buy_signal():
    # Strong uptrend above 200 SMA, followed by 3 sharp down days -> RSI(2) < 10
    closes = list(np.linspace(100.0, 160.0, 217)) + [156.0, 151.0, 145.0]
    df = _make_ohlcv(closes)
    sig = mean_reversion_bot.compute_signals_from_df(
        "SPY",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["bull_regime"] is True
    assert sig["rsi2"] < 10.0
    assert sig["buy_signal"] is True
    assert sig["action"] == "BUY"
    assert sig["stop_px"] < sig["close"]


def test_mean_reversion_ibs_buy_signal_and_flat_bar_edge_case():
    # Uptrend above 200 SMA, last bar pulls back below SMA(5) and closes near its intraday low -> IBS < 0.2
    closes = list(np.linspace(100.0, 150.0, 219)) + [148.5]
    highs = [c + 1.0 for c in closes[:-1]] + [153.5]
    lows = [c - 1.0 for c in closes[:-1]] + [148.0]
    df = _make_ohlcv(closes, highs=highs, lows=lows)
    sig = mean_reversion_bot.compute_signals_from_df(
        "AAPL",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["bull_regime"] is True
    assert sig["close"] < sig["sma5"]
    assert sig["exit_signal"] is False
    assert sig["ibs"] < 0.2
    assert sig["buy_signal"] is True
    assert sig["action"] == "BUY"

    # Flat bar (High == Low) should yield IBS == 0.5 without ZeroDivisionError
    highs_flat = [c + 1.0 for c in closes[:-1]] + [148.5]
    lows_flat = [c - 1.0 for c in closes[:-1]] + [148.5]
    df_flat = _make_ohlcv(closes, highs=highs_flat, lows=lows_flat)
    sig_flat = mean_reversion_bot.compute_signals_from_df(
        "AAPL",
        df_flat,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig_flat["ibs"] == 0.5


def test_mean_reversion_gap_up_fade_prioritizes_exit_over_buy():
    """Gap-up fade bar (Close > SMA5, RSI2 > 70, IBS < 0.2) must emit EXIT only, never BUY."""
    closes = list(np.linspace(100.0, 150.0, 219)) + [151.0]
    highs = [c + 1.0 for c in closes[:-1]] + [156.0]
    lows = [c - 1.0 for c in closes[:-1]] + [150.8]
    df = _make_ohlcv(closes, highs=highs, lows=lows)
    sig = mean_reversion_bot.compute_signals_from_df(
        "SPY",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["bull_regime"] is True
    assert sig["close"] > sig["sma5"]
    assert sig["ibs"] < 0.2
    assert sig["exit_signal"] is True
    assert sig["buy_signal"] is False
    assert sig["action"] == "EXIT"


def test_mean_reversion_exit_signal_and_bear_filter():
    # Bounce above SMA(5) and high RSI(2) triggers exit_signal
    closes = list(np.linspace(100.0, 150.0, 216)) + [144.0, 143.0, 145.0, 152.0]
    df = _make_ohlcv(closes)
    sig = mean_reversion_bot.compute_signals_from_df(
        "QQQ",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["exit_signal"] is True
    assert sig["buy_signal"] is False
    assert sig["close"] > sig["sma5"]
    assert sig["rsi2"] > 70.0
    assert sig["action"] == "EXIT"

    # Oversold dip BELOW 200 SMA must NOT trigger buy_signal (Long-Only trend filter)
    bear_closes = list(np.linspace(200.0, 120.0, 217)) + [116.0, 110.0, 104.0]
    df_bear = _make_ohlcv(bear_closes)
    sig_bear = mean_reversion_bot.compute_signals_from_df(
        "IWM",
        df_bear,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig_bear["bull_regime"] is False
    assert sig_bear["buy_signal"] is False
    assert sig_bear["action"] == "CASH (<200 SMA)"


def test_mean_reversion_dry_run_emits_public_json(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("ALPACA_API_KEY", raising=False)
    monkeypatch.delenv("ALPACA_SECRET_KEY", raising=False)
    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    monkeypatch.setenv("MEANREV_ALLOC_PCT", "0.40")

    def fake_fetcher(sym: str) -> dict:
        is_buy = sym == "MSFT"
        return {
            "symbol": sym,
            "date": "2026-12-16",
            "close": 420.0,
            "sma200": 390.0,
            "sma5": 428.0 if is_buy else 415.0,
            "rsi2": 6.5 if is_buy else 55.0,
            "ibs": 0.14 if is_buy else 0.52,
            "atr": 6.0,
            "stop_px": 405.0,
            "bull_regime": True,
            "buy_signal": is_buy,
            "exit_signal": not is_buy,
            "action": "BUY" if is_buy else "EXIT",
        }

    result = mean_reversion_bot.run_bot(
        client=AlpacaClient(api_key="", secret_key=""),
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=fake_fetcher,
    )
    assert result["mode"] == "dry_run"
    assert len(result["signals"]) == len(mean_reversion_bot.SYMBOLS)

    snap_file = tmp_path / "bots" / "mean_reversion.json"
    assert snap_file.exists()
    snap = json.loads(snap_file.read_text(encoding="utf-8"))
    assert_public_snapshot_safe(snap)
    assert snap["bot_id"] == "mean_reversion"
    assert snap["type"] == "mean_reversion"
    assert snap["allocation_pct"] == 40
    assert snap["summary"]["total_tickers"] == 8
    assert snap["summary"]["buy_signals"] == 1
    assert all(k in snap["signals"][0] for k in ("sma5", "rsi2", "ibs", "atr", "stop_px"))


class _MockMeanRevPaperClient(AlpacaClient):
    """Deterministic in-memory Alpaca Paper mock for Mean-Reversion execution tests."""

    def __init__(self):
        super().__init__(api_key="paper-key", secret_key="paper-secret")
        self.submitted: list[dict] = []
        self.canceled: list[str] = []

    def get_clock(self) -> dict:
        return {"is_open": True}

    def get_account(self) -> dict:
        return {"equity": "100000.00", "cash": "90000.00", "buying_power": "180000.00"}

    def get_positions(self) -> list[dict]:
        # Shared SPY position: 10 Donchian + 6 MeanRev = 16 live
        return [{"symbol": "SPY", "qty": "16", "current_price": "500.00"}]

    def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict]:
        if status == "open":
            return [
                {"id": "don-stop-spy", "symbol": "SPY", "side": "sell", "client_order_id": "donchian_stop_SPY_20261210143700_1111"},
                {"id": "mr-stop-spy", "symbol": "SPY", "side": "sell", "client_order_id": "meanrev_stop_SPY_20261212143700_2222"},
            ]
        return [
            {"symbol": "SPY", "side": "buy", "status": "filled", "filled_qty": "10", "filled_at": "2026-12-10T14:37:00Z", "client_order_id": "donchian_entry_SPY_20261210143700_1111"},
            {"symbol": "SPY", "side": "buy", "status": "filled", "filled_qty": "6", "filled_at": "2026-12-12T14:37:00Z", "client_order_id": "meanrev_entry_SPY_20261212143700_2222"},
        ]

    def cancel_order(self, order_id: str) -> None:
        self.canceled.append(order_id)

    def submit_order(self, payload: dict) -> dict:
        self.submitted.append(payload)
        return {"id": f"mr-ord-{len(self.submitted)}", "status": "accepted", **payload}

    def wait_for_order_fill(self, order_id: str, timeout_sec: int = 30, poll_interval: float = 2.0) -> dict:
        return {"id": order_id, "status": "filled", "filled_avg_price": "400.00", "filled_qty": "25"}


def test_mean_reversion_paper_isolated_exit_entry_and_no_same_run_reentry(tmp_path: Path, monkeypatch):
    """Exits only meanrev_ shares/stops, blocks same-run re-entry even if buy_signal forced True, and tags new entries."""
    import bot.common as common_mod

    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    monkeypatch.setattr(mean_reversion_bot.time, "sleep", lambda _: None)
    monkeypatch.setattr(common_mod.time, "sleep", lambda _: None)
    monkeypatch.setattr(mean_reversion_bot, "send_notification", lambda *args, **kwargs: None)

    def fake_fetcher(sym: str) -> dict:
        if sym == "SPY":
            # Adversarial: even if both flags were True, same-run guard must block re-buying SPY
            return {
                "symbol": "SPY", "date": "2026-12-16", "close": 506.0, "sma200": 480.0,
                "sma5": 501.0, "rsi2": 95.0, "ibs": 0.10, "atr": 4.0, "stop_px": 496.0,
                "bull_regime": True, "buy_signal": True, "exit_signal": True, "action": "EXIT",
            }
        if sym == "QQQ":
            return {
                "symbol": "QQQ", "date": "2026-12-16", "close": 400.0, "sma200": 370.0,
                "sma5": 408.0, "rsi2": 5.0, "ibs": 0.12, "atr": 5.0, "stop_px": 387.5,
                "bull_regime": True, "buy_signal": True, "exit_signal": False, "action": "BUY",
            }
        return {
            "symbol": sym, "date": "2026-12-16", "close": 100.0, "sma200": 110.0,
            "sma5": 102.0, "rsi2": 40.0, "ibs": 0.5, "atr": 2.0, "stop_px": 95.0,
            "bull_regime": False, "buy_signal": False, "exit_signal": False, "action": "CASH (<200 SMA)",
        }

    client = _MockMeanRevPaperClient()
    mean_reversion_bot.run_bot(
        client=client,
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=fake_fetcher,
    )

    # Canceled ONLY meanrev_'s stop on SPY (don-stop-spy untouched)
    assert client.canceled == ["mr-stop-spy"]
    # Submitted: 1) SPY exit for 6 shares (NO SPY re-buy!), 2) QQQ entry (25 shares = $10k max slot / $400), 3) QQQ GTC stop
    assert len(client.submitted) == 3
    exit_ord, buy_ord, stop_ord = client.submitted
    assert exit_ord["symbol"] == "SPY" and exit_ord["qty"] == "6" and exit_ord["side"] == "sell"
    assert exit_ord["client_order_id"].startswith("meanrev_exit_SPY_")
    assert buy_ord["symbol"] == "QQQ" and buy_ord["qty"] == "25" and buy_ord["side"] == "buy"
    assert buy_ord["client_order_id"].startswith("meanrev_entry_QQQ_")
    assert stop_ord["symbol"] == "QQQ" and stop_ord["type"] == "stop" and stop_ord["time_in_force"] == "gtc"
    assert stop_ord["client_order_id"].startswith("meanrev_stop_QQQ_")


def test_mean_reversion_empty_signals_preserves_prior_snapshot(tmp_path: Path, monkeypatch):
    """Total yfinance outage (0 signals) must not overwrite an existing valid snapshot with signals=[]."""
    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    bots_dir = tmp_path / "bots"
    bots_dir.mkdir(parents=True, exist_ok=True)
    prior_payload = {
        "schema_version": "1.0",
        "bot_id": "mean_reversion",
        "signals": [{"symbol": "SPY", "close": 500.0}],
    }
    snap_file = bots_dir / "mean_reversion.json"
    snap_file.write_text(json.dumps(prior_payload), encoding="utf-8")

    def failing_fetcher(sym: str) -> dict:
        raise RuntimeError("yfinance timeout")

    mean_reversion_bot.run_bot(
        client=AlpacaClient(api_key="", secret_key=""),
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=failing_fetcher,
    )

    preserved = json.loads(snap_file.read_text(encoding="utf-8"))
    assert preserved["signals"] == [{"symbol": "SPY", "close": 500.0}]
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["bots"][0]["status"] == "error"

