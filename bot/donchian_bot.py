"""
Automated 5-Asset Donchian 20/10 + 200 SMA Paper Trading Bot (Alpaca Paper API).

Rules (Daily, Long-Only):
- Universe: SPY, QQQ, AAPL, MSFT, NVDA (20% portfolio slot each, zero leverage)
- Entry: Previous daily Close > 200 SMA AND Previous daily Close > Prior 20-day High
- Exit:  Previous daily Close < Prior 10-day Low, OR protective 2.5x ATR Stop Loss
- Runs in DRY-RUN mode automatically if ALPACA_API_KEY / ALPACA_SECRET_KEY are unset.
"""

import os
import sys
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import requests
import yfinance as yf

SYMBOLS = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA"]
ENTRY_LEN = 20
EXIT_LEN = 10
TREND_LEN = 200
ATR_LEN = 14
SL_ATR_MULT = 2.5
PAPER_BASE_URL = "https://paper-api.alpaca.markets"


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


def alpaca_get(path, headers):
    r = requests.get(f"{PAPER_BASE_URL}{path}", headers=headers, timeout=15)
    r.raise_for_status()
    return r.json()


def alpaca_post(path, payload, headers):
    r = requests.post(f"{PAPER_BASE_URL}{path}", json=payload, headers=headers, timeout=15)
    r.raise_for_status()
    return r.json()


def alpaca_delete(path, headers):
    r = requests.delete(f"{PAPER_BASE_URL}{path}", headers=headers, timeout=15)
    if r.status_code not in (200, 204, 404):
        r.raise_for_status()


def send_notification(title: str, body: str):
    """Send daily trade/status notification to ntfy, Telegram, and/or Discord if configured."""
    ntfy_topic = os.getenv("NTFY_TOPIC", "").strip()
    if ntfy_topic:
        try:
            requests.post(
                f"https://ntfy.sh/{ntfy_topic}",
                data=body.encode("utf-8"),
                headers={"Title": title},
                timeout=10,
            )
            print(f"[NOTIFY] Sent to ntfy topic: {ntfy_topic}")
        except Exception as e:
            print(f"[NOTIFY WARN] ntfy failed: {e}")

    tg_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    tg_chat = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    if tg_token and tg_chat:
        try:
            requests.post(
                f"https://api.telegram.org/bot{tg_token}/sendMessage",
                json={"chat_id": tg_chat, "text": f"{title}\n\n{body}"},
                timeout=10,
            )
            print("[NOTIFY] Sent to Telegram")
        except Exception as e:
            print(f"[NOTIFY WARN] Telegram failed: {e}")

    discord_url = os.getenv("DISCORD_WEBHOOK_URL", "").strip()
    if discord_url:
        try:
            requests.post(
                discord_url,
                json={"content": f"**{title}**\n```\n{body}\n```"},
                timeout=10,
            )
            print("[NOTIFY] Sent to Discord")
        except Exception as e:
            print(f"[NOTIFY WARN] Discord failed: {e}")


def fetch_signals(symbol: str) -> dict:
    df = yf.download(symbol, period="18mo", interval="1d", auto_adjust=True, progress=False)
    if df is None or len(df) < TREND_LEN + 5:
        raise ValueError(f"Insufficient daily data for {symbol}")
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    df = df.dropna(subset=["Open", "High", "Low", "Close"]).copy()

    # Use last fully completed daily bar (exclude today's partial candle if market is open)
    now_ny = datetime.now(ZoneInfo("America/New_York"))
    if df.index[-1].date() == now_ny.date() and now_ny.hour < 16:
        df = df.iloc[:-1]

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

    return {
        "symbol": symbol,
        "date": str(df.index[-1].date()),
        "close": close,
        "sma200": sma200,
        "hi20": hi20,
        "lo10": lo10,
        "atr": atr,
        "stop_px": round(close - atr * SL_ATR_MULT, 2),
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

        filled = order
        for _ in range(6):
            time.sleep(2)
            filled = alpaca_get(f"/v2/orders/{oid}", headers)
            if filled.get("status") == "filled":
                break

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

        sell_qty_str = f"{sell_qty:.6f}".rstrip("0").rstrip(".")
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
        print(f"Account #: {acct.get('account_number')} | Status: {acct.get('status')}")
        print(f"Equity: ${float(acct['equity']):,.2f} | Cash: ${float(acct['cash']):,.2f}")
        positions = alpaca_get("/v2/positions", headers)
        print(f"\nOpen Positions ({len(positions)}):")
        for p in positions:
            print(f"  {p['symbol']} | Qty: {p['qty']} | Avg: ${float(p['avg_entry_price']):,.2f} | Cur: ${float(p['current_price']):,.2f} | P/L: ${float(p['unrealized_pl']):+,.2f}")
        orders = alpaca_get("/v2/orders?status=all&limit=5", headers)
        print(f"\nRecent Orders ({len(orders)}):")
        for o in orders:
            fp = o.get("filled_avg_price") or "-"
            print(f"  {o['created_at'][:19]} | {o['symbol']} | {o['side'].upper()} {o['type']} | Status: {o['status']} | FillPx: {fp} | Limit: {o.get('limit_price') or '-'}")


def main():
    now_ny = datetime.now(ZoneInfo("America/New_York"))
    is_scheduled = os.getenv("GITHUB_EVENT_NAME", "") == "schedule"
    test_mode = os.getenv("TEST_ORDER", "none").strip()

    # Prevent duplicate execution during DST dual-cron window (run only 09:30-10:15 NY on schedule)
    if is_scheduled:
        mins = now_ny.hour * 60 + now_ny.minute
        if not (9 * 60 + 25 <= mins <= 10 * 60 + 20):
            print(f"Outside scheduled NY Open window ({now_ny.strftime('%H:%M %Z')}). Skipping.")
            return

    headers = get_alpaca_headers()
    dry_run = headers is None
    print(f"=== Donchian 20/10 Bot | {now_ny.strftime('%Y-%m-%d %H:%M %Z')} | Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER'} ===")

    if not is_scheduled and test_mode != "none":
        if dry_run:
            print("[DRY-RUN] Cannot place test order without Alpaca API keys.")
            return
        run_test_order(test_mode, headers)
        return

    open_positions = {}
    equity = 25000.0
    cash = 25000.0

    if not dry_run:
        clock = alpaca_get("/v2/clock", headers)
        if is_scheduled and not clock.get("is_open", False):
            print("US market is closed today (holiday/weekend). Exiting cleanly.")
            return
        acct = alpaca_get("/v2/account", headers)
        equity = float(acct["equity"])
        cash = float(acct["cash"])
        print(f"Account Equity: ${equity:,.2f} | Cash: ${cash:,.2f}")

        for p in alpaca_get("/v2/positions", headers):
            open_positions[p["symbol"]] = {
                "qty": float(p["qty"]),
                "avg_entry": float(p["avg_entry_price"]),
            }

    slot_budget = equity / len(SYMBOLS)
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

    executed = []

    # 1) Process exits first
    for s in signals:
        sym = s["symbol"]
        if sym in open_positions and s["exit_signal"]:
            print(f"Closing {sym} (10-day low exit)...")
            orders = alpaca_get(f"/v2/orders?status=open&symbols={sym}", headers)
            for o in orders:
                alpaca_delete(f"/v2/orders/{o['id']}", headers)
            alpaca_delete(f"/v2/positions/{sym}", headers)
            open_positions.pop(sym, None)
            executed.append(f"EXIT {sym} (10D Low)")

    # Refresh cash after exits
    acct = alpaca_get("/v2/account", headers)
    cash = float(acct["cash"])

    # 2) Process new entries with protective 2.5x ATR Stop Loss
    for s in signals:
        sym = s["symbol"]
        if sym not in open_positions and s["buy_signal"]:
            alloc = min(cash * 0.98, slot_budget)
            qty = int(alloc // s["close"])
            if qty <= 0:
                print(f"Skipping {sym}: insufficient cash (${cash:,.2f}) for 1 share.")
                continue
            print(f"Buying {qty} shares of {sym} with protective stop @ ${s['stop_px']:.2f}...")
            alpaca_post("/v2/orders", {
                "symbol": sym,
                "qty": str(qty),
                "side": "buy",
                "type": "market",
                "time_in_force": "day",
            }, headers)
            alpaca_post("/v2/orders", {
                "symbol": sym,
                "qty": str(qty),
                "side": "sell",
                "type": "stop",
                "stop_price": str(s["stop_px"]),
                "time_in_force": "gtc",
            }, headers)
            cash -= qty * s["close"]
            executed.append(f"BUY {qty} {sym} @ ~${s['close']:.2f} (SL ${s['stop_px']:.2f})")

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
