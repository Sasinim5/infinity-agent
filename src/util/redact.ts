const REDACTION_PATTERNS: RegExp[] = [
  /\bsk-[a-zA-Z0-9]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bya29\.[A-Za-z0-9._-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  /\b(api[_-]?key)\s*=\s*([^\s"'`;]{6,})/gi,
  /\b(password|passwd|pwd)\s*=\s*([^\s"'`;]{4,})/gi,
  /\bBearer\s+[A-Za-z0-9._\-~+/]+=*\b/g,
  /(?:api[_-]?key|token|secret|password|authorization|bearer)\s*[:=]?\s*["']?[A-Za-z0-9+/_=-]{16,}/gi,
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function redactSecrets(text: string): string {
  let next = text;
  for (const pattern of REDACTION_PATTERNS) {
    next = next.replace(pattern, "[REDACTED]");
  }
  return next;
}

export function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item));
  }
  if (!isObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = redactUnknown(val);
  }
  return out;
}
