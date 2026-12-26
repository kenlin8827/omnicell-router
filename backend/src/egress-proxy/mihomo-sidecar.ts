/**
 * mihomo sidecar lifecycle (ADR-0022).
 *
 * The gateway owns the process it spawns: pid file + an `owner` marker
 * (`spawned` vs `adopted`) live under `<env>/mihomo/`. A controller that is
 * already healthy is adopted; one this gateway spawned — including an orphan
 * left by a hard-killed previous gateway — stays BOUND to the current
 * gateway's lifetime and is killed on its exit. Every failed start reaps the
 * process it just spawned, so a refused start never leaks a deaf listener into
 * the next one. When the run policy turns the core off, only a process this
 * gateway spawned is stopped — an operator's own mihomo (`adopted`) is never
 * touched.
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
import { markTunCaptureActive, readTunCaptureState, tunRenderInputFor, type TunCaptureState } from '../ingress-proxy/global-tun.js';
import { liveIngressListenPorts } from '../ingress-proxy/ports.js';
import { getIngressProxyStatus } from '../ingress-proxy/status.js';
import { initProxyConfig } from '../utils/proxy.js';
import { resolveMihomoBinary } from './mihomo-binary.js';
import { loopbackFetch, loopbackPortListening } from './loopback-http.js';
import { MihomoClient } from './mihomo-client.js';
import { mihomoConfigSummary, renderMihomoConfig } from './mihomo-config.js';
import { geoAssetsPresent, rulesNeedGeo } from './mihomo-geo.js';
import { appendMihomoCoreLog, attachMihomoCoreLog, clearMihomoCoreLogs, clearMihomoDnsLogs } from './mihomo-logs.js';
import { reapplyMihomoDnsCaptureLevel, resetMihomoDnsCaptureState } from './mihomo-dns-capture.js';

export type MihomoSidecarCode =
  | 'disabled'
  | 'port-collision'
  | 'port-in-use'
  | 'binary-missing'
  | 'geo-missing'
  | 'spawn-failed'
  | 'spawn-exited'
  | 'not-ready'
  | 'probe-blocked'
  | 'pid-unknown'
  | 'kill-failed'
  | 'reload-failed'
  | 'tun-failed';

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
  /** Whether the ingress proxy is listening. Omitted reads the status singleton. */
  ingressRunning?: () => boolean;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface MihomoStatus {
  installed: boolean;
  binaryPath: string | null;
  running: boolean;
  managed: boolean;
  adopted: boolean;
  pid: number | null;
  mode: 'manual' | 'mihomo';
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

function ownerOf(dir: string): 'spawned' | 'adopted' | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'owner'), 'utf8').trim();
    return raw === 'spawned' || raw === 'adopted' ? raw : null;
  } catch {
    return null;
  }
}

function writeOwner(dir: string, owner: 'spawned' | 'adopted'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), owner, 'utf8');
}

/** Markers describe a LIVE managed process; they leave with it. */
function removeMarkers(dir: string): void {
  for (const name of ['mihomo.pid', 'owner']) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* already gone */ }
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
    upstreamUrl?: string;
  } | undefined;
  if (tun) {
    const fp = getRuntimeConfigRef()?.ingressProxy ?? loadConfig().ingressProxy;
    const livePorts = liveIngressListenPorts(fp);
    const manualUrl = proxy.enabled === true && proxy.mode !== 'mihomo' ? (proxy.url || '').trim() : '';
    tunExtra = {
      ingressPort: livePorts.port,
      socksPort: livePorts.socksPort,
      udpForward: fp?.forward?.udp ?? 'reject',
      ...(manualUrl ? { upstreamUrl: manualUrl } : {}),
    };
  }
  const rendered = renderMihomoConfig({
    mixedPort: mixed,
    controllerPort: controller,
    secret,
    group,
    routingMode: proxy.mihomo?.routingMode,
    groupType: proxy.mihomo?.groupType,
    groupInterval: proxy.mihomo?.groupInterval,
    groupTolerance: proxy.mihomo?.groupTolerance,
    testUrl: proxy.mihomo?.testUrl,
    dns: proxy.mihomo?.dns,
    rules: proxy.mihomo?.rules ?? [],
    subscriptions: proxy.mihomo?.subscriptions ?? [],
    manualNodes: proxy.mihomo?.manualNodes ?? [],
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
 * Re-apply the operator's remembered node UNDER A MANUAL GROUP. The first
 * attempt is awaited so an already-loaded group switches immediately (startup
 * goes through the saved node, no operator action); a provider that is still
 * downloading is retried in the BACKGROUND, because blocking boot on a slow
 * subscription buys nothing. Never throws: a missing node just leaves the
 * core's default in place.
 *
 * `url-test` / `fallback` are skipped on purpose: their choice belongs to the
 * core, and `PUT /proxies/{group}` is `URLTest.Set` — a PIN. A pinned node wins
 * inside mihomo's `URLTest.fast()` for as long as it stays alive, so restoring
 * the remembered pick would silently freeze auto-switching until the pinned
 * node died.
 */
async function applySelection(proxy: ProxyConfig, port: number, secret: string, fetchImpl: typeof fetch): Promise<void> {
  if ((proxy.mihomo?.groupType ?? 'select') !== 'select') return;
  const group = proxy.mihomo?.selectedGroup || DEFAULT_MIHOMO_GROUP;
  const node = proxy.mihomo?.selectedNodes?.[group];
  if (!node) return;
  const client = clientFor(port, secret, fetchImpl);
  if (await trySelect(client, group, node)) return;
  void (async () => {
    const deadline = Date.now() + SELECTION_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SELECTION_POLL_MS));
      if (await trySelect(client, group, node)) return;
    }
    console.warn(`[Mihomo] remembered node "${node}" is not in group "${group}"; leaving the core default`);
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

function fail(code: MihomoSidecarCode, error: string): MihomoOpResult {
  remember(error, code);
  return { ok: false, action: 'noop', reused: false, pid: null, version: null, error, code };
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
  if (mixed === controller) return fail('port-collision', 'proxy core mixedPort and controllerPort must differ');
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
      return fail('tun-failed', 'proxy core TUN capture ports must differ from the mixed and controller ports');
    }
  }
  const secret = ensureSecret(proxy, deps);
  // The mixed-port credential derives from the controller secret; refresh the
  // runtime snapshot now, before the first egress dial or ingress tunnel lands.
  initProxyConfig(proxy);
  await cleanupRetiredClashProxy(deps);
  const dir = mihomoWorkDir(deps);
  let written: { yamlPath: string; summary: string; changed: boolean };
  try {
    written = writeGeneratedConfig(dir, proxy, secret, tunState);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'config write failed';
    if (tunState) return fail('tun-failed', `could not write the proxy core config for TUN capture (${message})`);
    return fail('spawn-failed', `could not write the proxy core config (${message})`);
  }
  const fetchImpl = deps.fetchImpl ?? loopbackFetch;
  const pidFile = path.join(dir, 'mihomo.pid');
  // GEOIP / GEOSITE rows make the core download its geo databases while parsing
  // the config, and a failed download is fatal ("can't download MMDB"). The
  // files are an explicit console action, so a missing pair stops the start /
  // reload here with a code the console can explain, instead of a dead core.
  if (rulesNeedGeo(proxy.mihomo?.rules) && !geoAssetsPresent(dir)) {
    return fail('geo-missing', 'GEOIP/GEOSITE rules need the geo databases — download them in the proxy core panel first');
  }
  const health = await probe(fetchImpl, controller, secret);
  if (health.ok) {
    if (tunState && ownerOf(dir) !== 'spawned') {
      // TUN routes the whole machine into the ingress proxy, so the core that
      // owns it must die with the gateway. Reloading TUN into an operator's
      // core would leave the machine captured after this process exits.
      return fail('tun-failed', 'TUN capture requires an OCR-owned proxy core; the running core belongs to another process');
    }
    const client = clientFor(controller, secret, fetchImpl);
    let reloaded = false;
    if (written.changed) {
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
    }
    // A reload re-reads `log-level: warning` from the generated config; keep an
    // active DNS capture session alive across a settings save.
    if (reloaded) await reapplyMihomoDnsCaptureLevel(client);
    const recorded = readPid(pidFile);
    const owner = ownerOf(dir);
    if (!owner) writeOwner(dir, 'adopted');
    else if (owner === 'spawned') {
      // An orphan this gateway shape spawned (a previous gateway was hard-killed)
      // is taken over: from here it is ours to kill on exit. Markers naming a
      // DEAD pid are stale — the live core is not the recorded one, so it is an
      // operator's core and the marker must say so.
      if (recorded != null && pidAlive(recorded)) spawnedPid = recorded;
      else writeOwner(dir, 'adopted');
    }
    await applySelection(proxy, controller, secret, fetchImpl);
    if (tunState) markTunCaptureActive(true);
    remember(null, null);
    console.log(`[Mihomo] ${reloaded ? 'reloaded' : 'adopted'} ${written.summary}`);
    return {
      ok: true,
      action: reloaded ? 'reload' : 'adopt',
      reused: true,
      pid: recorded && pidAlive(recorded) ? recorded : null,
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
      (deps.killTreeImpl ?? defaultKill)(recorded);
      if (spawnedPid === recorded) spawnedPid = null;
      removeMarkers(dir);
      appendMihomoCoreLog('gateway', `reaped unresponsive core (pid ${recorded})`);
    }
  }

  const resolved = (deps.binaryResolver ?? resolveMihomoBinary)(proxy.mihomo?.binaryPath);
  if (!resolved.path) return fail('binary-missing', 'Proxy core binary not found — install it or set proxy.mihomo.binaryPath');
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const spawnState = { error: null as Error | null, exitCode: null as number | null };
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
    return fail('spawn-failed', `failed to spawn the proxy core (${message})`);
  }
  const captured: string[] = [];
  attachMihomoCoreLog(child, (line) => {
    captured.push(line);
    if (captured.length > 40) captured.shift();
  });
  resetMihomoDnsCaptureState();
  const childPid = child.pid ?? null;
  const reap = (): void => {
    // A kill that failed leaves a LIVE process behind; its markers must stay so
    // the next start's self-heal — or the exit teardown — can find it again.
    const killed = childPid == null || (deps.killTreeImpl ?? defaultKill)(childPid);
    if (!killed) return;
    if (childPid != null && childPid === spawnedPid) spawnedPid = null;
    // Only markers that name THIS child leave with it — a pre-existing core's
    // markers are not ours to delete.
    if (childPid != null && readPid(pidFile) === childPid) removeMarkers(dir);
  };
  /** mihomo's bind refusal is the useful diagnosis whenever the core dies. */
  const bindFailure = (): MihomoOpResult | null => {
    const bind = captured.find((line) => BIND_FAILURE_RE.test(line));
    if (!bind) return null;
    const port = /:(\d{2,5})\b/.exec(bind)?.[1] ?? null;
    return fail(
      'port-in-use',
      `the proxy core could not bind ${port ? `127.0.0.1:${port}` : 'its ports'} — another program is holding it`,
    );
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
      reap();
      return bindFailure()
        ?? fail('spawn-exited', `the proxy core exited immediately (${spawnState.error.message}${code ? ` [${code}]` : ''})`);
    }
    if (spawnState.exitCode !== null) {
      reap();
      return bindFailure() ?? fail('spawn-exited', `the proxy core exited immediately (code ${spawnState.exitCode})`);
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
        reap();
        return (
          bindFailure() ??
          fail(
            'port-in-use',
            `the controller port 127.0.0.1:${controller} is answered by another process (pid ${holder}) — the spawned core (pid ${childPid ?? 'unknown'}) never took its port`,
          )
        );
      }
      if (tunState) {
        const enabled = await waitForTunEnabled(clientFor(controller, secret, fetchImpl), TUN_ACTIVATE_WAIT_MS);
        if (!enabled) {
          const detail = capturedTunFailure(captured, secret);
          reap();
          return fail(
            'tun-failed',
            detail ?? 'the proxy core did not enable TUN capture (run with administrator/root privileges and check the TUN device)',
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
      reap();
      const bind = bindFailure();
      if (bind) return bind;
      // A child that never exited AND holds its controller port is a healthy
      // listener the probe could not see — the gateway's own dial is broken,
      // not the core. Bun honours HTTP_PROXY/HTTPS_PROXY for loopback targets
      // (verified on 1.3.14, no default exemption), and an ingress saturating
      // behind its clients starves that probe, so the failure names the
      // interceptor instead of reporting a bare timeout.
      if (childPid != null && (await portProbe(controller))) {
        return fail(
          'probe-blocked',
          `the proxy core (pid ${childPid}) is listening on 127.0.0.1:${controller} but this gateway's readiness probe could not reach it — loopback HTTP is being intercepted (machine HTTP_PROXY/HTTPS_PROXY without a NO_PROXY loopback exemption, or a saturated ingress proxy)`,
        );
      }
      return fail('not-ready', `the proxy core did not become ready within ${Math.round(readyTimeoutMs / 1000)}s`);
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
  if (onlySpawned && owner !== 'spawned') {
    return { ok: true, action: 'noop', reused: false, pid: null, version: null, error: null, code: null };
  }
  const kill = deps.killTreeImpl ?? defaultKill;
  let pid = recorded && pidAlive(recorded) ? recorded : null;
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
  if (!kill(pid)) return fail('kill-failed', `failed to terminate the proxy core process ${pid}`);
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
  const alive = recorded != null && pidAlive(recorded);
  const owner = ownerOf(dir);
  return probe(deps.fetchImpl ?? loopbackFetch, controller, secret).then((health) => ({
    installed: resolved.path != null,
    binaryPath: resolved.path,
    running: health.ok,
    managed: owner === 'spawned' && alive,
    adopted: owner === 'adopted' && (health.ok || alive),
    pid: alive ? recorded : null,
    mode: proxy.mode === 'mihomo' ? 'mihomo' : 'manual',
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
 * Positive proof that a previously OCR-spawned core is gone. A failed HTTP
 * probe alone is NOT such proof: a live core with a wrong secret, a stalled
 * controller or a firewall error answers exactly the same way. Only a stale
 * spawned-owner PID plus no live controller satisfies the fail-closed contract.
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
  // The classic proof: the gateway recorded a spawned pid and that pid is dead.
  if (owner === 'spawned' && recorded != null && !pidAlive(recorded)) return true;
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

/** True when a live core this gateway spawned is recorded under the work dir. */
export function mihomoCoreIsSpawnedOwned(extra?: MihomoSidecarDeps): boolean {
  const deps = merged(extra);
  const dir = mihomoWorkDir(deps);
  if (ownerOf(dir) !== 'spawned') return false;
  const recorded = readPid(path.join(dir, 'mihomo.pid'));
  return recorded != null && pidAlive(recorded);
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
