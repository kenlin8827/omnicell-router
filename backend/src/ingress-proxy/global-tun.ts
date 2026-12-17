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
import { spawnSync } from 'node:child_process';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { DEFAULT_MIHOMO_CONTROLLER_PORT } from '../config/defaults.js';
import type { ProxyConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { activeMihomoControllerSecret } from '../utils/proxy.js';
import { resolveMihomoBinary } from '../egress-proxy/mihomo-binary.js';
import { mihomoDirectProxyEndpoint } from '../egress-proxy/mihomo-auth.js';
import { MihomoClient } from '../egress-proxy/mihomo-client.js';
import { ingressProxyDataPath } from './data-dir.js';

export const TUN_STATE_FILE = 'tun.json';
export const DEFAULT_TUN_DIRECT_LISTENER = 'ocr-direct';

export interface TunCaptureState {
  version: 1;
  platform: NodeJS.Platform;
  setAt: string;
  ingressPort: number;
  directPort: number;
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
  if (rec.ingressPort === rec.directPort) return null;
  const listener = safeListenerName(rec.directListenerName);
  if (!listener) return null;
  return {
    version: 1,
    platform: rec.platform as NodeJS.Platform,
    setAt: rec.setAt,
    ingressPort: rec.ingressPort,
    directPort: rec.directPort,
    directListenerName: listener,
  };
}

let cachedState: { path: string; state: TunCaptureState | null } | null = null;
/** True only after the core actually activated TUN in this process; a marker
 *  alone (boot window, dead core, failed start) must not route egress dials
 *  into a direct-bypass listener that is not listening. */
let runtimeTunActive = false;

export function markTunCaptureActive(active: boolean): void {
  runtimeTunActive = active;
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
  directListenerName: string;
} {
  return {
    ingressPort: state.ingressPort,
    directPort: state.directPort,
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
  privilegeCheck?: (platform: NodeJS.Platform) => boolean;
  hasTunDevice?: () => boolean;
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

function windowsElevated(): boolean {
  const res = spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
  if (res.status === 0) return true;
  // `net session` also fails when the Server service is stopped on an elevated
  // shell; the integrity level in `whoami /groups` is the fallback fact.
  try {
    const who = spawnSync('whoami', ['/groups'], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
    return who.status === 0 && /S-1-16-(?:12288|16384)/.test(who.stdout || '');
  } catch {
    return false;
  }
}

function probePrivilege(platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return windowsElevated();
  if (platform === 'darwin') {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }
  if (platform === 'linux') {
    return (typeof process.getuid === 'function' && process.getuid() === 0) || linuxHasNetAdmin();
  }
  return false;
}

function cachedPrivilege(platform: NodeJS.Platform): boolean {
  if (privilegeMemo?.platform === platform) return privilegeMemo.elevated;
  const elevated = probePrivilege(platform);
  privilegeMemo = { platform, elevated };
  return elevated;
}

export function checkTunAvailability(opts: TunAvailabilityOptions = {}): TunAvailability {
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
  const elevated = opts.privilegeCheck ? opts.privilegeCheck(platform) : cachedPrivilege(platform);
  if (!elevated) return { available: false, reason: 'privilege-required' };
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

/** Test seam: `undefined` = live state, `null` = no TUN, string = explicit URL. */
export function setTunDirectProxyUrlForTests(url: string | null | undefined): void {
  directProxyUrlOverride = url;
}

function activeMihomoSecret(): string | undefined {
  const runtime = getRuntimeConfigRef()?.proxy?.mihomo?.controllerSecret;
  if (typeof runtime === 'string' && runtime.trim()) return runtime.trim();
  return activeMihomoControllerSecret();
}

/**
 * When TUN capture is active, direct egress from the ingress proxy must not be
 * captured again by TUN. The generated core config owns a sealed loopback HTTP
 * listener whose rule forwards straight to DIRECT; this returns its dialable
 * URL (with the credential derived from the controller secret), or undefined
 * when TUN is not active.
 */
export function activeTunDirectProxyUrl(): string | undefined {
  if (directProxyUrlOverride !== undefined) return directProxyUrlOverride ?? undefined;
  const state = readTunCaptureState();
  if (!state || !runtimeTunActive) return undefined;
  const secret = activeMihomoSecret();
  if (!secret) return undefined;
  return mihomoDirectProxyEndpoint(state.directPort, secret).url;
}
