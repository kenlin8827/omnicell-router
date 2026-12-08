/**
 * Host-side launchDefaults: last successful Start / tune winner, keyed by
 * engine, stored on the model record (not in an engine profile).
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import {
  registerEngine,
  unregisterEngine,
  writeInstalledEngines,
  type EngineDef,
} from '../../src/local/engines.js';
import {
  LAUNCH_HISTORY_MAX,
  launchDefaultsFor,
  modelsRoot,
  normalizeLaunchDefaults,
  readInstalledModels,
  recordLaunchHistory,
  setLaunchDefaults,
} from '../../src/local/model-store.js';
import {
  DEFAULT_RUN_OPTIONS,
  setLocalRunnerDepsForTests,
  startLocalRun,
  stopLocalRun,
  stopSpawnedLocalRunsSync,
} from '../../src/local/runner.js';

const ENGINE = 'stub-launch-defaults';
const modelId = 'local-import/launch-defaults.stub';
const alivePids = new Set<number>();
let nextPid = 70_000;

function spawnTracked(): { pid: number; on(): void; stdout: { on(): void }; stderr: { on(): void } } {
  nextPid += 1;
  alivePids.add(nextPid);
  const pid = nextPid;
  return { pid, on() {}, stdout: { on() {} }, stderr: { on() {} } };
}

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'launch-defaults.stub');
  fs.writeFileSync(filePath, 'stub');
  fs.writeFileSync(
    path.join(dir, 'installed.json'),
    `${JSON.stringify({
      [modelId]: {
        id: modelId,
        repo: 'local-import',
        filename: 'launch-defaults.stub',
        filePath,
        size: 4,
        downloadedAt: Date.now(),
      },
    }, null, 2)}\n`,
  );

  const engine: EngineDef = {
    id: ENGINE,
    name: 'Stub Launch Defaults',
    repo: 'example/stub',
    description: 'test',
    binaryNames: [`${ENGINE}-server`],
    targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    runtime: {
      placement: 'engine',
      accepts: { ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: false, vision: false },
      serves: ({ modelPath }) => (
        modelPath.endsWith('.stub')
          ? { serves: true, family: true }
          : { serves: false, reason: 'stub only' }
      ),
      resolveCtx: ({ requested }) => (requested > 0 ? requested : 4096),
      spawnPlan: async (facts) => [{
        key: facts.runId,
        cmd: facts.binary,
        args: ['--listen', String(facts.port)],
        cwd: path.dirname(facts.binary),
        aux: false,
      }],
    },
  };
  registerEngine(engine);

  const installDir = path.join(getOcrHomeDir(), 'engines', ENGINE, 'v0-cpu');
  fs.mkdirSync(installDir, { recursive: true });
  const binary = path.join(installDir, `${ENGINE}-server.exe`);
  fs.writeFileSync(binary, '');
  writeInstalledEngines({
    [`${ENGINE}:cpu`]: {
      engine: ENGINE,
      version: 'v0',
      target: 'cpu',
      installDir,
      binaries: [binary],
      installedAt: Date.now(),
    },
  });

  setLocalRunnerDepsForTests({
    spawnImpl: spawnTracked,
    killTreeImpl: (pid) => alivePids.delete(pid),
    pidAliveImpl: (pid) => alivePids.has(pid),
    processCommandLineImpl: () => `${ENGINE}-server`,
    healthProbe: async () => true,
  });
});

afterAll(() => {
  stopSpawnedLocalRunsSync();
  setLocalRunnerDepsForTests(null);
  unregisterEngine(ENGINE);
});

describe('launchDefaults', () => {
  test('normalize clamps and fills defaults', () => {
    expect(normalizeLaunchDefaults(null)).toBeNull();
    expect(normalizeLaunchDefaults({ ctx: 8192.9, ngl: -2, headroom: false, extraArgs: ['a', 1, 'b'] })).toEqual({
      ctx: 8192,
      ngl: -1,
      flashAttn: true,
      kvCacheQ8: true,
      reasoning: false,
      autoRestart: true,
      headroom: false,
      threads: 0,
      extraArgs: ['a', 'b'],
    });
  });

  test('setLaunchDefaults round-trips and clears', () => {
    const saved = setLaunchDefaults(modelId, ENGINE, { ctx: 16384, headroom: false, ngl: 20 });
    expect(saved.ok).toBe(true);
    const row = readInstalledModels()[modelId]!;
    expect(launchDefaultsFor(row, ENGINE)?.ctx).toBe(16384);
    expect(launchDefaultsFor(row, ENGINE)?.headroom).toBe(false);
    expect(launchDefaultsFor(row, ENGINE)?.ngl).toBe(20);

    const cleared = setLaunchDefaults(modelId, ENGINE, null);
    expect(cleared.ok).toBe(true);
    expect(launchDefaultsFor(readInstalledModels()[modelId]!, ENGINE)).toBeUndefined();
  });

  test('startLocalRun remembers submitted form by default', async () => {
    const started = await startLocalRun({
      modelId,
      engine: ENGINE,
      options: { ...DEFAULT_RUN_OPTIONS, ctx: 8192, headroom: false, flashAttn: false },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const remembered = launchDefaultsFor(readInstalledModels()[modelId]!, ENGINE);
    expect(remembered?.ctx).toBe(8192);
    expect(remembered?.headroom).toBe(false);
    expect(remembered?.flashAttn).toBe(false);
    stopLocalRun(started.run.id);
  });

  test('startLocalRun skips memory when rememberDefaults is false', async () => {
    setLaunchDefaults(modelId, ENGINE, null);
    const started = await startLocalRun({
      modelId,
      engine: ENGINE,
      options: { ...DEFAULT_RUN_OPTIONS, ctx: 2048, headroom: true },
      rememberDefaults: false,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(launchDefaultsFor(readInstalledModels()[modelId]!, ENGINE)).toBeUndefined();
    stopLocalRun(started.run.id);
  });

  test('recordLaunchHistory keeps an LRU list capped at 100, newest first', () => {
    const before = readInstalledModels()[modelId]!.launchHistory ?? [];
    const res = recordLaunchHistory(modelId, ENGINE, 'cpu', { ctx: 4096, headroom: false });
    expect(res.ok).toBe(true);
    const after = readInstalledModels()[modelId]!.launchHistory!;
    expect(after.length).toBe(before.length + 1);
    expect(after[0]).toMatchObject({ engine: ENGINE, target: 'cpu', ctx: 4096, headroom: false });

    // An identical re-launch touches the entry to the front instead of duplicating it.
    const count = after.length;
    const again = recordLaunchHistory(modelId, ENGINE, 'cpu', { ctx: 4096, headroom: false });
    expect(again.ok).toBe(true);
    const deduped = readInstalledModels()[modelId]!.launchHistory!;
    expect(deduped.length).toBe(count);
    expect(deduped[0]!.at).toBeGreaterThanOrEqual(after[0]!.at);

    // A differing form for the same engine+target is a NEW entry, not a replace.
    const variant = recordLaunchHistory(modelId, ENGINE, 'cpu', { ctx: 8192 });
    expect(variant.ok).toBe(true);
    expect(readInstalledModels()[modelId]!.launchHistory!.length).toBe(count + 1);

    // LRU eviction: stuffing past the cap drops the least recently used tail.
    for (let i = 0; i < LAUNCH_HISTORY_MAX + 10; i++) {
      recordLaunchHistory(modelId, ENGINE, 'cpu', { ctx: 100_000 + i, threads: 1 });
    }
    const capped = readInstalledModels()[modelId]!.launchHistory!;
    expect(capped.length).toBe(LAUNCH_HISTORY_MAX);
    expect(capped.some((e) => e.ctx === 4096 && e.threads === 0)).toBe(false); // evicted
    expect(capped[0]!.ctx).toBe(100_000 + LAUNCH_HISTORY_MAX + 9); // newest survives
  });

  test('startLocalRun records a history entry (even as a tune candidate)', async () => {
    const before = readInstalledModels()[modelId]!.launchHistory?.length ?? 0;
    const started = await startLocalRun({
      modelId,
      engine: ENGINE,
      options: { ...DEFAULT_RUN_OPTIONS, ctx: 7777, threads: 4 },
      rememberDefaults: false,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const history = readInstalledModels()[modelId]!.launchHistory!;
    // The list was already at the cap from the eviction test above — a new
    // entry evicts the LRU tail, so the length stays at LAUNCH_HISTORY_MAX.
    expect(history.length).toBe(LAUNCH_HISTORY_MAX);
    expect(history[0]).toMatchObject({ engine: ENGINE, ctx: 7777, threads: 4 });
    stopLocalRun(started.run.id);
  });
});
