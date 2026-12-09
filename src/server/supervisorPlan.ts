export type SupervisorOrigin = "system";

export interface RunningCallSnapshot {
  id: string;
  kind: "tool" | "model";
  elapsedSeconds: number;
  startedAtMs?: number;
  secondsSinceOutput: number | null;
  lastOutputAtMs?: number | null;
  cpuBusy: boolean | null;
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
  turnJustEnded: boolean;
  lastCheckAtMs: number | null;
  checkRunning: boolean;
  hasPendingApproval: boolean;
  hasQueuedUserMessage: boolean;
  hasRunningOrQueuedTask: boolean;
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
}

export interface SupervisorPlanResult {
  shouldRunCheck: boolean;
  shouldCallModel: boolean;
  fallbackUsed: boolean;
  coalesced: boolean;
  observationsForMain: string[];
  continuationMessage: string | null;
  continuationOrigin: SupervisorOrigin | null;
  callActions: Array<{
    id: string;
    action: "wait" | "terminate";
    reason: string;
  }>;
  nextCheckSeconds: number | null;
  stopChain: boolean;
}

function clampRecheckSeconds(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(60, Math.min(1800, Math.floor(value)));
}

function composeFallbackObservations(snapshot: SupervisorSnapshot): string[] {
  const out: string[] = [];
  if (snapshot.turnJustEnded && snapshot.hasOpenNonBlockedTodos) {
    out.push(`turn ended while ${snapshot.openTodoCount} todos are still open`);
  }
  if (snapshot.chainIdleSeconds >= 120 && snapshot.hasOpenNonBlockedTodos) {
    out.push(`chain idle for ${snapshot.chainIdleSeconds}s with open todos`);
  }
  for (const signal of snapshot.repeatedFailureSignals) {
    out.push(signal);
  }
  for (const signal of snapshot.taskAnomalySignals) {
    out.push(signal);
  }
  for (const call of snapshot.runningCalls) {
    if (call.elapsedSeconds >= 300) {
      out.push(`${call.kind} call ${call.id} running ${call.elapsedSeconds}s`);
    }
  }
  return [...new Set(out)].slice(0, 20);
}

function hasAttentionSignal(snapshot: SupervisorSnapshot, config: SupervisorPlanConfig): boolean {
  if (snapshot.turnJustEnded && snapshot.hasOpenNonBlockedTodos) {
    return true;
  }
  if (snapshot.chainIdleSeconds >= config.chainIdleSeconds && snapshot.hasOpenNonBlockedTodos) {
    return true;
  }
  if (snapshot.repeatedFailureSignals.length > 0) {
    return true;
  }
  if (snapshot.taskAnomalySignals.length > 0) {
    return true;
  }
  for (const call of snapshot.runningCalls) {
    if (call.elapsedSeconds >= config.patrolStartSeconds) {
      if (call.nextPatrolAt == null || snapshot.nowMs / 1000 >= call.nextPatrolAt) {
        return true;
      }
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

export function planSupervisorAction(
  snapshot: SupervisorSnapshot,
  config: SupervisorPlanConfig,
  supervisorResult: SupervisorHealthOutput | null,
): SupervisorPlanResult {
  const elapsedMinutes = (snapshot.nowMs - snapshot.chainStartedAtMs) / 60000;
  if (!snapshot.chainActive) {
    return {
      shouldRunCheck: false,
      shouldCallModel: false,
      fallbackUsed: false,
      coalesced: false,
      observationsForMain: [],
      continuationMessage: null,
      continuationOrigin: null,
      callActions: [],
      nextCheckSeconds: null,
      stopChain: false,
    };
  }

  const timeCapReached =
    config.autoContinueMaxMinutes > 0 && elapsedMinutes >= config.autoContinueMaxMinutes;
  const hardMaxReached =
    config.autoContinueHardMaxTurns > 0 &&
    snapshot.continuationTurns >= config.autoContinueHardMaxTurns;
  if (timeCapReached || hardMaxReached) {
    return {
      shouldRunCheck: false,
      shouldCallModel: false,
      fallbackUsed: false,
      coalesced: false,
      observationsForMain: [],
      continuationMessage: null,
      continuationOrigin: null,
      callActions: [],
      nextCheckSeconds: null,
      stopChain: true,
    };
  }

  const signal = hasAttentionSignal(snapshot, config);
  const recentCheck =
    snapshot.lastCheckAtMs !== null &&
    snapshot.nowMs - snapshot.lastCheckAtMs < config.debounceSeconds * 1000;
  const coalesced = snapshot.checkRunning || recentCheck;
  const shouldRunCheck = signal && !coalesced;
  const shouldCallModel = shouldRunCheck;

  const fallbackObservations = composeFallbackObservations(snapshot);
  const useFallback =
    shouldRunCheck &&
    (!supervisorResult ||
      !Array.isArray(supervisorResult.observations_for_main) ||
      !Array.isArray(supervisorResult.calls));

  const observations = shouldRunCheck
    ? (useFallback
        ? fallbackObservations
        : supervisorResult!.observations_for_main.filter((v) => typeof v === "string" && v.trim()).slice(0, 20))
    : [];
  const callActions = shouldRunCheck && !useFallback
    ? supervisorResult!.calls
        .filter((entry) => entry && typeof entry.id === "string" && (entry.decision === "wait" || entry.decision === "terminate"))
        .map((entry) => ({
          id: entry.id,
          action: entry.decision,
          reason: typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : "supervisor decision",
        }))
    : snapshot.runningCalls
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
          reason: "hard ceiling reached",
        }));

  const nextCheckSeconds = shouldRunCheck && !useFallback
    ? clampRecheckSeconds(supervisorResult!.next_check_seconds)
    : null;

  const canContinue = snapshot.hasOpenNonBlockedTodos && !railStopsContinuation(snapshot);
  const attentionObservations = observations.length > 0;
  const continuationMessage =
    canContinue && attentionObservations
      ? `[Supervisor] Observations: ${observations.join(" | ")}`
      : null;

  return {
    shouldRunCheck,
    shouldCallModel,
    fallbackUsed: useFallback,
    coalesced,
    observationsForMain: observations,
    continuationMessage,
    continuationOrigin: continuationMessage ? "system" : null,
    callActions,
    nextCheckSeconds,
    stopChain: false,
  };
}
