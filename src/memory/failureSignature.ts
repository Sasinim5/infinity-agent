import { basename } from "node:path";

const FILE_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "filepath",
  "targetPath",
  "target_path",
  "target",
  "destination",
  "dest",
] as const;

function splitCommandTokens(command: string): string[] {
  const out: string[] = [];
  let i = 0;
  const text = command.trim();
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) {
      i += 1;
    }
    if (i >= text.length) {
      break;
    }
    const ch = text[i]!;
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i += 1;
      let token = "";
      while (i < text.length) {
        const c = text[i]!;
        if (c === "\\") {
          if (i + 1 < text.length) {
            token += text[i + 1]!;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        token += c;
        i += 1;
      }
      if (token) {
        out.push(token);
      }
      continue;
    }
    let token = "";
    while (i < text.length && !/\s/.test(text[i]!)) {
      token += text[i]!;
      i += 1;
    }
    if (token) {
      out.push(token);
    }
  }
  return out;
}

function isShellOperator(token: string): boolean {
  return token === "|" || token === "||" || token === "&&" || token === ";" || token === ">" || token === ">>";
}

function nextNonFlagToken(tokens: string[], start: number): string | null {
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (isShellOperator(token)) {
      return null;
    }
    if (token.startsWith("-") || token.startsWith("/")) {
      continue;
    }
    return token;
  }
  return null;
}

function shellTarget(command: string): string {
  const tokens = splitCommandTokens(command);
  if (tokens.length === 0) {
    return "unknown";
  }
  const head = basename(tokens[0]!).toLowerCase();
  if (!head) {
    return "unknown";
  }
  const second = nextNonFlagToken(tokens, 1);
  if (!second) {
    return head;
  }
  const secondLower = second.toLowerCase();
  if (secondLower === "run" || secondLower === "exec" || secondLower === "x") {
    const third = nextNonFlagToken(tokens, 2);
    if (third) {
      return `${head} ${secondLower} ${third.toLowerCase()}`;
    }
  }
  return `${head} ${secondLower}`;
}

function parseArgs(argsText: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return {};
}

function normalizePathLike(text: string): string {
  return text
    .replace(/[A-Za-z]:\\(?:[^\\\s:"'<>|]+\\)*[^\\\s:"'<>|]*/g, "<path>")
    .replace(/\/(?:[^/\s"']+\/)*[^/\s"']+/g, "<path>");
}

export function normalizeFailureError(errorText: string): string {
  const collapsed = normalizePathLike(errorText)
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, "<hex>")
    .replace(/\b\d+\b/g, "<num>")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.slice(0, 160);
}

export function normalizeFailureTarget(toolName: string, argsText: string): string {
  const lowerTool = toolName.toLowerCase();
  if (lowerTool === "shell") {
    const args = parseArgs(argsText);
    const command = typeof args.command === "string" ? args.command : "";
    return shellTarget(command);
  }
  if (lowerTool.startsWith("mcp__")) {
    return lowerTool;
  }
  const args = parseArgs(argsText);
  for (const key of FILE_PATH_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      return basename(value).toLowerCase();
    }
  }
  return lowerTool;
}

export function buildFailureSignature(input: {
  toolName: string;
  argsText: string;
  lastError: string;
}): { signature: string; toolName: string; target: string; normalizedError: string } {
  const toolName = input.toolName.toLowerCase();
  const target = normalizeFailureTarget(input.toolName, input.argsText);
  const normalizedError = normalizeFailureError(input.lastError);
  const signature = `${toolName}|${target}|${normalizedError}`;
  return { signature, toolName, target, normalizedError };
}

