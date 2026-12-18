/**
 * The local-model plane's egress (ADR-0022 / ADR-0043): the console switch is a
 * stored setting, `direct` is stored by ABSENCE, and `proxy` with no usable
 * endpoint REFUSES instead of silently dialing direct. The HuggingFace window
 * shares metadata across egress choices. An explicit refresh reads over the selected one.
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import {
  localSettingsFile,
  readLocalModelSettings,
  resolveLocalEgress,
  writeLocalModelSettings,
} from '../../src/local/settings.js';
import { localEgressProxy, localProxyEnv, localTransport, localProxyConfigured } from '../../src/local/transport.js';
import { resetHfCache, searchHfModels } from '../../src/local/hf.js';
import { initProxyConfig } from '../../src/utils/proxy.js';

const realFetch = globalThis.fetch;
let fetches = 0;

beforeEach(() => {
  fs.rmSync(localSettingsFile(), { force: true });
  initProxyConfig(undefined);
  resetHfCache();
  fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return new Response(JSON.stringify([{ id: 'acme/Model-GGUF', likes: 0, downloads: 0, tags: [] }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  initProxyConfig(undefined);
  delete process.env.HF_ENDPOINT;
  // The sandbox settings file is shared across test FILES in one run; a
  // trailing `egress: 'proxy'` would make every later transport read refuse.
  fs.rmSync(localSettingsFile(), { force: true });
});

describe('the model market egress setting', () => {
  test('absent means direct; proxy is stored explicitly', () => {
    expect(resolveLocalEgress()).toEqual({ egress: 'direct', source: 'default' });
    writeLocalModelSettings({ egress: 'proxy' });
    expect(readLocalModelSettings().egress).toBe('proxy');
    expect(resolveLocalEgress()).toEqual({ egress: 'proxy', source: 'setting' });
  });

  test('direct is the default, never a second stored shape', () => {
    writeLocalModelSettings({ egress: 'direct' });
    expect(readLocalModelSettings().egress).toBe('direct');
    expect(resolveLocalEgress().egress).toBe('direct');
  });

  test('an unknown stored value falls back to direct', () => {
    fs.writeFileSync(localSettingsFile(), JSON.stringify({ egress: 'socks5' }));
    expect(resolveLocalEgress().egress).toBe('direct');
  });
});

describe('the market transport', () => {
  test('direct never consults the proxy config', () => {
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    expect(localEgressProxy()).toBeUndefined();
    expect(localProxyConfigured()).toBe(false);
    expect(localTransport()).toBe(globalThis.fetch);
    expect(localProxyEnv()).toEqual({});
  });

  test('proxy with no usable endpoint REFUSES — it never falls back to direct', () => {
    writeLocalModelSettings({ egress: 'proxy' });
    expect(() => localEgressProxy()).toThrow(/no usable proxy endpoint/);
    expect(() => localTransport()).toThrow(/no usable proxy endpoint/);
    expect(localProxyConfigured()).toBe(false);
  });

  test('proxy dials the configured endpoint', () => {
    writeLocalModelSettings({ egress: 'proxy' });
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    expect(localEgressProxy()).toBe('http://127.0.0.1:7890');
    expect(localProxyConfigured()).toBe(true);
    expect(localTransport()).not.toBe(globalThis.fetch);
  });

  test('a child task gets the egress as proxy environment, loopback excluded', () => {
    writeLocalModelSettings({ egress: 'proxy' });
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    const env = localProxyEnv();
    expect(env.https_proxy).toBe('http://127.0.0.1:7890');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(env.no_proxy).toContain('127.0.0.1');
  });
});

describe('the HuggingFace window is shared across egress choices', () => {
  test('switching egress reuses metadata until explicitly refreshed', async () => {
    await searchHfModels('');
    expect(fetches).toBe(1);
    writeLocalModelSettings({ egress: 'proxy' });
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    await searchHfModels('');
    expect(fetches).toBe(1);
    await searchHfModels('', 24, undefined, undefined, true);
    expect(fetches).toBe(2);
  });
});
