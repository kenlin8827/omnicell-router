/**
 * Decision-playground preset assembly — the console side of ADR-0001 §4a.
 *
 * The routing presets used to carry their own localized copy of the judge's
 * ladder, which is how a preset could describe a routing policy the gateway no
 * longer applied. They now carry NO criteria text:
 * a preset declares which questions are LIVE (`live: 'tier' | 'effort' |
 * 'tier+effort'`) and the questions are built here from the criteria the
 * gateway reads (`GET /api/admin/decider/criteria`), so the playground shows
 * the ladder that actually routes a request.
 *
 * Everything in this module is pure so the merge contract is unit-testable
 * without a gateway: the source is validated at this boundary (a partial
 * snapshot is treated as absent, never half-rendered), a non-live preset is
 * returned untouched, and an operator's hand-edited drafts are never replaced.
 */
import {
  CRITERIA_PROFILES,
  type CriteriaProfile,
  type JudgeCriteriaSnapshot,
  type WorkProfile,
} from './api';
import { BOARD_TIERS } from './tier-board';
import { EFFORT_LADDER } from './effort';
import type { PlaygroundPreset, PlaygroundPresetQuestion } from '../i18n/types';

/** Which questions of a preset come from the gateway's live criteria. */
export type LivePresetKind = 'tier' | 'effort' | 'tier+effort';

/** The criteria read model plus the CONFIGURED profile it was read under, and
 *  optionally the variant this playground RENDERS instead. */
export interface LiveCriteriaSource {
  criteria: JudgeCriteriaSnapshot;
  workProfile: WorkProfile;
  /**
   * Preview override — the variant the live questions are built from. Absent =
   * the configured profile's preview. It is a PLAYGROUND choice: the gateway
   * keeps routing with the configured profile, so an override can only change
   * which ladder is on screen, never what routes a request.
   */
  profile?: CriteriaProfile;
}

/** Question ids the gateway owns — the ids a live question is built under. */
export const TIER_QUESTION_ID = 'tier';
export const EFFORT_QUESTION_ID = 'effort';

/** Deep copy, so a form edit can never mutate the active language's table. */
export const cloneQuestions = (questions: PlaygroundPresetQuestion[]): PlaygroundPresetQuestion[] =>
  questions.map((q) => ({ ...q, choices: q.choices.map((c) => ({ ...c })), levels: [...q.levels] }));

/** Order-insensitive-by-position equality of two question lists (form state vs
 *  a preset). Compares the fields the payload actually carries. */
export const draftsMatch = (
  a: readonly PlaygroundPresetQuestion[],
  b: readonly PlaygroundPresetQuestion[],
): boolean => {
  if (a.length !== b.length) return false;
  return a.every((q, i) => {
    const other = b[i]!;
    if (q.id !== other.id || q.type !== other.type || q.instructions !== other.instructions) return false;
    if (q.levels.length !== other.levels.length) return false;
    if (q.levels.some((l, j) => l !== other.levels[j])) return false;
    if (q.choices.length !== other.choices.length) return false;
    return q.choices.every((c, j) => c.key === other.choices[j]!.key && c.desc === other.choices[j]!.desc);
  });
};

/**
 * The variant the playground PREVIEWS for a configured profile. `auto` resolves
 * per request on the gateway (client family, then request shape), so the
 * console previews its neutral `balanced` ladder rather than guessing a request
 * it cannot see.
 */
export const previewCriteriaProfile = (workProfile: WorkProfile): CriteriaProfile =>
  workProfile === 'coding' || workProfile === 'general' ? workProfile : 'balanced';

/**
 * The variant a source RENDERS: an operator's preview override, else the
 * configured profile's preview. ONE rule, so the merged presets and the note
 * under the picker can never disagree about which ladder is on screen.
 */
export const renderedProfile = (source: LiveCriteriaSource): CriteriaProfile =>
  source.profile ?? previewCriteriaProfile(source.workProfile);

/**
 * Boundary validation: a snapshot is usable only when EVERY variant ladder and
 * the whole effort ladder are present. A partial payload renders as "criteria
 * unavailable", never as a truncated ladder an operator could mistake for the
 * judge's.
 */
export const criteriaUsable = (criteria: JudgeCriteriaSnapshot | null | undefined): criteria is JudgeCriteriaSnapshot => {
  if (!criteria || typeof criteria !== 'object') return false;
  if (typeof criteria.tierInstructions !== 'string' || criteria.tierInstructions.trim() === '') return false;
  if (typeof criteria.effortInstructions !== 'string' || criteria.effortInstructions.trim() === '') return false;
  const tierCriteria = criteria.tierCriteria as Record<string, Record<string, unknown>> | undefined;
  if (!tierCriteria || typeof tierCriteria !== 'object') return false;
  for (const profile of CRITERIA_PROFILES) {
    const ladder = tierCriteria[profile];
    if (!ladder || typeof ladder !== 'object') return false;
    for (const tier of BOARD_TIERS) if (typeof ladder[tier] !== 'string') return false;
  }
  const effortCriteria = criteria.effortCriteria as Record<string, unknown> | undefined;
  if (!effortCriteria || typeof effortCriteria !== 'object') return false;
  for (const level of EFFORT_LADDER) if (typeof effortCriteria[level] !== 'string') return false;
  return true;
};

/** The live tier question for one variant — choices in ladder order. */
export const buildTierQuestion = (
  criteria: JudgeCriteriaSnapshot,
  profile: CriteriaProfile,
): PlaygroundPresetQuestion => ({
  id: TIER_QUESTION_ID,
  type: 'choice',
  instructions: criteria.tierInstructions,
  choices: BOARD_TIERS.map((tier) => ({ key: tier, desc: criteria.tierCriteria[profile][tier] })),
  levels: [],
});

/** The live effort question — the ladder order is the wire's order. */
export const buildEffortQuestion = (criteria: JudgeCriteriaSnapshot): PlaygroundPresetQuestion => ({
  id: EFFORT_QUESTION_ID,
  type: 'choice',
  instructions: criteria.effortInstructions,
  choices: EFFORT_LADDER.map((level) => ({ key: level, desc: criteria.effortCriteria[level] })),
  levels: [],
});

/** The live questions a preset declares, in wire order (tier, then effort). */
const liveQuestions = (
  kind: LivePresetKind | undefined,
  criteria: JudgeCriteriaSnapshot,
  profile: CriteriaProfile,
): PlaygroundPresetQuestion[] => {
  if (!kind) return [];
  const out: PlaygroundPresetQuestion[] = [];
  if (kind === 'tier' || kind === 'tier+effort') out.push(buildTierQuestion(criteria, profile));
  if (kind === 'effort' || kind === 'tier+effort') out.push(buildEffortQuestion(criteria));
  return out;
};

/**
 * The presets the decision tab renders. A live preset gets its gateway
 * questions FIRST (tier, then effort), then its own localized ones; a non-live
 * preset is returned with its questions only. With no usable source a live
 * preset keeps only its own questions — the caller renders the "criteria
 * unavailable" line instead of a stale ladder.
 */
export const mergePlaygroundPresets = (
  presets: readonly PlaygroundPreset[],
  source: LiveCriteriaSource | null | undefined,
): PlaygroundPreset[] => {
  const usable = source && criteriaUsable(source.criteria) ? source : null;
  const profile = usable ? renderedProfile(usable) : 'balanced';
  return presets.map((preset) => {
    const own = cloneQuestions(preset.questions);
    const live = usable ? liveQuestions(preset.live, usable.criteria, profile) : [];
    return live.length > 0 ? { ...preset, questions: [...live, ...own] } : { ...preset, questions: own };
  });
};

/**
 * The Combobox `meta` shape of a preset. Derived from the DECLARATION, so the
 * tag is identical before and after the criteria land — a label that changes
 * under the operator's cursor reads as a bug. A question whose id is one a
 * preset declares live IS that live question, so it is counted once (by its
 * declaration) whether the caller passes the locale table or a merged one.
 */
export const presetShape = (preset: PlaygroundPreset): string => {
  const counts = new Map<string, number>();
  const bump = (type: string) => counts.set(type, (counts.get(type) ?? 0) + 1);
  const declaresTier = preset.live === 'tier' || preset.live === 'tier+effort';
  const declaresEffort = preset.live === 'effort' || preset.live === 'tier+effort';
  if (declaresTier) bump('choice');
  if (declaresEffort) bump('choice');
  for (const q of preset.questions) {
    if (declaresTier && q.id === TIER_QUESTION_ID) continue;
    if (declaresEffort && q.id === EFFORT_QUESTION_ID) continue;
    bump(q.type);
  }
  return [...counts].map(([type, n]) => `${type}×${n}`).join(' · ');
};

/**
 * Re-seed the drafts after the criteria source changed (first load, a
 * `routing.auto.workProfile` switch, or a preview-variant switch). Drafts that
 * still hold what the source produced BEFORE the change — or, on a first load,
 * what the locale table carries — are replaced by the new questions; anything
 * the operator edited is preserved verbatim, because the playground is an
 * editing surface.
 *
 * Returns `undefined` when there is nothing to change.
 */
export const reseedDrafts = (
  drafts: readonly PlaygroundPresetQuestion[],
  presets: readonly PlaygroundPreset[],
  presetId: string,
  previous: LiveCriteriaSource | null,
  next: LiveCriteriaSource | null,
): PlaygroundPresetQuestion[] | undefined => {
  const preset = presets.find((p) => p.id === presetId);
  if (!preset?.live) return undefined;
  // A source that went away must never take the live questions with it: a
  // transient refetch failure would silently empty a routing preset.
  if (!next || !criteriaUsable(next.criteria)) return undefined;
  const mergedNext = mergePlaygroundPresets([preset], next)[0]!.questions;
  if (draftsMatch(drafts, mergedNext)) return undefined;
  const mergedPrev = mergePlaygroundPresets([preset], previous)[0]!.questions;
  if (!draftsMatch(drafts, mergedPrev)) return undefined;
  return cloneQuestions(mergedNext);
};
