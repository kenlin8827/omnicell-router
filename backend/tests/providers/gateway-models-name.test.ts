import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { writeProviderDefs } from '../../src/opencode/provider-defs.js';
import type { RouterConfig } from '../../src/config/types.js';

/**
 * Console picker labels: `/api/admin/gateway-models` must expose each row's
 * def-provided human name, because every model dropdown reads it to show
 * `GLM-5.4` over `gmodel` instead of the raw provider handle.
 *
 * Three contracts pinned here:
 *   - a def name rides the REGISTERED row verbatim (the console decides whether
 *     it is worth a second line; the read path never judges that);
 *   - a VARIANT sibling carries its base def's name (a variant is the base model
 *     plus a pinned effort, so its own "name" is the base's);
 *   - a model with NO def name adds NO `name` key — a synthesized label would be
 *     indistinguishable from an operator-declared one.
 */
describe('GET /api/admin/gateway-models carries the def human name', () => {
  const base = loadConfig();
  const pricing = { input: 0, output: 0, cacheRead: 0 };
  const config: RouterConfig = {
    ...base,
    host: '127.0.0.1', // loopback: webAuth forced gate stays off
    webAuth: { enabled: false },
    apiKeys: [],
    models: [
      {
        // Registered ids mirror boot-direct's `${provider}/${defsKey}` form:
        // the defs book is the model universe, so the row id's suffix IS the
        // defs key the name is read from.
        id: 'nlab/gmodel',
        provider: 'nlab',
        upstreamModel: 'gmodel',
        tier: 'plus',
        pricing,
        wire: 'openai-chat',
        // Variants materialize sibling ids (`gmodel-strong`) from this list.
        variants: [{ id: 'strong', reasoningEffort: 'high' }],
      },
      { id: 'nlab/dmodel', provider: 'nlab', upstreamModel: 'dmodel', tier: 'plus', pricing, wire: 'openai-chat' },
    ],
  };

  // The defs book is the single name truth (ADR-0010), so seed it the way the
  // operator (or a catalog pull) would: one named model, one nameless.
  writeProviderDefs({
    nlab: {
      name: 'N Lab',
      protocols: ['openai-chat'],
      settings: { baseURL: 'https://nlab.invalid/v1' },
      models: {
        gmodel: { name: 'GLM-5.4' },
        dmodel: {},
      },
    },
  });
  const { app } = createServer(config, true);

  it('reports the def name on registered and variant rows, and omits it when absent', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/gateway-models' });
    assert.strictEqual(res.statusCode, 200);
    const body = res.json() as { models: Record<string, unknown>[] };
    const row = (id: string) => body.models.find((m) => m.id === id);

    assert.strictEqual(row('nlab/gmodel')?.name, 'GLM-5.4', 'the def label is the row label');
    assert.strictEqual(row('nlab/gmodel-strong')?.name, 'GLM-5.4', 'a variant carries its base label');
    assert.ok(!('name' in (row('nlab/dmodel') ?? {})), 'a nameless def adds no name key');
    assert.ok(!('name' in (row('auto') ?? {})), 'virtual rows have no def to name them');
  });
});
