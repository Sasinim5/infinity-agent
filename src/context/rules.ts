import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { RulesConfig } from "../config";
import { estimateTokens } from "../util/tokens";

export interface LoadedRuleFile {
  path: string;
  content: string;
  tokenEstimate: number;
}

export interface LoadedRules {
  enabled: boolean;
  files: LoadedRuleFile[];
  truncatedCount: number;
  truncatedTokenEstimate: number;
  maxTokens: number;
  block: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isStopDirectory(dirPath: string): Promise<boolean> {
  if (await exists(resolve(dirPath, ".git"))) {
    return true;
  }
  if (await exists(resolve(dirPath, ".p4config"))) {
    return true;
  }
  if (await exists(resolve(dirPath, "P4CONFIG"))) {
    return true;
  }
  return false;
}

async function readRuleFile(path: string): Promise<LoadedRuleFile | null> {
  try {
    const fileStat = await stat(path);
    if (!fileStat.isFile()) {
      return null;
    }
    const content = (await readFile(path, "utf8")).trim();
    if (!content) {
      return null;
    }
    return {
      path,
      content,
      tokenEstimate: estimateTokens(content),
    };
  } catch {
    return null;
  }
}

async function collectProjectRuleFiles(sessionCwd: string): Promise<LoadedRuleFile[]> {
  const dirs: string[] = [];
  let cursor = resolve(sessionCwd);
  while (true) {
    dirs.push(cursor);
    if (await isStopDirectory(cursor)) {
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  const candidates = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];
  const found: LoadedRuleFile[] = [];
  for (const dir of dirs) {
    let matched: LoadedRuleFile | null = null;
    for (const name of candidates) {
      const rule = await readRuleFile(resolve(dir, name));
      if (rule) {
        matched = rule;
        break;
      }
    }
    if (matched) {
      found.push(matched);
    }
  }
  return found.reverse();
}

export async function loadRulesForSession(
  sessionCwd: string,
  rulesConfig: RulesConfig,
): Promise<LoadedRules> {
  if (!rulesConfig.enabled) {
    return {
      enabled: false,
      files: [],
      truncatedCount: 0,
      truncatedTokenEstimate: 0,
      maxTokens: rulesConfig.maxTokens,
      block: "",
    };
  }

  const files: LoadedRuleFile[] = [];
  const userRule = await readRuleFile(resolve(homedir(), ".infinity-agent", "AGENTS.md"));
  if (userRule) {
    files.push(userRule);
  }
  files.push(...(await collectProjectRuleFiles(sessionCwd)));

  const kept = [...files];
  let truncatedCount = 0;
  let truncatedTokenEstimate = 0;
  let usedTokens = kept.reduce((sum, item) => sum + item.tokenEstimate, 0);
  while (kept.length > 0 && usedTokens > rulesConfig.maxTokens) {
    const removed = kept.shift();
    if (!removed) {
      break;
    }
    truncatedCount += 1;
    truncatedTokenEstimate += removed.tokenEstimate;
    usedTokens -= removed.tokenEstimate;
  }

  if (kept.length === 0) {
    return {
      enabled: true,
      files: [],
      truncatedCount,
      truncatedTokenEstimate,
      maxTokens: rulesConfig.maxTokens,
      block:
        truncatedCount > 0
          ? `Project rules were skipped: token budget ${rulesConfig.maxTokens} exceeded by loaded files.`
          : "",
    };
  }

  const blocks: string[] = [];
  for (const rule of kept) {
    blocks.push(`[Rules file: ${rule.path}]\n${rule.content}`);
  }
  if (truncatedCount > 0) {
    blocks.unshift(
      `Note: ${truncatedCount} older/farther rule file(s) were omitted to stay within ${rulesConfig.maxTokens} tokens (estimated omitted: ${truncatedTokenEstimate}).`,
    );
  }
  return {
    enabled: true,
    files: kept,
    truncatedCount,
    truncatedTokenEstimate,
    maxTokens: rulesConfig.maxTokens,
    block: blocks.join("\n\n"),
  };
}
