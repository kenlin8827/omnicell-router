import { describe, expect, it } from 'vitest';
import { mergeScopedModels } from './gateway-models';

const CATALOG = [
  { id: 'auto', owned_by: 'omnicell-router', kind: 'auto', name: 'Auto' },
  { id: 'acme/qwen3-32b', owned_by: 'acme', kind: 'model', name: 'Qwen3 32B' },
  { id: 'acme/qwen3-vl', owned_by: 'acme', kind: 'variant', name: 'Qwen3 VL' },
];

describe('mergeScopedModels', () => {
  it('keeps only the scoped membership and fills display metadata from the catalog', () => {
    const rows = mergeScopedModels([{ id: 'acme/qwen3-32b' }], CATALOG);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'acme/qwen3-32b',
      name: 'Qwen3 32B',
      kind: 'model',
      // The client list omitted owned_by; the catalog owner fills it.
      owned_by: 'acme',
    });
  });

  it('prefers the scoped owner and keeps a scoped id absent from the catalog', () => {
    const rows = mergeScopedModels(
      [{ id: 'acme/qwen3-32b', owned_by: 'local' }, { id: 'gone/x' }],
      CATALOG,
    );
    expect(rows.find((r) => r.id === 'acme/qwen3-32b')?.owned_by).toBe('local');
    expect(rows.find((r) => r.id === 'gone/x')).toEqual({ id: 'gone/x', owned_by: undefined });
  });
});
