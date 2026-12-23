import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../../src/config/index.js';
import { resetEnvPathsForTests } from '../../src/config/env.js';
import { writeProviderDefs } from '../../src/opencode/provider-defs.js';
import { resetCredentialStoreForTests } from '../../src/opencode/credentials/factory.js';

/**
 * Live model pull is WIRE-AWARE, not OpenAI-only.
 *
 * The pull used to send one request shape — `GET {base}/models` with
 * `Authorization: Bearer` — at every provider. That is only true for the
 * OpenAI-compatible wires: Anthropic needs `x-api-key` + `anthropic-version`
 * (and a `/v1/models` mount), Gemini needs `x-goog-api-key` and answers
 * `{models:[…]}` instead of `{data:[…]}`. Operator-declared headers (a relay's
 * own key header) must also reach the request.
 *
 * Everything is hermetic: the catalog source is an empty loopback mock, and
 * every upstream is a loopback mock that REFUSES the wrong credential carrier.
 */
describe('live model pull — wire-aware auth, headers, shapes and diagnostics', () => {
  let tmpDir: string;
  let catalogServer: ReturnType<typeof Bun.serve>;
  let anthropicServer: ReturnType<typeof Bun.serve>;
  let googleServer: ReturnType<typeof Bun.serve>;
  let relayServer: ReturnType<typeof Bun.serve>;
  let unauthorizedServer: ReturnType<typeof Bun.serve>;
  let anthropicRequests: { path: string; headers: Headers }[];
  let oldConfigHome: string | undefined;
  let oldDataHome: string | undefined;
  let oldCacheHome: string | undefined;
  let oldOcrHome: string | undefined;
  let oldCatalogPath: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-live-pull-auth-'));
    oldConfigHome = process.env.XDG_CONFIG_HOME;
    oldDataHome = process.env.XDG_DATA_HOME;
    oldCacheHome = process.env.XDG_CACHE_HOME;
    oldOcrHome = process.env.OCR_HOME;
    oldCatalogPath = process.env.OCR_CATALOG_PATH;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    process.env.XDG_CACHE_HOME = path.join(tmpDir, 'cache');
    process.env.OCR_HOME = path.join(tmpDir, 'home');
    resetEnvPathsForTests();
    const envDir = path.join(tmpDir, 'home', 'envs', 'itest');
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(path.join(envDir, 'config.yaml'), 'port: 3000\nhost: 127.0.0.1\napiKeys: []\nmodels: []\n');
    fs.writeFileSync(path.join(envDir, 'env.json'), JSON.stringify({ name: 'itest', type: 'regular', createdAt: new Date().toISOString(), schemaVersion: 1 }));
    process.env.OCR_CATALOG_PATH = path.join(tmpDir, 'catalog-live-pull.json');

    // Empty catalog: every lane below is a NON-builtin (custom) provider, so
    // the live /models pass is the only source — a catalog fallback cannot
    // mask a broken live request.
    catalogServer = Bun.serve({ port: 0, fetch: () => Response.json({}) });

    // Anthropic Messages wire: bare host base must resolve to /v1/models,
    // authenticate with x-api-key + anthropic-version, and paginate on has_more.
    anthropicRequests = [];
    anthropicServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        const u = new URL(req.url);
        anthropicRequests.push({ path: `${u.pathname}${u.search}`, headers: req.headers });
        if (u.pathname !== '/v1/models') return new Response('not found', { status: 404 });
        if (req.headers.get('x-api-key') !== 'sk-ant' || req.headers.get('anthropic-version') !== '2023-06-01') {
          return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, { status: 401 });
        }
        if (u.searchParams.get('after_id') === 'claude-x') {
          return Response.json({ data: [{ id: 'claude-y', display_name: 'Claude Y' }], has_more: false });
        }
        return Response.json({ data: [{ id: 'claude-x', display_name: 'Claude X' }], has_more: true, last_id: 'claude-x' });
      },
    });

    // Gemini wire: x-goog-api-key, `{models:[…]}` with `models/` names, pageToken.
    googleServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        const u = new URL(req.url);
        if (u.pathname !== '/v1beta/models') return new Response('not found', { status: 404 });
        if (req.headers.get('x-goog-api-key') !== 'g-key') {
          return Response.json({ error: { code: 401, message: 'bad key' } }, { status: 401 });
        }
        if (u.searchParams.get('pageToken') === 'p2') {
          return Response.json({ models: [{ name: 'models/gemini-b', displayName: 'Gemini B' }] });
        }
        return Response.json({ models: [{ name: 'models/gemini-a', displayName: 'Gemini A' }], nextPageToken: 'p2' });
      },
    });

    // OpenAI-compatible relay that ALSO requires its own key header (operator-
    // declared def headers must survive into the pull request).
    relayServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        const u = new URL(req.url);
        if (u.pathname !== '/v1/models') return new Response('not found', { status: 404 });
        if (req.headers.get('authorization') !== 'Bearer relay-key' || req.headers.get('x-relay-key') !== 'relay-token') {
          return Response.json({ error: { message: 'missing relay credential' } }, { status: 401 });
        }
        return Response.json({ data: [{ id: 'relay-model' }] });
      },
    });

    unauthorizedServer = Bun.serve({
      port: 0,
      fetch: () => Response.json({ error: { message: 'bad credentials' } }, { status: 401 }),
    });

    writeProviderDefs({
      'anth-lane': { protocols: ['anthropic-messages'], settings: { baseURL: `http://127.0.0.1:${anthropicServer.port}`, apiKey: 'sk-ant' } },
      'gem-lane': { protocols: ['google-gemini'], settings: { baseURL: `http://127.0.0.1:${googleServer.port}/v1beta`, apiKey: 'g-key' } },
      'relay-lane': {
        protocols: ['openai-chat'],
        settings: { baseURL: `http://127.0.0.1:${relayServer.port}/v1`, apiKey: 'relay-key' },
        headers: { 'X-Relay-Key': 'relay-token' },
      },
      'bad-lane': { protocols: ['openai-chat'], settings: { baseURL: `http://127.0.0.1:${unauthorizedServer.port}/v1`, apiKey: 'wrong-key' } },
    });

    saveConfig({
      catalog: {
        sources: [{ id: 'models-dev', type: 'provider-catalog', url: `http://127.0.0.1:${catalogServer.port}/api.json`, enabled: true, priority: 10 }],
        autoPullModels: true,
        // Only the sweep parity case is opted in.
        autoPullPatterns: { 'anth-lane': 'claude-*' },
      },
    });
    await bootRepo();
  });

  afterEach(() => {
    catalogServer?.stop(true);
    anthropicServer?.stop(true);
    googleServer?.stop(true);
    relayServer?.stop(true);
    unauthorizedServer?.stop(true);
    resetCredentialStoreForTests();
    if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfigHome;
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldDataHome;
    if (oldCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCacheHome;
    if (oldOcrHome === undefined) delete process.env.OCR_HOME;
    else process.env.OCR_HOME = oldOcrHome;
    if (oldCatalogPath === undefined) delete process.env.OCR_CATALOG_PATH;
    else process.env.OCR_CATALOG_PATH = oldCatalogPath;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  async function bootRepo() {
    const { catalogRepository } = await import('../../src/opencode/catalog/repository.js');
    const { loadConfig } = await import('../../src/config/index.js');
    catalogRepository.resetForTests();
    catalogRepository.applyConfig(loadConfig().catalog);
    await catalogRepository.start();
  }

  it('anthropic wire: x-api-key + /v1/models + display_name + has_more pagination', async () => {
    const { pullLiveModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
    const res = await pullLiveModels('anth-lane', {});
    expect(res.httpStatus).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', success: true, live: true, pulled: 2 });
    const defs = getProviderModelDefs('anth-lane') ?? {};
    expect(Object.keys(defs).sort()).toEqual(['claude-x', 'claude-y']);
    expect((defs['claude-x'] as any).name).toBe('Claude X');
    // pagination actually followed last_id
    expect(anthropicRequests.map((r) => r.path)).toEqual(['/v1/models?limit=1000', '/v1/models?limit=1000&after_id=claude-x']);
    // every request carried the Anthropic carrier, never Bearer
    for (const r of anthropicRequests) {
      expect(r.headers.get('x-api-key')).toBe('sk-ant');
      expect(r.headers.get('authorization')).toBeNull();
    }
  });

  it('gemini wire: x-goog-api-key + {models} shape + pageToken pagination', async () => {
    const { pullLiveModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
    const res = await pullLiveModels('gem-lane', {});
    expect(res.httpStatus).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', success: true, live: true, pulled: 2 });
    const defs = getProviderModelDefs('gem-lane') ?? {};
    // `models/` prefix stripped — the def id is what the executor addresses
    expect(Object.keys(defs).sort()).toEqual(['gemini-a', 'gemini-b']);
    expect((defs['gemini-a'] as any).name).toBe('Gemini A');
  });

  it('operator-declared def headers reach the pull request', async () => {
    const { pullLiveModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
    const res = await pullLiveModels('relay-lane', {});
    expect(res.httpStatus).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', success: true, pulled: 1 });
    expect(Object.keys(getProviderModelDefs('relay-lane') ?? {})).toEqual(['relay-model']);
  });

  it('connect-time fill reports the real failure, not a generic sentence', async () => {
    const { ensureConnectedProviderBook } = await import('../../src/opencode/catalog/auto-pull.js');
    const fill = await ensureConnectedProviderBook('bad-lane');
    expect(fill.pulled).toBe(0);
    expect(fill.fillError).toBeTruthy();
    // The operator needs the status to know whether this is a key problem.
    expect(fill.fillError).toContain('401');
  });

  it('periodic sweep uses the SAME wire-aware request as a manual pull', async () => {
    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
    const entries = await autoPullProviderModels();
    const entry = entries.find((e) => e.providerId === 'anth-lane');
    expect(entry).toMatchObject({ providerId: 'anth-lane', mode: 'live', pulled: 2 });
    expect(Object.keys(getProviderModelDefs('anth-lane') ?? {}).sort()).toEqual(['claude-x', 'claude-y']);
  });
});
