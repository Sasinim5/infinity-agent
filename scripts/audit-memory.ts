import { existsSync } from "node:fs";
import { resolve, isAbsolute, join } from "node:path";
import { Database } from "bun:sqlite";

function resolveDataDirArg(raw?: string): string {
  if (raw && raw.trim()) {
    return isAbsolute(raw) ? raw.trim() : resolve(process.cwd(), raw.trim());
  }
  const iaHome = process.env.IA_HOME?.trim();
  const base = iaHome ? resolve(iaHome) : process.cwd();
  return resolve(base, "data");
}

function printSection(title: string, lines: string[]): void {
  process.stdout.write(`\n=== ${title} ===\n`);
  if (lines.length === 0) {
    process.stdout.write("(none)\n");
    return;
  }
  for (const line of lines) {
    process.stdout.write(`${line}\n`);
  }
}

const dataDir = resolveDataDirArg(process.argv[2]);
const dbPath = join(dataDir, "agent.db");
if (!existsSync(dbPath)) {
  process.stderr.write(`agent.db not found: ${dbPath}\n`);
  process.exit(1);
}

const db = new Database(dbPath, { readonly: true });

type FactRow = {
  id: number;
  type: string;
  scope: string;
  content: string;
  created_at: string;
  topic_title: string | null;
};

const failureConfirmed = db
  .query(
    `SELECT f.id, f.type, f.scope, f.content, f.created_at, t.title as topic_title
     FROM facts f
     LEFT JOIN topics t ON t.id = f.topic_id
     WHERE f.status = 'confirmed' AND lower(COALESCE(f.evidence, '')) LIKE 'failure-streak breaker%'
     ORDER BY f.id ASC`,
  )
  .all() as FactRow[];

const systemTurnConfirmed = db
  .query(
    `SELECT DISTINCT f.id, f.type, f.scope, f.content, f.created_at, t.title as topic_title
     FROM facts f
     JOIN topics t ON t.id = f.topic_id
     JOIN messages m ON m.topic_id = t.id
     WHERE f.status = 'confirmed'
       AND m.content LIKE '[System] Background task%'
     ORDER BY f.id ASC`,
  )
  .all() as FactRow[];

const extractedOrAgentSaved = db
  .query(
    `SELECT f.id, f.type, f.scope, f.content, f.created_at, t.title as topic_title
     FROM facts f
     LEFT JOIN topics t ON t.id = f.topic_id
     WHERE f.status = 'confirmed' AND f.source IN ('extracted', 'agent_saved')
     ORDER BY f.id ASC`,
  )
  .all() as FactRow[];

const systemChunks = db
  .query(
    `SELECT c.id, c.topic_id, COALESCE(t.title, '') as topic_title, c.created_at, substr(c.text, 1, 200) as preview
     FROM chunks c
     LEFT JOIN topics t ON t.id = c.topic_id
     WHERE c.text LIKE 'user: [System]%'
     ORDER BY c.id ASC`,
  )
  .all() as Array<{ id: number; topic_id: string; topic_title: string; created_at: string; preview: string }>;

process.stdout.write(`Memory audit report (read-only)\n`);
process.stdout.write(`Data dir: ${dataDir}\n`);
process.stdout.write(`DB: ${dbPath}\n`);

printSection(
  "1) confirmed facts with evidence like 'failure-streak breaker%'",
  failureConfirmed.map(
    (row) =>
      `#${row.id} [${row.type}/${row.scope}] ${row.created_at} topic="${row.topic_title ?? ""}"\n  ${row.content}`,
  ),
);

printSection(
  "2) confirmed facts in topics containing '[System] Background task' messages",
  systemTurnConfirmed.map(
    (row) =>
      `#${row.id} [${row.type}/${row.scope}] ${row.created_at} topic="${row.topic_title ?? ""}"\n  ${row.content}`,
  ),
);

printSection(
  "3) confirmed facts with source 'extracted' or 'agent_saved'",
  extractedOrAgentSaved.map(
    (row) =>
      `#${row.id} [${row.type}/${row.scope}] ${row.created_at} topic="${row.topic_title ?? ""}"\n  ${row.content}`,
  ),
);

printSection(
  "4) chunks that store system text as user speech",
  systemChunks.map(
    (row) =>
      `#${row.id} topic="${row.topic_title || row.topic_id}" ${row.created_at}\n  ${row.preview}`,
  ),
);

const allFactIds = new Set<number>([
  ...failureConfirmed.map((row) => row.id),
  ...systemTurnConfirmed.map((row) => row.id),
  ...extractedOrAgentSaved.map((row) => row.id),
]);

const idList = [...allFactIds].sort((a, b) => a - b);
process.stdout.write(`\n=== downgrade SQL template (NOT executed) ===\n`);
if (idList.length === 0) {
  process.stdout.write("-- no candidate fact ids found\n");
} else {
  process.stdout.write(
    `-- review ids first, then run manually if needed:\n` +
      `UPDATE facts SET status = 'proposed' WHERE id IN (${idList.join(", ")});\n`,
  );
}

db.close();
