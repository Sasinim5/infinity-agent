# 桌面端交接文档（Electron + Bun sidecar）

> 分支：`desktop-app`
> 状态：代码已迁移到 Electron；当前环境未安装依赖，未编译/运行验证。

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

- 未改 `src/**`（并行 agent 负责 server/browser bridge 内核）。
- 保持非桌面模式行为不变。
- `IA_READY` 写日志时做 token 脱敏。
