import { ApiKeyConfig, ModelAccessConfig } from '../config/types.js';
import { TierLevel } from '../types/router.js';

export type { ModelAccessConfig };

/** Chars permitted in a model-access entry: model ids plus the `*` wildcard.
 *  NOTE: a bare `*` does NOT pass this pattern (cannot be saved via the
 *  API/UI); the matcher below still tolerates one defensively. */
export const ENTRY_PATTERN = /^[A-Za-z0-9._:/\-]+(\*[A-Za-z0-9._:/\-]*)*$/;

/**
 * Virtual tier alias → tier name (`TierLevel | ''`). The four aliases are the
 * BARE tier names (`lite`/`plus`/`pro`/`ultra`) — reserved ids, registrable by
 * neither models nor combos. Policy lists accept them as tier-wide rules:
 * `deny plus` blocks EVERY plus-tier model. Bare `auto` and physical ids
 * return '' (no tier meaning).
 */
export function tierFromVirtualEntry(entry: string): TierLevel | '' {
  switch (entry) {
    case 'lite':
      return 'lite';
    case 'plus':
      return 'plus';
    case 'pro':
      return 'pro';
    case 'ultra':
      return 'ultra';
    default:
      return '';
  }
}

/** Compiled-entry cache — access lists are tiny but re-checked per candidate
 *  per request; compiling once per distinct entry is a free win. */
const ENTRY_MATCHER_CACHE = new Map<string, (modelId: string) => boolean>();

/**
 * Compile one model-access entry into a matcher. Entries containing `*` are
 * fnmatch-style wildcards (each `*` = any run of characters, including `/`,
 * so `zhipu/*` covers every zhipu model); plain entries match exactly.
 * Entries are validated against ENTRY_PATTERN at write time
 * (validateModelAccess), so the regex build here cannot throw on user input.
 */
function compileEntryMatcher(entry: string): (modelId: string) => boolean {
  let cached = ENTRY_MATCHER_CACHE.get(entry);
  if (cached) return cached;
  if (!entry.includes('*')) {
    cached = (modelId) => modelId === entry;
  } else {
    const re = new RegExp(
      '^' + entry.split('*').map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'
    );
    cached = (modelId) => re.test(modelId);
  }
  ENTRY_MATCHER_CACHE.set(entry, cached);
  return cached;
}

/**
 * Extract the effective model-access policy for a validated key.
 * Returns undefined when the key is unrestricted (no policy configured —
 * unrestricted is the default; restrictions only apply when a key has an
 * explicit modelAccess policy).
 */
export function getModelAccessPolicy(keyConfig?: ApiKeyConfig): ModelAccessConfig | undefined {
  if (!keyConfig) return undefined;
  const access = keyConfig.modelAccess;
  if (!access || (access.mode !== 'allow' && access.mode !== 'deny')) return undefined;
  if (!Array.isArray(access.models)) return undefined;
  return { mode: access.mode, models: access.models.filter((m) => typeof m === 'string' && m.length > 0) };
}

/**
 * Does `policy` admit the model? List entries are exact ids, `*` wildcards,
 * OR virtual tier aliases (`lite`/`plus`/`pro`/`ultra`) which
 * match EVERY model of that tier — pass the candidate's `tier` to enable that
 * expansion (undefined tier = entries match by id/wildcard only).
 * Undefined policy (or empty list in deny mode) admits everything.
 */
export function isModelAllowed(modelId: string, policy?: ModelAccessConfig, tier?: string): boolean {
  if (!policy) return true;
  const hit = (entry: string) =>
    compileEntryMatcher(entry)(modelId) ||
    (tier !== undefined && tier !== '' && tierFromVirtualEntry(entry) === tier);
  if (policy.mode === 'deny') return !policy.models.some(hit);
  return policy.models.some(hit);
}

/**
 * Multi-membership variant of `isModelAllowed`: the model may belong to
 * SEVERAL tier pools (`tiers` = every tier claiming it). Allow mode admits
 * when the id matches an entry OR any membership tier matches a tier-alias
 * entry; deny mode rejects when the id matches an entry OR any membership
 * tier is denied — one denied pool is enough to veto the model.
 */
export function isModelAllowedInTiers(
  modelId: string,
  policy: ModelAccessConfig | undefined,
  tiers: readonly (string | undefined)[]
): boolean {
  if (!policy) return true;
  const idHit = policy.models.some((e) => compileEntryMatcher(e)(modelId));
  const tierHit = policy.models.some(
    (e) => tiers.some((t) => t !== undefined && t !== '' && tierFromVirtualEntry(e) === t)
  );
  if (policy.mode === 'deny') return !(idHit || tierHit);
  return idHit || tierHit;
}

/**
 * Entry-point check for a client-requested model name. Reduces the gateway's
 * accepted indirection layers to physical model ids, then applies `policy`:
 * - variant ids (`base-variant`, `base#variant`) → resolved via `variantBase`
 *   to the base model id that will actually serve
 * - combo ids → allowed only when EVERY member passes (no silent composition
 *   change: a combo with a denied member is rejected outright)
 * - virtual tier aliases: deny mode blocks explicitly listed tiers; ALLOW
 *   mode requires the alias to be named by the whitelist (exact or wildcard)
 *   — an unnamed entry is not part of the whitelist
 *
 * Returns { ok: true } or { ok: false, denied } with the denied ids
 * for the 403 error message.
 */
export function checkRequestedModel(
  requestedModel: string,
  policy: ModelAccessConfig | undefined,
  comboMembers: (comboId: string) => { id: string; tier?: string; tiers?: readonly (string | undefined)[] }[],
  variantBase?: (id: string) => { id: string; tier?: string; tiers?: readonly (string | undefined)[] } | undefined,
  modelTier?: (id: string) => string | readonly (string | undefined)[] | undefined
): { ok: true } | { ok: false; denied: string[] } {
  if (!policy) return { ok: true };
  const requested = requestedModel.trim();
  if (!requested) return { ok: true };

  if (requested === 'auto' || tierFromVirtualEntry(requested) !== '') {
    if (policy.mode === 'deny') {
      const reqTier = tierFromVirtualEntry(requested);
      if (reqTier && policy.models.some((e) => tierFromVirtualEntry(e) === reqTier)) {
        return { ok: false, denied: [requested] };
      }
      return { ok: true };
    }
    // Allow mode: virtual entries must be named by the whitelist.
    return isModelAllowed(requested, policy) ? { ok: true } : { ok: false, denied: [requested] };
  }

  const allowedEntry = (
    id: string,
    tier?: string,
    tiers?: readonly (string | undefined)[]
  ): boolean => (tiers && tiers.length > 0 ? isModelAllowedInTiers(id, policy, tiers) : isModelAllowed(id, policy, tier));

  // Variant syntax first — the base id is the physical model that serves.
  const resolved = variantBase?.(requested);
  const directTierOrTiers = resolved ? undefined : modelTier?.(requested);
  const candidate: { id: string; tier?: string; tiers?: readonly (string | undefined)[] } = resolved ?? (
    Array.isArray(directTierOrTiers)
      ? { id: requested, tiers: directTierOrTiers }
      : { id: requested, tier: directTierOrTiers as string | undefined }
  );

  const members = comboMembers(requested);
  if (members.length > 0) {
    // Tier-aware: combo members are decided with their membership set so that
    // virtual tier entries in the policy apply identically to the pool.
    const denied = members.filter((m) => !allowedEntry(m.id, m.tier, m.tiers));
    return denied.length === 0 ? { ok: true } : { ok: false, denied: denied.map((m) => m.id) };
  }

  return allowedEntry(candidate.id, candidate.tier, candidate.tiers)
    ? { ok: true }
    : { ok: false, denied: [candidate.id] };
}

/**
 * Should the virtual entry `id` (`auto` or a tier alias) surface as usable
 * for `policy`? `tierAllowed(tier)` reports whether at least one REGISTERED
 * model of that tier passes the (tier-expanded) policy.
 * - deny mode: usable unless its tier is explicitly denied, while anything
 *   is routable at all.
 * - allow mode: the whitelist must NAME the entry (exact or wildcard), AND
 *   it must be runtime-viable — bare `auto` needs at least one allowed model
 *   in ANY tier, a tier alias needs one in that tier — otherwise the preview
 *   would promise a 200 that the execution pool turns into a 403.
 */
export function isAutoEntryUsable(
  id: string,
  policy: ModelAccessConfig | undefined,
  tierAllowed: (tier: string) => boolean
): boolean {
  if (!policy) return true;
  const ALL_TIERS = ['lite', 'plus', 'pro', 'ultra'];
  const vt = tierFromVirtualEntry(id);
  if (policy.mode === 'deny') {
    if (vt && policy.models.some((e) => tierFromVirtualEntry(e) === vt)) return false;
    return ALL_TIERS.some(tierAllowed);
  }
  if (!isModelAllowed(id, policy)) return false;
  if (!vt) return ALL_TIERS.some(tierAllowed);
  return tierAllowed(vt);
}

/** Registry surface the access check resolves indirection through. */
export interface ModelAccessRegistry {
  getModel: (id: string) => { id?: string; tier?: string } | undefined;
  resolveCombo: (comboId: string) => { id: string; tier?: string }[];
  resolveVariantRef: (modelId: string) => { base: { id: string; tier?: string } } | null;
  tiersOf?: (model: any) => readonly string[];
  getModelsByUpstreamName?: (bareName: string) => { id: string; tier?: string }[];
}

/**
 * Evaluate one requested model against a key's policy. Transport-neutral: the
 * Fastify guard and gateway-driven completions share this verdict (and its
 * message), each writing the 403 on its own terminal.
 */
export function checkModelAccess(
  registry: ModelAccessRegistry,
  keyConfig: ApiKeyConfig | undefined,
  requestedModel: string
): { ok: true } | { ok: false; message: string } {
  const policy = getModelAccessPolicy(keyConfig);
  const trimmed = requestedModel.trim();
  const tiersFor = (model: { tier?: string }): readonly string[] | undefined => {
    const tiers = registry.tiersOf?.(model);
    return tiers && tiers.length > 0 ? tiers : undefined;
  };
  let effectiveModel = trimmed;
  if (
    policy &&
    trimmed &&
    trimmed !== 'auto' &&
    tierFromVirtualEntry(trimmed) === '' &&
    !trimmed.includes('/') &&
    !registry.getModel(trimmed) &&
    !registry.resolveVariantRef(trimmed) &&
    registry.resolveCombo(trimmed).length === 0 &&
    registry.getModelsByUpstreamName
  ) {
    const hits = registry.getModelsByUpstreamName(trimmed);
    if (hits.length > 0) {
      const allowedHit = hits.find((hit) => {
        const tiers = tiersFor(hit);
        return tiers ? isModelAllowedInTiers(hit.id, policy, tiers) : isModelAllowed(hit.id, policy, hit.tier);
      });
      effectiveModel = (allowedHit ?? hits[0]!).id;
    }
  }
  const verdict = checkRequestedModel(
    effectiveModel,
    policy,
    (comboId) =>
      registry.resolveCombo(comboId).map((mem) => ({
        id: mem.id,
        tier: mem.tier,
        tiers: tiersFor(mem),
      })),
    (id) => {
      const ref = registry.resolveVariantRef(id);
      return ref ? { id: ref.base.id, tier: ref.base.tier, tiers: tiersFor(ref.base) } : undefined;
    },
    (id) => {
      const model = registry.getModel(id);
      if (!model) return undefined;
      return tiersFor(model) ?? model.tier;
    }
  );
  if (verdict.ok) return { ok: true };
  return {
    ok: false,
    message: `API key '${keyConfig?.name || ''}' is not allowed to use model '${requestedModel}' (model policy: ${policy!.mode} [${policy!.models.join(', ')}])`,
  };
}

/**
 * Fastify guard factory shared by all inference surfaces
 * (/v1/chat/completions, /v1/messages, /v1/responses, /v1/systemone).
 * Reads the `authInfo`
 * the auth preHandler attached (absent when auth is disabled — unrestricted),
 * resolves variants/combos to physical member ids and 403s with an
 * OpenAI-style error when the key's policy denies the requested model.
 */
export function makeModelAccessGuard(registry: ModelAccessRegistry) {
  return (
    req: unknown,
    reply: { status(code: number): { send(payload: unknown): unknown } },
    requestedModel: string
  ): boolean => {
    // authInfo is attached by the auth preHandler (same boundary as
    // transport-fastify / captureKeyIdentity); Fastify's request type does
    // not declare it.
    const authed = req as { authInfo?: { keyConfig?: ApiKeyConfig } };
    const keyConfig = authed.authInfo?.keyConfig;
    const verdict = checkModelAccess(registry, keyConfig, requestedModel);
    if (verdict.ok) return true;
    reply.status(403).send({
      error: {
        message: verdict.message,
        type: 'invalid_request_error',
        code: 'model_not_allowed',
      },
    });
    return false;
  };
}
