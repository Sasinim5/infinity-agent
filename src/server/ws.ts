import type { ServerWebSocket } from "bun";
import type { AppContext } from "../app/context";
import type { SessionRuntime, TurnEvents } from "../app/session";
import type { TopicRow } from "../store/db";
import { redactSecrets, redactUnknown } from "../util/redact";
import type { Hub, WsData } from "./hub";
import type { ApprovalRegistry } from "./approvals";
import { sessionSummaries } from "./rest";

type Socket = ServerWebSocket<WsData>;

interface ActiveTurn {
  turnId: string;
  topicId: string | null;
}

/** Per-session turn locks (PROTOCOL: one in-flight turn per session; cross-session parallel). */
const activeTurns = new Map<string, ActiveTurn>();
let turnCounter = 0;

export function activeTurnSnapshot(): Array<{
  sessionId: string;
  turnId: string;
  topicId: string | null;
}> {
  return [...activeTurns.entries()].map(([sessionId, turn]) => ({
    sessionId,
    turnId: turn.turnId,
    topicId: turn.topicId,
  }));
}

export function buildHello(
  ctx: AppContext,
  approvals: ApprovalRegistry,
): Record<string, unknown> {
  const sessions = sessionSummaries(ctx);
  return {
    type: "hello",
    sessions,
    lastActiveSessionId: sessions[0]?.id ?? null,
    activeTurns: activeTurnSnapshot(),
    pendingApprovals: approvals.list(),
    config: { routerMode: ctx.config.router.mode },
    version: 1,
  };
}

function errorEnvelope(
  message: string,
  inReplyTo?: string,
  refId?: string,
): Record<string, unknown> {
  return {
    type: "error",
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(refId ? { refId } : {}),
    message,
  };
}

type WsMessage = Record<string, unknown> & { type?: string };

export async function handleWsMessage(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  ws: Socket,
  raw: string,
): Promise<void> {
  let msg: WsMessage;
  try {
    msg = JSON.parse(raw) as WsMessage;
  } catch {
    hub.send(ws, errorEnvelope("invalid JSON"));
    return;
  }
  switch (msg.type) {
    case "message.send":
      await handleMessageSend(ctx, hub, approvals, ws, msg);
      return;
    case "message.abort":
      handleMessageAbort(ctx, hub, ws, msg);
      return;
    case "approval.resolve":
      handleApprovalResolve(hub, approvals, ws, msg);
      return;
    case "route.preview":
      await handleRoutePreview(ctx, hub, ws, msg);
      return;
    case "route.correct":
      await handleRouteCorrect(ctx, hub, ws, msg);
      return;
    case "task.cancel":
      handleTaskCancel(ctx, hub, ws, msg);
      return;
    default:
      hub.send(ws, errorEnvelope(`unknown message type: ${String(msg.type)}`));
  }
}

/**
 * Auto-start a main-agent verification turn when a background task finishes
 * (tasks.autoVerify). Returns false when the session is busy or the target is
 * invalid — in that case the inbox notice simply waits for the next natural
 * turn (existing behavior).
 */
export async function tryAutoTaskVerifyTurn(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  sessionId: string,
  topicId: string,
  text: string,
): Promise<boolean> {
  if (activeTurns.has(sessionId)) {
    return false;
  }
  const session = ctx.store.getSession(sessionId);
  if (!session) {
    return false;
  }
  const topic = ctx.store.getTopic(topicId);
  if (!topic || topic.session_id !== sessionId) {
    return false;
  }
  const turnId = `t_${++turnCounter}`;
  activeTurns.set(sessionId, { turnId, topicId });
  let runtime: SessionRuntime;
  try {
    runtime = await ctx.getOrCreateRuntime(session);
  } catch {
    activeTurns.delete(sessionId);
    return false;
  }
  hub.broadcast({ type: "turn.start", sessionId, turnId, topicId });
  void runTurn(ctx, hub, approvals, runtime, turnId, text, topic);
  return true;
}

async function handleMessageSend(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  ws: Socket,
  msg: WsMessage,
): Promise<void> {  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const text = typeof msg.text === "string" ? msg.text : "";
  if (!sessionId || !text.trim()) {
    hub.send(ws, errorEnvelope("sessionId and text are required", "message.send"));
    return;
  }
  const session = ctx.store.getSession(sessionId);
  if (!session) {
    hub.send(ws, errorEnvelope(`unknown session ${sessionId}`, "message.send", sessionId));
    return;
  }
  const lock = activeTurns.get(sessionId);
  if (lock) {
    hub.send(ws, {
      type: "turn.rejected",
      sessionId,
      reason: "busy",
      activeTurnId: lock.turnId,
    });
    return;
  }
  let forceTopic: TopicRow | null = null;
  if (typeof msg.topicId === "string" && msg.topicId) {
    forceTopic = ctx.store.getTopic(msg.topicId);
    if (!forceTopic || forceTopic.session_id !== sessionId) {
      hub.send(ws, errorEnvelope(`unknown topic ${msg.topicId}`, "message.send", msg.topicId));
      return;
    }
  }
  // Acquire the per-session turn lock SYNCHRONOUSLY (before any await) so two
  // near-simultaneous sends cannot both pass the busy check.
  const turnId = `t_${++turnCounter}`;
  activeTurns.set(sessionId, {
    turnId,
    topicId: forceTopic?.id ?? null,
  });
  let runtime: SessionRuntime;
  try {
    runtime = await ctx.getOrCreateRuntime(session);
  } catch (error) {
    activeTurns.delete(sessionId);
    hub.send(
      ws,
      errorEnvelope(
        `failed to create session runtime: ${error instanceof Error ? error.message : String(error)}`,
        "message.send",
      ),
    );
    return;
  }
  const turn = activeTurns.get(sessionId)!;
  turn.topicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
  hub.broadcast({ type: "turn.start", sessionId, turnId, topicId: turn.topicId });
  void runTurn(ctx, hub, approvals, runtime, turnId, text, forceTopic);
}

async function runTurn(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  runtime: SessionRuntime,
  turnId: string,
  text: string,
  forceTopic: TopicRow | null,
): Promise<void> {
  const sessionId = runtime.session.id;
  let errorText: string | null = null;
  let statusLine = "";
  let memoryItemCount = 0;
  let conflictCheckCount = 0;
  const startedToolCalls: Array<{ callId: string; name: string }> = [];

  const events: TurnEvents = {
    onContent: (chunk) => {
      hub.broadcast({ type: "stream.delta", sessionId, turnId, text: redactSecrets(chunk) });
    },
    onReasoning: (chunk) => {
      hub.broadcast({ type: "stream.reasoning", sessionId, turnId, text: redactSecrets(chunk) });
    },
    onToolTrace: () => {
      // CLI-oriented formatted trace; Web uses tool.start/tool.end instead.
    },
    onToolStart: (info) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(info.argumentsText || "{}");
        if (parsed && typeof parsed === "object") {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = { _raw: info.argumentsText };
      }
      startedToolCalls.push({ callId: info.callId, name: info.name });
      hub.broadcast({
        type: "tool.start",
        sessionId,
        turnId,
        callId: info.callId,
        tool: info.name,
        args: redactUnknown(args),
        badge: runtime.toolRegistry.approvalBadge(info.name, args),
      });
    },
    onToolEvent: (event) => {
      const idx = startedToolCalls.findIndex((call) => call.name === event.name);
      const callId =
        idx >= 0 ? startedToolCalls.splice(idx, 1)[0].callId : `step_${event.step}`;
      const preview = redactSecrets(event.result.slice(0, 2000));
      hub.broadcast({
        type: "tool.end",
        sessionId,
        turnId,
        callId,
        ok: !event.isError,
        outputPreview: preview,
        truncated: event.result.length > 2000,
        durationMs: event.durationMs,
      });
    },
    onRouteDecided: (info) => {
      hub.broadcast({
        type: "route.decided",
        sessionId,
        turnId,
        topicId: info.topicId,
        via: info.via,
        score: info.score,
        action: info.action,
        title: redactSecrets(info.title),
        candidates: [],
        routeDecisionId: info.routeDecisionId,
      });
      hub.broadcast({ type: "topics.changed", sessionId });
    },
    onMemoryInjected: (info) => {
      memoryItemCount = info.items.length;
      conflictCheckCount = info.conflictCheckCount;
      hub.broadcast({
        type: "memory.injected",
        sessionId,
        turnId,
        items: info.items.map((item) => ({
          kind: item.kind,
          label: redactSecrets(item.label),
          tokens: item.tokens,
        })),
        totalTokens: info.tokenEstimate,
      });
    },
    onStatus: (line) => {
      statusLine = line;
    },
    onNotice: (notice) => {
      const trimmed = notice.trim();
      if (!trimmed) {
        return;
      }
      if (trimmed.startsWith("[error]")) {
        errorText = trimmed.replace(/^\[error\]\s*/, "");
        return;
      }
      hub.broadcast({ type: "toast", level: "info", text: redactSecrets(trimmed) });
    },
    confirm: (tool, summary, args) => {
      return approvals.request({
        sessionId,
        turnId,
        tool,
        // Full (non-truncated) args per PROTOCOL; secrets still redacted.
        args: redactUnknown(args) as Record<string, unknown>,
        display: redactSecrets(`${tool}: ${summary}  (cwd: ${runtime.session.cwd})`),
      });
    },
  };

  try {
    await runtime.handleUserMessage(text, events, { forceTopic });
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
  } finally {
    activeTurns.delete(sessionId);
    // Any approval still pending for this turn can no longer be answered.
    approvals.resolveAllForTurn(sessionId, turnId);
  }

  if (errorText) {
    hub.broadcast({ type: "turn.error", sessionId, turnId, error: redactSecrets(errorText) });
  } else {
    const topic = runtime.state.currentTopic;
    const lastAssistant = topic ? ctx.store.getLastAssistantMessage(topic.id) : null;
    hub.broadcast({
      type: "turn.end",
      sessionId,
      turnId,
      topicId: topic?.id ?? null,
      messageId: lastAssistant?.id ?? null,
      status: {
        model: ctx.currentMainModel,
        mem: memoryItemCount,
        conflictCheck: conflictCheckCount,
        compacted: null,
        statusLine: redactSecrets(statusLine),
      },
    });
  }
  hub.broadcast({ type: "topics.changed", sessionId });
}

function handleMessageAbort(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): void {
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const turnId = typeof msg.turnId === "string" ? msg.turnId : "";
  const lock = activeTurns.get(sessionId);
  if (!lock || lock.turnId !== turnId) {
    hub.send(
      ws,
      errorEnvelope(`no active turn ${turnId} in session ${sessionId}`, "message.abort", turnId),
    );
    return;
  }
  const runtime = ctx.runtimes.get(sessionId);
  runtime?.abortActiveTurn();
  // Pending approvals of the aborted turn resolve "no" (PROTOCOL §3).
  // Approvals are keyed per turn; the registry resolves via the run's finally,
  // but abort should release them immediately:
  const approvalsRef = approvalsHolder;
  approvalsRef?.resolveAllForTurn(sessionId, turnId);
}

// handleMessageAbort needs the registry; wired once at server startup.
let approvalsHolder: ApprovalRegistry | null = null;
export function bindApprovals(approvals: ApprovalRegistry): void {
  approvalsHolder = approvals;
}

function handleApprovalResolve(
  hub: Hub,
  approvals: ApprovalRegistry,
  ws: Socket,
  msg: WsMessage,
): void {
  const approvalId = typeof msg.approvalId === "string" ? msg.approvalId : "";
  const decision = msg.decision;
  if (decision !== "yes" && decision !== "no" && decision !== "always") {
    hub.send(ws, errorEnvelope("decision must be yes|no|always", "approval.resolve", approvalId));
    return;
  }
  // first-wins: unknown or already-resolved ids get an error envelope.
  if (!approvals.resolve(approvalId, decision)) {
    hub.send(
      ws,
      errorEnvelope(`unknown or already resolved approval ${approvalId}`, "approval.resolve", approvalId),
    );
  }
}

async function handleRoutePreview(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): Promise<void> {
  const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const text = typeof msg.text === "string" ? msg.text : "";
  const session = ctx.store.getSession(sessionId);
  if (!session || !text.trim()) {
    hub.send(ws, errorEnvelope("valid sessionId and text are required", "route.preview", reqId));
    return;
  }
  const runtime = ctx.runtimes.get(sessionId);
  const currentTopicId =
    runtime?.state.currentTopic?.id ??
    ctx.store.getMostRecentTopic(sessionId)?.id ??
    null;
  if (ctx.config.router.mode === "off") {
    hub.send(ws, {
      type: "route.preview.result",
      reqId,
      topicId: currentTopicId,
      sim: null,
      via: "rule",
    });
    return;
  }
  const decision = await ctx.router.decide({
    sessionId,
    currentTopicId,
    message: text,
    previousAssistantAskedQuestion: false,
    skipLlmFallback: true,
  });
  hub.send(ws, {
    type: "route.preview.result",
    reqId,
    topicId: decision.topicId ?? (decision.action === "create" ? null : currentTopicId),
    sim: decision.score,
    via: decision.method === "llm" ? "similarity" : decision.method,
  });
}

async function handleRouteCorrect(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): Promise<void> {
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const routeDecisionId =
    typeof msg.routeDecisionId === "number" ? msg.routeDecisionId : Number.NaN;
  const targetTopicId = typeof msg.targetTopicId === "string" ? msg.targetTopicId : "";
  const session = ctx.store.getSession(sessionId);
  if (!session || !Number.isInteger(routeDecisionId) || !targetTopicId) {
    hub.send(ws, errorEnvelope("sessionId, routeDecisionId, targetTopicId required", "route.correct"));
    return;
  }
  const decision = ctx.store.db
    .query("SELECT * FROM route_decisions WHERE id = ?1 AND session_id = ?2 LIMIT 1")
    .get(routeDecisionId, sessionId) as
    | { id: number; message_id: number | null }
    | null;
  if (!decision) {
    hub.send(ws, errorEnvelope(`unknown route decision ${routeDecisionId}`, "route.correct", String(routeDecisionId)));
    return;
  }
  const runtime = await ctx.getOrCreateRuntime(session);

  if (targetTopicId === "new") {
    ctx.store.markRouteCorrection(decision.id, "__new__");
    runtime.state.pendingForcedNewTitle = "";
    await ctx.logger.log("route_correction", {
      session_id: sessionId,
      decision_id: decision.id,
      corrected_to_topic_id: "__new__",
      source: "web",
    });
    hub.broadcast({
      type: "toast",
      level: "info",
      text: "Marked last routing as wrong; next message will force-create a new topic.",
    });
    hub.broadcast({ type: "topics.changed", sessionId });
    return;
  }

  const target = ctx.store.getTopic(targetTopicId);
  if (!target || target.session_id !== sessionId) {
    hub.send(ws, errorEnvelope(`unknown topic ${targetTopicId}`, "route.correct", targetTopicId));
    return;
  }

  // Mirrors CLI /wrong: mark, move the misrouted exchange, refresh both topics.
  ctx.store.markRouteCorrection(decision.id, target.id);
  const sourceUser =
    typeof decision.message_id === "number"
      ? ctx.store.getMessage(decision.message_id)
      : null;
  const sourceTopicId = sourceUser?.topic_id ?? null;
  const messageIdsToMove: number[] = [];
  if (sourceUser) {
    messageIdsToMove.push(sourceUser.id);
    const next = ctx.store.getNextMessageInTopic(sourceUser.topic_id, sourceUser.id);
    if (next && next.role === "assistant") {
      messageIdsToMove.push(next.id);
    }
  }
  if (messageIdsToMove.length > 0) {
    ctx.store.moveMessagesToTopic(messageIdsToMove, target.id);
  }
  if (sourceTopicId && sourceTopicId !== target.id) {
    await ctx.topicService.refreshTopicRepresentation(sourceTopicId);
  }
  await ctx.topicService.refreshTopicRepresentation(target.id);
  const refreshed = ctx.store.getTopic(target.id);
  runtime.state.currentTopic = refreshed ?? target;
  runtime.state.coreMemoryTopicId = null;
  ctx.store.touchTopic(target.id);
  await ctx.logger.log("route_correction", {
    session_id: sessionId,
    decision_id: decision.id,
    corrected_to_topic_id: target.id,
    source: "web",
  });
  hub.broadcast({ type: "topics.changed", sessionId });
}

function handleTaskCancel(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): void {
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const taskId = typeof msg.taskId === "number" ? msg.taskId : Number.NaN;
  if (!ctx.store.getSession(sessionId) || !Number.isInteger(taskId)) {
    hub.send(ws, errorEnvelope("valid sessionId and taskId required", "task.cancel"));
    return;
  }
  // task.event broadcast is emitted by TaskService.onTaskEvent (wired in index.ts).
  const result = ctx.taskService.cancelTask(taskId, sessionId);
  hub.send(ws, { type: "toast", level: "info", text: result });
}

export { errorEnvelope };
