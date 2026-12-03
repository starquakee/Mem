from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from mem.context import BudgetUsage, ContextManager, extract_links
from mem.dream_audit import ACTIVE_STATUSES
from mem.dream_consolidate import (
    _note_represented,
    _primary_slug,
    _split_related_lines,
    _title_for_slug,
    _validate_pages,
    _validate_proposed_links,
    _ValidatedPage,
)
from mem.llm import Dreamer, DreamerError, ScriptedDreamer
from mem.models import MemoryNote, WikiPage
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import INDEX_SLUG, WikiStore, summarize_body

DEFAULT_MAX_LINES = 200
DEFAULT_MAX_BYTES = 25600
VERIFIED_WEIGHT = 100.0
USE_COUNT_WEIGHT = 10.0
RECENCY_WEIGHT = 5.0
CITATION_WEIGHT = 2.0
WIKI_BASE_SCORE = 20.0
MAX_SUMMARY_CHARS = 160
MAX_LINE_CITATIONS = 3
SECONDS_PER_DAY = 86400.0

CURATE_INSTRUCTIONS = (
    "Curate a bounded MEMORY.md index from scored candidates. Return "
    '{"memory_md": "...", "promoted": ["..."], "demoted": ["note-..."], '
    '"wiki_pages": [{"slug", "title", "body", "source_notes", "source_events"}]}. '
    "Promote high-value verified rules/summaries and one-line '- [[slug]] — <summary>' "
    "pointers within max_context_lines and max_context_bytes (UTF-8). Demote overflow or "
    "verbose details into existing/new wiki pages listed in wiki_pages so nothing is lost. "
    "Every [[slug]] link in memory_md must resolve to an existing or proposed wiki page."
)

__all__ = [
    "CURATE_INSTRUCTIONS",
    "DEFAULT_MAX_BYTES",
    "DEFAULT_MAX_LINES",
    "CurateResult",
    "curate_context",
    "deterministic_curate",
    "score_candidate",
]


@dataclass
class CurateResult:
    """Summary of a Dreaming context curation pass."""

    candidates: int
    promoted: list[str] = field(default_factory=list)
    demoted: list[str] = field(default_factory=list)
    wiki_upserted: list[str] = field(default_factory=list)
    memory_md: str = ""
    usage: BudgetUsage | None = None

    def __post_init__(self) -> None:
        if (
            isinstance(self.candidates, bool)
            or not isinstance(self.candidates, int)
            or self.candidates < 0
        ):
            raise ValueError(f"candidates must be a non-negative int, got {self.candidates!r}")
        for name in ("promoted", "demoted", "wiki_upserted"):
            value = getattr(self, name)
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise ValueError(f"{name} must be a list of strings")
            setattr(self, name, list(value))
        if not isinstance(self.memory_md, str):
            raise ValueError("memory_md must be a str")
        if self.usage is not None and not isinstance(self.usage, BudgetUsage):
            raise ValueError("usage must be a BudgetUsage or None")

    def to_dict(self) -> dict[str, Any]:
        return {
            "candidates": self.candidates,
            "promoted": list(self.promoted),
            "demoted": list(self.demoted),
            "wiki_upserted": list(self.wiki_upserted),
            "memory_md": self.memory_md,
            "usage": self.usage.to_dict() if self.usage is not None else None,
        }


def _parse_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = f"{text[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed


def _recency_score(updated_at: Any, reference: datetime | None) -> float:
    parsed = _parse_timestamp(updated_at)
    if parsed is None or reference is None:
        return 0.0
    age_days = max(0.0, (reference - parsed).total_seconds() / SECONDS_PER_DAY)
    return RECENCY_WEIGHT / (1.0 + age_days)


def _reference_time(timestamps: Iterable[Any]) -> datetime | None:
    parsed = [ts for ts in (_parse_timestamp(item) for item in timestamps) if ts is not None]
    return max(parsed) if parsed else None


def score_candidate(
    candidate: Mapping[str, Any],
    *,
    reference_time: datetime | None = None,
    notes_by_id: Mapping[str, Mapping[str, Any]] | None = None,
) -> float:
    """Score a note or wiki candidate using verification, usage, recency, and citations."""
    notes_by_id = notes_by_id or {}
    kind = candidate.get("kind")
    if kind == "wiki":
        source_notes = [
            notes_by_id[nid]
            for nid in candidate.get("source_notes", [])
            if isinstance(nid, str) and nid in notes_by_id
        ]
        verified = any(note.get("status") == "verified" for note in source_notes)
        use_count = sum(
            note.get("use_count", 0)
            for note in source_notes
            if isinstance(note.get("use_count", 0), int)
        )
        citations = len(candidate.get("source_notes", [])) + len(
            candidate.get("source_events", [])
        )
        base = WIKI_BASE_SCORE
    else:
        verified = candidate.get("status") == "verified"
        raw_use = candidate.get("use_count", 0)
        use_count = raw_use if isinstance(raw_use, int) and not isinstance(raw_use, bool) else 0
        citations = len(candidate.get("source_events", []))
        base = 0.0

    return (
        base
        + (VERIFIED_WEIGHT if verified else 0.0)
        + USE_COUNT_WEIGHT * max(0, use_count)
        + CITATION_WEIGHT * citations
        + _recency_score(candidate.get("updated_at"), reference_time)
    )


def _one_line(text: str, max_chars: int = MAX_SUMMARY_CHARS) -> str:
    collapsed = " ".join(text.split())
    if len(collapsed) <= max_chars:
        return collapsed
    if max_chars <= 1:
        return collapsed[:max_chars]
    cut = collapsed.rfind(" ", 0, max_chars)
    if cut < max_chars // 2:
        cut = max_chars - 1
    return collapsed[:cut].rstrip() + "…"


def _fits(lines: list[str], max_lines: int, max_bytes: int) -> bool:
    if len(lines) > max_lines:
        return False
    total_bytes = sum(len(line.encode("utf-8")) + 1 for line in lines)
    return total_bytes <= max_bytes


def _positive_int(value: Any, fallback: int) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return fallback


def _rule_line(note: Mapping[str, Any]) -> tuple[str, str, bool]:
    note_id = str(note["id"])
    body = str(note.get("body", ""))
    collapsed = " ".join(body.split())
    shortened = len(collapsed) > MAX_SUMMARY_CHARS
    summary = _one_line(collapsed)
    slug = _primary_slug(note)
    if shortened:
        return f"- {summary} ([[{slug}]])", slug, True
    raw_events = note.get("source_events", [])
    events = (
        [event for event in raw_events if isinstance(event, str) and event.strip()]
        if isinstance(raw_events, list)
        else []
    )
    citations = ", ".join([note_id, *events[:MAX_LINE_CITATIONS]])
    return f"- {summary} ({citations})", slug, False


def _wiki_pointer(slug: str, body: str) -> str:
    summary = _one_line(summarize_body(body))
    if summary:
        return f"- [[{slug}]] — {summary}"
    return f"- [[{slug}]]"


def _demote_to_wiki(
    notes: Iterable[Mapping[str, Any]],
    existing_pages: Mapping[str, Mapping[str, Any]],
) -> dict[str, dict[str, Any]]:
    groups: dict[str, list[Mapping[str, Any]]] = {}
    for note in notes:
        groups.setdefault(_primary_slug(note), []).append(note)

    updates: dict[str, dict[str, Any]] = {}
    for slug in sorted(groups):
        prior = existing_pages.get(slug)
        title = (
            prior["title"]
            if prior is not None and isinstance(prior.get("title"), str) and prior["title"].strip()
            else _title_for_slug(slug)
        )
        if prior is not None and isinstance(prior.get("body"), str):
            base_body, prior_related = _split_related_lines(prior["body"])
        else:
            base_body, prior_related = f"# {_title_for_slug(slug)}", []
        merged_notes = [
            item
            for item in (prior.get("source_notes", []) if prior is not None else [])
            if isinstance(item, str) and item.strip()
        ]
        merged_events = [
            item
            for item in (prior.get("source_events", []) if prior is not None else [])
            if isinstance(item, str) and item.strip()
        ]
        known = set(merged_notes)
        additions: list[str] = []
        for note in groups[slug]:
            note_id = str(note["id"])
            raw_events = note.get("source_events", [])
            events = (
                [event for event in raw_events if isinstance(event, str) and event.strip()]
                if isinstance(raw_events, list)
                else []
            )
            for event in events:
                if event not in merged_events:
                    merged_events.append(event)
            if note_id not in known:
                known.add(note_id)
                merged_notes.append(note_id)
                citations = ", ".join([note_id, *events])
                note_body = str(note["body"]).strip()
                additions.append(f"## {note_id}\n{note_body}\n\nSources: {citations}")
        if not additions and prior is not None:
            continue
        parts = [base_body] if base_body else []
        parts.extend(additions)
        parts.extend(prior_related)
        prior_updated = prior.get("updated_at") if prior is not None else None
        if isinstance(prior_updated, str) and prior_updated.strip():
            updated_at = prior_updated
        else:
            note_timestamps = [
                note.get("updated_at")
                for note in groups[slug]
                if isinstance(note.get("updated_at"), str) and note["updated_at"].strip()
            ]
            updated_at = max(note_timestamps) if note_timestamps else None
        update: dict[str, Any] = {
            "slug": slug,
            "title": title.strip(),
            "body": "\n\n".join(parts),
            "source_notes": merged_notes,
            "source_events": merged_events,
        }
        if updated_at is not None:
            update["updated_at"] = updated_at
        updates[slug] = update
    return updates


def deterministic_curate(payload: dict[str, Any]) -> dict[str, Any]:
    """Render a bounded MEMORY.md of top rules and wiki pointers, demoting overflow to wiki."""
    if not isinstance(payload, dict):
        raise ValueError(f"payload must be a dict, got {type(payload).__name__}")
    raw_candidates = payload.get("candidates", [])
    if not isinstance(raw_candidates, list):
        raise ValueError(
            f"payload 'candidates' must be a list, got {type(raw_candidates).__name__}"
        )
    current_memory = payload.get("current_memory_md", "")
    if not isinstance(current_memory, str):
        current_memory = ""

    candidates = [
        item
        for item in raw_candidates
        if isinstance(item, Mapping) and isinstance(item.get("id"), str)
    ]
    if not candidates:
        return {"memory_md": current_memory, "promoted": [], "demoted": []}

    raw_budget = payload.get("budget", {})
    budget = raw_budget if isinstance(raw_budget, Mapping) else {}
    max_lines = _positive_int(budget.get("max_context_lines"), DEFAULT_MAX_LINES)
    max_bytes = _positive_int(budget.get("max_context_bytes"), DEFAULT_MAX_BYTES)

    ranked_notes = sorted(
        (item for item in candidates if item.get("kind") == "note"),
        key=lambda item: (-float(item.get("score", 0.0)), str(item["id"])),
    )
    ranked_wiki = sorted(
        (item for item in candidates if item.get("kind") == "wiki"),
        key=lambda item: (-float(item.get("score", 0.0)), str(item["id"])),
    )
    verified_notes = [item for item in ranked_notes if item.get("status") == "verified"]
    unverified_notes = [item for item in ranked_notes if item.get("status") != "verified"]

    existing_pages: dict[str, Mapping[str, Any]] = {}
    raw_pages = payload.get("wiki_pages", [])
    if isinstance(raw_pages, list):
        for page in raw_pages:
            if isinstance(page, Mapping) and isinstance(page.get("slug"), str):
                existing_pages[page["slug"]] = page

    promoted: list[str] = []
    demoted: list[str] = [str(note["id"]) for note in unverified_notes]
    to_demote: list[Mapping[str, Any]] = list(unverified_notes)

    lines: list[str] = []
    header = ["# Memory Index"]
    if _fits(header, max_lines, max_bytes):
        lines = header

    if verified_notes and lines:
        rule_block = [*lines, "", "## Rules"]
        accepted_rules: list[str] = []
        for note in verified_notes:
            line, _, shortened = _rule_line(note)
            if shortened:
                to_demote.append(note)
            candidate_block = [*rule_block, *accepted_rules, line]
            if _fits(candidate_block, max_lines, max_bytes):
                accepted_rules.append(line)
                promoted.append(str(note["id"]))
            else:
                if not shortened:
                    to_demote.append(note)
                demoted.append(str(note["id"]))
        if accepted_rules:
            lines = [*rule_block, *accepted_rules]

    wiki_updates = _demote_to_wiki(to_demote, existing_pages)
    pages: dict[str, Mapping[str, Any]] = {**existing_pages, **wiki_updates}
    wiki_scores = {
        str(item["id"]): float(item.get("score", 0.0))
        for item in ranked_wiki
        if str(item["id"]).startswith("wiki:")
    }
    notes_by_id: dict[str, Mapping[str, Any]] = {}
    raw_all_notes = payload.get("all_notes", [])
    if isinstance(raw_all_notes, list):
        for item in raw_all_notes:
            if isinstance(item, Mapping) and isinstance(item.get("id"), str):
                notes_by_id[str(item["id"])] = item
    for item in ranked_notes:
        notes_by_id[str(item["id"])] = item
    reference = _reference_time(item.get("updated_at") for item in candidates)

    def _page_score(slug: str, page: Mapping[str, Any]) -> float:
        wiki_id = f"wiki:{slug}"
        if wiki_id in wiki_scores and slug not in wiki_updates:
            return wiki_scores[wiki_id]
        merged = {**page, "kind": "wiki", "updated_at": page.get("updated_at")}
        return score_candidate(merged, reference_time=reference, notes_by_id=notes_by_id)

    ordered_pages = sorted(
        pages.items(), key=lambda kv: (-_page_score(kv[0], kv[1]), kv[0])
    )
    if ordered_pages and _fits([*lines, "", "## Wiki"], max_lines, max_bytes):
        wiki_block = [*lines, "", "## Wiki"]
        accepted_pointers: list[str] = []
        for slug, page in ordered_pages:
            body = page.get("body", "")
            if not isinstance(body, str):
                continue
            pointer = _wiki_pointer(slug, body)
            if _fits([*wiki_block, *accepted_pointers, pointer], max_lines, max_bytes):
                accepted_pointers.append(pointer)
                promoted.append(f"wiki:{slug}")
        if accepted_pointers:
            lines = [*wiki_block, *accepted_pointers]

    memory_md = "\n".join(lines) + "\n" if lines else ""
    return {
        "memory_md": memory_md,
        "promoted": promoted,
        "demoted": demoted,
        "wiki_pages": list(wiki_updates.values()),
    }


def _note_to_candidate(note: MemoryNote) -> dict[str, Any]:
    return {
        "id": note.id,
        "kind": "note",
        "status": note.status,
        "body": note.body,
        "tags": list(note.tags),
        "use_count": note.use_count,
        "citation_count": len(note.source_events),
        "source_notes": [],
        "source_events": list(note.source_events),
        "created_at": note.created_at,
        "updated_at": note.updated_at,
    }


def _page_to_candidate(page: WikiPage) -> dict[str, Any]:
    return {
        "id": f"wiki:{page.slug}",
        "kind": "wiki",
        "slug": page.slug,
        "title": page.title,
        "summary": summarize_body(page.body),
        "body": page.body,
        "status": "verified",
        "use_count": 0,
        "citation_count": len(page.source_notes) + len(page.source_events),
        "source_notes": list(page.source_notes),
        "source_events": list(page.source_events),
        "updated_at": page.updated_at,
    }


def _page_to_payload(page: WikiPage) -> dict[str, Any]:
    return {
        "slug": page.slug,
        "title": page.title,
        "body": page.body,
        "source_notes": list(page.source_notes),
        "source_events": list(page.source_events),
        "updated_at": page.updated_at,
    }


def _string_id_list(raw: Any, field_name: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise DreamerError(f"Curate response {field_name!r} must be a list")
    result: list[str] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            result.append(item.strip())
        elif isinstance(item, Mapping) and isinstance(item.get("id"), str) and item["id"].strip():
            result.append(item["id"].strip())
        else:
            raise DreamerError(
                f"Curate response {field_name!r} entries must be non-empty ID strings, got {item!r}"
            )
    return list(dict.fromkeys(result))


def curate_context(store: MemStore, dreamer: Dreamer) -> CurateResult:
    """Score memory candidates, curate MEMORY.md via the Dreamer, and validate before writing.

    Over-budget ``memory_md`` raises ``BudgetExceededError`` and dangling ``[[links]]`` or
    invalid demotions raise ``DreamerError``; in both cases ``MEMORY.md`` is left untouched.
    """
    complete_json = getattr(dreamer, "complete_json", None)
    if not callable(complete_json):
        raise ValueError("dreamer must provide a callable complete_json(stage, payload)")

    notes = NoteStore(store)
    wiki = WikiStore(store)
    context = ContextManager(store)
    transcripts = TranscriptStore(store)
    config = store.read_config()

    all_notes = {note.id: note for note in notes.list()}
    active_notes = {
        note_id: note for note_id, note in all_notes.items() if note.status in ACTIVE_STATUSES
    }
    existing_pages = {page.slug: page for page in wiki.list()}

    raw_candidates = [
        *[_note_to_candidate(note) for note in active_notes.values()],
        *[_page_to_candidate(page) for page in existing_pages.values()],
    ]
    notes_payload = {
        note_id: _note_to_candidate(note) for note_id, note in all_notes.items()
    }
    reference = _reference_time(item.get("updated_at") for item in raw_candidates)
    for item in raw_candidates:
        item["score"] = score_candidate(
            item, reference_time=reference, notes_by_id=notes_payload
        )
    raw_candidates.sort(key=lambda item: (-item["score"], item["id"]))

    current_memory = context.load(strict=False)
    payload = {
        "instructions": CURATE_INSTRUCTIONS,
        "current_memory_md": current_memory,
        "budget": {
            "max_context_lines": config.max_context_lines,
            "max_context_bytes": config.max_context_bytes,
        },
        "candidates": raw_candidates,
        "all_notes": list(notes_payload.values()),
        "wiki_pages": [_page_to_payload(page) for page in existing_pages.values()],
    }
    response = complete_json("curate", payload)
    if not isinstance(response, Mapping):
        raise DreamerError(
            f"Curate response must be a JSON object, got {type(response).__name__}"
        )

    memory_md = response.get("memory_md")
    if not isinstance(memory_md, str):
        raise DreamerError(
            f"Curate response 'memory_md' must be a string, got {type(memory_md).__name__}"
        )

    context.validate(memory_md)

    validation_errors: list[dict[str, Any]] = []
    validated_pages = _validate_pages(
        response.get("wiki_pages", []),
        notes=notes,
        transcripts=transcripts,
        existing_pages=existing_pages,
        errors=validation_errors,
    )
    if validation_errors:
        raise DreamerError(
            "Curate proposed invalid wiki pages: "
            + "; ".join(error["message"] for error in validation_errors)
        )

    post_pages: dict[str, WikiPage | _ValidatedPage] = {
        **existing_pages,
        **{page.slug: page for page in validated_pages},
    }
    valid_slugs = set(post_pages) | {INDEX_SLUG}
    _validate_proposed_links(
        validated_pages,
        valid_targets=valid_slugs,
        repairs={},
        errors=validation_errors,
    )
    if validation_errors:
        raise DreamerError(
            "Curate proposed invalid wiki pages: "
            + "; ".join(error["message"] for error in validation_errors)
        )
    dangling = sorted(
        {target for target in extract_links(memory_md) if target not in valid_slugs}
    )
    if dangling:
        raise DreamerError(
            f"Curated MEMORY.md contains dangling wiki links: {', '.join(dangling)}"
        )

    promoted = _string_id_list(response.get("promoted", []), "promoted")
    demoted = _string_id_list(response.get("demoted", []), "demoted")

    demoted_notes: list[MemoryNote] = []
    for note_id in demoted:
        note = all_notes.get(note_id)
        if note is None:
            raise DreamerError(f"Demoted note not found: {note_id!r}")
        citing = [page for page in post_pages.values() if note_id in page.source_notes]
        if not citing or not any(_note_represented(note, page) for page in citing):
            raise DreamerError(
                f"Demoted note {note_id!r} is not represented in a cited wiki page"
            )
        if note.status in ACTIVE_STATUSES:
            demoted_notes.append(note)

    for page in validated_pages:
        wiki.upsert(
            page.slug,
            page.title,
            page.body,
            source_notes=page.source_notes,
            source_events=page.source_events,
        )

    remaining_broken = context.broken_links(memory_md)
    if remaining_broken:
        raise DreamerError(
            f"Curated MEMORY.md contains broken wiki links: {', '.join(remaining_broken)}"
        )

    context.write(memory_md)

    for note in demoted_notes:
        notes.update(note.id, status="stale")

    return CurateResult(
        candidates=len(raw_candidates),
        promoted=promoted,
        demoted=demoted,
        wiki_upserted=[page.slug for page in validated_pages],
        memory_md=memory_md,
        usage=context.measure(memory_md),
    )


ScriptedDreamer.register_default_handler("curate", deterministic_curate)
