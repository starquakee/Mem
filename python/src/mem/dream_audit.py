from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from mem.llm import Dreamer, ScriptedDreamer
from mem.models import NOTE_STATUSES, MemoryNote, TranscriptEvent
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore

ACTIVE_STATUSES = frozenset({"unverified", "verified"})

AUDIT_INSTRUCTIONS = (
    "Audit each active note against its resolved_events and session_events transcript "
    'ground truth. Return {"corrections": [{"note_id", "new_body", "new_status", "reason", '
    '"evidence_event"}]}. Correct contradictions using transcript evidence, set '
    "new_status to verified (confirmed or corrected), stale (obsolete), or unverified, "
    "and cite an existing <session_id>:<event_id> ref in evidence_event. "
    "Return an empty corrections list when every note is accurate."
)

__all__ = [
    "ACTIVE_STATUSES",
    "AUDIT_INSTRUCTIONS",
    "AuditResult",
    "AuditValidationError",
    "audit_notes",
    "deterministic_audit",
]

_CORRECTION_TEXT_RE = re.compile(
    r"\bCorrection:[ \t]*(?P<old>.+?)[ \t]*->[ \t]*(?P<new>[^\r\n]+)",
    re.IGNORECASE,
)
_QUOTE_PAIRS = frozenset({('"', '"'), ("'", "'"), ("`", "`")})


@dataclass
class AuditResult:
    """Summary of a Dreaming audit pass over active memory notes."""

    checked: int
    corrected: int
    items: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        for name in ("checked", "corrected"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError(f"{name} must be a non-negative int, got {value!r}")
        if self.corrected > self.checked:
            raise ValueError(
                f"corrected ({self.corrected}) cannot exceed checked ({self.checked})"
            )
        if not isinstance(self.items, list) or any(
            not isinstance(item, dict) for item in self.items
        ):
            raise ValueError("items must be a list of dicts")
        self.items = [dict(item) for item in self.items]

    def to_dict(self) -> dict[str, Any]:
        return {
            "checked": self.checked,
            "corrected": self.corrected,
            "items": [dict(item) for item in self.items],
        }


class AuditValidationError(ValueError):
    """Raised when proposed audit corrections fail schema or provenance validation."""

    def __init__(self, errors: Iterable[Mapping[str, Any]]) -> None:
        if isinstance(errors, (str, bytes, Mapping)) or not isinstance(errors, Iterable):
            raise ValueError("errors must be an iterable of error mappings")
        collected = list(errors)
        if not collected or any(not isinstance(error, Mapping) for error in collected):
            raise ValueError("AuditValidationError requires at least one error mapping")
        self.errors: list[dict[str, Any]] = [dict(error) for error in collected]
        summary = "; ".join(
            f"[{error.get('index')}] {error.get('code')}: {error.get('message')}"
            for error in self.errors
        )
        super().__init__(f"Audit validation failed ({len(self.errors)} error(s)): {summary}")

    def to_dict(self) -> dict[str, Any]:
        return {
            "error": "audit_validation_failed",
            "count": len(self.errors),
            "errors": [dict(error) for error in self.errors],
        }


@dataclass(frozen=True)
class _ValidatedCorrection:
    note: MemoryNote
    new_body: str
    new_status: str
    reason: str
    evidence_event: str


def _error(
    index: int,
    note_id: str | None,
    field_name: str | None,
    code: str,
    message: str,
) -> dict[str, Any]:
    return {
        "index": index,
        "note_id": note_id,
        "field": field_name,
        "code": code,
        "message": message,
    }


def _serialize_event_for_payload(event: TranscriptEvent, ref: str) -> dict[str, Any]:
    return {
        "ref": ref,
        "resolved": True,
        "id": event.id,
        "session_id": event.session_id,
        "seq": event.seq,
        "timestamp": event.timestamp,
        "role": event.role,
        "kind": event.kind,
        "content": event.content,
        "metadata": dict(event.metadata),
    }


def _resolve_source_event(transcripts: TranscriptStore, ref: str) -> dict[str, Any]:
    try:
        event = transcripts.get_event(ref)
    except (ValueError, KeyError) as exc:
        return {
            "ref": ref,
            "resolved": False,
            "error": str(exc),
            "content": None,
            "metadata": {},
        }
    return _serialize_event_for_payload(event, ref)


def _note_to_payload(note: MemoryNote, transcripts: TranscriptStore) -> dict[str, Any]:
    return {
        "id": note.id,
        "session_id": note.session_id,
        "body": note.body,
        "status": note.status,
        "tags": list(note.tags),
        "use_count": note.use_count,
        "created_at": note.created_at,
        "updated_at": note.updated_at,
        "source_events": list(note.source_events),
        "resolved_events": [
            _resolve_source_event(transcripts, ref) for ref in note.source_events
        ],
    }


def _collect_session_events(
    transcripts: TranscriptStore,
    active_notes: Iterable[MemoryNote],
) -> dict[str, list[dict[str, Any]]]:
    session_ids: set[str] = set()
    for note in active_notes:
        session_ids.add(note.session_id)
        for ref in note.source_events:
            session_id, sep, _ = ref.rpartition(":")
            if sep and session_id:
                session_ids.add(session_id)

    events_by_session: dict[str, list[dict[str, Any]]] = {}
    for session_id in sorted(session_ids):
        try:
            events = transcripts.read_session(session_id)
        except ValueError:
            continue
        events_by_session[session_id] = [
            _serialize_event_for_payload(event, f"{session_id}:{event.id}")
            for event in events
        ]
    return events_by_session


def _clean_correction_phrase(raw: str) -> str:
    phrase = raw.strip()
    if len(phrase) >= 2 and (phrase[0], phrase[-1]) in _QUOTE_PAIRS:
        phrase = phrase[1:-1].strip()
    if len(phrase) > 1 and phrase.endswith(".") and not phrase.endswith(".."):
        phrase = phrase[:-1].rstrip()
    if len(phrase) >= 2 and (phrase[0], phrase[-1]) in _QUOTE_PAIRS:
        phrase = phrase[1:-1].strip()
    return phrase


def _replace_contradiction(body: str, old: str, new: str) -> str | None:
    if not old or old == new:
        return None
    if old in body:
        return body.replace(old, new)
    pattern = re.compile(re.escape(old), re.IGNORECASE)
    if pattern.search(body) is None:
        return None
    return pattern.sub(lambda _: new, body)


def _correction_from_event(body: str, event: Mapping[str, Any]) -> dict[str, Any] | None:
    ref = event.get("ref")
    if not isinstance(ref, str) or not ref:
        return None

    metadata = event.get("metadata")
    if isinstance(metadata, Mapping):
        rule = metadata.get("correction")
        if isinstance(rule, Mapping):
            contains = rule.get("contains")
            replace_with = rule.get("replace_with")
            reason = rule.get("reason")
            if (
                isinstance(contains, str)
                and bool(contains)
                and isinstance(replace_with, str)
            ):
                new_body = _replace_contradiction(body, contains, replace_with)
                if new_body is not None and new_body.strip():
                    clean_reason = (
                        reason.strip()
                        if isinstance(reason, str) and reason.strip()
                        else f"Ground-truth correction in transcript {ref}"
                    )
                    return {
                        "new_body": new_body,
                        "new_status": "verified",
                        "reason": clean_reason,
                        "evidence_event": ref,
                    }

    content = event.get("content")
    if isinstance(content, str):
        for match in _CORRECTION_TEXT_RE.finditer(content):
            old = _clean_correction_phrase(match.group("old"))
            new = _clean_correction_phrase(match.group("new"))
            if not old or not new:
                continue
            new_body = _replace_contradiction(body, old, new)
            if new_body is not None and new_body.strip():
                return {
                    "new_body": new_body,
                    "new_status": "verified",
                    "reason": f"Transcript correction '{old}' -> '{new}' in {ref}",
                    "evidence_event": ref,
                }
    return None


def _candidate_events(
    note: Mapping[str, Any],
    session_events: Mapping[str, Any],
) -> list[Mapping[str, Any]]:
    candidates: list[Mapping[str, Any]] = []
    seen_refs: set[str] = set()
    session_ids: list[str] = []

    note_session = note.get("session_id")
    if isinstance(note_session, str) and note_session:
        session_ids.append(note_session)

    resolved = note.get("resolved_events", [])
    if isinstance(resolved, list):
        for event in resolved:
            if not isinstance(event, Mapping) or event.get("resolved") is False:
                continue
            ref = event.get("ref")
            if isinstance(ref, str):
                if ref in seen_refs:
                    continue
                seen_refs.add(ref)
            candidates.append(event)
            event_session = event.get("session_id")
            if isinstance(event_session, str) and event_session not in session_ids:
                session_ids.append(event_session)

    for session_id in session_ids:
        events = session_events.get(session_id, [])
        if not isinstance(events, list):
            continue
        for event in events:
            if not isinstance(event, Mapping):
                continue
            ref = event.get("ref")
            if isinstance(ref, str):
                if ref in seen_refs:
                    continue
                seen_refs.add(ref)
            candidates.append(event)
    return candidates


def deterministic_audit(payload: dict[str, Any]) -> dict[str, Any]:
    """Propose corrections from cited transcript Correction rules and ground-truth metadata.

    Cited events are checked first; uncited events from the note's session transcripts
    are then checked so corrections recorded after a note was written still repair it.
    """
    if not isinstance(payload, dict):
        raise ValueError(f"payload must be a dict, got {type(payload).__name__}")
    raw_notes = payload.get("notes", [])
    if not isinstance(raw_notes, list):
        raise ValueError(f"payload 'notes' must be a list, got {type(raw_notes).__name__}")
    raw_sessions = payload.get("session_events", {})
    if not isinstance(raw_sessions, Mapping):
        raise ValueError(
            f"payload 'session_events' must be a mapping, got {type(raw_sessions).__name__}"
        )

    corrections: list[dict[str, Any]] = []
    for note in raw_notes:
        if not isinstance(note, Mapping):
            continue
        note_id = note.get("id")
        body = note.get("body")
        if not isinstance(note_id, str) or not isinstance(body, str):
            continue
        for event in _candidate_events(note, raw_sessions):
            proposed = _correction_from_event(body, event)
            if proposed is not None:
                corrections.append({"note_id": note_id, **proposed})
                break
    return {"corrections": corrections}


def _validate_corrections(
    response: Mapping[str, Any],
    *,
    notes: NoteStore,
    transcripts: TranscriptStore,
    active_notes: Mapping[str, MemoryNote],
) -> list[_ValidatedCorrection]:
    raw_corrections = response.get("corrections", [])
    if not isinstance(raw_corrections, list):
        raise AuditValidationError(
            [
                _error(
                    -1,
                    None,
                    "corrections",
                    "invalid_schema",
                    f"'corrections' must be a list, got {type(raw_corrections).__name__}",
                )
            ]
        )

    errors: list[dict[str, Any]] = []
    validated: list[_ValidatedCorrection] = []
    seen_note_ids: set[str] = set()

    for index, entry in enumerate(raw_corrections):
        if not isinstance(entry, Mapping):
            errors.append(
                _error(
                    index,
                    None,
                    None,
                    "invalid_entry",
                    f"Correction entry must be an object, got {type(entry).__name__}",
                )
            )
            continue

        raw_note_id = entry.get("note_id")
        note_id = raw_note_id if isinstance(raw_note_id, str) else None
        note: MemoryNote | None = None
        note_valid = True

        if note_id is None or not note_id.strip():
            errors.append(
                _error(
                    index,
                    note_id,
                    "note_id",
                    "invalid_note_id",
                    f"note_id must be a non-empty string, got {raw_note_id!r}",
                )
            )
            note_valid = False
        else:
            try:
                note = notes.get(note_id)
            except KeyError:
                errors.append(
                    _error(
                        index,
                        note_id,
                        "note_id",
                        "unknown_note",
                        f"Note not found: {note_id!r}",
                    )
                )
                note_valid = False
            except ValueError as exc:
                errors.append(_error(index, note_id, "note_id", "invalid_note_id", str(exc)))
                note_valid = False

        if note_valid and note is not None:
            if note.id not in active_notes or note.status not in ACTIVE_STATUSES:
                errors.append(
                    _error(
                        index,
                        note.id,
                        "note_id",
                        "inactive_note",
                        f"Note {note.id!r} has status {note.status!r}; only active notes "
                        f"({sorted(ACTIVE_STATUSES)}) can be audited",
                    )
                )
                note_valid = False
            elif note.id in seen_note_ids:
                errors.append(
                    _error(
                        index,
                        note.id,
                        "note_id",
                        "duplicate_note",
                        f"Multiple corrections target note {note.id!r} in one audit batch",
                    )
                )
                note_valid = False
            else:
                seen_note_ids.add(note.id)

        raw_body = entry.get("new_body")
        body_valid = isinstance(raw_body, str) and bool(raw_body.strip())
        if not body_valid:
            errors.append(
                _error(
                    index,
                    note_id,
                    "new_body",
                    "invalid_new_body",
                    "new_body must be a non-empty string",
                )
            )

        raw_status = entry.get("new_status")
        status_valid = isinstance(raw_status, str) and raw_status in NOTE_STATUSES
        if not status_valid:
            errors.append(
                _error(
                    index,
                    note_id,
                    "new_status",
                    "invalid_new_status",
                    f"Invalid new_status {raw_status!r}; expected one of {sorted(NOTE_STATUSES)}",
                )
            )

        reason_present = "reason" in entry
        raw_reason = entry.get("reason")
        reason_valid = reason_present and isinstance(raw_reason, str)
        if not reason_valid:
            errors.append(
                _error(
                    index,
                    note_id,
                    "reason",
                    "invalid_reason",
                    "reason is required and must be a string",
                )
            )

        raw_evidence = entry.get("evidence_event")
        evidence_valid = False
        if not isinstance(raw_evidence, str) or not raw_evidence.strip():
            errors.append(
                _error(
                    index,
                    note_id,
                    "evidence_event",
                    "invalid_evidence_event",
                    "evidence_event must be a non-empty '<session_id>:<event_id>' string, "
                    f"got {raw_evidence!r}",
                )
            )
        else:
            try:
                transcripts.get_event(raw_evidence)
            except ValueError as exc:
                errors.append(
                    _error(index, note_id, "evidence_event", "invalid_evidence_event", str(exc))
                )
            except KeyError:
                errors.append(
                    _error(
                        index,
                        note_id,
                        "evidence_event",
                        "unknown_evidence_event",
                        f"Transcript event not found: {raw_evidence!r}",
                    )
                )
            else:
                evidence_valid = True

        if (
            note_valid
            and note is not None
            and isinstance(raw_body, str)
            and isinstance(raw_status, str)
            and isinstance(raw_reason, str)
            and isinstance(raw_evidence, str)
            and body_valid
            and status_valid
            and reason_valid
            and evidence_valid
        ):
            validated.append(
                _ValidatedCorrection(
                    note=note,
                    new_body=raw_body,
                    new_status=raw_status,
                    reason=raw_reason,
                    evidence_event=raw_evidence,
                )
            )

    if errors:
        raise AuditValidationError(errors)
    return validated


def audit_notes(store: MemStore, dreamer: Dreamer) -> AuditResult:
    """Audit active notes against cited transcripts and apply validated corrections.

    Every proposed correction is validated before any note is written; if any entry
    is invalid, ``AuditValidationError`` is raised and the store remains untouched.
    """
    complete_json = getattr(dreamer, "complete_json", None)
    if not callable(complete_json):
        raise ValueError("dreamer must provide a callable complete_json(stage, payload)")

    notes = NoteStore(store)
    transcripts = TranscriptStore(store)
    active_notes = {
        note.id: note for note in notes.list() if note.status in ACTIVE_STATUSES
    }

    payload = {
        "instructions": AUDIT_INSTRUCTIONS,
        "notes": [_note_to_payload(note, transcripts) for note in active_notes.values()],
        "session_events": _collect_session_events(transcripts, active_notes.values()),
    }
    response = complete_json("audit", payload)
    if not isinstance(response, Mapping):
        raise AuditValidationError(
            [
                _error(
                    -1,
                    None,
                    None,
                    "invalid_response",
                    f"Audit response must be a JSON object, got {type(response).__name__}",
                )
            ]
        )

    validated = _validate_corrections(
        response,
        notes=notes,
        transcripts=transcripts,
        active_notes=active_notes,
    )

    items: list[dict[str, Any]] = []
    for correction in validated:
        existing = correction.note
        sources = list(existing.source_events)
        if correction.evidence_event not in sources:
            sources.append(correction.evidence_event)
        updated = notes.update(
            existing.id,
            body=correction.new_body,
            status=correction.new_status,
            source_events=sources,
        )
        items.append(
            {
                "note_id": updated.id,
                "old_body": existing.body,
                "new_body": updated.body,
                "old_status": existing.status,
                "new_status": updated.status,
                "reason": correction.reason,
                "evidence_event": correction.evidence_event,
            }
        )

    return AuditResult(checked=len(active_notes), corrected=len(items), items=items)


ScriptedDreamer.register_default_handler("audit", deterministic_audit)
