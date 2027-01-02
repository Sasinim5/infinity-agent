/**
 * Diagnostics for a failed exact match in edit_file: locate the most similar
 * text and show where it differs. Only ever used to build an error message —
 * edits are never applied to an approximate match.
 */

const MAX_SOURCE_LINES = 20_000;
const MAX_SAMPLED_LINES = 12;
const MAX_COMPARE_CHARS = 200;
const MAX_SNIPPET_LINES = 12;
const MAX_SHOWN_CHARS = 300;
const MIN_SIMILARITY = 0.6;

function bigrams(line: string): Set<string> {
  const text = line.trim().slice(0, MAX_COMPARE_CHARS);
  const out = new Set<string>();
  if (text.length === 1) {
    out.add(text);
  }
  for (let i = 0; i + 1 < text.length; i += 1) {
    out.add(text.slice(i, i + 2));
  }
  return out;
}

/** Mostly "how much of `wanted` is present", because old_string may start or end mid-line. */
function similarity(wanted: Set<string>, candidate: Set<string>): number {
  if (wanted.size === 0 || candidate.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const gram of wanted) {
    if (candidate.has(gram)) {
      shared += 1;
    }
  }
  return 0.7 * (shared / wanted.size) + 0.3 * ((2 * shared) / (wanted.size + candidate.size));
}

function show(line: string): string {
  return line.length > MAX_SHOWN_CHARS ? `${line.slice(0, MAX_SHOWN_CHARS)}... [line truncated]` : line;
}

/** Both inputs must already use \n line endings. Returns null when nothing is similar enough. */
export function describeClosestMatch(source: string, wanted: string): string | null {
  const sourceLines = source.split("\n");
  if (sourceLines.length > MAX_SOURCE_LINES) {
    return null;
  }
  const wantedLines = wanted.split("\n");
  while (wantedLines.length > 1 && !wantedLines[0]!.trim()) {
    wantedLines.shift();
  }
  while (wantedLines.length > 1 && !wantedLines[wantedLines.length - 1]!.trim()) {
    wantedLines.pop();
  }

  const nonBlank = wantedLines.flatMap((line, offset) => (line.trim() ? [offset] : []));
  if (nonBlank.length === 0) {
    return null;
  }
  const stride = Math.max(1, nonBlank.length / MAX_SAMPLED_LINES);
  const samples: Array<{ offset: number; grams: Set<string> }> = [];
  for (let i = 0; i < nonBlank.length && samples.length < MAX_SAMPLED_LINES; i += stride) {
    const offset = nonBlank[Math.floor(i)]!;
    samples.push({ offset, grams: bigrams(wantedLines[offset]!) });
  }

  const sourceGrams = sourceLines.map(bigrams);
  let bestStart = -1;
  let bestScore = 0;
  for (let start = 0; start < sourceLines.length; start += 1) {
    let total = 0;
    for (const sample of samples) {
      const candidate = sourceGrams[start + sample.offset];
      if (candidate) {
        total += similarity(sample.grams, candidate);
      }
    }
    const score = total / samples.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  if (bestStart < 0 || bestScore < MIN_SIMILARITY) {
    return null;
  }

  const last = wantedLines.length - 1;
  const firstDiff = wantedLines.findIndex((line, offset) => {
    const actual = sourceLines[bestStart + offset];
    if (actual === undefined) {
      return true;
    }
    if (last === 0) {
      return !actual.includes(line);
    }
    if (offset === 0) {
      return !actual.endsWith(line);
    }
    return offset === last ? !actual.startsWith(line) : actual !== line;
  });

  const end = Math.min(sourceLines.length, bestStart + wantedLines.length);
  const from = Math.min(Math.max(bestStart, bestStart + Math.max(0, firstDiff) - 3), end - 1);
  const to = Math.min(end, from + MAX_SNIPPET_LINES);
  const out = [`Closest text in the file, lines ${from + 1}-${to} (nothing was edited):`];
  out.push("<<<", ...sourceLines.slice(from, to).map(show), ">>>");
  if (firstDiff >= 0) {
    const actual = sourceLines[bestStart + firstDiff];
    out.push(
      `First difference at line ${bestStart + firstDiff + 1}:`,
      `  file:       ${actual === undefined ? "(end of file)" : JSON.stringify(show(actual))}`,
      `  old_string: ${JSON.stringify(show(wantedLines[firstDiff]!))}`,
    );
  }
  return out.join("\n");
}
