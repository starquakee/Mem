from __future__ import annotations

import json
import os
import secrets
import shutil
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from mem.context import ContextManager
from mem.dream_audit import ACTIVE_STATUSES, audit_notes
from mem.dream_consolidate import consolidate_wiki
from mem.dream_curate import curate_context
from mem.llm import Dreamer, DreamerError
from mem.models import DreamRun, now_iso
from mem.notes import NoteStore
from mem.store import SNAPSHOT_ENTRIES, MemStore, _fsync_dir, _remove_path, atomic_write_text
from mem.wiki import WikiStore

LOCK_FILENAME = ".dream.lock"
STAGING_MEM_DIR = "staging"

__all__ = [
    "LOCK_FILENAME",
    "DreamLockError",
    "list_dream_runs",
    "rollback_dream",
    "run_dream",
]


class DreamLockError(RuntimeError):
    """Raised when another dream or rollback already holds the store lockfile."""


def _dump_json(payload: dict[str, Any]) -> str:
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _new_run_id(store: MemStore) -> str:
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    while True:
        candidate = f"run-{stamp}-{secrets.token_hex(3)}"
        if not (store.runs_dir / f"{candidate}.json").exists() and not (
            store.snapshots_dir / candidate
        ).exists():
            return candidate


@contextmanager
def _dream_lock(store: MemStore) -> Iterator[Path]:
    lock_path = store.mem_dir / LOCK_FILENAME
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except FileExistsError as exc:
        raise DreamLockError(
            f"Another dream or rollback is in progress (lockfile {lock_path} exists)"
        ) from exc
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{os.getpid()}\n")
            handle.flush()
            os.fsync(handle.fileno())
        yield lock_path
    finally:
        try:
            lock_path.unlink()
        except FileNotFoundError:
            pass


def _build_staging_store(store: MemStore, staging_root: Path) -> MemStore:
    staging_store = MemStore(staging_root, mem_dir=STAGING_MEM_DIR)
    shutil.copy2(store.config_path, staging_store.config_path)
    if store.memory_path.is_file():
        shutil.copy2(store.memory_path, staging_store.memory_path)
    for name in ("transcripts", "notes", "wiki"):
        source = store.mem_dir / name
        if source.is_dir():
            shutil.copytree(
                source,
                staging_store.mem_dir / name,
                symlinks=True,
                dirs_exist_ok=True,
            )
    return staging_store


def _swap_mutable_layers(store: MemStore, staging_store: MemStore) -> None:
    commit_staging = Path(tempfile.mkdtemp(dir=store.mem_dir, prefix=".dream-commit-"))
    commit_backup = Path(tempfile.mkdtemp(dir=store.mem_dir, prefix=".dream-backup-"))
    backed_up: list[str] = []
    swapped: list[str] = []
    try:
        for name in SNAPSHOT_ENTRIES:
            source = staging_store.mem_dir / name
            target = commit_staging / name
            if source.is_dir():
                shutil.copytree(source, target, symlinks=True)
            else:
                shutil.copy2(source, target)

        for name in SNAPSHOT_ENTRIES:
            live = store.mem_dir / name
            if live.exists() or live.is_symlink():
                os.replace(live, commit_backup / name)
                backed_up.append(name)

        for name in SNAPSHOT_ENTRIES:
            os.replace(commit_staging / name, store.mem_dir / name)
            swapped.append(name)
    except BaseException:
        for name in reversed(swapped):
            _remove_path(store.mem_dir / name)
        for name in reversed(backed_up):
            os.replace(commit_backup / name, store.mem_dir / name)
        raise
    finally:
        shutil.rmtree(commit_staging, ignore_errors=True)
        shutil.rmtree(commit_backup, ignore_errors=True)

    for name in ("notes", "wiki"):
        _fsync_dir(store.mem_dir / name)
    _fsync_dir(store.mem_dir)


def _collect_counts(store: MemStore, stages: list[dict[str, Any]]) -> dict[str, int]:
    notes = NoteStore(store).list()
    pages = WikiStore(store).list()
    usage = ContextManager(store).measure(ContextManager(store).load(strict=False))
    by_name = {stage["name"]: stage for stage in stages}
    audit = by_name.get("audit", {})
    consolidate = by_name.get("consolidate", {})
    curate = by_name.get("curate", {})
    return {
        "notes": len(notes),
        "notes_active": sum(1 for note in notes if note.status in ACTIVE_STATUSES),
        "notes_verified": sum(1 for note in notes if note.status == "verified"),
        "notes_unverified": sum(1 for note in notes if note.status == "unverified"),
        "notes_stale": sum(1 for note in notes if note.status == "stale"),
        "notes_checked": int(audit.get("checked", 0)),
        "notes_corrected": int(audit.get("corrected", 0)),
        "notes_archived": int(consolidate.get("notes_archived", 0)),
        "notes_demoted": len(curate.get("demoted", [])),
        "wiki_pages": len(pages),
        "wiki_upserted": int(consolidate.get("pages_upserted", 0))
        + len(curate.get("wiki_upserted", [])),
        "links_repaired": int(consolidate.get("links_repaired", 0)),
        "memory_lines": usage.lines,
        "memory_bytes": usage.bytes,
    }


def list_dream_runs(store: MemStore) -> list[DreamRun]:
    """Return all persisted dream run reports sorted chronologically by (started_at, run_id)."""
    directory = store.runs_dir
    if not directory.is_dir():
        return []
    runs: list[DreamRun] = []
    for path in directory.glob("*.json"):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Corrupt dream run report {path}: {exc}") from exc
        runs.append(DreamRun.from_dict(data))
    runs.sort(key=lambda run: (run.started_at, run.run_id))
    return runs


def run_dream(store: MemStore, dreamer: Dreamer) -> DreamRun:
    """Run audit -> consolidate -> curate on an isolated staging copy, then commit atomically.

    The pre-dream state of ``MEMORY.md``, ``notes/``, and ``wiki/`` is snapshotted to
    ``.mem/snapshots/<run_id>/``. Any stage validation error, commit swap failure, or
    report write failure leaves the live store untouched and removes temporary artifacts.
    """
    if not isinstance(store, MemStore):
        raise ValueError(f"store must be a MemStore, got {type(store).__name__}")
    if not callable(getattr(dreamer, "complete_json", None)):
        raise ValueError("dreamer must provide a callable complete_json(stage, payload)")

    with _dream_lock(store):
        started_at = now_iso()
        before_memory_md = ContextManager(store).load(strict=False)
        run_id = _new_run_id(store)
        stages: list[dict[str, Any]] = []
        actions: list[dict[str, Any]] = []
        staging_root: Path | None = None
        snapshot_created = False
        committed = False

        try:
            store.create_snapshot(run_id)
            snapshot_created = True

            staging_root = Path(tempfile.mkdtemp(dir=store.mem_dir, prefix=".dream-staging-"))
            staging_store = _build_staging_store(store, staging_root)

            stage_start = time.perf_counter()
            audit_result = audit_notes(staging_store, dreamer)
            stages.append(
                {
                    "name": "audit",
                    "status": "completed",
                    "duration_ms": round((time.perf_counter() - stage_start) * 1000, 3),
                    **audit_result.to_dict(),
                }
            )
            for item in audit_result.items:
                actions.append({"stage": "audit", "op": "correct_note", **item})

            stage_start = time.perf_counter()
            consolidate_result = consolidate_wiki(staging_store, dreamer)
            stages.append(
                {
                    "name": "consolidate",
                    "status": "completed",
                    "duration_ms": round((time.perf_counter() - stage_start) * 1000, 3),
                    **consolidate_result.to_dict(),
                }
            )
            actions.extend({"stage": "consolidate", **item} for item in consolidate_result.items)

            stage_start = time.perf_counter()
            curate_result = curate_context(staging_store, dreamer)
            stages.append(
                {
                    "name": "curate",
                    "status": "completed",
                    "duration_ms": round((time.perf_counter() - stage_start) * 1000, 3),
                    **curate_result.to_dict(),
                }
            )
            actions.append(
                {
                    "stage": "curate",
                    "op": "curate_memory",
                    "promoted": list(curate_result.promoted),
                    "demoted": list(curate_result.demoted),
                    "wiki_upserted": list(curate_result.wiki_upserted),
                }
            )

            staging_context = ContextManager(staging_store)
            after_memory_md = staging_context.load(strict=True)
            broken = staging_context.broken_links()
            if broken:
                raise DreamerError(
                    f"Staged MEMORY.md contains broken wiki links: {', '.join(broken)}"
                )
            bloat_check = WikiStore(staging_store).bloat_check()

            _swap_mutable_layers(store, staging_store)
            committed = True

            run = DreamRun(
                run_id=run_id,
                status="completed",
                started_at=started_at,
                finished_at=now_iso(),
                stages=stages,
                counts=_collect_counts(store, stages),
                before_memory_md=before_memory_md,
                after_memory_md=after_memory_md,
                bloat_check=bloat_check,
                snapshot_id=run_id,
                actions=actions,
            )
            try:
                atomic_write_text(store.runs_dir / f"{run_id}.json", _dump_json(run.to_dict()))
            except BaseException:
                store.restore_snapshot(run_id)
                committed = False
                raise
            return run
        finally:
            if staging_root is not None:
                shutil.rmtree(staging_root, ignore_errors=True)
            if snapshot_created and not committed:
                shutil.rmtree(store.snapshot_path(run_id), ignore_errors=True)


def rollback_dream(store: MemStore, run_id: str) -> DreamRun:
    """Restore the pre-dream snapshot for ``run_id`` and mark its run report ``rolled_back``."""
    if not isinstance(store, MemStore):
        raise ValueError(f"store must be a MemStore, got {type(store).__name__}")
    store.snapshot_path(run_id)

    with _dream_lock(store):
        report_path = store.runs_dir / f"{run_id}.json"
        run: DreamRun | None = None
        if report_path.is_file():
            try:
                data = json.loads(report_path.read_text(encoding="utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ValueError(f"Corrupt dream run report {report_path}: {exc}") from exc
            run = DreamRun.from_dict(data)
            if run.status == "rolled_back":
                raise ValueError(f"Dream run {run_id!r} has already been rolled back")

        store.restore_snapshot(run_id)

        rolled_back_at = now_iso()
        if run is None:
            run = DreamRun(
                run_id=run_id,
                status="rolled_back",
                finished_at=rolled_back_at,
                snapshot_id=run_id,
            )
        else:
            run.status = "rolled_back"
            run.rolled_back_at = rolled_back_at
        run.actions.append(
            {
                "op": "rollback",
                "snapshot_id": run.snapshot_id or run_id,
                "rolled_back_at": rolled_back_at,
            }
        )
        atomic_write_text(report_path, _dump_json(run.to_dict()))
        return run
