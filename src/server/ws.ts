import type { ServerWebSocket } from "bun";
import type { AppContext } from "../app/context";
import type { SessionRuntime, TurnEvents } from "../app/session";
import type { TopicRow, SessionRow } from "../store/db";
import type { ImageContent } from "../model/port";
import type { TurnTimingSummary } from "../util/turnTiming";
import { redactSecrets, redactUnknown } from "../util/redact";
import { extractFirstJsonObject } from "../util/text";
import { ToolRegistry } from "../tools";
import { isOpenTodoStatus, parseTopicTodos } from "../topics/topics";
import {
  buildTodoProgressSnapshot,
  type TodoProgressSnapshot,
} from "./autoContinue";
import {
  collectChainTaskSignals,
  collectUnsteeredFailureSignals,
  planSupervisorAction,
  shouldParkChain,
  type RunningCallSnapshot,
  type SupervisorHealthOutput,
  type SupervisorPlanConfig,
  type SupervisorPlanResult,
  type SupervisorSnapshot,
} from "./supervisorPlan";
import {
  computeChainUiStatus,
  latestSupervisorDecisionObservation,
  parseMessageMeta,
  sessionSummaries,
} from "./sessionSummaries";
import type { Hub, WsData } from "./hub";
import type { ApprovalRegistry } from "./approvals";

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
  /** Set by handleMessageAbort: the user pressed Stop on this turn. */
  userStopped?: boolean;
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

/** Turn-end auto-verify fallbacks fired per task attempt. Plain verification
    gets one; an unreviewed error report is mandatory and gets more, still
    bounded so a model that ignores it cannot loop forever. */
const autoVerifyFallbackFired = new Map<string, number>();
const MAX_ERROR_REVIEW_FALLBACKS = 3;

function scheduleAutoVerifyFallback(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  sessionId: string,
  topicId: string,
): void {
  const fallbackKey = (task: { id: number; attempt_id: number }) => `${task.id}:${task.attempt_id}`;
  const reviewIds = new Set(ctx.taskService.listPendingErrorReviews(sessionId, topicId).map((task) => task.id));
  const pending = ctx.taskService
    .listTasks(sessionId)
    .filter(
      (task) =>
        task.parent_topic_id === topicId &&
        (task.status === "pending_review" || reviewIds.has(task.id)) &&
        (autoVerifyFallbackFired.get(fallbackKey(task)) ?? 0) <
          (reviewIds.has(task.id) ? MAX_ERROR_REVIEW_FALLBACKS : 1),
    );
  for (const task of pending) {
    const verifyText = ctx.taskService.batchVerificationText({ taskId: task.id, sessionId });
    if (!verifyText) {
      // batchmates still running — the batch's own completion event verifies it.
      continue;
    }
    const key = fallbackKey(task);
    const firedBefore = autoVerifyFallbackFired.get(key) ?? 0;
    autoVerifyFallbackFired.set(key, firedBefore + 1);
    // Defer one tick so this turn's lock/queue drain fully settles first.
    setTimeout(() => {
      const fresh = ctx.taskService.getTask(task.id, sessionId);
      const reviewPending = ctx.taskService
        .listPendingErrorReviews(sessionId, topicId)
        .some((entry) => entry.id === task.id);
      if (fresh?.status !== "pending_review" && !reviewPending) {
        return;
      }
      void tryAutoTaskVerifyTurn(ctx, hub, approvals, sessionId, topicId, verifyText).then((started) => {
        if (!started) {
          // Still busy (e.g. a queued message started) — allow a later turn end to retry.
          autoVerifyFallbackFired.set(key, firedBefore);
        }
      });
    }, 0);
    // One verification turn covers the whole batch text; stop after the first.
    return;
  }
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
  cancelled: boolean;
  phase?: "working_state";
}

interface SupervisorCheckIdentity {
  sessionId: string;
  topicId: string;
  key: string;
  generation: number;
  chainId: string | null;
  checkId: string;
}

const autoContinueChains = new Map<string, AutoContinueChainState>();
const autoContinueCountdowns = new Map<string, AutoContinueCountdown>();
const supervisorChecksRunning = new Map<string, string>();
const supervisorCheckIdentityByKey = new Map<string, SupervisorCheckIdentity>();
const supervisorCheckIdentityById = new Map<string, SupervisorCheckIdentity>();
const supervisorGeneration = new Map<string, number>();
const supervisorLastCheckAt = new Map<string, number>();
const supervisorNextCheckAt = new Map<string, number>();
const supervisorLongCalls = new Map<string, Map<string, RunningCallSnapshot>>();

export function setSupervisorLongCallsForTest(
  key: string,
  calls: RunningCallSnapshot[],
): void {
  if (calls.length === 0) {
    supervisorLongCalls.delete(key);
    return;
  }
  const rows = new Map<string, RunningCallSnapshot>();
  for (const call of calls) {
    rows.set(call.id, { ...call });
  }
  supervisorLongCalls.set(key, rows);
}

export function shouldPreserveParkedChainForAutoRoute(input: {
  explicitTopic: boolean;
  routerMode: "off" | "auto";
  routeAction: "stay" | "create" | "switch";
  stoppedUntilUser: boolean;
}): boolean {
  return (
    !input.explicitTopic &&
    input.routerMode === "auto" &&
    input.routeAction !== "create" &&
    input.stoppedUntilUser
  );
}

export function setSupervisorQueuedUserMessageForTest(sessionId: string, queued: boolean): void {
  if (queued) {
    pendingSends.set(sessionId, [
      { text: "test queued user input", topicId: null, origin: "user" },
    ]);
  } else {
    pendingSends.delete(sessionId);
  }
}
const chainLastActivityAt = new Map<string, number>();
const supervisorCpuSamples = new Map<string, { sampledAtMs: number; totalCpuMs: number }>();
const pendingProgressSummaries = new Map<string, string>();
const steeredFailureSignalsByTurn = new Map<string, Set<string>>();
let supervisorCheckTokenCounter = 0;
let supervisorGenerationCounter = 0;
const SUPERVISOR_MODEL_CONCURRENCY = 3;

export function createSupervisorSemaphore(limit: number): {
  run<T>(task: () => Promise<T>): Promise<T>;
} {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<() => void> = [];
  const release = (): void => {
    active = Math.max(0, active - 1);
    const wake = waiters.shift();
    if (wake) {
      wake();
    }
  };
  const acquire = async (): Promise<void> => {
    if (active < max) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
const supervisorModelSemaphore = createSupervisorSemaphore(SUPERVISOR_MODEL_CONCURRENCY);

function chainKey(sessionId: string, topicId: string): string {
  return `${sessionId}:${topicId}`;
}

function nextSupervisorCheckToken(key: string): string {
  supervisorCheckTokenCounter += 1;
  return `${key}:${supervisorCheckTokenCounter}`;
}

function bumpSupervisorGeneration(key: string): number {
  supervisorGenerationCounter += 1;
  const next = supervisorGenerationCounter;
  supervisorGeneration.set(key, next);
  return next;
}

function getSupervisorGeneration(key: string): number {
  return supervisorGeneration.get(key) ?? 0;
}

export function shouldStartSupervisorCheck(input: {
  runningCheckId: string | null;
  runningGeneration: number | null;
  currentGeneration: number;
}): boolean {
  if (!input.runningCheckId) {
    return true;
  }
  if (input.runningGeneration === null) {
    return false;
  }
  return input.runningGeneration !== input.currentGeneration;
}

export function isSupervisorResultCurrent(input: {
  capturedGeneration: number;
  currentGeneration: number;
  capturedChainId: string | null;
  currentChainId: string | null;
  topicExists: boolean;
}): boolean {
  return (
    input.topicExists &&
    input.capturedGeneration === input.currentGeneration &&
    input.capturedChainId === input.currentChainId
  );
}

export function supervisorStaleReason(input: {
  capturedGeneration: number;
  currentGeneration: number;
  capturedChainId: string | null;
  currentChainId: string | null;
  topicExists: boolean;
}): "topic_missing" | "generation_changed" | "chain_changed" | "stale" | null {
  const current = isSupervisorResultCurrent(input);
  if (current) {
    return null;
  }
  if (!input.topicExists) {
    return "topic_missing";
  }
  if (input.currentGeneration !== input.capturedGeneration) {
    return "generation_changed";
  }
  if (input.currentChainId !== input.capturedChainId) {
    return "chain_changed";
  }
  return "stale";
}

function getCurrentSupervisorIdentity(
  ctx: AppContext,
  sessionId: string,
  topicId: string,
  key: string,
): {
  topicExists: boolean;
  generation: number;
  chainId: string | null;
} {
  const topicNow = ctx.store.getTopic(topicId);
  const topicExists = !!topicNow && topicNow.session_id === sessionId;
  const chainNow = topicExists ? ctx.store.getSupervisorChain(topicId) : null;
  return {
    topicExists,
    generation: getSupervisorGeneration(key),
    chainId: chainNow?.chain_id ?? null,
  };
}

function checkSupervisorIdentityCurrent(
  ctx: AppContext,
  identity: SupervisorCheckIdentity,
): { staleReason: ReturnType<typeof supervisorStaleReason>; currentChainId: string | null } {
  const current = getCurrentSupervisorIdentity(ctx, identity.sessionId, identity.topicId, identity.key);
  return {
    staleReason: supervisorStaleReason({
      capturedGeneration: identity.generation,
      currentGeneration: current.generation,
      capturedChainId: identity.chainId,
      currentChainId: current.chainId,
      topicExists: current.topicExists,
    }),
    currentChainId: current.chainId,
  };
}

export function isParkSupervisorChainNoop(input: {
  inMemoryStopped: boolean;
  persistedStopped: boolean;
  persistedSupervisorState?: string | null;
  persistedSupervisorError?: string | null;
}): boolean {
  return (
    input.inMemoryStopped &&
    input.persistedStopped &&
    (input.persistedSupervisorState ?? "ok") === "ok" &&
    (input.persistedSupervisorError ?? null) === null
  );
}

function markChainActivity(sessionId: string, topicId: string, atMs = Date.now()): void {
  chainLastActivityAt.set(chainKey(sessionId, topicId), atMs);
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
  const key = chainKey(sessionId, topicId);
  bumpSupervisorGeneration(key);
  supervisorLastCheckAt.delete(key);
  supervisorNextCheckAt.delete(key);
  autoContinueChains.set(key, {
    startedAt: Date.now(),
    continuationTurns: 0,
    stoppedUntilUser: false,
  });
  pendingProgressSummaries.delete(key);
  markChainActivity(sessionId, topicId);
}

function stopChainUntilNextUser(sessionId: string, topicId: string): void {
  const state = getOrCreateChain(sessionId, topicId);
  state.stoppedUntilUser = true;
}

function stopSupervisorChainState(input: {
  ctx: AppContext;
  sessionId: string;
  topicId: string;
}): { changed: boolean; chainId: string | null } {
  const { ctx, sessionId, topicId } = input;
  const key = chainKey(sessionId, topicId);
  const chain = getOrCreateChain(sessionId, topicId);
  const row = ctx.store.getSupervisorChain(topicId);
  if (
    isParkSupervisorChainNoop({
      inMemoryStopped: chain.stoppedUntilUser,
      persistedStopped: row?.stopped_until_user === 1,
      persistedSupervisorState: row?.supervisor_state ?? null,
      persistedSupervisorError: row?.supervisor_error ?? null,
    })
  ) {
    cancelCountdown(sessionId, topicId);
    return { changed: false, chainId: row?.chain_id ?? null };
  }
  bumpSupervisorGeneration(key);
  stopChainUntilNextUser(sessionId, topicId);
  cancelCountdown(sessionId, topicId);
  if (row) {
    ctx.store.patchSupervisorChain(topicId, {
      stoppedUntilUser: true,
      supervisorState: "ok",
      supervisorError: null,
    });
  }
  return { changed: true, chainId: row?.chain_id ?? null };
}

function addStoppedByUserDecision(input: {
  ctx: AppContext;
  sessionId: string;
  topicId: string;
  chainId: string | null;
}): void {
  const { ctx, sessionId, topicId, chainId } = input;
  if (!chainId) {
    return;
  }
  ctx.store.addSupervisorDecision({
    sessionId,
    topicId,
    chainId,
    mode: "parked",
    status: "normal",
    observations: ["stopped by user"],
    signals: [],
    model: "user",
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
  });
}

function cancelCountdown(sessionId: string, topicId: string): void {
  const key = chainKey(sessionId, topicId);
  const item = autoContinueCountdowns.get(key);
  if (!item) {
    return;
  }
  item.cancelled = true;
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
  return parseTopicTodos(topic).filter((todo) => isOpenTodoStatus(todo.status));
}

function currentOpenTodos(topic: TopicRow): Array<{ content: string; status: string }> {
  return openTodos(topic);
}

type ChainUiStatus = "running" | "advancing" | "parked" | "attention" | "error" | null;

function computeWsTopicChainStatus(
  ctx: AppContext,
  sessionId: string,
  topicId: string,
): ChainUiStatus {
  const chain = ctx.store.getSupervisorChain(topicId);
  if (!chain) {
    return null;
  }
  const topic = ctx.store.getTopic(topicId);
  if (!topic || topic.session_id !== sessionId) {
    return null;
  }
  return computeChainUiStatus({
    openTodoCount: currentOpenTodos(topic).length,
    stoppedUntilUser: chain.stopped_until_user === 1,
    supervisorState: chain.supervisor_state,
    runningTurn: isTopicTurnRunning(sessionId, topicId),
    showInactiveError: false,
  });
}

function extractRawShellCallId(patrolCallId: string): string | null {
  if (patrolCallId.startsWith("tool:")) {
    return patrolCallId.slice("tool:".length);
  }
  const taskTool = /^task:\d+:tool:(.+)$/.exec(patrolCallId);
  if (taskTool && taskTool[1]) {
    return taskTool[1];
  }
  return null;
}

function isTaskPatrolCallId(patrolCallId: string): boolean {
  return /^task:\d+:(tool|model):/.test(patrolCallId);
}

function formatBudgetExhaustedObservation(
  reason: "budget_turns" | "budget_minutes",
): string {
  const label = reason === "budget_minutes" ? "minutes" : "turns";
  return `auto-continue budget exhausted (${label}); send a message to resume`;
}

function broadcastSupervisorChanged(
  ctx: AppContext,
  hub: Hub,
  sessionId: string,
  topicId: string,
): void {
  const status = computeWsTopicChainStatus(ctx, sessionId, topicId);
  hub.broadcast({
    type: "supervisor.changed",
    sessionId,
    topicId,
    status,
    latestObservation: latestSupervisorDecisionObservation(ctx, topicId, status),
  });
}

export function parkSupervisorChain(input: {
  ctx: AppContext;
  hub: Hub;
  sessionId: string;
  topicId: string;
  observation: string;
  model?: string;
}): boolean {
  const { ctx, hub, sessionId, topicId, observation, model } = input;
  const topic = ctx.store.getTopic(topicId);
  if (!topic || topic.session_id !== sessionId) {
    return false;
  }
  const row = ctx.store.getSupervisorChain(topicId);
  const stopResult = stopSupervisorChainState({ ctx, sessionId, topicId });
  if (!stopResult.changed) {
    return true;
  }
  if (row) {
    ctx.store.addSupervisorDecision({
      sessionId,
      topicId,
      chainId: row.chain_id,
      mode: "parked",
      status: "normal",
      observations: [observation],
      signals: [],
      model: model ?? "system",
      latencyMs: null,
      inputTokens: null,
      outputTokens: null,
    });
  }
  broadcastSupervisorChanged(ctx, hub, sessionId, topicId);
  return true;
}

export function teardownSupervisorChainMemory(sessionId: string, topicId: string): void {
  const key = chainKey(sessionId, topicId);
  bumpSupervisorGeneration(key);
  const runningCheckId = supervisorChecksRunning.get(key);
  if (runningCheckId) {
    supervisorCheckIdentityById.delete(runningCheckId);
  }
  cancelCountdown(sessionId, topicId);
  const calls = supervisorLongCalls.get(key);
  if (calls) {
    for (const callId of calls.keys()) {
      supervisorCpuSamples.delete(callId);
    }
  }
  autoContinueChains.delete(key);
  chainLastActivityAt.delete(key);
  supervisorNextCheckAt.delete(key);
  supervisorLastCheckAt.delete(key);
  supervisorLongCalls.delete(key);
  pendingProgressSummaries.delete(key);
  supervisorChecksRunning.delete(key);
  supervisorCheckIdentityByKey.delete(key);
  supervisorGeneration.delete(key);
  lastNoticeByTopic.delete(key);
}

export function reconcilePersistedSupervisorChainsOnBoot(
  ctx: AppContext,
  hub: Hub,
): void {
  for (const row of ctx.store.listSupervisorChains()) {
    const topic = ctx.store.getTopic(row.topic_id);
    if (!topic || topic.session_id !== row.session_id) {
      continue;
    }
    const openTodoCount = currentOpenTodos(topic).length;
    if (
      openTodoCount === 0 &&
      (row.supervisor_state === "attention" || row.supervisor_state === "error") &&
      applyCompletedChainReset(ctx, row.session_id, row.topic_id, openTodoCount)
    ) {
      broadcastSupervisorChanged(ctx, hub, row.session_id, row.topic_id);
      continue;
    }
    if (
      row.stopped_until_user === 1 &&
      openTodoCount > 0 &&
      (row.supervisor_state === "attention" || row.supervisor_state === "error")
    ) {
      const stopResult = stopSupervisorChainState({
        ctx,
        sessionId: row.session_id,
        topicId: row.topic_id,
      });
      if (stopResult.changed) {
        ctx.store.addSupervisorDecision({
          sessionId: row.session_id,
          topicId: row.topic_id,
          chainId: row.chain_id,
          mode: "status_clear",
          status: "normal",
          observations: ["stopped chain alert cleared on restart"],
          signals: [],
          model: "system",
          latencyMs: null,
          inputTokens: null,
          outputTokens: null,
        });
        broadcastSupervisorChanged(ctx, hub, row.session_id, row.topic_id);
      }
      continue;
    }
    if (row.stopped_until_user === 1) {
      continue;
    }
    const key = chainKey(row.session_id, row.topic_id);
    if (autoContinueChains.has(key)) {
      continue;
    }
    if (openTodoCount === 0) {
      continue;
    }
    parkSupervisorChain({
      ctx,
      hub,
      sessionId: row.session_id,
      topicId: row.topic_id,
      observation: "server restarted; chain parked — send a message in this topic to resume",
    });
  }
}

function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// Dedupe no-todo reminders: identical notice is not re-posted every turn.
const lastNoticeByTopic = new Map<string, string>();

function appendSupervisorNotice(
  ctx: AppContext,
  hub: Hub,
  topic: TopicRow,
  text: string,
  extraMeta?: Record<string, unknown>,
): void {
  const clean = text.trim();
  if (!clean) {
    return;
  }
  ctx.store.addMessage({
    sessionId: topic.session_id,
    topicId: topic.id,
    role: "user",
    origin: "system",
    content: clean,
    reasoning: null,
    tokenEstimate: estimateTokenCount(clean),
    meta: {
      supervisorNotice: true,
      memorySafe: true,
      ...extraMeta,
    },
  });
  hub.broadcast({ type: "topics.changed", sessionId: topic.session_id });
}

function summarizeArgsForDisplay(argumentsText: string, maxLen = 220): string {
  const trimmed = argumentsText.trim();
  if (!trimmed) {
    return "{}";
  }
  const compact = trimmed.replace(/\s+/g, " ");
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

function todoStatusFingerprint(
  todos: Array<{ content: string; status: string; blocker?: string }>,
): string {
  return todos
    .map((todo) =>
      `${todo.content}\u0001${todo.status}\u0001${typeof todo.blocker === "string" ? todo.blocker : ""}`,
    )
    .join("\u0002");
}

function extractWrittenPathsFromToolArgs(toolName: string, argumentsText: string): string[] {
  const tool = toolName.toLowerCase();
  const writeLike = new Set(["write", "patch", "edit", "mv", "cp", "mkdir", "todo_write", "file_write"]);
  if (!writeLike.has(tool)) {
    return [];
  }
  try {
    const parsed = JSON.parse(argumentsText) as Record<string, unknown>;
    const out: string[] = [];
    const visit = (value: unknown, keyHint?: string) => {
      if (typeof value === "string") {
        const key = (keyHint ?? "").toLowerCase();
        if (key.includes("path") || key.includes("file") || key === "target" || key === "dest") {
          out.push(value);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          visit(item, keyHint);
        }
        return;
      }
      if (value && typeof value === "object") {
        for (const [k, child] of Object.entries(value as Record<string, unknown>)) {
          visit(child, k);
        }
      }
    };
    visit(parsed);
    return [...new Set(out)].slice(0, 10);
  } catch {
    return [];
  }
}

function summarizeTurnProgress(
  ctx: AppContext,
  topicId: string,
  userMessageId: number | null,
): string | null {
  if (typeof userMessageId !== "number") {
    return null;
  }
  const events = ctx.store.getToolEventsForTurn(topicId, userMessageId);
  if (events.length === 0) {
    return null;
  }
  const lines: string[] = [];
  const written = new Set<string>();
  for (const event of events.slice(0, 20)) {
    const args = summarizeArgsForDisplay(event.arguments, 120);
    lines.push(
      `${event.tool_name}(${args}) => ${event.is_error ? "fail" : "ok"}`,
    );
    for (const path of extractWrittenPathsFromToolArgs(event.tool_name, event.arguments)) {
      written.add(path);
    }
  }
  const files = [...written].slice(0, 12);
  const filePart = files.length > 0 ? ` Files touched: ${files.join(", ")}.` : "";
  return `Tool progress: ${lines.join(" | ")}.${filePart}`;
}

function parseSupervisorHealthOutput(text: string): SupervisorHealthOutput | null {
  // Tolerate markdown fences / preamble around the JSON (weaker models often
  // wrap it): extract the first balanced {...} block before giving up.
  let parsed: unknown = null;
  const candidate = extractFirstJsonObject(text) ?? text;
  try {
    parsed = JSON.parse(candidate);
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
      ((entry as { decision?: unknown }).decision === "wait" ||
        (entry as { decision?: unknown }).decision === "terminate") &&
      typeof (entry as { reason?: unknown }).reason === "string")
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

function getTaskLastActivityMs(ctx: AppContext, sessionId: string, topicId: string): number | null {
  const row = ctx.store.db
    .query(
      "SELECT MAX(updated_at) as ts FROM tasks WHERE session_id = ?1 AND parent_topic_id = ?2",
    )
    .get(sessionId, topicId) as { ts: string | null };
  if (!row?.ts) {
    return null;
  }
  const ms = Date.parse(row.ts);
  return Number.isFinite(ms) ? ms : null;
}

function isTopicTurnRunning(sessionId: string, topicId: string): boolean {
  return (
    activeTurns.has(lockKey(sessionId, topicId)) ||
    [...activeTurns.values()].some((turn) => turn.sessionId === sessionId && turn.topicId === topicId)
  );
}

function sampleProcessTreeCpuMs(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const script = `$root=${pid};` +
      `$procs=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime;` +
      `$ids=New-Object 'System.Collections.Generic.HashSet[int]';` +
      `$null=$ids.Add([int]$root);` +
      `$changed=$true;` +
      `while($changed){$changed=$false;foreach($p in $procs){if($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)){$null=$ids.Add([int]$p.ProcessId);$changed=$true;}}}` +
      `$sum=0;foreach($p in $procs){if($ids.Contains([int]$p.ProcessId)){$sum += [int64]$p.KernelModeTime + [int64]$p.UserModeTime}};` +
      `Write-Output $sum`;
    const proc = Bun.spawnSync({
      cmd: ["powershell", "-NoProfile", "-Command", script],
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (proc.exitCode !== 0) {
      return null;
    }
    const text = proc.stdout.toString().trim();
    const ticks = Number(text);
    if (!Number.isFinite(ticks)) {
      return null;
    }
    return Math.max(0, ticks / 10_000);
  } catch {
    return null;
  }
}

function autoContinueStopNotice(hub: Hub, textZh: string, textEn: string): void {
  hub.broadcast({ type: "toast", level: "warn", text: `${textZh} / ${textEn}` });
}

function openSupervisorChainForTopic(
  ctx: AppContext,
  sessionId: string,
  topicId: string,
  goalText: string,
): void {
  resetChainOnUserMessage(sessionId, topicId);
  ctx.store.upsertSupervisorChain({
    topicId,
    sessionId,
    chainId: `c_${topicId}_${Date.now()}`,
    goalText,
    amendments: [],
    startedAt: new Date().toISOString(),
    stoppedUntilUser: false,
    continuationTurns: 0,
    supervisorState: "ok",
    supervisorError: null,
  });
}

function remapActiveTurnTopic(sessionId: string, turnId: string, topicId: string): void {
  for (const turn of activeTurns.values()) {
    if (turn.turnId !== turnId || turn.sessionId !== sessionId) {
      continue;
    }
    turn.topicId = topicId;
    return;
  }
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
  if (turn.topicId) {
    broadcastSupervisorChanged(ctx, hub, sessionId, turn.topicId);
  }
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
  if (maxMinutes > 0 && elapsedMinutes >= maxMinutes) {
    return { ok: false, reason: "budget_minutes" };
  }
  if (chain.continuationTurns >= maxStalled) {
    return { ok: false, reason: "budget_stalled" };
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
  const key = chainKey(session.id, topic.id);
  cancelCountdown(session.id, topic.id);
  hub.broadcast({
    type: "autocontinue.pending",
    sessionId: session.id,
    topicId: topic.id,
    done: progress.completed,
    total: progress.total,
    delayMs: 2000,
  });
  const countdown: AutoContinueCountdown = {
    timer: null as unknown as ReturnType<typeof setTimeout>,
    sessionId: session.id,
    topicId: topic.id,
    done: progress.completed,
    total: progress.total,
    cancelled: false,
  };
  countdown.timer = setTimeout(async () => {
    try {
      const active = autoContinueCountdowns.get(key);
      if (!active || active !== countdown || active.cancelled) {
        return;
      }
      if (ctx.topicService.hasPendingWorkingState(topic.id)) {
        countdown.phase = "working_state";
        hub.broadcast({
          type: "autocontinue.pending",
          sessionId: session.id,
          topicId: topic.id,
          done: progress.completed,
          total: progress.total,
          delayMs: 2000,
          phase: "working_state",
        });
      }
      const workingStateStatus = await ctx.topicService.waitForWorkingState(topic.id, 30_000);
      const stillActive = autoContinueCountdowns.get(key);
      if (!stillActive || stillActive !== countdown || stillActive.cancelled) {
        return;
      }
      if (workingStateStatus !== "ready") {
        void ctx.logger.log("auto_continue", {
          session_id: session.id,
          topic_id: topic.id,
          action: "working_state_not_ready",
          status: workingStateStatus,
        });
      }
      autoContinueCountdowns.delete(key);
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
        if (check.reason === "budget_stalled" || check.reason === "budget_minutes") {
          parkSupervisorChain({
            ctx,
            hub,
            sessionId: session.id,
            topicId: refreshedTopic.id,
            observation: formatBudgetExhaustedObservation(
              check.reason === "budget_minutes" ? "budget_minutes" : "budget_turns",
            ),
            model: "system",
          });
        }
        return;
      }
      const baseText = input.text ?? buildAutoContinuePrompt(check.progress, check.open);
      const staleStateNote =
        workingStateStatus !== "ready"
          ? `\n\nNote: the working_state may be stale (refresh ${workingStateStatus}); check the tool-call trace in the history before redoing work.`
          : "";
      const text = `${baseText}${staleStateNote}`;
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
        markChainActivity(session.id, refreshedTopic.id);
        void ctx.logger.log("auto_continue", {
          session_id: session.id,
          topic_id: refreshedTopic.id,
          action: "started",
          done: check.progress.completed,
          total: check.progress.total,
        });
      }
    } finally {
      if (autoContinueCountdowns.get(key) === countdown) {
        autoContinueCountdowns.delete(key);
      }
    }
  }, 2000);
  autoContinueCountdowns.set(key, countdown);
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

function terminateSupervisorCallIfCurrent(input: {
  ctx: AppContext;
  session: SessionRow;
  topic: TopicRow;
  key: string;
  action: { id: string; reason: string };
}): { attempted: boolean; issued: boolean; reason?: string } {
  const { ctx, session, topic, key, action } = input;
  const activeCalls = supervisorLongCalls.get(key);
  if (action.id.startsWith("tool:")) {
    if (!activeCalls?.has(action.id)) {
      return { attempted: false, issued: false, reason: "target_gone" };
    }
    const issued = ToolRegistry.killLiveShellByCallId(action.id.slice("tool:".length));
    return { attempted: true, issued, ...(issued ? {} : { reason: "tool_call_not_found" }) };
  }
  if (isTaskPatrolCallId(action.id)) {
    const taskCallsNow = ctx.taskService.listPatrolCalls(session.id, topic.id);
    if (!taskCallsNow.some((call) => call.id === action.id)) {
      return { attempted: false, issued: false, reason: "target_gone" };
    }
    const issued = ctx.taskService.terminatePatrolCall(action.id);
    return { attempted: true, issued, ...(issued ? {} : { reason: "task_call_not_found" }) };
  }
  if (action.id.startsWith("model:")) {
    if (!activeCalls?.has(action.id)) {
      return { attempted: false, issued: false, reason: "target_gone" };
    }
    const runtime = ctx.runtimes.get(session.id);
    if (!runtime) {
      return { attempted: true, issued: false, reason: "runtime_missing" };
    }
    const issued = runtime.abortModelRequest(topic.id);
    return { attempted: true, issued, ...(issued ? {} : { reason: "model_abort_not_found" }) };
  }
  return { attempted: false, issued: false };
}

export function applyCompletedChainReset(
  ctx: AppContext,
  sessionId: string,
  topicId: string,
  openTodoCount: number,
): boolean {
  const chainRowForReset = ctx.store.getSupervisorChain(topicId);
  if (!chainRowForReset || chainRowForReset.supervisor_state === "ok" || openTodoCount > 0) {
    return false;
  }
  ctx.store.patchSupervisorChain(topicId, { supervisorState: "ok", supervisorError: null });
  ctx.store.addSupervisorDecision({
    sessionId,
    topicId,
    chainId: chainRowForReset.chain_id,
    mode: "status_clear",
    status: "normal",
    observations: ["chain completed; supervisor state reset"],
    signals: [],
    model: "system",
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
  });
  return true;
}

function runSupervisorLocalPhase(input: {
  ctx: AppContext;
  hub: Hub;
  approvals: ApprovalRegistry;
  session: SessionRow;
  topic: TopicRow;
  key: string;
  chain: AutoContinueChainState | null;
  snapshot: SupervisorSnapshot;
  cfg: SupervisorPlanConfig;
  runningCalls: RunningCallSnapshot[];
  openTodoCount: number;
  lastActivityMs: number;
  trigger: "turn_end" | "watchdog_idle" | "patrol";
}): { prePlan: SupervisorPlanResult; handledCallIds: Set<string>; stopped: boolean } {
  const {
    ctx,
    hub,
    approvals,
    session,
    topic,
    key,
    chain,
    snapshot,
    cfg,
    runningCalls,
    openTodoCount,
    lastActivityMs,
    trigger,
  } = input;

  if (applyCompletedChainReset(ctx, session.id, topic.id, openTodoCount)) {
    broadcastSupervisorChanged(ctx, hub, session.id, topic.id);
  }

  const prePlan = planSupervisorAction(snapshot, cfg, null);
  const handledCallIds = new Set<string>();
  for (const action of prePlan.callActions) {
    if (action.action !== "terminate" || handledCallIds.has(action.id)) {
      continue;
    }
    const termination = terminateSupervisorCallIfCurrent({
      ctx,
      session,
      topic,
      key,
      action: { id: action.id, reason: action.reason },
    });
    // A target that vanished during synchronous revalidation is also handled
    // for this check; the result phase must not probe it a second time.
    handledCallIds.add(action.id);
    if (!termination.attempted) {
      if (termination.reason === "target_gone") {
        void ctx.logger.log("supervisor_terminate_skipped", {
          session_id: session.id,
          topic_id: topic.id,
          call_id: action.id,
          reason: "target_gone",
        });
      }
      continue;
    }
    if (termination.issued) {
      appendSupervisorNotice(ctx, hub, topic, `[巡查员] 已发出终止请求 ${action.id}: ${action.reason}`, {
        supervisorTermination: true,
        terminatedCallId: action.id,
      });
    } else {
      void ctx.logger.log("supervisor_terminate_not_issued", {
        session_id: session.id,
        topic_id: topic.id,
        call_id: action.id,
        reason: termination.reason ?? "unknown",
      });
    }
  }

  if (prePlan.stopChain) {
    const stopReason = prePlan.stopReason ?? "budget_turns";
    parkSupervisorChain({
      ctx,
      hub,
      sessionId: session.id,
      topicId: topic.id,
      observation: formatBudgetExhaustedObservation(stopReason),
      model: "system",
    });
    return { prePlan, handledCallIds, stopped: true };
  }

  if (
    trigger !== "turn_end" &&
    chain &&
    shouldParkChain({
      idleMs: Math.max(0, snapshot.nowMs - lastActivityMs),
      thresholdMs: Math.max(0, ctx.config.watchdog.chainAbandonMinutes) * 60_000,
      hasOpenTodos: openTodoCount > 0,
      busy:
        snapshot.turnRunning ||
        snapshot.hasRunningOrQueuedTask ||
        runningCalls.length > 0 ||
        snapshot.hasQueuedUserMessage ||
        snapshot.hasPendingApproval ||
        hasPendingApprovalForSession(approvals, session.id),
      stoppedUntilUser: chain.stoppedUntilUser,
    })
  ) {
    parkSupervisorChain({
      ctx,
      hub,
      sessionId: session.id,
      topicId: topic.id,
      observation: `chain parked after ${ctx.config.watchdog.chainAbandonMinutes} min idle; send a message in this topic to resume`,
    });
    return { prePlan, handledCallIds, stopped: true };
  }

  return { prePlan, handledCallIds, stopped: false };
}

export function buildSupervisorPrompt(input: {
  trigger: "turn_end" | "watchdog_idle" | "patrol";
  turnRunning: boolean;
  openTodoCount: number;
  goalText: string;
  runningCalls: RunningCallSnapshot[];
  taskAnomalySignals: string[];
  repeatedFailureSignals: string[];
}): string {
  const callsSummary = input.runningCalls
    .map((call) => {
      const outputTail = (call.outputTailLines ?? []).slice(-20).join("\n");
      const cpuText =
        call.cpuBusy === null
          ? "unknown"
          : call.cpuBusy
            ? `busy (deltaMs=${Math.round(call.cpuDeltaMs ?? 0)})`
            : `idle (deltaMs=${Math.round(call.cpuDeltaMs ?? 0)})`;
      return [
        `- id=${call.id}`,
        `  kind=${call.kind}`,
        `  tool=${call.toolName ?? "(n/a)"}`,
        `  args=${call.argsSummary ?? "(n/a)"}`,
        `  elapsedSeconds=${call.elapsedSeconds}`,
        `  ownTimeoutSeconds=${call.ownTimeoutSeconds ?? "(none)"}`,
        `  secondsSinceOutput=${call.secondsSinceOutput ?? call.elapsedSeconds} (${call.secondsSinceOutput == null ? "no output since start" : "since last output"})`,
        `  cpu=${cpuText}`,
        `  outputTail:\n${outputTail || "(empty)"}`,
      ].join("\n");
    })
    .join("\n");

  return [
    "You are a health supervisor. Output JSON only:",
    '{"observations_for_main":["..."],"calls":[{"id":"...","decision":"wait|terminate","reason":"..."}],"next_check_seconds":null|N}',
    "Focus only on health signals and stuck risk. Do not review quality/design.",
    "Facts only. No advice. No quality critique. Keep observations concise.",
    "Exception rule: do not operate sub-tasks directly, except you MAY terminate a clearly hung in-flight call (main or task call) based on evidence.",
    `Trigger=${input.trigger}`,
    `TurnRunning=${input.turnRunning}`,
    `OpenTodos=${input.openTodoCount}`,
    `Goal=${input.goalText}`,
    `RunningCalls:\n${callsSummary || "(none)"}`,
    `TaskSignals:\n${input.taskAnomalySignals.join("\n") || "(none)"}`,
    `FailureSignals:\n${input.repeatedFailureSignals.join("\n") || "(none)"}`,
  ].join("\n\n");
}

export function runSupervisorLocalPhaseForTest(
  input: Parameters<typeof runSupervisorLocalPhase>[0],
): ReturnType<typeof runSupervisorLocalPhase> {
  return runSupervisorLocalPhase(input);
}

export async function runSupervisorHealthCheck(input: {
  ctx: AppContext;
  hub: Hub;
  approvals: ApprovalRegistry;
  session: SessionRow;
  topic: TopicRow;
  runtime?: SessionRuntime | null;
  chain: AutoContinueChainState | null;
  trigger: "turn_end" | "watchdog_idle" | "patrol";
  turnJustEnded: boolean;
  repeatedFailureSignals: string[];
  taskAnomalySignals: string[];
  idleProgressAllowed?: boolean;
  nowMs?: number;
  now?: () => number;
}): Promise<void> {
  const { ctx, hub, approvals, session, topic, chain, trigger } = input;
  const key = chainKey(session.id, topic.id);
  const now = input.now ?? Date.now;
  const nowMs = input.nowMs ?? now();
  const turnRunning = isTopicTurnRunning(session.id, topic.id);
  const taskCalls = ctx.taskService.listPatrolCalls(session.id, topic.id).map((call) => ({
    ...call,
    nextPatrolAt: supervisorNextCheckAt.get(key) ?? call.nextPatrolAt ?? null,
  }));
  const runningCalls = [...(supervisorLongCalls.get(key)?.values() ?? []), ...taskCalls].map((call) => {
    let updated: RunningCallSnapshot = { ...call };
    if (call.kind === "tool") {
      const shellCallId = extractRawShellCallId(call.id);
      if (!shellCallId) {
        updated = {
          ...updated,
          hasOutputStream: false,
          outputTailLines: ["(no output stream)"],
          cpuBusy: null,
          cpuDeltaMs: null,
        };
        const elapsedSeconds =
          typeof updated.startedAtMs === "number"
            ? Math.max(0, Math.floor((nowMs - updated.startedAtMs) / 1000))
            : updated.elapsedSeconds;
        const secondsSinceOutput = typeof updated.lastOutputAtMs === "number"
          ? Math.max(0, Math.floor((nowMs - updated.lastOutputAtMs) / 1000))
          : updated.secondsSinceOutput ?? elapsedSeconds;
        return {
          ...updated,
          elapsedSeconds,
          secondsSinceOutput,
          nextPatrolAt: supervisorNextCheckAt.get(key) ?? updated.nextPatrolAt ?? null,
        };
      }
      const shell = ToolRegistry.getLiveShellSnapshot(shellCallId);
      if (shell) {
        const totalCpuMs = shell.pid ? sampleProcessTreeCpuMs(shell.pid) : null;
        const previous = supervisorCpuSamples.get(call.id);
        let cpuBusy: boolean | null = null;
        let cpuDeltaMs: number | null = null;
        if (totalCpuMs !== null) {
          if (previous) {
            cpuDeltaMs = Math.max(0, totalCpuMs - previous.totalCpuMs);
            cpuBusy = cpuDeltaMs > 50;
          } else {
            cpuBusy = null;
          }
          supervisorCpuSamples.set(call.id, { sampledAtMs: nowMs, totalCpuMs });
        } else {
          cpuBusy = null;
          cpuDeltaMs = null;
        }
        updated = {
          ...updated,
          toolName: "shell",
          argsSummary: shell.command,
          ownTimeoutSeconds:
            typeof updated.ownTimeoutSeconds === "number" && updated.ownTimeoutSeconds > 0
              ? updated.ownTimeoutSeconds
              : shell.timeoutSec,
          hasOutputStream: true,
          outputTailLines: shell.outputTailLines,
          lastOutputAtMs: shell.lastOutputAt ?? updated.lastOutputAtMs ?? null,
          cpuBusy,
          cpuDeltaMs,
        };
      } else {
        updated = {
          ...updated,
          hasOutputStream: false,
          outputTailLines: ["(no output stream)"],
          cpuBusy: null,
          cpuDeltaMs: null,
        };
      }
    }
    const elapsedSeconds =
      typeof updated.startedAtMs === "number"
        ? Math.max(0, Math.floor((nowMs - updated.startedAtMs) / 1000))
        : updated.elapsedSeconds;
    const secondsSinceOutput = typeof updated.lastOutputAtMs === "number"
      ? Math.max(0, Math.floor((nowMs - updated.lastOutputAtMs) / 1000))
      : updated.secondsSinceOutput ?? elapsedSeconds;
    return {
      ...updated,
      elapsedSeconds,
      secondsSinceOutput,
      nextPatrolAt: supervisorNextCheckAt.get(key) ?? updated.nextPatrolAt ?? null,
    };
  });
  const progress = buildTodoProgressSnapshot(parseTopicTodos(topic));
  const openTodosNow = currentOpenTodos(topic);
  const generation = getSupervisorGeneration(key);
  const runningCheckId = supervisorChecksRunning.get(key) ?? null;
  const runningIdentity = runningCheckId ? supervisorCheckIdentityById.get(runningCheckId) ?? null : null;
  const chainActive = !!chain && !chain.stoppedUntilUser;
  const lastTaskActivityMs = getTaskLastActivityMs(ctx, session.id, topic.id);
  const lastActivityMs = Math.max(
    chainLastActivityAt.get(key) ?? chain?.startedAt ?? 0,
    lastTaskActivityMs ?? 0,
  );
  const chainIdleSeconds = Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000));
  const hasPendingApproval = hasPendingApprovalForSession(approvals, session.id);
  const hasQueuedUserMessage = hasQueuedUserSend(session.id);
  const hasRunningOrQueuedTask = hasQueuedOrRunningTaskForTopic(ctx, session.id, topic.id);
  const idleProgressAllowed =
    input.idleProgressAllowed ??
    (chainActive &&
      !turnRunning &&
      openTodosNow.length > 0 &&
      chainIdleSeconds >= ctx.config.watchdog.chainIdleSeconds &&
      !hasQueuedUserMessage &&
      !hasPendingApproval &&
      !hasRunningOrQueuedTask);
  const snapshot: SupervisorSnapshot = {
    sessionId: session.id,
    topicId: topic.id,
    nowMs,
    chainActive,
    chainStartedAtMs: chain?.startedAt ?? nowMs,
    continuationTurns: chain?.continuationTurns ?? 0,
    openTodoCount: openTodosNow.length,
    doneTodoCount: progress.completed,
    totalTodoCount: progress.total,
    hasOpenNonBlockedTodos: openTodosNow.length > 0,
    openTodoItems: openTodosNow,
    turnJustEnded: input.turnJustEnded,
    turnRunning,
    lastCheckAtMs: supervisorLastCheckAt.get(key) ?? null,
    checkRunning: !shouldStartSupervisorCheck({
      runningCheckId,
      runningGeneration: runningIdentity?.generation ?? null,
      currentGeneration: generation,
    }),
    hasPendingApproval,
    hasQueuedUserMessage,
    hasRunningOrQueuedTask,
    idleProgressAllowed,
    chainStoppedUntilUser: chain?.stoppedUntilUser ?? false,
    hardStopRequested: false,
    queuedCancelRequested: false,
    userOriginMessageArrived: false,
    chainIdleSeconds,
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
    modelSuspectSeconds: ctx.config.watchdog.modelSuspectSeconds,
    toolSuspectSeconds: ctx.config.watchdog.toolSuspectSeconds,
  };

  // Phase 1: local (always runs, never waits for semaphore).
  const localPhase = runSupervisorLocalPhase({
    ctx,
    hub,
    approvals,
    session,
    topic,
    key,
    chain,
    snapshot,
    cfg,
    runningCalls,
    openTodoCount: openTodosNow.length,
    lastActivityMs,
    trigger,
  });
  if (localPhase.stopped) {
    return;
  }

  const prePlan = localPhase.prePlan;
  if (!prePlan.shouldRunCheck) {
    return;
  }

  if (
    !shouldStartSupervisorCheck({
      runningCheckId,
      runningGeneration: runningIdentity?.generation ?? null,
      currentGeneration: generation,
    })
  ) {
    return;
  }

  const checkId = nextSupervisorCheckToken(key);
  const identity: SupervisorCheckIdentity = {
    sessionId: session.id,
    topicId: topic.id,
    key,
    generation,
    chainId: ctx.store.getSupervisorChain(topic.id)?.chain_id ?? null,
    checkId,
  };
  supervisorChecksRunning.set(key, checkId);
  supervisorCheckIdentityByKey.set(key, identity);
  supervisorCheckIdentityById.set(checkId, identity);

  const checkStartedAt = now();
  supervisorLastCheckAt.set(key, nowMs);
  let modelResult: SupervisorHealthOutput | null = null;
  let fallback = !prePlan.shouldCallModel;
  let supervisorFailed = false;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let modelInfo!: { model: ReturnType<AppContext["getModel"]>; name: string };

  try {
    modelInfo = {
      model: ctx.getModel(),
      name: ctx.currentMainModel,
    };
    try {
      modelInfo = ctx.getSupervisorModel();
    } catch (error) {
      fallback = true;
      supervisorFailed = true;
      void ctx.logger.log("supervisor_error", {
        session_id: session.id,
        topic_id: topic.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const open = openTodosNow;
    const prompt = buildSupervisorPrompt({
      trigger,
      turnRunning,
      openTodoCount: open.length,
      goalText: ctx.store.getSupervisorChain(topic.id)?.goal_text ?? "",
      runningCalls,
      taskAnomalySignals: input.taskAnomalySignals,
      repeatedFailureSignals: input.repeatedFailureSignals,
    });

    try {
      if (!fallback) {
        let staleBeforeModel = false;
        await supervisorModelSemaphore.run(async () => {
          const captured = supervisorCheckIdentityById.get(checkId);
          if (!captured || captured.generation !== identity.generation || captured.chainId !== identity.chainId) {
            staleBeforeModel = true;
            return;
          }
          const currentIdentity = getCurrentSupervisorIdentity(ctx, session.id, topic.id, key);
          const staleBeforeCall = supervisorStaleReason({
            capturedGeneration: identity.generation,
            currentGeneration: currentIdentity.generation,
            capturedChainId: identity.chainId,
            currentChainId: currentIdentity.chainId,
            topicExists: currentIdentity.topicExists,
          });
          if (staleBeforeCall) {
            staleBeforeModel = true;
            return;
          }
          const controller = new AbortController();
          let timeoutId: ReturnType<typeof setTimeout> | null = null;
          try {
            const timeoutPromise = new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                controller.abort();
                reject(new Error("timeout"));
              }, 60_000);
            });
            const result = await Promise.race([
              modelInfo.model.complete([{ role: "user", content: prompt }], {
                maxTokens: 1500,
                signal: controller.signal,
              }),
              timeoutPromise,
            ]);
            inputTokens = result.usage?.inputTokens ?? null;
            outputTokens = result.usage?.outputTokens ?? null;
            modelResult = parseSupervisorHealthOutput(result.text);
          } finally {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
          }
        });
        if (staleBeforeModel) {
          return;
        }
        if (!modelResult) {
          fallback = true;
          supervisorFailed = true;
          void ctx.logger.log("supervisor_error", {
            session_id: session.id,
            topic_id: topic.id,
            message: "invalid supervisor JSON",
          });
        }
      }
    } catch (error) {
      fallback = true;
      supervisorFailed = true;
      void ctx.logger.log("supervisor_error", {
        session_id: session.id,
        topic_id: topic.id,
        message: error instanceof Error && error.message === "timeout"
          ? "timeout"
          : error instanceof Error
            ? error.message
            : String(error),
      });
    }

    // Phase 3: validate identity, then apply side effects without awaits.
    const identityStatus = checkSupervisorIdentityCurrent(ctx, identity);
    if (identityStatus.staleReason) {
      void ctx.logger.log("supervisor_stale_result_dropped", {
        session_id: session.id,
        topic_id: topic.id,
        reason: identityStatus.staleReason,
      });
      return;
    }

    const plan = planSupervisorAction(snapshot, cfg, fallback ? null : modelResult);
    for (const rejected of plan.rejectedTerminations) {
      void ctx.logger.log("supervisor_terminate_rejected", {
        session_id: session.id,
        topic_id: topic.id,
        call_id: rejected.id,
        reason: rejected.reason,
      });
    }

    const chainRow = ctx.store.getSupervisorChain(topic.id);
    const previousState = chainRow?.supervisor_state ?? "ok";
    const desiredState = supervisorFailed
      ? previousState
      : plan.statusHint === "attention"
        ? "attention"
        : "ok";
    if (chainRow && snapshot.chainActive) {
      ctx.store.patchSupervisorChain(topic.id, {
        supervisorState: desiredState,
        supervisorError: null,
      });
      if (previousState !== desiredState) {
        ctx.store.addSupervisorDecision({
          sessionId: session.id,
          topicId: topic.id,
          chainId: chainRow.chain_id,
          mode: desiredState === "attention" ? "status_set" : "status_clear",
          status: desiredState === "attention" ? "attention" : "normal",
          observations:
            desiredState === "attention"
              ? plan.observationsForMain.length > 0
                ? plan.observationsForMain
                : ["terminated a long-running call"]
              : ["status cleared to normal"],
          signals: [...input.repeatedFailureSignals, ...input.taskAnomalySignals],
          model: modelInfo.name,
          latencyMs: Math.max(0, now() - checkStartedAt),
          inputTokens,
          outputTokens,
        });
      }
    }
    ctx.store.addSupervisorDecision({
      sessionId: session.id,
      topicId: topic.id,
      chainId: chainRow?.chain_id ?? `c_${topic.id}`,
      mode: trigger === "turn_end" ? "between_turns" : turnRunning ? "mid_turn" : "fallback",
      status: desiredState === "attention" ? "attention" : desiredState === "error" ? "error" : "normal",
      observations: plan.observationsForMain,
      signals: [...input.repeatedFailureSignals, ...input.taskAnomalySignals],
      model: modelInfo.name,
      latencyMs: Math.max(0, now() - checkStartedAt),
      inputTokens,
      outputTokens,
    });
    broadcastSupervisorChanged(ctx, hub, session.id, topic.id);

    for (const action of plan.callActions) {
      if (action.action !== "terminate") {
        continue;
      }
      if (localPhase.handledCallIds.has(action.id)) {
        continue;
      }
      const termination = terminateSupervisorCallIfCurrent({
        ctx,
        session,
        topic,
        key,
        action: { id: action.id, reason: action.reason },
      });
      if (!termination.attempted) {
        if (termination.reason === "target_gone") {
          void ctx.logger.log("supervisor_terminate_skipped", {
            session_id: session.id,
            topic_id: topic.id,
            call_id: action.id,
            reason: "target_gone",
          });
        }
        continue;
      }
      localPhase.handledCallIds.add(action.id);
      if (termination.issued) {
        appendSupervisorNotice(ctx, hub, topic, `[巡查员] 已发出终止请求 ${action.id}: ${action.reason}`, {
          supervisorTermination: true,
          terminatedCallId: action.id,
        });
      } else {
        void ctx.logger.log("supervisor_terminate_not_issued", {
          session_id: session.id,
          topic_id: topic.id,
          call_id: action.id,
          reason: termination.reason ?? "unknown",
        });
      }
    }
    if (plan.nextCheckSeconds) {
      const applyNowMs = now();
      supervisorNextCheckAt.set(key, Math.floor(applyNowMs / 1000) + plan.nextCheckSeconds);
    } else {
      supervisorNextCheckAt.delete(key);
    }
    if (plan.continuationMessage) {
      const carry = pendingProgressSummaries.get(key);
      const pinnedTail =
        `${plan.continuationMessage}

Pinned goal: ${chainRow?.goal_text ?? "(none)"}
Open todos: ${open
          .map((todo, idx) => `${idx + 1}. [${todo.status}] ${todo.content}`)
          .join(" | ")}` +
        (carry ? `

${carry}` : "");
      if (chain) {
        scheduleAutoContinue({
          ctx,
          hub,
          approvals,
          session,
          topic,
          chain,
          open,
          progress,
          text: pinnedTail,
        });
      }
      if (carry) {
        pendingProgressSummaries.delete(key);
      }
    }
    if (plan.noticeMessage && lastNoticeByTopic.get(key) !== plan.noticeMessage) {
      lastNoticeByTopic.set(key, plan.noticeMessage);
      appendSupervisorNotice(ctx, hub, topic, plan.noticeMessage, {});
    }
    if (plan.steerMessage && turnRunning) {
      const activeTurn = activeTurns.get(lockKey(session.id, topic.id));
      const runtime = ctx.runtimes.get(session.id);
      if (activeTurn && runtime) {
        const freshSignals = collectUnsteeredFailureSignals(
          activeTurn.turnId,
          input.repeatedFailureSignals,
          steeredFailureSignalsByTurn,
        );
        if (freshSignals.length > 0) {
          runtime.queueSteer(
            topic.id,
            `[Supervisor] Observations: ${freshSignals.join(" | ")}`,
            "system",
          );
        }
      }
    }
  } finally {
    if (supervisorChecksRunning.get(key) === checkId) {
      supervisorChecksRunning.delete(key);
    }
    if (supervisorCheckIdentityByKey.get(key)?.checkId === checkId) {
      supervisorCheckIdentityByKey.delete(key);
    }
    supervisorCheckIdentityById.delete(checkId);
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
  const beforeTopicId = forceTopic?.id ?? runtime.state.currentTopic?.id ?? null;
  const beforeTodos = beforeTopicId ? ctx.topicService.getTopicTodos(beforeTopicId) : [];
  const beforeTodoFingerprint = beforeTodos.length > 0 ? todoStatusFingerprint(beforeTodos) : null;
  let errorText: string | null = null;
  let statusLine = "";
  let memoryItemCount = 0;
  let conflictCheckCount = 0;
  let turnTiming: TurnTimingSummary | null = null;
  let successfulToolCalls = 0;
  let endedByWatchdog = false;
  let endedByUserStop = false;
  const startedToolCalls: Array<{ callId: string; name: string }> = [];
  const failureCounter = new Map<string, number>();
  const repeatedFailureSignals: string[] = [];
  let chainResolvedForTopicId: string | null = null;
  let resolvedTopicIdThisTurn: string | null = forceTopic?.id ?? null;
  const ensureUserChainOpenedForTopic = (
    resolvedTopicId: string | null,
    routeAction: "stay" | "create" | "switch",
  ): void => {
    if (resolvedTopicId) {
      resolvedTopicIdThisTurn = resolvedTopicId;
    }
    if (origin !== "user" || !resolvedTopicId || resolvedTopicId === chainResolvedForTopicId) {
      return;
    }
    const resolvedTopic = ctx.store.getTopic(resolvedTopicId);
    if (!resolvedTopic || resolvedTopic.session_id !== sessionId) {
      return;
    }
    const parkedChain = ctx.store.getSupervisorChain(resolvedTopic.id);
    const preserveParked = shouldPreserveParkedChainForAutoRoute({
      explicitTopic: forceTopic !== null,
      routerMode: ctx.config.router.mode,
      routeAction,
      stoppedUntilUser: parkedChain?.stopped_until_user === 1,
    });
    if (!preserveParked) {
      openSupervisorChainForTopic(ctx, sessionId, resolvedTopic.id, text);
    }
    // Mark the resolved chain handled even when auto-routing intentionally
    // preserves its parked state; the after-turn fallback must not reopen it.
    chainResolvedForTopicId = resolvedTopic.id;
    remapActiveTurnTopic(sessionId, turnId, resolvedTopic.id);
    broadcastSupervisorChanged(ctx, hub, sessionId, resolvedTopic.id);
  };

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
        const argsSummary = summarizeArgsForDisplay(info.argumentsText);
        const isShell = info.name === "shell";
        const shellCommand = (() => {
          if (!isShell) {
            return undefined;
          }
          try {
            const parsed = JSON.parse(info.argumentsText || "{}") as { command?: unknown };
            return typeof parsed.command === "string" ? parsed.command : undefined;
          } catch {
            return undefined;
          }
        })();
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
          toolName: info.name,
          argsSummary: shellCommand ? summarizeArgsForDisplay(shellCommand, 400) : argsSummary,
          elapsedSeconds: 0,
          startedAtMs: Date.now(),
          secondsSinceOutput: isShell ? 0 : null,
          lastOutputAtMs: isShell ? Date.now() : null,
          hasOutputStream: isShell,
          outputTailLines: isShell ? [] : ["(no output stream)"],
          cpuBusy: null,
          cpuDeltaMs: null,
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
        badge: info.badge ?? runtime.toolRegistry.approvalBadge(info.name, args),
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
        supervisorCpuSamples.delete(`tool:${callId}`);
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
    onTopicResolved: (info) => {
      ensureUserChainOpenedForTopic(info.topicId, info.action);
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
      broadcastSupervisorChanged(ctx, hub, sessionId, topicId);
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
        toolName: "model",
        argsSummary: `turn=${turnId},step=${step}`,
        elapsedSeconds: 0,
        startedAtMs: Date.now(),
        secondsSinceOutput: 0,
        lastOutputAtMs: Date.now(),
        hasOutputStream: true,
        outputTailLines: [],
        cpuBusy: null,
        cpuDeltaMs: null,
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
      supervisorCpuSamples.delete(`model:${turnId}:${step}`);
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
          toolName: tool,
          argsSummary: summarizeArgsForDisplay(JSON.stringify(args)),
          elapsedSeconds: 0,
          startedAtMs: Date.now(),
          secondsSinceOutput: null,
          lastOutputAtMs: null,
          hasOutputStream: false,
          outputTailLines: ["(no output stream)"],
          cpuBusy: null,
          cpuDeltaMs: null,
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

  // Explicit-topic user turns open the chain before execution.
  if (origin === "user" && forceTopic) {
    chainResolvedForTopicId = forceTopic.id;
    resolvedTopicIdThisTurn = forceTopic.id;
    openSupervisorChainForTopic(ctx, sessionId, forceTopic.id, text);
  }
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
        steeredFailureSignalsByTurn.delete(turnId);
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

  if (active?.userStopped) {
    endedByUserStop = true;
  }
  if (errorText) {
    endedByUserStop = endedByUserStop || /aborted/i.test(errorText);
    hub.broadcast({ type: "turn.error", sessionId, turnId, error: redactSecrets(errorText) });
  } else {
    const topic = forceTopic ?? runtime.state.currentTopic;
    const lastAssistant = topic ? ctx.store.getLastAssistantMessage(topic.id) : null;
    const parsedMeta = parseMessageMeta(lastAssistant?.meta_json ?? null) as Record<string, unknown> | null;
    endedByWatchdog = parsedMeta?.watchdogEnded === true;
    hub.broadcast({
      type: "turn.end",
      sessionId,
      turnId,
      topicId: topic?.id ?? null,
      messageId: lastAssistant?.id ?? null,
      /* persisted per-turn meta: the live view re-renders its final state from
         this (same source as history) so live and refreshed views never diverge */
      meta: parsedMeta,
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

  const turnTopicId = forceTopic?.id ?? resolvedTopicIdThisTurn;
  if (!turnTopicId) {
    return;
  }
  const turnTopic = ctx.store.getTopic(turnTopicId);
  if (!turnTopic || turnTopic.session_id !== sessionId) {
    return;
  }
  markChainActivity(sessionId, turnTopicId);
  broadcastSupervisorChanged(ctx, hub, sessionId, turnTopicId);
  // Auto-verify fallback: a task that finished while this topic was busy had
  // its auto-verify turn refused (tryAutoTaskVerifyTurn → busy). Its inbox
  // notice is injected mid-turn when possible; if it is still pending_review
  // once the turn ends, start the verification turn now. Once per task id so
  // a verify turn that skips task_verify can never loop. Not after a user Stop.
  if (!endedByUserStop && ctx.config.tasks.autoVerify) {
    scheduleAutoVerifyFallback(ctx, hub, approvals, sessionId, turnTopicId);
  }
  const chainK = chainKey(sessionId, turnTopicId);
  const turnUserMessageId = ctx.store.getLastUserMessageId(turnTopicId);
  const progressSummary = summarizeTurnProgress(ctx, turnTopicId, turnUserMessageId);
  const abnormalTurn = endedByWatchdog || endedByUserStop;
  if (abnormalTurn && progressSummary) {
    const header = endedByWatchdog
      ? "[Watchdog] The previous turn was ended after a stalled model request."
      : "[System] The previous turn was stopped.";
    const noticeText = `${header} Work already done in that turn: ${progressSummary}`;
    appendSupervisorNotice(ctx, hub, turnTopic, noticeText, {
      watchdogEnded: endedByWatchdog,
      userStopped: endedByUserStop,
      turnId,
    });
    pendingProgressSummaries.set(chainK, noticeText);
  }
  // Fallback: the topic was only resolved during the turn (new/switched
  // topic), so no chain was opened up front — open it now.
  const fallbackTopicId = turnTopicId;
  if (
    !errorText &&
    origin === "user" &&
    fallbackTopicId &&
    chainResolvedForTopicId !== fallbackTopicId &&
    !active?.userStopped
  ) {
    const fallbackTopic = ctx.store.getTopic(fallbackTopicId);
    if (fallbackTopic && fallbackTopic.session_id === sessionId) {
      openSupervisorChainForTopic(ctx, sessionId, fallbackTopic.id, text);
      chainResolvedForTopicId = fallbackTopic.id;
    }
  }
  // Manual Stop means stop: the user-origin reset above must not re-arm the
  // chain, and the supervisor must not auto-continue into the next todo.
  if (active?.userStopped) {
    const stopResult = stopSupervisorChainState({
      ctx,
      sessionId,
      topicId: turnTopicId,
    });
    if (stopResult.changed) {
      addStoppedByUserDecision({
        ctx,
        sessionId,
        topicId: turnTopicId,
        chainId: stopResult.chainId,
      });
      broadcastSupervisorChanged(ctx, hub, sessionId, turnTopicId);
    }
    return;
  }

  const chain = getOrCreateChain(sessionId, turnTopicId);
  const progress = buildTodoProgressSnapshot(parseTopicTodos(turnTopic));
  const afterTodos = ctx.topicService.getTopicTodos(turnTopicId);
  const afterTodoFingerprint = todoStatusFingerprint(afterTodos);
  const todoChanged =
    beforeTopicId === turnTopicId &&
    beforeTodoFingerprint !== null &&
    beforeTodoFingerprint !== afterTodoFingerprint;
  const todoCountProgressed =
    !!autoContinueMeta?.before &&
    (progress.completed !== autoContinueMeta.before.completed ||
      progress.total !== autoContinueMeta.before.total);
  const progressMade = successfulToolCalls >= 1 || todoChanged || todoCountProgressed;
  const chainRowAfterTurn = ctx.store.getSupervisorChain(turnTopicId);
  if (chainRowAfterTurn && chainRowAfterTurn.supervisor_state === "attention" && progressMade) {
    ctx.store.patchSupervisorChain(turnTopicId, {
      supervisorState: "ok",
      supervisorError: null,
    });
    ctx.store.addSupervisorDecision({
      sessionId,
      topicId: turnTopicId,
      chainId: chainRowAfterTurn.chain_id,
      mode: "status_clear",
      status: "normal",
      observations: ["attention cleared: progress resumed"],
      signals: [],
      model: "runtime",
      latencyMs: null,
      inputTokens: null,
      outputTokens: null,
    });
    broadcastSupervisorChanged(ctx, hub, sessionId, turnTopicId);
  }
  if (!ctx.config.agent.autoContinue) {
    return;
  }
  const currentChainId = ctx.store.getSupervisorChain(turnTopicId)?.chain_id ?? null;
  const taskSignals = collectChainTaskSignals(
    ctx.taskService.listTasks(sessionId).filter((task) => task.parent_topic_id === turnTopicId),
    currentChainId,
  );
  // No todos and nothing from the current chain to report: skip (no model call).
  if (progress.total === 0 && taskSignals.length === 0 && repeatedFailureSignals.length === 0) {
    return;
  }
  const elapsedMinutes = (Date.now() - chain.startedAt) / 60000;
  const maxMinutesReached =
    ctx.config.agent.autoContinueMaxMinutes > 0 &&
    elapsedMinutes >= ctx.config.agent.autoContinueMaxMinutes;
  const maxTurnsReached =
    chain.continuationTurns >= ctx.config.agent.autoContinueHardMaxTurns;
  if (maxMinutesReached || maxTurnsReached) {
    parkSupervisorChain({
      ctx,
      hub,
      sessionId,
      topicId: turnTopicId,
      observation: formatBudgetExhaustedObservation(
        maxMinutesReached ? "budget_minutes" : "budget_turns",
      ),
      model: "system",
    });
    autoContinueStopNotice(hub, "自动续跑已停止：达到安全上限", "Auto-continue stopped: safety limit reached");
    return;
  }
  if (errorText) {
    return;
  }
  await runSupervisorHealthCheck({
    ctx,
    hub,
    approvals,
    session: runtime.session,
    topic: turnTopic,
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
  lock.userStopped = true;
  const runtime = ctx.runtimes.get(sessionId);
  runtime?.abortActiveTurn(lock.topicId ?? undefined);
  if (lock.topicId) {
    const stopResult = stopSupervisorChainState({
      ctx,
      sessionId,
      topicId: lock.topicId,
    });
    if (stopResult.changed) {
      addStoppedByUserDecision({
        ctx,
        sessionId,
        topicId: lock.topicId,
        chainId: stopResult.chainId,
      });
      broadcastSupervisorChanged(ctx, hub, sessionId, lock.topicId);
    }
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
  const stopResult = stopSupervisorChainState({ ctx, sessionId, topicId });
  if (stopResult.changed) {
    addStoppedByUserDecision({
      ctx,
      sessionId,
      topicId,
      chainId: stopResult.chainId,
    });
    broadcastSupervisorChanged(ctx, hub, sessionId, topicId);
  }
  void ctx.logger.log("auto_continue", {
    session_id: sessionId,
    topic_id: topicId,
    action: "stopped",
    reason: "user_cancel",
  });
  hub.broadcast({ type: "autocontinue.cancelled", sessionId, topicId });
}

// handleMessageAbort needs the registry; wired once at server startup.
let approvalsHolder: ApprovalRegistry | null = null;
export function bindApprovals(approvals: ApprovalRegistry): void {
  approvalsHolder = approvals;
}

let supervisorWatchdogTimer: ReturnType<typeof setInterval> | null = null;
export async function runSupervisorWatchdogScan(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
  deps?: {
    nowMs?: () => number;
    runHealthCheck?: (input: Parameters<typeof runSupervisorHealthCheck>[0]) => Promise<void>;
    candidateKeys?: Iterable<string>;
    chainByKey?: (key: string) => AutoContinueChainState | null;
    hasQueuedUserMessage?: (sessionId: string) => boolean;
    hasPendingApproval?: (sessionId: string) => boolean;
    hasRunningOrQueuedTask?: (sessionId: string, topicId: string) => boolean;
  },
): Promise<void> {
  const candidateKeys = new Set<string>();
  if (deps?.candidateKeys) {
    for (const key of deps.candidateKeys) {
      candidateKeys.add(key);
    }
  } else {
    for (const key of autoContinueChains.keys()) {
      candidateKeys.add(key);
    }
    for (const key of supervisorLongCalls.keys()) {
      candidateKeys.add(key);
    }
    const activeTurns = activeTurnSnapshot();
    for (const turn of activeTurns) {
      if (turn.topicId) {
        candidateKeys.add(chainKey(turn.sessionId, turn.topicId));
      }
    }
    const taskRows = ctx.store.db
      .query(
        "SELECT DISTINCT session_id, parent_topic_id FROM tasks WHERE status IN ('queued','running')",
      )
      .all() as Array<{ session_id: string; parent_topic_id: string }>;
    for (const row of taskRows) {
      if (row.session_id && row.parent_topic_id) {
        candidateKeys.add(chainKey(row.session_id, row.parent_topic_id));
      }
    }
  }

  const runHealthCheck = deps?.runHealthCheck ?? runSupervisorHealthCheck;
  const now = deps?.nowMs ?? Date.now;
  const nowMs = now();
  const checks: Array<Promise<void>> = [];
  for (const key of candidateKeys) {
    let phase = "resolve";
    try {
      const [sessionId, topicId] = key.split(":");
      if (!sessionId || !topicId) {
        continue;
      }
      const session = ctx.store.getSession(sessionId);
      const topic = ctx.store.getTopic(topicId);
      if (!session || !topic) {
        continue;
      }
      const chain = deps?.chainByKey ? deps.chainByKey(key) : autoContinueChains.get(key) ?? null;
      const openTodoCount = currentOpenTodos(topic).length;
      const chainActive = !!chain && !chain.stoppedUntilUser;
      const turnRunning = isTopicTurnRunning(session.id, topic.id);
      const hasQueuedUserMessage = deps?.hasQueuedUserMessage
        ? deps.hasQueuedUserMessage(session.id)
        : hasQueuedUserSend(session.id);
      const hasPendingApproval = deps?.hasPendingApproval
        ? deps.hasPendingApproval(session.id)
        : hasPendingApprovalForSession(approvals, session.id);
      const hasRunningOrQueuedTask = deps?.hasRunningOrQueuedTask
        ? deps.hasRunningOrQueuedTask(session.id, topic.id)
        : hasQueuedOrRunningTaskForTopic(ctx, session.id, topic.id);
      const lastTaskActivityMs = getTaskLastActivityMs(ctx, session.id, topic.id);
      const lastActivityMs = Math.max(
        chainLastActivityAt.get(key) ?? chain?.startedAt ?? 0,
        lastTaskActivityMs ?? 0,
      );
      const chainIdleSeconds = Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000));
      const idleProgressAllowed =
        chainActive &&
        !turnRunning &&
        !hasQueuedUserMessage &&
        !hasPendingApproval &&
        !hasRunningOrQueuedTask &&
        openTodoCount > 0 &&
        chainIdleSeconds >= ctx.config.watchdog.chainIdleSeconds;
      const trigger: "watchdog_idle" | "patrol" =
        idleProgressAllowed ? "watchdog_idle" : "patrol";
      phase = "model";
      checks.push(
        runHealthCheck({
          ctx,
          hub,
          approvals,
          session,
          topic,
          chain,
          trigger,
          turnJustEnded: false,
          repeatedFailureSignals: [],
          taskAnomalySignals: [],
          idleProgressAllowed,
          nowMs,
          now,
        }).catch((error) => {
          void ctx.logger.log("supervisor_check_error", {
            session_id: session.id,
            topic_id: topic.id,
            phase: "model",
            message: error instanceof Error ? error.message : String(error),
          });
        }),
      );
    } catch (error) {
      const [sessionId, topicId] = key.split(":");
      if (!sessionId || !topicId) {
        continue;
      }
      void ctx.logger.log("supervisor_check_error", {
        session_id: sessionId,
        topic_id: topicId,
        phase,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await Promise.all(checks);
}

export function startSupervisorWatchdog(
  ctx: AppContext,
  hub: Hub,
  approvals: ApprovalRegistry,
): void {
  if (supervisorWatchdogTimer) {
    return;
  }
  supervisorWatchdogTimer = setInterval(() => {
    void runSupervisorWatchdogScan(ctx, hub, approvals);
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
