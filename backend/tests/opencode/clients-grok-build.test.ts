import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPLICATION_USER_KEY,
  AUTH_OPENAI_KEY,
  GrokBuildClientAdapter,
  grokBuildByokPath,
  grokBuildStateDbPath,
  readGrokBuildByok,
  setGrokBuildByokPathForTests,
  setGrokBuildRunningProbe,
} from '../../src/cli/clients/grok-build.js';
import { CORE_ADAPTERS } from '../../src/cli/clients/core-adapters.js';
import { getOcrHomeDir } from '../../src/cli/paths.js';

async function createStore(dbPath: string, blob: Record<string, unknown>, extras: Record<string, string> = {}): Promise<void> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, { create: true });
  db.run('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
  db.query('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run([
    APPLICATION_USER_KEY,
    JSON.stringify(blob),
  ]);
  for (const [key, value] of Object.entries(extras)) {
    db.query('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run([key, value]);
  }
  db.close();
}

async function readStore(dbPath: string): Promise<{ blob: Record<string, unknown>; key: string }> {
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, { readonly: true });
  const blobRow = db.query('SELECT value FROM ItemTable WHERE key = ?').get([APPLICATION_USER_KEY]) as { value?: unknown };
  const keyRow = db.query('SELECT value FROM ItemTable WHERE key = ?').get([AUTH_OPENAI_KEY]) as { value?: unknown };
  db.close();
  const blobText = typeof blobRow?.value === 'string' ? blobRow.value : Buffer.from(blobRow?.value as Uint8Array).toString('utf8');
  const key = typeof keyRow?.value === 'string' ? keyRow.value : keyRow?.value ? Buffer.from(keyRow.value as Uint8Array).toString('utf8') : '';
  return { blob: JSON.parse(blobText) as Record<string, unknown>, key };
}

describe('Grok Build desktop BYOK client adapter', () => {
  let tempDir: string;
  let configPath: string;
  let byokPath: string;
  let adapter: GrokBuildClientAdapter;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-grok-build-'));
    configPath = path.join(tempDir, 'state.vscdb');
    byokPath = path.join(tempDir, 'byok.json');
    adapter = new GrokBuildClientAdapter();
    adapter.getEditorPath = () => configPath;
    setGrokBuildByokPathForTests(byokPath);
    setGrokBuildRunningProbe(() => false);
  });

  afterEach(() => {
    setGrokBuildRunningProbe(undefined);
    setGrokBuildByokPathForTests(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('is registered and resolves the desktop settings store path', () => {
    expect(CORE_ADAPTERS['grok-build']).toBeInstanceOf(GrokBuildClientAdapter);
    expect(grokBuildStateDbPath('win32', 'C:\\Users\\test', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }))
      .toBe(path.join('C:\\Users\\test\\AppData\\Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    expect(grokBuildStateDbPath('darwin', '/Users/test', {}))
      .toBe(path.join('/Users/test', 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    setGrokBuildByokPathForTests(undefined);
    expect(grokBuildByokPath('/Users/test', {})).toBe(path.join('/Users/test', '.grok', 'build-desktop', 'byok.json'));
    setGrokBuildByokPathForTests(byokPath);
  });

  it('refuses setup when no API key is given', async () => {
    await createStore(configPath, { aiSettings: { userAddedModels: ['mine'] } });
    const noKey = await adapter.setup({ port: 4321, models: { main: 'auto' } });
    expect(noKey.success).toBe(false);
    expect(noKey.message).toMatch(/API key/);
  });

  it('writes the Agents Window BYOK file the Models page reads', async () => {
    const setup = await adapter.setup({
      port: 4321,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
    });
    expect(setup.success).toBe(true);
    const byok = readGrokBuildByok(byokPath);
    expect(byok.record.useOpenAIKey).toBe(true);
    expect(byok.record.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(byok.record.openAIKey).toBe('ocr-key');
    expect((await adapter.getStatus()).hooked).toBe(true);
    expect(adapter.getConfigPath()).toBe(byokPath);

    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    expect(fs.existsSync(byokPath)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('writes BYOK fields and the model list, then restores them on teardown', async () => {
    await createStore(
      configPath,
      {
        openAIBaseUrl: 'https://api.openai.com/v1',
        useOpenAIKey: false,
        keepMe: true,
        aiSettings: {
          userAddedModels: ['mine'],
          modelOverrideEnabled: ['mine'],
          modelConfig: { composer: { modelName: 'mine', selectedModels: [{ modelId: 'mine', parameters: [] }] } },
        },
      },
      { [AUTH_OPENAI_KEY]: 'old-key' },
    );
    fs.writeFileSync(byokPath, JSON.stringify({
      openAIKey: 'old-key',
      useOpenAIKey: false,
      openAIBaseUrl: 'https://api.openai.com/v1',
      claudeKey: 'keep-claude',
      useClaudeKey: true,
    }));

    const setup = await adapter.setup({
      port: 4321,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      extraModels: ['openai/gpt-4.1'],
      virtualModels: ['auto', 'pro'],
    });
    expect(setup.success).toBe(true);

    const written = await readStore(configPath);
    expect(written.blob.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(written.blob.useOpenAIKey).toBe(true);
    expect(written.blob.keepMe).toBe(true);
    expect(written.key).toBe('ocr-key');
    const ai = written.blob.aiSettings as Record<string, unknown>;
    expect(ai.userAddedModels).toEqual(['mine', 'auto', 'pro', 'openai/gpt-4.1']);
    expect(ai.modelOverrideEnabled).toEqual(['mine', 'auto', 'pro', 'openai/gpt-4.1']);
    expect((ai.modelConfig as Record<string, { modelName: string }>).composer.modelName).toBe('auto');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);
    expect(fs.existsSync(path.join(getOcrHomeDir(), 'clients', 'grok-build-byok.json'))).toBe(true);

    const byok = readGrokBuildByok(byokPath);
    expect(byok.record.useOpenAIKey).toBe(true);
    expect(byok.record.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(byok.record.openAIKey).toBe('ocr-key');
    expect(byok.record.claudeKey).toBe('keep-claude');
    expect(byok.record.useClaudeKey).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.configPath).toBe(byokPath);
    expect(status.modelSlots?.[0]?.value).toBe('auto');
    expect(status.extraModels).toEqual(['mine', 'openai/gpt-4.1']);

    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    const restored = await readStore(configPath);
    expect(restored.blob.openAIBaseUrl).toBe('https://api.openai.com/v1');
    expect(restored.blob.useOpenAIKey).toBe(false);
    expect(restored.key).toBe('old-key');
    expect((restored.blob.aiSettings as Record<string, unknown>).userAddedModels).toEqual(['mine']);
    const restoredByok = readGrokBuildByok(byokPath);
    expect(restoredByok.record.openAIKey).toBe('old-key');
    expect(restoredByok.record.useOpenAIKey).toBe(false);
    expect(restoredByok.record.openAIBaseUrl).toBe('https://api.openai.com/v1');
    expect(restoredByok.record.claudeKey).toBe('keep-claude');
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('refuses a live desktop app until the caller acknowledges it', async () => {
    await createStore(configPath, { aiSettings: {} });
    setGrokBuildRunningProbe(() => true);
    const blocked = await adapter.setup({ port: 4000, apiKey: 'ocr-key', models: { main: 'auto' } });
    expect(blocked.success).toBe(false);
    expect(blocked.reasonCode).toBe('ide_running');
    expect(blocked.params?.products).toBe('Grok Build');

    const allowed = await adapter.setup({
      port: 4000,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      acknowledgeRunning: true,
    });
    expect(allowed.success).toBe(true);
    expect(readGrokBuildByok(byokPath).record.openAIBaseUrl).toBe('http://127.0.0.1:4000/v1');
  });
});
