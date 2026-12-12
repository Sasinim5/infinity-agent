import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStore, type AgentStore } from "../src/store/db";
import { MemoryService } from "../src/memory/service";

const stores: AgentStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.db.close();
    } catch {
      // ignore
    }
  }
});

// Windows keeps the SQLite files locked until the test process exits, so the
// in-process removal below can fail. Sweep leftovers from earlier runs first.
const TMP_PREFIX = "ia_failure_obs_";
for (const name of readdirSync(tmpdir())) {
  if (!name.startsWith(TMP_PREFIX)) continue;
  try {
    rmSync(join(tmpdir(), name), { recursive: true, force: true });
  } catch {
    // still locked by a concurrent run — ignore
  }
}

afterAll(async () => {
  Bun.gc(true);
  await new Promise((r) => setTimeout(r, 50));
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
});

async function makeStore(): Promise<AgentStore> {
  const dir = mkdtempSync(join(tmpdir(), TMP_PREFIX));
  tempDirs.push(dir);
  const store = await openStore(dir);
  stores.push(store);
  return store;
}

function makeMemory(store: AgentStore): MemoryService {
  return new MemoryService(
    store,
    {
      injectTokenBudget: 6000,
      crossWorkspace: false,
      injectMinScoreRatio: 0.2,
      autoConfirmAfterUserTurns: 0,
      compaction: {
        enabled: false,
        contextBudgetTokens: 0,
        triggerRatio: 0.9,
        keepRecentExchanges: 2,
      },
    },
    null,
  );
}

function seedTopic(store: AgentStore): { sessionId: string; topicId: string; cwd: string } {
  const cwd = resolve(process.cwd());
  const session = store.getOrCreateSession(cwd);
  const topic = store.createTopic(session.id, "t");
  return { sessionId: session.id, topicId: topic.id, cwd };
}

describe("failure observations", () => {
  test("same turn counted once, upgrades at 3 distinct turns, and success closes", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { topicId, cwd } = seedTopic(store);
    const signature = "shell|git|fatal: permission denied";

    memory.recordFailureObservation({
      topicId,
      sessionCwd: cwd,
      signature,
      toolName: "shell",
      target: "git",
      normalizedError: "fatal: permission denied",
      turnRef: "msg:1",
    });
    memory.recordFailureObservation({
      topicId,
      sessionCwd: cwd,
      signature,
      toolName: "shell",
      target: "git",
      normalizedError: "fatal: permission denied",
      turnRef: "msg:1",
    });
    memory.recordFailureObservation({
      topicId,
      sessionCwd: cwd,
      signature,
      toolName: "shell",
      target: "git",
      normalizedError: "fatal: permission denied",
      turnRef: "msg:2",
    });
    const third = memory.recordFailureObservation({
      topicId,
      sessionCwd: cwd,
      signature,
      toolName: "shell",
      target: "git",
      normalizedError: "fatal: permission denied",
      turnRef: "msg:3",
    });

    expect(third.distinctTurns).toBe(3);
    expect(third.occurrences).toBe(4);
    expect(third.status).toBe("not_contradicted");

    const obs = store.db
      .query("SELECT occurrences, distinct_turns_json FROM failure_observations WHERE fact_id = ?1")
      .get(third.id) as { occurrences: number; distinct_turns_json: string };
    expect(obs.occurrences).toBe(4);
    expect(JSON.parse(obs.distinct_turns_json)).toEqual(["msg:1", "msg:2", "msg:3"]);

    const resolved = memory.resolveFailureObservation({
      sessionCwd: cwd,
      toolName: "shell",
      target: "git",
      note: "resolved: succeeded",
    });
    expect(resolved).toEqual([third.id]);
    const fact = store.db
      .query("SELECT valid_to FROM facts WHERE id = ?1")
      .get(third.id) as { valid_to: string | null };
    expect(typeof fact.valid_to).toBe("string");
  });
});

describe("endorsement verdict application", () => {
  test("ignores unknown ids and keeps unchanged when unsure", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { topicId, cwd } = seedTopic(store);
    const a = memory.saveFact({
      type: "decision",
      content: "Use plan A",
      topicId,
      sessionCwd: cwd,
      scope: "topic",
      source: "agent_saved",
    });
    const b = memory.saveFact({
      type: "fact",
      content: "Preference X",
      topicId,
      sessionCwd: cwd,
      scope: "topic",
      source: "agent_saved",
    });

    const unchanged = memory.applyEndorsementVerdict({
      candidates: [
        { id: a.id, type: "decision", content: "Use plan A" },
        { id: b.id, type: "fact", content: "Preference X" },
      ],
      endorsed: [],
      rejected: [],
    });
    expect(unchanged).toEqual({ endorsed: [], rejected: [] });

    const applied = memory.applyEndorsementVerdict({
      candidates: [
        { id: a.id, type: "decision", content: "Use plan A" },
        { id: b.id, type: "fact", content: "Preference X" },
      ],
      endorsed: [a.id, 99999],
      rejected: [88888],
    });
    expect(applied).toEqual({ endorsed: [a.id], rejected: [] });

    const rowA = store.db.query("SELECT status FROM facts WHERE id = ?1").get(a.id) as { status: string };
    const rowB = store.db.query("SELECT status FROM facts WHERE id = ?1").get(b.id) as { status: string };
    expect(rowA.status).toBe("confirmed");
    expect(rowB.status).toBe("proposed");
  });
});

