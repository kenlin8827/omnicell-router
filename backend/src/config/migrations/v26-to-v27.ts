/**
 * Migration v26 -> v27 — rename trip scope `'pair'` to `'model_credential'`
 * and `'credential'` to `'provider_credential'`.
 *
 * v27 replaces the abstract breaker trip-scope token `'pair'` with the
 * domain-explicit `'model_credential'` and the ambiguous `'credential'` token
 * with `'provider_credential'` across `circuitBreaker.rules.trip.*.scope`
 * and `circuitBreaker.rules.byProvider.*.trip.*.scope` (covering both the
 * grouped `resilience.circuitBreaker` disk shape and the pre-v1 flat
 * `circuitBreaker` shape). Missing keys are never materialized, and both
 * `'pair'` and `'credential'` remain accepted as read-only input aliases in
 * `config/index.ts` and `resilience/circuit-breaker.ts`.
 *
 * The layout table is unchanged from v26: `resilience.circuitBreaker` is a
 * single whole-node row. `projectBack` restores `'pair'` and `'credential'`
 * in the v26 downgrade shadow (the previous build's reader only knows the
 * retired spellings) while the live file stays canonical.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V27` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v28 ships.
 */
import { SECTION_MOVES_V26, type DiskConfigV26 } from './v25-to-v26.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v27 layout: unchanged from v26 — rule scopes ride `resilience.circuitBreaker`. */
export const SECTION_MOVES_V27: ReadonlyArray<SectionMove> = SECTION_MOVES_V26;

/** Disk format of schemaVersion 27: identical layout shape to v26. */
export type DiskConfigV27 = DiskConfigV26;

const V26_TO_V27_SCOPES: Record<string, string> = {
  pair: 'model_credential',
  credential: 'provider_credential',
};

const V27_TO_V26_SCOPES: Record<string, string> = {
  model_credential: 'pair',
  provider_credential: 'credential',
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function rewriteTripMap(
  tripRaw: unknown,
  scopeMap: Record<string, string>
): { next: Record<string, unknown>; changed: boolean } {
  const trip = asRecord(tripRaw);
  if (!trip) return { next: {}, changed: false };
  let changed = false;
  const next: Record<string, unknown> = { ...trip };
  for (const [ruleKey, ruleVal] of Object.entries(trip)) {
    const rule = asRecord(ruleVal);
    if (!rule || typeof rule.scope !== 'string') continue;
    const toScope = scopeMap[rule.scope];
    if (!toScope) continue;
    next[ruleKey] = { ...rule, scope: toScope };
    changed = true;
  }
  return changed ? { next, changed: true } : { next: trip, changed: false };
}

function rewriteRulesNode(
  rulesRaw: unknown,
  scopeMap: Record<string, string>
): { next: Record<string, unknown>; changed: boolean } {
  const rules = asRecord(rulesRaw);
  if (!rules) return { next: {}, changed: false };
  let changed = false;
  const next: Record<string, unknown> = { ...rules };

  if ('trip' in rules) {
    const tripRes = rewriteTripMap(rules.trip, scopeMap);
    if (tripRes.changed) {
      next.trip = tripRes.next;
      changed = true;
    }
  }

  const byProvider = asRecord(rules.byProvider);
  if (byProvider) {
    let bpChanged = false;
    const nextByProvider: Record<string, unknown> = { ...byProvider };
    for (const [providerId, provRaw] of Object.entries(byProvider)) {
      const provRules = asRecord(provRaw);
      if (!provRules || !('trip' in provRules)) continue;
      const provTripRes = rewriteTripMap(provRules.trip, scopeMap);
      if (!provTripRes.changed) continue;
      nextByProvider[providerId] = { ...provRules, trip: provTripRes.next };
      bpChanged = true;
    }
    if (bpChanged) {
      next.byProvider = nextByProvider;
      changed = true;
    }
  }

  return changed ? { next, changed: true } : { next: rules, changed: false };
}

function rewriteCircuitBreakerNode(
  cbRaw: unknown,
  scopeMap: Record<string, string>
): { next: Record<string, unknown>; changed: boolean } {
  const cb = asRecord(cbRaw);
  if (!cb || !('rules' in cb)) return { next: {}, changed: false };
  const rulesRes = rewriteRulesNode(cb.rules, scopeMap);
  if (!rulesRes.changed) return { next: cb, changed: false };
  return { next: { ...cb, rules: rulesRes.next }, changed: true };
}

function rewriteDiskCircuitBreakerScopes(
  raw: Record<string, unknown>,
  scopeMap: Record<string, string>
): Record<string, unknown> {
  const resilience = asRecord(raw.resilience);
  const groupedRes =
    resilience && 'circuitBreaker' in resilience
      ? rewriteCircuitBreakerNode(resilience.circuitBreaker, scopeMap)
      : { next: {}, changed: false };
  const flatRes =
    'circuitBreaker' in raw
      ? rewriteCircuitBreakerNode(raw.circuitBreaker, scopeMap)
      : { next: {}, changed: false };

  if (!groupedRes.changed && !flatRes.changed) return { ...raw };
  return {
    ...raw,
    ...(groupedRes.changed && resilience
      ? { resilience: { ...resilience, circuitBreaker: groupedRes.next } }
      : {}),
    ...(flatRes.changed ? { circuitBreaker: flatRes.next } : {}),
  };
}

export const migrationV26ToV27: Migration = {
  from: 26,
  to: 27,
  warn: [
    'schemaVersion 27 renames circuitBreaker.rules.trip.*.scope values "pair" to "model_credential" and "credential" to "provider_credential" (and under rules.byProvider.*.trip.*.scope when present). "pair" and "credential" remain accepted as read-only input aliases',
  ],
  // Pure, idempotent shape transform: never mutates input and never
  // materializes absent keys.
  migrate: (raw) => rewriteDiskCircuitBreakerScopes(raw, V26_TO_V27_SCOPES),
  // Downgrade shadow (ADR-0016 §2): the v26 build's resolver reads only the
  // retired `'pair'` and `'credential'` tokens, so restore them in the
  // projected v26 file.
  projectBack: (disk) => rewriteDiskCircuitBreakerScopes(disk, V27_TO_V26_SCOPES),
};
