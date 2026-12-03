from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from mem.config import MemConfig
from mem.context import BudgetExceededError, ContextManager
from mem.models import WikiPage
from mem.notes import NoteStore
from mem.store import MemStore, atomic_write_text
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore, summarize_body


def make_wiki(root: Path) -> WikiStore:
    return WikiStore(MemStore(root))


def read_index(store: MemStore) -> str:
    with (store.wiki_dir / "index.md").open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("", ""),
        ("\n\n   \n", ""),
        ("# Heading\n\n  First paragraph.  \nSecond line.", "First paragraph."),
        ("## Sub\r\n### Sub2\r\nOnly line\r\n", "Only line"),
        ("# Only heading\n\n## Another\n", ""),
        ("    indented code\n# Heading", "indented code"),
        ("中文摘要\n# 标题\n第二行", "中文摘要"),
    ],
)
def test_summarize_body(body: str, expected: str) -> None:
    assert summarize_body(body) == expected


def test_summarize_body_rejects_non_string() -> None:
    with pytest.raises(ValueError, match="body"):
        summarize_body(None)  # type: ignore[arg-type]


def test_upsert_creates_page_with_frontmatter_and_provenance(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)

    page = wiki.upsert(
        "mt-moon",
        "Mt. Moon",
        "# Mt. Moon\n\nThe PokeCenter is at the WEST entrance.",
        source_notes=("note-20261203-abcdef",),
        source_events=["sess-1:evt_000001", "sess-1:evt_000002"],
    )

    assert isinstance(page, WikiPage)
    assert page.slug == "mt-moon"
    assert page.title == "Mt. Moon"
    assert page.body == "# Mt. Moon\n\nThe PokeCenter is at the WEST entrance."
    assert page.source_notes == ["note-20261203-abcdef"]
    assert page.source_events == ["sess-1:evt_000001", "sess-1:evt_000002"]
    assert page.updated_at.endswith("Z")

    raw = (store.wiki_dir / "mt-moon.md").read_text(encoding="utf-8")
    assert raw.startswith("---\nslug: mt-moon\ntitle: Mt. Moon\nupdated_at: ")
    assert "source_notes: [note-20261203-abcdef]\n" in raw
    assert "source_events: [sess-1:evt_000001, sess-1:evt_000002]\n" in raw
    assert raw.endswith("# Mt. Moon\n\nThe PokeCenter is at the WEST entrance.\n")

    assert wiki.get("mt-moon") == page
    assert wiki.list() == [page]


def test_upsert_replaces_existing_page_and_refreshes_updated_at(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    monkeypatch.setattr("mem.wiki.now_iso", lambda: "2026-12-03T00:00:00.000000Z")

    first = wiki.upsert(
        "mt-moon",
        "Mt. Moon",
        "East entrance (wrong).",
        source_notes=["note-20261203-000001"],
        source_events=["sess-1:evt_000001"],
    )
    monkeypatch.setattr("mem.wiki.now_iso", lambda: "2026-12-03T00:00:01.000000Z")

    second = wiki.upsert("mt-moon", "Mt. Moon Route", "West entrance (verified).")

    assert first.updated_at == "2026-12-03T00:00:00.000000Z"
    assert second.updated_at == "2026-12-03T00:00:01.000000Z"
    assert second.title == "Mt. Moon Route"
    assert second.body == "West entrance (verified)."
    assert second.source_notes == []
    assert second.source_events == []
    assert wiki.get("mt-moon") == second
    assert wiki.list() == [second]


def test_upsert_accepts_iterables_and_quoted_unicode_metadata(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    notes_gen = (f"note-20261203-{i:06d}" for i in range(2))

    page = wiki.upsert(
        "rules-db",
        '数据库规则: "west"',
        "中文正文\n\nSee [[mt-moon|月见山]].",
        source_notes=notes_gen,
        source_events=(f"sess-1:evt_{i:06d}" for i in (1, 3)),
    )

    assert page.source_notes == ["note-20261203-000000", "note-20261203-000001"]
    assert page.source_events == ["sess-1:evt_000001", "sess-1:evt_000003"]
    assert wiki.get("rules-db") == page
    assert wiki.get("rules-db").title == '数据库规则: "west"'


@pytest.mark.parametrize(
    "body",
    [
        "",
        "a\r\nb",
        "line1\r\nline2\rline3\nline4",
        "中文\r\n第二行\r第三行",
        "    def foo():\n        return 1\n\nExplanation.",
        "\n\nleading and trailing blank lines\n\n",
    ],
)
def test_page_body_round_trips_verbatim(tmp_path: Path, body: str) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)

    page = wiki.upsert("formatting", "Formatting", body)

    assert wiki.get("formatting") == page
    assert wiki.list() == [page]
    raw_bytes = (store.wiki_dir / "formatting.md").read_bytes()
    if body.strip("\n"):
        assert body.strip("\n").encode("utf-8") in raw_bytes


def test_get_missing_page_raises_key_error(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    with pytest.raises(KeyError, match="missing"):
        wiki.get("missing")


def test_delete_removes_page_and_missing_raises_key_error(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    wiki.upsert("alpha", "Alpha", "First page.")
    beta = wiki.upsert("beta", "Beta", "Second page.")

    assert wiki.delete("alpha") is None

    assert wiki.list() == [beta]
    with pytest.raises(KeyError, match="alpha"):
        wiki.get("alpha")
    assert "[[alpha|" not in read_index(store)
    assert "[[beta|Beta]]" in read_index(store)

    with pytest.raises(KeyError, match="alpha"):
        wiki.delete("alpha")


def test_list_sorts_alphabetically_by_slug_and_ignores_non_pages(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    slugs = ["zeta", "b", "a-b", "alpha-2", "a"]
    for slug in slugs:
        wiki.upsert(slug, slug.title(), f"Body of {slug}.")

    (store.wiki_dir / "nested.md").mkdir()
    (store.wiki_dir / "scratch.txt").write_text("ignore", encoding="utf-8")
    (store.wiki_dir / ".hidden.md").write_text("ignore", encoding="utf-8")
    (store.wiki_dir / "alias.md").symlink_to(store.wiki_dir / "b.md")

    assert [page.slug for page in wiki.list()] == ["a", "a-b", "alpha-2", "b", "zeta"]
    assert "[[nested|" not in read_index(store)
    assert "[[alias|" not in read_index(store)


def test_rebuild_index_on_empty_store(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)

    text = wiki.rebuild_index()

    assert text.startswith("# Wiki Index\n")
    assert "[[" not in text
    assert read_index(store) == text
    assert wiki.list() == []


def test_upsert_and_delete_keep_index_sorted_with_summaries_and_link_counts(
    tmp_path: Path,
) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)

    wiki.upsert("zeta", "Zeta", "Zeta summary.\nSee [[alpha]].")
    wiki.upsert(
        "alpha",
        "Alpha",
        "# Alpha\n\n## Details\n\nFirst real line with [[beta]] and [[zeta|Z]].\nSecond [[beta]].",
    )
    wiki.upsert("beta", "Beta", "# Beta\n\n")

    index = read_index(store)
    assert index == (
        "# Wiki Index\n"
        "\n"
        "- [[alpha|Alpha]] — First real line with [[beta]] and [[zeta|Z]]. (outbound links: 3)\n"
        "- [[beta|Beta]] (outbound links: 0)\n"
        "- [[zeta|Zeta]] — Zeta summary. (outbound links: 1)\n"
    )
    assert wiki.rebuild_index() == index

    wiki.upsert("alpha", "Alpha", "Updated summary with no links.")
    updated = read_index(store)
    assert "- [[alpha|Alpha]] — Updated summary with no links. (outbound links: 0)\n" in updated

    wiki.delete("zeta")
    after_delete = read_index(store)
    assert "[[zeta|" not in after_delete
    assert after_delete.index("[[alpha|") < after_delete.index("[[beta|")


@pytest.mark.parametrize(
    "bad_slug",
    [
        "index",
        "Index",
        "INDEX",
        "Upper",
        "has_underscore",
        "foo_bar",
        "..",
        ".",
        "../escape",
        "a/b",
        "a\\b",
        "",
        "-lead",
        "has space",
        "中文",
        "a\nb",
        None,
        123,
    ],
)
def test_invalid_and_reserved_slugs_rejected(tmp_path: Path, bad_slug: Any) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)

    with pytest.raises(ValueError):
        wiki.upsert(bad_slug, "Title", "Body")
    with pytest.raises(ValueError):
        wiki.get(bad_slug)
    with pytest.raises(ValueError):
        wiki.delete(bad_slug)
    with pytest.raises(ValueError):
        wiki.page_path(bad_slug)

    assert wiki.list() == []
    assert not (store.wiki_dir / "index.md").exists()


@pytest.mark.parametrize(
    ("field", "bad_value"),
    [
        ("title", ""),
        ("title", "   "),
        ("title", "multi\nline"),
        ("title", "multi\rline"),
        ("title", None),
        ("title", 123),
        ("body", None),
        ("body", 123),
        ("body", ["text"]),
        ("source_notes", "note-20261203-abcdef"),
        ("source_notes", ["ok", ""]),
        ("source_notes", [123]),
        ("source_notes", {"a": 1}),
        ("source_events", "sess:evt_000001"),
        ("source_events", ["sess:evt_000001", "  "]),
    ],
)
def test_upsert_rejects_invalid_fields_without_touching_disk(
    tmp_path: Path, field: str, bad_value: Any
) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    original = wiki.upsert("safe", "Safe", "Original body.", source_notes=["note-20261203-000001"])
    index_before = read_index(store)

    kwargs: dict[str, Any] = {
        "slug": "safe",
        "title": "Safe",
        "body": "New body.",
        "source_notes": (),
        "source_events": (),
    }
    kwargs[field] = bad_value

    with pytest.raises(ValueError):
        wiki.upsert(**kwargs)

    assert wiki.get("safe") == original
    assert read_index(store) == index_before
    assert [p.name for p in store.wiki_dir.iterdir()] == ["safe.md", "index.md"]


def test_read_page_rejects_corrupt_frontmatter_and_slug_mismatch(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    path = store.wiki_dir / "broken.md"

    atomic_write_text(path, "No frontmatter here.\n")
    with pytest.raises(ValueError, match="frontmatter"):
        wiki.get("broken")

    atomic_write_text(
        path,
        "---\nslug: other\ntitle: Broken\nupdated_at: 2026-12-03T00:00:00Z\n---\nBody\n",
    )
    with pytest.raises(ValueError, match="mismatch"):
        wiki.get("broken")

    atomic_write_text(path, "---\nslug: broken\ntitle: Broken\n---\nBody\n")
    with pytest.raises(ValueError, match="updated_at"):
        wiki.get("broken")

    atomic_write_text(
        path,
        "---\nslug: broken\ntitle: Broken\nupdated_at: 2026-12-03T00:00:00Z\nextra: 1\n---\nBody\n",
    )
    with pytest.raises(ValueError, match="unknown"):
        wiki.get("broken")

    path.write_bytes(b"\xff\xfe")
    with pytest.raises(ValueError, match="UTF-8"):
        wiki.get("broken")


def test_symlinked_pages_are_refused(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    outside = tmp_path / "outside.md"
    outside.write_text("outside", encoding="utf-8")
    link = store.wiki_dir / "linked.md"
    link.symlink_to(outside)

    with pytest.raises(ValueError, match="symlink"):
        wiki.get("linked")
    with pytest.raises(ValueError, match="symlink"):
        wiki.upsert("linked", "Linked", "Body")
    with pytest.raises(ValueError, match="symlink"):
        wiki.delete("linked")
    assert outside.read_text(encoding="utf-8") == "outside"


def test_graph_and_dangling_links(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    wiki.upsert(
        "alpha",
        "Alpha",
        "See [[beta]], [[beta|Beta again]], [[gamma]], [[missing]], [[missing|Lost]], "
        "[[Bad_Slug]], [[index]], and [[../escape]].",
    )
    wiki.upsert("beta", "Beta", "Back to [[alpha]] and [[beta]].")
    wiki.upsert("gamma", "Gamma", "No links here.")

    assert wiki.graph() == {
        "nodes": [
            {"slug": "alpha", "title": "Alpha"},
            {"slug": "beta", "title": "Beta"},
            {"slug": "gamma", "title": "Gamma"},
        ],
        "edges": [
            {"source": "alpha", "target": "beta"},
            {"source": "alpha", "target": "gamma"},
            {"source": "beta", "target": "alpha"},
            {"source": "beta", "target": "beta"},
        ],
    }
    assert wiki.dangling_links() == [
        {"source": "alpha", "target": "../escape"},
        {"source": "alpha", "target": "Bad_Slug"},
        {"source": "alpha", "target": "missing"},
    ]


def test_graph_and_dangling_links_on_empty_store(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    assert wiki.graph() == {"nodes": [], "edges": []}
    assert wiki.dangling_links() == []


def test_delete_turns_inbound_links_into_dangling(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    wiki.upsert("alpha", "Alpha", "See [[beta|Beta]].")
    wiki.upsert("beta", "Beta", "Exists.")

    assert wiki.dangling_links() == []
    wiki.delete("beta")
    assert wiki.dangling_links() == [{"source": "alpha", "target": "beta"}]
    assert wiki.graph() == {
        "nodes": [{"slug": "alpha", "title": "Alpha"}],
        "edges": [],
    }


def test_repair_links_rewrites_pages_and_memory_preserving_labels(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    cm = ContextManager(store)

    wiki.upsert("target", "Target", "Exists.")
    wiki.upsert(
        "page-a",
        "Page A",
        "See [[old]] and [[old|Old Label]] and [[old|a|b]] and [[old|]] "
        "and [[ target ]] and [[missing-other]].",
    )
    wiki.upsert("page-b", "Page B", "Also [[old]] here.")
    cm.write("# Memory Index\n- [[old|Old Pointer]] — summary\n- [[target]]\n")

    count = wiki.repair_links({"old": "target"})

    assert count == 6
    assert wiki.get("page-a").body == (
        "See [[target]] and [[target|Old Label]] and [[target|a|b]] and [[target|]] "
        "and [[ target ]] and [[missing-other]]."
    )
    assert wiki.get("page-b").body == "Also [[target]] here."
    assert cm.load() == "# Memory Index\n- [[target|Old Pointer]] — summary\n- [[target]]\n"
    assert wiki.dangling_links() == [{"source": "page-a", "target": "missing-other"}]

    index = read_index(store)
    assert "[[old" not in index
    assert "- [[page-a|Page A]] — See [[target]] and [[target|Old Label]]" in index
    assert "[[target]]" in index


def test_repair_links_ignores_valid_and_reserved_targets(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    cm = ContextManager(store)

    page = wiki.upsert("page-a", "Page A", "Valid [[target]] and [[index]].")
    wiki.upsert("target", "Target", "Exists.")
    cm.write("# Memory Index\n- [[target]]\n- [[index]]\n")

    assert wiki.repair_links({"target": "other", "index": "other"}) == 0
    assert wiki.get("page-a") == page
    assert cm.load() == "# Memory Index\n- [[target]]\n- [[index]]\n"


@pytest.mark.parametrize(
    "bad_mapping",
    [
        {"old": "Bad"},
        {"old": "has_underscore"},
        {"old": ".."},
        {"old": "index"},
        {"old": ""},
        {"": "target"},
        {"  ": "target"},
        {"a|b": "target"},
        {"a]b": "target"},
        {123: "target"},
        {"old": 123},
        None,
        [("old", "target")],
    ],
)
def test_repair_links_rejects_invalid_mappings_atomically(
    tmp_path: Path, bad_mapping: Any
) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    cm = ContextManager(store)
    wiki.upsert("target", "Target", "Exists.")
    wiki.upsert("page-a", "Page A", "See [[old]].")
    cm.write("# Memory Index\n- [[old]]\n")

    before = {
        path: path.read_bytes()
        for path in (store.wiki_dir / "page-a.md", store.wiki_dir / "index.md", store.memory_path)
    }

    with pytest.raises(ValueError):
        wiki.repair_links(bad_mapping)

    for path, content in before.items():
        assert path.read_bytes() == content


def test_repair_links_over_budget_memory_rejected_before_any_write(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    cm = ContextManager(store)

    wiki.upsert("page-a", "Page A", "See [[old]].")
    prefix = "# Memory Index\n- "
    suffix = "\n"
    padding = "x" * (25600 - len(prefix.encode("utf-8")) - len("[[old]]") - len(suffix))
    cm.write(f"{prefix}[[old]]{padding}{suffix}")
    before_memory = store.memory_path.read_bytes()
    before_page = (store.wiki_dir / "page-a.md").read_bytes()
    before_index = read_index(store)

    with pytest.raises(BudgetExceededError):
        wiki.repair_links({"old": "much-longer-target"})

    assert store.memory_path.read_bytes() == before_memory
    assert (store.wiki_dir / "page-a.md").read_bytes() == before_page
    assert read_index(store) == before_index


def test_bloat_check_empty_store(tmp_path: Path) -> None:
    wiki = make_wiki(tmp_path)
    assert wiki.bloat_check() == {
        "wiki_chars": 0,
        "source_chars": 0,
        "ratio": 0.0,
        "borges_warning": False,
    }


def test_bloat_check_below_min_source_chars_never_warns(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)

    transcripts.append("sess-1", "user", "message", "t" * 600)
    notes.create("n" * 399, "sess-1")
    wiki.upsert("huge-map", "Huge Map", "w" * 2000)

    result = wiki.bloat_check()
    assert result["source_chars"] == 999
    assert result["wiki_chars"] == 2000
    assert result["ratio"] == pytest.approx(2000 / 999)
    assert result["borges_warning"] is False


def test_bloat_check_exact_threshold_and_trigger(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)

    transcripts.append("sess-1", "assistant", "message", "t" * 600)
    stale = notes.create("n" * 400, "sess-1", status="stale")
    assert stale.status == "stale"

    wiki.upsert("map", "Map", "w" * 800)
    at_boundary = wiki.bloat_check()
    assert at_boundary == {
        "wiki_chars": 800,
        "source_chars": 1000,
        "ratio": 0.8,
        "borges_warning": False,
    }

    wiki.upsert("extra", "Extra", "w")
    over = wiki.bloat_check()
    assert over["wiki_chars"] == 801
    assert over["source_chars"] == 1000
    assert over["ratio"] == pytest.approx(0.801)
    assert over["borges_warning"] is True

    assert (store.wiki_dir / "index.md").stat().st_size > 0
    assert wiki.bloat_check()["wiki_chars"] == 801


def test_bloat_check_respects_custom_config_ratio(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    wiki = WikiStore(store)
    notes = NoteStore(store)

    notes.create("n" * 1000, "sess-1")
    wiki.upsert("map", "Map", "w" * 600)
    assert wiki.bloat_check()["borges_warning"] is False

    store.write_config(MemConfig(borges_ratio_warn=0.5))
    result = wiki.bloat_check()
    assert result["ratio"] == 0.6
    assert result["borges_warning"] is True


def test_end_to_end_notes_transcripts_wiki_and_context_flow(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)
    cm = ContextManager(store)

    event = transcripts.append(
        "sess-1", "user", "message", "Correction: PokeCenter is at the west entrance of Mt. Moon."
    )
    note = notes.create(
        "PokeCenter is at the west entrance of Mt. Moon.",
        "sess-1",
        source_events=[f"sess-1:{event.id}"],
        tags=["mt-moon"],
        status="verified",
    )
    wiki.upsert(
        "mt-moon",
        "Mt. Moon",
        "# Mt. Moon\n\nPokeCenter is at the WEST entrance. See [[route-3]].",
        source_notes=[note.id],
        source_events=[f"sess-1:{event.id}"],
    )
    wiki.upsert(
        "route-3",
        "Route 3",
        "Connects to Mt. Moon via [[mt-moon|Mt. Moon]].",
        source_notes=[note.id],
    )
    cm.write("# Memory Index\n- [[mt-moon]] — PokeCenter is at the WEST entrance.\n")

    assert wiki.dangling_links() == []
    assert cm.broken_links() == []
    assert wiki.bloat_check()["borges_warning"] is False

    wiki.delete("route-3")
    assert wiki.dangling_links() == [{"source": "mt-moon", "target": "route-3"}]
    assert wiki.repair_links({"route-3": "mt-moon"}) == 1
    assert wiki.dangling_links() == []
    assert cm.broken_links() == []
