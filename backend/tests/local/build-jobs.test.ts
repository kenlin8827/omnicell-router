/**
 * The build supervisor with a faked process layer (ADR-0045 §9): a build
 * spawns the engine's OWN tooling (never a gateway-invented command line),
 * streams its output into the job's log ring, refuses a concurrent duplicate
 * (two pack processes on one output directory would interleave writes), and a
 * finished build rescans the model so the verdict flips with no restart.
 *
 * The vehicle is Strata's dedicated ready-pack layout: its weights arrive as
 * role files, so the one artefact the engine still derives is the MTP draft
 * layer (the retired generic-GGUF packing routes are gone — a file no catalog
 * family pins is refused before any plan exists).
 */
import '../helpers/sandbox-home.js';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { writeInstalledEngines } from '../../src/local/engines.js';
import { modelsRoot, readInstalledModels, listInstalledModels } from '../../src/local/model-store.js';
import {
  buildLogs,
  getBuildJob,
  listBuildJobs,
  prepareAfterDownload,
  setBuildJobDepsForTests,
  startBuildJob,
} from '../../src/local/build-jobs.js';
import type { EngineCatalog, LocalRunChildLike } from '../../src/local/engine-runtime.js';
import { writeLocalModelSettings } from '../../src/local/settings.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { buildGguf } from '../helpers/gguf-builder.js';

type StrataFixture = import('../../../plugins/strata-engine/tests/strata-fixture.js').StrataFixture;
let setStrataCatalogForTests: typeof import('../../../plugins/strata-engine/src/helpers.js').setStrataCatalogForTests = () => {};
let makeStrataWorkspace: typeof import('../../../plugins/strata-engine/tests/strata-fixture.js').makeStrataWorkspace;

const fixtures: StrataFixture[] = [];
let spawnCalls: { cmd: string; args: string[] }[] = [];
let spawnEnvs: (Record<string, string | undefined> | undefined)[] = [];
let exitListeners: ((code: number | null) => void)[] = [];
let exitCode: number | null | 'never' = 0;
/** Simulates the workspace tooling: runs at spawn time. */
let onSpawn: ((args: string[]) => void) | null = null;

function fakeSpawn(cmd: string, args: string[], opts?: Record<string, unknown>): LocalRunChildLike {
  spawnCalls.push({ cmd, args });
  spawnEnvs.push((opts?.env ?? undefined) as Record<string, string | undefined> | undefined);
  onSpawn?.(args);
  return {
    pid: 43211,
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event !== 'exit') return;
      const exit = listener as (code: number | null) => void;
      if (exitCode === 'never') exitListeners.push(exit);
      else queueMicrotask(() => exit(exitCode));
    },
    stdout: { on() {} },
    stderr: { on() {} },
  };
}

function resetSpawn(code: number | null | 'never', write?: (args: string[]) => void): void {
  spawnCalls = [];
  spawnEnvs = [];
  exitListeners = [];
  exitCode = code;
  onSpawn = write ?? null;
  setBuildJobDepsForTests({ spawnImpl: fakeSpawn });
}

/**
 * A ready-pack family pinning the fixture's own anchor: the roles a local
 * install of a dedicated-pack family carries. Without it the policy gate
 * refuses the fixture file before any layout or build plan exists.
 */
function readyCatalogFor(modelPath: string): EngineCatalog {
  const fileName = path.basename(modelPath);
  const files = [
    { path: fileName, size: 1, sha256: 'a'.repeat(64), role: 'dense' },
    { path: 'ple-fp8.gguf', size: 1, sha256: 'a'.repeat(64), role: 'ple' },
    { path: 'pack/index.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/dense.bin', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/native_experts.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/tokenizer/tokenizer.json', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
  ];
  return {
    families: [{
      id: 'fixture-ready',
      title: 'Fixture ready pack',
      by: 'vendor',
      about: '',
      layout: { kind: 'ready-pack', roles: ['pack', 'dense', 'ple'] },
      models: [{
        id: 'fixture',
        about: '',
        repo: 'vendor/fixture',
        revision: 'a'.repeat(40),
        files,
        downloadBytes: files.length,
      }],
    }],
  };
}

function workspace(modelDir: string): StrataFixture {
  const fixture = makeStrataWorkspace({ modelDir });
  fixtures.push(fixture);
  setStrataCatalogForTests(readyCatalogFor(fixture.modelPath));
  return fixture;
}

function seedStrataInstall(): void {
  const installDir = path.join(getOcrHomeDir(), 'engines', 'strata', 'e1-cuda12');
  fs.mkdirSync(installDir, { recursive: true });
  const exe = path.join(installDir, 'strata.exe');
  fs.writeFileSync(exe, '');
  writeInstalledEngines({
    'strata:cuda12': { engine: 'strata', version: 'e1', target: 'cuda12', installDir, binaries: [exe], installedAt: Date.now() },
  });
}

/** Seed the registry row for the fixture's ready-pack anchor. The header is
 *  what a download would have recorded; the engine's catalog pin is what
 *  decides the layout. */
function seedModel(ws: StrataFixture): string {
  fs.writeFileSync(
    ws.modelPath,
    buildGguf([
      { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
      { key: 'qwen3moe.block_count', type: 'uint32', value: 48 },
      { key: 'qwen3moe.expert_count', type: 'uint32', value: 512 },
      { key: 'qwen3moe.context_length', type: 'uint32', value: 32768 },
    ])
  );
  const id = `local-import/${path.basename(path.dirname(ws.modelPath))}/${path.basename(ws.modelPath)}`;
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'installed.json'),
    `${JSON.stringify({
      [id]: {
        id,
        repo: 'local-import',
        filename: path.basename(ws.modelPath),
        filePath: ws.modelPath,
        size: fs.statSync(ws.modelPath).size,
        downloadedAt: Date.now(),
      },
    }, null, 2)}\n`
  );
  return id;
}

/** The vendor's MTP chain ships beside the front-end; a bundle without it can
 *  run the model but cannot derive the draft layer. */
function seedDraftTools(ws: StrataFixture): void {
  for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
    fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
  }
}

function removeDraftLayer(ws: StrataFixture): void {
  fs.rmSync(path.join(ws.mtp, 'experts.bin'), { force: true });
}

/** The pack step leaves the packed GGUF; the rt step leaves the runtime
 *  directory `--mtp` takes. */
function writeDraftLayer(args: string[]): void {
  const tool = path.basename(args[0]);
  if (tool === 'mtp_pack.py') fs.writeFileSync(args[args.indexOf('--out') + 1], '');
  if (tool === 'mtp_rt.py') {
    const out = args[args.indexOf('--out') + 1];
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'experts.bin'), '');
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterAll(() => {
  setBuildJobDepsForTests(null);
  for (const fixture of fixtures.splice(0)) fs.rmSync(fixture.root, { recursive: true, force: true });
});

afterEach(() => {
  setStrataCatalogForTests(undefined);
});

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  if (!strataPluginAvailable()) return;
  ({ setStrataCatalogForTests } = await import('../../../plugins/strata-engine/src/helpers.js'));
  ({ makeStrataWorkspace } = await import('../../../plugins/strata-engine/tests/strata-fixture.js'));
});
afterAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
});

describe.skipIf(!strataPluginAvailable())('build jobs', () => {
  test('a build runs the workspace tooling in order and the finish clears `preparable`', async () => {
    const ws = workspace('abl-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();
    // The pack is complete, so the model already serves; only the draft layer
    // is missing, reported as work the engine can do.
    const before = readInstalledModels()[modelId].meta?.engines?.strata;
    expect(before?.serves).toBe(true);
    expect(before?.preparable).toBe(true);

    resetSpawn(0, writeDraftLayer);

    const started = await startBuildJob({ modelId, engine: 'strata' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(() => getBuildJob(started.job.id)?.status === 'done');

    // The argv is the workspace's own, resolved by the engine — one step per
    // process, no port.
    expect(spawnCalls).toHaveLength(3);
    expect(spawnCalls[0].cmd).toBe(ws.python);
    expect(spawnCalls[0].args).toEqual([
      path.join(ws.workspace, 'tools', 'mtp_fetch.py'),
      'fetch',
      '--out',
      path.join(ws.dataRoot, 'mtp'),
    ]);
    expect(spawnCalls.map((call) => path.basename(call.args[0]))).toEqual(['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']);
    expect(buildLogs(started.job.id).some((line) => line.stream === 'gateway' && line.text.includes('process started'))).toBe(true);

    // The rescan is what makes the console's next poll drop the offer — no
    // restart, no profile edit.
    const after = readInstalledModels()[modelId].meta?.engines?.strata;
    expect(after?.serves).toBe(true);
    expect(after?.preparable).toBeUndefined();
  });

  test('a second build for the same model and engine is refused while one runs', async () => {
    const ws = workspace('dup-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    resetSpawn('never');

    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('build-active');
  });

  test('two SIMULTANEOUS starts cannot both spawn a process', async () => {
    // The guard used to be read, then the engine was ASKED for its spawn plan (async),
    // then the job was registered — so two requests that arrived together both
    // passed the check and both launched a tool into one output directory.
    const ws = workspace('race-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    resetSpawn('never');

    const [a, b] = await Promise.all([
      startBuildJob({ modelId, engine: 'strata' }),
      startBuildJob({ modelId, engine: 'strata' }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    // Exactly one process, and the refused call left no phantom job.
    expect(spawnCalls).toHaveLength(1);
  });

  test('a plan with nothing left to do leaves no job behind', async () => {
    const ws = workspace('complete-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    // The fixture's default layout is complete: the pack is on disk AND the
    // draft layer is too, so every step's completion test answers true.
    resetSpawn(0, () => {
      throw new Error('nothing should spawn');
    });

    const refused = await startBuildJob({ modelId, engine: 'strata' });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe('nothing-to-do');
    expect(refused.error).toContain('already complete');
    // Nothing to poll: the placeholder job was removed, so no GET can find a
    // 'building' row with no steps — and the model is not locked out.
    expect(listBuildJobs().some((job) => job.modelId === modelId)).toBe(false);
    expect(spawnCalls).toHaveLength(0);

    // The layer goes missing behind the gateway's back; the same model builds.
    removeDraftLayer(ws);
    resetSpawn(0, writeDraftLayer);
    const started = await startBuildJob({ modelId, engine: 'strata' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(() => getBuildJob(started.job.id)?.status === 'done');
  });

  test('a failed step marks the job failed with the exit code', async () => {
    const ws = workspace('fail-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    resetSpawn(1);

    const started = await startBuildJob({ modelId, engine: 'strata' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(() => getBuildJob(started.job.id)?.status === 'failed');
    expect(getBuildJob(started.job.id)?.error).toContain('exited (code 1)');
  });

  test('a FAILED build can be retried by hand (the auto-prepare path)', async () => {
    // The gateway starts the prepare step itself after a download, so a failure
    // THERE must not strand the model: the failed job releases the
    // one-active-build slot, and the verdict still offers the work.
    const ws = workspace('retry-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);

    resetSpawn(1);
    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await waitFor(() => getBuildJob(first.job.id)?.status === 'failed');

    // Still offered — the tooling is there, the artefact still is not.
    listInstalledModels();
    const still = readInstalledModels()[modelId].meta?.engines?.strata;
    expect(still?.serves).toBe(true);
    expect(still?.preparable).toBe(true);

    // The slot is free, and the retry can finish.
    resetSpawn(0, writeDraftLayer);
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    await waitFor(() => getBuildJob(second.job.id)?.status === 'done');
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBeUndefined();
  });

  test('a build for an engine without a build capability is refused by name', async () => {
    const ws = workspace('nobuild-IQ2_XS');
    const modelId = seedModel(ws);
    const result = await startBuildJob({ modelId, engine: 'llamacpp' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('engine-cannot-build');
  });

  test('only the unfinished steps run (a restart resumes mid-chain)', async () => {
    // The vendor's own rule: "nothing that is already prepared is done again".
    // Every step carries its completion test, so a lost runtime directory
    // beside kept tensors reruns ONE process, not the whole chain.
    const ws = workspace('skip-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    const scripts: string[] = [];
    resetSpawn(0, (args) => {
      scripts.push(path.basename(args[0]));
      writeDraftLayer(args);
    });

    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await waitFor(() => getBuildJob(first.job.id)?.status === 'done');
    expect(scripts).toEqual(['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']);

    // The runtime layer is lost but the packed tensors are still on disk: the
    // fetch and pack steps are satisfied, so only the runtime step reruns.
    removeDraftLayer(ws);
    scripts.length = 0;
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    await waitFor(() => getBuildJob(second.job.id)?.status === 'done');
    expect(scripts).toEqual(['mtp_rt.py']);

    // With every artefact back, a third start says so instead of spawning a
    // process that would write nothing.
    scripts.length = 0;
    const spawnedBefore = spawnCalls.length;
    const third = await startBuildJob({ modelId, engine: 'strata' });
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.code).toBe('nothing-to-do');
    expect(scripts).toEqual([]);
    expect(spawnCalls).toHaveLength(spawnedBefore);
  });
});

/**
 * The download → prepare → run seam. Every branch here is a state the console
 * can actually reach, and the property that matters is that a FAILED start
 * leaves the model exactly where the manual build action can pick it up.
 */
describe.skipIf(!strataPluginAvailable())('prepare after download', () => {
  test('a model that only lacks its draft layer starts the build itself', async () => {
    const ws = workspace('auto-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    // Meta must be on the row: the seam reads the ENGINE's verdict, not the file.
    listInstalledModels();
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('started');
    if (prepare?.status !== 'started') return;
    // The job the console polls, and its first step is the hub fetch.
    expect(getBuildJob(prepare.jobId)?.status).toBe('building');
    expect(spawnCalls).toHaveLength(1);
    expect(path.basename(spawnCalls[0].args[0])).toBe('mtp_fetch.py');
  });

  test('a verify-then-catch-up race reports nothing instead of a false refusal', async () => {
    // The verdict is read, then the build starts: if a build finished in that
    // window, every step is satisfied. That is NOT "refused" — the console
    // would toast "still needs preparing" and send the operator to a button
    // that does nothing.
    const ws = workspace('caught-up-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    // Everything the build would produce is ALREADY on disk (the fixture's
    // default pack includes the draft layer).
    listInstalledModels();
    // The stored verdict still says work is left (a row from an earlier scan).
    const state = readInstalledModels();
    state[modelId].meta = {
      ...(state[modelId].meta as object),
      engines: { strata: { serves: true, family: true, preparable: true } },
    } as never;
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    resetSpawn(0, () => {
      throw new Error('nothing should spawn');
    });

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare).toBeUndefined();
    expect(spawnCalls).toHaveLength(0);
  });

  test('a stale `preparable` row re-derives once the layer is on disk', async () => {
    // The draft layer can appear WITHOUT the gateway (the vendor's installer, a
    // copied folder). `preparable` is a disk fact, so the list must re-derive it
    // — otherwise the installed row keeps offering a build that does nothing.
    const ws = workspace('stale-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);

    // The layer lands behind the gateway's back.
    fs.mkdirSync(ws.mtp, { recursive: true });
    fs.writeFileSync(path.join(ws.mtp, 'experts.bin'), '');
    listInstalledModels();
    const verdict = readInstalledModels()[modelId].meta?.engines?.strata;
    expect(verdict?.serves).toBe(true);
    expect(verdict?.preparable).toBeUndefined();
  });

  test('a model that already runs starts nothing', async () => {
    const ws = workspace('done-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    // The fixture's default layout is complete — the pack AND its draft layer.
    listInstalledModels();
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare).toBeUndefined();
    expect(spawnCalls).toHaveLength(0);
  });

  test('a refused start is reported and leaves the work offered', async () => {
    const ws = workspace('refuse-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();
    // Hold the slot with an unrelated live job for the same model+engine.
    resetSpawn('never');
    const held = await startBuildJob({ modelId, engine: 'strata' });
    expect(held.ok).toBe(true);

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('refused');
    if (prepare?.status !== 'refused') return;
    expect(prepare.code).toBe('build-active');
    // Nothing changed for the model: the build action is still the way in.
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);
  });

  test('an engine with no build capability is not asked to prepare', async () => {
    const ws = workspace('nocap-IQ2_XS');
    const modelId = seedModel(ws);
    listInstalledModels();
    resetSpawn('never');
    // llama.cpp serves GGUFs directly, so there is nothing to derive.
    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'llamacpp');
    expect(prepare).toBeUndefined();
    expect(spawnCalls).toHaveLength(0);
  });

  test('a model that RUNS but lacks its draft layer still starts a build', async () => {
    // Strata's draft layer is ~2× decode and is derived, not downloaded with
    // the weights: a catalog install finishes the model it just placed instead
    // of leaving the operator with a silent difference in speed.
    const ws = workspace('draft-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.serves).toBe(true);
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('started');
    // The draft chain, not a weights step: nothing needs packing here.
    expect(spawnCalls).toHaveLength(1);
    expect(path.basename(spawnCalls[0].args[0])).toBe('mtp_fetch.py');
  });

  test('a proxy market hands its egress to the child that dials the hub', async () => {
    const ws = workspace('draft-proxy');
    const modelId = seedModel(ws);
    seedStrataInstall();
    seedDraftTools(ws);
    removeDraftLayer(ws);
    listInstalledModels();

    writeLocalModelSettings({ egress: 'proxy' });
    initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    resetSpawn('never');
    try {
      const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
      expect(prepare?.status).toBe('started');
      expect(spawnEnvs[0]?.https_proxy).toBe('http://127.0.0.1:7890');
      expect(spawnEnvs[0]?.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    } finally {
      writeLocalModelSettings({ egress: 'direct' });
      initProxyConfig(undefined);
    }
  });
});
