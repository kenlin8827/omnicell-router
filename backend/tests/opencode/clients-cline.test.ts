import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClineClientAdapter, clineDesktopCliCandidates } from '../../src/cli/clients/cline.js';
const USER_PROVIDERS = JSON.stringify({
  version: 1,
  lastUsedProvider: 'anthropic',
  providers: {
    anthropic: {
      settings: { provider: 'anthropic', apiKey: 'sk-user' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      tokenSource: 'manual',
    },
  },
});

const USER_MODELS = JSON.stringify({
  version: 1,
  providers: {
    anthropic: { models: { 'claude-user-own': { id: 'claude-user-own', name: 'User row' } } },
  },
});

interface ProvidersFile {
  version?: number;
  lastUsedProvider?: string;
  modes?: Record<string, unknown>;
  providers: Record<string, { settings?: Record<string, unknown> }>;
}

interface ModelsFile {
  providers: Record<
    string,
    {
      provider?: { name?: string; baseUrl?: string; defaultModelId?: string; protocol?: string };
      models?: Record<string, Record<string, unknown>>;
    }
  >;
}

describe('Cline client adapter', () => {
  let tmpDir: string;
  let settingsDir: string;
  let configPath: string;
  let modelsPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cline-'));
    settingsDir = path.join(tmpDir, 'data', 'settings');
    configPath = path.join(settingsDir, 'providers.json');
    modelsPath = path.join(settingsDir, 'models.json');
  });

  const readJson = <T,>(p: string): T => JSON.parse(fs.readFileSync(p, 'utf8')) as T;

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const adapter = () => {
    const a = new ClineClientAdapter();
    a.getConfigPath = () => configPath;
    // Hermetic by default: no test may scan the real user's extension roots,
    // spawn the real desktop CLI, or bounce a running Hub.
    a.extensionRoots = () => [path.join(tmpDir, 'absent-extensions')];
    a.desktopCliProbe = async () => null;
    a.refreshClineHub = async () => {};
    return a;
  };

  it('setup and teardown bounce a running Hub so the takeover is visible', async () => {
    const a = adapter();
    let bounces = 0;
    a.refreshClineHub = async () => { bounces += 1; };
    await a.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    await a.teardown();
    expect(bounces).toBe(2);
  });
  it('setup writes the provider entry, the pin and the model registry on a fresh machine', async () => {
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'ocr-key-123',
      models: { main: 'auto' },
      extraModels: ['combo-x'],
    });
    expect(res.success).toBe(true);

    const providers = readJson<ProvidersFile>(configPath);
    expect(providers.lastUsedProvider).toBe('omnicell-router');
    expect(providers.providers['omnicell-router'].settings).toEqual({
      provider: 'omnicell-router',
      baseUrl: 'http://127.0.0.1:4321/v1',
      apiKey: 'ocr-key-123',
      model: 'auto',
      protocol: 'openai-chat',
    });

    const models = readJson<ModelsFile>(modelsPath);
    // Main + the full tier block + the extra, keyed for ownership.
    const keys = Object.keys(models.providers['omnicell-router']?.models ?? {});
    // Main + the full tier block + the extra; main IS the 'auto' alias here,
    // so the block never duplicates it as a second omnicell-router-auto entry.
    expect(keys).toContain('omnicell-router-main');
    expect(keys).toContain('omnicell-router-combo-x');
    expect(keys).not.toContain('omnicell-router-auto');
    // The key is a registry key only — the sent id is the entry's `id` field.
    expect(models.providers['omnicell-router'].models?.['omnicell-router-main']?.id).toBe('auto');
    expect(models.providers['omnicell-router'].models?.['omnicell-router-main']?.contextWindow).toBe(200000);
    // The card the vendor UI renders follows the takeover (stale baseUrl
    // there would read as "nothing happened").
    expect(models.providers['omnicell-router']?.provider).toEqual({
      name: 'OmniCellRouter',
      baseUrl: 'http://127.0.0.1:4321/v1',
      defaultModelId: 'auto',
      protocol: 'openai-chat',
    });
  });

  it('setup preserves the user’s own providers and their lastUsedProvider target in the file', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, USER_PROVIDERS, 'utf8');
    fs.writeFileSync(modelsPath, USER_MODELS, 'utf8');

    const res = await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    expect(res.success).toBe(true);

    const providers = readJson<ProvidersFile>(configPath);
    expect(providers.providers.anthropic).toEqual((JSON.parse(USER_PROVIDERS) as ProvidersFile).providers.anthropic);
    expect(providers.version).toBe(1);

    // Our custom id is additive: the user's own entries and their pin stay.
    expect(providers.providers.anthropic).toBeDefined();
    expect(providers.providers['openai-compatible']).toBeUndefined();

    const models = readJson<ModelsFile>(modelsPath);
    // A user-managed row for another provider is never touched.
    expect(models.providers.anthropic.models?.['claude-user-own']?.id).toBe('claude-user-own');
  });

  it('setup migrates the legacy openai-compatible hook to the custom provider', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      version: 1,
      lastUsedProvider: 'openai-compatible',
      modes: {},
      providers: {
        // First-generation marker: loopback baseUrl + the `protocol` key.
        'openai-compatible': {
          settings: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:4700/v1', apiKey: 'sk-ocr-old', model: 'auto', protocol: 'openai-chat' },
        },
        anthropic: { settings: { provider: 'anthropic', apiKey: 'user' } },
      },
    }));
    const res = await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    expect(res.success).toBe(true);
    expect(res.message).toContain('legacy');

    const providers = readJson<ProvidersFile>(configPath);
    // The hostage built-in entry is gone; the user's other rows stay.
    expect(providers.providers['openai-compatible']).toBeUndefined();
    expect(providers.providers.anthropic).toBeDefined();
    expect(providers.providers['omnicell-router'].settings.baseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(providers.lastUsedProvider).toBe('omnicell-router');
  });

  it('setup refuses without a gateway API key', async () => {
    const res = await adapter().setup({ port: 4321, models: { main: 'auto' } });
    expect(res.success).toBe(false);
    expect(fs.existsSync(modelsPath)).toBe(false);
  });

  it('setup refuses an unparsable providers.json instead of persisting an empty registry', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, '{ not json', 'utf8');
    const res = await adapter().setup({ port: 4321, apiKey: 'k' });
    expect(res.success).toBe(false);
    // The vendor's own read path treats garbage as empty — a writer must not.
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ not json');
  });

  it('repeat setup keeps the FIRST backup', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, USER_PROVIDERS, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });

    // The first backup is the pre-hook file, not the already-hooked one.
    const backup = JSON.parse(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')) as ProvidersFile;
    expect(backup.providers['openai-compatible']).toBeUndefined();
  });

  it('teardown restores the original providers.json verbatim', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, USER_PROVIDERS, 'utf8');
    fs.writeFileSync(modelsPath, USER_MODELS, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, extraModels: ['combo-x'] });

    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(USER_PROVIDERS);
    expect(fs.readFileSync(modelsPath, 'utf8')).toBe(USER_MODELS);
    expect(await adapter().getStatus()).toMatchObject({ hooked: false });
  });

  it('teardown without a backup strips every node the setup created', async () => {
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, extraModels: ['combo-x'] });

    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    const providers = readJson<ProvidersFile>(configPath);
    expect(providers.providers['omnicell-router']).toBeUndefined();
    expect(providers.lastUsedProvider).toBeUndefined();

    const models = readJson<ModelsFile>(modelsPath);
    expect(models.providers['omnicell-router']).toBeUndefined();
  });

  it('teardown removes a legacy openai-compatible hook without a backup', async () => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      version: 1,
      modes: {},
      providers: {
        'openai-compatible': {
          settings: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:4700/v1', apiKey: 'sk-ocr-old', model: 'auto', protocol: 'openai-chat' },
        },
      },
    }));
    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    expect(readJson<ProvidersFile>(configPath).providers['openai-compatible']).toBeUndefined();
  });

  it('teardown without a backup keeps the user’s own openai-compatible rows', async () => {
    // A pre-existing user-managed row for a NON-gateway endpoint survives:
    // only a 127.0.0.1 baseUrl reads as ours.
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      version: 1,
      modes: {},
      providers: {
        'openai-compatible': {
          settings: { provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: 'user', model: 'm' },
        },
      },
    }));
    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    const providers = readJson<ProvidersFile>(configPath);
    expect(providers.providers['openai-compatible'].settings.baseUrl).toBe('https://api.example.com/v1');
  });

  it('follow mode scopes the tier block to the admitted subset', async () => {
    await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto' },
      virtualModels: ['auto', 'lite'],
    });
    const keys = Object.keys(readJson<ModelsFile>(modelsPath).providers['omnicell-router']?.models ?? {});
    // main IS 'auto', so the admitted subset shows up as the lite entry only.
    expect(keys).toContain('omnicell-router-lite');
    expect(keys).not.toContain('omnicell-router-pro');
    expect(keys).not.toContain('omnicell-router-ultra');
  });

  it('status reports the main slot and extras from the written files', async () => {
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'deepseek-chat' }, extraModels: ['combo-x'] });
    const status = await adapter().getStatus();
    expect(status).toMatchObject({
      hooked: true,
      exists: true,
      modelSlots: [{ key: 'main', value: 'deepseek-chat' }],
      extraModels: ['combo-x'],
    });
    // The companion registry echoes as an artifact of the same adapter.
    expect(status.artifacts?.map(a => path.basename(a.path))).toEqual(['models.json']);
  });

  it('status reports the installed extension version from the VS Code-family roots', async () => {
    const extRoot = path.join(tmpDir, 'extensions');
    const writeExt = (folder: string, manifest?: object): void => {
      const dir = path.join(extRoot, folder);
      fs.mkdirSync(dir, { recursive: true });
      if (manifest) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest), 'utf8');
    };
    writeExt('saoudrizwan.claude-dev-4.0.9', { name: 'saoudrizwan.claude-dev', version: '4.0.9' });
    // Platform-suffixed folder: the manifest is the authoritative version.
    writeExt('saoudrizwan.claude-dev-4.1.28-win32-x64', { name: 'saoudrizwan.claude-dev', version: '4.1.28' });
    // No manifest: the folder tail is the fallback.
    writeExt('saoudrizwan.claude-dev-4.2.0');

    const a = adapter();
    a.extensionRoots = () => [extRoot];
    const status = await a.getStatus();
    expect(status.version).toEqual({ current: '4.2.0', state: 'ok', meetsMin: true });
  });

  it('a machine with no extension install carries NO version fact', async () => {
    expect((await adapter().getStatus()).version).toBeUndefined();
  });

  it('well-known desktop CLI candidates follow the vendor layouts per platform', () => {
    const home = '/home/u';
    expect(clineDesktopCliCandidates('win32', home)).toEqual([
      path.join(home, 'AppData', 'Local', 'Cline', 'cline-cli.exe'),
    ]);
    expect(clineDesktopCliCandidates('win32', home, 'D:\\Local')).toEqual([
      'D:\\Local\\Cline\\cline-cli.exe',
    ]);
    // A blank LOCALAPPDATA falls back to the default location.
    expect(clineDesktopCliCandidates('win32', home, '   ')).toEqual([
      path.join(home, 'AppData', 'Local', 'Cline', 'cline-cli.exe'),
    ]);
    expect(clineDesktopCliCandidates('darwin', home)).toEqual([
      '/Applications/Cline.app/Contents/MacOS/cline-cli',
    ]);
    // No Linux desktop app exists: the npm CLI is reached via PATH instead.
    expect(clineDesktopCliCandidates('linux', home)).toEqual([]);
  });

  it('a desktop-app install self-reports through the CLI banner', async () => {
    const a = adapter();
    a.desktopCliProbe = async () => ({ version: '3.0.76', state: 'ok' });
    expect(await a.getStatus()).toMatchObject({
      version: { current: '3.0.76', state: 'ok', meetsMin: true },
    });
  });

  it('an installed desktop CLI that fails to answer stays unknown, never not installed', async () => {
    const a = adapter();
    a.desktopCliProbe = async () => ({ version: null, state: 'unknown' });
    expect(await a.getStatus()).toMatchObject({
      version: { current: null, state: 'unknown', meetsMin: false },
    });
  });
});
