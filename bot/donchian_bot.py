"""
Automated 5-Asset Donchian 20/10 + 200 SMA Paper Trading Bot (Alpaca Paper API).

Rules (Daily, Long-Only):
- Universe: SPY, QQQ, AAPL, MSFT, NVDA (full available cash split across active signals by default)
- Entry: Previous daily Close > 200 SMA AND Previous daily Close > Prior 20-day High
- Exit:  Previous daily Close < Prior 10-day Low, OR protective 2.5x ATR Stop Loss
- Runs in DRY-RUN mode automatically if ALPACA_API_KEY / ALPACA_SECRET_KEY are unset.
"""

import math
import os
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import requests
import yfinance as yf

SYMBOLS = [
    # US Indices
    "SPY", "QQQ", "IWM",
    # Mega-Cap Tech
    "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL",
    # Commodities & Energy (often rally when equities pull back)
    "GLD", "SLV", "XLE", "USO",
    # Defensive Sectors & Bonds (safe havens in bear markets)
    "TLT", "XLU", "XLP", "XLV",
]
ENTRY_LEN = 20
EXIT_LEN = 10
TREND_LEN = 200
ATR_LEN = 14
SL_ATR_MULT = 2.5
USE_FULL_BALANCE = True   # Deploy available cash across active signals (up to MAX_SINGLE_POS_PCT each)
MAX_SINGLE_POS_PCT = 0.25 # Max 25% of equity (~$25k) per position -> up to 4 full positions
USE_REGT_MARGIN = False   # Keep False by default (no 2x overnight margin leverage unless opted in)
PAPER_BASE_URL = "https://paper-api.alpaca.markets"


def _fmt_money(val) -> str:
    try:
        return f"${float(val):,.2f}"
    except (TypeError, ValueError):
        return "-"


def already_ran_scheduled_today(now_ny: datetime) -> bool:
    token = os.getenv("GITHUB_TOKEN", "").strip()
    repo = os.getenv("GITHUB_REPOSITORY", "").strip()
    current_run_id = os.getenv("GITHUB_RUN_ID", "").strip()
    if not token or not repo:
        return False
    try:
        r = requests.get(
            f"https://api.github.com/repos/{repo}/actions/workflows/daily_trade.yml/runs?event=schedule&per_page=10",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
            },
            timeout=10,
        )
        r.raise_for_status()
        for run in r.json().get("workflow_runs", []):
            if str(run.get("id", "")) == current_run_id:
                continue
            if run.get("status") != "completed" or run.get("conclusion") != "success":
                continue
            created_at = run.get("created_at", "")
            if not created_at:
                continue
            run_ny = datetime.fromisoformat(created_at.replace("Z", "+00:00")).astimezone(ZoneInfo("America/New_York"))
            if run_ny.date() == now_ny.date() and (run_ny.hour * 60 + run_ny.minute) >= (9 * 60 + 35):
                return True
    except Exception as e:
        print(f"[WARN] Failed to check prior scheduled runs: {e}")
    return False


def get_alpaca_headers():
    key = os.getenv("ALPACA_API_KEY", "").strip()
    secret = os.getenv("ALPACA_SECRET_KEY", "").strip()
    if not key or not secret:
        return None
    return {
        "APCA-API-KEY-ID": key,
        "APCA-API-SECRET-KEY": secret,
        "Content-Type": "application/json",
    }


def _raise_alpaca_error(r: requests.Response, method: str, path: str):
    raise RuntimeError(f"Alpaca {method} {path} failed ({r.status_code}): {r.text}")


def alpaca_get(path, headers):
    r = requests.get(f"{PAPER_BASE_URL}{path}", headers=headers, timeout=15)
    if not r.ok:
        _raise_alpaca_error(r, "GET", path)
    return r.json()


def alpaca_post(path, payload, headers):
    r = requests.post(f"{PAPER_BASE_URL}{path}", json=payload, headers=headers, timeout=15)
    if not r.ok:
        _raise_alpaca_error(r, "POST", path)
    return r.json()


def alpaca_delete(path, headers):
    r = requests.delete(f"{PAPER_BASE_URL}{path}", headers=headers, timeout=15)
    if r.status_code == 404:
        return
    if not r.ok:
        _raise_alpaca_error(r, "DELETE", path)


def wait_for_order_fill(order_id: str, headers: dict, timeout_sec: int = 30) -> dict:
    terminal_statuses = ("filled", "canceled", "expired", "rejected", "replaced")
    order = {}
    attempts = max(1, timeout_sec // 2)
    for _ in range(attempts):
        time.sleep(2)
        order = alpaca_get(f"/v2/orders/{order_id}", headers)
        if order.get("status") in terminal_statuses:
            return order
    return order


def send_notification(title: str, body: str):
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
        except Exception as e:
            resp = getattr(e, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {e}"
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
        except Exception as e:
            resp = getattr(e, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {e}"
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
        except Exception as e:
            resp = getattr(e, "response", None)
            detail = f" ({resp.status_code}): {resp.text}" if resp is not None else f": {e}"
            print(f"[NOTIFY WARN] Discord failed{detail}")

    if not configured:
        print("[NOTIFY] No notification channel configured (set NTFY_TOPIC, TELEGRAM_*, or DISCORD_WEBHOOK_URL in GitHub Secrets).")


def fetch_signals(symbol: str) -> dict:
    df = yf.download(symbol, period="18mo", interval="1d", auto_adjust=True, progress=False)
    if df is None or len(df) == 0:
        raise ValueError(f"No daily data returned for {symbol}")
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    df = df.dropna(subset=["Open", "High", "Low", "Close"]).copy()
    df = df[~df.index.duplicated(keep="last")]

    # Use last fully completed daily bar (exclude today's partial candle if market is open)
    now_ny = datetime.now(ZoneInfo("America/New_York"))
    if len(df) > 0 and df.index[-1].date() == now_ny.date() and now_ny.hour < 16:
        df = df.iloc[:-1]

    if len(df) < TREND_LEN + 2:
        raise ValueError(f"Insufficient daily data for {symbol} ({len(df)} bars)")

    df["SMA200"] = df["Close"].rolling(TREND_LEN).mean()
    df["High20"] = df["High"].rolling(ENTRY_LEN).max().shift(1)
    df["Low10"] = df["Low"].rolling(EXIT_LEN).min().shift(1)

    tr = pd.concat([
        df["High"] - df["Low"],
        (df["High"] - df["Close"].shift(1)).abs(),
        (df["Low"] - df["Close"].shift(1)).abs(),
    ], axis=1).max(axis=1)
    df["ATR"] = tr.ewm(alpha=1 / ATR_LEN, adjust=False).mean()

    last = df.iloc[-1]
    close = float(last["Close"])
    sma200 = float(last["SMA200"])
    hi20 = float(last["High20"])
    lo10 = float(last["Low10"])
    atr = float(last["ATR"])

    if any(np.isnan(v) for v in (close, sma200, hi20, lo10, atr)):
        raise ValueError(f"NaN indicator values computed for {symbol}")

    return {
        "symbol": symbol,
        "date": str(df.index[-1].date()),
        "close": close,
        "sma200": sma200,
        "hi20": hi20,
        "lo10": lo10,
        "atr": atr,
        "stop_px": round(max(0.01, close - atr * SL_ATR_MULT), 2),
        "buy_signal": close > sma200 and close > hi20,
        "exit_signal": close < lo10,
        "bull_regime": close > sma200,
    }


def run_test_order(test_mode: str, headers: dict):
    if test_mode == "crypto_50_btc":
        print("Placing $50 BTC/USD paper test buy (24/7 instant fill)...")
        order = alpaca_post("/v2/orders", {
            "symbol": "BTC/USD",
            "notional": "50",
            "side": "buy",
            "type": "market",
            "time_in_force": "gtc",
        }, headers)
        print(f"TEST ORDER ACCEPTED | ID: {order['id']} | Symbol: {order['symbol']} | Status: {order['status']}")
    elif test_mode == "crypto_10k_btc_tp":
        print("Placing $10,000 BTC/USD paper market buy...")
        order = alpaca_post("/v2/orders", {
            "symbol": "BTC/USD",
            "notional": "10000",
            "side": "buy",
            "type": "market",
            "time_in_force": "gtc",
        }, headers)
        oid = order["id"]
        print(f"BUY ORDER SUBMITTED | ID: {oid} | Status: {order['status']}")

        filled = wait_for_order_fill(oid, headers, timeout_sec=12)
        if filled.get("status") != "filled":
            print(f"Order not yet filled (status={filled.get('status')}). Check Alpaca dashboard.")
            return

        fill_px = float(filled["filled_avg_price"])
        fill_qty = float(filled["filled_qty"])
        tp_px = round(fill_px * 1.005, 2)

        sell_qty = fill_qty
        try:
            pos = alpaca_get("/v2/positions/BTCUSD", headers)
            avail = float(pos.get("qty_available", pos.get("qty", fill_qty)))
            sell_qty = min(fill_qty, avail)
        except Exception:
            pass

        sell_qty_floored = math.floor(sell_qty * 1_000_000) / 1_000_000
        sell_qty_str = f"{sell_qty_floored:.6f}".rstrip("0").rstrip(".")
        tp_order = alpaca_post("/v2/orders", {
            "symbol": "BTC/USD",
            "qty": sell_qty_str,
            "side": "sell",
            "type": "limit",
            "limit_price": str(tp_px),
            "time_in_force": "gtc",
        }, headers)
        print(f"FILLED BUY  | Qty: {fill_qty:.6f} BTC @ ${fill_px:,.2f}")
        print(f"TP SELL SET | Qty: {sell_qty_str} BTC @ ${tp_px:,.2f} (+0.5% target) | ID: {tp_order['id']}")
    elif test_mode == "stock_1_aapl":
        print("Placing 1-share AAPL paper test buy (queues for 09:30 NY open)...")
        order = alpaca_post("/v2/orders", {
            "symbol": "AAPL",
            "qty": "1",
            "side": "buy",
            "type": "market",
            "time_in_force": "day",
        }, headers)
        print(f"TEST ORDER ACCEPTED | ID: {order['id']} | Symbol: {order['symbol']} | Status: {order['status']}")
    elif test_mode == "check_status":
        acct = alpaca_get("/v2/account", headers)
        print(f"Account #: {acct.get('account_number', '-')} | Status: {acct.get('status', '-')} | Multiplier: {acct.get('multiplier', '-')}x")
        print(f"Equity: {_fmt_money(acct.get('equity'))} | Cash: {_fmt_money(acct.get('cash'))}")
        print(f"Buying Power: {_fmt_money(acct.get('buying_power'))}")
        print(f"Reg T BP (2x Overnight): {_fmt_money(acct.get('regt_buying_power'))}")
        print(f"Day-Trading BP (4x Intraday): {_fmt_money(acct.get('daytrading_buying_power'))}")
        print(f"Non-Marginable BP: {_fmt_money(acct.get('non_marginable_buying_power'))}")
        positions = alpaca_get("/v2/positions", headers)
        print(f"\nOpen Positions ({len(positions)}):")
        for p in positions:
            print(f"  {p['symbol']} | Qty: {p['qty']} | Avg: {_fmt_money(p.get('avg_entry_price'))} | Cur: {_fmt_money(p.get('current_price'))} | P/L: {_fmt_money(p.get('unrealized_pl'))}")
        orders = alpaca_get("/v2/orders?status=all&limit=5", headers)
        print(f"\nRecent Orders ({len(orders)}):")
        for o in orders:
            fp = o.get("filled_avg_price") or "-"
            print(f"  {o['created_at'][:19]} | {o['symbol']} | {o['side'].upper()} {o['type']} | Status: {o['status']} | FillPx: {fp} | Limit: {o.get('limit_price') or '-'}")
    elif test_mode == "test_notify":
        now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
        send_notification("Donchian 20/10 Test Alert", f"Test notification successful at {now_tr}.")
    else:
        print(f"[WARN] Unknown TEST_ORDER mode: {test_mode}")


def main():
    now_ny = datetime.now(ZoneInfo("America/New_York"))
    is_scheduled = os.getenv("GITHUB_EVENT_NAME", "") == "schedule"
    cron_schedule = os.getenv("CRON_SCHEDULE", "").strip()
    test_mode = os.getenv("TEST_ORDER", "none").strip()

    # Prevent duplicate execution across DST primary + backup crons and absorb GitHub Actions cron delays
    if is_scheduled:
        is_edt = now_ny.utcoffset().total_seconds() == -4 * 3600
        primary_cron = "37 13 * * 1-5" if is_edt else "37 14 * * 1-5"
        backup_cron = "37 14 * * 1-5" if is_edt else "07 15 * * 1-5"
        if cron_schedule and cron_schedule not in (primary_cron, backup_cron):
            print(f"Skipping cron '{cron_schedule}' (active NY schedule is primary='{primary_cron}', backup='{backup_cron}' for {now_ny.tzname()}).")
            return
        if cron_schedule == backup_cron and already_ran_scheduled_today(now_ny):
            print("Primary scheduled run already completed today; skipping backup run.")
            return

        mins = now_ny.hour * 60 + now_ny.minute
        if not (9 * 60 + 30 <= mins <= 15 * 60 + 45):
            print(f"Outside scheduled NY market window ({now_ny.strftime('%H:%M %Z')}). Skipping.")
            return

    headers = get_alpaca_headers()
    dry_run = headers is None
    print(f"=== Donchian 20/10 Bot | {now_ny.strftime('%Y-%m-%d %H:%M %Z')} | Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER'} ===")

    if not is_scheduled and test_mode != "none":
        if dry_run:
            if test_mode == "test_notify":
                now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
                send_notification("Donchian 20/10 Test Alert", f"Test notification successful at {now_tr}.")
            else:
                print("[DRY-RUN] Cannot place test order without Alpaca API keys.")
            return
        run_test_order(test_mode, headers)
        return

    open_positions = {}
    equity = 25000.0
    cash = 25000.0
    market_open = False

    if not dry_run:
        clock = alpaca_get("/v2/clock", headers)
        market_open = bool(clock.get("is_open", False))
        if is_scheduled and not market_open:
            print("US market is closed today (holiday/weekend). Exiting cleanly.")
            return
        acct = alpaca_get("/v2/account", headers)
        equity = float(acct["equity"])
        cash = float(acct["cash"])
        print(
            f"Account Equity: ${equity:,.2f} | Cash: ${cash:,.2f} | "
            f"Buying Power: {_fmt_money(acct.get('buying_power'))} | "
            f"Reg T BP: {_fmt_money(acct.get('regt_buying_power'))} | Market Open: {market_open}"
        )

        for p in alpaca_get("/v2/positions", headers):
            open_positions[p["symbol"]] = {
                "qty": float(p["qty"]),
                "avg_entry": float(p["avg_entry_price"]),
            }

    signals = []
    for sym in SYMBOLS:
        try:
            sig = fetch_signals(sym)
            signals.append(sig)
        except Exception as e:
            print(f"[WARN] {sym}: {e}")

    print("\n--- Daily Signal Scan ---")
    scan_lines = []
    for s in signals:
        sym = s["symbol"]
        held = sym in open_positions
        if held and s["exit_signal"]:
            action = "EXIT (10D Low)"
        elif held:
            action = "HOLD"
        elif s["buy_signal"]:
            action = f"BUY (SL ~${s['stop_px']:.2f})"
        elif s["bull_regime"]:
            action = "WAIT BREAKOUT"
        else:
            action = "CASH (<200 SMA)"
        line = f"{sym:5s} | Close: ${s['close']:7.2f} | 200SMA: ${s['sma200']:7.2f} | 20H: ${s['hi20']:7.2f} | 10L: ${s['lo10']:7.2f} | -> {action}"
        print(line)
        scan_lines.append(f"{sym}: ${s['close']:.2f} -> {action}")

    if dry_run:
        print("\n[DRY-RUN] Set ALPACA_API_KEY and ALPACA_SECRET_KEY in GitHub Secrets to enable live Paper Trading orders.")
        return

    if not market_open:
        print("\n[INFO] US market is currently closed; skipping stock order execution.")
        now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
        body_parts = [
            f"Time: {now_tr}",
            f"Equity: ${equity:,.2f} | Cash: ${cash:,.2f}",
            "Trades: None (US market closed)",
            "",
            "Signals:",
            *scan_lines,
        ]
        send_notification("Donchian 20/10 Scan (Market Closed)", "\n".join(body_parts))
        return

    executed = []
    any_exited = False

    # 1) Process exits first (atomic cancel + liquidate)
    for s in signals:
        sym = s["symbol"]
        if sym in open_positions and s["exit_signal"]:
            print(f"Closing {sym} (10-day low exit)...")
            try:
                alpaca_delete(f"/v2/positions/{sym}?cancel_orders=true", headers)
                open_positions.pop(sym, None)
                executed.append(f"EXIT {sym} (10D Low)")
                any_exited = True
            except Exception as e:
                print(f"[ERROR] Failed to close {sym}: {e}")

    if any_exited:
        time.sleep(3)

    # Refresh cash & open orders after exits
    acct = alpaca_get("/v2/account", headers)
    equity = float(acct["equity"])
    cash = float(acct["cash"])
    open_orders = alpaca_get("/v2/orders?status=open", headers)
    pending_buys = {o["symbol"] for o in open_orders if o.get("side") == "buy"}

    # 2) Process new entries: deploy available budget across active buy candidates
    buy_candidates = [
        s for s in signals
        if s["symbol"] not in open_positions and s["symbol"] not in pending_buys and s["buy_signal"]
    ]
    if buy_candidates:
        avail_budget = max(0.0, (float(acct.get("regt_buying_power", cash)) if USE_REGT_MARGIN else cash) * 0.98)
        max_slot = equity * MAX_SINGLE_POS_PCT
        per_trade_alloc = min(avail_budget / len(buy_candidates), max_slot) if USE_FULL_BALANCE else min(avail_budget, equity / len(SYMBOLS))
        print(f"\nAllocating budget ${avail_budget:,.2f} across {len(buy_candidates)} signal(s) (up to ${per_trade_alloc:,.2f}/trade)...")

        for s in buy_candidates:
            sym = s["symbol"]
            alloc = min(avail_budget, per_trade_alloc)
            qty = int(alloc // s["close"])
            if qty <= 0:
                print(f"Skipping {sym}: insufficient budget (${avail_budget:,.2f}) for 1 share.")
                continue
            print(f"Buying {qty} shares of {sym} (market day)...")
            try:
                buy_order = alpaca_post("/v2/orders", {
                    "symbol": sym,
                    "qty": str(qty),
                    "side": "buy",
                    "type": "market",
                    "time_in_force": "day",
                }, headers)
                filled = wait_for_order_fill(buy_order["id"], headers, timeout_sec=30)
                if filled.get("status") == "filled":
                    fill_px = float(filled["filled_avg_price"])
                    fill_qty = str(filled["filled_qty"])
                    stop_px = round(max(0.01, fill_px - s["atr"] * SL_ATR_MULT), 2)
                    print(f"Filled {fill_qty} {sym} @ ${fill_px:,.2f}; placing GTC stop @ ${stop_px:.2f}...")
                    alpaca_post("/v2/orders", {
                        "symbol": sym,
                        "qty": fill_qty,
                        "side": "sell",
                        "type": "stop",
                        "stop_price": str(stop_px),
                        "time_in_force": "gtc",
                    }, headers)
                    avail_budget = max(0.0, avail_budget - float(fill_qty) * fill_px)
                    executed.append(f"BUY {fill_qty} {sym} @ ${fill_px:.2f} (SL ${stop_px:.2f})")
                else:
                    status = filled.get("status", "unknown")
                    print(f"[WARN] {sym} buy not filled within 30s (status={status}); skipping stop order.")
                    executed.append(f"PENDING BUY {qty} {sym} (status={status})")
            except Exception as e:
                print(f"[ERROR] Failed entry/stop for {sym}: {e}")

    # Refresh account balances once more for exact post-trade notification
    acct = alpaca_get("/v2/account", headers)
    equity = float(acct["equity"])
    cash = float(acct["cash"])

    # 3) Send daily phone/chat notification
    now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
    title = f"Donchian 20/10 Report ({len(executed)} trades)"
    body_parts = [
        f"Time: {now_tr}",
        f"Equity: ${equity:,.2f} | Cash: ${cash:,.2f}",
        "Trades: " + (", ".join(executed) if executed else "None today"),
        "",
        "Signals:",
        *scan_lines,
    ]
    send_notification(title, "\n".join(body_parts))


if __name__ == "__main__":
    main()
