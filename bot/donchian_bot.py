"""
Automated 17-Asset Donchian 20/10 + 200 SMA Paper Trading Bot (Alpaca Paper API).

Rules (Daily, Long-Only):
- Universe: 17 US stocks/ETFs (SPY, QQQ, IWM, AAPL, MSFT, NVDA, AMZN, META, GOOGL,
  GLD, SLV, XLE, USO, TLT, XLU, XLP, XLV)
- Capital Sleeve: 60% of account equity by default (env: DONCHIAN_ALLOC_PCT=0.60),
  with up to 25% of sleeve per single position.
- Isolation: All orders tagged with `donchian_` client_order_id; exits liquidate ONLY
  Donchian-owned shares and cancel ONLY `donchian_` open orders.
- Entry: Previous daily Close > 200 SMA AND Previous daily Close > Prior 20-day High
- Exit:  Previous daily Close < Prior 10-day Low, OR protective 2.5x ATR Stop Loss
- Publishes public signal JSON to `docs/data/bots/donchian.json` + `docs/data/manifest.json`
  (never includes private account balances, keys, or fills).
- Runs in DRY-RUN mode automatically if ALPACA_API_KEY / ALPACA_SECRET_KEY are unset.
"""

from __future__ import annotations

import math
import os
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import yfinance as yf

# Support both `python bot/donchian_bot.py` and `import bot.donchian_bot`
_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from bot.common import (
    DOCS_DATA_DIR,
    SCHEMA_VERSION,
    AlpacaClient,
    check_entry_guardrails,
    compute_bot_budget,
    compute_bot_owned_shares,
    compute_bot_positions_value,
    compute_bot_short_shares,
    drop_partial_intraday_bar,
    fmt_money,
    get_env_float,
    get_sleeve_alloc_pct,
    make_client_order_id,
    normalize_symbol_key,
    send_notification,
    should_skip_scheduled_run,
    submit_bot_exit,
    update_manifest,
    utc_now_iso,
    write_bot_snapshot,
)

BOT_ID = "donchian"
BOT_NAME = "Donchian 20/10 Trend"
BOT_TYPE = "trend"
BOT_PREFIX = "donchian_"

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
DEFAULT_ALLOC_PCT = 0.60
USE_FULL_BALANCE = True
MAX_SINGLE_POS_PCT = 0.25  # Max 25% of Donchian sleeve per position
USE_REGT_MARGIN = os.getenv("USE_REGT_MARGIN", "false").strip().lower() == "true"


def compute_signals_from_df(
    symbol: str,
    df: pd.DataFrame,
    now_ny: datetime | None = None,
) -> dict[str, Any]:
    """Compute Donchian 20/10 + 200 SMA + 14-day Wilder ATR signals from an OHLCV DataFrame."""
    if df is None or len(df) == 0:
        raise ValueError(f"No daily data returned for {symbol}")

    work = df.copy()
    if isinstance(work.columns, pd.MultiIndex):
        work.columns = work.columns.get_level_values(0)
    work = work.dropna(subset=["Open", "High", "Low", "Close"]).copy()
    work = work[~work.index.duplicated(keep="last")]
    work = drop_partial_intraday_bar(work, now_ny=now_ny)

    if len(work) < TREND_LEN + 2:
        raise ValueError(f"Insufficient daily data for {symbol} ({len(work)} bars)")

    work["SMA200"] = work["Close"].rolling(TREND_LEN).mean()
    work["High20"] = work["High"].rolling(ENTRY_LEN).max().shift(1)
    work["Low10"] = work["Low"].rolling(EXIT_LEN).min().shift(1)
    work["Low20"] = work["Low"].rolling(ENTRY_LEN).min().shift(1)
    work["High10"] = work["High"].rolling(EXIT_LEN).max().shift(1)

    tr = pd.concat(
        [
            work["High"] - work["Low"],
            (work["High"] - work["Close"].shift(1)).abs(),
            (work["Low"] - work["Close"].shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)
    work["ATR"] = tr.ewm(alpha=1 / ATR_LEN, adjust=False).mean()

    last = work.iloc[-1]
    close = float(last["Close"])
    sma200 = float(last["SMA200"])
    hi20 = float(last["High20"])
    lo10 = float(last["Low10"])
    lo20 = float(last["Low20"])
    hi10 = float(last["High10"])
    atr = float(last["ATR"])

    if any(np.isnan(v) for v in (close, sma200, hi20, lo10, lo20, hi10, atr)):
        raise ValueError(f"NaN indicator values computed for {symbol}")

    bull_regime = close > sma200
    from bot import quant_engine

    adx14 = float(quant_engine.compute_adx(work["High"], work["Low"], work["Close"], period=ATR_LEN).iloc[-1])
    vol_series = work["Volume"] if "Volume" in work.columns else None
    rvol20 = (
        float(quant_engine.compute_rvol(vol_series, period=20).iloc[-1])
        if vol_series is not None
        else 1.0
    )
    breakout_z = quant_engine.compute_breakout_z(close, hi20, atr)
    hurst = quant_engine.compute_hurst_exponent(work["Close"].tail(90))
    if vol_series is not None:
        adv_dollars = float((work["Close"] * vol_series).tail(20).mean())
    else:
        adv_dollars = 0.0
    ann_vol = float(work["Close"].pct_change().dropna().tail(20).std() * np.sqrt(252.0) * 100.0) if len(work) > 25 else 0.0

    # Event shock / "black swan / scandal" unpredictability risk
    shock = quant_engine.compute_event_shock(work["Close"], vol_series, symbol=symbol)
    atr_pct = (atr / close * 100.0) if close > 0 else 2.0
    ref_dist_pct = ((close - hi20) / hi20 * 100.0) if hi20 > 0 else 0.0
    trend_dist_pct = ((close - sma200) / sma200 * 100.0) if sma200 > 0 else 0.0
    ens = quant_engine.compute_factor_ensemble(
        ref_distance_pct=ref_dist_pct,
        trend_distance_pct=trend_dist_pct,
        atr_pct=atr_pct,
        event_shock=shock["event_shock"],
        unpredictability_score=shock["unpredictability_score"],
        mode="trend",
    )
    short_turnover = quant_engine.compute_turnover_score(
        p_up=ens["p_down"],
        tp_pct=(atr * 3.0) / close if close > 0 else 0.03,
        sl_pct=(atr * SL_ATR_MULT) / close if close > 0 else 0.025,
        fee_pct=0.0005,
        hold_hours=120.0,
        unpredictability_score=shock["unpredictability_score"],
    )

    min_adx = max(0.0, get_env_float("MIN_ADX_TREND", 0.0))
    min_rvol = max(0.0, get_env_float("MIN_RVOL_BREAKOUT", 0.0))
    quality_ok = (min_adx <= 0.0 or adx14 >= min_adx) and (min_rvol <= 0.0 or rvol20 >= min_rvol)

    buy_signal = bull_regime and close > hi20 and quality_ok
    exit_signal = close < lo10

    allow_shorts = os.getenv("ALLOW_SHORTS", "false").strip().lower() == "true"
    short_min_prob = get_env_float("SHORT_MIN_PROB", 0.55)
    short_min_edge_bps = get_env_float("SHORT_MIN_EDGE_BPS", 0.0)
    is_crypto = "/" in symbol
    short_signal = bool(
        allow_shorts
        and (not is_crypto)
        and (not bull_regime)
        and close < lo20
        and quality_ok
        and short_turnover["positive_edge"]
        and ens["p_down"] >= short_min_prob
        and short_turnover["score_bps_per_hr"] >= short_min_edge_bps
    )
    cover_signal = bool(close > hi10 or bull_regime)
    dist_to_hi20_pct = round(((close - hi20) / hi20) * 100.0, 2) if hi20 > 0 else 0.0

    if buy_signal:
        public_action = "BUY"
    elif short_signal:
        public_action = "SHORT"
    elif exit_signal:
        public_action = "EXIT"
    elif bull_regime:
        public_action = "WAIT BREAKOUT"
    else:
        public_action = "CASH (<200 SMA)"

    return {
        "symbol": symbol,
        "date": str(work.index[-1].date()),
        "close": round(close, 2),
        "sma200": round(sma200, 2),
        "hi20": round(hi20, 2),
        "lo10": round(lo10, 2),
        "lo20": round(lo20, 2),
        "hi10": round(hi10, 2),
        "atr": round(atr, 2),
        "stop_px": round(max(0.01, close - atr * SL_ATR_MULT), 2),
        "short_stop_px": round(close + atr * SL_ATR_MULT, 2),
        "breakout_z": round(breakout_z, 3),
        "adx14": round(adx14, 1),
        "rvol20": round(rvol20, 2),
        "hurst": round(hurst, 3),
        "ann_vol": round(ann_vol, 2) if np.isfinite(ann_vol) else 0.0,
        "adv_dollars": round(adv_dollars, 0) if np.isfinite(adv_dollars) else 0.0,
        "bull_regime": bull_regime,
        "buy_signal": buy_signal,
        "exit_signal": exit_signal,
        "short_signal": short_signal,
        "cover_signal": cover_signal,
        "p_down": ens["p_down"],
        "short_score_bps_per_hr": short_turnover["score_bps_per_hr"],
        "event_shock": shock["event_shock"],
        "unpredictability_score": shock["unpredictability_score"],
        "shock_size_scale": shock["shock_size_scale"],
        "action": public_action,
        "dist_to_hi20_pct": dist_to_hi20_pct,
    }


def fetch_signals(symbol: str, now_ny: datetime | None = None) -> dict[str, Any]:
    """Download 18mo daily OHLCV via yfinance and compute Donchian 20/10 signals."""
    df = yf.download(symbol, period="18mo", interval="1d", auto_adjust=True, progress=False)
    return compute_signals_from_df(symbol, df, now_ny=now_ny)


def build_public_snapshot(
    signals: list[dict[str, Any]],
    alloc_pct: float,
    last_run_mode: str,
    updated_at: str | None = None,
) -> dict[str, Any]:
    """Construct the public-safe JSON payload matching PROJECT.md § Interface Contracts."""
    ts = updated_at or utc_now_iso()
    public_signals = [
        {
            "symbol": s["symbol"],
            "date": s["date"],
            "close": round(float(s["close"]), 2),
            "sma200": round(float(s["sma200"]), 2),
            "hi20": round(float(s["hi20"]), 2),
            "lo10": round(float(s["lo10"]), 2),
            "lo20": round(float(s.get("lo20", s["lo10"])), 2),
            "hi10": round(float(s.get("hi10", s["hi20"])), 2),
            "atr": round(float(s["atr"]), 2),
            "stop_px": round(float(s["stop_px"]), 2),
            "short_stop_px": round(float(s.get("short_stop_px", float(s["close"]) + float(s["atr"]) * SL_ATR_MULT)), 2),
            "breakout_z": round(float(s.get("breakout_z", 0.0)), 3),
            "adx14": round(float(s.get("adx14", 0.0)), 1),
            "rvol20": round(float(s.get("rvol20", 1.0)), 2),
            "hurst": round(float(s.get("hurst", 0.5)), 3),
            "bull_regime": bool(s["bull_regime"]),
            "buy_signal": bool(s["buy_signal"]),
            "exit_signal": bool(s["exit_signal"]),
            "short_signal": bool(s.get("short_signal", False)),
            "cover_signal": bool(s.get("cover_signal", False)),
            "p_down": round(float(s.get("p_down", 0.5)), 4),
            "short_score_bps_per_hr": round(float(s.get("short_score_bps_per_hr", 0.0)), 2),
            "event_shock": round(float(s.get("event_shock", 0.0)), 4),
            "unpredictability_score": round(float(s.get("unpredictability_score", 0.0)), 4),
            "shock_size_scale": round(float(s.get("shock_size_scale", 1.0)), 4),
            "action": str(s["action"]),
            "dist_to_hi20_pct": round(float(s["dist_to_hi20_pct"]), 2),
        }
        for s in signals
    ]
    return {
        "schema_version": SCHEMA_VERSION,
        "bot_id": BOT_ID,
        "name": BOT_NAME,
        "type": BOT_TYPE,
        "allocation_pct": round(alloc_pct * 100),
        "updated_at": ts,
        "last_run_mode": last_run_mode,
        "summary": {
            "total_tickers": len(public_signals),
            "bull_regime_count": sum(1 for s in public_signals if s["bull_regime"]),
            "buy_signals": sum(1 for s in public_signals if s["buy_signal"]),
            "short_signals": sum(1 for s in public_signals if s["short_signal"]),
            "exit_signals": sum(1 for s in public_signals if s["exit_signal"]),
        },
        "signals": public_signals,
    }


def publish_snapshot(
    signals: list[dict[str, Any]],
    alloc_pct: float,
    last_run_mode: str,
    status: str = "ok",
    data_dir: Path | None = None,
    updated_at: str | None = None,
) -> Path:
    """Write `docs/data/bots/donchian.json` and update `docs/data/manifest.json`."""
    ts = updated_at or utc_now_iso()
    payload = build_public_snapshot(signals, alloc_pct, last_run_mode, updated_at=ts)
    snap_path = write_bot_snapshot(BOT_ID, payload, data_dir=data_dir)
    update_manifest(
        {
            "id": BOT_ID,
            "name": BOT_NAME,
            "type": BOT_TYPE,
            "allocation_pct": round(alloc_pct * 100),
            "prefix": BOT_PREFIX,
            "data_file": f"data/bots/{BOT_ID}.json",
            "status": status,
            "last_run_at": ts,
        },
        data_dir=data_dir,
        updated_at=ts,
    )
    return snap_path


def run_test_order(test_mode: str, client: AlpacaClient) -> None:
    """Execute manual workflow_dispatch test modes."""
    if test_mode == "crypto_50_btc":
        print("Placing $50 BTC/USD paper test buy (24/7 instant fill)...")
        order = client.submit_order({
            "symbol": "BTC/USD",
            "notional": "50",
            "side": "buy",
            "type": "market",
            "time_in_force": "gtc",
            "client_order_id": make_client_order_id(BOT_PREFIX, "test", "BTCUSD"),
        })
        print(f"TEST ORDER ACCEPTED | ID: {order['id']} | Symbol: {order['symbol']} | Status: {order['status']}")
    elif test_mode == "crypto_10k_btc_tp":
        print("Placing $10,000 BTC/USD paper market buy...")
        order = client.submit_order({
            "symbol": "BTC/USD",
            "notional": "10000",
            "side": "buy",
            "type": "market",
            "time_in_force": "gtc",
            "client_order_id": make_client_order_id(BOT_PREFIX, "test", "BTCUSD"),
        })
        oid = order["id"]
        print(f"BUY ORDER SUBMITTED | ID: {oid} | Status: {order['status']}")

        filled = client.wait_for_order_fill(oid, timeout_sec=12)
        if filled.get("status") != "filled":
            print(f"Order not yet filled (status={filled.get('status')}). Check Alpaca dashboard.")
            return

        fill_px = float(filled["filled_avg_price"])
        fill_qty = float(filled["filled_qty"])
        tp_px = round(fill_px * 1.005, 2)

        sell_qty = fill_qty
        try:
            pos = client.get_position("BTCUSD")
            avail = float(pos.get("qty_available", pos.get("qty", fill_qty)))
            sell_qty = min(fill_qty, avail)
        except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] Could not query BTCUSD position qty_available: {exc}")

        sell_qty_floored = math.floor(sell_qty * 1_000_000) / 1_000_000
        sell_qty_str = f"{sell_qty_floored:.6f}".rstrip("0").rstrip(".")
        tp_order = client.submit_order({
            "symbol": "BTC/USD",
            "qty": sell_qty_str,
            "side": "sell",
            "type": "limit",
            "limit_price": str(tp_px),
            "time_in_force": "gtc",
            "client_order_id": make_client_order_id(BOT_PREFIX, "tp", "BTCUSD"),
        })
        print(f"FILLED BUY  | Qty: {fill_qty:.6f} BTC @ ${fill_px:,.2f}")
        print(f"TP SELL SET | Qty: {sell_qty_str} BTC @ ${tp_px:,.2f} (+0.5% target) | ID: {tp_order['id']}")
    elif test_mode == "stock_1_aapl":
        print("Placing 1-share AAPL paper test buy (queues for 09:30 NY open)...")
        order = client.submit_order({
            "symbol": "AAPL",
            "qty": "1",
            "side": "buy",
            "type": "market",
            "time_in_force": "day",
            "client_order_id": make_client_order_id(BOT_PREFIX, "test", "AAPL"),
        })
        print(f"TEST ORDER ACCEPTED | ID: {order['id']} | Symbol: {order['symbol']} | Status: {order['status']}")
    elif test_mode == "check_status":
        acct = client.get_account()
        print(f"Account #: {acct.get('account_number', '-')} | Status: {acct.get('status', '-')} | Multiplier: {acct.get('multiplier', '-')}x")
        print(f"Equity: {fmt_money(acct.get('equity'))} | Cash: {fmt_money(acct.get('cash'))}")
        print(f"Buying Power: {fmt_money(acct.get('buying_power'))}")
        print(f"Reg T BP (2x Overnight): {fmt_money(acct.get('regt_buying_power'))}")
        print(f"Day-Trading BP (4x Intraday): {fmt_money(acct.get('daytrading_buying_power'))}")
        print(f"Non-Marginable BP: {fmt_money(acct.get('non_marginable_buying_power'))}")
        positions = client.get_positions()
        print(f"\nOpen Positions ({len(positions)}):")
        for p in positions:
            print(
                f"  {p['symbol']} | Qty: {p['qty']} | Avg: {fmt_money(p.get('avg_entry_price'))} | "
                f"Cur: {fmt_money(p.get('current_price'))} | P/L: {fmt_money(p.get('unrealized_pl'))}"
            )
        orders = client.get_orders(status="all", limit=5)
        print(f"\nRecent Orders ({len(orders)}):")
        for o in orders:
            fp = o.get("filled_avg_price") or "-"
            cid = o.get("client_order_id") or "-"
            print(
                f"  {o['created_at'][:19]} | {o['symbol']} | {o['side'].upper()} {o['type']} | "
                f"Status: {o['status']} | FillPx: {fp} | Limit: {o.get('limit_price') or '-'} | CID: {cid}"
            )
    elif test_mode == "test_notify":
        now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
        send_notification("Donchian 20/10 Test Alert", f"Test notification successful at {now_tr}.")
    else:
        print(f"[WARN] Unknown TEST_ORDER mode: {test_mode}")


def run_bot(
    client: AlpacaClient | None = None,
    data_dir: Path | None = None,
    now_ny: datetime | None = None,
    signal_fetcher=fetch_signals,
) -> dict[str, Any]:
    """Run one complete Donchian 20/10 scan, optional isolated execution, and public JSON publish."""
    dt_ny = now_ny or datetime.now(ZoneInfo("America/New_York"))
    is_scheduled = os.getenv("GITHUB_EVENT_NAME", "") == "schedule"
    cron_schedule = os.getenv("CRON_SCHEDULE", "").strip()
    test_mode = os.getenv("TEST_ORDER", "none").strip()
    alloc_pct = get_sleeve_alloc_pct("DONCHIAN_ALLOC_PCT", DEFAULT_ALLOC_PCT)

    if is_scheduled:
        skip, reason = should_skip_scheduled_run(dt_ny, cron_schedule)
        if skip:
            print(reason)
            return {"skipped": True, "reason": reason}

    alpaca = client or AlpacaClient()
    dry_run = alpaca.is_dry_run
    mode_label = "dry_run" if dry_run else "paper"
    print(
        f"=== Donchian 20/10 Bot | {dt_ny.strftime('%Y-%m-%d %H:%M %Z')} | "
        f"Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER'} | Sleeve: {round(alloc_pct * 100)}% ==="
    )

    if not is_scheduled and test_mode != "none":
        if dry_run:
            if test_mode == "test_notify":
                now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
                send_notification("Donchian 20/10 Test Alert", f"Test notification successful at {now_tr}.")
            else:
                print("[DRY-RUN] Cannot place test order without Alpaca API keys.")
            return {"test_mode": test_mode, "dry_run": True}
        run_test_order(test_mode, alpaca)
        return {"test_mode": test_mode, "dry_run": False}

    bot_owned: dict[str, float] = {}
    bot_short_owned: dict[str, float] = {}
    all_positions: list[dict[str, Any]] = []
    acct: dict[str, Any] = {"equity": 100000.0, "cash": 100000.0}
    market_open = False

    if not dry_run:
        clock = alpaca.get_clock()
        market_open = bool(clock.get("is_open", False))
        if is_scheduled and not market_open:
            print("US market is closed today (holiday/weekend). Exiting cleanly.")
            return {"skipped": True, "reason": "market_closed"}
        acct = alpaca.get_account()
        equity = float(acct["equity"])
        cash = float(acct["cash"])
        print(
            f"Account Equity: ${equity:,.2f} | Cash: ${cash:,.2f} | "
            f"Buying Power: {fmt_money(acct.get('buying_power'))} | "
            f"Reg T BP: {fmt_money(acct.get('regt_buying_power'))} | Market Open: {market_open}"
        )

        all_positions = alpaca.get_positions()
        all_orders = alpaca.get_orders(status="all", limit=500)
        bot_owned = compute_bot_owned_shares(all_orders, all_positions, BOT_PREFIX)
        bot_short_owned = compute_bot_short_shares(all_orders, all_positions, BOT_PREFIX)

    signals: list[dict[str, Any]] = []
    for sym in SYMBOLS:
        try:
            sig = signal_fetcher(sym)
            signals.append(sig)
        except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] {sym}: {exc}")

    print("\n--- Daily Signal Scan (Donchian 20/10) ---")
    scan_lines: list[str] = []
    for s in signals:
        sym = s["symbol"]
        held_qty = bot_owned.get(sym, 0.0)
        short_qty = bot_short_owned.get(sym, 0.0)
        held = held_qty > 0
        held_short = short_qty > 0
        if held and s["exit_signal"]:
            display_action = f"EXIT {held_qty:g}sh (10D Low)"
        elif held:
            display_action = f"HOLD ({held_qty:g}sh)"
        elif held_short and s.get("cover_signal"):
            display_action = f"COVER {short_qty:g}sh"
        elif held_short:
            display_action = f"SHORT HOLD ({short_qty:g}sh)"
        elif s["buy_signal"]:
            display_action = f"BUY (SL ~${s['stop_px']:.2f})"
        elif s.get("short_signal"):
            display_action = f"SHORT (SL ~${s.get('short_stop_px', s['close']):.2f})"
        elif s["bull_regime"]:
            display_action = "WAIT BREAKOUT"
        else:
            display_action = "CASH (<200 SMA)"
        line = (
            f"{sym:5s} | Close: ${s['close']:7.2f} | 200SMA: ${s['sma200']:7.2f} | "
            f"20H: ${s['hi20']:7.2f} | 10L: ${s['lo10']:7.2f} | -> {display_action}"
        )
        print(line)
        scan_lines.append(f"{sym}: ${s['close']:.2f} -> {display_action}")

    # Publish public-only strategy signals snapshot (protect prior valid snapshot on total outage)
    base_dir = Path(data_dir) if data_dir is not None else DOCS_DATA_DIR
    existing_snap = base_dir / "bots" / f"{BOT_ID}.json"
    if not signals and existing_snap.exists():
        ts = utc_now_iso()
        update_manifest(
            {
                "id": BOT_ID,
                "name": BOT_NAME,
                "type": BOT_TYPE,
                "allocation_pct": round(alloc_pct * 100),
                "prefix": BOT_PREFIX,
                "data_file": f"data/bots/{BOT_ID}.json",
                "status": "error",
                "last_run_at": ts,
            },
            data_dir=data_dir,
            updated_at=ts,
        )
        print(
            f"\n[WARN] Zero signals fetched; preserved existing snapshot at {existing_snap} "
            "and marked manifest status='error'."
        )
    else:
        snap_path = publish_snapshot(
            signals=signals,
            alloc_pct=alloc_pct,
            last_run_mode=mode_label,
            status="ok" if signals else "error",
            data_dir=data_dir,
        )
        from bot import quant_engine

        quant_engine.publish_bot_quant_telemetry(
            bot_id=BOT_ID,
            signals=signals,
            mode="trend",
            hold_hours=120.0,
            data_dir=data_dir,
        )
        print(f"\n[SNAPSHOT] Published public signals to {snap_path}")

    if dry_run:
        print("\n[DRY-RUN] Set ALPACA_API_KEY and ALPACA_SECRET_KEY in GitHub Secrets to enable live Paper Trading orders.")
        return {"mode": mode_label, "signals": signals, "executed": []}

    if not market_open:
        print("\n[INFO] US market is currently closed; skipping stock order execution.")
        now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
        body_parts = [
            f"Time: {now_tr}",
            f"Equity: ${float(acct['equity']):,.2f} | Cash: ${float(acct['cash']):,.2f}",
            "Trades: None (US market closed)",
            "",
            "Signals:",
            *scan_lines,
        ]
        send_notification("Donchian 20/10 Scan (Market Closed)", "\n".join(body_parts))
        return {"mode": mode_label, "signals": signals, "executed": [], "market_open": False}

    executed: list[str] = []
    exited_symbols: set[str] = set()
    open_orders = alpaca.get_orders(status="open", limit=500)

    # 1) Process exits & covers first — ONLY Donchian-owned shares & ONLY donchian_ open stops!
    for s in signals:
        sym = s["symbol"]
        owned_qty = bot_owned.get(sym, 0.0)
        if owned_qty > 0 and s["exit_signal"]:
            print(f"Closing Donchian-owned {owned_qty:g} shares of {sym} (10-day low exit)...")
            try:
                submit_bot_exit(alpaca, sym, owned_qty, BOT_PREFIX, open_orders=open_orders)
                bot_owned.pop(sym, None)
                exited_symbols.add(sym)
                executed.append(f"EXIT {owned_qty:g} {sym} (10D Low)")
            except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                print(f"[ERROR] Failed to close Donchian shares for {sym}: {exc}")

        short_qty = bot_short_owned.get(sym, 0.0)
        if short_qty > 0 and s.get("cover_signal"):
            print(f"Covering Donchian-owned short {short_qty:g} shares of {sym}...")
            try:
                submit_bot_exit(alpaca, sym, short_qty, BOT_PREFIX, open_orders=open_orders, side="buy")
                bot_short_owned.pop(sym, None)
                exited_symbols.add(sym)
                executed.append(f"COVER {short_qty:g} {sym}")
            except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                print(f"[ERROR] Failed to cover Donchian short for {sym}: {exc}")

    if exited_symbols:
        time.sleep(3)

    # Refresh account, positions, and open orders after exits
    acct = alpaca.get_account()
    all_positions = alpaca.get_positions()
    open_orders = alpaca.get_orders(status="open", limit=500)
    pending_bot_buys = {
        o["symbol"]
        for o in open_orders
        if o.get("side") == "buy"
        and str(o.get("client_order_id") or "").strip().lower().startswith(BOT_PREFIX)
    }
    pending_bot_shorts = {
        o["symbol"]
        for o in open_orders
        if o.get("side") == "sell"
        and "_short_" in str(o.get("client_order_id") or "").strip().lower()
        and str(o.get("client_order_id") or "").strip().lower().startswith(BOT_PREFIX)
    }

    # 2) Process new entries using Donchian capital sleeve + Guardrails + ATR sizing
    from bot import quant_engine

    bot_pos_val = compute_bot_positions_value(bot_owned, all_positions) + compute_bot_positions_value(
        bot_short_owned, all_positions
    )
    eq_val = float(acct.get("equity") or 0.0)
    sleeve_exp_pct = (bot_pos_val / eq_val * 100.0) if eq_val > 0 else 0.0
    guard = check_entry_guardrails(
        acct,
        all_positions,
        BOT_ID,
        open_orders=open_orders,
        sleeve_exposure_pct=sleeve_exp_pct,
    )
    sl_mult = max(0.5, get_env_float("ATR_STOP_MULT", SL_ATR_MULT))
    if os.getenv("ENABLE_TRAILING_STOPS", "false").strip().lower() == "true":
        for s in signals:
            sym = s["symbol"]
            owned_qty = bot_owned.get(sym, 0.0)
            if owned_qty <= 0 or s["exit_signal"]:
                continue
            cur_pos = next((p for p in all_positions if str(p.get("symbol", "")).upper() == sym), None)
            if not cur_pos:
                continue
            avg_ent = float(cur_pos.get("avg_entry_price") or s["close"])
            cur_px = float(cur_pos.get("current_price") or s["close"])
            own_stops = [
                o for o in open_orders
                if str(o.get("symbol", "")).upper() == sym
                and str(o.get("side", "")).lower() == "sell"
                and str(o.get("client_order_id") or "").strip().lower().startswith(BOT_PREFIX)
                and float(o.get("stop_price") or 0.0) > 0
            ]
            if not own_stops:
                continue
            cur_stop = max(float(o["stop_price"]) for o in own_stops)
            cand_chand = quant_engine.compute_chandelier_stop(cur_px, s["atr"], k=sl_mult, side="long")
            cand_be = quant_engine.compute_trailing_breakeven_stop(avg_ent, cur_px, cur_stop, trigger_r=1.5, side="long")
            new_stop = round(max(cand_chand, cand_be), 2)
            if new_stop > cur_stop * 1.003:
                try:
                    for o in own_stops:
                        alpaca.cancel_order(str(o["id"]))
                    alpaca.submit_order({
                        "symbol": sym,
                        "qty": str(owned_qty).rstrip("0").rstrip(".") if "." in str(owned_qty) else str(owned_qty),
                        "side": "sell",
                        "type": "stop",
                        "stop_price": str(new_stop),
                        "time_in_force": "gtc",
                        "client_order_id": make_client_order_id(BOT_PREFIX, "trail", sym),
                    })
                    executed.append(f"TRAIL STOP {sym} ${cur_stop:.2f}->${new_stop:.2f}")
                except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                    print(f"[WARN] Trailing stop update failed for {sym}: {exc}")

    allow_shorts = os.getenv("ALLOW_SHORTS", "false").strip().lower() == "true"
    buy_candidates = [
        s for s in signals
        if bot_owned.get(s["symbol"], 0.0) <= 0
        and bot_short_owned.get(s["symbol"], 0.0) <= 0
        and s["symbol"] not in pending_bot_buys
        and s["symbol"] not in pending_bot_shorts
        and s["symbol"] not in exited_symbols
        and s["buy_signal"]
        and normalize_symbol_key(s["symbol"]) not in guard["blacklist"]
    ]
    short_candidates = (
        sorted(
            [
                s for s in signals
                if bot_owned.get(s["symbol"], 0.0) <= 0
                and bot_short_owned.get(s["symbol"], 0.0) <= 0
                and s["symbol"] not in pending_bot_buys
                and s["symbol"] not in pending_bot_shorts
                and s["symbol"] not in exited_symbols
                and bool(s.get("short_signal"))
                and "/" not in s["symbol"]
                and normalize_symbol_key(s["symbol"]) not in guard["blacklist"]
            ],
            key=lambda x: float(x.get("short_score_bps_per_hr", 0.0)),
            reverse=True,
        )
        if allow_shorts
        else []
    )
    all_new_count = len(buy_candidates) + len(short_candidates)
    if all_new_count > 0 and not guard["allowed"]:
        print(f"\n[GUARDRAIL] {guard['reason']}; skipping Donchian new entries.")
    elif all_new_count > 0:
        budget = compute_bot_budget(
            account=acct,
            bot_positions_value=bot_pos_val,
            alloc_pct=alloc_pct,
            max_single_pos_pct=MAX_SINGLE_POS_PCT,
            use_regt_margin=USE_REGT_MARGIN,
        )
        avail_budget = budget["available_budget"]
        max_slot = budget["max_slot"]
        per_trade_alloc = (
            min(avail_budget / all_new_count, max_slot)
            if USE_FULL_BALANCE
            else min(avail_budget, budget["sleeve_target"] / len(SYMBOLS))
        )
        print(
            f"\nAllocating Donchian sleeve budget ${avail_budget:,.2f} "
            f"(sleeve target ${budget['sleeve_target']:,.2f}, deployed ${bot_pos_val:,.2f}) "
            f"across {len(buy_candidates)} buy + {len(short_candidates)} short signal(s) "
            f"(up to ${per_trade_alloc:,.2f}/trade, risk {guard['risk_per_trade_pct']:.2f}%)..."
        )

        open_count = len(all_positions)
        max_open = guard["max_open_positions"]
        for s in buy_candidates:
            if max_open > 0 and open_count >= max_open:
                print(f"[GUARDRAIL] Reached MAX_OPEN_POSITIONS={max_open}; halting remaining Donchian entries.")
                break
            sym = s["symbol"]
            alloc = min(avail_budget, per_trade_alloc)
            sized = quant_engine.atr_position_size(
                equity=eq_val,
                close=float(s["close"]),
                atr=float(s.get("atr") or float(s["close"]) * 0.02),
                risk_per_trade_pct=guard["risk_per_trade_pct"],
                sl_atr_mult=sl_mult,
                max_slot_dollars=alloc,
                fractional=False,
                drawdown_scale=guard["drawdown_scale"],
                shock_scale=float(s.get("shock_size_scale", 1.0)),
            )
            qty = int(sized["shares"])
            if qty <= 0:
                print(f"Skipping {sym}: ATR/slot budget yields 0 shares (${alloc:,.2f} cap).")
                continue
            print(f"Buying {qty} shares of {sym} (market day, tagged {BOT_PREFIX})...")
            try:
                buy_order = alpaca.submit_order({
                    "symbol": sym,
                    "qty": str(qty),
                    "side": "buy",
                    "type": "market",
                    "time_in_force": "day",
                    "client_order_id": make_client_order_id(BOT_PREFIX, "entry", sym),
                })
                filled = alpaca.wait_for_order_fill(buy_order["id"], timeout_sec=30)
                if filled.get("status") == "filled":
                    fill_px = float(filled["filled_avg_price"])
                    fill_qty = str(filled["filled_qty"])
                    stop_px = round(max(0.01, fill_px - s["atr"] * sl_mult), 2)
                    print(f"Filled {fill_qty} {sym} @ ${fill_px:,.2f}; placing GTC stop @ ${stop_px:.2f}...")
                    alpaca.submit_order({
                        "symbol": sym,
                        "qty": fill_qty,
                        "side": "sell",
                        "type": "stop",
                        "stop_price": str(stop_px),
                        "time_in_force": "gtc",
                        "client_order_id": make_client_order_id(BOT_PREFIX, "stop", sym),
                    })
                    avail_budget = max(0.0, avail_budget - float(fill_qty) * fill_px)
                    open_count += 1
                    executed.append(f"BUY {fill_qty} {sym} @ ${fill_px:.2f} (SL ${stop_px:.2f})")
                else:
                    status = filled.get("status", "unknown")
                    print(f"[WARN] {sym} buy not filled within 30s (status={status}); skipping stop order.")
                    executed.append(f"PENDING BUY {qty} {sym} (status={status})")
            except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                print(f"[ERROR] Failed entry/stop for {sym}: {exc}")

        for s in short_candidates:
            if max_open > 0 and open_count >= max_open:
                print(f"[GUARDRAIL] Reached MAX_OPEN_POSITIONS={max_open}; halting remaining Donchian short entries.")
                break
            sym = s["symbol"]
            alloc = min(avail_budget, per_trade_alloc)
            sized = quant_engine.atr_position_size(
                equity=eq_val,
                close=float(s["close"]),
                atr=float(s.get("atr") or float(s["close"]) * 0.02),
                risk_per_trade_pct=guard["risk_per_trade_pct"],
                sl_atr_mult=sl_mult,
                max_slot_dollars=alloc,
                fractional=False,
                drawdown_scale=guard["drawdown_scale"],
                shock_scale=float(s.get("shock_size_scale", 1.0)),
            )
            qty = int(sized["shares"])
            if qty <= 0:
                print(f"Skipping SHORT {sym}: ATR/slot budget yields 0 shares (${alloc:,.2f} cap).")
                continue
            print(f"Shorting {qty} shares of {sym} (market day, tagged {BOT_PREFIX})...")
            try:
                short_order = alpaca.submit_order({
                    "symbol": sym,
                    "qty": str(qty),
                    "side": "sell",
                    "type": "market",
                    "time_in_force": "day",
                    "client_order_id": make_client_order_id(BOT_PREFIX, "short", sym),
                })
                filled = alpaca.wait_for_order_fill(short_order["id"], timeout_sec=30)
                if filled.get("status") == "filled":
                    fill_px = float(filled["filled_avg_price"])
                    fill_qty = str(filled["filled_qty"])
                    stop_px = round(fill_px + s["atr"] * sl_mult, 2)
                    print(f"Filled SHORT {fill_qty} {sym} @ ${fill_px:,.2f}; placing GTC buy-stop @ ${stop_px:.2f}...")
                    alpaca.submit_order({
                        "symbol": sym,
                        "qty": fill_qty,
                        "side": "buy",
                        "type": "stop",
                        "stop_price": str(stop_px),
                        "time_in_force": "gtc",
                        "client_order_id": make_client_order_id(BOT_PREFIX, "shortstop", sym),
                    })
                    avail_budget = max(0.0, avail_budget - float(fill_qty) * fill_px)
                    open_count += 1
                    executed.append(f"SHORT {fill_qty} {sym} @ ${fill_px:.2f} (SL ${stop_px:.2f})")
                else:
                    status = filled.get("status", "unknown")
                    print(f"[WARN] {sym} short not filled within 30s (status={status}); skipping buy-stop order.")
                    executed.append(f"PENDING SHORT {qty} {sym} (status={status})")
            except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                print(f"[ERROR] Failed short/stop for {sym}: {exc}")

    # Refresh account balances once more for exact post-trade notification
    acct = alpaca.get_account()
    equity = float(acct["equity"])
    cash = float(acct["cash"])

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
    return {"mode": mode_label, "signals": signals, "executed": executed}


def main() -> None:
    run_bot()


if __name__ == "__main__":
    main()
