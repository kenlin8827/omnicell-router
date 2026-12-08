/**
 * The destructive admin paths and a LIVE run.
 *
 * Both `PUT /models/:id/enabled` and `DELETE /models/:id` act on the FILES and
 * the routable id of a model, so neither may run while an engine is serving it:
 * disabling under a live run orphans an adopted process (the stop button then
 * cannot see it), and deleting under one unlinks weights the process is still
 * reading (EBUSY on Windows; on POSIX the run survives on an unlinked inode
 * while the run record points at a model that no longer exists).
 *
 * The stub engine is the same double `engine-registry.test.ts` uses: a full
 * third engine registered at runtime, so this exercises the real route, the
 * real runner and the real registry without any engine binary.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import {
  registerEngine,
  unregisterEngine,
  writeInstalledEngines,
} from '../../src/local/engines.js';
import { modelsRoot, readInstalledModels } from '../../src/local/model-store.js';
import {
  DEFAULT_RUN_OPTIONS,
  setLocalRunnerDepsForTests,
  startLocalRun,
  stopLocalRun,
} from '../../src/local/runner.js';

const STUB_ID = 'stub-guard-engine';
const TEST_KEY = 'sk-ocr-guard-fixture';
const alivePids = new Set<number>();

/** Where the stub's declared installation asset lands on disk. */
function probeDir(): string {
  return path.join(getOcrHomeDir(), 'stub-probe');
}

function registerStub(): void {
  registerEngine({
    id: STUB_ID,
    name: 'Stub Guard Engine',
    repo: 'example/stub-guard',
    description: 'test double',
    binaryNames: ['stub-guard-server'],
    targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    runtime: {
      placement: 'engine',
      accepts: { ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: false, vision: false },
      serves: ({ modelPath, profile }) => {
        if (!modelPath.endsWith('.stub')) return { serves: false, reason: 'stub only loads .stub files' };
        if (!profile) return { serves: false, needsSetup: true, family: true, reason: 'the stub engine needs its root' };
        return { serves: true, family: true };
      },
      resolveCtx: () => 4096,
      spawnPlan: async (facts) => [{
        key: facts.runId,
        cmd: facts.binary,
        args: ['--root', String((facts.profile as { root: string }).root), '--listen', String(facts.port)],
        cwd: path.dirname(facts.binary),
        aux: false,
      }],
      // Installation assets (ADR-0045 §7): one front-end bundle the engine
      // declares, so the console lists/installs/removes it generically.
      assets: () => [{
        id: 'probe-bundle',
        kind: 'front-end' as const,
        label: 'localModels.assetFrontEnd',
        name: 'probe/server.py',
        ...(fs.existsSync(probeDir())
          ? { installed: { version: 'v1', installDir: probeDir(), managed: true } }
          : {}),
        offered: { version: 'v1', bytes: 1 },
      }],
      installAsset: async (assetId: string) => {
        if (assetId !== 'probe-bundle') {
          return { ok: false as const, code: 'unknown-asset', error: `unknown asset '${assetId}'` };
        }
        fs.mkdirSync(probeDir(), { recursive: true });
        fs.writeFileSync(path.join(probeDir(), 'server.py'), '');
        return { ok: true as const, fetched: true };
      },
      removeAsset: async (assetId: string) => {
        if (assetId !== 'probe-bundle') {
          return { ok: false as const, code: 'unknown-asset', error: `unknown asset '${assetId}'` };
        }
        if (!fs.existsSync(probeDir())) {
          return { ok: false as const, code: 'asset-missing', error: 'probe-bundle is not installed' };
        }
        fs.rmSync(probeDir(), { recursive: true, force: true });
        return { ok: true as const, fetched: false };
      },
      // One catalog family, so the download route's gate is reachable: a general
      // layout (not a shape pack) that still cannot launch without the declared
      // front-end.
      catalog: () => ({
        families: [{
          id: 'stub-family',
          title: 'Stub family',
          by: 'test',
          about: 'test double',
          layout: { kind: 'gguf-inplace' as const },
          models: [{
            id: 'stub-size',
            about: 'test double',
            repo: 'example/stub-weights',
            files: [{ path: 'weights.gguf', size: 4, sha256: '0'.repeat(64) }],
            downloadBytes: 4,
          }, {
            // A requirement this build cannot verify: the gate fails closed
            // into a NOTE — the download click is accepted (2026-12-08), only
            // the launch verdict refuses.
            id: 'stub-unverifiable',
            about: 'test double',
            repo: 'example/stub-unverifiable',
            requires: ['npu'],
            files: [{ path: 'weights.gguf', size: 4, sha256: '1'.repeat(64) }],
            downloadBytes: 4,
          }],
        }],
      }),
      profile: {
        intro: 'localModels.strataProfileIntro',
        groups: [{
          id: 'core',
          label: 'localModels.strataSectionCore',
          fields: [{ key: 'root', label: 'localModels.strataPack', kind: 'text', required: true }],
        }],
        normalize: (raw) => {
          const root = (raw as { root?: unknown } | null)?.root;
          if (typeof root !== 'string' || !root.trim()) return { ok: false, code: 'profile-invalid', error: 'root is required' };
          return { ok: true, profile: { root: root.trim() } };
        },
        paths: (profile) => [(profile as { root: string }).root],
        describe: () => ({ argv: [], features: [] }),
      },
    },
  });
}

let modelId = '';
let app: ReturnType<typeof createServer>['app'];

beforeAll(async () => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'guard-weights.stub');
  fs.writeFileSync(filePath, 'stub');
  const root = path.join(getOcrHomeDir(), 'stub-guard-root');
  fs.mkdirSync(root, { recursive: true });
  modelId = 'local-import/guard-weights.stub';
  fs.writeFileSync(
    path.join(dir, 'installed.json'),
    `${JSON.stringify({
      [modelId]: {
        id: modelId,
        repo: 'local-import',
        filename: 'guard-weights.stub',
        filePath,
        size: fs.statSync(filePath).size,
        downloadedAt: Date.now(),
        profiles: { [STUB_ID]: { root } },
      },
    }, null, 2)}\n`,
  );

  const installDir = path.join(getOcrHomeDir(), 'engines', STUB_ID, 'v0-cpu');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'stub-guard-server.exe'), '');
  writeInstalledEngines({
    [`${STUB_ID}:cpu`]: {
      engine: STUB_ID,
      version: 'v0',
      target: 'cpu',
      installDir,
      binaries: [path.join(installDir, 'stub-guard-server.exe')],
      installedAt: Date.now(),
    },
  });

  alivePids.add(43_210);
  setLocalRunnerDepsForTests({
    spawnImpl: () => ({ pid: 43_210, on() {}, stdout: { on() {} }, stderr: { on() {} } }),
    killTreeImpl: (pid) => alivePids.delete(pid),
    pidAliveImpl: (pid) => alivePids.has(pid),
    healthProbe: async () => true,
    readyTimeoutMs: 5_000,
  });
  registerStub();

  const config = loadConfig();
  config.host = '127.0.0.1';
  config.webAuth = { enabled: false };
  config.apiKeys = [{ id: 'key-guard', name: 'guard fixture', key: TEST_KEY, role: 'user', enabled: true, createdAt: new Date().toISOString() }];
  app = createServer(config, true).app;
});

afterAll(() => {
  setLocalRunnerDepsForTests(null);
  unregisterEngine(STUB_ID);
});

const auth = (): Record<string, string> => ({ authorization: `Bearer ${TEST_KEY}` });

describe('a live run makes the row refuse destruction', () => {
  test('a malformed enable body is refused instead of disabling the model', async () => {
    // `{enabled: "false"}` (a string), `{}`, or a typo used to read as `false`
    // and silently unregister the model's gateway id.
    for (const payload of [{}, { enabled: 'false' }, { enabled: 0 }, { enabled: null }]) {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/admin/local-models/models/${encodeURIComponent(modelId)}/enabled`,
        headers: auth(),
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('invalid-body');
    }
    // Nothing changed: the model is still registered and enabled.
    expect(readInstalledModels()[modelId].enabled).toBeUndefined();
  });

  test('DELETE is refused while the engine serves, and the files survive', async () => {
    const started = await startLocalRun({ modelId, engine: STUB_ID, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const filePath = readInstalledModels()[modelId].filePath;

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/models/${encodeURIComponent(modelId)}`,
      headers: auth(),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('run-live');
    // Nothing was deleted: the row and its weights are exactly where they were.
    expect(readInstalledModels()[modelId]).toBeDefined();
    expect(fs.existsSync(filePath)).toBe(true);

    // The same guard protects the enable/disable switch (the older route).
    const off = await app.inject({
      method: 'PUT',
      url: `/api/admin/local-models/models/${encodeURIComponent(modelId)}/enabled`,
      headers: auth(),
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(409);
    expect(JSON.parse(off.body).code).toBe('run-live');

    stopLocalRun(started.run.id);
  });

  test('once stopped, DELETE succeeds and the row is gone', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/models/${encodeURIComponent(modelId)}`,
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    expect(readInstalledModels()[modelId]).toBeUndefined();
  });
});

describe('a catalog download installs weights only', () => {
  const catalogUrl = (): string => `/api/admin/local-models/engines/${STUB_ID}/catalog`;
  const downloadUrl = `/api/admin/local-models/engines/${STUB_ID}/catalog/download`;

  test('a machine fact annotates but never refuses the click; a missing part stays a note', async () => {
    // Advisory: the front-end is absent, and the catalog says so — but the
    // weights do not need it, so the row keeps its download and gains the jump
    // to the part (`backends/tests/local/engines.test.ts` pins the split).
    fs.rmSync(probeDir(), { recursive: true, force: true });
    const catalog = await app.inject({ method: 'GET', url: catalogUrl(), headers: auth() });
    expect(catalog.statusCode).toBe(200);
    expect(JSON.parse(catalog.body).gates['stub-family']['stub-size'].code).toBe('front-end-required');

    // Installing the part is what clears the note — the same fact the card's
    // asset row reads. A cleared row is simply ABSENT from `gates` (the map
    // carries entries with something to say only).
    fs.mkdirSync(probeDir(), { recursive: true });
    fs.writeFileSync(path.join(probeDir(), 'server.py'), '');
    const cleared = await app.inject({ method: 'GET', url: catalogUrl(), headers: auth() });
    expect(JSON.parse(cleared.body).gates['stub-family']?.['stub-size']).toBeUndefined();

    // Annotated, not refused: a machine fact (a requirement this build cannot
    // verify) rides the `gates` map as a note, and the download click is
    // ACCEPTED — the engine couples to the platform, the weights are
    // engine-agnostic bytes, and only the runtime launch verdict owns
    // compatibility. The stream starts (no 409); the transfer itself fails
    // against a closed port (nothing in this suite may dial the real hub), so
    // no model row is registered.
    const annotated = await app.inject({ method: 'GET', url: catalogUrl(), headers: auth() });
    expect(JSON.parse(annotated.body).gates['stub-family']['stub-unverifiable'].code).toBe('unknown-requirement');
    process.env.HF_ENDPOINT = 'http://127.0.0.1:9';
    try {
      const blocked = await app.inject({
        method: 'POST',
        url: downloadUrl,
        headers: auth(),
        payload: { family: 'stub-family', model: 'stub-unverifiable' },
      });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.body).toContain('"status":"error"');
      expect(Object.values(readInstalledModels()).some((row) => row.repo === 'example/stub-unverifiable')).toBe(false);
    } finally {
      delete process.env.HF_ENDPOINT;
    }
  });
});

describe('an engine build a live run is serving', () => {
  test('DELETE /engines/:id?target= is refused, and the build survives', async () => {
    // The install record names the ABSOLUTE binary path, so deleting the build
    // under a live run leaves a process serving from a directory the console no
    // longer knows (POSIX: an unlinked binary, so no restart; Windows: EBUSY).
    const dir = path.join(getOcrHomeDir(), 'engines', STUB_ID, 'v0-cpu');
    expect(fs.existsSync(dir)).toBe(true);

    // The previous suite deleted the model row; register a fresh one so the
    // launch below is a real run of THIS build.
    const modelDir = modelsRoot();
    const file = path.join(modelDir, 'guard-weights-2.stub');
    fs.writeFileSync(file, 'stub');
    const root = path.join(getOcrHomeDir(), 'stub-guard-root');
    const id = 'local-import/guard-weights-2.stub';
    const state = readInstalledModels();
    state[id] = {
      id,
      repo: 'local-import',
      filename: 'guard-weights-2.stub',
      filePath: file,
      size: 4,
      downloadedAt: Date.now(),
      profiles: { [STUB_ID]: { root } },
    } as never;
    fs.writeFileSync(path.join(modelDir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);

    const run = await startLocalRun({ modelId: id, engine: STUB_ID, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(run.ok).toBe(true);
    if (!run.ok) return;

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/engines/${STUB_ID}?target=cpu`,
      headers: auth(),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('engine-in-use');
    expect(fs.existsSync(path.join(dir, 'stub-guard-server.exe'))).toBe(true);

    stopLocalRun(run.run.id);
    // With nothing serving it, the same call goes through.
    const after = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/engines/${STUB_ID}?target=cpu`,
      headers: auth(),
    });
    expect(after.statusCode).toBe(200);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('installation assets an engine declares', () => {
  async function stubRow(): Promise<{
    assets: {
      id: string;
      offered?: { version: string; bytes?: number };
      installed?: { installDir: string; managed: boolean; version?: string };
    }[];
  }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/local-models/engines',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body).engines.find((row: { id: string }) => row.id === STUB_ID);
  }

  test('the card carries the declared rows, offered until installed', async () => {
    fs.rmSync(probeDir(), { recursive: true, force: true });
    const offered = await stubRow();
    expect(offered.assets.map((asset) => asset.id)).toEqual(['probe-bundle']);
    expect(offered.assets[0]?.offered).toEqual({ version: 'v1', bytes: 1 });
    expect(offered.assets[0]?.installed).toBeUndefined();

    fs.mkdirSync(probeDir(), { recursive: true });
    fs.writeFileSync(path.join(probeDir(), 'server.py'), '');
    const installed = await stubRow();
    expect(installed.assets[0]?.installed?.installDir).toBe(probeDir());
    expect(installed.assets[0]?.installed?.managed).toBe(true);
  });

  test('an install request is refused before any work when it cannot be honoured', async () => {
    // An id the engine never declared: the console echoes ids from the same
    // list, so this is a stale page, not something to pass through.
    const undeclared = await app.inject({
      method: 'POST',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/install`,
      headers: auth(),
      payload: { asset: 'not-declared' },
    });
    expect(undeclared.statusCode).toBe(404);

    const missing = await app.inject({
      method: 'POST',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/install`,
      headers: auth(),
      payload: {},
    });
    expect(missing.statusCode).toBe(400);

    const unknownEngine = await app.inject({
      method: 'POST',
      url: '/api/admin/local-models/engines/no-such-engine/assets/install',
      headers: auth(),
      payload: { asset: 'probe-bundle' },
    });
    expect(unknownEngine.statusCode).toBe(404);

    // An engine that declares no assets answers the capability, not a 404 —
    // the route is right, the engine has nothing to install.
    const noAssets = await app.inject({
      method: 'POST',
      url: '/api/admin/local-models/engines/llamacpp/assets/install',
      headers: auth(),
      payload: { asset: 'front-end' },
    });
    expect(noAssets.statusCode).toBe(400);
  });

  test('a live run refuses removal, and the files survive', async () => {
    // The previous suite uninstalled the engine build; restore it so this run
    // really launches through the stub.
    const dir = path.join(getOcrHomeDir(), 'engines', STUB_ID, 'v0-cpu');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stub-guard-server.exe'), '');
    writeInstalledEngines({
      [`${STUB_ID}:cpu`]: {
        engine: STUB_ID,
        version: 'v0',
        target: 'cpu',
        installDir: dir,
        binaries: [path.join(dir, 'stub-guard-server.exe')],
        installedAt: Date.now(),
      },
    });
    const modelDir = modelsRoot();
    fs.mkdirSync(modelDir, { recursive: true });
    const file = path.join(modelDir, 'guard-assets.stub');
    fs.writeFileSync(file, 'stub');
    const id = 'local-import/guard-assets.stub';
    const state = readInstalledModels();
    state[id] = {
      id,
      repo: 'local-import',
      filename: 'guard-assets.stub',
      filePath: file,
      size: 4,
      downloadedAt: Date.now(),
      profiles: { [STUB_ID]: { root: path.join(getOcrHomeDir(), 'stub-guard-root') } },
    } as never;
    fs.writeFileSync(path.join(modelDir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);

    fs.mkdirSync(probeDir(), { recursive: true });
    fs.writeFileSync(path.join(probeDir(), 'server.py'), '');

    const run = await startLocalRun({ modelId: id, engine: STUB_ID, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(run.ok).toBe(true);
    if (!run.ok) return;

    // The installer clears its destination before extracting, so a reinstall is
    // refused exactly like a removal while the engine still serves.
    const reinstall = await app.inject({
      method: 'POST',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/install`,
      headers: auth(),
      payload: { asset: 'probe-bundle' },
    });
    expect(reinstall.statusCode).toBe(409);
    expect(JSON.parse(reinstall.body).code).toBe('asset-in-use');
    expect(fs.existsSync(path.join(probeDir(), 'server.py'))).toBe(true);

    const live = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/probe-bundle`,
      headers: auth(),
    });
    expect(live.statusCode).toBe(409);
    expect(JSON.parse(live.body).code).toBe('asset-in-use');
    expect(fs.existsSync(path.join(probeDir(), 'server.py'))).toBe(true);

    stopLocalRun(run.run.id);
    const after = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/probe-bundle`,
      headers: auth(),
    });
    expect(after.statusCode).toBe(200);
    expect(fs.existsSync(probeDir())).toBe(false);

    // An id the engine does not declare surfaces the engine's own refusal code
    // instead of a bare message.
    const undeclared = await app.inject({
      method: 'DELETE',
      url: `/api/admin/local-models/engines/${STUB_ID}/assets/not-declared`,
      headers: auth(),
    });
    expect(undeclared.statusCode).toBe(400);
    expect(JSON.parse(undeclared.body).code).toBe('unknown-asset');
  });
});
