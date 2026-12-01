import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildGatewayHostSdk } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { setGatewayChatServices, type GatewayChatServices } from '../../src/surfaces/gateway-chat.js';
import { writePluginConfig } from '../../src/plugins/config.js';
import type { PluginManifest } from '../../src/plugins/types.js';

/**
 * Gateway binding is the ONLY identity (ADR-0008 §3 / ADR-0017).
 *
 * Proxy admission carries no identity any more, so there is nothing to prefer
 * over the plugin's bound key and no strict mode to consult. Two cases are the
 * whole rule: a bound key is used; no bound key means the OCR turn is refused
 * (gateway-chat answers 401 — it receives an empty key id).
 */

/** Only `id` and `configSchema` are read by the chat seam. */
const MANIFEST = {
  id: 'cursor-gateway',
  name: 'Cursor Gateway',
  version: '0.0.0-test',
  apiVersion: SUPPORTED_PLUGIN_API,
  type: 'client-gateway',
  configSchema: [{ key: 'accountKeyId', type: 'string', default: '' }],
} as unknown as PluginManifest;

const seen: Array<string | undefined> = [];

function installServices(): void {
  const services: GatewayChatServices = {
    catalog: () => ({ virtualModels: [], models: [] }),
    run: async (_body, _sink, _signal, opts) => {
      seen.push(opts?.keyId);
    },
  };
  setGatewayChatServices(services);
}

describe('gateway binding: the bound key is the only identity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gw-binding-'));

  after(() => {
    setGatewayChatServices(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a bound key is used as the turn identity', async () => {
    writePluginConfig(MANIFEST.id, MANIFEST.configSchema, { accountKeyId: 'key-bound' });
    installServices();
    const sdk = buildGatewayHostSdk(MANIFEST, dir);
    await sdk.chat({}, {} as never, undefined);
    assert.equal(seen.at(-1), 'key-bound');
  });

  it('with no bound key the turn carries an empty key id — gateway-chat answers 401', async () => {
    writePluginConfig(MANIFEST.id, MANIFEST.configSchema, { accountKeyId: '' });
    installServices();
    const sdk = buildGatewayHostSdk(MANIFEST, dir);
    await sdk.chat({}, {} as never, undefined);
    assert.equal(seen.at(-1), '');
  });
});
