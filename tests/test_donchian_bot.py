"""Deterministic offline unit tests for bot/donchian_bot.py."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from bot import donchian_bot
from bot.common import AlpacaClient, assert_public_snapshot_safe


def _make_ohlcv(closes: list[float], spread: float = 1.0, start: str = "2026-01-02") -> pd.DataFrame:
    dates = pd.bdate_range(start=start, periods=len(closes))
    close_arr = np.array(closes, dtype=float)
    return pd.DataFrame(
        {
            "Open": close_arr,
            "High": close_arr + spread,
            "Low": close_arr - spread,
            "Close": close_arr,
            "Volume": np.full(len(closes), 1_000_000),
        },
        index=dates,
    )


def test_donchian_breakout_buy_signal():
    # 219 bars gently rising from 100 to 120, then final bar breaks cleanly above 20D high
    closes = list(np.linspace(100.0, 120.0, 219)) + [130.0]
    df = _make_ohlcv(closes, spread=1.0)
    sig = donchian_bot.compute_signals_from_df(
        "SPY",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["symbol"] == "SPY"
    assert sig["bull_regime"] is True
    assert sig["buy_signal"] is True
    assert sig["exit_signal"] is False
    assert sig["action"] == "BUY"
    assert sig["dist_to_hi20_pct"] > 0
    assert sig["stop_px"] < sig["close"]


def test_donchian_10d_low_exit_signal():
    # Uptrend above 200 SMA, then sharp drop below prior 10-day low
    closes = list(np.linspace(100.0, 150.0, 215)) + [150.0, 149.0, 148.0, 147.0, 135.0]
    df = _make_ohlcv(closes, spread=1.0)
    sig = donchian_bot.compute_signals_from_df(
        "QQQ",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["exit_signal"] is True
    assert sig["buy_signal"] is False
    assert sig["action"] == "EXIT"


def test_donchian_bear_regime_blocks_buy():
    # Downtrend below 200 SMA
    closes = list(np.linspace(200.0, 100.0, 219)) + [105.0]
    df = _make_ohlcv(closes, spread=1.0)
    sig = donchian_bot.compute_signals_from_df(
        "IWM",
        df,
        now_ny=datetime(2026, 12, 17, 17, 0, tzinfo=ZoneInfo("America/New_York")),
    )
    assert sig["bull_regime"] is False
    assert sig["buy_signal"] is False
    assert sig["action"] == "CASH (<200 SMA)"


def test_donchian_dry_run_emits_public_json_snapshot(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("ALPACA_API_KEY", raising=False)
    monkeypatch.delenv("ALPACA_SECRET_KEY", raising=False)
    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    monkeypatch.setenv("DONCHIAN_ALLOC_PCT", "0.60")

    def fake_fetcher(sym: str) -> dict:
        is_buy = sym == "SPY"
        return {
            "symbol": sym,
            "date": "2026-12-16",
            "close": 510.0,
            "sma200": 480.0,
            "hi20": 505.0 if is_buy else 520.0,
            "lo10": 495.0,
            "atr": 5.0,
            "stop_px": 497.5,
            "bull_regime": True,
            "buy_signal": is_buy,
            "exit_signal": False,
            "action": "BUY" if is_buy else "WAIT BREAKOUT",
            "dist_to_hi20_pct": 0.99 if is_buy else -1.92,
        }

    result = donchian_bot.run_bot(
        client=AlpacaClient(api_key="", secret_key=""),
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=fake_fetcher,
    )
    assert result["mode"] == "dry_run"
    assert len(result["signals"]) == len(donchian_bot.SYMBOLS)

    snap_file = tmp_path / "bots" / "donchian.json"
    manifest_file = tmp_path / "manifest.json"
    assert snap_file.exists()
    assert manifest_file.exists()

    snap = json.loads(snap_file.read_text(encoding="utf-8"))
    assert_public_snapshot_safe(snap)
    assert snap["bot_id"] == "donchian"
    assert snap["type"] == "trend"
    assert snap["allocation_pct"] == 60
    assert snap["summary"]["total_tickers"] == 17
    assert snap["summary"]["buy_signals"] == 1
    assert snap["signals"][0]["symbol"] == "SPY"
    assert "dist_to_hi20_pct" in snap["signals"][0]


class _MockPaperClient(AlpacaClient):
    """Deterministic in-memory Alpaca Paper mock for execution tests."""

    def __init__(self):
        super().__init__(api_key="paper-key", secret_key="paper-secret")
        self.submitted: list[dict] = []
        self.canceled: list[str] = []

    def get_clock(self) -> dict:
        return {"is_open": True}

    def get_account(self) -> dict:
        return {"equity": "100000.00", "cash": "90000.00", "buying_power": "180000.00"}

    def get_positions(self) -> list[dict]:
        # Shared SPY position: 10 Donchian + 5 MeanRev = 15 live
        return [{"symbol": "SPY", "qty": "15", "current_price": "500.00"}]

    def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict]:
        if status == "open":
            return [
                {"id": "don-stop-spy", "symbol": "SPY", "side": "sell", "client_order_id": "donchian_stop_SPY_20261210143700_1111"},
                {"id": "mr-stop-spy", "symbol": "SPY", "side": "sell", "client_order_id": "meanrev_stop_SPY_20261212143700_2222"},
            ]
        return [
            {"symbol": "SPY", "side": "buy", "status": "filled", "filled_qty": "10", "filled_at": "2026-12-10T14:37:00Z", "client_order_id": "donchian_entry_SPY_20261210143700_1111"},
            {"symbol": "SPY", "side": "buy", "status": "filled", "filled_qty": "5", "filled_at": "2026-12-12T14:37:00Z", "client_order_id": "meanrev_entry_SPY_20261212143700_2222"},
        ]

    def cancel_order(self, order_id: str) -> None:
        self.canceled.append(order_id)

    def submit_order(self, payload: dict) -> dict:
        self.submitted.append(payload)
        return {"id": f"ord-{len(self.submitted)}", "status": "accepted", **payload}

    def wait_for_order_fill(self, order_id: str, timeout_sec: int = 30, poll_interval: float = 2.0) -> dict:
        return {"id": order_id, "status": "filled", "filled_avg_price": "400.00", "filled_qty": "37"}


def test_donchian_paper_run_isolated_exit_and_tagged_entry(tmp_path: Path, monkeypatch):
    import bot.common as common_mod

    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    monkeypatch.setattr(donchian_bot.time, "sleep", lambda _: None)
    monkeypatch.setattr(common_mod.time, "sleep", lambda _: None)
    monkeypatch.setattr(donchian_bot, "send_notification", lambda *args, **kwargs: None)

    def fake_fetcher(sym: str) -> dict:
        if sym == "SPY":
            return {
                "symbol": "SPY", "date": "2026-12-16", "close": 490.0, "sma200": 480.0,
                "hi20": 510.0, "lo10": 495.0, "atr": 4.0, "stop_px": 480.0,
                "bull_regime": True, "buy_signal": False, "exit_signal": True,
                "action": "EXIT", "dist_to_hi20_pct": -3.92,
            }
        if sym == "QQQ":
            return {
                "symbol": "QQQ", "date": "2026-12-16", "close": 400.0, "sma200": 370.0,
                "hi20": 395.0, "lo10": 380.0, "atr": 5.0, "stop_px": 387.5,
                "bull_regime": True, "buy_signal": True, "exit_signal": False,
                "action": "BUY", "dist_to_hi20_pct": 1.27,
            }
        return {
            "symbol": sym, "date": "2026-12-16", "close": 100.0, "sma200": 110.0,
            "hi20": 105.0, "lo10": 95.0, "atr": 2.0, "stop_px": 95.0,
            "bull_regime": False, "buy_signal": False, "exit_signal": False,
            "action": "CASH (<200 SMA)", "dist_to_hi20_pct": -4.76,
        }

    client = _MockPaperClient()
    donchian_bot.run_bot(
        client=client,
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=fake_fetcher,
    )

    # Canceled ONLY Donchian's stop on SPY (left mr-stop-spy untouched!)
    assert client.canceled == ["don-stop-spy"]
    # Submitted: 1) SPY exit for 10 shares, 2) QQQ entry (37 shares = $15k max slot / $400), 3) QQQ GTC stop
    assert len(client.submitted) == 3
    exit_ord, buy_ord, stop_ord = client.submitted
    assert exit_ord["symbol"] == "SPY" and exit_ord["qty"] == "10" and exit_ord["side"] == "sell"
    assert exit_ord["client_order_id"].startswith("donchian_exit_SPY_")
    assert buy_ord["symbol"] == "QQQ" and buy_ord["qty"] == "37" and buy_ord["side"] == "buy"
    assert buy_ord["client_order_id"].startswith("donchian_entry_QQQ_")
    assert stop_ord["symbol"] == "QQQ" and stop_ord["type"] == "stop" and stop_ord["time_in_force"] == "gtc"
    assert stop_ord["client_order_id"].startswith("donchian_stop_QQQ_")


def test_donchian_empty_signals_preserves_prior_snapshot(tmp_path: Path, monkeypatch):
    """Total yfinance outage (0 signals) must not overwrite existing valid donchian.json."""
    monkeypatch.delenv("GITHUB_EVENT_NAME", raising=False)
    bots_dir = tmp_path / "bots"
    bots_dir.mkdir(parents=True, exist_ok=True)
    prior_payload = {
        "schema_version": "1.0",
        "bot_id": "donchian",
        "signals": [{"symbol": "SPY", "close": 510.0}],
    }
    snap_file = bots_dir / "donchian.json"
    snap_file.write_text(json.dumps(prior_payload), encoding="utf-8")

    def failing_fetcher(sym: str) -> dict:
        raise RuntimeError("yfinance timeout")

    donchian_bot.run_bot(
        client=AlpacaClient(api_key="", secret_key=""),
        data_dir=tmp_path,
        now_ny=datetime(2026, 12, 17, 10, 0, tzinfo=ZoneInfo("America/New_York")),
        signal_fetcher=failing_fetcher,
    )

    preserved = json.loads(snap_file.read_text(encoding="utf-8"))
    assert preserved["signals"] == [{"symbol": "SPY", "close": 510.0}]
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["bots"][0]["status"] == "error"

