import { spawn } from "node:child_process";

type WinProcessInfo = { ProcessId?: number; ParentProcessId?: number; Created?: number };
interface KillProcessTreeOptions {
  notBeforeMs?: number;
}

async function listWindowsProcesses(): Promise<WinProcessInfo[]> {
  const command =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Created';e={[DateTimeOffset]$_.CreationDate | ForEach-Object { $_.ToUnixTimeMilliseconds() }}} | ConvertTo-Json -Compress";
  return await new Promise<WinProcessInfo[]>((resolve) => {
    const child = spawn(
      "powershell",
      ["-NoProfile", "-Command", command],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve([]);
    }, 5000);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) {
        resolve([]);
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as WinProcessInfo | WinProcessInfo[];
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch {
        resolve([]);
      }
    });
  });
}

function collectWindowsKillRoots(
  pid: number,
  list: WinProcessInfo[],
  notBeforeMs?: number,
): number[] {
  const parentOf = new Map<number, number>();
  const createdAt = new Map<number, number>();
  const allPids = new Set<number>();
  for (const row of list) {
    const child = Number(row.ProcessId);
    const parent = Number(row.ParentProcessId);
    const created = Number(row.Created);
    if (Number.isInteger(child) && child > 0) {
      allPids.add(child);
      if (Number.isInteger(parent) && parent >= 0) {
        parentOf.set(child, parent);
      }
      if (Number.isFinite(created) && created > 0) {
        createdAt.set(child, created);
      }
    }
  }
  const threshold = typeof notBeforeMs === "number"
    ? notBeforeMs - 2000
    : null;
  const isCandidate = (procPid: number): boolean => {
    if (threshold === null) {
      return true;
    }
    const created = createdAt.get(procPid);
    return typeof created === "number" && created >= threshold;
  };
  const roots = new Set<number>();
  if (allPids.has(pid) && isCandidate(pid)) {
    roots.add(pid);
  }
  for (const child of allPids) {
    if (!isCandidate(child)) {
      continue;
    }
    let cursor = child;
    const seen = new Set<number>();
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const parent = parentOf.get(cursor);
      if (typeof parent !== "number" || !Number.isInteger(parent) || parent === 0) {
        break;
      }
      if (parent === pid) {
        roots.add(child);
        break;
      }
      cursor = parent;
    }
  }
  return [...roots];
}

async function taskkillPid(pid: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    killer.stdout?.resume();
    killer.stderr?.resume();
    killer.on("error", () => resolve(false));
    killer.on("close", (code) => resolve((code ?? 1) === 0));
  });
}

export async function killProcessTree(
  pid: number,
  onFail?: () => void,
  opts?: KillProcessTreeOptions,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    const roots = collectWindowsKillRoots(pid, await listWindowsProcesses(), opts?.notBeforeMs);
    const candidates =
      roots.length > 0 ? roots : opts?.notBeforeMs !== undefined ? [] : [pid];
    let anyKilled = false;
    for (const rootPid of candidates) {
      if (await taskkillPid(rootPid)) {
        anyKilled = true;
      }
    }
    if (!anyKilled) {
      onFail?.();
    }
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
