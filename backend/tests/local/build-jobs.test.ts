/**
 * The build supervisor with a faked process layer (ADR-0045 §9): a build
 * spawns the engine's OWN tooling (never a gateway-invented command line),
 * streams its output into the job's log ring, refuses a concurrent duplicate
 * (two packers on one pack dir would interleave writes), and a finished build
 * rescans the model so the verdict flips to runnable with no restart.
 */
import '../helpers/sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from '../../../plugins/strata-engine/test-boot.js';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { writeInstalledEngines } from '../../src/local/engines.js';
import { modelsRoot, readInstalledModels, listInstalledModels, rescanModelMeta } from '../../src/local/model-store.js';
import {
  buildLogs,
  getBuildJob,
  prepareAfterDownload,
  setBuildJobDepsForTests,
  startBuildJob,
} from '../../src/local/build-jobs.js';
import type { LocalRunChildLike } from '../../src/local/engine-runtime.js';
import { writeLocalModelSettings } from '../../src/local/settings.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { buildGguf } from '../helpers/gguf-builder.js';
import { makeStrataWorkspace, type StrataFixture } from '../../../plugins/strata-engine/tests/strata-fixture.js';

const fixtures: StrataFixture[] = [];
let spawnCalls: { cmd: string; args: string[] }[] = [];
let spawnEnvs: (Record<string, string | undefined> | undefined)[] = [];
let exitListeners: ((code: number | null) => void)[] = [];
let exitCode: number | null | 'never' = 0;
/** Simulates the packer: runs at spawn time, writing a FINISHED pack. */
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

function workspace(modelDir: string): StrataFixture {
  const fixture = makeStrataWorkspace({ modelDir, withPack: false });
  fixtures.push(fixture);
  return fixture;
}

/** Seed the registry row pointing INSIDE the Strata workspace, with a MoE
 *  header (the engine only packs MoE checkpoints). */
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

function seedStrataInstall(): void {
  const installDir = path.join(getOcrHomeDir(), 'engines', 'strata', 'e1-cuda12');
  fs.mkdirSync(installDir, { recursive: true });
  const exe = path.join(installDir, 'strata.exe');
  fs.writeFileSync(exe, '');
  writeInstalledEngines({
    'strata:cuda12': { engine: 'strata', version: 'e1', target: 'cuda12', installDir, binaries: [exe], installedAt: Date.now() },
  });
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

beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

describe('build jobs', () => {
  test('a build spawns the workspace packer, logs it, and the finish flips the verdict', async () => {
    const ws = workspace('abl-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    // The fake packer publishes a FINISHED pack (marker included), exactly
    // where the step says it would.
    resetSpawn(0, (args) => {
      const out = args[args.indexOf('--out') + 1];
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'dense.bin'), '');
      fs.writeFileSync(path.join(out, 'native_experts.txt'), '');
    });

    const started = await startBuildJob({ modelId, engine: 'strata' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(() => getBuildJob(started.job.id)?.status === 'done');

    // The argv is the packer's, resolved from the workspace — one step, no port.
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe(ws.python);
    expect(spawnCalls[0].args).toEqual([
      path.join(ws.workspace, 'tools', 'iq_pack.py'),
      '--gguf', ws.modelPath,
      '--out', path.join(ws.dataRoot, 'packs', 'abl-iq2_xs'),
    ]);
    expect(buildLogs(started.job.id).some((line) => line.stream === 'gateway' && line.text.includes('process started'))).toBe(true);

    // The rescan is what makes the console's next poll show the engine as
    // runnable — no restart, no profile edit.
    const record = readInstalledModels()[modelId];
    expect(record.meta?.engines?.strata?.serves).toBe(true);
  });

  test('a second build for the same model and engine is refused while one runs', async () => {
    const ws = workspace('dup-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    resetSpawn('never');

    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('build-active');
  });

  test('two SIMULTANEOUS starts cannot both spawn a packer', async () => {
    // The guard used to be read, then the engine was ASKED for its spawn plan (async),
    // then the job was registered — so two requests that arrived together both
    // passed the check and both launched a packer into one pack directory.
    const ws = workspace('race-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    resetSpawn('never');

    const [a, b] = await Promise.all([
      startBuildJob({ modelId, engine: 'strata' }),
      startBuildJob({ modelId, engine: 'strata' }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    // Exactly one packer process, and the refused call left no phantom job.
    expect(spawnCalls).toHaveLength(1);
  });

  test('a refusal leaves no job behind (the model stays buildable)', async () => {
    const ws = workspace('refuse-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    resetSpawn(0);
    // The workspace's packer is gone: the engine refuses to plan the build.
    fs.rmSync(path.join(ws.workspace, 'tools', 'iq_pack.py'), { force: true });
    const refused = await startBuildJob({ modelId, engine: 'strata' });
    expect(refused.ok).toBe(false);
    // Nothing to poll: the placeholder job was removed, so no GET can find a
    // 'building' row with no steps — and the model is not locked out of a later
    // build once the tool is back.
    const { listBuildJobs } = await import('../../src/local/build-jobs.js');
    expect(listBuildJobs().some((job) => job.modelId === modelId)).toBe(false);
    expect(spawnCalls).toHaveLength(0);
  });

  test('a failed step marks the job failed with the exit code', async () => {
    const ws = workspace('fail-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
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
    // one-active-build slot, and the verdict still says `buildable`, which is
    // what puts the Pack button back on the installed row.
    const ws = workspace('retry-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    // A real download registers the row WITH its meta; the seed writes a bare
    // row, so scan once to put it in the same state the retry path sees.
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.buildable).toBe(true);

    resetSpawn(1);
    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await waitFor(() => getBuildJob(first.job.id)?.status === 'failed');

    // Still buildable — the tool is there, the artefact still is not.
    listInstalledModels();
    const record = readInstalledModels()[modelId];
    expect(record.meta?.engines?.strata?.buildable).toBe(true);
    expect(record.meta?.engines?.strata?.serves).toBe(false);

    // The slot is free, and the retry can finish.
    resetSpawn(0, (args) => {
      const out = args[args.indexOf('--out') + 1];
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'dense.bin'), '');
      fs.writeFileSync(path.join(out, 'native_experts.txt'), '');
    });
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    await waitFor(() => getBuildJob(second.job.id)?.status === 'done');
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.serves).toBe(true);
  });

  test('a build for an engine without a build capability is refused by name', async () => {
    const ws = workspace('nobuild-IQ2_XS');
    const modelId = seedModel(ws);
    const result = await startBuildJob({ modelId, engine: 'llamacpp' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('engine-cannot-build');
  });

  test('a step the engine says is already done spawns nothing', async () => {
    // The vendor's own rule: "nothing that is already prepared is done again".
    // The first build publishes BOTH artefacts (the pack and the draft layer);
    // the second must run only what is genuinely missing — the pack — and log
    // the skips instead of repacking a 60 GB layer for nothing.
    const ws = workspace('skip-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    const scripts: string[] = [];
    resetSpawn(0, (args) => {
      const tool = path.basename(args[0]);
      scripts.push(tool);
      if (tool === 'iq_pack.py') {
        const out = args[args.indexOf('--out') + 1];
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'dense.bin'), '');
        fs.writeFileSync(path.join(out, 'native_experts.txt'), '');
      }
      if (tool === 'mtp_rt.py') {
        const out = args[args.indexOf('--out') + 1];
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'experts.bin'), '');
      }
      if (tool === 'mtp_pack.py') fs.writeFileSync(args[args.indexOf('--out') + 1], '');
    });

    const first = await startBuildJob({ modelId, engine: 'strata' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await waitFor(() => getBuildJob(first.job.id)?.status === 'done');
    expect(scripts).toEqual(['iq_pack.py', 'mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']);

    // Second pass: the pack is on disk and so is the draft layer, so every step
    // must be satisfied — the build says so instead of repacking 60 GB, and the
    // code lets the caller tell that apart from a real failure.
    scripts.length = 0;
    resetSpawn(0, (args) => scripts.push(path.basename(args[0])));
    const second = await startBuildJob({ modelId, engine: 'strata' });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('nothing-to-do');
    expect(second.error).toContain('already complete');
    expect(scripts).toEqual([]);
    expect(spawnCalls).toHaveLength(0);
  });
});

/**
 * The download → prepare → run seam. Every branch here is a state the console
 * can actually reach, and the property that matters is that a FAILED start
 * leaves the model exactly where the manual Pack button can pick it up.
 */
describe('prepare after download', () => {
  test('a model that only lacks its pack starts the build itself', async () => {
    const ws = workspace('auto-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    // Meta must be on the row: the seam reads the ENGINE's verdict, not the file.
    listInstalledModels();
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('started');
    if (prepare?.status !== 'started') return;
    // The job the console polls, and its step is the packer.
    expect(getBuildJob(prepare.jobId)?.status).toBe('building');
    expect(spawnCalls).toHaveLength(1);
    expect(path.basename(spawnCalls[0].args[0])).toBe('iq_pack.py');
  });

  test('a verify-then-catch-up race reports nothing instead of a false refusal', async () => {
    // The verdict is read, then the build starts: if a build finished in that
    // window, every step is satisfied. That is NOT "refused" — the console
    // would toast "still needs preparing, use Pack" and send the operator to a
    // button that does nothing.
    const ws = workspace('caught-up-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    // Everything the build would produce is ALREADY on disk.
    fs.mkdirSync(ws.pack, { recursive: true });
    for (const file of ['dense.bin', 'native_experts.txt']) fs.writeFileSync(path.join(ws.pack, file), '');
    fs.mkdirSync(path.join(ws.dataRoot, 'mtp', 'rt'), { recursive: true });
    fs.writeFileSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), '');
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
    // — otherwise the installed row keeps offering a Pack that does nothing.
    const ws = workspace('stale-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    fs.mkdirSync(ws.pack, { recursive: true });
    for (const file of ['dense.bin', 'native_experts.txt']) fs.writeFileSync(path.join(ws.pack, file), '');
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    listInstalledModels();
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);

    // The layer lands behind the gateway's back.
    fs.mkdirSync(path.join(ws.dataRoot, 'mtp', 'rt'), { recursive: true });
    fs.writeFileSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), '');
    listInstalledModels();
    const verdict = readInstalledModels()[modelId].meta?.engines?.strata;
    expect(verdict?.serves).toBe(true);
    expect(verdict?.preparable).toBeUndefined();
  });

  test('a model that already runs starts nothing', async () => {    const ws = workspace('done-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    listInstalledModels();
    // Publish the pack + its completion marker the way a finished build does.
    fs.mkdirSync(ws.pack, { recursive: true });
    for (const file of ['dense.bin', 'native_experts.txt']) fs.writeFileSync(path.join(ws.pack, file), '');
    rescanModelMeta(modelId);
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare).toBeUndefined();
    expect(spawnCalls).toHaveLength(0);
  });

  test('a refused start is reported and leaves the model buildable', async () => {
    const ws = workspace('refuse-IQ2_XS');
    const modelId = seedModel(ws);
    seedStrataInstall();
    listInstalledModels();
    // Hold the slot with an unrelated live job for the same model+engine.
    resetSpawn('never');
    const held = await startBuildJob({ modelId, engine: 'strata' });
    expect(held.ok).toBe(true);

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('refused');
    if (prepare?.status !== 'refused') return;
    expect(prepare.code).toBe('build-active');
    // Nothing changed for the model: the Pack button is still the way in.
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.buildable).toBe(true);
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
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    // A finished pack: the model SERVES, and only the draft layer is missing.
    fs.mkdirSync(ws.pack, { recursive: true });
    for (const file of ['dense.bin', 'native_experts.txt']) fs.writeFileSync(path.join(ws.pack, file), '');
    rescanModelMeta(modelId);
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.serves).toBe(true);
    expect(readInstalledModels()[modelId].meta?.engines?.strata?.preparable).toBe(true);
    resetSpawn('never');

    const prepare = await prepareAfterDownload({ id: modelId, filePath: ws.modelPath }, 'strata');
    expect(prepare?.status).toBe('started');
    // The draft chain, not the packer: nothing needs packing here.
    expect(spawnCalls).toHaveLength(1);
    expect(path.basename(spawnCalls[0].args[0])).toBe('mtp_fetch.py');
  });

  test('a proxy market hands its egress to the child that dials the hub', async () => {
    const ws = workspace('draft-proxy');
    const modelId = seedModel(ws);
    seedStrataInstall();
    for (const tool of ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py']) {
      fs.writeFileSync(path.join(ws.workspace, 'tools', tool), '');
    }
    fs.rmSync(path.join(ws.dataRoot, 'mtp', 'rt', 'experts.bin'), { force: true });
    fs.mkdirSync(ws.pack, { recursive: true });
    for (const file of ['dense.bin', 'native_experts.txt']) fs.writeFileSync(path.join(ws.pack, file), '');
    rescanModelMeta(modelId);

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
