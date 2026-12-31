/** Display name for ONE credential row.
 *
 *  Every surface that names a credential must go through this: the console has many
 *  independent render sites (Keys page, models dialog, guardrails matrix, probe
 *  failure text, quota page, failures, rate-limit, sessions), and when each one
 *  composed `label ?? mask ?? unnamed` itself they drifted — the machine-login row
 *  showed up as "unnamed" wherever a site had not learned about it yet. One resolver,
 *  one answer.
 *
 *  Resolution order:
 *  1. `machineLogin` — the row is this machine's own CLI login, whose name is FIXED
 *     (the console refuses to rename it). A stale label must not override it.
 *  2. the operator's `label`.
 *  3. the fallback the caller supplies — built with `credentialFallbackName()` so
 *     an unlabeled row names itself by the masked key (then `#prefix`), never a bare
 *     "unnamed" wall unless the credential left the chain and no prefix is known.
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

/** The identifying `fallback.unnamed` for an unlabeled credential row: the masked
 *  key the operator pasted (what "which key is this" means to them), then the
 *  display-safe `#prefix` fingerprint, and only when neither exists the localized
 *  unnamed placeholder. The raw key never enters here — `maskedKey` is the
 *  `maskSecret()` echo the read routes project. */
export function credentialFallbackName(
  row: { maskedKey?: string; keyHashPrefix?: string },
  unnamed: string,
): string {
  return row.maskedKey || (row.keyHashPrefix ? `#${row.keyHashPrefix}` : unnamed);
}
