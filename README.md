# Quant Desk Mission Control & Multi-Bot Trading Suite (`donchian-20-10-bot`)

Automated **Long-Only Daily Multi-Bot Paper Trading Suite** on Alpaca Paper API with safe single-account isolation and a 100% free **GitHub Pages Mission Control Panel** for simultaneous multi-bot trade monitoring.

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Kaichixx/donchian-20-10-bot/blob/main/notebooks/donchian_20_10_stress_test.ipynb)

---

## Active Bots & 60/40 Single-Account Isolation

All bots share a single Alpaca Paper account safely via deterministic `client_order_id` prefixes (`donchian_...`, `meanrev_...`), a **bot-owned share ledger** reconstructed from filled orders, and **isolated per-bot exits** (neither bot ever cancels another bot's stop orders or liquidates another bot's shares on shared tickers like `SPY` or `QQQ`).

| Bot | Script | Capital Sleeve | Order Prefix | Strategy Summary |
|---|---|---|---|---|
| **Donchian 20/10 Trend** | `bot/donchian_bot.py` | **60%** (`DONCHIAN_ALLOC_PCT=0.60`, max 25% of sleeve/pos) | `donchian_` | 17-ticker universe (`SPY, QQQ, IWM, AAPL, MSFT, NVDA, AMZN, META, GOOGL, GLD, SLV, XLE, USO, TLT, XLU, XLP, XLV`). Long-only `Close > 200 SMA`; buy `Close > Prior 20D High`; exit `Close < Prior 10D Low` or `2.5× ATR` GTC stop. |
| **Connors RSI(2) + IBS Mean-Reversion** | `bot/mean_reversion_bot.py` | **40%** (`MEANREV_ALLOC_PCT=0.40`, max 25% of sleeve/pos) | `meanrev_` | 8 liquid leaders (`SPY, QQQ, IWM, AAPL, MSFT, NVDA, GLD, TLT`). Long-only `Close > 200 SMA`; buy oversold dips (`RSI(2) < 10` or `IBS < 0.2`); exit bounce (`RSI(2) > 70` or `Close > SMA(5)`) or `2.5× ATR` GTC stop. |
| **VIX & Market Briefing** | `bot/briefing_bot.py` | **0%** (Read-Only) | `null` | Free market regime monitor: `^VIX` level & regime (`CALM / ELEVATED / STRESS / PANIC`), benchmark ETFs (`SPY, QQQ, IWM, GLD, TLT`), 17-ticker breadth (`% > 200 SMA`), and top market news headlines. |

---

## Mission Control Panel (100% Free GitHub Pages)

- **Public Strategy Plane (`docs/data/`)**: GitHub Actions publishes **only public** strategy signals, VIX regime, breadth, and news JSON files (`docs/data/manifest.json` & `docs/data/bots/*.json`). Private account numbers, API keys, balances, and fills are strictly blocked from public JSON by `assert_public_snapshot_safe()`.
- **Private Live Plane (Direct Browser Fetch)**: Open the GitHub Pages URL on mobile or desktop and paste your Alpaca Paper API Key & Secret once per device (saved exclusively in browser `localStorage`). The panel polls `https://paper-api.alpaca.markets` directly every 5–15 seconds for live equity, open positions, simultaneous order stream with `DONCHIAN` / `MEANREV` / `MANUAL` badges, and interactive equity curve.
- **Demo Mode & Safety-Locked Control Mode**: Works immediately in Demo Mode without keys. Read-Only by default on load; unlockable Control Mode requires explicit confirmation before Close Position, Cancel Order, or Emergency Flatten All.

---

## Repository Structure

```text
donchian-20-10-bot/
├── .github/workflows/
│   ├── daily_trade.yml          # Mon-Fri scheduled multi-bot runner + JSON snapshot commit + Pages deploy
│   ├── deploy_pages.yml         # Deploy docs/ to GitHub Pages on push to main
│   └── ci.yml                   # Automated ruff + pytest + panel Node.js tests
├── bot/
│   ├── common.py                # AlpacaClient, client_order_id tagging, share ledger, 60/40 sleeve, privacy guard
│   ├── donchian_bot.py          # 17-ticker Donchian 20/10 Trend Bot (60% sleeve)
│   ├── mean_reversion_bot.py    # 8-ticker Connors RSI(2)+IBS Mean-Reversion Bot (40% sleeve)
│   └── briefing_bot.py          # Read-only VIX + Breadth + News Briefing Bot
├── docs/                        # GitHub Pages static root + public JSON snapshots (docs/data/)
├── notebooks/
│   ├── donchian_20_10_stress_test.ipynb
│   └── ten_year_quant_desk.ipynb
├── tradingview/
│   └── donchian_20_10_strategy.pine
├── tests/                       # Deterministic offline Python & JS test suites
└── requirements.txt
```

---

## Quick Setup (3 Steps)

1. **Create Alpaca Paper Keys**: Sign up for free Paper Trading at [alpaca.markets](https://alpaca.markets/) and generate your **Paper API Key** and **Secret Key**.
2. **Add GitHub Actions Secrets**: In your repo go to **Settings → Secrets and variables → Actions → New repository secret** and add:
   - `ALPACA_API_KEY`
   - `ALPACA_SECRET_KEY`
   - Optional push notifications: `NTFY_TOPIC`, `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`, or `DISCORD_WEBHOOK_URL`
3. **Enable GitHub Pages**: Go to **Settings → Pages → Build and deployment → Source → GitHub Actions**, then run **Actions → Daily Quant Desk Multi-Bot Paper Trade** (or push to `main`).

## Local Development & Tests

```bash
pip install -r requirements.txt pytest ruff
ruff check bot/ tests/
pytest -v
```
