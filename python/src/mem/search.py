from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass, field

from mem.context import extract_links
from mem.models import SearchResult, estimate_tokens
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

DEFAULT_K1 = 1.5
DEFAULT_B = 0.75
WIKI_EXPANSION_DECAY = 0.5
ELLIPSIS = "…"

__all__ = [
    "DEFAULT_B",
    "DEFAULT_K1",
    "ELLIPSIS",
    "WIKI_EXPANSION_DECAY",
    "SearchEngine",
    "tokenize",
]

_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff]", re.IGNORECASE | re.ASCII)
_TOKEN_COST_RE = re.compile(r"[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\s]")
_WORD_CHAR_RE = re.compile(r"[A-Za-z0-9_]", re.ASCII)


def tokenize(text: str) -> list[str]:
    """Return lowercase ASCII word tokens and single CJK character tokens in order."""
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    return [match.group(0).lower() for match in _TOKEN_RE.finditer(text)]


def _is_cjk(char: str) -> bool:
    return "\u4e00" <= char <= "\u9fff"


def _is_word_char(char: str) -> bool:
    return _WORD_CHAR_RE.fullmatch(char) is not None


def _token_cost(piece: str) -> int:
    if _is_cjk(piece[0]) or not piece.isascii():
        return 1
    return (len(piece) + 3) // 4


@dataclass
class _Document:
    doc_id: str
    layer: str
    title: str
    body: str
    source_events: list[str]
    links: tuple[str, ...] = ()
    term_freqs: Counter[str] = field(default_factory=Counter)
    length: int = 0
    clean_body: str = ""


def _make_document(
    doc_id: str,
    layer: str,
    title: str,
    index_text: str,
    body: str,
    source_events: list[str],
    links: tuple[str, ...] = (),
) -> _Document:
    tokens = tokenize(index_text)
    return _Document(
        doc_id=doc_id,
        layer=layer,
        title=title,
        body=body,
        source_events=list(source_events),
        links=links,
        term_freqs=Counter(tokens),
        length=len(tokens),
        clean_body=" ".join(body.split()),
    )


def _load_documents(store: MemStore, include_transcripts: bool) -> list[_Document]:
    documents: list[_Document] = []
    for note in NoteStore(store).list():
        documents.append(
            _make_document(
                doc_id=f"note:{note.id}",
                layer="note",
                title=note.id,
                index_text=note.body,
                body=note.body,
                source_events=note.source_events,
            )
        )
    for page in WikiStore(store).list():
        documents.append(
            _make_document(
                doc_id=f"wiki:{page.slug}",
                layer="wiki",
                title=page.title,
                index_text=f"{page.title}\n{page.body}",
                body=page.body,
                source_events=page.source_events,
                links=tuple(extract_links(page.body)),
            )
        )
    if include_transcripts:
        transcripts = TranscriptStore(store)
        for session_id in transcripts.list_sessions():
            for event in transcripts.read_session(session_id):
                ref = f"{event.session_id}:{event.id}"
                documents.append(
                    _make_document(
                        doc_id=f"transcript:{ref}",
                        layer="transcript",
                        title=ref,
                        index_text=event.content,
                        body=event.content,
                        source_events=[ref],
                    )
                )
    return documents


def _choose_window_start(text: str, query_terms: set[str], budget: int) -> int:
    if not query_terms:
        return 0
    match_start: int | None = None
    for match in _TOKEN_RE.finditer(text):
        if match.group(0).lower() in query_terms:
            match_start = match.start()
            break
    if not match_start:
        return 0
    prefix_budget = (budget - 2) // 3
    if prefix_budget <= 0:
        return 0
    start = match_start
    used = 0
    for match in reversed(list(_TOKEN_COST_RE.finditer(text, 0, match_start))):
        cost = _token_cost(match.group(0))
        if used + cost > prefix_budget:
            break
        used += cost
        start = match.start()
    while start < match_start and not (
        _is_word_char(text[start]) or _is_cjk(text[start])
    ):
        start += 1
    return start


def _truncate_snippet(text: str, query_terms: set[str], budget: int) -> str | None:
    if budget < 2:
        return None
    start = _choose_window_start(text, query_terms, budget)
    prefix = ELLIPSIS if start > 0 else ""
    content_budget = budget - len(prefix) - 1
    if content_budget <= 0:
        return None

    cut = start
    used = 0
    reached_end = True
    hard_cut = False
    for match in _TOKEN_COST_RE.finditer(text, start):
        cost = _token_cost(match.group(0))
        if used + cost > content_budget:
            reached_end = False
            if used == 0:
                cut = start + 4 * content_budget
                hard_cut = True
            break
        used += cost
        cut = match.end()

    if cut == start:
        return None

    if (
        not reached_end
        and not hard_cut
        and cut < len(text)
        and _is_word_char(text[cut - 1])
        and _is_word_char(text[cut])
    ):
        word_start = cut
        while word_start > start and _is_word_char(text[word_start - 1]):
            word_start -= 1
        if word_start > start:
            cut = word_start

    body = text[start:cut].rstrip()
    if not body:
        return None
    suffix = "" if reached_end else ELLIPSIS
    snippet = f"{prefix}{body}{suffix}"
    if estimate_tokens(snippet) > budget:
        return None
    return snippet


def _fit_snippet(text: str, query_terms: set[str], budget: int) -> str | None:
    if not text:
        return ""
    if budget <= 0:
        return None
    if estimate_tokens(text) <= budget:
        return text
    return _truncate_snippet(text, query_terms, budget)


class SearchEngine:
    """BM25 lexical search over notes, wiki pages, and optional transcripts.

    Uses non-negative BM25 IDF (ln(1 + (N - df + 0.5) / (df + 0.5))) so small
    corpora never produce negative scores, plus optional 1-hop wiki link expansion
    and greedy token-budgeted snippet packing.
    """

    def __init__(self, store: MemStore, *, k1: float = DEFAULT_K1, b: float = DEFAULT_B) -> None:
        valid_k1 = not isinstance(k1, bool) and isinstance(k1, (int, float))
        if not valid_k1 or not math.isfinite(k1) or k1 < 0:
            raise ValueError(f"k1 must be a finite non-negative number, got {k1!r}")
        valid_b = not isinstance(b, bool) and isinstance(b, (int, float))
        if not valid_b or not math.isfinite(b) or not 0 <= b <= 1:
            raise ValueError(f"b must be a finite number in [0, 1], got {b!r}")
        self.store = store
        self.k1 = float(k1)
        self.b = float(b)

    def query(
        self,
        text: str,
        limit: int = 10,
        include_transcripts: bool = False,
        expand_wiki: bool = True,
        max_tokens: int = 2000,
    ) -> list[SearchResult]:
        """Search the store and return ranked results packed under ``max_tokens``.

        Empty/whitespace queries and queries with no positive-scoring documents
        return ``[]``. Ties are broken by ascending ``doc_id``.
        """
        if not isinstance(text, str):
            raise ValueError(f"text must be a str, got {type(text).__name__}")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 0:
            raise ValueError(f"limit must be a non-negative int, got {limit!r}")
        if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 0:
            raise ValueError(f"max_tokens must be a non-negative int, got {max_tokens!r}")
        if not isinstance(include_transcripts, bool):
            raise ValueError(
                f"include_transcripts must be a bool, got {type(include_transcripts).__name__}"
            )
        if not isinstance(expand_wiki, bool):
            raise ValueError(f"expand_wiki must be a bool, got {type(expand_wiki).__name__}")

        query_terms = tokenize(text)
        if not query_terms or limit == 0 or max_tokens == 0:
            return []

        documents = _load_documents(self.store, include_transcripts)
        total_docs = len(documents)
        if total_docs == 0:
            return []

        doc_freq: Counter[str] = Counter()
        total_length = 0
        for doc in documents:
            doc_freq.update(doc.term_freqs.keys())
            total_length += doc.length
        avgdl = total_length / total_docs

        unique_terms = set(query_terms)
        scores: dict[str, float] = {}
        for doc in documents:
            score = 0.0
            for term in unique_terms:
                tf = doc.term_freqs.get(term, 0)
                if tf == 0:
                    continue
                df = doc_freq[term]
                idf = math.log(1.0 + (total_docs - df + 0.5) / (df + 0.5))
                length_norm = 1.0 - self.b + self.b * (doc.length / avgdl) if avgdl > 0 else 1.0
                score += idf * (tf * (self.k1 + 1.0)) / (tf + self.k1 * length_norm)
            if score > 0.0:
                scores[doc.doc_id] = score

        if not scores:
            return []

        if expand_wiki:
            wiki_by_slug = {
                doc.doc_id.removeprefix("wiki:"): doc for doc in documents if doc.layer == "wiki"
            }
            direct_wiki_hits = [
                (doc_id, score) for doc_id, score in scores.items() if doc_id.startswith("wiki:")
            ]
            for doc_id, parent_score in direct_wiki_hits:
                parent = wiki_by_slug[doc_id.removeprefix("wiki:")]
                expanded_score = parent_score * WIKI_EXPANSION_DECAY
                for target_slug in parent.links:
                    target = wiki_by_slug.get(target_slug)
                    if target is None:
                        continue
                    if expanded_score > scores.get(target.doc_id, 0.0):
                        scores[target.doc_id] = expanded_score

        docs_by_id = {doc.doc_id: doc for doc in documents}
        ranked = sorted(scores.items(), key=lambda item: (-item[1], item[0]))

        results: list[SearchResult] = []
        remaining = max_tokens
        for doc_id, score in ranked:
            if len(results) >= limit or remaining <= 0:
                break
            doc = docs_by_id[doc_id]
            snippet = _fit_snippet(doc.clean_body, unique_terms, remaining)
            if snippet is None:
                break
            remaining -= estimate_tokens(snippet)
            results.append(
                SearchResult(
                    doc_id=doc.doc_id,
                    layer=doc.layer,
                    title=doc.title,
                    snippet=snippet,
                    score=score,
                    source_events=list(doc.source_events),
                )
            )
        return results
