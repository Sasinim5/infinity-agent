import type { TopicTodoItem } from "../topics/topics";

export interface TodoProgressSnapshot {
  total: number;
  completed: number;
  signature: string;
}

export function buildTodoProgressSnapshot(todos: TopicTodoItem[]): TodoProgressSnapshot {
  const completed = todos.filter((todo) => todo.status === "done" || todo.status === "blocked").length;
  const signature = todos
    .map((todo) =>
      `${todo.status}:${todo.content}${todo.status === "blocked" && todo.blocker ? `:${todo.blocker}` : ""}`,
    )
    .join("||");
  return {
    total: todos.length,
    completed,
    signature,
  };
}

export function nextStalledCounter(
  previousStalledCounter: number,
  before: TodoProgressSnapshot,
  after: TodoProgressSnapshot,
): number {
  if (after.completed > before.completed) {
    return 0;
  }
  return previousStalledCounter + 1;
}

export interface GoalState {
  goal: string;
  amendments: string[];
}

export function appendGoalAmendment(state: GoalState, amendment: string): GoalState {
  const text = amendment.trim();
  if (!text) {
    return state;
  }
  return {
    goal: state.goal,
    amendments: [...state.amendments, text],
  };
}

export interface SupervisorObservation {
  status: "normal" | "attention";
  observations: string[];
}

export function parseSupervisorObservationJson(text: string): SupervisorObservation | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const status = record.status;
  const observationsRaw = record.observations;
  if (status !== "normal" && status !== "attention") {
    return null;
  }
  if (!Array.isArray(observationsRaw)) {
    return null;
  }
  const observations = observationsRaw
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    .slice(0, 40);
  return { status, observations };
}

export interface SupervisorStallDecision {
  decision: "wait" | "terminate";
  recheckSeconds: number;
  reason?: string;
}

export function parseSupervisorStallDecisionJson(text: string): SupervisorStallDecision | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.decision === "terminate") {
    const reason = typeof record.reason === "string" ? record.reason.trim() : "";
    return {
      decision: "terminate",
      recheckSeconds: 0,
      ...(reason ? { reason } : {}),
    };
  }
  if (record.decision !== "wait") {
    return null;
  }
  const raw = typeof record.recheck_seconds === "number" ? record.recheck_seconds : null;
  const recheckSeconds = raw === null ? 300 : Math.max(60, Math.min(1800, Math.floor(raw)));
  return {
    decision: "wait",
    recheckSeconds,
  };
}

export function shouldPatrolLongRunning(input: {
  elapsedSeconds: number;
  patrolStartSeconds: number;
  nextPatrolAtSeconds: number | null;
}): boolean {
  const elapsed = Math.max(0, input.elapsedSeconds);
  const start = Math.max(1, input.patrolStartSeconds);
  if (elapsed < start) {
    return false;
  }
  if (input.nextPatrolAtSeconds === null) {
    return true;
  }
  return elapsed >= input.nextPatrolAtSeconds;
}
