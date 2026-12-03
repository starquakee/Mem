from __future__ import annotations

import math
from pathlib import Path

import pytest

from mem.models import SearchResult, estimate_tokens
from mem.notes import NoteStore
from mem.search import SearchEngine, tokenize
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore


def make_engine(root: Path) -> SearchEngine:
    return SearchEngine(MemStore(root))


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Hello, WORLD_42!", ["hello", "world_42"]),
        ("月见山", ["月", "见", "山"]),
        ("PokeCenter 在 WEST entrance", ["pokecenter", "在", "west", "entrance"]),
        ("snake_case AND hyphen-word", ["snake_case", "and", "hyphen", "word"]),
        ("!!! ??? , .", []),
        ("", []),
        ("  \n\t  ", []),
        ("İıſK", []),
    ],
)
def test_tokenize_ascii_words_and_single_cjk_chars(text: str, expected: list[str]) -> None:
    assert tokenize(text) == expected


@pytest.mark.parametrize("bad", [None, 123, ["a"]])
def test_tokenize_rejects_non_string(bad: object) -> None:
    with pytest.raises(ValueError, match="text"):
        tokenize(bad)  # type: ignore[arg-type]


def test_bm25_ranks_term_frequency_and_excludes_non_matches(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    high = notes.create("python python python programming", "sess-1")
    low = notes.create("python programming", "sess-1")
    notes.create("cooking pasta recipe", "sess-1")

    results = SearchEngine(store).query("python")

    assert [r.doc_id for r in results] == [f"note:{high.id}", f"note:{low.id}"]
    assert results[0].score > results[1].score > 0.0
    assert all(r.layer == "note" for r in results)


def test_bm25_length_normalization_prefers_concise_document(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    concise = notes.create("python guide", "sess-1")
    verbose = notes.create("python " + " ".join(f"filler{i}" for i in range(200)), "sess-1")

    results = SearchEngine(store).query("python")

    assert [r.doc_id for r in results] == [f"note:{concise.id}", f"note:{verbose.id}"]
    assert results[0].score > results[1].score


def test_bm25_matches_reference_formula(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    n1 = notes.create("python python code", "sess-1")
    n2 = notes.create("python tutorial", "sess-1")
    notes.create("cooking pasta", "sess-1")

    k1, b = 1.5, 0.75
    avgdl = (3 + 2 + 2) / 3
    idf = math.log(1.0 + (3 - 2 + 0.5) / (2 + 0.5))
    expected_n1 = idf * (2 * (k1 + 1)) / (2 + k1 * (1 - b + b * (3 / avgdl)))
    expected_n2 = idf * (1 * (k1 + 1)) / (1 + k1 * (1 - b + b * (2 / avgdl)))

    results = SearchEngine(store).query("python")

    assert [r.doc_id for r in results] == [f"note:{n1.id}", f"note:{n2.id}"]
    assert results[0].score == pytest.approx(expected_n1)
    assert results[1].score == pytest.approx(expected_n2)


def test_bm25_rare_term_outweighs_common_term(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    both = notes.create("common rare", "sess-1")
    notes.create("common", "sess-1")
    notes.create("common other1", "sess-1")
    notes.create("common other2", "sess-1")

    results = SearchEngine(store).query("common rare")

    assert len(results) == 4
    assert results[0].doc_id == f"note:{both.id}"
    assert all(results[0].score > r.score for r in results[1:])


def test_chinese_query_matches_notes_and_wiki(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    target = notes.create("月见山的宝可梦中心在西侧入口", "sess-1")
    notes.create("今天天气很好，适合出去散步", "sess-1")
    wiki = WikiStore(store)
    wiki.upsert(
        "mt-moon", "月见山", "月见山有一个宝可梦中心。", source_events=["sess-1:evt_000002"]
    )

    engine = SearchEngine(store)
    results = engine.query("月见山")
    doc_ids = {r.doc_id for r in results}
    assert f"note:{target.id}" in doc_ids
    assert "wiki:mt-moon" in doc_ids
    assert len(results) == 2

    partial = engine.query("PokeCenter 西侧")
    assert [r.doc_id for r in partial] == [f"note:{target.id}"]

    both_terms = notes.create("PokeCenter 位于西侧", "sess-1")
    mixed_hit = engine.query("PokeCenter 西侧")
    assert [r.doc_id for r in mixed_hit] == [f"note:{both_terms.id}", f"note:{target.id}"]
    assert mixed_hit[0].snippet == "PokeCenter 位于西侧"

    assert engine.query("恐龙") == []


def test_wiki_title_is_indexed_and_provenance_returned(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    WikiStore(store).upsert(
        "mt-moon",
        "Mt. Moon",
        "The PokeCenter is at the WEST entrance.",
        source_events=["sess-1:evt_000003", "sess-1:evt_000004"],
    )

    results = SearchEngine(store).query("Mt. Moon")

    assert len(results) == 1
    hit = results[0]
    assert hit.doc_id == "wiki:mt-moon"
    assert hit.layer == "wiki"
    assert hit.title == "Mt. Moon"
    assert hit.snippet == "The PokeCenter is at the WEST entrance."
    assert hit.source_events == ["sess-1:evt_000003", "sess-1:evt_000004"]


def test_note_result_fields_and_source_events(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    note = NoteStore(store).create(
        "Always verify the landmark against transcripts.",
        "sess-1",
        source_events=["sess-1:evt_000001"],
        status="verified",
    )

    results = SearchEngine(store).query("landmark")

    assert len(results) == 1
    hit = results[0]
    assert isinstance(hit, SearchResult)
    assert hit.doc_id == f"note:{note.id}"
    assert hit.layer == "note"
    assert hit.title == note.id
    assert hit.snippet == note.body
    assert hit.score > 0
    assert hit.source_events == ["sess-1:evt_000001"]


def test_wiki_one_hop_expansion_deduplicates_and_keeps_highest_score(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    wiki.upsert(
        "mt-moon",
        "Mt. Moon",
        "Route via [[pokecenter]] and [[summit]] and [[missing-page]].",
        source_events=["sess-1:evt_000001"],
    )
    wiki.upsert(
        "pokecenter",
        "PokeCenter",
        "Healing at the west entrance. See [[cave]].",
        source_events=["sess-1:evt_000002"],
    )
    wiki.upsert(
        "cave", "Cave", "Two hops away from the query.", source_events=["sess-1:evt_000003"]
    )
    wiki.upsert("summit", "Summit", "Mt. Moon summit.", source_events=["sess-1:evt_000004"])
    wiki.upsert("unrelated", "Unrelated", "Pasta recipe.")

    expanded = SearchEngine(store).query("Mt. Moon")
    by_id = {r.doc_id: r for r in expanded}

    assert set(by_id) == {"wiki:mt-moon", "wiki:summit", "wiki:pokecenter"}
    assert len(expanded) == 3
    assert by_id["wiki:summit"].score > by_id["wiki:pokecenter"].score
    assert by_id["wiki:pokecenter"].score == pytest.approx(0.5 * by_id["wiki:mt-moon"].score)
    assert by_id["wiki:pokecenter"].source_events == ["sess-1:evt_000002"]
    assert [r.doc_id for r in expanded] == sorted(
        (r.doc_id for r in expanded), key=lambda doc_id: (-by_id[doc_id].score, doc_id)
    )

    lexical_only = SearchEngine(store).query("Mt. Moon", expand_wiki=False)
    lexical_by_id = {r.doc_id: r for r in lexical_only}
    assert set(lexical_by_id) == {"wiki:mt-moon", "wiki:summit"}
    assert by_id["wiki:summit"].score == pytest.approx(lexical_by_id["wiki:summit"].score)
    assert by_id["wiki:summit"].score > 0.5 * by_id["wiki:mt-moon"].score


def test_wiki_expansion_picks_highest_parent_score_for_shared_target(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    wiki.upsert("strong", "Strong", "rareword rareword rareword [[shared]]")
    wiki.upsert("weak", "Weak", "rareword [[shared]]")
    wiki.upsert("shared", "Shared", "No query terms here.", source_events=["sess-1:evt_000009"])

    results = SearchEngine(store).query("rareword")
    by_id = {r.doc_id: r for r in results}

    assert set(by_id) == {"wiki:strong", "wiki:weak", "wiki:shared"}
    assert by_id["wiki:shared"].score == pytest.approx(0.5 * by_id["wiki:strong"].score)


def test_transcripts_are_opt_in_and_excluded_from_default_corpus(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    note = NoteStore(store).create("quantum note", "sess-1")
    transcripts = TranscriptStore(store)
    event = transcripts.append("sess-1", "user", "message", "quantum entanglement 隧道")
    transcripts.append("sess-1", "assistant", "message", "unrelated reply")

    engine = SearchEngine(store)
    default_hits = engine.query("quantum")
    assert [r.doc_id for r in default_hits] == [f"note:{note.id}"]

    opted_in = engine.query("quantum", include_transcripts=True)
    by_id = {r.doc_id: r for r in opted_in}
    assert set(by_id) == {f"note:{note.id}", "transcript:sess-1:evt_000001"}
    transcript_hit = by_id["transcript:sess-1:evt_000001"]
    assert transcript_hit.layer == "transcript"
    assert transcript_hit.title == "sess-1:evt_000001"
    assert transcript_hit.snippet == "quantum entanglement 隧道"
    assert transcript_hit.source_events == ["sess-1:evt_000001"]

    chinese_hits = engine.query("隧道", include_transcripts=True)
    assert [r.doc_id for r in chinese_hits] == ["transcript:sess-1:evt_000001"]
    assert engine.query("隧道") == []
    assert by_id[f"note:{note.id}"].score > 0
    assert event.id == "evt_000001"


def test_transcripts_do_not_affect_default_bm25_statistics(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    notes.create("alpha beta", "sess-1")
    notes.create("alpha gamma", "sess-1")
    baseline = SearchEngine(store).query("alpha")

    transcripts = TranscriptStore(store)
    for i in range(20):
        transcripts.append("sess-noise", "user", "message", f"noise {i} alpha delta")

    after = SearchEngine(store).query("alpha")
    assert [(r.doc_id, r.score) for r in after] == [(r.doc_id, r.score) for r in baseline]


@pytest.mark.parametrize("query", ["", "   ", "\n\t", "!!!", "???", "nonexistentterm", "不存在"])
def test_empty_whitespace_and_zero_score_queries_return_empty(
    tmp_path: Path, query: str
) -> None:
    store = MemStore(tmp_path)
    NoteStore(store).create("real content here", "sess-1")
    assert SearchEngine(store).query(query) == []


def test_empty_store_and_zero_limit_or_budget_return_empty(tmp_path: Path) -> None:
    engine = make_engine(tmp_path)
    assert engine.query("anything") == []

    NoteStore(engine.store).create("anything here", "sess-1")
    assert engine.query("anything", limit=0) == []
    assert engine.query("anything", max_tokens=0) == []


def test_ties_broken_by_ascending_doc_id(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    note_b = NoteStore(store).create("alpha beta gamma", "sess-1", note_id="note-20261203-bbbbbb")
    note_a = NoteStore(store).create("alpha beta gamma", "sess-1", note_id="note-20261203-aaaaaa")
    WikiStore(store).upsert("alpha-page", "gamma", "alpha beta")

    results = SearchEngine(store).query("alpha beta")

    assert [r.doc_id for r in results] == [
        f"note:{note_a.id}",
        f"note:{note_b.id}",
        "wiki:alpha-page",
    ]
    assert results[0].score == pytest.approx(results[1].score)
    assert results[1].score == pytest.approx(results[2].score)


def test_limit_caps_number_of_results(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    for i in range(5):
        notes.create(f"searchable item {i}", "sess-1")

    results = SearchEngine(store).query("searchable", limit=3)
    assert len(results) == 3


def test_token_budget_truncates_single_long_note_at_word_boundary(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    words = [f"word{i}" for i in range(120)]
    NoteStore(store).create(" ".join(words), "sess-1")

    budget = 25
    results = SearchEngine(store).query("word0", max_tokens=budget)

    assert len(results) == 1
    snippet = results[0].snippet
    total_tokens = sum(estimate_tokens(r.snippet) for r in results)
    assert 0 < total_tokens <= budget
    assert snippet.endswith("…")
    last_word = snippet[:-1].split(" ")[-1]
    assert last_word in words


def test_token_budget_packs_multiple_results_and_truncates_overflow(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    second_words = [f"second{i}" for i in range(40)]
    third_words = [f"third{i}" for i in range(40)]
    notes.create("commonterm first0 first1", "sess-1", note_id="note-20261203-000001")
    notes.create("commonterm " + " ".join(second_words), "sess-1", note_id="note-20261203-000002")
    notes.create("commonterm " + " ".join(third_words), "sess-1", note_id="note-20261203-000003")

    budget = 35
    results = SearchEngine(store).query("commonterm", max_tokens=budget)

    assert len(results) == 2
    assert results[0].doc_id == "note:note-20261203-000001"
    assert results[1].doc_id == "note:note-20261203-000002"
    assert results[0].snippet == "commonterm first0 first1"
    assert results[1].snippet.startswith("commonterm second0")
    assert results[1].snippet.endswith("…")
    total_tokens = sum(estimate_tokens(r.snippet) for r in results)
    assert total_tokens <= budget
    assert results[0].score > results[1].score


def test_long_document_snippet_centers_on_query_match(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    prefix = " ".join(f"padding{i}" for i in range(150))
    suffix = " ".join(f"tail{i}" for i in range(50))
    NoteStore(store).create(f"{prefix} PokeCenter west entrance {suffix}", "sess-1")

    results = SearchEngine(store).query("PokeCenter", max_tokens=30)

    assert len(results) == 1
    snippet = results[0].snippet
    assert "PokeCenter" in snippet
    assert snippet.startswith("…")
    assert snippet.endswith("…")
    assert estimate_tokens(snippet) <= 30


def test_cjk_long_snippet_truncates_at_char_boundary(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    body = "月见山" + "宝可梦中心在西侧入口" * 30
    NoteStore(store).create(body, "sess-1")

    results = SearchEngine(store).query("月见山", max_tokens=12)

    assert len(results) == 1
    snippet = results[0].snippet
    assert snippet.startswith("月见山")
    assert snippet.endswith("…")
    assert estimate_tokens(snippet) <= 12


def test_single_very_long_word_hard_truncates_within_budget(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    NoteStore(store).create("supercalifragilisticexpialidocious", "sess-1")

    results = SearchEngine(store).query("supercalifragilisticexpialidocious", max_tokens=4)

    assert len(results) == 1
    snippet = results[0].snippet
    assert snippet.endswith("…")
    assert estimate_tokens(snippet) <= 4


def test_tiny_budget_returns_no_results(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    NoteStore(store).create("hello world", "sess-1")

    assert SearchEngine(store).query("hello", max_tokens=1) == []


def test_expanded_empty_body_wiki_page_does_not_break_packing(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    wiki.upsert("mt-moon", "Mt. Moon", "See [[empty-page]].")
    wiki.upsert("empty-page", "Empty Page", "", source_events=["sess-1:evt_000005"])

    results = SearchEngine(store).query("Mt. Moon")
    by_id = {r.doc_id: r for r in results}

    assert set(by_id) == {"wiki:mt-moon", "wiki:empty-page"}
    assert by_id["wiki:empty-page"].snippet == ""
    assert by_id["wiki:empty-page"].source_events == ["sess-1:evt_000005"]


@pytest.mark.parametrize("bad_limit", [-1, 1.5, True, "3"])
def test_query_rejects_invalid_limit(tmp_path: Path, bad_limit: object) -> None:
    engine = make_engine(tmp_path)
    with pytest.raises(ValueError, match="limit"):
        engine.query("q", limit=bad_limit)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad_budget", [-1, 1.5, True, "10"])
def test_query_rejects_invalid_max_tokens(tmp_path: Path, bad_budget: object) -> None:
    engine = make_engine(tmp_path)
    with pytest.raises(ValueError, match="max_tokens"):
        engine.query("q", max_tokens=bad_budget)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"include_transcripts": "yes"}, "include_transcripts"),
        ({"include_transcripts": 1}, "include_transcripts"),
        ({"expand_wiki": "no"}, "expand_wiki"),
        ({"expand_wiki": 0}, "expand_wiki"),
    ],
)
def test_query_rejects_non_bool_flags(
    tmp_path: Path, kwargs: dict[str, object], match: str
) -> None:
    engine = make_engine(tmp_path)
    with pytest.raises(ValueError, match=match):
        engine.query("q", **kwargs)  # type: ignore[arg-type]


def test_query_rejects_non_string_text(tmp_path: Path) -> None:
    engine = make_engine(tmp_path)
    with pytest.raises(ValueError, match="text"):
        engine.query(None)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"k1": -0.1}, "k1"),
        ({"k1": float("nan")}, "k1"),
        ({"k1": True}, "k1"),
        ({"b": -0.1}, "b"),
        ({"b": 1.1}, "b"),
        ({"b": float("inf")}, "b"),
    ],
)
def test_engine_rejects_invalid_bm25_parameters(
    tmp_path: Path, kwargs: dict[str, object], match: str
) -> None:
    with pytest.raises(ValueError, match=match):
        SearchEngine(MemStore(tmp_path), **kwargs)  # type: ignore[arg-type]
