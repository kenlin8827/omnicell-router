import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  CrushClientAdapter,
  resolveCrushConfigPath,
} from '../../src/cli/clients/crush.js';
import { defaultGatewayPort } from '../../src/cli/clients/base.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';

const BEGIN = '# >>> omnicell-router >>>';
const END = '# <<< omnicell-router <<<';

const ENV_KEYS = ['CRUSH_GLOBAL_CONFIG', 'XDG_CONFIG_HOME'] as const;

describe('Crush client adapter — crushrc managed block', () => {
  let tmpDir: string;
  let configPath: string;
  let adapter: CrushClientAdapter;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-crush-test-'));
    configPath = path.join(tmpDir, 'crushrc');
    adapter = new CrushClientAdapter();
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

  it('setup writes the exact managed block and preserves existing text byte-for-byte', async () => {
    const existing = "# my crushrc\nprovider add other --type openai --base-url 'https://example.com/v1'\n";
    fs.writeFileSync(configPath, existing, 'utf8');

    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'ocr-test-key' });
    expect(res.success).toBe(true);

    const block = [
      BEGIN,
      "provider add omnicell-router --type completions --base-url 'http://127.0.0.1:4123/v1' --api-key 'ocr-test-key' --discover-models false",
      "model add 'omnicell-router/auto' --name 'auto' --context-window 200000",
      "model add 'omnicell-router/lite' --name 'lite' --context-window 128000",
      "model add 'omnicell-router/plus' --name 'plus' --context-window 200000",
      "model add 'omnicell-router/pro' --name 'pro' --context-window 400000",
      "model add 'omnicell-router/ultra' --name 'ultra' --context-window 1000000",
      "model large 'omnicell-router/auto'",
      "model small 'omnicell-router/auto'",
      END,
      '',
    ].join('\n');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(existing + block);
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(existing);
  });

  it('normalizes only by ensuring a trailing newline before the block', async () => {
    fs.writeFileSync(configPath, '# no trailing newline', 'utf8');
    const res = await adapter.setup({
      port: 4123,
      models: { main: 'auto' },
      apiKey: 'k',
      virtualModels: [],
    });
    expect(res.success).toBe(true);
    const block = [
      BEGIN,
      "provider add omnicell-router --type completions --base-url 'http://127.0.0.1:4123/v1' --api-key 'k' --discover-models false",
      "model add 'omnicell-router/auto' --name 'auto' --context-window 200000",
      "model large 'omnicell-router/auto'",
      "model small 'omnicell-router/auto'",
      END,
      '',
    ].join('\n');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(`# no trailing newline\n${block}`);
  });

  it('creates parent directories when the crushrc path does not exist yet', async () => {
    const nested = path.join(tmpDir, 'xdg-crush', 'crush', 'crushrc');
    adapter.getConfigPath = () => nested;
    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect(res.success).toBe(true);
    expect(fs.existsSync(nested)).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(true);
  });

  it('uses catalog metadata for display names and limit flags', async () => {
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

    await adapter.setup({
      port: 4123,
      models: { main: 'prov/thinker' },
      apiKey: 'k',
      virtualModels: [],
    });
    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain(
      "model add 'omnicell-router/prov/thinker' --name 'Thinker 9000 · prov' --context-window 64000 --default-max-tokens 4096"
    );
    expect(raw).toContain("model large 'omnicell-router/prov/thinker'");
    expect(raw).toContain("model small 'omnicell-router/prov/thinker'");
  });

  it('shell-escapes single quotes and retains the previous key across repeat setup', async () => {
    await adapter.setup({
      port: 4123,
      models: { main: 'auto' },
      apiKey: "a'b",
      virtualModels: [],
    });
    let raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain("--api-key 'a'\\''b'");

    // Re-apply without a key: the previous key is read back from our own line.
    await adapter.setup({ port: 4555, models: { main: 'pro' }, virtualModels: [] });
    raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain("--api-key 'a'\\''b'");
    expect(raw).toContain("--base-url 'http://127.0.0.1:4555/v1'");
    expect(raw).not.toContain('4123');
    expect(raw.split(BEGIN)).toHaveLength(2); // exactly one managed block
  });

  it('creates the backup once and preserves the first snapshot across repeat setup', async () => {
    const original = "# original crushrc\nprovider add mine --type openai\n";
    fs.writeFileSync(configPath, original, 'utf8');

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    await adapter.setup({ port: 5000, models: { main: 'pro' }, apiKey: 'k2', virtualModels: [] });

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(original);
    expect(fs.readdirSync(tmpDir).filter(name => name.endsWith('.bak.ocr'))).toEqual(['crushrc.bak.ocr']);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw.startsWith(original)).toBe(true);
    expect(raw.split(BEGIN)).toHaveLength(2);
    expect(raw).toContain("--base-url 'http://127.0.0.1:5000/v1'");
    expect(raw).toContain("model large 'omnicell-router/pro'");
    expect(raw).toContain("model small 'omnicell-router/pro'");
  });

  it('getStatus reports hooked/main/extraModels and crushrc managed block details', async () => {
    const before = await adapter.getStatus();
    expect(before.exists).toBe(false);
    expect(before.hooked).toBe(false);
    expect(before.details).toBe(`No Crush config file detected (${configPath})`);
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
      `Routed to OmniCellRouter gateway (http://127.0.0.1:${freshPort}/v1, 6 models) via crushrc managed block`
    );
    expect(status.modelSlots).toEqual([{ key: 'main', value: 'auto', default: 'auto' }]);
    expect(status.extraModels).toEqual(['prov/thinker']);

    const stalePort = freshPort === 65530 ? 65529 : 65530;
    await adapter.setup({ port: stalePort, models: { main: 'auto' }, apiKey: 'k', extraModels: ['prov/thinker'] });
    const stale = await adapter.getStatus();
    expect(stale.hooked).toBe(true);
    expect(stale.details).toContain(`http://127.0.0.1:${stalePort}/v1`);
    expect(stale.details).toContain('crushrc managed block');
    expect(stale.details).toContain('stale');
    expect(stale.details).toContain(':');
    expect(stale.details).toContain('re-apply setup');
  });

  it('getStatus reads main from the model large line and excludes it from extras', async () => {
    fs.writeFileSync(configPath, [
      BEGIN,
      "provider add omnicell-router --type completions --base-url 'http://127.0.0.1:3000/v1' --api-key 'k' --discover-models false",
      "model add 'omnicell-router/auto' --name 'auto'",
      "model add 'omnicell-router/pro' --name 'pro'",
      "model add 'omnicell-router/prov/thinker' --name 'prov/thinker'",
      "model large 'omnicell-router/pro'",
      "model small 'omnicell-router/pro'",
      END,
      '',
    ].join('\n'), 'utf8');
    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/thinker']);
  });

  it('refuses setup when the crushrc has a partial managed block', async () => {
    const partial = `${BEGIN}\nprovider add omnicell-router --type completions\n`;
    fs.writeFileSync(configPath, partial, 'utf8');
    const res = await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toBe(
      `Could not parse Crush config at ${configPath} — fix it manually or remove it, then retry.`
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe(partial);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);
    expect(status.details).toContain('partial');
  });

  it('teardown restores the original when a backup exists', async () => {
    const original = "# original\nprovider add mine --type openai\n";
    fs.writeFileSync(configPath, original, 'utf8');
    await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    expect((await adapter.getStatus()).hooked).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown strips the managed block when no backup exists, preserving other text', async () => {
    const before = [
      '# user top',
      "provider add other --type openai --base-url 'https://x/v1'",
      '',
    ].join('\n');
    const after = '# user bottom\n';
    const file = `${before}${BEGIN}\nprovider add omnicell-router --type completions --base-url 'http://127.0.0.1:3000/v1' --api-key 'k' --discover-models false\nmodel add 'omnicell-router/auto' --name 'auto'\nmodel large 'omnicell-router/auto'\nmodel small 'omnicell-router/auto'\n${END}\n${after}`;
    fs.writeFileSync(configPath, file, 'utf8');

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(`${before}${after}`);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('teardown deletes a fresh crushrc created by setup (no backup)', async () => {
    await adapter.setup({ port: 4123, models: { main: 'auto' }, apiKey: 'k' });
    expect(fs.existsSync(configPath)).toBe(true);
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect((await adapter.getStatus()).exists).toBe(false);
  });

  it('teardown is a no-op success when no managed block is present', async () => {
    const body = "# just comments\nprovider add mine --type openai\n";
    fs.writeFileSync(configPath, body, 'utf8');
    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect(res.message).toContain('no omnicell-router managed block');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(body);
  });

  it('teardown is restore-then-strip when a repeat-setup backup snapshotted a hooked file', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k', virtualModels: [] });
    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: [] });
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);
    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).not.toContain(BEGIN);
    expect(raw).not.toContain('provider add omnicell-router');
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
    const raw = fs.readFileSync(configPath, 'utf8');
    const modelLines = raw.split('\n').filter(line => line.startsWith('model add '));
    expect(modelLines).toEqual([
      "model add 'omnicell-router/pro' --name 'pro' --context-window 400000",
      "model add 'omnicell-router/lite' --name 'lite' --context-window 128000",
      "model add 'omnicell-router/prov/thinker' --name 'prov/thinker'",
    ]);
    expect(raw).toContain("model large 'omnicell-router/pro'");
    expect(raw).toContain("model small 'omnicell-router/pro'");

    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['prov/thinker']);
  });

  it('repeat setup updates port and model without duplicating the block', async () => {
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'k' });
    await adapter.setup({ port: 4555, models: { main: 'ultra' }, apiKey: 'k2' });
    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw.split(BEGIN)).toHaveLength(2);
    expect(raw.split(END)).toHaveLength(2);
    expect(raw).not.toContain('127.0.0.1:4000');
    expect(raw).toContain("--base-url 'http://127.0.0.1:4555/v1'");
    expect(raw).toContain("--api-key 'k2'");
    expect(raw).toContain("model large 'omnicell-router/ultra'");
    expect(raw).toContain("model small 'omnicell-router/ultra'");
    expect(raw).not.toContain("model large 'omnicell-router/auto'");
  });
});

describe('resolveCrushConfigPath', () => {
  let tmpDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-crush-path-'));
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

  it('honours CRUSH_GLOBAL_CONFIG as a directory containing crushrc', () => {
    process.env.CRUSH_GLOBAL_CONFIG = path.join(tmpDir, 'crush-dir');
    expect(resolveCrushConfigPath()).toBe(path.join(tmpDir, 'crush-dir', 'crushrc'));
  });

  it('CRUSH_GLOBAL_CONFIG wins over XDG_CONFIG_HOME', () => {
    process.env.CRUSH_GLOBAL_CONFIG = path.join(tmpDir, 'crush-dir');
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');
    expect(resolveCrushConfigPath()).toBe(path.join(tmpDir, 'crush-dir', 'crushrc'));
  });

  it('falls back to XDG_CONFIG_HOME/crush/crushrc', () => {
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');
    expect(resolveCrushConfigPath()).toBe(path.join(tmpDir, 'xdg', 'crush', 'crushrc'));
  });
});
