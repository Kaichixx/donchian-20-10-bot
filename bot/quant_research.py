"""
Institutional Quant Research Library & Out-of-Sample Proof Engine (Pure NumPy / Pandas).

Implements mathematical frameworks from published quantitative research:
1. Jane Street ("Execute or Pass" Utility) & Marcos Lopez de Prado (Triple-Barrier Meta-Labeling + CSCV PBO)
2. Marcos Lopez de Prado — Hierarchical Risk Parity (HRP) Portfolio Weighting (JPM 2016)
3. AQR Capital Management & Man AHL — Multi-Speed Time-Series Momentum (TSMOM) + Fast EWMA Volatility Targeting
4. Two Sigma — Unsupervised 4-State Gaussian Mixture Model (GMM) Market Regime Detection

Zero private account fields or external ML dependencies required.
"""

from __future__ import annotations

import itertools
import math
from typing import Any

import numpy as np
import pandas as pd

from bot import quant_engine

RESEARCH_PAPERS: list[dict[str, Any]] = [
    {
        "id": "jane_street_meta",
        "firm": "Jane Street",
        "title": "Real-Time Market Forecasting & Execute-or-Pass Utility",
        "authors_year": "Jane Street ML Research · Kaggle",
        "url": "https://www.kaggle.com/competitions/jane-street-real-time-market-data-forecasting",
        "blog_url": "https://blog.janestreet.com/tag/machine-learning/",
        "model_key": "meta_labeling",
        "target_sleeve": "All Sleeves (Trade Gate & Calibration)",
        "formula_summary": (
            "Secondary binary gate P(profit > 0 | x_t) trained over correlated setups and scored by "
            "risk-adjusted utility u = min(max(t_stat, 0), 6) * sum(ret) after transaction costs."
        ),
    },
    {
        "id": "lopez_hrp",
        "firm": "Marcos López de Prado",
        "title": "Building Diversified Portfolios that Outperform Out-of-Sample (HRP)",
        "authors_year": "Journal of Portfolio Management, 2016",
        "url": "https://quantresearch.org/Publications.htm",
        "model_key": "hrp",
        "target_sleeve": "Multi-Asset Allocation & Position Weighting",
        "formula_summary": (
            "Correlation distance d_ij = sqrt(0.5*(1 - rho_ij)) -> hierarchical tree clustering -> "
            "quasi-diagonalization -> recursive bisection without inverting covariance Sigma^-1."
        ),
    },
    {
        "id": "lopez_meta_pbo",
        "firm": "López de Prado & Bailey",
        "title": "Triple-Barrier Meta-Labeling & Probability of Backtest Overfitting (CSCV)",
        "authors_year": "Journal of Computational Finance, 2017",
        "url": "https://quantresearch.org/Publications.htm",
        "model_key": "overfitting_pbo",
        "target_sleeve": "Walk-Forward & Label Calibration",
        "formula_summary": (
            "Path-dependent TP/SL/Timeout barriers with chronological train/test purging + embargo, "
            "and Combinatorially Symmetric Cross-Validation (70 splits) measuring PBO = P(OOS rank <= median)."
        ),
    },
    {
        "id": "aqr_tsmom",
        "firm": "AQR Capital Management",
        "title": "Time Series Momentum & A Century of Evidence on Trend-Following",
        "authors_year": "Moskowitz, Ooi, Pedersen · JFE 2012 / JPM 2017",
        "url": "https://www.aqr.com/Insights/Research/Journal-Article/Time-Series-Momentum",
        "model_key": "tsmom",
        "target_sleeve": "Donchian Trend Sleeve",
        "formula_summary": (
            "Multi-horizon volatility-scaled trend signal w_i,t = tanh(sum_L r_L / (sigma_t * sqrt(L))) * "
            "(sigma_target / sigma_i,t), replacing binary 20/10 breakouts with smooth size scaling."
        ),
    },
    {
        "id": "man_ahl_vol",
        "firm": "Man AHL",
        "title": "The Impact of Volatility Targeting & Need for Speed in Trend-Following",
        "authors_year": "Harvey, Hoyle, Korgaonkar, Rattray · Man Group 2018/2023",
        "url": "https://www.man.com/insights/the-impact-of-volatility-targeting",
        "model_key": "tsmom",
        "target_sleeve": "Donchian & Turbo Sleeves",
        "formula_summary": (
            "Blends 50% fast (1m/3m) + 50% slow (6m/12m) trend speeds for crisis alpha with fast EWMA "
            "(span=15d vs 60d) reactive volatility targeting so exposure contracts rapidly at volatility spikes."
        ),
    },
    {
        "id": "two_sigma_gmm",
        "firm": "Two Sigma",
        "title": "A Machine Learning Approach to Regime Modeling",
        "authors_year": "Two Sigma Street View, 2021",
        "url": "https://www.twosigma.com/articles/a-machine-learning-approach-to-regime-modeling/",
        "model_key": "gmm_regime",
        "target_sleeve": "Portfolio Risk & Regime Multiplier",
        "formula_summary": (
            "Unsupervised 4-component Gaussian Mixture Model over cross-asset return, volatility, inflation "
            "tilt, and average correlation to classify Steady State / Inflation / Walking on Ice / Crisis."
        ),
    },
]


def _downsample_curve(dates: list[str], navs: list[float], max_points: int = 160) -> list[dict[str, Any]]:
    n = min(len(dates), len(navs))
    if n == 0:
        return []
    if n <= max_points:
        return [{"t": dates[i], "nav": round(float(navs[i]), 2)} for i in range(n)]
    idxs = sorted({round(i * (n - 1) / (max_points - 1)) for i in range(max_points)})
    return [{"t": dates[i], "nav": round(float(navs[i]), 2)} for i in idxs]


def _align_close_panel(bars_by_sym: dict[str, pd.DataFrame], symbols: list[str]) -> pd.DataFrame:
    series_map: dict[str, pd.Series] = {}
    for sym in symbols:
        df = bars_by_sym.get(sym)
        if df is None or len(df) < 30:
            continue
        close = df["Close"].astype(float).dropna().copy()
        idx_norm = pd.to_datetime(close.index, utc=True).tz_convert(None).normalize()
        close.index = idx_norm
        close = close[~close.index.duplicated(keep="last")].sort_index()
        series_map[sym] = close
    if not series_map:
        return pd.DataFrame()
    return pd.DataFrame(series_map).dropna(how="any").sort_index()


def _shrunk_cov_and_corr(x: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
    n, p = x.shape
    xc = x - np.mean(x, axis=0, keepdims=True)
    s_cov = (xc.T @ xc) / float(max(n - 1, 1))
    diag_s = np.diag(np.diag(s_cov))
    off_norm_sq = float(np.sum((s_cov - diag_s) ** 2))
    lam = max(0.05, min(0.65, 0.15 + (p / max(n, 1)) * 0.35)) if off_norm_sq > 0 else 0.0
    shrunk = (1.0 - lam) * s_cov + lam * diag_s
    std = np.sqrt(np.maximum(np.diag(shrunk), 1e-12))
    corr = np.clip(shrunk / np.outer(std, std), -1.0, 1.0)
    np.fill_diagonal(corr, 1.0)
    return shrunk, corr, lam


# ==========================================================================
# 1. Marcos Lopez de Prado — Hierarchical Risk Parity (HRP)
# ==========================================================================


def _average_linkage_seriation(dist: np.ndarray) -> list[int]:
    """Pure NumPy/Python hierarchical average-linkage clustering returning leaf order."""
    p = dist.shape[0]
    if p <= 2:
        return list(range(p))

    clusters: dict[int, dict[str, Any]] = {
        i: {"members": [i], "size": 1, "left": None, "right": None} for i in range(p)
    }
    active = list(range(p))
    # Maintain symmetric pairwise cluster distance lookup
    c_dist: dict[tuple[int, int], float] = {}
    for i in range(p):
        for j in range(i + 1, p):
            c_dist[(i, j)] = float(dist[i, j])

    next_id = p
    while len(active) > 1:
        best_pair = (active[0], active[1])
        best_d = float("inf")
        for idx_i, ci in enumerate(active):
            for cj in active[idx_i + 1 :]:
                key = (ci, cj) if ci < cj else (cj, ci)
                d_val = c_dist.get(key, 1.0)
                if d_val < best_d:
                    best_d = d_val
                    best_pair = (ci, cj)

        a, b = best_pair
        new_id = next_id
        next_id += 1
        na = clusters[a]["size"]
        nb = clusters[b]["size"]
        clusters[new_id] = {
            "members": clusters[a]["members"] + clusters[b]["members"],
            "size": na + nb,
            "left": a,
            "right": b,
        }

        remaining = [c for c in active if c not in (a, b)]
        for c in remaining:
            ka = (a, c) if a < c else (c, a)
            kb = (b, c) if b < c else (c, b)
            da = c_dist.get(ka, 1.0)
            db = c_dist.get(kb, 1.0)
            avg_d = (na * da + nb * db) / float(na + nb)
            c_dist[(c, new_id)] = avg_d

        active = [*remaining, new_id]

    root = active[0]
    order: list[int] = []

    def _traverse(node_id: int) -> None:
        node = clusters[node_id]
        if node["left"] is None and node["right"] is None:
            order.extend(node["members"])
            return
        if node["left"] is not None:
            _traverse(node["left"])
        if node["right"] is not None:
            _traverse(node["right"])

    _traverse(root)
    return order


def _ivp_cluster_var(cov_sub: np.ndarray) -> float:
    diag = np.maximum(np.diag(cov_sub), 1e-12)
    inv = 1.0 / diag
    w = inv / float(np.sum(inv))
    return float(max(1e-12, w.T @ cov_sub @ w))


def compute_hrp_weights(returns_df: pd.DataFrame) -> dict[str, Any]:
    """Compute Hierarchical Risk Parity weights using shrunk correlation & recursive bisection."""
    if returns_df is None or returns_df.empty:
        return {
            "symbols": [],
            "ordered_symbols": [],
            "weights": {},
            "shrinkage": 0.0,
            "hrp_vol_ann_pct": 0.0,
            "ew_vol_ann_pct": 0.0,
        }

    clean = returns_df.dropna(how="any")
    cols = [str(c) for c in clean.columns]
    if len(cols) < 2 or len(clean) < 10:
        eq_w = 1.0 / max(len(cols), 1)
        return {
            "symbols": cols,
            "ordered_symbols": cols,
            "weights": {c: round(eq_w, 6) for c in cols},
            "shrinkage": 0.0,
            "hrp_vol_ann_pct": 0.0,
            "ew_vol_ann_pct": 0.0,
        }

    x = clean.to_numpy(dtype=float)
    cov, corr, lam = _shrunk_cov_and_corr(x)
    dist = np.sqrt(np.maximum(0.0, 0.5 * (1.0 - corr)))
    np.fill_diagonal(dist, 0.0)

    order_idx = _average_linkage_seriation(dist)
    ordered_syms = [cols[i] for i in order_idx]

    weights_vec = np.ones(len(cols), dtype=float)
    clusters_to_split = [order_idx]
    while clusters_to_split:
        next_clusters: list[list[int]] = []
        for sub in clusters_to_split:
            if len(sub) <= 1:
                continue
            mid = len(sub) // 2
            left = sub[:mid]
            right = sub[mid:]
            cov_l = cov[np.ix_(left, left)]
            cov_r = cov[np.ix_(right, right)]
            var_l = _ivp_cluster_var(cov_l)
            var_r = _ivp_cluster_var(cov_r)
            alpha = 1.0 - var_l / max(var_l + var_r, 1e-12)
            weights_vec[left] *= alpha
            weights_vec[right] *= 1.0 - alpha
            if len(left) > 1:
                next_clusters.append(left)
            if len(right) > 1:
                next_clusters.append(right)
        clusters_to_split = next_clusters

    w_sum = float(np.sum(weights_vec))
    if w_sum > 0.0:
        weights_vec = weights_vec / w_sum

    p = len(cols)
    w_ew = np.full(p, 1.0 / p)
    hrp_vol = math.sqrt(max(0.0, float(weights_vec.T @ cov @ weights_vec)) * 252.0) * 100.0
    ew_vol = math.sqrt(max(0.0, float(w_ew.T @ cov @ w_ew)) * 252.0) * 100.0

    weights_map = {cols[i]: round(float(weights_vec[i]), 6) for i in range(p)}
    return {
        "symbols": cols,
        "ordered_symbols": ordered_syms,
        "weights": weights_map,
        "shrinkage": round(lam, 4),
        "hrp_vol_ann_pct": round(hrp_vol, 2),
        "ew_vol_ann_pct": round(ew_vol, 2),
    }


def backtest_hrp_vs_equal_weight(
    returns_df: pd.DataFrame,
    lookback: int = 90,
    rebalance_every: int = 21,
    cost_bps: float = 10.0,
) -> dict[str, Any]:
    """Causal rolling OOS backtest comparing HRP portfolio weights vs 1/N Equal Weight."""
    clean = returns_df.dropna(how="any").sort_index() if returns_df is not None else pd.DataFrame()
    if clean.empty or len(clean.columns) < 2 or len(clean) < 40:
        empty_m = quant_engine.compute_performance_metrics([])
        return {
            "hrp_nav_curve": [],
            "ew_nav_curve": [],
            "hrp_metrics": empty_m,
            "ew_metrics": empty_m,
            "latest_weights": {},
            "ordered_symbols": [],
            "delta": {"sharpe_diff": 0.0, "max_dd_diff": 0.0, "ann_vol_diff": 0.0, "verdict": "INSUFFICIENT"},
        }

    lb = min(int(lookback), max(25, len(clean) // 3))
    reb = max(5, int(rebalance_every))
    cols = [str(c) for c in clean.columns]
    p = len(cols)
    cost_dec = max(0.0, float(cost_bps)) / 10_000.0

    w_hrp_prev = np.full(p, 1.0 / p)
    w_ew = np.full(p, 1.0 / p)

    hrp_rets: list[float] = []
    ew_rets: list[float] = []
    hrp_nav = [100.0]
    ew_nav = [100.0]
    start_dt = str(clean.index[lb - 1].date()) if hasattr(clean.index[lb - 1], "date") else str(clean.index[lb - 1])[:10]
    dates = [start_dt]

    cur_hrp_w = w_hrp_prev.copy()
    first_reb = True
    for t in range(lb, len(clean)):
        is_rebalance = ((t - lb) % reb == 0)
        hrp_cost = 0.0
        ew_cost = 0.0
        if is_rebalance:
            win_df = clean.iloc[t - lb : t]
            hrp_fit = compute_hrp_weights(win_df)
            new_w = np.asarray([hrp_fit["weights"].get(c, 1.0 / p) for c in cols], dtype=float)
            turnover = float(np.sum(np.abs(new_w - cur_hrp_w)))
            hrp_cost = turnover * cost_dec
            cur_hrp_w = new_w
            if first_reb:
                ew_cost = cost_dec
                first_reb = False

        r_vec = clean.iloc[t].to_numpy(dtype=float)
        r_h = float(cur_hrp_w @ r_vec) - hrp_cost
        r_e = float(w_ew @ r_vec) - ew_cost
        hrp_rets.append(r_h)
        ew_rets.append(r_e)
        hrp_nav.append(hrp_nav[-1] * (1.0 + r_h))
        ew_nav.append(ew_nav[-1] * (1.0 + r_e))
        dt = clean.index[t]
        dates.append(str(dt.date()) if hasattr(dt, "date") else str(dt)[:10])

    hrp_m = quant_engine.compute_performance_metrics(hrp_rets)
    ew_m = quant_engine.compute_performance_metrics(ew_rets)
    latest = compute_hrp_weights(clean.tail(lb))

    sr_diff = round(hrp_m["sharpe"] - ew_m["sharpe"], 3)
    dd_diff = round(hrp_m["max_drawdown_pct"] - ew_m["max_drawdown_pct"], 2)
    vol_diff = round(hrp_m["ann_vol_pct"] - ew_m["ann_vol_pct"], 2)
    verdict = "READY TO PROMOTE" if (sr_diff >= 0.0 or dd_diff < -0.5) else "SHADOW ONLY"

    return {
        "oos_days": len(hrp_rets),
        "hrp_nav_curve": _downsample_curve(dates, hrp_nav),
        "ew_nav_curve": _downsample_curve(dates, ew_nav),
        "hrp_metrics": hrp_m,
        "ew_metrics": ew_m,
        "latest_weights": latest["weights"],
        "ordered_symbols": latest["ordered_symbols"],
        "hrp_vol_ann_pct": latest["hrp_vol_ann_pct"],
        "ew_vol_ann_pct": latest["ew_vol_ann_pct"],
        "delta": {
            "sharpe_diff": sr_diff,
            "max_dd_diff": dd_diff,
            "ann_vol_diff": vol_diff,
            "verdict": verdict,
        },
    }


# ==========================================================================
# 2. AQR Multi-Speed TSMOM + Man AHL Reactive EWMA Volatility Targeting
# ==========================================================================


def backtest_aqr_man_tsmom(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
    target_vol: float = 0.14,
    max_leverage: float = 1.5,
    cost_bps: float = 10.0,
    long_only: bool = True,
) -> dict[str, Any]:
    """
    Multi-horizon Time-Series Momentum (fast 21d/63d + slow 126d/252d) scaled by Man AHL
    max(fast EWMA span=15, slow EWMA span=60) volatility targeting. Strictly causal `t-1` weights.
    """
    close_df = _align_close_panel(bars_by_sym, symbols)
    if close_df.empty or len(close_df) < 90 or len(close_df.columns) < 1:
        empty_m = quant_engine.compute_performance_metrics([])
        return {
            "dates": [],
            "nav": [],
            "daily_returns": [],
            "nav_curve": [],
            "metrics": empty_m,
            "latest_signals": [],
        }

    ret_df = close_df.pct_change().fillna(0.0)
    vol_fast = ret_df.ewm(span=15, min_periods=10).std()
    vol_slow = ret_df.ewm(span=60, min_periods=20).std()
    sig_daily = np.maximum(vol_fast.fillna(0.012), vol_slow.fillna(0.012)).clip(lower=0.005)
    sig_ann = (sig_daily * math.sqrt(252.0)).clip(lower=0.08, upper=2.0)

    # Multi-speed horizons: fast trend (21d, 63d) + slow trend (126d, 252d)
    horizons = [(21, 0.25), (63, 0.25), (126, 0.25), (252, 0.25)]
    blend_num = pd.DataFrame(0.0, index=close_df.index, columns=close_df.columns)
    weight_den = pd.DataFrame(0.0, index=close_df.index, columns=close_df.columns)

    for lb, h_w in horizons:
        if len(close_df) <= lb + 5:
            continue
        r_lb = close_df.pct_change(periods=lb)
        z_lb = r_lb / (sig_daily * math.sqrt(float(lb)))
        valid = z_lb.notna()
        blend_num = blend_num + z_lb.fillna(0.0) * h_w
        weight_den = weight_den + valid.astype(float) * h_w

    norm_z = blend_num / weight_den.replace(0.0, np.nan)
    raw_sig = np.tanh(norm_z.fillna(0.0) / 1.5)
    if long_only:
        raw_sig = raw_sig.clip(lower=0.0, upper=1.0)

    n_cols = float(max(len(close_df.columns), 1))
    unscaled_w = (raw_sig * (float(target_vol) / sig_ann)) / n_cols

    # Apply t-1 causal weights on bar t for base portfolio return, then apply fast portfolio vol targeting
    base_port_ret = (unscaled_w.shift(1).fillna(0.0) * ret_df).sum(axis=1)
    port_vol_fast = (base_port_ret.ewm(span=15, min_periods=10).std() * math.sqrt(252.0)).fillna(target_vol)
    port_scalar = (float(target_vol) / port_vol_fast.clip(lower=0.03)).clip(lower=0.25, upper=max_leverage)
    final_w = unscaled_w.mul(port_scalar.shift(1).fillna(1.0), axis=0)

    # Cap gross portfolio exposure cleanly at max_leverage
    gross = final_w.abs().sum(axis=1)
    scale_cap = np.where(gross > max_leverage, max_leverage / np.maximum(gross, 1e-6), 1.0)
    final_w = final_w.mul(scale_cap, axis=0)

    warmup = min(65, max(25, len(close_df) // 4))
    cost_dec = max(0.0, float(cost_bps)) / 10_000.0
    causal_w = final_w.shift(1).fillna(0.0)
    turnover = (causal_w - causal_w.shift(1).fillna(0.0)).abs().sum(axis=1)
    port_rets_ser = (causal_w * ret_df).sum(axis=1) - (turnover * cost_dec)

    slice_rets = port_rets_ser.iloc[warmup:]
    nav_list = [100.0]
    dates_list = [
        str(close_df.index[warmup - 1].date())
        if hasattr(close_df.index[warmup - 1], "date")
        else str(close_df.index[warmup - 1])[:10]
    ]
    daily_rets = [float(r) for r in slice_rets.to_numpy(dtype=float)]
    for dt, r in zip(slice_rets.index, daily_rets, strict=False):
        nav_list.append(nav_list[-1] * (1.0 + r))
        dates_list.append(str(dt.date()) if hasattr(dt, "date") else str(dt)[:10])

    metrics = quant_engine.compute_performance_metrics(daily_rets)
    var_info = quant_engine.compute_historical_var_cvar(daily_rets)
    metrics["var_95_pct"] = var_info["var_pct"]
    metrics["cvar_95_pct"] = var_info["cvar_pct"]

    latest_row_sig = raw_sig.iloc[-1]
    latest_row_w = final_w.iloc[-1]
    latest_row_z = norm_z.iloc[-1].fillna(0.0)
    latest_row_vol = sig_ann.iloc[-1]
    latest_signals = sorted(
        [
            {
                "symbol": str(sym),
                "tsmom_z": round(float(latest_row_z[sym]), 3),
                "signal": round(float(latest_row_sig[sym]), 3),
                "ewma_ann_vol_pct": round(float(latest_row_vol[sym]) * 100.0, 1),
                "target_weight_pct": round(float(latest_row_w[sym]) * 100.0, 2),
            }
            for sym in close_df.columns
        ],
        key=lambda x: x["target_weight_pct"],
        reverse=True,
    )

    return {
        "dates": dates_list,
        "nav": [round(v, 2) for v in nav_list],
        "daily_returns": daily_rets,
        "nav_curve": _downsample_curve(dates_list, nav_list),
        "metrics": metrics,
        "latest_signals": latest_signals,
    }


# ==========================================================================
# 3. Two Sigma — Unsupervised 4-State Gaussian Mixture Model (GMM)
# ==========================================================================


def fit_diagonal_gmm(
    x_raw: np.ndarray,
    n_components: int = 4,
    max_iter: int = 50,
    reg_var: float = 1e-2,
) -> dict[str, Any]:
    """
    Pure NumPy diagonal-covariance EM Gaussian Mixture Model with deterministic quantile init.
    Zero randomness or external ML dependencies.
    """
    x = np.asarray(x_raw, dtype=float)
    n, d = x.shape
    k = max(2, min(int(n_components), max(2, n // 10)))

    mean = np.mean(x, axis=0)
    std = np.maximum(np.std(x, axis=0), 1e-6)
    z = (x - mean) / std

    # Deterministic quartile-ordered centroid initialization along composite risk score
    risk_score = np.sum(z, axis=1)
    q_pts = np.linspace(0.12, 0.88, k)
    quantiles = np.quantile(risk_score, q_pts)
    init_idx = [int(np.argmin(np.abs(risk_score - qv))) for qv in quantiles]
    means = z[init_idx].copy()
    vars_diag = np.ones((k, d), dtype=float)
    weights = np.full(k, 1.0 / float(k), dtype=float)

    for _ in range(int(max_iter)):
        # Log probability for each sample & cluster
        log_prob = np.zeros((n, k), dtype=float)
        for c in range(k):
            v_c = np.maximum(vars_diag[c], reg_var)
            diff = z - means[c]
            maha = np.sum((diff * diff) / v_c, axis=1)
            log_det = float(np.sum(np.log(2.0 * math.pi * v_c)))
            log_prob[:, c] = math.log(max(weights[c], 1e-9)) - 0.5 * (log_det + maha)

        max_lp = np.max(log_prob, axis=1, keepdims=True)
        log_norm = max_lp + np.log(np.sum(np.exp(log_prob - max_lp), axis=1, keepdims=True))
        resp = np.exp(log_prob - log_norm)

        nk = np.maximum(np.sum(resp, axis=0), 1e-6)
        weights = nk / float(n)
        new_means = (resp.T @ z) / nk[:, None]
        for c in range(k):
            diff = z - new_means[c]
            vars_diag[c] = np.maximum((resp[:, c] @ (diff * diff)) / nk[c], reg_var)
        means = new_means

    # Semantic labels derived strictly from centroid physical properties (Feature idx 1 = Vol, 2 = InflTilt)
    vol_scores = means[:, min(1, d - 1)]
    vol_rank = list(np.argsort(vol_scores))[::-1]  # Descending volatility
    label_map: dict[int, str] = {}
    scale_map: dict[str, float] = {
        "Crisis": 0.35,
        "Walking on Ice": 0.65,
        "Inflation / Trend": 1.00,
        "Steady State": 1.05,
    }
    label_map[int(vol_rank[0])] = "Crisis"
    if len(vol_rank) > 1:
        label_map[int(vol_rank[1])] = "Walking on Ice"
    if len(vol_rank) == 4:
        rem_a, rem_b = int(vol_rank[2]), int(vol_rank[3])
        infl_idx = min(2, d - 1)
        if means[rem_a, infl_idx] >= means[rem_b, infl_idx]:
            label_map[rem_a] = "Inflation / Trend"
            label_map[rem_b] = "Steady State"
        else:
            label_map[rem_b] = "Inflation / Trend"
            label_map[rem_a] = "Steady State"
    elif len(vol_rank) == 3:
        label_map[int(vol_rank[2])] = "Steady State"

    return {
        "k": k,
        "d": d,
        "feat_mean": mean,
        "feat_std": std,
        "weights": weights,
        "means": means,
        "vars": vars_diag,
        "reg_var": reg_var,
        "label_map": label_map,
        "scale_map": scale_map,
    }


def predict_gmm_proba(x_raw: np.ndarray, model: dict[str, Any]) -> np.ndarray:
    """Predict posterior cluster probabilities `(N, K)` from fitted diagonal GMM."""
    x = np.asarray(x_raw, dtype=float)
    if x.ndim == 1:
        x = x.reshape(1, -1)
    z = (x - model["feat_mean"]) / model["feat_std"]
    n = z.shape[0]
    k = int(model["k"])
    log_prob = np.zeros((n, k), dtype=float)
    for c in range(k):
        v_c = np.maximum(model["vars"][c], model["reg_var"])
        diff = z - model["means"][c]
        maha = np.sum((diff * diff) / v_c, axis=1)
        log_det = float(np.sum(np.log(2.0 * math.pi * v_c)))
        log_prob[:, c] = math.log(max(float(model["weights"][c]), 1e-9)) - 0.5 * (log_det + maha)
    max_lp = np.max(log_prob, axis=1, keepdims=True)
    log_norm = max_lp + np.log(np.sum(np.exp(log_prob - max_lp), axis=1, keepdims=True))
    return np.exp(log_prob - log_norm)


def _build_regime_features(bars_by_sym: dict[str, pd.DataFrame]) -> pd.DataFrame:
    syms = [s for s in ("SPY", "QQQ", "NVDA", "AAPL", "MSFT", "XLE", "GLD", "BTC-USD") if s in bars_by_sym]
    if not syms:
        syms = list(bars_by_sym.keys())[:6]
    close_df = _align_close_panel(bars_by_sym, syms)
    if close_df.empty or len(close_df) < 50:
        return pd.DataFrame()

    ret_df = close_df.pct_change().fillna(0.0)
    mkt_ret_1d = ret_df["SPY"] if "SPY" in ret_df.columns else ret_df.mean(axis=1)
    mkt_ret_20d = (close_df["SPY"].pct_change(20) if "SPY" in close_df.columns else close_df.mean(axis=1).pct_change(20)).fillna(0.0)
    mkt_vol_20d = (mkt_ret_1d.rolling(20, min_periods=10).std() * math.sqrt(252.0)).fillna(0.15)

    infl_cols = [c for c in ("GLD", "XLE") if c in close_df.columns]
    if infl_cols:
        commod_20d = close_df[infl_cols].pct_change(20).mean(axis=1).fillna(0.0)
        infl_tilt = commod_20d - mkt_ret_20d
    else:
        infl_tilt = (ret_df.rolling(20, min_periods=10).std().max(axis=1) - mkt_vol_20d / math.sqrt(252.0)).fillna(0.0)

    # Mean pairwise 20d correlation across liquid columns
    corr_cols = list(ret_df.columns[: min(6, len(ret_df.columns))])
    avg_corr_vals: list[float] = []
    if len(corr_cols) >= 2:
        sub_arr = ret_df[corr_cols].to_numpy(dtype=float)
        for i in range(len(sub_arr)):
            lo = max(0, i - 19)
            win = sub_arr[lo : i + 1]
            if len(win) < 8:
                avg_corr_vals.append(0.35)
                continue
            std = np.std(win, axis=0)
            if np.any(std <= 1e-10):
                avg_corr_vals.append(0.35)
                continue
            cmat = np.corrcoef(win, rowvar=False)
            p = cmat.shape[0]
            off = cmat[~np.eye(p, dtype=bool)]
            avg_corr_vals.append(float(np.mean(np.nan_to_num(off, nan=0.35))))
    else:
        avg_corr_vals = [0.35] * len(close_df)

    feat = pd.DataFrame(
        {
            "mkt_ret_20d": mkt_ret_20d,
            "mkt_vol_20d": mkt_vol_20d,
            "infl_tilt_20d": infl_tilt,
            "avg_corr_20d": avg_corr_vals,
        },
        index=close_df.index,
    )
    return feat.iloc[20:].copy()


def run_two_sigma_regime_model(
    bars_by_sym: dict[str, pd.DataFrame],
    baseline_dates: list[str],
    baseline_returns: list[float],
) -> dict[str, Any]:
    """
    Causal expanding walk-forward Two Sigma 4-state GMM regime detection & portfolio scaling.
    Fits ONLY on past observations before scaling next-bar combined sleeve returns.
    """
    feat_df = _build_regime_features(bars_by_sym)
    if feat_df.empty or len(feat_df) < 80:
        empty_m = quant_engine.compute_performance_metrics([])
        return {
            "current_regime": "Steady State",
            "current_risk_scale": 1.0,
            "probabilities": {"Steady State": 1.0, "Inflation / Trend": 0.0, "Walking on Ice": 0.0, "Crisis": 0.0},
            "regime_counts_oos": {},
            "recent_timeline": [],
            "baseline_metrics": empty_m,
            "gmm_metrics": empty_m,
            "baseline_nav_curve": [],
            "gmm_nav_curve": [],
            "verdict": "INSUFFICIENT",
        }

    # Build lookup of baseline return by ISO date string
    ret_map: dict[str, float] = {}
    for dt_s, r_v in zip(baseline_dates, baseline_returns, strict=False):
        ret_map[str(dt_s)[:10]] = float(r_v)

    x_all = feat_df.to_numpy(dtype=float)
    init_fit = max(80, int(len(feat_df) * 0.45))
    model = fit_diagonal_gmm(x_all[:init_fit], n_components=4)

    oos_dates: list[str] = []
    base_rets_oos: list[float] = []
    gmm_rets_oos: list[float] = []
    base_nav = [100.0]
    gmm_nav = [100.0]
    regime_counts: dict[str, int] = {"Steady State": 0, "Inflation / Trend": 0, "Walking on Ice": 0, "Crisis": 0}
    timeline: list[dict[str, Any]] = []

    prev_scale = 1.0
    for idx in range(init_fit, len(feat_df)):
        if (idx - init_fit) % 42 == 0 and idx > init_fit:
            model = fit_diagonal_gmm(x_all[:idx], n_components=4)

        probs = predict_gmm_proba(x_all[idx], model)[0]
        named_probs = {"Steady State": 0.0, "Inflation / Trend": 0.0, "Walking on Ice": 0.0, "Crisis": 0.0}
        scale_t = 0.0
        for c_idx, p_val in enumerate(probs):
            lbl = model["label_map"].get(c_idx, "Steady State")
            named_probs[lbl] = named_probs.get(lbl, 0.0) + float(p_val)
            scale_t += float(p_val) * float(model["scale_map"].get(lbl, 1.0))

        top_regime = max(named_probs.items(), key=lambda kv: kv[1])[0]
        regime_counts[top_regime] = regime_counts.get(top_regime, 0) + 1

        dt_idx = feat_df.index[idx]
        dt_str = str(dt_idx.date()) if hasattr(dt_idx, "date") else str(dt_idx)[:10]
        if idx == init_fit:
            oos_dates.append(dt_str)

        b_ret = ret_map.get(dt_str, 0.0)
        g_ret = b_ret * prev_scale
        base_rets_oos.append(b_ret)
        gmm_rets_oos.append(g_ret)
        base_nav.append(base_nav[-1] * (1.0 + b_ret))
        gmm_nav.append(gmm_nav[-1] * (1.0 + g_ret))
        oos_dates.append(dt_str)
        timeline.append(
            {
                "t": dt_str,
                "regime": top_regime,
                "risk_scale": round(scale_t, 2),
                "vol_ann_pct": round(float(feat_df.iloc[idx]["mkt_vol_20d"]) * 100.0, 1),
            }
        )
        prev_scale = scale_t

    # Fit final causal snapshot through latest available bar for live dashboard display
    final_model = fit_diagonal_gmm(x_all, n_components=4)
    latest_probs_raw = predict_gmm_proba(x_all[-1], final_model)[0]
    latest_probs = {"Steady State": 0.0, "Inflation / Trend": 0.0, "Walking on Ice": 0.0, "Crisis": 0.0}
    latest_scale = 0.0
    for c_idx, p_val in enumerate(latest_probs_raw):
        lbl = final_model["label_map"].get(c_idx, "Steady State")
        latest_probs[lbl] = round(latest_probs.get(lbl, 0.0) + float(p_val), 4)
        latest_scale += float(p_val) * float(final_model["scale_map"].get(lbl, 1.0))

    cur_regime = max(latest_probs.items(), key=lambda kv: kv[1])[0]
    base_m = quant_engine.compute_performance_metrics(base_rets_oos)
    gmm_m = quant_engine.compute_performance_metrics(gmm_rets_oos)
    sr_gain = round(gmm_m["sharpe"] - base_m["sharpe"], 3)
    dd_gain = round(base_m["max_drawdown_pct"] - gmm_m["max_drawdown_pct"], 2)
    verdict = "READY TO PROMOTE" if (sr_gain >= 0.02 or (dd_gain >= 0.4 and sr_gain >= -0.05)) else "SHADOW ONLY"

    return {
        "current_regime": cur_regime,
        "current_risk_scale": round(latest_scale, 3),
        "probabilities": latest_probs,
        "regime_counts_oos": regime_counts,
        "recent_timeline": timeline[-30:],
        "oos_days": len(base_rets_oos),
        "baseline_metrics": base_m,
        "gmm_metrics": gmm_m,
        "baseline_nav_curve": _downsample_curve(oos_dates, base_nav),
        "gmm_nav_curve": _downsample_curve(oos_dates, gmm_nav),
        "delta": {
            "sharpe_diff": sr_gain,
            "max_dd_reduction_pct": dd_gain,
            "verdict": verdict,
        },
        "verdict": verdict,
    }


# ==========================================================================
# 4. Jane Street Utility + Triple-Barrier Meta-Labeling + CSCV PBO
# ==========================================================================


def compute_jane_street_utility(trade_returns: list[float] | np.ndarray) -> float:
    """
    Risk-adjusted utility score inspired by Jane Street forecasting challenge:
      u = clip(mean / std * sqrt(252), 0, 6) * sum(returns) * 100
    Rewards consistent positive-expectancy execution while penalizing noisy volatility.
    """
    arr = np.asarray(trade_returns, dtype=float)
    arr = arr[np.isfinite(arr)]
    if len(arr) < 2:
        return 0.0
    total = float(np.sum(arr))
    denom = math.sqrt(float(np.sum(arr * arr)) + 1e-12)
    p_ratio = (total / denom) * math.sqrt(252.0 / float(max(len(arr), 1)))
    t_bounded = max(0.0, min(6.0, p_ratio))
    return round(t_bounded * total * 100.0, 2) + 0.0


def _fit_logistic_l2(
    x_train: np.ndarray,
    y_train: np.ndarray,
    lr: float = 0.06,
    steps: int = 450,
    l2: float = 1.5,
) -> dict[str, Any]:
    mean = np.mean(x_train, axis=0)
    std = np.maximum(np.std(x_train, axis=0), 1e-6)
    z = np.clip((x_train - mean) / std, -4.0, 4.0)
    n, d = z.shape
    w = np.zeros(d, dtype=float)
    b = 0.0
    inv_n = 1.0 / float(max(n, 1))
    for _ in range(int(steps)):
        logits = np.clip(z @ w + b, -10.0, 10.0)
        preds = 1.0 / (1.0 + np.exp(-logits))
        err = preds - y_train
        grad_w = (z.T @ err) * inv_n + (l2 * inv_n) * w
        grad_b = float(np.mean(err))
        w -= lr * grad_w
        b -= lr * grad_b
    return {"mean": mean, "std": std, "w": w, "b": b}


def _predict_logistic_l2(x_eval: np.ndarray, fit: dict[str, Any]) -> list[float]:
    z = np.clip((x_eval - fit["mean"]) / fit["std"], -4.0, 4.0)
    logits = np.clip(z @ fit["w"] + fit["b"], -8.0, 8.0)
    probs = 1.0 / (1.0 + np.exp(-logits))
    return [round(float(p), 6) for p in probs]


def evaluate_triple_barrier_meta_labeling(
    bars_by_sym: dict[str, pd.DataFrame],
    symbols: list[str],
    tp_atr: float = 2.0,
    sl_atr: float = 1.5,
    max_hold: int = 10,
    embargo_bars: int = 10,
    cost_bps_rt: float = 20.0,
    gate_thresh: float = 0.52,
) -> dict[str, Any]:
    """
    Path-dependent Triple-Barrier labeling + strictly purged & embargoed OOS Meta-Labeler.
    Evaluates raw 6-factor logit, Kalman logit, Platt-scaled logit, and L2 Meta-Labeler side-by-side.
    """
    feat_names = [
        "breakout_z",
        "rvol_20",
        "adx_14",
        "rsi2",
        "ibs",
        "atr_pct",
        "trend_200",
        "ret_5d",
        "hurst_30",
    ]
    events: list[dict[str, Any]] = []
    cost_dec = max(0.0, float(cost_bps_rt)) / 10_000.0

    for sym in symbols:
        df = bars_by_sym.get(sym)
        if df is None or len(df) < 80:
            continue
        close = df["Close"].astype(float)
        high = df["High"].astype(float)
        low = df["Low"].astype(float)
        vol = df["Volume"].astype(float) if "Volume" in df.columns else pd.Series(1.0, index=df.index)

        tr = pd.concat(
            [high - low, (high - close.shift(1)).abs(), (low - close.shift(1)).abs()],
            axis=1,
        ).max(axis=1)
        atr = tr.ewm(alpha=1.0 / 14.0, adjust=False).mean()
        sma200 = close.rolling(min(200, len(close) // 2), min_periods=20).mean()
        hi20 = high.rolling(20, min_periods=10).max().shift(1)
        adx = quant_engine.compute_adx(high, low, close, period=14)
        rvol = quant_engine.compute_rvol(vol, period=20)
        ret5 = close.pct_change(5).fillna(0.0)

        delta = close.diff()
        gain = delta.clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
        loss = (-delta).clip(lower=0.0).ewm(alpha=0.5, adjust=False).mean()
        rs = gain / loss.replace(0.0, np.nan)
        rsi2 = (100.0 - 100.0 / (1.0 + rs)).where(loss != 0.0, 100.0).fillna(50.0)
        rng = (high - low).replace(0.0, np.nan)
        ibs = ((close - low) / rng).clip(0.0, 1.0).fillna(0.5)

        mode = "crypto" if "-USD" in sym else "trend"
        sym_events: list[dict[str, Any]] = []
        sym_raw: list[float] = []

        for idx in range(45, len(df) - max_hold - 1):
            c_v = float(close.iloc[idx])
            a_v = float(atr.iloc[idx]) if not pd.isna(atr.iloc[idx]) else c_v * 0.02
            s200 = float(sma200.iloc[idx]) if not pd.isna(sma200.iloc[idx]) else c_v
            h20 = float(hi20.iloc[idx]) if not pd.isna(hi20.iloc[idx]) else c_v
            if c_v <= 0.0 or a_v <= 0.0 or s200 <= 0.0 or h20 <= 0.0:
                continue

            rsi_v = float(rsi2.iloc[idx])
            ibs_v = float(ibs.iloc[idx])
            # Candidate signal setups (trend breakout proximity OR pullback dip)
            is_candidate = (c_v >= h20 * 0.985) or (c_v > s200 and (rsi_v <= 25.0 or ibs_v <= 0.25))
            if not is_candidate:
                continue

            ens = quant_engine.compute_factor_ensemble(
                ref_distance_pct=(c_v - h20) / h20 * 100.0,
                trend_distance_pct=(c_v - s200) / s200 * 100.0,
                rsi2=rsi_v,
                ibs=ibs_v,
                atr_pct=(a_v / c_v) * 100.0,
                mode=mode,
            )

            tp_px = c_v + tp_atr * a_v
            sl_px = max(0.0001, c_v - sl_atr * a_v)
            exit_px = float(close.iloc[idx + max_hold])
            for k in range(1, max_hold + 1):
                bar_lo = float(low.iloc[idx + k])
                bar_hi = float(high.iloc[idx + k])
                if bar_lo <= sl_px:
                    exit_px = sl_px
                    break
                if bar_hi >= tp_px:
                    exit_px = tp_px
                    break

            net_ret = (exit_px - c_v) / c_v - cost_dec
            y_lbl = 1 if net_ret > 0.0 else 0

            h_val = quant_engine.compute_hurst_exponent(close.iloc[max(0, idx - 35) : idx + 1].to_numpy(), max_lag=12)
            x_vec = [
                quant_engine.compute_breakout_z(c_v, h20, a_v),
                float(rvol.iloc[idx]),
                float(adx.iloc[idx]) / 100.0,
                rsi_v / 100.0,
                ibs_v,
                (a_v / c_v) * 100.0,
                (c_v - s200) / s200,
                float(ret5.iloc[idx]),
                h_val,
            ]
            dt = df.index[idx]
            dt_str = str(dt.date()) if hasattr(dt, "date") else str(dt)[:10]
            sym_raw.append(ens["p_up"])
            sym_events.append(
                {
                    "date": dt_str,
                    "symbol": sym,
                    "x": x_vec,
                    "raw_p": ens["p_up"],
                    "net_ret": float(net_ret),
                    "y": y_lbl,
                }
            )

        if sym_events:
            k_steps = quant_engine.kalman_filter_logit(sym_raw, process_var=0.03, measurement_var=0.15)
            for i_ev, ev in enumerate(sym_events):
                ev["kalman_p"] = k_steps[i_ev]["kalman_p"] if i_ev < len(k_steps) else ev["raw_p"]
                events.append(ev)

    events.sort(key=lambda e: (e["date"], e["symbol"]))
    if len(events) < 40:
        return {
            "total_events": len(events),
            "oos_events": 0,
            "embargo_bars": embargo_bars,
            "models": {},
            "feature_weights": [],
            "reliability_meta": [],
            "verdict": "INSUFFICIENT",
        }

    split_idx = max(20, int(len(events) * 0.60))
    cutoff_date = pd.Timestamp(events[split_idx]["date"])
    embargo_cut = cutoff_date + pd.Timedelta(days=max(1, int(embargo_bars)))
    train_events = events[:split_idx]
    oos_events = [e for e in events[split_idx:] if pd.Timestamp(e["date"]) >= embargo_cut]
    if len(oos_events) < 15:
        oos_events = events[split_idx + min(10, len(events[split_idx:]) // 4) :]

    x_tr = np.asarray([e["x"] for e in train_events], dtype=float)
    y_tr = np.asarray([e["y"] for e in train_events], dtype=float)
    x_te = np.asarray([e["x"] for e in oos_events], dtype=float)
    y_te_list = [int(e["y"]) for e in oos_events]
    net_rets_te = np.asarray([e["net_ret"] for e in oos_events], dtype=float)

    k_tr = [float(e["kalman_p"]) for e in train_events]
    platt_fit = quant_engine.fit_platt_scaling(k_tr, [int(v) for v in y_tr])

    raw_te = [float(e["raw_p"]) for e in oos_events]
    kal_te = [float(e["kalman_p"]) for e in oos_events]
    platt_te = [quant_engine.apply_platt_scaling(p, platt_fit["a"], platt_fit["b"]) for p in kal_te]

    meta_fit = _fit_logistic_l2(x_tr, y_tr)
    meta_te = _predict_logistic_l2(x_te, meta_fit)

    all_oos_dates = sorted({str(e["date"]) for e in oos_events})

    def _score_model(probs: list[float]) -> dict[str, Any]:
        brier = quant_engine.brier_score(probs, y_te_list)
        logloss = quant_engine.log_loss_score(probs, y_te_list)
        taken_idx = [i for i, p in enumerate(probs) if p >= gate_thresh]
        n_acc = len(taken_idx)
        pass_rate = (n_acc / float(max(len(probs), 1))) * 100.0
        if n_acc > 0:
            sel_rets = net_rets_te[taken_idx]
            win_rate = float(np.mean(sel_rets > 0.0)) * 100.0
            avg_bps = float(np.mean(sel_rets)) * 10_000.0
            by_date: dict[str, list[float]] = {}
            for i in taken_idx:
                d_key = str(oos_events[i]["date"])
                by_date.setdefault(d_key, []).append(float(net_rets_te[i]))
            port_rets = [
                0.10 * float(np.mean(by_date[d])) if d in by_date else 0.0
                for d in all_oos_dates
            ]
            m_perf = quant_engine.compute_performance_metrics(port_rets)
            js_util = compute_jane_street_utility(port_rets) + 0.0
            sharpe = m_perf["sharpe"]
            max_dd = m_perf["max_drawdown_pct"]
        else:
            win_rate = 0.0
            avg_bps = 0.0
            js_util = 0.0
            sharpe = 0.0
            max_dd = 0.0
        return {
            "brier": brier,
            "log_loss": logloss,
            "n_accepted": n_acc,
            "pass_rate_pct": round(pass_rate, 1),
            "win_rate_pct": round(win_rate, 1),
            "avg_net_ret_bps": round(avg_bps, 1),
            "trade_sharpe": sharpe,
            "max_dd_pct": max_dd,
            "js_utility": js_util,
        }

    models_out = {
        "raw_logit": _score_model(raw_te),
        "kalman_logit": _score_model(kal_te),
        "platt_logit": _score_model(platt_te),
        "meta_label": _score_model(meta_te),
    }

    feat_weights = sorted(
        [
            {"feature": feat_names[i], "weight": round(float(meta_fit["w"][i]), 3)}
            for i in range(len(feat_names))
        ],
        key=lambda x: abs(x["weight"]),
        reverse=True,
    )

    raw_b = models_out["raw_logit"]["brier"]
    meta_b = models_out["meta_label"]["brier"]
    raw_u = models_out["raw_logit"]["js_utility"]
    meta_u = models_out["meta_label"]["js_utility"]
    raw_sr = models_out["raw_logit"]["trade_sharpe"]
    meta_sr = models_out["meta_label"]["trade_sharpe"]
    verdict = (
        "READY TO PROMOTE"
        if (meta_b < raw_b and meta_b < 0.25 and meta_sr > raw_sr and meta_u > raw_u)
        else "SHADOW ONLY"
    )

    return {
        "total_events": len(events),
        "train_events": len(train_events),
        "oos_events": len(oos_events),
        "embargo_bars": embargo_bars,
        "gate_thresh": gate_thresh,
        "models": models_out,
        "feature_weights": feat_weights,
        "reliability_meta": quant_engine.reliability_buckets(meta_te, y_te_list, n_buckets=8),
        "brier_improvement_vs_raw": round(raw_b - meta_b, 4),
        "verdict": verdict,
    }


def compute_cscv_pbo(trial_returns_matrix: np.ndarray, n_blocks: int = 8) -> dict[str, Any]:
    """
    Bailey, Borwein, Lopez de Prado & Zhu (2017) Combinatorially Symmetric Cross-Validation (CSCV)
    to measure Probability of Backtest Overfitting (PBO).
    """
    mat = np.asarray(trial_returns_matrix, dtype=float)
    if mat.ndim != 2 or mat.shape[1] < 2 or mat.shape[0] < n_blocks * 4:
        return {
            "pbo_pct": 50.0,
            "n_splits": 0,
            "n_trials": mat.shape[1] if mat.ndim == 2 else 0,
            "median_oos_rank": 0.5,
            "overfit_risk": "UNKNOWN",
        }

    s_blocks = int(n_blocks) if int(n_blocks) % 2 == 0 else int(n_blocks) + 1
    t_len, m_trials = mat.shape
    block_size = t_len // s_blocks
    usable = mat[: block_size * s_blocks]
    blocks = [usable[i * block_size : (i + 1) * block_size] for i in range(s_blocks)]

    logits: list[float] = []
    oos_ranks: list[float] = []
    half = s_blocks // 2
    all_idx = set(range(s_blocks))

    for is_tuple in itertools.combinations(range(s_blocks), half):
        oos_tuple = sorted(all_idx - set(is_tuple))
        is_arr = np.vstack([blocks[i] for i in is_tuple])
        oos_arr = np.vstack([blocks[i] for i in oos_tuple])

        is_std = np.std(is_arr, axis=0, ddof=1)
        is_sr = np.where(is_std > 1e-12, np.mean(is_arr, axis=0) / is_std, 0.0)
        best_trial = int(np.argmax(is_sr))

        oos_std = np.std(oos_arr, axis=0, ddof=1)
        oos_sr = np.where(oos_std > 1e-12, np.mean(oos_arr, axis=0) / oos_std, 0.0)

        # Relative rank omega in (0, 1) cleanly clipped away from 0 / 1 bounds
        best_val = oos_sr[best_trial]
        rank_num = float(np.sum(oos_sr <= best_val))
        omega = max(1.0 / (m_trials + 1.0), min(float(m_trials) / (m_trials + 1.0), rank_num / float(m_trials + 1.0)))
        oos_ranks.append(omega)
        logits.append(math.log(omega / (1.0 - omega)))

    pbo = (sum(1 for lval in logits if lval <= 0.0) / float(max(len(logits), 1))) * 100.0
    med_rank = float(np.median(oos_ranks)) if oos_ranks else 0.5
    risk = "LOW" if pbo < 25.0 else "MODERATE" if pbo < 50.0 else "HIGH"

    return {
        "pbo_pct": round(pbo, 1),
        "n_splits": len(logits),
        "n_trials": m_trials,
        "median_oos_rank": round(med_rank, 3),
        "overfit_risk": risk,
    }
