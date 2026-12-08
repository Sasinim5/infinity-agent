import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const triple = process.argv[2];
const targetMap: Record<string, string> = {
  "x86_64-pc-windows-msvc": "bun-windows-x64",
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
};

if (!triple || !targetMap[triple]) {
  process.stderr.write(
    "usage: bun run scripts/build-sidecar.ts <x86_64-pc-windows-msvc|aarch64-apple-darwin|x86_64-apple-darwin>\n",
  );
  process.exit(1);
}

const bunTarget = targetMap[triple];
const outDir = resolve(import.meta.dir, "..", "desktop", "src-tauri", "binaries");
mkdirSync(outDir, { recursive: true });

const isWindows = triple.includes("windows");
const outFile = join(outDir, `infinity-agent-server-${triple}${isWindows ? ".exe" : ""}`);
const result = Bun.spawnSync([
  "bun",
  "build",
  "src/server/index.ts",
  "--compile",
  "--target",
  bunTarget,
  "--outfile",
  outFile,
], {
  cwd: resolve(import.meta.dir, ".."),
  stdout: "inherit",
  stderr: "inherit",
});

if (result.exitCode !== 0) {
  process.exit(result.exitCode ?? 1);
}
