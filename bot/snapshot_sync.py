"""
Concurrent-safe Git snapshot synchronization for scheduled GitHub Actions workflows.

Replaces ad-hoc `git pull --rebase origin main || true && git push` snippets that
leave Git in a broken mid-rebase state whenever two scheduled workflows update
`docs/data/manifest.json` or `docs/data/quant_telemetry.json` concurrently.

Algorithm:
1. Capture locally modified/added snapshot files under the requested paths along
   with their base (`HEAD`) contents before touching Git history.
2. Retry up to `max_attempts` times with exponential backoff + jitter:
   a. Fetch latest `origin/<branch>` and hard-reset cleanly onto `FETCH_HEAD`
      (never entering a rebase state).
   b. Re-apply captured changes onto `FETCH_HEAD` using 3-way semantic merges for
      `docs/data/manifest.json` and `docs/data/quant_telemetry.json`, plus
      newer-timestamp preservation for individual bot JSON snapshots.
   c. Enforce the public snapshot privacy guard before writing merged JSON.
   d. Commit and `git push <remote> HEAD:<branch>`.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bot import common, quant_engine

DEFAULT_AUTHOR_NAME = "github-actions[bot]"
DEFAULT_AUTHOR_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"
DEFAULT_REMOTE = "origin"
DEFAULT_BRANCH = "main"
DEFAULT_MAX_ATTEMPTS = 5
DEFAULT_BASE_DELAY_SEC = 1.0

_MIN_UTC = datetime.min.replace(tzinfo=UTC)


class SnapshotSyncError(RuntimeError):
    """Raised when snapshot synchronization cannot complete cleanly."""


@dataclass(frozen=True)
class SyncResult:
    pushed: bool
    commit_sha: str | None
    changed_files: list[str]
    attempts: int
    skipped_reason: str | None = None


def parse_iso_timestamp(value: Any) -> datetime | None:
    """Parse an ISO-8601 timestamp string into a timezone-aware UTC datetime."""
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _pick_max_iso_timestamp(*values: Any) -> str:
    """Return the string representation of the newest ISO timestamp among `values`."""
    best_str: str | None = None
    best_dt: datetime | None = None
    fallback_str: str | None = None

    for val in values:
        if not isinstance(val, str) or not val.strip():
            continue
        cleaned = val.strip()
        if fallback_str is None:
            fallback_str = cleaned
        parsed = parse_iso_timestamp(cleaned)
        if parsed is not None and (best_dt is None or parsed > best_dt):
            best_dt = parsed
            best_str = cleaned

    if best_str is not None:
        return best_str
    if fallback_str is not None:
        return fallback_str
    return common.utc_now_iso()


def _extract_bot_entry_timestamp(entry: dict[str, Any]) -> datetime | None:
    """Extract the newest timestamp from a manifest bot entry (`last_run_at` / `updated_at`)."""
    candidates = [
        parse_iso_timestamp(entry.get("last_run_at")),
        parse_iso_timestamp(entry.get("updated_at")),
    ]
    valid = [dt for dt in candidates if dt is not None]
    return max(valid) if valid else None


def _bots_by_id(manifest: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    if not isinstance(manifest, dict):
        return {}
    bots = manifest.get("bots")
    if not isinstance(bots, list):
        return {}
    return {
        str(b["id"]): b
        for b in bots
        if isinstance(b, dict) and isinstance(b.get("id"), str) and b["id"]
    }


def merge_manifest_json(
    base: dict[str, Any] | None,
    local: dict[str, Any],
    remote: dict[str, Any],
) -> dict[str, Any]:
    """
    3-way semantic merge for `docs/data/manifest.json`.

    - Preserves all remote bot entries that were NOT modified by this local run.
    - Upserts bot entries modified by this local run; if both local and remote
      modified the same bot entry relative to `base`, keeps the one with the
      newer `last_run_at`/`updated_at` timestamp (ties prefer `local`).
    - Orders bots using `common.MANIFEST_BOT_ORDER` followed by sorted extras.
    - Sets top-level `updated_at` to the maximum ISO timestamp across local,
      remote, and all merged bot entries.
    """
    base_map = _bots_by_id(base)
    local_map = _bots_by_id(local)
    remote_map = _bots_by_id(remote)

    local_changed_ids = {
        bid for bid, entry in local_map.items() if base_map.get(bid) != entry
    }

    merged_by_id: dict[str, dict[str, Any]] = dict(remote_map)

    for bid, local_entry in local_map.items():
        if bid not in merged_by_id:
            merged_by_id[bid] = local_entry
            continue
        if bid not in local_changed_ids:
            continue

        remote_entry = remote_map[bid]
        remote_changed = base_map.get(bid) != remote_entry
        if not remote_changed:
            merged_by_id[bid] = local_entry
            continue

        local_ts = _extract_bot_entry_timestamp(local_entry)
        remote_ts = _extract_bot_entry_timestamp(remote_entry)
        if remote_ts is not None and (local_ts is None or remote_ts > local_ts):
            merged_by_id[bid] = remote_entry
        else:
            merged_by_id[bid] = local_entry

    ordered_bots: list[dict[str, Any]] = []
    remaining = dict(merged_by_id)
    for known_id in common.MANIFEST_BOT_ORDER:
        if known_id in remaining:
            ordered_bots.append(remaining.pop(known_id))
    for extra_id in sorted(remaining.keys()):
        ordered_bots.append(remaining[extra_id])

    timestamp_candidates: list[Any] = [
        remote.get("updated_at") if isinstance(remote, dict) else None,
        local.get("updated_at") if isinstance(local, dict) else None,
    ]
    for bot_entry in ordered_bots:
        timestamp_candidates.append(bot_entry.get("last_run_at"))
        timestamp_candidates.append(bot_entry.get("updated_at"))

    schema_version = (
        (local.get("schema_version") if isinstance(local, dict) else None)
        or (remote.get("schema_version") if isinstance(remote, dict) else None)
        or common.SCHEMA_VERSION
    )

    return {
        "schema_version": schema_version,
        "updated_at": _pick_max_iso_timestamp(*timestamp_candidates),
        "bots": ordered_bots,
    }


def _normalize_bot_ranked(
    doc: dict[str, Any] | None,
    bot_id: str,
) -> list[dict[str, Any]]:
    """Return a bot's ranked_entries stripped of global `rank` for change detection."""
    if not isinstance(doc, dict):
        return []
    entries = doc.get("ranked_entries")
    if not isinstance(entries, list):
        return []
    return [
        {k: v for k, v in item.items() if k != "rank"}
        for item in entries
        if isinstance(item, dict) and item.get("bot") == bot_id
    ]


def _bot_ids_in_telemetry(doc: dict[str, Any] | None) -> set[str]:
    if not isinstance(doc, dict):
        return set()
    ids: set[str] = set()
    for item in doc.get("ranked_entries") or []:
        if isinstance(item, dict) and isinstance(item.get("bot"), str) and item["bot"]:
            ids.add(item["bot"])
    for key in ("kalman_by_bot", "ensembles_by_bot"):
        mapping = doc.get(key)
        if isinstance(mapping, dict):
            ids.update(str(k) for k in mapping if k)
    return ids


def _bot_telemetry_signature(doc: dict[str, Any] | None, bot_id: str) -> tuple[Any, Any, Any]:
    kalman = (doc.get("kalman_by_bot") or {}).get(bot_id) if isinstance(doc, dict) else None
    ensemble = (doc.get("ensembles_by_bot") or {}).get(bot_id) if isinstance(doc, dict) else None
    return (_normalize_bot_ranked(doc, bot_id), kalman, ensemble)


def _latest_bot_trace_ts(doc: dict[str, Any] | None, bot_id: str) -> datetime | None:
    if not isinstance(doc, dict):
        return None
    best: datetime | None = None
    for item in doc.get("decision_trace") or []:
        if isinstance(item, dict) and item.get("bot") == bot_id:
            ts = parse_iso_timestamp(item.get("timestamp"))
            if ts is not None and (best is None or ts > best):
                best = ts
    return best


def merge_quant_telemetry_json(
    base: dict[str, Any] | None,
    local: dict[str, Any],
    remote: dict[str, Any],
) -> dict[str, Any]:
    """
    3-way semantic merge for `docs/data/quant_telemetry.json`.

    - Preserves per-bot `ranked_entries`, `kalman_by_bot`, and `ensembles_by_bot`
      from `remote` for bots untouched by this local run, and applies local updates
      for bots modified by this run (using latest bot timestamp on same-bot races).
    - Re-ranks combined `ranked_entries` via `quant_engine.rank_candidates` and
      recomputes `summary` counters cleanly.
    - Deduplicates and interleaves `decision_trace` entries newest-first, capped
      at `quant_engine.MAX_TRACE_ENTRIES`.
    """
    all_bots = _bot_ids_in_telemetry(base) | _bot_ids_in_telemetry(local) | _bot_ids_in_telemetry(remote)
    local_bots_to_take: set[str] = set()

    for bot_id in all_bots:
        local_sig = _bot_telemetry_signature(local, bot_id)
        base_sig = _bot_telemetry_signature(base, bot_id)
        remote_sig = _bot_telemetry_signature(remote, bot_id)

        local_changed = local_sig != base_sig
        if not local_changed:
            continue

        remote_changed = remote_sig != base_sig
        if not remote_changed:
            local_bots_to_take.add(bot_id)
            continue

        local_ts = _latest_bot_trace_ts(local, bot_id)
        remote_ts = _latest_bot_trace_ts(remote, bot_id)
        if local_ts is None and remote_ts is None:
            local_ts = parse_iso_timestamp(local.get("updated_at"))
            remote_ts = parse_iso_timestamp(remote.get("updated_at"))
        if remote_ts is not None and (local_ts is None or remote_ts > local_ts):
            continue
        local_bots_to_take.add(bot_id)

    remote_ranked = [
        item
        for item in (remote.get("ranked_entries") or [])
        if isinstance(item, dict) and item.get("bot") not in local_bots_to_take
    ]
    local_ranked = [
        item
        for item in (local.get("ranked_entries") or [])
        if isinstance(item, dict) and item.get("bot") in local_bots_to_take
    ]
    ranking_result = quant_engine.rank_candidates(remote_ranked + local_ranked)

    kalman_by_bot: dict[str, Any] = dict(remote.get("kalman_by_bot") or {})
    local_kalman = local.get("kalman_by_bot") or {}
    for bot_id in local_bots_to_take:
        if bot_id in local_kalman:
            kalman_by_bot[bot_id] = local_kalman[bot_id]

    ensembles_by_bot: dict[str, Any] = dict(remote.get("ensembles_by_bot") or {})
    local_ensembles = local.get("ensembles_by_bot") or {}
    for bot_id in local_bots_to_take:
        if bot_id in local_ensembles:
            ensembles_by_bot[bot_id] = local_ensembles[bot_id]

    seen_traces: set[str] = set()
    merged_trace: list[dict[str, Any]] = []
    for source in (local.get("decision_trace") or [], remote.get("decision_trace") or []):
        for entry in source:
            if not isinstance(entry, dict):
                continue
            key = json.dumps(entry, sort_keys=True, separators=(",", ":"))
            if key in seen_traces:
                continue
            seen_traces.add(key)
            merged_trace.append(entry)

    merged_trace.sort(
        key=lambda e: parse_iso_timestamp(e.get("timestamp")) or _MIN_UTC,
        reverse=True,
    )
    merged_trace = merged_trace[: quant_engine.MAX_TRACE_ENTRIES]

    formula = (
        local.get("formula")
        or remote.get("formula")
        or {
            "ensemble": "ln(p_Up / p_Down) = F_0 + eta * sum(w_i * f_i(x))",
            "turnover": "Score = (p * TP% - (1 - p) * SL% - fee%) / hold_hours",
            "kalman": "1D scalar Kalman filter in logit space (Q=0.06, R=0.30)",
        }
    )

    return {
        "schema_version": (
            local.get("schema_version")
            or remote.get("schema_version")
            or common.SCHEMA_VERSION
        ),
        "updated_at": _pick_max_iso_timestamp(
            remote.get("updated_at"),
            local.get("updated_at"),
        ),
        "formula": formula,
        "summary": {
            "total_candidates": ranking_result["total_candidates"],
            "positive_edge_count": ranking_result["positive_count"],
            "skipped_negative_edge": ranking_result["skipped_negative_edge"],
            "active_bots": sorted(
                {str(r.get("bot")) for r in ranking_result["ranked"] if r.get("bot")}
            ),
        },
        "ranked_entries": ranking_result["ranked"],
        "kalman_by_bot": kalman_by_bot,
        "ensembles_by_bot": ensembles_by_bot,
        "decision_trace": merged_trace,
    }


def _try_parse_json_dict(raw: bytes | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _serialize_safe_json_bytes(payload: dict[str, Any]) -> bytes:
    common.assert_public_snapshot_safe(payload)
    serialized = json.dumps(payload, indent=2) + "\n"
    for sec in common._get_active_secrets():
        if sec in serialized:
            raise ValueError("Privacy guard blocked secret credential leak in merged JSON")
    return serialized.encode("utf-8")


def merge_snapshot_bytes(
    rel_path: str,
    base_bytes: bytes | None,
    local_bytes: bytes,
    remote_bytes: bytes | None,
) -> bytes:
    """
    Merge a single snapshot file against `remote_bytes` using `base_bytes` as LCA.

    - If remote did not change the file (`remote_bytes == base_bytes`) or remote
      doesn't have the file yet, returns `local_bytes`.
    - For `manifest.json` and `quant_telemetry.json`, performs 3-way semantic JSON
      merge with privacy enforcement.
    - For other JSON snapshots with `updated_at`, keeps `remote_bytes` only if
      remote is strictly newer than local.
    """
    if remote_bytes is None or remote_bytes == base_bytes:
        return local_bytes

    posix_path = rel_path.replace("\\", "/")

    if posix_path == "manifest.json" or posix_path.endswith("/manifest.json"):
        local_obj = _try_parse_json_dict(local_bytes)
        remote_obj = _try_parse_json_dict(remote_bytes)
        if local_obj is not None and remote_obj is not None:
            base_obj = _try_parse_json_dict(base_bytes)
            merged = merge_manifest_json(base_obj, local_obj, remote_obj)
            return _serialize_safe_json_bytes(merged)

    if posix_path == "quant_telemetry.json" or posix_path.endswith("/quant_telemetry.json"):
        local_obj = _try_parse_json_dict(local_bytes)
        remote_obj = _try_parse_json_dict(remote_bytes)
        if local_obj is not None and remote_obj is not None:
            base_obj = _try_parse_json_dict(base_bytes)
            merged = merge_quant_telemetry_json(base_obj, local_obj, remote_obj)
            return _serialize_safe_json_bytes(merged)

    if posix_path.endswith(".json"):
        local_obj = _try_parse_json_dict(local_bytes)
        remote_obj = _try_parse_json_dict(remote_bytes)
        if local_obj is not None and remote_obj is not None:
            local_ts = parse_iso_timestamp(local_obj.get("updated_at"))
            remote_ts = parse_iso_timestamp(remote_obj.get("updated_at"))
            if local_ts is not None and remote_ts is not None and remote_ts > local_ts:
                return remote_bytes

    return local_bytes


def _run_git(
    repo_dir: Path,
    args: list[str],
    *,
    check: bool = True,
) -> subprocess.CompletedProcess[bytes]:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo_dir),
        capture_output=True,
        check=False,
    )
    if check and proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        stdout = proc.stdout.decode("utf-8", errors="replace").strip()
        detail = stderr or stdout or f"exit code {proc.returncode}"
        raise SnapshotSyncError(f"git {' '.join(args)} failed: {detail}")
    return proc


def _abort_stale_rebase_if_present(repo_dir: Path) -> None:
    git_dir_proc = _run_git(repo_dir, ["rev-parse", "--git-dir"], check=False)
    if git_dir_proc.returncode != 0:
        return
    git_dir_raw = git_dir_proc.stdout.decode("utf-8", errors="replace").strip()
    git_dir = Path(git_dir_raw)
    if not git_dir.is_absolute():
        git_dir = repo_dir / git_dir
    if (git_dir / "rebase-merge").exists() or (git_dir / "rebase-apply").exists():
        _run_git(repo_dir, ["rebase", "--abort"], check=False)


def _git_show_head_bytes(repo_dir: Path, rel_path: str) -> bytes | None:
    proc = _run_git(repo_dir, ["show", f"HEAD:{rel_path}"], check=False)
    if proc.returncode != 0:
        return None
    return proc.stdout


def _collect_changed_files(
    repo_dir: Path,
    paths: list[str],
) -> tuple[dict[str, bytes | None], dict[str, bytes | None]]:
    """
    Collect all modified, added, or deleted files under `paths` relative to `HEAD`.

    Returns `(base_bytes_by_path, local_bytes_by_path)`.
    """
    proc = _run_git(repo_dir, ["status", "--porcelain=v1", "-z", "-uall", "--", *paths])
    tokens = proc.stdout.decode("utf-8", errors="surrogateescape").split("\0")

    base_bytes: dict[str, bytes | None] = {}
    local_bytes: dict[str, bytes | None] = {}

    idx = 0
    while idx < len(tokens):
        entry = tokens[idx]
        idx += 1
        if not entry or len(entry) < 4:
            continue
        status = entry[:2]
        rel_path = entry[3:].replace("\\", "/")

        # In `-z` porcelain v1, rename/copy entries emit an extra NUL-separated orig path
        if status[0] in ("R", "C") or status[1] in ("R", "C"):
            idx += 1

        if status == "??":
            base_bytes[rel_path] = None
            target = repo_dir / rel_path
            if target.is_file():
                local_bytes[rel_path] = target.read_bytes()
            continue

        base_bytes[rel_path] = _git_show_head_bytes(repo_dir, rel_path)
        target = repo_dir / rel_path
        if "D" in status or not target.exists():
            local_bytes[rel_path] = None
        elif target.is_file():
            local_bytes[rel_path] = target.read_bytes()

    return base_bytes, local_bytes


def _is_retryable_push_error(err_text: str) -> bool:
    lower = err_text.lower()
    non_retryable_markers = (
        "authentication failed",
        "permission denied",
        "permission to ",
        "403",
        "401",
        "repository not found",
        "invalid username or password",
        "could not read username",
    )
    if any(marker in lower for marker in non_retryable_markers):
        return False

    retryable_markers = (
        "non-fast-forward",
        "fetch first",
        "rejected",
        "cannot lock ref",
        "failed to push some refs",
        "remote ref",
        "could not resolve host",
        "connection reset",
        "timed out",
        "502",
        "503",
        "504",
    )
    return any(marker in lower for marker in retryable_markers)


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    tmp_path.write_bytes(data)
    os.replace(tmp_path, target_path)


def sync_and_push_snapshots(
    *,
    repo_dir: Path | str,
    paths: list[str],
    message: str,
    remote: str = DEFAULT_REMOTE,
    branch: str = DEFAULT_BRANCH,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    base_delay_sec: float = DEFAULT_BASE_DELAY_SEC,
    author_name: str = DEFAULT_AUTHOR_NAME,
    author_email: str = DEFAULT_AUTHOR_EMAIL,
    sleep_fn: Callable[[float], None] = time.sleep,
    jitter_fn: Callable[[], float] | None = None,
) -> SyncResult:
    """
    Commit and push locally updated snapshot files safely onto `<remote>/<branch>`.

    Retries on concurrent remote updates by fetching latest `FETCH_HEAD`, hard-resetting
    cleanly (never rebasing), semantically merging shared JSON files, committing, and
    pushing `HEAD:<branch>`.
    """
    repo_path = Path(repo_dir).resolve()
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")
    if not paths:
        raise ValueError("paths must be non-empty")

    _abort_stale_rebase_if_present(repo_path)

    base_bytes, local_bytes = _collect_changed_files(repo_path, paths)
    if not local_bytes:
        return SyncResult(
            pushed=False,
            commit_sha=None,
            changed_files=[],
            attempts=0,
            skipped_reason="no_changes",
        )

    changed_list = sorted(local_bytes.keys())
    rng_jitter = jitter_fn if jitter_fn is not None else (lambda: random.uniform(0.0, 0.5))
    last_error = "unknown push error"

    for attempt in range(1, max_attempts + 1):
        fetch_proc = _run_git(repo_path, ["fetch", remote, branch], check=False)
        if fetch_proc.returncode != 0:
            err_text = fetch_proc.stderr.decode("utf-8", errors="replace").strip()
            last_error = f"git fetch {remote} {branch} failed: {err_text}"
            if attempt < max_attempts and _is_retryable_push_error(err_text):
                delay = (
                    base_delay_sec * (2 ** (attempt - 1)) + rng_jitter()
                    if base_delay_sec > 0
                    else 0.0
                )
                if delay > 0:
                    sleep_fn(delay)
                continue
            raise SnapshotSyncError(last_error)

        # Remove newly created untracked files before reset so git reset never collides
        for rel_path in changed_list:
            if base_bytes.get(rel_path) is None:
                candidate = repo_path / rel_path
                if candidate.exists():
                    candidate.unlink()

        _run_git(repo_path, ["reset", "--hard", "FETCH_HEAD"])

        for rel_path in changed_list:
            target = repo_path / rel_path
            local_content = local_bytes[rel_path]
            if local_content is None:
                if target.exists():
                    target.unlink()
                continue

            remote_content = target.read_bytes() if target.exists() else None
            merged_content = merge_snapshot_bytes(
                rel_path=rel_path,
                base_bytes=base_bytes.get(rel_path),
                local_bytes=local_content,
                remote_bytes=remote_content,
            )
            _atomic_write_bytes(target, merged_content)

        _run_git(repo_path, ["add", "-A", "--", *changed_list])
        diff_proc = _run_git(repo_path, ["diff", "--staged", "--quiet"], check=False)
        if diff_proc.returncode == 0:
            return SyncResult(
                pushed=False,
                commit_sha=None,
                changed_files=[],
                attempts=attempt,
                skipped_reason="already_up_to_date",
            )

        _run_git(
            repo_path,
            [
                "-c",
                f"user.name={author_name}",
                "-c",
                f"user.email={author_email}",
                "commit",
                "-m",
                message,
            ],
        )

        push_proc = _run_git(
            repo_path,
            ["push", remote, f"HEAD:{branch}"],
            check=False,
        )
        if push_proc.returncode == 0:
            sha = _run_git(repo_path, ["rev-parse", "HEAD"]).stdout.decode("utf-8").strip()
            return SyncResult(
                pushed=True,
                commit_sha=sha,
                changed_files=changed_list,
                attempts=attempt,
            )

        err_text = (
            push_proc.stderr.decode("utf-8", errors="replace").strip()
            or push_proc.stdout.decode("utf-8", errors="replace").strip()
        )
        last_error = f"git push {remote} HEAD:{branch} failed: {err_text}"

        if attempt < max_attempts and _is_retryable_push_error(err_text):
            print(
                f"[snapshot_sync] Push rejected on attempt {attempt}/{max_attempts}; "
                f"re-syncing with {remote}/{branch}...",
                file=sys.stderr,
            )
            delay = (
                base_delay_sec * (2 ** (attempt - 1)) + rng_jitter()
                if base_delay_sec > 0
                else 0.0
            )
            if delay > 0:
                sleep_fn(delay)
            continue

        # Leave repository clean at FETCH_HEAD rather than with an unpushed commit
        _run_git(repo_path, ["reset", "--hard", "FETCH_HEAD"], check=False)
        raise SnapshotSyncError(last_error)

    _run_git(repo_path, ["reset", "--hard", "FETCH_HEAD"], check=False)
    raise SnapshotSyncError(
        f"Failed to push snapshots after {max_attempts} attempts: {last_error}"
    )


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Commit and push updated public JSON snapshots with semantic merge & retries."
    )
    parser.add_argument(
        "--message",
        "-m",
        required=True,
        help="Git commit message.",
    )
    parser.add_argument(
        "--paths",
        nargs="+",
        required=True,
        help="Repository-relative file or directory paths to sync.",
    )
    parser.add_argument("--remote", default=DEFAULT_REMOTE, help="Git remote (default: origin).")
    parser.add_argument("--branch", default=DEFAULT_BRANCH, help="Target branch (default: main).")
    parser.add_argument(
        "--max-attempts",
        type=int,
        default=DEFAULT_MAX_ATTEMPTS,
        help=f"Maximum push attempts (default: {DEFAULT_MAX_ATTEMPTS}).",
    )
    parser.add_argument(
        "--base-delay",
        type=float,
        default=DEFAULT_BASE_DELAY_SEC,
        help=f"Base backoff delay in seconds (default: {DEFAULT_BASE_DELAY_SEC}).",
    )
    parser.add_argument(
        "--repo-dir",
        default=".",
        help="Path to the Git repository root (default: current directory).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    try:
        result = sync_and_push_snapshots(
            repo_dir=args.repo_dir,
            paths=args.paths,
            message=args.message,
            remote=args.remote,
            branch=args.branch,
            max_attempts=args.max_attempts,
            base_delay_sec=args.base_delay,
        )
    except (SnapshotSyncError, ValueError) as exc:
        print(f"[snapshot_sync] ERROR: {exc}", file=sys.stderr)
        return 1

    if result.pushed:
        short_sha = (result.commit_sha or "")[:8]
        print(
            f"[snapshot_sync] Pushed {short_sha} to {args.remote}/{args.branch} "
            f"({len(result.changed_files)} file(s), attempt {result.attempts}/{args.max_attempts})."
        )
    else:
        print(
            f"[snapshot_sync] No commit pushed ({result.skipped_reason or 'no_changes'})."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
