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
      legs: async (facts) => [{
        key: facts.runId,
        cmd: facts.binary,
        args: ['--root', String((facts.profile as { root: string }).root), '--listen', String(facts.port)],
        cwd: path.dirname(facts.binary),
        aux: false,
      }],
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
