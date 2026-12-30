import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  collectChainTaskSignals,
  collectUnsteeredFailureSignals,
  planSupervisorAction,
  shouldParkChain,
  type SupervisorHealthOutput,
  type SupervisorPlanConfig,
  type SupervisorSnapshot,
} from "../src/server/supervisorPlan";
import { computeChainUiStatus, summarizePatrolWorkspaces } from "../src/server/sessionSummaries";
import {
  applyCompletedChainReset,
  buildSupervisorPrompt,
  createSupervisorSemaphore,
  isParkSupervisorChainNoop,
  isSupervisorResultCurrent,
  parkSupervisorChain,
  runSupervisorHealthCheck,
  runSupervisorLocalPhaseForTest,
  runSupervisorWatchdogScan,
  setSupervisorLongCallsForTest,
  setSupervisorQueuedUserMessageForTest,
  shouldPreserveParkedChainForAutoRoute,
  shouldStartSupervisorCheck,
  supervisorStaleReason,
  teardownSupervisorChainMemory,
} from "../src/server/ws";
import { parseTopicTodos } from "../src/topics/topics";
import { ToolRegistry } from "../src/tools";

const supervisorKeysToReset = new Set<string>();
const supervisorSessionsToReset = new Set<string>();

function trackSupervisorKey(sessionId: string, topicId: string): void {
  supervisorKeysToReset.add(`${sessionId}:${topicId}`);
  supervisorSessionsToReset.add(sessionId);
}

afterEach(() => {
  for (const key of supervisorKeysToReset) {
    const [sessionId, topicId] = key.split(":");
    if (sessionId && topicId) {
      teardownSupervisorChainMemory(sessionId, topicId);
    }
  }
  for (const sessionId of supervisorSessionsToReset) {
    setSupervisorQueuedUserMessageForTest(sessionId, false);
  }
  supervisorKeysToReset.clear();
  supervisorSessionsToReset.clear();
  mock.restore();
});

const cfg: SupervisorPlanConfig = {
  debounceSeconds: 30,
  patrolStartSeconds: 300,
  chainIdleSeconds: 120,
  autoContinueMaxMinutes: 360,
  autoContinueHardMaxTurns: 100,
  modelHardMaxMinutes: 30,
  modelSuspectSeconds: 180,
};

function baseSnapshot(overrides: Partial<SupervisorSnapshot> = {}): SupervisorSnapshot {
  const nowMs = 1_000_000;
  return {
    sessionId: "s1",
    topicId: "t1",
    nowMs,
    chainActive: true,
    chainStartedAtMs: nowMs - 10_000,
    continuationTurns: 1,
    openTodoCount: 2,
    doneTodoCount: 1,
    totalTodoCount: 3,
    hasOpenNonBlockedTodos: true,
    openTodoItems: [
      { content: "finish mvp", status: "in_progress" },
      { content: "ship report", status: "pending" },
    ],
    turnJustEnded: false,
    turnRunning: false,
    lastCheckAtMs: null,
    checkRunning: false,
    hasPendingApproval: false,
    hasQueuedUserMessage: false,
    hasRunningOrQueuedTask: false,
    idleProgressAllowed: true,
    chainStoppedUntilUser: false,
    hardStopRequested: false,
    queuedCancelRequested: false,
    userOriginMessageArrived: false,
    chainIdleSeconds: 0,
    repeatedFailureSignals: [],
    taskAnomalySignals: [],
    runningCalls: [],
    ...overrides,
  };
}

describe("A) no miss", () => {
  test("mid-turn repeated failures emit steerMessage (not continuation)", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        turnRunning: true,
        repeatedFailureSignals: ["tool shell repeated failure on same arguments (3x)"],
      }),
      cfg,
      {
        observations_for_main: [],
        calls: [],
        next_check_seconds: null,
      },
    );
    expect(planned.steerMessage).toContain("repeated failure");
    expect(planned.continuationMessage).toBeNull();
  });

  test("turn-ended open todos always produce deterministic observation and continuation", () => {
    const planned = planSupervisorAction(baseSnapshot({ turnJustEnded: true }), cfg, {
      observations_for_main: [],
      calls: [],
      next_check_seconds: null,
    });
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.observationsForMain[0]).toContain("the main agent stopped while 2 todos are open");
    expect(planned.continuationMessage).toContain("the main agent stopped while 2 todos are open");
  });

  test("lost trigger (chain idle) triggers check", () => {
    const planned = planSupervisorAction(baseSnapshot({ chainIdleSeconds: 121 }), cfg, null);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.observationsForMain.join(" | ")).toContain("chain idle");
  });

  test("patrol schedules next check by supervisor recheck window", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:1",
          kind: "tool",
          elapsedSeconds: 600,
          secondsSinceOutput: 20,
          hasOutputStream: true,
          outputTailLines: ["compiling..."],
          cpuBusy: true,
          ownTimeoutSeconds: 1800,
          nextPatrolAt: null,
        },
      ],
    });
    const model: SupervisorHealthOutput = {
      observations_for_main: [],
      calls: [{ id: "tool:1", decision: "wait", reason: "still busy" }],
      next_check_seconds: 420,
    };
    const planned = planSupervisorAction(snapshot, cfg, model);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.nextCheckSeconds).toBe(420);
    expect(planned.callActions.find((x) => x.id === "tool:1")?.action).toBe("wait");
  });

  test("model path defaults next patrol when next_check_seconds is null", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:4",
          kind: "tool",
          elapsedSeconds: 700,
          secondsSinceOutput: 20,
          hasOutputStream: true,
          outputTailLines: ["compiling"],
          cpuBusy: true,
          ownTimeoutSeconds: 1800,
          nextPatrolAt: null,
        },
      ],
    });
    const planned = planSupervisorAction(snapshot, cfg, {
      observations_for_main: [],
      calls: [{ id: "tool:4", decision: "wait", reason: "still active" }],
      next_check_seconds: null,
    });
    expect(planned.nextCheckSeconds).toBe(cfg.patrolStartSeconds);
  });

  test("patrol check is deferred until nextPatrolAt", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "tool:future",
            kind: "tool",
            elapsedSeconds: 700,
            secondsSinceOutput: 10,
            hasOutputStream: true,
            outputTailLines: ["busy"],
            cpuBusy: true,
            ownTimeoutSeconds: 1800,
            nextPatrolAt: Math.floor(1_000_000 / 1000) + 600,
          },
        ],
      }),
      cfg,
      null,
    );
    expect(planned.shouldRunCheck).toBe(false);
  });

  test("supervisor parse failure falls back and still continues", () => {
    const planned = planSupervisorAction(baseSnapshot({ turnJustEnded: true }), cfg, null);
    expect(planned.fallbackUsed).toBe(true);
    expect(planned.continuationOrigin).toBe("system");
  });
});

describe("B) no false kill", () => {
  test("routine continuation is advancing, not attention", () => {
    const planned = planSupervisorAction(baseSnapshot({ turnJustEnded: true }), cfg, {
      observations_for_main: [],
      calls: [],
      next_check_seconds: null,
    });
    expect(planned.anomaly).toBe(false);
    expect(planned.statusHint).toBe("advancing");
  });

  test("repeated failures set attention", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        repeatedFailureSignals: ["tool shell repeated failure on same arguments (3x)"],
      }),
      cfg,
      {
        observations_for_main: [],
        calls: [],
        next_check_seconds: null,
      },
    );
    expect(planned.anomaly).toBe(true);
    expect(planned.statusHint).toBe("attention");
  });

  test("terminations set attention", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "model:hard-status",
            kind: "model",
            elapsedSeconds: 31 * 60,
            secondsSinceOutput: 20,
            hasOutputStream: true,
            outputTailLines: [],
            cpuBusy: null,
            ownTimeoutSeconds: null,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      null,
    );
    expect(planned.callActions.some((x) => x.action === "terminate")).toBe(true);
    expect(planned.anomaly).toBe(true);
    expect(planned.statusHint).toBe("attention");
  });

  test("null secondsSinceOutput is treated as elapsedSeconds in evidence gate", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:elapsed",
          kind: "tool",
          elapsedSeconds: 601,
          secondsSinceOutput: null,
          hasOutputStream: true,
          outputTailLines: [],
          cpuBusy: false,
          ownTimeoutSeconds: 1800,
          nextPatrolAt: null,
        },
      ],
    });
    const planned = planSupervisorAction(snapshot, cfg, {
      observations_for_main: [],
      calls: [{ id: "tool:elapsed", decision: "terminate", reason: "no output" }],
      next_check_seconds: 300,
    });
    expect(planned.callActions.find((x) => x.id === "tool:elapsed")?.action).toBe("terminate");
  });

  test("model terminate on tool is rejected without evidence", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:1",
          kind: "tool",
          elapsedSeconds: 700,
          secondsSinceOutput: 30,
          hasOutputStream: true,
          outputTailLines: ["still running"],
          cpuBusy: true,
          ownTimeoutSeconds: 1800,
          nextPatrolAt: null,
        },
      ],
    });
    const model: SupervisorHealthOutput = {
      observations_for_main: [],
      calls: [{ id: "tool:1", decision: "terminate", reason: "looks long" }],
      next_check_seconds: 300,
    };
    const planned = planSupervisorAction(snapshot, cfg, model);
    expect(planned.callActions.find((x) => x.id === "tool:1")?.action).toBe("wait");
    expect(planned.rejectedTerminations.find((x) => x.id === "tool:1")).toBeTruthy();
  });

  test("hard ceiling always overrides model wait", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "model:1",
          kind: "model",
          elapsedSeconds: 31 * 60,
          secondsSinceOutput: 20,
          hasOutputStream: true,
          outputTailLines: [],
          cpuBusy: null,
          ownTimeoutSeconds: null,
          nextPatrolAt: null,
        },
      ],
    });
    const model: SupervisorHealthOutput = {
      observations_for_main: [],
      calls: [{ id: "model:1", decision: "wait", reason: "continue waiting" }],
      next_check_seconds: null,
    };
    const planned = planSupervisorAction(snapshot, cfg, model);
    expect(planned.callActions.some((x) => x.id === "model:1" && x.action === "terminate")).toBe(true);
  });

  test("fallback never terminates long calls unless hard ceiling", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:2",
          kind: "tool",
          elapsedSeconds: 900,
          secondsSinceOutput: 5,
          hasOutputStream: true,
          outputTailLines: ["building..."],
          cpuBusy: true,
          ownTimeoutSeconds: 3600,
          nextPatrolAt: null,
        },
      ],
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.callActions.filter((x) => x.action === "terminate").length).toBe(0);
    expect(planned.nextCheckSeconds).toBe(300);
  });

  test("patrol-only checks do not emit observations_for_main", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool:3",
          kind: "tool",
          elapsedSeconds: 450,
          secondsSinceOutput: 12,
          hasOutputStream: true,
          outputTailLines: ["busy"],
          cpuBusy: true,
          ownTimeoutSeconds: 1000,
          nextPatrolAt: null,
        },
      ],
    });
    const model: SupervisorHealthOutput = {
      observations_for_main: ["tool call running 450s"],
      calls: [{ id: "tool:3", decision: "wait", reason: "normal build" }],
      next_check_seconds: 180,
    };
    const planned = planSupervisorAction(snapshot, cfg, model);
    expect(planned.observationsForMain.length).toBe(0);
    expect(planned.continuationMessage).toBeNull();
  });

  test("task shell with scrolling output for 20m is not terminated", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "task:13:tool:call-build",
            kind: "tool",
            toolName: "shell",
            argsSummary: "npm run build",
            elapsedSeconds: 20 * 60,
            secondsSinceOutput: 4,
            hasOutputStream: true,
            outputTailLines: ["building...", "chunk 98%"],
            cpuBusy: true,
            ownTimeoutSeconds: 3600,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      {
        observations_for_main: [],
        calls: [{ id: "task:13:tool:call-build", decision: "terminate", reason: "too long" }],
        next_check_seconds: 300,
      },
    );
    expect(planned.callActions.find((x) => x.id === "task:13:tool:call-build")?.action).toBe("wait");
  });

  test("idle task shell call can be terminated without stopping chain", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "task:13:tool:call-hung",
            kind: "tool",
            toolName: "shell",
            argsSummary: "make all",
            elapsedSeconds: 15 * 60,
            secondsSinceOutput: 15 * 60,
            hasOutputStream: true,
            outputTailLines: ["last line 15m ago"],
            cpuBusy: false,
            ownTimeoutSeconds: 3600,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      {
        observations_for_main: [],
        calls: [{ id: "task:13:tool:call-hung", decision: "terminate", reason: "no output and idle cpu" }],
        next_check_seconds: 300,
      },
    );
    expect(planned.callActions.find((x) => x.id === "task:13:tool:call-hung")?.action).toBe("terminate");
    expect(planned.stopChain).toBe(false);
  });

  test("task model silence can be terminated by suspect threshold", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "task:13:model:4",
            kind: "model",
            toolName: "model",
            argsSummary: "task=13,step=4",
            elapsedSeconds: 500,
            secondsSinceOutput: 500,
            hasOutputStream: true,
            outputTailLines: [],
            cpuBusy: null,
            ownTimeoutSeconds: null,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      {
        observations_for_main: [],
        calls: [{ id: "task:13:model:4", decision: "terminate", reason: "silent too long" }],
        next_check_seconds: 300,
      },
    );
    expect(planned.callActions.find((x) => x.id === "task:13:model:4")?.action).toBe("terminate");
  });

  test("fallback never kills task calls before hard ceilings", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        runningCalls: [
          {
            id: "task:9:tool:call-1",
            kind: "tool",
            toolName: "shell",
            argsSummary: "pnpm test",
            elapsedSeconds: 1200,
            secondsSinceOutput: 1200,
            hasOutputStream: true,
            outputTailLines: [],
            cpuBusy: false,
            ownTimeoutSeconds: 7200,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      null,
    );
    expect(planned.callActions.some((x) => x.action === "terminate")).toBe(false);
  });

  test("no chain + silent task model past hard max is terminated", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        chainActive: false,
        runningCalls: [
          {
            id: "task:22:model:7",
            kind: "model",
            elapsedSeconds: 31 * 60,
            secondsSinceOutput: 31 * 60,
            hasOutputStream: true,
            outputTailLines: [],
            cpuBusy: null,
            ownTimeoutSeconds: null,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      null,
    );
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.callActions.some((x) => x.id === "task:22:model:7" && x.action === "terminate")).toBe(true);
    expect(planned.continuationMessage).toBeNull();
  });

  test("no chain + long streaming shell call is patrolled and waits", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        chainActive: false,
        runningCalls: [
          {
            id: "task:8:tool:call-build",
            kind: "tool",
            toolName: "shell",
            elapsedSeconds: 20 * 60,
            secondsSinceOutput: 3,
            hasOutputStream: true,
            outputTailLines: ["building..."],
            cpuBusy: true,
            ownTimeoutSeconds: 3600,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      {
        observations_for_main: ["long shell running"],
        calls: [{ id: "task:8:tool:call-build", decision: "wait", reason: "still active" }],
        next_check_seconds: 300,
      },
    );
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.callActions.find((x) => x.id === "task:8:tool:call-build")?.action).toBe("wait");
    expect(planned.observationsForMain.length).toBe(0);
    expect(planned.continuationMessage).toBeNull();
  });

  test("stopped chain + hung task call terminates call only and sends no continuation", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        chainActive: true,
        chainStoppedUntilUser: true,
        runningCalls: [
          {
            id: "task:11:tool:call-hung",
            kind: "tool",
            toolName: "shell",
            elapsedSeconds: 15 * 60,
            secondsSinceOutput: 15 * 60,
            hasOutputStream: true,
            outputTailLines: ["stalled"],
            cpuBusy: false,
            ownTimeoutSeconds: 3600,
            nextPatrolAt: null,
          },
        ],
      }),
      cfg,
      {
        observations_for_main: ["hung call"],
        calls: [{ id: "task:11:tool:call-hung", decision: "terminate", reason: "no output and idle cpu" }],
        next_check_seconds: 300,
      },
    );
    expect(planned.callActions.find((x) => x.id === "task:11:tool:call-hung")?.action).toBe("terminate");
    expect(planned.observationsForMain.length).toBe(0);
    expect(planned.continuationMessage).toBeNull();
  });
});

describe("C) safe failure", () => {
  test("steer dedupe is per turn and resets on new turn", () => {
    const steered = new Map<string, Set<string>>();
    const first = collectUnsteeredFailureSignals(
      "turn-1",
      ["tool shell repeated failure on same arguments (3x)"],
      steered,
    );
    expect(first).toEqual(["tool shell repeated failure on same arguments (3x)"]);

    const second = collectUnsteeredFailureSignals(
      "turn-1",
      ["tool shell repeated failure on same arguments (3x)"],
      steered,
    );
    expect(second).toEqual([]);

    const third = collectUnsteeredFailureSignals(
      "turn-1",
      [
        "tool shell repeated failure on same arguments (3x)",
        "tool grep repeated failure on same arguments (3x)",
      ],
      steered,
    );
    expect(third).toEqual(["tool grep repeated failure on same arguments (3x)"]);

    const nextTurn = collectUnsteeredFailureSignals(
      "turn-2",
      ["tool shell repeated failure on same arguments (3x)"],
      steered,
    );
    expect(nextTurn).toEqual(["tool shell repeated failure on same arguments (3x)"]);
  });

  test("rails block continuation", () => {
    const variants: Array<Partial<SupervisorSnapshot>> = [
      { hardStopRequested: true },
      { queuedCancelRequested: true },
      { userOriginMessageArrived: true },
      { hasPendingApproval: true },
      { hasRunningOrQueuedTask: true },
      { hasQueuedUserMessage: true },
      { chainStoppedUntilUser: true },
      { turnRunning: true },
    ];
    for (const patch of variants) {
      const planned = planSupervisorAction(baseSnapshot({ turnJustEnded: true, ...patch }), cfg, null);
      expect(planned.continuationMessage).toBeNull();
    }
  });

  test("turn end within debounce window is not swallowed", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        turnJustEnded: true,
        lastCheckAtMs: 1_000_000 - 10_000,
      }),
      cfg,
      null,
    );
    expect(planned.coalesced).toBe(false);
    expect(planned.shouldRunCheck).toBe(true);
  });

  test("turn end coalesces only into an in-flight check", () => {
    const planned = planSupervisorAction(
      baseSnapshot({
        turnJustEnded: true,
        checkRunning: true,
        lastCheckAtMs: 1_000_000 - 10_000,
      }),
      cfg,
      null,
    );
    expect(planned.shouldRunCheck).toBe(false);
    expect(planned.coalesced).toBe(true);
  });

  test("invalid supervisor payload falls back", () => {
    const invalid = {
      observations_for_main: "bad",
      calls: "bad",
      next_check_seconds: null,
    } as unknown as SupervisorHealthOutput;
    const planned = planSupervisorAction(baseSnapshot({ turnJustEnded: true }), cfg, invalid);
    expect(planned.fallbackUsed).toBe(true);
    expect(planned.continuationOrigin).toBe("system");
  });

  test("time cap and hard max stop chain", () => {
    const cappedByTime = planSupervisorAction(
      baseSnapshot({
        chainStartedAtMs: 1_000_000 - 361 * 60_000,
      }),
      cfg,
      null,
    );
    expect(cappedByTime.stopChain).toBe(true);
    expect(cappedByTime.callActions.filter((x) => x.action === "terminate").length).toBe(0);
    const cappedByTurns = planSupervisorAction(baseSnapshot({ continuationTurns: 100 }), cfg, null);
    expect(cappedByTurns.stopChain).toBe(true);
  });

  test("hard ceilings still apply when chain is inactive or stopped", () => {
    const runningCall = {
      id: "model:hard",
      kind: "model" as const,
      elapsedSeconds: 31 * 60,
      secondsSinceOutput: 50,
      hasOutputStream: true,
      outputTailLines: [],
      cpuBusy: null,
      ownTimeoutSeconds: null,
      nextPatrolAt: null,
    };
    const inactive = planSupervisorAction(
      baseSnapshot({ chainActive: false, runningCalls: [runningCall] }),
      cfg,
      null,
    );
    expect(inactive.callActions.some((x) => x.id === "model:hard" && x.action === "terminate")).toBe(true);

    const capped = planSupervisorAction(
      baseSnapshot({
        runningCalls: [runningCall],
        chainStartedAtMs: 1_000_000 - 361 * 60_000,
      }),
      cfg,
      null,
    );
    expect(capped.stopChain).toBe(true);
    expect(capped.callActions.some((x) => x.id === "model:hard" && x.action === "terminate")).toBe(true);
  });
});

const noTodo = {
  openTodoCount: 0,
  doneTodoCount: 0,
  totalTodoCount: 0,
  hasOpenNonBlockedTodos: false,
  openTodoItems: [],
};

describe("chain-scoped task signals", () => {
  test("old-chain failed tasks are ignored, current-chain ones reported", () => {
    const sig = collectChainTaskSignals(
      [
        { id: 1, status: "failed", chain_id: "c_old" },
        { id: 2, status: "cancelled", chain_id: null },
        { id: 3, status: "failed", chain_id: "c_now" },
        { id: 4, status: "completed", chain_id: "c_now" },
      ],
      "c_now",
    );
    expect(sig).toEqual(["task #3 is failed and needs handling"]);
  });

  test("pending_review counts regardless of chain", () => {
    const sig = collectChainTaskSignals([{ id: 9, status: "pending_review", chain_id: "c_old" }], "c_now");
    expect(sig).toEqual(["task #9 is pending_review and awaits verification"]);
  });

  test("no current chain: only pending_review", () => {
    const sig = collectChainTaskSignals(
      [
        { id: 1, status: "failed", chain_id: null },
        { id: 2, status: "pending_review", chain_id: null },
      ],
      null,
    );
    expect(sig).toEqual(["task #2 is pending_review and awaits verification"]);
  });
});

describe("no-todo turn end", () => {
  test("task anomaly without todos -> notice, no continuation", () => {
    const planned = planSupervisorAction(
      baseSnapshot({ ...noTodo, turnJustEnded: true, taskAnomalySignals: ["task #3 is failed and needs handling"] }),
      cfg,
      null,
    );
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.continuationMessage).toBeNull();
    expect(planned.noticeMessage).toContain("task #3");
  });

  test("no todos and no signals -> nothing", () => {
    const planned = planSupervisorAction(baseSnapshot({ ...noTodo, turnJustEnded: true }), cfg, null);
    expect(planned.continuationMessage).toBeNull();
    expect(planned.noticeMessage).toBeNull();
  });

  test("user-stopped chain -> no notice", () => {
    const planned = planSupervisorAction(
      baseSnapshot({ ...noTodo, turnJustEnded: true, chainStoppedUntilUser: true, taskAnomalySignals: ["task #3 is failed and needs handling"] }),
      cfg,
      null,
    );
    expect(planned.noticeMessage).toBeNull();
    expect(planned.continuationMessage).toBeNull();
  });

  test("with open todos -> continuation, not notice", () => {
    const planned = planSupervisorAction(
      baseSnapshot({ turnJustEnded: true, taskAnomalySignals: ["task #3 is failed and needs handling"] }),
      cfg,
      null,
    );
    expect(planned.continuationMessage).not.toBeNull();
    expect(planned.noticeMessage).toBeNull();
  });
});

describe("patrol status helpers", () => {
  test("computes parked vs advancing from chain state", () => {
    expect(
      computeChainUiStatus({
        openTodoCount: 2,
        stoppedUntilUser: false,
        supervisorState: "ok",
        runningTurn: false,
      }),
    ).toBe("advancing");
    expect(
      computeChainUiStatus({
        openTodoCount: 2,
        stoppedUntilUser: true,
        supervisorState: "ok",
        runningTurn: false,
      }),
    ).toBe("parked");
  });

  test("summary ranking excludes parked from active counts", () => {
    const summary = summarizePatrolWorkspaces([
      { status: "parked", topics: [{ status: "parked" }] },
      { status: "attention", topics: [{ status: "attention" }, { status: "parked" }] },
    ]);
    expect(summary.activeWorkspaceCount).toBe(1);
    expect(summary.attentionTopicCount).toBe(1);
    expect(summary.mostSevere).toBe("attention");
  });
});

describe("chain parking threshold helper", () => {
  test("parks only when idle beyond threshold with open todos and no busy work", () => {
    expect(
      shouldParkChain({
        idleMs: 31 * 60_000,
        thresholdMs: 30 * 60_000,
        hasOpenTodos: true,
        busy: false,
        stoppedUntilUser: false,
      }),
    ).toBe(true);
    expect(
      shouldParkChain({
        idleMs: 29 * 60_000,
        thresholdMs: 30 * 60_000,
        hasOpenTodos: true,
        busy: false,
        stoppedUntilUser: false,
      }),
    ).toBe(false);
    expect(
      shouldParkChain({
        idleMs: 31 * 60_000,
        thresholdMs: 30 * 60_000,
        hasOpenTodos: true,
        busy: true,
        stoppedUntilUser: false,
      }),
    ).toBe(false);
  });
});

describe("supervisor watchdog helpers", () => {
  test("staleness validator rejects generation/chain/topic mismatch", () => {
    expect(
      isSupervisorResultCurrent({
        capturedGeneration: 2,
        currentGeneration: 2,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: true,
      }),
    ).toBe(true);
    expect(
      isSupervisorResultCurrent({
        capturedGeneration: 2,
        currentGeneration: 3,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: true,
      }),
    ).toBe(false);
    expect(
      isSupervisorResultCurrent({
        capturedGeneration: 2,
        currentGeneration: 2,
        capturedChainId: "c1",
        currentChainId: "c2",
        topicExists: true,
      }),
    ).toBe(false);
    expect(
      isSupervisorResultCurrent({
        capturedGeneration: 2,
        currentGeneration: 2,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: false,
      }),
    ).toBe(false);
  });

  test("semaphore limits concurrent model checks and releases in queue order", async () => {
    const sem = createSupervisorSemaphore(2);
    let active = 0;
    let peak = 0;
    const enterOrder: number[] = [];
    const gates: Array<() => void> = [];
    const entered: Array<{ promise: Promise<void>; resolve: () => void }> = [];
    for (let i = 0; i < 4; i += 1) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      entered.push({ promise, resolve });
    }
    const tasks = [0, 1, 2, 3].map((id) =>
      sem.run(async () => {
        enterOrder.push(id);
        active += 1;
        peak = Math.max(peak, active);
        entered[id]?.resolve();
        await new Promise<void>((resolve) => {
          gates[id] = resolve;
        });
        active -= 1;
      }),
    );
    await Promise.all([entered[0]!.promise, entered[1]!.promise]);
    expect(enterOrder).toEqual([0, 1]);
    gates[0]?.();
    await entered[2]!.promise;
    expect(enterOrder).toEqual([0, 1, 2]);
    gates[1]?.();
    await entered[3]!.promise;
    expect(enterOrder).toEqual([0, 1, 2, 3]);
    gates[2]?.();
    gates[3]?.();
    await Promise.all(tasks);
    expect(peak).toBe(2);
  });

  test("stale reason helper classifies mismatch cause", () => {
    expect(
      supervisorStaleReason({
        capturedGeneration: 3,
        currentGeneration: 3,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: true,
      }),
    ).toBeNull();
    expect(
      supervisorStaleReason({
        capturedGeneration: 3,
        currentGeneration: 4,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: true,
      }),
    ).toBe("generation_changed");
    expect(
      supervisorStaleReason({
        capturedGeneration: 3,
        currentGeneration: 3,
        capturedChainId: "c1",
        currentChainId: "c2",
        topicExists: true,
      }),
    ).toBe("chain_changed");
    expect(
      supervisorStaleReason({
        capturedGeneration: 3,
        currentGeneration: 3,
        capturedChainId: "c1",
        currentChainId: "c1",
        topicExists: false,
      }),
    ).toBe("topic_missing");
  });

  test("generation-aware reentrancy allows only newer generation to replace marker", () => {
    expect(
      shouldStartSupervisorCheck({
        runningCheckId: null,
        runningGeneration: null,
        currentGeneration: 10,
      }),
    ).toBe(true);
    expect(
      shouldStartSupervisorCheck({
        runningCheckId: "check:1",
        runningGeneration: 10,
        currentGeneration: 10,
      }),
    ).toBe(false);
    expect(
      shouldStartSupervisorCheck({
        runningCheckId: "check:1",
        runningGeneration: 9,
        currentGeneration: 10,
      }),
    ).toBe(true);
  });

  test("idempotent park helper only noops when memory and store are both parked", () => {
    expect(isParkSupervisorChainNoop({ inMemoryStopped: true, persistedStopped: true })).toBe(true);
    expect(isParkSupervisorChainNoop({ inMemoryStopped: true, persistedStopped: false })).toBe(false);
    expect(isParkSupervisorChainNoop({ inMemoryStopped: false, persistedStopped: true })).toBe(false);
  });
});

describe("auto-routed parked chains", () => {
  test("preserves existing parked topics without changing explicit or new-topic resumes", () => {
    const base = {
      explicitTopic: false,
      routerMode: "auto" as const,
      stoppedUntilUser: true,
    };
    expect(shouldPreserveParkedChainForAutoRoute({ ...base, routeAction: "stay" })).toBe(true);
    expect(shouldPreserveParkedChainForAutoRoute({ ...base, routeAction: "switch" })).toBe(true);
    expect(shouldPreserveParkedChainForAutoRoute({ ...base, routeAction: "create" })).toBe(false);
    expect(
      shouldPreserveParkedChainForAutoRoute({ ...base, routerMode: "off", routeAction: "stay" }),
    ).toBe(false);
    expect(
      shouldPreserveParkedChainForAutoRoute({ ...base, explicitTopic: true, routeAction: "stay" }),
    ).toBe(false);
    expect(
      shouldPreserveParkedChainForAutoRoute({ ...base, stoppedUntilUser: false, routeAction: "stay" }),
    ).toBe(false);
  });
});

function createLocalPhaseHarness(input?: {
  idSuffix?: string;
  supervisorState?: "ok" | "attention" | "error";
  chainAbandonMinutes?: number;
  openTodoCount?: number;
  taskCallIds?: string[];
  taskCalls?: SupervisorSnapshot["runningCalls"];
  taskTerminateIssued?: boolean;
  includeRuntime?: boolean;
  runtimeAbortIssued?: boolean;
}) {
  const suffix = input?.idSuffix ?? "";
  const session = { id: `s1${suffix}` } as unknown as { id: string };
  const openTodoCount = input?.openTodoCount ?? 1;
  const topic = {
    id: `t1${suffix}`,
    session_id: session.id,
    content: "",
    todos_json: JSON.stringify(
      Array.from({ length: openTodoCount }, (_, index) => ({
        content: `keep running ${index + 1}`,
        status: "pending",
      })),
    ),
  } as unknown as {
    id: string;
    session_id: string;
    content: string;
    todos_json: string;
  };
  const key = `${session.id}:${topic.id}`;
  trackSupervisorKey(session.id, topic.id);
  const chainRow = {
    chain_id: "c1",
    stopped_until_user: 0,
    supervisor_state: input?.supervisorState ?? "ok",
    supervisor_error: null as string | null,
    goal_text: "goal",
  };
  const decisionModes: string[] = [];
  const decisions: any[] = [];
  const terminationOrder: string[] = [];
  const runtimeAbortCalls: string[] = [];
  const notices: string[] = [];
  const broadcasts: any[] = [];
  const logs: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const metrics = { modelCalls: 0 };
  let pendingApproval = false;
  let runningTaskCount = 0;
  let taskActivityTs: string | null = null;
  let taskCalls: any[] = input?.taskCalls
    ? [...input.taskCalls]
    : (input?.taskCallIds ?? []).map((id) => ({ id }));
  const store = {
    getSession: () => session,
    getTopic: () => topic,
    getSupervisorChain: () => chainRow,
    patchSupervisorChain: (
      _topicId: string,
      patch: { stoppedUntilUser?: boolean; supervisorState?: string; supervisorError?: string | null },
    ) => {
      if (typeof patch.stoppedUntilUser === "boolean") {
        chainRow.stopped_until_user = patch.stoppedUntilUser ? 1 : 0;
      }
      if (patch.supervisorState) {
        chainRow.supervisor_state = patch.supervisorState;
      }
      if (patch.supervisorError !== undefined) {
        chainRow.supervisor_error = patch.supervisorError;
      }
    },
    addSupervisorDecision: (decision: { mode: string; observations?: string[]; chainId?: string }) => {
      decisionModes.push(decision.mode);
      decisions.push({
        ...decision,
        chain_id: decision.chainId ?? chainRow.chain_id,
        observations_json: JSON.stringify(decision.observations ?? []),
      });
    },
    listSupervisorDecisions: (_topicId: string, limit = 50) =>
      [...decisions].reverse().slice(0, limit),
    addMessage: (msg: { content: string }) => {
      notices.push(msg.content);
    },
    db: {
      query: (sql: string) => {
        if (sql.includes("MAX(updated_at)")) {
          return { get: () => ({ ts: taskActivityTs }) };
        }
        if (sql.includes("COUNT(*)") && sql.includes("FROM tasks")) {
          return { get: () => ({ n: runningTaskCount }) };
        }
        if (sql.includes("SELECT DISTINCT") && sql.includes("FROM tasks")) {
          return { all: () => [] };
        }
        throw new Error(`unexpected test query: ${sql}`);
      },
    },
  };
  const ctx = {
    currentMainModel: "main",
    getModel: () => ({
      complete: async () => ({
        text: "{\"observations_for_main\":[],\"calls\":[],\"next_check_seconds\":null}",
      }),
    }),
    getSupervisorModel: () => ({
      model: {
        complete: async () => {
          metrics.modelCalls += 1;
          return {
            text: "{\"observations_for_main\":[],\"calls\":[],\"next_check_seconds\":null}",
          };
        },
      },
      name: "supervisor",
    }),
    store,
    config: {
      watchdog: {
        chainIdleSeconds: 120,
        chainAbandonMinutes: input?.chainAbandonMinutes ?? 2,
        patrolStartSeconds: 300,
        modelHardMaxMinutes: 30,
        modelSuspectSeconds: 180,
        toolSuspectSeconds: 600,
      },
      agent: { autoContinueMaxMinutes: 360, autoContinueHardMaxTurns: 100 },
    },
    taskService: {
      listPatrolCalls: () => taskCalls,
      terminatePatrolCall: (id: string) => {
        terminationOrder.push(id);
        return input?.taskTerminateIssued ?? true;
      },
    },
    runtimes:
      input?.includeRuntime === false
        ? new Map<string, { abortModelRequest: (_topicId: string) => boolean }>()
        : new Map<string, { abortModelRequest: (_topicId: string) => boolean }>([
            [
              session.id,
              {
                abortModelRequest: (topicId: string) => {
                  runtimeAbortCalls.push(topicId);
                  return input?.runtimeAbortIssued ?? true;
                },
              },
            ],
          ]),
    logger: {
      log: (event: string, payload: Record<string, unknown>) => {
        logs.push({ event, payload });
        return Promise.resolve();
      },
    },
  } as any;
  const hub = {
    broadcast: (event: any) => {
      broadcasts.push(event);
    },
  } as unknown as Parameters<typeof runSupervisorLocalPhaseForTest>[0]["hub"];
  const approvals = {
    list: () => (pendingApproval ? [{ sessionId: session.id }] : []),
  } as unknown as Parameters<typeof runSupervisorLocalPhaseForTest>[0]["approvals"];
  return {
    ctx,
    hub,
    approvals,
    session,
    topic,
    key,
    chainRow,
    decisionModes,
    decisions,
    terminationOrder,
    runtimeAbortCalls,
    notices,
    broadcasts,
    logs,
    metrics,
    setPendingApproval: (value: boolean) => {
      pendingApproval = value;
    },
    setRunningTaskCount: (value: number) => {
      runningTaskCount = value;
    },
    setTaskActivityTs: (value: string | null) => {
      taskActivityTs = value;
    },
    setTaskCalls: (value: any[]) => {
      taskCalls = value;
    },
  };
}

function expectNoSupervisorErrors(harness: { logs: Array<{ event: string }> }): void {
  expect(
    harness.logs.filter(
      (entry) => entry.event === "supervisor_check_error" || entry.event === "supervisor_error",
    ),
  ).toEqual([]);
}

describe("watchdog entry regressions", () => {
  test("generation mismatch does not mark new turn-end check as occupied", () => {
    const checkRunning = !shouldStartSupervisorCheck({
      runningCheckId: "check:old",
      runningGeneration: 2,
      currentGeneration: 3,
    });
    expect(checkRunning).toBe(false);
  });

  test("one hard-timeout call terminates once, emits one request notice, and skips model path", () => {
    const callId = "task:1:tool:hung";
    const harness = createLocalPhaseHarness({ taskCallIds: [callId] });
    const nowMs = 1_000_000;
    const runningCall = {
      id: callId,
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    const result = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 5_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, runningCalls: [runningCall], openTodoCount: 1 }),
      cfg,
      runningCalls: [runningCall],
      openTodoCount: 1,
      lastActivityMs: nowMs - 5_000,
      trigger: "patrol",
    });
    expect(result.handledCallIds.has(callId)).toBe(true);
    expect(result.prePlan.shouldCallModel).toBe(false);
    expect(harness.terminationOrder).toEqual([callId]);
    expect(harness.notices.length).toBe(1);
    expect(harness.notices[0]).toContain("已发出终止请求");
  });

  test("termination not issued records attempted id and logs without notice", () => {
    const callId = "task:1:tool:hung";
    const harness = createLocalPhaseHarness({ taskCallIds: [callId], taskTerminateIssued: false });
    const nowMs = 1_000_000;
    const runningCall = {
      id: callId,
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    const result = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 5_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, runningCalls: [runningCall], openTodoCount: 1 }),
      cfg,
      runningCalls: [runningCall],
      openTodoCount: 1,
      lastActivityMs: nowMs - 5_000,
      trigger: "patrol",
    });
    expect(result.handledCallIds.has(callId)).toBe(true);
    expect(harness.notices.length).toBe(0);
    expect(harness.logs.some((entry) => entry.event === "supervisor_terminate_not_issued")).toBe(true);
  });

  test("missing runtime logs model abort not issued", () => {
    const callId = "model:hard";
    const harness = createLocalPhaseHarness({ includeRuntime: false });
    const nowMs = 1_000_000;
    const runningCall = {
      id: callId,
      kind: "model" as const,
      elapsedSeconds: 31 * 60,
      secondsSinceOutput: 400,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: null,
      nextPatrolAt: null,
    };
    setSupervisorLongCallsForTest("s1:t1", [runningCall]);
    const result = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 5_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, runningCalls: [runningCall], openTodoCount: 1 }),
      cfg,
      runningCalls: [runningCall],
      openTodoCount: 1,
      lastActivityMs: nowMs - 5_000,
      trigger: "patrol",
    });
    setSupervisorLongCallsForTest("s1:t1", []);
    expect(result.handledCallIds.has(callId)).toBe(true);
    expect(harness.notices.length).toBe(0);
    expect(
      harness.logs.some(
        (entry) =>
          entry.event === "supervisor_terminate_not_issued" &&
          entry.payload.call_id === callId &&
          entry.payload.reason === "runtime_missing",
      ),
    ).toBe(true);
  });

  test("hard-timeout and budget cap in same tick terminate before parking (minutes priority)", () => {
    const callId = "task:1:tool:hung";
    const harness = createLocalPhaseHarness({ taskCallIds: [callId] });
    const nowMs = 1_000_000;
    const runningCall = {
      id: callId,
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    const localCfg: SupervisorPlanConfig = {
      ...cfg,
      autoContinueMaxMinutes: 1,
    };
    const result = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 2 * 60_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({
        nowMs,
        runningCalls: [runningCall],
        openTodoCount: 1,
        chainStartedAtMs: nowMs - 2 * 60_000,
      }),
      cfg: localCfg,
      runningCalls: [runningCall],
      openTodoCount: 1,
      lastActivityMs: nowMs - 5_000,
      trigger: "patrol",
    });
    expect(result.stopped).toBe(true);
    expect(result.prePlan.stopReason).toBe("budget_minutes");
    expect(harness.terminationOrder).toEqual([callId]);
    expect(harness.decisionModes[harness.decisionModes.length - 1]).toBe("parked");
  });

  test("completed attention chain clears once and does not rewrite on next scan", () => {
    const harness = createLocalPhaseHarness({ supervisorState: "attention" });
    const changedOnce = applyCompletedChainReset(harness.ctx, "s1", "t1", 0);
    const changedTwice = applyCompletedChainReset(harness.ctx, "s1", "t1", 0);
    expect(changedOnce).toBe(true);
    expect(changedTwice).toBe(false);
    expect(harness.decisionModes.filter((mode) => mode === "status_clear").length).toBe(1);
  });

  test("abandon boundary table uses fixed clock and ignores chainIdleSeconds threshold", () => {
    const harness = createLocalPhaseHarness({ chainAbandonMinutes: 2 });
    const nowMs = 1_000_000;
    const localCfg: SupervisorPlanConfig = { ...cfg, chainIdleSeconds: 600 };
    const at119 = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 10_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, chainIdleSeconds: 119, openTodoCount: 1 }),
      cfg: localCfg,
      runningCalls: [],
      openTodoCount: 1,
      lastActivityMs: nowMs - 119_000,
      trigger: "patrol",
    });
    expect(at119.stopped).toBe(false);
    const at120 = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 10_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, chainIdleSeconds: 120, openTodoCount: 1 }),
      cfg: localCfg,
      runningCalls: [],
      openTodoCount: 1,
      lastActivityMs: nowMs - 120_000,
      trigger: "patrol",
    });
    expect(at120.stopped).toBe(true);
    const at121 = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 10_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, chainIdleSeconds: 121, openTodoCount: 1 }),
      cfg: localCfg,
      runningCalls: [],
      openTodoCount: 1,
      lastActivityMs: nowMs - 121_000,
      trigger: "patrol",
    });
    expect(at121.stopped).toBe(true);
    const disabledHarness = createLocalPhaseHarness({ chainAbandonMinutes: 0 });
    const thresholdDisabled = runSupervisorLocalPhaseForTest({
      ctx: disabledHarness.ctx,
      hub: disabledHarness.hub,
      approvals: disabledHarness.approvals,
      session: disabledHarness.session as any,
      topic: disabledHarness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 10_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({ nowMs, chainIdleSeconds: 600, openTodoCount: 1 }),
      cfg: localCfg,
      runningCalls: [],
      openTodoCount: 1,
      lastActivityMs: nowMs - 600_000,
      trigger: "patrol",
    });
    expect(shouldParkChain({
      idleMs: 600_000,
      thresholdMs: 0,
      hasOpenTodos: true,
      busy: false,
      stoppedUntilUser: false,
    })).toBe(false);
    expect(thresholdDisabled.stopped).toBe(false);
    expect(disabledHarness.decisionModes.includes("parked")).toBe(false);
    const withRunningTask = runSupervisorLocalPhaseForTest({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session as any,
      topic: harness.topic as any,
      key: "s1:t1",
      chain: { startedAt: nowMs - 10_000, continuationTurns: 0, stoppedUntilUser: false },
      snapshot: baseSnapshot({
        nowMs,
        chainIdleSeconds: 121,
        openTodoCount: 1,
        hasRunningOrQueuedTask: true,
      }),
      cfg: localCfg,
      runningCalls: [],
      openTodoCount: 1,
      lastActivityMs: nowMs - 121_000,
      trigger: "patrol",
    });
    expect(withRunningTask.stopped).toBe(false);
    expect(harness.decisionModes[harness.decisionModes.length - 1]).toBe("parked");
  });

  test("watchdog scan blocks idle-progress checks while approvals/input/tasks are pending", async () => {
    const calls: any[] = [];
    const harness = createLocalPhaseHarness({ idSuffix: "_watchdog_gate" });
    expect(parseTopicTodos(harness.topic).filter((todo) => todo.status === "pending")).toHaveLength(1);
    const depsBase = {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 800_000, continuationTurns: 0, stoppedUntilUser: false }),
      runHealthCheck: async (input: any) => {
        calls.push(input);
      },
    };
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      ...depsBase,
      hasPendingApproval: () => true,
      hasQueuedUserMessage: () => false,
      hasRunningOrQueuedTask: () => false,
    });
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      ...depsBase,
      hasPendingApproval: () => false,
      hasQueuedUserMessage: () => true,
      hasRunningOrQueuedTask: () => false,
    });
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      ...depsBase,
      hasPendingApproval: () => false,
      hasQueuedUserMessage: () => false,
      hasRunningOrQueuedTask: () => true,
    });
    expect(calls.length).toBe(3);
    expect(calls.every((input) => input.trigger === "patrol" && input.idleProgressAllowed === false)).toBe(true);
    expectNoSupervisorErrors(harness);
  });

  test("completed attention chain clears once through watchdog scan entry", async () => {
    const harness = createLocalPhaseHarness({
      idSuffix: "_status_clear",
      supervisorState: "attention",
      openTodoCount: 0,
    });
    const deps = {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 900_000, continuationTurns: 0, stoppedUntilUser: false }),
    };
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    expect(harness.chainRow.supervisor_state).toBe("ok");
    expect(harness.decisionModes.filter((mode) => mode === "status_clear")).toHaveLength(1);
    expect(
      harness.broadcasts.filter(
        (event) => event.type === "supervisor.changed" && event.topicId === harness.topic.id,
      ),
    ).toHaveLength(1);
    expect(harness.metrics.modelCalls).toBe(0);
    expectNoSupervisorErrors(harness);
  });

  test("long-call patrol still triggers one model check while idle-progress is blocked", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_long_call_blocked" });
    harness.setTaskCalls([
      {
        id: "task:1:model:slow",
        kind: "model",
        elapsedSeconds: 900,
        secondsSinceOutput: 400,
        startedAtMs: 1_000_000 - 900_000,
        lastOutputAtMs: 1_000_000 - 400_000,
        nextPatrolAt: null,
      },
    ]);
    harness.setPendingApproval(true);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 900_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(harness.metrics.modelCalls).toBe(1);
    expect(harness.chainRow.stopped_until_user).toBe(0);
    expect(harness.decisionModes).not.toContain("parked");
    expectNoSupervisorErrors(harness);
  });

  test("idle checks use real approval, queued-input and task sources without parking or continuing", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_idle_dedupe", chainAbandonMinutes: 2 });
    expect(parseTopicTodos(harness.topic).filter((todo) => todo.status !== "done")).toHaveLength(1);
    const deps = {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 800_000, continuationTurns: 0, stoppedUntilUser: false }),
    };
    const assertBusyScan = () => {
      expect(harness.metrics.modelCalls).toBe(0);
      expect(harness.chainRow.stopped_until_user).toBe(0);
      expect(harness.decisionModes).not.toContain("parked");
      expect(harness.broadcasts.filter((event) => event.type === "autocontinue.pending")).toEqual([]);
      expectNoSupervisorErrors(harness);
    };

    harness.setPendingApproval(true);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    assertBusyScan();
    harness.setPendingApproval(false);

    setSupervisorQueuedUserMessageForTest(harness.session.id, true);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    assertBusyScan();
    setSupervisorQueuedUserMessageForTest(harness.session.id, false);

    harness.setRunningTaskCount(1);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    assertBusyScan();
    harness.setRunningTaskCount(0);

    // Positive control: with all three real busy sources clear, the idle check runs.
    harness.ctx.config.watchdog.chainAbandonMinutes = 30;
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    expect(harness.metrics.modelCalls).toBe(1);
    expect(harness.chainRow.stopped_until_user).toBe(0);
    expectNoSupervisorErrors(harness);
  });

  test("same topic scan within cooldown skips second model call", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_scan_cooldown", chainAbandonMinutes: 30 });
    const deps = {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 800_000, continuationTurns: 0, stoppedUntilUser: false }),
    };
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, deps);
    expect(harness.metrics.modelCalls).toBe(1);
    expectNoSupervisorErrors(harness);
  });

  test("one topic exception is logged with its stage and does not block the next topic", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_isolation_a" });
    const otherSession = { id: "s1_isolation_b" };
    const otherTopic = { id: "t1_isolation_b", session_id: otherSession.id };
    const otherKey = `${otherSession.id}:${otherTopic.id}`;
    trackSupervisorKey(otherSession.id, otherTopic.id);
    harness.ctx.store.getSession = (id: string) =>
      id === harness.session.id ? harness.session : otherSession;
    harness.ctx.store.getTopic = (id: string) =>
      id === harness.topic.id ? harness.topic : otherTopic;
    const completed: string[] = [];
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key, otherKey],
      chainByKey: () => ({ startedAt: 900_000, continuationTurns: 0, stoppedUntilUser: false }),
      runHealthCheck: async (input: any) => {
        if (input.session.id === harness.session.id) {
          throw new Error("topic A model failure");
        }
        completed.push(input.topic.id);
      },
    });
    expect(completed).toEqual([otherTopic.id]);
    const failures = harness.logs.filter((entry) => entry.event === "supervisor_check_error");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.payload.topic_id).toBe(harness.topic.id);
    expect(failures[0]?.payload.phase).toBe("model");
    expect(harness.logs.filter((entry) => entry.event === "supervisor_error")).toEqual([]);
  });

  test("full scan hard-timeout shell terminate issued=true notifies once and never retries in apply phase", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_shell_terminate_ok" });
    const call = {
      id: "tool:shell-hard-ok",
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: false,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    setSupervisorLongCallsForTest(harness.key, [call]);
    const kill = spyOn(ToolRegistry, "killLiveShellByCallId").mockReturnValue(true);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith("shell-hard-ok");
    expect(harness.metrics.modelCalls).toBe(0);
    expect(harness.notices).toHaveLength(1);
    expect(harness.notices[0]).toContain("已发出终止请求");
    expectNoSupervisorErrors(harness);
  });

  test("full scan hard-timeout shell terminate issued=false records no success notice", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_shell_terminate_no" });
    const call = {
      id: "tool:shell-hard-no",
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: false,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    setSupervisorLongCallsForTest(harness.key, [call]);
    const kill = spyOn(ToolRegistry, "killLiveShellByCallId").mockReturnValue(false);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(harness.metrics.modelCalls).toBe(0);
    expect(harness.notices).toEqual([]);
    expect(
      harness.logs.some(
        (entry) =>
          entry.event === "supervisor_terminate_not_issued" &&
          entry.payload.call_id === call.id &&
          entry.payload.reason === "tool_call_not_found",
      ),
    ).toBe(true);
    expectNoSupervisorErrors(harness);
  });

  test("full scan hard-timeout main-model abort issued=true notifies once without supervisor model", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_model_abort_ok", runtimeAbortIssued: true });
    const call = {
      id: "model:main-hard-ok",
      kind: "model" as const,
      elapsedSeconds: 31 * 60,
      secondsSinceOutput: 400,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: null,
      nextPatrolAt: null,
    };
    setSupervisorLongCallsForTest(harness.key, [call]);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(harness.runtimeAbortCalls).toEqual([harness.topic.id]);
    expect(harness.metrics.modelCalls).toBe(0);
    expect(harness.notices).toHaveLength(1);
    expect(harness.notices[0]).toContain("已发出终止请求");
    expectNoSupervisorErrors(harness);
  });

  test("full scan hard-timeout main-model abort issued=false logs without success notice", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_model_abort_no", runtimeAbortIssued: false });
    const call = {
      id: "model:main-hard-no",
      kind: "model" as const,
      elapsedSeconds: 31 * 60,
      secondsSinceOutput: 400,
      hasOutputStream: true,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: null,
      nextPatrolAt: null,
    };
    setSupervisorLongCallsForTest(harness.key, [call]);
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(harness.runtimeAbortCalls).toEqual([harness.topic.id]);
    expect(harness.metrics.modelCalls).toBe(0);
    expect(harness.notices).toEqual([]);
    expect(
      harness.logs.some(
        (entry) =>
          entry.event === "supervisor_terminate_not_issued" &&
          entry.payload.call_id === call.id &&
          entry.payload.reason === "model_abort_not_found",
      ),
    ).toBe(true);
    expectNoSupervisorErrors(harness);
  });

  test("termination target disappearing before synchronous revalidation records target_gone", async () => {
    const call = {
      id: "task:9:tool:gone",
      kind: "tool" as const,
      elapsedSeconds: 20,
      secondsSinceOutput: 20,
      hasOutputStream: false,
      outputTailLines: ["stalled"],
      cpuBusy: false,
      ownTimeoutSeconds: 10,
      nextPatrolAt: null,
    };
    const harness = createLocalPhaseHarness({ idSuffix: "_target_gone", taskCalls: [call] });
    const initialList = harness.ctx.taskService.listPatrolCalls;
    harness.ctx.taskService.listPatrolCalls = () => {
      const calls = initialList();
      harness.setTaskCalls([]);
      return calls;
    };
    await runSupervisorWatchdogScan(harness.ctx, harness.hub, harness.approvals, {
      nowMs: () => 1_000_000,
      candidateKeys: [harness.key],
      chainByKey: () => ({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    });
    expect(harness.terminationOrder).toEqual([]);
    expect(harness.metrics.modelCalls).toBe(0);
    expect(harness.notices).toEqual([]);
    const skipped = harness.logs.filter(
      (entry) =>
        entry.event === "supervisor_terminate_skipped" &&
        entry.payload.call_id === call.id &&
        entry.payload.reason === "target_gone",
    );
    expect(skipped).toHaveLength(1);
    expectNoSupervisorErrors(harness);
  });

  test("real turn-end entry resolves a newer generation while the old model result is in flight", async () => {
    const harness = createLocalPhaseHarness({ idSuffix: "_turn_end_generation" });
    const resolvers: Array<(value: { text: string }) => void> = [];
    const entered: Array<() => void> = [];
    const firstEntered = new Promise<void>((resolve) => entered.push(resolve));
    const secondEntered = new Promise<void>((resolve) => entered.push(resolve));
    harness.ctx.getSupervisorModel = () => ({
      name: "supervisor",
      model: {
        complete: async () =>
          new Promise<{ text: string }>((resolve) => {
            resolvers.push(resolve);
            entered[resolvers.length - 1]?.();
          }),
      },
    });
    const makeInput = (chain: any) => ({
      ctx: harness.ctx,
      hub: harness.hub,
      approvals: harness.approvals,
      session: harness.session,
      topic: harness.topic,
      chain,
      trigger: "turn_end" as const,
      turnJustEnded: true,
      repeatedFailureSignals: [],
      taskAnomalySignals: [],
      nowMs: 1_000_000,
      now: () => 1_000_000,
    });
    const oldCheck = runSupervisorHealthCheck(
      makeInput({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    );
    await firstEntered;
    parkSupervisorChain({
      ctx: harness.ctx,
      hub: harness.hub,
      sessionId: harness.session.id,
      topicId: harness.topic.id,
      observation: "manual park invalidates old turn-end check",
    });
    harness.chainRow.chain_id = "c2";
    harness.chainRow.stopped_until_user = 0;
    harness.chainRow.supervisor_state = "ok";
    const newCheck = runSupervisorHealthCheck(
      makeInput({ startedAt: 995_000, continuationTurns: 0, stoppedUntilUser: false }),
    );
    await secondEntered;
    const healthy = { text: "{\"observations_for_main\":[],\"calls\":[],\"next_check_seconds\":null}" };
    resolvers[1]?.(healthy);
    await newCheck;
    const decisionsAfterNew = harness.decisions.length;
    resolvers[0]?.(healthy);
    await oldCheck;
    expect(harness.decisions).toHaveLength(decisionsAfterNew);
    expect(
      harness.logs.some(
        (entry) =>
          entry.event === "supervisor_stale_result_dropped" && entry.payload.reason === "generation_changed",
      ),
    ).toBe(true);
    expectNoSupervisorErrors(harness);
  });

  test("supervisor prompt uses real newlines", () => {
    const prompt = buildSupervisorPrompt({
      trigger: "patrol",
      turnRunning: false,
      openTodoCount: 2,
      goalText: "goal",
      runningCalls: [
        {
          id: "tool:1",
          kind: "tool",
          elapsedSeconds: 8,
          secondsSinceOutput: 4,
          hasOutputStream: true,
          outputTailLines: ["line1", "line2"],
          cpuBusy: false,
          ownTimeoutSeconds: 30,
          nextPatrolAt: null,
        },
      ],
      taskAnomalySignals: ["task a", "task b"],
      repeatedFailureSignals: ["fail a", "fail b"],
    });
    expect(prompt).toContain("outputTail:\nline1\nline2");
    expect(prompt).toContain("TaskSignals:\ntask a\ntask b");
    expect(prompt).toContain("FailureSignals:\nfail a\nfail b");
    expect(prompt.includes("\\n")).toBe(false);
  });
});
