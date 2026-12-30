import type { ProviderRegistry } from './registry.js';
import type { ComboConfig, ModelRegistration } from '../config/types.js';
import type { CatalogCost, CatalogModel, CatalogProviderRecord } from '../opencode/catalog/types.js';
import type { ModalityInput, ModalityOutput } from '../plugins/catalog-def.js';
import { catalogDisableable } from '../opencode/catalog/reasoning-declaration.js';
import { isModelAllowed, isModelAllowedInTiers } from '../auth/model-access.js';
import type { ModelAccessConfig } from '../config/types.js';
import { EFFORT_LADDER, type ModelPricing, type TierLevel } from '../types/router.js';
import { resolveModelReasoning } from './reasoning-ladder.js';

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
 *  - image input: claimed when ANY accessible member declares it (ADR-0064
 *    routes media requests only to capable members, so a text-only failover
 *    member must not hide a vision-capable pool);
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
 * a non-empty ref carries `reasoning:true` + the full effort ladder (the
 * gateway clamps per request — X-OCR-Thinking-* reports the truth), union
 * media/tool/structured-output flags, conservative temperature, and min
 * limits / leader cost from the members. An empty alias keeps only its
 * declared window and states no invented capabilities.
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
    // An empty virtual ref has no routeable member to clamp against; its
    // declared window still publishes, but a thinking claim would be invented.
    ...(env.memberCount > 0
      ? {
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: [...EFFORT_LADDER] }],
        }
      : {}),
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

/** Positive finite value only — absent/invalid stays absent, never 0. */
function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Registration input/output modality arrays are declarations only when non-empty. */
function declaredModalities<T>(value: readonly T[] | undefined): T[] | undefined {
  return Array.isArray(value) && value.length > 0 ? [...value] : undefined;
}

/**
 * One member's effective facts, registration first with the catalog as
 * fallback. This ONE rule is shared by the virtual envelopes, client-hook
 * metadata, `/v1/models`, and the gateway capability map: a registration is
 * live truth (operator/plugin facts), the catalog only fills what it leaves
 * undeclared. Explicit registration modalities override the catalog's
 * `attachment` fact; an explicit catalog `reasoning: false` still wins over a
 * ladder (handled by capability readers).
 */
export interface ResolvedModelFacts {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: ModalityInput[];
  outputModalities?: ModalityOutput[];
  imageInput?: boolean;
  toolCall?: boolean;
  structuredOutput?: boolean;
  temperature?: boolean;
  pricing?: ModelPricing;
}

export function resolveModelFacts(
  reg: ModelRegistration | undefined,
  cat: CatalogModel | undefined
): ResolvedModelFacts {
  const regInput = declaredModalities(reg?.modalities?.input) as ModalityInput[] | undefined;
  const regOutput = declaredModalities(reg?.modalities?.output) as ModalityOutput[] | undefined;
  const catInput = Array.isArray(cat?.modalities?.input)
    ? (cat!.modalities!.input as ModalityInput[])
    : undefined;
  const catOutput = Array.isArray(cat?.modalities?.output)
    ? (cat!.modalities!.output as ModalityOutput[])
    : undefined;

  let inputModalities: ModalityInput[] | undefined;
  if (regInput) {
    inputModalities = regInput;
  } else if (cat) {
    const set = new Set<ModalityInput>(catInput ?? []);
    if (cat.attachment === true) set.add('image');
    if (set.size > 0) inputModalities = [...set];
  }

  const outputModalities = regOutput ?? (catOutput ? [...catOutput] : undefined);

  let imageInput: boolean | undefined;
  if (regInput) {
    imageInput = regInput.includes('image');
  } else if (cat) {
    if (cat.attachment === true) imageInput = true;
    else if (catInput !== undefined) imageInput = catInput.includes('image');
    else if (cat.attachment === false) imageInput = false;
  }

  const contextWindow = positiveNumber(reg?.contextWindow) ?? positiveNumber(cat?.limit?.context);
  const maxOutputTokens = resolvedOutputCap(reg?.maxOutputTokens, cat);
  const toolCall = reg?.toolCall ?? cat?.tool_call;
  const structuredOutput = reg?.structuredOutput ?? cat?.structured_output;
  const temperature = reg?.temperature ?? cat?.temperature;
  const pricing = reg?.pricing ?? pricingFromCost(cat?.cost);

  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(imageInput !== undefined ? { imageInput } : {}),
    ...(toolCall !== undefined ? { toolCall } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(pricing ? { pricing } : {}),
  };
}

/**
 * models.dev-shaped block for a CONCRETE registration (and its optional
 * catalog row): catalog fields are preserved, registration facts overlay
 * them. The pure catalog-only projection stays `modelsDevBlock(cat)` so the
 * catalog parity contract is untouched; variants call this with their base
 * registration and then pin `reasoning: false` / their effort table.
 */
export function registrationModelsDevBlock(
  reg: ModelRegistration,
  cat: CatalogModel | undefined
): Record<string, unknown> {
  const block: Record<string, unknown> = cat ? modelsDevBlock(cat) : {};
  const facts = resolveModelFacts(reg, cat);
  const regInput = declaredModalities(reg.modalities?.input) as ModalityInput[] | undefined;
  const regOutput = declaredModalities(reg.modalities?.output) as ModalityOutput[] | undefined;

  // Limits: registration context/output win, positive finite only; preserve
  // catalog `limit.input` and any other catalog limit keys.
  const limit: Record<string, unknown> = cat?.limit ? { ...cat.limit } : {};
  if (facts.contextWindow !== undefined) limit.context = facts.contextWindow;
  else delete limit.context;
  if (facts.maxOutputTokens !== undefined) limit.output = facts.maxOutputTokens;
  else delete limit.output;
  if (Object.keys(limit).length > 0) block.limit = limit;
  else delete block.limit;

  // Modalities: each axis resolves registration first with catalog fallback;
  // the resolved facts also reconcile catalog `attachment:true` with a source
  // modality list that omitted `image`. An explicit registration input array
  // settles the `attachment` image flag.
  {
    const input = regInput ?? facts.inputModalities;
    const output = regOutput ?? facts.outputModalities;
    if (input || output) {
      block.modalities = {
        ...(input ? { input: [...input] } : {}),
        ...(output ? { output: [...output] } : {}),
      };
    } else {
      delete block.modalities;
    }
    if (regInput) block.attachment = regInput.includes('image');
  }

  if (facts.toolCall !== undefined) block.tool_call = facts.toolCall;
  if (facts.temperature !== undefined) block.temperature = facts.temperature;
  if (facts.structuredOutput !== undefined) block.structured_output = facts.structuredOutput;

  // Registration price wins entirely (never leak a stale catalog cache rate);
  // without one, the catalog cost block stays verbatim.
  if (reg.pricing) {
    block.cost = {
      input: reg.pricing.input,
      output: reg.pricing.output,
      cache_read: reg.pricing.cacheRead,
      ...(reg.pricing.cacheWrite !== undefined ? { cache_write: reg.pricing.cacheWrite } : {}),
    };
  }

  const reasoning = resolveModelReasoning(reg, cat);
  const supported = reasoning.supported;
  const explicitEmptyRegLadder =
    Array.isArray(reg.supportedReasoningEfforts) && reg.supportedReasoningEfforts.length === 0;
  if (!cat) {
    // No catalog row: registration facts are the whole declaration. Publish a
    // real boolean (never the old array/undefined shape) and the resolved
    // effort ladder as a models.dev option row.
    block.reasoning = reasoning.thinking === true;
    if (reasoning.picker && supported) {
      block.reasoning_options = [{ type: 'effort', values: [...supported] }];
    }
  } else if (block.reasoning === false) {
    // An explicit catalog `reasoning:false` is never overridden by registration
    // effort facts — and a false declaration never carries a level table.
    delete block.reasoning_options;
  } else {
    // Catalog left reasoning unstated or stated it reasons: fill a positive
    // resolution, and let the resolved ladder replace a stale catalog table
    // (including one that named a forbidden `none`).
    if (block.reasoning === undefined && reasoning.thinking === true) {
      block.reasoning = true;
    }
    if (reasoning.picker && supported) {
      block.reasoning_options = [{ type: 'effort', values: [...supported] }];
    } else if (reg.reasoningDisableable === false || reasoning.alwaysThinks) {
      // Registration/catalog always-think fact: strip `none` and a toggle,
      // keeping the remaining declared levels.
      const rows = Array.isArray(block.reasoning_options)
        ? (block.reasoning_options as Array<{ type?: string; values?: unknown[] }>)
        : undefined;
      if (rows) {
        const filtered = rows
          .filter((row) => row?.type !== 'toggle')
          .map((row) =>
            row?.type === 'effort' && Array.isArray(row.values)
              ? { ...row, values: row.values.filter((value) => value !== 'none') }
              : row
          )
          .filter((row) => !(row?.type === 'effort' && Array.isArray(row.values) && row.values.length === 0));
        if (filtered.length > 0) block.reasoning_options = filtered;
        else delete block.reasoning_options;
      }
    } else if (explicitEmptyRegLadder) {
      // An explicit registration empty ladder is a declaration ("no levels"),
      // not a missing fact to backfill from the catalog table.
      delete block.reasoning_options;
    }
  }

  return block;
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
  return positiveNumber(registrationMaxOutputTokens) ?? positiveNumber(cat?.limit?.output);
}

/** Common math: safe-min limits, union media/tool flags, conservative
 *  temperature intersection, leader pricing/name.
 *  `declaredContextWindow` overrides the safe-min context for refs whose
 *  window is a declaration (tier aliases / `auto`, ADR-0041). */
const ALL_INPUT_MODALITIES: readonly ModalityInput[] = ['text', 'image', 'audio', 'video', 'pdf'];
const ALL_OUTPUT_MODALITIES: readonly ModalityOutput[] = ['text', 'image', 'audio'];

function envelopeOf(
  memberFacts: ResolvedModelFacts[],
  leaderFacts: ResolvedModelFacts | undefined,
  leaderName: string | undefined,
  fallbackCount: number,
  declaredContextWindow?: number
): VirtualEnvelope {
  const contexts = memberFacts
    .map((f) => f.contextWindow)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  const outputs = memberFacts
    .map((f) => f.maxOutputTokens)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  // Pre-pool capability routing (ADR-0064) ensures media/tool/structured-output
  // requests only route to capable members, so virtual rows advertise the UNION
  // of their accessible members' declared capabilities (never hiding vision
  // just because one text-only member shares the pool). `temperature` stays
  // conservative (intersection) because an unsupported param is stripped per model.
  const inputModalities = memberFacts.length > 0
    ? ALL_INPUT_MODALITIES.filter((mod) =>
        mod === 'text' ||
        memberFacts.some(
          (f) =>
            (mod === 'image' && f.imageInput === true) ||
            (f.inputModalities?.includes(mod) ?? false),
        ))
    : [];
  const outputModalities = memberFacts.length > 0
    ? ALL_OUTPUT_MODALITIES.filter((mod) =>
        mod === 'text' ||
        memberFacts.some((f) => f.outputModalities?.includes(mod) ?? false))
    : [];
  const anyImage = inputModalities.includes('image');
  const some = (pick: (f: ResolvedModelFacts) => boolean | undefined) =>
    memberFacts.length > 0 && memberFacts.some((f) => pick(f) === true);
  // Every member must explicitly allow temperature — an unknown/missing fact
  // is NOT consent to treat the parameter as accepted.
  const allAllowTemperature = (f: ResolvedModelFacts) => f.temperature === true;
  const pricing = leaderFacts?.pricing;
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
    ...(some((f) => f.toolCall) ? { toolCall: true } : {}),
    ...(memberFacts.length > 0 && memberFacts.every(allAllowTemperature) ? { temperature: true } : {}),
    ...(some((f) => f.structuredOutput) ? { structuredOutput: true } : {}),
    ...(pricing ? { pricing } : {}),
    ...(leaderName ? { leaderName } : {}),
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
  let leaderId: string | undefined;
  const memberIds: string[] = [];
  const registrations = new Map<string, ModelRegistration>();
  for (const tier of tiers) {
    const rawPool = registry.getCandidateModelsForTier(tier, false);
    const pool = modelAccess
      ? rawPool.filter((m) => isModelAllowedInTiers(m.id, modelAccess, registry.tiersOf(m)))
      : rawPool;
    if (pool.length === 0) continue;
    if (!leaderId) leaderId = pool[0].id;
    for (const model of pool) {
      memberIds.push(model.id);
      if (!registrations.has(model.id)) registrations.set(model.id, model);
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
  const { byId, lookup } = await findMemberCatalogRecords(uniqueMemberIds, listCatalog);
  const memberFacts = uniqueMemberIds.map((id) => resolveModelFacts(registrations.get(id), byId.get(id)));
  const leader = leaderId ?? uniqueMemberIds[0];
  const leaderFacts = leader
    ? resolveModelFacts(registrations.get(leader), byId.get(leader))
    : undefined;
  return envelopeOf(
    memberFacts,
    leaderFacts,
    leader ? lookup(leader)?.name : undefined,
    uniqueMemberIds.length,
    declared
  );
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
  // Live registries resolve the combo (dropping dead config ids and duplicates);
  // test/registry stubs without resolveCombo keep reading the fixed config list.
  const rawMemberIds =
    typeof (registry as { resolveCombo?: (id: string) => ModelRegistration[] }).resolveCombo === 'function'
      ? registry.resolveCombo(combo.id).map((m) => m.id)
      : combo.models
          .map((raw) => (typeof raw === 'string' ? raw : raw?.id))
          .filter((id): id is string => !!id);
  const memberIds = modelAccess
    ? rawMemberIds.filter((id) => {
        const m = registry.getModel(id);
        return m ? isModelAllowedInTiers(m.id, modelAccess, registry.tiersOf(m)) : isModelAllowed(id, modelAccess);
      })
    : rawMemberIds;
  if (memberIds.length === 0) return { memberCount: 0 };
  const { byId, lookup } = await findMemberCatalogRecords(memberIds, listCatalog);
  const memberFacts = memberIds.map((id) => resolveModelFacts(registry.getModel(id), byId.get(id)));
  const leaderId = memberIds[0];
  const leaderFacts = resolveModelFacts(registry.getModel(leaderId), byId.get(leaderId));
  return envelopeOf(
    memberFacts,
    leaderFacts,
    lookup(leaderId)?.name,
    memberIds.length
  );
}
