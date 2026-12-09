import { describe, expect, test } from "bun:test";
import {
  planSupervisorAction,
  type SupervisorHealthOutput,
  type SupervisorPlanConfig,
  type SupervisorSnapshot,
} from "../src/server/supervisorPlan";

const cfg: SupervisorPlanConfig = {
  debounceSeconds: 30,
  patrolStartSeconds: 300,
  chainIdleSeconds: 120,
  autoContinueMaxMinutes: 360,
  autoContinueHardMaxTurns: 100,
  modelHardMaxMinutes: 30,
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
    turnJustEnded: false,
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
  test("turn-ended open todos triggers check and continuation (model path)", () => {
    const snapshot = baseSnapshot({ turnJustEnded: true });
    const supervisor: SupervisorHealthOutput = {
      observations_for_main: ["stopped while todos open"],
      calls: [],
      next_check_seconds: null,
    };
    const planned = planSupervisorAction(snapshot, cfg, supervisor);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.continuationMessage).toContain("stopped while todos open");
    expect(planned.continuationOrigin).toBe("system");
  });

  test("turn-ended open todos still continues on fallback path", () => {
    const snapshot = baseSnapshot({ turnJustEnded: true });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.fallbackUsed).toBe(true);
    expect(planned.continuationMessage).toContain("turn ended while 2 todos are still open");
  });

  test("lost trigger (chain idle) triggers check", () => {
    const snapshot = baseSnapshot({ chainIdleSeconds: 121 });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.observationsForMain.join(" | ")).toContain("chain idle");
  });

  test("long-running call patrol and recheck", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool-1",
          kind: "tool",
          elapsedSeconds: 301,
          secondsSinceOutput: 10,
          cpuBusy: true,
          ownTimeoutSeconds: 1200,
          nextPatrolAt: null,
        },
      ],
    });
    const supervisor: SupervisorHealthOutput = {
      observations_for_main: [],
      calls: [{ id: "tool-1", decision: "wait", reason: "still active" }],
      next_check_seconds: 420,
    };
    const planned = planSupervisorAction(snapshot, cfg, supervisor);
    expect(planned.shouldRunCheck).toBe(true);
    expect(planned.nextCheckSeconds).toBe(420);
    expect(planned.callActions[0]?.action).toBe("wait");
  });

  test("supervisor exception -> fallback observations still emitted", () => {
    const snapshot = baseSnapshot({
      repeatedFailureSignals: ["same shell command failed 3 times"],
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.fallbackUsed).toBe(true);
    expect(planned.observationsForMain).toContain("same shell command failed 3 times");
  });
});

describe("B) no false kill", () => {
  test("fallback never terminates patrol calls on suspicion", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "tool-2",
          kind: "tool",
          elapsedSeconds: 900,
          secondsSinceOutput: 5,
          cpuBusy: true,
          ownTimeoutSeconds: 1800,
          nextPatrolAt: null,
        },
      ],
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    const terminations = planned.callActions.filter((a) => a.action === "terminate");
    expect(terminations.length).toBe(0);
  });

  test("fallback only applies hard ceilings", () => {
    const snapshot = baseSnapshot({
      runningCalls: [
        {
          id: "model-hard",
          kind: "model",
          elapsedSeconds: 31 * 60,
          secondsSinceOutput: 600,
          cpuBusy: false,
          ownTimeoutSeconds: null,
          nextPatrolAt: null,
        },
      ],
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    const terminations = planned.callActions.filter((a) => a.action === "terminate");
    expect(terminations.length).toBe(1);
    expect(terminations[0]?.id).toBe("model-hard");
  });

  test("no signals -> no model call and no message", () => {
    const snapshot = baseSnapshot({
      hasOpenNonBlockedTodos: false,
      openTodoCount: 0,
      totalTodoCount: 1,
      doneTodoCount: 1,
      chainIdleSeconds: 0,
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.shouldRunCheck).toBe(false);
    expect(planned.shouldCallModel).toBe(false);
    expect(planned.continuationMessage).toBeNull();
  });
});

describe("C) safe failure", () => {
  test("stop/cancel/user/preemption rails block continuation", () => {
    const variants: Array<Partial<SupervisorSnapshot>> = [
      { hardStopRequested: true },
      { queuedCancelRequested: true },
      { userOriginMessageArrived: true },
      { hasPendingApproval: true },
      { hasRunningOrQueuedTask: true },
      { hasQueuedUserMessage: true },
    ];
    for (const patch of variants) {
      const snapshot = baseSnapshot({ turnJustEnded: true, ...patch });
      const planned = planSupervisorAction(snapshot, cfg, null);
      expect(planned.continuationMessage).toBeNull();
    }
  });

  test("time cap and hard max stop chain", () => {
    const s1 = baseSnapshot({
      chainStartedAtMs: 1_000_000 - 361 * 60_000,
      nowMs: 1_000_000,
    });
    expect(planSupervisorAction(s1, cfg, null).stopChain).toBe(true);
    const s2 = baseSnapshot({ continuationTurns: 100 });
    expect(planSupervisorAction(s2, cfg, null).stopChain).toBe(true);
  });

  test("coalescing within 30s suppresses duplicate checks", () => {
    const snapshot = baseSnapshot({
      turnJustEnded: true,
      lastCheckAtMs: 1_000_000 - 10_000,
    });
    const planned = planSupervisorAction(snapshot, cfg, null);
    expect(planned.shouldRunCheck).toBe(false);
    expect(planned.coalesced).toBe(true);
  });

  test("invalid supervisor result shape falls back", () => {
    const snapshot = baseSnapshot({ turnJustEnded: true });
    const invalid = {
      observations_for_main: "bad",
      calls: "bad",
      next_check_seconds: null,
    } as unknown as SupervisorHealthOutput;
    const planned = planSupervisorAction(snapshot, cfg, invalid);
    expect(planned.fallbackUsed).toBe(true);
    expect(planned.continuationOrigin).toBe("system");
  });

  test("supervisor-originated messages are always system-origin", () => {
    const snapshot = baseSnapshot({ turnJustEnded: true });
    const planned = planSupervisorAction(snapshot, cfg, null);
    if (planned.continuationMessage) {
      expect(planned.continuationOrigin).toBe("system");
    }
  });
});
