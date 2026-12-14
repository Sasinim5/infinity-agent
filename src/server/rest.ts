import { readFile, readdir, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import type { AppContext } from "../app/context";
import { maskApiKey } from "../auth/credentials";
import { redactSecrets, redactUnknown } from "../util/redact";
import { estimateTokens } from "../util/tokens";
import { startDeviceFlow, pollDeviceFlowOnce } from "../model/copilot";
import {
  getOAuthFlowStatus,
  serializeOAuthCredential,
  startOAuthFlow,
} from "../model/oauth";
import { CHATGPT_OAUTH_FLOW } from "../model/chatgpt";
import { GOOGLE_OAUTH_FLOW } from "../model/gemini";
import { getPresetModelSuggestions } from "../model/presets";
import { fetchProviderQuota, type ProviderQuota } from "../model/quota";
import {
  assertDataDirPaths,
  cancelPendingDataDirChange,
  clearFailedDataDirChange,
  inspectDataDirState,
  readFailedDataDirChange,
  readPendingDataDirChange,
  writePendingDataDirChange,
  type DataDirChangeAction,
} from "../storage/dataDirMigration";

/** In-memory quota cache (5 min) shared by /api/quotas; fingerprinted by the
    active keys so switching keys invalidates it automatically. */
const QUOTA_CACHE_MS = 5 * 60 * 1000;
let quotaCache: { at: number; fingerprint: string; quotas: ProviderQuota[] } | null = null;
import type { Hub } from "./hub";

/** In-flight GitHub Copilot device flows (flowId -> state). */
const copilotFlows = new Map<
  string,
  { deviceCode: string; interval: number; expiresAt: number; status: "pending" | "done" | "expired" | "denied" | "error" }
>();

/** In-flight OAuth PKCE flows (flowId -> provider metadata). */
const oauthFlowMeta = new Map<string, { providerId: string; label: string }>();

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function jsonError(message: string, status: number, code?: string): Response {
  return json({ error: message, ...(code ? { code } : {}) }, status);
}

function mcpServerSummaries(ctx: AppContext): Array<Record<string, unknown>> {
  return ctx.mcpManager.listStates().map((s) => ({
    name: s.name,
    transport: s.transport,
    status: s.status,
    toolCount: s.toolCount,
    tools: s.tools.map((t) => t.name),
    error: s.error,
    autoEnforce: s.autoEnforce,
    attachedProject: s.attachedProject,
  }));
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

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function dataDirPayload(ctx: AppContext): Promise<Record<string, unknown>> {
  const pending = await readPendingDataDirChange(ctx.configPath);
  const lastError = await readFailedDataDirChange(ctx.configPath);
  return {
    dataDir: ctx.dataDirAbs,
    configuredDataDir: ctx.config.dataDir,
    pending: pending ? { target: pending.target, action: pending.action } : null,
    lastError,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sessionSummaries(ctx: AppContext): Array<{
  id: string;
  name: string;
  cwd: string;
  topicCount: number;
  lastActiveAt: string;
  chainStatus: "running" | "advancing" | "attention" | "error" | null;
  chainAttentionCount: number;
}> {
  return ctx.store.listSessions().map((session) => {
    const topics = ctx.store.listTopics(session.id);
    let attentionCount = 0;
    let status: "running" | "advancing" | "attention" | "error" | null = null;
    const rank = (v: "running" | "advancing" | "attention" | "error" | null): number =>
      v === "error" ? 4 : v === "attention" ? 3 : v === "running" ? 2 : v === "advancing" ? 1 : 0;
    for (const topic of topics) {
      const chain = ctx.store.getSupervisorChain(topic.id);
      if (!chain) {
        continue;
      }
      const todos = ctx.topicService.getTopicTodos(topic.id);
      const open = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress").length;
      let topicStatus: "running" | "advancing" | "attention" | "error" | null = null;
      if (chain.supervisor_state === "error") {
        topicStatus = "error";
      } else if (chain.supervisor_state === "attention") {
        topicStatus = "attention";
        attentionCount += 1;
      } else if (open > 0 && chain.stopped_until_user !== 1) {
        topicStatus = "advancing";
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

/** Merge a patch into config.json on disk (preserves unknown keys). */
async function patchConfigFile(
  ctx: AppContext,
  mutate: (raw: Record<string, unknown>) => void,
): Promise<void> {
  const configPath = ctx.configPath;
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }
  mutate(raw);
  await writeFile(configPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}

function ensureObject(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  const created: Record<string, unknown> = {};
  raw[key] = created;
  return created;
}

function topicSummary(ctx: AppContext, topicId: string): Record<string, unknown> | null {
  const topic = ctx.store.getTopic(topicId);
  if (!topic) {
    return null;
  }
  return {
    id: topic.id,
    title: topic.title,
    sessionId: topic.session_id,
    updatedAt: topic.last_active_at,
    chainStatus: null,
  };
}

type ChainUiStatus = "running" | "advancing" | "attention" | "error" | null;

function computeTopicChainStatus(input: {
  ctx: AppContext;
  topicId: string;
  runningTurn: boolean;
}): ChainUiStatus {
  const { ctx, topicId, runningTurn } = input;
  const chain = ctx.store.getSupervisorChain(topicId);
  if (!chain) {
    return null;
  }
  const todos = ctx.topicService.getTopicTodos(topicId);
  const open = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress").length;
  const chainActive = open > 0 && chain.stopped_until_user !== 1;
  if (!chainActive && chain.supervisor_state !== "attention" && chain.supervisor_state !== "error") {
    return null;
  }
  if (chain.supervisor_state === "error") {
    return "error";
  }
  if (chain.supervisor_state === "attention") {
    return "attention";
  }
  if (runningTurn) {
    return "running";
  }
  return chainActive ? "advancing" : null;
}

function latestSupervisorOneLine(ctx: AppContext, topicId: string): string | null {
  const row = ctx.store.listSupervisorDecisions(topicId, 1)[0];
  if (!row) {
    return null;
  }
  try {
    const observations = JSON.parse(row.observations_json) as string[];
    const first = observations.find((item) => typeof item === "string" && item.trim());
    if (first) {
      return first.slice(0, 180);
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Pass 1 REST endpoints (PROTOCOL §2). Thin shells over ctx/store/services.
 * Returns null when the path is not an API route.
 */
export interface RestActivity {
  activeTurns: number;
  runningTasks: number;
  runningShells: number;
  activeTurnTopics?: Array<{ sessionId: string; topicId: string | null }>;
}

export async function handleRest(
  ctx: AppContext,
  hub: Hub,
  req: Request,
  url: URL,
  getActivity?: () => RestActivity,
): Promise<Response | null> {
  const path = url.pathname;
  const method = req.method;
  const activity = getActivity ? getActivity() : null;
  const runningTurnTopics = new Set(
    (activity?.activeTurnTopics ?? [])
      .filter((entry) => entry.topicId)
      .map((entry) => `${entry.sessionId}:${entry.topicId}`),
  );
  if (!path.startsWith("/api/")) {
    return null;
  }

  try {
    // ---- Filesystem browsing (workspace folder picker; local single-user server) ----
    if (path === "/api/fs/list" && method === "GET") {
      const requested = url.searchParams.get("path")?.trim() ?? "";
      const isWin = process.platform === "win32";
      if (!requested && isWin) {
        // no path on Windows → drive letter list
        const drives: Array<{ name: string; path: string }> = [];
        for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZAB") {
          const root = `${letter}:\\`;
          try {
            await readdir(root);
            drives.push({ name: root, path: root });
          } catch {
            // drive not present / not readable
          }
        }
        return json({ path: "", parent: null, sep: "\\", dirs: drives });
      }
      const abs = resolve(requested || homedir());
      let entries;
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch (error) {
        return jsonError(
          `cannot list ${abs}: ${error instanceof Error ? error.message : String(error)}`,
          400,
        );
      }
      const dirs = entries
        .filter((entry) => {
          try {
            return (
              entry.isDirectory() ||
              (entry.isSymbolicLink() && statSync(join(abs, entry.name)).isDirectory())
            );
          } catch {
            return false;
          }
        })
        .map((entry) => ({ name: entry.name, path: join(abs, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parentAbs = dirname(abs);
      // at a drive/filesystem root, parent of "C:\" is itself → signal drive list with ""
      const parent = parentAbs === abs ? (isWin ? "" : null) : parentAbs;
      return json({ path: abs, parent, sep: isWin ? "\\" : "/", dirs });
    }

    // ---- Sessions ----
    if (path === "/api/sessions" && method === "GET") {
      const sessions = sessionSummaries(ctx);
      return json(
        sessions.map((session) => {
          const topics = ctx.store.listTopics(session.id);
          const hasRunning = topics.some((topic) =>
            runningTurnTopics.has(`${session.id}:${topic.id}`),
          );
          const chainStatus: ChainUiStatus = hasRunning
            ? "running"
            : session.chainStatus;
          return {
            ...session,
            chainStatus,
          };
        }),
      );
    }
    if (path === "/api/patrol/summary" && method === "GET") {
      const workspaces = ctx.store.listSessions().map((session) => {
        const topics = ctx.store.listTopics(session.id)
          .map((topic) => {
            const status = computeTopicChainStatus({
              ctx,
              topicId: topic.id,
              runningTurn: runningTurnTopics.has(`${session.id}:${topic.id}`),
            });
            if (!status) {
              return null;
            }
            return {
              topicId: topic.id,
              topicTitle: topic.title,
              status,
              latestObservation: latestSupervisorOneLine(ctx, topic.id),
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        const rank = (v: ChainUiStatus): number =>
          v === "error" ? 4 : v === "attention" ? 3 : v === "running" ? 2 : v === "advancing" ? 1 : 0;
        const mostSevere = topics.reduce<ChainUiStatus>(
          (best, item) => (rank(item.status) > rank(best) ? item.status : best),
          null,
        );
        return {
          workspaceId: session.id,
          workspaceName: session.title,
          status: mostSevere,
          topics,
        };
      });
      const active = workspaces.filter((ws) => ws.topics.length > 0);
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
      return json({
        mostSevere,
        activeWorkspaceCount: active.length,
        attentionTopicCount,
        workspaces: active,
      });
    }
    if (path === "/api/ui-state" && method === "PUT") {
      const body = await readJsonBody(req);
      const currentSessionId =
        typeof body?.currentSessionId === "string"
          ? body.currentSessionId.trim()
          : body?.currentSessionId === null
            ? null
            : undefined;
      const viewTopicRaw =
        body?.viewTopic && typeof body.viewTopic === "object"
          ? (body.viewTopic as Record<string, unknown>)
          : null;
      const viewTopic =
        viewTopicRaw &&
        typeof viewTopicRaw.sessionId === "string" &&
        typeof viewTopicRaw.topicId === "string"
          ? { sessionId: viewTopicRaw.sessionId, topicId: viewTopicRaw.topicId }
          : null;
      await ctx.savePersistedUiState({
        ...(currentSessionId !== undefined ? { currentSessionId } : {}),
        ...(viewTopic ? { viewTopic } : {}),
      });
      return json({ ok: true, uiState: ctx.getPersistedUiState() });
    }
    if (path === "/api/sessions" && method === "POST") {
      const body = await readJsonBody(req);
      const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
      if (!cwd) {
        return jsonError("cwd is required", 400);
      }
      const title = typeof body?.title === "string" ? body.title : undefined;
      const session = ctx.store.createSession(resolve(ctx.startupCwd, cwd), title);
      hub.broadcast({ type: "sessions.changed" });
      return json(
        {
          id: session.id,
          name: session.title,
          cwd: session.cwd,
          topicCount: 0,
          lastActiveAt: session.last_active_at,
        },
        201,
      );
    }
    const sessionPatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionPatch && method === "PATCH") {
      const sessionId = sessionPatch[1];
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const session = ctx.store.getSession(sessionId);
      if (!session) {
        return jsonError("session not found", 404);
      }
      if (!name) {
        return jsonError("name is required", 400);
      }
      ctx.store.renameSession(sessionId, name);
      const runtime = ctx.runtimes.get(sessionId);
      const refreshed = ctx.store.getSession(sessionId);
      if (runtime && refreshed) {
        runtime.session = refreshed;
      }
      hub.broadcast({ type: "sessions.changed" });
      return json({ id: sessionId, name, cwd: session.cwd });
    }

    // ---- Topics ----
    const topicsOfSession = path.match(/^\/api\/sessions\/([^/]+)\/topics$/);
    if (topicsOfSession && method === "GET") {
      const sessionId = topicsOfSession[1];
      if (!ctx.store.getSession(sessionId)) {
        return jsonError("session not found", 404);
      }
      const taskTopicIds = new Set(
        (
          ctx.store.db
            .query("SELECT topic_id FROM tasks WHERE session_id = ?1")
            .all(sessionId) as Array<{ topic_id: string }>
        ).map((row) => row.topic_id),
      );
      return json(
        ctx.store.listTopics(sessionId).map((topic) => ({
          chainStatus: computeTopicChainStatus({
            ctx,
            topicId: topic.id,
            runningTurn: runningTurnTopics.has(`${sessionId}:${topic.id}`),
          }),
          supervisorNote: latestSupervisorOneLine(ctx, topic.id),
          id: topic.id,
          title: topic.title,
          messageCount: topic.message_count,
          updatedAt: topic.last_active_at,
          isTaskTopic: taskTopicIds.has(topic.id),
        })),
      );
    }
    if (topicsOfSession && method === "POST") {
      const sessionId = topicsOfSession[1];
      if (!ctx.store.getSession(sessionId)) {
        return jsonError("session not found", 404);
      }
      const body = await readJsonBody(req);
      const title =
        typeof body?.title === "string" && body.title.trim() ? body.title.trim() : "New topic";
      const topic = ctx.topicService.createTopic(sessionId, title, title);
      hub.broadcast({ type: "topics.changed", sessionId });
      return json(topicSummary(ctx, topic.id), 201);
    }
    const topicPatch = path.match(/^\/api\/topics\/([^/]+)$/);
    if (topicPatch && method === "DELETE") {
      const topicId = topicPatch[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const result = ctx.store.deleteTopic(topicId);
      if (!result.ok) {
        return jsonError(result.error ?? "cannot delete topic", 409);
      }
      hub.broadcast({ type: "topics.changed", sessionId: topic.session_id });
      return json({ deleted: topicId });
    }
    if (topicPatch && method === "PATCH") {
      const topicId = topicPatch[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const body = await readJsonBody(req);
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      if (!title) {
        return jsonError("title is required", 400);
      }
      ctx.store.renameTopicByUser(topicId, title);
      const runtime = ctx.runtimes.get(topic.session_id);
      if (runtime?.state.currentTopic?.id === topicId) {
        const refreshed = ctx.store.getTopic(topicId);
        if (refreshed) {
          runtime.state.currentTopic = refreshed;
        }
      }
      hub.broadcast({ type: "topics.changed", sessionId: topic.session_id });
      return json(topicSummary(ctx, topicId));
    }
    const topicMessages = path.match(/^\/api\/topics\/([^/]+)\/messages$/);
    if (topicMessages && method === "GET") {
      const topicId = topicMessages[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
      const before = Number(url.searchParams.get("before"));
      const rows = (
        Number.isInteger(before) && before > 0
          ? (ctx.store.db
              .query(
                "SELECT * FROM messages WHERE topic_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
              )
              .all(topicId, before, limit + 1) as Array<Record<string, unknown>>)
          : (ctx.store.db
              .query("SELECT * FROM messages WHERE topic_id = ?1 ORDER BY id DESC LIMIT ?2")
              .all(topicId, limit + 1) as Array<Record<string, unknown>>)
      ) as Array<{
        id: number;
        role: string;
        origin: "user" | "system";
        content: string;
        reasoning: string | null;
        created_at: string;
        token_estimate: number;
        compacted: number;
        meta_json: string | null;
      }>;
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).reverse();
      const messageIds = page.map((row) => row.id);
      const toolEventsByMessage = new Map<number, Array<Record<string, unknown>>>();
      if (messageIds.length > 0) {
        const placeholders = messageIds.map(() => "?").join(",");
        const events = ctx.store.db
          .query(
            `SELECT user_message_id, step, tool_name, is_error, arguments, result FROM tool_events
             WHERE topic_id = ?1 AND user_message_id IN (${placeholders}) ORDER BY id ASC`,
          )
          .all(topicId, ...messageIds) as Array<{
          user_message_id: number | null;
          step: number;
          tool_name: string;
          is_error: number;
          arguments: string;
          result: string;
        }>;
        for (const event of events) {
          if (event.user_message_id === null) {
            continue;
          }
          const list = toolEventsByMessage.get(event.user_message_id) ?? [];
          list.push({
            step: event.step,
            tool: event.tool_name,
            ok: event.is_error === 0,
            // History cards were bare (name + ✓ only) because these fields were
            // never selected — carry truncated/redacted copies for expansion.
            args: redactSecrets((event.arguments ?? "").replace(/\s+/g, " ").trim()).slice(0, 400),
            resultPreview: redactSecrets(event.result ?? "").slice(0, 800),
          });
          toolEventsByMessage.set(event.user_message_id, list);
        }
      }
      const routeByMessage = new Map<number, Record<string, unknown>>();
      for (const row of page) {
        const decision = ctx.store.db
          .query(
            "SELECT id, method, chosen_topic_id, action, corrected_to_topic_id FROM route_decisions WHERE message_id = ?1 ORDER BY id DESC LIMIT 1",
          )
          .get(row.id) as
          | {
              id: number;
              method: string;
              chosen_topic_id: string | null;
              action: string;
              corrected_to_topic_id: string | null;
            }
          | null;
        if (decision) {
          routeByMessage.set(row.id, {
            routeDecisionId: decision.id,
            via: decision.method,
            action: decision.action,
            topicId: decision.chosen_topic_id,
            correctedToTopicId: decision.corrected_to_topic_id,
          });
        }
      }
      return json({
        messages: page.map((row) => ({
          id: row.id,
          role: row.role,
          origin: row.origin ?? "user",
          content: row.content,
          reasoning: row.reasoning,
          createdAt: row.created_at,
          tokenEstimate: row.token_estimate,
          compacted: row.compacted === 1,
          meta: parseMessageMeta(row.meta_json),
          toolEvents: toolEventsByMessage.get(row.id) ?? [],
          route: routeByMessage.get(row.id) ?? null,
        })),
        hasMore,
      });
    }
    const topicCompact = path.match(/^\/api\/topics\/([^/]+)\/compact$/);
    if (topicCompact && method === "POST") {
      const topicId = topicCompact[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      // Record the compaction as a SYSTEM TASK (collapsible system/tasks group
      // + tasks panel): a durable, openable trail instead of a transient toast.
      // Program-driven status transitions — no model loop, so the scheduler
      // never picks it up (it only runs 'queued' rows).
      const sessionId = topic.session_id;
      const sysTopic = ctx.store.createTopic(sessionId, `系统 · 压缩「${topic.title}」`);
      const startTs = new Date().toISOString();
      ctx.store.db
        .query(
          `INSERT INTO tasks(session_id, parent_topic_id, topic_id, prompt, status, result, model_spec, model_name, created_at, updated_at)
           VALUES(?1, ?1, ?2, ?3, 'running', NULL, 'system', 'system', ?4, ?4)`,
        )
        .run(sessionId, sysTopic.id, `[system:compact] 压缩话题「${topic.title}」的历史消息`, startTs);
      const sysTaskId = (ctx.store.db.query("SELECT last_insert_rowid() as id").get() as { id: number }).id;
      ctx.taskService.onTaskEvent?.({ sessionId, taskId: sysTaskId, state: "running" });
      hub.broadcast({ type: "topics.changed", sessionId });
      void ctx.topicService
        .compactNow(topicId)
        .then(async (result) => {
          const outcomeText = result.ok
            ? `压缩完成：${result.compactedMessages} 条消息${result.factsExtracted > 0 ? `，提取 ${result.factsExtracted} 条记忆` : ""}`
            : `未执行压缩：${result.reason ?? "unknown"}`;
          await ctx.logger.log("compaction", {
            session_id: sessionId,
            topic_id: topicId,
            ok: result.ok,
            reason: result.reason ?? null,
            compacted_messages: result.compactedMessages,
            facts_extracted: result.factsExtracted,
            system_task_id: sysTaskId,
          });
          // Write the outcome into the system task + its topic (durable record).
          ctx.store.db
            .query("UPDATE tasks SET status = ?1, result = ?2, updated_at = ?3 WHERE id = ?4")
            .run(result.ok ? "done" : "failed", outcomeText, new Date().toISOString(), sysTaskId);
          ctx.store.addMessage({
            sessionId,
            topicId: sysTopic.id,
            role: "assistant",
            content: outcomeText,
            tokenEstimate: estimateTokens(outcomeText),
          });
          ctx.taskService.onTaskEvent?.({
            sessionId,
            taskId: sysTaskId,
            state: result.ok ? "done" : "failed",
          });
          hub.broadcast({
            type: "toast",
            level: result.ok ? "info" : "warn",
            text: `${outcomeText}（已记入系统话题）`,
          });
          const runtime = ctx.runtimes.get(sessionId);
          if (runtime?.state.currentTopic?.id === topicId) {
            const refreshed = ctx.store.getTopic(topicId);
            if (refreshed) {
              runtime.state.currentTopic = refreshed;
            }
            if (result.ok && result.factsExtracted > 0) {
              runtime.state.coreMemoryTopicId = null;
            }
          }
          hub.broadcast({ type: "topics.changed", sessionId });
          if (result.ok) {
            hub.broadcast({ type: "memory.changed", sessionId });
          }
        })
        .catch(() => {});
      return json({ accepted: true }, 202);
    }
    const topicTodos = path.match(/^\/api\/topics\/([^/]+)\/todos$/);
    if (topicTodos && method === "GET") {
      const topicId = topicTodos[1];
      if (!ctx.store.getTopic(topicId)) {
        return jsonError("topic not found", 404);
      }
      return json({ todos: ctx.topicService.getTopicTodos(topicId) });
    }
    if (topicTodos && method === "PUT") {
      const topicId = topicTodos[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const body = await readJsonBody(req);
      const todos = Array.isArray(body?.todos) ? body.todos : null;
      if (!todos) {
        return jsonError("todos must be an array", 400);
      }
      let blockedMissingReason = false;
      const cleaned = todos
        .filter(
          (item): item is { content: string; status: "pending" | "in_progress" | "done" | "blocked"; blocker?: string } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as Record<string, unknown>).content === "string" &&
            ["pending", "in_progress", "done", "blocked"].includes(
              String((item as Record<string, unknown>).status),
            ),
        )
        .map((item) => {
          const blocker = typeof item.blocker === "string" ? item.blocker.trim() : "";
          if (item.status === "blocked" && (!item.blocker || !item.blocker.trim())) {
            blockedMissingReason = true;
          }
          return {
            content: item.content,
            status: item.status,
            ...(item.status === "blocked" ? { blocker } : {}),
          };
        });
      if (blockedMissingReason) {
        return jsonError("blocked todo items require blocker", 400);
      }
      ctx.topicService.setTopicTodos(topicId, cleaned);
      hub.broadcast({ type: "topics.changed", sessionId: topic.session_id });
      return json({ todos: ctx.topicService.getTopicTodos(topicId) });
    }
    const topicPendingItems = path.match(/^\/api\/topics\/([^/]+)\/pending-items$/);
    if (topicPendingItems && method === "GET") {
      const topicId = topicPendingItems[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const items = ctx.store.listOpenUserPendingItems(topicId, 100);
      return json({ items, openCount: items.length });
    }
    const resolvePendingItem = path.match(/^\/api\/pending-items\/(\d+)\/resolve$/);
    if (resolvePendingItem && method === "POST") {
      const id = Number(resolvePendingItem[1]);
      if (!Number.isInteger(id) || id <= 0) {
        return jsonError("invalid id", 400);
      }
      const resolved = ctx.store.resolveUserPendingItem(id);
      if (!resolved.ok || !resolved.topicId || !resolved.sessionId) {
        return jsonError("pending item not found", 404);
      }
      const openCount = ctx.store.countOpenUserPendingItems(resolved.topicId);
      hub.broadcast({
        type: "pending.changed",
        sessionId: resolved.sessionId,
        topicId: resolved.topicId,
        openCount,
      });
      return json({ ok: true, sessionId: resolved.sessionId, topicId: resolved.topicId, openCount });
    }
    const topicSupervisor = path.match(/^\/api\/topics\/([^/]+)\/supervisor$/);
    if (topicSupervisor && method === "GET") {
      const topicId = topicSupervisor[1];
      const topic = ctx.store.getTopic(topicId);
      if (!topic) {
        return jsonError("topic not found", 404);
      }
      const chain = ctx.store.getSupervisorChain(topicId);
      const todos = ctx.topicService.getTopicTodos(topicId);
      const done = todos.filter((t) => t.status === "done" || t.status === "blocked").length;
      const decisions = ctx.store.listSupervisorDecisions(topicId, 50).map((row) => ({
        id: row.id,
        mode: row.mode,
        status: row.status,
        observations: (() => {
          try {
            return JSON.parse(row.observations_json) as string[];
          } catch {
            return [];
          }
        })(),
        signals: (() => {
          try {
            return JSON.parse(row.signals_json) as string[];
          } catch {
            return [];
          }
        })(),
        model: row.model,
        latencyMs: row.latency_ms,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        createdAt: row.created_at,
      }));
      const tasks = ctx.taskService
        .listTasks(topic.session_id)
        .filter((task) => task.parent_topic_id === topicId)
        .map((task) => ({
          id: task.id,
          status: task.status,
          revisionCount: task.revision_count,
          updatedAt: task.updated_at,
        }));
      return json({
        chain: chain
          ? {
              chainId: chain.chain_id,
              goal: chain.goal_text,
              amendments: (() => {
                try {
                  return JSON.parse(chain.amendments_json) as string[];
                } catch {
                  return [];
                }
              })(),
              startedAt: chain.started_at,
              updatedAt: chain.updated_at,
              stoppedUntilUser: chain.stopped_until_user === 1,
              continuationTurns: chain.continuation_turns,
              supervisorState: chain.supervisor_state,
              supervisorError: chain.supervisor_error,
              chainStatus: computeTopicChainStatus({
                ctx,
                topicId,
                runningTurn: runningTurnTopics.has(`${topic.session_id}:${topicId}`),
              }),
              latestObservation: latestSupervisorOneLine(ctx, topicId),
            }
          : null,
        progress: {
          total: todos.length,
          done,
          open: todos.filter((t) => t.status === "pending" || t.status === "in_progress").length,
        },
        tasks,
        decisions,
      });
    }

    // ---- Provider quotas ----
    if (path === "/api/quotas" && method === "GET") {
      const now = Date.now();
      const force = url.searchParams.get("refresh") === "1";
      // Resolve keys first: the cache is fingerprinted by the active keys so a
      // key switch (same provider, different key) never serves stale numbers.
      const providers = ctx.getProviderState();
      const jobs: Array<{ id: string; job: Promise<ProviderQuota | null> }> = [];
      const fpParts: string[] = [];
      for (const id of ctx.providerIdsSorted()) {
        const provider = providers[id];
        if (!provider || provider.local) continue;
        const key = ctx.credentials.resolveApiKey(
          id,
          provider.apiKeyEnv,
          provider.catalogApiKeyEnvs ?? [],
        ).apiKey;
        if (!key) continue;
        fpParts.push(`${id}:${createHash("sha256").update(key).digest("hex").slice(0, 10)}`);
        jobs.push({ id, job: fetchProviderQuota(id, key, ctx.config.search.proxyURL) });
      }
      const fingerprint = fpParts.join("|");
      if (force || !quotaCache || quotaCache.fingerprint !== fingerprint || now - quotaCache.at > QUOTA_CACHE_MS) {
        const settled = await Promise.allSettled(jobs.map((j) => j.job));
        const quotas = settled
          .filter((r): r is PromiseFulfilledResult<ProviderQuota | null> => r.status === "fulfilled")
          .map((r) => r.value)
          .filter((q): q is ProviderQuota => q !== null);
        quotaCache = { at: now, fingerprint, quotas };
      }
      return json({ quotas: quotaCache.quotas, fetchedAt: new Date(quotaCache.at).toISOString() });
    }
    // ---- Models / providers / keys ----
    if (path === "/api/models" && method === "GET") {
      const { options } = ctx.listModelOptions();
      const groups = new Map<string, { provider: string; keyStatus: string; models: unknown[] }>();
      for (const option of options) {
        const group = groups.get(option.provider) ?? {
          provider: option.provider,
          keyStatus: ctx.providerKeyStatus(option.provider).status,
          models: [],
        };
        (group.models as unknown[]).push({
          model: option.model,
          displayName: option.displayName ?? null,
          current: option.current,
          local: option.local,
          contextWindow: option.contextWindow ?? null,
        });
        groups.set(option.provider, group);
      }
      return json({
        main: ctx.currentMainModel,
        aux: ctx.config.models.aux ? `${ctx.config.models.aux.provider}/${ctx.config.models.aux.model}` : null,
        groups: [...groups.values()],
      });
    }
    if (path === "/api/model/switch" && method === "POST") {
      const body = await readJsonBody(req);
      const spec = typeof body?.spec === "string" ? body.spec.trim() : "";
      if (!spec) {
        return jsonError("spec is required", 400);
      }
      const result = ctx.switchMainModel(spec);
      if (result.startsWith("Model switch failed") || result.startsWith("Usage")) {
        return jsonError(result, 400);
      }
      hub.broadcast({ type: "config.changed", keys: ["mainModel"] });
      return json({ main: ctx.currentMainModel, message: result });
    }
    if (path === "/api/keys" && method === "GET") {
      const providers = ctx.getProviderState();
      return json(
        ctx.providerIdsSorted().map((id) => {
          const status = ctx.providerKeyStatus(id);
          return {
            provider: id,
            source: status.status === "none" ? "missing" : status.status,
            ...(status.savedMasked ? { masked: status.savedMasked } : {}),
            baseURL: providers[id]?.baseURL ?? null,
            ...(status.envName ? { envName: status.envName } : {}),
            keys: ctx.credentials.listKeys(id),
          };
        }),
      );
    }
    // ---- GitHub Copilot OAuth Device Flow ----
    if (path === "/api/providers/github-copilot/device-flow" && method === "POST") {
      try {
        const flow = await startDeviceFlow(ctx.config.search.proxyURL);
        const flowId = randomBytes(6).toString("hex");
        copilotFlows.set(flowId, {
          deviceCode: flow.deviceCode,
          interval: flow.interval,
          expiresAt: Date.now() + flow.expiresIn * 1000,
          status: "pending",
        });
        return json({
          flowId,
          userCode: flow.userCode,
          verificationUri: flow.verificationUri,
          expiresIn: flow.expiresIn,
          interval: flow.interval,
        });
      } catch (error) {
        return jsonError(`device flow failed: ${error instanceof Error ? error.message : String(error)}`, 502);
      }
    }
    const copilotFlow = path.match(/^\/api\/providers\/github-copilot\/device-flow\/([a-f0-9]+)$/);
    if (copilotFlow && method === "GET") {
      const flowId = copilotFlow[1];
      const flow = copilotFlows.get(flowId);
      if (!flow) {
        return jsonError("flow not found", 404);
      }
      if (Date.now() > flow.expiresAt) {
        copilotFlows.delete(flowId);
        return json({ status: "expired" });
      }
      if (flow.status !== "pending") {
        return json({ status: flow.status });
      }
      const result = await pollDeviceFlowOnce(flow.deviceCode, ctx.config.search.proxyURL);
      if (result.status === "done") {
        await ctx.credentials.addKey("github-copilot", result.oauthToken, "GitHub OAuth");
        copilotFlows.delete(flowId);
        hub.broadcast({ type: "config.changed", keys: ["keys"] });
        void ctx.refreshCopilotModels("login").then(() => {
          hub.broadcast({ type: "config.changed", keys: ["models"] });
        });
        return json({ status: "done", keys: ctx.credentials.listKeys("github-copilot") });
      }
      if (result.status !== "pending") {
        copilotFlows.delete(flowId);
        return json({ status: result.status, ...(result.status === "error" ? { message: result.message } : {}) });
      }
      return json({ status: "pending" });
    }
    // ---- OAuth PKCE browser flows (ChatGPT / Google Gemini) ----
    const oauthStart = path.match(/^\/api\/providers\/(chatgpt|google)\/oauth-flow$/);
    if (oauthStart && method === "POST") {
      const providerId = oauthStart[1];
      const base = providerId === "chatgpt" ? CHATGPT_OAUTH_FLOW : GOOGLE_OAUTH_FLOW;
      const label = providerId === "chatgpt" ? "ChatGPT OAuth" : "Google OAuth";
      try {
        const { flowId, authUrl } = await startOAuthFlow({
          ...base,
          proxyURL: ctx.config.search.proxyURL,
        });
        oauthFlowMeta.set(flowId, { providerId, label });
        return json({ flowId, authUrl });
      } catch (error) {
        return jsonError(`oauth flow failed: ${error instanceof Error ? error.message : String(error)}`, 502);
      }
    }
    const oauthPoll = path.match(/^\/api\/providers\/(chatgpt|google)\/oauth-flow\/([a-f0-9]+)$/);
    if (oauthPoll && method === "GET") {
      const providerId = oauthPoll[1];
      const flowId = oauthPoll[2];
      const status = getOAuthFlowStatus(flowId);
      if (status.status === "done") {
        const meta = oauthFlowMeta.get(flowId);
        oauthFlowMeta.delete(flowId);
        await ctx.credentials.addKey(
          providerId,
          serializeOAuthCredential(status.credential),
          meta?.label ?? "OAuth",
        );
        hub.broadcast({ type: "config.changed", keys: ["keys"] });
        return json({ status: "done", keys: ctx.credentials.listKeys(providerId) });
      }
      if (status.status === "error") {
        oauthFlowMeta.delete(flowId);
        return json({ status: "error", message: status.message });
      }
      return json({ status: "pending" });
    }
    // ---- Multi-key pool management ----
    const keysAdd = path.match(/^\/api\/providers\/([^/]+)\/keys$/);
    if (keysAdd && method === "POST") {
      const providerId = keysAdd[1];
      if (!ctx.getProviderState()[providerId]) {
        return jsonError("unknown provider", 404);
      }
      const body = await readJsonBody(req);
      const key = typeof body?.key === "string" ? body.key.trim() : "";
      if (!key) {
        return jsonError("key is required", 400);
      }
      const label = typeof body?.label === "string" ? body.label.trim() : undefined;
      const result = (await ctx.agentConfigAddKey({
        providerId,
        key,
        ...(label ? { label } : {}),
      })) as { id: string; keys: unknown[] };
      return json({ id: result.id, keys: result.keys });
    }
    const keysRotate = path.match(/^\/api\/providers\/([^/]+)\/keys\/rotate$/);
    if (keysRotate && method === "POST") {
      const providerId = keysRotate[1];
      const next = await ctx.credentials.rotateActiveKey(providerId);
      if (!next) {
        return jsonError("no keys for provider", 404);
      }
      let rebuildError: string | null = null;
      if (ctx.mainSelection.provider === providerId) {
        rebuildError = ctx.rebuildMainModel();
      }
      // Key = subscription: switching keys also restores the model last used
      // with that key (recorded on every model switch).
      let modelSwitched: string | null = null;
      if (next.lastModel && next.lastModel !== ctx.currentMainModel) {
        const result = ctx.switchMainModel(next.lastModel);
        if (!result.startsWith("Model switch failed")) {
          modelSwitched = ctx.currentMainModel;
        }
      }
      hub.broadcast({ type: "config.changed", keys: ["keys", "mainModel"] });
      return json({
        active: next,
        keys: ctx.credentials.listKeys(providerId),
        ...(modelSwitched ? { model: modelSwitched } : {}),
        ...(rebuildError ? { rebuildError } : {}),
      });
    }
    const keyActivate = path.match(/^\/api\/providers\/([^/]+)\/keys\/([^/]+)\/activate$/);
    if (keyActivate && method === "POST") {
      const providerId = keyActivate[1];
      const keyId = keyActivate[2];
      const ok = await ctx.credentials.setActiveKey(providerId, keyId);
      if (!ok) {
        return jsonError("key not found", 404);
      }
      if (ctx.mainSelection.provider === providerId) {
        ctx.rebuildMainModel();
      }
      // Subscription switch semantics: restore the key's last-used model, or
      // fall back to the provider's default model when it has none yet.
      let modelSwitched: string | null = null;
      const lastModel = ctx.credentials.getKeyLastModel(providerId, keyId);
      const target =
        lastModel ??
        (ctx.mainSelection.provider !== providerId
          ? (getPresetModelSuggestions(providerId)[0] ?? null)
          : null);
      if (target && target !== ctx.currentMainModel) {
        const spec = target.includes("/") ? target : `${providerId}/${target}`;
        const result = ctx.switchMainModel(spec);
        if (!result.startsWith("Model switch failed")) {
          modelSwitched = ctx.currentMainModel;
        }
      }
      hub.broadcast({ type: "config.changed", keys: ["keys", "mainModel"] });
      return json({ ok: true, keys: ctx.credentials.listKeys(providerId), ...(modelSwitched ? { model: modelSwitched } : {}) });
    }
    const keyDelete = path.match(/^\/api\/providers\/([^/]+)\/keys\/([^/]+)$/);
    if (keyDelete && method === "DELETE") {
      const providerId = keyDelete[1];
      const keyId = keyDelete[2];
      const removed = await ctx.credentials.removeKey(providerId, keyId);
      if (!removed) {
        return jsonError("key not found", 404);
      }
      if (ctx.mainSelection.provider === providerId) {
        ctx.rebuildMainModel();
      }
      hub.broadcast({ type: "config.changed", keys: ["keys"] });
      return json({ removed: true, keys: ctx.credentials.listKeys(providerId) });
    }
    const providerKey = path.match(/^\/api\/providers\/([^/]+)\/key$/);
    if (providerKey && method === "PUT") {
      const providerId = providerKey[1];
      const provider = ctx.getProviderState()[providerId];
      if (!provider) {
        return jsonError("unknown provider", 404);
      }
      if (provider.local) {
        return jsonError(`${providerId} does not require an API key`, 400);
      }
      const body = await readJsonBody(req);
      const key = typeof body?.key === "string" ? body.key.trim() : "";
      if (!key) {
        return jsonError("key is required", 400);
      }
      await ctx.credentials.save(providerId, key);
      if (ctx.mainSelection.provider === providerId) {
        const rebuildError = ctx.rebuildMainModel();
        if (rebuildError) {
          return jsonError(`key saved but model rebuild failed: ${rebuildError}`, 500);
        }
      }
      hub.broadcast({ type: "config.changed", keys: ["keys"] });
      return json({ masked: maskApiKey(key) });
    }
    if (providerKey && method === "DELETE") {
      const providerId = providerKey[1];
      const removed = await ctx.credentials.remove(providerId);
      if (ctx.mainSelection.provider === providerId) {
        const rebuildError = ctx.rebuildMainModel();
        if (rebuildError) {
          return jsonError(`key removed but model rebuild failed: ${rebuildError}`, 500);
        }
      }
      hub.broadcast({ type: "config.changed", keys: ["keys"] });
      return json({ removed });
    }
    const providerPatch = path.match(/^\/api\/providers\/([^/]+)$/);
    if (providerPatch && method === "PUT") {
      const providerId = providerPatch[1];
      const provider = ctx.getProviderState()[providerId];
      if (!provider) {
        return jsonError("unknown provider", 404);
      }
      const body = await readJsonBody(req);
      const baseURL = typeof body?.baseURL === "string" ? body.baseURL.trim() : "";
      if (!baseURL) {
        return jsonError("baseURL is required", 400);
      }
      if (ctx.config.providers[providerId]) {
        ctx.config.providers[providerId].baseURL = baseURL;
      } else {
        ctx.config.providers[providerId] = {
          type: provider.type,
          baseURL,
          apiKeyEnv: provider.apiKeyEnv,
          headers: provider.headers ?? {},
          models: {},
        };
      }
      await patchConfigFile(ctx, (raw) => {
        const providers = ensureObject(raw, "providers");
        const entry = ensureObject(providers, providerId);
        entry.type = ctx.config.providers[providerId].type;
        entry.baseURL = baseURL;
        entry.apiKeyEnv = ctx.config.providers[providerId].apiKeyEnv;
      });
      if (ctx.mainSelection.provider === providerId) {
        ctx.rebuildMainModel();
      }
      hub.broadcast({ type: "config.changed", keys: ["providers"] });
      return json({ provider: providerId, baseURL });
    }
    if (path === "/api/config/models" && method === "GET") {
      return json({
        main: ctx.currentMainModel,
        aux:
          ctx.config.models.aux?.provider && ctx.config.models.aux?.model
            ? `${ctx.config.models.aux.provider}/${ctx.config.models.aux.model}`
            : null,
      });
    }
    if (path === "/api/config/models" && method === "PUT") {
      const body = await readJsonBody(req);
      const main = typeof body?.main === "string" ? body.main.trim() : "";
      const aux = typeof body?.aux === "string" ? body.aux.trim() : null;
      if (main) {
        const result = ctx.switchMainModel(main);
        if (result.startsWith("Model switch failed") || result.startsWith("Usage")) {
          return jsonError(result, 400);
        }
      }
      // Only touch aux when the caller EXPLICITLY provides it. The old code
      // defaulted aux to the current main model on every PUT — so a main-model
      // switch silently overwrote the user's aux selection (which is why your
      // aux choice kept reverting after restarts/switches).
      if (aux) {
        const [auxProvider, auxModel] = aux.split("/");
        if (auxProvider && auxModel) {
          ctx.config.models.aux = { provider: auxProvider, model: auxModel };
          await patchConfigFile(ctx, (raw) => {
            const models = ensureObject(raw, "models");
            const auxEntry = ensureObject(models, "aux");
            auxEntry.provider = auxProvider;
            auxEntry.model = auxModel;
          });
        }
      } else if (body && Object.prototype.hasOwnProperty.call(body, "aux")) {
        // Explicit aux:null = "same as main": CLEAR the aux entry so it follows
        // the main model (previously null was ignored and a stale explicit aux
        // entry survived forever, which is why 'same as main' never saved).
        delete ctx.config.models.aux;
        await patchConfigFile(ctx, (raw) => {
          const models = ensureObject(raw, "models");
          delete models.aux;
        });
      }
      hub.broadcast({ type: "config.changed", keys: ["models"] });
      return json({
        main: ctx.currentMainModel,
        aux: ctx.config.models.aux ? `${ctx.config.models.aux.provider}/${ctx.config.models.aux.model}` : null,
        note: aux ? "aux model change takes effect after restart" : undefined,
      });
    }
    if (path === "/api/catalog/refresh" && method === "POST") {
      const message = await ctx.refreshCatalog(true);
      hub.broadcast({ type: "config.changed", keys: ["catalog"] });
      return json({ message });
    }
    if (path === "/api/catalog/status" && method === "GET") {
      const snapshot = ctx.getCatalogSnapshot();
      return json({
        enabled: ctx.config.catalog.enabled,
        loaded: snapshot !== null,
        providers: snapshot ? Object.keys(snapshot.providers).length : 0,
        fetchedAt: snapshot?.fetchedAt ?? null,
      });
    }

    // ---- Panels ----
    if (path === "/api/memory" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      const session = ctx.store.getSession(sessionId);
      if (!session) {
        return jsonError("session not found", 404);
      }
      const runtime = ctx.runtimes.get(sessionId);
      const topicId =
        url.searchParams.get("topicId") ??
        runtime?.state.currentTopic?.id ??
        ctx.store.getMostRecentTopic(sessionId)?.id ??
        "";
      const query = url.searchParams.get("query") ?? undefined;
      const facts = ctx.memoryService
        .listFacts(topicId, session.cwd, query, 50)
        .map((fact) => ({ ...fact, content: redactSecrets(fact.content) }));
      const chunks = ctx.memoryService
        .listRecentChunks(session.cwd, 20)
        .map((chunk) => ({ ...chunk, preview: redactSecrets(chunk.preview) }));
      return json({ facts, chunks });
    }
    const memoryConfirm = path.match(/^\/api\/memory\/(\d+)\/confirm$/);
    if (memoryConfirm && method === "POST") {
      const id = Number(memoryConfirm[1]);
      ctx.memoryService.confirmFact(id);
      hub.broadcast({
        type: "memory.changed",
        sessionId: url.searchParams.get("sessionId") ?? ctx.initialSession.id,
      });
      return json({ confirmed: id });
    }
    const memoryDelete = path.match(/^\/api\/memory\/(\d+)$/);
    if (memoryDelete && method === "DELETE") {
      const id = Number(memoryDelete[1]);
      ctx.memoryService.forgetFact(id);
      hub.broadcast({
        type: "memory.changed",
        sessionId: url.searchParams.get("sessionId") ?? ctx.initialSession.id,
      });
      return json({ forgotten: id });
    }
    if (path === "/api/kb/tree" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      const kbService = ctx.resolveKbService(sessionId);
      return json({ domains: kbService.listDomains() });
    }
    if (path === "/api/kb/suggestions" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      return json({ suggestions: ctx.resolveKbService(sessionId).listSuggestions() });
    }
    const kbSuggestion = path.match(/^\/api\/kb\/suggestions\/(\d+)\/(accept|dismiss)$/);
    if (kbSuggestion && method === "POST") {
      const id = Number(kbSuggestion[1]);
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      const kbService = ctx.resolveKbService(sessionId);
      if (kbSuggestion[2] === "dismiss") {
        const existing = ctx.store.db
          .query("SELECT build_task_id, build_state FROM kb_domains WHERE id = ?1")
          .get(id) as { build_task_id: number | null; build_state: string } | null;
        if (!kbService.dismissSuggestion(id)) {
          return jsonError("suggestion not found", 404);
        }
        // Dismissing a building domain also cancels its build task.
        if (existing?.build_state === "building" && existing.build_task_id) {
          ctx.taskService.cancelTask(existing.build_task_id, sessionId);
        }
        hub.broadcast({ type: "kb.changed", sessionId });
        return json({ ok: true });
      }
      const domain = kbService.getSuggestion(id);
      if (!domain) {
        return jsonError("suggestion not found or already handled", 404);
      }
      const session = ctx.store.getSession(sessionId) ?? ctx.initialSession;
      // Standalone: the build task's own topic is its parent — execution and
      // the auto-verify turn stay out of the user's active conversation.
      const taskId = ctx.taskService.createStandaloneTask(
        session.id,
        kbService.buildDomainContract(domain),
      );
      kbService.markSuggestionBuilding(id, taskId);
      hub.broadcast({ type: "kb.changed", sessionId });
      return json({ ok: true, taskId });
    }
    const kbNode = path.match(/^\/api\/kb\/node\/(\d+)$/);
    if (kbNode && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      const kbService = ctx.resolveKbService(sessionId);
      return json({ id: Number(kbNode[1]), content: redactSecrets(kbService.readNode(Number(kbNode[1]))) });
    }
    if (path === "/api/tasks" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      if (!ctx.store.getSession(sessionId)) {
        return jsonError("session not found", 404);
      }
      return json({
        tasks: ctx.taskService.listTasks(sessionId).map((task) => ({
          id: task.id,
          status: task.status,
          topicId: task.topic_id,
          parentTopicId: task.parent_topic_id,
          prompt: redactSecrets(task.prompt.slice(0, 300)),
          result: task.result ? redactSecrets(task.result.slice(0, 500)) : null,
          modelSpec: task.model_spec,
          modelName: task.model_name,
          createdAt: task.created_at,
          updatedAt: task.updated_at,
        })),
      });
    }
    if (path === "/api/config/tasks-models" && method === "GET") {
      return json({
        models: ctx.config.tasks.models,
        resolved: ctx.getSubagentModels(),
      });
    }
    if (path === "/api/config/tasks-models" && method === "PUT") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body?.models)) {
        return jsonError("models must be an array of {provider, model, hint?}", 400);
      }
      const models = (body.models as unknown[])
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        .map((e) => ({
          provider: typeof e.provider === "string" ? e.provider : "",
          model: typeof e.model === "string" ? e.model : "",
          hint: typeof e.hint === "string" && e.hint.trim() ? e.hint.trim() : undefined,
        }))
        .filter((e) => e.provider.length > 0 && e.model.length > 0);
      ctx.config.tasks.models = models;
      await patchConfigFile(ctx, (raw) => {
        const tasks = ensureObject(raw, "tasks");
        tasks.models = models;
      });
      hub.broadcast({ type: "config.changed", keys: ["tasksModels"] });
      return json({ models: ctx.config.tasks.models, resolved: ctx.getSubagentModels() });
    }
    if (path === "/api/rules" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      const session = ctx.store.getSession(sessionId);
      if (!session) {
        return jsonError("session not found", 404);
      }
      const runtime = await ctx.getOrCreateRuntime(session);
      const rules = runtime.loadedRules;
      return json({
        enabled: rules.enabled,
        files: rules.files.map((file) => ({
          path: file.path,
          tokenEstimate: file.tokenEstimate,
        })),
        truncatedCount: rules.truncatedCount,
        truncatedTokenEstimate: rules.truncatedTokenEstimate,
        maxTokens: rules.maxTokens,
      });
    }
    if (path === "/api/config" && method === "GET") {
      return json(redactUnknown(ctx.config));
    }
    if (path === "/api/config/data-dir" && method === "GET") {
      return json(await dataDirPayload(ctx));
    }
    if (path === "/api/config/data-dir/inspect" && method === "POST") {
      const body = await readJsonBody(req);
      const requested = typeof body?.target === "string" ? body.target.trim() : "";
      if (!requested || !isAbsolute(requested)) {
        return jsonError("target must be an absolute path", 400);
      }
      const target = resolve(requested);
      const same = samePath(ctx.dataDirAbs, target);
      try {
        if (!same) assertDataDirPaths(ctx.dataDirAbs, target, ctx.configPath);
        const sourceState = await inspectDataDirState(ctx.dataDirAbs);
        const targetState = same
          ? sourceState
          : await inspectDataDirState(target);
        return json({
          target,
          source: ctx.dataDirAbs,
          sourceHasData: sourceState.hasData,
          targetExists: targetState.exists,
          targetHasData: targetState.hasData,
          samePath: same,
        });
      } catch (error) {
        return jsonError(errorMessage(error), 400);
      }
    }
    if (path === "/api/config/data-dir" && method === "PUT") {
      const body = await readJsonBody(req);
      const requested = typeof body?.target === "string" ? body.target.trim() : "";
      const action = body?.action;
      if (!requested || !isAbsolute(requested)) {
        return jsonError("target must be an absolute path", 400);
      }
      if (action !== "use-target" && action !== "migrate" && action !== "replace") {
        return jsonError("action must be use-target, migrate, or replace", 400);
      }
      const target = resolve(requested);
      if (samePath(ctx.dataDirAbs, target)) {
        return jsonError("target is already the active data directory", 400);
      }
      const activity = getActivity?.();
      if (activity && activity.activeTurns + activity.runningTasks + activity.runningShells > 0) {
        return jsonError("Stop active turns, tasks, and shell commands before changing the data directory", 409);
      }
      try {
        assertDataDirPaths(ctx.dataDirAbs, target, ctx.configPath);
        const sourceState = await inspectDataDirState(ctx.dataDirAbs);
        const targetState = await inspectDataDirState(target);
        if ((action === "migrate" || action === "replace") && !sourceState.hasData) {
          return jsonError("The current data directory has no data to migrate", 400);
        }
        if (action === "migrate" && targetState.hasData) {
          return jsonError("Target is not empty; choose use-target or replace", 409);
        }
        const pending = await writePendingDataDirChange(ctx.configPath, {
          source: ctx.dataDirAbs,
          target,
          action: action as DataDirChangeAction,
        });
        hub.broadcast({ type: "config.changed", keys: ["dataDir"] });
        return json({
          ok: true,
          pending: { target: pending.target, action: pending.action },
          restartRequired: true,
        });
      } catch (error) {
        return jsonError(errorMessage(error), 400);
      }
    }
    if (path === "/api/config/data-dir" && method === "DELETE") {
      await cancelPendingDataDirChange(ctx.configPath);
      await clearFailedDataDirChange(ctx.configPath);
      hub.broadcast({ type: "config.changed", keys: ["dataDir"] });
      return json({ ok: true, pending: null });
    }
    if (path === "/api/config/data-dir/error" && method === "DELETE") {
      await clearFailedDataDirChange(ctx.configPath);
      hub.broadcast({ type: "config.changed", keys: ["dataDir"] });
      return json({ ok: true });
    }
    if (path === "/api/config/router" && method === "PUT") {
      const body = await readJsonBody(req);
      const mode = body?.mode;
      if (mode !== "off" && mode !== "auto") {
        return jsonError('mode must be "off" or "auto"', 400);
      }
      await ctx.agentConfigSetRouter(mode);
      return json({ routerMode: mode });
    }
    // ---- MCP servers (hot-reload) ----
    if (path === "/api/config/mcp" && method === "GET") {
      return json({
        servers: redactUnknown(ctx.config.mcp.servers),
        states: mcpServerSummaries(ctx),
      });
    }
    if (path === "/api/config/mcp" && method === "PUT") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body?.servers)) {
        return jsonError("servers must be an array of {name, command?|url?, enabled?}", 400);
      }
      return json(await ctx.agentConfigSetMcpServers(body.servers as unknown[]));
    }
    // ---- MCP servers ----
    if (path === "/api/mcp" && method === "GET") {
      return json({ servers: mcpServerSummaries(ctx) });
    }
    if (path === "/api/mcp/reconnect" && method === "POST") {
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" && body.name ? body.name : null;
      if (name) {
        await ctx.mcpManager.connect(name);
      } else {
        await ctx.mcpManager.start();
      }
      return json({ servers: mcpServerSummaries(ctx) });
    }
    if (path === "/api/config/memory" && method === "PUT") {
      const body = await readJsonBody(req);
      if (typeof body?.crossWorkspace !== "boolean") {
        return jsonError("crossWorkspace must be a boolean", 400);
      }
      const crossWorkspace = body.crossWorkspace;
      // MemoryService holds a reference to ctx.config.memory — mutation applies live.
      ctx.config.memory.crossWorkspace = crossWorkspace;
      await patchConfigFile(ctx, (raw) => {
        const memory = ensureObject(raw, "memory");
        memory.crossWorkspace = crossWorkspace;
      });
      hub.broadcast({ type: "config.changed", keys: ["memory"] });
      return json({ crossWorkspace });
    }
    if (path === "/api/config/web" && method === "PUT") {
      const body = await readJsonBody(req);
      const rememberToken = typeof body?.rememberToken === "boolean" ? body.rememberToken : undefined;
      if (rememberToken === undefined) {
        return jsonError("rememberToken (boolean) required", 400);
      }
      ctx.config.web.rememberToken = rememberToken;
      await patchConfigFile(ctx, (raw) => {
        const web = ensureObject(raw, "web");
        web.rememberToken = rememberToken;
      });
      hub.broadcast({ type: "config.changed", keys: ["web"] });
      return json({ rememberToken: ctx.config.web.rememberToken });
    }
    if (path === "/api/config/tasks" && method === "PUT") {      const body = await readJsonBody(req);
      const allowWrite =
        typeof body?.allowWrite === "boolean" ? body.allowWrite : undefined;
      const modelsAuto =
        typeof body?.modelsAuto === "boolean" ? body.modelsAuto : undefined;
      const maxConcurrent =
        typeof body?.maxConcurrent === "number" &&
        Number.isFinite(body.maxConcurrent) &&
        body.maxConcurrent >= 1 &&
        body.maxConcurrent <= 8
          ? Math.floor(body.maxConcurrent)
          : undefined;
      const livenessTimeoutSeconds =
        typeof body?.livenessTimeoutSeconds === "number" &&
        Number.isFinite(body.livenessTimeoutSeconds) &&
        body.livenessTimeoutSeconds >= 0 &&
        body.livenessTimeoutSeconds <= 3600
          ? Math.floor(body.livenessTimeoutSeconds)
          : undefined;
      if (allowWrite === undefined && modelsAuto === undefined && maxConcurrent === undefined && livenessTimeoutSeconds === undefined) {
        return jsonError("allowWrite and/or modelsAuto (boolean) and/or maxConcurrent (1-8) and/or livenessTimeoutSeconds (0-3600) required", 400);
      }
      // TaskService holds a reference to ctx.config.tasks — new task runs pick
      // the values up when their registry/model resolution runs, and the
      // scheduler reads maxConcurrent every tick (hot).
      if (allowWrite !== undefined) {
        ctx.config.tasks.allowWrite = allowWrite;
      }
      if (modelsAuto !== undefined) {
        ctx.config.tasks.modelsAuto = modelsAuto;
      }
      if (maxConcurrent !== undefined) {
        ctx.config.tasks.maxConcurrent = maxConcurrent;
      }
      if (livenessTimeoutSeconds !== undefined) {
        ctx.config.tasks.livenessTimeoutSeconds = livenessTimeoutSeconds;
      }
      await patchConfigFile(ctx, (raw) => {
        const tasks = ensureObject(raw, "tasks");
        if (allowWrite !== undefined) {
          tasks.allowWrite = allowWrite;
        }
        if (modelsAuto !== undefined) {
          tasks.modelsAuto = modelsAuto;
        }
        if (maxConcurrent !== undefined) {
          tasks.maxConcurrent = maxConcurrent;
        }
        if (livenessTimeoutSeconds !== undefined) {
          tasks.livenessTimeoutSeconds = livenessTimeoutSeconds;
        }
      });
      hub.broadcast({ type: "config.changed", keys: ["tasks", "tasksModels"] });
      return json({
        allowWrite: ctx.config.tasks.allowWrite,
        modelsAuto: ctx.config.tasks.modelsAuto,
        maxConcurrent: ctx.config.tasks.maxConcurrent,
        livenessTimeoutSeconds: ctx.config.tasks.livenessTimeoutSeconds,
      });
    }
    if (path === "/api/config/agent" && method === "PUT") {
      const body = await readJsonBody(req);
      const streakWarn =
        typeof body?.streakWarn === "number" && body.streakWarn >= 2
          ? Math.floor(body.streakWarn)
          : undefined;
      const streakBlock =
        typeof body?.streakBlock === "number" && body.streakBlock >= 3
          ? Math.floor(body.streakBlock)
          : undefined;
      const maxSteps =
        typeof body?.maxSteps === "number" &&
        Number.isFinite(body.maxSteps) &&
        body.maxSteps >= 5 &&
        body.maxSteps <= 1000
          ? Math.floor(body.maxSteps)
          : undefined;
      if (streakWarn === undefined && streakBlock === undefined && maxSteps === undefined) {
        return jsonError("streakWarn (>=2) and/or streakBlock (>=3) and/or maxSteps (5-1000) required", 400);
      }
      const nextWarn = streakWarn ?? ctx.config.agent.streakWarn;
      const nextBlock = streakBlock ?? ctx.config.agent.streakBlock;
      if (nextBlock <= nextWarn) {
        return jsonError("streakBlock must be greater than streakWarn", 400);
      }
      const nextMaxSteps = maxSteps ?? ctx.config.agent.maxSteps;
      // Hot: main turns read ctx.config.agent.maxSteps per turn; TaskService
      // reads it through a getter per task run.
      ctx.config.agent.streakWarn = nextWarn;
      ctx.config.agent.streakBlock = nextBlock;
      ctx.config.agent.maxSteps = nextMaxSteps;
      await patchConfigFile(ctx, (raw) => {
        const agent = ensureObject(raw, "agent");
        agent.streakWarn = nextWarn;
        agent.streakBlock = nextBlock;
        if (maxSteps !== undefined) {
          agent.maxSteps = nextMaxSteps;
        }
      });
      hub.broadcast({ type: "config.changed", keys: ["agent"] });
      return json({ streakWarn: nextWarn, streakBlock: nextBlock, maxSteps: nextMaxSteps });
    }
    if (path === "/api/config/tools" && method === "PUT") {
      const body = await readJsonBody(req);
      if (typeof body?.autoApproveAll !== "boolean") {
        return jsonError("autoApproveAll must be a boolean", 400);
      }
      const autoApproveAll = body.autoApproveAll;
      ctx.config.tools.autoApproveAll = autoApproveAll;
      await patchConfigFile(ctx, (raw) => {
        const tools = ensureObject(raw, "tools");
        tools.autoApproveAll = autoApproveAll;
      });
      hub.broadcast({ type: "config.changed", keys: ["tools"] });
      return json({ autoApproveAll });
    }
    if (path === "/api/config/search/test" && method === "POST") {
      const body = await readJsonBody(req);
      // Test the candidate proxy from the form when given, else the current one.
      let proxyURL: string | null = ctx.config.search.proxyURL;
      if (typeof body?.proxyURL === "string") {
        const candidate = body.proxyURL.trim();
        if (candidate && !/^(https?|socks5h?):\/\/\S+$/i.test(candidate)) {
          return jsonError("proxyURL must start with http://, https://, socks5:// or socks5h://", 400);
        }
        proxyURL = candidate || null;
      }
      const started = Date.now();
      try {
        const resp = await fetch("https://www.google.com/generate_204", {
          method: "GET",
          signal: AbortSignal.timeout(8000),
          ...(proxyURL ? { proxy: proxyURL } : {}),
        });
        return json({
          ok: resp.ok || resp.status === 204,
          status: resp.status,
          latencyMs: Date.now() - started,
          proxy: proxyURL,
        });
      } catch (error) {
        return json({
          ok: false,
          latencyMs: Date.now() - started,
          proxy: proxyURL,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (path === "/api/config/search" && method === "PUT") {
      const body = await readJsonBody(req);
      let proxyURL: string | null = null;
      if (typeof body?.proxyURL === "string" && body.proxyURL.trim()) {
        const candidate = body.proxyURL.trim();
        if (!/^(https?|socks5h?):\/\/\S+$/i.test(candidate)) {
          return jsonError("proxyURL must start with http://, https://, socks5:// or socks5h://", 400);
        }
        proxyURL = candidate;
      } else if (body?.proxyURL !== undefined && body?.proxyURL !== null && body?.proxyURL !== "") {
        return jsonError("proxyURL must be a string or null", 400);
      }
      const proxyAutoDetect =
        typeof body?.proxyAutoDetect === "boolean"
          ? body.proxyAutoDetect
          : ctx.config.search.proxyAutoDetect;
      return json(
        await ctx.agentConfigSetSearch({
          proxyURL,
          proxyAutoDetect,
        }),
      );
    }
    if (path === "/api/route/stats" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? ctx.initialSession.id;
      if (!ctx.store.getSession(sessionId)) {
        return jsonError("session not found", 404);
      }
      const stats = ctx.store.getRoutingStats(sessionId);
      const accuracy = stats.total > 0 ? 1 - stats.corrected / stats.total : null;
      const accuracyNonRule =
        stats.totalNonRule > 0 ? 1 - stats.correctedNonRule / stats.totalNonRule : null;
      return json({ ...stats, accuracy, accuracyNonRule });
    }

    return jsonError("not found", 404);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return jsonError(redactSecrets(message), 500);
  }
}
