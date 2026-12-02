import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelsDev } from '../../src/opencode/catalog/sources/models-dev.js';
import { modelsDevBlock } from '../../src/providers/virtual-meta.js';
import { effortLadderFor } from '../../src/providers/boot-direct.js';
import { catalogDisableable } from '../../src/opencode/catalog/reasoning-declaration.js';
import type { CatalogModel } from '../../src/opencode/catalog/types.js';

/**
 * ADR-0035 §3f — the two published representations are DELIBERATELY different,
 * and this file pins the exact shapes where they differ so the gap can never
 * silently grow. The models.dev block is a faithful projection of the SOURCE;
 * the internal ladder (what `supportedEfforts` / routing use) is strictly wider
 * because models.dev has no field to spell `none` coming from a toggle or a
 * missing budget `min`.
 */

/** Does a published models.dev block express "off exists"? */
const blockOffersOff = (block: Record<string, unknown>): boolean => {
  const opts = block.reasoning_options as { type: string; values?: string[] }[] | undefined;
  if (!Array.isArray(opts)) return false;
  if (opts.some((o) => o.type === 'toggle')) return true;
  return opts.some((o) => o.type === 'effort' && Array.isArray(o.values) && o.values.includes('none'));
};

describe('ADR-0035 §3f — models.dev block is verbatim, internal ladder is wider', () => {
  it('round-trips every declared reasoning_options shape verbatim (normalizer keeps it)', () => {
    const shapes = [
      [{ type: 'effort', values: ['low', 'medium', 'high'] }],
      [{ type: 'effort', values: ['none', 'low', 'high', 'max'] }],
      [{ type: 'toggle' }],
      [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
      [{ type: 'budget_tokens', min: 1024 }],
      [{ type: 'budget_tokens', min: 0, max: 24576 }],
      [{ type: 'budget_tokens' }],
      [{ type: 'toggle' }, { type: 'budget_tokens', min: 0, max: 24576 }],
      [],
    ];
    const raw = {
      p: {
        name: 'P',
        models: Object.fromEntries(shapes.map((s, i) => [`m${i}`, { reasoning: true, reasoning_options: s }])),
      },
    };
    const [prov] = normalizeModelsDev(raw);
    shapes.forEach((s, i) => {
      const m = prov.models.find((x) => x.id === `m${i}`) as CatalogModel;
      // The normalizer keeps the array verbatim (`[]` included, §3a).
      assert.deepEqual(m.reasoningOptions, s, `shape ${i} must survive normalization`);
      // …and the published block republishes it verbatim (no always-think strip
      // fires: none of these rows declares an effort table WITHOUT none).
      assert.deepEqual(modelsDevBlock(m).reasoning_options, s, `shape ${i} must round-trip through the block`);
    });
  });

  it('a bare toggle: block says "off available", internal ladder is [] but a none ask still serves none', () => {
    const m = { id: 'x', reasoning: true, reasoningOptions: [{ type: 'toggle' }] } as CatalogModel;
    // Block: a consumer infers off exists (toggle).
    assert.equal(blockOffersOff(modelsDevBlock(m)), true);
    // Internal ladder: no LEVELS (the bare toggle is the honest no-level shape)…
    assert.deepEqual(effortLadderFor(m, true), []);
    // …but catalogDisableable is TRUE, so the model is NOT always-think: a `none`
    // ask is served, not omitted. The two representations agree on "off exists".
    assert.equal(catalogDisableable(m), true);
  });

  it('a budget with no min, OR min 0: block cannot spell none, but routing offers it (off is legal)', () => {
    // models.dev has no field to say "budget 0 is legal" — a block reader sees a
    // budget window and infers no `none`. Routing reads `min` and offers off.
    for (const opts of [[{ type: 'budget_tokens' }], [{ type: 'budget_tokens', min: 0 }]]) {
      const m = { id: 'x', reasoning: true, reasoningOptions: opts } as CatalogModel;
      assert.equal(blockOffersOff(modelsDevBlock(m)), false, `block cannot spell none for ${JSON.stringify(opts)}`);
      assert.equal(catalogDisableable(m), true, 'absent/zero min ⇒ zero budget legal ⇒ off exists');
      assert.equal(effortLadderFor(m, true)![0], 'none');
    }
    // Same shape with an explicit effort table: the table spells none, so the
    // block DOES express it — that is the agree case, not a divergence.
    const spelled = { id: 'y', reasoning: true, reasoningOptions: [{ type: 'budget_tokens', min: 0 }, { type: 'effort', values: ['none', 'low'] }] } as CatalogModel;
    assert.equal(blockOffersOff(modelsDevBlock(spelled)), true);
    assert.equal(catalogDisableable(spelled), true);
  });

  it('the two shapes are the ONLY divergence classes; every other shape agrees on "off"', () => {
    const agree: CatalogModel[] = [
      { id: 'a', reasoning: true, reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'high'] }] } as CatalogModel,
      { id: 'b', reasoning: true, reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }] } as CatalogModel, // always-think
      { id: 'c', reasoning: true, reasoningOptions: [{ type: 'budget_tokens', min: 128 }] } as CatalogModel, // always-think
      { id: 'e', reasoning: true, reasoningOptions: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high'] }] } as CatalogModel,
      { id: 'f', reasoning: true, reasoningOptions: [{ type: 'toggle' }, { type: 'budget_tokens', min: 512, max: 24576 }] } as CatalogModel,
      { id: 'g', reasoning: true, reasoningOptions: [] } as CatalogModel, // always-on, no off
    ];
    for (const m of agree) {
      const blockInfersOff = blockOffersOff(modelsDevBlock(m));
      const routingOffersOff = catalogDisableable(m) === true;
      assert.equal(blockInfersOff, routingOffersOff, `${m.id}: block and routing must agree on "off"`);
      // and an always-think row never advertises `none` in either representation
      if (catalogDisableable(m) === false) {
        const lad = effortLadderFor(m, true) ?? [];
        assert.ok(!lad.includes('none'));
        const opts = (modelsDevBlock(m).reasoning_options ?? []) as { type: string; values?: string[] }[];
        assert.ok(!opts.some((o) => o.type === 'toggle' || (o.values ?? []).includes('none')));
      }
    }
  });
});
