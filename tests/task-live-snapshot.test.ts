import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type AgentStore } from "../src/store/db";
import { TaskService } from "../src/tasks/service";
import type { ChatMessage, ChatOptions, CompleteResult, ModelPort, StreamEvent } from "../src/model/port";

const stores: AgentStore[] = [];
const services: TaskService[] = [];
const tempRoots: string[] = [];

afterEach(() => {
  for (const service of services.splice(0)) {
    try { service.stop(); } catch {}
  }
  for (const store of stores.splice(0)) {
    try { store.db.close(); } catch {}
  }
  for (const root of tempRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

async function waitFor(fn: () => boolean, timeoutMs = 10000): Promise<void> {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

class ScriptedModel implements ModelPort {
  readonly modelName = "scripted";
  readonly available = true;
  private index = 0;
  constructor(private readonly turns: Array<{ toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; content?: string }>) {}
  async *chat(_messages: ChatMessage[], _opts?: ChatOptions): AsyncIterable<StreamEvent> {
    const turn = this.turns[this.index++];
    if (!turn) {
      yield { type: "done" };
      return;
    }
    for (const call of turn.toolCalls ?? []) {
      yield { type: "tool_call", id: call.id, name: call.name, arguments: JSON.stringify(call.args) };
    }
    if (turn.content) yield { type: "content", text: turn.content };
    yield { type: "done" };
  }
  async complete(_messages: ChatMessage[], _opts?: ChatOptions): Promise<CompleteResult> {
    return { text: "" };
  }
}

class FailingModel implements ModelPort {
  readonly modelName = "failing";
  readonly available = true;
  async *chat(): AsyncIterable<StreamEvent> {
    throw new Error("boom");
  }
  async complete(): Promise<CompleteResult> {
    return { text: "" };
  }
}

class HangingModel implements ModelPort {
  readonly modelName = "hanging";
  readonly available = true;
  async *chat(_messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<StreamEvent> {
    await new Promise<never>((_resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => {
        const error = new Error("Aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  }
  async complete(): Promise<CompleteResult> {
    return { text: "" };
  }
}

async function makeStore(): Promise<AgentStore> {
  const root = mkdtempSync(join(tmpdir(), "ia-task-live-"));
  tempRoots.push(root);
  const store = await openStore(root);
  stores.push(store);
  return store;
}

function makeService(store: AgentStore, model: ModelPort): TaskService {
  const memoryService = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === "lookupConventions") return () => [];
        return () => undefined;
      },
    },
  );
  const service = new TaskService({
    store,
    model,
    config: {
      maxConcurrent: 1,
      allowWrite: true,
      autoVerify: false,
      models: [],
      modelsAuto: false,
      livenessTimeoutSeconds: 300,
    } as never,
    memoryService: memoryService as never,
    resolveKbService: () => ({ onWebPageFetched: () => {} } as never),
    agentMaxSteps: 8,
    showReasoning: false,
    maxOutputChars: 4000,
    searchConfig: {} as never,
    onTaskDoneNotice: () => {},
    resolveTaskModel: () => ({ model, name: model.modelName, fallbackFrom: null }),
  });
  services.push(service);
  return service;
}

describe("Task live snapshots", () => {
  test("tracks seq/run identity and clears on done", async () => {
    const store = await makeStore();
    const session = store.createSession(process.cwd(), "s");
    const model = new ScriptedModel([
      {
        toolCalls: [{ id: "c1", name: "shell", args: { command: "Start-Sleep -Seconds 1; Write-Output ok" } }],
      },
      { content: "final report" },
    ]);
    const service = makeService(store, model);
    const liveEvents: Array<{ runId: string; seq: number; kind: string }> = [];
    service.onTaskLive = (event) => {
      liveEvents.push({ runId: event.runId, seq: event.seq, kind: event.kind });
    };
    service.start();
    const taskId = service.createStandaloneTask(session.id, "run shell");
    const task = service.getTask(taskId, session.id)!;
    await waitFor(() => liveEvents.some((event) => event.kind === "tool.start"));
    const snap = service.getLiveSnapshot(task.topic_id);
    expect(snap).not.toBeNull();
    expect(snap?.runId).toBe(`${taskId}:${task.attempt_id}`);
    expect(snap?.seq).toBeGreaterThan(0);
    expect(snap?.segments.some((seg) => seg.type === "tool" && seg.callId === "c1")).toBe(true);
    for (let i = 1; i < liveEvents.length; i += 1) {
      expect(liveEvents[i]!.runId).toBe(liveEvents[0]!.runId);
      expect(liveEvents[i]!.seq).toBeGreaterThan(liveEvents[i - 1]!.seq);
    }
    await waitFor(() => service.getTask(taskId, session.id)?.status === "pending_review");
    expect(service.getLiveSnapshot(task.topic_id)).toBeNull();
  }, 20000);

  test("clears snapshot on failure", async () => {
    const store = await makeStore();
    const session = store.createSession(process.cwd(), "s");
    const service = makeService(store, new FailingModel());
    service.start();
    const taskId = service.createStandaloneTask(session.id, "will fail");
    const topicId = service.getTask(taskId, session.id)!.topic_id;
    await waitFor(() => service.getTask(taskId, session.id)?.status === "failed");
    expect(service.getLiveSnapshot(topicId)).toBeNull();
  });

  test("creates thinking snapshot before output and clears on cancel", async () => {
    const store = await makeStore();
    const session = store.createSession(process.cwd(), "s");
    const service = makeService(store, new HangingModel());
    service.start();
    const taskId = service.createStandaloneTask(session.id, "hang");
    const topicId = service.getTask(taskId, session.id)!.topic_id;
    await waitFor(() => service.getTask(taskId, session.id)?.status === "running");
    const snap = service.getLiveSnapshot(topicId);
    expect(snap).not.toBeNull();
    expect((snap?.seq ?? -1) >= 0).toBe(true);
    expect(snap?.phase?.kind).toBe("thinking");
    service.cancelTask(taskId, session.id);
    await waitFor(() => service.getTask(taskId, session.id)?.status === "cancelled");
    expect(service.getLiveSnapshot(topicId)).toBeNull();
  });

  test("switches to verifying phase and clears persisted report text from live snapshot", async () => {
    const store = await makeStore();
    const session = store.createSession(process.cwd(), "s");
    const parent = store.createTopic(session.id, "parent");
    const model = new ScriptedModel([{ content: "final report text" }]);
    const service = makeService(store, model);
    const phases: string[] = [];
    service.onTaskLive = (event) => {
      if (event.kind === "phase" && typeof event.phase === "string") phases.push(event.phase);
    };
    service.start();
    const taskId = service.createTask(session.id, parent.id, "with verify", null, null, ["Start-Sleep -Seconds 1"]);
    await waitFor(() => phases.includes("verifying"), 15000);
    const task = service.getTask(taskId, session.id)!;
    const snap = service.getLiveSnapshot(task.topic_id);
    expect(snap?.phase?.kind).toBe("verifying");
    expect((snap?.segments || []).some((seg) => seg.type === "text")).toBe(false);
    await waitFor(() => service.getTask(taskId, session.id)?.status === "pending_review", 20000);
  }, 25000);

  test("revised run emits a new run identity", async () => {
    const store = await makeStore();
    const session = store.createSession(process.cwd(), "s");
    const parent = store.createTopic(session.id, "parent");
    const model = new ScriptedModel([{ content: "first" }, { content: "second" }]);
    const service = makeService(store, model);
    const runIds: string[] = [];
    service.onTaskLive = (event) => {
      runIds.push(event.runId);
    };
    service.start();
    const taskId = service.createTask(session.id, parent.id, "revise me");
    await waitFor(() => service.getTask(taskId, session.id)?.status === "pending_review");
    const result = service.verifyTask(taskId, session.id, "revise", "tighten output");
    expect(result.includes("revision")).toBe(true);
    await waitFor(() => service.getTask(taskId, session.id)?.status === "pending_review");
    const distinct = [...new Set(runIds)];
    expect(distinct.length).toBeGreaterThanOrEqual(2);
  }, 25000);
});
