import type { ProviderRegistry } from './registry.js';
import type { ComboConfig, ModelRegistration } from '../config/types.js';
import type { CatalogCost, CatalogModel, CatalogProviderRecord } from '../opencode/catalog/types.js';
import type { ModalityInput, ModalityOutput } from '../plugins/catalog-def.js';
import { catalogDisableable } from '../opencode/catalog/reasoning-declaration.js';
import { isModelAllowed, isModelAllowedInTiers } from '../auth/model-access.js';
import type { ModelAccessConfig } from '../config/types.js';
import { EFFORT_LADDER, type ModelPricing, type TierLevel } from '../types/router.js';

/**
 * Capability envelope for VIRTUAL model refs (auto* aliases, tier aliases,
 * combos) — the shared math behind client-hook model records (pi models.json)
 * and the `/v1/models` `metadata` block. A virtual ref has no single physical
 * truth, but its member set bounds what every request can safely assume, so
 * the envelope claims LIMITS, never effort truth:
 *  - compaction limits: for TIER aliases (`lite`/`plus`/`pro`/`ultra`) and
 *    `auto` the context window is the DECLARED rung window
 *    (`VIRTUAL_CONTEXT_WINDOWS`, ADR-0041) — a property of the rung, not a
 *    min over whatever members currently populate it; combos keep the safe
 *    MIN across members (any member overflowing breaks the request);
 *  - image input: claimed only when EVERY member declares it (a
 *    vision-incapable failover member would 400 the attachment);
 *  - pricing: the chain-order LEADER (first member of the first tier in
 *    ladder order / first config-ordered combo member — the member that
 *    serves the request under priority selection);
 *  - the effort ladder is deliberately NOT part of the envelope — tier
 *    membership is rule-driven and drifts with every config save; the
 *    gateway clamps per request and reports truth via X-OCR-Thinking-*.
 */
export interface VirtualEnvelope {
  memberCount: number;
  contextWindow?: number;
  maxTokens?: number;
  imageInput?: boolean;
  /** Union of declared input modalities across accessible members (ADR-0064). */
  inputModalities?: ModalityInput[];
  /** Union of declared output modalities across accessible members (ADR-0064). */
  outputModalities?: ModalityOutput[];
  /** Leader pricing in the registry vocabulary (camelCase cache fields). */
  pricing?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
  /** Catalog display name of the leader, when the catalog has one. */
  leaderName?: string;
  /** Union capability flags across accessible members (pre-pool capability routing guarantees safe selection). */
  toolCall?: boolean;
  /** Intersection flag: kept conservative because upstreams may reject `temperature`. */
  temperature?: boolean;
  structuredOutput?: boolean;
}

/**
 * models.dev-shaped capability block for ONE model record (snake_case, aligned
 * with https://models.dev/api.json). Fields absent from the record stay
 * absent — consumers treat missing as unknown, not false.
 *
 * An always-think model is projected onto the models.dev vocabulary the way
 * models.dev itself would spell it: `effort` rows lose `none`, and a row that
 * empties under the strip is dropped. A `toggle` row carried beside a table is
 * dropped too — a toggle MEANS off is available, which is exactly the fact this
 * model denies. With every level row dropped, `reasoning_options: []` is the
 * honest "reasons, but no caller-visible level control".
 */
export function modelsDevBlock(cat: CatalogModel): Record<string, unknown> {
  // Derive the always-think fact exactly as routing does — the normalizer never
  // sets `reasoningDisableable`, so reading the field alone left the PUBLISHED
  // block advertising `none` on a no-`none` table while routing omitted it.
  const alwaysThinks = (cat.reasoningDisableable ?? catalogDisableable(cat)) === false;
  // Off allowed / not stated: the declaration is published verbatim. Always-think:
  // drop the `toggle` (it asserts off) and strip `none` from every effort row,
  // dropping a row that empties — `reasoning_options: []` is then the honest
  // "reasons, no caller-visible level control".
  const projected = cat.reasoningOptions
    ? alwaysThinks
      ? cat.reasoningOptions
          .filter((o) => o.type !== 'toggle')
          .map((o) => (o.type === 'effort' && Array.isArray(o.values) ? { ...o, values: o.values.filter((v) => v !== 'none') } : o))
          .filter((o) => !(o.type === 'effort' && Array.isArray(o.values) && o.values.length === 0))
      : cat.reasoningOptions
    : undefined;
  return {
    ...(cat.attachment !== undefined ? { attachment: cat.attachment } : {}),
    ...(cat.reasoning !== undefined ? { reasoning: cat.reasoning } : {}),
    ...(projected !== undefined ? { reasoning_options: projected } : {}),
    ...(cat.tool_call !== undefined ? { tool_call: cat.tool_call } : {}),
    ...(cat.temperature !== undefined ? { temperature: cat.temperature } : {}),
    ...(cat.structured_output !== undefined ? { structured_output: cat.structured_output } : {}),
    ...(cat.modalities ? { modalities: cat.modalities } : {}),
    ...(cat.limit ? { limit: cat.limit } : {}),
    ...(cat.cost ? { cost: cat.cost } : {}),
    ...(cat.interleaved ? { interleaved: cat.interleaved } : {}),
    ...(cat.status ? { status: cat.status } : {}),
  };
}

/**
 * models.dev-shaped capability block for a VIRTUAL ref from its envelope:
 * `reasoning:true` + the full effort ladder (the gateway clamps per request —
 * X-OCR-Thinking-* reports the truth), intersection tool/temperature/
 * structured-output flags, and min limits / leader cost from the members.
 */
export function virtualModelsDevBlock(env: VirtualEnvelope): Record<string, unknown> {
  const input = env.inputModalities && env.inputModalities.length > 0
    ? env.inputModalities
    : env.imageInput ? ['text', 'image'] : ['text'];
  const output = env.outputModalities && env.outputModalities.length > 0
    ? env.outputModalities
    : ['text'];
  return {
    ...(env.imageInput || input.includes('image') ? { attachment: true } : {}),
    reasoning: true,
    reasoning_options: [{ type: 'effort', values: [...EFFORT_LADDER] }],
    ...(env.toolCall ? { tool_call: true } : {}),
    ...(env.temperature ? { temperature: true } : {}),
    ...(env.structuredOutput ? { structured_output: true } : {}),
    modalities: { input, output },
    ...((env.contextWindow || env.maxTokens) ? { limit: { ...(env.contextWindow ? { context: env.contextWindow } : {}), ...(env.maxTokens ? { output: env.maxTokens } : {}) } } : {}),
    ...(env.pricing ? { cost: { input: env.pricing.input, output: env.pricing.output, cache_read: env.pricing.cacheRead, ...(env.pricing.cacheWrite !== undefined ? { cache_write: env.pricing.cacheWrite } : {}) } } : {}),
  };
}

/** The tier ladder in escalation order — `auto` spans all of it. */
export const TIER_LADDER: readonly TierLevel[] = ['lite', 'plus', 'pro', 'ultra'];

/**
 * Declared prompt windows for the virtual rows (ADR-0041).
 *
 * A tier's window is a property of the RUNG, not a min over whatever members
 * currently populate it: membership is rule-driven and drifts with every
 * config save, and a safe-min envelope made the advertised window change under
 * clients that had already cached it (one small member collapsed every row to
 * its window). The declared value is the CONTRACT every surface publishes —
 * `/v1/models` `metadata.limit.context`, `/v1/catalog.json`, the plugin
 * catalog capabilities and the Junie profile `maxContextLength`.
 *
 * A member whose real window is SMALLER than its rung's declared window is an
 * operator configuration error (the console flags it on save); the gateway
 * never silently truncates or rewrites the declaration. An upstream overflow
 * is relayed as the failure it is, except on the auto/cost lite-lead path,
 * where context overflow escalates to the escalation tail (ADR-0041).
 */
export const VIRTUAL_CONTEXT_WINDOWS: Record<TierLevel, number> = {
  lite: 128_000,
  plus: 200_000,
  pro: 400_000,
  ultra: 1_000_000,
};

/**
 * `auto` declares the plus rung. Its default smart path serves plus (the judge
 * only raises above it), and the cost-mode lite anchor escalates an overflowing
 * request to the escalation tier (plus under the cost ceiling) instead of
 * leaving a 128K window under a 200K declaration.
 */
export const AUTO_CONTEXT_WINDOW: number = VIRTUAL_CONTEXT_WINDOWS.plus;

/** Declared window for a tier alias or `auto`; undefined for any other id. */
export function virtualContextWindow(alias: string): number | undefined {
  if (alias === 'auto') return AUTO_CONTEXT_WINDOW;
  return (VIRTUAL_CONTEXT_WINDOWS as Record<string, number | undefined>)[alias];
}

/**
 * What each tier is FOR — a FUNCTION label, deliberately not a price or
 * capability ranking. The distinction matters: an ordering ("lite < plus <
 * pro < ultra, cheapest → broadest") makes every console decision land on the
 * top rung, because "best" is then unambiguous. A function label instead lets
 * a decider match a role's WORK to a tier.
 *
 * The wording mirrors the gateway's own pi-subagent default mapping
 * (cli/clients/pi.ts PI_SUBAGENT_TIERS), which is the one place these rungs
 * were already given meaning. It is an operator-facing convention, not a
 * routing rule: routing itself only knows pool membership.
 */
export const TIER_PURPOSE: Record<TierLevel, string> = {
  lite: 'recon & web research — breadth over depth, cheap single-shot work',
  plus: 'verification & delegation — check someone else\'s output, hand work out',
  pro: 'implementation & review — write code, review code',
  ultra: 'the oracle second opinion — the hardest judgment calls',
};

/** Minimal registry seam so callers can pass the live singleton (or a stub). */
export type CatalogList = () => Promise<CatalogProviderRecord[]>;

/**
 * The ONE catalog-cost → registration-pricing rule (no fabrication, ADR-0035):
 * input AND output must both be known or there is no price (`undefined`, never
 * a synthesized 0 — "free" is a lie the cost plane exists to remove). An absent
 * cached-READ rate derives from `input` (a vendor that publishes none bills
 * cache reads as input). An absent cached-WRITE rate is OMITTED, not zeroed:
 * `cache_write: 0` would publish "cache writes are free", a number the vendor
 * never stated. Shared by boot-direct (real models) and the virtual combo
 * envelope so the two derivations can never drift apart.
 */
export function pricingFromCost(cost: CatalogCost | undefined): ModelPricing | undefined {
  if (!cost || cost.input === undefined || cost.output === undefined) return undefined;
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cache_read ?? cost.input,
    ...(cost.cache_write !== undefined ? { cacheWrite: cost.cache_write } : {}),
  };
}

/**
 * One member's effective output cap: the registration's declared cap wins,
 * falling back to the catalog `limit.output`. Positive finite values only —
 * absent stays absent rather than becoming 0.
 */
export function resolvedOutputCap(
  registrationMaxOutputTokens: number | undefined,
  cat: CatalogModel | undefined
): number | undefined {
  for (const value of [registrationMaxOutputTokens, cat?.limit?.output]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Common math: safe-min limits, intersection image, leader pricing/name.
 *  `declaredContextWindow` overrides the safe-min context for refs whose
 *  window is a declaration (tier aliases / `auto`, ADR-0041). */
const ALL_INPUT_MODALITIES: readonly ModalityInput[] = ['text', 'image', 'audio', 'video', 'pdf'];
const ALL_OUTPUT_MODALITIES: readonly ModalityOutput[] = ['text', 'image', 'audio'];

function envelopeOf(
  memberCats: CatalogModel[],
  outputCaps: number[],
  leaderCat: CatalogModel | undefined,
  leaderPricing: ModelRegistration['pricing'] | undefined,
  fallbackCount: number,
  declaredContextWindow?: number
): VirtualEnvelope {
  const contexts = memberCats.map((c) => c.limit?.context).filter((n): n is number => typeof n === 'number' && n > 0);
  const outputs = outputCaps.filter((n) => typeof n === 'number' && n > 0);
  // Pre-pool capability routing (ADR-0064) ensures media/tool/structured-output
  // requests only route to capable members, so virtual rows advertise the UNION
  // of their accessible members' declared capabilities (never hiding vision
  // just because one text-only member shares the pool). `temperature` stays
  // conservative (intersection) because an unsupported param is stripped per model.
  const inputModalities = memberCats.length > 0
    ? ALL_INPUT_MODALITIES.filter((mod) =>
        mod === 'text' ||
        memberCats.some(
          (c) =>
            (mod === 'image' && c.attachment === true) ||
            (Array.isArray(c.modalities?.input) && c.modalities!.input!.includes(mod)),
        ))
    : [];
  const outputModalities = memberCats.length > 0
    ? ALL_OUTPUT_MODALITIES.filter((mod) =>
        mod === 'text' ||
        memberCats.some((c) => Array.isArray(c.modalities?.output) && c.modalities!.output!.includes(mod)))
    : [];
  const anyImage = inputModalities.includes('image');
  const some = (pick: (c: CatalogModel) => boolean | undefined) =>
    memberCats.length > 0 && memberCats.some((c) => pick(c) === true);
  const all = (pick: (c: CatalogModel) => boolean | undefined) =>
    memberCats.length > 0 && memberCats.every((c) => pick(c) === true);
  // Cost fallback and display name bind to the true chain-order LEADER (by
  // identity), never to "the first member that happens to have a record".
  const pricing = leaderPricing ?? pricingFromCost(leaderCat?.cost);
  return {
    memberCount: fallbackCount,
    ...(declaredContextWindow
      ? { contextWindow: declaredContextWindow }
      : contexts.length > 0
        ? { contextWindow: Math.min(...contexts) }
        : {}),
    ...(outputs.length > 0 ? { maxTokens: Math.min(...outputs) } : {}),
    ...(anyImage ? { imageInput: true } : {}),
    ...(inputModalities.length > 0 ? { inputModalities } : {}),
    ...(outputModalities.length > 0 ? { outputModalities } : {}),
    ...(some((c) => c.tool_call) ? { toolCall: true } : {}),
    ...(all((c) => c.temperature) ? { temperature: true } : {}),
    ...(some((c) => c.structured_output) ? { structuredOutput: true } : {}),
    ...(pricing ? { pricing } : {}),
    ...(leaderCat?.name ? { leaderName: leaderCat.name } : {}),
  };
}

/**
 * Batch catalog lookup for member ids: full registered form `${provider}/${model}`
 * first, then bare model id (mirrors the client-hook lookup semantics). Ids with
 * no catalog record are absent from `records` — skipped, not treated as zero.
 * `lookup` resolves any single member id with the same precedence (used for the
 * chain-order leader, who must be found by IDENTITY even when other members
 * lack catalog records).
 *
 * Each pushed record's LOOKUP id is available from the `byId` map: callers
 * that key by the registered id (`server.ts` catById.get(m.id)) must read that
 * map, not the record's own `id` — a prefixed provider's registered id is
 * `${provider}/${upstream}` while the catalog record keeps the bare upstream
 * key, so indexing records by `rec.id` misses every prefixed provider.
 */
export async function findMemberCatalogRecords(
  ids: string[],
  listCatalog: CatalogList
): Promise<{
  records: CatalogModel[];
  lookup: (id: string) => CatalogModel | undefined;
  /** Resolved record keyed by the id it was looked up by (registered form). */
  byId: Map<string, CatalogModel>;
}> {
  let providers: CatalogProviderRecord[];
  try {
    providers = await listCatalog();
  } catch {
    return { records: [], lookup: () => undefined, byId: new Map() };
  }
  const byFull = new Map<string, CatalogModel>();
  const byBare = new Map<string, CatalogModel>();
  for (const rec of providers) {
    for (const m of rec.models) {
      byFull.set(`${rec.id}/${m.id}`, m);
      if (!byBare.has(m.id)) byBare.set(m.id, m);
    }
  }
  const lookup = (id: string) => byFull.get(id) ?? byBare.get(id);
  const records: CatalogModel[] = [];
  const byId = new Map<string, CatalogModel>();
  for (const id of ids) {
    const cat = lookup(id);
    if (!cat) continue;
    records.push(cat);
    // First writer wins: a repeated id must not let a later bare-key hit
    // overwrite the prefixed provider's record.
    if (!byId.has(id)) byId.set(id, cat);
  }
  return { records, lookup, byId };
}

/**
 * Envelope for a tier alias (`lite`|`plus`|`pro`|`ultra`) or `auto`. `auto`
 * unions EVERY tier's pool in ladder order (an auto request may land on any
 * tier); a single tier alias reads only its own pool. Pricing follows the
 * first pool entry of the first tier in ladder order that still has members.
 * Unhealthy members stay included (healthyOnly=false) — the envelope is about
 * capability, not live health.
 */
export async function tierAliasEnvelope(
  registry: ProviderRegistry,
  listCatalog: CatalogList,
  alias: string,
  modelAccess?: ModelAccessConfig,
  allowedTiers?: readonly TierLevel[],
): Promise<VirtualEnvelope> {
  const effectiveAllowed =
    alias === 'auto'
      ? allowedTiers ?? (typeof registry.getAutoAllowedTiers === 'function' ? registry.getAutoAllowedTiers() : undefined)
      : undefined;
  const tiers: TierLevel[] =
    alias === 'auto'
      ? effectiveAllowed
        ? TIER_LADDER.filter((t) => t === 'plus' || effectiveAllowed.includes(t))
        : [...TIER_LADDER]
      : [alias as TierLevel];
  let leaderPricing: ModelRegistration['pricing'] | undefined;
  const memberIds: string[] = [];
  const registrationCaps = new Map<string, number | undefined>();
  for (const tier of tiers) {
    const rawPool = registry.getCandidateModelsForTier(tier, false);
    const pool = modelAccess
      ? rawPool.filter((m) => isModelAllowedInTiers(m.id, modelAccess, registry.tiersOf(m)))
      : rawPool;
    if (pool.length === 0) continue;
    if (!leaderPricing) leaderPricing = pool[0].pricing;
    for (const model of pool) {
      memberIds.push(model.id);
      if (!registrationCaps.has(model.id)) registrationCaps.set(model.id, model.maxOutputTokens);
    }
    if (alias !== 'auto') break;
  }
  // A rung with no resolvable members is still ADVERTISED as a row by every
  // surface (`/v1/models` lists it unconditionally), so its declared window
  // must not vanish with the membership: the window is a property of the rung
  // (ADR-0041), and a client caching an empty rung would otherwise see the
  // contract change the moment a member joins.
  const declared = virtualContextWindow(alias);
  if (memberIds.length === 0) {
    return { memberCount: 0, ...(declared ? { contextWindow: declared } : {}) };
  }
  // A model may join several tiers (ADR-0003 §2) — dedupe so memberCount and
  // the catalog lookup see each member once.
  const uniqueMemberIds = [...new Set(memberIds)];
  const { records, lookup } = await findMemberCatalogRecords(uniqueMemberIds, listCatalog);
  const outputCaps = uniqueMemberIds
    .map((id) => resolvedOutputCap(registrationCaps.get(id), lookup(id)))
    .filter((n): n is number => n !== undefined);
  return envelopeOf(records, outputCaps, lookup(uniqueMemberIds[0]), leaderPricing, uniqueMemberIds.length, declared);
}

/**
 * Envelope for a combo: members are the FIXED config list (no rule drift —
 * unlike tiers this is a stable snapshot by construction). Pricing follows
 * the first config-ordered member, registry record first, catalog cost as
 * the fallback vocabulary conversion.
 */
export async function comboEnvelope(
  registry: ProviderRegistry,
  listCatalog: CatalogList,
  combo: ComboConfig,
  modelAccess?: ModelAccessConfig,
): Promise<VirtualEnvelope> {
  const rawMemberIds = combo.models
    .map((raw) => (typeof raw === 'string' ? raw : raw?.id))
    .filter((id): id is string => !!id);
  const memberIds = modelAccess
    ? rawMemberIds.filter((id) => {
        const m = registry.getModel(id);
        return m ? isModelAllowedInTiers(m.id, modelAccess, registry.tiersOf(m)) : isModelAllowed(id, modelAccess);
      })
    : rawMemberIds;
  if (memberIds.length === 0) return { memberCount: 0 };
  const leaderReg = registry.getModel(memberIds[0]);
  const { records, lookup } = await findMemberCatalogRecords(memberIds, listCatalog);
  const outputCaps = memberIds
    .map((id) => resolvedOutputCap(registry.getModel(id)?.maxOutputTokens, lookup(id)))
    .filter((n): n is number => n !== undefined);
  return envelopeOf(records, outputCaps, lookup(memberIds[0]), leaderReg?.pricing, memberIds.length);
}
