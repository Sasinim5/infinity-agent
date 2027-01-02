import type { MemoryConfig } from "../config";
import type { AgentStore, MessageRow, TopicRow } from "../store/db";
import { normalizeProjectScopeKey } from "../store/db";
import type { VectorStore } from "./vectors";
import { estimateTokens } from "../util/tokens";
import { redactSecrets } from "../util/redact";
import { tokenizeHybrid, toFtsOrQuery, toHybridSearchText, toLikePatterns } from "../util/text";
import {
  formatAppliesToPattern,
  isValidAppliesToPattern,
  matchAppliesTo,
  parseAppliesToPattern,
  sameAppliesToSet,
} from "./conventions";

type FactType = "correction" | "preference" | "decision" | "fact" | "convention";
type FactScope = "user" | "project" | "topic";
// CR4/2C.2: 'rejected' (user vetoed / arbitration kept the old entry) and
// 'not_contradicted' (behavioral auto-confirm ceiling — said, not endorsed)
// join the value set. The column stays `status`; no rename.
type FactStatus = "proposed" | "not_contradicted" | "confirmed" | "rejected";
type FactSource = "user_stated" | "agent_saved" | "subagent_report" | "extracted";

export interface MemoryItem {
  id: number;
  kind: "chunk" | "fact";
  text: string;
  score: number;
  createdAt: string;
  topicId: string | null;
  scope?: FactScope;
  status?: FactStatus;
  type?: FactType;
  source?: FactSource;
  evidence?: string;
  observationTurns?: number;
  cwd?: string;
  /** MI7: display labels — topic title (fall back to id) and, for chunks
      from another session, that session's name. */
  topicTitle?: string;
  sessionId?: string;
  sessionTitle?: string;
  /** 2C/TR2: prebuilt provenance label for task-report chunks, e.g.
      "[子任务 #12 报告 · unreviewed]". */
  taskReport?: string;
}

export interface MemoryInjectionResult {
  /** The query actually used for retrieval (widened with topic title /
      previous-message keywords, MI6) — surfaced in /debug memory. */
  retrievalQuery: string;
  injectedBlock: string;
  confirmedBlock: string;
  items: MemoryItem[];
  conflictCheckCount: number;
  injectedCount: number;
  tokenEstimate: number;
}

export interface LastInjectionDebug {
  query: string;
  items: Array<{
    id: number;
    kind: "chunk" | "fact";
    score: number;
    tokens: number;
  }>;
  conflictCheckCount: number;
  tokenEstimate: number;
}

/** 2B.3: a confirmed entry the main agent flagged as conflicting — the
    arbiter's per-entry verdict applies to one of these. */
export interface ConflictedFactEntry {
  id: number;
  type: FactType;
  scope: FactScope;
  scope_key: string;
  content: string;
  topic_id: string | null;
  status: string;
}

/** 2B.3: a still-open proposal linked to a conflicted entry (usually via
    supersedes_id) that the arbitration may adopt or reject. */
export interface RelatedProposal {
  id: number;
  type: string;
  content: string;
  supersedes_id: number | null;
  status: string;
}

export type ArbitrationVerdictValue = "adopt_new" | "keep_old" | "undecided";

export interface ArbitrationVerdict {
  id: number;
  verdict: ArbitrationVerdictValue;
  /** adopt_new without a linked proposal: the canonical wording of the new
      position, as stated by the arbiter model. */
  canonicalWording?: string;
}

export interface EndorsementCandidate {
  id: number;
  type: FactType;
  content: string;
}

export interface MemorySaveInput {
  type: FactType;
  content: string;
  topicId: string;
  sessionCwd: string;
  scope?: FactScope;
  relatedFiles?: string[];
  source?: FactSource;
  supersedesId?: number;
  userRememberIntent?: boolean;
  userExplicitlyAsked?: boolean;
  disallowAutoConfirm?: boolean;
  evidence?: string;
  appliesTo?: string[];
}

export interface FailureObservationInput {
  topicId: string;
  sessionCwd: string;
  signature: string;
  toolName: string;
  target: string;
  normalizedError: string;
  turnRef: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeLower(value: string): string {
  return value.toLowerCase().trim();
}

function parseScope(
  scope: FactScope | undefined,
  topicId: string,
  cwd: string,
): { scope: FactScope; scopeKey: string } {
  const resolved = scope ?? "topic";
  if (resolved === "user") {
    return { scope: "user", scopeKey: "" };
  }
  if (resolved === "project") {
    // MI5: project facts are keyed by the normalized project root, not the
    // raw cwd, so sibling subdirectories of one repository share them.
    return { scope: "project", scopeKey: normalizeProjectScopeKey(cwd) };
  }
  return { scope: "topic", scopeKey: topicId };
}

/** CR2: supersede-chain compatibility. A narrower-scope entry must never
    invalidate a broader one (e.g. a project-scope fact replacing a
    user-scope fact) — otherwise one workspace could silently revoke a
    global user rule. Throws on violation so the caller can surface the
    refusal instead of writing an inconsistent chain. */
const SCOPE_RANK: Record<FactScope, number> = { topic: 1, project: 2, user: 3 };

function assertSupersedeCompatible(newScope: string, oldScope: string): void {
  const newRank = SCOPE_RANK[newScope as FactScope] ?? 0;
  const oldRank = SCOPE_RANK[oldScope as FactScope] ?? 0;
  if (oldRank > newRank) {
    throw new Error(
      `incompatible supersede: a ${newScope}-scope entry cannot replace a ${oldScope}-scope entry`,
    );
  }
}

function relativeTimeText(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) {
    return "unknown time";
  }
  const diffMs = Math.max(0, Date.now() - then);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  if (diffMs < hour) {
    const mins = Math.max(1, Math.floor(diffMs / minute));
    return `${mins} min ago`;
  }
  if (diffMs < day) {
    return `${Math.floor(diffMs / hour)} h ago`;
  }
  if (diffMs < week) {
    return `${Math.floor(diffMs / day)} days ago`;
  }
  return `${Math.floor(diffMs / week)} weeks ago`;
}

function splitLongText(text: string, limit = 2000): string[] {
  if (text.length <= limit) {
    return [text];
  }
  const parts: string[] = [];
  for (let start = 0; start < text.length; start += limit) {
    parts.push(text.slice(start, start + limit));
  }
  return parts;
}

function computeOverlapBoost(queryTokens: string[], text: string): number {
  if (queryTokens.length === 0) {
    return 1;
  }
  const tokenSet = new Set(tokenizeHybrid(text));
  let overlap = 0;
  for (const token of queryTokens) {
    if (tokenSet.has(token)) {
      overlap += 1;
    }
  }
  return 1 + 0.3 * (overlap / queryTokens.length);
}

function resolveTimeWindowDays(query: string): number | null {
  const q = normalizeLower(query);
  if (q.includes("今天") || q.includes("today")) {
    return 1;
  }
  if (q.includes("昨天") || q.includes("yesterday")) {
    return 2;
  }
  if (q.includes("上周") || q.includes("last week")) {
    return 7;
  }
  if (q.includes("上次")) {
    return 14;
  }
  return null;
}

function recencyDecay(createdAt: string): number {
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) {
    return 1;
  }
  const days = Math.max(0, (Date.now() - ts) / (1000 * 60 * 60 * 24));
  const halfLife = 30;
  // MI3 floor: without it a 90-day-old chunk keeps only 12.5% of its score
  // and loses to any weak recent match once the relative relevance floor
  // applies — the opposite of "never forget". Relevance still dominates
  // (a strong old match scores ~0.5× vs a weak new one ~1× of a much smaller
  // base), age only stops being a near-total veto.
  return Math.max(0.5, Math.pow(0.5, days / halfLife));
}

function timeWindowBoost(createdAt: string, windowDays: number | null): number {
  if (!windowDays) {
    return 0;
  }
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) {
    return 0;
  }
  const daysDiff = Math.max(0, (Date.now() - ts) / (1000 * 60 * 60 * 24));
  const ratio = Math.max(0, 1 - daysDiff / windowDays);
  return 0.4 * ratio;
}

/** MI4: candidate-set-independent monotone mapping of FTS5 bm25 scores.
    SQLite bm25 is non-positive and lower = better; s = max(0, -bm25) makes
    larger = better, and s/(s+k) saturates gently so scores stay comparable
    across chunks and facts. Min-max per-candidate normalization forced the
    worst candidate to 0 (instantly dropped by the relative floor even when
    relevant) and a lone candidate to 1 (weak match injected). k = 5.0 because
    typical good matches have |bm25| in the 1-20 range: k=5 keeps
    discrimination among weak matches while strong ones saturate instead of
    dominating. */
const BM25_SATURATION_K = 5.0;
function saturateBm25<T extends { bm25: number }>(rows: T[]): Array<T & { bm25Norm: number }> {
  return rows.map((row) => {
    const s = Math.max(0, -row.bm25);
    return { ...row, bm25Norm: s / (s + BM25_SATURATION_K) };
  });
}

export class MemoryService {
  private readonly store: AgentStore;
  private readonly config: MemoryConfig;
  private readonly vectorStore: VectorStore | null;
  private readonly failureOpenBySignature = new Map<string, number>();
  private readonly failureOpenByToolTarget = new Map<string, number[]>();

  constructor(store: AgentStore, config: MemoryConfig, vectorStore?: VectorStore | null) {
    this.store = store;
    this.config = config;
    this.vectorStore = vectorStore ?? null;
  }

  private failureScopeKey(sessionCwd: string): string {
    return normalizeProjectScopeKey(sessionCwd);
  }

  private failureKey(scopeKey: string, signature: string): string {
    return `${scopeKey}::${signature}`;
  }

  private failureToolTargetKey(scopeKey: string, toolName: string, target: string): string {
    return `${scopeKey}::${toolName.toLowerCase()}::${target.toLowerCase()}`;
  }

  private ensureFailureCache(scopeKey: string): void {
    const prefix = `${scopeKey}::`;
    for (const key of this.failureOpenBySignature.keys()) {
      if (key.startsWith(prefix)) {
        return;
      }
    }
    const rows = this.store.db
      .query(
        `SELECT fo.fact_id, fo.signature, fo.tool_name, fo.target_key
         FROM failure_observations fo
         JOIN facts f ON f.id = fo.fact_id
         WHERE fo.scope_key = ?1 AND f.valid_to IS NULL AND f.status != 'rejected'`,
      )
      .all(scopeKey) as Array<{
      fact_id: number;
      signature: string;
      tool_name: string;
      target_key: string;
    }>;
    for (const row of rows) {
      this.failureOpenBySignature.set(this.failureKey(scopeKey, row.signature), row.fact_id);
      const toolTarget = this.failureToolTargetKey(scopeKey, row.tool_name, row.target_key);
      const list = this.failureOpenByToolTarget.get(toolTarget) ?? [];
      if (!list.includes(row.fact_id)) {
        list.push(row.fact_id);
      }
      this.failureOpenByToolTarget.set(toolTarget, list);
    }
  }

  private rememberFailureCache(scopeKey: string, signature: string, toolName: string, target: string, factId: number): void {
    this.failureOpenBySignature.set(this.failureKey(scopeKey, signature), factId);
    const toolTarget = this.failureToolTargetKey(scopeKey, toolName, target);
    const list = this.failureOpenByToolTarget.get(toolTarget) ?? [];
    if (!list.includes(factId)) {
      list.push(factId);
    }
    this.failureOpenByToolTarget.set(toolTarget, list);
  }

  private forgetFailureCache(scopeKey: string, signature: string, toolName: string, target: string, factId: number): void {
    this.failureOpenBySignature.delete(this.failureKey(scopeKey, signature));
    const toolTarget = this.failureToolTargetKey(scopeKey, toolName, target);
    const list = this.failureOpenByToolTarget.get(toolTarget) ?? [];
    const next = list.filter((id) => id !== factId);
    if (next.length > 0) {
      this.failureOpenByToolTarget.set(toolTarget, next);
    } else {
      this.failureOpenByToolTarget.delete(toolTarget);
    }
  }

  private purgeFailureIdFromToolTargets(factId: number): void {
    for (const [key, list] of this.failureOpenByToolTarget.entries()) {
      const next = list.filter((id) => id !== factId);
      if (next.length > 0) {
        this.failureOpenByToolTarget.set(key, next);
      } else {
        this.failureOpenByToolTarget.delete(key);
      }
    }
  }

  hasRememberPhrase(text: string): boolean {
    const lower = normalizeLower(text);
    return ["记住", "remember", "以后都", "不要再", "别再"].some((phrase) =>
      lower.includes(phrase.toLowerCase()),
    );
  }

  insertExchangeChunk(input: {
    sessionId: string;
    topicId: string;
    userMessageId: number;
    assistantMessageId: number | null;
    userText: string;
    assistantText: string;
    cwd: string;
    speakerLabel?: "user" | "system";
    /** 2C/TR2: provenance for task reports (source/verification/task id). */
    source?: string;
    verification?: string;
    taskId?: number | null;
  }): number {
    const user = redactSecrets(input.userText);
    const assistant = redactSecrets(input.assistantText);
    const speaker = input.speakerLabel ?? "user";
    const exchangeText = `${speaker}: ${user}\nassistant: ${assistant}`;
    const totalLen = user.length + assistant.length;
    const ts = nowIso();
    // MI5: store the workspace scope as the normalized project root so all
    // sessions of one project retrieve each other's chunks.
    const scopeCwd = normalizeProjectScopeKey(input.cwd);
    const db = this.store.db;
    let lastChunkId = 0;
    db.transaction(() => {
      if (totalLen < 40) {
        const last = db
          .query(
            "SELECT id, text FROM chunks WHERE topic_id = ?1 ORDER BY id DESC LIMIT 1",
          )
          .get(input.topicId) as { id: number; text: string } | null;
        if (last) {
          const merged = `${last.text}\n\n${exchangeText}`;
          db.query("UPDATE chunks SET text = ?1 WHERE id = ?2").run(merged, last.id);
          db.query("DELETE FROM chunks_fts WHERE rowid = ?1").run(last.id);
          db.query("INSERT INTO chunks_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
            last.id,
            toHybridSearchText(merged),
          );
          lastChunkId = last.id;
          return;
        }
      }

      const parts = splitLongText(exchangeText, 2000);
      for (const part of parts) {
        db.query(
          `INSERT INTO chunks(session_id, topic_id, user_message_id, assistant_message_id, text, created_at, cwd, source, verification, task_id)
           VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        ).run(
          input.sessionId,
          input.topicId,
          input.userMessageId,
          input.assistantMessageId,
          part,
          ts,
          scopeCwd,
          input.source ?? "",
          input.verification ?? "",
          input.taskId ?? null,
        );
        const row = db.query("SELECT last_insert_rowid() as id").get() as { id: number };
        lastChunkId = row.id;
        db.query("INSERT INTO chunks_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
          row.id,
          toHybridSearchText(part),
        );
        if (this.vectorStore?.enabled) {
          this.vectorStore.enqueueChunk(row.id, part);
        }
      }
    })();
    return lastChunkId;
  }

  saveFact(input: MemorySaveInput): { id: number; status: FactStatus } {
    const cleanedContent = redactSecrets(input.content.trim());
    if (!cleanedContent) {
      throw new Error("content is empty");
    }
    if (input.type === "convention" && cleanedContent.length > 800) {
      throw new Error("content is too long (max 800 chars)");
    }
    const source: FactSource = input.source ?? "agent_saved";
    if (input.type === "convention" && input.scope === "topic") {
      throw new Error("convention scope must be 'project' or 'user'");
    }
    const parsedScope = parseScope(
      input.type === "convention" ? (input.scope ?? "project") : input.scope,
      input.topicId,
      input.sessionCwd,
    );
    const appliesToRaw = (input.appliesTo ?? []).map((item) => item.trim()).filter(Boolean);
    const canonicalAppliesTo = appliesToRaw.map((pattern) => {
      const parsed = parseAppliesToPattern(pattern);
      return parsed ? formatAppliesToPattern(parsed) : null;
    });
    if (input.type === "convention") {
      if (appliesToRaw.length === 0) {
        throw new Error("convention requires non-empty applies_to");
      }
      const invalid = appliesToRaw.find((pattern) => !isValidAppliesToPattern(pattern));
      if (invalid) {
        throw new Error(
          `invalid applies_to pattern "${invalid}" (use tool:<name>, ext:<.ext>, or a relative glob)`,
        );
      }
      if (!redactSecrets(input.evidence ?? "").trim()) {
        throw new Error("convention requires non-empty evidence");
      }
    }
    const shouldConfirmFromRemember =
      input.userRememberIntent &&
      input.userExplicitlyAsked === true &&
      !input.disallowAutoConfirm &&
      (input.type === "preference" || input.type === "correction" || input.type === "convention");
    const status: FactStatus =
      input.type === "decision"
        ? "proposed"
        : shouldConfirmFromRemember
          ? "confirmed"
          : "proposed";
    const relatedFiles = (input.relatedFiles ?? []).map((file) => redactSecrets(file));
    const evidence = redactSecrets(input.evidence ?? "");
    const createdAt = nowIso();
    const db = this.store.db;
    if (input.type === "convention" && input.supersedesId) {
      const superseded = db
        .query("SELECT type, applies_to FROM facts WHERE id = ?1 LIMIT 1")
        .get(input.supersedesId) as { type: string; applies_to: string | null } | null;
      if (!superseded || superseded.type !== "convention") {
        throw new Error("convention supersedes_id must point to a convention fact");
      }
      let priorAppliesTo: string[] = [];
      try {
        const parsed = JSON.parse(superseded.applies_to ?? "[]") as unknown;
        if (Array.isArray(parsed)) {
          priorAppliesTo = parsed.filter((value): value is string => typeof value === "string");
        }
      } catch {
        priorAppliesTo = [];
      }
      if (!sameAppliesToSet(appliesToRaw, priorAppliesTo)) {
        throw new Error(
          "convention supersedes_id requires the same applies_to set; for partial overlap create a more specific convention instead",
        );
      }
    }
    let insertedId = 0;
    db.transaction(() => {
      // CR3: the old save-time closure ran only for confirmed DECISIONS, but
      // decisions are always saved 'proposed' — the branch was dead code. Any
      // entry saved already-confirmed (remember-intent + explicit request,
      // any type) now closes its superseded predecessor in the same
      // transaction, under the same scope-compatibility guard as confirmFact.
      if (input.supersedesId && status === "confirmed") {
        const old = db
          .query("SELECT scope FROM facts WHERE id = ?1 LIMIT 1")
          .get(input.supersedesId) as { scope: string } | null;
        if (old) {
          assertSupersedeCompatible(parsedScope.scope, old.scope);
        }
        db.query("UPDATE facts SET valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL").run(
          createdAt,
          input.supersedesId,
        );
      }
      db.query(
        `INSERT INTO facts(
          scope, scope_key, type, content, status, source, evidence, topic_id, related_files, applies_to,
            valid_from, valid_to, supersedes_id, use_count, last_used_at, created_at
        ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, 0, NULL, ?13)`,
      ).run(
        parsedScope.scope,
        parsedScope.scopeKey,
        input.type,
        cleanedContent,
        status,
        source,
        evidence,
        input.topicId,
        JSON.stringify(relatedFiles),
        JSON.stringify(canonicalAppliesTo.filter((value): value is string => value !== null)),
        createdAt,
        input.supersedesId ?? null,
        createdAt,
      );
      const row = db.query("SELECT last_insert_rowid() as id").get() as { id: number };
      insertedId = row.id;
      db.query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
        insertedId,
        toHybridSearchText(cleanedContent),
      );
      if (this.vectorStore?.enabled) {
        this.vectorStore.enqueueFact(insertedId, cleanedContent);
      }
    })();
    return { id: insertedId, status };
  }

  recordFailureObservation(input: FailureObservationInput): { id: number; status: FactStatus; occurrences: number; distinctTurns: number } {
    const scopeKey = this.failureScopeKey(input.sessionCwd);
    this.ensureFailureCache(scopeKey);
    const key = this.failureKey(scopeKey, input.signature);
    const existingId = this.failureOpenBySignature.get(key);
    const ts = nowIso();
    const db = this.store.db;
    if (existingId) {
      const current = db
        .query(
          `SELECT f.status, fo.occurrences, fo.distinct_turns_json
           FROM failure_observations fo
           JOIN facts f ON f.id = fo.fact_id
           WHERE fo.fact_id = ?1 AND f.valid_to IS NULL AND f.status != 'rejected'`,
        )
        .get(existingId) as { status: FactStatus; occurrences: number; distinct_turns_json: string } | null;
      if (current) {
        const distinctTurns = new Set<string>();
        try {
          for (const turn of JSON.parse(current.distinct_turns_json) as unknown[]) {
            if (typeof turn === "string" && turn) {
              distinctTurns.add(turn);
            }
          }
        } catch {
          // ignore malformed historical value
        }
        distinctTurns.add(input.turnRef);
        const nextOccurrences = Math.max(1, current.occurrences) + 1;
        const nextDistinct = [...distinctTurns].slice(-50);
        const nextDistinctCount = nextDistinct.length;
        const nextStatus: FactStatus =
          current.status === "proposed" && nextDistinctCount >= 3
            ? "not_contradicted"
            : current.status;
        const nextContent =
          `In this project, \`${input.target}\` via ${input.toolName} failed with: ` +
          `"${input.normalizedError}" (seen ${nextOccurrences} times across ${nextDistinctCount} turns, last ${ts.slice(0, 10)}). ` +
          "Before retrying, check whether the cause (environment, dependency, arguments) is resolved.";
        db.transaction(() => {
          db.query("UPDATE facts SET content = ?1, status = ?2, evidence = ?3 WHERE id = ?4").run(
            nextContent,
            nextStatus,
            `failure-observation:${input.signature}`,
            existingId,
          );
          db.query(
            "UPDATE failure_observations SET occurrences = ?1, distinct_turns_json = ?2, last_seen = ?3, last_error = ?4 WHERE fact_id = ?5",
          ).run(nextOccurrences, JSON.stringify(nextDistinct), ts, input.normalizedError, existingId);
          db.query("DELETE FROM facts_fts WHERE rowid = ?1").run(existingId);
          db.query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
            existingId,
            toHybridSearchText(nextContent),
          );
          if (this.vectorStore?.enabled) {
            this.vectorStore.enqueueFact(existingId, nextContent);
          }
        })();
        return {
          id: existingId,
          status: nextStatus,
          occurrences: nextOccurrences,
          distinctTurns: nextDistinctCount,
        };
      }
      this.failureOpenBySignature.delete(key);
      this.purgeFailureIdFromToolTargets(existingId);
    }

    const initialContent =
      `In this project, \`${input.target}\` via ${input.toolName} failed with: ` +
      `"${input.normalizedError}" (seen 1 times across 1 turns, last ${ts.slice(0, 10)}). ` +
      "Before retrying, check whether the cause (environment, dependency, arguments) is resolved.";
    const saved = this.saveFact({
      type: "fact",
      content: initialContent,
      topicId: input.topicId,
      sessionCwd: input.sessionCwd,
      scope: "project",
      source: "agent_saved",
      evidence: `failure-observation:${input.signature}`,
    });
    db.query(
      `INSERT OR REPLACE INTO failure_observations(
         fact_id, scope_key, signature, tool_name, target_key, occurrences, distinct_turns_json, last_seen, last_error
       ) VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)`,
    ).run(
      saved.id,
      scopeKey,
      input.signature,
      input.toolName.toLowerCase(),
      input.target.toLowerCase(),
      JSON.stringify([input.turnRef]),
      ts,
      input.normalizedError,
    );
    this.rememberFailureCache(scopeKey, input.signature, input.toolName, input.target, saved.id);
    return { id: saved.id, status: saved.status, occurrences: 1, distinctTurns: 1 };
  }

  resolveFailureObservation(input: { sessionCwd: string; toolName: string; target: string; note: string }): number[] {
    const scopeKey = this.failureScopeKey(input.sessionCwd);
    this.ensureFailureCache(scopeKey);
    const toolTarget = this.failureToolTargetKey(scopeKey, input.toolName, input.target);
    const ids = [...(this.failureOpenByToolTarget.get(toolTarget) ?? [])];
    if (ids.length === 0) {
      return [];
    }
    const ts = nowIso();
    const db = this.store.db;
    const resolved: number[] = [];
    db.transaction(() => {
      for (const id of ids) {
        const row = db
          .query(
            "SELECT signature, tool_name, target_key FROM failure_observations WHERE fact_id = ?1 LIMIT 1",
          )
          .get(id) as { signature: string; tool_name: string; target_key: string } | null;
        if (!row) {
          continue;
        }
        db.query(
          "UPDATE facts SET valid_to = ?1, evidence = ?2 WHERE id = ?3 AND valid_to IS NULL AND status != 'rejected'",
        ).run(ts, `resolved: ${input.note}`, id);
        const changed = db.query("SELECT changes() as c").get() as { c: number };
        if ((changed.c ?? 0) > 0) {
          resolved.push(id);
          this.forgetFailureCache(scopeKey, row.signature, row.tool_name, row.target_key, id);
        } else {
          this.forgetFailureCache(scopeKey, row.signature, row.tool_name, row.target_key, id);
        }
      }
    })();
    return resolved;
  }

  /** Duplicate guard for conventions. Active matches win over rejected ones.
      A project entry does not block saving a broader user-scope one. */
  findEquivalentConvention(input: {
    sessionCwd: string;
    scope: "user" | "project";
    content: string;
    appliesTo: string[];
  }): { id: number; status: FactStatus } | null {
    const canonical = (patterns: string[]): string[] =>
      patterns.map((pattern) => {
        const parsed = parseAppliesToPattern(pattern);
        return (parsed ? formatAppliesToPattern(parsed) : pattern.trim()).toLowerCase();
      });
    const norm = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
    const targetText = norm(input.content);
    const targetTokens = new Set(tokenizeHybrid(targetText));
    const targetPatterns = new Set(canonical(input.appliesTo));
    const rows = this.store.db
      .query(
        `SELECT id, scope, status, content, COALESCE(applies_to, '[]') AS appliesToRaw
         FROM facts
         WHERE type = 'convention'
           AND (scope = 'user' OR (scope = 'project' AND scope_key = ?1))
           AND (valid_to IS NULL OR status = 'rejected')
         ORDER BY CASE WHEN status = 'rejected' THEN 1 ELSE 0 END, id DESC`,
      )
      .all(normalizeProjectScopeKey(input.sessionCwd)) as Array<{
      id: number;
      scope: string;
      status: FactStatus;
      content: string;
      appliesToRaw: string;
    }>;
    for (const row of rows) {
      if (input.scope === "user" && row.scope === "project" && row.status !== "rejected") {
        continue;
      }
      let patterns: string[] = [];
      try {
        const parsed = JSON.parse(row.appliesToRaw) as unknown;
        if (Array.isArray(parsed)) {
          patterns = parsed.filter((item): item is string => typeof item === "string");
        }
      } catch {
        continue;
      }
      if (!canonical(patterns).some((pattern) => targetPatterns.has(pattern))) {
        continue;
      }
      const text = norm(row.content);
      if (text !== targetText) {
        const tokens = new Set(tokenizeHybrid(text));
        const shared = [...tokens].filter((token) => targetTokens.has(token)).length;
        const union = tokens.size + targetTokens.size - shared;
        if (union === 0 || shared / union < 0.82) {
          continue;
        }
      }
      return { id: row.id, status: row.status };
    }
    return null;
  }

  forgetFact(id: number): void {
    const ts = nowIso();
    const db = this.store.db;
    db.transaction(() => {
      db.query("UPDATE facts SET valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL").run(ts, id);
      db.query("INSERT INTO tombstones(kind, ref_id, created_at) VALUES('fact', ?1, ?2)").run(id, ts);
    })();
  }

  /** CR4: the program path to reject a proposed entry (arbitration keep_old,
      user vetoes a suggestion). Rejected entries never inject: they get
      status 'rejected' AND a valid_to stamp, so every existing retrieval
      path (valid_to/tombstone filters) excludes them automatically, while
      the status preserves that this was a rejection rather than a
      replacement or a forget. */
  rejectFact(id: number): void {
    const ts = nowIso();
    this.store.db.transaction(() => {
      this.store.db
        .query("UPDATE facts SET status = 'rejected', valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL")
        .run(ts, id);
    })();
  }

  /** 2B.3: fetch the conflicted confirmed entries verbatim (skipping any that
      were closed or forgotten in the meantime) for the arbiter prompt. */
  getConflictedFacts(ids: number[]): ConflictedFactEntry[] {
    const cleanIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (cleanIds.length === 0) {
      return [];
    }
    const placeholders = cleanIds.map(() => "?").join(", ");
    return this.store.db
      .query(
        `SELECT f.id, f.type, f.scope, f.scope_key, f.content, f.topic_id, f.status
         FROM facts f
         WHERE f.id IN (${placeholders})
           AND f.valid_to IS NULL
           AND NOT EXISTS (SELECT 1 FROM tombstones tmb WHERE tmb.kind = 'fact' AND tmb.ref_id = f.id)`,
      )
      .all(...cleanIds) as ConflictedFactEntry[];
  }

  /** 2B.3: still-open proposals in this topic that claim to replace one of
      the conflicted entries (the "new side" of each conflict). */
  findRelatedProposals(topicId: string, conflictedIds: number[]): RelatedProposal[] {
    const cleanIds = [...new Set(conflictedIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (cleanIds.length === 0) {
      return [];
    }
    const placeholders = cleanIds.map(() => "?").join(", ");
    return this.store.db
      .query(
        `SELECT id, type, content, supersedes_id, status
         FROM facts
         WHERE topic_id = ?1
           AND status IN ('proposed', 'not_contradicted')
           AND valid_to IS NULL
           AND supersedes_id IN (${placeholders})`,
      )
      .all(topicId, ...cleanIds) as RelatedProposal[];
  }

  /** 2B.3 step 4 (execution by the program, in ONE transaction):
      - adopt_new → confirm the linked proposal (or create one from the
        canonical wording, source user_stated) and set valid_to on the old
        entry — for ALL fact types;
      - keep_old → reject the related proposals and reconfirm the old entry
        (recording the renewed endorsement in use_count/last_used_at);
      - undecided → nothing; the entry stays in remainingFactIds so the
        runtime retries on the user's next message (give-up after 2 rounds
        happens in the caller).
      Every call that decides anything also writes the CR5 resolution record
      (a confirmed 'decision' fact quoting the user — facts participate in
      retrieval automatically, no new table). Returns user-facing status
      lines plus the still-undecided entry ids. */
  applyArbitration(input: {
    topicId: string;
    sessionCwd: string;
    entries: ConflictedFactEntry[];
    verdicts: ArbitrationVerdict[];
    userReply: string;
  }): { lines: string[]; remainingFactIds: number[] } {
    const db = this.store.db;
    const ts = nowIso();
    const lines: string[] = [];
    const remaining: number[] = [];
    const decided: Array<{ oldId: number; verdict: "adopt_new" | "keep_old"; newId: number | null }> = [];
    const verdictById = new Map(input.verdicts.map((v) => [v.id, v]));
    const quote = redactSecrets(input.userReply.trim()).slice(0, 200);

    db.transaction(() => {
      for (const entry of input.entries) {
        const verdict = verdictById.get(entry.id);
        if (!verdict || verdict.verdict === "undecided") {
          remaining.push(entry.id);
          continue;
        }
        if (verdict.verdict === "keep_old") {
          const proposals = db
            .query(
              "SELECT id FROM facts WHERE supersedes_id = ?1 AND status IN ('proposed', 'not_contradicted') AND valid_to IS NULL",
            )
            .all(entry.id) as Array<{ id: number }>;
          for (const proposal of proposals) {
            db.query("UPDATE facts SET status = 'rejected', valid_to = ?1 WHERE id = ?2").run(ts, proposal.id);
          }
          db.query(
            "UPDATE facts SET status = 'confirmed', use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2 AND valid_to IS NULL",
          ).run(ts, entry.id);
          db.query(
            "UPDATE facts SET success_count = 0, fail_count = 0 WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL",
          ).run(entry.id);
          decided.push({ oldId: entry.id, verdict: "keep_old", newId: null });
          lines.push(
            `↻ 冲突裁决：保留 #${entry.id}` +
              (proposals.length > 0 ? `，驳回提议 ${proposals.map((p) => `#${p.id}`).join("、")}` : ""),
          );
          continue;
        }
        // adopt_new: prefer the newest still-open linked proposal.
        const proposal = db
          .query(
            "SELECT id FROM facts WHERE supersedes_id = ?1 AND status IN ('proposed', 'not_contradicted') AND valid_to IS NULL ORDER BY id DESC LIMIT 1",
          )
          .get(entry.id) as { id: number } | null;
        let newId: number;
        if (proposal) {
          newId = proposal.id;
          db.query(
            "UPDATE facts SET status = 'confirmed', source = 'user_stated', evidence = ?1 WHERE id = ?2 AND valid_to IS NULL",
          ).run(quote, newId);
          db.query(
            "UPDATE facts SET success_count = 0, fail_count = 0 WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL",
          ).run(newId);
          db.query("UPDATE facts SET valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL").run(ts, entry.id);
        } else {
          const wording = verdict.canonicalWording?.trim();
          if (!wording) {
            // adopt_new with nothing to adopt — treat as undecided and retry.
            remaining.push(entry.id);
            continue;
          }
          const cleaned = redactSecrets(wording);
          db.query(
            `INSERT INTO facts(
                scope, scope_key, type, content, status, source, evidence, topic_id, related_files,
                valid_from, valid_to, supersedes_id, use_count, last_used_at, created_at
              ) VALUES(?1, ?2, ?3, ?4, 'confirmed', 'user_stated', ?5, ?6, '[]', ?7, NULL, ?8, 0, NULL, ?7)`,
          ).run(entry.scope, entry.scope_key, entry.type, cleaned, quote, input.topicId, ts, entry.id);
          newId = (db.query("SELECT last_insert_rowid() as id").get() as { id: number }).id;
          db.query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
            newId,
            toHybridSearchText(cleaned),
          );
          if (this.vectorStore?.enabled) {
            this.vectorStore.enqueueFact(newId, cleaned);
          }
          db.query("UPDATE facts SET valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL").run(ts, entry.id);
        }
        decided.push({ oldId: entry.id, verdict: "adopt_new", newId });
        lines.push(`↻ 冲突裁决：#${entry.id} 被 #${newId} 取代`);
      }

      // CR5 resolution record — one per arbitration call that decided anything.
      if (decided.length > 0) {
        const summary = decided
          .map((d) =>
            d.verdict === "adopt_new" && d.newId !== null
              ? `#${d.oldId} 被 #${d.newId} 取代`
              : `#${d.oldId} 被保留`,
          )
          .join("；");
        const content = `冲突裁决记录（${ts}）：${summary}。用户原话："${quote.slice(0, 120)}"`;
        db.query(
          `INSERT INTO facts(
              scope, scope_key, type, content, status, source, evidence, topic_id, related_files,
              valid_from, valid_to, supersedes_id, use_count, last_used_at, created_at
            ) VALUES('topic', ?1, 'decision', ?2, 'confirmed', 'user_stated', ?3, ?1, '[]', ?4, NULL, NULL, 0, NULL, ?4)`,
        ).run(input.topicId, content, quote, ts);
        const recordId = (db.query("SELECT last_insert_rowid() as id").get() as { id: number }).id;
        db.query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)").run(
          recordId,
          toHybridSearchText(content),
        );
        if (this.vectorStore?.enabled) {
          this.vectorStore.enqueueFact(recordId, content);
        }
      }
    })();

    return { lines, remainingFactIds: remaining };
  }

  confirmFact(id: number): void {
    const ts = nowIso();
    const db = this.store.db;
    db.transaction(() => {
      const current = db
        .query("SELECT supersedes_id, type, scope FROM facts WHERE id = ?1 LIMIT 1")
        .get(id) as { supersedes_id: number | null; type: string; scope: string } | null;
      // CR2: confirming an entry closes its superseded predecessor for ALL
      // fact types (previously only decisions), with a scope guard so a
      // narrower-scope entry cannot invalidate a broader one.
      if (current?.supersedes_id) {
        const old = db
          .query("SELECT scope FROM facts WHERE id = ?1 LIMIT 1")
          .get(current.supersedes_id) as { scope: string } | null;
        if (old) {
          assertSupersedeCompatible(current.scope, old.scope);
        }
      }
      db.query("UPDATE facts SET status = 'confirmed' WHERE id = ?1 AND valid_to IS NULL").run(id);
      db.query(
        "UPDATE facts SET success_count = 0, fail_count = 0 WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL",
      ).run(id);
      if (current?.supersedes_id) {
        db.query("UPDATE facts SET valid_to = ?1 WHERE id = ?2 AND valid_to IS NULL").run(
          ts,
          current.supersedes_id,
        );
      }
    })();
  }

  confirmLatestProposedDecision(topicId: string, explicitId?: number): number | null {
    const db = this.store.db;
    if (explicitId) {
      db.query(
        "UPDATE facts SET status = 'confirmed' WHERE id = ?1 AND type = 'decision' AND status = 'proposed' AND valid_to IS NULL",
      ).run(explicitId);
      const row = db
        .query("SELECT changes() as c")
        .get() as { c: number };
      return row.c > 0 ? explicitId : null;
    }
    const latest = db
      .query(
        "SELECT id FROM facts WHERE topic_id = ?1 AND type = 'decision' AND status = 'proposed' AND valid_to IS NULL ORDER BY id DESC LIMIT 1",
      )
      .get(topicId) as { id: number } | null;
    if (!latest) {
      return null;
    }
    this.confirmFact(latest.id);
    return latest.id;
  }

  /** Behavioral confirmation: proposed decisions in this topic that have since
      seen at least `minUserTurns` further user messages (and were never
      superseded) are upgraded — but CR4/TR1 cap the upgrade at
      'not_contradicted': continued reliance without correction only means the
      entry was not contradicted, never that the user endorsed it. 'confirmed'
      is reserved for explicit user statements and the arbitration flow.
      Rejected entries are skipped explicitly (they also carry valid_to, which
      the query already excludes). Returns the touched fact ids. */
  autoConfirmSettledDecisions(topicId: string, minUserTurns: number): number[] {
    if (minUserTurns <= 0) {
      return [];
    }
    const db = this.store.db;
    const rows = db
      .query(
        `SELECT f.id FROM facts f
         WHERE f.topic_id = ?1 AND f.type = 'decision' AND f.status = 'proposed' AND f.valid_to IS NULL
           -- CR4: rejected proposals must never auto-upgrade
           AND f.status != 'rejected'
           -- skip decisions already replaced by a newer (still valid) entry:
           -- those close when their replacement confirms, confirming them now
           -- would stamp outdated content as endorsed
           AND f.id NOT IN (
             SELECT supersedes_id FROM facts WHERE supersedes_id IS NOT NULL AND valid_to IS NULL
           )
           AND (
             SELECT COUNT(*) FROM messages m
             WHERE m.topic_id = f.topic_id AND m.role = 'user' AND m.origin = 'user' AND m.created_at > f.created_at
           ) >= ?2
         ORDER BY f.id`,
      )
      .all(topicId, minUserTurns) as Array<{ id: number }>;
    for (const row of rows) {
      this.upgradeToNotContradicted(row.id);
    }
    return rows.map((row) => row.id);
  }

  getUserTurnWindowStart(topicMessages: MessageRow[]): string | null {
    const lastThreeUser = topicMessages
      .filter((msg) => msg.role === "user" && msg.origin === "user")
      .slice(-3);
    if (lastThreeUser.length === 0) {
      return null;
    }
    return lastThreeUser[0].created_at;
  }

  listRecentTopicProposedCandidates(topicId: string, oldestTs: string): EndorsementCandidate[] {
    return this.store.db
      .query(
        `SELECT id, type, content
         FROM facts
         WHERE topic_id = ?1
           AND status = 'proposed'
           AND valid_to IS NULL
           AND COALESCE(evidence, '') NOT LIKE 'failure-observation:%'
           AND created_at >= ?2
         ORDER BY id ASC`,
      )
      .all(topicId, oldestTs) as EndorsementCandidate[];
  }

  applyEndorsementVerdict(input: {
    candidates: EndorsementCandidate[];
    endorsed: number[];
    rejected: number[];
  }): { endorsed: number[]; rejected: number[] } {
    const allowed = new Set(input.candidates.map((item) => item.id));
    const endorsed = [...new Set(input.endorsed.filter((id) => Number.isInteger(id) && allowed.has(id)))];
    const rejected = [...new Set(input.rejected.filter((id) => Number.isInteger(id) && allowed.has(id)))].filter(
      (id) => !endorsed.includes(id),
    );
    for (const id of endorsed) {
      this.confirmFact(id);
    }
    for (const id of rejected) {
      this.rejectFact(id);
    }
    return { endorsed, rejected };
  }

  /** CR4/TR1: the ONLY state change behavioral auto-confirm may perform. */
  private upgradeToNotContradicted(id: number): void {
    this.store.db
      .query(
        "UPDATE facts SET status = 'not_contradicted' WHERE id = ?1 AND status = 'proposed' AND valid_to IS NULL",
      )
      .run(id);
  }

  /** Recent exchange chunks for the memory panel (the memory body, not facts). */
  listRecentChunks(sessionCwd: string, limit = 20): Array<{
    id: number;
    topicId: string;
    topicTitle: string;
    preview: string;
    createdAt: string;
  }> {
    const cleanedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    return this.store.db
      .query(
        `SELECT c.id, c.topic_id as topicId, COALESCE(t.title, '') as topicTitle,
                substr(c.text, 1, 200) as preview, c.created_at as createdAt
         FROM chunks c
         LEFT JOIN topics t ON t.id = c.topic_id
         WHERE c.cwd = ?1
         ORDER BY c.id DESC
         LIMIT ?2`,
      )
      .all(normalizeProjectScopeKey(sessionCwd), cleanedLimit) as Array<{
      id: number;
      topicId: string;
      topicTitle: string;
      preview: string;
      createdAt: string;
    }>;
  }

  listFacts(topicId: string, sessionCwd: string, query?: string, limit = 20): Array<{
    id: number;
    type: string;
    status: string;
    scope: string;
    createdAt: string;
    content: string;
    appliesTo: string[];
    successCount: number;
    failCount: number;
  }> {
    const cleanedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const scopeCwd = normalizeProjectScopeKey(sessionCwd);
    const normalizeRow = (row: {
      id: number;
      type: string;
      status: string;
      scope: string;
      createdAt: string;
      content: string;
      appliesToRaw: string;
      successCount: number;
      failCount: number;
    }) => {
      let appliesTo: string[] = [];
      try {
        const parsed = JSON.parse(row.appliesToRaw) as unknown;
        if (Array.isArray(parsed)) {
          appliesTo = parsed.filter((value): value is string => typeof value === "string");
        }
      } catch {
        appliesTo = [];
      }
      return {
        id: row.id,
        type: row.type,
        status: row.status,
        scope: row.scope,
        createdAt: row.createdAt,
        content: row.content,
        appliesTo,
        successCount: Number.isFinite(row.successCount) ? row.successCount : 0,
        failCount: Number.isFinite(row.failCount) ? row.failCount : 0,
      };
    };
    if (!query || !query.trim()) {
      return (
        this.store.db
        .query(
          `SELECT id, type, status, scope, created_at as createdAt, content,
                  COALESCE(applies_to, '[]') as appliesToRaw,
                  COALESCE(success_count, 0) as successCount,
                  COALESCE(fail_count, 0) as failCount
           FROM facts
           WHERE valid_to IS NULL AND (topic_id = ?1 OR scope = 'user' OR (scope = 'project' AND scope_key = ?2))
           ORDER BY id DESC
           LIMIT ?3`,
        )
        .all(topicId, scopeCwd, cleanedLimit) as Array<{
        id: number;
        type: string;
        status: string;
        scope: string;
        createdAt: string;
        content: string;
        appliesToRaw: string;
        successCount: number;
        failCount: number;
      }>
      ).map(normalizeRow);
    }
    const ftsQuery = toFtsOrQuery(query);
    if (!ftsQuery) {
      return [];
    }
    return (
      this.store.db
      .query(
        `SELECT f.id, f.type, f.status, f.scope, f.created_at as createdAt, f.content,
                COALESCE(f.applies_to, '[]') as appliesToRaw,
                COALESCE(f.success_count, 0) as successCount,
                COALESCE(f.fail_count, 0) as failCount
         FROM facts_fts fx
         JOIN facts f ON f.id = fx.rowid
         LEFT JOIN tombstones t ON t.kind = 'fact' AND t.ref_id = f.id
         WHERE facts_fts MATCH ?1
           AND f.valid_to IS NULL
           AND t.id IS NULL
           AND (f.topic_id = ?2 OR f.scope = 'user' OR (f.scope = 'project' AND f.scope_key = ?3))
         ORDER BY bm25(facts_fts) ASC
         LIMIT ?4`,
      )
      .all(ftsQuery, topicId, scopeCwd, cleanedLimit) as Array<{
      id: number;
      type: string;
      status: string;
      scope: string;
      createdAt: string;
      content: string;
      appliesToRaw: string;
      successCount: number;
      failCount: number;
    }>
    ).map(normalizeRow);
  }

  listConventions(input: {
    sessionCwd: string;
    query?: string;
    scope?: "user" | "project" | "topic";
    limit: number;
  }): Array<{
    id: number;
    status: string;
    scope: string;
    content: string;
    appliesTo: string[];
    successCount: number;
    failCount: number;
  }> {
    if (input.scope === "topic") {
      return [];
    }
    const cleanedLimit = Math.max(1, Math.min(100, Math.floor(input.limit)));
    const scopeCwd = normalizeProjectScopeKey(input.sessionCwd);
    const scopeFilterSql =
      input.scope === "user"
        ? "f.scope = 'user'"
        : input.scope === "project"
          ? "(f.scope = 'project' AND f.scope_key = ?2)"
          : "(f.scope = 'user' OR (f.scope = 'project' AND f.scope_key = ?2))";
    const scopeFilterSqlNoAlias =
      input.scope === "user"
        ? "scope = 'user'"
        : input.scope === "project"
          ? "(scope = 'project' AND scope_key = ?1)"
          : "(scope = 'user' OR (scope = 'project' AND scope_key = ?1))";
    const normalizeRow = (row: {
      id: number;
      status: string;
      scope: string;
      content: string;
      appliesToRaw: string;
      successCount: number;
      failCount: number;
    }) => {
      let appliesTo: string[] = [];
      try {
        const parsed = JSON.parse(row.appliesToRaw) as unknown;
        if (Array.isArray(parsed)) {
          appliesTo = parsed.filter((value): value is string => typeof value === "string");
        }
      } catch {
        appliesTo = [];
      }
      return {
        id: row.id,
        status: row.status,
        scope: row.scope,
        content: row.content,
        appliesTo,
        successCount: Number.isFinite(row.successCount) ? row.successCount : 0,
        failCount: Number.isFinite(row.failCount) ? row.failCount : 0,
      };
    };
    const cleanedQuery = input.query?.trim();
    if (!cleanedQuery) {
      return (
        this.store.db
          .query(
            `SELECT id, status, scope, content,
                    COALESCE(applies_to, '[]') as appliesToRaw,
                    COALESCE(success_count, 0) as successCount,
                    COALESCE(fail_count, 0) as failCount
             FROM facts
             WHERE type = 'convention'
               AND valid_to IS NULL
               AND status != 'rejected'
               AND ${scopeFilterSqlNoAlias}
             ORDER BY id DESC
             LIMIT ?2`,
          )
          .all(scopeCwd, cleanedLimit) as Array<{
          id: number;
          status: string;
          scope: string;
          content: string;
          appliesToRaw: string;
          successCount: number;
          failCount: number;
        }>
      ).map(normalizeRow);
    }
    const ftsQuery = toFtsOrQuery(cleanedQuery);
    if (!ftsQuery) {
      return [];
    }
    return (
      this.store.db
        .query(
          `SELECT f.id, f.status, f.scope, f.content,
                  COALESCE(f.applies_to, '[]') as appliesToRaw,
                  COALESCE(f.success_count, 0) as successCount,
                  COALESCE(f.fail_count, 0) as failCount
           FROM facts_fts fx
           JOIN facts f ON f.id = fx.rowid
           LEFT JOIN tombstones t ON t.kind = 'fact' AND t.ref_id = f.id
           WHERE facts_fts MATCH ?1
             AND f.type = 'convention'
             AND f.valid_to IS NULL
             AND f.status != 'rejected'
             AND t.id IS NULL
             AND ${scopeFilterSql}
           ORDER BY bm25(facts_fts) ASC
           LIMIT ?3`,
        )
        .all(ftsQuery, scopeCwd, cleanedLimit) as Array<{
        id: number;
        status: string;
        scope: string;
        content: string;
        appliesToRaw: string;
        successCount: number;
        failCount: number;
      }>
    ).map(normalizeRow);
  }

  lookupConventions(input: {
    sessionCwd: string;
    toolName: string;
    paths: string[];
  }): Array<{
    id: number;
    scope: string;
    status: string;
    content: string;
    appliesTo: string[];
    hits: Array<{ pattern: string; kind: "tool" | "ext" | "glob"; pathKey?: string; toolName?: string }>;
    successCount: number;
    failCount: number;
  }> {
    const scopeCwd = normalizeProjectScopeKey(input.sessionCwd);
    const rows = this.store.db
      .query(
        `SELECT id, scope, status, content, COALESCE(applies_to, '[]') as appliesToRaw,
                COALESCE(success_count, 0) as successCount,
                COALESCE(fail_count, 0) as failCount
         FROM facts
         WHERE type = 'convention'
           AND valid_to IS NULL
           AND status != 'rejected'
           AND (scope = 'user' OR (scope = 'project' AND scope_key = ?1))`,
      )
      .all(scopeCwd) as Array<{
      id: number;
      scope: string;
      status: string;
      content: string;
      appliesToRaw: string;
      successCount: number;
      failCount: number;
    }>;
    const matched: Array<{
      id: number;
      scope: string;
      status: string;
      content: string;
      appliesTo: string[];
      hits: Array<{ pattern: string; kind: "tool" | "ext" | "glob"; pathKey?: string; toolName?: string }>;
      successCount: number;
      failCount: number;
    }> = [];
    for (const row of rows) {
      let appliesTo: string[] = [];
      try {
        const parsed = JSON.parse(row.appliesToRaw) as unknown;
        if (Array.isArray(parsed)) {
          appliesTo = parsed.filter((value): value is string => typeof value === "string");
        }
      } catch {
        appliesTo = [];
      }
      if (appliesTo.length === 0) {
        continue;
      }
      const { hits } = matchAppliesTo(appliesTo, {
        toolName: input.toolName,
        paths: input.paths,
        cwd: input.sessionCwd,
        scope: row.scope === "user" ? "user" : "project",
      });
      if (hits.length > 0) {
        const suspended =
          row.status === "proposed" &&
          row.failCount >= 5 &&
          row.failCount > 2 * row.successCount;
        if (suspended) {
          continue;
        }
        matched.push({
          id: row.id,
          scope: row.scope,
          status: row.status,
          content: row.content,
          appliesTo,
          hits,
          successCount: row.successCount,
          failCount: row.failCount,
        });
      }
    }
    return matched;
  }

  markConventionsInjected(ids: number[]): void {
    const cleaned = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (cleaned.length === 0) {
      return;
    }
    const ts = nowIso();
    const stmt = this.store.db.query(
      "UPDATE facts SET use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2 AND type = 'convention' AND valid_to IS NULL",
    );
    for (const id of cleaned) {
      stmt.run(ts, id);
    }
  }

  markFactsUsed(ids: number[]): void {
    const cleaned = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (cleaned.length === 0) {
      return;
    }
    const ts = nowIso();
    const stmt = this.store.db.query(
      "UPDATE facts SET use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2 AND valid_to IS NULL",
    );
    for (const id of cleaned) {
      stmt.run(ts, id);
    }
  }

  recordConventionOutcome(ids: number[], ok: boolean): void {
    const cleaned = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (cleaned.length === 0) {
      return;
    }
    const incrementSql = ok
      ? "UPDATE facts SET success_count = success_count + 1 WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL"
      : "UPDATE facts SET fail_count = fail_count + 1 WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL";
    const increment = this.store.db.query(incrementSql);
    const read = this.store.db.query(
      "SELECT id, scope, status, success_count, fail_count FROM facts WHERE id = ?1 AND type = 'convention' AND valid_to IS NULL LIMIT 1",
    );
    const toCandidate = this.store.db.query(
      "UPDATE facts SET status = 'proposed' WHERE id = ?1 AND type = 'convention' AND status = 'confirmed' AND valid_to IS NULL",
    );
    this.store.db.transaction(() => {
      for (const id of cleaned) {
        increment.run(id);
        const row = read.get(id) as {
          id: number;
          scope: string;
          status: FactStatus;
          success_count: number;
          fail_count: number;
        } | null;
        if (!row) {
          continue;
        }
        if (
          row.status === "confirmed" &&
          row.fail_count >= 5 &&
          row.fail_count > 2 * row.success_count
        ) {
          toCandidate.run(id);
          console.log(`[memory] convention #${id} moved to proposed after repeated failures`);
          continue;
        }
      }
    })();
  }

  async buildInjection(input: {
    sessionId: string;
    sessionCwd: string;
    topic: TopicRow;
    userMessage: string;
    previousUserMessage?: string | null;
    limit?: number;
    excludeChunkIds?: number[];
    /** Message ids already present in this turn's history window (MI1):
        chunks built from any of these messages are already in context, so
        re-injecting them wastes budget and crowds out cross-topic memory. */
    excludeHistoryMessageIds?: number[];
  }): Promise<MemoryInjectionResult> {
    // MI6: the retrieval query widens beyond the literal message. Long but
    // referential messages ("switch it to Postgres") miss the entities they
    // point at, so FTS recall additionally uses the topic title and the
    // previous user message's keywords. The overlap boost and the vector
    // query stay on the bare current message — its words keep the weight.
    const coreQuery =
      input.userMessage.length < 12 && input.previousUserMessage
        ? `${input.previousUserMessage}\n${input.userMessage}`
        : input.userMessage;
    const auxTerms: string[] = [];
    const pushAux = (text: string | null | undefined, cap: number): void => {
      if (!text) {
        return;
      }
      for (const term of tokenizeHybrid(text)) {
        if (auxTerms.length >= cap) {
          break;
        }
        if (term.length >= 2 && !auxTerms.includes(term)) {
          auxTerms.push(term);
        }
      }
    };
    pushAux(input.topic.title, 8);
    if (input.userMessage.length >= 12 && input.previousUserMessage) {
      // already prepended wholesale in the <12-char case above
      pushAux(input.previousUserMessage, 20);
    }
    const queryText = auxTerms.length > 0 ? `${coreQuery}\n${auxTerms.join(" ")}` : coreQuery;
    const scopeCwd = normalizeProjectScopeKey(input.sessionCwd);
    const ftsQuery = toFtsOrQuery(queryText);
    // Queries with no FTS-searchable terms (e.g. "1+1=3", "4.6.1") fall back
    // to substring matching so numeric/symbol content stays retrievable.
    const likePatterns = ftsQuery ? [] : toLikePatterns(coreQuery);
    if (!ftsQuery && likePatterns.length === 0) {
      return {
        retrievalQuery: queryText,
        injectedBlock: "",
        confirmedBlock: "",
        items: [],
        conflictCheckCount: 0,
        injectedCount: 0,
        tokenEstimate: 0,
      };
    }
    const queryTokens = tokenizeHybrid(coreQuery);
    const windowDays = resolveTimeWindowDays(queryText);
    const maxRows = Math.max(1, Math.min(80, input.limit ?? 24));
    const excludeIds = input.excludeChunkIds ?? [];
    const excludeSet = new Set(excludeIds);
    // MI1: exclude chunks whose source exchange is already in this turn's
    // history window (the old "recent 6 chunks" heuristic undercounts because
    // history usually holds far more turns). Ids are validated integers, so
    // inlining them into the SQL is safe.
    const historyIds = (input.excludeHistoryMessageIds ?? []).filter(
      (id) => Number.isInteger(id) && id > 0,
    );
    const historyFilter =
      historyIds.length > 0
        ? ` AND c.user_message_id NOT IN (${historyIds.join(",")})` +
          ` AND (c.assistant_message_id IS NULL OR c.assistant_message_id NOT IN (${historyIds.join(",")}))`
        : "";

    type ChunkRow = {
      id: number;
      text: string;
      created_at: string;
      topic_id: string;
      cwd: string;
      bm25: number;
      // MI7: human-readable injection labels need the topic title (and the
      // owning session's name for cross-session chunks), not just the id.
      topic_title: string;
      session_id: string;
      session_title: string;
      /** 2C/TR2: task-report provenance (0/NULL for ordinary exchanges). */
      task_id: number | null;
      verification: string;
    };
    // Workspace isolation (memory.crossWorkspace=false, the default): only
    // chunks recorded under the current cwd are retrievable. User-scope facts
    // remain global either way (facts have their own scope filtering).
    const sameWorkspaceOnly = !this.config.crossWorkspace;
    let rawChunkRows: ChunkRow[];
    if (ftsQuery) {
      rawChunkRows = this.store.db
        .query(
          `SELECT c.id, c.text, c.created_at, c.topic_id, c.cwd, bm25(chunks_fts) as bm25,
                  COALESCE(t.title, '') as topic_title, c.session_id, COALESCE(s.title, '') as session_title,
                  c.task_id, COALESCE(c.verification, '') as verification
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           LEFT JOIN topics t ON t.id = c.topic_id
           LEFT JOIN sessions s ON s.id = c.session_id
           LEFT JOIN tombstones tmb ON tmb.kind = 'chunk' AND tmb.ref_id = c.id
           WHERE chunks_fts MATCH ?1 AND tmb.id IS NULL
             AND COALESCE(c.verification, '') != 'revised'
             AND (?3 = 0 OR c.cwd = ?4)${historyFilter}
           ORDER BY bm25(chunks_fts) ASC
           LIMIT ?2`,
        )
        .all(ftsQuery, maxRows, sameWorkspaceOnly ? 1 : 0, scopeCwd) as ChunkRow[];
    } else {
      const likeWhere = likePatterns
        .map((_, i) => `c.text LIKE ?${i + 1} ESCAPE '\\'`)
        .join(" OR ");
      rawChunkRows = this.store.db
        .query(
          `SELECT c.id, c.text, c.created_at, c.topic_id, c.cwd, 0 as bm25,
                  COALESCE(t.title, '') as topic_title, c.session_id, COALESCE(s.title, '') as session_title,
                  c.task_id, COALESCE(c.verification, '') as verification
           FROM chunks c
           LEFT JOIN topics t ON t.id = c.topic_id
           LEFT JOIN sessions s ON s.id = c.session_id
           LEFT JOIN tombstones tmb ON tmb.kind = 'chunk' AND tmb.ref_id = c.id
           WHERE tmb.id IS NULL AND (${likeWhere})
             AND COALESCE(c.verification, '') != 'revised'
             AND (?${likePatterns.length + 2} = 0 OR c.cwd = ?${likePatterns.length + 3})${historyFilter}
             -- MI9: LIKE cannot use an index — bound the scan to the most
             -- recent rows instead of walking the whole table.
             AND c.id > (SELECT COALESCE(MAX(id), 0) - 20000 FROM chunks)
           ORDER BY c.id DESC
           LIMIT ?${likePatterns.length + 1}`,
        )
        .all(
          ...likePatterns,
          maxRows,
          sameWorkspaceOnly ? 1 : 0,
          scopeCwd,
        ) as ChunkRow[];
    }

    const filteredChunkRows = rawChunkRows.filter((row) => !excludeSet.has(row.id));
    const chunkBm25Map = new Map<number, number>();
    if (ftsQuery) {
      for (const row of saturateBm25(filteredChunkRows)) {
        chunkBm25Map.set(row.id, row.bm25Norm);
      }
    } else {
      // LIKE fallback: a substring hit is already a binary relevance signal —
      // treat every hit as fully relevant (what the old all-equal min-max
      // produced), ranked by overlap/scope/recency boosts alone.
      for (const row of filteredChunkRows) {
        chunkBm25Map.set(row.id, 1);
      }
    }

    const chunkVectorScores = new Map<number, number>();
    if (this.vectorStore?.enabled) {
      const topVectors = await this.vectorStore.searchChunks(coreQuery, maxRows);
      for (const row of topVectors) {
        chunkVectorScores.set(row.id, row.score);
      }
    }

    const chunkRowsById = new Map<number, (typeof filteredChunkRows)[number]>();
    for (const row of filteredChunkRows) {
      chunkRowsById.set(row.id, row);
    }
    // Vector back-lookup: fetch all missed hits in ONE query (not N+1) and
    // apply the same tombstone filter as the FTS branch — without it,
    // `/memory forget`-deleted content would still be injected via vectors.
    const missingChunkIds = [...chunkVectorScores.keys()].filter(
      (id) => !chunkRowsById.has(id) && !excludeSet.has(id),
    );
    if (missingChunkIds.length > 0) {
      const placeholders = missingChunkIds.map(() => "?").join(", ");
      const vectorChunkRows = this.store.db
        .query(
          `SELECT c.id, c.text, c.created_at, c.topic_id, c.cwd,
                  COALESCE(t.title, '') as topic_title, c.session_id, COALESCE(s.title, '') as session_title,
                  c.task_id, COALESCE(c.verification, '') as verification
           FROM chunks c
           LEFT JOIN topics t ON t.id = c.topic_id
           LEFT JOIN sessions s ON s.id = c.session_id
           WHERE c.id IN (${placeholders})
             AND COALESCE(c.verification, '') != 'revised'
             AND NOT EXISTS (SELECT 1 FROM tombstones tmb WHERE tmb.kind = 'chunk' AND tmb.ref_id = c.id)${historyFilter}`,
        )
        .all(...missingChunkIds) as Array<{
        id: number;
        text: string;
        created_at: string;
        topic_id: string;
        cwd: string;
        topic_title: string;
        session_id: string;
        session_title: string;
        task_id: number | null;
        verification: string;
      }>;
      for (const row of vectorChunkRows) {
        if (!sameWorkspaceOnly || row.cwd === scopeCwd) {
          chunkRowsById.set(row.id, { ...row, bm25: 0 });
        }
      }
    }

    const normalizedChunks = [...chunkRowsById.values()].map((row) => {
      const overlapBoost = computeOverlapBoost(queryTokens, row.text);
      const scopeBoost =
        row.topic_id === input.topic.id ? 1.5 : row.cwd === scopeCwd ? 1.3 : 1;
      const baseScore = this.vectorStore?.enabled
        ? 0.6 * (chunkVectorScores.get(row.id) ?? 0) + 0.4 * (chunkBm25Map.get(row.id) ?? 0)
        : chunkBm25Map.get(row.id) ?? 0;
      const score =
        baseScore * overlapBoost * scopeBoost * recencyDecay(row.created_at) +
        timeWindowBoost(row.created_at, windowDays);
      return {
        id: row.id,
        kind: "chunk" as const,
        text: row.text,
        score,
        createdAt: row.created_at,
        topicId: row.topic_id,
        cwd: row.cwd,
        topicTitle: row.topic_title,
        sessionId: row.session_id,
        sessionTitle: row.session_title,
        taskReport: row.task_id
          ? `[子任务 #${row.task_id} 报告${row.verification ? ` · ${row.verification}` : ""}]`
          : undefined,
      };
    });

    type FactRow = {
      id: number;
      type: FactType;
      content: string;
      status: FactStatus;
      source: FactSource;
      evidence: string;
      scope: FactScope;
      scope_key: string;
      created_at: string;
      topic_id: string | null;
      bm25: number;
      topic_title: string;
      observation_turns: number;
    };
    let factRows: FactRow[];
    if (ftsQuery) {
      factRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence,
                  f.scope, f.scope_key, f.created_at, f.topic_id, bm25(facts_fts) as bm25,
                  COALESCE(t.title, '') as topic_title,
                  COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts_fts
           JOIN facts f ON f.id = facts_fts.rowid
           LEFT JOIN topics t ON t.id = f.topic_id
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           LEFT JOIN tombstones tmb ON tmb.kind = 'fact' AND tmb.ref_id = f.id
           WHERE facts_fts MATCH ?1
             AND f.valid_to IS NULL
             AND tmb.id IS NULL
             AND f.type != 'convention'
             AND (
               f.scope = 'user'
               OR (f.scope = 'project' AND f.scope_key = ?2)
               OR (f.scope = 'topic' AND f.scope_key = ?3)
             )
           ORDER BY bm25(facts_fts) ASC
           LIMIT ?4`,
        )
        .all(ftsQuery, scopeCwd, input.topic.id, maxRows) as FactRow[];
    } else {
      const likeWhere = likePatterns
        .map((_, i) => `f.content LIKE ?${i + 3} ESCAPE '\\'`)
        .join(" OR ");
      factRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence,
                  f.scope, f.scope_key, f.created_at, f.topic_id, 0 as bm25,
                  COALESCE(t.title, '') as topic_title,
                  COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts f
           LEFT JOIN topics t ON t.id = f.topic_id
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           LEFT JOIN tombstones tmb ON tmb.kind = 'fact' AND tmb.ref_id = f.id
           WHERE f.valid_to IS NULL
             AND tmb.id IS NULL
             AND f.type != 'convention'
             AND (
               f.scope = 'user'
               OR (f.scope = 'project' AND f.scope_key = ?1)
               OR (f.scope = 'topic' AND f.scope_key = ?2)
             )
             AND (${likeWhere})
             -- MI9: bound the LIKE scan to the most recent rows.
             AND f.id > (SELECT COALESCE(MAX(id), 0) - 20000 FROM facts)
           ORDER BY f.id DESC
           LIMIT ?${likePatterns.length + 3}`,
        )
        .all(scopeCwd, input.topic.id, ...likePatterns, maxRows) as FactRow[];
    }

    const factBm25Map = new Map<number, number>();
    if (ftsQuery) {
      for (const row of saturateBm25(factRows)) {
        factBm25Map.set(row.id, row.bm25Norm);
      }
    } else {
      // LIKE fallback: binary relevance — see the chunk branch above.
      for (const row of factRows) {
        factBm25Map.set(row.id, 1);
      }
    }
    const factVectorScores = new Map<number, number>();
    if (this.vectorStore?.enabled) {
      const topVectors = await this.vectorStore.searchFacts(coreQuery, maxRows);
      for (const row of topVectors) {
        factVectorScores.set(row.id, row.score);
      }
    }
    const factRowsById = new Map<number, (typeof factRows)[number]>();
    for (const row of factRows) {
      factRowsById.set(row.id, row);
    }
    // Same back-lookup consolidation as chunks: one IN(...) query, with the
    // tombstone filter the FTS branch applies (valid_to alone is not enough —
    // forgetFact writes a tombstone AND stamps valid_to, but other paths may
    // tombstone without valid_to).
    const missingFactIds = [...factVectorScores.keys()].filter(
      (id) => !factRowsById.has(id),
    );
    if (missingFactIds.length > 0) {
      const placeholders = missingFactIds.map(() => "?").join(", ");
      const vectorFactRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence,
                  f.scope, f.scope_key, f.created_at, f.topic_id,
                  COALESCE(t.title, '') as topic_title,
                  COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts f
           LEFT JOIN topics t ON t.id = f.topic_id
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           WHERE f.id IN (${placeholders})
             AND f.valid_to IS NULL
             AND f.type != 'convention'
             AND NOT EXISTS (SELECT 1 FROM tombstones tmb WHERE tmb.kind = 'fact' AND tmb.ref_id = f.id)`,
        )
        .all(...missingFactIds) as Array<{
        id: number;
        type: FactType;
        content: string;
        status: FactStatus;
        source: FactSource;
        evidence: string;
        scope: FactScope;
        scope_key: string;
        created_at: string;
        topic_id: string | null;
        topic_title: string;
        observation_turns: number;
      }>;
      for (const row of vectorFactRows) {
        if (
          row.scope !== "user" &&
          !(row.scope === "project" && row.scope_key === scopeCwd) &&
          !(row.scope === "topic" && row.scope_key === input.topic.id)
        ) {
          continue;
        }
        factRowsById.set(row.id, { ...row, bm25: 0 });
      }
    }

    const factScore = (row: {
      id: number;
      type: FactType;
      content: string;
      created_at: string;
      scope: FactScope;
      scope_key: string;
      topic_id: string | null;
    }): number => {
      const overlapBoost = computeOverlapBoost(queryTokens, row.content);
      const scopeBoost =
        row.scope === "topic" && row.scope_key === input.topic.id
          ? 1.5
          : row.scope === "project" && row.scope_key === scopeCwd
            ? 1.3
            : 1;
      const noDecay =
        row.type === "decision" || row.type === "preference" || row.type === "correction";
      const baseScore = this.vectorStore?.enabled
        ? 0.6 * (factVectorScores.get(row.id) ?? 0) + 0.4 * (factBm25Map.get(row.id) ?? 0)
        : factBm25Map.get(row.id) ?? 0;
      return (
        baseScore * overlapBoost * scopeBoost * (noDecay ? 1 : recencyDecay(row.created_at)) +
        timeWindowBoost(row.created_at, windowDays)
      );
    };

    const normalizedFacts = [...factRowsById.values()].map((row) => ({
      id: row.id,
      kind: "fact" as const,
      text: row.content,
      score: factScore(row),
      createdAt: row.created_at,
      topicId: row.topic_id,
      scope: row.scope,
      status: row.status,
      type: row.type,
      source: row.source,
      evidence: row.evidence,
      topicTitle: row.topic_title,
      observationTurns: row.observation_turns,
    }));

    const merged = [...normalizedChunks, ...normalizedFacts].sort((a, b) => b.score - a.score);
    // MI4 floors. Absolute: a lone weak candidate (~0 base score) must not be
    // injected just because it is the only one. Relative (topScore × ratio):
    // only meaningful with ≥3 candidates — with 2, a strong+decent pair would
    // see the decent one zeroed for no reason.
    const ABSOLUTE_SCORE_FLOOR = 0.05;
    const topScore = merged[0]?.score ?? 0;
    // Both floors only kick in with ≥3 candidates. Small sets: flood risk is
    // nil and tiny corpora (idf≈0 → scores near zero, e.g. a brand-new
    // workspace) would otherwise get NO injection at all — their only
    // relevant memory must still surface (MI4 fresh-corpus edge).
    const relativeFloor =
      this.config.injectMinScoreRatio > 0 && merged.length >= 3
        ? topScore * this.config.injectMinScoreRatio
        : 0;
    const absoluteFloor = merged.length >= 3 ? ABSOLUTE_SCORE_FLOOR : 0;
    const minScore = Math.max(absoluteFloor, relativeFloor);
    const items: MemoryItem[] = [];
    let usedTokens = 0;
    for (const row of merged) {
      if (row.score < minScore) {
        break; // sorted desc — everything after is below the floor too
      }
      const estimate = estimateTokens(row.text);
      if (usedTokens + estimate > this.config.injectTokenBudget) {
        continue;
      }
      items.push(row);
      usedTokens += estimate;
    }

    // MI2: confirmed facts get an INDEPENDENT retrieval for the conflict-check
    // block. Previously `confirmed` was filtered from the post-floor,
    // post-budget `items`, so a confirmed decision missed by wording mismatch,
    // low rank, or the token budget silently skipped conflict checking this
    // turn — exactly when phrasing diverges. Looser recall (bigger FTS pool +
    // vector hits), own 800-token budget, no min-score floor.
    const CONFIRMED_TYPES = "('decision','preference','correction','fact')";
    const confirmedCandidateLimit = 60;
    let confirmedCandidateRows: FactRow[] = [];
    if (ftsQuery) {
      confirmedCandidateRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence, f.scope, f.scope_key, f.created_at, f.topic_id, bm25(facts_fts) as bm25,
                  COALESCE(t.title, '') as topic_title, COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts_fts
           JOIN facts f ON f.id = facts_fts.rowid
           LEFT JOIN topics t ON t.id = f.topic_id
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           LEFT JOIN tombstones tmb ON tmb.kind = 'fact' AND tmb.ref_id = f.id
           WHERE facts_fts MATCH ?1
             AND f.valid_to IS NULL
             AND tmb.id IS NULL
             AND f.status = 'confirmed'
             AND f.type IN ${CONFIRMED_TYPES}
             AND (
               f.scope = 'user'
               OR (f.scope = 'project' AND f.scope_key = ?2)
               OR (f.scope = 'topic' AND f.scope_key = ?3)
             )
           ORDER BY bm25(facts_fts) ASC
           LIMIT ?4`,
        )
        .all(ftsQuery, scopeCwd, input.topic.id, confirmedCandidateLimit) as FactRow[];
    } else {
      const likeWhere = likePatterns
        .map((_, i) => `f.content LIKE ?${i + 3} ESCAPE '\\'`)
        .join(" OR ");
      confirmedCandidateRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence, f.scope, f.scope_key, f.created_at, f.topic_id, 0 as bm25,
                  '' as topic_title, COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts f
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           LEFT JOIN tombstones t ON t.kind = 'fact' AND t.ref_id = f.id
           WHERE f.valid_to IS NULL
             AND t.id IS NULL
             AND f.status = 'confirmed'
             AND f.type IN ${CONFIRMED_TYPES}
             AND (
               f.scope = 'user'
               OR (f.scope = 'project' AND f.scope_key = ?1)
               OR (f.scope = 'topic' AND f.scope_key = ?2)
             )
             AND (${likeWhere})
             -- MI9: bound the LIKE scan to the most recent rows.
             AND f.id > (SELECT COALESCE(MAX(id), 0) - 20000 FROM facts)
           ORDER BY f.id DESC
           LIMIT ?${likePatterns.length + 3}`,
        )
        .all(scopeCwd, input.topic.id, ...likePatterns, confirmedCandidateLimit) as FactRow[];
    }
    const confirmedById = new Map<number, (typeof confirmedCandidateRows)[number]>();
    for (const row of confirmedCandidateRows) {
      confirmedById.set(row.id, row);
    }
    // Add vector-only confirmed hits (semantic recall catches rephrasing that
    // FTS rank misses), batched to avoid per-id queries.
    const missingConfirmedIds = [...factVectorScores.keys()].filter(
      (id) => !confirmedById.has(id),
    );
    if (missingConfirmedIds.length > 0) {
      const placeholders = missingConfirmedIds.map(() => "?").join(", ");
      const vectorConfirmedRows = this.store.db
        .query(
          `SELECT f.id, f.type, f.content, f.status, f.source, COALESCE(f.evidence, '') as evidence, f.scope, f.scope_key, f.created_at, f.topic_id,
                  COALESCE(t.title, '') as topic_title, COALESCE(json_array_length(fo.distinct_turns_json), 0) as observation_turns
           FROM facts f
           LEFT JOIN topics t ON t.id = f.topic_id
           LEFT JOIN failure_observations fo ON fo.fact_id = f.id
           WHERE f.id IN (${placeholders})
             AND f.valid_to IS NULL
             AND f.status = 'confirmed'
             AND f.type IN ${CONFIRMED_TYPES}
             AND NOT EXISTS (SELECT 1 FROM tombstones tmb WHERE tmb.kind = 'fact' AND tmb.ref_id = f.id)`,
        )
        .all(...missingConfirmedIds) as Array<{
        id: number;
        type: FactType;
        content: string;
        status: FactStatus;
        source: FactSource;
        evidence: string;
        scope: FactScope;
        scope_key: string;
        created_at: string;
        topic_id: string | null;
        topic_title: string;
        observation_turns: number;
      }>;
      for (const row of vectorConfirmedRows) {
        if (
          row.scope !== "user" &&
          !(row.scope === "project" && row.scope_key === scopeCwd) &&
          !(row.scope === "topic" && row.scope_key === input.topic.id)
        ) {
          continue;
        }
        confirmedById.set(row.id, { ...row, bm25: 0 });
      }
    }
    const confirmedScored = [...confirmedById.values()]
      .map((row) => ({
        id: row.id,
        kind: "fact" as const,
        text: row.content,
        score: factScore(row),
        createdAt: row.created_at,
        topicId: row.topic_id,
        scope: row.scope,
        status: row.status,
        type: row.type,
        source: row.source,
        evidence: row.evidence,
        observationTurns: row.observation_turns,
      }))
      .sort((a, b) => b.score - a.score);
    const CONFIRMED_BLOCK_TOKEN_BUDGET = 800;
    const confirmed: MemoryItem[] = [];
    let confirmedTokens = 0;
    for (const item of confirmedScored) {
      const estimate = estimateTokens(item.text);
      if (confirmedTokens + estimate > CONFIRMED_BLOCK_TOKEN_BUDGET) {
        continue;
      }
      confirmed.push(item);
      confirmedTokens += estimate;
    }

    // A confirmed fact now lives only in the conflict-check block, never twice.
    // (Ids collide across the separate chunks/facts sequences, so match kind
    // as well — chunk #1 must not be removed because fact #1 was confirmed.)
    const confirmedIds = new Set(confirmed.map((item) => item.id));
    const memoryItems = items.filter(
      (item) => !(item.kind === "fact" && confirmedIds.has(item.id)),
    );
    const injectedLines = memoryItems.map((item) => {
      // MI7: show the topic TITLE (fall back to the raw id), and for chunks
      // that belong to another session also that session's name — a bare
      // topic id is meaningless to the model.
      const topicText = item.topicTitle
        ? `topic "${item.topicTitle}"`
        : item.topicId
          ? `topic "${item.topicId}"`
          : "global";
      const crossSession =
        item.kind === "chunk" &&
        item.sessionTitle &&
        item.sessionId &&
        input.sessionId &&
        item.sessionId !== input.sessionId
          ? ` (session "${item.sessionTitle}")`
          : "";
      const sourceText =
        item.kind === "fact"
          ? `${item.type}/${item.status}/${item.source ?? "unknown"}`
          : "exchange";
      const taskPrefix = item.kind === "chunk" && item.taskReport ? `${item.taskReport} ` : "";
      const observationLabel =
        item.kind === "fact" && item.evidence?.startsWith("failure-observation:")
          ? item.status === "not_contradicted"
            ? `[auto-recorded observation — may be outdated; seen in ${Math.max(
                1,
                item.observationTurns ?? 1,
              )} turns] `
            : "[auto-recorded observation — may be outdated] "
          : "";
      return `- [${relativeTimeText(item.createdAt)} · ${topicText}${crossSession} · ${sourceText}] ${taskPrefix}${observationLabel}${item.text}`;
    });

    const confirmedLines = confirmed.map(
      (item) => `- (${item.id}) ${item.text}`,
    );
    const injectedBlock =
      injectedLines.length === 0
        ? ""
        : [
            "Relevant memory retrieved for this request:",
            ...injectedLines,
          ].join("\n");
    const confirmedBlock =
      confirmedLines.length === 0
        ? ""
        : [
            "Prior confirmed decisions relevant to this request:",
            ...confirmedLines,
            "If the user's request conflicts with any of these, still answer, and at the END of your answer add a short section `⚠ Possible conflict with earlier decisions:` listing each conflict and asking the user to confirm; do not mention it if there is no real conflict.",
          ].join("\n");

    const injectedFactIds = [...memoryItems, ...confirmed].filter(
      (item) => item.kind === "fact",
    );
    if (injectedFactIds.length > 0) {
      for (const item of injectedFactIds) {
        this.store.db
          .query(
            "UPDATE facts SET use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2",
          )
          .run(nowIso(), item.id);
      }
    }

    return {
      retrievalQuery: queryText,
      injectedBlock,
      confirmedBlock,
      items: [...memoryItems, ...confirmed],
      conflictCheckCount: confirmed.length,
      injectedCount: memoryItems.length + confirmed.length,
      tokenEstimate: usedTokens + confirmedTokens,
    };
  }

  async reindexVectors(): Promise<void> {
    if (!this.vectorStore?.enabled) {
      return;
    }
    await this.vectorStore.reindexAll();
  }

  buildCoreMemorySystemPrefix(topic: TopicRow, maxTokens = 1000): string {
    const rows = this.store.db
      .query(
        `SELECT id, type, content
         FROM facts
         WHERE scope = 'user'
           AND status = 'confirmed'
           AND valid_to IS NULL
           AND type IN ('preference', 'correction')
         ORDER BY id DESC
         LIMIT 200`,
      )
      .all() as Array<{ id: number; type: string; content: string }>;
    if (rows.length === 0) {
      return "";
    }
    const picked: string[] = [];
    let used = 0;
    for (const row of rows) {
      const line = `- (${row.id}) [${row.type}] ${row.content}`;
      const tok = estimateTokens(line);
      if (used + tok > maxTokens) {
        break;
      }
      picked.push(line);
      used += tok;
    }
    if (picked.length === 0) {
      return "";
    }
    return ["User confirmed core preferences/corrections:", ...picked].join("\n");
  }

  getConfirmedDecisionNotesForPath(path: string): string[] {
    const baseName = path.split(/[\\/]/).pop() ?? path;
    const rows = this.store.db
      .query(
        `SELECT id, content, related_files
         FROM facts
         WHERE type = 'decision'
           AND status = 'confirmed'
           AND valid_to IS NULL
         ORDER BY id DESC
         LIMIT 200`,
      )
      .all() as Array<{ id: number; content: string; related_files: string | null }>;
    const hits: string[] = [];
    for (const row of rows) {
      let related: string[] = [];
      try {
        related = row.related_files ? (JSON.parse(row.related_files) as string[]) : [];
      } catch {
        related = [];
      }
      const match = related.some((entry) => {
        const normalized = normalizeLower(entry);
        return (
          normalized.includes(normalizeLower(path)) ||
          normalized.endsWith(normalizeLower(baseName))
        );
      });
      if (match) {
        hits.push(`(${row.id}) ${row.content}`);
      }
    }
    return hits;
  }
}
