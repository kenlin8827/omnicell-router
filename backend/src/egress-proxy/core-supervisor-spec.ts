/**
 * Proxy-core supervisor protocol (ADR-0065).
 *
 * TUN capture needs a privileged core, and only the core: the gateway, the
 * desktop shell and the webview stay at the operator's own integrity level.
 * A non-privileged process cannot wait on, signal or reap what it elevated,
 * so the privileged side is a supervisor (`core-supervisor.ts`, the same
 * binary under `--proxy-core-supervisor`) that holds mihomo as ITS child and
 * answers through FILES in the core work dir:
 *
 *   core-supervisor.spec.json      gateway → supervisor  what to run (absolute paths)
 *   core-supervisor.heartbeat      gateway → supervisor  "I am alive, keep the core"
 *   core-supervisor.stop           gateway → supervisor  "tear the core down and exit"
 *   core-supervisor.status.json    supervisor → gateway  state + core pid
 *   core-supervisor.log            core stdout/stderr (the gateway cannot pipe them)
 *
 * Every file is bound to one session by a random `token`: a heartbeat or stop
 * flag left by a previous session can neither keep a new supervisor alive nor
 * kill one. The supervisor writes ONLY the status file and the log; the
 * `mihomo.pid` / `owner` markers stay gateway-owned, because on POSIX a
 * root-owned marker is one the non-root gateway could no longer overwrite or
 * delete.
 *
 * This module is the single place the file names, cadences and bounds are
 * declared, and it imports nothing but `node:` builtins: the gateway side
 * (sidecar, TUN controller) and the privileged role both build on it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SUPERVISOR_SPEC_FILE = 'core-supervisor.spec.json';
export const SUPERVISOR_STATUS_FILE = 'core-supervisor.status.json';
export const SUPERVISOR_HEARTBEAT_FILE = 'core-supervisor.heartbeat';
export const SUPERVISOR_STOP_FILE = 'core-supervisor.stop';
export const SUPERVISOR_CORE_LOG_FILE = 'core-supervisor.log';

/** Gateway → supervisor heartbeat cadence while a supervised core runs. */
export const SUPERVISOR_HEARTBEAT_MS = 5_000;
/** A heartbeat older than this means the gateway is gone (crash, hard kill):
 *  the supervisor tears the core down so an orphan never keeps the machine
 *  captured. A controlled restart re-adopts the session well inside it. */
export const SUPERVISOR_HEARTBEAT_STALE_MS = 30_000;
/** Supervisor poll cadence: heartbeat, stop flag, core liveness. */
export const SUPERVISOR_POLL_MS = 1_000;
/** Status file refresh cadence. */
export const SUPERVISOR_STATUS_MS = 2_000;
/** A status file older than this describes a supervisor that no longer runs. */
export const SUPERVISOR_STATUS_STALE_MS = 15_000;
/** A supervisor that consent launched but the gateway never signalled (the
 *  gateway died between consent and hand-over) gives up after this. */
export const SUPERVISOR_WAITING_TIMEOUT_MS = 120_000;

export type SupervisorState =
  | 'waiting'
  | 'running'
  | 'exited'
  | 'stopped'
  /** The stop was asked, the teardown ran, and the core is STILL ALIVE — an
   *  elevated orphan the unprivileged gateway cannot touch. The status keeps
   *  its pid so the gateway can name it; this is never a confirmation. */
  | 'stop-failed'
  /** The bytes on disk are not the spec the gateway asked to run: they do not
   *  match the digest carried on the command line. Refused before anything in
   *  the document is trusted — the file sits in a user-writable dir. */
  | 'spec-mismatch'
  | 'binary-mismatch';

export interface SupervisorSpec {
  v: 1;
  token: string;
  /** Absolute path of the core executable and the digest the gateway resolved;
   *  the supervisor refuses to run a binary that no longer matches it. */
  binary: { path: string; sha256: string };
  /** mihomo arguments, verbatim (`-d <dir> -f <config>`). */
  args: string[];
  cwd: string;
  coreLog: string;
  /** POSIX only: the account the core's fresh files are handed back to. */
  ownerUid?: number;
  ownerGid?: number;
}

export interface SupervisorStatus {
  token: string;
  state: SupervisorState;
  corePid: number | null;
  supervisorPid: number;
  /** ISO timestamp of the last write; freshness is judged against it. */
  updatedAt: string;
  exitCode?: number | null;
  detail?: string;
}

export interface SupervisorFiles {
  dir: string;
  spec: string;
  status: string;
  heartbeat: string;
  stop: string;
  coreLog: string;
}

export function supervisorFilesFor(workDir: string): SupervisorFiles {
  return {
    dir: workDir,
    spec: path.join(workDir, SUPERVISOR_SPEC_FILE),
    status: path.join(workDir, SUPERVISOR_STATUS_FILE),
    heartbeat: path.join(workDir, SUPERVISOR_HEARTBEAT_FILE),
    stop: path.join(workDir, SUPERVISOR_STOP_FILE),
    coreLog: path.join(workDir, SUPERVISOR_CORE_LOG_FILE),
  };
}

export function sha256Bytes(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function sha256File(file: string): string {
  return sha256Bytes(fs.readFileSync(file));
}

export function newSupervisorToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

function writeSmallFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows refuses to rename over an open destination; replace in place so
    // the writer never wedges on a reader holding the file.
    fs.writeFileSync(file, text, 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/* ── spec (gateway writes, supervisor reads) ─────────────────────────────── */

/**
 * The gateway writes the spec and states what it wrote: the digest is taken
 * from the exact bytes in hand — never by re-reading a file that sits in a
 * user-writable dir — so it can ride on the supervisor's command line, where
 * the role holds the bytes it reads against it.
 */
export function writeSupervisorSpec(workDir: string, spec: SupervisorSpec): { path: string; sha256: string } {
  const files = supervisorFilesFor(workDir);
  const text = JSON.stringify(spec, null, 2);
  writeSmallFile(files.spec, text);
  return { path: files.spec, sha256: sha256Bytes(Buffer.from(text, 'utf8')) };
}

export const HEX_64 = /^[0-9a-f]{64}$/;
export const TOKEN_RE = /^[0-9a-f]{32}$/;
const MAX_ARGS = 32;

function isAbsolute(file: string): boolean {
  return path.isAbsolute(file) && !file.includes('\0');
}

/**
 * Strict reader for the privileged side. Everything it runs comes from this
 * document, so a shape that is not exactly what the gateway writes is refused
 * rather than repaired: absolute paths only, bounded argument count, a
 * digest-shaped digest, a token-shaped token.
 */
export function parseSupervisorSpec(raw: unknown): SupervisorSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.v !== 1) return null;
  if (typeof rec.token !== 'string' || !TOKEN_RE.test(rec.token)) return null;
  const binary = rec.binary as Record<string, unknown> | undefined;
  if (!binary || typeof binary !== 'object') return null;
  if (typeof binary.path !== 'string' || !isAbsolute(binary.path)) return null;
  if (typeof binary.sha256 !== 'string' || !HEX_64.test(binary.sha256)) return null;
  if (!Array.isArray(rec.args) || rec.args.length === 0 || rec.args.length > MAX_ARGS) return null;
  if (!rec.args.every((a) => typeof a === 'string' && !a.includes('\0'))) return null;
  if (typeof rec.cwd !== 'string' || !isAbsolute(rec.cwd)) return null;
  if (typeof rec.coreLog !== 'string' || !isAbsolute(rec.coreLog)) return null;
  const ownerUid = rec.ownerUid;
  const ownerGid = rec.ownerGid;
  if (ownerUid !== undefined && !Number.isInteger(ownerUid)) return null;
  if (ownerGid !== undefined && !Number.isInteger(ownerGid)) return null;
  return {
    v: 1,
    token: rec.token,
    binary: { path: binary.path, sha256: binary.sha256 },
    args: rec.args as string[],
    cwd: rec.cwd,
    coreLog: rec.coreLog,
    ...(ownerUid !== undefined ? { ownerUid: ownerUid as number } : {}),
    ...(ownerGid !== undefined ? { ownerGid: ownerGid as number } : {}),
  };
}

/* ── status (supervisor writes, gateway reads) ───────────────────────────── */

const STATES: ReadonlySet<string> = new Set<SupervisorState>([
  'waiting',
  'running',
  'exited',
  'stopped',
  'stop-failed',
  'binary-mismatch',
  'spec-mismatch',
]);

function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function parseSupervisorStatus(raw: unknown): SupervisorStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.token !== 'string' || !TOKEN_RE.test(rec.token)) return null;
  if (typeof rec.state !== 'string' || !STATES.has(rec.state)) return null;
  if (rec.corePid !== null && !validPid(rec.corePid)) return null;
  if (!validPid(rec.supervisorPid)) return null;
  if (typeof rec.updatedAt !== 'string' || Number.isNaN(Date.parse(rec.updatedAt))) return null;
  return {
    token: rec.token,
    state: rec.state as SupervisorState,
    corePid: rec.corePid as number | null,
    supervisorPid: rec.supervisorPid,
    updatedAt: rec.updatedAt,
    ...(rec.exitCode === null || Number.isInteger(rec.exitCode) ? { exitCode: rec.exitCode as number | null | undefined } : {}),
    ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
  };
}

export function readSupervisorStatus(workDir: string): SupervisorStatus | null {
  try {
    return parseSupervisorStatus(JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).status, 'utf8')));
  } catch {
    return null;
  }
}

/** The one writer of the status file's shape. Production: the supervisor. */
export function writeSupervisorStatus(workDir: string, status: SupervisorStatus): void {
  writeSmallFile(supervisorFilesFor(workDir).status, JSON.stringify(status));
}

export function supervisorStatusIsFresh(status: SupervisorStatus, now = Date.now()): boolean {
  const at = Date.parse(status.updatedAt);
  return Number.isFinite(at) && now - at <= SUPERVISOR_STATUS_STALE_MS;
}

/** A status that names a live core under the given token. */
export function supervisorIsRunning(status: SupervisorStatus | null, token?: string, now = Date.now()): status is SupervisorStatus & { corePid: number } {
  return !!status
    && status.state === 'running'
    && status.corePid !== null
    && (token === undefined || status.token === token)
    && supervisorStatusIsFresh(status, now);
}

/* ── heartbeat (gateway writes, supervisor reads) ────────────────────────── */

export function touchSupervisorHeartbeat(workDir: string, token: string): void {
  writeSmallFile(supervisorFilesFor(workDir).heartbeat, JSON.stringify({ token, at: Date.now() }));
}

export function clearSupervisorHeartbeat(workDir: string): void {
  removeFile(supervisorFilesFor(workDir).heartbeat);
}

export function heartbeatIsLive(workDir: string, token: string, now = Date.now()): boolean {
  try {
    const rec = JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).heartbeat, 'utf8')) as { token?: unknown; at?: unknown };
    return rec.token === token && typeof rec.at === 'number' && now - rec.at <= SUPERVISOR_HEARTBEAT_STALE_MS;
  } catch {
    return false;
  }
}

/* ── stop flag (gateway writes, supervisor reads and clears) ─────────────── */

export function requestSupervisorStop(workDir: string, token: string): void {
  writeSmallFile(supervisorFilesFor(workDir).stop, JSON.stringify({ token, at: Date.now() }));
}

export function stopIsRequested(workDir: string, token: string): boolean {
  try {
    const rec = JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).stop, 'utf8')) as { token?: unknown };
    return rec.token === token;
  } catch {
    return false;
  }
}

export function clearSupervisorStop(workDir: string): void {
  removeFile(supervisorFilesFor(workDir).stop);
}
