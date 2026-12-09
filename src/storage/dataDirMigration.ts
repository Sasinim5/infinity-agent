import {
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export type DataDirChangeAction = "use-target" | "migrate" | "replace";

export interface PendingDataDirChange {
  version: 1;
  source: string;
  target: string;
  action: DataDirChangeAction;
  createdAt: string;
}

export interface FailedDataDirChange {
  source?: string;
  target?: string;
  action?: DataDirChangeAction;
  error: string;
  failedAt: string;
}

export interface DataDirState {
  exists: boolean;
  hasData: boolean;
}

function pendingPath(configPath: string): string {
  return join(dirname(configPath), "data-dir-migration.json");
}

function failedPath(configPath: string): string {
  return join(dirname(configPath), "data-dir-migration.failed.json");
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function assertDataDirPaths(source: string, target: string, configPath: string): void {
  const sourceAbs = resolve(source);
  const targetAbs = resolve(target);
  if (targetAbs === parse(targetAbs).root) {
    throw new Error("Choose a folder, not a filesystem root");
  }
  if (isSameOrInside(sourceAbs, targetAbs) || isSameOrInside(targetAbs, sourceAbs)) {
    throw new Error("Source and target data folders cannot contain each other");
  }
  if (isSameOrInside(targetAbs, configPath)) {
    throw new Error("The data folder cannot contain config.json");
  }
}

export async function inspectDataDirState(path: string): Promise<DataDirState> {
  const abs = resolve(path);
  let info;
  try {
    info = await stat(abs);
  } catch (error) {
    if (isEnoent(error)) return { exists: false, hasData: false };
    throw error;
  }
  if (!info.isDirectory()) {
    throw new Error(`Not a directory: ${abs}`);
  }
  const entries = await readdir(abs);
  return { exists: true, hasData: entries.length > 0 };
}

export async function readPendingDataDirChange(
  configPath: string,
): Promise<PendingDataDirChange | null> {
  let raw: string;
  try {
    raw = await readFile(pendingPath(configPath), "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<PendingDataDirChange>;
  if (
    parsed.version !== 1 ||
    typeof parsed.source !== "string" ||
    !isAbsolute(parsed.source) ||
    typeof parsed.target !== "string" ||
    !isAbsolute(parsed.target) ||
    (parsed.action !== "use-target" && parsed.action !== "migrate" && parsed.action !== "replace") ||
    typeof parsed.createdAt !== "string"
  ) {
    throw new Error("Invalid pending data directory change");
  }
  return {
    version: 1,
    source: resolve(parsed.source),
    target: resolve(parsed.target),
    action: parsed.action,
    createdAt: parsed.createdAt,
  };
}

export async function writePendingDataDirChange(
  configPath: string,
  change: Omit<PendingDataDirChange, "version" | "createdAt">,
): Promise<PendingDataDirChange> {
  const pending: PendingDataDirChange = {
    version: 1,
    source: resolve(change.source),
    target: resolve(change.target),
    action: change.action,
    createdAt: new Date().toISOString(),
  };
  assertDataDirPaths(pending.source, pending.target, configPath);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(pendingPath(configPath), `${JSON.stringify(pending, null, 2)}\n`, "utf8");
  return pending;
}

export async function cancelPendingDataDirChange(configPath: string): Promise<void> {
  await rm(pendingPath(configPath), { force: true });
}

export async function readFailedDataDirChange(
  configPath: string,
): Promise<FailedDataDirChange | null> {
  let raw: string;
  try {
    raw = await readFile(failedPath(configPath), "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<FailedDataDirChange>;
  if (typeof parsed.error !== "string" || typeof parsed.failedAt !== "string") {
    return null;
  }
  return {
    ...(typeof parsed.source === "string" ? { source: parsed.source } : {}),
    ...(typeof parsed.target === "string" ? { target: parsed.target } : {}),
    ...(parsed.action ? { action: parsed.action } : {}),
    error: parsed.error,
    failedAt: parsed.failedAt,
  };
}

export async function clearFailedDataDirChange(configPath: string): Promise<void> {
  await rm(failedPath(configPath), { force: true });
}

export async function recordFailedDataDirChange(configPath: string, error: string): Promise<void> {
  const pending = await readPendingDataDirChange(configPath).catch(() => null);
  if (pending) {
    await rename(pendingPath(configPath), failedPath(configPath)).catch(() => {});
  }
  const failed: FailedDataDirChange = {
    ...(pending?.source ? { source: pending.source } : {}),
    ...(pending?.target ? { target: pending.target } : {}),
    ...(pending?.action ? { action: pending.action } : {}),
    error,
    failedAt: new Date().toISOString(),
  };
  await writeFile(failedPath(configPath), `${JSON.stringify(failed, null, 2)}\n`, "utf8");
  await cancelPendingDataDirChange(configPath);
}

async function updateConfiguredDataDir(configPath: string, target: string): Promise<void> {
  // REVIEW IA-R4-02: never fall back to an empty object on read/parse failure
  // — that would overwrite the user's config (providers, models, MCP, ...)
  // with a bare {dataDir}. Abort the migration instead, and write atomically
  // (temp file + verify + rename) so a crash can't leave a torn config.
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config.json is not a JSON object");
    }
    raw = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `refusing to migrate data directory: cannot read/parse config.json at ${configPath} ` +
        `(${error instanceof Error ? error.message : String(error)}). Fix or remove it first — ` +
        `migrating now would overwrite it with only {"dataDir": ...}.`,
    );
  }
  raw.dataDir = resolve(target);
  const tmpPath = `${configPath}.tmp-${process.pid}`;
  await writeFile(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  // Verify the temp file parses before atomically replacing the real config.
  JSON.parse(await readFile(tmpPath, "utf8"));
  await rename(tmpPath, configPath);
}

function backupPathFor(target: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(dirname(target), `${basename(target)}.backup-${stamp}-${randomUUID().slice(0, 8)}`);
}

/** Apply a previously saved change before any service opens the data directory. */
export async function applyPendingDataDirChange(configPath: string): Promise<void> {
  const pending = await readPendingDataDirChange(configPath);
  if (!pending) return;
  const { source, target, action } = pending;
  assertDataDirPaths(source, target, configPath);

  if (action === "use-target") {
    await inspectDataDirState(target);
    await cancelPendingDataDirChange(configPath);
    await updateConfiguredDataDir(configPath, target);
    return;
  }

  const sourceState = await inspectDataDirState(source);
  if (!sourceState.exists || !sourceState.hasData) {
    throw new Error(`Source data folder is missing or empty: ${source}`);
  }
  const targetState = await inspectDataDirState(target);
  if (action === "migrate" && targetState.hasData) {
    throw new Error(`Target is no longer empty: ${target}`);
  }

  await mkdir(dirname(target), { recursive: true });
  const staging = join(dirname(target), `.${basename(target)}.ia-migrating-${randomUUID()}`);
  let backup: string | null = null;
  let installed = false;
  try {
    await cp(source, staging, { recursive: true, force: false, errorOnExist: true });
    if (targetState.exists) {
      if (action === "replace") {
        backup = backupPathFor(target);
        await rename(target, backup);
      } else {
        await rmdir(target);
      }
    }
    await rename(staging, target);
    installed = true;
    // Remove the job first: if the config write fails, the old config and source
    // remain authoritative instead of retrying a migration against a used target.
    await cancelPendingDataDirChange(configPath);
    await updateConfiguredDataDir(configPath, target);
  } catch (error) {
    if (installed) {
      await rm(target, { recursive: true, force: true });
    }
    if (backup) {
      await rename(backup, target).catch(() => {});
    } else if (targetState.exists && action === "migrate") {
      await mkdir(target, { recursive: true }).catch(() => {});
    }
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
