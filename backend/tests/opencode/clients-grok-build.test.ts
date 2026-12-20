import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPLICATION_USER_KEY,
  GrokBuildClientAdapter,
  grokBuildByokPath,
  grokBuildStateDbPath,
  readGrokBuildByok,
  setGrokBuildByokPathForTests,
  setGrokBuildRunningProbe,
  setGrokBuildSealedOpenerForTests,
  setGrokBuildSidecarPathForTests,
} from '../../src/cli/clients/grok-build.js';
import { CORE_ADAPTERS } from '../../src/cli/clients/core-adapters.js';

async function createStoreWithKey(dbPath: string, key: string, blob: Record<string, unknown>): Promise<void> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, { create: true });
  db.run('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
  db.query('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run([key, JSON.stringify(blob)]);
  db.close();
}

async function createStore(dbPath: string, blob: Record<string, unknown>): Promise<void> {
  await createStoreWithKey(dbPath, APPLICATION_USER_KEY, blob);
}

async function readStoreWithKey(dbPath: string, key: string): Promise<Record<string, unknown>> {
  const { Database } = await import('bun:sqlite');
  const db = new Database(dbPath, { readonly: true });
  const row = db.query('SELECT value FROM ItemTable WHERE key = ?').get([key]) as { value?: unknown };
  db.close();
  const blobText = typeof row?.value === 'string' ? row.value : Buffer.from(row?.value as Uint8Array).toString('utf8');
  return JSON.parse(blobText) as Record<string, unknown>;
}

async function readStore(dbPath: string): Promise<Record<string, unknown>> {
  return readStoreWithKey(dbPath, APPLICATION_USER_KEY);
}

describe('Grok Build desktop BYOK client adapter', () => {
  let tempDir: string;
  let configPath: string;
  let byokPath: string;
  let sidecarPath: string;
  let adapter: GrokBuildClientAdapter;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-grok-build-'));
    configPath = path.join(tempDir, 'state.vscdb');
    byokPath = path.join(tempDir, 'byok.json');
    sidecarPath = path.join(tempDir, 'sidecar.json');
    adapter = new GrokBuildClientAdapter();
    adapter.getEditorPath = () => configPath;
    setGrokBuildByokPathForTests(byokPath);
    setGrokBuildSidecarPathForTests(sidecarPath);
    setGrokBuildRunningProbe(() => false);
    setGrokBuildSealedOpenerForTests(undefined);
  });

  afterEach(() => {
    setGrokBuildRunningProbe(undefined);
    setGrokBuildByokPathForTests(undefined);
    setGrokBuildSidecarPathForTests(undefined);
    setGrokBuildSealedOpenerForTests(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('is registered and resolves the desktop paths', () => {
    expect(CORE_ADAPTERS['grok-build']).toBeInstanceOf(GrokBuildClientAdapter);
    expect(
      grokBuildStateDbPath('win32', 'C:\\Users\\test', { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }),
    ).toBe(path.join('C:\\Users\\test\\AppData\\Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    expect(grokBuildStateDbPath('darwin', '/Users/test', {})).toBe(
      path.join('/Users/test', 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    );
    setGrokBuildByokPathForTests(undefined);
    expect(grokBuildByokPath('/Users/test', {})).toBe(path.join('/Users/test', '.grok', 'build-desktop', 'byok.json'));
    expect(grokBuildByokPath('/Users/test', { MOLTEN_GLASS_DAEMON_DIR: '/data/molten' })).toBe(
      path.join('/data/molten', 'build-desktop', 'byok.json'),
    );
  });

  it('finds the newest desktop profile and follows installed product folder renames', () => {
    const home = path.join(tempDir, 'home');
    const appData = path.join(tempDir, 'AppData', 'Roaming');
    const localAppData = path.join(tempDir, 'AppData', 'Local');
    const cursorDb = path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    const renamedDb = path.join(appData, 'NovaDesk', 'User', 'globalStorage', 'state.vscdb');
    for (const file of [cursorDb, renamedDb]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    fs.utimesSync(cursorDb, new Date(1_000_000), new Date(1_000_000));
    fs.utimesSync(renamedDb, new Date(2_000_000), new Date(2_000_000));
    const installRoot = path.join(localAppData, 'Programs', 'GrokNext', 'resources', 'app');
    fs.mkdirSync(installRoot, { recursive: true });
    fs.writeFileSync(
      path.join(installRoot, 'product.json'),
      JSON.stringify({ nameShort: 'NovaDesk', applicationName: 'novadesk', dataFolderName: '.novadesk' }),
    );
    const env = { APPDATA: appData, LOCALAPPDATA: localAppData, PROGRAMFILES: path.join(tempDir, 'ProgramFiles') };
    expect(grokBuildStateDbPath('win32', home, env)).toBe(renamedDb);
    expect(
      grokBuildStateDbPath('win32', home, { ...env, GROK_BUILD_USER_DATA_DIR: path.join(appData, 'custom') }),
    ).toBe(path.join(appData, 'custom', 'User', 'globalStorage', 'state.vscdb'));
  });

  it('scans multiple BYOK roots, picks the newest file, and honors suffix/overrides', () => {
    setGrokBuildByokPathForTests(undefined);
    const home = path.join(tempDir, 'byok-home');
    const grokFile = path.join(home, '.grok', 'build-desktop', 'byok.json');
    const moltenFile = path.join(home, '.molten-glass', 'byok.json');
    const suffixed = path.join(home, '.grok', 'build-desktop', 'byok-work.json');
    for (const file of [grokFile, moltenFile, suffixed]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
    }
    fs.utimesSync(grokFile, new Date(1_000_000), new Date(1_000_000));
    fs.utimesSync(moltenFile, new Date(2_000_000), new Date(2_000_000));
    fs.utimesSync(suffixed, new Date(3_000_000), new Date(3_000_000));
    expect(grokBuildByokPath(home, {})).toBe(suffixed);

    const suffixHome = path.join(tempDir, 'suffix-home');
    fs.mkdirSync(suffixHome, { recursive: true });
    expect(
      grokBuildByokPath(suffixHome, {
        MOLTEN_GLASS_HOSTED: '1',
        MOLTEN_GLASS_HOST_DATA_FOLDER_NAME: '.cursor-work machine',
      }),
    ).toBe(path.join(suffixHome, '.grok', 'build-desktop', 'byok-work_machine.json'));

    const moltenHome = path.join(tempDir, 'molten-home');
    fs.mkdirSync(path.join(moltenHome, '.molten-glass'), { recursive: true });
    expect(grokBuildByokPath(moltenHome, {})).toBe(path.join(moltenHome, '.molten-glass', 'byok.json'));
    expect(grokBuildByokPath(home, { GROK_BUILD_BYOK_PATH: path.join(tempDir, 'pinned.json') })).toBe(
      path.join(tempDir, 'pinned.json'),
    );
  });

  it('reads future sealed wrappers without the OS opener', () => {
    fs.writeFileSync(
      byokPath,
      JSON.stringify({
        sealed: Buffer.from(
          JSON.stringify({ openAIKey: 'base64-key', useOpenAIKey: true, openAIBaseUrl: 'http://127.0.0.1:4321/v1' }),
        ).toString('base64'),
      }),
    );
    setGrokBuildSealedOpenerForTests(() => null);
    const plain = readGrokBuildByok(byokPath);
    expect(plain.readable).toBe(true);
    expect(plain.record.openAIKey).toBe('base64-key');
    expect(plain.record.useOpenAIKey).toBe(true);

    setGrokBuildSealedOpenerForTests(
      () => `molten-engine:v2:${JSON.stringify({ openAIKey: 'versioned-key', useOpenAIKey: true })}`,
    );
    fs.writeFileSync(byokPath, JSON.stringify({ sealed: 'opaque' }));
    const versioned = readGrokBuildByok(byokPath);
    expect(versioned.readable).toBe(true);
    expect(versioned.record.openAIKey).toBe('versioned-key');
  });

  it('refuses setup when no API key is given', async () => {
    await createStore(configPath, { aiSettings: { userAddedModels: ['mine'] } });
    const noKey = await adapter.setup({ port: 4321, models: { main: 'auto' } });
    expect(noKey.success).toBe(false);
    expect(noKey.message).toMatch(/API key/);
  });

  it('writes the plaintext BYOK file the Models page reads and removes it on teardown', async () => {
    await createStore(configPath, { aiSettings: { userAddedModels: ['mine'] } });
    const setup = await adapter.setup({ port: 4321, apiKey: 'ocr-key', models: { main: 'auto' } });
    expect(setup.success).toBe(true);

    const raw = JSON.parse(fs.readFileSync(byokPath, 'utf8')) as Record<string, unknown>;
    expect(raw.openAIKey).toBe('ocr-key');
    expect(raw.useOpenAIKey).toBe(true);
    expect(raw.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    const byok = readGrokBuildByok(byokPath);
    expect(byok.readable).toBe(true);
    expect(byok.record.useOpenAIKey).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.configPath).toBe(byokPath);
    expect(status.modelSlots?.[0]?.value).toBe('auto');
    expect(status.extraModels).toEqual(['mine']);

    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    expect(fs.existsSync(byokPath)).toBe(false);
    expect(fs.existsSync(sidecarPath)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('keeps other BYOK fields, registers models, and restores both stores on teardown', async () => {
    await createStore(configPath, {
      keepMe: true,
      aiSettings: {
        userAddedModels: ['mine'],
        modelOverrideEnabled: ['mine'],
        modelConfig: { composer: { modelName: 'mine', selectedModels: [{ modelId: 'mine', parameters: [] }] } },
      },
    });
    const originalByok = {
      openAIKey: 'old-key',
      useOpenAIKey: false,
      openAIBaseUrl: 'https://api.openai.com/v1',
      claudeKey: 'keep-claude',
      useClaudeKey: true,
    };
    fs.writeFileSync(byokPath, JSON.stringify(originalByok));

    const setup = await adapter.setup({
      port: 4321,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      extraModels: ['openai/gpt-4.1'],
      virtualModels: ['auto', 'pro'],
    });
    expect(setup.success).toBe(true);

    const written = await readStore(configPath);
    expect(written.keepMe).toBe(true);
    const ai = written.aiSettings as Record<string, unknown>;
    expect(ai.userAddedModels).toEqual(['mine', 'auto', 'pro', 'openai/gpt-4.1']);
    expect(ai.modelOverrideEnabled).toEqual(['mine', 'auto', 'pro', 'openai/gpt-4.1']);
    expect((ai.modelConfig as Record<string, { modelName: string }>).composer.modelName).toBe('auto');
    expect(fs.existsSync(`${byokPath}.bak.ocr`)).toBe(true);
    expect(fs.existsSync(sidecarPath)).toBe(true);

    const byok = readGrokBuildByok(byokPath);
    expect(byok.record.useOpenAIKey).toBe(true);
    expect(byok.record.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(byok.record.openAIKey).toBe('ocr-key');
    expect(byok.record.claudeKey).toBe('keep-claude');
    expect(byok.record.useClaudeKey).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots?.[0]?.value).toBe('auto');
    expect(status.extraModels).toEqual(['mine', 'openai/gpt-4.1']);

    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    expect(JSON.parse(fs.readFileSync(byokPath, 'utf8'))).toEqual(originalByok);
    expect(fs.existsSync(`${byokPath}.bak.ocr`)).toBe(false);
    expect(fs.existsSync(sidecarPath)).toBe(false);
    const restored = await readStore(configPath);
    const restoredAi = restored.aiSettings as Record<string, unknown>;
    expect(restoredAi.userAddedModels).toEqual(['mine']);
    expect(restoredAi.modelOverrideEnabled).toEqual(['mine']);
    expect((restoredAi.modelConfig as Record<string, { modelName: string }>).composer.modelName).toBe('mine');
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('reads a sealed BYOK file and strips the engine prefix', () => {
    fs.writeFileSync(byokPath, JSON.stringify({ sealed: 'ZW5jcnlwdGVk' }));
    setGrokBuildSealedOpenerForTests((sealed) => {
      expect(sealed).toBe('ZW5jcnlwdGVk');
      return `molten-engine:${JSON.stringify({
        openAIKey: 'old',
        useOpenAIKey: true,
        openAIBaseUrl: 'http://127.0.0.1:4321/v1',
      })}`;
    });
    const byok = readGrokBuildByok(byokPath);
    expect(byok.readable).toBe(true);
    expect(byok.record.openAIKey).toBe('old');
    expect(byok.record.openAIBaseUrl).toBe('http://127.0.0.1:4321/v1');
    expect(byok.record.useOpenAIKey).toBe(true);
  });

  it('treats an undecryptable sealed file as unreadable', () => {
    fs.writeFileSync(byokPath, JSON.stringify({ sealed: 'ZW5jcnlwdGVk' }));
    setGrokBuildSealedOpenerForTests(() => null);
    const byok = readGrokBuildByok(byokPath);
    expect(byok.exists).toBe(true);
    expect(byok.readable).toBe(false);
  });

  it('reads/writes an alternate applicationUser row and preserves non-string entries', async () => {
    const altKey =
      'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser.v2';
    await createStoreWithKey(configPath, altKey, {
      aiSettings: {
        userAddedModels: ['mine', { preserve: true }],
        modelOverrideEnabled: ['mine', 42],
        modelOverrideDisabled: ['blocked', { keep: 1 }],
        modelConfig: { composer: { selectedModels: [{ modelId: 'mine', parameters: [] }] } },
      },
    });
    const setup = await adapter.setup({ port: 4321, apiKey: 'ocr-key', models: { main: 'auto' } });
    expect(setup.success).toBe(true);
    const written = await readStoreWithKey(configPath, altKey);
    const ai = written.aiSettings as Record<string, unknown>;
    expect(ai.userAddedModels).toContain('auto');
    expect(ai.userAddedModels).toContainEqual({ preserve: true });
    expect(ai.modelOverrideEnabled).toContainEqual(42);
    expect(ai.modelOverrideDisabled).toContainEqual({ keep: 1 });
    expect((ai.modelConfig as Record<string, Record<string, unknown>>).composer.modelName).toBe('auto');

    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
    expect(sidecar.previousComposerModel).toBe('mine');
    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    const restored = await readStoreWithKey(configPath, altKey);
    const restoredAi = restored.aiSettings as Record<string, unknown>;
    expect(restoredAi.userAddedModels).toContain('mine');
    expect(restoredAi.userAddedModels).not.toContain('auto');
    expect(restoredAi.userAddedModels).toContainEqual({ preserve: true });
    expect(restoredAi.modelOverrideEnabled).toContainEqual(42);
    expect((restoredAi.modelConfig as Record<string, Record<string, unknown>>).composer.modelName).toBe('mine');
  });

  it('understands legacy sidecar field names on update and teardown', async () => {
    await createStore(configPath, {
      aiSettings: {
        userAddedModels: ['mine'],
        modelOverrideEnabled: ['mine'],
        modelConfig: { composer: { modelName: 'mine', selectedModels: [{ modelId: 'mine', parameters: [] }] } },
      },
    });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:1111/v1',
        models: ['old'],
        previousComposer: 'mine',
        created: true,
      }),
    );
    const setup = await adapter.setup({ port: 4321, apiKey: 'ocr-key', models: { main: 'auto' } });
    expect(setup.success).toBe(true);
    const updated = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
    expect(updated.previousComposerModel).toBe('mine');
    expect(updated.byokCreated).toBe(true);
    const teardown = await adapter.teardown();
    expect(teardown.success).toBe(true);
    const restored = await readStore(configPath);
    const restoredAi = restored.aiSettings as Record<string, unknown>;
    expect(restoredAi.userAddedModels).toEqual(['mine']);
    expect((restoredAi.modelConfig as Record<string, Record<string, unknown>>).composer.modelName).toBe('mine');
  });

  it('refuses setup and teardown while Grok Build is running unless acknowledged', async () => {
    setGrokBuildRunningProbe(() => true);
    const blocked = await adapter.setup({ port: 4321, apiKey: 'ocr-key', models: { main: 'auto' } });
    expect(blocked.success).toBe(false);
    expect(blocked.reasonCode).toBe('ide_running');
    expect(fs.existsSync(byokPath)).toBe(false);

    const forced = await adapter.setup({
      port: 4321,
      apiKey: 'ocr-key',
      models: { main: 'auto' },
      acknowledgeRunning: true,
    });
    expect(forced.success).toBe(true);

    const teardownBlocked = await adapter.teardown();
    expect(teardownBlocked.success).toBe(false);
    expect(teardownBlocked.reasonCode).toBe('ide_running');
    expect(fs.existsSync(byokPath)).toBe(true);

    const teardownForced = await adapter.teardown({ acknowledgeRunning: true });
    expect(teardownForced.success).toBe(true);
    expect(fs.existsSync(byokPath)).toBe(false);
  });
});
