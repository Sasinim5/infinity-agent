# Infinity Agent (M0 routing validation prototype)

Single CLI chat with hidden topic sessions (manual by default, optional auto routing) to validate routing accuracy and contamination control.

## Setup
1. `bun install`
2. Copy `config.example.json` to `config.json` and edit if needed.
3. Configure API key via `/login <provider>` after launch, or set provider env vars.
4. Start: `bun run start`
- Windows: run .\\start.bat (or double-click start.bat).
- One-click first-time setup + type check + launch (Windows): run `.\\setup.bat`.

## Web UI
- Start the web server: `bun run web` (binds 127.0.0.1, default port 8788; override with `IA_PORT` or `web.port` in config.json), then open `http://127.0.0.1:8788`.
- Full feature surface of the CLI in the browser: workspaces (multi-workspace concurrent turns), topics, streaming chat, tool cards with full-args approval, memory/KB/todos/tasks/rules panels, model picker, Settings (API keys / models / catalog / router mode), Cmd/Ctrl+K command palette, English/中文 UI (Settings → General).
- CLI and Web share the same core and database; don't run heavy turns in both at the same time on the same topic.

### Embeddings backend
- Default backend is `lexical` (no extra package, offline-friendly).
- To use transformer embeddings, set `embedding.backend` to `transformers` or `auto`, then manually install `@huggingface/transformers`.
- Transformer backend downloads model weights from the internet on first run.

## Commands
- `/help`
- `/topics`
- `/topic <id-prefix|title-substring>`
- `/new [title]`
- `/rename <title>`
- `/session`
- `/session list`
- `/session new <path> [title]`
- `/session switch <n|id-prefix>`
- `/session rename <title>`
- `/rules`
- `/rules reload`
- `/todo`
- `/compact`
- `/wrong <id-prefix|title-substring|new>` (auto routing mode only)
- `/debug route` (auto routing mode only)
- `/debug context`
- `/debug check`
- `/debug memory`
- `/memory [query]`
- `/memory forget <id>`
- `/memory confirm <id>`
- `/decide [id]`
- `/memory reindex`
- `/kb`
- `/kb domain add <name> <seed-url-or-host>...`
- `/kb ingest <path> [domain]`
- `/kb add <url> [domain]`
- `/kb outline <domain> <url>`
- `/kb pin <id>`
- `/kb forget <id>`
- `/kb status <id> ok|needs_review`
- `/task <prompt>`
- `/task show <id>`
- `/task cancel <id>`
- `/tasks`
- `/undo`
- `/model`
- `/model <filter>`
- `/model <provider>/<model>`
- `/model refresh`
- `/login [provider]`
- `/logout <provider>`
- `/keys`
- `/stats` (auto routing mode only)
- `/exit`

## Multi-provider models
- Configure providers under `providers` and runtime choices under `models.main` / `models.aux` (aux defaults to main).
- Built-in provider presets are available by name (without redefining provider blocks): `kimi-code-cn`, `kimi-code-global`, `moonshot-cn`, `moonshot`, `openai`, `deepseek`, `openrouter`, `zai-coding`, `ollama`, `anthropic`.
- Legacy `provider` config is still supported and auto-mapped to `providers.default` + `models.main`.
- Runtime switch (not persisted): `/model` (numbered picker), `/model <filter>` (filtered numbered picker), `/model <provider>/<model>` (direct switch).
- Catalog refresh: `/model refresh` (forces models.dev refresh now).
- Status line includes active model id.

## API key persistence
- `/login [provider]` saves API keys to `%USERPROFILE%\\.infinity-agent\\auth.json` (plaintext; protect your account yourself).
- `/logout <provider>` deletes the saved key for that provider.
- `/keys` shows key source per provider (`env`, `saved`, `missing`, `local`) and masks saved keys like `sk-ab...yz`.
- `/login` uses normal terminal input (`API key:`), so typed characters are visible.

## models.dev catalog
- On startup, the app loads cached `models.dev` data from `<dataDir>/cache/models-dev.json` when present.
- If cache is stale (`catalog.ttlHours`, default 24h), it refreshes in background without blocking startup.
- If refresh fails, the app silently keeps cache or falls back to presets and writes a warning event to JSONL logs.
- `catalog.enabled` defaults to `true`.

## Web search and grounding
- Tools: `web_search` and `web_fetch`.
- Search backends: `duckduckgo` (default), `searxng`, `brave`, `tavily`, `off`.
- Fallback: on any primary-backend failure, search falls back to Context7 docs via MCP (`search.fallbackBackend`, default `context7`, set `"off"` to disable; optional `CONTEXT7_API_KEY` env raises rate limits).
- Proxy (`search.proxyURL`, default `null`): routes **search/fetch traffic only** through an HTTP proxy (model API stays direct). On Windows, when `proxyURL` is null and `search.proxyAutoDetect` is `true` (default), the system proxy is auto-detected from the registry at startup (banner shows `search-proxy=... (system)`).
- Program-triggered pre-retrieval can inject web evidence for time-sensitive/correction prompts.
- Shell tool failures can auto-append related web results for common dependency/CLI/API errors.
- Privacy: web search/fetch sends queries/URLs to third-party services you configure.
- **TUI/WebUI note**: `search.backend`, `search.fallbackBackend`, `search.proxyURL`, `search.proxyAutoDetect` are per-machine settings — expose them in the settings UI (proxy is machine-specific, e.g. `http://127.0.0.1:7897`; never ship a concrete value in defaults).

## Vector memory retrieval (optional)
- Enabled only when `embedding.backend` is `transformers` (or `auto` and transformer module loads).
- Stores normalized float32 vectors in SQLite (`chunk_vectors`, `fact_vectors`) and blends vector+BM25 retrieval.
- `/memory reindex` queues full re-embedding.

## Knowledge base (KB)
- Adds local/domain knowledge storage with layered nodes (`L1 outline`, `L2 section`, `L3 full`) and structural chunking.
- Auto tools: `kb_search`, `kb_read`, `kb_outline`; approval-required tool: `kb_ingest`.
- Retrieval runs before each main request and injects "Knowledge base excerpts (with sources)" with a safety guard line.
- `web_fetch` callbacks can auto-upsert known seeded domains.

## Background tasks
- `/task <prompt>` queues a background task with its own topic.
- `/tasks`, `/task show <id>`, `/task cancel <id>` manage task lifecycle.
- Task completion writes an inbox notification into the parent topic and prints `[task #id done] ...`.
- Default background task toolset is read-only unless `tasks.allowWrite=true`.

## File snapshots and undo
- Before `edit_file` / `write_file`, original file content is snapshotted for the current turn.
- `/undo` restores all files changed in the last user turn of the current topic (with confirmation).

## Persona and language (optional)
- `persona.enabled` defaults to `false`.
- `language.thinking` defaults to `auto`; `language.reply` defaults to `follow_user`.
- Disabled by default so existing prompt behavior stays unchanged.

## Memory behavior
- Memory is shared across topics/sessions in one global SQLite DB and filtered by scope (`user`/`project`/`topic`).
- Primary memory body is verbatim exchange chunks (`user + assistant`), plus light facts (`correction`/`preference`/`decision`/`fact`).
- Decision facts saved by the model are `proposed` first; they become `confirmed` via `/decide`, `/memory confirm <id>`, or explicit confirmation phrases in user input.
- Confirmation phrase examples: `就这样定了`, `就这么定`, `确定了`, `定了`, `confirmed`, `let's go with`, `decided`.
- Conflict reminders are never blocking and should appear at the end of the assistant answer only when real conflicts exist.
- Secret-like strings are redacted before persistence to messages, chunks, facts, and logs.
- Topic todo list is persisted per topic via `todo_write`/`todo_read` and shown with `/todo`.

## Context + memory injection
- Before each main request, the runtime retrieves relevant chunks/facts (hybrid BM25 + overlap/scope/recency/time-window boosts) and prepends them right before the current user message.
- A separate block includes relevant **confirmed** decisions/preferences/corrections and instructs the model to append end-of-answer conflict reminders if needed.
- Status line includes `mem N` and `conflict-check K`; memory injection events are logged to JSONL.
- User-core confirmed preferences/corrections are injected in system context (small stable prefix).

## Background compaction
- Enabled by `memory.compaction.enabled` (default `true`).
- When non-compacted topic history exceeds `triggerRatio * contextBudgetTokens`, an aux background pass compacts older messages into:
  - updated topic card,
  - `working_state`,
  - proposed extracted facts.
- Recent exchanges remain un-compacted; swap is applied at next turn boundary (no mid-turn replacement).
- Status line shows `↻ compacted (+N facts)` once after swap.
- `/compact` runs compaction immediately for the current topic (still keeps recent exchanges and skips if already running).

## Session-scoped project rules
- Enabled by default (`rules.enabled: true`, `rules.maxTokens: 4000`).
- Loads user rule file: `~/.infinity-agent/AGENTS.md`.
- Loads project rule file by walking current session cwd upward (first found per directory): `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, stopping at `.git` or `.p4config`/`P4CONFIG`.
- Rules are injected into system context (after base instructions, before topic card).
- Use `/rules` to inspect loaded files and token estimates; `/rules reload` to refresh.

## M0 behavior
- Routing default is manual (`router.mode = "off"`): messages stay on current topic; if none exists, one is created from the message.
- Optional automatic mode (`router.mode = "auto"`): rule -> similarity -> optional LLM fallback.
- Embeddings are optional. If transformer backend is unavailable/fails in `auto`, backend falls back to lexical similarity.
- Logs: `data/logs/YYYY-MM-DD.jsonl`
- DB: `data/agent.db`
- Tool calls are enabled through model tool-calling loops with per-tool permission prompts.

## Tool permissions
- Auto-approved by default: `read_file`, `list_dir`, `glob`, `grep`, `memory_search`, `memory_save`, `memory_forget`.
- Other tools prompt: `Allow <tool> <summary>? [y]es/[n]o/[a]lways this session:`
- Tools available: `read_file`, `list_dir`, `glob`, `grep`, `edit_file`, `write_file`, `shell`, `memory_search`, `memory_save`, `memory_forget`, `todo_read`, `todo_write`, `web_search`, `web_fetch`.

## Key config additions
- `providers` + `models.main` / `models.aux`: provider-agnostic model configuration.
- `search.*`: web search backend, pre-retrieval, tool-error search, timeout/budget controls.
- `persona.*`, `language.*`: optional style/language controls.
- `router.mode`: `"off"` (default) or `"auto"`.
- `context.globalTail`: default `false`.
- `agent.maxSteps`: tool loop max iterations (default `25`).
- `memory.injectTokenBudget`: per-turn memory injection token budget (default `4000`).
- `kb.injectTokenBudget`: per-turn KB injection token budget (default `2500`).
- `tasks.maxConcurrent`: max concurrent background tasks (default `1`).
- `tasks.allowWrite`: allow background task write tools (default `false`).
- `memory.compaction`: background compaction controls.
- `tools.maxOutputChars`: truncate tool output (default `12000`).
- `tools.allowOutsideCwd`: allow paths outside cwd (default `false`).
- `tools.autoApprove`: tool names that skip the confirmation prompt; `"*"` (the default) auto-approves all tools.
- `rules.enabled` / `rules.maxTokens`: project-rules loading and token budget.
- `catalog.enabled` + `catalog.ttlHours`: models.dev catalog refresh toggle/TTL.

See `config.providers.example.json` for alternative provider presets/examples.

## Manual validation flow (design doc 12.6)
1. Prepare 2-3 topics (unrelated / overlapping wording / same domain) with canary facts.
2. Interleave within one session every 1-2 turns for 20-30 turns.
3. Check each turn for canary leakage, implicit cross-topic assumptions, and positive-control carry-over correctness.
4. If contamination appears, inspect `/debug context` and `/debug route`.
5. Record cases externally (scenario, turn, source, evidence) for threshold tuning.

## Notes
- If the selected provider API key is missing, app still starts and suggests `/login <provider>`; message sends fail gracefully.
- `/topic` switches topic only; `/wrong` records routing corrections for accuracy.
- `/stats` accuracy is computed as `1 - (/wrong corrections / decisions)`.
- `/debug check` runs only on demand and uses the model.


