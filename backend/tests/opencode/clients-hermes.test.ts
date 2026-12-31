import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse as parseYaml } from 'yaml';
import { HermesClientAdapter } from '../../src/cli/clients/hermes.js';
import { setGatewayMetaDeps, type GatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

const ORIGINAL_CONFIG = `# user comment — must survive every adapter write
database:
  journal_mode: "wal"

model:
  default: "anthropic/claude-opus-4.6"
  provider: "openrouter"
  base_url: "https://openrouter.ai/api/v1"

terminal:
  backend: "local"
`;

describe('Hermes client adapter', () => {
  let tmpDir: string;
  let configPath: string;

  let savedHermesHome: string | undefined;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-hermes-'));
    configPath = path.join(tmpDir, 'config.yaml');
    // listAgentHomes() resolves profiles under hermesHome() — point it at
    // the sandbox so tests never touch the real ~/.hermes.
    savedHermesHome = process.env.HERMES_HOME;
    process.env.HERMES_HOME = tmpDir;
  });

  afterEach(() => {
    if (savedHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = savedHermesHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    setGatewayMetaDeps(undefined);
  });

  const adapter = () => {
    const a = new HermesClientAdapter();
    a.getConfigPath = () => configPath;
    return a;
  };

  /** One-provider catalog record wrapping a single model def. */
  const rec = (id: string, o: Record<string, any>): CatalogProviderRecord => ({
    id, custom: false, connected: true, sources: [], models: [o as any],
  });

  let deps: GatewayMetaDeps | undefined;
  const injectDeps = (overrides: {
    models?: Record<string, any>;
    catalog?: CatalogProviderRecord[];
  }) => {
    const models = overrides.models ?? {};
    const stub = {
      getModel: (id: string) => models[id],
      getCombos: () => [],
      getVariantExposures: () => [],
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    deps = { registry: stub, catalogList: async () => overrides.catalog ?? [] };
    setGatewayMetaDeps(() => deps);
  };

  it('setup writes the custom-provider route, preserving comments and unrelated keys', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'ocr-key-123',
      models: { main: 'auto' },
    });
    expect(res.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('# user comment — must survive every adapter write');

    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data['omnicell-router-managed']).toBe(true);
    expect(data.model.provider).toBe('custom');
    expect(data.model.base_url).toBe('http://127.0.0.1:4321/v1');
    expect(data.model.api_key).toBe('ocr-key-123');
    expect(data.model.default).toBe('auto');
    // The curated model list — main first, then the default virtual block;
    // virtual aliases carry their declared windows even without a live
    // metadata source (the CLI path). `discover_models` is NOT a hermes key
    // (the normalizer warns on it) — never written.
    expect(data.providers['omnicell-router']).toEqual({
      name: 'OmniCellRouter',
      base_url: 'http://127.0.0.1:4321/v1',
      api_key: 'ocr-key-123',
      models: {
        auto: { context_length: 200000 },
        lite: { context_length: 128000 },
        plus: { context_length: 200000 },
        pro: { context_length: 400000 },
        ultra: { context_length: 1000000 },
      },
    });
    // No catalog source in this suite — nothing proves image input, so the
    // agent section stays untouched.
    expect(data.agent).toBeUndefined();
    // The pre-hook default is kept for teardown, user sections ride through.
    expect(data._ocr_previous_default).toBe('anthropic/claude-opus-4.6');
    expect(data.terminal.backend).toBe('local');

    // First pre-hook snapshot only — the backup is the ORIGINAL config.
    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);

    const status = await adapter().getStatus();
    expect(status.hooked).toBe(true);
    expect(status.exists).toBe(true);
    expect(status.backupExists).toBe(true);
    expect(status.modelSlots[0]).toEqual({ key: 'main', value: 'auto', default: 'auto' });
    expect(status.details).toContain('4321');
  });

  it('setup writes extras after the virtual block, main kept first; status echoes concrete extras', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'ocr-key-123',
      models: { main: 'kimi/kimi-k2-thinking' },
      extraModels: ['qoder/glm-5', 'minimax/minimax-m2', 'qoder/glm-5'],
    });
    expect(res.success).toBe(true);
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.providers['omnicell-router'].models).toEqual({
      'kimi/kimi-k2-thinking': {},
      auto: { context_length: 200000 },
      lite: { context_length: 128000 },
      plus: { context_length: 200000 },
      pro: { context_length: 400000 },
      ultra: { context_length: 1000000 },
      'qoder/glm-5': {},
      'minimax/minimax-m2': {},
    });

    const status = await adapter().getStatus();
    expect(status.hooked).toBe(true);
    // Virtuals are the main slot's namespace — never echoed as extras.
    expect(status.extraModels).toEqual(['qoder/glm-5', 'minimax/minimax-m2']);
  });

  it('setup writes the delegation pick from agentModels; the card echoes it as the last slot', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto' },
      agentModels: { delegation: 'kimi/kimi-k2-thinking' },
    });
    expect(res.success).toBe(true);
    expect(res.message).toContain('delegation model: kimi/kimi-k2-thinking');

    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.delegation.model).toBe('kimi/kimi-k2-thinking');
    // The pick is listed in the managed provider's models dict — hermes
    // resolves delegation.model against the parent provider (ours).
    expect(data.providers['omnicell-router'].models['kimi/kimi-k2-thinking']).toEqual({});

    const status = await adapter().getStatus();
    // The delegation row rides the card as the LAST slot (agent matrix
    // first); the written value echoes back.
    expect(status.modelSlots.map(s => s.key)).toEqual(['main', 'delegation']);
    expect(status.modelSlots.find(s => s.key === 'delegation')?.value).toBe('kimi/kimi-k2-thinking');
  });

  it('the unset sentinel (auto) never lands as a delegation model', async () => {
    const res = await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto', delegation: 'auto' } });
    expect(res.success).toBe(true);
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    // "auto" = inherit the main model: nothing is written, not even an
    // empty delegation node.
    expect(data.delegation).toBeUndefined();
  });

  it('a delegation pick over an explicit delegation.provider is skipped loudly', async () => {
    fs.writeFileSync(
      configPath,
      `${ORIGINAL_CONFIG}\ndelegation:\n  provider: "openrouter"\n  model: "google/gemini-flash-2.0"\n`,
      'utf8'
    );
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto' },
      agentModels: { delegation: 'lite' },
    });
    expect(res.success).toBe(true);
    expect(res.message).toContain('delegation pick skipped');
    // The user's own delegation routing survives untouched — a bare tier id
    // resolved against openrouter would break every child.
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.delegation).toEqual({ provider: 'openrouter', model: 'google/gemini-flash-2.0' });
    expect(data._ocr_previous_delegation_model).toBeUndefined();
  });

  it('teardown restores the pre-hook delegation.model from the sidecar', async () => {
    fs.writeFileSync(configPath, `${ORIGINAL_CONFIG}\ndelegation:\n  model: "google/gemini-flash-2.0"\n`, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto' }, agentModels: { delegation: 'lite' } });
    let data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.delegation.model).toBe('lite');
    expect(data._ocr_previous_delegation_model).toBe('google/gemini-flash-2.0');

    await adapter().teardown();
    const restored = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(restored.delegation.model).toBe('google/gemini-flash-2.0');
    expect(restored._ocr_previous_delegation_model).toBeUndefined();
  });

  it('teardown without a pre-hook delegation value removes our written key', async () => {
    const res = await adapter().setup({ port: 4555, apiKey: 'k', models: { main: 'auto' }, agentModels: { delegation: 'lite' } });
    expect(res.success).toBe(true);
    await adapter().teardown();
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.delegation).toBeUndefined();
    expect(data._ocr_previous_delegation_model).toBeUndefined();
  });

  it('a follow-mode virtualModels list scopes the tier block; a custom chip list passes through verbatim', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto' },
      virtualModels: ['auto', 'pro'],
    });
    let data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.providers['omnicell-router'].models).toEqual({
      auto: { context_length: 200000 },
      pro: { context_length: 400000 },
    });

    await adapter().teardown();
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto' },
      extraModels: ['auto', 'plus', 'kimi/kimi-k2-thinking'],
    });
    data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.providers['omnicell-router'].models).toEqual({
      auto: { context_length: 200000 },
      plus: { context_length: 200000 },
      'kimi/kimi-k2-thinking': {},
    });
  });

  it('teardown restores the original config verbatim (comments included)', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({ port: 4000, apiKey: 'k' });
    const res = await adapter().teardown();
    expect(res.success).toBe(true);

    expect(fs.readFileSync(configPath, 'utf8')).toBe(ORIGINAL_CONFIG);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const status = await adapter().getStatus();
    expect(status.hooked).toBe(false);
    expect(status.modelSlots[0].value).toBeUndefined();
  });

  it('teardown without a backup strips every node the setup created', async () => {
    const res = await adapter().setup({ port: 4555, apiKey: 'k', models: { main: 'auto' } });
    expect(res.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(false);

    const res2 = await adapter().teardown();
    expect(res2.success).toBe(true);

    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.model?.base_url).toBeUndefined();
    expect(data.model?.api_key).toBeUndefined();
    expect(data.model?.provider).toBeUndefined();
    expect(data.model?.default).toBeUndefined();
    expect(data['omnicell-router-managed']).toBeUndefined();
    // The managed named provider is gone too — and the empty shared map with it.
    expect(data.providers).toBeUndefined();

    const status = await adapter().getStatus();
    expect(status.hooked).toBe(false);
  });

  it('teardown keeps a restored pre-hook base_url (strip is watermark-gated)', async () => {
    // Repeat setup: the backup taken on the SECOND setup snapshots the
    // hooked config; teardown restores it, and the strip removes our keys —
    // but a FIRST-setup backup (pre-hook original) must come back intact.
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({ port: 4000, apiKey: 'k1' });
    await adapter().teardown();
    expect(fs.readFileSync(configPath, 'utf8')).toBe(ORIGINAL_CONFIG);
  });

  it('repeat setup keeps the FIRST backup and the FIRST previous default', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({ port: 4000, apiKey: 'k', models: { main: 'auto' } });
    await adapter().setup({ port: 4000, apiKey: 'k', models: { main: 'combo-x' } });

    expect(fs.readFileSync(`${configPath}.bak.ocr`, 'utf8')).toBe(ORIGINAL_CONFIG);
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data._ocr_previous_default).toBe('anthropic/claude-opus-4.6');
    expect(data.model.default).toBe('combo-x');
  });

  it('setup refuses a config it cannot parse', async () => {
    fs.writeFileSync(configPath, 'model: [unclosed\n  bad yaml :::', 'utf8');
    const res = await adapter().setup({ port: 4000, apiKey: 'k' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('refusing to overwrite');
  });

  it('setup refuses when no gateway API key is given', async () => {
    const res = await adapter().setup({ port: 4000 });
    expect(res.success).toBe(false);
    expect(res.message).toContain('gateway API key');
  });

  it('setup replaces a hand-edited scalar where the model mapping belongs', async () => {
    fs.writeFileSync(configPath, 'model: "openrouter"\nterminal:\n  backend: "local"\n', 'utf8');
    const res = await adapter().setup({ port: 4000, apiKey: 'k' });
    expect(res.success).toBe(true);

    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.model.provider).toBe('custom');
    expect(data.model.base_url).toBe('http://127.0.0.1:4000/v1');
    expect(data.terminal.backend).toBe('local');
  });

  it('getStatus reports an unparseable config instead of guessing', async () => {
    fs.writeFileSync(configPath, 'model: [unclosed\n  bad yaml :::', 'utf8');
    const status = await adapter().getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);
    expect(status.details).toContain('could not be parsed as YAML');
  });
  it('a live catalog writes per-model context_length overrides (the 128K fallback killer)', async () => {
    injectDeps({
      models: {
        'prov/vision': { id: 'prov/vision', provider: 'prov', upstreamModel: 'vision', tier: 'main' },
        'prov/text': { id: 'prov/text', provider: 'prov', upstreamModel: 'text', tier: 'main' },
      },
      catalog: [
        rec('prov', {
          id: 'vision', name: 'Vision 5', reasoning: true,
          limit: { context: 262144, output: 32000 },
          modalities: { input: ['text', 'image'], output: ['text'] },
        }),
        rec('prov', {
          id: 'text', name: 'Text 5', reasoning: true,
          limit: { context: 1000000, output: 32000 },
          modalities: { input: ['text'], output: ['text'] },
        }),
      ],
    });
    await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'prov/vision' },
      extraModels: ['prov/text'],
      virtualModels: [],
    });
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.providers['omnicell-router'].models).toEqual({
      'prov/vision': { context_length: 262144 },
      'prov/text': { context_length: 1000000 },
    });
    // Mixed capability catalog — the agent section stays untouched (auto
    // degrades to the text pipeline, the safe default when the serving
    // model is unknown until request time).
    expect(data.agent).toBeUndefined();
  });

  it('an all-image catalog writes agent.image_input_mode: native and teardown restores the user value', async () => {
    injectDeps({
      models: {
        'prov/vision-a': { id: 'prov/vision-a', provider: 'prov', upstreamModel: 'va', tier: 'main' },
        'prov/vision-b': { id: 'prov/vision-b', provider: 'prov', upstreamModel: 'vb', tier: 'main' },
      },
      catalog: [
        rec('prov', {
          id: 'vision-a', name: 'Vision A', reasoning: true,
          limit: { context: 200000 }, modalities: { input: ['text', 'image'], output: ['text'] },
        }),
        rec('prov', {
          id: 'vision-b', name: 'Vision B', reasoning: true,
          limit: { context: 200000 }, modalities: { input: ['text', 'image'], output: ['text'] },
        }),
      ],
    });
    fs.writeFileSync(configPath, `${ORIGINAL_CONFIG}\nagent:\n  image_input_mode: auto\n`, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'prov/vision-a' }, extraModels: ['prov/vision-b'], virtualModels: [] });
    let data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.agent.image_input_mode).toBe('native');
    expect(data._ocr_previous_image_input_mode).toBe('auto');

    await adapter().teardown();
    const restored = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(restored.agent.image_input_mode).toBe('auto');
    expect(restored._ocr_previous_image_input_mode).toBeUndefined();
  });

  it('an explicit user image mode is never overwritten even on an all-image catalog', async () => {
    injectDeps({
      models: {
        'prov/vision-a': { id: 'prov/vision-a', provider: 'prov', upstreamModel: 'va', tier: 'main' },
      },
      catalog: [
        rec('prov', {
          id: 'vision-a', name: 'Vision A', reasoning: true,
          limit: { context: 200000 }, modalities: { input: ['text', 'image'], output: ['text'] },
        }),
      ],
    });
    fs.writeFileSync(configPath, `${ORIGINAL_CONFIG}\nagent:\n  image_input_mode: text\n`, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'prov/vision-a' } });
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.agent.image_input_mode).toBe('text');
    expect(data._ocr_previous_image_input_mode).toBeUndefined();
  });

  it('a delegation pick rides the slot payload (models.delegation) too', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto', delegation: 'lite' },
    });
    expect(res.success).toBe(true);
    const data = parseYaml(fs.readFileSync(configPath, 'utf8'));
    expect(data.delegation.model).toBe('lite');
    // The tier alias is already in the virtual block — not duplicated.
    expect(data.providers['omnicell-router'].models).toEqual({
      auto: { context_length: 200000 },
      lite: { context_length: 128000 },
      plus: { context_length: 200000 },
      pro: { context_length: 400000 },
      ultra: { context_length: 1000000 },
    });
  });

  it('agent matrix: an explicit agent.<name> pick hooks that profile; a bare profile stays untouched', async () => {
    fs.mkdirSync(path.join(tmpDir, 'profiles', 'coder'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'profiles', 'coder', 'config.yaml'), ORIGINAL_CONFIG, 'utf8');
    // hermes' own roster metadata: the display title and the routing prose.
    fs.writeFileSync(
      path.join(tmpDir, 'profiles', 'coder', 'profile.yaml'),
      'description: Writes and refactors code.\nui_meta:\n  hermes-bots:\n    title: 编码者\n',
      'utf8'
    );
    fs.mkdirSync(path.join(tmpDir, 'profiles', 'assistant'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'profiles', 'assistant', 'SOUL.md'), 'You are an assistant.', 'utf8');

    const res = await adapter().setup({
      port: 4321,
      apiKey: 'k',
      models: { main: 'auto', 'agent.coder': 'kimi/kimi-k2-thinking' },
    });
    expect(res.success).toBe(true);
    // The toast names agents by their DISPLAY name (profile.yaml title), not
    // the folded directory name.
    expect(res.message).toContain('agent profiles hooked: 编码者 → kimi/kimi-k2-thinking');

    // The picked profile carries the pick as its own main model; the bare
    // profile is not touched at all (no config.yaml created for it).
    const data = parseYaml(fs.readFileSync(path.join(tmpDir, 'profiles', 'coder', 'config.yaml'), 'utf8'));
    expect(data.model.default).toBe('kimi/kimi-k2-thinking');
    expect(data.model.base_url).toBe('http://127.0.0.1:4321/v1');
    expect(data['omnicell-router-managed']).toBe(true);
    expect(data._ocr_previous_default).toBe('anthropic/claude-opus-4.6');
    expect(fs.existsSync(path.join(tmpDir, 'profiles', 'assistant', 'config.yaml'))).toBe(false);

    const status = await adapter().getStatus();
    expect(status.modelSlots.map(s => s.key)).toEqual(['main', 'delegation', 'agent.assistant', 'agent.coder']);
    expect(status.modelSlots[2].value).toBeUndefined();
    expect(status.modelSlots[3].value).toBe('kimi/kimi-k2-thinking');
    // The display name comes from profile.yaml (the directory name can be an
    // ASCII folding of a non-ASCII profile name); the role prose rides the
    // slot description for the smart-assign decider.
    expect(status.modelSlots[3].label).toBe('编码者');
    expect(status.modelSlots[3].description).toContain('Writes and refactors code.');
    expect(status.modelSlots[2].label).toBe('assistant');
    expect(status.details).toContain('1 agent profile routed');
  });

  it('teardown reverts hooked agent profiles (restore-then-strip)', async () => {
    fs.mkdirSync(path.join(tmpDir, 'profiles', 'coder'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'profiles', 'coder', 'config.yaml'), ORIGINAL_CONFIG, 'utf8');
    await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto', 'agent.coder': 'lite' } });

    const res = await adapter().teardown();
    expect(res.success).toBe(true);
    expect(res.message).toContain('1 agent profile reverted');
    // Restored verbatim from the profile's own backup, marker gone.
    expect(fs.readFileSync(path.join(tmpDir, 'profiles', 'coder', 'config.yaml'), 'utf8')).toBe(ORIGINAL_CONFIG);
    expect(fs.existsSync(path.join(tmpDir, 'profiles', 'coder', 'config.yaml.bak.ocr'))).toBe(false);

    const status = await adapter().getStatus();
    expect(status.modelSlots.find(s => s.key === 'agent.coder')?.value).toBeUndefined();
  });

  it('setup refuses an unknown agent profile before writing anything', async () => {
    fs.writeFileSync(configPath, ORIGINAL_CONFIG, 'utf8');
    const res = await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto', 'agent.ghost': 'lite' } });
    expect(res.success).toBe(false);
    expect(res.message).toContain('not found');
    // The default config must not have moved.
    expect(parseYaml(fs.readFileSync(configPath, 'utf8'))['omnicell-router-managed']).toBeUndefined();
  });

  it('setup refuses an agent profile whose config does not parse', async () => {
    fs.mkdirSync(path.join(tmpDir, 'profiles', 'bad'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'profiles', 'bad', 'config.yaml'), 'model: [unclosed\n  bad yaml :::', 'utf8');
    const res = await adapter().setup({ port: 4321, apiKey: 'k', models: { main: 'auto', 'agent.bad': 'lite' } });
    expect(res.success).toBe(false);
    expect(res.message).toContain('refusing to overwrite');
  });
});
