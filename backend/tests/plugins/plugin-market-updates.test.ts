import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';

import '../helpers/sandbox-home.js';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import {
  forgetPluginSource,
  pluginSourcesPath,
  readPluginSources,
  recordPluginSource,
  writeMarketSettings,
} from '../../src/plugins/market.js';
import { listInstalledPlugins, loadInstalledPlugins, pluginsRoot } from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * Plugin VERSION MONITORING and UPGRADES (ADR-0037 §7).
 *
 * Three facts must hold, and each one is a silent bug when broken:
 *
 *  - an installed plugin is matched to its registry row by REPOSITORY (the
 *    provenance ledger), not only by manifest id — otherwise a market-installed
 *    plugin stops being monitored the moment its id is renamed;
 *  - "an update" means the repository's version is NEWER than the installed one,
 *    never merely different — a plugin newer than its repository must not be
 *    offered a downgrade as an "update";
 *  - the upgrade path is the install path: the same pipeline, and a downgrade is
 *    refused unless the caller PINS a ref (which is the operator saying so).
 */

const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

const REPO = 'acme/widget-models';
const ID = 'widget-models';

let home = '';

/** A minimal loadable package at `version`. */
function packageZip(version: string, id = ID): Uint8Array {
  return zipSync({
    'plugin.json': strToU8(
      JSON.stringify({ id, name: 'Widget Models', version, apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: [id] })
    ),
    'index.js': strToU8('export function createPlugin() { return { createProvider() { return {}; } }; }'),
    'package.json': strToU8(JSON.stringify({ type: 'module' })),
  });
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-updates-'));
  process.env.OCR_HOME = home;
  await loadInstalledPlugins();
});

afterEach(() => {
  delete process.env.OCR_PLUGIN_REGISTRY;
  fs.rmSync(home, { recursive: true, force: true });
});

/** Install a package at `version` through the console's upload route. */
async function install(version: string, id = ID): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/plugins/install',
    headers: { 'content-type': 'application/octet-stream' },
    payload: Buffer.from(packageZip(version, id)),
  });
  expect(res.statusCode, res.body).toBe(200);
  await loadInstalledPlugins();
}

describe('provenance ledger', () => {
  it('records, reads and forgets a source, and leaves no file behind when empty', () => {
    recordPluginSource(ID, { repo: REPO, method: 'release', version: '1.0.0', installedAt: '2026-12-01T00:00:00Z' });
    expect(readPluginSources()[ID]).toMatchObject({ repo: REPO, version: '1.0.0' });
    expect(fs.existsSync(pluginSourcesPath())).toBe(true);
    forgetPluginSource(ID);
    expect(readPluginSources()).toEqual({});
    // Empty bookkeeping is NO bookkeeping — the same rule as disabled.json.
    expect(fs.existsSync(pluginSourcesPath())).toBe(false);
  });

  it('a corpus file degrades to empty instead of throwing', () => {
    fs.mkdirSync(path.dirname(pluginSourcesPath()), { recursive: true });
    fs.writeFileSync(pluginSourcesPath(), '{ not json', 'utf8');
    expect(readPluginSources()).toEqual({});
  });
});

describe('version monitor', () => {
  const MANIFEST = (version: string) => ({
    id: ID,
    name: 'Widget Models',
    version,
    apiVersion: SUPPORTED_PLUGIN_API,
    type: 'model-service',
    wires: [ID],
  });

  /** Serve one repository whose `plugin.json` states `version`. */
  function marketFetch(version: string): typeof fetch {
    const file = (body: string) =>
      new Response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { status: 200 });
    return (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/contents/plugin.json')) return file(JSON.stringify(MANIFEST(version)));
      // No release asset and no committed zip: the row is readable, just not
      // installable — monitoring does not need a package to be publishable.
      if (url.includes('/releases/latest')) return new Response('not found', { status: 404 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
  }

  it('reports an update when the repository is NEWER, matching by provenance', async () => {
    await install('1.0.0');
    recordPluginSource(ID, { repo: REPO, method: 'release', version: '1.0.0', installedAt: '2026-12-01T00:00:00Z' });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [{ repo: REPO }] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const { checkPluginUpdates } = await import('../../src/plugins/market-updates.js');
    const snapshot = await checkPluginUpdates({ refresh: true, fetchImpl: marketFetch('1.4.2') });
    expect(snapshot.updates).toHaveLength(1);
    expect(snapshot.updates[0]).toMatchObject({
      id: ID,
      installedVersion: '1.0.0',
      availableVersion: '1.4.2',
      repo: REPO,
    });
    expect(snapshot.unmonitored).toEqual([]);
  });

  it('does NOT call a newer INSTALLED version an update', async () => {
    await install('9.0.0');
    recordPluginSource(ID, { repo: REPO, method: 'release', version: '9.0.0', installedAt: '2026-12-01T00:00:00Z' });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [{ repo: REPO }] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const { checkPluginUpdates } = await import('../../src/plugins/market-updates.js');
    const snapshot = await checkPluginUpdates({ refresh: true, fetchImpl: marketFetch('1.4.2') });
    expect(snapshot.updates).toEqual([]);
    expect(snapshot.upToDate.map((row) => row.id)).toContain(ID);
  });

  it('compares a pinned `code` entry against the TIP an upgrade would land', async () => {
    // Pin says 1.0.0, tip says 2.0.0, installed is 1.0.0: there IS an update,
    // because an unpinned upgrade follows the branch. Reporting the PIN would
    // say "up to date" while an upgrade would still move the plugin.
    await install('1.0.0');
    recordPluginSource(ID, { repo: REPO, method: 'code', ref: 'v1.0.0', version: '1.0.0', installedAt: '2026-12-01T00:00:00Z' });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsRoot(), 'registry.json'),
      JSON.stringify({ plugins: [{ repo: REPO, method: 'code', ref: 'v1.0.0' }] }),
      'utf8'
    );
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const file = (body: string) =>
        new Response(JSON.stringify({ content: Buffer.from(body, 'utf8').toString('base64') }), { status: 200 });
      if (url.includes('/contents/plugin.json')) {
        return file(JSON.stringify({ ...MANIFEST(url.includes('ref=v1.0.0') ? '1.0.0' : '2.0.0') }));
      }
      if (url.includes('/tags')) return new Response(JSON.stringify([{ name: 'v1.0.0' }]), { status: 200 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const { checkPluginUpdates } = await import('../../src/plugins/market-updates.js');
    const snapshot = await checkPluginUpdates({ refresh: true, fetchImpl });
    expect(snapshot.updates).toHaveLength(1);
    expect(snapshot.updates[0]).toMatchObject({ installedVersion: '1.0.0', availableVersion: '2.0.0' });
  });

  it('lists a hand-installed plugin (no provenance) as not monitored', async () => {
    // A DIFFERENT plugin id: the market row names one this host does not have.
    // (A hand-installed plugin whose id matches a registry row reads as that
    // repository's install — the manifest id is the plugin's own identity.)
    await install('1.0.0', 'other-plugin');
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [{ repo: REPO }] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const { checkPluginUpdates } = await import('../../src/plugins/market-updates.js');
    const snapshot = await checkPluginUpdates({ refresh: true, fetchImpl: marketFetch('1.4.2') });
    expect(snapshot.updates).toEqual([]);
    expect(snapshot.unmonitored.map((row) => row.id)).toContain('other-plugin');
  });

  it('is EMPTY (not an error) when the registry names nothing', async () => {
    await install('1.0.0');
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const res = await app.inject({ method: 'GET', url: '/api/admin/plugins/updates' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { updates: unknown[]; problem?: { code: string } };
    expect(body.problem?.code).toBe('empty-registry');
    expect(body.updates).toEqual([]);
  });

  it('still finds an update from a scanned source while the official registry is empty', async () => {
    // The scanned half is independent of the curated one (ADR-0037 §9): an
    // empty/broken registry is a REPORTED problem, not a reason to stop
    // comparing an install a source points at.
    await install('1.0.0');
    recordPluginSource(ID, { repo: REPO, method: 'release', version: '1.0.0', installedAt: '2026-12-01T00:00:00Z' });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');
    const { writeSourceIndex } = await import('../../src/plugins/source-index.js');
    writeSourceIndex({
      source: 'file',
      scanned: 1,
      skipped: 0,
      entries: [{ repo: REPO, id: ID, ok: true, via: 'acme' }],
    });

    const { checkPluginUpdates } = await import('../../src/plugins/market-updates.js');
    const snapshot = await checkPluginUpdates({ refresh: true, fetchImpl: marketFetch('1.4.2') });
    expect(snapshot.problem?.code).toBe('empty-registry');
    expect(snapshot.updates).toHaveLength(1);
    expect(snapshot.updates[0]).toMatchObject({ id: ID, installedVersion: '1.0.0', availableVersion: '1.4.2' });
    expect(snapshot.unmonitored).toEqual([]);
  });
});

describe('upgrade verbs', () => {
  it('upgrades a hand-installed plugin by MANIFEST ID when no provenance exists', async () => {
    // An uploaded zip carries no `sources.json` record, yet the updates page
    // still matches the package to its repository through the manifest id and
    // offers an upgrade. The verb must use the same two-fact identity — the
    // ledger first, then the id — or the page offers an upgrade it then refuses.
    await install('1.0.0');
    expect(readPluginSources()[ID]).toBeUndefined();
    writeMarketSettings({ egress: 'direct', sources: [], registrySync: false });
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot(), 'registry.json'), JSON.stringify({ plugins: [{ repo: REPO }] }), 'utf8');
    process.env.OCR_PLUGIN_REGISTRY = path.join(pluginsRoot(), 'registry.json');

    const remoteManifest = {
      id: ID,
      name: 'Widget Models',
      version: '1.4.2',
      apiVersion: SUPPORTED_PLUGIN_API,
      type: 'model-service',
      wires: [ID],
    };
    const zip = packageZip('1.4.2');
    const downloadUrl = `https://github.com/${REPO}/releases/download/v1.4.2/${ID}.zip`;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/contents/plugin.json')) {
        return new Response(
          JSON.stringify({ content: Buffer.from(JSON.stringify(remoteManifest), 'utf8').toString('base64') }),
          { status: 200 }
        );
      }
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.4.2',
            assets: [{ name: `${ID}.zip`, browser_download_url: downloadUrl }],
          }),
          { status: 200 }
        );
      }
      if (url === downloadUrl) return new Response(zip, { status: 200 });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ stargazers_count: 0, default_branch: 'main' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/admin/plugins/${ID}/upgrade`,
        headers: { 'content-type': 'application/json' },
        payload: {},
      });
      expect(res.statusCode, res.body).toBe(200);
      await loadInstalledPlugins();
      expect(listInstalledPlugins().find((plugin) => plugin.id === ID)?.version).toBe('1.4.2');
      // The upgrade hands the package its provenance, so every later read
      // matches by repository without needing the id fallback.
      expect(readPluginSources()[ID]?.repo).toBe(REPO);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses an OLDER package unless the caller pins a ref (a downgrade is explicit)', async () => {
    // The version gate lives in `installPluginPackage`; a plain upgrade must not
    // bypass it (the market verb turns the throw into a 400), while a PINNED ref
    // is the operator stating the version, so the gate gets `allowDowngrade`.
    await install('2.0.0');
    const { installPluginBytes } = await import('../../src/plugins/install-run.js');
    const registry = createServer(baseConfig, true).registry;
    await expect(installPluginBytes(packageZip('1.0.0'), registry)).rejects.toThrow(/OLDER than the installed/);
    // Still the working version: a refused downgrade changes nothing.
    expect(listInstalledPlugins().find((plugin) => plugin.id === ID)?.version).toBe('2.0.0');
    const pinned = await installPluginBytes(packageZip('1.0.0'), registry, { allowDowngrade: true });
    expect(pinned.statusCode).toBe(200);
    expect(listInstalledPlugins().find((plugin) => plugin.id === ID)?.version).toBe('1.0.0');
  });
});
