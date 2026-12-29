import { relative, resolve } from "node:path";
import { estimateTokens } from "../util/tokens";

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
  hits?: ConventionMatchHit[];
  successCount: number;
  failCount: number;
}

export interface RankedConvention extends ConventionCandidate {
  specificity: number;
  tokenEstimate: number;
}

export interface ConventionMatchHit {
  pattern: string;
  kind: "tool" | "ext" | "glob";
  pathKey?: string;
  toolName?: string;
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

export function normalizeConventionPathKey(pathValue: string, cwd: string): string {
  const absolute = normalizePathForCompare(resolve(cwd, pathValue));
  const workspace = normalizePathForCompare(resolve(cwd));
  if (absolute === workspace) {
    return "";
  }
  const rel = normalizePathForCompare(relative(workspace, absolute));
  const outsideWorkspace =
    !rel || rel === ".." || rel.startsWith("../") || /^[a-z]:\//i.test(rel);
  if (outsideWorkspace) {
    return absolute;
  }
  return rel;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(glob: string): RegExp {
  const normalized = normalizeSlashes(glob);
  let out = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized.startsWith("/**", i) && i + 3 === normalized.length) {
      out += "(?:/.*)?";
      i += 2;
      continue;
    }
    if (normalized.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
      continue;
    }
    if (normalized.startsWith("**", i)) {
      out += ".*";
      i += 1;
      continue;
    }
    const ch = normalized[i]!;
    if (ch === "*") {
      out += "[^/]*";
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
  return matchAppliesTo(patterns, input).hits.length > 0;
}

export function matchAppliesTo(
  patterns: string[],
  input: ConventionMatchInput,
): { hits: ConventionMatchHit[] } {
  if (patterns.length === 0) {
    return { hits: [] };
  }
  const normalizedTool = normalizeCase(input.toolName.trim());
  const pathKeys = [...new Set(input.paths.map((pathValue) => normalizeConventionPathKey(pathValue, input.cwd)))];
  const hits: ConventionMatchHit[] = [];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) {
      continue;
    }
    if (pattern.startsWith(TOOL_PREFIX)) {
      if (normalizeCase(pattern.slice(TOOL_PREFIX.length)) === normalizedTool) {
        hits.push({
          pattern,
          kind: "tool",
          toolName: input.toolName,
        });
      }
      continue;
    }
    if (pattern.startsWith(EXT_PREFIX)) {
      const ext = normalizeCase(pattern.slice(EXT_PREFIX.length));
      for (const pathKey of pathKeys) {
        const normalized = normalizeCase(pathKey);
        if (normalized.endsWith(ext)) {
          hits.push({
            pattern,
            kind: "ext",
            pathKey,
          });
        }
      }
      continue;
    }
    const matcher = globToRegex(pattern);
    for (const pathKey of pathKeys) {
      if (matcher.test(pathKey)) {
        hits.push({
          pattern,
          kind: "glob",
          pathKey,
        });
      }
    }
  }
  return { hits };
}

function normalizeAppliesToPattern(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(TOOL_PREFIX) || lower.startsWith(EXT_PREFIX)) {
    return lower;
  }
  const normalized = normalizeSlashes(trimmed);
  return isWindows() ? normalized.toLowerCase() : normalized;
}

export function sameAppliesToSet(left: string[], right: string[]): boolean {
  const leftSet = new Set(
    left.map((item) => normalizeAppliesToPattern(item)).filter((item): item is string => Boolean(item)),
  );
  const rightSet = new Set(
    right.map((item) => normalizeAppliesToPattern(item)).filter((item): item is string => Boolean(item)),
  );
  if (leftSet.size !== rightSet.size) {
    return false;
  }
  for (const value of leftSet) {
    if (!rightSet.has(value)) {
      return false;
    }
  }
  return true;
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

function hitSpecificity(hit: ConventionMatchHit): number {
  if (hit.kind === "tool") {
    return 1;
  }
  if (hit.kind === "ext") {
    return 2;
  }
  return 3;
}

function statusLabel(status: string): "confirmed" | "unverified" {
  return status === "confirmed" ? "confirmed" : "unverified";
}

export function renderConventionNoteLine(input: Pick<ConventionCandidate, "id" | "status" | "content">): string {
  return `- (${statusLabel(input.status)}) ${input.content} [#${input.id}]`;
}

export function rankAndSelectConventions(
  input: {
    candidates: ConventionCandidate[];
    alreadyInjectedIds?: Set<number>;
    perInjectionTokenBudget: number;
    perRunRemainingTokenBudget: number;
    headerTokenCost: number;
  },
): { selected: RankedConvention[]; usedTokens: number } {
  const seen = input.alreadyInjectedIds ?? new Set<number>();
  const ranked = input.candidates
    .filter((item) => !seen.has(item.id))
    .map((item) => {
      const hits = item.hits ?? [];
      const specificity =
        hits.length > 0
          ? hits.reduce((max, hit) => Math.max(max, hitSpecificity(hit)), 1)
          : item.appliesTo.reduce((max, pattern) => Math.max(max, patternSpecificity(pattern)), 1);
      return {
        ...item,
        specificity,
        tokenEstimate: estimateTokens(`${renderConventionNoteLine(item)}\n`),
      };
    })
    .sort((a, b) => {
      const statusDiff = (b.status === "confirmed" ? 1 : 0) - (a.status === "confirmed" ? 1 : 0);
      if (statusDiff !== 0) {
        return statusDiff;
      }
      const scopeDiff = (b.scope === "project" ? 1 : 0) - (a.scope === "project" ? 1 : 0);
      if (scopeDiff !== 0) {
        return scopeDiff;
      }
      if (b.specificity !== a.specificity) {
        return b.specificity - a.specificity;
      }
      return b.id - a.id;
    });

  const selected: RankedConvention[] = [];
  let usedTokens = 0;
  const budget = Math.max(0, Math.min(input.perInjectionTokenBudget, input.perRunRemainingTokenBudget));
  const headerCost = Math.max(0, input.headerTokenCost);
  let headerCharged = false;
  const candidateBudget = Math.min(500, budget);
  let usedCandidateTokens = 0;
  for (const item of ranked) {
    const lineCost = item.tokenEstimate;
    const required = lineCost + (headerCharged ? 0 : headerCost);
    if (usedTokens + required > budget) {
      continue;
    }
    if (item.status !== "confirmed" && usedCandidateTokens + lineCost > candidateBudget) {
      continue;
    }
    if (!headerCharged) {
      usedTokens += headerCost;
      headerCharged = true;
    }
    selected.push(item);
    usedTokens += lineCost;
    if (item.status !== "confirmed") {
      usedCandidateTokens += lineCost;
    }
  }
  return { selected, usedTokens };
}
