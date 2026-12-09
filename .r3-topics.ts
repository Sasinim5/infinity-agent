import { Database } from "bun:sqlite";
const db = new Database("C:/Users/shasi/AppData/Roaming/infinity-agent-desktop/data/agent.db", { readonly: true });
for (const sid of ["6ae43c62", "827bf39b"]) {
  console.log("=== session", sid, "的 topics ===");
  const topics = db.query("SELECT id, title, created_at FROM topics WHERE session_id LIKE ?1 || '%' ORDER BY created_at DESC LIMIT 4").all(sid) as Array<{ id: string; title: string; created_at: string }>;
  for (const t of topics) console.log("  ", t.id.slice(0, 8), "|", t.created_at.slice(5, 19), "|", (t.title ?? "").slice(0, 50));
  console.log("  -- 14:00 后的消息 --");
  const msgs = db.query("SELECT id, topic_id, role, created_at, substr(replace(content,char(10),' '),1,60) p FROM messages WHERE session_id LIKE ?1 || '%' AND created_at >= '2026-12-09T14:00' ORDER BY id").all(sid) as Array<{ id: number; topic_id: string; role: string; created_at: string; p: string }>;
  for (const m of msgs) console.log("  #" + m.id, m.topic_id.slice(0, 8), m.role, m.created_at.slice(11, 19), "|", m.p);
}
db.close();
