export type SupervisorOrigin = "system";

export interface RunningCallSnapshot {
  id: string;
  kind: "tool" | "model";
  toolName?: string;
  argsSummary?: string;
  elapsedSeconds: number;
  startedAtMs?: number;
  secondsSinceOutput: number | null;
  lastOutputAtMs?: number | null;
  hasOutputStream?: boolean;
  outputTailLines?: string[];
  cpuBusy: boolean | null;
  cpuDeltaMs?: number | null;
  ownTimeoutSeconds?: number | null;
  nextPatrolAt?: number | null;
}

export interface SupervisorSnapshot {
  sessionId: string;
  topicId: string;
  nowMs: number;
  chainActive: boolean;
  chainStartedAtMs: number;
  continuationTurns: number;
  openTodoCount: number;
  doneTodoCount: number;
  totalTodoCount: number;
  hasOpenNonBlockedTodos: boolean;
  openTodoItems?: Array<{ content: string; status: string }>;
  turnJustEnded: boolean;
  turnRunning: boolean;
  lastCheckAtMs: number | null;
  checkRunning: boolean;
  hasPendingApproval: boolean;
  hasQueuedUserMessage: boolean;
  hasRunningOrQueuedTask: boolean;
  idleProgressAllowed: boolean;
  chainStoppedUntilUser: boolean;
  hardStopRequested: boolean;
  queuedCancelRequested: boolean;
  userOriginMessageArrived: boolean;
  chainIdleSeconds: number;
  repeatedFailureSignals: string[];
  taskAnomalySignals: string[];
  runningCalls: RunningCallSnapshot[];
}

export interface SupervisorHealthOutput {
  observations_for_main: string[];
  calls: Array<{
    id: string;
    decision: "wait" | "terminate";
    reason: string;
  }>;
  next_check_seconds: number | null;
}

export interface SupervisorPlanConfig {
  debounceSeconds: number;
  patrolStartSeconds: number;
  chainIdleSeconds: number;
  autoContinueMaxMinutes: number;
  autoContinueHardMaxTurns: number;
  modelHardMaxMinutes: number;
  modelSuspectSeconds: number;
  /** Seconds without output before a tool call is suspect (evidence gate for
      terminate). Optional for backward compatibility; falls back to 600. */
  toolSuspectSeconds?: number;
}

export interface SupervisorPlanResult {
  shouldRunCheck: boolean;
  shouldCallModel: boolean;
  fallbackUsed: boolean;
  coalesced: boolean;
  anomaly: boolean;
  statusHint: "ok" | "advancing" | "attention";
  observationsForMain: string[];
  continuationMessage: string | null;
  steerMessage: string | null;
  /** Visible reminder for the main conversation when there are no open todos
   * (nothing to auto-continue into) but the current chain has task anomalies. */
  noticeMessage: string | null;
  continuationOrigin: SupervisorOrigin | null;
  callActions: Array<{
    id: string;
    action: "wait" | "terminate";
    reason: string;
  }>;
  rejectedTerminations: Array<{
    id: string;
    reason: string;
  }>;
  nextCheckSeconds: number | null;
  stopChain: boolean;
  stopReason: "budget_turns" | "budget_minutes" | null;
}

export interface TaskSignalRow {
  id: number | string;
  status: string;
  chain_id?: string | null;
}

export function shouldParkChain(input: {
  idleMs: number;
  thresholdMs: number;
  hasOpenTodos: boolean;
  busy: boolean;
  stoppedUntilUser: boolean;
}): boolean {
  return (
    input.thresholdMs > 0 &&
    input.idleMs >= input.thresholdMs &&
    input.hasOpenTodos &&
    !input.busy &&
    !input.stoppedUntilUser
  );
}

/**
 * Task anomaly signals scoped to the current auto-continue chain.
 * - Finished-bad tasks (failed/interrupted/cancelled) only count when they
 *   were spawned in the current chain; old chains' leftovers are ignored.
 * - pending_review tasks always count (regardless of chain) so a verification
 *   is never silently dropped.
 */
export function collectChainTaskSignals(
  tasks: TaskSignalRow[],
  currentChainId: string | null,
): string[] {
  const out: string[] = [];
  for (const task of tasks) {
    if (task.status === "pending_review") {
      out.push(`task #${task.id} is pending_review and awaits verification`);
      continue;
    }
    if (task.status === "failed" || task.status === "interrupted" || task.status === "cancelled") {
      if (currentChainId && task.chain_id === currentChainId) {
        out.push(`task #${task.id} is ${task.status} and needs handling`);
      }
    }
  }
  return out;
}

function normalizeSteerSignal(signal: string): string {
  return signal.trim().toLowerCase().replace(/\s+/g, " ");
}

export function collectUnsteeredFailureSignals(
  turnId: string,
  signals: string[],
  steeredByTurn: Map<string, Set<string>>,
): string[] {
  const out: string[] = [];
  const seen = steeredByTurn.get(turnId) ?? new Set<string>();
  const perBatch = new Set<string>();
  for (const raw of signals) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const normalized = normalizeSteerSignal(trimmed);
    if (perBatch.has(normalized) || seen.has(normalized)) {
      continue;
    }
    perBatch.add(normalized);
    seen.add(normalized);
    out.push(trimmed);
  }
  steeredByTurn.set(turnId, seen);
  return out;
}

function clampRecheckSeconds(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(60, Math.min(1800, Math.floor(value)));
}

function hardCeilingTerminations(
  snapshot: SupervisorSnapshot,
  config: SupervisorPlanConfig,
): Array<{ id: string; action: "terminate"; reason: string }> {
  return snapshot.runningCalls
    .filter((call) => {
      if (call.kind === "model") {
        return config.modelHardMaxMinutes > 0 && call.elapsedSeconds >= config.modelHardMaxMinutes * 60;
      }
      if (typeof call.ownTimeoutSeconds === "number" && call.ownTimeoutSeconds > 0) {
        return call.elapsedSeconds >= call.ownTimeoutSeconds;
      }
      return false;
    })
    .map((call) => ({
      id: call.id,
      action: "terminate" as const,
      reason:
        call.kind === "model"
          ? `hard ceiling: model request exceeded ${config.modelHardMaxMinutes} minutes`
          : "hard ceiling: tool timeout reached",
    }));
}

function deterministicOpenTodoObservation(snapshot: SupervisorSnapshot): string | null {
  if (!(snapshot.turnJustEnded && snapshot.hasOpenNonBlockedTodos)) {
    return null;
  }
  const list = (snapshot.openTodoItems ?? [])
    .slice(0, 6)
    .map((todo, idx) => `${idx + 1}. [${todo.status}] ${todo.content}`)
    .join(" | ");
  return `the main agent stopped while ${snapshot.openTodoCount} todos are open${list ? `: ${list}` : ""}`;
}

function composeFallbackObservations(
  snapshot: SupervisorSnapshot,
  config: SupervisorPlanConfig,
): string[] {
  const out: string[] = [];
  const openTodosLine = deterministicOpenTodoObservation(snapshot);
  if (openTodosLine) {
    out.push(openTodosLine);
  }
  if (
    snapshot.idleProgressAllowed &&
    snapshot.chainIdleSeconds >= config.chainIdleSeconds &&
    snapshot.hasOpenNonBlockedTodos &&
    !snapshot.turnRunning
  ) {
    out.push(`chain idle for ${snapshot.chainIdleSeconds}s with open todos`);
  }
  for (const signal of snapshot.repeatedFailureSignals) {
    out.push(signal);
  }
  for (const signal of snapshot.taskAnomalySignals) {
    out.push(signal);
  }
  return [...new Set(out)].slice(0, 20);
}

function hasAttentionSignal(snapshot: SupervisorSnapshot, config: SupervisorPlanConfig): boolean {
  if (snapshot.turnJustEnded && snapshot.hasOpenNonBlockedTodos) {
    return true;
  }
  if (
    snapshot.idleProgressAllowed &&
    snapshot.chainIdleSeconds >= config.chainIdleSeconds &&
    snapshot.hasOpenNonBlockedTodos &&
    !snapshot.turnRunning
  ) {
    return true;
  }
  if (snapshot.repeatedFailureSignals.length > 0) {
    return true;
  }
  if (snapshot.taskAnomalySignals.length > 0) {
    return true;
  }
  for (const call of snapshot.runningCalls) {
    if (call.elapsedSeconds < config.patrolStartSeconds) {
      continue;
    }
    if (call.nextPatrolAt == null || snapshot.nowMs / 1000 >= call.nextPatrolAt) {
      return true;
    }
  }
  return false;
}

function hasPatrolSignal(snapshot: SupervisorSnapshot, config: SupervisorPlanConfig): boolean {
  for (const call of snapshot.runningCalls) {
    if (call.elapsedSeconds < config.patrolStartSeconds) {
      continue;
    }
    if (call.nextPatrolAt == null || snapshot.nowMs / 1000 >= call.nextPatrolAt) {
      return true;
    }
  }
  return false;
}

function railStopsContinuation(snapshot: SupervisorSnapshot): boolean {
  return (
    snapshot.hardStopRequested ||
    snapshot.queuedCancelRequested ||
    snapshot.userOriginMessageArrived ||
    snapshot.chainStoppedUntilUser ||
    snapshot.hasPendingApproval ||
    snapshot.hasQueuedUserMessage ||
    snapshot.hasRunningOrQueuedTask
  );
}

function railStopsSteer(snapshot: SupervisorSnapshot): boolean {
  return (
    snapshot.hardStopRequested ||
    snapshot.queuedCancelRequested ||
    snapshot.userOriginMessageArrived ||
    snapshot.chainStoppedUntilUser ||
    snapshot.hasPendingApproval ||
    snapshot.hasQueuedUserMessage
  );
}

function effectiveSecondsSinceOutput(call: RunningCallSnapshot): number {
  return call.secondsSinceOutput ?? call.elapsedSeconds;
}

function validateModelCallAction(
  call: RunningCallSnapshot,
  decision: "wait" | "terminate",
  reason: string,
  config: SupervisorPlanConfig,
): {
  accepted: { id: string; action: "wait" | "terminate"; reason: string };
  rejected?: { id: string; reason: string };
} {
  if (decision === "wait") {
    return {
      accepted: {
        id: call.id,
        action: "wait",
        reason,
      },
    };
  }
  if (call.kind === "tool") {
    const allowTerminate =
      (effectiveSecondsSinceOutput(call) >= (config.toolSuspectSeconds ?? 600) || call.hasOutputStream === false) &&
      call.cpuBusy !== true;
    if (!allowTerminate) {
      return {
        accepted: {
          id: call.id,
          action: "wait",
          reason: "evidence gate rejected terminate",
        },
        rejected: {
          id: call.id,
          reason: "tool terminate rejected by evidence gate",
        },
      };
    }
    return {
      accepted: {
        id: call.id,
        action: "terminate",
        reason,
      },
    };
  }
  const allowTerminate = effectiveSecondsSinceOutput(call) >= config.modelSuspectSeconds;
  if (!allowTerminate) {
    return {
      accepted: {
        id: call.id,
        action: "wait",
        reason: "suspect threshold not reached",
      },
      rejected: {
        id: call.id,
        reason: "model terminate rejected by suspect threshold",
      },
    };
  }
  return {
    accepted: {
      id: call.id,
      action: "terminate",
      reason,
    },
  };
}

export function planSupervisorAction(
  snapshot: SupervisorSnapshot,
  config: SupervisorPlanConfig,
  supervisorResult: SupervisorHealthOutput | null,
): SupervisorPlanResult {
  const hardTerminationsNow = hardCeilingTerminations(snapshot, config);
  const recentCheck =
    snapshot.lastCheckAtMs !== null &&
    snapshot.nowMs - snapshot.lastCheckAtMs < config.debounceSeconds * 1000;
  // A turn end is a one-shot event: if the debounce swallowed it, nothing
  // would re-trigger the check (a short auto-continued turn ending <30s after
  // the previous check left the chain stalled). Only an in-flight check
  // coalesces a turn-end trigger.
  const coalesced = snapshot.checkRunning || (recentCheck && !snapshot.turnJustEnded);
  const canObserveMain = snapshot.chainActive && !snapshot.chainStoppedUntilUser;
  const patrolSignal = hasPatrolSignal(snapshot, config);
  const signal = canObserveMain ? hasAttentionSignal(snapshot, config) : patrolSignal;
  const shouldRunCheck = hardTerminationsNow.length > 0 || (signal && !coalesced);
  const shouldCallModel = shouldRunCheck && hardTerminationsNow.length === 0;
  const useFallback =
    shouldRunCheck &&
    (!supervisorResult ||
      !Array.isArray(supervisorResult.observations_for_main) ||
      !Array.isArray(supervisorResult.calls));
  const elapsedMinutes = (snapshot.nowMs - snapshot.chainStartedAtMs) / 60000;

  const hardMaxReached =
    snapshot.chainActive &&
    config.autoContinueHardMaxTurns > 0 &&
    snapshot.continuationTurns >= config.autoContinueHardMaxTurns;
  const timeCapReached =
    snapshot.chainActive &&
    config.autoContinueMaxMinutes > 0 &&
    elapsedMinutes >= config.autoContinueMaxMinutes;
  if (timeCapReached || hardMaxReached) {
    return {
      shouldRunCheck: false,
      shouldCallModel: false,
      fallbackUsed: false,
      coalesced,
      anomaly: hardTerminationsNow.length > 0,
      statusHint: hardTerminationsNow.length > 0 ? "attention" : "ok",
      observationsForMain: [],
      continuationMessage: null,
      steerMessage: null,
      noticeMessage: null,
      continuationOrigin: null,
      callActions: hardTerminationsNow,
      rejectedTerminations: [],
      nextCheckSeconds: null,
      stopChain: true,
      stopReason: timeCapReached ? "budget_minutes" : "budget_turns",
    };
  }

  const fallbackObservations = composeFallbackObservations(snapshot, config);

  const modelObservations = shouldRunCheck && !useFallback
    ? supervisorResult!.observations_for_main
        .filter((v) => typeof v === "string" && v.trim())
        .map((v) => v.trim())
        .slice(0, 20)
    : [];
  const observationsForMain = [...new Set((useFallback ? fallbackObservations : modelObservations))];
  const openTodosLine = deterministicOpenTodoObservation(snapshot);
  if (openTodosLine && !observationsForMain.includes(openTodosLine)) {
    observationsForMain.unshift(openTodosLine);
  }
  const chainIdleSignal =
    snapshot.idleProgressAllowed &&
    snapshot.chainIdleSeconds >= config.chainIdleSeconds &&
    snapshot.hasOpenNonBlockedTodos &&
    !snapshot.turnRunning;
  const patrolOnlySignal =
    !snapshot.turnJustEnded &&
    !chainIdleSignal &&
    snapshot.repeatedFailureSignals.length === 0 &&
    snapshot.taskAnomalySignals.length === 0;
  if (patrolOnlySignal) {
    observationsForMain.splice(0, observationsForMain.length);
  }
  if (!canObserveMain) {
    observationsForMain.splice(0, observationsForMain.length);
  }

  const hardTerminations = hardTerminationsNow;
  const hardTerminatedIds = new Set(hardTerminations.map((x) => x.id));
  const callActions: Array<{ id: string; action: "wait" | "terminate"; reason: string }> = [];
  const rejectedTerminations: Array<{ id: string; reason: string }> = [];
  if (shouldRunCheck && !useFallback) {
    for (const entry of supervisorResult!.calls) {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        (entry.decision !== "wait" && entry.decision !== "terminate")
      ) {
        continue;
      }
      const call = snapshot.runningCalls.find((item) => item.id === entry.id);
      if (!call) {
        continue;
      }
      if (hardTerminatedIds.has(entry.id)) {
        continue;
      }
      const reason =
        typeof entry.reason === "string" && entry.reason.trim()
          ? entry.reason.trim()
          : "supervisor decision";
      const validated = validateModelCallAction(call, entry.decision, reason, config);
      callActions.push(validated.accepted);
      if (validated.rejected) {
        rejectedTerminations.push(validated.rejected);
      }
    }
  }
  for (const hard of hardTerminations) {
    callActions.push(hard);
  }

  const shouldScheduleFallbackPatrol =
    shouldRunCheck &&
    useFallback &&
    snapshot.runningCalls.some((call) => call.elapsedSeconds >= config.patrolStartSeconds);
  const shouldScheduleModelPatrolDefault =
    shouldRunCheck &&
    !useFallback &&
    snapshot.runningCalls.some((call) => call.elapsedSeconds >= config.patrolStartSeconds) &&
    clampRecheckSeconds(supervisorResult!.next_check_seconds) === null;
  const nextCheckSeconds =
    shouldRunCheck && !useFallback
      ? clampRecheckSeconds(supervisorResult!.next_check_seconds) ??
        (shouldScheduleModelPatrolDefault ? config.patrolStartSeconds : null)
      : shouldScheduleFallbackPatrol
        ? config.patrolStartSeconds
        : null;

  const canContinue =
    canObserveMain &&
    !snapshot.turnRunning &&
    snapshot.hasOpenNonBlockedTodos &&
    observationsForMain.length > 0 &&
    !railStopsContinuation(snapshot);
  const continuationMessage = canContinue
    ? `[Supervisor] Observations: ${observationsForMain.join(" | ")}`
    : null;
  const steerMessage =
    canObserveMain &&
    snapshot.turnRunning &&
    snapshot.repeatedFailureSignals.length > 0 &&
    !railStopsSteer(snapshot)
      ? `[Supervisor] Observations: ${[...new Set(snapshot.repeatedFailureSignals)].join(" | ")}`
      : null;
  // No open todos: never auto-continue (no defined next step), but surface
  // current-chain task anomalies as a visible reminder at turn end.
  const noticeMessage =
    canObserveMain &&
    !snapshot.turnRunning &&
    snapshot.turnJustEnded &&
    !snapshot.hasOpenNonBlockedTodos &&
    !continuationMessage &&
    snapshot.taskAnomalySignals.length > 0
      ? `[巡查员] ${[...new Set(snapshot.taskAnomalySignals)].join(" | ")}`
      : null;
  const anomaly =
    snapshot.repeatedFailureSignals.length > 0 ||
    snapshot.taskAnomalySignals.length > 0 ||
    chainIdleSignal ||
    callActions.some((action) => action.action === "terminate");
  const statusHint: "ok" | "advancing" | "attention" = anomaly
    ? "attention"
    : snapshot.chainActive && snapshot.hasOpenNonBlockedTodos
      ? "advancing"
      : "ok";

  return {
    shouldRunCheck,
    shouldCallModel,
    fallbackUsed: useFallback,
    coalesced,
    anomaly,
    statusHint,
    observationsForMain,
    continuationMessage,
    steerMessage,
    noticeMessage,
    continuationOrigin: continuationMessage ? "system" : null,
    callActions,
    rejectedTerminations,
    nextCheckSeconds,
    stopChain: false,
    stopReason: null,
  };
}
