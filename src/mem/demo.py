from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from mem.capture import SessionCapture
from mem.context import ContextManager
from mem.dream import run_dream
from mem.llm import ScriptedDreamer
from mem.notes import NoteStore
from mem.search import SearchEngine, tokenize
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

SCENARIOS = ("all", "mt-moon", "continual-learning")

MT_MOON_SESSION_1 = "mt-moon-1"
MT_MOON_SESSION_2 = "mt-moon-2"
MT_MOON_SLUG = "mt-moon"
MT_MOON_WRONG_NOTE = "PokeCenter is on the east side of Mt. Moon"
MT_MOON_CORRECTED_NOTE = "PokeCenter is on the west side of Mt. Moon"
MT_MOON_LEDGE_HITS = 3

CL_SESSIONS = ("cl-s1", "cl-s2", "cl-s3")
CL_NOISE_NOTES_PER_SESSION = (110, 110, 100)
CL_NOISE_TAG_COUNT = 24
CL_MEMORY_SEARCH_LIMIT = 5
CL_MEMORY_SEARCH_TOKENS = 600

__all__ = [
    "CL_SESSIONS",
    "MT_MOON_SESSION_1",
    "MT_MOON_SESSION_2",
    "SCENARIOS",
    "run_continual_learning_demo",
    "run_demo",
    "run_mt_moon_demo",
]


@dataclass(frozen=True)
class _Rule:
    slug: str
    hints: tuple[str, ...]
    questions: tuple[str, ...]
    rule_body: str
    answer_key: str
    naive_answer: str
    prior_known: bool


_RULES: tuple[_Rule, ...] = (
    _Rule(
        slug="rule-null-comparison",
        hints=("null", "missing values"),
        questions=(
            "In SQL, how should a WHERE clause test whether a column is NULL?",
            "A SQL query uses WHERE deleted_at = NULL and returns no rows. "
            "What is the correct check?",
            "How do you filter rows with missing values in a SQL WHERE clause?",
        ),
        rule_body=(
            "SQL NULL comparison: test for missing values with IS NULL or IS NOT NULL "
            "in WHERE clauses; = NULL always evaluates to UNKNOWN."
        ),
        answer_key="IS NULL",
        naive_answer="Use WHERE column = NULL to match NULL values.",
        prior_known=False,
    ),
    _Rule(
        slug="rule-btree-index",
        hints=("index", "b-tree", "hash"),
        questions=(
            "Which PostgreSQL index type is best for equality and range lookups "
            "on a high-cardinality column?",
            "We run frequent range scans and equality filters on user_id in Postgres. "
            "Which index type fits?",
            "For high-cardinality equality and range predicates in PostgreSQL, "
            "should we pick B-tree or hash?",
        ),
        rule_body=(
            "PostgreSQL indexes: use a B-tree index for equality and range lookups on "
            "high-cardinality columns; hash indexes cannot serve range scans."
        ),
        answer_key="B-tree",
        naive_answer="Always use a hash index because it is faster than B-tree for every query.",
        prior_known=True,
    ),
    _Rule(
        slug="rule-tx-snapshot",
        hints=("snapshot", "isolation", "non-repeatable", "reads the same row"),
        questions=(
            "In PostgreSQL, a transaction reads the same row twice and sees different "
            "committed values. How do we get a stable snapshot?",
            "Which PostgreSQL isolation levels keep a single snapshot for the whole "
            "transaction instead of per-statement snapshots?",
            "How do we prevent non-repeatable reads caused by READ COMMITTED taking "
            "a new snapshot per statement in Postgres?",
        ),
        rule_body=(
            "PostgreSQL snapshots: READ COMMITTED takes a new snapshot per statement; "
            "use REPEATABLE READ or SERIALIZABLE to avoid non-repeatable reads."
        ),
        answer_key="REPEATABLE READ",
        naive_answer="READ COMMITTED already uses one fixed snapshot for the entire transaction.",
        prior_known=False,
    ),
    _Rule(
        slug="rule-pool-exhaustion",
        hints=("connection pool", "pool_size", "pool"),
        questions=(
            "What happens when every connection in a database connection pool is busy "
            "and another request arrives?",
            "Why do requests stall waiting for a database connection when pool_size "
            "is fully checked out?",
            "In a bounded DB connection pool, what occurs on checkout when all "
            "connections are in use?",
        ),
        rule_body=(
            "Connection pool exhaustion: when all connections are busy, new requests "
            "wait until one is released or pool_timeout expires."
        ),
        answer_key="pool_timeout",
        naive_answer=(
            "The pool opens unlimited extra connections beyond max_connections immediately."
        ),
        prior_known=False,
    ),
    _Rule(
        slug="rule-online-migration",
        hints=("not null column", "alter table", "migration", "backfill"),
        questions=(
            "How do you safely add a NOT NULL column to a large live PostgreSQL table "
            "without a long blocking table rewrite?",
            "What is the zero-downtime migration pattern for adding a NOT NULL column "
            "with a default in Postgres?",
            "Why does ALTER TABLE ADD COLUMN with NOT NULL block a huge table, "
            "and how do we avoid it?",
        ),
        rule_body=(
            "Online schema migration: add the column nullable, backfill in small batches, "
            "then add the NOT NULL constraint to avoid a blocking rewrite."
        ),
        answer_key="backfill",
        naive_answer=(
            "Add the NOT NULL column with a default in one ALTER TABLE statement at peak traffic."
        ),
        prior_known=False,
    ),
    _Rule(
        slug="rule-mvcc-vacuum",
        hints=("bloat", "dead tuples", "mvcc", "update and delete"),
        questions=(
            "Why do heavy UPDATE and DELETE workloads in PostgreSQL cause table bloat, "
            "and what reclaims the space?",
            "What happens to old row versions after UPDATE and DELETE in Postgres MVCC, "
            "and which command cleans them up?",
            "Dead tuples are accumulating in a PostgreSQL table after bulk updates. "
            "How is that space made reusable?",
        ),
        rule_body=(
            "PostgreSQL MVCC bloat: UPDATE and DELETE leave dead tuples; "
            "run VACUUM or autovacuum to make dead tuple space reusable."
        ),
        answer_key="VACUUM",
        naive_answer=(
            "Postgres overwrites dead tuples in place immediately, so no maintenance is needed."
        ),
        prior_known=False,
    ),
    _Rule(
        slug="rule-prepared-params",
        hints=("sql injection", "user-supplied", "user input", "concatenating"),
        questions=(
            "How should application code pass user-supplied values into SQL queries "
            "to prevent SQL injection?",
            "What is the recommended defense against SQL injection when building "
            "queries with user input?",
            "Instead of concatenating user input into SQL strings, what should "
            "application code use?",
        ),
        rule_body=(
            "SQL injection prevention: pass user values as bind parameters ($1, %s, ?) "
            "in parameterized queries instead of concatenating SQL strings."
        ),
        answer_key="bind parameters",
        naive_answer="Concatenate user input after replacing single quotes with two single quotes.",
        prior_known=True,
    ),
    _Rule(
        slug="rule-replication-lag",
        hints=("replica", "replication", "hot standby", "stale data"),
        questions=(
            "A read on a Postgres read replica misses a write that just committed "
            "on the primary. Why, and how do we fix it?",
            "Why can asynchronous streaming replication cause read-after-write misses "
            "on a hot standby, and what should the app do?",
            "Users update their profile and immediately reload from a replica, "
            "seeing stale data. What is the cause and fix?",
        ),
        rule_body=(
            "Read replica consistency: asynchronous replication lag can hide recent commits; "
            "read from the primary or wait for the commit LSN."
        ),
        answer_key="replication lag",
        naive_answer=(
            "Read replicas are strongly consistent by default, so check the ORM cache only."
        ),
        prior_known=False,
    ),
)

_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "the",
        "and",
        "or",
        "in",
        "on",
        "of",
        "to",
        "is",
        "are",
        "do",
        "does",
        "how",
        "what",
        "why",
        "we",
        "you",
        "it",
        "with",
        "for",
        "when",
        "that",
        "this",
    }
)


def _require_fresh_sessions(transcripts: TranscriptStore, session_ids: Iterable[str]) -> None:
    existing = [
        session_id for session_id in session_ids if transcripts.session_path(session_id).exists()
    ]
    if existing:
        raise ValueError(
            f"Demo sessions already exist in {transcripts.store.mem_dir}: {', '.join(existing)}. "
            "Run the demo against a fresh --root directory."
        )


def _memory_budget_dict(store: MemStore, text: str) -> dict[str, Any]:
    config = store.read_config()
    usage = ContextManager(store).measure(text)
    return {
        "lines": usage.lines,
        "max_lines": config.max_context_lines,
        "bytes": usage.bytes,
        "max_bytes": config.max_context_bytes,
        "estimated_tokens": usage.estimated_tokens,
        "within_budget": usage.within_budget,
    }


def run_mt_moon_demo(root: Path) -> dict[str, Any]:
    """Reproduce the Mt. Moon wrong-note correction end-to-end with ScriptedDreamer."""
    store = MemStore(root)
    capture = SessionCapture(store)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)
    _require_fresh_sessions(transcripts, (MT_MOON_SESSION_1, MT_MOON_SESSION_2))

    s1 = MT_MOON_SESSION_1
    evt_exit = capture.record_event(
        s1,
        "assistant",
        "message",
        "Walking out of the PokeCenter at the WEST entrance of Mt. Moon",
    )
    exit_ref = f"{s1}:{evt_exit.id}"
    wrong_note = capture.record_note(
        MT_MOON_WRONG_NOTE,
        s1,
        source_events=[exit_ref],
        tags=["mt-moon", "route"],
        verified=False,
    )
    capture.record_event(
        s1,
        "assistant",
        "message",
        "Saved note: PokeCenter is on the east side of Mt. Moon. Heading back east.",
    )
    ledge_refs: list[str] = []
    for attempt in range(1, MT_MOON_LEDGE_HITS + 1):
        ledge_event = capture.record_event(
            s1,
            "tool",
            "tool_result",
            f"Tried to go back east and hit the one-way ledge ({attempt}/{MT_MOON_LEDGE_HITS})",
            metadata={"blocked": True, "ledge_attempt": attempt},
        )
        ledge_refs.append(f"{s1}:{ledge_event.id}")

    evt_truth = capture.record_event(
        s1,
        "system",
        "feedback",
        "Ground truth: the PokeCenter is at the WEST entrance of Mt. Moon",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "Walked out at the WEST entrance; one-way ledges blocked return",
            }
        },
    )
    truth_ref = f"{s1}:{evt_truth.id}"

    before_dream_note = notes.get(wrong_note.id)
    if before_dream_note.status != "unverified" or "east side" not in before_dream_note.body:
        raise RuntimeError(
            "Mt. Moon demo setup failed: pre-dream note should be unverified and wrong"
        )
    if not transcripts.verify_chain(s1):
        raise RuntimeError("Mt. Moon demo setup failed: Session 1 transcript hash chain is invalid")

    run = run_dream(store, ScriptedDreamer())

    audit_stage = next((stage for stage in run.stages if stage["name"] == "audit"), {})
    corrections = [
        item
        for item in audit_stage.get("items", [])
        if item.get("note_id") == wrong_note.id
    ]
    if audit_stage.get("corrected") != 1 or len(corrections) != 1:
        raise RuntimeError(
            f"Mt. Moon audit failed: expected 1 correction for {wrong_note.id}, got {corrections}"
        )
    correction = corrections[0]
    if (
        correction.get("new_body") != MT_MOON_CORRECTED_NOTE
        or correction.get("new_status") != "verified"
        or correction.get("evidence_event") != truth_ref
        or "east side" in correction.get("new_body", "")
    ):
        raise RuntimeError(f"Mt. Moon audit correction is invalid: {correction}")

    repaired_note = notes.get(wrong_note.id)
    if (
        repaired_note.body != MT_MOON_CORRECTED_NOTE
        or "east side" in repaired_note.body
        or exit_ref not in repaired_note.source_events
        or truth_ref not in repaired_note.source_events
    ):
        raise RuntimeError(f"Mt. Moon stored note lost provenance or correction: {repaired_note}")

    try:
        page = wiki.get(MT_MOON_SLUG)
    except KeyError as exc:
        raise RuntimeError("Mt. Moon wiki page was not consolidated") from exc
    if (
        MT_MOON_CORRECTED_NOTE not in page.body
        or "east side" in page.body
        or wrong_note.id not in page.source_notes
        or exit_ref not in page.source_events
        or truth_ref not in page.source_events
    ):
        raise RuntimeError(f"Mt. Moon wiki page does not reflect the corrected route: {page.body}")

    if repaired_note.status != "stale":
        raise RuntimeError(
            "Expected corrected note to be archived after wiki consolidation, "
            f"got {repaired_note.status}"
        )

    memory_md = ContextManager(store).load(strict=True)
    memory_budget = _memory_budget_dict(store, memory_md)
    expected_pointer = f"- [[{MT_MOON_SLUG}]] — {MT_MOON_CORRECTED_NOTE}"
    if not memory_budget["within_budget"]:
        raise RuntimeError(f"Mt. Moon MEMORY.md exceeds budget: {memory_budget}")
    if "east side" in memory_md or MT_MOON_CORRECTED_NOTE not in memory_md:
        raise RuntimeError(
            f"Mt. Moon MEMORY.md missing corrected route or still wrong:\n{memory_md}"
        )

    search_hits = SearchEngine(store).query(
        "PokeCenter Mt. Moon west entrance route", limit=5, max_tokens=400
    )
    wiki_hit = next((hit for hit in search_hits if hit.doc_id == f"wiki:{MT_MOON_SLUG}"), None)
    if wiki_hit is None or "west side" not in wiki_hit.snippet:
        raise RuntimeError("Mt. Moon corrected wiki page is not retrievable via search()")

    capture.record_event(
        MT_MOON_SESSION_2,
        "user",
        "message",
        "Session 2: re-entering Mt. Moon and checking where the PokeCenter is",
    )
    session2 = capture.session_start()
    session2_memory = session2["memory_md"]
    if session2["warnings"] or not session2["budget"].within_budget:
        raise RuntimeError(f"Mt. Moon Session 2 context warnings: {session2['warnings']}")
    if "east side" in session2_memory:
        raise RuntimeError("Mt. Moon Session 2 context still contains the 'east side' claim")
    if expected_pointer not in session2_memory:
        raise RuntimeError(
            "Mt. Moon Session 2 context does not surface the corrected route pointer "
            f"{expected_pointer!r}:\n{session2_memory}"
        )

    return {
        "scenario": "mt-moon",
        "passed": True,
        "summary": (
            "Audited 'east side' -> 'west side' against transcript ground truth, "
            "consolidated into [[mt-moon]], and surfaced it in Session 2 context."
        ),
        "sessions": [s1, MT_MOON_SESSION_2],
        "transcript_events": transcripts.stats()["events"],
        "hash_chain_valid": True,
        "ledge_hits": MT_MOON_LEDGE_HITS,
        "ledge_events": ledge_refs,
        "note_id": wrong_note.id,
        "note_before_dream": before_dream_note.body,
        "note_after_audit": correction["new_body"],
        "audit": {
            "checked": audit_stage["checked"],
            "corrected": audit_stage["corrected"],
            "new_status": correction["new_status"],
            "evidence_event": correction["evidence_event"],
            "reason": correction["reason"],
        },
        "note_status_after_consolidation": repaired_note.status,
        "wiki_slug": MT_MOON_SLUG,
        "wiki_citations": list(page.source_events),
        "dream_run_id": run.run_id,
        "memory_md": {
            **memory_budget,
            "contains_east_side": "east side" in memory_md,
            "contains_corrected_route": MT_MOON_CORRECTED_NOTE in memory_md,
            "wiki_pointer": expected_pointer,
        },
        "session2_context": {
            "contains_east_side": "east side" in session2_memory,
            "contains_corrected_route": MT_MOON_CORRECTED_NOTE in session2_memory,
            "surfaces_wiki_pointer": expected_pointer in session2_memory,
            "warnings": list(session2["warnings"]),
        },
        "search_top_doc": search_hits[0].doc_id if search_hits else None,
    }


def _question_at(index: int) -> tuple[_Rule, str]:
    rule = _RULES[index % len(_RULES)]
    phrasing = rule.questions[(index // len(_RULES)) % len(rule.questions)]
    return rule, phrasing


def _topic_rule(question: str) -> _Rule | None:
    lowered = question.lower()
    best: tuple[int, _Rule] | None = None
    for rule in _RULES:
        for hint in rule.hints:
            if hint in lowered and (best is None or len(hint) > best[0]):
                best = (len(hint), rule)
    return best[1] if best is not None else None


def _overlap_score(question_tokens: set[str], text: str) -> int:
    text_tokens = set(tokenize(text))
    return len((question_tokens - _STOPWORDS) & (text_tokens - _STOPWORDS))


def _extract_memory_answer(
    question: str,
    rule: _Rule,
    memory_md: str,
    search_snippets: list[tuple[str, str]],
) -> tuple[str | None, str | None, str | None]:
    question_tokens = set(tokenize(question))
    candidates: list[tuple[int, str, str | None]] = []

    for line in memory_md.split("\n"):
        stripped = line.strip()
        if not stripped.startswith("- ") or rule.answer_key not in stripped:
            continue
        overlap = _overlap_score(question_tokens, stripped)
        if f"[[{rule.slug}]]" in stripped or overlap >= 3:
            candidates.append((overlap, "memory_md", None))

    for doc_id, snippet in search_snippets:
        if rule.answer_key in snippet:
            score = _overlap_score(question_tokens, snippet)
            if score >= 2:
                candidates.append((score, "search", doc_id))

    if not candidates:
        return None, None, None
    candidates.sort(key=lambda item: item[0], reverse=True)
    _, source, doc_id = candidates[0]
    return rule.rule_body, source, doc_id


def _record_noise_notes(
    capture: SessionCapture,
    session_id: str,
    start_index: int,
    count: int,
) -> list[str]:
    note_ids: list[str] = []
    for offset in range(count):
        i = start_index + offset
        topic = i % CL_NOISE_TAG_COUNT
        event = capture.record_event(
            session_id,
            "tool",
            "tool_result",
            f"telemetry tick {i:04d}: worker-{i % 13} batch {7000 + i} ok",
            metadata={"tick": i, "shard": topic},
        )
        body = (
            f"Scratch telemetry {i:04d}: worker-{i % 13} batch {7000 + i} finished "
            f"in {15 + (i % 40)}ms; tmp_{(i * 37) % 997} cleaned."
        )
        note = capture.record_note(
            body,
            session_id,
            source_events=[f"{session_id}:{event.id}"],
            tags=[f"noise-{topic:03d}", "scratch"],
            verified=False,
        )
        note_ids.append(note.id)
    return note_ids


def _run_qa_session(
    store: MemStore,
    session_id: str,
    questions: int,
    noise_start: int,
    noise_count: int,
    rule_notes: dict[str, list[str]],
) -> dict[str, Any]:
    capture = SessionCapture(store)
    notes = NoteStore(store)
    search = SearchEngine(store)

    correct = 0
    from_memory_md = 0
    from_search = 0
    newly_learned: list[str] = []
    noise_per_question = noise_count // questions
    noise_remainder = noise_count % questions
    noise_cursor = noise_start

    for index in range(questions):
        rule, question = _question_at(index)
        bundle = capture.session_start()
        if bundle["warnings"] or not bundle["budget"].within_budget:
            raise RuntimeError(
                f"Session {session_id} started with invalid context: {bundle['warnings']}"
            )
        hits = search.query(
            question,
            limit=CL_MEMORY_SEARCH_LIMIT,
            max_tokens=CL_MEMORY_SEARCH_TOKENS,
        )
        snippets = [(hit.doc_id, hit.snippet) for hit in hits]

        q_event = capture.record_event(session_id, "user", "message", question)
        matched = _topic_rule(question)
        answer: str | None = None
        source = "parametric"
        cited_doc: str | None = None
        if matched is not None:
            answer, source, cited_doc = _extract_memory_answer(
                question, matched, bundle["memory_md"], snippets
            )
        if answer is None:
            answer = rule.rule_body if rule.prior_known else rule.naive_answer
            source = "parametric"
            cited_doc = None

        is_correct = matched is rule and answer == rule.rule_body
        cited_note_ids: list[str] = []
        if is_correct:
            correct += 1
            if source == "memory_md":
                from_memory_md += 1
            elif source == "search":
                from_search += 1
            cited_note_ids = list(rule_notes.get(rule.slug, []))
            if cited_doc is not None and cited_doc.startswith("note:"):
                note_id = cited_doc.removeprefix("note:")
                if note_id not in cited_note_ids:
                    cited_note_ids.append(note_id)

        capture.record_event(
            session_id,
            "assistant",
            "message",
            f"Answer ({source}): {answer}",
            metadata={"rule": rule.slug, "source": source, "cited_doc": cited_doc},
        )

        if is_correct:
            capture.record_feedback(
                session_id,
                f"Grader: correct. {rule.rule_body}",
                correct=True,
                note_ids=cited_note_ids,
            )
            for note_id in cited_note_ids:
                notes.update(note_id, increment_use=True)
        else:
            capture.record_feedback(
                session_id,
                f"Grader: incorrect. Expected rule: {rule.rule_body}",
                correct=False,
            )
            truth_event = capture.record_event(
                session_id,
                "user",
                "feedback",
                f"Ground-truth rule for {rule.slug}: {rule.rule_body}",
                metadata={"rule": rule.slug, "answer_key": rule.answer_key},
            )
            note = capture.record_note(
                rule.rule_body,
                session_id,
                source_events=[f"{session_id}:{q_event.id}", f"{session_id}:{truth_event.id}"],
                tags=[rule.slug, "database", "rule"],
                verified=False,
            )
            capture.record_feedback(
                session_id,
                f"Verified rule after grader feedback: {rule.rule_body}",
                correct=True,
                note_ids=[note.id],
            )
            rule_notes.setdefault(rule.slug, []).append(note.id)
            newly_learned.append(rule.slug)

        extra_noise = noise_per_question + (1 if index < noise_remainder else 0)
        if extra_noise:
            _record_noise_notes(capture, session_id, noise_cursor, extra_noise)
            noise_cursor += extra_noise

    if noise_cursor != noise_start + noise_count:
        raise RuntimeError(f"Session {session_id} noise accounting mismatch")

    total_notes = len(notes.list())
    return {
        "session": session_id,
        "correct": correct,
        "total": questions,
        "accuracy": correct / questions,
        "answers_from_memory_md": from_memory_md,
        "answers_from_search": from_search,
        "newly_learned_rules": sorted(set(newly_learned)),
        "notes_in_store": total_notes,
    }


def run_continual_learning_demo(root: Path, questions: int = 40) -> dict[str, Any]:
    """Reproduce CL-Bench-style cross-session learning over recurring DB rules plus noise."""
    if isinstance(questions, bool) or not isinstance(questions, int) or questions < 1:
        raise ValueError(f"questions must be a positive int, got {questions!r}")

    store = MemStore(root)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)
    context = ContextManager(store)
    search = SearchEngine(store)
    _require_fresh_sessions(transcripts, CL_SESSIONS)

    baseline_correct = sum(
        1 for rule, _ in (_question_at(i) for i in range(questions)) if rule.prior_known
    )
    baseline_accuracy = baseline_correct / questions

    rule_notes: dict[str, list[str]] = {}
    session_reports: list[dict[str, Any]] = []
    dream_rounds: list[dict[str, Any]] = []
    noise_cursor = 0

    for round_index, session_id in enumerate(CL_SESSIONS):
        noise_count = CL_NOISE_NOTES_PER_SESSION[round_index]
        report = _run_qa_session(
            store,
            session_id,
            questions,
            noise_start=noise_cursor,
            noise_count=noise_count,
            rule_notes=rule_notes,
        )
        noise_cursor += noise_count

        run = run_dream(store, ScriptedDreamer())
        memory_md = context.load(strict=True)
        budget = _memory_budget_dict(store, memory_md)
        if not budget["within_budget"]:
            raise RuntimeError(
                f"MEMORY.md over budget after dream round {round_index + 1}: {budget}"
            )
        report["dream_run_id"] = run.run_id
        report["memory_after_dream"] = budget
        session_reports.append(report)
        dream_rounds.append(
            {
                "round": round_index + 1,
                "session": session_id,
                "run_id": run.run_id,
                "wiki_pages": len(wiki.list()),
                "memory_lines": budget["lines"],
                "memory_bytes": budget["bytes"],
                "within_budget": budget["within_budget"],
            }
        )

    all_notes = notes.list()
    distinct_bodies = len({note.body for note in all_notes})
    learned_slugs = sorted(rule_notes)
    final_bundle = SessionCapture(store).session_start()
    final_memory = final_bundle["memory_md"]
    final_budget = _memory_budget_dict(store, final_memory)

    promoted_rules: list[str] = []
    searchable_rules: list[str] = []
    for slug in learned_slugs:
        rule = next(item for item in _RULES if item.slug == slug)
        if f"[[{slug}]]" in final_memory and rule.answer_key in final_memory:
            promoted_rules.append(slug)
        hits = search.query(rule.questions[0], limit=5, max_tokens=500)
        if any(
            hit.doc_id in {f"wiki:{slug}", *(f"note:{nid}" for nid in rule_notes[slug])}
            and rule.answer_key in hit.snippet
            for hit in hits
        ):
            searchable_rules.append(slug)

    if not promoted_rules or set(promoted_rules) != set(learned_slugs):
        raise RuntimeError(
            f"Not all verified rules were promoted into session_start() context: "
            f"promoted={promoted_rules}, learned={learned_slugs}"
        )
    if set(searchable_rules) != set(learned_slugs):
        raise RuntimeError(
            f"Not all verified rules were retrievable via search(): "
            f"searchable={searchable_rules}, learned={learned_slugs}"
        )
    if len(all_notes) <= 300 or distinct_bodies != len(all_notes):
        raise RuntimeError(
            f"Expected >300 distinct notes, got total={len(all_notes)}, distinct={distinct_bodies}"
        )

    later_accuracy = session_reports[-1]["accuracy"]
    first_session_accuracy = session_reports[0]["accuracy"]
    improved = later_accuracy > baseline_accuracy
    if not improved or later_accuracy <= first_session_accuracy:
        raise RuntimeError(
            f"Expected later-session accuracy ({later_accuracy:.3f}) to exceed both "
            f"stateless baseline ({baseline_accuracy:.3f}) and "
            f"first session ({first_session_accuracy:.3f})"
        )
    if final_bundle["warnings"] or not final_budget["within_budget"]:
        raise RuntimeError(f"Final MEMORY.md failed budget check: {final_budget}")

    bloat = wiki.bloat_check()
    total_events = transcripts.stats()["events"]
    summary = (
        f"Accuracy rose from {baseline_accuracy:.1%} (stateless) to {later_accuracy:.1%} "
        f"across {len(CL_SESSIONS)} sessions with {len(all_notes)} distinct notes "
        f"({noise_cursor} noisy); MEMORY.md stayed at {final_budget['lines']}/"
        f"{final_budget['max_lines']} lines and {final_budget['bytes']}/"
        f"{final_budget['max_bytes']} bytes across {len(dream_rounds)} dream rounds."
    )
    return {
        "scenario": "continual-learning",
        "passed": True,
        "summary": summary,
        "questions_per_session": questions,
        "rule_patterns": len(_RULES),
        "sessions": list(CL_SESSIONS),
        "baseline": {
            "correct": baseline_correct,
            "total": questions,
            "accuracy": baseline_accuracy,
        },
        "session_accuracies": [
            {
                "session": item["session"],
                "correct": item["correct"],
                "total": item["total"],
                "accuracy": item["accuracy"],
                "answers_from_memory_md": item["answers_from_memory_md"],
                "answers_from_search": item["answers_from_search"],
            }
            for item in session_reports
        ],
        "later_session_accuracy": later_accuracy,
        "accuracy_improvement": later_accuracy - baseline_accuracy,
        "improved": improved,
        "notes_total": len(all_notes),
        "noise_notes": noise_cursor,
        "distinct_note_bodies": distinct_bodies,
        "rules_learned": len(learned_slugs),
        "rules_promoted_in_memory": promoted_rules,
        "rules_searchable": searchable_rules,
        "rule_note_ids": {slug: list(ids) for slug, ids in sorted(rule_notes.items())},
        "dream_rounds": dream_rounds,
        "memory_md": final_budget,
        "transcript_events": total_events,
        "borges_warning": bool(bloat["borges_warning"]),
    }


def run_demo(root: Path, scenario: str = "all") -> dict[str, Any]:
    """Run one or all E2E demo scenarios against ``<root>/.mem/``.

    Returns a summary dict with ``passed: True`` when every requested scenario's
    assertions hold. Raises ValueError for unknown scenarios or invalid inputs and
    RuntimeError when any scenario post-condition fails.
    """
    if scenario not in SCENARIOS:
        raise ValueError(f"Unknown demo scenario {scenario!r}; expected one of {list(SCENARIOS)}")
    root_path = Path(root)
    results: dict[str, Any] = {}
    if scenario in {"all", "mt-moon"}:
        results["mt-moon"] = run_mt_moon_demo(root_path)
    if scenario in {"all", "continual-learning"}:
        results["continual-learning"] = run_continual_learning_demo(root_path)

    store = MemStore(root_path)
    counts = Counter(note.status for note in NoteStore(store).list())
    summary = " | ".join(item["summary"] for item in results.values())
    return {
        "scenario": scenario,
        "passed": True,
        "summary": summary,
        "scenarios": results,
        "store": {
            "root": str(store.root),
            "mem_dir": str(store.mem_dir),
            "sessions": len(TranscriptStore(store).list_sessions()),
            "notes": sum(counts.values()),
            "notes_by_status": dict(sorted(counts.items())),
            "wiki_pages": len(WikiStore(store).list()),
            "memory_md": _memory_budget_dict(store, ContextManager(store).load(strict=True)),
        },
    }
