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
import { runAgentLoop } from "../src/agent/loop";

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

class AuxModelStub implements ModelPort {
  readonly modelName = "aux-stub";
  readonly available = true;
  public completeCalls = 0;
  public lastPrompt = "";
  constructor(private readonly completeImpl: (prompt: string) => string) {}
  async *chat(_messages: ChatMessage[], _opts?: ChatOptions): AsyncIterable<StreamEvent> {
    yield { type: "done" };
  }
  async complete(messages: ChatMessage[]): Promise<CompleteResult> {
    this.completeCalls += 1;
    this.lastPrompt = messages[0]?.content ?? "";
    return { text: this.completeImpl(this.lastPrompt) };
  }
}

class ScriptedModel implements ModelPort {
  readonly modelName = "scripted";
  readonly available = true;
  private idx = 0;
  constructor(private readonly turns: Array<{ toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; content?: string }>) {}
  async *chat(): AsyncIterable<StreamEvent> {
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

function makeTaskService(input: { store: AgentStore; memory: MemoryService; auxModel?: ModelPort }): TaskService {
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
  return new TaskService({
    store: input.store,
    model: idle,
    config: { maxConcurrent: 1, allowWrite: true, autoVerify: false, models: [], modelsAuto: false } as never,
    memoryService: input.memory,
    resolveKbService: () => ({}) as never,
    agentMaxSteps: 3,
    showReasoning: false,
    maxOutputChars: 2000,
    searchConfig: {} as never,
    onTaskDoneNotice: () => {},
    resolveTaskModel: () => ({ model: idle, name: "idle", fallbackFrom: null }),
    auxModel: input.auxModel,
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

describe("task experience distillation", () => {
  test("distills hidden failure->success, surfaces as unverified, and injects on shell call", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { task, userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ts = new Date().toISOString();
    store.db
      .query(
        "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,1,'shell',?4,?5,0,?6,10)",
      )
      .run(
        sessionId,
        topicId,
        userMessageId,
        JSON.stringify({ command: "bun test -- --watch" }),
        "exit_code: 0\nstdout:\n(empty)\nstderr:\nIdentifier not found: SingletonX",
        ts,
      );
    store.db
      .query(
        "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,2,'shell',?4,?5,0,?6,10)",
      )
      .run(
        sessionId,
        topicId,
        userMessageId,
        JSON.stringify({ command: "bun test -- --watch" }),
        "exit_code: 0\nstdout:\nall good\nstderr:\n(empty)",
        ts,
      );
    const eventIds = (
      store.db.query("SELECT id FROM tool_events WHERE topic_id = ?1 AND user_message_id = ?2 ORDER BY id").all(topicId, userMessageId) as Array<{ id: number }>
    ).map((row) => row.id);
    const aux = new AuxModelStub(
      () =>
        `{"lessons":[{"content":"For repeated shell test commands, prefer the project entrypoint that loads runtime context before debugging missing symbols.","applies_to":["tool:shell"],"event_ids":[${eventIds[0]},${eventIds[1]}]}]}`,
    );
    const service = makeTaskService({ store, memory, auxModel: aux });
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId,
      attemptId: 1,
      finalStatus: "pending_review",
    });

    const convention = store.db
      .query("SELECT id,status,content,applies_to FROM facts WHERE type='convention' ORDER BY id DESC LIMIT 1")
      .get() as { id: number; status: string; content: string; applies_to: string };
    expect(convention.status).toBe("proposed");
    expect(convention.content).toContain("project entrypoint");

    const contract = (SessionRuntime.prototype as any).buildTaskContract.call(
      { ctx: { store, memoryService: memory } },
      sessionId,
      cwd,
      topicId,
      "Please run tests and debug startup errors",
      null,
      undefined,
    ) as string;
    expect(contract).toContain("RELEVANT PROJECT/USER EXPERIENCE");
    expect(contract).toContain("unverified hint");

    const tools = new ToolRegistry({
      cwd,
      allowOutsideCwd: false,
      maxOutputChars: 3000,
      autoApprove: ["*"],
      search: { autoApprove: false },
      confirm: async () => "yes",
    } as never);
    const model = new ScriptedModel([{ toolCalls: [{ id: "s1", name: "shell", args: { command: "$PSVersionTable.PSVersion.Major" } }] }, { content: "done" }]);
    const result = await runAgentLoop({
      model,
      tools,
      baseMessages: [{ role: "user", content: "run shell" }],
      maxSteps: 4,
      showReasoning: false,
      onContent: () => undefined,
      onReasoning: () => undefined,
      onToolTrace: () => undefined,
      onToolEvent: async () => undefined,
      conventions: {
        cwd,
        lookup: ({ toolName, paths }) => memory.lookupConventions({ sessionCwd: cwd, toolName, paths }),
      },
    });
    const toolMessage = result.messages.find((msg) => msg.role === "tool" && msg.tool_call_id === "s1");
    expect(toolMessage?.content ?? "").toContain("unverified");
    expect(aux.completeCalls).toBe(1);
  });

  test("skips model call when no failure->success candidates and skips cancelled attempts", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { task, userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const aux = new AuxModelStub(() => '{"lessons":[]}');
    const service = makeTaskService({ store, memory, auxModel: aux });
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId,
      attemptId: 1,
      finalStatus: "pending_review",
    });
    expect(aux.completeCalls).toBe(0);
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId,
      attemptId: 1,
      finalStatus: "cancelled",
    });
    expect(aux.completeCalls).toBe(0);
  });

  test("rejects malformed lessons, dedupes active, and never resurrects rejected", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { task, userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ts = new Date().toISOString();
    for (let i = 0; i < 2; i += 1) {
      store.db
        .query(
          "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,?4,'shell',?5,?6,0,?7,10)",
        )
        .run(
          sessionId,
          topicId,
          userMessageId,
          i + 1,
          JSON.stringify({ command: "bun test" }),
          i === 0 ? "exit_code: 0\nstderr:\nTIMED OUT waiting for child" : "exit_code: 0\nstderr:\n(empty)",
          ts,
        );
    }
    const ids = (
      store.db.query("SELECT id FROM tool_events WHERE topic_id = ?1 AND user_message_id = ?2 ORDER BY id").all(topicId, userMessageId) as Array<{ id: number }>
    ).map((row) => row.id);
    const baseContent = "Run bun test from the project root and avoid shell timeout defaults for long suites.";
    memory.saveFact({
      type: "convention",
      scope: "project",
      content: baseContent,
      appliesTo: ["tool:shell"],
      topicId,
      sessionCwd: cwd,
      evidence: "seed active",
    });
    const rejected = memory.saveFact({
      type: "convention",
      scope: "project",
      content: "Use test --magic once per task.",
      appliesTo: ["tool:shell"],
      topicId,
      sessionCwd: cwd,
      evidence: "seed rejected",
    });
    memory.rejectFact(rejected.id);

    const aux = new AuxModelStub(
      () =>
        `{"lessons":[{"content":"${baseContent}","applies_to":["tool:shell"],"event_ids":[${ids[0]},${ids[1]}]},{"content":"Use test --magic once per task.","applies_to":["tool:shell"],"event_ids":[${ids[0]},${ids[1]}]},{"content":"bad","applies_to":["tool:shell"],"event_ids":[999,1000]}]}`,
    );
    const service = makeTaskService({ store, memory, auxModel: aux });
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId,
      attemptId: 1,
      finalStatus: "pending_review",
    });
    const count = store.db
      .query("SELECT COUNT(*) as n FROM facts WHERE type = 'convention' AND valid_to IS NULL")
      .get() as { n: number };
    expect(count.n).toBe(1);
  });

  test("processes only the current attempt events and tolerates aux failures", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { task } = await seedTaskAttempt(store, sessionId, topicId);
    const oldMsg = store.addMessage({
      sessionId,
      topicId,
      role: "user",
      origin: "system",
      content: "old attempt",
      tokenEstimate: 1,
    });
    const newMsg = store.addMessage({
      sessionId,
      topicId,
      role: "user",
      origin: "system",
      content: "new attempt",
      tokenEstimate: 1,
    });
    const ts = new Date().toISOString();
    for (const [step, msgId] of [
      [1, oldMsg],
      [2, oldMsg],
      [1, newMsg],
      [2, newMsg],
    ] as Array<[number, number]>) {
      store.db
        .query(
          "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,?4,'shell',?5,?6,0,?7,10)",
        )
        .run(
          sessionId,
          topicId,
          msgId,
          step,
          JSON.stringify({ command: msgId === oldMsg ? "bun old" : "bun new" }),
          step === 1 ? "exit_code: 0\nstderr:\nTIMED OUT" : "exit_code: 0\nstderr:\n(empty)",
          ts,
        );
    }
    const newIds = (
      store.db.query("SELECT id FROM tool_events WHERE user_message_id = ?1 ORDER BY id").all(newMsg) as Array<{ id: number }>
    ).map((row) => row.id);
    const aux = new AuxModelStub(
      () =>
        `{"lessons":[{"content":"For bun new commands, raise timeout and rerun after adjusting setup.","applies_to":["tool:shell"],"event_ids":[${newIds[0]},${newIds[1]}]}]}`,
    );
    const service = makeTaskService({ store, memory, auxModel: aux });
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId: newMsg,
      attemptId: 2,
      finalStatus: "pending_review",
    });
    expect(aux.lastPrompt).toContain(`${newIds[0]} -> ${newIds[1]}`);
    expect(aux.lastPrompt.includes("bun old")).toBe(false);

    const failingAux: ModelPort = {
      modelName: "aux-fail",
      available: true,
      async *chat() {
        yield { type: "done" } as never;
      },
      async complete() {
        throw new Error("aux down");
      },
    };
    const serviceWithFailingAux = makeTaskService({ store, memory, auxModel: failingAux });
    await expect(
      (serviceWithFailingAux as any).distillExperienceFromAttempt({
        task,
        taskCwd: cwd,
        userMessageId: newMsg,
        attemptId: 3,
        finalStatus: "pending_review",
      }),
    ).resolves.toBeUndefined();
  });

  test("ignores read_file false positives and collapses shell retry chain with changed command family", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const { task, userMessageId } = await seedTaskAttempt(store, sessionId, topicId);
    const ts = new Date().toISOString();
    store.db
      .query(
        "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,1,'read_file',?4,?5,0,?6,10)",
      )
      .run(
        sessionId,
        topicId,
        userMessageId,
        JSON.stringify({ path: "README.md" }),
        "0 failures. Example text: Identifier not found: this is expected docs text.",
        ts,
      );
    const failCommand =
      "$godot = 'C:\\\\Games\\\\Godot.exe'; & $godot --headless --path . --script res://tests/tmp_oldsave_check.gd; exit 1";
    const midCommand =
      "$godot = 'C:\\\\Games\\\\Godot.exe'; & $godot --headless --path . --script res://tests/tmp_oldsave_check.gd; exit 1";
    const successCommand =
      "$godot = 'C:\\\\Games\\\\Godot.exe'; Start-Process -FilePath $godot -ArgumentList '--headless --path . res://tests/harness.tscn' -Wait; exit 0";
    for (const [step, command, result] of [
      [2, failCommand, "exit_code: 1\nstdout:\nSCRIPT ERROR: Compile Error: Identifier not found: DialogueManager\nstderr:\n(empty)"],
      [3, midCommand, "exit_code: 1\nstdout:\nSCRIPT ERROR: Compile Error: Identifier not found: DialogueManager\nstderr:\n(empty)"],
      [4, successCommand, "exit_code: 0\nstdout:\nexit=0\nstderr:\n(empty)"],
    ] as Array<[number, string, string]>) {
      store.db
        .query(
          "INSERT INTO tool_events(session_id,topic_id,user_message_id,step,tool_name,arguments,result,is_error,created_at,duration_ms) VALUES(?1,?2,?3,?4,'shell',?5,?6,0,?7,10)",
        )
        .run(sessionId, topicId, userMessageId, step, JSON.stringify({ command }), result, ts);
    }
    const aux = new AuxModelStub((prompt) => {
      const m = /-\s+(\d+)\s+->\s+(\d+)\s+family=shell:godot/i.exec(prompt);
      if (!m?.[1] || !m?.[2]) {
        return '{"lessons":[]}';
      }
      return `{"lessons":[{"content":"When Godot --script fails with Identifier not found for autoloads, run a .tscn harness instead.","applies_to":["tool:shell"],"event_ids":[${m[1]},${m[2]}]}]}`;
    });
    const service = makeTaskService({ store, memory, auxModel: aux });
    await (service as any).distillExperienceFromAttempt({
      task,
      taskCwd: cwd,
      userMessageId,
      attemptId: 1,
      finalStatus: "pending_review",
    });
    expect(aux.lastPrompt.includes("family=read_file")).toBe(false);
    expect(aux.lastPrompt).toContain("retries=1");
    expect(aux.lastPrompt).toContain("shell:godot");
    expect(aux.lastPrompt).toContain("harness.tscn");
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

  test("real task execution path distills and feeds next contract", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId, cwd } = seed(store);
    const scripted = new ScriptedModel([
      {
        toolCalls: [
          {
            id: "c1",
            name: "shell",
            args: {
              command:
                "$godot = 'C:\\\\Games\\\\Godot.exe'; & $godot --headless --path . --script res://tests/tmp_oldsave_check.gd; exit 1",
              timeoutSec: 30,
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "c2",
            name: "shell",
            args: {
              command:
                "$godot = 'C:\\\\Games\\\\Godot.exe'; Start-Process -FilePath $godot -ArgumentList '--headless --path . res://tests/harness.tscn' -Wait; exit 0",
              timeoutSec: 30,
            },
          },
        ],
      },
      { content: "done" },
    ]);
    const aux = new AuxModelStub((prompt) => {
      const m = /-\s+(\d+)\s+->\s+(\d+)\s+family=shell:godot/i.exec(prompt);
      if (!m?.[1] || !m?.[2]) {
        return '{"lessons":[]}';
      }
      return `{"lessons":[{"content":"For Godot headless test launches, prefer a .tscn harness instead of --script when autoload symbols are required.","applies_to":["tool:shell"],"event_ids":[${m[1]},${m[2]}]}]}`;
    });
    const service = new TaskService({
      store,
      model: scripted,
      config: { maxConcurrent: 1, allowWrite: true, autoVerify: false, models: [], modelsAuto: false } as never,
      memoryService: memory,
      resolveKbService: () => ({}) as never,
      agentMaxSteps: 6,
      showReasoning: false,
      maxOutputChars: 2000,
      searchConfig: {} as never,
      onTaskDoneNotice: () => {},
      resolveTaskModel: () => ({ model: scripted, name: "scripted", fallbackFrom: null }),
      auxModel: aux,
    });
    const taskId = service.createTask(sessionId, topicId, "run and fix launch path");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const row = service.getTask(taskId, sessionId);
        if (row?.status === "pending_review") {
          clearInterval(timer);
          resolvePromise();
          return;
        }
        if (Date.now() - started > 15000) {
          clearInterval(timer);
          rejectPromise(new Error("task did not finish in time"));
        }
      }, 100);
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    const convention = store.db
      .query("SELECT status, content FROM facts WHERE type = 'convention' ORDER BY id DESC LIMIT 1")
      .get() as { status: string; content: string };
    expect(convention.status).toBe("proposed");
    expect(convention.content).toContain(".tscn harness");
    const contract = (SessionRuntime.prototype as any).buildTaskContract.call(
      { ctx: { store, memoryService: memory } },
      sessionId,
      cwd,
      topicId,
      "请运行测试并调试启动失败",
      null,
      undefined,
    ) as string;
    expect(contract).toContain("unverified hint");
    expect(contract).toContain(".tscn harness");
  });

  test("failed task with valid pairs still distills once", async () => {
    const store = await makeStore();
    const memory = makeMemory(store);
    const { sessionId, topicId } = seed(store);
    const failingModel = new FailingAfterToolsModel();
    const aux = new AuxModelStub((prompt) => {
      const m = /-\s+(\d+)\s+->\s+(\d+)\s+family=shell:godot/i.exec(prompt);
      if (!m?.[1] || !m?.[2]) {
        return '{"lessons":[]}';
      }
      return `{"lessons":[{"content":"For Godot launch checks, switch from --script to a .tscn harness when autoload symbols are needed.","applies_to":["tool:shell"],"event_ids":[${m[1]},${m[2]}]}]}`;
    });
    const service = new TaskService({
      store,
      model: failingModel,
      config: { maxConcurrent: 1, allowWrite: true, autoVerify: false, models: [], modelsAuto: false } as never,
      memoryService: memory,
      resolveKbService: () => ({}) as never,
      agentMaxSteps: 6,
      showReasoning: false,
      maxOutputChars: 2000,
      searchConfig: {} as never,
      onTaskDoneNotice: () => {},
      resolveTaskModel: () => ({ model: failingModel, name: "failing-scripted", fallbackFrom: null }),
      auxModel: aux,
    });
    const taskId = service.createTask(sessionId, topicId, "run then crash");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const row = service.getTask(taskId, sessionId);
        if (row?.status === "failed") {
          clearInterval(timer);
          resolvePromise();
          return;
        }
        if (Date.now() - started > 15000) {
          clearInterval(timer);
          rejectPromise(new Error("task did not fail in time"));
        }
      }, 100);
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    const rows = store.db
      .query("SELECT status, content FROM facts WHERE type = 'convention' ORDER BY id DESC LIMIT 5")
      .all() as Array<{ status: string; content: string }>;
    expect(rows.some((row) => row.status === "proposed" && row.content.includes(".tscn harness"))).toBe(true);
    expect(aux.completeCalls).toBe(1);
  });
});
