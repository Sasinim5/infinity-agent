import { describeClosestMatch } from "./edit-match";
import type { TaskErrorReviewItem } from "../tasks/service";
import { constants as fsConstants } from "node:fs";
import {
  access,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { platform } from "node:os";
import { spawn } from "node:child_process";
import { maskApiKey } from "../auth/credentials";
import type { ChatToolDefinition, JsonSchema, ImageContent } from "../model/port";
import type { SearchConfig } from "../config";
import type { MemoryService } from "../memory/service";
import { isValidAppliesToPattern } from "../memory/conventions";
import type { KbService } from "../kb/service";
import type { McpManager } from "../mcp/manager";
import { mcpServerPrefix } from "../mcp/manager";
import type { TopicTodoItem } from "../topics/topics";
import { redactSecrets } from "../util/redact";
import { assertPathReadable, assertWithinCwd } from "../util/paths";
import { killProcessTree } from "../util/processTree";
import { clampShellTimeoutSec } from "./shell";
import { WebClient } from "./web";
import { browserEvalApprovalSummary, getDesktopBrowserTools } from "./browser";
import {
  agentConfigSchema,
  type AgentConfigOps,
  type AgentConfigAction,
} from "./agentConfig";

type JsonRecord = Record<string, unknown>;

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolCallResult {
  ok: boolean;
  output: string;
  durationMs: number;
  isError: boolean;
  /** False when rejected before the tool body executes. */
  executed?: boolean;
  /** Images returned by the tool (e.g. MCP screenshots) for vision models. */
  images?: ImageContent[];
}

export interface ToolTraceEvent {
  name: string;
  summary: string;
  ok: boolean;
  chars: number;
}

export class ToolPreconditionError extends Error {
  readonly preconditionCode: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolPreconditionError";
    this.preconditionCode = code;
  }
}

export type ConfirmDecision = "yes" | "no" | "always";

export interface ToolRegistryOptions {
  cwd: string;
  maxOutputChars: number;
  allowOutsideCwd: boolean;
  autoApprove: string[];
  /** Extra directories readable (read/list/glob/grep only) outside cwd. */
  readOnlyPaths?: string[];
  search: SearchConfig;
  /** Called with the absolute path right before edit_file/write_file writes.
      Throw to refuse the write (e.g. concurrent-task file claims). */
  writeGate?: (absolutePath: string) => void;
  confirm: (tool: string, summary: string, args: Record<string, unknown>) => Promise<ConfirmDecision>;
  memoryService?: MemoryService;
  kbService?: KbService;
  onWebPageFetched?: (url: string, text: string) => void;
  onSpawnTask?: (
    prompt: string,
    model?: string,
    batchKey?: string | null,
    extra?: { userMessageIds?: number[]; verificationCommands?: string[] },
  ) => Promise<string>;
  /** Sub-agent model list (spec + label) offered to spawn_task's `model` arg. */
  subagentModels?: () => Array<{ spec: string; label: string }>;
  /** Whether spawned sub-agents get write tools (tasks.allowWrite) — surfaced
      in the spawn_task description so the model dispatches realistically. */
  tasksAllowWrite?: boolean;
  /** Persist a researched capability note for a "provider/model" spec. */
  onModelNoteSave?: (spec: string, note: string) => string;
  onTaskVerify?: (id: number, verdict: "accept" | "revise" | "continue", feedback?: string) => string;
  onTaskErrorReview?: (id: number, reviews?: TaskErrorReviewItem[]) => string;
  onSendTo?: (input: {
    target: string;
    content: string;
    session?: string;
    priority?: string;
  }) => Promise<string>;
  onTodoRead?: () => TopicTodoItem[];
  onTodoWrite?: (todos: TopicTodoItem[]) => void;
  onLogForUser?: (input: {
    kind: "assumption" | "decision_needed" | "user_action";
    summary: string;
    chosenDefault?: string;
    impact?: string;
    originMessageId?: number | null;
  }) => string | Promise<string>;
  allowedTools?: string[];
  /** Tools removed from this registry: hidden from the model and refused. */
  disabledTools?: string[];
  denyPermissionPrompts?: boolean;
  /** MCP servers: their tools are registered as mcp__<server>__<tool>. */
  mcpManager?: McpManager;
  /** Dynamic approve-all switch (Settings → General); evaluated per call so
      toggling applies live to already-built registries. */
  autoApproveAll?: () => boolean;
  /** Treat mcp__* tools as auto-approved (used by write-capable task registries,
      where edit_file/shell are auto-approved already). */
  autoApproveMcp?: boolean;
  webAllowPrivateUrls?: boolean;
  onWebWarning?: (message: string) => void;
  onSnapshotFile?: (input: {
    sessionId: string;
    topicId: string;
    userMessageId: number | null;
    path: string;
    content: string | null;
  }) => Promise<void> | void;
  supportsVision?: () => boolean;
  agentConfig?: AgentConfigOps;
}

interface ToolContext {
  cwd: string;
  callId?: string;
  /** Turn/task abort signal — in-flight process tools (shell) listen to it so
      stop/cancel/liveness kills the process tree immediately. */
  signal?: AbortSignal;
}

interface ToolTurnContext {
  sessionId: string;
  topicId: string;
  taskId?: number;
  userMessageId: number | null;
  sessionCwd: string;
  userMessage: string;
  userRememberIntent: boolean;
}

interface RunningShellHandle {
  child: ReturnType<typeof spawn>;
  startedAt: number;
  command: string;
  timeoutSec: number;
  outputTailLines: string[];
  outputTailCarry: string;
  lastOutputAt: number | null;
  sessionId?: string;
  taskId?: number;
  kill: () => void;
  userTerminatedAt?: number;
}

type ShellOutputListener = (event: {
  callId: string;
  taskId?: number;
  sessionId?: string;
  text: string;
  atMs: number;
}) => void;

export function mergeMemorySearchResults(
  limit: number,
  ordinary: string[],
  conventions: string[],
): string[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  if (boundedLimit === 0) {
    return [];
  }
  if (ordinary.length === 0) {
    return conventions.slice(0, boundedLimit);
  }
  if (conventions.length === 0) {
    return ordinary.slice(0, boundedLimit);
  }
  const reservedConventions = Math.floor(boundedLimit / 2);
  const reservedOrdinary = boundedLimit - reservedConventions;
  const ordinaryTake = Math.min(reservedOrdinary, ordinary.length);
  const conventionTake = Math.min(reservedConventions, conventions.length);
  const merged: string[] = [];
  merged.push(...ordinary.slice(0, ordinaryTake));
  merged.push(...conventions.slice(0, conventionTake));
  let ordinaryIndex = ordinaryTake;
  let conventionIndex = conventionTake;
  while (merged.length < boundedLimit) {
    if (ordinaryIndex < ordinary.length) {
      merged.push(ordinary[ordinaryIndex]!);
      ordinaryIndex += 1;
      continue;
    }
    if (conventionIndex < conventions.length) {
      merged.push(conventions[conventionIndex]!);
      conventionIndex += 1;
      continue;
    }
    break;
  }
  return merged;
}

interface ToolDefinition {
  schema: ChatToolDefinition;
  requiresPermission: boolean;
  run: (args: JsonRecord, ctx: ToolContext) => Promise<string | { text: string; images: ImageContent[] }>;
}

const MAX_GREP_RESULTS = 200;
const MAX_GREP_BYTES = 2 * 1024 * 1024;
const DEFAULT_READ_LIMIT = 400;

/** Argument keys that commonly carry a file path in MCP tool calls. */
const MCP_PATH_ARG_KEYS = new Set([
  "path",
  "file",
  "filepath",
  "file_path",
  "target",
  "targetpath",
  "target_path",
  "destination",
  "dest",
  "uri",
]);

/** Best-effort extraction of path-like argument values from an MCP tool call
    (for task file-claim gating). Walks nested objects and arrays at any depth
    (REVIEW IA-003); URLs and non-strings are skipped. */
function extractMcpPathArgs(args: JsonRecord): string[] {
  const out: string[] = [];
  const visit = (value: unknown, keyHint: string | null): void => {
    if (typeof value === "string") {
      if (keyHint && MCP_PATH_ARG_KEYS.has(keyHint.toLowerCase())) {
        const trimmed = value.trim();
        if (trimmed && (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.toLowerCase().startsWith("file://"))) {
          out.push(trimmed.replace(/^file:\/\//i, ""));
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, keyHint);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value as JsonRecord)) {
        visit(child, key);
      }
    }
  };
  visit(args, null);
  return out;
}

/** Read a file's current content for pre-write snapshots; null when absent. */
async function readFileIfExists(absolutePath: string): Promise<string | null> {
  try {
    return await readFile(absolutePath, "utf8");
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const truncated = text.slice(0, maxChars);
  return `${truncated}\n[truncated ${text.length - maxChars} chars]`;
}

function toHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readPreconditionCode(error: unknown): string | null {
  if (
    error &&
    typeof error === "object" &&
    "preconditionCode" in error &&
    typeof (error as { preconditionCode?: unknown }).preconditionCode === "string"
  ) {
    return (error as { preconditionCode: string }).preconditionCode;
  }
  return null;
}

function normalizeEol(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function parseLineNumberAt(content: string, index: number): number {
  const prefix = content.slice(0, index);
  return prefix.split("\n").length;
}

function summarizeArgs(args: JsonRecord, toolName?: string): string {
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return "(no args)";
  }
  const items = keys.slice(0, 3).map((key) => {
    const value = args[key];
    if (typeof value === "string") {
      const limit = toolName === "shell" && key === "command" ? 500 : 40;
      if (value.length > limit) {
        const marker =
          limit === 500
            ? `…[truncated, full length ${value.length}]`
            : "...";
        return `${key}=${value.slice(0, limit)}${marker}`;
      }
      return `${key}=${value}`;
    }
    return `${key}=${String(value)}`;
  });
  if (keys.length > 3) {
    items.push(`+${keys.length - 3} more`);
  }
  return items.join(", ");
}

function approvalKey(toolName: string, args: JsonRecord): string {
  if (toolName === "shell") {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    const firstToken = command.split(/\s+/)[0] ?? "";
    return `shell:${firstToken || "(empty)"}`;
  }
  if (toolName === "browser_eval") {
    return browserEvalApprovalSummary(args);
  }
  if (toolName === "agent_config") {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    return `agent_config:${action || "(unknown)"}`;
  }
  return toolName;
}

function sanitizeAgentConfigApprovalArgs(args: JsonRecord): JsonRecord {
  const action = typeof args.action === "string" ? args.action : "";
  if (action !== "add_key") {
    return args;
  }
  const safe = { ...args };
  if (typeof safe.key === "string") {
    safe.key = maskApiKey(safe.key);
  }
  return safe;
}

function agentConfigSummary(args: JsonRecord): string {
  return summarizeArgs(sanitizeAgentConfigApprovalArgs(args), "agent_config");
}

const SHELL_ENV_WHITELIST = new Set([
  "path",
  "systemroot",
  "home",
  "userprofile",
  "temp",
  "tmp",
  "comspec",
  "pathext",
  "lang",
  "term",
  "shell",
  "user",
  "username",
  "appdata",
  "localappdata",
  "programfiles",
  "programfiles(x86)",
  "programw6432",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "commonprogramw6432",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "number_of_processors",
  "os",
]);

const SHELL_ENV_SECRET_PATTERN = /(_API_KEY|_APIKEY|_TOKEN|_SECRET|_PASSWORD|CREDENTIAL)/i;

function buildShellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") {
      continue;
    }
    const lowered = key.toLowerCase();
    if (!SHELL_ENV_WHITELIST.has(lowered) && !lowered.startsWith("lc_")) {
      continue;
    }
    if (SHELL_ENV_SECRET_PATTERN.test(key)) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function renderNumberedLines(lines: string[], startLine: number): string {
  return lines
    .map((line, idx) => `${String(startLine + idx).padStart(4, " ")}| ${line}`)
    .join("\n");
}

function matchesGlob(pathname: string, pattern: string | null): boolean {
  if (!pattern) {
    return true;
  }
  const glob = new Bun.Glob(pattern);
  return glob.match(pathname);
}

export class ToolRegistry {
  private static readonly liveShellPids = new Set<number>();
  private static readonly liveShellCalls = new Map<string, RunningShellHandle>();
  private static shellOutputListener: ShellOutputListener | null = null;
  private cwd: string;
  private readonly allowOutsideCwd: boolean;
  private readonly readOnlyPaths: string[];
  private readonly maxOutputChars: number;
  private readonly confirm: ToolRegistryOptions["confirm"];
  private readonly autoApproved = new Set<string>();
  private approveAll = false;
  private readonly sessionApproved = new Set<string>();
  private readonly readHashes = new Map<string, string>();
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly memoryService?: MemoryService;
  private readonly kbService?: KbService;
  private readonly onSpawnTask?: (
    prompt: string,
    model?: string,
    batchKey?: string | null,
    extra?: { userMessageIds?: number[]; verificationCommands?: string[] },
  ) => Promise<string>;
  private readonly subagentModels?: () => Array<{ spec: string; label: string }>;
  private readonly tasksAllowWrite: boolean;
  private readonly onModelNoteSave?: (spec: string, note: string) => string;
  private readonly onTaskVerify?: (id: number, verdict: "accept" | "revise" | "continue", feedback?: string) => string;
  private readonly onTaskErrorReview?: (id: number, reviews?: TaskErrorReviewItem[]) => string;
  private readonly onSendTo?: (input: {
    target: string;
    content: string;
    session?: string;
    priority?: string;
  }) => Promise<string>;
  private readonly onTodoRead?: () => TopicTodoItem[];
  private readonly onTodoWrite?: (todos: TopicTodoItem[]) => void;
  private readonly onLogForUser?: (input: {
    kind: "assumption" | "decision_needed" | "user_action";
    summary: string;
    chosenDefault?: string;
    impact?: string;
    originMessageId?: number | null;
  }) => string | Promise<string>;
  private readonly allowedTools: Set<string> | null;
  private readonly disabledTools: Set<string>;
  private readonly denyPermissionPrompts: boolean;
  private readonly mcpManager?: McpManager;
  private readonly autoApproveAllFn?: () => boolean;
  private readonly autoApproveMcp: boolean;
  private readonly mcpToolNames = new Set<string>();
  private readonly mcpReadOnlyTools = new Set<string>();
  /** IA-002: an MCP call was aborted mid-flight — server-side completion is
      unconfirmed, so file claims must not be released immediately. */
  private mcpAbortUnconfirmed = false;

  hadUnconfirmedMcpAbort(): boolean {
    return this.mcpAbortUnconfirmed;
  }
  private readonly onSnapshotFile?: ToolRegistryOptions["onSnapshotFile"];
  private readonly writeGate?: (absolutePath: string) => void;
  private readonly supportsVision: () => boolean;
  private readonly agentConfig?: AgentConfigOps;
  private readonly webClient: WebClient;
  private turnContext: ToolTurnContext | null = null;
  private externalToolObserved = false;
  private snapshotPaths = new Set<string>();

  constructor(options: ToolRegistryOptions) {
    this.cwd = options.cwd;
    this.allowOutsideCwd = options.allowOutsideCwd;
    this.readOnlyPaths = options.readOnlyPaths ?? [];
    this.maxOutputChars = options.maxOutputChars;
    this.confirm = options.confirm;
    this.memoryService = options.memoryService;
    this.kbService = options.kbService;
    this.onSpawnTask = options.onSpawnTask;
    this.subagentModels = options.subagentModels;
    this.tasksAllowWrite = options.tasksAllowWrite === true;
    this.onModelNoteSave = options.onModelNoteSave;
    this.onTaskVerify = options.onTaskVerify;
    this.onTaskErrorReview = options.onTaskErrorReview;
    this.onSendTo = options.onSendTo;
    this.onTodoRead = options.onTodoRead;
    this.onTodoWrite = options.onTodoWrite;
    this.onLogForUser = options.onLogForUser;
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.allowedTools = Array.isArray(options.allowedTools)
      ? new Set(options.allowedTools)
      : null;
    this.denyPermissionPrompts = options.denyPermissionPrompts === true;
    this.mcpManager = options.mcpManager;
    this.autoApproveAllFn = options.autoApproveAll;
    this.autoApproveMcp = options.autoApproveMcp === true;
    this.onSnapshotFile = options.onSnapshotFile;
    this.writeGate = options.writeGate;
    this.supportsVision = options.supportsVision ?? (() => true);
    this.agentConfig = options.agentConfig;
    this.webClient = new WebClient({
      config: options.search,
      maxOutputChars: options.maxOutputChars,
      onWebPageFetched: options.onWebPageFetched,
      onWebSearchResults: options.kbService
        ? (results) => options.kbService!.onWebSearchResults(results)
        : undefined,
      allowPrivateUrls: options.webAllowPrivateUrls,
      onWarning: options.onWebWarning,
    });
    // "*" in autoApprove approves every tool without prompting.
    if (options.autoApprove.includes("*")) {
      this.approveAll = true;
    }
    for (const name of options.autoApprove) {
      this.autoApproved.add(name);
    }
    if (options.search.autoApprove) {
      this.autoApproved.add("web_search");
      this.autoApproved.add("web_fetch");
    }
    this.autoApproved.add("memory_search");
    this.autoApproved.add("memory_save");
    this.autoApproved.add("memory_forget");
    this.autoApproved.add("todo_read");
    this.autoApproved.add("todo_write");
    this.autoApproved.add("log_for_user");
    this.autoApproved.add("task_verify");
    this.autoApproved.add("task_error_review");
    this.autoApproved.add("send_to");
    this.autoApproved.add("model_note_save");
    this.registerBuiltins();
    this.syncMcpTools();
  }

  /**
   * Mirror the MCP manager's currently-connected tools into the registry.
   * Called lazily from getSchemas()/run() so servers that finish connecting
   * after this registry was built still appear, and tools from servers that
   * dropped into an error state disappear again.
   */
  private syncMcpTools(): void {
    const manager = this.mcpManager;
    if (!manager) {
      return;
    }
    const defs = manager.toolDefinitions();
    const wanted = new Set(defs.map((def) => def.namespacedName));
    for (const name of [...this.mcpToolNames]) {
      if (!wanted.has(name)) {
        this.tools.delete(name);
        this.mcpToolNames.delete(name);
        this.mcpReadOnlyTools.delete(name);
      }
    }
    for (const def of defs) {
      if (this.mcpToolNames.has(def.namespacedName)) {
        continue;
      }
      if (def.readOnlyHint) {
        this.mcpReadOnlyTools.add(def.namespacedName);
      } else {
        this.mcpReadOnlyTools.delete(def.namespacedName);
      }
      this.register({
        schema: {
          type: "function",
          function: {
            name: def.namespacedName,
            description: def.description,
            parameters: def.inputSchema as JsonSchema,
          },
        },
        requiresPermission: true,
        run: async (args, ctx) => {
          const target = manager.resolveTarget(def.namespacedName);
          if (!target) {
            throw new Error(`MCP tool unavailable: ${def.namespacedName}`);
          }
          // Task-level file claims + pre-write snapshots apply to MCP writes
          // (REVIEW F-05/IA-003/IA-005). Tools the server declares read-only
          // skip both; everything else is gated on recursively-extracted
          // path-like args and snapshotted before the call.
          if (this.writeGate && !this.mcpReadOnlyTools.has(def.namespacedName)) {
            for (const candidate of extractMcpPathArgs(args)) {
              const abs = resolve(this.cwd, candidate);
              this.writeGate(abs);
              await this.captureSnapshotIfNeeded(abs, await readFileIfExists(abs));
            }
          }
          try {
            return await manager.callTool(target, args, ctx?.signal);
          } catch (error) {
            if ((error as { name?: string }).name === "AbortError") {
              // REVIEW IA-002: we stopped WAITING; the server-side operation
              // may still complete. Mark it so the task layer can hold file
              // claims instead of pretending the side effect is gone.
              this.mcpAbortUnconfirmed = true;
            }
            throw error;
          }
        },
      });
      this.mcpToolNames.add(def.namespacedName);
    }
  }

  setTurnContext(context: ToolTurnContext | null): void {
    this.turnContext = context;
    // Per-turn state must not leak across turns (REVIEW IA-R4-01): a stale
    // snapshotPaths entry would skip the next turn's snapshot for the same
    // file (breaking that turn's Undo), and a stale externalToolObserved
    // would inherit into the next turn's memory_save gating. Reset at every
    // turn boundary (start with a context, end with null).
    this.externalToolObserved = false;
    this.snapshotPaths = new Set<string>();
  }

  getTurnContext(): Readonly<ToolTurnContext> | null {
    return this.turnContext;
  }

  setCwd(cwd: string): void {
    this.cwd = cwd;
  }

  /**
   * How a tool call's permission will resolve, without prompting:
   * "auto" = auto-approved (or no permission needed), "always" = previously
   * session-approved, "once" = will require a one-off confirmation.
   */
  private isApproveAll(): boolean {
    return this.approveAll || this.autoApproveAllFn?.() === true;
  }

  private async ensureMutationApproved(
    toolName: string,
    args: JsonRecord,
    summary: string,
    approvalArgs: JsonRecord = args,
  ): Promise<void> {
    if (
      this.isApproveAll() ||
      this.autoApproved.has(toolName) ||
      this.sessionApproved.has(approvalKey(toolName, args))
    ) {
      return;
    }
    if (this.denyPermissionPrompts) {
      throw new Error(`tool denied in non-interactive context: ${toolName}`);
    }
    const decision = await this.confirm(toolName, summary, approvalArgs);
    if (decision === "no") {
      throw new Error("user denied");
    }
    if (decision === "always") {
      this.sessionApproved.add(approvalKey(toolName, args));
    }
  }

  approvalBadge(toolName: string, args: JsonRecord): "auto" | "always" | "once" {
    const tool = this.tools.get(toolName);
    if (
      !tool ||
      !tool.requiresPermission ||
      this.isApproveAll() ||
      this.autoApproved.has(toolName) ||
      (this.autoApproveMcp && toolName.startsWith("mcp__"))
    ) {
      return "auto";
    }
    if (this.sessionApproved.has(approvalKey(toolName, args))) {
      return "always";
    }
    return "once";
  }

  getSchemas(): ChatToolDefinition[] {
    this.syncMcpTools();
    // MCP-first enforcement: mark gated write tools so the model sees the
    // restriction before attempting a call (run() enforces it regardless).
    const enforcement = this.mcpManager?.enforcementFor(this.cwd) ?? null;
    const visible = [...this.tools.values()].filter(
      (tool) => !this.disabledTools.has(tool.schema.function.name),
    );
    return visible.map((tool) => {
      const name = tool.schema.function.name;
      if (enforcement && (name === "edit_file" || name === "write_file")) {
        return {
          ...tool.schema,
          function: {
            ...tool.schema.function,
            description: `${tool.schema.function.description ?? ""} [DISABLED in this workspace while MCP server "${enforcement.server}" is connected — use ${mcpServerPrefix(enforcement.server)}* tools instead${enforcement.extensions ? ` for ${enforcement.extensions.join("/")} files` : ""}]`,
          },
        };
      }
      if (enforcement?.extensions && name === "shell") {
        return {
          ...tool.schema,
          function: {
            ...tool.schema.function,
            description: `${tool.schema.function.description ?? ""} [NOTE: shell commands that write ${enforcement.extensions.join("/")} files are blocked in this workspace while MCP server "${enforcement.server}" is connected — use ${mcpServerPrefix(enforcement.server)}* tools for those files]`,
          },
        };
      }
      if (name === "spawn_task" && this.subagentModels) {
        const models = this.subagentModels();
        if (models.length > 0) {
          const list = models.map((m) => `- ${m.spec} — ${m.label}`).join("\n");
          return {
            ...tool.schema,
            function: {
              ...tool.schema.function,
              description: `${tool.schema.function.description ?? ""}\n\nSub-agent model pool — ALWAYS set the \`model\` arg explicitly: judge the task's needs against the labels below and pick the cheapest model that fits (reserve flagship/premium models for work that genuinely needs strong reasoning; mechanical and bulk work goes to cheap models). The pool:\n${list}`,
            },
          };
        }
      }
      return tool.schema;
    });
  }

  async run(
    request: ToolCallRequest,
    onTrace?: (event: ToolTraceEvent) => void,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const started = Date.now();
    this.syncMcpTools();
    const tool = this.tools.get(request.name);
    if (!tool) {
      const output = `unknown tool: ${request.name}`;
      onTrace?.({
        name: request.name,
        summary: "(unknown)",
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        executed: false,
      };
    }
    if (
      this.disabledTools.has(request.name) ||
      (this.allowedTools &&
        !this.allowedTools.has(request.name) &&
        // Task whitelists govern built-in tools; MCP tool availability is already
        // governed by the manager (connected servers only) and the approval path.
        !(this.mcpManager && request.name.startsWith("mcp__")))
    ) {
      const output = `tool disabled in this context: ${request.name}`;
      onTrace?.({
        name: request.name,
        summary: "(disabled)",
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        executed: false,
      };
    }

    let parsedArgs: JsonRecord = {};
    try {
      if (request.arguments.trim()) {
        const parsed = JSON.parse(request.arguments);
        if (!isObject(parsed)) {
          throw new Error("arguments must be a JSON object");
        }
        parsedArgs = parsed;
      }
    } catch (error) {
      const output = `invalid arguments JSON: ${error instanceof Error ? error.message : String(error)}`;
      onTrace?.({
        name: request.name,
        summary: "(invalid arguments)",
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        executed: false,
      };
    }

    const validationError = this.validate(tool.schema.function.parameters, parsedArgs);
    if (validationError) {
      const output = `invalid arguments: ${validationError}`;
      onTrace?.({
        name: request.name,
        summary: summarizeArgs(parsedArgs, request.name),
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        executed: false,
      };
    }

    const preflightError = this.preflightPathAccess(request.name, parsedArgs);
    if (preflightError) {
      const output = preflightError instanceof Error ? preflightError.message : String(preflightError);
      onTrace?.({
        name: request.name,
        summary: summarizeArgs(parsedArgs, request.name),
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        executed: false,
      };
    }

    // MCP-first enforcement: while a server that claims this workspace is
    // connected, direct writes to its files are rejected with guidance; the
    // gate lifts automatically when the server is unavailable.
    if (request.name === "edit_file" || request.name === "write_file") {
      const pathArg = typeof parsedArgs.path === "string" ? parsedArgs.path : undefined;
      const enforcement = this.mcpManager?.enforcementFor(this.cwd, pathArg) ?? null;
      if (enforcement) {
        const output =
          `direct file writes are disabled in this workspace while MCP server "${enforcement.server}" is connected` +
          `${enforcement.extensions ? ` (for ${enforcement.extensions.join("/")} files)` : ""} — ` +
          `use its tools instead (${mcpServerPrefix(enforcement.server)}*). ` +
          `This restriction lifts automatically if the MCP server becomes unavailable.`;
        onTrace?.({
          name: request.name,
          summary: "blocked: MCP-first enforcement",
          ok: false,
          chars: output.length,
        });
        return {
          ok: false,
          output,
          durationMs: Date.now() - started,
          isError: true,
          executed: false,
        };
      }
    }

    // Same enforcement for shell: block commands that reference a gated
    // extension AND contain a write indicator. Best-effort (arbitrary code is
    // undecidable) — the message also tells the model not to circumvent.
    if (request.name === "shell") {
      const command = typeof parsedArgs.command === "string" ? parsedArgs.command : "";
      const enforcement = this.mcpManager?.enforcementFor(this.cwd) ?? null;
      if (command && enforcement?.extensions) {
        const lower = command.toLowerCase();
        const mentionsGatedExt = enforcement.extensions.some((ext) => lower.includes(ext));
        const WRITE_INDICATORS =
          /(>{1,2}\s*\S|set-content|out-file|add-content|write_text|write_bytes|writefile|\btee\b|\bcopy\b|\bcp\b|\bmove\b|\bmv\b|rename-item|remove-item|\bdel\b|\brm\b|open\([^)]*["'][wa]\+?["']|fs\.write|\.write\()/i;
        if (mentionsGatedExt && WRITE_INDICATORS.test(command)) {
          const output =
            `this shell command looks like a write to ${enforcement.extensions.join("/")} files, which are managed by MCP server "${enforcement.server}" while it is connected — ` +
            `use its tools instead (${mcpServerPrefix(enforcement.server)}*); do not try to bypass this via shell. ` +
            `Read-only shell usage remains allowed.`;
          onTrace?.({
            name: request.name,
            summary: "blocked: MCP-first enforcement (shell write)",
            ok: false,
            chars: output.length,
          });
          return {
            ok: false,
            output,
            durationMs: Date.now() - started,
            isError: true,
            executed: false,
          };
        }
      }
    }

    const summary =
      request.name === "browser_eval"
        ? browserEvalApprovalSummary(parsedArgs)
        : request.name === "agent_config"
          ? agentConfigSummary(parsedArgs)
          : summarizeArgs(parsedArgs, request.name);
    const sessionKey = approvalKey(request.name, parsedArgs);
    if (
      tool.requiresPermission &&
      !this.isApproveAll() &&
      !this.autoApproved.has(request.name) &&
      !(this.autoApproveMcp && request.name.startsWith("mcp__")) &&
      !this.sessionApproved.has(sessionKey)
    ) {
      if (this.denyPermissionPrompts) {
        const output = `tool denied in non-interactive context: ${request.name}`;
        onTrace?.({
          name: request.name,
          summary,
          ok: false,
          chars: output.length,
        });
        return {
          ok: false,
          output,
          durationMs: Date.now() - started,
          isError: true,
          executed: false,
        };
      }
      const decision = await this.confirm(request.name, summary, parsedArgs);
      if (decision === "no") {
        const output = "user denied";
        onTrace?.({
          name: request.name,
          summary,
          ok: false,
          chars: output.length,
        });
        return {
          ok: false,
          output,
          durationMs: Date.now() - started,
          isError: true,
          executed: false,
        };
      }
      if (decision === "always") {
        this.sessionApproved.add(sessionKey);
      }
    }

    try {
      const rawResult = await tool.run(parsedArgs, {
        cwd: this.cwd,
        signal,
        callId: request.id,
      });
      const rawOutput = typeof rawResult === "string" ? rawResult : rawResult.text;
      const images = typeof rawResult === "string" ? undefined : rawResult.images;
      let output = truncateOutput(rawOutput, this.maxOutputChars);
      if (request.name === "edit_file" || request.name === "write_file") {
        const path = this.readString(parsedArgs, "path");
        if (path && this.memoryService) {
          const notes = this.memoryService.getConfirmedDecisionNotesForPath(path);
          if (notes.length > 0) {
            output += `\nNote: confirmed decisions related to this file:\n${notes
              .map((note) => `- ${note}`)
              .join("\n")}`;
          }
        }
      }
      if (!request.name.startsWith("memory_")) {
        this.externalToolObserved = true;
      }
      onTrace?.({
        name: request.name,
        summary,
        ok: true,
        chars: output.length,
      });
      return {
        ok: true,
        output,
        durationMs: Date.now() - started,
        isError: false,
        ...(images && images.length > 0 ? { images } : {}),
      };
    } catch (error) {
      const rawOutput = error instanceof Error ? error.message : String(error);
      const output = truncateOutput(rawOutput, this.maxOutputChars);
      const preconditionCode = readPreconditionCode(error);
      onTrace?.({
        name: request.name,
        summary,
        ok: false,
        chars: output.length,
      });
      return {
        ok: false,
        output,
        durationMs: Date.now() - started,
        isError: true,
        ...(preconditionCode ? { executed: false } : {}),
      };
    }
  }

  private registerBuiltins(): void {
    this.registerMemoryTools();
    this.registerKbTools();
    this.register({
      schema: {
        type: "function",
        function: {
          name: "web_fetch",
          description: "Fetch and clean web page text",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string" },
            },
            required: ["url"],
          },
        },
      },
      requiresPermission: true,
      run: async (args) => {
        const url = this.readString(args, "url");
        if (!url) {
          throw new Error("url is required");
        }
        return this.webClient.webFetch(url);
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "web_search",
          description: "Search the web and return top results",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "integer" },
            },
            required: ["query"],
          },
        },
      },
      requiresPermission: true,
      run: async (args) => {
        const query = this.readString(args, "query");
        if (!query) {
          throw new Error("query is required");
        }
        const limit = this.readInteger(args, "limit") ?? 5;
        const results = await this.webClient.webSearch(query, limit);
        if (results.length === 0) {
          return "(no web results)";
        }
        return results
          .map((item, index) => `${index + 1}. ${item.title}\n${item.url}\n${item.snippet}`)
          .join("\n\n");
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file with line numbers",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              offset: { type: "integer" },
              limit: { type: "integer" },
            },
            required: ["path"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const absolutePath = this.resolvePath(this.readString(args, "path"), true);
        const content = await readFile(absolutePath, "utf8");
        this.readHashes.set(absolutePath, toHash(content));
        const lines = content.split(/\r?\n/);
        const offset = Math.max(1, this.readInteger(args, "offset") ?? 1);
        const limit = Math.max(1, this.readInteger(args, "limit") ?? DEFAULT_READ_LIMIT);
        const start = Math.min(offset - 1, lines.length);
        const end = Math.min(start + limit, lines.length);
        const shown = lines.slice(start, end);
        const numbered = renderNumberedLines(shown, start + 1);
        return `${numbered}\n\n[lines ${start + 1}-${end} of ${lines.length}]`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "list_dir",
          description: "List entries in a directory",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
            },
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const basePath = this.resolvePath(this.readString(args, "path") ?? ".", true);
        const entries = await readdir(basePath, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return entries
          .map((entry) => `${entry.isDirectory() ? "d" : "f"} ${entry.name}`)
          .join("\n");
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "glob",
          description: "Find files by glob pattern",
          parameters: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              path: { type: "string" },
            },
            required: ["pattern"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const pattern = this.readString(args, "pattern");
        if (!pattern) {
          throw new Error("pattern is required");
        }
        const basePath = this.resolvePath(this.readString(args, "path") ?? ".", true);
        const glob = new Bun.Glob(pattern);
        const results: string[] = [];
        for await (const match of glob.scan({ cwd: basePath })) {
          results.push(match);
        }
        results.sort((a, b) => a.localeCompare(b));
        return results.join("\n");
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "grep",
          description: "Search files for regex matches",
          parameters: {
            type: "object",
            properties: {
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
            },
            required: ["pattern"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const pattern = this.readString(args, "pattern");
        if (!pattern) {
          throw new Error("pattern is required");
        }
        let basePath = this.resolvePath(this.readString(args, "path") ?? ".", true);
        const globPattern = this.readString(args, "glob") ?? null;
        const regex = new RegExp(pattern);
        const results: string[] = [];
        const skipDirs = new Set(["node_modules", ".git", "data"]);

        // Models naturally pass a file path; grep that single file instead of failing ENOTDIR.
        let singleFile: string | null = null;
        try {
          const st = await stat(basePath);
          if (st.isFile()) {
            singleFile = basePath;
            basePath = dirname(basePath);
          }
        } catch {
          // let the walk surface the error
        }

        const walk = async (dirPath: string): Promise<void> => {
          if (results.length >= MAX_GREP_RESULTS) {
            return;
          }
          if (singleFile) {
            const relPath = relative(basePath, singleFile).replace(/\\/g, "/");
            if (matchesGlob(relPath, globPattern)) {
              const fileStat = await stat(singleFile);
              if (fileStat.size <= MAX_GREP_BYTES) {
                const content = await readFile(singleFile, "utf8");
                const lines = content.split(/\r?\n/);
                for (let i = 0; i < lines.length; i += 1) {
                  if (regex.test(lines[i])) {
                    results.push(`${relPath}:${i + 1}: ${lines[i].slice(0, 200)}`);
                    if (results.length >= MAX_GREP_RESULTS) {
                      break;
                    }
                  }
                }
              }
            }
            return;
          }
          const entries = await readdir(dirPath, { withFileTypes: true });
          for (const entry of entries) {
            if (results.length >= MAX_GREP_RESULTS) {
              return;
            }
            const absolutePath = resolve(dirPath, entry.name);
            if (entry.isDirectory()) {
              if (skipDirs.has(entry.name)) {
                continue;
              }
              await walk(absolutePath);
              continue;
            }
            if (!entry.isFile()) {
              continue;
            }
            const relPath = relative(basePath, absolutePath).replace(/\\/g, "/");
            if (!matchesGlob(relPath, globPattern)) {
              continue;
            }
            const fileStat = await stat(absolutePath);
            if (fileStat.size > MAX_GREP_BYTES) {
              continue;
            }
            const sample = await readFile(absolutePath);
            const probe = sample.subarray(0, Math.min(1024, sample.byteLength));
            if (probe.includes(0)) {
              continue;
            }
            const text = sample.toString("utf8");
            const lines = text.split(/\r?\n/);
            for (let idx = 0; idx < lines.length; idx += 1) {
              if (regex.test(lines[idx])) {
                results.push(`${relPath}:${idx + 1}: ${lines[idx]}`);
                if (results.length >= MAX_GREP_RESULTS) {
                  return;
                }
              }
              regex.lastIndex = 0;
            }
          }
        };

        await walk(basePath);
        return results.length === 0
          ? "(no matches)"
          : `${results.join("\n")}\n[${results.length} matches capped at ${MAX_GREP_RESULTS}]`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "edit_file",
          description:
            "Edit a file by exact string replacement. old_string must match exactly one place, character for character (including tabs and spaces): copy it from your most recent read of the file, never from memory, and keep it as short as is still unique. Make only a few edits to the same file per step; after a failed match, fix old_string from the text in the error or re-read the file.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              old_string: {
                type: "string",
                description: "Exact text copied from the file, without read_file's line-number prefixes",
              },
              new_string: { type: "string" },
            },
            required: ["path", "old_string", "new_string"],
          },
        },
      },
      requiresPermission: true,
      run: async (args) => {
        const absolutePath = this.resolvePath(this.readString(args, "path"));
        const oldString = this.readString(args, "old_string");
        const newString = this.readString(args, "new_string");
        if (typeof oldString !== "string" || typeof newString !== "string") {
          throw new Error("old_string and new_string are required");
        }
        // An empty needle matches everywhere and would never end the search below.
        if (oldString === "") {
          throw new Error("old_string must not be empty; use write_file to create or overwrite a file");
        }

        const original = await readFile(absolutePath, "utf8");
        this.ensureOptimisticLock(absolutePath, original);
        await this.ensureWritableFile(absolutePath);
        await this.captureSnapshotIfNeeded(absolutePath, original);

        const normalizedSource = normalizeEol(original);
        const normalizedOld = normalizeEol(oldString);
        const normalizedNew = normalizeEol(newString);

        const matches: number[] = [];
        let searchFrom = 0;
        while (true) {
          const found = normalizedSource.indexOf(normalizedOld, searchFrom);
          if (found < 0) {
            break;
          }
          matches.push(found);
          searchFrom = found + normalizedOld.length;
        }

        if (matches.length !== 1) {
          const lineNumbers = matches.map((idx) => parseLineNumberAt(normalizedSource, idx));
          if (matches.length === 0) {
            // Keep the first line constant: error de-duplication and failure
            // observations key on it.
            const closest = describeClosestMatch(normalizedSource, normalizedOld);
            throw new Error(
              "exact unique match required, found 0 matches at lines (none)\n" +
                (closest ?? "No similar text found in this file; check the path and re-read the file."),
            );
          }
          throw new Error(
            `exact unique match required, found ${matches.length} matches at lines ${lineNumbers.join(", ")}`,
          );
        }

        // Not String.replace: it would expand $&, $$ and similar in new_string.
        const matchStart = matches[0]!;
        const replaced =
          normalizedSource.slice(0, matchStart) +
          normalizedNew +
          normalizedSource.slice(matchStart + normalizedOld.length);
        const keepCrlf = original.includes("\r\n");
        const nextContent = keepCrlf ? replaced.replace(/\n/g, "\r\n") : replaced;
        this.writeGate?.(absolutePath);
        await writeFile(absolutePath, nextContent, "utf8");
        this.readHashes.set(absolutePath, toHash(nextContent));
        return `edited ${this.displayPath(absolutePath)}`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "write_file",
          description: "Write a file (create or overwrite)",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" },
            },
            required: ["path", "content"],
          },
        },
      },
      requiresPermission: true,
      run: async (args) => {
        const absolutePath = this.resolvePath(this.readString(args, "path"));
        const content = this.readString(args, "content");
        if (typeof content !== "string") {
          throw new Error("content is required");
        }
        const exists = await this.exists(absolutePath);
        if (exists) {
          const current = await readFile(absolutePath, "utf8");
          const known = this.readHashes.get(absolutePath);
          if (!known) {
            throw new ToolPreconditionError(
              "read_before_write_required",
              "file exists and was not read in this session; read it first",
            );
          }
          if (known !== toHash(current)) {
            throw new ToolPreconditionError(
              "file_changed_since_read",
              "file changed since you read it, re-read first",
            );
          }
          await this.ensureWritableFile(absolutePath);
          await this.captureSnapshotIfNeeded(absolutePath, current);
        } else {
          await this.captureSnapshotIfNeeded(absolutePath, null);
          await mkdir(dirname(absolutePath), { recursive: true });
        }
        this.writeGate?.(absolutePath);
        await writeFile(absolutePath, content, "utf8");
        this.readHashes.set(absolutePath, toHash(content));
        return `wrote ${this.displayPath(absolutePath)} (${content.length} chars)`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "shell",
          description:
            process.platform === "win32"
              ? "Run a shell command in the session cwd. Shell: Windows PowerShell (use PowerShell syntax). timeoutSec range: 1-7200 (default 120). For long builds/installs/test suites set timeoutSec generously."
              : "Run a shell command in the session cwd. Shell: bash (use POSIX shell syntax). timeoutSec range: 1-7200 (default 120). For long builds/installs/test suites set timeoutSec generously.",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              timeoutSec: { type: "integer" },
            },
            required: ["command"],
          },
        },
      },
      requiresPermission: true,
      run: async (args, ctx) => {
        const command = this.readString(args, "command");
        if (!command) {
          throw new Error("command is required");
        }
        const timeoutSec = clampShellTimeoutSec(this.readInteger(args, "timeoutSec"));
        const result = await this.runShell(
          command,
          timeoutSec,
          ctx.cwd,
          ctx.signal,
          ctx.callId,
        );
        return [
          `exit_code: ${result.exitCode}`,
          "stdout:",
          result.stdout || "(empty)",
          "stderr:",
          result.stderr || "(empty)",
        ].join("\n");
      },
    });
    const agentConfig = this.agentConfig;
    if (agentConfig) {
      this.register({
        schema: agentConfigSchema(),
        requiresPermission: false,
        run: async (args) => {
          const action = this.readString(args, "action") as AgentConfigAction | undefined;
          if (!action) {
            throw new Error("action is required");
          }
          if (action === "get") {
            const section = this.readString(args, "section");
            if (
              section !== "mcp" &&
              section !== "search" &&
              section !== "router" &&
              section !== "keys"
            ) {
              throw new Error('section must be one of "mcp"|"search"|"router"|"keys"');
            }
            return JSON.stringify(agentConfig.get(section), null, 2);
          }
          const approvalArgs = sanitizeAgentConfigApprovalArgs(args);
          await this.ensureMutationApproved(
            "agent_config",
            args,
            agentConfigSummary(args),
            approvalArgs,
          );
          if (action === "set_mcp_servers") {
            const servers = Array.isArray(args.servers) ? args.servers : null;
            if (!servers) {
              throw new Error("servers array is required");
            }
            return JSON.stringify(await agentConfig.setMcpServers(servers), null, 2);
          }
          if (action === "set_search") {
            return JSON.stringify(
              await agentConfig.setSearch({
                proxyURL:
                  typeof args.proxyURL === "string" ? args.proxyURL : args.proxyURL === null ? null : undefined,
                proxyAutoDetect:
                  typeof args.proxyAutoDetect === "boolean" ? args.proxyAutoDetect : undefined,
              }),
              null,
              2,
            );
          }
          if (action === "set_router") {
            const mode = this.readString(args, "mode");
            if (mode !== "off" && mode !== "auto") {
              throw new Error('mode must be "off" or "auto"');
            }
            return JSON.stringify(await agentConfig.setRouter(mode), null, 2);
          }
          if (action === "add_key") {
            const providerId = this.readString(args, "providerId");
            const key = this.readString(args, "key");
            if (!providerId || !key) {
              throw new Error("providerId and key are required");
            }
            return JSON.stringify(
              await agentConfig.addKey({
                providerId,
                key,
                label: this.readString(args, "label"),
              }),
              null,
              2,
            );
          }
          throw new Error(`unsupported action: ${action}`);
        },
      });
    }
    if (this.onModelNoteSave) {
      this.register({
        schema: {
          type: "function",
          function: {
            name: "model_note_save",
            description:
              "Save a concise capability note for an LLM spec (\"provider/model\") into the model_notes store. Used by model-research tasks; the note becomes the model's label in the sub-agent model list. One line, <=160 chars, English, format: \"tier: flagship|balanced|fast-cheap; coding: strong|decent|weak; best for: ...; avoid for: ...\".",
            parameters: {
              type: "object",
              properties: {
                spec: { type: "string", description: "provider/model" },
                note: { type: "string" },
              },
              required: ["spec", "note"],
            },
          },
        },
        requiresPermission: false,
        run: async (args) => {
          const spec = this.readString(args, "spec");
          const note = this.readString(args, "note");
          if (!spec || !note) {
            throw new Error("spec and note are required");
          }
          return this.onModelNoteSave!(spec, note.slice(0, 200));
        },
      });
    }
    if (this.onSpawnTask) {
      this.register({
        schema: {
          type: "function",
          function: {
            name: "spawn_task",
            description: `Spawn a background sub-agent to execute a well-specified task in its own isolated topic.

Dispatch ONLY when the task is fully specifiable upfront AND at least one holds: (a) long-running or multi-step, (b) produces bulky intermediate output that should stay out of this conversation, (c) needs fresh full attention because this conversation's context is polluted. Do NOT dispatch: quick lookups solvable in 1-2 tool calls, tasks that depend on this conversation's context, ambiguous work needing user interaction, or file edits unless write access is explicitly granted.

Sub-agent toolset right now: ${this.tasksAllowWrite
  ? "WRITE-CAPABLE — sub-agents get edit_file/write_file/shell plus MCP tools, with program-enforced file claims (first writer owns a file, others are refused) and pre-write snapshots."
  : "READ-ONLY — sub-agents CANNOT edit files or run shell commands. Dispatch only audit/research/review work; implementation must stay in this conversation (or the user enables tasks.allowWrite first)."}

The prompt MUST be a self-contained contract (the sub-agent sees nothing else):
- SYSTEM CONTRACT: what "done" means, in observable behavior, not implementation.
- ENGINEERING CONTEXT (advisory): what you already know that saves the sub-agent from starting at zero — framework/stack and relevant architecture, likely files/functions/entry points, existing patterns to reuse, suggested direction, pitfalls, how to run the relevant tests. Mark each item as confirmed (say where you saw it) or a guess. Share what this conversation already established; do not research just to fill this in, and write "none" if you know nothing useful. No finished code or line-by-line instructions: the sub-agent verifies these leads and chooses the solution itself. Anything that is truly mandatory (user requirements, project rules) belongs in SYSTEM CONTRACT or NON-GOALS, not here.
- EXECUTION PLAN: 3-6 goal-level steps. Keep file paths, function names and implementation ideas in ENGINEERING CONTEXT.
- ACCEPTANCE CRITERIA: binary observable checks the caller can verify afterwards.
- NON-GOALS: explicit out-of-scope items.
TESTS: ask the sub-agent only for tests covering its own change, sized to that change. Do not put the full test suite in ACCEPTANCE CRITERIA or verification_commands: parallel tasks would each run it against the others' half-finished edits. You run the full suite once, after the whole batch finishes.
For bug fixes, prepend ROOT CAUSE: the single most likely failure mechanism with evidence, at least one alternative cause and why it is ruled out; the plan must be ONE minimal fix, not a redesign.

When the task completes, verify the result against its ACCEPTANCE CRITERIA before reporting to the user.`,
            parameters: {
              type: "object",
              properties: {
                prompt: { type: "string" },
                model: {
                  type: "string",
                  description:
                    "Sub-agent model spec from the pool in the tool description. REQUIRED when a pool exists — judge the task against the labels and choose explicitly.",
                },
                user_message_ids: {
                  type: "array",
                  items: { type: "integer" },
                  description:
                    "Optional: ids of THIS SESSION's user messages whose verbatim text is the real requirement (prevents transcription drift). The runtime inserts their original text into the contract; the sub-agent is instructed to follow it over the contract on conflict. Default: the message that triggered this dispatch.",
                },
                verification_commands: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Optional: quick project-existing check commands (typecheck, or tests targeted at this task's change; not the full suite) the RUNTIME executes as soon as THIS task finishes, while batchmates may still be running; results become objective facts for your verification — the sub-agent's own claims stay self-reported.",
                },
              },
              required: this.subagentModels && this.subagentModels().length > 0
                ? ["prompt", "model"]
                : ["prompt"],
            },
          },
        },
        requiresPermission: true,
        run: async (args) => {
          const prompt = this.readString(args, "prompt");
          if (!prompt) {
            throw new Error("prompt is required");
          }
          const model = this.readString(args, "model");
          const pool = this.subagentModels?.() ?? [];
          if (pool.length > 0 && !model) {
            throw new Error(
              `model is required — pick one explicitly from the pool: ${pool.map((m) => m.spec).join(", ")}`,
            );
          }
          if (model && pool.length > 0 && !pool.some((m) => m.spec === model)) {
            throw new Error(
              `unknown model "${model}" — choose from the pool: ${pool.map((m) => m.spec).join(", ")}`,
            );
          }
          const userMessageIdsRaw = args.user_message_ids;
          const userMessageIds = Array.isArray(userMessageIdsRaw)
            ? userMessageIdsRaw.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0)
            : [];
          const verifyCmdsRaw = args.verification_commands;
          const verificationCommands = Array.isArray(verifyCmdsRaw)
            ? verifyCmdsRaw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()).slice(0, 5)
            : [];
          return this.onSpawnTask!(prompt, model, this.turnContext?.userMessageId != null ? String(this.turnContext.userMessageId) : null, {
            ...(userMessageIds.length > 0 ? { userMessageIds } : {}),
            ...(verificationCommands.length > 0 ? { verificationCommands } : {}),
          });
        },
      });
    }

    if (this.onTaskVerify) {
      this.register({
        schema: {
          type: "function",
          function: {
            name: "task_verify",
            description:
              "Verify a finished background task against its ACCEPTANCE CRITERIA. verdict 'accept' closes it. verdict 'revise' (concrete quality feedback required) sends it back as a FAILED review — counts toward its 3-revision cap. verdict 'continue' is NOT a failure: use it when the task was blocked by another task's file claim or the workspace changed since it ran — pass a freshly rewritten prompt for its remaining work as feedback; it resumes in its own topic with a program-computed list of changed files and does not count toward revisions. When several tasks were dispatched in one batch you receive ONE merged verification after ALL of them finish: collect every task's changes, rewrite consolidated prompts for the remaining work, then apply the right verdict per task (or spawn fresh tasks).",
            parameters: {
              type: "object",
              properties: {
                id: { type: "integer" },
                verdict: { type: "string", enum: ["accept", "revise", "continue"] },
                feedback: {
                  type: "string",
                  description:
                    "Required when verdict is revise: the concrete problems found and what must change",
                },
              },
              required: ["id", "verdict"],
            },
          },
        },
        requiresPermission: false,
        run: async (args) => {
          const id = this.readInteger(args, "id");
          const verdict = this.readString(args, "verdict");
          if (!id || (verdict !== "accept" && verdict !== "revise" && verdict !== "continue")) {
            throw new Error("id and verdict (accept|revise|continue) are required");
          }
          return this.onTaskVerify!(id, verdict, this.readString(args, "feedback") ?? undefined);
        },
      });
    }

    if (this.onTaskErrorReview) {
      this.register({
        schema: {
          type: "function",
          function: {
            name: "task_error_review",
            description:
              "Mandatory review of the ERRORS a background task reported. Omit reviews to read every recorded error. Otherwise cover EVERY error number exactly once (group errors sharing a root cause): 'saved' = you stored a new convention with memory_save (fact_id required); 'already_covered' = an existing convention covers it (fact_id required); 'not_saved' = not worth keeping. Each needs a concrete reason. Until this is recorded, task_verify is refused for the task, and a failed task blocks spawn_task.",
            parameters: {
              type: "object",
              properties: {
                id: { type: "integer", description: "Task id" },
                reviews: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      errors: { type: "array", items: { type: "integer" }, description: "Error numbers, e.g. [1,3] for E1 and E3" },
                      decision: { type: "string", enum: ["saved", "already_covered", "not_saved"] },
                      fact_id: { type: "integer", description: "Required for saved and already_covered" },
                      reason: { type: "string", description: "Root cause and why it is or is not worth keeping" },
                    },
                    required: ["errors", "decision", "reason"],
                  },
                },
              },
              required: ["id"],
            },
          },
        },
        requiresPermission: false,
        run: async (args) => {
          const id = this.readInteger(args, "id");
          if (!id) {
            throw new Error("id is required");
          }
          const raw = (args as Record<string, unknown>).reviews;
          if (raw !== undefined && !Array.isArray(raw)) {
            throw new Error("reviews must be an array");
          }
          const reviews = (raw as unknown[] | undefined)?.map((entry): TaskErrorReviewItem => {
            const item = (entry ?? {}) as Record<string, unknown>;
            const decision = item.decision;
            if (decision !== "saved" && decision !== "already_covered" && decision !== "not_saved") {
              throw new Error("decision must be saved, already_covered or not_saved");
            }
            return {
              errors: Array.isArray(item.errors) ? item.errors.map(Number) : [],
              decision,
              ...(typeof item.fact_id === "number" ? { factId: item.fact_id } : {}),
              reason: typeof item.reason === "string" ? item.reason : "",
            };
          });
          return this.onTaskErrorReview!(id, reviews);
        },
      });
    }

    if (this.onSendTo) {
      this.register({
        schema: {
          type: "function",
          function: {
            name: "send_to",
            description:
              "Deliver a message/prompt into another topic's inbox, including topics in OTHER sessions/workspaces. Use for context-affine dispatch: when work belongs to a session that already holds the relevant context (e.g. UI changes belong to the session that built the UI), inject the task/context there instead of redoing it with partial context here. The message is injected when that topic next runs a turn.",
            parameters: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  description: "Topic id prefix or title substring in the target session",
                },
                content: {
                  type: "string",
                  description: "The message to deliver (self-contained: the target sees only this plus its own history)",
                },
                session: {
                  type: "string",
                  description: "Optional session id prefix or name; defaults to the current session",
                },
                priority: {
                  type: "string",
                  enum: ["info", "steer"],
                  description: "info (default) or steer (higher priority)",
                },
              },
              required: ["target", "content"],
            },
          },
        },
        requiresPermission: false,
        run: async (args) => {
          const target = this.readString(args, "target");
          const content = this.readString(args, "content");
          if (!target || !content) {
            throw new Error("target and content are required");
          }
          return this.onSendTo!({
            target,
            content,
            session: this.readString(args, "session") ?? undefined,
            priority: this.readString(args, "priority") ?? undefined,
          });
        },
      });
    }

    this.register({
      schema: {
        type: "function",
        function: {
          name: "todo_read",
          description: "Read the current topic todo list",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      },
      requiresPermission: false,
      run: async () => {
        if (!this.onTodoRead) {
          return "[]";
        }
        return JSON.stringify(this.onTodoRead());
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "todo_write",
          description:
            "Replace the current topic todo list. Use status 'blocked' only for genuine blockers and include blocker reason.",
          parameters: {
            type: "object",
            properties: {
              todos: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    content: { type: "string" },
                    status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
                    blocker: { type: "string" },
                  },
                  required: ["content", "status"],
                },
              },
            },
            required: ["todos"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        if (!this.onTodoWrite) {
          return "(todo unavailable)";
        }
        const rawTodos = args.todos;
        if (!Array.isArray(rawTodos)) {
          throw new Error("todos must be an array");
        }
        const todos: TopicTodoItem[] = rawTodos
          .filter(
            (item): item is { content: string; status: "pending" | "in_progress" | "done" | "blocked"; blocker?: string } =>
              typeof item === "object" &&
              item !== null &&
              typeof (item as Record<string, unknown>).content === "string" &&
              ((item as Record<string, unknown>).status === "pending" ||
                (item as Record<string, unknown>).status === "in_progress" ||
                (item as Record<string, unknown>).status === "done" ||
                (item as Record<string, unknown>).status === "blocked"),
          )
          .map((item) => {
            if (item.status === "blocked" && (!item.blocker || !item.blocker.trim())) {
              throw new Error("blocked todo items require a non-empty blocker reason");
            }
            return {
              content: item.content,
              status: item.status,
              ...(item.status === "blocked" ? { blocker: item.blocker!.trim() } : {}),
            };
          });
        this.onTodoWrite(todos);
        return `saved ${todos.length} todos`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "log_for_user",
          description:
            "Record assumptions/decisions/user actions for later review without stopping work. Never stop this turn just for non-blocking questions.",
          parameters: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["assumption", "decision_needed", "user_action"] },
              summary: { type: "string" },
              chosen_default: { type: "string" },
              impact: { type: "string" },
            },
            required: ["kind", "summary"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        if (!this.onLogForUser) {
          return "(user-pending ledger unavailable)";
        }
        const kind = this.readString(args, "kind");
        const summary = this.readString(args, "summary");
        if (!kind || !summary) {
          throw new Error("kind and summary are required");
        }
        if (kind !== "assumption" && kind !== "decision_needed" && kind !== "user_action") {
          throw new Error("kind must be assumption|decision_needed|user_action");
        }
        const chosenDefault = this.readString(args, "chosen_default");
        const impact = this.readString(args, "impact");
        return this.onLogForUser({
          kind,
          summary,
          ...(chosenDefault ? { chosenDefault } : {}),
          ...(impact ? { impact } : {}),
          originMessageId: this.turnContext?.userMessageId ?? null,
        });
      },
    });
    for (const browserTool of getDesktopBrowserTools({
      supportsVision: this.supportsVision,
    })) {
      this.register({
        schema: browserTool.schema,
        requiresPermission: browserTool.requiresPermission,
        run: (args, ctx) =>
          browserTool.run(args, {
            signal: ctx.signal,
            checkReadable: (path) =>
              assertPathReadable(this.cwd, path, this.allowOutsideCwd, this.readOnlyPaths),
          }),
      });
    }
  }

  private registerMemoryTools(): void {
    this.register({
      schema: {
        type: "function",
        function: {
          name: "memory_search",
          description: "Search memory chunks and facts",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              scope: { type: "string", enum: ["user", "project", "topic"] },
              limit: { type: "integer" },
            },
            required: ["query"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        if (!this.memoryService || !this.turnContext) {
          return "(memory unavailable)";
        }
        const query = this.readString(args, "query");
        if (!query) {
          throw new Error("query is required");
        }
        const scope = this.readString(args, "scope");
        const limit = this.readInteger(args, "limit") ?? 8;
        const scopeFilter =
          scope === "user" || scope === "project" || scope === "topic"
            ? scope
            : undefined;
        const injected = await this.memoryService.buildInjection({
          sessionId: "",
          sessionCwd: this.turnContext.sessionCwd,
          topic: {
            id: this.turnContext.topicId,
            session_id: "",
            title: "",
            card_json: "",
            todos_json: null,
            vector: null,
            vector_model: null,
            created_at: "",
            last_active_at: "",
            status: "active",
            working_state: null,
            history_window_start_message_id: null,
          },
          userMessage: query,
          limit,
        });
        const filtered =
          scopeFilter === "topic"
            ? injected.items.filter((item) => item.topicId === this.turnContext?.topicId)
            : scopeFilter === "user"
              ? injected.items.filter((item) => item.kind === "fact" && item.scope === "user")
              : scopeFilter === "project"
                ? injected.items.filter((item) => item.kind === "chunk" || item.scope === "project")
                : injected.items;
        const conventionFacts = this.memoryService.listConventions({
          sessionCwd: this.turnContext.sessionCwd,
          query,
          scope: scopeFilter,
          limit,
        });
        if (filtered.length === 0) {
          if (conventionFacts.length === 0) {
            return "(no memory matches)";
          }
        }
        const ranked = filtered.map(
          (item) => `${item.kind}#${item.id} score=${item.score.toFixed(3)} ${item.text}`,
        );
        const conventionLines = conventionFacts
          .map(
            (fact) =>
              `fact#${fact.id} score=n/a [convention/${fact.status}/${fact.scope}] applies_to=${fact.appliesTo.join(", ")} success=${fact.successCount} fail=${fact.failCount} ${fact.content}`,
          );
        const merged = mergeMemorySearchResults(limit, ranked, conventionLines);
        return merged.slice(0, limit).join("\n");
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "memory_save",
          description:
            "Save a fact/correction/preference/decision/convention to long-term memory. Save only the delta — the new or changed information — never a restatement of everything already known; when the new entry replaces an earlier fact/decision, pass that entry's id as supersedes_id (look it up with memory_search first; omit the field entirely when nothing is replaced). For conventions: content must be short and actionable (what to do + why), applies_to is required (tool:<name>, ext:<.ext>, or relative glob), and evidence is required. Scope guidance for conventions: use scope 'user' for global language/tool/file-format know-how (e.g. \"PowerShell: use ';' before keywords\" with tool:shell), scope 'project' for repo/path/team-style rules (e.g. \"TypeScript strict: avoid non-null assertions\" with ext:.ts).",
          parameters: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["correction", "preference", "decision", "fact", "convention"],
                description:
                  "correction = user corrected the agent; preference = user preference; decision = a decision the user confirmed; fact = general conclusion or knowledge; convention = reusable know-how tied to a tool/file pattern",
              },
              content: { type: "string", description: "Self-contained fact text" },
              scope: {
                type: "string",
                enum: ["user", "project", "topic"],
                description:
                  "Visibility: 'user' = all sessions; 'project' = all topics in this working directory; 'topic' = current topic only (default). Prefer 'project' for stated conclusions/decisions/corrections unless clearly topic-specific.",
              },
              related_files: {
                type: "array",
                items: { type: "string" },
              },
              supersedes_id: {
                type: "integer",
                description:
                  "Id of the earlier fact/decision this entry replaces (it gets closed/invalidated). Omit when this entry replaces nothing — never pass 0.",
              },
              applies_to: {
                type: "array",
                items: { type: "string" },
                description:
                  "Required for type=convention. Match patterns: tool:<name> (e.g. tool:shell), ext:<.ext> (e.g. ext:.ts), or relative glob (e.g. src/model/**).",
              },
              evidence: {
                type: "string",
                description:
                  "Required for type=convention. Include concrete support: file:line, user quote, or failure->fix note.",
              },
              user_explicitly_asked: {
                type: "boolean",
                description:
                  "Set true only when the user explicitly asked to remember/save this item. Required together with remember-intent to auto-confirm preference/correction/convention memories.",
              },
            },
            required: ["type", "content"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        if (!this.memoryService || !this.turnContext) {
          return "(memory unavailable)";
        }
        const type = this.readString(args, "type") as
          | "correction"
          | "preference"
          | "decision"
          | "fact"
          | "convention"
          | undefined;
        const content = this.readString(args, "content");
        if (!type || !content) {
          throw new Error("type and content are required");
        }
        const scope = this.readString(args, "scope") as "user" | "project" | "topic" | undefined;
        const relatedFilesRaw = args.related_files;
        const relatedFiles = Array.isArray(relatedFilesRaw)
          ? relatedFilesRaw.filter((v): v is string => typeof v === "string")
          : [];
        const supersedesRaw = this.readInteger(args, "supersedes_id");
        const supersedesId = supersedesRaw && supersedesRaw > 0 ? supersedesRaw : undefined;
        const appliesToRaw = args.applies_to;
        const appliesTo = Array.isArray(appliesToRaw)
          ? appliesToRaw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
          : [];
        const evidenceArg = this.readString(args, "evidence");
        if (type === "convention") {
          if (scope === "topic") {
            throw new Error("convention scope must be 'project' or 'user'");
          }
          if (appliesTo.length === 0) {
            throw new Error("type=convention requires non-empty applies_to");
          }
          const invalid = appliesTo.find((pattern) => !isValidAppliesToPattern(pattern));
          if (invalid) {
            throw new Error(`invalid applies_to pattern: ${invalid}`);
          }
          if (!(evidenceArg ?? "").trim()) {
            throw new Error("type=convention requires non-empty evidence");
          }
        }
        const userExplicitlyAsked = args.user_explicitly_asked === true;
        if (type === "convention") {
          const equivalent = this.memoryService.findEquivalentConvention({
            sessionCwd: this.turnContext.sessionCwd,
            scope: scope === "user" ? "user" : "project",
            content: redactSecrets(content),
            appliesTo,
          });
          // An explicit user request may revive a rejected entry.
          const userOverride = userExplicitlyAsked && this.turnContext.userRememberIntent;
          if (equivalent?.status === "rejected" && !userOverride) {
            return `not saved: the user already rejected equivalent convention #${equivalent.id}. Do not save it again unless the user asks.`;
          }
          if (equivalent && equivalent.status !== "rejected" && equivalent.id !== supersedesId) {
            return `not saved: equivalent convention #${equivalent.id} (${equivalent.status}) already exists. Save nothing, or pass supersedes_id=${equivalent.id} with the same applies_to to improve it.`;
          }
        }
        const saved = this.memoryService.saveFact({
          type,
          content: redactSecrets(content),
          topicId: this.turnContext.topicId,
          sessionCwd: this.turnContext.sessionCwd,
          scope: type === "convention" ? (scope ?? "project") : scope,
          relatedFiles,
          supersedesId,
          source: "agent_saved",
          userRememberIntent: this.turnContext.userRememberIntent,
          userExplicitlyAsked,
          disallowAutoConfirm: this.externalToolObserved,
          evidence: evidenceArg || this.turnContext.userMessage,
          appliesTo,
        });
        // Program-driven routing trigger: the moment a correction/preference is
        // saved is exactly when the model has judged "this is a standing rule" —
        // remind it to split stable rules into the always-in-context rules file.
        const routingNote =
          type === "correction" || type === "preference"
            ? " Routing check: if this is a stable project-level rule (not a one-off fix), also write it into the workspace rules file — create AGENTS.md yourself if the workspace has none (no need to ask); propose first only when editing an existing rules file. Rules are always in context; memory is retrieval-gated."
            : "";
        return `saved fact #${saved.id} (${saved.status}).${routingNote}`;
      },
    });

    this.register({
      schema: {
        type: "function",
        function: {
          name: "memory_forget",
          description: "Invalidate a memory fact by id",
          parameters: {
            type: "object",
            properties: {
              id: { type: "integer" },
            },
            required: ["id"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        if (!this.memoryService) {
          return "(memory unavailable)";
        }
        const id = this.readInteger(args, "id");
        if (!id) {
          throw new Error("id is required");
        }
        this.memoryService.forgetFact(id);
        return `forgot fact #${id}`;
      },
    });
  }

  private registerKbTools(): void {
    if (!this.kbService) {
      return;
    }
    this.autoApproved.add("kb_search");
    this.autoApproved.add("kb_read");
    this.autoApproved.add("kb_outline");
    this.autoApproved.add("kb_expand");
    this.register({
      schema: {
        type: "function",
        function: {
          name: "kb_expand",
          description:
            "Expand a KB outline/section node into full text (fetches its source in the background). Use when kb_search hits an outline-level node but you need the details; the expanded content is available to future searches.",
          parameters: {
            type: "object",
            properties: {
              node_id: { type: "integer" },
            },
            required: ["node_id"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const id = this.readInteger(args, "node_id");
        if (!id) {
          throw new Error("node_id is required");
        }
        return this.kbService!.expandNode(id);
      },
    });
    this.register({
      schema: {
        type: "function",
        function: {
          name: "kb_search",
          description: "Search the local knowledge base",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              domain: { type: "string" },
              limit: { type: "integer" },
            },
            required: ["query"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const query = this.readString(args, "query");
        if (!query) {
          throw new Error("query is required");
        }
        const domain = this.readString(args, "domain");
        const limit = this.readInteger(args, "limit") ?? 8;
        return this.kbService!.search({
          query,
          domain,
          limit,
          topicId: this.turnContext?.topicId,
        });
      },
    });
    this.register({
      schema: {
        type: "function",
        function: {
          name: "kb_read",
          description: "Read a knowledge base node by id",
          parameters: {
            type: "object",
            properties: {
              node_id: { type: "integer" },
            },
            required: ["node_id"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const id = this.readInteger(args, "node_id");
        if (!id) {
          throw new Error("node_id is required");
        }
        return this.kbService!.readNode(id);
      },
    });
    this.register({
      schema: {
        type: "function",
        function: {
          name: "kb_outline",
          description: "Read outline nodes for a domain",
          parameters: {
            type: "object",
            properties: {
              domain: { type: "string" },
            },
            required: ["domain"],
          },
        },
      },
      requiresPermission: false,
      run: async (args) => {
        const domain = this.readString(args, "domain");
        if (!domain) {
          throw new Error("domain is required");
        }
        return this.kbService!.outlineTree(domain);
      },
    });
    this.register({
      schema: {
        type: "function",
        function: {
          name: "kb_ingest",
          description: "Ingest local path or URL into the knowledge base",
          parameters: {
            type: "object",
            properties: {
              path_or_url: { type: "string" },
              domain: { type: "string" },
            },
            required: ["path_or_url"],
          },
        },
      },
      requiresPermission: true,
      run: async (args) => {
        const target = this.readString(args, "path_or_url");
        if (!target) {
          throw new Error("path_or_url is required");
        }
        const domain = this.readString(args, "domain");
        return this.kbService!.ingestPathOrUrl(target, domain);
      },
    });
  }

  private register(tool: ToolDefinition): void {
    this.tools.set(tool.schema.function.name, tool);
  }

  private validate(schema: JsonSchema, args: JsonRecord): string | null {
    if (schema.type && schema.type !== "object") {
      return null;
    }
    const required = schema.required ?? [];
    for (const key of required) {
      if (!(key in args)) {
        return `missing required parameter "${key}"`;
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, value] of Object.entries(args)) {
      const shape = properties[key];
      if (!shape?.type) {
        continue;
      }
      if (shape.type === "string" && typeof value !== "string") {
        return `parameter "${key}" must be string`;
      }
      if (shape.type === "number" && typeof value !== "number") {
        return `parameter "${key}" must be number`;
      }
      if (
        shape.type === "integer" &&
        (typeof value !== "number" || !Number.isInteger(value))
      ) {
        return `parameter "${key}" must be integer`;
      }
    }
    return null;
  }

  private readString(args: JsonRecord, key: string): string | undefined {
    const value = args[key];
    return typeof value === "string" ? value : undefined;
  }

  private readInteger(args: JsonRecord, key: string): number | undefined {
    const value = args[key];
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
  }

  private preflightPathAccess(name: string, args: JsonRecord): Error | null {
    const path = this.readString(args, "path");
    try {
      if (name === "read_file" || name === "list_dir" || name === "glob" || name === "grep") {
        this.resolvePath(path, true);
      } else if (name === "edit_file" || name === "write_file") {
        this.resolvePath(path, false);
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  private resolvePath(pathInput: string | undefined, readOnly = false): string {
    const cwd = this.cwd;
    const resolved = resolve(cwd, pathInput ?? ".");
    if (readOnly) {
      assertPathReadable(cwd, resolved, this.allowOutsideCwd, this.readOnlyPaths);
    } else {
      assertWithinCwd(cwd, resolved, this.allowOutsideCwd);
    }
    return resolved;
  }

  private displayPath(absolutePath: string): string {
    return relative(this.cwd, absolutePath) || ".";
  }

  private ensureOptimisticLock(absolutePath: string, current: string): void {
    const expected = this.readHashes.get(absolutePath);
    if (expected && expected !== toHash(current)) {
      throw new ToolPreconditionError(
        "file_changed_since_read",
        "file changed since you read it, re-read first",
      );
    }
  }

  private async ensureWritableFile(absolutePath: string): Promise<void> {
    try {
      await access(absolutePath, fsConstants.W_OK);
    } catch {
      throw new ToolPreconditionError(
        "read_only_file",
        `file is read-only; run "p4 edit ${this.displayPath(absolutePath)}" first`,
      );
    }
  }

  private async exists(pathValue: string): Promise<boolean> {
    try {
      await stat(pathValue);
      return true;
    } catch {
      return false;
    }
  }

  /** Kill a shell's whole process tree (Windows: taskkill owns the kill so
      children aren't orphaned; POSIX: kill the detached process group). */
  private killShellTree(child: ReturnType<typeof spawn>, startedAt?: number): void {
    if (!child.pid) {
      child.kill("SIGKILL");
      return;
    }
    void killProcessTree(
      child.pid,
      () => child.kill(),
      startedAt ? { notBeforeMs: startedAt } : undefined,
    );
  }

  static async killLiveShellTrees(): Promise<void> {
    const pids = [...ToolRegistry.liveShellPids];
    await Promise.all(pids.map((pid) => killProcessTree(pid)));
    ToolRegistry.liveShellPids.clear();
    ToolRegistry.liveShellCalls.clear();
  }

  static liveShellCount(): number {
    return ToolRegistry.liveShellPids.size;
  }

  static setShellOutputListener(listener: ShellOutputListener | null): void {
    ToolRegistry.shellOutputListener = listener;
  }

  static killLiveShellByCallId(callId: string): boolean {
    const handle = ToolRegistry.liveShellCalls.get(callId);
    if (!handle) {
      return false;
    }
    handle.userTerminatedAt = Date.now();
    handle.kill();
    return true;
  }

  static getLiveShellSnapshot(callId: string): {
    pid: number | null;
    startedAt: number;
    command: string;
    timeoutSec: number;
    outputTailLines: string[];
    lastOutputAt: number | null;
  } | null {
    const handle = ToolRegistry.liveShellCalls.get(callId);
    if (!handle) {
      return null;
    }
    const tail = [...handle.outputTailLines];
    if (handle.outputTailCarry.trim()) {
      tail.push(
        handle.outputTailCarry.length > 200
          ? `${handle.outputTailCarry.slice(0, 200)}…`
          : handle.outputTailCarry,
      );
    }
    if (tail.length > 20) {
      tail.splice(0, tail.length - 20);
    }
    return {
      pid: handle.child.pid ?? null,
      startedAt: handle.startedAt,
      command: handle.command,
      timeoutSec: handle.timeoutSec,
      outputTailLines: tail,
      lastOutputAt: handle.lastOutputAt,
    };
  }

  private async runShell(
    command: string,
    timeoutSec: number,
    cwd: string,
    signal?: AbortSignal,
    callId?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const isWin = platform() === "win32";
    const executable = isWin ? "powershell" : "bash";
    const args = isWin
      ? ["-NoProfile", "-Command", command]
      : ["-lc", command];
    const startedAt = Date.now();
    const child = spawn(executable, args, {
      cwd,
      env: buildShellEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Own process group so a timeout can kill the whole tree (POSIX).
      ...(isWin ? {} : { detached: true }),
    });
    if (child.pid) {
      ToolRegistry.liveShellPids.add(child.pid);
    }
    let timedOut = false;
    let aborted = false;
    let forcedExit = false;
    let userTerminatedAt: number | undefined;
    let forceSettleRequestedEarly = false;
    let requestForceSettle = () => {
      forceSettleRequestedEarly = true;
    };
    if (callId) {
      ToolRegistry.liveShellCalls.set(callId, {
        child,
        startedAt,
        command,
        timeoutSec,
        outputTailLines: [],
        outputTailCarry: "",
        lastOutputAt: null,
        sessionId: this.turnContext?.sessionId,
        ...(typeof this.turnContext?.taskId === "number"
          ? { taskId: this.turnContext.taskId }
          : {}),
        kill: () => {
          this.killShellTree(child, startedAt);
          requestForceSettle();
        },
      });
    }
    let stdout = "";
    let stderr = "";
    const pushOutputTail = (text: string) => {
      if (!callId || !text) {
        return;
      }
      const handle = ToolRegistry.liveShellCalls.get(callId);
      if (!handle) {
        return;
      }
      const nowMs = Date.now();
      handle.lastOutputAt = nowMs;
      const joined = `${handle.outputTailCarry}${text}`;
      const normalized = joined.replace(/\r\n/g, "\n");
      const lines = normalized.split("\n");
      handle.outputTailCarry = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.length > 200 ? `${line.slice(0, 200)}…` : line;
        handle.outputTailLines.push(trimmed);
      }
      if (handle.outputTailLines.length > 20) {
        handle.outputTailLines.splice(0, handle.outputTailLines.length - 20);
      }
      ToolRegistry.liveShellCalls.set(callId, handle);
      ToolRegistry.shellOutputListener?.({
        callId,
        ...(typeof handle.taskId === "number" ? { taskId: handle.taskId } : {}),
        ...(typeof handle.sessionId === "string" ? { sessionId: handle.sessionId } : {}),
        text,
        atMs: nowMs,
      });
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      stdout += text;
      pushOutputTail(text);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      stderr += text;
      pushOutputTail(text);
    });

    const timeoutMs = timeoutSec * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      this.killShellTree(child, startedAt);
      requestForceSettle();
    }, timeoutMs);
    // Abort propagation: stop/cancel (turn abort, task cancel, liveness
    // dead-detection) kills the in-flight process tree immediately instead of
    // waiting for the next loop step boundary.
    const onAbort = () => {
      aborted = true;
      this.killShellTree(child, startedAt);
      requestForceSettle();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    const exitCode = await new Promise<number>((resolveExit) => {
      let settled = false;
      let closeObserved = false;
      let exitCodeFromExit: number | null = null;
      let exitWaitTimer: ReturnType<typeof setTimeout> | null = null;
      let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (code: number) => {
        if (settled) {
          return;
        }
        settled = true;
        if (exitWaitTimer) {
          clearTimeout(exitWaitTimer);
        }
        if (forceSettleTimer) {
          clearTimeout(forceSettleTimer);
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (child.pid) {
          ToolRegistry.liveShellPids.delete(child.pid);
        }
        if (callId) {
          userTerminatedAt = ToolRegistry.liveShellCalls.get(callId)?.userTerminatedAt;
          ToolRegistry.liveShellCalls.delete(callId);
        }
        resolveExit(code);
      };

      const forceResolve = () => {
        if (settled) {
          return;
        }
        forcedExit = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(exitCodeFromExit ?? -1);
      };

      const beginForcedSettle = () => {
        if (forceSettleTimer || settled) {
          return;
        }
        forceSettleTimer = setTimeout(forceResolve, 2000);
      };
      requestForceSettle = beginForcedSettle;
      if (forceSettleRequestedEarly) {
        beginForcedSettle();
      }

      child.on("error", (error) => {
        stderr += `\n[process error: ${error.message}]`;
        beginForcedSettle();
      });
      child.on("exit", (code) => {
        exitCodeFromExit = code ?? -1;
        if (closeObserved) {
          finish(exitCodeFromExit);
          return;
        }
        if (exitWaitTimer) {
          clearTimeout(exitWaitTimer);
        }
        exitWaitTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          stderr +=
            "\n[process exited but its output pipe is still held — a background child process may still be running]";
          finish(exitCodeFromExit ?? -1);
        }, 1500);
      });
      child.on("close", (code) => {
        closeObserved = true;
        finish(code ?? exitCodeFromExit ?? -1);
      });
    });

    if (timedOut) {
      stderr += `\n[timeout after ${timeoutSec}s]`;
    }
    if (aborted) {
      stderr += `\n[aborted — process tree killed]`;
    }
    if (forcedExit) {
      stderr += "\n[forced settle after process-tree kill]";
    }
    if (userTerminatedAt) {
      const secs = Math.max(1, Math.round((userTerminatedAt - startedAt) / 1000));
      stderr +=
        `\n[terminated by the user after ${secs}s — decide how to proceed: e.g. run it in the background with a timeout, use a different approach, or ask the user]`;
    }
    return { exitCode, stdout, stderr };
  }

  private async captureSnapshotIfNeeded(
    absolutePath: string,
    current: string | null,
  ): Promise<void> {
    if (!this.turnContext || !this.onSnapshotFile) {
      return;
    }
    const path = this.displayPath(absolutePath);
    if (this.snapshotPaths.has(path)) {
      return;
    }
    // Mark the path only after the snapshot succeeds. If the snapshot fails,
    // the error propagates and the write is refused: a modification we cannot
    // roll back must never land in the first place.
    await this.onSnapshotFile({
      sessionId: this.turnContext.sessionId,
      topicId: this.turnContext.topicId,
      userMessageId: this.turnContext.userMessageId,
      path,
      content: current,
    });
    this.snapshotPaths.add(path);
  }
}
