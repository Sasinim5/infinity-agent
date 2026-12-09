import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const db = new Database("C:/Users/shasi/AppData/Roaming/infinity-agent-desktop/data/agent.db", { readonly: true });
console.log("=== 全库搜 airwin（messages/tool_events/facts/tasks） ===");
for (const [table, col] of [["messages", "content"], ["tool_events", "arguments"], ["tool_events", "result"], ["facts", "content"], ["tasks", "prompt"], ["tasks", "result"]] as const) {
  try {
    const rows = db.query(`SELECT rowid, substr(${col},1,150) c FROM ${table} WHERE ${col} LIKE '%airwin%' LIMIT 5`).all() as Array<{ rowid: number; c: string }>;
    for (const r of rows) console.log("  ", table, "#" + r.rowid, "|", r.c.replace(/\s+/g, " "));
  } catch { /* column missing */ }
}
console.log("=== 全部 session（含其他工作区） ===");
const sessions = db.query("SELECT id, cwd, last_active_at FROM sessions ORDER BY last_active_at DESC LIMIT 8").all() as Array<{ id: string; cwd: string; last_active_at: string }>;
for (const s of sessions) console.log("  ", s.id.slice(0, 8), "|", s.cwd, "|", s.last_active_at.slice(5, 19));
db.close();
console.log("=== JSONL 日志搜 airwin / context7 ===");
const logDir = "C:/Users/shasi/AppData/Roaming/infinity-agent-desktop/data/logs";
for (const f of readdirSync(logDir)) {
  const lines = readFileSync(join(logDir, f), "utf8").split("\n");
  for (const l of lines) {
    if (l.includes("airwin") || l.includes("context7")) {
      console.log("  ", f, "|", l.slice(0, 250));
    }
  }
}
