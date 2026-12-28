"""
Shared infrastructure for the Quant Desk multi-bot trading suite.

Provides:
- Reusable Alpaca Paper REST client (`AlpacaClient`) with automatic dry-run support
- Deterministic `client_order_id` generation and bot attribution parsing
- Bot-owned share ledger reconstruction & isolated per-bot exit execution
- 60/40 capital sleeve budget allocator
- Shared notifications (ntfy, Telegram, Discord) & scheduled-run deduplication
- Public JSON snapshot writer with strict privacy guard (blocks secrets/account data)
"""

from __future__ import annotations

import json
import math
import os
import re
import secrets
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd
import requests

PAPER_BASE_URL = "https://paper-api.alpaca.markets"
SCHEMA_VERSION = "1.0"
MAX_CLIENT_ORDER_ID_LEN = 48

DOCS_DATA_DIR = Path(__file__).resolve().parent.parent / "docs" / "data"

BOT_PREFIXES = {
    "donchian": "donchian_",
    "mean_reversion": "meanrev_",
    "crypto_turnover": "crypto_",
    "turbo_margin": "turbo_",
    "council": "council_",
}

MANIFEST_BOT_ORDER = [
    "turbo_margin",
    "crypto_turnover",
    "donchian",
    "mean_reversion",
    "council",
    "briefing",
]

# Keys that must NEVER appear in public docs/data/*.json snapshots
FORBIDDEN_PUBLIC_KEYS = frozenset({
    "account_number",
    "account_id",
    "equity",
    "last_equity",
    "portfolio_value",
    "cash",
    "buying_power",
    "regt_buying_power",
    "daytrading_buying_power",
    "non_marginable_buying_power",
    "long_market_value",
    "short_market_value",
    "position_market_value",
    "initial_margin",
    "maintenance_margin",
    "last_maintenance_margin",
    "accrued_fees",
    "alpaca_api_key",
    "alpaca_secret_key",
    "apca-api-key-id",
    "apca-api-secret-key",
    "api_key",
    "secret_key",
    "telegram_bot_token",
    "discord_webhook_url",
    "github_token",
    "filled_avg_price",
    "filled_qty",
    "avg_entry_price",
    "unrealized_pl",
    "unrealized_plpc",
    "cost_basis",
    "market_value",
})


def _normalize_public_key(key: Any) -> str:
    """Normalize dict keys by stripping underscores, hyphens, and whitespace, then lowercasing."""
    return re.sub(r"[\s_-]+", "", str(key)).lower()


_FORBIDDEN_PUBLIC_KEYS_NORM = frozenset(_normalize_public_key(k) for k in FORBIDDEN_PUBLIC_KEYS)


def fmt_money(val: Any) -> str:
    """Format a numeric value as USD currency."""
    try:
        return f"${float(val):,.2f}"
    except (TypeError, ValueError):
        return "-"


def utc_now_iso(now: datetime | None = None) -> str:
    """Return an ISO-8601 UTC timestamp string ending in 'Z'."""
    dt = now or datetime.now(UTC)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_client_order_id(
    prefix: str,
    action: str,
    symbol: str,
    now: datetime | None = None,
    suffix: str | None = None,
) -> str:
    """
    Build a deterministic Alpaca `client_order_id` (<= 48 chars).

    Format: `<prefix>_<action>_<SYMBOL>_<YYYYMMDDHHMMSS>_<4hex>`
    """
    clean_prefix = re.sub(r"[^a-zA-Z0-9]", "", prefix.rstrip("_")).lower()
    clean_action = re.sub(r"[^a-zA-Z0-9]", "", action).lower()
    clean_symbol = re.sub(r"[^a-zA-Z0-9]", "", symbol).upper()

    dt = now or datetime.now(UTC)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    ts = dt.astimezone(UTC).strftime("%Y%m%d%H%M%S")

    raw_suffix = suffix if suffix is not None else secrets.token_hex(2)
    hex_part = re.sub(r"[^a-zA-Z0-9]", "", str(raw_suffix)).lower()[:4]
    if len(hex_part) < 4:
        hex_part = hex_part.ljust(4, "0")

    # Reserve room for `<prefix>_<action>_<sym>_<ts>_<4hex>`
    fixed_len = len(clean_prefix) + 1 + len(clean_action) + 1 + 1 + len(ts) + 1 + len(hex_part)
    max_sym_len = max(1, MAX_CLIENT_ORDER_ID_LEN - fixed_len)
    sym_trimmed = clean_symbol[:max_sym_len]

    cid = f"{clean_prefix}_{clean_action}_{sym_trimmed}_{ts}_{hex_part}"
    return cid[:MAX_CLIENT_ORDER_ID_LEN]


def parse_bot_from_client_order_id(client_order_id: str | None) -> str:
    """Map an Alpaca `client_order_id` to 'donchian', 'mean_reversion', 'crypto_turnover', or 'manual'."""
    if not client_order_id:
        return "manual"
    cid = str(client_order_id).strip().lower()
    if cid.startswith("donchian_"):
        return "donchian"
    if cid.startswith("meanrev_"):
        return "mean_reversion"
    if cid.startswith("crypto_"):
        return "crypto_turnover"
    if cid.startswith("turbo_"):
        return "turbo_margin"
    if cid.startswith("council_"):
        return "council"
    return "manual"


class AlpacaClient:
    """Minimal Alpaca Paper REST client with automatic dry-run detection."""

    def __init__(
        self,
        api_key: str | None = None,
        secret_key: str | None = None,
        base_url: str = PAPER_BASE_URL,
        timeout: int = 15,
    ) -> None:
        self.api_key = (
            api_key if api_key is not None else os.getenv("ALPACA_API_KEY", "")
        ).strip()
        self.secret_key = (
            secret_key if secret_key is not None else os.getenv("ALPACA_SECRET_KEY", "")
        ).strip()
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    @property
    def is_dry_run(self) -> bool:
        return not (self.api_key and self.secret_key)

    @property
    def headers(self) -> dict[str, str] | None:
        if self.is_dry_run:
            return None
        return {
            "APCA-API-KEY-ID": self.api_key,
            "APCA-API-SECRET-KEY": self.secret_key,
            "Content-Type": "application/json",
        }

    def _require_headers(self) -> dict[str, str]:
        hdrs = self.headers
        if hdrs is None:
            raise RuntimeError("Alpaca API credentials are not configured (dry-run mode).")
        return hdrs

    @staticmethod
    def _raise_error(resp: requests.Response, method: str, path: str) -> None:
        raise RuntimeError(f"Alpaca {method} {path} failed ({resp.status_code}): {resp.text}")

    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        hdrs = self._require_headers()
        resp = requests.get(
            f"{self.base_url}{path}",
            headers=hdrs,
            params=params,
            timeout=self.timeout,
        )
        if not resp.ok:
            self._raise_error(resp, "GET", path)
        return resp.json()

    def post(self, path: str, payload: dict[str, Any]) -> Any:
        hdrs = self._require_headers()
        resp = requests.post(
            f"{self.base_url}{path}",
            json=payload,
            headers=hdrs,
            timeout=self.timeout,
        )
        if not resp.ok:
            self._raise_error(resp, "POST", path)
        return resp.json()

    def delete(self, path: str) -> None:
        hdrs = self._require_headers()
        resp = requests.delete(
            f"{self.base_url}{path}",
            headers=hdrs,
            timeout=self.timeout,
        )
        if resp.status_code == 404:
            return
        if not resp.ok:
            self._raise_error(resp, "DELETE", path)

    def get_clock(self) -> dict[str, Any]:
        return self.get("/v2/clock")

    def get_account(self) -> dict[str, Any]:
        return self.get("/v2/account")

    def get_positions(self) -> list[dict[str, Any]]:
        return self.get("/v2/positions")

    def get_position(self, symbol: str) -> dict[str, Any]:
        return self.get(f"/v2/positions/{symbol}")

    def get_orders(
        self,
        status: str = "all",
        limit: int = 500,
        direction: str = "desc",
    ) -> list[dict[str, Any]]:
        return self.get(
            "/v2/orders",
            params={"status": status, "limit": limit, "direction": direction},
        )

    def get_order(self, order_id: str) -> dict[str, Any]:
        return self.get(f"/v2/orders/{order_id}")

    def submit_order(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self.post("/v2/orders", payload)

    def cancel_order(self, order_id: str) -> None:
        self.delete(f"/v2/orders/{order_id}")

    def wait_for_order_fill(
        self,
        order_id: str,
        timeout_sec: int = 30,
        poll_interval: float = 2.0,
    ) -> dict[str, Any]:
        terminal_statuses = ("filled", "canceled", "expired", "rejected", "replaced")
        order: dict[str, Any] = {}
        attempts = max(1, int(timeout_sec // max(0.1, poll_interval)))
        for _ in range(attempts):
            time.sleep(poll_interval)
            order = self.get_order(order_id)
            if order.get("status") in terminal_statuses:
                return order
        return order


def _parse_iso_utc(ts: Any) -> datetime:
    """Parse an ISO-8601 timestamp string to a timezone-aware UTC datetime."""
    if not ts:
        return datetime.min.replace(tzinfo=UTC)
    raw = str(ts).strip()
    if not raw:
        return datetime.min.replace(tzinfo=UTC)
    if raw.endswith(("Z", "z")):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return datetime.min.replace(tzinfo=UTC)


def _order_sort_key(order: dict[str, Any]) -> datetime:
    raw = (
        order.get("filled_at")
        or order.get("updated_at")
        or order.get("submitted_at")
        or order.get("created_at")
    )
    return _parse_iso_utc(raw)


def _floor_qty(qty: float) -> float:
    """Floor a share quantity to 6 decimal places so it never exceeds live/owned shares."""
    if not math.isfinite(qty) or qty <= 0.0:
        return 0.0
    return math.floor(qty * 1_000_000) / 1_000_000


def _safe_float(val: Any, default: float = 0.0) -> float:
    """Parse a float safely, returning `default` for None, empty, invalid, or non-finite values."""
    if val is None or val == "":
        return default
    try:
        parsed = float(val)
    except (TypeError, ValueError):
        return default
    return parsed if math.isfinite(parsed) else default


def compute_bot_owned_shares(
    orders: list[dict[str, Any]],
    positions: list[dict[str, Any]],
    bot_prefix: str,
    legacy_fallback_for_donchian: bool = True,
) -> dict[str, float]:
    """
    Reconstruct per-symbol share counts owned by `bot_prefix` from filled Alpaca orders,
    clamped safely to the live Alpaca long position quantity so a bot never oversells or
    liquidates another bot's shares on a shared ticker.

    Legacy fallback:
    When `legacy_fallback_for_donchian=True` and `bot_prefix == "donchian_"`, if a symbol
    is held in live `positions` and has ZERO filled orders tagged with either `donchian_`
    or `meanrev_` (e.g., pre-upgrade untagged Donchian positions), Donchian adopts that
    legacy position's share count so it can still manage exits cleanly.
    """
    live_qty_by_sym: dict[str, float] = {}
    for pos in positions:
        sym = str(pos.get("symbol", "")).upper()
        qty = _safe_float(pos.get("qty"), 0.0)
        if sym and qty > 0.0:
            live_qty_by_sym[sym] = qty

    if not live_qty_by_sym:
        return {}

    # Replay all non-rejected orders with executed filled_qty > 0 in chronological UTC order
    # (includes partially-filled orders that later transitioned to canceled/expired/replaced)
    filled_orders = [
        o for o in orders
        if str(o.get("status") or "").strip().lower() != "rejected"
        and _safe_float(o.get("filled_qty"), 0.0) > 0.0
    ]
    filled_orders.sort(key=_order_sort_key)

    ledger_by_prefix: dict[str, dict[str, float]] = {}
    tagged_symbols_seen: set[str] = set()

    for order in filled_orders:
        sym = str(order.get("symbol", "")).upper()
        if not sym:
            continue
        cid = str(order.get("client_order_id") or "").strip()
        matched_prefix = None
        for pfx in BOT_PREFIXES.values():
            if cid.lower().startswith(pfx):
                matched_prefix = pfx
                break
        if matched_prefix is None:
            continue

        tagged_symbols_seen.add(sym)
        side = str(order.get("side", "")).lower()
        qty = _safe_float(order.get("filled_qty"), 0.0)
        sym_map = ledger_by_prefix.setdefault(matched_prefix, {})
        cur = sym_map.get(sym, 0.0)
        if side == "buy":
            sym_map[sym] = cur + qty
        elif side == "sell":
            sym_map[sym] = max(0.0, cur - qty)

    norm_prefix = bot_prefix.strip().lower()
    if not norm_prefix.endswith("_"):
        norm_prefix += "_"

    bot_ledger = ledger_by_prefix.get(norm_prefix, {})
    meanrev_ledger = ledger_by_prefix.get("meanrev_", {})

    owned: dict[str, float] = {}
    for sym, live_qty in live_qty_by_sym.items():
        bot_qty = bot_ledger.get(sym, 0.0)
        if (
            bot_qty <= 0.0
            and legacy_fallback_for_donchian
            and norm_prefix == "donchian_"
            and meanrev_ledger.get(sym, 0.0) <= 0.0
            and sym not in tagged_symbols_seen
        ):
            bot_qty = live_qty

        clamped = _floor_qty(min(bot_qty, live_qty))
        if clamped > 0.0:
            owned[sym] = clamped

    return owned


def compute_bot_short_shares(
    orders: list[dict[str, Any]],
    positions: list[dict[str, Any]],
    bot_prefix: str,
) -> dict[str, float]:
    """
    Reconstruct per-symbol short share counts owned by `bot_prefix` from filled Alpaca orders,
    clamped safely to the live Alpaca short position quantity (`qty < 0`) so a bot never
    over-covers or touches another bot's shares on a shared ticker.
    """
    live_short_by_sym: dict[str, float] = {}
    for pos in positions:
        sym = str(pos.get("symbol", "")).upper()
        qty = _safe_float(pos.get("qty"), 0.0)
        if sym and qty < 0.0:
            live_short_by_sym[sym] = abs(qty)

    if not live_short_by_sym:
        return {}

    filled_orders = [
        o for o in orders
        if str(o.get("status") or "").strip().lower() != "rejected"
        and _safe_float(o.get("filled_qty"), 0.0) > 0.0
    ]
    filled_orders.sort(key=_order_sort_key)

    norm_prefix = bot_prefix.strip().lower()
    if not norm_prefix.endswith("_"):
        norm_prefix += "_"

    short_ledger: dict[str, float] = {}
    for order in filled_orders:
        sym = str(order.get("symbol", "")).upper()
        if not sym or sym not in live_short_by_sym:
            continue
        cid = str(order.get("client_order_id") or "").strip().lower()
        if not cid.startswith(norm_prefix):
            continue
        side = str(order.get("side", "")).lower()
        qty = _safe_float(order.get("filled_qty"), 0.0)
        cur = short_ledger.get(sym, 0.0)
        if side == "sell":
            short_ledger[sym] = cur + qty
        elif side == "buy":
            short_ledger[sym] = max(0.0, cur - qty)

    owned: dict[str, float] = {}
    for sym, live_short in live_short_by_sym.items():
        bot_short = short_ledger.get(sym, 0.0)
        clamped = _floor_qty(min(bot_short, live_short))
        if clamped > 0.0:
            owned[sym] = clamped

    return owned


def cancel_bot_open_orders(
    client: AlpacaClient,
    symbol: str,
    bot_prefix: str,
    open_orders: list[dict[str, Any]] | None = None,
) -> list[str]:
    """
    Cancel ONLY open orders on `symbol` whose `client_order_id` starts with `bot_prefix`.
    Never cancels another bot's or manual open orders.
    """
    norm_prefix = bot_prefix.strip().lower()
    if not norm_prefix.endswith("_"):
        norm_prefix += "_"

    orders = open_orders if open_orders is not None else client.get_orders(status="open", limit=500)
    canceled_ids: list[str] = []
    sym_upper = symbol.upper()

    for order in orders:
        if str(order.get("symbol", "")).upper() != sym_upper:
            continue
        cid = str(order.get("client_order_id") or "").strip().lower()
        if cid.startswith(norm_prefix):
            order_id = str(order["id"])
            client.cancel_order(order_id)
            canceled_ids.append(order_id)

    return canceled_ids


def _format_qty(qty: float) -> str:
    floored = _floor_qty(qty)
    if floored <= 0.0:
        return "0"
    if floored.is_integer():
        return str(int(floored))
    return f"{floored:.6f}".rstrip("0").rstrip(".")


def submit_bot_exit(
    client: AlpacaClient,
    symbol: str,
    qty: float,
    bot_prefix: str,
    open_orders: list[dict[str, Any]] | None = None,
    settle_sec: float = 1.0,
    side: str = "sell",
) -> dict[str, Any] | None:
    """
    Safely exit ONLY this bot's shares on `symbol`:
    1. Floors `qty` to 6 decimals and skips dust (`<= 0`).
    2. Cancels only open orders tagged with `bot_prefix` for `symbol`, with a brief
       settle pause if any open orders were canceled.
    3. Submits a market sell order (or buy-to-cover when `side='buy'`) for exact floored
       `qty` tagged with `<bot_prefix>_exit_...` (or `<bot_prefix>_cover_...`).
    Never calls whole-symbol `DELETE /v2/positions/{symbol}`.
    """
    qty_str = _format_qty(qty)
    if qty <= 0.0 or qty_str == "0":
        return None

    canceled_ids = cancel_bot_open_orders(client, symbol, bot_prefix, open_orders=open_orders)
    if canceled_ids and settle_sec > 0:
        time.sleep(settle_sec)

    order_side = "buy" if str(side).strip().lower() == "buy" else "sell"
    action_tag = "cover" if order_side == "buy" else "exit"
    payload = {
        "symbol": symbol.upper(),
        "qty": qty_str,
        "side": order_side,
        "type": "market",
        "time_in_force": "day",
        "client_order_id": make_client_order_id(bot_prefix, action_tag, symbol),
    }
    return client.submit_order(payload)


def get_sleeve_alloc_pct(env_var: str, default: float) -> float:
    """Read a bot capital sleeve percentage from env, clamped to [0.0, 1.0]."""
    raw = os.getenv(env_var, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        if not math.isfinite(val):
            return default
        if val > 1.0:
            val = val / 100.0
        return max(0.0, min(1.0, val))
    except ValueError:
        return default


def compute_bot_budget(
    account: dict[str, Any],
    bot_positions_value: float,
    alloc_pct: float,
    max_single_pos_pct: float = 0.25,
    use_regt_margin: bool = False,
    cash_buffer: float = 0.98,
) -> dict[str, float]:
    """
    Compute available spendable budget and max single-position slot for a bot sleeve.

    Respects:
    - Total account equity * `alloc_pct` minus `bot_positions_value` (sleeve headroom)
    - Actual account cash (or Reg T buying power if opted in) * `cash_buffer`
    - Max single-position cap (`sleeve_target * max_single_pos_pct`)
    """
    equity = max(0.0, _safe_float(account.get("equity"), 0.0))
    cash = max(0.0, _safe_float(account.get("cash"), 0.0))
    raw_bp = _safe_float(account.get("regt_buying_power"), cash) if use_regt_margin else cash
    account_spendable = max(0.0, raw_bp * cash_buffer)

    clamped_alloc = max(0.0, min(1.0, _safe_float(alloc_pct, 0.0)))
    sleeve_target = equity * clamped_alloc
    deployed = max(0.0, _safe_float(bot_positions_value, 0.0))
    sleeve_headroom = max(0.0, sleeve_target - deployed)
    available_budget = min(sleeve_headroom, account_spendable)
    max_slot = sleeve_target * max(0.0, min(1.0, float(max_single_pos_pct)))

    return {
        "equity": round(equity, 2),
        "cash": round(cash, 2),
        "sleeve_target": round(sleeve_target, 2),
        "bot_positions_value": round(deployed, 2),
        "sleeve_headroom": round(sleeve_headroom, 2),
        "available_budget": round(available_budget, 2),
        "max_slot": round(max_slot, 2),
    }


def compute_bot_positions_value(
    bot_owned_shares: dict[str, float],
    positions: list[dict[str, Any]],
) -> float:
    """Compute current market value of a bot's owned shares using live Alpaca prices."""
    price_by_sym: dict[str, float] = {}
    for pos in positions:
        sym = str(pos.get("symbol", "")).upper()
        try:
            price = float(pos.get("current_price") or pos.get("avg_entry_price") or 0.0)
        except (TypeError, ValueError):
            price = 0.0
        if sym and price > 0:
            price_by_sym[sym] = price

    total = 0.0
    for sym, qty in bot_owned_shares.items():
        total += max(0.0, qty) * price_by_sym.get(sym.upper(), 0.0)
    return round(total, 2)


def drop_partial_intraday_bar(
    df: pd.DataFrame,
    now_ny: datetime | None = None,
) -> pd.DataFrame:
    """Drop today's partial daily candle if NY time is before 16:00 close."""
    if df is None or len(df) == 0:
        return df
    dt_ny = now_ny or datetime.now(ZoneInfo("America/New_York"))
    if df.index[-1].date() == dt_ny.date() and dt_ny.hour < 16:
        return df.iloc[:-1]
    return df


def already_ran_scheduled_today(
    now_ny: datetime,
    workflow_file: str = "daily_trade.yml",
) -> bool:
    """Check GitHub Actions API to avoid duplicate runs across primary + backup crons."""
    token = os.getenv("GITHUB_TOKEN", "").strip()
    repo = os.getenv("GITHUB_REPOSITORY", "").strip()
    current_run_id = os.getenv("GITHUB_RUN_ID", "").strip()
    if not token or not repo:
        return False
    try:
        resp = requests.get(
            f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_file}/runs?event=schedule&per_page=10",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
            },
            timeout=10,
        )
        resp.raise_for_status()
        for run in resp.json().get("workflow_runs", []):
            if str(run.get("id", "")) == current_run_id:
                continue
            if run.get("status") != "completed" or run.get("conclusion") != "success":
                continue
            created_at = run.get("created_at", "")
            if not created_at:
                continue
            run_ny = datetime.fromisoformat(created_at).astimezone(
                ZoneInfo("America/New_York")
            )
            if run_ny.date() == now_ny.date() and (run_ny.hour * 60 + run_ny.minute) >= (9 * 60 + 35):
                return True
    except (requests.RequestException, ValueError, KeyError, TypeError) as exc:
        print(f"[WARN] Failed to check prior scheduled runs: {exc}")
    return False


def should_skip_scheduled_run(now_ny: datetime, cron_schedule: str) -> tuple[bool, str]:
    """Evaluate DST-aware primary/backup cron dedup and NY market window guard."""
    utcoffset = now_ny.utcoffset()
    is_edt = utcoffset is not None and utcoffset.total_seconds() == -4 * 3600
    primary_cron = "37 13 * * 1-5" if is_edt else "37 14 * * 1-5"
    backup_cron = "37 14 * * 1-5" if is_edt else "07 15 * * 1-5"

    if cron_schedule and cron_schedule not in (primary_cron, backup_cron):
        return (
            True,
            (f"Skipping cron '{cron_schedule}' (active NY schedule is primary='{primary_cron}', "
            f"backup='{backup_cron}' for {now_ny.tzname()})."),
        )
    if cron_schedule == backup_cron and already_ran_scheduled_today(now_ny):
        return True, "Primary scheduled run already completed today; skipping backup run."

    mins = now_ny.hour * 60 + now_ny.minute
    if not (9 * 60 + 30 <= mins <= 15 * 60 + 45):
        return True, f"Outside scheduled NY market window ({now_ny.strftime('%H:%M %Z')}). Skipping."

    return False, ""


def send_notification(title: str, body: str) -> None:
    """Send daily trade/status notification to ntfy, Telegram, and/or Discord if configured."""
    configured = False

    ntfy_topic = os.getenv("NTFY_TOPIC", "").strip()
    if ntfy_topic:
        configured = True
        try:
            r = requests.post(
                f"https://ntfy.sh/{ntfy_topic}",
                data=body.encode("utf-8"),
                headers={"Title": title},
                timeout=10,
            )
            r.raise_for_status()
            print(f"[NOTIFY] Sent to ntfy topic: {ntfy_topic}")
        except requests.RequestException as exc:
            resp = getattr(exc, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {exc}"
            print(f"[NOTIFY WARN] ntfy failed{detail}")

    tg_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    tg_chat = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    if tg_token and tg_chat:
        configured = True
        try:
            r = requests.post(
                f"https://api.telegram.org/bot{tg_token}/sendMessage",
                json={"chat_id": tg_chat, "text": f"{title}\n\n{body}"},
                timeout=10,
            )
            r.raise_for_status()
            print("[NOTIFY] Sent to Telegram")
        except requests.RequestException as exc:
            resp = getattr(exc, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {exc}"
            print(f"[NOTIFY WARN] Telegram failed{detail}")

    discord_url = os.getenv("DISCORD_WEBHOOK_URL", "").strip()
    if discord_url:
        configured = True
        try:
            r = requests.post(
                discord_url,
                json={"content": f"**{title}**\n```\n{body}\n```"},
                timeout=10,
            )
            r.raise_for_status()
            print("[NOTIFY] Sent to Discord")
        except requests.RequestException as exc:
            resp = getattr(exc, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {exc}"
            print(f"[NOTIFY WARN] Discord failed{detail}")

    if not configured:
        print(
            "[NOTIFY] No notification channel configured "
            "(set NTFY_TOPIC, TELEGRAM_*, or DISCORD_WEBHOOK_URL in GitHub Secrets)."
        )


def _get_active_secrets() -> list[str]:
    """Return configured sensitive credential/token values to block from public JSON."""
    env_names = (
        "ALPACA_API_KEY",
        "ALPACA_SECRET_KEY",
        "ALPACA_API_KEY_KAI",
        "ALPACA_SECRET_KEY_KAI",
        "ALPACA_API_KEY_7STEP",
        "ALPACA_SECRET_KEY_7STEP",
        "ALPACA_API_KEY_COUNCIL",
        "ALPACA_SECRET_KEY_COUNCIL",
        "GEMINI_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENROUTER_API_KEY",
        "TELEGRAM_BOT_TOKEN",
        "DISCORD_WEBHOOK_URL",
        "GITHUB_TOKEN",
    )
    return [
        val
        for name in env_names
        if len(val := os.getenv(name, "").strip()) >= 6
    ]


def assert_public_snapshot_safe(payload: Any, path: str = "root") -> None:
    """
    Strictly enforce the privacy boundary on public JSON snapshots.

    Raises ValueError if any forbidden private Alpaca field name or configured
    secret/token value appears anywhere in the payload (including nested dicts,
    lists, tuples, and dict keys).
    """
    active_secrets = _get_active_secrets()

    def _walk(node: Any, cur_path: str) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                key_str = str(k)
                if _normalize_public_key(key_str) in _FORBIDDEN_PUBLIC_KEYS_NORM:
                    raise ValueError(
                        f"Privacy guard blocked forbidden private key '{k}' at {cur_path}"
                    )
                for sec in active_secrets:
                    if sec in key_str:
                        raise ValueError(
                            f"Privacy guard blocked secret credential leak in key at {cur_path}"
                        )
                _walk(v, f"{cur_path}.{k}")
        elif isinstance(node, (list, tuple)):
            for idx, item in enumerate(node):
                _walk(item, f"{cur_path}[{idx}]")
        elif isinstance(node, str):
            for sec in active_secrets:
                if sec in node:
                    raise ValueError(
                        f"Privacy guard blocked secret credential leak at {cur_path}"
                    )

    _walk(payload, path)


def _atomic_write_json(target_path: Path, payload: dict[str, Any]) -> Path:
    assert_public_snapshot_safe(payload)
    serialized = json.dumps(payload, indent=2) + "\n"
    for sec in _get_active_secrets():
        if sec in serialized:
            raise ValueError("Privacy guard blocked secret credential leak in serialized JSON")
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    tmp_path.write_text(serialized, encoding="utf-8")
    os.replace(tmp_path, target_path)
    return target_path


def write_bot_snapshot(
    bot_id: str,
    payload: dict[str, Any],
    data_dir: Path | None = None,
) -> Path:
    """Write a privacy-checked public bot JSON snapshot to `docs/data/bots/<bot_id>.json`."""
    base_dir = Path(data_dir) if data_dir is not None else DOCS_DATA_DIR
    clean_id = re.sub(r"[^a-zA-Z0-9_-]", "", bot_id).lower()
    if not clean_id:
        raise ValueError("bot_id must be non-empty")
    target = base_dir / "bots" / f"{clean_id}.json"
    return _atomic_write_json(target, payload)


def update_manifest(
    bot_meta: dict[str, Any],
    data_dir: Path | None = None,
    updated_at: str | None = None,
) -> Path:
    """Upsert a bot metadata entry in `docs/data/manifest.json` with privacy enforcement."""
    base_dir = Path(data_dir) if data_dir is not None else DOCS_DATA_DIR
    manifest_path = base_dir / "manifest.json"
    now_iso = updated_at or utc_now_iso()

    existing_bots: list[dict[str, Any]] = []
    if manifest_path.exists():
        try:
            existing = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(existing.get("bots"), list):
                existing_bots = existing["bots"]
        except (OSError, ValueError, TypeError):
            existing_bots = []

    bot_id = bot_meta["id"]
    bots_by_id = {b["id"]: b for b in existing_bots if isinstance(b, dict) and "id" in b}
    bots_by_id[bot_id] = bot_meta

    ordered_bots: list[dict[str, Any]] = []
    for known_id in MANIFEST_BOT_ORDER:
        if known_id in bots_by_id:
            ordered_bots.append(bots_by_id.pop(known_id))
    for remaining_id in sorted(bots_by_id.keys()):
        ordered_bots.append(bots_by_id[remaining_id])

    manifest_payload = {
        "schema_version": SCHEMA_VERSION,
        "updated_at": now_iso,
        "bots": ordered_bots,
    }
    return _atomic_write_json(manifest_path, manifest_payload)


_BOT_PAUSE_ENV_ALIAS = {
    "donchian": "BOT_PAUSED_DONCHIAN",
    "mean_reversion": "BOT_PAUSED_MEANREV",
    "crypto_turnover": "BOT_PAUSED_CRYPTO",
    "turbo_margin": "BOT_PAUSED_TURBO",
    "council": "BOT_PAUSED_COUNCIL",
}


def normalize_symbol_key(symbol: str) -> str:
    """Normalize symbol across equity/crypto formats (e.g. 'LINK/USD' -> 'LINKUSD')."""
    return re.sub(r"[\s/_-]+", "", str(symbol or "")).upper()


def parse_ticker_blacklist(raw: str | None = None) -> set[str]:
    """Parse comma/space separated ticker blacklist into normalized symbol keys."""
    text = raw if raw is not None else os.getenv("TICKER_BLACKLIST", "")
    tokens = re.split(r"[\s,;]+", str(text or "").strip())
    return {norm for tok in tokens if (norm := normalize_symbol_key(tok))}


def get_env_float(name: str, default: float) -> float:
    """Safely read a float env var with fallback to `default`."""
    raw = os.getenv(name, "").strip()
    if not raw:
        return float(default)
    try:
        val = float(raw)
        return val if math.isfinite(val) else float(default)
    except ValueError:
        return float(default)


def get_env_int(name: str, default: int) -> int:
    """Safely read an integer env var with fallback to `default`."""
    raw = os.getenv(name, "").strip()
    if not raw:
        return int(default)
    try:
        return int(float(raw))
    except ValueError:
        return int(default)


def _is_truthy_env(name: str) -> bool:
    return os.getenv(name, "").strip().lower() in {"1", "true", "yes", "on", "paused"}


def check_data_freshness(
    last_bar_dt: datetime | str | None,
    max_age_minutes: float | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Check whether market data timestamp is fresh enough for live execution."""
    limit = (
        max(0.0, float(max_age_minutes))
        if max_age_minutes is not None
        else max(0.0, get_env_float("STALE_DATA_MAX_MINUTES", 0.0))
    )
    if last_bar_dt is None:
        return {"fresh": True, "age_minutes": None, "reason": "No timestamp supplied"}

    if isinstance(last_bar_dt, str):
        try:
            dt = datetime.fromisoformat(last_bar_dt.strip())
        except ValueError:
            return {"fresh": True, "age_minutes": None, "reason": "Unparseable timestamp"}
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    else:
        dt = last_bar_dt
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)

    ref_now = now_utc or datetime.now(UTC)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=UTC)
    age_min = max(0.0, (ref_now - dt).total_seconds() / 60.0)
    if limit > 0.0 and age_min > limit:
        return {
            "fresh": False,
            "age_minutes": round(age_min, 1),
            "reason": f"Stale market quote/bar ({age_min:.1f}m > {limit:.1f}m limit)",
        }
    return {"fresh": True, "age_minutes": round(age_min, 1), "reason": "OK"}


def is_crypto_trades_held() -> bool:
    """Return True when HOLD_CRYPTO_TRADES is enabled to freeze all crypto buys and sells."""
    return _is_truthy_env("HOLD_CRYPTO_TRADES")


def check_entry_guardrails(
    account: dict[str, Any],
    positions: list[dict[str, Any]],
    bot_id: str,
    *,
    open_orders: list[dict[str, Any]] | None = None,
    sleeve_exposure_pct: float | None = None,
    data_age_minutes: float | None = None,
    max_data_age_minutes: float | None = None,
) -> dict[str, Any]:
    """
    Evaluate global and per-sleeve entry guardrails before submitting new trades:
      1. Crypto Hold freeze (`HOLD_CRYPTO_TRADES`)
      2. Per-sleeve kill switch (`BOT_PAUSED_*`)
      3. Stale-data guard (`STALE_DATA_MAX_MINUTES`)
      4. Daily Loss Circuit Breaker (`MAX_DAILY_LOSS_PCT`)
      5. Portfolio Heat cap (`MAX_PORTFOLIO_HEAT_PCT`)
      6. Per-sleeve exposure cap (`MAX_SLEEVE_EXPOSURE_PCT`)
      7. Hard Cap on Simultaneous Open Positions (`MAX_OPEN_POSITIONS`)
      8. Ticker Blacklist (`TICKER_BLACKLIST`), risk budget & drawdown scale
    """
    clean_bot = str(bot_id or "").strip().lower()
    pause_vars = {f"BOT_PAUSED_{clean_bot.upper()}"}
    if clean_bot in _BOT_PAUSE_ENV_ALIAS:
        pause_vars.add(_BOT_PAUSE_ENV_ALIAS[clean_bot])

    equity = float(account.get("equity", 0.0) or 0.0)
    last_equity = float(account.get("last_equity", 0.0) or 0.0)
    day_pnl_pct = ((equity - last_equity) / last_equity) * 100.0 if last_equity > 0 else 0.0

    blacklist = parse_ticker_blacklist()
    max_loss_pct = max(0.0, get_env_float("MAX_DAILY_LOSS_PCT", 0.0))
    max_open_positions = max(0, get_env_int("MAX_OPEN_POSITIONS", 0))
    max_heat_pct = max(0.0, get_env_float("MAX_PORTFOLIO_HEAT_PCT", 0.0))
    max_sleeve_cap_pct = max(0.0, get_env_float("MAX_SLEEVE_EXPOSURE_PCT", 0.0))
    stale_limit = (
        max(0.0, float(max_data_age_minutes))
        if max_data_age_minutes is not None
        else max(0.0, get_env_float("STALE_DATA_MAX_MINUTES", 0.0))
    )
    risk_per_trade_pct = max(0.1, get_env_float("RISK_PER_TRADE_PCT", 1.0))
    dd_scale_max = max(0.0, get_env_float("DRAWDOWN_SCALE_MAX_PCT", 0.0))
    if dd_scale_max > 0.0 and day_pnl_pct < 0.0:
        drawdown_scale = round(max(0.0, min(1.0, 1.0 - abs(day_pnl_pct) / dd_scale_max)), 4)
    else:
        drawdown_scale = 1.0

    heat_pct = 0.0
    if open_orders is not None or max_heat_pct > 0.0:
        from bot import quant_engine

        heat_info = quant_engine.compute_portfolio_heat(positions, open_orders or [], equity)
        heat_pct = float(heat_info.get("heat_pct", 0.0))

    base_meta = {
        "blacklist": blacklist,
        "max_open_positions": max_open_positions,
        "day_pnl_pct": round(day_pnl_pct, 2),
        "risk_per_trade_pct": round(risk_per_trade_pct, 3),
        "drawdown_scale": drawdown_scale,
        "portfolio_heat_pct": round(heat_pct, 2),
        "max_portfolio_heat_pct": round(max_heat_pct, 2),
    }

    if clean_bot == "crypto_turnover" and is_crypto_trades_held():
        return {
            "allowed": False,
            "reason": "Crypto trades on HOLD (HOLD_CRYPTO_TRADES=true)",
            "action": "CRYPTO_HOLD",
            **base_meta,
        }

    for pvar in sorted(pause_vars):
        if _is_truthy_env(pvar):
            return {
                "allowed": False,
                "reason": f"Paused via Per-Sleeve Kill Switch ({pvar}=true)",
                "action": "PAUSED_KILL_SWITCH",
                **base_meta,
            }

    if stale_limit > 0.0 and data_age_minutes is not None and float(data_age_minutes) > stale_limit:
        return {
            "allowed": False,
            "reason": f"Stale market data ({float(data_age_minutes):.1f}m > {stale_limit:.1f}m limit)",
            "action": "STALE_DATA_HALT",
            **base_meta,
        }

    if max_loss_pct > 0.0 and day_pnl_pct <= -max_loss_pct:
        return {
            "allowed": False,
            "reason": f"Daily Loss Circuit Breaker tripped ({day_pnl_pct:.2f}% <= -{max_loss_pct:.2f}%)",
            "action": "CIRCUIT_BREAKER",
            **base_meta,
        }

    if max_heat_pct > 0.0 and heat_pct >= max_heat_pct:
        return {
            "allowed": False,
            "reason": f"Portfolio Heat cap reached ({heat_pct:.2f}% >= {max_heat_pct:.2f}%)",
            "action": "MAX_HEAT_CAP",
            **base_meta,
        }

    if max_sleeve_cap_pct > 0.0 and sleeve_exposure_pct is not None and float(sleeve_exposure_pct) >= max_sleeve_cap_pct:
        return {
            "allowed": False,
            "reason": f"Sleeve exposure cap reached ({float(sleeve_exposure_pct):.1f}% >= {max_sleeve_cap_pct:.1f}%)",
            "action": "SLEEVE_CAP",
            **base_meta,
        }

    if max_open_positions > 0 and len(positions) >= max_open_positions:
        return {
            "allowed": False,
            "reason": f"Max Open Positions cap reached ({len(positions)}/{max_open_positions})",
            "action": "MAX_POSITIONS_CAP",
            **base_meta,
        }

    return {
        "allowed": True,
        "reason": "OK",
        "action": "OK",
        **base_meta,
    }


