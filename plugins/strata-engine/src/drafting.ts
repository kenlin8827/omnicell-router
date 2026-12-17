/**
 * Fetch the DFlash2 drafter the front-end will not download at start
 * (ADR-0045 §13). The control bundle's own `strata drafting fetch` does the
 * download, the hash check and the pack; this module only spawns it into
 * `<ocrHome>/engines/strata/data` with the mirror saved in local settings. The button
 * lives on the Strata engine card. The MTP draft
 * layer is a different file and is not this fetch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { strataControlRoot, strataPython } from './index.js';
import { strataHost, strataHomeDir, type StrataPluginHost } from './host.js';
import type { LocalRunChildLike } from '../../../backend/src/local/engine-runtime.js';

type LocalRunSpawnLike = StrataPluginHost['spawnChild'];

export interface DrafterJob {
  status: 'fetching' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  /** Child pid, so a poll can notice the process died without an exit event. */
  pid?: number;
  step?: string;
  done?: number;
  total?: number;
  error?: string;
  /** `cancelled` when the operator stopped it. The partial file stays. */
  errorCode?: string;
}

export interface DrafterStatus {
  /** The control bundle's Python is on disk, so a fetch can be started. */
  available: boolean;
  /** A packed drafter is already under the data directory. */
  present: boolean;
  /** `<ocrHome>/engines/strata/data`, where the pack lands. */
  dir: string;
  job: DrafterJob | null;
}

/** Calls `drafting_cmd.run` directly. The CLI's `main` swallows stdout, which
 *  would hide the jsonl progress until the process failed. */
const FETCH_SCRIPT = [
  'import sys',
  'from types import SimpleNamespace',
  'from strata_cli.drafting_cmd import run',
  'raise SystemExit(run(SimpleNamespace(',
  '    drafting_command="fetch", data_dir=sys.argv[1], config=None,',
  '    family=None, model=None, mode=None, no_split=True,',
  '    engines_unloading=False, if_needed=False, throttle=False, output="jsonl")))',
].join('\n');

let job: DrafterJob | null = null;
let testSpawn: LocalRunSpawnLike | null = null;
let testKill: ((pid: number) => void) | null = null;
/**
 * The child we spawned, kept so a cancel can prove the pid is still OUR process.
 *
 * A recorded pid is not an identity (AGENTS.md): if the fetch died without an
 * observed exit, the OS may have handed that pid to something else, and
 * `taskkill /T` would then take a stranger's process tree down. Only a handle
 * whose `exitCode` is still unset proves the pid is ours — the same exemption
 * the run supervisor applies to its children.
 */
let liveChild: { pid?: number; exitCode?: number | null } | null = null;

export function setDrafterFetchDepsForTests(deps: { spawnImpl?: LocalRunSpawnLike; killImpl?: (pid: number) => void } | null): void {
  testSpawn = deps?.spawnImpl ?? null;
  testKill = deps?.killImpl ?? null;
  if (!deps) {
    job = null;
    liveChild = null;
  }
}

function stopProcess(pid: number): void {
  if (testKill) {
    testKill(pid);
    return;
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}

function dataDir(): string {
  return path.join(strataHomeDir(), 'data');
}

/** Byte sizes pinned in the control bundle (`strata_control/drafting.py` FILES).
 *  The page reads the partial file: the tool's progress lines sit in the
 *  pipe buffer and the button otherwise stays on "downloading" with no figure. */
const DRAFTER_DOWNLOAD: ReadonlyArray<readonly [string, number]> = [
  ['config.json', 1236],
  ['model.safetensors', 1_206_140_008],
];

function fileBytes(path: string): number {
  try {
    return fs.statSync(path).size;
  } catch {
    return 0;
  }
}

/** Bytes of the pinned download already on disk, partial file included. */
function downloadBytes(): { done: number; total: number } {
  const src = path.join(dataDir(), 'dflash2', 'src');
  let done = 0;
  let total = 0;
  for (const [name, size] of DRAFTER_DOWNLOAD) {
    total += size;
    const have = fileBytes(path.join(src, name)) || fileBytes(path.join(src, `${name}.part`));
    done += Math.min(have, size);
  }
  return { done, total };
}

function packedDrafter(): boolean {
  const dir = path.join(dataDir(), 'dflash2');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  return names.some((name) => {
    if (!name.endsWith('.pack') || name.endsWith('.tmp')) return false;
    try {
      return fs.statSync(path.join(dir, name)).size > 0;
    } catch {
      return false;
    }
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function drafterStatus(): DrafterStatus {
  if (job?.status === 'fetching' && job.pid && !processAlive(job.pid)) {
    job.status = 'failed';
    job.finishedAt = Date.now();
    job.error = job.error || 'drafter fetch stopped; the partial file is kept and the next download resumes it';
  }
  const disk = job?.status === 'fetching' ? downloadBytes() : null;
  const current = job && disk
    ? { ...job, done: Math.max(job.done ?? 0, disk.done), total: disk.total }
    : job;
  return {
    available: Boolean(strataPython()),
    present: packedDrafter(),
    dir: dataDir(),
    job: current,
  };
}

export type StartDrafterResult = { ok: true; job: DrafterJob } | { ok: false; code: string; error: string };

/** One fetch at a time. A second click while one is running returns that job. */
export function startDrafterFetch(): StartDrafterResult {
  if (job?.status === 'fetching') return { ok: true, job };
  const python = strataPython();
  if (!python) {
    return { ok: false, code: 'runtime-missing', error: 'Strata control bundle Python is not installed' };
  }
  const root = strataControlRoot();
  const dir = dataDir();
  const next: DrafterJob = { status: 'fetching', startedAt: Date.now() };
  // The drafter is fetched by a CHILD process, so it cannot ride
  // `localTransport`: the egress reaches it through the environment instead
  // (`https_proxy` is what huggingface_hub reads). A `proxy` market with no
  // endpoint REFUSES, exactly like an in-process read would.
  let proxyEnv: Record<string, string>;
  try {
    proxyEnv = strataHost().proxyEnv();
  } catch (err) {
    return { ok: false, code: 'egress-unavailable', error: err instanceof Error ? err.message : String(err) };
  }
  job = next;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONPATH: root,
    HF_ENDPOINT: strataHost().hfCredentials().endpoint,
    ...proxyEnv,
  };
  const token = strataHost().hfCredentials().token;
  if (token) env.HF_TOKEN = token;
  const spawnImpl = testSpawn ?? ((cmd: string, args: string[], o: Record<string, unknown>) => strataHost().spawnChild(cmd, args, o));
  let child: LocalRunChildLike;
  try {
    child = spawnImpl(python, ['-u', '-c', FETCH_SCRIPT, dir], {
      cwd: root,
      env,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
  } catch (err) {
    next.status = 'failed';
    next.finishedAt = Date.now();
    next.error = err instanceof Error ? err.message : String(err);
    return { ok: false, code: 'spawn-failed', error: next.error };
  }
  let errLine = '';
  strataHost().pipeChildLines(child.stdout ?? null, (line) => {
    const text = line.trim();
    if (!text.startsWith('{')) return;
    try {
      const ev = JSON.parse(text) as { event?: string; step?: string; done?: number; total?: number };
      if (ev.event === 'progress' && job === next) {
        if (ev.step) next.step = ev.step;
        if (typeof ev.done === 'number') next.done = ev.done;
        if (typeof ev.total === 'number') next.total = ev.total;
      }
    } catch {
      // A non-json line from the tool is not progress.
    }
  });
  strataHost().pipeChildLines(child.stderr ?? null, (line) => {
    const text = line.trim();
    if (text) errLine = text;
  });
  if (child.pid) next.pid = child.pid;
  // Identity handle for a later cancel: only this object proves the pid is ours.
  liveChild = child as unknown as { pid?: number; exitCode?: number | null };
  child.on?.('error', (err: Error) => {
    liveChild = null;
    if (job !== next || next.status !== 'fetching') return;
    next.status = 'failed';
    next.finishedAt = Date.now();
    next.error = err.message;
  });
  child.on?.('exit', (code: number | null) => {
    // The pid is free for reuse from here on: a later cancel must not act on it.
    liveChild = null;
    if (job !== next || next.status !== 'fetching') return;
    next.finishedAt = Date.now();
    if (code === 0) {
      next.status = 'done';
      return;
    }
    next.status = 'failed';
    next.error = errLine || `drafter fetch exited (code ${code ?? 'null'})`;
  });
  return { ok: true, job: next };
}

/** Stop the fetch. The partial file stays, so the next download resumes.
 *
 *  The kill is proven, not assumed: it only runs while OUR child handle reports
 *  no exit code yet. After the exit event (or a spawn that never handed us a
 *  handle) the pid may already belong to an unrelated process, and killing it
 *  would take a stranger's tree down. In that case the job is still closed —
 *  the fetch is over either way — it is simply not killed. */
export function cancelDrafterFetch(): DrafterJob | null {
  if (!job || job.status !== 'fetching') return job;
  const child = liveChild;
  const ours = child != null && child.exitCode == null && child.pid != null && child.pid === job.pid;
  job.status = 'failed';
  job.finishedAt = Date.now();
  job.errorCode = 'cancelled';
  job.error = 'cancelled';
  if (ours && job.pid != null) stopProcess(job.pid);
  liveChild = null;
  return job;
}
