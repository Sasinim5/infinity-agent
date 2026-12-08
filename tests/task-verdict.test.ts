/** REVIEW IA-006: verdict state transitions are atomic and idempotent. */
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

const idleModel: ModelPort = {
  modelName: "mock",
  available: true,
  async *chat() {
    yield { type: "done", finishReason: "stop" } as never;
  },
  async complete() {
    return { text: "" };
  },
};

async function makePendingTask(): Promise<{ store: AgentStore; service: TaskService; taskId: number }> {
  const store = await openStore(mkdtempSync(join(tmpdir(), "ia-verdict-")));
  stores.push(store);
  const now = new Date().toISOString();
  store.db
    .query("INSERT INTO sessions (id, title, cwd, created_at, last_active_at) VALUES ('s1', 't', '/tmp', ?1, ?1)")
    .run(now);
  store.db
    .query("INSERT INTO topics (id, session_id, title, card_json, created_at, last_active_at) VALUES ('t1', 's1', 't', '{}', ?1, ?1)")
    .run(now);
  const result = store.db
    .query(
      "INSERT INTO tasks (session_id, parent_topic_id, topic_id, prompt, status, created_at, updated_at) VALUES ('s1', 't1', 't1', 'p', 'pending_review', ?1, ?1)",
    )
    .run(now);
  const service = new TaskService({
    store,
    model: idleModel,
    config: { maxConcurrent: 1, allowWrite: false, autoVerify: false, models: [], modelsAuto: false } as never,
    memoryService: {} as never,
    resolveKbService: () => ({}) as never,
    agentMaxSteps: 3,
    showReasoning: false,
    maxOutputChars: 1000,
    searchConfig: {} as never,
    onTaskDoneNotice: () => {},
    resolveTaskModel: () => ({ model: idleModel, name: "mock", fallbackFrom: null }),
  });
  return { store, service, taskId: Number(result.lastInsertRowid) };
}

describe("verdict atomicity (IA-006)", () => {
  test("accept transitions once; a second accept is refused as concurrent", async () => {
    const { service, taskId } = await makePendingTask();
    expect(service.verifyTask(taskId, "s1", "accept")).toBe(`task #${taskId} accepted`);
    const second = service.verifyTask(taskId, "s1", "accept");
    expect(second).toContain("not awaiting verification");
  });

  test("revise re-queues with feedback in one commit", async () => {
    const { store, service, taskId } = await makePendingTask();
    const out = service.verifyTask(taskId, "s1", "revise", "fix the tests");
    expect(out).toContain("revision 1/3");
    // The scheduler may immediately re-run the task, so assert the atomic
    // commit's evidence rather than the transient status.
    const row = store.db.query("SELECT revision_count, attempt_id FROM tasks WHERE id = ?1").get(taskId) as {
      revision_count: number;
      attempt_id: number;
    };
    expect(row.revision_count).toBe(1);
    // IA-004: a revise starts a new execution round.
    expect(row.attempt_id).toBe(2);
    const feedback = store.db
      .query("SELECT COUNT(*) AS n FROM messages WHERE topic_id = 't1' AND role = 'user' AND content LIKE '%REVIEW FEEDBACK%'")
      .get() as { n: number };
    expect(feedback.n).toBe(1);
  });

  test("revise without feedback is refused before any write", async () => {
    const { store, service, taskId } = await makePendingTask();
    const out = service.verifyTask(taskId, "s1", "revise");
    expect(out).toContain("feedback is required");
    const row = store.db.query("SELECT status FROM tasks WHERE id = ?1").get(taskId) as { status: string };
    expect(row.status).toBe("pending_review");
  });
});
