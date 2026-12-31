import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  QwenCodeClientAdapter,
  resolveQwenConfigPath,
} from '../../src/cli/clients/qwen-code.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import { VIRTUAL_AUTO_IDS } from '../../src/cli/types.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

const PROVIDER_KEY = 'omnicell-router';

function injectCatalog(models: CatalogProviderRecord['models']): void {
  const stub = {
    getModel: () => undefined,
    getModelsByUpstreamName: () => [],
    getCombos: () => [],
    getVariantExposures: () => [],
  } as unknown as ProviderRegistry;
  const deps: GatewayMetaDeps = {
    registry: stub,
    catalogList: async () => [{ id: 'prov', custom: true, connected: true, sources: [], models }],
  };
  setGatewayMetaDeps(() => deps);
}

describe('Qwen Code client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: QwenCodeClientAdapter;

  const readJson = (p = configPath): any => JSON.parse(fs.readFileSync(p, 'utf8'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-qwen-test-'));
    configPath = path.join(tmpDir, 'settings.json');
    adapter = new QwenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    delete process.env.QWEN_CONFIG_DIR;
    delete process.env.QWEN_CLI_HOME;
    delete process.env.QWEN_CONFIG_DIR_NAME;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the verified providers schema, preserves unrelated settings and reports status', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'dark',
      nested: { keep: true },
      providers: {
        'user-provider': {
          baseUrl: 'https://example.com/v1',
          apiKey: 'user-key',
          models: [{ model: 'user-model' }],
        },
      },
      modelProviders: { openai: [{ id: 'legacy' }] },
      env: { OTHER_ENV: 'keep' },
      security: { auth: { selectedType: 'anthropic', other: 'keep' } },
      model: { name: 'old-model', temperature: 0.2 },
    }), 'utf8');
    injectCatalog([
      {
        id: 'thinker',
        name: 'Thinker Pro',
        tool_call: true,
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 200000, output: 8192 },
      } as any,
    ]);
    const gwPort = defaultGatewayPort();

    const res = await adapter.setup({
      port: gwPort,
      models: { main: 'prov/thinker' },
      apiKey: 'ocr-key',
      virtualModels: ['lite', 'plus'],
      extraModels: ['prov/other'],
    });
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const cfg = readJson();
    expect(cfg.theme).toBe('dark');
    expect(cfg.nested).toEqual({ keep: true });
    expect(cfg.providers['user-provider']).toEqual({
      baseUrl: 'https://example.com/v1',
      apiKey: 'user-key',
      models: [{ model: 'user-model' }],
    });
    expect(cfg.modelProviders).toEqual({ openai: [{ id: 'legacy' }] });
    expect(cfg.env).toEqual({ OTHER_ENV: 'keep' });
    expect(cfg.security.auth).toEqual({ selectedType: 'openai', other: 'keep' });
    expect(cfg.model).toEqual({ name: `${PROVIDER_KEY}/prov/thinker`, temperature: 0.2 });

    const provider = cfg.providers[PROVIDER_KEY];
    expect(provider).toMatchObject({
      type: 'openai-compatible',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${gwPort}/v1`,
      apiKey: 'ocr-key',
      displayName: 'OmniCellRouter',
      model: 'prov/thinker',
    });
    expect(provider.models.map((m: any) => m.model)).toEqual(['prov/thinker', 'lite', 'plus', 'prov/other']);
    expect(provider.models[0]).toMatchObject({
      model: 'prov/thinker',
      displayName: 'Thinker Pro · prov',
      contextWindow: 200000,
      maxOutputTokens: 8192,
    });
    expect(provider.models[0].capabilities.tools).toBe(true);
    expect(provider.models[3]).toEqual({ model: 'prov/other', displayName: 'prov/other' });

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('prov/thinker');
    expect(status.extraModels).toEqual(['prov/other']);
    expect(status.details).toContain(
      `Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}/v1, 4 model(s))`,
    );
  });

  it('keeps the first backup across repeat setup and updates port and main model', async () => {
    const original = JSON.stringify({
      theme: 'original',
      providers: { 'user-provider': { baseUrl: 'https://example.com/v1' } },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');
    const gwPort = defaultGatewayPort();

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, apiKey: 'first-key', virtualModels: [] });
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const second = await adapter.setup({
      port: gwPort + 1,
      models: { main: 'pro' },
      virtualModels: ['lite'],
    });
    expect(second.success).toBe(true);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const cfg = readJson();
    const provider = cfg.providers[PROVIDER_KEY];
    expect(provider.models.map((m: any) => m.model)).toEqual(['pro', 'lite']);
    expect(provider.baseUrl).toBe(`http://127.0.0.1:${gwPort + 1}/v1`);
    expect(provider.apiKey).toBe('first-key');
    expect(provider.model).toBe('pro');
    expect(cfg.model.name).toBe(`${PROVIDER_KEY}/pro`);

    const status = await adapter.getStatus();
    expect(status.details).toContain('stale');
    expect(status.details).toContain('re-apply setup');
  });

  it('refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4000, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Qwen Code config at ${configPath} — fix it manually or remove it, then retry.`,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('getStatus reports a missing config', async () => {
    const status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);
    expect(status.details).toBe(`No Qwen Code config file detected (${configPath})`);
    expect(status.modelSlots[0].value).toBeUndefined();
    expect(status.extraModels).toEqual([]);
  });

  it('teardown restores the original config when a backup exists', async () => {
    const original = JSON.stringify({
      theme: 'dark',
      providers: { 'user-provider': { baseUrl: 'https://example.com/v1', apiKey: 'user-key' } },
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'old' },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k' });
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips our entries and deletes a config created without a backup', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    const status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);
  });

  it('teardown restores-then-strips when the backup snapshotted a hooked file', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    await adapter.setup({ port: 4001, models: { main: 'pro' }, apiKey: 'k', virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(true);
    expect(readJson()).toEqual({});
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('composes main, virtual models and concrete extras without duplicates', async () => {
    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      apiKey: 'k',
      extraModels: ['prov/a', 'auto'],
      virtualModels: ['lite', 'pro'],
    });
    const cfg = readJson();
    const provider = cfg.providers[PROVIDER_KEY];
    expect(provider.models.map((m: any) => m.model)).toEqual(['auto', 'lite', 'pro', 'prov/a']);
    const ids = provider.models.map((m: any) => m.model);
    expect(ids.filter((id: string) => VIRTUAL_AUTO_IDS.has(id))).toEqual(['auto', 'lite', 'pro']);
  });

  it('preserves JSONC comments through setup and teardown edits', async () => {
    fs.writeFileSync(
      configPath,
      `// user comment — must survive every adapter write
{
  "theme": "dark", // trailing note
}
`,
      'utf8'
    );
    const res = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect(res.success).toBe(true);
    const afterSetup = fs.readFileSync(configPath, 'utf8');
    expect(afterSetup).toContain('// user comment — must survive every adapter write');
    expect(afterSetup).toContain('// trailing note');

    // No snapshot: teardown must strip OCR keys through the JSONC-safe path.
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });
    const t = await adapter.teardown();
    expect(t.success).toBe(true);
    const after = fs.readFileSync(configPath, 'utf8');
    expect(after).toContain('// user comment — must survive every adapter write');
    expect(after).toContain('// trailing note');
    expect(after).not.toContain(PROVIDER_KEY);
  });
});

describe('Qwen config path resolution', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ['QWEN_CONFIG_DIR', 'QWEN_CLI_HOME', 'QWEN_CONFIG_DIR_NAME'] as const) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ['QWEN_CONFIG_DIR', 'QWEN_CLI_HOME', 'QWEN_CONFIG_DIR_NAME'] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('defaults to ~/.qwen/settings.json', () => {
    expect(resolveQwenConfigPath()).toBe(path.join(os.homedir(), '.qwen', 'settings.json'));
  });

  it('resolves QWEN_CONFIG_DIR as the config root directory against the cwd', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-qwen-path-'));
    try {
      process.env.QWEN_CONFIG_DIR = `  ${dir}  `;
      expect(resolveQwenConfigPath()).toBe(path.join(dir, 'settings.json'));

      process.env.QWEN_CONFIG_DIR = 'relative-qwen-config';
      expect(resolveQwenConfigPath()).toBe(
        path.join(path.resolve(process.cwd(), 'relative-qwen-config'), 'settings.json'),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expands a leading tilde in QWEN_CONFIG_DIR to the home directory', () => {
    process.env.QWEN_CONFIG_DIR = '~/custom-qwen';
    expect(resolveQwenConfigPath()).toBe(path.join(os.homedir(), 'custom-qwen', 'settings.json'));
    process.env.QWEN_CONFIG_DIR = '~';
    expect(resolveQwenConfigPath()).toBe(path.join(os.homedir(), 'settings.json'));
  });

  it('resolves QWEN_CLI_HOME with the .qwen config directory name', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-qwen-cli-home-'));
    try {
      process.env.QWEN_CLI_HOME = dir;
      expect(resolveQwenConfigPath()).toBe(path.join(dir, '.qwen', 'settings.json'));

      process.env.QWEN_CONFIG_DIR_NAME = 'custom-qwen';
      expect(resolveQwenConfigPath()).toBe(path.join(dir, 'custom-qwen', 'settings.json'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers QWEN_CONFIG_DIR over QWEN_CLI_HOME', () => {
    process.env.QWEN_CONFIG_DIR = path.join(os.tmpdir(), 'qwen-override');
    process.env.QWEN_CLI_HOME = path.join(os.tmpdir(), 'qwen-cli-home');
    expect(resolveQwenConfigPath()).toBe(path.join(os.tmpdir(), 'qwen-override', 'settings.json'));
  });
});
