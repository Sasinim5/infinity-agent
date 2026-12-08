import { shortId } from "../util/id";

type JsonRecord = Record<string, unknown>;

interface BrowserResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  abortHandler?: () => void;
  signal?: AbortSignal;
}

/**
 * Desktop browser bridge protocol (server <-> Electron host):
 * - Request line:  IA_BROWSER_REQ <json>\n where json = {id, method, params}
 * - Response line: IA_BROWSER_RES <json>\n where json = {id, ok, result?, error?}
 */
export class DesktopBridge {
  private readonly pending = new Map<string, PendingRequest>();
  private initialized = false;
  private buffer = "";
  private seq = 0;

  init(): void {
    if (this.initialized || process.env.IA_DESKTOP !== "1") {
      return;
    }
    this.initialized = true;
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", (chunk: string) => {
      this.consumeChunk(chunk);
    });
    process.stdin.on("end", () => {
      this.rejectAll(new Error("desktop bridge stdin ended"));
    });
    process.stdin.on("close", () => {
      this.rejectAll(new Error("desktop bridge stdin closed"));
    });
  }

  request(
    method: string,
    params: JsonRecord,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (process.env.IA_DESKTOP !== "1") {
      return Promise.reject(new Error("desktop bridge unavailable"));
    }
    this.init();
    const id = `${shortId()}-${(++this.seq).toString(36)}`;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("request aborted"));
        return;
      }
      const timeout = setTimeout(() => {
        const pending = this.pending.get(id);
        this.pending.delete(id);
        if (pending?.signal && pending.abortHandler) {
          pending.signal.removeEventListener("abort", pending.abortHandler);
        }
        reject(new Error(`desktop bridge timeout for ${method}`));
      }, timeoutMs);

      const entry: PendingRequest = { resolve, reject, timeout, signal };
      if (signal) {
        const onAbort = () => {
          clearTimeout(timeout);
          this.pending.delete(id);
          reject(new Error("request aborted"));
        };
        entry.abortHandler = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, entry);
      process.stdout.write(
        `IA_BROWSER_REQ ${JSON.stringify({ id, method, params })}\n`,
      );
    });
  }

  private consumeChunk(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const rawLine = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.handleLine(rawLine.replace(/\r$/, ""));
    }
  }

  private handleLine(line: string): void {
    const prefix = "IA_BROWSER_RES ";
    if (!line.startsWith(prefix)) {
      return;
    }
    let payload: BrowserResponse;
    try {
      payload = JSON.parse(line.slice(prefix.length)) as BrowserResponse;
    } catch {
      return;
    }
    const pending = this.pending.get(payload.id);
    if (!pending) {
      return;
    }
    this.pending.delete(payload.id);
    clearTimeout(pending.timeout);
    if (pending.signal && pending.abortHandler) {
      pending.signal.removeEventListener("abort", pending.abortHandler);
    }
    if (payload.ok) {
      pending.resolve(payload.result);
      return;
    }
    pending.reject(new Error(payload.error || "desktop bridge request failed"));
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      if (pending.signal && pending.abortHandler) {
        pending.signal.removeEventListener("abort", pending.abortHandler);
      }
      pending.reject(error);
    }
  }
}

let singleton: DesktopBridge | null = null;

export function isDesktopBridgeAvailable(): boolean {
  return process.env.IA_DESKTOP === "1";
}

export function getDesktopBridge(): DesktopBridge {
  if (!isDesktopBridgeAvailable()) {
    throw new Error("desktop bridge unavailable");
  }
  singleton ??= new DesktopBridge();
  return singleton;
}

export function initDesktopBridge(): void {
  if (!isDesktopBridgeAvailable()) {
    return;
  }
  getDesktopBridge().init();
}
