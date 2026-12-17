"""Deterministic offline unit tests for bot/briefing_bot.py + repo snapshot privacy checks."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

from bot import briefing_bot
from bot.common import DOCS_DATA_DIR, assert_public_snapshot_safe, utc_now_iso


def test_classify_vix_regime_boundaries():
    assert briefing_bot.classify_vix_regime(12.4)[0] == "CALM"
    assert briefing_bot.classify_vix_regime(14.99)[0] == "CALM"
    assert briefing_bot.classify_vix_regime(15.0)[0] == "ELEVATED"
    assert briefing_bot.classify_vix_regime(19.99)[0] == "ELEVATED"
    assert briefing_bot.classify_vix_regime(20.0)[0] == "STRESS"
    assert briefing_bot.classify_vix_regime(29.99)[0] == "STRESS"
    assert briefing_bot.classify_vix_regime(30.0)[0] == "PANIC"
    assert briefing_bot.classify_vix_regime(45.2)[0] == "PANIC"
    assert briefing_bot.classify_vix_regime(float("nan"))[0] == "UNKNOWN"
    assert briefing_bot.classify_vix_regime(float("inf"))[0] == "UNKNOWN"


def test_parse_rss_headlines_deduplicates_and_handles_invalid_xml():
    sample_rss = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title>Fed Holds Rates Steady as Markets Rally</title>
        <link>https://example.com/1</link>
        <pubDate>Thu, 17 Dec 2026 14:30:00 GMT</pubDate>
        <source>Reuters</source>
      </item>
      <item>
        <title>Fed Holds Rates Steady as Markets Rally</title>
        <link>https://example.com/dup</link>
        <pubDate>Thu, 17 Dec 2026 14:35:00 GMT</pubDate>
      </item>
      <item>
        <title>Tech Leaders Push Nasdaq Higher</title>
        <link>https://example.com/2</link>
        <pubDate>Thu, 17 Dec 2026 15:00:00 GMT</pubDate>
      </item>
    </channel></rss>"""

    items = briefing_bot.parse_rss_headlines(sample_rss, limit=5)
    assert len(items) == 2
    assert items[0]["title"] == "Fed Holds Rates Steady as Markets Rally"
    assert items[0]["publisher"] == "Reuters"
    assert items[0]["published_at"] == "2026-12-17T14:30:00Z"

    # limit <= 0 must return empty list immediately
    assert briefing_bot.parse_rss_headlines(sample_rss, limit=0) == []
    assert briefing_bot.parse_rss_headlines(sample_rss, limit=-3) == []

    # Malformed XML degrades gracefully to empty list
    assert briefing_bot.parse_rss_headlines("<not-valid-xml", limit=5) == []


def test_briefing_skips_inactive_scheduled_cron(tmp_path: Path, monkeypatch):
    """Scheduled runs on an inactive DST cron must skip without fetching or writing snapshots."""
    from datetime import datetime
    from zoneinfo import ZoneInfo

    monkeypatch.setenv("GITHUB_EVENT_NAME", "schedule")
    # December is EST (active crons: '37 14 * * 1-5' and '07 15 * * 1-5'), so '37 13 * * 1-5' must skip
    monkeypatch.setenv("CRON_SCHEDULE", "37 13 * * 1-5")

    def exploding_downloader(*args, **kwargs):
        raise AssertionError("Downloader must not be called when scheduled run is skipped")

    res = briefing_bot.run_bot(
        data_dir=tmp_path,
        downloader=exploding_downloader,
        now_ny=datetime(2026, 12, 17, 9, 37, tzinfo=ZoneInfo("America/New_York")),
    )
    assert res["skipped"] is True
    assert not (tmp_path / "bots" / "briefing.json").exists()


def test_compute_breadth_reuses_fresh_donchian_snapshot(tmp_path: Path):
    bots_dir = tmp_path / "bots"
    bots_dir.mkdir(parents=True, exist_ok=True)
    donchian_payload = {
        "schema_version": "1.0",
        "bot_id": "donchian",
        "updated_at": utc_now_iso(),
        "signals": [{"symbol": f"T{i}", "bull_regime": i < 12} for i in range(17)],
    }
    (bots_dir / "donchian.json").write_text(json.dumps(donchian_payload), encoding="utf-8")

    # Downloader should NOT be called because fresh donchian.json is reused
    def exploding_downloader(*args, **kwargs):
        raise AssertionError("Downloader should not be invoked when fresh donchian.json exists")

    breadth = briefing_bot.compute_breadth(data_dir=tmp_path, downloader=exploding_downloader)
    assert breadth == {"above_sma200": 12, "total": 17, "pct": 70.6}


def test_briefing_run_bot_offline_emits_valid_snapshot(tmp_path: Path):
    dates = pd.bdate_range(start="2025-06-01", periods=210)

    def fake_downloader(symbol: str, **kwargs) -> pd.DataFrame:
        if symbol == "^VIX":
            closes = np.linspace(14.0, 17.5, len(dates))
            closes[-2] = 16.0
            closes[-1] = 17.6
        elif symbol == "TLT":
            closes = np.linspace(100.0, 88.0, len(dates))
        else:
            closes = np.linspace(400.0, 500.0, len(dates))
        return pd.DataFrame({"Close": closes}, index=dates)

    class _FakeTicker:
        def __init__(self, sym: str):
            self.news = [
                {
                    "content": {
                        "title": f"{sym} Outlook Remains Constructive",
                        "provider": {"displayName": "MarketWatch"},
                        "canonicalUrl": {"url": f"https://example.com/{sym}"},
                        "pubDate": "2026-12-17T14:00:00Z",
                    }
                }
            ]

    def fake_http_get(*args, **kwargs):
        raise RuntimeError("offline")

    res = briefing_bot.run_bot(
        data_dir=tmp_path,
        downloader=fake_downloader,
        ticker_factory=_FakeTicker,
        http_get=fake_http_get,
    )
    assert res["vix"]["value"] == 17.6
    assert res["vix"]["change_pct"] == 10.0
    assert res["vix"]["regime"] == "ELEVATED"
    assert len(res["indices"]) == 5
    assert res["breadth"]["total"] == 17
    assert res["breadth"]["above_sma200"] == 16  # all except TLT
    assert len(res["headlines"]) == 5

    snap_file = tmp_path / "bots" / "briefing.json"
    manifest_file = tmp_path / "manifest.json"
    assert snap_file.exists()
    assert manifest_file.exists()

    snap = json.loads(snap_file.read_text(encoding="utf-8"))
    assert_public_snapshot_safe(snap)
    assert snap["bot_id"] == "briefing"
    assert snap["type"] == "briefing"

    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    assert_public_snapshot_safe(manifest)
    assert manifest["bots"][0]["id"] == "briefing"
    assert manifest["bots"][0]["prefix"] is None


def test_committed_docs_data_snapshots_pass_strict_privacy_guard():
    """Verify all committed public JSON snapshots in docs/data/ contain zero private Alpaca fields."""
    manifest_path = DOCS_DATA_DIR / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert_public_snapshot_safe(manifest)
        assert manifest["schema_version"] == "1.0"
        assert {"donchian", "mean_reversion", "briefing"}.issubset(
            {b["id"] for b in manifest["bots"]}
        )

    bots_dir = DOCS_DATA_DIR / "bots"
    if bots_dir.exists():
        for json_file in sorted(bots_dir.glob("*.json")):
            payload = json.loads(json_file.read_text(encoding="utf-8"))
            assert_public_snapshot_safe(payload)
            assert payload["schema_version"] == "1.0"
