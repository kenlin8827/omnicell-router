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
});
