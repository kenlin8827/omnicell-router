import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  ZedClientAdapter,
  resolveZedConfigPath,
} from '../../src/cli/clients/zed.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import { readJsonc } from '../../src/opencode/user-config.js';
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

describe('Zed client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: ZedClientAdapter;

  const readJsoncFile = (p = configPath): any => readJsonc(p);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-zed-test-'));
    configPath = path.join(tmpDir, 'settings.json');
    adapter = new ZedClientAdapter();
    adapter.getConfigPath = () => configPath;
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    delete process.env.APPDATA;
    delete process.env.XDG_CONFIG_HOME;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('setup writes the provider and default model while preserving JSONC comments and unrelated keys', async () => {
    const original = [
      '{',
      '  // keep this comment',
      '  "theme": "One Dark",',
      '  "language_models": {',
      '    "openai_compatible": {',
      '      "user-provider": { "api_url": "https://example.com/v1" }',
      '    }',
      '  },',
      '  "agent": {',
      '    "default_model": { "provider": "openai", "model": "gpt-user", "enable_thinking": false },',
      '    "other": true',
      '  }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, original, 'utf8');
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
      apiKey: 'ignored-key',
      virtualModels: ['lite', 'plus'],
      extraModels: ['prov/other'],
      contextWindow: 64000,
    });
    expect(res.success).toBe(true);
    expect(res.secretStoragePending).toBe(true);
    expect(res.message).toContain(
      `Zed configured to route via OCR (http://127.0.0.1:${gwPort}/v1, 4 model(s)).`,
    );
    expect(res.message).toContain('OMNICELL_ROUTER_API_KEY');
    expect(res.message).toContain(`${configPath}.bak.ocr`);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('// keep this comment');

    const cfg = readJsoncFile();
    expect(cfg.theme).toBe('One Dark');
    expect(cfg.language_models.openai_compatible['user-provider']).toEqual({
      api_url: 'https://example.com/v1',
    });
    const entry = cfg.language_models.openai_compatible['omnicell-router'];
    expect(entry.api_url).toBe(`http://127.0.0.1:${gwPort}/v1`);
    expect(entry.available_models.map((m: any) => m.name)).toEqual([
      'prov/thinker', 'lite', 'plus', 'prov/other',
    ]);
    expect(entry.available_models[0]).toEqual({
      name: 'prov/thinker',
      display_name: 'Thinker Pro · prov',
      max_tokens: 200000,
      max_output_tokens: 8192,
      capabilities: { tools: true, chat_completions: true },
    });
    expect(entry.available_models[3]).toEqual({
      name: 'prov/other',
      display_name: 'prov/other',
      max_tokens: 64000,
      capabilities: { tools: true, chat_completions: true },
    });
    expect(cfg.agent.default_model).toEqual({
      provider: 'omnicell-router',
      model: 'prov/thinker',
      enable_thinking: false,
    });
    expect(cfg.agent.other).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('prov/thinker');
    expect(status.extraModels).toEqual(['prov/other']);
    expect(status.details).toContain('Routed to OmniCellRouter gateway');
    expect(status.details).toContain('OMNICELL_ROUTER_API_KEY');
  });

  it('keeps the first backup across repeat setup and updates port and default model', async () => {
    const original = '{\n  // original comment\n  "theme": "Original"\n}\n';
    fs.writeFileSync(configPath, original, 'utf8');
    const gwPort = defaultGatewayPort();

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, virtualModels: [] });
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const second = await adapter.setup({
      port: gwPort + 1,
      models: { main: 'pro' },
      extraModels: ['prov/x'],
      virtualModels: [],
    });
    expect(second.success).toBe(true);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const cfg = readJsoncFile();
    expect(cfg.language_models.openai_compatible['omnicell-router'].api_url).toBe(
      `http://127.0.0.1:${gwPort + 1}/v1`,
    );
    expect(cfg.language_models.openai_compatible['omnicell-router'].available_models.map((m: any) => m.name))
      .toEqual(['pro', 'prov/x']);
    expect(cfg.agent.default_model).toEqual({ provider: 'omnicell-router', model: 'pro' });
    expect(fs.readFileSync(configPath, 'utf8')).toContain('// original comment');
  });

  it('refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4000 });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Zed Editor config at ${configPath} — fix it manually or remove it, then retry.`,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('getStatus reports a missing config', async () => {
    const status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);
    expect(status.details).toBe(`No Zed Editor config file detected (${configPath})`);
    expect(status.modelSlots[0].value).toBeUndefined();
    expect(status.extraModels).toEqual([]);
  });

  it('teardown restores the original JSONC when a backup exists', async () => {
    const original = '{\n  // keep me\n  "theme": "Dark"\n}\n';
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: [] });
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips the hook and deletes a config created without a backup', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown restores-then-strips when the backup snapshotted a hooked file', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: [] });
    await adapter.setup({ port: 4001, models: { main: 'pro' }, virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(readJsoncFile()).toEqual({});
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('composes main, virtual models and concrete extras in order', async () => {
    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      extraModels: ['prov/a', 'auto'],
      virtualModels: ['lite', 'pro'],
    });
    const cfg = readJsoncFile();
    expect(cfg.language_models.openai_compatible['omnicell-router'].available_models.map((m: any) => m.name))
      .toEqual(['auto', 'lite', 'pro', 'prov/a']);
    expect(cfg.agent.default_model).toEqual({ provider: 'omnicell-router', model: 'auto' });
    const status = await adapter.getStatus();
    expect(status.extraModels).toEqual(['prov/a']);
  });
});

describe('Zed config path resolution', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved.APPDATA = process.env.APPDATA;
    saved.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    delete process.env.APPDATA;
    delete process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    for (const key of ['APPDATA', 'XDG_CONFIG_HOME'] as const) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('uses the platform config root and honors its env override', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-zed-path-'));
    try {
      if (process.platform === 'win32') {
        process.env.APPDATA = ` ${dir} `;
        expect(resolveZedConfigPath()).toBe(path.join(dir, 'Zed', 'settings.json'));
        delete process.env.APPDATA;
        expect(resolveZedConfigPath()).toBe(
          path.join(os.homedir(), 'AppData', 'Roaming', 'Zed', 'settings.json'),
        );
      } else {
        process.env.XDG_CONFIG_HOME = ` ${dir} `;
        expect(resolveZedConfigPath()).toBe(path.join(dir, 'zed', 'settings.json'));
        delete process.env.XDG_CONFIG_HOME;
        expect(resolveZedConfigPath()).toBe(path.join(os.homedir(), '.config', 'zed', 'settings.json'));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
