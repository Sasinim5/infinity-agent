import { describe, expect, test } from "bun:test";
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
  createSupervisorSemaphore,
  isParkSupervisorChainNoop,
  isSupervisorResultCurrent,
  shouldStartSupervisorCheck,
  supervisorStaleReason,
} from "../src/server/ws";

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
