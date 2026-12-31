import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  KiloCodeClientAdapter,
  resolveKiloConfigPath,
  readJsonc,
} from '../../src/cli/clients/kilo-code.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';

interface KiloModelEntry {
  name: string;
  tool_call: boolean;
  limit?: { context: number; output: number };
}

interface KiloRouterProvider {
  name: string;
  npm: string;
  options: { baseURL: string; apiKey: string };
  models: Record<string, KiloModelEntry>;
}

interface KiloConfig {
  model?: string;
  provider?: Record<string, KiloRouterProvider>;
  [key: string]: unknown;
}

const readKilo = (p: string): KiloConfig => JSON.parse(fs.readFileSync(p, 'utf8')) as KiloConfig;

const ENV_KEYS = ['KILO_CONFIG', 'KILO_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const;

describe('Kilo Code client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: KiloCodeClientAdapter;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-kilo-test-'));
    configPath = path.join(tmpDir, 'kilo.jsonc');
    adapter = new KiloCodeClientAdapter();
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

  it('setup writes the exact Kilo provider schema and default model', async () => {
    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'ocr-test-key' });
    expect(res.success).toBe(true);

    const cfg = readKilo(configPath);
    expect(cfg.model).toBe('omnicell-router/auto');
    expect(cfg.provider?.['omnicell-router']).toEqual({
      name: 'OmniCellRouter',
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'http://127.0.0.1:4123/v1', apiKey: 'ocr-test-key' },
      models: {
        auto: { name: 'auto', tool_call: true, limit: { context: 200000, output: 32000 } },
        lite: { name: 'lite', tool_call: true, limit: { context: 128000, output: 32000 } },
        plus: { name: 'plus', tool_call: true, limit: { context: 200000, output: 32000 } },
        pro: { name: 'pro', tool_call: true, limit: { context: 400000, output: 32000 } },
        ultra: { name: 'ultra', tool_call: true, limit: { context: 1000000, output: 32000 } },
      },
    });
    expect(Object.keys(cfg.provider?.['omnicell-router']?.models ?? {})).toEqual([
      'auto', 'lite', 'plus', 'pro', 'ultra',
    ]);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('uses the *** fallback key when none is supplied', async () => {
    await adapter.setup({ port: 4123, models: { main: 'auto' }, virtualModels: [] });
    expect(readKilo(configPath).provider?.['omnicell-router']?.options.apiKey).toBe('***');
  });

  it('resolves display names/limits from injected catalog metadata', async () => {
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

    await adapter.setup({ port: 4123, models: { main: 'prov/thinker' }, apiKey: 'k', virtualModels: [] });
    const cfg = readKilo(configPath);
    expect(cfg.provider?.['omnicell-router']?.models['prov/thinker']).toEqual({
      name: 'Thinker 9000 · prov',
      tool_call: true,
      limit: { context: 64000, output: 4096 },
    });
  });

  it('applies options.contextWindow only when no catalog window is known', async () => {
    await adapter.setup({
      port: 4123,
      models: { main: 'auto' },
      apiKey: 'k',
      extraModels: ['prov/thinker'],
      contextWindow: 99000,
      virtualModels: [],
    });
    const cfg = readKilo(configPath);
    // Virtual "auto" keeps its declared window; concrete extra falls back to the override.
    expect(cfg.provider?.['omnicell-router']?.models.auto.limit).toEqual({ context: 200000, output: 32000 });
    expect(cfg.provider?.['omnicell-router']?.models['prov/thinker']).toEqual({
      name: 'prov/thinker',
      tool_call: true,
      limit: { context: 99000, output: 32000 },
    });
  });

  it('omits limit for unknown concrete models when no context window is known', async () => {
    await adapter.setup({
      port: 4123,
      models: { main: 'auto' },
      apiKey: 'k',
      extraModels: ['prov/thinker'],
      virtualModels: [],
    });
    const entry = readKilo(configPath).provider?.['omnicell-router']?.models['prov/thinker'];
    expect(entry).toEqual({ name: 'prov/thinker', tool_call: true });
  });

  it('preserves unrelated keys and JSONC comments, and snapshots the original', async () => {
    const original = [
      '// my kilo config',
      '{',
      '  "theme": "dark",',
      '  "provider": {',
      '    "other": { "name": "Other", "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "https://x/v1" } }',
      '  },',
      '  "model": "other/m1",',
      '  "$schema": "https://kilo.example/schema.json"',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, original, 'utf8');

    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('// my kilo config');
    const cfg = readJsonc(configPath) as KiloConfig;
    expect(cfg.theme).toBe('dark');
    expect(cfg.$schema).toBe('https://kilo.example/schema.json');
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

    // First snapshot is untouched and there is exactly one backup file.
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.bak.ocr'))).toEqual(['kilo.jsonc.bak.ocr']);

    const cfg = readKilo(configPath);
    expect(cfg.model).toBe('omnicell-router/pro');
    const provider = cfg.provider?.['omnicell-router'];
    expect(provider?.options.baseURL).toBe('http://127.0.0.1:5000/v1');
    // Previous key from our own entry survives when the re-apply omits it.
    expect(provider?.options.apiKey).toBe('first-key');
  });

  it('getStatus reports hooked/main/extraModels and fresh or stale port details', async () => {
    const before = await adapter.getStatus();
    expect(before.exists).toBe(false);
    expect(before.hooked).toBe(false);
    expect(before.details).toBe(`No Kilo Code config file detected (${configPath})`);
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

    const stalePort = freshPort === 65530 ? 65529 : 65530;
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
          options: { baseURL: 'http://127.0.0.1:4000/v1', apiKey: 'k' },
          models: { auto: { name: 'auto', tool_call: true }, 'prov/thinker': { name: 'prov/thinker', tool_call: true } },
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
      `Could not parse Kilo Code config at ${configPath} — fix it manually or remove it, then retry.`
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
    const cfg = readKilo(configPath);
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
    const cfg = readKilo(configPath);
    expect(cfg.provider).toBeUndefined(); // emptied container pruned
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
    // First setup creates the file with no backup; the second snapshots the hooked file.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    expect(readJsonc(configPath)?.provider?.['omnicell-router']).toBeUndefined();
    expect(readJsonc(configPath)?.model).toBeUndefined();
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
    const cfg = readKilo(configPath);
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
    const cfg = readKilo(configPath);
    expect(cfg.model).toBe('omnicell-router/ultra');
    expect(cfg.provider?.['omnicell-router']?.options).toEqual({
      baseURL: 'http://127.0.0.1:4555/v1',
      apiKey: 'k2',
    });
    expect(Object.keys(cfg.provider ?? {})).toEqual(['omnicell-router']);
  });
});

describe('resolveKiloConfigPath', () => {
  let tmpDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-kilo-path-'));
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

  it('honours KILO_CONFIG as an explicit file path', () => {
    process.env.KILO_CONFIG = path.join(tmpDir, 'custom', 'kilo.json');
    expect(resolveKiloConfigPath()).toBe(path.resolve(tmpDir, 'custom', 'kilo.json'));
  });

  it('KILO_CONFIG wins over KILO_CONFIG_DIR and existing candidates', () => {
    const dir = path.join(tmpDir, 'dir');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'kilo.jsonc'), '{}', 'utf8');
    process.env.KILO_CONFIG_DIR = dir;
    process.env.KILO_CONFIG = path.join(tmpDir, 'explicit.jsonc');
    expect(resolveKiloConfigPath()).toBe(path.resolve(tmpDir, 'explicit.jsonc'));
  });

  it('picks the first existing candidate in precedence order', () => {
    const dir = path.join(tmpDir, 'cfg');
    fs.mkdirSync(dir, { recursive: true });
    process.env.KILO_CONFIG_DIR = dir;
    // Nothing yet -> default kilo.jsonc.
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'kilo.jsonc'));

    fs.writeFileSync(path.join(dir, 'config.json'), '{}', 'utf8');
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'config.json'));

    fs.writeFileSync(path.join(dir, 'opencode.json'), '{}', 'utf8');
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'opencode.json'));

    fs.writeFileSync(path.join(dir, 'opencode.jsonc'), '{}', 'utf8');
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'opencode.jsonc'));

    fs.writeFileSync(path.join(dir, 'kilo.json'), '{}', 'utf8');
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'kilo.json'));

    fs.writeFileSync(path.join(dir, 'kilo.jsonc'), '{}', 'utf8');
    expect(resolveKiloConfigPath()).toBe(path.join(dir, 'kilo.jsonc'));
  });

  it('falls back to XDG_CONFIG_HOME/kilo/kilo.jsonc', () => {
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');
    expect(resolveKiloConfigPath()).toBe(path.join(tmpDir, 'xdg', 'kilo', 'kilo.jsonc'));
  });

  it('re-exports readJsonc from user-config', () => {
    expect(typeof readJsonc).toBe('function');
  });
});
