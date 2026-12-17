"""Deterministic offline unit tests for bot/common.py."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from bot.common import (
    MAX_CLIENT_ORDER_ID_LEN,
    AlpacaClient,
    assert_public_snapshot_safe,
    cancel_bot_open_orders,
    compute_bot_budget,
    compute_bot_owned_shares,
    compute_bot_positions_value,
    make_client_order_id,
    parse_bot_from_client_order_id,
    submit_bot_exit,
    update_manifest,
    write_bot_snapshot,
)


def test_make_client_order_id_format_and_length_limit():
    fixed_dt = datetime(2026, 12, 17, 17, 5, 30, tzinfo=UTC)
    cid = make_client_order_id("donchian_", "entry", "SPY", now=fixed_dt, suffix="ab12")
    assert cid == "donchian_entry_SPY_20261217170530_ab12"
    assert len(cid) <= MAX_CLIENT_ORDER_ID_LEN

    # Crypto slash sanitization and long symbol truncation still <= 48 chars
    crypto_cid = make_client_order_id("meanrev_", "exit", "BTC/USD", now=fixed_dt, suffix="ff01")
    assert crypto_cid == "meanrev_exit_BTCUSD_20261217170530_ff01"
    assert len(crypto_cid) <= MAX_CLIENT_ORDER_ID_LEN

    long_cid = make_client_order_id("donchian_", "entry", "VERYLONGSYMBOLNAME123456", now=fixed_dt, suffix="99aa")
    assert len(long_cid) <= MAX_CLIENT_ORDER_ID_LEN
    assert long_cid.startswith("donchian_entry_")


def test_parse_bot_from_client_order_id():
    assert parse_bot_from_client_order_id("donchian_entry_SPY_20261217170000_a1b2") == "donchian"
    assert parse_bot_from_client_order_id("DONCHIAN_stop_QQQ_20261217170000_0001") == "donchian"
    assert parse_bot_from_client_order_id("meanrev_entry_SPY_20261217170000_c3d4") == "mean_reversion"
    assert parse_bot_from_client_order_id("meanrev_exit_NVDA_20261217170000_ffff") == "mean_reversion"
    assert parse_bot_from_client_order_id("manual_order_123") == "manual"
    assert parse_bot_from_client_order_id("") == "manual"
    assert parse_bot_from_client_order_id(None) == "manual"


def test_bot_owned_share_ledger_shared_ticker_isolation():
    """Donchian owns 10 SPY and MeanRev owns 5 SPY; live Alpaca position is 15 SPY."""
    orders = [
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "10",
            "filled_at": "2026-12-10T14:37:00Z",
            "client_order_id": "donchian_entry_SPY_20261210143700_1111",
        },
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "5",
            "filled_at": "2026-12-15T14:37:00Z",
            "client_order_id": "meanrev_entry_SPY_20261215143700_2222",
        },
        # Unfilled/canceled orders must be ignored
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "canceled",
            "filled_qty": "0",
            "created_at": "2026-12-16T14:37:00Z",
            "client_order_id": "donchian_entry_SPY_20261216143700_3333",
        },
    ]
    positions = [{"symbol": "SPY", "qty": "15", "current_price": "500.00"}]

    donchian_owned = compute_bot_owned_shares(orders, positions, "donchian_")
    meanrev_owned = compute_bot_owned_shares(orders, positions, "meanrev_", legacy_fallback_for_donchian=False)

    assert donchian_owned == {"SPY": 10.0}
    assert meanrev_owned == {"SPY": 5.0}
    assert compute_bot_positions_value(donchian_owned, positions) == 5000.0
    assert compute_bot_positions_value(meanrev_owned, positions) == 2500.0


def test_bot_owned_share_ledger_clamps_to_live_qty_and_handles_legacy():
    """Never oversells past live qty; Donchian adopts untagged legacy positions only when no meanrev exists."""
    orders = [
        {
            "symbol": "QQQ",
            "side": "buy",
            "status": "filled",
            "filled_qty": "20",
            "filled_at": "2026-12-01T14:37:00Z",
            "client_order_id": "donchian_entry_QQQ_20261201143700_aaaa",
        },
        # Legacy untagged buy on AAPL (no prefix)
        {
            "symbol": "AAPL",
            "side": "buy",
            "status": "filled",
            "filled_qty": "8",
            "filled_at": "2026-11-20T14:37:00Z",
            "client_order_id": "old-untagged-order",
        },
    ]
    positions = [
        {"symbol": "QQQ", "qty": "12"},   # Live qty < ledger 20 (e.g. manual partial sell)
        {"symbol": "AAPL", "qty": "8"},   # Legacy untagged position
    ]

    donchian_owned = compute_bot_owned_shares(orders, positions, "donchian_")
    meanrev_owned = compute_bot_owned_shares(orders, positions, "meanrev_", legacy_fallback_for_donchian=False)

    assert donchian_owned == {"QQQ": 12.0, "AAPL": 8.0}
    assert meanrev_owned == {}


class _FakeAlpacaClient(AlpacaClient):
    """In-memory mock client recording cancel_order, submit_order, and delete calls."""

    def __init__(self, open_orders: list[dict]):
        super().__init__(api_key="test-key", secret_key="test-secret")
        self._open_orders = list(open_orders)
        self.canceled_ids: list[str] = []
        self.submitted_orders: list[dict] = []
        self.delete_paths: list[str] = []

    def get_orders(self, status: str = "all", limit: int = 500, direction: str = "desc") -> list[dict]:
        return list(self._open_orders)

    def cancel_order(self, order_id: str) -> None:
        self.canceled_ids.append(order_id)

    def submit_order(self, payload: dict) -> dict:
        self.submitted_orders.append(payload)
        return {"id": "exit-order-1", "status": "accepted", **payload}

    def delete(self, path: str) -> None:
        self.delete_paths.append(path)


def test_submit_bot_exit_cancels_only_own_stops_and_never_deletes_whole_position():
    """Donchian exit on shared SPY cancels ONLY donchian_ stop and sells ONLY 10 shares."""
    open_orders = [
        {"id": "ord-don-stop", "symbol": "SPY", "client_order_id": "donchian_stop_SPY_20261210143705_1111"},
        {"id": "ord-mr-stop", "symbol": "SPY", "client_order_id": "meanrev_stop_SPY_20261215143705_2222"},
        {"id": "ord-manual", "symbol": "SPY", "client_order_id": "manual-stop-99"},
        {"id": "ord-don-qqq", "symbol": "QQQ", "client_order_id": "donchian_stop_QQQ_20261210143705_3333"},
    ]
    client = _FakeAlpacaClient(open_orders)

    res = submit_bot_exit(client, "SPY", 10.0, "donchian_")
    assert res is not None
    assert client.canceled_ids == ["ord-don-stop"]
    assert client.delete_paths == []  # NEVER calls DELETE /v2/positions/SPY
    assert len(client.submitted_orders) == 1
    sell = client.submitted_orders[0]
    assert sell["symbol"] == "SPY"
    assert sell["qty"] == "10"
    assert sell["side"] == "sell"
    assert sell["type"] == "market"
    assert sell["client_order_id"].startswith("donchian_exit_SPY_")

    # Verify cancel_bot_open_orders directly for meanrev_
    client2 = _FakeAlpacaClient(open_orders)
    canceled = cancel_bot_open_orders(client2, "SPY", "meanrev_")
    assert canceled == ["ord-mr-stop"]


def test_compute_bot_budget_60_40_sleeve_math():
    account = {"equity": "100000.00", "cash": "80000.00", "regt_buying_power": "160000.00"}

    # Donchian 60% sleeve ($60k target), $20k already deployed -> $40k headroom, max slot $15k
    don = compute_bot_budget(account, bot_positions_value=20000.0, alloc_pct=0.60, max_single_pos_pct=0.25)
    assert don["sleeve_target"] == 60000.0
    assert don["sleeve_headroom"] == 40000.0
    assert don["available_budget"] == 40000.0
    assert don["max_slot"] == 15000.0

    # MeanRev 40% sleeve ($40k target), $0 deployed, cash constrained to $10k -> $9,800 spendable
    tight_acct = {"equity": "100000.00", "cash": "10000.00"}
    mr = compute_bot_budget(tight_acct, bot_positions_value=0.0, alloc_pct=0.40, max_single_pos_pct=0.25)
    assert mr["sleeve_target"] == 40000.0
    assert mr["available_budget"] == 9800.0
    assert mr["max_slot"] == 10000.0

    # Over-deployed sleeve -> $0 available
    full = compute_bot_budget(account, bot_positions_value=65000.0, alloc_pct=0.60, max_single_pos_pct=0.25)
    assert full["sleeve_headroom"] == 0.0
    assert full["available_budget"] == 0.0


def test_privacy_guard_blocks_private_fields_and_secrets(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("ALPACA_API_KEY", "PK_SUPER_SECRET_TEST_KEY")
    monkeypatch.setenv("ALPACA_SECRET_KEY", "SK_SUPER_SECRET_VALUE_999")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TG_SECRET_TOKEN_ABC")
    monkeypatch.setenv("DISCORD_WEBHOOK_URL", "https://discord.com/api/webhooks/123/secret")
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_super_secret_github_token")

    for forbidden_key in (
        "account_number",
        "accountNumber",
        "equity",
        "last_equity",
        "portfolio_value",
        "long_market_value",
        "short_market_value",
        "initial_margin",
        "maintenance_margin",
        "position_market_value",
        "cash",
        "buying_power",
        "filled_avg_price",
    ):
        with pytest.raises(ValueError, match="Privacy guard"):
            assert_public_snapshot_safe({"nested": {forbidden_key: 12345}})

    # Secrets in string values (Alpaca, Telegram, Discord, GitHub)
    for leaked in (
        "PK_SUPER_SECRET_TEST_KEY",
        "SK_SUPER_SECRET_VALUE_999",
        "123456:TG_SECRET_TOKEN_ABC",
        "https://discord.com/api/webhooks/123/secret",
        "ghp_super_secret_github_token",
    ):
        with pytest.raises(ValueError, match="Privacy guard"):
            assert_public_snapshot_safe({"note": f"leaked {leaked} here"})

    # Tuple containers must not bypass privacy guard
    with pytest.raises(ValueError, match="Privacy guard"):
        write_bot_snapshot(
            "donchian",
            {"signals": ({"account_number": "PA3L4HDL8", "note": "SK_SUPER_SECRET_VALUE_999"},)},
            data_dir=tmp_path,
        )

    # Secrets placed in dict keys must not bypass privacy guard
    with pytest.raises(ValueError, match="Privacy guard"):
        write_bot_snapshot(
            "donchian",
            {"meta": {"PK_SUPER_SECRET_TEST_KEY": "ok"}},
            data_dir=tmp_path,
        )

    # Clean payload succeeds and writes atomically
    snap = write_bot_snapshot(
        "donchian",
        {"schema_version": "1.0", "bot_id": "donchian", "signals": []},
        data_dir=tmp_path,
    )
    assert snap.exists()
    manifest = update_manifest(
        {
            "id": "donchian",
            "name": "Donchian 20/10 Trend",
            "type": "trend",
            "allocation_pct": 60,
            "prefix": "donchian_",
            "data_file": "data/bots/donchian.json",
            "status": "ok",
            "last_run_at": "2026-12-17T17:00:00Z",
        },
        data_dir=tmp_path,
        updated_at="2026-12-17T17:00:00Z",
    )
    data = json.loads(manifest.read_text(encoding="utf-8"))
    assert data["schema_version"] == "1.0"
    assert len(data["bots"]) == 1
    assert data["bots"][0]["id"] == "donchian"


def test_partial_fill_canceled_expired_replaced_orders_counted_in_ledger():
    """Partially-filled orders that later cancel/expire/replace must still update bot ledger."""
    orders = [
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "10",
            "filled_at": "2026-12-01T14:37:00Z",
            "client_order_id": "donchian_entry_SPY_20261201143700_1111",
        },
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "5",
            "filled_at": "2026-12-02T14:37:00Z",
            "client_order_id": "meanrev_entry_SPY_20261202143700_2222",
        },
        # Donchian sell partially fills 4 shares, then is canceled
        {
            "symbol": "SPY",
            "side": "sell",
            "status": "canceled",
            "filled_qty": "4",
            "updated_at": "2026-12-03T14:37:00Z",
            "client_order_id": "donchian_exit_SPY_20261203143700_3333",
        },
        # MeanRev buy partially fills 3 QQQ, then expires
        {
            "symbol": "QQQ",
            "side": "buy",
            "status": "expired",
            "filled_qty": "3",
            "updated_at": "2026-12-03T15:00:00Z",
            "client_order_id": "meanrev_entry_QQQ_20261203150000_4444",
        },
        # Rejected order must always be ignored even if malformed filled_qty
        {
            "symbol": "QQQ",
            "side": "buy",
            "status": "rejected",
            "filled_qty": "5",
            "updated_at": "2026-12-03T15:05:00Z",
            "client_order_id": "meanrev_entry_QQQ_20261203150500_5555",
        },
    ]
    positions = [
        {"symbol": "SPY", "qty": "11"},
        {"symbol": "QQQ", "qty": "3"},
    ]

    don = compute_bot_owned_shares(orders, positions, "donchian_")
    mr = compute_bot_owned_shares(orders, positions, "meanrev_", legacy_fallback_for_donchian=False)

    assert don == {"SPY": 6.0}
    assert mr == {"SPY": 5.0, "QQQ": 3.0}


def test_iso8601_same_second_timestamp_sorting_utc():
    """Same-second '.500000Z' vs 'Z' and '+00:00' vs 'Z' timestamps must sort chronologically."""
    orders = [
        # Sell 0.5s AFTER buy in the same second (ASCII '.' < 'Z' used to misorder this!)
        {
            "symbol": "SPY",
            "side": "sell",
            "status": "filled",
            "filled_qty": "10",
            "filled_at": "2026-12-01T14:37:01.500000Z",
            "client_order_id": "donchian_exit_SPY_20261201143701_2222",
        },
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "10",
            "filled_at": "2026-12-01T14:37:01Z",
            "client_order_id": "donchian_entry_SPY_20261201143701_1111",
        },
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "10",
            "filled_at": "2026-12-01T14:37:00+00:00",
            "client_order_id": "meanrev_entry_SPY_20261201143700_3333",
        },
    ]
    positions = [{"symbol": "SPY", "qty": "10"}]

    assert compute_bot_owned_shares(orders, positions, "donchian_") == {}
    assert compute_bot_owned_shares(orders, positions, "meanrev_", legacy_fallback_for_donchian=False) == {"SPY": 10.0}


def test_fractional_share_floor_dust_guard_and_settle_wait(monkeypatch):
    """Fractional quantities are floored (never rounded up past live_qty); dust submits nothing."""
    import bot.common as common_mod

    sleep_calls: list[float] = []
    monkeypatch.setattr(common_mod.time, "sleep", lambda sec: sleep_calls.append(sec))

    # 1.9999996 must floor to 1.999999 (never 2.0)
    orders_frac = [
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "1.9999996",
            "filled_at": "2026-12-01T14:37:00Z",
            "client_order_id": "donchian_entry_SPY_20261201143700_1111",
        }
    ]
    owned = compute_bot_owned_shares(orders_frac, [{"symbol": "SPY", "qty": "1.9999996"}], "donchian_")
    assert owned == {"SPY": 1.999999}
    assert owned["SPY"] <= 1.9999996

    # Dust 0.0000004 floors to 0.0 -> omitted from ledger & submit_bot_exit returns None
    orders_dust = [
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "0.0000004",
            "filled_at": "2026-12-01T14:37:00Z",
            "client_order_id": "donchian_entry_SPY_20261201143700_1111",
        }
    ]
    assert compute_bot_owned_shares(orders_dust, [{"symbol": "SPY", "qty": "0.0000004"}], "donchian_") == {}

    client_dust = _FakeAlpacaClient(
        [{"id": "ord-1", "symbol": "SPY", "client_order_id": "donchian_stop_SPY_20261201143700_1111"}]
    )
    assert submit_bot_exit(client_dust, "SPY", 0.0000004, "donchian_") is None
    assert client_dust.canceled_ids == []
    assert client_dust.submitted_orders == []

    # 1.23456789 formats floored as "1.234567" and triggers settle wait when stop canceled
    client_frac = _FakeAlpacaClient(
        [{"id": "ord-stop", "symbol": "SPY", "client_order_id": "donchian_stop_SPY_20261201143700_1111"}]
    )
    res = submit_bot_exit(client_frac, "SPY", 1.23456789, "donchian_")
    assert res is not None
    assert client_frac.submitted_orders[0]["qty"] == "1.234567"
    assert sleep_calls == [1.0]


def test_sleeve_allocator_nan_inf_and_none_guards(monkeypatch):
    """Non-finite env alloc falls back to default; None account fields do not crash."""
    from bot.common import get_sleeve_alloc_pct

    monkeypatch.setenv("DONCHIAN_ALLOC_PCT", "nan")
    assert get_sleeve_alloc_pct("DONCHIAN_ALLOC_PCT", 0.60) == 0.60

    monkeypatch.setenv("DONCHIAN_ALLOC_PCT", "inf")
    assert get_sleeve_alloc_pct("DONCHIAN_ALLOC_PCT", 0.60) == 0.60

    monkeypatch.setenv("DONCHIAN_ALLOC_PCT", "-inf")
    assert get_sleeve_alloc_pct("DONCHIAN_ALLOC_PCT", 0.60) == 0.60

    budget = compute_bot_budget(
        {"equity": "100000", "cash": None, "regt_buying_power": None},
        bot_positions_value=0.0,
        alloc_pct=0.60,
    )
    assert budget["equity"] == 100000.0
    assert budget["cash"] == 0.0
    assert budget["available_budget"] == 0.0


def test_client_order_id_suffix_sanitization_and_whitespace_consistency():
    """Suffix is sanitized to alphanumeric; whitespace client_order_ids match consistently."""
    fixed_dt = datetime(2026, 12, 17, 17, 0, 0, tzinfo=UTC)
    cid = make_client_order_id("donchian_", "entry", "SPY", now=fixed_dt, suffix="a/b!")
    assert cid == "donchian_entry_SPY_20261217170000_ab00"

    ws_cid = "  donchian_entry_SPY_20261217170000_abcd  "
    assert parse_bot_from_client_order_id(ws_cid) == "donchian"

    orders = [
        {
            "symbol": "SPY",
            "side": "buy",
            "status": "filled",
            "filled_qty": "7",
            "filled_at": "2026-12-17T17:00:00Z",
            "client_order_id": ws_cid,
        }
    ]
    assert compute_bot_owned_shares(orders, [{"symbol": "SPY", "qty": "7"}], "donchian_", legacy_fallback_for_donchian=False) == {"SPY": 7.0}

    client = _FakeAlpacaClient(
        [{"id": "ws-stop", "symbol": "SPY", "client_order_id": "  donchian_stop_SPY_20261217170000_abcd  "}]
    )
    assert cancel_bot_open_orders(client, "SPY", "donchian_") == ["ws-stop"]

