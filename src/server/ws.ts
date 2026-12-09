import type { ServerWebSocket } from "bun";
import type { AppContext } from "../app/context";
import type { SessionRuntime, TurnEvents } from "../app/session";
import type { TopicRow, SessionRow } from "../store/db";
import type { ImageContent } from "../model/port";
import type { TurnTimingSummary } from "../util/turnTiming";
import { redactSecrets, redactUnknown } from "../util/redact";
import { ToolRegistry } from "../tools";
import type { Hub, WsData } from "./hub";
import type { ApprovalRegistry } from "./approvals";
import { sessionSummaries, parseMessageMeta } from "./rest";

type Socket = ServerWebSocket<WsData>;

/** Client-uploaded images: max 4 per message, ~3MB base64 each (~2.2MB binary). */
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_BASE64_CHARS = 4_000_000;

function parseInboundImages(raw: unknown): ImageContent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ImageContent[] = [];
  for (const item of raw.slice(0, MAX_IMAGES_PER_MESSAGE)) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const { data, mimeType } = item as { data?: unknown; mimeType?: unknown };
    if (
      typeof data === "string" &&
      data.length > 0 &&
      data.length <= MAX_IMAGE_BASE64_CHARS &&
      typeof mimeType === "string" &&
      mimeType.startsWith("image/")
    ) {
      out.push({ data, mimeType });
    }
  }
  return out;
}

interface ActiveTurn {
  turnId: string;
  sessionId: string;
  topicId: string | null;
  origin: "user" | "system";
}

/**
 * Turn locks (PROTOCOL: cross-session parallel; within a session, explicit
 * topics run in parallel — locks are per sessionId:topicId; implicit sends
 * hold the whole-session lock and exclude all other turns in that session).
 */
const activeTurns = new Map<string, ActiveTurn>();
let turnCounter = 0;

function lockKey(sessionId: string, topicId: string | null): string {
  return topicId ? `${sessionId}:${topicId}` : sessionId;
}

function canStartTurn(sessionId: string, topicId: string | null): boolean {
  if (activeTurns.has(sessionId)) {
    return false; // an implicit (whole-session) turn excludes everything else
  }
  if (topicId) {
    return !activeTurns.has(lockKey(sessionId, topicId));
  }
  for (const key of activeTurns.keys()) {
    if (key === sessionId || key.startsWith(`${sessionId}:`)) {
      return false;
    }
  }
  return true;
}

export function activeTurnSnapshot(): Array<{
  sessionId: string;
  turnId: string;
  topicId: string | null;
  origin: "user" | "system";
}> {
  return [...activeTurns.values()].map((turn) => ({
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    topicId: turn.topicId,
    origin: turn.origin,
  }));
}

export function buildHello(
  ctx: AppContext,
  approvals: ApprovalRegistry,
): Record<string, unknown> {
  const sessions = sessionSummaries(ctx);
  const persisted = ctx.getPersistedUiState();
  const hasPersisted = persisted.currentSessionId
    ? sessions.some((session) => session.id === persisted.currentSessionId)
    : false;
  return {
    type: "hello",
    sessions,
    lastActiveSessionId: hasPersisted ? persisted.currentSessionId : sessions[0]?.id ?? null,
    uiState: persisted,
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
    case "shell.kill":
      handleShellKill(hub, ws, msg);
      return;
    default:
      hub.send(ws, errorEnvelope(`unknown message type: ${String(msg.type)}`));
  }
}

function handleShellKill(hub: Hub, ws: Socket, msg: WsMessage): void {
  const callId = typeof msg.callId === "string" ? msg.callId.trim() : "";
  if (!callId) {
    hub.send(ws, errorEnvelope("callId is required", "shell.kill"));
    return;
  }
  const ok = ToolRegistry.killLiveShellByCallId(callId);
  hub.send(ws, { type: "shell.kill.result", callId, ok });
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
  if (!canStartTurn(sessionId, topicId)) {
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
  activeTurns.set(lockKey(sessionId, topicId), { turnId, sessionId, topicId, origin: "system" });
  let runtime: SessionRuntime;
  try {
    runtime = await ctx.getOrCreateRuntime(session);
  } catch {
    activeTurns.delete(lockKey(sessionId, topicId));
    return false;
  }
  hub.broadcast({
    type: "turn.start",
    sessionId,
    turnId,
    topicId,
    origin: "system",
    text: redactSecrets(text.slice(0, 500)),
    queueRemaining: pendingSends.get(sessionId)?.length ?? 0,
  });
  void runTurn(ctx, hub, approvals, runtime, turnId, text, topic, undefined, "system");
  return true;
}

/** Per-session FIFO of messages sent while a turn is running (busy no longer rejects). */
const pendingSends = new Map<
  string,
  Array<{ text: string; topicId: string | null; images?: ImageContent[]; origin: "user" | "system" }>
>();

function broadcastQueueState(hub: Hub, sessionId: string): void {
  hub.broadcast({ type: "turn.queue", sessionId, count: pendingSends.get(sessionId)?.length ?? 0 });
}

/** Acquire the turn lock and run one turn. Assumes no active lock. */
async function startTurn(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  session: SessionRow,
  text: string,
  topicIdRaw: string | null,
  images?: ImageContent[],
  origin: "user" | "system" = "user",
): Promise<boolean> {
  let forceTopic: TopicRow | null = null;
  if (topicIdRaw) {
    forceTopic = ctx.store.getTopic(topicIdRaw);
    if (!forceTopic || forceTopic.session_id !== session.id) {
      return false;
    }
  }
  const sessionId = session.id;
  const key = lockKey(sessionId, forceTopic?.id ?? null);
  const turnId = `t_${++turnCounter}`;
  activeTurns.set(key, { turnId, sessionId, topicId: forceTopic?.id ?? null, origin });
  let runtime: SessionRuntime;
  try {
    runtime = await ctx.getOrCreateRuntime(session);
  } catch {
    activeTurns.delete(key);
    return false;
  }
  const turn = activeTurns.get(key)!;
  turn.topicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
  hub.broadcast({
    type: "turn.start",
    sessionId,
    turnId,
    topicId: turn.topicId,
    origin,
    text: redactSecrets(text.slice(0, 500)),
    queueRemaining: pendingSends.get(sessionId)?.length ?? 0,
  });
  void runTurn(ctx, hub, approvals, runtime, turnId, text, forceTopic, images, origin);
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
  const images = parseInboundImages(msg.images);
  if (!sessionId || (!text.trim() && images.length === 0)) {
    hub.send(ws, errorEnvelope("sessionId and text (or images) are required", "message.send"));
    return;
  }
  // Image-only sends get a placeholder so the stored/shown message is never
  // an empty string (Anthropic also rejects empty text blocks).
  const effectiveText = text.trim() ? text : `[sent ${images.length} image(s)]`;
  const session = ctx.store.getSession(sessionId);
  if (!session) {
    hub.send(ws, errorEnvelope(`unknown session ${sessionId}`, "message.send", sessionId));
    return;
  }
  const sendTopicId = typeof msg.topicId === "string" && msg.topicId ? msg.topicId : null;
  // Steer: inject into the running turn on this topic at its next step
  // boundary (opencode-style mid-turn input). Falls through to the normal
  // start/queue flow when no turn is active on that exact topic.
  // Image-bearing messages never steer (steer is text-only) — they queue.
  if (msg.mode === "steer" && sendTopicId && images.length === 0) {
    const lock = activeTurns.get(`${sessionId}:${sendTopicId}`);
    const runtime = ctx.runtimes.get(sessionId);
    if (lock && runtime) {
      runtime.queueSteer(sendTopicId, text);
      hub.broadcast({
        type: "turn.steer",
        sessionId,
        topicId: sendTopicId,
        turnId: lock.turnId,
        text: redactSecrets(text),
      });
      return;
    }
  }
  if (!canStartTurn(sessionId, sendTopicId)) {
    // Busy (same topic or an implicit session turn): queue; the queue drains
    // as turns finish. Explicit topics otherwise run in parallel.
    const queue = pendingSends.get(sessionId) ?? [];
    queue.push({ text: effectiveText, topicId: sendTopicId, origin: "user", ...(images.length > 0 ? { images } : {}) });
    pendingSends.set(sessionId, queue);
    hub.send(ws, { type: "turn.queued", sessionId, position: queue.length });
    broadcastQueueState(hub, sessionId);
    return;
  }
  if (typeof msg.topicId === "string" && msg.topicId) {
    const topic = ctx.store.getTopic(msg.topicId);
    if (!topic || topic.session_id !== sessionId) {
      hub.send(ws, errorEnvelope(`unknown topic ${msg.topicId}`, "message.send", msg.topicId));
      return;
    }
  }
  const ok = await startTurn(ctx, hub, approvals, session, effectiveText, typeof msg.topicId === "string" && msg.topicId ? msg.topicId : null, images.length > 0 ? images : undefined, "user");
  if (!ok) {
    hub.send(ws, errorEnvelope("failed to start turn", "message.send", sessionId));
  }
}

async function runTurn(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  runtime: SessionRuntime,
  turnId: string,
  text: string,
  forceTopic: TopicRow | null,
  images?: ImageContent[],
  origin: "user" | "system" = "user",
): Promise<void> {
  const sessionId = runtime.session.id;
  let errorText: string | null = null;
  let statusLine = "";
  let memoryItemCount = 0;
  let conflictCheckCount = 0;
  let turnTiming: TurnTimingSummary | null = null;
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
        startedAt: Date.now(),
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
    onTodosChanged: (topicId) => {
      hub.broadcast({ type: "todos.changed", sessionId, topicId });
    },
    onStatus: (line) => {
      statusLine = line;
    },
    onSteerLeftover: (texts) => {
      // Steer messages that arrived after the loop's last step become normal
      // queued input; the finally-drain below starts them as a fresh turn.
      const topicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      const queue = pendingSends.get(sessionId) ?? [];
      for (const leftover of texts) {
        queue.push({ text: leftover, topicId, origin: "user" });
      }
      pendingSends.set(sessionId, queue);
      broadcastQueueState(hub, sessionId);
    },
    onTiming: (timing) => {
      turnTiming = timing;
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
    await runtime.handleUserMessage(text, events, {
      forceTopic,
      origin,
      ...(images && images.length > 0 ? { images } : {}),
    });
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
  } finally {
    for (const [key, turn] of activeTurns) {
      if (turn.turnId === turnId) {
        activeTurns.delete(key);
        break;
      }
    }
    // Any approval still pending for this turn can no longer be answered.
    approvals.resolveAllForTurn(sessionId, turnId);
    // Drain the queue: start every waiting message whose lock is now free
    // (per-topic order preserved; cross-topic messages may run in parallel).
    const queue = pendingSends.get(sessionId);
    if (queue && queue.length > 0) {
      const remaining: typeof queue = [];
      for (const item of queue) {
        if (canStartTurn(sessionId, item.topicId)) {
          void startTurn(ctx, hub, approvals, runtime.session, item.text, item.topicId, item.images, item.origin);
        } else {
          remaining.push(item);
        }
      }
      if (remaining.length > 0) {
        pendingSends.set(sessionId, remaining);
      } else {
        pendingSends.delete(sessionId);
      }
      broadcastQueueState(hub, sessionId);
    }
  }

  if (errorText) {
    hub.broadcast({ type: "turn.error", sessionId, turnId, error: redactSecrets(errorText) });
  } else {
    const topic = forceTopic ?? runtime.state.currentTopic;
    const lastAssistant = topic ? ctx.store.getLastAssistantMessage(topic.id) : null;
    hub.broadcast({
      type: "turn.end",
      sessionId,
      turnId,
      topicId: topic?.id ?? null,
      messageId: lastAssistant?.id ?? null,
      /* persisted per-turn meta: the live view re-renders its final state from
         this (same source as history) so live and refreshed views never diverge */
      meta: parseMessageMeta(lastAssistant?.meta_json ?? null),
      timing: turnTiming,
      tokenEstimate: lastAssistant?.token_estimate ?? null,
      createdAt: lastAssistant?.created_at ?? null,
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
  // Turn-driven writes (chunks, facts, KB seeding) have landed by now — refresh
  // the memory/KB panels live instead of waiting for the user to click them.
  hub.broadcast({ type: "memory.changed", sessionId });
  hub.broadcast({ type: "kb.changed", sessionId });
}

function handleMessageAbort(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): void {
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const turnId = typeof msg.turnId === "string" ? msg.turnId : "";
  // Aborting also clears the queued messages for this session: stop means stop.
  if (pendingSends.delete(sessionId)) {
    broadcastQueueState(hub, sessionId);
  }
  const lock = [...activeTurns.values()].find(
    (turn) => turn.sessionId === sessionId && turn.turnId === turnId,
  );
  if (!lock) {
    hub.send(
      ws,
      errorEnvelope(`no active turn ${turnId} in session ${sessionId}`, "message.abort", turnId),
    );
    return;
  }
  const runtime = ctx.runtimes.get(sessionId);
  runtime?.abortActiveTurn(lock.topicId ?? undefined);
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
