# 桌面端交接文档（Electron + Bun sidecar）

> 分支：`desktop-app`（基于 main `a2bd03b`）
> 状态：代码已迁移到 Electron；当前环境未安装依赖，未编译/运行验证。

## ⚠ 合并前必读

本分支的**所有代码都没有编译或运行过**，只经过人工审查。**不要直接合并进 main**，请按以下顺序操作：

> 产品定位：**桌面版为主，Web 版保留**（和 opencode 一样，同一套 UI 两边共用）。Web 版用于远程访问（例如用其它电脑或手机的浏览器连到家里的服务）和开发调试。桌面独有的功能（浏览器面板、agent 浏览器工具）在 Web 版中自动隐藏，或者不注册。

1. **只导入成分支**：`git fetch <路径> desktop-app:desktop-app`，然后 `git checkout desktop-app`。如果 main 在 `a2bd03b` 之后有新提交，先把 main 合进本分支解决冲突，重点检查 `src/server/index.ts`、`src/tools/registry.ts`、`web/public/app.js`。
2. `bun run typecheck` 通过。
3. **构建桌面版并完整验收**（第 5、7 节）。在桌面版里按平时的方式跑一轮实战：对话、并行子任务、shell 长命令与超时、MCP、关闭应用时确认 shell 和 MCP 子进程都被清理。本分支改动过的服务端路径（异步 shutdown、shell 进程登记、结束进程树、shell 工具描述、子任务浏览器工具分类）都要覆盖到。
4. **Web 版冒烟测试**：用 `web.bat` / `bun run web` 打开，确认能正常对话；启动遮罩能消失；没有 token 时 token 输入框可用；浏览器面板按钮不显示；Ctrl+C 能正常关闭服务。
5. 以上都通过后再合并进 main。

---

## 1. 目标

- 用 Electron 取代 Tauri。
- 打开应用自动启动服务；关闭应用自动关闭服务与子进程。
- 保留双阶段启动体验：
  - 阶段 1：`desktop/ui/index.html`（本地启动页）
  - 阶段 2：`web/public/index.html`（Web 启动遮罩）
- 内置浏览器面板（WebContentsView）供用户与 agent 共用。
- 记住窗口尺寸与位置。

## 2. 架构

```text
Electron 主进程 (desktop/main.cjs)
  ├─ 单实例锁 + second-instance 聚焦
  ├─ BrowserWindow 先加载 file://desktop/ui/index.html
  ├─ 启动 sidecar（打包态: resources/bin/infinity-agent-server(.exe)）
  │   开发态: bun run src/server/index.ts（或 IA_SIDECAR_CMD）
  ├─ 读取 stdout 行协议：
  │   IA_READY {...} -> 切到 http://127.0.0.1:<port>/?token=...
  │   IA_BROWSER_REQ {...} -> 执行浏览器桥接并写回 IA_BROWSER_RES
  ├─ 关闭窗口前：GET /api/activity -> 有活动则确认 -> POST /api/shutdown
  └─ 超时未退则强杀（Windows taskkill /T /F）
```

说明：原 Tauri Job Object 机制已移除；当前通过 stdin 关闭 + API shutdown + 兜底强杀实现生命周期控制。

## 3. 服务端改动（保持有效）

以下表格沿用上一版，仍然有效：

| 项 | 位置 | 说明 |
|---|---|---|
| `IA_HOME` | `src/config.ts` `loadConfig` | 设置后，从该目录读取 `config.json`；相对路径的 `dataDir` 也以该目录为基准。不设置时保持原行为 |
| 配置写回 | `src/server/rest.ts` `patchConfigFile`、`AppContext.configPath` | 改为使用实际加载的 `configPath`，不再自己拼路径 |
| `IA_WEB_DIR` | `src/server/index.ts` | 静态文件目录可以由环境变量覆盖 |
| `IA_PORT=0` | `src/server/index.ts` `resolvePort` | 0 表示由系统分配端口。`originOk` 改为校验**实际监听的端口** `listeningPort` |
| 桌面模式 `IA_DESKTOP=1` | `src/server/index.ts` | 不打开浏览器；就绪后输出一行 `IA_READY {...}`；stdin 结束或关闭时自动退出 |
| `GET /api/activity` | `src/server/index.ts` | 返回 `{activeTurns, runningTasks, runningShells}`，需要 token |
| `POST /api/shutdown` | `src/server/index.ts` | 先返回 200，再异步执行 shutdown，需要 token |
| 无 Origin 请求 | `src/server/index.ts` | 桌面模式下，没有 Origin 的 `/api/*` 请求必须带 Bearer token |
| shutdown 清理 | `server/index.ts`、`app/context.ts` | `ctx.shutdown()` 改为 async，等待 MCP 关闭（最多 3s），然后结束所有运行中的 shell 进程树（最多 3s），最后退出 |
| shell 进程登记 | `src/tools/registry.ts` | 静态 `liveShellPids`：启动时登记，结束时移除。新增 `killLiveShellTrees()` 和 `liveShellCount()` |
| 结束进程树 | 新增 `src/util/processTree.ts` | 原来 registry 和 MCP 里各有一份结束进程树的逻辑，合并到这里；保留 `taskkill` 启动失败时的 `onFail` 兜底 |
| 隐藏控制台窗口 | registry、MCP client、processTree | 增加 `windowsHide: true`，否则 GUI 应用每启动一个 powershell 或 MCP 子进程都会弹出黑框 |
| shell 工具描述 | `src/tools/registry.ts` | 只写当前平台使用的 shell：Windows 写 PowerShell，其他平台写 bash |
| 运行中任务数 | `src/tasks/service.ts` `getRunningTaskCount()` | 供 `/api/activity` 使用 |
| CLI | `src/index.ts` | 改为 `await ctx.shutdown()` |

### 3.1 agent 浏览器工具（服务端）

- 桥接：`src/desktop/bridge.ts`。服务端在 stdout 写一行 `IA_BROWSER_REQ {"id","method","params"}`；Electron 执行后，在 stdin 写回一行 `IA_BROWSER_RES {"id","ok","result"|"error"}`。默认超时 30s，支持 turn 取消（AbortSignal）。stdin 断开时，所有等待中的请求会被 reject（它和“stdin 关闭即退出”共用同一条管道）。
- 工具：`src/tools/browser.ts`，在 `registry.ts` 中注册。**只在 `IA_DESKTOP=1` 时注册**，浏览器模式下模型看不到这些工具。
  | 工具 | 说明 |
  |---|---|
  | `browser_open` | 打开 http(s) 或 file。打开 file 时，按 `read_file` 的同一套规则（`assertPathReadable`）检查路径，不能借此读取工作目录以外的文件 |
  | `browser_snapshot` | 返回 `[e12] button "提交"` 形式的可交互元素列表，以及页面文本（约 12k 字符上限）。推荐用法：先 snapshot，再按 ref 执行 click/type |
  | `browser_click` / `browser_type` | 用 ref 或 selector 指定元素（二选一）。click 发送真实的鼠标事件；type 用 `insertText` 输入，可以选择清空原内容、回车提交 |
  | `browser_screenshot` | 截图以图片形式交给模型，复用 MCP 图片结果的通道。模型不支持图片（`supportsVision`）时，返回文字提示，建议改用 snapshot |
  | `browser_console` | 最近的 console 输出和加载错误 |
  | `browser_eval` | 在页面中执行 JS，**需要用户审批**（复用 shell 的确认机制） |
  | `browser_tabs` | 列出所有标签页 |
- 子任务：只读子任务有 snapshot/console/tabs/screenshot；可写子任务有全部浏览器工具，但 `browser_eval` 在子任务里会被拒绝（子任务的 confirm 一律返回 no）。
- **已知限制**：所有会话和并行子任务**共用同一个面板**，都操作当前激活的标签页。如果多个子任务同时操作浏览器，会互相干扰。目前依靠模型自觉避免；如果实战中出问题，再改为每个任务或会话使用独立的标签页（请求里带上 `tabId`）。

## 4. 主要文件变化

- 删除：`desktop/src-tauri/**`
- 新增：
  - `desktop/main.cjs`
  - `desktop/preload.cjs`
  - `desktop/electron-builder.yml`
  - `desktop/build/entitlements.mac.plist`
- 修改：
  - `desktop/package.json`
  - `desktop/.gitignore`
  - `scripts/build-sidecar.ts`
  - `.github/workflows/desktop.yml`
  - `web/public/index.html`
  - `web/public/app.js`
  - `web/public/i18n.js`

## 5. 本地构建步骤

```bash
# 根目录
bun install
bun run build:sidecar <triple>

# desktop
cd desktop
npm install
npm start

# 打包
npx electron-builder --win --x64 --publish never
npx electron-builder --mac --arm64 --publish never
npx electron-builder --mac --x64 --publish never
```

## 6. CI + Secrets

Workflow：`.github/workflows/desktop.yml`

- 触发：`workflow_dispatch` + `v*` tag
- Matrix：
  - windows-latest / x86_64-pc-windows-msvc / `--win --x64`
  - macos-latest / aarch64-apple-darwin / `--mac --arm64`
  - macos-latest / x86_64-apple-darwin / `--mac --x64`
- 构建命令：`npx electron-builder ... --publish never`
- 上传产物：`desktop/dist/*.exe|*.dmg|*.zip|*.blockmap|latest*.yml`
- tag 发布：`softprops/action-gh-release@v2`（draft）

Secrets：`CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`。

## 7. 验收清单

- [ ] 生命周期：开即起、关即停；有运行任务时出现关闭确认（窗口关闭与 macOS Cmd+Q 走同一确认/优雅停机流程）。
- [ ] 启动体验：阶段 1/阶段 2 正常串联，无遮罩残留。
- [ ] 窗口状态：位置/尺寸/最大化能持久化且多屏可见。
- [ ] 浏览器面板 UI：
  - [ ] 顶栏“浏览器”按钮
  - [ ] 右侧可拖拽分栏（默认 45%，最小 320）
  - [ ] tab strip / back / forward / reload / 地址栏
- [ ] 链接路由：聊天里的普通 http(s) 进内置面板；OAuth 域名走系统浏览器。
- [ ] Agent 浏览器工具：`open/snapshot/click/type/screenshot/console/eval/tabs` 可用。
- [ ] 隔离：pane 使用 `persist:ia-browser`，不能读主 UI token/localStorage。

## 8. 数据目录

- Windows: `%APPDATA%\Infinity Agent`
- macOS: `~/Library/Application Support/Infinity Agent`

Electron `userData` 由 `productName`（Infinity Agent）决定；`IA_HOME` 指向该目录。

## 9. 已知风险

1. 未实机构建/运行，存在集成风险。
2. Electron `console-message` 事件签名在版本间有差异，代码已做兼容分支但需验证。
3. `capturePage` 在隐藏 view 场景依赖 Electron 行为，已做临时显示兜底。
4. 已限制 pane 页面内跳转仅允许 http/https；`file:` 只允许通过 agent 的程序化 `open` 入口。
5. mac 签名/公证时 sidecar entitlements（JIT）是否稳定保留，需要打包后检查。
6. 包体积预估 150MB+。
7. `electron-builder` v26 的 `mac.notarize` 已配置；若版本差异需按官方文档复核字段行为。

## 10. 约束

- `src/**` 的改动只限于第 3、3.1 节列出的内容（桌面模式、浏览器桥接）。
- Web 版（非桌面模式）保留为正式的次要形态：同一套 UI 通过检测 `window.iaDesktop` 区分功能，桌面专属功能不能影响 Web 版的正常使用。
- `IA_READY` 写日志时做 token 脱敏。

## 11. 状态：已在 fix-1209 修复（失败熔断记忆污染）

> 与桌面端无关。该问题已在 `fix-1209` 中完成修复：失败熔断改为按签名聚合的自动观察记录，不再自动确认。

### 11.1 现状

- 位置：`src/app/session.ts` 约 830-848 行，`runAgentLoop` 的 `onStreakTrip` 回调。
- 触发：同一个工具连续失败达到阈值（`config.agent.streakBlock`）时，触发失败熔断。
- 行为：调用 `memoryService.saveFact` 写入一条记忆：
  - `type: "correction"`，`scope: "project"`（**整个项目**都会检索到它）
  - `source: "agent_saved"`（实际上是程序写入的，并非模型主动保存）
  - **`autoConfirm: true`**，所以 `saveFact` 直接把状态设为 `confirmed`（见 `src/memory/service.ts` 中 `saveFact` 计算 status 的逻辑，约 390-396 行）
  - 内容大意：“工具 X 在此工作区连续失败 N 次（最后错误：……）。遇到这种错误时，不要重试同一方法，换工具/参数或绕过障碍。”
- `MemorySaveInput.autoConfirm` 的注释写的是：“程序验证过的事实……是观察，不是模型的论断，所以跳过 proposed”。

### 11.2 问题

这与 2C 可信度设计的原则冲突：**“发生过”值得记录，但不等于“验证过”**。

- “连续失败了 N 次”确实是程序观察到的事实；但“**以后遇到这种错误不要再试这个方法**”是一条**推断**，并没有被验证。
- 失败往往是暂时的，例如网络抖动、服务没启动、端口被占用、依赖还没装、当时的参数写错了。环境恢复之后，这个方法完全可行。
- 但这条记忆以 `confirmed` 状态写入项目级记忆，和用户亲口确认过的事实同一级别。以后同一项目的每一轮都可能注入它，**模型会长期回避一个其实可行的方法**，而且因为它是“已确认”状态，很难被推翻。
- `source` 标为 `agent_saved`，事后也无法区分这条记忆是模型自己判断后存的，还是程序自动写入的。

### 11.3 修改建议（改动很小）

1. 去掉 `autoConfirm: true`，状态改用现有的 `not_contradicted`（“暂未被否定”）或 `proposed`，**不要用 `confirmed`**。`FactStatus` 中已有 `not_contradicted`，可能需要给 `saveFact` 加一个直接指定初始状态的参数。
2. 来源要能区分“程序观察”：可以给 `FactSource` 增加 `tool_observed`，或者沿用现有字段，在 `evidence` 中标明 `failure-streak breaker`，注入时据此加上标签。
3. 注入时注明这是自动记录的失败模式，例如“[自动记录·可能已过时] 工具 X 曾连续失败……”，让模型把它当作**线索**，而不是禁令。
4. 自动失效（可选）：之后如果同一工具、相近参数调用成功，就把这条记录标为 `rejected`，或者让它被替代（supersede）。或者给它加一个有效期，比如 N 天，或者 N 轮之后不再注入。
5. 内容措辞从“不要重试同一方法”改为“先检查这个错误的原因（环境、依赖、参数）是否已经消除，再决定是否换方法”。

### 11.4 验收

- [ ] 触发熔断后，数据库里这条记忆的状态不是 `confirmed`。
- [ ] 注入的上下文里，这条记忆带有“自动记录/可能过时”的标记。
- [ ] 同一工具之后成功执行时（如果做了第 4 条），这条记忆不再注入。
- [ ] 用户主动确认、remember 意图等其他 `autoConfirm` 路径的行为不受影响。
