"""
FULL-FORCE PAPER TURBO MARGIN BOT — Long & Short 3x Leveraged ETFs + High-Beta Equities.

PAPER TESTING ONLY! Designed to maximize capital turnover and directional velocity within
Alpaca Paper's real margin capabilities:
- Uses Alpaca Paper Reg T / Intraday Margin Buying Power (up to 3.0x equity cap on intraday
  signals) combined with 3x leveraged ETFs (TQQQ, SOXL, UPRO, NVDL) & high-beta movers
  (MSTR, COIN, NVDA, TSLA, SPY, QQQ) => up to 6x–9x effective directional exposure.
- Trades BOTH LONG and SHORT (Alpaca Paper short selling with bracket TP + hard stop orders).
- Pipeline per 15-minute bar:
  1. Multi-Factor Logit Ensemble scores p_Up vs p_Down.
  2. 1D Scalar Kalman Filter in logit space smooths the probability over 24 bars.
  3. Capital-Turnover Ranker evaluates BOTH LONG (p_Up) and SHORT (p_Down = 1 - p_Up)
     and picks whichever direction has the higher positive turnover score (bps/hour).
     Negative scores are automatically skipped and logged to Decision Trace.
  4. Executes top-ranked LONG or SHORT entries as Alpaca bracket orders (TP + SL) tagged
     `turbo_...` so Mission Control tracks them distinctly.
"""

from __future__ import annotations

import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import yfinance as yf

from bot import common, quant_engine

BOT_ID = "turbo_margin"
BOT_NAME = "Turbo Margin L/S (Full Force)"
BOT_PREFIX = "turbo_"

# Mix of 3x leveraged ETFs (effective 6x-9x with margin) + high-beta liquid equities
TURBO_SYMBOLS: list[str] = [
    "TQQQ",  # 3x Nasdaq-100
    "SOXL",  # 3x Semiconductors
    "UPRO",  # 3x S&P 500
    "NVDL",  # 2x NVDA
    "MSTR",  # High-beta Bitcoin proxy
    "COIN",  # High-beta Crypto exchange
    "NVDA",
    "TSLA",
    "SPY",
    "QQQ",
]

# Full-force paper leverage cap (uses Alpaca Paper buying_power up to 3.0x equity)
MAX_GROSS_EXPOSURE_MULT = float(os.getenv("TURBO_MAX_LEVERAGE", "3.0"))
MAX_SINGLE_SLOT_PCT = float(os.getenv("TURBO_MAX_SLOT_PCT", "0.35"))  # 35% of gross budget per trade
MAX_CONCURRENT_POSITIONS = int(os.getenv("TURBO_MAX_POSITIONS", "6"))
MIN_ORDER_DOLLARS = 250.0
ENTRY_KALMAN_EDGE = 0.54  # >= 54% for LONG, <= 46% (p_Down >= 54%) for SHORT
ATR_PERIOD = 14
TP_ATR_MULT = 2.0
SL_ATR_MULT = 1.0
FEE_PCT = 0.0005  # 5 bps slippage estimate
EXPECTED_HOLD_HOURS = 1.5  # High-velocity intraday turnover


def _compute_rsi2(close: pd.Series) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = gain.ewm(alpha=0.5, min_periods=2, adjust=False).mean()
    avg_loss = loss.ewm(alpha=0.5, min_periods=2, adjust=False).mean()
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    return rsi.fillna(50.0)


def _compute_atr(df: pd.DataFrame, period: int = ATR_PERIOD) -> pd.Series:
    high = df["High"]
    low = df["Low"]
    prev_close = df["Close"].shift(1)
    tr = pd.concat(
        [(high - low), (high - prev_close).abs(), (low - prev_close).abs()],
        axis=1,
    ).max(axis=1)
    return tr.rolling(period, min_periods=2).mean()


def download_intraday_bars(symbol: str, period: str = "10d", interval: str = "15m") -> pd.DataFrame | None:
    """Download 15-minute intraday OHLCV bars from Yahoo Finance."""
    try:
        df = yf.download(
            symbol,
            period=period,
            interval=interval,
            auto_adjust=True,
            progress=False,
        )
    except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
        print(f"[TURBO WARN] Failed downloading {symbol}: {exc}")
        return None
    if df is None or df.empty:
        return None
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    return df.dropna(subset=["High", "Low", "Close"])


def analyze_turbo_symbol(
    symbol: str,
    df: pd.DataFrame,
    vix_level: float | None = None,
) -> dict[str, Any] | None:
    """Evaluate BOTH LONG and SHORT turnover edge for one symbol using Ensemble + Kalman."""
    if df is None or len(df) < 55:
        return None

    close = df["Close"].astype(float)
    high = df["High"].astype(float)
    low = df["Low"].astype(float)

    ema34 = close.ewm(span=34, adjust=False).mean()
    high20 = high.rolling(20).max().shift(1)
    low20 = low.rolling(20).min().shift(1)
    atr = _compute_atr(df, ATR_PERIOD)
    rsi2 = _compute_rsi2(close)
    bar_range = (high - low).replace(0.0, np.nan)
    ibs = ((close - low) / bar_range).clip(0.0, 1.0).fillna(0.5)

    tail_len = min(24, len(df) - 25)
    if tail_len < 5:
        return None

    start_idx = len(df) - tail_len
    raw_probs: list[float] = []
    bar_timestamps: list[str] = []
    last_ensemble: dict[str, Any] = {}

    vol_series = pd.to_numeric(df["Volume"], errors="coerce").fillna(0.0) if "Volume" in df.columns else pd.Series([0.0] * len(df))
    shock = quant_engine.compute_event_shock(close, vol_series, symbol=symbol)

    for idx in range(start_idx, len(df)):
        c_val = float(close.iloc[idx])
        e_val = float(ema34.iloc[idx])
        h_val = float(high20.iloc[idx]) if not pd.isna(high20.iloc[idx]) else c_val
        a_val = float(atr.iloc[idx]) if not pd.isna(atr.iloc[idx]) else c_val * 0.01
        r_val = float(rsi2.iloc[idx])
        i_val = float(ibs.iloc[idx])

        ref_dist_pct = ((c_val - h_val) / h_val * 100.0) if h_val > 0 else 0.0
        trend_dist_pct = ((c_val - e_val) / e_val * 100.0) if e_val > 0 else 0.0
        atr_pct = (a_val / c_val * 100.0) if c_val > 0 else 1.2

        ens = quant_engine.compute_factor_ensemble(
            ref_distance_pct=ref_dist_pct,
            trend_distance_pct=trend_dist_pct,
            rsi2=r_val,
            ibs=i_val,
            atr_pct=atr_pct,
            vix_level=vix_level,
            event_shock=shock["event_shock"] if idx == len(df) - 1 else 0.0,
            unpredictability_score=shock["unpredictability_score"],
            mode="crypto",  # symmetric momentum/trend weighting
        )
        raw_probs.append(ens["p_up"])
        ts = df.index[idx]
        if isinstance(ts, pd.Timestamp):
            ts_utc = ts.tz_convert(UTC) if ts.tzinfo is not None else ts.tz_localize(UTC)
            bar_timestamps.append(ts_utc.strftime("%Y-%m-%dT%H:%M:%SZ"))
        else:
            bar_timestamps.append(common.utc_now_iso())
        last_ensemble = ens

    kalman_steps = quant_engine.kalman_filter_logit(raw_probs, process_var=0.08, measurement_var=0.25)
    latest_k = kalman_steps[-1]
    p_up = latest_k["kalman_p"]
    p_down = round(1.0 - p_up, 4)

    last_close = float(close.iloc[-1])
    last_ema34 = float(ema34.iloc[-1])
    last_atr = float(atr.iloc[-1]) if not pd.isna(atr.iloc[-1]) else last_close * 0.01
    atr_pct_dec = max(last_atr / last_close, 0.003) if last_close > 0 else 0.01

    sl_mult = max(0.4, common.get_env_float("ATR_STOP_MULT", SL_ATR_MULT))
    raw_k_trig = common.get_env_float("KALMAN_ENTRY_TRIGGER", ENTRY_KALMAN_EDGE)
    kalman_edge = raw_k_trig / 100.0 if raw_k_trig > 1.0 else raw_k_trig
    kalman_edge = max(0.50, min(0.85, kalman_edge))

    tp_pct_dec = TP_ATR_MULT * atr_pct_dec
    sl_pct_dec = sl_mult * atr_pct_dec

    adv_dollars = float((close * vol_series).tail(24).mean())
    sigma_bar = float(close.pct_change().dropna().tail(24).std() or atr_pct_dec * 0.5)

    long_turnover = quant_engine.compute_turnover_score(
        p_up=p_up,
        tp_pct=tp_pct_dec,
        sl_pct=sl_pct_dec,
        fee_pct=FEE_PCT,
        hold_hours=EXPECTED_HOLD_HOURS,
        spread_pct=0.0004,
        order_notional=25000.0,
        adv_dollars=max(adv_dollars, 20_000_000.0),
        sigma_daily=sigma_bar,
        sigma_trade=atr_pct_dec,
        sample_n=max(len(df), 32),
        unpredictability_score=shock["unpredictability_score"],
    )
    short_turnover = quant_engine.compute_turnover_score(
        p_up=p_down,
        tp_pct=tp_pct_dec,
        sl_pct=sl_pct_dec,
        fee_pct=FEE_PCT,
        hold_hours=EXPECTED_HOLD_HOURS,
        spread_pct=0.0004,
        order_notional=25000.0,
        adv_dollars=max(adv_dollars, 20_000_000.0),
        sigma_daily=sigma_bar,
        sigma_trade=atr_pct_dec,
        sample_n=max(len(df), 32),
        unpredictability_score=shock["unpredictability_score"],
    )

    # Pick stronger direction (LONG or SHORT)
    if long_turnover["score_bps_per_hr"] >= short_turnover["score_bps_per_hr"]:
        side = "LONG"
        best_turnover = long_turnover
        p_dir = p_up
        tp_price = round(last_close * (1.0 + tp_pct_dec), 2)
        stop_price = round(max(0.01, last_close * (1.0 - sl_pct_dec)), 2)
        aligned_trend = last_close >= last_ema34
    else:
        side = "SHORT"
        best_turnover = short_turnover
        p_dir = p_down
        tp_price = round(max(0.01, last_close * (1.0 - tp_pct_dec)), 2)
        stop_price = round(last_close * (1.0 + sl_pct_dec), 2)
        aligned_trend = last_close <= last_ema34

    if not best_turnover["positive_edge"]:
        signal = "SKIP_NEG_EDGE"
    elif aligned_trend and p_dir >= kalman_edge:
        signal = f"BUY_{side}" if side == "LONG" else "SHORT_ENTRY"
    else:
        signal = f"WATCH_{side}"

    kalman_series = [
        {
            "t": bar_timestamps[i],
            "raw_p": kalman_steps[i]["raw_p"],
            "kalman_p": kalman_steps[i]["kalman_p"],
        }
        for i in range(len(kalman_steps))
    ]

    return {
        "symbol": symbol,
        "side": side,
        "close": round(last_close, 2),
        "ema34": round(last_ema34, 2),
        "high20": round(float(high20.iloc[-1]) if not pd.isna(high20.iloc[-1]) else last_close, 2),
        "low20": round(float(low20.iloc[-1]) if not pd.isna(low20.iloc[-1]) else last_close, 2),
        "atr_pct": round(atr_pct_dec * 100.0, 2),
        "p_raw": latest_k["raw_p"],
        "p_kalman": p_up,
        "p_dir": round(p_dir, 4),
        "tp_price": tp_price,
        "stop_price": stop_price,
        "tp_pct": best_turnover["tp_pct"],
        "sl_pct": best_turnover["sl_pct"],
        "expected_edge_pct": best_turnover["expected_edge_pct"],
        "score_bps_per_hr": best_turnover["score_bps_per_hr"],
        "positive_edge": best_turnover["positive_edge"],
        "event_shock": shock["event_shock"],
        "unpredictability_score": shock["unpredictability_score"],
        "shock_size_scale": shock["shock_size_scale"],
        "signal": signal,
        "ensemble": last_ensemble,
        "kalman_series": kalman_series,
    }


def run_bot(
    alpaca: common.AlpacaClient | None = None,
    data_dir: Path | None = None,
    now: datetime | None = None,
    bar_fetcher: Any = None,
) -> dict[str, Any]:
    """Run one cycle of the Full-Force Paper Turbo Margin L/S bot."""
    client = alpaca or common.AlpacaClient()
    now_dt = now or datetime.now(UTC)
    now_iso = common.utc_now_iso(now_dt)
    fetcher = bar_fetcher or download_intraday_bars

    dry_run = client.is_dry_run
    mode_label = "dry_run" if dry_run else "paper_turbo_margin"
    print(
        f"=== Turbo Margin L/S Bot (FULL FORCE) | Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER MARGIN'} "
        f"| Cap: {MAX_GROSS_EXPOSURE_MULT:.1f}x ==="
    )

    analyses: list[dict[str, Any]] = []
    for sym in TURBO_SYMBOLS:
        df = fetcher(sym)
        if df is None:
            continue
        row = analyze_turbo_symbol(sym, df)
        if row is not None:
            analyses.append(row)

    analyses.sort(key=lambda r: float(r["score_bps_per_hr"]), reverse=True)

    trace_entries: list[dict[str, Any]] = []
    actions_taken: list[str] = []
    market_open = False

    if not dry_run:
        clock = client.get_clock()
        market_open = bool(clock.get("is_open", False))

        if market_open:
            account = client.get_account()
            positions = client.get_positions()
            orders = client.get_orders(status="open", limit=200)

            lev_mult = common.get_env_float("TURBO_MAX_LEVERAGE", MAX_GROSS_EXPOSURE_MULT)
            slot_pct = common.get_env_float("TURBO_MAX_SLOT_PCT", MAX_SINGLE_SLOT_PCT)
            turbo_sl_mult = max(0.4, common.get_env_float("ATR_STOP_MULT", SL_ATR_MULT))
            turbo_risk_pct = common.get_env_float("RISK_PER_TRADE_PCT", 2.5)
            vix_level: float | None = None
            brief_file = (data_dir or common.DOCS_DATA_DIR) / "bots" / "briefing.json"
            if brief_file.exists():
                import json as _json

                try:
                    raw_b = _json.loads(brief_file.read_text(encoding="utf-8"))
                    vix_level = float(raw_b.get("vix", {}).get("value") or 0) or None
                except (OSError, ValueError, TypeError, KeyError):
                    vix_level = None
            reg_scale = quant_engine.compute_vix_regime_scale(vix_level)
            guard = common.check_entry_guardrails(
                account,
                positions,
                BOT_ID,
                open_orders=orders,
            )

            equity = float(account.get("equity", 0.0) or 0.0)
            buying_power = float(account.get("buying_power", 0.0) or 0.0)
            gross_cap = min(buying_power * 0.92, equity * lev_mult)

            pos_by_sym = {common.normalize_symbol_key(p.get("symbol", "")): p for p in positions}
            open_order_syms = {common.normalize_symbol_key(o.get("symbol", "")) for o in orders}
            current_gross = sum(abs(float(p.get("market_value", 0.0) or 0.0)) for p in positions)
            avail_bp = max(0.0, gross_cap - current_gross)
            slot_dollars = min(gross_cap * slot_pct, equity * 0.95)

            active_count = len(positions)
            global_cap = guard["max_open_positions"]
            eff_max_pos = min(MAX_CONCURRENT_POSITIONS, global_cap) if global_cap > 0 else MAX_CONCURRENT_POSITIONS

            if not guard["allowed"]:
                print(f"[GUARDRAIL] {guard['reason']}; skipping Turbo Margin entries.")
                trace_entries.append(
                    quant_engine.make_trace_entry(
                        bot=BOT_ID,
                        symbol="DESK",
                        action=guard["action"],
                        score_bps_per_hr=0.0,
                        p_kalman=0.5,
                        reason=guard["reason"],
                        timestamp=now_iso,
                    )
                )
            else:
                for row in analyses:
                    sym = row["symbol"]
                    if not row["positive_edge"]:
                        trace_entries.append(
                            quant_engine.make_trace_entry(
                                bot=BOT_ID,
                                symbol=sym,
                                action="SKIP_NEG_EDGE",
                                score_bps_per_hr=row["score_bps_per_hr"],
                                p_kalman=row["p_kalman"],
                                reason=f"Negative turnover ({row['score_bps_per_hr']:+.2f} bps/h)",
                                timestamp=now_iso,
                            )
                        )
                        continue

                    if common.normalize_symbol_key(sym) in guard["blacklist"]:
                        trace_entries.append(
                            quant_engine.make_trace_entry(
                                bot=BOT_ID,
                                symbol=sym,
                                action="SKIP_BLACKLIST",
                                score_bps_per_hr=row["score_bps_per_hr"],
                                p_kalman=row["p_kalman"],
                                reason="Blocked by TICKER_BLACKLIST guardrail",
                                timestamp=now_iso,
                            )
                        )
                        continue

                    if row["signal"] not in {"BUY_LONG", "SHORT_ENTRY"}:
                        continue
                    norm_sym = common.normalize_symbol_key(sym)
                    if norm_sym in pos_by_sym or norm_sym in open_order_syms:
                        continue
                    if active_count >= eff_max_pos:
                        break

                    slot_cap = min(avail_bp, slot_dollars)
                    atr_abs = float(row["close"]) * (float(row["atr_pct"]) / 100.0)
                    kelly_cap = quant_engine.compute_fractional_kelly(
                        row["p_dir"],
                        TP_ATR_MULT / max(turbo_sl_mult, 0.5),
                        max_cap=max(slot_pct * lev_mult, 0.5),
                    )
                    sized = quant_engine.atr_position_size(
                        equity=equity,
                        close=float(row["close"]),
                        atr=atr_abs,
                        risk_per_trade_pct=turbo_risk_pct,
                        sl_atr_mult=turbo_sl_mult,
                        max_slot_dollars=slot_cap,
                        fractional=False,
                        drawdown_scale=guard["drawdown_scale"],
                        regime_scale=reg_scale,
                        shock_scale=float(row.get("shock_size_scale", 1.0)),
                        kelly_cap_pct=max(kelly_cap, 0.15),
                    )
                    qty = int(sized["shares"])
                    notional = float(sized["notional"])
                    if qty < 1 or notional < MIN_ORDER_DOLLARS:
                        continue

                    side_str = "buy" if row["side"] == "LONG" else "sell"
                    action_tag = "long" if side_str == "buy" else "short"
                    cid = common.make_client_order_id(BOT_PREFIX, action_tag, sym, now=now_dt)

                    # Submit bracket order (Entry + Take Profit + Hard Stop)
                    order_payload: dict[str, Any] = {
                        "symbol": sym,
                        "qty": str(qty),
                        "side": side_str,
                        "type": "market",
                        "time_in_force": "day",
                        "order_class": "bracket",
                        "take_profit": {"limit_price": f"{row['tp_price']:.2f}"},
                        "stop_loss": {"stop_price": f"{row['stop_price']:.2f}"},
                        "client_order_id": cid,
                    }
                    try:
                        client.submit_order(order_payload)
                        avail_bp -= qty * row["close"]
                        active_count += 1
                        actions_taken.append(
                            f"{row['side']} {qty} {sym} @ ~${row['close']:.2f} "
                            f"(TP ${row['tp_price']:.2f} / SL ${row['stop_price']:.2f})"
                        )
                        trace_entries.append(
                            quant_engine.make_trace_entry(
                                bot=BOT_ID,
                                symbol=sym,
                                action=f"TURBO_{row['side']}",
                                score_bps_per_hr=row["score_bps_per_hr"],
                                p_kalman=row["p_kalman"],
                                reason=(
                                    f"Bracket {row['side']} | p={row['p_dir']*100:.1f}% | "
                                    f"TP ${row['tp_price']:.2f} / SL ${row['stop_price']:.2f}"
                                ),
                                timestamp=now_iso,
                            )
                        )
                    except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                        print(f"[TURBO WARN] Bracket {row['side']} failed for {sym}: {exc}")
        else:
            print("[TURBO INFO] US market closed; published ranked L/S radar snapshot only.")
    else:
        for row in analyses:
            if not row["positive_edge"]:
                trace_entries.append(
                    quant_engine.make_trace_entry(
                        bot=BOT_ID,
                        symbol=row["symbol"],
                        action="SKIP_NEG_EDGE",
                        score_bps_per_hr=row["score_bps_per_hr"],
                        p_kalman=row["p_kalman"],
                        reason=f"Dry-run skipped: negative score ({row['score_bps_per_hr']:+.2f} bps/h)",
                        timestamp=now_iso,
                    )
                )

    public_tickers = [
        {
            "symbol": r["symbol"],
            "side": r["side"],
            "close": r["close"],
            "ema34": r["ema34"],
            "atr_pct": r["atr_pct"],
            "p_kalman": r["p_kalman"],
            "p_dir": r["p_dir"],
            "tp_price": r["tp_price"],
            "stop_price": r["stop_price"],
            "score_bps_per_hr": r["score_bps_per_hr"],
            "expected_edge_pct": r["expected_edge_pct"],
            "positive_edge": r["positive_edge"],
            "signal": r["signal"],
        }
        for r in analyses
    ]

    long_signals = sum(1 for r in analyses if r["signal"] == "BUY_LONG")
    short_signals = sum(1 for r in analyses if r["signal"] == "SHORT_ENTRY")
    skip_count = sum(1 for r in analyses if not r["positive_edge"])

    snapshot = {
        "schema_version": common.SCHEMA_VERSION,
        "bot_id": BOT_ID,
        "bot_name": BOT_NAME,
        "updated_at": now_iso,
        "mode": mode_label,
        "market_open": market_open,
        "max_leverage_mult": MAX_GROSS_EXPOSURE_MULT,
        "summary": {
            "total_tickers": len(public_tickers),
            "long_signals": long_signals,
            "short_signals": short_signals,
            "skipped_negative_edge": skip_count,
        },
        "tickers": public_tickers,
    }

    common.write_bot_snapshot(BOT_ID, snapshot, data_dir=data_dir)
    common.update_manifest(
        {
            "id": BOT_ID,
            "name": BOT_NAME,
            "type": "turbo_margin",
            "allocation_pct": round(MAX_GROSS_EXPOSURE_MULT * 100),
            "prefix": BOT_PREFIX,
            "data_file": f"data/bots/{BOT_ID}.json",
            "status": "ok",
            "last_run_at": now_iso,
        },
        data_dir=data_dir,
        updated_at=now_iso,
    )

    ranked_entries = [
        {
            "bot": BOT_ID,
            "symbol": r["symbol"],
            "side": r["side"],
            "close": r["close"],
            "p_raw": r["p_raw"],
            "p_kalman": r["p_kalman"],
            "tp_pct": r["tp_pct"],
            "sl_pct": r["sl_pct"],
            "hold_hours": EXPECTED_HOLD_HOURS,
            "expected_edge_pct": r["expected_edge_pct"],
            "score_bps_per_hr": r["score_bps_per_hr"],
            "positive_edge": r["positive_edge"],
            "signal": r["signal"],
        }
        for r in analyses
    ]

    spotlight = analyses[0] if analyses else None
    quant_engine.merge_and_write_quant_telemetry(
        bot_id=BOT_ID,
        ranked_entries=ranked_entries,
        kalman_series=spotlight["kalman_series"] if spotlight else [],
        ensemble_spotlight=(
            {"symbol": spotlight["symbol"], "bot": BOT_ID, "p_kalman": spotlight["p_kalman"], **spotlight["ensemble"]}
            if spotlight
            else None
        ),
        trace_entries=trace_entries[:12],
        data_dir=data_dir,
        updated_at=now_iso,
    )

    if actions_taken and not dry_run:
        common.send_notification(
            f"Turbo Margin L/S ({len(actions_taken)} bracket trades)",
            "\n".join(actions_taken),
        )

    print(
        f"[TURBO DONE] Scanned {len(public_tickers)} symbols | "
        f"LONG: {long_signals} | SHORT: {short_signals} | Skipped: {skip_count}"
    )
    return snapshot


if __name__ == "__main__":
    run_bot()
