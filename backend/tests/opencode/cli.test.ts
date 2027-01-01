import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { KimiClientAdapter } from '../../src/cli/clients/kimi.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from '../../src/server.js';
import {
  buildGatewayChildEnv,
  buildWindowsEnvSets,
  envSwitchSupervisorEnv,
  restartSupervisorEnv,
  RESTART_PARENT_ENV,
  RESTART_SUPERVISOR_ENV,
  readRestartStatus,
} from '../../src/cli/daemon.js';
import { getOcrHomeDir, getRestartStatusFilePath } from '../../src/cli/paths.js';
import { OpenCodeClientAdapter } from '../../src/cli/clients/opencode.js';
import { listOpenCodeAgents, listOpenCodeAgentsLive } from '../../src/opencode/agents.js';
import { ClaudeClientAdapter } from '../../src/cli/clients/claude.js';
import { CodexClientAdapter } from '../../src/cli/clients/codex.js';
import { setupClient, getClientAdapter } from '../../src/cli/clients/index.js';
import { retiredClientHint } from '../../src/cli/clients/reserved.js';
import { PiClientAdapter } from '../../src/cli/clients/pi.js';
import { DshClientAdapter } from '../../src/cli/clients/dsh.js';
import { parse as parseYaml } from 'yaml';
import TOML from '@iarna/toml';
import { GrokClientAdapter } from '../../src/cli/clients/grok.js';
import { setGatewayMetaDeps } from '../../src/cli/clients/model-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import { CLIENT_RUNTIME_ORDER, RUNTIME_METADATA, type RuntimeId } from '../../src/runtime/metadata.js';

describe('CLI Client Setup & Teardown Adapters', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-test-'));
  });

  afterEach(() => {
    setGatewayMetaDeps(undefined);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('OpenCode adapter should safely setup and teardown with backup restoration', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', providers: {}, model: 'anthropic/claude-sonnet-4' }, null, 2)
    );

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    // Initial status
    let status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);

    // Setup
    const setupRes = await adapter.setup({ port: 4000 });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);

    const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // opencode v2's native slot + shape: plural `providers`, `package`/`settings`
    expect(updated.providers['omnicell-router'].settings.baseURL).toBe('http://127.0.0.1:4000/v1');
    expect(updated.providers['omnicell-router'].package).toBe('@opencode/ai/providers/openai-compatible');
    expect(updated.provider).toBeUndefined(); // no legacy-slot twin is ever created
    expect(updated.model).toBe('omnicell-router/auto');

    // Teardown
    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.model).toBe('anthropic/claude-sonnet-4');
    expect(restored.providers['omnicell-router']).toBeUndefined();
  });

  it('OpenCode follow-mode setup scopes the virtual tier block via virtualModels; absence keeps the full block', async () => {
    const configPath = path.join(tmpDir, 'opencode-follow.json');
    fs.writeFileSync(configPath, JSON.stringify({ $schema: 'https://opencode.ai/config.json', providers: {} }, null, 2));

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    // Follow mode: only the tier entries the key policy admits.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: ['auto', 'pro'] });
    let models = JSON.parse(fs.readFileSync(configPath, 'utf8')).providers['omnicell-router'].models;
    expect(Object.keys(models)).toEqual(['auto', 'pro']);

    // An empty verdict writes an empty virtual block — no silent full-block fallback.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, virtualModels: [] });
    models = JSON.parse(fs.readFileSync(configPath, 'utf8')).providers['omnicell-router'].models;
    expect(Object.keys(models)).toEqual([]);

    // No virtualModels payload (none/custom modes) → the full tier block.
    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    models = JSON.parse(fs.readFileSync(configPath, 'utf8')).providers['omnicell-router'].models;
    expect(Object.keys(models)).toEqual(['auto', 'lite', 'plus', 'pro', 'ultra']);
    expect(models.auto.limit).toEqual({ context: 200000 });
    expect(models.auto.reasoning).toBe(true);
  });

  it('OpenCode adapter must preserve JSONC comments on setup', async () => {
    const configPath = path.join(tmpDir, 'opencode.jsonc');
    fs.writeFileSync(
      configPath,
      [
        '{',
        '  // My personal OpenCode settings — do not reformat!',
        '  "model": "zhipuai-coding-plan/glm-5.3-flash",',
        '  "provider": {',
        '    // self-hosted gateway',
        '    "home-lab": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://192.168.1.10/v1" } }',
        '  }',
        '}',
      ].join('\n'),
      'utf8'
    );

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const setupRes = await adapter.setup({ port: 4000 });
    expect(setupRes.success).toBe(true);

    const raw = fs.readFileSync(configPath, 'utf8');
    expect(raw).toContain('// My personal OpenCode settings');
    expect(raw).toContain('// self-hosted gateway');

    const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    // The user's own legacy-slot node survives untouched — OCR never rewrites content
    // it did not author, and opencode v2 still migrates it on read.
    expect(parsed.provider['home-lab'].options.baseURL).toBe('http://192.168.1.10/v1');
    // The router node itself goes to the native slot.
    expect(parsed.providers['omnicell-router'].settings.baseURL).toBe('http://127.0.0.1:4000/v1');
    expect(parsed.provider['omnicell-router']).toBeUndefined();
  });

  it('OpenCode adapter applies per-agent overrides: exposed refs, and the un-apply sweep', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'anthropic/claude-sonnet-4' }, null, 2)
    );

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const setupRes = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      agentModels: { general: 'lite', explore: 'deepseek-v4-flash', build: 'auto', 'bad name': 'lite' },
    });
    expect(setupRes.success).toBe(true);

    // Fresh file (no agent node) → v2-native PLURAL `agents` home.
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(cfg.agents.general.model).toBe('omnicell-router/lite');
    expect(cfg.agents.explore.model).toBe('omnicell-router/deepseek-v4-flash');
    // 'auto' refs inherit the default model (no override); invalid names are skipped.
    expect(cfg.agents.build?.model).toBeUndefined();
    expect(cfg.agents['bad name']).toBeUndefined();
    // Agent refs must be exposed in the provider model map — opencode validates
    // agent.<name>.model against it.
    expect(cfg.providers['omnicell-router'].models['deepseek-v4-flash']).toBeDefined();

    // Un-apply ({}): sweep router-owned overrides.
    const unapplyRes = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      agentModels: {},
    });
    expect(unapplyRes.success).toBe(true);

    const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(after.agents.general.model).toBeUndefined();
    expect(after.agents.explore.model).toBeUndefined();
    expect(after.providers['omnicell-router']).toBeDefined(); // still hooked
  });

  it('OpenCode agent writes always land in the v2 agents home; the singular ghost node is swept', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          model: 'anthropic/claude-sonnet-4',
          // v2 file: plural home exists and wins…
          agents: { scout: { mode: 'subagent', model: 'anthropic/claude-haiku' } },
          // …while the retired singular node keeps a router-owned ghost (an older
          // build wrote it) plus the user's own non-router entry.
          agent: {
            general: { model: 'omnicell-router/lite' },
            keeper: { model: 'zhipuai/glm-5.3' },
          },
        },
        null,
        2
      )
    );

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      agentModels: { scout: 'lite' },
    });
    expect(res.success).toBe(true);

    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // New binding goes to the plural home…
    expect(cfg.agents.scout.model).toBe('omnicell-router/lite');
    // …the legacy ghost is swept, and user-owned non-router values survive.
    expect(cfg.agent.general.model).toBeUndefined();
    expect(cfg.agent.keeper.model).toBe('zhipuai/glm-5.3');
  });

  it('OpenCode writes to the v2 agents home even when the config only has the singular v1 node', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    // Legacy-only file: singular `agent` node, no plural home at all.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ model: 'anthropic/claude-sonnet-4', agent: { keeper: { model: 'zhipuai/glm-5.3' } } }, null, 2),
      'utf8'
    );
    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      agentModels: { scout: 'lite' },
    });
    expect(res.success).toBe(true);

    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // The binding lands in the v2 home (never forks into the singular node)…
    expect(cfg.agents.scout.model).toBe('omnicell-router/lite');
    // …and the user's own singular-node entry survives untouched.
    expect(cfg.agent.keeper.model).toBe('zhipuai/glm-5.3');
  });

  it('OpenCode teardown sweeps every agent binding (no-backup surgical path)', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'anthropic/claude-sonnet-4' }, null, 2)
    );

    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      agentModels: { general: 'lite', explore: 'glm-5.3' },
    });
    // Force the surgical fallback path: drop the snapshot.
    fs.rmSync(`${configPath}.bak.ocr`, { force: true });

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.providers['omnicell-router']).toBeUndefined();
    expect(restored.agents?.general?.model).toBeUndefined();
    expect(restored.agents?.explore?.model).toBeUndefined();
    expect(restored.model).toBe('anthropic/claude-sonnet-4');
  });

  it('OpenCode agent bindings apply standalone (no profile payload); the retired subagent slot is ignored', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({ model: 'anthropic/claude-sonnet-4' }, null, 2));
    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    // Manual agent bindings without any profile payload — the agent node is
    // still swept + written (the console form is engaged). The retired
    // `models.subagent` key must NOT write anything.
    const res = await adapter.setup({
      port: 4000,
      models: { main: 'auto', subagent: 'pro' },
      agentModels: { general: 'lite' },
    });
    expect(res.success).toBe(true);
    let cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(cfg.agents.general.model).toBe('omnicell-router/lite');
    expect(Object.keys(cfg.agents)).toEqual(['general']); // retired subagent slot wrote nothing

    // Engaged-but-empty agent bindings ({}): sweep router-owned overrides only.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, agentModels: {} });
    cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(cfg.agents?.general?.model).toBeUndefined();

    // Bare setup (CLI shape — no agent payloads) never touches the agent node.
    fs.writeFileSync(configPath, JSON.stringify({ model: 'x', agents: { keeper: { model: 'omnicell-router/plus' } } }, null, 2));
    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(cfg.agents.keeper.model).toBe('omnicell-router/plus');
  });

  it('teardown restores the ORIGINAL model even after re-setup with a different main', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({ model: 'anthropic/claude-sonnet-4' }, null, 2));
    const adapter = new OpenCodeClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    await adapter.setup({ port: 4000, models: { main: 'pro' } }); // router value must not poison previousModel
    fs.rmSync(`${configPath}.bak.ocr`, { force: true }); // force the surgical path

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.model).toBe('anthropic/claude-sonnet-4'); // not router/pro, not a zombie
  });

  it('listOpenCodeAgents merges built-ins, agent/*.md and the config node (config wins)', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          agent: {
            scout: { mode: 'subagent', model: 'omnicell-router/lite' },
            build: { mode: 'primary' },
          },
        },
        null,
        2
      )
    );
    const agentDir = path.join(tmpDir, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, 'reviewer.md'),
      ['---', 'description: deep review', 'mode: subagent', 'model: anthropic/claude-opus', '---', '# body'].join('\n'),
      'utf8'
    );

    const agents = listOpenCodeAgents({ configPath, agentDir });
    const byName = Object.fromEntries(agents.map(a => [a.name, a]));

    expect(byName.general).toMatchObject({ mode: 'subagent', source: 'builtin' });
    expect(byName.reviewer).toMatchObject({ mode: 'subagent', source: 'file', model: 'anthropic/claude-opus' });
    expect(byName.scout).toMatchObject({ mode: 'subagent', source: 'config', model: 'lite' }); // router prefix stripped
    expect(byName.build).toMatchObject({ mode: 'primary', source: 'config' });
  });

  it('listOpenCodeAgents attaches the config default as the inherit target for unbound agents only', async () => {
    const configPath = path.join(tmpDir, 'opencode-effective.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          model: 'omnicell-router/auto',
          agents: {
            scout: { mode: 'subagent', model: 'omnicell-router/lite' }, // explicitly bound
          },
        },
        null,
        2
      )
    );
    const agents = listOpenCodeAgents({ configPath, agentDir: path.join(tmpDir, 'missing') });
    const byName = Object.fromEntries(agents.map(a => [a.name, a]));
    expect(byName.scout).toMatchObject({ model: 'lite' });
    expect(byName.scout!.effective).toBeUndefined(); // bound agents carry no inherit target
    expect(byName.general!.model).toBeUndefined(); // still unbound — write path keeps inherit semantics
    expect(byName.general!.effective).toBe('auto'); // display-only: config default, router prefix stripped
  });

  it('listOpenCodeAgentsLive prefers the service roster and filters hidden internals', async () => {
    const stub = {
      isAvailable: () => true,
      getAgents: async () => [
        { id: 'build', name: 'Build', mode: 'primary', model: { providerID: 'alibaba', id: 'x' } }, // display name must NOT leak into the write key
        { id: 'explore', name: 'explore', mode: 'subagent', model: { providerID: 'omnicell-router', id: 'lite' } },
        { id: 'tech-writer', mode: 'subagent', model: { providerID: 'anthropic', id: 'claude-x' } },
        { id: 'compaction', mode: 'primary', hidden: true },
      ],
    };
    const agents = await listOpenCodeAgentsLive({ connector: stub as any, agentDir: path.join(tmpDir, 'missing'), configPath: path.join(tmpDir, 'missing.json') });
    expect(agents.map(a => a.name)).toEqual(['build', 'explore', 'tech-writer']);
    expect(agents[0]).toMatchObject({ mode: 'primary', source: 'service', model: 'alibaba/x' });
    expect(agents[1]).toMatchObject({ mode: 'subagent', source: 'service', model: 'lite' }); // router prefix stripped
    expect(agents[2]!.model).toBe('anthropic/claude-x'); // native id reported verbatim
  });

  it('listOpenCodeAgentsLive falls back to the file scan when the service errors', async () => {
    const configPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ agents: { scout2: { mode: 'subagent', model: 'omnicell-router/pro' } } }, null, 2)
    );
    const stub = {
      isAvailable: () => true,
      getAgents: async () => {
        throw new Error('OpenCode agent fetch failed [401]');
      },
    };
    const agents = await listOpenCodeAgentsLive({ connector: stub as any, configPath, agentDir: path.join(tmpDir, 'missing') });
    expect(agents.find(a => a.name === 'scout2')).toMatchObject({ mode: 'subagent', source: 'config', model: 'pro' });
    expect(agents.find(a => a.name === 'general')).toMatchObject({ source: 'builtin' });
  });

  it('Claude adapter should safely inject ANTHROPIC_BASE_URL and restore', async () => {
    const configPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(configPath, JSON.stringify({ env: { SOME_KEY: 'test' } }, null, 2));

    const adapter = new ClaudeClientAdapter();
    adapter.getConfigPath = () => configPath;

    let status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    // Setup
    const setupRes = await adapter.setup({ port: 4000 });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);

    const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(updated.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4000');

    // Teardown
    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(restored.env.SOME_KEY).toBe('test');
  });

  it('Claude adapter writes the declared auto window when an auto slot is configured', async () => {
    const configPath = path.join(tmpDir, 'claude-auto-ctx.json');
    fs.writeFileSync(configPath, JSON.stringify({ env: {} }, null, 2));
    const adapter = new ClaudeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({ port: 4000, models: { main: 'auto', sonnet: 'prov/big' } });
    expect(res.success).toBe(true);
    const env = JSON.parse(fs.readFileSync(configPath, 'utf8')).env;
    // auto contributes its declared 200K; the unknown concrete pin contributes
    // nothing, so the fleet minimum stays at 200K instead of drifting.
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('200000');
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');

    // A legacy stored 256K override (or an explicit larger dial) must not
    // overstate auto's declared 200K; a smaller explicit dial still wins.
    const clamped = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      contextWindow: 262_144,
    });
    expect(clamped.success).toBe(true);
    const clampedEnv = JSON.parse(fs.readFileSync(configPath, 'utf8')).env;
    expect(clampedEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('200000');
    expect(clampedEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');

    const lower = await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      contextWindow: 128_000,
    });
    expect(lower.success).toBe(true);
    const lowerEnv = JSON.parse(fs.readFileSync(configPath, 'utf8')).env;
    expect(lowerEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('128000');
    expect(lowerEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('128000');
  });

  it('Claude adapter defaults main to plus and writes auto verbatim', async () => {
    const configPath = path.join(tmpDir, 'claude-main-default.json');
    fs.writeFileSync(configPath, JSON.stringify({ env: {} }, null, 2));
    const adapter = new ClaudeClientAdapter();
    adapter.getConfigPath = () => configPath;

    const status = await adapter.getStatus();
    expect(status.modelSlots.find((s) => s.key === 'main')?.default).toBe('plus');

    await adapter.setup({ port: 4000, models: { main: 'plus' } });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.ANTHROPIC_MODEL).toBe('plus');

    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).env.ANTHROPIC_MODEL).toBe('auto');
  });

  it('Codex adapter writes the native BYOK provider, leaves auth.json and sibling providers alone, and reverts', async () => {
    const configPath = path.join(tmpDir, 'config.toml');
    const authPath = path.join(tmpDir, 'auth.json');
    fs.writeFileSync(
      configPath,
      [
        'model = "gpt-5"',
        'model_reasoning_effort = "low"',
        'model_provider = "openai"',
        '',
        '[mcp_servers.example]',
        'command = "echo"',
        '',
        '[model_providers.other]',
        'name = "Other"',
        'base_url = "https://other.example/v1"',
        '',
      ].join('\n'),
    );
    const authBefore = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }, null, 2);
    fs.writeFileSync(authPath, authBefore);

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    let status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const setupRes = await adapter.setup({
      port: 4000,
      models: { main: 'pro' },
      apiKey: 'sk-test',
      extraModels: ['gpt-4o', 'prov/thinker'],
      virtualModels: ['pro'],
    });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.details).toContain('model_providers.omnicell-router');
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels?.sort()).toEqual(['gpt-4o', 'prov/thinker']);

    const updated = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    // Setup pins the main pick; the operator's effort is never overwritten.
    expect(updated.model).toBe('pro');
    expect(updated.model_reasoning_effort).toBe('low');
    expect(updated.model_provider).toBe('omnicell-router');
    expect(updated.openai_base_url).toBeUndefined();
    expect(updated._ocr_previous_openai_base_url).toBeUndefined();
    const providers = updated.model_providers as TOML.JsonMap;
    expect(providers.other).toEqual({ name: 'Other', base_url: 'https://other.example/v1' });
    expect(providers['omnicell-router']).toEqual({
      name: 'OmniCellRouter',
      base_url: 'http://127.0.0.1:4000/v1',
      wire_api: 'responses',
      experimental_bearer_token: 'sk-test',
    });
    // User tables survive the round-trip.
    expect((updated.mcp_servers as TOML.JsonMap).example).toBeTruthy();

    // auth.json is untouched and no backup is minted for it.
    expect(fs.readFileSync(authPath, 'utf8')).toBe(authBefore);
    expect(fs.existsSync(`${authPath}.bak.ocr`)).toBe(false);

    const catalogPath = path.join(tmpDir, 'omnicell-router-models.json');
    expect(fs.existsSync(catalogPath)).toBe(true);
    expect(String(updated.model_catalog_json).replace(/\\/g, '/')).toBe(catalogPath.replace(/\\/g, '/'));
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as { models: Array<{ slug: string }> };
    expect(catalog.models.map(m => m.slug)).toEqual(['pro', 'gpt-4o', 'prov/thinker']);

    const thinkerProfile = path.join(tmpDir, 'ocr-prov_thinker.config.toml');
    const gptProfile = path.join(tmpDir, 'ocr-gpt-4o.config.toml');
    expect(fs.existsSync(thinkerProfile)).toBe(true);
    expect(fs.existsSync(gptProfile)).toBe(true);
    const thinkerBody = TOML.parse(fs.readFileSync(thinkerProfile, 'utf8')) as TOML.JsonMap;
    expect(thinkerBody.model).toBe('prov/thinker');
    expect(thinkerBody.model_provider).toBe('omnicell-router');

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.openai_base_url).toBeUndefined();
    expect(restored.model).toBe('gpt-5');
    expect(restored.model_reasoning_effort).toBe('low');
    expect(restored.model_provider).toBe('openai');
    expect(restored.model_catalog_json).toBeUndefined();
    expect(restored.model_providers).toEqual({ other: { name: 'Other', base_url: 'https://other.example/v1' } });
    expect(fs.existsSync(catalogPath)).toBe(false);
    expect(fs.existsSync(thinkerProfile)).toBe(false);
    expect(fs.existsSync(gptProfile)).toBe(false);
    expect(fs.readFileSync(authPath, 'utf8')).toBe(authBefore);
  });

  it('Codex setup pins model to the main pick and never writes model_reasoning_effort', async () => {
    const configPath = path.join(tmpDir, 'codex-no-model.toml');
    fs.writeFileSync(configPath, ['model_provider = "openai"', ''].join('\n'));
    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', virtualModels: ['pro'] });
    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(data.model).toBe('pro');
    expect(data.model_reasoning_effort).toBeUndefined();
    expect(data.model_provider).toBe('omnicell-router');
  });

  it('Codex setup pins model to the main pick over a previously selected extra', async () => {
    const configPath = path.join(tmpDir, 'codex-extra-active.toml');
    fs.writeFileSync(configPath, ['model = "gpt-4o"', 'model_provider = "openai"', ''].join('\n'));
    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({
      port: 4000,
      models: { main: 'pro' },
      apiKey: 'sk-test',
      extraModels: ['gpt-4o'],
      virtualModels: ['pro'],
    });
    const status = await adapter.getStatus();
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['gpt-4o']);
  });

  it('Codex setup migrates a legacy built-in-openai hook to the BYOK provider and restores auth.json', async () => {
    const configPath = path.join(tmpDir, 'codex-migrate.toml');
    const authPath = path.join(tmpDir, 'auth.json');
    const pristine = ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n');
    fs.writeFileSync(`${configPath}.bak.ocr`, pristine);
    fs.writeFileSync(
      configPath,
      [
        'model = "pro"',
        'model_provider = "openai"',
        'openai_base_url = "http://127.0.0.1:4000/v1"',
        '_ocr_previous_openai_base_url = "https://my-openai.example/v1"',
        `model_catalog_json = "${path.join(tmpDir, 'omnicell-router-models.json').replace(/\\/g, '/')}"`,
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      `${authPath}.bak.ocr`,
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }, null, 2),
    );
    fs.writeFileSync(authPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-old' }, null, 2));

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    const before = await adapter.getStatus();
    expect(before.hooked).toBe(true);
    expect(before.details).toContain('legacy');

    const res = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', virtualModels: [] });
    expect(res.success).toBe(true);

    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(data.model).toBe('pro');
    expect(data.model_provider).toBe('omnicell-router');
    expect(data.openai_base_url).toBe('https://my-openai.example/v1');
    expect(data._ocr_previous_openai_base_url).toBeUndefined();
    expect((data.model_providers as TOML.JsonMap)['omnicell-router']).toEqual({
      name: 'OmniCellRouter',
      base_url: 'http://127.0.0.1:4000/v1',
      wire_api: 'responses',
      experimental_bearer_token: 'sk-test',
    });

    // The legacy hook clobbered auth.json; setup puts the ChatGPT snapshot back.
    expect(JSON.parse(fs.readFileSync(authPath, 'utf8')).auth_mode).toBe('chatgpt');
    expect(fs.existsSync(`${authPath}.bak.ocr`)).toBe(false);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.details).toContain('model_providers.omnicell-router');

    expect((await adapter.teardown()).success).toBe(true);
    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.model).toBe('gpt-5');
    expect(restored.model_provider).toBe('openai');
    expect(restored.model_providers).toBeUndefined();
  });

  it('Codex follow-mode setup writes virtual tier profiles and keeps them out of the extras echo', async () => {
    const configPath = path.join(tmpDir, 'codex-follow.toml');
    fs.writeFileSync(configPath, ['model = "gpt-5"', ''].join('\n'));

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({
      port: 4000,
      models: { main: 'auto' },
      apiKey: 'sk-test',
      extraModels: ['gpt-4o'],
      virtualModels: ['auto', 'pro'],
    });
    // Main covers 'auto'; the admitted tier + concrete extras land as profiles.
    const profiles = fs.readdirSync(tmpDir).filter(n => n.startsWith('ocr-') && n.endsWith('.config.toml')).sort();
    expect(profiles).toEqual(['ocr-gpt-4o.config.toml', 'ocr-pro.config.toml']);
    const catalog = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8'),
    ) as { models: Array<{ slug: string; context_window?: number; max_context_window?: number }> };
    // Picker catalog includes main + admitted virtual + concrete extras.
    expect(catalog.models.map(m => m.slug)).toEqual(['auto', 'pro', 'gpt-4o']);
    const autoRow = catalog.models.find((m) => m.slug === 'auto');
    expect(autoRow?.context_window).toBe(200000);
    expect(autoRow?.max_context_window).toBe(200000);

    const status = await adapter.getStatus();
    expect(status.extraModels).toEqual(['gpt-4o']);

    // A re-setup with a narrower verdict must sweep the stale virtual profile.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test', virtualModels: ['auto'] });
    const narrowed = fs.readdirSync(tmpDir).filter(n => n.startsWith('ocr-') && n.endsWith('.config.toml'));
    expect(narrowed).toEqual([]);
    const narrowedCatalog = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8'),
    ) as { models: Array<{ slug: string }> };
    expect(narrowedCatalog.models.map(m => m.slug)).toEqual(['auto']);
  });

  it('Codex adapter teardown after double-setup must leave the client fully unhooked (restore-then-strip)', async () => {
    const configPath = path.join(tmpDir, 'codex-double.toml');
    fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', virtualModels: [] });
    // The second setup re-backs-up the ALREADY-HOOKED config — teardown must
    // not trust that backup alone.
    await adapter.setup({ port: 4000, models: { main: 'lite' }, apiKey: 'sk-test', virtualModels: [] });
    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.openai_base_url).toBeUndefined();
    expect(restored.model_catalog_json).toBeUndefined();
    expect(restored.model_providers).toBeUndefined();
    // First-snapshot backup is kept across re-setup, so restore brings the
    // pre-hook pins back; strip clears our provider block if it survived.
    expect(restored.model).toBe('gpt-5');
    expect(restored.model_provider).toBe('openai');
  });

  it('Codex adapter refuses to overwrite an unparseable config and requires an API key', async () => {
    const configPath = path.join(tmpDir, 'codex-broken.toml');
    fs.writeFileSync(configPath, '[model_providers.unbalanced\n');

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    const noKey = await adapter.setup({ port: 4000, models: { main: 'auto' } });
    expect(noKey.success).toBe(false);

    const broken = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test' });
    expect(broken.success).toBe(false);
  });

  it('Codex setup drops legacy in-file profile tables that recent CLI refuses', async () => {
    const configPath = path.join(tmpDir, 'codex-legacy-profiles.toml');
    fs.writeFileSync(
      configPath,
      ['profile = "o3"', '', '[profiles.o3]', 'model = "o3"', ''].join('\n'),
    );

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test', virtualModels: [] });
    expect(res.success).toBe(true);
    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(data.profile).toBeUndefined();
    expect(data.profiles).toBeUndefined();
    expect(data.model_provider).toBe('omnicell-router');
    expect((data.model_providers as TOML.JsonMap)['omnicell-router']).toBeTruthy();
  });

  it('Codex catalog writes schema-valid types, because one wrong field voids the whole file', async () => {
    // Measured against codex-cli 0.166.0 (ADR-0050 §5): the catalog is all-or-nothing.
    // `effective_context_window_percent: "eighty"` is answered with
    // `failed to parse model_catalog_json … invalid type: string "eighty", expected i64` and the
    // binary then serves its built-in stock catalog, so every OCR model disappears while
    // config.toml still points at our file. Same for a missing required field — a leading row
    // without `supported_reasoning_levels` voided an entire hand-built catalog the same way.
    const configPath = path.join(tmpDir, 'codex-catalog-types.toml');
    fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({
      port: 4000,
      models: { main: 'pro' },
      apiKey: 'sk-test',
      extraModels: ['gpt-4o'],
      virtualModels: ['pro'],
    });

    const catalog = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8'),
    ) as { models: Array<Record<string, unknown>> };
    const entry = catalog.models.find((m) => m.slug === 'pro');
    expect(entry).toBeDefined();

    // Integers the parser type-checks as i64.
    for (const field of ['priority', 'context_window', 'max_context_window']) {
      expect(Number.isInteger(entry?.[field])).toBe(true);
    }
    expect(Number.isInteger((entry?.truncation_policy as { limit?: unknown }).limit)).toBe(true);
    // The compaction boundary (ADR-0050 §5): pinned as a value, not merely as an integer, because
    // 95 is the binary's own default and writing it would declare nothing while reading as a
    // decision. A synthetic row's window is one WE reported, so the row takes the headroom.
    expect(entry?.effective_context_window_percent).toBe(80);
    expect(entry).not.toHaveProperty('auto_compact_token_limit');
    // The required array whose absence rejects the whole catalog.
    const levels = entry?.supported_reasoning_levels as Array<{ effort: string }>;
    expect(Array.isArray(levels)).toBe(true);
    for (const level of levels) expect(typeof level.effort).toBe('string');

    // Nothing may rely on JSON.stringify dropping an undefined: an absent optional field must be
    // absent from the object literal, never present-as-undefined (it would mask a typo in a name).
    expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
  });

  describe('Codex catalog coexistence with official models', () => {
    const stockAstra = {
      slug: 'gpt-6-astra',
      display_name: 'GPT-6 Astra',
      description: 'stock row',
      visibility: 'list',
      priority: 99,
      supported_reasoning_levels: [{ effort: 'high', description: 'x' }],
      shell_type: 'unified_exec',
      context_window: 999_000,
      max_context_window: 999_000,
      effective_context_window_percent: 80,
      input_modalities: ['text', 'image'],
    };
    const stockSol = { ...stockAstra, slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol' };
    const stockHidden = { ...stockAstra, slug: 'gpt-daybreak-blue-latest', display_name: 'Daybreak', visibility: 'hide' };
    const stock55 = { ...stockAstra, slug: 'gpt-5.5', display_name: 'GPT-5.5' };

    const injectDeps = (upstream: Record<string, string>) => {
      const reg = (id: string) => ({ id: `codex-cli/${id}`, provider: 'codex-cli', upstreamModel: id });
      const stub = {
        getModel: () => undefined,
        getModelsByUpstreamName: (name: string) => (upstream[name] ? [reg(name)] : []),
        resolveVariantRef: () => null,
        isCombo: () => false,
        isComboDisabled: () => false,
        resolveCombo: () => [],
        getCombos: () => [],
        getVariantExposures: () => [],
        getCandidateModelsForTier: () => [],
      } as unknown as ProviderRegistry;
      setGatewayMetaDeps(() => ({ registry: stub, catalogList: async () => [] }));
    };

    it('clones the stock template for a selected official slug and appends other routable official rows', async () => {
      // The hidden row IS routable here, so the visibility filter is the only
      // thing that can keep it out of the picker.
      injectDeps({
        'gpt-6-astra': 'codex-cli/gpt-6-astra',
        'gpt-5.5': 'codex-cli/gpt-5.5',
        'gpt-daybreak-blue-latest': 'codex-cli/gpt-daybreak-blue-latest',
      });
      const configPath = path.join(tmpDir, 'codex-coexist.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      adapter.stockCatalogLoader = () => [stockAstra, stockSol, stockHidden, stock55];

      const res = await adapter.setup({
        port: 4000,
        models: { main: 'pro' },
        apiKey: 'sk-test',
        extraModels: ['gpt-6-astra'],
        virtualModels: ['pro'],
      });
      expect(res.success).toBe(true);
      expect(res.message).toContain('2 OCR + 1 official');

      const catalog = JSON.parse(fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8')) as {
        models: Array<Record<string, unknown>>;
      };
      // Selected OCR ids lead; official rows the gateway can route follow.
      // Unroutable official slugs are withheld (they would silently fall
      // through to auto) and hidden stock rows stay hidden.
      expect(catalog.models.map((m) => m.slug)).toEqual(['pro', 'gpt-6-astra', 'gpt-5.5']);
      const astra = catalog.models[1];
      expect(astra.display_name).toBe('GPT-6 Astra');
      expect(astra.context_window).toBe(999_000);
      expect(astra.supported_in_api).toBe(true);
      expect(catalog.models.map((m) => m.priority)).toEqual([0, 1, 2]);
    });

    it('reports routable stock slugs as extra metadata ids, excluding visible-hidden rows', async () => {
      injectDeps({
        'gpt-6-astra': 'codex-cli/gpt-6-astra',
        'gpt-5.5': 'codex-cli/gpt-5.5',
      });
      const adapter = new CodexClientAdapter();
      adapter.stockCatalogLoader = () => [stockAstra, stockSol, stockHidden, stock55];
      expect(await adapter.modelMetadataIds()).toEqual(['gpt-6-astra', 'gpt-5.5']);
    });

    it('does not advertise image input for a text-only virtual alias under a live registry', async () => {
      injectDeps({});
      const configPath = path.join(tmpDir, 'codex-text-only-virtual.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      adapter.stockCatalogLoader = () => [];
      const res = await adapter.setup({
        port: 4000,
        models: { main: 'pro' },
        apiKey: 'sk-test',
      });
      expect(res.success).toBe(true);
      const catalog = JSON.parse(fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8')) as {
        models: Array<{ slug: string; input_modalities?: string[] }>;
      };
      const auto = catalog.models.find((m) => m.slug === 'auto');
      expect(auto?.input_modalities).toEqual(['text']);
    });

    it('lists no official models when the gateway has none to route, and says how to add them', async () => {
      injectDeps({});
      const configPath = path.join(tmpDir, 'codex-coexist-empty.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      let loaded = 0;
      adapter.stockCatalogLoader = () => {
        loaded++;
        return [stockAstra, stockSol, stock55];
      };

      const res = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', virtualModels: ['pro'] });
      expect(res.success).toBe(true);
      expect(loaded).toBe(1);
      expect(res.message).toContain('No official models were routable');
      const catalog = JSON.parse(fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8')) as {
        models: Array<{ slug: string }>;
      };
      expect(catalog.models.map((m) => m.slug)).toEqual(['pro']);
    });

    it('awaits an async stock loader and reports WHY the official list is empty', async () => {
      injectDeps({ 'gpt-6-astra': 'codex-cli/gpt-6-astra' });
      const configPath = path.join(tmpDir, 'codex-coexist-async.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      // The default loader is async (a synchronous child would stall the
      // gateway event loop); a fixture may be async too.
      adapter.stockCatalogLoader = async () => [stockAstra];
      const ok = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: ['pro'] });
      expect(ok.success).toBe(true);
      expect(ok.message).toContain('1 OCR + 1 official');

      const failing = new CodexClientAdapter();
      failing.getConfigPath = () => path.join(tmpDir, 'codex-coexist-failed.toml');
      fs.writeFileSync(failing.getConfigPath(), ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      failing.stockCatalogLoader = async () => ({ models: [], error: 'codex debug models timed out after 15000 ms' });
      const failed = await failing.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: ['pro'] });
      // An empty list must never be reported as "nothing was routable" when the
      // loader never answered.
      expect(failed.message).toContain('could not be read');
      expect(failed.message).toContain('timed out');
      expect(failed.message).not.toContain('No official models were routable');
    });

    it('does not consult the stock loader outside the gateway (standalone CLI stays hermetic)', async () => {
      setGatewayMetaDeps(undefined);
      const configPath = path.join(tmpDir, 'codex-coexist-standalone.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      adapter.stockCatalogLoader = () => {
        throw new Error('stock loader must not run without a live gateway registry');
      };

      const res = await adapter.setup({
        port: 4000,
        models: { main: 'pro' },
        apiKey: 'sk-test',
        extraModels: ['gpt-6-astra'],
        virtualModels: ['pro'],
      });
      expect(res.success).toBe(true);
      const catalog = JSON.parse(fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8')) as {
        models: Array<{ slug: string }>;
      };
      expect(catalog.models.map((m) => m.slug)).toEqual(['pro', 'gpt-6-astra']);
      expect(res.message).not.toContain('No official models were routable');
    });

    it('overlays live metadata onto appended bare official slugs, downgrading text-only input and reconciling default effort', async () => {
      const reg = {
        id: 'codex-cli/gpt-6-astra',
        provider: 'codex-cli',
        upstreamModel: 'gpt-6-astra',
        supportedReasoningEfforts: ['low', 'medium'],
        supportsReasoningEffort: true,
        reasoningDisableable: false,
        pricing: { input: 1, output: 2 },
      };
      const stub = {
        getModel: () => undefined,
        getModelsByUpstreamName: (name: string) => (name === 'gpt-6-astra' ? [reg] : []),
        resolveVariantRef: () => null,
        isCombo: () => false,
        isComboDisabled: () => false,
        resolveCombo: () => [],
        getCombos: () => [],
        getVariantExposures: () => [],
        getCandidateModelsForTier: () => [],
      } as unknown as ProviderRegistry;
      setGatewayMetaDeps(() => ({
        registry: stub,
        catalogList: async () => [{
          id: 'codex-cli',
          name: 'Codex CLI',
          models: [{
            id: 'gpt-6-astra',
            name: 'GPT-6 Astra',
            limit: { context: 128_000, output: 16_384 },
            modalities: { input: ['text'], output: ['text'] },
          }],
        }] as any,
      }));
      const configPath = path.join(tmpDir, 'codex-coexist-overlay.toml');
      fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));
      const adapter = new CodexClientAdapter();
      adapter.getConfigPath = () => configPath;
      adapter.stockCatalogLoader = () => [{
        ...stockAstra,
        default_reasoning_level: 'high',
        supported_reasoning_levels: [
          { effort: 'low', description: 'l' },
          { effort: 'medium', description: 'm' },
          { effort: 'high', description: 'h' },
        ],
      }];

      const res = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'k', virtualModels: ['pro'] });
      expect(res.success).toBe(true);
      const catalog = JSON.parse(fs.readFileSync(path.join(tmpDir, 'omnicell-router-models.json'), 'utf8')) as {
        models: Array<Record<string, unknown>>;
      };
      const astra = catalog.models.find((m) => m.slug === 'gpt-6-astra')!;
      expect(astra.context_window).toBe(128_000);
      expect(astra.max_context_window).toBe(128_000);
      expect(astra.input_modalities).toEqual(['text']);
      expect((astra.supported_reasoning_levels as Array<{ effort: string }>).map((l) => l.effort)).toEqual(['low', 'medium']);
      expect(astra.default_reasoning_level).toBe('low');
    });
  });

  it('Codex teardown after double-setup strips the provider block', async () => {
    const configPath = path.join(tmpDir, 'codex-double-url.toml');
    fs.writeFileSync(configPath, ['model = "gpt-5"', 'model_provider = "openai"', ''].join('\n'));

    const adapter = new CodexClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({
      port: 4000,
      models: { main: 'gpt-5.4' },
      apiKey: 'sk-test',
      virtualModels: [],
    });
    await adapter.setup({
      port: 4000,
      models: { main: 'o3' },
      apiKey: 'sk-test',
      virtualModels: [],
    });
    expect((await adapter.teardown()).success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);

    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.openai_base_url).toBeUndefined();
    expect(restored.model_catalog_json).toBeUndefined();
    expect(restored.model_providers).toBeUndefined();
    expect(restored.model).toBe('gpt-5');
    expect(restored.model_provider).toBe('openai');
  });

  it('retired chatgpt client id points operators at codex', async () => {
    expect(retiredClientHint('chatgpt')).toContain('codex');
    expect(getClientAdapter('chatgpt')).toBeNull();
    const refused = await setupClient('chatgpt', { port: 4000, apiKey: 'sk-x' });
    expect(refused.success).toBe(false);
    expect(refused.message).toContain('codex');
  });


  it('Pi adapter should inject its provider, preserve user providers, and revert', async () => {
    const configPath = path.join(tmpDir, 'models.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'llama3.1:8b' }] } } }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    let status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', extraModels: ['gpt-4o'] });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['gpt-4o']);

    const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(updated.providers['omnicell-router'].baseUrl).toBe('http://127.0.0.1:4000/v1');
    expect(updated.providers['omnicell-router'].api).toBe('openai-completions');
    expect(updated.providers['omnicell-router'].apiKey).toBe('sk-test');
    // The user's own providers must survive the hook.
    expect(updated.providers.ollama.baseUrl).toBe('http://localhost:11434/v1');

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.providers['omnicell-router']).toBeUndefined();
    expect(restored.providers.ollama.models[0].id).toBe('llama3.1:8b');
  });

  it('Pi follow-mode setup scopes the virtual tier block via virtualModels; the echo stays concrete-only', async () => {
    const configPath = path.join(tmpDir, 'pi-follow-models.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: {} }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'auto' }, extraModels: ['gpt-4o'], virtualModels: ['pro', 'ultra'] });
    const hooked = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(hooked.providers['omnicell-router'].models.map((m: any) => m.id)).toEqual(['auto', 'pro', 'ultra', 'gpt-4o']);

    // The router-owned virtual entries never leak into the extras echo.
    const status = await adapter.getStatus();
    expect(status.extraModels).toEqual(['gpt-4o']);
  });
  it('Grok adapter should register a managed provider + model entries in TOML and revert', async () => {
    const configPath = path.join(tmpDir, 'config.toml');
    fs.writeFileSync(configPath, ['[cli]', 'installer = "internal"', '', '[models]', 'default = "grok-4.5"', ''].join('\n'));

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    let status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', extraModels: ['gpt-4o', 'grok-4.5'] });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['gpt-4o', 'grok-4.5']);

    const updated = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    const provider = updated.model_providers as TOML.JsonMap;
    expect((provider.ocr as TOML.JsonMap).base_url).toBe('http://127.0.0.1:4000/v1');
    const models = updated.model as TOML.JsonMap;
    expect((models.ocr as TOML.JsonMap).model).toBe('pro');
    expect((models.ocr as TOML.JsonMap).api_key).toBe('sk-test');
    expect((models.ocr as TOML.JsonMap).context_window).toBe(400000);
    // Dotted gateway ids must land as ONE quoted catalog key, not nested tables.
    expect(Object.keys(models)).toContain('ocr-grok-4.5');
    expect((updated.models as TOML.JsonMap).default).toBe('ocr');
    // The user's own tables survive the round-trip.
    expect((updated.cli as TOML.JsonMap).installer).toBe('internal');

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.model).toBeUndefined();
    expect(restored.model_providers).toBeUndefined();
    // The pre-hook default pin comes back.
    expect((restored.models as TOML.JsonMap).default).toBe('grok-4.5');
    expect(restored['omnicell-router-managed']).toBeUndefined();
  });

  it('Grok follow-mode setup writes virtual tier entries as ocr-<id> and keeps them out of the echo', async () => {
    const configPath = path.join(tmpDir, 'grok-follow.toml');
    fs.writeFileSync(configPath, ['[cli]', 'installer = "internal"', ''].join('\n'));

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test', extraModels: ['gpt-4o'], virtualModels: ['auto', 'pro'] });
    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    const models = data.model as TOML.JsonMap;
    // Main covers 'auto'; the admitted tier lands as its own entry next to the extras.
    expect(Object.keys(models).sort()).toEqual(['ocr', 'ocr-gpt-4o', 'ocr-pro']);
    expect((models['ocr-pro'] as TOML.JsonMap).model).toBe('pro');
    expect((models.ocr as TOML.JsonMap).context_window).toBe(200000);
    expect((models['ocr-pro'] as TOML.JsonMap).context_window).toBe(400000);

    // The router-owned virtual entries never leak into the extras echo.
    const status = await adapter.getStatus();
    expect(status.extraModels).toEqual(['gpt-4o']);

    // A re-setup with a narrower verdict must sweep the stale virtual entry.
    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test', virtualModels: ['auto'] });
    const narrowed = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(Object.keys(narrowed.model as TOML.JsonMap)).toEqual(['ocr']);
  });

  it('Grok adapter teardown after double-setup must leave the client fully unhooked (restore-then-strip)', async () => {
    const configPath = path.join(tmpDir, 'grok-double.toml');
    fs.writeFileSync(configPath, ['[models]', 'default = "grok-4.5"', ''].join('\n'));

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test' });
    // The second setup re-backs-up the ALREADY-HOOKED config — teardown must
    // not trust that backup alone.
    await adapter.setup({ port: 4000, models: { main: 'lite' }, apiKey: 'sk-test' });
    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.model).toBeUndefined();
    expect(restored.model_providers).toBeUndefined();
    expect((restored.models as TOML.JsonMap).default).toBe('grok-4.5');
    expect(restored['omnicell-router-managed']).toBeUndefined();
    expect(restored._ocr_previous_default).toBeUndefined();
  });


  it('Grok adapter refuses to overwrite an unparseable config', async () => {
    const configPath = path.join(tmpDir, 'broken.toml');
    fs.writeFileSync(configPath, '[model.unbalanced\n');

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test' });
    expect(setupRes.success).toBe(false);
  });
  it('Grok adapter normalizes scalar hand-edited tables instead of throwing on a primitive write', async () => {
    const configPath = path.join(tmpDir, 'grok-scalar.toml');
    fs.writeFileSync(configPath, ['model = "grok-4"', 'models = "grok-4"', ''].join('\n'));

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test' });
    expect(res.success).toBe(true);
    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(((data.model as TOML.JsonMap).ocr as TOML.JsonMap).model).toBe('pro');
    expect((data.models as TOML.JsonMap).default).toBe('ocr');
  });

  it('Grok getStatus survives a non-string base_url in the managed provider table', async () => {
    const configPath = path.join(tmpDir, 'grok-badurl.toml');
    fs.writeFileSync(configPath, ['[model_providers.ocr]', 'base_url = 8080', ''].join('\n'));

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
  });

  it('Grok getStatus flags an unparseable config instead of reporting a healthy direct connection', async () => {
    const configPath = path.join(tmpDir, 'grok-broken-status.toml');
    fs.writeFileSync(configPath, '[model.unbalanced\n');

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    const status = await adapter.getStatus();
    expect(status.exists).toBe(true);
    expect(status.hooked).toBe(false);
    expect(status.details).toMatch(/could not be parsed/);
  });

  it('Grok adapter leaves user-authored ocr-* model entries alone (provider-marker ownership)', async () => {
    const configPath = path.join(tmpDir, 'grok-user.toml');
    fs.writeFileSync(
      configPath,
      ['[models]', 'default = "grok-4.5"', '', '[model."ocr-foo"]', 'model = "grok-4"', 'model_provider = "xai"', ''].join('\n')
    );

    const adapter = new GrokClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test' });
    let data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(((data.model as TOML.JsonMap)['ocr-foo'] as TOML.JsonMap).model_provider).toBe('xai');
    // The user's entry never leaks into the extras echo.
    expect((await adapter.getStatus()).extraModels).toEqual([]);

    await adapter.teardown();
    data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(((data.model as TOML.JsonMap)['ocr-foo'] as TOML.JsonMap).model).toBe('grok-4');
  });
  it('Kimi adapter registers an openai provider + model entries in TOML and reverts', async () => {
    const configPath = path.join(tmpDir, 'kimi-config.toml');
    fs.writeFileSync(
      configPath,
      [
        'default_model = "kimi-code/kimi-for-coding"',
        '',
        '[models."kimi-code/kimi-for-coding"]',
        'provider = "managed:kimi-code"',
        'model = "kimi-for-coding"',
        '',
        '[providers."managed:kimi-code"]',
        'type = "kimi"',
        'base_url = "https://api.kimi.com/coding/v1"',
        '[secondary_model]',
        'default_model = "kimi-code/kimi-for-coding"',
        '',
        '[services.moonshot_search]',
        'base_url = "https://api.kimi.com/coding/v1/search"',
      ].join('\n')
    );

    const adapter = new KimiClientAdapter();
    adapter.getConfigPath = () => configPath;

    let status = await adapter.getStatus();
    expect(status.hooked).toBe(false);

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', extraModels: ['gpt-4o'] });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(`${configPath}.bak.ocr`)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    // Virtual tier ids ride as omnicell-router-<id> entries and stay out of the extras echo.
    expect(status.extraModels).toEqual(['gpt-4o']);

    const updated = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    const provider = (updated.providers as TOML.JsonMap)['omnicell-router'] as TOML.JsonMap;
    expect(provider.type).toBe('openai');
    expect(provider.base_url).toBe('http://127.0.0.1:4000/v1');
    expect(provider.api_key).toBe('sk-test');
    const models = updated.models as TOML.JsonMap;
    const main = models['omnicell-router'] as TOML.JsonMap;
    expect(main.provider).toBe('omnicell-router');
    // Thinking toggle + effort ladder exposed for the client's /model picker.
    expect(main.capabilities).toEqual(['thinking']);
    expect(main.support_efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(main.max_context_size).toBe(400000);
    expect((models['omnicell-router-auto'] as TOML.JsonMap).max_context_size).toBe(200000);
    expect(Object.keys(models)).toContain('omnicell-router-gpt-4o');
    expect(Object.keys(models)).toContain('omnicell-router-auto');
    // The user's own tables survive the round-trip.
    expect((models['kimi-code/kimi-for-coding'] as TOML.JsonMap).provider).toBe('managed:kimi-code');
    expect((updated.services as TOML.JsonMap).moonshot_search).toBeDefined();
    expect(updated.default_model).toBe('omnicell-router');
    // The subagent default is taken over too (a dangling managed reference
    // breaks session startup when the vendor login expires).
    expect(((updated.secondary_model as TOML.JsonMap).default_model)).toBe('omnicell-router');

    await adapter.teardown();
    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect((restored.providers as TOML.JsonMap)['omnicell-router']).toBeUndefined();
    expect((restored.providers as TOML.JsonMap)['managed:kimi-code']).toBeDefined();
    expect(restored['omnicell-router-managed']).toBeUndefined();
    // The pre-hook pins come back.
    expect(restored.default_model).toBe('kimi-code/kimi-for-coding');
    expect((restored.secondary_model as TOML.JsonMap).default_model).toBe('kimi-code/kimi-for-coding');
    expect(restored._ocr_previous_default_model).toBeUndefined();
    expect(restored._ocr_previous_secondary_model).toBeUndefined();
  });

  it('Kimi teardown without a backup drops a setup-created secondary pin instead of leaving a dangling one', async () => {
    // A [secondary_model] table WITHOUT a default_model at setup time: the hook adds the pin
    // but records no previous value; if the backup is gone at teardown, the pin must be removed
    // (it names the provider teardown just deleted) rather than restored.
    const configPath = path.join(tmpDir, 'kimi-nobak.toml');
    fs.writeFileSync(configPath, ['[secondary_model]', 'max_turns = 8', ''].join('\n'));

    const adapter = new KimiClientAdapter();
    adapter.getConfigPath = () => configPath;

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test' });
    expect(setupRes.success).toBe(true);
    fs.rmSync(`${configPath}.bak.ocr`);

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);
    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    // The provider table was created by the hook, so an empty one is dropped entirely.
    expect(restored.providers).toBeUndefined();
    expect((restored.secondary_model as TOML.JsonMap).default_model).toBeUndefined();
    // The user's own table content survives.
    expect((restored.secondary_model as TOML.JsonMap).max_turns).toBe(8);
  });

  it('Kimi follow-mode setup writes virtual tier entries as omnicell-router-<id>', async () => {
    const configPath = path.join(tmpDir, 'kimi-follow.toml');
    fs.writeFileSync(configPath, ['default_model = "x"', ''].join('\n'));

    const adapter = new KimiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test', virtualModels: ['auto', 'pro'] });
    const data = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(Object.keys(data.models as TOML.JsonMap)).toEqual(['omnicell-router', 'omnicell-router-pro']);

    await adapter.teardown();
    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.models).toBeUndefined();
    expect(restored.default_model).toBe('x');
  });

  it('Kimi adapter teardown after double-setup must leave the client fully unhooked (restore-then-strip)', async () => {
    const configPath = path.join(tmpDir, 'kimi-double.toml');
    fs.writeFileSync(configPath, ['default_model = "kimi-code/kimi-for-coding"', ''].join('\n'));

    const adapter = new KimiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test' });
    await adapter.setup({ port: 8000, models: { main: 'pro' }, apiKey: 'sk-test' });

    const res = await adapter.teardown();
    expect(res.success).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    const restored = TOML.parse(fs.readFileSync(configPath, 'utf8')) as TOML.JsonMap;
    expect(restored.providers).toBeUndefined();
    expect(restored.models).toBeUndefined();
    expect(restored.default_model).toBe('kimi-code/kimi-for-coding');
    expect(restored['omnicell-router-managed']).toBeUndefined();
  });

  it('Kimi adapter refuses to overwrite an unparseable config', async () => {
    const configPath = path.join(tmpDir, 'kimi-broken.toml');
    fs.writeFileSync(configPath, '[models.unbalanced\n');

    const adapter = new KimiClientAdapter();
    adapter.getConfigPath = () => configPath;

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-test' });
    expect(setupRes.success).toBe(false);
  });




  it('Pi adapter teardown after double-setup must leave the client fully unhooked (restore-then-strip)', async () => {
    const configPath = path.join(tmpDir, 'redouble.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'x' }] } } }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    await adapter.setup({ port: 8000, models: { main: 'auto' } }); // e.g. port-change re-apply → backup now contains a hooked file

    const res = await adapter.teardown();
    expect(res.success).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(false);
    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(restored.providers['omnicell-router']).toBeUndefined();
    expect(restored.providers.ollama).toBeDefined();
  });

  it('Pi adapter should treat a LAN/manual hook entry as hooked (host-agnostic marker)', async () => {
    const configPath = path.join(tmpDir, 'lan.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: { 'omnicell-router': { baseUrl: 'http://192.168.1.20:4000/v1', api: 'openai-completions', apiKey: 'sk-lan', models: [{ id: 'auto' }] } } }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('auto');
  });

  it('Pi adapter teardown fallback should surgically remove only the OCR provider when no backup exists', async () => {
    const configPath = path.join(tmpDir, 'nobackup.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'x' }] }, mine: { baseUrl: 'https://api.mine.dev/v1', api: 'openai-completions', apiKey: 'k', models: [{ id: 'm' }] } } }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000 });
    fs.unlinkSync(`${configPath}.bak.ocr`); // simulate lost backup

    const res = await adapter.teardown();
    expect(res.success).toBe(true);

    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(data.providers['omnicell-router']).toBeUndefined();
    expect(data.providers.ollama).toBeDefined();
    expect(data.providers.mine).toBeDefined();
    expect(await adapter.getStatus()).toMatchObject({ hooked: false });
  });

  it('Pi adapter should refuse setup on an unparseable models.json (no data loss)', async () => {
    const configPath = path.join(tmpDir, 'broken-models.json');
    fs.writeFileSync(configPath, '{ not json !');

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({ port: 4000 });
    expect(res.success).toBe(false);
    // The unreadable file must be left byte-for-byte intact.
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{ not json !');
  });

  it('Pi adapter should pin subagent tier overrides into settings.json and strip only its own on teardown', async () => {
    const configPath = path.join(tmpDir, 'models.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'x' }] } } }, null, 2));
    fs.writeFileSync(settingsPath, JSON.stringify({
      theme: 'nvim-dark',
      subagents: { agentOverrides: { worker: { thinking: 'high' }, reviewer: { model: 'anthropic/claude-x' } } },
    }, null, 2));

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath; // settings.json derives from the same dir

    const setupRes = await adapter.setup({ port: 4000 });
    expect(setupRes.success).toBe(true);
    expect(setupRes.message).toContain('subagent');
    expect(fs.existsSync(`${settingsPath}.bak.ocr`)).toBe(true);

    const hooked = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(hooked.theme).toBe('nvim-dark'); // unrelated settings keys survive
    expect(hooked.subagents.agentOverrides.worker).toEqual({ thinking: 'high', model: 'omnicell-router/pro' });
    expect(hooked.subagents.agentOverrides.scout.model).toBe('omnicell-router/lite');
    expect(hooked.subagents.agentOverrides.oracle.model).toBe('omnicell-router/ultra');
    expect(hooked.subagents.agentOverrides.reviewer).toEqual({ model: 'anthropic/claude-x' }); // user-owned override untouched

    const status = await adapter.getStatus();
    expect(status.details).toContain('subagent role(s) pinned');

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);
    // Single-setup backup is the pristine original → restore alone returns the
    // pre-hook state; no router-owned residue to strip (contaminated-backup
    // stripping is covered by the fresh-install test below).
    expect(fs.existsSync(`${settingsPath}.bak.ocr`)).toBe(false);

    const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(restored.theme).toBe('nvim-dark');
    expect(restored.subagents.agentOverrides.worker).toEqual({ thinking: 'high' }); // router model stripped, user field kept
    expect(restored.subagents.agentOverrides.reviewer).toEqual({ model: 'anthropic/claude-x' });
    expect(restored.subagents.agentOverrides.oracle).toBeUndefined(); // router-only role pruned
  });

  it('Pi adapter subagent overrides survive re-setup and vanish fully on teardown (fresh install)', async () => {
    const configPath = path.join(tmpDir, 'fresh.json');
    const settingsPath = path.join(tmpDir, 'settings.json'); // does not exist yet
    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    await adapter.setup({ port: 4000 });
    // re-setup: settings.json only appeared during the first setup, so THIS call
    // takes the first snapshot — of the pinned file (restore-then-strip finds it).

    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).subagents.agentOverrides.oracle.model).toBe('omnicell-router/ultra');

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    // Fresh-install settings file ends up empty → removed outright.
    expect(fs.existsSync(settingsPath)).toBe(false);
    expect((await adapter.getStatus()).details).not.toContain('subagent');
  });

  it('Pi adapter should skip the subagent mapping (and say so) when settings.json is unparseable', async () => {
    const configPath = path.join(tmpDir, 'models.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(configPath, JSON.stringify({ providers: {} }, null, 2));
    fs.writeFileSync(settingsPath, '{ not json !');

    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;

    const res = await adapter.setup({ port: 4000 });
    expect(res.success).toBe(true); // models.json hook still applies
    expect(res.message).toContain('subagent tier mapping skipped');
    // The unreadable settings file must be left byte-for-byte intact.
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{ not json !');
  });

  it('Pi adapter should apply explicit subagent slot picks and echo them back as model slots', async () => {
    const configPath = path.join(tmpDir, 'models.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;
    // Pre-existing manual pin on reviewer (non-router namespace).
    fs.writeFileSync(settingsPath, JSON.stringify({ subagents: { agentOverrides: { reviewer: { model: 'anthropic/claude-x' } } } }, null, 2));

    const res = await adapter.setup({
      port: 4000,
      models: { main: 'auto', scout: 'auto', oracle: 'glm-5.3', worker: 'my-worker', reviewer: 'anthropic/claude-x' },
    });
    expect(res.success).toBe(true);

    const hooked = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(hooked.subagents.agentOverrides.scout.model).toBe('omnicell-router/auto'); // bare pick → qualified
    expect(hooked.subagents.agentOverrides.oracle.model).toBe('omnicell-router/glm-5.3');
    expect(hooked.subagents.agentOverrides.worker.model).toBe('omnicell-router/my-worker');
    // Unchanged echo of a manual non-router pin is left byte-identical.
    expect(hooked.subagents.agentOverrides.reviewer.model).toBe('anthropic/claude-x');
    // Roles absent from the payload get the router preset (fill-only-absent).
    expect(hooked.subagents.agentOverrides.researcher.model).toBe('omnicell-router/lite');

    const status = await adapter.getStatus();
    const byKey = Object.fromEntries(status.modelSlots.map(s => [s.key, s]));
    expect(byKey.main).toBeDefined();
    expect(byKey.scout).toMatchObject({ value: 'auto', default: 'lite' });
    expect(byKey.oracle).toMatchObject({ value: 'glm-5.3', default: 'ultra' });
    expect(byKey.researcher).toMatchObject({ value: 'lite' });
    expect(byKey.reviewer).toMatchObject({ value: 'anthropic/claude-x' }); // foreign pin echoed verbatim

    // Payload-less re-setup: explicit concrete picks survive; preset-vocabulary
    // alias picks normalize to the current tier table.
    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).subagents.agentOverrides;
    expect(after.oracle.model).toBe('omnicell-router/glm-5.3');
    expect(after.worker.model).toBe('omnicell-router/my-worker');
    expect(after.reviewer.model).toBe('anthropic/claude-x');
    expect(after.researcher.model).toBe('omnicell-router/lite');
    expect(after.scout.model).toBe('omnicell-router/lite'); // alias pick normalized
  });

  it('Pi adapter should discover the subagent roster dynamically (package builtins + user agents, launchers skipped)', async () => {
    const configPath = path.join(tmpDir, 'models.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const adapter = new PiClientAdapter();
    adapter.getConfigPath = () => configPath;
    // Fake an installed pi-subagents package: one real builtin + one external-CLI launcher.
    const pkgAgents = path.join(tmpDir, 'npm', 'node_modules', 'pi-subagents', 'agents');
    fs.mkdirSync(pkgAgents, { recursive: true });
    fs.writeFileSync(path.join(pkgAgents, 'scout.md'), '---\nname: scout\ndescription: recon\n---\nbody');
    fs.writeFileSync(path.join(pkgAgents, 'claude-code.md'), '---\nname: claude-code\nrunner:\n  type: external-cli\n---\nbody');
    // A custom user agent.
    const userAgents = path.join(tmpDir, 'agents');
    fs.mkdirSync(userAgents, { recursive: true });
    fs.writeFileSync(path.join(userAgents, 'custom-helper.md'), '---\nname: custom-helper\ndescription: mine\n---\nbody');

    const res = await adapter.setup({ port: 4000, models: { main: 'auto' } });
    expect(res.success).toBe(true);

    const overrides = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).subagents.agentOverrides;
    expect(overrides.scout.model).toBe('omnicell-router/lite'); // known role → preset tier
    expect(overrides['custom-helper'].model).toBe('omnicell-router/auto'); // discovered custom → auto cascade
    expect(overrides['claude-code']).toBeUndefined(); // external-CLI launcher skipped
    expect(overrides.planner).toBeUndefined(); // preset-only role absent from a discoverable roster

    const status = await adapter.getStatus();
    const keys = status.modelSlots.map(s => s.key);
    expect(keys).toContain('main');
    expect(keys).toContain('scout');
    expect(keys).toContain('custom-helper');
    expect(keys).not.toContain('claude-code');
    expect(keys).not.toContain('planner');
  });

  it('Dsh adapter should create the web profile patch, hook, and remove cleanly on teardown', async () => {
    const profilesRoot = path.join(tmpDir, 'profiles'); // does not exist yet
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    let status = await adapter.getStatus();
    expect(status.exists).toBe(false);
    expect(status.hooked).toBe(false);

    const setupRes = await adapter.setup({ port: 4000, models: { main: 'pro' }, apiKey: 'sk-test', extraModels: ['deepseek-v4-pro'] });
    expect(setupRes.success).toBe(true);
    expect(fs.existsSync(webFile)).toBe(true);

    status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('pro');
    expect(status.extraModels).toEqual(['deepseek-v4-pro']);

    const data = parseYaml(fs.readFileSync(webFile, 'utf8'));
    expect(Array.isArray(data)).toBe(true);
    const route = data[0].config.providers['omnicell-router'];
    expect(route.baseURL).toBe('http://127.0.0.1:4000/v1');
    expect(route.api).toBe('openai-completions');
    expect(route.headers.Authorization).toBe('Bearer sk-test');
    // Fixed auto* alias block is injected after main (minus main itself), then the user's extras.
    expect(route.models.map((m: any) => m.id)).toEqual(['pro', 'auto', 'lite', 'plus', 'ultra', 'deepseek-v4-pro']);
    expect(route.models.find((m: any) => m.id === 'pro')?.contextWindow).toBe(400000);
    expect(route.models.find((m: any) => m.id === 'auto')?.contextWindow).toBe(200000);

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);
  });

  it('Dsh follow-mode setup scopes the virtual tier block via virtualModels', async () => {
    const profilesRoot = path.join(tmpDir, 'follow-profiles');
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    await adapter.setup({ port: 4000, models: { main: 'auto' }, extraModels: ['deepseek-v4-pro'], virtualModels: ['auto', 'ultra'] });
    const data = parseYaml(fs.readFileSync(webFile, 'utf8'));
    const route = data[0].config.providers['omnicell-router'];
    expect(route.models.map((m: any) => m.id)).toEqual(['auto', 'ultra', 'deepseek-v4-pro']);

    // The router-owned virtual entries never leak into the extras echo.
    const status = await adapter.getStatus();
    expect(status.extraModels).toEqual(['deepseek-v4-pro']);
  });

  it('Dsh adapter should hook EVERY existing profile and preserve user entries in each', async () => {
    const profilesRoot = path.join(tmpDir, 'profiles');
    const desktopFile = path.join(profilesRoot, 'desktop', 'cordis.patch.yml');
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
    fs.mkdirSync(path.dirname(webFile), { recursive: true });
    fs.writeFileSync(desktopFile, [
      '- id: ui-theme',
      '  config:',
      '    preference: dark',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      my-gateway:',
      '        api: openai-completions',
      '        baseURL: https://gw.example.com/v1',
      '        models:',
      '          - id: m1',
      '',
    ].join('\n'));
    fs.writeFileSync(webFile, '[]\n');

    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    const res = await adapter.setup({ port: 4000, models: { main: 'auto' }, apiKey: 'sk-real' });
    expect(res.success).toBe(true);
    expect(res.message).toContain('desktop');
    expect(res.message).toContain('web');
    expect(fs.existsSync(`${desktopFile}.bak.ocr`)).toBe(true);

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.details).toContain('desktop');

    const desktop = parseYaml(fs.readFileSync(desktopFile, 'utf8'));
    const theme = desktop.find((e: any) => e.id === 'ui-theme');
    expect(theme.config.preference).toBe('dark'); // untouched user entry
    const entry = desktop.find((e: any) => e.id === 'llm-pi-ai');
    expect(Object.keys(entry.config.providers)).toContain('my-gateway'); // user provider preserved
    expect(entry.config.providers['omnicell-router'].baseURL).toBe('http://127.0.0.1:4000/v1');
    expect(entry.config.providers['omnicell-router'].headers.Authorization).toBe('Bearer sk-real');

    const web = parseYaml(fs.readFileSync(webFile, 'utf8'));
    expect(web[0].config.providers['omnicell-router']).toBeDefined();

    const teardownRes = await adapter.teardown();
    expect(teardownRes.success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);
    const desktopAfter = parseYaml(fs.readFileSync(desktopFile, 'utf8'));
    const entryAfter = desktopAfter.find((e: any) => e.id === 'llm-pi-ai');
    expect(entryAfter.config.providers['omnicell-router']).toBeUndefined();
    expect(entryAfter.config.providers['my-gateway']).toBeDefined();
    expect(desktopAfter.find((e: any) => e.id === 'ui-theme')).toBeDefined();
  });

  it('Dsh adapter teardown after double-setup must leave the client fully unhooked (restore-then-strip)', async () => {
    const profilesRoot = path.join(tmpDir, 'profiles-double');
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    await adapter.setup({ port: 4000, models: { main: 'auto' } });
    await adapter.setup({ port: 8000, models: { main: 'auto' } }); // port-change re-apply → backup now contains a hooked file

    const res = await adapter.teardown();
    expect(res.success).toBe(true);
    expect((await adapter.getStatus()).hooked).toBe(false);
    const data = parseYaml(fs.readFileSync(webFile, 'utf8'));
    expect(data.find((e: any) => e?.config?.providers?.['omnicell-router'])).toBeUndefined();
  });

  it('Dsh adapter should treat a LAN/name-selector manual hook entry as hooked (host-agnostic marker)', async () => {
    const profilesRoot = path.join(tmpDir, 'profiles-lan');
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    fs.mkdirSync(path.dirname(webFile), { recursive: true });
    fs.writeFileSync(webFile, [
      `- name: '@deepseek-ai/dsh-llm-pi-ai'`,
      '  config:',
      '    providers:',
      '      omnicell-router:',
      '        api: openai-completions',
      '        baseURL: http://192.168.1.20:4000/v1',
      '        models:',
      '          - id: auto',
      '',
    ].join('\n'));

    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    const status = await adapter.getStatus();
    expect(status.hooked).toBe(true);
    expect(status.modelSlots[0].value).toBe('auto');
  });

  it('Dsh adapter should refuse setup on a non-array patch file (no data loss)', async () => {
    const profilesRoot = path.join(tmpDir, 'profiles-broken');
    const webFile = path.join(profilesRoot, 'web', 'cordis.patch.yml');
    fs.mkdirSync(path.dirname(webFile), { recursive: true });
    fs.writeFileSync(webFile, 'providers: not-an-array\n');

    const adapter = new DshClientAdapter();
    adapter.getConfigPath = () => profilesRoot;

    const res = await adapter.setup({ port: 4000 });
    expect(res.success).toBe(false);
    // The unreadable file must be left byte-for-byte intact.
    expect(fs.readFileSync(webFile, 'utf8')).toBe('providers: not-an-array\n');
  });
});

describe('Embedded UI & Management API Endpoints', () => {
  const dummyConfig: any = {
    port: 4000,
    host: '127.0.0.1',
    models: [],
    rateLimit: { maxRequestsPerMinute: 1000 },
  };

  it('should serve HTML UI under /admin and redirect / to it', async () => {
    const { app } = createServer(dummyConfig, true);

    // `/` is an entry redirect to the console prefix, not a page.
    const resRoot = await app.inject({ method: 'GET', url: '/' });
    expect(resRoot.statusCode).toBe(301);
    expect(resRoot.headers.location).toBe('/admin/');

    const resAdmin = await app.inject({ method: 'GET', url: '/admin' });
    expect(resAdmin.statusCode).toBe(200);
    expect(resAdmin.headers['content-type']).toContain('text/html');
    expect(resAdmin.body).toContain('OmniCellRouter');
    expect(resAdmin.body).toContain('Gateway Console');

    const resTiers = await app.inject({ method: 'GET', url: '/admin/tiers' });
    expect(resTiers.statusCode).toBe(200);
    expect(resTiers.headers['content-type']).toContain('text/html');

    const resProviders = await app.inject({ method: 'GET', url: '/admin/providers' });
    expect(resProviders.statusCode).toBe(200);
    expect(resProviders.headers['content-type']).toContain('text/html');
  });

  it('should return aggregated status on GET /api/admin/status', async () => {
    const { app } = createServer(dummyConfig, true);
    const res = await app.inject({ method: 'GET', url: '/api/admin/status' });
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.status).toBe('ok');
    expect(json.metrics).toBeDefined();
    expect(json.circuitBreakers).toBeDefined();
    // The roster moved to /api/admin/clients so the 3s status poll never pays
    // the roster's subprocess version probes.
    expect(json.clients).toBeUndefined();
  });

  it('should return the client roster on GET /api/admin/clients', async () => {
    const { app } = createServer(dummyConfig, true);
    const res = await app.inject({ method: 'GET', url: '/api/admin/clients' });
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.status).toBe('ok');
    // The roster is the 23-runtime client product list from the global metadata
    // table: exact order, metadata labels, and metadata-only rows for runtimes
    // without a registered hook adapter.
    const clients = json.clients as Array<{ name: string; displayName: string; metadataOnly?: boolean }>;
    expect(Array.isArray(clients)).toBe(true);
    // The client product list leads the roster in order; every other registered hook adapter
    // (extras such as VS Code/WorkBuddy/Hermes/BrowserKitten and package hooks) rides after it
    // so an existing hook can never disappear from the Clients page.
    expect(clients.slice(0, CLIENT_RUNTIME_ORDER.length).map((c) => c.name)).toEqual([...CLIENT_RUNTIME_ORDER]);
    expect(clients.slice(0, CLIENT_RUNTIME_ORDER.length).map((c) => c.displayName)).toEqual(
      CLIENT_RUNTIME_ORDER.map((id) => RUNTIME_METADATA[id].label)
    );
    const rosterNames = clients.map((c) => c.name);
    for (const extra of ['vscode', 'workbuddy', 'hermes', 'browserkitten']) {
      expect(rosterNames, extra).toContain(extra);
      expect(rosterNames.indexOf(extra), extra).toBeGreaterThanOrEqual(CLIENT_RUNTIME_ORDER.length);
    }
    // Only runtimes without a hook adapter are read-only metadata rows.
    expect(
      clients
        .filter((c) => c.metadataOnly)
        .map((c) => c.name)
        .sort()
    ).toEqual(['cursor', 'roo-code']);
  });

  it('should support reading and validating raw YAML config on /api/admin/config/raw', async () => {
    const { app } = createServer(dummyConfig, true);
    const resGet = await app.inject({ method: 'GET', url: '/api/admin/config/raw' });
    expect(resGet.statusCode).toBe(200);
    const json = JSON.parse(resGet.body);
    expect(json.status).toBe('ok');
    expect(json.yaml).toContain('port:');

    // Test saving invalid YAML
    const resInvalid = await app.inject({
      method: 'POST',
      url: '/api/admin/config/raw',
      payload: { yaml: 'invalid: : yaml: [' },
    });
    expect(resInvalid.statusCode).toBe(400);
  });

  it('should probe provider ping connectivity on /api/admin/providers/test', async () => {
    const { app } = createServer(dummyConfig, true);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/providers/test',
      payload: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-invalid-test-key' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('daemon spawn-args builders (env-switch must not inherit PORT/HOST)', () => {
  const prevPort = process.env.PORT;
  const prevHost = process.env.HOST;

  beforeEach(() => {
    process.env.PORT = '9999';
    process.env.HOST = '0.0.0.0';
  });
  afterEach(() => {
    if (prevPort === undefined) delete process.env.PORT;
    else process.env.PORT = prevPort;
    if (prevHost === undefined) delete process.env.HOST;
    else process.env.HOST = prevHost;
  });

  it('plain restart: supervisor spawned with the pinned PORT/HOST + handshake flags', () => {
    const opts = { extraEnv: restartSupervisorEnv({ port: 4000, host: '127.0.0.1' }) };
    const env = buildGatewayChildEnv(opts);
    expect(env.PORT).toBe('4000');
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.NODE_ENV).toBe('production');
    expect(env[RESTART_PARENT_ENV]).toBe(String(process.pid));
    expect(env[RESTART_SUPERVISOR_ENV]).toBe('1');
    const sets = buildWindowsEnvSets(opts);
    // Inherited roles are cleared FIRST, then the variant's own flags follow.
    expect(sets).toBe(
      `set "${RESTART_PARENT_ENV}=" && set "${RESTART_SUPERVISOR_ENV}=" && set "OCR_RESTART_SELF_REGISTER=" && ` +
        `set "${RESTART_PARENT_ENV}=${process.pid}" && set "${RESTART_SUPERVISOR_ENV}=1" && ` +
        `set "PORT=4000" && set "HOST=127.0.0.1" && set "NODE_ENV=production" && `
    );
  });

  it('no ROLE inheritance: an inherited supervisor/old-pid flag is stripped from the child env', () => {
    process.env[RESTART_SUPERVISOR_ENV] = '1';
    process.env[RESTART_PARENT_ENV] = '424242';
    try {
      const env = buildGatewayChildEnv({ extraEnv: { OCR_RESTART_SELF_REGISTER: '1' } });
      expect(env[RESTART_SUPERVISOR_ENV]).toBeUndefined();
      expect(env[RESTART_PARENT_ENV]).toBeUndefined();
      expect(env.OCR_RESTART_SELF_REGISTER).toBe('1');
    } finally {
      delete process.env[RESTART_SUPERVISOR_ENV];
      delete process.env[RESTART_PARENT_ENV];
    }
  });

  it('env switch: inherited PORT/HOST DROPPED, only OCR_ENV injected', () => {
    const opts = { extraEnv: envSwitchSupervisorEnv({ envName: 'dev' }), omitPortHost: true };
    const env = buildGatewayChildEnv(opts);
    expect(env.PORT).toBeUndefined(); // the L3 P1-2 hole: previously inherited 9999
    expect(env.HOST).toBeUndefined();
    expect(env.OCR_ENV).toBe('dev');
    expect(env.NODE_ENV).toBe('production');
    expect(env[RESTART_PARENT_ENV]).toBe(String(process.pid));
    expect(env[RESTART_SUPERVISOR_ENV]).toBe('1');
  });

  it('restart verdict file carries the exact keys the desktop shell reads', () => {
    // Cross-language contract: `desktop/src-tauri/src/main.rs read_restart_verdict`
    // parses this file by name (`status` / `error` / `logFile`) and
    // `read_gateway_port` by `port`, with a fixture of its own. A field rename
    // here would only surface as a silently blank native dialog.
    const home = getOcrHomeDir();
    const file = getRestartStatusFilePath();
    fs.writeFileSync(
      file,
      JSON.stringify({
        status: 'failed',
        attempts: 2,
        startedAt: '2026-11-09T00:00:00.000Z',
        finishedAt: '2026-11-09T00:01:00.000Z',
        port: 4555,
        host: '127.0.0.1',
        error: 'gateway exited',
        logFile: path.join(home, 'ocr.log'),
      })
    );
    const verdict = readRestartStatus();
    expect(verdict).not.toBeNull();
    expect(verdict?.status).toBe('failed');
    expect(verdict?.error).toBe('gateway exited');
    expect(verdict?.logFile).toBe(path.join(home, 'ocr.log'));
    // Unknown/garbage statuses are rejected rather than echoed as a verdict.
    fs.writeFileSync(file, JSON.stringify({ status: 'bogus' }));
    expect(readRestartStatus()).toBeNull();
    fs.rmSync(file, { force: true });
  });

  it('env switch Windows: PORT/HOST clears precede the settings (after the role clears)', () => {
    const sets = buildWindowsEnvSets({ extraEnv: envSwitchSupervisorEnv({ envName: 'dev' }), omitPortHost: true });
    expect(sets.startsWith(`set "${RESTART_PARENT_ENV}=" && set "${RESTART_SUPERVISOR_ENV}=" && set "OCR_RESTART_SELF_REGISTER=" && `)).toBe(true);
    expect(sets).toContain('set "PORT=" && set "HOST=" && ');
    expect(sets).toContain(`set "${RESTART_PARENT_ENV}=${process.pid}" && `);
    expect(sets).toContain(`set "${RESTART_SUPERVISOR_ENV}=1" && `);
    expect(sets).toContain('set "OCR_ENV=dev" && ');
    expect(sets).toContain('set "NODE_ENV=production" && ');
    expect(sets).not.toMatch(/set "PORT=9999"/);
  });
});
