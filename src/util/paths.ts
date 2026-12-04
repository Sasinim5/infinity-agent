import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const realCwdCache = new Map<string, string>();

function normalizeForCompare(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function realpathCached(cwd: string): string {
  const key = normalizeForCompare(cwd);
  const cached = realCwdCache.get(key);
  if (cached) {
    return cached;
  }
  let real = resolve(cwd);
  try {
    real = realpathSync.native(cwd);
  } catch {
    // fall back to lexical path
  }
  realCwdCache.set(key, real);
  return real;
}

function realpathWithMissingTail(targetAbs: string): string {
  if (existsSync(targetAbs)) {
    try {
      return realpathSync.native(targetAbs);
    } catch {
      return resolve(targetAbs);
    }
  }
  // Target does not exist yet (e.g. write_file creating a new file):
  // realpath the nearest existing ancestor and re-append the missing tail.
  const missing: string[] = [];
  let current = targetAbs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    missing.unshift(basename(current));
    current = parent;
  }
  let base = resolve(current);
  try {
    base = realpathSync.native(current);
  } catch {
    // fall back to lexical path
  }
  return missing.length > 0 ? join(base, ...missing) : base;
}

function isInside(base: string, target: string): boolean {
  const rel = relative(normalizeForCompare(base), normalizeForCompare(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Ensures targetAbs stays within cwd. Performs a lexical check plus a
 * realpath-based check so symlinks/junctions cannot escape the cwd.
 * For non-existent targets the nearest existing ancestor is realpathed
 * and the remaining tail is re-appended before comparison.
 */
export function assertWithinCwd(
  cwd: string,
  targetAbs: string,
  allowOutside: boolean,
): void {
  if (allowOutside) {
    return;
  }
  const resolved = resolve(cwd, targetAbs);
  if (!isInside(cwd, resolved)) {
    throw new Error("path is outside cwd");
  }
  const realCwd = realpathCached(cwd);
  const realTarget = realpathWithMissingTail(resolved);
  if (!isInside(realCwd, realTarget)) {
    throw new Error("path is outside cwd (via symlink/junction)");
  }
}

/**
 * Read-only variant of assertWithinCwd: additionally allows targets under
 * explicit read-only roots (e.g. configured shared directories). The same
 * lexical + realpath checks apply per root so symlinks cannot escape a root.
 * Never use for write operations.
 */
export function assertPathReadable(
  cwd: string,
  targetAbs: string,
  allowOutside: boolean,
  readOnlyRoots: string[],
): void {
  const resolved = resolve(cwd, targetAbs);
  try {
    assertWithinCwd(cwd, resolved, allowOutside);
    return;
  } catch {
    // fall through to the read-only root check
  }
  for (const root of readOnlyRoots) {
    if (!root || !isInside(root, resolved)) {
      continue;
    }
    const realRoot = realpathCached(root);
    const realTarget = realpathWithMissingTail(resolved);
    if (isInside(realRoot, realTarget)) {
      return;
    }
  }
  throw new Error("path is outside cwd");
}
