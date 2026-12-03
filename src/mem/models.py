from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Self

ROLES = frozenset({"user", "assistant", "tool", "system"})
EVENT_KINDS = frozenset({"message", "tool_call", "tool_result", "feedback"})
NOTE_STATUSES = frozenset({"unverified", "verified", "stale"})
SEARCH_LAYERS = frozenset({"note", "wiki", "transcript"})
DREAM_RUN_STATUSES = frozenset({"running", "completed", "failed", "rolled_back"})

SLUG_PATTERN = r"^[a-z0-9][a-z0-9-]*$"
SLUG_RE = re.compile(SLUG_PATTERN)
NOTE_ID_PATTERN = r"^note-\d{8}-[0-9a-f]{6}$"
NOTE_ID_RE = re.compile(NOTE_ID_PATTERN)
HEX_HASH_RE = re.compile(r"^[0-9a-f]{64}$")
GENESIS_HASH = "0" * 64

_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\s]")


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def estimate_tokens(text: str) -> int:
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    tokens = 0
    for match in _TOKEN_RE.finditer(text):
        piece = match.group(0)
        if "\u4e00" <= piece[0] <= "\u9fff" or not piece.isascii():
            tokens += 1
        else:
            tokens += (len(piece) + 3) // 4
    return tokens


def is_valid_slug(slug: str) -> bool:
    return isinstance(slug, str) and SLUG_RE.fullmatch(slug) is not None


def validate_slug(slug: str) -> str:
    if not is_valid_slug(slug):
        raise ValueError(f"Invalid wiki slug {slug!r}; must match {SLUG_PATTERN}")
    return slug


def _require_str(name: str, value: Any, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{name} must be a str, got {type(value).__name__}")
    if not allow_empty and not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    return value


def _require_int(name: str, value: Any, *, minimum: int | None = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an int, got {type(value).__name__}")
    if minimum is not None and value < minimum:
        raise ValueError(f"{name} must be >= {minimum}, got {value}")
    return value


def _require_str_list(name: str, value: Any) -> list[str]:
    if not isinstance(value, list):
        raise ValueError(f"{name} must be a list of strings, got {type(value).__name__}")
    for item in value:
        _require_str(f"{name} item", item)
    return list(value)


def _require_str_dict(name: str, value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or any(not isinstance(key, str) for key in value):
        raise ValueError(f"{name} must be a dict with string keys")
    return dict(value)


def _require_dict_list(name: str, value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise ValueError(f"{name} must be a list of dicts")
    return [dict(item) for item in value]


def _require_safe_id(name: str, value: Any) -> str:
    text = _require_str(name, value)
    if text in {".", ".."} or any(ch in text for ch in ("/", "\\", "\x00")):
        raise ValueError(f"{name} must be a path-safe identifier, got {text!r}")
    return text


def _require_hex_hash(name: str, value: Any) -> str:
    if not isinstance(value, str) or HEX_HASH_RE.fullmatch(value) is None:
        raise ValueError(f"{name} must be 64 lowercase hex characters")
    return value


def _check_keys(
    data: Mapping[str, Any],
    required: frozenset[str],
    optional: frozenset[str],
    model_name: str,
) -> None:
    if not isinstance(data, Mapping):
        raise ValueError(f"{model_name}.from_dict expects a mapping, got {type(data).__name__}")
    missing = required - data.keys()
    if missing:
        raise ValueError(f"{model_name} missing required fields: {sorted(missing)}")
    unknown = data.keys() - (required | optional)
    if unknown:
        raise ValueError(f"{model_name} unknown fields: {sorted(unknown)}")


@dataclass
class TranscriptEvent:
    id: str
    session_id: str
    seq: int
    role: str
    kind: str
    content: str
    prev_hash: str
    hash: str
    timestamp: str = field(default_factory=now_iso)
    metadata: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        _require_safe_id("id", self.id)
        _require_safe_id("session_id", self.session_id)
        _require_int("seq", self.seq, minimum=1)
        if self.role not in ROLES:
            raise ValueError(f"Invalid role {self.role!r}; expected one of {sorted(ROLES)}")
        if self.kind not in EVENT_KINDS:
            raise ValueError(f"Invalid kind {self.kind!r}; expected one of {sorted(EVENT_KINDS)}")
        _require_str("content", self.content, allow_empty=True)
        _require_str("timestamp", self.timestamp)
        _require_str_dict("metadata", self.metadata)
        _require_hex_hash("prev_hash", self.prev_hash)
        _require_hex_hash("hash", self.hash)

    def hash_payload(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "session_id": self.session_id,
            "seq": self.seq,
            "timestamp": self.timestamp,
            "role": self.role,
            "kind": self.kind,
            "content": self.content,
            "metadata": self.metadata,
            "prev_hash": self.prev_hash,
        }

    def compute_hash(self) -> str:
        canonical = json.dumps(
            self.hash_payload(),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def verify_hash(self) -> bool:
        return self.hash == self.compute_hash()

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "session_id": self.session_id,
            "seq": self.seq,
            "timestamp": self.timestamp,
            "role": self.role,
            "kind": self.kind,
            "content": self.content,
            "metadata": dict(self.metadata),
            "prev_hash": self.prev_hash,
            "hash": self.hash,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        _check_keys(
            data,
            frozenset({"id", "session_id", "seq", "role", "kind", "content", "prev_hash", "hash"}),
            frozenset({"timestamp", "metadata"}),
            "TranscriptEvent",
        )
        kwargs: dict[str, Any] = {
            "id": data["id"],
            "session_id": data["session_id"],
            "seq": data["seq"],
            "role": data["role"],
            "kind": data["kind"],
            "content": data["content"],
            "prev_hash": data["prev_hash"],
            "hash": data["hash"],
        }
        if "timestamp" in data:
            kwargs["timestamp"] = data["timestamp"]
        if "metadata" in data:
            kwargs["metadata"] = data["metadata"]
        return cls(**kwargs)


@dataclass
class MemoryNote:
    id: str
    session_id: str
    body: str
    status: str = "unverified"
    tags: list[str] = field(default_factory=list)
    source_events: list[str] = field(default_factory=list)
    use_count: int = 0
    created_at: str = field(default_factory=now_iso)
    updated_at: str = field(default_factory=now_iso)

    def __post_init__(self) -> None:
        _require_safe_id("id", self.id)
        _require_safe_id("session_id", self.session_id)
        _require_str("body", self.body)
        if self.status not in NOTE_STATUSES:
            raise ValueError(
                f"Invalid note status {self.status!r}; expected one of {sorted(NOTE_STATUSES)}"
            )
        self.tags = _require_str_list("tags", self.tags)
        self.source_events = _require_str_list("source_events", self.source_events)
        _require_int("use_count", self.use_count, minimum=0)
        _require_str("created_at", self.created_at)
        _require_str("updated_at", self.updated_at)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "session_id": self.session_id,
            "body": self.body,
            "status": self.status,
            "tags": list(self.tags),
            "source_events": list(self.source_events),
            "use_count": self.use_count,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        _check_keys(
            data,
            frozenset({"id", "session_id", "body"}),
            frozenset(
                {"status", "tags", "source_events", "use_count", "created_at", "updated_at"}
            ),
            "MemoryNote",
        )
        kwargs: dict[str, Any] = {
            "id": data["id"],
            "session_id": data["session_id"],
            "body": data["body"],
        }
        for key in ("status", "tags", "source_events", "use_count", "created_at", "updated_at"):
            if key in data:
                kwargs[key] = data[key]
        return cls(**kwargs)


@dataclass
class WikiPage:
    slug: str
    title: str
    body: str
    source_notes: list[str] = field(default_factory=list)
    source_events: list[str] = field(default_factory=list)
    updated_at: str = field(default_factory=now_iso)

    def __post_init__(self) -> None:
        validate_slug(self.slug)
        _require_str("title", self.title)
        _require_str("body", self.body, allow_empty=True)
        self.source_notes = _require_str_list("source_notes", self.source_notes)
        self.source_events = _require_str_list("source_events", self.source_events)
        _require_str("updated_at", self.updated_at)

    def to_dict(self) -> dict[str, Any]:
        return {
            "slug": self.slug,
            "title": self.title,
            "body": self.body,
            "source_notes": list(self.source_notes),
            "source_events": list(self.source_events),
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        _check_keys(
            data,
            frozenset({"slug", "title", "body"}),
            frozenset({"source_notes", "source_events", "updated_at"}),
            "WikiPage",
        )
        kwargs: dict[str, Any] = {
            "slug": data["slug"],
            "title": data["title"],
            "body": data["body"],
        }
        for key in ("source_notes", "source_events", "updated_at"):
            if key in data:
                kwargs[key] = data[key]
        return cls(**kwargs)


@dataclass
class SearchResult:
    doc_id: str
    layer: str
    title: str
    snippet: str
    score: float
    source_events: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        _require_str("doc_id", self.doc_id)
        if self.layer not in SEARCH_LAYERS:
            raise ValueError(
                f"Invalid search layer {self.layer!r}; expected one of {sorted(SEARCH_LAYERS)}"
            )
        _require_str("title", self.title, allow_empty=True)
        _require_str("snippet", self.snippet, allow_empty=True)
        if isinstance(self.score, bool) or not isinstance(self.score, (int, float)):
            raise ValueError(f"score must be a number, got {type(self.score).__name__}")
        if not math.isfinite(self.score) or self.score < 0:
            raise ValueError(f"score must be a finite non-negative number, got {self.score}")
        self.score = float(self.score)
        self.source_events = _require_str_list("source_events", self.source_events)

    def to_dict(self) -> dict[str, Any]:
        return {
            "doc_id": self.doc_id,
            "layer": self.layer,
            "title": self.title,
            "snippet": self.snippet,
            "score": self.score,
            "source_events": list(self.source_events),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        _check_keys(
            data,
            frozenset({"doc_id", "layer", "title", "snippet", "score"}),
            frozenset({"source_events"}),
            "SearchResult",
        )
        kwargs: dict[str, Any] = {
            "doc_id": data["doc_id"],
            "layer": data["layer"],
            "title": data["title"],
            "snippet": data["snippet"],
            "score": data["score"],
        }
        if "source_events" in data:
            kwargs["source_events"] = data["source_events"]
        return cls(**kwargs)


@dataclass
class DreamRun:
    run_id: str
    status: str = "completed"
    started_at: str = field(default_factory=now_iso)
    finished_at: str | None = None
    stages: list[dict[str, Any]] = field(default_factory=list)
    counts: dict[str, int] = field(default_factory=dict)
    before_memory_md: str = ""
    after_memory_md: str = ""
    bloat_check: dict[str, Any] = field(default_factory=dict)
    snapshot_id: str | None = None
    error: str | None = None
    rolled_back_at: str | None = None
    actions: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        _require_safe_id("run_id", self.run_id)
        if self.status not in DREAM_RUN_STATUSES:
            allowed = sorted(DREAM_RUN_STATUSES)
            raise ValueError(
                f"Invalid dream run status {self.status!r}; expected one of {allowed}"
            )
        _require_str("started_at", self.started_at)
        for name in ("finished_at", "rolled_back_at", "error"):
            value = getattr(self, name)
            if value is not None:
                _require_str(name, value)
        if self.snapshot_id is not None:
            _require_safe_id("snapshot_id", self.snapshot_id)
        self.stages = _require_dict_list("stages", self.stages)
        self.actions = _require_dict_list("actions", self.actions)
        if not isinstance(self.counts, dict) or any(
            not isinstance(key, str) or isinstance(val, bool) or not isinstance(val, int)
            for key, val in self.counts.items()
        ):
            raise ValueError("counts must be a dict mapping string keys to ints")
        self.counts = dict(self.counts)
        _require_str("before_memory_md", self.before_memory_md, allow_empty=True)
        _require_str("after_memory_md", self.after_memory_md, allow_empty=True)
        self.bloat_check = _require_str_dict("bloat_check", self.bloat_check)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "status": self.status,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "stages": [dict(stage) for stage in self.stages],
            "counts": dict(self.counts),
            "before_memory_md": self.before_memory_md,
            "after_memory_md": self.after_memory_md,
            "bloat_check": dict(self.bloat_check),
            "snapshot_id": self.snapshot_id,
            "error": self.error,
            "rolled_back_at": self.rolled_back_at,
            "actions": [dict(action) for action in self.actions],
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        optional = frozenset(
            {
                "status",
                "started_at",
                "finished_at",
                "stages",
                "counts",
                "before_memory_md",
                "after_memory_md",
                "bloat_check",
                "snapshot_id",
                "error",
                "rolled_back_at",
                "actions",
            }
        )
        _check_keys(data, frozenset({"run_id"}), optional, "DreamRun")
        kwargs: dict[str, Any] = {"run_id": data["run_id"]}
        for key in optional:
            if key in data:
                kwargs[key] = data[key]
        return cls(**kwargs)
