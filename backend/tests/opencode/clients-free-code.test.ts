import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse as parseYaml } from 'yaml';
import { FreeCodeClientAdapter, resolveFreeCodeConfigPath } from '../../src/cli/clients/free-code.js';

const ORIGINAL_CONFIG = `# free-code user comment — must survive every adapter write
provider: other
theme: dark
`;

describe('Free Code client adapter', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: FreeCodeClientAdapter;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-free-code-test-'));
    configPath = path.join(tmpDir, 'config.yaml');
    adapter = new FreeCodeClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the exact single-model schema and preserves unrelated keys/comments', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter.setup({
      port: 4321,
      models: { main: 'pro' },
      apiKey: 'ocr-key-123',
      extraModels: ['ignored/extra'],
      virtualModels: ['lite'],
    });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('# free-code user comment — must survive every adapter write');
    const cfg = parseYaml(raw) as Record<string, any>;
    expect(cfg.provider).toBe('omnicell-router');
    expect(cfg.api_url).toBe('http://127.0.0.1:4321/v1/chat/completions');
    expect(cfg.api_key).toBe('ocr-key-123');
    expect(cfg.model).toBe('pro');
    expect(cfg.theme).toBe('dark');
    expect(Object.keys(cfg).sort()).toEqual(['api_key', 'api_url', 'model', 'provider', 'theme']);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'pro', default: 'auto' }]);
    expect(status.extraModels).toBeUndefined();
    expect(status.details).toContain('http://127.0.0.1:4321/v1/chat/completions');
  });

  it('repeat setup keeps the first backup, updates port/model, and preserves the previous key', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'first-key' });
    const second = await adapter.setup({ port: 5555, models: { main: 'pro' } });
    expect(second.success).toBe(true);

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);
    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.provider).toBe('omnicell-router');
    expect(cfg.api_url).toBe('http://127.0.0.1:5555/v1/chat/completions');
    expect(cfg.api_key).toBe('first-key');
    expect(cfg.model).toBe('pro');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.details).toContain('http://127.0.0.1:5555/v1/chat/completions');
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
    expect(status.details).toContain('No Free Code config file detected');
  });

  it('teardown strips only OCR-owned keys and keeps unrelated keys when no backup exists', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter.setup({ port: 4321, models: { main: 'auto' }, apiKey: 'k' });
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const cfg = parseYaml(fs.readFileSync(configPath, 'utf8')) as Record<string, any>;
    expect(cfg.provider).toBeUndefined();
    expect(cfg.api_url).toBeUndefined();
    expect(cfg.api_key).toBeUndefined();
    expect(cfg.model).toBeUndefined();
    expect(cfg.theme).toBe('dark');
  });

  it('setup refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, 'provider: [unclosed\n', 'utf8');
    const res = await adapter.setup({ port: 4321, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('Could not parse Free Code config');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('provider: [unclosed\n');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('path resolution ends with .free-code/config.yaml', () => {
    expect(resolveFreeCodeConfigPath()).toBe(path.join(os.homedir(), '.free-code', 'config.yaml'));
  });
});
