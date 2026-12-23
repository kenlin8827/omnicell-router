import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelsDev } from '../../src/opencode/catalog/sources/models-dev.js';
import { liftRetiredSourceTags } from '../../src/opencode/catalog/sources/registry.js';
import { isCustomProvider } from '../../src/opencode/catalog/repository.js';
import { BUILTIN_SOURCE_ID } from '../../src/config/types.js';
import { effortLadderFor } from '../../src/providers/boot-direct.js';
import { modelsDevBlock } from '../../src/providers/virtual-meta.js';
import { catalogDisableable } from '../../src/opencode/catalog/reasoning-declaration.js';
import { EFFORT_LADDER, EFFORT_TO_BUDGET, matchEffortToSupport } from '../../src/types/router.js';
import type { CatalogModel } from '../../src/opencode/catalog/types.js';

/**
 * The retired-baseline-tag invariants of ADR-0010's models.dev amendment, pinned
 * WITHOUT the filesystem: the lift happens at the ONE payload read boundary
 * (`sources/registry.ts:liftRetiredSourceTags`, keyed on the same
 * `RETIRED_BASELINE_ROWS` list as the config-row alias), so no consumer — the custom
 * badge, the auto-pull mode, the create guard's coverage predicate — ever names a
 * retired spelling, and the union type can therefore omit it entirely.
 */
describe('retired baseline tags', () => {
  it('lifts every retired spelling on both axes', () => {
    for (const retired of ['builtin', 'opencode']) {
      const lifted = liftRetiredSourceTags({
        providers: [{ id: 'anthropic', sources: [retired], models: [{ id: 'claude-x', source: retired }] }],
        models: [{ id: 'orphan', source: retired }],
      } as never);
      assert.deepEqual(lifted.providers![0].sources, [BUILTIN_SOURCE_ID]);
      assert.equal(lifted.providers![0].models![0].source, BUILTIN_SOURCE_ID);
      assert.equal(lifted.models![0].source, BUILTIN_SOURCE_ID);
      // The badge rule follows from the lift: a replayed baseline record is covered.
      assert.equal(isCustomProvider(lifted.providers![0]), false);
    }
  });

  it('lifts bytes-identically, so content identity does not move', () => {
    // The repository hashes JSON.stringify(parsed) as a source's content digest. If the
    // lift reordered keys, added a field, or otherwise changed the BYTES of a replayed
    // payload, every boot would see a "new" digest and re-aggregate + rewrite a multi-MB
    // store for data nobody changed.
    const retired = {
      providers: [{ id: 'a', sources: ['builtin'], models: [{ id: 'm', source: 'builtin' }] }],
      models: [{ id: 'n', source: 'builtin' }],
    };
    const canonical = {
      providers: [{ id: 'a', sources: [BUILTIN_SOURCE_ID], models: [{ id: 'm', source: BUILTIN_SOURCE_ID }] }],
      models: [{ id: 'n', source: BUILTIN_SOURCE_ID }],
    };
    assert.equal(JSON.stringify(liftRetiredSourceTags(retired as never)), JSON.stringify(canonical));
  });

  it('returns a canonical payload by identity', () => {
    // The baseline books 300+ providers. Rewriting them on every pass to change nothing
    // would move the content digest, re-aggregate, and rewrite a multi-MB store daily.
    const canonical = { providers: [{ id: 'x', sources: [BUILTIN_SOURCE_ID], models: [] }] };
    assert.equal(liftRetiredSourceTags(canonical as never), canonical);
  });

  it('never lifts an operator row into the baseline', () => {
    // Only the retired BASELINE spellings are lifted. A user row — even one NAMED after a
    // retired baseline but pointed at its own url — is a mirror, not the curated catalog,
    // and must stay badged custom.
    const mirror = { providers: [{ id: 'x', sources: ['corp-mirror'], models: [] }] };
    assert.deepEqual(liftRetiredSourceTags(mirror as never).providers![0].sources, ['corp-mirror']);
    assert.equal(isCustomProvider({ sources: ['corp-mirror'] }), true);
  });
});

/**
 * ADR-0035 §3a–3f invariants, pinned WITHOUT the network. Every shape class that
 * occurred in the live catalog is represented here, so the production gate
 * (which runs the same invariants over the real 7,797 rows) can never silently
 * regress: a rule change that breaks one of these fails on this fixture set.
 *
 * The matrix below is the fixture; the assertions are the law.
 */
type Shape = { label: string; opts: unknown[] };
const SHAPES: Shape[] = [
  { label: 'always-on []', opts: [] },
  { label: 'toggle only', opts: [{ type: 'toggle' }] },
  { label: 'table with none', opts: [{ type: 'effort', values: ['none', 'low', 'high'] }] },
  { label: 'table without none', opts: [{ type: 'effort', values: ['low', 'high', 'max'] }] },
  { label: 'toggle + table(no none)', opts: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }] },
  { label: 'toggle + table(with none)', opts: [{ type: 'toggle' }, { type: 'effort', values: ['none', 'low', 'high'] }] },
  { label: 'budget only, min>0', opts: [{ type: 'budget_tokens', min: 1024 }] },
  { label: 'budget only, min=128,max=32768', opts: [{ type: 'budget_tokens', min: 128, max: 32768 }] },
  { label: 'budget only, min 0', opts: [{ type: 'budget_tokens', min: 0 }] },
  { label: 'budget only, no min', opts: [{ type: 'budget_tokens' }] },
  { label: 'toggle + budget min 0', opts: [{ type: 'toggle' }, { type: 'budget_tokens', min: 0, max: 24576 }] },
  { label: 'toggle + budget min 1', opts: [{ type: 'toggle' }, { type: 'budget_tokens', min: 1, max: 262144 }] },
  { label: 'table(with none) + budget min 1', opts: [{ type: 'effort', values: ['none', 'low', 'high', 'xhigh'] }, { type: 'budget_tokens', min: 1, max: 262144 }] },
  { label: 'table(no none) + budget max 63999', opts: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }, { type: 'budget_tokens', min: 1024, max: 63999 }] },
  { label: 'table(no none) + budget min 65536', opts: [{ type: 'effort', values: ['low', 'medium', 'high'] }, { type: 'budget_tokens', min: 65536 }] },
];

const asModel = (opts: unknown[], i: number): CatalogModel =>
  ({ id: `m${i}`, reasoning: true, reasoningOptions: opts } as CatalogModel);

describe('ADR-0035 §3a–3f invariant matrix (no network)', () => {
  const built = SHAPES.map((s, i) => ({ ...s, model: asModel(s.opts, i) }));

  it('every ladder is a strictly ascending subset of EFFORT_LADDER', () => {
    for (const { label, model } of built) {
      const arr = effortLadderFor(model, true) ?? [];
      for (let i = 0; i < arr.length; i++) {
        assert.ok(EFFORT_LADDER.includes(arr[i] as never), `${label}: bogus rung ${arr[i]}`);
        if (i > 0) {
          assert.ok(
            EFFORT_LADDER.indexOf(arr[i] as never) > EFFORT_LADDER.indexOf(arr[i - 1] as never),
            `${label}: not strictly ascending [${arr.join(',')}]`
          );
        }
      }
    }
  });

  it('an always-on row ([]) advertises NO levels', () => {
    const m = built.find((b) => b.label === 'always-on []')!.model;
    assert.deepEqual(effortLadderFor(m, true), []);
  });

  it('an always-think model never advertises none and a none-ask lands on a declared rung', () => {
    for (const { label, model } of built) {
      const d = model.reasoningDisableable ?? catalogDisableable(model);
      if (d !== false) continue;
      const arr = effortLadderFor(model, true) ?? [];
      assert.ok(!arr.includes('none'), `${label}: always-think advertised none`);
      const served = matchEffortToSupport('none', arr, true);
      assert.notEqual(served, 'none', `${label}: none-ask returned none`);
      assert.ok(arr.includes(served), `${label}: none-ask served '${served}' outside the declared ladder`);
    }
  });

  it('a budget-only row with min>0 forbids none and every rung fits [min, max]', () => {
    for (const { label, model } of built) {
      const opts = model.reasoningOptions ?? [];
      const budget = opts.find((o: any) => o.type === 'budget_tokens') as any;
      const hasTable = opts.some((o: any) => o.type === 'effort');
      const hasToggle = opts.some((o: any) => o.type === 'toggle');
      if (!budget || hasTable) continue;
      const arr = effortLadderFor(model, true) ?? [];
      if (budget.min > 0 && !hasToggle) assert.ok(!arr.includes('none'), `${label}: budget-only min>0 advertised none`);
      for (const e of arr) {
        if (e === 'none') continue;
        if (budget.min > 0) assert.ok(EFFORT_TO_BUDGET[e] >= budget.min, `${label}: ${e} below min ${budget.min}`);
        if (typeof budget.max === 'number') assert.ok(EFFORT_TO_BUDGET[e] <= budget.max, `${label}: ${e} above max ${budget.max}`);
      }
    }
  });

  it('a rung above a declared budget max is trimmed on every shape', () => {
    for (const { label, model } of built) {
      const budget = (model.reasoningOptions ?? []).find((o: any) => o.type === 'budget_tokens') as any;
      if (!budget || typeof budget.max !== 'number') continue;
      const arr = effortLadderFor(model, true) ?? [];
      for (const e of arr) {
        if (e === 'none') continue;
        assert.ok(EFFORT_TO_BUDGET[e] <= budget.max, `${label}: ${e} (${EFFORT_TO_BUDGET[e]}) above max ${budget.max}`);
      }
    }
  });

  it('the published block never asserts off on an always-think model', () => {
    for (const { label, model } of built) {
      if ((model.reasoningDisableable ?? catalogDisableable(model)) !== false) continue;
      const bo = (modelsDevBlock(model).reasoning_options ?? []) as any[];
      const assertsOff = bo.some((o) => o.type === 'toggle' || (o.type === 'effort' && o.values?.includes('none')));
      assert.ok(!assertsOff, `${label}: published block asserts off on an always-think model`);
    }
  });

  it('the normalizer preserves every shape verbatim ([] included)', () => {
    const raw = {
      p: {
        name: 'P',
        models: Object.fromEntries(SHAPES.map((s, i) => [`m${i}`, { reasoning: true, reasoning_options: s.opts }])),
      },
    };
    const [prov] = normalizeModelsDev(raw);
    SHAPES.forEach((s, i) => {
      const m = prov.models.find((x) => x.id === `m${i}`)!;
      assert.deepEqual(m.reasoningOptions ?? [], s.opts, `shape '${s.label}' must survive normalization`);
    });
  });
});
