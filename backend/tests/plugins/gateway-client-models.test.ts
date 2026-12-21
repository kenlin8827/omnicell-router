import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitGateways,
  getGatewayClientModels,
  removeGateway,
  stageGateway,
} from '../../src/plugins/gateways.js';
import type { ClientGatewayPlugin } from '../../src/plugins/types.js';

function stubGateway(clientModels?: ClientGatewayPlugin['clientModels']): ClientGatewayPlugin {
  return {
    hosts: ['example.invalid'],
    match: () => false,
    handle: async () => {},
    ...(clientModels ? { clientModels } : {}),
  };
}

describe('getGatewayClientModels', () => {
  const registered: string[] = [];

  afterEach(() => {
    for (const id of registered) removeGateway(id);
    registered.length = 0;
  });

  const mount = (id: string, gw: ClientGatewayPlugin): void => {
    registered.push(id);
    stageGateway(id, gw);
    commitGateways();
  };

  it('returns [] for an unknown gateway or one that omits clientModels()', async () => {
    assert.deepEqual(await getGatewayClientModels('missing-gw'), []);
    mount('no-hook-gw', stubGateway());
    assert.deepEqual(await getGatewayClientModels('no-hook-gw'), []);
  });

  it('normalizes string and object entries, deduplicates by id, and strips redundant labels', async () => {
    mount(
      'norm-gw',
      stubGateway(() => [
        '  gpt-a  ',
        '',
        { id: 'normal', label: 'Normal' },
        { id: 'same-label', label: 'same-label' },
        { id: 'gpt-a', label: 'GPT A' },
        { id: '   ' },
        null as unknown as string,
      ])
    );

    assert.deepEqual(await getGatewayClientModels('norm-gw'), [
      { id: 'gpt-a', label: 'GPT A' },
      { id: 'normal', label: 'Normal' },
      { id: 'same-label' },
    ]);
  });

  it('supports async clientModels() and swallows thrown errors', async () => {
    mount(
      'async-gw',
      stubGateway(async () => [{ id: 'm1', label: 'Model 1' }])
    );
    assert.deepEqual(await getGatewayClientModels('async-gw'), [{ id: 'm1', label: 'Model 1' }]);

    mount(
      'boom-gw',
      stubGateway(() => {
        throw new Error('boom');
      })
    );
    assert.deepEqual(await getGatewayClientModels('boom-gw'), []);
  });

  it('carries a `preset` mark through, and lets an observed twin replace it in full', async () => {
    mount(
      'preset-gw',
      stubGateway(() => [
        { id: 'gemini-*-neon-*', label: 'Gemini Neon', preset: true, target: 'ultra' },
        { id: 'seen', label: 'Seen', target: 'lite' },
        { id: 'not-boolean', label: 'Not boolean', preset: 'yes' as unknown as boolean },
      ]),
    );
    // Only a literal `true` is carried; an unmarked entry never gains the key.
    // A `target` suggestion rides only on a preset row (trimmed).
    assert.deepEqual(await getGatewayClientModels('preset-gw'), [
      { id: 'gemini-*-neon-*', label: 'Gemini Neon', preset: true, target: 'ultra' },
      { id: 'seen', label: 'Seen' },
      { id: 'not-boolean', label: 'Not boolean' },
    ]);

    // What the client reported outranks what the plugin shipped, in FULL,
    // whichever order they arrive in: the client's own label wins (c), and a
    // labelless observation drops the shipped label instead of keeping it (b).
    // A late preset adds nothing to an entry the client already reported (d).
    // A missing label is still filled from a later duplicate of the SAME kind
    // (a, e).
    mount(
      'twin-gw',
      stubGateway(() => [
        { id: 'a', preset: true },
        { id: 'a', label: 'Observed' },
        { id: 'b', label: 'Shipped label', preset: true, target: 'lite' },
        'b',
        { id: 'c', label: 'Shipped label', preset: true },
        { id: 'c', label: 'Real' },
        { id: 'd' },
        { id: 'd', label: 'Late preset', preset: true },
        { id: 'e', label: 'Same kind' },
        { id: 'e', label: 'Later duplicate' },
      ]),
    );
    assert.deepEqual(await getGatewayClientModels('twin-gw'), [
      { id: 'a', label: 'Observed' },
      { id: 'b' },
      { id: 'c', label: 'Real' },
      { id: 'd' },
      { id: 'e', label: 'Same kind' },
    ]);
  });
});
