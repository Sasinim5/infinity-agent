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
  input: { sessionId: string; topicId: string; status: string; updatedAt: string; attemptId?: number; reportAttemptId?: number | null },
): number {
  const now = new Date().toISOString();
  const result = store.db
    .query(
      "INSERT INTO tasks (session_id, parent_topic_id, topic_id, prompt, status, created_at, updated_at, attempt_id, report_attempt_id) VALUES (?1, ?2, ?2, 'p', ?3, ?4, ?5, ?6, ?7)",
    )
    .run(
      input.sessionId,
      input.topicId,
      input.status,
      now,
      input.updatedAt,
      input.attemptId ?? 1,
      input.reportAttemptId ?? null,
    );
  return Number(result.lastInsertRowid);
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

describe("restart recovery attempt scoping (F-03/IA-004)", () => {
  test("old attempt's report stamp does NOT resurrect a crashed revision", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    // Attempt 2 is running (revise bumped attempt_id); the only report on
    // record belongs to attempt 1.
    const taskId = insertTask(store, {
      sessionId: "s1",
      topicId: "t1",
      status: "running",
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      attemptId: 2,
      reportAttemptId: 1,
    });
    const service = makeService(store);
    service.start();
    service.stop();
    const row = store.db.query("SELECT status FROM tasks WHERE id = ?1").get(taskId) as { status: string };
    expect(row.status).toBe("interrupted");
    expect(service.consumeRecoveredPendingReview()).toEqual([]);
  });

  test("current attempt's report stamp recovers into pending_review and is swept", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    const taskId = insertTask(store, {
      sessionId: "s1",
      topicId: "t1",
      status: "running",
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      attemptId: 2,
      reportAttemptId: 2,
    });
    const service = makeService(store);
    service.start();
    service.stop();
    const row = store.db.query("SELECT status FROM tasks WHERE id = ?1").get(taskId) as { status: string };
    expect(row.status).toBe("pending_review");
    expect(service.consumeRecoveredPendingReview()).toEqual([{ id: taskId, sessionId: "s1" }]);
  });
});

describe("terminal-state guard (F-07)", () => {
  test("scheduler no longer hard-fails a silent running task", async () => {
    const store = await makeStore();
    insertSessionTopic(store, "s1", "t1");
    // Model hangs until aborted; scheduler must not kill it by legacy liveness.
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
    // Scheduler tick (1s) starts the task. Without patrol intervention, it
    // should stay running (not failed/cancelled by scheduler liveness).
    await new Promise((resolve) => setTimeout(resolve, 4000));
    service.cancelTask(taskId, "s1");
    service.stop();
    const row = store.db.query("SELECT status, result FROM tasks WHERE id = ?1").get(taskId) as {
      status: string;
      result: string | null;
    };
    expect(row.status === "running" || row.status === "cancelled").toBe(true);
  }, 10000);
});
