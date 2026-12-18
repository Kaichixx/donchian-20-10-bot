"""
Walk-Forward Backtest, Parameter Sensitivity Heatmaps, Probability Calibration,
and Portfolio Correlation/Risk Evidence Engine.

Generates privacy-safe `docs/data/evidence.json` verified via `assert_public_snapshot_safe`.
Zero private keys or account dollar balances ever appear in output.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

from bot import common, quant_engine, quant_research

EVIDENCE_SYMBOLS = [
    "SPY", "QQQ", "NVDA", "AAPL", "MSFT", "META",
    "AMZN", "AVGO", "XLE", "GLD", "BTC-USD", "ETH-USD", "SOL-USD",
]

SECTOR_MAP = {
    "SPY": "Broad ETF",
    "QQQ": "Broad ETF",
    "IWM": "Broad ETF",
    "DIA": "Broad ETF",
    "TQQQ": "Leveraged ETF",
    "SOXL": "Leveraged ETF",
    "TECL": "Leveraged ETF",
    "UPRO": "Leveraged ETF",
    "XLF": "Financials",
    "XLK": "Technology",
    "XLE": "Energy",
    "XLV": "Healthcare",
    "XLI": "Industrials",
    "XLP": "Staples",
    "XLU": "Utilities",
    "XLY": "Discretionary",
    "GLD": "Commodities",
    "SLV": "Commodities",
    "TLT": "Bonds",
    "NVDA": "Semiconductors",
    "AVGO": "Semiconductors",
    "AMD": "Semiconductors",
    "TSM": "Semiconductors",
    "AAPL": "Technology",
    "MSFT": "Technology",
    "PLTR": "Technology",
    "META": "Communication",
    "GOOGL": "Communication",
    "AMZN": "Discretionary",
    "TSLA": "Discretionary",
    "COIN": "Fintech/Crypto",
    "MSTR": "Fintech/Crypto",
    "BTCUSD": "Crypto",
    "BTC-USD": "Crypto",
    "BTC/USD": "Crypto",
    "ETHUSD": "Crypto",
    "ETH-USD": "Crypto",
    "ETH/USD": "Crypto",
    "SOLUSD": "Crypto",
    "SOL-USD": "Crypto",
    "SOL/USD": "Crypto",
    "LINKUSD": "Crypto",
    "LINK/USD": "Crypto",
    "AVAXUSD": "Crypto",
    "AVAX/USD": "Crypto",
    "DOGEUSD": "Crypto",
    "DOGE/USD": "Crypto",
    "LTCUSD": "Crypto",
    "UNIUSD": "Crypto",
    "AAVEUSD": "Crypto",
}


def _download_yahoo_chart_ohlcv(
    symbol: str,
    period: str = "2y",
    interval: str = "1d",
) -> pd.DataFrame | None:
    """Fetch adjusted daily OHLCV history cleanly via Yahoo Finance v8 chart API."""
    try:
        resp = requests.get(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}",
            params={"range": period, "interval": interval},
            headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"},
            timeout=6,
        )
        if not resp.ok:
            return None
        res = ((resp.json() or {}).get("chart") or {}).get("result") or []
        if not res:
            return None
        block = res[0]
        ts = block.get("timestamp") or []
        ind = block.get("indicators") or {}
        quote = (ind.get("quote") or [{}])[0]
        adj_list = (ind.get("adjclose") or [{}])[0].get("adjclose")
        if len(ts) < 60:
            return None

        raw_close = pd.Series(quote.get("close"), dtype=float)
        adj_close = (
            pd.Series(adj_list, dtype=float)
            if adj_list is not None and len(adj_list) == len(ts)
            else raw_close
        )
        ratio = (adj_close / raw_close.replace(0.0, np.nan)).replace([np.inf, -np.inf], np.nan).fillna(1.0)

        df = pd.DataFrame(
            {
                "Open": (pd.Series(quote.get("open"), dtype=float) * ratio).to_numpy(),
                "High": (pd.Series(quote.get("high"), dtype=float) * ratio).to_numpy(),
                "Low": (pd.Series(quote.get("low"), dtype=float) * ratio).to_numpy(),
                "Close": adj_close.to_numpy(),
                "Volume": pd.Series(quote.get("volume"), dtype=float).fillna(0.0).to_numpy(),
            },
            index=pd.to_datetime(ts, unit="s", utc=True),
        )
        df = df.dropna(subset=["Open", "High", "Low", "Close"]).copy()
        df = df[~df.index.duplicated(keep="last")].sort_index()
        if len(df) < 60:
            return None
        df.attrs["source"] = "yfinance-live"
        return df
    except (requests.RequestException, ValueError, KeyError, TypeError, IndexError):
        return None


def _download_alpaca_crypto_ohlcv(symbol: str, days: int = 730) -> pd.DataFrame | None:
    """Fetch public unauthenticated daily crypto bars from Alpaca Data API."""
    pair = symbol.replace("-USD", "/USD").upper()
    start_iso = (datetime.now(UTC) - timedelta(days=days)).strftime("%Y-%m-%dT00:00:00Z")
    try:
        resp = requests.get(
            "https://data.alpaca.markets/v1beta3/crypto/us/bars",
            params={"symbols": pair, "timeframe": "1Day", "start": start_iso, "limit": 1000},
            timeout=4,
        )
        if not resp.ok:
            return None
        bars = ((resp.json() or {}).get("bars") or {}).get(pair) or []
        if len(bars) < 60:
            return None
        df = pd.DataFrame(bars)
        df.index = pd.to_datetime(df["t"], utc=True)
        work = df.rename(columns={"o": "Open", "h": "High", "l": "Low", "c": "Close", "v": "Volume"})[
            ["Open", "High", "Low", "Close", "Volume"]
        ].astype(float)
        return work[~work.index.duplicated(keep="last")].sort_index()
    except (requests.RequestException, ValueError, KeyError, TypeError, IndexError):
        return None


def _generate_synthetic_ohlcv(symbol: str, n_bars: int = 504) -> pd.DataFrame:
    """Deterministic multi-regime OHLCV bars used strictly when external HTTPS is blocked offline."""
    import zlib

    seed = zlib.crc32(symbol.encode("utf-8"))
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range(end=datetime.now(UTC).date(), periods=n_bars, tz="UTC")
    base_vol = 0.028 if "-USD" in symbol else 0.015
    drift = 0.00045 if symbol in ("SPY", "QQQ", "NVDA", "BTC-USD", "GLD") else 0.0003
    rets = rng.normal(drift, base_vol, size=n_bars)
    # Inject realistic trend waves and short mean-reverting pullbacks so both sleeves generate trades
    wave = 0.0012 * np.sin(np.arange(n_bars) / 19.0 + (seed % 7))
    closes = 100.0 * np.exp(np.cumsum(rets + wave))
    opens = closes * (1.0 + rng.normal(0.0, base_vol * 0.35, size=n_bars))
    spread = np.abs(rng.normal(base_vol * 0.85, base_vol * 0.3, size=n_bars))
    highs = np.maximum(opens, closes) * (1.0 + spread)
    lows = np.minimum(opens, closes) * (1.0 - spread * 0.9)
    vols = rng.integers(800_000, 12_000_000, size=n_bars).astype(float)
    return pd.DataFrame(
        {"Open": opens, "High": highs, "Low": lows, "Close": closes, "Volume": vols},
        index=dates,
    )


def download_history_ohlcv(
    symbol: str,
    period: str = "2y",
    interval: str = "1d",
    allow_synthetic: bool = False,
) -> pd.DataFrame | None:
    """Fetch OHLCV history via Yahoo Chart API, falling back to Alpaca crypto / optional synthetic offline bars."""
    df = _download_yahoo_chart_ohlcv(symbol, period=period, interval=interval)
    if df is not None and len(df) >= 60:
        return df
    if "-USD" in symbol:
        crypto_df = _download_alpaca_crypto_ohlcv(symbol)
        if crypto_df is not None:
            crypto_df.attrs["source"] = "alpaca-crypto"
            return crypto_df
    if allow_synthetic:
        syn_df = _generate_synthetic_ohlcv(symbol)
        syn_df.attrs["source"] = "synthetic-offline"
        return syn_df
    return None


def _compute_atr_series(df: pd.DataFrame, period: int = 14) -> pd.Series:
    tr = pd.concat(
        [
            df["High"] - df["Low"],
            (df["High"] - df["Close"].shift(1)).abs(),
            (df["Low"] - df["Close"].shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)
    return tr.ewm(alpha=1.0 / max(2, int(period)), adjust=False).mean()


def _simulate_sleeve_on_basket(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
    mode: str,
    params: dict[str, Any],
    cost_bps_one_way: float = 10.0,
    risk_per_trade_pct: float = 1.0,
    sl_atr_mult: float = 2.5,
) -> dict[str, Any]:
    """
    Deterministic multi-asset daily portfolio backtest indexed to 100.0 NAV.
    Respects chronological open-close causality, ATR stop exits, fees & slippage.
    """
    active_syms = [s for s in symbols if s in bars_by_sym and len(bars_by_sym[s]) >= 60]
    if not active_syms:
        return {"dates": [], "nav": [], "daily_returns": [], "trades_r": [], "metrics": quant_engine.compute_performance_metrics([])}

    # Build aligned date union sorted
    all_dates = sorted({dt for s in active_syms for dt in bars_by_sym[s].index})
    if len(all_dates) < 40:
        return {"dates": [], "nav": [], "daily_returns": [], "trades_r": [], "metrics": quant_engine.compute_performance_metrics([])}

    # Precompute indicators per symbol
    ind: dict[str, pd.DataFrame] = {}
    for sym in active_syms:
        df = bars_by_sym[sym].copy()
        close = df["Close"].astype(float)
        high = df["High"].astype(float)
        low = df["Low"].astype(float)
        atr = _compute_atr_series(df, 14)

        w = pd.DataFrame({"Close": close, "High": high, "Low": low, "ATR": atr}, index=df.index)
        w["SMA200"] = close.rolling(min(200, max(40, len(close) // 3)), min_periods=20).mean()
        if mode == "donchian":
            e_len = int(params.get("entry_len", 20))
            x_len = int(params.get("exit_len", 10))
            w["HiN"] = high.rolling(e_len, min_periods=e_len).max().shift(1)
            w["LoN"] = low.rolling(x_len, min_periods=x_len).min().shift(1)
            w["Buy"] = (close > w["SMA200"]) & (close > w["HiN"])
            w["Exit"] = close < w["LoN"]
        elif mode == "mean_reversion":
            rsi_len = 2
            sma_exit = int(params.get("sma_exit", 5))
            rsi_thresh = float(params.get("rsi_thresh", 10.0))
            delta = close.diff()
            gain = delta.clip(lower=0.0).ewm(alpha=1.0 / rsi_len, adjust=False, min_periods=2).mean()
            loss = (-delta).clip(lower=0.0).ewm(alpha=1.0 / rsi_len, adjust=False, min_periods=2).mean()
            rs = gain / loss.replace(0.0, np.nan)
            rsi = (100.0 - (100.0 / (1.0 + rs))).where(loss != 0.0, 100.0).fillna(50.0)
            bar_rng = (high - low).replace(0.0, np.nan)
            ibs = ((close - low) / bar_rng).clip(0.0, 1.0).fillna(0.5)
            w["SMA_X"] = close.rolling(sma_exit, min_periods=sma_exit).mean()
            w["Exit"] = (rsi > 70.0) | (close > w["SMA_X"])
            w["Buy"] = (close > w["SMA200"]) & (~w["Exit"]) & ((rsi < rsi_thresh) | (ibs < 0.2))
        else:  # crypto_turnover (50 EMA + momentum breakout + ATR stop)
            w["EMA50"] = close.ewm(span=int(params.get("ema_len", 50)), adjust=False).mean()
            w["HiN"] = high.rolling(20, min_periods=10).max().shift(1)
            w["LoN"] = low.rolling(10, min_periods=5).min().shift(1)
            w["Buy"] = (close > w["EMA50"]) & (close > w["HiN"] * 0.995)
            w["Exit"] = (close < w["EMA50"]) | (close < w["LoN"])
        ind[sym] = w

    cost_dec = float(cost_bps_one_way) / 10_000.0
    max_slot_frac = 0.28
    nav = 100.0
    # positions[sym] = {shares, entry_px, stop_px, init_risk_per_sh}
    open_pos: dict[str, dict[str, float]] = {}
    nav_series: list[float] = []
    date_strs: list[str] = []
    daily_returns: list[float] = []
    trades_r: list[float] = []
    last_px_map: dict[str, float] = {}

    for i, dt in enumerate(all_dates):
        prev_nav = nav
        if i > 0:
            # Mark-to-market daily return and check stops/exits at current close/low
            pnl_day = 0.0
            for sym, pos in list(open_pos.items()):
                df_s = ind[sym]
                if dt not in df_s.index:
                    continue
                row = df_s.loc[dt]
                c_px = float(row["Close"])
                lo_px = float(row["Low"])
                old_px = last_px_map.get(sym, pos["entry_px"])

                stopped = lo_px <= pos["stop_px"]
                exit_sig = bool(row["Exit"]) if not pd.isna(row["Exit"]) else False
                if stopped or exit_sig:
                    fill_exit = min(pos["stop_px"], c_px) if stopped else c_px
                    fill_exit_net = fill_exit * (1.0 - cost_dec)
                    pnl_day += pos["shares"] * (fill_exit_net - old_px)
                    r_mult = (fill_exit_net - pos["entry_px"]) / max(pos["init_risk"], 1e-6)
                    trades_r.append(round(r_mult, 3))
                    open_pos.pop(sym, None)
                    last_px_map[sym] = c_px
                else:
                    pnl_day += pos["shares"] * (c_px - old_px)
                    last_px_map[sym] = c_px
            nav = max(1.0, prev_nav + pnl_day)

        # Open new signals at close
        for sym in active_syms:
            df_s = ind[sym]
            if dt not in df_s.index:
                continue
            row = df_s.loc[dt]
            c_px = float(row["Close"])
            last_px_map[sym] = c_px
            atr_val = float(row["ATR"]) if not pd.isna(row["ATR"]) else c_px * 0.02
            if sym in open_pos:
                continue
            if bool(row["Buy"]) if not pd.isna(row["Buy"]) else False:
                invested = sum(p["shares"] * last_px_map.get(s, p["entry_px"]) for s, p in open_pos.items())
                if invested >= nav * 1.1:
                    continue
                risk_usd = nav * (risk_per_trade_pct / 100.0)
                stop_dist = max(sl_atr_mult * atr_val, c_px * 0.005)
                sh_risk = risk_usd / stop_dist
                sh_slot = (nav * max_slot_frac) / max(c_px, 0.01)
                shares = min(sh_risk, sh_slot)
                if shares * c_px <= 1.0:
                    continue
                entry_net = c_px * (1.0 + cost_dec)
                nav -= shares * c_px * cost_dec
                open_pos[sym] = {
                    "shares": shares,
                    "entry_px": entry_net,
                    "stop_px": max(0.01, c_px - stop_dist),
                    "init_risk": stop_dist,
                }

        nav_series.append(round(nav, 2))
        date_strs.append(str(dt.date()) if hasattr(dt, "date") else str(dt)[:10])
        if i > 0:
            daily_returns.append((nav / max(prev_nav, 1e-6)) - 1.0)

    metrics = quant_engine.compute_performance_metrics(daily_returns, trades_r)
    var_info = quant_engine.compute_historical_var_cvar(daily_returns, alpha=0.05)
    metrics["var_95_pct"] = var_info["var_pct"]
    metrics["cvar_95_pct"] = var_info["cvar_pct"]

    return {
        "dates": date_strs,
        "nav": nav_series,
        "daily_returns": daily_returns,
        "trades_r": trades_r,
        "metrics": metrics,
    }


def _downsample_curve(dates: list[str], navs: list[float], max_points: int = 160) -> list[dict[str, Any]]:
    n = min(len(dates), len(navs))
    if n == 0:
        return []
    if n <= max_points:
        return [{"t": dates[i], "nav": round(float(navs[i]), 2)} for i in range(n)]
    idxs = sorted({round(i * (n - 1) / (max_points - 1)) for i in range(max_points)})
    return [{"t": dates[i], "nav": round(float(navs[i]), 2)} for i in idxs]


def _benchmark_curve(df: pd.DataFrame | None) -> dict[str, Any]:
    if df is None or len(df) < 5:
        return {"nav_curve": [], "metrics": quant_engine.compute_performance_metrics([])}
    close = df["Close"].astype(float)
    rets = close.pct_change().dropna().to_numpy(dtype=float)
    norm = (close / float(close.iloc[0])) * 100.0
    dates = [str(d.date()) if hasattr(d, "date") else str(d)[:10] for d in close.index]
    metrics = quant_engine.compute_performance_metrics(rets)
    var_info = quant_engine.compute_historical_var_cvar(rets)
    metrics["var_95_pct"] = var_info["var_pct"]
    metrics["cvar_95_pct"] = var_info["cvar_pct"]
    return {
        "nav_curve": _downsample_curve(dates, norm.tolist()),
        "metrics": metrics,
        "daily_returns": rets.tolist(),
    }


def build_donchian_heatmap(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
) -> dict[str, Any]:
    """Run parameter sensitivity grid across entry [10..40] x exit [5..20] (20 trials) with CSCV PBO."""
    entry_grid = [10, 15, 20, 30, 40]
    exit_grid = [5, 10, 15, 20]
    cells: list[dict[str, Any]] = []
    trial_rets: list[list[float]] = []
    n_trials = len(entry_grid) * len(exit_grid)

    for e_len in entry_grid:
        for x_len in exit_grid:
            res = _simulate_sleeve_on_basket(
                bars_by_sym,
                symbols,
                mode="donchian",
                params={"entry_len": e_len, "exit_len": x_len},
            )
            trial_rets.append(res["daily_returns"])
            m = quant_engine.compute_performance_metrics(
                res["daily_returns"], res["trades_r"], n_trials=n_trials
            )
            cells.append(
                {
                    "row": f"E{e_len}",
                    "col": f"X{x_len}",
                    "entry_len": e_len,
                    "exit_len": x_len,
                    "sharpe": m["sharpe"],
                    "deflated_sharpe": m["deflated_sharpe"],
                    "total_return_pct": m["total_return_pct"],
                    "max_drawdown_pct": m["max_drawdown_pct"],
                    "n_trades": m["n_trades"],
                }
            )
    min_t = min((len(r) for r in trial_rets if r), default=0)
    pbo = (
        quant_research.compute_cscv_pbo(np.column_stack([r[-min_t:] for r in trial_rets]))
        if min_t >= 32 and len(trial_rets) >= 2
        else {"pbo_pct": 50.0, "n_splits": 0, "n_trials": n_trials, "overfit_risk": "UNKNOWN"}
    )
    return {
        "strategy": "donchian",
        "rows": [f"E{e}" for e in entry_grid],
        "cols": [f"X{x}" for x in exit_grid],
        "n_trials": n_trials,
        "pbo": pbo,
        "cells": cells,
    }


def build_meanrev_heatmap(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
) -> dict[str, Any]:
    """Run parameter sensitivity grid across RSI thresh [5..20] x SMA exit [3..10] (16 trials) with CSCV PBO."""
    rsi_grid = [5, 10, 15, 20]
    sma_grid = [3, 5, 7, 10]
    cells: list[dict[str, Any]] = []
    trial_rets: list[list[float]] = []
    n_trials = len(rsi_grid) * len(sma_grid)

    for r_t in rsi_grid:
        for s_x in sma_grid:
            res = _simulate_sleeve_on_basket(
                bars_by_sym,
                symbols,
                mode="mean_reversion",
                params={"rsi_thresh": r_t, "sma_exit": s_x},
                sl_atr_mult=2.5,
            )
            trial_rets.append(res["daily_returns"])
            m = quant_engine.compute_performance_metrics(
                res["daily_returns"], res["trades_r"], n_trials=n_trials
            )
            cells.append(
                {
                    "row": f"RSI<{r_t}",
                    "col": f"SMA{s_x}",
                    "rsi_thresh": r_t,
                    "sma_exit": s_x,
                    "sharpe": m["sharpe"],
                    "deflated_sharpe": m["deflated_sharpe"],
                    "total_return_pct": m["total_return_pct"],
                    "max_drawdown_pct": m["max_drawdown_pct"],
                    "n_trades": m["n_trades"],
                }
            )
    min_t = min((len(r) for r in trial_rets if r), default=0)
    pbo = (
        quant_research.compute_cscv_pbo(np.column_stack([r[-min_t:] for r in trial_rets]))
        if min_t >= 32 and len(trial_rets) >= 2
        else {"pbo_pct": 50.0, "n_splits": 0, "n_trials": n_trials, "overfit_risk": "UNKNOWN"}
    )
    return {
        "strategy": "mean_reversion",
        "rows": [f"RSI<{r}" for r in rsi_grid],
        "cols": [f"SMA{s}" for s in sma_grid],
        "n_trials": n_trials,
        "pbo": pbo,
        "cells": cells,
    }


def run_walk_forward(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
    mode: str = "donchian",
    train_bars: int = 180,
    test_bars: int = 90,
) -> list[dict[str, Any]]:
    """Rolling train -> strictly out-of-sample test walk-forward splits."""
    equity_syms = [s for s in symbols if s in bars_by_sym]
    if not equity_syms:
        return []
    common_dates = sorted({dt for s in equity_syms for dt in bars_by_sym[s].index})
    if len(common_dates) < train_bars + test_bars:
        train_bars = max(70, len(common_dates) // 2)
        test_bars = max(35, (len(common_dates) - train_bars) // 2)
        if len(common_dates) < train_bars + test_bars:
            return []

    param_grid = (
        [{"entry_len": e, "exit_len": x} for e in (15, 20, 30) for x in (5, 10)]
        if mode == "donchian"
        else [{"rsi_thresh": r, "sma_exit": s} for r in (10, 15) for s in (3, 5)]
    )

    windows: list[dict[str, Any]] = []
    start_idx = 0
    win_num = 1
    while start_idx + train_bars + test_bars <= len(common_dates):
        train_end_dt = common_dates[start_idx + train_bars - 1]
        test_start_dt = common_dates[start_idx + train_bars]
        test_end_dt = common_dates[start_idx + train_bars + test_bars - 1]
        train_start_dt = common_dates[start_idx]

        train_slice = {
            s: bars_by_sym[s][(bars_by_sym[s].index >= train_start_dt) & (bars_by_sym[s].index <= train_end_dt)]
            for s in equity_syms
        }
        # Include lookback before test_start so indicators are populated on day 1 of test
        test_lookback = common_dates[max(0, start_idx + train_bars - 60)]
        test_slice = {
            s: bars_by_sym[s][(bars_by_sym[s].index >= test_lookback) & (bars_by_sym[s].index <= test_end_dt)]
            for s in equity_syms
        }

        best_p = param_grid[0]
        best_sr = -999.0
        for cand in param_grid:
            tr_res = _simulate_sleeve_on_basket(train_slice, equity_syms, mode=mode, params=cand)
            sr = float(tr_res["metrics"]["sharpe"])
            if sr > best_sr:
                best_sr = sr
                best_p = cand

        oos_res = _simulate_sleeve_on_basket(test_slice, equity_syms, mode=mode, params=best_p)
        oos_m = oos_res["metrics"]
        p_label = (
            f"E{best_p['entry_len']}/X{best_p['exit_len']}"
            if mode == "donchian"
            else f"RSI<{best_p['rsi_thresh']}/SMA{best_p['sma_exit']}"
        )
        windows.append(
            {
                "window": win_num,
                "test_start": str(test_start_dt.date())[:10],
                "test_end": str(test_end_dt.date())[:10],
                "selected": p_label,
                "train_sharpe": round(best_sr, 3),
                "test_sharpe": oos_m["sharpe"],
                "test_return_pct": oos_m["total_return_pct"],
                "test_max_dd_pct": oos_m["max_drawdown_pct"],
                "test_win_rate_pct": oos_m["win_rate_pct"],
            }
        )
        win_num += 1
        start_idx += test_bars

    return windows


def evaluate_calibration(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
    horizon_bars: int = 5,
) -> dict[str, Any]:
    """
    Evaluate 6-factor ensemble raw p, Kalman smoothed p, and OOS Platt-calibrated p
    against 5-bar forward return signs (`y = 1 if ret > 0 else 0`).
    """
    raw_probs_all: list[float] = []
    kalman_probs_all: list[float] = []
    outcomes_all: list[int] = []
    mle_fit = {"q": 0.06, "r": 0.30, "log_likelihood": 0.0}

    eval_syms = [s for s in symbols if s in bars_by_sym][:5]
    for idx_s, sym in enumerate(eval_syms):
        df = bars_by_sym[sym]
        if len(df) < 80:
            continue
        close = df["Close"].astype(float)
        high = df["High"].astype(float)
        low = df["Low"].astype(float)
        sma200 = close.rolling(min(200, len(close) // 2), min_periods=20).mean()
        hi20 = high.rolling(20, min_periods=10).max().shift(1)
        atr = _compute_atr_series(df, 14)

        delta = close.diff()
        gain = delta.clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
        loss = (-delta).clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
        rs = gain / loss.replace(0.0, np.nan)
        rsi2 = (100.0 - 100.0 / (1.0 + rs)).where(loss != 0.0, 100.0).fillna(50.0)
        rng = (high - low).replace(0.0, np.nan)
        ibs = ((close - low) / rng).clip(0.0, 1.0).fillna(0.5)

        mode = "crypto" if "-USD" in sym else "trend"
        sym_raw: list[float] = []
        sym_y: list[int] = []
        for idx in range(45, len(df) - horizon_bars):
            c_v = float(close.iloc[idx])
            s200 = float(sma200.iloc[idx]) if not pd.isna(sma200.iloc[idx]) else c_v
            h20 = float(hi20.iloc[idx]) if not pd.isna(hi20.iloc[idx]) else c_v
            a_v = float(atr.iloc[idx]) if not pd.isna(atr.iloc[idx]) else c_v * 0.02
            if c_v <= 0 or h20 <= 0 or s200 <= 0:
                continue
            ens = quant_engine.compute_factor_ensemble(
                ref_distance_pct=(c_v - h20) / h20 * 100.0,
                trend_distance_pct=(c_v - s200) / s200 * 100.0,
                rsi2=float(rsi2.iloc[idx]),
                ibs=float(ibs.iloc[idx]),
                atr_pct=(a_v / c_v) * 100.0,
                mode=mode,
            )
            fut_ret = (float(close.iloc[idx + horizon_bars]) - c_v) / c_v
            sym_raw.append(ens["p_up"])
            sym_y.append(1 if fut_ret > 0.0 else 0)

        if len(sym_raw) >= 20:
            if idx_s == 0:
                half = len(sym_raw) // 2
                mle_fit = quant_engine.tune_kalman_qr_mle(sym_raw[:half])
            k_steps = quant_engine.kalman_filter_logit(
                sym_raw,
                process_var=mle_fit["q"],
                measurement_var=mle_fit["r"],
            )
            raw_probs_all.extend(sym_raw)
            kalman_probs_all.extend([k["kalman_p"] for k in k_steps])
            outcomes_all.extend(sym_y)

    if len(raw_probs_all) < 20:
        return {
            "sample_count": 0,
            "oos_count": 0,
            "raw_brier": 0.25,
            "kalman_brier": 0.25,
            "platt_brier": 0.25,
            "raw_log_loss": 0.693,
            "kalman_log_loss": 0.693,
            "platt_log_loss": 0.693,
            "base_rate": 0.5,
            "platt_params": {"a": 1.0, "b": 0.0},
            "kalman_mle": mle_fit,
            "reliability_raw": [],
            "reliability_kalman": [],
            "reliability_platt": [],
        }

    split = max(10, int(len(raw_probs_all) * 0.6))
    fit_k = kalman_probs_all[:split]
    fit_y = outcomes_all[:split]
    oos_raw = raw_probs_all[split:]
    oos_k = kalman_probs_all[split:]
    oos_y = outcomes_all[split:]

    platt = quant_engine.fit_platt_scaling(fit_k, fit_y)
    oos_platt = [quant_engine.apply_platt_scaling(p, platt["a"], platt["b"]) for p in oos_k]

    return {
        "sample_count": len(raw_probs_all),
        "oos_count": len(oos_y),
        "base_rate": round(float(np.mean(oos_y)), 4),
        "raw_brier": quant_engine.brier_score(oos_raw, oos_y),
        "kalman_brier": quant_engine.brier_score(oos_k, oos_y),
        "platt_brier": quant_engine.brier_score(oos_platt, oos_y),
        "raw_log_loss": quant_engine.log_loss_score(oos_raw, oos_y),
        "kalman_log_loss": quant_engine.log_loss_score(oos_k, oos_y),
        "platt_log_loss": quant_engine.log_loss_score(oos_platt, oos_y),
        "platt_params": platt,
        "kalman_mle": mle_fit,
        "reliability_raw": quant_engine.reliability_buckets(oos_raw, oos_y, n_buckets=8),
        "reliability_kalman": quant_engine.reliability_buckets(oos_k, oos_y, n_buckets=8),
        "reliability_platt": quant_engine.reliability_buckets(oos_platt, oos_y, n_buckets=8),
    }


def _build_aligned_baseline_comparison(
    base_dates: list[str],
    base_rets: list[float],
    target_dates: list[str],
    target_res: dict[str, Any],
) -> dict[str, Any]:
    ret_map = {str(d)[:10]: float(r) for d, r in zip(base_dates[1:], base_rets, strict=False)}
    aligned_base = [ret_map.get(str(d)[:10], 0.0) for d in target_dates[1:]]
    base_m = quant_engine.compute_performance_metrics(aligned_base)
    targ_m = target_res.get("metrics") or quant_engine.compute_performance_metrics([])
    sr_diff = round(float(targ_m.get("sharpe", 0.0)) - float(base_m.get("sharpe", 0.0)), 3)
    dd_red = round(float(base_m.get("max_drawdown_pct", 0.0)) - float(targ_m.get("max_drawdown_pct", 0.0)), 2)
    verdict = "READY TO PROMOTE" if (sr_diff >= 0.05 or (dd_red >= 1.0 and sr_diff >= -0.05)) else "SHADOW ONLY"
    return {
        "baseline_metrics": base_m,
        "tsmom_metrics": targ_m,
        "sharpe_diff": sr_diff,
        "max_dd_reduction_pct": dd_red,
        "verdict": verdict,
    }


def _annotate_research_papers(
    *,
    hrp_res: dict[str, Any],
    tsmom_cmp: dict[str, Any],
    gmm_res: dict[str, Any],
    meta_res: dict[str, Any],
    don_pbo: dict[str, Any],
) -> list[dict[str, Any]]:
    meta_models = meta_res.get("models") or {}
    raw_b = (meta_models.get("raw_logit") or {}).get("brier", 0.25)
    meta_b = (meta_models.get("meta_label") or {}).get("brier", 0.25)

    status_map = {
        "jane_street_meta": {
            "verdict": meta_res.get("verdict", "SHADOW ONLY"),
            "proof": f"Purged OOS Brier {meta_b:.4f} vs raw {raw_b:.4f} (Utility {(meta_models.get('meta_label') or {}).get('js_utility', 0.0):+.1f})",
        },
        "lopez_hrp": {
            "verdict": (hrp_res.get("delta") or {}).get("verdict", "SHADOW ONLY"),
            "proof": f"HRP Sharpe {(hrp_res.get('hrp_metrics') or {}).get('sharpe', 0.0):.2f} vs 1/N {(hrp_res.get('ew_metrics') or {}).get('sharpe', 0.0):.2f} | Vol {hrp_res.get('hrp_vol_ann_pct', 0.0):.1f}% vs {hrp_res.get('ew_vol_ann_pct', 0.0):.1f}%",
        },
        "lopez_meta_pbo": {
            "verdict": "ACTIVE DIAGNOSTIC",
            "proof": f"Donchian Grid PBO={don_pbo.get('pbo_pct', 50.0)}% ({don_pbo.get('overfit_risk', 'UNKNOWN')}) across {don_pbo.get('n_splits', 0)} CSCV splits",
        },
        "aqr_tsmom": {
            "verdict": tsmom_cmp.get("verdict", "SHADOW ONLY"),
            "proof": f"TSMOM Sharpe {(tsmom_cmp.get('tsmom_metrics') or {}).get('sharpe', 0.0):.2f} vs Donchian {(tsmom_cmp.get('baseline_metrics') or {}).get('sharpe', 0.0):.2f} | MaxDD {(tsmom_cmp.get('tsmom_metrics') or {}).get('max_drawdown_pct', 0.0):.1f}%",
        },
        "man_ahl_vol": {
            "verdict": tsmom_cmp.get("verdict", "SHADOW ONLY"),
            "proof": f"Fast/Slow EWMA Vol-Target MaxDD {(tsmom_cmp.get('tsmom_metrics') or {}).get('max_drawdown_pct', 0.0):.1f}% vs Donchian {(tsmom_cmp.get('baseline_metrics') or {}).get('max_drawdown_pct', 0.0):.1f}%",
        },
        "two_sigma_gmm": {
            "verdict": gmm_res.get("verdict", "SHADOW ONLY"),
            "proof": f"Live Regime: {gmm_res.get('current_regime', 'Steady State')} ({gmm_res.get('current_risk_scale', 1.0):.2f}x) | OOS MaxDD {(gmm_res.get('gmm_metrics') or {}).get('max_drawdown_pct', 0.0):.1f}% vs {(gmm_res.get('baseline_metrics') or {}).get('max_drawdown_pct', 0.0):.1f}%",
        },
    }
    annotated: list[dict[str, Any]] = []
    for paper in quant_research.RESEARCH_PAPERS:
        info = status_map.get(paper["id"], {})
        annotated.append(
            {
                **paper,
                "verdict": info.get("verdict", "SHADOW ONLY"),
                "proof_summary": info.get("proof", ""),
            }
        )
    return annotated


def run_evidence_engine(
    *,
    data_dir: Path | None = None,
    downloader: Any = None,
    period: str = "2y",
) -> dict[str, Any]:
    """Build complete Backtest, Walk-Forward, Heatmap, Calibration, Risk & Quant Research Evidence JSON."""
    dl = downloader or download_history_ohlcv
    bars_by_sym: dict[str, pd.DataFrame] = {}
    for sym in EVIDENCE_SYMBOLS:
        df = dl(sym, period=period, interval="1d")
        if df is not None and len(df) >= 60:
            bars_by_sym[sym] = df

    eq_syms = [s for s in EVIDENCE_SYMBOLS if "-USD" not in s and s in bars_by_sym]
    cr_syms = [s for s in EVIDENCE_SYMBOLS if "-USD" in s and s in bars_by_sym]

    don_bt = _simulate_sleeve_on_basket(
        bars_by_sym, eq_syms, mode="donchian", params={"entry_len": 20, "exit_len": 10}
    )
    mr_bt = _simulate_sleeve_on_basket(
        bars_by_sym, eq_syms, mode="mean_reversion", params={"rsi_thresh": 10, "sma_exit": 5}, sl_atr_mult=2.5
    )
    cr_bt = _simulate_sleeve_on_basket(
        bars_by_sym, cr_syms, mode="crypto_turnover", params={"ema_len": 50}, sl_atr_mult=1.5
    )

    # Combined weighted sleeve return stream (aligned by shortest tail length)
    ret_lists = [r for r in (don_bt["daily_returns"], mr_bt["daily_returns"], cr_bt["daily_returns"]) if r]
    if ret_lists:
        min_len = min(len(r) for r in ret_lists)
        comb_rets = (
            np.mean([np.asarray(r[-min_len:], dtype=float) for r in ret_lists], axis=0)
        ).tolist()
        comb_nav = [100.0]
        for r in comb_rets:
            comb_nav.append(comb_nav[-1] * (1.0 + r))
        comb_dates = (don_bt["dates"] or mr_bt["dates"] or cr_bt["dates"])[-len(comb_nav):]
        comb_trades = don_bt["trades_r"] + mr_bt["trades_r"] + cr_bt["trades_r"]
        comb_metrics = quant_engine.compute_performance_metrics(comb_rets, comb_trades)
        comb_var = quant_engine.compute_historical_var_cvar(comb_rets)
        comb_metrics["var_95_pct"] = comb_var["var_pct"]
        comb_metrics["cvar_95_pct"] = comb_var["cvar_pct"]
    else:
        comb_rets = []
        comb_nav, comb_dates = [], []
        comb_metrics = quant_engine.compute_performance_metrics([])

    spy_bench = _benchmark_curve(bars_by_sym.get("SPY"))
    btc_bench = _benchmark_curve(bars_by_sym.get("BTC-USD"))

    # Ledoit-Wolf shrinkage correlation matrix across core basket (align by normalized date)
    corr_syms = [s for s in ["SPY", "QQQ", "NVDA", "AAPL", "MSFT", "XLE", "GLD", "BTC-USD", "ETH-USD", "SOL-USD"] if s in bars_by_sym]
    ret_cols = {}
    for s in corr_syms:
        ser = bars_by_sym[s]["Close"].pct_change().dropna().copy()
        idx_norm = pd.to_datetime(ser.index, utc=True).tz_convert(None).normalize()
        ser.index = idx_norm
        ser = ser[~ser.index.duplicated(keep="last")]
        ret_cols[s] = ser
    corr_df_full = pd.DataFrame(ret_cols).dropna(how="any")
    corr_df = corr_df_full.tail(180)
    lw_cov = quant_engine.ledoit_wolf_shrinkage_cov(corr_df)

    # Heatmaps + CSCV PBO
    don_hm = build_donchian_heatmap(bars_by_sym, eq_syms)
    mr_hm = build_meanrev_heatmap(bars_by_sym, eq_syms)

    # 4 Institutional Quant White-Paper Models (Strictly Causal OOS)
    hrp_res = quant_research.backtest_hrp_vs_equal_weight(corr_df_full)
    tsmom_res = quant_research.backtest_aqr_man_tsmom(bars_by_sym, eq_syms, long_only=True)
    tsmom_cmp = _build_aligned_baseline_comparison(don_bt["dates"], don_bt["daily_returns"], tsmom_res["dates"], tsmom_res)
    gmm_res = quant_research.run_two_sigma_regime_model(bars_by_sym, comb_dates[1:], comb_rets)
    meta_res = quant_research.evaluate_triple_barrier_meta_labeling(bars_by_sym, list(bars_by_sym.keys()))

    cal_summary = evaluate_calibration(bars_by_sym, list(bars_by_sym.keys()))
    meta_models = meta_res.get("models") or {}
    cal_summary["meta_brier"] = (meta_models.get("meta_label") or {}).get("brier")
    cal_summary["meta_log_loss"] = (meta_models.get("meta_label") or {}).get("log_loss")
    cal_summary["reliability_meta"] = meta_res.get("reliability_meta", [])
    cal_summary["triple_barrier_models"] = meta_models
    cal_summary["triple_barrier_oos_events"] = meta_res.get("oos_events", 0)
    cal_summary["embargo_bars"] = meta_res.get("embargo_bars", 10)

    side_by_side = [
        {
            "domain": "Portfolio Allocation",
            "baseline_name": "1/N Equal Weight",
            "baseline_sharpe": hrp_res["ew_metrics"]["sharpe"],
            "baseline_dd_pct": hrp_res["ew_metrics"]["max_drawdown_pct"],
            "baseline_ret_pct": hrp_res["ew_metrics"]["total_return_pct"],
            "research_name": "HRP (López de Prado)",
            "research_sharpe": hrp_res["hrp_metrics"]["sharpe"],
            "research_dd_pct": hrp_res["hrp_metrics"]["max_drawdown_pct"],
            "research_ret_pct": hrp_res["hrp_metrics"]["total_return_pct"],
            "verdict": hrp_res["delta"]["verdict"],
        },
        {
            "domain": "Trend / Vol Sleeve",
            "baseline_name": "Donchian 20/10 Binary",
            "baseline_sharpe": tsmom_cmp["baseline_metrics"]["sharpe"],
            "baseline_dd_pct": tsmom_cmp["baseline_metrics"]["max_drawdown_pct"],
            "baseline_ret_pct": tsmom_cmp["baseline_metrics"]["total_return_pct"],
            "research_name": "AQR TSMOM + Man AHL Vol",
            "research_sharpe": tsmom_cmp["tsmom_metrics"]["sharpe"],
            "research_dd_pct": tsmom_cmp["tsmom_metrics"]["max_drawdown_pct"],
            "research_ret_pct": tsmom_cmp["tsmom_metrics"]["total_return_pct"],
            "verdict": tsmom_cmp["verdict"],
        },
        {
            "domain": "Macro Risk Overlay",
            "baseline_name": "Combined Static Exposure",
            "baseline_sharpe": gmm_res["baseline_metrics"]["sharpe"],
            "baseline_dd_pct": gmm_res["baseline_metrics"]["max_drawdown_pct"],
            "baseline_ret_pct": gmm_res["baseline_metrics"]["total_return_pct"],
            "research_name": "Two Sigma 4-State GMM",
            "research_sharpe": gmm_res["gmm_metrics"]["sharpe"],
            "research_dd_pct": gmm_res["gmm_metrics"]["max_drawdown_pct"],
            "research_ret_pct": gmm_res["gmm_metrics"]["total_return_pct"],
            "verdict": gmm_res["verdict"],
        },
        {
            "domain": "Entry Gate & Prob p",
            "baseline_name": f"Hand-Tuned 6F (Brier {(meta_models.get('raw_logit') or {}).get('brier', 0.25):.3f})",
            "baseline_sharpe": (meta_models.get("raw_logit") or {}).get("trade_sharpe", 0.0),
            "baseline_dd_pct": (meta_models.get("raw_logit") or {}).get("max_dd_pct", 0.0),
            "baseline_ret_pct": (meta_models.get("raw_logit") or {}).get("js_utility", 0.0),
            "research_name": f"Purged Meta-Label (Brier {(meta_models.get('meta_label') or {}).get('brier', 0.25):.3f})",
            "research_sharpe": (meta_models.get("meta_label") or {}).get("trade_sharpe", 0.0),
            "research_dd_pct": (meta_models.get("meta_label") or {}).get("max_dd_pct", 0.0),
            "research_ret_pct": (meta_models.get("meta_label") or {}).get("js_utility", 0.0),
            "verdict": meta_res.get("verdict", "SHADOW ONLY"),
            "metric_unit": "util",
        },
    ]

    papers_annotated = _annotate_research_papers(
        hrp_res=hrp_res,
        tsmom_cmp=tsmom_cmp,
        gmm_res=gmm_res,
        meta_res=meta_res,
        don_pbo=don_hm.get("pbo") or {},
    )

    sources = {str((df.attrs or {}).get("source") or "yfinance-live") for df in bars_by_sym.values()}
    if sources == {"yfinance-live"}:
        data_source = "yfinance-live"
    elif "synthetic-offline" in sources and "alpaca-crypto" in sources:
        data_source = "alpaca-crypto+synthetic-equities"
    elif sources == {"synthetic-offline"}:
        data_source = "synthetic-offline"
    else:
        data_source = "+".join(sorted(sources)) if sources else "none"

    now_iso = common.utc_now_iso()
    payload = {
        "schema_version": common.SCHEMA_VERSION,
        "updated_at": now_iso,
        "period": period,
        "data_source": data_source,
        "sleeves": {
            "donchian": {
                "label": "Donchian 20/10 Trend",
                "nav_curve": _downsample_curve(don_bt["dates"], don_bt["nav"]),
                "metrics": don_bt["metrics"],
            },
            "mean_reversion": {
                "label": "Connors RSI(2) + IBS",
                "nav_curve": _downsample_curve(mr_bt["dates"], mr_bt["nav"]),
                "metrics": mr_bt["metrics"],
            },
            "crypto_turnover": {
                "label": "Crypto Turnover",
                "nav_curve": _downsample_curve(cr_bt["dates"], cr_bt["nav"]),
                "metrics": cr_bt["metrics"],
            },
            "combined": {
                "label": "Combined Multi-Sleeve",
                "nav_curve": _downsample_curve(comb_dates, comb_nav),
                "metrics": comb_metrics,
            },
        },
        "benchmarks": {
            "spy_bh": {
                "label": "SPY Buy & Hold",
                "nav_curve": spy_bench["nav_curve"],
                "metrics": spy_bench["metrics"],
            },
            "btc_bh": {
                "label": "BTC Buy & Hold",
                "nav_curve": btc_bench["nav_curve"],
                "metrics": btc_bench["metrics"],
            },
        },
        "heatmaps": {
            "donchian": don_hm,
            "mean_reversion": mr_hm,
        },
        "walk_forward": {
            "donchian": run_walk_forward(bars_by_sym, eq_syms, mode="donchian"),
            "mean_reversion": run_walk_forward(bars_by_sym, eq_syms, mode="mean_reversion"),
        },
        "calibration": cal_summary,
        "portfolio_risk": {
            "correlation": lw_cov,
            "sector_map": SECTOR_MAP,
        },
        "research_lab": {
            "papers": papers_annotated,
            "side_by_side": side_by_side,
            "hrp": hrp_res,
            "tsmom": {
                "nav_curve": tsmom_res["nav_curve"],
                "latest_signals": tsmom_res["latest_signals"],
                **tsmom_cmp,
            },
            "gmm_regime": gmm_res,
            "meta_labeling": meta_res,
            "overfitting_pbo": {
                "donchian": don_hm.get("pbo") or {},
                "mean_reversion": mr_hm.get("pbo") or {},
            },
        },
    }

    common.assert_public_snapshot_safe(payload)
    base_dir = Path(data_dir) if data_dir is not None else common.DOCS_DATA_DIR
    out_path = base_dir / "evidence.json"
    common._atomic_write_json(out_path, payload)
    print(f"[EVIDENCE] Wrote {out_path} ({len(bars_by_sym)} assets analyzed)")
    return payload


def main() -> None:
    run_evidence_engine()


if __name__ == "__main__":
    main()
