import { describe, it, expect } from 'bun:test';
import { ProviderRegistry } from '../../src/providers/registry.js';
import type { RouterConfig, ModelRegistration, TierMemberRule, ComboConfig } from '../../src/config/types.js';
import type { TierLevel } from '../../src/types/router.js';
import { expandComboRefs, claimModel, COMBO_REF_PREFIX } from '../../src/providers/member-match.js';

/**
 * combo refs in tier member lists (`pattern: 'combo:<id>'`): a DECLARED
 * indirection expanded IN PLACE at every commit/read point — config order
 * preserved, per-member weight carried, per-member effortMap (a ref rule table
 * wins block-wide, else each member's own table fills in), exact pins
 * (never substring-claiming longer sibling ids), dead refs reported. Pools
 * stay physical-model lists; later combo edits follow at the next commit.
 */

const model = (id: string, tier: ModelRegistration['tier'], extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: 'p',
  upstreamModel: id,
  tier,
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
  ...extra,
});

function makeRegistry(models: ModelRegistration[], tiers: RouterConfig['tiers'] = {}, combos: ComboConfig[] = []): ProviderRegistry {
  const config = {
    port: 3000,
    host: '127.0.0.1',
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: false },
    models,
    tiers,
    combos,
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false); // no disk re-reads in tests
  return registry;
}

const members = (
  lite: TierMemberRule[] = [],
  plus: TierMemberRule[] = [],
  pro: TierMemberRule[] = [],
  ultra: TierMemberRule[] = []
): Record<TierLevel, TierMemberRule[]> => ({ lite, plus, pro, ultra });

const rule = (pattern: string, extra: Omit<TierMemberRule, 'pattern'> = {}): TierMemberRule => ({ pattern, ...extra });

const ref = (comboId: string): TierMemberRule => ({ pattern: `${COMBO_REF_PREFIX}${comboId}` });

describe('expandComboRefs (pure expansion)', () => {
  it('expands in place: config order, weight carried, exact pins, dead refs reported', () => {
    const { tiers, dead } = expandComboRefs(
      members([rule('p/explicit'), ref('c1'), rule('p/tail')]),
      (id) => (id === 'c1' ? { members: [{ id: 'p/v4', weight: 3 }, { id: 'p/v4-pro', weight: 1 }] } : null),
    );
    expect(tiers.lite.map((r) => r.pattern)).toEqual(['p/explicit', 'p/v4', 'p/v4-pro', 'p/tail']);
    expect(tiers.lite[1].weight).toBe(3);
    expect(tiers.lite[1].exact).toBe(true);
    expect(dead).toHaveLength(0);
  });

  it("a ref rule's effortMap rides on every expanded member (independent copies)", () => {
    const map = { none: 'low', high: 'max' } as const;
    const { tiers } = expandComboRefs(
      members([{ ...ref('c1'), effortMap: { ...map } }]),
      () => ({ members: [{ id: 'p/a', weight: 1 }, { id: 'p/b', weight: 1 }] }),
    );
    expect(tiers.lite[0].effortMap).toEqual(map);
    expect(tiers.lite[1].effortMap).toEqual(map);
    expect(tiers.lite[0].effortMap).not.toBe(tiers.lite[1].effortMap);
  });

  it("each member's own effortMap fills in when the ref rule declares none (per-model)", () => {
    const mapA = { none: 'high', low: 'high' };
    const mapB = { medium: 'max' };
    const { tiers } = expandComboRefs(
      members([ref('c1')]),
      () => ({
        members: [
          { id: 'p/a', weight: 1, effortMap: mapA },
          { id: 'p/b', weight: 1, effortMap: mapB },
        ],
      }),
    );
    // ONE table per model — never flattened across the chain.
    expect(tiers.lite[0].effortMap).toEqual(mapA);
    expect(tiers.lite[1].effortMap).toEqual(mapB);
    // Independent copies, not the combo's own objects.
    expect(tiers.lite[0].effortMap).not.toBe(mapA);
    expect(tiers.lite[1].effortMap).not.toBe(mapB);
  });

  it('a ref rule table WINS over the member table — whole-table step-down, never a key-wise merge', () => {
    const { tiers } = expandComboRefs(
      members([{ ...ref('c1'), effortMap: { max: 'medium' } }]),
      () => ({ members: [{ id: 'p/a', weight: 1, effortMap: { none: 'high', low: 'high' } }] }),
    );
    expect(tiers.lite[0].effortMap).toEqual({ max: 'medium' });
  });

  it('no table on either side leaves the expanded member without an effortMap', () => {
    const { tiers } = expandComboRefs(members([ref('c1')]), () => ({ members: [{ id: 'p/a', weight: 1 }] }));
    expect(tiers.lite[0].effortMap).toBeUndefined();
  });

  it('exact pin: an expanded member never substring-claims a longer sibling id', () => {
    const { tiers } = expandComboRefs(members([ref('c1')]), () => ({ members: [{ id: 'p/v4', weight: 1 }] }));
    expect(claimModel('p/v4', tiers).tier).toBe('lite');
    expect(claimModel('p/v4-pro', tiers)).toBe('unclassified');
  });

  it('dedupes within the expansion and against earlier exact claims; dead refs surface', () => {
    const { tiers, dead } = expandComboRefs(
      members([rule('p/v4'), ref('c1'), ref('gone')]),
      (id) => (id === 'c1' ? { members: [{ id: 'p/v4', weight: 1 }, { id: 'p/v4-pro', weight: 1 }] } : null),
    );
    expect(tiers.lite.map((r) => r.pattern)).toEqual(['p/v4', 'p/v4-pro']);
    expect(dead).toEqual([{ tier: 'lite', ref: 'combo:gone' }]);
  });
});

describe('registry commit with combo refs', () => {
  it('pools follow combo edits at the next commit (applyCombos → expand → reclassify)', () => {
    const registry = makeRegistry(
      [
        model('p/a', 'plus', { autoTier: true }),
        model('p/b', 'plus', { autoTier: true }),
        model('p/c', 'plus', { autoTier: true }),
      ],
      { lite: { members: [ref('c1')] } },
      [{ id: 'c1', models: ['p/a', 'p/b'] }],
    );
    const commit = () => registry.reclassifyTiers(registry.expandedMemberRules({ lite: { members: [ref('c1')] } }).tiers);
    commit();

    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id)).toEqual(['p/a', 'p/b']);

    // combo edit: the tier pool follows without touching tiers.lite.members
    registry.applyCombos([{ id: 'c1', models: ['p/b', 'p/c'] }]);
    commit();
    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id)).toEqual(['p/b', 'p/c']);
  });

  it('resolveTierPool preview expands draft refs; weights carry; disabled combo empties the pool', () => {
    const registry = makeRegistry(
      [
        model('p/a', 'plus', { autoTier: true }),
        model('p/b', 'plus', { autoTier: true }),
      ],
      {},
      [{ id: 'c1', models: [{ id: 'p/a', weight: 4 }, 'p/b'] }],
    );
    const draft = { lite: { members: [ref('c1')] } };
    const { pool } = registry.resolveTierPool('lite', draft as any);
    expect(pool.map((x) => x.model.id)).toEqual(['p/a', 'p/b']);
    expect(pool[0].weight).toBe(4);

    registry.applyCombos([{ id: 'c1', disabled: true, models: ['p/a'] }]);
    const { pool: afterDisable } = registry.resolveTierPool('lite', draft as any);
    expect(afterDisable).toHaveLength(0);
  });

  it("a combo's per-member effortMap reaches its tier pool, and comboEffortMaps exposes it", () => {
    const mapA = { none: 'high', low: 'high' };
    const mapB = { medium: 'max' };
    const registry = makeRegistry(
      [model('p/a', 'plus', { autoTier: true }), model('p/b', 'plus', { autoTier: true })],
      { lite: { members: [ref('c1')] } },
      [{ id: 'c1', models: [{ id: 'p/a', effortMap: mapA }, { id: 'p/b', effortMap: mapB }] }],
    );
    const rules = { lite: { members: [ref('c1')] } } as any;
    registry.reclassifyTiers(registry.expandedMemberRules(rules).tiers);

    // Each expanded member inherits ITS OWN table (the ref rule declares none).
    expect(registry.effortMapFor(registry.getModel('p/a')!, 'lite')).toEqual(mapA);
    expect(registry.effortMapFor(registry.getModel('p/b')!, 'lite')).toEqual(mapB);
    // The direct-combo path reads the same per-member tables by id.
    const maps = registry.comboEffortMaps('c1');
    expect(maps.get('p/a')).toEqual(mapA);
    expect(maps.get('p/b')).toEqual(mapB);

    // A ref rule's own table stays authoritative (whole-table step-down).
    const own = { max: 'medium' } as const;
    const overridden = { lite: { members: [{ ...ref('c1'), effortMap: { ...own } }] } } as any;
    registry.reclassifyTiers(registry.expandedMemberRules(overridden).tiers);
    expect(registry.effortMapFor(registry.getModel('p/a')!, 'lite')).toEqual(own);
    // The combo's own member tables are untouched by the ref rule override.
    expect(registry.comboEffortMaps('c1').get('p/a')).toEqual(mapA);
  });

  it('comboEffortMaps is empty for an unknown or disabled combo', () => {
    const mapA = { none: 'high' };
    const registry = makeRegistry(
      [model('p/a', 'plus', { autoTier: true })],
      {},
      [{ id: 'c1', models: [{ id: 'p/a', effortMap: mapA }] }],
    );
    expect(registry.comboEffortMaps('c1').get('p/a')).toEqual(mapA);
    expect(registry.comboEffortMaps('nope').size).toBe(0);
    registry.applyCombos([{ id: 'c1', disabled: true, models: [{ id: 'p/a', effortMap: mapA }] }]);
    expect(registry.comboEffortMaps('c1').size).toBe(0);
  });

  it('a model-shadowed combo id never contributes its effortMap', () => {
    // A registered model carrying the same id as the combo shadows it: the combo
    // is ignored at applyCombos time AND comboMemberRefs refuses the lookup. A
    // tier `combo:<id>` ref therefore dies (empty pool) instead of handing the
    // shadowing model the composition's translation.
    const mapA = { none: 'high' } as const;
    const registry = makeRegistry(
      [model('c1', 'plus', { autoTier: true }), model('p/a', 'plus', { autoTier: true })],
      { lite: { members: [ref('c1')] } },
      [{ id: 'c1', models: [{ id: 'p/a', effortMap: { ...mapA } }] }],
    );
    const rules = { lite: { members: [ref('c1')] } } as any;
    registry.reclassifyTiers(registry.expandedMemberRules(rules).tiers);

    expect(registry.comboEffortMaps('c1').size).toBe(0);
    expect(registry.getCandidateModelsForTier('lite', false)).toHaveLength(0);
  });

  it('a disabled combo reached via a tier combo: ref yields no member effort table', () => {
    const mapA = { none: 'high', low: 'high' };
    const registry = makeRegistry(
      [model('p/a', 'plus', { autoTier: true }), model('p/b', 'plus', { autoTier: true })],
      { lite: { members: [ref('c1')] } },
      [{ id: 'c1', models: [{ id: 'p/a', effortMap: mapA }, { id: 'p/b' }] }],
    );
    const rules = { lite: { members: [ref('c1')] } } as any;

    // Baseline: a live combo hands each member its own table.
    registry.reclassifyTiers(registry.expandedMemberRules(rules).tiers);
    expect(registry.effortMapFor(registry.getModel('p/a')!, 'lite')).toEqual(mapA);

    // Disable it: the ref becomes dead, so no member is claimed and no table
    // survives in the pool.
    registry.applyCombos([{ id: 'c1', disabled: true, models: [{ id: 'p/a', effortMap: mapA }, { id: 'p/b' }] }]);
    registry.reclassifyTiers(registry.expandedMemberRules(rules).tiers);

    expect(registry.getCandidateModelsForTier('lite', false)).toHaveLength(0);
    expect(registry.comboEffortMaps('c1').size).toBe(0);
  });
});
