import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse as parseYaml } from 'yaml';
import { MinimaxCodeClientAdapter, resolveMinimaxConfigPath } from '../../src/cli/clients/minimax-code.js';

const ORIGINAL_CONFIG = `# minimax user comment — must survive every adapter write
theme: dark
defaultModel: something-else
custom_provider:
  other:
    name: Other
`;

describe('MiniMax Code client adapter', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: MinimaxCodeClientAdapter;
  let savedMinimaxDataDir: string | undefined;
  let savedMavisDataDir: string | undefined;
  let savedMinimaxProfile: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-minimax-test-'));
    configPath = path.join(tmpDir, 'config.yaml');
    adapter = new MinimaxCodeClientAdapter();
    adapter.getConfigPath = () => configPath;
    savedMinimaxDataDir = process.env.MINIMAX_DATA_DIR;
    savedMavisDataDir = process.env.MAVIS_DATA_DIR;
    savedMinimaxProfile = process.env.MINIMAX_PROFILE;
  });

  afterEach(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('MINIMAX_DATA_DIR', savedMinimaxDataDir);
    restore('MAVIS_DATA_DIR', savedMavisDataDir);
    restore('MINIMAX_PROFILE', savedMinimaxProfile);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the exact custom_provider tree and defaultModel schema', async () => {
    const res = await adapter.setup({
      port: 4321,
      models: { main: 'auto' },
      apiKey: 'ocr-key-123',
      extraModels: ['prov/thinker'],
      contextWindow: 128000,
    });
    expect(res.success).toBe(true);

    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.defaultModel).toBe('custom_provider:omnicell-router/auto');
    const entry = cfg.custom_provider['omnicell-router'];
    expect(entry.name).toBe('OmniCellRouter');
    expect(entry.kind).toBe('custom');
    expect(entry.enabled).toBe(true);
    expect(entry.api).toBe('openai-completions');
    expect(entry.options).toEqual({ baseURL: 'http://127.0.0.1:4321/v1', apiKey: 'ocr-key-123' });
    expect(entry.models).toEqual({
      auto: {
        name: 'auto',
        enabled: true,
        limit: { context: 200000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
      lite: {
        name: 'lite',
        enabled: true,
        limit: { context: 128000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
      plus: {
        name: 'plus',
        enabled: true,
        limit: { context: 200000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
      pro: {
        name: 'pro',
        enabled: true,
        limit: { context: 400000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
      ultra: {
        name: 'ultra',
        enabled: true,
        limit: { context: 1000000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
      'prov/thinker': {
        name: 'prov/thinker',
        enabled: true,
        limit: { context: 128000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
      },
    });

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'auto', default: 'auto' }]);
    expect(status.extraModels).toEqual(['prov/thinker']);
    expect(status.details).toContain('http://127.0.0.1:4321/v1');
  });

  it('setup preserves unrelated keys/comments and merges other custom providers', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('# minimax user comment — must survive every adapter write');
    const cfg = parseYaml(raw) as Record<string, any>;
    expect(cfg.theme).toBe('dark');
    expect(cfg.custom_provider.other).toEqual({ name: 'Other' });
    expect(cfg.custom_provider['omnicell-router']).toBeDefined();
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);
  });

  it('composes main + scoped virtuals + extras and excludes virtuals from extraModels', async () => {
    const res = await adapter.setup({
      port: 4321,
      models: { main: 'pro' },
      apiKey: 'k',
      virtualModels: ['lite', 'plus'],
      extraModels: ['prov/x'],
      contextWindow: 80000,
    });
    expect(res.success).toBe(true);

    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    const entry = cfg.custom_provider['omnicell-router'];
    expect(Object.keys(entry.models)).toEqual(['pro', 'lite', 'plus', 'prov/x']);
    expect(entry.models.pro.limit.context).toBe(400000);
    expect(entry.models['prov/x'].limit.context).toBe(80000);
    expect(cfg.defaultModel).toBe('custom_provider:omnicell-router/pro');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/x']);
  });

  it('repeat setup keeps the first backup, updates port/model, and preserves the previous key', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'first-key' });
    const second = await adapter.setup({ port: 5555, models: { main: 'pro' } });
    expect(second.success).toBe(true);

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);
    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    const entry = cfg.custom_provider['omnicell-router'];
    expect(cfg.defaultModel).toBe('custom_provider:omnicell-router/pro');
    expect(entry.options.baseURL).toBe('http://127.0.0.1:5555/v1');
    expect(entry.options.apiKey).toBe('first-key');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.details).toContain('http://127.0.0.1:5555/v1');
  });

  it('teardown restores the original file when a backup exists', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect((await adapter.getStatus()).hooked).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(ORIGINAL_CONFIG);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    expect(status.modelSlots[0].value).toBeUndefined();
  });

  it('teardown strips the hook and deletes a file created by setup when no backup exists', async () => {
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(configPath)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    expect(status.exists).toBe(false);
    expect(status.details).toContain('No MiniMax Code config file detected');
  });

  it('teardown strips only OCR entries and keeps unrelated keys when no backup exists', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.custom_provider.other).toEqual({ name: 'Other' });
    expect(cfg.custom_provider['omnicell-router']).toBeUndefined();
    expect(cfg.defaultModel).toBeUndefined();
    expect(cfg.theme).toBe('dark');
  });

  it('setup refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, 'custom_provider: [unclosed\n', 'utf8');
    const res = await adapter.setup({ port: 4321, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('Could not parse MiniMax Code config');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('custom_provider: [unclosed\n');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('path resolution prefers MINIMAX_DATA_DIR, then MAVIS_DATA_DIR, then MINIMAX_PROFILE, then ~/.minimax', () => {
    delete process.env.MAVIS_DATA_DIR;
    delete process.env.MINIMAX_PROFILE;
    process.env.MINIMAX_DATA_DIR = tmpDir;
    expect(resolveMinimaxConfigPath()).toBe(path.join(path.resolve(tmpDir), 'config.yaml'));

    delete process.env.MINIMAX_DATA_DIR;
    process.env.MAVIS_DATA_DIR = tmpDir;
    expect(resolveMinimaxConfigPath()).toBe(path.join(path.resolve(tmpDir), 'config.yaml'));

    delete process.env.MAVIS_DATA_DIR;
    process.env.MINIMAX_PROFILE = 'work';
    expect(resolveMinimaxConfigPath()).toBe(path.join(os.homedir(), '.minimax-work', 'config.yaml'));

    delete process.env.MINIMAX_PROFILE;
    expect(resolveMinimaxConfigPath()).toBe(path.join(os.homedir(), '.minimax', 'config.yaml'));
  });
});
