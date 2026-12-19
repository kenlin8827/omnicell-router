import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VSCodeClientAdapter,
  detectVscodeVersion,
  vscodeConfigPath,
  vscodeInstallRoots,
} from '../../src/cli/clients/vscode.js';
import { CORE_ADAPTERS } from '../../src/cli/clients/core-adapters.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

describe('VS Code client adapter', () => {
  let tempDir: string;
  let configPath: string;
  let adapter: VSCodeClientAdapter;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-vscode-'));
    configPath = path.join(tempDir, 'chatLanguageModels.json');
    adapter = new VSCodeClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const readConfig = (): Record<string, unknown>[] =>
    JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>[];

  it('is registered and resolves the platform-specific default profile path', () => {
    expect(CORE_ADAPTERS.vscode).toBeInstanceOf(VSCodeClientAdapter);
    expect(vscodeConfigPath('win32', 'C:\\Users\\test', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }))
      .toBe(path.join('C:\\Users\\test\\AppData\\Roaming', 'Code', 'User', 'chatLanguageModels.json'));
  });

  it('resolves stable install roots per platform and from a PATH code launcher', () => {
    expect(
      vscodeInstallRoots('win32', 'C:\\Users\\test', { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' })
    ).toEqual([path.join('C:\\Users\\test\\AppData\\Local', 'Programs', 'Microsoft VS Code')]);
    expect(vscodeInstallRoots('darwin', '/Users/test', {})).toEqual([
      '/Applications/Visual Studio Code.app',
      path.join('/Users/test', 'Applications', 'Visual Studio Code.app'),
    ]);
    const linuxRoots = vscodeInstallRoots('linux', '/home/test', {});
    expect(linuxRoots).toContain('/usr/share/code');
    expect(linuxRoots).toContain('/snap/code/current/usr/share/code');
    expect(linuxRoots).toContain(
      path.join('/home/test', '.local', 'share', 'flatpak', 'app', 'com.visualstudio.code', 'current', 'active', 'files', 'extra', 'vscode')
    );
    expect(linuxRoots).toContain('/var/lib/flatpak/app/com.visualstudio.code/current/active/files/extra/vscode');

    // A custom install is found from its `bin/code.cmd` on PATH without executing it.
    const customRoot = path.join(tempDir, 'custom-vscode');
    fs.mkdirSync(path.join(customRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(customRoot, 'bin', 'code.cmd'), '@echo off\r\n', 'utf8');
    const roots = vscodeInstallRoots('win32', 'C:\\Users\\test', {
      LOCALAPPDATA: path.join(tempDir, 'no-std'),
      PATH: path.join(customRoot, 'bin'),
    });
    expect(roots).toContain(customRoot);

    // A Linux tarball layout exposes `bin/code`; its parent is the install root.
    const tarballRoot = path.join(tempDir, 'VSCode-linux-x64');
    fs.mkdirSync(path.join(tarballRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tarballRoot, 'bin', 'code'), '#!/bin/sh\n', 'utf8');
    const tarballRoots = vscodeInstallRoots('linux', '/home/test', {
      PATH: path.join(tarballRoot, 'bin'),
    });
    expect(tarballRoots).toContain(tarballRoot);
  });

  it('reads the installed version across Windows, macOS, snap, flatpak and Nix layouts', () => {
    const writeProduct = (appDir: string, version: string): void => {
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'product.json'),
        JSON.stringify({
          nameLong: 'Visual Studio Code',
          applicationName: 'code',
          quality: 'stable',
          version,
        }),
        'utf8'
      );
    };

    const windowsRoot = path.join(tempDir, 'win-install');
    writeProduct(path.join(windowsRoot, 'resources', 'app'), '1.100.0');
    expect(detectVscodeVersion([windowsRoot])).toBe('1.100.0');

    const macRoot = path.join(tempDir, 'Visual Studio Code.app');
    writeProduct(path.join(macRoot, 'Contents', 'Resources', 'app'), '1.101.0');
    expect(detectVscodeVersion([macRoot])).toBe('1.101.0');

    const macNewRoot = path.join(tempDir, 'New Code.app');
    writeProduct(path.join(macNewRoot, 'Contents', 'Resources', 'd1e2f3a4', 'resources', 'app'), '1.102.0');
    expect(detectVscodeVersion([macNewRoot])).toBe('1.102.0');

    const snapRoot = path.join(tempDir, 'snap-current');
    writeProduct(path.join(snapRoot, 'usr', 'share', 'code', 'resources', 'app'), '1.103.0');
    expect(detectVscodeVersion([snapRoot])).toBe('1.103.0');

    const flatpakRoot = path.join(
      tempDir, 'flatpak', 'app', 'com.visualstudio.code', 'current', 'active', 'files', 'extra', 'vscode'
    );
    writeProduct(path.join(flatpakRoot, 'resources', 'app'), '1.104.0');
    expect(detectVscodeVersion([flatpakRoot])).toBe('1.104.0');

    const tarballRoot = path.join(tempDir, 'tarball');
    writeProduct(path.join(tarballRoot, 'aa11bb22', 'resources', 'app'), '1.105.0');
    expect(detectVscodeVersion([tarballRoot])).toBe('1.105.0');

    const nixRoot = path.join(tempDir, 'nix-vscode');
    writeProduct(path.join(nixRoot, 'share', 'vscode', 'resources', 'app'), '1.106.0');
    expect(detectVscodeVersion([nixRoot])).toBe('1.106.0');
  });

  it('reads the installed version from standard and commit-folder layouts and rejects forks', async () => {
    const installRoot = path.join(tempDir, 'vscode-install');
    const commitAppDir = path.join(installRoot, 'c1c08d4bc3', 'resources', 'app');
    fs.mkdirSync(commitAppDir, { recursive: true });
    fs.writeFileSync(
      path.join(commitAppDir, 'product.json'),
      JSON.stringify({
        nameLong: 'Visual Studio Code',
        applicationName: 'code',
        quality: 'stable',
        version: '1.150.0',
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(commitAppDir, 'package.json'), JSON.stringify({ version: '1.150.0' }), 'utf8');

    // Fork layout (Qoder IDE) carries its own `code` launcher and product.json.
    const forkRoot = path.join(tempDir, 'fork-install');
    const forkAppDir = path.join(forkRoot, 'resources', 'app');
    fs.mkdirSync(forkAppDir, { recursive: true });
    fs.writeFileSync(
      path.join(forkAppDir, 'product.json'),
      JSON.stringify({ nameLong: 'Qoder', applicationName: 'qoder', quality: 'stable', version: '1.106.3' }),
      'utf8'
    );

    expect(detectVscodeVersion([installRoot, forkRoot])).toBe('1.150.0');

    const previous = process.env.VSCODE_INSTALL_DIR;
    process.env.VSCODE_INSTALL_DIR = installRoot;
    try {
      const status = await adapter.getStatus();
      expect(status.version).toEqual({ current: '1.150.0', state: 'ok', meetsMin: true });
    } finally {
      if (previous === undefined) delete process.env.VSCODE_INSTALL_DIR;
      else process.env.VSCODE_INSTALL_DIR = previous;
    }
  });

  it('adds a Chat Completions endpoint and preserves unrelated providers through re-setup and teardown', async () => {
    const userProvider = {
      name: 'Local Ollama',
      vendor: 'ollama',
      models: [{ id: 'local-model' }],
    };
    fs.writeFileSync(configPath, JSON.stringify([userProvider]), 'utf8');

    const setup = await adapter.setup({
      port: 4321,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      extraModels: ['openai/gpt-4.1'],
      virtualModels: ['auto', 'pro'],
    });
    expect(setup.success).toBe(true);
    expect(setup.secretStoragePending).toBe(true);

    const providers = readConfig();
    expect(providers[0]).toEqual(userProvider);
    expect(providers).toHaveLength(2);
    const ocr = providers[1];
    expect(ocr).toMatchObject({
      name: 'OmniCellRouter',
      vendor: 'customendpoint',
      apiKey: 'ocr-key',
      apiType: 'chat-completions',
    });
    expect(ocr.models).toEqual([
      expect.objectContaining({ id: 'auto', url: 'http://127.0.0.1:4321/v1/chat/completions' }),
      expect.objectContaining({ id: 'pro' }),
      expect.objectContaining({ id: 'openai/gpt-4.1' }),
    ]);
    expect((ocr.models as Record<string, unknown>[])[0]).not.toHaveProperty('toolCalling');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(true);

    await adapter.setup({ port: 5000, apiKey: 'new-key', models: { main: 'pro' }, virtualModels: ['pro'] });
    const reconfigured = readConfig();
    expect(reconfigured).toHaveLength(2);
    expect(reconfigured[0]).toEqual(userProvider);
    expect(reconfigured[1].apiKey).toBe('new-key');
    expect(reconfigured[1].models).toEqual([
      expect.objectContaining({ id: 'pro', url: 'http://127.0.0.1:5000/v1/chat/completions' }),
    ]);

    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    expect(readConfig()).toEqual([userProvider]);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('reserves most of the context window for input and tools', async () => {
    const registry = {
      getModel: (id: string) => ({ id, pricing: {} }),
      getCombos: () => [],
      getVariantExposures: () => [],
    } as unknown as ProviderRegistry;
    const catalog: CatalogProviderRecord[] = [{
      id: 'openai',
      custom: false,
      connected: true,
      sources: [],
      models: [
        { id: 'full-output', limit: { context: 128_000, output: 128_000 } },
        { id: 'bounded-output', limit: { context: 128_000, output: 16_000 } },
        { id: 'small-output', limit: { context: 128_000, output: 8_000 } },
        { id: 'unknown-context', limit: { output: 12_000 } },
        { id: 'plus-context', limit: { context: 200_000, output: 128_000 } },
      ],
    }];
    const deps: GatewayMetaDeps = { registry, catalogList: async () => catalog };
    setGatewayMetaDeps(() => deps);

    await adapter.setup({
      apiKey: 'ocr-key',
      models: { main: 'openai/full-output' },
      extraModels: [
        'openai/bounded-output',
        'openai/small-output',
        'openai/unknown-context',
        'openai/plus-context',
      ],
      virtualModels: [],
    });

    const models = readConfig()[0].models as Record<string, unknown>[];
    expect(models[0]).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 12_800 });
    expect(models[1]).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 12_800 });
    expect(models[2]).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_000 });
    expect(models[3]).toMatchObject({ maxOutputTokens: 12_000 });
    expect(models[4]).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 20_000 });
  });

  it('keeps the virtual alias name instead of showing the current tier leader', async () => {
    const registry = {
      getCombos: () => [],
      getVariantExposures: () => [],
      getCandidateModelsForTier: (tier: string) =>
        tier === 'pro' ? [{ id: 'deepseek/deepseek-v4.1-flash', pricing: {} }] : [],
    } as unknown as ProviderRegistry;
    const catalog: CatalogProviderRecord[] = [{
      id: 'deepseek',
      custom: false,
      connected: true,
      sources: [],
      models: [{
        id: 'deepseek-v4.1-flash',
        name: 'Deepseek-V4.1-Flash',
        tool_call: true,
        limit: { context: 128_000, output: 16_000 },
      }],
    }];
    const deps: GatewayMetaDeps = { registry, catalogList: async () => catalog };
    setGatewayMetaDeps(() => deps);

    await adapter.setup({
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      virtualModels: ['auto'],
    });

    expect(readConfig()[0].models).toEqual([
      expect.objectContaining({
        id: 'auto',
        name: 'Auto',
        contextWindow: 128_000,
        maxOutputTokens: 12_800,
      }),
    ]);
  });

  it('refuses malformed files, provider-name collisions, and missing gateway keys without writing', async () => {
    fs.writeFileSync(configPath, '{invalid', 'utf8');
    const malformed = await adapter.setup({ apiKey: 'ocr-key' });
    expect(malformed.success).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{invalid');

    fs.writeFileSync(configPath, JSON.stringify([
      { name: 'OmniCellRouter', vendor: 'openai', models: [] },
    ]), 'utf8');
    const collision = await adapter.setup({ apiKey: 'ocr-key' });
    expect(collision.success).toBe(false);
    expect(readConfig()[0].vendor).toBe('openai');

    const missingKey = await adapter.setup();
    expect(missingKey.success).toBe(false);
    expect(readConfig()[0].vendor).toBe('openai');
  });

  it('preserves an existing VS Code SecretStorage input reference on re-setup', async () => {
    fs.writeFileSync(configPath, JSON.stringify([
      {
        name: 'OmniCellRouter',
        vendor: 'customendpoint',
        apiKey: '${input:chat.lm.secret.-d0c9595}',
        apiType: 'chat-completions',
        models: [{ id: 'auto', url: 'http://127.0.0.1:4700/v1/chat/completions' }],
      },
    ]), 'utf8');

    const setup = await adapter.setup({
      port: 5000,
      apiKey: 'plaintext-key',
      models: { main: 'pro' },
      virtualModels: ['pro'],
    });
    expect(setup.success).toBe(true);
    expect(setup.secretStoragePending).toBe(false);

    const updated = readConfig();
    expect(updated).toHaveLength(1);
    expect(updated[0].apiKey).toBe('${input:chat.lm.secret.-d0c9595}');
    expect(updated[0].models).toEqual([
      expect.objectContaining({ id: 'pro', url: 'http://127.0.0.1:5000/v1/chat/completions' }),
    ]);
  });

  it('parses VS Code JSONC chatLanguageModels.json with comments and trailing commas', async () => {
    fs.writeFileSync(configPath, `[
      // Existing user provider
      {
        "name": "ExistingProvider",
        "vendor": "customendpoint",
        "models": [
          { "id": "m1", "url": "https://example.com/v1/chat/completions", },
        ],
      },
    ]\n`, 'utf8');

    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.details).not.toContain('Could not parse');

    const setup = await adapter.setup({ port: 4700, apiKey: 'k', models: { main: 'auto' } });
    expect(setup.success).toBe(true);
    const updated = readConfig();
    expect(updated).toHaveLength(2);
    expect(updated[0].name).toBe('ExistingProvider');
  });
});
