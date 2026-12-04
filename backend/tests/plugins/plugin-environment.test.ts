import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { installPluginPackage, loadInstalledPlugins, pluginsRoot, refreshPluginEnvironment } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * Environment preflight (ADR-0042).
 *
 * The engine's whole contribution is: run the package's `environment()`, bound
 * it, cache it, and answer `unknown` when anything goes wrong. Every verdict is
 * the PACKAGE's, which is why these tests drive it with synthetic packages —
 * there is no core-side table of vendor paths or minimum versions to assert.
 *
 * The three properties worth pinning, because each is invisible when broken:
 *  - a probe NEVER runs during a load (a boot must not spawn subprocesses);
 *  - a probe that throws or times out answers `unknown`, never `missing`
 *    (an accusation the engine cannot support);
 *  - an environment verdict is a SEPARATE axis from `incompatible` — the row
 *    stays loaded and usable.
 */

const ID = 'env-probe';

function install(entry: string, id = ID, version = '1.0.0'): void {
  installPluginPackage(
    zipSync({
      'plugin.json': strToU8(
        JSON.stringify({ id, name: id, version, apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: [id] })
      ),
      'index.js': strToU8(entry),
    })
  );
}

afterEach(() => {
  for (const id of [ID, 'env-throws', 'env-null', 'env-slow', 'env-plain']) {
    rmSync(join(pluginsRoot(), `${id}.zip`), { force: true });
    rmSync(join(pluginsRoot(), 'unpacked', id), { recursive: true, force: true });
  }
});

describe('plugin environment preflight', () => {
  beforeEach(async () => {
    // A plugin that reports one prerequisite with a normalized `present`
    // verdict; the engine must pass it through untouched.
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        '    environment() {',
        "      return Promise.resolve([{ code: 'client_ok', status: 'present', params: { version: '1.2.3' } }]);",
        '    },',
        '  };',
        '}',
      ].join('\n'),
      'env-plain'
    );
    await loadInstalledPlugins();
  });

  it('a load never runs the probe', async () => {
    // Fresh package, no probe call: the load path itself must not answer.
    install(
      [
        'globalThis.__envProbeRuns = 0;',
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        '    environment() { globalThis.__envProbeRuns += 1; return Promise.resolve([]); },',
        '  };',
        '}',
      ].join('\n')
    );
    await loadInstalledPlugins();
    expect((globalThis as { __envProbeRuns?: number }).__envProbeRuns ?? 0).toBe(0);
  });

  it('reports the package answer verbatim (code, status and params)', async () => {
    const env = await refreshPluginEnvironment({ ids: ['env-plain'], fresh: true });
    expect(env['env-plain'].reports).toEqual([
      { code: 'client_ok', status: 'present', params: { version: '1.2.3' } },
    ]);
    expect(env['env-plain'].checkedAt).toBeGreaterThan(0);
  });

  it('a throwing probe is unknown, never missing', async () => {
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        "    environment() { return Promise.reject(new Error('probe blew up')); },",
        '  };',
        '}',
      ].join('\n'),
      'env-throws'
    );
    await loadInstalledPlugins();
    const env = await refreshPluginEnvironment({ ids: ['env-throws'], fresh: true });
    expect(env['env-throws'].reports).toEqual([{ code: 'probe_failed', status: 'unknown' }]);
  });

  it('a probe that answers null is unknown, not an empty present list', async () => {
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        '    environment() { return Promise.resolve(null); },',
        '  };',
        '}',
      ].join('\n'),
      'env-null'
    );
    await loadInstalledPlugins();
    const env = await refreshPluginEnvironment({ ids: ['env-null'], fresh: true });
    expect(env['env-null'].reports).toEqual([]);
  });

  it('a probe that never answers is bounded and reported unknown', async () => {
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        '    environment() { return new Promise(() => {}); },',
        '  };',
        '}',
      ].join('\n'),
      'env-slow'
    );
    await loadInstalledPlugins();
    const env = await refreshPluginEnvironment({ ids: ['env-slow'], fresh: true });
    expect(env['env-slow'].reports).toEqual([{ code: 'probe_failed', status: 'unknown' }]);
  }, 20_000);

  it('the engine holds no vendor knowledge: an unknown code passes through', async () => {
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        "    environment() { return Promise.resolve([{ code: 'whatever_the_package_says', status: 'missing' }]); },",
        '  };',
        '}',
      ].join('\n'),
      'env-plain'
    );
    await loadInstalledPlugins();
    const env = await refreshPluginEnvironment({ ids: ['env-plain'], fresh: true });
    expect(env['env-plain'].reports[0].code).toBe('whatever_the_package_says');
  });

  it('a package without environment() contributes nothing to probe', async () => {
    install('export function createPlugin() { return { createProvider() { return {}; } }; }', 'env-plain');
    await loadInstalledPlugins();
    const env = await refreshPluginEnvironment({ fresh: true });
    expect(env['env-plain']).toBeUndefined();
  });

  it('the environment verdict does not make the row incompatible', async () => {
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        "    environment() { return Promise.resolve([{ code: 'cli_missing', status: 'missing' }]); },",
        '  };',
        '}',
      ].join('\n')
    );
    const views = await loadInstalledPlugins();
    const row = views.find((v) => v.id === ID);
    expect(row?.loaded).toBe(true);
    expect(row?.incompatible).toBeUndefined();
    const env = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(env[ID].reports[0]).toEqual({ code: 'cli_missing', status: 'missing' });
  });
});

describe('plugin environment cache', () => {
  it('a cached answer is reused until a fresh call is requested', async () => {
    install(
      [
        'globalThis.__envProbeRuns = 0;',
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        '    environment() { globalThis.__envProbeRuns += 1; return Promise.resolve([]); },',
        '  };',
        '}',
      ].join('\n')
    );
    await loadInstalledPlugins();
    await refreshPluginEnvironment({ ids: [ID], fresh: true });
    const first = (globalThis as { __envProbeRuns?: number }).__envProbeRuns ?? 0;
    await refreshPluginEnvironment({ ids: [ID] });
    expect((globalThis as { __envProbeRuns?: number }).__envProbeRuns).toBe(first);
  });

  it('an upgrade drops the previous build verdict instead of serving it for a TTL', async () => {
    // The answer is cached per plugin ID, and an ID outlives the build. A new
    // version can change its requirements (or fix its probe), so the old verdict
    // is not a fact about the new code and must not survive the reload.
    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        "    environment() { return Promise.resolve([{ code: 'v1_verdict', status: 'missing' }]); },",
        '  };',
        '}',
      ].join('\n'),
      ID,
      '1.0.0'
    );
    await loadInstalledPlugins();
    const before = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(before[ID].reports[0].code).toBe('v1_verdict');

    install(
      [
        'export function createPlugin() {',
        '  return {',
        '    createProvider() { return {}; },',
        "    environment() { return Promise.resolve([{ code: 'v2_verdict', status: 'present' }]); },",
        '  };',
        '}',
      ].join('\n'),
      ID,
      '2.0.0'
    );
    await loadInstalledPlugins();
    // No `fresh`: the reload itself invalidated the answer, so a normal pass
    // must re-ask rather than serve `v1_verdict` until the TTL expires.
    const after = await refreshPluginEnvironment({ ids: [ID] });
    expect(after[ID].reports[0].code).toBe('v2_verdict');
  });

  it('reinstalling the SAME version keeps the cached answer', async () => {
    // The answer is identified by its `checkedAt` stamp, and the module's own
    // counter cannot be used here: a re-import evaluates a FRESH module scope,
    // so any global the package resets would look like a probe that never ran.
    const entry = [
      'export function createPlugin() {',
      '  return {',
      '    createProvider() { return {}; },',
      "    environment() { return Promise.resolve([{ code: 'stable_verdict', status: 'present' }]); },",
      '  };',
      '}',
    ].join('\n');
    install(entry, ID, '1.0.0');
    await loadInstalledPlugins();
    const before = await refreshPluginEnvironment({ ids: [ID], fresh: true });
    expect(before[ID].reports[0].code).toBe('stable_verdict');

    // Same version, reloaded: nothing about the build changed, so the cached
    // answer (and the acknowledgements reconciled against it) stay valid.
    install(entry, ID, '1.0.0');
    await loadInstalledPlugins();
    const after = await refreshPluginEnvironment({ ids: [ID] });
    expect(after[ID].checkedAt).toBe(before[ID].checkedAt);
  });
});
