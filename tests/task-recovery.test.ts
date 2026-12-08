/** REVIEW F-03 + F-07: restart recovery attempt-scoping and terminal-state
    guard, against a real store with stubbed collaborators. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type AgentStore } from "../src/store/db";
import { TaskService } from "../src/tasks/service";
import type { ModelPort } from "../src/model/port";

const stores: AgentStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.db.close();
    } catch {
      // ignore
    }
  }
});

async function makeStore(): Promise<AgentStore> {
  const store = await openStore(mkdtempSync(join(tmpdir(), "ia-tasks-")));
  stores.push(store);
  return store;
}

function insertSessionTopic(store: AgentStore, sessionId: string, topicId: string): void {
  const now = new Date().toISOString();
  store.db
    .query("INSERT INTO sessions (id, title, cwd, created_at, last_active_at) VALUES (?1, 't', '/tmp', ?2, ?2)")
    .run(sessionId, now);
  store.db
    .query("INSERT INTO topics (id, session_id, title, card_json, created_at, last_active_at) VALUES (?1, ?2, 't', '{}', ?3, ?3)")
    .run(topicId, sessionId, now);
}

function insertTask(
  store: AgentStore,
  input: { sessionId: string; topicId: string; status: string; updatedAt: string },
): number {
  const now = new Date().toISOString();
  const result = store.db
    .query(
      "INSERT INTO tasks (session_id, parent_topic_id, topic_id, prompt, status, created_at, updated_at) VALUES (?1, ?2, ?2, 'p', ?3, ?4, ?5)",
    )
    .run(input.sessionId, input.topicId, input.status, now, input.updatedAt);
  return Number(result.lastInsertRowid);
}

function insertAssistantMessage(store: AgentStore, sessionId: string, topicId: string, createdAt: string): void {
  store.db
    .query("INSERT INTO messages (session_id, topic_id, role, content, created_at, token_estimate) VALUES (?1, ?2, 'assistant', 'report', ?3, 1)")
    .run(sessionId, topicId, createdAt);
}

const idleModel: ModelPort = {
  modelName: "mock",
  available: true,
  async *chat() {
    yield { type: "content", text: "done" } as never;
    yield { type: "done", finishReason: "stop" } as never;
  },
  async complete() {
    return { text: "done" };
  },
};

function makeService(store: AgentStore, model: ModelPort = idleModel): TaskService {
  return new TaskService({
    store,
    model,
    config: {
      maxConcurrent: 1,
      allowWrite: false,
      autoVerify: false,
      models: [],
      modelsAuto: false,
      livenessTimeoutSeconds: 1,
    } as never,
    memoryService: {} as never,
    resolveKbService: () => ({}) as never,
    agentMaxSteps: 3,
    showReasoning: false,
    maxOutputChars: 1000,
    searchConfig: {} as never,
    onTaskDoneNotice: () => {},
    resolveTaskModel: () => ({ model, name: "mock", fallbackFrom: null }),
  });
}

describe("restart recovery attempt scoping (F-03)", () => {
  test("old attempt's report does NOT resurrect a crashed revision", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    const attemptStart = new Date(Date.now() - 60_000).toISOString();
    const taskId = insertTask(store, { sessionId: "s1", topicId: "t1", status: "running", updatedAt: attemptStart });
    // Report from attempt 1, written BEFORE the current attempt started.
    insertAssistantMessage(store, "s1", "t1", new Date(Date.now() - 120_000).toISOString());
    const service = makeService(store);
    service.start();
    service.stop();
    const row = store.db.query("SELECT status FROM tasks WHERE id = ?1").get(taskId) as { status: string };
    expect(row.status).toBe("interrupted");
    expect(service.consumeRecoveredPendingReview()).toEqual([]);
  });

  test("current attempt's report recovers into pending_review and is swept", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    const attemptStart = new Date(Date.now() - 60_000).toISOString();
    const taskId = insertTask(store, { sessionId: "s1", topicId: "t1", status: "running", updatedAt: attemptStart });
    insertAssistantMessage(store, "s1", "t1", new Date(Date.now() - 30_000).toISOString());
    const service = makeService(store);
    service.start();
    service.stop();
    const row = store.db.query("SELECT status FROM tasks WHERE id = ?1").get(taskId) as { status: string };
    expect(row.status).toBe("pending_review");
    expect(service.consumeRecoveredPendingReview()).toEqual([{ id: taskId, sessionId: "s1" }]);
  });
});

describe("terminal-state guard (F-07)", () => {
  test("liveness timeout stays failed, not overwritten to cancelled", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    // Model hangs until aborted, then throws AbortError — the exact race where
    // liveness marks failed and the abort error lands in the catch branch.
    const hangingModel: ModelPort = {
      modelName: "hang",
      available: true,
      async *chat(_messages, opts) {
        await new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            const error = new Error("Aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      },
      async complete() {
        return { text: "" };
      },
    };
    const now = new Date().toISOString();
    const taskId = insertTask(store, { sessionId: "s1", topicId: "t1", status: "queued", updatedAt: now });
    const service = makeService(store, hangingModel);
    service.start();
    // Scheduler tick (1s) starts the task; liveness (1s) then kills it.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    service.stop();
    const row = store.db.query("SELECT status, result FROM tasks WHERE id = ?1").get(taskId) as {
      status: string;
      result: string;
    };
    expect(row.status).toBe("failed");
    expect(row.result).toContain("liveness");
  }, 10000);
});
