# Donchian 20/10 + 200 SMA Trading Bot & Research Desk

Automated **Long-Only Daily Swing** strategy validated over 10 years of US market data (`SPY`, `QQQ`, `AAPL`, `MSFT`, `NVDA`).

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Kaichixx/donchian-20-10-bot/blob/main/notebooks/donchian_20_10_stress_test.ipynb)

## Strategy Rules (Zero Repainting)
- **Universe:** `SPY`, `QQQ`, `AAPL`, `MSFT`, `NVDA` (20% portfolio slot each, zero leverage)
- **Trend Filter:** Daily `Close > 200 SMA` (sits in cash during bear markets)
- **Entry:** Daily `Close > Prior 20-Day High` (filled next market open)
- **Exit:** Daily `Close < Prior 10-Day Low`, OR protective **`2.5× ATR` Stop Loss**

## Repository Structure
- `notebooks/donchian_20_10_stress_test.ipynb` — 1-click Google Colab **2024–2026 Stress Test**, **5-Asset Portfolio vs. Buy & Hold SPY**, and **Today's Live Signal Scanner**.
- `notebooks/ten_year_quant_desk.ipynb` — 1-click Google Colab **10-Year Daily Long-Only Quant Desk** (`RSI2_Connors`, `IBS_MeanRev`, `Donchian_20_10`, `Trend_Dip` across 7 markets, 60% Train / 40% Unseen OOS) — [![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Kaichixx/donchian-20-10-bot/blob/main/notebooks/ten_year_quant_desk.ipynb)
- `tradingview/donchian_20_10_strategy.pine` — TradingView Pine Script v5 `strategy()` with live dashboard & alerts.
- `bot/donchian_bot.py` — Automated **Alpaca Paper Trading** Python bot (runs in dry-run mode until API keys are added).
- `.github/workflows/daily_trade.yml` — Free **GitHub Actions** automation that runs automatically Mon–Fri right after the NY Market Open (`09:35 NY`).

## Enable Free Automated Paper Trading (3 Steps)
1. Create a free Paper Trading account at [alpaca.markets](https://alpaca.markets/) and generate your **Paper API Key** and **Secret Key**.
2. In this GitHub repo, go to **Settings → Secrets and variables → Actions → New repository secret** and add:
   - `ALPACA_API_KEY`
   - `ALPACA_SECRET_KEY`
3. Go to the **Actions** tab → **Daily Donchian 20/10 Paper Trade** → click **Run workflow** to test immediately. From then on, it runs automatically every trading day!
