from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from mem.context import ContextManager, extract_links
from mem.dream_audit import ACTIVE_STATUSES
from mem.llm import Dreamer, ScriptedDreamer
from mem.models import MemoryNote, WikiPage, is_valid_slug, validate_slug
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import INDEX_SLUG, WikiStore

GENERAL_SLUG = "general"

CONSOLIDATE_INSTRUCTIONS = (
    "Consolidate active notes into linked wiki topic pages. Return "
    '{"pages": [{"slug", "title", "body", "source_notes", "source_events"}], '
    '"archive_notes": ["note-..."], "link_repairs": [{"from": "old-slug", "to": "new-slug"}]}. '
    "Use lowercase hyphenated slugs (^[a-z0-9][a-z0-9-]*$, never 'index'), connect related "
    "pages with [[slug]] or [[slug|Label]], and preserve note IDs and <session_id>:<event_id> "
    "citations in page bodies and source_notes/source_events. Only list a note in archive_notes "
    "after a cited wiki page represents its content. Return empty lists when nothing changes."
)

__all__ = [
    "ACTIVE_STATUSES",
    "CONSOLIDATE_INSTRUCTIONS",
    "GENERAL_SLUG",
    "ConsolidateResult",
    "ConsolidateValidationError",
    "consolidate_wiki",
    "deterministic_consolidate",
    "tag_to_slug",
]

_NON_SLUG_RE = re.compile(r"[^a-z0-9]+")
_RELATED_LINE_RE = re.compile(r"^Related:\s*(?:\[\[[a-z0-9-]+(?:\|[^\[\]]*)?\]\][,\s]*)+$")
_TERM_RE = re.compile(r"[a-z0-9]+|[\u4e00-\u9fff]")
_STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "are",
        "was",
        "were",
        "is",
        "a",
        "an",
        "to",
        "of",
        "in",
        "on",
        "at",
        "by",
        "or",
        "as",
        "it",
        "be",
    }
)


@dataclass
class ConsolidateResult:
    """Summary of a Dreaming wiki consolidation pass over active notes."""

    checked: int
    pages_upserted: int
    notes_archived: int
    links_repaired: int
    slugs: list[str] = field(default_factory=list)
    archived: list[str] = field(default_factory=list)
    items: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        for name in ("checked", "pages_upserted", "notes_archived", "links_repaired"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError(f"{name} must be a non-negative int, got {value!r}")
        if self.notes_archived > self.checked:
            raise ValueError(
                f"notes_archived ({self.notes_archived}) cannot exceed checked ({self.checked})"
            )
        if not isinstance(self.slugs, list) or any(
            not isinstance(slug, str) for slug in self.slugs
        ):
            raise ValueError("slugs must be a list of strings")
        if not isinstance(self.archived, list) or any(
            not isinstance(note_id, str) for note_id in self.archived
        ):
            raise ValueError("archived must be a list of strings")
        if len(self.slugs) != self.pages_upserted:
            raise ValueError("slugs length must equal pages_upserted")
        if len(self.archived) != self.notes_archived:
            raise ValueError("archived length must equal notes_archived")
        self.slugs = list(self.slugs)
        self.archived = list(self.archived)
        if not isinstance(self.items, list) or any(
            not isinstance(item, dict) for item in self.items
        ):
            raise ValueError("items must be a list of dicts")
        self.items = [dict(item) for item in self.items]

    def to_dict(self) -> dict[str, Any]:
        return {
            "checked": self.checked,
            "pages_upserted": self.pages_upserted,
            "notes_archived": self.notes_archived,
            "links_repaired": self.links_repaired,
            "slugs": list(self.slugs),
            "archived": list(self.archived),
            "items": [dict(item) for item in self.items],
        }


class ConsolidateValidationError(ValueError):
    """Raised when proposed consolidation pages, archival, or link repairs fail validation."""

    def __init__(self, errors: Iterable[Mapping[str, Any]]) -> None:
        if isinstance(errors, (str, bytes, Mapping)) or not isinstance(errors, Iterable):
            raise ValueError("errors must be an iterable of error mappings")
        collected = list(errors)
        if not collected or any(not isinstance(error, Mapping) for error in collected):
            raise ValueError("ConsolidateValidationError requires at least one error mapping")
        self.errors: list[dict[str, Any]] = [dict(error) for error in collected]
        summary = "; ".join(
            f"[{error.get('index')}] {error.get('code')}: {error.get('message')}"
            for error in self.errors
        )
        super().__init__(
            f"Consolidate validation failed ({len(self.errors)} error(s)): {summary}"
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "error": "consolidate_validation_failed",
            "count": len(self.errors),
            "errors": [dict(error) for error in self.errors],
        }


@dataclass(frozen=True)
class _ValidatedPage:
    slug: str
    title: str
    body: str
    source_notes: list[str]
    source_events: list[str]


def _error(
    index: int,
    field_name: str | None,
    code: str,
    message: str,
    **extra: Any,
) -> dict[str, Any]:
    return {
        "index": index,
        "field": field_name,
        "code": code,
        "message": message,
        **extra,
    }


def tag_to_slug(tag: Any) -> str:
    """Convert a note tag into a valid wiki topic slug, falling back to 'general'."""
    if not isinstance(tag, str):
        return GENERAL_SLUG
    slug = _NON_SLUG_RE.sub("-", tag.strip().lower()).strip("-")
    if not slug or not is_valid_slug(slug):
        return GENERAL_SLUG
    if slug == INDEX_SLUG:
        return f"{INDEX_SLUG}-topic"
    return slug


def _title_for_slug(slug: str) -> str:
    words = [part.capitalize() for part in slug.split("-") if part]
    return " ".join(words) if words else "General"


def _primary_slug(note: Mapping[str, Any]) -> str:
    tags = note.get("tags")
    if isinstance(tags, list) and tags:
        return tag_to_slug(tags[0])
    return GENERAL_SLUG


def _dedupe(items: Iterable[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            result.append(item)
    return result


def _split_related_lines(body: str) -> tuple[str, list[str]]:
    lines = body.split("\n")
    while lines and not lines[-1].strip():
        lines.pop()
    related: list[str] = []
    while lines and _RELATED_LINE_RE.match(lines[-1].strip()):
        related.insert(0, lines[-1].strip())
        lines.pop()
        while lines and not lines[-1].strip():
            lines.pop()
    return "\n".join(lines), related


def _strip_related_lines(body: str) -> str:
    return _split_related_lines(body)[0]


def _co_citation_map(
    notes: Iterable[Mapping[str, Any]],
    pages: Iterable[Mapping[str, Any]],
) -> dict[str, set[str]]:
    by_event: dict[str, set[str]] = {}
    for note in notes:
        slug = _primary_slug(note)
        sources = note.get("source_events", [])
        if isinstance(sources, list):
            for ref in sources:
                if isinstance(ref, str) and ref:
                    by_event.setdefault(ref, set()).add(slug)
    for page in pages:
        slug = page.get("slug")
        sources = page.get("source_events", [])
        if not isinstance(slug, str) or not is_valid_slug(slug) or not isinstance(sources, list):
            continue
        for ref in sources:
            if isinstance(ref, str) and ref:
                by_event.setdefault(ref, set()).add(slug)
    return by_event


def deterministic_consolidate(payload: dict[str, Any]) -> dict[str, Any]:
    """Group active notes by primary tag into linked wiki pages with provenance citations.

    Merges new notes into existing same-slug pages without duplicating already-cited notes,
    links co-tagged and co-cited pages, and proposes archiving every consolidated note.
    """
    if not isinstance(payload, dict):
        raise ValueError(f"payload must be a dict, got {type(payload).__name__}")
    raw_notes = payload.get("notes", [])
    if not isinstance(raw_notes, list):
        raise ValueError(f"payload 'notes' must be a list, got {type(raw_notes).__name__}")
    raw_pages = payload.get("wiki_pages", [])
    if not isinstance(raw_pages, list):
        raise ValueError(
            f"payload 'wiki_pages' must be a list, got {type(raw_pages).__name__}"
        )

    notes = [
        note
        for note in raw_notes
        if isinstance(note, Mapping)
        and isinstance(note.get("id"), str)
        and isinstance(note.get("body"), str)
    ]
    if not notes:
        return {"pages": [], "archive_notes": [], "link_repairs": []}

    existing: dict[str, Mapping[str, Any]] = {}
    for page in raw_pages:
        if isinstance(page, Mapping) and isinstance(page.get("slug"), str):
            slug = page["slug"]
            if is_valid_slug(slug) and slug != INDEX_SLUG:
                existing[slug] = page

    groups: dict[str, list[Mapping[str, Any]]] = {}
    for note in notes:
        groups.setdefault(_primary_slug(note), []).append(note)

    known_slugs = set(existing) | set(groups)
    event_slugs = _co_citation_map(notes, raw_pages)

    pages_out: list[dict[str, Any]] = []
    archive_out: list[str] = []

    for slug in sorted(groups):
        group_notes = groups[slug]
        prior = existing.get(slug)
        title = (
            prior["title"]
            if prior is not None and isinstance(prior.get("title"), str) and prior["title"].strip()
            else _title_for_slug(slug)
        )
        base_body = (
            _strip_related_lines(prior["body"])
            if prior is not None and isinstance(prior.get("body"), str)
            else f"# {_title_for_slug(slug)}"
        )
        merged_notes = _dedupe(
            item
            for item in (prior.get("source_notes", []) if prior is not None else [])
            if isinstance(item, str) and item.strip()
        )
        merged_events = _dedupe(
            item
            for item in (prior.get("source_events", []) if prior is not None else [])
            if isinstance(item, str) and item.strip()
        )
        known_notes = set(merged_notes)

        related: set[str] = set()
        if prior is not None and isinstance(prior.get("body"), str):
            _, prior_related = _split_related_lines(prior["body"])
            for line in prior_related:
                for target in extract_links(line):
                    if target != slug and target in known_slugs:
                        related.add(target)
        additions: list[str] = []
        for note in group_notes:
            note_id = note["id"]
            note_body = note["body"].strip()
            raw_sources = note.get("source_events", [])
            sources = (
                [ref for ref in raw_sources if isinstance(ref, str) and ref.strip()]
                if isinstance(raw_sources, list)
                else []
            )
            merged_events = _dedupe([*merged_events, *sources])

            tags = note.get("tags", [])
            if isinstance(tags, list):
                for tag in tags:
                    other = tag_to_slug(tag)
                    if other != slug and other in known_slugs:
                        related.add(other)
            for ref in sources:
                for other in event_slugs.get(ref, ()):
                    if other != slug and other in known_slugs:
                        related.add(other)

            if note_id not in known_notes:
                known_notes.add(note_id)
                merged_notes.append(note_id)
                citations = ", ".join([note_id, *sources])
                additions.append(f"## {note_id}\n{note_body}\n\nSources: {citations}")
            archive_out.append(note_id)

        parts = [base_body] if base_body else []
        parts.extend(additions)
        if related:
            links = ", ".join(f"[[{other}]]" for other in sorted(related))
            parts.append(f"Related: {links}")
        body = "\n\n".join(parts)

        prior_body = prior.get("body", "").strip() if prior is not None else None
        prior_notes = prior.get("source_notes", []) if prior is not None else None
        prior_events = prior.get("source_events", []) if prior is not None else None
        if (
            slug not in existing
            or body != prior_body
            or merged_notes != prior_notes
            or merged_events != prior_events
        ):
            pages_out.append(
                {
                    "slug": slug,
                    "title": title.strip(),
                    "body": body,
                    "source_notes": merged_notes,
                    "source_events": merged_events,
                }
            )

    return {"pages": pages_out, "archive_notes": archive_out, "link_repairs": []}


def _resolve_event(transcripts: TranscriptStore, ref: str) -> dict[str, Any]:
    try:
        event = transcripts.get_event(ref)
    except (ValueError, KeyError) as exc:
        return {"ref": ref, "resolved": False, "error": str(exc)}
    return {
        "ref": ref,
        "resolved": True,
        "timestamp": event.timestamp,
        "role": event.role,
        "kind": event.kind,
        "content": event.content,
    }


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
            _resolve_event(transcripts, ref) for ref in note.source_events
        ],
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


def _validate_str_list(
    raw: Any,
    *,
    index: int,
    field_name: str,
    errors: list[dict[str, Any]],
    slug: str | None,
) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or any(
        not isinstance(item, str) or not item.strip() for item in raw
    ):
        errors.append(
            _error(
                index,
                field_name,
                "invalid_schema",
                f"{field_name} must be a list of non-empty strings",
                slug=slug,
            )
        )
        return []
    return _dedupe(raw)


def _validate_pages(
    raw_pages: Any,
    *,
    notes: NoteStore,
    transcripts: TranscriptStore,
    existing_pages: Mapping[str, WikiPage],
    errors: list[dict[str, Any]],
) -> list[_ValidatedPage]:
    if not isinstance(raw_pages, list):
        errors.append(
            _error(
                -1,
                "pages",
                "invalid_schema",
                f"'pages' must be a list, got {type(raw_pages).__name__}",
            )
        )
        return []

    validated: list[_ValidatedPage] = []
    seen_slugs: set[str] = set()

    for index, entry in enumerate(raw_pages):
        if not isinstance(entry, Mapping):
            errors.append(
                _error(
                    index,
                    None,
                    "invalid_entry",
                    f"Page entry must be an object, got {type(entry).__name__}",
                )
            )
            continue

        raw_slug = entry.get("slug")
        slug = raw_slug if isinstance(raw_slug, str) else None
        slug_valid = False
        if slug is None or not is_valid_slug(slug) or slug == INDEX_SLUG:
            errors.append(
                _error(
                    index,
                    "slug",
                    "invalid_slug",
                    f"Invalid or reserved wiki slug {raw_slug!r}",
                    slug=slug,
                )
            )
        elif slug in seen_slugs:
            errors.append(
                _error(
                    index,
                    "slug",
                    "duplicate_slug",
                    f"Multiple page entries target slug {slug!r}",
                    slug=slug,
                )
            )
        else:
            seen_slugs.add(slug)
            slug_valid = True

        raw_title = entry.get("title")
        title_valid = (
            isinstance(raw_title, str)
            and bool(raw_title.strip())
            and "\n" not in raw_title
            and "\r" not in raw_title
        )
        if not title_valid:
            errors.append(
                _error(
                    index,
                    "title",
                    "invalid_title",
                    "title must be a non-empty single-line string",
                    slug=slug,
                )
            )

        raw_body = entry.get("body")
        body_valid = isinstance(raw_body, str) and bool(raw_body.strip())
        if not body_valid:
            errors.append(
                _error(
                    index,
                    "body",
                    "invalid_body",
                    "body must be a non-empty string",
                    slug=slug,
                )
            )

        source_notes = _validate_str_list(
            entry.get("source_notes", []),
            index=index,
            field_name="source_notes",
            errors=errors,
            slug=slug,
        )
        source_events = _validate_str_list(
            entry.get("source_events", []),
            index=index,
            field_name="source_events",
            errors=errors,
            slug=slug,
        )

        inherited_notes: set[str] = set()
        inherited_events: set[str] = set()
        prior_page = existing_pages.get(slug) if slug is not None else None
        if prior_page is not None:
            inherited_notes.update(prior_page.source_notes)
            inherited_events.update(prior_page.source_events)

        notes_valid = True
        for note_id in source_notes:
            if note_id in inherited_notes:
                continue
            try:
                cited = notes.get(note_id)
            except (KeyError, ValueError) as exc:
                notes_valid = False
                errors.append(
                    _error(
                        index,
                        "source_notes",
                        "unknown_note",
                        f"Cited note not found: {note_id!r} ({exc})",
                        slug=slug,
                    )
                )
            else:
                inherited_events.update(cited.source_events)

        events_valid = True
        for ref in source_events:
            if ref in inherited_events:
                continue
            try:
                transcripts.get_event(ref)
            except (ValueError, KeyError) as exc:
                events_valid = False
                errors.append(
                    _error(
                        index,
                        "source_events",
                        "unknown_event",
                        f"Cited transcript event not found: {ref!r} ({exc})",
                        slug=slug,
                    )
                )

        if (
            slug_valid
            and title_valid
            and body_valid
            and notes_valid
            and events_valid
            and isinstance(raw_slug, str)
            and isinstance(raw_title, str)
            and isinstance(raw_body, str)
        ):
            validated.append(
                _ValidatedPage(
                    slug=raw_slug,
                    title=raw_title.strip(),
                    body=raw_body.strip("\n"),
                    source_notes=source_notes,
                    source_events=source_events,
                )
            )

    return validated


def _content_terms(text: str) -> set[str]:
    terms: set[str] = set()
    for token in _TERM_RE.findall(text.lower()):
        if token in _STOPWORDS:
            continue
        if len(token) == 1 and token.isascii():
            continue
        terms.add(token)
    return terms


def _note_represented(note: MemoryNote, page: WikiPage | _ValidatedPage) -> bool:
    body = note.body.strip()
    if body and body in page.body:
        return True
    terms = _content_terms(body)
    if not terms:
        return False
    page_lower = page.body.lower()
    present = sum(1 for term in terms if term in page_lower)
    return present / len(terms) >= 0.6


def _validate_archive_notes(
    raw_archive: Any,
    *,
    post_pages: Mapping[str, WikiPage | _ValidatedPage],
    active_notes: Mapping[str, MemoryNote],
    errors: list[dict[str, Any]],
) -> list[str]:
    if not isinstance(raw_archive, list):
        errors.append(
            _error(
                -1,
                "archive_notes",
                "invalid_schema",
                f"'archive_notes' must be a list, got {type(raw_archive).__name__}",
            )
        )
        return []

    validated: list[str] = []
    seen: set[str] = set()
    for index, raw_id in enumerate(raw_archive):
        if not isinstance(raw_id, str) or not raw_id.strip():
            errors.append(
                _error(
                    index,
                    "archive_notes",
                    "invalid_note_id",
                    f"archive_notes entries must be non-empty strings, got {raw_id!r}",
                )
            )
            continue
        if raw_id in seen:
            errors.append(
                _error(
                    index,
                    "archive_notes",
                    "duplicate_note",
                    f"Note {raw_id!r} listed multiple times in archive_notes",
                    note_id=raw_id,
                )
            )
            continue
        seen.add(raw_id)

        note = active_notes.get(raw_id)
        if note is None:
            errors.append(
                _error(
                    index,
                    "archive_notes",
                    "inactive_or_unknown_note",
                    f"Note {raw_id!r} is not an existing active note",
                    note_id=raw_id,
                )
            )
            continue

        citing_pages = [page for page in post_pages.values() if raw_id in page.source_notes]
        if not citing_pages:
            errors.append(
                _error(
                    index,
                    "archive_notes",
                    "unrepresented_note",
                    f"Note {raw_id!r} is not cited in source_notes of any wiki page",
                    note_id=raw_id,
                )
            )
            continue
        if not any(_note_represented(note, page) for page in citing_pages):
            errors.append(
                _error(
                    index,
                    "archive_notes",
                    "unrepresented_content",
                    f"Content of note {raw_id!r} is not represented in its citing wiki page",
                    note_id=raw_id,
                )
            )
            continue
        validated.append(raw_id)

    return validated


def _validate_link_repairs(
    raw_repairs: Any,
    *,
    valid_targets: set[str],
    errors: list[dict[str, Any]],
) -> dict[str, str]:
    if raw_repairs is None:
        return {}
    entries: list[tuple[Any, Any]] = []
    if isinstance(raw_repairs, Mapping):
        entries = list(raw_repairs.items())
    elif isinstance(raw_repairs, list):
        for item in raw_repairs:
            if not isinstance(item, Mapping):
                errors.append(
                    _error(
                        -1,
                        "link_repairs",
                        "invalid_entry",
                        f"Link repair entry must be an object, got {type(item).__name__}",
                    )
                )
                continue
            old = item.get("from", item.get("old"))
            new = item.get("to", item.get("new"))
            entries.append((old, new))
    else:
        errors.append(
            _error(
                -1,
                "link_repairs",
                "invalid_schema",
                "'link_repairs' must be an object mapping or a list of {from, to} objects",
            )
        )
        return {}

    validated: dict[str, str] = {}
    for index, (old, new) in enumerate(entries):
        old_valid = (
            isinstance(old, str)
            and bool(old.strip())
            and not any(ch in old for ch in "[]|\r\n")
        )
        if not old_valid:
            errors.append(
                _error(
                    index,
                    "link_repairs",
                    "invalid_repair_source",
                    f"Invalid link repair source {old!r}",
                )
            )
            continue
        clean_old = old.strip()
        try:
            clean_new = validate_slug(new)
            if clean_new == INDEX_SLUG:
                raise ValueError(f"Reserved wiki slug {INDEX_SLUG!r} cannot be a repair target")
        except ValueError as exc:
            errors.append(
                _error(
                    index,
                    "link_repairs",
                    "invalid_repair_target",
                    str(exc),
                )
            )
            continue
        if clean_new not in valid_targets:
            errors.append(
                _error(
                    index,
                    "link_repairs",
                    "unknown_repair_target",
                    f"Link repair target {clean_new!r} does not exist in the wiki",
                )
            )
            continue
        validated[clean_old] = clean_new
    return validated


def _validate_proposed_links(
    pages: Iterable[_ValidatedPage],
    *,
    valid_targets: set[str],
    repairs: Mapping[str, str],
    errors: list[dict[str, Any]],
) -> None:
    for index, page in enumerate(pages):
        for target in extract_links(page.body):
            if target in valid_targets:
                continue
            repaired = repairs.get(target)
            if repaired is not None and repaired in valid_targets:
                continue
            errors.append(
                _error(
                    index,
                    "body",
                    "dangling_link",
                    f"Page {page.slug!r} links to missing wiki target [[{target}]]",
                    slug=page.slug,
                    target=target,
                )
            )


def _prevalidate_memory_repairs(
    store: MemStore,
    *,
    existing_pages: Mapping[str, WikiPage],
    validated_pages: Iterable[_ValidatedPage],
    repairs: Mapping[str, str],
) -> None:
    """Validate the MEMORY.md rewrite repair_links will perform before any wiki write."""
    if not repairs:
        return
    post_slugs = set(existing_pages) | {page.slug for page in validated_pages}
    active = {
        old: new for old, new in repairs.items() if old != INDEX_SLUG and old not in post_slugs
    }
    if not active:
        return
    memory_path = store.memory_path
    if not memory_path.is_file():
        return
    if memory_path.is_symlink():
        raise ValueError(f"Refusing to access symlinked MEMORY.md {memory_path}")
    try:
        with memory_path.open("r", encoding="utf-8", newline="") as handle:
            raw_memory = handle.read()
    except UnicodeDecodeError as exc:
        raise ValueError(f"MEMORY.md at {memory_path} is not valid UTF-8: {exc}") from exc
    candidate_memory, count = WikiStore._rewrite_body(raw_memory, active)
    if count:
        ContextManager(store).validate(candidate_memory)


def consolidate_wiki(store: MemStore, dreamer: Dreamer) -> ConsolidateResult:
    """Consolidate active notes into validated wiki pages, repair links, and archive sources.

    All proposed pages, provenance citations, link repairs, and note archival are validated
    before any disk write. Source notes are marked ``stale`` only after their content is
    persisted in a citing wiki page.
    """
    complete_json = getattr(dreamer, "complete_json", None)
    if not callable(complete_json):
        raise ValueError("dreamer must provide a callable complete_json(stage, payload)")

    notes = NoteStore(store)
    wiki = WikiStore(store)
    transcripts = TranscriptStore(store)

    active_notes = {
        note.id: note for note in notes.list() if note.status in ACTIVE_STATUSES
    }
    existing_pages = {page.slug: page for page in wiki.list()}

    payload = {
        "instructions": CONSOLIDATE_INSTRUCTIONS,
        "notes": [
            _note_to_payload(note, transcripts) for note in active_notes.values()
        ],
        "wiki_pages": [_page_to_payload(page) for page in existing_pages.values()],
        "dangling_links": wiki.dangling_links(),
    }
    response = complete_json("consolidate", payload)
    if not isinstance(response, Mapping):
        raise ConsolidateValidationError(
            [
                _error(
                    -1,
                    None,
                    "invalid_response",
                    f"Consolidate response must be a JSON object, got {type(response).__name__}",
                )
            ]
        )

    errors: list[dict[str, Any]] = []
    validated_pages = _validate_pages(
        response.get("pages", []),
        notes=notes,
        transcripts=transcripts,
        existing_pages=existing_pages,
        errors=errors,
    )

    post_pages: dict[str, WikiPage | _ValidatedPage] = dict(existing_pages)
    for page in validated_pages:
        post_pages[page.slug] = page

    archive_ids = _validate_archive_notes(
        response.get("archive_notes", []),
        post_pages=post_pages,
        active_notes=active_notes,
        errors=errors,
    )

    valid_targets = set(post_pages) | {INDEX_SLUG}
    repairs = _validate_link_repairs(
        response.get("link_repairs", []),
        valid_targets=valid_targets,
        errors=errors,
    )
    _validate_proposed_links(
        validated_pages,
        valid_targets=valid_targets,
        repairs=repairs,
        errors=errors,
    )

    if errors:
        raise ConsolidateValidationError(errors)

    _prevalidate_memory_repairs(
        store,
        existing_pages=existing_pages,
        validated_pages=validated_pages,
        repairs=repairs,
    )

    items: list[dict[str, Any]] = []
    for page in validated_pages:
        upserted = wiki.upsert(
            page.slug,
            page.title,
            page.body,
            source_notes=page.source_notes,
            source_events=page.source_events,
        )
        items.append(
            {
                "op": "upsert_page",
                "slug": upserted.slug,
                "source_notes": list(upserted.source_notes),
                "source_events": list(upserted.source_events),
            }
        )

    links_repaired = wiki.repair_links(repairs) if repairs else 0
    if repairs:
        items.append({"op": "repair_links", "mapping": dict(repairs), "count": links_repaired})

    for note_id in archive_ids:
        notes.update(note_id, status="stale")
        items.append({"op": "archive_note", "note_id": note_id, "new_status": "stale"})

    return ConsolidateResult(
        checked=len(active_notes),
        pages_upserted=len(validated_pages),
        notes_archived=len(archive_ids),
        links_repaired=links_repaired,
        slugs=[page.slug for page in validated_pages],
        archived=list(archive_ids),
        items=items,
    )


ScriptedDreamer.register_default_handler("consolidate", deterministic_consolidate)
