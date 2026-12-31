import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse as parseYaml } from 'yaml';
import { GooseClientAdapter, resolveGooseConfigPath } from '../../src/cli/clients/goose.js';

const ORIGINAL_CONFIG = `# goose user comment — must survive every adapter write
active_provider: other
theme: dark
providers:
  other:
    enabled: true
    model: other-model
`;

const ORIGINAL_PROVIDER = JSON.stringify({ name: 'legacy', headers: { Authorization: 'Bearer old-key' }, models: [] }, null, 2) + '\n';

describe('Goose client adapter', () => {
  let tmpDir: string;
  let configPath: string;
  let providerPath: string;
  let adapter: GooseClientAdapter;
  let savedGooseRoot: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-goose-test-'));
    configPath = path.join(tmpDir, 'config.yaml');
    providerPath = path.join(tmpDir, 'custom_providers', 'omnicell-router.json');
    adapter = new GooseClientAdapter();
    adapter.getConfigPath = () => configPath;
    savedGooseRoot = process.env.GOOSE_PATH_ROOT;
  });

  afterEach(() => {
    if (savedGooseRoot === undefined) delete process.env.GOOSE_PATH_ROOT;
    else process.env.GOOSE_PATH_ROOT = savedGooseRoot;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the config.yaml provider entry and exact custom_providers JSON schema', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');

    const res = await adapter.setup({
      port: 4321,
      models: { main: 'auto' },
      apiKey: 'ocr-key-123',
      extraModels: ['prov/thinker'],
      contextWindow: 128000,
    });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('# goose user comment — must survive every adapter write');
    const cfg = parseYaml(raw) as Record<string, any>;
    expect(cfg.active_provider).toBe('omnicell-router');
    expect(cfg.theme).toBe('dark');
    expect(cfg.providers.other).toEqual({ enabled: true, model: 'other-model' });
    expect(cfg.providers['omnicell-router']).toEqual({
      enabled: true,
      model: 'auto',
      configured: true,
    });
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);

    const provider = JSON.parse(fs.readFileSync(providerPath, 'utf8'));
    expect(provider).toEqual({
      name: 'omnicell-router',
      engine: 'openai',
      display_name: 'OmniCellRouter',
      description: 'OmniCellRouter local gateway',
      base_url: 'http://127.0.0.1:4321/v1/chat/completions',
      models: [
        { name: 'auto', context_limit: 200000 },
        { name: 'lite', context_limit: 128000 },
        { name: 'plus', context_limit: 200000 },
        { name: 'pro', context_limit: 400000 },
        { name: 'ultra', context_limit: 1000000 },
        { name: 'prov/thinker', context_limit: 128000 },
      ],
      headers: { Authorization: 'Bearer ocr-key-123' },
      supports_streaming: true,
      requires_auth: false,
    });

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'auto', default: 'auto' }]);
    expect(status.extraModels).toEqual(['prov/thinker']);
    expect(status.artifacts).toEqual([{ path: providerPath, exists: true }]);
    expect(status.details).toContain('http://127.0.0.1:4321/v1/chat/completions');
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

    const provider = JSON.parse(fs.readFileSync(providerPath, 'utf8'));
    expect(provider.models).toEqual([
      { name: 'pro', context_limit: 400000 },
      { name: 'lite', context_limit: 128000 },
      { name: 'plus', context_limit: 200000 },
      { name: 'prov/x', context_limit: 80000 },
    ]);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/x']);
  });

  it('repeat setup keeps the first backups, updates port/model, and preserves the previous key', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    fs.mkdirSync(path.dirname(providerPath), { recursive: true });
    fs.writeFileSync(providerPath, ORIGINAL_PROVIDER, 'utf8');

    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'first-key' });
    const second = await adapter.setup({ port: 5555, models: { main: 'pro' } });
    expect(second.success).toBe(true);

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);
    expect(fs.readFileSync(`${providerPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_PROVIDER);

    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.providers['omnicell-router'].model).toBe('pro');
    const provider = JSON.parse(fs.readFileSync(providerPath, 'utf8'));
    expect(provider.base_url).toBe('http://127.0.0.1:5555/v1/chat/completions');
    expect(provider.headers.Authorization).toBe('Bearer first-key');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.details).toContain('http://127.0.0.1:5555/v1/chat/completions');
  });

  it('teardown restores the original config when a backup exists and deletes provider files', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(providerPath)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(ORIGINAL_CONFIG);
    expect(fs.existsSync(providerPath)).toBe(false);
    expect(fs.existsSync(`${providerPath}.bak.ocr`)).toBe(false);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
  });

  it('teardown strips the hook and removes created files when no backup exists', async () => {
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(configPath)).toBe(true);
    expect(fs.existsSync(providerPath)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(providerPath)).toBe(false);
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    expect(status.exists).toBe(false);
    expect(status.details).toContain('No Goose config file detected');
  });

  it('teardown strips only OCR entries from a hand-hooked config (no backup) leaving other keys', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    // Simulate a hook with no snapshot: replace the config with hooked content
    // plus no backup, and drop the provider file backup.
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });
    fs.rmSync(`${providerPath}.bak.ocr`, { force: true });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(providerPath)).toBe(false);
    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.providers.other).toEqual({ enabled: true, model: 'other-model' });
    expect(cfg.providers['omnicell-router']).toBeUndefined();
    expect(cfg.active_provider).toBeUndefined();
    expect(cfg.theme).toBe('dark');
  });

  it('setup refuses to overwrite an unparseable config.yaml', async () => {
    fs.writeFileSync(configPath, 'providers:\n  bad: [unclosed\n', 'utf8');
    const res = await adapter.setup({ port: 4321, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('Could not parse Goose config');
    expect(fs.existsSync(providerPath)).toBe(false);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('teardown restores a pre-existing provider file from its backup instead of deleting it', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    fs.mkdirSync(path.dirname(providerPath), { recursive: true });
    fs.writeFileSync(providerPath, ORIGINAL_PROVIDER, 'utf8');

    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(`${providerPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(providerPath, 'utf8')).toBe(ORIGINAL_PROVIDER);
    expect(fs.existsSync(`${providerPath}.bak.ocr`)).toBe(false);
  });

  it('teardown leaves the provider file and its snapshot intact when the config cannot be parsed', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    fs.mkdirSync(path.dirname(providerPath), { recursive: true });
    fs.writeFileSync(providerPath, ORIGINAL_PROVIDER, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    const hookedProvider = fs.readFileSync(providerPath, 'utf8');

    // No config snapshot: teardown must parse the live file (and hit the parse error).
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });
    fs.writeFileSync(configPath, 'providers:\n  bad: [unclosed\n', 'utf8');
    const res = await adapter.teardown();
    expect(res.success).toBe(false);
    expect(res.message).toContain('Could not parse Goose config');
    expect(fs.readFileSync(providerPath, 'utf8')).toBe(hookedProvider);
    expect(fs.existsSync(`${providerPath}.bak.ocr`)).toBe(true);
  });

  it('path resolution honors GOOSE_PATH_ROOT', () => {
    process.env.GOOSE_PATH_ROOT = tmpDir;
    expect(resolveGooseConfigPath()).toBe(path.join(path.resolve(tmpDir), 'config', 'config.yaml'));
  });
});
