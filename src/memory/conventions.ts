import { relative, resolve } from "node:path";

export interface ConventionMatchInput {
  toolName: string;
  paths: string[];
  cwd: string;
}

export interface ConventionCandidate {
  id: number;
  scope: string;
  status: string;
  content: string;
  appliesTo: string[];
  successCount: number;
  failCount: number;
}

export interface RankedConvention extends ConventionCandidate {
  specificity: number;
  successRatio: number;
  tokenEstimate: number;
}

const TOOL_PREFIX = "tool:";
const EXT_PREFIX = "ext:";
// applies_to syntax:
// - tool:<name> (e.g. tool:shell)
// - ext:<.ext> (e.g. ext:.ts)
// - relative file glob (e.g. src/model/**)

function isWindows(): boolean {
  return process.platform === "win32";
}

function normalizeCase(value: string): string {
  return isWindows() ? value.toLowerCase() : value;
}

function normalizeSlashes(value: string): string {
  return value.replace(/[\\/]+/g, "/");
}

function normalizePathForCompare(pathValue: string): string {
  return normalizeCase(normalizeSlashes(pathValue).replace(/\/+$/g, ""));
}

function toWorkspaceRelativePath(pathValue: string, cwd: string): string {
  const absolute = normalizePathForCompare(resolve(cwd, pathValue));
  const workspace = normalizePathForCompare(resolve(cwd));
  if (absolute === workspace) {
    return "";
  }
  const rel = normalizePathForCompare(relative(workspace, absolute));
  if (!rel || rel.startsWith("../")) {
    return normalizePathForCompare(pathValue).replace(/^\.\/+/, "");
  }
  return rel;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += escapeRegex(ch);
  }
  out += "$";
  return new RegExp(out, isWindows() ? "i" : "");
}

export function isValidAppliesToPattern(pattern: string): boolean {
  const value = pattern.trim();
  if (!value) {
    return false;
  }
  if (value.startsWith(TOOL_PREFIX)) {
    return /^[A-Za-z0-9_.:-]+$/.test(value.slice(TOOL_PREFIX.length));
  }
  if (value.startsWith(EXT_PREFIX)) {
    return /^\.[A-Za-z0-9._-]+$/.test(value.slice(EXT_PREFIX.length));
  }
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  return true;
}

export function matchesAppliesTo(patterns: string[], input: ConventionMatchInput): boolean {
  if (patterns.length === 0) {
    return false;
  }

  export function overlapsAppliesTo(left: string[], right: string[]): boolean {
    const leftSet = new Set(left.map((item) => normalizeCase(item.trim())));
    for (const item of right) {
      if (leftSet.has(normalizeCase(item.trim()))) {
        return true;
      }
    }
    return false;
  }
  const normalizedTool = normalizeCase(input.toolName.trim());
  const relPaths = input.paths.map((pathValue) => toWorkspaceRelativePath(pathValue, input.cwd));
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) {
      continue;
    }
    if (pattern.startsWith(TOOL_PREFIX)) {
      if (normalizeCase(pattern.slice(TOOL_PREFIX.length)) === normalizedTool) {
        return true;
      }
      continue;
    }
    if (pattern.startsWith(EXT_PREFIX)) {
      const ext = normalizeCase(pattern.slice(EXT_PREFIX.length));
      if (
        relPaths.some((pathValue) => {
          const normalized = normalizeCase(pathValue);
          return normalized.endsWith(ext);
        })
      ) {
        return true;
      }
      continue;
    }
    const matcher = globToRegex(normalizeSlashes(pattern));
    if (relPaths.some((pathValue) => matcher.test(normalizeSlashes(pathValue)))) {
      return true;
    }
  }
  return false;
}

function patternSpecificity(pattern: string): number {
  if (pattern.startsWith(TOOL_PREFIX)) {
    return 1;
  }
  if (pattern.startsWith(EXT_PREFIX)) {
    return 2;
  }
  return 3;
}

function estimateLineTokens(content: string): number {
  return Math.max(8, Math.ceil(content.length / 4) + 6);
}

export function rankAndSelectConventions(
  input: {
    candidates: ConventionCandidate[];
    alreadyInjectedIds?: Set<number>;
    perInjectionTokenBudget: number;
    perRunRemainingTokenBudget: number;
  },
): { selected: RankedConvention[]; usedTokens: number } {
  const seen = input.alreadyInjectedIds ?? new Set<number>();
  const ranked = input.candidates
    .filter((item) => !seen.has(item.id))
    .map((item) => {
      const total = item.successCount + item.failCount;
      const ratio = total > 0 ? item.successCount / total : 0;
      const specificity = item.appliesTo.reduce(
        (max, pattern) => Math.max(max, patternSpecificity(pattern)),
        1,
      );
      return {
        ...item,
        successRatio: ratio,
        specificity,
        tokenEstimate: estimateLineTokens(item.content),
      };
    })
    .sort((a, b) => {
      const scopeDiff = (b.scope === "project" ? 1 : 0) - (a.scope === "project" ? 1 : 0);
      if (scopeDiff !== 0) {
        return scopeDiff;
      }
      const statusDiff = (b.status === "confirmed" ? 1 : 0) - (a.status === "confirmed" ? 1 : 0);
      if (statusDiff !== 0) {
        return statusDiff;
      }
      if (b.successRatio !== a.successRatio) {
        return b.successRatio - a.successRatio;
      }
      if (b.specificity !== a.specificity) {
        return b.specificity - a.specificity;
      }
      return b.id - a.id;
    });

  const selected: RankedConvention[] = [];
  let usedTokens = 0;
  const budget = Math.max(0, Math.min(input.perInjectionTokenBudget, input.perRunRemainingTokenBudget));
  for (const item of ranked) {
    if (usedTokens + item.tokenEstimate > budget) {
      continue;
    }
    selected.push(item);
    usedTokens += item.tokenEstimate;
  }
  return { selected, usedTokens };
}
