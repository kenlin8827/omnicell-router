import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../../src/config/index.js';
import { __resetEnvResolutionForTests } from '../../src/config/env.js';
import { writeProviderDefs } from '../../src/opencode/provider-defs.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * Regression: the PERIODIC sweep (`autoPullProviderModels`) used to raw-fetch
 * `${baseURL}/models` for every provider declared in catalog.autoPullPatterns,
 * with no plugin dispatch — while the console pull (`autoPullProvider`) and the
 * connect-time fill DID dispatch plugin wires. A plugin-wire provider (qoder)
 * therefore could never be maintained by the sweep: its exchange host answers
 * 404 on /models by design (the catalog lives on the signed /algo gateway,
 * which only the plugin can fetch).
 */

const ENVIRONMENT_KEYS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'OCR_HOME', 'OCR_ENV', 'OCR_PLUGIN_SRC_DIR'] as const;

describe('auto-pull sweep dispatches plugin-wire providers to the plugin', () => {
  let tmpDir: string;
  let scratch: string;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-autopull-plugin-'));
    for (const k of ENVIRONMENT_KEYS) savedEnv.set(k, process.env[k]);
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    process.env.OCR_HOME = path.join(tmpDir, 'home');
    delete process.env.OCR_ENV;
    delete process.env.OCR_PLUGIN_SRC_DIR;
    // The env book-set directory is what the gateway boot normally creates;
    // saveConfig does not mkdir, so a bare sandbox must seed it. Reset the
    // process-level env resolution so each test's paths actually take hold.
    fs.mkdirSync(path.join(process.env.OCR_HOME, 'envs', 'default'), { recursive: true });
    __resetEnvResolutionForTests();
    scratch = path.join(tmpDir, 'src-plugins');
    fs.mkdirSync(scratch, { recursive: true });
  });

  afterEach(() => {
    for (const k of ENVIRONMENT_KEYS) {
      const v = savedEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __resetEnvResolutionForTests();
    delete (globalThis as any).__OCR_TEST_PLUGIN_PULL__;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('exposes pluginsReady that stays pending until the first full plugin load commits', async () => {
    // The boot sweep is void-fired from catalog start, which runs BEFORE the
    // plugin host load — repository.autoPullSafely() awaits this promise so the
    // plugin dispatch cannot read every plugin wire as "not installed".
    const { pluginsReady, loadInstalledPlugins } = await import('../../src/plugins/host.js');
    const before = await Promise.race([pluginsReady.then(() => 'ready'), Bun.sleep(30).then(() => 'pending')]);
    expect(before).toBe('pending');
    process.env.OCR_PLUGIN_SRC_DIR = scratch;
    await loadInstalledPlugins();
    const after = await Promise.race([pluginsReady.then(() => 'ready'), Bun.sleep(200).then(() => 'pending')]);
    expect(after).toBe('ready');
  });

  it('reports a missing plugin as data instead of fetching /models (qoder wire, not installed)', async () => {
    writeProviderDefs({
      'qod-gone': {
        name: 'Qoder (test)',
        settings: { baseURL: 'https://openapi.qoder.com.cn' },
        protocols: ['qoder'],
      },
    });
    saveConfig({ catalog: { autoPullPatterns: { 'qod-gone': 'q*' } } });
    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const entries = await autoPullProviderModels();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ providerId: 'qod-gone', mode: 'plugin', pulled: 0 });
    expect(String(entries[0].error)).toContain('plugin is not installed');
  });

  it('routes a loaded plugin-wire provider through pullModels with the declared pattern', async () => {
    const pluginDir = path.join(scratch, 'acme-models');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'acme-models', name: 'acme-models', version: '0.0.1', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: ['acme-pull'] })
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.js'),
      `export function createPlugin() {
  return {
    createProvider() { return {}; },
    async pullModels(id, opts) {
      globalThis.__OCR_TEST_PLUGIN_PULL__ = { id, opts };
      return { httpStatus: 200, body: { status: 'ok', success: true, pulled: 2, skipped: 1 } };
    },
  };
}
`
    );
    writeProviderDefs({
      'acme-x': {
        name: 'Acme (test)',
        settings: { baseURL: 'https://acme.example.com/v1' },
        protocols: ['acme-pull'],
      },
    });
    saveConfig({ catalog: { autoPullPatterns: { 'acme-x': 'gold-*' } } });

    process.env.OCR_PLUGIN_SRC_DIR = scratch;
    const { loadInstalledPlugins } = await import('../../src/plugins/host.js');
    const views = await loadInstalledPlugins();
    expect(views.find((v) => v.id === 'acme-models')?.loaded).toBe(true);

    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const entries = await autoPullProviderModels();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ providerId: 'acme-x', mode: 'plugin', pulled: 2, skipped: 1 });
    expect(entries[0].error).toBeUndefined();
    // The plugin received the sweep's per-provider pattern — ADD-ONLY bounding
    // happens inside the plugin, exactly like the console pull.
    const call = (globalThis as any).__OCR_TEST_PLUGIN_PULL__;
    expect(call?.id).toBe('acme-x');
    expect(call?.opts?.pattern).toBe('gold-*');
  });

  it('never hands the machine-login marker to a plugin as an api key', async () => {
    // `ocr:machine` means "borrow this machine's CLI login", NOT a secret. Passing
    // it to `pullModels` as `apiKey` would make the plugin sign a vendor request
    // with the literal marker and get a guaranteed 401 — while the honest answer
    // is "no credential", which lets the plugin take its own door.
    const pluginDir = path.join(scratch, 'door-models');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'door-models', name: 'door-models', version: '0.0.1', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: ['door-pull'] })
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.js'),
      `export function createPlugin() {
  return {
    createProvider() { return {}; },
    async pullModels(id, opts) {
      globalThis.__OCR_TEST_PLUGIN_PULL__ = { id, opts };
      return { httpStatus: 200, body: { status: 'ok', success: true, pulled: 1 } };
    },
  };
}
`
    );
    writeProviderDefs({
      'door-x': {
        name: 'Door (test)',
        settings: { baseURL: 'https://door.example.com/v1' },
        protocols: ['door-pull'],
      },
    });
    saveConfig({ catalog: { autoPullPatterns: { 'door-x': '*' } } });

    // The marker is the provider's ONLY credential row.
    const { resetCredentialStoreForTests } = await import('../../src/opencode/credentials/factory.js');
    const { resolveDefaultPaths } = await import('../../src/opencode/credentials/paths.js');
    const { MACHINE_LOGIN_VALUE } = await import('../../src/opencode/credentials/types.js');
    const paths = resolveDefaultPaths(
      { XDG_CONFIG_HOME: path.join(tmpDir, 'config'), XDG_DATA_HOME: path.join(tmpDir, 'data'), HOME: tmpDir } as never,
      tmpDir
    );
    resetCredentialStoreForTests(paths);
    const { getCredentialStore } = await import('../../src/opencode/credentials/index.js');
    await (await getCredentialStore()).connectKey('door-x', MACHINE_LOGIN_VALUE);

    process.env.OCR_PLUGIN_SRC_DIR = scratch;
    const { loadInstalledPlugins } = await import('../../src/plugins/host.js');
    await loadInstalledPlugins();

    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const entries = await autoPullProviderModels();
    expect(entries[0]).toMatchObject({ providerId: 'door-x', mode: 'plugin', pulled: 1 });
    const call = (globalThis as any).__OCR_TEST_PLUGIN_PULL__;
    expect(call?.id).toBe('door-x');
    // Absent, not the marker — "no credential" is the truth the plugin needs.
    expect(call?.opts?.apiKey).toBeUndefined();
  });

  it('never hands the machine-login marker to a plugin on the CONSOLE pull path', async () => {
    // `autoPullProvider` is the console/card pull — a DIFFERENT code path from the
    // periodic sweep, so the marker rule has to be pinned on both or one drifts.
    const pluginDir = path.join(scratch, 'door-console');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'door-console', name: 'door-console', version: '0.0.1', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: ['door-console'] })
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.js'),
      `export function createPlugin() {
  return {
    createProvider() { return {}; },
    async pullModels(id, opts) {
      globalThis.__OCR_TEST_PLUGIN_PULL__ = { id, opts };
      return { httpStatus: 200, body: { status: 'ok', success: true, pulled: 0 } };
    },
  };
}
`
    );
    writeProviderDefs({
      'door-console-x': {
        name: 'Door console (test)',
        settings: { baseURL: 'https://door.example.com/v1' },
        protocols: ['door-console'],
      },
    });

    const { resetCredentialStoreForTests } = await import('../../src/opencode/credentials/factory.js');
    const { resolveDefaultPaths } = await import('../../src/opencode/credentials/paths.js');
    const { MACHINE_LOGIN_VALUE } = await import('../../src/opencode/credentials/types.js');
    const paths = resolveDefaultPaths(
      { XDG_CONFIG_HOME: path.join(tmpDir, 'config'), XDG_DATA_HOME: path.join(tmpDir, 'data'), HOME: tmpDir } as never,
      tmpDir
    );
    resetCredentialStoreForTests(paths);
    const { getCredentialStore } = await import('../../src/opencode/credentials/index.js');
    await (await getCredentialStore()).connectKey('door-console-x', MACHINE_LOGIN_VALUE);

    process.env.OCR_PLUGIN_SRC_DIR = scratch;
    const { loadInstalledPlugins } = await import('../../src/plugins/host.js');
    await loadInstalledPlugins();

    const { autoPullProvider } = await import('../../src/opencode/catalog/auto-pull.js');
    await autoPullProvider('door-console-x', {});
    const call = (globalThis as any).__OCR_TEST_PLUGIN_PULL__;
    expect(call?.id).toBe('door-console-x');
    expect(call?.opts?.apiKey).toBeUndefined();
  });

  it('carries a plugin pull\'s stale-hide clears onto the entry', async () => {
    const pluginDir = path.join(scratch, 'acme-models');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'acme-models', name: 'acme-models', version: '0.0.1', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: ['acme-state'] })
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.js'),
      `export function createPlugin() {
  return {
    createProvider() { return {}; },
    async pullModels() {
      return { httpStatus: 200, body: { status: 'ok', success: true, pulled: 0, skipped: 3, cleared: 1 } };
    },
  };
}
`
    );
    writeProviderDefs({
      'acme-y': {
        name: 'Acme state (test)',
        settings: { baseURL: 'https://acme.example.com/v1' },
        protocols: ['acme-state'],
      },
    });
    saveConfig({ catalog: { autoPullPatterns: { 'acme-y': '*' } } });

    process.env.OCR_PLUGIN_SRC_DIR = scratch;
    const { loadInstalledPlugins } = await import('../../src/plugins/host.js');
    await loadInstalledPlugins();

    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const entries = await autoPullProviderModels();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      providerId: 'acme-y',
      mode: 'plugin',
      pulled: 0,
      skipped: 3,
      cleared: 1,
    });
  });
});
