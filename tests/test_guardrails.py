"""Unit tests for runtime bot guardrails (kill switches, daily loss circuit breaker, blacklist, max positions)."""

from __future__ import annotations

import pytest

from bot import common


def test_normalize_symbol_key_handles_slashes_hyphens_and_case():
    assert common.normalize_symbol_key("btc/usd") == "BTCUSD"
    assert common.normalize_symbol_key(" ETH-USD ") == "ETHUSD"
    assert common.normalize_symbol_key("nvda") == "NVDA"
    assert common.normalize_symbol_key("") == ""


def test_parse_ticker_blacklist(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("TICKER_BLACKLIST", " nvda, BTC/USD ; tsla ")
    bl = common.parse_ticker_blacklist()
    assert bl == {"NVDA", "BTCUSD", "TSLA"}


def test_check_entry_guardrails_per_bot_kill_switch(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("BOT_PAUSED_TURBO", "true")
    res = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [],
        "turbo_margin",
    )
    assert res["allowed"] is False
    assert res["action"] == "PAUSED_KILL_SWITCH"
    assert "BOT_PAUSED_TURBO" in res["reason"]

    # Other bots remain allowed
    other = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [],
        "crypto_turnover",
    )
    assert other["allowed"] is True
    assert other["action"] == "OK"


def test_check_entry_guardrails_daily_loss_circuit_breaker(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("BOT_PAUSED_DONCHIAN", raising=False)
    monkeypatch.setenv("MAX_DAILY_LOSS_PCT", "2.5")

    tripped = common.check_entry_guardrails(
        {"equity": "97000", "last_equity": "100000"},
        [],
        "donchian",
    )
    assert tripped["allowed"] is False
    assert tripped["action"] == "CIRCUIT_BREAKER"
    assert tripped["day_pnl_pct"] == -3.0

    ok = common.check_entry_guardrails(
        {"equity": "98500", "last_equity": "100000"},
        [],
        "donchian",
    )
    assert ok["allowed"] is True
    assert ok["action"] == "OK"


def test_check_entry_guardrails_max_open_positions(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MAX_DAILY_LOSS_PCT", "0")
    monkeypatch.setenv("MAX_OPEN_POSITIONS", "2")
    monkeypatch.setenv("TICKER_BLACKLIST", "AAPL, BTC/USD")

    capped = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [{"symbol": "SPY"}, {"symbol": "QQQ"}],
        "mean_reversion",
    )
    assert capped["allowed"] is False
    assert capped["action"] == "MAX_POSITIONS_CAP"
    assert capped["max_open_positions"] == 2
    assert capped["blacklist"] == {"AAPL", "BTCUSD"}

    under = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [{"symbol": "SPY"}],
        "mean_reversion",
    )
    assert under["allowed"] is True
    assert under["action"] == "OK"


def test_hold_crypto_trades_freezes_crypto_buys_and_sells(monkeypatch: pytest.MonkeyPatch, tmp_path):
    import numpy as np
    import pandas as pd

    from bot import agent_council, crypto_turnover_bot

    monkeypatch.setenv("HOLD_CRYPTO_TRADES", "true")
    monkeypatch.delenv("BOT_PAUSED_CRYPTO", raising=False)
    monkeypatch.delenv("BOT_PAUSED_DONCHIAN", raising=False)

    assert common.is_crypto_trades_held() is True

    guard = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [],
        "crypto_turnover",
    )
    assert guard["allowed"] is False
    assert guard["action"] == "CRYPTO_HOLD"

    # Other equity bots remain unaffected
    eq_guard = common.check_entry_guardrails(
        {"equity": "100000", "last_equity": "100000"},
        [],
        "donchian",
    )
    assert eq_guard["allowed"] is True

    # Mock crypto client with an open LINK position + strong downtrend (would exit) & uptrend (would buy)
    class _MockCryptoHoldClient(common.AlpacaClient):
        def __init__(self):
            super().__init__(api_key="k", secret_key="s")
            self.submitted: list[dict] = []

        def get_account(self) -> dict:
            return {"equity": "100000.0", "cash": "50000.0", "buying_power": "50000.0"}

        def get_positions(self) -> list[dict]:
            return [{"symbol": "LINKUSD", "qty": "100", "current_price": "7.50"}]

        def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict]:
            return [
                {
                    "symbol": "LINK/USD",
                    "side": "buy",
                    "status": "filled",
                    "filled_qty": "100",
                    "filled_at": "2026-12-20T10:00:00Z",
                    "client_order_id": "crypto_entry_LINKUSD_1",
                }
            ]

        def submit_order(self, payload: dict) -> dict:
            self.submitted.append(payload)
            return {"id": "should-not-happen", "status": "accepted"}

    idx = pd.date_range("2026-12-01", periods=80, freq="h", tz="UTC")
    up_cs = pd.Series([100.0 * (1.004 ** i) for i in range(80)], index=idx)
    down_cs = pd.Series([10.0 * (0.996 ** i) for i in range(80)], index=idx)
    up_df = pd.DataFrame(
        {"Open": up_cs, "High": up_cs * 1.01, "Low": up_cs * 0.99, "Close": up_cs, "Volume": np.full(80, 1000.0)},
        index=idx,
    )
    down_df = pd.DataFrame(
        {"Open": down_cs, "High": down_cs * 1.01, "Low": down_cs * 0.99, "Close": down_cs, "Volume": np.full(80, 1000.0)},
        index=idx,
    )

    mock_client = _MockCryptoHoldClient()
    snap = crypto_turnover_bot.run_bot(
        alpaca=mock_client,
        alloc_pct=0.95,
        data_dir=tmp_path,
        bar_fetcher=lambda sym: up_df if sym == "BTC-USD" else down_df,
    )
    assert mock_client.submitted == []
    assert snap["crypto_hold"] is True

    # Agent council also blocks crypto trades while HOLD_CRYPTO_TRADES=true
    council_client = _MockCryptoHoldClient()
    res = agent_council.execute_council_decisions(
        alpaca=council_client,
        decisions=[{"symbol": "BTC/USD", "side": "buy", "verdict": "APPROVE", "rationale": "Test"}],
        market_packet={
            "allowed_symbols": ["BTC/USD"],
            "instruments": {"BTC/USD": {"asset_class": "crypto", "close": 45000.0, "atr14": 1200.0}},
        },
        account={"equity": "100000.0", "last_equity": "100000.0", "cash": "50000.0", "buying_power": "50000.0"},
        positions=[],
        open_orders=[],
        dry_run=False,
    )
    assert res[0]["execution_status"] == "BLOCKED_CRYPTO_HOLD"
    assert council_client.submitted == []

