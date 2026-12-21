/**
 * TUN capture state and capability probes (ADR-0018).
 *
 * Global Proxy's TUN mode captures machine traffic into the ingress proxy rule
 * table. The marker `<ocrHome>/ingress-proxy/tun.json` records the ownership
 * facts needed to render the core config, defend against routing loops and
 * restore the capture after an ingress/core restart. This is a LEAF module:
 * `global-proxy.ts`, the sidecar and the request path read it, so it must not
 * import any of them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { DEFAULT_MIHOMO_CONTROLLER_PORT } from '../config/defaults.js';
import type { ProxyConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { resolveMihomoBinary } from '../egress-proxy/mihomo-binary.js';
import { findWintunDll } from '../egress-proxy/wintun-driver.js';
import { mihomoDirectProxyEndpoint, mihomoDirectSocksEndpoint } from '../egress-proxy/mihomo-auth.js';
import { MihomoClient } from '../egress-proxy/mihomo-client.js';
import { ingressProxyDataPath } from './data-dir.js';
import {
  TUN_DIRECT_UNAVAILABLE_MESSAGE,
  TUN_UPSTREAM_UNAVAILABLE_MESSAGE,
} from './tun-messages.js';

export { TUN_DIRECT_UNAVAILABLE_MESSAGE, TUN_UPSTREAM_UNAVAILABLE_MESSAGE };

export const TUN_STATE_FILE = 'tun.json';
export const DEFAULT_TUN_DIRECT_LISTENER = 'ocr-direct';
export const DEFAULT_TUN_UPSTREAM_LISTENER = 'ocr-upstream';


export interface TunCaptureState {
  version: 1;
  platform: NodeJS.Platform;
  setAt: string;
  ingressPort: number;
  directPort: number;
  /** Sealed manual-outbound listener. Optional only so pre-fix markers remain
   *  readable; those markers fail closed until the controller upgrades them. */
  upstreamPort?: number;
  directListenerName: string;
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function safeListenerName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || /[,\r\n]/.test(name)) return null;
  return name;
}

function parseTunCaptureState(raw: unknown): TunCaptureState | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return null;
  if (typeof rec.platform !== 'string' || !rec.platform.trim()) return null;
  if (typeof rec.setAt !== 'string' || !rec.setAt.trim()) return null;
  if (!validPort(rec.ingressPort) || !validPort(rec.directPort)) return null;
  if (rec.upstreamPort !== undefined && !validPort(rec.upstreamPort)) return null;
  const upstreamPort = rec.upstreamPort as number | undefined;
  if (
    rec.ingressPort === rec.directPort
    || (upstreamPort !== undefined && (upstreamPort === rec.ingressPort || upstreamPort === rec.directPort))
  ) return null;
  const listener = safeListenerName(rec.directListenerName);
  if (!listener) return null;
  return {
    version: 1,
    platform: rec.platform as NodeJS.Platform,
    setAt: rec.setAt,
    ingressPort: rec.ingressPort,
    directPort: rec.directPort,
    ...(upstreamPort !== undefined ? { upstreamPort } : {}),
    directListenerName: listener,
  };
}

let cachedState: { path: string; state: TunCaptureState | null } | null = null;
/** Controller-observed runtime state for status/observability only. Dial safety
 *  uses the persisted marker instead: during boot, failure or reload an orphan
 *  core may still own the routes even when this flag is false. */
let runtimeTunActive = false;

export function markTunCaptureActive(active: boolean): void {
  runtimeTunActive = active;
}

/** Controller-observed runtime state. Dial safety deliberately does NOT depend
 *  on this flag: a marker can describe an orphan core whose routes are live. */
export function isTunCaptureActive(): boolean {
  return runtimeTunActive;
}

function tunStatePath(): string {
  return ingressProxyDataPath(TUN_STATE_FILE);
}

export function readTunCaptureState(): TunCaptureState | null {
  const file = tunStatePath();
  if (cachedState?.path === file) return cachedState.state;
  let state: TunCaptureState | null = null;
  try {
    state = parseTunCaptureState(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    state = null;
  }
  cachedState = { path: file, state };
  return state;
}

export function reloadTunCaptureState(): TunCaptureState | null {
  cachedState = null;
  return readTunCaptureState();
}

export function writeTunCaptureState(state: TunCaptureState): TunCaptureState {
  const normalized = parseTunCaptureState(state);
  if (!normalized) throw new Error('invalid TUN capture state');
  const file = tunStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
  renameWithRetry(tmp, file);
  cachedState = { path: file, state: normalized };
  return normalized;
}

export function clearTunCaptureState(): void {
  const file = tunStatePath();
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
  cachedState = { path: file, state: null };
  runtimeTunActive = false;
}

export function resetTunCaptureStateCacheForTests(): void {
  cachedState = null;
  runtimeTunActive = false;
}

export function tunRenderInputFor(state: TunCaptureState): {
  ingressPort: number;
  directPort: number;
  upstreamPort?: number;
  directListenerName: string;
} {
  return {
    ingressPort: state.ingressPort,
    directPort: state.directPort,
    ...(state.upstreamPort !== undefined ? { upstreamPort: state.upstreamPort } : {}),
    directListenerName: state.directListenerName,
  };
}

/* ── capability / privilege probes ─────────────────────────────────────── */

export type TunUnavailableReason =
  | 'platform-unsupported'
  | 'binary-missing'
  | 'privilege-required'
  | 'driver-missing';

export interface TunAvailability {
  available: boolean;
  reason?: TunUnavailableReason;
}

export interface TunAvailabilityOptions {
  platform?: NodeJS.Platform;
  binaryPath?: string;
  pathEnv?: string;
  privilegeCheck?: (platform: NodeJS.Platform) => boolean | Promise<boolean>;
  hasTunDevice?: () => boolean;
  /** Windows only: whether an acceptable `wintun.dll` is loadable (a digest-checked copy beside the binary, or a copy in System32/PATH). */
  hasWintun?: (binaryPath: string) => boolean;
  resolveBinary?: (binaryPath?: string, pathEnv?: string) => { path: string | null };
}

let availabilityOverride: TunAvailability | undefined;
let privilegeMemo: { platform: NodeJS.Platform; elevated: boolean } | null = null;

export function setTunAvailabilityForTests(value: TunAvailability | undefined): void {
  availabilityOverride = value;
}

export function resetTunPrivilegeCacheForTests(): void {
  privilegeMemo = null;
}

function linuxHasNetAdmin(): boolean {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    const match = /^CapEff:\s*([0-9a-fA-F]+)$/m.exec(status);
    if (!match) return false;
    return (BigInt(`0x${match[1]}`) & (1n << 12n)) !== 0n;
  } catch {
    return false;
  }
}

function windowsElevated(): Promise<boolean> {
  // Async on purpose (same rule as local/runner.ts): the Windows privilege
  // probes are process creations that routinely take seconds (`net session`,
  // a `whoami /groups` fallback), and they run on the boot reconcile, the
  // ingress-ready resume AND the Global Proxy status poll — a sync spawn here
  // would freeze the event loop for every in-flight inference request.
  const exec = promisify(execFile);
  return (async () => {
    try {
      await exec('net', ['session'], { windowsHide: true, timeout: 3000 });
      return true;
    } catch {
      // `net session` also fails when the Server service is stopped on an elevated
      // shell; the integrity level in `whoami /groups` is the fallback fact.
    }
    try {
      const { stdout } = await exec('whoami', ['/groups'], { windowsHide: true, timeout: 3000, encoding: 'utf8' });
      return /S-1-16-(?:12288|16384)/.test(stdout);
    } catch {
      return false;
    }
  })();
}

function probePrivilege(platform: NodeJS.Platform): boolean | Promise<boolean> {
  if (platform === 'win32') return windowsElevated();
  if (platform === 'darwin') {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }
  if (platform === 'linux') {
    return (typeof process.getuid === 'function' && process.getuid() === 0) || linuxHasNetAdmin();
  }
  return false;
}

/**
 * Windows TUN needs wintun.dll loadable by mihomo. The console installer
 * downloads it beside mihomo.exe from the official Wintun archive and records
 * its digest beside that copy; an unverified beside-core file does not count.
 * Windows also honors a copy in System32 or anywhere on PATH. Missing an
 * acceptable copy is a driver problem, not a privilege one, and deserves its
 * own refusal reason.
 */
function windowsWintunPresent(binaryPath: string): boolean {
  return findWintunDll(binaryPath) !== null;
}

async function cachedPrivilege(platform: NodeJS.Platform): Promise<boolean> {
  if (privilegeMemo?.platform === platform) return privilegeMemo.elevated;
  const elevated = await probePrivilege(platform);
  privilegeMemo = { platform, elevated };
  return elevated;
}

export async function checkTunAvailability(opts: TunAvailabilityOptions = {}): Promise<TunAvailability> {
  if (availabilityOverride) return availabilityOverride;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    return { available: false, reason: 'platform-unsupported' };
  }
  if (platform === 'linux') {
    const hasDevice = opts.hasTunDevice ? opts.hasTunDevice() : fs.existsSync('/dev/net/tun');
    if (!hasDevice) return { available: false, reason: 'driver-missing' };
  }
  const configuredBinary = opts.binaryPath ?? getRuntimeConfigRef()?.proxy?.mihomo?.binaryPath;
  const resolved = opts.resolveBinary
    ? opts.resolveBinary(configuredBinary, opts.pathEnv)
    : resolveMihomoBinary(configuredBinary, opts.pathEnv);
  if (!resolved.path) return { available: false, reason: 'binary-missing' };
  const elevated = opts.privilegeCheck
    ? await opts.privilegeCheck(platform)
    : await cachedPrivilege(platform);
  if (!elevated) return { available: false, reason: 'privilege-required' };
  if (platform === 'win32') {
    const binary = resolved.path;
    const hasWintun = opts.hasWintun ? opts.hasWintun(binary) : windowsWintunPresent(binary);
    if (!hasWintun) return { available: false, reason: 'driver-missing' };
  }
  return { available: true };
}

/* ── runtime probe / loop-avoidance endpoint ───────────────────────────── */

export interface TunRuntimeProbe {
  reachable: boolean;
  enabled: boolean;
}

export async function probeTunRuntime(
  proxy: ProxyConfig | undefined,
  fetchImpl?: typeof fetch,
): Promise<TunRuntimeProbe> {
  const mihomo = proxy?.mihomo ?? {};
  const port = mihomo.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT;
  const secret = (mihomo.controllerSecret || '').trim();
  if (!secret) return { reachable: false, enabled: false };
  try {
    const enabled = await new MihomoClient({ port, secret, fetchImpl, timeoutMs: 2500 }).tunEnabled();
    return { reachable: true, enabled: enabled === true };
  } catch {
    return { reachable: false, enabled: false };
  }
}

let directProxyUrlOverride: string | null | undefined;
let directUdpProxyUrlOverride: string | null | undefined;
let upstreamProxyUrlOverride: string | null | undefined;
let upstreamUdpProxyUrlOverride: string | null | undefined;

/** Test seam: `undefined` = live state, `null` = no TUN, string = explicit URL. */
export function setTunDirectProxyUrlForTests(url: string | null | undefined): void {
  directProxyUrlOverride = url;
  directUdpProxyUrlOverride = url === undefined ? undefined : url === null ? null : deriveUdpUrl(url);
}

/** Test seam for the UDP bypass alone; `undefined` follows the TCP seam. */
export function setTunDirectUdpProxyUrlForTests(url: string | null | undefined): void {
  directUdpProxyUrlOverride = url;
}

/** Test seam for the sealed manual-outbound listener. */
export function setTunUpstreamProxyUrlForTests(url: string | null | undefined): void {
  upstreamProxyUrlOverride = url;
  upstreamUdpProxyUrlOverride = url === undefined ? undefined : url === null ? null : deriveUdpUrl(url);
}

function deriveUdpUrl(httpUrl: string): string {
  if (!httpUrl.startsWith('http://')) return httpUrl;
  return httpUrl.replace(/^http:\/\//, 'socks5://');
}

function activeMihomoSecret(): string | undefined {
  const runtime = getRuntimeConfigRef()?.proxy?.mihomo?.controllerSecret;
  return typeof runtime === 'string' && runtime.trim() ? runtime.trim() : undefined;
}

function loopbackProxyUrl(proxyUrl: string): boolean {
  try {
    const host = new URL(proxyUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1'
      || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '0.0.0.0';
  } catch {
    return false;
  }
}

/** A persisted marker means an orphan core may still own the routes even when
 *  this process has not completed reconciliation. Raw direct egress is safe
 *  only after that marker has been removed following a confirmed TUN disarm. */
export function tunCaptureRequiresDirectBypass(): boolean {
  if (directProxyUrlOverride !== undefined) return directProxyUrlOverride !== null;
  return readTunCaptureState() !== null;
}

/**
 * Sealed DIRECT bypass. It remains dialable whenever the ownership marker
 * exists, including restart windows: if the listener is gone the connection
 * fails closed, rather than falling back to a raw socket that TUN can capture.
 */
export function activeTunDirectProxyUrl(): string | undefined {
  if (directProxyUrlOverride !== undefined) return directProxyUrlOverride ?? undefined;
  const state = readTunCaptureState();
  if (!state) return undefined;
  const secret = activeMihomoSecret();
  if (!secret) return undefined;
  return mihomoDirectProxyEndpoint(state.directPort, secret).url;
}

export function activeTunDirectUdpProxyUrl(): string | undefined {
  if (directUdpProxyUrlOverride !== undefined) return directUdpProxyUrlOverride ?? undefined;
  const state = readTunCaptureState();
  if (!state) return undefined;
  const secret = activeMihomoSecret();
  if (!secret) return undefined;
  return mihomoDirectSocksEndpoint(state.directPort, secret).url;
}

/** Sealed listener whose IN-NAME rule selects the configured manual outbound
 *  proxy. mihomo, not this process, then dials the remote proxy endpoint. */
export function activeTunUpstreamProxyUrl(): string | undefined {
  if (upstreamProxyUrlOverride !== undefined) return upstreamProxyUrlOverride ?? undefined;
  const state = readTunCaptureState();
  if (!state?.upstreamPort) return undefined;
  const secret = activeMihomoSecret();
  if (!secret) return undefined;
  return mihomoDirectProxyEndpoint(state.upstreamPort, secret).url;
}

export function activeTunUpstreamUdpProxyUrl(): string | undefined {
  if (upstreamUdpProxyUrlOverride !== undefined) return upstreamUdpProxyUrlOverride ?? undefined;
  const state = readTunCaptureState();
  if (!state?.upstreamPort) return undefined;
  const secret = activeMihomoSecret();
  if (!secret) return undefined;
  return mihomoDirectSocksEndpoint(state.upstreamPort, secret).url;
}

function upstreamServesProxy(proxyUrl: string): boolean {
  // An explicit test override models a listener for the endpoint under test.
  // Live state is stricter: the single rendered OCR-UPSTREAM outbound belongs
  // only to the currently configured manual URL, never an arbitrary proxy.
  if (upstreamProxyUrlOverride !== undefined) return true;
  const proxy = getRuntimeConfigRef()?.proxy;
  if (proxy?.enabled !== true || proxy.mode === 'mihomo') return false;
  return (proxy.url || '').trim() === proxyUrl.trim();
}

export type TunProxyEndpoint =
  | { mode: 'endpoint'; url: string }
  | { mode: 'blocked'; reason: 'tun-upstream-unavailable' };

/** Rewrite the FIRST hop to the sealed manual-outbound listener. Loopback
 *  endpoints are already outside TUN. A missing listener under a live marker
 *  is a refusal, never permission to dial the remote proxy directly. */
export function resolveTunProxyEndpoint(proxyUrl: string): TunProxyEndpoint {
  if (loopbackProxyUrl(proxyUrl)) return { mode: 'endpoint', url: proxyUrl };
  const upstream = activeTunUpstreamProxyUrl();
  if (upstream && upstreamServesProxy(proxyUrl)) return { mode: 'endpoint', url: upstream };
  if (tunCaptureRequiresDirectBypass()) return { mode: 'blocked', reason: 'tun-upstream-unavailable' };
  return { mode: 'endpoint', url: proxyUrl };
}

export function resolveTunUdpProxyEndpoint(proxyUrl: string): TunProxyEndpoint {
  if (loopbackProxyUrl(proxyUrl)) return { mode: 'endpoint', url: proxyUrl };
  const upstream = activeTunUpstreamUdpProxyUrl();
  if (upstream && upstreamServesProxy(proxyUrl)) return { mode: 'endpoint', url: upstream };
  if (tunCaptureRequiresDirectBypass()) return { mode: 'blocked', reason: 'tun-upstream-unavailable' };
  return { mode: 'endpoint', url: proxyUrl };
}
