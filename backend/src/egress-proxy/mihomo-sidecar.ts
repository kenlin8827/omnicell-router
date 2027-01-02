/**
 * mihomo sidecar lifecycle (ADR-0022, ADR-0065).
 *
 * The gateway owns the process it spawns: pid file + an `owner` marker
 * (`spawned` vs `supervised` vs `adopted`) live under `<env>/mihomo/`. A
 * controller that is already healthy is adopted; one this gateway spawned —
 * including an orphan left by a hard-killed previous gateway — stays BOUND to
 * the current gateway's lifetime and is killed on its exit. Every failed
 * start reaps the process it just spawned, so a refused start never leaks a
 * deaf listener into the next one. When the run policy turns the core off,
 * only a process this gateway owns is stopped — an operator's own mihomo
 * (`adopted`) is never touched.
 *
 * `supervised` is the third owner (ADR-0065): a core the PRIVILEGED proxy-core
 * supervisor (`core-supervisor.ts`) holds so that TUN capture works while this
 * gateway stays unprivileged. This process can neither wait on nor kill it —
 * `pidAlive` even reports such a core as dead, because the probe opens the
 * process with terminate rights — so liveness, stop and exit bookkeeping all
 * go through the supervisor's status file, and a heartbeat written here is
 * what keeps the core alive: a crashed gateway stops heartbeating and the
 * supervisor tears the core down (a controlled restart re-adopts the session
 * instead, without a second consent dialog). `mihomo.pid` / `owner` stay
 * gateway-written for every owner alike.
 *
 * Run policy is `proxy.mihomo.autoStart`, NOT the outbound mode. The core is an
 * independent capability: it can serve a manual-URL outbound setup (pre-warm
 * subscriptions, probe nodes) and it can be stopped while `mode: mihomo` stays
 * configured. Its mixed port is an internal hop sealed with authentication —
 * clients enter through the ingress proxy, never by dialing the core directly.
 * When `autoStart` is absent
 * the pre-split rule applies (`proxy.enabled && proxy.mode === 'mihomo'`), so
 * existing configs behave exactly as before. A missing binary is reported
 * (`binary-missing`); the download helper is opt-in and never runs at boot.
 * Subscription URLs and the controller secret are never logged.
 */
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { getEnvRootDir } from '../config/env.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { pidByPort } from '../utils/port-holder.js';
import { loadConfig, saveConfig } from '../config/index.js';
import { getRuntimeConfigRef } from '../config/runtime.js';
import {
  DEFAULT_MIHOMO_CONTROLLER_PORT,
  DEFAULT_MIHOMO_GROUP,
  DEFAULT_MIHOMO_MIXED_PORT,
} from '../config/defaults.js';
import type { ProxyConfig } from '../config/types.js';
import { restoreRetiredClashProxy } from '../ingress-proxy/global-proxy.js';
import { gatewayHasTunPrivilege, markTunCaptureActive, readTunCaptureState, tunRenderInputFor, type TunCaptureState } from '../ingress-proxy/global-tun.js';
import { liveIngressListenPorts } from '../ingress-proxy/ports.js';
import { getIngressProxyStatus } from '../ingress-proxy/status.js';
import { initProxyConfig } from '../utils/proxy.js';
import { resolveMihomoBinary } from './mihomo-binary.js';
import { loopbackFetch, loopbackPortListening } from './loopback-http.js';
import { MihomoClient } from './mihomo-client.js';
import { mihomoConfigSummary, renderMihomoConfig } from './mihomo-config.js';
import { geoAssetsPresent, mihomoConfigNeedsGeo, mihomoDnsSplitValidationError } from './mihomo-geo.js';
import { missingRuleSets } from './mihomo-rulesets.js';
import { appendMihomoCoreLog, attachMihomoCoreLog, clearMihomoCoreLogs, clearMihomoDnsLogs } from './mihomo-logs.js';
import { reapplyMihomoDnsCaptureLevel, resetMihomoDnsCaptureState } from './mihomo-dns-capture.js';
import {
  SUPERVISOR_HEARTBEAT_MS,
  clearSupervisorHeartbeat,
  clearSupervisorStop,
  newSupervisorToken,
  readSupervisorStatus,
  requestSupervisorStop,
  sha256File,
  supervisorFilesFor,
  supervisorIsRunning,
  supervisorStatusIsFresh,
  touchSupervisorHeartbeat,
  writeSupervisorSpec,
  type SupervisorStatus,
} from './core-supervisor-spec.js';
import { requestCoreElevation, type ElevationRequest, type ElevationResult, type ElevationOutcome } from './core-elevation.js';

export type MihomoSidecarCode =
  | 'disabled'
  | 'port-collision'
  | 'port-in-use'
  | 'binary-missing'
  | 'dns-country-required'
  | 'geo-missing'
  | 'ruleset-missing'
  | 'spawn-failed'
  | 'spawn-exited'
  | 'not-ready'
  | 'probe-blocked'
  | 'pid-unknown'
  | 'kill-failed'
  | 'reload-failed'
  | 'tun-failed'
  | 'elevation-declined'
  | 'elevation-unavailable'
  | 'supervisor-unavailable';

export interface MihomoChildLike {
  pid?: number;
  on?(event: string, listener: (...args: any[]) => void): void;
  unref?(): void;
  stdout?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
}

export type MihomoSpawnLike = (cmd: string, args: string[], opts: Record<string, unknown>) => MihomoChildLike;

export interface MihomoSidecarDeps {
  fetchImpl?: typeof fetch;
  spawnImpl?: MihomoSpawnLike;
  killTreeImpl?: (pid: number) => boolean;
  pidByPortImpl?: (port: number) => number | null | Promise<number | null>;
  /** Answers "does something accept TCP on this loopback port". Defaults to a
   *  raw connect (egress-proxy/loopback-http.ts); tests pin it so a not-ready
   *  assertion never depends on the machine's live listeners. */
  portProbeImpl?: (port: number) => boolean | Promise<boolean>;
  workDir?: string;
  binaryResolver?: typeof resolveMihomoBinary;
  persistSecret?: (secret: string) => void;
  /** Override the config the sidecar acts on. Tests pass this; production reads loadConfig(). */
  config?: ProxyConfig;
  /** Override the persisted TUN capture state (`null` = no TUN). Omitted reads the live marker. */
  tunState?: TunCaptureState | null;
  /** Invoked right before the core is loaded or started with `tunState` — AFTER
   *  any OS elevation consent dialog has been granted. Lets the controller
   *  persist the fail-closed ownership marker before TUN routes can go live
   *  without stranding gateway egress behind an unanswered consent dialog
   *  (ADR-0065 §7). */
  onBeforeTunActivate?: () => void;
  /** Whether the ingress proxy is listening. Omitted reads the status singleton. */
  ingressRunning?: () => boolean;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Whether THIS gateway can create the TUN device itself. The default is
   *  the memoized privilege probe (`global-tun.ts`); an unprivileged gateway
   *  starts the core through the privileged supervisor instead. Tests pin it so
   *  a spawn assertion never depends on the suite's own integrity level. */
  gatewayElevated?: () => boolean | Promise<boolean>;
  /** Asks the OS to start the privileged core supervisor (tests stub the
   *  consent dialog). The default is `core-elevation.ts`. */
  elevationImpl?: (request: ElevationRequest, workDir: string) => Promise<ElevationResult>;
  /** Poll step of the supervisor hand-over and stop waits. */
  supervisorPollMs?: number;
  /** Session tick (heartbeat + status check) for a supervised core. Tests
   *  shrink it; production runs the protocol cadence. */
  supervisorTickMs?: number;
  /** How long a stop waits for the supervisor to confirm teardown. */
  supervisorStopWaitMs?: number;
  /** Force a controller config reload even when the generated YAML bytes did not change (e.g. synced rule-set file update). */
  forceReload?: boolean;
}

export interface MihomoStatus {
  installed: boolean;
  binaryPath: string | null;
  running: boolean;
  managed: boolean;
  adopted: boolean;
  /** The live core is held by the privileged supervisor (ADR-0065), not by a
   *  child handle of this process. Implied by `managed`. */
  supervised: boolean;
  pid: number | null;
  mode: 'url' | 'mihomo';
  enabled: boolean;
  mixedPort: number;
  controllerPort: number;
  secretConfigured: boolean;
  version: string | null;
  error: string | null;
  code: MihomoSidecarCode | null;
}

export interface MihomoOpResult {
  ok: boolean;
  action: 'start' | 'adopt' | 'reload' | 'stop' | 'noop';
  reused: boolean;
  pid: number | null;
  version: string | null;
  error: string | null;
  code: MihomoSidecarCode | null;
  /** A FAILED start that positively established that no core owned by this
   *  gateway is left running: it spawned nothing, reaped its own child, or the
   *  supervisor confirmed the teardown, AND no earlier core of ours is alive.
   *  The TUN controller takes this as its disarm proof — a dead core owns no
   *  routes, so the capture marker must not outlive the failure as a
   *  fail-closed boundary over nothing. Absent whenever a core may still run. */
  coreStopped?: boolean;
}

const PROBE_TIMEOUT_MS = 1500;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 200;

let testDeps: MihomoSidecarDeps | null = null;
let queue: Promise<unknown> = Promise.resolve();
let lastError: { error: string | null; code: MihomoSidecarCode | null } = { error: null, code: null };
/** The child THIS process spawned and still owns. Only a pid in here is killed
 *  on gateway exit; an adopted (operator-owned) core has none. */
let spawnedPid: number | null = null;

/** mihomo's own words when a listener cannot take its port. */
const BIND_FAILURE_RE = /bind:|address already in use|Only one usage of each socket address/i;

export function setMihomoSidecarDepsForTests(deps: MihomoSidecarDeps | null): void {
  testDeps = deps;
  lastError = { error: null, code: null };
  spawnedPid = null;
  stopSupervisedSession();
  clearMihomoCoreLogs();
  clearMihomoDnsLogs();
  resetMihomoDnsCaptureState();
}

function merged(extra?: MihomoSidecarDeps): MihomoSidecarDeps {
  return { ...testDeps, ...extra };
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

export function mihomoWorkDir(deps?: MihomoSidecarDeps): string {
  return deps?.workDir ?? path.join(getEnvRootDir(), 'mihomo');
}

function remember(error: string | null, code: MihomoSidecarCode | null): void {
  lastError = { error, code };
}

function proxyOf(deps: MihomoSidecarDeps): ProxyConfig {
  return deps.config ?? loadConfig().proxy ?? {};
}

/**
 * Should the core be running? Two axes are involved and they are NOT the same
 * question: `proxy.mode` says where outbound traffic goes, `autoStart` says
 * whether this process should exist. Only the latter is consulted here, so the
 * core can run while outbound goes direct (and can be stopped while the mode
 * still says mihomo — the console shows that mismatch rather than "fixing" it
 * by restarting a process the operator just stopped).
 *
 * An absent `autoStart` falls back to the historical rule, which keeps every
 * existing config byte-identical in behaviour.
 */

function tunStateOf(deps: MihomoSidecarDeps): TunCaptureState | null {
  if (deps.tunState !== undefined) return deps.tunState;
  return readTunCaptureState();
}

/**
 * TUN capture may only enter the generated config while the ingress proxy is
 * actually listening: early in boot the core can run its normal config, and a
 * dead ingress must never leave the machine routed into a black hole.
 */
function includeTunFor(deps: MihomoSidecarDeps): TunCaptureState | null {
  const state = tunStateOf(deps);
  if (!state) return null;
  const running = deps.ingressRunning ? deps.ingressRunning() : getIngressProxyStatus().running;
  return running ? state : null;
}

function shouldRun(proxy: ProxyConfig, deps: MihomoSidecarDeps): boolean {
  return (proxy.mihomo?.autoStart ?? (proxy.enabled === true && proxy.mode === 'mihomo'))
    || includeTunFor(deps) != null;
}

function portsOf(proxy: ProxyConfig): { mixed: number; controller: number; group: string; secret: string } {
  const mihomo = proxy.mihomo ?? {};
  return {
    mixed: mihomo.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
    controller: mihomo.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT,
    group: mihomo.selectedGroup || DEFAULT_MIHOMO_GROUP,
    secret: (mihomo.controllerSecret || '').trim(),
  };
}

function newSecret(): string {
  return crypto.randomBytes(24).toString('hex');
}

/** Persist a generated secret through the normal config writer. Never logs it. */
export function persistMihomoSecret(secret: string): void {
  const current = loadConfig();
  const proxy = current.proxy ?? {};
  if ((proxy.mihomo?.controllerSecret || '') === secret) return;
  saveConfig({
    proxy: {
      ...proxy,
      mihomo: { ...(proxy.mihomo ?? {}), controllerSecret: secret },
    },
  });
}

function readPid(file: string): number | null {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writePid(file: string, pid: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(pid), 'utf8');
}

/** Who holds the live core: a child of this process, the privileged supervisor
 *  (ADR-0065), or the operator. */
export type MihomoCoreOwner = 'spawned' | 'supervised' | 'adopted';

function ownerOf(dir: string): MihomoCoreOwner | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'owner'), 'utf8').trim();
    return raw === 'spawned' || raw === 'supervised' || raw === 'adopted' ? raw : null;
  } catch {
    return null;
  }
}

function writeOwner(dir: string, owner: MihomoCoreOwner): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), owner, 'utf8');
}

/** Markers describe a LIVE managed process; they leave with it. */
function removeMarkers(dir: string): void {
  for (const name of ['mihomo.pid', 'owner']) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* already gone */ }
  }
}

/* ── privileged supervisor session (ADR-0065) ──────────────────────────── */

/** How long a stop request waits for the supervisor to confirm teardown. */
const SUPERVISOR_STOP_WAIT_MS = 10_000;
/** How long consent may take to produce a status file once granted. */
const SUPERVISOR_APPEAR_WAIT_MS = 15_000;
/** Core start through the supervisor: the process is already running when the
 *  status says so; this bounds the wait for that status alone. */
const SUPERVISOR_START_WAIT_MS = 20_000;
const SUPERVISOR_POLL_DEFAULT_MS = 200;

interface SupervisedSession {
  dir: string;
  token: string;
  corePid: number;
  timer: ReturnType<typeof setInterval>;
  /** How far the core log file has been fed into the console's log ring. */
  logOffset: number;
  logRemainder: string;
}

/** The session this gateway heartbeats for. Unlike `spawnedPid` it names no
 *  child of this process: the core belongs to the supervisor, and a stopped
 *  heartbeat — not a kill — is what retires it. */
let supervised: SupervisedSession | null = null;

function supervisedCoreStatus(dir: string, token?: string): (SupervisorStatus & { corePid: number }) | null {
  const status = readSupervisorStatus(dir);
  return supervisorIsRunning(status, token) ? status : null;
}

/** True while the privileged supervisor holds a live core under the work dir. */
export function supervisedCoreIsLive(extra?: MihomoSidecarDeps): boolean {
  const dir = mihomoWorkDir(extra);
  return ownerOf(dir) === 'supervised' && supervisedCoreStatus(dir) !== null;
}

function stopSupervisedSession(): void {
  if (!supervised) return;
  clearInterval(supervised.timer);
  supervised = null;
}

/** New text of the supervised core's log since the last tick, as whole lines. */
function readNewCoreLogLines(session: SupervisedSession): { lines: string[]; offset: number; remainder: string } {
  const file = supervisorFilesFor(session.dir).coreLog;
  let text = '';
  let size = 0;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      size = fs.fstatSync(fd).size;
      if (size < session.logOffset) session.logOffset = 0;
      if (size > session.logOffset) {
        const buf = Buffer.alloc(size - session.logOffset);
        fs.readSync(fd, buf, 0, buf.length, session.logOffset);
        text = session.logRemainder + buf.toString('utf8');
      } else {
        text = session.logRemainder;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { lines: [], offset: session.logOffset, remainder: session.logRemainder };
  }
  const parts = text.split('\n');
  const remainder = parts.pop() ?? '';
  return { lines: parts, offset: size, remainder };
}

/**
 * Same bookkeeping the spawned child's `exit` handler does, driven by the
 * status file instead of a process event: capture is no longer ours to vouch
 * for, markers that name THIS core leave, the DNS capture lease resets. The
 * status is null when the supervisor itself is gone, and it may name a core
 * that outlived its teardown (`stop-failed`): either way nothing is holding
 * the core for us any more. If it is still alive it is an orphan, which the
 * next start treats as the operator's — never as ours, never claimed stopped.
 */
function onSupervisedCoreGone(dir: string, token: string, corePid: number, status: SupervisorStatus | null): void {
  if (supervised?.token === token) stopSupervisedSession();
  markTunCaptureActive(false);
  resetMihomoDnsCaptureState();
  const state = status?.state ?? 'supervisor gone';
  appendMihomoCoreLog('gateway', `supervised core is no longer held by its supervisor (${state}${status?.exitCode != null ? `, code ${status.exitCode}` : ''})`);
  if (readPid(path.join(dir, 'mihomo.pid')) === corePid) removeMarkers(dir);
}

/** Last lines of the supervised core's file log — mihomo's own diagnosis of a
 *  failed TUN start, where the spawned path reads them from its pipes. */
function tailCoreLog(dir: string, maxLines = 40): string[] {
  try {
    return fs.readFileSync(supervisorFilesFor(dir).coreLog, 'utf8').split('\n').filter((line) => line.trim()).slice(-maxLines);
  } catch {
    return [];
  }
}

/** Token of the spec this gateway last wrote under the work dir, if any. */
function readSupervisorSpecToken(dir: string): string | null {
  try {
    const rec = JSON.parse(fs.readFileSync(supervisorFilesFor(dir).spec, 'utf8')) as { token?: unknown };
    return typeof rec.token === 'string' ? rec.token : null;
  } catch {
    return null;
  }
}

/**
 * Begin (or resume, after a controlled restart) heartbeating for a supervised
 * core. The heartbeat IS the gateway's liveness signal to the supervisor, so
 * it is written at once and then on the session cadence; the same tick feeds
 * the core's file log into the console's log ring and notices the core's exit.
 */
function startSupervisedSession(dir: string, token: string, corePid: number, tickMs: number = SUPERVISOR_HEARTBEAT_MS): void {
  stopSupervisedSession();
  const session: SupervisedSession = { dir, token, corePid, timer: null as unknown as ReturnType<typeof setInterval>, logOffset: 0, logRemainder: '' };
  session.timer = setInterval(() => {
    const status = readSupervisorStatus(dir);
    if (!supervisorIsRunning(status, token) || status.corePid !== corePid) {
      onSupervisedCoreGone(dir, token, corePid, status);
      return;
    }
    touchSupervisorHeartbeat(dir, token);
    const fed = readNewCoreLogLines(session);
    session.logOffset = fed.offset;
    session.logRemainder = fed.remainder;
    for (const line of fed.lines) appendMihomoCoreLog('stdout', line);
  }, tickMs);
  session.timer.unref?.();
  supervised = session;
  touchSupervisorHeartbeat(dir, token);
}

/** Liveness of a recorded core, by owner. A supervised core is alive while its
 *  supervisor says so — `pidAlive` cannot see an elevated process. */
function coreAliveFor(dir: string, owner: MihomoCoreOwner | null, pid: number): boolean {
  if (owner === 'supervised') {
    const status = supervisedCoreStatus(dir);
    return status !== null && status.corePid === pid;
  }
  return pidAlive(pid);
}

/**
 * Stop a core this gateway owns, by owner. A supervised core is asked: the
 * stop flag names its token and the supervisor confirms by leaving `running`.
 * A supervisor that no longer runs leaves an elevated orphan this process
 * cannot touch — reported, never claimed as stopped.
 */
async function stopCoreFor(deps: MihomoSidecarDeps, dir: string, owner: MihomoCoreOwner | null, pid: number): Promise<boolean> {
  if (owner !== 'supervised') return (deps.killTreeImpl ?? defaultKill)(pid);
  const status = readSupervisorStatus(dir);
  // A stop is a REQUEST only a live supervisor can confirm, by ending the
  // session with `stopped`. No status, or one gone stale, means nobody is
  // there to read the flag: whatever still answers is an elevated orphan this
  // process cannot touch — `kill-failed`, never claimed as stopped.
  if (!status || !supervisorStatusIsFresh(status)) return false;
  if (status.state === 'stopped' || status.state === 'exited') return true;
  requestSupervisorStop(dir, status.token);
  stopSupervisedSession();
  const step = deps.supervisorPollMs ?? SUPERVISOR_POLL_DEFAULT_MS;
  const deadline = Date.now() + (deps.supervisorStopWaitMs ?? SUPERVISOR_STOP_WAIT_MS);
  while (Date.now() < deadline) {
    const now = readSupervisorStatus(dir);
    // Confirmed only by the supervisor's own terminal verdict under the token
    // the request named; a status merely going quiet is not a confirmation.
    if (now?.token === status.token && (now.state === 'stopped' || now.state === 'exited')) return true;
    if (now?.token === status.token && now.state === 'stop-failed') return false;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

async function waitFor<T>(probe: () => T | null, timeoutMs: number, stepMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== null) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function gatewayIsElevated(deps: MihomoSidecarDeps): Promise<boolean> {
  return deps.gatewayElevated ? deps.gatewayElevated() : gatewayHasTunPrivilege();
}

/**
 * Ask the OS to start the privileged supervisor, PAUSED: it writes a
 * `waiting` status and touches nothing until this gateway heartbeats. The
 * operator's consent therefore changes nothing by itself — a declined dialog
 * leaves the running core exactly as it was. The token ties the session to
 * this gateway: heartbeats, stop flags and status reads under any other token
 * belong to someone else and are ignored.
 */
async function launchPausedSupervisor(
  deps: MihomoSidecarDeps,
  dir: string,
  binaryPath: string,
): Promise<{ outcome: ElevationOutcome; detail: string; token: string | null }> {
  const files = supervisorFilesFor(dir);
  const token = newSupervisorToken();
  let digest: string;
  try {
    digest = sha256File(binaryPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unreadable';
    return { outcome: 'unavailable', detail: `the core binary could not be read (${message})`, token: null };
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const gid = typeof process.getgid === 'function' ? process.getgid() : undefined;
  // The spec sits in a user-writable dir for as long as the consent dialog is
  // up, so the role must be able to tell the bytes THIS gateway wrote from a
  // rewrite: the digest is taken from the string in hand and rides on the
  // command line, the one input that crosses the consent boundary.
  const spec = writeSupervisorSpec(dir, {
    v: 1,
    token,
    binary: { path: binaryPath, sha256: digest },
    args: ['-d', dir, '-f', path.join(dir, 'config.yaml')],
    cwd: dir,
    coreLog: files.coreLog,
    ...(uid !== undefined ? { ownerUid: uid } : {}),
    ...(gid !== undefined ? { ownerGid: gid } : {}),
  });
  clearSupervisorStop(dir);
  clearSupervisorHeartbeat(dir);
  const request = await elevationRequestFor(spec.path, spec.sha256, files.coreLog);
  if (!request) return { outcome: 'unavailable', detail: 'this build cannot relaunch itself', token: null };
  const result = deps.elevationImpl
    ? await deps.elevationImpl(request, dir)
    : await requestCoreElevation(request, {
        statusAppeared: () => {
          const status = readSupervisorStatus(dir);
          return status !== null && status.token === token;
        },
      });
  return { outcome: result.outcome, detail: result.detail, token };
}

/** This binary as the elevated side must start it. Imported lazily: the
 *  runtime resolver lives in the CLI graph, which this module never needs otherwise.
 *  `process.execPath` is absolute in both shapes (the compiled sidecar, or bun
 *  in a dev tree); a bare `bun` would depend on the elevated PATH. The working
 *  directory is pinned for the same reason — an elevated launch starts
 *  elsewhere (System32 on Windows), and nothing may depend on that. */
async function elevationRequestFor(specPath: string, specSha256: string, logPath: string): Promise<ElevationRequest | null> {
  try {
    const { resolveRuntimeBinary } = await import('../cli/daemon.js');
    const { args } = resolveRuntimeBinary();
    const cwd = args.length > 0 ? path.dirname(args[args.length - 1]) : path.dirname(process.execPath);
    return { runtime: { bin: process.execPath, args, cwd }, specPath, specSha256, logPath };
  } catch {
    return null;
  }
}

async function probe(fetchImpl: typeof fetch, port: number, secret: string): Promise<{ ok: boolean; version: string | null }> {
  if (!secret) return { ok: false, version: null };
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/version`, {
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, version: null };
    let version: string | null = null;
    try {
      const body = await res.json() as { version?: unknown };
      if (typeof body?.version === 'string' && body.version.trim()) version = body.version;
    } catch {
      version = null;
    }
    return { ok: true, version };
  } catch {
    return { ok: false, version: null };
  }
}

function writeGeneratedConfig(
  dir: string,
  proxy: ProxyConfig,
  secret: string,
  tun: TunCaptureState | null,
): { yamlPath: string; summary: string; changed: boolean } {
  const { mixed, controller, group } = portsOf(proxy);
  let tunExtra: {
    ingressPort: number;
    socksPort: number;
    udpForward: 'reject' | 'proxy' | 'direct';
    upstreamUrls?: string[];
  } | undefined;
  if (tun) {
    const fp = getRuntimeConfigRef()?.ingressProxy ?? loadConfig().ingressProxy;
    const livePorts = liveIngressListenPorts(fp);
    const endpoints = proxy.endpoints ?? [];
    const primary = endpoints.find(endpoint => endpoint.primary) ?? endpoints[0];
    const upstreamUrls = proxy.enabled === true && proxy.mode !== 'mihomo'
      ? (endpoints.length ? [primary.url, ...endpoints.map(endpoint => endpoint.url)] : [proxy.url ?? ''])
        .map(url => url.trim()).filter(Boolean)
      : [];
    tunExtra = {
      ingressPort: livePorts.port,
      socksPort: livePorts.socksPort,
      udpForward: fp?.forward?.udp ?? 'reject',
      ...(upstreamUrls.length ? { upstreamUrls } : {}),
    };
  }
  const rendered = renderMihomoConfig({
    mixedPort: mixed,
    controllerPort: controller,
    secret,
    group,
    routingMode: proxy.mihomo?.routingMode,
    groupType: proxy.mihomo?.groupType,
    groupStrategy: proxy.mihomo?.groupStrategy,
    mainGroupGroups: proxy.mihomo?.mainGroupGroups,
    groupInterval: proxy.mihomo?.groupInterval,
    groupTolerance: proxy.mihomo?.groupTolerance,
    testUrl: proxy.mihomo?.testUrl,
    dns: proxy.mihomo?.dns,
    rules: proxy.mihomo?.rules ?? [],
    matchTarget: proxy.mihomo?.matchTarget,
    ruleProviders: proxy.mihomo?.ruleProviders ?? [],
    subscriptions: proxy.mihomo?.subscriptions ?? [],
    manualNodes: proxy.mihomo?.manualNodes ?? [],
    groups: proxy.mihomo?.groups ?? [],
    // Mihomo-mode model-split routes steer a model to a proxy group via a derived
    // IN-USER rule (ADR-0022 amendment 2026-12-28). URL-mode routes never reach
    // this file — manual endpoints stay in the gateway config domain.
    ...(proxy.mode === 'mihomo'
      ? { routeGroups: [...new Set([
          ...(proxy.modelRules ?? []),
          ...(proxy.hostRules ?? []),
        ].filter(rule => rule.egress === 'proxy').map(rule => rule.endpoint).filter((endpoint): endpoint is string => !!endpoint))] }
      : {}),
    ...(tun && tunExtra ? { tun: { ...tunRenderInputFor(tun), ...tunExtra } } : {}),
  });
  fs.mkdirSync(path.join(dir, 'providers'), { recursive: true });
  const yamlPath = path.join(dir, 'config.yaml');
  const next = rendered.yaml;
  let changed = true;
  try {
    changed = fs.readFileSync(yamlPath, 'utf8') !== next;
  } catch {
    changed = true;
  }
  if (changed) {
    // Atomic: the file carries the controller secret and subscription URLs, and
    // mihomo parses it on reload — a torn write would fail the whole config.
    const tmp = `${yamlPath}.tmp`;
    fs.writeFileSync(tmp, next, 'utf8');
    renameWithRetry(tmp, yamlPath);
  }
  return { yamlPath, summary: mihomoConfigSummary(rendered, { mixedPort: mixed, controllerPort: controller }), changed };
}

function ensureSecret(proxy: ProxyConfig, deps: MihomoSidecarDeps): string {
  const existing = (proxy.mihomo?.controllerSecret || '').trim();
  if (existing) return existing;
  const secret = newSecret();
  proxy.mihomo = { ...(proxy.mihomo ?? {}), controllerSecret: secret };
  try {
    (deps.persistSecret ?? persistMihomoSecret)(secret);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'persist failed';
    console.warn(`[Mihomo] could not persist controller secret (${message})`);
  }
  return secret;
}

function clientFor(port: number, secret: string, fetchImpl: typeof fetch): MihomoClient {
  return new MihomoClient({ port, secret, fetchImpl, timeoutMs: 8000 });
}

/** How long a remembered selection is retried after the core comes up. A
 *  provider-backed node only exists once mihomo has fetched the subscription,
 *  which routinely finishes AFTER the controller answers /version; without the
 *  retry a restart silently leaves the group on its first member until the
 *  operator picks again. */
const SELECTION_WAIT_MS = 30_000;
const SELECTION_POLL_MS = 500;

/** One attempt: select the remembered node only when the group actually lists
 *  it. Returns false while the provider snapshot is still loading. */
async function trySelect(client: MihomoClient, group: string, node: string): Promise<boolean> {
  try {
    const snapshot = await client.proxies();
    if (!snapshot.proxies[group]?.all?.includes(node)) return false;
    await client.select(group, node);
    console.log(`[Mihomo] selected "${node}" in group "${group}"`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-apply the operator's remembered node under every MANUAL group (the main
 * group and each custom `select` group). The first attempt is awaited so an
 * already-loaded group switches immediately (startup goes through the saved
 * node, no operator action); a provider that is still downloading is retried
 * in the BACKGROUND, because blocking boot on a slow subscription buys
 * nothing. Never throws: a missing node just leaves the core's default in
 * place.
 *
 * `url-test` / `fallback` are skipped on purpose: their choice belongs to the
 * core, and `PUT /proxies/{group}` is `URLTest.Set` — a PIN. A pinned node wins
 * inside mihomo's `URLTest.fast()` for as long as it stays alive, so restoring
 * the remembered pick would silently freeze auto-switching until the pinned
 * node died.
 */
async function applySelection(proxy: ProxyConfig, port: number, secret: string, fetchImpl: typeof fetch): Promise<void> {
  const mihomo = proxy.mihomo ?? {};
  const selectGroups: string[] = [];
  if ((mihomo.groupType ?? 'select') === 'select') {
    selectGroups.push(mihomo.selectedGroup || DEFAULT_MIHOMO_GROUP);
  }
  for (const custom of mihomo.groups ?? []) {
    if ((custom.type ?? 'select') === 'select') selectGroups.push(custom.name);
  }
  const remembered = mihomo.selectedNodes ?? {};
  const wanted = selectGroups
    .map((group) => ({ group, node: remembered[group] }))
    .filter((entry): entry is { group: string; node: string } => Boolean(entry.group && entry.node));
  if (wanted.length === 0) return;
  const client = clientFor(port, secret, fetchImpl);
  const pending: { group: string; node: string }[] = [];
  for (const entry of wanted) {
    if (!(await trySelect(client, entry.group, entry.node))) pending.push(entry);
  }
  if (pending.length === 0) return;
  void (async () => {
    const deadline = Date.now() + SELECTION_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SELECTION_POLL_MS));
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (await trySelect(client, pending[i].group, pending[i].node)) pending.splice(i, 1);
      }
      if (pending.length === 0) return;
    }
    for (const entry of pending) {
      console.warn(`[Mihomo] remembered node "${entry.node}" is not in group "${entry.group}"; leaving the core default`);
    }
  })();
}

function defaultSpawn(cmd: string, args: string[], opts: Record<string, unknown>): MihomoChildLike {
  return spawn(cmd, args, opts as never);
}

function defaultKill(pid: number): boolean {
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

function fail(code: MihomoSidecarCode, error: string, extra: Pick<MihomoOpResult, 'coreStopped'> = {}): MihomoOpResult {
  remember(error, code);
  // Only a positive statement rides along; an absent field means "unknown".
  return {
    ok: false,
    action: 'noop',
    reused: false,
    pid: null,
    version: null,
    error,
    code,
    ...(extra.coreStopped === true ? { coreStopped: true } : {}),
  };
}

async function cleanupRetiredClashProxy(deps: MihomoSidecarDeps): Promise<void> {
  // Tests inject their own config and never own a real OS proxy snapshot.
  if (deps.config) return;
  try {
    await restoreRetiredClashProxy();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'restore failed';
    console.warn(`[Mihomo] could not restore a retired OS proxy pointer (${message})`);
  }
}

const TUN_ACTIVATE_WAIT_MS = 2500;
const TUN_ACTIVATE_POLL_MS = 100;

async function waitForTunEnabled(client: MihomoClient, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      if ((await client.tunEnabled()) === true) return true;
    } catch {
      /* controller may be applying the reload */
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, TUN_ACTIVATE_POLL_MS));
  }
}

/** Safe TUN failure line from captured core output (no secret, no URL). */
function capturedTunFailure(lines: string[], secret: string): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!/tun/i.test(line) || !/error|fail|denied|permission|not permitted|listen/i.test(line)) continue;
    let safe = line.trim().replace(/https?:\/\/\S+/gi, '[url]');
    if (secret) safe = safe.split(secret).join('[redacted]');
    if (safe.length > 240) safe = `${safe.slice(0, 237)}...`;
    return `the proxy core could not start TUN capture (${safe})`;
  }
  return null;
}

async function startUnlocked(deps: MihomoSidecarDeps): Promise<MihomoOpResult> {
  const proxy = proxyOf(deps);
  const tunState = includeTunFor(deps);
  if (!shouldRun(proxy, deps)) {
    // Diagnostic only: the console renders this code ('disabled') through its own
    // i18n table, so this English text is a log/debug fallback, never the toast.
    // Reaching it means `autoStart` is false — the start route flips that flag
    // before calling in, so a direct caller is the only way here.
    return fail('disabled', 'the proxy core is marked stopped (proxy.mihomo.autoStart is false)');
  }
  const { mixed, controller } = portsOf(proxy);
  const dir = mihomoWorkDir(deps);
  const pidFile = path.join(dir, 'mihomo.pid');
  /** No core owned by this gateway is alive right now: the markers name none,
   *  or name one whose process is gone. Evaluated at the failure, so it sees
   *  the reap that failure performed. */
  const noOwnedCoreAlive = (): boolean => {
    const recorded = readPid(pidFile);
    return recorded == null || !coreAliveFor(dir, ownerOf(dir), recorded);
  };
  /** A failed start. `ownStopped` says whether THIS attempt left nothing
   *  running (it spawned nothing, or reaped / stopped what it did); the TUN
   *  controller may take the result as its disarm proof only when no earlier
   *  core of ours is alive either. */
  const startFail = (code: MihomoSidecarCode, error: string, ownStopped = true): MihomoOpResult =>
    fail(code, error, { coreStopped: ownStopped && noOwnedCoreAlive() });
  if (mixed === controller) return startFail('port-collision', 'proxy core mixedPort and controllerPort must differ');
  if (tunState) {
    // Do NOT disarm the bypass here. During a reload the old core may still
    // own the OS routes; a raw fallback in that window is precisely the loop
    // this listener exists to prevent. The marker keeps dials on the sealed
    // listener until the core is confirmed stopped / TUN is confirmed off.
    const fp = getRuntimeConfigRef()?.ingressProxy ?? loadConfig().ingressProxy;
    const livePorts = liveIngressListenPorts(fp);
    // The SOCKS5 outlet is always rendered for TUN (raw non-80/443 TCP needs it
    // even when UDP is rejected), so its port always participates in the
    // collision check — not only when UDP forwarding is on.
    const ports = [
      mixed,
      controller,
      livePorts.port,
      tunState.directPort,
      ...(tunState.upstreamPort !== undefined ? [tunState.upstreamPort] : []),
      livePorts.socksPort,
    ];
    if (new Set(ports).size !== ports.length) {
      return startFail('tun-failed', 'proxy core TUN capture ports must differ from the mixed and controller ports');
    }
  }
  const secret = ensureSecret(proxy, deps);
  // The mixed-port credential derives from the controller secret; refresh the
  // runtime snapshot now, before the first egress dial or ingress tunnel lands.
  initProxyConfig(proxy);
  await cleanupRetiredClashProxy(deps);
  // GEOIP / GEOSITE rules or CN DNS split directives require the downloaded geo
  // databases before mihomo parses the config, and RULE-SET rows require their
  // offline-managed local files. Refuse BEFORE writing config.yaml so a failed
  // pre-flight never leaves an un-loadable file on disk that later makes
  // `written.changed` report false and skip reload once assets arrive.
  const dnsError = mihomoDnsSplitValidationError(proxy.mihomo?.dns);
  if (dnsError) {
    return startFail('dns-country-required', dnsError);
  }
  if (mihomoConfigNeedsGeo(proxy.mihomo) && !geoAssetsPresent(dir)) {
    return startFail('geo-missing', 'GEOIP/GEOSITE rules or geo-based DNS split need the geo databases — download them in the proxy core panel first');
  }
  const missingSets = missingRuleSets(dir, proxy.mihomo?.ruleProviders, proxy.mihomo?.rules);
  if (missingSets.length > 0) {
    return startFail('ruleset-missing', `RULE-SET rules need local rule-set files (${missingSets.join(', ')}) — download them in the proxy core panel first`);
  }
  let written: { yamlPath: string; summary: string; changed: boolean };
  try {
    written = writeGeneratedConfig(dir, proxy, secret, tunState);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'config write failed';
    if (tunState) return startFail('tun-failed', `could not write the proxy core config for TUN capture (${message})`);
    return startFail('spawn-failed', `could not write the proxy core config (${message})`);
  }
  const fetchImpl = deps.fetchImpl ?? loopbackFetch;
  const health = await probe(fetchImpl, controller, secret);
  if (health.ok) {
    const liveSupervised = supervisedCoreStatus(dir);
    if (tunState && ownerOf(dir) !== 'spawned' && !liveSupervised) {
      // TUN routes the whole machine into the ingress proxy, so the core that
      // owns it must die with the gateway. Reloading TUN into an operator's
      // core would leave the machine captured after this process exits.
      return fail('tun-failed', 'TUN capture requires an OCR-owned proxy core; the running core belongs to another process');
    }
    const client = clientFor(controller, secret, fetchImpl);
    let reloaded = false;
    if (written.changed || deps.forceReload) {
      if (tunState) deps.onBeforeTunActivate?.();
      try {
        await client.reloadConfig(written.yamlPath);
        reloaded = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'reload failed';
        return fail('reload-failed', `proxy core config reload failed (${message})`);
      }
    }
    if (tunState) {
      let enabled = await waitForTunEnabled(client, reloaded ? TUN_ACTIVATE_WAIT_MS : 300);
      if (!enabled && !reloaded) {
        // A healthy core whose runtime still has TUN off (e.g. config file
        // already matched but capture was disarmed) gets one explicit reload.
        deps.onBeforeTunActivate?.();
        try {
          await client.reloadConfig(written.yamlPath);
          reloaded = true;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'reload failed';
          return fail('reload-failed', `proxy core config reload failed (${message})`);
        }
        enabled = await waitForTunEnabled(client, TUN_ACTIVATE_WAIT_MS);
      }
      if (!enabled) {
        return fail(
          'tun-failed',
          'the proxy core did not enable TUN capture (run with administrator/root privileges and check the TUN device)',
        );
      }
      deps.onBeforeTunActivate?.();
    }
    // A reload re-reads `log-level: warning` from the generated config; keep an
    // active DNS capture session alive across a settings save.
    if (reloaded) await reapplyMihomoDnsCaptureLevel(client);
    const recorded = readPid(pidFile);
    const owner = ownerOf(dir);
    if (liveSupervised && (owner === 'supervised' || !owner)) {
      // A controlled restart lands here: the supervisor and its core outlived
      // the previous gateway inside the heartbeat window. Adopt the session —
      // resume the heartbeat, never a second consent dialog.
      if (recorded !== liveSupervised.corePid) writePid(pidFile, liveSupervised.corePid);
      if (owner !== 'supervised') writeOwner(dir, 'supervised');
      startSupervisedSession(dir, liveSupervised.token, liveSupervised.corePid, deps.supervisorTickMs);
    } else if (!owner) writeOwner(dir, 'adopted');
    else if (owner === 'spawned') {
      // An orphan this gateway shape spawned (a previous gateway was hard-killed)
      // is taken over: from here it is ours to kill on exit. Markers naming a
      // DEAD pid are stale — the live core is not the recorded one, so it is an
      // operator's core and the marker must say so.
      if (recorded != null && pidAlive(recorded)) spawnedPid = recorded;
      else writeOwner(dir, 'adopted');
    } else if (owner === 'supervised') {
      // The supervisor is gone; whatever still answers the controller is an
      // elevated orphan this process cannot stop. It is the operator's now.
      writeOwner(dir, 'adopted');
    }
    await applySelection(proxy, controller, secret, fetchImpl);
    if (tunState) markTunCaptureActive(true);
    remember(null, null);
    console.log(`[Mihomo] ${reloaded ? 'reloaded' : 'adopted'} ${written.summary}`);
    return {
      ok: true,
      action: reloaded ? 'reload' : 'adopt',
      reused: true,
      pid: recorded != null && coreAliveFor(dir, ownerOf(dir), recorded) ? recorded : null,
      version: health.version,
      error: null,
      code: null,
    };
  }

  // A pid file outlives its process on purpose, but a recorded process that
  // holds NEITHER port failed to bind: it answers nothing while making every
  // later start collide. Reap it instead of stacking another listener on top —
  // but only an orphan this gateway shape spawned. An operator's own core
  // (`adopted`) is never killed, even when it looks deaf.
  const recorded = readPid(pidFile);
  if (ownerOf(dir) === 'spawned' && recorded != null && pidAlive(recorded)) {
    const pidOfPort = deps.pidByPortImpl ?? pidByPort;
    const holdsPort = (await pidOfPort(mixed)) === recorded || (await pidOfPort(controller)) === recorded;
    if (!holdsPort) {
      // Markers leave only with a core that is really gone: a failed kill
      // leaves a live process the next start must still find.
      if ((deps.killTreeImpl ?? defaultKill)(recorded)) {
        if (spawnedPid === recorded) spawnedPid = null;
        removeMarkers(dir);
        appendMihomoCoreLog('gateway', `reaped unresponsive core (pid ${recorded})`);
      }
    }
  }

  const resolved = (deps.binaryResolver ?? resolveMihomoBinary)(proxy.mihomo?.binaryPath);
  if (!resolved.path) return startFail('binary-missing', 'Proxy core binary not found — install it or set proxy.mihomo.binaryPath');
  if (tunState && !(await gatewayIsElevated(deps))) {
    // TUN needs a privilege this process does not have: the core is started by
    // the privileged supervisor instead of as our child (ADR-0065).
    return startSupervisedUnlocked(deps, dir, resolved.path, written, startFail);
  }
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const spawnState = { error: null as Error | null, exitCode: null as number | null };
  if (tunState) deps.onBeforeTunActivate?.();
  let child: MihomoChildLike;
  try {
    child = spawnImpl(resolved.path, ['-d', dir, '-f', written.yamlPath], {
      cwd: dir,
      detached: false,
      // Piped so the core's own output can be captured (the Logs section);
      // both pipes are drained immediately below, so a chatty core never
      // blocks on a full pipe buffer.
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'spawn failed';
    return startFail('spawn-failed', `failed to spawn the proxy core (${message})`);
  }
  const captured: string[] = [];
  attachMihomoCoreLog(child, (line) => {
    captured.push(line);
    if (captured.length > 40) captured.shift();
  });
  resetMihomoDnsCaptureState();
  const childPid = child.pid ?? null;
  /** Kill this attempt's child. Resolves true once nothing it spawned is left
   *  running — nothing was, the exit / error event landed, or the kill
   *  succeeded; false when a live process remains and its markers must stay. */
  const reap = (): boolean => {
    if (childPid == null) return true;
    const killed = (deps.killTreeImpl ?? defaultKill)(childPid);
    const gone = spawnState.exitCode !== null || spawnState.error !== null || killed;
    if (!gone) return false;
    if (childPid === spawnedPid) spawnedPid = null;
    // Only markers that name THIS child leave with it — a pre-existing core's
    // markers are not ours to delete.
    if (readPid(pidFile) === childPid) removeMarkers(dir);
    return true;
  };
  /** mihomo's bind refusal is the useful diagnosis whenever the core dies. */
  const bindFailure = (): { code: MihomoSidecarCode; error: string } | null => {
    const bind = captured.find((line) => BIND_FAILURE_RE.test(line));
    if (!bind) return null;
    const port = /:(\d{2,5})\b/.exec(bind)?.[1] ?? null;
    return {
      code: 'port-in-use',
      error: `the proxy core could not bind ${port ? `127.0.0.1:${port}` : 'its ports'} — another program is holding it`,
    };
  };
  child.on?.('error', (err: Error) => {
    spawnState.error = err;
    appendMihomoCoreLog('gateway', `spawn error: ${err.message}`);
  });
  child.on?.('exit', (code: number | null) => {
    spawnState.exitCode = code;
    if (tunState) markTunCaptureActive(false);
    resetMihomoDnsCaptureState();
    appendMihomoCoreLog('gateway', `core process exited (code ${code ?? 'null'})`);
    // Markers describe a live managed process; a core that exited on its own
    // leaves nothing to manage (the log line above is the evidence).
    if (child.pid != null && readPid(pidFile) === child.pid) {
      removeMarkers(dir);
      if (spawnedPid === child.pid) spawnedPid = null;
    }
  });
  child.unref?.();
  if (child.pid) {
    writePid(pidFile, child.pid);
    writeOwner(dir, 'spawned');
    spawnedPid = child.pid;
    appendMihomoCoreLog('gateway', `core process started (pid ${child.pid})`);
  }

  const readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const portProbe = deps.portProbeImpl ?? loopbackPortListening;
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (spawnState.error) {
      const code = (spawnState.error as NodeJS.ErrnoException).code;
      const gone = reap();
      const bind = bindFailure();
      return startFail(
        bind?.code ?? 'spawn-exited',
        bind?.error ?? `the proxy core exited immediately (${spawnState.error.message}${code ? ` [${code}]` : ''})`,
        gone,
      );
    }
    if (spawnState.exitCode !== null) {
      const gone = reap();
      const bind = bindFailure();
      return startFail(
        bind?.code ?? 'spawn-exited',
        bind?.error ?? `the proxy core exited immediately (code ${spawnState.exitCode})`,
        gone,
      );
    }
    const again = await probe(fetchImpl, controller, secret);
    if (again.ok) {
      // "Ready" is not "OURS": the probe dials a loopback port, and ANY
      // listener that answers /version with the controller secret satisfies
      // it — a second OCR instance sharing the secret (or any core already
      // on the port) answers while OUR child is still dying of its bind
      // refusal, and the start used to report success for a core that never
      // bound. The boot path already demands the recorded pid hold the port;
      // the spawn path applies the same identity rule. A null lookup is
      // tolerated (the tool is best-effort), a resolvable FOREIGN holder
      // fails the start as port-in-use.
      const holder = await (deps.pidByPortImpl ?? pidByPort)(controller);
      if (holder != null && holder !== childPid) {
        const gone = reap();
        const bind = bindFailure();
        return startFail(
          bind?.code ?? 'port-in-use',
          bind?.error
            ?? `the controller port 127.0.0.1:${controller} is answered by another process (pid ${holder}) — the spawned core (pid ${childPid ?? 'unknown'}) never took its port`,
          gone,
        );
      }
      if (tunState) {
        const enabled = await waitForTunEnabled(clientFor(controller, secret, fetchImpl), TUN_ACTIVATE_WAIT_MS);
        if (!enabled) {
          const detail = capturedTunFailure(captured, secret);
          const gone = reap();
          return startFail(
            'tun-failed',
            detail ?? 'the proxy core did not enable TUN capture (run with administrator/root privileges and check the TUN device)',
            gone,
          );
        }
      }
      await applySelection(proxy, controller, secret, fetchImpl);
      if (tunState) markTunCaptureActive(true);
      remember(null, null);
      console.log(`[Mihomo] started ${written.summary}${child.pid ? ` pid=${child.pid}` : ''}`);
      return { ok: true, action: 'start', reused: false, pid: child.pid ?? null, version: again.version, error: null, code: null };
    }
    if (Date.now() >= deadline) {
      // The core's own words decide the code: a listener that could not take
      // its port is a configuration/ownership conflict, not a slow start.
      const gone = reap();
      const bind = bindFailure();
      if (bind) return startFail(bind.code, bind.error, gone);
      // A child that never exited AND holds its controller port is a healthy
      // listener the probe could not see — the gateway's own dial is broken,
      // not the core. Bun honours HTTP_PROXY/HTTPS_PROXY for loopback targets
      // (verified on 1.3.14, no default exemption), and an ingress saturating
      // behind its clients starves that probe, so the failure names the
      // interceptor instead of reporting a bare timeout.
      if (childPid != null && (await portProbe(controller))) {
        return startFail(
          'probe-blocked',
          `the proxy core (pid ${childPid}) is listening on 127.0.0.1:${controller} but this gateway's readiness probe could not reach it — loopback HTTP is being intercepted (machine HTTP_PROXY/HTTPS_PROXY without a NO_PROXY loopback exemption, or a saturated ingress proxy)`,
          gone,
        );
      }
      return startFail('not-ready', `the proxy core did not become ready within ${Math.round(readyTimeoutMs / 1000)}s`, gone);
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

/**
 * Start the TUN-capable core through the privileged supervisor (ADR-0065),
 * for a gateway that holds no privilege of its own. The consent dialog has
 * either just been answered (`restartMihomoSidecar` asks BEFORE stopping the
 * unprivileged core, so a declined dialog costs nothing) or is asked here.
 * The heartbeat is the hand-over; from then on readiness, port identity and
 * TUN confirmation are the same proofs the spawned path demands, with the
 * supervisor's reported pid standing in for a child handle.
 */
async function startSupervisedUnlocked(
  deps: MihomoSidecarDeps,
  dir: string,
  binaryPath: string,
  written: { yamlPath: string; summary: string },
  startFail: (code: MihomoSidecarCode, error: string, ownStopped?: boolean) => MihomoOpResult,
): Promise<MihomoOpResult> {
  const proxy = proxyOf(deps);
  const { controller, secret } = portsOf(proxy);
  const fetchImpl = deps.fetchImpl ?? loopbackFetch;
  const step = deps.supervisorPollMs ?? SUPERVISOR_POLL_DEFAULT_MS;
  const pidFile = path.join(dir, 'mihomo.pid');
  /** A supervisor verdict that names its core as gone — its own exit, or a
   *  teardown the supervisor confirmed. The only states that mean "stopped". */
  const terminal = (status: SupervisorStatus | null): boolean => status?.state === 'exited' || status?.state === 'stopped';
  const launchFailed = (outcome: ElevationOutcome, detail: string): MihomoOpResult => startFail(
    outcome === 'declined' ? 'elevation-declined' : 'elevation-unavailable',
    outcome === 'declined'
      ? 'administrator authorization was declined; the proxy core was left as it was'
      : `administrator authorization could not be requested (${detail || 'no interactive session'})`,
  );
  const statusWithToken = (token: string): SupervisorStatus | null => {
    const status = readSupervisorStatus(dir);
    return status && status.token === token ? status : null;
  };

  // 1. Reuse a supervisor this gateway's consent already paused under the work
  //    dir; anything else (a foreign token, a stale file) is asked for afresh.
  const pausedToken = readSupervisorSpecToken(dir);
  let status = pausedToken ? statusWithToken(pausedToken) : null;
  let token: string;
  if (status && supervisorStatusIsFresh(status) && (status.state === 'waiting' || status.state === 'running')) {
    token = status.token;
  } else {
    const launched = await launchPausedSupervisor(deps, dir, binaryPath);
    if (launched.outcome !== 'granted' || launched.token === null) return launchFailed(launched.outcome, launched.detail);
    token = launched.token;
    status = await waitFor(() => statusWithToken(token), SUPERVISOR_APPEAR_WAIT_MS, step);
    if (!status) return startFail('supervisor-unavailable', 'the privileged proxy-core supervisor did not start');
    // The role refuses, before anything runs, a core binary that no longer
    // matches the resolved digest, and a spec that is not the one this gateway
    // wrote (its digest rides on the command line, across the consent).
    if (status.state === 'binary-mismatch' || status.state === 'spec-mismatch') {
      return startFail('supervisor-unavailable', status.detail ?? 'the privileged proxy-core supervisor refused what it was asked to run');
    }
  }

  // 2. Hand-over: persist the fail-closed ownership marker now that consent is
  //    granted and the paused supervisor verified the spec, then touch the
  //    heartbeat so the supervisor starts the core with the marker already live.
  deps.onBeforeTunActivate?.();
  touchSupervisorHeartbeat(dir, token);
  const running = await waitFor(() => supervisedCoreStatus(dir, token), SUPERVISOR_START_WAIT_MS, step);
  if (!running) {
    const last = statusWithToken(token);
    requestSupervisorStop(dir, token);
    // Only the supervisor's own terminal verdict proves nothing is left
    // running; a wedged or vanished one may still hold a core.
    return startFail(
      'supervisor-unavailable',
      `the privileged proxy-core supervisor did not start the core (${last?.detail ?? last?.state ?? 'no status'})`,
      terminal(last),
    );
  }
  const corePid = running.corePid;
  resetMihomoDnsCaptureState();
  startSupervisedSession(dir, token, corePid, deps.supervisorTickMs);

  // 3. Readiness, identity and TUN confirmation.
  const readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const portProbe = deps.portProbeImpl ?? loopbackPortListening;
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    const current = statusWithToken(token);
    if (!current || !supervisorStatusIsFresh(current) || terminal(current)) {
      onSupervisedCoreGone(dir, token, corePid, current ?? null);
      // A stale or missing status means the supervisor is gone and its core is
      // an orphan this process cannot see — never a confirmation.
      return startFail(
        'spawn-exited',
        `the proxy core exited before it was ready (${current?.detail ?? current?.state ?? 'the supervisor is gone'})`,
        terminal(current),
      );
    }
    const again = await probe(fetchImpl, controller, secret);
    if (again.ok) {
      // "Ready" is not "OURS" (same rule as the spawn path): a foreign holder
      // of the controller port means the supervised core never bound.
      const holder = await (deps.pidByPortImpl ?? pidByPort)(controller);
      if (holder != null && holder !== corePid) {
        const stopped = await stopCoreFor(deps, dir, 'supervised', corePid);
        return startFail(
          'port-in-use',
          `the controller port 127.0.0.1:${controller} is answered by another process (pid ${holder}) — the supervised core (pid ${corePid}) never took its port`,
          stopped,
        );
      }
      const enabled = await waitForTunEnabled(clientFor(controller, secret, fetchImpl), TUN_ACTIVATE_WAIT_MS);
      if (!enabled) {
        const detail = capturedTunFailure(tailCoreLog(dir), secret);
        const stopped = await stopCoreFor(deps, dir, 'supervised', corePid);
        if (stopped) removeMarkers(dir);
        return startFail('tun-failed', detail ?? 'the proxy core did not enable TUN capture (check the TUN device)', stopped);
      }
      await applySelection(proxy, controller, secret, fetchImpl);
      markTunCaptureActive(true);
      writePid(pidFile, corePid);
      writeOwner(dir, 'supervised');
      remember(null, null);
      console.log(`[Mihomo] started supervised ${written.summary} pid=${corePid}`);
      return { ok: true, action: 'start', reused: false, pid: corePid, version: again.version, error: null, code: null };
    }
    if (Date.now() >= deadline) {
      const stopped = await stopCoreFor(deps, dir, 'supervised', corePid);
      if (stopped) removeMarkers(dir);
      if (await portProbe(controller)) {
        return startFail(
          'probe-blocked',
          `the supervised proxy core (pid ${corePid}) is listening on 127.0.0.1:${controller} but this gateway's readiness probe could not reach it — loopback HTTP is being intercepted`,
          stopped,
        );
      }
      return startFail('not-ready', `the proxy core did not become ready within ${Math.round(readyTimeoutMs / 1000)}s`, stopped);
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

async function stopUnlocked(deps: MihomoSidecarDeps, onlySpawned: boolean): Promise<MihomoOpResult> {
  const proxy = proxyOf(deps);
  const { controller } = portsOf(proxy);
  const dir = mihomoWorkDir(deps);
  const pidFile = path.join(dir, 'mihomo.pid');
  const recorded = readPid(pidFile);
  const owner = ownerOf(dir);
  if (onlySpawned && owner !== 'spawned' && owner !== 'supervised') {
    return { ok: true, action: 'noop', reused: false, pid: null, version: null, error: null, code: null };
  }
  let pid = recorded != null && coreAliveFor(dir, owner, recorded) ? recorded : null;
  if (owner === 'supervised' && pid == null) {
    // The status file leads the markers during a start; it is the truth here.
    const status = supervisedCoreStatus(dir);
    if (status) pid = status.corePid;
  }
  if (pid == null && !onlySpawned) {
    const fetchImpl = deps.fetchImpl ?? loopbackFetch;
    const secret = (proxy.mihomo?.controllerSecret || '').trim();
    const health = await probe(fetchImpl, controller, secret);
    if (health.ok) {
      pid = await (deps.pidByPortImpl ?? pidByPort)(controller);
      if (pid == null) return fail('pid-unknown', 'the proxy core is listening but its pid could not be identified');
    }
  }
  if (pid == null) {
    removeMarkers(dir);
    spawnedPid = null;
    markTunCaptureActive(false);
    resetMihomoDnsCaptureState();
    remember(null, null);
    return { ok: true, action: 'noop', reused: false, pid: null, version: null, error: null, code: null };
  }
  if (!await stopCoreFor(deps, dir, owner, pid)) return fail('kill-failed', `failed to terminate the proxy core process ${pid}`);
  removeMarkers(dir);
  spawnedPid = null;
  markTunCaptureActive(false);
  resetMihomoDnsCaptureState();
  remember(null, null);
  console.log(`[Mihomo] stopped pid=${pid}`);
  return { ok: true, action: 'stop', reused: false, pid, version: null, error: null, code: null };
}

/**
 * Synchronous teardown for the gateway's own exit handlers (ADR-0022): a core
 * this process spawned is OUR child and must not survive the process that owns
 * it. `process.on('exit')` allows only synchronous work, and the Windows kill
 * is already `taskkill` via spawnSync — so this is the one place that is safe
 * there. An adopted (operator-owned) core never has an entry here and is left
 * running; a hard-killed gateway cannot run any handler, and the next boot
 * adopts the survivor (taking ownership) or reaps it if it holds no port.
 *
 * A supervised core (ADR-0065) is deliberately NOT stopped here either: the
 * gateway's heartbeat simply stops, and the supervisor tears the core down
 * once it goes stale — unless a controlled restart re-adopts the session
 * inside that window, which is the point of not killing it.
 */
export function stopSpawnedMihomoSync(kill: (pid: number) => boolean = defaultKill): void {
  resetMihomoDnsCaptureState();
  const pid = spawnedPid;
  spawnedPid = null;
  if (pid == null || !pidAlive(pid)) return;
  // The markers are the ownership record: a pid they no longer name has been
  // replaced (or reused by an unrelated process) since we spawned it.
  const dir = mihomoWorkDir();
  const recorded = readPid(path.join(dir, 'mihomo.pid'));
  if (recorded != null && recorded !== pid) return;
  try {
    if (kill(pid) && recorded === pid) removeMarkers(dir);
  } catch {
    // Best effort: the teardown must never wedge process exit.
  }
}

export function getMihomoStatus(extra?: MihomoSidecarDeps): Promise<MihomoStatus> {
  const deps = merged(extra);
  const proxy = proxyOf(deps);
  const { mixed, controller, secret } = portsOf(proxy);
  const resolved = (deps.binaryResolver ?? resolveMihomoBinary)(proxy.mihomo?.binaryPath);
  const dir = mihomoWorkDir(deps);
  const recorded = readPid(path.join(dir, 'mihomo.pid'));
  const owner = ownerOf(dir);
  const alive = recorded != null && coreAliveFor(dir, owner, recorded);
  const supervisedLive = owner === 'supervised' && alive;
  return probe(deps.fetchImpl ?? loopbackFetch, controller, secret).then((health) => ({
    installed: resolved.path != null,
    binaryPath: resolved.path,
    running: health.ok,
    managed: (owner === 'spawned' || supervisedLive) && alive,
    adopted: owner === 'adopted' && (health.ok || alive),
    supervised: supervisedLive,
    pid: alive ? recorded : null,
    mode: proxy.mode === 'mihomo' ? 'mihomo' : 'url',
    /** The outbound master switch — what `proxy.enabled` means, unchanged. */
    enabled: proxy.enabled === true,
    /** Whether the core is SUPPOSED to be running (same rule as `shouldRun`).
     *  Distinct from `running`, which is what the controller actually answers. */
    autoStart: proxy.mihomo?.autoStart ?? (proxy.enabled === true && proxy.mode === 'mihomo'),
    mixedPort: mixed,
    controllerPort: controller,
    secretConfigured: secret.length > 0,
    version: health.version,
    error: lastError.error,
    code: lastError.code,
  }));
}

/**
 * Positive proof that a previously OCR-owned core is gone. A failed HTTP
 * probe alone is NOT such proof: a live core with a wrong secret, a stalled
 * controller or a firewall error answers exactly the same way. Only a stale
 * owned PID plus no live controller satisfies the fail-closed contract — for
 * a supervised core the supervisor's own status is that proof, since this
 * process cannot see the elevated pid at all.
 */
export async function confirmSpawnedMihomoCoreStopped(extra?: MihomoSidecarDeps): Promise<boolean> {
  const deps = merged(extra);
  const proxy = proxyOf(deps);
  const { controller, secret } = portsOf(proxy);
  const dir = mihomoWorkDir(deps);
  const recorded = readPid(path.join(dir, 'mihomo.pid'));
  const owner = ownerOf(dir);
  const status = await getMihomoStatus(deps);
  if (status.running || status.managed || status.adopted || status.pid !== null) return false;
  if (owner === 'spawned' || owner === 'supervised') {
    // A supervised core is dead when its supervisor no longer reports it —
    // `pidAlive` cannot see an elevated process in the first place.
    return recorded != null && !coreAliveFor(dir, owner, recorded);
  }
  // A core that exited on its own removes its pid/owner markers in the exit
  // handler (`removeMarkers`), so the proof above disappears exactly when a
  // crash most needs recovery. With the controller secret configured (so the
  // probe was meaningful) and NOTHING listening on the controller port, no
  // mihomo core can still own the TUN device from our generated config.
  if (owner === null && recorded === null && secret.length > 0) {
    const portProbe = deps.portProbeImpl ?? loopbackPortListening;
    try {
      if (!(await portProbe(controller))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function startMihomoSidecar(extra?: MihomoSidecarDeps): Promise<MihomoOpResult> {
  const deps = merged(extra);
  return enqueue(() => startUnlocked(deps));
}

export function stopMihomoSidecar(extra?: MihomoSidecarDeps): Promise<MihomoOpResult> {
  const deps = merged(extra);
  return enqueue(() => stopUnlocked(deps, false));
}

export function restartMihomoSidecar(extra?: MihomoSidecarDeps): Promise<MihomoOpResult> {
  const deps = merged(extra);
  return enqueue(async () => {
    const dir = mihomoWorkDir(deps);
    // A live supervised core takes the new config by controller reload (the
    // healthy branch of startUnlocked): stopping it would cost a consent
    // dialog for nothing.
    if (ownerOf(dir) === 'supervised' && supervisedCoreStatus(dir) !== null) {
      return startUnlocked(deps);
    }
    if (includeTunFor(deps) && !(await gatewayIsElevated(deps))) {
      // TUN needs a privileged core and this gateway has none. Consent comes
      // BEFORE the stop, so a declined dialog leaves the running unprivileged
      // core exactly as it was; the paused supervisor it starts is handed over
      // by startUnlocked.
      const resolved = (deps.binaryResolver ?? resolveMihomoBinary)(proxyOf(deps).mihomo?.binaryPath);
      if (!resolved.path) return fail('binary-missing', 'Proxy core binary not found — install it or set proxy.mihomo.binaryPath');
      const launched = await launchPausedSupervisor(deps, dir, resolved.path);
      if (launched.outcome !== 'granted' || launched.token === null) {
        return fail(
          launched.outcome === 'declined' ? 'elevation-declined' : 'elevation-unavailable',
          launched.outcome === 'declined'
            ? 'administrator authorization was declined; the proxy core was left as it was'
            : `administrator authorization could not be requested (${launched.detail || 'no interactive session'})`,
        );
      }
    }
    const stopped = await stopUnlocked(deps, false);
    if (!stopped.ok) return stopped;
    return startUnlocked(deps);
  });
}

/**
 * Bring the sidecar in line with the saved proxy section.
 * Runs at boot and after a config save. Never throws.
 */
export async function reconcileMihomoSidecar(proxy?: ProxyConfig, extra?: MihomoSidecarDeps): Promise<MihomoOpResult> {
  const deps = merged({ ...extra, ...(proxy ? { config: proxy } : {}) });
  const current = proxyOf(deps);
  if (!shouldRun(current, deps)) {
    // Retired Clash OS pointers are restored even when the core stays stopped
    // (autoStart false), otherwise the OS would keep pointing at the sealed port.
    await cleanupRetiredClashProxy(deps);
    return enqueue(() => stopUnlocked(deps, true));
  }
  return startMihomoSidecar(deps);
}

/** True while a live core this gateway OWNS is recorded under the work dir —
 *  a child it spawned, or one the privileged supervisor holds for it. */
export function mihomoCoreIsSpawnedOwned(extra?: MihomoSidecarDeps): boolean {
  const deps = merged(extra);
  const dir = mihomoWorkDir(deps);
  const owner = ownerOf(dir);
  if (owner !== 'spawned' && owner !== 'supervised') return false;
  const recorded = readPid(path.join(dir, 'mihomo.pid'));
  return recorded != null && coreAliveFor(dir, owner, recorded);
}

/**
 * True when the generated core config still carries a TUN capture layer
 * (`tun.enable: true` or the OCR-owned TUN listeners). Used to detect and
 * scrub residue after the TUN marker has been cleared or lost.
 */
export function generatedMihomoConfigHasTun(extra?: MihomoSidecarDeps): boolean {
  const deps = merged(extra);
  const yamlPath = path.join(mihomoWorkDir(deps), 'config.yaml');
  try {
    const doc = parseYaml(fs.readFileSync(yamlPath, 'utf8')) as {
      tun?: { enable?: unknown };
      listeners?: Array<{ name?: unknown }>;
    };
    if (doc?.tun?.enable === true) return true;
    return Array.isArray(doc?.listeners)
      && doc.listeners.some((listener) => listener?.name === 'ocr-direct' || listener?.name === 'ocr-upstream');
  } catch {
    return false;
  }
}

/**
 * Rewrite the generated core config WITHOUT the TUN capture layer, without
 * starting or reloading the core. Called after a TUN mode teardown so a stopped
 * core can never reload stale TUN listeners from disk on its next start.
 * Returns whether the file changed.
 */
export function scrubTunFromGeneratedConfig(extra?: MihomoSidecarDeps): Promise<boolean> {
  const deps = merged(extra);
  return enqueue(async () => {
    const dir = mihomoWorkDir(deps);
    const yamlPath = path.join(dir, 'config.yaml');
    if (!fs.existsSync(yamlPath)) return false;
    const proxy = proxyOf(deps);
    const secret = (proxy.mihomo?.controllerSecret || '').trim();
    if (!secret) return false;
    try {
      return writeGeneratedConfig(dir, proxy, secret, null).changed;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'config rewrite failed';
      console.warn(`[Mihomo] could not scrub TUN from the generated config (${message})`);
      return false;
    }
  });
}

/** Test-only: the last log-safe failure, so suites can assert the secret stayed out of it. */
export function mihomoLastErrorForTests(): { error: string | null; code: MihomoSidecarCode | null } {
  return lastError;
}
