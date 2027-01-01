import {
  DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
  DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
  resolveLoopPruneConfig,
  type SearchConfig,
  type TasksConfig,
} from "../config";
import {
  FINAL_STEP_SYSTEM_PREFIX,
  pruneToolResults,
  runAgentLoop,
} from "../agent/loop";
import { recordFailureObservation, resolveFailureObservationOnSuccess } from "../memory/failureObservation";
import { estimateTokens } from "../util/tokens";
import { canonicalPathForCompare } from "../util/paths";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { killProcessTree } from "../util/processTree";
import type { AgentStore } from "../store/db";
import type { ChatMessage, ModelPort } from "../model/port";
import type { MemoryService } from "../memory/service";
import type { KbService } from "../kb/service";
import type { McpManager } from "../mcp/manager";
import { ToolPreconditionError, ToolRegistry } from "../tools";
import { buildMainContext } from "../context/builder";
import { parseTopicTodos, topicTitleFromMessage } from "../topics/topics";
import { compactTurnSegments, pushTextSegment, type PersistedTurnSegment } from "../app/turnSegments";

/** Compact the process record but keep the final report (text after the last
 *  tool call) untruncated — it is the result the user must be able to read. */
export function buildTaskSegments(segments: PersistedTurnSegment[]): PersistedTurnSegment[] {
  let lastTool = -1;
  segments.forEach((s, i) => {
    if (s.type === "tool") lastTool = i;
  });
  const process = compactTurnSegments(segments.slice(0, lastTool + 1), { maxSegments: 600, maxChars: 60000 });
  const tail = segments.slice(lastTool + 1).filter((s) => s.type !== "text" || s.text.trim());
  return [...process, ...tail];
}

const TASK_TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOOP_PRUNE_FALLBACK = {
  triggerTokens: DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
  targetTokens: DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
} as const;
const TASK_TRANSCRIPT_IMAGE_NOTE =
  "[image output omitted in stored transcript - re-run the tool if you need it again]";
const TASK_MISSING_TOOL_RESULT_NOTE =
  "error: no result was recorded for this call (the run stopped first); it may or may not have executed";
const TASK_RESUME_FALLBACK_NOTE =
  "[Note: the full transcript of your previous run is unavailable; the context below is partial. Re-check the relevant files and your earlier report before changing anything.]";

function toStoredTaskTranscript(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      continue;
    }
    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(FINAL_STEP_SYSTEM_PREFIX)
    ) {
      continue;
    }
    if (message.role === "user" && Array.isArray(message.images) && message.images.length > 0) {
      out.push({
        role: "user",
        content: `${message.content}\n${TASK_TRANSCRIPT_IMAGE_NOTE}`,
      });
      continue;
    }
    out.push(message);
  }
  return out;
}

function parseStoredTaskTranscript(raw: string | null): ChatMessage[] | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    const out: ChatMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") {
        return null;
      }
      const msg = item as Record<string, unknown>;
      if (msg.role === "system" || msg.role === "user") {
        if (typeof msg.content !== "string") {
          return null;
        }
        out.push({ role: msg.role, content: msg.content });
      } else if (msg.role === "assistant") {
        if (typeof msg.content !== "string") {
          return null;
        }
        const assistant: Extract<ChatMessage, { role: "assistant" }> = {
          role: "assistant",
          content: msg.content,
        };
        if (typeof msg.reasoning_content === "string") {
          assistant.reasoning_content = msg.reasoning_content;
        }
        if (Array.isArray(msg.tool_calls)) {
          assistant.tool_calls = msg.tool_calls as Extract<ChatMessage, { role: "assistant" }>["tool_calls"];
        }
        if (Array.isArray(msg.anthropic_content)) {
          assistant.anthropic_content = msg.anthropic_content as Extract<ChatMessage, { role: "assistant" }>["anthropic_content"];
        }
        out.push(assistant);
      } else if (msg.role === "tool") {
        if (typeof msg.content !== "string" || typeof msg.tool_call_id !== "string") {
          return null;
        }
        out.push({
          role: "tool",
          content: msg.content,
          tool_call_id: msg.tool_call_id,
        });
      } else {
        return null;
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** Stored transcripts can break the "every tool call is immediately followed by
    its result" rule (run failed mid-batch, or images were interleaved by older
    versions). Providers reject those, so restore the pairing before resuming. */
function repairToolResultPairing(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const message = messages[i]!;
    i += 1;
    out.push(message);
    if (message.role !== "assistant" || !message.tool_calls?.length) {
      continue;
    }
    const results = new Map<string, ChatMessage>();
    const others: ChatMessage[] = [];
    while (i < messages.length && messages[i]!.role !== "assistant") {
      const next = messages[i]!;
      i += 1;
      if (next.role === "tool") {
        results.set(next.tool_call_id, next);
      } else {
        others.push(next);
      }
    }
    for (const call of message.tool_calls) {
      out.push(
        results.get(call.id) ?? {
          role: "tool",
          tool_call_id: call.id,
          content: TASK_MISSING_TOOL_RESULT_NOTE,
        },
      );
    }
    out.push(...others);
  }
  return out;
}

export function buildTaskResumeMessages(
  contextMessages: ChatMessage[],
  transcriptMessages: ChatMessage[],
  revisionUserMessage: string,
): ChatMessage[] {
  const systemHead = contextMessages.filter((message) => message.role === "system");
  const transcript = repairToolResultPairing(
    transcriptMessages.filter((message) => message.role !== "system"),
  );
  return [
    ...systemHead,
    ...transcript,
    {
      role: "user",
      content: revisionUserMessage,
    },
  ];
}

interface TaskRow {
  id: number;
  session_id: string;
  parent_topic_id: string;
  topic_id: string;
  prompt: string;
  status: "queued" | "running" | "pending_review" | "accepted" | "done" | "failed" | "cancelled" | "interrupted";
  result: string | null;
  transcript_json: string | null;
  revision_count: number;
  continue_count: number;
  batch_id: string | null;
  facts_json: string | null;
  verify_commands: string | null;
  chain_id?: string | null;
  todo_ref?: string | null;
  model_spec: string | null;
  model_name: string | null;
  /** Explicit execution-round identity (REVIEW IA-004): bumped on every
      revise/continue re-queue; the report write stamps report_attempt_id. */
  attempt_id: number;
  report_attempt_id: number | null;
  created_at: string;
  updated_at: string;
}

/** Program-generated task facts (REVIEW_2026-12-07 F3): what the task touched,
    claim refusals it hit, and its OBSERVATIONS — recorded without model
    transcription and never truncated away. */
interface TaskFacts {
  files: Array<{ path: string; actions: Array<"read" | "write">; via?: string[]; hash: string | null }>;
  claimRefusals: Array<{ path: string; ownerTaskId: number }>;
  observations: string | null;
  /** F2: runtime-executed verification commands (exit code + output tail +
      structured outcome: timeout vs cancel vs ordinary failure). */
  verificationCommands?: Array<{ cmd: string; exitCode: number; outputTail: string; timedOut?: boolean; cancelled?: boolean; shell?: string }>;
  builtAt: string;
}

export interface TaskPatrolCallSnapshot {
  id: string;
  taskId: number;
  sessionId: string;
  parentTopicId: string;
  kind: "tool" | "model";
  toolName?: string;
  argsSummary?: string;
  elapsedSeconds: number;
  startedAtMs: number;
  secondsSinceOutput: number | null;
  lastOutputAtMs: number | null;
  hasOutputStream: boolean;
  outputTailLines: string[];
  cpuBusy: boolean | null;
  cpuDeltaMs: number | null;
  ownTimeoutSeconds: number | null;
  nextPatrolAt: number | null;
}

const MAX_REVISIONS = 3;
const MAX_CONTINUES = 2;

/** Best-effort extraction of write-target paths from a shell command string
    (redirections, common write cmdlets, copy/move destinations). Arguments
    arrive secret-redacted, so this works on the raw string, not JSON. */
function extractShellWritePaths(argsText: string, taskCwd: string): string[] {
  const out = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) {
      return;
    }
    const cleaned = raw.replace(/^["']|["']$/g, "").trim();
    if (!cleaned || /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
      return;
    }
    if (/[<>|;&]/.test(cleaned)) {
      return;
    }
    out.add(resolve(taskCwd, cleaned));
  };
  // redirection targets: > file, >> file
  for (const m of argsText.matchAll(/>>?\s*["']?([^\s"';|&>]+\.[A-Za-z0-9]{1,10})["']?/g)) {
    add(m[1]);
  }
  // Set-Content/Out-File/Add-Content [-Path|-FilePath] <target>
  for (const m of argsText.matchAll(/(?:Set-Content|Out-File|Add-Content)\s+(?:-(?:File)?Path\s+)?["']?([^\s"';|&]+\.[A-Za-z0-9]{1,10})["']?/gi)) {
    add(m[1]);
  }
  // copy/cp/Copy-Item/mv/Move-Item <src> <dst> — destination only
  for (const m of argsText.matchAll(/(?:copy|cp|Copy-Item|mv|Move-Item)\s+(?:-\w+\s+\S+\s+)*["']?([^\s"';|&]+\.[A-Za-z0-9]{1,10})["']?\s+["']?([^\s"';|&]+\.[A-Za-z0-9]{1,10})["']?/gi)) {
    add(m[2]);
  }
  return [...out];
}

/** Path-like argument keys in MCP tool calls (mirrors the registry's gate). */
const MCP_PATH_ARG_KEYS = ["path", "file", "filePath", "file_path", "filepath", "target", "targetPath", "target_path", "destination", "dest", "uri"];

function extractMcpWritePaths(argsText: string, taskCwd: string): string[] {
  const out = new Set<string>();
  for (const key of MCP_PATH_ARG_KEYS) {
    // REVIEW IA-R4-03: match ALL occurrences (nested arrays repeat the same
    // key), not just the first — TaskFacts must cover every file the gate
    // and snapshot logic saw.
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, "gi");
    for (const m of argsText.matchAll(re)) {
      const value = m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
      if (!value || (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !value.toLowerCase().startsWith("file://"))) {
        continue;
      }
      out.add(resolve(taskCwd, value.replace(/^file:\/\//i, "")));
    }
  }
  return [...out];
}

function nowIso(): string {
  return new Date().toISOString();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

function indentLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => prefix + line)
    .join("\n");
}

// Default (non-allowWrite) task toolset: filesystem/web reads plus the KB
// tool chain so knowledge-build tasks can actually execute their contract
// (outline/expand/ingest only write into the KB, never the filesystem).
const READ_ONLY_TOOL_SET = [
  "read_file",
  "list_dir",
  "glob",
  "grep",
  "web_search",
  "web_fetch",
  "memory_search",
  "kb_search",
  "kb_read",
  "kb_outline",
  "kb_expand",
  "kb_ingest",
  "model_note_save",
  "browser_snapshot",
  "browser_console",
  "browser_tabs",
  "browser_screenshot",
];

// Distilled from plan-feature-v3's Execution Boundary Contract + Executor
// Mindset: the sub-agent implements the contract, nothing more.
const EXECUTOR_CONTRACT = `You are a background executor, not a designer or architect.
Rules:
- Produce the minimum work that satisfies the SYSTEM CONTRACT and ACCEPTANCE CRITERIA; overengineering is failure.
- Feature-local changes only. No refactoring, renaming, reorganizing, new abstractions, frameworks, or "future-proofing" beyond the contract.
- Preserve all existing behavior and invariants outside the contract.
- You cannot ask the user questions. Make reasonable assumptions and state them explicitly in your result.
- End your result with: (1) what was done, (2) how each ACCEPTANCE CRITERION is satisfied, (3) any deviations from the contract, (4) OBSERVATIONS: related problems you noticed but did not fix (bugs, inconsistencies, risks) — report them for the dispatcher to decide; never fix them yourself.
- Anything created as scaffolding — test or verification artifacts, temporary or intermediate/transitional files (temp files, probes, scratch data) — must be fully cleaned up when done, pass or fail; never leave residue in the workspace, and never delete deliverables.
- You may run CONCURRENTLY with other tasks in the same workspace. Direct writes to a file already claimed by another running task are refused by the runtime; stay strictly within the files your contract names, and if you need a file outside that scope, report the overlap in your result instead of forcing it.

Task contract:
`;

export class TaskService {
  private readonly store: AgentStore;
  private model: ModelPort;
  private readonly config: TasksConfig;
  private readonly memoryService: MemoryService;
  private readonly resolveKbService: (sessionId: string) => KbService;
  private readonly agentMaxStepsSource: number | (() => number);
  private get agentMaxSteps(): number {
    const v = this.agentMaxStepsSource;
    return typeof v === "function" ? v() : v;
  }
  private readonly streakWarn: number;
  private readonly streakBlock: number;
  private readonly showReasoning: boolean;
  private readonly maxOutputChars: number;
  private readonly searchConfig: SearchConfig;
  private readonly readOnlyPaths: string[];
  private readonly onTaskDoneNotice: (sessionId: string, line: string) => void;
  private readonly onTaskLog?: (event: string, data: Record<string, unknown>) => void | Promise<void>;
  private readonly mcpManager?: McpManager;
  private readonly programTaskSpec?: () => string | null;
  private readonly refineTaskTitle?: (topicId: string, taskPrompt: string, result: string) => void;
  private readonly resolveTaskModel: (spec: string | null) => {
    model: ModelPort;
    name: string;
    fallbackFrom: string | null;
  };
  private readonly resolveModelContextWindow?: (spec: string) => number | null;
  private readonly loopPruneFallback: {
    triggerTokens: number;
    targetTokens: number;
    hardLimitTokens?: number;
  };
  /** Optional host hook (Web): notified on task state transitions. */
  onTaskEvent?: (event: {
    sessionId: string;
    taskId: number;
    state: "running" | "done" | "failed" | "canceled" | "accepted" | "revised";
    inboxTopicId?: string;
    summary?: string;
  }) => void;
  /** Optional host hook (Web): live progress during task execution (not persisted). */
  onTaskLive?: (event: {
    sessionId: string;
    taskId: number;
    topicId: string;
    kind: "tool.start" | "tool.end" | "content.delta";
    callId?: string;
    startedAt?: number;
    tool?: string;
    argsSummary?: string;
    ok?: boolean;
    outputPreview?: string;
    durationMs?: number;
    text?: string;
  }) => void;
  /** Optional host hook: pending user ledger changed for a topic. */
  onUserPendingChanged?: (event: {
    sessionId: string;
    topicId: string;
    openCount: number;
  }) => void;
  private readonly running = new Map<number, AbortController>();
  /** Activity heartbeat: epoch ms of the last output/tool activity per task.
      Used for telemetry/inspection; patrol decisions own termination. */
  private readonly lastLive = new Map<number, number>();
  private readonly patrolCalls = new Map<string, TaskPatrolCallSnapshot>();
  private readonly patrolModelAborters = new Map<string, () => void>();
  private schedulerHandle: ReturnType<typeof setInterval> | null = null;
  /** This process's birth time — restart recovery must only touch tasks that
      were running BEFORE it, never work started by the current process. */
  private readonly processStartedAt = nowIso();
  private readonly processing = new Set<number>();
  /** Program-enforced file claims for concurrent write tasks: normalized
      absolute path -> task id of the running task that first wrote it. */
  private readonly fileClaims = new Map<string, number>();

  /** Tasks recovered into pending_review by THIS boot's restart recovery —
      the server sweeps them after wiring onTaskEvent so auto-verification
      still fires (REVIEW F-04). */
  private recoveredPendingReview: Array<{ id: number; sessionId: string }> = [];

  consumeRecoveredPendingReview(): Array<{ id: number; sessionId: string }> {
    const list = this.recoveredPendingReview;
    this.recoveredPendingReview = [];
    return list;
  }

  /** IA-002: tasks cancelled while an MCP operation was in flight — their
      file claims are held for the MCP call timeout instead of released
      immediately, so a late server-side write can't race a new claimant. */
  private readonly mcpAbortUnconfirmedTasks = new Set<number>();

  private claimKey(path: string): string {
    // REVIEW F-09: realpath-based identity — symlink/junction aliases of the
    // same file must map to the same claim key.
    return canonicalPathForCompare(path);
  }

  /** Write gate handed to each task registry: the first running task to write
      a path claims it; other running tasks get a hard refusal until it ends. */
  private makeWriteGate(taskId: number): (absolutePath: string) => void {
    return (absolutePath) => {
      const key = this.claimKey(absolutePath);
      const owner = this.fileClaims.get(key);
      if (owner !== undefined && owner !== taskId) {
        throw new ToolPreconditionError(
          "file_claimed_by_other_task",
          `file is claimed by concurrently running task #${owner} — do not modify it; ` +
            `continue with another part of your scope, or report the overlap in your result`,
        );
      }
      this.fileClaims.set(key, taskId);
    };
  }

  private releaseFileClaims(taskId: number): void {
    for (const [key, owner] of this.fileClaims) {
      if (owner === taskId) {
        this.fileClaims.delete(key);
      }
    }
  }

  private logTaskEvent(event: string, data: Record<string, unknown>): void {
    if (!this.onTaskLog) {
      return;
    }
    void Promise.resolve(this.onTaskLog(event, data)).catch(() => undefined);
  }

  constructor(input: {
    store: AgentStore;
    model: ModelPort;
    config: TasksConfig;
    memoryService: MemoryService;
    resolveKbService: (sessionId: string) => KbService;
    agentMaxSteps: number | (() => number);
    streakWarn?: number;
    streakBlock?: number;
    showReasoning: boolean;
    maxOutputChars: number;
    searchConfig: SearchConfig;
    readOnlyPaths?: string[];
    onTaskDoneNotice: (sessionId: string, line: string) => void;
    onTaskLog?: (event: string, data: Record<string, unknown>) => void | Promise<void>;
    /** MCP tools join write-capable task registries (with enforcement gates). */
    mcpManager?: McpManager;
    /** Static cheap-tier spec for PROGRAM-created tasks (KB builds, model
        research) where neither a model nor a human is in the loop to judge. */
    programTaskSpec?: () => string | null;
    /** Re-title a task's topic from the completed result (fire-and-forget). */
    refineTaskTitle?: (topicId: string, taskPrompt: string, result: string) => void;
    /** Resolve the model for a task run: honors the task's requested spec
        against config.tasks.models, falls back to the main model. */
    resolveTaskModel: (spec: string | null) => {
      model: ModelPort;
      name: string;
      fallbackFrom: string | null;
    };
    resolveModelContextWindow?: (spec: string) => number | null;
    loopPruneFallback?: {
      triggerTokens: number;
      targetTokens: number;
      hardLimitTokens?: number;
    };
  }) {
    this.store = input.store;
    this.model = input.model;
    this.config = input.config;
    this.memoryService = input.memoryService;
    this.resolveKbService = input.resolveKbService;
    this.agentMaxStepsSource = input.agentMaxSteps;
    this.streakWarn = input.streakWarn ?? 3;
    this.streakBlock = input.streakBlock ?? 5;
    this.showReasoning = input.showReasoning;
    this.maxOutputChars = input.maxOutputChars;
    this.searchConfig = input.searchConfig;
    this.readOnlyPaths = input.readOnlyPaths ?? [];
    this.onTaskDoneNotice = input.onTaskDoneNotice;
    this.onTaskLog = input.onTaskLog;
    this.mcpManager = input.mcpManager;
    this.programTaskSpec = input.programTaskSpec;
    this.refineTaskTitle = input.refineTaskTitle;
    this.resolveTaskModel = input.resolveTaskModel;
    this.resolveModelContextWindow = input.resolveModelContextWindow;
    this.loopPruneFallback = input.loopPruneFallback ?? DEFAULT_LOOP_PRUNE_FALLBACK;
  }

  setModel(model: ModelPort): void {
    this.model = model;
  }

  start(): void {
    // Restart recovery. A row left 'running' by a dead process is a zombie —
    // but distinguish CONTENT COMPLETE from real interruption:
    // - its topic already holds a final assistant report → pending_review
    //   (auto-verification finishes the last mile; work is intact);
    // - otherwise → 'interrupted' (environmental, NOT a task failure) so the
    //   dispatcher can re-dispatch the remainder.
    // Only rows predating THIS process are examined — never live work.
    const zombies = this.store.db
      .query("SELECT id, topic_id, session_id, attempt_id, report_attempt_id FROM tasks WHERE status = 'running' AND updated_at < ?1")
      .all(this.processStartedAt) as Array<{ id: number; topic_id: string; session_id: string; attempt_id: number; report_attempt_id: number | null }>;
    for (const z of zombies) {
      // REVIEW IA-004: explicit attempt identity — only a report stamped with
      // the CURRENT attempt counts. A crashed revision keeps the old attempt's
      // stamp and is correctly interrupted, no timestamp inference.
      const hasReport = z.report_attempt_id !== null && z.report_attempt_id === z.attempt_id;
      if (hasReport) {
        this.store.db
          .query("UPDATE tasks SET status = 'pending_review', updated_at = ?1 WHERE id = ?2")
          .run(nowIso(), z.id);
        this.recoveredPendingReview.push({ id: z.id, sessionId: z.session_id });
      } else {
        this.store.db
          .query("UPDATE tasks SET status = 'interrupted', result = 'interrupted by server restart', updated_at = ?1 WHERE id = ?2")
          .run(nowIso(), z.id);
      }
    }
    if (this.schedulerHandle) {
      return;
    }
    ToolRegistry.setShellOutputListener((event) => {
      if (typeof event.taskId !== "number") {
        return;
      }
      this.lastLive.set(event.taskId, event.atMs);
    });
    this.schedulerHandle = setInterval(() => {
      void this.runScheduler();
    }, 1000);
  }

  stop(): void {
    if (!this.schedulerHandle) {
      return;
    }
    clearInterval(this.schedulerHandle);
    this.schedulerHandle = null;
    ToolRegistry.setShellOutputListener(null);
  }

  listPatrolCalls(sessionId: string, parentTopicId: string): TaskPatrolCallSnapshot[] {
    const nowMs = Date.now();
    return [...this.patrolCalls.values()]
      .filter((call) => call.sessionId === sessionId && call.parentTopicId === parentTopicId)
      .map((call) => {
        const elapsedSeconds = Math.max(0, Math.floor((nowMs - call.startedAtMs) / 1000));
        const secondsSinceOutput =
          typeof call.lastOutputAtMs === "number"
            ? Math.max(0, Math.floor((nowMs - call.lastOutputAtMs) / 1000))
            : call.secondsSinceOutput ?? elapsedSeconds;
        return {
          ...call,
          elapsedSeconds,
          secondsSinceOutput,
        };
      });
  }

  terminatePatrolCall(callId: string): boolean {
    const modelAbort = this.patrolModelAborters.get(callId);
    if (modelAbort) {
      modelAbort();
      return true;
    }
    const toolMatch = /^task:(\d+):tool:(.+)$/.exec(callId);
    if (!toolMatch) {
      return false;
    }
    const rawCallId = toolMatch[2];
    if (!rawCallId) {
      return false;
    }
    return ToolRegistry.killLiveShellByCallId(rawCallId);
  }

  getRunningTaskCount(): number {
    return this.running.size;
  }

  createTask(sessionId: string, parentTopicId: string, prompt: string, modelSpec?: string | null, batchId?: string | null, verifyCommands?: string[] | null): number {
    const topic = this.store.createTopic(sessionId, topicTitleFromMessage(prompt));
    const ts = nowIso();
    // Supervisor scoping: stamp the parent's current chain and in-progress todo.
    const chainId = this.store.getSupervisorChain(parentTopicId)?.chain_id ?? null;
    const parentTopic = this.store.getTopic(parentTopicId);
    const todoRef = parentTopic
      ? parseTopicTodos(parentTopic).find((todo) => todo.status === "in_progress")?.content.slice(0, 200) ?? null
      : null;
    this.store.db
      .query(
        `INSERT INTO tasks(session_id, parent_topic_id, topic_id, prompt, status, result, model_spec, batch_id, verify_commands, chain_id, todo_ref, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, 'queued', NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      )
      .run(sessionId, parentTopicId, topic.id, prompt, modelSpec ?? null, batchId ?? null, verifyCommands ? JSON.stringify(verifyCommands) : null, chainId, todoRef, ts, ts);
    const row = this.store.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    void this.runScheduler();
    return row.id;
  }

  /**
   * Self-contained task: the task's own topic is also its parent, so inbox
   * notifications and the auto-verify turn stay inside the task topic instead
   * of appearing in a user conversation (used by KB build tasks).
   */
  createStandaloneTask(sessionId: string, prompt: string): number {
    const topic = this.store.createTopic(sessionId, topicTitleFromMessage(prompt));
    const ts = nowIso();
    const modelSpec = this.programTaskSpec?.() ?? null;
    this.store.db
      .query(
        `INSERT INTO tasks(session_id, parent_topic_id, topic_id, prompt, status, result, model_spec, created_at, updated_at)
         VALUES(?1, ?2, ?2, ?3, 'queued', NULL, ?4, ?5, ?6)`,
      )
      .run(sessionId, topic.id, prompt, modelSpec, ts, ts);
    const row = this.store.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    void this.runScheduler();
    return row.id;
  }

  listTasks(sessionId: string): TaskRow[] {
    return this.store.db
      .query("SELECT * FROM tasks WHERE session_id = ?1 ORDER BY id DESC")
      .all(sessionId) as TaskRow[];
  }

  getTask(id: number, sessionId: string): TaskRow | null {
    return (this.store.db
      .query("SELECT * FROM tasks WHERE id = ?1 AND session_id = ?2 LIMIT 1")
      .get(id, sessionId) as TaskRow | null);
  }

  cancelTask(id: number, sessionId: string): string {
    const running = this.running.get(id);
    if (running) {
      running.abort();
      this.running.delete(id);
    }
    this.setReportVerification(id, "revised");
    this.store.db
      .query("UPDATE tasks SET status = 'cancelled', updated_at = ?1 WHERE id = ?2 AND session_id = ?3")
      .run(nowIso(), id, sessionId);
    this.onTaskEvent?.({ sessionId, taskId: id, state: "canceled" });
    return `task #${id} cancelled`;
  }

  /** Build program facts for a finished task run: files touched (from
      tool_events of this run) with end-of-run content hashes, claim refusals
      (files blocked by other concurrent tasks), and the OBSERVATIONS section
      extracted from the report so it survives result truncation. */
  private buildTaskFacts(
    taskCwd: string,
    topicId: string,
    userMessageId: number,
    resultText: string,
  ): TaskFacts {
    // REVIEW F-08: file side effects are collected from EVERY tool channel —
    // built-in file tools, shell (best-effort write-pattern extraction), and
    // MCP tools (path-like argument extraction) — not just edit_file/write_file.
    const events = this.store.db
      .query(
        "SELECT tool_name, arguments, result, is_error FROM tool_events WHERE topic_id = ?1 AND user_message_id = ?2 AND (tool_name IN ('read_file','edit_file','write_file','list_dir','glob','grep','shell') OR tool_name LIKE 'mcp__%')",
      )
      .all(topicId, userMessageId) as Array<{ tool_name: string; arguments: string; result: string; is_error: number }>;
    const fileMap = new Map<string, { actions: Set<"read" | "write">; via: Set<string> }>();
    const claimRefusals: Array<{ path: string; ownerTaskId: number }> = [];
    const addFile = (abs: string, action: "read" | "write", via: string) => {
      const entry = fileMap.get(abs) ?? { actions: new Set<"read" | "write">(), via: new Set<string>() };
      entry.actions.add(action);
      entry.via.add(via);
      fileMap.set(abs, entry);
    };
    for (const ev of events) {
      // Arguments are stored secret-redacted, which can mangle JSON structure
      // ({"a":"b"} -> {a:b}) — extract the path with a regex instead of
      // JSON.parse so facts survive redaction.
      const m = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(ev.arguments);
      const path = m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : null;
      if (path) {
        const abs = resolve(taskCwd, path);
        if (ev.tool_name === "read_file") {
          addFile(abs, "read", "fs");
        }
        if (ev.tool_name === "edit_file" || ev.tool_name === "write_file") {
          // A refused write still counts as "touched" so continue can detect
          // that the file changed meanwhile.
          addFile(abs, "write", "fs");
        }
      }
      if (ev.tool_name === "shell") {
        for (const abs of extractShellWritePaths(ev.arguments, taskCwd)) {
          addFile(abs, "write", "shell");
        }
      }
      if (ev.tool_name.startsWith("mcp__")) {
        for (const abs of extractMcpWritePaths(ev.arguments, taskCwd)) {
          addFile(abs, "write", "mcp");
        }
      }
      if (ev.is_error && ev.result.includes("claimed by concurrently running task")) {
        const owner = /task #(\d+)/.exec(ev.result)?.[1];
        const refusedPath = path ? resolve(taskCwd, path) : null;
        if (owner && refusedPath) {
          claimRefusals.push({ path: refusedPath, ownerTaskId: Number(owner) });
        }
      }
    }
    const files = [...fileMap.entries()].map(([abs, entry]) => {
      let hash: string | null = null;
      try {
        hash = createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 16);
      } catch {
        hash = null; // deleted or unreadable
      }
      return { path: abs, actions: [...entry.actions], via: [...entry.via], hash };
    });
    const obsMatch = /OBSERVATIONS[:\s]/i.exec(resultText);
    let observations: string | null = null;
    if (obsMatch) {
      let tail = resultText.slice(obsMatch.index + obsMatch[0].length).trim();
      // Stop at a following numbered section like "(5) CONFLICTS".
      const next = /\n\(\d+\)\s+[A-Z]/.exec(tail);
      if (next) {
        tail = tail.slice(0, next.index);
      }
      observations = tail.trim() || null;
    }
    return { files, claimRefusals, observations, builtAt: nowIso() };
  }

  /** Decides what (if anything) the auto-verification turn should receive when
      a task reaches a terminal state. Same-dispatch batches (same batch_id)
      verify ONCE after ALL members finish; the merged text carries program
      facts per member. Returns null while batchmates are still running. */
  batchVerificationText(input: { taskId: number; sessionId: string }): string | null {
    const task = this.getTask(input.taskId, input.sessionId);
    if (!task || task.status === "accepted" || task.status === "done") {
      return null;
    }
    const renderFacts = (t: TaskRow): string[] => {
      const lines: string[] = [];
      if (t.facts_json) {
        try {
          const facts = JSON.parse(t.facts_json) as TaskFacts;
          if (facts.files.length > 0) {
            lines.push(
              "  FILES TOUCHED: " +
                facts.files
                  .map((f) => `${f.path.replace(/^.*[\\/]/, "")} (${f.actions.join("+")})`)
                  .join(", "),
            );
          }
          if (facts.claimRefusals.length > 0) {
            for (const r of facts.claimRefusals) {
              lines.push(`  BLOCKED BY CLAIM: ${r.path} — owned by task #${r.ownerTaskId} (write refused)`);
            }
          }
          if (facts.verificationCommands && facts.verificationCommands.length > 0) {
            for (const vc of facts.verificationCommands) {
              lines.push(
                `  CHECK: ${vc.cmd} → exit ${vc.exitCode}` +
                  (vc.timedOut ? " (timed out)" : "") +
                  (vc.cancelled ? " (cancelled)" : "") +
                  (vc.exitCode === 0 ? "" : ` — ${truncate(vc.outputTail.replace(/\s+/g, " ").trim(), 200)}`),
              );
            }
          }
          if (facts.observations) {
            lines.push(`  OBSERVATIONS (verbatim): ${truncate(facts.observations.replace(/\s+/g, " ").trim(), 800)}`);
          }
        } catch {
          // malformed facts never break verification
        }
      }
      return lines;
    };
    const renderTask = (t: TaskRow): string => {
      const body = (t.result ?? "").slice(0, 4000);
      const truncatedNote = (t.result ?? "").length > 4000 ? " (truncated at 4000 chars)" : "";
      return [
        `TASK #${t.id} · ${t.status} · model ${t.model_name ?? "?"} · revisions ${t.revision_count ?? 0}/${MAX_REVISIONS}`,
        ...renderFacts(t),
        `  RESULT${truncatedNote}:`,
        indentLines(body, "    "),
      ].join("\n");
    };

    if (!task.batch_id) {
      // Standalone / single dispatch: verify immediately (previous behavior,
      // enriched with program facts).
      const text =
        `[System] Background task #${task.id} finished and is pending your verification. ` +
        `Review the result below against the ACCEPTANCE CRITERIA in the original task prompt, ` +
        `then call task_verify(id=${task.id}, verdict="accept") or task_verify(id=${task.id}, verdict="revise", feedback="..."). ` +
        `Use verdict="continue" ONLY when the workspace changed since the task ran (another task or an external edit) and it should finish its remaining scope with a fresh prompt you write.\n\n` +
        `--- TASK REPORT ---\n${renderTask(task)}\n--- END ---`;
      return text;
    }

    const batchmates = this.store.db
      .query("SELECT * FROM tasks WHERE batch_id = ?1 ORDER BY id")
      .all(task.batch_id) as TaskRow[];
    const unfinished = batchmates.filter((m) => m.status === "queued" || m.status === "running");
    if (unfinished.length > 0) {
      return null; // wait for the whole batch
    }
    const toReview = batchmates.filter(
      (m) =>
        m.status === "pending_review" ||
        m.status === "failed" ||
        m.status === "cancelled" ||
        m.status === "interrupted",
    );
    if (toReview.length === 0) {
      return null;
    }
    const sections = toReview.map(renderTask).join("\n\n");
    const ids = toReview.map((m) => `#${m.id}`).join(", ");
    return (
      `[System] Batch complete: tasks ${ids} (dispatched together) have ALL finished. ` +
      `Below is the per-task program-recorded report (files touched, claim blocks, OBSERVATIONS) plus each result.\n\n` +
      `YOUR JOB — the dispatcher's judgment:\n` +
      `1. Collect ALL changes above and reconstruct the current workspace state.\n` +
      `2. Rewrite ONE consolidated prompt for the remaining work (mention what other tasks already changed and any conflict points).\n` +
      `3. For each task decide: task_verify(id=N, verdict="accept") to close it; verdict="revise" (feedback required) if its result is substandard; ` +
      `verdict="continue" (your new prompt as feedback) if it was blocked by another task's file claim or needs to proceed on a changed workspace; ` +
      `or spawn a fresh task if the plan has changed shape. Do not mechanically forward old reports.\n` +
      `4. AUTONOMY RULE: if the user's overarching goal is NOT yet fully delivered, do not stop at a status report — ` +
      `accept what is done and dispatch the NEXT batch of work immediately, in this same turn. Ambiguous details are resolved by ` +
      `best-judgment assumptions (recorded in the result), never by pausing to ask; only a hard blocker may stop the work.\n\n` +
      `--- BATCH REPORT ---\n${sections}\n--- END BATCH ---`
    );
  }

  private continueWithPrompt(task: TaskRow, text: string): string {
    // Program guardrail (REVIEW F1): continue means "environment changed, keep
    // going" — refuse it when nothing the task touched actually changed.
    let facts: TaskFacts | null = null;
    if (task.facts_json) {
      try {
        facts = JSON.parse(task.facts_json) as TaskFacts;
      } catch {
        facts = null;
      }
    }
    const sessionRow = this.store.getSession(task.session_id);
    const cwd = sessionRow?.cwd ?? process.cwd();
    const changed: Array<{ path: string; by: string }> = [];
    if (facts) {
      for (const file of facts.files) {
        let nowHash: string | null = null;
        try {
          nowHash = createHash("sha256").update(readFileSync(file.path)).digest("hex").slice(0, 16);
        } catch {
          nowHash = null;
        }
        const changedNow = nowHash !== file.hash;
        if (changedNow) {
          const refusal = facts.claimRefusals.find((r) => r.path === file.path);
          changed.push({
            path: file.path,
            by: refusal ? `task #${refusal.ownerTaskId}` : "external edit",
          });
        }
      }
    }
    if (changed.length === 0) {
      return (
        `refused: no environment change detected on any file task #${task.id} touched ` +
        `(nothing changed since its last run). continue is only for changed-workspace situations — ` +
        `use verdict="revise" for quality feedback or "accept" to close.`
      );
    }
    const continueN = (task.continue_count ?? 0) + 1;
    if (continueN > MAX_CONTINUES) {
      return `task #${task.id} already used ${MAX_CONTINUES} continues; accept it or handle it manually`;
    }
    const fileLines = changed.map((c) => `- ${c.path} (${c.by})`).join("\n");
    const contextUpdate =
      `[CONTEXT UPDATE] 自你上次运行以来，工作区已被其他任务修改。\n` +
      `你历史中读到的文件内容和制定的计划可能已经过时：\n${fileLines}\n` +
      `- 修改任何文件前必须重新读取，不要沿用历史中的文件内容\n` +
      `- 如果原计划已不适用，先说明原因，再按新情况调整，或报告无法继续\n\n` +
      `你之前的结果没有问题——这不是审查不通过。请基于以下提示词继续完成剩余工作：\n${text}\n\n` +
      `结束前仍按执行者守则报告：做了什么、每条验收标准的进展（上次部分满足的标注变化）、偏差、以及新的 OBSERVATIONS（与上次相同的不要重复）。`;
    // REVIEW IA-006: context-update message + re-queue commit atomically.
    const continueTx = this.store.db.transaction(() => {
      const transitioned = this.store.db
        .query("UPDATE tasks SET status = 'queued', continue_count = ?1, attempt_id = attempt_id + 1, updated_at = ?2 WHERE id = ?3 AND status = 'pending_review'")
        .run(continueN, nowIso(), task.id);
      if (transitioned.changes === 0) {
        throw new Error("status-changed");
      }
      this.store.addMessage({
        sessionId: task.session_id,
        topicId: task.topic_id,
        role: "user",
        origin: "system",
        content: contextUpdate,
        tokenEstimate: estimateTokens(contextUpdate),
      });
    });
    try {
      continueTx();
    } catch {
      return `task #${task.id} is no longer pending_review (status changed concurrently)`;
    }
    // Re-queued: notify the UI so the task list leaves pending_review (frontend reloads on any event).
    this.onTaskEvent?.({ sessionId: task.session_id, taskId: task.id, state: "revised" });
    void this.runScheduler();
    return `task #${task.id} continued (${continueN}/${MAX_CONTINUES}) with context update (${changed.length} changed file(s))`;
  }

  /** F2: execute one contract verification command in the task's cwd and
      capture exit code + output tail as an objective fact. */
  /**
   * REVIEW IA-001: verification commands run under the task's lifecycle —
   * the task AbortSignal kills the whole process tree, output/heartbeats
   * refresh activity heartbeat, and an abort rejects with AbortError so the task's
   * guarded terminal-state handling decides the outcome (late results never
   * overwrite it).
   */
  private runVerifyCommand(
    cmd: string,
    cwd: string,
    signal?: AbortSignal,
    onActivity?: () => void,
  ): Promise<{ cmd: string; exitCode: number; outputTail: string; timedOut: boolean; cancelled: boolean; shell: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        const error = new Error("Aborted");
        error.name = "AbortError";
        rejectPromise(error);
        return;
      }
      const shellName = process.platform === "win32" ? "powershell" : "bash";
      const child = (() => {
        // Match the agent's interactive shell (PowerShell on Windows, bash
        // elsewhere) so verify_commands written in the agent's daily syntax
        // actually run — `shell: true` would be cmd.exe and break them.
        const isWin = process.platform === "win32";
        return spawn(
          isWin ? "powershell" : "bash",
          isWin ? ["-NoProfile", "-Command", cmd] : ["-lc", cmd],
          {
            cwd,
            windowsHide: true,
            // Own process group so timeout/abort can kill the whole tree (POSIX).
            ...(isWin ? {} : { detached: true }),
          },
        );
      })();
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const finish = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearInterval(heartbeat);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const kill = () => {
        if (child.pid) {
          void killProcessTree(child.pid, () => child.kill());
        } else {
          child.kill();
        }
      };
      const onAbort = () => kill();
      // Bound every command; a wedged verify must not outlive its welcome.
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, 120_000);
      // Keep the activity heartbeat fresh while the command shows signs of life (and a
      // slow-but-bounded heartbeat so a silent-but-alive build isn't killed).
      const heartbeat = setInterval(() => onActivity?.(), 5000);
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += String(chunk);
        onActivity?.();
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
        onActivity?.();
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) => {
        finish(() =>
          resolvePromise({ cmd, exitCode: 1, outputTail: `spawn failed: ${error.message}`, timedOut: false, cancelled: false, shell: shellName }),
        );
      });
      child.on("close", (code) => {
        finish(() => {
          if (signal?.aborted) {
            const error = new Error("Aborted");
            error.name = "AbortError";
            rejectPromise(error);
            return;
          }
          const tail = `${stdout}${stderr ? `\n${stderr}` : ""}`.trim().slice(-1500);
          // REVIEW IA-R4-05: timeout is a distinct outcome, not a generic
          // non-zero exit — record it structurally.
          resolvePromise({ cmd, exitCode: code ?? 1, outputTail: tail, timedOut, cancelled: false, shell: shellName });
        });
      });
    });
  }

  private buildTaskTranscriptPayload(taskId: number, messages: ChatMessage[] | null): string | null {
    if (!messages || messages.length === 0) {
      return null;
    }
    const stored = toStoredTaskTranscript(messages);
    if (stored.length === 0) {
      return null;
    }
    let payload = JSON.stringify(stored);
    if (Buffer.byteLength(payload, "utf8") <= TASK_TRANSCRIPT_MAX_BYTES) {
      return payload;
    }
    const pruned = pruneToolResults(stored, {
      triggerTokens: 25000,
      targetTokens: 12000,
      keepRecentToolResults: 2,
    });
    payload = JSON.stringify(pruned.messages);
    const bytes = Buffer.byteLength(payload, "utf8");
    if (bytes <= TASK_TRANSCRIPT_MAX_BYTES) {
      return payload;
    }
    this.logTaskEvent("task_transcript_not_saved", {
      task_id: taskId,
      reason: "too_large",
      bytes,
    });
    return null;
  }

  /** 2C/TR2: flip a task's report chunks to a new verification state. */
  private setReportVerification(taskId: number, verification: "accepted" | "revised"): void {
    const from =
      verification === "accepted" ? "verification = 'unreviewed'" : "verification IN ('unreviewed', 'accepted')";
    this.store.db
      .query(`UPDATE chunks SET verification = ?1 WHERE task_id = ?2 AND ${from}`)
      .run(verification, taskId);
  }

  verifyTask(id: number, sessionId: string, verdict: "accept" | "revise" | "continue", feedback?: string): string {
    const task = this.getTask(id, sessionId);
    if (!task) {
      return `task #${id} not found`;
    }
    if (task.status !== "pending_review") {
      return `task #${id} is ${task.status}, not awaiting verification`;
    }
    if (verdict === "accept") {
      // REVIEW IA-006: status transition + report verification commit or roll
      // back together; the guard makes concurrent verdicts idempotent.
      const acceptTx = this.store.db.transaction(() => {
        const transitioned = this.store.db
          .query("UPDATE tasks SET status = 'accepted', transcript_json = NULL, updated_at = ?1 WHERE id = ?2 AND status = 'pending_review'")
          .run(nowIso(), id);
        if (transitioned.changes === 0) {
          throw new Error("status-changed");
        }
        this.setReportVerification(id, "accepted");
      });
      try {
        acceptTx();
      } catch {
        return `task #${id} is no longer pending_review (status changed concurrently)`;
      }
      this.onTaskEvent?.({ sessionId: task.session_id, taskId: id, state: "accepted" });
      return `task #${id} accepted`;
    }
    if (verdict === "continue") {
      const text = feedback?.trim();
      if (!text) {
        return "feedback (a freshly rewritten prompt for the remaining work) is required when verdict is continue";
      }
      return this.continueWithPrompt(task, text);
    }
    const text = feedback?.trim();
    if (!text) {
      return "feedback is required when verdict is revise";
    }
    const revision = (task.revision_count ?? 0) + 1;
    if (revision > MAX_REVISIONS) {
      return `task #${id} already used ${MAX_REVISIONS} revisions; accept it or handle it manually`;
    }
    const feedbackMessage = `REVIEW FEEDBACK (revision ${revision}/${MAX_REVISIONS}):\n${text}\n\nAddress this feedback and produce an updated result. You must still satisfy the original SYSTEM CONTRACT and ACCEPTANCE CRITERIA; report what changed and how each criterion is now met.`;
    // TR2: the superseded report is marked revised (excluded from injection);
    // the new run writes a fresh unreviewed report chunk.
    // REVIEW IA-006: all three writes commit or roll back together.
    const reviseTx = this.store.db.transaction(() => {
      const transitioned = this.store.db
        .query("UPDATE tasks SET status = 'queued', revision_count = ?1, attempt_id = attempt_id + 1, updated_at = ?2 WHERE id = ?3 AND status = 'pending_review'")
        .run(revision, nowIso(), id);
      if (transitioned.changes === 0) {
        throw new Error("status-changed");
      }
      this.setReportVerification(id, "revised");
      this.store.addMessage({
        sessionId: task.session_id,
        topicId: task.topic_id,
        role: "user",
        origin: "system",
        content: feedbackMessage,
        tokenEstimate: estimateTokens(feedbackMessage),
      });
    });
    try {
      reviseTx();
    } catch {
      return `task #${id} is no longer pending_review (status changed concurrently)`;
    }
    this.onTaskEvent?.({ sessionId: task.session_id, taskId: id, state: "revised" });
    void this.runScheduler();
    return `task #${id} sent back for revision ${revision}/${MAX_REVISIONS}`;
  }

  listPendingReview(sessionId: string): TaskRow[] {
    return this.store.db
      .query("SELECT * FROM tasks WHERE session_id = ?1 AND status = 'pending_review' ORDER BY id ASC")
      .all(sessionId) as TaskRow[];
  }

  buildPendingVerificationBlock(sessionId: string): string {
    const pending = this.listPendingReview(sessionId);
    if (pending.length === 0) {
      return "";
    }
    const lines = pending.map(
      (task) => `- task #${task.id}: ${truncate(task.prompt.replace(/\s+/g, " ").trim(), 80)}`,
    );
    return [
      "Pending task verifications (you MUST call task_verify for each before relying on its result or reporting completion to the user):",
      ...lines,
    ].join("\n");
  }

  consumeTopicInbox(topicId: string): string {
    const rows = this.store.consumeInboxMessages(topicId);
    if (rows.length === 0) {
      return "";
    }
    return rows.map((row) => `- [${row.priority}] ${row.sender}: ${row.content}`).join("\n");
  }

  private async runScheduler(): Promise<void> {
    // Optional hard cap (opt-in): batchTimeoutMinutes > 0 adds a wall-clock
    // limit for alive-but-too-long tasks.
    const timeoutMin = this.config.batchTimeoutMinutes ?? 0;
    if (timeoutMin > 0) {
      const cutoffIso = new Date(Date.now() - timeoutMin * 60_000).toISOString();
      const stale = this.store.db
        .query("SELECT id, session_id FROM tasks WHERE status = 'running' AND updated_at < ?1")
        .all(cutoffIso) as Array<{ id: number; session_id: string }>;
      for (const row of stale) {
        this.running.get(row.id)?.abort();
        this.running.delete(row.id);
        this.store.db
          .query("UPDATE tasks SET status = 'failed', result = 'batch timeout', updated_at = ?1 WHERE id = ?2 AND status = 'running'")
          .run(nowIso(), row.id);
        this.onTaskEvent?.({ sessionId: row.session_id, taskId: row.id, state: "failed" });
      }
    }
    const runningCount = this.running.size;
    if (runningCount >= this.config.maxConcurrent) {
      return;
    }
    const next = this.store.db
      .query(
        "SELECT * FROM tasks WHERE status = 'queued' ORDER BY id ASC LIMIT ?1",
      )
      .all(this.config.maxConcurrent - runningCount) as TaskRow[];
    for (const task of next) {
      if (this.processing.has(task.id)) {
        continue;
      }
      this.processing.add(task.id);
      void this.executeTask(task)
        .catch(() => {})
        .finally(() => {
          this.processing.delete(task.id);
          // All terminal paths funnel through here (done/failed/cancelled).
          if (this.mcpAbortUnconfirmedTasks.delete(task.id)) {
            // IA-002: cancel was requested while an MCP operation ran — the
            // server may still complete it. Hold claims for the MCP call
            // timeout (60s) instead of releasing into a race.
            setTimeout(() => this.releaseFileClaims(task.id), 60_000).unref();
            this.onTaskDoneNotice(
              task.session_id,
              `[task #${task.id}] cancelled with an MCP operation in flight — server-side completion unconfirmed; its file claims are held for 60s`,
            );
          } else {
            this.releaseFileClaims(task.id);
          }
          this.lastLive.delete(task.id);
        });
    }
  }

  private emitLive(
    task: TaskRow,
    kind: "tool.start" | "tool.end" | "content.delta",
    payload: Record<string, unknown>,
  ): void {
    // Activity heartbeat: ANY live output proves the task is still working.
    this.lastLive.set(task.id, Date.now());
    try {
      this.onTaskLive?.({
        sessionId: task.session_id,
        taskId: task.id,
        topicId: task.topic_id,
        kind,
        ...payload,
      });
    } catch {
      // live progress must never break task execution
    }
  }

  private clearTaskPatrolState(taskId: number): void {
    for (const id of [...this.patrolCalls.keys()]) {
      if (id.startsWith(`task:${taskId}:`)) {
        this.patrolCalls.delete(id);
        this.patrolModelAborters.delete(id);
      }
    }
  }

  private async executeTask(task: TaskRow): Promise<void> {
    const sessionRow = this.store.getSession(task.session_id);
    if (!sessionRow) {
      this.store.db
        .query("UPDATE tasks SET status = 'failed', result = ?1, updated_at = ?2 WHERE id = ?3")
        .run("task session missing", nowIso(), task.id);
      return;
    }
    const taskCwd = sessionRow.cwd;
    const topic = this.store.getTopic(task.topic_id);
    if (!topic) {
      this.store.db
        .query("UPDATE tasks SET status = 'failed', result = ?1, updated_at = ?2 WHERE id = ?3")
        .run("task topic missing", nowIso(), task.id);
      return;
    }
    const controller = new AbortController();
    this.running.set(task.id, controller);
    this.lastLive.set(task.id, Date.now());
    this.store.db
      .query("UPDATE tasks SET status = 'running', updated_at = ?1 WHERE id = ?2")
      .run(nowIso(), task.id);
    this.onTaskEvent?.({ sessionId: task.session_id, taskId: task.id, state: "running" });
    // Per-task model: requested spec (spawn_task `model` arg) against
    // config.tasks.models; falls back to the first list entry / main model.
    const taskModel = this.resolveTaskModel(task.model_spec);
    this.store.db
      .query("UPDATE tasks SET model_name = ?1 WHERE id = ?2")
      .run(taskModel.name, task.id);
    if (taskModel.fallbackFrom) {
      this.onTaskDoneNotice(
        task.session_id,
        `[task #${task.id}] requested model "${taskModel.fallbackFrom}" unavailable — running on ${taskModel.name}`,
      );
    }
    const pruneContext = resolveLoopPruneConfig({
      contextWindowTokens: this.resolveModelContextWindow?.(taskModel.name) ?? null,
      fallbackTriggerTokens: this.loopPruneFallback.triggerTokens,
      fallbackTargetTokens: this.loopPruneFallback.targetTokens,
      fallbackHardLimitTokens: this.loopPruneFallback.hardLimitTokens,
      keepRecentToolResults: 6,
    });
    const priorAssistant = this.store.db
      .query("SELECT COUNT(*) as n FROM messages WHERE topic_id = ?1 AND role = 'assistant'")
      .get(topic.id) as { n: number };
    const isRevision = (priorAssistant?.n ?? 0) > 0;
    const storedTranscript = isRevision ? parseStoredTaskTranscript(task.transcript_json) : null;
    const transcriptFallbackReason =
      !isRevision
        ? null
        : task.transcript_json == null
          ? "missing"
          : storedTranscript === null
            ? "unparseable"
            : null;
    const isRevisionFallback = isRevision && transcriptFallbackReason !== null;
    if (isRevision) {
      this.logTaskEvent("task_resume_mode", {
        task_id: task.id,
        mode: isRevisionFallback ? "fallback" : "full",
        ...(transcriptFallbackReason ? { reason: transcriptFallbackReason } : {}),
      });
    }
    let userMessageId: number;
    let contextUserMessage: string;
    if (isRevision) {
      const lastUser = this.store.db
        .query("SELECT id, content FROM messages WHERE topic_id = ?1 AND role = 'user' ORDER BY id DESC LIMIT 1")
        .get(topic.id) as { id: number; content: string };
      userMessageId = lastUser.id;
      contextUserMessage = isRevisionFallback
        ? `${TASK_RESUME_FALLBACK_NOTE}\n${lastUser.content}`
        : lastUser.content;
    } else {
      const taskPrompt = EXECUTOR_CONTRACT + task.prompt;
      userMessageId = this.store.addMessage({
        sessionId: task.session_id,
        topicId: topic.id,
        role: "user",
        origin: "system",
        content: taskPrompt,
        tokenEstimate: estimateTokens(taskPrompt),
      });
      contextUserMessage = taskPrompt;
    }
    const allowedTools = this.config.allowWrite ? undefined : READ_ONLY_TOOL_SET;
    const autoApprove = this.config.allowWrite
      ? [
          "read_file",
          "list_dir",
          "glob",
          "grep",
          "web_search",
          "web_fetch",
          "memory_search",
          "memory_save",
          "memory_forget",
          "edit_file",
          "write_file",
          "kb_search",
          "kb_read",
          "kb_outline",
          "kb_ingest",
          "browser_snapshot",
          "browser_console",
          "browser_tabs",
          "browser_screenshot",
          "browser_open",
          "browser_click",
          "browser_type",
          "browser_eval",
          "shell",
        ]
      : READ_ONLY_TOOL_SET;
    const taskKbService = this.resolveKbService(task.session_id);
    const tools = new ToolRegistry({
      cwd: taskCwd,
      maxOutputChars: this.maxOutputChars,
      allowOutsideCwd: false,
      autoApprove,
      readOnlyPaths: this.readOnlyPaths,
      search: this.searchConfig,
      writeGate: this.makeWriteGate(task.id),
      memoryService: this.memoryService,
      kbService: taskKbService,
      denyPermissionPrompts: true,
      allowedTools,
      // MCP tools join write-capable tasks only: read-only tasks keep their
      // guarantee airtight (MCP tool side effects can't be classified). In
      // enforced workspaces the write gates then route all writes via MCP.
      mcpManager: this.config.allowWrite ? this.mcpManager : undefined,
      autoApproveMcp: this.config.allowWrite,
      onModelNoteSave: (spec, note) => {
        this.store.upsertModelNote(spec, note, "research");
        return `model note saved for ${spec}`;
      },
      supportsVision: () => taskModel.model.supportsVision === true,
      onWebPageFetched: (url, text) => taskKbService.onWebPageFetched(url, text),
      onLogForUser: ({ kind, summary, chosenDefault, impact, originMessageId }) => {
        const pendingId = this.store.addUserPendingItem({
          sessionId: task.session_id,
          topicId: task.parent_topic_id,
          kind,
          summary,
          chosenDefault,
          impact,
          originMessageId: originMessageId ?? null,
        });
        this.onUserPendingChanged?.({
          sessionId: task.session_id,
          topicId: task.parent_topic_id,
          openCount: this.store.countOpenUserPendingItems(task.parent_topic_id),
        });
        return JSON.stringify({
          ok: true,
          pending_id: pendingId,
          kind,
          summary,
          chosen_default: chosenDefault ?? null,
          impact: impact ?? null,
          target_topic_id: task.parent_topic_id,
        });
      },
      confirm: async () => "no",
    });
    tools.setTurnContext({
      sessionId: task.session_id,
      topicId: topic.id,
      taskId: task.id,
      userMessageId,
      sessionCwd: taskCwd,
      userMessage: contextUserMessage,
      userRememberIntent: false,
    });
    const context = buildMainContext({
      store: this.store,
      sessionId: task.session_id,
      topic,
      userMessage: contextUserMessage,
      excludeMessageIds: [userMessageId],
      config: {
        historyTokenBudget: isRevisionFallback ? 24000 : 8000,
        globalTail: false,
        globalTailExchanges: 1,
      },
      tools: tools.getSchemas(),
      cwd: taskCwd,
      os: process.platform,
      now: new Date(),
      modelId: taskModel.model.modelName,
    });
    const baseMessages =
      isRevision && storedTranscript
        ? buildTaskResumeMessages(context.messages, storedTranscript, contextUserMessage)
        : context.messages;
    let resultText = "";
    let finalReasoning = "";
    let loopMessages: ChatMessage[] | null = null;
    // Same process record the main chat persists, so the task topic replays
    // text + tool calls in order instead of only the final report.
    const taskSegments: PersistedTurnSegment[] = [];
    const makeTaskToolCallId = (callId: string): string => `task:${task.id}:tool:${callId}`;
    const makeTaskModelCallId = (step: number): string => `task:${task.id}:model:${step}`;
    try {
      const loopResult = await runAgentLoop({
        model: taskModel.model,
        tools,
        baseMessages,
        maxSteps: this.agentMaxSteps,
        pruneContext,
        streakWarn: this.streakWarn,
        streakBlock: this.streakBlock,
        onStreakTrip: ({ toolName, lastError, lastArgs }) => {
          try {
            recordFailureObservation({
              memoryService: this.memoryService,
              topicId: topic.id,
              sessionCwd: taskCwd,
              turnRef: `task:${task.id}:msg:${userMessageId}`,
              toolName,
              lastArgs,
              lastError,
            });
          } catch {
            // memory write failures never break the task
          }
        },
        onToolSucceeded: ({ toolName, args }) => {
          try {
            resolveFailureObservationOnSuccess({
              memoryService: this.memoryService,
              sessionCwd: taskCwd,
              toolName,
              argsText: args,
            });
          } catch {
            // observation resolution failures never break the task
          }
        },
        conventions: {
          cwd: taskCwd,
          lookup: ({ toolName, paths }) =>
            this.memoryService.lookupConventions({
              sessionCwd: taskCwd,
              toolName,
              paths,
            }),
          onInjected: (ids) => {
            this.memoryService.markConventionsInjected(ids);
          },
          onOutcome: (ids, ok) => {
            this.memoryService.recordConventionOutcome(ids, ok);
          },
        },
        onHardLimitDisabled: () => {
          this.logTaskEvent("context_budget", {
            task_id: task.id,
            topic_id: topic.id,
            action: "hard_limit_disabled",
            reason: "unknown_context_window",
          });
        },
        signal: controller.signal,
        continueOnRequestAbort: true,
        showReasoning: this.showReasoning,
        onContent: (text) => {
          resultText += text;
          pushTextSegment(taskSegments, text);
          this.emitLive(task, "content.delta", { text });
        },
        onReasoning: (text) => {
          this.lastLive.set(task.id, Date.now());
          finalReasoning += text;
        },
        onToolStart: (info) => {
          let ownTimeoutSeconds: number | null = null;
          let argsSummary = truncate(info.argumentsText.replace(/\s+/g, " ").trim(), 300);
          if (info.name === "shell") {
            try {
              const parsed = JSON.parse(info.argumentsText || "{}") as { command?: unknown };
              if (typeof parsed.command === "string" && parsed.command.trim()) {
                argsSummary = truncate(parsed.command.replace(/\s+/g, " ").trim(), 400);
              }
            } catch {
              // keep fallback args summary
            }
          }
          if (info.name === "shell") {
            try {
              const parsed = JSON.parse(info.argumentsText || "{}") as { timeoutSec?: number };
              if (typeof parsed.timeoutSec === "number" && Number.isFinite(parsed.timeoutSec)) {
                ownTimeoutSeconds = Math.max(1, Math.floor(parsed.timeoutSec));
              }
            } catch {
              ownTimeoutSeconds = null;
            }
          }
          const callId = makeTaskToolCallId(info.callId);
          const nowMs = Date.now();
          this.patrolCalls.set(callId, {
            id: callId,
            taskId: task.id,
            sessionId: task.session_id,
            parentTopicId: task.parent_topic_id,
            kind: "tool",
            toolName: info.name,
            argsSummary,
            elapsedSeconds: 0,
            startedAtMs: nowMs,
            secondsSinceOutput: info.name === "shell" ? 0 : null,
            lastOutputAtMs: info.name === "shell" ? nowMs : null,
            hasOutputStream: info.name === "shell",
            outputTailLines: info.name === "shell" ? [] : ["(no output stream)"],
            cpuBusy: null,
            cpuDeltaMs: null,
            ownTimeoutSeconds,
            nextPatrolAt: null,
          });
          this.emitLive(task, "tool.start", {
            callId: info.callId,
            startedAt: nowMs,
            tool: info.name,
            argsSummary: truncate(info.argumentsText.replace(/\s+/g, " ").trim(), 200),
          });
        },
        onToolTrace: () => {},
        onToolEvent: async (event) => {
          this.store.insertToolEvent({
            sessionId: task.session_id,
            topicId: topic.id,
            userMessageId,
            step: event.step,
            toolName: event.name,
            argumentsText: truncate(event.argumentsText, 20000),
            result: truncate(event.result, 20000),
            isError: event.isError,
            durationMs: event.durationMs,
          });
          taskSegments.push({
            type: "tool",
            callId: event.callId,
            tool: event.name,
            argsSummary: truncate(event.argumentsText.replace(/\s+/g, " ").trim(), 300),
            ok: !event.isError,
            durationMs: event.durationMs,
          });
          this.emitLive(task, "tool.end", {
            callId: event.callId,
            tool: event.name,
            ok: !event.isError,
            outputPreview: truncate(event.result, 500),
            durationMs: event.durationMs,
          });
          this.patrolCalls.delete(makeTaskToolCallId(event.callId));
          this.patrolModelAborters.delete(makeTaskToolCallId(event.callId));
        },
        onModelRequestStart: ({ step }) => {
          const nowMs = Date.now();
          const callId = makeTaskModelCallId(step);
          this.patrolCalls.set(callId, {
            id: callId,
            taskId: task.id,
            sessionId: task.session_id,
            parentTopicId: task.parent_topic_id,
            kind: "model",
            toolName: "model",
            argsSummary: `task=${task.id},step=${step}`,
            elapsedSeconds: 0,
            startedAtMs: nowMs,
            secondsSinceOutput: 0,
            lastOutputAtMs: nowMs,
            hasOutputStream: true,
            outputTailLines: [],
            cpuBusy: null,
            cpuDeltaMs: null,
            ownTimeoutSeconds: null,
            nextPatrolAt: null,
          });
        },
        onModelRequestControl: ({ step, abort }) => {
          this.patrolModelAborters.set(makeTaskModelCallId(step), abort);
        },
        onModelFirstDelta: ({ step }) => {
          const callId = makeTaskModelCallId(step);
          const existing = this.patrolCalls.get(callId);
          if (!existing) {
            return;
          }
          const nowMs = Date.now();
          this.patrolCalls.set(callId, {
            ...existing,
            lastOutputAtMs: nowMs,
            secondsSinceOutput: 0,
          });
        },
        onModelRequestEnd: ({ step }) => {
          const callId = makeTaskModelCallId(step);
          this.patrolCalls.delete(callId);
          this.patrolModelAborters.delete(callId);
        },
        consumeNotifications: async () => this.consumeTopicInbox(topic.id),
      });
      // Prefer the final assistant message (the actual report) over the
      // concatenation of all narration deltas across steps.
      if (loopResult.finalText.trim()) {
        resultText = loopResult.finalText;
      }
      loopMessages = loopResult.messages;
      if (loopResult.exhausted) {
        resultText = `${resultText.trim()}\n\n[INCOMPLETE: hit the ${this.agentMaxSteps}-step cap before producing a final report. Work so far is in this topic's history and tool events; consider revising with a narrower scope.]`;
      }
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError") {
        // IA-002: if the abort caught an MCP call mid-flight, the scheduler's
        // finally must hold this task's file claims instead of releasing them.
        if (tools.hadUnconfirmedMcpAbort()) {
          this.mcpAbortUnconfirmedTasks.add(task.id);
        }
        // REVIEW F-07: conditional transition — a timeout that
        // already marked this task 'failed' must not be overwritten as
        // 'cancelled' when the abort error reaches this branch.
        const cancelTransition = this.store.db
          .query("UPDATE tasks SET status = 'cancelled', result = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'running'")
          .run("cancelled", nowIso(), task.id);
        this.running.delete(task.id);
        this.clearTaskPatrolState(task.id);
        if (cancelTransition.changes > 0) {
          this.onTaskEvent?.({ sessionId: task.session_id, taskId: task.id, state: "canceled" });
        }
        return;
      }
      resultText = `task failed: ${error instanceof Error ? error.message : String(error)}`;
      const errorMessages =
        typeof error === "object" &&
        error !== null &&
        "agentLoopMessages" in error &&
        Array.isArray((error as { agentLoopMessages?: unknown }).agentLoopMessages)
          ? ((error as { agentLoopMessages: ChatMessage[] }).agentLoopMessages)
          : null;
      const transcriptPayload = this.buildTaskTranscriptPayload(task.id, loopMessages ?? errorMessages);
      this.store.db
        .query("UPDATE tasks SET transcript_json = ?1 WHERE id = ?2")
        .run(transcriptPayload, task.id);
      this.setReportVerification(task.id, "revised");
      const failedTransition = this.store.db
        .query(
          "UPDATE tasks SET status = 'failed', result = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'running'",
        )
        .run(resultText, nowIso(), task.id);
      this.running.delete(task.id);
      this.clearTaskPatrolState(task.id);
      if (failedTransition.changes === 0) {
        return; // cancelled while finishing — cancellation wins
      }
      this.onTaskEvent?.({
        sessionId: task.session_id,
        taskId: task.id,
        state: "failed",
        summary: truncate(resultText, 200),
      });
      return;
    }
    const transcriptPayload = this.buildTaskTranscriptPayload(task.id, loopMessages);
    this.store.db
      .query("UPDATE tasks SET transcript_json = ?1 WHERE id = ?2")
      .run(transcriptPayload, task.id);
    const assistantId = this.store.addMessage({
      sessionId: task.session_id,
      topicId: topic.id,
      role: "assistant",
      content: resultText,
      reasoning: finalReasoning || null,
      tokenEstimate: estimateTokens(resultText),
      // Persist the actual per-task model so the topic view shows it instead of
      // falling back to the current main model label.
      meta: {
        model: taskModel.name,
        mem: 0,
        conflictCheck: 0,
        ...(taskSegments.some((s) => s.type === "tool")
          ? { segments: buildTaskSegments(taskSegments) }
          : {}),
      },
    });
    // IA-004: stamp the report with the attempt that produced it — restart
    // recovery trusts this identity, not message timestamps.
    this.store.db
      .query("UPDATE tasks SET report_attempt_id = ?1 WHERE id = ?2")
      .run(task.attempt_id ?? 1, task.id);
    this.memoryService.insertExchangeChunk({
      sessionId: task.session_id,
      topicId: topic.id,
      userMessageId,
      assistantMessageId: assistantId,
      userText: task.prompt,
      assistantText: resultText,
      cwd: taskCwd,
      speakerLabel: "system",
      // 2C/TR2: the report chunk carries provenance so retrieval can label it
      // [子任务 #N 报告 · status] and revised reports stay out of injection.
      source: "subagent_report",
      verification: "unreviewed",
      taskId: task.id,
    });
    // Replace the contract-truncation topic title with a result-based one.
    this.refineTaskTitle?.(topic.id, task.prompt, resultText);
    // Cancel race guard: if the user cancelled while the loop was finishing,
    // status is already 'cancelled' — the conditional UPDATE hits 0 rows and
    // the cancelled state (and skipped verification) wins.
    // F2: run the contract's verification commands (project-existing checks)
    // BEFORE building facts, so pass/fail becomes an objective program fact.
    let verifyResults: Array<{ cmd: string; exitCode: number; outputTail: string; timedOut: boolean; cancelled: boolean; shell: string }> = [];
    if (task.verify_commands) {
      try {
        const cmds = JSON.parse(task.verify_commands) as string[];
        for (const cmd of cmds.slice(0, 5)) {
          verifyResults.push(
            await this.runVerifyCommand(cmd, taskCwd, this.running.get(task.id)?.signal, () =>
              this.lastLive.set(task.id, Date.now()),
            ),
          );
        }
      } catch (error) {
        if ((error as { name?: string }).name === "AbortError") {
          // Task cancelled during verification — propagate to
          // the guarded terminal-state path instead of swallowing it here.
          throw error;
        }
        // malformed commands never break task completion
      }
    }
    const facts = this.buildTaskFacts(taskCwd, topic.id, userMessageId, resultText);
    facts.verificationCommands = verifyResults;
    const transitioned = this.store.db
      .query(
        "UPDATE tasks SET status = 'pending_review', result = ?1, facts_json = ?2, updated_at = ?3 WHERE id = ?4 AND status = 'running'",
      )
      .run(resultText, JSON.stringify(facts), nowIso(), task.id);
    if (transitioned.changes === 0) {
      this.running.delete(task.id);
      return;
    }
    this.store.addInboxMessage({
      targetTopicId: task.parent_topic_id,
      sender: "task-runner",
      priority: "info",
      content: `Task #${task.id} finished and AWAITS YOUR VERIFICATION: ${truncate(resultText.replace(/\s+/g, " ").trim(), 260)} (excerpt — the verification turn receives the full result) — call task_verify(id=${task.id}, verdict="accept") or task_verify(id=${task.id}, verdict="revise", feedback="...").`,
    });
    this.onTaskDoneNotice(task.session_id, `[task #${task.id} done, pending review] ${topic.title}`);
    this.onTaskEvent?.({
      sessionId: task.session_id,
      taskId: task.id,
      state: "done",
      inboxTopicId: task.parent_topic_id,
      summary: truncate(resultText.replace(/\s+/g, " ").trim(), 200),
    });
    this.running.delete(task.id);
    this.clearTaskPatrolState(task.id);
  }
}
