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
  unregisterEngine,
  writeInstalledEngines,
  type EngineDef,
} from '../../src/local/engines.js';
import type { EngineProfileSpec } from '../../src/local/engine-runtime.js';
import { benchmarkFor, launchDefaultsFor, modelsRoot, profileFor, readInstalledModels, setLaunchDefaults } from '../../src/local/model-store.js';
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

const alivePids = new Set<number>();
/** Each spawn gets a FRESH pid, like the OS does: `stopLocalRun` kills the pid
 *  it was given, so a reused constant would make the next candidate look dead. */
let nextPid = 55_000;

function spawnTracked(): { pid: number; on(): void; stdout: { on(): void }; stderr: { on(): void } } {
  nextPid += 1;
  alivePids.add(nextPid);
  const pid = nextPid;
  return { pid, on() {}, stdout: { on() {} }, stderr: { on() {} } };
}

function stubEngine(
  id: string,
  name: string,
  profile: EngineProfileSpec,
  onPlan?: (facts: { profile?: unknown }) => void,
): EngineDef {
  return {
    id,
    name,
    repo: 'example/stub-tune',
    description: 'test double',
    binaryNames: [`${id}-server`],
    targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: 0 }],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    runtime: {
      placement: 'engine',
      accepts: { ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: false, vision: false },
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
        return typeof kept.maxContext === 'number' ? kept.maxContext : 4096;
      },
      spawnPlan: async (facts) => {
        onPlan?.(facts);
        return [{
          key: facts.runId,
          cmd: facts.binary,
          args: ['--listen', String(facts.port)],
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

const DROPPER_PROFILE: EngineProfileSpec = {
  intro: 'localModels.llamacppProfileIntro',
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
const realFetch = globalThis.fetch;
/** Every profile the AXED engine was actually spawned with, in order. */
const axedLaunchProfiles: Array<Record<string, unknown> | undefined> = [];

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'tune-weights.stub');
  fs.writeFileSync(filePath, 'stub weights');
  modelId = 'local-import/tune-weights.stub';
  fs.writeFileSync(
    path.join(dir, 'installed.json'),
    `${JSON.stringify({
      [modelId]: {
        id: modelId,
        repo: 'local-import',
        filename: 'tune-weights.stub',
        filePath,
        size: fs.statSync(filePath).size,
        downloadedAt: Date.now(),
      },
    }, null, 2)}\n`,
  );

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

  setLocalRunnerDepsForTests({
    spawnImpl: spawnTracked,
    killTreeImpl: (pid) => alivePids.delete(pid),
    pidAliveImpl: (pid) => alivePids.has(pid),
    processCommandLineImpl: () => 'stub-tune-server',
    healthProbe: async () => true,
    readyTimeoutMs: 5_000,
  });
  setTuneDepsForTests({ waitPollMs: 5, stopPollMs: 5 });
});

/** When set, the launch whose profile has the drafter off measures 10x faster,
 *  so the axis candidate wins deterministically. The "speed" is the fake
 *  measurement's only control — no timing, no call order. */
let fasterWhenDrafterOff = false;

beforeEach(() => {
  fasterWhenDrafterOff = false;
  // The engine's own OpenAI surface: /v1/models names the model, the chat call
  // reports the token count the tune divides by wall time.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'tune-weights' }] }), { status: 200 });
    }
    // The stub engine's `spawnPlan` hook recorded the profile this launch was
    // spawned with, so the fake can "measure" the configuration under test.
    const running = axedLaunchProfiles.at(-1);
    const tokens = fasterWhenDrafterOff && running?.drafting === 'off' ? 640 : 64;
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
    // flashAttn / reasoning / etc. down to stock.
    setLaunchDefaults(modelId, DROPPER, {
      ...DEFAULT_RUN_OPTIONS,
      flashAttn: false,
      kvCacheQ8: false,
      reasoning: true,
      threads: 6,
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
    expect(remembered?.flashAttn).toBe(false);
    expect(remembered?.kvCacheQ8).toBe(false);
    expect(remembered?.reasoning).toBe(true);
    expect(remembered?.threads).toBe(6);
    expect(remembered?.extraArgs).toEqual(['--verbose']);
    // The relaunch still happens with the winning numbers.
    const live = activeRunFor(modelId);
    expect(live?.ctx).toBe(job.best!.ctx);
    stopLocalRun(live!.id);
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

    const live = activeRunFor(modelId);
    if (live) stopLocalRun(live.id);
  });

  test('a winning axis survives a profile that cannot keep ctx, and the landing launch IS the winner', async () => {
    // Nothing storable carries the shape here (ctx / mode are dropped), so the
    // save is skipped — yet the axis IS storable and the operator must get the
    // configuration the tune just measured, not a fallback.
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
    expect(profileFor(readInstalledModels()[modelId]!, AXIS_ONLY)).toBeUndefined();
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
