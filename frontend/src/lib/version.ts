/**
 * Version ordering for the local-engine cards.
 *
 * Mirrors `compareVersions` in `backend/src/local/engines.ts` (same grammar:
 * dot / `-` / `+` separated numeric segments, a missing side counts as 0, so
 * `0.2` > `0.2.0` and `0.1.70` > `0.1.69`). Kept as a mirror rather than a
 * single import because the console bundle cannot reach backend sources; if the
 * backend rule ever changes, change both in the same commit.
 *
 * A plain string comparison is wrong here in a way that shows up as real UI:
 * `0.1.9 > 0.1.10` lexicographically, so an older offer would be hidden and a
 * NEWER installed build would be offered as an "update" (a downgrade).
 */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string): number[] => value.split(/[.+-]/).map((piece) => Number.parseInt(piece, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/** True only when `offered` is strictly NEWER than `installed`. A same-or-older
 *  offer is not an update: the operator may have installed a newer build than
 *  the release list advertises (nightly tags move). */
export function isNewerVersion(offered: string, installed: string): boolean {
  return compareVersions(offered, installed) > 0;
}
