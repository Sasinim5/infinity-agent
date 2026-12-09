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

function firstToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return "unknown";
  }
  const match = trimmed.match(/^"([^"]+)"|'([^']+)'|([^\s]+)/);
  const token = match ? match[1] ?? match[2] ?? match[3] ?? "" : "";
  if (!token) {
    return "unknown";
  }
  return basename(token).toLowerCase();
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
    return firstToken(command);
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

