import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../helpers/sandbox-home.js';
import { bootServer, makeConfig } from '../helpers/systemone-seam.js';
import type { ModelRegistration } from '../../src/config/types.js';

/**
 * `GET /api/admin/decider/resolve` is the console's ONLY view of what a decider
 * name actually expands to. Two contracts live here and neither is visible from
 * the unit-level cascade test:
 *   1. the payload names the WHOLE ordered chain, not just a head — a combo or a
 *      tier alias must never render as a single blind choice;
 *   2. the probe costs NOTHING. Its own comment promised a free resolution while
 *      `pickComboLeader` quietly consumed one rotation slot per call, so a
 *      `*_round_robin` combo lost a serving turn of its own traffic to every
 *      console refresh. A round-robin combo is therefore the only config that can
 *      distinguish the two reads, and it is what this test boots.
 */

const model = (id: string): ModelRegistration =>
  ({ id, provider: id.split('/')[0], upstreamModel: id, tier: 'plus', priority: 1 }) as unknown as ModelRegistration;

const bootWithCombo = (selection: string) => {
  const config = makeConfig([], [model('p/c'), model('p/a'), model('p/b')]);
  // Config order is deliberately NOT alphabetical: a sorted answer would hide a
  // re-ordering behind the rotation cursor.
  config.combos = [{ id: 'decide', selection, models: ['p/c', 'p/a', 'p/b'] }];
  return bootServer(config);
};

describe('GET /api/admin/decider/resolve — the chain behind a decider name', () => {
  it('reports the whole combo chain in config order without advancing its rotation cursor', async () => {
    const { app } = bootWithCombo('round_robin');
    try {
      const heads: string[] = [];
      for (let call = 0; call < 5; call++) {
        const res = await app.inject({ method: 'GET', url: '/api/admin/decider/resolve?model=decide' });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.equal(body.model, 'decide');
        assert.deepEqual(body.candidates.map((c: { id: string }) => c.id), ['p/c', 'p/a', 'p/b']);
        // The probe is a read: the same head every time, however often it runs.
        heads.push(body.resolved);
      }
      assert.deepEqual([...new Set(heads)], ['p/c']);
    } finally {
      await app.close();
    }
  });

  it('answers a registered id with a one-entry chain and an unknown name with a refusal', async () => {
    const { app } = bootWithCombo('priority');
    try {
      const direct = await app.inject({ method: 'GET', url: '/api/admin/decider/resolve?model=p/a' });
      assert.equal(direct.statusCode, 200);
      assert.deepEqual(direct.json().candidates, [{ id: 'p/a', available: true }]);
      assert.equal(direct.json().resolved, 'p/a');

      const unknown = await app.inject({ method: 'GET', url: '/api/admin/decider/resolve?model=p/ghost' });
      assert.equal(unknown.statusCode, 404);
      assert.equal(unknown.json().success, false);

      const blank = await app.inject({ method: 'GET', url: '/api/admin/decider/resolve?model=' });
      assert.equal(blank.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});
