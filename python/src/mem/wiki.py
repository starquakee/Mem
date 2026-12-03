from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from mem.context import WIKI_LINK_RE, ContextManager, extract_links
from mem.models import WikiPage, now_iso, validate_slug
from mem.notes import NoteStore, parse_frontmatter, serialize_frontmatter
from mem.store import MemStore, atomic_write_text
from mem.transcripts import TranscriptStore

INDEX_SLUG = "index"
INDEX_FILENAME = f"{INDEX_SLUG}.md"
WIKI_SUFFIX = ".md"
BORGES_MIN_SOURCE_CHARS = 1000

__all__ = [
    "BORGES_MIN_SOURCE_CHARS",
    "INDEX_FILENAME",
    "INDEX_SLUG",
    "WIKI_SUFFIX",
    "WikiStore",
    "summarize_body",
]

_REQUIRED_PAGE_FIELDS = frozenset({"slug", "title", "updated_at"})
_OPTIONAL_PAGE_FIELDS = frozenset({"source_notes", "source_events"})


def _validate_topic_slug(slug: Any) -> str:
    clean = validate_slug(slug)
    if clean == INDEX_SLUG:
        raise ValueError(f"Reserved wiki slug {INDEX_SLUG!r} cannot be used for a topic page")
    return clean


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


def _validate_title(title: Any) -> str:
    if not isinstance(title, str):
        raise ValueError(f"title must be a str, got {type(title).__name__}")
    if "\n" in title or "\r" in title:
        raise ValueError("title must be a single-line string without CR/LF characters")
    clean = title.strip()
    if not clean:
        raise ValueError("title must be a non-empty string")
    return clean


def summarize_body(body: str) -> str:
    """Return the first non-empty, non-heading line of a wiki page body."""
    if not isinstance(body, str):
        raise ValueError(f"body must be a str, got {type(body).__name__}")
    for raw_line in body.split("\n"):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        return line
    return ""


class WikiStore:
    """Layer 3 linked Markdown wiki with provenance, index, link graph, and Borges guard."""

    def __init__(self, store: MemStore) -> None:
        self.store = store

    def page_path(self, slug: str) -> Path:
        clean_slug = _validate_topic_slug(slug)
        return self.store.wiki_dir / f"{clean_slug}{WIKI_SUFFIX}"

    def upsert(
        self,
        slug: str,
        title: str,
        body: str,
        source_notes: Iterable[str] = (),
        source_events: Iterable[str] = (),
    ) -> WikiPage:
        """Create or replace a topic page and refresh wiki/index.md.

        Raises ValueError for invalid/reserved slugs, empty or multi-line titles,
        non-string bodies, or malformed provenance lists before writing anything.
        """
        clean_slug = _validate_topic_slug(slug)
        clean_title = _validate_title(title)
        if not isinstance(body, str):
            raise ValueError(f"body must be a str, got {type(body).__name__}")
        clean_body = body.strip("\n")
        clean_notes = _coerce_str_list("source_notes", source_notes)
        clean_events = _coerce_str_list("source_events", source_events)

        page = WikiPage(
            slug=clean_slug,
            title=clean_title,
            body=clean_body,
            source_notes=clean_notes,
            source_events=clean_events,
            updated_at=now_iso(),
        )
        path = self.page_path(clean_slug)
        if path.is_symlink():
            raise ValueError(f"Refusing to overwrite symlinked wiki page {path}")
        atomic_write_text(path, self._render(page))
        self.rebuild_index()
        return page

    def get(self, slug: str) -> WikiPage:
        """Return the topic page by slug.

        Raises ValueError for invalid/reserved slugs or corrupt pages, and
        KeyError when the page does not exist.
        """
        return self._read_page(self.page_path(slug))

    def list(self) -> list[WikiPage]:
        """Return all topic pages sorted alphabetically by slug (excludes index.md)."""
        directory = self.store.wiki_dir
        if not directory.is_dir():
            return []
        pages: list[WikiPage] = []
        for path in directory.glob(f"*{WIKI_SUFFIX}"):
            if path.name.startswith(".") or path.name == INDEX_FILENAME:
                continue
            if path.is_symlink() or not path.is_file():
                continue
            _validate_topic_slug(path.stem)
            pages.append(self._read_page(path))
        pages.sort(key=lambda page: page.slug)
        return pages

    def delete(self, slug: str) -> None:
        """Delete a topic page and refresh wiki/index.md; raises KeyError if missing."""
        path = self.page_path(slug)
        if path.is_symlink():
            raise ValueError(f"Refusing to delete symlinked wiki page {path}")
        if not path.is_file():
            raise KeyError(f"Wiki page not found: {slug!r}")
        path.unlink()
        self.rebuild_index()

    def rebuild_index(self) -> str:
        """Regenerate wiki/index.md sorted by slug with summaries and outbound link counts."""
        pages = self.list()
        lines = ["# Wiki Index", ""]
        if not pages:
            lines.append("_No wiki pages yet._")
        for page in pages:
            summary = summarize_body(page.body)
            count = len(extract_links(page.body))
            entry = f"- [[{page.slug}|{page.title}]]"
            if summary:
                entry = f"{entry} — {summary}"
            lines.append(f"{entry} (outbound links: {count})")
        text = "\n".join(lines) + "\n"
        atomic_write_text(self.store.wiki_dir / INDEX_FILENAME, text)
        return text

    def graph(self) -> dict[str, list[dict[str, str]]]:
        """Return topic nodes and unique directed edges between existing topic pages."""
        pages = self.list()
        existing = {page.slug for page in pages}
        nodes = [{"slug": page.slug, "title": page.title} for page in pages]
        edge_pairs: set[tuple[str, str]] = set()
        for page in pages:
            for target in extract_links(page.body):
                if target in existing:
                    edge_pairs.add((page.slug, target))
        edges = [
            {"source": source, "target": target} for source, target in sorted(edge_pairs)
        ]
        return {"nodes": nodes, "edges": edges}

    def dangling_links(self) -> list[dict[str, str]]:
        """Return unique {source, target} records for links to missing topic slugs.

        Links to the reserved `index` slug are ignored. Targets are checked
        against known page slugs rather than raw filesystem paths.
        """
        pages = self.list()
        existing = {page.slug for page in pages}
        dangling: set[tuple[str, str]] = set()
        for page in pages:
            for target in extract_links(page.body):
                if target == INDEX_SLUG or target in existing:
                    continue
                dangling.add((page.slug, target))
        return [{"source": source, "target": target} for source, target in sorted(dangling)]

    def repair_links(self, mapping: Mapping[str, str]) -> int:
        """Rewrite dangling [[old]] / [[old|Label]] targets across pages and MEMORY.md.

        Labels are preserved verbatim. Only targets that do not resolve to an
        existing topic page (and are not `index`) are rewritten. Validates all
        replacement slugs and the resulting MEMORY.md budget before writing,
        then rebuilds wiki/index.md and returns the number of replacements.
        """
        replacements = self._validate_mapping(mapping)
        pages = self.list()
        existing = {page.slug for page in pages}
        active = {
            old: new
            for old, new in replacements.items()
            if old != INDEX_SLUG and old not in existing
        }

        updated_pages: list[WikiPage] = []
        total = 0
        if active:
            for page in pages:
                new_body, count = self._rewrite_body(page.body, active)
                if count:
                    total += count
                    updated_pages.append(
                        WikiPage(
                            slug=page.slug,
                            title=page.title,
                            body=new_body,
                            source_notes=list(page.source_notes),
                            source_events=list(page.source_events),
                            updated_at=now_iso(),
                        )
                    )

        memory_path = self.store.memory_path
        new_memory: str | None = None
        memory_count = 0
        if active and memory_path.is_file():
            if memory_path.is_symlink():
                raise ValueError(f"Refusing to access symlinked MEMORY.md {memory_path}")
            try:
                with memory_path.open("r", encoding="utf-8", newline="") as handle:
                    raw_memory = handle.read()
            except UnicodeDecodeError as exc:
                raise ValueError(f"MEMORY.md at {memory_path} is not valid UTF-8: {exc}") from exc
            candidate_memory, memory_count = self._rewrite_body(raw_memory, active)
            if memory_count:
                total += memory_count
                ContextManager(self.store).validate(candidate_memory)
                new_memory = candidate_memory

        for page in updated_pages:
            atomic_write_text(self.page_path(page.slug), self._render(page))
        if new_memory is not None:
            atomic_write_text(memory_path, new_memory)
        self.rebuild_index()
        return total

    def bloat_check(self) -> dict[str, Any]:
        """Compare topic page body chars against note bodies + transcript event contents.

        Returns wiki_chars (excluding generated index.md), source_chars (all note
        bodies plus all transcript event contents), ratio (0.0 when source_chars
        is 0), and borges_warning (True iff source_chars >= 1000 and ratio exceeds
        config.borges_ratio_warn).
        """
        wiki_chars = sum(len(page.body) for page in self.list())
        notes_chars = sum(len(note.body) for note in NoteStore(self.store).list())
        transcripts = TranscriptStore(self.store)
        transcript_chars = sum(
            len(event.content)
            for session_id in transcripts.list_sessions()
            for event in transcripts.read_session(session_id)
        )
        source_chars = notes_chars + transcript_chars
        ratio = (wiki_chars / source_chars) if source_chars else 0.0
        threshold = self.store.read_config().borges_ratio_warn
        return {
            "wiki_chars": wiki_chars,
            "source_chars": source_chars,
            "ratio": ratio,
            "borges_warning": source_chars >= BORGES_MIN_SOURCE_CHARS and ratio > threshold,
        }

    @staticmethod
    def _validate_mapping(mapping: Mapping[str, str]) -> dict[str, str]:
        if not isinstance(mapping, Mapping):
            raise ValueError(
                f"mapping must be a mapping of str to str, got {type(mapping).__name__}"
            )
        validated: dict[str, str] = {}
        for old, new in mapping.items():
            if not isinstance(old, str) or not old.strip() or any(ch in old for ch in "[]|\r\n"):
                raise ValueError(f"Invalid link repair source target {old!r}")
            validated[old.strip()] = _validate_topic_slug(new)
        return validated

    @staticmethod
    def _rewrite_body(text: str, mapping: Mapping[str, str]) -> tuple[str, int]:
        count = 0

        def _replace(match: re.Match[str]) -> str:
            nonlocal count
            raw_target = match.group(1)
            replacement = mapping.get(raw_target.strip())
            if replacement is None:
                return match.group(0)
            count += 1
            label_part = match.group(0)[2 + len(raw_target) : -2]
            return f"[[{replacement}{label_part}]]"

        return WIKI_LINK_RE.sub(_replace, text), count

    @staticmethod
    def _render(page: WikiPage) -> str:
        metadata = {
            "slug": page.slug,
            "title": page.title,
            "updated_at": page.updated_at,
            "source_notes": list(page.source_notes),
            "source_events": list(page.source_events),
        }
        return serialize_frontmatter(metadata, page.body)

    @staticmethod
    def _read_page(path: Path) -> WikiPage:
        if path.is_symlink():
            raise ValueError(f"Refusing to access symlinked wiki page {path}")
        if not path.is_file():
            raise KeyError(f"Wiki page not found: {path.stem!r}")
        try:
            with path.open("r", encoding="utf-8", newline="") as handle:
                raw = handle.read()
        except UnicodeDecodeError as exc:
            raise ValueError(f"Wiki page {path} is not valid UTF-8: {exc}") from exc
        metadata, body = parse_frontmatter(raw)

        missing = _REQUIRED_PAGE_FIELDS - metadata.keys()
        if missing:
            raise ValueError(
                f"Wiki page {path} missing required frontmatter fields: {sorted(missing)}"
            )
        unknown = metadata.keys() - (_REQUIRED_PAGE_FIELDS | _OPTIONAL_PAGE_FIELDS)
        if unknown:
            raise ValueError(f"Wiki page {path} has unknown frontmatter fields: {sorted(unknown)}")

        slug = _validate_topic_slug(metadata["slug"])
        if slug != path.stem:
            raise ValueError(
                f"Wiki slug mismatch in {path}: frontmatter slug {slug!r} != filename {path.stem!r}"
            )
        title = _require_str_field("title", metadata["title"])
        if "\n" in title or "\r" in title:
            raise ValueError(f"Frontmatter field 'title' must be single-line in {path}")

        return WikiPage(
            slug=slug,
            title=title,
            body=body,
            source_notes=_require_str_list_field(
                "source_notes", metadata.get("source_notes", [])
            ),
            source_events=_require_str_list_field(
                "source_events", metadata.get("source_events", [])
            ),
            updated_at=_require_str_field("updated_at", metadata["updated_at"]),
        )
