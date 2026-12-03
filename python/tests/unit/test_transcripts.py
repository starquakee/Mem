from __future__ import annotations

import hashlib
import json
import multiprocessing
import os
import queue
import threading
from pathlib import Path
from typing import Any

import pytest

from mem.models import EVENT_KINDS, GENESIS_HASH, ROLES, TranscriptEvent, estimate_tokens
from mem.store import MemStore
from mem.transcripts import EVENT_ID_RE, TranscriptStore


def make_store(root: Path) -> TranscriptStore:
    return TranscriptStore(MemStore(root))


def canonical_hash(record: dict[str, Any]) -> str:
    payload = {key: value for key, value in record.items() if key != "hash"}
    encoded = json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def read_raw_lines(store: MemStore, session_id: str) -> list[dict[str, Any]]:
    raw = (store.transcripts_dir / f"{session_id}.jsonl").read_text(encoding="utf-8")
    assert raw.endswith("\n")
    return [json.loads(line) for line in raw.split("\n") if line]


def rewrite_raw_lines(store: MemStore, session_id: str, records: list[dict[str, Any]]) -> None:
    path = store.transcripts_dir / f"{session_id}.jsonl"
    text = "".join(
        json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n"
        for record in records
    )
    path.write_text(text, encoding="utf-8")


def _mp_append_worker(root: str, session_id: str, count: int, result_queue: Any) -> None:
    try:
        transcripts = make_store(Path(root))
        for index in range(count):
            transcripts.append(
                session_id,
                "user",
                "message",
                f"process {os.getpid()} event {index}",
                {"pid": os.getpid(), "index": index},
            )
        result_queue.put("ok")
    except BaseException as exc:
        result_queue.put(f"{type(exc).__name__}: {exc}")


def test_append_writes_layout_and_sequential_ids_per_session(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)

    first = transcripts.append("sess-alpha", "user", "message", "Hello")
    second = transcripts.append(
        "sess-alpha", "assistant", "tool_call", "lookup()", {"tool": "search"}
    )
    third = transcripts.append("sess-beta", "system", "feedback", "好")
    fourth = transcripts.append("sess-alpha", "tool", "tool_result", "result")

    assert (store.transcripts_dir / "sess-alpha.jsonl").is_file()
    assert (store.transcripts_dir / "sess-beta.jsonl").is_file()

    assert (first.seq, first.id) == (1, "evt_000001")
    assert (second.seq, second.id) == (2, "evt_000002")
    assert (fourth.seq, fourth.id) == (3, "evt_000003")
    assert (third.seq, third.id) == (1, "evt_000001")
    assert third.session_id == "sess-beta"
    assert second.metadata == {"tool": "search"}
    assert first.timestamp.endswith("Z")

    assert transcripts.list_sessions() == ["sess-alpha", "sess-beta"]


def test_genesis_and_link_hashes_match_canonical_sha256_spec(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)

    appended = [
        transcripts.append("mt-moon", "user", "message", "PokeCenter 在西边 🚀", {"step": 1}),
        transcripts.append("mt-moon", "assistant", "message", "Checking map", {"step": 2}),
        transcripts.append("mt-moon", "tool", "tool_result", "ledge=one-way", {"step": 3}),
    ]

    raw_path = store.transcripts_dir / "mt-moon.jsonl"
    raw_text = raw_path.read_text(encoding="utf-8")
    assert "PokeCenter 在西边 🚀" in raw_text
    assert "\\u" not in raw_text

    records = read_raw_lines(store, "mt-moon")
    assert len(records) == 3
    for index, (record, event) in enumerate(zip(records, appended, strict=True), start=1):
        assert set(record) == {
            "id",
            "session_id",
            "seq",
            "timestamp",
            "role",
            "kind",
            "content",
            "metadata",
            "prev_hash",
            "hash",
        }
        assert record["seq"] == index
        assert record["id"] == f"evt_{index:06d}"
        expected_prev = GENESIS_HASH if index == 1 else records[index - 2]["hash"]
        assert record["prev_hash"] == expected_prev
        assert record["hash"] == canonical_hash(record)
        assert len(record["hash"]) == 64
        assert event.verify_hash()
        assert event.to_dict() == record

    assert records[0]["prev_hash"] == "0" * 64
    assert transcripts.verify_chain("mt-moon") is True


def test_append_never_rewrites_existing_lines(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    path = store.transcripts_dir / "append-only.jsonl"

    transcripts.append("append-only", "user", "message", "first line\nwith newline")
    before = path.read_bytes()
    transcripts.append("append-only", "assistant", "message", "second")
    middle = path.read_bytes()
    transcripts.append("append-only", "user", "feedback", "third")
    after = path.read_bytes()

    assert middle.startswith(before)
    assert after.startswith(middle)
    assert len(before) < len(middle) < len(after)
    assert transcripts.verify_chain("append-only") is True


def test_append_supports_empty_content_and_copies_metadata(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)

    empty = transcripts.append("s1", "system", "message", "")
    assert empty.content == ""
    assert empty.metadata == {}

    metadata: dict[str, Any] = {"nested": {"items": (1, 2)}, "ok": True}
    event = transcripts.append("s1", "tool", "tool_call", "run", metadata)
    metadata["nested"]["items"] = (99,)
    metadata["extra"] = "later"

    assert event.metadata == {"nested": {"items": [1, 2]}, "ok": True}
    stored = transcripts.get_event("s1:evt_000002")
    assert stored.metadata == {"nested": {"items": [1, 2]}, "ok": True}
    assert transcripts.verify_chain("s1") is True


def test_unicode_line_separators_round_trip_without_breaking_chain(tmp_path: Path) -> None:
    transcripts = make_store(tmp_path)
    tricky = "a\u2028b\u2029c\x85d\x1ce\x1df\x1eg\r\nh\ni\tj"
    first = transcripts.append("unicode", "user", "message", tricky)
    second = transcripts.append("unicode", "assistant", "message", "回复\u2028完毕")

    assert transcripts.read_session("unicode") == [first, second]
    assert transcripts.get_event("unicode:evt_000001").content == tricky
    assert transcripts.verify_chain("unicode") is True


def test_list_sessions_filters_sorts_and_handles_missing_dir(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    assert transcripts.list_sessions() == []

    transcripts.append("beta", "user", "message", "b")
    transcripts.append("alpha", "user", "message", "a")
    (store.transcripts_dir / "notes.txt").write_text("ignore", encoding="utf-8")
    (store.transcripts_dir / ".jsonl").write_text("{}\n", encoding="utf-8")
    (store.transcripts_dir / "..jsonl").write_text("{}\n", encoding="utf-8")
    (store.transcripts_dir / "subdir.jsonl").mkdir()
    os.symlink(store.transcripts_dir / "alpha.jsonl", store.transcripts_dir / "link.jsonl")
    os.symlink(store.transcripts_dir / "missing.jsonl", store.transcripts_dir / "broken.jsonl")

    assert transcripts.list_sessions() == ["alpha", "beta"]


def test_read_session_missing_returns_empty_list(tmp_path: Path) -> None:
    transcripts = make_store(tmp_path)
    assert transcripts.read_session("missing") == []
    assert transcripts.list_sessions() == []


def test_get_event_resolves_refs_including_colons_in_session_id(tmp_path: Path) -> None:
    transcripts = make_store(tmp_path)
    first = transcripts.append("s1", "user", "message", "one")
    second = transcripts.append("s1", "assistant", "message", "two")
    colon_event = transcripts.append("team:alpha", "user", "message", "colon")

    assert transcripts.get_event("s1:evt_000001") == first
    assert transcripts.get_event("s1:evt_000002") == second
    assert transcripts.get_event("team:alpha:evt_000001") == colon_event


@pytest.mark.parametrize(
    "ref",
    [
        "",
        "   ",
        123,
        None,
        "no-colon",
        "s1:",
        ":evt_000001",
        "s1:evt_1",
        "s1:evt_000000",
        "s1:evt_abcdef",
        "s1:EVT_000001",
        "s1:evt_000001 ",
        "s1:evt_000001\n",
        "s1:evt_٠٠٠٠٠١",
        "s1:evt_０００００１",
        "../escape:evt_000001",
        "a/b:evt_000001",
    ],
)
def test_get_event_rejects_malformed_refs(tmp_path: Path, ref: Any) -> None:
    transcripts = make_store(tmp_path)
    transcripts.append("s1", "user", "message", "one")
    with pytest.raises(ValueError):
        transcripts.get_event(ref)


@pytest.mark.parametrize("ref", ["missing:evt_000001", "s1:evt_000002", "s1:evt_999999"])
def test_get_event_missing_event_raises_key_error(tmp_path: Path, ref: str) -> None:
    transcripts = make_store(tmp_path)
    transcripts.append("s1", "user", "message", "one")
    with pytest.raises(KeyError, match="not found"):
        transcripts.get_event(ref)


@pytest.mark.parametrize(
    "bad_id",
    [
        "",
        "   ",
        ".",
        "..",
        "../escape",
        "a/b",
        "a\\b",
        "/abs",
        "bad\x00id",
        None,
        42,
        Path("x"),
    ],
)
def test_invalid_session_ids_rejected_without_touching_disk(tmp_path: Path, bad_id: Any) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    before = sorted(p.relative_to(tmp_path) for p in tmp_path.rglob("*"))

    with pytest.raises(ValueError, match="session_id"):
        transcripts.append(bad_id, "user", "message", "hello")
    with pytest.raises(ValueError, match="session_id"):
        transcripts.read_session(bad_id)
    with pytest.raises(ValueError, match="session_id"):
        transcripts.verify_chain(bad_id)
    with pytest.raises(ValueError, match="session_id"):
        transcripts.session_path(bad_id)
    if isinstance(bad_id, str):
        with pytest.raises(ValueError):
            transcripts.get_event(f"{bad_id}:evt_000001")

    assert sorted(p.relative_to(tmp_path) for p in tmp_path.rglob("*")) == before
    assert transcripts.list_sessions() == []


@pytest.mark.parametrize("role", ["admin", "User", "", None, 123, ["user"], {"r": "user"}])
def test_invalid_roles_rejected(tmp_path: Path, role: Any) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    with pytest.raises(ValueError, match="role"):
        transcripts.append("s1", role, "message", "hello")
    assert not (store.transcripts_dir / "s1.jsonl").exists()


@pytest.mark.parametrize(
    "kind", ["text", "Message", "", None, 123, ["message"], {"k": "message"}]
)
def test_invalid_kinds_rejected(tmp_path: Path, kind: Any) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    with pytest.raises(ValueError, match="kind"):
        transcripts.append("s1", "user", kind, "hello")
    assert not (store.transcripts_dir / "s1.jsonl").exists()


def test_all_declared_roles_and_kinds_are_accepted(tmp_path: Path) -> None:
    transcripts = make_store(tmp_path)
    for role in sorted(ROLES):
        for kind in sorted(EVENT_KINDS):
            event = transcripts.append(f"{role}-{kind}", role, kind, "ok")
            assert event.role == role
            assert event.kind == kind
            assert transcripts.verify_chain(f"{role}-{kind}") is True


@pytest.mark.parametrize("content", [None, 123, b"bytes", ["text"]])
def test_non_string_content_rejected(tmp_path: Path, content: Any) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    with pytest.raises(ValueError, match="content"):
        transcripts.append("s1", "user", "message", content)
    assert not (store.transcripts_dir / "s1.jsonl").exists()


@pytest.mark.parametrize(
    "metadata",
    [
        [1, 2],
        "not-a-dict",
        {1: "non-string-key"},
        {"bad": object()},
        {"bad": {1, 2}},
        {"nan": float("nan")},
        {"inf": float("inf")},
    ],
)
def test_invalid_metadata_rejected_and_existing_log_untouched(
    tmp_path: Path, metadata: Any
) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "valid")
    path = store.transcripts_dir / "s1.jsonl"
    before = path.read_bytes()

    with pytest.raises(ValueError, match="metadata"):
        transcripts.append("s1", "user", "message", "invalid", metadata)

    assert path.read_bytes() == before
    assert transcripts.verify_chain("s1") is True


def test_verify_chain_for_missing_and_empty_session(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    assert transcripts.verify_chain("missing") is True

    (store.transcripts_dir / "empty.jsonl").write_text("", encoding="utf-8")
    assert transcripts.verify_chain("empty") is True
    assert transcripts.read_session("empty") == []


def test_tamper_earlier_line_content_detected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    for text in ("east entrance", "hit ledge", "fainted"):
        transcripts.append("mt-moon", "user", "message", text)
    assert transcripts.verify_chain("mt-moon") is True

    records = read_raw_lines(store, "mt-moon")
    records[0]["content"] = "west entrance"
    rewrite_raw_lines(store, "mt-moon", records)

    assert transcripts.verify_chain("mt-moon") is False


def test_tamper_earlier_line_with_recomputed_hash_still_breaks_link(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    for text in ("one", "two", "three"):
        transcripts.append("s1", "assistant", "message", text)

    records = read_raw_lines(store, "s1")
    records[0]["content"] = "forged"
    records[0]["hash"] = canonical_hash(records[0])
    assert records[0]["hash"] != records[1]["prev_hash"]
    rewrite_raw_lines(store, "s1", records)

    assert transcripts.verify_chain("s1") is False


@pytest.mark.parametrize("field", ["role", "kind", "metadata", "timestamp"])
def test_tamper_other_event_fields_detected(tmp_path: Path, field: str) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one", {"tag": "a"})
    transcripts.append("s1", "assistant", "message", "two")

    records = read_raw_lines(store, "s1")
    replacements: dict[str, Any] = {
        "role": "system",
        "kind": "feedback",
        "metadata": {"tag": "b"},
        "timestamp": "2020-01-01T00:00:00Z",
    }
    records[0][field] = replacements[field]
    rewrite_raw_lines(store, "s1", records)

    assert transcripts.verify_chain("s1") is False


def test_tamper_genesis_prev_hash_detected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")

    records = read_raw_lines(store, "s1")
    records[0]["prev_hash"] = "1" * 64
    records[0]["hash"] = canonical_hash(records[0])
    rewrite_raw_lines(store, "s1", records)

    assert transcripts.verify_chain("s1") is False


@pytest.mark.parametrize("mutation", ["swap", "delete_middle", "duplicate_last", "delete_genesis"])
def test_reordered_or_removed_lines_detected(tmp_path: Path, mutation: str) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    for text in ("one", "two", "three"):
        transcripts.append("s1", "user", "message", text)
    assert transcripts.verify_chain("s1") is True

    records = read_raw_lines(store, "s1")
    if mutation == "swap":
        records[0], records[1] = records[1], records[0]
    elif mutation == "delete_middle":
        del records[1]
    elif mutation == "duplicate_last":
        records.append(records[-1])
    else:
        del records[0]
    rewrite_raw_lines(store, "s1", records)

    assert transcripts.verify_chain("s1") is False


@pytest.mark.parametrize(
    "corrupt_line",
    [
        "{not json",
        "[]",
        "null",
        '"string"',
        '{"id": "evt_000002", "seq": 2}',
        "",
    ],
)
def test_corrupt_or_non_object_lines_detected(tmp_path: Path, corrupt_line: str) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")
    transcripts.append("s1", "user", "message", "two")
    path = store.transcripts_dir / "s1.jsonl"
    lines = path.read_text(encoding="utf-8").split("\n")
    lines[0] = corrupt_line
    path.write_text("\n".join(lines), encoding="utf-8")

    assert transcripts.verify_chain("s1") is False
    with pytest.raises(ValueError, match="Corrupt transcript line"):
        transcripts.read_session("s1")


def test_extra_blank_lines_detected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")
    path = store.transcripts_dir / "s1.jsonl"
    path.write_bytes(path.read_bytes() + b"\n")

    assert transcripts.verify_chain("s1") is False
    with pytest.raises(ValueError, match="blank line"):
        transcripts.read_session("s1")


def test_truncated_final_line_detected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "complete")
    path = store.transcripts_dir / "s1.jsonl"
    raw = path.read_bytes()
    path.write_bytes(raw[: len(raw) // 2])

    assert transcripts.verify_chain("s1") is False


def test_non_utf8_bytes_detected(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "valid")
    path = store.transcripts_dir / "s1.jsonl"
    path.write_bytes(path.read_bytes() + b"\xff\xfe\n")

    assert transcripts.verify_chain("s1") is False
    with pytest.raises(ValueError, match="UTF-8"):
        transcripts.read_session("s1")


@pytest.mark.parametrize("field", ["session_id", "seq", "id"])
def test_wrong_session_id_seq_or_id_detected(tmp_path: Path, field: str) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")
    records = read_raw_lines(store, "s1")
    records[0][field] = {"session_id": "other", "seq": 2, "id": "evt_000002"}[field]
    records[0]["hash"] = canonical_hash(records[0])
    rewrite_raw_lines(store, "s1", records)

    assert transcripts.verify_chain("s1") is False


def test_append_rejects_unterminated_final_line_without_modifying_file(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")
    transcripts.append("s1", "assistant", "message", "two")

    path = store.transcripts_dir / "s1.jsonl"
    terminated = path.read_bytes()
    assert terminated.endswith(b"\n")
    path.write_bytes(terminated[:-1])
    unterminated = path.read_bytes()
    lines = unterminated.decode("utf-8").split("\n")
    assert len(lines) == 2
    assert all(isinstance(json.loads(line), dict) for line in lines)

    with pytest.raises(ValueError, match="newline-terminated"):
        transcripts.append("s1", "user", "message", "three")

    assert path.read_bytes() == unterminated


def test_append_refuses_tampered_log_without_modifying_it(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    transcripts.append("s1", "user", "message", "one")
    transcripts.append("s1", "user", "message", "two")

    records = read_raw_lines(store, "s1")
    records[0]["content"] = "tampered"
    rewrite_raw_lines(store, "s1", records)
    path = store.transcripts_dir / "s1.jsonl"
    tampered_bytes = path.read_bytes()

    with pytest.raises(ValueError, match="chain is invalid"):
        transcripts.append("s1", "user", "message", "three")
    assert path.read_bytes() == tampered_bytes


def test_symlinked_transcript_rejected_and_target_untouched(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    outside = tmp_path / "outside.jsonl"
    outside.write_text("", encoding="utf-8")
    link = store.transcripts_dir / "evil.jsonl"
    os.symlink(outside, link)

    with pytest.raises(ValueError, match="symlink"):
        transcripts.append("evil", "user", "message", "escape")
    with pytest.raises(ValueError, match="symlink"):
        transcripts.read_session("evil")
    assert transcripts.verify_chain("evil") is False
    assert "evil" not in transcripts.list_sessions()
    assert outside.read_text(encoding="utf-8") == ""


def test_stats_across_sessions(tmp_path: Path) -> None:
    transcripts = make_store(tmp_path)
    assert transcripts.stats() == {
        "sessions": 0,
        "events": 0,
        "total_chars": 0,
        "estimated_tokens": 0,
    }

    contents = {
        "s1": ["hello world", "你好，世界", ""],
        "s2": ["Use Pokémon Red 3 times!", "记忆"],
    }
    for session_id, texts in contents.items():
        for text in texts:
            transcripts.append(session_id, "user", "message", text)

    stats = transcripts.stats()
    expected_chars = sum(len(text) for texts in contents.values() for text in texts)
    expected_tokens = sum(estimate_tokens(text) for texts in contents.values() for text in texts)
    assert set(stats) == {"sessions", "events", "total_chars", "estimated_tokens"}
    assert stats == {
        "sessions": 2,
        "events": 5,
        "total_chars": expected_chars,
        "estimated_tokens": expected_tokens,
    }


def test_event_id_regex_supports_six_or_more_digits() -> None:
    assert EVENT_ID_RE.fullmatch("evt_000001")
    assert EVENT_ID_RE.fullmatch("evt_1000000")
    assert EVENT_ID_RE.fullmatch("evt_00000") is None
    assert EVENT_ID_RE.fullmatch("evt_000001\n") is None
    assert EVENT_ID_RE.fullmatch("EVT_000001") is None
    assert EVENT_ID_RE.fullmatch("evt_٠٠٠٠٠١") is None
    assert EVENT_ID_RE.fullmatch("evt_０００００１") is None


def test_concurrent_appends_across_threads_and_instances(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    stores = [TranscriptStore(store) for _ in range(3)]
    thread_count = 4
    per_thread = 15
    errors: list[BaseException] = []
    stop_reading = threading.Event()

    def writer(worker_id: int) -> None:
        try:
            transcripts = stores[worker_id % len(stores)]
            for index in range(per_thread):
                transcripts.append("shared", "user", "message", f"w{worker_id}-{index}")
        except BaseException as exc:
            errors.append(exc)

    def reader() -> None:
        try:
            while not stop_reading.is_set():
                assert stores[0].verify_chain("shared") is True
        except BaseException as exc:
            errors.append(exc)

    reader_thread = threading.Thread(target=reader)
    reader_thread.start()
    writers = [threading.Thread(target=writer, args=(i,)) for i in range(thread_count)]
    for thread in writers:
        thread.start()
    for thread in writers:
        thread.join(timeout=30)
    stop_reading.set()
    reader_thread.join(timeout=10)

    assert errors == []
    events = stores[0].read_session("shared")
    total = thread_count * per_thread
    assert [event.seq for event in events] == list(range(1, total + 1))
    assert [event.id for event in events] == [f"evt_{seq:06d}" for seq in range(1, total + 1)]
    assert len({event.content for event in events}) == total
    assert stores[0].verify_chain("shared") is True
    assert stores[0].stats()["events"] == total


@pytest.mark.skipif(os.name != "posix", reason="POSIX flock cross-process serialization")
def test_concurrent_appends_across_processes(tmp_path: Path) -> None:
    make_store(tmp_path)
    ctx = multiprocessing.get_context("spawn")
    result_queue = ctx.Queue()
    process_count = 3
    per_process = 8
    processes = [
        ctx.Process(
            target=_mp_append_worker,
            args=(str(tmp_path), "mp-shared", per_process, result_queue),
        )
        for _ in range(process_count)
    ]
    for process in processes:
        process.start()
    for process in processes:
        process.join(timeout=30)

    assert all(process.exitcode == 0 for process in processes)
    results = []
    while True:
        try:
            results.append(result_queue.get_nowait())
        except queue.Empty:
            break
    assert results == ["ok"] * process_count

    transcripts = make_store(tmp_path)
    events: list[TranscriptEvent] = transcripts.read_session("mp-shared")
    total = process_count * per_process
    assert [event.seq for event in events] == list(range(1, total + 1))
    assert len({event.content for event in events}) == total
    assert transcripts.verify_chain("mp-shared") is True
