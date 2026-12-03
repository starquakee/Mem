from __future__ import annotations

import json
import os
import stat
from pathlib import Path

import pytest

from mem.config import MemConfig
from mem.store import (
    DEFAULT_MEMORY_MD,
    SCHEMA_VERSION,
    STORE_SUBDIRECTORIES,
    MemStore,
    SchemaVersionError,
    SnapshotNotFoundError,
    atomic_write_text,
)


def snapshot_tree(root: Path) -> dict[str, tuple[str, str | bytes]]:
    entries: dict[str, tuple[str, str | bytes]] = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            entries[rel] = ("symlink", os.readlink(path))
        elif path.is_dir():
            entries[rel] = ("dir", b"")
        else:
            entries[rel] = ("file", path.read_bytes())
    return entries


def test_init_creates_full_layout(tmp_path: Path) -> None:
    store = MemStore(tmp_path)

    assert store.root == tmp_path.resolve()
    assert store.mem_dir == tmp_path / ".mem"
    assert store.mem_dir.is_dir()

    manifest = json.loads(store.manifest_path.read_text(encoding="utf-8"))
    assert manifest["schema_version"] == SCHEMA_VERSION == 1
    assert manifest["created_at"].endswith("Z")

    assert json.loads(store.config_path.read_text(encoding="utf-8")) == MemConfig().to_dict()
    assert store.read_config() == MemConfig()
    assert store.memory_path.read_text(encoding="utf-8") == DEFAULT_MEMORY_MD == "# Memory Index\n"
    assert store.memory_md_path == store.memory_path

    for subdir in STORE_SUBDIRECTORIES:
        assert (store.mem_dir / subdir).is_dir(), subdir
    assert store.transcripts_dir == store.mem_dir / "transcripts"
    assert store.notes_dir == store.mem_dir / "notes"
    assert store.wiki_dir == store.mem_dir / "wiki"
    assert store.runs_dir == store.mem_dir / "runs"
    assert store.snapshots_dir == store.mem_dir / "snapshots"


def test_init_supports_custom_mem_dir(tmp_path: Path) -> None:
    store = MemStore(tmp_path, mem_dir="custom-memory")
    assert store.mem_dir == tmp_path / "custom-memory"
    assert (tmp_path / "custom-memory" / "manifest.json").is_file()
    assert not (tmp_path / ".mem").exists()


@pytest.mark.parametrize(
    "mem_dir", ["", "   ", ".", "..", "../escape", "a/../b", "/abs/mem", "a\\b"]
)
def test_init_rejects_unsafe_mem_dir(tmp_path: Path, mem_dir: str) -> None:
    with pytest.raises(ValueError, match="mem_dir"):
        MemStore(tmp_path, mem_dir=mem_dir)


def test_init_is_idempotent_and_preserves_existing_state(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    custom_config = MemConfig(max_context_lines=42, prompt_profile="guided")
    store.write_config(custom_config)
    store.memory_path.write_text("# Memory Index\n- [[mt-moon]]\n", encoding="utf-8")
    (store.notes_dir / "keep.md").write_text("keep me", encoding="utf-8")
    original_manifest = store.manifest_path.read_text(encoding="utf-8")

    store.init()
    reopened = MemStore(tmp_path)
    reopened.init()

    assert reopened.manifest_path.read_text(encoding="utf-8") == original_manifest
    assert reopened.read_config() == custom_config
    assert reopened.memory_path.read_text(encoding="utf-8") == "# Memory Index\n- [[mt-moon]]\n"
    assert (reopened.notes_dir / "keep.md").read_text(encoding="utf-8") == "keep me"


def test_init_recreates_missing_pieces_without_overwriting(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("# Memory Index\n- custom\n", encoding="utf-8")
    store.config_path.unlink()
    (store.notes_dir / "note.md").write_text("note", encoding="utf-8")
    store.wiki_dir.rmdir()

    store.init()

    assert store.read_config() == MemConfig()
    assert (store.notes_dir / "note.md").read_text(encoding="utf-8") == "note"
    assert store.wiki_dir.is_dir()
    assert store.memory_path.read_text(encoding="utf-8") == "# Memory Index\n- custom\n"


@pytest.mark.parametrize("bad_version", [0, 2, 99, -1, "1", True, False, None])
def test_init_rejects_unsupported_schema_version_without_mutating(
    tmp_path: Path, bad_version: object
) -> None:
    store = MemStore(tmp_path)
    store.manifest_path.write_text(
        json.dumps({"schema_version": bad_version, "created_at": "2026-12-03T00:00:00Z"}),
        encoding="utf-8",
    )
    store.memory_path.unlink()

    with pytest.raises(SchemaVersionError, match="schema_version"):
        store.init()
    with pytest.raises(SchemaVersionError):
        MemStore(tmp_path)

    assert issubclass(SchemaVersionError, ValueError)
    assert not store.memory_path.exists()


@pytest.mark.parametrize("bad_manifest", ["{not json", "[]", '"text"', "{}"])
def test_init_rejects_corrupt_or_invalid_manifest(tmp_path: Path, bad_manifest: str) -> None:
    store = MemStore(tmp_path)
    store.manifest_path.write_text(bad_manifest, encoding="utf-8")
    with pytest.raises(SchemaVersionError):
        store.init()


def test_atomic_write_text_creates_and_replaces_without_leftovers(tmp_path: Path) -> None:
    target = tmp_path / "MEMORY.md"
    atomic_write_text(target, "# Memory Index\n你好，Mt. Moon 🚀\n")
    assert target.read_text(encoding="utf-8") == "# Memory Index\n你好，Mt. Moon 🚀\n"

    atomic_write_text(target, "short\n")
    assert target.read_bytes() == b"short\n"
    assert list(tmp_path.iterdir()) == [target]


def test_atomic_write_text_creates_parent_directories(tmp_path: Path) -> None:
    target = tmp_path / "nested" / "deep" / "note.md"
    atomic_write_text(target, "body")
    assert target.read_text(encoding="utf-8") == "body"


@pytest.mark.skipif(os.name != "posix", reason="POSIX file permissions")
def test_atomic_write_text_preserves_existing_permissions(tmp_path: Path) -> None:
    target = tmp_path / "secret.md"
    target.write_text("old", encoding="utf-8")
    target.chmod(0o640)
    atomic_write_text(target, "new")
    assert stat.S_IMODE(target.stat().st_mode) == 0o640
    assert target.read_text(encoding="utf-8") == "new"


def test_atomic_write_text_failure_preserves_original_and_cleans_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "MEMORY.md"
    target.write_text("original", encoding="utf-8")

    def failing_replace(src: os.PathLike[str] | str, dst: os.PathLike[str] | str) -> None:
        raise OSError("simulated crash during replace")

    monkeypatch.setattr("mem.store.os.replace", failing_replace)
    with pytest.raises(OSError, match="simulated crash"):
        atomic_write_text(target, "corrupted")

    assert target.read_text(encoding="utf-8") == "original"
    assert list(tmp_path.iterdir()) == [target]


def test_atomic_write_text_rejects_non_string(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="text"):
        atomic_write_text(tmp_path / "x.md", 123)  # type: ignore[arg-type]
    assert not (tmp_path / "x.md").exists()


def test_store_exposes_atomic_write_text_staticmethod(tmp_path: Path) -> None:
    target = tmp_path / "via-store.md"
    MemStore.atomic_write_text(target, "ok")
    assert target.read_text(encoding="utf-8") == "ok"


def test_config_round_trip(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    assert store.read_config() == MemConfig()

    custom = MemConfig(
        max_context_lines=80,
        max_context_bytes=8192,
        prompt_profile="guided",
        borges_ratio_warn=0.65,
    )
    store.write_config(custom)

    assert store.read_config() == custom
    assert json.loads(store.config_path.read_text(encoding="utf-8")) == custom.to_dict()
    assert MemStore(tmp_path).read_config() == custom

    with pytest.raises(TypeError, match="MemConfig"):
        store.write_config({"max_context_lines": 10})  # type: ignore[arg-type]


def test_create_snapshot_copies_only_mutable_layers(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("# Memory Index\n- [[route]]\n", encoding="utf-8")
    (store.notes_dir / "note-a.md").write_text("note a", encoding="utf-8")
    (store.notes_dir / "nested").mkdir()
    (store.notes_dir / "nested" / "note-b.md").write_text("note b", encoding="utf-8")
    (store.wiki_dir / "index.md").write_text("# Wiki\n", encoding="utf-8")
    (store.wiki_dir / "route.md").write_text("[[route]]", encoding="utf-8")
    (store.transcripts_dir / "sess-1.jsonl").write_text('{"seq": 1}\n', encoding="utf-8")
    (store.runs_dir / "run-1.json").write_text('{"run_id": "run-1"}\n', encoding="utf-8")

    snap_dir = store.create_snapshot("run-1")

    assert snap_dir == store.snapshots_dir / "run-1"
    assert (snap_dir / "MEMORY.md").read_bytes() == store.memory_path.read_bytes()
    assert snapshot_tree(snap_dir / "notes") == snapshot_tree(store.notes_dir)
    assert snapshot_tree(snap_dir / "wiki") == snapshot_tree(store.wiki_dir)
    assert {p.name for p in snap_dir.iterdir()} == {"MEMORY.md", "notes", "wiki"}


def test_create_snapshot_refuses_to_overwrite_existing_snapshot(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("before\n", encoding="utf-8")
    store.create_snapshot("run-1")
    store.memory_path.write_text("after\n", encoding="utf-8")

    with pytest.raises(FileExistsError, match="run-1"):
        store.create_snapshot("run-1")

    assert (store.snapshots_dir / "run-1" / "MEMORY.md").read_text(encoding="utf-8") == "before\n"


def test_create_snapshot_failure_leaves_no_partial_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemStore(tmp_path)
    (store.notes_dir / "a.md").write_text("a", encoding="utf-8")

    def failing_copytree(*args: object, **kwargs: object) -> None:
        raise OSError("simulated disk full")

    monkeypatch.setattr("mem.store.shutil.copytree", failing_copytree)
    with pytest.raises(OSError, match="disk full"):
        store.create_snapshot("run-fail")

    assert list(store.snapshots_dir.iterdir()) == []


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlinks")
def test_snapshot_and_restore_preserve_symlinks_and_empty_dirs(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    (store.notes_dir / "target.md").write_text("target", encoding="utf-8")
    os.symlink("target.md", store.notes_dir / "link.md")
    (store.notes_dir / "empty").mkdir()
    store.create_snapshot("run-sym")

    (store.notes_dir / "link.md").unlink()
    (store.notes_dir / "empty").rmdir()
    store.restore_snapshot("run-sym")

    assert (store.notes_dir / "link.md").is_symlink()
    assert os.readlink(store.notes_dir / "link.md") == "target.md"
    assert (store.notes_dir / "empty").is_dir()


def test_restore_snapshot_restores_exact_state_and_removes_post_snapshot_files(
    tmp_path: Path,
) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("# Memory Index\n- [[old]]\n", encoding="utf-8")
    (store.notes_dir / "keep.md").write_text("original keep", encoding="utf-8")
    (store.notes_dir / "delete.md").write_text("delete me", encoding="utf-8")
    (store.notes_dir / "nested").mkdir()
    (store.notes_dir / "nested" / "deep.md").write_text("deep", encoding="utf-8")
    (store.wiki_dir / "index.md").write_text("# Wiki\n- old\n", encoding="utf-8")
    (store.wiki_dir / "page.md").write_text("page body", encoding="utf-8")
    original_mutable: dict[str, object] = {
        "MEMORY.md": store.memory_path.read_bytes(),
        "notes": snapshot_tree(store.notes_dir),
        "wiki": snapshot_tree(store.wiki_dir),
    }

    store.create_snapshot("run-1")

    store.memory_path.write_text("# Memory Index\n- [[new]]\n", encoding="utf-8")
    (store.notes_dir / "keep.md").write_text("mutated keep", encoding="utf-8")
    (store.notes_dir / "delete.md").unlink()
    (store.notes_dir / "nested" / "deep.md").unlink()
    (store.notes_dir / "nested").rmdir()
    (store.notes_dir / "added.md").write_text("post-snapshot note", encoding="utf-8")
    (store.notes_dir / "new-dir").mkdir()
    (store.notes_dir / "new-dir" / "extra.md").write_text("extra", encoding="utf-8")
    (store.wiki_dir / "page.md").unlink()
    (store.wiki_dir / "index.md").write_text("# Wiki\n- new\n", encoding="utf-8")
    (store.wiki_dir / "extra.md").write_text("extra wiki", encoding="utf-8")

    (store.transcripts_dir / "sess-1.jsonl").write_text('{"seq": 1}\n', encoding="utf-8")
    (store.runs_dir / "run-1.json").write_text('{"status": "completed"}\n', encoding="utf-8")
    updated_config = MemConfig(max_context_lines=99)
    store.write_config(updated_config)

    store.restore_snapshot("run-1")

    assert store.memory_path.read_bytes() == original_mutable["MEMORY.md"]
    assert snapshot_tree(store.notes_dir) == original_mutable["notes"]
    assert snapshot_tree(store.wiki_dir) == original_mutable["wiki"]
    assert not (store.notes_dir / "added.md").exists()
    assert not (store.notes_dir / "new-dir").exists()
    assert not (store.wiki_dir / "extra.md").exists()

    assert (store.transcripts_dir / "sess-1.jsonl").read_text(encoding="utf-8") == '{"seq": 1}\n'
    assert (store.runs_dir / "run-1.json").is_file()
    assert store.read_config() == updated_config
    assert (store.snapshots_dir / "run-1").is_dir()
    assert not [p for p in store.mem_dir.iterdir() if p.name.startswith(".restore-")]


def test_restore_snapshot_restores_empty_directories(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.create_snapshot("run-empty")
    (store.notes_dir / "new.md").write_text("note", encoding="utf-8")
    (store.wiki_dir / "new.md").write_text("wiki", encoding="utf-8")

    store.restore_snapshot("run-empty")

    assert store.notes_dir.is_dir()
    assert list(store.notes_dir.iterdir()) == []
    assert store.wiki_dir.is_dir()
    assert list(store.wiki_dir.iterdir()) == []


def test_restore_snapshot_missing_raises_snapshot_not_found(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    with pytest.raises(SnapshotNotFoundError, match="missing-run"):
        store.restore_snapshot("missing-run")
    assert issubclass(SnapshotNotFoundError, FileNotFoundError)


def test_restore_snapshot_incomplete_raises_without_touching_live_store(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("live content\n", encoding="utf-8")
    broken = store.snapshots_dir / "broken"
    broken.mkdir()
    (broken / "MEMORY.md").write_text("snapshot content\n", encoding="utf-8")
    (broken / "notes").mkdir()

    with pytest.raises(SnapshotNotFoundError, match="incomplete"):
        store.restore_snapshot("broken")

    assert store.memory_path.read_text(encoding="utf-8") == "live content\n"


@pytest.mark.parametrize("run_id", ["", " ", ".", "..", "../escape", "a/b", "a\\b", "bad\x00id"])
def test_snapshot_rejects_unsafe_run_ids(tmp_path: Path, run_id: str) -> None:
    store = MemStore(tmp_path)
    with pytest.raises(ValueError, match="run_id"):
        store.create_snapshot(run_id)
    with pytest.raises(ValueError, match="run_id"):
        store.restore_snapshot(run_id)


def test_restore_snapshot_rolls_back_partial_swap_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemStore(tmp_path)
    store.memory_path.write_text("snapshot memory\n", encoding="utf-8")
    (store.notes_dir / "note.md").write_text("snapshot note", encoding="utf-8")
    (store.wiki_dir / "page.md").write_text("snapshot wiki", encoding="utf-8")
    store.create_snapshot("run-1")

    store.memory_path.write_text("live memory\n", encoding="utf-8")
    (store.notes_dir / "note.md").write_text("live note", encoding="utf-8")
    (store.wiki_dir / "page.md").write_text("live wiki", encoding="utf-8")
    before = snapshot_tree(store.mem_dir)

    real_replace = os.replace

    def failing_replace(src: os.PathLike[str] | str, dst: os.PathLike[str] | str) -> None:
        src_path = Path(src)
        if src_path.parent.name.startswith(".restore-staging-") and src_path.name == "wiki":
            raise OSError("simulated swap failure")
        real_replace(src, dst)

    monkeypatch.setattr("mem.store.os.replace", failing_replace)
    with pytest.raises(OSError, match="simulated swap failure"):
        store.restore_snapshot("run-1")

    assert snapshot_tree(store.mem_dir) == before
