import { describe, expect, test } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import {
  deciderCandidates,
  resolveDecider,
} from '../../src/providers/decider-candidates.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';

/**
 * Unit tests for the ONE decision-plane cascade (ADR-0001 §4). The registry is
 * faked because the contract under test is WHICH models a name expands to and in
 * WHAT order — a live registry would make the pool contents an accident of the
 * boot config. Every registry method the resolver is allowed to call is
 * implemented; `pickComboLeader` is implemented as a tripwire.
 */

const model = (id: string, provider = id.split('/')[0]): ModelRegistration =>
  ({ id, provider, upstreamModel: id, wire: 'openai-chat' }) as ModelRegistration;

interface FakeSpec {
  /** Registered physical models. */
  models?: ModelRegistration[];
  /** Combo id → its members as `resolveCombo` would return them. */
  combos?: Record<string, ModelRegistration[]>;
  /** Combo ids the operator took down (`disabled: true`). */
  disabledCombos?: string[];
  /** Tier alias → that rung's pool, in the registry's own chain order. */
  tierPool?: Record<string, ModelRegistration[]>;
  /** Model ids whose breaker/credential health reads unavailable. */
  down?: string[];
  /** Receives one entry per `pickComboLeader` call (must stay empty). */
  leaderCalls?: string[];
}

function fakeRegistry(spec: FakeSpec): ProviderRegistry {
  const byId = new Map((spec.models ?? []).map((m) => [m.id, m]));
  const down = new Set(spec.down ?? []);
  return {
    getModel: (id: string) => byId.get(id),
    isCombo: (id: string) => Object.prototype.hasOwnProperty.call(spec.combos ?? {}, id),
    isComboDisabled: (id: string) => (spec.disabledCombos ?? []).includes(id),
    resolveCombo: (id: string) => (spec.combos?.[id] ?? []).filter((m) => byId.has(m.id)),
    // The CHAT leader pick: consumes a rotation slot. A decider resolution that
    // calls it is the bug this tripwire exists to catch.
    pickComboLeader: (id: string, members: ModelRegistration[]) => {
      (spec.leaderCalls ??= []).push(id);
      return members[0];
    },
    getCandidateModelsForTier: (tier: string, healthyOnly = true) => {
      const pool = spec.tierPool?.[tier] ?? [];
      return healthyOnly ? pool.filter((m) => !down.has(m.id)) : pool;
    },
    modelAvailable: (m: ModelRegistration) => ({ available: !down.has(m.id) }),
  } as unknown as ProviderRegistry;
}

const ids = (registry: ProviderRegistry, raw: string, opts?: { defaultModel?: string }) =>
  deciderCandidates(registry, raw, opts).map((c) => c.model.id);

describe('decider candidate chain — the four accepted spellings', () => {
  test('a registered model id is a chain of one', () => {
    const registry = fakeRegistry({ models: [model('a/one'), model('a/two')] });
    expect(ids(registry, 'a/one')).toEqual(['a/one']);
    expect(resolveDecider(registry, 'a/one')?.id).toBe('a/one');
  });

  test('empty and auto both mean systemone.defaultModel', () => {
    const registry = fakeRegistry({ models: [model('a/fallback'), model('a/other')] });
    expect(ids(registry, '', { defaultModel: 'a/fallback' })).toEqual(['a/fallback']);
    expect(ids(registry, 'auto', { defaultModel: 'a/fallback' })).toEqual(['a/fallback']);
    expect(ids(registry, '  auto  ', { defaultModel: 'a/fallback' })).toEqual(['a/fallback']);
    expect(resolveDecider(registry, 'auto', { defaultModel: 'a/fallback' })?.id).toBe('a/fallback');
  });

  test('a combo becomes its members in config order, never the rotation leader', () => {
    const leaderCalls: string[] = [];
    const registry = fakeRegistry({
      models: [model('a/one'), model('a/two'), model('a/three')],
      combos: { 'combo:decide': [model('a/three'), model('a/one'), model('a/two')] },
      leaderCalls,
    });
    // Config order is the chain: a `*_round_robin` combo must not have a serving
    // slot stolen by a resolution that promises to cost nothing.
    expect(ids(registry, 'combo:decide')).toEqual(['a/three', 'a/one', 'a/two']);
    expect(leaderCalls).toEqual([]);
    expect(resolveDecider(registry, 'combo:decide')?.id).toBe('a/three');
    expect(leaderCalls).toEqual([]);
  });

  test('a disabled combo resolves to nothing, never to its members', () => {
    // `disabled: true` is the operator takedown switch (ADR-0003 §3): the chat
    // ladder fails it fast, and the decision plane must not keep dialing the
    // taken-down combo's members off a judge pick or a chain config.
    const registry = fakeRegistry({
      models: [model('a/one'), model('a/two')],
      combos: { 'combo:decide': [model('a/one'), model('a/two')] },
      disabledCombos: ['combo:decide'],
    });
    expect(ids(registry, 'combo:decide')).toEqual([]);
    expect(resolveDecider(registry, 'combo:decide')).toBeUndefined();
  });

  test('a tier alias walks that rung decision-surface pool', () => {
    const registry = fakeRegistry({
      models: [model('a/cheap'), model('a/dear')],
      tierPool: { lite: [model('a/cheap'), model('a/dear')] },
    });
    expect(ids(registry, 'lite')).toEqual(['a/cheap', 'a/dear']);
    expect(resolveDecider(registry, 'lite')?.id).toBe('a/cheap');
  });

  test('an unregistered name is an empty chain, never a guessed model', () => {
    const registry = fakeRegistry({ models: [model('a/one')], tierPool: {} });
    expect(ids(registry, 'no/such')).toEqual([]);
    expect(resolveDecider(registry, 'no/such')).toBeUndefined();
    // `auto` with no default set is the same refusal.
    expect(ids(registry, 'auto', { defaultModel: '' })).toEqual([]);
    // A combo whose members all left the registry resolves to nothing.
    const emptyCombo = fakeRegistry({ models: [], combos: { 'combo:x': [model('a/gone')] } });
    expect(ids(emptyCombo, 'combo:x')).toEqual([]);
  });
});

describe('decider health orders the chain, it never trims it', () => {
  test('unhealthy candidates move to the tail, healthy order preserved', () => {
    const registry = fakeRegistry({
      models: [model('a/one'), model('a/two'), model('a/three')],
      combos: { 'combo:decide': [model('a/one'), model('a/two'), model('a/three')] },
      down: ['a/two'],
    });
    // `a/two` reads open at the breaker but stays in the chain — a transient
    // outage must not turn automatic routing into the default tier.
    expect(ids(registry, 'combo:decide')).toEqual(['a/one', 'a/three', 'a/two']);
    expect(deciderCandidates(registry, 'combo:decide').map((c) => c.available))
      .toEqual([true, true, false]);
  });

  test('an all-unhealthy tier pool keeps its chain for the judge and still refuses the console head', () => {
    const registry = fakeRegistry({
      models: [model('a/one'), model('a/two')],
      tierPool: { pro: [model('a/one'), model('a/two')] },
      down: ['a/one', 'a/two'],
    });
    expect(ids(registry, 'pro')).toEqual(['a/one', 'a/two']);
    // Console contract: an empty healthy rung is an explicit refusal, not a dial
    // at a breaker-open model.
    expect(resolveDecider(registry, 'pro')).toBeUndefined();
    // A registered id that is itself unhealthy still answers (health never vetoes
    // an explicit pick).
    const direct = fakeRegistry({ models: [model('a/one')], down: ['a/one'] });
    expect(resolveDecider(direct, 'a/one')?.id).toBe('a/one');
  });

  test('one health read per candidate', () => {
    let reads = 0;
    const registry = {
      getModel: (id: string) => (id === 'a/one' ? model('a/one') : undefined),
      isCombo: () => false,
      resolveCombo: () => [],
      pickComboLeader: () => undefined,
      getCandidateModelsForTier: () => [],
      modelAvailable: () => {
        reads += 1;
        return { available: true };
      },
    } as unknown as ProviderRegistry;
    deciderCandidates(registry, 'a/one');
    expect(reads).toBe(1);
  });
});
