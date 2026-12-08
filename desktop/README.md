# Infinity Agent Desktop（Electron）

## 本地构建

```bash
# 根目录
bun install
bun run build:sidecar <x86_64-pc-windows-msvc|aarch64-apple-darwin|x86_64-apple-darwin>

# 桌面目录（package-lock.json 固定依赖版本）
cd desktop
npm ci
npm start

# Windows 安装包（NSIS）
npx electron-builder --win --x64 --publish never

# Windows 免安装便携版（单文件 EXE）
npx electron-builder --win portable --x64 --publish never

# macOS
npx electron-builder --mac --arm64 --publish never
npx electron-builder --mac --x64 --publish never
```

如果 GitHub Releases 下载 Electron 受限，可在 PowerShell 构建前设置镜像（仅当前窗口生效）：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
```

- `npm start`：Electron 壳 + 开发态 sidecar（`bun run src/server/index.ts`，也可用 `IA_SIDECAR_CMD` 覆盖）
- 打包态 sidecar 来自 `desktop/resources/bin/infinity-agent-server(.exe)`

## 构建产物

- Windows 安装包：`dist/Infinity Agent Setup <version>.exe`，支持选择安装目录。
- Windows 便携版：`dist/Infinity Agent <version>.exe`。只需复制这一个文件即可在 Windows x64 上直接运行，无需安装，也无需附带 `resources` 或 sidecar 文件；首次启动会自动释放运行环境。
- 便携版不会强制把数据保存在 EXE 旁边。默认数据目录和迁移规则见根目录 [`README.md`](../README.md#data-directory)，可在 **Settings → General → Data directory** 中修改。
- Windows 未配置签名证书时会跳过签名，SmartScreen 可能提示未知发布者。

## 目录

- `main.cjs`：主进程（窗口、sidecar 生命周期、内置浏览器桥）
- `preload.cjs`：`window.iaDesktop` 安全桥
- `ui/index.html`：阶段 1 启动页
- `electron-builder.yml`：打包配置
- `build/entitlements.mac.plist`：mac Hardened Runtime/JIT 权限

## CI / Secrets

- `CSC_LINK`
- `CSC_KEY_PASSWORD`
- `APPLE_ID`
- `APPLE_APP_SPECIFIC_PASSWORD`
- `APPLE_TEAM_ID`

Workflow：`.github/workflows/desktop.yml`。未配置 Apple 签名时自动跳过签名变量，Windows/no-sign 场景会设 `CSC_IDENTITY_AUTO_DISCOVERY=false`。
