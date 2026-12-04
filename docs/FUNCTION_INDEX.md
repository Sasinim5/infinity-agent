# Function Index

Scope: routing subsystem (router / embed / topics / text utils). Generated during the M0 routing fix.

## src/router/router.ts

### decide(input)
- **File**: src/router/router.ts:147
- **Description**: Core routing entry. Order: no-topics create → ack rule → similarity ranking → assistant_question rule (with yield) → sticky margin → new-topic threshold → LLM fallback → stay/switch.
- **Side Effects**: Reads DB (topics, messages); may call LLM.
- **System Tags**: #core #routing
- **Risk Level**: HIGH ⚠️
- **Call Relationships**:
  - Called by: CLI main loop (src/index.ts)
  - Calls: looksLikeAck(), looksLikeIndependentQuestion(), rankTopics(), decideByLlm(), normalizeText(), buildTopicRepresentationText(), parseTopicCard()

### rankTopics(queryRepresentation, topics)
- **File**: src/router/router.ts:266
- **Description**: Scores all candidate topics against the query representation and sorts descending.
- **Side Effects**: None (pure scoring, but reads topic messages via getTopicRepresentation).
- **System Tags**: #routing
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: decide()
  - Calls: getTopicRepresentation(), clampScore()

### getTopicRepresentation(topic)
- **File**: src/router/router.ts:287
- **Description**: Returns stored vector for vector backends, else builds text from title/card/recent-8-messages and represents it.
- **Side Effects**: Reads DB messages.
- **System Tags**: #routing
- **Risk Level**: MEDIUM
- **Call Relationships**:
  - Called by: rankTopics()
  - Calls: parseTopicCard(), buildTopicRepresentationText(), blobToFloat32()

### decideByLlm(input, candidates)
- **File**: src/router/router.ts:303
- **Description**: LLM fallback arbiter; validates action/topic_id consistency, returns null on any parse/validation failure.
- **Side Effects**: Network request (model completion).
- **System Tags**: #routing #IO_operation
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: decide()
  - Calls: extractFirstJsonObject()

### looksLikeAck(message)
- **File**: src/router/router.ts:90
- **Description**: True for ≤2-char messages or ack vocabulary (好/嗯/继续/ok...).
- **Side Effects**: None
- **System Tags**: #routing
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: decide()

### looksLikeIndependentQuestion(normalizedMessage)
- **File**: src/router/router.ts:96
- **Description**: True when message ≥6 chars and contains question markers (什么/怎么/为什么/多少/谁/？/what/how/why...). Used to yield the assistant_question rule.
- **Side Effects**: None
- **System Tags**: #routing
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: decide()

### containsReferenceWords(message) / clampScore(score)
- **File**: src/router/router.ts:85 / :105
- **Description**: Reference-word detection for LLM fallback trigger; score clamp to [0,1].
- **Side Effects**: None
- **System Tags**: #routing
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: decide() / rankTopics()

## src/embed/lexical.ts

### LexicalSimilarityBackend.represent(text)
- **File**: src/embed/lexical.ts:30
- **Description**: Term-frequency map from hybrid tokens. defaultNewTopicThreshold = 0.08 (calibrated for short Chinese queries; was 0.35).
- **Side Effects**: None
- **System Tags**: #routing #embedding
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: Router.decide(), Router.getTopicRepresentation()
  - Calls: tokenizeHybrid()

### LexicalSimilarityBackend.compare(query, topic)
- **File**: src/embed/lexical.ts:34
- **Description**: Cosine similarity over term-frequency maps.
- **Side Effects**: None
- **System Tags**: #routing #embedding
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: Router.rankTopics()

## src/util/text.ts

### tokenizeHybrid(input)
- **File**: src/util/text.ts:45
- **Description**: ASCII words (≥2 chars) + CJK bigrams (single CJK chars kept as unigrams).
- **Side Effects**: None
- **System Tags**: #routing #embedding
- **Risk Level**: MEDIUM
- **Call Relationships**:
  - Called by: LexicalSimilarityBackend.represent()

### normalizeText(value) / endsWithQuestion(text)
- **File**: src/util/text.ts:4 / :88
- **Description**: Trim + whitespace collapse; checks trailing ?/？ (drives previousAssistantAskedQuestion in src/index.ts).
- **Side Effects**: None
- **System Tags**: #routing
- **Risk Level**: MEDIUM
- **Call Relationships**:
  - Called by: Router.decide(), looksLikeAck(), topicTitleFromMessage(), CLI main loop

## src/topics/topics.ts

### TopicService.createTopic(sessionId, seedMessage, forcedTitle?)
- **File**: src/topics/topics.ts:63
- **Description**: Creates topic with title from forcedTitle or truncated seed message (40 chars).
- **Side Effects**: Writes DB.
- **System Tags**: #routing #core
- **Risk Level**: LOW
- **Call Relationships**:
  - Called by: CLI main loop (src/index.ts)
  - Calls: topicTitleFromMessage(), store.createTopic()

### buildTopicRepresentationText(topic, card, recentMessages) / parseTopicCard(topic)
- **File**: src/topics/topics.ts:15 / :31
- **Description**: Topic representation text (title + summary + recent messages); safe card_json parser.
- **Side Effects**: None
- **System Tags**: #routing
- **Risk Level**: MEDIUM
- **Call Relationships**:
  - Called by: Router.getTopicRepresentation(), TopicService.refreshTopicRepresentation()

## Change Log

- 2026-12-03: Added session-aware runtime and project-rules/todo/compact features. New `src/context/rules.ts` loads user/project rule files (`~/.infinity-agent/AGENTS.md`, per-directory `AGENTS.md|CLAUDE.md|.github/copilot-instructions.md`) with budget control (`rules.enabled`, `rules.maxTokens`) and truncation notes; context builder injects rules between base system instructions and topic card, and records a `rules` composition entry. Added session commands (`/session`, `/session list`, `/session new`, `/session switch`, `/session rename`) with runtime cwd switching (tools/kb/memory scope/status line follow current session without `process.chdir`). Added topic todo persistence (`topics.todos_json`) with `todo_write`/`todo_read` tools and per-turn "Current todo list" injection (<=600 tokens), plus `/todo` command. Added `/compact` to trigger immediate compaction for current topic and report compacted message/fact counts. Updated README/HANDOFF command and checklist docs accordingly.
- 2026-12-03: Added models.dev catalog integration and key persistence. New `src/model/catalog.ts` loads cache synchronously from `<dataDir>/cache/models-dev.json`, parses provider/model metadata defensively, refreshes in background on TTL expiry (`catalog.enabled`, `catalog.ttlHours`), and supports forced `/model refresh`. Added `src/auth/credentials.ts` to persist API keys at `%USERPROFILE%\.infinity-agent\auth.json` with non-Windows chmod best effort and masked display. Updated model/provider resolution order to config > catalog > presets with catalog metadata backfilling configured model limits, key lookup order (configured env, catalog env list, saved credential), startup missing-key hint, and `/model` picker behavior (key-aware provider list, filter search, 60-item cap, context-window display). Added new commands `/login`, `/logout`, `/keys`, removed `start.bat` session key prompt, and updated README/HANDOFF docs.
- 2026-12-03: Updated `/model` command UX to interactive numbered picker. `/model` now shows main/aux then prompts selection; `/model <filter>` filters by provider/model (case-insensitive) and prompts; `/model <provider>/<model>` keeps direct switching. Added preset model suggestion list in `src/model/presets.ts` (with verification note), provider/key-aware model option aggregation from config + eligible presets (env-key gated, `ollama` always included as local), deduped sorted listing with key status markers.
- 2026-12-03: Pass D implemented. Anthropic adapter now merges consecutive same-role messages and fallback assistant conversion no longer emits unsigned `thinking` blocks (raw Anthropic blocks preserved). Added KB subsystem (`src/kb/chunker.ts`, `src/kb/service.ts`) with domain/node/chunk/history schema, structural chunking, ingest/add/outline/pin/forget/status flows, web-fetch auto-upsert for seeded domains, retrieval injection (`kb N` status + `kb_injection` log), heat/decay, background level expansion, and capacity-based shrinking. Added background task subsystem (`src/tasks/service.ts`) with `tasks` + `inbox` tables, `/task` and `/tasks` commands, `spawn_task` tool, read-only default tool subset, parent-topic notifications, and between-step inbox injection. Added file snapshot + `/undo` support via `file_snapshots`, write-time snapshot hooks, and restore confirmation flow. Added config keys `kb.*` and `tasks.*`, README/config command updates, and help coverage for new commands.
- 2026-12-03: Pass C implemented: multi-provider model config (`providers` + `models.main/aux`) with legacy `provider` mapping and built-in presets; added model factory and Anthropic Messages adapter (stream/tool/reasoning handling, raw block replay). OpenAI-compatible adapter now supports `reasoning_effort`, optional `max_tokens`, no-auth mode (`apiKeyEnv=""`), and retry for 429/5xx. Added runtime `/model` switch/status and main/aux split (main for chat, aux for routing/card/compaction/check). Added grounding stack: web tools (`web_search`, `web_fetch`), pre-retrieval injection + status/logging, shell-error-triggered related search, and date/outdated-data prompt line. Added optional vector memory store (`chunk_vectors`, `fact_vectors`) with async embedding queue, hybrid union scoring (vector+BM25), model-aware re-embed behavior, and `/memory reindex`. Added optional persona/language prompt controls and new provider example config file.
- 2026-12-03: Pass B memory architecture implemented. Added global chunk/fact memory schema (`chunks`, `facts`, FTS5 with pre-tokenized unicode61 bigram text, `tombstones`) and additive migrations; added `MemoryService` (chunk write/merge/split, fact save/search/confirm/forget, injection scoring, core memory prefix, decision-file note lookup). Context builder now injects retrieved memory and confirmed-decision conflict instructions before user message, plus working_state in system context. Added memory tools (`memory_search`, `memory_save`, `memory_forget`) with auto-approval and edit/write post-tool decision notes. Added background compaction scheduling/swap (`topics.working_state`, `messages.compacted`) and new CLI commands `/memory`, `/decide`, `/debug memory`. Added secret redaction for message/tool/log persistence and memory config defaults.
- 2026-12-03: Fixed assistant_question rule contamination (rule now runs after similarity ranking and yields on independent-question form or better-matching other topic ≥0.05); lowered lexical defaultNewTopicThreshold 0.35 → 0.08. Verified via full-conversation replay: 3 contamination misroutes and 4 fragmentation cases eliminated, legit rule-stays preserved.
- 2026-12-03: Added low-confidence LLM arbitration band in Router.decide() (trigger: sticky would hold with current.score < 0.02, or best==current below create threshold; LLM failure falls back to previous sticky/create defaults). Fixes recurring sticky-margin contamination (weather/stocks glued to unrelated topics) and elliptical follow-up splits. Verified with stub-model scenarios A–G (all pass).
- 2026-12-03: Removed the 0.02 floor from the sticky arbitration trigger — any sticky hold (best≠current within stickyMargin) now goes to LLM arbitration, matching the switch path's ambiguity philosophy. Root cause: function-word noise pushed current.score to 0.045 (bun/Mac message), crossing the floor and bypassing arbitration. Verified with stub-model scenarios A–I (all pass), including high-confidence switch staying LLM-free.
- 2026-12-03: Router LLM prompt enriched with current-topic card + previous exchange and top-K candidate summaries; added elliptical follow-up stay preference rule while keeping output contract/validation unchanged. Topic card updater now runs only at message counts 2/6/10n and respects `card_json.titleLocked` set by `/rename`. Fixed TS2345 narrowing by guarding `refreshTopicRepresentation` vector output with `instanceof Float32Array` before `float32ToBlob`.
- 2026-12-03: Pass A update: added `router.mode` (`off` default), `agent.maxSteps`, and `tools.*` config keys; global-tail default changed to `false`. Added streaming OpenAI tool-call parsing + agent tool loop (`src/agent/loop.ts`) with assistant `tool_calls`/`reasoning_content` replay and `tool` role messages. Added built-in tool registry (`src/tools/registry.ts`) with JSON-schema validation, cwd path guards, optimistic file-lock hashes, CRLF-preserving exact edits, per-tool permission prompts, and output truncation. Added `tool_events` table persistence and JSONL `tool_call` logging.

- 2026-12-03: P0 typecheck fixes (14 errors to 0). Root causes: (1) `TopicTodoStatus`/`TopicTodoItem`/`parseTopicTodos` were nested inside `parseTopicCard` body in topics.ts (TS1184 + 6 import errors) - moved to module level; (2) index.ts passed optional `catalogApiKeyEnvs` without fallback - added `?? []` matching existing call sites; (3) index.ts vector-store init accessed `.embedding` via `kind === "vector"` which cannot narrow `UnifiedSimilarityBackend` (`SimilarityBackend.kind` also includes "vector") - switched to ` "embedding" in similarity ` guard; (4) anthropic.ts tool_result conversion accessed `message.tool_call_id` on a union TS failed to narrow - added explicit `message.role !== "tool"` guard. Verified: `bun run typecheck` 0 errors; startup banner OK (routing=off per V1); no-key startup warns cleanly; `/exit` works.

- 2026-12-03: /model picker now shows catalog display names. `ModelCapabilityConfig` gains optional `name`; `mergeModelMetadata` carries `name` through config/catalog merge (config wins); `ModelOption.displayName` rendered as `provider/model (Display Name)` when present and different from the model id. Verified: `kimi-code-plan-cn/kimi-for-coding (Kimi K2.8 Preview)` appears in picker; typecheck clean.

- 2026-12-03: Fixed memory retrieval blind spot for numeric/symbol-only queries. `toFtsOrQuery` yields zero terms for inputs like `1+1=3`/`4.6.1` (tokenizer drops sub-2-char alnum), causing buildInjection to return empty. Added `buildSubstringTerms`/`toLikePatterns` in util/text.ts and a LIKE-based fallback path in `MemoryService.buildInjection` (chunks + facts, scope filters unchanged) used when FTS terms are zero; `memory_search` tool inherits the fix since it reuses buildInjection. Also enriched `memory_save` schema descriptions so the model picks scope deliberately (project for general conclusions/decisions/corrections, topic only when topic-specific). Verified against real DB copy: 1+1=3 recalls the 1+1=2 chunk cross-topic, fact visible in owning topic only, FTS path unaffected; typecheck clean.

- 2026-12-03: Added `search.proxyURL` config (default null) and proxy support in WebClient: `fetchWithTimeout` accepts an optional proxy and all 5 call sites (webFetch, duckduckgo, searxng, brave, tavily) pass `config.proxyURL`. Root cause of search failures: VPN runs as local system proxy (127.0.0.1:7897) which Bun fetch does not use by default; model API traffic stays direct by design. Verified live: webSearch via proxy returns 5 parsed DDG results; typecheck clean.

- 2026-12-03: Added Context7 MCP fallback for web search. New `src/tools/context7.ts`: dependency-free MCP streamable-HTTP client (JSON-RPC initialize/session/SSE-parse, `resolve-library-id` then `query-docs` - note Context7 renamed tools; discovered via live tools/list). `WebClient.webSearch` now wraps the primary backend: on any failure and `search.fallbackBackend === "context7"` (new config, default context7, "off" disables), it returns a single `[context7] <libraryId>` result with the docs text as snippet. Optional `CONTEXT7_API_KEY` env for higher rate limits (anonymous works). Proxy (`search.proxyURL`) is honored. Verified live: resolves /websites/dev_epicgames_unreal-engine and returns docs; fallback chain DDG-fail -> context7 works; fallback=off propagates errors; typecheck clean.

- 2026-12-03: Added Windows system-proxy auto-detection. New `src/util/sysproxy.ts` reads Internet Settings via reg.exe (ProxyEnable + ProxyServer, handles host:port and per-protocol forms, never fails startup). New `search.proxyAutoDetect` config (default true): at startup, when `search.proxyURL` is null, the detected proxy is used; explicit config always wins. Banner prints `search-proxy=<url> (system)` when auto-detected. User config.json switched from hardcoded proxyURL to autodetect (VPN port changes now tracked automatically). README search section documents proxy/fallback settings and marks them as per-machine items to expose in future TUI/WebUI settings. Verified: detect returns http://127.0.0.1:7897, banner line correct, typecheck clean. Also added config.json to .gitignore (machine-specific settings must not be committed).

- 2026-12-03: Persist last selected main model across restarts. New `src/util/runtimeState.ts` (load/save `data/runtime-state.json`, failure-safe). Startup restores `mainModel` from runtime state over `config.models.main` and falls back to the config default if the saved selection fails to build (provider/key removed). `switchMainModel` (single choke point for both the picker and direct `/model provider/model` paths) now saves the selection and reports `(saved)` instead of `(process-only)`. Verified round-trip: config default -> switch persists -> restart restores; typecheck clean.

- 2026-12-03: Distilled plan-feature-v3 + debug-analysis into the task tool layer. `spawn_task` description now carries the dispatch gate (dispatch only when fully specifiable AND long-running/bulky-output/fresh-attention; veto list for quick lookups, context-dependent, interactive, ungranted writes) and the mandatory contract prompt format (SYSTEM CONTRACT / EXECUTION PLAN 3-6 goal steps / ACCEPTANCE CRITERIA / NON-GOALS; BUGFIX prepends ROOT CAUSE with alternatives ruled out, one minimal fix). `tasks/service.ts` prepends an EXECUTOR_CONTRACT preamble (minimum work, feature-local, no refactoring/abstractions, preserve invariants, no user questions, result must report what-done + per-AC satisfaction + deviations) to every task prompt; memory chunks keep the raw prompt to avoid boilerplate pollution. Task-done inbox notice now reminds the main agent to verify against ACCEPTANCE CRITERIA. Dispatch design recorded in architecture 6.2. typecheck clean.

- 2026-12-03: Added mandatory task verification + revision loop (L3 enforcement). Task status machine extended: executor success now lands in `pending_review` (not done); new `task_verify` tool (auto-approved, main-agent only) with verdict accept -> `accepted` / revise+feedback -> feedback appended to the task topic and status back to `queued` so the executor re-runs on the same topic with full history (max 3 revisions via new `tasks.revision_count` column + migration). While any task is pending_review, `buildPendingVerificationBlock` is injected at the TOP of the main context prefix (builder input `pendingVerificationsBlock`) forcing the main agent to verify before relying on results. Sub-agents cannot call task_verify/spawn_task (not in their tool sets). Verified with a 9-case state-machine script (no model): transitions, feedback persistence, cap enforcement, refusal paths; typecheck clean.

- 2026-12-04: Fixed task result capture for step-capped runs (found by first live spawn_task). AgentLoopResult gains `exhausted` (true when the loop fell through maxSteps without a natural final answer). executeTask now prefers `loopResult.finalText` (the actual final report) over the concatenation of all narration deltas, and appends an `[INCOMPLETE: hit the N-step cap...]` marker when exhausted - previously a 25-step research task that hit the cap stored only its 159-char opening narration as the result while all findings sat unused in tool events. Also `topicTitleFromMessage` strips leading markdown markers (#, >, -) so task topics spawned from markdown prompts get clean titles. typecheck clean. Note: running web server needs restart to pick this up.

- 2026-12-04: Added read-only path whitelist (`tools.readOnlyPaths`). New `assertPathReadable` in util/paths.ts: outside-cwd targets are allowed for READ tools when under a configured root, with the same lexical+realpath anti-symlink checks per root; write tools (edit_file/write_file) and shell stay strict-cwd. `resolvePath(input, readOnly)` switches read_file/list_dir/glob/grep to the readable assertion. Wired through both ToolRegistry construction sites (app/session.ts main sessions, tasks/service.ts sub-agents via new constructor param). Config parses `tools.readOnlyPaths` with %VAR% env expansion; example config documents it; user config seeded with D:\herocompany and %LOCALAPPDATA%\Programs. Verified 5/5: whitelisted read/list work (incl. the exact file that failed yesterday), non-whitelisted outside path rejected, write to whitelisted dir still rejected, inside-cwd unaffected; typecheck clean. Running web server needs restart to pick up.

- 2026-12-04: Live task progress streaming (A+B). TaskService gains `onTaskLive` hook emitting content.delta / tool.start / tool.end (with callId pairing - loop.ts onToolEvent now carries callId) during executeTask; events are ephemeral (never persisted, final result still lands at completion). server/index.ts broadcasts them as WS `task.tool.start` / `task.tool.end` / `task.stream.delta` (sessionId+taskId+topicId). web/public/app.js renders a per-topic live buffer (task-live card: pulsing header, tool cards reusing turn card styles, streaming markdown bubble) only when the task topic is on screen; buffer dropped on task.event done/failed and history reloads; re-attaches after renderHistory wipes. CSS in index.html. Verified end-to-end with stub-model executeTask: 7/7 (pending_review landing, all event kinds, callId pairing, ok+preview, finalText result); typecheck clean; app.js syntax ok. NOTE: docs/web/PROTOCOL.md has pre-existing encoding corruption (non-UTF8 bytes from PS writes) - protocol addition recorded here instead: three new server->client events task.tool.start/task.tool.end/task.stream.delta with {sessionId, taskId, topicId, callId?, tool?, argsSummary?, ok?, outputPreview?, durationMs?, text?}. Web server restart required.

- 2026-12-04: Implemented send_to (context-affine dispatch foundation, architecture 6.1/19). New auto-approved `send_to` tool: delivers a self-contained message into any topic's inbox - including topics in OTHER sessions - resolved by session id-prefix/name + topic id-prefix/title-substring, sender tagged `session:<name>`, priority info|steer. Delivery rides the existing inbox machinery: injected at the target topic's next turn start (session.ts turnUserMessage prefix) or next step boundary of a running turn (consumeNotifications). Serial by design: per-topic turns are exclusive and inbox is FIFO, so related follow-up work routed to the context-owning session executes in order - no parallel-edit hazard. Wired via onSendTo callback in app/session.ts. Verified 6/6: cross-session delivery by name+title, pending inbox row with sender, consumed format, drain-after-consume, clean errors for unknown session/topic; typecheck clean. Web server restart required.

- 2026-12-04: grep tool now accepts a file path (single-file grep mode) instead of failing ENOTDIR scandir - models naturally pass file paths (observed 2 failures in first real sub-agent run). Stat-checks basePath; if file, greps that file with the same glob/byte/result caps and relative-path prefixes. Verified live: grep 'CREATE TABLE' src/store/db.ts returns matches; typecheck clean.

- 2026-12-04: Auto-verify turns (tasks.autoVerify, default true). Task completion no longer waits for a user message: server/index.ts onTaskEvent (state=done) invokes ws.tryAutoTaskVerifyTurn, which acquires the per-session turn lock (returns false when busy - inbox notice then waits for the next natural turn), force-targets the parent topic, and runs a main-agent turn with an explicit verify instruction (review result vs ACCEPTANCE CRITERIA, then task_verify accept/revise). The revise loop closes autonomously, bounded by MAX_REVISIONS=3. CLI unchanged (nag block on next turn). Verified end-to-end with stub model+runtime: task auto-accepted via verification turn, turn.start/end broadcast, verify instruction delivered, busy-session guard returns false; typecheck clean. Web server restart required.

- 2026-12-04: Fixed stale-view-after-sleep/background (user had to manually refresh to see auto-verify turns). Client WS: (1) socket-identity guards on all handlers so a stale socket's events can't schedule reconnects or dispatch into the current session; (2) new ensureFreshConnection() on visibilitychange/focus/online - server pings every 30s so >40s of frame silence means dead, reconnect immediately instead of waiting for the throttled 15s-interval/75s watchdog (browser background tabs throttle setInterval, and machine sleep freezes it entirely). Server side verified solid (30s app ping + idleTimeout 255; broadcasts had live sockets during the verify turns).

- 2026-12-04: KB self-seeding at the tool layer (5.7.2 without router, replacing the manual-seed cold start). onWebPageFetched on an unknown content host now auto-creates the domain (seed=host), ingests the page as L2 with a heuristic source tier (official-docs patterns -> 1, community -> 3, default 2), and fires a one-time background sitemap outline fetch (sitemap.xml -> up to 150 L1 outline nodes, section-relevant URLs ordered first; attempt recorded in kb_fetch_counters so a missing sitemap is never refetched). Junk hosts (localhost/IP/no-dot) ignored. Also implemented the missing `kb_expand` tool (5.7.6): model-invoked force-expansion of an outline/section node to L3 full text in the background, daily fetch budget enforced. Verified 10/10 with stub fetchApi: auto domain+seed, L2 tier, outline ordering, single-fetch guard, junk filtering, tier heuristics, expandNode L3 creation; typecheck clean. Web server restart required.

- 2026-12-04: KB seeding now also triggers on web_search (not just web_fetch). New KbService.onWebSearchResults stores top-5 results as L1 pointer nodes (title+URL+snippet, heuristic tier, idempotent by domain+url+level) and auto-creates domains (+ one-time sitemap outline) for unknown content hosts; WebClient gains onWebSearchResults fired on primary AND context7-fallback results, wired through the registry for main sessions and sub-agents. Also fixed L1-layer search invisibility: outline/pointer nodes previously had no FTS chunks so kb_search could never hit the outline level (5.7.1 requires outline-first retrieval) - sitemap outline, manual outline, and search pointers now index a title(+snippet) chunk. Verified 5/5: 2 auto domains (localhost skipped), tier heuristics, idempotent re-seed, kb_search hits pointer; typecheck clean. Web server restart required.

- 2026-12-04: KB freshness self-judgment (5.7.4 hit-triggered re-verify). New maybeRefreshStale: retrieval hits (kb_search internal loop) and kb_read check the node's expires_at; stale non-disputed L2/L3 nodes with http(s) sources are re-fetched in the background (shared daily fetch budget, in-flight dedup via refreshingNodes set). The upsert path then judges as designed: identical content just extends freshness, changed content updates with kb_history versioning, lower-tier sources would mark disputed. Verified 5/5: stale node re-fetched exactly once, freshness extended, fresh node not re-fetched, change recorded in history; typecheck clean. Web server restart required.

- 2026-12-04: KB domain suggestions v1 (architecture 20 user-gated proactive building). kb_domains gains build_state (none/suggested/building/built/dismissed) + build_task_id (migration). Auto-created domains land as suggested; manual domains stay none. KbService: listSuggestions (lazy building->built flip when the build task is accepted), getSuggestion/markSuggestionBuilding/dismissSuggestion, buildDomainContract ([kb-build:domain_id=N] marker, SYSTEM CONTRACT >=5 key pages from the domain, 3-question kb_search verification AC, no-other-domains non-goal). REST: GET /api/kb/suggestions, POST /api/kb/suggestions/:id/accept (spawns the build task via taskService into the session's most recent topic, broadcasts kb.changed), POST .../dismiss. Web UI: KB pane suggestion cards (accept/dismiss/building state) loaded with loadKb + refreshed on task.event and kb.changed; i18n zh/en keys. Verified 9/9: suggested listing, contract marker, building state, non-suggested rejection, built flip+exclusion, second-domain suggest, dismiss, no re-suggest, manual domain unsuggested; typecheck+syntax clean. Web server restart required.

- 2026-12-04: KB proactive building v2 (architecture 20 three-branch complete). New KbService.evaluateAutoBuild fired from buildInjection (every main turn, fault-isolated): suggested tier-1 domains with >=5 related user messages in 3 days (domainKeywordVariants: docs/dev prefix strip + engine-suffix strip, e.g. unrealengine matches unreal) auto-start their build task via the onAutoBuild host hook (wired in SessionRuntime.create: spawns task into the session's most recent topic + kb_autobuild log) and are marked building; 6h quiet period after any kb-build task prevents chain triggers; tier-3/uncertain domains stay user-gated suggestions; kb.autoBuild config (default true) disables. REST dismiss on a building domain now also cancels its build task. Verified 6/6: auto-start with reason, building mark, tier-3 stays suggested, quiet period, config off; typecheck clean. Web server restart required.

- 2026-12-04: README rewritten as a proper repo front page: project pitch (never-forget memory / self-growing KB / verified sub-agents), highlights, quickstart (CLI+Web), architecture sketch, docs map, honest status; reference sections preserved and corrected (model switch now persists, KB section covers self-seeding/judgment/suggestions/auto-build, tasks cover contract dispatch + live progress + auto-verify loop + send_to, tools list adds kb_expand/task_verify/send_to, config keys updated incl. readOnlyPaths/kb.autoBuild/tasks.autoVerify/maxSteps wrap-up).

- 2026-12-04: Fixed topic cards never updating (topics stuck at 'New topic'). Root cause: the aux model was built from raw config (models.aux ?? config.models.main) ignoring the runtime-state main restore - after switching main to DeepSeek (Kimi balance dead), aux stayed on Kimi and every card generation failed with 402, warnings going to stdout only. Fix in app/context.ts: when models.aux is not explicitly configured, aux is built from the EFFECTIVE mainSelection (incl. runtime-state restore), honoring the documented 'aux follows main' semantics; card-update failures now also log to JSONL (source=topic-card). Verified live: aux=deepseek-flash available, generateTopicCard on a real 'New topic' produced 'Unreal C++ Library Loading Guide'; typecheck clean. Existing 'New topic' topics will self-heal at the next 2/6/10n checkpoint turns.

- 2026-12-04: Per-session message queue replaces busy rejection (was: composer disabled workspace-wide while a turn ran, so a new topic in the same workspace showed 'waiting for current turn' and could not send). Server (ws.ts): pendingSends FIFO per session - message.send while busy now enqueues (turn.queued to sender + turn.queue count broadcast) and drains automatically in runTurn's finally via the extracted startTurn(); turn.start now carries text + queueRemaining (queued and auto-verify turns render their user bubble correctly); message.abort also clears the session queue ('stop means stop'). Frontend: composer never disables for busy (only no-session), send works while busy, queue count in the status line, turn.queued toast, pendingUserText falls back to turn.start text. Verified 8/8: lock held -> queued (no rejected), count broadcast, drain starts queued message with text, abort clears queue and cleared messages never run; typecheck + app.js/i18n syntax clean. Web server restart required.

- 2026-12-04: Parallel turns within a workspace (explicit topics). SessionRuntime: ToolRegistry construction extracted to buildToolRegistryForTurn(getTopic, getEvents) - explicit-topic turns build a per-turn registry (spawn_task/todo callbacks resolve the TURN's topic, confirm resolves the TURN's events) and never mutate shared currentTopic/turnEvents/coreMemory cache (computed locally); abortActiveTurn(topicId?) with a parallelAborts map; default implicit path uses the shared registry unchanged. ws.ts: locks keyed sessionId:topicId (implicit sends hold the whole-session lock and exclude everything; explicit sends exclude only same-topic and implicit); queue drain scans for ALL startable messages preserving per-topic order while allowing cross-topic parallelism; turn.end uses forceTopic for parallel turns; abort finds locks by turnId and aborts the topic's controller. Frontend: busy computed dynamically from state.turns (hasActiveTurn), mountLiveTurn attaches every unfinished turn of the viewed topic, per-topic running dots, abort targets the viewed topic's turn. Verified: session-level 7/7 (parallel turns complete, zero cross-contamination, spawn_task parent topics prove registry isolation, currentTopic untouched, true time overlap) and ws-level 5/5 (parallel starts, same-topic refused, slot freed per topic); typecheck + syntax clean. Web server restart required.

- 2026-12-04: Memory/KB panels now refresh live. Previously memory.changed/kb.changed only broadcast on REST writes, so turn-driven writes (exchange chunks, memory_save facts, KB auto-seeding during web_search/web_fetch) never refreshed the panels until the user clicked them. runTurn now broadcasts memory.changed + kb.changed alongside topics.changed at every turn end; task.event done/failed broadcasts the same pair (sub-agent writes). Frontend handlers already existed (reload only when the pane is open, so zero cost when closed). typecheck clean. Web server restart required.

- 2026-12-04: Sidebar topic list now shows user-created topics only. Task/system topics (spawn_task, KB build, auto-triggered builds) were cluttering the list - renderTopics filters out isTaskTopic entries (the flag already existed server-side) and the active count reflects the filtered set. Task topics remain fully accessible via the tasks panel's openTopic button (openTaskTopic -> selectTopic works for any id). Frontend-only change; refresh to apply.

- 2026-12-04: Hidden topics get a home: a collapsible 'System topics (N)' group at the bottom of the sidebar topic list. renderTopics splits user topics (main list) from isTaskTopic entries (collapsed group, expanded on click, persisted via localStorage ia.showSysTopics); rows reuse the standard topic row (with the task badge restored inside the group) and open normally via selectTopic. i18n zh/en + toggle styles. Refresh to apply.

- 2026-12-04: Fixed composer stuck on 'waiting for current turn'. Root cause: state.turns entries whose turn.end was never received (server restart or WS drop mid-turn) stayed done=false forever; onHello rebuilt state.busy from the server's activeTurns but never reconciled state.turns, so hasActiveTurn() was permanently true. onHello now marks local turns not present in the server's active-turn snapshot as done and removes their DOM/state. Refresh to apply.

- 2026-12-04: Todo auto-clear + standalone KB build tasks. (1) setTopicTodos now clears the list when every item is done (and on empty writes) - completed rounds no longer linger in the panel or the per-turn injection. (2) New TaskService.createStandaloneTask: the task's own topic doubles as its parent, so inbox notices and the auto-verify turn stay inside the task topic instead of the user's active conversation; REST KB-suggestion accept and the interest auto-build hook both use it (user-triggered spawn_task keeps the explicit parent). Verified 7/7: mixed kept, all-done cleared (json null), empty cleared, standalone parent==topic, regular task parent intact; typecheck clean. Web server restart required.

- 2026-12-04: Multi-key API pools (key = subscription). CredentialStore v2: per-provider key pools ({keys:[{id,key,label,addedAt,lastModel}], activeId}) with transparent v1 migration; addKey (dedup by key material)/removeKey (active reassigned)/setActiveKey/rotateActiveKey (cycle)/setKeyLastModel/getKeyLastModel; resolveApiKey keeps env precedence then active pool key; legacy save() delegates to addKey. REST: GET /api/keys now includes per-provider key pools; POST /api/providers/:id/keys (add), POST .../keys/rotate, POST .../keys/:keyId/activate, DELETE .../keys/:keyId - activate/rotate also switch the main model to that key's lastModel (recorded on every switchMainModel). Web UI: topbar key pill next to the model pill (popup lists all keys with last-used model, click activates + model follows); Settings providers show the full key pool per provider (active radio, label, lastModel, delete) with label field on add; quota/rate-limit turn errors show a toastAction offering one-click key rotation. Verified 12/12 backend (migration, add, activate, rotate wrap, remove-reassign, persist v2, env precedence); typecheck + syntax clean. Web server restart required.

- 2026-12-04: ChatGPT + Google Gemini subscription providers via OAuth PKCE browser flow. src/model/oauth.ts: shared PKCE infra (loopback callback server, S256, token exchange json/form, refreshOAuthTokens, OAuthCredential JSON stored as key material, flow registry with TTL). src/model/chatgpt.ts: ChatGPTModel against chatgpt.com/backend-api/codex/responses (Responses API, SSE-only, store=false, chatgpt-account-id from JWT, originator codex_cli_rs, fixed callback port 1455, client app_EMoamEEZ73f0CkXaXp7hrann) with auto token refresh persisted via CredentialStore.updateKeyByMaterial. src/model/gemini.ts: GeminiModel against cloudcode-pa.googleapis.com/v1internal (gemini-cli public client 681255809395 + public secret, ephemeral callback port, loadCodeAssist/onboardUser project provisioning persisted in credential JSON, Gemini contents/functionCall/functionResponse mapping, synthesized gemini_<name>_<n> tool-call ids). src/model/sse.ts: shared SSE iterator. presets: new types openai-oauth/google-oauth + chatgpt/google providers with model suggestions. factory: OAuth cases + persistApiKey runtime hook; FIX key resolution short-circuit - OAuth providers with empty apiKeyEnv now resolve from the key pool (copilot was silently broken by this). rest.ts: POST/GET /api/providers/:id/oauth-flow[/:flowId] for chatgpt|google. UI: Login with ChatGPT/Google buttons with waiting state + polling; key pill picks them up automatically as pool keys. Verified 19/19 (flow start, authUrl shape, PKCE, state validation, exchange/refresh error paths hit real endpoints, adapter construction); typecheck + syntax clean. Web server restart required.

- 2026-12-04: Runtime proxy configuration. REST PUT /api/config/search {proxyURL, proxyAutoDetect}: validates scheme (http/https/socks5/socks5h), updates ctx.config.search in place (shared by reference with search tools and OAuth flows), ctx.modelRuntime.proxyURL, persists to config.json via patchConfigFile, rebuilds the main model immediately; empty URL + autoDetect re-detects the Windows system proxy at runtime (startup parity). Web UI: Settings > General gains a Network proxy section (URL input + auto-detect checkbox + save) with immediate apply; config view shows search.proxyURL. Note: aux model keeps its startup proxy until restart (main model rebuilds live).

- 2026-12-04: Network settings section. Settings gains a dedicated Network nav tab (moved proxy config out of General): effective-proxy status line, proxy URL input, auto-detect checkbox, Save (PUT /api/config/search) and new Test button (POST /api/config/search/test - fetches google generate_204 through the candidate proxy with 8s timeout, returns ok/status/latency; verified direct=timeout vs proxy=204 in 222ms).

- 2026-12-04: Key-masking audit + hardening. Verified no endpoint returns raw key material (GET /api/keys and all key mutations return listKeys/masked only; WS hello carries routerMode only; /api/config passes redactUnknown; 500s pass redactSecrets). Hardening: redactSecrets now also covers Google ya29.* access tokens and JWTs (eyJ...); settings key input is now type=password; maskApiKey renders OAuth JSON material as 'oauth token'.

- 2026-12-04: Mid-turn steer (opencode-style input while the agent works). message.send gains mode:'steer' - when a turn is active on the exact session+topic, ws routes the text into SessionRuntime.queueSteer instead of the queue and broadcasts turn.steer (all clients render the interjection live with a badge, assistant stream re-mounted below it to keep chronology). The agent loop already consumed notifications at every step boundary; SessionRuntime.consumeNotifications now also drains the steer inbox there, persists each steer as a user message (history keeps it), logs steer_injected, and wraps it in a [User interjection] marker. Steers that arrive after the loop's last step surface via TurnEvents.onSteerLeftover and are re-queued by ws as a fresh turn (no message loss). UI: busy+Enter=steer, busy+Alt+Enter=queue, idle=normal; composer busy line shows the hint; sendBtn no longer passes the MouseEvent as mode. Verified 6/6 loop-level (injection at step boundary, chronological order after tool results, marker, normal finish, no-steer no-op); typecheck + syntax clean. CLI steer not included (blocking stdin - separate work).
