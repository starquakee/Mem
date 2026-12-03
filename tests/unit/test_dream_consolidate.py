from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from mem.config import MemConfig
from mem.context import BudgetExceededError, ContextManager
from mem.dream_consolidate import (
    ConsolidateResult,
    ConsolidateValidationError,
    consolidate_wiki,
    deterministic_consolidate,
    tag_to_slug,
)
from mem.llm import ScriptedDreamer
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


def test_tag_to_slug_sanitizes_and_falls_back() -> None:
    assert tag_to_slug("Mt. Moon") == "mt-moon"
    assert tag_to_slug("hello_world") == "hello-world"
    assert tag_to_slug("--Already-Slug--") == "already-slug"
    assert tag_to_slug("index") == "index-topic"
    assert tag_to_slug("123") == "123"
    assert tag_to_slug("") == "general"
    assert tag_to_slug("!!!") == "general"
    assert tag_to_slug("路线") == "general"
    assert tag_to_slug(None) == "general"


def test_consolidate_sends_only_active_notes_and_existing_wiki_pages(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "assistant", "message", "West entrance confirmed")
    verified = notes.create(
        "PokeCenter is west",
        "sess-1",
        source_events=[f"sess-1:{evt.id}"],
        tags=["route"],
        status="verified",
    )
    unverified = notes.create("Ledge blocks return", "sess-1", tags=["route"])
    notes.create("Old east rumor", "sess-1", status="stale")
    wiki.upsert("existing", "Existing", "# Existing\n\nPrior page.", source_notes=[verified.id])

    captured: dict[str, Any] = {}

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        captured.update(payload)
        return {"pages": [], "archive_notes": [], "link_repairs": []}

    result = consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": handler}))

    assert result == ConsolidateResult(
        checked=2, pages_upserted=0, notes_archived=0, links_repaired=0
    )
    assert result.to_dict() == {
        "checked": 2,
        "pages_upserted": 0,
        "notes_archived": 0,
        "links_repaired": 0,
        "slugs": [],
        "archived": [],
        "items": [],
    }
    assert "instructions" in captured
    assert [item["id"] for item in captured["notes"]] == sorted([verified.id, unverified.id])
    by_id = {item["id"]: item for item in captured["notes"]}
    assert by_id[verified.id]["resolved_events"][0]["content"] == "West entrance confirmed"
    assert by_id[verified.id]["resolved_events"][0]["resolved"] is True
    assert [page["slug"] for page in captured["wiki_pages"]] == ["existing"]
    assert captured["dangling_links"] == []


def test_default_consolidation_groups_by_primary_tag_and_archives(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt1 = transcripts.append("sess-1", "assistant", "message", "Walking west")
    evt2 = transcripts.append("sess-1", "tool", "tool_result", "Ledge blocked")

    moon = notes.create(
        "PokeCenter is on the west side",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}"],
        tags=["Mt. Moon"],
        status="verified",
    )
    untagged = notes.create("General observation", "sess-1")
    symbol_tag = notes.create("Symbol tagged note", "sess-1", tags=["!!!"])
    cjk_tag = notes.create("中文标签笔记", "sess-1", tags=["路线"])
    reserved = notes.create("Index tag note", "sess-1", tags=["index"])
    routed = notes.create(
        "One-way ledge blocks return",
        "sess-1",
        source_events=[f"sess-1:{evt2.id}"],
        tags=["route"],
    )

    result = consolidate_wiki(store, ScriptedDreamer())

    assert result.checked == 6
    assert result.pages_upserted == 4
    assert result.notes_archived == 6
    assert result.slugs == ["general", "index-topic", "mt-moon", "route"]
    assert set(result.archived) == {
        moon.id,
        untagged.id,
        symbol_tag.id,
        cjk_tag.id,
        reserved.id,
        routed.id,
    }
    assert len(result.items) == 10

    moon_page = wiki.get("mt-moon")
    assert moon_page.title == "Mt Moon"
    assert "PokeCenter is on the west side" in moon_page.body
    assert moon.id in moon_page.body
    assert f"sess-1:{evt1.id}" in moon_page.body
    assert moon_page.source_notes == [moon.id]
    assert moon_page.source_events == [f"sess-1:{evt1.id}"]

    general_page = wiki.get("general")
    assert set(general_page.source_notes) == {untagged.id, symbol_tag.id, cjk_tag.id}
    assert "中文标签笔记" in general_page.body
    assert wiki.get("index-topic").source_notes == [reserved.id]
    assert wiki.get("route").source_notes == [routed.id]

    for note_id in result.archived:
        assert notes.get(note_id).status == "stale"
    assert notes.list(status="verified") == []
    assert wiki.dangling_links() == []
    assert "[[mt-moon|Mt Moon]]" in (store.wiki_dir / "index.md").read_text(encoding="utf-8")

    second = consolidate_wiki(store, ScriptedDreamer())
    assert second.checked == 0
    assert second.pages_upserted == 0
    assert second.notes_archived == 0


def test_default_consolidation_links_co_tagged_and_co_cited_pages(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt1 = transcripts.append("sess-1", "assistant", "message", "Shared evidence")
    evt2 = transcripts.append("sess-1", "assistant", "message", "Other evidence")

    notes.create(
        "Route via west entrance",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}"],
        tags=["route", "mt-moon", "missing-topic"],
    )
    notes.create(
        "Moon has one-way ledges",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}", f"sess-1:{evt2.id}"],
        tags=["mt-moon"],
    )
    notes.create(
        "Potion heals 20 HP",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}"],
        tags=["items"],
    )
    notes.create("Unrelated note", "sess-1", tags=["misc"])

    consolidate_wiki(store, ScriptedDreamer())

    route_body = wiki.get("route").body
    moon_body = wiki.get("mt-moon").body
    items_body = wiki.get("items").body
    assert "[[mt-moon]]" in route_body
    assert "[[items]]" in route_body
    assert "[[route]]" in moon_body
    assert "[[items]]" in moon_body
    assert "[[mt-moon]]" in items_body
    assert "Related:" not in wiki.get("misc").body

    all_bodies = "\n".join(page.body for page in wiki.list())
    assert "missing-topic" not in all_bodies
    assert wiki.dangling_links() == []
    assert wiki.graph()["edges"] == [
        {"source": "items", "target": "mt-moon"},
        {"source": "items", "target": "route"},
        {"source": "mt-moon", "target": "items"},
        {"source": "mt-moon", "target": "route"},
        {"source": "route", "target": "items"},
        {"source": "route", "target": "mt-moon"},
    ]


def test_default_consolidation_merges_into_existing_page_preserving_content(
    tmp_path: Path,
) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "user", "feedback", "Verified west route")
    notes.create(
        "Earlier archived route tip",
        "sess-1",
        source_events=[f"sess-1:{evt.id}"],
        status="stale",
        note_id="note-20260101-aaaaaa",
    )
    wiki.upsert(
        "route",
        "Travel Routes",
        "# Travel Routes\n\nExisting manual guidance.\n\nRelated: [[items]]",
        source_notes=["note-20260101-aaaaaa"],
        source_events=[f"sess-1:{evt.id}"],
    )
    new_note = notes.create(
        "Mt. Moon PokeCenter is west",
        "sess-1",
        source_events=[f"sess-1:{evt.id}"],
        tags=["route", "items"],
        status="verified",
    )
    notes.create("Bring potions", "sess-1", tags=["items"])

    consolidate_wiki(store, ScriptedDreamer())

    page = wiki.get("route")
    assert page.title == "Travel Routes"
    assert "Existing manual guidance." in page.body
    assert "Mt. Moon PokeCenter is west" in page.body
    assert page.source_notes == ["note-20260101-aaaaaa", new_note.id]
    assert page.source_events == [f"sess-1:{evt.id}"]
    assert "[[items]]" in page.body
    assert page.body.count("Related:") == 1
    assert wiki.dangling_links() == []


def test_llm_summary_page_allows_archival_when_content_represented(tmp_path: Path) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create(
        "Always verify the Mt. Moon PokeCenter west entrance before crossing the one-way ledge",
        "sess-1",
        tags=["route"],
        status="verified",
    )

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": (
                        "# Route\n\nVerify Mt. Moon PokeCenter west entrance "
                        "before crossing one-way ledge."
                    ),
                    "source_notes": [note.id],
                    "source_events": [],
                }
            ],
            "archive_notes": [note.id],
            "link_repairs": [],
        }

    result = consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": handler}))
    assert result.notes_archived == 1
    assert notes.get(note.id).status == "stale"
    assert wiki.get("route").source_notes == [note.id]


@pytest.mark.parametrize(
    "response",
    [
        {"pages": [], "archive_notes": ["__NOTE_ID__"], "link_repairs": []},
        {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": "# Route\n\nSome summary.",
                    "source_notes": [],
                    "source_events": [],
                }
            ],
            "archive_notes": ["__NOTE_ID__"],
            "link_repairs": [],
        },
        {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": "# Route\n\nCompletely unrelated cooking recipe with pasta.",
                    "source_notes": ["__NOTE_ID__"],
                    "source_events": [],
                }
            ],
            "archive_notes": ["__NOTE_ID__"],
            "link_repairs": [],
        },
    ],
    ids=["no-page", "uncited-page", "unrepresented-content"],
)
def test_archive_rejected_unless_cited_and_represented(
    tmp_path: Path, response: dict[str, Any]
) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create(
        "PokeCenter is on the west side of Mt. Moon",
        "sess-1",
        tags=["route"],
        status="verified",
    )
    before = snapshot_tree(store)
    payload = {
        **response,
        "pages": [
            {**page, "source_notes": [note.id]} for page in response["pages"]
        ],
        "archive_notes": [note.id],
    }

    with pytest.raises(ConsolidateValidationError) as excinfo:
        consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": lambda p: payload}))

    assert excinfo.value.errors[0]["code"] in {"unrepresented_note", "unrepresented_content"}
    assert excinfo.value.to_dict()["error"] == "consolidate_validation_failed"
    assert notes.get(note.id).status == "verified"
    assert wiki.list() == []
    assert snapshot_tree(store) == before


@pytest.mark.parametrize(
    ("pages", "code"),
    [
        ([{"slug": "Bad_Slug", "title": "Bad", "body": "text"}], "invalid_slug"),
        ([{"slug": "index", "title": "Index", "body": "text"}], "invalid_slug"),
        ([{"slug": "../escape", "title": "Bad", "body": "text"}], "invalid_slug"),
        ([{"slug": "ok", "title": "Multi\nline", "body": "text"}], "invalid_title"),
        ([{"slug": "ok", "title": "OK", "body": "   "}], "invalid_body"),
        (
            [
                {"slug": "dup", "title": "One", "body": "a"},
                {"slug": "dup", "title": "Two", "body": "b"},
            ],
            "duplicate_slug",
        ),
        (
            [{"slug": "ok", "title": "OK", "body": "a", "source_notes": ["note-missing"]}],
            "unknown_note",
        ),
        (
            [
                {
                    "slug": "ok",
                    "title": "OK",
                    "body": "a",
                    "source_events": ["sess-1:evt_999999"],
                }
            ],
            "unknown_event",
        ),
        ([{"slug": "ok", "title": "OK", "body": "See [[ghost]]"}], "dangling_link"),
    ],
    ids=[
        "uppercase-slug",
        "reserved-index",
        "traversal-slug",
        "multiline-title",
        "empty-body",
        "duplicate-slug",
        "unknown-note",
        "hallucinated-event",
        "dangling-link",
    ],
)
def test_invalid_pages_fail_atomically(
    tmp_path: Path, pages: list[dict[str, Any]], code: str
) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create("Valid active note", "sess-1", tags=["ok"], status="verified")
    before = snapshot_tree(store)
    response = {"pages": pages, "archive_notes": [note.id], "link_repairs": []}

    with pytest.raises(ConsolidateValidationError) as excinfo:
        consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": lambda p: response}))

    assert any(error["code"] == code for error in excinfo.value.errors)
    assert notes.get(note.id).status == "verified"
    assert wiki.list() == []
    assert snapshot_tree(store) == before


def test_link_repairs_rewrite_wiki_and_memory_md_preserving_labels(tmp_path: Path) -> None:
    store, transcripts, notes, wiki = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "assistant", "message", "West side route")
    wiki.upsert("mt-moon", "Mt. Moon", "# Mt. Moon\n\nWest entrance.")
    wiki.upsert("guide", "Guide", "# Guide\n\nSee [[mt-moon-old|Moon Guide]] and [[mt-moon-old]].")
    ContextManager(store).write("# Memory Index\n\n- [[mt-moon-old]]\n")
    note = notes.create("West route", "sess-1", source_events=[f"sess-1:{evt.id}"], tags=["route"])

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": f"# Route\n\nWest route ({note.id}, sess-1:{evt.id}).",
                    "source_notes": [note.id],
                    "source_events": [f"sess-1:{evt.id}"],
                }
            ],
            "archive_notes": [note.id],
            "link_repairs": [{"from": "mt-moon-old", "to": "mt-moon"}],
        }

    result = consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": handler}))

    assert result.pages_upserted == 1
    assert result.links_repaired == 3
    assert result.notes_archived == 1
    guide_body = wiki.get("guide").body
    assert "[[mt-moon|Moon Guide]]" in guide_body
    assert "[[mt-moon]]" in guide_body
    assert "mt-moon-old" not in guide_body
    assert ContextManager(store).load() == "# Memory Index\n\n- [[mt-moon]]\n"
    assert wiki.dangling_links() == []
    assert ContextManager(store).broken_links() == []


def test_proposed_page_link_can_be_repaired_in_same_batch(tmp_path: Path) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    note = notes.create("Route detail", "sess-1", tags=["route"])

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": f"# Route\n\nRoute detail ({note.id}). See [[old-target]].",
                    "source_notes": [note.id],
                    "source_events": [],
                },
                {
                    "slug": "new-target",
                    "title": "New Target",
                    "body": "# New Target\n\nDestination page.",
                    "source_notes": [],
                    "source_events": [],
                },
            ],
            "archive_notes": [note.id],
            "link_repairs": {"old-target": "new-target"},
        }

    result = consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": handler}))
    assert result.links_repaired == 1
    assert "[[new-target]]" in wiki.get("route").body
    assert wiki.dangling_links() == []


def test_link_repair_to_missing_target_rejected(tmp_path: Path) -> None:
    store, _, _, wiki = make_stores(tmp_path)
    wiki.upsert("guide", "Guide", "# Guide\n\nSee [[missing]].")
    before = snapshot_tree(store)
    response = {"pages": [], "archive_notes": [], "link_repairs": {"missing": "also-missing"}}

    with pytest.raises(ConsolidateValidationError) as excinfo:
        consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": lambda p: response}))

    assert excinfo.value.errors[0]["code"] == "unknown_repair_target"
    assert snapshot_tree(store) == before


def test_deterministic_consolidate_empty_payload_matches_default() -> None:
    assert deterministic_consolidate({}) == {
        "pages": [],
        "archive_notes": [],
        "link_repairs": [],
    }


def test_non_object_response_and_invalid_dreamer_rejected(tmp_path: Path) -> None:
    store, _, _, _ = make_stores(tmp_path)

    class BadDreamer:
        def complete_json(self, stage: str, payload: dict[str, Any]) -> Any:
            return []

    with pytest.raises(ConsolidateValidationError, match="JSON object"):
        consolidate_wiki(store, BadDreamer())

    with pytest.raises(ValueError, match="complete_json"):
        consolidate_wiki(store, object())  # type: ignore[arg-type]


def test_over_budget_memory_link_repair_leaves_store_byte_for_byte_unchanged(
    tmp_path: Path,
) -> None:
    store, _, notes, wiki = make_stores(tmp_path)
    store.write_config(MemConfig(max_context_bytes=120))
    note = notes.create("Route detail", "sess-1", tags=["route"], status="verified")
    wiki.upsert("guide", "Guide", "# Guide\n\nSee [[old]].")
    ContextManager(store).write("# Memory Index\n\n- [[old]]\n")
    before = snapshot_tree(store)

    long_slug = "new-" + "x" * 120

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "pages": [
                {
                    "slug": "route",
                    "title": "Route",
                    "body": f"# Route\n\n{note.body} ({note.id})",
                    "source_notes": [note.id],
                    "source_events": [],
                },
                {
                    "slug": long_slug,
                    "title": "Destination",
                    "body": "# Destination\n\nRepaired target page.",
                    "source_notes": [],
                    "source_events": [],
                },
            ],
            "archive_notes": [note.id],
            "link_repairs": {"old": long_slug},
        }

    with pytest.raises(BudgetExceededError):
        consolidate_wiki(store, ScriptedDreamer(handlers={"consolidate": handler}))

    assert notes.get(note.id).status == "verified"
    assert wiki.get("guide").body == "# Guide\n\nSee [[old]]."
    assert snapshot_tree(store) == before
