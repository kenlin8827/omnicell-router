/**
 * Engine build jobs (ADR-0045 §9).
 *
 * A BUILD produces the launch input an engine derives — the pack, written by
 * the engine's own tooling. A build is
 * NOT a run: no port, no health probe, no adoption, no restart budget. It
 * spawns the engine's build steps in order, streams their output into a per-job log
 * ring, and finishes. Interruption safety comes from the packer's own
 * contract — the completion marker is published last and `looksLikePack`
 * requires it — so a gateway restart mid-build needs no bookkeeping here: the
 * half-written pack simply never matches, and the next build rewrites it.
 *
 * The module names no engine: the argv comes from the engine's
 * `EngineRuntime.build`, the same registry the runner reads (ADR-0045).
 */
import { spawn } from 'node:child_process';
import { EventRing, MIHOMO_LOG_RING_CAPACITY, nextRingEventId } from '../utils/event-ring.js';
import type { EngineSpawnSpec } from './engine-runtime.js';
import { resolveEngineEnabled } from './settings.js';
import { engineById, readInstalledEngines } from './engines.js';
import { profileFor, readInstalledModels, rescanModelMeta } from './model-store.js';
import { readGgufMeta } from './gguf.js';
import { localProxyEnv } from './transport.js';
import { pipeChildLines } from './engine-runtime.js';
import type { LocalRunChildLike } from './engine-runtime.js';
import {
  sanitizeRunLogText,
  type LocalRunLogLine,
  type LocalRunSpawnLike,
} from './runner.js';

export type BuildJobStatus = 'building' | 'done' | 'failed';

export interface BuildJob {
  id: string;
  modelId: string;
  engine: string;
  status: BuildJobStatus;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Machine-readable error class for `error` (`build-step-exited`), so the
   *  console localizes instead of showing the backend sentence raw — the same
   *  `code` + `error` pair `LocalRun.lastErrorCode` carries (ADR-0046). */
  errorCode?: string;
}

const jobs = new Map<string, BuildJob>();
const logs = new Map<string, EventRing<LocalRunLogLine>>();
/** Finished jobs the console's poll still shows; the oldest beyond this go. */
const FINISHED_JOBS_KEPT = 20;
let jobSeq = 0;

let testSpawn: LocalRunSpawnLike | null = null;

/** Test seam, mirroring setLocalRunnerDepsForTests. */
export function setBuildJobDepsForTests(deps: { spawnImpl?: LocalRunSpawnLike } | null): void {
  testSpawn = deps?.spawnImpl ?? null;
}

function ringFor(id: string): EventRing<LocalRunLogLine> {
  let ring = logs.get(id);
  if (!ring) {
    ring = new EventRing<LocalRunLogLine>(undefined, MIHOMO_LOG_RING_CAPACITY);
    logs.set(id, ring);
  }
  return ring;
}

export function appendBuildLog(id: string, stream: LocalRunLogLine['stream'], raw: string): void {
  const text = sanitizeRunLogText(raw);
  if (text === null) return;
  const ts = Date.now();
  ringFor(id).append({ id: nextRingEventId('b-', ts), ts, stream, text });
}

export function buildLogs(id: string, limit = 300): LocalRunLogLine[] {
  const rows = ringFor(id).rows();
  return limit >= rows.length ? rows : rows.slice(rows.length - limit);
}

/** Newest first; finished history is capped, building jobs are always listed. */
export function listBuildJobs(): BuildJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Drop the finished jobs (and their rings) beyond the retention cap. Applied
 * when a job finishes, so the cap is enforced on a job transition rather than
 * on the console's poll — a read path never mutates the registry.
 */
function trimFinishedJobs(): void {
  const finished = [...jobs.values()]
    .filter((job) => job.status !== 'building')
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  for (const job of finished.slice(FINISHED_JOBS_KEPT)) {
    jobs.delete(job.id);
    logs.delete(job.id);
  }
}

export function getBuildJob(id: string): BuildJob | null {
  return jobs.get(id) ?? null;
}

export type StartBuildResult = { ok: true; job: BuildJob } | { ok: false; code: string; error: string };

/**
 * Start one build for one (model, engine). The steps come from the engine's
 * runtime; a refusal (incomplete workspace, missing tool) surfaces as the
 * error rather than spawning something half-formed.
 */
export async function startBuildJob(opts: { modelId: string; engine: string }): Promise<StartBuildResult> {
  const model = readInstalledModels()[opts.modelId];
  if (!model) return { ok: false, code: 'model-missing', error: `model '${opts.modelId}' is not in the registry` };
  const engine = engineById(opts.engine);
  if (!engine) return { ok: false, code: 'unknown-engine', error: `unknown engine '${opts.engine}'` };
  if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
    return { ok: false, code: 'engine-disabled', error: `${engine.name} is disabled in local settings — enable it there before building` };
  }
  const build = engine.runtime?.build;
  if (!build) return { ok: false, code: 'engine-cannot-build', error: `${engine.name} has no launch input it can build` };
  // One active build per (model, engine): two packers writing one pack dir
  // would interleave their writes into a single weight set.
  for (const job of jobs.values()) {
    if (job.modelId === opts.modelId && job.engine === engine.id && job.status === 'building') {
      return { ok: false, code: 'build-active', error: `a build is already running for this model on ${engine.name} (job ${job.id})` };
    }
  }

  const job: BuildJob = {
    id: `build-${Date.now().toString(36)}-${(jobSeq++).toString(36)}`,
    modelId: opts.modelId,
    engine: engine.id,
    status: 'building',
    startedAt: Date.now(),
  };
  // Register BEFORE asking the engine for its spawn plan: `build()` is async, so two
  // near-simultaneous requests (two tabs, a double click, a retry) both passed
  // the active-build guard above and both spawned a packer into the same output
  // directory — exactly the interleaving the guard exists to prevent. A refusal
  // or a throw must remove the placeholder again, or the model stays locked out
  // of every later build.
  jobs.set(job.id, job);
  const abandon = (): void => {
    jobs.delete(job.id);
    logs.delete(job.id);
  };
  // The installed binary is only a discovery fallback (a workspace that ships
  // its tooling beside the engine); the model path anchors everything else.
  const install = Object.values(readInstalledEngines()).find((row) => row.engine === engine.id);
  let plan: Awaited<ReturnType<typeof build>>;
  try {
    plan = await build({
      jobId: job.id,
      modelPath: model.filePath,
      profile: profileFor(model, engine.id),
      ...(install?.binaries[0] ? { binary: install.binaries[0] } : {}),
    });
  } catch (err) {
    abandon();
    return { ok: false, code: 'build-refused', error: err instanceof Error ? err.message : `${engine.name} could not plan this build` };
  }
  if (!Array.isArray(plan)) {
    abandon();
    return { ok: false, code: plan.code ?? 'build-refused', error: plan.error };
  }

  appendBuildLog(job.id, 'gateway', `building the ${engine.name} launch input for ${model.filePath}`);
  void executeBuildSteps(job, plan);
  return { ok: true, job };
}

async function executeBuildSteps(job: BuildJob, plan: EngineSpawnSpec[]): Promise<void> {
  for (const step of plan) {
    // A step already satisfied needs no process: the engine declares the test
    // (`skipIf`), so a restart mid-chain resumes where it stopped instead of
    // repacking finished work.
    if (step.skipIf?.()) {
      appendBuildLog(job.id, 'gateway', `${step.name ?? 'step'} already present, skipped`);
      continue;
    }
    const code = await spawnBuildStep(job, step);
    if (code !== 0) {
      job.status = 'failed';
      job.errorCode = 'build-step-exited';
      job.error = `${step.name ?? 'build'} exited (code ${code ?? 'null'})`;
      job.finishedAt = Date.now();
      appendBuildLog(job.id, 'gateway', job.error);
      trimFinishedJobs();
      return;
    }
  }
  job.status = 'done';
  job.finishedAt = Date.now();
  appendBuildLog(job.id, 'gateway', 'build finished');
  // The build changed what the engine can serve (the pack is ON DISK now), so
  // the model's cached verdicts are stale: re-derive them, and the console's
  // next list flips the engine to runnable with no restart (ADR-0045 §9).
  rescanModelMeta(job.modelId);
  trimFinishedJobs();
}

/**
 * What a catalog download does next, once its files are on disk.
 *
 * "Downloaded" is not "runnable": a model whose launch input the ENGINE derives
 * (a pack, or the in-place tokenizer) is still `serves: false` until that input
 * exists. Asking the engine's own verdict (`buildable`) is what keeps this
 * engine-agnostic — the gateway never decides by name that a model "needs a
 * pack". `null` means nothing to do: the model already runs, or no engine can
 * derive what it is missing (the console's Pack button covers that case).
 *
 * A start that fails is returned, not thrown, and it changes nothing about the
 * model: `startBuildJob` only registers a job on success, so a failure leaves
 * the model `buildable` and its Pack button in place — that IS the retry path.
 */
export async function prepareAfterDownload(
  model: { id: string; filePath: string },
  engineId: string,
): Promise<
  | { status: 'started'; jobId: string }
  | { status: 'refused'; code: string; error: string }
  | undefined
> {
  const engine = engineById(engineId);
  if (!engine?.runtime) return undefined;
  const row = readInstalledModels()[model.id];
  const verdict = engine.runtime.serves({
    modelPath: model.filePath,
    meta: readGgufMeta(model.filePath),
    profile: row ? profileFor(row, engineId) : undefined,
  });
  // Two ways a build is wanted: the model cannot serve yet and the engine can
  // derive what it is missing (`buildable`), or it serves but a derived
  // artefact would make it better (`preparable` — the draft layer).
  if (verdict.serves ? verdict.preparable !== true : verdict.buildable !== true) return undefined;
  const started = await startBuildJob({ modelId: model.id, engine: engineId });
  // `nothing-to-do` is not a refusal to report: the verdict said work was left
  // and the engine has since caught up (a build that finished between the two
  // reads). Saying "still needs preparing, use Pack" there would send the
  // operator to a button that does nothing.
  if (!started.ok && started.code === 'nothing-to-do') return undefined;
  return started.ok
    ? { status: 'started', jobId: started.job.id }
    : { status: 'refused', code: started.code, error: started.error };
}

/** Spawn one build step and resolve with its exit code (-1 when the spawn failed). */
function spawnBuildStep(job: BuildJob, step: EngineSpawnSpec): Promise<number | null> {
  const spawnImpl = testSpawn ?? ((cmd: string, args: string[], o: Record<string, unknown>) => spawn(cmd, args, o as never));
  return new Promise((resolve) => {
    let child: LocalRunChildLike;
    try {
      child = spawnImpl(step.cmd, step.args, {
        cwd: step.cwd,
        detached: false,
        // Piped so the build log drawer can show the tool's own words; both
        // pipes are drained, so a chatty build never blocks on a full buffer.
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        // A tool that reads a mirror or a token from the environment gets the
        // gateway's own (the same values a model download uses), so a machine
        // that can fetch the model can also prepare it. A step that DIALS the
        // hub also gets the market's egress env: a draft layer fetched over a
        // direct dial while the weights came through the proxy is the same
        // leak the market switch exists to prevent.
        ...(step.env || step.network ? { env: { ...process.env, ...(step.network ? localProxyEnv() : {}), ...step.env } } : {}),
      });
    } catch (err) {
      appendBuildLog(job.id, 'gateway', `spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      resolve(-1);
      return;
    }
    appendBuildLog(job.id, 'gateway', `process started (pid ${child.pid ?? '?'})`);
    pipeChildLines(child.stdout ?? null, (line) => appendBuildLog(job.id, 'stdout', line));
    pipeChildLines(child.stderr ?? null, (line) => appendBuildLog(job.id, 'stderr', line));
    child.on?.('error', (err: Error) => {
      appendBuildLog(job.id, 'gateway', `spawn error: ${err.message}`);
      resolve(-1);
    });
    child.on?.('exit', (code: number | null) => resolve(code));
  });
}
