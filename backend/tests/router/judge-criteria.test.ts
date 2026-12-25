/**
 * The routing judge's criteria module (ADR-0001 §4a / ADR-0012 §1) — the ONE
 * source of the text the judge reads AND the console playground renders.
 *
 * These cases pin the shape that makes the single source trustworthy: every
 * variant describes all four rungs, the effort ladder keeps its wire order, the
 * two axes are declared orthogonal in the text itself, and the console snapshot
 * cannot be used to mutate the source.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EFFORT_CRITERIA,
  EFFORT_INSTRUCTIONS,
  TIER_CRITERIA_BY_PROFILE,
  TIER_INSTRUCTIONS,
  judgeCriteriaSnapshot,
} from '../../src/router/judge-criteria.js';
import { CRITERIA_PROFILES, EFFORT_LADDER, type TierLevel } from '../../src/types/router.js';

const TIERS: TierLevel[] = ['lite', 'plus', 'pro', 'ultra'];

describe('tier criteria variants', () => {
  it('every variant describes all four rungs, with real text', () => {
    for (const profile of CRITERIA_PROFILES) {
      const ladder = TIER_CRITERIA_BY_PROFILE[profile];
      assert.ok(ladder, `variant ${profile} exists`);
      assert.deepEqual(Object.keys(ladder).sort(), [...TIERS].sort(), `${profile} covers every rung`);
      for (const tier of TIERS) {
        assert.equal(typeof ladder[tier], 'string');
        assert.ok(ladder[tier].length > 40, `${profile}.${tier} carries a real description`);
      }
    }
  });

  it('the three variants are three distinct ladders over the same rungs', () => {
    for (const tier of TIERS) {
      const texts = CRITERIA_PROFILES.map((p) => TIER_CRITERIA_BY_PROFILE[p][tier]);
      assert.equal(new Set(texts).size, CRITERIA_PROFILES.length, `${tier} differs per variant`);
    }
  });

  it('the tier question is capability / failure-cost shaped, never length shaped', () => {
    assert.match(TIER_INSTRUCTIONS, /never the prompt length/i);
    assert.match(TIER_INSTRUCTIONS, /silent or expensive to undo/i);
    assert.match(TIER_INSTRUCTIONS, /fails loudly/i);
    // No variant may smuggle a length or volume heuristic into a rung.
    for (const profile of CRITERIA_PROFILES) {
      for (const tier of TIERS) {
        assert.doesNotMatch(
          TIER_CRITERIA_BY_PROFILE[profile][tier],
          /\b(\d+\s*(lines|chars|characters|tokens|words)|long prompt|short prompt)\b/i,
          `${profile}.${tier} must not grade by size`,
        );
      }
    }
  });
});

describe('effort criteria', () => {
  it('keeps the 7-level ladder in ladder order (the wire preserves key order)', () => {
    assert.deepEqual(Object.keys(EFFORT_CRITERIA), [...EFFORT_LADDER]);
    for (const level of EFFORT_LADDER) {
      assert.ok(EFFORT_CRITERIA[level].length > 20, `${level} carries a real description`);
    }
  });

  it('declares the tier/effort orthogonality in the instructions themselves', () => {
    assert.match(EFFORT_INSTRUCTIONS, /DIFFERENT axis from the tier question/);
    assert.match(EFFORT_INSTRUCTIONS, /LOWEST level that can produce a correct, complete answer/);
  });

  it('stays ONE neutral table — the profile never switches the effort ladder', () => {
    // Only the tier question has variants; effort is orthogonal to the work kind.
    const snapshot = judgeCriteriaSnapshot();
    assert.deepEqual(snapshot.effortCriteria, { ...EFFORT_CRITERIA });
    assert.equal(snapshot.effortInstructions, EFFORT_INSTRUCTIONS);
  });
});

describe('judgeCriteriaSnapshot (console read model)', () => {
  it('carries the whole criteria surface', () => {
    const snapshot = judgeCriteriaSnapshot();
    assert.equal(snapshot.tierInstructions, TIER_INSTRUCTIONS);
    assert.deepEqual(Object.keys(snapshot.tierCriteria).sort(), [...CRITERIA_PROFILES].sort());
    for (const profile of CRITERIA_PROFILES) {
      assert.deepEqual(snapshot.tierCriteria[profile], { ...TIER_CRITERIA_BY_PROFILE[profile] });
    }
  });

  it('is a deep copy — a consumer cannot mutate the source', () => {
    const snapshot = judgeCriteriaSnapshot();
    snapshot.tierCriteria.coding.lite = 'MUTATED';
    snapshot.effortCriteria.none = 'MUTATED';
    snapshot.tierCriteria.balanced = {} as Record<TierLevel, string>;

    assert.notEqual(TIER_CRITERIA_BY_PROFILE.coding.lite, 'MUTATED');
    assert.notEqual(EFFORT_CRITERIA.none, 'MUTATED');
    assert.deepEqual(Object.keys(TIER_CRITERIA_BY_PROFILE.balanced).sort(), [...TIERS].sort());
  });
});
