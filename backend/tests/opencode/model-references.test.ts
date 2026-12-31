import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import type { RouterConfig } from '../../src/config/types.js';
import { upsertProviderDef } from '../../src/opencode/user-config.js';
import { findModelReferences } from '../../src/opencode/model-references.js';
import { createServer } from '../../src/server.js';

/**
 * Config-reference scan behind the model delete confirmation
 * (GET /api/admin/providers/:id/models/:modelId/references).
 *
 * The scan is ADVISORY — it never gates a delete — so the tests pin which
 * carriers count (manual tier rules, combos, API-key access entries, judge,
 * default models) and that dormant/alias carriers do not.
 */

const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

const configWith = (overrides: Partial<RouterConfig>): RouterConfig => ({ ...loadConfig(), ...overrides });

describe('findModelReferences', () => {
  const id = 'acme/gpt-4o';

  it('reports manual tier rules that match the id, skipping auto rungs and non-matches', () => {
    const cfg = configWith({
      tiers: {
        lite: { membershipMode: 'manual', members: [{ pattern: 'acme/gpt-4o' }] },
        plus: { membershipMode: 'auto', members: [{ pattern: 'acme/gpt-4*' }] },
        pro: { membershipMode: 'manual', members: [{ pattern: 'other/*' }, { pattern: 'gpt-4o' }] },
      },
      combos: [],
      apiKeys: [],
    });
    expect(findModelReferences(cfg, id)).toEqual([
      { kind: 'tier', tier: 'lite', pattern: 'acme/gpt-4o' },
      { kind: 'tier', tier: 'pro', pattern: 'gpt-4o' },
    ]);
  });

  it('follows a tier combo:<id> ref into the combo members', () => {
    const cfg = configWith({
      tiers: {
        lite: { membershipMode: 'manual', members: [{ pattern: 'combo:fast' }] },
      },
      combos: [{ id: 'fast', models: [id] }, { id: 'slow', models: ['other/opus'] }],
      apiKeys: [],
    });
    expect(findModelReferences(cfg, id)).toEqual([
      { kind: 'tier', tier: 'lite', pattern: 'combo:fast' },
      { kind: 'combo', comboId: 'fast' },
    ]);
  });

  it('reports combo members in both string and object form', () => {
    const cfg = configWith({
      tiers: {},
      combos: [
        { id: 'a', models: [id, 'other/x'] },
        { id: 'b', models: [{ id, weight: 2 }] },
        { id: 'c', models: ['other/x'] },
      ],
      apiKeys: [],
    });
    expect(findModelReferences(cfg, id)).toEqual([
      { kind: 'combo', comboId: 'a' },
      { kind: 'combo', comboId: 'b' },
    ]);
  });

  it('reports API keys whose access entries name or wildcard-match the id, not tier aliases', () => {
    const cfg = configWith({
      tiers: {},
      combos: [],
      apiKeys: [
        { id: 'k-exact', name: 'Exact', key: 'k1', enabled: true, createdAt: '', modelAccess: { mode: 'allow', models: [id] } },
        { id: 'k-wild', name: '', key: 'k2', enabled: true, createdAt: '', modelAccess: { mode: 'deny', models: ['acme/*'] } },
        { id: 'k-tier', name: 'Tier', key: 'k3', enabled: true, createdAt: '', modelAccess: { mode: 'deny', models: ['lite'] } },
        { id: 'k-other', name: 'Other', key: 'k4', enabled: true, createdAt: '', modelAccess: { mode: 'allow', models: ['acme/gpt-4o-mini'] } },
      ],
    });
    expect(findModelReferences(cfg, id)).toEqual([
      { kind: 'apiKey', keyId: 'k-exact', keyName: 'Exact', mode: 'allow' },
      { kind: 'apiKey', keyId: 'k-wild', keyName: '', mode: 'deny' },
    ]);
  });

  it('reports the judge, translation default and System One default on an exact id', () => {
    const cfg = configWith({
      tiers: {},
      combos: [],
      apiKeys: [],
      judge: { enabled: true, model: id },
      defaultModels: { translation: id },
      systemone: { defaultModel: id },
    });
    expect(findModelReferences(cfg, id)).toEqual([
      { kind: 'judge' },
      { kind: 'defaultModel', field: 'translation' },
      { kind: 'systemone' },
    ]);
    expect(
      findModelReferences(
        configWith({ tiers: {}, combos: [], apiKeys: [], judge: { enabled: true, model: 'lite' } }),
        id
      )
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// route: GET /api/admin/providers/:id/models/:modelId/references
// ---------------------------------------------------------------------------

let tmpDir = '';
let oldOcrHome: string | undefined;
let oldCfg: string | undefined;
let oldData: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-model-refs-'));
  oldOcrHome = process.env.OCR_HOME;
  oldCfg = process.env.XDG_CONFIG_HOME;
  oldData = process.env.XDG_DATA_HOME;
  process.env.OCR_HOME = path.join(tmpDir, 'home');
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
  process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
  // Empty reference carriers for every case; the one test that seeds refs
  // writes its own (config.yaml resolves under the runner's per-file sandbox).
  saveConfig({ tiers: {}, combos: [], apiKeys: [] });
});

afterEach(() => {
  if (oldOcrHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = oldOcrHome;
  if (oldCfg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldCfg;
  if (oldData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldData;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const seedDefs = () =>
  upsertProviderDef({
    id: 'acme',
    name: 'Acme',
    protocols: ['openai-chat'],
    baseURL: 'https://upstream.example/v1',
    models: { 'gpt-4o': { name: 'GPT-4o' } },
  });

describe('GET /api/admin/providers/:id/models/:modelId/references', () => {
  it('404s for an unknown provider or model', async () => {
    seedDefs();
    const noProvider = await app.inject({ method: 'GET', url: '/api/admin/providers/nope/models/gpt-4o/references' });
    expect(noProvider.statusCode).toBe(404);
    const noModel = await app.inject({ method: 'GET', url: '/api/admin/providers/acme/models/missing/references' });
    expect(noModel.statusCode).toBe(404);
  });

  it('returns the config references for the composed provider/model id', async () => {
    seedDefs();
    saveConfig({
      combos: [{ id: 'fast', models: ['acme/gpt-4o'] }],
      tiers: { lite: { membershipMode: 'manual', members: [{ pattern: 'acme/gpt-4*' }] } },
    });
    const res = await app.inject({ method: 'GET', url: '/api/admin/providers/acme/models/gpt-4o/references' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      model: 'acme/gpt-4o',
      references: [
        { kind: 'tier', tier: 'lite', pattern: 'acme/gpt-4*' },
        { kind: 'combo', comboId: 'fast' },
      ],
    });
  });
});
