from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

from mem.capture import SessionCapture
from mem.config import MemConfig
from mem.context import BudgetExceededError, ContextManager, extract_links
from mem.dream_audit import audit_notes
from mem.dream_consolidate import consolidate_wiki
from mem.dream_curate import (
    CurateResult,
    curate_context,
    deterministic_curate,
    score_candidate,
)
from mem.llm import DreamerError, ScriptedDreamer
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore


def make_stores(root: Path) -> tuple[MemStore, TranscriptStore, NoteStore, WikiStore]:
    store = MemStore(root)
    return store, TranscriptStore(store), NoteStore(store), WikiStore(store)


def snapshot_tree(store: MemStore) -> dict[str, str]:
    return {
        str(path.relative_to(store.mem_dir)): path.read_text(encoding="utf-8")
        for path in sorted(store.mem_dir.rglob("*.md"))
        if path.is_file()
    }


def test_score_candidate_weights_verification_usage_recency_and_citations() -> None:
    base = {
        "kind": "note",
        "status": "unverified",
        "use_count": 0,
        "source_events": [],
        "updated_at": "2026-12-03T12:00:00Z",
    }
    ref_time = datetime.fromisoformat("2026-12-03T12:00:00+00:00")
    plain = score_candidate(base, reference_time=ref_time)
    verified = score_candidate({**base, "status": "verified"}, reference_time=ref_time)
    used = score_candidate({**base, "use_count": 2}, reference_time=ref_time)
    cited = score_candidate(
        {**base, "source_events": ["s:e1", "s:e2"]}, reference_time=ref_time
    )
    older = score_candidate(
        {**base, "updated_at": "2026-11-03T12:00:00Z"}, reference_time=ref_time
    )

    assert verified > plain + 90
    assert used > plain + 15
    assert cited > plain + 3
    assert plain > older


def test_curate_scores_candidates_and_sends_budget_and_wiki(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt1 = transcripts.append("sess-1", "user", "message", "Rule one")
    evt2 = transcripts.append("sess-1", "user", "feedback", "Confirmed")
    low = notes.create("Unverified guess", "sess-1")
    high = notes.create(
        "Verified database rule",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}", f"sess-1:{evt2.id}"],
        tags=["db"],
        status="verified",
    )
    for _ in range(3):
        notes.update(high.id, increment_use=True)
    notes.create("Obsolete stale note", "sess-1", status="stale")
    wiki.upsert("db", "Database", "# Database\n\nVerified database rule summary.")

    captured: dict[str, Any] = {}

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        captured.update(payload)
        return {
            "memory_md": payload["current_memory_md"],
            "promoted": [],
            "demoted": [],
        }

    result = curate_context(store, ScriptedDreamer(handlers={"curate": handler}))

    assert result.candidates == 3
    assert result.usage is not None and result.usage.within_budget
    assert captured["budget"] == {"max_context_lines": 200, "max_context_bytes": 25600}
    assert captured["current_memory_md"] == "# Memory Index\n"
    assert "instructions" in captured
    candidates = captured["candidates"]
    ids = [item["id"] for item in candidates]
    assert low.id in ids
    assert high.id in ids
    assert "wiki:db" in ids
    assert all(item["status"] != "stale" for item in candidates)
    scores = [item["score"] for item in candidates]
    assert scores == sorted(scores, reverse=True)
    by_id = {item["id"]: item for item in candidates}
    assert by_id[high.id]["use_count"] == 3
    assert by_id[high.id]["citation_count"] == 2
    assert by_id[high.id]["score"] > by_id[low.id]["score"]
    assert by_id["wiki:db"]["score"] > by_id[low.id]["score"]


def test_default_curate_promotes_verified_rules_and_demotes_unverified(
    tmp_path: Path,
) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "user", "feedback", "Confirmed")
    verified = [
        notes.create(
            f"Verified rule {i}: always check index before query",
            "sess-1",
            source_events=[f"sess-1:{evt.id}"],
            tags=["db"],
            status="verified",
        )
        for i in range(4)
    ]
    unverified = [
        notes.create(
            f"Unverified detail {i} about database internals",
            "sess-1",
            tags=["db" if i % 2 == 0 else "noise"],
        )
        for i in range(6)
    ]

    result = curate_context(store, ScriptedDreamer())

    memory = ContextManager(store).load()
    assert memory == result.memory_md
    assert memory.startswith("# Memory Index\n\n## Rules\n")
    assert "## Wiki\n" in memory
    for note in verified:
        assert f"- {note.body} ({note.id}, sess-1:{evt.id})" in memory
    assert "- [[db]] — " in memory
    assert "- [[noise]] — " in memory
    for note in unverified:
        assert f"- {note.body} (" not in memory
        assert notes.get(note.id).status == "stale"

    db_page = wiki.get("db")
    assert set(db_page.source_notes) == {note.id for note in unverified if note.tags == ["db"]}
    for note in unverified:
        page = wiki.get("db") if note.tags == ["db"] else wiki.get("noise")
        assert note.body in page.body
    assert set(result.demoted) == {note.id for note in unverified}
    assert len(result.demoted) == len(unverified)
    assert ContextManager(store).broken_links() == []
    assert wiki.dangling_links() == []


def test_default_curate_300_plus_notes_stays_within_default_budget(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    verified_notes = []
    for i in range(60):
        body = (
            f"Verified rule {i:02d}: check query plan before execution\n"
            f"Evidence line {i}: keep joins indexed and bounded."
        )
        verified_notes.append(
            notes.create(
                body,
                "sess-1",
                source_events=[f"sess-1:evt_{(i % 5) + 1:06d}"],
                tags=["rules"],
                status="verified",
            )
        )
    for i in range(5):
        transcripts.append("sess-1", "assistant", "message", f"Evidence {i}")

    all_bodies: list[str] = []
    for i in range(300):
        tag = f"topic-{i % 25}"
        verbose = (
            f"Verbose observation {i} with extra context "
            + ("数据库索引与查询优化细节。" if i % 3 == 0 else "additional noisy detail " * 12)
        ).strip()
        all_bodies.append(verbose)
        notes.create(verbose, "sess-2", tags=[tag])

    result = curate_context(store, ScriptedDreamer())

    assert result.candidates == 360
    usage = ContextManager(store).measure(result.memory_md)
    assert usage.within_budget
    assert usage.lines <= 200
    assert usage.bytes <= 25600
    assert result.usage == usage
    loaded = ContextManager(store).load()
    assert loaded == result.memory_md
    assert "- [[topic-0]] — " in loaded
    assert "Verified rule 00" in loaded

    wiki_text = "\n".join(page.body for page in wiki.list())
    for body in all_bodies:
        assert body in wiki_text
    for note in verified_notes[:5]:
        collapsed = " ".join(note.body.split())
        assert collapsed in loaded
    assert ContextManager(store).broken_links() == []
    assert wiki.dangling_links() == []


def test_default_curate_300_long_notes_demotes_overflow_under_tight_budget(
    tmp_path: Path,
) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    store.write_config(MemConfig(max_context_lines=50, max_context_bytes=4000))
    bodies = [
        f"Long verified rule {i:03d}: " + ("x" * 260) + f" tail-{i}"
        for i in range(320)
    ]
    for i, body in enumerate(bodies):
        notes.create(body, "sess-1", tags=[f"group-{i % 8}"], status="verified")

    result = curate_context(store, ScriptedDreamer())

    usage = ContextManager(store).measure(result.memory_md)
    assert usage.lines <= 50
    assert usage.bytes <= 4000
    assert usage.within_budget
    assert len(result.demoted) > 0
    assert "([[group-0]])" in result.memory_md
    wiki_text = "\n".join(page.body for page in wiki.list())
    for body in bodies:
        assert body in wiki_text
    assert ContextManager(store).broken_links() == []


@pytest.mark.parametrize(
    ("max_lines", "max_bytes"),
    [(2, 20), (1, 10), (1, 15), (3, 40)],
)
def test_tiny_custom_budgets_never_exceeded(
    tmp_path: Path, max_lines: int, max_bytes: int
) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    store.write_config(MemConfig(max_context_lines=max_lines, max_context_bytes=max_bytes))
    for i in range(20):
        notes.create(f"Rule {i}", "sess-1", status="verified")

    result = curate_context(store, ScriptedDreamer())
    usage = ContextManager(store).measure(result.memory_md)
    assert usage.within_budget
    assert usage.lines <= max_lines
    assert usage.bytes <= max_bytes
    if max_bytes < len(b"# Memory Index\n"):
        assert result.memory_md == ""


@pytest.mark.parametrize(
    "memory_md",
    [
        "# Memory Index\n" + "".join(f"- line {i}\n" for i in range(200)),
        "# Memory Index\n" + ("a" * 25600),
        "# Memory Index\n" + ("汉" * 9000),
    ],
    ids=["201-lines", "25614-bytes", "multibyte-27014-bytes"],
)
def test_external_over_budget_memory_md_rejected_without_write(
    tmp_path: Path, memory_md: str
) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    notes.create("Some active note", "sess-1", status="verified")
    original = "# Memory Index\n\n- keep existing\n"
    ContextManager(store).write(original)

    dreamer = ScriptedDreamer(
        handlers={"curate": lambda payload: {"memory_md": memory_md}}
    )
    with pytest.raises(BudgetExceededError) as excinfo:
        curate_context(store, dreamer)

    assert excinfo.value.usage.within_budget is False
    assert ContextManager(store).load() == original


@pytest.mark.parametrize(
    "memory_md",
    [
        "# Memory Index\n\n- [[missing]] — dangling\n",
        "# Memory Index\n\n- [[../escape]] — traversal\n",
        "# Memory Index\n\n- [[Bad_Slug|Label]] — invalid\n",
    ],
    ids=["missing-slug", "traversal", "invalid-slug"],
)
def test_external_dangling_links_rejected_without_write(
    tmp_path: Path, memory_md: str
) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    notes.create("Some active note", "sess-1", status="verified")
    original = "# Memory Index\n\n- keep existing\n"
    ContextManager(store).write(original)
    before = snapshot_tree(store)

    dreamer = ScriptedDreamer(
        handlers={"curate": lambda payload: {"memory_md": memory_md}}
    )
    with pytest.raises(DreamerError, match="dangling"):
        curate_context(store, dreamer)

    assert ContextManager(store).load() == original
    assert snapshot_tree(store) == before


def test_external_curator_can_link_to_newly_proposed_wiki_page(tmp_path: Path) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create("Detailed demoted content", "sess-1", tags=["new-topic"])

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "memory_md": "# Memory Index\n\n## Wiki\n- [[new-topic]] — Detailed summary\n",
            "promoted": ["wiki:new-topic"],
            "demoted": [note.id],
            "wiki_pages": [
                {
                    "slug": "new-topic",
                    "title": "New Topic",
                    "body": f"# New Topic\n\n{note.body} ({note.id})",
                    "source_notes": [note.id],
                    "source_events": [],
                }
            ],
        }

    result = curate_context(store, ScriptedDreamer(handlers={"curate": handler}))

    assert result.wiki_upserted == ["new-topic"]
    assert result.demoted == [note.id]
    assert notes.get(note.id).status == "stale"
    assert wiki.get("new-topic").source_notes == [note.id]
    assert ContextManager(store).load() == result.memory_md
    assert ContextManager(store).broken_links() == []


def test_external_unrepresented_demotion_rejected(tmp_path: Path) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    note = notes.create("Important detail", "sess-1", tags=["topic"])
    original = "# Memory Index\n\n- keep\n"
    ContextManager(store).write(original)

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "memory_md": "# Memory Index\n",
            "promoted": [],
            "demoted": [note.id],
        }

    with pytest.raises(DreamerError, match="not represented"):
        curate_context(store, ScriptedDreamer(handlers={"curate": handler}))

    assert ContextManager(store).load() == original
    assert notes.get(note.id).status == "unverified"


@pytest.mark.parametrize(
    "response",
    [
        {},
        {"memory_md": None},
        {"memory_md": 42},
        {"memory_md": "# Memory Index\n", "promoted": "all"},
        {"memory_md": "# Memory Index\n", "demoted": ["note-does-not-exist"]},
    ],
)
def test_malformed_external_curate_responses_rejected(
    tmp_path: Path, response: dict[str, Any]
) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    notes.create("Active note", "sess-1", status="verified")
    original = "# Memory Index\n"
    before = snapshot_tree(store)

    with pytest.raises(DreamerError):
        curate_context(store, ScriptedDreamer(handlers={"curate": lambda p: response}))

    assert ContextManager(store).load() == original
    assert snapshot_tree(store) == before


def test_full_pipeline_surfaces_corrected_mt_moon_route_in_session_start(
    tmp_path: Path,
) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt = transcripts.append(
        "sess-1",
        "assistant",
        "message",
        "Walking out of PokeCenter at the WEST entrance of Mt. Moon",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "Ground truth west exit",
            }
        },
    )
    note = notes.create(
        "PokeCenter is on the east side",
        "sess-1",
        source_events=[f"sess-1:{evt.id}"],
        tags=["mt-moon"],
    )

    dreamer = ScriptedDreamer()
    audit = audit_notes(store, dreamer)
    assert audit.corrected == 1
    consolidate = consolidate_wiki(store, dreamer)
    assert consolidate.slugs == ["mt-moon"]
    curate = curate_context(store, dreamer)

    assert notes.get(note.id).status == "stale"
    assert "west side" in wiki.get("mt-moon").body
    assert "east side" not in curate.memory_md
    assert "west side" in curate.memory_md
    assert "- [[mt-moon]] — " in curate.memory_md
    assert extract_links(curate.memory_md) == ["mt-moon"]

    bundle = SessionCapture(store).session_start()
    assert bundle["warnings"] == []
    assert bundle["memory_md"] == curate.memory_md
    assert "west side" in bundle["memory_md"]
    assert "east side" not in bundle["memory_md"]


def test_repeated_curation_is_deterministic_and_idempotent(tmp_path: Path) -> None:
    store, _, notes, _ = make_stores(tmp_path)
    for i in range(30):
        notes.create(
            f"Rule {i}: deterministic behavior",
            "sess-1",
            tags=[f"tag-{i % 4}"],
            status="verified" if i % 2 == 0 else "unverified",
        )

    dreamer = ScriptedDreamer()
    first = curate_context(store, dreamer)
    second = curate_context(store, dreamer)

    assert first.memory_md == second.memory_md
    assert first.promoted == second.promoted
    assert second.demoted == []
    assert second.wiki_upserted == []


def test_empty_store_preserves_current_memory(tmp_path: Path) -> None:
    store, _, _, _ = make_stores(tmp_path)
    result = curate_context(store, ScriptedDreamer())
    assert result == CurateResult(
        candidates=0,
        promoted=[],
        demoted=[],
        wiki_upserted=[],
        memory_md="# Memory Index\n",
        usage=ContextManager(store).measure("# Memory Index\n"),
    )
    assert deterministic_curate({}) == {
        "memory_md": "",
        "promoted": [],
        "demoted": [],
    }


def test_high_use_wiki_pages_ranked_first_under_tight_budget(tmp_path: Path) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    store.write_config(MemConfig(max_context_lines=25, max_context_bytes=25600))
    for i in range(40):
        note = notes.create(
            f"Rule for topic-{i:02d}",
            "sess-1",
            tags=[f"topic-{i:02d}"],
            status="verified",
        )
        for _ in range(i):
            notes.update(note.id, increment_use=True)

    dreamer = ScriptedDreamer()
    consolidated = consolidate_wiki(store, dreamer)
    assert consolidated.notes_archived == 40
    assert len(wiki.list()) == 40

    result = curate_context(store, dreamer)

    assert result.usage is not None and result.usage.within_budget
    assert result.usage.lines == 25
    promoted_slugs = [item.removeprefix("wiki:") for item in result.promoted]
    expected_slugs = [f"topic-{i:02d}" for i in range(39, 17, -1)]
    assert promoted_slugs == expected_slugs
    for slug in expected_slugs:
        assert f"- [[{slug}]] — " in result.memory_md
    for i in range(18):
        assert f"[[topic-{i:02d}]]" not in result.memory_md


def test_updated_wiki_page_keeps_archived_source_note_scores(tmp_path: Path) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    store.write_config(MemConfig(max_context_lines=4, max_context_bytes=25600))
    high = notes.create("High value rule", "sess-1", status="stale")
    for _ in range(10):
        notes.update(high.id, increment_use=True)
    low = notes.create("Low value rule", "sess-1", status="stale")

    wiki.upsert("beta", "Beta", "# Beta\n\nBeta summary.", source_notes=[low.id])
    wiki.upsert("alpha", "Alpha", "# Alpha\n\nAlpha summary.", source_notes=[high.id])
    extra = notes.create("Extra alpha detail", "sess-1", tags=["alpha"])

    result = curate_context(store, ScriptedDreamer())

    assert result.wiki_upserted == ["alpha"]
    assert "[[alpha]]" in result.memory_md
    assert "[[beta]]" not in result.memory_md
    assert result.promoted == ["wiki:alpha"]

    direct = deterministic_curate(
        {
            "budget": {"max_context_lines": 10, "max_context_bytes": 25600},
            "all_notes": [
                {"id": high.id, "status": "stale", "use_count": 10, "source_events": []},
                {"id": low.id, "status": "stale", "use_count": 0, "source_events": []},
            ],
            "candidates": [
                {
                    "id": extra.id,
                    "kind": "note",
                    "status": "unverified",
                    "body": "Extra alpha detail",
                    "tags": ["alpha"],
                    "score": 5.0,
                }
            ],
            "wiki_pages": [
                {
                    "slug": "alpha",
                    "title": "Alpha",
                    "body": "# Alpha\n\nAlpha summary.",
                    "source_notes": [high.id],
                    "source_events": [],
                    "updated_at": "2026-12-01T00:00:00Z",
                }
            ],
        }
    )
    assert direct["wiki_pages"][0]["updated_at"] == "2026-12-01T00:00:00Z"


def test_external_curator_rejects_dangling_links_in_proposed_wiki_pages(
    tmp_path: Path,
) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create("Detailed content", "sess-1", tags=["new-page"])
    original = "# Memory Index\n\n- keep\n"
    ContextManager(store).write(original)
    before = snapshot_tree(store)

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "memory_md": "# Memory Index\n\n- [[new-page]] — Valid pointer to new page\n",
            "promoted": ["wiki:new-page"],
            "demoted": [note.id],
            "wiki_pages": [
                {
                    "slug": "new-page",
                    "title": "New Page",
                    "body": f"# New Page\n\n{note.body} ({note.id}). See [[ghost-page]].",
                    "source_notes": [note.id],
                    "source_events": [],
                }
            ],
        }

    with pytest.raises(DreamerError, match="ghost-page"):
        curate_context(store, ScriptedDreamer(handlers={"curate": handler}))

    assert wiki.list() == []
    assert notes.get(note.id).status == "unverified"
    assert snapshot_tree(store) == before
