/** Display name for ONE credential row.
 *
 *  Every surface that names a credential must go through this: the console has five
 *  independent render sites (Keys page, models dialog, guardrails matrix, probe
 *  failure text, quota page), and when each one composed `label ?? mask ?? unnamed`
 *  itself they drifted — the machine-login row showed up as "unnamed" wherever a
 *  site had not learned about it yet. One resolver, one answer.
 *
 *  Resolution order:
 *  1. `machineLogin` — the row is this machine's own CLI login, whose name is FIXED
 *     (the console refuses to rename it). A stale label must not override it.
 *  2. the operator's `label`.
 *  3. the fallback the caller supplies (`unnamed`, or a masked key where the surface
 *     has no mask column of its own).
 *
 *  It stays i18n-free on purpose: the caller passes the already-localized strings, so
 *  this module can serve tests and non-React callers alike. */
export function credentialDisplayName(
  row: { label?: string; machineLogin?: boolean },
  fallback: { unnamed: string; machineLogin?: string },
): string {
  if (row.machineLogin) return fallback.machineLogin ?? fallback.unnamed;
  return row.label?.trim() || fallback.unnamed;
}
