import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GeminiCliClientAdapter, resolveGeminiSettingsPath } from '../../src/cli/clients/gemini-cli.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { readJsonc, patchJsonc } from '../../src/opencode/user-config.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';

const ORIGINAL_SETTINGS = `// user comment — must survive every adapter write
{
  "theme": "dark",
  "security": {
    "auth": {
      "selectedType": "oauth-personal"
    }
  },
  "model": {
    "name": "gemini-2.5-pro"
  }
}
`;

const BLOCK_START = '# >>> omnicell-router >>>';
const BLOCK_END = '# <<< omnicell-router <<<';

describe('Gemini CLI client adapter', () => {
  let tmpDir: string;
  let configPath: string;
  let envPath: string;
  let adapter: GeminiCliClientAdapter;
  let savedGeminiHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gemini-test-'));
    configPath = path.join(tmpDir, 'settings.json');
    envPath = path.join(tmpDir, '.env');
    adapter = new GeminiCliClientAdapter();
    adapter.getConfigPath = () => configPath;
    savedGeminiHome = process.env.GEMINI_CLI_HOME;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    if (savedGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = savedGeminiHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the exact settings + managed .env schema and preserves unrelated keys/comments', async () => {
    const gwPort = defaultGatewayPort();
    fs.writeFileSync(configPath, ORIGINAL_SETTINGS, 'utf8');
    fs.writeFileSync(envPath, 'FOO=bar\n', 'utf8');

    const res = await adapter.setup({
      port: gwPort,
      models: { main: 'pro' },
      apiKey: 'ocr-key-123',
      extraModels: ['ignored/extra'],
      virtualModels: ['lite'],
    });
    expect(res.success).toBe(true);

    const settings = readJsonc(configPath);
    expect(settings.security.auth.selectedType).toBe('gemini-api-key');
    expect(settings.model.name).toBe('pro');
    expect(settings.theme).toBe('dark');
    expect(Object.keys(settings).sort()).toEqual(['model', 'modelConfigs', 'security', 'theme']);
    expect(Object.keys(settings.modelConfigs.modelDefinitions).sort()).toEqual(['ignored/extra', 'lite', 'pro']);
    expect(settings.modelConfigs.modelDefinitions.pro).toEqual({
      displayName: 'pro',
      tier: 'custom',
      family: 'custom',
      isPreview: false,
      isVisible: true,
      dialogDescription: 'OmniCellRouter',
    });
    expect(settings.modelConfigs.modelIdResolutions).toEqual({
      pro: { default: 'pro' },
      lite: { default: 'lite' },
      'ignored/extra': { default: 'ignored/extra' },
    });
    expect(fs.readFileSync(configPath, 'utf8')).toContain('// user comment — must survive every adapter write');

    const envRaw = fs.readFileSync(envPath, 'utf8');
    expect(envRaw).toContain('FOO=bar');
    const expectedBlock = [
      BLOCK_START,
      'GEMINI_API_KEY=ocr-key-123',
      `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${gwPort}`,
      'GEMINI_API_KEY_AUTH_MECHANISM=bearer',
      BLOCK_END,
    ].join('\n');
    expect(envRaw).toContain(expectedBlock);

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_SETTINGS);
    expect(fs.readFileSync(`${envPath}.bak.ocr`, 'utf8')).toBe('FOO=bar\n');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'pro', default: 'auto' }]);
    expect(status.extraModels).toEqual(['ignored/extra']);
    expect(status.artifacts).toEqual([{ path: envPath, exists: true }]);
    expect(status.details).toContain(`http://127.0.0.1:${gwPort}`);
    expect(status.details).toContain('3 model(s)');
    expect(status.details).toContain('trusted folders');
  });

  it('display names stay unique across providers while tier aliases keep their bare id', async () => {
    const stub = {
      getModel: () => undefined,
      getModelsByUpstreamName: () => [],
      getCombos: () => [],
      getVariantExposures: () => [],
    } as unknown as ProviderRegistry;
    const deps: GatewayMetaDeps = {
      registry: stub,
      catalogList: async () => [
        {
          id: 'acme', custom: true, connected: true, sources: [],
          models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' } as any],
        },
        {
          id: 'zeta', custom: true, connected: true, sources: [],
          models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' } as any],
        },
      ],
    };
    setGatewayMetaDeps(() => deps);

    await adapter.setup({
      port: defaultGatewayPort(),
      models: { main: 'acme/glm-5.3-flash' },
      apiKey: 'ocr-key',
      virtualModels: ['lite'],
      extraModels: ['zeta/glm-5.3-flash'],
    });

    const defs = readJsonc(configPath).modelConfigs.modelDefinitions;
    expect(defs['acme/glm-5.3-flash'].displayName).toBe('GLM-5.3-Flash · acme');
    expect(defs['zeta/glm-5.3-flash'].displayName).toBe('GLM-5.3-Flash · zeta');
    expect(defs.lite.displayName).toBe('lite');
  });

  it('repeat setup preserves the first backup, updates port/model, and keeps the previous key', async () => {
    const gwPort = defaultGatewayPort();
    const laterPort = gwPort === 5555 ? 5556 : 5555;
    fs.writeFileSync(configPath, ORIGINAL_SETTINGS, 'utf8');
    fs.writeFileSync(envPath, 'FOO=bar\n', 'utf8');

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, apiKey: 'first-key' });
    const firstStatus = await adapter.getStatus();
    expect(firstStatus.details).toContain(`Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}, 5 model(s))`);
    expect(firstStatus.modelSlots[0].value).toBe('auto');
    expect(firstStatus.extraModels).toEqual([]);
    expect(Object.keys(readJsonc(configPath).modelConfigs.modelDefinitions)).toEqual(
      ['auto', 'lite', 'plus', 'pro', 'ultra'],
    );

    const second = await adapter.setup({ port: laterPort, models: { main: 'pro' } });
    expect(second.success).toBe(true);

    // First snapshot untouched across the repeat setup.
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_SETTINGS);
    expect(fs.readFileSync(`${envPath}.bak.ocr`, 'utf8')).toBe('FOO=bar\n');

    const envRaw = fs.readFileSync(envPath, 'utf8');
    expect(envRaw).toContain('GEMINI_API_KEY=first-key');
    expect(envRaw).toContain(`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${laterPort}`);
    expect(envRaw.match(new RegExp(BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))?.length).toBe(1);
    expect(readJsonc(configPath).model.name).toBe('pro');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.details).toContain(`http://127.0.0.1:${laterPort}`);
    expect(status.details).toContain('re-apply setup');
  });

  it('keeps user-owned model definitions and drops stale OCR entries on repeat setup', async () => {
    const original = JSON.stringify({
      modelConfigs: {
        modelDefinitions: {
          'my-model': { displayName: 'Mine', tier: 'custom', family: 'custom', isVisible: true, dialogDescription: 'my note' },
          'old-ocr': { displayName: 'old-ocr', tier: 'custom', family: 'custom', isVisible: true, dialogDescription: 'OmniCellRouter' },
        },
        modelIdResolutions: {
          'my-model': { default: 'my-model' },
          'old-ocr': { default: 'old-ocr' },
        },
      },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');

    const res = await adapter.setup({
      port: defaultGatewayPort(),
      models: { main: 'gpt-x' },
      virtualModels: [],
      extraModels: ['claude-y'],
      apiKey: 'k',
    });
    expect(res.success).toBe(true);

    const settings = readJsonc(configPath);
    expect(Object.keys(settings.modelConfigs.modelDefinitions).sort()).toEqual(['claude-y', 'gpt-x', 'my-model']);
    expect(settings.modelConfigs.modelDefinitions['my-model'].dialogDescription).toBe('my note');
    expect(Object.hasOwn(settings.modelConfigs.modelDefinitions, 'old-ocr')).toBe(false);
    expect(settings.modelConfigs.modelIdResolutions).toEqual({
      'my-model': { default: 'my-model' },
      'gpt-x': { default: 'gpt-x' },
      'claude-y': { default: 'claude-y' },
    });

    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('gpt-x');
    expect(status.extraModels).toEqual(['claude-y']);
    expect(status.details).toContain('2 model(s)');
  });

  it('reports the main slot of a legacy hook that has no model list yet', async () => {
    const gwPort = defaultGatewayPort();
    fs.writeFileSync(configPath, JSON.stringify({ model: { name: 'gemini-2.5-pro' } }), 'utf8');
    fs.writeFileSync(envPath, [
      BLOCK_START,
      'GEMINI_API_KEY=k',
      `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${gwPort}`,
      'GEMINI_API_KEY_AUTH_MECHANISM=bearer',
      BLOCK_END,
      '',
    ].join('\n'), 'utf8');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('gemini-2.5-pro');
    expect(status.extraModels).toEqual([]);
    expect(status.details).toContain(`Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}, 1 model(s))`);
  });

  it('teardown strips only OCR model entries and keeps user definitions', async () => {
    await adapter.setup({
      port: 4321,
      models: { main: 'pro' },
      virtualModels: [],
      extraModels: ['gpt-x'],
      apiKey: 'k',
    });
    // The user adds their own definition after setup (no backup exists).
    patchJsonc(configPath, ['modelConfigs', 'modelDefinitions', 'my-model'], {
      displayName: 'Mine',
      tier: 'custom',
      family: 'custom',
      isVisible: true,
    });
    patchJsonc(configPath, ['modelConfigs', 'modelIdResolutions', 'my-model'], { default: 'my-model' });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const settings = readJsonc(configPath);
    expect(settings.modelConfigs.modelDefinitions).toEqual({
      'my-model': { displayName: 'Mine', tier: 'custom', family: 'custom', isVisible: true },
    });
    expect(settings.modelConfigs.modelIdResolutions).toEqual({ 'my-model': { default: 'my-model' } });
    expect(Object.hasOwn(settings, 'model')).toBe(false);
    expect(Object.hasOwn(settings, 'security')).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown restores original files when backups exist', async () => {
    fs.writeFileSync(configPath, ORIGINAL_SETTINGS, 'utf8');
    fs.writeFileSync(envPath, 'FOO=bar\n', 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect((await adapter.getStatus()).hooked).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(ORIGINAL_SETTINGS);
    expect(fs.readFileSync(envPath, 'utf8')).toBe('FOO=bar\n');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.existsSync(`${envPath}.bak.ocr`)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips the hook and deletes files created by setup when no backup exists', async () => {
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(envPath)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(envPath)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('setup refuses to overwrite an unparseable settings.json', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4321, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('Could not parse Gemini CLI config');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.existsSync(envPath)).toBe(false);
  });

  it('path resolution honors GEMINI_CLI_HOME', () => {
    process.env.GEMINI_CLI_HOME = tmpDir;
    expect(resolveGeminiSettingsPath()).toBe(path.join(tmpDir, '.gemini', 'settings.json'));
  });
});
