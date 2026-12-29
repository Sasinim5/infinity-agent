import type { AppContext } from "../app/context";
import { countOpenTodos } from "../topics/topics";

export type ChainUiStatus = "running" | "advancing" | "parked" | "attention" | "error" | null;
export const PARKED_CHAIN_GENERIC_OBSERVATION = "paused — send a message in this topic to resume";

export function computeChainUiStatus(input: {
  openTodoCount: number;
  stoppedUntilUser: boolean;
  supervisorState: string;
  runningTurn: boolean;
  showInactiveError?: boolean;
}): ChainUiStatus {
  const chainActive = input.openTodoCount > 0 && !input.stoppedUntilUser;
  const parked = input.openTodoCount > 0 && input.stoppedUntilUser;
  if (!chainActive && !parked && input.supervisorState !== "attention" && input.supervisorState !== "error") {
    return null;
  }
  if (input.supervisorState === "error") {
    return chainActive || input.showInactiveError ? "error" : null;
  }
  if (input.supervisorState === "attention") {
    return "attention";
  }
  if (parked) {
    return "parked";
  }
  if (input.runningTurn) {
    return "running";
  }
  return chainActive ? "advancing" : null;
}

export function summarizePatrolWorkspaces(
  workspaces: Array<{ status: ChainUiStatus; topics: Array<{ status: ChainUiStatus }> }>,
): {
  mostSevere: ChainUiStatus;
  activeWorkspaceCount: number;
  attentionTopicCount: number;
} {
  const active = workspaces.filter((ws) => ws.topics.some((tp) => tp.status !== "parked"));
  const rank = (v: ChainUiStatus): number =>
    v === "error" ? 4 : v === "attention" ? 3 : v === "running" ? 2 : v === "advancing" ? 1 : 0;
  const mostSevere = active.reduce<ChainUiStatus>(
    (best, ws) => (rank(ws.status) > rank(best) ? ws.status : best),
    null,
  );
  const attentionTopicCount = active.reduce(
    (sum, ws) => sum + ws.topics.filter((tp) => tp.status === "attention").length,
    0,
  );
  return {
    mostSevere,
    activeWorkspaceCount: active.length,
    attentionTopicCount,
  };
}

export function parseMessageMeta(metaJson: string | null): Record<string, unknown> | null {
  if (!metaJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(metaJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function decisionFirstObservation(observationsJson: string): string | null {
  try {
    const observations = JSON.parse(observationsJson) as string[];
    const first = observations.find((item) => typeof item === "string" && item.trim());
    if (first) {
      return first.slice(0, 180);
    }
  } catch {
    // ignore
  }
  return null;
}

export function latestSupervisorDecisionObservation(
  ctx: AppContext,
  topicId: string,
  status: ChainUiStatus | null = null,
): string | null {
  const rows = ctx.store.listSupervisorDecisions(topicId, status === "parked" ? 50 : 1);
  if (status === "parked") {
    const currentChainId = ctx.store.getSupervisorChain(topicId)?.chain_id ?? null;
    if (!currentChainId) {
      return PARKED_CHAIN_GENERIC_OBSERVATION;
    }
    for (const row of rows) {
      if (row.mode !== "parked" || row.chain_id !== currentChainId) {
        continue;
      }
      const observed = decisionFirstObservation(row.observations_json);
      if (observed) {
        return observed;
      }
    }
    return PARKED_CHAIN_GENERIC_OBSERVATION;
  }
  for (const row of rows) {
    const observed = decisionFirstObservation(row.observations_json);
    if (observed) {
      return observed;
    }
  }
  return null;
}

export function sessionSummaries(ctx: AppContext): Array<{
  id: string;
  name: string;
  cwd: string;
  topicCount: number;
  lastActiveAt: string;
  chainStatus: ChainUiStatus;
  chainAttentionCount: number;
}> {
  return ctx.store.listSessions().map((session) => {
    const topics = ctx.store.listTopics(session.id);
    let attentionCount = 0;
    let status: ChainUiStatus = null;
    const rank = (v: ChainUiStatus): number =>
      v === "error" ? 5 : v === "attention" ? 4 : v === "running" ? 3 : v === "advancing" ? 2 : v === "parked" ? 1 : 0;
    for (const topic of topics) {
      const chain = ctx.store.getSupervisorChain(topic.id);
      if (!chain) {
        continue;
      }
      const open = countOpenTodos(ctx.topicService.getTopicTodos(topic.id));
      const topicStatus = computeChainUiStatus({
        openTodoCount: open,
        stoppedUntilUser: chain.stopped_until_user === 1,
        supervisorState: chain.supervisor_state,
        runningTurn: false,
        showInactiveError: true,
      });
      if (topicStatus === "attention") {
        attentionCount += 1;
      }
      if (rank(topicStatus) > rank(status)) {
        status = topicStatus;
      }
    }
    return {
      id: session.id,
      name: session.title,
      cwd: session.cwd,
      topicCount: topics.length,
      lastActiveAt: session.last_active_at,
      chainStatus: status,
      chainAttentionCount: attentionCount,
    };
  });
}
