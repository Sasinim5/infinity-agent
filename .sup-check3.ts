import { Database } from "bun:sqlite";
const db = new Database("C:/Users/shasi/AppData/Roaming/infinity-agent-desktop/data/agent.db", { readonly: true });
console.log("=== fb81b22d 全部消息（14:53-15:03） ===");
const a = db.query("SELECT id, role, created_at, substr(replace(content,char(10),' '),1,100) p FROM messages WHERE topic_id LIKE 'fb81b22d%' ORDER BY id").all() as Array<{ id: number; role: string; created_at: string; p: string }>;
for (const m of a) console.log("  #" + m.id, m.role, m.created_at.slice(11, 19), "|", m.p);
console.log("=== 3c5d7369 全部消息（15:22-15:40） ===");
const b = db.query("SELECT id, role, created_at, substr(replace(content,char(10),' '),1,100) p FROM messages WHERE topic_id LIKE '3c5d7369%' ORDER BY id").all() as Array<{ id: number; role: string; created_at: string; p: string }>;
for (const m of b) console.log("  #" + m.id, m.role, m.created_at.slice(11, 19), "|", m.p);
db.close();
