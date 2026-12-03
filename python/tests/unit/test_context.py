from __future__ import annotations

import json
from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest

from mem.config import MemConfig
from mem.context import (
    BudgetExceededError,
    BudgetUsage,
    ContextManager,
    count_lines,
    extract_links,
)
from mem.models import estimate_tokens
from mem.store import DEFAULT_MEMORY_MD, MemStore, atomic_write_text


def make_context(root: Path) -> ContextManager:
    return ContextManager(MemStore(root))


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("", 0),
        ("a", 1),
        ("a\n", 1),
        ("\n", 1),
        ("a\n\n", 2),
        ("a\nb", 2),
        ("a\u2028b", 1),
    ],
)
def test_count_lines_helper(text: str, expected: int) -> None:
    assert count_lines(text) == expected


def test_count_lines_rejects_non_string() -> None:
    with pytest.raises(ValueError, match="text"):
        count_lines(None)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("text", "expected_lines", "expected_bytes"),
    [
        ("", 0, 0),
        ("a", 1, 1),
        ("a\n", 1, 2),
        ("\n", 1, 1),
        ("a\n\n", 2, 3),
        ("\n\n", 2, 2),
        ("a\nb", 2, 3),
        ("a\nb\n", 2, 4),
        ("a\r\nb\r\n", 2, 6),
        ("a\rb", 1, 3),
        ("a\u2028b", 1, 5),
        ("a\x85b", 1, 4),
        (DEFAULT_MEMORY_MD, 1, 15),
        ("你好\n世界", 2, 13),
    ],
)
def test_measure_counts_lines_and_utf8_bytes(
    tmp_path: Path, text: str, expected_lines: int, expected_bytes: int
) -> None:
    cm = make_context(tmp_path)
    usage = cm.measure(text)

    assert usage.lines == expected_lines
    assert usage.bytes == expected_bytes
    assert usage.estimated_tokens == estimate_tokens(text)
    assert usage.within_lines is True
    assert usage.within_bytes is True
    assert usage.within_budget is True


def test_measure_fresh_store_default_memory(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    usage = cm.measure(DEFAULT_MEMORY_MD)

    assert usage == BudgetUsage(
        lines=1,
        bytes=15,
        estimated_tokens=5,
        within_lines=True,
        within_bytes=True,
        within_budget=True,
    )
    assert json.loads(json.dumps(usage.to_dict())) == {
        "lines": 1,
        "bytes": 15,
        "estimated_tokens": 5,
        "within_lines": True,
        "within_bytes": True,
        "within_budget": True,
    }


@pytest.mark.parametrize(
    ("text", "expected_lines", "within_lines"),
    [
        ("\n".join(f"line {i}" for i in range(200)), 200, True),
        ("".join(f"line {i}\n" for i in range(200)), 200, True),
        ("\n".join(f"line {i}" for i in range(201)), 201, False),
        ("".join(f"line {i}\n" for i in range(201)), 201, False),
    ],
)
def test_measure_exact_line_boundaries(
    tmp_path: Path, text: str, expected_lines: int, within_lines: bool
) -> None:
    cm = make_context(tmp_path)
    usage = cm.measure(text)

    assert usage.lines == expected_lines
    assert usage.bytes == len(text.encode("utf-8"))
    assert usage.within_lines is within_lines
    assert usage.within_bytes is True
    assert usage.within_budget is within_lines


@pytest.mark.parametrize(
    ("text", "expected_bytes", "within_bytes"),
    [
        ("a" * 25600, 25600, True),
        ("a" * 25601, 25601, False),
        ("你" * 8533 + "a", 25600, True),
        ("你" * 8533 + "ab", 25601, False),
        ("🚀" * 6400, 25600, True),
        ("🚀" * 6400 + "a", 25601, False),
        ("é" * 12800, 25600, True),
        ("é" * 12800 + "a", 25601, False),
        ("(" + "界" * 100 + ")\n", 303, True),
    ],
)
def test_measure_exact_byte_boundaries_ascii_and_multibyte(
    tmp_path: Path, text: str, expected_bytes: int, within_bytes: bool
) -> None:
    cm = make_context(tmp_path)
    usage = cm.measure(text)

    assert usage.lines == 1
    assert usage.bytes == expected_bytes
    assert usage.within_lines is True
    assert usage.within_bytes is within_bytes
    assert usage.within_budget is within_bytes


def test_multibyte_boundary_rejects_fewer_than_25600_codepoints(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    text = "🚀" * 6401

    assert len(text) == 6401 < 25600
    usage = cm.measure(text)
    assert usage.bytes == 25604
    assert usage.within_bytes is False
    assert usage.within_budget is False
    with pytest.raises(BudgetExceededError) as exc_info:
        cm.validate(text)
    assert exc_info.value.usage == usage


def test_multibyte_line_boundary_200_vs_201_lines(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    line = "- 月见山西侧入口 [[mt-moon]]\n"
    text_200 = line * 200
    text_201 = line * 201

    assert len(text_200.encode("utf-8")) < 25600
    assert cm.validate(text_200) is None

    usage_201 = cm.measure(text_201)
    assert usage_201.lines == 201
    assert usage_201.within_bytes is True
    assert usage_201.within_lines is False
    with pytest.raises(BudgetExceededError) as exc_info:
        cm.validate(text_201)
    assert exc_info.value.usage == usage_201


def test_validate_passes_at_exact_dual_boundary(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    lines = ["a" * 127 + "\n" for _ in range(200)]
    text = "".join(lines)

    assert text.count("\n") == 200
    assert len(text.encode("utf-8")) == 25600
    assert cm.validate(text) is None


def test_validate_raises_with_usage_for_line_byte_and_combined_overflow(tmp_path: Path) -> None:
    cm = make_context(tmp_path)

    by_lines = "x\n" * 201
    with pytest.raises(BudgetExceededError, match="lines 201 > max_context_lines 200") as exc_lines:
        cm.validate(by_lines)
    assert issubclass(BudgetExceededError, ValueError)
    assert exc_lines.value.usage == cm.measure(by_lines)
    assert exc_lines.value.usage.within_lines is False
    assert exc_lines.value.usage.within_bytes is True

    by_bytes = "x" * 25601
    with pytest.raises(BudgetExceededError, match="bytes 25601 > max_context_bytes 25600") as exc_b:
        cm.validate(by_bytes)
    assert exc_b.value.usage == cm.measure(by_bytes)
    assert exc_b.value.usage.within_lines is True
    assert exc_b.value.usage.within_bytes is False

    by_both = ("x" * 150 + "\n") * 201
    with pytest.raises(BudgetExceededError) as exc_both:
        cm.validate(by_both)
    assert exc_both.value.usage.within_lines is False
    assert exc_both.value.usage.within_bytes is False
    assert "lines 201 > max_context_lines 200" in str(exc_both.value)
    assert "bytes 30351 > max_context_bytes 25600" in str(exc_both.value)


def test_budget_exceeded_error_default_message_and_validation() -> None:
    usage = BudgetUsage(
        lines=201,
        bytes=100,
        estimated_tokens=50,
        within_lines=False,
        within_bytes=True,
        within_budget=False,
    )
    err = BudgetExceededError(usage)
    assert err.usage is usage
    assert "lines=201" in str(err)
    assert "bytes" not in str(err)

    with pytest.raises(ValueError, match="BudgetUsage"):
        BudgetExceededError("not a usage")  # type: ignore[arg-type]


def test_budget_usage_is_frozen_and_validates_invariants() -> None:
    usage = BudgetUsage(
        lines=1,
        bytes=2,
        estimated_tokens=1,
        within_lines=True,
        within_bytes=True,
        within_budget=True,
    )
    with pytest.raises(FrozenInstanceError):
        usage.lines = 2  # type: ignore[misc]

    for bad_kwargs in (
        {"lines": -1},
        {"bytes": -1},
        {"estimated_tokens": -1},
        {"lines": True},
        {"within_lines": 1},
        {"within_bytes": "yes"},
        {"within_budget": 0},
        {"within_budget": False},
    ):
        kwargs: dict[str, object] = {
            "lines": 1,
            "bytes": 2,
            "estimated_tokens": 1,
            "within_lines": True,
            "within_bytes": True,
            "within_budget": True,
        }
        kwargs.update(bad_kwargs)
        with pytest.raises(ValueError):
            BudgetUsage(**kwargs)  # type: ignore[arg-type]
    assert usage.within_budget is True


@pytest.mark.parametrize("bad_text", [None, 123, b"bytes", ["line"]])
def test_measure_validate_and_write_reject_non_strings(
    tmp_path: Path, bad_text: object
) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    before = store.memory_path.read_bytes()

    with pytest.raises(ValueError, match="text"):
        cm.measure(bad_text)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="text"):
        cm.validate(bad_text)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="text"):
        cm.write(bad_text)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="text"):
        cm.extract_links(bad_text)  # type: ignore[arg-type]
    if bad_text is not None:
        with pytest.raises(ValueError, match="text"):
            cm.broken_links(bad_text)  # type: ignore[arg-type]

    assert store.memory_path.read_bytes() == before


def test_custom_config_limits_are_read_fresh(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    store.write_config(MemConfig(max_context_lines=3, max_context_bytes=10))

    assert cm.validate("a\nb\nc\n") is None

    with pytest.raises(BudgetExceededError, match="lines 4 > max_context_lines 3") as exc_lines:
        cm.validate("a\nb\nc\nd\n")
    assert exc_lines.value.usage.within_lines is False
    assert exc_lines.value.usage.within_bytes is True

    with pytest.raises(BudgetExceededError, match="bytes 12 > max_context_bytes 10") as exc_bytes:
        cm.validate("hello world!")
    assert exc_bytes.value.usage.within_lines is True
    assert exc_bytes.value.usage.within_bytes is False

    store.write_config(MemConfig())
    assert cm.validate("a\nb\nc\nd\n") is None


def test_load_returns_verbatim_content_preserving_crlf_and_unicode(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    raw = "# Memory Index\r\n- [[mt-moon|月见山]] 🚀\r\n- trailing spaces   \r\n"
    atomic_write_text(cm.store.memory_path, raw)

    assert cm.load() == raw
    assert cm.load(strict=True) == raw
    assert cm.load(strict=False) == raw
    assert cm.store.memory_path.read_bytes() == raw.encode("utf-8")


def test_load_rejects_invalid_utf8_with_value_error(tmp_path: Path) -> None:
    cm = make_context(tmp_path)
    cm.store.memory_path.write_bytes(b"# Memory\n\xff\xfe\n")

    with pytest.raises(ValueError, match="not valid UTF-8"):
        cm.load()
    with pytest.raises(ValueError, match="not valid UTF-8"):
        cm.load(strict=False)


@pytest.mark.parametrize("bad_strict", ["true", 1, 0, None])
def test_load_rejects_non_bool_strict(tmp_path: Path, bad_strict: object) -> None:
    cm = make_context(tmp_path)
    with pytest.raises(ValueError, match="strict"):
        cm.load(strict=bad_strict)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "over_budget",
    [
        "".join(f"- rule {i} [[topic-{i}]]\n" for i in range(250)),
        "".join(f"line {i}\n" for i in range(201)),
        "x" * 25601,
        ("详细规则 " * 40 + "\n") * 201,
    ],
)
def test_load_never_silently_truncates_over_budget(tmp_path: Path, over_budget: str) -> None:
    cm = make_context(tmp_path)
    cm.store.memory_path.write_text(over_budget, encoding="utf-8", newline="")

    with pytest.raises(BudgetExceededError) as exc_default:
        cm.load()
    with pytest.raises(BudgetExceededError) as exc_strict:
        cm.load(strict=True)

    expected_usage = cm.measure(over_budget)
    assert expected_usage.within_budget is False
    assert exc_default.value.usage == expected_usage
    assert exc_strict.value.usage == expected_usage

    loaded = cm.load(strict=False)
    assert loaded == over_budget
    assert len(loaded.encode("utf-8")) == len(over_budget.encode("utf-8"))
    assert loaded.endswith(over_budget[-20:])


def test_write_accepts_exact_boundaries_and_round_trips(tmp_path: Path) -> None:
    cm = make_context(tmp_path)

    for text in ("", "a\n", "".join(f"line {i}\n" for i in range(200)), "🚀" * 6400):
        assert cm.measure(text).within_budget is True
        assert cm.write(text) is None
        assert cm.load() == text
        assert cm.store.memory_path.read_bytes() == text.encode("utf-8")


def test_write_rejects_over_budget_before_atomic_write_leaving_file_untouched(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    original = "# Memory Index\n- [[old]]\n"
    cm.write(original)
    before_bytes = store.memory_path.read_bytes()
    before_stat = store.memory_path.stat()

    def forbidden_write(path: Path, text: str) -> None:
        raise AssertionError("atomic_write_text must not run for over-budget content")

    monkeypatch.setattr("mem.context.atomic_write_text", forbidden_write)

    for over_budget in ("x\n" * 201, "🚀" * 6400 + "a"):
        with pytest.raises(BudgetExceededError):
            cm.write(over_budget)
        assert store.memory_path.read_bytes() == before_bytes
        after_stat = store.memory_path.stat()
        assert after_stat.st_ino == before_stat.st_ino
        assert after_stat.st_mtime_ns == before_stat.st_mtime_ns
        assert not [p for p in store.mem_dir.iterdir() if p.name.endswith(".tmp")]


def test_write_rejection_does_not_create_missing_memory_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    store.memory_path.unlink()

    def forbidden_write(path: Path, text: str) -> None:
        raise AssertionError("atomic_write_text must not run for over-budget content")

    monkeypatch.setattr("mem.context.atomic_write_text", forbidden_write)

    with pytest.raises(BudgetExceededError):
        cm.write("a" * 25601)
    assert not store.memory_path.exists()


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("", []),
        ("plain text and [markdown](https://example.com)", []),
        ("[[mt-moon]]", ["mt-moon"]),
        ("[[mt-moon|Mt. Moon]]", ["mt-moon"]),
        ("[[mt-moon|]]", ["mt-moon"]),
        ("[[mt-moon|alias|with|pipes]]", ["mt-moon"]),
        ("[[ mt-moon | Mt. Moon ]]", ["mt-moon"]),
        ("- [[a]]\n- [[b|Bee]]\n- [[a]]", ["a", "b", "a"]),
        ("[[]] [[|empty]] [[unclosed [[ok]]", ["ok"]),
        ("[[multi\nline]] and [[multi\r\nline|label]]", []),
        ("[[   ]] [[ok]]", ["ok"]),
        ("[[a1]] [[a-b-2|Label 🚀]] [[中文]]", ["a1", "a-b-2", "中文"]),
    ],
)
def test_extract_links_variants(tmp_path: Path, text: str, expected: list[str]) -> None:
    cm = make_context(tmp_path)
    assert cm.extract_links(text) == expected
    assert extract_links(text) == expected


def test_broken_links_checks_existing_wiki_files_and_rejects_unsafe_targets(
    tmp_path: Path,
) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    (store.wiki_dir / "mt-moon.md").write_text("# Mt. Moon\n", encoding="utf-8")
    (store.wiki_dir / "index.md").write_text("# Wiki\n", encoding="utf-8")
    (store.wiki_dir / "dir-page.md").mkdir()
    (store.mem_dir / "escape.md").write_text("outside wiki\n", encoding="utf-8")

    memory_md = "\n".join(
        [
            "# Memory Index",
            "- [[mt-moon]]",
            "- [[mt-moon|Mt. Moon]]",
            "- [[index]]",
            "- [[missing]]",
            "- [[missing|Missing Again]]",
            "- [[zeta]]",
            "- [[../escape]]",
            "- [[Bad_Slug]]",
            "- [[foo_bar]]",
            "- [[dir-page]]",
            "",
        ]
    )
    cm.write(memory_md)

    assert cm.broken_links() == [
        "../escape",
        "Bad_Slug",
        "dir-page",
        "foo_bar",
        "missing",
        "zeta",
    ]

    (store.wiki_dir / "mt-moon.md").unlink()
    assert cm.broken_links() == [
        "../escape",
        "Bad_Slug",
        "dir-page",
        "foo_bar",
        "missing",
        "mt-moon",
        "zeta",
    ]


def test_broken_links_on_fresh_store_and_explicit_text(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)

    assert cm.broken_links() == []
    assert cm.broken_links("[[a]] [[b|Bee]] [[a]]") == ["a", "b"]

    (store.wiki_dir / "a.md").write_text("# A\n", encoding="utf-8")
    assert cm.broken_links("[[a]] [[b|Bee]]") == ["b"]

    cm.write("# Memory Index\n- [[missing-on-disk]]\n")
    assert cm.broken_links() == ["missing-on-disk"]
    assert cm.broken_links("[[a]]") == []
    assert cm.load() == "# Memory Index\n- [[missing-on-disk]]\n"


def test_broken_links_works_when_memory_md_is_over_budget(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    cm = ContextManager(store)
    (store.wiki_dir / "exists.md").write_text("# Exists\n", encoding="utf-8")
    store.memory_path.write_text("[[exists]] [[missing]]\n" * 201, encoding="utf-8")

    assert cm.broken_links() == ["missing"]
