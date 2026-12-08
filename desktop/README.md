# Infinity Agent Desktop（Electron）

## 本地构建

```bash
# 根目录
bun install
bun run build:sidecar <x86_64-pc-windows-msvc|aarch64-apple-darwin|x86_64-apple-darwin>

# 桌面目录
cd desktop
npm install
npm start

# 打包
npx electron-builder --win --x64 --publish never
npx electron-builder --mac --arm64 --publish never
npx electron-builder --mac --x64 --publish never
```

- `npm start`：Electron 壳 + 开发态 sidecar（`bun run src/server/index.ts`，也可用 `IA_SIDECAR_CMD` 覆盖）
- 打包态 sidecar 来自 `desktop/resources/bin/infinity-agent-server(.exe)`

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
