import type { BreakerInfo, CredentialHealth } from './api';
import { credentialDisplayName, credentialFallbackName } from './credential-name';

/**
 * Pure (model × credential) matrix builder for the guardrails grid
 * Lives apart from the page so the join/fold
 * semantics — the load-bearing rules of the view — carry a runnable check
 * (scripts/check-guardrails-matrix.ts) without a browser.
 */

export const STATE_ORDER: Record<BreakerInfo['state'], number> = { OPEN: 0, HALF_OPEN: 1, CLOSED: 2 };

/**
 * The grid unit: one (model × credential) tuple — the atomic breaker key.
 *
 * `snap` resolves the tuple's own breaker state:
 *   model_credential — the tuple's state machine (scope label explains the
 *                      blast radius: 'model_credential' | 'provider_credential' | 'model' | 'provider');
 *                      single-credential chains key this tuple by the real prefix
 *   model fold       — display fallback when this tuple has no breaker yet
 *   undefined        — never failed on this model × credential, no breaker yet
 */
export interface ModelCredentialCard {
  key: string;
  modelId: string;
  provider: string;
  /** Store credential identity; '' for the synthetic config-key column. */
  prefix: string;
  credentialId?: string;
  label: string;
  /** True for the config-baked single key of a chainless provider. */
  synthetic: boolean;
  /** Breaker prefix matched neither the store roster nor the runtime key
   *  directory (rotated key / store unreadable) — the label is a bare #hash. */
  unmatched?: boolean;
  maskedKey?: string;
  suspect: boolean;
  disabled: boolean;
  disabledReason?: string;
  snap?: BreakerInfo;
  /** The snapshot's OWN tuple key — where recovery must aim. Set when the
   *  card joins a real-prefix model-credential snapshot; absent for the
   *  model-mirror fallback (a single-credential chain with no tuple breaker). */
  snapPrefix?: string;
  snapSource: 'model_credential' | 'model-mirror';
  /** The DERIVED model fold (worst tuple state) — display/button context only,
   *  never painted onto this card's own state. */
  modelSnap?: BreakerInfo;
  chainLen: number;
}

/** Runtime credential hashes exposed by /api/admin/status (`credentialHashes`). */
export interface CredentialHash {
  provider: string;
  keyHashPrefix: string;
}

/** Injected display strings — the module stays i18n-free to stay testable. */
export interface MatrixLabels {
  /** Last-resort stand-in when an unlabeled store row has neither a masked key
   *  nor a `#prefix` (i18n key: credentialUnnamed). */
  unnamed: string;
  /** Display name for the provider's config-baked key. */
  configKey: string;
  /** Name of the machine-login row (i18n key: credentialMachineLogin). */
  machineLogin: string;
}

/**
 * The card's own truth is ITS tuple breaker — pure breaker state. Operator
 * takedowns (DISABLED/SUSPECT) are a SEPARATE dimension (a management action,
 * not a breaker transition): they surface as the takedown badge + the dedicated
 * filter tab, never folded into the trip state. The derived model fold never
 * paints onto the card: a model-scope trip already lands on every tuple, so
 * a tripped card IS tripped, and a healthy card stays healthy even when a
 * sibling credential is cooling down (no more cross-credential pollution).
 */
export function effectiveState(c: ModelCredentialCard): BreakerInfo['state'] {
  return c.snap?.state ?? 'CLOSED';
}

/** Routing truth (`isModelCredentialOut`): selection will NEVER pick this model × credential. */
export function isTakenDown(c: ModelCredentialCard): boolean {
  return c.disabled || c.suspect;
}

/**
 * Whether this card may surface the derived model fold as a MODEL-level
 * takedown. Only a fold whose own blast radius is `model` or `provider`
 * qualifies: a provider-credential- or model_credential-scoped sibling trip raises the same fold
 * (worst-state aggregate), and painting THAT as the model layer relabels a
 * credential fault as a model outage on a card whose own tuple is healthy
 * (ADR-0004 §2: the fold is display context, never the card's own truth).
 */
export function isModelWideTrip(c: ModelCredentialCard): boolean {
  return (
    !!c.modelSnap &&
    c.modelSnap.state !== 'CLOSED' &&
    (c.modelSnap.scope === 'model' || c.modelSnap.scope === 'provider')
  );
}

export function effectiveCooldown(c: ModelCredentialCard): number {
  return c.snap?.remainingCooldownMs ?? 0;
}

/**
 * The triple's identity — mirrors backend `suspectCredentialId`
 * (`providerId::keyHashPrefix`): a key fingerprint can exist under two
 * providers and must stay two distinct tuples/cards. Used for the card key,
 * the breaker join index and the covered set — never key any of them on
 * `modelId + prefix` alone.
 */
function tupleKey(modelId: string, provider: string, keyHashPrefix: string): string {
  return `${modelId}#${provider}#${keyHashPrefix}`;
}

export function buildModelCredentialCards(
  modelBreakers: BreakerInfo[],
  modelCredentialBreakers: BreakerInfo[],
  storeCredentials: CredentialHealth[],
  credentialHashes: CredentialHash[],
  labels: MatrixLabels
): ModelCredentialCard[] {
  const breakerBy = new Map<string, BreakerInfo>();
  for (const b of modelCredentialBreakers) {
    // `''` (sentinel chain-less tuple) is a valid key — only undefined is absent.
    if (b.keyHashPrefix !== undefined) breakerBy.set(tupleKey(b.modelId, b.provider, b.keyHashPrefix), b);
  }
  const credentialsByProvider = new Map<string, CredentialHealth[]>();
  for (const a of storeCredentials) {
    if (!a.keyHashPrefix) continue;
    const arr = credentialsByProvider.get(a.providerId);
    if (arr) arr.push(a);
    else credentialsByProvider.set(a.providerId, [a]);
  }
  const items: ModelCredentialCard[] = [];
  const covered = new Set<string>();
  for (const b of modelBreakers) {
    const accts = credentialsByProvider.get(b.provider) ?? [];
    if (accts.length === 0) {
      // Chainless provider (mock/stub call sites): one synthetic column.
      items.push({
        key: `${b.modelId}#${b.provider}#@config`,
        modelId: b.modelId,
        provider: b.provider,
        prefix: '',
        label: labels.configKey,
        synthetic: true,
        suspect: false,
        disabled: false,
        snap: b,
        snapSource: 'model-mirror',
        modelSnap: b,
        chainLen: 1,
      });
      continue;
    }
    for (const a of accts) {
      const prefix = a.keyHashPrefix!;
      const modelCredentialSnap = breakerBy.get(tupleKey(b.modelId, b.provider, prefix));
      covered.add(tupleKey(b.modelId, b.provider, prefix));
      items.push({
        key: tupleKey(b.modelId, b.provider, prefix),
        modelId: b.modelId,
        provider: b.provider,
        prefix,
        credentialId: a.id,
        // ProvidersPage convention (credentialName): an unlabeled row names
        // itself by the masked key, then `#prefix` — never the raw internal
        // credentialId, never an invented name.
        label: credentialDisplayName(a, {
          unnamed: credentialFallbackName({ maskedKey: a.maskedKey, keyHashPrefix: prefix }, labels.unnamed),
          machineLogin: labels.machineLogin,
        }),
        synthetic: false,
        maskedKey: a.maskedKey,
        suspect: a.suspect,
        disabled: a.disabled,
        disabledReason: a.disabledReason,
        snap: modelCredentialSnap ?? (accts.length === 1 ? b : undefined),
        snapPrefix: modelCredentialSnap ? prefix : undefined,
        snapSource: modelCredentialSnap ? 'model_credential' : 'model-mirror',
        modelSnap: b,
        chainLen: accts.length,
      });
    }
  }
  // Orphan model-credential breakers: the model left the registry, or the prefix belongs
  // to a serving key the store roster does not list (the inline config-baked
  // default credential — boot-direct unshifts it outside the store). Identify the
  // latter through the runtime credential directory before falling back to a
  // bare #hash + unmatched explanation.
  for (const p of modelCredentialBreakers) {
    // The matrix module OWNS this orphan contract (pinned by
    // scripts/check-guardrails-matrix): a tuple whose model left the registry
    // still renders — dropping it would hide a live breaker.
    if (p.keyHashPrefix === undefined || covered.has(tupleKey(p.modelId, p.provider, p.keyHashPrefix))) continue;
    // Provider-scoped lookup: the same fingerprint under another provider is a
    // different credential row and must never lend this orphan its label/takedown.
    const a = storeCredentials.find((x) => x.providerId === p.provider && x.keyHashPrefix === p.keyHashPrefix);
    const isServingKey = credentialHashes.some(
      (h) => h.keyHashPrefix === p.keyHashPrefix && h.provider === p.provider
    );
    items.push({
      key: tupleKey(p.modelId, p.provider, p.keyHashPrefix),
      modelId: p.modelId,
      provider: p.provider,
      prefix: p.keyHashPrefix,
      credentialId: a?.id,
      label: a
        ? credentialDisplayName(a, {
            unnamed: credentialFallbackName(
              { maskedKey: a.maskedKey, keyHashPrefix: a.keyHashPrefix ?? p.keyHashPrefix },
              labels.unnamed,
            ),
            machineLogin: labels.machineLogin,
          })
        : isServingKey ? labels.configKey : `#${p.keyHashPrefix}`,
      synthetic: false,
      unmatched: !a && !isServingKey,
      maskedKey: a?.maskedKey,
      suspect: a?.suspect ?? false,
      disabled: a?.disabled ?? false,
      disabledReason: a?.disabledReason,
      snap: p,
      snapSource: 'model_credential',
      modelSnap: modelBreakers.find((b) => b.modelId === p.modelId && b.provider === p.provider),
      chainLen: a ? 1 : 0,
    });
  }
  return items;
}
