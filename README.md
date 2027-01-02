# Infinity Agent

> [!WARNING]
> **Early testing stage — run at your own risk.** This is a personal project under active testing, not a hardened release:
>
> - The local server (127.0.0.1 only) is gated by a **random auth token** (Jupyter-style): the launcher opens your browser with it, and WS/API calls without it are rejected — malicious web pages can't read the token file, so they can't connect. The token lives in `server-token` inside the configured data directory; delete it to rotate.
> - Write/shell/MCP tools ask for approval under the built-in defaults, **but the bundled `config.example.json` sets `tools.autoApprove: ["*"]`, which approves everything**. The Web launchers copy that file on first run, so remove `"*"` from `config.json` if you want prompts. If you enable "Auto-approve all tools" in **Settings → General**, the agent can run shell commands and edit files without prompting — your choice, your risk.
> - Expect breaking changes. Your data (memory DB, keys, config) stays local — back up your configured data directory and `~/.infinity-agent/` before upgrades.
> - All local data is stored **unencrypted at rest** (plaintext SQLite + plaintext keys file, protected only by OS file permissions). If device theft is in your threat model, enable full-disk encryption (BitLocker / FileVault / LUKS) — the agent needs nothing from you either way.

A self-hosted, single-user AI agent (TypeScript + Bun) that **remembers everything, grows its own knowledge base, and delegates work to verifiable sub-agents** — with an Electron desktop app, a full Web UI, and a CLI sharing the same core.

Most agents forget between sessions and only know what the model was trained on. Infinity Agent is built around three program-driven mechanisms (no reliance on model self-discipline):

**General-purpose by design.** Project and coding work is its best-tuned use case, but nothing in the core is code-specific — the same memory, knowledge base, task fleet, and MCP tools serve research, writing, analysis, operations, or any domain where an agent that remembers and learns pays off.
- **Never forget** — every exchange is stored verbatim and retrieved across all sessions/topics (SQLite FTS5 + optional vectors). Decisions are two-state (`proposed` → `confirmed`) with end-of-answer conflict reminders.
- **Self-growing knowledge base** — web searches and fetches automatically seed domains, outline, and index content; hot nodes expand to full text in the background; stale content re-verifies itself on hit. When it finds a new domain, it asks you (or judges sustained interest and builds it proactively).
- **Sub-agents with a verification loop** — dispatch well-specified work to isolated background agents with live progress streaming; when they finish, a main-agent turn **automatically verifies the result against acceptance criteria** and can send it back for revision (bounded), then reports to you.

## Highlights

- **Desktop and configurable local storage** — the Electron app starts/stops its own sidecar, includes a built-in browser for the user and agent, and remembers window state. In **Settings → General → Data directory**, choose another drive or folder for the SQLite database, memory, cache, logs, and server token; existing data can be copied safely during restart, with the source retained and non-empty targets backed up before replacement.
- **Multi-workspace sessions** — each workspace (directory) has isolated topics/tools, and conversation memory is **isolated per workspace by default** (opt-in cross-workspace sharing in Settings → General; user-scope facts stay global). Concurrent turns across workspaces **and across topics within a workspace** (per-turn tool registries, per-topic locks); a per-session queue keeps the composer usable while any turn runs.
- **Mid-turn steer** — type while the agent works: **Enter** injects your message into the running turn at the next step boundary (rendered immediately with a badge; the agent adjusts course with your input in context), **Alt+Enter** queues it for after the turn, stop aborts. A steer that arrives after the loop's last step automatically becomes the next turn — no message is ever lost.
- **Self-growing KB** — `web_search`/`web_fetch` auto-seed domains & outlines (no manual seeding, no router required); heat-based background expansion; freshness re-verification on hit; `kb_expand` for on-demand deepening; capacity-based shrinking.
- **Task system** — contract-based dispatch (SYSTEM CONTRACT / ENGINEERING CONTEXT / EXECUTION PLAN / ACCEPTANCE CRITERIA), live tool+stream progress in the browser, auto verify → revise → re-run loop, results written back to memory. Sub-agents draw from a **model fleet you configure** (or auto-derived fast models) with **self-learning capability labels** — each model is researched once via web search, and the main agent picks the right model per task.
- **MCP tools with program-driven routing** — plug in any MCP server (local stdio or remote HTTP); a server can **claim workspaces** so matching file writes are forced through its tools (direct edits become the automatic fallback only when the server is down). Tool-returned **images (e.g. screenshots) flow back to vision-capable models**, so the agent can see and self-verify its work. Status pill in the top bar, per-server health and reconnect.
- **Image input (vision)** — paste, drop, or attach images in the composer (up to 4 per message); they persist with the message so later turns in the topic still remember them. Works with every adapter (OpenAI chat/Responses/Anthropic); models without vision get a text note instead, so nothing breaks. Note: uploaded images are stored verbatim (base64) in the local SQLite database for the lifetime of that message — fine for a single-user local agent, but don't upload secrets; `/memory forget` cleans the surrounding memory, and deleting the message/topic removes them.
- **Subscriptions & keys done right** — use the subscriptions you already have (*Login with GitHub / ChatGPT / Google*) or paste API keys. Every provider holds a **pool of keys**, and each key remembers the model last used with it: switch subscriptions from the top bar and the model follows; when one key hits a quota limit, a toast offers one-click rotation to the next. Copilot's model picker shows exactly what your plan serves — fetched live, Responses-API-only models (GPT-5/6) included.
- **Web search that works behind firewalls** — pluggable backends (DuckDuckGo/SearXNG/Brave/Tavily) with **Context7 MCP fallback**; one proxy setting (Settings → Network, with a connection test) covers search, OAuth logins and providers that need it, plus automatic Windows system-proxy detection.
- **Experience that shows up when it matters** — verified lessons are stored as `convention` memories tied to a tool, file extension or path, and are added to the tool result when a matching call runs. Sub-agents only report the errors they hit; the main agent investigates and is the only one that saves a lesson.
- **Auto-continue with a patrol** — unfinished todos keep a topic moving across turns within a time and turn budget, while a patrol watches for stuck model calls, tools and tasks. Abandoned chains are parked instead of being checked forever.
- **Coding tools done carefully** — edit/write with optimistic locks, per-turn file snapshots + `/undo`, path guard with read-only whitelists, approval flow with full args.
- **Self-healing loops** — a per-tool failure-streak breaker warns, then blocks runaway retries and writes the failure pattern into memory so future turns avoid it; injected memories/KB pass a relevance floor so weak matches never burn context.
- **Program-driven by design** — memory injection, web pre-retrieval, error-driven search, KB growth, MCP-first routing: all triggered by the runtime, not by asking the model nicely.

## Quickstart

**Desktop app (packaged)** — no Bun or Node.js installation is required to run it:

- Windows installer: `Infinity Agent Setup <version>.exe`.
- Windows portable: `Infinity Agent <version>.exe` — copy this single EXE to another folder or Windows x64 PC and run it directly; no installer or adjacent `resources` folder is needed. Data is still stored in the configured data directory, not automatically next to the EXE.
- macOS: use the generated DMG or ZIP.
- The desktop app starts its bundled server automatically and cleans up server, shell, and MCP child processes on exit. See [`desktop/README.md`](desktop/README.md) for build commands.

**Web UI (Windows)** — the only prerequisite is [Bun](https://bun.sh):

```
web.bat
```

**Web UI (macOS / Linux)**:

```bash
./web.sh        # or: bash web.sh
```

Both Web launchers auto-create `config.json` from the example, free the port, start the server and open the browser at `http://127.0.0.1:8788`. Then in the UI: **Settings → Providers & API Keys** → paste an API key (or use *Login with GitHub / ChatGPT / Google*) → pick a model in the top bar → chat. No CLI, no manual config editing, no `bun install` (zero runtime dependencies). The system proxy is auto-detected on Windows (registry), macOS (`scutil`) and via `http(s)_proxy` env vars.

**For developers**:

```bash
bun install
cp config.example.json config.json   # edit if needed
bun run start                        # CLI
bun run web                          # Web UI → http://127.0.0.1:8788
```

- Windows: `setup.bat` (install + typecheck + launch) or `start.bat` / `web.bat`.
- Keys: paste in Settings (or OAuth login), set a provider env var, or `/login <provider>`; stored in `%USERPROFILE%\.infinity-agent\auth.json` and masked in every UI.
- Requires [Bun](https://bun.sh) for source/CLI/Web development. The default data directory is `./data/` (SQLite + JSONL logs) relative to the app configuration directory; desktop defaults to its Electron `userData` directory. Change the location in **Settings → General → Data directory**; delete the active directory only if you intentionally want a clean slate.
- Web UI highlights: parallel turns across topics (plus a per-session queue when busy), **mid-turn steer** (Enter = inject into the running turn, Alt+Enter = queue), live-refreshing memory/KB/todos/tasks panels (memory includes recent chunks), tool cards with full-args approval, model picker, **global subscription switcher** (key pill next to the model pill), persistent connection + MCP status pills in the top bar, Settings with providers/models/**network proxy (with test)**, Cmd/Ctrl+K palette, English/中文 UI. The sidebar lists your topics; system/task topics live in a collapsible group at the bottom.

## How it works

```
you ──► Session (workspace: cwd/rules/tools) ──► Agent loop (any provider via ModelPort)
          │                                        │
          │   program-driven, every turn:          │   tools: files/shell/web/memory/kb/todo
          │   memory retrieval ─┐                  │   + mcp__<server>__<tool>
          │   KB retrieval ─────┼─► context        │   background tasks (sub-agents)
          │   web pre-retrieval ┘                  │     └─ auto verify → revise loop
          ▼                                        ▼
        SQLite: messages/chunks/facts/topics/tasks/kb_*  +  JSONL logs
```

## Status

Early but battle-tested by its author daily (CLI + Web). Windows-first development; macOS/Linux should work but are less exercised. The Electron desktop client for Windows and macOS is implemented and shares the same server/UI; Windows NSIS and portable builds can be produced locally, CI currently packages Windows NSIS and macOS artifacts, and macOS signing/notarization still needs release-machine validation. Auto-routing is implemented but **off by default** (manual topics + shared memory won the routing prototype validation). Roadmap: a **skills system** — user-defined or installable skill packages with program-driven task matching and forced activation (mirroring MCP-first enforcement: matched skill must be used; generic fallback only when the skill is unavailable).

---

## Reference

### Data directory

The active data directory contains `agent.db`, runtime state, model caches, JSONL logs, and `server-token`. Configure it in **Settings → General → Data directory** with either the folder picker or an absolute path.

- **Defaults:** CLI/Web uses `./data` under the startup/configuration directory. Desktop uses `data` under Electron `userData` (`%APPDATA%\Infinity Agent` on Windows; `~/Library/Application Support/Infinity Agent` on macOS). `IA_HOME` overrides the configuration base directory; an absolute `dataDir` always takes precedence.
- **Empty target:** when the current directory contains data, choose whether to copy it to the new location or start fresh without copying.
- **Non-empty target:** choose **use target data**, **back up target and copy current data**, or **cancel**. Backups are created beside the target as `<name>.backup-<timestamp>-<id>`. SQLite databases are **not merged automatically**.
- **Restart boundary:** a change is staged in `data-dir-migration.json` and applied on the next startup before SQLite is opened. Desktop offers **Restart now**; Web/CLI requires a manual restart. Active turns, background tasks, and shell commands must be stopped before staging a change.
- **No destructive move:** the source directory is always retained. If migration cannot complete safely, the existing configuration remains authoritative.
- **Unaffected files:** `config.json`, `~/.infinity-agent/auth.json`, Electron window state, and desktop `server.log` stay in their original locations. A portable EXE does not implicitly store data beside itself.

The equivalent config key is `dataDir`; relative paths resolve against the configuration base directory:

```json
{
  "dataDir": "D:\\InfinityAgentData"
}
```

### Embeddings backend
- Default backend is `lexical` (no extra package, offline-friendly).
- To use transformer embeddings, set `embedding.backend` to `transformers` or `auto`, then manually install `@huggingface/transformers`.
- Transformer backend downloads model weights from the internet on first run.

### Commands
- `/help` `/exit`
- Topics: `/topics` `/topic <id|title>` `/new [title]` `/rename <title>` `/wrong <target>` (auto routing) `/compact` `/todo`
- Sessions: `/session` `/session list` `/session new <path> [title]` `/session switch <n|id>` `/session rename <title>`
- Memory: `/memory [query]` `/memory forget <id>` `/memory confirm <id>` `/memory reindex` `/decide [id]` `/debug memory` `/debug context` `/debug check`
- KB: `/kb` `/kb domain add <name> <host>...` `/kb ingest <path> [domain]` `/kb add <url> [domain]` `/kb outline <domain> <url>` `/kb pin <id>` `/kb forget <id>` `/kb status <id> ok|needs_review`
- Tasks: `/task <prompt>` `/tasks` `/task show <id>` `/task cancel <id>`
- Models: `/model` `/model <filter>` `/model <provider>/<model>` `/model refresh` `/login [provider]` `/logout <provider>` `/keys`
- Files: `/undo` `/rules` `/rules reload`
- Routing (auto mode only): `/stats` `/debug route`

### Multi-provider models
- Configure providers under `providers` and runtime choices under `models.main` / `models.aux` (aux defaults to main).
- Built-in provider presets: `kimi-code-cn`, `kimi-code-global`, `moonshot-cn`, `moonshot`, `openai`, `deepseek`, `openrouter`, `zai-coding`, `ollama`, `anthropic`, plus subscription-login providers `github-copilot`, `chatgpt`, `google`.
- Legacy `provider` config is auto-mapped to `providers.default` + `models.main`.
- `/model` switches at runtime **and persists** (`data/runtime-state.json`; falls back to config default if the saved selection becomes unavailable).
- `/model refresh` forces a models.dev catalog refresh; catalog metadata provides display names and context windows. For `github-copilot` the picker instead uses the live per-subscription list (see *OAuth logins* below).

### Subscriptions, keys & OAuth logins
- **Key pool**: each provider holds multiple keys (`auth.json` v2, auto-migrated from the single-key format). One key is active per provider; env vars still win when set. `/keys` or Settings shows the pool with masked display (`sk-ab...yz`); raw key material never leaves the server in any REST/WS response, and the agent's own file tools **hard-block reading or writing `auth.json`** (ahead of `allowOutsideCwd` and read-only whitelists) — key material cannot enter the model context.
- **Key = subscription**: every key remembers the model last used with it. Activating a key from the top-bar switcher (or Settings) also switches the main model to that key's model — or the provider's default model if it has none yet.
- **Quota rotation**: on 402/429/quota errors the UI offers one-click rotation to the next key in the pool (model follows).
- **OAuth logins** (no API key needed, tokens auto-refresh and persist back into the pool):
  - `github-copilot` — device code flow: enter the shown code at `github.com/login/device`; short-lived Copilot session tokens are exchanged and refreshed automatically. The model picker **mirrors your actual plan**: the list is fetched live from Copilot's `/models` endpoint (cached in `data/cache/`, refreshed on login and on startup when stale), models served only on the Responses API (GPT-5/6, Grok, MAI flashes) run through a built-in Responses adapter, and the API base URL follows your account's endpoint (individual/business/enterprise).
  - `chatgpt` — browser PKCE flow for ChatGPT/Codex subscriptions (loopback callback on port 1455; keep it free during login).
  - `google` — browser PKCE flow (gemini-cli public client) against the Code Assist API, with automatic project provisioning on first use.
- Proxy for OAuth/model traffic: Settings → Network (see below).

### MCP servers (tools)
- Declare servers under `mcp.servers` in `config.json`: local stdio servers via `command` (array, e.g. `["npx", "-y", "some-mcp-server"]`, optional `env`/`cwd`), remote streamable-HTTP servers via `url` (optional `headers`); `"enabled": false` disables an entry.
- On startup each server is connected in the background (`initialize` → `tools/list`); its tools appear to the model as `mcp__<server>__<tool>` and follow the same approval policy as built-in tools (`tools.autoApprove`).
- **Hot-reload** (Settings → MCP): add/remove/enable/disable servers at runtime — changes apply immediately and persist to config.json, no restart. **Auto-reconnect**: a server that fails to connect retries with exponential backoff (5s → 60s cap), so a target that starts later (e.g. you open the Godot editor after the agent) heals itself; per-call transport failures re-arm the same retry.
- The topbar shows an **MCP pill** next to the memory chips: green when every server is connected, amber with a per-server list (status, tool count, error, one-click reconnect) when anything is off. Servers that fail never block startup or other servers.
- **MCP-first enforcement** (program-driven, not model discretion): a server may claim workspaces via `enforceFor` (cwd prefixes) and optionally `enforceExtensions`. The special value `"auto"` **binds to the project path the server itself reports** (probed via `enforceProbe`, godot-ai's `session_manage` by default) — the enforcement follows whatever project the attached editor has open, no hardcoded paths. While a claiming server is connected, `edit_file`/`write_file` on matching files are hard-rejected with a pointer to the server's tools, and shell commands that reference a gated extension together with a write indicator (`>`, `Set-Content`, `write_bytes`, `copy`, …) are blocked too — direct file edits become the automatic fallback only when the MCP server is unavailable. (Shell gating is best-effort pattern matching, not a sandbox; read-only shell usage stays free.)
- Tools only (resources/prompts not yet). **Image results**: MCP `image` content blocks (screenshots, renders) are extracted and attached to the conversation for vision-capable models — e.g. godot-ai's `editor_screenshot` lets the agent see the editor and self-verify scene changes. Vision capability comes from the provider's model metadata (`vision` flag; auto-detected for Copilot subscription models). Non-vision models get a text note instead; the turn never breaks. **Sub-agents**: write-capable tasks (`tasks.allowWrite=true`) get MCP tools (auto-approved there, same as edit_file/shell) with enforcement gates active — in enforced workspaces a sub-agent's writes must go through MCP; read-only tasks stay sealed (MCP side effects can't be classified).
- **Self-configuration**: a compact guide ([docs/SELF_CONFIG.md](docs/SELF_CONFIG.md)) is injected into every system prompt, so the agent configures *itself* (MCP/proxy/keys/router via hot-apply REST) instead of researching the mechanism on the web.

### Web search and grounding
- Tools: `web_search` and `web_fetch`.
- Backends: `duckduckgo` (default), `searxng`, `brave`, `tavily`, `off`; `search.fallbackBackend` = `context7` (default) falls back to Context7 docs via MCP on any primary failure (`CONTEXT7_API_KEY` env optional).
- Proxy (`search.proxyURL`, default `null`): configurable live in **Settings → Network** (with a connection test; empty URL + auto-detect re-reads the system proxy immediately). One setting covers search/fetch traffic, OAuth logins, and model providers that need it (Copilot/ChatGPT/Gemini). On Windows, `search.proxyAutoDetect` (default `true`) reads the system proxy from the registry at startup.
- Program-triggered pre-retrieval injects web evidence for time-sensitive/correction prompts; shell tool failures auto-append related results for common dependency/CLI/API errors.

### Memory behavior
- One SQLite memory shared across topics/sessions. Conversation chunks are **isolated per project by default** — the scope key is the normalized project root (nearest `.git`/`.p4config`/`P4CONFIG` ancestor, realpath'd, case-folded on Windows), so sessions opened in sibling subdirectories of one repository share memory; `memory.crossWorkspace` (Settings → General) opts into a single cross-project pool; facts follow scope (`user` global / `project` per project root / `topic`).
- **Relevance floor**: an absolute score floor always drops near-zero-signal matches (a lone weak hit is never injected just for being alone), and with ≥3 candidates `memory.injectMinScoreRatio` (default 0.2) additionally drops items below 20% of the top hit; 0 disables the relative part.
- **Rules vs memory**: workspace rules files (`AGENTS.md` etc.) are always in context — iron rules and stable conventions belong there; the agent **creates `AGENTS.md` itself when the workspace has none** (edits to an existing rules file are proposed for your approval). Saving a correction/preference to memory triggers a program-driven routing reminder at that exact moment, so stable rules get split into the rules file instead of staying retrieval-gated; the memory bank holds everything else, retrieved by relevance.
- **Clean attribution**: injected context (memory/KB/web/todos) is delivered as a separate labeled message immediately before your text — never concatenated into it — so models know what you typed vs what the system retrieved.
- Body = verbatim exchange chunks; plus light facts (`correction`/`preference`/`decision`/`fact`/`convention`).
- Decisions are `proposed` first; confirmed via `/decide`, `/memory confirm <id>`, or phrases like `就这样定了` / `decided`. A decision the same topic keeps relying on for `memory.autoConfirmAfterUserTurns` further user messages (default 3, 0 = off) without being superseded is promoted to **`not_contradicted`** (logged as `memory_auto_confirm`) — behavioral evidence caps there ("said, not endorsed") and never becomes `confirmed` on its own; decisions already replaced by a newer entry are skipped and close when their replacement confirms.
- **Fact state machine** (the canonical semantics; code: `src/memory/service.ts`): `proposed` (new, unconfirmed — enters via memory_save/compaction) → `confirmed` (explicit user confirmation only: `/decide`, `/memory confirm`, remember-phrases, or arbitration adopt) · `not_contradicted` (behavioral ceiling: relied upon N turns without correction — "said, not endorsed", never auto-promotes) · `rejected` (user denies or arbitration keep_old against it). A newer decision **supersedes** an older one (`supersedes_id` links them, the old entry's `valid_to` closes it while history is preserved); superseded/rejected entries leave retrieval but stay auditable. `confirmed` is not permanent — a later supersede still replaces it.
- Conflict reminders appear at the end of answers only when real conflicts exist; secrets are redacted before persistence.
- Retrieval: hybrid BM25 + overlap/scope/recency/time-window boosts; numeric/symbol-only queries (`1+1=3`, `4.6.1`) fall back to substring matching over the most recent rows.
- **2026-12-07 memory-injection hardening** (REVIEW_2026-12-07 H1/MI1–MI7/MI9): forgotten/superseded entries can no longer leak back in via vector hits (back-lookup batches into one tombstone/valid_to-filtered query); chunks already visible in this turn's history are not re-injected; confirmed decisions/prefs/corrections get an independent conflict-check pass (own 800-token budget, no relevance floor) instead of depending on the general ranking; recency decay is floored at 0.5 so 90-day-old strong matches stop losing to weak fresh ones; the retrieval query widens with the topic title and previous-message keywords so referential asks ("switch it to Postgres") still recall the original decision; injection lines show topic titles (plus the owning session for cross-session chunks) instead of raw ids.

### Experience (conventions)
- A `convention` is a short, actionable lesson with required `applies_to` patterns and evidence. Patterns are `tool:<name>` (`tool:shell`), `ext:<.ext>` (`ext:.ts`) or a relative glob (`src/model/**`). Scope `user` applies everywhere; `project` applies to one project root.
- **Injection**: after a tool call, matching conventions are appended to its result, for the main agent and sub-agents alike. Each entry is injected at most once per run, within 1500 tokens per injection and 6000 per run; unconfirmed entries share at most 500 tokens per injection.
- **Outcome tracking**: later matching calls count as successes or failures. An unconfirmed entry with at least 5 failures, and more than twice as many failures as successes, stops being injected and is marked as paused in the Memory panel.
- **Single writer**: `memory_save` and `memory_forget` are disabled for sub-agents, so parallel tasks cannot rewrite the same entry. Their reports carry `ERRORS`, and the main agent decides during verification whether anything is worth saving.

### Background compaction
- When non-compacted history exceeds `triggerRatio × contextBudgetTokens` (default 0.65 × 24000), an aux background pass compacts older messages into the topic card + `working_state` + proposed facts; recent exchanges stay verbatim; `/compact` forces it.

### Knowledge base (KB)
- Layered nodes (`L1 outline` / `L2 section` / `L3 full`) with structural chunking and per-domain capacity.
- **Self-seeding**: unknown content hosts from `web_search`/`web_fetch` auto-create domains, index pointer/content nodes, and fetch a one-time sitemap outline — no manual seeding required.
- **Self-judgment**: hot nodes (≥3 hits) expand to full text in the background; stale nodes re-fetch on hit (identical content extends freshness, changes are versioned in `kb_history`, lower-tier sources are marked `disputed`).
- **Suggestions**: newly discovered domains appear in the KB panel as suggestion cards — accept spawns a domain-build sub-agent, dismiss silences them; sustained session interest (≥5 related messages/3d on a tier-1 domain) can auto-start builds (`kb.autoBuild`, 6h quiet period).
- Tools: `kb_search`, `kb_read`, `kb_outline`, `kb_expand`, `kb_ingest` (approval).

### Auto-continue and patrol
- With `agent.autoContinue` on, a topic with open todos can continue on its own after a turn ends. The chain is parked when it reaches `agent.autoContinueMaxMinutes` (default 360, 0 = no time limit) or `agent.autoContinueHardMaxTurns` (default 100).
- The patrol checks each topic independently. Its model is `models.supervisor`, falling back to `models.aux`, then the main model; each check times out after 60 seconds and at most 3 run at once.
- **Parking**: a chain with open todos that has been idle for `watchdog.chainAbandonMinutes` (default 30, 0 = off) is parked. Running turns, tasks, queued messages and pending approvals do not count as idle. Unfinished chains are also parked after a restart, and **Stop patrol** parks one manually. Send a message in the topic to resume.
- A topic with a running turn cannot be deleted until that turn is stopped.

### Background tasks (sub-agents)
- `/task <prompt>` or the `spawn_task` tool queues an isolated background agent with its own topic.
- **Sub-agent models** (`tasks.models`, Settings → Models): an optional candidate pool of `{provider, model, hint?}` entries — only providers with a key/connected subscription are offered. The main agent **must pick one explicitly per dispatch** via `spawn_task`'s `model` arg, judging task needs against the labels (user hint, or a self-learned capability note — entries without a hint trigger a one-shot research task whose finding is stored in `model_notes`); list order carries no meaning, an unspecified dispatch falls back to the cheapest-signal entry, and unusable/absent picks fall back to the main model with a visible notice. **Empty list + `tasks.modelsAuto` = fast models auto-derived from your connected providers** (greyed "auto" rows in Settings). Each entry uses its provider's active key, so tasks can spread across subscriptions. The verification turn always stays on the main model, and the task card shows which model ran.
- Contract-based prompts (dispatch gate in the tool description): long/bulky/fresh-attention work only; quick lookups stay in the main loop.
- **Batch verification** (REVIEW_2026-12-07 F1/F3): tasks spawned in the same dispatch share a `batch_id`; a finished task triggers verification only when **every** batchmate has finished (failed/cancelled/timeout count as finished) — one merged verification turn hands the main agent each task's program-recorded report: files touched, file-claim blocks (with the owning task), ERRORS collected from the tool records (failed command, message, occurrence count, and whether a similar call later succeeded; up to 10 distinct errors printed per task, 50 recorded), and OBSERVATIONS extracted verbatim (never truncated away), plus the result text. `task_verify` gains a `continue` verdict — not a failure, does not count toward the 3-revision cap (own limit 2): the runtime refuses it unless files the task touched actually changed since its run (hash-checked), then injects a program-computed `[CONTEXT UPDATE]` (changed files + who changed them + re-read-before-edit rule) followed by your freshly rewritten prompt; `revise` stays the quality-feedback verdict. **Error review is mandatory**: when a task recorded errors, the main agent must call `task_error_review` with a decision (`saved`, `already_covered` or `not_saved`) and a reason for every recorded error. Until then `task_verify` is refused for that task, and a failed task blocks new `spawn_task` calls from the same topic. Whether to save stays the model's judgment; cited experience ids are checked, and decisions are stored on the task. Sub-agents only report and never see this tool.
- **Engineering context**: the main agent passes on what it already knows (stack, likely files, existing patterns, suggested direction, pitfalls) in an advisory `ENGINEERING CONTEXT` section. Sub-agents check those leads and choose the solution themselves; only the contract, acceptance criteria and non-goals are binding.
- **Test scope**: sub-agents are instructed to run only the tests covering their own change, not the full suite or a full baseline. The main agent runs the full suite once in the verification turn, after the whole batch has finished. When no existing test covers a change, the sub-agent adds targeted tests or verifies with the project's existing tools, and lists anything it could not check as `UNVERIFIED`. When the full suite fails, the main agent checks all tasks and their interactions first, and sends a task back only when evidence points to it. This is guidance in the prompts, not enforced by the runtime.
- **Contract enrichment** (REVIEW_2026-12-07 F2): `spawn_task` accepts `user_message_ids` — the runtime inserts those messages' **verbatim text** into the contract (authoritative over the contract on conflict; default: the triggering message), plus relevant **confirmed decisions** retrieved by the program; and `verification_commands` — project-existing checks the **runtime executes** when the task finishes, with exit codes and output tails becoming objective facts (`CHECK: ... → exit N`) in the verification report alongside the sub-agent's self-reported claims.
- **Fleet resilience**: `tasks.livenessTimeoutSeconds` (default 300) — a running task with **no output or tool activity** for that long is wedged (dead connection / hung tool) and is aborted + failed; slow-but-progressing tasks never trip it. `tasks.batchTimeoutMinutes` (default 0 = off) remains as an opt-in hard wall-clock cap. Restart recovery routes rows left `running` by a dead process by content: a topic that already holds a final assistant report goes to `pending_review` (auto-verification finishes the last mile), otherwise the task is marked **`interrupted`** (environmental, not a task failure) — and only rows predating the current process's birth are examined, never live work. Abort propagation reaches in-flight **shell** calls: stop/cancel/liveness kills the whole process tree immediately (same tree-kill as the timeout path) instead of waiting for the next loop step.
- **Shell execution safeguards**: shell `timeoutSec` is clamped to **1..7200** (default 120). A shell call now always settles even when a background child keeps stdout/stderr pipes open; on the Web UI each running shell card shows a per-call **Kill/终止** button that terminates only that shell process tree (the model turn continues with partial output).
- **Parallel execution** (`tasks.maxConcurrent`, Settings → General, 1-8, default 1, applies live): the scheduler keeps up to N tasks running at once. Concurrent write tasks can't collide on files — **program-enforced file claims**: the first running task to write a file claims it, any other running task's `edit_file`/`write_file` on that path is refused with a pointer to the owning task (claims release when the task ends; shell/MCP writes stay best-effort, and the executor contract tells tasks to stay in their named scope). **Refusal is fail-fast by design — no lock waiting** (waiting invites deadlocks and burns the blocked task's step budget and scheduler slot): a blocked sub-agent reports the overlap in its result, the auto-verification turn sees it, and the main agent re-dispatches the contested remainder after the owning task finishes — serialization is the dispatcher's judgment, the runtime only guarantees safety.
- Live progress (tool cards + streaming text) in the Web UI, restored when you open a task that is already running; no permission prompts inside tasks.
- Completion lands in `pending_review` and **auto-starts a main-agent verification turn** (`tasks.autoVerify`, default on): accept closes it; revise sends feedback back for another run (max 3 revisions).
- The default task toolset is write-capable (`tasks.allowWrite=true`, the default): sub-agents get filesystem write tools and shell alongside the full KB chain (`kb_search`/`kb_read`/`kb_outline`/`kb_expand`/`kb_ingest`), with program-enforced file claims and pre-write snapshots; set `allowWrite=false` to seal tasks to read-only + KB.
- KB domain builds (accepted suggestions or high-interest auto-builds) run as **standalone tasks** — their topic is their own parent, so execution and verification never inject into your active conversation.
- `send_to` tool delivers prompts into any topic's inbox — including other sessions (context-affine dispatch).

### File snapshots and undo
- Before `edit_file` / `write_file`, original content is snapshotted per turn; `/undo` restores all files changed in the last user turn of the current topic (with confirmation).

### Tool permissions
- **Manual approval is the built-in default** (the bundled example config overrides it, see `tools.autoApprove` below): write/shell/MCP tools prompt with full args (`Allow <tool> <summary>? [y]es/[n]o/[a]lways this session`); read-only tools (read/search/memory/todo) stay auto-approved. Prefer prompt-free operation? Flip **Settings → General → "Auto-approve all tools"** (`tools.autoApproveAll`, applies live).
- `tools.autoApprove` lists extra always-allowed tool names (`"*"` approves everything). `config.example.json` ships with `["*"]`, and the Web launchers copy it to `config.json` on first run; remove it to get prompts.
- Tools: `read_file`, `list_dir`, `glob`, `grep`, `edit_file`, `write_file`, `shell`, `memory_search`, `memory_save`, `memory_forget`, `todo_read`, `todo_write`, `log_for_user`, `web_search`, `web_fetch`, `kb_*`, `spawn_task`, `task_verify`, `task_error_review`, `send_to`, `model_note_save`, `agent_config`, plus dynamic `mcp__<server>__<tool>` for every connected MCP server.

### Key config
- `dataDir` — local database/cache/log/token directory; configure it in Settings → General, including optional migration during restart.
- `providers` + `models.main` / `models.aux` / `models.supervisor` — provider-agnostic models; `supervisor` is optional and used by the patrol.
- `search.*` — backend, fallback, proxy (`proxyURL`, `proxyAutoDetect`), pre-retrieval, timeouts.
- `kb.*` — `injectTokenBudget`, `injectMinScoreRatio`, `autoBuild` (proactive domain building).
- `tasks.*` — `maxConcurrent`, `allowWrite` (Settings → General toggle; write-capable tasks also get MCP tools), `autoVerify`, `models` (sub-agent model list, Settings → Models).
- `mcp.servers` — MCP servers to connect (stdio `command` or HTTP `url`); their tools are exposed as `mcp__<server>__<tool>`. `enforceFor`/`enforceExtensions` claim workspaces so matching file writes must go through the server's tools while it is connected. Hot-reload via Settings → MCP; failed servers auto-retry with backoff.
- `agent.maxSteps` — tool loop cap (default 200; the final step is a forced wrap-up so capped runs still summarize). `agent.streakWarn` / `agent.streakBlock` (Settings → General, default 3/5) — per-tool consecutive-failure breaker (`edit_file` is counted per file, at most one failure per step, so one bad file never disables edits to others): a change-strategy warning is injected at the warn threshold, further calls to that tool are refused for the rest of the turn at the block threshold, and the failure pattern is recorded as a project-scope observation (never auto-confirmed) so future turns avoid the loop.
- `agent.autoContinue*`, `watchdog.*` — auto-continue budget and patrol thresholds (see *Auto-continue and patrol*).
- `context.loopHardLimitTokens` — optional hard input limit, used only when the model's context window is unknown; otherwise the limit is derived from the window.
- `memory.*` — injection budget, `crossWorkspace` (default false: per-workspace memory isolation), `injectMinScoreRatio` (relevance floor), compaction controls.
- `tools.*` — `maxOutputChars`, `allowOutsideCwd`, `readOnlyPaths` (read-only whitelist outside cwd), `autoApprove`.
- `rules.*`, `catalog.*`, `persona.*`, `language.*`, `router.mode` (`"off"` default / `"auto"`).

See `config.providers.example.json` for provider preset examples.

### Manual validation flow
1. Prepare 2-3 topics (unrelated / overlapping wording / same domain) with canary facts.
2. Interleave within one session every 1-2 turns for 20-30 turns.
3. Check each turn for canary leakage, implicit cross-topic assumptions, and positive-control carry-over correctness.
4. If contamination appears, inspect `/debug context` and `/debug route`.
5. Record cases externally (scenario, turn, source, evidence) for threshold tuning.

### Notes
- Missing provider API key: app still starts and suggests `/login <provider>`; message sends fail gracefully.
- Logs: `<dataDir>/logs/YYYY-MM-DD.jsonl`; DB: `<dataDir>/agent.db`. The current absolute data directory is shown in **Settings → General → Data directory**.
