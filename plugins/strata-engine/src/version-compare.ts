/**
 * Semantic version compare — the core registry's spelling, reimplemented
 * locally (ADR-0049 §4: the engine cannot import the registry it registers
 * into). Dot/hyphen/plus separated numeric segments; missing segments are 0,
 * so `0.1.7` < `0.1.73`.
 */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/).map((piece) => Number.parseInt(piece, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
