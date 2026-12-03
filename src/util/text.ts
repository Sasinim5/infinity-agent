const ASCII_WORD_RE = /[a-z0-9]{2,}/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function tokenizeHybrid(input: string): string[] {
  const lowered = input.toLowerCase();
  const terms: string[] = [];

  const ascii = lowered.match(ASCII_WORD_RE);
  if (ascii) {
    terms.push(...ascii);
  }

  const cjkRuns: string[] = [];
  let currentRun = "";
  for (const char of input) {
    if (CJK_CHAR_RE.test(char)) {
      currentRun += char;
      continue;
    }
    if (currentRun) {
      cjkRuns.push(currentRun);
      currentRun = "";
    }
  }
  if (currentRun) {
    cjkRuns.push(currentRun);
  }

  for (const run of cjkRuns) {
    if (run.length === 1) {
      terms.push(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) {
      terms.push(`${run[i]}${run[i + 1]}`);
    }
  }

  return terms;
}

export function toHybridSearchText(input: string): string {
  return tokenizeHybrid(input).join(" ");
}

export function toFtsOrQuery(input: string, maxTerms = 32): string {
  const raw = tokenizeHybrid(input);
  const seen = new Set<string>();
  const tokens: Array<{ index: number; term: string; score: number }> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const term = raw[i];
    if (!term) {
      continue;
    }
    if (seen.has(term)) {
      continue;
    }
    seen.add(term);
    if (term.length < 2) {
      continue;
    }
    const hasDigit = /\d/.test(term);
    const score = term.length + (hasDigit ? 2 : 0);
    tokens.push({ index: i, term, score });
  }
  if (tokens.length === 0) {
    return "";
  }
  const capped =
    tokens.length <= maxTerms
      ? tokens
      : [...tokens]
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .slice(0, maxTerms)
          .sort((a, b) => a.index - b.index);
  return capped
    .map(({ term }) => `"${term.replaceAll("\"", "\"\"")}"`)
    .join(" OR ");
}

// Queries made of digits/symbols only (e.g. "1+1=3", "4.6.1") produce zero
// FTS terms; sliding 3-char substrings let LIKE-based fallback retrieval
// still match them against raw text.
export function buildSubstringTerms(input: string, maxTerms = 6): string[] {
  const cleaned = normalizeText(input).toLowerCase();
  if (cleaned.length < 2) {
    return [];
  }
  if (cleaned.length <= 4) {
    return [cleaned];
  }
  const terms: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + 3 <= cleaned.length && terms.length < maxTerms; i += 1) {
    const term = cleaned.slice(i, i + 3);
    if (term.trim().length < 3 || seen.has(term)) {
      continue;
    }
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function toLikePatterns(input: string, maxTerms = 6): string[] {
  return buildSubstringTerms(input, maxTerms).map(
    (term) => `%${escapeLikePattern(term)}%`,
  );
}

export function endsWithQuestion(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.endsWith("?") || trimmed.endsWith("？");
}
