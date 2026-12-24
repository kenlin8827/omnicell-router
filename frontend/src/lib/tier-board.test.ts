import { describe, expect, it } from 'vitest';
import {
  adjacentDiff,
  matrixRows,
  previousTier,
  physicalModelIds,
  unpooledIds,
} from './tier-board';

const pools = {
  lite: { pool: [{ id: 'a/one' }, { id: 'a/two' }, { id: 'a/three' }] },
  plus: { pool: [{ id: 'a/two' }, { id: 'a/three' }] },
  pro: { pool: [{ id: 'a/three' }] },
  ultra: { pool: [{ id: 'a/three' }] },
};

describe('tier-board membership map', () => {
  it('records every live rung a model sits in, with its chain rank', () => {
    const rows = matrixRows(['a/three', 'a/one', 'a/orphan'], pools);
    expect(rows.map((r) => r.id)).toEqual(['a/one', 'a/orphan', 'a/three']);
    expect(rows[0]).toMatchObject({ ranks: { lite: 1 }, tiers: ['lite'] });
    expect(rows[1]).toMatchObject({ ranks: {}, tiers: [] });
    expect(rows[2]).toMatchObject({
      ranks: { lite: 3, plus: 2, pro: 1, ultra: 1 },
      tiers: ['lite', 'plus', 'pro', 'ultra'],
    });
  });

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

  it('lists unpooled registered models and ignores the global exclude list', () => {
    expect(unpooledIds(['a/one', 'a/orphan', 'a/banned'], pools, ['a/banned'])).toEqual(['a/orphan']);
  });

  it('keeps only registered physical models in the matrix universe', () => {
    expect(
      physicalModelIds([
        { id: 'auto', kind: 'auto', owned_by: 'omnicell-router' },
        { id: 'plus', kind: 'tier', owned_by: 'omnicell-router' },
        { id: 'fast', kind: 'combo', owned_by: 'omnicell-router' },
        { id: 'a/one', kind: 'model', owned_by: 'a' },
        { id: 'a/one-high', kind: 'variant', owned_by: 'a' },
      ]),
    ).toEqual(['a/one']);
  });
});
