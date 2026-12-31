import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import {
  DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS,
  FOLLOW_CATALOG_KEY_DEBOUNCE_MS,
  FOLLOW_CATALOG_POOL_DEBOUNCE_MS,
} from '../../src/config/defaults.js';
import { migrateConfig, toDiskConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { currentYaml } from '../helpers/current-config.js';
import { strToU8, zipSync } from 'fflate';
import {
  installPluginPackage,
  loadInstalledPlugins,
  applyPluginConfig,
  getPluginConfig,
  pluginsRoot,
} from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { createApiKey, deleteApiKey } from '../../src/auth/api-keys.js';
import { setGatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import { setGatewayChatServices } from '../../src/surfaces/gateway-chat.js';
import { getClientAdapter, setupClient } from '../../src/cli/clients/index.js';
import { clientActivitySnapshot, noteClientSetup, resetClientActivity } from '../../src/cli/clients/activity.js';
import { readJsonc, ROUTER_PROVIDER_ID } from '../../src/opencode/user-config.js';
import {
  _resetFollowCatalogSyncForTests,
  getFollowCatalogIssue,
  getFollowCatalogSyncState,
  isFollowCatalogAutoResyncEnabled,
  requestFollowCatalogSync,
  retryFollowCatalogPending,
  setFollowCatalogSyncRegistry,
  stampClientProfileMemory,
  clearClientProfileMemory,
} from '../../src/cli/clients/follow-catalog-sync.js';

/**
 * schemaVersion 6 — `client.autoResyncFollowCatalogs` layout row + kill switch.
 * Also covers the in-process sync module's enablement and memory stamp helpers
 * (full setupClient integration needs a hooked adapter fixture; that lives
 * elsewhere).
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-follow-sync-'));
process.env.XDG_CONFIG_HOME = path.join(sandbox, 'xdg');

function metadataRegistry(): ProviderRegistry {
  const model = {
    id: 'test-model',
    provider: 'test-provider',
    upstreamModel: 'test-model',
    pricing: { input: 1, output: 2, cacheRead: 0 },
    supportedReasoningEfforts: ['low', 'high'],
    maxOutputTokens: 100,
  };
  return {
    getAllModels: () => [model],
    tiersOf: () => ['plus'],
    getCombos: () => [],
    getVariantExposures: () => [],
    getModel: (id: string) => (id === model.id ? model : undefined),
    getModelsByUpstreamName: (id: string) => (id === model.upstreamModel ? [model] : []),
    getCandidateModelsForTier: (tier: string) => (tier === 'plus' ? [model] : []),
    getAutoAllowedTiers: () => ['plus'],
  } as unknown as ProviderRegistry;
}

function metadataCatalog(context: number, extraModels: Array<{ id: string; context: number }> = []) {
  return [
    {
      id: 'test-provider',
      name: 'Test Provider',
      models: [
        {
          id: 'test-model',
          name: 'Test Model',
          limit: { context, output: 100 },
          modalities: { input: ['text'] },
        },
        ...extraModels.map((model) => ({
          id: model.id,
          name: model.id,
          limit: { context: model.context, output: 100 },
          modalities: { input: ['text'] },
        })),
      ],
    },
  ] as any;
}

function installRefreshableGatewayPlugin(
  pluginId: string,
  refreshFile: string,
  hookFile?: string,
  extra?: { metadataIds?: string[]; omitModelsSchema?: boolean; includeApiKeyField?: boolean },
): void {
  installPluginPackage(
    zipSync({
      'plugin.json': strToU8(
        JSON.stringify({
          id: pluginId,
          name: pluginId,
          version: '1.0.0',
          apiVersion: SUPPORTED_PLUGIN_API,
          type: 'client-adapter',
          configSchema: [
            {
              key: 'modelListMode',
              type: 'enum',
              values: ['default', 'custom', 'follow'],
              default: 'custom',
              title: 'Mode',
            },
            ...(extra?.omitModelsSchema
              ? []
              : [
                  {
                    key: 'models',
                    type: 'string[]',
                    default: [],
                    title: 'Models',
                  },
                ]),
            ...(extra?.includeApiKeyField
              ? [
                  {
                    key: 'apiKey',
                    type: 'string',
                    control: 'apiKey',
                    title: 'Key',
                  },
                ]
              : []),
            {
              key: 'modelMappings',
              type: 'string[]',
              control: 'mappings',
              default: [],
              title: 'Mappings',
            },
          ],
        }),
      ),
      'index.js': strToU8(
        [
          "import fs from 'node:fs';",
          `const hookFile = ${JSON.stringify(hookFile ?? null)};`,
          'export function createPlugin() {',
          '  return {',
          '    clientAdapter: {',
          `      name: '${pluginId}-client',`,
          `      displayName: 'Test GW Surface Client',`,
          `      catalogPlugin: '${pluginId}',`,
          '      getConfigPath() { return ""; },',
          '      async getStatus() {',
          `        const hooked = hookFile ? fs.existsSync(hookFile) : true;`,
          `        return { name: '${pluginId}-client', displayName: 'Test GW Surface Client', configPath: '', exists: hooked, hooked, backupExists: false, details: '' };`,
          '      },',
          '      async setup() { return { success: true, message: "ok" }; },',
          '      async teardown() { return { success: true, message: "ok" }; },',
          ...(extra?.metadataIds
            ? [`      async modelMetadataIds() { return ${JSON.stringify(extra.metadataIds)}; },`]
            : []),
          '      async refreshModelSurface() {',
          `        fs.appendFileSync(${JSON.stringify(refreshFile)}, '1');`,
          '        return { success: true, message: "refreshed" };',
          '      },',
          '    },',
          '  };',
          '}',
        ].join('\n'),
      ),
    }),
  );
}

afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows busy temp — retry */
    }
  }
});

function load(yaml: string): ReturnType<typeof loadConfig> {
  const p = path.join(sandbox, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('client.autoResyncFollowCatalogs — schema v6', () => {
  it('defaults to ON when the section is absent', () => {
    const c = load('client:\n  port: 3999\n');
    expect(c.autoResyncFollowCatalogs).toBe(DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS);
    expect(c.autoResyncFollowCatalogs).toBe(true);
  });

  it('honours an explicit false', () => {
    const c = load('client:\n  port: 3999\n  autoResyncFollowCatalogs: false\n');
    expect(c.autoResyncFollowCatalogs).toBe(false);
  });

  it('round-trips through toDiskConfig / migrateConfig', () => {
    const disk = toDiskConfig({
      port: 3999,
      autoResyncFollowCatalogs: false,
    } as any);
    expect((disk as any).client?.autoResyncFollowCatalogs).toBe(false);
    const migrated = migrateConfig({ schemaVersion: 5, client: { port: 3999 } });
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.fromVersion).toBe(5);
    const twice = migrateConfig(migrated.disk);
    expect(twice.fromVersion).toBe(SCHEMA_VERSION);
  });
});

describe('follow-catalog-sync module', () => {
  beforeEach(() => {
    _resetFollowCatalogSyncForTests();
  });

  it('reports enabled from config (default ON)', () => {
    expect(isFollowCatalogAutoResyncEnabled()).toBe(loadConfig().autoResyncFollowCatalogs !== false);
    const state = getFollowCatalogSyncState();
    expect(state.enabled).toBe(isFollowCatalogAutoResyncEnabled());
    expect(Array.isArray(state.pending)).toBe(true);
    expect(Array.isArray(state.failed)).toBe(true);
    expect(Array.isArray(state.issues)).toBe(true);
  });

  it('stamps and clears clientProfileMemory', () => {
    stampClientProfileMemory('opencode', {
      modelMode: 'follow',
      apiKeyId: 'key-1',
    });
    expect(loadConfig().clientProfileMemory?.opencode?.modelMode).toBe('follow');
    expect(loadConfig().clientProfileMemory?.opencode?.apiKeyId).toBe('key-1');
    clearClientProfileMemory('opencode');
    expect(loadConfig().clientProfileMemory?.opencode).toBeUndefined();
  });

  it('clears stale profile fields when a console stamp omits them', () => {
    stampClientProfileMemory('opencode', {
      modelMode: 'custom',
      extraModels: ['test-model'],
      virtualModels: ['auto'],
      agentModels: { reviewer: 'test-model' },
    });
    stampClientProfileMemory('opencode', {
      modelMode: 'default',
      models: { main: 'auto' },
      agentModels: undefined,
      extraModels: undefined,
      virtualModels: undefined,
    });
    const entry = loadConfig().clientProfileMemory?.opencode;
    expect(entry?.modelMode).toBe('default');
    expect(entry?.models).toEqual({ main: 'auto' });
    expect(entry?.agentModels).toBeUndefined();
    expect(entry?.extraModels).toBeUndefined();
    expect(entry?.virtualModels).toBeUndefined();
    clearClientProfileMemory('opencode');
  });

  it('requestFollowCatalogSync is a no-op schedule when kill switch is off', async () => {
    const prev = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: false });
    try {
      expect(isFollowCatalogAutoResyncEnabled()).toBe(false);
      requestFollowCatalogSync({ reason: 'pool' });
      // Debounce fires async; give it a tick then assert no crash / empty pending.
      await Bun.sleep(50);
      expect(getFollowCatalogSyncState().pending).toEqual([]);
    } finally {
      saveConfig({ autoResyncFollowCatalogs: prev });
    }
  });

  it('a single key edit stays key-scoped; several coalesce into one pool pass', async () => {
    const prev = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    try {
      requestFollowCatalogSync({ reason: 'key', keyId: 'solo' });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(getFollowCatalogSyncState().lastRun?.reason).toBe('key');
      expect(getFollowCatalogSyncState().lastRun?.keyId).toBe('solo');

      // A dropped earlier keyId is the bug this pins: the debounce Set must
      // survive both adds, so two edits widen to a pool pass rather than
      // scheduling the last key only.
      requestFollowCatalogSync({ reason: 'key', keyId: 'first' });
      requestFollowCatalogSync({ reason: 'key', keyId: 'second' });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(getFollowCatalogSyncState().lastRun?.reason).toBe('pool');
      expect(getFollowCatalogSyncState().lastRun?.keyId).toBeUndefined();
    } finally {
      saveConfig({ autoResyncFollowCatalogs: prev });
    }
  });

  it('an empty retry answers a zero run instead of a full pass', async () => {
    // No issues are open, so a pass must not be scheduled at all: a full pool
    // pass would re-setup every follow client and, with the registry unset in
    // this process, would surface as registry_unavailable.
    const run = await retryFollowCatalogPending();
    expect(run.synced).toBe(0);
    expect(run.skipped).toBe(0);
    expect(run.failed).toBe(0);
    expect(run.errors).toEqual([]);
    expect(getFollowCatalogSyncState().lastRun).toBeUndefined();
  });

  it('skips gateway plugin follow sync and clears stale issues when linked client is not hooked', async () => {
    const pluginId = 'test-gw-follow';
    const flagFile = path.join(sandbox, 'gw-hooked.txt');
    fs.writeFileSync(flagFile, '0', 'utf8');
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });

    installPluginPackage(
      zipSync({
        'plugin.json': strToU8(
          JSON.stringify({
            id: pluginId,
            name: pluginId,
            version: '1.0.0',
            apiVersion: SUPPORTED_PLUGIN_API,
            type: 'client-adapter',
            configSchema: [
              {
                key: 'modelListMode',
                type: 'enum',
                values: ['default', 'follow'],
                default: 'default',
                title: 'Mode',
              },
              {
                key: 'models',
                type: 'string[]',
                default: [],
                title: 'Models',
              },
              {
                key: 'apiKey',
                type: 'string',
                control: 'apiKey',
                title: 'Key',
              },
            ],
          }),
        ),
        'index.js': strToU8(
          [
            "import fs from 'node:fs';",
            'export function createPlugin() {',
            '  return {',
            '    clientAdapter: {',
            `      name: '${pluginId}-client',`,
            `      displayName: 'Test GW Client',`,
            `      catalogPlugin: '${pluginId}',`,
            '      getConfigPath() { return ""; },',
            '      async getStatus() {',
            `        const hooked = fs.readFileSync(${JSON.stringify(flagFile)}, 'utf8').trim() === '1';`,
            `        return { name: '${pluginId}-client', displayName: 'Test GW Client', configPath: '', exists: hooked, hooked, backupExists: false, details: '' };`,
            '      },',
            '      async setup() { return { success: true, message: "ok" }; },',
            '      async teardown() { return { success: true, message: "ok" }; },',
            '    },',
            '  };',
            '}',
          ].join('\n'),
        ),
      }),
    );

    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, { modelListMode: 'follow', apiKey: 'missing-key' });
      setFollowCatalogSyncRegistry(new ProviderRegistry(loadConfig()));

      // Unhooked: must skip instead of failing with api_key_unusable.
      requestFollowCatalogSync({ reason: 'key', keyId: 'missing-key' });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(getFollowCatalogSyncState().failed).toEqual([]);
      expect(getFollowCatalogIssue(pluginId)).toBeUndefined();
      expect(getFollowCatalogSyncState().lastRun?.skipped).toBeGreaterThanOrEqual(1);

      // Hooked: now reports api_key_unusable.
      fs.writeFileSync(flagFile, '1', 'utf8');
      requestFollowCatalogSync({ reason: 'key', keyId: 'missing-key' });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(getFollowCatalogSyncState().failed).toContain(pluginId);
      expect(getFollowCatalogIssue(pluginId)?.reason).toBe('api_key_unusable');

      // Unhooked again: clears the stale gateway issue.
      fs.writeFileSync(flagFile, '0', 'utf8');
      requestFollowCatalogSync({ reason: 'key', keyId: 'missing-key' });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(getFollowCatalogSyncState().failed).toEqual([]);
      expect(getFollowCatalogIssue(pluginId)).toBeUndefined();
    } finally {
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('refreshes a gateway plugin model surface when metadata changes with identical ids', async () => {
    const pluginId = 'test-gw-meta';
    const refreshFile = path.join(sandbox, 'gw-meta-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installPluginPackage(
      zipSync({
        'plugin.json': strToU8(
          JSON.stringify({
            id: pluginId,
            name: pluginId,
            version: '1.0.0',
            apiVersion: SUPPORTED_PLUGIN_API,
            type: 'client-adapter',
            configSchema: [
              {
                key: 'modelListMode',
                type: 'enum',
                values: ['default', 'follow'],
                default: 'default',
                title: 'Mode',
              },
              {
                key: 'models',
                type: 'string[]',
                default: [],
                title: 'Models',
              },
              {
                key: 'apiKey',
                type: 'string',
                control: 'apiKey',
                title: 'Key',
              },
            ],
          }),
        ),
        'index.js': strToU8(
          [
            "import fs from 'node:fs';",
            'export function createPlugin() {',
            '  return {',
            '    clientAdapter: {',
            `      name: '${pluginId}-client',`,
            `      displayName: 'Test GW Meta Client',`,
            `      catalogPlugin: '${pluginId}',`,
            '      getConfigPath() { return ""; },',
            '      async getStatus() {',
            `        return { name: '${pluginId}-client', displayName: 'Test GW Meta Client', configPath: '', exists: true, hooked: true, backupExists: false, details: '' };`,
            '      },',
            '      async setup() { return { success: true, message: "ok" }; },',
            '      async teardown() { return { success: true, message: "ok" }; },',
            '      async refreshModelSurface() {',
            `        fs.appendFileSync(${JSON.stringify(refreshFile)}, '1');`,
            '        return { success: true, message: "refreshed" };',
            '      },',
            '    },',
            '  };',
            '}',
          ].join('\n'),
        ),
      }),
    );

    const created = createApiKey({
      name: 'gw-meta',
      modelAccess: { mode: 'allow', models: ['test-model'] },
    });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    let context = 1000;
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(context) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, { modelListMode: 'follow', apiKey: key.id });

      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);
      expect(getFollowCatalogSyncState().lastRun?.synced).toBe(1);

      context = 1234;
      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(2);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('refreshes a custom gateway surface when an explicit model metadata changes without rewriting config', async () => {
    const pluginId = 'test-gw-custom-meta';
    const refreshFile = path.join(sandbox, 'gw-custom-meta-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile);
    const registry = metadataRegistry();
    let context = 1000;
    setGatewayMetaDeps(() => ({
      registry,
      catalogList: async () =>
        metadataCatalog(context, [{ id: 'pin-model', context: 5000 }]),
    }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, {
        modelListMode: 'custom',
        models: ['test-model'],
        modelMappings: ['gemini-3=pin-model#Gemini'],
      });

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);

      context = 1234;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(2);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
      expect(getPluginConfig(pluginId)?.values.models).toEqual(['test-model']);
      expect(getPluginConfig(pluginId)?.values.modelMappings).toEqual([
        'gemini-3=pin-model#Gemini',
      ]);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('refreshes a custom gateway surface when a gateway capability changes with identical ids', async () => {
    const pluginId = 'test-gw-capability-meta';
    const refreshFile = path.join(sandbox, 'gw-capability-meta-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile);
    const registry = metadataRegistry();
    const model = registry.getModel('test-model') as { defaultEffort?: string };
    model.defaultEffort = 'low';
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(1000) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, {
        modelListMode: 'custom',
        models: ['test-model'],
      });

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);

      model.defaultEffort = 'high';
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(2);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('refreshes a default gateway surface when a mapping target model metadata changes', async () => {
    const pluginId = 'test-gw-map-meta';
    const refreshFile = path.join(sandbox, 'gw-map-meta-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile);
    const registry = metadataRegistry();
    let pinContext = 5000;
    setGatewayMetaDeps(() => ({
      registry,
      catalogList: async () =>
        metadataCatalog(1000, [{ id: 'pin-model', context: pinContext }]),
    }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, {
        modelListMode: 'default',
        modelMappings: ['gemini-3=pin-model#Gemini'],
      });

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);

      pinContext = 900;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(2);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
      expect(getPluginConfig(pluginId)?.values.modelMappings).toEqual([
        'gemini-3=pin-model#Gemini',
      ]);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('does not refresh a default/custom gateway surface when the linked adapter is unhooked', async () => {
    const pluginId = 'test-gw-unhooked-meta';
    const refreshFile = path.join(sandbox, 'gw-unhooked-meta-refresh.txt');
    const hookFile = path.join(sandbox, 'gw-unhooked-meta-hook.txt');
    fs.rmSync(refreshFile, { force: true });
    fs.rmSync(hookFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile, hookFile);
    const registry = metadataRegistry();
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(1000) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, {
        modelListMode: 'custom',
        models: ['test-model'],
      });

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.existsSync(refreshFile)).toBe(false);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
      expect(getPluginConfig(pluginId)?.values.models).toEqual(['test-model']);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(hookFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('refreshes a gateway surface when a linked adapter metadata id drifts outside selection', async () => {
    const pluginId = 'test-gw-adapter-extra-meta';
    const refreshFile = path.join(sandbox, 'gw-adapter-extra-meta-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile, undefined, {
      metadataIds: ['test-model', 'extra-model'],
    });
    const registry = metadataRegistry();
    let extraContext = 5000;
    setGatewayMetaDeps(() => ({
      registry,
      catalogList: async () =>
        metadataCatalog(1000, [{ id: 'extra-model', context: extraContext }]),
    }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      await applyPluginConfig(pluginId, {
        modelListMode: 'custom',
        models: ['test-model'],
      });

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(1);

      extraContext = 6500;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.readFileSync(refreshFile, 'utf8').length).toBe(2);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(0);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('rewrites a follow client when model metadata changes with identical ids', async () => {
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const created = createApiKey({
      name: 'follow-meta',
      modelAccess: { mode: 'allow', models: ['test-model'] },
    });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    let context = 1000;
    let catalogFails = false;
    setGatewayMetaDeps(() => ({
      registry,
      catalogList: async () => {
        if (catalogFails) throw new Error('catalog offline');
        return metadataCatalog(context);
      },
    }));
    setFollowCatalogSyncRegistry(registry);
    try {
      const setup = await setupClient('opencode', {
        apiKey: key.key,
        models: { main: 'test-model' },
        extraModels: ['test-model'],
        virtualModels: [],
      });
      expect(setup.success).toBe(true);
      stampClientProfileMemory('opencode', {
        modelMode: 'follow',
        apiKeyId: key.id,
        models: { main: 'test-model' },
        extraModels: ['test-model'],
        virtualModels: [],
      });
      const cfgPath = getClientAdapter('opencode')!.getConfigPath();
      const configContext = () =>
        readJsonc(cfgPath)?.providers?.[ROUTER_PROVIDER_ID]?.models?.['test-model']?.limit?.context;

      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      // Real debounce timer + async setup/fs I/O; fake timers cannot await the
      // adapter's filesystem work without masking the integration path.
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(configContext()).toBe(1000);

      context = 1234;
      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(configContext()).toBe(1234);
      expect(getFollowCatalogSyncState().lastRun?.synced).toBe(1);

      catalogFails = true;
      context = 9999;
      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(configContext()).toBe(1234);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(1);
      expect(getFollowCatalogIssue('opencode')?.reason).toContain('catalog offline');
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      clearClientProfileMemory('opencode');
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
    }
  });

  it('refreshes custom snapshot metadata on a pool rebuild without changing its list', async () => {
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const created = createApiKey({ name: 'custom-meta' });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    let context = 1000;
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(context) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      const setup = await setupClient('opencode', {
        apiKey: key.key,
        models: { main: 'test-model' },
        extraModels: ['test-model'],
        virtualModels: [],
      });
      expect(setup.success).toBe(true);
      stampClientProfileMemory('opencode', {
        modelMode: 'custom',
        apiKeyId: key.id,
        models: { main: 'test-model' },
        extraModels: ['test-model'],
        virtualModels: [],
      });
      const cfgPath = getClientAdapter('opencode')!.getConfigPath();
      const configContext = () =>
        readJsonc(cfgPath)?.providers?.[ROUTER_PROVIDER_ID]?.models?.['test-model']?.limit?.context;

      requestFollowCatalogSync({ reason: 'pool' });
      // Same real-timer integration reason as the follow metadata test.
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(configContext()).toBe(1000);

      context = 1234;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(configContext()).toBe(1234);
      expect(getFollowCatalogSyncState().lastRun?.synced).toBe(1);
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      clearClientProfileMemory('opencode');
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
    }
  });

  it('fingerprints implicit auto when a custom hook has an empty recorded model list', async () => {
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const pi = getClientAdapter('pi')!;
    const piDir = path.join(sandbox, 'pi-implicit-auto');
    fs.mkdirSync(piDir, { recursive: true });
    const configPath = path.join(piDir, 'models.json');
    const originalConfigPath = pi.getConfigPath;
    const originalGetStatus = pi.getStatus;
    pi.getConfigPath = () => configPath;
    pi.getStatus = (async () => ({
      name: 'pi',
      displayName: 'Pi',
      configPath,
      exists: true,
      hooked: true,
      backupExists: false,
      details: '',
      modelSlots: [],
    })) as typeof pi.getStatus;
    const created = createApiKey({ name: 'implicit-auto' });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    const model = registry.getModel('test-model') as { maxOutputTokens?: number };
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(1000) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      const setup = await setupClient('pi', {
        apiKey: key.key,
        models: {},
        extraModels: [],
        virtualModels: [],
      });
      expect(setup.success).toBe(true);
      stampClientProfileMemory('pi', {
        modelMode: 'custom',
        apiKeyId: key.id,
        models: {},
        extraModels: [],
        virtualModels: [],
      });
      const autoEntry = () =>
        JSON.parse(fs.readFileSync(configPath, 'utf8')).providers['omnicell-router'].models
          .find((m: any) => m.id === 'auto');
      expect(autoEntry().maxTokens).toBe(100);

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(autoEntry().maxTokens).toBe(100);

      model.maxOutputTokens = 200;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(autoEntry().maxTokens).toBe(200);
      expect(getFollowCatalogSyncState().lastRun?.synced).toBe(1);
    } finally {
      pi.getConfigPath = originalConfigPath;
      pi.getStatus = originalGetStatus;
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      clearClientProfileMemory('pi');
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(piDir, { recursive: true, force: true });
    }
  });

  it('refreshes a default-mode client when metadata changes with identical ids', async () => {
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const claude = getClientAdapter('claude')!;
    const configPath = path.join(sandbox, 'claude-default-meta.json');
    const originalConfigPath = claude.getConfigPath;
    claude.getConfigPath = () => configPath;
    const created = createApiKey({ name: 'default-meta' });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    let context = 1000;
    let pinContext = 5000;
    const catalog = () => {
      const base = metadataCatalog(context)[0];
      return [{
        ...base,
        models: [
          ...base.models,
          {
            id: 'pin-model',
            name: 'Pin Model',
            limit: { context: pinContext, output: 100 },
            modalities: { input: ['text'] },
          },
        ],
      }];
    };
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => catalog() }));
    setFollowCatalogSyncRegistry(registry);
    try {
      const setup = await setupClient('claude', {
        apiKey: key.key,
        models: { main: 'test-model' },
      });
      expect(setup.success).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000');
      // An existing slot pin the console memory does not select: replay leaves
      // it untouched, but its metadata still belongs in the sync fingerprint.
      const seeded = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      seeded.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'pin-model';
      fs.writeFileSync(configPath, JSON.stringify(seeded, null, 2), 'utf8');
      stampClientProfileMemory('claude', {
        modelMode: 'default',
        apiKeyId: key.id,
        models: { main: 'test-model' },
      });
      noteClientSetup('claude', 424242);
      requestFollowCatalogSync({ reason: 'pool' });
      // Real debounce timer + adapter fs work; see the other metadata tests.
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000');
      expect(clientActivitySnapshot().claude?.lastSetupAt).toBe(424242);

      pinContext = 900;
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      const env = JSON.parse(fs.readFileSync(configPath, 'utf8')).env;
      expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('900');
      expect(env.ANTHROPIC_MODEL).toBe('test-model');
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('pin-model');
      expect(clientActivitySnapshot().claude?.lastSetupAt).toBe(424242);
      expect(getFollowCatalogSyncState().lastRun?.synced).toBe(1);
    } finally {
      claude.getConfigPath = originalConfigPath;
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      clearClientProfileMemory('claude');
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      resetClientActivity();
      fs.rmSync(configPath, { force: true });
      fs.rmSync(`${configPath}.bak.ocr`, { force: true });
    }
  });

  it('normalizes a legacy 262144 memory context window when replaying auto sync', async () => {
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const claude = getClientAdapter('claude')!;
    const configPath = path.join(sandbox, 'claude-legacy-context.json');
    const originalConfigPath = claude.getConfigPath;
    claude.getConfigPath = () => configPath;
    const created = createApiKey({ name: 'legacy-context' });
    expect(created.success).toBe(true);
    const key = created.data!;
    const registry = metadataRegistry();
    setGatewayMetaDeps(() => ({
      registry,
      catalogList: async () => metadataCatalog(300_000),
    }));
    setFollowCatalogSyncRegistry(registry);
    try {
      const setup = await setupClient('claude', {
        apiKey: key.key,
        models: { main: 'test-model' },
        contextWindow: 300_000,
      });
      expect(setup.success).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('300000');
      stampClientProfileMemory('claude', {
        modelMode: 'default',
        apiKeyId: key.id,
        models: { main: 'test-model' },
        contextWindow: 262_144,
      });
      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('200000');
    } finally {
      claude.getConfigPath = originalConfigPath;
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      clearClientProfileMemory('claude');
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(configPath, { force: true });
      fs.rmSync(`${configPath}.bak.ocr`, { force: true });
    }
  });

  it('reports a gateway catalog projection failure and does not materialize a stale surface', async () => {
    const pluginId = 'test-gw-catalog-failure';
    const refreshFile = path.join(sandbox, 'gw-catalog-failure-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    installRefreshableGatewayPlugin(pluginId, refreshFile);
    const registry = metadataRegistry();
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(1000) }));
    setFollowCatalogSyncRegistry(registry);
    setGatewayChatServices({
      refreshCatalog: async () => {
        throw new Error('catalog projection: source unavailable');
      },
    } as never);
    try {
      await loadInstalledPlugins();
      const applied = await applyPluginConfig(pluginId, {
        modelListMode: 'custom',
        models: ['test-model'],
      });
      expect(applied.warnings.some((w) => w.includes('catalog projection'))).toBe(true);

      requestFollowCatalogSync({ reason: 'pool' });
      await Bun.sleep(FOLLOW_CATALOG_POOL_DEBOUNCE_MS + 150);
      expect(fs.existsSync(refreshFile)).toBe(false);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(1);
      expect(getFollowCatalogIssue(pluginId)?.reason).toContain('catalog projection refresh failed');
    } finally {
      setGatewayChatServices(undefined);
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });

  it('fails a follow gateway sync before refreshing when plugin config write warns', async () => {
    const pluginId = 'test-gw-follow-warn';
    const refreshFile = path.join(sandbox, 'gw-follow-warn-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    const prevAuto = loadConfig().autoResyncFollowCatalogs;
    saveConfig({ autoResyncFollowCatalogs: true });
    const created = createApiKey({ name: 'gw-follow-warn' });
    expect(created.success).toBe(true);
    const key = created.data!;
    installRefreshableGatewayPlugin(pluginId, refreshFile, undefined, {
      omitModelsSchema: true,
      includeApiKeyField: true,
    });
    const registry = metadataRegistry();
    setGatewayMetaDeps(() => ({ registry, catalogList: async () => metadataCatalog(1000) }));
    setFollowCatalogSyncRegistry(registry);
    try {
      await loadInstalledPlugins();
      const applied = await applyPluginConfig(pluginId, {
        modelListMode: 'follow',
        apiKey: key.id,
      });
      expect(applied.warnings).toEqual([]);

      requestFollowCatalogSync({ reason: 'key', keyId: key.id });
      await Bun.sleep(FOLLOW_CATALOG_KEY_DEBOUNCE_MS + 150);
      expect(fs.existsSync(refreshFile)).toBe(false);
      expect(getFollowCatalogSyncState().lastRun?.failed).toBe(1);
      expect(getFollowCatalogIssue(pluginId)?.reason).toContain("unknown key 'models'");
    } finally {
      setGatewayMetaDeps(undefined);
      setFollowCatalogSyncRegistry(undefined);
      deleteApiKey(key.id);
      saveConfig({ autoResyncFollowCatalogs: prevAuto });
      fs.rmSync(refreshFile, { force: true });
      fs.rmSync(path.join(pluginsRoot(), `${pluginId}.zip`), { force: true });
      fs.rmSync(path.join(pluginsRoot(), 'unpacked', pluginId), { recursive: true, force: true });
      await loadInstalledPlugins();
    }
  });
});
