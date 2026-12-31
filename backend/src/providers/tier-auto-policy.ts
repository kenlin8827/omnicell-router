/**
 * Deterministic AUTO tier-membership policy (ADR-0003).
 *
 * A manual rung keeps `tiers.<tier>.members` as the only pool source. An auto
 * rung calls this module instead: it never writes config, never consults health or
 * quota, and never asks a judge. Every admit / exclude decision carries a
 * stable reason code the console can render.
 *
 * Rungs may overlap. An empty pro/ultra pool is legal — the existing empty-tier
 * degrade chain handles it. Lite models are never promoted just to fill a
 * higher rung.
 */
import { globMatchAny } from '../utils/glob.js';
import { LOCAL_PROVIDER_ID } from '../local/local-provider.js';
import { comparePriceThenId } from './price-order.js';
import { MEMBER_TIER_ORDER } from './member-match.js';
import { VIRTUAL_CONTEXT_WINDOWS } from './virtual-meta.js';
import type { ModelRegistration, TierMemberRule } from '../config/types.js';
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
  | 'no-tools'
  | 'deprecated'
  | 'systemone'
  | 'config-tier-other';

export interface AutoCatalogFacts {
  context?: number;
  toolCall?: boolean;
  status?: string;
  reasoning?: boolean;
}

export interface AutoModelVerdict {
  id: string;
  admitted: boolean;
  excludeReason?: AutoExcludeReason;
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

function admitVerdict(
  model: ModelRegistration,
  facts: AutoCatalogFacts | undefined,
  exclude: string[] | undefined,
): AutoModelVerdict {
  const notes: string[] = [];
  if (model.provider === LOCAL_PROVIDER_ID || model.id.startsWith(`${LOCAL_PROVIDER_ID}/`)) {
    return { id: model.id, admitted: false, excludeReason: 'local', tiers: [], notes };
  }
  if (excludedByList(model.id, exclude)) {
    return { id: model.id, admitted: false, excludeReason: 'exclude', tiers: [], notes };
  }
  if (model.wire === 'systemone') {
    return { id: model.id, admitted: false, excludeReason: 'systemone', tiers: [], notes };
  }
  if (facts?.toolCall === false) {
    return { id: model.id, admitted: false, excludeReason: 'no-tools', tiers: [], notes };
  }
  if (facts?.status === 'deprecated') {
    return { id: model.id, admitted: false, excludeReason: 'deprecated', tiers: [], notes };
  }

  if (model.configTier) {
    return {
      id: model.id,
      admitted: true,
      tiers: [model.configTier],
      notes: [`configTier:${model.configTier}`],
    };
  }

  const window = windowOf(model, facts);
  const reasoning = hasReasoning(model, facts);
  const tiers: TierLevel[] = ['lite'];
  if (window === undefined) notes.push('window:undeclared');
  else notes.push(`window:${window}`);
  if (model.pricing) notes.push('price:known');
  else notes.push('price:unknown');

  if (window === undefined || window >= AUTO_PLUS_MIN_CONTEXT) tiers.push('plus');
  if (window !== undefined && window >= AUTO_PRO_MIN_CONTEXT) {
    tiers.push('pro');
  }
  if (window !== undefined && window >= AUTO_ULTRA_MIN_CONTEXT && reasoning) {
    tiers.push('ultra');
  }
  return { id: model.id, admitted: true, tiers, notes };
}

function rulesFor(ids: string[]): TierMemberRule[] {
  return ids.map((id) => ({ pattern: id, exact: true, weight: 1 }));
}

/**
 * Lite is the lightweight rung, so its chain stays price-then-id (unknown
 * price last, never $0). Plus/pro/ultra already cleared a capability floor:
 * larger declared window first, undeclared window last, then a reasoning
 * ladder, then price-then-id as the stable tiebreak. Cost mode still
 * re-buckets by price at pick time (ADR-0001).
 */
function compareAutoChain(
  tier: TierLevel,
  a: ModelRegistration,
  b: ModelRegistration,
  lookupFacts: CatalogFactsLookup,
): number {
  if (tier === 'lite') return comparePriceThenId(a, b);
  const windowDelta = (windowOf(b, lookupFacts(b)) ?? -1) - (windowOf(a, lookupFacts(a)) ?? -1);
  if (windowDelta !== 0) return windowDelta;
  const reasonDelta = Number(hasReasoning(b, lookupFacts(b))) - Number(hasReasoning(a, lookupFacts(a)));
  if (reasonDelta !== 0) return reasonDelta;
  return comparePriceThenId(a, b);
}

/**
 * Project the live model universe into the four auto pools.
 */
export function computeAutoTierMembership(
  models: Iterable<ModelRegistration>,
  lookupFacts: CatalogFactsLookup,
  exclude?: string[],
): AutoTierDecision {
  const universe = [...models];
  const verdicts: AutoModelVerdict[] = [];
  const buckets: Record<TierLevel, ModelRegistration[]> = { lite: [], plus: [], pro: [], ultra: [] };

  for (const model of universe) {
    const verdict = admitVerdict(model, lookupFacts(model), exclude);
    verdicts.push(verdict);
    if (!verdict.admitted) continue;
    for (const tier of verdict.tiers) buckets[tier].push(model);
  }

  const members = { lite: [], plus: [], pro: [], ultra: [] } as Record<TierLevel, string[]>;
  for (const tier of MEMBER_TIER_ORDER) {
    buckets[tier].sort((a, b) => compareAutoChain(tier, a, b, lookupFacts));
    members[tier] = buckets[tier].map((m) => m.id);
  }

  const fingerprint = MEMBER_TIER_ORDER.map((tier) => `${tier}:${members[tier].join(',')}`).join('|')
    + `|n:${universe.length}|ex:${(exclude ?? []).join(',')}`
    + `|ids:${universe.map((m) => m.id).sort().join(',')}`
    + `|facts:${universe.map((m) => {
      const f = lookupFacts(m);
      return `${m.id}:${windowOf(m, f) ?? ''}:${f?.toolCall ?? ''}:${f?.status ?? ''}:${hasReasoning(m, f) ? 1 : 0}:${m.pricing?.input ?? ''}:${m.configTier ?? ''}`;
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
      if (model.tool_call === true || model.tool_call === false) facts.toolCall = model.tool_call;
      if (typeof model.status === 'string' && model.status) facts.status = model.status;
      if (model.reasoning === true || model.reasoning === false) facts.reasoning = model.reasoning;
      // Qualified keys only. A bare upstream id is shared across providers,
      // and the first writer would hand one provider's window, tools, or
      // lifecycle to another provider's registration.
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
