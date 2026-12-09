import { Database } from "bun:sqlite";
const db = new Database("C:/Users/shasi/AppData/Roaming/infinity-agent-desktop/data/agent.db", { readonly: true });
for (const [name, sid, after] of [["A(flash)", "6ae43c62", "2026-12-09T13:16"], ["B(kimi)", "827bf39b", "2026-12-09T13:28"]] as const) {
  console.log("=".repeat(75));
  console.log(name, "round-2 (after", after + ")");
  const msgs = db.query("SELECT id, role, created_at, token_estimate, substr(replace(content,char(10),' '),1,75) p FROM messages WHERE session_id LIKE ?1 || '%' AND created_at >= ?2 ORDER BY id").all(sid, after) as Array<{ id: number; role: string; created_at: string; token_estimate: number; p: string }>;
  for (const m of msgs) console.log("  #" + m.id, m.created_at.slice(11, 19), m.role.padEnd(9), "t:" + (m.token_estimate ?? 0), "|", m.p);
  console.log("-- tasks (round-2) --");
  const tasks = db.query("SELECT id, status, revision_count, attempt_id, model_name, substr(prompt,1,70) p, created_at FROM tasks WHERE session_id LIKE ?1 || '%' AND created_at >= ?2 ORDER BY id").all(sid, after) as Array<Record<string, unknown>>;
  console.log(tasks.length === 0 ? "  (none)" : tasks.map((t) => "  #" + t.id + " " + t.status + " " + t.model_name + " " + (t.p as string).replace(/\s+/g, " ")).join("\n"));
  console.log("-- tool usage (round-2) --");
  const tools = db.query("SELECT tool_name, COUNT(*) n, SUM(is_error) e FROM tool_events WHERE session_id LIKE ?1 || '%' AND created_at >= ?2 GROUP BY tool_name ORDER BY n DESC").all(sid, after) as Array<{ tool_name: string; n: number; e: number }>;
  for (const t of tools) console.log("  ", t.tool_name, "x" + t.n, t.e ? `(${t.e} err)` : "");
  console.log("-- supervisor 消息数 --");
  const sup = db.query("SELECT COUNT(*) n FROM messages WHERE session_id LIKE ?1 || '%' AND created_at >= ?2 AND content LIKE '[Supervisor]%'").get(sid, after) as { n: number };
  console.log("  ", sup.n);
}
console.log("=== round-2 新增 facts ===");
const facts = db.query("SELECT id, scope, type, status, source, substr(content,1,80) c, created_at FROM facts WHERE created_at >= '2026-12-09T13:16' ORDER BY id").all() as Array<{ id: number; scope: string; type: string; status: string; source: string; c: string; created_at: string }>;
for (const f of facts) console.log("  #" + f.id, f.scope, f.type, f.status, f.source, "|", f.c.replace(/\s+/g, " "), "|", f.created_at.slice(11, 19));
db.close();
