import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import {
  AntigravityClientAdapter,
  antigravityVersionFact,
  resolveAntigravityConfigPath,
} from '../../src/cli/clients/antigravity.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { RUNTIME_METADATA } from '../../src/runtime/metadata.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import { VIRTUAL_AUTO_IDS } from '../../src/cli/types.js';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogModel, CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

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

describe('Antigravity client adapter — config hook', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: AntigravityClientAdapter;

  const readJson = (p = configPath): any => JSON.parse(fs.readFileSync(p, 'utf8'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-antigravity-test-'));
    configPath = path.join(tmpDir, 'config.json');
    adapter = new AntigravityClientAdapter();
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

  it('setup writes the Enterprise Gateway block and model list, preserving unrelated keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'dark',
      nested: { keep: true },
      gateway: { enabled: false, url: 'https://old.example.com', apiKey: 'old-key' },
      models: { defaultModelId: 'old-model', list: [{ modelId: 'old-model' }] },
    }), 'utf8');
    injectCatalog([
      {
        id: 'vision',
        name: 'Vision Pro',
        reasoning: true,
        tool_call: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 200000, output: 8192 },
      } as any,
      {
        id: 'plain',
        name: 'Plain',
        modalities: { input: ['text'], output: ['text'] },
      } as any,
    ]);
    const gwPort = defaultGatewayPort();

    const res = await adapter.setup({
      port: gwPort,
      models: { main: 'prov/vision' },
      apiKey: 'ocr-key',
      virtualModels: ['lite', 'plus'],
      extraModels: ['prov/plain'],
    });
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const cfg = readJson();
    expect(cfg.theme).toBe('dark');
    expect(cfg.nested).toEqual({ keep: true });

    expect(cfg.gateway).toEqual({
      enabled: true,
      url: `http://127.0.0.1:${gwPort}`,
      apiKey: 'ocr-key',
      wireProtocol: 'genai',
      customHeaders: { 'x-goog-api-key': 'ocr-key' },
    });
    expect(cfg.models.defaultModelId).toBe('prov/vision');
    expect(cfg.models.list.map((m: any) => m.modelId)).toEqual([
      'prov/vision', 'lite', 'plus', 'prov/plain',
    ]);
    expect(cfg.models.list[0]).toEqual({
      modelId: 'prov/vision',
      displayName: 'Vision Pro · prov',
      maxTokens: 200000,
      maxOutputTokens: 8192,
      supportsThinking: true,
      supportsImages: true,
    });
    // No context window means no maxTokens/maxOutputTokens; booleans omitted unless true.
    expect(cfg.models.list[3]).toEqual({ modelId: 'prov/plain', displayName: 'Plain · prov' });
    // Virtual aliases stay their bare routing-slot id as the picker name — the
    // resolved leader model would name every tier identically.
    expect(cfg.models.list[1].modelId).toBe('lite');
    expect(cfg.models.list[1].displayName).toBe('lite');
    expect(cfg.models.list[2].displayName).toBe('plus');
    expect(cfg.models.list[1].supportsThinking).toBe(true);
    expect(cfg.models.list[1].supportsImages).toBeUndefined();
    expect(cfg.models.list[1].maxOutputTokens).toBeUndefined();

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('prov/vision');
    expect(status.extraModels).toEqual(['prov/plain']);
    expect(status.details).toContain(
      `Routed to OmniCellRouter gateway (http://127.0.0.1:${gwPort}, 4 model(s))`,
    );

    const withoutOutput = await (async () => {
      injectCatalog([{ id: 'big', name: 'Big', limit: { context: 128000 } } as any]);
      await adapter.setup({ port: gwPort, models: { main: 'prov/big' }, apiKey: 'ocr-key', virtualModels: [] });
      return readJson().models.list[0];
    })();
    expect(withoutOutput).toEqual({ modelId: 'prov/big', displayName: 'Big · prov', maxTokens: 128000 });
    expect(withoutOutput.maxOutputTokens).toBeUndefined();
  });

  it('keeps the first backup across repeat setup, updates port and main model and reuses the key', async () => {
    const original = JSON.stringify({
      theme: 'original',
      keep: { nested: true },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');
    const gwPort = defaultGatewayPort();

    await adapter.setup({ port: gwPort, models: { main: 'auto' }, apiKey: 'first-key', virtualModels: [] });
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const second = await adapter.setup({
      port: gwPort + 1,
      models: { main: 'pro' },
      virtualModels: ['lite'],
    });
    expect(second.success).toBe(true);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);

    const cfg = readJson();
    expect(cfg.gateway.url).toBe(`http://127.0.0.1:${gwPort + 1}`);
    expect(cfg.gateway.apiKey).toBe('first-key');
    expect(cfg.gateway.customHeaders['x-goog-api-key']).toBe('first-key');
    expect(cfg.models.defaultModelId).toBe('pro');
    expect(cfg.models.list.map((m: any) => m.modelId)).toEqual(['pro', 'lite']);
    expect(cfg.keep).toEqual({ nested: true });

    const status = await adapter.getStatus();
    expect(status.details).toContain('stale');
    expect(status.details).toContain('re-apply setup');
  });

  it('picker display names stay unique: tier aliases keep their id, provider ids carry the upstream namespace', async () => {
    const stub = {
      getModel: () => undefined,
      getModelsByUpstreamName: () => [],
      getCombos: () => [],
      getVariantExposures: () => [],
    } as unknown as ProviderRegistry;
    const deps: GatewayMetaDeps = {
      registry: stub,
      catalogList: async () => [
        {
          id: 'acme', custom: true, connected: true, sources: [],
          models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' } as any],
        },
        {
          id: 'zeta', custom: true, connected: true, sources: [],
          models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' } as any],
        },
      ],
    };
    setGatewayMetaDeps(() => deps);
    const gwPort = defaultGatewayPort();

    await adapter.setup({
      port: gwPort,
      models: { main: 'acme/glm-5.3-flash' },
      apiKey: 'ocr-key',
      virtualModels: ['plus', 'lite'],
      extraModels: ['zeta/glm-5.3-flash'],
    });

    const list = readJson().models.list;
    expect(list.map((m: any) => m.modelId)).toEqual([
      'acme/glm-5.3-flash', 'lite', 'plus', 'zeta/glm-5.3-flash',
    ]);
    expect(list.map((m: any) => m.displayName)).toEqual([
      'GLM-5.3-Flash · acme', 'lite', 'plus', 'GLM-5.3-Flash · zeta',
    ]);
    expect(new Set(list.map((m: any) => m.displayName)).size).toBe(list.length);
  });

  it('appends the registering provider to a bare id resolved through the registry', async () => {
    const stub = {
      getModel: (id: string) => id === 'legacy-model'
        ? { id: 'legacy-model', provider: 'acme', upstreamModel: 'up-legacy' }
        : undefined,
      getModelsByUpstreamName: () => [],
      getCombos: () => [],
      getVariantExposures: () => [],
    } as unknown as ProviderRegistry;
    const deps: GatewayMetaDeps = {
      registry: stub,
      catalogList: async () => [{
        id: 'acme', custom: true, connected: true, sources: [],
        models: [{ id: 'legacy-model', name: 'Legacy' } satisfies CatalogModel],
      }],
    };
    setGatewayMetaDeps(() => deps);

    await adapter.setup({
      port: defaultGatewayPort(),
      models: { main: 'legacy-model' },
      apiKey: 'ocr-key',
      virtualModels: [],
    });

    const entry = readJson().models.list[0];
    expect(entry.modelId).toBe('legacy-model');
    expect(entry.displayName).toBe('Legacy · acme');
  });

  it('writes a placeholder key when no key is supplied and the config is new', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: [] });
    const cfg = readJson();
    expect(cfg.gateway.apiKey).toBe('***');
    expect(cfg.gateway.customHeaders['x-goog-api-key']).toBe('***');
  });

  it('refuses to overwrite an unparseable config', async () => {
    fs.writeFileSync(configPath, '{ broken', 'utf8');
    const res = await adapter.setup({ port: 4000, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Antigravity config at ${configPath} — fix it manually or remove it, then retry.`,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
  });

  it('getStatus reports a missing config', async () => {
    const status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);
    expect(status.details).toBe(`No Antigravity config file detected (${configPath})`);
    expect(status.modelSlots[0].value).toBeUndefined();
    expect(status.extraModels).toEqual([]);
  });

  it('teardown restores the original config when a backup exists', async () => {
    const original = JSON.stringify({
      theme: 'dark',
      gateway: { enabled: false, url: 'https://old.example.com' },
      models: { defaultModelId: 'old', list: [{ modelId: 'old' }] },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips our gateway and deletes a config created without a backup', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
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

  it('teardown leaves a foreign enterprise gateway untouched', async () => {
    const original = JSON.stringify({
      gateway: { enabled: true, url: 'https://gateway.example.com', apiKey: 'remote-key' },
      models: { defaultModelId: 'remote', list: [{ modelId: 'remote' }] },
    }, null, 2);
    fs.writeFileSync(configPath, original, 'utf8');

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(res.message).toContain('left untouched');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('composes main, virtual models and concrete extras without duplicates', async () => {
    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      apiKey: 'k',
      extraModels: ['prov/a', 'auto'],
      virtualModels: ['lite', 'pro'],
    });
    const cfg = readJson();
    const ids = cfg.models.list.map((m: any) => m.modelId);
    expect(ids).toEqual(['auto', 'lite', 'pro', 'prov/a']);
    expect(ids.filter((id: string) => VIRTUAL_AUTO_IDS.has(id))).toEqual(['auto', 'lite', 'pro']);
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
    expect(after).not.toContain('gateway');
  });
});

describe('Antigravity config path resolution', () => {
  it('defaults to ~/.gemini/config/config.json', () => {
    expect(resolveAntigravityConfigPath()).toBe(
      path.join(os.homedir(), '.gemini', 'config', 'config.json'),
    );
  });
});

describe('Antigravity config mode — inbound Gemini wire', () => {
  const TEST_KEY = 'sk-ocr-antigravity-wire-test';
  let tmpDir: string;
  let configPath: string;
  let adapter: AntigravityClientAdapter;
  const config = loadConfig();
  config.host = '127.0.0.1';
  config.webAuth = { enabled: false };
  config.apiKeys = [
    {
      id: 'key-antigravity-wire-test',
      name: 'antigravity.test fixture',
      key: TEST_KEY,
      role: 'user',
      enabled: true,
      createdAt: new Date().toISOString(),
    },
  ];
  const { app } = createServer(config, true); // mockMode = true
  let base = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-antigravity-wire-'));
    configPath = path.join(tmpDir, 'config.json');
    adapter = new AntigravityClientAdapter();
    adapter.getConfigPath = () => configPath;
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
    setGatewayMetaDeps(undefined);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('the written gateway URL + apiKey authenticate agy requests on /v1beta/models', async () => {
    const res = await adapter.setup({
      port: Number(new URL(base).port),
      models: { main: 'auto' },
      apiKey: TEST_KEY,
      virtualModels: [],
    });
    expect(res.success).toBe(true);

    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(cfg.gateway.url).toBe(base);

    // agy addresses the bare origin with /v1beta/models/<id>:<verb> and sends
    // the configured apiKey as `Authorization: Bearer`.
    const headers = {
      authorization: `Bearer ${cfg.gateway.apiKey}`,
      'x-goog-api-key': cfg.gateway.customHeaders['x-goog-api-key'],
      'content-type': 'application/json',
    };
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
    });
    const model = encodeURIComponent(cfg.models.defaultModelId);

    const unary = await fetch(`${cfg.gateway.url}/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers,
      body,
    });
    expect(unary.status).toBe(200);
    const unaryJson: any = await unary.json();
    expect(Array.isArray(unaryJson.candidates)).toBe(true);

    const stream = await fetch(`${cfg.gateway.url}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers,
      body,
    });
    expect(stream.status).toBe(200);
    const streamText = await stream.text();
    expect(streamText).toContain('data:');

    const denied = await fetch(`${cfg.gateway.url}/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer wrong-key' },
      body,
    });
    expect(denied.status).toBe(401);
  });
});

describe('Antigravity proxy mode — exclusivity with the config hook', () => {
  it('the plugin adapter declares itself exclusive with the config hook', async () => {
    const adapterPath = path.resolve(import.meta.dirname, '../../../plugins/antigravity-gateway/adapter.ts');
    if (!fs.existsSync(adapterPath)) return; // fresh checkout ships no plugins
    const mod = await import('../../../plugins/antigravity-gateway/adapter.ts');
    const pluginAdapter = new mod.AntigravityProxyClientAdapter({ ocrHome: () => 'x' } as any);
    expect(pluginAdapter.name).toBe('antigravity-proxy');
    expect([...pluginAdapter.exclusiveWith]).toContain('antigravity');
  });
});

describe('Antigravity version and install detection', () => {
  it('the config hook declares the shared agy probe and no unverified update source', () => {
    const adapter = new AntigravityClientAdapter();
    expect(adapter.versionCmd).toEqual(['agy', '--version']);
    expect(adapter.updateSource).toBeUndefined();
  });

  it('keeps a desktop/IDE-only install unknown instead of not installed', () => {
    expect(antigravityVersionFact({ state: 'missing', version: null }, true)).toEqual({
      current: null,
      state: 'unknown',
      meetsMin: false,
    });
    expect(antigravityVersionFact({ state: 'missing', version: null }, false)).toBeUndefined();
    expect(antigravityVersionFact({ state: 'ok', version: '1.6.1' }, true)).toBeUndefined();
    expect(antigravityVersionFact({ state: 'unknown', version: null }, true)).toBeUndefined();
  });

  it('the runtime metadata row carries the same probe and the hook config file', () => {
    const meta = RUNTIME_METADATA.antigravity;
    expect(meta.versionCmd).toEqual(['agy', '--version']);
    expect(meta.config[0]).toBe(resolveAntigravityConfigPath());
    expect(meta.config).toContain(path.join(path.dirname(resolveAntigravityConfigPath()), 'mcp_config.json'));
  });

  it('the proxy hook reports unknown (never missing) without an agy banner when installed', async () => {
    const adapterPath = path.resolve(import.meta.dirname, '../../../plugins/antigravity-gateway/adapter.ts');
    if (!fs.existsSync(adapterPath)) return; // fresh checkout ships no plugins
    const mod = await import('../../../plugins/antigravity-gateway/adapter.ts');
    expect(mod.antigravityProxyVersionFact(true, null)).toEqual({
      current: null,
      state: 'unknown',
      meetsMin: false,
    });
    expect(mod.antigravityProxyVersionFact(false, null)).toBeUndefined();
    expect(mod.antigravityProxyVersionFact(true, '1.6.1')).toBeUndefined();
    expect(mod.antigravityProxyVersionFact(false, '1.6.1')).toBeUndefined();
  });
});
