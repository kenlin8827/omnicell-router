/**
 * "Tune this model" — the short form of the vendor app's auto-tuner, as the
 * gateway can honestly do it: try a few (context, resource mode) pairs, MEASURE
 * each with the same fixed prompt the console's speed button uses, keep the
 * fastest, and SAVE it on the model so the next launch starts there.
 *
 * The measurement follows llama-bench's discipline rather than a single
 * request, because a single request cannot rank two configurations: one warmup
 * (CUDA setup, KV allocation, page faults) then `TUNE_REPS` timed requests, the
 * MEAN is compared and the sample spread travels with it. Two candidates whose
 * means sit inside that spread are the SAME configuration as far as this host
 * can tell, and the tie is resolved by policy (keep more context, keep the
 * drafter on) instead of by whichever load happened to be lucky.
 *
 * What it is NOT: a settings search. It never touches the engine's own tuning
 * env vars, never downloads anything, and never edits a run config the vendor
 * wrote. Every candidate is a launch this gateway would accept anyway, so the
 * winning numbers are the numbers a normal start uses.
 *
 * Cost is honest: each candidate is a full model load, so the job is
 * cancellable and reports which candidate it is on.
 */
import os from 'node:os';
import { LOCAL_RUN_READY_TIMEOUT_MS } from '../config/defaults.js';
import { detectDependencies } from './detect.js';
import { engineById, installedEnginesFor } from './engines.js';
import { resolveEngineEnabled } from './settings.js';
import { readGgufMeta } from './gguf.js';
import { launchDefaultsFor, profileFor, readInstalledModels, recordModelBenchmark, setEngineProfile } from './model-store.js';
import { autoCtx, CTX_LADDER, engineOwnedCtx, KV_ELEM_F16, KV_ELEM_Q8_0 } from './plan.js';
import { detectStorageForPath } from './storage.js';
import {
  activeRunFor,
  benchmarkLocalRun,
  getLocalRun,
  servingRuns,
  startLocalRun,
  stopLocalRun,
  DEFAULT_RUN_OPTIONS,
} from './runner.js';

export interface TuneResult {
  /** The context the launch actually resolved to (a candidate may ask for auto). */
  ctx: number;
  /** true = "leave room for my work". */
  headroom: boolean;
  /** MEAN decode rate over the timed requests. */
  tokPerSec: number;
  tokens: number;
  /** Mean wall time of the timed requests. */
  ms: number;
  /** Sample standard deviation of the timed requests (absent = one request). */
  stddev?: number;
  /** Every timed request's rate, in order. */
  samples?: number[];
  /** The drafter the candidate ran with, when the job searched that axis. */
  drafting?: 'mtp' | 'dflash2' | 'off';
  /** The profile patch this candidate ran with. Written to the profile only for
   *  the winner, and only when the engine's normalizer keeps it. */
  patch?: Record<string, unknown>;
  /** Human-facing variation label (e.g. "PLE SSD", "vision CPU", "KV q8_0"). */
  label?: string;
}

export type TuneState = 'running' | 'done' | 'failed' | 'cancelled';

/** Optional search axes beyond (ctx, resource mode). Each one ADDS candidate
 *  launches, so they are opt-in: the default grid stays four loads. */
export interface TuneAxes {
  /** Measure the same settings with the draft layer switched off. The only
   *  axis a serial benchmark can honestly price: the drafter changes decode
   *  speed, which these requests measure. `parallel` is deliberately NOT here
   *  — its benefit is concurrency, and serial requests would report roughly
   *  the same number either way (ADR-0045). */
  drafting?: boolean;
}

export interface TuneJob {
  id: string;
  modelId: string;
  engine: string;
  /** The build target the job measures (absent = the engine's own default
   *  pick). Echoed so the console can name the build a result belongs to. */
  target?: string;
  state: TuneState;
  /** Candidate being worked on, 0-based. */
  index: number;
  total: number;
  results: TuneResult[];
  /** The configuration this tune keeps (see the ranking policy in `runJob`). */
  best?: TuneResult;
  /** The raw fastest reading. Equal to `best` unless the winner was decided by
   *  the tie policy (a faster candidate inside the noise band lost on context
   *  or on keeping the drafter). */
  fastest?: TuneResult;
  /** Whether the winning CONTEXT and RESOURCE MODE reached a profile a normal
   *  launch reads. `false` = measured only (a gateway-placement engine keeps
   *  neither there; the run form's launchDefaults still remember them). A
   *  searched axis survives independently of this flag. Absent = the job has
   *  not reached the save step. */
  persisted?: boolean;
  /** Shapes this machine refused to launch (a context the card cannot hold, an
   *  engine that died before READY). Recorded, not fatal: one unusable
   *  candidate must not throw away the readings already taken. */
  skipped?: TuneSkip[];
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
  label?: string;
}

/** A candidate the machine would not run, with the launch's own reason. */
export interface TuneSkip {
  ctx: number;
  headroom: boolean;
  reason: string;
  label?: string;
}

const jobs = new Map<string, TuneJob>();
const cancelled = new Set<string>();
/** One controller per running job: a cancel must interrupt the request in
 *  flight, not wait for the repetition budget to run out. */
const aborts = new Map<string, AbortController>();
let seq = 0;

/** Test seams: the readiness beat is 2 s in production (a model load is
 *  minutes), the stop wait is a 1 s tick and gives up after a minute — all
 *  three would make every test of this module take half a minute. */
export interface TuneDeps {
  waitPollMs?: number;
  stopPollMs?: number;
  stopDeadlineMs?: number;
}

let deps: TuneDeps = {};

export function setTuneDepsForTests(next: TuneDeps | null): void {
  deps = next ?? {};
  jobs.clear();
  cancelled.clear();
  aborts.clear();
  seq = 0;
}

const READY_POLL_MS = 2000;
const STOP_POLL_MS = 1000;
/** How long a previous launch gets to release the card before the job gives up
 *  (a model unload is seconds; a minute is already generous). */
const STOP_DEADLINE_MS = 60_000;

/** Timed requests per candidate, after one untimed warmup. Three is llama-bench's
 *  floor for a comparable mean; more would multiply a multi-minute model load by
 *  a number nobody asked to wait for. */
const TUNE_REPS = 3;

/** Two means closer than this fraction are not a ranking, they are timing noise.
 *  llama-bench tells operators that a spread above ~5 % means the measurement is
 *  unstable (thermal or memory pressure), and a 1-3 % gap between two MEDIANS is
 *  routinely reproducible noise on a desktop GPU. */
const TUNE_TIE_TOLERANCE = 0.03;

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
async function autoCtxFor(modelId: string, engineId: string, headroom: boolean, target?: string): Promise<number> {
  const model = readInstalledModels()[modelId];
  if (!model) return 0;
  const engine = engineById(engineId);
  const runtime = engine?.runtime;
  if (!runtime) return 0;
  const profile = profileFor(model, engineId);
  const meta = readGgufMeta(model.filePath);
  const metaOk = meta.ok ? meta : null;
  if (runtime.placement === 'engine') {
    // Engine-owned ctx: the same resolver the launch calls answers here, so a
    // model whose engine declares no ctx input is measured at the ctx it loads.
    // The machine facts ride along exactly as the launch passes them (ADR-0055:
    // an AUTO window may be biased down when the weights do not fit VRAM).
    const detect = runtime.resolveCtx ? await detectDependencies() : undefined;
    return engineOwnedCtx(runtime, {
      requested: 0,
      profile,
      meta: metaOk,
      sizeBytes: model.size,
      ...(detect?.vramMb != null ? { vramMb: detect.vramMb } : {}),
    });
  }
  const detect = await detectDependencies();
  const installs = installedEnginesFor(engineId);
  // The picked build decides the estimate's cpu/gpu split; without a pick the
  // launch's own rule applies (the GPU-backed install when there is a choice).
  const declared = target ? engine?.targets(process.platform, process.arch).find((t) => t.id === target) : undefined;
  const install = target
    ? installs.find((candidate) => candidate.target === target) ?? installs[0]
    : installs.find((candidate) => candidate.target !== 'cpu') ?? installs[0];
  const gpuBuild = declared ? declared.backend !== 'cpu' : Boolean(install && install.target !== 'cpu');
  // The operator's remembered KV precision sizes the estimate the launch will
  // actually allocate: an fp16-KV form holds twice the cache of a q8_0 one.
  const kvq8 = launchDefaultsFor(model, engineId)?.kvCacheQ8 ?? true;
  // The drafter the launch will load holds VRAM too, so the baseline context
  // Tune measures at is the same one a plain launch resolves (ADR-0045).
  const attachment = runtime.profile?.attachment?.(profile ?? {}, model.filePath, {
    modelPath: model.filePath,
    ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
  });
  return autoCtx({
    sizeBytes: model.size,
    meta: metaOk,
    ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
    // planPlacement only branches on `cpu`; the target's exact backend name
    // does not change the split it computes.
    backend: gpuBuild ? 'gpu' : 'cpu',
    kvElemBytes: kvq8 ? KV_ELEM_Q8_0 : KV_ELEM_F16,
    headroom,
    ...(attachment
      ? {
          draft: {
            sizeBytes: attachment.sizeBytes,
            meta: attachment.meta,
            ...(attachment.ngl !== undefined ? { ngl: attachment.ngl } : {}),
            ...(attachment.kvElemBytes !== undefined ? { kvElemBytes: attachment.kvElemBytes } : {}),
          },
        }
      : {}),
  });
}

/**
 * The run form's draft switch: the run-page-owned select that OFFERS `off`.
 * Found by declaration — llama.cpp calls it `specType`, other engines call it
 * `drafting` — never by matching an engine id or a field key here. Returns the
 * key plus the value the stored profile already runs with (read through the
 * engine's own normalizer, so a legacy spelling like `mtp: 'off'` is seen as the
 * `off` it means instead of buying a duplicate candidate).
 */
function draftSwitch(job: TuneJob): { key: string; storedValue: unknown } | null {
  const model = readInstalledModels()[job.modelId];
  const spec = engineById(job.engine)?.runtime?.profile;
  const fieldsFor = spec?.fieldsFor;
  if (!model || !spec || !fieldsFor) return null;
  const meta = readGgufMeta(model.filePath);
  const stored = profileFor(model, job.engine);
  const fields = fieldsFor({
    modelPath: model.filePath,
    ...(model.size ? { sizeBytes: model.size } : {}),
    ...(meta.ok ? { meta } : {}),
    ...(stored !== undefined ? { profile: stored } : {}),
  }) ?? spec.groups;
  const field = fields
    .flatMap((group) => group.fields)
    .find((candidate) => candidate.runPageOwned === true && candidate.kind === 'select' && candidate.options?.some((option) => option.value === 'off'));
  if (!field) return null;
  const normalized = stored === undefined ? null : spec.normalize(stored);
  const running = normalized?.ok ? (normalized.profile as Record<string, unknown>) : {};
  return { key: field.key, storedValue: running[field.key] };
}

/** How a candidate's patch reads in the transcript and the console ("drafter
 *  off" covers both the `specType` and the `drafting` spelling). */
function patchNote(patch: Record<string, unknown> | undefined): string {
  if (!patch) return '';
  const parts = Object.entries(patch).map(([key, value]) => `${key} ${String(value)}`);
  return parts.length > 0 ? ` · ${parts.join(', ')}` : '';
}

function candidateLogNote(candidate: { headroom: boolean; profile?: Record<string, unknown>; label?: string }): string {
  const baseMode = candidate.headroom ? 'leave room' : 'full performance';
  const patch = patchNote(candidate.profile);
  const label = candidate.label?.trim();
  if (label && label !== baseMode && !patch.includes(label)) {
    return ` · ${label}${patch}`;
  }
  return patch;
}

/** Whether this model's launch on this engine PRICES the resource mode — the
 *  console's own rule for showing the switch. A gateway placement prices it in
 *  the planner; an engine-owned placement only when the engine declares it
 *  consumes the option (`acceptsFor` narrows per model). Measuring both modes
 *  where the launch ignores the option would buy a second identical load and
 *  label one of them "leave room" — a phantom axis. */
function resourceModePriced(job: TuneJob): boolean {
  const model = readInstalledModels()[job.modelId];
  const runtime = engineById(job.engine)?.runtime;
  if (!model || !runtime) return false;
  if (runtime.placement === 'gateway') return true;
  const meta = readGgufMeta(model.filePath);
  const controls = runtime.acceptsFor
    ? runtime.acceptsFor({
        modelPath: model.filePath,
        meta: meta.ok ? meta : null,
        profile: profileFor(model, job.engine),
      })
    : runtime.accepts;
  return controls.resources === true;
}

/**
 * The pairs to try, deduped, baseline first: the current shape, the other
 * resource mode at the same context (only where the engine prices it), then one
 * or two smaller contexts (a smaller KV cache hands VRAM back to the expert
 * cache — the one change with a large effect on a card this size). An opted-in
 * axis appends its own candidate at the baseline context, so the comparison is
 * one variable at a time.
 */
async function candidatesFor(
  job: TuneJob,
  currentHeadroom: boolean,
  axes: TuneAxes,
): Promise<TuneCandidate[]> {
  const modelId = job.modelId;
  const engineId = job.engine;
  const auto = await autoCtxFor(modelId, engineId, currentHeadroom, job.target);
  const model = readInstalledModels()[modelId];
  const meta = model ? readGgufMeta(model.filePath) : null;
  const ceiling = meta?.ok ? meta.maxCtx : undefined;
  const runtime = engineById(engineId)?.runtime;
  if (runtime?.tune?.candidates) {
    const stored = model ? profileFor(model, engineId) : {};
    const [detect, storage] = await Promise.all([
      detectDependencies().catch(() => null),
      model ? detectStorageForPath(model.filePath) : Promise.resolve(undefined),
    ]);
    const installs = installedEnginesFor(engineId);
    const install = job.target
      ? installs.find((candidate) => candidate.target === job.target) ?? installs[0]
      : installs[0];
    const binary = install?.binaries?.[0];
    const declared = runtime.tune.candidates({
      profile: stored,
      meta: meta?.ok ? meta : null,
      ...(model ? { modelPath: model.filePath } : {}),
      ctx: auto,
      headroom: currentHeadroom,
      ...(job.target ? { target: job.target } : {}),
      ...(binary ? { binary } : {}),
      ...(detect?.vramMb != null ? { vramMb: detect.vramMb } : {}),
      ramBytes: os.totalmem(),
      ramAvailableBytes: os.freemem(),
      ...(storage && (storage.media !== 'unknown' || storage.device || storage.mount) ? { storage } : {}),
      ...(model?.projectorMatch ? { projectorMatch: model.projectorMatch } : {}),
      axes,
    });
    if (!declared.length) throw new Error('the engine declared no tuning candidates');
    return declared.slice(0, 6).map((candidate) => {
      const patch = candidate.patch ?? {};
      if (Object.keys(patch).length > 0) {
        const normalized = runtime.profile?.normalize({ ...((stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>), ...patch });
        if (!normalized?.ok || Object.entries(patch).some(([key, value]) => JSON.stringify((normalized.profile as Record<string, unknown>)[key]) !== JSON.stringify(value))) {
          throw new Error(`the engine's profile normalizer does not preserve tuning candidate '${candidate.label}'`);
        }
      }
      return {
        ctx: candidate.ctx && candidate.ctx > 0 ? candidate.ctx : auto,
        headroom: candidate.headroom ?? currentHeadroom,
        ...(Object.keys(patch).length > 0 ? { profile: patch } : {}),
        ...(candidate.label ? { label: candidate.label } : {}),
      };
    });
  }
  const out: TuneCandidate[] = [];
  const push = (ctx: number, headroom: boolean) => {
    if (ctx <= 0) return;
    if (out.some((c) => c.ctx === ctx && c.headroom === headroom)) return;
    out.push({ ctx, headroom });
  };
  push(auto, currentHeadroom);
  if (resourceModePriced(job)) push(auto, !currentHeadroom);
  // The two ladder rungs directly below auto — the SAME table the run page's
  // picker renders (`/plan` serves `ctxLadder` from here), clamped by the
  // model's declared ceiling like the chips are, so the search cannot offer a
  // context the form disables, and a ladder edit moves both.
  for (const smaller of CTX_LADDER.filter((step) => step < auto && (ceiling === undefined || step <= ceiling)).slice(-2)) {
    push(smaller, currentHeadroom);
  }
  // A SAVED context answers `auto`, so without this the search could only walk
  // down: a first tune that lands at 16K makes 16K the baseline, and every later
  // tune is measured at 16K and below — the 32K reading it lost to is never
  // taken again. Only an engine-owned placement stores a ctx this way (a
  // gateway-placement engine's auto is the planner's, recomputed per launch), and
  // the climb is clamped by the model's trained ceiling so the candidate stays
  // inside what the form can show.
  const storedProfile = model ? profileFor(model, engineId) : undefined;
  const storedCtx = storedProfile && typeof storedProfile === 'object'
    ? Number((storedProfile as Record<string, unknown>).maxContext)
    : Number.NaN;
  if (engineById(engineId)?.runtime?.placement === 'engine' && model && Number.isFinite(storedCtx) && storedCtx > 0) {
    const above = CTX_LADDER.find((step) => step > auto && (ceiling === undefined || step <= ceiling));
    if (above !== undefined) push(above, currentHeadroom);
  }
  if (axes.drafting && auto > 0) {
    // Only when the engine's own form declares the switch: a family with no
    // drafter has nothing to measure, and writing the key would be a dead
    // setting. `off` is the candidate; the baseline already runs the stored
    // choice, so the pair is "what I have" vs "without the draft layer".
    const sw = draftSwitch(job);
    // A profile that already runs with the drafter off has nothing to compare
    // against: the baseline IS the "without" reading, and turning the drafter
    // back ON is a different question the form answers directly.
    if (sw && sw.storedValue !== 'off') {
      const patch = { [sw.key]: 'off' };
      // The candidate is only worth a full model load if the launch will HONOUR
      // it. `spawnPlan` reads the profile through the engine's own normalizer, so
      // a profile spec whose form offers `off` but whose `normalize` drops the
      // key would measure the SAME configuration twice and label the second one
      // "drafting off" — a wrong answer the operator cannot see through. A
      // registered engine that drifts that way is reported, not silently skipped.
      const keptPatch = engineById(engineId)?.runtime?.profile?.normalize(patch);
      const honoured = keptPatch?.ok === true && (keptPatch.profile as Record<string, unknown>)[sw.key] === 'off';
      if (honoured) {
        out.push({ ctx: auto, headroom: currentHeadroom, profile: patch });
      } else {
        log(job, 'the drafter axis is skipped: this engine offers the switch but cannot keep it (its profile normalizer drops the choice)');
      }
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

/**
 * Stop the model's live run and wait for the port and the VRAM to come back.
 *
 * The wait is not politeness: the next candidate launches on the same weights,
 * and a previous process that is still draining holds VRAM and the port, so its
 * reading would be about two engines competing for one card. A launch that will
 * not stop is therefore a measurement we cannot take — reported, not measured
 * through.
 */
async function stopActive(modelId: string, job: TuneJob): Promise<{ ok: true } | { ok: false; error: string }> {
  const existing = activeRunFor(modelId);
  if (!existing) return { ok: true };
  log(job, `stopping the running launch (${existing.id})`);
  stopLocalRun(existing.id);
  const poll = deps.stopPollMs ?? STOP_POLL_MS;
  const deadline = deps.stopDeadlineMs ?? STOP_DEADLINE_MS;
  for (let waited = 0; waited < deadline; waited += poll) {
    await sleep(poll);
    if (!activeRunFor(modelId)) return { ok: true };
  }
  return {
    ok: false,
    error: `the running launch (${existing.id}) did not stop within ${Math.round(deadline / 1000)} s — measuring now would price two engines sharing one card`,
  };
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

/**
 * Record a candidate this machine would not run and move on.
 *
 * A tune is minutes of full model loads, and on an engine-owned placement a
 * single shape can be unusable for reasons the gateway cannot pre-compute (the
 * engine owns the expert-cache split, so "does this context fit" is answered by
 * the launch, not by the planner — ADR-0044 §5). Failing the WHOLE job on that
 * one shape would throw away every reading already taken; the job instead ranks
 * what it could measure and names what it could not.
 */
function skipCandidate(job: TuneJob, candidate: TuneCandidate, reason: string): void {
  (job.skipped ??= []).push({
    ctx: candidate.ctx,
    headroom: candidate.headroom,
    reason,
    ...(candidate.label ? { label: candidate.label } : {}),
  });
  log(job, `candidate ${job.index + 1} skipped: ${reason}`);
}

async function runJob(job: TuneJob, candidates: TuneCandidate[]): Promise<void> {
  for (let i = 0; i < candidates.length; i += 1) {
    if (cancelled.has(job.id)) {
      await endWithoutSaving(job, 'cancelled');
      return;
    }
    const candidate = candidates[i];
    job.index = i;
    const axisNote = candidateLogNote(candidate);
    log(job, `candidate ${i + 1}/${candidates.length}: ctx ${candidate.ctx} · ${candidate.headroom ? 'leave room' : 'full performance'}${axisNote}`);
    const stopped = await stopActive(job.modelId, job);
    if (!stopped.ok) {
      // Not a candidate's fault: the PREVIOUS engine still holds the card, so
      // every later reading would price two launches. There is nothing to skip
      // to — this is the isolation the measurement depends on.
      log(job, stopped.error);
      job.state = 'failed';
      job.error = stopped.error;
      return;
    }

    // A candidate's profile patch is TRANSIENT: the launch sees the merged
    // profile (stored + patch) through `profileOverride`, while the registry
    // keeps what the operator had. Only the winner's patch is written below.
    const stored = readInstalledModels()[job.modelId];
    const base = stored ? profileFor(stored, job.engine) : undefined;
    const patched = candidate.profile
      ? { ...((base && typeof base === 'object' ? base : {}) as Record<string, unknown>), ...candidate.profile }
      : undefined;
    // The form the operator already runs is the one being measured: kv, ngl and
    // extra arguments ride along from launchDefaults, and only the two numbers
    // the search varies (ctx, resource mode) are replaced. `rememberDefaults`
    // stays off — a throwaway candidate must never write the form.
    const priorForm = stored ? launchDefaultsFor(stored, job.engine) : undefined;
    const started = await startLocalRun({
      modelId: job.modelId,
      engine: job.engine,
      ...(job.target ? { target: job.target } : {}),
      options: {
        ...(priorForm ?? DEFAULT_RUN_OPTIONS),
        ctx: candidate.ctx,
        headroom: candidate.headroom,
        autoRestart: false,
      },
      ...(patched ? { profileOverride: patched } : {}),
      rememberDefaults: false,
    });
    if (!started.ok) {
      // Nothing was started, so nothing is left to stop.
      skipCandidate(job, candidate, `the launch was refused — ${started.error}`);
      continue;
    }
    const ready = await waitReady(started.run.id, job);
    if (!ready.ok) {
      if (cancelled.has(job.id)) {
        await endWithoutSaving(job, 'cancelled');
        return;
      }
      skipCandidate(job, candidate, ready.error);
      // A launch that never became ready is still loading (or died half-loaded):
      // stop it here so it does not hold the card into the next candidate.
      stopLocalRun(started.run.id);
      continue;
    }
    if (ready.ctx !== candidate.ctx) log(job, `the engine resolved ctx ${ready.ctx}`);

    // The job's own controller, so Cancel interrupts a request already in
    // flight instead of waiting out BENCHMARK_TIMEOUT_MS with the card loaded.
    const abort = aborts.get(job.id);
    const measured = await benchmarkLocalRun(started.run.id, {
      warmup: true,
      reps: TUNE_REPS,
      ...(abort ? { signal: abort.signal } : {}),
    });
    if (!measured.ok) {
      if (measured.code === 'cancelled' || cancelled.has(job.id)) {
        await endWithoutSaving(job, 'cancelled');
        return;
      }
      skipCandidate(job, candidate, `the measurement failed — ${measured.error}`);
      stopLocalRun(started.run.id);
      continue;
    }
    const candidateDraft = Object.values(candidate.profile ?? {}).find(
      (value) => value === 'off' || value === 'mtp' || value === 'dflash2',
    ) as 'mtp' | 'dflash2' | 'off' | undefined;
    const hasPatch = Boolean(candidate.profile && Object.keys(candidate.profile).length > 0);
    job.results.push({
      ctx: ready.ctx,
      headroom: candidate.headroom,
      ...measured.result,
      ...(candidateDraft ? { drafting: candidateDraft } : {}),
      ...(hasPatch ? { patch: candidate.profile } : {}),
      ...(candidate.label ? { label: candidate.label } : {}),
    });
    const spread = measured.result.stddev !== undefined ? ` ± ${measured.result.stddev}` : '';
    log(
      job,
      `measured ${measured.result.tokPerSec}${spread} tok/s (${measured.result.tokens} tokens in ${measured.result.ms} ms${measured.result.samples ? `, ${measured.result.samples.length} runs` : ''})${axisNote}`,
    );
  }

  // Ranking policy, not "whichever number was biggest": the fastest candidate is
  // the reference, every candidate whose mean sits INSIDE the pooled noise band
  // (see bandFor below) is considered tied, and the tie is broken by what the
  // operator gains, not by luck — more context first, then the shape that
  // changes least (no searched patch, the current resource mode), and only then
  // the raw rate. A 2 % "win" that costs half the context is not a win on this
  // machine.
  const baselineHeadroom = candidates[0]?.headroom ?? true;
  const fastest = [...job.results].sort((a, b) => b.tokPerSec - a.tokPerSec)[0];
  if (!fastest) {
    // Every shape was refused by the machine. Say WHY with the engine's own
    // words: "no candidate produced a measurement" alone leaves the operator
    // with a failed tune and no fix.
    const last = job.skipped?.[job.skipped.length - 1];
    await endWithoutSaving(
      job,
      'failed',
      last ? `no candidate could be measured on this machine — ${last.reason}` : 'no candidate produced a measurement',
    );
    return;
  }
  job.fastest = fastest;
  // The band is the WIDER of the two spreads: the fastest mean is no more
  // trustworthy than the candidate it is being compared against, and a
  // candidate that wobbled by 4 % cannot lose to one that wobbled by 1 %.
  const bandFor = (result: TuneResult): number => Math.max(
    fastest.stddev ?? 0,
    result.stddev ?? 0,
    fastest.tokPerSec * TUNE_TIE_TOLERANCE,
  );
  const noise = bandFor(fastest);
  const tied = job.results.filter((result) => fastest.tokPerSec - result.tokPerSec <= bandFor(result));
  const deviation = (result: TuneResult): number =>
    (result.patch && Object.keys(result.patch).length > 0 ? 1 : 0) + (result.headroom === baselineHeadroom ? 0 : 1);
  const best = [...tied].sort((a, b) => b.ctx - a.ctx || deviation(a) - deviation(b) || b.tokPerSec - a.tokPerSec)[0];
  job.best = best;
  if (best !== fastest) {
    const modeTag = (result: TuneResult): string => {
      const mode = result.headroom ? 'leave room' : 'full performance';
      const labelPart = result.label && result.label !== mode && result.label !== 'baseline'
        ? ` · ${result.label}`
        : '';
      const draftPart = result.drafting && !result.label?.includes(result.drafting)
        ? ` · drafting ${result.drafting}`
        : '';
      return `${result.ctx} · ${mode}${labelPart}${draftPart}`;
    };
    log(
      job,
      `the fastest reading (ctx ${modeTag(fastest)} at ${fastest.tokPerSec} tok/s) is inside the noise band (± ${Math.round(noise * 10) / 10}); keeping ctx ${modeTag(best)} instead, because this host cannot tell the two apart`,
    );
  }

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
    ...(best.patch ?? {}),
    maxContext: best.ctx,
    resourceMode: best.headroom ? 'work' : 'performance',
  };
  // `setEngineProfile` runs the engine's OWN normalize, so a field the profile
  // does not declare is dropped on the way in. A gateway-placement engine
  // (llama.cpp) keeps no ctx/resource-mode there — its ctx comes from the
  // launch form — so `persisted` reports the truth about THOSE two numbers
  // instead of a "saved" the next load contradicts.
  const spec = engineById(job.engine)?.runtime?.profile;
  const normalized = spec ? spec.normalize(merged) : null;
  const kept = normalized && normalized.ok ? (normalized.profile as Record<string, unknown>) : {};
  const keepsCtx = typeof kept.maxContext === 'number';
  const keepsMode = kept.resourceMode === 'work' || kept.resourceMode === 'performance';
  // The searched axis needs no check: `candidatesFor` only offers a candidate
  // whose patch the SAME normalizer keeps, so `kept` carries the winner's
  // choice by construction.
  const dropped = [
    keepsCtx ? null : 'ctx',
    keepsMode ? null : 'the resource mode',
  ].filter((part): part is string => part !== null);
  job.persisted = dropped.length === 0;
  // Write whatever this engine KEEPS — even when that is only the searched
  // axis. The old behaviour skipped the write whenever ctx / mode were dropped,
  // which silently threw the winner's drafter choice away on llama.cpp: the
  // landing launch ran it, the next Start did not.
  const savedNote = [
    ...(keepsCtx ? [`ctx ${best.ctx}`] : []),
    ...(keepsMode ? [best.headroom ? 'leave room' : 'full performance'] : []),
    ...(best.drafting ? [`drafting ${best.drafting}`] : []),
    ...Object.entries(best.patch ?? {}).filter(([key]) => !['maxContext', 'resourceMode', 'drafting'].includes(key)).map(([key, value]) => `${key} ${String(value)}`),
  ];
  if (Object.keys(kept).length > 0 && savedNote.length > 0) {
    const saved = setEngineProfile(job.modelId, job.engine, merged);
    if (!saved.ok) {
      await endWithoutSaving(job, 'failed', saved.error);
      return;
    }
  }
  if (job.persisted) {
    log(job, `saved: ${savedNote.join(', ')}`);
  } else if (savedNote.length > 0) {
    log(
      job,
      `saved the storable part (${savedNote.join(', ')}); this engine's profile does not keep ${dropped.join(' / ')}, so those apply to the launch started below and are remembered by the run form`,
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
    ...(best.stddev !== undefined ? { stddev: best.stddev } : {}),
  });

  // Leave the winner RUNNING — a tune that ends stopped would make the operator
  // load the model again to use the answer it just found. Seed from the prior
  // launchDefaults (not stock DEFAULT_RUN_OPTIONS) so kv / ngl / extraArgs
  // the operator already chose survive; the engine-private knobs (flash
  // attention, threads, reasoning parsing) live in that engine's profile and
  // are seeded by the form itself. Only
  // two numbers Tune measured are overwritten. Candidates pass
  // rememberDefaults: false; the winner keeps the default on so the next visit
  // seeds from this pair. A losing launch that will not go away blocks the
  // landing: starting anyway would put TWO engines on one model while the
  // operator is told "tuned", so the measurement is kept and the relaunch is
  // reported instead.
  const rested = await stopActive(job.modelId, job);
  const prior = launchDefaultsFor(readInstalledModels()[job.modelId]!, job.engine);
  // The landing launch must be the winning CANDIDATE, not "whatever the saved
  // profile says". The save is skipped when the profile cannot keep ctx / the
  // resource mode, and a storable axis must survive that skip; `merged` is
  // exactly the candidate's shape, so the launch reads the same value whether or not
  // the write above happened.
  const relaunch = rested.ok
    ? await startLocalRun({
        modelId: job.modelId,
        engine: job.engine,
        ...(job.target ? { target: job.target } : {}),
        options: { ...(prior ?? DEFAULT_RUN_OPTIONS), ctx: best.ctx, headroom: best.headroom },
        profileOverride: merged,
      })
    : null;
  if (!rested.ok) log(job, `the winner was not relaunched: ${rested.error}`);
  else if (relaunch && !relaunch.ok) log(job, `the tuned launch was refused: ${relaunch.error}`);
  job.state = 'done';
}

export function startTuneJob(input: { modelId: string; engine: string; headroom: boolean; target?: string; axes?: TuneAxes }): { ok: true; job: TuneJob } | { ok: false; code: string; error: string } {
  const model = readInstalledModels()[input.modelId];
  if (!model) return { ok: false, code: 'model-missing', error: 'the model is not installed' };
  // A disabled model cannot be launched, so a tune would report `failed` on its
  // first candidate instead of saying why. Refuse it here with the same code the
  // runner uses.
  if (model.enabled === false) {
    return { ok: false, code: 'model-disabled', error: `model '${input.modelId}' is disabled — enable it on the installed-models page first` };
  }
  if (!engineById(input.engine)?.runtime) return { ok: false, code: 'unknown-engine', error: `unknown engine '${input.engine}'` };
  const unsupported = engineById(input.engine)?.runtime?.tune?.unsupportedReason;
  if (unsupported) return { ok: false, code: 'tune-unsupported', error: unsupported };
  if (!resolveEngineEnabled(input.engine, engineById(input.engine)?.enabledByDefault)) {
    return { ok: false, code: 'engine-disabled', error: `engine '${input.engine}' is disabled in local settings — enable it there before tuning` };
  }
  // The build target is the operator's pick from the run form. An unknown id
  // would fail every candidate one launch at a time; refuse it up front.
  if (input.target) {
    const declared = engineById(input.engine)?.targets(process.platform, process.arch) ?? [];
    const known = declared.some((t) => t.id === input.target)
      || installedEnginesFor(input.engine).some((row) => row.target === input.target);
    if (!known) {
      return { ok: false, code: 'unknown-target', error: `engine '${input.engine}' has no '${input.target}' build for this platform` };
    }
  }
  // ONE measurement per machine at a time. Two tunes overlap their model loads,
  // so each candidate would be measured with the other job's model resident —
  // numbers that describe two engines on one card and that the noise band then
  // happily reports as a win.
  for (const existing of jobs.values()) {
    if (existing.state !== 'running') continue;
    return {
      ok: false,
      code: 'tune-running',
      error: existing.modelId === input.modelId
        ? 'a tune of this model is already running'
        : `a tune of '${existing.modelId}' is already running — one measurement at a time, or both readings would be taken with two models on the card`,
    };
  }
  // Same reason, other direction: a DIFFERENT model already serving holds VRAM
  // and the port range. Tune stops this model's own launch (that is the point),
  // but it will not stop someone else's serving run to take a reading.
  const resident = servingRuns().find((run) => run.modelId !== input.modelId);
  if (resident) {
    const name = readInstalledModels()[resident.modelId]?.name ?? resident.modelId;
    return {
      ok: false,
      code: 'tune-busy',
      error: `'${name}' is serving right now — a tune reloads this model several times and would measure two models sharing one card. Stop it first, or tune from an idle machine`,
    };
  }
  trimFinishedTuneJobs();
  seq += 1;
  const job: TuneJob = {
    id: `tune-${Date.now().toString(36)}-${seq.toString(36)}`,
    modelId: input.modelId,
    engine: input.engine,
    ...(input.target ? { target: input.target } : {}),
    state: 'running',
    index: 0,
    total: 0,
    results: [],
    ...(input.axes ? { axes: input.axes } : {}),
    lines: [],
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  const abort = new AbortController();
  aborts.set(job.id, abort);
  // The candidate list needs the machine reading (auto ctx), so it is built
  // inside the job: the POST answers with an id and the console polls.
  void (async () => {
    try {
      const candidates = await candidatesFor(job, input.headroom, input.axes ?? {});
      job.total = candidates.length;
      log(job, `${candidates.length} candidate launches${job.target ? ` on ${job.engine} · ${job.target}` : ''}; each is a full model load, measured with one warmup + ${TUNE_REPS} timed requests`);
      await runJob(job, candidates);
    } catch (err) {
      job.state = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
    } finally {
      job.finishedAt = Date.now();
      cancelled.delete(job.id);
      aborts.delete(job.id);
      // Bounded registry: the finished job's transcript does not outlive the
      // retention window (the build-job supervisor follows the same rule).
      trimFinishedTuneJobs();
    }
  })();
  return { ok: true, job };
}

/** The newest jobs, RUNNING first. Only one tune runs at a time (`tune-running`
 *  refuses a second), so the live job is also the newest one today — the
 *  ordering is stated rather than inferred because the console reattaches to
 *  the job at the TOP of this list, and that must not quietly depend on the
 *  refusal rule continuing to hold. */
export function listTuneJobs(): TuneJob[] {
  return [...jobs.values()]
    .sort((a, b) => {
      const live = Number(b.state === 'running') - Number(a.state === 'running');
      return live !== 0 ? live : b.startedAt - a.startedAt;
    })
    .slice(0, 20);
}

export function getTuneJob(id: string): TuneJob | null {
  return jobs.get(id) ?? null;
}

export function cancelTuneJob(id: string): { ok: boolean; error?: string } {
  const job = jobs.get(id);
  if (!job) return { ok: false, error: 'unknown tune job' };
  if (job.state !== 'running') return { ok: false, error: 'the tune already finished' };
  cancelled.add(id);
  // Interrupt the request in flight too: a three-repetition measurement on a
  // large model is tens of seconds, and "cancel" that waits for it is not one.
  aborts.get(id)?.abort();
  return { ok: true };
}
