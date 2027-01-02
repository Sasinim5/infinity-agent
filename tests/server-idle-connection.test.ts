/**
 * Idle keep-alive connections must stay usable. On Windows a running shell child
 * can hold a server-closed socket open, so the browser reuses a dead connection
 * and the request hangs until that child exits. Runs the real server entry.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Bun's default idle timeout closes the connection after roughly 10-12s.
const IDLE_MS = 15_000;

async function readReady(stdout: ReadableStream<Uint8Array>): Promise<{ port: number; token: string }> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error("server exited before IA_READY");
      }
      text += decoder.decode(value, { stream: true });
      const match = text.match(/IA_READY (\{.*\})\r?\n/);
      if (match) {
        return JSON.parse(match[1]!) as { port: number; token: string };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Send one request on an existing socket; resolves with the status line. */
function request(socket: Socket, port: number, token: string): Promise<string> {
  return new Promise((resolveStatus, reject) => {
    let text = "";
    const finish = (error: Error | null, status = ""): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      if (error) {
        reject(error);
      } else {
        resolveStatus(status);
      }
    };
    const onData = (chunk: Buffer): void => {
      text += chunk.toString("utf8");
      const headerEnd = text.indexOf("\r\n\r\n");
      const length = text.match(/content-length: (\d+)/i);
      if (headerEnd >= 0 && length && Buffer.byteLength(text.slice(headerEnd + 4)) >= Number(length[1])) {
        finish(null, text.slice(0, text.indexOf("\r\n")));
      }
    };
    const onClose = (): void => finish(new Error("connection closed before the response"));
    const timer = setTimeout(() => finish(new Error("no response within 5s")), 5_000);
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.write(
      `GET /api/activity HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
        `Authorization: Bearer ${token}\r\nConnection: keep-alive\r\n\r\n`,
    );
  });
}

test("an idle keep-alive connection still serves the next request", async () => {
  const base = mkdtempSync(join(tmpdir(), "ia-idle-conn-"));
  const home = join(base, "home");
  const cwd = join(base, "cwd");
  mkdirSync(home);
  mkdirSync(cwd);
  const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/server/index.ts")], {
    cwd,
    // Isolated home/data and a random port: never touches the real agent.
    env: { ...process.env, IA_HOME: home, HOME: home, USERPROFILE: home, IA_DESKTOP: "1", IA_PORT: "0" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  let socket: Socket | null = null;
  try {
    const { port, token } = await readReady(proc.stdout);
    socket = connect(port, "127.0.0.1");
    let closed = false;
    socket.on("error", () => {});
    socket.on("close", () => {
      closed = true;
    });
    expect(await request(socket, port, token)).toContain(" 200 ");
    await Bun.sleep(IDLE_MS);
    expect(closed).toBe(false);
    expect(await request(socket, port, token)).toContain(" 200 ");
  } finally {
    socket?.destroy();
    proc.kill();
    await proc.exited;
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 45_000);
