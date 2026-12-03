from __future__ import annotations

import json
import os
import shutil
import stat
import tempfile
from pathlib import Path, PurePath
from typing import Any

from mem.config import MemConfig
from mem.models import now_iso

SCHEMA_VERSION = 1
DEFAULT_MEMORY_MD = "# Memory Index\n"
STORE_SUBDIRECTORIES = ("transcripts", "notes", "wiki", "runs", "snapshots")
SNAPSHOT_ENTRIES = ("MEMORY.md", "notes", "wiki")

__all__ = [
    "DEFAULT_MEMORY_MD",
    "SCHEMA_VERSION",
    "STORE_SUBDIRECTORIES",
    "MemStore",
    "SchemaVersionError",
    "SnapshotNotFoundError",
    "atomic_write_text",
]


class SchemaVersionError(ValueError):
    """Raised when a store manifest has a missing, corrupt, or unsupported schema_version."""


class SnapshotNotFoundError(FileNotFoundError):
    """Raised when a requested snapshot does not exist or is incomplete."""


def _dump_json(payload: dict[str, Any]) -> str:
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _fsync_dir(directory: Path) -> None:
    if os.name != "posix":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        dir_fd = os.open(directory, flags)
    except OSError:
        return
    try:
        os.fsync(dir_fd)
    except OSError:
        pass
    finally:
        os.close(dir_fd)


def _remove_path(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    elif path.exists() or path.is_symlink():
        path.unlink()


def _require_safe_id(name: str, value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    if value in {".", ".."} or any(ch in value for ch in ("/", "\\", "\x00")):
        raise ValueError(f"{name} must be a path-safe identifier, got {value!r}")
    return value


def _validate_mem_dir(mem_dir: str) -> str:
    if not isinstance(mem_dir, str) or not mem_dir.strip():
        raise ValueError("mem_dir must be a non-empty relative directory path")
    if "\\" in mem_dir or "\x00" in mem_dir:
        raise ValueError(f"Invalid mem_dir {mem_dir!r}")
    parsed = PurePath(mem_dir)
    if parsed.is_absolute() or ".." in parsed.parts or not parsed.parts:
        raise ValueError(f"mem_dir must stay inside root, got {mem_dir!r}")
    return mem_dir


def atomic_write_text(path: Path, text: str) -> None:
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    target = Path(path)
    parent = target.parent
    parent.mkdir(parents=True, exist_ok=True)

    existing_mode: int | None = None
    try:
        existing_mode = stat.S_IMODE(target.stat().st_mode)
    except FileNotFoundError:
        pass

    fd, tmp_name = tempfile.mkstemp(dir=parent, prefix=f".{target.name}.", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        if existing_mode is not None:
            os.chmod(tmp_path, existing_mode)
        os.replace(tmp_path, target)
        _fsync_dir(parent)
    finally:
        if tmp_path.exists() or tmp_path.is_symlink():
            tmp_path.unlink()


class MemStore:
    SCHEMA_VERSION = SCHEMA_VERSION

    def __init__(self, root: Path, mem_dir: str = ".mem") -> None:
        self.root = Path(root).expanduser().resolve()
        self.mem_dir_name = _validate_mem_dir(mem_dir)
        self.mem_dir = self.root / self.mem_dir_name
        self.init()

    @property
    def manifest_path(self) -> Path:
        return self.mem_dir / "manifest.json"

    @property
    def config_path(self) -> Path:
        return self.mem_dir / "config.json"

    @property
    def memory_path(self) -> Path:
        return self.mem_dir / "MEMORY.md"

    @property
    def memory_md_path(self) -> Path:
        return self.mem_dir / "MEMORY.md"

    @property
    def transcripts_dir(self) -> Path:
        return self.mem_dir / "transcripts"

    @property
    def notes_dir(self) -> Path:
        return self.mem_dir / "notes"

    @property
    def wiki_dir(self) -> Path:
        return self.mem_dir / "wiki"

    @property
    def runs_dir(self) -> Path:
        return self.mem_dir / "runs"

    @property
    def snapshots_dir(self) -> Path:
        return self.mem_dir / "snapshots"

    @staticmethod
    def atomic_write_text(path: Path, text: str) -> None:
        atomic_write_text(path, text)

    def init(self) -> None:
        self._check_schema_version()
        self.mem_dir.mkdir(parents=True, exist_ok=True)
        for subdir in STORE_SUBDIRECTORIES:
            (self.mem_dir / subdir).mkdir(parents=True, exist_ok=True)
        if not self.manifest_path.exists():
            manifest = {"schema_version": SCHEMA_VERSION, "created_at": now_iso()}
            atomic_write_text(self.manifest_path, _dump_json(manifest))
        if not self.config_path.exists():
            self.write_config(MemConfig())
        if not self.memory_path.exists():
            atomic_write_text(self.memory_path, DEFAULT_MEMORY_MD)

    def read_config(self) -> MemConfig:
        data = json.loads(self.config_path.read_text(encoding="utf-8"))
        return MemConfig.from_dict(data)

    def write_config(self, config: MemConfig) -> None:
        if not isinstance(config, MemConfig):
            raise TypeError(f"config must be a MemConfig, got {type(config).__name__}")
        config.validate()
        atomic_write_text(self.config_path, _dump_json(config.to_dict()))

    def snapshot_path(self, run_id: str) -> Path:
        _require_safe_id("run_id", run_id)
        return self.snapshots_dir / run_id

    def create_snapshot(self, run_id: str) -> Path:
        snapshot_dir = self.snapshot_path(run_id)
        if snapshot_dir.exists() or snapshot_dir.is_symlink():
            raise FileExistsError(f"Snapshot {run_id!r} already exists at {snapshot_dir}")
        self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        staging_dir = Path(
            tempfile.mkdtemp(dir=self.snapshots_dir, prefix=f".{run_id}.", suffix=".tmp")
        )
        try:
            if self.memory_path.is_file():
                shutil.copy2(self.memory_path, staging_dir / "MEMORY.md")
            else:
                atomic_write_text(staging_dir / "MEMORY.md", DEFAULT_MEMORY_MD)
            for name in ("notes", "wiki"):
                source = self.mem_dir / name
                if source.is_dir():
                    shutil.copytree(source, staging_dir / name, symlinks=True)
                else:
                    (staging_dir / name).mkdir()
            os.rename(staging_dir, snapshot_dir)
        except BaseException:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise
        _fsync_dir(self.snapshots_dir)
        return snapshot_dir

    def restore_snapshot(self, run_id: str) -> None:
        snapshot_dir = self.snapshot_path(run_id)
        if not snapshot_dir.is_dir():
            raise SnapshotNotFoundError(f"Snapshot {run_id!r} not found at {snapshot_dir}")
        if any(not (snapshot_dir / name).is_dir() for name in ("notes", "wiki")) or not (
            snapshot_dir / "MEMORY.md"
        ).is_file():
            raise SnapshotNotFoundError(f"Snapshot {run_id!r} at {snapshot_dir} is incomplete")

        staged_dir = Path(tempfile.mkdtemp(dir=self.mem_dir, prefix=".restore-staging-"))
        backup_dir = Path(tempfile.mkdtemp(dir=self.mem_dir, prefix=".restore-backup-"))
        backed_up: list[str] = []
        swapped: list[str] = []
        try:
            shutil.copy2(snapshot_dir / "MEMORY.md", staged_dir / "MEMORY.md")
            for name in ("notes", "wiki"):
                shutil.copytree(snapshot_dir / name, staged_dir / name, symlinks=True)

            for name in SNAPSHOT_ENTRIES:
                live = self.mem_dir / name
                if live.exists() or live.is_symlink():
                    os.replace(live, backup_dir / name)
                    backed_up.append(name)

            for name in SNAPSHOT_ENTRIES:
                os.replace(staged_dir / name, self.mem_dir / name)
                swapped.append(name)
        except BaseException:
            for name in reversed(swapped):
                _remove_path(self.mem_dir / name)
            for name in reversed(backed_up):
                os.replace(backup_dir / name, self.mem_dir / name)
            raise
        finally:
            shutil.rmtree(staged_dir, ignore_errors=True)
            shutil.rmtree(backup_dir, ignore_errors=True)

        for name in ("notes", "wiki"):
            _fsync_dir(self.mem_dir / name)
        _fsync_dir(self.mem_dir)

    def _check_schema_version(self) -> None:
        try:
            raw = self.manifest_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise SchemaVersionError(
                f"Invalid manifest JSON at {self.manifest_path}: {exc}"
            ) from exc
        if not isinstance(data, dict):
            raise SchemaVersionError(
                f"Manifest at {self.manifest_path} must be a JSON object, got {type(data).__name__}"
            )
        version = data.get("schema_version")
        if isinstance(version, bool) or not isinstance(version, int) or version != SCHEMA_VERSION:
            raise SchemaVersionError(
                f"Unsupported schema_version {version!r} in {self.manifest_path}; "
                f"expected {SCHEMA_VERSION}"
            )
