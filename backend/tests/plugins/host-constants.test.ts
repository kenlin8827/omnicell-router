import { describe, expect, it } from 'bun:test';
import { buildHostSdkForTests } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { DEFAULT_PROVIDER_TIMEOUT_MS, DEFAULT_STREAM_TIMEOUT_MS } from '../../src/config/defaults.js';

/**
 * A model-service plugin wire enforces `host.constants.providerTimeoutMs` as a
 * per-STEP wall clock with NO progress renewal (qoder-cli-models runs one
 * `withTimeout(step, timeoutMs)` over a whole completion/stream). It must
 * therefore clear the largest legitimate step, and the buffered path's 30 min
 * does not: a healthy long tool loop trips it, and the resulting 504 cools the
 * whole tier ("Every model on tier 'plus' is cooling down").
 *
 * The plugin host reuses the STREAMED cap instead. This test pins that choice
 * so a revert to `DEFAULT_PROVIDER_TIMEOUT_MS` fails loudly here rather than in
 * an operator's log.
 */

const host = () =>
  buildHostSdkForTests(
    {
      id: 'constants-fixture',
      name: 'constants-fixture',
      version: '0.0.0',
      apiVersion: SUPPORTED_PLUGIN_API,
      type: 'model-service',
      parts: ['model-service'],
      wires: ['systemone'],
    } as never,
    '/tmp',
  );

describe('plugin host constants', () => {
  it('hands the plugin the streamed cap, not the buffered one', () => {
    expect(host().constants.providerTimeoutMs).toBe(DEFAULT_STREAM_TIMEOUT_MS);
    expect(host().constants.providerTimeoutMs).toBeGreaterThan(DEFAULT_PROVIDER_TIMEOUT_MS);
  });
});
