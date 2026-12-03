import type { SearchConfig, TasksConfig } from "../config";
import { runAgentLoop } from "../agent/loop";
import { estimateTokens } from "../util/tokens";
import type { AgentStore } from "../store/db";
import type { ModelPort } from "../model/port";
import type { MemoryService } from "../memory/service";
import type { KbService } from "../kb/service";
import { ToolRegistry } from "../tools";
import { buildMainContext } from "../context/builder";
import { topicTitleFromMessage } from "../topics/topics";

interface TaskRow {
  id: number;
  session_id: string;
  parent_topic_id: string;
  topic_id: string;
  prompt: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  result: string | null;
  created_at: string;
  updated_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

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
];

export class TaskService {
  private readonly store: AgentStore;
  private readonly runtime: () => { sessionId: string; cwd: string };
  private model: ModelPort;
  private readonly config: TasksConfig;
  private readonly memoryService: MemoryService;
  private readonly kbService: KbService;
  private readonly agentMaxSteps: number;
  private readonly showReasoning: boolean;
  private readonly maxOutputChars: number;
  private readonly searchConfig: SearchConfig;
  private readonly onTaskDoneNotice: (line: string) => void;
  private readonly running = new Map<number, AbortController>();
  private schedulerHandle: ReturnType<typeof setInterval> | null = null;
  private readonly processing = new Set<number>();

  constructor(input: {
    store: AgentStore;
    runtime: () => { sessionId: string; cwd: string };
    model: ModelPort;
    config: TasksConfig;
    memoryService: MemoryService;
    kbService: KbService;
    agentMaxSteps: number;
    showReasoning: boolean;
    maxOutputChars: number;
    searchConfig: SearchConfig;
    onTaskDoneNotice: (line: string) => void;
  }) {
    this.store = input.store;
    this.runtime = input.runtime;
    this.model = input.model;
    this.config = input.config;
    this.memoryService = input.memoryService;
    this.kbService = input.kbService;
    this.agentMaxSteps = input.agentMaxSteps;
    this.showReasoning = input.showReasoning;
    this.maxOutputChars = input.maxOutputChars;
    this.searchConfig = input.searchConfig;
    this.onTaskDoneNotice = input.onTaskDoneNotice;
  }

  setModel(model: ModelPort): void {
    this.model = model;
  }

  start(): void {
    if (this.schedulerHandle) {
      return;
    }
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
  }

  createTask(parentTopicId: string, prompt: string): number {
    const { sessionId } = this.runtime();
    const topic = this.store.createTopic(sessionId, topicTitleFromMessage(prompt));
    const ts = nowIso();
    this.store.db
      .query(
        `INSERT INTO tasks(session_id, parent_topic_id, topic_id, prompt, status, result, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, 'queued', NULL, ?5, ?6)`,
      )
      .run(sessionId, parentTopicId, topic.id, prompt, ts, ts);
    const row = this.store.db
      .query("SELECT last_insert_rowid() as id")
      .get() as { id: number };
    void this.runScheduler();
    return row.id;
  }

  listTasks(): TaskRow[] {
    const { sessionId } = this.runtime();
    return this.store.db
      .query("SELECT * FROM tasks WHERE session_id = ?1 ORDER BY id DESC")
      .all(sessionId) as TaskRow[];
  }

  getTask(id: number): TaskRow | null {
    const { sessionId } = this.runtime();
    return (this.store.db
      .query("SELECT * FROM tasks WHERE id = ?1 AND session_id = ?2 LIMIT 1")
      .get(id, sessionId) as TaskRow | null);
  }

  cancelTask(id: number): string {
    const { sessionId } = this.runtime();
    const running = this.running.get(id);
    if (running) {
      running.abort();
      this.running.delete(id);
    }
    this.store.db
      .query("UPDATE tasks SET status = 'cancelled', updated_at = ?1 WHERE id = ?2 AND session_id = ?3")
      .run(nowIso(), id, sessionId);
    return `task #${id} cancelled`;
  }

  consumeTopicInbox(topicId: string): string {
    const rows = this.store.consumeInboxMessages(topicId);
    if (rows.length === 0) {
      return "";
    }
    return rows.map((row) => `- [${row.priority}] ${row.sender}: ${row.content}`).join("\n");
  }

  private async runScheduler(): Promise<void> {
    const { sessionId } = this.runtime();
    const runningCount = this.running.size;
    if (runningCount >= this.config.maxConcurrent) {
      return;
    }
    const next = this.store.db
      .query(
        "SELECT * FROM tasks WHERE session_id = ?1 AND status = 'queued' ORDER BY id ASC LIMIT ?2",
      )
      .all(sessionId, this.config.maxConcurrent - runningCount) as TaskRow[];
    for (const task of next) {
      if (this.processing.has(task.id)) {
        continue;
      }
      this.processing.add(task.id);
      void this.executeTask(task)
        .catch(() => {})
        .finally(() => {
          this.processing.delete(task.id);
        });
    }
  }

  private async executeTask(task: TaskRow): Promise<void> {
    const sessionRow = this.store.getSession(task.session_id);
    const runtimeNow = this.runtime();
    const taskCwd = sessionRow?.cwd ?? runtimeNow.cwd;
    const topic = this.store.getTopic(task.topic_id);
    if (!topic) {
      this.store.db
        .query("UPDATE tasks SET status = 'failed', result = ?1, updated_at = ?2 WHERE id = ?3")
        .run("task topic missing", nowIso(), task.id);
      return;
    }
    const controller = new AbortController();
    this.running.set(task.id, controller);
    this.store.db
      .query("UPDATE tasks SET status = 'running', updated_at = ?1 WHERE id = ?2")
      .run(nowIso(), task.id);
    const userMessageId = this.store.addMessage({
      sessionId: task.session_id,
      topicId: topic.id,
      role: "user",
      content: task.prompt,
      tokenEstimate: estimateTokens(task.prompt),
    });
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
          "shell",
        ]
      : READ_ONLY_TOOL_SET;
    const tools = new ToolRegistry({
      cwd: taskCwd,
      maxOutputChars: this.maxOutputChars,
      allowOutsideCwd: false,
      autoApprove,
      search: this.searchConfig,
      memoryService: this.memoryService,
      kbService: this.kbService,
      denyPermissionPrompts: true,
      allowedTools,
      onWebPageFetched: (url, text) => this.kbService.onWebPageFetched(url, text),
      confirm: async () => "no",
    });
    tools.setTurnContext({
      sessionId: task.session_id,
      topicId: topic.id,
      userMessageId,
      sessionCwd: taskCwd,
      userMessage: task.prompt,
      userRememberIntent: false,
    });
    const context = buildMainContext({
      store: this.store,
      sessionId: task.session_id,
      topic,
      userMessage: task.prompt,
      config: {
        historyTokenBudget: 8000,
        globalTail: false,
        globalTailExchanges: 1,
      },
      tools: tools.getSchemas(),
      cwd: taskCwd,
      os: process.platform,
      now: new Date(),
      modelId: this.model.modelName,
    });
    let resultText = "";
    let finalReasoning = "";
    try {
      const loopResult = await runAgentLoop({
        model: this.model,
        tools,
        baseMessages: context.messages,
        maxSteps: this.agentMaxSteps,
        signal: controller.signal,
        showReasoning: this.showReasoning,
        onContent: (text) => {
          resultText += text;
        },
        onReasoning: (text) => {
          finalReasoning += text;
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
          });
        },
        consumeNotifications: async () => this.consumeTopicInbox(topic.id),
      });
      if (!resultText.trim()) {
        resultText = loopResult.finalText;
      }
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError") {
        this.store.db
          .query("UPDATE tasks SET status = 'cancelled', result = ?1, updated_at = ?2 WHERE id = ?3")
          .run("cancelled", nowIso(), task.id);
        this.running.delete(task.id);
        return;
      }
      resultText = `task failed: ${error instanceof Error ? error.message : String(error)}`;
      this.store.db
        .query("UPDATE tasks SET status = 'failed', result = ?1, updated_at = ?2 WHERE id = ?3")
        .run(resultText, nowIso(), task.id);
      this.running.delete(task.id);
      return;
    }
    const assistantId = this.store.addMessage({
      sessionId: task.session_id,
      topicId: topic.id,
      role: "assistant",
      content: resultText,
      reasoning: finalReasoning || null,
      tokenEstimate: estimateTokens(resultText),
    });
    this.memoryService.insertExchangeChunk({
      sessionId: task.session_id,
      topicId: topic.id,
      userMessageId,
      assistantMessageId: assistantId,
      userText: task.prompt,
      assistantText: resultText,
      cwd: taskCwd,
    });
    this.store.db
      .query("UPDATE tasks SET status = 'done', result = ?1, updated_at = ?2 WHERE id = ?3")
      .run(resultText, nowIso(), task.id);
    this.store.addInboxMessage({
      targetTopicId: task.parent_topic_id,
      sender: "task-runner",
      priority: "info",
      content: `Task #${task.id} finished: ${truncate(resultText.replace(/\s+/g, " ").trim(), 300)}`,
    });
    this.onTaskDoneNotice(`[task #${task.id} done] ${topic.title}`);
    this.running.delete(task.id);
  }
}
