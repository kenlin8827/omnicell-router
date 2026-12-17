/** Normalize visual percentages without inventing a known value for bad input. */
export function progressPercent(value: number | null | undefined): number | null {
  return value == null || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
}
