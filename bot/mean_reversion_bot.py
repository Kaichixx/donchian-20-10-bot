"""
Automated Connors RSI(2) + IBS Hybrid Mean-Reversion Bot (Alpaca Paper API).

Rules (Daily, Long-Only):
- Universe: 8 liquid leaders (SPY, QQQ, IWM, AAPL, MSFT, NVDA, GLD, TLT)
- Capital Sleeve: 40% of account equity by default (env: MEANREV_ALLOC_PCT=0.40),
  with up to 25% of sleeve per single position.
- Isolation: All orders tagged with `meanrev_` client_order_id; exits liquidate ONLY
  Mean-Reversion-owned shares and cancel ONLY `meanrev_` open orders.
- Trend Filter: Daily Close > 200 SMA (Long-Only)
- Entry: Close > 200 SMA AND (RSI(2) < 10 OR IBS < 0.2)
- Exit:  RSI(2) > 70 OR Close > SMA(5), OR protective 2.5x ATR Stop Loss
- Publishes public signal JSON to `docs/data/bots/mean_reversion.json` + `docs/data/manifest.json`.
"""

from __future__ import annotations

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

# Support both `python bot/mean_reversion_bot.py` and `import bot.mean_reversion_bot`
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

BOT_ID = "mean_reversion"
BOT_NAME = "Connors RSI(2) + IBS"
BOT_TYPE = "mean_reversion"
BOT_PREFIX = "meanrev_"

SYMBOLS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "GLD", "TLT"]
TREND_LEN = 200
SMA_EXIT_LEN = 5
RSI_LEN = 2
ATR_LEN = 14
SL_ATR_MULT = 2.5
RSI_BUY_THRESH = 10.0
IBS_BUY_THRESH = 0.2
RSI_EXIT_THRESH = 70.0
DEFAULT_ALLOC_PCT = 0.40
MAX_SINGLE_POS_PCT = 0.25  # Max 25% of Mean-Reversion sleeve per position
USE_REGT_MARGIN = os.getenv("USE_REGT_MARGIN", "false").strip().lower() == "true"


def compute_rsi_wilder(close: pd.Series, period: int = RSI_LEN) -> pd.Series:
    """Compute Wilder/Connors RSI over `period` bars."""
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)

    avg_gain = gain.ewm(alpha=1.0 / period, adjust=False, min_periods=period).mean()
    avg_loss = loss.ewm(alpha=1.0 / period, adjust=False, min_periods=period).mean()

    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    # When avg_loss == 0: if avg_gain > 0 -> 100.0, else 50.0 (flat)
    rsi = rsi.where(avg_loss != 0.0, np.where(avg_gain > 0.0, 100.0, 50.0))
    return rsi


def compute_signals_from_df(
    symbol: str,
    df: pd.DataFrame,
    now_ny: datetime | None = None,
) -> dict[str, Any]:
    """Compute Connors RSI(2) + IBS + SMA(5) + SMA(200) + ATR(14) signals from OHLCV DataFrame."""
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
    work["SMA5"] = work["Close"].rolling(SMA_EXIT_LEN).mean()
    work["RSI2"] = compute_rsi_wilder(work["Close"], period=RSI_LEN)

    bar_range = work["High"] - work["Low"]
    work["IBS"] = np.where(bar_range > 0.0, (work["Close"] - work["Low"]) / bar_range, 0.5)

    tr = pd.concat(
        [
            work["High"] - work["Low"],
            (work["High"] - work["Close"].shift(1)).abs(),
            (work["Low"] - work["Close"].shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)
    work["ATR"] = tr.ewm(alpha=1.0 / ATR_LEN, adjust=False).mean()

    last = work.iloc[-1]
    close = float(last["Close"])
    sma200 = float(last["SMA200"])
    sma5 = float(last["SMA5"])
    rsi2 = float(last["RSI2"])
    ibs = float(last["IBS"])
    atr = float(last["ATR"])

    if any(np.isnan(v) for v in (close, sma200, sma5, rsi2, ibs, atr)):
        raise ValueError(f"NaN indicator values computed for {symbol}")

    bull_regime = close > sma200
    exit_signal = (rsi2 > RSI_EXIT_THRESH) or (close > sma5)

    from bot import quant_engine

    roll_mean = work["Close"].rolling(20, min_periods=5).mean().iloc[-1]
    roll_std = work["Close"].rolling(20, min_periods=5).std().iloc[-1]
    z_score = float((close - roll_mean) / roll_std) if roll_std and roll_std > 1e-9 else 0.0
    half_life = quant_engine.compute_ou_half_life(work["Close"].tail(90))
    hurst = quant_engine.compute_hurst_exponent(work["Close"].tail(90))

    max_hl = max(0.0, get_env_float("MAX_HALF_LIFE_BARS", 0.0))
    hl_ok = max_hl <= 0.0 or (half_life is not None and half_life <= max_hl)
    buy_signal = bull_regime and (not exit_signal) and hl_ok and (rsi2 < RSI_BUY_THRESH or ibs < IBS_BUY_THRESH)

    if exit_signal:
        public_action = "EXIT"
    elif buy_signal:
        public_action = "BUY"
    elif bull_regime:
        public_action = "WAIT DIP"
    else:
        public_action = "CASH (<200 SMA)"

    return {
        "symbol": symbol,
        "date": str(work.index[-1].date()),
        "close": round(close, 2),
        "sma200": round(sma200, 2),
        "sma5": round(sma5, 2),
        "rsi2": round(rsi2, 2),
        "ibs": round(ibs, 4),
        "atr": round(atr, 2),
        "stop_px": round(max(0.01, close - atr * SL_ATR_MULT), 2),
        "z_score": round(z_score, 3),
        "half_life": half_life,
        "hurst": round(hurst, 3),
        "bull_regime": bull_regime,
        "buy_signal": buy_signal,
        "exit_signal": exit_signal,
        "action": public_action,
    }


def fetch_signals(symbol: str, now_ny: datetime | None = None) -> dict[str, Any]:
    """Download 18mo daily OHLCV via yfinance and compute Mean-Reversion signals."""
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
            "sma5": round(float(s["sma5"]), 2),
            "rsi2": round(float(s["rsi2"]), 2),
            "ibs": round(float(s["ibs"]), 4),
            "atr": round(float(s["atr"]), 2),
            "stop_px": round(float(s["stop_px"]), 2),
            "z_score": round(float(s.get("z_score", 0.0)), 3),
            "half_life": s.get("half_life"),
            "hurst": round(float(s.get("hurst", 0.5)), 3),
            "bull_regime": bool(s["bull_regime"]),
            "buy_signal": bool(s["buy_signal"]),
            "exit_signal": bool(s["exit_signal"]),
            "action": str(s["action"]),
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
    """Write `docs/data/bots/mean_reversion.json` and update `docs/data/manifest.json`."""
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


def run_bot(
    client: AlpacaClient | None = None,
    data_dir: Path | None = None,
    now_ny: datetime | None = None,
    signal_fetcher=fetch_signals,
) -> dict[str, Any]:
    """Run one complete Mean-Reversion scan, optional isolated execution, and public JSON publish."""
    dt_ny = now_ny or datetime.now(ZoneInfo("America/New_York"))
    is_scheduled = os.getenv("GITHUB_EVENT_NAME", "") == "schedule"
    cron_schedule = os.getenv("CRON_SCHEDULE", "").strip()
    alloc_pct = get_sleeve_alloc_pct("MEANREV_ALLOC_PCT", DEFAULT_ALLOC_PCT)

    if is_scheduled:
        skip, reason = should_skip_scheduled_run(dt_ny, cron_schedule)
        if skip:
            print(reason)
            return {"skipped": True, "reason": reason}

    alpaca = client or AlpacaClient()
    dry_run = alpaca.is_dry_run
    mode_label = "dry_run" if dry_run else "paper"
    print(
        f"=== Mean-Reversion Bot (Connors RSI(2)+IBS) | {dt_ny.strftime('%Y-%m-%d %H:%M %Z')} | "
        f"Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER'} | Sleeve: {round(alloc_pct * 100)}% ==="
    )

    bot_owned: dict[str, float] = {}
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
        print(
            f"Account Equity: {fmt_money(acct.get('equity'))} | Cash: {fmt_money(acct.get('cash'))} | "
            f"Market Open: {market_open}"
        )
        all_positions = alpaca.get_positions()
        all_orders = alpaca.get_orders(status="all", limit=500)
        bot_owned = compute_bot_owned_shares(
            all_orders,
            all_positions,
            BOT_PREFIX,
            legacy_fallback_for_donchian=False,
        )

    signals: list[dict[str, Any]] = []
    for sym in SYMBOLS:
        try:
            sig = signal_fetcher(sym)
            signals.append(sig)
        except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] {sym}: {exc}")

    print("\n--- Daily Signal Scan (Connors RSI(2) + IBS) ---")
    scan_lines: list[str] = []
    for s in signals:
        sym = s["symbol"]
        held_qty = bot_owned.get(sym, 0.0)
        held = held_qty > 0
        if held and s["exit_signal"]:
            display_action = f"EXIT {held_qty:g}sh (RSI2/SMA5)"
        elif held:
            display_action = f"HOLD ({held_qty:g}sh)"
        elif s["buy_signal"]:
            display_action = f"BUY DIP (SL ~${s['stop_px']:.2f})"
        elif s["bull_regime"]:
            display_action = "WAIT DIP"
        else:
            display_action = "CASH (<200 SMA)"
        line = (
            f"{sym:5s} | Close: ${s['close']:7.2f} | SMA5: ${s['sma5']:7.2f} | "
            f"RSI2: {s['rsi2']:5.1f} | IBS: {s['ibs']:.2f} | -> {display_action}"
        )
        print(line)
        scan_lines.append(f"{sym}: ${s['close']:.2f} (RSI2={s['rsi2']:.1f}, IBS={s['ibs']:.2f}) -> {display_action}")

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
            mode="mean_reversion",
            hold_hours=48.0,
            data_dir=data_dir,
        )
        print(f"\n[SNAPSHOT] Published public signals to {snap_path}")

    if dry_run:
        print("\n[DRY-RUN] Mean-Reversion bot completed signal scan without placing orders.")
        return {"mode": mode_label, "signals": signals, "executed": []}

    if not market_open:
        print("\n[INFO] US market is currently closed; skipping Mean-Reversion order execution.")
        return {"mode": mode_label, "signals": signals, "executed": [], "market_open": False}

    executed: list[str] = []
    exited_symbols: set[str] = set()
    open_orders = alpaca.get_orders(status="open", limit=500)

    # 1) Exits first — ONLY Mean-Reversion-owned shares & ONLY meanrev_ open stops!
    for s in signals:
        sym = s["symbol"]
        owned_qty = bot_owned.get(sym, 0.0)
        if owned_qty > 0 and s["exit_signal"]:
            print(f"Closing Mean-Reversion-owned {owned_qty:g} shares of {sym} (RSI2>70 or Close>SMA5)...")
            try:
                submit_bot_exit(alpaca, sym, owned_qty, BOT_PREFIX, open_orders=open_orders)
                bot_owned.pop(sym, None)
                exited_symbols.add(sym)
                executed.append(f"EXIT {owned_qty:g} {sym} (MeanRev)")
            except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                print(f"[ERROR] Failed to close Mean-Reversion shares for {sym}: {exc}")

    if exited_symbols:
        time.sleep(3)

    # Refresh state after exits
    acct = alpaca.get_account()
    all_positions = alpaca.get_positions()
    open_orders = alpaca.get_orders(status="open", limit=500)
    pending_bot_buys = {
        o["symbol"]
        for o in open_orders
        if o.get("side") == "buy"
        and str(o.get("client_order_id") or "").strip().lower().startswith(BOT_PREFIX)
    }

    # 2) Entries using Mean-Reversion capital sleeve + Guardrails + ATR sizing
    from bot import quant_engine

    bot_pos_val = compute_bot_positions_value(bot_owned, all_positions)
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
    buy_candidates = [
        s for s in signals
        if bot_owned.get(s["symbol"], 0.0) <= 0
        and s["symbol"] not in pending_bot_buys
        and s["symbol"] not in exited_symbols
        and s["buy_signal"]
        and normalize_symbol_key(s["symbol"]) not in guard["blacklist"]
    ]
    if buy_candidates and not guard["allowed"]:
        print(f"\n[GUARDRAIL] {guard['reason']}; skipping Mean-Reversion new entries.")
    elif buy_candidates:
        budget = compute_bot_budget(
            account=acct,
            bot_positions_value=bot_pos_val,
            alloc_pct=alloc_pct,
            max_single_pos_pct=MAX_SINGLE_POS_PCT,
            use_regt_margin=USE_REGT_MARGIN,
        )
        avail_budget = budget["available_budget"]
        max_slot = budget["max_slot"]
        per_trade_alloc = min(avail_budget / len(buy_candidates), max_slot)
        print(
            f"\nAllocating Mean-Reversion sleeve budget ${avail_budget:,.2f} "
            f"(sleeve target ${budget['sleeve_target']:,.2f}, deployed ${bot_pos_val:,.2f}) "
            f"across {len(buy_candidates)} signal(s) (up to ${per_trade_alloc:,.2f}/trade, risk {guard['risk_per_trade_pct']:.2f}%)..."
        )

        open_count = len(all_positions)
        max_open = guard["max_open_positions"]
        for s in buy_candidates:
            if max_open > 0 and open_count >= max_open:
                print(f"[GUARDRAIL] Reached MAX_OPEN_POSITIONS={max_open}; halting remaining MeanRev entries.")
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

    if executed:
        acct = alpaca.get_account()
        now_tr = datetime.now(ZoneInfo("Europe/Istanbul")).strftime("%Y-%m-%d %H:%M TR")
        title = f"Mean-Reversion Report ({len(executed)} trades)"
        body_parts = [
            f"Time: {now_tr}",
            f"Equity: {fmt_money(acct.get('equity'))} | Cash: {fmt_money(acct.get('cash'))}",
            "Trades: " + ", ".join(executed),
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
