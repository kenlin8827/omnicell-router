import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  MimocodeClientAdapter,
  resolveMimocodeConfigPath,
} from '../../src/cli/clients/mimocode.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { readJsonc } from '../../src/opencode/user-config.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';

interface MimoModelEntry {
  name: string;
}

interface MimoRouterProvider {
  name: string;
  npm: string;
  only_configured_models: boolean;
  options: { baseURL: string; apiKey: string };
  models: Record<string, MimoModelEntry>;
}

interface MimoConfig {
  model?: string;
  provider?: Record<string, MimoRouterProvider>;
  [key: string]: unknown;
}

const readMimo = (p: string): MimoConfig => JSON.parse(fs.readFileSync(p, 'utf8')) as MimoConfig;

const ENV_KEYS = ['MIMOCODE_CONFIG', 'MIMOCODE_CONFIG_DIR', 'MIMOCODE_HOME', 'XDG_CONFIG_HOME'] as const;

describe('Mimocode client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: MimocodeClientAdapter;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mimo-test-'));
    configPath = path.join(tmpDir, 'mimocode.jsonc');
    adapter = new MimocodeClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('setup writes the exact MiMo provider schema and default model', async () => {
    const res = await adapter.setup({
      port: 4123,
      models: { main: 'auto' },
      apiKey: 'ocr-test-key',
      extraModels: ['prov/thinker'],
    });
    expect(res.success).toBe(true);

    const cfg = readMimo(configPath);
    expect(cfg.model).toBe('omnicell-router/auto');
    expect(cfg.provider?.['omnicell-router']).toEqual({
      name: 'OmniCellRouter',
      npm: '@ai-sdk/openai-compatible',
      only_configured_models: true,
      options: { baseURL: 'http://127.0.0.1:4123/v1', apiKey: 'ocr-test-key' },
      models: {
        auto: { name: 'auto' },
        lite: { name: 'lite' },
        plus: { name: 'plus' },
        pro: { name: 'pro' },
        ultra: { name: 'ultra' },
        'prov/thinker': { name: 'prov/thinker' },
      },
    });
    // Model entries carry only `name` (no limit/tool_call fields).
    for (const entry of Object.values(cfg.provider?.['omnicell-router']?.models ?? {})) {
      expect(Object.keys(entry)).toEqual(['name']);
    }
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('never writes a limit even when context metadata is known', async () => {
    const stub = {
      getModel: (id: string) =>
        id === 'prov/thinker'
          ? { id, provider: 'prov', upstreamModel: 'thinker' }
          : undefined,
      getCombos: () => [],
      getVariantExposures: () => [],
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    const deps: GatewayMetaDeps = {
      registry: stub,
      catalogList: async () => [
        {
          id: 'prov',
          custom: false,
          connected: true,
          sources: [],
          models: [{
            id: 'thinker',
            name: 'Thinker 9000',
            limit: { context: 64000, output: 4096 },
            modalities: { input: ['text'], output: ['text'] },
          }],
        },
      ] as never,
    };
    setGatewayMetaDeps(() => deps);

    await adapter.setup({
      port: 4123,
      models: { main: 'prov/thinker' },
      apiKey: 'k',
      contextWindow: 128000,
      virtualModels: [],
    });
    const entry = readMimo(configPath).provider?.['omnicell-router']?.models['prov/thinker'];
    expect(entry).toEqual({ name: 'Thinker 9000 · prov' });
  });

  it('uses the *** fallback key when none is supplied', async () => {
    await adapter.setup({ port: 4123, models: { main: 'auto' }, virtualModels: [] });
    expect(readMimo(configPath).provider?.['omnicell-router']?.options.apiKey).toBe('***');
  });

  it('preserves unrelated keys and JSONC comments, and snapshots the original', async () => {
    const original = [
      '// my mimo config',
      '{',
      '  "theme": "dark",',
      '  "provider": {',
      '    "other": { "name": "Other", "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "https://x/v1" } }',
      '  },',
      '  "model": "other/m1",',
      '  "$schema": "https://mimo.example/schema.json"',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, original, 'utf8');

    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('// my mimo config');
    const cfg = readJsonc(configPath) as MimoConfig;
    expect(cfg.theme).toBe('dark');
    expect(cfg.$schema).toBe('https://mimo.example/schema.json');
    expect(cfg.provider?.other).toEqual({
      name: 'Other',
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'https://x/v1' },
    });
    expect(cfg.model).toBe('omnicell-router/auto');
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);
  });

  it('creates the backup once and preserves the first snapshot across repeat setup', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2) + '\n';
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'first-key', virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.setup({ port: 5000, models: { main: 'pro' }, virtualModels: [] });
    expect(res.success).toBe(true);

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.bak.ocr'))).toEqual(['mimocode.jsonc.bak.ocr']);

    const cfg = readMimo(configPath);
    expect(cfg.model).toBe('omnicell-router/pro');
    const provider = cfg.provider?.['omnicell-router'];
    expect(provider?.options.baseURL).toBe('http://127.0.0.1:5000/v1');
    expect(provider?.options.apiKey).toBe('first-key');
  });

  it('getStatus reports hooked/main/extraModels and fresh or stale port details', async () => {
    const before = await adapter.getStatus();
    expect(before.exists).toBe(false);
    expect(before.hooked).toBe(false);
    expect(before.details).toBe(`No Mimocode config file detected (${configPath})`);
    expect(before.extraModels).toEqual([]);

    const freshPort = defaultGatewayPort();
    await adapter.setup({
      port: freshPort,
      models: { main: 'auto' },
      apiKey: 'k',
      extraModels: ['prov/thinker'],
    });
    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(true);
    expect(status.backupExists).toBe(false);
    expect(status.details).toBe(
      `Routed to OmniCellRouter gateway (http://127.0.0.1:${freshPort}/v1, 6 models)`
    );
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'auto', default: 'auto' }]);
    expect(status.extraModels).toEqual(['prov/thinker']);

    const stalePort = 65530;
    await adapter.setup({ port: stalePort, models: { main: 'auto' }, apiKey: 'k', extraModels: ['prov/thinker'] });
    const stale = await adapter.getStatus();
    expect(stale.hooked).toBe(true);
    expect(stale.details).toContain(`http://127.0.0.1:${stalePort}/v1`);
    expect(stale.details).toContain('stale');
    expect(stale.details).toContain(`:${freshPort}`);
    expect(stale.details).toContain('re-apply setup');
  });

  it('getStatus leaves main undefined when model points at another provider', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      provider: {
        'omnicell-router': {
          name: 'OmniCellRouter',
          npm: '@ai-sdk/openai-compatible',
          only_configured_models: true,
          options: { baseURL: 'http://127.0.0.1:4000/v1', apiKey: 'k' },
          models: { auto: { name: 'auto' }, 'prov/thinker': { name: 'prov/thinker' } },
        },
      },
      model: 'other/m1',
    }), 'utf8');
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBeUndefined();
    expect(status.extraModels).toEqual(['prov/thinker']);
  });

  it('refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Mimocode config at ${configPath} — fix it manually or remove it, then retry.`
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);
    expect(status.details).toContain('could not be parsed');
  });

  it('teardown restores the original when a backup exists', async () => {
    const original = [
      '{',
      '  // keep me',
      '  "provider": { "other": { "name": "Other", "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "https://x/v1" } } },',
      '  "model": "other/m1"',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, original, 'utf8');
    await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect((await adapter.getStatus()).hooked).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips our provider and model when no backup exists', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'dark',
      provider: {
        'omnicell-router': { name: 'OmniCellRouter', models: { auto: { name: 'auto' } } },
        other: { name: 'Other' },
      },
      model: 'omnicell-router/auto',
    }), 'utf8');

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const cfg = readMimo(configPath);
    expect(cfg.theme).toBe('dark');
    expect(cfg.provider?.other).toEqual({ name: 'Other' });
    expect(cfg.provider?.['omnicell-router']).toBeUndefined();
    expect(cfg.model).toBeUndefined();
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown leaves a default model pointing at another provider alone', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      provider: { 'omnicell-router': { name: 'OmniCellRouter' } },
      model: 'other/m1',
    }), 'utf8');
    await adapter.teardown();
    const cfg = readMimo(configPath);
    expect(cfg.provider).toBeUndefined();
    expect(cfg.model).toBe('other/m1');
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown deletes a fresh config created by setup (no backup)', async () => {
    await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(configPath)).toBe(true);
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect((await adapter.getStatus()).exists).toBe(false);
  });

  it('teardown is a no-op success when no hook is present', async () => {
    const body = JSON.stringify({ theme: 'dark' }, null, 2) + '\n';
    fs.writeFileSync(configPath, body, 'utf8');
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(res.message).toContain('No OmniCellRouter hook present');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(body);
  });

  it('teardown is restore-then-strip when a repeat-setup backup snapshotted a hooked file', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('composes main + scoped virtuals + extras in shared order', async () => {
    const res = await adapter.setup({
      port: 4000,
      models: { main: 'pro' },
      apiKey: 'k',
      virtualModels: ['lite', 'pro'],
      extraModels: ['prov/thinker'],
    });
    expect(res.success).toBe(true);
    const cfg = readMimo(configPath);
    expect(Object.keys(cfg.provider?.['omnicell-router']?.models ?? {})).toEqual([
      'pro', 'lite', 'prov/thinker',
    ]);
    expect(cfg.model).toBe('omnicell-router/pro');

    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/thinker']);
  });

  it('repeat setup updates port and model and keeps a single provider entry', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k' });
    await adapter.setup({ port: 4555, models: { main: 'ultra' }, apiKey: 'k2' });
    const cfg = readMimo(configPath);
    expect(cfg.model).toBe('omnicell-router/ultra');
    expect(cfg.provider?.['omnicell-router']?.options).toEqual({
      baseURL: 'http://127.0.0.1:4555/v1',
      apiKey: 'k2',
    });
    expect(Object.keys(cfg.provider ?? {})).toEqual(['omnicell-router']);
  });
});

describe('resolveMimocodeConfigPath', () => {
  let tmpDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mimo-path-'));
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('honours MIMOCODE_CONFIG as an explicit file path', () => {
    process.env.MIMOCODE_CONFIG = path.join(tmpDir, 'custom', 'mimo.jsonc');
    expect(resolveMimocodeConfigPath()).toBe(path.resolve(tmpDir, 'custom', 'mimo.jsonc'));
  });

  it('prefers MIMOCODE_CONFIG_DIR over MIMOCODE_HOME and defaults to mimocode.jsonc', () => {
    const dir = path.join(tmpDir, 'cfgdir');
    fs.mkdirSync(dir, { recursive: true });
    process.env.MIMOCODE_CONFIG_DIR = dir;
    process.env.MIMOCODE_HOME = path.join(tmpDir, 'home');
    expect(resolveMimocodeConfigPath()).toBe(path.join(dir, 'mimocode.jsonc'));
  });

  it('uses MIMOCODE_HOME/config when no dir override is set', () => {
    const home = path.join(tmpDir, 'mimohome');
    process.env.MIMOCODE_HOME = home;
    expect(resolveMimocodeConfigPath()).toBe(path.join(path.resolve(home), 'config', 'mimocode.jsonc'));
    expect(resolveMimocodeConfigPath()).toBe(path.join(tmpDir, 'mimohome', 'config', 'mimocode.jsonc'));
  });

  it('picks the first existing candidate in precedence order', () => {
    const dir = path.join(tmpDir, 'cfg');
    fs.mkdirSync(dir, { recursive: true });
    process.env.MIMOCODE_CONFIG_DIR = dir;
    expect(resolveMimocodeConfigPath()).toBe(path.join(dir, 'mimocode.jsonc'));

    fs.writeFileSync(path.join(dir, 'config.json'), '{}', 'utf8');
    expect(resolveMimocodeConfigPath()).toBe(path.join(dir, 'config.json'));

    fs.writeFileSync(path.join(dir, 'mimocode.json'), '{}', 'utf8');
    expect(resolveMimocodeConfigPath()).toBe(path.join(dir, 'mimocode.json'));

    fs.writeFileSync(path.join(dir, 'mimocode.jsonc'), '{}', 'utf8');
    expect(resolveMimocodeConfigPath()).toBe(path.join(dir, 'mimocode.jsonc'));
  });

  it('falls back to XDG_CONFIG_HOME/mimocode/mimocode.jsonc', () => {
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');
    expect(resolveMimocodeConfigPath()).toBe(path.join(tmpDir, 'xdg', 'mimocode', 'mimocode.jsonc'));
  });
});
