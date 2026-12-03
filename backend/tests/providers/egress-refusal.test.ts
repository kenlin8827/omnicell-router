/**
 * The provider axle refuses instead of dialing direct (the leak this file pins).
 *
 * The host axle already answers 502 for "routed through the proxy, but no usable
 * endpoint". The provider axle used to collapse the same verdict into
 * `undefined` → a plain `fetch()`, silently putting the operator's real address
 * on traffic they explicitly asked to route through their proxy. These tests
 * assert on NETWORK EFFECT (a spy on the global fetch), never on the verdict
 * alone: a verdict that says `no-endpoint` while still dialing would pass a
 * value-only assertion and fail the user.
 */
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  initProxyConfig,
  proxiedFetch,
  resolveEgress,
  OUTBOUND_REFUSED_MESSAGE,
} from '../../src/utils/proxy.js';
import type { ProxyConfig } from '../../src/config/types.js';

const realFetch = globalThis.fetch;
let calls: Array<{ mode: 'direct' | 'proxy'; url: string; proxy?: string }> = [];

globalThis.fetch = (async (input: any, init?: any) => {
  calls.push({
    mode: init?.proxy ? 'proxy' : 'direct',
    url: String(typeof input === 'string' ? input : input?.url ?? input),
    ...(init?.proxy ? { proxy: String(init.proxy) } : {}),
  });
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

after(() => {
  globalThis.fetch = realFetch;
});

const TARGET = 'https://www.workbuddy.ai/v1/chat/completions';
const MATCH = { provider: 'workbuddy', model: 'deepseek-v4.1-flash' };

const configure = (cfg: Partial<ProxyConfig>) =>
  initProxyConfig({ mode: 'manual', ...cfg } as ProxyConfig);

beforeEach(() => {
  calls = [];
});

describe('provider egress — a demanded proxy never degrades to direct', () => {
  it('include matched + unusable endpoint → REFUSED, zero network calls', async () => {
    configure({ enabled: true, url: 'not-a-url', includes: ['workbuddy/*'] });
    assert.deepEqual(resolveEgress(TARGET, MATCH), { mode: 'direct', reason: 'no-endpoint', wantsProxy: true });
    await assert.rejects(() => proxiedFetch(TARGET, { method: 'POST' }, MATCH), (err: any) => {
      assert.equal(err.message, OUTBOUND_REFUSED_MESSAGE);
      assert.equal(err.status, 502);
      assert.equal(err.code, 'outbound_egress_refused');
      return true;
    });
    assert.equal(calls.length, 0, 'a refused dial must not reach the network at all');
  });

  it('include matched + mihomo with no usable mixed port → REFUSED', async () => {
    configure({
      enabled: true,
      mode: 'mihomo',
      mihomo: { enabled: true, mixedPort: 0, controllerPort: 52059 } as ProxyConfig['mihomo'],
      includes: ['workbuddy/*'],
    });
    assert.equal(resolveEgress(TARGET, MATCH).mode, 'direct');
    await assert.rejects(() => proxiedFetch(TARGET, {}, MATCH), /no usable proxy endpoint/);
    assert.equal(calls.length, 0);
  });

  it('proxy switched OFF while an include still names the provider → REFUSED (not direct)', async () => {
    configure({ enabled: false, url: 'http://127.0.0.1:7890', includes: ['workbuddy/*'] });
    assert.deepEqual(resolveEgress(TARGET, MATCH), { mode: 'direct', reason: 'no-endpoint', wantsProxy: true });
    await assert.rejects(() => proxiedFetch(TARGET, {}, MATCH), /no usable proxy endpoint/);
    assert.equal(calls.length, 0);
  });

  it('proxy switched OFF and nothing demands it → direct (an honest off switch)', async () => {
    configure({ enabled: false, url: 'http://127.0.0.1:7890', includes: ['someone-else/*'] });
    assert.deepEqual(resolveEgress(TARGET, MATCH), { mode: 'direct', reason: 'disabled' });
    await proxiedFetch(TARGET, {}, MATCH);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'direct');
  });

  it('a global OFF still honours an explicit exclude (direct, not refused)', async () => {
    // Regression: reading the switch BEFORE the exclude masked a deliberate
    // "pin this provider to direct" as `no-endpoint`, so switching the proxy off
    // started REFUSING a provider the operator had excluded on purpose.
    configure({ enabled: false, url: 'http://127.0.0.1:7890', includes: ['workbuddy/*'], excludes: ['workbuddy/*'] });
    assert.deepEqual(resolveEgress(TARGET, MATCH), { mode: 'direct', reason: 'exclude' });
    await proxiedFetch(TARGET, {}, MATCH);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'direct');
  });

  it('an excludes hit still forces direct even when an include also matches', async () => {
    configure({
      enabled: true,
      url: 'http://127.0.0.1:7890',
      includes: ['workbuddy/*'],
      excludes: ['workbuddy/*'],
    });
    assert.deepEqual(resolveEgress(TARGET, MATCH), { mode: 'direct', reason: 'exclude' });
    await proxiedFetch(TARGET, {}, MATCH);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'direct');
  });

  it('a valid endpoint still goes through the proxy (the fix is not a blanket refusal)', async () => {
    configure({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['workbuddy/*'] });
    await proxiedFetch(TARGET, {}, MATCH);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'proxy');
    assert.equal(calls[0].proxy, 'http://127.0.0.1:7891');
  });

  it('unlisted callers stay direct (a proxy nobody asked for is not forced)', async () => {
    configure({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['opencode/*'] });
    await proxiedFetch(TARGET, {}, MATCH);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'direct');
  });
});
