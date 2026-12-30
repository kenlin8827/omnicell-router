import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import {
  applyPluginConfig,
  installPluginPackage,
  loadInstalledPlugins,
  pluginsRoot,
} from '../../src/plugins/host.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { setGatewayChatServices } from '../../src/surfaces/gateway-chat.js';

const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

function installPlugin(id: string, manifest: Record<string, unknown>, entry: string): void {
  installPluginPackage(
    zipSync({
      'plugin.json': strToU8(
        JSON.stringify({ id, name: id, version: '1.0.0', apiVersion: SUPPORTED_PLUGIN_API, ...manifest })
      ),
      'index.js': strToU8(entry),
    })
  );
}

async function cleanupPlugin(id: string): Promise<void> {
  fs.rmSync(path.join(pluginsRoot(), `${id}.zip`), { force: true });
  fs.rmSync(path.join(pluginsRoot(), 'unpacked', id), { recursive: true, force: true });
  await loadInstalledPlugins();
}

describe('plugin catalog projection refresh failures', () => {
  afterEach(() => {
    setGatewayChatServices(undefined);
  });

  it('skips onConfigChange when the catalog projection cannot be refreshed', async () => {
    const id = 'skip-hook-gateway';
    const hookFile = path.join(pluginsRoot(), 'skip-hook-gateway-hook.txt');
    fs.rmSync(hookFile, { force: true });
    installPlugin(
      id,
      {
        type: 'client-gateway',
        hosts: ['skip-hook.example.test'],
        configSchema: [{ key: 'mode', type: 'string', default: 'a', title: 'Mode' }],
      },
      [
        "import fs from 'node:fs';",
        `const hookFile = ${JSON.stringify(hookFile)};`,
        'export function createPlugin() {',
        '  return {',
        "    hosts: ['skip-hook.example.test'],",
        '    match() { return true; },',
        '    handle(_req, res) { res.statusCode = 204; res.end(); },',
        "    async onConfigChange() { fs.appendFileSync(hookFile, '1'); },",
        '  };',
        '}',
      ].join('\n')
    );
    await loadInstalledPlugins();
    try {
      setGatewayChatServices({
        refreshCatalog: async () => {
          throw new Error('catalog offline');
        },
      } as never);
      const failed = await applyPluginConfig(id, { mode: 'b' });
      expect(failed.warnings.some((warning) => warning.includes('catalog projection'))).toBe(true);
      expect(fs.existsSync(hookFile)).toBe(false);

      setGatewayChatServices(undefined);
      const ok = await applyPluginConfig(id, { mode: 'c' });
      expect(ok.warnings).toEqual([]);
      expect(fs.readFileSync(hookFile, 'utf8')).toBe('1');
    } finally {
      fs.rmSync(hookFile, { force: true });
      await cleanupPlugin(id);
    }
  });

  it('reports client surface refresh failures on the console plugin config route', async () => {
    const id = 'console-refresh-adapter';
    const refreshFile = path.join(pluginsRoot(), 'console-refresh-adapter-refresh.txt');
    fs.rmSync(refreshFile, { force: true });
    installPlugin(
      id,
      {
        type: 'client-adapter',
        configSchema: [{ key: 'mode', type: 'string', default: 'a', title: 'Mode' }],
      },
      [
        "import fs from 'node:fs';",
        `const refreshFile = ${JSON.stringify(refreshFile)};`,
        'export function createPlugin() {',
        '  return {',
        '    clientAdapter: {',
        `      name: '${id}-client',`,
        "      displayName: 'Console Refresh Adapter',",
        `      catalogPlugin: '${id}',`,
        '      getConfigPath() { return ""; },',
        "      async getStatus() { return { name: 'console-refresh-adapter-client', displayName: 'Console Refresh Adapter', configPath: '', exists: true, hooked: true, backupExists: false, details: '' }; },",
        '      async setup() { return { success: true, message: "ok" }; },',
        '      async teardown() { return { success: true, message: "ok" }; },',
        '      async refreshModelSurface() {',
        "        fs.appendFileSync(refreshFile, '1');",
        '        return { success: true, message: "refreshed" };',
        '      },',
        '    },',
        '  };',
        '}',
      ].join('\n')
    );
    await loadInstalledPlugins();
    try {
      setGatewayChatServices({
        refreshCatalog: async () => {
          throw new Error('catalog offline');
        },
      } as never);
      const failed = await app.inject({
        method: 'PUT',
        url: `/api/admin/plugins/${id}/config`,
        payload: { values: { mode: 'custom' } },
      });
      expect(failed.statusCode).toBe(200);
      const failedBody = failed.json() as {
        status: string;
        warnings: string[];
        surfaces: Array<{ client: string; ok: boolean; message: string }>;
      };
      expect(failedBody.status).toBe('ok');
      expect(failedBody.warnings.some((warning) => warning.includes('catalog projection'))).toBe(true);
      expect(failedBody.surfaces).toEqual([
        {
          client: `${id}-client`,
          ok: false,
          message: expect.stringMatching(/^catalog projection unavailable:/),
        },
      ]);
      expect(fs.existsSync(refreshFile)).toBe(false);

      setGatewayChatServices(undefined);
      const ok = await app.inject({
        method: 'PUT',
        url: `/api/admin/plugins/${id}/config`,
        payload: { values: { mode: 'follow' } },
      });
      expect(ok.statusCode).toBe(200);
      const okBody = ok.json() as {
        warnings: string[];
        surfaces: Array<{ client: string; ok: boolean; message: string }>;
      };
      expect(okBody.warnings).toEqual([]);
      expect(okBody.surfaces).toEqual([
        { client: `${id}-client`, ok: true, message: 'refreshed' },
      ]);
      expect(fs.readFileSync(refreshFile, 'utf8')).toBe('1');
    } finally {
      fs.rmSync(refreshFile, { force: true });
      await cleanupPlugin(id);
    }
  });
});
