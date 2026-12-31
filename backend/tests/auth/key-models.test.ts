import '../helpers/sandbox-home.js';
import { describe, it, expect } from 'bun:test';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { loadConfig } from '../../src/config/index.js';
import { allowedFollowLists, buildKeyModelsView } from '../../src/auth/key-models.js';
import { createApiKey, deleteApiKey, listApiKeys } from '../../src/auth/api-keys.js';

describe('buildKeyModelsView', () => {
  it('returns error for an unknown key id', () => {
    const registry = new ProviderRegistry(loadConfig(), false);
    const view = buildKeyModelsView('no-such-key', registry);
    expect(view.status).toBe('error');
  });

  it('returns ok view with virtual rows for a real key', () => {
    const created = createApiKey({ name: 'key-models-test' });
    expect(created.success).toBe(true);
    const id = created.data!.id;
    try {
      const registry = new ProviderRegistry(loadConfig(), false);
      const view = buildKeyModelsView(id, registry);
      expect(view.status).toBe('ok');
      if (view.status !== 'ok') return;
      expect(view.models.some((m) => m.id === 'auto' && m.virtual)).toBe(true);
      const lists = allowedFollowLists(view);
      expect(Array.isArray(lists.extraModels)).toBe(true);
      expect(Array.isArray(lists.virtualModels)).toBe(true);
    } finally {
      deleteApiKey(id);
      expect(listApiKeys(false).find((k) => k.id === id)).toBeUndefined();
    }
  });

  it('allows a combo only when live members resolve and the key policy admits every member', () => {
    const created = createApiKey({
      name: 'key-combo-test',
      modelAccess: { mode: 'allow', models: ['m1'] },
    });
    expect(created.success).toBe(true);
    const id = created.data!.id;
    try {
      const fakeRegistry = {
        getAllModels: () => [{ id: 'm1', provider: 'p', tier: 'lite' }],
        tiersOf: () => ['lite'],
        getCombos: () => [
          { id: 'live-combo' },
          { id: 'mixed-combo' },
          { id: 'dead-combo' },
        ],
        resolveCombo: (comboId: string) => {
          if (comboId === 'live-combo') return [{ id: 'm1', provider: 'p', tier: 'lite' }];
          if (comboId === 'mixed-combo') {
            return [
              { id: 'm1', provider: 'p', tier: 'lite' },
              { id: 'm2', provider: 'p', tier: 'lite' },
            ];
          }
          return [];
        },
        getVariantExposures: () => [],
      } as unknown as ProviderRegistry;
      const view = buildKeyModelsView(id, fakeRegistry);
      expect(view.status).toBe('ok');
      if (view.status !== 'ok') return;
      const allowedOf = (comboId: string) =>
        view.models.find((m) => m.id === comboId)?.allowed;
      expect(allowedOf('live-combo')).toBe(true);
      expect(allowedOf('mixed-combo')).toBe(false);
      expect(allowedOf('dead-combo')).toBe(false);
    } finally {
      deleteApiKey(id);
    }
  });
});
