from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from mem.context import ContextManager
from mem.models import MemoryNote, TranscriptEvent
from mem.notes import NoteStore
from mem.prompts import get_prompt_profile
from mem.store import MemStore
from mem.transcripts import TranscriptStore

__all__ = ["SessionCapture"]


class SessionCapture:
    """Online capture helpers for session-start bundles, transcripts, notes, and feedback."""

    def __init__(self, store: MemStore) -> None:
        self.store = store

    def session_start(self, profile: str | None = None) -> dict[str, Any]:
        """Return the session-start bundle with bounded MEMORY.md, prompt, budget, and warnings.

        When ``profile`` is None, uses the store's configured ``prompt_profile``.
        If ``MEMORY.md`` exceeds its line or byte budget, ``memory_md`` is returned
        as ``""`` (never truncated) and a warning describing the violation is added.
        """
        if profile is None:
            profile = self.store.read_config().prompt_profile
        prompt = get_prompt_profile(profile)

        context = ContextManager(self.store)
        raw_memory = context.load(strict=False)
        budget = context.measure(raw_memory)
        warnings: list[str] = []
        if budget.within_budget:
            memory_md = raw_memory
        else:
            memory_md = ""
            reasons: list[str] = []
            config = self.store.read_config()
            if not budget.within_lines:
                reasons.append(
                    f"lines {budget.lines} > max_context_lines {config.max_context_lines}"
                )
            if not budget.within_bytes:
                reasons.append(
                    f"bytes {budget.bytes} > max_context_bytes {config.max_context_bytes}"
                )
            warnings.append(
                "MEMORY.md exceeds context budget ("
                + "; ".join(reasons)
                + "); omitted from session start without truncation. "
                + "Run 'mem dream' to consolidate."
            )

        return {
            "memory_md": memory_md,
            "prompt": prompt,
            "budget": budget,
            "warnings": warnings,
        }

    def record_event(
        self,
        session_id: str,
        role: str,
        kind: str,
        content: str,
        metadata: Mapping[str, Any] | None = None,
    ) -> TranscriptEvent:
        """Append a tamper-evident event to the session transcript."""
        return TranscriptStore(self.store).append(
            session_id, role, kind, content, metadata=metadata
        )

    def record_note(
        self,
        body: str,
        session_id: str,
        source_events: Iterable[str] = (),
        tags: Iterable[str] = (),
        verified: bool = False,
    ) -> MemoryNote:
        """Create a memory note with status ``verified`` or ``unverified`` (default)."""
        if not isinstance(verified, bool):
            raise ValueError(f"verified must be a bool, got {type(verified).__name__}")
        status = "verified" if verified else "unverified"
        return NoteStore(self.store).create(
            body,
            session_id,
            source_events=source_events,
            tags=tags,
            status=status,
        )

    def record_feedback(
        self,
        session_id: str,
        content: str,
        correct: bool,
        note_ids: Iterable[str] = (),
    ) -> TranscriptEvent:
        """Log a ``feedback`` event and update cited notes to ``verified`` or ``stale``.

        Every cited note is resolved before any write so missing or invalid note IDs
        leave both transcripts and notes untouched. The feedback event reference is
        appended to each updated note's ``source_events`` for provenance.
        """
        if not isinstance(correct, bool):
            raise ValueError(f"correct must be a bool, got {type(correct).__name__}")
        if isinstance(note_ids, (str, bytes, Mapping)) or not isinstance(note_ids, Iterable):
            raise ValueError(
                f"note_ids must be an iterable of note IDs, got {type(note_ids).__name__}"
            )
        raw_note_ids = list(note_ids)
        for note_id in raw_note_ids:
            if not isinstance(note_id, str) or not note_id.strip():
                raise ValueError(f"note_ids items must be non-empty strings, got {note_id!r}")
        unique_note_ids = list(dict.fromkeys(raw_note_ids))

        notes = NoteStore(self.store)
        cited_notes = [notes.get(note_id) for note_id in unique_note_ids]

        event = TranscriptStore(self.store).append(
            session_id,
            role="user",
            kind="feedback",
            content=content,
            metadata={"correct": correct, "note_ids": unique_note_ids},
        )
        event_ref = f"{event.session_id}:{event.id}"
        new_status = "verified" if correct else "stale"
        for note in cited_notes:
            sources = list(note.source_events)
            if event_ref not in sources:
                sources.append(event_ref)
            notes.update(note.id, status=new_status, source_events=sources)
        return event
