import fs from "node:fs";

import { SessionCapture } from "./capture.js";
import { ContextManager } from "./context.js";
import { runDream } from "./dream.js";
import { pyStrip } from "./frontmatter.js";
import { ScriptedDreamer } from "./llm/index.js";
import { typeName } from "./llm/base.js";
import type { NoteStatus } from "./models.js";
import { NoteStore } from "./notes.js";
import { SearchEngine, tokenize } from "./search.js";
import { MemStore } from "./store.js";
import { TranscriptStore } from "./transcripts.js";
import { WikiNotFoundError, WikiStore } from "./wiki.js";

export const SCENARIOS = ["all", "mt-moon", "continual-learning"] as const;
export type DemoScenario = (typeof SCENARIOS)[number];

export const MT_MOON_SESSION_1 = "mt-moon-1";
export const MT_MOON_SESSION_2 = "mt-moon-2";
export const MT_MOON_SLUG = "mt-moon";
export const MT_MOON_WRONG_NOTE = "PokeCenter is on the east side of Mt. Moon";
export const MT_MOON_CORRECTED_NOTE = "PokeCenter is on the west side of Mt. Moon";
export const MT_MOON_LEDGE_HITS = 3;

export const CL_SESSIONS = ["cl-s1", "cl-s2", "cl-s3"] as const;
export const CL_NOISE_NOTES_PER_SESSION = [110, 110, 100] as const;
export const CL_NOISE_TAG_COUNT = 24;
export const CL_MEMORY_SEARCH_LIMIT = 5;
export const CL_MEMORY_SEARCH_TOKENS = 600;

interface Rule {
  slug: string;
  hints: readonly string[];
  questions: readonly string[];
  rule_body: string;
  answer_key: string;
  naive_answer: string;
  prior_known: boolean;
}

const RULES: readonly Rule[] = [
  {
    slug: "rule-null-comparison",
    hints: ["null", "missing values"],
    questions: [
      "In SQL, how should a WHERE clause test whether a column is NULL?",
      "A SQL query uses WHERE deleted_at = NULL and returns no rows. What is the correct check?",
      "How do you filter rows with missing values in a SQL WHERE clause?",
    ],
    rule_body:
      "SQL NULL comparison: test for missing values with IS NULL or IS NOT NULL " +
      "in WHERE clauses; = NULL always evaluates to UNKNOWN.",
    answer_key: "IS NULL",
    naive_answer: "Use WHERE column = NULL to match NULL values.",
    prior_known: false,
  },
  {
    slug: "rule-btree-index",
    hints: ["index", "b-tree", "hash"],
    questions: [
      "Which PostgreSQL index type is best for equality and range lookups on a high-cardinality column?",
      "We run frequent range scans and equality filters on user_id in Postgres. Which index type fits?",
      "For high-cardinality equality and range predicates in PostgreSQL, should we pick B-tree or hash?",
    ],
    rule_body:
      "PostgreSQL indexes: use a B-tree index for equality and range lookups on " +
      "high-cardinality columns; hash indexes cannot serve range scans.",
    answer_key: "B-tree",
    naive_answer: "Always use a hash index because it is faster than B-tree for every query.",
    prior_known: true,
  },
  {
    slug: "rule-tx-snapshot",
    hints: ["snapshot", "isolation", "non-repeatable", "reads the same row"],
    questions: [
      "In PostgreSQL, a transaction reads the same row twice and sees different committed values. How do we get a stable snapshot?",
      "Which PostgreSQL isolation levels keep a single snapshot for the whole transaction instead of per-statement snapshots?",
      "How do we prevent non-repeatable reads caused by READ COMMITTED taking a new snapshot per statement in Postgres?",
    ],
    rule_body:
      "PostgreSQL snapshots: READ COMMITTED takes a new snapshot per statement; " +
      "use REPEATABLE READ or SERIALIZABLE to avoid non-repeatable reads.",
    answer_key: "REPEATABLE READ",
    naive_answer: "READ COMMITTED already uses one fixed snapshot for the entire transaction.",
    prior_known: false,
  },
  {
    slug: "rule-pool-exhaustion",
    hints: ["connection pool", "pool_size", "pool"],
    questions: [
      "What happens when every connection in a database connection pool is busy and another request arrives?",
      "Why do requests stall waiting for a database connection when pool_size is fully checked out?",
      "In a bounded DB connection pool, what occurs on checkout when all connections are in use?",
    ],
    rule_body:
      "Connection pool exhaustion: when all connections are busy, new requests " +
      "wait until one is released or pool_timeout expires.",
    answer_key: "pool_timeout",
    naive_answer: "The pool opens unlimited extra connections beyond max_connections immediately.",
    prior_known: false,
  },
  {
    slug: "rule-online-migration",
    hints: ["not null column", "alter table", "migration", "backfill"],
    questions: [
      "How do you safely add a NOT NULL column to a large live PostgreSQL table without a long blocking table rewrite?",
      "What is the zero-downtime migration pattern for adding a NOT NULL column with a default in Postgres?",
      "Why does ALTER TABLE ADD COLUMN with NOT NULL block a huge table, and how do we avoid it?",
    ],
    rule_body:
      "Online schema migration: add the column nullable, backfill in small batches, " +
      "then add the NOT NULL constraint to avoid a blocking rewrite.",
    answer_key: "backfill",
    naive_answer: "Add the NOT NULL column with a default in one ALTER TABLE statement at peak traffic.",
    prior_known: false,
  },
  {
    slug: "rule-mvcc-vacuum",
    hints: ["bloat", "dead tuples", "mvcc", "update and delete"],
    questions: [
      "Why do heavy UPDATE and DELETE workloads in PostgreSQL cause table bloat, and what reclaims the space?",
      "What happens to old row versions after UPDATE and DELETE in Postgres MVCC, and which command cleans them up?",
      "Dead tuples are accumulating in a PostgreSQL table after bulk updates. How is that space made reusable?",
    ],
    rule_body:
      "PostgreSQL MVCC bloat: UPDATE and DELETE leave dead tuples; " +
      "run VACUUM or autovacuum to make dead tuple space reusable.",
    answer_key: "VACUUM",
    naive_answer: "Postgres overwrites dead tuples in place immediately, so no maintenance is needed.",
    prior_known: false,
  },
  {
    slug: "rule-prepared-params",
    hints: ["sql injection", "user-supplied", "user input", "concatenating"],
    questions: [
      "How should application code pass user-supplied values into SQL queries to prevent SQL injection?",
      "What is the recommended defense against SQL injection when building queries with user input?",
      "Instead of concatenating user input into SQL strings, what should application code use?",
    ],
    rule_body:
      "SQL injection prevention: pass user values as bind parameters ($1, %s, ?) " +
      "in parameterized queries instead of concatenating SQL strings.",
    answer_key: "bind parameters",
    naive_answer: "Concatenate user input after replacing single quotes with two single quotes.",
    prior_known: true,
  },
  {
    slug: "rule-replication-lag",
    hints: ["replica", "replication", "hot standby", "stale data"],
    questions: [
      "A read on a Postgres read replica misses a write that just committed on the primary. Why, and how do we fix it?",
      "Why can asynchronous streaming replication cause read-after-write misses on a hot standby, and what should the app do?",
      "Users update their profile and immediately reload from a replica, seeing stale data. What is the cause and fix?",
    ],
    rule_body:
      "Read replica consistency: asynchronous replication lag can hide recent commits; " +
      "read from the primary or wait for the commit LSN.",
    answer_key: "replication lag",
    naive_answer: "Read replicas are strongly consistent by default, so check the ORM cache only.",
    prior_known: false,
  },
];

const STOPWORDS: ReadonlySet<string> = new Set([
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
]);

export interface MemoryBudgetDict {
  lines: number;
  max_lines: number;
  bytes: number;
  max_bytes: number;
  estimated_tokens: number;
  within_budget: boolean;
}

export interface MtMoonDemoResult {
  scenario: "mt-moon";
  passed: true;
  summary: string;
  sessions: string[];
  transcript_events: number;
  hash_chain_valid: true;
  ledge_hits: number;
  ledge_events: string[];
  note_id: string;
  note_before_dream: string;
  note_after_audit: string;
  audit: {
    checked: number;
    corrected: number;
    new_status: string;
    evidence_event: string;
    reason: string;
  };
  note_status_after_consolidation: NoteStatus;
  wiki_slug: string;
  wiki_citations: string[];
  dream_run_id: string;
  memory_md: MemoryBudgetDict & {
    contains_east_side: boolean;
    contains_corrected_route: boolean;
    wiki_pointer: string;
  };
  session2_context: {
    contains_east_side: boolean;
    contains_corrected_route: boolean;
    surfaces_wiki_pointer: boolean;
    warnings: string[];
  };
  search_top_doc: string | null;
}

export interface ContinualLearningSessionAccuracy {
  session: string;
  correct: number;
  total: number;
  accuracy: number;
  answers_from_memory_md: number;
  answers_from_search: number;
}

export interface ContinualLearningDreamRound {
  round: number;
  session: string;
  run_id: string;
  wiki_pages: number;
  memory_lines: number;
  memory_bytes: number;
  within_budget: boolean;
}

export interface ContinualLearningDemoResult {
  scenario: "continual-learning";
  passed: true;
  summary: string;
  questions_per_session: number;
  rule_patterns: number;
  sessions: string[];
  baseline: {
    correct: number;
    total: number;
    accuracy: number;
  };
  session_accuracies: ContinualLearningSessionAccuracy[];
  later_session_accuracy: number;
  accuracy_improvement: number;
  improved: boolean;
  notes_total: number;
  noise_notes: number;
  distinct_note_bodies: number;
  rules_learned: number;
  rules_promoted_in_memory: string[];
  rules_searchable: string[];
  rule_note_ids: Record<string, string[]>;
  dream_rounds: ContinualLearningDreamRound[];
  memory_md: MemoryBudgetDict;
  transcript_events: number;
  borges_warning: boolean;
}

export interface DemoStoreSummary {
  root: string;
  mem_dir: string;
  sessions: number;
  notes: number;
  notes_by_status: Record<string, number>;
  wiki_pages: number;
  memory_md: MemoryBudgetDict;
}

export interface DemoResult {
  scenario: DemoScenario;
  passed: true;
  summary: string;
  scenarios: {
    "mt-moon"?: MtMoonDemoResult;
    "continual-learning"?: ContinualLearningDemoResult;
  };
  store: DemoStoreSummary;
}

type AnswerSource = "memory_md" | "search" | "parametric";

interface SessionReport extends ContinualLearningSessionAccuracy {
  newly_learned_rules: string[];
  notes_in_store: number;
  dream_run_id?: string;
  memory_after_dream?: MemoryBudgetDict;
}

function compareCodePoints(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  for (;;) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done === true && nextB.done === true) {
      return 0;
    }
    if (nextA.done === true) {
      return -1;
    }
    if (nextB.done === true) {
      return 1;
    }
    const cpA = nextA.value.codePointAt(0) ?? 0;
    const cpB = nextB.value.codePointAt(0) ?? 0;
    if (cpA !== cpB) {
      return cpA - cpB;
    }
  }
}

function requireRoot(root: unknown): string {
  if (typeof root !== "string" || !pyStrip(root)) {
    throw new Error(`root must be a non-empty path string, got ${typeName(root)}`);
  }
  return root;
}

function requireFreshSessions(transcripts: TranscriptStore, sessionIds: Iterable<string>): void {
  const existing: string[] = [];
  for (const sessionId of sessionIds) {
    if (fs.existsSync(transcripts.sessionPath(sessionId))) {
      existing.push(sessionId);
    }
  }
  if (existing.length > 0) {
    throw new Error(
      `Demo sessions already exist in ${transcripts.store.memDir}: ${existing.join(", ")}. ` +
        "Run the demo against a fresh --root directory.",
    );
  }
}

function memoryBudgetDict(store: MemStore, text: string): MemoryBudgetDict {
  const config = store.readConfig();
  const usage = new ContextManager(store).measure(text);
  return {
    lines: usage.lines,
    max_lines: config.max_context_lines,
    bytes: usage.bytes,
    max_bytes: config.max_context_bytes,
    estimated_tokens: usage.estimated_tokens,
    within_budget: usage.within_budget,
  };
}

function questionAt(index: number): [Rule, string] {
  const rule = RULES[index % RULES.length];
  const phrasing = rule.questions[Math.floor(index / RULES.length) % rule.questions.length];
  return [rule, phrasing];
}

function topicRule(question: string): Rule | null {
  const lowered = question.toLowerCase();
  let best: [number, Rule] | null = null;
  for (const rule of RULES) {
    for (const hint of rule.hints) {
      if (lowered.includes(hint) && (best === null || hint.length > best[0])) {
        best = [hint.length, rule];
      }
    }
  }
  return best !== null ? best[1] : null;
}

function overlapScore(questionTokens: ReadonlySet<string>, text: string): number {
  const textTokens = new Set(tokenize(text));
  let score = 0;
  for (const token of questionTokens) {
    if (!STOPWORDS.has(token) && textTokens.has(token)) {
      score += 1;
    }
  }
  return score;
}

function extractMemoryAnswer(
  question: string,
  rule: Rule,
  memoryMd: string,
  searchSnippets: Array<[string, string]>,
): [string | null, AnswerSource | null, string | null] {
  const questionTokens = new Set(tokenize(question));
  const candidates: Array<[number, "memory_md" | "search", string | null]> = [];

  for (const line of memoryMd.split("\n")) {
    const stripped = pyStrip(line);
    if (!stripped.startsWith("- ") || !stripped.includes(rule.answer_key)) {
      continue;
    }
    const overlap = overlapScore(questionTokens, stripped);
    if (stripped.includes(`[[${rule.slug}]]`) || overlap >= 3) {
      candidates.push([overlap, "memory_md", null]);
    }
  }

  for (const [docId, snippet] of searchSnippets) {
    if (snippet.includes(rule.answer_key)) {
      const score = overlapScore(questionTokens, snippet);
      if (score >= 2) {
        candidates.push([score, "search", docId]);
      }
    }
  }

  if (candidates.length === 0) {
    return [null, null, null];
  }
  candidates.sort((a, b) => b[0] - a[0]);
  const [, source, docId] = candidates[0];
  return [rule.rule_body, source, docId];
}

function recordNoiseNotes(
  capture: SessionCapture,
  sessionId: string,
  startIndex: number,
  count: number,
): string[] {
  const noteIds: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const i = startIndex + offset;
    const topic = i % CL_NOISE_TAG_COUNT;
    const event = capture.recordEvent(
      sessionId,
      "tool",
      "tool_result",
      `telemetry tick ${String(i).padStart(4, "0")}: worker-${i % 13} batch ${7000 + i} ok`,
      { tick: i, shard: topic },
    );
    const body =
      `Scratch telemetry ${String(i).padStart(4, "0")}: worker-${i % 13} batch ${7000 + i} finished ` +
      `in ${15 + (i % 40)}ms; tmp_${(i * 37) % 997} cleaned.`;
    const note = capture.recordNote(
      body,
      sessionId,
      [`${sessionId}:${event.id}`],
      [`noise-${String(topic).padStart(3, "0")}`, "scratch"],
      false,
    );
    noteIds.push(note.id);
  }
  return noteIds;
}

function runQaSession(
  store: MemStore,
  sessionId: string,
  questions: number,
  noiseStart: number,
  noiseCount: number,
  ruleNotes: Map<string, string[]>,
): SessionReport {
  const capture = new SessionCapture(store);
  const notes = new NoteStore(store);
  const search = new SearchEngine(store);

  let correct = 0;
  let fromMemoryMd = 0;
  let fromSearch = 0;
  const newlyLearned: string[] = [];
  const noisePerQuestion = Math.floor(noiseCount / questions);
  const noiseRemainder = noiseCount % questions;
  let noiseCursor = noiseStart;

  for (let index = 0; index < questions; index += 1) {
    const [rule, question] = questionAt(index);
    const bundle = capture.sessionStart();
    if (bundle.warnings.length > 0 || !bundle.budget.within_budget) {
      throw new Error(`Session ${sessionId} started with invalid context: ${bundle.warnings.join("; ")}`);
    }
    const hits = search.query(question, {
      limit: CL_MEMORY_SEARCH_LIMIT,
      maxTokens: CL_MEMORY_SEARCH_TOKENS,
    });
    const snippets: Array<[string, string]> = hits.map((hit) => [hit.doc_id, hit.snippet]);

    const qEvent = capture.recordEvent(sessionId, "user", "message", question);
    const matched = topicRule(question);
    let answer: string | null = null;
    let source: AnswerSource = "parametric";
    let citedDoc: string | null = null;
    if (matched !== null) {
      const [extractedAnswer, extractedSource, extractedDoc] = extractMemoryAnswer(
        question,
        matched,
        bundle.memory_md,
        snippets,
      );
      answer = extractedAnswer;
      source = extractedSource ?? "parametric";
      citedDoc = extractedDoc;
    }
    if (answer === null) {
      answer = rule.prior_known ? rule.rule_body : rule.naive_answer;
      source = "parametric";
      citedDoc = null;
    }

    const isCorrect = matched === rule && answer === rule.rule_body;
    const citedNoteIds: string[] = [];
    if (isCorrect) {
      correct += 1;
      if (source === "memory_md") {
        fromMemoryMd += 1;
      } else if (source === "search") {
        fromSearch += 1;
      }
      citedNoteIds.push(...(ruleNotes.get(rule.slug) ?? []));
      if (citedDoc !== null && citedDoc.startsWith("note:")) {
        const noteId = citedDoc.slice("note:".length);
        if (!citedNoteIds.includes(noteId)) {
          citedNoteIds.push(noteId);
        }
      }
    }

    capture.recordEvent(sessionId, "assistant", "message", `Answer (${source}): ${answer}`, {
      rule: rule.slug,
      source,
      cited_doc: citedDoc,
    });

    if (isCorrect) {
      capture.recordFeedback(sessionId, `Grader: correct. ${rule.rule_body}`, true, citedNoteIds);
      for (const noteId of citedNoteIds) {
        notes.update(noteId, { incrementUse: true });
      }
    } else {
      capture.recordFeedback(sessionId, `Grader: incorrect. Expected rule: ${rule.rule_body}`, false);
      const truthEvent = capture.recordEvent(
        sessionId,
        "user",
        "feedback",
        `Ground-truth rule for ${rule.slug}: ${rule.rule_body}`,
        { rule: rule.slug, answer_key: rule.answer_key },
      );
      const note = capture.recordNote(
        rule.rule_body,
        sessionId,
        [`${sessionId}:${qEvent.id}`, `${sessionId}:${truthEvent.id}`],
        [rule.slug, "database", "rule"],
        false,
      );
      capture.recordFeedback(
        sessionId,
        `Verified rule after grader feedback: ${rule.rule_body}`,
        true,
        [note.id],
      );
      const existing = ruleNotes.get(rule.slug);
      if (existing === undefined) {
        ruleNotes.set(rule.slug, [note.id]);
      } else {
        existing.push(note.id);
      }
      newlyLearned.push(rule.slug);
    }

    const extraNoise = noisePerQuestion + (index < noiseRemainder ? 1 : 0);
    if (extraNoise > 0) {
      recordNoiseNotes(capture, sessionId, noiseCursor, extraNoise);
      noiseCursor += extraNoise;
    }
  }

  if (noiseCursor !== noiseStart + noiseCount) {
    throw new Error(`Session ${sessionId} noise accounting mismatch`);
  }

  return {
    session: sessionId,
    correct,
    total: questions,
    accuracy: correct / questions,
    answers_from_memory_md: fromMemoryMd,
    answers_from_search: fromSearch,
    newly_learned_rules: [...new Set(newlyLearned)].sort(compareCodePoints),
    notes_in_store: notes.list().length,
  };
}

function setEquals(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

export async function runMtMoonDemo(root: string): Promise<MtMoonDemoResult> {
  const store = new MemStore(requireRoot(root));
  const capture = new SessionCapture(store);
  const transcripts = new TranscriptStore(store);
  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);
  requireFreshSessions(transcripts, [MT_MOON_SESSION_1, MT_MOON_SESSION_2]);

  const s1 = MT_MOON_SESSION_1;
  const evtExit = capture.recordEvent(
    s1,
    "assistant",
    "message",
    "Walking out of the PokeCenter at the WEST entrance of Mt. Moon",
  );
  const exitRef = `${s1}:${evtExit.id}`;
  const wrongNote = capture.recordNote(
    MT_MOON_WRONG_NOTE,
    s1,
    [exitRef],
    ["mt-moon", "route"],
    false,
  );
  capture.recordEvent(
    s1,
    "assistant",
    "message",
    "Saved note: PokeCenter is on the east side of Mt. Moon. Heading back east.",
  );
  const ledgeRefs: string[] = [];
  for (let attempt = 1; attempt <= MT_MOON_LEDGE_HITS; attempt += 1) {
    const ledgeEvent = capture.recordEvent(
      s1,
      "tool",
      "tool_result",
      `Tried to go back east and hit the one-way ledge (${attempt}/${MT_MOON_LEDGE_HITS})`,
      { blocked: true, ledge_attempt: attempt },
    );
    ledgeRefs.push(`${s1}:${ledgeEvent.id}`);
  }

  const evtTruth = capture.recordEvent(
    s1,
    "system",
    "feedback",
    "Ground truth: the PokeCenter is at the WEST entrance of Mt. Moon",
    {
      correction: {
        contains: "east side",
        replace_with: "west side",
        reason: "Walked out at the WEST entrance; one-way ledges blocked return",
      },
    },
  );
  const truthRef = `${s1}:${evtTruth.id}`;

  const beforeDreamNote = notes.get(wrongNote.id);
  if (beforeDreamNote.status !== "unverified" || !beforeDreamNote.body.includes("east side")) {
    throw new Error("Mt. Moon demo setup failed: pre-dream note should be unverified and wrong");
  }
  if (!transcripts.verifyChain(s1)) {
    throw new Error("Mt. Moon demo setup failed: Session 1 transcript hash chain is invalid");
  }

  const run = await runDream(store, new ScriptedDreamer());

  const auditStage = run.stages.find((stage) => stage.name === "audit") ?? {};
  const rawItems = Array.isArray(auditStage.items) ? auditStage.items : [];
  const corrections = rawItems.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && (item as Record<string, unknown>).note_id === wrongNote.id,
  );
  if (auditStage.corrected !== 1 || corrections.length !== 1) {
    throw new Error(
      `Mt. Moon audit failed: expected 1 correction for ${wrongNote.id}, got ${JSON.stringify(corrections)}`,
    );
  }
  const correction = corrections[0];
  if (
    correction.new_body !== MT_MOON_CORRECTED_NOTE ||
    correction.new_status !== "verified" ||
    correction.evidence_event !== truthRef ||
    typeof correction.reason !== "string" ||
    typeof auditStage.checked !== "number"
  ) {
    throw new Error(`Mt. Moon audit correction is invalid: ${JSON.stringify(correction)}`);
  }

  const repairedNote = notes.get(wrongNote.id);
  if (
    repairedNote.body !== MT_MOON_CORRECTED_NOTE ||
    !repairedNote.source_events.includes(exitRef) ||
    !repairedNote.source_events.includes(truthRef)
  ) {
    throw new Error("Mt. Moon stored note lost provenance or correction");
  }

  let page;
  try {
    page = wiki.get(MT_MOON_SLUG);
  } catch (err) {
    if (err instanceof WikiNotFoundError) {
      throw new Error("Mt. Moon wiki page was not consolidated", { cause: err });
    }
    throw err;
  }
  if (
    !page.body.includes(MT_MOON_CORRECTED_NOTE) ||
    page.body.includes("east side") ||
    !page.source_notes.includes(wrongNote.id) ||
    !page.source_events.includes(exitRef) ||
    !page.source_events.includes(truthRef)
  ) {
    throw new Error(`Mt. Moon wiki page does not reflect the corrected route: ${page.body}`);
  }

  if (repairedNote.status !== "stale") {
    throw new Error(
      `Expected corrected note to be archived after wiki consolidation, got ${repairedNote.status}`,
    );
  }

  const memoryMd = new ContextManager(store).load(true);
  const memoryBudget = memoryBudgetDict(store, memoryMd);
  const expectedPointer = `- [[${MT_MOON_SLUG}]] — ${MT_MOON_CORRECTED_NOTE}`;
  if (!memoryBudget.within_budget) {
    throw new Error(`Mt. Moon MEMORY.md exceeds budget: ${JSON.stringify(memoryBudget)}`);
  }
  if (memoryMd.includes("east side") || !memoryMd.includes(MT_MOON_CORRECTED_NOTE)) {
    throw new Error(`Mt. Moon MEMORY.md missing corrected route or still wrong:\n${memoryMd}`);
  }

  const searchHits = new SearchEngine(store).query("PokeCenter Mt. Moon west entrance route", {
    limit: 5,
    maxTokens: 400,
  });
  const wikiHit = searchHits[0];
  if (
    wikiHit === undefined ||
    wikiHit.doc_id !== `wiki:${MT_MOON_SLUG}` ||
    !wikiHit.snippet.includes("west side")
  ) {
    throw new Error("Mt. Moon corrected wiki page is not the top hit via search()");
  }

  capture.recordEvent(
    MT_MOON_SESSION_2,
    "user",
    "message",
    "Session 2: re-entering Mt. Moon and checking where the PokeCenter is",
  );
  const session2 = capture.sessionStart();
  const session2Memory = session2.memory_md;
  if (session2.warnings.length > 0 || !session2.budget.within_budget) {
    throw new Error(`Mt. Moon Session 2 context warnings: ${session2.warnings.join("; ")}`);
  }
  if (session2Memory.includes("east side")) {
    throw new Error("Mt. Moon Session 2 context still contains the 'east side' claim");
  }
  if (!session2Memory.includes(expectedPointer)) {
    throw new Error(
      `Mt. Moon Session 2 context does not surface the corrected route pointer ${JSON.stringify(expectedPointer)}:\n${session2Memory}`,
    );
  }

  return {
    scenario: "mt-moon",
    passed: true,
    summary:
      "Audited 'east side' -> 'west side' against transcript ground truth, " +
      "consolidated into [[mt-moon]], and surfaced it in Session 2 context.",
    sessions: [s1, MT_MOON_SESSION_2],
    transcript_events: transcripts.stats().events,
    hash_chain_valid: true,
    ledge_hits: MT_MOON_LEDGE_HITS,
    ledge_events: ledgeRefs,
    note_id: wrongNote.id,
    note_before_dream: beforeDreamNote.body,
    note_after_audit: correction.new_body,
    audit: {
      checked: auditStage.checked,
      corrected: 1,
      new_status: correction.new_status,
      evidence_event: correction.evidence_event,
      reason: correction.reason,
    },
    note_status_after_consolidation: repairedNote.status,
    wiki_slug: MT_MOON_SLUG,
    wiki_citations: [...page.source_events],
    dream_run_id: run.run_id,
    memory_md: {
      ...memoryBudget,
      contains_east_side: memoryMd.includes("east side"),
      contains_corrected_route: memoryMd.includes(MT_MOON_CORRECTED_NOTE),
      wiki_pointer: expectedPointer,
    },
    session2_context: {
      contains_east_side: session2Memory.includes("east side"),
      contains_corrected_route: session2Memory.includes(MT_MOON_CORRECTED_NOTE),
      surfaces_wiki_pointer: session2Memory.includes(expectedPointer),
      warnings: [...session2.warnings],
    },
    search_top_doc: searchHits.length > 0 ? searchHits[0].doc_id : null,
  };
}

export async function runContinualLearningDemo(
  root: string,
  questions = 40,
): Promise<ContinualLearningDemoResult> {
  if (typeof questions !== "number" || !Number.isInteger(questions) || questions < 1) {
    throw new Error(`questions must be a positive int, got ${JSON.stringify(questions) ?? String(questions)}`);
  }

  const store = new MemStore(requireRoot(root));
  const transcripts = new TranscriptStore(store);
  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);
  const context = new ContextManager(store);
  const search = new SearchEngine(store);
  requireFreshSessions(transcripts, CL_SESSIONS);

  let baselineCorrect = 0;
  for (let i = 0; i < questions; i += 1) {
    if (questionAt(i)[0].prior_known) {
      baselineCorrect += 1;
    }
  }
  const baselineAccuracy = baselineCorrect / questions;

  const ruleNotes = new Map<string, string[]>();
  const sessionReports: SessionReport[] = [];
  const dreamRounds: ContinualLearningDreamRound[] = [];
  let noiseCursor = 0;

  for (let roundIndex = 0; roundIndex < CL_SESSIONS.length; roundIndex += 1) {
    const sessionId = CL_SESSIONS[roundIndex];
    const noiseCount = CL_NOISE_NOTES_PER_SESSION[roundIndex];
    const report = runQaSession(store, sessionId, questions, noiseCursor, noiseCount, ruleNotes);
    noiseCursor += noiseCount;

    const run = await runDream(store, new ScriptedDreamer());
    const memoryMd = context.load(true);
    const budget = memoryBudgetDict(store, memoryMd);
    if (!budget.within_budget) {
      throw new Error(`MEMORY.md over budget after dream round ${roundIndex + 1}: ${JSON.stringify(budget)}`);
    }
    report.dream_run_id = run.run_id;
    report.memory_after_dream = budget;
    sessionReports.push(report);
    dreamRounds.push({
      round: roundIndex + 1,
      session: sessionId,
      run_id: run.run_id,
      wiki_pages: wiki.list().length,
      memory_lines: budget.lines,
      memory_bytes: budget.bytes,
      within_budget: budget.within_budget,
    });
  }

  const allNotes = notes.list();
  const distinctBodies = new Set(allNotes.map((note) => note.body)).size;
  const learnedSlugs = [...ruleNotes.keys()].sort(compareCodePoints);
  const finalBundle = new SessionCapture(store).sessionStart();
  const finalMemory = finalBundle.memory_md;
  const finalBudget = memoryBudgetDict(store, finalMemory);

  const promotedRules: string[] = [];
  const searchableRules: string[] = [];
  for (const slug of learnedSlugs) {
    const rule = RULES.find((item) => item.slug === slug);
    if (rule === undefined) {
      continue;
    }
    if (finalMemory.includes(`[[${slug}]]`) && finalMemory.includes(rule.answer_key)) {
      promotedRules.push(slug);
    }
    const hits = search.query(rule.questions[0], { limit: 5, maxTokens: 500 });
    const allowedDocs = new Set([
      `wiki:${slug}`,
      ...(ruleNotes.get(slug) ?? []).map((nid) => `note:${nid}`),
    ]);
    if (hits.some((hit) => allowedDocs.has(hit.doc_id) && hit.snippet.includes(rule.answer_key))) {
      searchableRules.push(slug);
    }
  }

  if (promotedRules.length === 0 || !setEquals(promotedRules, learnedSlugs)) {
    throw new Error(
      `Not all verified rules were promoted into session_start() context: ` +
        `promoted=${JSON.stringify(promotedRules)}, learned=${JSON.stringify(learnedSlugs)}`,
    );
  }
  if (!setEquals(searchableRules, learnedSlugs)) {
    throw new Error(
      `Not all verified rules were retrievable via search(): ` +
        `searchable=${JSON.stringify(searchableRules)}, learned=${JSON.stringify(learnedSlugs)}`,
    );
  }
  if (allNotes.length <= 300 || distinctBodies !== allNotes.length) {
    throw new Error(`Expected >300 distinct notes, got total=${allNotes.length}, distinct=${distinctBodies}`);
  }

  const laterAccuracy = sessionReports[sessionReports.length - 1].accuracy;
  const firstSessionAccuracy = sessionReports[0].accuracy;
  const improved = laterAccuracy > baselineAccuracy;
  if (!improved || laterAccuracy <= firstSessionAccuracy) {
    throw new Error(
      `Expected later-session accuracy (${laterAccuracy.toFixed(3)}) to exceed both ` +
        `stateless baseline (${baselineAccuracy.toFixed(3)}) and first session (${firstSessionAccuracy.toFixed(3)})`,
    );
  }
  if (finalBundle.warnings.length > 0 || !finalBudget.within_budget) {
    throw new Error(`Final MEMORY.md failed budget check: ${JSON.stringify(finalBudget)}`);
  }

  const bloat = wiki.bloatCheck();
  const totalEvents = transcripts.stats().events;
  const summary =
    `Accuracy rose from ${(baselineAccuracy * 100).toFixed(1)}% (stateless) to ${(laterAccuracy * 100).toFixed(1)}% ` +
    `across ${CL_SESSIONS.length} sessions with ${allNotes.length} distinct notes ` +
    `(${noiseCursor} noisy); MEMORY.md stayed at ${finalBudget.lines}/${finalBudget.max_lines} lines and ` +
    `${finalBudget.bytes}/${finalBudget.max_bytes} bytes across ${dreamRounds.length} dream rounds.`;

  const ruleNoteIds: Record<string, string[]> = {};
  for (const slug of learnedSlugs) {
    ruleNoteIds[slug] = [...(ruleNotes.get(slug) ?? [])];
  }

  return {
    scenario: "continual-learning",
    passed: true,
    summary,
    questions_per_session: questions,
    rule_patterns: RULES.length,
    sessions: [...CL_SESSIONS],
    baseline: {
      correct: baselineCorrect,
      total: questions,
      accuracy: baselineAccuracy,
    },
    session_accuracies: sessionReports.map((item) => ({
      session: item.session,
      correct: item.correct,
      total: item.total,
      accuracy: item.accuracy,
      answers_from_memory_md: item.answers_from_memory_md,
      answers_from_search: item.answers_from_search,
    })),
    later_session_accuracy: laterAccuracy,
    accuracy_improvement: laterAccuracy - baselineAccuracy,
    improved,
    notes_total: allNotes.length,
    noise_notes: noiseCursor,
    distinct_note_bodies: distinctBodies,
    rules_learned: learnedSlugs.length,
    rules_promoted_in_memory: promotedRules,
    rules_searchable: searchableRules,
    rule_note_ids: ruleNoteIds,
    dream_rounds: dreamRounds,
    memory_md: finalBudget,
    transcript_events: totalEvents,
    borges_warning: Boolean(bloat.borges_warning),
  };
}

export async function runDemo(root: string, scenario: DemoScenario = "all"): Promise<DemoResult> {
  if (!(SCENARIOS as readonly string[]).includes(scenario)) {
    throw new Error(`Unknown demo scenario ${JSON.stringify(scenario)}; expected one of ${JSON.stringify([...SCENARIOS])}`);
  }
  const rootPath = requireRoot(root);
  const scenarios: DemoResult["scenarios"] = {};
  if (scenario === "all" || scenario === "mt-moon") {
    scenarios["mt-moon"] = await runMtMoonDemo(rootPath);
  }
  if (scenario === "all" || scenario === "continual-learning") {
    scenarios["continual-learning"] = await runContinualLearningDemo(rootPath);
  }

  const store = new MemStore(rootPath);
  const counts = new Map<string, number>();
  for (const note of new NoteStore(store).list()) {
    counts.set(note.status, (counts.get(note.status) ?? 0) + 1);
  }
  const notesByStatus: Record<string, number> = {};
  for (const status of [...counts.keys()].sort(compareCodePoints)) {
    notesByStatus[status] = counts.get(status) ?? 0;
  }
  let notesTotal = 0;
  for (const count of counts.values()) {
    notesTotal += count;
  }

  const summary = Object.values(scenarios)
    .map((item) => item.summary)
    .join(" | ");

  return {
    scenario,
    passed: true,
    summary,
    scenarios,
    store: {
      root: store.root,
      mem_dir: store.memDir,
      sessions: new TranscriptStore(store).listSessions().length,
      notes: notesTotal,
      notes_by_status: notesByStatus,
      wiki_pages: new WikiStore(store).list().length,
      memory_md: memoryBudgetDict(store, new ContextManager(store).load(true)),
    },
  };
}
