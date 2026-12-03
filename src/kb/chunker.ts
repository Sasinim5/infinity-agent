import { createHash } from "node:crypto";

export interface KbChunkDraft {
  anchor: string;
  content: string;
  hash: string;
}

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".cs",
  ".gsc",
]);

const DEFINITION_RE =
  /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|enum)\s+([A-Za-z_][\w]*)|^\s*def\s+([A-Za-z_][\w]*)\s*\(|^\s*(?:[\w:<>\[\]\s*&]+)\s+([A-Za-z_][\w]*)\s*\([^;]*\)\s*\{?\s*$|^\s*function\s+([A-Za-z_][\w]*)\s*\(/;

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function splitByParagraph(text: string, maxChars: number): string[] {
  const paragraphs = text
    .split(/\n\s*\n/g)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (paragraphs.length === 0) {
    return [];
  }
  const out: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (!current) {
      current = paragraph;
      continue;
    }
    if (current.length + 2 + paragraph.length <= maxChars) {
      current += `\n\n${paragraph}`;
      continue;
    }
    out.push(current);
    current = paragraph;
  }
  if (current) {
    out.push(current);
  }
  return out;
}

function chunkMarkdownLike(text: string, maxChars: number): KbChunkDraft[] {
  const lines = text.split(/\r?\n/);
  const sections: Array<{ anchor: string; text: string }> = [];
  let currentAnchor = "intro";
  let bucket: string[] = [];
  const flush = (): void => {
    const body = bucket.join("\n").trim();
    if (!body) {
      return;
    }
    sections.push({ anchor: currentAnchor, text: body });
  };
  for (const line of lines) {
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)\s*$/);
    if (heading) {
      flush();
      currentAnchor = heading[2].trim().slice(0, 120);
      bucket = [];
      continue;
    }
    bucket.push(line);
  }
  flush();
  if (sections.length === 0) {
    sections.push({ anchor: "content", text: text.trim() });
  }
  const out: KbChunkDraft[] = [];
  for (const section of sections) {
    const pieces = splitByParagraph(section.text, maxChars);
    if (pieces.length === 0) {
      continue;
    }
    for (let i = 0; i < pieces.length; i += 1) {
      const content = pieces[i];
      const anchor = pieces.length > 1 ? `${section.anchor}#${i + 1}` : section.anchor;
      out.push({ anchor, content, hash: hashText(content) });
    }
  }
  return out;
}

function chunkCodeFallback(lines: string[], maxLines: number, overlap: number): KbChunkDraft[] {
  const out: KbChunkDraft[] = [];
  const step = Math.max(1, maxLines - overlap);
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + maxLines);
    const content = lines.slice(start, end).join("\n").trim();
    if (!content) {
      continue;
    }
    const anchor = `lines:${start + 1}-${end}`;
    out.push({ anchor, content, hash: hashText(content) });
    if (end >= lines.length) {
      break;
    }
  }
  return out;
}

function chunkCodeByDefinitions(text: string): KbChunkDraft[] {
  const lines = text.split(/\r?\n/);
  const starts: Array<{ line: number; anchor: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const matched = lines[i].match(DEFINITION_RE);
    if (!matched) {
      continue;
    }
    const name = matched.slice(1).find((v) => typeof v === "string" && v.length > 0) ?? "symbol";
    starts.push({ line: i, anchor: `${String(name)}` });
  }
  if (starts.length === 0) {
    return chunkCodeFallback(lines, 80, 10);
  }
  const out: KbChunkDraft[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i].line;
    const end = i + 1 < starts.length ? starts[i + 1].line : lines.length;
    const content = lines.slice(start, end).join("\n").trim();
    if (!content) {
      continue;
    }
    out.push({
      anchor: starts[i].anchor,
      content,
      hash: hashText(content),
    });
  }
  return out.length > 0 ? out : chunkCodeFallback(lines, 80, 10);
}

export function structuralChunk(input: {
  text: string;
  sourcePath: string;
  maxChars?: number;
}): KbChunkDraft[] {
  const maxChars = Math.max(500, input.maxChars ?? 1500);
  const text = input.text.replace(/\r\n/g, "\n");
  if (!text.trim()) {
    return [];
  }
  const lower = input.sourcePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  if (CODE_EXTENSIONS.has(ext)) {
    const pieces = chunkCodeByDefinitions(text);
    return pieces.flatMap((piece) => {
      if (piece.content.length <= maxChars) {
        return [piece];
      }
      return splitByParagraph(piece.content, maxChars).map((part, idx) => ({
        anchor: `${piece.anchor}#${idx + 1}`,
        content: part,
        hash: hashText(part),
      }));
    });
  }
  return chunkMarkdownLike(text, maxChars);
}

export function contentHash(value: string): string {
  return hashText(value);
}
