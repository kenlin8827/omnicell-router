import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  FactoryClientAdapter,
  resolveFactoryConfigPath,
} from '../../src/cli/clients/factory.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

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

describe('Factory AI Droid client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: FactoryClientAdapter;

  const readJson = (p = configPath): any => JSON.parse(fs.readFileSync(p, 'utf8'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-factory-test-'));
    configPath = path.join(tmpDir, 'settings.json');
    adapter = new FactoryClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes owned custom models, preserves unrelated settings and reports status', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'dark',
      other: { keep: true },
      customModels: [
        {
          id: 'custom:user-1',
          model: 'user-model',
          displayName: 'User Model',
          baseUrl: 'https://example.com/v1',
          apiKey: 'user-key',
          provider: 'custom',
        },
        {
          id: 'custom:omnicell-router-99',
          model: 'old-ocr-model',
          displayName: 'Old OCR',
          baseUrl: 'http://127.0.0.1:9999/v1',
          apiKey: 'first-key',
          provider: 'generic-chat-completion-api',
        },
      ],
      model: 'custom:user-1',
    }, null, 2), 'utf8');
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
      virtualModels: ['lite', 'plus'],
      extraModels: ['prov/other'],
      contextWindow: 64000,
    });
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const cfg = readJson();
    expect(cfg.theme).toBe('dark');
    expect(cfg.other).toEqual({ keep: true });
    expect(cfg.model).toBe('custom:omnicell-router-0');
    expect(cfg.customModels).toHaveLength(5);
    expect(cfg.customModels[0].id).toBe('custom:user-1');

    const owned = cfg.customModels.slice(1);
    expect(owned.map((e: any) => e.id)).toEqual([
      'custom:omnicell-router-0',
      'custom:omnicell-router-1',
      'custom:omnicell-router-2',
      'custom:omnicell-router-3',
    ]);
    expect(owned.map((e: any) => e.model)).toEqual(['prov/thinker', 'lite', 'plus', 'prov/other']);
    expect(owned[0]).toEqual({
      id: 'custom:omnicell-router-0',
      model: 'prov/thinker',
      displayName: 'Thinker Pro · prov',
      baseUrl: `http://127.0.0.1:${gwPort}/v1`,
      apiKey: 'first-key',
      provider: 'generic-chat-completion-api',
      maxContextLimit: 200000,
      maxOutputTokens: 8192,
    });
    expect(owned[3]).toEqual({
      id: 'custom:omnicell-router-3',
      model: 'prov/other',
      displayName: 'prov/other',
      baseUrl: `http://127.0.0.1:${gwPort}/v1`,
      apiKey: 'first-key',
      provider: 'generic-chat-completion-api',
      maxContextLimit: 64000,
    });

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('prov/thinker');
    expect(status.extraModels).toEqual(['prov/other']);
    expect(status.details).toContain(
      `Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}/v1, 4 model(s))`,
    );
  });

  it('keeps the first backup across repeat setup and updates port and model', async () => {
    const original = JSON.stringify({
      theme: 'original',
      customModels: [
        { id: 'custom:user-1', model: 'user', displayName: 'User', baseUrl: 'https://x/v1', apiKey: 'u', provider: 'p' },
      ],
      model: 'custom:user-1',
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');
    const gwPort = defaultGatewayPort();

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, apiKey: 'first-key', virtualModels: [] });
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const second = await adapter.setup({
      port: gwPort + 1,
      models: { main: 'pro' },
      extraModels: ['prov/x'],
      virtualModels: [],
    });
    expect(second.success).toBe(true);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const cfg = readJson();
    expect(cfg.model).toBe('custom:omnicell-router-0');
    const owned = cfg.customModels.filter((e: any) => e.id.startsWith('custom:omnicell-router-'));
    expect(owned.map((e: any) => e.model)).toEqual(['pro', 'prov/x']);
    expect(owned.every((e: any) => e.baseUrl === `http://127.0.0.1:${gwPort + 1}/v1`)).toBe(true);
    expect(owned.every((e: any) => e.apiKey === 'first-key')).toBe(true);
    expect(cfg.customModels[0].id).toBe('custom:user-1');

    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/x']);
    expect(status.details).toContain('stale');
    expect(status.details).toContain('re-apply setup');
  });

  it('refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4000, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Factory AI Droid config at ${configPath} — fix it manually or remove it, then retry.`,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('getStatus reports a missing config', async () => {
    const status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);
    expect(status.details).toBe(`No Factory AI Droid config file detected (${configPath})`);
    expect(status.modelSlots[0].value).toBeUndefined();
    expect(status.extraModels).toEqual([]);
  });

  it('teardown restores the original config when a backup exists', async () => {
    const original = JSON.stringify({
      theme: 'dark',
      customModels: [
        { id: 'custom:user-1', model: 'user', displayName: 'User', baseUrl: 'https://x/v1', apiKey: 'u', provider: 'p' },
      ],
      model: 'custom:user-1',
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k' });
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips owned entries and deletes a config created without a backup', async () => {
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

  it('composes main, virtual models and extras, using the placeholder key when none is available', async () => {
    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      extraModels: ['prov/a', 'auto'],
      virtualModels: ['lite', 'pro'],
    });
    const cfg = readJson();
    expect(cfg.customModels.map((e: any) => e.model)).toEqual(['auto', 'lite', 'pro', 'prov/a']);
    expect(cfg.customModels.every((e: any) => e.apiKey === '***')).toBe(true);
    expect(cfg.model).toBe('custom:omnicell-router-0');

    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('auto');
    expect(status.extraModels).toEqual(['prov/a']);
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
    expect(after).not.toContain('customModels');
  });
});

describe('Factory config path resolution', () => {
  it('targets ~/.factory/settings.json', () => {
    expect(resolveFactoryConfigPath()).toBe(path.join(os.homedir(), '.factory', 'settings.json'));
  });
});
