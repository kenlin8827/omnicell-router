/**
 * `routing.auto.workProfile` → judge criteria variant (ADR-0001 §4a).
 *
 * Two contracts are pinned here:
 *   1. the family→kind table is a PARTITION — every family the fingerprint table
 *      can produce declares exactly one kind, so a new client cannot silently
 *      inherit a ladder it was never classified into;
 *   2. the resolver is closed and total — a pin wins, a classified family names
 *      the variant, anything else falls back to request shape, and no input
 *      (junk pin, junk family, no fingerprint at all) ever throws or guesses a
 *      tier.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_FAMILY_IDS,
  CLIENT_WORK_KINDS,
  UNKNOWN_CLIENT_FAMILY_ID,
  clientWorkKindOf,
  type ClientWorkKind,
} from '../../src/utils/client-families.js';
import { resolveCriteriaProfile } from '../../src/router/work-profile.js';
import { CRITERIA_PROFILES, WORK_PROFILES, type WorkProfile } from '../../src/types/router.js';

const KINDS = Object.keys(CLIENT_WORK_KINDS) as ClientWorkKind[];

describe('client work-kind table is a partition', () => {
  it('every fingerprint family declares exactly one kind', () => {
    const membership = new Map<string, ClientWorkKind[]>();
    for (const kind of KINDS) {
      for (const id of CLIENT_WORK_KINDS[kind]) {
        const seen = membership.get(id) ?? [];
        seen.push(kind);
        membership.set(id, seen);
      }
    }

    const duplicated = [...membership.entries()].filter(([, kinds]) => kinds.length > 1);
    assert.deepEqual(duplicated, [], 'a family id may appear in exactly one kind list');

    const unclassified = CLIENT_FAMILY_IDS.filter((id) => !membership.has(id));
    assert.deepEqual(
      unclassified,
      [],
      'every family the fingerprint table can produce must declare a work kind',
    );
  });

  it('lists nothing the fingerprint table cannot produce (plus the unknown fallback id)', () => {
    const known = new Set<string>([...CLIENT_FAMILY_IDS, UNKNOWN_CLIENT_FAMILY_ID]);
    const stray = KINDS.flatMap((kind) => CLIENT_WORK_KINDS[kind]).filter((id) => !known.has(id));
    assert.deepEqual(stray, [], 'a work-kind entry must name a real family id');
  });

  it('clientWorkKindOf agrees with the lists, and answers unknown for anything else', () => {
    for (const kind of KINDS) {
      for (const id of CLIENT_WORK_KINDS[kind]) {
        assert.equal(clientWorkKindOf(id), kind, `${id} → ${kind}`);
      }
    }
    assert.equal(clientWorkKindOf(undefined), 'unknown');
    assert.equal(clientWorkKindOf(''), 'unknown');
    assert.equal(clientWorkKindOf('not-a-real-family'), 'unknown');
  });
});

describe('resolveCriteriaProfile', () => {
  it('an operator pin wins over the family and the request shape', () => {
    assert.equal(
      resolveCriteriaProfile('coding', { clientFamily: 'chatgpt', needsTools: false }),
      'coding',
    );
    assert.equal(
      resolveCriteriaProfile('general', { clientFamily: 'claude-code', needsTools: true }),
      'general',
    );
  });

  it('a classified family names the variant under auto', () => {
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'claude-code', needsTools: false }), 'coding');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'cursor', needsTools: false }), 'coding');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'chatgpt', needsTools: false }), 'general');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'librechat', needsTools: true }), 'general');
  });

  it('an unclassified family falls back to the request shape', () => {
    // An SDK / HTTP library / editor host says nothing about the work behind it.
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'openai-node', needsTools: true }), 'coding');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'openai-node', needsTools: false }), 'balanced');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: 'curl', needsTools: true }), 'coding');
    assert.equal(resolveCriteriaProfile('auto', { clientFamily: UNKNOWN_CLIENT_FAMILY_ID, needsTools: false }), 'balanced');
  });

  it('a request with no fingerprint at all reads the shape, then the neutral ladder', () => {
    assert.equal(resolveCriteriaProfile('auto', { needsTools: true }), 'coding');
    assert.equal(resolveCriteriaProfile('auto', { needsTools: false }), 'balanced');
  });

  it('an absent or junk configured value behaves exactly like auto', () => {
    // `sanitizeRoutingInput` normalizes junk to `auto` at every read boundary;
    // the resolver must not depend on that and must never throw on it either.
    const junk = [undefined, 'balanced', 'CODING', '', 'nonsense'] as unknown as (WorkProfile | undefined)[];
    for (const configured of junk) {
      assert.equal(
        resolveCriteriaProfile(configured, { clientFamily: 'claude-code', needsTools: false }),
        'coding',
        `configured=${String(configured)}`,
      );
      assert.equal(
        resolveCriteriaProfile(configured, { needsTools: false }),
        'balanced',
        `configured=${String(configured)}`,
      );
    }
  });

  it('never returns a value outside the criteria-profile vocabulary', () => {
    const inputs = [
      { clientFamily: undefined, needsTools: false },
      { clientFamily: undefined, needsTools: true },
      { clientFamily: 'claude-code', needsTools: false },
      { clientFamily: 'chatgpt', needsTools: true },
      { clientFamily: 'nope', needsTools: true },
    ];
    for (const profile of WORK_PROFILES) {
      for (const input of inputs) {
        const resolved = resolveCriteriaProfile(profile, input);
        assert.ok(
          (CRITERIA_PROFILES as readonly string[]).includes(resolved),
          `${profile} + ${JSON.stringify(input)} → ${resolved}`,
        );
        assert.notEqual(resolved, 'auto', 'auto is a config value, never a resolved variant');
      }
    }
  });
});
