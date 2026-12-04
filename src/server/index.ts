import { join, normalize, resolve, sep } from "node:path";
import { createAppContext } from "../app/context";
import { Hub, type WsData } from "./hub";
import { ApprovalRegistry } from "./approvals";
import { handleRest } from "./rest";
import { bindApprovals, buildHello, handleWsMessage, activeTurnSnapshot, tryAutoTaskVerifyTurn } from "./ws";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

async function serveStatic(publicDir: string, pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const absolute = normalize(resolve(publicDir, rel));
  // Path traversal guard: must stay inside web/public.
  if (absolute !== publicDir && !absolute.startsWith(publicDir + sep)) {
    return new Response("forbidden", { status: 403 });
  }
  const file = Bun.file(absolute);
  if (!(await file.exists())) {
    return new Response("not found", { status: 404 });
  }
  const ext = absolute.slice(absolute.lastIndexOf(".")).toLowerCase();
  return new Response(file, {
    headers: {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      // Always revalidate: prevents stale app.js/i18n.js after upgrades
      // (local server — re-download cost is negligible).
      "cache-control": "no-cache",
    },
  });
}

async function main(): Promise<void> {
  const ctx = await createAppContext(resolve(process.cwd()));
  const hub = new Hub();
  const approvals = new ApprovalRegistry(hub);
  bindApprovals(approvals);

  // Background task transitions -> task.event broadcasts.
  ctx.taskService.onTaskEvent = (event) => {
    hub.broadcast({
      type: "task.event",
      sessionId: event.sessionId,
      taskId: event.taskId,
      state: event.state,
      ...(event.inboxTopicId ? { inboxTopicId: event.inboxTopicId } : {}),
      ...(event.summary ? { summary: event.summary } : {}),
    });
    // Task work also writes memory/KB (chunks, seeds) — refresh those panels.
    if (event.state === "done" || event.state === "failed") {
      hub.broadcast({ type: "memory.changed", sessionId: event.sessionId });
      hub.broadcast({ type: "kb.changed", sessionId: event.sessionId });
    }
    // A task topic is created when the task starts running — refresh the
    // sidebar immediately instead of waiting for an unrelated topics.changed.
    if (event.state === "running") {
      hub.broadcast({ type: "topics.changed", sessionId: event.sessionId });
    }
    // tasks.autoVerify: a finished task triggers a main-agent verification turn
    // in the parent topic (when the session is idle; otherwise the inbox
    // notice waits for the next natural turn). The revise loop stays bounded
    // by MAX_REVISIONS inside verifyTask.
    if (event.state === "done" && event.inboxTopicId && ctx.config.tasks.autoVerify) {
      const verifyText = `[System] Background task #${event.taskId} finished and is pending your verification. Its result and full work history are in the task topic. Review the result against the ACCEPTANCE CRITERIA in the original task prompt, then call task_verify(id=${event.taskId}, verdict="accept") or task_verify(id=${event.taskId}, verdict="revise", feedback="..."). Perform the verification now — do not just acknowledge.`;
      void tryAutoTaskVerifyTurn(
        ctx,
        hub,
        approvals,
        event.sessionId,
        event.inboxTopicId,
        verifyText,
      );
    }
  };

  // Live task progress (tool calls + streaming text) -> task.* broadcasts.
  ctx.taskService.onTaskLive = (event) => {
    const base = { sessionId: event.sessionId, taskId: event.taskId, topicId: event.topicId };
    if (event.kind === "tool.start") {
      hub.broadcast({ type: "task.tool.start", ...base, callId: event.callId, tool: event.tool, argsSummary: event.argsSummary });
    } else if (event.kind === "tool.end") {
      hub.broadcast({ type: "task.tool.end", ...base, callId: event.callId, ok: event.ok, outputPreview: event.outputPreview, durationMs: event.durationMs });
    } else {
      hub.broadcast({ type: "task.stream.delta", ...base, text: event.text });
    }
  };

  // Diagnostic: broadcasting turn/approval events into the void usually means
  // every client went silently half-open (the bug the 30s ping prevents).
  hub.onEmptyBroadcast = (event) => {
    const eventType = typeof event.type === "string" ? event.type : "unknown";
    if (eventType === "ping") {
      return;
    }
    const activeTurns = activeTurnSnapshot();
    const pendingApprovals = approvals.list();
    if (activeTurns.length === 0 && pendingApprovals.length === 0) {
      return;
    }
    void ctx.logger.log("warning", {
      subsystem: "ws",
      action: "ws_broadcast_no_clients",
      event_type: eventType,
      active_turns: activeTurns,
      pending_approvals: pendingApprovals.map((p) => p.approvalId),
    });
  };

  const publicDir = resolve(ctx.startupCwd, "web/public");
  const port = Number(process.env.IA_PORT) || ctx.config.web.port || 8788;

  ctx.mcpManager.setOnChange(() => {
    hub.broadcast({ type: "mcp.changed" });
  });

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port,
    async fetch(req, serverRef) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (serverRef.upgrade(req, { data: { id: 0 } })) {
          return undefined;
        }
        return new Response("websocket upgrade failed", { status: 400 });
      }
      const apiResponse = await handleRest(ctx, hub, req, url);
      if (apiResponse) {
        return apiResponse;
      }
      if (req.method === "GET") {
        return serveStatic(publicDir, decodeURIComponent(url.pathname));
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      // Backstop only; the 30s app-level ping below is the primary keepalive.
      idleTimeout: 255,
      open(ws) {
        hub.add(ws);
        hub.send(ws, buildHello(ctx, approvals));
      },
      message(ws, message) {
        const raw = typeof message === "string" ? message : message.toString();
        void handleWsMessage(ctx, hub, approvals, ws, raw).catch((error) => {
          hub.send(ws, {
            type: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      },
      close(ws) {
        // Disconnects never resolve approvals (PROTOCOL §3); hello restores them.
        hub.remove(ws);
      },
    },
  });

  process.stdout.write(
    `Infinity Agent web server: http://127.0.0.1:${server.port} (ws: /ws)\n`,
  );

  // App-level keepalive: Bun.serve drops idle WS connections (~120s default);
  // a JSON ping every 30s keeps frames flowing and drives the client watchdog.
  const pingTimer = setInterval(() => {
    hub.broadcast({ type: "ping" });
  }, 30_000);

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write("\nshutting down...\n");
    clearInterval(pingTimer);
    // Pending approvals resolve "no" so in-flight turns can unwind.
    approvals.resolveAll();
    ctx.shutdown(); // taskService.stop()
    server.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
