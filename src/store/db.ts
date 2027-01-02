import { mkdir } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { shortId } from "../util/id";
import { redactSecrets } from "../util/redact";
import { toHybridSearchText } from "../util/text";

export type MessageRole = "user" | "assistant" | "system";
export type MessageOrigin = "user" | "system";

export interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  created_at: string;
  last_active_at: string;
}

export interface ToolEventInsert {
  sessionId: string;
  topicId: string;
  userMessageId: number | null;
  step: number;
  toolName: string;
  argumentsText: string;
  result: string;
  isError: boolean;
  durationMs?: number;
}

export interface TopicCard {
  title: string;
  summary: string;
  titleLocked?: boolean;
  decisions?: string[];
  files?: string[];
  todo?: string[];
}

export interface TopicRow {
  id: string;
  session_id: string;
  title: string;
  card_json: string;
  todos_json: string | null;
  vector: Uint8Array | null;
  vector_model: string | null;
  created_at: string;
  last_active_at: string;
  status: string;
  working_state: string | null;
  history_window_start_message_id: number | null;
}

export interface MessageRow {
  id: number;
  session_id: string;
  topic_id: string;
  role: MessageRole;
  origin: MessageOrigin;
  content: string;
  reasoning: string | null;
  created_at: string;
  token_estimate: number;
  compacted: number;
  meta_json: string | null;
}

export interface TopicListRow {
  id: string;
  title: string;
  last_active_at: string;
  message_count: number;
  status: string;
}

export type RouteMethod = "rule" | "similarity" | "llm" | "manual";
export type RouteAction = "stay" | "switch" | "create";

export interface RouteCandidate {
  topicId: string;
  title: string;
  score: number;
}

export interface RouteDecisionRecord {
  id: number;
  session_id: string;
  message_id: number | null;
  created_at: string;
  method: RouteMethod;
  chosen_topic_id: string | null;
  action: RouteAction;
  candidates_json: string;
  corrected_to_topic_id: string | null;
}

export interface RouteDecisionInsert {
  sessionId: string;
  messageId: number | null;
  method: RouteMethod;
  chosenTopicId: string | null;
  action: RouteAction;
  candidates: RouteCandidate[];
}

export interface InboxRow {
  id: number;
  target_topic_id: string;
  sender: string;
  priority: "info" | "steer";
  content: string;
  created_at: string;
  consumed_at: string | null;
}

export type UserPendingItemKind = "assumption" | "decision_needed" | "user_action";
export type UserPendingItemStatus = "open" | "resolved";

export interface UserPendingItemRow {
  id: number;
  session_id: string;
  topic_id: string;
  kind: UserPendingItemKind;
  summary: string;
  chosen_default: string | null;
  impact: string | null;
  status: UserPendingItemStatus;
  created_at: string;
  resolved_at: string | null;
  origin_message_id: number | null;
}

export interface SupervisorChainRow {
  topic_id: string;
  session_id: string;
  chain_id: string;
  goal_text: string;
  amendments_json: string;
  started_at: string;
  updated_at: string;
  stopped_until_user: number;
  continuation_turns: number;
  supervisor_state: string;
  supervisor_error: string | null;
}

export type SupervisorDecisionMode =
  | "between_turns"
  | "mid_turn"
  | "fallback"
  | "status_set"
  | "status_clear"
  | "parked";
export type SupervisorObservationStatus = "normal" | "attention" | "error";

export interface SupervisorDecisionRow {
  id: number;
  session_id: string;
  topic_id: string;
  chain_id: string;
  mode: SupervisorDecisionMode;
  status: SupervisorObservationStatus;
  observations_json: string;
  signals_json: string;
  model: string;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
}

export interface FileSnapshotRow {
  id: number;
  session_id: string;
  topic_id: string;
  user_message_id: number | null;
  path: string;
  content: Uint8Array | null;
  created_at: string;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  card_json TEXT NOT NULL,
  todos_json TEXT NULL,
  vector BLOB NULL,
  vector_model TEXT NULL,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  working_state TEXT NULL,
  history_window_start_message_id INTEGER NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_topics_session_active ON topics(session_id, status, last_active_at DESC);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  role TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user',
  content TEXT NOT NULL,
  reasoning TEXT NULL,
  created_at TEXT NOT NULL,
  token_estimate INTEGER NOT NULL,
  compacted INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id)
);
CREATE INDEX IF NOT EXISTS idx_messages_topic_created ON messages(topic_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, id DESC);
CREATE TABLE IF NOT EXISTS route_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  message_id INTEGER NULL,
  created_at TEXT NOT NULL,
  method TEXT NOT NULL,
  chosen_topic_id TEXT NULL,
  action TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  corrected_to_topic_id TEXT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(message_id) REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_route_decisions_session_created ON route_decisions(session_id, id DESC);
CREATE TABLE IF NOT EXISTS tool_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  user_message_id INTEGER NULL,
  step INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  result TEXT NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id),
  FOREIGN KEY(user_message_id) REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_tool_events_session_created ON tool_events(session_id, id DESC);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  user_message_id INTEGER NOT NULL,
  assistant_message_id INTEGER NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  cwd TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id),
  FOREIGN KEY(user_message_id) REFERENCES messages(id),
  FOREIGN KEY(assistant_message_id) REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_chunks_topic_created ON chunks(topic_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_chunks_session_created ON chunks(session_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_chunks_user_msg ON chunks(user_message_id);
CREATE INDEX IF NOT EXISTS idx_chunks_assistant_msg ON chunks(assistant_message_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  tokenized_text,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS chunk_vectors (
  chunk_id INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  FOREIGN KEY(chunk_id) REFERENCES chunks(id)
);
CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model ON chunk_vectors(model);
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence TEXT NOT NULL,
  topic_id TEXT NULL,
  related_files TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT '',
  valid_from TEXT NOT NULL,
  valid_to TEXT NULL,
  supersedes_id INTEGER NULL,
  use_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(topic_id) REFERENCES topics(id),
  FOREIGN KEY(supersedes_id) REFERENCES facts(id)
);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope, scope_key);
CREATE INDEX IF NOT EXISTS idx_facts_topic ON facts(topic_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_facts_type_status ON facts(type, status);
CREATE INDEX IF NOT EXISTS idx_facts_validity ON facts(valid_to, valid_from);
CREATE INDEX IF NOT EXISTS idx_facts_use ON facts(use_count DESC, last_used_at DESC);
CREATE TABLE IF NOT EXISTS failure_observations (
  fact_id INTEGER PRIMARY KEY,
  scope_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target_key TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  distinct_turns_json TEXT NOT NULL DEFAULT '[]',
  last_seen TEXT NOT NULL,
  last_error TEXT NOT NULL,
  FOREIGN KEY(fact_id) REFERENCES facts(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_failure_observations_scope_signature ON failure_observations(scope_key, signature);
CREATE INDEX IF NOT EXISTS idx_failure_observations_tool_target ON failure_observations(tool_name, target_key);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  tokenized_text,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS fact_vectors (
  fact_id INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  FOREIGN KEY(fact_id) REFERENCES facts(id)
);
CREATE INDEX IF NOT EXISTS idx_fact_vectors_model ON fact_vectors(model);
CREATE TABLE IF NOT EXISTS tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tombstones_kind_ref ON tombstones(kind, ref_id);
CREATE TABLE IF NOT EXISTS kb_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  seeds_json TEXT NOT NULL DEFAULT '[]',
  version_hint TEXT NOT NULL DEFAULT '',
  refresh_days INTEGER NOT NULL DEFAULT 30,
  capacity_chunks INTEGER NOT NULL DEFAULT 3000,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id INTEGER NOT NULL,
  parent_id INTEGER NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  source_tier INTEGER NOT NULL DEFAULT 5,
  version TEXT NULL,
  heat REAL NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  content_hash TEXT NULL,
  FOREIGN KEY(domain_id) REFERENCES kb_domains(id),
  FOREIGN KEY(parent_id) REFERENCES kb_nodes(id)
);
CREATE INDEX IF NOT EXISTS idx_kb_nodes_domain_level ON kb_nodes(domain_id, level);
CREATE INDEX IF NOT EXISTS idx_kb_nodes_heat ON kb_nodes(domain_id, heat DESC);
CREATE INDEX IF NOT EXISTS idx_kb_nodes_source ON kb_nodes(source_url);
CREATE TABLE IF NOT EXISTS kb_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL,
  anchor TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  FOREIGN KEY(node_id) REFERENCES kb_nodes(id)
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_node ON kb_chunks(node_id);
CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  tokenized_text,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS kb_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL,
  old_hash TEXT NULL,
  new_hash TEXT NULL,
  reason TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  changed_at TEXT NOT NULL,
  FOREIGN KEY(node_id) REFERENCES kb_nodes(id)
);
CREATE INDEX IF NOT EXISTS idx_kb_history_node ON kb_history(node_id, id DESC);
CREATE TABLE IF NOT EXISTS kb_fetch_counters (
  domain_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(domain_id, day),
  FOREIGN KEY(domain_id) REFERENCES kb_domains(id)
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  parent_topic_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT NULL,
  transcript_json TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(parent_topic_id) REFERENCES topics(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_session_status ON tasks(session_id, status, id);
CREATE TABLE IF NOT EXISTS model_notes (
  spec TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'research',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_topic_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  priority TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT NULL,
  FOREIGN KEY(target_topic_id) REFERENCES topics(id)
);
CREATE INDEX IF NOT EXISTS idx_inbox_target_consumed ON inbox(target_topic_id, consumed_at, id);
CREATE TABLE IF NOT EXISTS user_pending_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  chosen_default TEXT NULL,
  impact TEXT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  resolved_at TEXT NULL,
  origin_message_id INTEGER NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id),
  FOREIGN KEY(origin_message_id) REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_user_pending_items_topic_status ON user_pending_items(topic_id, status, id DESC);
CREATE TABLE IF NOT EXISTS supervisor_chains (
  topic_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  goal_text TEXT NOT NULL,
  amendments_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  stopped_until_user INTEGER NOT NULL DEFAULT 0,
  continuation_turns INTEGER NOT NULL DEFAULT 0,
  supervisor_state TEXT NOT NULL DEFAULT 'ok',
  supervisor_error TEXT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id)
);
CREATE INDEX IF NOT EXISTS idx_supervisor_chains_session_updated ON supervisor_chains(session_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS supervisor_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  observations_json TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  model TEXT NOT NULL,
  latency_ms INTEGER NULL,
  input_tokens INTEGER NULL,
  output_tokens INTEGER NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id)
);
CREATE INDEX IF NOT EXISTS idx_supervisor_decisions_topic_created ON supervisor_decisions(topic_id, id DESC);
CREATE TABLE IF NOT EXISTS file_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  user_message_id INTEGER NULL,
  path TEXT NOT NULL,
  content BLOB NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(session_id) REFERENCES sessions(id),
  FOREIGN KEY(topic_id) REFERENCES topics(id),
  FOREIGN KEY(user_message_id) REFERENCES messages(id)
);
CREATE INDEX IF NOT EXISTS idx_file_snapshots_turn ON file_snapshots(topic_id, user_message_id, id DESC);
CREATE TABLE IF NOT EXISTS pending_arbitrations (
  topic_id TEXT PRIMARY KEY,
  fact_ids TEXT NOT NULL,
  marker_text TEXT NOT NULL,
  rounds INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

function nowIso(): string {
  return new Date().toISOString();
}

function defaultCard(title: string): TopicCard {
  return {
    title,
    summary: "",
  };
}

export const HISTORY_WINDOW_TRIM_RATIO = 0.6;
const HISTORY_WINDOW_FALLBACK_SCAN_LIMIT = 500;

function clampHistoryTrimRatio(value: number): number {
  if (!Number.isFinite(value)) {
    return HISTORY_WINDOW_TRIM_RATIO;
  }
  return Math.min(0.95, Math.max(0.2, value));
}

function takeRowsWithinBudget(
  rows: MessageRow[],
  tokenBudget: number,
): { rows: MessageRow[]; overflowed: boolean } {
  const selected: MessageRow[] = [];
  let used = 0;
  for (const row of rows) {
    const tokenEstimate = Math.max(0, row.token_estimate);
    if (used + tokenEstimate > tokenBudget) {
      return { rows: selected, overflowed: true };
    }
    selected.push(row);
    used += tokenEstimate;
  }
  return { rows: selected, overflowed: false };
}

export function selectSteppedHistoryWindow(input: {
  rows: MessageRow[];
  tokenBudget: number;
  anchorMessageId?: number | null;
  excludeIds?: readonly number[];
  trimRatio?: number;
}): { rows: MessageRow[]; anchorMessageId: number | null } {
  const rows = input.rows;
  const excluded = new Set(input.excludeIds ?? []);
  if (rows.length === 0) {
    return { rows: [], anchorMessageId: null };
  }
  const tokenBudget = Math.max(0, Math.floor(input.tokenBudget));
  if (tokenBudget <= 0) {
    return {
      rows: [],
      anchorMessageId:
        typeof input.anchorMessageId === "number" ? input.anchorMessageId : rows[0]?.id ?? null,
    };
  }

  let anchorIndex = 0;
  if (typeof input.anchorMessageId === "number") {
    const foundIndex = rows.findIndex((row) => row.id === input.anchorMessageId);
    if (foundIndex >= 0) {
      anchorIndex = foundIndex;
    }
  }

  let window = takeRowsWithinBudget(rows.slice(anchorIndex), tokenBudget);
  if (window.overflowed) {
    const trimBudget = Math.max(
      1,
      Math.floor(tokenBudget * clampHistoryTrimRatio(input.trimRatio ?? HISTORY_WINDOW_TRIM_RATIO)),
    );
    let trimmedStart = rows.length;
    let used = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const tokenEstimate = Math.max(0, rows[i].token_estimate);
      if (used + tokenEstimate > trimBudget) {
        if (trimmedStart === rows.length && tokenEstimate <= tokenBudget) {
          trimmedStart = i;
        }
        break;
      }
      used += tokenEstimate;
      trimmedStart = i;
    }
    if (trimmedStart === rows.length) {
      trimmedStart = rows.length - 1;
    }
    anchorIndex = Math.max(0, trimmedStart);
    window = takeRowsWithinBudget(rows.slice(anchorIndex), tokenBudget);
    while (window.overflowed && anchorIndex < rows.length - 1) {
      anchorIndex += 1;
      window = takeRowsWithinBudget(rows.slice(anchorIndex), tokenBudget);
    }
  }

  const anchorMessageId = rows[anchorIndex]?.id ?? null;
  const selectedRows = window.rows.filter((row) => !excluded.has(row.id));
  return { rows: selectedRows, anchorMessageId };
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db
    .query(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function hasTable(db: Database, table: string): boolean {
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1")
    .get(table) as { name?: string } | null;
  return Boolean(row?.name);
}

function getTableSql(db: Database, table: string): string {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1")
    .get(table) as { sql: string | null } | null;
  return row?.sql ?? "";
}

const PROJECT_ROOT_MARKERS = [".git", ".p4config", "P4CONFIG"];

/** Workspace scope key (REVIEW_2026-12-07 MI5): memory is scoped to the
    PROJECT, not the raw cwd, so sessions opened in sibling subdirectories of
    one repository share chunks and project facts. The key is the nearest
    ancestor directory containing a VCS/config marker, realpath-resolved,
    lowercased on Windows, without trailing separators. The same function is
    used at write time, query time, and by the one-time migration below, so
    all three always agree. User-scope facts (scope_key = '') are untouched. */
export function normalizeProjectScopeKey(cwd: string): string {
  let dir = cwd;
  try {
    dir = realpathSync(dir);
  } catch {
    // the directory may no longer exist; fall back to the literal path
  }
  for (;;) {
    if (PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(dir, marker)))) {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  let key = dir.replace(/[\\/]+$/, "");
  if (process.platform === "win32") {
    key = key.toLowerCase();
  }
  return key;
}

function needsFtsRebuild(sql: string): boolean {
  return /\bcontent\s*=/.test(sql);
}

function rebuildChunksFts(db: Database): void {
  db.exec("DELETE FROM chunks_fts");
  const rows = db
    .query("SELECT id, text FROM chunks ORDER BY id ASC")
    .all() as Array<{ id: number; text: string }>;
  const insert = db.query("INSERT INTO chunks_fts(rowid, tokenized_text) VALUES(?1, ?2)");
  for (const row of rows) {
    insert.run(row.id, toHybridSearchText(row.text));
  }
}

function rebuildFactsFts(db: Database): void {
  db.exec("DELETE FROM facts_fts");
  const rows = db
    .query("SELECT id, content FROM facts ORDER BY id ASC")
    .all() as Array<{ id: number; content: string }>;
  const insert = db.query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)");
  for (const row of rows) {
    insert.run(row.id, toHybridSearchText(row.content));
  }
}

function applyMigrations(db: Database): void {
  if (!hasColumn(db, "topics", "working_state")) {
    db.exec("ALTER TABLE topics ADD COLUMN working_state TEXT NULL");
  }
  if (!hasColumn(db, "topics", "history_window_start_message_id")) {
    db.exec("ALTER TABLE topics ADD COLUMN history_window_start_message_id INTEGER NULL");
  }
  if (!hasColumn(db, "topics", "todos_json")) {
    db.exec("ALTER TABLE topics ADD COLUMN todos_json TEXT NULL");
  }
  if (!hasColumn(db, "messages", "compacted")) {
    db.exec("ALTER TABLE messages ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "messages", "meta_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN meta_json TEXT NULL");
  }
  if (!hasColumn(db, "messages", "origin")) {
    db.exec("ALTER TABLE messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'");
    db.exec(
      `UPDATE messages
       SET origin = 'system'
       WHERE role = 'user' AND (
         content LIKE '[System] Background task%' OR
         content LIKE '[System] Background tasks%' OR
         content LIKE '[System] Batch complete:%'
       )`,
    );
  }
  if (!hasColumn(db, "tasks", "revision_count")) {
    db.exec("ALTER TABLE tasks ADD COLUMN revision_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "tasks", "model_spec")) {
    db.exec("ALTER TABLE tasks ADD COLUMN model_spec TEXT NULL");
  }
  if (!hasColumn(db, "tasks", "model_name")) {
    db.exec("ALTER TABLE tasks ADD COLUMN model_name TEXT NULL");
  }
  // Batch machinery (REVIEW_2026-12-07 F1/F3): tasks spawned in the same main
  // turn share batch_id; facts_json holds program-generated facts (files
  // touched + end hashes, claim refusals, OBSERVATIONS) built at completion.
  if (!hasColumn(db, "tasks", "batch_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN batch_id TEXT NULL");
  }
  if (!hasColumn(db, "tasks", "continue_count")) {
    db.exec("ALTER TABLE tasks ADD COLUMN continue_count INTEGER NOT NULL DEFAULT 0");
  }
  // Explicit attempt identity (REVIEW IA-004): every execution round (initial,
  // revise, continue) bumps attempt_id; the report write stamps
  // report_attempt_id, so restart recovery checks identity instead of
  // inferring from timestamps.
  if (!hasColumn(db, "tasks", "attempt_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN attempt_id INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn(db, "tasks", "report_attempt_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN report_attempt_id INTEGER NULL");
  }
  if (!hasColumn(db, "tool_events", "duration_ms")) {
    db.exec("ALTER TABLE tool_events ADD COLUMN duration_ms INTEGER NULL");
  }
  if (!hasColumn(db, "tasks", "facts_json")) {
    db.exec("ALTER TABLE tasks ADD COLUMN facts_json TEXT NULL");
  }
  if (!hasColumn(db, "tasks", "transcript_json")) {
    db.exec("ALTER TABLE tasks ADD COLUMN transcript_json TEXT NULL");
  }
  if (!hasColumn(db, "facts", "applies_to")) {
    db.exec("ALTER TABLE facts ADD COLUMN applies_to TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn(db, "facts", "success_count")) {
    db.exec("ALTER TABLE facts ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "facts", "fail_count")) {
    db.exec("ALTER TABLE facts ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0");
  }
  // 2C/TR2: task-report chunks carry provenance so retrieval can show
  // [子任务 #N 报告 · unreviewed/revised/accepted] and exclude rejected reports.
  if (!hasColumn(db, "chunks", "source")) {
    db.exec("ALTER TABLE chunks ADD COLUMN source TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn(db, "chunks", "verification")) {
    db.exec("ALTER TABLE chunks ADD COLUMN verification TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn(db, "chunks", "task_id")) {
    db.exec("ALTER TABLE chunks ADD COLUMN task_id INTEGER NULL");
  }
  if (!hasTable(db, "failure_observations")) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS failure_observations (
        fact_id INTEGER PRIMARY KEY,
        scope_key TEXT NOT NULL,
        signature TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        target_key TEXT NOT NULL,
        occurrences INTEGER NOT NULL DEFAULT 1,
        distinct_turns_json TEXT NOT NULL DEFAULT '[]',
        last_seen TEXT NOT NULL,
        last_error TEXT NOT NULL,
        FOREIGN KEY(fact_id) REFERENCES facts(id)
      )`,
    );
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_failure_observations_scope_signature ON failure_observations(scope_key, signature)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_failure_observations_tool_target ON failure_observations(tool_name, target_key)",
    );
  } else {
    if (!hasColumn(db, "failure_observations", "scope_key")) {
      db.exec("ALTER TABLE failure_observations ADD COLUMN scope_key TEXT NULL");
      db.exec(
        `UPDATE failure_observations
         SET scope_key = COALESCE((
           SELECT f.scope_key FROM facts f WHERE f.id = failure_observations.fact_id
         ), '')`,
      );
      db.exec("UPDATE failure_observations SET scope_key = '' WHERE scope_key IS NULL");
      db.exec("DROP INDEX IF EXISTS idx_failure_observations_scope_signature");
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_failure_observations_scope_signature ON failure_observations(scope_key, signature)",
      );
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_failure_observations_tool_target ON failure_observations(tool_name, target_key)",
    );
  }
  // F2: project-existing check commands the runtime executes after the task
  // finishes; results become objective facts for verification.
  if (!hasColumn(db, "tasks", "verify_commands")) {
    db.exec("ALTER TABLE tasks ADD COLUMN verify_commands TEXT NULL");
  }
  // Supervisor scoping: the chain (user-message cycle) and the in-progress
  // todo a task was dispatched under. NULL for legacy rows = "not current".
  if (!hasColumn(db, "tasks", "chain_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN chain_id TEXT NULL");
  }
  if (!hasColumn(db, "tasks", "todo_ref")) {
    db.exec("ALTER TABLE tasks ADD COLUMN todo_ref TEXT NULL");
  }
  // Mandatory error review: state is NULL (nothing to review / legacy row),
  // 'required' or 'done'; the JSON keeps the dispatcher's decisions per attempt.
  if (!hasColumn(db, "tasks", "error_review_state")) {
    db.exec("ALTER TABLE tasks ADD COLUMN error_review_state TEXT NULL");
  }
  if (!hasColumn(db, "tasks", "error_review_json")) {
    db.exec("ALTER TABLE tasks ADD COLUMN error_review_json TEXT NULL");
  }
  if (!hasColumn(db, "kb_domains", "build_state")) {
    db.exec("ALTER TABLE kb_domains ADD COLUMN build_state TEXT NOT NULL DEFAULT 'none'");
  }
  if (!hasColumn(db, "kb_domains", "build_task_id")) {
    db.exec("ALTER TABLE kb_domains ADD COLUMN build_task_id INTEGER NULL");
  }
  if (!hasTable(db, "user_pending_items")) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS user_pending_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        chosen_default TEXT NULL,
        impact TEXT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        resolved_at TEXT NULL,
        origin_message_id INTEGER NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id),
        FOREIGN KEY(topic_id) REFERENCES topics(id),
        FOREIGN KEY(origin_message_id) REFERENCES messages(id)
      )`,
    );
  } else {
    if (!hasColumn(db, "user_pending_items", "chosen_default")) {
      db.exec("ALTER TABLE user_pending_items ADD COLUMN chosen_default TEXT NULL");
    }
    if (!hasColumn(db, "user_pending_items", "impact")) {
      db.exec("ALTER TABLE user_pending_items ADD COLUMN impact TEXT NULL");
    }
    if (!hasColumn(db, "user_pending_items", "status")) {
      db.exec("ALTER TABLE user_pending_items ADD COLUMN status TEXT NOT NULL DEFAULT 'open'");
    }
    if (!hasColumn(db, "user_pending_items", "resolved_at")) {
      db.exec("ALTER TABLE user_pending_items ADD COLUMN resolved_at TEXT NULL");
    }
    if (!hasColumn(db, "user_pending_items", "origin_message_id")) {
      db.exec("ALTER TABLE user_pending_items ADD COLUMN origin_message_id INTEGER NULL");
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_user_pending_items_topic_status ON user_pending_items(topic_id, status, id DESC)",
  );
  if (!hasTable(db, "supervisor_chains")) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS supervisor_chains (
        topic_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        goal_text TEXT NOT NULL,
        amendments_json TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        stopped_until_user INTEGER NOT NULL DEFAULT 0,
        continuation_turns INTEGER NOT NULL DEFAULT 0,
        supervisor_state TEXT NOT NULL DEFAULT 'ok',
        supervisor_error TEXT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id),
        FOREIGN KEY(topic_id) REFERENCES topics(id)
      )`,
    );
  } else {
    if (!hasColumn(db, "supervisor_chains", "amendments_json")) {
      db.exec("ALTER TABLE supervisor_chains ADD COLUMN amendments_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!hasColumn(db, "supervisor_chains", "stopped_until_user")) {
      db.exec("ALTER TABLE supervisor_chains ADD COLUMN stopped_until_user INTEGER NOT NULL DEFAULT 0");
    }
    if (!hasColumn(db, "supervisor_chains", "continuation_turns")) {
      db.exec("ALTER TABLE supervisor_chains ADD COLUMN continuation_turns INTEGER NOT NULL DEFAULT 0");
    }
    if (!hasColumn(db, "supervisor_chains", "supervisor_state")) {
      db.exec("ALTER TABLE supervisor_chains ADD COLUMN supervisor_state TEXT NOT NULL DEFAULT 'ok'");
    }
    if (!hasColumn(db, "supervisor_chains", "supervisor_error")) {
      db.exec("ALTER TABLE supervisor_chains ADD COLUMN supervisor_error TEXT NULL");
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_supervisor_chains_session_updated ON supervisor_chains(session_id, updated_at DESC)",
  );
  if (!hasTable(db, "supervisor_decisions")) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS supervisor_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        observations_json TEXT NOT NULL,
        signals_json TEXT NOT NULL,
        model TEXT NOT NULL,
        latency_ms INTEGER NULL,
        input_tokens INTEGER NULL,
        output_tokens INTEGER NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id),
        FOREIGN KEY(topic_id) REFERENCES topics(id)
      )`,
    );
  } else {
    if (!hasColumn(db, "supervisor_decisions", "signals_json")) {
      db.exec("ALTER TABLE supervisor_decisions ADD COLUMN signals_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!hasColumn(db, "supervisor_decisions", "model")) {
      db.exec("ALTER TABLE supervisor_decisions ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    }
    if (!hasColumn(db, "supervisor_decisions", "latency_ms")) {
      db.exec("ALTER TABLE supervisor_decisions ADD COLUMN latency_ms INTEGER NULL");
    }
    if (!hasColumn(db, "supervisor_decisions", "input_tokens")) {
      db.exec("ALTER TABLE supervisor_decisions ADD COLUMN input_tokens INTEGER NULL");
    }
    if (!hasColumn(db, "supervisor_decisions", "output_tokens")) {
      db.exec("ALTER TABLE supervisor_decisions ADD COLUMN output_tokens INTEGER NULL");
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_supervisor_decisions_topic_created ON supervisor_decisions(topic_id, id DESC)",
  );
  const chunksFtsSql = getTableSql(db, "chunks_fts");
  if (chunksFtsSql && needsFtsRebuild(chunksFtsSql)) {
    db.exec("DROP TABLE chunks_fts");
    db.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(tokenized_text, tokenize='unicode61')");
    rebuildChunksFts(db);
  }
  const factsFtsSql = getTableSql(db, "facts_fts");
  if (factsFtsSql && needsFtsRebuild(factsFtsSql)) {
    db.exec("DROP TABLE facts_fts");
    db.exec("CREATE VIRTUAL TABLE facts_fts USING fts5(tokenized_text, tokenize='unicode61')");
    rebuildFactsFts(db);
  }
  // MI5: recompute workspace scope keys as normalized project roots. Rows
  // already normalized are skipped, so this converges after one run. Only
  // project-scope facts and chunks are touched; user-scope facts keep
  // scope_key = '' and topic-scope facts keep their topic id.
  const chunkScopeRows = db.query("SELECT id, cwd FROM chunks").all() as Array<{
    id: number;
    cwd: string;
  }>;
  if (chunkScopeRows.length > 0) {
    const update = db.query("UPDATE chunks SET cwd = ?1 WHERE id = ?2");
    for (const row of chunkScopeRows) {
      const normalized = normalizeProjectScopeKey(row.cwd);
      if (normalized !== row.cwd) {
        update.run(normalized, row.id);
      }
    }
  }
  const factScopeRows = db
    .query("SELECT id, scope_key FROM facts WHERE scope = 'project'")
    .all() as Array<{ id: number; scope_key: string }>;
  if (factScopeRows.length > 0) {
    const update = db.query("UPDATE facts SET scope_key = ?1 WHERE id = ?2");
    for (const row of factScopeRows) {
      const normalized = normalizeProjectScopeKey(row.scope_key);
      if (normalized !== row.scope_key) {
        update.run(normalized, row.id);
      }
    }
  }
}

export class AgentStore {
  readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  getOrCreateSession(cwd: string, options?: { touchExisting?: boolean }): SessionRow {
    const existing = this.db
      .query("SELECT * FROM sessions WHERE cwd = ?1 LIMIT 1")
      .get(cwd) as SessionRow | null;
    if (existing) {
      if (options?.touchExisting !== false) {
        this.db
          .query("UPDATE sessions SET last_active_at = ?1 WHERE id = ?2")
          .run(nowIso(), existing.id);
      }
      return {
        ...existing,
        ...(options?.touchExisting !== false ? { last_active_at: nowIso() } : {}),
      };
    }
    const id = shortId();
    const title = "default";
    const ts = nowIso();
    this.db
      .query(
        "INSERT INTO sessions(id, title, cwd, created_at, last_active_at) VALUES(?1, ?2, ?3, ?4, ?5)",
      )
      .run(id, title, cwd, ts, ts);
    return {
      id,
      title,
      cwd,
      created_at: ts,
      last_active_at: ts,
    };
  }

  createSession(cwd: string, title?: string): SessionRow {
    const existing = this.db
      .query("SELECT * FROM sessions WHERE cwd = ?1 LIMIT 1")
      .get(cwd) as SessionRow | null;
    if (existing) {
      this.db
        .query("UPDATE sessions SET last_active_at = ?1 WHERE id = ?2")
        .run(nowIso(), existing.id);
      return {
        ...existing,
        last_active_at: nowIso(),
      };
    }
    const id = shortId();
    const ts = nowIso();
    const safeTitle = title?.trim() || "default";
    this.db
      .query(
        "INSERT INTO sessions(id, title, cwd, created_at, last_active_at) VALUES(?1, ?2, ?3, ?4, ?5)",
      )
      .run(id, safeTitle, cwd, ts, ts);
    return {
      id,
      title: safeTitle,
      cwd,
      created_at: ts,
      last_active_at: ts,
    };
  }

  getSession(sessionId: string): SessionRow | null {
    return (this.db
      .query("SELECT * FROM sessions WHERE id = ?1 LIMIT 1")
      .get(sessionId) as SessionRow | null);
  }

  listSessions(): SessionRow[] {
    return this.db
      .query("SELECT * FROM sessions ORDER BY last_active_at DESC, created_at DESC")
      .all() as SessionRow[];
  }

  findSessionByIdPrefix(prefix: string): SessionRow | null {
    const cleaned = prefix.trim();
    if (!cleaned) {
      return null;
    }
    return (this.db
      .query("SELECT * FROM sessions WHERE id LIKE ?1 ORDER BY last_active_at DESC LIMIT 1")
      .get(`${cleaned}%`) as SessionRow | null);
  }

  renameSession(sessionId: string, title: string): void {
    this.db
      .query("UPDATE sessions SET title = ?1, last_active_at = ?2 WHERE id = ?3")
      .run(title, nowIso(), sessionId);
  }

  touchSession(sessionId: string): void {
    this.db
      .query("UPDATE sessions SET last_active_at = ?1 WHERE id = ?2")
      .run(nowIso(), sessionId);
  }

  listTopics(sessionId: string): TopicListRow[] {
    return this.db
      .query(
        `
SELECT t.id, t.title, t.last_active_at, t.status, COALESCE(COUNT(m.id), 0) AS message_count
FROM topics t
LEFT JOIN messages m ON m.topic_id = t.id
WHERE t.session_id = ?1
GROUP BY t.id
ORDER BY t.last_active_at DESC
`,
      )
      .all(sessionId) as TopicListRow[];
  }

  getTopic(topicId: string): TopicRow | null {
    return (this.db
      .query("SELECT * FROM topics WHERE id = ?1 LIMIT 1")
      .get(topicId) as TopicRow | null);
  }

  getMostRecentTopic(sessionId: string): TopicRow | null {
    return (this.db
      .query(
        "SELECT * FROM topics WHERE session_id = ?1 AND status = 'active' ORDER BY last_active_at DESC LIMIT 1",
      )
      .get(sessionId) as TopicRow | null);
  }

  createTopic(sessionId: string, title: string): TopicRow {
    const id = shortId();
    const ts = nowIso();
    const card = JSON.stringify(defaultCard(title));
    this.db
      .query(
        "INSERT INTO topics(id, session_id, title, card_json, vector, vector_model, created_at, last_active_at, status) VALUES(?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, 'active')",
      )
      .run(id, sessionId, title, card, ts, ts);
    return {
      id,
      session_id: sessionId,
      title,
      card_json: card,
      todos_json: null,
      vector: null,
      vector_model: null,
      created_at: ts,
      last_active_at: ts,
      status: "active",
      working_state: null,
      history_window_start_message_id: null,
    };
  }

  renameTopic(topicId: string, title: string): void {
    this.db
      .query("UPDATE topics SET title = ?1, last_active_at = ?2 WHERE id = ?3")
      .run(title, nowIso(), topicId);
  }

  /** Delete a topic and its conversation data. Memory chunks/facts are kept
      deliberately (they belong to the workspace memory, not the topic view);
      route_decisions stay as routing analytics. Refuses when tasks reference
      the topic (their records would be orphaned). */
  deleteTopic(topicId: string): { ok: boolean; error?: string } {
    const taskRef = this.db
      .query(
        "SELECT COUNT(*) as n FROM tasks WHERE topic_id = ?1 OR parent_topic_id = ?1",
      )
      .get(topicId) as { n: number };
    if (taskRef.n > 0) {
      return { ok: false, error: "topic is referenced by background tasks" };
    }
    this.db.transaction(() => {
      this.deleteSupervisorStateForTopic(topicId);
      this.db.query("DELETE FROM tool_events WHERE topic_id = ?1").run(topicId);
      this.db.query("DELETE FROM messages WHERE topic_id = ?1").run(topicId);
      this.db.query("DELETE FROM inbox WHERE target_topic_id = ?1").run(topicId);
      this.db.query("DELETE FROM file_snapshots WHERE topic_id = ?1").run(topicId);
      this.db.query("DELETE FROM topics WHERE id = ?1").run(topicId);
    })();
    return { ok: true };
  }

  deleteSupervisorStateForTopic(topicId: string): void {
    this.db.query("DELETE FROM supervisor_decisions WHERE topic_id = ?1").run(topicId);
    this.db.query("DELETE FROM supervisor_chains WHERE topic_id = ?1").run(topicId);
  }

  renameTopicByUser(topicId: string, title: string): void {
    const topic = this.getTopic(topicId);
    if (!topic) {
      return;
    }
    let summary = "";
    try {
      const parsed = JSON.parse(topic.card_json) as Partial<TopicCard>;
      if (typeof parsed.summary === "string") {
        summary = parsed.summary;
      }
    } catch {
      summary = "";
    }
    const card: TopicCard = {
      title,
      summary,
      titleLocked: true,
    };
    this.db
      .query("UPDATE topics SET title = ?1, card_json = ?2, last_active_at = ?3 WHERE id = ?4")
      .run(title, JSON.stringify(card), nowIso(), topicId);
  }

  updateTopicCard(topicId: string, card: TopicCard): void {
    this.db
      .query("UPDATE topics SET card_json = ?1, last_active_at = ?2 WHERE id = ?3")
      .run(JSON.stringify(card), nowIso(), topicId);
  }

  updateTopicTodos(topicId: string, todosJson: string | null): void {
    this.db
      .query("UPDATE topics SET todos_json = ?1 WHERE id = ?2")
      .run(todosJson, topicId);
  }

  updateTopicVector(
    topicId: string,
    vector: Uint8Array | null,
    vectorModel: string | null,
  ): void {
    this.db
      .query("UPDATE topics SET vector = ?1, vector_model = ?2 WHERE id = ?3")
      .run(vector, vectorModel, topicId);
  }

  touchTopic(topicId: string): void {
    this.db
      .query("UPDATE topics SET last_active_at = ?1 WHERE id = ?2")
      .run(nowIso(), topicId);
  }

  findTopic(sessionId: string, needle: string): TopicRow | null {
    const cleaned = needle.trim();
    if (!cleaned) {
      return null;
    }
    const byPrefix = this.db
      .query(
        "SELECT * FROM topics WHERE session_id = ?1 AND id LIKE ?2 ORDER BY last_active_at DESC LIMIT 1",
      )
      .get(sessionId, `${cleaned}%`) as TopicRow | null;
    if (byPrefix) {
      return byPrefix;
    }
    return (this.db
      .query(
        "SELECT * FROM topics WHERE session_id = ?1 AND title LIKE ?2 ORDER BY last_active_at DESC LIMIT 1",
      )
      .get(sessionId, `%${cleaned}%`) as TopicRow | null);
  }

  addMessage(input: {
    sessionId: string;
    topicId: string;
    role: MessageRole;
    origin?: MessageOrigin;
    content: string;
    reasoning?: string | null;
    tokenEstimate: number;
    meta?: Record<string, unknown> | null;
  }): number {
    const ts = nowIso();
    const redactedContent = redactSecrets(input.content);
    const redactedReasoning =
      typeof input.reasoning === "string" ? redactSecrets(input.reasoning) : null;
    // meta.images holds base64 image payloads: redaction regexes could corrupt
    // them (and base64 can't contain secrets), so redact the rest and reattach.
    let metaJson: string | null = null;
    if (input.meta != null) {
      const { images, ...rest } = input.meta as { images?: unknown } & Record<string, unknown>;
      const redactedRest = redactSecrets(JSON.stringify(rest));
      metaJson =
        images !== undefined
          ? JSON.stringify({ ...(JSON.parse(redactedRest) as Record<string, unknown>), images })
          : redactedRest;
    }
    this.db
      .query(
        "INSERT INTO messages(session_id, topic_id, role, origin, content, reasoning, created_at, token_estimate, meta_json) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      )
      .run(
        input.sessionId,
        input.topicId,
        input.role,
        input.origin ?? "user",
        redactedContent,
        redactedReasoning,
        ts,
        input.tokenEstimate,
        metaJson,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    this.touchTopic(input.topicId);
    this.touchSession(input.sessionId);
    return row.id;
  }

  getTopicMessages(topicId: string, limit: number): MessageRow[] {
    return this.db
      .query(
        "SELECT * FROM messages WHERE topic_id = ?1 ORDER BY id DESC LIMIT ?2",
      )
      .all(topicId, limit) as MessageRow[];
  }

  countTopicMessages(topicId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS count FROM messages WHERE topic_id = ?1")
      .get(topicId) as { count: number | null };
    return row.count ?? 0;
  }

  getMessage(messageId: number): MessageRow | null {
    return (this.db
      .query("SELECT * FROM messages WHERE id = ?1 LIMIT 1")
      .get(messageId) as MessageRow | null);
  }

  getNextMessageInTopic(topicId: string, afterMessageId: number): MessageRow | null {
    return (this.db
      .query(
        "SELECT * FROM messages WHERE topic_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT 1",
      )
      .get(topicId, afterMessageId) as MessageRow | null);
  }

  getRecentTopicMessagesWithinBudget(
    topicId: string,
    tokenBudget: number,
    excludeIds?: number[],
  ): MessageRow[] {
    const topic = this.db
      .query("SELECT history_window_start_message_id FROM topics WHERE id = ?1 LIMIT 1")
      .get(topicId) as { history_window_start_message_id: number | null } | null;
    let rows: MessageRow[];
    const anchorMessageId = topic?.history_window_start_message_id ?? null;
    if (typeof anchorMessageId === "number") {
      const anchorExists = this.db
        .query(
          "SELECT id FROM messages WHERE topic_id = ?1 AND id = ?2 AND compacted = 0 LIMIT 1",
        )
        .get(topicId, anchorMessageId) as { id: number } | null;
      if (anchorExists) {
        rows = this.db
          .query(
            "SELECT * FROM messages WHERE topic_id = ?1 AND compacted = 0 AND id >= ?2 ORDER BY id ASC",
          )
          .all(topicId, anchorMessageId) as MessageRow[];
      } else {
        rows = (this.db
          .query(
            "SELECT * FROM messages WHERE topic_id = ?1 AND compacted = 0 ORDER BY id DESC LIMIT ?2",
          )
          .all(topicId, HISTORY_WINDOW_FALLBACK_SCAN_LIMIT) as MessageRow[]).reverse();
      }
    } else {
      rows = (this.db
        .query(
          "SELECT * FROM messages WHERE topic_id = ?1 AND compacted = 0 ORDER BY id DESC LIMIT ?2",
        )
        .all(topicId, HISTORY_WINDOW_FALLBACK_SCAN_LIMIT) as MessageRow[]).reverse();
    }
    const selected = selectSteppedHistoryWindow({
      rows,
      tokenBudget,
      anchorMessageId: topic?.history_window_start_message_id ?? null,
      excludeIds,
      trimRatio: HISTORY_WINDOW_TRIM_RATIO,
    });
    if (
      topic &&
      (topic.history_window_start_message_id ?? null) !==
        (selected.anchorMessageId ?? null)
    ) {
      this.db
        .query("UPDATE topics SET history_window_start_message_id = ?1 WHERE id = ?2")
        .run(selected.anchorMessageId, topicId);
    }
    return selected.rows;
  }

  getLastAssistantMessage(topicId: string): MessageRow | null {
    return (this.db
      .query(
        "SELECT * FROM messages WHERE topic_id = ?1 AND role = 'assistant' ORDER BY id DESC LIMIT 1",
      )
      .get(topicId) as MessageRow | null);
  }

  /** Researched capability note for a "provider/model" spec (model_notes table). */
  getModelNote(spec: string): { spec: string; note: string; source: string } | null {
    return (this.db
      .query("SELECT spec, note, source FROM model_notes WHERE spec = ?1 LIMIT 1")
      .get(spec) as { spec: string; note: string; source: string } | null);
  }

  upsertModelNote(spec: string, note: string, source: string): void {
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO model_notes(spec, note, source, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(spec) DO UPDATE SET note = ?2, source = ?3, updated_at = ?4`,
      )
      .run(spec, note, source, ts);
  }

  getLastNUserMessages(topicId: string, count: number): MessageRow[] {
    return this.db
      .query(
        "SELECT * FROM messages WHERE topic_id = ?1 AND role = 'user' AND origin = 'user' ORDER BY id DESC LIMIT ?2",
      )
      .all(topicId, count) as MessageRow[];
  }

  getGlobalTailFromOtherTopics(
    sessionId: string,
    currentTopicId: string,
    exchangeCount: number,
  ): MessageRow[] {
    const limit = exchangeCount * 2;
    const rows = this.db
      .query(
        `
SELECT m.*
FROM messages m
WHERE m.session_id = ?1 AND m.topic_id != ?2
ORDER BY m.id DESC
LIMIT ?3
`,
      )
      .all(sessionId, currentTopicId, limit) as MessageRow[];
    return rows.reverse();
  }

  getRecentOtherTopicCards(
    sessionId: string,
    currentTopicId: string,
    limit: number,
  ): TopicRow[] {
    return this.db
      .query(
        `
SELECT *
FROM topics
WHERE session_id = ?1 AND id != ?2 AND status = 'active'
ORDER BY last_active_at DESC
LIMIT ?3
`,
      )
      .all(sessionId, currentTopicId, limit) as TopicRow[];
  }

  insertRouteDecision(input: RouteDecisionInsert): number {
    const ts = nowIso();
    this.db
      .query(
        "INSERT INTO route_decisions(session_id, message_id, created_at, method, chosen_topic_id, action, candidates_json, corrected_to_topic_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
      )
      .run(
        input.sessionId,
        input.messageId,
        ts,
        input.method,
        input.chosenTopicId,
        input.action,
        JSON.stringify(input.candidates),
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  attachMessageToRouteDecision(decisionId: number, messageId: number): void {
    this.db
      .query("UPDATE route_decisions SET message_id = ?1 WHERE id = ?2")
      .run(messageId, decisionId);
  }

  getLastRouteDecision(sessionId: string): RouteDecisionRecord | null {
    return (this.db
      .query(
        "SELECT * FROM route_decisions WHERE session_id = ?1 ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId) as RouteDecisionRecord | null);
  }

  markRouteCorrection(decisionId: number, correctedToTopicId: string): void {
    this.db
      .query(
        "UPDATE route_decisions SET corrected_to_topic_id = ?1 WHERE id = ?2",
      )
      .run(correctedToTopicId, decisionId);
  }

  moveMessagesToTopic(messageIds: number[], topicId: string): void {
    if (messageIds.length === 0) {
      return;
    }
    const uniqueIds = [...new Set(messageIds)];
    for (const id of uniqueIds) {
      this.db
        .query("UPDATE messages SET topic_id = ?1 WHERE id = ?2")
        .run(topicId, id);
    }
    this.touchTopic(topicId);
  }

  insertToolEvent(input: ToolEventInsert): number {
    const ts = nowIso();
    const redactedArgs = redactSecrets(input.argumentsText);
    const redactedResult = redactSecrets(input.result);
    this.db
      .query(
        "INSERT INTO tool_events(session_id, topic_id, user_message_id, step, tool_name, arguments, result, is_error, created_at, duration_ms) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
      )
      .run(
        input.sessionId,
        input.topicId,
        input.userMessageId,
        input.step,
        input.toolName,
        redactedArgs,
        redactedResult,
        input.isError ? 1 : 0,
        ts,
        input.durationMs ?? null,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  addInboxMessage(input: {
    targetTopicId: string;
    sender: string;
    priority: "info" | "steer";
    content: string;
  }): number {
    const ts = nowIso();
    this.db
      .query(
        "INSERT INTO inbox(target_topic_id, sender, priority, content, created_at, consumed_at) VALUES(?1, ?2, ?3, ?4, ?5, NULL)",
      )
      .run(
        input.targetTopicId,
        redactSecrets(input.sender),
        input.priority,
        redactSecrets(input.content),
        ts,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  consumeInboxMessages(topicId: string): InboxRow[] {
    const rows = this.db
      .query(
        "SELECT * FROM inbox WHERE target_topic_id = ?1 AND consumed_at IS NULL ORDER BY id ASC",
      )
      .all(topicId) as InboxRow[];
    if (rows.length === 0) {
      return [];
    }
    const ts = nowIso();
    this.db
      .query("UPDATE inbox SET consumed_at = ?1 WHERE target_topic_id = ?2 AND consumed_at IS NULL")
      .run(ts, topicId);
    return rows;
  }

  addUserPendingItem(input: {
    sessionId: string;
    topicId: string;
    kind: UserPendingItemKind;
    summary: string;
    chosenDefault?: string | null;
    impact?: string | null;
    originMessageId?: number | null;
  }): number {
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO user_pending_items(
          session_id, topic_id, kind, summary, chosen_default, impact, status, created_at, resolved_at, origin_message_id
        ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7, NULL, ?8)`,
      )
      .run(
        input.sessionId,
        input.topicId,
        input.kind,
        redactSecrets(input.summary.trim()),
        input.chosenDefault ? redactSecrets(input.chosenDefault.trim()) : null,
        input.impact ? redactSecrets(input.impact.trim()) : null,
        ts,
        input.originMessageId ?? null,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  listOpenUserPendingItems(topicId: string, limit = 50): UserPendingItemRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .query(
        "SELECT * FROM user_pending_items WHERE topic_id = ?1 AND status = 'open' ORDER BY id ASC LIMIT ?2",
      )
      .all(topicId, safeLimit) as UserPendingItemRow[];
  }

  countOpenUserPendingItems(topicId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) as n FROM user_pending_items WHERE topic_id = ?1 AND status = 'open'")
      .get(topicId) as { n: number | null };
    return row.n ?? 0;
  }

  resolveUserPendingItem(id: number): { ok: boolean; topicId?: string; sessionId?: string } {
    const row = this.db
      .query("SELECT id, topic_id, session_id, status FROM user_pending_items WHERE id = ?1 LIMIT 1")
      .get(id) as { id: number; topic_id: string; session_id: string; status: string } | null;
    if (!row) {
      return { ok: false };
    }
    if (row.status !== "resolved") {
      this.db
        .query("UPDATE user_pending_items SET status = 'resolved', resolved_at = ?1 WHERE id = ?2")
        .run(nowIso(), id);
    }
    return { ok: true, topicId: row.topic_id, sessionId: row.session_id };
  }

  getSupervisorChain(topicId: string): SupervisorChainRow | null {
    return (this.db
      .query("SELECT * FROM supervisor_chains WHERE topic_id = ?1 LIMIT 1")
      .get(topicId) as SupervisorChainRow | null);
  }

  listSupervisorChains(): SupervisorChainRow[] {
    return this.db
      .query("SELECT * FROM supervisor_chains")
      .all() as SupervisorChainRow[];
  }

  upsertSupervisorChain(input: {
    topicId: string;
    sessionId: string;
    chainId: string;
    goalText: string;
    amendments: string[];
    startedAt?: string;
    stoppedUntilUser?: boolean;
    continuationTurns?: number;
    supervisorState?: string;
    supervisorError?: string | null;
  }): void {
    const ts = nowIso();
    const started = input.startedAt ?? ts;
    this.db
      .query(
        `INSERT INTO supervisor_chains(
          topic_id, session_id, chain_id, goal_text, amendments_json, started_at, updated_at, stopped_until_user, continuation_turns, supervisor_state, supervisor_error
        ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ON CONFLICT(topic_id) DO UPDATE SET
          session_id = excluded.session_id,
          chain_id = excluded.chain_id,
          goal_text = excluded.goal_text,
          amendments_json = excluded.amendments_json,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at,
          stopped_until_user = excluded.stopped_until_user,
          continuation_turns = excluded.continuation_turns,
          supervisor_state = excluded.supervisor_state,
          supervisor_error = excluded.supervisor_error`,
      )
      .run(
        input.topicId,
        input.sessionId,
        input.chainId,
        redactSecrets(input.goalText.trim()),
        JSON.stringify(input.amendments ?? []),
        started,
        ts,
        input.stoppedUntilUser ? 1 : 0,
        Math.max(0, Math.floor(input.continuationTurns ?? 0)),
        input.supervisorState ?? "ok",
        input.supervisorError ? redactSecrets(input.supervisorError) : null,
      );
  }

  patchSupervisorChain(topicId: string, patch: {
    amendments?: string[];
    stoppedUntilUser?: boolean;
    continuationTurns?: number;
    supervisorState?: string;
    supervisorError?: string | null;
  }): void {
    const row = this.getSupervisorChain(topicId);
    if (!row) {
      return;
    }
    const amendments = patch.amendments ?? JSON.parse(row.amendments_json || "[]");
    const stopped = patch.stoppedUntilUser !== undefined ? (patch.stoppedUntilUser ? 1 : 0) : row.stopped_until_user;
    const turns = patch.continuationTurns !== undefined ? Math.max(0, Math.floor(patch.continuationTurns)) : row.continuation_turns;
    const state = patch.supervisorState ?? row.supervisor_state;
    const err = patch.supervisorError !== undefined ? patch.supervisorError : row.supervisor_error;
    this.db
      .query(
        `UPDATE supervisor_chains
         SET amendments_json = ?1,
             stopped_until_user = ?2,
             continuation_turns = ?3,
             supervisor_state = ?4,
             supervisor_error = ?5,
             updated_at = ?6
         WHERE topic_id = ?7`,
      )
      .run(
        JSON.stringify(amendments),
        stopped,
        turns,
        state,
        err ? redactSecrets(err) : null,
        nowIso(),
        topicId,
      );
  }

  addSupervisorDecision(input: {
    sessionId: string;
    topicId: string;
    chainId: string;
    mode: SupervisorDecisionMode;
    status: SupervisorObservationStatus;
    observations: string[];
    signals: string[];
    model: string;
    latencyMs?: number | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
  }): number {
    const ts = nowIso();
    this.db
      .query(
        `INSERT INTO supervisor_decisions(
          session_id, topic_id, chain_id, mode, status, observations_json, signals_json, model, latency_ms, input_tokens, output_tokens, created_at
        ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      )
      .run(
        input.sessionId,
        input.topicId,
        input.chainId,
        input.mode,
        input.status,
        JSON.stringify(input.observations.map((v) => redactSecrets(v)).slice(0, 40)),
        JSON.stringify(input.signals.map((v) => redactSecrets(v)).slice(0, 80)),
        input.model,
        input.latencyMs ?? null,
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        ts,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  listSupervisorDecisions(topicId: string, limit = 50): SupervisorDecisionRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .query("SELECT * FROM supervisor_decisions WHERE topic_id = ?1 ORDER BY id DESC LIMIT ?2")
      .all(topicId, safeLimit) as SupervisorDecisionRow[];
  }

  getToolEventsForTurn(topicId: string, userMessageId: number): Array<{
    tool_name: string;
    arguments: string;
    result: string;
    is_error: number;
  }> {
    return this.db
      .query(
        "SELECT tool_name, arguments, result, is_error FROM tool_events WHERE topic_id = ?1 AND user_message_id = ?2 ORDER BY id ASC",
      )
      .all(topicId, userMessageId) as Array<{
      tool_name: string;
      arguments: string;
      result: string;
      is_error: number;
    }>;
  }

  saveFileSnapshot(input: {
    sessionId: string;
    topicId: string;
    userMessageId: number | null;
    path: string;
    content: Uint8Array | null;
  }): number {
    const ts = nowIso();
    this.db
      .query(
        "INSERT INTO file_snapshots(session_id, topic_id, user_message_id, path, content, created_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
      )
      .run(
        input.sessionId,
        input.topicId,
        input.userMessageId,
        input.path,
        input.content,
        ts,
      );
    const row = this.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    return row.id;
  }

  getLastUserMessageId(topicId: string): number | null {
    const row = this.db
      .query(
        "SELECT id FROM messages WHERE topic_id = ?1 AND role = 'user' AND origin = 'user' ORDER BY id DESC LIMIT 1",
      )
      .get(topicId) as { id: number } | null;
    return row?.id ?? null;
  }

  getSnapshotsForTurn(topicId: string, userMessageId: number): FileSnapshotRow[] {
    return this.db
      .query(
        "SELECT * FROM file_snapshots WHERE topic_id = ?1 AND user_message_id = ?2 ORDER BY id DESC",
      )
      .all(topicId, userMessageId) as FileSnapshotRow[];
  }

  getRecentChunkIdsForTopic(topicId: string, exchangeCount: number): number[] {
    const rows = this.db
      .query(
        "SELECT id FROM chunks WHERE topic_id = ?1 ORDER BY id DESC LIMIT ?2",
      )
      .all(topicId, Math.max(0, exchangeCount)) as Array<{ id: number }>;
    return rows.map((row) => row.id);
  }

  getAllTopicMessages(topicId: string): MessageRow[] {
    return this.db
      .query("SELECT * FROM messages WHERE topic_id = ?1 ORDER BY id ASC")
      .all(topicId) as MessageRow[];
  }

  getUncompactedMessages(topicId: string): MessageRow[] {
    return this.db
      .query("SELECT * FROM messages WHERE topic_id = ?1 AND compacted = 0 ORDER BY id ASC")
      .all(topicId) as MessageRow[];
  }

  markMessagesCompacted(messageIds: number[]): void {
    for (const id of messageIds) {
      this.db.query("UPDATE messages SET compacted = 1 WHERE id = ?1").run(id);
    }
  }

  updateTopicWorkingState(topicId: string, workingState: string): void {
    this.db
      .query("UPDATE topics SET working_state = ?1 WHERE id = ?2")
      .run(workingState, topicId);
  }

  getRoutingStats(sessionId: string): {
    total: number;
    corrected: number;
    totalNonRule: number;
    correctedNonRule: number;
  } {
    const all = this.db
      .query(
        `
SELECT
  COUNT(*) as total,
  SUM(CASE WHEN corrected_to_topic_id IS NOT NULL THEN 1 ELSE 0 END) as corrected
FROM route_decisions
WHERE session_id = ?1
`,
      )
      .get(sessionId) as { total: number; corrected: number };
    const nonRule = this.db
      .query(
        `
SELECT
  COUNT(*) as total,
  SUM(CASE WHEN corrected_to_topic_id IS NOT NULL THEN 1 ELSE 0 END) as corrected
FROM route_decisions
WHERE session_id = ?1 AND method != 'rule'
`,
      )
      .get(sessionId) as { total: number; corrected: number };
    return {
      total: all.total ?? 0,
      corrected: all.corrected ?? 0,
      totalNonRule: nonRule.total ?? 0,
      correctedNonRule: nonRule.corrected ?? 0,
    };
  }

  getRoutingTopics(sessionId: string): TopicRow[] {
    return this.db
      .query(
        "SELECT * FROM topics WHERE session_id = ?1 AND status = 'active' ORDER BY last_active_at DESC",
      )
      .all(sessionId) as TopicRow[];
  }
}

export async function openStore(dataDir: string): Promise<AgentStore> {
  await mkdir(dataDir, { recursive: true });
  const dbPath = join(dataDir, "agent.db");
  const db = new Database(dbPath, { create: true });
  db.exec(SCHEMA_SQL);
  applyMigrations(db);
  // Keep the WAL small and the DB hot-copyable: checkpoint on startup and
  // periodically (TRUNCATE folds WAL content back into the main db file).
  const checkpoint = (): void => {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // a busy checkpoint must never break the app
    }
  };
  checkpoint();
  const timer = setInterval(checkpoint, 30 * 60 * 1000);
  (timer as unknown as { unref?: () => void }).unref?.();
  return new AgentStore(db);
}
