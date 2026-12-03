import { join, normalize, resolve, sep } from "node:path";
import { createAppContext } from "../app/context";
import { Hub, type WsData } from "./hub";
import { ApprovalRegistry } from "./approvals";
import { handleRest } from "./rest";
import { bindApprovals, buildHello, handleWsMessage } from "./ws";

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
    headers: { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" },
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
  };

  const publicDir = resolve(ctx.startupCwd, "web/public");
  const port = Number(process.env.IA_PORT) || ctx.config.web.port || 8787;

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

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write("\nshutting down...\n");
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
