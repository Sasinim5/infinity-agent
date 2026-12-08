# 桌面端交接文档（Tauri + Bun sidecar）

> 分支：`desktop-app`（基于 main `a2bd03b`）
> 提交：`19cac3a` → `8dd54af` → `2c10ba8` → `4fe48d7`
> 状态：**代码已写完，但从未编译、从未运行。** 编写环境不允许安装 Bun、Rust 或 Node 依赖。下面每一项都需要在家里的电脑或 CI 上实际验证。

---

## 1. 目标

把 Infinity Agent 做成 Windows 和 macOS 的桌面应用：

- **打开应用就启动服务，关闭应用就停止服务**，包括服务启动的 shell 命令和 MCP 子进程。
- 现有的 Web UI 直接装进应用窗口，不再打开浏览器。
- 原来的 `start.bat`、`web.bat`、`bun run web` 开发流程**保持不变**：不设置新环境变量时，行为和原来完全一样。

## 2. 架构

```
Tauri 壳 (Rust, desktop/src-tauri)
  ├─ 启动时: spawn sidecar "infinity-agent-server"  (bun build --compile 产物)
  │     env: IA_DESKTOP=1  IA_PORT=0  IA_NO_BROWSER=1
  │          IA_HOME=<应用数据目录>  IA_WEB_DIR=<资源目录>/web
  │     cwd: 用户主目录
  │     Windows: 立即把 sidecar 放进 Job Object (KILL_ON_JOB_CLOSE)
  ├─ 读 sidecar stdout，收到 `IA_READY {"port":N,"token":"..."}`
  │     → `desktop/ui/index.html`（阶段 1 启动画面）更新进度
  │     → 主窗口 navigate 到 http://127.0.0.1:N/?token=...
  │     → `web/public/index.html`（阶段 2 启动遮罩）继续进度，收到 hello 后淡出
  │     → 30s 未就绪 / sidecar 提前退出 → 主窗口启动层显示错误日志
  └─ 关闭窗口:
        GET /api/activity → 有运行中的轮次/任务/命令 → 弹窗确认
        POST /api/shutdown → 最多等 5s → 仍未退出则强杀
        → app.exit(0)
```

启动体验分两段：桌面本地页负责服务启动进度（阶段 1），服务页内嵌遮罩负责 Web UI 初始化进度（阶段 2），最终淡出后才露出功能区。

## 3. 服务端改动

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

## 4. 新增文件

- `scripts/build-sidecar.ts`：`bun run build:sidecar <triple>`，把 sidecar 编译到 `desktop/src-tauri/binaries/infinity-agent-server-<triple>[.exe]`
- `desktop/package.json`：只依赖 `@tauri-apps/cli`，**和根目录的 `bun.lock` 无关**
- `desktop/src-tauri/`：`Cargo.toml`、`build.rs`、`tauri.conf.json`、`capabilities/default.json`（只有 `core:default`）、`entitlements.plist`、`src/main.rs`、`src/lib.rs`
- `desktop/ui/index.html`：阶段 1 启动画面，提供 `window.__iaSetStatus(text, percent?)`、`window.__iaSetError(text)`
- `web/public/index.html`：阶段 2 启动遮罩（内联样式与骨架，确保 `app.js` 前先渲染）
- `web/public/app.js`：阶段 2 进度推进、hello 后淡出、20s 超时提示（仅首次加载，重连不再显示）
- `desktop/app-icon.png`：1024×1024 占位图标；`icons/` 目录由 `tauri icon` 生成，不提交到 git
- `.github/workflows/desktop.yml`：CI
- `desktop/README.md`：构建说明

## 5. 本地构建（家里的电脑）

```bash
# 仓库根目录
bun install
bun run build:sidecar x86_64-pc-windows-msvc     # Mac: aarch64-apple-darwin / x86_64-apple-darwin
cd desktop
npm install
npx tauri icon app-icon.png
npx tauri dev        # 调试
npx tauri build      # 打包
```

前置依赖：Rust（rustup）、Node/npm、Bun。Windows 还需要 MSVC Build Tools 和 WebView2（Win10/11 一般已经自带）；Mac 需要 Xcode Command Line Tools。

## 6. CI 与签名

- 触发方式：手动触发 `workflow_dispatch` 或推送 `v*` tag。三个构建目标：Windows x64、Mac arm64、Mac x64（Mac x64 在 `macos-latest` 上交叉编译）。
- 非 tag 构建：产物上传为 Actions artifact。tag 构建：创建草稿 Release。
- macOS 签名和公证需要配置的 GitHub Secrets：
  `APPLE_CERTIFICATE`（Developer ID Application 证书 `.p12` 的 base64）、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`（如 `Developer ID Application: Name (TEAMID)`）、`APPLE_ID`、`APPLE_PASSWORD`（App 专用密码）、`APPLE_TEAM_ID`
- 没有配置 Secrets 时，构建出的应用不签名，但仍然可以正常构建。Windows 暂不签名。
- **Bun sidecar 必须带 JIT entitlements**（`allow-jit`、`allow-unsigned-executable-memory`、`disable-library-validation`），否则开启 Hardened Runtime 后一启动就崩溃。CI 会先用 entitlements 单独给 sidecar 签名；**Tauri 打包时可能会重新签名 sidecar，导致 entitlements 丢失**，需要验证（见 7.3）。

## 7. 验收清单（逐项实测）

### 7.1 编译
- [ ] `cargo check` / `npx tauri build` 在 Windows 通过（重点：`windows-sys 0.59` 的 API 签名、`JobGuard` 的 Send/Sync、tauri-plugin-shell/dialog 的 API）
- [ ] Mac 编译通过
- [ ] `bun run typecheck` 通过
- [ ] `bun run build:sidecar` 生成可执行文件，并且可以单独运行：`IA_DESKTOP=1 IA_PORT=0 ./infinity-agent-server-xxx` 输出 `IA_READY`

### 7.2 生命周期
- [ ] 双击打开应用：主窗口立即可见并显示启动动画（阶段 1），状态/进度按阶段推进
- [ ] 服务就绪后切到服务页时无白屏闪烁（`tauri.conf.json` 的 `backgroundColor` 生效）
- [ ] 功能区只在 hello 与初始数据加载完成后出现（阶段 2 覆盖层淡出）
- [ ] WebSocket 断线重连不会重新显示启动覆盖层（只在首次加载显示）
- [ ] 应用运行过程中，服务**不会**自行退出（以前遇到过 stdin 被关闭导致服务立即退出的问题，已修复，需要确认）
- [ ] 空闲时关闭窗口：不弹窗，直接退出；任务管理器或活动监视器里没有残留的 `infinity-agent-server`
- [ ] 正在执行一个很长的 shell 命令时（如 `Start-Sleep 300` / `sleep 300`）关闭窗口：弹出确认框。选择取消，应用继续运行；选择确定，应用退出，并且 powershell/bash 进程也被结束
- [ ] 配置了 MCP 时关闭应用：MCP 子进程被结束
- [ ] Windows：在任务管理器里强制结束壳进程，sidecar 和它的子进程应该随 Job Object 一起结束
- [ ] 第二次双击应用：聚焦已经打开的窗口，不会启动第二个服务
- [ ] 删除或破坏 sidecar 后启动：主窗口启动层显示错误与日志尾部，关闭窗口可退出并清理 sidecar

### 7.3 macOS 签名
- [ ] 安装签名后的 `.dmg`，双击能直接打开，不被 Gatekeeper 拦截
- [ ] 执行 `codesign -d --entitlements - "/Applications/Infinity Agent.app/Contents/MacOS/infinity-agent-server"`，确认包含 JIT 相关的 entitlements
- [ ] `spctl -a -vv "/Applications/Infinity Agent.app"` 显示 accepted / Notarized Developer ID

### 7.4 功能
- [ ] Windows 上执行 shell 命令时**不会弹出黑色控制台窗口**
- [ ] Mac 上，模型使用 bash 语法（shell 工具描述已按平台区分）
- [ ] 配置和数据写入应用数据目录（见第 8 节），不写到安装目录
- [ ] 在 UI 里切换工作目录：`app.js` 的 `createWorkspace`/`switchWorkspace` → `POST /api/sessions`
- [ ] 回归测试：`web.bat` / `bun run web` 的原有流程不受影响（会打开浏览器，不输出 token，仍使用固定端口 8788）

## 8. 数据位置

| 内容 | Windows | macOS |
|---|---|---|
| `config.json`、`data/`（agent.db、server-token 等）、`server.log` | `%APPDATA%\com.sasinim5.infinityagent\` | `~/Library/Application Support/com.sasinim5.infinityagent/` |
| `auth.json`（API key/OAuth） | `~/.infinity-agent/`（未改动） | 同左 |

- 从开发版迁移数据：把原来的 `config.json` 和 `data/` 拷贝到上表的目录即可。
- `server.log` 会记录 sidecar 的 stdout，其中包括 `IA_READY` 那一行里的 token。token 本来就保存在同一目录的 `data/server-token` 中，所以没有增加新的泄露面。
- 默认会话的工作目录是用户主目录。工具权限限制在会话工作目录内，**建议进入应用后先切换到具体的项目目录**。后续可以考虑提供“最近项目”或“首次启动时选择目录”。

## 9. 已知风险和未完成项

1. **未编译**：Rust 部分最容易出问题，包括 Tauri 2 和各插件的 API 细节、`windows-sys` 的类型。编译报错时直接按报错修改。
2. **Tauri 重新签名 sidecar**：如果签名后的 Mac 包一启动就闪退，先检查 7.3 里的 entitlements。
3. **服务在运行中崩溃**：如果服务在就绪之后崩溃，窗口会停在一个已经断开的页面，目前**没有自动重启，也没有提示**。后续可以在 `CommandEvent::Terminated` 且 `ready && !closing` 时，显示错误页或自动重启。
4. **macOS 没有 Job Object**：只能依靠优雅退出和 `killLiveShellTrees` 清理子进程。如果壳进程被强制结束，shell 子进程有可能变成孤儿进程。可以考虑在服务端定期检查父进程是否还在（ppid 变为 1 时自动退出）。
5. **Windows Job Object 有很小的时间窗口**：sidecar 启动后才把它加入 Job。在这段极短的时间里，如果 sidecar 已经启动了子进程，这些子进程不会被纳入 Job。实际影响很小。
6. **本地 embedding**：`@huggingface/transformers` 是动态 import 的，不会被编译进 sidecar，桌面版会退回关键词检索。之后如果需要，可以把它作为可选的下载组件。
7. **Windows 未签名**：首次运行时会被 SmartScreen 拦截，点击“更多信息 → 仍要运行”即可。另外，Bun 编译出来的 exe 偶尔会被 Defender 误报。
8. **图标**：目前是占位图标，替换 `desktop/app-icon.png` 后重新执行 `tauri icon` 即可。
9. **自动更新**：没有实现，后续可以接入 `tauri-plugin-updater`，需要额外的更新签名密钥。
10. **启动遮罩依赖 hello**：阶段 2 覆盖层在 20s 超时后只显示提示，不会自动重载；若服务稍后恢复，收到 hello 仍会自动淡出。

## 10. 修改时请保持的约束

- 不设置 `IA_DESKTOP`、`IA_HOME`、`IA_WEB_DIR`、`IA_PORT` 时，服务行为必须和 `a2bd03b` 完全一致。
- 只在桌面模式下把 token 输出到 stdout，普通模式仍然不能输出 token。
- capabilities 只保留 `core:default`。远程页面（127.0.0.1）不需要任何 IPC 权限，不要为了方便而放开。
