import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { redactUnknown } from "../util/redact";

function ymd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class JsonlLogger {
  private readonly logsDir: string;

  constructor(dataDir: string) {
    this.logsDir = join(dataDir, "logs");
  }

  async log(event: string, payload: Record<string, unknown>): Promise<void> {
    await mkdir(this.logsDir, { recursive: true });
    const now = new Date();
    const file = join(this.logsDir, `${ymd(now)}.jsonl`);
    const line =
      JSON.stringify({
        ts: now.toISOString(),
        event,
        ...((redactUnknown(payload) as Record<string, unknown>) ?? {}),
      }) + "\n";
    await appendFile(file, line, "utf8");
  }
}
