from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

from mem.models import NOTE_ID_RE, NOTE_STATUSES, MemoryNote, now_iso
from mem.notes import (
    NoteStore,
    dump_frontmatter,
    parse_frontmatter,
    parse_frontmatter_block,
    serialize_frontmatter,
)
from mem.store import MemStore


def make_notes(root: Path) -> NoteStore:
    return NoteStore(MemStore(root))


def valid_metadata(**overrides: Any) -> dict[str, Any]:
    metadata: dict[str, Any] = {
        "id": "note-20261203-abcdef",
        "created_at": "2026-12-03T08:00:00.000000Z",
        "updated_at": "2026-12-03T08:00:00.000000Z",
        "session_id": "sess-alpha",
        "status": "unverified",
        "tags": ["mt-moon"],
        "source_events": ["sess-alpha:evt_000001"],
        "use_count": 0,
    }
    metadata.update(overrides)
    return metadata


@pytest.mark.parametrize(
    ("value", "expected_type"),
    [
        ("unverified", str),
        ("", str),
        ("   padded   ", str),
        ('quote "inside" and \\ backslash', str),
        ("line1\nline2\ttabbed", str),
        ("true", str),
        ("FALSE", str),
        ("null", str),
        ("123", str),
        ("-42", str),
        ("1.5", str),
        ("#heading", str),
        ("- list item", str),
        ("key: value", str),
        ("trailing:", str),
        ("a, b [c]", str),
        ("[bracketed]", str),
        ("{braced}", str),
        ("'single quoted'", str),
        ("@mention & !important | >", str),
        ("你好，世界 🚀", str),
        ("PokeCenter 在 Mt. Moon 西边", str),
        ("2026-12-03T08:00:00.123456Z", str),
        ("sess-alpha:evt_000001", str),
        ("line\u2028separator\u2029paragraph", str),
        (0, int),
        (42, int),
        (-7, int),
        (True, bool),
        (False, bool),
        ([], list),
        (["a", "b"], list),
        (["a,b", 'quote " here', "c:d", "你好", ""], list),
        ([1, -2, 0], list),
        ([True, False], list),
        (["mixed", 1, True, "2"], list),
    ],
)
def test_frontmatter_scalar_and_list_round_trip(value: Any, expected_type: type) -> None:
    text = serialize_frontmatter({"field": value}, "Body line 1\n\nBody line 2")
    metadata, body = parse_frontmatter(text)
    assert "field" in metadata
    assert type(metadata["field"]) is expected_type
    assert metadata["field"] == value
    assert body == "Body line 1\n\nBody line 2"


def test_frontmatter_full_note_round_trip_preserves_unicode_and_format() -> None:
    metadata = valid_metadata(
        status="verified",
        tags=["mt-moon", "路线, 东边", 'say "hi"'],
        source_events=["sess-alpha:evt_000001", "sess-beta:evt_000042"],
        use_count=3,
    )
    body = "# Mt. Moon 路线\n\nPokeCenter 在西边 🚀\n\n---\n\n上文分隔线不影响 frontmatter。"
    text = serialize_frontmatter(metadata, body)

    assert text.startswith("---\n")
    assert "\n---\n\n# Mt. Moon 路线" in text
    assert "路线, 东边" in text
    assert "\\u" not in text

    parsed, parsed_body = parse_frontmatter(text)
    assert parsed == metadata
    assert parsed_body == body
    assert parse_frontmatter(serialize_frontmatter(parsed, parsed_body)) == (parsed, parsed_body)


def test_frontmatter_parse_hand_written_bare_and_quoted_scalars() -> None:
    raw = (
        "---\n"
        "id: note-20261203-abcdef\n"
        "session_id: sess-1\n"
        "status: verified\n"
        "count: 12\n"
        "ratio_string: 1.5x\n"
        "active: true\n"
        "archived: false\n"
        "empty_list: []\n"
        "spaced_list: [ ]\n"
        "bare_list: [alpha, beta-2, sess-1:evt_000001]\n"
        'quoted_list: ["a, b", "c\\"d", "中文"]\n'
        'apostrophe_list: [don\'t, "a,b"]\n'
        "single_quoted: 'it''s fine'\n"
        "---\n"
        "\n"
        "Body starts after blank line.\n"
    )
    metadata, body = parse_frontmatter(raw)
    assert metadata == {
        "id": "note-20261203-abcdef",
        "session_id": "sess-1",
        "status": "verified",
        "count": 12,
        "ratio_string": "1.5x",
        "active": True,
        "archived": False,
        "empty_list": [],
        "spaced_list": [],
        "bare_list": ["alpha", "beta-2", "sess-1:evt_000001"],
        "quoted_list": ["a, b", 'c"d', "中文"],
        "apostrophe_list": ["don't", "a,b"],
        "single_quoted": "it's fine",
    }
    assert body == "Body starts after blank line."


def test_frontmatter_supports_crlf_and_empty_metadata() -> None:
    crlf = "---\r\nstatus: verified\r\ntags: [a, b]\r\n---\r\nBody 中文\r\nline2\r\n"
    metadata, body = parse_frontmatter(crlf)
    assert metadata == {"status": "verified", "tags": ["a", "b"]}
    assert body == "Body 中文\r\nline2\r"

    empty_text = serialize_frontmatter({}, "hello")
    assert parse_frontmatter(empty_text) == ({}, "hello")


@pytest.mark.parametrize(
    "bad_text",
    [
        "",
        "no frontmatter at all",
        "\n---\nkey: val\n---\nbody",
        " ---\nkey: val\n---\nbody",
        "--- \nkey: val\n---\nbody",
        "---\nkey: val\nbody without closing fence",
        "---\nkey: val\n---   \nbody",
        "---\njust a line without colon\n---\nbody",
        "---\nkey:\n---\nbody",
        "---\nkey:   \n---\nbody",
        "---\n123: val\n---\nbody",
        "---\nbad key: val\n---\nbody",
        "---\n: val\n---\nbody",
        "---\nkey : val\n---\nbody",
        "---\nkey: a\nkey: b\n---\nbody",
        "---\nparent:\n  child: val\n---\nbody",
        '---\nkey: "unclosed\n---\nbody',
        "---\nkey: 'unclosed\n---\nbody",
        '---\nkey: "bad \\q escape"\n---\nbody',
        '---\nkey: "abc" trailing\n---\nbody',
        '---\nkey: "abc" "def"\n---\nbody',
        "---\nkey: [a, b\n---\nbody",
        "---\nkey: [a, b]]\n---\nbody",
        "---\nkey: [[a], b]\n---\nbody",
        "---\nkey: ]\n---\nbody",
        "---\nkey: [a, b,]\n---\nbody",
        "---\nkey: [a, , b]\n---\nbody",
        "---\nkey: [,]\n---\nbody",
        "---\nkey: [a: b]\n---\nbody",
        "---\nkey: foo: bar\n---\nbody",
        "---\nkey: 1.5\n---\nbody",
        "---\nkey: -0.25\n---\nbody",
        "---\nkey: null\n---\nbody",
        "---\nkey: ~\n---\nbody",
        "---\nkey: |\n  block\n---\nbody",
        "---\nkey: >\n  folded\n---\nbody",
        "---\nkey: {nested: 1}\n---\nbody",
        "---\nkey: &anchor val\n---\nbody",
        "---\nkey: *alias\n---\nbody",
    ],
)
def test_malformed_frontmatter_raises_value_error(bad_text: str) -> None:
    with pytest.raises(ValueError):
        parse_frontmatter(bad_text)


@pytest.mark.parametrize(
    "metadata",
    [
        {"key": None},
        {"key": 1.5},
        {"key": {"nested": 1}},
        {"key": [["nested"]]},
        {"key": object()},
        {"bad key": "val"},
        {"": "val"},
        {"key\n": "val"},
        "not a mapping",
    ],
)
def test_dump_frontmatter_rejects_unsupported_values_and_keys(metadata: Any) -> None:
    with pytest.raises(ValueError):
        dump_frontmatter(metadata)


def test_frontmatter_helpers_reject_non_string_inputs() -> None:
    with pytest.raises(ValueError, match="str"):
        parse_frontmatter(None)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="str"):
        parse_frontmatter_block(123)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="str"):
        serialize_frontmatter({"a": 1}, None)  # type: ignore[arg-type]


def test_create_persists_markdown_with_required_frontmatter(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)

    note = notes.create(
        "  PokeCenter is on the west side of Mt. Moon.\nSecond line.  ",
        "sess-alpha",
        source_events=["sess-alpha:evt_000001", "sess-alpha:evt_000003"],
        tags=("mt-moon", "route"),
        status="unverified",
    )

    assert NOTE_ID_RE.fullmatch(note.id)
    assert note.session_id == "sess-alpha"
    assert note.body == "PokeCenter is on the west side of Mt. Moon.\nSecond line."
    assert note.status == "unverified"
    assert note.use_count == 0
    assert note.created_at.endswith("Z")
    assert note.created_at == note.updated_at

    path = store.notes_dir / f"{note.id}.md"
    assert path.is_file()
    raw = path.read_text(encoding="utf-8")
    metadata, body = parse_frontmatter(raw)
    assert set(metadata) == {
        "id",
        "created_at",
        "updated_at",
        "session_id",
        "status",
        "tags",
        "source_events",
        "use_count",
    }
    assert metadata["id"] == note.id
    assert metadata["tags"] == ["mt-moon", "route"]
    assert metadata["source_events"] == ["sess-alpha:evt_000001", "sess-alpha:evt_000003"]
    assert body == note.body
    assert notes.get(note.id) == note


@pytest.mark.parametrize(
    "body",
    [
        "a\r\nb",
        "line1\r\nline2\rline3\nline4",
        "中文\r\n第二行\r第三行",
    ],
)
def test_note_body_preserves_crlf_and_cr_line_endings(tmp_path: Path, body: str) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)

    note = notes.create(body, "sess-crlf")
    assert note.body == body
    assert notes.get(note.id) == note
    assert notes.list() == [note]

    raw_bytes = (store.notes_dir / f"{note.id}.md").read_bytes()
    assert body.encode("utf-8") in raw_bytes

    new_body = f"{body}\r\nupdated\rline"
    updated = notes.update(note.id, body=new_body)
    assert updated.body == new_body
    assert notes.get(note.id) == updated


def test_create_defaults_and_custom_id_and_uniqueness(tmp_path: Path) -> None:
    notes = make_notes(tmp_path)

    note = notes.create("Simple observation", "sess-1")
    assert note.status == "unverified"
    assert note.tags == []
    assert note.source_events == []
    assert note.use_count == 0

    custom = notes.create(
        "Custom id",
        "sess-1",
        tags=(tag for tag in ["a", "b"]),
        source_events=(ref for ref in ["sess-1:evt_000001"]),
        note_id="custom-note",
    )
    assert custom.id == "custom-note"
    assert custom.tags == ["a", "b"]
    assert notes.get("custom-note") == custom

    with pytest.raises(FileExistsError, match="custom-note"):
        notes.create("Duplicate", "sess-1", note_id="custom-note")
    assert notes.get("custom-note") == custom

    generated = {notes.create(f"note {index}", "sess-1").id for index in range(25)}
    assert len(generated) == 25
    assert all(NOTE_ID_RE.fullmatch(item) for item in generated)


@pytest.mark.parametrize("bad_body", ["", "   ", "\n\t  \r\n", None, 123, ["text"]])
def test_create_rejects_empty_or_non_string_body(tmp_path: Path, bad_body: Any) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    with pytest.raises(ValueError, match="body"):
        notes.create(bad_body, "sess-1")
    assert list(store.notes_dir.iterdir()) == []


@pytest.mark.parametrize("bad_status", ["", "active", "VERIFIED", None, 1, [], {}])
def test_create_rejects_invalid_status_with_value_error(tmp_path: Path, bad_status: Any) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    with pytest.raises(ValueError, match="status"):
        notes.create("body", "sess-1", status=bad_status)
    assert list(store.notes_dir.iterdir()) == []


@pytest.mark.parametrize(
    "bad_id",
    ["", "   ", ".", "..", "../escape", "a/b", "a\\b", "/abs", "a\x00b", None, 42],
)
def test_path_traversal_and_unsafe_note_ids_rejected_everywhere(
    tmp_path: Path, bad_id: Any
) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    outside = tmp_path / "escape.md"

    if bad_id is not None:
        with pytest.raises(ValueError):
            notes.create("body", "sess-1", note_id=bad_id)
    with pytest.raises(ValueError):
        notes.get(bad_id)
    with pytest.raises(ValueError):
        notes.update(bad_id, status="verified")
    with pytest.raises(ValueError):
        notes.delete(bad_id)

    assert not outside.exists()
    assert list(store.notes_dir.iterdir()) == []


@pytest.mark.parametrize("bad_session", ["", "  ", "..", "../s", "a/b", "a\\b", "a\x00b", None])
def test_create_rejects_unsafe_session_id(tmp_path: Path, bad_session: Any) -> None:
    notes = make_notes(tmp_path)
    with pytest.raises(ValueError, match="session_id"):
        notes.create("body", bad_session)


@pytest.mark.parametrize(
    ("field", "bad_value"),
    [
        ("tags", "not-a-list"),
        ("tags", ["ok", ""]),
        ("tags", ["   "]),
        ("tags", [123]),
        ("tags", 42),
        ("tags", {"a": 1}),
        ("source_events", "sess-1:evt_000001"),
        ("source_events", [""]),
        ("source_events", [None]),
        ("source_events", {"a": 1}),
    ],
)
def test_create_rejects_malformed_tags_and_source_events(
    tmp_path: Path, field: str, bad_value: Any
) -> None:
    notes = make_notes(tmp_path)
    with pytest.raises(ValueError, match=field):
        notes.create("body", "sess-1", **{field: bad_value})


def test_get_missing_note_raises_key_error(tmp_path: Path) -> None:
    notes = make_notes(tmp_path)
    with pytest.raises(KeyError):
        notes.get("note-20261203-000000")


def test_list_sorts_and_filters_by_status(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)

    first = notes.create("first", "s", note_id="note-20261203-000001", status="verified")
    second = notes.create("second", "s", note_id="note-20261203-000002", status="unverified")
    third = notes.create("third", "s", note_id="note-20261203-000003", status="stale")
    fourth = notes.create("fourth", "s", note_id="note-20261203-000004", status="verified")

    (store.notes_dir / "README.txt").write_text("ignore me", encoding="utf-8")
    (store.notes_dir / "nested").mkdir()

    assert notes.list() == [first, second, third, fourth]
    assert notes.list(status="verified") == [first, fourth]
    assert notes.list(status="unverified") == [second]
    assert notes.list(status="stale") == [third]

    with pytest.raises(ValueError, match="status"):
        notes.list(status="bogus")


def test_list_defaults_optional_frontmatter_fields(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    path = store.notes_dir / "note-20261203-abcdef.md"
    path.write_text(
        "---\n"
        "id: note-20261203-abcdef\n"
        "created_at: 2026-12-03T08:00:00Z\n"
        "updated_at: 2026-12-03T08:00:00Z\n"
        "session_id: sess-1\n"
        "---\n"
        "Minimal hand-written note.\n",
        encoding="utf-8",
    )

    loaded = notes.get("note-20261203-abcdef")
    assert loaded.status == "unverified"
    assert loaded.tags == []
    assert loaded.source_events == []
    assert loaded.use_count == 0
    assert loaded.body == "Minimal hand-written note."


@pytest.mark.parametrize(
    "raw_content",
    [
        "no frontmatter\n",
        "---\nid: note-20261203-abcdef\n---\nbody\n",
        serialize_frontmatter(valid_metadata(status="invalid"), "body"),
        serialize_frontmatter(valid_metadata(extra_field="typo"), "body"),
        serialize_frontmatter(valid_metadata(id="note-20261203-ffffff"), "body"),
        serialize_frontmatter(valid_metadata(use_count=-1), "body"),
        serialize_frontmatter(valid_metadata(use_count=True), "body"),
        serialize_frontmatter(valid_metadata(use_count="3"), "body"),
        serialize_frontmatter(valid_metadata(tags="notalist"), "body"),
        serialize_frontmatter(valid_metadata(source_events=[""]), "body"),
        serialize_frontmatter(valid_metadata(), "   "),
    ],
)
def test_corrupt_note_files_raise_value_error(tmp_path: Path, raw_content: str) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    path = store.notes_dir / "note-20261203-abcdef.md"
    path.write_text(raw_content, encoding="utf-8")

    with pytest.raises(ValueError):
        notes.get("note-20261203-abcdef")
    with pytest.raises(ValueError):
        notes.list()


def test_invalid_utf8_note_raises_value_error(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    path = store.notes_dir / "note-20261203-abcdef.md"
    path.write_bytes(b"---\nkey: \xff\xfe\n---\nbody\n")

    with pytest.raises(ValueError, match="UTF-8"):
        notes.get("note-20261203-abcdef")


def test_lifecycle_transitions_and_timestamps(tmp_path: Path) -> None:
    notes = make_notes(tmp_path)
    note = notes.create("Hypothesis: PokeCenter is east", "sess-1", status="unverified")
    original_created = note.created_at
    original_updated = note.updated_at

    verified = notes.update(
        note.id,
        body="Verified: PokeCenter is west",
        status="verified",
        tags=["mt-moon", "corrected"],
        source_events=["sess-1:evt_000001", "sess-1:evt_000009"],
        increment_use=True,
    )
    assert verified.status == "verified"
    assert verified.body == "Verified: PokeCenter is west"
    assert verified.tags == ["mt-moon", "corrected"]
    assert verified.source_events == ["sess-1:evt_000001", "sess-1:evt_000009"]
    assert verified.use_count == 1
    assert verified.created_at == original_created
    assert verified.updated_at != original_updated

    stale = notes.update(note.id, status="stale")
    assert stale.status == "stale"
    assert stale.body == verified.body
    assert stale.tags == verified.tags
    assert stale.source_events == verified.source_events
    assert stale.use_count == 1
    assert stale.created_at == original_created
    assert stale.updated_at != verified.updated_at

    reopened = notes.update(note.id, status="unverified", tags=[], source_events=[])
    assert reopened.status == "unverified"
    assert reopened.tags == []
    assert reopened.source_events == []
    assert notes.get(note.id) == reopened
    assert set(NOTE_STATUSES) == {"unverified", "verified", "stale"}


def test_increment_use_accumulates_and_touch_updates_timestamp(tmp_path: Path) -> None:
    notes = make_notes(tmp_path)
    note = notes.create("Frequently used rule", "sess-1")

    seen_timestamps = {note.updated_at}
    current = note
    for expected_count in range(1, 6):
        current = notes.update(note.id, increment_use=True)
        assert current.use_count == expected_count
        assert current.status == "unverified"
        assert current.body == note.body
        seen_timestamps.add(current.updated_at)

    assert len(seen_timestamps) == 6
    assert notes.get(note.id).use_count == 5

    unchanged = notes.update(note.id, increment_use=False)
    assert unchanged.use_count == 5
    assert unchanged.updated_at not in seen_timestamps


def test_failed_update_leaves_stored_file_untouched(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    note = notes.create(
        "Original body", "sess-1", tags=["keep"], source_events=["sess-1:evt_000001"]
    )
    path = store.notes_dir / f"{note.id}.md"
    before = path.read_bytes()

    with pytest.raises(ValueError, match="body"):
        notes.update(note.id, body="   ")
    with pytest.raises(ValueError, match="status"):
        notes.update(note.id, status="invalid")
    with pytest.raises(ValueError, match="tags"):
        notes.update(note.id, tags=[""])
    with pytest.raises(ValueError, match="source_events"):
        notes.update(note.id, source_events="bad")
    with pytest.raises(ValueError, match="increment_use"):
        notes.update(note.id, increment_use="yes")  # type: ignore[arg-type]
    with pytest.raises(KeyError):
        notes.update("note-20261203-000000", status="verified")

    assert path.read_bytes() == before
    assert notes.get(note.id) == note


def test_delete_removes_note_and_missing_delete_raises(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    keep = notes.create("keep", "s")
    remove = notes.create("remove", "s")
    remove_path = store.notes_dir / f"{remove.id}.md"

    notes.delete(remove.id)

    assert not remove_path.exists()
    assert notes.list() == [keep]
    with pytest.raises(KeyError):
        notes.get(remove.id)
    with pytest.raises(KeyError):
        notes.delete(remove.id)


def test_symlinked_notes_are_rejected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    notes = NoteStore(store)
    target = tmp_path / "outside.md"
    target.write_text(serialize_frontmatter(valid_metadata(), "outside"), encoding="utf-8")
    link = store.notes_dir / "note-20261203-abcdef.md"
    os.symlink(target, link)

    with pytest.raises(ValueError, match="symlink"):
        notes.get("note-20261203-abcdef")
    with pytest.raises(ValueError, match="symlink"):
        notes.update("note-20261203-abcdef", status="verified")
    with pytest.raises(ValueError, match="symlink"):
        notes.delete("note-20261203-abcdef")
    assert notes.list() == []
    assert target.is_file()


def test_end_to_end_citations_and_model_round_trip(tmp_path: Path) -> None:
    notes = make_notes(tmp_path)
    created = notes.create(
        "玩家偏好：用中文回答",
        "sess-zh",
        tags=["用户偏好", "语言"],
        source_events=["sess-zh:evt_000001"],
    )
    verified = notes.update(created.id, status="verified", increment_use=True)

    restored = MemoryNote.from_dict(notes.get(created.id).to_dict())
    assert restored == verified
    assert restored.created_at <= restored.updated_at
    assert restored.updated_at <= now_iso()
