import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { buildHostSdkForTests } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import type { ProxyConfig } from '../../src/config/types.js';

/**
 * A plugin wire reaches its upstream through `host.fetch`, never the global
 * fetch — that is the whole reason `proxy.includes` can govern it (ADR-0022).
 *
 * Without this seam a plugin did its own dialing, went direct whatever the
 * operator configured, and the console could not even say so: the probe had no
 * honest egress to report. The two primitives asserted here are the contract
 * every plugin's request path and `probe()` read:
 *
 *   - `host.fetch(url, init, { provider, model })` — the dial, split-aware;
 *   - `host.egressProxyFor(url, { provider, model })` — the SAME decision as
 *     facts (the egress, why it holds, and where the proxy is), so a plugin that
 *     must dial a vendor daemon itself can do so without re-implementing the
 *     lists. It hands out an endpoint, never a rule table.
 *
 * The proxy egress is asserted through `egressProxyFor` (a real proxied dial needs a
 * reachable non-loopback upstream, impossible in a unit test) — and both
 * primitives run the SAME resolver, so a passing `egressProxyFor` is what makes
 * the `host.fetch` dial split-aware.
 */

let server: ReturnType<typeof Bun.serve> | null = null;
let base = '';

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop();
  initProxyConfig(undefined);
});

beforeEach(() => initProxyConfig(undefined));

type Host = ReturnType<typeof buildHostSdkForTests>;

const host = (): Host =>
  buildHostSdkForTests({
    id: 'probe-fixture',
    name: 'probe-fixture',
    version: '0.0.0',
    apiVersion: SUPPORTED_PLUGIN_API,
    type: 'model-service',
    parts: ['model-service'],
    wires: ['systemone'],
  } as never, '/tmp');

describe('plugin host egress seam', () => {
  it('exposes fetch and egressProxyFor (a plugin without them cannot be split)', () => {
    const h = host();
    expect(typeof h.fetch).toBe('function');
    expect(typeof h.egressProxyFor).toBe('function');
  });

  it('reports direct + disabled when the outbound proxy is off', () => {
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p1', model: 'm1' })).toEqual({
      mode: 'direct',
      reason: 'disabled',
    });
  });

  it('names `unlisted` for both shapes of "the allowlist does not cover me"', () => {
    // No list at all, then a list that covers someone else: same egress, same
    // operator fix (add a matching include), so one reason — asserted for both
    // so a future split of the union cannot happen silently.
    initProxyConfig({ enabled: true, url: 'http://proxy.invalid:8080' } as ProxyConfig);
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p1', model: 'm1' })).toEqual({
      mode: 'direct',
      reason: 'unlisted',
    });
    initProxyConfig({ enabled: true, url: 'http://proxy.invalid:8080', includes: ['other/*'] } as ProxyConfig);
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p1', model: 'm1' })).toEqual({
      mode: 'direct',
      reason: 'unlisted',
    });
  });

  it('a caller with no target is its own reason (an allowlist needs one)', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy.invalid:8080', includes: ['*'] } as ProxyConfig);
    expect(host().egressProxyFor('https://api.example.com/v1')).toEqual({ mode: 'direct', reason: 'no-target' });
  });

  it('dials and reports the proxy when the split matches this provider/model', () => {
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890/', includes: ['p2/*'] } as ProxyConfig);
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p2', model: 'm1' })).toEqual({
      mode: 'proxy',
      url: 'http://127.0.0.1:7890/',
      origin: 'http://127.0.0.1:7890',
      reason: 'include',
    });
  });

  it('an excludes entry carves the model back out, and says so', () => {
    initProxyConfig({
      enabled: true,
      url: 'http://127.0.0.1:7890/',
      includes: ['p3/*'],
      excludes: ['p3/claude-*'],
    } as ProxyConfig);
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p3', model: 'claude-opus-4' })).toEqual({
      mode: 'direct',
      reason: 'exclude',
    });
    expect(host().egressProxyFor('https://api.example.com/v1', { provider: 'p3', model: 'glm-5' }).mode).toBe('proxy');
  });

  it('never puts the proxy credential in the origin a plugin displays', () => {
    initProxyConfig({ enabled: true, url: 'http://user:s3cret@127.0.0.1:7890', includes: ['p6/*'] } as ProxyConfig);
    const facts = host().egressProxyFor('https://api.example.com/v1', { provider: 'p6', model: 'm1' });
    expect(facts.mode).toBe('proxy');
    if (facts.mode !== 'proxy') throw new Error('unreachable');
    expect(facts.origin).toBe('http://127.0.0.1:7890');
    expect(facts.origin).not.toContain('s3cret');
    // The dialable value keeps userinfo: it is the credential the proxy asks for.
    expect(facts.url).toContain('s3cret');
  });

  it('never reports a loopback target as proxied', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy.invalid:8080', includes: ['*'] } as ProxyConfig);
    expect(host().egressProxyFor('http://127.0.0.1:11434/v1/chat', { provider: 'p7', model: 'm1' })).toEqual({
      mode: 'direct',
      reason: 'loopback',
    });
  });

  /**
   * A plugin that SPAWNS a vendor daemon cannot use `fetch` — the child dials itself —
   * so it reads the egress through `egressProxyFor` (ADR-0022: "for a caller the core
   * cannot dial for (a vendor daemon the plugin spawns), the egress as FACTS so the plugin
   * can point it at the operator's proxy itself").
   *
   * That is the WHOLE contract: the verdict's `url` goes straight into the daemon
   * option, and `direct` becomes `undefined`. There is no second method — a daemon
   * flavour of this seam would be a drift twin of the same resolver.
   */
  it('a spawned daemon takes its egress straight from egressProxyFor', () => {
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['qoder-cli/*'] } as ProxyConfig);
    const verdict = host().egressProxyFor('https://api2.qoder.sh', { provider: 'qoder-cli' });
    // The plugin's one-line mapping: `mode === 'proxy' ? url : undefined`.
    const daemonOption = verdict.mode === 'proxy' ? verdict.url : undefined;
    expect(daemonOption).toBe('http://127.0.0.1:7891');
  });

  it('the plugin mode argument overrules the split, and omitting it follows the split', () => {
    // ADR-0022 amendment: a package may name its own egress. `'proxy'` reaches the
    // operator's endpoint even when no include names this caller; `'direct'`
    // goes direct; `'inherit'` (the default every existing call gets) leaves the
    // provider/model split in charge exactly as before.
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['other/*'] } as ProxyConfig);
    const h = host();
    const target = 'https://api2.qoder.sh';
    const match = { provider: 'qoder-cli' };

    expect(h.egressProxyFor(target, match).mode).toBe('direct'); // follow: unlisted
    expect(h.egressProxyFor(target, match, 'inherit').mode).toBe('direct');

    const forced = h.egressProxyFor(target, match, 'proxy');
    expect(forced).toEqual({
      mode: 'proxy',
      url: 'http://127.0.0.1:7891',
      origin: 'http://127.0.0.1:7891',
      reason: 'plugin',
    });
    expect(h.egressProxyFor(target, match, 'direct')).toEqual({ mode: 'direct', reason: 'plugin' });
  });

  it('a forced proxy with no endpoint is a refusal, never a silent direct dial', () => {
    // Turning the switch to `proxy` while nothing is usable must fail loudly:
    // a direct dial would put the machine's real address on traffic the
    // operator asked to route. `proxiedFetch` turns this verdict into 502, and
    // `wantsProxy` says a proxy was DEMANDED and none could be dialed.
    initProxyConfig(undefined);
    expect(host().egressProxyFor('https://api2.qoder.sh', { provider: 'qoder-cli' }, 'proxy')).toEqual({
      mode: 'direct',
      reason: 'no-endpoint',
      wantsProxy: true,
    });
    initProxyConfig({ enabled: false, url: 'http://127.0.0.1:7891' } as ProxyConfig);
    expect(host().egressProxyFor('https://api2.qoder.sh', { provider: 'qoder-cli' }, 'proxy').mode).toBe('direct');
  });

  it('loopback stays direct whatever the plugin asks for', () => {
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['*'] } as ProxyConfig);
    expect(host().egressProxyFor('http://127.0.0.1:11434/v1/chat', { provider: 'p' }, 'proxy')).toEqual({
      mode: 'direct',
      reason: 'loopback',
    });
  });

  it('host.fetch takes the same mode argument as egressProxyFor', async () => {
    // The dial and the reported egress must never disagree: `fetch` is the same
    // resolver with the same folded argument. A forced proxy dial against an
    // unreachable endpoint fails fast — proof the mode reached the dial.
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:9/', includes: [] } as ProxyConfig);
    await expect(
      host().fetch('https://api.example.com/v1/models', { method: 'GET', signal: AbortSignal.timeout(1500) }, { provider: 'p5' }, 'proxy'),
    ).rejects.toBeDefined();
    initProxyConfig(undefined);
    await expect(
      host().fetch('https://api.example.com/v1/models', { method: 'GET', signal: AbortSignal.timeout(1500) }, { provider: 'p5' }, 'proxy'),
    ).rejects.toMatchObject({ code: 'outbound_egress_refused' });
  });

  it('every direct egress maps to no daemon option at all', () => {
    // `undefined` is what `startDaemon` reads as "no proxy", so the same one-line
    // mapping covers "proxy off", "my rule excludes me" and "no endpoint".
    const mapped = () => {
      const v = host().egressProxyFor('https://api2.qoder.sh', { provider: 'qoder-cli' });
      return v.mode === 'proxy' ? v.url : undefined;
    };
    expect(mapped()).toBeUndefined(); // proxy off
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['other/*'] } as ProxyConfig);
    expect(mapped()).toBeUndefined(); // unlisted
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7891', includes: ['qoder-cli/*'], excludes: ['qoder-cli/*'] } as ProxyConfig);
    expect(mapped()).toBeUndefined(); // excluded
    initProxyConfig({ enabled: true, mode: 'manual', url: '', includes: ['qoder-cli/*'] } as ProxyConfig);
    expect(mapped()).toBeUndefined(); // no-endpoint
  });

  it('a credential-bearing endpoint is still handed over verbatim (ADR-0022 §3: unsupported, not refused)', () => {
    // The combination is documented as UNSUPPORTED — a child process holds the secret
    // outside the ADR-0006 lifecycle — but core does not police the operator's own
    // proxy configuration. `url` carries userinfo by contract; `origin` exists for
    // anything rendered or logged.
    initProxyConfig({ enabled: true, url: 'http://user:s3cret@127.0.0.1:7890', includes: ['qoder-cli/*'] } as ProxyConfig);
    const verdict = host().egressProxyFor('https://api2.qoder.sh', { provider: 'qoder-cli' });
    if (verdict.mode !== 'proxy') throw new Error('unreachable');
    expect(verdict.url).toContain('s3cret');
    expect(verdict.origin).not.toContain('s3cret');
  });

  it('host.fetch dials the target and honours the loopback bypass', async () => {
    // Loopback must never be proxied (a local model server is not an upstream),
    // so this dial is direct even with a matching include rule — and it proves
    // host.fetch actually performs the request rather than routing around it.
    initProxyConfig({ enabled: true, url: 'http://proxy.invalid:8080', includes: ['*'] } as ProxyConfig);
    const res = await host().fetch(`${base}/v1/models`, { method: 'GET' }, { provider: 'p4', model: 'm1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('host.fetch is split-aware for a non-loopback target', async () => {
    // An unreachable proxy + a matching rule: the dial goes THROUGH the proxy,
    // so it fails. A direct dial would reach the internet and answer 200/4xx —
    // failing fast here is the proof that the split was consulted.
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:9/', includes: ['p5/*'] } as ProxyConfig);
    await expect(
      host().fetch('https://api.example.com/v1/models', { method: 'GET', signal: AbortSignal.timeout(1500) }, { provider: 'p5', model: 'm1' })
    ).rejects.toBeDefined();
  });
});
