/** Shared occupancy thresholds for every engine's RAM/VRAM bars. */
export function resourceUsage(ratio: number | null) {
  if (ratio == null || !Number.isFinite(ratio) || ratio < 0) return { percent: null, color: 'var(--text-dim)' };
  return {
    percent: Math.min(100, ratio * 100),
    color: ratio >= 0.9 ? 'var(--accent-rose)' : ratio >= 0.75 ? 'var(--accent-amber)' : 'var(--accent-emerald)',
  };
}
