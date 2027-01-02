import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStore, type AgentStore } from "../src/store/db";
import { MemoryService } from "../src/memory/service";
import { TaskService } from "../src/tasks/service";
import type { ChatMessage, ChatOptions, CompleteResult, ModelPort, StreamEvent } from "../src/model/port";
import { SessionRuntime } from "../src/app/session";
import { ToolRegistry } from "../src/tools/registry";

const stores: AgentStore[] = [];
const tempDirs: string[] = [];
const TMP_PREFIX = "ia_task_exp_";
for (const name of readdirSync(tmpdir())) {
  if (!name.startsWith(TMP_PREFIX)) continue;
  try {
    rmSync(join(tmpdir(), name), { recursive: true, force: true });
  } catch {
    // ignore locked leftovers
  }
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.db.close();
    } catch {
      // ignore
    }
  }
});

afterAll(async () => {
  Bun.gc(true);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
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

function seed(store: AgentStore): { sessionId: string; topicId: string; cwd: string } {
  const cwd = resolve(process.cwd());
  const session = store.getOrCreateSession(cwd);
  const topic = store.createTopic(session.id, "task-topic");
  return { sessionId: session.id, topicId: topic.id, cwd };
}

class ScriptedModel implements ModelPort {
  readonly modelName = "scripted";
  readonly available = true;
  private idx = 0;
  public seenTools: string[] = [];
  public seenPrompt = "";
  constructor(private readonly turns: Array<{ toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; content?: string }>) {}
  async *chat(messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<StreamEvent> {
    this.seenPrompt = JSON.stringify(messages);
    this.seenTools = (opts?.tools ?? []).map((tool) => tool.function.name);
    const turn = this.turns[this.idx++];
    if (!turn) {
      yield { type: "done" };
      return;
    }
    for (const call of turn.toolCalls ?? []) {
      yield { type: "tool_call", id: call.id, name: call.name, arguments: JSON.stringify(call.args) };
    }
    if (turn.content) {
      yield { type: "content", text: turn.content };
    }
    yield { type: "done" };
  }
  async complete(): Promise<CompleteResult> {
    return { text: "" };
  }
}

class FailingAfterToolsModel implements ModelPort {
  readonly modelName = "failing-scripted";
  readonly available = true;
  private idx = 0;
  async *chat(): AsyncIterable<StreamEvent> {
    this.idx += 1;
    if (this.idx === 1) {
      yield {
        type: "tool_call",
        id: "f1",
        name: "shell",
        arguments: JSON.stringify({
          command:
            "$godot = 'C:\\\\Games\\\\Godot.exe'; & $godot --headless --path . --script res://tests/tmp_oldsave_check.gd; exit 1",
        }),
      };
      yield { type: "done" };
      return;
    }
    if (this.idx === 2) {
      yield {
        type: "tool_call",
        id: "f2",
        name: "shell",
        arguments: JSON.stringify({
          command:
            "$godot = 'C:\\\\Games\\\\Godot.exe'; Start-Process -FilePath $godot -ArgumentList '--headless --path . res://tests/harness.tscn' -Wait; exit 0",
        }),
      };
      yield { type: "done" };
      return;
    }
    throw new Error("forced failure");
  }
  async complete(): Promise<CompleteResult> {
    return { text: "" };
  }
}

function makeTaskService(input: {
  store: AgentStore;
  memory: MemoryService;
  model?: ModelPort;
  autoVerify?: boolean;
}): TaskService {
  const idle: ModelPort = {
    modelName: "idle",
    available: true,
    async *chat() {
      yield { type: "done" } as never;
    },
    async complete() {
      return { text: "" };
    },
  };
  const model = input.model ?? idle;
  return new TaskService({
    store: input.store,
    model,
    config: { maxConcurrent: 1, allowWrite: true, autoVerify: input.autoVerify ?? true, models: [], modelsAuto: false } as never,
    memoryService: input.memory,
    resolveKbService: () => ({}) as never,
    agentMaxSteps: 6,
    showReasoning: false,
    maxOutputChars: 2000,
    searchConfig: {} as never,
    onTaskDoneNotice: () => {},
    resolveTaskModel: () => ({ model, name: model.modelName, fallbackFrom: null }),
  });
}

async function seedTaskAttempt(store: AgentStore, sessionId: string, topicId: string): Promise<{ task: any; userMessageId: number }> {
  const userMessageId = store.addMessage({
    sessionId,
    topicId,
    role: "user",
    origin: "system",
    content: "task prompt",
    tokenEstimate: 1,
  });
  const ts = new Date().toISOString();
  const row = store.db
    .query(
      "INSERT INTO tasks(session_id,parent_topic_id,topic_id,prompt,status,created_at,updated_at) VALUES(?1,?2,?2,'p','running',?3,?3)",
    )
    .run(sessionId, topicId, ts);
  const task = store.db.query("SELECT * FROM tasks WHERE id = ?1").get(Number(row.lastInsertRowid));
  return { task, userMessageId };
}

function addEvent(
  store: AgentStore,
  ids: { sessionId: string; topicId: string; userMessageId: number },
  tool: string,
  args: Record<string, unknown>,
  result: string,
  isError = 0,
): void {
  store.db
    .query(
      "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,1,?4,?5,?6,?7,?8,10)",
    )
    .run(ids.sessionId, ids.topicId, ids.userMessageId, tool, JSON.stringify(args), result, isError, new Date().toISOString());
}

async function waitForStatus(service: TaskService, id: number, sessionId: string, status: string): Promise<void> {
  const started = Date.now();
  while (service.getTask(id, sessionId)?.status !== status) {
    if (Date.now() - started > 15000) {
      throw new Error(`task did not reach ${status}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}

function conventionCount(store: AgentStore): number {
  return (store.db.query("SELECT COUNT(*) AS n FROM facts WHERE type = 'convention'").get() as { n: number }).n;
}

function makeRegistry(memory: MemoryService, seeded: { sessionId: string; topicId: string; cwd: string }, disabledTools?: string[]): ToolRegistry {
  const tools = new ToolRegistry({
    cwd: seeded.cwd,
    allowOutsideCwd: false,
    maxOutputChars: 3000,
    autoApprove: ["*"],
    search: { autoApprove: false },
    confirm: async () => "yes",
    memoryService: memory,
    disabledTools,
  } as never);
  tools.setTurnContext({
    sessionId: seeded.sessionId,
    topicId: seeded.topicId,
    userMessageId: 1,
    sessionCwd: seeded.cwd,
    userMessage: "verify",
    userRememberIntent: false,
  } as never);
  return tools;
}

const LESSON = "Run Godot tests through a .tscn harness, because --script does not load autoload singletons.";
const saveCall = (extra: Record<string, unknown> = {}) => ({
  id: "save",
  name: "memory_save",
  arguments: JSON.stringify({
    type: "convention",
    scope: "project",
    content: LESSON,
    applies_to: ["tool:shell"],
    evidence: "task 1; checked the launch script",
    ...extra,
  }),
});

const GODOT_FAIL = "exit_code: 1\nstdout:\nSCRIPT ERROR: Compile Error: Identifier not found: DialogueManager\nstderr:\n(empty)";

describe("task error report", () => {
  test("groups repeats, keeps unresolved errors, and ignores successful reads and other attempts", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ids = { sessionId, topicId, userMessageId };
    const bad = "& 'C:\\Games\\Godot.exe' --headless --path . --script res://tests/check.gd";
    const good = "& 'C:\\Games\\Godot.exe' --headless --path . res://tests/harness.tscn";
    addEvent(store, { ...ids, userMessageId: userMessageId + 1000 }, "shell", { command: "bun old" }, "exit_code: 1\nstderr:\nold attempt");
    addEvent(store, ids, "read_file", { path: "README.md" }, "Identifier not found: only docs text");
    addEvent(store, ids, "shell", { command: bad }, GODOT_FAIL);
    addEvent(store, ids, "shell", { command: bad }, GODOT_FAIL);
    addEvent(store, ids, "shell", { command: good }, "exit_code: 0\nstdout:\nexit=0\nstderr:\n(empty)");
    addEvent(store, ids, "web_fetch", { url: "https://example.test" }, "HTTP 500 from upstream", 1);

    const facts = (makeTaskService({ store, memory }) as any).buildTaskFacts(cwd, topicId, userMessageId, "done");
    expect(facts.errors).toHaveLength(2);
    const godot = facts.errors.find((error: any) => error.tool === "shell");
    expect(godot.occurrences).toBe(2);
    expect(godot.diagnostics).toContain("DialogueManager");
    expect(godot.laterSuccess.invocation).toContain("harness.tscn");
    const fetchError = facts.errors.find((error: any) => error.tool === "web_fetch");
    expect(fetchError.laterSuccess).toBeNull();
    expect(JSON.stringify(facts.errors)).not.toContain("old attempt");
  });

  test("powershell -File runs are paired, and unrecognized commands stay readable", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ids = { sessionId, topicId, userMessageId };
    addEvent(store, ids, "shell", { command: 'powershell -NoProfile -File "$env:TEMP\\d\\run_bad.ps1"' }, GODOT_FAIL);
    addEvent(store, ids, "shell", { command: "Get-Item missing.txt" }, "exit_code: 1\nstderr:\nCannot find path");
    addEvent(store, ids, "shell", { command: 'powershell -NoProfile -Command "exit 0"' }, "exit_code: 0\nstdout:\nok");
    addEvent(store, ids, "shell", { command: 'powershell -NoProfile -File "$env:TEMP\\d\\run_good.ps1"' }, "exit_code: 0\nstdout:\nTests: 3 checks, 0 failures");

    const facts = (makeTaskService({ store, memory }) as any).buildTaskFacts(cwd, topicId, userMessageId, "done");
    expect(facts.errors).toHaveLength(2);
    const script = facts.errors.find((error: any) => error.diagnostics.includes("DialogueManager"));
    expect(script.invocation).toContain("run_bad.ps1");
    expect(script.laterSuccess.invocation).toContain("run_good.ps1");
    const cmdlet = facts.errors.find((error: any) => error.diagnostics.includes("Cannot find path"));
    expect(cmdlet.invocation).toContain("Get-Item missing.txt");
    expect(cmdlet.laterSuccess).toBeNull();
  });

  test("a later unresolved repeat clears the success hint", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId } = seed(store);
    const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ids = { sessionId, topicId, userMessageId };
    addEvent(store, ids, "shell", { command: "bun test" }, "exit_code: 1\nstderr:\nTIMED OUT");
    addEvent(store, ids, "shell", { command: "bun test" }, "exit_code: 0\nstdout:\nok");
    addEvent(store, ids, "shell", { command: "bun test" }, "exit_code: 1\nstderr:\nTIMED OUT");
    const { errors } = (makeTaskService({ store, memory }) as any).collectTaskErrors(topicId, userMessageId);
    expect(errors).toHaveLength(1);
    expect(errors[0].occurrences).toBe(2);
    expect(errors[0].laterSuccess).toBeNull();
  });

  test("keeps every error for review but caps how many the report prints", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId } = seed(store);
    const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    for (let i = 0; i < 14; i += 1) {
      addEvent(store, { sessionId, topicId, userMessageId }, "web_fetch", {}, `failure ${String.fromCharCode(97 + i).repeat(8)} ${"x".repeat(500)}`, 1);
    }
    const service = makeTaskService({ store, memory }) as any;
    const { errors, omitted } = service.collectTaskErrors(topicId, userMessageId);
    expect(errors).toHaveLength(14);
    expect(omitted).toBe(0);
    const text = service.renderTaskErrors({ errors, errorsOmitted: omitted }).join("\n");
    expect(text.length).toBeLessThan(7000);
    const shown = (text.match(/\[event /g) ?? []).length;
    expect(text).toContain(`+${14 - shown} more distinct error(s)`);
  });

  test("real run: executor cannot write memory; the dispatcher gets the errors and the review guide", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const model = new ScriptedModel([
      { toolCalls: [{ id: "c1", name: "shell", args: { command: "Write-Output 'Identifier not found: AppContext'; exit 1" } }] },
      { toolCalls: [{ id: "c2", name: "memory_save", args: JSON.parse(saveCall().arguments) }] },
      { content: "done" },
    ]);
    const service = makeTaskService({ store, memory, model });
    const taskId = service.createTask(seeded.sessionId, seeded.topicId, "run tests");
    await waitForStatus(service, taskId, seeded.sessionId, "pending_review");

    expect(model.seenTools).toContain("memory_search");
    expect(model.seenTools).not.toContain("memory_save");
    // Executors copy raw errors; diagnosing them is the dispatcher's job.
    expect(model.seenPrompt).toContain("error text copied verbatim");
    expect(model.seenPrompt).not.toContain("its root cause");
    // Dispatcher leads are advice; they must not turn into a file boundary.
    expect(model.seenPrompt).toContain("is advice from the dispatcher, not a requirement");
    expect(model.seenPrompt).not.toContain("strictly within the files your contract names");
    // Parallel executors test their own change; the dispatcher runs the full suite.
    expect(model.seenPrompt).toContain("Test only what you changed");
    expect(model.seenPrompt).toContain("If no existing test covers your change, that is not a pass");
    expect(model.seenTools).not.toContain("memory_forget");
    // Reviewing is the dispatcher's job; executors only report.
    expect(model.seenTools).not.toContain("task_error_review");
    expect(service.getTask(taskId, seeded.sessionId)!.error_review_state).toBe("required");
    expect(() => service.verifyTask(taskId, seeded.sessionId, "accept")).toThrow("unreviewed error");
    expect(conventionCount(store)).toBe(0);
    const text = service.batchVerificationText({ taskId, sessionId: seeded.sessionId })!;
    expect(text).toContain("Identifier not found: AppContext");
    expect(text).toContain("EXPERIENCE REVIEW");
    expect(text).toContain("task_verify");
    expect(service.consumeTopicInbox(seeded.topicId)).not.toContain("EXPERIENCE REVIEW");
  });

  test("without auto-verification the inbox carries the errors", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const model = new ScriptedModel([
      { toolCalls: [{ id: "c1", name: "shell", args: { command: "Write-Output 'Identifier not found: AppContext'; exit 1" } }] },
      { content: "done" },
    ]);
    const service = makeTaskService({ store, memory, model, autoVerify: false });
    const taskId = service.createTask(seeded.sessionId, seeded.topicId, "run tests");
    await waitForStatus(service, taskId, seeded.sessionId, "pending_review");
    const inbox = service.consumeTopicInbox(seeded.topicId);
    expect(inbox).toContain("Identifier not found: AppContext");
    expect(inbox).toContain("EXPERIENCE REVIEW");
  });

  test("failed tasks report errors; clean tasks get no review guide", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const failing = makeTaskService({ store, memory, model: new FailingAfterToolsModel() });
    const failedId = failing.createTask(seeded.sessionId, seeded.topicId, "run then crash");
    await waitForStatus(failing, failedId, seeded.sessionId, "failed");
    const failedText = failing.batchVerificationText({ taskId: failedId, sessionId: seeded.sessionId })!;
    expect(failedText).toContain("ERRORS (program-recorded");
    expect(failedText).toContain("EXPERIENCE REVIEW");
    // Failed tasks skip task_verify, so they block new dispatches instead.
    expect(failing.errorReviewDispatchBlock(seeded.sessionId, seeded.topicId)).toContain(`#${failedId}`);
    expect(failing.buildPendingVerificationBlock(seeded.sessionId)).toContain(`task #${failedId}`);
    const count = JSON.parse(failing.getTask(failedId, seeded.sessionId)!.facts_json!).errors.length;
    failing.reviewTaskErrors(failedId, seeded.sessionId, [
      { errors: Array.from({ length: count }, (_, i) => i + 1), decision: "not_saved", reason: "artificial failure in a test fixture" },
    ]);
    expect(failing.errorReviewDispatchBlock(seeded.sessionId, seeded.topicId)).toBeNull();

    const clean = makeTaskService({ store, memory, model: new ScriptedModel([{ content: "done" }]) });
    const cleanId = clean.createTask(seeded.sessionId, seeded.topicId, "say done");
    await waitForStatus(clean, cleanId, seeded.sessionId, "pending_review");
    expect(clean.batchVerificationText({ taskId: cleanId, sessionId: seeded.sessionId })).not.toContain("EXPERIENCE REVIEW");
  });

  test("a batch is reviewed once with every member's errors", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId } = seed(store);
    const service = makeTaskService({ store, memory }) as any;
    const taskIds: number[] = [];
    for (const message of ["first failure", "second failure"]) {
      const { task } = await seedTaskAttempt(store, sessionId, topicId);
      const facts = {
        files: [],
        claimRefusals: [],
        observations: null,
        errors: [{ eventIds: [1], tool: "shell", occurrences: 1, invocation: "bun test", diagnostics: message, laterSuccess: null }],
        builtAt: "",
      };
      store.db
        .query("UPDATE tasks SET batch_id = 'b1', status = 'pending_review', result = 'r', facts_json = ?1 WHERE id = ?2")
        .run(JSON.stringify(facts), task.id);
      taskIds.push(task.id);
    }
    const text = service.batchVerificationText({ taskId: taskIds[0], sessionId }) as string;
    expect(text).toContain("first failure");
    expect(text).toContain("second failure");
    expect(text.split("EXPERIENCE REVIEW").length - 1).toBe(1);
    // The full suite is run once per batch by the dispatcher, not per task.
    expect(text.split("FULL TEST SUITE").length - 1).toBe(1);
    // An unattributed failure must not be pinned on one task.
    expect(text).toContain("do not assume a single task is at fault");
    expect(text).toContain("UNVERIFIED BEHAVIOR");
    // A cancelled member must not surface errors of an earlier attempt.
    store.db.query("UPDATE tasks SET status = 'cancelled' WHERE batch_id = 'b1'").run();
    expect(service.batchVerificationText({ taskId: taskIds[0], sessionId })).not.toContain("first failure");
  });

  test("dispatcher save is deduplicated, supersedable, never revives a rejection, and reaches the next contract", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const tools = makeRegistry(memory, seeded);
    const first = await tools.run(saveCall());
    expect(first.output).toContain("saved fact #");
    const id = Number(/#(\d+)/.exec(first.output)![1]);
    const contract = (SessionRuntime.prototype as any).buildTaskContract.call(
      { ctx: { store, memoryService: memory } },
      seeded.sessionId,
      seeded.cwd,
      seeded.topicId,
      "请运行测试并调试启动失败",
      null,
      undefined,
    ) as string;
    expect(contract).toContain(".tscn harness");
    expect(contract).toContain("unverified hint");

    expect((await tools.run(saveCall())).output).toContain(`equivalent convention #${id}`);
    expect(conventionCount(store)).toBe(1);
    expect((await tools.run(saveCall({ supersedes_id: id }))).output).toContain("saved fact #");
    expect(conventionCount(store)).toBe(2);

    store.db.query("UPDATE facts SET status = 'rejected', valid_to = '2027-01-01' WHERE type = 'convention'").run();
    expect((await tools.run(saveCall())).output).toContain("already rejected");
    expect(conventionCount(store)).toBe(2);
  });

  test("the gate refuses every verdict until each error has a valid decision", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const { sessionId, topicId } = seeded;
    const service = makeTaskService({ store, memory });
    const { task } = await seedTaskAttempt(store, sessionId, topicId);
    const error = (message: string) => ({ eventIds: [1], tool: "shell", occurrences: 1, invocation: "bun test", diagnostics: message, laterSuccess: null });
    store.db
      .query("UPDATE tasks SET status = 'pending_review', error_review_state = 'required', facts_json = ?1 WHERE id = ?2")
      .run(JSON.stringify({ files: [], claimRefusals: [], observations: null, errors: [error("alpha"), error("beta")], builtAt: "" }), task.id);
    const reason = "one-off typo in a throwaway command";
    for (const verdict of ["accept", "revise", "continue"] as const) {
      expect(() => service.verifyTask(task.id, sessionId, verdict, "x")).toThrow("unreviewed error");
    }
    expect(service.reviewTaskErrors(task.id, sessionId)).toContain("beta");
    const review = (items: any[]) => () => service.reviewTaskErrors(task.id, sessionId, items);
    expect(review([{ errors: [1], decision: "not_saved", reason }])).toThrow("still missing:\nE2");
    expect(review([{ errors: [1, 3], decision: "not_saved", reason }])).toThrow("unknown error E3");
    expect(review([{ errors: [1, 1], decision: "not_saved", reason }])).toThrow("reviewed twice");
    expect(review([{ errors: [1, 2], decision: "not_saved", reason: " " }])).toThrow("concrete reason");
    expect(review([{ errors: [1, 2], decision: "saved", factId: 9999, reason }])).toThrow("existing, valid convention");
    expect(service.getTask(task.id, sessionId)!.error_review_state).toBe("required");

    const saved = await makeRegistry(memory, seeded).run(saveCall());
    const factId = Number(/#(\d+)/.exec(saved.output)![1]);
    store.db.query("UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1").run(factId);
    expect(review([{ errors: [1, 2], decision: "saved", factId, reason }])).toThrow("use already_covered");
    review([
      { errors: [1], decision: "already_covered", factId, reason },
      { errors: [2], decision: "not_saved", reason },
    ])();
    const row = service.getTask(task.id, sessionId)!;
    expect(row.error_review_state).toBe("done");
    expect(JSON.parse(row.error_review_json!)[0].reviews).toHaveLength(2);
    expect(service.verifyTask(task.id, sessionId, "accept")).toBe(`task #${task.id} accepted`);
  });

  test("the review tool passes decisions through and reports refusals as failures", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const seeded = seed(store);
    const seen: unknown[] = [];
    const tools = new ToolRegistry({
      cwd: seeded.cwd,
      maxOutputChars: 3000,
      autoApprove: [],
      search: { autoApprove: false },
      confirm: async () => "no",
      memoryService: memory,
      onTaskErrorReview: (id: number, reviews: unknown) => {
        seen.push([id, reviews]);
        return "recorded";
      },
      onTaskVerify: () => {
        throw new Error("refused: unreviewed");
      },
    } as never);
    const call = (name: string, args: unknown) => tools.run({ id: "c", name, arguments: JSON.stringify(args) });
    const ok = await call("task_error_review", { id: 7, reviews: [{ errors: [1], decision: "saved", fact_id: 3, reason: "r" }] });
    expect(ok.output).toContain("recorded");
    expect(seen).toEqual([[7, [{ errors: [1], decision: "saved", factId: 3, reason: "r" }]]]);
    expect((await call("task_error_review", { id: 7, reviews: [{ errors: [1], decision: "skip", reason: "r" }] })).ok).toBe(false);
    expect((await call("task_verify", { id: 7, verdict: "accept" })).ok).toBe(false);
  });

  test("disabled tools are hidden and refused even with approve-all", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const tools = makeRegistry(memory, seed(store), ["memory_save"]);
    expect(tools.getSchemas().some((tool) => tool.function.name === "memory_save")).toBe(false);
    const result = await tools.run(saveCall());
    expect(result.ok).toBe(false);
    expect(result.output).toContain("tool disabled in this context");
    expect(conventionCount(store)).toBe(0);
  });

  test("does not skip interleaved failures from other families", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const service = makeTaskService({ store, memory });
    const events = [
      {
        id: 1,
        toolName: "shell",
        operationFamily: "shell:godot",
        operationTarget: "res://tests/a.gd",
        commandText: "godot --script a.gd",
        invocationSummary: "godot --script a.gd",
        diagnostics: "Identifier not found: X",
        failed: true,
        eventScore: 8,
      },
      {
        id: 2,
        toolName: "shell",
        operationFamily: "shell:python",
        operationTarget: "patch.py",
        commandText: "python patch.py",
        invocationSummary: "python patch.py",
        diagnostics: "Traceback",
        failed: true,
        eventScore: 4,
      },
      {
        id: 3,
        toolName: "shell",
        operationFamily: "shell:godot",
        operationTarget: "res://tests/harness.tscn",
        commandText: "godot harness.tscn",
        invocationSummary: "godot harness.tscn",
        diagnostics: "(empty)",
        failed: false,
        eventScore: 8,
      },
      {
        id: 4,
        toolName: "shell",
        operationFamily: "shell:python",
        operationTarget: "patch.py",
        commandText: "python patch.py",
        invocationSummary: "python patch.py",
        diagnostics: "(empty)",
        failed: false,
        eventScore: 4,
      },
    ];
    const pairs = (service as any).buildExperienceCandidates(events) as Array<{
      failureEventId: number;
      successEventId: number;
      operationFamily: string;
    }>;
    expect(pairs.some((pair) => pair.failureEventId === 1 && pair.successEventId === 3)).toBe(true);
    expect(pairs.some((pair) => pair.failureEventId === 2 && pair.successEventId === 4)).toBe(true);
  });

  test("filters bogus shell families from here-strings, assignments, cmdlets, and inline scripts", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId } = seed(store);
    const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ts = new Date().toISOString();
    const commands = [
      "$OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "@'\n&\"newspaper_editor\"\n'@",
      "@\"\n&\"halloway\"\n\"@",
      "# comment only",
      "cd D:\\clickfarm; Select-String -Path a -Pattern b",
      "$root = Join-Path $env:TEMP \"cf\"",
      "python -c \"print('&\\\"market_manager_welcome\\\"')\"",
    ];
    let step = 1;
    for (const command of commands) {
      store.db
        .query(
          "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,?4,'shell',?5,?6,1,?7,10)",
        )
        .run(sessionId, topicId, userMessageId, step, JSON.stringify({ command }), "exit_code: 1\nstderr:\nParse Error:", ts);
      step += 1;
    }
    const realCmd = "$root = 'D:\\clickfarm'; & (Join-Path $root 'run_tests.ps1') --headless --path . res://tests/harness.tscn";
    store.db
      .query(
        "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,?4,'shell',?5,?6,1,?7,10)",
      )
      .run(sessionId, topicId, userMessageId, step, JSON.stringify({ command: realCmd }), "exit_code: 1\nstderr:\nTIMED OUT", ts);
    const digests = (makeTaskService({ store, memory }) as any).collectExperienceEventDigests(topicId, userMessageId) as Array<{
      operationFamily: string;
    }>;
    const families = digests.map((item) => item.operationFamily).filter(Boolean);
    expect(families.some((family) => family === "shell:run_tests.ps1")).toBe(true);
    for (const bad of [
      "shell:@",
      "shell:$outputencoding",
      "shell:[console]::outputencoding",
      "shell:#",
      "shell:cd",
      "shell:$root",
      "shell:$code",
      "shell:(join-path",
      "shell:select-string",
      "shell:newspaper_editor",
      "shell:halloway",
      "shell:market_manager_welcome",
      "shell:unknown",
    ]) {
      expect(families.includes(bad)).toBe(false);
    }
  });

});

test("failed edit matches stay one error even though their hints differ", async () => {
  const store = await makeStore();
  const { sessionId, topicId } = seed(store);
  const service = makeTaskService({ store, memory: makeMemory(store) });
  const { userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
  const ids = { sessionId, topicId, userMessageId };
  const head = "exact unique match required, found 0 matches at lines (none)\n";
  for (const hint of [
    "Closest text in the file, lines 3-3 (nothing was edited):\n<<<\nalpha\n>>>",
    "Closest text in the file, lines 9-9 (nothing was edited):\n<<<\nbravo\n>>>",
    "No similar text found in this file; check the path and re-read the file.",
  ]) {
    addEvent(store, ids, "edit_file", { path: "a.ts", old_string: hint, new_string: "x" }, head + hint, 1);
  }
  const { errors } = (service as any).collectTaskErrors(topicId, userMessageId);
  expect(errors).toHaveLength(1);
  expect(errors[0].occurrences).toBe(3);
  expect(errors[0].diagnostics).toContain("alpha");
});
