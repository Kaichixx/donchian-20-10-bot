"""
Read-Only Market Regime, VIX, Breadth & News Briefing Bot.

Zero Alpaca trading calls, zero paid API keys.
Fetches:
- ^VIX level, 1-day change %, and volatility regime (CALM / ELEVATED / STRESS / PANIC)
- Benchmark indices (SPY, QQQ, IWM, GLD, TLT): close, 1-day change %, above 200 SMA
- 17-ticker market breadth (% above 200 SMA), reusing fresh donchian.json when available
- Top market news headlines via yfinance Ticker.news and/or free Yahoo Finance RSS

Publishes public snapshot to `docs/data/bots/briefing.json` and updates `docs/data/manifest.json`.
"""

from __future__ import annotations

import json
import math
import os
import sys
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd
import requests
import yfinance as yf

# Support both `python bot/briefing_bot.py` and `import bot.briefing_bot`
_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from bot.common import (
    DOCS_DATA_DIR,
    SCHEMA_VERSION,
    drop_partial_intraday_bar,
    should_skip_scheduled_run,
    update_manifest,
    utc_now_iso,
    write_bot_snapshot,
)
from bot.donchian_bot import SYMBOLS as BREADTH_UNIVERSE

BOT_ID = "briefing"
BOT_NAME = "VIX & Market Briefing"
BOT_TYPE = "briefing"

BENCHMARK_SYMBOLS = ["SPY", "QQQ", "IWM", "GLD", "TLT"]
NEWS_SYMBOLS = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA"]
YAHOO_RSS_URL = (
    "https://feeds.finance.yahoo.com/rss/2.0/headline"
    "?s=SPY,QQQ,AAPL,MSFT,NVDA&region=US&lang=en-US"
)


def classify_vix_regime(vix_value: float) -> tuple[str, str]:
    """Classify VIX level into CALM, ELEVATED, STRESS, or PANIC with description."""
    val = float(vix_value)
    if not math.isfinite(val):
        return ("UNKNOWN", "VIX data temporarily unavailable.")
    if val < 15.0:
        return (
            "CALM",
            "Low implied volatility; constructive backdrop for trend continuation.",
        )
    if val < 20.0:
        return (
            "ELEVATED",
            "Moderate volatility; normal market fluctuations with selective pullbacks.",
        )
    if val < 30.0:
        return (
            "STRESS",
            "Heightened volatility; wider swings favor disciplined stops and oversold dips.",
        )
    return (
        "PANIC",
        "Extreme volatility regime; elevated drawdown risk and defensive positioning.",
    )


def _normalize_df(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or len(df) == 0:
        return pd.DataFrame()
    work = df.copy()
    if isinstance(work.columns, pd.MultiIndex):
        work.columns = work.columns.get_level_values(0)
    work = work.dropna(subset=["Close"]).copy()
    work = work[~work.index.duplicated(keep="last")]
    return drop_partial_intraday_bar(work)


def fetch_vix_snapshot(downloader=yf.download) -> dict[str, Any]:
    """Fetch ^VIX level, 1-day change %, and classified volatility regime."""
    try:
        raw = downloader("^VIX", period="1mo", interval="1d", auto_adjust=False, progress=False)
        df = _normalize_df(raw)
        if len(df) >= 2:
            cur = float(df["Close"].iloc[-1])
            prev = float(df["Close"].iloc[-2])
            chg_pct = round(((cur - prev) / prev) * 100.0, 2) if prev > 0 else 0.0
            regime, desc = classify_vix_regime(cur)
            return {
                "value": round(cur, 2),
                "change_pct": chg_pct,
                "regime": regime,
                "description": desc,
            }
        if len(df) == 1:
            cur = float(df["Close"].iloc[-1])
            regime, desc = classify_vix_regime(cur)
            return {
                "value": round(cur, 2),
                "change_pct": 0.0,
                "regime": regime,
                "description": desc,
            }
    except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
        print(f"[WARN] Failed to fetch ^VIX: {exc}")

    return {
        "value": None,
        "change_pct": 0.0,
        "regime": "UNKNOWN",
        "description": "VIX data temporarily unavailable.",
    }


def fetch_index_snapshots(
    symbols: list[str] | None = None,
    downloader=yf.download,
) -> list[dict[str, Any]]:
    """Fetch close, 1-day change %, and above_sma200 status for benchmark ETFs."""
    syms = symbols or BENCHMARK_SYMBOLS
    results: list[dict[str, Any]] = []
    for sym in syms:
        try:
            raw = downloader(sym, period="18mo", interval="1d", auto_adjust=True, progress=False)
            df = _normalize_df(raw)
            if len(df) < 2:
                continue
            close = float(df["Close"].iloc[-1])
            prev = float(df["Close"].iloc[-2])
            chg_pct = round(((close - prev) / prev) * 100.0, 2) if prev > 0 else 0.0
            if len(df) >= 200:
                sma200 = float(df["Close"].rolling(200).mean().iloc[-1])
                above_sma200 = close > sma200
            else:
                above_sma200 = False
            results.append({
                "symbol": sym,
                "close": round(close, 2),
                "change_pct": chg_pct,
                "above_sma200": bool(above_sma200),
            })
        except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] Index snapshot failed for {sym}: {exc}")
    return results


def compute_breadth(
    data_dir: Path | None = None,
    downloader=yf.download,
    max_age_hours: float = 12.0,
) -> dict[str, Any]:
    """
    Compute 17-ticker market breadth (% above 200 SMA).

    Reuses `docs/data/bots/donchian.json` if it exists and is fresher than `max_age_hours`;
    otherwise downloads daily data cleanly.
    """
    base_dir = Path(data_dir) if data_dir is not None else DOCS_DATA_DIR
    donchian_file = base_dir / "bots" / "donchian.json"

    if donchian_file.exists():
        try:
            data = json.loads(donchian_file.read_text(encoding="utf-8"))
            updated_at = data.get("updated_at")
            signals = data.get("signals", [])
            if updated_at and signals:
                dt_updated = datetime.fromisoformat(updated_at)
                age_hours = abs((datetime.now(UTC) - dt_updated).total_seconds()) / 3600.0
                if age_hours <= max_age_hours:
                    total = len(signals)
                    above = sum(1 for s in signals if s.get("bull_regime"))
                    pct = round((above / total) * 100.0, 1) if total > 0 else 0.0
                    return {"above_sma200": above, "total": total, "pct": pct}
        except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] Could not reuse donchian.json for breadth: {exc}")

    above = 0
    total = 0
    for sym in BREADTH_UNIVERSE:
        try:
            raw = downloader(sym, period="18mo", interval="1d", auto_adjust=True, progress=False)
            df = _normalize_df(raw)
            if len(df) >= 200:
                close = float(df["Close"].iloc[-1])
                sma200 = float(df["Close"].rolling(200).mean().iloc[-1])
                total += 1
                if close > sma200:
                    above += 1
        except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] Breadth fetch failed for {sym}: {exc}")

    pct = round((above / total) * 100.0, 1) if total > 0 else 0.0
    return {"above_sma200": above, "total": total, "pct": pct}


def parse_rss_headlines(xml_text: str, limit: int = 8) -> list[dict[str, Any]]:
    """Parse standard RSS XML into normalized headline objects."""
    if limit <= 0:
        return []
    if not xml_text or not xml_text.strip():
        return []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []

    items: list[dict[str, Any]] = []
    seen_titles: set[str] = set()
    for item in root.findall(".//item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub_raw = (item.findtext("pubDate") or "").strip()
        source = (item.findtext("source") or "Yahoo Finance").strip()
        if not title or title.lower() in seen_titles:
            continue
        seen_titles.add(title.lower())

        pub_iso = ""
        if pub_raw:
            try:
                pub_iso = parsedate_to_datetime(pub_raw).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            except (ValueError, TypeError, OverflowError):
                pub_iso = pub_raw

        items.append({
            "title": title,
            "publisher": source,
            "link": link,
            "published_at": pub_iso,
            "symbol": "MARKET",
        })
        if len(items) >= limit:
            break
    return items


def _parse_yfinance_news_item(item: dict[str, Any], symbol: str) -> dict[str, Any] | None:
    """Normalize both yfinance v0.2.50+ nested `content` dicts and legacy flat news dicts."""
    content = item.get("content") if isinstance(item.get("content"), dict) else item
    title = str(content.get("title") or "").strip()
    if not title:
        return None

    provider = content.get("provider")
    if isinstance(provider, dict):
        publisher = str(provider.get("displayName") or "Yahoo Finance").strip()
    else:
        publisher = str(content.get("publisher") or "Yahoo Finance").strip()

    canonical = content.get("canonicalUrl")
    if isinstance(canonical, dict):
        link = str(canonical.get("url") or "").strip()
    else:
        link = str(content.get("link") or "").strip()

    pub_at = ""
    if content.get("pubDate"):
        pub_at = str(content["pubDate"])
    elif content.get("providerPublishTime"):
        try:
            pub_at = datetime.fromtimestamp(
                int(content["providerPublishTime"]), tz=UTC
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (ValueError, TypeError, OverflowError):
            pub_at = ""

    return {
        "title": title,
        "publisher": publisher,
        "link": link,
        "published_at": pub_at,
        "symbol": symbol,
    }


def fetch_headlines(
    symbols: list[str] | None = None,
    limit: int = 8,
    ticker_factory=yf.Ticker,
    http_get=requests.get,
) -> list[dict[str, Any]]:
    """Fetch top market headlines via yfinance Ticker.news with Yahoo Finance RSS fallback."""
    syms = symbols or NEWS_SYMBOLS
    headlines: list[dict[str, Any]] = []
    seen: set[str] = set()

    for sym in syms:
        try:
            news_items = getattr(ticker_factory(sym), "news", None) or []
            for raw_item in news_items[:3]:
                if not isinstance(raw_item, dict):
                    continue
                parsed = _parse_yfinance_news_item(raw_item, sym)
                if parsed and parsed["title"].lower() not in seen:
                    seen.add(parsed["title"].lower())
                    headlines.append(parsed)
                if len(headlines) >= limit:
                    return headlines
        except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] yfinance news failed for {sym}: {exc}")

    if len(headlines) < limit:
        try:
            resp = http_get(
                YAHOO_RSS_URL,
                headers={"User-Agent": "Mozilla/5.0"},
                timeout=10,
            )
            resp.raise_for_status()
            for item in parse_rss_headlines(resp.text, limit=limit):
                if item["title"].lower() not in seen:
                    seen.add(item["title"].lower())
                    headlines.append(item)
                if len(headlines) >= limit:
                    break
        except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, OSError) as exc:
            print(f"[WARN] Yahoo Finance RSS fallback failed: {exc}")

    return headlines[:limit]


def build_public_snapshot(
    vix: dict[str, Any],
    indices: list[dict[str, Any]],
    breadth: dict[str, Any],
    headlines: list[dict[str, Any]],
    updated_at: str | None = None,
) -> dict[str, Any]:
    """Construct the public-safe JSON payload matching PROJECT.md § Interface Contracts."""
    ts = updated_at or utc_now_iso()
    return {
        "schema_version": SCHEMA_VERSION,
        "bot_id": BOT_ID,
        "name": BOT_NAME,
        "type": BOT_TYPE,
        "updated_at": ts,
        "vix": vix,
        "indices": indices,
        "breadth": breadth,
        "headlines": headlines,
    }


def publish_snapshot(
    vix: dict[str, Any],
    indices: list[dict[str, Any]],
    breadth: dict[str, Any],
    headlines: list[dict[str, Any]],
    status: str = "ok",
    data_dir: Path | None = None,
    updated_at: str | None = None,
) -> Path:
    """Write `docs/data/bots/briefing.json` and update `docs/data/manifest.json`."""
    ts = updated_at or utc_now_iso()
    payload = build_public_snapshot(vix, indices, breadth, headlines, updated_at=ts)
    snap_path = write_bot_snapshot(BOT_ID, payload, data_dir=data_dir)
    update_manifest(
        {
            "id": BOT_ID,
            "name": BOT_NAME,
            "type": BOT_TYPE,
            "allocation_pct": 0,
            "prefix": None,
            "data_file": f"data/bots/{BOT_ID}.json",
            "status": status,
            "last_run_at": ts,
        },
        data_dir=data_dir,
        updated_at=ts,
    )
    return snap_path


def run_bot(
    data_dir: Path | None = None,
    downloader=yf.download,
    ticker_factory=yf.Ticker,
    http_get=requests.get,
    now_ny: datetime | None = None,
) -> dict[str, Any]:
    """Execute the read-only Market Regime & News Briefing bot and publish JSON snapshot."""
    dt_ny = now_ny or datetime.now(ZoneInfo("America/New_York"))
    is_scheduled = os.getenv("GITHUB_EVENT_NAME", "") == "schedule"
    cron_schedule = os.getenv("CRON_SCHEDULE", "").strip()
    if is_scheduled:
        skip, reason = should_skip_scheduled_run(dt_ny, cron_schedule)
        if skip:
            print(reason)
            return {"skipped": True, "reason": reason}

    print(f"=== VIX & Market Briefing Bot | {utc_now_iso()} | Mode: READ-ONLY ===")
    vix = fetch_vix_snapshot(downloader=downloader)
    indices = fetch_index_snapshots(downloader=downloader)
    breadth = compute_breadth(data_dir=data_dir, downloader=downloader)
    headlines = fetch_headlines(ticker_factory=ticker_factory, http_get=http_get)

    print(
        f"VIX: {vix.get('value')} ({vix.get('change_pct'):+.2f}%) -> {vix.get('regime')} | "
        f"Breadth: {breadth['above_sma200']}/{breadth['total']} ({breadth['pct']}%) | "
        f"Headlines: {len(headlines)}"
    )

    snap_path = publish_snapshot(
        vix=vix,
        indices=indices,
        breadth=breadth,
        headlines=headlines,
        status="ok",
        data_dir=data_dir,
    )
    print(f"[SNAPSHOT] Published public briefing to {snap_path}")
    return {"vix": vix, "indices": indices, "breadth": breadth, "headlines": headlines}


def main() -> None:
    run_bot()


if __name__ == "__main__":
    main()
