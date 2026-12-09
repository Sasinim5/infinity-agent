export function clampShellTimeoutSec(value: number | undefined): number {
  const parsed = Number.isFinite(value) ? Math.floor(value as number) : 120;
  return Math.min(600, Math.max(1, parsed));
}
