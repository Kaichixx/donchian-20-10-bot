"""
24/7 Crypto Capital-Turnover & Kalman Bot (Alpaca Paper Spot Crypto — 20% Sleeve).

Trades liquid US-available spot crypto pairs on Alpaca Paper 24/7:
    BTC/USD, ETH/USD, SOL/USD, LINK/USD, AVAX/USD, XRP/USD

Pipeline per bar (1h bars via yfinance):
1. Multi-Factor Logit Ensemble scores p_Up from 20-bar breakout proximity, 50-bar EMA trend,
   RSI(2), IBS, and ATR% volatility regime.
2. 1D Scalar Kalman Filter in logit space smooths raw p_Up across the last 24 bars so one
   noisy candle cannot flip the signal.
3. Capital-Turnover Ranker computes:
       Score = (p_kalman * TP% - (1 - p_kalman) * SL% - fee%) / hold_hours
   Negative scores are automatically skipped and logged to the Decision Trace.
4. Positive-edge setups above the 50-bar EMA with p_kalman >= 0.56 are ranked highest
   turnover score first and sized within the 20% crypto sleeve (spot only, no leverage).
5. Orders are tagged `crypto_...` and exits sell ONLY this bot's owned share quantity.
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

BOT_ID = "crypto_turnover"
BOT_NAME = "Crypto Turnover + Kalman"
BOT_PREFIX = "crypto_"

CRYPTO_PAIRS: list[tuple[str, str]] = [
    ("BTC/USD", "BTC-USD"),
    ("ETH/USD", "ETH-USD"),
    ("SOL/USD", "SOL-USD"),
    ("LINK/USD", "LINK-USD"),
    ("AVAX/USD", "AVAX-USD"),
    ("XRP/USD", "XRP-USD"),
    ("DOGE/USD", "DOGE-USD"),
    ("UNI/USD", "UNI7083-USD"),
    ("AAVE/USD", "AAVE-USD"),
    ("LTC/USD", "LTC-USD"),
    ("BCH/USD", "BCH-USD"),
    ("DOT/USD", "DOT-USD"),
]

CRYPTO_ALLOC_PCT = float(os.getenv("CRYPTO_ALLOC_PCT", "0.95"))
MAX_SINGLE_POS_PCT = float(os.getenv("CRYPTO_MAX_SINGLE_POS_PCT", "0.22"))
MAX_ORDER_NOTIONAL_DOLLARS = 195_000.0  # Alpaca hard cap is $200,000 per crypto order
MIN_ORDER_DOLLARS = 25.0
ENTRY_KALMAN_THRESHOLD = 0.50
EXIT_KALMAN_THRESHOLD = 0.45
ATR_PERIOD = 14
TP_ATR_MULT = 2.0
SL_ATR_MULT = 1.2
FEE_PCT = 0.0025  # 25 bps round-trip spot crypto fee estimate
EXPECTED_HOLD_HOURS = 4.0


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


def download_crypto_bars(yf_symbol: str, period: str = "30d", interval: str = "1h") -> pd.DataFrame | None:
    """Download hourly OHLCV bars for a crypto pair from Yahoo Finance."""
    try:
        df = yf.download(
            yf_symbol,
            period=period,
            interval=interval,
            auto_adjust=True,
            progress=False,
        )
    except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
        print(f"[CRYPTO WARN] Failed downloading {yf_symbol}: {exc}")
        return None
    if df is None or df.empty:
        return None
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    return df.dropna(subset=["High", "Low", "Close"])


def analyze_crypto_pair(
    alpaca_symbol: str,
    df: pd.DataFrame,
    vix_level: float | None = None,
) -> dict[str, Any] | None:
    """Compute ensemble probability, Kalman smoothing, and turnover score for one crypto pair."""
    if df is None or len(df) < 60:
        return None

    close = df["Close"].astype(float)
    high = df["High"].astype(float)
    low = df["Low"].astype(float)

    ema50 = close.ewm(span=50, adjust=False).mean()
    high20 = high.rolling(20).max().shift(1)
    low10 = low.rolling(10).min().shift(1)
    atr = _compute_atr(df, ATR_PERIOD)
    rsi2 = _compute_rsi2(close)
    bar_range = (high - low).replace(0.0, np.nan)
    ibs = ((close - low) / bar_range).clip(0.0, 1.0).fillna(0.5)

    # Build trailing 24-bar raw ensemble probability series for Kalman filtering
    tail_len = min(24, len(df) - 25)
    if tail_len < 5:
        return None

    start_idx = len(df) - tail_len
    raw_probs: list[float] = []
    bar_timestamps: list[str] = []
    last_ensemble: dict[str, Any] = {}

    vol_series = pd.to_numeric(df["Volume"], errors="coerce").fillna(0.0) if "Volume" in df.columns else pd.Series([0.0] * len(df))
    shock = quant_engine.compute_event_shock(close, vol_series, symbol=alpaca_symbol)

    for idx in range(start_idx, len(df)):
        c_val = float(close.iloc[idx])
        e_val = float(ema50.iloc[idx])
        h_val = float(high20.iloc[idx]) if not pd.isna(high20.iloc[idx]) else c_val
        a_val = float(atr.iloc[idx]) if not pd.isna(atr.iloc[idx]) else c_val * 0.015
        r_val = float(rsi2.iloc[idx])
        i_val = float(ibs.iloc[idx])

        ref_dist_pct = ((c_val - h_val) / h_val * 100.0) if h_val > 0 else 0.0
        trend_dist_pct = ((c_val - e_val) / e_val * 100.0) if e_val > 0 else 0.0
        atr_pct = (a_val / c_val * 100.0) if c_val > 0 else 2.0

        ens = quant_engine.compute_factor_ensemble(
            ref_distance_pct=ref_dist_pct,
            trend_distance_pct=trend_dist_pct,
            rsi2=r_val,
            ibs=i_val,
            atr_pct=atr_pct,
            vix_level=vix_level,
            event_shock=shock["event_shock"] if idx == len(df) - 1 else 0.0,
            unpredictability_score=shock["unpredictability_score"],
            mode="crypto",
        )
        raw_probs.append(ens["p_up"])
        ts = df.index[idx]
        if isinstance(ts, pd.Timestamp):
            ts_utc = ts.tz_convert(UTC) if ts.tzinfo is not None else ts.tz_localize(UTC)
            bar_timestamps.append(ts_utc.strftime("%Y-%m-%dT%H:%M:%SZ"))
        else:
            bar_timestamps.append(common.utc_now_iso())
        last_ensemble = ens

    kalman_steps = quant_engine.kalman_filter_logit(raw_probs)
    latest_k = kalman_steps[-1]

    last_close = float(close.iloc[-1])
    last_ema50 = float(ema50.iloc[-1])
    last_high20 = float(high20.iloc[-1]) if not pd.isna(high20.iloc[-1]) else last_close
    last_low10 = float(low10.iloc[-1]) if not pd.isna(low10.iloc[-1]) else last_close * 0.97
    last_atr = float(atr.iloc[-1]) if not pd.isna(atr.iloc[-1]) else last_close * 0.015
    last_rsi2 = float(rsi2.iloc[-1])
    last_ibs = float(ibs.iloc[-1])

    sl_mult = max(0.4, common.get_env_float("ATR_STOP_MULT", SL_ATR_MULT))
    raw_k_trig = common.get_env_float("KALMAN_ENTRY_TRIGGER", ENTRY_KALMAN_THRESHOLD)
    entry_thresh = raw_k_trig / 100.0 if raw_k_trig > 1.0 else raw_k_trig
    entry_thresh = max(0.50, min(0.85, entry_thresh))

    atr_pct_dec = max(last_atr / last_close, 0.004) if last_close > 0 else 0.015
    tp_pct_dec = TP_ATR_MULT * atr_pct_dec
    sl_pct_dec = sl_mult * atr_pct_dec
    stop_price = max(last_close * (1.0 - sl_pct_dec), 0.0001)
    tp_price = last_close * (1.0 + tp_pct_dec)

    adv_dollars = float((close * vol_series).tail(24).mean())
    sigma_bar = float(close.pct_change().dropna().tail(24).std() or atr_pct_dec * 0.5)
    turnover = quant_engine.compute_turnover_score(
        p_up=latest_k["kalman_p"],
        tp_pct=tp_pct_dec,
        sl_pct=sl_pct_dec,
        fee_pct=FEE_PCT,
        hold_hours=EXPECTED_HOLD_HOURS,
        spread_pct=0.0010,
        order_notional=15000.0,
        adv_dollars=max(adv_dollars, 5_000_000.0),
        sigma_daily=sigma_bar,
        sigma_trade=atr_pct_dec,
        sample_n=max(len(df), 32),
        unpredictability_score=shock["unpredictability_score"],
    )

    bull_regime = last_close > last_ema50
    if not turnover["positive_edge"]:
        signal = "SKIP_NEG_EDGE"
    elif bull_regime and latest_k["kalman_p"] >= entry_thresh:
        signal = "BUY"
    elif latest_k["kalman_p"] < EXIT_KALMAN_THRESHOLD or last_close < last_low10:
        signal = "EXIT"
    elif bull_regime:
        signal = "WATCH"
    else:
        signal = "BEAR_WAIT"

    kalman_series = [
        {
            "t": bar_timestamps[i],
            "raw_p": kalman_steps[i]["raw_p"],
            "kalman_p": kalman_steps[i]["kalman_p"],
        }
        for i in range(len(kalman_steps))
    ]

    return {
        "symbol": alpaca_symbol,
        "close": round(last_close, 4),
        "ema50": round(last_ema50, 4),
        "high20": round(last_high20, 4),
        "low10": round(last_low10, 4),
        "atr": round(last_atr, 4),
        "atr_pct": round(atr_pct_dec * 100.0, 2),
        "rsi2": round(last_rsi2, 1),
        "ibs": round(last_ibs, 3),
        "bull_regime": bull_regime,
        "p_raw": latest_k["raw_p"],
        "p_kalman": latest_k["kalman_p"],
        "kalman_logit": latest_k["kalman_logit"],
        "tp_price": round(tp_price, 4),
        "stop_price": round(stop_price, 4),
        "tp_pct": turnover["tp_pct"],
        "sl_pct": turnover["sl_pct"],
        "expected_edge_pct": turnover["expected_edge_pct"],
        "score_bps_per_hr": turnover["score_bps_per_hr"],
        "positive_edge": turnover["positive_edge"],
        "event_shock": shock["event_shock"],
        "unpredictability_score": shock["unpredictability_score"],
        "shock_size_scale": shock["shock_size_scale"],
        "signal": signal,
        "ensemble": last_ensemble,
        "kalman_series": kalman_series,
    }


def _normalize_alpaca_crypto_symbol(sym: str) -> str:
    """Alpaca positions sometimes return BTCUSD while orders use BTC/USD."""
    s = str(sym or "").upper().replace("-", "").replace("/", "")
    if s.endswith("USD") and len(s) > 3:
        return f"{s[:-3]}/USD"
    return sym


def run_bot(
    alpaca: common.AlpacaClient | None = None,
    alloc_pct: float | None = None,
    data_dir: Path | None = None,
    now: datetime | None = None,
    bar_fetcher: Any = None,
) -> dict[str, Any]:
    """Execute one cycle of the 24/7 Crypto Turnover + Kalman bot."""
    client = alpaca or common.AlpacaClient()
    sleeve_pct = common.get_env_float("CRYPTO_ALLOC_PCT", CRYPTO_ALLOC_PCT) if alloc_pct is None else float(alloc_pct)
    now_dt = now or datetime.now(UTC)
    now_iso = common.utc_now_iso(now_dt)
    fetcher = bar_fetcher or download_crypto_bars

    dry_run = client.is_dry_run
    mode_label = "dry_run" if dry_run else "paper"
    print(
        f"=== Crypto Turnover + Kalman Bot | Mode: {'DRY-RUN' if dry_run else 'ALPACA PAPER'} "
        f"| Sleeve: {round(sleeve_pct * 100)}% ==="
    )

    # Optional VIX context from briefing.json if available
    vix_level: float | None = None
    briefing_path = (Path(data_dir) if data_dir else common.DOCS_DATA_DIR) / "bots" / "briefing.json"
    if briefing_path.exists():
        try:
            import json

            bdata = json.loads(briefing_path.read_text(encoding="utf-8"))
            vix_val = (bdata.get("vix") or {}).get("value")
            if vix_val is not None:
                vix_level = float(vix_val)
        except (OSError, ValueError, TypeError, KeyError):
            vix_level = None

    analyses: list[dict[str, Any]] = []
    for alpaca_sym, yf_sym in CRYPTO_PAIRS:
        df = fetcher(yf_sym)
        if df is None:
            continue
        row = analyze_crypto_pair(alpaca_sym, df, vix_level=vix_level)
        if row is not None:
            analyses.append(row)

    # Rank by Capital-Turnover score descending
    analyses.sort(key=lambda r: float(r["score_bps_per_hr"]), reverse=True)

    trace_entries: list[dict[str, Any]] = []
    actions_taken: list[str] = []
    crypto_held = common.is_crypto_trades_held()

    if not dry_run and crypto_held:
        print("[CRYPTO HOLD] HOLD_CRYPTO_TRADES=true; holding existing crypto positions and skipping all crypto buys/sells.")
        trace_entries.append(
            quant_engine.make_trace_entry(
                bot=BOT_ID,
                symbol="CRYPTO",
                action="CRYPTO_HOLD",
                score_bps_per_hr=0.0,
                p_kalman=0.5,
                reason="HOLD_CRYPTO_TRADES=true; holding all crypto positions (no buys or sells)",
                timestamp=now_iso,
            )
        )
    elif not dry_run:
        account = client.get_account()
        positions = client.get_positions()
        orders = client.get_orders(status="all", limit=500, direction="desc")

        # Normalize crypto symbols in positions/orders so BTCUSD and BTC/USD match
        norm_positions = []
        for pos in positions:
            p_copy = dict(pos)
            p_copy["symbol"] = _normalize_alpaca_crypto_symbol(pos.get("symbol", ""))
            norm_positions.append(p_copy)

        norm_orders = []
        for ord_row in orders:
            o_copy = dict(ord_row)
            o_copy["symbol"] = _normalize_alpaca_crypto_symbol(ord_row.get("symbol", ""))
            norm_orders.append(o_copy)

        owned_by_sym = common.compute_bot_owned_shares(
            orders=norm_orders,
            positions=norm_positions,
            bot_prefix=BOT_PREFIX,
            legacy_fallback_for_donchian=False,
        )
        pending_buy_syms = {
            o["symbol"]
            for o in norm_orders
            if o.get("side") == "buy"
            and o.get("status") in {"new", "accepted", "pending_new", "partially_filled"}
            and common.parse_bot_from_client_order_id(o.get("client_order_id")) == BOT_ID
        }

        equity = float(account.get("equity", 0.0) or 0.0)
        cash = float(account.get("cash", 0.0) or 0.0)
        sleeve_target = max(0.0, equity * sleeve_pct)

        # Compute current market value held by this bot
        price_by_sym = {r["symbol"]: r["close"] for r in analyses}
        bot_deployed = sum(
            qty * price_by_sym.get(sym, 0.0) for sym, qty in owned_by_sym.items() if qty > 0
        )
        available_budget = max(0.0, min(cash * 0.98, sleeve_target - bot_deployed))
        max_slot_dollars = equity * sleeve_pct * MAX_SINGLE_POS_PCT

        # 1. Exits first (free capital for higher-ranked setups; chunk <= MAX_ORDER_NOTIONAL_DOLLARS)
        for row in analyses:
            sym = row["symbol"]
            owned_qty = owned_by_sym.get(sym, 0.0)
            if owned_qty > 0 and row["signal"] in {"EXIT", "SKIP_NEG_EDGE"}:
                ref_px = max(float(row["close"]), 1e-8)
                max_chunk_qty = MAX_ORDER_NOTIONAL_DOLLARS / ref_px
                remaining_qty = owned_qty
                chunk_idx = 0
                try:
                    while remaining_qty > 1e-6:
                        chunk_qty = common._floor_qty(min(remaining_qty, max_chunk_qty))
                        if chunk_qty <= 0.0:
                            break
                        action_tag = "exit" if chunk_idx == 0 and remaining_qty <= max_chunk_qty else f"exit{chunk_idx}"
                        cid = common.make_client_order_id(BOT_PREFIX, action_tag, sym, now=now_dt)
                        client.submit_order(
                            {
                                "symbol": sym,
                                "qty": f"{chunk_qty:.6f}",
                                "side": "sell",
                                "type": "market",
                                "time_in_force": "gtc",
                                "client_order_id": cid,
                            }
                        )
                        remaining_qty = max(0.0, remaining_qty - chunk_qty)
                        chunk_idx += 1
                    freed = owned_qty * ref_px
                    available_budget += freed
                    actions_taken.append(f"SELL {sym} ({row['signal']})")
                    trace_entries.append(
                        quant_engine.make_trace_entry(
                            bot=BOT_ID,
                            symbol=sym,
                            action="EXIT",
                            score_bps_per_hr=row["score_bps_per_hr"],
                            p_kalman=row["p_kalman"],
                            reason=(
                                f"{row['signal']} triggered; freed sleeve slot "
                                f"({chunk_idx} order{'s' if chunk_idx != 1 else ''})"
                            ),
                            timestamp=now_iso,
                        )
                    )
                except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                    print(f"[CRYPTO WARN] Exit failed for {sym}: {exc}")

        sleeve_exp_pct = (bot_deployed / equity * 100.0) if equity > 0 else 0.0
        guard = common.check_entry_guardrails(
            account,
            positions,
            BOT_ID,
            open_orders=norm_orders,
            sleeve_exposure_pct=sleeve_exp_pct,
        )
        crypto_sl_mult = max(0.4, common.get_env_float("ATR_STOP_MULT", SL_ATR_MULT))
        crypto_risk_pct = common.get_env_float("RISK_PER_TRADE_PCT", 2.5)
        reg_scale = quant_engine.compute_vix_regime_scale(vix_level)

        # 2. Entries in Capital-Turnover Rank order (gated by Guardrails)
        if not guard["allowed"]:
            print(f"[GUARDRAIL] {guard['reason']}; skipping Crypto new entries.")
            trace_entries.append(
                quant_engine.make_trace_entry(
                    bot=BOT_ID,
                    symbol="CRYPTO",
                    action=guard["action"],
                    score_bps_per_hr=0.0,
                    p_kalman=0.5,
                    reason=guard["reason"],
                    timestamp=now_iso,
                )
            )
        else:
            open_count = len(positions)
            max_open = guard["max_open_positions"]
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
                            reason=f"Negative turnover score ({row['score_bps_per_hr']:+.2f} bps/h)",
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

                if row["signal"] != "BUY":
                    continue
                if owned_by_sym.get(sym, 0.0) > 0 or sym in pending_buy_syms:
                    continue
                if max_open > 0 and open_count >= max_open:
                    trace_entries.append(
                        quant_engine.make_trace_entry(
                            bot=BOT_ID,
                            symbol=sym,
                            action="MAX_POSITIONS_CAP",
                            score_bps_per_hr=row["score_bps_per_hr"],
                            p_kalman=row["p_kalman"],
                            reason=f"Max Open Positions cap reached ({open_count}/{max_open})",
                            timestamp=now_iso,
                        )
                    )
                    break

                slot_cap = min(available_budget, max_slot_dollars, MAX_ORDER_NOTIONAL_DOLLARS)
                kelly_cap = quant_engine.compute_fractional_kelly(
                    row["p_kalman"],
                    TP_ATR_MULT / max(crypto_sl_mult, 0.5),
                    max_cap=max(sleeve_pct, 0.5),
                )
                sized = quant_engine.atr_position_size(
                    equity=equity,
                    close=float(row["close"]),
                    atr=float(row.get("atr") or float(row["close"]) * 0.02),
                    risk_per_trade_pct=crypto_risk_pct,
                    sl_atr_mult=crypto_sl_mult,
                    max_slot_dollars=slot_cap,
                    fractional=True,
                    drawdown_scale=guard["drawdown_scale"],
                    regime_scale=reg_scale,
                    shock_scale=float(row.get("shock_size_scale", 1.0)),
                    kelly_cap_pct=max(kelly_cap, 0.10),
                )
                notional = min(float(sized["notional"]), slot_cap)
                if notional < MIN_ORDER_DOLLARS:
                    trace_entries.append(
                        quant_engine.make_trace_entry(
                            bot=BOT_ID,
                            symbol=sym,
                            action="SKIP_BUDGET",
                            score_bps_per_hr=row["score_bps_per_hr"],
                            p_kalman=row["p_kalman"],
                            reason=f"{round(sleeve_pct * 100)}% crypto sleeve fully allocated",
                            timestamp=now_iso,
                        )
                    )
                    continue

                cid = common.make_client_order_id(BOT_PREFIX, "entry", sym, now=now_dt)
                try:
                    client.submit_order(
                        {
                            "symbol": sym,
                            "notional": f"{notional:.2f}",
                            "side": "buy",
                            "type": "market",
                            "time_in_force": "gtc",
                            "client_order_id": cid,
                        }
                    )
                    available_budget -= notional
                    open_count += 1
                    actions_taken.append(f"BUY {sym} (score {row['score_bps_per_hr']:+.2f} bps/h)")
                    trace_entries.append(
                        quant_engine.make_trace_entry(
                            bot=BOT_ID,
                            symbol=sym,
                            action="BUY",
                            score_bps_per_hr=row["score_bps_per_hr"],
                            p_kalman=row["p_kalman"],
                            reason=(
                                f"Ranked BUY | p_Kalman={row['p_kalman']*100:.1f}% | "
                                f"TP +{row['tp_pct']:.1f}% / SL -{row['sl_pct']:.1f}%"
                            ),
                            timestamp=now_iso,
                        )
                    )
                except (RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
                    print(f"[CRYPTO WARN] Entry failed for {sym}: {exc}")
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

    # Build public snapshot (strictly privacy-safe — no account balances/qty/fills)
    public_tickers = [
        {
            "symbol": r["symbol"],
            "close": r["close"],
            "ema50": r["ema50"],
            "atr_pct": r["atr_pct"],
            "rsi2": r["rsi2"],
            "ibs": r["ibs"],
            "p_raw": r["p_raw"],
            "p_kalman": r["p_kalman"],
            "tp_price": r["tp_price"],
            "stop_price": r["stop_price"],
            "score_bps_per_hr": r["score_bps_per_hr"],
            "expected_edge_pct": r["expected_edge_pct"],
            "positive_edge": r["positive_edge"],
            "bull_regime": r["bull_regime"],
            "signal": r["signal"],
        }
        for r in analyses
    ]

    buy_count = sum(1 for r in analyses if r["signal"] == "BUY")
    skip_count = sum(1 for r in analyses if not r["positive_edge"])
    bull_count = sum(1 for r in analyses if r["bull_regime"])

    snapshot = {
        "schema_version": common.SCHEMA_VERSION,
        "bot_id": BOT_ID,
        "bot_name": BOT_NAME,
        "updated_at": now_iso,
        "mode": mode_label,
        "allocation_pct": round(sleeve_pct * 100),
        "crypto_hold": crypto_held,
        "summary": {
            "total_tickers": len(public_tickers),
            "bull_regime_count": bull_count,
            "buy_signals": buy_count,
            "skipped_negative_edge": skip_count,
        },
        "tickers": public_tickers,
    }

    common.write_bot_snapshot(BOT_ID, snapshot, data_dir=data_dir)
    common.update_manifest(
        {
            "id": BOT_ID,
            "name": BOT_NAME,
            "type": "crypto_turnover",
            "allocation_pct": round(sleeve_pct * 100),
            "prefix": BOT_PREFIX,
            "data_file": f"data/bots/{BOT_ID}.json",
            "status": "ok",
            "last_run_at": now_iso,
        },
        data_dir=data_dir,
        updated_at=now_iso,
    )

    # Publish ranked entries, Kalman spotlight, ensemble spotlight & trace to quant_telemetry.json
    ranked_entries = [
        {
            "bot": BOT_ID,
            "symbol": r["symbol"],
            "side": "LONG",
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

    spotlight_row = analyses[0] if analyses else None
    kalman_series = spotlight_row["kalman_series"] if spotlight_row else []
    ensemble_spotlight = (
        {
            "symbol": spotlight_row["symbol"],
            "bot": BOT_ID,
            "p_kalman": spotlight_row["p_kalman"],
            **spotlight_row["ensemble"],
        }
        if spotlight_row
        else None
    )

    quant_engine.merge_and_write_quant_telemetry(
        bot_id=BOT_ID,
        ranked_entries=ranked_entries,
        kalman_series=kalman_series,
        ensemble_spotlight=ensemble_spotlight,
        trace_entries=trace_entries[:12],
        data_dir=data_dir,
        updated_at=now_iso,
    )

    if actions_taken and not dry_run:
        common.send_notification(
            f"Crypto Turnover Bot ({len(actions_taken)} trades)",
            "\n".join(actions_taken),
        )

    print(
        f"[CRYPTO DONE] Scanned {len(public_tickers)} pairs | "
        f"BUY: {buy_count} | Skipped (neg edge): {skip_count}"
    )
    return snapshot


if __name__ == "__main__":
    run_bot()
