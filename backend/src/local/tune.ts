/**
 * "Tune this model" — the short form of the vendor app's auto-tuner, as the
 * gateway can honestly do it: try a few (context, resource mode) pairs, MEASURE
 * each with the same fixed prompt the console's speed button uses, keep the
 * fastest, and SAVE it on the model so the next launch starts there.
 *
 * What it is NOT: a settings search. It never touches the engine's own tuning
 * env vars, never downloads anything, and never edits a run config the vendor
 * wrote. Every candidate is a launch this gateway would accept anyway, so the
 * winning numbers are the numbers a normal start uses.
 *
 * Cost is honest: each candidate is a full model load, so the job is
 * cancellable and reports which candidate it is on.
 */
import { LOCAL_DEFAULT_CTX, LOCAL_RUN_READY_TIMEOUT_MS } from '../config/defaults.js';
import { detectDependencies } from './detect.js';
import { engineById, installedEnginesFor } from './engines.js';
import { readGgufMeta } from './gguf.js';
import { launchDefaultsFor, profileFor, readInstalledModels, recordModelBenchmark, setEngineProfile } from './model-store.js';
import { autoCtx, KV_ELEM_Q8_0 } from './plan.js';
import {
  activeRunFor,
  benchmarkLocalRun,
  getLocalRun,
  startLocalRun,
  stopLocalRun,
  DEFAULT_RUN_OPTIONS,
} from './runner.js';

export interface TuneResult {
  /** The context the launch actually resolved to (a candidate may ask for auto). */
  ctx: number;
  /** true = "leave room for my work". */
  headroom: boolean;
  tokPerSec: number;
  tokens: number;
  ms: number;
  /** The drafter the candidate ran with, when the job searched that axis. */
  drafting?: 'mtp' | 'dflash2' | 'off';
}

export type TuneState = 'running' | 'done' | 'failed' | 'cancelled';

/** Optional search axes beyond (ctx, resource mode). Each one ADDS candidate
 *  launches, so they are opt-in: the default grid stays four loads. */
export interface TuneAxes {
  /** Measure the same settings with the draft layer switched off. The only
   *  axis the existing single-request benchmark can honestly price: the
   *  drafter changes decode speed, which one request measures. `parallel`
   *  is deliberately NOT here — its benefit is concurrency, and a single
   *  benchmark request would report roughly the same number either way. */
  drafting?: boolean;
}

export interface TuneJob {
  id: string;
  modelId: string;
  engine: string;
  state: TuneState;
  /** Candidate being worked on, 0-based. */
  index: number;
  total: number;
  results: TuneResult[];
  best?: TuneResult;
  /** Whether the winning numbers reached a profile a normal launch reads.
   *  `false` = measured only (a gateway-placement engine keeps no such profile);
   *  absent = the job has not reached the save step. */
  persisted?: boolean;
  /** The axes this job searched (echoed so the console can phrase the result). */
  axes?: TuneAxes;
  lines: Array<{ at: number; text: string }>;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

/** One launch to measure. `profile` is a TRANSIENT patch over the stored
 *  engine profile (a drafter switch); the winner's patch is saved, a loser's
 *  is never written. */
interface TuneCandidate {
  ctx: number;
  headroom: boolean;
  profile?: Record<string, unknown>;
}

const jobs = new Map<string, TuneJob>();
const cancelled = new Set<string>();
let seq = 0;

/** Test seams: the readiness beat is 2 s in production (a model load is
 *  minutes), and the stop wait is a 1 s tick — both would make every test of
 *  this module take half a minute. */
export interface TuneDeps {
  waitPollMs?: number;
  stopPollMs?: number;
}

let deps: TuneDeps = {};

export function setTuneDepsForTests(next: TuneDeps | null): void {
  deps = next ?? {};
  jobs.clear();
  cancelled.clear();
  seq = 0;
}

const READY_POLL_MS = 2000;
const STOP_POLL_MS = 1000;

/** Finished tunes retained in memory. The console lists the newest 20; keeping
 *  every job forever would retain a 200-line transcript per tune for the life
 *  of the process, so the registry is trimmed on a job transition (never on a
 *  read). */
const KEEP_FINISHED_TUNE_JOBS = 20;

function trimFinishedTuneJobs(): void {
  const finished = [...jobs.values()]
    .filter((job) => job.state !== 'running')
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  for (const job of finished.slice(KEEP_FINISHED_TUNE_JOBS)) jobs.delete(job.id);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function log(job: TuneJob, text: string): void {
  job.lines.push({ at: Date.now(), text });
  if (job.lines.length > 200) job.lines.splice(0, job.lines.length - 200);
}

/** The context a plain launch of this model resolves to. */
async function autoCtxFor(modelId: string, engineId: string, headroom: boolean): Promise<number> {
  const model = readInstalledModels()[modelId];
  if (!model) return 0;
  const engine = engineById(engineId);
  const runtime = engine?.runtime;
  if (!runtime) return 0;
  const profile = profileFor(model, engineId);
  const meta = readGgufMeta(model.filePath);
  const metaOk = meta.ok ? meta : null;
  if (runtime.placement === 'engine') {
    // Strata owns ctx: the same resolver the launch calls answers here.
    return runtime.resolveCtx
      ? runtime.resolveCtx({ requested: 0, profile, meta: metaOk })
      : (metaOk?.maxCtx ? Math.min(metaOk.maxCtx, LOCAL_DEFAULT_CTX) : LOCAL_DEFAULT_CTX);
  }
  const detect = await detectDependencies();
  const install = installedEnginesFor(engineId).find((i) => i.target !== 'cpu') ?? installedEnginesFor(engineId)[0];
  return autoCtx({
    sizeBytes: model.size,
    meta: metaOk,
    ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
    // planPlacement only branches on `cpu`; the target's exact backend name
    // does not change the split it computes.
    backend: install && install.target !== 'cpu' ? 'gpu' : 'cpu',
    kvElemBytes: KV_ELEM_Q8_0,
    headroom,
  });
}

/**
 * The pairs to try, deduped, baseline first: the current shape, the other
 * resource mode at the same context, then one or two smaller contexts (a
 * smaller KV cache hands VRAM back to the expert cache — the one change with a
 * large effect on a card this size). An opted-in axis appends its own
 * candidate at the baseline context, so the comparison is one variable at a
 * time.
 */
async function candidatesFor(
  job: TuneJob,
  currentHeadroom: boolean,
  axes: TuneAxes,
): Promise<TuneCandidate[]> {
  const modelId = job.modelId;
  const engineId = job.engine;
  const auto = await autoCtxFor(modelId, engineId, currentHeadroom);
  const out: TuneCandidate[] = [];
  const push = (ctx: number, headroom: boolean) => {
    if (ctx <= 0) return;
    if (out.some((c) => c.ctx === ctx && c.headroom === headroom)) return;
    out.push({ ctx, headroom });
  };
  push(auto, currentHeadroom);
  push(auto, !currentHeadroom);
  for (const smaller of [16384, 8192]) {
    if (auto > smaller) push(smaller, currentHeadroom);
  }
  if (axes.drafting && auto > 0) {
    // Only when the engine's own form declares the switch: a family with no
    // drafter has nothing to measure, and writing the key would be a dead
    // setting. `off` is the candidate; the baseline already runs the stored
    // choice, so the pair is "what I have" vs "without the draft layer".
    const model = readInstalledModels()[modelId];
    const engine = engineById(engineId);
    const meta = model ? readGgufMeta(model.filePath) : null;
    const fields = model && engine?.runtime?.profile?.fieldsFor
      ? engine.runtime.profile.fieldsFor({
          modelPath: model.filePath,
          ...(model.size ? { sizeBytes: model.size } : {}),
          ...(meta?.ok ? { meta } : {}),
        })
      : null;
    const drafting = fields?.flatMap((group) => group.fields).find((field) => field.key === 'drafting');
    // A profile that already runs with the drafter off has nothing to compare
    // against: the baseline IS the "without" reading, and turning the drafter
    // back ON is a different question the form answers directly.
    //
    // Ask the ENGINE what it will actually run, not the raw blob: a stored
    // legacy key (`mtp: 'off'` before `drafting` existed) is normalized into
    // `drafting: 'off'`, and reading the blob directly would add a duplicate
    // candidate that measures the same configuration twice.
    const stored = model ? profileFor(model, engineId) : undefined;
    const kept = stored === undefined ? null : engine?.runtime?.profile?.normalize(stored);
    const running = kept?.ok ? (kept.profile as Record<string, unknown>) : {};
    const alreadyOff = running.drafting === 'off';
    const offersOff = drafting?.options?.some((option) => option.value === 'off') === true;
    // The candidate is only worth a full model load if the launch will HONOUR
    // it. `spawnPlan` reads the profile through the engine's own normalizer, so a
    // profile spec whose form offers `off` but whose `normalize` drops the key
    // would measure the SAME configuration twice and label the second one
    // "drafting off" — a wrong answer the operator cannot see through. A
    // registered engine that drifts that way is reported, not silently skipped.
    const patch = { drafting: 'off' };
    const keptPatch = engine?.runtime?.profile?.normalize(patch);
    const honoured = keptPatch?.ok === true && (keptPatch.profile as Record<string, unknown>).drafting === 'off';
    if (offersOff && !alreadyOff && honoured) {
      out.push({ ctx: auto, headroom: currentHeadroom, profile: patch });
    } else if (offersOff && !alreadyOff) {
      log(job, 'the drafter axis is skipped: this engine offers the switch but cannot keep it (its profile normalizer drops `drafting`)');
    }
  }
  return out.slice(0, 6);
}

async function waitReady(runId: string, job: TuneJob): Promise<{ ok: true; ctx: number } | { ok: false; error: string }> {
  const deadline = Date.now() + LOCAL_RUN_READY_TIMEOUT_MS;
  for (;;) {
    if (cancelled.has(job.id)) return { ok: false, error: 'cancelled' };
    await sleep(deps.waitPollMs ?? READY_POLL_MS);
    const run = await getLocalRun(runId);
    if (!run) return { ok: false, error: 'the run disappeared' };
    if (run.status === 'ready') return { ok: true, ctx: run.ctx };
    if (run.status === 'failed' || run.status === 'stopped') {
      return { ok: false, error: run.lastError || `the engine stopped (${run.status})` };
    }
    if (Date.now() > deadline) return { ok: false, error: 'the engine did not become ready in time' };
  }
}

/** Stop the model's live run and wait for the port and the VRAM to come back. */
async function stopActive(modelId: string, job: TuneJob): Promise<void> {
  const existing = activeRunFor(modelId);
  if (!existing) return;
  log(job, `stopping the running launch (${existing.id})`);
  stopLocalRun(existing.id);
  const poll = deps.stopPollMs ?? STOP_POLL_MS;
  for (let waited = 0; waited < 60_000; waited += poll) {
    await sleep(poll);
    if (!activeRunFor(modelId)) return;
  }
}

/**
 * End a tune that will NOT keep its launch. A cancelled or failed tune leaves a
 * run behind that was started with a CANDIDATE's ctx / resource mode — numbers
 * the operator never saved. Letting it keep serving would present a temporary
 * config as the model's real one (and hold the VRAM), so the run is stopped.
 *
 * The launch that served BEFORE the tune is not restarted: the first candidate's
 * `stopActive` already ended it, and re-launching it here would start a full
 * model load at the moment the operator asked to stop. The job ends stopped;
 * Start brings the model back with its SAVED settings.
 */
async function endWithoutSaving(job: TuneJob, state: 'cancelled' | 'failed', error?: string): Promise<void> {
  job.state = state;
  if (error !== undefined) job.error = error;
  await stopActive(job.modelId, job);
}

async function runJob(job: TuneJob, candidates: TuneCandidate[]): Promise<void> {
  for (let i = 0; i < candidates.length; i += 1) {
    if (cancelled.has(job.id)) {
      await endWithoutSaving(job, 'cancelled');
      return;
    }
    const candidate = candidates[i];
    job.index = i;
    const axisNote = candidate.profile?.drafting ? ` · drafting ${candidate.profile.drafting}` : '';
    log(job, `candidate ${i + 1}/${candidates.length}: ctx ${candidate.ctx} · ${candidate.headroom ? 'leave room' : 'full performance'}${axisNote}`);
    await stopActive(job.modelId, job);

    // A candidate's profile patch is TRANSIENT: the launch sees the merged
    // profile (stored + patch) through `profileOverride`, while the registry
    // keeps what the operator had. Only the winner's patch is written below.
    const stored = readInstalledModels()[job.modelId];
    const base = stored ? profileFor(stored, job.engine) : undefined;
    const patched = candidate.profile
      ? { ...((base && typeof base === 'object' ? base : {}) as Record<string, unknown>), ...candidate.profile }
      : undefined;
    const started = await startLocalRun({
      modelId: job.modelId,
      engine: job.engine,
      options: { ...DEFAULT_RUN_OPTIONS, ctx: candidate.ctx, headroom: candidate.headroom, autoRestart: false },
      ...(patched ? { profileOverride: patched } : {}),
      // A candidate is a throwaway measurement; only the winner relaunch below
      // may rewrite the host-side launchDefaults the next visit seeds from.
      rememberDefaults: false,
    });
    if (!started.ok) {
      // Nothing was started, so nothing is left to stop.
      job.state = 'failed';
      job.error = started.error;
      log(job, `launch refused: ${started.error}`);
      return;
    }
    const ready = await waitReady(started.run.id, job);
    if (!ready.ok) {
      if (cancelled.has(job.id)) {
        await endWithoutSaving(job, 'cancelled');
        return;
      }
      log(job, `launch failed: ${ready.error}`);
      await endWithoutSaving(job, 'failed', ready.error);
      return;
    }
    if (ready.ctx !== candidate.ctx) log(job, `the engine resolved ctx ${ready.ctx}`);

    const measured = await benchmarkLocalRun(started.run.id);
    if (!measured.ok) {
      log(job, `measurement failed: ${measured.error}`);
      await endWithoutSaving(job, 'failed', measured.error);
      return;
    }
    const axis = candidate.profile?.drafting;
    job.results.push({
      ctx: ready.ctx,
      headroom: candidate.headroom,
      ...measured.result,
      ...(axis === 'mtp' || axis === 'dflash2' || axis === 'off' ? { drafting: axis } : {}),
    });
    log(job, `measured ${measured.result.tokPerSec} tok/s (${measured.result.tokens} tokens in ${measured.result.ms} ms)${axisNote}`);
  }

  const best = [...job.results].sort((a, b) => b.tokPerSec - a.tokPerSec)[0];
  if (!best) {
    await endWithoutSaving(job, 'failed', 'no candidate produced a measurement');
    return;
  }
  job.best = best;

  // Save the winner where a normal launch reads it: ctx on the engine profile,
  // the resource mode beside it, so the console's switch starts where the
  // measurement ended.
  const model = readInstalledModels()[job.modelId];
  if (!model) {
    await endWithoutSaving(job, 'failed', 'the model was removed during the tune');
    return;
  }
  const existingProfile = profileFor(model, job.engine);
  const merged: Record<string, unknown> = {
    ...(existingProfile && typeof existingProfile === 'object' ? (existingProfile as Record<string, unknown>) : {}),
    // A searched axis the winner ran with is part of the winning shape. It was
    // only offered because this engine's normalizer keeps it, so writing it is
    // not a dead setting — and leaving it out would relaunch a different
    // configuration than the one that measured fastest.
    ...(best.drafting ? { drafting: best.drafting } : {}),
    maxContext: best.ctx,
    resourceMode: best.headroom ? 'work' : 'performance',
  };
  // `setEngineProfile` runs the engine's OWN normalize, so a field the profile
  // does not declare is dropped on the way in. A gateway-placement engine
  // (llama.cpp) keeps no ctx/resource-mode there — its ctx comes from the
  // launch form — so the write would succeed while saving nothing, and the next
  // launch would silently be back at auto. Ask the engine what it keeps and
  // report the truth instead of a "saved" the next load contradicts.
  const spec = engineById(job.engine)?.runtime?.profile;
  const normalized = spec ? spec.normalize(merged) : null;
  const kept = normalized && normalized.ok ? (normalized.profile as Record<string, unknown>) : {};
  const keepsCtx = typeof kept.maxContext === 'number';
  const keepsMode = kept.resourceMode === 'work' || kept.resourceMode === 'performance';
  // The searched axis needs no check: `candidatesFor` only offers a candidate
  // whose patch the SAME normalizer keeps, so `kept.drafting` is the winner's
  // choice by construction.
  const dropped = [
    keepsCtx ? null : 'ctx',
    keepsMode ? null : 'the resource mode',
  ].filter((part): part is string => part !== null);
  job.persisted = dropped.length === 0;
  if (job.persisted) {
    const saved = setEngineProfile(job.modelId, job.engine, merged);
    if (!saved.ok) {
      await endWithoutSaving(job, 'failed', saved.error);
      return;
    }
    log(
      job,
      `saved: ${[
        `ctx ${best.ctx}`,
        best.headroom ? 'leave room' : 'full performance',
        ...(best.drafting ? [`drafting ${best.drafting}`] : []),
      ].join(', ')}`,
    );
  } else {
    log(
      job,
      `measured: this engine's saved profile does not keep ${dropped.join(' / ')}, so the winning shape applies to the launch started below only`,
    );
  }

  // The reading is a host fact, not a profile knob: remember it even when this
  // engine keeps no ctx/mode in its profile, because the plan card shows it as
  // the only speed answer the model has until the next measurement.
  recordModelBenchmark(job.modelId, job.engine, {
    tokPerSec: best.tokPerSec,
    tokens: best.tokens,
    ms: best.ms,
    ctx: best.ctx,
    headroom: best.headroom,
  });

  // Leave the winner RUNNING — a tune that ends stopped would make the operator
  // load the model again to use the answer it just found. Seed from the prior
  // launchDefaults (not stock DEFAULT_RUN_OPTIONS) so flashAttn / kv / reasoning
  // / ngl / threads / extraArgs the operator already chose survive; only the
  // two numbers Tune measured are overwritten. Candidates pass
  // rememberDefaults: false; the winner keeps the default on so the next visit
  // seeds from this pair.
  await stopActive(job.modelId, job);
  const prior = launchDefaultsFor(readInstalledModels()[job.modelId]!, job.engine);
  // The landing launch must be the winning CANDIDATE, not "whatever the saved
  // profile says". The save is skipped when the profile cannot keep ctx / the
  // resource mode, and a storable axis must survive that skip; `merged` is
  // exactly the candidate's shape, so the launch reads the same value whether or not
  // the write above happened.
  const relaunch = await startLocalRun({
    modelId: job.modelId,
    engine: job.engine,
    options: { ...(prior ?? DEFAULT_RUN_OPTIONS), ctx: best.ctx, headroom: best.headroom },
    profileOverride: merged,
  });
  if (!relaunch.ok) log(job, `the tuned launch was refused: ${relaunch.error}`);
  job.state = 'done';
}

export function startTuneJob(input: { modelId: string; engine: string; headroom: boolean; axes?: TuneAxes }): { ok: true; job: TuneJob } | { ok: false; code: string; error: string } {
  const model = readInstalledModels()[input.modelId];
  if (!model) return { ok: false, code: 'model-missing', error: 'the model is not installed' };
  // A disabled model cannot be launched, so a tune would report `failed` on its
  // first candidate instead of saying why. Refuse it here with the same code the
  // runner uses.
  if (model.enabled === false) {
    return { ok: false, code: 'model-disabled', error: `model '${input.modelId}' is disabled — enable it on the installed-models page first` };
  }
  if (!engineById(input.engine)?.runtime) return { ok: false, code: 'unknown-engine', error: `unknown engine '${input.engine}'` };
  for (const existing of jobs.values()) {
    if (existing.state === 'running' && existing.modelId === input.modelId) {
      return { ok: false, code: 'tune-running', error: 'a tune of this model is already running' };
    }
  }
  trimFinishedTuneJobs();
  seq += 1;
  const job: TuneJob = {
    id: `tune-${Date.now().toString(36)}-${seq.toString(36)}`,
    modelId: input.modelId,
    engine: input.engine,
    state: 'running',
    index: 0,
    total: 0,
    results: [],
    ...(input.axes ? { axes: input.axes } : {}),
    lines: [],
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  // The candidate list needs the machine reading (auto ctx), so it is built
  // inside the job: the POST answers with an id and the console polls.
  void (async () => {
    try {
      const candidates = await candidatesFor(job, input.headroom, input.axes ?? {});
      job.total = candidates.length;
      log(job, `${candidates.length} candidate launches; each is a full model load`);
      await runJob(job, candidates);
    } catch (err) {
      job.state = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
    } finally {
      job.finishedAt = Date.now();
      cancelled.delete(job.id);
      // Bounded registry: the finished job's transcript does not outlive the
      // retention window (the build-job supervisor follows the same rule).
      trimFinishedTuneJobs();
    }
  })();
  return { ok: true, job };
}

export function listTuneJobs(): TuneJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20);
}

export function getTuneJob(id: string): TuneJob | null {
  return jobs.get(id) ?? null;
}

export function cancelTuneJob(id: string): { ok: boolean; error?: string } {
  const job = jobs.get(id);
  if (!job) return { ok: false, error: 'unknown tune job' };
  if (job.state !== 'running') return { ok: false, error: 'the tune already finished' };
  cancelled.add(id);
  return { ok: true };
}
