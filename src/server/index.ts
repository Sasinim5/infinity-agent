import { join, normalize, resolve, sep } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createAppContext } from "../app/context";
import { Hub, type WsData } from "./hub";
import { ApprovalRegistry } from "./approvals";
import { handleRest } from "./rest";
import { bindApprovals, buildHello, handleWsMessage, activeTurnSnapshot, tryAutoTaskVerifyTurn } from "./ws";

/**
 * Local-server auth (Jupyter-style): a random token gates the WS upgrade and
 * every /api/* call. The browser gets it via the launch URL (?token=...);
 * malicious web pages can't read the token file, so they can't connect.
 */
async function loadOrCreateToken(dataDirAbs: string): Promise<{ token: string; path: string }> {
  const tokenPath = join(dataDirAbs, "server-token");
  try {
    const existing = (await readFile(tokenPath, "utf8")).trim();
    if (existing.length >= 32) {
      return { token: existing, path: tokenPath };
    }
  } catch {
    // missing/unreadable → create
  }
  const token = randomBytes(24).toString("hex");
  await mkdir(dataDirAbs, { recursive: true });
  await writeFile(tokenPath, `${token}\n`, "utf8");
  try {
    await chmod(tokenPath, 0o600);
  } catch {
    // best effort on Windows (ACL inheritance already restricts to the user)
  }
  return { token, path: tokenPath };
}

function tokenOk(provided: string | null, expected: string): boolean {
  if (!provided) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function originOk(origin: string | null, port: number): boolean {
  // Non-browser clients (curl/CLI) send no Origin — token is their gate.
  if (!origin) {
    return true;
  }
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function unauthorized(json: boolean): Response {
  return json
    ? new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    : new Response("unauthorized", { status: 401 });
}

function openBrowser(url: string): void {
  if (process.env.IA_NO_BROWSER === "1") {
    return;
  }
  try {
    const child =
      process.platform === "win32"
        ? spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true })
        : process.platform === "darwin"
          ? spawn("open", [url], { stdio: "ignore", detached: true })
          : spawn("xdg-open", [url], { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // best effort — the URL is printed to the console anyway
  }
}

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
      // The verifier runs in the PARENT topic and has no tool to read the task
      // topic — hand it the full (bounded) result, or it can only judge the
      // 260-char inbox excerpt and burns revisions demanding compression.
      const doneTask = ctx.taskService.getTask(event.taskId, event.sessionId);
      const fullResult = (doneTask?.result ?? "").slice(0, 6000);
      const truncatedNote =
        doneTask?.result && doneTask.result.length > 6000 ? " (truncated at 6000 chars)" : "";
      const verifyText =
        `[System] Background task #${event.taskId} finished and is pending your verification. ` +
        `Review the result below against the ACCEPTANCE CRITERIA in the original task prompt ` +
        `(full work history is in the task topic), then call task_verify(id=${event.taskId}, verdict="accept") ` +
        `or task_verify(id=${event.taskId}, verdict="revise", feedback="...").\n\n` +
        `--- TASK RESULT${truncatedNote} ---\n${fullResult}\n--- END RESULT ---\n\n` +
        `Perform the verification now — judge the CONTENT against the acceptance criteria. ` +
        `Do not ask the executor to shorten or reformat the result for your convenience.`;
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
  const { token: authToken, path: tokenPath } = await loadOrCreateToken(ctx.dataDirAbs);

  ctx.mcpManager.setOnChange(() => {
    hub.broadcast({ type: "mcp.changed" });
  });

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port,
    async fetch(req, serverRef) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        // WS gate: browsers can't set headers on upgrade → token via query param.
        if (
          !tokenOk(url.searchParams.get("token"), authToken) ||
          !originOk(req.headers.get("origin"), port)
        ) {
          return unauthorized(false);
        }
        if (serverRef.upgrade(req, { data: { id: 0 } })) {
          return undefined;
        }
        return new Response("websocket upgrade failed", { status: 400 });
      }
      if (url.pathname.startsWith("/api/")) {
        const header = req.headers.get("authorization");
        const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
        if (
          !tokenOk(bearer ?? url.searchParams.get("token"), authToken) ||
          !originOk(req.headers.get("origin"), port)
        ) {
          return unauthorized(true);
        }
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

  const launchUrl = `http://127.0.0.1:${server.port}/?token=${authToken}`;
  process.stdout.write(
    `Infinity Agent web server: http://127.0.0.1:${server.port} (ws: /ws)\n` +
      `Auth token: ${authToken}\n` +
      `Open: ${launchUrl}\n` +
      `(token persisted at ${tokenPath}; delete it to rotate)\n`,
  );
  openBrowser(launchUrl);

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
