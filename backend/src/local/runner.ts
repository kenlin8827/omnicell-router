/**
 * Local model run supervisor (Local Models console).
 *
 * A RUN is one launched inference server process serving one registry model
 * over its OpenAI-compatible HTTP API. Ownership follows the mihomo sidecar
 * doctrine's division (ADR-0022): a run this gateway spawned is bound to the
 * gateway's lifetime and killed on its exit. A survivor of a hard-killed
 * gateway is ADOPTED on boot once its pid AND its command line both prove it is
 * still one of our engines (a recycled pid belongs to a stranger — ADR-0043's
 * 2026-11-29 amendment), so the record re-enters `starting` and the readiness
 * poll resumes; deafness is deliberately NOT an adoption or a death gate, since
 * llama-server answers `/health` 503 while loading and a package engine's
 * front-end binds only after the engine is READY. A row an older sweep closed too early is
 * re-probed from the runs-list poll (LAST-READOPT probe, throttled per id).
 * Runs persist as `<ocrHome>/engines/runs.json` so a restart never loses sight
 * of a live server it started.
 *
 * Today the runner drives llama.cpp's `llama-server`, the package engines, and
 * any future engine — through ONE abstraction: each engine ships an
 * `EngineRuntime` (file gate, placement authority, spawn plan, profile) and this
 * module asks it instead of branching on an engine name (ADR-0045). Layered
 * execution for gateway-placed engines IS llama.cpp's `-ngl N` (N layers in
 * VRAM, the rest on CPU/RAM, mmap streaming the remainder from disk); the
 * placement plan (`plan.ts`) computes N and the console's automatic-layer-plan
 * panel previews it. Engines that declare their own placement are launched
 * with `ngl: -1` and no layer plan at all.
 *
 * Process output lands in a per-run ring (`runLogs`) the console's run-log
 * drawer polls. The same ring is snapshotted to
 * `<ocrHome>/engines/run-logs/<id>.json` so a failed launch still has its
 * transcript after a gateway restart (ADR-0043 §5). Prune and delete remove
 * the file with the record.
 *
 * Both the resident ring and the snapshot are retained only for the newest
 * `LOCAL_RUN_LOG_KEEP_RUNS` ENDED runs (`sweepRunLogs`, run at boot, when a
 * run ends, and on prune): an engine that is launched and stopped a thousand
 * times must not leave a thousand rings in the heap or a thousand files on
 * disk. The run RECORD survives the sweep — it is the console's history, and
 * a transcript that aged out simply reads as empty.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LOCAL_RUN_PORT,
  LOCAL_HOST_RAM_FLOOR_MB,
  LOCAL_HOST_RAM_GUARD_SAMPLES,
  LOCAL_HOST_RAM_GUARD_TICK_MS,
  LOCAL_HOST_RAM_HEADROOM_MB,
  LOCAL_RUN_LOG_KEEP_RUNS,
  LOCAL_RUN_MAX_RESTARTS,
  LOCAL_RUN_AFTER_READY_TIMEOUT_MS,
  LOCAL_RUN_READOPT_INTERVAL_MS,
  LOCAL_RUN_READY_TIMEOUT_MS,
  LOCAL_RUN_RESTART_WINDOW_MS,
} from '../config/defaults.js';
import { getOcrHomeDir } from '../cli/paths.js';
import { resolveEngineEnabled } from './settings.js';
import { EventRing, MIHOMO_LOG_RING_CAPACITY, nextRingEventId } from '../utils/event-ring.js';
import {
  engineById,
  engineProcessHintSource,
  engineSupportFor,
  installedEngineFor,
  launchableEngines,
  readInstalledEngines,
  type EngineDef,
  type InstalledEngine,
} from './engines.js';
import type { EngineAfterReadyInput, EngineLaunchTarget, EngineSpawnSpec } from './engine-runtime.js';
import { readGgufMeta, readGgufMetaCached, type GgufMeta } from './gguf.js';
import { autoCtx, engineOwnedCtx, nglForPlan, planPlacement, KV_ELEM_Q8_0 } from './plan.js';
import { controlCompanionPaths, isAttachmentOnly, loraCompanionPaths, modelsRoot, profileFor, profilesOf, readInstalledModels, recordLaunchHistory, refreshCompanionMatchFor, setLaunchDefaults, type InstalledModel } from './model-store.js';
import { detectDependencies, type DetectReport } from './detect.js';
import { findBinaries } from './install.js';
import { detectStorageForPath } from './storage.js';

export { llamaServerArgs } from './llamacpp.js';

/**
 * Detected total VRAM, memoised: the probe shells out to nvidia-smi (seconds),
 * and an engine-owned placement reads this ONE fact per launch (its resource
 * rule needs the card size). A probe failure is a reading of "no card", not an
 * error — an engine that needs no number simply gets none.
 */
let vramProbe: { at: number; mb?: number } | null = null;
async function machineVramMb(): Promise<number | undefined> {
  if (vramProbe && Date.now() - vramProbe.at < 120_000) return vramProbe.mb;
  try {
    const report = await detectDependencies();
    vramProbe = { at: Date.now(), ...(report.vramMb != null ? { mb: report.vramMb } : {}) };
  } catch {
    vramProbe = { at: Date.now() };
  }
  return vramProbe.mb;
}

export type LocalRunStatus = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';

/**
 * The gateway PLANNER's inputs: the values `resolveLocalLaunch` feeds
 * `planPlacement` / `autoCtx`. They stay in the common layer because core
 * consumes them itself (KV bytes, layer split, budget) — not because every
 * engine has them. An engine with `placement: 'engine'` ignores the ones it
 * does not map and declares them `false` in its `accepts`.
 */
export interface PlanInputs {
  /** Context length (tokens); 0 = the planner's auto pick. */
  ctx: number;
  /** Explicit GPU layer count; -1 = the planner's auto split. */
  ngl: number;
  /** KV cache quantised to q8_0 (`--cache-type-k/v q8_0`). */
  kvCacheQ8: boolean;
  /** Resource mode: true reserves VRAM/RAM headroom for the desktop and OS;
   *  false budgets nearly everything for the model (the plan preview used the
   *  same input, so the launch matches the bars). */
  headroom: boolean;
}

/**
 * One launch's submitted form. Engine-private knobs (flash attention, CPU
 * threads, reasoning parsing) are NOT here: they live in the engine's own
 * profile, so no engine sees a control its binary ignores.
 */
export interface LocalRunOptions extends PlanInputs {
  /** Restart the server when it crashes (bounded, see defaults). */
  autoRestart: boolean;
  /** Extra raw CLI arguments appended verbatim (the launch-arguments drawer). */
  extraArgs: string[];
}

export const DEFAULT_RUN_OPTIONS: LocalRunOptions = {
  ctx: 0,
  ngl: -1,
  kvCacheQ8: true,
  autoRestart: true,
  headroom: true,
  extraArgs: [],
};

export interface LocalRun {
  /** Snapshot of defaults on the spawned process; absent on older/adopted runs. */
  requestDefaults?: { temperature?: number };
  id: string;
  modelId: string;
  /** Engine + build target actually launched (`llamacpp` / `vulkan`). */
  engine: string;
  target: string;
  binary: string;
  host: string;
  port: number;
  pid: number | null;
  status: LocalRunStatus;
  /** The effective launch parameters (auto values resolved). */
  ctx: number;
  ngl: number;
  options: LocalRunOptions;
  startedAt: number;
  readyAt?: number;
  stoppedAt?: number;
  exitCode?: number | null;
  lastError?: string;
  /** Machine-readable error class for `lastError` (`engine-died-before-ready`,
   *  `load-timeout`, `engine-exited`, `crashed-restarting`, `spawn-failed`,
   *  `gateway-restarted`). The console localizes on THIS and keeps `lastError`
   *  as the human/raw detail — the same `code` + `error` pair every other
   *  local/ result type already carries. Absent on runs recorded before the
   *  field existed, and for raw engine messages we never minted a code for. */
  lastErrorCode?: string;
  restarts: number;
  /** Auxiliary processes of this run (a vision sidecar, a helper server…), each
   *  with its own port. Their failure is reported, never fatal (ADR-0045). */
  aux?: LocalRunAux[];
  /** OpenAI-compatible base URL path (`/v1`). */
  apiPath: string;
}

/** One sidecar process of a run (ADR-0045; the first sidecar was a vision encoder). */
export interface LocalRunAux {
  /** Short name from the sidecar (`vision`). */
  name: string;
  pid: number | null;
  port?: number;
}

export interface LocalRunLogLine {
  id: string;
  ts: number;
  stream: 'stdout' | 'stderr' | 'gateway';
  text: string;
}

import { pipeChildLines } from './engine-runtime.js';
import type { LocalRunChildLike, LocalRunSpawnLike } from './engine-runtime.js';
// Re-exported from the contract (engine-runtime.ts) — one spelling shared with
// engine modules that spawn helper processes; do not re-declare here.
export type { LocalRunChildLike, LocalRunSpawnLike } from './engine-runtime.js';

export interface LocalRunnerDeps {
  fetchImpl?: typeof fetch;
  spawnImpl?: LocalRunSpawnLike;
  killTreeImpl?: (pid: number) => boolean;
  pidAliveImpl?: (pid: number) => boolean;
  /** The OS command line of a pid, for identity checks before adopting/killing
   *  a pid this process did not spawn (a recycled pid belongs to someone else). */
  processCommandLineImpl?: (pid: number) => string | null;
  readyTimeoutMs?: number;
  /** Deadline of the engine's post-start configuration step (`afterReady`);
   *  absent = `LOCAL_RUN_AFTER_READY_TIMEOUT_MS`. */
  afterReadyTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Minimum gap between two re-adoption probes of closed rows. */
  readoptIntervalMs?: number;
  /** Skip the actual health HTTP probe (unit tests drive status directly). */
  healthProbe?: (port: number) => Promise<boolean>;
  /** Total system RAM in MiB — the launch gate's fact (ADR-0055). Absent =
   *  `os.totalmem()`. */
  totalMemMb?: () => number;
  /** Free system RAM in MiB — the running-model guard's fact. Absent =
   *  `os.freemem()`. */
  freeMemMb?: () => number;
  /** Test seam: replace the launch plan inside `spawnFor`, so a test can hold
   *  a launch while its plan resolves and land a stop/delete in that gap. */
  buildPlanImpl?: (
    run: LocalRun,
    modelPath: string,
    model: InstalledModel | null,
    profileOverride?: Record<string, unknown>,
  ) => Promise<EngineSpawnSpec[] | { error: string }>;
}

let testDeps: LocalRunnerDeps | null = null;

/** Test seam, mirroring setMihomoSidecarDepsForTests. */
export function setLocalRunnerDepsForTests(deps: LocalRunnerDeps | null): void {
  testDeps = deps;
  if (!deps) {
    for (const [id] of children) children.delete(id);
  }
}

function dep<K extends keyof LocalRunnerDeps>(key: K): NonNullable<LocalRunnerDeps[K]> | undefined {
  return testDeps?.[key] as NonNullable<LocalRunnerDeps[K]> | undefined;
}

/* ------------------------------------------------------------------------- *
 * Persisted registry
 * ------------------------------------------------------------------------- */

function runsDir(): string {
  return path.join(getOcrHomeDir(), 'engines');
}

function runsStateFile(): string {
  return path.join(runsDir(), 'runs.json');
}

function readRunRecords(): Record<string, LocalRun> {
  try {
    const parsed = JSON.parse(fs.readFileSync(runsStateFile(), 'utf8')) as Record<string, LocalRun>;
    if (!parsed || typeof parsed !== 'object') return {};
    for (const record of Object.values(parsed)) backfillErrorCode(record);
    return parsed;
  } catch {
    return {};
  }
}

/**
 * Recover `lastErrorCode` for records written before the field existed.
 *
 * Without this, an archive recorded by an older build keeps showing the raw
 * English sentence forever — the console localizes on the CODE, and a missing
 * code is exactly the "unknown, stay raw" path. The sentences below are the
 * ones this module minted, so the mapping is lossless; anything unrecognized
 * is left alone (a raw engine message we never minted a code for).
 */
function backfillErrorCode(record: LocalRun): void {
  if (record.lastErrorCode || !record.lastError) return;
  const text = record.lastError;
  if (text === 'engine process died before becoming ready') record.lastErrorCode = 'engine-died-before-ready';
  else if (text === 'gateway restarted while the engine was running') record.lastErrorCode = 'gateway-restarted';
  else if (/^the engine did not become ready within \d+ min$/.test(text)) record.lastErrorCode = 'load-timeout';
  else if (/^crashed \(exit .+\); restart \d+\/\d+$/.test(text)) record.lastErrorCode = 'crashed-restarting';
  else if (/^engine exited \(code .+\)$/.test(text)) record.lastErrorCode = 'engine-exited';
}

function writeRunRecords(state: Record<string, LocalRun>): void {
  fs.mkdirSync(runsDir(), { recursive: true });
  const tmp = `${runsStateFile()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, runsStateFile());
}

/** Live view: the in-memory map is authoritative for active runs; the file
 *  remembers ended ones until the console prunes them. */
const live = new Map<string, LocalRun>();
const children = new Map<string, ChildProcess | LocalRunChildLike>();
/** Runs adopted from a previous gateway lifetime: they have NO child handle,
 *  so their death is observed by `listLocalRuns` polling the pid instead of a
 *  Node `exit` event. */
const adoptedIds = new Set<string>();
/** Pending crash-respawn timers, so a stop/delete/shutdown can cancel one
 *  instead of resurrecting an engine after the row closed. */
const restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Fresh launches still inside `spawnFor`: the record is persisted before the
 *  plan resolves, so a concurrent poll must not read "no pid yet" as a death. */
const spawningIds = new Set<string>();
const logs = new Map<string, EventRing<LocalRunLogLine>>();
const ANSI_RE = /\x1b\[?[0-9;?]*[a-zA-Z]/g;
const LINE_MAX_CHARS = 2000;

/** One re-adoption probe per id per interval; cleared when the row is
 *  re-adopted, re-closed or deleted. */
const lastReadoptProbe = new Map<string, number>();

/* ------------------------------------------------------------------------- *
 * Engine post-start configuration (`afterReady`)
 * ------------------------------------------------------------------------- */

/** Launch state each spawned PROCESS still owes its engine: set at spawn with
 *  the exact facts the spawn plan received (profile overrides included) and
 *  consumed once by the readiness flip. In memory on purpose — an adopted run
 *  has no entry, because the previous process applied its configuration. */
const afterReadyPending = new Map<string, EngineAfterReadyInput>();
/** Runs whose `afterReady` step is executing right now. While an id is here
 *  its status stays `starting`: flipping early would route clients to a run
 *  whose state is still being applied. */
const afterReadyInFlight = new Set<string>();

/**
 * One raw child-process line as a log ring stores it; null = nothing to log.
 * Shared with the build supervisor (build-jobs.ts) so run and build logs read
 * identically.
 */
export function sanitizeRunLogText(raw: string): string | null {
  const text = raw.replace(ANSI_RE, '').replace(/\r$/, '');
  if (!text.trim()) return null;
  return text.length > LINE_MAX_CHARS ? `${text.slice(0, LINE_MAX_CHARS)}…` : text;
}

/** Engine lines batch; a gateway line (exit, spawn error, timeout) flushes the ring immediately. */
const LOG_FLUSH_MS = 200;
const LOG_FLUSH_LINES = 25;
const logFlush = new Map<string, ReturnType<typeof setTimeout>>();
const dirtyLines = new Map<string, number>();

function runLogFile(id: string): string | null {
  // Run ids are minted here (`run-<base36>-<base36>`). Anything else must not
  // become a path.
  if (!/^run-[a-z0-9-]+$/i.test(id)) return null;
  return path.join(runsDir(), 'run-logs', `${id}.json`);
}

function cancelLogFlush(id: string): void {
  const timer = logFlush.get(id);
  if (timer) clearTimeout(timer);
  logFlush.delete(id);
  dirtyLines.delete(id);
}

/** Rewrite this run's snapshot from the ring. Fail-open: a missed write only
 *  costs the transcript across a restart. */
function writeRunLog(id: string): void {
  const file = runLogFile(id);
  const ring = logs.get(id);
  if (!file || !ring) return;
  const rows = ring.rows();
  if (rows.length === 0) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows));
    fs.renameSync(tmp, file);
  } catch {
    // See the comment above.
  }
}

function noteRunLog(id: string, stream: LocalRunLogLine['stream']): void {
  if (stream === 'gateway') {
    cancelLogFlush(id);
    writeRunLog(id);
    return;
  }
  const n = (dirtyLines.get(id) ?? 0) + 1;
  if (n >= LOG_FLUSH_LINES) {
    cancelLogFlush(id);
    writeRunLog(id);
    return;
  }
  dirtyLines.set(id, n);
  if (logFlush.has(id)) return;
  logFlush.set(id, setTimeout(() => {
    logFlush.delete(id);
    dirtyLines.delete(id);
    writeRunLog(id);
  }, LOG_FLUSH_MS));
}

/** Drop the ring and its snapshot together (prune, delete). */
function forgetRunLog(id: string): void {
  cancelLogFlush(id);
  logs.delete(id);
  const file = runLogFile(id);
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* already gone */ }
  try { fs.unlinkSync(`${file}.tmp`); } catch { /* no partial write */ }
}

function replayRunLog(id: string, ring: EventRing<LocalRunLogLine>): void {
  const file = runLogFile(id);
  if (!file) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  for (const line of parsed.slice(-MIHOMO_LOG_RING_CAPACITY)) {
    if (!line || typeof line !== 'object') continue;
    const row = line as Partial<LocalRunLogLine>;
    if (typeof row.id !== 'string' || typeof row.text !== 'string') continue;
    const stream = row.stream === 'stderr' || row.stream === 'gateway' ? row.stream : 'stdout';
    ring.append({
      id: row.id,
      ts: typeof row.ts === 'number' ? row.ts : 0,
      stream,
      text: row.text,
    });
  }
}

function ringFor(id: string): EventRing<LocalRunLogLine> {
  let ring = logs.get(id);
  if (ring) return ring;
  ring = new EventRing<LocalRunLogLine>(undefined, MIHOMO_LOG_RING_CAPACITY);
  logs.set(id, ring);
  replayRunLog(id, ring);
  return ring;
}

/** Flush every ring. The gateway's exit hook calls this before killing
 *  children, so a restart still has the lines already captured. */
function flushAllRunLogsSync(): void {
  for (const id of logs.keys()) {
    cancelLogFlush(id);
    writeRunLog(id);
  }
}

/**
 * Transcript retention (ADR-0043 §5): keep the ring and the snapshot of every
 * LIVE run plus the newest `LOCAL_RUN_LOG_KEEP_RUNS` ended ones. Returns how
 * many snapshot FILES were removed.
 *
 * The keep-set comes from `runs.json` — the record is the history, the
 * transcript expires — and a log file whose record is gone is an orphan, so it
 * goes too. Only files this module mints are considered: an unexpected name in
 * the directory is not turned into a delete.
 */
export function sweepRunLogs(): number {
  const keep = new Set<string>(live.keys());
  const records = Object.values(readRunRecords());
  for (const record of records) {
    // A serving row keeps its transcript even when this process has not
    // adopted it yet (the boot sweep adopts from this same file).
    if (runIsServing(record)) keep.add(record.id);
  }
  const ended = records
    .filter((record) => record.status === 'stopped' || record.status === 'failed')
    .sort((a, b) => (b.stoppedAt ?? b.startedAt ?? 0) - (a.stoppedAt ?? a.startedAt ?? 0));
  for (const record of ended.slice(0, LOCAL_RUN_LOG_KEEP_RUNS)) keep.add(record.id);
  for (const id of logs.keys()) {
    if (keep.has(id)) continue;
    cancelLogFlush(id);
    logs.delete(id);
  }

  const dir = path.join(runsDir(), 'run-logs');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let dropped = 0;
  for (const name of names) {
    const match = /^(run-[a-z0-9-]+)\.json$/i.exec(name);
    if (!match || keep.has(match[1])) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      dropped += 1;
    } catch {
      // A locked file is retried by the next sweep.
    }
  }
  return dropped;
}

export function appendRunLog(id: string, stream: LocalRunLogLine['stream'], raw: string): void {
  const text = sanitizeRunLogText(raw);
  if (text === null) return;
  const ts = Date.now();
  ringFor(id).append({
    id: nextRingEventId('r-', ts),
    ts,
    stream,
    text,
  });
  noteRunLog(id, stream);
}

export function runLogs(id: string, limit = 300): LocalRunLogLine[] {
  let ring = logs.get(id);
  if (!ring) {
    // A READ must not mint a ring: the drawer polls whatever id the console
    // holds, and an unknown one would grow `logs` until the next sweep. Only a
    // snapshot on disk (an ended run from an earlier process) replays, and it
    // replays into a throwaway ring rather than being registered.
    const file = runLogFile(id);
    if (!file || !fs.existsSync(file)) return [];
    ring = new EventRing<LocalRunLogLine>(undefined, MIHOMO_LOG_RING_CAPACITY);
    replayRunLog(id, ring);
  }
  const rows = ring.rows();
  return limit >= rows.length ? rows : rows.slice(rows.length - limit);
}

/**
 * Clear ONE run's transcript — the ring and its snapshot — without touching
 * the run RECORD (that is the console's history, not the log) and without
 * stopping the engine. A live run starts a fresh ring on its next output;
 * clearing an unknown id is a no-op.
 */
export function clearRunLog(id: string): void {
  forgetRunLog(id);
}

function persist(run: LocalRun): void {
  try {
    const state = readRunRecords();
    state[run.id] = run;
    writeRunRecords(state);
  } catch {
    // A failed persist only costs the boot-time adoption of this run.
  }
}

/** `live` means this process still owns the engine. A failed or stopped run
 *  that stays resident is what made delete answer `run-live` for a start that
 *  never came up — membership was being treated as "still running". */
function releaseRun(run: LocalRun): void {
  if (run.status === 'failed' || run.status === 'stopped') {
    cancelRestart(run.id);
    adoptedIds.delete(run.id);
    lastReadoptProbe.delete(run.id);
    afterReadyPending.delete(run.id);
    afterReadyInFlight.delete(run.id);
    live.delete(run.id);
    // The transcript of a run that just ended may push an older ended run out
    // of the retention window (ADR-0043 §5) — its ring and snapshot go now,
    // not at the next boot.
    sweepRunLogs();
  }
}

function runIsServing(run: LocalRun): boolean {
  return run.status === 'starting' || run.status === 'ready' || run.status === 'stopping';
}

function pidAlive(pid: number): boolean {
  const impl = dep('pidAliveImpl');
  if (impl) return impl(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Engine modules that spawn helper children cancel them through THIS kill —
 *  identity-checked on the caller's side, tree-scoped here (ADR-0049 §4). */
export function killTree(pid: number): boolean {
  const impl = dep('killTreeImpl');
  if (impl) return impl(pid);
  try {
    if (process.platform === 'win32') {
      const res = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
      return res.status === 0;
    }
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

/** Engine servers this gateway can be running: every REGISTERED engine's own
 *  binary names (llama.cpp's historical spellings ride in the builder's
 *  preamble). A pid whose command line matches none of them is somebody else's
 *  process. Rebuilt per probe so a plugin engine that registers later is
 *  covered (a static regex would freeze at boot). */
function engineProcessHint(): RegExp {
  return engineProcessHintSource();
}

/**
 * The command line of a pid, or `null` when the OS cannot answer. Used ONLY to
 * decide whether a pid this process did not spawn is still OUR engine — a
 * recycled pid must never be adopted (the run would claim a stranger's process)
 * and must never be killed (`taskkill /T` would take the stranger's children
 * with it).
 */
function processCommandLine(pid: number): string | null {
  const impl = dep('processCommandLineImpl');
  if (impl) return impl(pid);
  try {
    if (process.platform === 'win32') {
      // `Get-CimInstance` is the only reliable Windows source; `wmic` is gone on
      // current builds. -NoProfile keeps it from loading a user profile.
      const res = spawnSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { windowsHide: true, encoding: 'utf8', timeout: 5000 },
      );
      const text = (res.stdout ?? '').trim();
      return res.status === 0 && text ? text : null;
    }
    const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
    const text = (res.stdout ?? '').trim();
    return res.status === 0 && text ? text : null;
  } catch {
    return null;
  }
}

/**
 * Is `pid` still one of OUR engine servers? `true` when the command line proves
 * it, `false` when it proves otherwise, and `null` when the OS could not answer —
 * an unanswerable check must not silently turn into "kill it".
 */
function pidLooksLikeOurEngine(pid: number): boolean | null {
  const commandLine = processCommandLine(pid);
  if (commandLine == null) return null;
  return engineProcessHint().test(commandLine);
}

/**
 * The same question WITHOUT blocking the event loop. The re-adoption window
 * runs on the console's runs-list poll (every 2 s while the page is open), and
 * the sync probe is a `powershell`/`ps` process creation: blocking there would
 * stall every in-flight inference request the gateway is proxying. Only the
 * operator-driven paths (stop, the boot sweep) may block, because their answer
 * is needed before an irrecoverable `taskkill /T`.
 */
function processCommandLineAsync(pid: number): Promise<string | null> {
  const impl = dep('processCommandLineImpl');
  if (impl) return Promise.resolve(impl(pid));
  const [cmd, args] = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]]
    : ['ps', ['-p', String(pid), '-o', 'command=']];
  return new Promise((resolve) => {
    try {
      execFile(cmd!, args!, { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        const text = (typeof stdout === 'string' ? stdout : '').trim();
        resolve(!err && text ? text : null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function pidLooksLikeOurEngineAsync(pid: number): Promise<boolean | null> {
  const commandLine = await processCommandLineAsync(pid);
  if (commandLine == null) return null;
  return engineProcessHint().test(commandLine);
}

/**
 * May this gateway act on `pid`? `'ours'` when a child handle we hold still
 * reports RUNNING (a live child holds its pid, so it cannot have been recycled)
 * or when the command line proves it is our engine; `'stranger'` when the line
 * proves otherwise; `'unverifiable'` when the OS could not answer.
 *
 * ONE gate for every kill: stop, the load-timeout hang guard and adopted aux
 * sidecars all route through here, so no path can `taskkill /T` a recycled pid by
 * accident (AGENTS.md: a recorded pid is not an identity).
 */
function pidVerdict(run: { id: string }, pid: number): 'ours' | 'stranger' | 'unverifiable' {
  const child = children.get(run.id) as { exitCode?: number | null; killed?: boolean } | undefined;
  if (child != null && child.exitCode == null && child.killed !== true) return 'ours';
  const looks = pidLooksLikeOurEngine(pid);
  return looks === true ? 'ours' : looks === false ? 'stranger' : 'unverifiable';
}

/* ------------------------------------------------------------------------- *
 * Health + ports
 * ------------------------------------------------------------------------- */

async function healthProbe(port: number): Promise<boolean> {
  const impl = dep('healthProbe');
  if (impl) return impl(port);
  const fetchImpl = dep('fetchImpl') ?? fetch;
  try {
    // llama-server answers /health 200 once the model is loaded (503 while
    // loading); /v1/models is the fallback for builds without /health.
    const res = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return true;
    if (res.status !== 503) {
      const alt = await fetchImpl(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(1500) });
      return alt.ok;
    }
    return false;
  } catch {
    return false;
  }
}

/** First free port from the base, skipping ports live runs already hold.
 *  "Free" = we can bind it on the listen host right now. `reserved` covers a
 *  port this process is about to hand out but has not spawned onto yet — the
 *  vision sidecar allocates right after the engine, and two unbound allocations in
 *  the same tick would otherwise collide. */
async function allocatePort(reserved?: ReadonlySet<number>): Promise<number> {
  const held = new Set([...live.values()].filter((r) => r.status === 'starting' || r.status === 'ready').map((r) => r.port));
  for (let port = DEFAULT_LOCAL_RUN_PORT; port < DEFAULT_LOCAL_RUN_PORT + 100; port++) {
    if (held.has(port) || reserved?.has(port)) continue;
    const taken = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(true));
      probe.once('listening', () => probe.close(() => resolve(false)));
      probe.listen(port, '127.0.0.1');
    });
    if (!taken) return port;
  }
  return DEFAULT_LOCAL_RUN_PORT;
}

/* ------------------------------------------------------------------------- *
 * Launch
 * ------------------------------------------------------------------------- */

export type StartRunResult = { ok: true; run: LocalRun } | { ok: false; code: string; error: string };

/**
 * The engine's server binary among the unpacked ones: the catalog's own
 * `binaryNames` order wins (a `-cli` helper never takes the `-server` slot),
 * and the first binary is the fallback for a build whose names moved.
 * An EMPTY record (`binaries: []` — written by an older install flow whose
 * name comparison could not match, or a hand-moved directory) falls back to
 * a RESCAN of the recorded install dir: the files on disk are the fact, the
 * record is a cache of them.
 */
function pickBinary(install: { installDir: string; binaries: string[] }, engine: EngineDef): string | null {
  const binaries = install.binaries.length > 0 ? install.binaries : findBinaries(engine, install.installDir);
  const stem = (p: string): string => path.basename(p).toLowerCase().replace(/\.(exe|bat|cmd)$/i, '');
  for (const wanted of engine.binaryNames) {
    const hit = binaries.find((bin) => stem(bin) === wanted.toLowerCase());
    if (hit) return hit;
  }
  return binaries[0] ?? null;
}

/** The backend family of one install (drives the planner, not the engine). */
function backendOf(engine: EngineDef, target: string): string {
  return engine.targets(process.platform, process.arch).find((t) => t.id === target)?.backend ?? 'cpu';
}

let runSeq = 0;
/** A launch is being planned/spawned in this process. Two near-simultaneous
 *  starts both pass `servingRuns()` before either registers in `live`; this
 *  flag — held across resolve + spawn — is what makes the one-model rule hold
 *  under a double submit. */
let launchInFlight = false;

/** Inputs shared by a real launch and the console's command preview. */
export interface ResolveLocalLaunchInput {
  modelId: string;
  engine: string;
  target?: string;
  options?: Partial<LocalRunOptions>;
  /**
   * A transient profile to launch with INSTEAD of the stored one. Tune
   * candidates use it to test an axis value (a drafter switched off) without
   * writing the registry on every try; the winner's patch is saved by the
   * caller. Never persisted onto the run record, so an adoption or a
   * crash-respawn falls back to the stored profile.
   */
  profileOverride?: Record<string, unknown>;
  /** A detect report the caller already holds (the plan route's cached one):
   *  a preview must not re-probe the machine on every console poll. */
  detect?: DetectReport;
}

/** One launch's resolved inputs — everything a spawn plan is built from. */
interface ResolvedLocalLaunch {
  model: InstalledModel;
  engine: EngineDef;
  row: InstalledEngine | EngineLaunchTarget;
  binary: string;
  options: LocalRunOptions;
  backend: string;
  ctx: number;
  ngl: number;
  /** Parsed header (null when unreadable) — the launch gate's fact, read once. */
  meta: GgufMeta | null;
}

/**
 * Resolve one launch without spawning: the model/engine gates, the install
 * row, the binary, the submitted options and the ctx/ngl the runner would use.
 * `startLocalRun` and `previewLocalLaunch` both go through this one path, so
 * the console's command preview cannot disagree with the launch it previews.
 *
 * Every engine-shaped question is answered by the engine's runtime
 * (ADR-0045): `serves()` gates the launch and `placement` says who resolves
 * ctx/ngl. This function names no engine.
 */
async function resolveLocalLaunch(input: ResolveLocalLaunchInput): Promise<
  { ok: true; launch: ResolvedLocalLaunch } | { ok: false; code: string; error: string }
> {
  const existing: InstalledModel | undefined = readInstalledModels()[input.modelId];
  if (!existing) return { ok: false, code: 'model-missing', error: `model '${input.modelId}' is not in the registry` };
  if (isAttachmentOnly(existing.filePath, existing.filename)) {
    return { ok: false, code: 'invalid-model', error: 'this file is a model attachment and cannot run on its own' };
  }
  // A drafter that arrived after the last import/download is still pairable:
  // this launch re-reads the same candidates the scan reads, so Auto drafts
  // instead of silently doing nothing until someone presses Rescan.
  const model: InstalledModel = refreshCompanionMatchFor(existing.id) ?? existing;
  if (model.enabled === false) {
    return { ok: false, code: 'model-disabled', error: `model '${input.modelId}' is disabled — enable it on the installed-models page first` };
  }
  try {
    fs.statSync(model.filePath);
  } catch {
    return { ok: false, code: 'file-missing', error: `model file is gone: ${model.filePath}` };
  }
  const engine = engineById(input.engine);
  if (!engine) return { ok: false, code: 'unknown-engine', error: `unknown engine '${input.engine}'` };
  // The per-engine console switch (ADR-0045 §10): a disabled engine refuses
  // every launch BEFORE any install/verdict work, with its own code so the
  // console names the switch instead of a generic cannot-serve.
  if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
    return { ok: false, code: 'engine-disabled', error: `${engine.name} is disabled in local settings — enable it there before launching` };
  }
  const runtime = engine.runtime;
  if (!runtime) return { ok: false, code: 'engine-not-launchable', error: `${engine.name} is install-only; the gateway cannot launch it` };

  const meta = readGgufMeta(model.filePath, { fileType: true });
  const support = engineSupportFor(model.filePath, meta.ok ? meta : null, profilesOf(model));
  const verdict = support.engines[engine.id];
  if (!verdict?.serves) {
    return { ok: false, code: 'engine-cannot-serve', error: verdict?.reason ?? `${engine.name} cannot serve this file` };
  }

  // Target resolution: the explicit pick, else the engine's only install,
  // else the GPU-backed install when there is a choice. A row the engine
  // declares itself (a shape component) stands in for a missing install
  // record — the explicit pick selects among those too, so a shape-only machine
  // launches instead of reading "not installed".
  const installs = Object.values(readInstalledEngines()).filter((r) => r.engine === engine.id);
  const install = input.target
    ? installedEngineFor(engine.id, input.target)
    : installs.length === 1
      ? installs[0]
      : (installs.find((r) => r.target !== 'cpu') ?? installs[0] ?? null);
  const declared = runtime.launchTargets?.({ modelPath: model.filePath, ...(meta.ok && meta.arch ? { arch: meta.arch } : {}) }) ?? [];
  // An install whose binary is gone is a broken install, not a reason to pick
  // another target: only a MISSING record falls through to the declared rows.
  const row: InstalledEngine | EngineLaunchTarget | null = install ?? (input.target ? declared.find((r) => r.target === input.target) ?? null : declared[0] ?? null);
  if (!row) return { ok: false, code: 'engine-not-installed', error: `${engine.name} is not installed${input.target ? ` for target '${input.target}'` : ''}` };
  const binary = pickBinary(row, engine);
  if (!binary) return { ok: false, code: 'binary-missing', error: `no server binary under ${row.installDir}` };

  const options: LocalRunOptions = { ...DEFAULT_RUN_OPTIONS, ...(input.options ?? {}), extraArgs: [...(input.options?.extraArgs ?? [])] };
  const backend = backendOf(engine, row.target);
  const profile = runtime.profile ? (input.profileOverride ?? profileFor(model, engine.id)) : undefined;

  // A profile names paths outside the models root (a pack, a draft head, an
  // expert binary). Reporting ALL missing ones up front beats one failed
  // launch per typo — the runner never guesses an alternative. The profile may
  // be ABSENT and still load a file: llama.cpp's `auto` draft resolves from the
  // model's pairing, so the preflight asks `paths()` with the same pairing and
  // an empty profile record.
  if (runtime.profile) {
    const where = {
      modelPath: model.filePath,
      ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
    };
    const missing = runtime.profile.paths(profile ?? {}, model.filePath, where).filter((p) => {
      try {
        fs.statSync(p);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length > 0) {
      return { ok: false, code: 'profile-path-missing', error: `the ${engine.name} launch profile points at missing paths: ${missing.join(', ')}` };
    }
  }

  let ctx: number;
  let ngl: number;
  if (runtime.placement === 'engine') {
    // The engine owns placement: the layer planner is BYPASSED rather than
    // faked (ADR-0044 §5). `ngl -1` = not applicable, which is how the
    // console knows not to draw layer bars.
    //
    // The ctx resolver is handed the machine facts a hybrid-placement advice
    // prices (ADR-0055): a launch whose weights do not fit VRAM keeps its KV
    // there anyway, so an AUTO window may be biased down. The probe runs only
    // for an engine that declares a resolver AND an auto request — an explicit
    // pick is the operator's answer, no advice needed — and the /plan preview
    // passes the report it already holds, so preview and launch resolve the
    // SAME ctx.
    const wantsCtxAdvice = !(Number.isFinite(options.ctx) && options.ctx >= 256);
    const detect = runtime.resolveCtx && wantsCtxAdvice ? (input.detect ?? await detectDependencies()) : undefined;
    ctx = engineOwnedCtx(runtime, {
      requested: options.ctx,
      profile,
      meta: meta.ok ? meta : null,
      sizeBytes: model.size,
      ...(detect?.vramMb != null ? { vramMb: detect.vramMb } : {}),
    });
    ngl = -1;
  } else {
    // The launch parameters ARE the plan: the same estimator the console's
    // automatic-layer-plan panel previewed resolves ctx and the GPU layer split
    // here.
    const detect = input.detect ?? await detectDependencies();
    // An extra weights file (a drafter) holds VRAM beside the target; the plan
    // charges it so the preview and the launch split the SAME way.
    const attachment = runtime.profile?.attachment?.(profile ?? {}, model.filePath, {
      modelPath: model.filePath,
      ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
    });
    const planInput = {
      sizeBytes: model.size,
      meta: meta.ok ? meta : null,
      ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
      ramBytes: os.totalmem(),
      backend,
      kvElemBytes: options.kvCacheQ8 ? KV_ELEM_Q8_0 : 2,
      headroom: options.headroom,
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
    };
    ctx = options.ctx > 0 ? options.ctx : autoCtx(planInput);
    const plan = planPlacement({ ...planInput, ctx });
    ngl = options.ngl >= 0 ? options.ngl : nglForPlan(plan);
  }

  return { ok: true, launch: { model, engine, row, binary, options, backend, ctx, ngl, meta: meta.ok ? meta : null } };
}

/**
 * Launch one model on one installed engine target. The record is persisted
 * BEFORE the spawn returns so a crash mid-launch still leaves a trace the
 * boot sweep closes.
 *
 * Every engine-shaped question is answered by the engine's runtime
 * (ADR-0045): `serves()` gates the launch, `placement` says who resolves
 * ctx/ngl, `spawnPlan()` produces the argv. This function names no engine.
 *
 * ONE resident model per machine, refused by name: a second launch does not
 * queue behind the first, it LOADS beside it — two pinned expert sets against
 * one VRAM budget, which is how a host near the edge pages itself into a
 * freeze (2026-12: two Strata 0.1.69 instances, 18.66 GiB pinned each, 909 s
 * stall). Only a real spawn is refused; previews still answer.
 */

/** ADR-0055's gate: the engine-declared resident plan against this machine's
 *  total RAM plus headroom. Answers the refusal text (the numbers ARE the
 *  message) or null when the launch may proceed — no plan declared, or it fits.
 *  `freemem()` is deliberately not the gate's fact: on Windows it excludes
 *  reclaimable standby, so a configuration the machine demonstrably runs would
 *  be refused; the free-RAM floor in the guard below watches the live window. */
function hostRamShortfall(engine: EngineDef, modelPath: string, meta: GgufMeta | null, sizeBytes: number): string | null {
  const planMb = engine.runtime?.hostRamPlanMb?.({ modelPath, meta, sizeBytes });
  if (planMb == null) return null;
  const totalMb = dep('totalMemMb')?.() ?? os.totalmem() / (1024 * 1024);
  const needMb = Math.ceil(planMb) + LOCAL_HOST_RAM_HEADROOM_MB;
  if (totalMb >= needMb) return null;
  const gib = (mb: number): string => (mb / 1024).toFixed(1);
  return `${engine.name} plans ${gib(planMb)} GiB of system RAM for this model, plus ${gib(LOCAL_HOST_RAM_HEADROOM_MB)} GiB the launch keeps for the OS — this machine has ${gib(totalMb)} GiB total. Loading it can page the machine into a freeze. Close other apps or shrink the load, or start anyway to override.`;
}
export async function startLocalRun(opts: ResolveLocalLaunchInput & {
  /**
   * When true (the default), a successful spawn writes the submitted form
   * onto `InstalledModel.launchDefaults[engine]` so the next visit seeds the
   * run page. Tune candidates pass false so a mid-search pair does not become
   * the remembered launch; the winner relaunch leaves the default on, seeding
   * from the prior blob so only the measured ctx/headroom change.
   */
  rememberDefaults?: boolean;
  /**
   * Start despite the host-RAM gate (ADR-0055). The gate refuses a launch whose
   * engine-declared resident plan does not fit this machine's total RAM plus
   * headroom; the override exists because the declaration is the vendor's
   * estimate for its own default configuration, and an operator who knows what
   * they are doing must not be locked out by it. Never persisted.
   */
  forceHostRam?: boolean;
}): Promise<StartRunResult> {
  const resident = servingRuns()[0];
  if (resident) {
    const name = readInstalledModels()[resident.modelId]?.name?.trim() || resident.modelId;
    return {
      ok: false,
      code: 'run-busy',
      error: resident.status === 'ready'
        ? `'${name}' is serving on port ${resident.port} — one local model at a time on this machine; stop it before starting another`
        : `'${name}' is still loading (${resident.id}) — one local model at a time on this machine; wait for it or stop it first`,
    };
  }
  if (launchInFlight) {
    return { ok: false, code: 'run-busy', error: 'another launch is already in flight — one local model at a time on this machine' };
  }
  launchInFlight = true;
  try {
    const resolved = await resolveLocalLaunch(opts);
    if (!resolved.ok) return resolved;
    const { model, engine, row, binary, options, ctx, ngl, meta } = resolved.launch;

    // The host-RAM gate (ADR-0055): the engine's own resident plan vs the
    // machine's TOTAL RAM. A launch that cannot fit does not run slowly, it
    // pages the host into a freeze (2026-12: a hybrid expert arena filled RAM
    // twice over and the machine stopped answering for 909 s). Refused with
    // the numbers; `forceHostRam` is the operator's explicit override.
    const shortfall = hostRamShortfall(engine, model.filePath, meta, model.size);
    if (shortfall && opts.forceHostRam !== true) {
      return { ok: false, code: 'host-ram-short', error: shortfall };
    }

    const port = await allocatePort();
    // Loopback always, with no override (ADR-0044 §4). The engine is an upstream
    // of the gateway, never a second public face: a LAN listener would be a second
    // API surface with no routing, no quota, no breaker and no capture. Everything
    // a client needs from a local model is served by the gateway port.
    const host = '127.0.0.1';

    const run: LocalRun = {
      id: `run-${Date.now().toString(36)}-${(runSeq++).toString(36)}`,
      modelId: model.id,
      engine: engine.id,
      target: row.target,
      binary,
      host,
      port,
      pid: null,
      status: 'starting',
      ctx,
      ngl,
      options,
      startedAt: Date.now(),
      restarts: 0,
      apiPath: '/v1',
    };
    live.set(run.id, run);
    persist(run);
    appendRunLog(
      run.id,
      'gateway',
      `launching ${engine.name} (${row.target}) — ${path.basename(model.filePath)}, ctx ${ctx}, ngl ${ngl >= 0 ? ngl : 'n/a'}`
    );
    let spawned: { ok: true } | { ok: false; error: string };
    spawningIds.add(run.id);
    try {
      spawned = await spawnFor(run, model.filePath, opts.profileOverride);
    } catch (err) {
      spawned = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      spawningIds.delete(run.id);
    }
    if (!spawned.ok) {
      // Keep a stop/delete that landed while the plan resolved authoritative:
      // only a still-starting row may be rewritten as a launch failure.
      if (run.status === 'starting') {
        run.status = 'failed';
        run.lastErrorCode = 'spawn-failed';
        run.lastError = spawned.error;
        run.stoppedAt = Date.now();
        persist(run);
        releaseRun(run);
      }
      return { ok: false, code: 'spawn-failed', error: spawned.error };
    }
    // Remember the SUBMITTED form (auto ctx stays 0), not the resolved ctx/ngl —
    // the next Start should re-plan when the operator left the chips on auto.
    if (opts.rememberDefaults !== false) {
      setLaunchDefaults(opts.modelId, engine.id, options);
    }
    // Every successful launch — including tune candidates (rememberDefaults:
    // false) — lands in the LRU history; it is display data, never form-seeding.
    recordLaunchHistory(opts.modelId, engine.id, row.target, options);
    ensureHostRamGuard();
    return { ok: true, run };
  } finally {
    launchInFlight = false;
  }
}

/**
 * The spawn plan one launch runs, as the engine's runtime builds it: the
 * engine's process first, its auxiliary sidecars after. Returns the refusal
 * text when the engine needs data it does not have rather than spawning
 * something half-formed (ADR-0045).
 */
export async function buildSpawnPlan(
  run: LocalRun,
  modelPath: string,
  model: InstalledModel | null,
  profileOverride?: Record<string, unknown>,
  /** `preview` asks for the argv as data: the runtime must not write files or
   *  reserve resources (the console's command panel). */
  opts?: { preview?: boolean },
): Promise<EngineSpawnSpec[] | { error: string }> {
  const engine = engineById(run.engine);
  if (!engine?.runtime) return { error: `unknown engine '${run.engine}'` };
  const [vramMb, storage] = await Promise.all([
    machineVramMb(),
    detectStorageForPath(modelPath),
  ]);
  // LoRA adapters the operator chose with this download; empty for a row that
  // ships none. The engine decides whether it can load them.
  const loras = model ? loraCompanionPaths(model) : [];
  const controls = model ? controlCompanionPaths(model) : [];
  return engine.runtime.spawnPlan(
    {
      runId: run.id,
      modelPath,
      profile: profileOverride ?? (model ? profileFor(model, run.engine) : undefined),
      ...(vramMb != null ? { vramMb } : {}),
      ramBytes: Math.round((dep('totalMemMb')?.() ?? os.totalmem() / (1024 * 1024)) * 1024 * 1024),
      ramAvailableBytes: os.freemem(),
      ...(storage.media !== 'unknown' || storage.device || storage.mount ? { storage } : {}),
      // Engines that scan their own store need the gateway's tree; engines
      // that do not ignore it.
      modelsRoot: modelsRoot(),
      // The operator's name, when set — the engine answers as it (ADR-0044 §7).
      ...(model?.name?.trim() ? { servedName: model.name.trim() } : {}),
      // llama.cpp auto draft reads this; engines with their own drafting ignore it.
      ...(model?.draftMatch ? { draftMatch: model.draftMatch } : {}),
      ...(model?.projectorMatch ? { projectorMatch: model.projectorMatch } : {}),
      ...(loras.length > 0 ? { loras } : {}),
      ...(controls.length > 0 ? { controls } : {}),
      engineId: engine.id,
      port: run.port,
      host: run.host,
      ctx: run.ctx,
      ngl: run.ngl,
      options: run.options,
      backend: backendOf(engine, run.target),
      target: run.target,
      binary: run.binary,
      ...(opts?.preview ? { preview: true } : {}),
    },
    // Auxiliary sidecars get their own port by the same allocator; reserving the
    // engine's keeps two allocations in one tick from colliding.
    { allocatePort: () => allocatePort(new Set([run.port])) }
  );
}

/** One live process of a launch, as the command panel shows it. */
export interface LocalLaunchProcess {
  key: string;
  /** Short name (`engine`, `vision`) — the same word the log drawer prefixes. */
  name: string;
  cmd: string;
  args: string[];
  cwd: string;
  aux: boolean;
  port?: number;
  /** Files this process is handed, with the content a preview would write
   *  (a generated `--config <file>`): the argv alone hides the engine command line. */
  derived?: { path: string; content: string }[];
}

/** The full command one launch would run (the console's "about to run" panel). */
export interface LocalLaunchCommand {
  engine: string;
  target: string;
  backend: string;
  /** The ctx/ngl the runner resolved for this preview (auto already applied). */
  ctx: number;
  ngl: number;
  /** The next free run port. A preview only: the launch re-allocates. */
  port: number;
  /** The engine process first, auxiliary sidecars after. */
  processes: LocalLaunchProcess[];
}

/**
 * The full command a launch of this model on this engine would spawn — built
 * by the SAME plan the runner spawns (ADR-0045: the engine produces the argv),
 * with `preview` set so nothing is written or reserved. Errors are the launch's
 * own refusals, verbatim, so the console can show why no command exists.
 */
export async function previewLocalLaunch(input: ResolveLocalLaunchInput): Promise<
  { ok: true; command: LocalLaunchCommand } | { ok: false; code: string; error: string }
> {
  const resolved = await resolveLocalLaunch(input);
  if (!resolved.ok) return resolved;
  const { model, engine, row, binary, options, backend, ctx, ngl } = resolved.launch;
  const port = await allocatePort();
  const preview: LocalRun = {
    id: 'preview',
    modelId: model.id,
    engine: engine.id,
    target: row.target,
    binary,
    host: '127.0.0.1',
    port,
    pid: null,
    status: 'starting',
    ctx,
    ngl,
    options,
    startedAt: Date.now(),
    restarts: 0,
    apiPath: '/v1',
  };
  const plan = await buildSpawnPlan(preview, model.filePath, model, input.profileOverride, { preview: true });
  if (!Array.isArray(plan)) return { ok: false, code: 'spawn-plan-failed', error: plan.error };
  return {
    ok: true,
    command: {
      engine: engine.id,
      target: row.target,
      backend,
      ctx,
      ngl,
      port,
      processes: plan.map((spec) => ({
        key: spec.key,
        name: spec.name ?? (spec.aux ? spec.key.split('#').pop() ?? spec.key : 'engine'),
        cmd: spec.cmd,
        args: [...spec.args],
        cwd: spec.cwd,
        aux: spec.aux,
        ...(spec.port != null ? { port: spec.port } : {}),
        ...(spec.derived ? { derived: spec.derived.map((file) => ({ path: file.path, content: file.content })) } : {}),
      })),
    },
  };
}


/** Cancel a pending crash-respawn timer (stop, delete, gateway teardown). */
function cancelRestart(id: string): void {
  const timer = restartTimers.get(id);
  if (!timer) return;
  clearTimeout(timer);
  restartTimers.delete(id);
}

function attachPipes(run: LocalRun, child: LocalRunChildLike, label?: string): void {
  const attach = (pipe: LocalRunChildLike['stdout'], stream: 'stdout' | 'stderr') => {
    pipeChildLines(pipe, (line) => appendRunLog(run.id, stream, label ? `[${label}] ${line}` : line));
  };
  attach(child.stdout, 'stdout');
  attach(child.stderr, 'stderr');
}

async function spawnFor(run: LocalRun, modelPath: string, profileOverride?: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const spawnImpl = dep('spawnImpl') ?? ((cmd: string, args: string[], o: Record<string, unknown>) => spawn(cmd, args, o as never));
  const model = readInstalledModels()[run.modelId] ?? null;
  const buildPlan = dep('buildPlanImpl') ?? buildSpawnPlan;
  const plan = await buildPlan(run, modelPath, model, profileOverride);
  // A stop/delete can close the row while its plan is resolving (an awaited
  // port allocation or engine plan): the row leaves `live` and lands on
  // stopped/failed. Spawning here would leave an engine no live row owns —
  // running on the GPU and port while the console says it is stopped.
  if (live.get(run.id) !== run || run.status !== 'starting') {
    return { ok: false, error: 'launch cancelled' };
  }
  if (!Array.isArray(plan)) return { ok: false, error: plan.error };
  const main = plan[0];
  // An adapter the row shipped with is a launch input only SOME engines read
  // (declared as `accepts.loras`, never probed). A launch under an engine that
  // declares none would silently run the unpatched weights, so it says which
  // files it is leaving behind — in the run log, where the operator looks when
  // the answer differs from what they expected.
  const adapters = model ? loraCompanionPaths(model) : [];
  const engine = engineById(run.engine);
  if (adapters.length > 0 && engine?.runtime?.accepts.loras !== true) {
    appendRunLog(
      run.id,
      'gateway',
      `[loras] ${engine?.name ?? run.engine} declares no LoRA input — ${adapters.length} adapter(s) will be ignored: ${adapters.map((file) => path.basename(file)).join(', ')}`,
    );
  }
  // A control vector under an engine that declares no such input, and — worse
  // because the engine LOOKS healthy — a vector whose `direction.N` index runs
  // past the model's last layer: llama-server logs that and then serves
  // unsteered. Both are named here so a "why does it answer the same" question
  // has an answer in the run log.
  const controls = model ? controlCompanionPaths(model) : [];
  if (controls.length > 0) {
    if (engine?.runtime?.accepts.controls !== true) {
      appendRunLog(
        run.id,
        'gateway',
        `[controls] ${engine?.name ?? run.engine} declares no control-vector input — ${controls.length} file(s) will be ignored: ${controls.map((file) => path.basename(file)).join(', ')}`,
      );
    } else {
      const modelLayers = model?.meta?.layers;
      const skipped = controls.flatMap((file) => {
        const meta = readGgufMetaCached(file);
        // A multi-dimensional direction tensor is skipped too (same silent
        // UNSTEERED outcome, verified against a real llama-server binary).
        if ((meta.control?.dims ?? 1) !== 1) return [`${path.basename(file)} carries ${meta.control?.dims}-D direction tensors`];
        const layers = meta.control?.layers;
        if (layers == null || modelLayers == null) return [];
        if (layers <= modelLayers) return [];
        return [`${path.basename(file)} has ${layers} layers, ${path.basename(modelPath)} has ${modelLayers}`];
      });
      if (skipped.length > 0) {
        appendRunLog(
          run.id,
          'gateway',
          `[controls] ${engine?.name ?? run.engine} will skip ${skipped.length} control vector(s) it cannot apply — ${skipped.join('; ')}`,
        );
      }
    }
  }
  // No chat template inside the GGUF: the server falls back to guessing the
  // format from its built-in list, so the model "works" while every turn is
  // formatted by guesswork. The header fact is the evidence (meta.chatTemplate),
  // and the fix is one extra arg — named here, once per launch.
  if (model?.meta?.chatTemplate === false) {
    appendRunLog(
      run.id,
      'gateway',
      `[template] ${path.basename(modelPath)} carries no tokenizer.chat_template — ${engine?.name ?? run.engine} will guess the chat format; add --chat-template <name> or --chat-template-file <path> to the profile's extra args if the replies look mis-prompted`,
    );
  }
  // The argv actually executed, in the run log — the console's command panel
  // previews it, this line proves what the launch did.
  appendRunLog(run.id, 'gateway', `spawn ${main.name ?? 'engine'}: ${main.cmd} ${main.args.join(' ')}`);

  let child: LocalRunChildLike;
  try {
    child = spawnImpl(main.cmd, main.args, {
      cwd: main.cwd,
      detached: false,
      // Piped so the run log drawer can show the engine's own words; both
      // pipes are drained below, so a chatty engine never blocks on a full
      // pipe buffer.
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      // The spec's env MERGES over the inherited one (EngineSpawnSpec.env):
      // an owned loader path (the vendor's CRT directory) rides along with
      // everything the gateway itself runs under. Passing only the spec's
      // keys would erase PATH/SystemRoot and break the child.
      ...(main.env ? { env: { ...process.env, ...main.env } } : {}),
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'spawn failed' };
  }
  run.pid = child.pid ?? null;
  const temperature = main.requestDefaults?.temperature;
  run.requestDefaults = typeof temperature === 'number' && Number.isFinite(temperature) ? { temperature } : undefined;
  persist(run);
  if (run.pid) appendRunLog(run.id, 'gateway', `process started (pid ${run.pid}, port ${run.port})`);

  attachPipes(run, child);

  // The engine's post-start step, owed per spawned PROCESS: the facts are the
  // ones the spawn plan got, profile override included, so a tune candidate's
  // drafting axis is what the hook applies. A restart re-registers through
  // this same path; adopted runs never do (no spawn happened here).
  afterReadyPending.delete(run.id);
  afterReadyInFlight.delete(run.id);
  if (engine?.runtime?.afterReady) {
    afterReadyPending.set(run.id, {
      runId: run.id,
      engineId: run.engine,
      modelPath,
      profile: profileOverride ?? (model ? profileFor(model, run.engine) : undefined),
      host: run.host,
      port: run.port,
      modelsRoot: modelsRoot(),
    });
  }

  const record = run;
  child.on?.('error', (err: Error) => {
    appendRunLog(run.id, 'gateway', `spawn error: ${err.message}`);
    run.status = 'failed';
    run.lastErrorCode = 'spawn-failed';
    run.lastError = err.message;
    run.stoppedAt = Date.now();
    children.delete(record.id);
    persist(run);
    releaseRun(run);
  });
  child.on?.('exit', (code: number | null) => {
    children.delete(record.id);
    appendRunLog(run.id, 'gateway', `process exited (code ${code ?? 'null'})`);
    // Stop, load-timeout and spawn-error already closed the run. The exit that
    // follows the kill must not restart it or rewrite a failure as a crash.
    if (record.status === 'stopping' || record.status === 'stopped' || record.status === 'failed') {
      if (record.status !== 'failed') {
        record.status = 'stopped';
        record.stoppedAt = record.stoppedAt ?? Date.now();
      }
      record.exitCode = code;
      persist(record);
      releaseRun(record);
      return;
    }
    // Unexpected exit: crash (or any exit the operator did not ask for — even
    // code 0 is unexpected for a server; stop closes `stopping` first).
    handleUnexpectedExit(record, code, modelPath);
  });
  if (child.pid) children.set(record.id, child);
  adoptedIds.delete(record.id);

  // Auxiliary sidecars: spawned AFTER the engine, and their failure is reported
  // rather than fatal (ADR-0044 §4) — the engine is what answers chat.
  for (const spec of plan.slice(1)) {
    spawnAuxSidecar(run, spec, spawnImpl);
  }
  return { ok: true };
}

/**
 * One unexpected exit of a supervised engine: crash-restart within budget when
 * the operator asked for it, otherwise close the row as failed. Shared by the
 * spawned child's `exit` event and adopted survivors (which have no child
 * handle to emit `exit`, so `listLocalRuns()` detects their death by pid).
 */
function handleUnexpectedExit(record: LocalRun, code: number | null, fallbackModelPath?: string): void {
  adoptedIds.delete(record.id);
  // The process is gone: never leave the record holding a pid the OS may
  // recycle onto a stranger while the respawn is pending.
  record.pid = null;
  record.exitCode = code;
  // The budget resets after a full restart window of continuous readiness — a
  // server that ran for hours earns a fresh allowance.
  const stableSince = record.readyAt ?? record.startedAt;
  if (Date.now() - stableSince > LOCAL_RUN_RESTART_WINDOW_MS) record.restarts = 0;
  const restartable = record.options?.autoRestart === true && record.restarts < LOCAL_RUN_MAX_RESTARTS;
  if (restartable) {
    record.restarts += 1;
    record.status = 'starting';
    // A restart is a NEW load, so the readiness window starts NOW. Without
    // this the load-timeout guard in `listLocalRuns()` measures from the
    // ORIGINAL launch: a model that had been serving for hours and then
    // crashed is already past the 10-minute budget, so its freshly respawned
    // engine is killed on the very next poll with "load timed out".
    record.startedAt = Date.now();
    record.readyAt = undefined;
    record.lastErrorCode = 'crashed-restarting';
    record.lastError = `crashed (exit ${code ?? 'null'}); restart ${record.restarts}/${LOCAL_RUN_MAX_RESTARTS}`;
    persist(record);
    appendRunLog(record.id, 'gateway', record.lastError);
    cancelRestart(record.id);
    const timer = setTimeout(() => {
      restartTimers.delete(record.id);
      // Stop/delete/prune may have closed the row while the timer was pending.
      if (record.status !== 'starting' || live.get(record.id) !== record) return;
      const fail = (error: string): void => {
        if (record.status !== 'starting') return;
        record.status = 'failed';
        record.lastErrorCode = 'spawn-failed';
        record.lastError = error;
        record.stoppedAt = Date.now();
        persist(record);
        releaseRun(record);
      };
      const modelPath = modelPathOf(record) ?? fallbackModelPath;
      if (!modelPath) {
        fail('the model is no longer registered; crash-restart cancelled');
        return;
      }
      // `spawnPlan()` is engine code and may throw. An unhandled rejection here
      // is fatal under Node's default policy, so the respawn always settles
      // the row instead of leaving it `starting` until the hang guard fires.
      void spawnFor(record, modelPath)
        .then((spawned) => {
          if (!spawned.ok) fail(spawned.error);
        })
        .catch((err: unknown) => fail(err instanceof Error ? err.message : 'restart failed'));
    }, 2000);
    restartTimers.set(record.id, timer);
    return;
  }
  record.status = 'failed';
  record.lastErrorCode = 'engine-exited';
  record.lastError = `engine exited (code ${code ?? 'null'})`;
  record.stoppedAt = Date.now();
  persist(record);
  releaseRun(record);
}

function spawnAuxSidecar(run: LocalRun, spec: EngineSpawnSpec, spawnImpl: LocalRunSpawnLike): void {
  const label = spec.name ?? (spec.key.includes('#') ? spec.key.slice(spec.key.indexOf('#') + 1) : 'aux');
  appendRunLog(run.id, 'gateway', `spawn ${label}: ${spec.cmd} ${spec.args.join(' ')}`);
  let child: LocalRunChildLike;
  try {
    child = spawnImpl(spec.cmd, spec.args, {
      cwd: spec.cwd,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
    });
  } catch (err) {
    appendRunLog(run.id, 'gateway', `${label} sidecar failed to start: ${err instanceof Error ? err.message : 'spawn failed'}`);
    return;
  }
  const entry: LocalRunAux = { name: label, pid: child.pid ?? null, ...(spec.port !== undefined ? { port: spec.port } : {}) };
  run.aux = [...(run.aux ?? []).filter((aux) => aux.name !== label), entry];
  persist(run);
  appendRunLog(run.id, 'gateway', `${label} sidecar started (pid ${child.pid ?? '?'}, port ${spec.port ?? run.port})`);
  attachPipes(run, child, label);
  // Keyed by `${runId}#${label}`, the SAME key `stopLocalRun` looks up: the
  // handle is what proves a recorded aux pid is still ours, so both sides must
  // agree on where it lives.
  const childKey = `${run.id}#${label}`;
  child.on?.('error', (err: Error) => {
    appendRunLog(run.id, 'gateway', `${label} sidecar error: ${err.message}`);
    children.delete(childKey);
  });
  child.on?.('exit', (code: number | null) => {
    children.delete(childKey);
    appendRunLog(run.id, 'gateway', `${label} sidecar exited (code ${code ?? 'null'}) — the engine keeps serving`);
    run.aux = (run.aux ?? []).map((aux) => (aux.name === label ? { ...aux, pid: null } : aux));
    persist(run);
  });
  if (child.pid) children.set(childKey, child);
}

/** The model path a restart respawns with (the registry is re-read — a
 *  deleted model fails the restart instead of resurrecting a stale path). */
function modelPathOf(run: LocalRun): string | null {
  const model = readInstalledModels()[run.modelId];
  return model?.filePath ?? null;
}

/* ------------------------------------------------------------------------- *
 * Stop / status / boot sweep
 * ------------------------------------------------------------------------- */

export function stopLocalRun(id: string): { ok: boolean; error?: string } {
  const run = live.get(id) ?? readRunRecords()[id];
  if (!run) return { ok: false, error: 'unknown run' };
  // A stop lands even while a crash-respawn timer is waiting: cancel it first
  // so the row can never be resurrected after it closes.
  cancelRestart(id);
  adoptedIds.delete(id);
  if (run.status !== 'starting' && run.status !== 'ready') return { ok: true };
  const previousStatus = run.status;
  run.status = 'stopping';
  persist(run);
  appendRunLog(run.id, 'gateway', 'stop requested');
  // Auxiliary sidecars are SEPARATE processes (each with its own pid), so killing
  // the engine's tree would leave them holding VRAM. Stop them first — if one
  // hangs, the engine stop still proceeds.
  for (const aux of run.aux ?? []) {
    if (aux.pid == null) continue;
    // An adopted run's pid may have been recycled by an unrelated process since
    // the previous boot: kill only what a live child handle or the command line
    // still proves is ours.
    if (pidAlive(aux.pid) && pidVerdict(run, aux.pid) === 'ours') killTree(aux.pid);
    children.delete(`${run.id}#${aux.name}`);
  }
  if (run.aux?.length) {
    run.aux = run.aux.map((aux) => ({ ...aux, pid: null }));
  }
  const pid = run.pid;
  // A pid can be recycled the moment its process EXITS — including a child this
  // process spawned whose exit was never observed (a hitched handle keeps the
  // `children` entry). So the entry alone proves nothing; only a child Node still
  // considers RUNNING does (a live child holds its pid). Anything else must have
  // its command line verified before `taskkill /T` acts: killing a stranger's
  // whole tree is unrecoverable, while closing the row without killing merely
  // leaves a process the operator can still see in the OS.
  if (pid != null && pidAlive(pid)) {
    const verdict = pidVerdict(run, pid);
    if (verdict === 'stranger') {
      appendRunLog(
        run.id,
        'gateway',
        `pid ${pid} no longer looks like this engine (the pid was reused by another process); the record is closed without killing it`,
      );
    } else if (verdict === 'unverifiable') {
      appendRunLog(
        run.id,
        'gateway',
        'could not read the process command line to confirm pid identity; leaving the process alone',
      );
    } else if (!killTree(pid)) {
      run.status = previousStatus;
      persist(run);
      return { ok: false, error: `could not terminate pid ${pid}` };
    }
  }
  run.pid = null;
  run.status = 'stopped';
  run.stoppedAt = Date.now();
  children.delete(id);
  persist(run);
  releaseRun(run);
  return { ok: true };
}

/**
 * Readopt window: re-probe a run the boot sweep CLOSED as
 * `gateway-restarted` while its engine might still be loading, and re-adopt
 * it when the process is still alive.
 *
 * It is throttled by id — the console's runs list polls every few seconds,
 * and each probe is an HTTP dial — so the per-id stamp makes one attempt per
 * interval no matter how many pollers read the list.
 */
async function maybeReadoptClosedRun(record: LocalRun): Promise<LocalRun | null> {
  if (record.status !== 'failed' || record.lastErrorCode !== 'gateway-restarted' || record.pid == null) return null;
  const at = lastReadoptProbe.get(record.id);
  if (at !== undefined && Date.now() - at < (dep('readoptIntervalMs') ?? LOCAL_RUN_READOPT_INTERVAL_MS)) return null;
  lastReadoptProbe.set(record.id, Date.now());
  const alive = pidAlive(record.pid);
  if (!alive) return null;
  // Same identity rule as the boot sweep: a recycled pid answers another
  // process's port, so a healthy dial alone must not make this row claim it.
  // A pid that is provably NOT ours is dropped here, not kept: otherwise every
  // interval pays a process-table probe for a row that can never be adopted, and
  // a later stop could still target it. The probe is ASYNC on purpose — this
  // runs on the console's 2 s runs poll, and a blocking `powershell` there would
  // stall every request the gateway is proxying.
  if ((await pidLooksLikeOurEngineAsync(record.pid)) !== true) {
    record.pid = null;
    persist(record);
    return null;
  }
  const healthy = await healthProbe(record.port);
  if (!healthy) return null;
  // The process survived and its endpoint answers — the previous verdict was
  // wrong, and the row was one boot sweep away from never being looked at
  // again. Re-adopt it.
  const fresh: LocalRun = {
    ...record,
    status: 'ready',
    startedAt: Date.now(),
    readyAt: Date.now(),
    stoppedAt: undefined,
    exitCode: undefined,
    lastErrorCode: undefined,
    lastError: undefined,
  };
  live.set(fresh.id, fresh);
  adoptedIds.add(fresh.id);
  persist(fresh);
  appendRunLog(fresh.id, 'gateway', 're-adopted an engine process the previous boot sweep closed too early; serving again');
  ensureHostRamGuard();
  return fresh;
}

/** Flip a run to `ready` — the ONE spelling of that transition, shared by the
 *  plain path and the `afterReady` completion. */
function markReady(run: LocalRun): void {
  run.status = 'ready';
  run.readyAt = Date.now();
  persist(run);
  appendRunLog(run.id, 'gateway', `ready — http://${run.host}:${run.port}${run.apiPath} (loopback only; clients call the gateway)`);
}

/**
 * Run one engine's `afterReady` step: the launch state its HTTP API accepts
 * (an attachment keyed by an id only the running engine computes). Fired from
 * the readiness probe WITHOUT blocking the poll — the run simply stays
 * `starting` until the step settles, so `ready` keeps meaning "configured and
 * serving". Every outcome is non-fatal: the engine's own defaults are a
 * working configuration, so a failure is one log line, never a dead run.
 */
async function runAfterReady(run: LocalRun): Promise<void> {
  const facts = afterReadyPending.get(run.id);
  if (!facts) return;
  const spawnPid = run.pid;
  afterReadyPending.delete(run.id);
  afterReadyInFlight.add(run.id);
  const engine = engineById(run.engine);
  const controller = new AbortController();
  const deadline = dep('afterReadyTimeoutMs') ?? LOCAL_RUN_AFTER_READY_TIMEOUT_MS;
  try {
    const timer = setTimeout(() => controller.abort(), deadline);
    try {
      const result = await engine?.runtime?.afterReady?.({ ...facts, signal: controller.signal });
      if (result && result.warning) appendRunLog(run.id, 'gateway', result.warning);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const reason = controller.signal.aborted
      ? `gave up after ${Math.round(deadline / 1000)} s`
      : err instanceof Error ? err.message : String(err);
    appendRunLog(run.id, 'gateway', `post-start configuration failed: ${reason} — serving with the engine's own defaults for it`);
  } finally {
    if (run.pid === spawnPid) afterReadyInFlight.delete(run.id);
  }
  if (run.pid === spawnPid && run.status === 'starting') markReady(run);
}

/** List every run the gateway knows: live rows refreshed, dead ones from the
 *  registry. Health is probed live for active rows (few, bounded timeout);
 *  rows the boot sweep closed as `gateway-restarted` get a throttled
 *  re-adoption probe (see `maybeReadoptClosedRun`). */
export async function listLocalRuns(): Promise<LocalRun[]> {
  const records = readRunRecords();
  const out: LocalRun[] = [];
  const seen = new Set<string>();
  for (const run of live.values()) {
    seen.add(run.id);
    if (run.status === 'starting' || run.status === 'ready') {
      const alive = run.pid != null && pidAlive(run.pid);
      const healthy = alive && (await healthProbe(run.port));
      if (healthy && run.status === 'starting') {
        // An engine whose launch state its HTTP API must still receive gets
        // that step between "healthy" and "ready": the run routes clients the
        // moment it is ready, and the engine loads models lazily on the first
        // chat request. Waiting keeps `ready` meaning "configured and
        // serving" without blocking this poll on the engine's dial — the
        // hook's completion flips the row; polls meanwhile report `starting`.
        if (afterReadyPending.has(run.id)) {
          void runAfterReady(run);
        } else if (!afterReadyInFlight.has(run.id)) {
          markReady(run);
        }
      } else if (!alive && !children.has(run.id) && !spawningIds.has(run.id) && run.lastErrorCode !== 'crashed-restarting') {
        if (adoptedIds.has(run.id)) {
          // An adopted engine has no child handle, so this poll IS its exit
          // notification. Feed it to the same crash-restart policy as a
          // spawned child instead of silently closing a run the operator
          // asked to be kept alive.
          appendRunLog(run.id, 'gateway', 'adopted engine process exited');
          handleUnexpectedExit(run, null);
        } else {
          // A spawned row whose exit event was never observed: closing is the
          // fallback. `children` ownership is checked above, `crashed-restarting`
          // is the gap before the respawn, and an in-flight launch has not
          // spawned its child yet — closing any of those would cancel a launch.
          run.pid = null;
          run.status = run.status === 'starting' ? 'failed' : 'stopped';
          if (run.status === 'failed') {
            run.lastErrorCode = 'engine-died-before-ready';
            run.lastError = 'engine process died before becoming ready';
          }
          run.stoppedAt = Date.now();
          persist(run);
          releaseRun(run);
        }
      } else if (run.status === 'starting' && alive && Date.now() - run.startedAt > (dep('readyTimeoutMs') ?? LOCAL_RUN_READY_TIMEOUT_MS)) {
        // Still loading past the hang guard: stop it rather than leave a silent
        // weight-loader holding RAM forever — but through the SAME identity gate
        // as the stop button. The health probe above awaited, so an adopted row
        // whose engine died in that window has had time to lose its pid to the
        // OS; `taskkill /T` on it would take a stranger's tree down.
        appendRunLog(run.id, 'gateway', 'load timed out; stopping the engine');
        if (run.pid != null) {
          const verdict = pidVerdict(run, run.pid);
          if (verdict === 'ours') {
            killTree(run.pid);
          } else {
            appendRunLog(
              run.id,
              'gateway',
              verdict === 'stranger'
                ? `pid ${run.pid} no longer looks like this engine (the pid was reused); the run is closed without killing it`
                : 'could not read the process command line to confirm pid identity; leaving the process alone',
            );
          }
          // Nothing may act on the pid from here: the row is closed, and a stale
          // pointer is what a later boot sweep would try to adopt.
          run.pid = null;
        }
        run.status = 'failed';
        run.lastErrorCode = 'load-timeout';
        run.lastError = `the engine did not become ready within ${Math.round((dep('readyTimeoutMs') ?? LOCAL_RUN_READY_TIMEOUT_MS) / 60000)} min`;
        run.stoppedAt = Date.now();
        persist(run);
        releaseRun(run);
      }
    }
    out.push(run);
  }
  for (const record of Object.values(records)) {
    const adopted = await maybeReadoptClosedRun(record);
    if (!seen.has(record.id)) {
      out.push(adopted ?? record);
    } else if (adopted) {
      // The id was already pushed as a stale live row — swap in the fresh
      // re-adopted view instead of listing the run twice.
      const idx = out.findIndex((row) => row.id === record.id);
      if (idx >= 0) out[idx] = adopted;
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/** The fixed ask and answer length of the console's "measure speed" button —
 *  one shape for every model and engine, so two numbers are comparable. */
const BENCHMARK_PROMPT = 'Explain how a rainbow forms in clear, simple language.';
const BENCHMARK_MAX_TOKENS = 192;
const BENCHMARK_TIMEOUT_MS = 180_000;

export interface LocalBenchmarkResult {
  /** Completion tokens the engine reported (usage); the LAST repetition's. */
  tokens: number;
  /** Mean wall time of the counted requests, prefill included. */
  ms: number;
  /** Mean tokens / ms over the counted repetitions. */
  tokPerSec: number;
  /** Every counted repetition's rate, in order. One entry unless `reps > 1`. */
  samples?: number[];
  /** Sample standard deviation of `samples`, same unit as `tokPerSec`. Two
   *  configurations whose means differ by less than this are the SAME
   *  configuration as far as this host can tell (llama-bench's `±`). */
  stddev?: number;
}

/** How the measurement is taken. The console's Speed button asks for one
 *  request; Tune asks for a warmup plus repetitions, which is what makes two
 *  candidates comparable at all (ADR-0045). Values are clamped, never trusted. */
export interface BenchmarkOptions {
  /** One untimed request first, so CUDA kernel setup / KV allocation / page
   *  faults do not land on the counted sample (llama-bench's warmup). */
  warmup?: boolean;
  /** Counted requests, 1..10. */
  reps?: number;
  /** Aborting stops the measurement between requests and rejects the one in
   *  flight. A cancelled tune must not hold the GPU for the rest of its budget. */
  signal?: AbortSignal;
}

const BENCHMARK_MAX_REPS = 10;

/** Mean and sample standard deviation (Welford, so one pass and no cancellation
 *  error on nearly equal rates). */
function meanStddev(values: number[]): { mean: number; stddev: number } {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const value of values) {
    count += 1;
    const delta = value - mean;
    mean += delta / count;
    m2 += delta * (value - mean);
  }
  return { mean, stddev: count > 1 ? Math.sqrt(m2 / (count - 1)) : 0 };
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Measure one running model: a fixed prompt through the engine's own OpenAI
 * surface, the engine's `usage.completion_tokens` over wall time. The numbers
 * are the engine's, not an estimate — the plan panel's estimate and this
 * reading sit side by side on purpose.
 *
 * A single request is enough to show a number to a human, and NOT enough to
 * compare two configurations: load, thermal state and one-off allocations move
 * a single sample by several percent. Tune therefore asks for a warmup plus
 * repetitions and compares MEANS, with the spread reported so a tie is visible
 * instead of being decided by noise.
 */
export async function benchmarkLocalRun(
  id: string,
  opts: BenchmarkOptions = {},
): Promise<{ ok: true; result: LocalBenchmarkResult } | { ok: false; code: string; error: string }> {
  const run = await getLocalRun(id);
  if (!run) return { ok: false, code: 'unknown-run', error: `unknown run '${id}'` };
  if (run.status !== 'ready') return { ok: false, code: 'not-ready', error: 'the run is not ready yet' };
  const base = `http://${run.host}:${run.port}`;
  // The engine names its own model (the pack's name or the operator alias);
  // asking it beats re-deriving that name here.
  let model = '';
  try {
    const listed = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(10_000) });
    const body = (await listed.json()) as { data?: Array<{ id?: string }> };
    model = body?.data?.[0]?.id ?? '';
  } catch {
    // A server without /v1/models still answers chat with an empty model.
  }

  const once = async (): Promise<{ ok: true; tokens: number; ms: number } | { ok: false; code: string; error: string }> => {
    const started = Date.now();
    // The per-request deadline is this attempt's, not the whole measurement's;
    // an abort from the caller wins over it.
    const signal = opts.signal ? AbortSignal.any([AbortSignal.timeout(BENCHMARK_TIMEOUT_MS), opts.signal]) : AbortSignal.timeout(BENCHMARK_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify({
          ...(model ? { model } : {}),
          messages: [{ role: 'user', content: BENCHMARK_PROMPT }],
          temperature: 0,
          max_tokens: BENCHMARK_MAX_TOKENS,
          stream: false,
        }),
      });
      const ms = Date.now() - started;
      if (!res.ok) return { ok: false, code: 'engine-error', error: `the engine answered HTTP ${res.status}` };
      const body = (await res.json()) as { usage?: { completion_tokens?: number } };
      const tokens = Number(body?.usage?.completion_tokens) || 0;
      if (tokens <= 0) return { ok: false, code: 'no-tokens', error: 'the engine reported no completion tokens' };
      return { ok: true, tokens, ms };
    } catch (err) {
      if (opts.signal?.aborted) return { ok: false, code: 'cancelled', error: 'the measurement was cancelled' };
      return { ok: false, code: 'benchmark-failed', error: err instanceof Error ? err.message : String(err) };
    }
  };

  if (opts.warmup) {
    // Its NUMBER is discarded; its failure is not, because a request that
    // cannot complete means the counted ones would fail for the same reason.
    const warm = await once();
    if (!warm.ok) return warm;
  }
  const reps = Math.max(1, Math.min(BENCHMARK_MAX_REPS, Math.floor(opts.reps ?? 1)));
  const samples: number[] = [];
  const durations: number[] = [];
  let tokens = 0;
  for (let i = 0; i < reps; i += 1) {
    if (opts.signal?.aborted) return { ok: false, code: 'cancelled', error: 'the measurement was cancelled' };
    const taken = await once();
    if (!taken.ok) return taken;
    tokens = taken.tokens;
    durations.push(taken.ms);
    samples.push((taken.tokens / Math.max(1, taken.ms)) * 1000);
  }
  const rates = meanStddev(samples);
  const ms = round1(meanStddev(durations).mean);
  return {
    ok: true,
    result: {
      tokens,
      ms,
      tokPerSec: round1(rates.mean),
      ...(reps > 1 ? { samples: samples.map(round1), stddev: round1(rates.stddev) } : {}),
    },
  };
}

/** One run's current view (detail polling). */
export async function getLocalRun(id: string): Promise<LocalRun | null> {
  const rows = await listLocalRuns();
  return rows.find((row) => row.id === id) ?? null;
}

/**
 * Boot sweep: close records whose process is gone, adopt survivors only when
 * their pid AND command line prove they are still our engine (a recycled pid
 * belongs to a stranger). An adopted run — spawned by us or not — re-enters
 * `starting`, status polls re-probe readiness through the normal path (and the
 * ready-timeout hang guard), the log ring replays the snapshot the previous
 * process flushed (pipes for NEW engine output died with that process), and
 * stop still kills by pid after the same identity check.
 */
export async function restoreLocalRuns(): Promise<void> {
  const records = readRunRecords();
  let changed = false;
  for (const record of Object.values(records)) {
    if (record.status !== 'starting' && record.status !== 'ready' && record.status !== 'stopping') continue;
    const alive = record.pid != null && pidAlive(record.pid);
    // A pid this process did NOT spawn can have been recycled since the last
    // boot. Adopting a stranger would make the console claim — and later kill —
    // a process that is not ours, so the identity is checked before adoption.
    // `null` (the OS could not answer) is treated as "not provably ours".
    const identity = alive && record.pid != null ? pidLooksLikeOurEngine(record.pid) : false;
    if (alive && identity === true) {
      // ADOPT every surviving process. A process-level survivor is a running
      // engine; a boot-time health probe cannot prove it stopped working.
      // The case that previously killed it is a model that was still loading
      // when the gateway died: llama-server answers /health 503 while loading
      // and a package engine's front-end does not even bind its port before the
      // engine is READY (ADR-0045 §12), so the endpoint is unreachable for minutes.
      // A ready row with a transiently deaf endpoint (busy queue, reconnect
      // hiccup) previously got a FINAL `gateway-restarted` tombstone over a
      // perfectly good server. In both cases the pid is the whole story: a
      // healthy survivor is adopted as starting, the readiness poll resumes,
      // and the ready-timeout hang guard watches the window.
      live.set(record.id, record);
      adoptedIds.add(record.id);
      ensureHostRamGuard();
      const wasReady = record.status === 'ready';
      record.status = 'starting';
      record.startedAt = Date.now();
      record.readyAt = undefined;
      if (record.lastErrorCode === 'gateway-restarted') {
        record.lastErrorCode = undefined;
        record.lastError = undefined;
      }
      lastReadoptProbe.delete(record.id);
      // Auxiliary sidecars have no children entry after a restart — trust the pid
      // probe, never a recorded one: a dead pid is cleared so stop does not
      // chase a recycled pid.
      const aux = record.aux ?? [];
      const deadAux = aux.filter((entry) => entry.pid != null && !pidAlive(entry.pid));
      if (deadAux.length > 0) {
        record.aux = aux.map((entry) => (entry.pid != null && !pidAlive(entry.pid) ? { ...entry, pid: null } : entry));
      }
      persist(record);
      appendRunLog(
        record.id,
        'gateway',
        wasReady
          ? 'adopted a surviving engine process from the previous gateway run; probing until the endpoint answers'
          : 'adopted an engine process that survived the previous gateway run; it keeps loading and the run stays in `starting`',
      );
      continue;
    }
    record.status = record.status === 'stopping' ? 'stopped' : 'failed';
    record.stoppedAt = record.stoppedAt ?? Date.now();
    // An alive pid that is NOT our engine was recycled by an unrelated process:
    // the record must not keep pointing at it (that is what a later stop or
    // restart would act on), so the pid is dropped with the tombstone.
    if (alive && identity !== true) record.pid = null;
    if (record.status === 'failed' && record.lastError === undefined) {
      record.lastErrorCode = 'gateway-restarted';
      record.lastError =
        alive && identity !== true
          ? 'gateway restarted while the engine was running (its pid now belongs to another process)'
          : 'gateway restarted while the engine was running';
    }
    records[record.id] = record;
    changed = true;
  }
  if (changed) {
    try {
      writeRunRecords(records);
    } catch {
      // A failed sweep write only leaves stale rows until the next boot.
    }
  }
  // Transcript retention runs at boot too: an install that was launched and
  // stopped many times while an old build kept every snapshot gets cleaned up
  // even if no run ends during this lifetime (ADR-0043 §5).
  sweepRunLogs();
}

/**
 * Synchronous teardown for the gateway's exit handler (next to
 * stopSpawnedMihomoSync): engines THIS process spawned are our children and
 * must not survive us. Adopted survivors have no entry in `children` and are
 * left alone.
 */
/** The live run currently serving one registry model (newest wins), or null. */
export function activeRunFor(modelId: string): LocalRun | null {
  let best: LocalRun | null = null;
  for (const run of live.values()) {
    if (run.modelId !== modelId) continue;
    if (run.status !== 'ready' && run.status !== 'starting') continue;
    if (!best || run.startedAt > best.startedAt) best = run;
  }
  return best;
}

/** Every live run that is serving (or about to) right now, newest first. One
 *  machine is one measurement: while another model is resident, a reading taken
 *  by reloading THIS one describes two models sharing a GPU, not this one. */
export function servingRuns(): LocalRun[] {
  return [...live.values()]
    .filter((run) => run.status === 'ready' || run.status === 'starting')
    .sort((a, b) => b.startedAt - a.startedAt);
}

/* ------------------------------------------------------------------------- *
 * Host-RAM guard (ADR-0055)
 * ------------------------------------------------------------------------- */

/** Consecutive below-floor samples; any healthy reading (or the absence of
 *  active runs) resets it, so one transient cache flush never trips the guard. */
let hostRamLowStreak = 0;
/** The guard's beat — alive only while some run is starting/ready. Owned HERE,
 *  not by the monitor's reader-driven sampler (ADR-0046): the machine must be
 *  protected while a multi-GB arena is being allocated even when no console
 *  page is open. `unref` keeps the beat from holding the process open. */
let hostRamGuardTimer: ReturnType<typeof setInterval> | null = null;

function stopHostRamGuardTimer(): void {
  if (!hostRamGuardTimer) return;
  clearInterval(hostRamGuardTimer);
  hostRamGuardTimer = null;
}

/** Start the guard's beat if it is not already running. Called from every path
 *  that makes a run live (launch, boot adoption, readoption); a test process
 *  drives `hostRamGuardTick()` directly instead, so no wall-clock timer fires
 *  between assertions. */
function ensureHostRamGuard(): void {
  if (testDeps) return;
  if (hostRamGuardTimer) return;
  hostRamGuardTimer = setInterval(hostRamGuardTick, LOCAL_HOST_RAM_GUARD_TICK_MS);
  (hostRamGuardTimer as { unref?: () => void }).unref?.();
}

/**
 * One supervision beat of the free-RAM floor (ADR-0055). While any run is
 * starting/ready, a machine that stays below the floor for consecutive samples
 * is paging itself into a freeze; the NEWEST active run — the load most likely
 * holding the arena — is stopped through the normal stop path (pid identity is
 * still checked there), and the row is then marked `failed` / `memory-guard`
 * so the console names the reason instead of showing an operator stop nobody
 * issued. The vendor binary has no knob for this (the arena size is its design,
 * not an option), which is exactly why the launcher guards it.
 */
export function hostRamGuardTick(): void {
  const active = [...live.values()].filter((run) => run.status === 'starting' || run.status === 'ready');
  if (active.length === 0) {
    hostRamLowStreak = 0;
    stopHostRamGuardTimer();
    return;
  }
  const freeMb = dep('freeMemMb')?.() ?? os.freemem() / (1024 * 1024);
  if (freeMb >= LOCAL_HOST_RAM_FLOOR_MB) {
    hostRamLowStreak = 0;
    return;
  }
  hostRamLowStreak += 1;
  if (hostRamLowStreak < LOCAL_HOST_RAM_GUARD_SAMPLES) return;
  hostRamLowStreak = 0;
  const [victim] = active.sort((a, b) => b.startedAt - a.startedAt);
  appendRunLog(
    victim.id,
    'gateway',
    `host RAM stayed below the ${LOCAL_HOST_RAM_FLOOR_MB} MiB floor (${Math.round(freeMb)} MiB free); stopping the engine before the machine pages itself into a freeze`,
  );
  const stopped = stopLocalRun(victim.id);
  if (!stopped.ok) return; // the kill was refused; the row stays for the operator
  // stopLocalRun closed the row as `stopped` — this stop was NOT the
  // operator's, and the reason is what the console must show.
  victim.status = 'failed';
  victim.stoppedAt = Date.now();
  victim.lastErrorCode = 'memory-guard';
  victim.lastError = `host RAM fell below ${LOCAL_HOST_RAM_FLOOR_MB} MiB free while loading; the gateway stopped the engine to keep the machine responsive`;
  persist(victim);
}

/** The name the local server answers as `model`, given the registry record.
 *  The record's name wins (ADR-0044 §7 — every record has one); then an engine
 *  whose profile owns the served name (`model_name`); otherwise the
 *  file stem is the honest default for a record written before names existed. */
export function servedNameFor(model: InstalledModel): string {
  const named = model.name?.trim();
  if (named) return named;
  for (const engine of launchableEngines()) {
    const spec = engine.runtime?.profile;
    if (!spec?.servedName) continue;
    const profile = profileFor(model, engine.id);
    // A name only exists for a server that would actually serve the file: an
    // engine that cannot load it must not rename it in the catalog.
    const verdict = engine.runtime?.serves({ modelPath: model.filePath, meta: model.meta ? ({ ok: true, ...model.meta } as never) : null, profile });
    if (!verdict?.serves) continue;
    const name = spec.servedName(profile, { modelPath: model.filePath });
    if (name) return name;
  }
  return path.basename(model.filePath).replace(/\.gguf$/i, '');
}

export function stopSpawnedLocalRunsSync(): void {
  // Gateway teardown must not let a pending crash-respawn timer fire while the
  // process is shutting down and resurrect an engine nobody will own.
  for (const timer of restartTimers.values()) clearTimeout(timer);
  restartTimers.clear();
  flushAllRunLogsSync();
  for (const [id, child] of children) {
    const pid = child.pid ?? live.get(id)?.pid;
    if (pid == null) continue;
    try {
      if (pidAlive(pid)) killTree(pid);
    } catch {
      // Best effort: the teardown must never wedge process exit.
    }
  }
  children.clear();
}

/** Prune ended records (the registry keeps them for the console's history
 *  until the operator clears). Returns how many rows were dropped. */
export function pruneLocalRuns(): number {
  const records = readRunRecords();
  let dropped = 0;
  for (const [id, record] of Object.entries(records)) {
    const resident = live.get(id);
    if (resident && runIsServing(resident)) continue;
    if (record.status === 'stopped' || record.status === 'failed') {
      cancelRestart(id);
      adoptedIds.delete(id);
      spawningIds.delete(id);
      live.delete(id);
      delete records[id];
      forgetRunLog(id);
      dropped += 1;
    }
  }
  if (dropped > 0) {
    try {
      writeRunRecords(records);
    } catch {
      // Best effort.
    }
  }
  // Prune is also the operator's "clean the log directory" action: snapshots
  // whose record was dropped in an earlier session (or by a hand-edited
  // runs.json) are orphans and go with it.
  sweepRunLogs();
  return dropped;
}

/**
 * Drop ONE ended run record (history hygiene from the monitor board).
 *
 * Returns the same `code` + `error` pair as every other local/ mutation, and
 * refuses a LIVE run by name: deleting the record of a serving engine would
 * orphan its process (nothing would own the stop), so the operator must stop
 * it first. `not-found` is reported distinctly from success so the board can
 * drop a stale row without pretending it deleted something.
 */
export function deleteLocalRun(id: string): { ok: true } | { ok: false; code: string; error: string } {
  const resident = live.get(id);
  if (resident && runIsServing(resident)) {
    return { ok: false, code: 'run-live', error: 'the run is still live; stop it before deleting the record' };
  }
  cancelRestart(id);
  adoptedIds.delete(id);
  spawningIds.delete(id);
  if (resident) live.delete(id);
  lastReadoptProbe.delete(id);
  afterReadyPending.delete(id);
  afterReadyInFlight.delete(id);
  const records = readRunRecords();
  const record = records[id];
  if (!record) return { ok: false, code: 'not-found', error: `no run record "${id}"` };
  delete records[id];
  forgetRunLog(id);
  try {
    writeRunRecords(records);
  } catch (err) {
    return { ok: false, code: 'persist-failed', error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true };
}
