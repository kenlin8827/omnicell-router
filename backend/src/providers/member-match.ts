import { globMatch } from '../utils/glob.js';
import { normalizeMemberWeight } from './selection.js';
import { EFFORT_LADDER, type EffortMap, type ReasoningEffort, type TierLevel } from '../types/router.js';
import type { ComboConfig, TiersConfig, TierMemberRule } from '../config/types.js';

/**
 * member-list membership + inline effort translation.
 *
 * MANUAL tier membership has exactly ONE config source: the explicit
 * `tiers[t].members` rule list. AUTO membership on that rung ignores its
 * list and projects `tier-auto-policy.ts` instead (ADR-0003). Membership is a PER-TIER projection: each tier's list independently
 * claims every model its rules match — a model (or a combo's expanded members)
 * MAY join several tiers at once, and each tier's chain order / weight /
 * effortMap come from THAT tier's own rules (`claimInTier`). For consumers that
 * need a single tier value (pinned-model force_tier, tier-keyed reporting,
 * model-access tier expansion) `claimModel` derives the home tier: the first
 * claim in tier order lite → plus → pro → ultra. Nothing matched →
 * `'unclassified'` (fourth state, no pool, no home tier).
 *
 * `combo:<id>` rules are the one sanctioned indirection: declared references
 * that expand IN PLACE into the combo's registered members at every commit /
 * read point (expandComboRefs) — pools stay physical-model lists, the request
 * path never resolves refs, and later combo edits follow into the tier at the
 * next commit. A combo may be referenced by any number of tiers.
 *
 * A MANUAL rung's list is the ONE membership source for that rung: nothing
 * seeds it. An AUTO rung uses the declared policy in `tier-auto-policy.ts`;
 * the retired hidden classifier stays deleted. Rungs may mix modes.
 */

export const MEMBER_TIER_ORDER: TierLevel[] = ['lite', 'plus', 'pro', 'ultra'];

/** Descending tier order (highest first) — the cross-tier effort-search fallback. */
export const TIER_DESCENDING_ORDER: TierLevel[] = [...MEMBER_TIER_ORDER].reverse();

export interface ResolvedMembers {
  tiers: Record<TierLevel, TierMemberRule[]>;
  /**
   * True when ANY tier defines a `members` key (an explicit `members: []`
   * counts). False = the config carries no member lists anywhere (the
   * shipped default: DEFAULT_CONFIG.tiers is four empty tier shells, same
   * as an explicit `tiers: {}`) — there is no runtime seeding: boot-direct
   * keeps the pools empty and warns until the operator adds members.
   */
  configured: boolean;
}

/** Sanitize one effort map: keep only known levels on both sides; empty → undefined. */
export function sanitizeEffortMap(raw: unknown): EffortMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: EffortMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(EFFORT_LADDER as readonly string[]).includes(k)) continue;
    if (typeof v !== 'string' || !(EFFORT_LADDER as readonly string[]).includes(v)) continue;
    out[k as ReasoningEffort] = v as ReasoningEffort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Sanitize a tier's raw member list: drop malformed entries, keep order. */
export function sanitizeMemberRules(raw: unknown): TierMemberRule[] {
  if (!Array.isArray(raw)) return [];
  const out: TierMemberRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const pattern = typeof (entry as any).pattern === 'string' ? (entry as any).pattern.trim() : '';
    if (!pattern) continue;
    const rule: TierMemberRule = { pattern };
    const rawWeight = (entry as any).weight;
    if (rawWeight !== undefined && rawWeight !== null) {
      // Same weight contract as the rotation core: finiteness is NOT a
      // requirement — `Infinity` (YAML `.inf` / `1e309`) means "as heavy as
      // possible" and clamps to MAX_MEMBER_WEIGHT. Garbage stays absent.
      const w = Number(rawWeight);
      if (!Number.isNaN(w) && w >= 1) rule.weight = normalizeMemberWeight(w);
    }
    const map = sanitizeEffortMap((entry as any).effortMap);
    if (map) rule.effortMap = map;
    out.push(rule);
  }
  return out;
}

export function resolveTierMembers(policies: TiersConfig | undefined): ResolvedMembers {
  const tiers = { lite: [], plus: [], pro: [], ultra: [] } as Record<TierLevel, TierMemberRule[]>;
  let configured = false;
  for (const tier of MEMBER_TIER_ORDER) {
    const raw = policies?.[tier]?.members;
    if (raw !== undefined) configured = true;
    tiers[tier] = sanitizeMemberRules(raw);
  }
  return { tiers, configured };
}

/** Reserved member-rule prefix marking a combo indirection — never a glob. */
export const COMBO_REF_PREFIX = 'combo:';

export const isComboRef = (pattern: string): boolean => pattern.startsWith(COMBO_REF_PREFIX);

/** Reserved gateway ids that routing already owns — the cross-tier auto
    alias plus the four bare tier aliases. Registrable by neither models nor
    combos (registry ignores such definitions with a warn), so combo
    expansion treats them as dead refs everywhere (commit AND boot views). */
export const RESERVED_IDS = new Set(['auto', 'lite', 'plus', 'pro', 'ultra']);

/** Registered member refs of one combo id, config order, deduped; empty = nothing live.
    Each member carries its OWN `effortMap` so expansion can apply the
    per-model translation (ADR-0003). */
export interface ComboRefHit {
  members: { id: string; weight: number; effortMap?: EffortMap }[];
}

export type ComboRefLookup = (comboId: string) => ComboRefHit | null;

/** Normalized registered member refs of one combo definition (bare string |
    {id, weight, effortMap?} entries → {id, weight>=1, effortMap?};
    unregistered dropped, duplicates collapse to first). Shared by the
    registry lookup and the boot lookup. */
export function comboMemberRefsOf(
  combo: ComboConfig,
  isRegistered: (modelId: string) => boolean,
): { id: string; weight: number; effortMap?: EffortMap }[] {
  const seen = new Set<string>();
  const refs: { id: string; weight: number; effortMap?: EffortMap }[] = [];
  for (const entry of combo.models || []) {
    const ref =
      typeof entry === 'string'
        ? { id: entry, weight: 1, effortMap: undefined }
        : { id: entry.id, weight: normalizeMemberWeight(entry.weight), effortMap: entry.effortMap };
    if (!ref.id || seen.has(ref.id) || !isRegistered(ref.id)) continue;
    seen.add(ref.id);
    const out: { id: string; weight: number; effortMap?: EffortMap } = { id: ref.id, weight: ref.weight };
    if (ref.effortMap) out.effortMap = ref.effortMap;
    refs.push(out);
  }
  return refs;
}

/** One-shot lookup over the raw combo config (boot path — no registry yet):
    pre-resolves every combo's refs against the registration universe. */
export function comboRefLookupFromConfig(
  combos: ComboConfig[] | undefined,
  isRegistered: (modelId: string) => boolean,
): ComboRefLookup {
  const map = new Map<string, ComboRefHit>();
  for (const combo of combos || []) {
    // disabled = operator takedown; a model registered over the combo id
    // shadows it; reserved ids were never registered as combos —
    // all three leave the combo unable to serve, so all are dead refs.
    if (!combo?.id || combo.disabled === true || isRegistered(combo.id) || RESERVED_IDS.has(combo.id)) continue;
    map.set(combo.id, { members: comboMemberRefsOf(combo, isRegistered) });
  }
  return (comboId) => map.get(comboId) ?? null;
}

export interface ExpandedMembers {
  tiers: Record<TierLevel, TierMemberRule[]>;
  /** Combo refs that contributed nothing (unknown / disabled / shadowed / zero registered members). */
  dead: { tier: TierLevel; ref: string }[];
}

/**
 * Replace `combo:<id>` member rules IN PLACE with the combo's registered
 * members: config order preserved (the ref's list position decides chain
 * order), per-member weight carried, and each member's OWN `effortMap`
 * applied — the ref rule's own table wins block-wide when it declares one,
 * otherwise the member's table fills in (whole-table step-down — never a
 * key-wise merge).
 * Duplicate/unregistered ids are dropped;
 * a ref that yields nothing is reported dead. Pools stay physical-model lists
 * — the request path never sees a ref. Exact-id claims from earlier rules in
 * the SAME tier dedupe the expansion (per-tier hygiene; cross-tier overlap is
 * legal by contract); glob overlap is left to the pool projection.
 */
export function expandComboRefs(tiers: Record<TierLevel, TierMemberRule[]>, lookup: ComboRefLookup): ExpandedMembers {
  const out: Record<TierLevel, TierMemberRule[]> = { lite: [], plus: [], pro: [], ultra: [] };
  const dead: { tier: TierLevel; ref: string }[] = [];
  for (const tier of MEMBER_TIER_ORDER) {
    const claimed = new Set<string>();
    for (const rule of tiers[tier]) {
      if (!isComboRef(rule.pattern)) {
        out[tier].push(rule);
        // exact-id hygiene only — substring/glob patterns claim wider sets
        // that only the per-tier pool projection knows about
        if (!/[*?]/.test(rule.pattern)) claimed.add(rule.pattern.toLowerCase());
        continue;
      }
      const hit = lookup(rule.pattern.slice(COMBO_REF_PREFIX.length));
      if (!hit || hit.members.length === 0) {
        dead.push({ tier, ref: rule.pattern });
        continue;
      }
      let added = 0;
      for (const member of hit.members) {
        if (claimed.has(member.id.toLowerCase())) continue;
        claimed.add(member.id.toLowerCase());
        // exact pin: a member's full id must not substring-claim longer
        // sibling ids (p/v4 vs p/v4-pro)
        const expanded: TierMemberRule = { pattern: member.id, exact: true };
        if (member.weight > 1) expanded.weight = member.weight;
        // Whole-table step-down per member: the ref rule's own table wins;
        // the member's own table only fills the gap. Never a key-wise merge
        // (ADR-0003).
        const effortMap = rule.effortMap ?? member.effortMap;
        if (effortMap) expanded.effortMap = { ...effortMap };
        out[tier].push(expanded);
        added++;
      }
      if (added === 0) dead.push({ tier, ref: rule.pattern });
    }
  }
  return { tiers: out, dead };
}

export interface MemberClaim {
  tier: TierLevel;
  rule: TierMemberRule;
  /** Rule position within the tier's list — becomes the chain priority. */
  index: number;
}

/** One rule against one model id: `exact` rules pin the full id (combo
    expansion AND a hand-written registered full id — see markExactFullIds);
    everything else keeps the glob semantics (substring / wildcards). */
function ruleMatches(rule: TierMemberRule, modelId: string): boolean {
  if (rule.exact) return rule.pattern.trim().toLowerCase() === modelId.toLowerCase();
  return globMatch(rule.pattern, modelId);
}

/**
 * Mark hand-written FULL ids as exact pins (the counterpart of the combo
 * expansion's `exact: true`). The public contract is "no wildcard = substring,
 * full id = exact match", but a bare substring test makes `deepseek/v4-flash`
 * also claim `deepseek/v4-flash-vision-exp` — a longer sibling the operator
 * never named. A rule qualifies as a full id exactly when it names a
 * REGISTERED model: partial patterns (`deepseek/v4`, `flash`) keep substring
 * semantics, and an unregistered/near-miss id stays a substring pattern so
 * the save check can report it as an orphan instead of silently pinning.
 * Idempotent; combo-expanded rules are already exact and pass through.
 */
export function markExactFullIds(
  tiers: Record<TierLevel, TierMemberRule[]>,
  isRegistered: (id: string) => boolean
): Record<TierLevel, TierMemberRule[]> {
  const out = { lite: [], plus: [], pro: [], ultra: [] } as Record<TierLevel, TierMemberRule[]>;
  for (const tier of MEMBER_TIER_ORDER) {
    out[tier] = tiers[tier].map((rule) => {
      const pattern = rule.pattern.trim();
      if (rule.exact || !pattern || isComboRef(pattern) || /[*?]/.test(pattern)) return rule;
      return isRegistered(pattern) ? { ...rule, exact: true } : rule;
    });
  }
  return out;
}

/** Claim ONE model id against the member lists (tier order → list order, first hit wins). */
export function claimModel(
  modelId: string,
  tiers: Record<TierLevel, TierMemberRule[]>
): MemberClaim | 'unclassified' {
  for (const tier of MEMBER_TIER_ORDER) {
    const rules = tiers[tier];
    for (let i = 0; i < rules.length; i++) {
      if (ruleMatches(rules[i], modelId)) return { tier, rule: rules[i], index: i };
    }
  }
  return 'unclassified';
}

/**
 * Per-tier membership claim: the rule (if any) by which `modelId` joins THIS
 * tier's pool. Independent of every other tier — one model may hold a claim
 * in several tiers simultaneously; each tier's chain order / weight /
 * effortMap follow the claiming rule found here. null = not a member.
 */
export function claimInTier(
  tier: TierLevel,
  modelId: string,
  tiers: Record<TierLevel, TierMemberRule[]>
): MemberClaim | null {
  const rules = tiers[tier];
  for (let i = 0; i < rules.length; i++) {
    if (ruleMatches(rules[i], modelId)) return { tier, rule: rules[i], index: i };
  }
  return null;
}

/** Every tier whose list matches the id (the multi-membership view behind the
 *  catalog's `tiers` array and tier-expanded model-access checks). */
export function matchingTiers(modelId: string, tiers: Record<TierLevel, TierMemberRule[]>): TierLevel[] {
  const hits: TierLevel[] = [];
  for (const tier of MEMBER_TIER_ORDER) {
    if (tiers[tier].some((r) => ruleMatches(r, modelId))) hits.push(tier);
  }
  return hits;
}

/** `effortMap[requested] ?? requested` — the single translation step. */
export function applyEffortMap(map: EffortMap | undefined, requested: ReasoningEffort): ReasoningEffort {
  return map?.[requested] ?? requested;
}