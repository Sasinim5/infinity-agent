import { spawn } from "node:child_process";

export async function killProcessTree(pid: number, onFail?: () => void): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      killer.stdout?.resume();
      killer.stderr?.resume();
      killer.on("error", () => {
        onFail?.();
        resolve();
      });
      killer.on("close", () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      onFail?.();
    }
  }
}
