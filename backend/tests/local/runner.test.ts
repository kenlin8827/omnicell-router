/**
 * The run supervisor with a faked process layer (ADR-0043 §5): launch resolves
 * the plan into real `-ngl`/`-c` arguments, health polls migrate starting →
 * ready, stop kills by pid, a crash restarts within budget, and the boot sweep
 * adopts pid-alive survivors while closing the dead.
 */
import '../helpers/sandbox-home.js';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';

import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { writeInstalledEngines, engineById } from '../../src/local/engines.js';
import { modelsRoot } from '../../src/local/model-store.js';
import {
  DEFAULT_RUN_OPTIONS,
  appendRunLog,
  deleteLocalRun,
  hostRamGuardTick,
  listLocalRuns,
  llamaServerArgs,
  previewLocalLaunch,
  restoreLocalRuns,
  runLogs,
  setLocalRunnerDepsForTests,
  startLocalRun,
  stopLocalRun,
  stopSpawnedLocalRunsSync,
  type LocalRun,
  type LocalRunSpawnLike,
} from '../../src/local/runner.js';
import type { EngineCatalog, LocalRunChildLike } from '../../src/local/engine-runtime.js';
import { rescanModelMeta } from '../../src/local/model-store.js';
import { llamaDraftArgs, normalizeLlamaProfile } from '../../src/local/llamacpp.js';
import { buildGguf } from '../helpers/gguf-builder.js';

type StrataFixture = import('../../../plugins/strata-engine/tests/strata-fixture.js').StrataFixture;
let makeStrataWorkspace: typeof import('../../../plugins/strata-engine/tests/strata-fixture.js').makeStrataWorkspace;
let setStrataCatalogForTests: typeof import('../../../plugins/strata-engine/src/index.js').setStrataCatalogForTests = () => {};

const FAKE_PID = 43210;
const alivePids = new Set<number>();
let healthy = true;
let killed: number[] = [];
let spawnCalls: { cmd: string; args: string[] }[] = [];
let exitHandlers: ((code: number | null) => void)[] = [];

function fakeChild(pid: number): LocalRunChildLike {
  return {
    pid,
    on(event: string, listener: (...args: any[]) => void) {
      if (event === 'exit') exitHandlers.push(listener as (code: number | null) => void);
    },
    stdout: { on() {} },
    stderr: { on() {} },
  };
}

function seedModel(): { id: string; filePath: string } {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'tiny-llama.gguf');
  fs.writeFileSync(filePath, buildGguf([
    { key: 'general.architecture', type: 'string', value: 'llama' },
    { key: 'llama.block_count', type: 'uint32', value: 32 },
    { key: 'llama.context_length', type: 'uint32', value: 32768 },
    { key: 'llama.embedding_length', type: 'uint32', value: 2048 },
    { key: 'llama.attention.head_count', type: 'uint32', value: 32 },
    { key: 'llama.attention.head_count_kv', type: 'uint32', value: 8 },
  ]));
  const id = 'local-import/tiny-llama.gguf';
  fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify({
    [id]: {
      id,
      repo: 'local-import',
      filename: 'tiny-llama.gguf',
      filePath,
      size: fs.statSync(filePath).size,
      downloadedAt: Date.now(),
    },
  }, null, 2)}\n`);
  return { id, filePath };
}

function seedEngines(): void {
  const root = path.join(getOcrHomeDir(), 'engines');
  const mk = (target: string) => {
    const installDir = path.join(root, 'llamacpp', `b8000-${target}`);
    fs.mkdirSync(installDir, { recursive: true });
    return {
      engine: 'llamacpp' as const,
      version: 'b8000',
      target,
      installDir,
      binaries: [path.join(installDir, 'llama-server.exe')],
      installedAt: Date.now(),
    };
  };
  const strataDir = path.join(root, 'strata', 'e1-cuda12');
  fs.mkdirSync(strataDir, { recursive: true });
  const strataExe = path.join(strataDir, 'strata.exe');
  fs.writeFileSync(strataExe, '');
  writeInstalledEngines({
    'llamacpp:cpu': mk('cpu'),
    'llamacpp:vulkan': mk('vulkan'),
    'strata:cuda12': {
      engine: 'strata',
      version: 'e1',
      target: 'cuda12',
      installDir: strataDir,
      binaries: [strataExe],
      installedAt: Date.now(),
    },
  });
}

/**
 * A ready-pack family pinning the fixture's anchor: the dedicated-pack layout
 * a local install of one carries. Without the pin the policy gate refuses the
 * file before any workspace or config exists (ADR-0045, 2026-12 amendment).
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

/** The fixture's ready-made pack, pinned by the family a local install has. */
function seedStrataModel(): { id: string; ws: StrataFixture } {
  const ws = makeStrataWorkspace({ modelDir: 'qwen3next', fileName: 'moe-qwen3next.gguf' });
  setStrataCatalogForTests(readyCatalogFor(ws.modelPath));
  fs.writeFileSync(ws.modelPath, buildGguf([
    { key: 'general.architecture', type: 'string', value: 'qwen3next' },
    { key: 'qwen3next.block_count', type: 'uint32', value: 40 },
    { key: 'qwen3next.context_length', type: 'uint32', value: 262144 },
    { key: 'qwen3next.embedding_length', type: 'uint32', value: 4096 },
    { key: 'qwen3next.attention.head_count', type: 'uint32', value: 32 },
    { key: 'qwen3next.attention.head_count_kv', type: 'uint32', value: 8 },
    { key: 'qwen3next.expert_count', type: 'uint32', value: 128 },
    { key: 'qwen3next.expert_used_count', type: 'uint32', value: 8 },
  ]));
  const id = 'local-import/moe-qwen3next.gguf';
  const stateFile = path.join(modelsRoot(), 'installed.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
  state[id] = {
    id,
    repo: 'local-import',
    filename: 'moe-qwen3next.gguf',
    filePath: ws.modelPath,
    size: fs.statSync(ws.modelPath).size,
    downloadedAt: Date.now(),
  };
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return { id, ws };
}

function seedDraftPair(opts: { targetVocab?: number; draftVocab?: number; missingDraft?: boolean; storedDraft?: boolean; profile?: Record<string, unknown>; extraDraft?: { name: string; vocab?: number } }): string {
  // A model lives in its own folder under the models root, so a folder per
  // fixture is also what makes the sibling-drafter scan hermetic: another
  // test's eagle3 must never be a candidate for this target.
  const slug = `tiny-draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const dir = path.join(modelsRoot(), 'local-import', slug);
  fs.mkdirSync(dir, { recursive: true });
  const targetPath = path.join(dir, `${slug}.gguf`);
  const kvs = (vocab?: number) => [
    { key: 'general.architecture', type: 'string' as const, value: 'llama' },
    { key: 'llama.block_count', type: 'uint32' as const, value: 32 },
    ...(vocab != null
      ? [
          { key: 'tokenizer.ggml.model', type: 'string' as const, value: 'gpt2' },
          { key: 'tokenizer.ggml.tokens', type: 'array-string' as const, value: Array.from({ length: vocab }, (_, i) => `t${i}`) },
        ]
      : []),
  ];
  fs.writeFileSync(targetPath, buildGguf(kvs(opts.targetVocab)));
  const draftPath = path.join(dir, `${slug}-eagle3.gguf`);
  if (!opts.missingDraft) fs.writeFileSync(draftPath, buildGguf(kvs(opts.draftVocab)));
  if (opts.extraDraft) {
    fs.writeFileSync(path.join(dir, `${slug}-${opts.extraDraft.name}.gguf`), buildGguf(kvs(opts.extraDraft.vocab)));
  }
  const id = `local-import/${path.basename(targetPath)}`;
  const stateFile = path.join(modelsRoot(), 'installed.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
  state[id] = {
    id,
    repo: 'local-import',
    filename: path.basename(targetPath),
    filePath: targetPath,
    size: fs.statSync(targetPath).size,
    downloadedAt: Date.now(),
    ...(opts.profile
      ? { profiles: { llamacpp: opts.profile } }
      : opts.storedDraft
        ? { profiles: { llamacpp: { specType: 'draft-eagle3', draftModel: draftPath } } }
        : {}),
    draftMatch: {
      at: Date.now(),
      choices: { llamacpp: ['draft-eagle3'], strata: [] },
      files: { 'draft-eagle3': draftPath },
    },
  };
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return id;
}

function runsStateFile(): string {
  return path.join(getOcrHomeDir(), 'engines', 'runs.json');
}

let modelId = '';

function applyRunnerDeps(spawnImpl?: LocalRunSpawnLike, mem?: { totalMemMb?: number; freeMemMb?: number }): void {
  const totalMemMb = mem?.totalMemMb;
  const freeMemMb = mem?.freeMemMb;
  setLocalRunnerDepsForTests({
    spawnImpl: spawnImpl ?? ((cmd, args) => {
      spawnCalls.push({ cmd, args });
      return fakeChild(FAKE_PID);
    }),
    killTreeImpl: (pid) => {
      killed.push(pid);
      alivePids.delete(pid);
      return true;
    },
    pidAliveImpl: (pid) => alivePids.has(pid),
    // Adoption checks the pid's command line before claiming it: a recycled pid
    // belongs to a stranger. The fixture pids ARE our engine servers.
    processCommandLineImpl: () => 'llama-server --port 55501 --model fixture.gguf',
    healthProbe: async () => healthy,
    readyTimeoutMs: 60_000,
    pollIntervalMs: 5,
    readoptIntervalMs: 30_000,
    ...(totalMemMb != null ? { totalMemMb: () => totalMemMb } : {}),
    ...(freeMemMb != null ? { freeMemMb: () => freeMemMb } : {}),
  });
}

/** Restore the fixture defaults after a test swapped deps for one scenario. */
function resetDeps(): void {
  applyRunnerDeps();
}

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  if (strataPluginAvailable()) {
    ({ makeStrataWorkspace } = await import('../../../plugins/strata-engine/tests/strata-fixture.js'));
    ({ setStrataCatalogForTests } = await import('../../../plugins/strata-engine/src/index.js'));
  }
  const seeded = seedModel();
  modelId = seeded.id;
  seedEngines();
  alivePids.add(FAKE_PID);
  applyRunnerDeps();
});

afterAll(async () => {
  setLocalRunnerDepsForTests(null);
  setStrataCatalogForTests(undefined);
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
});

describe('llamaServerArgs', () => {
  test('the plan made literal: model, host, port, ctx, ngl and toggles', () => {
    const args = llamaServerArgs(
      { port: 4801, host: '127.0.0.1', ctx: 4096, ngl: 0, profile: {}, options: { kvCacheQ8: true, extraArgs: ['--prio', '2'] } },
      '/models/tiny.gguf',
    );
    expect(args).toEqual([
      '-m', '/models/tiny.gguf',
      '--host', '127.0.0.1',
      '--port', '4801',
      '-c', '4096',
      '-ngl', '0',
      '-lv', '4',
      '--flash-attn', 'on',
      '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0',
      '--prio', '2',
    ]);
  });

  test('reasoning and threads add their flags only when set', () => {
    const args = llamaServerArgs(
      {
        port: 4801, host: '127.0.0.1', ctx: 8192, ngl: 999,
        profile: { reasoning: true, threads: 8, flashAttn: false },
        options: { kvCacheQ8: false, extraArgs: [] },
      },
      '/models/tiny.gguf',
    );
    expect(args).toContain('--jinja');
    expect(args).toContain('--reasoning-format');
    expect(args).toContain('-t');
    expect(args).not.toContain('--flash-attn');
    expect(args).not.toContain('--cache-type-k');
  });

  test('a draft type is a flag, and a draft-* type without a file is refused', () => {
    const ngram = llamaDraftArgs({ specType: 'ngram-simple' });
    expect(ngram.ok).toBe(true);
    if (ngram.ok) {
      expect(llamaServerArgs(
        { port: 1, host: '127.0.0.1', ctx: 512, ngl: 0, profile: { flashAttn: false }, options: { kvCacheQ8: false, extraArgs: [] }, draftArgs: ngram.args },
        '/m.gguf',
      )).toContain('--spec-type');
    }
    const mtp = llamaDraftArgs({ specType: 'draft-mtp' });
    expect(mtp.ok).toBe(true);
    if (mtp.ok) expect(mtp.args).toEqual(['--spec-type', 'draft-mtp']);
    const missing = llamaDraftArgs({ specType: 'draft-dflash2' });
    expect(missing.ok).toBe(false);
    const named = llamaDraftArgs({ specType: 'draft-simple', draftModel: '/drafts/small.gguf' });
    expect(named.ok).toBe(true);
    if (named.ok) expect(named.args).toEqual(['--spec-type', 'draft-simple', '-md', '/drafts/small.gguf']);
    // A comma-separated selection is one `--spec-type`, and the draft model's
    // knobs ride beside the file the needsModel type reads.
    const tuned = llamaDraftArgs({
      specType: 'draft-eagle3',
      extraSpecTypes: ['ngram-simple'],
      draftModel: '/drafts/eagle.gguf',
      draftNgl: 99,
      draftThreads: 6,
      draftNMax: 4,
      draftNMin: 1,
      draftPMin: 0.5,
    });
    expect(tuned.ok).toBe(true);
    if (tuned.ok) {
      expect(tuned.args).toEqual([
        '--spec-type', 'draft-eagle3,ngram-simple',
        '-md', '/drafts/eagle.gguf',
        '--spec-draft-ngl', '99',
        '--spec-draft-threads', '6',
        '--spec-draft-n-max', '4',
        '--spec-draft-n-min', '1',
        '--spec-draft-p-min', '0.5',
      ]);
    }
    // n-gram reads its own knobs; draft-model tuning must not leak onto it.
    const ngramTuned = llamaDraftArgs({ specType: 'ngram-simple', draftNMax: 4, draftPMin: 0.2 });
    expect(ngramTuned.ok).toBe(true);
    if (ngramTuned.ok) expect(ngramTuned.args).toEqual(['--spec-type', 'ngram-simple']);
    // MTP needs no file when the heads live in the target, and rides a
    // separately exported head GGUF when one is given.
    const mtpHead = llamaDraftArgs({ specType: 'draft-mtp', draftModel: '/drafts/head.gguf' });
    expect(mtpHead.ok).toBe(true);
    if (mtpHead.ok) expect(mtpHead.args).toEqual(['--spec-type', 'draft-mtp', '-md', '/drafts/head.gguf']);
    // One draft context per launch: llama.cpp cannot run two draft-model types,
    // so the argv builder refuses the pair instead of failing at init.
    const twoDrafts = llamaDraftArgs({ specType: 'draft-eagle3', extraSpecTypes: ['draft-dflash'], draftModel: '/drafts/x.gguf' });
    expect(twoDrafts.ok).toBe(false);
    if (!twoDrafts.ok) expect(twoDrafts.error).toContain('cannot be combined');
    // Comma input and the extra list normalise to one primary + extras.
    const multi = normalizeLlamaProfile({
      specType: 'draft-eagle3,ngram-simple',
      extraSpecTypes: ['ngram-map-k'],
      draftNgl: '12',
      draftPMin: '0.4',
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.profile).toEqual({
        specType: 'draft-eagle3',
        extraSpecTypes: ['ngram-simple', 'ngram-map-k'],
        draftNgl: 12,
        draftPMin: 0.4,
      });
    }
    // `off` wins over every type; tuning alone never turns drafting on.
    const offWithExtra = normalizeLlamaProfile({ specType: 'off', extraSpecTypes: ['ngram-simple'] });
    expect(offWithExtra.ok).toBe(true);
    if (offWithExtra.ok) expect(offWithExtra.profile).toEqual({ specType: 'off' });
    expect(normalizeLlamaProfile({ draftNMax: 8 })).toEqual({ ok: true, profile: { draftNMax: 8 } });
    const dropped = normalizeLlamaProfile({ specType: 'draft-dspine', draftModel: '/x.gguf' });
    expect(dropped.ok).toBe(true);
    if (dropped.ok) expect(dropped.profile.specType).toBeUndefined();
    // `off` is a real sentinel (empty = auto), same shape as Strata's drafting.
    const off = normalizeLlamaProfile({ specType: 'off' });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.profile.specType).toBe('off');
    expect(llamaDraftArgs({ specType: 'off' })).toEqual({ ok: true, args: [] });
    // A gateway-placement engine's profile keeps only its OWN knobs: ctx /
    // resourceMode belong to the launch form (ADR-0045 tune amendment), and
    // `setEngineProfile` would drop them here — which is why a tune reports
    // `persisted: false` for llama.cpp instead of claiming a save.
    const tune = normalizeLlamaProfile({ maxContext: 8192, resourceMode: 'work', specType: 'draft-mtp' });
    expect(tune.ok).toBe(true);
    if (tune.ok) {
      expect(tune.profile).toEqual({ specType: 'draft-mtp' });
    }
  });

  test('n-gram geometry is written per selected family, in llama.cpp spellings', () => {
    // Simple / map-k / map-k4v share one shape (`-size-n`, `-size-m`,
    // `-min-hits`); `ngram-mod` names the same two lengths `n-match` / `n-max`
    // and has no hit counter. A family this build does not know reads nothing.
    const simple = llamaDraftArgs({ specType: 'ngram-simple', ngramSizeN: 4, ngramSizeM: 16, ngramMinHits: 2 });
    expect(simple).toEqual({
      ok: true,
      args: [
        '--spec-type', 'ngram-simple',
        '--spec-ngram-simple-size-n', '4',
        '--spec-ngram-simple-size-m', '16',
        '--spec-ngram-simple-min-hits', '2',
      ],
    });
    const mod = llamaDraftArgs({ specType: 'ngram-mod', ngramSizeN: 24, ngramSizeM: 64, ngramMinHits: 3 });
    expect(mod).toEqual({
      ok: true,
      args: ['--spec-type', 'ngram-mod', '--spec-ngram-mod-n-match', '24', '--spec-ngram-mod-n-max', '64'],
    });
    // ngram-cache declares no geometry at all: the knobs stay inert.
    const cache = llamaDraftArgs({ specType: 'ngram-cache', ngramSizeN: 4 });
    expect(cache).toEqual({ ok: true, args: ['--spec-type', 'ngram-cache'] });
    // Two families selected → each gets its own flags; a trained drafter
    // alongside them keeps ITS knobs separate.
    const both = llamaDraftArgs({
      specType: 'draft-eagle3',
      extraSpecTypes: ['ngram-simple'],
      draftModel: '/drafts/eagle.gguf',
      draftNubatch: 128,
      draftCacheQ8: true,
      ngramSizeN: 4,
    });
    expect(both).toEqual({
      ok: true,
      args: [
        '--spec-type', 'draft-eagle3,ngram-simple',
        '-md', '/drafts/eagle.gguf',
        '--spec-draft-n-ubatch', '128',
        '--spec-draft-type-k', 'q8_0',
        '--spec-draft-type-v', 'q8_0',
        '--spec-ngram-simple-size-n', '4',
      ],
    });
    // The draft-context flags are meaningful only with a draft-model type: an
    // n-gram-only launch must not ship a `--spec-draft-*` flag it ignores.
    const ngramOnly = llamaDraftArgs({ specType: 'ngram-simple', draftNubatch: 128, draftCacheQ8: true });
    expect(ngramOnly).toEqual({ ok: true, args: ['--spec-type', 'ngram-simple'] });
    // Out-of-range geometry is dropped, not clamped into a value nobody typed.
    const outOfRange = normalizeLlamaProfile({ ngramSizeN: 0, ngramSizeM: 4096, ngramMinHits: 1, draftNubatch: 0 });
    expect(outOfRange).toEqual({ ok: true, profile: { ngramMinHits: 1 } });
  });
});

describe('startLocalRun', () => {
  test('request defaults are snapshotted from the spawned process and survive list reads', async () => {
    const runtime=engineById('llamacpp')!.runtime!;
    const original=runtime.spawnPlan;
    let id: string | undefined;
    runtime.spawnPlan=async (...args) => {
      const plan=await original(...args);
      if(Array.isArray(plan)) plan[0].requestDefaults={temperature:0.7};
      return plan;
    };
    try {
      const result=await startLocalRun({modelId,engine:'llamacpp',target:'cpu'});
      expect(result.ok).toBe(true);
      if(!result.ok)return;
      id=result.run.id;
      expect(result.run.requestDefaults).toEqual({temperature:0.7});
      runtime.spawnPlan=original;
      expect((await listLocalRuns()).find(run=>run.id===id)?.requestDefaults).toEqual({temperature:0.7});
    } finally {runtime.spawnPlan=original;if(id)stopLocalRun(id);}
  });
  test('an unknown model is refused', async () => {
    const res = await startLocalRun({ modelId: 'nope/missing.gguf', engine: 'llamacpp' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('model-missing');
  });

  test('a DISABLED model is refused by name (the run picker never offers it)', async () => {
    const { setModelEnabled } = await import('../../src/local/model-store.js');
    const off = setModelEnabled(modelId, false);
    expect(off.ok).toBe(true);
    try {
      const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('model-disabled');
    } finally {
      setModelEnabled(modelId, true);
    }
  });

  test.skipIf(!strataPluginAvailable())('strata refuses a file that is not one of its packs, naming the engines that run it', async () => {
    // A dedicated-pack engine launches nothing else: the refusal states the
    // policy and points at the two engines that DO run a generic checkpoint
    // (ADR-0045, 2026-12 amendment — the generic GGUF routes are retired).
    const res = await startLocalRun({ modelId, engine: 'strata' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('engine-cannot-serve');
      expect(res.error).toContain('dedicated packs');
      expect(res.error).toContain('PolyStrata');
      expect(res.error).toContain('llama.cpp');
    }
  });

  test.skipIf(!strataPluginAvailable())('strata refuses a file no pack family pins, before the workspace is consulted', async () => {
    // The policy gate answers first: a machine missing the front-end must not
    // be blamed for a file this engine never runs.
    const loose = path.join(modelsRoot(), 'loose-moe.gguf');
    fs.writeFileSync(loose, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'qwen3next' },
      { key: 'qwen3next.block_count', type: 'uint32', value: 40 },
      { key: 'qwen3next.expert_count', type: 'uint32', value: 128 },
    ]));
    const stateFile = path.join(modelsRoot(), 'installed.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    const id = 'local-import/loose-moe.gguf';
    state[id] = { id, repo: 'local-import', filename: 'loose-moe.gguf', filePath: loose, size: fs.statSync(loose).size, downloadedAt: Date.now() };
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);

    const res = await startLocalRun({ modelId: id, engine: 'strata' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('engine-cannot-serve');
      expect(res.error).toContain('dedicated packs');
      expect(res.error).not.toContain('serve/server.py');
    }
  });

  test.skipIf(!strataPluginAvailable())('strata launches with NO operator profile: workspace resolved, config generated', async () => {
    // `strata.exe` is a stdin worker that exits 2 on any unknown flag (`--port`
    // included), so the spawn plan is `serve/server.py`, and the run config it reads —
    // pack, shard, PLE, expert profile, draft, ctx, kv — is written here from
    // the model's own workspace (ADR-0045 §8).
    const moe = seedStrataModel();
    const res = await startLocalRun({ modelId: moe.id, engine: 'strata' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.engine).toBe('strata');
    expect(res.run.ngl).toBe(-1);
    expect(res.run.ctx).toBe(32768);

    const call = spawnCalls[spawnCalls.length - 1];
    expect(call.cmd).toBe(moe.ws.python);
    expect(call.args[0]).toBe(moe.ws.entry);
    expect(call.args.slice(1, 4)).toEqual(['--engine', 'strata', '--config']);
    expect(call.args[call.args.indexOf('--port') + 1]).toBe(String(res.run.port));
    // The engine flags live in the generated config — the front-end never sees them.
    expect(call.args).not.toContain('--pack');
    expect(call.args).not.toContain('-ngl');
    expect(call.args).not.toContain('--max-context');

    const configPath = call.args[4];
    expect(configPath).toContain(path.join('strata', 'configs'));
    expect(path.basename(configPath)).toBe('qwen3next-ctx32768.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      exe: string;
      args: string[];
      cwd: string;
      tokenizer?: string;
      model_name?: string;
    };
    expect(config.cwd).toBe(moe.ws.workspace);
    expect(config.args[0]).toBe('--pack');
    expect(config.args[1]).toBe(moe.ws.pack);
    expect(config.args[config.args.indexOf('--native') + 1]).toBe(moe.ws.modelPath);
    expect(config.args[config.args.indexOf('--max-context') + 1]).toBe('32768');
    expect(config.args[config.args.indexOf('--mtp') + 1]).toBe(moe.ws.mtp);
    expect(config.tokenizer).toBe(path.join(moe.ws.pack, 'tokenizer'));
    expect(config.model_name).toBe('qwen3next');
    stopLocalRun(res.run.id);
  });

  test('explicit cpu target launches with ngl 0 and planner ctx', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.status).toBe('starting');
    expect(res.run.target).toBe('cpu');
    expect(res.run.ngl).toBe(0);
    expect(res.run.ctx).toBeGreaterThanOrEqual(8192);
    expect(res.run.port).toBeGreaterThanOrEqual(4800);
    expect(res.run.pid).toBe(FAKE_PID);
    const call = spawnCalls[spawnCalls.length - 1];
    expect(call.cmd).toContain('llama-server');
    expect(call.args).toContain('-ngl');
    expect(call.args[call.args.indexOf('-ngl') + 1]).toBe('0');
    expect(call.args[call.args.indexOf('-c') + 1]).toBe(String(res.run.ctx));
    stopLocalRun(res.run.id);
  });

  test('explicit ctx/ngl override the planner', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 4096, ngl: 7 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.ctx).toBe(4096);
    expect(res.run.ngl).toBe(7);
    stopLocalRun(res.run.id);
  });

  test('no target pick prefers the GPU-backed install', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.target).toBe('vulkan');
    stopLocalRun(res.run.id);
  });

  test('a second start while a run is still loading is refused, and allowed once stopped', async () => {
    const first = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    try {
      const second = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.code).toBe('run-busy');
        expect(second.error).toContain('still loading');
        expect(second.error).toContain(first.run.id);
      }
    } finally {
      stopLocalRun(first.run.id);
    }

    // The rule is about the RESIDENT run, not the model: once stopped, the next
    // start proceeds.
    const again = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(again.ok).toBe(true);
    if (again.ok) stopLocalRun(again.run.id);
  });

  test('two overlapping starts spawn exactly one engine', async () => {
    // A double submit is the accident this guard exists for (2026-12: two
    // Strata instances loading 3 s apart, one freeze). Both requests pass the
    // `servingRuns()` check before either registers, so only the in-flight
    // flag can refuse the second.
    const before = spawnCalls.length;
    const results = await Promise.all([
      startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' }),
      startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' }),
    ]);
    const started = results.filter((res) => res.ok);
    const refused = results.filter((res) => !res.ok);
    expect(started).toHaveLength(1);
    expect(refused).toHaveLength(1);
    if (!refused[0].ok) {
      expect(refused[0].code).toBe('run-busy');
      expect(refused[0].error).toContain('in flight');
    }
    expect(spawnCalls.length).toBe(before + 1);
    for (const res of started) {
      if (res.ok) stopLocalRun(res.run.id);
    }
  });

  test.skipIf(!strataPluginAvailable())('the host-RAM gate refuses a plan that cannot fit; the override starts anyway', async () => {
    // ADR-0055: a hybrid engine declares its resident plan, and a machine whose
    // TOTAL RAM cannot hold it is refused BEFORE a multi-GB arena is allocated.
    // The deps inject a tiny machine so the (tiny) fixture file's MoE plan
    // still exceeds plan + headroom — the gate arithmetic under test.
    const moe = seedStrataModel();
    applyRunnerDeps(undefined, { totalMemMb: 64 });
    try {
      const refused = await startLocalRun({ modelId: moe.id, engine: 'strata' });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.code).toBe('host-ram-short');
        expect(refused.error).toContain('system RAM');
        expect(refused.error).toContain('override');
      }
      // An engine that declares NO plan is never gated — mmap-based loaders
      // page on demand, and the gate must not invent a resident plan for them.
      const llama = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
      expect(llama.ok).toBe(true);
      if (llama.ok) stopLocalRun(llama.run.id);
      // The operator's explicit override launches the same refused model.
      const forced = await startLocalRun({ modelId: moe.id, engine: 'strata', forceHostRam: true });
      expect(forced.ok).toBe(true);
      if (forced.ok) stopLocalRun(forced.run.id);
    } finally {
      resetDeps();
    }
  });
});

describe('host-RAM guard', () => {
  test('two consecutive below-floor samples stop the loading engine as memory-guard', async () => {
    // ADR-0055: free RAM under the floor for consecutive beats is a machine
    // paging itself into a freeze; the load is stopped through the normal path
    // (identity-checked kill) and the row names the reason.
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    applyRunnerDeps(undefined, { freeMemMb: 128 });
    try {
      hostRamGuardTick();
      // One sample is not a verdict: the run must still be alive after it.
      const still = (await listLocalRuns()).find((r) => r.id === res.run.id);
      expect(still?.status === 'failed' || still?.status === 'stopped').toBe(false);
      killed = [];
      hostRamGuardTick();
      const row = (await listLocalRuns()).find((r) => r.id === res.run.id);
      expect(row?.status).toBe('failed');
      expect(row?.lastErrorCode).toBe('memory-guard');
      expect(killed).toContain(FAKE_PID);
      expect(runLogs(res.run.id).some((line) => line.text.includes('floor'))).toBe(true);
    } finally {
      resetDeps();
      alivePids.add(FAKE_PID);
    }
  });

  test('a healthy reading resets the streak, and no active run means no guard', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    applyRunnerDeps(undefined, { freeMemMb: 128 });
    try {
      hostRamGuardTick();
      // A single healthy sample between two low ones breaks the streak: a
      // transient cache flush must never stop a run.
      applyRunnerDeps(undefined, { freeMemMb: 8 * 1024 });
      hostRamGuardTick();
      applyRunnerDeps(undefined, { freeMemMb: 128 });
      hostRamGuardTick();
      const row = (await listLocalRuns()).find((r) => r.id === res.run.id);
      expect(row?.lastErrorCode).not.toBe('memory-guard');
    } finally {
      resetDeps();
      stopLocalRun(res.run.id);
      alivePids.add(FAKE_PID);
    }
  });
});

describe('previewLocalLaunch', () => {
  test('llama.cpp: the full argv the launch would spawn, and nothing spawned', async () => {
    const before = spawnCalls.length;
    const res = await previewLocalLaunch({ modelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 4096, ngl: 7 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.command.processes).toHaveLength(1);
    const proc = res.command.processes[0];
    expect(proc.cmd).toContain('llama-server');
    expect(proc.args[proc.args.indexOf('-m') + 1]).toBe(path.join(modelsRoot(), 'tiny-llama.gguf'));
    expect(proc.args[proc.args.indexOf('-c') + 1]).toBe('4096');
    expect(proc.args[proc.args.indexOf('-ngl') + 1]).toBe('7');
    expect(proc.args[proc.args.indexOf('--port') + 1]).toBe(String(res.command.port));
    expect(spawnCalls.length).toBe(before);
  });

  test.skipIf(!strataPluginAvailable())('strata: names the generated config without writing it', async () => {
    const moe = seedStrataModel();
    const before = spawnCalls.length;
    const res = await previewLocalLaunch({ modelId: moe.id, engine: 'strata', options: { ctx: 4096 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const proc = res.command.processes[0];
    expect(proc.cmd).toBe(moe.ws.python);
    expect(proc.args[0]).toBe(moe.ws.entry);
    expect(proc.args.slice(1, 4)).toEqual(['--engine', 'strata', '--config']);
    const configPath = proc.args[4];
    expect(configPath).toContain(path.join('strata', 'configs'));
    expect(path.basename(configPath)).toBe('qwen3next-ctx4096.json');
    // A preview must not leave a config the operator never launched.
    expect(fs.existsSync(configPath)).toBe(false);
    // ...but the argv is only `--config <file>`, so the preview carries the
    // bytes the launch would write — that is the engine command line itself.
    expect(proc.derived).toHaveLength(1);
    expect(proc.derived?.[0]?.path).toBe(configPath);
    const written = JSON.parse(proc.derived?.[0]?.content ?? '{}') as { exe?: string; args?: string[]; cwd?: string };
    expect(typeof written.exe).toBe('string');
    expect(written.cwd).toBe(moe.ws.workspace);
    expect(written.args).toContain('--max-context');
    expect(written.args?.[(written.args?.indexOf('--max-context') ?? -1) + 1]).toBe('4096');
    expect(spawnCalls.length).toBe(before);
  });

  test.skipIf(!strataPluginAvailable())('a model the engine cannot serve returns the launch refusal', async () => {
    const res = await previewLocalLaunch({ modelId, engine: 'strata' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('engine-cannot-serve');
      expect(res.error).toContain('dedicated packs');
    }
  });

  test('llama.cpp: a paired drafter rides the argv when it matches', async () => {
    const draftModelId = seedDraftPair({ targetVocab: 32, draftVocab: 32 });
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const args = res.command.processes[0].args;
    expect(args[args.indexOf('--spec-type') + 1]).toBe('draft-eagle3');
    expect(args).toContain('-md');
    expect(args[args.indexOf('-md') + 1]).toContain('eagle3');
  });

  test('llama.cpp: Auto drops a drafter for another tokenizer instead of failing', async () => {
    // Auto is a bonus, not an operator instruction: a file llama.cpp cannot
    // load must not turn the launch into a failure when no draft still works.
    const draftModelId = seedDraftPair({ targetVocab: 32, draftVocab: 24 });
    const before = spawnCalls.length;
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const args = res.command.processes[0].args;
    expect(args).not.toContain('--spec-type');
    expect(args).not.toContain('-md');
    expect(spawnCalls.length).toBe(before);
  });

  test('llama.cpp: Auto falls through a mismatched drafter to the next priority', async () => {
    // DFlash2 outranks EAGLE-3, but a tokenizer mismatch is decisive: the scan
    // must drop the DFlash2 file and the launch use the matching EAGLE-3 one.
    const draftModelId = seedDraftPair({
      targetVocab: 32,
      draftVocab: 32,
      extraDraft: { name: 'dflash2', vocab: 24 },
    });
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const args = res.command.processes[0].args;
    expect(args[args.indexOf('--spec-type') + 1]).toBe('draft-eagle3');
    expect(args[args.indexOf('-md') + 1]).toContain('eagle3');
    expect(args.join(' ')).not.toContain('dflash2');
  });

  test('llama.cpp: a STORED drafter for another tokenizer is refused before spawn', async () => {
    // The operator picked this type/file, so silence would claim a drafter the
    // launch is not loading; name the mismatch instead.
    const draftModelId = seedDraftPair({ targetVocab: 32, draftVocab: 24, storedDraft: true });
    const before = spawnCalls.length;
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('vocabulary does not match');
    expect(spawnCalls.length).toBe(before);
  });

  test('llama.cpp: a vanished AUTO-paired drafter drops out instead of blocking the launch', async () => {
    // Auto means "use what is there". The pairing is re-read on the request
    // path, so a deleted head simply stops being a candidate — an optional
    // bonus must not turn a launch into a failure.
    const draftModelId = seedDraftPair({ targetVocab: 32, missingDraft: true });
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const args = res.command.processes[0].args;
    expect(args).not.toContain('--spec-type');
    expect(args).not.toContain('-md');
  });

  test('llama.cpp: a STORED draft path that vanished still fails the preflight', async () => {
    // The operator typed this path. Reporting the missing file beats silently
    // launching without the drafter they asked for.
    const gone = path.join(modelsRoot(), 'gone', 'eagle3.gguf');
    const draftModelId = seedDraftPair({
      targetVocab: 32,
      missingDraft: true,
      profile: { specType: 'draft-eagle3', draftModel: gone },
    });
    const res = await previewLocalLaunch({ modelId: draftModelId, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('profile-path-missing');
      expect(res.error).toContain('eagle3');
    }
  });
});

/** Write a companion GGUF beside the models root and register it on a row. A
 *  control vector that does not fit is NOT fatal for llama.cpp, so the only
 *  place the mismatch can be seen is the run log — these tests hold that line
 *  and the argv that carries the file. */
function seedCompanion(opts: {
  modelId: string;
  role: 'control' | 'lora';
  name: string;
  gguf: ReturnType<typeof buildGguf>;
}): string {
  const relative = `companions/${opts.name}`;
  const absolute = path.join(modelsRoot(), ...relative.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, opts.gguf);
  const stateFile = path.join(modelsRoot(), 'installed.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, any>;
  const row = state[opts.modelId];
  row.companions = [
    ...(row.companions ?? []),
    { repo: 'acme/companions', path: relative, role: opts.role, parts: [{ path: relative, size: fs.statSync(absolute).size }] },
  ];
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return absolute;
}

describe('companion artefacts reach the launch', () => {
  test('llama.cpp: an installed control vector is in the argv', async () => {
    const model = seedDraftPair({ targetVocab: 32 });
    const cvec = seedCompanion({
      modelId: model,
      role: 'control',
      name: 'cvec-style.gguf',
      gguf: buildGguf([
        { key: 'general.architecture', type: 'string', value: 'controlvector' },
        { key: 'controlvector.layer_count', type: 'uint32', value: 8 },
      ]),
    });
    const res = await previewLocalLaunch({ modelId: model, engine: 'llamacpp', target: 'cpu', options: { ctx: 2048 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const args = res.command.processes[0].args;
    const flag = args.indexOf('--control-vector');
    expect(flag).toBeGreaterThan(-1);
    expect(args[flag + 1]).toBe(cvec);
  });

  test('llama.cpp: a vector with more layers than the model is named in the run log', async () => {
    // The engine serves unsteered instead of failing, so silence would look
    // exactly like a working vector.
    const model = seedDraftPair({ targetVocab: 32 });
    seedCompanion({
      modelId: model,
      role: 'control',
      name: 'cvec-too-deep.gguf',
      gguf: buildGguf([
        { key: 'general.architecture', type: 'string', value: 'controlvector' },
        { key: 'controlvector.layer_count', type: 'uint32', value: 99 },
      ]),
    });
    // The registry stores the header facts the launch reads; a freshly hand-
    // seeded row has none until the scan runs.
    rescanModelMeta(model);
    const res = await startLocalRun({ modelId: model, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    const lines = runLogs(res.run.id).map((line) => line.text);
    expect(lines.some((text) => text.includes('[controls] llama.cpp will skip 1 control vector'))).toBe(true);
    expect(lines.some((text) => text.includes('99 layers') && text.includes('32'))).toBe(true);
    expect(stopLocalRun(res.run.id).ok).toBe(true);
  });

  test('llama.cpp: a GGUF with no chat template says so once per launch', async () => {
    // The model still serves — on a guessed format — so the run log is the only
    // place an operator learns why the replies look mis-prompted.
    rescanModelMeta(modelId);
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    const lines = runLogs(res.run.id).map((line) => line.text);
    expect(lines.some((text) => text.includes('[template]') && text.includes('no tokenizer.chat_template'))).toBe(true);
    expect(stopLocalRun(res.run.id).ok).toBe(true);
  });

  test('llama.cpp: a model that CARRIES a chat template stays quiet', async () => {
    const slug = `tiny-tpl-${Date.now()}`;
    const dir = path.join(modelsRoot(), 'local-import', slug);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${slug}.gguf`);
    fs.writeFileSync(file, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.block_count', type: 'uint32', value: 32 },
      { key: 'tokenizer.ggml.model', type: 'string', value: 'gpt2' },
      { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['a', 'b'] },
      { key: 'tokenizer.chat_template', type: 'string', value: '{% for m in messages %}{{ m.content }}{% endfor %}' },
    ]));
    const id = `local-import/${path.basename(file)}`;
    const stateFile = path.join(modelsRoot(), 'installed.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, any>;
    state[id] = { id, repo: 'local-import', filename: path.basename(file), filePath: file, size: fs.statSync(file).size, downloadedAt: Date.now() };
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    rescanModelMeta(id);
    const res = await startLocalRun({ modelId: id, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    const lines = runLogs(res.run.id).map((line) => line.text);
    expect(lines.some((text) => text.startsWith('[template]'))).toBe(false);
    expect(stopLocalRun(res.run.id).ok).toBe(true);
  });
});

describe('status lifecycle', () => {
  test('health poll migrates starting → ready; stop kills by pid', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    healthy = true;
    const rows = await listLocalRuns();
    const row = rows.find((r) => r.id === res.run.id);
    expect(row?.status).toBe('ready');
    expect(row?.readyAt).toBeGreaterThan(0);
    killed = [];
    expect(stopLocalRun(res.run.id).ok).toBe(true);
    expect(killed).toContain(FAKE_PID);
    const after = await listLocalRuns();
    expect(after.find((r) => r.id === res.run.id)?.status).toBe('stopped');
    const log = runLogs(res.run.id);
    expect(log.some((line) => line.text.includes('ready'))).toBe(true);
  });

  test('a crash within budget restarts and counts', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu', options: { autoRestart: true } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const handler = exitHandlers[exitHandlers.length - 1];
    handler(1); // crash: non-zero exit
    // The crashed pid is reaped but the run is mid-restart: keep it alive-ish
    // and unhealthy so the poll shows the restart state, not a death verdict.
    alivePids.add(FAKE_PID);
    healthy = false;
    const rows = await listLocalRuns();
    const row = rows.find((r) => r.id === res.run.id);
    expect(row?.status).toBe('starting');
    expect(row?.restarts).toBe(1);
    expect(row?.lastError).toContain('restart 1/');
    // Still owned: the monitor must not offer a delete that the backend refuses
    // with run-live, and a crash mid-restart is not a failed record.
    const refused = deleteLocalRun(res.run.id);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('run-live');
    // Stop before the 2s respawn timer fires so it no-ops.
    stopLocalRun(res.run.id);
    healthy = true;
  });

  test('an unexpected zero exit still crash-restarts when autoRestart is on', async () => {
    // Any exit the operator did not ask for is an unexpected exit; a server
    // that exits with code 0 has still stopped serving. Only a stop request
    // (which closes the row `stopping` before killing) suppresses the restart.
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu', options: { autoRestart: true } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    exitHandlers[exitHandlers.length - 1]?.(0);
    const row = (await listLocalRuns()).find((r) => r.id === res.run.id);
    expect(row?.status).toBe('starting');
    expect(row?.restarts).toBe(1);
    expect(row?.lastErrorCode).toBe('crashed-restarting');
    expect(row?.pid ?? null).toBeNull();
    expect(stopLocalRun(res.run.id).ok).toBe(true);
  });

  test('a crash-restart re-triggers the readiness window (the load-timeout guard must not kill it)', async () => {
    // The guard in listLocalRuns() measures `Date.now() - startedAt`. A model
    // that had been serving for hours and then crashed is ALREADY past the
    // 10-minute budget, so without a fresh window its respawned engine would be
    // killed on the next poll with "load timed out" — a restart that can never
    // succeed.
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu', options: { autoRestart: true } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const handler = exitHandlers[exitHandlers.length - 1];
    const before = Date.now();
    handler(1);
    alivePids.add(FAKE_PID);
    healthy = false;
    const row = (await listLocalRuns()).find((r) => r.id === res.run.id);
    expect(row?.status).toBe('starting');
    expect(row?.startedAt).toBeGreaterThanOrEqual(before);
    expect(row?.readyAt).toBeUndefined();
    // Not killed as a timeout, even though the ORIGINAL launch is old.
    expect(row?.lastErrorCode).toBe('crashed-restarting');
    stopLocalRun(res.run.id);
    healthy = true;
  });

  test('a failed start can be deleted, and so can an engine that exited', async () => {
    applyRunnerDeps(() => {
      throw new Error('boom');
    });
    try {
      const spawned = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
      expect(spawned.ok).toBe(false);
      const failed = (await listLocalRuns()).find((run) => run.lastErrorCode === 'spawn-failed');
      expect(failed?.status).toBe('failed');
      expect(deleteLocalRun(failed!.id)).toEqual({ ok: true });
      expect((await listLocalRuns()).some((run) => run.id === failed!.id)).toBe(false);
    } finally {
      applyRunnerDeps();
    }

    const exited = await startLocalRun({
      modelId,
      engine: 'llamacpp',
      target: 'cpu',
      options: { autoRestart: false },
    });
    expect(exited.ok).toBe(true);
    if (!exited.ok) return;
    exitHandlers[exitHandlers.length - 1]?.(1);
    const row = (await listLocalRuns()).find((run) => run.id === exited.run.id);
    expect(row?.status).toBe('failed');
    expect(row?.lastErrorCode).toBe('engine-exited');
    expect(deleteLocalRun(exited.run.id)).toEqual({ ok: true });
  });

  test('a poll during the restart gap does not turn the run into a failed record', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu', options: { autoRestart: true } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.delete(FAKE_PID);
    exitHandlers[exitHandlers.length - 1]?.(1);
    const row = (await listLocalRuns()).find((run) => run.id === res.run.id);
    expect(row?.status).toBe('starting');
    expect(row?.lastErrorCode).toBe('crashed-restarting');
    const refused = deleteLocalRun(res.run.id);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('run-live');
    stopLocalRun(res.run.id);
    alivePids.add(FAKE_PID);
  });

  test('a stop during launch-plan resolution leaves no unowned engine process', async () => {    // `spawnFor` awaits the engine's launch plan (port allocation, GGUF
    // metadata). A stop/delete landing in that gap closes the row at once;
    // the resumed launch must not spawn an engine the console says is stopped
    // — nothing would own or later stop it.
    let releasePlan: (value: unknown) => void = () => undefined;
    const planGate = new Promise<unknown>((resolve) => { releasePlan = resolve; });
    let spawns = 0;
    setLocalRunnerDepsForTests({
      buildPlanImpl: () => planGate as Promise<never>,
      spawnImpl: () => {
        spawns += 1;
        return fakeChild(55590);
      },
      killTreeImpl: (pid) => {
        killed.push(pid);
        alivePids.delete(pid);
        return true;
      },
      pidAliveImpl: (pid) => alivePids.has(pid),
      healthProbe: async () => true,
      readyTimeoutMs: 60_000,
      pollIntervalMs: 5,
    });
    let runId: string | null = null;
    try {
      const before = new Set(Object.keys(JSON.parse(fs.readFileSync(runsStateFile(), 'utf8')) as Record<string, unknown>));
      const starting = startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const state = JSON.parse(fs.readFileSync(runsStateFile(), 'utf8')) as Record<string, { status?: string }>;
        const fresh = Object.keys(state).find((id) => !before.has(id) && state[id].status === 'starting');
        if (fresh) {
          runId = fresh;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(runId).not.toBeNull();
      expect(stopLocalRun(runId!).ok).toBe(true);
      releasePlan([]);
      const result = await starting;
      expect(result.ok).toBe(false);
      expect(spawns).toBe(0);
      const row = (await listLocalRuns()).find((r) => r.id === runId);
      expect(row?.status).toBe('stopped');
      expect(row?.pid ?? null).toBeNull();
    } finally {
      releasePlan([]);
      if (runId) stopLocalRun(runId);
      resetDeps();
    }
  });
});

describe('boot sweep', () => {
  const base = (id: string, pid: number, status: LocalRun['status'], port: number): LocalRun => ({
    id,
    modelId,
    engine: 'llamacpp',
    target: 'cpu',
    binary: '/x/llama-server.exe',
    host: '127.0.0.1',
    port,
    pid,
    status,
    ctx: 8192,
    ngl: 0,
    options: { ...DEFAULT_RUN_OPTIONS },
    startedAt: Date.now() - 60_000,
    restarts: 0,
    apiPath: '/v1',
  });

  function seedRunRecord(record: LocalRun): void {
    fs.mkdirSync(path.dirname(runsStateFile()), { recursive: true });
    const existing = JSON.parse(fs.readFileSync(runsStateFile(), 'utf8')) as Record<string, LocalRun>;
    existing[record.id] = record;
    fs.writeFileSync(runsStateFile(), `${JSON.stringify(existing, null, 2)}\n`);
  }

  test('a pid-alive survivor is adopted — even when its endpoint is deaf at boot time', async () => {
    // The readiness contract: llama-server answers /health 503 while loading,
    // and Strata's server.py does not bind its port before the engine is
    // READY (ADR-0045 §12). A boot probe over a cold model previously
    // tombstoned exactly this row as gateway-restarted.
    const survivor = base('run-restore-alive', 55501, 'ready', 4990);
    seedRunRecord(survivor);
    alivePids.add(55501);
    healthy = false;
    await restoreLocalRuns();

    // Adopted on the pid alone: re-enters `starting`, the readiness poll
    // resumes, and only then does it flip back to ready.
    let row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('starting');
    healthy = true;
    row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('ready');
    expect(runLogs(survivor.id).some((line) => line.text.includes('adopted'))).toBe(true);
    // Cleanup: stop the adopted run so the sync teardown leaves it alone.
    stopLocalRun(survivor.id);
  });

  test('a survivor closed by the previous lifetime loses its tombstone on adoption', async () => {
    const survivor = base('run-restore-tombstone', 55521, 'starting', 4991);
    survivor.lastErrorCode = 'gateway-restarted';
    survivor.lastError = 'gateway restarted while the engine was running';
    seedRunRecord(survivor);
    alivePids.add(55521);
    healthy = false;
    await restoreLocalRuns();

    let row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('starting');
    expect(row?.lastErrorCode).toBeUndefined();
    healthy = true;
    row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('ready');
    stopLocalRun(survivor.id);
  });

  test('an adopted survivor that dies later is crash-restarted under the same budget', async () => {
    // Adopted rows have no Node child handle, so their death is observed by
    // the runs-list poll. With autoRestart on it must enter the same
    // crash-restart flow as a spawned child instead of silently closing.
    const survivor = base('run-adopted-crash', 55581, 'ready', 4995);
    survivor.options = { ...DEFAULT_RUN_OPTIONS, autoRestart: true };
    seedRunRecord(survivor);
    alivePids.add(55581);
    healthy = true;
    await restoreLocalRuns();
    let row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('ready');

    alivePids.delete(55581);
    row = (await listLocalRuns()).find((r) => r.id === survivor.id);
    expect(row?.status).toBe('starting');
    expect(row?.restarts).toBe(1);
    expect(row?.lastErrorCode).toBe('crashed-restarting');
    expect(row?.pid ?? null).toBeNull();

    // Stop before the respawn timer fires: the pending restart is cancelled.
    expect(stopLocalRun(survivor.id).ok).toBe(true);
    alivePids.add(FAKE_PID);
  });

  test('a record whose process is gone is closed, not adopted', async () => {
    const dead = base('run-restore-dead', 55531, 'starting', 4992);
    seedRunRecord(dead);
    await restoreLocalRuns();

    const row = (await listLocalRuns()).find((r) => r.id === dead.id);
    expect(row?.status).toBe('failed');
    expect(row?.lastErrorCode).toBe('gateway-restarted');
    expect(deleteLocalRun(dead.id).ok).toBe(true);
  });

  test('a RECYCLED pid is not adopted, and the record stops pointing at it', async () => {
    // The dangerous case: the gateway was killed, the engine died with it, and
    // the OS reused that pid for an unrelated process. Adopting on "pid is
    // alive" alone would make the console claim — and a later Stop kill with
    // `taskkill /T` — a stranger's process tree.
    const survivor = base('run-restore-recycled', 55551, 'ready', 4994);
    seedRunRecord(survivor);
    alivePids.add(55551);
    setLocalRunnerDepsForTests({
      pidAliveImpl: (pid) => alivePids.has(pid),
      processCommandLineImpl: () => 'C:\\Windows\\System32\\notepad.exe',
      healthProbe: async () => true,
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      readyTimeoutMs: 5_000,
      pollIntervalMs: 5,
      readoptIntervalMs: 30_000,
    });
    try {
      await restoreLocalRuns();
      const row = (await listLocalRuns()).find((r) => r.id === survivor.id);
      expect(row?.status).toBe('failed');
      // The pid is DROPPED: a tombstone must not keep a handle on a stranger.
      expect(row?.pid ?? null).toBeNull();
      expect(String(row?.lastError)).toContain('another process');
      // And a stop on that row never reaches taskkill for it.
      stopLocalRun(survivor.id);
      expect(killed).not.toContain(55551);
    } finally {
      resetDeps();
    }
  });

  test('stop leaves a recycled pid alone instead of killing a stranger', async () => {
    // The same rule on the stop path: the child EXITED but this process never
    // observed the exit (a hitched handle), so the OS reused its pid. The
    // `children` entry still exists, which is exactly why its presence cannot
    // be trusted as proof of identity.
    const child = { pid: 55561, exitCode: null as number | null, killed: false, on() {}, stdout: { on() {} }, stderr: { on() {} } };
    applyRunnerDeps(() => child);
    const run = await startLocalRun({ modelId, engine: 'llamacpp', options: { ...DEFAULT_RUN_OPTIONS } });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    // The exit nobody saw, then the pid's reuse by something else.
    child.exitCode = 1;
    setLocalRunnerDepsForTests({
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      pidAliveImpl: () => true,
      processCommandLineImpl: () => 'C:\\Windows\\System32\\notepad.exe',
      healthProbe: async () => true,
      readyTimeoutMs: 5_000,
      pollIntervalMs: 5,
    });
    try {
      const stopped = stopLocalRun(run.run.id);
      expect(stopped.ok).toBe(true);
      // The record closes, but no process was touched…
      expect(killed).not.toContain(55561);
      // …and it no longer holds a pid a later action could act on.
      const row = (await listLocalRuns()).find((r) => r.id === run.run.id);
      expect(row?.pid ?? null).toBeNull();
      expect(runLogs(run.run.id).some((line) => line.text.includes('no longer looks like this engine'))).toBe(true);
    } finally {
      resetDeps();
    }
  });

  test('the load-timeout guard does not kill a pid that no longer proves it is ours', async () => {
    // The same enemy as stop, on the branch the console reaches by itself: the
    // guard awaits the health probe, so an adopted row whose engine died in that
    // window has had time to lose its pid to the OS. `taskkill /T` there would
    // take a stranger's process tree down.
    //
    // The child handle is hitched (the exit was never observed), which is
    // exactly why its presence cannot be trusted as proof of identity.
    const child = { pid: 55571, exitCode: null as number | null, killed: false, on() {}, stdout: { on() {} }, stderr: { on() {} } };
    applyRunnerDeps(() => child);
    const run = await startLocalRun({ modelId, engine: 'llamacpp', options: { ...DEFAULT_RUN_OPTIONS } });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    const startedPid = child.pid;
    // The exit nobody saw, then the pid's reuse by something else.
    child.exitCode = 1;
    setLocalRunnerDepsForTests({
      spawnImpl: () => fakeChild(55572),
      pidAliveImpl: () => true,
      processCommandLineImpl: () => 'C:\\Windows\\System32\\notepad.exe',
      healthProbe: async () => false,
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      // Already past the window on the very next poll.
      readyTimeoutMs: 0,
      pollIntervalMs: 5,
    });
    try {
      const row = (await listLocalRuns()).find((r) => r.id === run.run.id);
      expect(row?.status).toBe('failed');
      expect(row?.lastErrorCode).toBe('load-timeout');
      expect(killed).not.toContain(startedPid);
      // The row must not keep pointing at a pid it could not prove.
      expect(row?.pid ?? null).toBeNull();
      expect(runLogs(run.run.id).some((line) => line.text.includes('no longer looks like this engine'))).toBe(true);
    } finally {
      resetDeps();
    }
  });
});

describe('run logs', () => {
  test('reading an unknown id mints no ring and answers empty', () => {
    // The drawer polls whatever id the console holds; an unknown one must not
    // grow the in-memory ring map until the next sweep.
    expect(runLogs('run-does-not-exist-0')).toEqual([]);
    // An id that cannot be a run at all is refused just as quietly.
    expect(runLogs('../../etc/passwd')).toEqual([]);
  });
});

describe('readopt window', () => {
  test('a closed gateway-restarted row re-adopts once its engine answers', async () => {
    // A row an OLD sweep closed while the engine was still loading: nothing
    // is alive-serving it, it sits `failed` with the tombstone, and the boot
    // sweep skips failed rows. The console poll revives it when both the pid
    // and the endpoint answer again.
    const newest: LocalRun = {
      id: 'run-readopt-newest',
      modelId,
      engine: 'llamacpp',
      target: 'cpu',
      binary: '/x/llama-server.exe',
      host: '127.0.0.1',
      port: 4993,
      pid: 55541,
      status: 'failed',
      lastError: 'gateway restarted while the engine was running',
      lastErrorCode: 'gateway-restarted',
      stoppedAt: Date.now() - 60_000,
      ctx: 8192,
      ngl: 0,
      options: { ...DEFAULT_RUN_OPTIONS },
      startedAt: Date.now() - 120_000,
      restarts: 0,
      apiPath: '/v1',
    };
    const stale = { ...newest, id: 'run-readopt-stale', port: 4994, pid: 55542 };
    fs.mkdirSync(path.dirname(runsStateFile()), { recursive: true });
    const existing = JSON.parse(fs.readFileSync(runsStateFile(), 'utf8')) as Record<string, LocalRun>;
    existing[newest.id] = newest;
    existing[stale.id] = stale;
    fs.writeFileSync(runsStateFile(), `${JSON.stringify(existing, null, 2)}\n`);

    // Dead pids must never be re-adoptable.
    alivePids.add(55541);

    // The first poll flips the surviving one to ready and clears its
    // tombstone; the stale one (dead pid) stays failed.
    healthy = true;
    const rows = await listLocalRuns();
    const revived = rows.find((r) => r.id === newest.id);
    expect(revived?.status).toBe('ready');
    expect(revived?.lastError).toBeUndefined();
    expect(rows.find((r) => r.id === stale.id)?.status).toBe('failed');

    // A repeat poll runs the same probes again — the row is only ever
    // returned once.
    const repeated = (await listLocalRuns()).filter((r) => r.id === newest.id);
    expect(repeated).toHaveLength(1);
    expect(runLogs(newest.id).some((line) => line.text.includes('re-adopted'))).toBe(true);

    // Cleanup: stop the re-adopted run so the sync teardown leaves it alone.
    stopLocalRun(newest.id);
    alivePids.add(55541);
    expect(deleteLocalRun(newest.id).ok).toBe(true);
  });
});

describe('failed-launch log snapshot', () => {
  test('the engine lines survive a gateway restart, and deleting the run removes them', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    appendRunLog(res.run.id, 'stderr', 'ggml_cuda: out of memory');
    // A gateway line is the failure marker (exit, spawn error, timeout) and
    // flushes the ring immediately — the stderr above is already in it.
    appendRunLog(res.run.id, 'gateway', 'process exited (code 1)');
    const file = path.join(getOcrHomeDir(), 'engines', 'run-logs', `${res.run.id}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8')) as { text: string }[];
    expect(disk.some((line) => line.text.includes('out of memory'))).toBe(true);

    // An id this process has never logged replays from the snapshot alone,
    // which is what the next boot's drawer does.
    const replayId = 'run-replay-oom';
    const replayFile = path.join(getOcrHomeDir(), 'engines', 'run-logs', `${replayId}.json`);
    fs.mkdirSync(path.dirname(replayFile), { recursive: true });
    fs.writeFileSync(replayFile, JSON.stringify([
      { id: 'r-1', ts: 1, stream: 'stderr', text: 'ggml_cuda: out of memory' },
    ]));
    expect(runLogs(replayId).map((line) => line.text)).toEqual(['ggml_cuda: out of memory']);

    stopLocalRun(res.run.id);
    alivePids.add(FAKE_PID);
    expect(deleteLocalRun(res.run.id).ok).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('exit teardown', () => {
  test('stopSpawnedLocalRunsSync kills only spawned children', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    alivePids.add(FAKE_PID);
    killed = [];
    stopSpawnedLocalRunsSync();
    expect(killed).toContain(FAKE_PID);
    stopLocalRun(res.run.id);
  });

  test('stopLocalRun restores starting status (never promotes to ready) if killTree fails', async () => {
    const res = await startLocalRun({ modelId, engine: 'llamacpp', target: 'cpu' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.run.status).toBe('starting');
    alivePids.add(FAKE_PID);
    setLocalRunnerDepsForTests({
      killTreeImpl: () => false,
      pidAliveImpl: (pid) => alivePids.has(pid),
      processCommandLineImpl: () => 'llama-server --port 55501 --model fixture.gguf',
    });
    const stopped = stopLocalRun(res.run.id);
    expect(stopped.ok).toBe(false);
    expect(res.run.status).toBe('starting');
    // Restore default deps and clean up
    applyRunnerDeps();
    stopLocalRun(res.run.id);
  });
});
