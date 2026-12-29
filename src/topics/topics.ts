import type { AgentStore, TopicCard, TopicRow } from "../store/db";
import { float32ToBlob } from "../store/vectors";
import type { ModelPort } from "../model/port";
import type { UnifiedSimilarityBackend } from "../embed/index";
import { extractFirstJsonObject, normalizeText, toHybridSearchText } from "../util/text";
import { redactSecrets } from "../util/redact";
import type { MemoryConfig } from "../config";

export function topicTitleFromMessage(message: string): string {
  const cleaned = normalizeText(message).replace(/^[#>\-*\s]+/, "");
  if (!cleaned) {
    return "new topic";
  }
  return cleaned.length > 40 ? `${cleaned.slice(0, 40)}...` : cleaned;
}

export function buildTopicRepresentationText(
  topic: TopicRow,
  card: TopicCard,
  recentMessages: Array<{ role: string; content: string }>,
): string {
  const lines: string[] = [];
  lines.push(`title: ${topic.title}`);
  if (card.summary) {
    lines.push(`summary: ${card.summary}`);
  }
  for (const msg of recentMessages) {
    lines.push(`${msg.role}: ${msg.content}`);
  }
  return lines.join("\n");
}

export type WorkingStateTurnInput = {
  answer: string;
  tools: Array<{ tool: string; argsSummary: string; ok: boolean }>;
  todos: Array<{ content: string; status: string; blocker?: string }>;
};
export type WorkingStateRefreshOutcome = "ok" | "failed" | "timeout" | "skipped" | "empty";
export type WaitForWorkingStateResult = "ready" | "failed" | "wait_timeout";

const WRITE_TOOL_PATTERN = /(edit_file|write_file|shell|script_create|script_patch|scene_save|write_text)/;
const WORKING_STATE_TIMEOUT_MS = 60_000;

/** Turn-end working_state refresh is worth an aux call only when the turn
    left open todos or touched files/commands — chat turns stay free. */
export function shouldRefreshWorkingState(input: WorkingStateTurnInput): boolean {
  const open = input.todos.some((t) => t.status === "pending" || t.status === "in_progress" || t.status === "blocked");
  return open || input.tools.some((t) => WRITE_TOOL_PATTERN.test(t.tool));
}

export function buildWorkingStatePrompt(
  previous: string,
  input: WorkingStateTurnInput,
  maxToolLines = 60,
): string {
  const tools = input.tools.slice(-maxToolLines).map(
    (t) => `- ${t.ok ? "ok" : "FAILED"} ${t.tool} ${t.argsSummary.slice(0, 240)}`,
  );
  const todos = input.todos.map(
    (t) => `- [${t.status}] ${t.content}${t.blocker ? ` (blocker: ${t.blocker})` : ""}`,
  );
  return [
    "Update the task working_state so the NEXT turn can resume WITHOUT re-verifying from scratch.",
    "Output plain text only (no JSON, no fences), <= 400 words, in the same language as the previous turn's answer.",
    "Must cover: current goal; files changed / commands run this turn (concrete paths); verification results (what passed / FAILED); latest commit hash if any; exact next step.",
    "Drop facts from the previous working_state that this turn superseded (e.g. old commit hashes, finished steps).",
    `Previous working_state:\n${previous || "(empty)"}`,
    `Open todos:\n${todos.join("\n") || "(none)"}`,
    `Tool calls this turn (oldest first${input.tools.length > maxToolLines ? `, last ${maxToolLines} of ${input.tools.length}` : ""}):\n${tools.join("\n") || "(none)"}`,
    `Final answer this turn:\n${input.answer.slice(0, 4000) || "(no final answer this turn)"}`,
  ].join("\n\n");
}

export function parseTopicCard(topic: TopicRow): TopicCard {
  try {
    const parsed = JSON.parse(topic.card_json) as Partial<TopicCard>;
    return {
      title: typeof parsed.title === "string" ? parsed.title : topic.title,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      titleLocked: parsed.titleLocked === true,
      decisions: Array.isArray(parsed.decisions)
        ? parsed.decisions.filter((v): v is string => typeof v === "string")
        : [],
      files: Array.isArray(parsed.files)
        ? parsed.files.filter((v): v is string => typeof v === "string")
        : [],
      todo: Array.isArray(parsed.todo)
        ? parsed.todo.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch {
    return {
      title: topic.title,
      summary: "",
      titleLocked: false,
      decisions: [],
      files: [],
      todo: [],
    };
  }
}

export type TopicTodoStatus = "pending" | "in_progress" | "done" | "blocked";

export interface TopicTodoItem {
  content: string;
  status: TopicTodoStatus;
  blocker?: string;
}

export function isOpenTodoStatus(status: string): boolean {
  return status === "pending" || status === "in_progress";
}

export function countOpenTodos(
  todos: Array<{ status: string }>,
): number {
  return todos.reduce((count, todo) => count + (isOpenTodoStatus(todo.status) ? 1 : 0), 0);
}

export function parseTopicTodos(topic: TopicRow): TopicTodoItem[] {
  try {
    const parsed = JSON.parse(topic.todos_json ?? "[]");
    if (!Array.isArray(parsed)) {
      return [];
    }
    const items = parsed
      .filter(
        (item): item is { content: string; status: TopicTodoStatus; blocker?: string } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>).content === "string" &&
          ((item as Record<string, unknown>).status === "pending" ||
            (item as Record<string, unknown>).status === "in_progress" ||
            (item as Record<string, unknown>).status === "done" ||
            (item as Record<string, unknown>).status === "blocked"),
      )
      .map((item) => ({
        content: item.content.trim(),
        status: item.status,
        ...(typeof item.blocker === "string" && item.blocker.trim()
          ? { blocker: item.blocker.trim() }
          : {}),
      }))
      .filter((item) => item.content.length > 0);
    // A fully-completed list is a finished round: treat it as empty for all
    // read paths (panel, injection, todo_read), including lists written
    // before the write-side auto-clear existed.
    if (items.length > 0 && items.every((item) => item.status === "done")) {
      return [];
    }
    return items;
  } catch {
    return [];
  }
}

interface TopicServiceOptions {
  store: AgentStore;
  similarity: UnifiedSimilarityBackend;
  model: ModelPort | null;
  /** Fallback when the aux model is unavailable (e.g. provider key missing) —
      compaction and card generation degrade to the main model instead of
      silently doing nothing. */
  fallbackModel?: ModelPort | null;
  memoryConfig: MemoryConfig;
  showWarnings?: (text: string) => void;
}

export class TopicService {
  private readonly store: AgentStore;
  private readonly similarity: UnifiedSimilarityBackend;
  private readonly model: ModelPort | null;
  private readonly memoryConfig: MemoryConfig;
  private readonly fallbackModel?: ModelPort | null;
  private readonly showWarnings?: (text: string) => void;
  private readonly compactionRunning = new Set<string>();
  private readonly pendingCompactionNotice = new Map<string, number>();

  constructor(options: TopicServiceOptions) {
    this.store = options.store;
    this.similarity = options.similarity;
    this.model = options.model;
    this.memoryConfig = options.memoryConfig;
    this.fallbackModel = options.fallbackModel;
    this.showWarnings = options.showWarnings;
  }

  createTopic(sessionId: string, seedMessage: string, forcedTitle?: string): TopicRow {
    const title = forcedTitle?.trim() || topicTitleFromMessage(seedMessage);
    return this.store.createTopic(sessionId, title);
  }

  async refreshTopicRepresentation(topicId: string): Promise<void> {
    const topic = this.store.getTopic(topicId);
    if (!topic) {
      return;
    }
    if (this.similarity.kind !== "vector") {
      return;
    }

    const recent = this.store.getTopicMessages(topicId, 8)
      .reverse()
      .map((m) => ({
        role: m.role === "user" && m.origin === "system" ? "system-notice" : m.role,
        content: m.content,
      }));
    const card = parseTopicCard(topic);
    const repText = buildTopicRepresentationText(topic, card, recent);
    const vector = await this.similarity.represent(repText);
    if (!(vector instanceof Float32Array)) {
      return;
    }
    this.store.updateTopicVector(
      topic.id,
      float32ToBlob(vector),
      this.similarity.name,
    );
  }

  private readonly cardRunning = new Set<string>();

  scheduleTopicCardUpdate(topicId: string): void {
    if (!this.resolveModel()?.available) {
      return;
    }
    if (this.cardRunning.has(topicId)) {
      return;
    }
    const messageCount = this.store.countTopicMessages(topicId);
    // Sparse milestones cover evolving titles; additionally, a topic still
    // carrying the default title retries on EVERY message (including the very
    // first user message, before the reply lands) until it gets a real name.
    const topic = this.store.getTopic(topicId);
    const isDefaultTitle = topic?.title === "New topic";
    const shouldUpdate =
      messageCount === 2 ||
      messageCount === 6 ||
      (messageCount >= 10 && messageCount % 10 === 0) ||
      (isDefaultTitle && messageCount >= 1);
    if (!shouldUpdate) {
      return;
    }
    this.cardRunning.add(topicId);
    void this.generateTopicCard(topicId)
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.showWarnings?.(`[warn] topic card update failed: ${message}`);
      })
      .finally(() => {
        this.cardRunning.delete(topicId);
      });
  }

  private readonly workingStateRunning = new Set<string>();
  private readonly workingStatePendingInput = new Map<string, WorkingStateTurnInput>();
  private readonly workingStateRefreshChains = new Map<string, Promise<void>>();
  private readonly workingStateGenerationByTopic = new Map<string, number>();
  private readonly workingStateLastOutcomeByTopic = new Map<string, WorkingStateRefreshOutcome>();

  /** Refresh working_state at turn end (not only at compaction) so a
      continuation turn reads current progress instead of a stale summary.
      Failure keeps the old state and only warns. */
  scheduleWorkingStateUpdate(topicId: string, input: WorkingStateTurnInput): void {
    if (!shouldRefreshWorkingState(input)) {
      return;
    }
    if (!this.resolveModel()?.available) {
      return;
    }
    // Compaction writes working_state too; let it win rather than race.
    if (this.compactionRunning.has(topicId)) {
      return;
    }
    if (this.workingStateRunning.has(topicId)) {
      this.workingStatePendingInput.set(topicId, input);
      return;
    }
    this.startWorkingStateRefreshChain(topicId, input);
  }

  async waitForWorkingState(topicId: string, timeoutMs: number): Promise<WaitForWorkingStateResult> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const chain = this.workingStateRefreshChains.get(topicId);
      if (!chain) {
        const status = this.workingStateLastOutcomeByTopic.get(topicId);
        this.workingStateLastOutcomeByTopic.delete(topicId);
        return status === "failed" || status === "timeout" || status === "empty"
          ? "failed"
          : "ready";
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return "wait_timeout";
      }
      const finished = await new Promise<boolean>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }, remaining);
        void chain.finally(() => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(true);
          }
        });
      });
      if (!finished) {
        return "wait_timeout";
      }
    }
  }

  hasPendingWorkingState(topicId: string): boolean {
    return this.workingStateRefreshChains.has(topicId);
  }

  private startWorkingStateRefreshChain(topicId: string, initialInput: WorkingStateTurnInput): void {
    const run = async (): Promise<void> => {
      this.workingStateRunning.add(topicId);
      let nextInput: WorkingStateTurnInput | null = initialInput;
      let lastOutcome: WorkingStateRefreshOutcome = "skipped";
      try {
        while (nextInput) {
          try {
            lastOutcome = await this.generateWorkingState(topicId, nextInput);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message === "working_state update timed out") {
              lastOutcome = "timeout";
              this.showWarnings?.("[warn] working_state update timed out");
            } else {
              lastOutcome = "failed";
              this.showWarnings?.(`[warn] working_state update failed: ${message}`);
            }
          }
          if (this.compactionRunning.has(topicId)) {
            this.workingStatePendingInput.delete(topicId);
            break;
          }
          nextInput = this.workingStatePendingInput.get(topicId) ?? null;
          this.workingStatePendingInput.delete(topicId);
        }
      } finally {
        this.workingStateLastOutcomeByTopic.set(topicId, lastOutcome);
        this.workingStateRunning.delete(topicId);
        this.workingStatePendingInput.delete(topicId);
        this.workingStateRefreshChains.delete(topicId);
      }
    };
    const chain = run();
    this.workingStateRefreshChains.set(topicId, chain);
  }

  private async generateWorkingState(
    topicId: string,
    input: WorkingStateTurnInput,
  ): Promise<"ok" | "skipped" | "empty"> {
    const topic = this.store.getTopic(topicId);
    if (!topic) {
      return "skipped";
    }
    const generation = (this.workingStateGenerationByTopic.get(topicId) ?? 0) + 1;
    this.workingStateGenerationByTopic.set(topicId, generation);
    const prompt = buildWorkingStatePrompt(topic.working_state ?? "", input);
    const model = this.resolveModel()!;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new Error("working_state update timed out"));
      }, WORKING_STATE_TIMEOUT_MS);
    });
    const result = await Promise.race([
      model.complete([{ role: "user", content: prompt }], controller ? { signal: controller.signal } : undefined),
      timeout,
    ]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    });
    if (this.workingStateGenerationByTopic.get(topicId) !== generation) {
      return "skipped";
    }
    const text = result.text.replace(/^```\w*\n?|```$/g, "").trim();
    if (!text) {
      return "empty";
    }
    if (this.compactionRunning.has(topicId)) {
      return "skipped";
    }
    this.store.updateTopicWorkingState(topicId, redactSecrets(text).slice(0, 4000));
    return "ok";
  }

  consumeCompactionNotice(topicId: string): number {
    const count = this.pendingCompactionNotice.get(topicId) ?? 0;
    this.pendingCompactionNotice.delete(topicId);
    return count;
  }

  /** Task topics start as contract truncations ("SYSTEM CONTRACT: ..."); once
      the task produces a result, re-title from what was actually done. */
  refineTaskTitle(topicId: string, taskPrompt: string, result: string): void {
    if (!this.resolveModel()?.available) {
      return;
    }
    if (this.cardRunning.has(topicId)) {
      return;
    }
    const topic = this.store.getTopic(topicId);
    if (!topic || parseTopicCard(topic).titleLocked) {
      return;
    }
    this.cardRunning.add(topicId);
    void this.generateTaskTitle(topicId, taskPrompt, result)
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.showWarnings?.(`[warn] task title failed: ${message}`);
      })
      .finally(() => {
        this.cardRunning.delete(topicId);
      });
  }

  private async generateTaskTitle(
    topicId: string,
    taskPrompt: string,
    result: string,
  ): Promise<void> {
    const contractIdx = taskPrompt.indexOf("Task contract:");
    const taskText = (
      contractIdx >= 0 ? taskPrompt.slice(contractIdx + "Task contract:".length) : taskPrompt
    )
      .trim()
      .slice(0, 600);
    const prompt = `Summarize this completed background task as a short title.
Output JSON only:
{"title":"short title <= 10 words","summary":"one-line summary <= 30 words"}

Task:
${taskText}

Result (excerpt):
${result.slice(0, 800)}`;
    const res = await this.resolveModel()!.complete([{ role: "user", content: prompt }]);
    const jsonText = extractFirstJsonObject(res.text);
    if (!jsonText) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const title =
      typeof (parsed as Record<string, unknown>).title === "string"
        ? (parsed as Record<string, string>).title.trim()
        : "";
    const summary =
      typeof (parsed as Record<string, unknown>).summary === "string"
        ? (parsed as Record<string, string>).summary
        : "";
    if (!title) {
      return;
    }
    const latest = this.store.getTopic(topicId);
    if (!latest) {
      return;
    }
    const latestCard = parseTopicCard(latest);
    if (latestCard.titleLocked) {
      return;
    }
    this.store.renameTopic(latest.id, title);
    this.store.updateTopicCard(latest.id, {
      title,
      summary: summary || latestCard.summary,
      titleLocked: false,
    });
  }

  maybeStartBackgroundCompaction(topicId: string): void {
    if (!this.memoryConfig.compaction.enabled) {
      return;
    }
    if (!this.resolveModel()?.available) {
      return;
    }
    if (this.compactionRunning.has(topicId)) {
      return;
    }
    const trigger = this.memoryConfig.compaction.contextBudgetTokens * this.memoryConfig.compaction.triggerRatio;
    const uncompacted = this.store.getUncompactedMessages(topicId);
    const totalTokens = uncompacted.reduce((sum, msg) => sum + msg.token_estimate, 0);
    if (totalTokens < trigger) {
      return;
    }
    const keepMessages = this.memoryConfig.compaction.keepRecentExchanges * 2;
    if (uncompacted.length <= keepMessages) {
      return;
    }
    const compactCandidates = uncompacted.slice(0, Math.max(0, uncompacted.length - keepMessages));
    if (compactCandidates.length < 2) {
      return;
    }
    this.compactionRunning.add(topicId);
    // Background compaction must never crash the server: a rejected model call
    // (403/429/network) left unhandled here terminated the Bun process.
    void this.runCompaction(topicId, compactCandidates)
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.showWarnings?.(`[warn] compaction failed: ${message}`);
      })
      .finally(() => {
        this.compactionRunning.delete(topicId);
      });
  }

  setTopicTodos(topicId: string, todos: TopicTodoItem[]): void {
    const cleaned = todos
      .map((item) => ({
        content: item.content.trim(),
        status: item.status,
        ...(typeof item.blocker === "string" && item.blocker.trim()
          ? { blocker: item.blocker.trim() }
          : {}),
      }))
      .filter((item) => item.content.length > 0);
    // A fully-completed list means the round is over — clear it instead of
    // showing/injecting a stale all-done list forever.
    const allDone = cleaned.length > 0 && cleaned.every((item) => item.status === "done");
    this.store.updateTopicTodos(
      topicId,
      cleaned.length > 0 && !allDone ? JSON.stringify(cleaned) : null,
    );
  }

  getTopicTodos(topicId: string): TopicTodoItem[] {
    const topic = this.store.getTopic(topicId);
    if (!topic) {
      return [];
    }
    return parseTopicTodos(topic);
  }

  /** Aux first; when the aux model is unavailable, fall back to the main model
      so background work (compaction, cards) still happens. */
  private resolveModel(): ModelPort | null {
    return this.model?.available ? this.model : this.fallbackModel ?? null;
  }

  async compactNow(topicId: string): Promise<{
    ok: boolean;
    reason?: string;
    compactedMessages: number;
    factsExtracted: number;
  }> {
    if (!this.memoryConfig.compaction.enabled) {
      return { ok: false, reason: "compaction disabled", compactedMessages: 0, factsExtracted: 0 };
    }
    if (!this.resolveModel()?.available) {
      return { ok: false, reason: "aux model unavailable (and no main-model fallback)", compactedMessages: 0, factsExtracted: 0 };
    }
    if (this.compactionRunning.has(topicId)) {
      return { ok: false, reason: "already running", compactedMessages: 0, factsExtracted: 0 };
    }
    const uncompacted = this.store.getUncompactedMessages(topicId);
    const keepMessages = this.memoryConfig.compaction.keepRecentExchanges * 2;
    if (uncompacted.length <= keepMessages) {
      return { ok: false, reason: "not enough messages to compact", compactedMessages: 0, factsExtracted: 0 };
    }
    const compactCandidates = uncompacted.slice(0, Math.max(0, uncompacted.length - keepMessages));
    if (compactCandidates.length < 2) {
      return { ok: false, reason: "not enough messages to compact", compactedMessages: 0, factsExtracted: 0 };
    }
    this.compactionRunning.add(topicId);
    try {
      return await this.runCompaction(topicId, compactCandidates);
    } finally {
      this.compactionRunning.delete(topicId);
    }
  }

  private async generateTopicCard(topicId: string): Promise<void> {
    const topic = this.store.getTopic(topicId);
    if (!topic) {
      return;
    }
    const messages = this.store.getTopicMessages(topicId, 8).reverse();
    if (messages.length < 1) {
      return;
    }

    const text = messages
      .map((m) => `${m.role === "user" && m.origin === "system" ? "[system notice]" : m.role}: ${m.content}`)
      .join("\n");
    const prompt = `Create a short topic card from this conversation.
Output JSON only:
{"title":"short title <= 10 words","summary":"one-line summary <= 30 words"}

Conversation:
${text}`;
    const result = await this.resolveModel()!.complete([{ role: "user", content: prompt }]);
    const jsonText = extractFirstJsonObject(result.text);
    if (!jsonText) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const card = parseTopicCard(topic);
    const title =
      typeof (parsed as Record<string, unknown>).title === "string"
        ? (parsed as Record<string, string>).title
        : card.title;
    const summary =
      typeof (parsed as Record<string, unknown>).summary === "string"
        ? (parsed as Record<string, string>).summary
        : card.summary;
    const nextTitle = card.titleLocked ? topic.title : title || topic.title;

    if (!card.titleLocked && nextTitle !== topic.title) {
      this.store.renameTopic(topic.id, nextTitle);
    }
    this.store.updateTopicCard(topic.id, {
      title: nextTitle,
      summary,
      titleLocked: card.titleLocked,
    });
  }

  private async runCompaction(
    topicId: string,
    compactCandidates: Array<{ id: number; role: string; origin: "user" | "system"; content: string }>,
  ): Promise<{ ok: boolean; compactedMessages: number; factsExtracted: number }> {
    if (!this.resolveModel()?.available) {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    const topic = this.store.getTopic(topicId);
    if (!topic) {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    const card = parseTopicCard(topic);
    // Version signal for the write transaction below: any new message
    // (touchTopic), task-title refine or card update (renameTopic /
    // updateTopicCard) bumps last_active_at while the model is compacting;
    // a mismatch means this result is stale and must not clobber newer state.
    const baseActiveAt = topic.last_active_at;
    const transcript = compactCandidates
      .map((msg) => {
        const roleLabel =
          msg.role === "user" && msg.origin === "system"
            ? "[system notice]"
            : msg.role;
        return `${roleLabel}: ${msg.content}`;
      })
      .join("\n");
    const workingState = topic.working_state ?? "";
    const prompt = [
      "Compact earlier topic conversation and output JSON only.",
      'Schema: {"topic_card":{"title":"...","summary":"...","decisions":[],"files":[],"todo":[]},"working_state":"<=500 tokens","facts":[{"type":"decision|correction|preference","content":"...","evidence":"..."}]}',
      "Do not include markdown fences.",
      "Extract preferences/corrections/decisions ONLY from the USER's own messages. Never treat [system notice] or task reports as user intent.",
      `Current topic title: ${topic.title}`,
      `Current topic card: ${JSON.stringify(card)}`,
      `Previous working_state: ${workingState}`,
      "Conversation segment to compact:",
      transcript,
    ].join("\n\n");
    const completion = await this.resolveModel()!.complete([{ role: "user", content: prompt }]);
    const jsonText = extractFirstJsonObject(completion.text);
    if (!jsonText) {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    if (typeof parsed !== "object" || parsed === null) {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    const obj = parsed as Record<string, unknown>;
    const cardObj =
      typeof obj.topic_card === "object" && obj.topic_card !== null
        ? (obj.topic_card as Record<string, unknown>)
        : {};
    const nextCard: TopicCard = {
      title: typeof cardObj.title === "string" ? cardObj.title : card.title,
      summary: typeof cardObj.summary === "string" ? cardObj.summary : card.summary,
      titleLocked: card.titleLocked,
      decisions: Array.isArray(cardObj.decisions)
        ? cardObj.decisions.filter((v): v is string => typeof v === "string")
        : [],
      files: Array.isArray(cardObj.files)
        ? cardObj.files.filter((v): v is string => typeof v === "string")
        : [],
      todo: Array.isArray(cardObj.todo)
        ? cardObj.todo.filter((v): v is string => typeof v === "string")
        : [],
    };
    const nextWorkingState =
      typeof obj.working_state === "string" ? obj.working_state.slice(0, 4000) : workingState;
    const facts = Array.isArray(obj.facts)
      ? obj.facts.filter(
          (item): item is { type: string; content: string; evidence?: string } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as Record<string, unknown>).type === "string" &&
            typeof (item as Record<string, unknown>).content === "string",
        )
      : [];
    const ts = new Date().toISOString();
    let stale = false;
    this.store.db.transaction(() => {
      const latest = this.store.getTopic(topic.id);
      if (!latest || latest.last_active_at !== baseActiveAt) {
        // The topic changed while the compaction model call was in flight
        // (new turn, card update, task-title refine). Discard the stale
        // result entirely rather than clobbering newer state.
        stale = true;
        return;
      }
      if (!card.titleLocked && nextCard.title !== topic.title) {
        this.store.renameTopic(topic.id, nextCard.title);
      }
      this.store.updateTopicCard(topic.id, nextCard);
      this.store.updateTopicWorkingState(topic.id, nextWorkingState);
      this.store.markMessagesCompacted(compactCandidates.map((m) => m.id));
      for (const fact of facts) {
        if (
          fact.type !== "decision" &&
          fact.type !== "preference" &&
          fact.type !== "correction"
        ) {
          continue;
        }
        this.store.db
          .query(
            `INSERT INTO facts(
               scope, scope_key, type, content, status, source, evidence, topic_id, related_files,
               valid_from, valid_to, supersedes_id, use_count, last_used_at, created_at
             ) VALUES('topic', ?1, ?2, ?3, 'proposed', 'extracted', ?4, ?1, '[]', ?5, NULL, NULL, 0, NULL, ?5)`,
          )
          .run(topic.id, fact.type, redactSecrets(fact.content), redactSecrets(fact.evidence ?? ""), ts);
        const inserted = this.store.db
          .query("SELECT last_insert_rowid() as id")
          .get() as { id: number };
        this.store.db
          .query("INSERT INTO facts_fts(rowid, tokenized_text) VALUES(?1, ?2)")
          .run(inserted.id, toHybridSearchText(redactSecrets(fact.content)));
      }
    })();
    if (stale) {
      return { ok: false, compactedMessages: 0, factsExtracted: 0 };
    }
    this.pendingCompactionNotice.set(topicId, facts.length);
    return {
      ok: true,
      compactedMessages: compactCandidates.length,
      factsExtracted: facts.length,
    };
  }
}
