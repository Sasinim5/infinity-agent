# Infinity Agent Desktop (Tauri 2)

## Local build (manual)
1. Build sidecar binary from repo root:
   - `bun run build:sidecar x86_64-pc-windows-msvc`
   - `bun run build:sidecar aarch64-apple-darwin`
   - `bun run build:sidecar x86_64-apple-darwin`
2. Generate icons:
   - `cd desktop`
   - `npm install`
   - `npx tauri icon app-icon.png`
3. Run desktop app in dev mode:
   - `npx tauri dev`
4. Build desktop app:
   - `npx tauri build -- --target <triple>`

## CI secrets
- `GITHUB_TOKEN` (default token is enough for draft release + artifact upload)
- Optional mac signing:
  - `APPLE_SIGNING_IDENTITY`
  - Any additional Apple cert/provisioning secrets required by your org runner setup

## Known risks / unverified points
- Rust/Tauri APIs were updated without running cargo checks in this change set.
- macOS signing/notarization is only conditionally wired (identity gate), not end-to-end validated here.
- Sidecar readiness/close flows rely on `/api/activity` + `/api/shutdown`; behavior depends on the Bun sidecar runtime on each target.
