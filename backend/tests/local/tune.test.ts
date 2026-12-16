/**
 * "Tune this model" (ADR-0045's measurement section) and the console's
 * "measure speed" probe.
 *
 * The risky half of a tune is not the measuring (a fixed prompt through the
 * engine's own surface) — it is the SAVE step and the cleanup contract, both of
 * which fail silently:
 *
 * - a gateway-placement engine (llama.cpp) keeps no ctx in its profile, so a
 *   tune must report `persisted: false` instead of claiming a save the next
 *   launch contradicts;
 * - a cancelled tune must not leave a candidate's launch serving as the model's
 *   "real" configuration.
 *
 * The engine double is registered at runtime (`registerEngine`) — the same shape
 * `engine-registry.test.ts` uses — so the real runner, model store and tune job
 * run with no engine binary and no HTTP server.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import {
  registerEngine,
  engineById,
  unregisterEngine,
  writeInstalledEngines,
  type EngineDef,
} from '../../src/local/engines.js';
import type { EngineProfileSpec, EngineRunControls } from '../../src/local/engine-runtime.js';
import { benchmarkFor, launchDefaultsFor, modelsRoot, profileFor, readInstalledModels, setEngineProfile, setLaunchDefaults } from '../../src/local/model-store.js';
import { setStorageProbeForTests } from '../../src/local/storage.js';
import {
  activeRunFor,
  benchmarkLocalRun,
  DEFAULT_RUN_OPTIONS,
  setLocalRunnerDepsForTests,
  startLocalRun,
  stopLocalRun,
  stopSpawnedLocalRunsSync,
} from '../../src/local/runner.js';
import { cancelTuneJob, getTuneJob, startTuneJob, setTuneDepsForTests, type TuneJob } from '../../src/local/tune.js';

/** An engine whose profile KEEPS the two numbers a tune writes. */
const KEEPER = 'stub-tune-keeper';
/** An engine whose profile drops them (the llama.cpp shape: launch-form only). */
const DROPPER = 'stub-tune-dropper';
/** An engine that also declares the drafter axis, so `axes.drafting` applies. */
const AXED = 'stub-tune-axed';
/** Keeps the drafter choice, cannot keep ctx / mode. */
const AXIS_ONLY = 'stub-tune-axis-only';
/** Offers the drafter switch but its normalizer drops the choice. */
const AXED_UNKEPT = 'stub-tune-axed-unkept';
/** Auto ctx above the ladder rungs (32768), so the smaller-ctx candidates exist. */
const LADDER = 'stub-tune-ladder';
/** Auto 32768 but refuses ONE rung (8192) — the "this card cannot hold it" case. */
const PARTIAL = 'stub-tune-partial';
/** Refuses every launch: no candidate can be measured. */
const REFUSER = 'stub-tune-refuser';
/** Two installed builds (cpu + gpu), so "the picked target" is expressible. */
const MULTI = 'stub-tune-multi';
/** Engine-owned and ignores the resource switch: the console hides the switch
 *  for such an engine, so Tune must not buy a second identical load for it. */
const NOMODE = 'stub-tune-nomode';

const alivePids = new Set<number>();
/** The argv of every main-process spawn, so a test can prove what a launch was
 *  actually handed (the remembered form's extra arguments, for one). */
const spawnedArgv: string[][] = [];
/** Every MULTI launch's target + binary, in order. */
const multiLaunches: Array<{ target?: string; binary?: string }> = [];
/** Each spawn gets a FRESH pid, like the OS does: `stopLocalRun` kills the pid
 *  it was given, so a reused constant would make the next candidate look dead. */
let nextPid = 55_000;

function spawnTracked(_cmd?: string, args?: string[]): { pid: number; on(): void; stdout: { on(): void }; stderr: { on(): void } } {
  nextPid += 1;
  alivePids.add(nextPid);
  if (Array.isArray(args)) spawnedArgv.push(args);
  const pid = nextPid;
  return { pid, on() {}, stdout: { on() {} }, stderr: { on() {} } };
}

function stubEngine(
  id: string,
  name: string,
  profile: EngineProfileSpec,
  onPlan?: (facts: { profile?: unknown; ctx: number; target?: string; binary?: string; options?: { extraArgs?: string[] } }) => void,
  autoCtx = 4096,
  /** A context this engine refuses at plan time (the machine-shape refusal:
   *  the engine owns the split, so the planner cannot pre-compute the fit).
   *  `true` refuses every launch. */
  refuseCtx?: number | boolean,
  declaredTargets?: ReturnType<EngineDef['targets']>,
  /** What this engine declares it consumes; the resource switch counts as a
   *  real axis only when `resources: true` (the console's rule). */
  accepts?: EngineRunControls,
): EngineDef {
  return {
    id,
    name,
    repo: 'example/stub-tune',
    description: 'test double',
    binaryNames: [`${id}-server`],
    targets: () => declaredTargets ?? [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    runtime: {
      placement: 'engine',
      accepts: accepts ?? { ngl: false, kv: false, spec: false, vision: false, resources: true },
      serves: ({ modelPath }) => (
        modelPath.endsWith('.stub')
          ? { serves: true, family: true }
          : { serves: false, reason: 'the stub engine loads .stub files only' }
      ),
      // Auto ctx is the engine's own answer (no planner, no vendor probe), so
      // the candidate list is deterministic: the same ctx in both modes.
      resolveCtx: ({ requested, profile }) => {
        if (requested > 0) return requested;
        const kept = (profile ?? {}) as { maxContext?: unknown };
        return typeof kept.maxContext === 'number' ? kept.maxContext : autoCtx;
      },
      spawnPlan: async (facts) => {
        onPlan?.(facts);
        if (refuseCtx === true || (typeof refuseCtx === 'number' && facts.ctx === refuseCtx)) {
          return { error: `this card cannot hold a ${facts.ctx}-token context` };
        }
        return [{
          key: facts.runId,
          cmd: facts.binary,
          // The remembered form's extra arguments ride the real argv, so the
          // spawn seam can prove a candidate was measured with the operator's
          // own settings.
          args: ['--listen', String(facts.port), ...(facts.options?.extraArgs ?? [])],
          cwd: path.dirname(facts.binary),
          aux: false,
        }];
      },
      profile,
    },
  };
}

const KEEPER_PROFILE: EngineProfileSpec = {
  intro: 'localModels.strataProfileIntro',
  groups: [],
  normalize: (raw) => {
    const src = (raw ?? {}) as Record<string, unknown>;
    const profile: Record<string, unknown> = {};
    if (typeof src.maxContext === 'number') profile.maxContext = src.maxContext;
    if (src.resourceMode === 'work' || src.resourceMode === 'performance') profile.resourceMode = src.resourceMode;
    return { ok: true, profile };
  },
  paths: () => [],
  describe: () => ({ argv: [], features: [] }),
};

/** Keeps everything a tune can save, including the drafter choice. */
const AXED_PROFILE: EngineProfileSpec = {
  intro: 'localModels.strataProfileIntro',
  groups: [],
  // The run form offers the drafter switch, so Tune can search it.
  fieldsFor: () => [{
    id: 'drafting',
    label: 'localModels.runSpec',
    fields: [{
      key: 'drafting',
      label: 'localModels.runSpec',
      kind: 'select',
      runPageOwned: true,
      options: [
        { value: 'mtp', label: 'MTP' },
        { value: 'off', label: 'off' },
      ],
    }],
  }],
  normalize: (raw) => {
    const src = (raw ?? {}) as Record<string, unknown>;
    const profile: Record<string, unknown> = {};
    if (typeof src.maxContext === 'number') profile.maxContext = src.maxContext;
    if (src.resourceMode === 'work' || src.resourceMode === 'performance') profile.resourceMode = src.resourceMode;
    if (src.drafting === 'mtp' || src.drafting === 'dflash2' || src.drafting === 'off') profile.drafting = src.drafting;
    return { ok: true, profile };
  },
  paths: () => [],
  describe: () => ({ argv: [], features: [] }),
};

/** Keeps the drafter choice but NOT ctx / mode (the llama.cpp shape, for an axis). */
const AXIS_ONLY_PROFILE: EngineProfileSpec = {
  intro: 'localModels.strataProfileIntro',
  groups: [],
  fieldsFor: AXED_PROFILE.fieldsFor,
  normalize: (raw) => {
    const src = (raw ?? {}) as Record<string, unknown>;
    const profile: Record<string, unknown> = {};
    if (src.drafting === 'mtp' || src.drafting === 'dflash2' || src.drafting === 'off') profile.drafting = src.drafting;
    return { ok: true, profile };
  },
  paths: () => [],
  describe: () => ({ argv: [], features: [] }),
};

/** Offers the drafter switch but its normalizer DROPS the choice (drift). */
const AXED_UNKEPT_PROFILE: EngineProfileSpec = {
  intro: 'localModels.strataProfileIntro',
  groups: [],
  fieldsFor: AXED_PROFILE.fieldsFor,
  normalize: KEEPER_PROFILE.normalize,
  paths: () => [],
  describe: () => ({ argv: [], features: [] }),
};

const DROPPER_PROFILE: EngineProfileSpec = {  intro: 'localModels.llamacppProfileIntro',
  groups: [],
  // The llama.cpp shape: the only field its profile keeps is a draft choice, so
  // a launch's ctx / resource mode are NOT storable there.
  normalize: (raw) => {
    const src = (raw ?? {}) as Record<string, unknown>;
    return { ok: true, profile: typeof src.specType === 'string' ? { specType: src.specType } : {} };
  },
  paths: () => [],
  describe: () => ({ argv: [], features: [] }),
};

let modelId = '';
/** A second registry model, so "another model is serving" is expressible. */
let otherModelId = '';
const realFetch = globalThis.fetch;
/** Every profile the AXED engine was actually spawned with, in order. */
const axedLaunchProfiles: Array<Record<string, unknown> | undefined> = [];
/** The resolved ctx of every LADDER launch, in order. */
const ladderLaunchCtx: number[] = [];
/** Chat requests the fake engine served, warmups included. */
let chatCalls = 0;
/** When set, the chat call never answers until its signal aborts. */
let hangChat = false;

/** The runner seams every test in this file launches with (a test that wants a
 *  launch which will NOT stop swaps `killTreeImpl` out and puts this back). */
const RUNNER_DEPS: Parameters<typeof setLocalRunnerDepsForTests>[0] = {
  spawnImpl: spawnTracked,
  killTreeImpl: (pid) => alivePids.delete(pid),
  pidAliveImpl: (pid) => alivePids.has(pid),
  processCommandLineImpl: () => 'stub-tune-server',
  healthProbe: async () => true,
  readyTimeoutMs: 5_000,
};

/** The registry as every test starts: two models, no profiles, no remembered
 *  form. Tests that write a profile must not leak it into the next one — a
 *  stored `maxContext` answers `auto`, which changes the candidate list. */
let fixture: Record<string, unknown> = {};
function seedModels(): void {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(fixture, null, 2)}\n`);
}

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'tune-weights.stub');
  fs.writeFileSync(filePath, 'stub weights');
  modelId = 'local-import/tune-weights.stub';
  const otherPath = path.join(dir, 'tune-other.stub');
  fs.writeFileSync(otherPath, 'stub weights too');
  otherModelId = 'local-import/tune-other.stub';
  fixture = {
    [modelId]: {
      id: modelId,
      repo: 'local-import',
      filename: 'tune-weights.stub',
      filePath,
      size: fs.statSync(filePath).size,
      downloadedAt: Date.now(),
    },
    [otherModelId]: {
      id: otherModelId,
      repo: 'local-import',
      filename: 'tune-other.stub',
      filePath: otherPath,
      size: fs.statSync(otherPath).size,
      downloadedAt: Date.now(),
      // Named, so the refusal can be asserted to name the model the operator
      // sees rather than an internal id.
      name: 'other-weights',
    },
  };
  seedModels();

  const installRoot = path.join(getOcrHomeDir(), 'engines');
  const record = (engine: string) => {
    const installDir = path.join(installRoot, engine, 'v0-cpu');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, `${engine}-server.exe`), '');
    return {
      engine,
      version: 'v0',
      target: 'cpu',
      installDir,
      binaries: [path.join(installDir, `${engine}-server.exe`)],
      installedAt: Date.now(),
    };
  };
  writeInstalledEngines({
    [`${KEEPER}:cpu`]: record(KEEPER),
    [`${DROPPER}:cpu`]: record(DROPPER),
    [`${AXED}:cpu`]: record(AXED),
    [`${AXIS_ONLY}:cpu`]: record(AXIS_ONLY),
    [`${AXED_UNKEPT}:cpu`]: record(AXED_UNKEPT),
    [`${LADDER}:cpu`]: record(LADDER),
    [`${PARTIAL}:cpu`]: record(PARTIAL),
    [`${REFUSER}:cpu`]: record(REFUSER),
    [`${MULTI}:cpu`]: record(MULTI),
    [`${NOMODE}:cpu`]: record(NOMODE),
    // A second installed build for the SAME engine: the runner's default pick
    // prefers it over cpu, so only an explicit target can select the cpu build.
    [`${MULTI}:gpu`]: (() => {
      const installDir = path.join(installRoot, MULTI, 'v0-gpu');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, `${MULTI}-server.exe`), '');
      return {
        engine: MULTI,
        version: 'v0',
        target: 'gpu',
        installDir,
        binaries: [path.join(installDir, `${MULTI}-server.exe`)],
        installedAt: Date.now(),
      };
    })(),
  });

  registerEngine(stubEngine(KEEPER, 'Stub Keeper', KEEPER_PROFILE));
  registerEngine(stubEngine(DROPPER, 'Stub Dropper', DROPPER_PROFILE));
  registerEngine(stubEngine(AXED, 'Stub Axed', AXED_PROFILE, (facts) => {
    axedLaunchProfiles.push(facts.profile as Record<string, unknown> | undefined);
  }));
  registerEngine(stubEngine(AXIS_ONLY, 'Stub Axis Only', AXIS_ONLY_PROFILE, (facts) => {
    axedLaunchProfiles.push(facts.profile as Record<string, unknown> | undefined);
  }));
  registerEngine(stubEngine(AXED_UNKEPT, 'Stub Axed Unkept', AXED_UNKEPT_PROFILE, (facts) => {
    axedLaunchProfiles.push(facts.profile as Record<string, unknown> | undefined);
  }));
  registerEngine(stubEngine(LADDER, 'Stub Ladder', KEEPER_PROFILE, (facts) => {
    ladderLaunchCtx.push(facts.ctx);
  }, 32768));
  registerEngine(stubEngine(PARTIAL, 'Stub Partial', KEEPER_PROFILE, undefined, 32768, 8192));
  registerEngine(stubEngine(REFUSER, 'Stub Refuser', KEEPER_PROFILE, undefined, 32768, true));
  registerEngine(stubEngine(MULTI, 'Stub Multi', KEEPER_PROFILE, (facts) => {
    multiLaunches.push({ target: facts.target, binary: facts.binary });
  }, 4096, undefined, [
    { id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 },
    { id: 'gpu', backend: 'vulkan', label: 'GPU', requires: ['gpu'], approxBytes: 0 },
  ]));
  registerEngine(stubEngine(NOMODE, 'Stub No Mode', KEEPER_PROFILE, undefined, 4096, undefined, undefined, {
    ngl: false, kv: false, spec: false, vision: false,
  }));

  setLocalRunnerDepsForTests(RUNNER_DEPS);
  setTuneDepsForTests({ waitPollMs: 5, stopPollMs: 5 });
});

/** When set, the launch whose profile has the drafter off measures 10x faster,
 *  so the axis candidate wins deterministically. The "speed" is the fake
 *  measurement's only control — no timing, no call order. */
let fasterWhenDrafterOff = false;
beforeEach(() => {
  fasterWhenDrafterOff = false;
  hangChat = false;
  chatCalls = 0;
  axedLaunchProfiles.length = 0;
  ladderLaunchCtx.length = 0;
  spawnedArgv.length = 0;
  multiLaunches.length = 0;
  seedModels();
  // The engine's own OpenAI surface: /v1/models names the model, the chat call
  // reports the token count the tune divides by wall time.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'tune-weights' }] }), { status: 200 });
    }
    chatCalls += 1;
    if (hangChat) {
      // A real fetch rejects when its signal aborts; the fake does the same, so
      // an abort from the console can be proven to reach the request.
      const signal = init?.signal;
      return new Promise<Response>((_, reject) => {
        const fail = () => reject(signal?.reason ?? new Error('aborted'));
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    }
    // The stub engine's `spawnPlan` hook recorded the profile this launch was
    // spawned with, so the fake can "measure" the configuration under test.
    const running = axedLaunchProfiles.at(-1);
    const ctx = ladderLaunchCtx.at(-1);
    let tokens = 64;
    if (fasterWhenDrafterOff && running?.drafting === 'off') tokens = 640;
    // The ladder stub: 8K measures 1.5 % faster, INSIDE the tie band, so the
    // policy below must keep the larger context instead of chasing the number.
    if (ctx === 8192) tokens = 65;
    return new Response(
      JSON.stringify({ id: 'x', choices: [{ message: { content: 'ok' } }], usage: { completion_tokens: tokens } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
});

afterAll(() => {
  stopSpawnedLocalRunsSync();
  setLocalRunnerDepsForTests(null);
  setTuneDepsForTests(null);
  unregisterEngine(KEEPER);
  unregisterEngine(DROPPER);
  unregisterEngine(AXED);
  unregisterEngine(AXIS_ONLY);
  unregisterEngine(AXED_UNKEPT);
  unregisterEngine(LADDER);
  unregisterEngine(PARTIAL);
  unregisterEngine(REFUSER);
  unregisterEngine(MULTI);
  unregisterEngine(NOMODE);
  globalThis.fetch = realFetch;
});

/** Poll the job the way the console does, with a hard ceiling. */
async function settle(job: TuneJob): Promise<TuneJob> {
  const deadline = Date.now() + 15_000;
  let current = job;
  while (current.state === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    current = getTuneJob(job.id) ?? current;
  }
  if (current.state === 'running') {
    throw new Error(`tune did not settle; transcript:\n${current.lines.map((line) => line.text).join('\n')}`);
  }
  return current;
}

describe('tune this model', () => {
  test('a profile-taking engine saves the winner and reports it as persisted', async () => {
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // Two candidates: the auto ctx in both resource modes (4096 is below every
    // ladder rung, so no smaller context is offered).
    expect(job.total).toBe(2);
    expect(job.results).toHaveLength(2);
    expect(job.best).toBeDefined();
    expect(job.persisted).toBe(true);

    const saved = profileFor(readInstalledModels()[modelId]!, KEEPER) as
      | { maxContext?: number; resourceMode?: string }
      | undefined;
    expect(saved?.maxContext).toBe(job.best!.ctx);
    expect(saved?.resourceMode).toBe(job.best!.headroom ? 'work' : 'performance');

    // The winner is left serving, so the operator can use the answer at once.
    const live = activeRunFor(modelId);
    expect(live).not.toBeNull();
    expect(live?.ctx).toBe(job.best!.ctx);
    stopLocalRun(live!.id);
  });

  test('an engine that keeps no ctx reports measured-only but remembers launchDefaults', async () => {
    // Prior operator choices must survive the winner relaunch — Tune only
    // measures ctx/headroom, so seeding from DEFAULT_RUN_OPTIONS would wipe
    // kv / ngl / extraArgs down to stock.
    setLaunchDefaults(modelId, DROPPER, {
      ...DEFAULT_RUN_OPTIONS,
      kvCacheQ8: false,
      ngl: 6,
      extraArgs: ['--verbose'],
    });

    const started = startTuneJob({ modelId, engine: DROPPER, headroom: false });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // The measurement is real, but the engine PROFILE cannot carry the numbers —
    // the job must say so (the console renders the "measured only" note).
    expect(job.persisted).toBe(false);
    expect(profileFor(readInstalledModels()[modelId]!, DROPPER)).toBeUndefined();
    // Host-side launchDefaults still remember the winner so the next visit
    // seeds the form (candidates pass rememberDefaults: false).
    const remembered = launchDefaultsFor(readInstalledModels()[modelId]!, DROPPER);
    expect(remembered?.ctx).toBe(job.best!.ctx);
    expect(remembered?.headroom).toBe(job.best!.headroom);
    expect(remembered?.kvCacheQ8).toBe(false);
    expect(remembered?.ngl).toBe(6);
    expect(remembered?.extraArgs).toEqual(['--verbose']);
    // The relaunch still happens with the winning numbers.
    const live = activeRunFor(modelId);
    expect(live?.ctx).toBe(job.best!.ctx);
    stopLocalRun(live!.id);
  });

  test('the picked build target is the one measured, even when a GPU build exists', async () => {
    // The runner's default pick prefers a non-CPU install; Tune must follow the
    // operator's pick (the run form's engine+target choice) instead of
    // re-deciding which build to measure.
    const started = startTuneJob({ modelId, engine: MULTI, headroom: true, target: 'cpu' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.target).toBe('cpu');
    expect(multiLaunches.length).toBeGreaterThan(0);
    expect(multiLaunches.every((launch) => launch.target === 'cpu')).toBe(true);
    expect(multiLaunches.every((launch) => /v0-cpu/i.test(launch.binary ?? ''))).toBe(true);
    expect(job.lines.some((line) => line.text.includes('· cpu'))).toBe(true);
    // The landing launch is the same build, so Start keeps measuring the same.
    const live = activeRunFor(modelId);
    expect(live?.target).toBe('cpu');
    if (live) stopLocalRun(live.id);
  });

  test('without a pick the engine-default build stays the measured one', async () => {
    const started = startTuneJob({ modelId, engine: MULTI, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.target).toBeUndefined();
    // The pre-existing rule is untouched: a non-CPU install wins when a pick is
    // absent (nothing about the default launch changed).
    expect(multiLaunches.every((launch) => launch.target === 'gpu')).toBe(true);
    const live = activeRunFor(modelId);
    expect(live?.target).toBe('gpu');
    if (live) stopLocalRun(live.id);
  });

  test('an unknown build target is refused before any launch', () => {
    const refused = startTuneJob({ modelId, engine: KEEPER, headroom: true, target: 'tpu' });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe('unknown-target');
    expect(refused.error).toContain('tpu');
    expect(spawnedArgv).toHaveLength(0);
  });

  test('an engine that ignores the resource switch is measured once, not twice under two labels', async () => {
    // The console hides the resource switch unless the engine declares it
    // consumes it (`placement === 'gateway' || accepts.resources === true`).
    // Tuning both modes here would buy a second identical load and label one
    // of them “leave room” — a phantom axis, not a measurement.
    const started = startTuneJob({ modelId, engine: NOMODE, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // 4096 sits below every ladder rung, so the ONE candidate is the plain
    // auto ctx in the operator's current mode.
    expect(job.total).toBe(1);
    expect(job.results).toHaveLength(1);
    expect(job.results[0]?.headroom).toBe(true);
    expect(job.best).toBeDefined();
    expect(job.persisted).toBe(true);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('the candidates measure the remembered run form, not a stock one', async () => {
    // Whatever the operator already Starts with (KV precision, layer count,
    // extra arguments) is part of the configuration being ranked; only ctx and
    // the resource mode vary between candidates.
    setLaunchDefaults(modelId, KEEPER, {
      ...DEFAULT_RUN_OPTIONS,
      kvCacheQ8: false,
      ngl: 6,
      extraArgs: ['--verbose-x'],
    });
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.results).toHaveLength(2);
    // Two candidates plus the landing relaunch — every spawn carried the
    // stored extra argument.
    expect(spawnedArgv).toHaveLength(job.total + 1);
    expect(spawnedArgv.filter((argv) => argv.includes('--verbose-x'))).toHaveLength(job.total + 1);
    // The stored form itself was never rewritten by a candidate.
    const remembered = launchDefaultsFor(readInstalledModels()[modelId]!, KEEPER);
    expect(remembered?.extraArgs).toEqual(['--verbose-x']);
    expect(remembered?.kvCacheQ8).toBe(false);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('the drafter axis adds one launch with the switch off, and the reading is remembered', async () => {
    axedLaunchProfiles.length = 0;
    const started = startTuneJob({ modelId, engine: AXED, headroom: true, axes: { drafting: true } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // The default grid (auto ctx in both resource modes) plus ONE drafter-off
    // candidate at the baseline ctx — one variable against the baseline.
    expect(job.total).toBe(3);
    expect(job.axes).toEqual({ drafting: true });
    const off = job.results.filter((result) => result.drafting === 'off');
    expect(off).toHaveLength(1);
    expect(off[0]!.ctx).toBe(job.results[0]!.ctx);
    expect(off[0]!.headroom).toBe(job.results[0]!.headroom);
    // The patch reached the LAUNCH (a transient override) rather than being
    // written to the registry per candidate.
    expect(axedLaunchProfiles.some((profile) => profile?.drafting === 'off')).toBe(true);

    // The winning reading is remembered on the model row, so the plan card has a
    // real number even after the run is gone (the `.strata` case: no header, no
    // declared estimate).
    const remembered = benchmarkFor(readInstalledModels()[modelId]!, AXED);
    expect(remembered?.tokPerSec).toBe(job.best!.tokPerSec);
    expect(remembered?.ctx).toBe(job.best!.ctx);
    expect(remembered?.headroom).toBe(job.best!.headroom);
    // The spread rides with the persisted reading: once the job is trimmed out
    // of the registry, "42.1 ± 1.3" is still a measurement, while "42.1" would
    // be a single sample presented as a fact.
    expect(remembered?.stddev).toBe(job.best!.stddev);
    expect(typeof remembered?.stddev).toBe('number');

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('a winning axis survives a profile that cannot keep ctx, and the landing launch IS the winner', async () => {
    // Nothing carries ctx / mode here, but the drafter choice IS storable — the
    // save keeps what the engine keeps instead of skipping the write wholesale
    // (the old behaviour threw the measured choice away on llama.cpp: the
    // landing launch ran it, the next Start did not).
    fasterWhenDrafterOff = true;
    axedLaunchProfiles.length = 0;
    const started = startTuneJob({ modelId, engine: AXIS_ONLY, headroom: true, axes: { drafting: true } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.total).toBe(3);
    expect(job.best?.drafting).toBe('off');
    expect(job.persisted).toBe(false);
    expect(profileFor(readInstalledModels()[modelId]!, AXIS_ONLY)).toEqual({ drafting: 'off' });
    const live = activeRunFor(modelId);
    expect(live).not.toBeNull();
    expect(live?.ctx).toBe(job.best!.ctx);
    // The landing launch was spawned with the winner's drafter choice.
    expect(axedLaunchProfiles.at(-1)?.drafting).toBe('off');
    stopLocalRun(live!.id);
  });

  test('an engine that offers the drafter switch but cannot keep it does not get the axis', async () => {
    // The candidate is only worth a full model load if `spawnPlan` will honour it,
    // and `spawnPlan` reads the profile through this same normalizer. Offering it
    // anyway would measure the SAME configuration twice and label the second
    // one "drafting off" — a wrong answer the operator cannot see through.
    axedLaunchProfiles.length = 0;
    const started = startTuneJob({ modelId, engine: AXED_UNKEPT, headroom: true, axes: { drafting: true } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.total).toBe(2);
    expect(job.results.every((result) => result.drafting === undefined)).toBe(true);
    expect(job.persisted).toBe(true);
    // Reported, not silently skipped: the box did nothing and the transcript
    // says why.
    expect(job.lines.some((line) => line.text.includes('cannot keep it'))).toBe(true);
    expect(axedLaunchProfiles.some((profile) => profile?.drafting === 'off')).toBe(false);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('the drafter axis adds nothing when the family offers no "off"', async () => {
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true, axes: { drafting: true } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // KEEPER declares no run-form fields at all, so there is no switch to search.
    expect(job.total).toBe(2);
    expect(job.results.every((result) => result.drafting === undefined)).toBe(true);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('each candidate is measured with one warmup and repeated runs, and the spread travels with it', async () => {
    // One request per candidate cannot rank two configurations: load state and
    // one-off allocations move a single sample by several percent. The job asks
    // for a warmup plus three timed requests and reports the spread.
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.results).toHaveLength(2);
    for (const result of job.results) {
      expect(result.samples).toHaveLength(3);
      expect(typeof result.stddev).toBe('number');
    }
    // Two candidates × (1 warmup + 3 timed) chat requests.
    expect(chatCalls).toBe(8);
    expect(job.lines.some((line) => line.text.includes('3 runs'))).toBe(true);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('a faster reading inside the noise band loses to more context', async () => {
    // The 8K candidate measures 1.5 % faster — inside the 3 % tie band, i.e.
    // indistinguishable from noise on this host. Giving up half the context for
    // that is a loss, so the policy keeps the larger context and says why.
    const started = startTuneJob({ modelId, engine: LADDER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // auto (32768) in both modes, then 16384 and 8192 at the baseline mode.
    expect(job.total).toBe(4);
    expect(job.fastest?.ctx).toBe(8192);
    expect(job.best?.ctx).toBe(32768);
    // The baseline resource mode wins the remaining tie.
    expect(job.best?.headroom).toBe(true);
    expect(job.lines.some((line) => line.text.includes('inside the noise band'))).toBe(true);

    const live = activeRunFor(modelId);
    expect(live?.ctx).toBe(32768);
    if (live) stopLocalRun(live.id);
  });

  test('a stored context answers auto, never the candidates being measured', async () => {
    // An engine-owned placement keeps the launch ctx on its profile (Strata's
    // `maxContext`), and the first Tune writes it. If that stored number
    // overruled the requested one, every later candidate would measure the SAME
    // context and the job would rank one configuration against itself.
    setEngineProfile(modelId, LADDER, { maxContext: 32768, resourceMode: 'work' });
    const started = startTuneJob({ modelId, engine: LADDER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    // Every candidate ran at the ctx it asked for, so the search saw more than
    // one context even though the profile carried a stored value.
    const measured = new Set(job.results.map((result) => result.ctx));
    expect(measured.size).toBeGreaterThan(1);
    expect(measured.has(16384)).toBe(true);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('a saved context does not trap the next tune below itself', async () => {
    // A first tune that lands at 16K saves it, and `auto` then resolves to 16K.
    // Without a rung ABOVE the baseline, every later tune would be measured at
    // 16K and below — the 32K reading it lost to could never be taken again.
    setEngineProfile(modelId, LADDER, { maxContext: 16384, resourceMode: 'work' });
    const started = startTuneJob({ modelId, engine: LADDER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    const measured = job.results.map((result) => result.ctx);
    expect(measured).toContain(16384);
    expect(measured).toContain(8192);
    // The rung the saved value would otherwise have hid for good.
    expect(measured).toContain(32768);

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('a candidate this machine cannot launch is skipped, not the whole job', async () => {
    // Each candidate on an engine-owned placement is a multi-minute cold load,
    // and "does this context fit" is answered by the engine, not by the planner
    // (ADR-0044 §5). One shape the card refuses must not throw away the
    // readings already taken.
    const started = startTuneJob({ modelId, engine: PARTIAL, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('done');
    expect(job.total).toBe(4);
    // The refused rung is named, and the other three were measured.
    expect(job.results.map((result) => result.ctx)).not.toContain(8192);
    expect(job.results).toHaveLength(3);
    expect(job.skipped).toHaveLength(1);
    expect(job.skipped?.[0]?.ctx).toBe(8192);
    expect(job.skipped?.[0]?.reason).toContain('cannot hold');
    // The job still lands its winner and leaves it serving.
    expect(job.best?.ctx).toBe(32768);
    const live = activeRunFor(modelId);
    expect(live?.ctx).toBe(32768);
    if (live) stopLocalRun(live.id);
  });

  test('a tune whose every candidate is refused fails with the machine’s reason', async () => {
    const started = startTuneJob({ modelId, engine: REFUSER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const job = await settle(started.job);
    expect(job.state).toBe('failed');
    expect(job.results).toHaveLength(0);
    // The engine's own words, so the operator knows what to change.
    expect(job.error).toContain('cannot hold');
    // Nothing was left serving by a job that never measured.
    expect(activeRunFor(modelId)).toBeNull();
  });

  test('a cancelled tune stops its candidate and leaves no run serving', async () => {
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const cancelled = cancelTuneJob(started.job.id);
    expect(cancelled.ok).toBe(true);

    const job = await settle(started.job);
    expect(job.state).toBe('cancelled');
    // The candidate's launch was a temporary configuration: it must not be left
    // serving as the model's real one.
    expect(activeRunFor(modelId)).toBeNull();
  });

  test('cancel aborts the request in flight instead of waiting out the run', async () => {
    // A three-repetition measurement on a real model is tens of seconds. The
    // job must not keep the card busy after the operator pressed Stop.
    hangChat = true;
    const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Wait until the measurement has actually started (the warmup is waiting).
    const deadline = Date.now() + 5_000;
    while (chatCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(chatCalls).toBeGreaterThan(0);

    const cancelled = cancelTuneJob(started.job.id);
    expect(cancelled.ok).toBe(true);
    const job = await settle(started.job);
    expect(job.state).toBe('cancelled');
    // The hung request was released, so the candidate's launch could be stopped.
    expect(activeRunFor(modelId)).toBeNull();
  });

  test('a tune is refused while ANOTHER model is serving', async () => {
    // Two models on one card: the candidate reloads would be measured against
    // whatever the other model holds, and the noise band would happily call the
    // result a win.
    const other = await startLocalRun({ modelId: otherModelId, engine: KEEPER, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(other.ok).toBe(true);
    if (!other.ok) return;
    try {
      const refused = startTuneJob({ modelId, engine: KEEPER, headroom: true });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.code).toBe('tune-busy');
      expect(refused.error).toContain('other-weights');
    } finally {
      stopLocalRun(other.run.id);
    }
  });

  test('a tune is refused while another tune is running, whichever model it is for', async () => {
    // A longer readiness beat keeps the first job running long enough to ask.
    setTuneDepsForTests({ waitPollMs: 200, stopPollMs: 5 });
    try {
      const first = startTuneJob({ modelId: otherModelId, engine: KEEPER, headroom: true });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      try {
        // Different model: the message has to say WHICH job is in the way.
        const other = startTuneJob({ modelId, engine: KEEPER, headroom: true });
        expect(other.ok).toBe(false);
        if (other.ok) return;
        expect(other.code).toBe('tune-running');
        expect(other.error).toContain(otherModelId);
        // Same model: the plain phrasing.
        const same = startTuneJob({ modelId: otherModelId, engine: KEEPER, headroom: true });
        expect(same.ok).toBe(false);
        if (same.ok) return;
        expect(same.code).toBe('tune-running');
        expect(same.error).toContain('already running');
      } finally {
        cancelTuneJob(first.job.id);
        await settle(first.job);
      }
    } finally {
      setTuneDepsForTests({ waitPollMs: 5, stopPollMs: 5 });
    }
  });

  test('a launch that will not stop fails the tune instead of pricing two engines', async () => {
    const live = await startLocalRun({ modelId, engine: KEEPER, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    // The kill is a no-op, so the run stays `ready` no matter how long Tune waits.
    setLocalRunnerDepsForTests({ ...RUNNER_DEPS, killTreeImpl: () => {} });
    setTuneDepsForTests({ waitPollMs: 5, stopPollMs: 5, stopDeadlineMs: 60 });
    try {
      const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const job = await settle(started.job);
      expect(job.state).toBe('failed');
      expect(job.error).toContain('did not stop');
      // Nothing was measured: a reading taken now would price two engines.
      expect(job.results).toHaveLength(0);
      expect(job.best).toBeUndefined();
    } finally {
      setLocalRunnerDepsForTests(RUNNER_DEPS);
      setTuneDepsForTests({ waitPollMs: 5, stopPollMs: 5 });
      stopLocalRun(live.run.id);
    }
  });

  test('a disabled model is refused with the runner’s own code', () => {
    const state = readInstalledModels();
    state[modelId]!.enabled = false;
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    try {
      const result = startTuneJob({ modelId, engine: KEEPER, headroom: true });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('model-disabled');
    } finally {
      const again = readInstalledModels();
      delete again[modelId]!.enabled;
      fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(again, null, 2)}\n`);
    }
  });
});

describe('measure speed', () => {
  test('engine-declared KV candidates are measured and their winning patch is saved', async () => {
    const runtime = engineById(KEEPER)!.runtime!;
    const previous = { tune: runtime.tune, profile: runtime.profile };
    runtime.profile = { ...runtime.profile!, normalize: raw => ({ ok: true, profile: raw ?? {} }) };
    runtime.tune = { candidates: () => [{ label: 'FP16', patch: { kv: 'fp16' } }, { label: 'FP32', patch: { kv: 'fp32' } }] };
    try {
      const started = startTuneJob({ modelId, engine: KEEPER, headroom: true });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const job = await settle(started.job);
      expect(job.state).toBe('done');
      expect(job.results.map(result => result.patch?.kv)).toEqual(['fp16', 'fp32']);
      expect((profileFor(readInstalledModels()[modelId]!, KEEPER) as Record<string, unknown>).kv).toBe(job.best!.patch!.kv);
      const active = activeRunFor(modelId);
      if (active) stopLocalRun(active.id);
    } finally {
      runtime.tune = previous.tune;
      runtime.profile = previous.profile;
    }
  });

  test('candidates() receives machine facts, honors per-candidate ctx/headroom/label, breaks ties toward unpatched baseline, and persists winning PLE+vision patches', async () => {
    const runtime = engineById(KEEPER)!.runtime!;
    const previous = { tune: runtime.tune, profile: runtime.profile, spawnPlan: runtime.spawnPlan };
    let seenInput: Record<string, unknown> | null = null;
    let lastSpawnProfile: Record<string, unknown> = {};
    let boostPleDirect = true;

    runtime.profile = { ...runtime.profile!, normalize: (raw) => ({ ok: true, profile: (raw ?? {}) as Record<string, unknown> }) };
    runtime.spawnPlan = async (facts) => {
      lastSpawnProfile = (facts.profile ?? {}) as Record<string, unknown>;
      return previous.spawnPlan(facts);
    };
    runtime.tune = {
      candidates: (input) => {
        seenInput = input as unknown as Record<string, unknown>;
        return [
          { label: 'baseline', ctx: 4096, headroom: true },
          { label: 'PLE SSD · vision CPU', ctx: 4096, headroom: true, patch: { pleMode: 'direct', visionDevice: 'cpu' } },
          { label: 'smaller perf', ctx: 2048, headroom: false, patch: { pleMode: 'mmap' } },
        ];
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'tune-weights' }] }), { status: 200 });
      }
      const tokens = boostPleDirect && lastSpawnProfile.pleMode === 'direct'
        ? 640
        : !boostPleDirect && lastSpawnProfile.pleMode === 'direct'
          ? 65
          : 64;
      return new Response(
        JSON.stringify({ id: 'x', choices: [{ message: { content: 'ok' } }], usage: { completion_tokens: tokens } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      setStorageProbeForTests(() => ({ media: 'hdd', bus: 'sata', mount: 'D:', device: 'ST4000DM004' }));
      // 1. Machine facts flow into candidates(), labels/ctx/headroom propagate, and clear winner persists.
      const started = startTuneJob({ modelId, engine: KEEPER, headroom: true, axes: { drafting: true } });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const job = await settle(started.job);
      expect(job.state).toBe('done');
      expect(seenInput).toBeTruthy();
      expect(typeof seenInput!.modelPath).toBe('string');
      expect(seenInput!.ctx).toBe(4096);
      expect(seenInput!.headroom).toBe(true);
      expect(typeof seenInput!.ramBytes).toBe('number');
      expect(Number(seenInput!.ramBytes)).toBeGreaterThan(0);
      expect(typeof seenInput!.ramAvailableBytes).toBe('number');
      expect(seenInput!.storage).toEqual({ media: 'hdd', bus: 'sata', mount: 'D:', device: 'ST4000DM004' });
      expect(seenInput!.axes).toEqual({ drafting: true });

      expect(job.results.map((r) => r.label)).toEqual(['baseline', 'PLE SSD · vision CPU', 'smaller perf']);
      expect(job.results.map((r) => [r.ctx, r.headroom])).toEqual([
        [4096, true],
        [4096, true],
        [2048, false],
      ]);
      expect(job.best?.label).toBe('PLE SSD · vision CPU');
      const saved = profileFor(readInstalledModels()[modelId]!, KEEPER) as Record<string, unknown>;
      expect(saved.pleMode).toBe('direct');
      expect(saved.visionDevice).toBe('cpu');

      const active = activeRunFor(modelId);
      if (active) stopLocalRun(active.id);

      // 2. Inside the noise band (65 vs 64 tokens -> ~1.5%), unpatched baseline has deviation 0 and wins the tie.
      boostPleDirect = false;
      setEngineProfile(modelId, KEEPER, {});
      const tieStart = startTuneJob({ modelId, engine: KEEPER, headroom: true });
      expect(tieStart.ok).toBe(true);
      if (!tieStart.ok) return;
      const tieJob = await settle(tieStart.job);
      expect(tieJob.state).toBe('done');
      expect(tieJob.fastest?.label).toBe('PLE SSD · vision CPU');
      expect(tieJob.best?.label).toBe('baseline');
      expect(tieJob.lines.some((line) => line.text.includes('inside the noise band'))).toBe(true);

      const tieActive = activeRunFor(modelId);
      if (tieActive) stopLocalRun(tieActive.id);
    } finally {
      setStorageProbeForTests(null);
      runtime.tune = previous.tune;
      runtime.profile = previous.profile;
      runtime.spawnPlan = previous.spawnPlan;
    }
  });
  test('an engine-declared tuning refusal is returned before any job starts', () => {
    const runtime = engineById(KEEPER)!.runtime!;
    const previous = runtime.tune;
    runtime.tune = { unsupportedReason: 'No runtime tuning supported' };
    try {
      expect(startTuneJob({ modelId, engine: KEEPER, headroom: true })).toMatchObject({ ok: false, code: 'tune-unsupported' });
    } finally { runtime.tune = previous; }
  });
  test('divides the engine’s reported tokens by wall time', async () => {
    const started = await startLocalRun({ modelId, engine: KEEPER, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const measured = await benchmarkLocalRun(started.run.id);
    expect(measured.ok).toBe(true);
    if (!measured.ok) return;
    expect(measured.result.tokens).toBe(64);
    expect(measured.result.ms).toBeGreaterThanOrEqual(0);
    expect(measured.result.tokPerSec).toBeGreaterThan(0);
    stopLocalRun(started.run.id);
  });

  test('an engine that reports no tokens is an error, not a zero reading', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [], usage: {} }), { status: 200 });
    }) as typeof fetch;
    const started = await startLocalRun({ modelId, engine: KEEPER, options: { ...DEFAULT_RUN_OPTIONS } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const measured = await benchmarkLocalRun(started.run.id);
    expect(measured.ok).toBe(false);
    if (measured.ok) return;
    expect(measured.code).toBe('no-tokens');
    stopLocalRun(started.run.id);
  });
});
