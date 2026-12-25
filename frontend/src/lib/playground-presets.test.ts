import { describe, expect, it } from 'vitest';
import type { CriteriaProfile, JudgeCriteriaSnapshot, WorkProfile } from './api';
import type { PlaygroundPreset } from '../i18n/types';
import {
  buildEffortQuestion,
  buildTierQuestion,
  cloneQuestions,
  criteriaUsable,
  draftsMatch,
  mergePlaygroundPresets,
  presetShape,
  previewCriteriaProfile,
  reseedDrafts,
  type LiveCriteriaSource,
} from './playground-presets';

const ladder = (tag: string) => ({
  lite: `${tag}:lite`,
  plus: `${tag}:plus`,
  pro: `${tag}:pro`,
  ultra: `${tag}:ultra`,
});

const criteria = (): JudgeCriteriaSnapshot => ({
  tierInstructions: 'tier instructions',
  tierCriteria: {
    balanced: ladder('balanced'),
    coding: ladder('coding'),
    general: ladder('general'),
  },
  effortInstructions: 'effort instructions',
  effortCriteria: {
    none: 'e:none',
    minimal: 'e:minimal',
    low: 'e:low',
    medium: 'e:medium',
    high: 'e:high',
    xhigh: 'e:xhigh',
    max: 'e:max',
  },
});

const source = (workProfile: WorkProfile): LiveCriteriaSource => ({
  criteria: criteria(),
  workProfile,
});

/** Mirrors the locale tables: a routing preset carries NO criteria text. */
const localePresets = (): PlaygroundPreset[] => [
  { id: 'tier', label: 'Routing difficulty', state: 's1', questions: [], live: 'tier' },
  { id: 'effort', label: 'Thinking depth', state: 's2', questions: [], live: 'effort' },
  {
    id: 'bundle',
    label: 'One call, three questions',
    state: 's3',
    questions: [
      { id: 'needs_tools', type: 'noul', instructions: 'tools?', choices: [], levels: [] },
    ],
    live: 'tier+effort',
  },
  {
    id: 'quality',
    label: 'Answer quality score',
    state: 's4',
    questions: [
      {
        id: 'quality',
        type: 'score',
        instructions: 'rate it',
        choices: [],
        levels: ['wrong', 'partly', 'right'],
      },
    ],
  },
];

describe('criteria preview profile', () => {
  it('previews the neutral ladder for auto and the pinned one otherwise', () => {
    expect(previewCriteriaProfile('auto')).toBe('balanced');
    expect(previewCriteriaProfile('coding')).toBe('coding');
    expect(previewCriteriaProfile('general')).toBe('general');
  });
});

describe('criteria usability (boundary validation)', () => {
  it('accepts a complete snapshot', () => {
    expect(criteriaUsable(criteria())).toBe(true);
  });

  it('refuses a missing variant, a missing rung, a missing effort level and empty instructions', () => {
    const noVariant = criteria();
    delete (noVariant.tierCriteria as Record<string, unknown>).coding;
    expect(criteriaUsable(noVariant)).toBe(false);

    const noRung = criteria();
    delete (noRung.tierCriteria.balanced as Record<string, unknown>).ultra;
    expect(criteriaUsable(noRung)).toBe(false);

    const noEffort = criteria();
    delete (noEffort.effortCriteria as Record<string, unknown>).max;
    expect(criteriaUsable(noEffort)).toBe(false);

    const blank = criteria();
    blank.tierInstructions = '   ';
    expect(criteriaUsable(blank)).toBe(false);

    expect(criteriaUsable(null)).toBe(false);
    expect(criteriaUsable(undefined)).toBe(false);
  });
});

describe('live question builders', () => {
  it('emits the tier ladder in rung order with the shared instructions', () => {
    const q = buildTierQuestion(criteria(), 'coding');
    expect(q.id).toBe('tier');
    expect(q.type).toBe('choice');
    expect(q.instructions).toBe('tier instructions');
    expect(q.choices.map((c) => c.key)).toEqual(['lite', 'plus', 'pro', 'ultra']);
    expect(q.choices.map((c) => c.desc)).toEqual(['coding:lite', 'coding:plus', 'coding:pro', 'coding:ultra']);
    expect(q.levels).toEqual([]);
  });

  it('emits the effort ladder in wire order', () => {
    const q = buildEffortQuestion(criteria());
    expect(q.id).toBe('effort');
    expect(q.choices.map((c) => c.key)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('preset merge', () => {
  it('prepends the gateway questions a preset declares, then its own', () => {
    const merged = mergePlaygroundPresets(localePresets(), source('coding'));
    expect(merged.map((p) => p.id)).toEqual(['tier', 'effort', 'bundle', 'quality']);

    expect(merged[0]!.questions.map((q) => q.id)).toEqual(['tier']);
    expect(merged[1]!.questions.map((q) => q.id)).toEqual(['effort']);
    expect(merged[2]!.questions.map((q) => q.id)).toEqual(['tier', 'effort', 'needs_tools']);
    // The previewed variant follows the CONFIGURED profile.
    expect(merged[0]!.questions[0]!.choices[0]!.desc).toBe('coding:lite');
  });

  it('leaves a non-live preset alone', () => {
    const quality = mergePlaygroundPresets(localePresets(), source('general'))[3]!;
    expect(quality.questions).toEqual(localePresets()[3]!.questions);
  });

  it('renders a routing preset without its own questions when the source is absent or unusable', () => {
    expect(mergePlaygroundPresets(localePresets(), null)[0]!.questions).toEqual([]);
    const broken = source('coding');
    delete (broken.criteria.tierCriteria as Record<string, unknown>).general;
    expect(mergePlaygroundPresets(localePresets(), broken)[0]!.questions).toEqual([]);
  });

  it('never hands the locale table to editable state', () => {
    const table = localePresets();
    const merged = mergePlaygroundPresets(table, source('auto'));
    merged[2]!.questions[2]!.instructions = 'edited';
    expect(table[2]!.questions[0]!.instructions).toBe('tools?');
  });
});

describe('preset shape tag', () => {
  it('reads the declaration, so it is identical before and after the criteria land', () => {
    const table = localePresets();
    const before = table.map(presetShape);
    const after = mergePlaygroundPresets(table, source('coding')).map(presetShape);
    expect(after).toEqual(before);
    expect(before).toEqual(['choice×1', 'choice×1', 'choice×2 · noul×1', 'score×1']);
  });
});

describe('draft comparison', () => {
  it('compares every field the payload carries', () => {
    const base = mergePlaygroundPresets(localePresets(), source('auto'))[2]!.questions;
    expect(draftsMatch(cloneQuestions(base), base)).toBe(true);

    const edited = cloneQuestions(base);
    edited[0]!.choices[1]!.desc = 'mine';
    expect(draftsMatch(edited, base)).toBe(false);

    const reordered = cloneQuestions(base).reverse();
    expect(draftsMatch(reordered, base)).toBe(false);

    const shorter = cloneQuestions(base).slice(1);
    expect(draftsMatch(shorter, base)).toBe(false);

    const retyped = cloneQuestions(base);
    retyped[2]!.type = 'choice';
    expect(draftsMatch(retyped, base)).toBe(false);
  });
});

describe('draft re-seed on a criteria change', () => {
  it('upgrades pristine drafts on the first load', () => {
    const table = localePresets();
    const drafts = cloneQuestions(table[2]!.questions);
    const next = reseedDrafts(drafts, table, 'bundle', null, source('coding'));
    expect(next?.map((q) => q.id)).toEqual(['tier', 'effort', 'needs_tools']);
    expect(next?.[0]!.choices[0]!.desc).toBe('coding:lite');
  });

  it('upgrades drafts that still hold the previous source on a profile switch', () => {
    const table = localePresets();
    const prev = source('auto');
    const drafts = mergePlaygroundPresets(table, prev)[0]!.questions;
    const next = reseedDrafts(drafts, table, 'tier', prev, source('general'));
    expect(next?.[0]!.choices[0]!.desc).toBe('general:lite');
  });

  it('preserves an operator-edited ladder', () => {
    const table = localePresets();
    const prev = source('auto');
    const drafts = mergePlaygroundPresets(table, prev)[0]!.questions;
    drafts[0]!.choices[0]!.desc = 'my own lite';
    expect(reseedDrafts(drafts, table, 'tier', prev, source('general'))).toBeUndefined();
  });

  it('does nothing for a non-live preset, an unchanged source or an unusable next source', () => {
    const table = localePresets();
    const own = cloneQuestions(table[3]!.questions);
    expect(reseedDrafts(own, table, 'quality', null, source('coding'))).toBeUndefined();

    const merged = mergePlaygroundPresets(table, source('coding'))[0]!.questions;
    expect(reseedDrafts(merged, table, 'tier', source('coding'), source('coding'))).toBeUndefined();

    // A transient refetch failure must never empty a routing preset.
    const broken = source('coding');
    delete (broken.criteria.effortCriteria as Record<string, unknown>).none;
    expect(reseedDrafts(merged, table, 'tier', source('coding'), broken)).toBeUndefined();
    expect(reseedDrafts(merged, table, 'tier', source('coding'), null)).toBeUndefined();
  });
});

describe('criteria profile coverage', () => {
  it('builds a distinct ladder per variant from one snapshot', () => {
    const c = criteria();
    const seen = new Set<string>();
    for (const profile of ['balanced', 'coding', 'general'] as CriteriaProfile[]) {
      const q = buildTierQuestion(c, profile);
      seen.add(q.choices.map((choice) => choice.desc).join('|'));
    }
    expect(seen.size).toBe(3);
  });
});
