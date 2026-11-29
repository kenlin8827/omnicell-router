import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../helpers/sandbox-home.js';
import { getConfigPath } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import type { ComboConfig, ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * GET /api/admin/combos is the console's ONLY read path for combo member
 * state, and a member's `effortMap` is per-model (ADR-0003). The projection
 * must carry each ref's OWN table, normalize a bare-string member to
 * {id, weight: 1, no table}, and keep unregistered members visible
 * (`registered: false`) instead of hiding them. Break any of the three and a
 * table persisted through the write path becomes invisible here — the next
 * console save would round-trip the member back without it.
 */

const model = (id: string): ModelRegistration =>
  ({
    id,
    provider: 'p',
    upstreamModel: id,
    tier: 'lite',
    priority: 1,
    pricing: { input: 1, output: 2, cacheRead: 0.1 },
  }) as unknown as ModelRegistration;

const combos: ComboConfig[] = [
  {
    id: 'mix',
    selection: 'priority',
    models: [
      'p/a',
      { id: 'p/b', weight: 2, effortMap: { none: 'high', max: 'medium' } },
      { id: 'p/ghost', effortMap: { low: 'max' } },
    ],
  },
];

const config = {
  port: 3000,
  host: '127.0.0.1',
  fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
  circuitBreaker: { enabled: false },
  models: [model('p/a'), model('p/b')],
  combos,
} as unknown as RouterConfig;

describe('GET /api/admin/combos — per-member effortMap projection', () => {
  it("emits each member ref's own table and normalizes bare strings", async () => {
    // The read path projects `loadConfig().combos`, so seed the sandbox file
    // the way a console save would have written it.
    fs.writeFileSync(
      getConfigPath(),
      currentYaml(
        'client:\n' +
          '  port: 3000\n' +
          '  host: 127.0.0.1\n' +
          '  apiKeys: []\n' +
          'routing:\n' +
          '  combos:\n' +
          '    - id: mix\n' +
          '      selection: priority\n' +
          '      models:\n' +
          '        - p/a\n' +
          '        - { id: p/b, weight: 2, effortMap: { none: high, max: medium } }\n' +
          '        - { id: p/ghost, effortMap: { low: max } }\n'
      ),
      'utf8'
    );
    const { app } = createServer(config, true);

    const res = await app.inject({ method: 'GET', url: '/api/admin/combos' });
    assert.equal(res.statusCode, 200);

    const combo = res.json().combos.find((c: { id: string }) => c.id === 'mix');
    assert.ok(combo, 'combo mix missing from GET payload');
    const [bare, weighted, ghost] = combo.members;

    // Bare string member → default weight, no table (JSON drops the undefined key).
    assert.equal(bare.id, 'p/a');
    assert.equal(bare.weight, 1);
    assert.equal(bare.effortMap, undefined);
    assert.equal(bare.registered, true);

    // An object ref keeps its OWN table — never a combo-level one.
    assert.equal(weighted.id, 'p/b');
    assert.equal(weighted.weight, 2);
    assert.deepEqual(weighted.effortMap, { none: 'high', max: 'medium' });
    assert.equal(weighted.registered, true);

    // Unregistered members stay visible (the console flags them) and keep their table.
    assert.equal(ghost.id, 'p/ghost');
    assert.equal(ghost.registered, false);
    assert.deepEqual(ghost.effortMap, { low: 'max' });
  });
});
