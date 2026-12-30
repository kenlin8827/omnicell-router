import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GeminiCliClientAdapter, resolveGeminiSettingsPath } from '../../src/cli/clients/gemini-cli.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { readJsonc } from '../../src/opencode/user-config.js';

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
    if (savedGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = savedGeminiHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the exact settings + managed .env schema and preserves unrelated keys/comments', async () => {
    fs.writeFileSync(configPath, ORIGINAL_SETTINGS, 'utf8');
    fs.writeFileSync(envPath, 'FOO=bar\n', 'utf8');

    const res = await adapter.setup({
      port: 4321,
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
    expect(Object.keys(settings).sort()).toEqual(['model', 'security', 'theme']);
    expect(fs.readFileSync(configPath, 'utf8')).toContain('// user comment — must survive every adapter write');

    const envRaw = fs.readFileSync(envPath, 'utf8');
    expect(envRaw).toContain('FOO=bar');
    const expectedBlock = [
      BLOCK_START,
      'GEMINI_API_KEY=ocr-key-123',
      'GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4321',
      'GEMINI_API_KEY_AUTH_MECHANISM=bearer',
      BLOCK_END,
    ].join('\n');
    expect(envRaw).toContain(expectedBlock);
    // Single-model adapter: virtuals/extras are ignored.
    expect(envRaw).not.toContain('ignored/extra');

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_SETTINGS);
    expect(fs.readFileSync(`${envPath}.bak.ocr`, 'utf8')).toBe('FOO=bar\n');

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'pro', default: 'auto' }]);
    expect(status.extraModels).toBeUndefined();
    expect(status.artifacts).toEqual([{ path: envPath, exists: true }]);
    expect(status.details).toContain('http://127.0.0.1:4321');
    expect(status.details).toContain('trusted folders');
  });

  it('repeat setup preserves the first backup, updates port/model, and keeps the previous key', async () => {
    const gwPort = defaultGatewayPort();
    const laterPort = gwPort === 5555 ? 5556 : 5555;
    fs.writeFileSync(configPath, ORIGINAL_SETTINGS, 'utf8');
    fs.writeFileSync(envPath, 'FOO=bar\n', 'utf8');

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, apiKey: 'first-key' });
    const firstStatus = await adapter.getStatus();
    expect(firstStatus.details).toContain(`Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}, 1 model)`);
    expect(firstStatus.modelSlots[0].value).toBe('auto');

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
