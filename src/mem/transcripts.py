from __future__ import annotations

import errno
import json
import os
import re
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any, TextIO, cast

from mem.models import (
    EVENT_KINDS,
    GENESIS_HASH,
    ROLES,
    TranscriptEvent,
    estimate_tokens,
    now_iso,
)
from mem.store import MemStore

if os.name == "posix":
    import fcntl

EVENT_ID_RE = re.compile(r"^evt_([0-9]{6,})$")
SESSION_SUFFIX = ".jsonl"

__all__ = ["EVENT_ID_RE", "SESSION_SUFFIX", "TranscriptStore"]

_PROCESS_LOCKS_GUARD = threading.Lock()
_PROCESS_LOCKS: dict[Path, threading.Lock] = {}


def _validate_session_id(session_id: Any) -> str:
    if not isinstance(session_id, str) or not session_id.strip():
        raise ValueError("session_id must be a non-empty string")
    if session_id in {".", ".."} or any(ch in session_id for ch in ("/", "\\", "\x00")):
        raise ValueError(f"session_id must be a path-safe identifier, got {session_id!r}")
    if (os.sep and os.sep in session_id) or (os.altsep and os.altsep in session_id):
        raise ValueError(f"session_id must not contain path separators, got {session_id!r}")
    return session_id


def _process_lock_for(path: Path) -> threading.Lock:
    key = path.resolve()
    with _PROCESS_LOCKS_GUARD:
        lock = _PROCESS_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _PROCESS_LOCKS[key] = lock
        return lock


def _validate_metadata(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    if metadata is None:
        return {}
    if not isinstance(metadata, Mapping):
        raise ValueError(f"metadata must be a mapping, got {type(metadata).__name__}")
    if any(not isinstance(key, str) for key in metadata):
        raise ValueError("metadata must be a dict with string keys")
    try:
        encoded = json.dumps(
            dict(metadata),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ValueError(f"metadata must be JSON-serializable: {exc}") from exc
    return cast(dict[str, Any], json.loads(encoded))


@contextmanager
def _locked_transcript(path: Path, *, write: bool) -> Iterator[TextIO | None]:
    lock = _process_lock_for(path)
    with lock:
        if path.is_symlink():
            raise ValueError(f"Refusing to access symlinked transcript {path}")
        if write:
            path.parent.mkdir(parents=True, exist_ok=True)
            flags = os.O_RDWR | os.O_CREAT | os.O_APPEND
        else:
            flags = os.O_RDONLY
        flags |= getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(path, flags, 0o644)
        except FileNotFoundError:
            if write:
                raise
            yield None
            return
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f"Refusing to access symlinked transcript {path}") from exc
            raise
        try:
            if os.name == "posix":
                fcntl.flock(fd, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
            with os.fdopen(fd, "r+" if write else "r", encoding="utf-8", newline="") as handle:
                fd = -1
                yield handle
        finally:
            if fd != -1:
                os.close(fd)


class TranscriptStore:
    """Layer 1 append-only JSONL transcript log with a per-session SHA-256 hash chain."""

    def __init__(self, store: MemStore) -> None:
        self.store = store

    def session_path(self, session_id: str) -> Path:
        safe_id = _validate_session_id(session_id)
        return self.store.transcripts_dir / f"{safe_id}{SESSION_SUFFIX}"

    def append(
        self,
        session_id: str,
        role: str,
        kind: str,
        content: str,
        metadata: Mapping[str, Any] | None = None,
    ) -> TranscriptEvent:
        """Append a new event to a session log without rewriting existing lines.

        Raises ValueError for invalid arguments, non-JSON-serializable metadata,
        an unterminated existing log (missing trailing newline), or an existing
        session log whose hash chain fails verification.
        """
        safe_id = _validate_session_id(session_id)
        if not isinstance(role, str) or role not in ROLES:
            raise ValueError(f"Invalid role {role!r}; expected one of {sorted(ROLES)}")
        if not isinstance(kind, str) or kind not in EVENT_KINDS:
            raise ValueError(f"Invalid kind {kind!r}; expected one of {sorted(EVENT_KINDS)}")
        if not isinstance(content, str):
            raise ValueError(f"content must be a str, got {type(content).__name__}")
        event_metadata = _validate_metadata(metadata)

        path = self.session_path(safe_id)
        with _locked_transcript(path, write=True) as locked:
            handle = cast(TextIO, locked)
            raw = handle.read()
            if raw and not raw.endswith("\n"):
                raise ValueError(
                    f"Cannot append to session {safe_id!r}: "
                    "existing transcript log is not newline-terminated"
                )
            events = self._parse_events(raw, path)
            if not self._events_form_valid_chain(events, safe_id):
                raise ValueError(
                    f"Cannot append to session {safe_id!r}: existing transcript chain is invalid"
                )
            seq = len(events) + 1
            prev_hash = events[-1].hash if events else GENESIS_HASH
            event = TranscriptEvent(
                id=f"evt_{seq:06d}",
                session_id=safe_id,
                seq=seq,
                role=role,
                kind=kind,
                content=content,
                prev_hash=prev_hash,
                hash=GENESIS_HASH,
                timestamp=now_iso(),
                metadata=event_metadata,
            )
            event.hash = event.compute_hash()
            line = (
                json.dumps(
                    event.to_dict(),
                    sort_keys=True,
                    separators=(",", ":"),
                    ensure_ascii=False,
                    allow_nan=False,
                )
                + "\n"
            )
            handle.write(line)
            handle.flush()
            os.fsync(handle.fileno())
            return event

    def list_sessions(self) -> list[str]:
        directory = self.store.transcripts_dir
        if not directory.is_dir():
            return []
        sessions: list[str] = []
        for path in directory.iterdir():
            if not path.name.endswith(SESSION_SUFFIX):
                continue
            if path.is_symlink() or not path.is_file():
                continue
            session_id = path.name[: -len(SESSION_SUFFIX)]
            try:
                _validate_session_id(session_id)
            except ValueError:
                continue
            sessions.append(session_id)
        return sorted(sessions)

    def read_session(self, session_id: str) -> list[TranscriptEvent]:
        """Return all events for a session in file order ([] if the session has no log)."""
        path = self.session_path(session_id)
        return self._read_events(path)

    def get_event(self, ref: str) -> TranscriptEvent:
        """Resolve a '<session_id>:<event_id>' reference.

        Raises ValueError for malformed references and KeyError when the event is absent.
        """
        if not isinstance(ref, str) or not ref.strip():
            raise ValueError("ref must be a non-empty '<session_id>:<event_id>' string")
        session_id, sep, event_id = ref.rpartition(":")
        if not sep or not session_id or not event_id:
            raise ValueError(f"Invalid event ref {ref!r}; expected '<session_id>:<event_id>'")
        safe_id = _validate_session_id(session_id)
        match = EVENT_ID_RE.fullmatch(event_id)
        if match is None:
            raise ValueError(f"Invalid event_id {event_id!r} in ref {ref!r}")
        seq = int(match.group(1))
        if seq < 1:
            raise ValueError(f"Event sequence must be >= 1 in ref {ref!r}")
        events = self.read_session(safe_id)
        if seq > len(events) or events[seq - 1].id != event_id:
            raise KeyError(f"Transcript event not found: {ref!r}")
        return events[seq - 1]

    def verify_chain(self, session_id: str) -> bool:
        """Return True iff every stored event links and hashes correctly in sequence.

        Invalid session IDs raise ValueError; symlinked, unreadable, or corrupt logs
        return False.
        """
        path = self.session_path(session_id)
        try:
            events = self._read_events(path)
        except (ValueError, OSError):
            return False
        return self._events_form_valid_chain(events, session_id)

    def stats(self) -> dict[str, int]:
        sessions = self.list_sessions()
        event_count = 0
        total_chars = 0
        estimated_tokens = 0
        for session_id in sessions:
            for event in self.read_session(session_id):
                event_count += 1
                total_chars += len(event.content)
                estimated_tokens += estimate_tokens(event.content)
        return {
            "sessions": len(sessions),
            "events": event_count,
            "total_chars": total_chars,
            "estimated_tokens": estimated_tokens,
        }

    @classmethod
    def _read_events(cls, path: Path) -> list[TranscriptEvent]:
        with _locked_transcript(path, write=False) as handle:
            if handle is None:
                return []
            try:
                raw = handle.read()
            except UnicodeDecodeError as exc:
                raise ValueError(f"Transcript {path} is not valid UTF-8: {exc}") from exc
        return cls._parse_events(raw, path)

    @staticmethod
    def _parse_events(raw: str, path: Path) -> list[TranscriptEvent]:
        events: list[TranscriptEvent] = []
        lines = raw.split("\n")
        if lines and lines[-1] == "":
            lines.pop()
        for lineno, line in enumerate(lines, start=1):
            if not line.strip():
                raise ValueError(f"Corrupt transcript line {lineno} in {path}: blank line")
            try:
                data = json.loads(line)
                if not isinstance(data, dict):
                    raise ValueError(f"expected JSON object, got {type(data).__name__}")
                events.append(TranscriptEvent.from_dict(data))
            except (ValueError, TypeError, KeyError) as exc:
                raise ValueError(f"Corrupt transcript line {lineno} in {path}: {exc}") from exc
        return events

    @staticmethod
    def _events_form_valid_chain(events: list[TranscriptEvent], session_id: str) -> bool:
        expected_prev_hash = GENESIS_HASH
        for expected_seq, event in enumerate(events, start=1):
            if event.session_id != session_id:
                return False
            if event.seq != expected_seq or event.id != f"evt_{expected_seq:06d}":
                return False
            if event.prev_hash != expected_prev_hash:
                return False
            if not event.verify_hash():
                return False
            expected_prev_hash = event.hash
        return True
