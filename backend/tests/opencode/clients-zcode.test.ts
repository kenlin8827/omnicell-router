import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ZCodeClientAdapter,
  detectZCodeVersionInRoots,
  discoverLinuxAppImages,
  parseAppImageFilenameVersion,
  parseZCodeRegistryEntry,
  readAsarPackageVersion,
} from '../../src/cli/clients/zcode.js';
import { zcodeInstallRoots } from '../../src/runtime/metadata.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

interface ModelRule {
  providerId: string;
  modelId: string;
  config: Record<string, any>;
}

interface ProviderRule {
  providerId: string;
  providerName?: string;
  enabled?: boolean;
  config: Record<string, any>;
}

const USER_CONFIG = JSON.stringify({
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'anthropic',
          providerName: 'Anthropic',
          enabled: true,
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: 'user-key' },
            api: { type: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
            personalModelIds: ['claude-user'],
            modelOrder: ['claude-user'],
          },
        },
      ],
    },
    modelConfigRules: {
      providerModelRules: [
        { providerId: 'deepseek', modelId: 'deepseek-v4-pro', config: { properties: { contextWindow: 200000 } } },
      ],
      manualProviderModelRules: [],
    },
    providerOrder: ['anthropic', 'deepseek'],
    defaultModelSelection: { providerId: 'anthropic', modelId: 'claude-user' },
  },
}, null, 2);

function writeFakeAsar(asarPath: string, manifest: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  const pkg = Buffer.from(JSON.stringify(manifest), 'utf8');
  const headerJson = Buffer.from(JSON.stringify({
    files: { 'package.json': { size: pkg.length, offset: '0' } },
  }), 'utf8');
  const paddedLen = Math.ceil(headerJson.length / 4) * 4;
  const headerSize = 8 + paddedLen;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerSize, 4);
  head.writeUInt32LE(headerSize - 4, 8);
  head.writeUInt32LE(headerJson.length, 12);
  fs.writeFileSync(
    asarPath,
    Buffer.concat([head, headerJson, Buffer.alloc(paddedLen - headerJson.length), pkg]),
  );
}

describe('ZCode client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: ZCodeClientAdapter;

  const readJson = (p = configPath): any => JSON.parse(fs.readFileSync(p, 'utf8'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-zcode-test-'));
    configPath = path.join(tmpDir, 'v2', 'provider_config.json');
    adapter = new ZCodeClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
    delete process.env.ZCODE_INSTALL_DIR;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes a ByOK custom provider rule, model rules and default pin', async () => {
    const gwPort = defaultGatewayPort();
    const res = await adapter.setup({
      port: gwPort,
      apiKey: 'ocr-key-123',
      models: { main: 'auto' },
      extraModels: ['prov/thinker'],
      virtualModels: ['lite', 'plus'],
      contextWindow: 262144,
    });
    expect(res.success).toBe(true);

    const cfg = readJson();
    expect(cfg.schemaVersion).toBe(1);
    const rules = cfg.config.providerConfigRules.providerRules as ProviderRule[];
    expect(rules).toHaveLength(1);
    expect(rules[0]).toEqual({
      providerId: 'omnicell-router',
      providerName: 'OmniCellRouter',
      enabled: true,
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: 'ocr-key-123' },
        api: { type: 'openai-chat-completions', baseUrl: `http://127.0.0.1:${gwPort}/v1` },
        personalModelIds: ['auto', 'lite', 'plus', 'prov/thinker'],
        modelOrder: ['auto', 'lite', 'plus', 'prov/thinker'],
        visibility: 'visible',
      },
    });
    expect(cfg.config.defaultModelSelection).toEqual({
      providerId: 'omnicell-router',
      modelId: 'auto',
      options: { reasoningLevel: 'max' },
    });
    expect(cfg.config.providerOrder).toEqual(['omnicell-router']);

    const modelRules = cfg.config.modelConfigRules.providerModelRules as ModelRule[];
    expect(modelRules.map(r => r.modelId)).toEqual(['auto', 'lite', 'plus', 'prov/thinker']);
    const expectedContexts: Record<string, number> = {
      auto: 200000,
      lite: 128000,
      plus: 200000,
      'prov/thinker': 262144,
    };
    for (const rule of modelRules) {
      expect(rule.providerId).toBe('omnicell-router');
      expect(rule.config.enabled).toBe(true);
      // Declared virtual windows beat the caller override; only an unknown
      // concrete id falls back to the caller's context override.
      expect(rule.config.properties.contextWindow).toBe(expectedContexts[rule.modelId]);
      expect(rule.config.optionSpecs.reasoningLevel).toEqual({
        values: ['low', 'medium', 'high', 'xhigh', 'max'],
        map: '{"reasoning_effort": reasoningLevel}',
      });
    }
    expect(cfg.config.modelConfigRules.manualProviderModelRules).toEqual([]);

    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(false);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'auto', default: 'auto' }]);
    expect(status.extraModels).toEqual(['prov/thinker']);
  });

  it('requires a gateway API key', async () => {
    const res = await adapter.setup({ port: 4321, models: { main: 'auto' } });
    expect(res.success).toBe(false);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('projects catalog metadata into providerModelRules', async () => {
    const stub = {
      getModel: (id: string) =>
        id === 'prov/visionary'
          ? {
              id,
              provider: 'prov',
              upstreamModel: 'visionary',
              supportedReasoningEfforts: ['low', 'medium', 'high'],
            }
          : id === 'prov/plain'
            ? { id, provider: 'prov', upstreamModel: 'plain' }
            : undefined,
      getCombos: () => [],
      getVariantExposures: () => [],
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    const catalog = [{
      id: 'prov',
      custom: false,
      connected: true,
      sources: [],
      models: [
        {
          id: 'visionary',
          name: 'Visionary',
          tool_call: true,
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 200000, output: 8192 },
        },
        {
          id: 'plain',
          name: 'Plain',
          tool_call: false,
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 32000, output: 4096 },
        },
      ],
    }] as unknown as CatalogProviderRecord[];
    const deps: GatewayMetaDeps = { registry: stub, catalogList: async () => catalog };
    setGatewayMetaDeps(() => deps);

    const res = await adapter.setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'prov/visionary' },
      extraModels: ['prov/plain'],
      virtualModels: [],
    });
    expect(res.success).toBe(true);

    const modelRules = readJson().config.modelConfigRules.providerModelRules as ModelRule[];
    const visionary = modelRules.find(r => r.modelId === 'prov/visionary')!;
    expect(visionary.config.properties).toEqual({
      contextWindow: 200000,
      inputFormat: { supportsImage: true },
      supportsToolCall: true,
    });
    expect(visionary.config.optionSpecs.maxOutputTokens).toEqual({
      max: 8192,
      map: '{"max_tokens": maxOutputTokens}',
    });
    expect(visionary.config.optionSpecs.reasoningLevel).toEqual({
      values: ['low', 'medium', 'high'],
      map: '{"reasoning_effort": reasoningLevel}',
    });

    const plain = modelRules.find(r => r.modelId === 'prov/plain')!;
    expect(plain.config.properties).toEqual({ contextWindow: 32000, supportsToolCall: false });
    expect(plain.config.optionSpecs.maxOutputTokens).toEqual({
      max: 4096,
      map: '{"max_tokens": maxOutputTokens}',
    });
    expect(plain.config.optionSpecs.reasoningLevel).toEqual({ values: ['disabled'], map: '{}' });
    expect(readJson().config.defaultModelSelection).toEqual({
      providerId: 'omnicell-router',
      modelId: 'prov/visionary',
      options: { reasoningLevel: 'high' },
    });

    await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'prov/plain' }, extraModels: [], virtualModels: [] });
    expect(readJson().config.defaultModelSelection).toEqual({
      providerId: 'omnicell-router',
      modelId: 'prov/plain',
      options: { reasoningLevel: 'disabled' },
    });
  });

  it('setup preserves other providers and rules, backing up the original file', async () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, USER_CONFIG, 'utf8');

    const res = await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, virtualModels: [] });
    expect(res.success).toBe(true);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(USER_CONFIG);

    const cfg = readJson();
    const rules = cfg.config.providerConfigRules.providerRules as ProviderRule[];
    const anthropic = rules.find(r => r.providerId === 'anthropic');
    expect(anthropic).toEqual((JSON.parse(USER_CONFIG) as any).config.providerConfigRules.providerRules[0]);
    expect(cfg.config.providerOrder).toEqual(['omnicell-router', 'anthropic', 'deepseek']);

    const modelRules = cfg.config.modelConfigRules.providerModelRules as ModelRule[];
    expect(modelRules.find(r => r.providerId === 'deepseek')).toBeDefined();
    expect(modelRules.filter(r => r.providerId === 'omnicell-router').map(r => r.modelId)).toEqual(['auto']);
  });

  it('re-setup replaces only OCR entries and updates the key and endpoint', async () => {
    await adapter.setup({ port: 4321, apiKey: 'k1', models: { main: 'auto' }, extraModels: ['old-model'] });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      ...readJson(),
      config: {
        ...readJson().config,
        providerConfigRules: {
          providerRules: [
            ...readJson().config.providerConfigRules.providerRules,
            { providerId: 'user', config: { api: { type: 'openai-chat-completions', baseUrl: 'https://example.test/v1' } } },
          ],
        },
      },
    }, null, 2), 'utf8');

    const res = await adapter.setup({ port: 5000, apiKey: 'k2', models: { main: 'plus' }, extraModels: ['new-model'], virtualModels: [] });
    expect(res.success).toBe(true);

    const cfg = readJson();
    const rules = cfg.config.providerConfigRules.providerRules as ProviderRule[];
    expect(rules.filter(r => r.providerId === 'omnicell-router')).toHaveLength(1);
    expect(rules.find(r => r.providerId === 'user')).toBeDefined();
    const ours = rules.find(r => r.providerId === 'omnicell-router')!;
    expect(ours.config.access.apiKey).toBe('k2');
    expect(ours.config.api.baseUrl).toBe('http://127.0.0.1:5000/v1');
    expect(ours.config.modelOrder).toEqual(['plus', 'new-model']);

    const modelRules = cfg.config.modelConfigRules.providerModelRules as ModelRule[];
    expect(modelRules.filter(r => r.providerId === 'omnicell-router').map(r => r.modelId)).toEqual(['plus', 'new-model']);
    expect(cfg.config.defaultModelSelection).toEqual({
      providerId: 'omnicell-router',
      modelId: 'plus',
      options: { reasoningLevel: 'max' },
    });
  });

  it('refuses to overwrite unparseable or malformed config files', async () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{ not json', 'utf8');
    const badJson = await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    expect(badJson.success).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ not json');

    fs.writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: 'oops' } } }), 'utf8');
    const badShape = await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' } });
    expect(badShape.success).toBe(false);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('teardown restores the original config verbatim', async () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, USER_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, virtualModels: [] });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(USER_CONFIG);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
  });

  it('teardown is restore-then-strip when the backup already holds the hook', async () => {
    // First setup creates the file (no backup); the second setup snapshots that
    // already-hooked file as the backup.
    const gwPort = defaultGatewayPort();
    await adapter.setup({ port: gwPort, apiKey: 'k1', models: { main: 'auto' }, extraModels: ['m1'] });
    await adapter.setup({ port: gwPort, apiKey: 'k2', models: { main: 'pro' }, extraModels: ['m2'], virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const cfg = readJson();
    expect(cfg.config.providerConfigRules.providerRules).toEqual([]);
    expect(cfg.config.modelConfigRules.providerModelRules).toEqual([]);
    expect(cfg.config.modelConfigRules.manualProviderModelRules).toEqual([]);
    expect(cfg.config.providerOrder).toBeUndefined();
    expect(cfg.config.defaultModelSelection).toBeUndefined();
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown without a backup strips only OCR entries and keeps user entries', async () => {
    // Seed a user file with no backup, then write our entries into it without
    // going through setup's backup (simulates a pre-existing backup elsewhere).
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, USER_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, virtualModels: ['lite'] });
    fs.unlinkSync(`${configPath}.bak.ocr`);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const cfg = readJson();
    const rules = cfg.config.providerConfigRules.providerRules as ProviderRule[];
    expect(rules.map(r => r.providerId)).toEqual(['anthropic']);
    expect(cfg.config.providerOrder).toEqual(['anthropic', 'deepseek']);
    expect(cfg.config.defaultModelSelection).toBeUndefined();
    const modelRules = cfg.config.modelConfigRules.providerModelRules as ModelRule[];
    expect(modelRules.map(r => `${r.providerId}/${r.modelId}`)).toEqual(['deepseek/deepseek-v4-pro']);
  });

  it('status reports parse failures and unhooked config without throwing', async () => {
    expect((await adapter.getStatus()).exists).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, 'nope', 'utf8');
    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);
    expect(status.details).toContain('could not be parsed');
  });

  it('getConfigPath honors ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, else ~/.zcode/v2/provider_config.json', () => {
    const fresh = new ZCodeClientAdapter();
    const defaultPath = fresh.getConfigPath();
    expect(defaultPath.replace(/\\/g, '/')).toMatch(/\.zcode\/v2\/provider_config\.json$/);

    const override = path.join(tmpDir, 'custom-provider.json');
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = override;
    expect(fresh.getConfigPath()).toBe(override);
  });

  it('reads the installed desktop version from resources/app.asar', () => {
    const installRoot = path.join(tmpDir, 'ZCode');
    const asarPath = path.join(installRoot, 'resources', 'app.asar');
    writeFakeAsar(asarPath, { name: '@zcode/desktop', version: '4.2.1' });
    expect(readAsarPackageVersion(asarPath)).toBe('4.2.1');
    expect(detectZCodeVersionInRoots([installRoot, path.join(tmpDir, 'missing')])).toBe('4.2.1');

    const corrupt = path.join(tmpDir, 'corrupt.asar');
    fs.writeFileSync(corrupt, Buffer.from([4, 0, 0, 0, 255, 255, 255, 255]));
    expect(readAsarPackageVersion(corrupt)).toBeNull();
  });

  it('reports the desktop version in status and omits the chip when no install is found', async () => {
    const installRoot = path.join(tmpDir, 'ZCode');
    process.env.ZCODE_INSTALL_DIR = installRoot;
    writeFakeAsar(path.join(installRoot, 'resources', 'app.asar'), {
      name: '@zcode/desktop',
      version: '4.2.4',
    });
    expect((await adapter.getStatus()).version).toEqual({
      current: '4.2.4',
      state: 'ok',
      meetsMin: true,
    });

    process.env.ZCODE_INSTALL_DIR = path.join(tmpDir, 'empty-install');
    expect((await adapter.getStatus()).version).toBeUndefined();
  });

  it('derives platform-specific install roots', () => {
    expect(zcodeInstallRoots({} as NodeJS.ProcessEnv, 'win32', 'C:\\Users\\me')).toEqual([
      'C:\\Users\\me\\AppData\\Local\\Programs\\ZCode',
    ]);
    expect(
      zcodeInstallRoots(
        {
          LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
          ProgramW6432: 'C:\\Program Files',
        } as NodeJS.ProcessEnv,
        'win32',
        'C:\\Users\\me',
      ),
    ).toEqual([
      'C:\\Users\\me\\AppData\\Local\\Programs\\ZCode',
      'C:\\Program Files\\ZCode',
      'C:\\Program Files (x86)\\ZCode',
    ]);
    expect(zcodeInstallRoots({} as NodeJS.ProcessEnv, 'darwin', '/Users/me')).toEqual([
      '/Applications/ZCode.app',
      '/Users/me/Applications/ZCode.app',
    ]);
    expect(zcodeInstallRoots({} as NodeJS.ProcessEnv, 'linux', '/home/me')).toEqual([
      '/opt/ZCode',
      '/opt/zcode',
      '/usr/lib/zcode',
      '/usr/share/zcode',
      '/home/me/.local/opt/ZCode',
    ]);
    expect(
      zcodeInstallRoots({ ZCODE_INSTALL_DIR: tmpDir } as NodeJS.ProcessEnv, 'linux', '/home/me'),
    ).toEqual([path.resolve(tmpDir)]);
  });

  it('reads versions from Linux, macOS and AppImage layouts', () => {
    const linuxRoot = path.join(tmpDir, 'opt-zcode');
    writeFakeAsar(path.join(linuxRoot, 'resources', 'app.asar'), {
      name: '@zcode/desktop',
      version: '4.3.0',
    });
    expect(detectZCodeVersionInRoots([linuxRoot])).toBe('4.3.0');

    const appBundle = path.join(tmpDir, 'ZCode.app');
    const asarPath = path.join(appBundle, 'Contents', 'Resources', 'app.asar');
    writeFakeAsar(asarPath, { name: '@zcode/desktop', version: '4.3.1' });
    expect(detectZCodeVersionInRoots([appBundle])).toBe('4.3.1');
    expect(detectZCodeVersionInRoots([asarPath])).toBe('4.3.1');

    const plistBundle = path.join(tmpDir, 'Plist.app');
    fs.mkdirSync(path.join(plistBundle, 'Contents'), { recursive: true });
    fs.writeFileSync(
      path.join(plistBundle, 'Contents', 'Info.plist'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        '<key>CFBundleShortVersionString</key>',
        '<string>5.0.2</string>',
        '</dict></plist>',
      ].join('\n'),
      'utf8',
    );
    expect(detectZCodeVersionInRoots([plistBundle])).toBe('5.0.2');

    const unpackedRoot = path.join(tmpDir, 'unpacked');
    fs.mkdirSync(path.join(unpackedRoot, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(unpackedRoot, 'resources', 'app', 'package.json'),
      JSON.stringify({ name: '@zcode/desktop', version: '4.4.0' }),
      'utf8',
    );
    expect(detectZCodeVersionInRoots([unpackedRoot])).toBe('4.4.0');

    const appImage = path.join(tmpDir, 'ZCode-4.5.0-linux-x64.AppImage');
    fs.writeFileSync(appImage, '');
    expect(parseAppImageFilenameVersion(appImage)).toBe('4.5.0');
    expect(parseAppImageFilenameVersion(path.join(tmpDir, 'Other-4.5.0-linux-x64.AppImage'))).toBeNull();
    expect(detectZCodeVersionInRoots([appImage])).toBe('4.5.0');
  });

  it('discovers Linux AppImages from user dirs and desktop integration', () => {
    const home = path.join(tmpDir, 'linux-home');
    const appsDir = path.join(home, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const appImage = path.join(appsDir, 'ZCode-4.6.1-linux-x64.AppImage');
    fs.writeFileSync(appImage, '');

    const desktopDir = path.join(home, '.local', 'share', 'applications');
    fs.mkdirSync(desktopDir, { recursive: true });
    const integratedImage = path.join(home, 'custom', 'ZCode-4.6.2-linux-x64.AppImage');
    fs.mkdirSync(path.dirname(integratedImage), { recursive: true });
    fs.writeFileSync(integratedImage, '');
    fs.writeFileSync(
      path.join(desktopDir, 'zcode.desktop'),
      `[Desktop Entry]\nName=ZCode\nExec="${integratedImage}" --no-sandbox %U\n`,
      'utf8',
    );

    const found = discoverLinuxAppImages(
      { XDG_DATA_HOME: path.join(home, '.local', 'share') } as NodeJS.ProcessEnv,
      home,
    );
    expect(found).toContain(appImage);
    expect(found).toContain(integratedImage);
    expect(detectZCodeVersionInRoots(found)).toBe('4.6.2');
  });

  it('parses the Windows uninstall entry for ZCode', () => {
    const output = [
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\268ce9e6-a30b-5890-ad18-d4b3ebba5377',
      '    DisplayName    REG_SZ    ZCode 4.2.1',
      '    DisplayVersion    REG_SZ    4.2.1',
      '    InstallLocation    REG_SZ    D:\\Program Files\\ZCode',
      '',
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other',
      '    DisplayName    REG_SZ    Other App',
      '    DisplayVersion    REG_SZ    1.0.0',
    ].join('\r\n');
    expect(parseZCodeRegistryEntry(output)).toEqual({
      version: '4.2.1',
      installRoot: 'D:\\Program Files\\ZCode',
    });
    expect(parseZCodeRegistryEntry('    DisplayName    REG_SZ    Other App\r\n')).toBeNull();
  });
});
