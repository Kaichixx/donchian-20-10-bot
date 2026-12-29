"""Tests for concurrent-safe Git snapshot synchronization (`bot/snapshot_sync.py`)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
import yaml

from bot import common, snapshot_sync


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def _make_manifest(
    updated_at: str,
    *,
    turbo_ts: str = "2026-12-28T23:00:00Z",
    crypto_ts: str = "2026-12-28T23:00:00Z",
    council_ts: str = "2026-12-27T20:28:38Z",
    council_approved: int = 1,
    turbo_status: str = "ok",
) -> dict:
    return {
        "schema_version": "1.0",
        "updated_at": updated_at,
        "bots": [
            {
                "id": "turbo_margin",
                "name": "Turbo Margin L/S (Full Force)",
                "type": "turbo_margin",
                "data_file": "data/bots/turbo_margin.json",
                "status": turbo_status,
                "last_run_at": turbo_ts,
            },
            {
                "id": "crypto_turnover",
                "name": "Crypto Turnover + Kalman",
                "type": "crypto_turnover",
                "data_file": "data/bots/crypto_turnover.json",
                "status": "ok",
                "last_run_at": crypto_ts,
            },
            {
                "id": "council",
                "name": "7-Agent AI Council",
                "type": "agent_council",
                "data_file": "data/bots/council.json",
                "updated_at": council_ts,
                "status": "ok",
                "summary": {"approved_count": council_approved},
            },
        ],
    }


def _make_telemetry(
    updated_at: str,
    *,
    turbo_score: float = 20.0,
    crypto_score: float = 15.0,
    turbo_ts: str = "2026-12-28T23:00:00Z",
    crypto_ts: str = "2026-12-28T23:00:00Z",
    traces: list[dict] | None = None,
) -> dict:
    entries = [
        {
            "bot": "turbo_margin",
            "symbol": "SOXL",
            "side": "LONG",
            "score_bps_per_hr": turbo_score,
            "positive_edge": turbo_score > 0,
            "rank": 1 if turbo_score >= crypto_score else 2,
            "rank_status": "POSITIVE_EDGE" if turbo_score > 0 else "SKIP_NEG_EDGE",
        },
        {
            "bot": "crypto_turnover",
            "symbol": "BTC/USD",
            "side": "LONG",
            "score_bps_per_hr": crypto_score,
            "positive_edge": crypto_score > 0,
            "rank": 2 if turbo_score >= crypto_score else 1,
            "rank_status": "POSITIVE_EDGE" if crypto_score > 0 else "SKIP_NEG_EDGE",
        },
    ]
    entries.sort(key=lambda e: e["score_bps_per_hr"], reverse=True)
    for idx, row in enumerate(entries, start=1):
        row["rank"] = idx
    return {
        "schema_version": "1.0",
        "updated_at": updated_at,
        "formula": {
            "ensemble": "ln(p_Up / p_Down) = F_0 + eta * sum(w_i * f_i(x))",
            "turnover": "Score = (p * TP% - (1 - p) * SL% - fee%) / hold_hours",
            "kalman": "1D scalar Kalman filter in logit space (Q=0.06, R=0.30)",
        },
        "summary": {
            "total_candidates": len(entries),
            "positive_edge_count": sum(1 for e in entries if e["positive_edge"]),
            "skipped_negative_edge": sum(1 for e in entries if not e["positive_edge"]),
            "active_bots": ["crypto_turnover", "turbo_margin"],
        },
        "ranked_entries": entries,
        "kalman_by_bot": {
            "turbo_margin": [{"t": turbo_ts, "p": round(0.5 + turbo_score / 200.0, 4)}],
            "crypto_turnover": [{"t": crypto_ts, "p": round(0.5 + crypto_score / 200.0, 4)}],
        },
        "ensembles_by_bot": {
            "turbo_margin": {"symbol": "SOXL", "score": turbo_score},
            "crypto_turnover": {"symbol": "BTC/USD", "score": crypto_score},
        },
        "decision_trace": list(traces or []),
    }


def _init_bare_and_clones(tmp_path: Path, *, shallow_second: bool = False) -> tuple[Path, Path, Path]:
    bare = tmp_path / "origin.git"
    bare.mkdir()
    _git(bare, "init", "--bare", "-b", "main")

    seed = tmp_path / "seed"
    _git(tmp_path, "clone", str(bare), str(seed))
    _git(seed, "config", "user.name", "Seed Bot")
    _git(seed, "config", "user.email", "seed@example.com")

    data_dir = seed / "docs" / "data"
    bots_dir = data_dir / "bots"
    bots_dir.mkdir(parents=True)

    base_manifest = _make_manifest("2026-12-28T23:00:00Z")
    base_telemetry = _make_telemetry(
        "2026-12-28T23:00:00Z",
        traces=[
            {
                "timestamp": "2026-12-28T23:00:00Z",
                "bot": "turbo_margin",
                "symbol": "SOXL",
                "action": "HOLD",
                "score_bps_per_hr": 20.0,
                "p_kalman": 0.6,
                "reason": "base",
            }
        ],
    )
    (data_dir / "manifest.json").write_text(json.dumps(base_manifest, indent=2) + "\n")
    (data_dir / "quant_telemetry.json").write_text(json.dumps(base_telemetry, indent=2) + "\n")
    (bots_dir / "turbo_margin.json").write_text(
        json.dumps({"schema_version": "1.0", "updated_at": "2026-12-28T23:00:00Z", "run": "base"}) + "\n"
    )
    (bots_dir / "council.json").write_text(
        json.dumps({"schema_version": "1.0", "updated_at": "2026-12-27T20:28:38Z", "run": "base"}) + "\n"
    )

    _git(seed, "add", ".")
    _git(seed, "commit", "-m", "initial snapshot baseline")
    _git(seed, "push", "origin", "HEAD:main")

    clone_a = tmp_path / "clone_a"
    _git(tmp_path, "clone", str(bare), str(clone_a))
    _git(clone_a, "config", "user.name", "Daily Bot")
    _git(clone_a, "config", "user.email", "daily@example.com")

    clone_b = tmp_path / "clone_b"
    clone_cmd = ["clone"]
    if shallow_second:
        clone_cmd.extend(["--depth=1", f"file://{bare}", str(clone_b)])
    else:
        clone_cmd.extend([str(bare), str(clone_b)])
    _git(tmp_path, *clone_cmd)
    _git(clone_b, "config", "user.name", "Council Bot")
    _git(clone_b, "config", "user.email", "council@example.com")

    return bare, clone_a, clone_b


def test_merge_manifest_disjoint_bots_preserves_both_and_max_timestamp():
    base = _make_manifest("2026-12-28T23:00:00Z")
    remote = _make_manifest(
        "2026-12-28T23:57:01Z",
        turbo_ts="2026-12-28T23:56:56Z",
        crypto_ts="2026-12-28T23:57:01Z",
    )
    local = _make_manifest(
        "2026-12-28T23:59:21Z",
        council_ts="2026-12-28T23:59:21Z",
        council_approved=3,
    )

    merged = snapshot_sync.merge_manifest_json(base, local, remote)
    by_id = {b["id"]: b for b in merged["bots"]}

    assert merged["updated_at"] == "2026-12-28T23:59:21Z"
    assert [b["id"] for b in merged["bots"]] == ["turbo_margin", "crypto_turnover", "council"]
    assert by_id["turbo_margin"]["last_run_at"] == "2026-12-28T23:56:56Z"
    assert by_id["crypto_turnover"]["last_run_at"] == "2026-12-28T23:57:01Z"
    assert by_id["council"]["updated_at"] == "2026-12-28T23:59:21Z"
    assert by_id["council"]["summary"]["approved_count"] == 3


def test_merge_manifest_same_bot_conflict_keeps_newer_timestamp():
    base = _make_manifest("2026-12-28T23:00:00Z")
    remote_newer = _make_manifest(
        "2026-12-28T23:58:00Z",
        turbo_ts="2026-12-28T23:58:00Z",
        turbo_status="ok_remote",
    )
    local_older = _make_manifest(
        "2026-12-28T23:57:00Z",
        turbo_ts="2026-12-28T23:57:00Z",
        turbo_status="ok_local",
    )

    merged = snapshot_sync.merge_manifest_json(base, local_older, remote_newer)
    by_id = {b["id"]: b for b in merged["bots"]}
    assert by_id["turbo_margin"]["status"] == "ok_remote"
    assert by_id["turbo_margin"]["last_run_at"] == "2026-12-28T23:58:00Z"
    assert merged["updated_at"] == "2026-12-28T23:58:00Z"


def test_merge_quant_telemetry_concurrent_bots_reranks_and_merges_traces():
    base_trace = {
        "timestamp": "2026-12-28T23:00:00Z",
        "bot": "turbo_margin",
        "symbol": "SOXL",
        "action": "HOLD",
        "score_bps_per_hr": 20.0,
        "p_kalman": 0.6,
        "reason": "base",
    }
    remote_trace = {
        "timestamp": "2026-12-28T23:17:05Z",
        "bot": "turbo_margin",
        "symbol": "SOXL",
        "action": "BUY_LONG",
        "score_bps_per_hr": 45.0,
        "p_kalman": 0.72,
        "reason": "remote turbo run",
    }
    local_trace = {
        "timestamp": "2026-12-28T23:17:12Z",
        "bot": "crypto_turnover",
        "symbol": "BTC/USD",
        "action": "BUY_LONG",
        "score_bps_per_hr": 62.0,
        "p_kalman": 0.81,
        "reason": "local crypto run",
    }

    base = _make_telemetry("2026-12-28T23:00:00Z", turbo_score=20.0, crypto_score=15.0, traces=[base_trace])
    remote = _make_telemetry(
        "2026-12-28T23:17:05Z",
        turbo_score=45.0,
        crypto_score=15.0,
        turbo_ts="2026-12-28T23:17:05Z",
        traces=[remote_trace, base_trace],
    )
    local = _make_telemetry(
        "2026-12-28T23:17:12Z",
        turbo_score=20.0,
        crypto_score=62.0,
        crypto_ts="2026-12-28T23:17:12Z",
        traces=[local_trace, base_trace],
    )

    merged = snapshot_sync.merge_quant_telemetry_json(base, local, remote)

    assert merged["updated_at"] == "2026-12-28T23:17:12Z"
    assert merged["summary"]["total_candidates"] == 2
    assert merged["summary"]["positive_edge_count"] == 2
    # Both bots' updates survived and were globally re-ranked cleanly
    assert [(r["bot"], r["score_bps_per_hr"], r["rank"]) for r in merged["ranked_entries"]] == [
        ("crypto_turnover", 62.0, 1),
        ("turbo_margin", 45.0, 2),
    ]
    assert merged["kalman_by_bot"]["turbo_margin"][0]["t"] == "2026-12-28T23:17:05Z"
    assert merged["kalman_by_bot"]["crypto_turnover"][0]["t"] == "2026-12-28T23:17:12Z"
    assert merged["ensembles_by_bot"]["turbo_margin"]["score"] == 45.0
    assert merged["ensembles_by_bot"]["crypto_turnover"]["score"] == 62.0
    # Trace entries deduplicated and ordered newest-first
    assert [t["reason"] for t in merged["decision_trace"]] == [
        "local crypto run",
        "remote turbo run",
        "base",
    ]


def test_merge_snapshot_bytes_blocks_secret_leak(monkeypatch):
    monkeypatch.setenv("ALPACA_API_KEY", "PKTEST_SUPER_SECRET_12345")
    base = json.dumps(_make_manifest("2026-12-28T23:00:00Z")).encode()
    remote = json.dumps(_make_manifest("2026-12-28T23:10:00Z", turbo_ts="2026-12-28T23:10:00Z")).encode()
    bad_local = _make_manifest("2026-12-28T23:12:00Z", council_ts="2026-12-28T23:12:00Z")
    bad_local["bots"][2]["summary"]["leak"] = "PKTEST_SUPER_SECRET_12345"

    with pytest.raises(ValueError, match="Privacy guard"):
        snapshot_sync.merge_snapshot_bytes(
            "docs/data/manifest.json",
            base,
            json.dumps(bad_local).encode(),
            remote,
        )


def test_git_e2e_concurrent_council_and_daily_trade_shallow_clone(tmp_path):
    bare, clone_a, clone_b = _init_bare_and_clones(tmp_path, shallow_second=True)

    # Clone A (daily_trade) pushes turbo_margin + manifest update first
    daily_manifest = _make_manifest(
        "2026-12-28T23:57:01Z",
        turbo_ts="2026-12-28T23:56:56Z",
        crypto_ts="2026-12-28T23:57:01Z",
    )
    (clone_a / "docs/data/manifest.json").write_text(json.dumps(daily_manifest, indent=2) + "\n")
    (clone_a / "docs/data/bots/turbo_margin.json").write_text(
        json.dumps({"schema_version": "1.0", "updated_at": "2026-12-28T23:56:56Z", "run": "daily"}) + "\n"
    )
    _git(clone_a, "add", "docs/data/")
    _git(clone_a, "commit", "-m", "chore(data): update public bot signal snapshots [skip ci]")
    _git(clone_a, "push", "origin", "HEAD:main")

    # Clone B (agent_council, shallow clone on older commit) updates council.json + manifest.json
    council_manifest = _make_manifest(
        "2026-12-28T23:59:21Z",
        council_ts="2026-12-28T23:59:21Z",
        council_approved=2,
    )
    (clone_b / "docs/data/manifest.json").write_text(json.dumps(council_manifest, indent=2) + "\n")
    (clone_b / "docs/data/bots/council.json").write_text(
        json.dumps({"schema_version": "1.0", "updated_at": "2026-12-28T23:59:21Z", "run": "council"}) + "\n"
    )

    result = snapshot_sync.sync_and_push_snapshots(
        repo_dir=clone_b,
        paths=["docs/data/bots/council.json", "docs/data/manifest.json"],
        message="chore(data): update 7-agent AI council snapshot [skip ci]",
        base_delay_sec=0.0,
    )

    assert result.pushed is True
    assert result.attempts == 1
    assert result.commit_sha is not None
    assert not (clone_b / ".git" / "rebase-merge").exists()
    assert not (clone_b / ".git" / "rebase-apply").exists()

    # Verify remote main contains BOTH daily_trade and council updates
    verify_clone = tmp_path / "verify"
    _git(tmp_path, "clone", str(bare), str(verify_clone))
    final_manifest = json.loads((verify_clone / "docs/data/manifest.json").read_text())
    by_id = {b["id"]: b for b in final_manifest["bots"]}
    assert final_manifest["updated_at"] == "2026-12-28T23:59:21Z"
    assert by_id["turbo_margin"]["last_run_at"] == "2026-12-28T23:56:56Z"
    assert by_id["crypto_turnover"]["last_run_at"] == "2026-12-28T23:57:01Z"
    assert by_id["council"]["updated_at"] == "2026-12-28T23:59:21Z"
    assert by_id["council"]["summary"]["approved_count"] == 2
    assert json.loads((verify_clone / "docs/data/bots/turbo_margin.json").read_text())["run"] == "daily"
    assert json.loads((verify_clone / "docs/data/bots/council.json").read_text())["run"] == "council"


def test_git_e2e_retry_on_mid_flight_push_race(tmp_path, monkeypatch):
    bare, clone_a, clone_b = _init_bare_and_clones(tmp_path)

    # Clone B edits crypto_turnover in quant_telemetry + manifest
    local_manifest = _make_manifest("2026-12-28T23:17:12Z", crypto_ts="2026-12-28T23:17:12Z")
    local_tel = _make_telemetry(
        "2026-12-28T23:17:12Z",
        turbo_score=20.0,
        crypto_score=70.0,
        crypto_ts="2026-12-28T23:17:12Z",
        traces=[
            {
                "timestamp": "2026-12-28T23:17:12Z",
                "bot": "crypto_turnover",
                "symbol": "BTC/USD",
                "action": "BUY_LONG",
                "score_bps_per_hr": 70.0,
                "p_kalman": 0.85,
                "reason": "crypto race",
            }
        ],
    )
    (clone_b / "docs/data/manifest.json").write_text(json.dumps(local_manifest, indent=2) + "\n")
    (clone_b / "docs/data/quant_telemetry.json").write_text(json.dumps(local_tel, indent=2) + "\n")

    # Inject a real concurrent push from clone_a right before clone_b's FIRST `git push`
    real_run_git = snapshot_sync._run_git
    injected = {"done": False}
    sleeps: list[float] = []

    def racing_run_git(repo_dir: Path, args: list[str], *, check: bool = True):
        if not injected["done"] and args and args[0] == "push":
            injected["done"] = True
            remote_manifest = _make_manifest("2026-12-28T23:17:08Z", turbo_ts="2026-12-28T23:17:08Z")
            remote_tel = _make_telemetry(
                "2026-12-28T23:17:08Z",
                turbo_score=55.0,
                crypto_score=15.0,
                turbo_ts="2026-12-28T23:17:08Z",
                traces=[
                    {
                        "timestamp": "2026-12-28T23:17:08Z",
                        "bot": "turbo_margin",
                        "symbol": "SOXL",
                        "action": "BUY_LONG",
                        "score_bps_per_hr": 55.0,
                        "p_kalman": 0.77,
                        "reason": "turbo race",
                    }
                ],
            )
            (clone_a / "docs/data/manifest.json").write_text(json.dumps(remote_manifest, indent=2) + "\n")
            (clone_a / "docs/data/quant_telemetry.json").write_text(json.dumps(remote_tel, indent=2) + "\n")
            _git(clone_a, "add", "docs/data/")
            _git(clone_a, "commit", "-m", "chore(data): racing turbo push [skip ci]")
            _git(clone_a, "push", "origin", "HEAD:main")
        return real_run_git(repo_dir, args, check=check)

    monkeypatch.setattr(snapshot_sync, "_run_git", racing_run_git)

    result = snapshot_sync.sync_and_push_snapshots(
        repo_dir=clone_b,
        paths=["docs/data/"],
        message="chore(data): update crypto turnover & quant telemetry [skip ci]",
        max_attempts=4,
        base_delay_sec=0.25,
        sleep_fn=sleeps.append,
        jitter_fn=lambda: 0.05,
    )

    assert result.pushed is True
    assert result.attempts == 2
    assert sleeps == [pytest.approx(0.30)]

    verify_clone = tmp_path / "verify_race"
    _git(tmp_path, "clone", str(bare), str(verify_clone))
    final_manifest = json.loads((verify_clone / "docs/data/manifest.json").read_text())
    final_tel = json.loads((verify_clone / "docs/data/quant_telemetry.json").read_text())
    by_id = {b["id"]: b for b in final_manifest["bots"]}

    assert by_id["turbo_margin"]["last_run_at"] == "2026-12-28T23:17:08Z"
    assert by_id["crypto_turnover"]["last_run_at"] == "2026-12-28T23:17:12Z"
    assert [(r["bot"], r["score_bps_per_hr"], r["rank"]) for r in final_tel["ranked_entries"]] == [
        ("crypto_turnover", 70.0, 1),
        ("turbo_margin", 55.0, 2),
    ]
    assert [t["reason"] for t in final_tel["decision_trace"]][:2] == ["crypto race", "turbo race"]


def test_git_e2e_no_changes_skips_commit_and_push(tmp_path):
    _, clone_a, _ = _init_bare_and_clones(tmp_path)
    exit_code = snapshot_sync.main(
        [
            "--repo-dir",
            str(clone_a),
            "--message",
            "chore(data): no-op [skip ci]",
            "--paths",
            "docs/data/",
        ]
    )
    assert exit_code == 0


def test_git_e2e_non_retryable_auth_error_fails_fast(tmp_path, monkeypatch):
    _, clone_a, _ = _init_bare_and_clones(tmp_path)
    (clone_a / "docs/data/bots/council.json").write_text(
        json.dumps({"schema_version": "1.0", "updated_at": "2026-12-28T23:59:59Z"}) + "\n"
    )

    real_run_git = snapshot_sync._run_git
    push_calls = 0

    def auth_failing_run_git(repo_dir: Path, args: list[str], *, check: bool = True):
        nonlocal push_calls
        if args and args[0] == "push":
            push_calls += 1
            return subprocess.CompletedProcess(
                args=["git", *args],
                returncode=128,
                stdout=b"",
                stderr=b"remote: Permission to repo.git denied to github-actions[bot].\nfatal: unable to access: 403",
            )
        return real_run_git(repo_dir, args, check=check)

    monkeypatch.setattr(snapshot_sync, "_run_git", auth_failing_run_git)

    with pytest.raises(snapshot_sync.SnapshotSyncError, match="403"):
        snapshot_sync.sync_and_push_snapshots(
            repo_dir=clone_a,
            paths=["docs/data/"],
            message="chore(data): test auth error [skip ci]",
            max_attempts=5,
            base_delay_sec=0.0,
        )

    assert push_calls == 1
    assert _git(clone_a, "status", "--porcelain") == ""


def test_workflow_files_use_snapshot_sync_and_no_broken_rebase_true():
    repo_root = common.DOCS_DATA_DIR.parent.parent
    workflows = [
        ".github/workflows/agent_council.yml",
        ".github/workflows/daily_trade.yml",
        ".github/workflows/turbo_margin.yml",
        ".github/workflows/crypto_turnover.yml",
    ]
    for rel in workflows:
        wf_path = repo_root / rel
        raw = wf_path.read_text(encoding="utf-8")
        parsed = yaml.safe_load(raw)
        assert isinstance(parsed, dict), f"{rel} did not parse as YAML mapping"
        assert "git pull --rebase origin main || true" not in raw, f"{rel} still has broken rebase || true"
        assert "python -m bot.snapshot_sync" in raw, f"{rel} does not invoke python -m bot.snapshot_sync"
