import type { ServerWebSocket } from "bun";
import type { AppContext } from "../app/context";
import type { SessionRuntime, TurnEvents } from "../app/session";
import type { TopicRow, SessionRow } from "../store/db";
import type { ImageContent } from "../model/port";
import type { TurnTimingSummary } from "../util/turnTiming";
import { redactSecrets, redactUnknown } from "../util/redact";
import { ToolRegistry } from "../tools";
import { parseTopicTodos } from "../topics/topics";
import {
  buildTodoProgressSnapshot,
  type TodoProgressSnapshot,
} from "./autoContinue";
import {
  planSupervisorAction,
  type RunningCallSnapshot,
  type SupervisorHealthOutput,
  type SupervisorPlanConfig,
  type SupervisorSnapshot,
} from "./supervisorPlan";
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
  autoContinue?: {
    before: TodoProgressSnapshot;
  };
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
    case "autocontinue.cancel":
      handleAutoContinueCancel(ctx, hub, ws, msg);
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

interface AutoContinueChainState {
  startedAt: number;
  continuationTurns: number;
  stoppedUntilUser: boolean;
}

interface AutoContinueCountdown {
  timer: ReturnType<typeof setTimeout>;
  sessionId: string;
  topicId: string;
  done: number;
  total: number;
}

const autoContinueChains = new Map<string, AutoContinueChainState>();
const autoContinueCountdowns = new Map<string, AutoContinueCountdown>();
const supervisorChecksRunning = new Set<string>();
const supervisorLastCheckAt = new Map<string, number>();
const supervisorNextCheckAt = new Map<string, number>();
const supervisorLongCalls = new Map<string, Map<string, RunningCallSnapshot>>();

function chainKey(sessionId: string, topicId: string): string {
  return `${sessionId}:${topicId}`;
}

function getOrCreateChain(sessionId: string, topicId: string): AutoContinueChainState {
  const key = chainKey(sessionId, topicId);
  const existing = autoContinueChains.get(key);
  if (existing) {
    return existing;
  }
  const created: AutoContinueChainState = {
    startedAt: Date.now(),
    continuationTurns: 0,
    stoppedUntilUser: false,
  };
  autoContinueChains.set(key, created);
  return created;
}

function resetChainOnUserMessage(sessionId: string, topicId: string): void {
  autoContinueChains.set(chainKey(sessionId, topicId), {
    startedAt: Date.now(),
    continuationTurns: 0,
    stoppedUntilUser: false,
  });
}

function stopChainUntilNextUser(sessionId: string, topicId: string): void {
  const state = getOrCreateChain(sessionId, topicId);
  state.stoppedUntilUser = true;
}

function cancelCountdown(sessionId: string, topicId: string): void {
  const key = chainKey(sessionId, topicId);
  const item = autoContinueCountdowns.get(key);
  if (!item) {
    return;
  }
  clearTimeout(item.timer);
  autoContinueCountdowns.delete(key);
}

function cancelCountdownsForSession(sessionId: string): void {
  for (const [key, item] of autoContinueCountdowns) {
    if (item.sessionId === sessionId) {
      clearTimeout(item.timer);
      autoContinueCountdowns.delete(key);
    }
  }
}

function hasQueuedUserSend(sessionId: string): boolean {
  const queue = pendingSends.get(sessionId) ?? [];
  return queue.some((item) => item.origin === "user");
}

function hasQueuedOrRunningTaskForTopic(ctx: AppContext, sessionId: string, topicId: string): boolean {
  const row = ctx.store.db
    .query(
      "SELECT COUNT(*) as n FROM tasks WHERE session_id = ?1 AND parent_topic_id = ?2 AND status IN ('queued','running')",
    )
    .get(sessionId, topicId) as { n: number | null };
  return (row.n ?? 0) > 0;
}

function hasPendingApprovalForSession(approvals: ApprovalRegistry, sessionId: string): boolean {
  return approvals.list().some((item) => item.sessionId === sessionId);
}

function broadcastQueueState(hub: Hub, sessionId: string): void {
  hub.broadcast({ type: "turn.queue", sessionId, count: pendingSends.get(sessionId)?.length ?? 0 });
}

function openTodos(topic: TopicRow): Array<{ content: string; status: string }> {
  return parseTopicTodos(topic).filter((todo) => todo.status === "pending" || todo.status === "in_progress");
}

function autoContinueStopNotice(hub: Hub, textZh: string, textEn: string): void {
  hub.broadcast({ type: "toast", level: "warn", text: `${textZh} / ${textEn}` });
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
  autoContinueMeta?: { before: TodoProgressSnapshot },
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
  activeTurns.set(key, {
    turnId,
    sessionId,
    topicId: forceTopic?.id ?? null,
    origin,
    ...(autoContinueMeta ? { autoContinue: autoContinueMeta } : {}),
  });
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

function shouldAutoContinueNow(input: {
  ctx: AppContext;
  approvals: ApprovalRegistry;
  sessionId: string;
  topic: TopicRow;
  chain: AutoContinueChainState;
}): { ok: true; open: Array<{ content: string; status: string }>; progress: TodoProgressSnapshot } | { ok: false; reason: string } {
  const { ctx, approvals, sessionId, topic, chain } = input;
  if (!ctx.config.agent.autoContinue) {
    return { ok: false, reason: "disabled" };
  }
  if (chain.stoppedUntilUser) {
    return { ok: false, reason: "stopped_until_user" };
  }
  const open = openTodos(topic);
  const progress = buildTodoProgressSnapshot(parseTopicTodos(topic));
  if (open.length === 0) {
    return { ok: false, reason: "no_open_todos" };
  }
  if (hasPendingApprovalForSession(approvals, sessionId)) {
    return { ok: false, reason: "pending_approval" };
  }
  if (hasQueuedUserSend(sessionId)) {
    return { ok: false, reason: "queued_user_input" };
  }
  if (hasQueuedOrRunningTaskForTopic(ctx, sessionId, topic.id)) {
    return { ok: false, reason: "task_inflight" };
  }
  const maxStalled = Math.max(1, ctx.config.agent.autoContinueHardMaxTurns);
  const maxMinutes = ctx.config.agent.autoContinueMaxMinutes;
  const elapsedMinutes = (Date.now() - chain.startedAt) / 60000;
  if (chain.continuationTurns >= maxStalled) {
    return { ok: false, reason: "budget_stalled" };
  }
  if (maxMinutes > 0 && elapsedMinutes >= maxMinutes) {
    return { ok: false, reason: "budget_minutes" };
  }
  if (!canStartTurn(sessionId, topic.id)) {
    return { ok: false, reason: "turn_busy" };
  }
  return { ok: true, open, progress };
}

function buildAutoContinuePrompt(progress: TodoProgressSnapshot, open: Array<{ content: string; status: string }>): string {
  const short = open.slice(0, 6).map((todo, idx) => `${idx + 1}. [${todo.status}] ${todo.content}`).join(" | ");
  return `[System] Auto-continue (${progress.completed}/${progress.total} done): the goal is not finished — ${open.length} todo items are still open: ${short}. Continue working autonomously. Record non-blocking questions or assumptions with log_for_user instead of stopping. If an item is genuinely blocked (missing credentials, broken environment, an irreversible/high-cost action that needs approval), mark it blocked with a reason via todo_write. When every item is done or blocked, give the final report including the open log_for_user items.`;
}

function scheduleAutoContinue(input: {
  ctx: AppContext;
  hub: Hub;
  approvals: ApprovalRegistry;
  session: SessionRow;
  topic: TopicRow;
  chain: AutoContinueChainState;
  open: Array<{ content: string; status: string }>;
  progress: TodoProgressSnapshot;
  text?: string;
}): void {
  const { ctx, hub, approvals, session, topic, chain, open, progress } = input;
  cancelCountdown(session.id, topic.id);
  hub.broadcast({
    type: "autocontinue.pending",
    sessionId: session.id,
    topicId: topic.id,
    done: progress.completed,
    total: progress.total,
    delayMs: 2000,
  });
  const timer = setTimeout(async () => {
    autoContinueCountdowns.delete(chainKey(session.id, topic.id));
    const refreshedTopic = ctx.store.getTopic(topic.id);
    if (!refreshedTopic) {
      return;
    }
    const check = shouldAutoContinueNow({
      ctx,
      approvals,
      sessionId: session.id,
      topic: refreshedTopic,
      chain,
    });
    if (!check.ok) {
      return;
    }
    const text = input.text ?? buildAutoContinuePrompt(check.progress, check.open);
    const started = await startTurn(
      ctx,
      hub,
      approvals,
      session,
      text,
      refreshedTopic.id,
      undefined,
      "system",
      { before: check.progress },
    );
    if (started) {
      chain.continuationTurns += 1;
      void ctx.logger.log("auto_continue", {
        session_id: session.id,
        topic_id: refreshedTopic.id,
        action: "started",
        done: check.progress.completed,
        total: check.progress.total,
      });
    }

    function parseSupervisorHealthOutput(text: string): SupervisorHealthOutput | null {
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
      if (!Array.isArray(record.observations_for_main) || !Array.isArray(record.calls)) {
        return null;
      }
      const calls = (record.calls as unknown[])
        .filter((entry): entry is { id: string; decision: "wait" | "terminate"; reason: string } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { id?: unknown }).id === "string" &&
          ((entry as { decision?: unknown }).decision === "wait" || (entry as { decision?: unknown }).decision === "terminate") &&
          typeof (entry as { reason?: unknown }).reason === "string",
        )
        .map((entry) => ({
          id: entry.id,
          decision: entry.decision,
          reason: entry.reason.trim() || "supervisor decision",
        }));
      return {
        observations_for_main: (record.observations_for_main as unknown[])
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter((v) => v.length > 0),
        calls,
        next_check_seconds:
          typeof record.next_check_seconds === "number" && Number.isFinite(record.next_check_seconds)
            ? record.next_check_seconds
            : null,
      };
    }

    function currentOpenTodos(topic: TopicRow): Array<{ content: string; status: string }> {
      return openTodos(topic);
    }
  }, 2000);
  autoContinueCountdowns.set(chainKey(session.id, topic.id), {
    timer,
    sessionId: session.id,
    topicId: topic.id,
    done: progress.completed,
    total: progress.total,
  });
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
  // User input always wins: cancel any pending auto-continue countdowns in this session.
  cancelCountdownsForSession(sessionId);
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

async function runSupervisorHealthCheck(input: {
  ctx: AppContext;
  hub: Hub;
  approvals: ApprovalRegistry;
  session: SessionRow;
  topic: TopicRow;
  runtime?: SessionRuntime | null;
  chain: AutoContinueChainState;
  trigger: "turn_end" | "watchdog_idle" | "patrol";
  turnJustEnded: boolean;
  repeatedFailureSignals: string[];
  taskAnomalySignals: string[];
}): Promise<void> {
  const { ctx, hub, approvals, session, topic, chain, trigger } = input;
  const key = chainKey(session.id, topic.id);
  const nowMs = Date.now();
  const runningCalls = [...(supervisorLongCalls.get(key)?.values() ?? [])].map((call) => {
    const elapsedSeconds =
      typeof call.startedAtMs === "number"
        ? Math.max(0, Math.floor((nowMs - call.startedAtMs) / 1000))
        : call.elapsedSeconds;
    const secondsSinceOutput =
      typeof call.lastOutputAtMs === "number"
        ? Math.max(0, Math.floor((nowMs - call.lastOutputAtMs) / 1000))
        : call.secondsSinceOutput;
    return {
      ...call,
      elapsedSeconds,
      secondsSinceOutput,
    };
  });
  const progress = buildTodoProgressSnapshot(parseTopicTodos(topic));
  const snapshot: SupervisorSnapshot = {
    sessionId: session.id,
    topicId: topic.id,
    nowMs,
    chainActive: true,
    chainStartedAtMs: chain.startedAt,
    continuationTurns: chain.continuationTurns,
    openTodoCount: currentOpenTodos(topic).length,
    doneTodoCount: progress.completed,
    totalTodoCount: progress.total,
    hasOpenNonBlockedTodos: currentOpenTodos(topic).length > 0,
    turnJustEnded: input.turnJustEnded,
    lastCheckAtMs: supervisorLastCheckAt.get(key) ?? null,
    checkRunning: supervisorChecksRunning.has(key),
    hasPendingApproval: hasPendingApprovalForSession(approvals, session.id),
    hasQueuedUserMessage: hasQueuedUserSend(session.id),
    hasRunningOrQueuedTask: hasQueuedOrRunningTaskForTopic(ctx, session.id, topic.id),
    chainStoppedUntilUser: chain.stoppedUntilUser,
    hardStopRequested: false,
    queuedCancelRequested: false,
    userOriginMessageArrived: false,
    chainIdleSeconds: Math.floor((nowMs - Math.max(chain.startedAt, supervisorLastCheckAt.get(key) ?? chain.startedAt)) / 1000),
    repeatedFailureSignals: input.repeatedFailureSignals,
    taskAnomalySignals: input.taskAnomalySignals,
    runningCalls,
  };
  const cfg: SupervisorPlanConfig = {
    debounceSeconds: 30,
    patrolStartSeconds: ctx.config.watchdog.patrolStartSeconds,
    chainIdleSeconds: ctx.config.watchdog.chainIdleSeconds,
    autoContinueMaxMinutes: ctx.config.agent.autoContinueMaxMinutes,
    autoContinueHardMaxTurns: ctx.config.agent.autoContinueHardMaxTurns,
    modelHardMaxMinutes: ctx.config.watchdog.modelHardMaxMinutes,
  };

  const prePlan = planSupervisorAction(snapshot, cfg, null);
  if (!prePlan.shouldRunCheck) {
    return;
  }
  supervisorChecksRunning.add(key);
  supervisorLastCheckAt.set(key, nowMs);
  let modelResult: SupervisorHealthOutput | null = null;
  let fallback = false;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let modelInfo: { model: ReturnType<AppContext["getModel"]>; name: string };
  try {
    modelInfo = ctx.getSupervisorModel();
  } catch (error) {
    fallback = true;
    await ctx.logger.log("supervisor_error", {
      session_id: session.id,
      topic_id: topic.id,
      message: error instanceof Error ? error.message : String(error),
    });
    modelInfo = { model: ctx.getModel(), name: ctx.currentMainModel };
  }
  const open = currentOpenTodos(topic);
  const callsSummary = runningCalls
    .map((call) => `${call.id}:${call.kind}:elapsed=${call.elapsedSeconds}s:cpu=${call.cpuBusy === null ? "unknown" : call.cpuBusy ? "busy" : "idle"}`)
    .join("\n");
  const prompt = [
    "You are a health supervisor. Output JSON only:",
    '{"observations_for_main":["..."],"calls":[{"id":"...","decision":"wait|terminate","reason":"..."}],"next_check_seconds":null|N}',
    "Focus only on health signals and stuck risk. Do not review quality/design.",
    `Trigger=${trigger}`,
    `OpenTodos=${open.length}`,
    `Goal=${ctx.store.getSupervisorChain(topic.id)?.goal_text ?? ""}`,
    `RunningCalls:\n${callsSummary || "(none)"}`,
    `TaskSignals:\n${input.taskAnomalySignals.join("\n") || "(none)"}`,
    `FailureSignals:\n${input.repeatedFailureSignals.join("\n") || "(none)"}`,
  ].join("\n\n");
  try {
    if (!fallback) {
      const result = await modelInfo.model.complete([{ role: "user", content: prompt }], {
        maxTokens: 400,
      });
      inputTokens = result.usage?.inputTokens ?? null;
      outputTokens = result.usage?.outputTokens ?? null;
      modelResult = parseSupervisorHealthOutput(result.text);
      if (!modelResult) {
        fallback = true;
      }
    }
  } catch (error) {
    fallback = true;
    await ctx.logger.log("supervisor_error", {
      session_id: session.id,
      topic_id: topic.id,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    supervisorChecksRunning.delete(key);
  }
  const plan = planSupervisorAction(snapshot, cfg, fallback ? null : modelResult);
  const chainRow = ctx.store.getSupervisorChain(topic.id);
  if (chainRow) {
    ctx.store.patchSupervisorChain(topic.id, {
      supervisorState: fallback ? "error" : plan.observationsForMain.length > 0 ? "attention" : "ok",
      supervisorError: fallback ? "fallback in use" : null,
    });
  }
  ctx.store.addSupervisorDecision({
    sessionId: session.id,
    topicId: topic.id,
    chainId: chainRow?.chain_id ?? `c_${topic.id}`,
    mode: trigger === "turn_end" ? "between_turns" : "fallback",
    status: plan.observationsForMain.length > 0 ? "attention" : "normal",
    observations: plan.observationsForMain,
    signals: [...input.repeatedFailureSignals, ...input.taskAnomalySignals],
    model: modelInfo.name,
    latencyMs: null,
    inputTokens,
    outputTokens,
  });
  hub.broadcast({ type: "supervisor.changed", sessionId: session.id, topicId: topic.id });

  for (const action of plan.callActions) {
    if (action.action !== "terminate") {
      continue;
    }
    if (action.id.startsWith("tool:")) {
      ToolRegistry.killLiveShellByCallId(action.id.slice("tool:".length));
      hub.broadcast({
        type: "toast",
        level: "warn",
        text: `[监工] 已终止 ${action.id}: ${action.reason}`,
      });
    } else if (action.id.startsWith("model:")) {
      const runtime = ctx.runtimes.get(session.id);
      runtime?.abortModelRequest(topic.id);
      hub.broadcast({
        type: "toast",
        level: "warn",
        text: `[监工] 已终止 ${action.id}: ${action.reason}`,
      });
    }
  }
  if (plan.nextCheckSeconds) {
    supervisorNextCheckAt.set(key, Math.floor(Date.now() / 1000) + plan.nextCheckSeconds);
  } else {
    supervisorNextCheckAt.delete(key);
  }
  if (plan.continuationMessage) {
    if (canStartTurn(session.id, topic.id)) {
      const ok = await startTurn(
        ctx,
        hub,
        approvals,
        session,
        `${plan.continuationMessage}\n\nPinned goal: ${chainRow?.goal_text ?? "(none)"}\nOpen todos: ${open.map((todo, idx) => `${idx + 1}. [${todo.status}] ${todo.content}`).join(" | ")}`,
        topic.id,
        undefined,
        "system",
      );
      if (ok) {
        chain.continuationTurns += 1;
      }
    } else {
      const runtime = ctx.runtimes.get(session.id);
      runtime?.queueSteer(topic.id, plan.continuationMessage, "system");
    }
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
  const active = [...activeTurns.values()].find((turn) => turn.turnId === turnId);
  const autoContinueMeta = active?.autoContinue ?? null;
  let errorText: string | null = null;
  let statusLine = "";
  let memoryItemCount = 0;
  let conflictCheckCount = 0;
  let turnTiming: TurnTimingSummary | null = null;
  let successfulToolCalls = 0;
  const startedToolCalls: Array<{ callId: string; name: string }> = [];
  const failureCounter = new Map<string, number>();
  const repeatedFailureSignals: string[] = [];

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
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (currentTopicId) {
        const key = chainKey(sessionId, currentTopicId);
        const calls = supervisorLongCalls.get(key) ?? new Map<string, RunningCallSnapshot>();
        let ownTimeoutSeconds: number | null = null;
        if (info.name === "shell") {
          try {
            const parsed = JSON.parse(info.argumentsText || "{}") as { timeoutSec?: number };
            if (typeof parsed.timeoutSec === "number" && Number.isFinite(parsed.timeoutSec)) {
              ownTimeoutSeconds = Math.max(1, Math.floor(parsed.timeoutSec));
            }
          } catch {
            ownTimeoutSeconds = null;
          }
        }
        calls.set(`tool:${info.callId}`, {
          id: `tool:${info.callId}`,
          kind: "tool",
          elapsedSeconds: 0,
          startedAtMs: Date.now(),
          secondsSinceOutput: 0,
          lastOutputAtMs: Date.now(),
          cpuBusy: null,
          ownTimeoutSeconds,
          nextPatrolAt: supervisorNextCheckAt.get(key) ?? null,
        });
        supervisorLongCalls.set(key, calls);
      }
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
      if (!event.isError) {
        successfulToolCalls += 1;
      }
      const idx = startedToolCalls.findIndex((call) => call.name === event.name);
      const callId =
        idx >= 0 ? startedToolCalls.splice(idx, 1)[0].callId : `step_${event.step}`;
      const failKey = `${event.name}::${event.argumentsText.slice(0, 400)}`;
      if (event.isError) {
        const next = (failureCounter.get(failKey) ?? 0) + 1;
        failureCounter.set(failKey, next);
        if (next >= 3) {
          repeatedFailureSignals.push(`tool ${event.name} repeated failure on same arguments (${next}x)`);
        }
      } else {
        failureCounter.delete(failKey);
      }
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (currentTopicId) {
        const calls = supervisorLongCalls.get(chainKey(sessionId, currentTopicId));
        calls?.delete(`tool:${callId}`);
      }
      const preview = redactSecrets(event.result.slice(0, 2000));
      hub.broadcast({
        type: "tool.end",
        sessionId,
        turnId,
        callId,
        tool: event.name,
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
    onPendingItemsChanged: (topicId, openCount) => {
      hub.broadcast({ type: "pending.changed", sessionId, topicId, openCount });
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
        queue.push({ text: leftover.text, topicId, origin: leftover.origin });
      }
      pendingSends.set(sessionId, queue);
      broadcastQueueState(hub, sessionId);
    },
    onTiming: (timing) => {
      turnTiming = timing;
    },
    onModelRequestStart: ({ step }) => {
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (!currentTopicId) {
        return;
      }
      const key = chainKey(sessionId, currentTopicId);
      const calls = supervisorLongCalls.get(key) ?? new Map<string, RunningCallSnapshot>();
      const id = `model:${turnId}:${step}`;
      calls.set(id, {
        id,
        kind: "model",
        elapsedSeconds: 0,
        startedAtMs: Date.now(),
        secondsSinceOutput: 0,
        lastOutputAtMs: Date.now(),
        cpuBusy: null,
        ownTimeoutSeconds: null,
        nextPatrolAt: supervisorNextCheckAt.get(key) ?? null,
      });
      supervisorLongCalls.set(key, calls);
    },
    onModelFirstDelta: ({ step }) => {
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (!currentTopicId) {
        return;
      }
      const key = chainKey(sessionId, currentTopicId);
      const calls = supervisorLongCalls.get(key);
      const id = `model:${turnId}:${step}`;
      const current = calls?.get(id);
      if (current) {
        current.secondsSinceOutput = 0;
        current.lastOutputAtMs = Date.now();
        calls?.set(id, current);
      }
    },
    onModelRequestEnd: ({ step }) => {
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (!currentTopicId) {
        return;
      }
      const calls = supervisorLongCalls.get(chainKey(sessionId, currentTopicId));
      calls?.delete(`model:${turnId}:${step}`);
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
      const currentTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
      if (currentTopicId) {
        const key = chainKey(sessionId, currentTopicId);
        const calls = supervisorLongCalls.get(key) ?? new Map<string, RunningCallSnapshot>();
        const id = `approval:${turnId}:${tool}`;
        calls.set(id, {
          id,
          kind: "tool",
          elapsedSeconds: 0,
          startedAtMs: Date.now(),
          secondsSinceOutput: 0,
          lastOutputAtMs: Date.now(),
          cpuBusy: null,
          ownTimeoutSeconds: null,
          nextPatrolAt: null,
        });
        supervisorLongCalls.set(key, calls);
      }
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

  const topic = forceTopic ?? runtime.state.currentTopic;
  if (!topic) {
    return;
  }
  if (origin === "user") {
    resetChainOnUserMessage(sessionId, topic.id);
    ctx.store.upsertSupervisorChain({
      topicId: topic.id,
      sessionId,
      chainId: `c_${topic.id}_${Date.now()}`,
      goalText: text,
      amendments: [],
      startedAt: new Date().toISOString(),
      stoppedUntilUser: false,
      continuationTurns: 0,
      supervisorState: "ok",
      supervisorError: null,
    });
  }

  const chain = getOrCreateChain(sessionId, topic.id);
  const progress = buildTodoProgressSnapshot(parseTopicTodos(topic));
  if (!ctx.config.agent.autoContinue) {
    return;
  }
  if (progress.total === 0) {
    return;
  }
  const elapsedMinutes = (Date.now() - chain.startedAt) / 60000;
  if (
    (ctx.config.agent.autoContinueMaxMinutes > 0 && elapsedMinutes >= ctx.config.agent.autoContinueMaxMinutes) ||
    chain.continuationTurns >= ctx.config.agent.autoContinueHardMaxTurns
  ) {
    chain.stoppedUntilUser = true;
    autoContinueStopNotice(hub, "自动续跑已停止：达到安全上限", "Auto-continue stopped: safety limit reached");
    return;
  }
  if (errorText) {
    return;
  }
  const taskSignals: string[] = [];
  const taskRows = ctx.taskService.listTasks(sessionId).filter((task) => task.parent_topic_id === topic.id);
  for (const task of taskRows) {
    if (task.status === "failed" || task.status === "interrupted" || task.status === "cancelled") {
      taskSignals.push(`task #${task.id} is ${task.status} and needs handling`);
    } else if (task.status === "pending_review") {
      taskSignals.push(`task #${task.id} is pending_review and awaits verification`);
    }
  }
  await runSupervisorHealthCheck({
    ctx,
    hub,
    approvals,
    session: runtime.session,
    topic,
    chain,
    trigger: "turn_end",
    turnJustEnded: origin === "user" || origin === "system",
    repeatedFailureSignals,
    taskAnomalySignals: taskSignals,
  });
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
  if (lock.topicId) {
    stopChainUntilNextUser(sessionId, lock.topicId);
    cancelCountdown(sessionId, lock.topicId);
    ctx.store.patchSupervisorChain(lock.topicId, { stoppedUntilUser: true });
    hub.broadcast({ type: "supervisor.changed", sessionId, topicId: lock.topicId });
  }
  // Pending approvals of the aborted turn resolve "no" (PROTOCOL §3).
  // Approvals are keyed per turn; the registry resolves via the run's finally,
  // but abort should release them immediately:
  const approvalsRef = approvalsHolder;
  approvalsRef?.resolveAllForTurn(sessionId, turnId);
}

function handleAutoContinueCancel(
  ctx: AppContext,
  hub: Hub,
  ws: Socket,
  msg: WsMessage,
): void {
  const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const topicId = typeof msg.topicId === "string" ? msg.topicId : "";
  if (!sessionId || !topicId) {
    hub.send(ws, errorEnvelope("sessionId and topicId are required", "autocontinue.cancel"));
    return;
  }
  const topic = ctx.store.getTopic(topicId);
  if (!topic || topic.session_id !== sessionId) {
    hub.send(ws, errorEnvelope("unknown topic", "autocontinue.cancel"));
    return;
  }
  stopChainUntilNextUser(sessionId, topicId);
  cancelCountdown(sessionId, topicId);
  ctx.store.patchSupervisorChain(topicId, { stoppedUntilUser: true });
  void ctx.logger.log("auto_continue", {
    session_id: sessionId,
    topic_id: topicId,
    action: "stopped",
    reason: "user_cancel",
  });
  hub.broadcast({ type: "autocontinue.cancelled", sessionId, topicId });
  hub.broadcast({ type: "supervisor.changed", sessionId, topicId });
}

// handleMessageAbort needs the registry; wired once at server startup.
let approvalsHolder: ApprovalRegistry | null = null;
export function bindApprovals(approvals: ApprovalRegistry): void {
  approvalsHolder = approvals;
}

let supervisorWatchdogTimer: ReturnType<typeof setInterval> | null = null;
export function startSupervisorWatchdog(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
): void {
  if (supervisorWatchdogTimer) {
    return;
  }
  supervisorWatchdogTimer = setInterval(() => {
    void (async () => {
      for (const [key, chain] of autoContinueChains.entries()) {
        const [sessionId, topicId] = key.split(":");
        if (!sessionId || !topicId || chain.stoppedUntilUser) {
          continue;
        }
        const session = ctx.store.getSession(sessionId);
        const topic = ctx.store.getTopic(topicId);
        if (!session || !topic) {
          continue;
        }
        const hasActiveTurn = activeTurnSnapshot().some(
          (turn) => turn.sessionId === sessionId && turn.topicId === topicId,
        );
        const idleCandidate =
          !hasActiveTurn &&
          !hasQueuedUserSend(sessionId) &&
          !hasPendingApprovalForSession(approvals, sessionId) &&
          !hasQueuedOrRunningTaskForTopic(ctx, sessionId, topicId) &&
          currentOpenTodos(topic).length > 0 &&
          (Date.now() - chain.startedAt) / 1000 >= ctx.config.watchdog.chainIdleSeconds;
        const calls = supervisorLongCalls.get(key);
        const hasPatrolCandidate = [...(calls?.values() ?? [])].some((call) => {
          const elapsedSeconds =
            typeof call.startedAtMs === "number"
              ? Math.max(0, Math.floor((Date.now() - call.startedAtMs) / 1000))
              : call.elapsedSeconds;
          if (elapsedSeconds < ctx.config.watchdog.patrolStartSeconds) {
            return false;
          }
          const nextAt = call.nextPatrolAt ?? supervisorNextCheckAt.get(key) ?? null;
          return nextAt === null || Math.floor(Date.now() / 1000) >= nextAt;
        });
        if (!idleCandidate && !hasPatrolCandidate) {
          continue;
        }
        await runSupervisorHealthCheck({
          ctx,
          hub,
          approvals,
          session,
          topic,
          chain,
          trigger: idleCandidate ? "watchdog_idle" : "patrol",
          turnJustEnded: false,
          repeatedFailureSignals: [],
          taskAnomalySignals: [],
        });
      }
    })();
  }, 60_000);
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
