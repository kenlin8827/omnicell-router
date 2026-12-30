import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Opencode v2 provider-definition READ normalization.
 *
 * Two layers:
 *  1. wireFor/probeKindFor units: `@ai-sdk/*` npm aliases map to their wire
 *     kinds; the retired `@opencode/ai/providers/<segment>` vocabulary is
 *     'unroutable' (exclusion with a reason, never a crash, never a guess).
 *  2. end-to-end boot through the REAL user-config parser (no user-config
 *     mock): a mixed opencode v1+opencode v2 opencode.jsonc boots — opencode v2 `settings.baseURL`/
 *     top-level `headers`/`package` normalize, model-level
 *     `provider.package` feeds the npm precedence chain, and a retired opencode
 *     v2 package drops its provider with the unroutable reason.
 *
 * The config surface is sandboxed per-test via XDG_* (user-config.test.ts:25-43
 * precedent, restored in afterEach); the credential side uses
 * resetCredentialStoreForTests with injected paths — no env mutation there.
 */

// ---------------------------------------------------------------------------
// 1. wireFor — opencode v2 package forms (pure-function units)
// ---------------------------------------------------------------------------

import { wireFor, unroutableInfo } from '../../src/providers/wire.js';
import { probeKindFor } from '../../src/opencode/probe.js';

describe('wireFor — npm wire resolution (retired package vocabulary refused)', () => {
  it('resolves @ai-sdk/* aliases to their wire kinds', () => {
    expect(wireFor('@ai-sdk/anthropic')).toBe('anthropic-messages');
    expect(wireFor('@ai-sdk/google')).toBe('google-gemini');
    expect(wireFor('@ai-sdk/openai')).toBe('openai-responses');
    expect(wireFor('@ai-sdk/openai-compatible')).toBe('openai-chat');
    expect(wireFor('@ai-sdk/azure')).toBe('unroutable');
    expect(wireFor('@AI-SDK/Azure')).toBe('unroutable');
  });

  it('refuses every @opencode/ai/providers/* value at the wire layer (normalized earlier)', () => {
    for (const pkg of [
      '@opencode/ai/providers/openai',
      '@opencode/ai/providers/anthropic',
      '@opencode/ai/providers/azure',
      '@opencode/ai/providers/mystery',
    ]) {
      expect(wireFor(pkg)).toBe('unroutable');
    }
    expect(unroutableInfo('@opencode/ai/providers/mystery')).toEqual({
      code: 'unknownPackage',
      npm: '@opencode/ai/providers/mystery',
    });
  });

  it('unknown packages keep the legacy heuristic fallback', () => {
    expect(wireFor('some-random-sdk')).toBe('openai-chat');
    expect(wireFor(undefined, 'https://api.anthropic.com')).toBe('anthropic-messages');
  });

  it('probeKindFor delegates to wireFor', () => {
    expect(probeKindFor('https://v2.example.test/v1', '@ai-sdk/anthropic')).toBe('anthropic-messages');
    expect(probeKindFor('https://v2.example.test/v1', '@ai-sdk/openai-compatible')).toBe('openai-chat');
    expect(probeKindFor('https://v2.example.test/v1', '@opencode/ai/providers/mystery')).toBe('unroutable');
  });
});

// ---------------------------------------------------------------------------
// 2. end-to-end boot with the real JSONC parser
// ---------------------------------------------------------------------------

let catalogRecs: any[] = [];

mock.module('../../src/opencode/catalog/repository.js', () => ({
  catalogRepository: {
    list: async () => catalogRecs,
    lastSyncOrigin: 'test',
    ensureOcrStore: async () => {},
  },
}));

mock.module('../../src/config/index.js', () => ({
  getRuntimeConfigRef: () => undefined,
  loadConfig: () => ({ tiers: {}, exclude: [] }),
  saveConfig: () => ({ success: true }),
  getConfigPath: () => '<memory>/config.yaml',
}));

const { buildDirectPool } = await import('../../src/providers/boot-direct.js');
const { writeProviderDefs, getProviderDefsPath } = await import('../../src/opencode/provider-defs.js');
const { resolveDefaultPaths } = await import('../../src/opencode/credentials/paths.js');
const { resetCredentialStoreForTests } = await import('../../src/opencode/credentials/factory.js');

function writeJsonc(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
}

const rec = (id: string, modelIds: string[]) => ({
  id,
  name: id,
  custom: true,
  connected: true,
  api: `https://${id}.test/v1`,
  models: modelIds.map((m) => ({ id: m })),
});

describe('boot-direct — mixed valid / retired-shape nodes in the defs file (real parser)', () => {
  let tmpDir: string;
  let oldConfigHome: string | undefined;
  let oldDataHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-boot-v2defs-'));
    oldConfigHome = process.env.XDG_CONFIG_HOME;
    oldDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    catalogRecs = [];
  });

  afterEach(() => {
    if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfigHome;
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldDataHome;
    resetCredentialStoreForTests();
    fs.rmSync(getProviderDefsPath(), { force: true }); // defs writes go to the shared env sandbox — never leak
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('normalizes v2 defs on read: settings→options, protocols carried; a retired-shape node is REFUSED', async () => {
    // Three shapes seeded into the defs file: a protocols/settings provider, a
    // retired options-bag provider (its npm slot is migrated to protocols by the
    // write hop), a v2 unknown package.
    writeProviderDefs(
      JSON.parse(
        JSON.stringify(
        {
          providers: {
            v2prov: {
              name: 'V2 Provider',
              canonical: 'https://v2.example.test/docs',
              package: '@opencode/ai/providers/openai-compatible',
              env: ['V2PROV_TOKEN'],
              settings: { baseURL: 'https://v2.example.test/v1' },
              headers: { 'X-Tenant': 't2' },
              body: { custom: 'ignored-by-internal-model' },
              models: {
                m1: {},
                m2: { provider: { package: '@opencode/ai/providers/anthropic' } },
              },
            },
            v1prov: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: 'https://v1.example.test/v1', apiKey: 'sk-inline-v1' },
              models: { m4: {} },
            },
            v2unknown: {
              package: '@opencode/ai/providers/mystery',
              settings: { baseURL: 'https://v2u.example.test/v1' },
              models: { m3: {} },
            },
          },
        },
        null,
        2
        )
      ).providers
    );
    writeJsonc(resolveDefaultPaths().authJsonPath, {
      v2prov: { type: 'api', key: 'sk-opencode-v2-store' },
      v2unknown: { type: 'api', key: 'sk-v2u' },
      v1prov: { type: 'api', key: 'sk-opencode-v1-store' },
    });
    // V1-bound: paths resolve to the XDG tmp sandbox set by this harness
    resetCredentialStoreForTests(resolveDefaultPaths(), async () => 'v1.4.6', undefined, { env: {} });
    catalogRecs = [rec('v2prov', ['m1', 'm2']), rec('v1prov', ['m4']), rec('v2unknown', ['m3'])];

    const res = await buildDirectPool();
    const byName = new Map(res.instances.map((i) => [i.name, i]));

    // opencode v2 provider routable from normalized fields
    const v2Instance = byName.get('v2prov');
    expect(v2Instance).toBeDefined();
    expect(v2Instance!.config.baseUrl).toBe('https://v2.example.test/v1'); // settings.baseURL → options.baseURL
    expect(v2Instance!.config.apiKey).toBe('sk-opencode-v2-store'); // store segment (no inline in settings)
    expect(v2Instance!.config.headers).toEqual({ 'X-Tenant': 't2' }); // opencode v2 top-level headers → options.headers
    expect(v2Instance!.wires.sort()).toEqual(['anthropic-messages', 'openai-chat']); // model-level provider.package honored

    // Retired shape: not routed, and not silently either — the drop is reported with
    // the exact offending paths so the operator can migrate the node. The write hop
    // already rewrote `npm` → protocols; the opencode-v1 `options` bag still marks
    // the node as retired.
    expect(byName.has('v1prov')).toBe(false);
    const shapeEx = res.excluded.find((e) => e.provider === 'v1prov');
    expect(shapeEx?.reason).toContain('options');
    expect(shapeEx?.reason).toContain('retired shape');

    // unknown opencode v2 package: model-level unroutable exclusion + provider drop, no crash
    expect(byName.has('v2unknown')).toBe(false);
    const modelEx = res.excluded.find((e) => e.model === 'v2unknown/m3');
    expect(modelEx).toBeDefined();
    expect(modelEx!.reason).toContain('mystery');
    expect(res.excluded).toContainEqual({
      provider: 'v2unknown',
      reason: 'every model of this provider is not directly routable',
    });

    // normalized models entered the routing pool
    const ids = res.models.map((m) => m.id);
    expect(ids).toContain('v2prov/m1');
    expect(ids).toContain('v2prov/m2');
    expect(ids).not.toContain('v1prov/m4'); // retired shape — never enters the pool
    expect(ids).not.toContain('v2unknown/m3');
  });

  it('uses def attachment as an image claim and lets an explicit denial suppress catalog attachment', async () => {
    writeProviderDefs({
      attprov: {
        name: 'Att Provider',
        protocols: ['openai-chat'],
        settings: { baseURL: 'https://att.example.test/v1', apiKey: 'sk-att' },
        models: {
          'def-attach': { attachment: true },
          'def-deny': { attachment: false },
          'def-input': { modalities: { input: ['text'] } },
          'cat-attach': {},
        },
      },
    });
    resetCredentialStoreForTests(resolveDefaultPaths(), async () => 'v1.4.6', undefined, { env: {} });
    catalogRecs = [{
      id: 'attprov',
      name: 'Att Provider',
      custom: true,
      connected: true,
      api: 'https://att.example.test/v1',
      models: [
        { id: 'def-attach' },
        { id: 'def-deny', attachment: true, modalities: { input: ['text', 'image'], output: ['text'] } },
        { id: 'def-input', attachment: true, modalities: { input: ['text', 'image'], output: ['text'] } },
        { id: 'cat-attach', attachment: true },
      ],
    }];

    const res = await buildDirectPool();
    const byId = new Map(res.models.map((m) => [m.id, m]));
    expect(byId.get('attprov/def-attach')?.modalities?.input).toEqual(['text', 'image']);
    expect(byId.get('attprov/def-deny')?.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(byId.get('attprov/def-input')?.modalities?.input).toEqual(['text']);
    expect(byId.get('attprov/cat-attach')?.modalities?.input).toEqual(['text', 'image']);
  });

  it('catalog reasoning:false suppresses a provider def reasoning claim at boot', async () => {
    writeProviderDefs({
      denyprov: {
        name: 'Deny Provider',
        protocols: ['openai-chat'],
        settings: { baseURL: 'https://deny.example.test/v1', apiKey: 'sk-deny' },
        models: {
          'deny-model': { capabilities: { reasoning: true } },
        },
      },
    });
    resetCredentialStoreForTests(resolveDefaultPaths(), async () => 'v1.4.6', undefined, { env: {} });
    catalogRecs = [{
      id: 'denyprov',
      name: 'Deny Provider',
      custom: true,
      connected: true,
      api: 'https://deny.example.test/v1',
      models: [{ id: 'deny-model', reasoning: false }],
    }];

    const res = await buildDirectPool();
    const model = res.models.find((m) => m.id === 'denyprov/deny-model');
    expect(model).toBeDefined();
    expect(model?.supportedReasoningEfforts).toBeUndefined();
  });
});
