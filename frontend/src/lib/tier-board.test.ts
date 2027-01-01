import { describe, expect, it } from 'vitest';
import {
  adjacentDiff,
  assignmentStatus,
  overridesAfterTick,
  overrideKeyOf,
  previousTier,
} from './tier-board';

const pools = {
  lite: { pool: [{ id: 'a/one' }, { id: 'a/two' }, { id: 'a/three' }] },
  plus: { pool: [{ id: 'a/two' }, { id: 'a/three' }] },
  pro: { pool: [{ id: 'a/three' }] },
  ultra: { pool: [{ id: 'a/three' }] },
};

describe('tier-board membership map', () => {
  it('diffs a rung against the previous rung without treating overlap as a move', () => {
    expect(previousTier('lite')).toBeNull();
    expect(previousTier('plus')).toBe('lite');
    expect(adjacentDiff(pools.lite, pools.plus)).toEqual({
      added: [],
      removed: ['a/one'],
    });
    expect(adjacentDiff(pools.plus, pools.pro)).toEqual({
      added: [],
      removed: ['a/two'],
    });
  });

  it('classifies a model as auto, manual or unassigned', () => {
    const auto = ['plus', 'pro', 'ultra'] as const;
    // Policy-projected into an auto rung.
    expect(assignmentStatus(['lite', 'plus'], auto, false)).toBe('auto');
    // Only a manual rung's member list claims it.
    expect(assignmentStatus(['lite'], auto, false)).toBe('manual');
    // An override pins the auto rungs by hand, whatever the policy said.
    expect(assignmentStatus(['plus'], auto, true)).toBe('manual');
    expect(assignmentStatus([], auto, true)).toBe('manual');
    expect(assignmentStatus([], auto, false)).toBe('unassigned');
  });

  it('finds an override key regardless of id case', () => {
    expect(overrideKeyOf({ 'Acme/One': ['pro'] }, 'acme/one')).toBe('Acme/One');
    expect(overrideKeyOf({}, 'acme/one')).toBeUndefined();
  });
});

describe('overrides after a membership-map tick', () => {
  it('adds the ticked rung and keeps the other auto rungs in canonical order', () => {
    expect(overridesAfterTick({}, 'a/one', 'lite', true, ['pro'])).toEqual({ 'a/one': ['lite', 'pro'] });
  });

  it('removes the unticked rung from the existing entry, including its own', () => {
    expect(overridesAfterTick({ 'A/One': ['lite', 'plus'] }, 'a/one', 'plus', false, ['lite', 'plus']))
      .toEqual({ 'A/One': ['lite'] });
    // Unticking the only auto rung pins the model to no auto rung (`[]`).
    expect(overridesAfterTick({ 'a/one': ['plus'] }, 'a/one', 'plus', false, ['plus'])).toEqual({ 'a/one': [] });
  });
});
