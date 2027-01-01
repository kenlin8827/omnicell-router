/**
 * Deterministic AUTO tier-membership policy (ADR-0003).
 *
 * A manual rung keeps `tiers.<tier>.members` as the only pool source. An auto
 * rung calls this module instead: it never writes config, never consults health or
 * quota, and never asks a judge. Every admit / exclude decision carries a
 * stable reason code the console can render.
 *
 * Two gates decide a rung: the capability floor (declared window, reasoning
 * ladder) and the rung's price-label list (`price-labels.ts`). The label list
 * order is also the rung's first chain key, so each rung states its own
 * intent (lite cheap, ultra flagship) instead of sharing one sorter.
 *
 * Rungs may overlap. An empty pro/ultra pool is legal — the existing empty-tier
 * degrade chain handles it. Lite models are never promoted just to fill a
 * higher rung.
 */
import { globMatchAny } from '../utils/glob.js';
import { LOCAL_PROVIDER_ID } from '../local/local-provider.js';
import { comparePriceThenId } from './price-order.js';
import { MEMBER_TIER_ORDER } from './member-match.js';
import { hasKnownPrice, priceLabelOf, resolvePriceLabels, resolveTierPriceLabels } from './price-labels.js';
import { VIRTUAL_CONTEXT_WINDOWS } from './virtual-meta.js';
import type { ModelRegistration, TierMemberRule, TiersConfig } from '../config/types.js';
import type { CatalogModel } from '../opencode/catalog/types.js';
import type { TierLevel } from '../types/router.js';

/** Plus floor: the declared plus virtual window (ADR-0041). */
export const AUTO_PLUS_MIN_CONTEXT = VIRTUAL_CONTEXT_WINDOWS.plus;
/** Pro floor: the declared pro virtual window (ADR-0041). */
export const AUTO_PRO_MIN_CONTEXT = VIRTUAL_CONTEXT_WINDOWS.pro;
/** Ultra floor: the declared ultra virtual window (ADR-0041). */
export const AUTO_ULTRA_MIN_CONTEXT = VIRTUAL_CONTEXT_WINDOWS.ultra;

export type AutoExcludeReason =
  | 'local'
  | 'exclude'
  | 'systemone'
  | 'config-tier-other';

/** Catalog facts the policy reads. Lifecycle status and tool support are NOT
 *  here: a usable model is never kept out of the computation by them. */
export interface AutoCatalogFacts {
  context?: number;
  reasoning?: boolean;
}

export interface AutoModelVerdict {
  id: string;
  admitted: boolean;
  excludeReason?: AutoExcludeReason;
  /** The model's price label id (`free` / `unknown` / a range label). */
  priceLabel: string;
  tiers: TierLevel[];
  notes: string[];
}

export interface AutoTierDecision {
  members: Record<TierLevel, string[]>;
  verdicts: AutoModelVerdict[];
  fingerprint: string;
}

export type CatalogFactsLookup = (model: ModelRegistration) => AutoCatalogFacts | undefined;

function windowOf(model: ModelRegistration, facts?: AutoCatalogFacts): number | undefined {
  const fromCatalog = facts?.context;
  if (typeof fromCatalog === 'number' && fromCatalog > 0) return fromCatalog;
  if (typeof model.contextWindow === 'number' && model.contextWindow > 0) return model.contextWindow;
  return undefined;
}

function hasReasoning(model: ModelRegistration, facts?: AutoCatalogFacts): boolean {
  if (facts?.reasoning === true) return true;
  return Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.length > 0;
}

function excludedByList(id: string, exclude: string[] | undefined): boolean {
  if (!exclude || exclude.length === 0) return false;
  return globMatchAny(exclude, id);
}

/** `tiers.overrides`, keyed by lowercased model id; unknown rungs are dropped. */
function resolveOverrides(tiersConfig: TiersConfig | undefined): Map<string, TierLevel[]> {
  const map = new Map<string, TierLevel[]>();
  const raw = tiersConfig?.overrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
  for (const [id, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    map.set(id.toLowerCase(), MEMBER_TIER_ORDER.filter((tier) => list.includes(tier)));
  }
  return map;
}

function admitVerdict(
  model: ModelRegistration,
  facts: AutoCatalogFacts | undefined,
  exclude: string[] | undefined,
  priceLabel: string,
  override: TierLevel[] | undefined,
): AutoModelVerdict {
  const notes: string[] = [];
  const out = (excludeReason: AutoExcludeReason): AutoModelVerdict =>
    ({ id: model.id, admitted: false, excludeReason, priceLabel, tiers: [], notes });
  // The global denylist is unconditional: it outranks even an override.
  if (excludedByList(model.id, exclude)) return out('exclude');
  // An operator override IS the assignment: listed rungs only, no policy gate
  // (not even configTier or the local-provider veto).
  if (override) {
    return { id: model.id, admitted: true, priceLabel, tiers: [...override], notes: [`label:${priceLabel}`] };
  }
  if (model.provider === LOCAL_PROVIDER_ID || model.id.startsWith(`${LOCAL_PROVIDER_ID}/`)) return out('local');
  if (model.wire === 'systemone') return out('systemone');

  if (model.configTier) {
    return {
      id: model.id,
      admitted: true,
      priceLabel,
      tiers: [model.configTier],
      notes: [`configTier:${model.configTier}`, `label:${priceLabel}`],
    };
  }

  const window = windowOf(model, facts);
  const reasoning = hasReasoning(model, facts);
  const tiers: TierLevel[] = ['lite'];
  if (window === undefined) notes.push('window:undeclared');
  else notes.push(`window:${window}`);
  if (model.pricing) notes.push('price:known');
  else notes.push('price:unknown');
  notes.push(`label:${priceLabel}`);

  if (window === undefined || window >= AUTO_PLUS_MIN_CONTEXT) tiers.push('plus');
  if (window !== undefined && window >= AUTO_PRO_MIN_CONTEXT) {
    tiers.push('pro');
  }
  if (window !== undefined && window >= AUTO_ULTRA_MIN_CONTEXT && reasoning) {
    tiers.push('ultra');
  }
  return { id: model.id, admitted: true, priceLabel, tiers, notes };
}

function rulesFor(ids: string[]): TierMemberRule[] {
  return ids.map((id) => ({ pattern: id, exact: true, weight: 1 }));
}

/**
 * Every rung leads with its price-label preference (the index in the rung's
 * label list; a configTier pin outside the list sorts after it). Inside one
 * label, lite stays price-then-id (unknown price last, never $0), and
 * plus/pro/ultra — which already cleared a capability floor — take larger
 * declared window first, undeclared window last, then a reasoning ladder,
 * then price-then-id as the stable tiebreak. Cost mode still re-buckets by
 * price at pick time (ADR-0001).
 */
function compareAutoChain(
  tier: TierLevel,
  a: ModelRegistration,
  b: ModelRegistration,
  lookupFacts: CatalogFactsLookup,
  labelRank: (model: ModelRegistration) => number,
): number {
  const rankDelta = labelRank(a) - labelRank(b);
  if (rankDelta !== 0) return rankDelta;
  if (tier === 'lite') return comparePriceThenId(a, b);
  const windowDelta = (windowOf(b, lookupFacts(b)) ?? -1) - (windowOf(a, lookupFacts(a)) ?? -1);
  if (windowDelta !== 0) return windowDelta;
  const reasonDelta = Number(hasReasoning(b, lookupFacts(b))) - Number(hasReasoning(a, lookupFacts(a)));
  if (reasonDelta !== 0) return reasonDelta;
  return comparePriceThenId(a, b);
}

/**
 * Project the live model universe into the four auto pools. `tiers` supplies
 * the global exclude list, the price labels, each rung's label list and the
 * per-model `overrides` (an operator assignment that replaces the policy for
 * that model).
 *
 * Label fallback: when no admitted, unpinned model carries a known price
 * (e.g. only custom providers without pricing), the label gate is skipped for
 * every rung (`labels:unavailable`) — otherwise the factory table would leave
 * lite and plus empty for such installs.
 */
export function computeAutoTierMembership(
  models: Iterable<ModelRegistration>,
  lookupFacts: CatalogFactsLookup,
  tiersConfig?: TiersConfig,
): AutoTierDecision {
  const universe = [...models];
  const exclude = tiersConfig?.exclude;
  const labels = resolvePriceLabels(tiersConfig);
  const rungLabels = {} as Record<TierLevel, string[]>;
  for (const tier of MEMBER_TIER_ORDER) rungLabels[tier] = resolveTierPriceLabels(tiersConfig, tier, labels);

  const overrides = resolveOverrides(tiersConfig);
  const verdicts: AutoModelVerdict[] = [];
  const labelById = new Map<string, string>();
  for (const model of universe) {
    const label = priceLabelOf(model, labels);
    labelById.set(model.id, label);
    verdicts.push(admitVerdict(model, lookupFacts(model), exclude, label, overrides.get(model.id.toLowerCase())));
  }
  const byId = new Map(universe.map((m) => [m.id, m]));
  // Pinned models (configTier or an override) neither need nor pass the label
  // gate, so they must not decide whether labels are active for everyone else.
  const pinned = (id: string) => overrides.has(id.toLowerCase()) || byId.get(id)?.configTier !== undefined;
  const labelsActive = verdicts.some((v) => v.admitted && !pinned(v.id) && hasKnownPrice(byId.get(v.id)!));

  const buckets: Record<TierLevel, ModelRegistration[]> = { lite: [], plus: [], pro: [], ultra: [] };
  for (const verdict of verdicts) {
    if (!verdict.admitted) continue;
    const model = byId.get(verdict.id)!;
    if (!pinned(verdict.id)) {
      if (labelsActive) {
        const kept = verdict.tiers.filter((tier) => rungLabels[tier].includes(verdict.priceLabel));
        for (const tier of verdict.tiers) {
          if (!kept.includes(tier)) verdict.notes.push(`label-skip:${tier}`);
        }
        verdict.tiers = kept;
      } else {
        verdict.notes.push('labels:unavailable');
      }
    }
    for (const tier of verdict.tiers) buckets[tier].push(model);
  }

  const members = { lite: [], plus: [], pro: [], ultra: [] } as Record<TierLevel, string[]>;
  for (const tier of MEMBER_TIER_ORDER) {
    const order = rungLabels[tier];
    const labelRank = (m: ModelRegistration): number => {
      if (!labelsActive) return 0;
      const idx = order.indexOf(labelById.get(m.id) ?? '');
      return idx === -1 ? order.length : idx;
    };
    buckets[tier].sort((a, b) => compareAutoChain(tier, a, b, lookupFacts, labelRank));
    members[tier] = buckets[tier].map((m) => m.id);
  }

  const fingerprint = MEMBER_TIER_ORDER.map((tier) => `${tier}:${members[tier].join(',')}`).join('|')
    + `|n:${universe.length}|ex:${(exclude ?? []).join(',')}`
    + `|labels:${labels.map((l) => `${l.id}<${l.maxInput ?? ''}/${l.maxOutput ?? ''}`).join(',')}`
    + `|rungLabels:${MEMBER_TIER_ORDER.map((tier) => rungLabels[tier].join('>')).join(',')}`
    + `|ids:${universe.map((m) => m.id).sort().join(',')}`
    + `|facts:${universe.map((m) => {
      const f = lookupFacts(m);
      return `${m.id}:${windowOf(m, f) ?? ''}:${hasReasoning(m, f) ? 1 : 0}:${m.pricing?.input ?? ''}:${m.pricing?.output ?? ''}:${labelById.get(m.id)}:${m.configTier ?? ''}`;
    }).sort().join(';')}`;

  return { members, verdicts, fingerprint };
}

export function autoMembersToRules(decision: AutoTierDecision): Record<TierLevel, TierMemberRule[]> {
  return {
    lite: rulesFor(decision.members.lite),
    plus: rulesFor(decision.members.plus),
    pro: rulesFor(decision.members.pro),
    ultra: rulesFor(decision.members.ultra),
  };
}

/** Build a catalog-facts lookup from an aggregated catalog list. */
export function catalogFactsFromRecords(
  providers: { id: string; models: CatalogModel[] }[],
): Map<string, AutoCatalogFacts> {
  const map = new Map<string, AutoCatalogFacts>();
  for (const rec of providers) {
    for (const model of rec.models) {
      const facts: AutoCatalogFacts = {};
      if (typeof model.limit?.context === 'number' && model.limit.context > 0) {
        facts.context = model.limit.context;
      }
      if (model.reasoning === true || model.reasoning === false) facts.reasoning = model.reasoning;
      // Qualified keys only. A bare upstream id is shared across providers,
      // and the first writer would hand one provider's window or reasoning
      // to another provider's registration.
      map.set(`${rec.id}/${model.id}`, facts);
    }
  }
  return map;
}

export function lookupCatalogFacts(
  cache: Map<string, AutoCatalogFacts>,
  model: ModelRegistration,
): AutoCatalogFacts | undefined {
  return cache.get(model.id) ?? cache.get(`${model.provider}/${model.upstreamModel}`);
}
