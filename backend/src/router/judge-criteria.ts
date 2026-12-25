/**
 * The routing judge's criteria — the ONE source of the text the judge reads
 * (ADR-0001 §4a) and the console's decision playground renders
 * (`GET /api/admin/decider/criteria`).
 *
 * Why a module of its own: the judge used to carry these strings as private
 * statics while the console carried eight localized copies of the same ladder.
 * A copy that drifts is worse than no copy — an operator tuning a preset that
 * no longer describes what routes them. So the text lives here, the judge
 * imports it, and the console READS it over the admin API.
 *
 * The ladder is capability-and-failure-cost shaped, not topic shaped: a tier
 * names what the answering model must be able to do and what a wrong answer
 * costs, never which subject the prompt is about. That is what lets one ladder
 * cover programming and knowledge work without either domain reading as the
 * "real" one, and what keeps a long pasted stack trace from looking hard.
 *
 * The tier question and the effort question are ORTHOGONAL axes and the
 * instructions say so: tier picks how strong the model must be, effort picks
 * how long it should deliberate on this ask. Describing both in the same
 * vocabulary was how the two answers used to collapse into each other.
 */
import type { CriteriaProfile, ReasoningEffort, TierLevel } from '../types/router.js';

/** Question text for the tier question — shared by every criteria variant. */
export const TIER_INSTRUCTIONS =
  'Classify the capability this task needs from the answering model, not the topic it is about. ' +
  'Judge the reasoning and verification the answer requires — never the prompt length, its formatting, ' +
  'or how much code, data or log text is pasted: a one-line question can be frontier-hard and a 500-line ' +
  'stack trace can be trivial. ' +
  'When two adjacent tiers both fit, pick the HIGHER one if a wrong answer would be silent or expensive to ' +
  'undo (security, data loss, concurrency, public API contracts, irreversible migrations, regulated or ' +
  'contractual claims); pick the LOWER one if a wrong answer fails loudly and is cheap to fix (a compiler ' +
  'error, a failing test, a wrong number the user will notice, a quick re-ask).';

/**
 * One ladder per criteria variant. The three describe the SAME four rungs in
 * the same words; they differ only in the anchors that make a rung concrete.
 * `balanced` is the neutral one — no domain assumption — and is what an
 * unclassifiable request reads.
 */
export const TIER_CRITERIA_BY_PROFILE: Record<CriteriaProfile, Record<TierLevel, string>> = {
  balanced: {
    lite:
      'recall or one mechanical step, with nothing to get wrong: definitions, lookups, unit conversion, ' +
      'translation, summarizing or reformatting text the prompt already contains, greetings, boilerplate the ' +
      'user will check at a glance',
    plus:
      'working knowledge and judgment inside a known context: implementing or changing a feature, fixing a bug ' +
      'from a clear symptom, refactoring inside a module, writing tests, reviewing or explaining code, everyday ' +
      'design choices, drafting or editing a document, routine data analysis, writing that needs tone and taste',
    pro:
      'holding many interacting constraints at once and verifying the result: cross-module or cross-service ' +
      'changes, subtle concurrency, async or state bugs, security-sensitive code, data migrations and other ' +
      'hard-to-reverse edits, performance work with real trade-offs, algorithm design beyond textbook patterns, ' +
      'debugging with an unclear cause, multi-source analysis that must be cross-checked, or any task whose ' +
      'failure would be silent',
    ultra:
      'the limit of what a model can do reliably: open-ended design or research with no known solution, work ' +
      'whose plan must survive dozens of dependent steps, novel proofs or algorithms, or a task where a weaker ' +
      'model would produce a plausible-looking wrong answer',
  },
  coding: {
    lite:
      'recall or one mechanical step, with nothing to get wrong: syntax and API lookups, naming, a one-line ' +
      'edit, a config value, a command flag, translating or reformatting text the prompt already contains, ' +
      'boilerplate the user will check at a glance',
    plus:
      'ordinary software work inside a known codebase: implementing or changing a feature, fixing a bug from a ' +
      'clear symptom, refactoring within a module, writing tests, reviewing or explaining code, everyday design ' +
      'choices, scripts and configs',
    pro:
      'software work that must hold many interacting constraints and verify itself: cross-module or ' +
      'cross-service changes, subtle concurrency, async or state bugs, security-sensitive code, data migrations ' +
      'and other hard-to-reverse edits, performance work with real trade-offs, algorithm design beyond textbook ' +
      'patterns, debugging with an unclear cause, or any change whose failure would be silent in production',
    ultra:
      'the limit of what a model can do reliably on software: architecture or research with no known solution, ' +
      'a plan that must survive dozens of dependent steps across a large codebase, novel algorithms or proofs, ' +
      'or a task where a weaker model would produce code that compiles, looks right and is wrong',
  },
  general: {
    lite:
      'recall or one mechanical step, with nothing to get wrong: definitions, lookups, unit conversion, ' +
      'translation, summarizing or reformatting text the prompt already contains, greetings, templates the user ' +
      'will check at a glance',
    plus:
      'working knowledge and judgment inside a known context: drafting or editing a document, report or ' +
      'proposal, summarizing with judgment calls, routine data analysis, planning and structuring everyday work, ' +
      'writing that needs tone and taste',
    pro:
      'analysis that must hold many interacting constraints and verify itself: multi-source research that must ' +
      'be cross-checked, financial, legal or compliance reasoning where a wrong claim is costly, complex ' +
      'modelling with real trade-offs, decisions with irreversible consequences, or any answer whose failure ' +
      'would be silent',
    ultra:
      'the limit of what a model can do reliably: open-ended research or strategy with no known answer, a long ' +
      'multi-step plan that must survive dozens of dependent decisions, novel synthesis across fields, or a ' +
      'task where a weaker model would produce a confident, plausible-looking wrong answer',
  },
};

/**
 * Question text for the effort question (ADR-0012 §1). The second sentence is
 * the orthogonality contract: without it the two questions read as one axis in
 * two vocabularies and the judge answers both from the same impression.
 */
export const EFFORT_INSTRUCTIONS =
  'Pick the thinking depth this task actually needs. Deeper thinking costs more time and tokens — ' +
  'choose the LOWEST level that can produce a correct, complete answer. ' +
  'This is a DIFFERENT axis from the tier question: tier picks how strong the model must be, effort picks how ' +
  'long it should deliberate on this particular ask. A strong model can still answer a hard question with a ' +
  'short deliberation, and a long deliberation cannot rescue a model that lacks the knowledge.';

/** The 7-level effort ladder, in ladder order (the wire preserves this order). */
export const EFFORT_CRITERIA: Record<ReasoningEffort, string> = {
  none: 'no thinking needed — direct answer suffices (greeting, lookup, trivial rewrite)',
  minimal: 'minimal reasoning — straightforward tasks needing a brief sanity check',
  low: 'light reasoning — simple Q&A, basic translation, shallow extraction',
  medium: 'moderate reasoning — a few dependent steps: everyday coding, summarizing with judgment calls',
  high:
    'deep reasoning — many dependent steps that must be checked against each other: multi-step debugging, ' +
    'design trade-offs, careful analysis',
  xhigh:
    'very deep reasoning — search over a large space with no shortcut: hard algorithmic work, formal proofs, ' +
    'research-grade problems',
  max: 'maximum effort — frontier open-ended tasks where cost is no object',
};

/**
 * Console read model (`GET /api/admin/decider/criteria`): the whole criteria
 * surface, every variant included, so the decision playground can render the
 * ladder the gateway would actually send instead of a copy of it.
 */
export interface JudgeCriteriaSnapshot {
  tierInstructions: string;
  tierCriteria: Record<CriteriaProfile, Record<TierLevel, string>>;
  effortInstructions: string;
  effortCriteria: Record<ReasoningEffort, string>;
}

/** Build the console snapshot. Deep-copied so a consumer cannot mutate the source. */
export function judgeCriteriaSnapshot(): JudgeCriteriaSnapshot {
  const tierCriteria = {} as Record<CriteriaProfile, Record<TierLevel, string>>;
  for (const [profile, ladder] of Object.entries(TIER_CRITERIA_BY_PROFILE)) {
    tierCriteria[profile as CriteriaProfile] = { ...ladder };
  }
  return {
    tierInstructions: TIER_INSTRUCTIONS,
    tierCriteria,
    effortInstructions: EFFORT_INSTRUCTIONS,
    effortCriteria: { ...EFFORT_CRITERIA },
  };
}
