# 交接文档：Infinity Agent（给接手的 agent / 测试者）

> 日期：2026-12-03 ｜ 状态：**全部代码均为盲写，从未编译或运行过**。
> 接手者的第一任务：让它编译通过、跑起来，再按第 4 节逐项测试和修复。

---

## 1. 项目是什么
一个自研的命令行 coding/通用 agent（TypeScript + Bun），核心目标：
- **多 session 不失忆**：所有 session/topic 共享一个全局记忆库（SQLite）。
- **更聪明**：每条消息发出前，由程序（不是模型）自动检索并注入相关记忆、知识库片段、必要时的联网搜索结果。
- **决策一致性**：用户确认过的决定会被检查，冲突时在**回答末尾**提醒。

设计依据见 `docs/architecture.md`（**先读第 14 节**，那是最新方向；第 0~13 节是历史设计，部分已被第 14 节推翻，例如自动路由默认关闭）。
函数索引和变更日志见 `docs/FUNCTION_INDEX.md`；M0 路由测试记录见 `docs/M0_ROUTING_VALIDATION_2026-12-03.md`。

## 2. 已实现的模块（按开发轮次）
| 轮次 | 内容 | 主要文件 |
|---|---|---|
| M0 | 隐藏 topic + 自动路由（**默认关闭**，`router.mode: "auto"` 可开启）、`/debug route|context|check` 串台检测 | `src/router/`, `src/debug/check.ts` |
| A | agent 循环 + 工具调用；工具：read_file/list_dir/glob/grep/edit_file/write_file/shell；权限确认、乐观锁、只读文件提示 `p4 edit`；手动 topic（`/new` `/topic` `/topics` `/rename`） | `src/agent/loop.ts`, `src/tools/` |
| B | 记忆层：一问一答切片（chunks）、facts（纠正/偏好/决定，proposed→confirmed）、FTS5 中文二字切分 + OR 查询 + 混合打分、注入预算、冲突提醒块、敏感信息脱敏、防投毒、后台压缩（topic card + working_state）；`/memory` `/decide` `/debug memory` | `src/memory/service.ts`, `src/topics/topics.ts`, `src/util/redact.ts` |
| C | 多供应商（openai-compatible + anthropic，预设见 `src/model/presets.ts`，main/aux 两个角色，`/model` 切换）；重试；`web_search`/`web_fetch`；程序触发的预检索与工具报错搜索；可选向量检索（需手动装 `@huggingface/transformers`）；可选人格/语言 | `src/model/`, `src/tools/web.ts`, `src/memory/vectors.ts` |
| D | 知识库（领域/大纲→章节→全文三级、热度展开、容量收缩、来源等级与"有争议"、注入）；后台任务 + inbox；文件快照与 `/undo`；Anthropic 消息转换修正 | `src/kb/`, `src/tasks/service.ts` |
| E | session 管理（`/session *`）、项目规则注入（`/rules`）、topic todo 工具与注入（`todo_write`/`todo_read`/`/todo`）、手动压缩（`/compact`） | `src/index.ts`, `src/context/rules.ts`, `src/context/builder.ts`, `src/topics/topics.ts`, `src/tools/registry.ts` |

**未做**：TUI/Web UI、MCP server 模式、团队共享、自动化 eval（12.5，可选）。

## 3. 启动步骤
1. 安装 Bun（家里电脑）。
2. 双击 `setup.bat`：`bun install`（只装 typescript 和 @types/bun）→ `bun run typecheck` → 启动。
   - 类型检查失败会生成 `typecheck.log`，**先修到 0 错误**。
3. 之后用 `start.bat` 启动。首次会从 `config.example.json` 复制出 `config.json`。
4. 设置 API key 环境变量（如 `KIMI_API_KEY`）或启动后使用 `/login <provider>` 保存到本机凭据文件。
5. 数据在 `./data/`（`agent.db` + `logs/*.jsonl`）。测试想从头来过就删掉 `data/`。

## 4. 测试清单（按优先级，逐项打勾）

### P0 能跑起来
- [ ] `bun run typecheck` 0 错误（盲写代码，预计会有若干类型错误）
- [ ] 启动无异常，banner 显示 model / similarity / session
- [ ] 不设 API key 也能启动，发消息时给出清晰错误而不是崩溃
- [ ] 普通对话能流式输出；Ctrl+C 能中止当前回答并回到提示符；`/exit` 退出

### P1 模型接入（重点核实，代码里都是假设）
- [ ] Kimi For Coding：`https://api.kimi.com/coding/v1` + `kimi-for-coding` 能对话（若 401/403，检查是否需要特定 header，可在 `providers.<name>.headers` 配置）
- [ ] 流式 `reasoning_content` 被正确收集（`showReasoning: true` 时能看到）
- [ ] **工具调用**：让它"读一下 README.md 总结"→ 出现 `[tool] read_file`；多步工具循环正常结束；Kimi 在工具循环中回传 `reasoning_content` 不报 400
- [ ] usage（token 数）能显示在状态行
- [ ] `/model` 显示 main/aux 并提供编号选择；`/model <filter>` 过滤选择；`/model <provider>/<model>` 直接切换生效
- [ ] `/model refresh` 可强制刷新 models.dev，失败时保留缓存并写入 warning 日志
- [ ] `/login [provider]`、`/logout <provider>`、`/keys` 工作正常；重启后已保存 key 仍可用（`%USERPROFILE%\.infinity-agent\auth.json`）
- [ ] （可选）其他预设：deepseek、openrouter、ollama、anthropic —— **预设里的 URL 都要核实**
- [ ] Anthropic：thinking + 工具循环不报错（签名回传）

### P2 工具层
- [ ] edit_file：唯一匹配才替换；0/多处匹配时报错带行号；CRLF 文件改完仍是 CRLF
- [ ] 读后文件被外部修改 → edit 被拒并要求重读
- [ ] write_file 覆盖未读过的文件 → 被拒
- [ ] shell：Windows 下走 powershell；超时会被杀；退出码正确
- [ ] 权限确认 y / n / a 三种都正常；n 时模型能看到 "user denied"
- [ ] cwd 外的路径被拒（除非 `tools.allowOutsideCwd`）
- [ ] 切换 session 后工具 cwd 跟随新 session（不调用 `process.chdir`）
- [ ] `/undo` 能恢复上一轮改过的文件，新建的文件被删除

### P3 记忆层（核心价值）
- [ ] 每轮对话后 `chunks` 表有新行；短问答合并到上一条
- [ ] **跨 topic 回忆**：topic A 里讨论某事 → `/new` → 问相关问题 → 状态行 `mem N>0`，回答用上了 A 的内容；`/debug memory` 能看到注入条目和分数
- [ ] 中文检索：两字词（如"缓存""路由"）能命中
- [ ] 决定确认：模型调用 `memory_save` 存决定为 proposed；说"就这样定了"后变 confirmed；`/decide`、`/memory confirm <id>` 也可以
- [ ] **冲突提醒**：确认一个决定后，在新 topic 提出相反的要求 → 回答**末尾**出现 "⚠ Possible conflict with earlier decisions"；无冲突时不出现
- [ ] 改文件时附带该文件相关的 confirmed 决定
- [ ] `/memory forget <id>` 后不再被检索到（墓碑）
- [ ] 敏感信息：消息里带 `sk-xxxx...` 之类，入库后变 `[REDACTED]`
- [ ] 后台压缩：长对话（或把 `memory.compaction.contextBudgetTokens` 调小测试）触发 `↻ compacted`，期间不卡顿；之后上下文只含卡片 + working_state + 最近几轮
- [ ] `/compact` 可立即触发当前 topic 压缩，输出 compacted message 数和提取 facts 数
- [ ] `todo_write/todo_read` 与 `/todo`：写入后每轮会在用户消息前注入 "Current todo list"（<=600 token）
- [ ] 串台检查：用 `/debug check`，确认注入的记忆没有把无关内容带进回答（标准见 architecture 12.7）

### P4 联网搜索
- [ ] 问"xxx 最新版本是多少" → 状态行 `web N`，回答引用 URL
- [ ] DuckDuckGo HTML 解析是否还有效（**最可能失效的点**；失效就换 searxng/brave/tavily 或修正解析）
- [ ] 让 shell 跑一个会报错的命令 → 工具结果后附 "Related search results"
- [ ] 搜索超时不阻塞（`search.timeoutMs`）

### P5 知识库
- [ ] `/kb domain add <name> <host>`；`/kb ingest <本地目录> <name>` 增量导入；`/kb` 显示各级节点数和容量
- [ ] 提问时状态行 `kb N`，注入块带 `[KB #id · domain · tier · source]`
- [ ] `/kb add <url>`、`/kb outline <domain> <url>` 正常；热度高的大纲节点会在后台展开
- [ ] 超过 `capacity_chunks` 时冷节点被收缩，pinned 不被收缩
- [ ] 同一 URL 内容变化：高等级来源覆盖并写 kb_history；低等级来源标记 disputed

### P6 后台任务
- [ ] `/task <prompt>` 创建任务，前台可继续聊天；完成后出现 `[task #id done]`，父 topic 下一轮收到通知
- [ ] 任务默认只读（不能改文件）；`/task cancel <id>` 生效；`/tasks`、`/task show <id>`

### P7 可选功能
- [ ] 向量检索：`bun add @huggingface/transformers`，`embedding.backend: "transformers"`（首次会下载模型）→ 检索质量对比；`/memory reindex`
- [ ] 人格 / 语言策略（`persona.enabled`、`language.thinking: "en"`）
- [ ] 自动路由：`router.mode: "auto"`，按 `docs/M0_ROUTING_VALIDATION_2026-12-03.md` 的方法复测

## 5. 已知风险与需要重点检查的代码
1. **类型错误**：盲写，`tsc` 一定要先过。
2. `src/model/openai-compat.ts`：流式 `delta.tool_calls` 按 index 拼接的假设；`finish_reason` 何时给出；Kimi 是否接受 `reasoning_content` 字段回传。
3. `src/model/anthropic.ts`：SSE 事件形态、thinking 签名回传、同角色消息合并。
4. `src/tools/web.ts`：DuckDuckGo HTML 正则解析很脆；HTML→文本转换质量。
5. `src/memory/service.ts`：混合打分权重、时间衰减、注入预算是拍脑袋的初值，需按实测调整。
6. `src/topics/topics.ts` 压缩：消息"对"的边界按 `keepRecentExchanges*2` 粗略处理；压缩 prompt 输出 JSON 的健壮性。
7. `src/kb/`：结构切分是正则启发式；"被记忆引用的节点不收缩"用字符串匹配。
8. `src/tasks/service.ts`：并发、取消、任务输出不刷屏。
9. 数据库迁移：多轮开发都往 `store/db.ts` 加了表和列；老 `data/agent.db` 可能有历史残留——**测试前建议删掉 `data/` 重新开始**。
10. Windows：路径分隔符、PowerShell 编码（中文输出乱码时检查 `[Console]::OutputEncoding`）。

## 6. 给接手 agent 的工作约定
- 先读：本文件 → `docs/architecture.md` 第 14 节 → `README.md` → `docs/FUNCTION_INDEX.md`。
- 修复顺序：P0 → P1 → P2 → P3，前一级不通过不要做后一级。
- **小步修改**，每次改完跑 `bun run typecheck`，再实际运行验证对应测试项。
- 每修一个问题，在 `docs/FUNCTION_INDEX.md` 变更日志追加一条；测试结果记到 `docs/TEST_LOG_<日期>.md`（现象 / 根因 / 修复 / 验证）。
- 不要改变已确定的产品决策（architecture 第 14 节 V1~V7）：自动路由默认关、记忆全局共享、决定两态、冲突提醒在末尾。需要改时先问用户。
- 不要引入新的运行时依赖，除非用户同意。
- 用户偏好：讨论阶段不要直接写代码；回复简洁，用中文。

11. `/session new <path>` 不校验目录是否存在；sessions.cwd 唯一，同一目录重复 new 时应复用已有 session（需确认）。
