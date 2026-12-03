from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

import pytest

from mem.context import BudgetExceededError, ContextManager
from mem.dream import (
    LOCK_FILENAME,
    DreamLockError,
    list_dream_runs,
    rollback_dream,
    run_dream,
)
from mem.dream_audit import AuditValidationError, deterministic_audit
from mem.dream_consolidate import ConsolidateValidationError
from mem.llm import DreamerError, ScriptedDreamer
from mem.models import DreamRun
from mem.notes import NoteStore
from mem.store import MemStore, SnapshotNotFoundError, atomic_write_text
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore


def tree_snapshot(root: Path) -> dict[str, tuple[str, bytes | str]]:
    entries: dict[str, tuple[str, bytes | str]] = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            entries[rel] = ("symlink", os.readlink(path))
        elif path.is_dir():
            entries[rel] = ("dir", b"")
        else:
            entries[rel] = ("file", path.read_bytes())
    return entries


def mutable_snapshot(store: MemStore) -> dict[str, tuple[str, bytes | str]]:
    entries: dict[str, tuple[str, bytes | str]] = {
        "MEMORY.md": ("file", store.memory_path.read_bytes()),
    }
    for name in ("notes", "wiki"):
        entries[name] = ("dir", b"")
        for rel, value in tree_snapshot(store.mem_dir / name).items():
            entries[f"{name}/{rel}"] = value
    return entries


def seed_store(root: Path) -> tuple[MemStore, str, str]:
    store = MemStore(root)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)

    e1 = transcripts.append("sess-1", "assistant", "message", "The PokeCenter is on the east side.")
    e2 = transcripts.append(
        "sess-1",
        "user",
        "feedback",
        "Correction: east side -> west side",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "One-way ledge proves west exit",
            }
        },
    )
    e3 = transcripts.append("sess-2", "user", "message", "Always run migrations before deploys.")
    wrong = notes.create(
        "The PokeCenter is on the east side.",
        "sess-1",
        source_events=[f"sess-1:{e1.id}"],
        tags=["pokemon"],
    )
    rule = notes.create(
        "Always run migrations before deploys.",
        "sess-2",
        source_events=[f"sess-2:{e3.id}"],
        tags=["db"],
        status="verified",
    )
    guess = notes.create("Maybe Redis is enabled.", "sess-2", tags=["infra"])
    wiki.upsert("old-page", "Old Page", "# Old Page\n\nLegacy body.", source_notes=[guess.id])
    ContextManager(store).write("# Memory Index\n\n- Legacy manual entry\n")
    assert e2.id == "evt_000002"
    return store, wrong.id, rule.id


def assert_no_temp_artifacts(store: MemStore) -> None:
    leftovers = [
        path.name
        for path in store.mem_dir.iterdir()
        if path.name.startswith((".dream-", ".restore-"))
    ]
    assert leftovers == []


def test_run_dream_happy_path_commits_all_stages_and_report(tmp_path: Path) -> None:
    store, wrong_id, rule_id = seed_store(tmp_path)
    before_mutable = mutable_snapshot(store)
    before_transcripts = tree_snapshot(store.transcripts_dir)

    run = run_dream(store, ScriptedDreamer())

    assert isinstance(run, DreamRun)
    assert run.status == "completed"
    assert run.snapshot_id == run.run_id
    assert run.finished_at is not None and run.finished_at.endswith("Z")
    assert [stage["name"] for stage in run.stages] == ["audit", "consolidate", "curate"]
    assert all(stage["status"] == "completed" for stage in run.stages)
    assert run.before_memory_md == "# Memory Index\n\n- Legacy manual entry\n"
    assert run.after_memory_md == store.memory_path.read_text(encoding="utf-8")
    assert "Legacy manual entry" not in run.after_memory_md
    assert ContextManager(store).measure(run.after_memory_md).within_budget

    snap_dir = store.snapshots_dir / run.run_id
    assert (snap_dir / "MEMORY.md").read_bytes() == before_mutable["MEMORY.md"][1]
    for key, (_, expected) in before_mutable.items():
        if key.startswith(("notes/", "wiki/")):
            assert (snap_dir / key).read_bytes() == expected

    report_path = store.runs_dir / f"{run.run_id}.json"
    persisted = DreamRun.from_dict(json.loads(report_path.read_text(encoding="utf-8")))
    assert persisted == run
    assert run.counts["notes_corrected"] == 1
    assert run.counts["wiki_pages"] >= 2
    assert run.counts["memory_lines"] == len(run.after_memory_md.splitlines())
    assert set(run.bloat_check) == {"wiki_chars", "source_chars", "ratio", "borges_warning"}

    audit_stage = run.stages[0]
    assert audit_stage["corrected"] == 1
    correction = audit_stage["items"][0]
    assert correction["note_id"] == wrong_id
    assert correction["new_status"] == "verified"
    assert "west side" in correction["new_body"]

    wrong = NoteStore(store).get(wrong_id)
    assert "west side" in wrong.body
    assert "east side" not in wrong.body
    assert wrong.status == "stale"
    assert "sess-1:evt_000002" in wrong.source_events

    assert NoteStore(store).get(rule_id).status == "stale"
    pokemon = WikiStore(store).get("pokemon")
    assert "west side" in pokemon.body
    assert "east side" not in pokemon.body
    assert wrong_id in pokemon.source_notes
    assert "[[pokemon]]" in run.after_memory_md
    assert "west side" in run.after_memory_md
    assert "east side" not in run.after_memory_md
    assert WikiStore(store).dangling_links() == []

    assert tree_snapshot(store.transcripts_dir) == before_transcripts
    assert not (store.mem_dir / LOCK_FILENAME).exists()
    assert_no_temp_artifacts(store)
    assert list_dream_runs(store) == [run]


def test_run_dream_promotes_verified_rule_when_not_archived(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    event = TranscriptStore(store).append("s1", "user", "feedback", "Migrations confirmed")
    note = NoteStore(store).create(
        "Always run migrations before deploys.",
        "s1",
        source_events=[f"s1:{event.id}"],
        tags=["db"],
        status="verified",
    )
    dreamer = ScriptedDreamer(
        handlers={"consolidate": lambda payload: {"pages": [], "archive_notes": []}}
    )

    run = run_dream(store, dreamer)

    assert NoteStore(store).get(note.id).status == "verified"
    assert "## Rules" in run.after_memory_md
    assert "Always run migrations before deploys." in run.after_memory_md
    assert note.id in run.after_memory_md
    assert f"s1:{event.id}" in run.after_memory_md


def test_run_dream_on_empty_store(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    run = run_dream(store, ScriptedDreamer())
    assert run.status == "completed"
    assert run.before_memory_md == "# Memory Index\n"
    assert run.after_memory_md == "# Memory Index\n"
    assert run.counts["notes"] == 0
    assert run.counts["wiki_pages"] == 0


def test_run_dream_repairs_over_budget_live_memory(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    NoteStore(store).create("Verified rule", "s1", status="verified", tags=["rules"])
    oversized = "# Memory Index\n" + "".join(f"- line {i}\n" for i in range(250))
    atomic_write_text(store.memory_path, oversized)

    run = run_dream(store, ScriptedDreamer())

    assert run.before_memory_md == oversized
    assert ContextManager(store).measure(run.after_memory_md).within_budget
    assert "[[rules]]" in run.after_memory_md


@pytest.mark.parametrize(
    ("stage", "response", "expected_error"),
    [
        (
            "audit",
            {
                "corrections": [
                    {
                        "note_id": "note-20990101-ffffff",
                        "new_body": "bogus",
                        "new_status": "verified",
                        "reason": "unknown note",
                        "evidence_event": "sess-1:evt_000001",
                    }
                ]
            },
            AuditValidationError,
        ),
        (
            "consolidate",
            {
                "pages": [
                    {
                        "slug": "Bad_Slug",
                        "title": "Bad",
                        "body": "invalid slug",
                        "source_notes": [],
                        "source_events": [],
                    }
                ],
                "archive_notes": [],
                "link_repairs": [],
            },
            ConsolidateValidationError,
        ),
        (
            "consolidate",
            {
                "pages": [
                    {
                        "slug": "good-slug",
                        "title": "Good",
                        "body": "links to [[missing-target]]",
                        "source_notes": [],
                        "source_events": [],
                    }
                ],
                "archive_notes": [],
                "link_repairs": [],
            },
            ConsolidateValidationError,
        ),
        (
            "curate",
            {"memory_md": "# Memory Index\n" + "overflow\n" * 250, "promoted": [], "demoted": []},
            BudgetExceededError,
        ),
        (
            "curate",
            {"memory_md": "# Memory Index\n- [[nonexistent]]\n", "promoted": [], "demoted": []},
            DreamerError,
        ),
    ],
)
def test_run_dream_stage_validation_failure_leaves_store_untouched(
    tmp_path: Path,
    stage: str,
    response: dict[str, Any],
    expected_error: type[Exception],
) -> None:
    store, _, _ = seed_store(tmp_path)
    before = tree_snapshot(store.mem_dir)
    dreamer = ScriptedDreamer(handlers={stage: lambda payload: response})

    with pytest.raises(expected_error):
        run_dream(store, dreamer)

    assert tree_snapshot(store.mem_dir) == before
    assert_no_temp_artifacts(store)


def test_run_dream_backend_exception_leaves_store_untouched(tmp_path: Path) -> None:
    store, _, _ = seed_store(tmp_path)
    before = tree_snapshot(store.mem_dir)

    def boom(payload: dict[str, Any]) -> dict[str, Any]:
        raise DreamerError("provider timeout")

    with pytest.raises(DreamerError, match="provider timeout"):
        run_dream(store, ScriptedDreamer(handlers={"consolidate": boom}))

    assert tree_snapshot(store.mem_dir) == before
    assert_no_temp_artifacts(store)


def test_run_dream_commit_swap_failure_restores_live_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, _, _ = seed_store(tmp_path)
    before = tree_snapshot(store.mem_dir)
    real_replace = os.replace

    def failing_replace(src: os.PathLike[str] | str, dst: os.PathLike[str] | str) -> None:
        src_path = Path(src)
        if src_path.parent.name.startswith(".dream-commit-") and src_path.name == "wiki":
            raise OSError("simulated commit swap failure")
        real_replace(src, dst)

    monkeypatch.setattr("mem.dream.os.replace", failing_replace)
    with pytest.raises(OSError, match="simulated commit swap failure"):
        run_dream(store, ScriptedDreamer())

    assert tree_snapshot(store.mem_dir) == before
    assert_no_temp_artifacts(store)


def test_run_dream_report_write_failure_restores_live_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, _, _ = seed_store(tmp_path)
    before = tree_snapshot(store.mem_dir)
    real_write = atomic_write_text

    def failing_write(path: Path, text: str) -> None:
        if Path(path).parent.name == "runs":
            raise OSError("simulated report write failure")
        real_write(path, text)

    monkeypatch.setattr("mem.dream.atomic_write_text", failing_write)
    with pytest.raises(OSError, match="simulated report write failure"):
        run_dream(store, ScriptedDreamer())

    assert tree_snapshot(store.mem_dir) == before
    assert_no_temp_artifacts(store)


def test_run_dream_preserves_transcripts_appended_mid_dream(tmp_path: Path) -> None:
    store, _, _ = seed_store(tmp_path)
    transcripts = TranscriptStore(store)

    def append_during_curate(payload: dict[str, Any]) -> dict[str, Any]:
        transcripts.append("sess-live", "user", "message", "Arrived while dreaming")
        return {
            "memory_md": payload["current_memory_md"],
            "promoted": [],
            "demoted": [],
        }

    run = run_dream(store, ScriptedDreamer(handlers={"curate": append_during_curate}))
    assert run.status == "completed"
    live_events = transcripts.read_session("sess-live")
    assert [event.content for event in live_events] == ["Arrived while dreaming"]


def test_rollback_restores_exact_mutable_state_and_updates_report(tmp_path: Path) -> None:
    store, wrong_id, _ = seed_store(tmp_path)
    before_mutable = mutable_snapshot(store)
    run = run_dream(store, ScriptedDreamer())
    assert mutable_snapshot(store) != before_mutable

    note = NoteStore(store).create("Post-dream note", "sess-3")
    WikiStore(store).upsert("post-dream", "Post Dream", "created after dream")
    post_event = TranscriptStore(store).append("sess-3", "user", "message", "keep me")

    rolled_back = rollback_dream(store, run.run_id)

    assert rolled_back.status == "rolled_back"
    assert rolled_back.rolled_back_at is not None
    assert rolled_back.actions[-1]["op"] == "rollback"
    assert mutable_snapshot(store) == before_mutable
    assert NoteStore(store).get(wrong_id).body == "The PokeCenter is on the east side."
    with pytest.raises(KeyError):
        NoteStore(store).get(note.id)
    with pytest.raises(KeyError):
        WikiStore(store).get("post-dream")
    assert TranscriptStore(store).get_event(f"sess-3:{post_event.id}").content == "keep me"

    persisted = DreamRun.from_dict(
        json.loads((store.runs_dir / f"{run.run_id}.json").read_text(encoding="utf-8"))
    )
    assert persisted == rolled_back
    assert list_dream_runs(store) == [rolled_back]

    with pytest.raises(ValueError, match="already been rolled back"):
        rollback_dream(store, run.run_id)
    assert mutable_snapshot(store) == before_mutable


def test_rollback_missing_and_unsafe_run_ids(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    with pytest.raises(SnapshotNotFoundError):
        rollback_dream(store, "run-20990101-000000")
    for bad in ("", "..", "../escape", "a/b"):
        with pytest.raises(ValueError, match="run_id"):
            rollback_dream(store, bad)


def test_dream_lockfile_blocks_concurrent_dream_and_rollback(tmp_path: Path) -> None:
    store, _, _ = seed_store(tmp_path)
    run = run_dream(store, ScriptedDreamer())
    before = tree_snapshot(store.mem_dir)

    lock_path = store.mem_dir / LOCK_FILENAME
    lock_path.write_text("99999\n", encoding="utf-8")
    try:
        with pytest.raises(DreamLockError, match="lockfile"):
            run_dream(store, ScriptedDreamer())
        with pytest.raises(DreamLockError, match="lockfile"):
            rollback_dream(store, run.run_id)
    finally:
        lock_path.unlink()

    after = tree_snapshot(store.mem_dir)
    after.pop(LOCK_FILENAME, None)
    before_without_lock = {k: v for k, v in before.items() if k != LOCK_FILENAME}
    assert after == before_without_lock


def test_dream_lockfile_blocks_threads_and_cleans_up(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    NoteStore(store).create("Threaded rule", "s1", status="verified", tags=["threads"])
    entered = threading.Event()
    release = threading.Event()
    errors: list[BaseException] = []

    def slow_audit(payload: dict[str, Any]) -> dict[str, Any]:
        entered.set()
        if not release.wait(timeout=10):
            raise TimeoutError("test timed out waiting to release audit")
        return deterministic_audit(payload)

    def worker() -> None:
        try:
            run_dream(store, ScriptedDreamer(handlers={"audit": slow_audit}))
        except BaseException as exc:
            errors.append(exc)

    thread = threading.Thread(target=worker)
    thread.start()
    try:
        assert entered.wait(timeout=10)
        assert (store.mem_dir / LOCK_FILENAME).is_file()
        with pytest.raises(DreamLockError):
            run_dream(store, ScriptedDreamer())
    finally:
        release.set()
        thread.join(timeout=10)

    assert not thread.is_alive()
    assert errors == []
    assert not (store.mem_dir / LOCK_FILENAME).exists()
    assert len(list_dream_runs(store)) == 1


def test_list_dream_runs_orders_by_start_time(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    newer = DreamRun(run_id="run-b", started_at="2026-12-03T10:00:00.000000Z")
    older = DreamRun(run_id="run-a", started_at="2026-12-03T09:00:00.000000Z")
    for run in (newer, older):
        (store.runs_dir / f"{run.run_id}.json").write_text(
            json.dumps(run.to_dict()), encoding="utf-8"
        )
    assert list_dream_runs(store) == [older, newer]


def test_run_dream_rejects_invalid_arguments(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    with pytest.raises(ValueError, match="MemStore"):
        run_dream("not-a-store", ScriptedDreamer())  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="complete_json"):
        run_dream(store, object())  # type: ignore[arg-type]
    assert list_dream_runs(store) == []
