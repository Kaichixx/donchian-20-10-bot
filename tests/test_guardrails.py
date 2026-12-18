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
