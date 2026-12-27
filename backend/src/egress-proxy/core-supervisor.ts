/**
 * Proxy-core supervisor — the PRIVILEGED role of `--proxy-core-supervisor`
 * (ADR-0065).
 *
 * It runs elevated (Windows UAC consent, macOS administrator authorization,
 * Linux polkit) for exactly one purpose: to be the parent of a mihomo process
 * that can create the TUN device. The gateway that asked for it stays
 * unprivileged and therefore cannot wait on, signal or reap that core, so this
 * process does, and answers through the files `core-supervisor-spec.ts`
 * describes.
 *
 * Contract, in order:
 *  1. refuse anything the spec does not name. First the spec itself: its bytes
 *     must match the digest the gateway passed on the command line, the one
 *     input that crossed the consent — the file sat user-writable for as long
 *     as the dialog was up, and a rewrite could point it at any binary with
 *     that binary's own digest. Then, from the spec now known to be ours:
 *     strict shape, the core binary must still match the digest the gateway
 *     resolved, and on Windows the wintun.dll the loader would pick must be
 *     the pinned official build. An elevated process executing a swapped
 *     user-writable binary is the whole attack this role makes possible, so
 *     it stops here, before anything runs.
 *  2. wait (`waiting`) for the gateway's first heartbeat: consent is not a
 *     hand-over. Until then the gateway may still stop its unprivileged core,
 *     or die, and nothing has changed on the machine.
 *  3. spawn the core as a child, report its pid (`running`), and keep the
 *     status file fresh.
 *  4. tear the core down and exit on the stop flag, on a stale heartbeat (the
 *     gateway crashed or was hard-killed: an orphan must never keep the
 *     machine captured), or when the core itself exits. `stopped` is written
 *     only once the core's own exit event has landed — a tree kill that
 *     reports success is a claim, not an exit — and a core that outlives the
 *     teardown is reported as `stop-failed` with its pid, never as stopped.
 *     On POSIX the work dir is handed back to the operator's account first —
 *     files the root core refreshed must not become ones the unprivileged
 *     gateway cannot replace — without ever following a link.
 *
 * It writes only the status file and the core log. The `mihomo.pid` / `owner`
 * markers are the gateway's, for the ownership reason above. No gateway
 * service is initialized here; `index.ts` exits the process when this returns.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HEX_64,
  SUPERVISOR_POLL_MS,
  SUPERVISOR_STATUS_MS,
  SUPERVISOR_WAITING_TIMEOUT_MS,
  TOKEN_RE,
  clearSupervisorStop,
  heartbeatIsLive,
  parseSupervisorSpec,
  sha256Bytes,
  sha256File,
  stopIsRequested,
  supervisorFilesFor,
  writeSupervisorStatus,
  type SupervisorSpec,
  type SupervisorState,
  type SupervisorStatus,
} from './core-supervisor-spec.js';
import { findWintunDll, wintunDllPath } from './wintun-driver.js';

/** Exit codes of the role — the gateway reads the verdict from the status file. */
export const SUPERVISOR_EXIT_OK = 0;
export const SUPERVISOR_EXIT_BAD_SPEC = 3;
export const SUPERVISOR_EXIT_ABANDONED = 2;
export const SUPERVISOR_EXIT_SPAWN_FAILED = 4;
/** The teardown ran and the core is still alive (status `stop-failed`). */
export const SUPERVISOR_EXIT_STOP_FAILED = 5;

const CORE_TERM_GRACE_MS = 3_000;

export interface CoreChildLike {
  pid?: number;
  once(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface CoreSupervisorDeps {
  spawnImpl?: (cmd: string, args: string[], opts: Record<string, unknown>) => CoreChildLike;
  killTreeImpl?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logFdOpen?: (file: string) => number;
  logFdClose?: (fd: number) => void;
  /** The platform the role behaves as. Tests pin it; production is the host. */
  platform?: NodeJS.Platform;
  /** Whether this process may hand files to another account. Production is
   *  root; tests answer for it so the walk can be followed without privilege. */
  isRoot?: () => boolean;
  /** The one ownership change the role makes. Production: `chown` on a
   *  directory the walk saw as one, `lchown` on a file so a link swapped in
   *  under its name is changed, never what it points at. */
  chownImpl?: (target: string, uid: number, gid: number) => void;
}

const defaultDeps: Required<CoreSupervisorDeps> = {
  platform: process.platform,
  spawnImpl: (cmd, args, opts) => spawn(cmd, args, opts as never) as unknown as CoreChildLike,
  killTreeImpl: (pid) => {
    if (process.platform === 'win32') {
      return spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true }).status === 0;
    }
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logFdOpen: (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return fs.openSync(file, 'a');
  },
  logFdClose: (fd) => fs.closeSync(fd),
  isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
  chownImpl: (target, uid, gid) => {
    // `lchown` never follows a link in `target`; on a real directory it is
    // identical to `chown`. Classifying with `lstat` and calling `chown` left
    // a window where a directory swapped for a link after the check would be
    // dereferenced as root, so the one call that cannot follow is used for
    // every kind the walk reaches.
    fs.lchownSync(target, uid, gid);
  },
};

/**
 * The exact files the elevated core would load, checked against what the
 * gateway resolved. The core binary against the digest in the spec; on
 * Windows the wintun.dll the loader finds first (beside the binary, else
 * System32) against the pinned official digest — a tampered copy beside the
 * binary must fail even when a genuine one sits in System32, because the
 * loader would still pick the tampered one.
 */
export function coreBinariesMatchSpec(spec: SupervisorSpec, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (sha256File(spec.binary.path) !== spec.binary.sha256) return false;
    if (platform === 'win32') {
      const beside = wintunDllPath(spec.binary.path);
      const besideExists = fs.existsSync(beside);
      const system = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'wintun.dll');
      if (!besideExists && !fs.existsSync(system)) return false;
      const verified = findWintunDll(spec.binary.path);
      return verified !== null && (!besideExists || verified === beside);
    }
    return true;
  } catch {
    return false;
  }
}

function writeStatus(spec: SupervisorSpec, state: SupervisorState, corePid: number | null, extra: Record<string, unknown> = {}): void {
  const body: SupervisorStatus = {
    token: spec.token,
    state,
    corePid,
    supervisorPid: process.pid,
    updatedAt: new Date().toISOString(),
    ...(extra.exitCode === null || Number.isInteger(extra.exitCode) ? { exitCode: extra.exitCode as number | null | undefined } : {}),
    ...(typeof extra.detail === 'string' ? { detail: extra.detail } : {}),
  };
  try {
    writeSupervisorStatus(spec.cwd, body);
  } catch {
    // The gateway also treats a missing status as not running; a failed write
    // must never wedge the role.
  }
}

/** Whether `target` still resolves to something inside `realRoot` (the
 *  realpath of the work dir, trailing separator included). Resolved rather
 *  than compared as spelled: a link planted in the dir can name any path on
 *  the machine, and only where it RESOLVES says whether it is ours. */
export function resolvesInsideRoot(realRoot: string, target: string): boolean {
  try {
    const real = fs.realpathSync(target);
    return real === realRoot.slice(0, -1) || real.startsWith(realRoot);
  } catch {
    return false;
  }
}

/**
 * Hand the work dir back to the operator's account (POSIX, root only). Best
 * effort, and it never follows a link. The work dir stays writable by the
 * operator's account the whole time the root core runs, so a link planted
 * there can name any file on the machine, and `chown(2)` on a link changes
 * its TARGET's owner — a teardown that chowned one would hand /etc/sudoers to
 * the operator. `readdir` reports a link as neither a directory nor a file,
 * so only those two kinds are handed back and nothing else is touched; and
 * every target is RESOLVED first, because `readdir` classifies an entry as of
 * the moment it was listed — a subdirectory swapped for a link afterwards
 * would otherwise be walked into, and `readdir` follows a link.
 */
function restoreOwnership(
  root: string,
  uid: number | undefined,
  gid: number | undefined,
  deps: Pick<Required<CoreSupervisorDeps>, 'isRoot' | 'chownImpl'>,
): void {
  if (uid === undefined || gid === undefined) return;
  if (!deps.isRoot()) return;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root) + path.sep;
  } catch {
    return; // the work dir itself is gone: nothing to hand back
  }
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      if (!resolvesInsideRoot(realRoot, dir)) return;
      deps.chownImpl(dir, uid, gid);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        // Said outright, so no later edit can route a link into the file
        // branch: whatever it points at is not ours to hand over.
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && resolvesInsideRoot(realRoot, full)) deps.chownImpl(full, uid, gid);
      } catch {
        /* a file we did not create stays as it is */
      }
    }
  };
  try {
    walk(root);
  } catch {
    /* ownership is a courtesy, never a reason to stay alive */
  }
}

/**
 * Run the role. Resolves with the process exit code; the status file keeps
 * the verdict (`stopped`, `stop-failed`, `exited`, `binary-mismatch`,
 * `spec-mismatch`) for the gateway.
 *
 * `expectedSpecSha256` is the gateway's own statement of what it wrote,
 * carried on the command line — the one input that crosses the consent. The
 * spec file sat in a user-writable dir for as long as the dialog was up, so
 * the bytes read are held against that digest before a word of them is
 * trusted. `binary.sha256` alone could not do this: it is spelled in the same
 * writable file as `binary.path`, and both can be rewritten together.
 */
export async function runProxyCoreSupervisor(
  specPath: string,
  expectedSpecSha256: string,
  deps: CoreSupervisorDeps = {},
): Promise<number> {
  const d = { ...defaultDeps, ...deps };
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(specPath);
  } catch {
    bytes = Buffer.alloc(0);
  }
  if (!bytes.length || !HEX_64.test(expectedSpecSha256) || sha256Bytes(bytes) !== expectedSpecSha256.toLowerCase()) {
    // Named in the status when its token is readable, so the gateway can tell
    // this refusal from a supervisor that never started.
    let token: string | null = null;
    try {
      const loose = (JSON.parse(bytes.toString('utf8')) as { token?: unknown }).token;
      if (typeof loose === 'string' && TOKEN_RE.test(loose)) token = loose;
    } catch { /* not JSON: nothing to address the status to */ }
    if (token) {
      try {
        writeSupervisorStatus(path.dirname(specPath), {
          token,
          state: 'spec-mismatch',
          corePid: null,
          supervisorPid: process.pid,
          updatedAt: new Date().toISOString(),
          detail: 'the spec is not the one the gateway asked to run',
        });
      } catch { /* the gateway reads a missing status as not started */ }
    }
    return SUPERVISOR_EXIT_BAD_SPEC;
  }
  let spec: SupervisorSpec | null = null;
  try {
    spec = parseSupervisorSpec(JSON.parse(bytes.toString('utf8')));
  } catch {
    spec = null;
  }
  if (!spec) return SUPERVISOR_EXIT_BAD_SPEC;
  const files = supervisorFilesFor(spec.cwd);
  const logLines = (line: string): void => {
    try { fs.appendFileSync(spec ? spec.coreLog : files.coreLog, `${new Date().toISOString()} [supervisor] ${line}\n`); } catch { /* logging is best effort */ }
  };

  if (!coreBinariesMatchSpec(spec, d.platform)) {
    writeStatus(spec, 'binary-mismatch', null, { detail: 'the core binary or its TUN driver no longer matches what the gateway resolved' });
    logLines('refused: core binary / TUN driver digest mismatch');
    return SUPERVISOR_EXIT_BAD_SPEC;
  }

  writeStatus(spec, 'waiting', null);
  logLines(`waiting for the gateway (pid ${process.pid})`);

  // Consent is not hand-over: wait for the gateway's heartbeat before any
  // process is started. A stop flag or a timeout ends the role untouched.
  const waitDeadline = d.now() + SUPERVISOR_WAITING_TIMEOUT_MS;
  for (;;) {
    if (stopIsRequested(spec.cwd, spec.token)) {
      clearSupervisorStop(spec.cwd);
      writeStatus(spec, 'stopped', null, { detail: 'stopped while waiting' });
      return SUPERVISOR_EXIT_OK;
    }
    if (heartbeatIsLive(spec.cwd, spec.token, d.now())) break;
    if (d.now() >= waitDeadline) {
      writeStatus(spec, 'stopped', null, { detail: 'the gateway never signalled; nothing was started' });
      return SUPERVISOR_EXIT_ABANDONED;
    }
    await d.sleep(SUPERVISOR_POLL_MS);
  }

  let logFd: number;
  try {
    logFd = d.logFdOpen(spec.coreLog);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'could not open the core log';
    writeStatus(spec, 'exited', null, { exitCode: null, detail: `could not open the core log (${message})` });
    return SUPERVISOR_EXIT_SPAWN_FAILED;
  }
  let child: CoreChildLike;
  try {
    child = d.spawnImpl(spec.binary.path, spec.args, {
      cwd: spec.cwd,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      shell: false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'spawn failed';
    d.logFdClose(logFd);
    writeStatus(spec, 'exited', null, { exitCode: null, detail: `could not start the core (${message})` });
    return SUPERVISOR_EXIT_SPAWN_FAILED;
  }
  const corePid = child.pid ?? null;
  let exitCode: number | null = null;
  let exited = false;
  let spawnError: string | null = null;
  child.once('error', (err: Error) => {
    spawnError = err.message;
    exited = true;
  });
  child.once('exit', (code) => {
    exitCode = code;
    exited = true;
  });
  if (corePid === null) {
    d.logFdClose(logFd);
    writeStatus(spec, 'exited', null, { exitCode: null, detail: spawnError ?? 'the core process was not created' });
    return SUPERVISOR_EXIT_SPAWN_FAILED;
  }
  writeStatus(spec, 'running', corePid);
  logLines(`core started (pid ${corePid})`);

  let lastStatus = d.now();
  let reason: 'stopped' | 'exited' = 'exited';
  for (;;) {
    if (exited) {
      reason = 'exited';
      break;
    }
    if (stopIsRequested(spec.cwd, spec.token)) {
      reason = 'stopped';
      break;
    }
    if (!heartbeatIsLive(spec.cwd, spec.token, d.now())) {
      reason = 'stopped';
      logLines('gateway heartbeat went stale; tearing the core down');
      break;
    }
    if (d.now() - lastStatus >= SUPERVISOR_STATUS_MS) {
      writeStatus(spec, 'running', corePid);
      lastStatus = d.now();
    }
    await d.sleep(SUPERVISOR_POLL_MS);
  }

  let treeKillSucceeded = false;
  if (!exited) {
    if (d.platform !== 'win32') {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const grace = d.now() + CORE_TERM_GRACE_MS;
      while (!exited && d.now() < grace) await d.sleep(SUPERVISOR_POLL_MS);
    }
    if (!exited) treeKillSucceeded = d.killTreeImpl(corePid);
    // Give the exit event a beat to land so the reported code is the core's.
    const settle = d.now() + CORE_TERM_GRACE_MS;
    while (!exited && d.now() < settle) await d.sleep(100);
  }
  clearSupervisorStop(spec.cwd);
  // "stopped" is confirmed by the core's own exit event and by nothing else.
  // The gateway clears its markers and tells the operator the core is gone on
  // that one word, so a tree kill that merely CLAIMS success is not enough: a
  // core still with us after the settle window is named, never reported as
  // stopped.
  if (reason === 'stopped' && !exited) {
    writeStatus(spec, 'stop-failed', corePid, { detail: 'the core did not terminate' });
    logLines(`core still running after teardown (pid ${corePid}, tree kill ${treeKillSucceeded ? 'reported success' : 'failed'}); reported as stop-failed`);
    d.logFdClose(logFd);
    restoreOwnership(spec.cwd, spec.ownerUid, spec.ownerGid, d);
    return SUPERVISOR_EXIT_STOP_FAILED;
  }
  writeStatus(spec, reason, null, {
    exitCode: reason === 'exited' ? exitCode : null,
    ...(spawnError ? { detail: spawnError } : {}),
  });
  logLines(`core ${reason} (pid ${corePid}, exit code ${exitCode})`);
  d.logFdClose(logFd);
  restoreOwnership(spec.cwd, spec.ownerUid, spec.ownerGid, d);
  return SUPERVISOR_EXIT_OK;
}
