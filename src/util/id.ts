export function shortId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}
