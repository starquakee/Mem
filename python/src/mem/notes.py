from __future__ import annotations

import json
import re
import secrets
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from mem.models import NOTE_STATUSES, MemoryNote, now_iso
from mem.store import MemStore, atomic_write_text

FRONTMATTER_FENCE = "---"
NOTE_SUFFIX = ".md"

__all__ = [
    "FRONTMATTER_FENCE",
    "NOTE_SUFFIX",
    "NoteStore",
    "dump_frontmatter",
    "parse_frontmatter",
    "parse_frontmatter_block",
    "serialize_frontmatter",
]

_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")
_INT_RE = re.compile(r"^[+-]?[0-9]+$")
_FLOAT_RE = re.compile(r"^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$")
_BOOL_LITERALS = {
    "true": True,
    "True": True,
    "TRUE": True,
    "false": False,
    "False": False,
    "FALSE": False,
}
_NULL_LITERALS = frozenset({"null", "Null", "NULL", "~"})
_FORBIDDEN_BARE_START = frozenset("\"'[]{},#&*!|>%@`?")
_REQUIRED_NOTE_FIELDS = frozenset({"id", "session_id", "created_at", "updated_at"})
_OPTIONAL_NOTE_FIELDS = frozenset({"status", "tags", "source_events", "use_count"})


def _has_control_chars(text: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)


def _needs_quotes(value: str, *, in_list: bool) -> bool:
    if not value or value != value.strip():
        return True
    if value[0] in _FORBIDDEN_BARE_START or value.startswith(("- ", ": ")):
        return True
    if value.endswith(":") or ": " in value or " #" in value:
        return True
    if _has_control_chars(value):
        return True
    if value in _BOOL_LITERALS or value in _NULL_LITERALS:
        return True
    if _INT_RE.fullmatch(value) or _FLOAT_RE.fullmatch(value):
        return True
    if any(ch in value for ch in "[]{}\"'"):
        return True
    return in_list and "," in value


def _format_scalar(value: Any, *, in_list: bool) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        if _needs_quotes(value, in_list=in_list):
            return json.dumps(value, ensure_ascii=False)
        return value
    raise ValueError(
        f"Unsupported frontmatter scalar type {type(value).__name__}; "
        "expected str, int, bool, or a list of those"
    )


def _validate_key(key: Any) -> str:
    if not isinstance(key, str) or _KEY_RE.fullmatch(key) is None:
        raise ValueError(
            f"Invalid frontmatter key {key!r}; keys must match {_KEY_RE.pattern}"
        )
    return key


def dump_frontmatter(metadata: Mapping[str, Any]) -> str:
    """Serialize a flat mapping of str/int/bool/list scalars into frontmatter lines."""
    if not isinstance(metadata, Mapping):
        raise ValueError(f"metadata must be a mapping, got {type(metadata).__name__}")
    lines: list[str] = []
    for key, value in metadata.items():
        _validate_key(key)
        if isinstance(value, (list, tuple)):
            items = [_format_scalar(item, in_list=True) for item in value]
            rendered = f"[{', '.join(items)}]"
        else:
            rendered = _format_scalar(value, in_list=False)
        lines.append(f"{key}: {rendered}")
    return "".join(f"{line}\n" for line in lines)


def _parse_single_quoted(token: str, *, context: str) -> str:
    chars: list[str] = []
    index = 1
    while index < len(token):
        ch = token[index]
        if ch == "'":
            if index + 1 < len(token) and token[index + 1] == "'":
                chars.append("'")
                index += 2
                continue
            if token[index + 1 :].strip():
                raise ValueError(
                    f"Unexpected trailing content after single-quoted string in {context}"
                )
            return "".join(chars)
        chars.append(ch)
        index += 1
    raise ValueError(f"Unterminated single-quoted string in {context}")


def _split_inline_list(inner: str, *, context: str) -> list[str]:
    if not inner.strip():
        return []
    items: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    escaped = False
    item_started = False
    for ch in inner:
        if quote is not None:
            buf.append(ch)
            if quote == '"' and escaped:
                escaped = False
            elif quote == '"' and ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if not item_started and ch.isspace():
            buf.append(ch)
            continue
        if not item_started and ch in {'"', "'"}:
            quote = ch
            item_started = True
            buf.append(ch)
        elif ch == ",":
            items.append("".join(buf))
            buf = []
            item_started = False
        elif ch in "[]":
            raise ValueError(f"Nested or unbalanced brackets in inline list for {context}")
        else:
            item_started = True
            buf.append(ch)
    if quote is not None:
        raise ValueError(f"Unterminated quoted string in inline list for {context}")
    items.append("".join(buf))
    return items


def _parse_inline_list(token: str, *, context: str) -> list[Any]:
    if not token.endswith("]"):
        raise ValueError(f"Unterminated inline list in {context}: {token!r}")
    raw_items = _split_inline_list(token[1:-1], context=context)
    return [_parse_scalar(item, context=f"list item in {context}") for item in raw_items]


def _parse_bare_string(token: str, *, context: str) -> str:
    if token in _NULL_LITERALS:
        raise ValueError(
            f"Null value {token!r} is not supported in {context}; quote it as a string"
        )
    if token[0] in _FORBIDDEN_BARE_START or token.startswith(("- ", ": ")):
        raise ValueError(f"Unsupported YAML construct starting with {token[0]!r} in {context}")
    if token.endswith(":") or ": " in token:
        raise ValueError(f"Unquoted ': ' in bare scalar for {context}; quote the string explicitly")
    if _has_control_chars(token):
        raise ValueError(f"Control character in bare scalar for {context}; quote the string")
    if any(ch in token for ch in "[]{}"):
        raise ValueError(f"Unquoted bracket/brace in bare scalar for {context}; quote the string")
    return token


def _parse_scalar(raw: str, *, context: str) -> Any:
    token = raw.strip()
    if not token:
        raise ValueError(f"Missing value for {context}; use '\"\"' for an empty string")
    if token.startswith('"'):
        try:
            value, end = json.JSONDecoder().raw_decode(token)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid double-quoted string in {context}: {exc}") from exc
        if not isinstance(value, str) or token[end:].strip():
            raise ValueError(f"Unexpected trailing content after quoted string in {context}")
        return value
    if token.startswith("'"):
        return _parse_single_quoted(token, context=context)
    if token.startswith("["):
        return _parse_inline_list(token, context=context)
    if token in _BOOL_LITERALS:
        return _BOOL_LITERALS[token]
    if _INT_RE.fullmatch(token):
        return int(token)
    if _FLOAT_RE.fullmatch(token):
        raise ValueError(
            f"Float value {token!r} is not supported in {context}; expected str, int, bool, or list"
        )
    return _parse_bare_string(token, context=context)


def parse_frontmatter_block(block: str) -> dict[str, Any]:
    """Parse the inner lines of a strict frontmatter block (without '---' fences)."""
    if not isinstance(block, str):
        raise ValueError(f"frontmatter block must be a str, got {type(block).__name__}")
    result: dict[str, Any] = {}
    for lineno, raw_line in enumerate(block.split("\n"), start=1):
        line = raw_line[:-1] if raw_line.endswith("\r") else raw_line
        if not line.strip():
            continue
        if line != line.lstrip():
            raise ValueError(f"Line {lineno}: unexpected indentation in frontmatter")
        key, sep, raw_value = line.partition(":")
        if not sep:
            raise ValueError(f"Line {lineno}: expected 'key: value', got {line!r}")
        _validate_key(key)
        if key in result:
            raise ValueError(f"Line {lineno}: duplicate frontmatter key {key!r}")
        result[key] = _parse_scalar(raw_value, context=f"key {key!r} on line {lineno}")
    return result


def _is_fence(line: str) -> bool:
    return line == FRONTMATTER_FENCE or line == f"{FRONTMATTER_FENCE}\r"


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """Split a Markdown document with '---' frontmatter into (metadata, body).

    Raises ValueError for missing/unterminated fences or malformed frontmatter.
    """
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    lines = text.split("\n")
    if not lines or not _is_fence(lines[0]):
        raise ValueError("Document must start with a '---' frontmatter fence on the first line")
    closing_index: int | None = None
    for index in range(1, len(lines)):
        if _is_fence(lines[index]):
            closing_index = index
            break
    if closing_index is None:
        raise ValueError("Unterminated frontmatter block: missing closing '---' fence")
    metadata = parse_frontmatter_block("\n".join(lines[1:closing_index]))
    body = "\n".join(lines[closing_index + 1 :]).strip("\n")
    return metadata, body


def serialize_frontmatter(metadata: Mapping[str, Any], body: str) -> str:
    """Render a complete Markdown document with '---' frontmatter and a body."""
    if not isinstance(body, str):
        raise ValueError(f"body must be a str, got {type(body).__name__}")
    frontmatter = dump_frontmatter(metadata)
    normalized = body.strip("\n")
    if normalized:
        return f"{FRONTMATTER_FENCE}\n{frontmatter}{FRONTMATTER_FENCE}\n\n{normalized}\n"
    return f"{FRONTMATTER_FENCE}\n{frontmatter}{FRONTMATTER_FENCE}\n"


def _require_safe_id(name: str, value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    if value in {".", ".."} or any(ch in value for ch in ("/", "\\", "\x00")):
        raise ValueError(f"{name} must be a path-safe identifier, got {value!r}")
    return value


def _validate_status(status: Any) -> str:
    if not isinstance(status, str) or status not in NOTE_STATUSES:
        raise ValueError(
            f"Invalid note status {status!r}; expected one of {sorted(NOTE_STATUSES)}"
        )
    return status


def _validate_body(body: Any) -> str:
    if not isinstance(body, str):
        raise ValueError(f"body must be a str, got {type(body).__name__}")
    normalized = body.strip()
    if not normalized:
        raise ValueError("body must be a non-empty string")
    return normalized


def _coerce_str_list(name: str, value: Iterable[str]) -> list[str]:
    if isinstance(value, (str, bytes, Mapping)) or not isinstance(value, Iterable):
        raise ValueError(f"{name} must be an iterable of strings, got {type(value).__name__}")
    items = list(value)
    for item in items:
        if not isinstance(item, str) or not item.strip():
            raise ValueError(f"{name} items must be non-empty strings, got {item!r}")
    return items


def _require_str_field(name: str, value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Frontmatter field {name!r} must be a non-empty string")
    return value


def _require_str_list_field(name: str, value: Any) -> list[str]:
    if not isinstance(value, list):
        raise ValueError(f"Frontmatter field {name!r} must be a list of strings")
    return _coerce_str_list(name, value)


def _generate_note_id() -> str:
    return f"note-{datetime.now(UTC).strftime('%Y%m%d')}-{secrets.token_hex(3)}"


class NoteStore:
    """Layer 2 Markdown memory notes with strict frontmatter and verification lifecycle."""

    def __init__(self, store: MemStore) -> None:
        self.store = store

    def note_path(self, note_id: str) -> Path:
        safe_id = _require_safe_id("note_id", note_id)
        return self.store.notes_dir / f"{safe_id}{NOTE_SUFFIX}"

    def create(
        self,
        body: str,
        session_id: str,
        source_events: Iterable[str] = (),
        tags: Iterable[str] = (),
        status: str = "unverified",
        note_id: str | None = None,
    ) -> MemoryNote:
        """Create and persist a new note.

        Raises ValueError for empty/whitespace body, invalid status, unsafe IDs,
        or malformed tags/source_events, and FileExistsError if note_id exists.
        """
        clean_body = _validate_body(body)
        clean_session = _require_safe_id("session_id", session_id)
        clean_status = _validate_status(status)
        clean_tags = _coerce_str_list("tags", tags)
        clean_sources = _coerce_str_list("source_events", source_events)

        if note_id is None:
            candidate = _generate_note_id()
            while self.note_path(candidate).exists():
                candidate = _generate_note_id()
            resolved_id = candidate
        else:
            resolved_id = _require_safe_id("note_id", note_id)

        path = self.note_path(resolved_id)
        if path.exists() or path.is_symlink():
            raise FileExistsError(f"Note {resolved_id!r} already exists at {path}")

        timestamp = now_iso()
        note = MemoryNote(
            id=resolved_id,
            session_id=clean_session,
            body=clean_body,
            status=clean_status,
            tags=clean_tags,
            source_events=clean_sources,
            use_count=0,
            created_at=timestamp,
            updated_at=timestamp,
        )
        atomic_write_text(path, self._render(note))
        return note

    def get(self, note_id: str) -> MemoryNote:
        """Return the note by ID.

        Raises ValueError for unsafe note_id or corrupt frontmatter/body, and
        KeyError when the note does not exist.
        """
        path = self.note_path(note_id)
        return self._read_note(path)

    def list(self, status: str | None = None) -> list[MemoryNote]:
        """Return notes sorted by ID, optionally filtered by status."""
        if status is not None:
            _validate_status(status)
        directory = self.store.notes_dir
        if not directory.is_dir():
            return []
        notes: list[MemoryNote] = []
        for path in sorted(directory.glob(f"*{NOTE_SUFFIX}"), key=lambda item: item.name):
            if path.is_symlink() or not path.is_file():
                continue
            note = self._read_note(path)
            if status is None or note.status == status:
                notes.append(note)
        return notes

    def update(
        self,
        note_id: str,
        body: str | None = None,
        status: str | None = None,
        tags: Iterable[str] | None = None,
        source_events: Iterable[str] | None = None,
        increment_use: bool = False,
    ) -> MemoryNote:
        """Update fields on an existing note, refresh updated_at, and persist atomically.

        Validation runs before any disk write so invalid updates leave the stored
        note untouched.
        """
        if not isinstance(increment_use, bool):
            raise ValueError(f"increment_use must be a bool, got {type(increment_use).__name__}")
        existing = self.get(note_id)
        updated = MemoryNote(
            id=existing.id,
            session_id=existing.session_id,
            body=_validate_body(body) if body is not None else existing.body,
            status=_validate_status(status) if status is not None else existing.status,
            tags=_coerce_str_list("tags", tags) if tags is not None else list(existing.tags),
            source_events=(
                _coerce_str_list("source_events", source_events)
                if source_events is not None
                else list(existing.source_events)
            ),
            use_count=existing.use_count + (1 if increment_use else 0),
            created_at=existing.created_at,
            updated_at=now_iso(),
        )
        atomic_write_text(self.note_path(updated.id), self._render(updated))
        return updated

    def delete(self, note_id: str) -> None:
        """Delete a note by ID; raises KeyError if it does not exist."""
        path = self.note_path(note_id)
        if path.is_symlink():
            raise ValueError(f"Refusing to delete symlinked note {path}")
        if not path.is_file():
            raise KeyError(f"Note not found: {note_id!r}")
        path.unlink()

    @staticmethod
    def _render(note: MemoryNote) -> str:
        metadata = {
            "id": note.id,
            "created_at": note.created_at,
            "updated_at": note.updated_at,
            "session_id": note.session_id,
            "status": note.status,
            "tags": list(note.tags),
            "source_events": list(note.source_events),
            "use_count": note.use_count,
        }
        return serialize_frontmatter(metadata, note.body)

    @staticmethod
    def _read_note(path: Path) -> MemoryNote:
        if path.is_symlink():
            raise ValueError(f"Refusing to access symlinked note {path}")
        if not path.is_file():
            raise KeyError(f"Note not found: {path.stem!r}")
        try:
            with path.open("r", encoding="utf-8", newline="") as handle:
                raw = handle.read()
        except UnicodeDecodeError as exc:
            raise ValueError(f"Note {path} is not valid UTF-8: {exc}") from exc
        metadata, body = parse_frontmatter(raw)

        missing = _REQUIRED_NOTE_FIELDS - metadata.keys()
        if missing:
            raise ValueError(f"Note {path} missing required frontmatter fields: {sorted(missing)}")
        unknown = metadata.keys() - (_REQUIRED_NOTE_FIELDS | _OPTIONAL_NOTE_FIELDS)
        if unknown:
            raise ValueError(f"Note {path} has unknown frontmatter fields: {sorted(unknown)}")

        note_id = _require_safe_id("id", metadata["id"])
        if note_id != path.stem:
            raise ValueError(
                f"Note ID mismatch in {path}: frontmatter id {note_id!r} != filename {path.stem!r}"
            )
        if "use_count" in metadata:
            use_count = metadata["use_count"]
            if isinstance(use_count, bool) or not isinstance(use_count, int):
                raise ValueError(f"Frontmatter field 'use_count' must be an int in {path}")
        else:
            use_count = 0

        return MemoryNote(
            id=note_id,
            session_id=_require_str_field("session_id", metadata["session_id"]),
            body=body,
            status=_validate_status(metadata.get("status", "unverified")),
            tags=_require_str_list_field("tags", metadata.get("tags", [])),
            source_events=_require_str_list_field(
                "source_events", metadata.get("source_events", [])
            ),
            use_count=use_count,
            created_at=_require_str_field("created_at", metadata["created_at"]),
            updated_at=_require_str_field("updated_at", metadata["updated_at"]),
        )
