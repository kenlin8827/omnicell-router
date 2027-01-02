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
import { DEFAULT_MIHOMO_CONTROLLER_PORT, OS_PROXY_CMD_TIMEOUT_MS } from '../config/defaults.js';
import type { ProxyConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { resolveMihomoBinary } from '../egress-proxy/mihomo-binary.js';
import { canRequestElevation } from '../egress-proxy/core-elevation.js';
import { findWintunDll } from '../egress-proxy/wintun-driver.js';
import { mihomoDirectProxyEndpoint, mihomoDirectSocksEndpoint, mihomoTunUpstreamEndpoint } from '../egress-proxy/mihomo-auth.js';
import { MihomoClient } from '../egress-proxy/mihomo-client.js';
import { ingressProxyDataPath } from './data-dir.js';
import { osCommandEnv } from '../utils/run-command.js';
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

let tunRestoreInFlight = 0;

/**
 * An automatic TUN restore (boot resume or watchdog heal) is running. It can
 * sit for minutes on the OS consent dialog (UAC / osascript / pkexec) — time
 * during which the ownership marker is already cleared (fail-closed) and the
 * chosen mode still says TUN. Status consumers need this flag to tell "the
 * restore is awaiting the operator's answer" from "the restore ended without
 * capture" (declined, unavailable, failed). Returns the release callback.
 */
export function beginTunRestoreInFlight(): () => void {
  tunRestoreInFlight += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tunRestoreInFlight = Math.max(0, tunRestoreInFlight - 1);
  };
}

export function isTunRestoreInFlight(): boolean {
  return tunRestoreInFlight > 0;
}

export function resetTunRestoreInFlightForTests(): void {
  tunRestoreInFlight = 0;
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

/**
 * How the core gets the privilege TUN needs (ADR-0065). `granted`: this
 * gateway already runs elevated (`sudo ocr start`, "Run as administrator") and
 * spawns the core itself. `prompt`: it does not, but the OS can be asked to
 * start the privileged core supervisor when TUN is enabled — one consent
 * dialog, the gateway stays unprivileged. Absent when capture is unavailable.
 */
export type TunElevation = 'granted' | 'prompt';

export interface TunAvailability {
  available: boolean;
  reason?: TunUnavailableReason;
  elevation?: TunElevation;
}

export interface TunAvailabilityOptions {
  platform?: NodeJS.Platform;
  binaryPath?: string;
  pathEnv?: string;
  privilegeCheck?: (platform: NodeJS.Platform) => boolean | Promise<boolean>;
  /** Whether an elevation request can be shown in this session (tests pin it). */
  canRequestElevation?: (platform: NodeJS.Platform) => boolean;
  hasTunDevice?: () => boolean;
  /** Windows only: whether an acceptable `wintun.dll` is loadable (pinned official digest beside the binary, in System32, or on PATH). */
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
 * downloads it beside mihomo.exe from the official Wintun archive; a copy
 * counts only when its bytes match the pinned official digest for this
 * architecture, including copies found in System32 or on PATH. Missing an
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

/**
 * Whether THIS gateway process can create the TUN device itself (the
 * memoized probe `checkTunAvailability` uses). The sidecar asks it to choose
 * between spawning the core as its own child and asking the OS for the
 * privileged core supervisor; a gateway that already runs elevated keeps
 * today's child path unchanged.
 */
export function gatewayHasTunPrivilege(): Promise<boolean> {
  return cachedPrivilege(process.platform);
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
  // An unprivileged gateway is not a refusal any more when the session can
  // show a consent dialog: enabling TUN then asks for the privileged core
  // supervisor (ADR-0065). Where nothing can ask — SSH, a Linux box without a
  // display or a polkit agent — the manual elevated start remains the only
  // path, and the reason stays so the console keeps its guide.
  if (!elevated && !(opts.canRequestElevation ? opts.canRequestElevation(platform) : canRequestElevation(platform))) {
    return { available: false, reason: 'privilege-required' };
  }
  if (platform === 'win32') {
    const binary = resolved.path;
    const hasWintun = opts.hasWintun ? opts.hasWintun(binary) : windowsWintunPresent(binary);
    if (!hasWintun) return { available: false, reason: 'driver-missing' };
  }
  return { available: true, elevation: elevated ? 'granted' : 'prompt' };
}

/* ── TUN adapters: another application's TUN, and the on-demand diagnostic ── */

/** One TUN-kind adapter on this machine: a layer-3 tunnel adapter on Windows
 *  (Wintun, TAP-Windows — whatever the vendor named it), a `utun` on macOS, a
 *  registered tun/tap device on Linux. */
export interface TunAdapter {
  /** The interface name, so the operator can turn capture off where it was turned on. */
  device: string;
  /** The adapter description where the platform has one (Windows). */
  description?: string;
  /** Windows and Linux only: macOS does not say whether a utun is in use. */
  status?: 'connected' | 'disconnected';
  /** The OS sends general Internet traffic through this adapter — the one sign
   *  that it is capturing the machine. An adapter merely EXISTING says nothing:
   *  a machine accumulates disconnected Wintun adapters from every TUN client
   *  ever installed (measured on a host with six such adapters, none routed). */
  defaultRoute: boolean;
  /** The default route belongs to this gateway's own running capture. */
  own?: boolean;
  /** Windows only: a DISCONNECTED Wintun adapter an earlier client left
   *  behind, which `removeDisconnectedWintunAdapters` will uninstall on
   *  request. A TAP-Windows adapter is never offered — see
   *  `isRemovableWinTunAdapter`. */
  removable?: boolean;
}

/** The Windows driver family an adapter belongs to. */
export type TunAdapterKind = 'wintun' | 'tap' | 'other-tunnel';

/** The listing as this gateway itself needs it: with what addresses a Windows
 *  device. Never sent to the console — the removal recomputes its own set. */
export interface AddressableTunAdapter extends TunAdapter {
  /** Windows only. */
  kind?: TunAdapterKind;
  /** Windows only: the PnP device instance id, the one value `pnputil` takes. */
  instanceId?: string;
}

/** The adapter diagnostic's answer (`/api/admin/proxy/global/tun-adapters`). */
export interface TunAdapterList<A extends TunAdapter = TunAdapter> {
  /** False where the platform has no adapter listing. */
  supported: boolean;
  adapters: A[];
}

/** One platform command. */
export interface TunAdapterCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface TunAdapterProbeOptions {
  platform?: NodeJS.Platform;
  /** One command; tests answer for it. Default: `execFile`. */
  execImpl?: (command: TunAdapterCommand) => Promise<{ stdout: string }>;
  /** Linux only: the network devices `/sys/class/net` lists. Default: readdir. */
  netDevices?: () => string[];
  /** Linux only: whether a network device is a TUN device. Default: sysfs `tun_flags`. */
  isTunDevice?: (device: string) => boolean;
  /** Linux only: a device's operational state. Default: sysfs `operstate`. */
  operState?: (device: string) => string | undefined;
}

/** One address per family whose route is looked up. A capturing TUN takes the
 *  route to a general Internet destination however it was written — `0.0.0.0/0`,
 *  a `/1` pair, or (mihomo on Windows, measured) no literal default route at
 *  all but a chain of nested prefixes `0.0.0.0/2`, `64.0.0.0/3`, …
 *  `128.0.0.0/1` — so the OS's own choice is asked instead of a prefix list
 *  being guessed. */
const INTERNET_ROUTE_PROBE_V4 = '1.1.1.1';
const INTERNET_ROUTE_PROBE_V6 = '2606:4700:4700::1111';

const execProbeCommand = promisify(execFile);

function runProbeCommand(command: TunAdapterCommand): Promise<{ stdout: string }> {
  return execProbeCommand(command.command, command.args, {
    timeout: OS_PROXY_CMD_TIMEOUT_MS,
    windowsHide: true,
    encoding: 'utf8',
    ...(command.env ? { env: command.env } : {}),
  });
}

/**
 * Windows: every layer-3 tunnel adapter, each marked with whether the OS
 * routes Internet traffic through it (`Find-NetRoute`, the lookup the stack
 * itself makes — longest prefix, then metric). The KIND is read from the
 * interface type and the driver (`IF_TYPE_TUNNEL` = 53, the `Wintun` and
 * `tap*` component ids), never from `InterfaceDescription`: that string is
 * whatever the vendor chose, and mihomo names its adapter "Meta Tunnel" while
 * a Wintun leftover reads "Wintun Userspace Tunnel" — a description filter
 * listed six dead leftovers and missed the one adapter carrying every packet
 * (measured on a host with OCR's own TUN capture running). Adapter names are
 * localized; UTF-8 keeps them readable in the console.
 */
export function winTunAdaptersCommand(): TunAdapterCommand {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    "$tun = @(Get-NetAdapter | Where-Object { $_.InterfaceType -eq 53 -or $_.ComponentID -match '^(wintun|tap)' } | Select-Object Name, InterfaceDescription, Status, ifIndex, ComponentID, PnPDeviceID)",
    `$routed = @('${INTERNET_ROUTE_PROBE_V4}', '${INTERNET_ROUTE_PROBE_V6}' | ForEach-Object { Find-NetRoute -RemoteIPAddress $_ -ErrorAction SilentlyContinue } | Where-Object { $null -ne $_.InterfaceIndex } | Select-Object -ExpandProperty InterfaceIndex -Unique)`,
    '$adapters = @($tun | ForEach-Object { [pscustomobject]@{ Name = $_.Name; InterfaceDescription = $_.InterfaceDescription; Status = [string]$_.Status; ComponentID = [string]$_.ComponentID; InstanceId = [string]$_.PnPDeviceID; DefaultRoute = ($routed -contains $_.ifIndex) } })',
    'ConvertTo-Json -InputObject @{ DefaultRouteIndex = @($routed); Adapters = $adapters } -Compress -Depth 3',
  ].join('\n');
  return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps], env: osCommandEnv() };
}

function winAdapterStatus(value: unknown): 'connected' | 'disconnected' | undefined {
  // `Up` is the one state in which a Wintun adapter carries traffic.
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text === 'up' ? 'connected' : text ? 'disconnected' : undefined;
}

/** The driver family of a Windows adapter, read from its component id. */
export function winTunAdapterKind(componentId: unknown): TunAdapterKind {
  const text = typeof componentId === 'string' ? componentId.trim().toLowerCase() : '';
  if (text === 'wintun') return 'wintun';
  return /^tap/.test(text) ? 'tap' : 'other-tunnel';
}

/** Device instance ids a Wintun adapter carries: root-enumerated ones from the
 *  older driver (`ROOT\WINTUN\0000` — what every leftover reads) and the
 *  current driver's `SWD\Wintun\{GUID}` (mihomo's "Meta"). Spelled strictly
 *  because the id is the one value that reaches an elevated command line. */
export function isWinTunInstanceId(value: string): boolean {
  return /^(?:ROOT\\WINTUN\\\d{4,5}|SWD\\Wintun\\\{[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}\})$/i.test(value);
}

/**
 * A disconnected Wintun adapter can be uninstalled: today's clients (mihomo,
 * sing-box, Tailscale, WireGuard) create or re-open their adapter on start, so
 * the ones sitting disconnected are what EARLIER versions left behind. A
 * TAP-Windows adapter is never offered — "disconnected" is an installed VPN
 * client's normal idle state there, and those clients usually do NOT recreate
 * a deleted adapter (OpenVPN needs a repair install), so removing one cuts
 * that VPN off. A connected or routed adapter is never offered either.
 */
export function isRemovableWinTunAdapter(adapter: AddressableTunAdapter): boolean {
  return adapter.kind === 'wintun'
    && adapter.status !== 'connected'
    && !adapter.defaultRoute
    && !!adapter.instanceId
    && isWinTunInstanceId(adapter.instanceId);
}

function parseWinAdapter(item: unknown): AddressableTunAdapter[] {
  const rec = item && typeof item === 'object'
    ? (item as { Name?: unknown; InterfaceDescription?: unknown; Status?: unknown; DefaultRoute?: unknown; ComponentID?: unknown; InstanceId?: unknown })
    : {};
  const device = typeof rec.Name === 'string' ? rec.Name.trim() : '';
  if (!device) return [];
  const description = typeof rec.InterfaceDescription === 'string' ? rec.InterfaceDescription.trim() : '';
  const status = winAdapterStatus(rec.Status);
  const instanceId = typeof rec.InstanceId === 'string' ? rec.InstanceId.trim() : '';
  const adapter: AddressableTunAdapter = {
    device,
    ...(description ? { description } : {}),
    ...(status ? { status } : {}),
    defaultRoute: rec.DefaultRoute === true,
    kind: winTunAdapterKind(rec.ComponentID),
    ...(instanceId ? { instanceId } : {}),
  };
  return isRemovableWinTunAdapter(adapter) ? [{ ...adapter, removable: true }] : [adapter];
}

/** The payload `winTunAdaptersCommand` emits; anything unparsable is an empty list. */
export function parseWinTunAdapters(stdout: string): TunAdapterList<AddressableTunAdapter> {
  let raw: unknown;
  try {
    raw = JSON.parse(String(stdout).trim());
  } catch {
    return { supported: true, adapters: [] };
  }
  const rec = raw && typeof raw === 'object' ? (raw as { Adapters?: unknown }) : {};
  return { supported: true, adapters: Array.isArray(rec.Adapters) ? rec.Adapters.flatMap(parseWinAdapter) : [] };
}

/** macOS: every `utun` block of `ifconfig -a`. The built-in `utun0`–`utun2`
 *  exist on every Mac, so a utun being present says nothing — the route mark does. */
export function parseMacTunAdapters(ifconfig: string, routedDevices: readonly string[]): TunAdapterList {
  const adapters: TunAdapter[] = [];
  for (const line of String(ifconfig).split('\n')) {
    const device = /^(utun\d+):/.exec(line)?.[1];
    if (device) adapters.push({ device, defaultRoute: routedDevices.includes(device) });
  }
  return { supported: true, adapters };
}

/** The interface `route -n get <address>` names: the one the kernel would use. */
export function parseMacRouteInterface(stdout: string): string | undefined {
  return /^\s*interface:\s*(\S+)/m.exec(String(stdout))?.[1];
}

/** The device `ip -o route get <address>` names: the one the kernel would use. */
export function parseLinuxRouteDevice(stdout: string): string | undefined {
  return /\bdev\s+(\S+)/.exec(String(stdout))?.[1];
}

function linuxNetDevices(): string[] {
  try {
    return fs.readdirSync('/sys/class/net');
  } catch {
    return [];
  }
}

function linuxIsTunDevice(device: string): boolean {
  // Registered tun/tap devices expose their flags here; physical and virtual
  // bridged interfaces do not.
  return /^[A-Za-z0-9_.-]{1,15}$/.test(device) && fs.existsSync(`/sys/class/net/${device}/tun_flags`);
}

function linuxOperState(device: string): string | undefined {
  try {
    return fs.readFileSync(`/sys/class/net/${device}/operstate`, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Linux: every registered tun/tap device. A tun device exists only while some
 *  process holds it open, so a present one is in use — by whom is the question. */
export function parseLinuxTunAdapters(
  devices: readonly string[],
  routedDevices: readonly string[],
  opts: Pick<TunAdapterProbeOptions, 'isTunDevice' | 'operState'> = {},
): TunAdapterList {
  const isTun = opts.isTunDevice ?? linuxIsTunDevice;
  const operState = opts.operState ?? linuxOperState;
  const adapters = devices.filter((device) => isTun(device)).map((device): TunAdapter => {
    const state = (operState(device) ?? '').toLowerCase();
    const status: TunAdapter['status'] = state === 'up' ? 'connected' : state === 'down' ? 'disconnected' : undefined;
    return { device, ...(status ? { status } : {}), defaultRoute: routedDevices.includes(device) };
  });
  return { supported: true, adapters };
}

/** The interface one route lookup names; a lookup that cannot run names none. */
async function probeRouteDevice(
  execImpl: (command: TunAdapterCommand) => Promise<{ stdout: string }>,
  command: TunAdapterCommand,
  parse: (stdout: string) => string | undefined,
): Promise<string | undefined> {
  try {
    return parse((await execImpl(command)).stdout);
  } catch {
    return undefined;
  }
}

/** Both lookups, one per address family; a family with no route names none. */
async function probeRouteDevices(
  execImpl: (command: TunAdapterCommand) => Promise<{ stdout: string }>,
  v4: TunAdapterCommand,
  v6: TunAdapterCommand,
  parse: (stdout: string) => string | undefined,
): Promise<string[]> {
  const found = await Promise.all([probeRouteDevice(execImpl, v4, parse), probeRouteDevice(execImpl, v6, parse)]);
  return found.filter((device): device is string => device !== undefined);
}

/**
 * While this gateway's capture is running, the one routed TUN adapter is its
 * own. With two routed TUN adapters nothing tells them apart, so neither is
 * claimed and the diagnostic shows both as capturing.
 */
function markOwnAdapter<A extends TunAdapter>(list: TunAdapterList<A>): TunAdapterList<A> {
  const routed = list.adapters.filter((adapter) => adapter.defaultRoute);
  if (!isTunCaptureActive() || routed.length !== 1) return list;
  return { ...list, adapters: list.adapters.map((adapter) => (adapter === routed[0] ? { ...adapter, own: true } : adapter)) };
}

let tunAdapterProbeOverride: (() => Promise<TunAdapterList>) | null = null;

/** Tests only: answer the probe without spawning a platform command. */
export function setTunAdapterProbeForTests(probe: (() => Promise<TunAdapterList>) | null): void {
  tunAdapterProbeOverride = probe;
}

/**
 * Every TUN-kind adapter on this machine and which one the OS routes Internet
 * traffic through. ONE platform command on Windows, about a second — so it runs
 * on demand (the console's detect button) and at TUN enable, never in a status
 * poll. Unlike the refusal below, a listing that cannot run is reported as a
 * failure: an explicit diagnostic that answered "none seen" would be a lie.
 * This is the console's shape: what addresses a Windows device stays here.
 */
export async function listTunAdapters(opts: TunAdapterProbeOptions = {}): Promise<TunAdapterList> {
  const { supported, adapters } = await listAddressableTunAdapters(opts);
  return { supported, adapters: adapters.map(toConsoleAdapter) };
}

function toConsoleAdapter(adapter: AddressableTunAdapter): TunAdapter {
  return {
    device: adapter.device,
    ...(adapter.description ? { description: adapter.description } : {}),
    ...(adapter.status ? { status: adapter.status } : {}),
    defaultRoute: adapter.defaultRoute,
    ...(adapter.own ? { own: true } : {}),
    ...(adapter.removable ? { removable: true } : {}),
  };
}

/** The same listing WITH the device address the removal needs. */
export async function listAddressableTunAdapters(opts: TunAdapterProbeOptions = {}): Promise<TunAdapterList<AddressableTunAdapter>> {
  const list = tunAdapterProbeOverride ? await tunAdapterProbeOverride() : await probeTunAdapters(opts);
  return markOwnAdapter(list);
}

async function probeTunAdapters(opts: TunAdapterProbeOptions): Promise<TunAdapterList<AddressableTunAdapter>> {
  const platform = opts.platform ?? process.platform;
  const execImpl = opts.execImpl ?? runProbeCommand;
  if (platform === 'win32') {
    return parseWinTunAdapters((await execImpl(winTunAdaptersCommand())).stdout);
  }
  if (platform === 'darwin') {
    const routed = await probeRouteDevices(
      execImpl,
      { command: 'route', args: ['-n', 'get', INTERNET_ROUTE_PROBE_V4] },
      { command: 'route', args: ['-n', 'get', '-inet6', INTERNET_ROUTE_PROBE_V6] },
      parseMacRouteInterface,
    );
    return parseMacTunAdapters((await execImpl({ command: 'ifconfig', args: ['-a'] })).stdout, routed);
  }
  if (platform === 'linux') {
    const routed = await probeRouteDevices(
      execImpl,
      { command: 'ip', args: ['-o', 'route', 'get', INTERNET_ROUTE_PROBE_V4] },
      { command: 'ip', args: ['-o', '-6', 'route', 'get', INTERNET_ROUTE_PROBE_V6] },
      parseLinuxRouteDevice,
    );
    return parseLinuxTunAdapters((opts.netDevices ?? linuxNetDevices)(), routed, opts);
  }
  return { supported: false, adapters: [] };
}

/**
 * The TUN adapters another application has carrying this machine's Internet
 * traffic right now. Such a device cannot be taken over — it belongs to another
 * process — and two auto-routing TUNs fight over the default route and the
 * DNS hijack with no predictable winner, so a TUN enable is refused while one
 * is active. Run at enable time only, and only while this gateway's own TUN is
 * off — then every routed TUN adapter is someone else's. A probe that cannot
 * run answers "none seen": it protects against a conflict, and its own failure
 * must not refuse the feature.
 */
export async function foreignTunCapture(opts: TunAdapterProbeOptions = {}): Promise<TunAdapter[]> {
  try {
    const { adapters } = await listTunAdapters(opts);
    return adapters.filter((adapter) => adapter.defaultRoute && !adapter.own);
  } catch {
    return [];
  }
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
  const proxy = getRuntimeConfigRef()?.proxy;
  const endpoints = proxy?.endpoints;
  const primary = endpoints?.length ? (endpoints.find(item => item.primary) ?? endpoints[0]).url : proxy?.url;
  return primary ? tunUpstreamEndpointFor(primary, false) : undefined;
}

export function activeTunUpstreamUdpProxyUrl(): string | undefined {
  if (upstreamUdpProxyUrlOverride !== undefined) return upstreamUdpProxyUrlOverride ?? undefined;
  const proxy = getRuntimeConfigRef()?.proxy;
  const endpoints = proxy?.endpoints;
  const primary = endpoints?.length ? (endpoints.find(item => item.primary) ?? endpoints[0]).url : proxy?.url;
  return primary ? tunUpstreamEndpointFor(primary, true) : undefined;
}

function upstreamServesProxy(proxyUrl: string): boolean {
  // An explicit test override models a listener for the endpoint under test.
  // Live state is stricter: the rendered outbounds belong only to URLs
  // configured for this core, never an arbitrary endpoint.
  if (upstreamProxyUrlOverride !== undefined) return true;
  const proxy = getRuntimeConfigRef()?.proxy;
  if (proxy?.enabled !== true || proxy.mode === 'mihomo') return false;
  const target = proxyUrl.trim();
  return proxy.endpoints?.length
    ? proxy.endpoints.some(endpoint => endpoint.url.trim() === target)
    : (proxy.url || '').trim() === target;
}

function tunUpstreamEndpointFor(proxyUrl: string, udp: boolean): string | undefined {
  const override = udp ? upstreamUdpProxyUrlOverride : upstreamProxyUrlOverride;
  if (override !== undefined) return override ?? undefined;
  const port = readTunCaptureState()?.upstreamPort;
  const secret = activeMihomoSecret();
  if (!port || !secret || !upstreamServesProxy(proxyUrl)) return undefined;
  // Mihomo does not retain the authenticated username on UDP datagrams.
  // UDP ingress uses the primary endpoint; a separate primary-bound user makes
  // a change of primary fail authentication until the new config is loaded.
  if (udp) {
    const proxy = getRuntimeConfigRef()?.proxy;
    const endpoints = proxy?.endpoints;
    const primary = endpoints?.length ? (endpoints.find(item => item.primary) ?? endpoints[0]).url : proxy?.url;
    if (primary?.trim() !== proxyUrl.trim()) return undefined;
  }
  return mihomoTunUpstreamEndpoint(port, secret, proxyUrl, udp);
}

export type TunProxyEndpoint =
  | { mode: 'endpoint'; url: string }
  | { mode: 'blocked'; reason: 'tun-upstream-unavailable' };

/** Rewrite the FIRST hop to the sealed manual-outbound listener. Loopback
 *  endpoints are already outside TUN. A missing listener under a live marker
 *  is a refusal, never permission to dial the remote proxy directly. */
export function resolveTunProxyEndpoint(proxyUrl: string): TunProxyEndpoint {
  if (loopbackProxyUrl(proxyUrl)) return { mode: 'endpoint', url: proxyUrl };
  const upstream = tunUpstreamEndpointFor(proxyUrl, false);
  if (upstream && upstreamServesProxy(proxyUrl)) return { mode: 'endpoint', url: upstream };
  if (tunCaptureRequiresDirectBypass()) return { mode: 'blocked', reason: 'tun-upstream-unavailable' };
  return { mode: 'endpoint', url: proxyUrl };
}

export function resolveTunUdpProxyEndpoint(proxyUrl: string): TunProxyEndpoint {
  if (loopbackProxyUrl(proxyUrl)) return { mode: 'endpoint', url: proxyUrl };
  const upstream = tunUpstreamEndpointFor(proxyUrl, true);
  if (upstream && upstreamServesProxy(proxyUrl)) return { mode: 'endpoint', url: upstream };
  if (tunCaptureRequiresDirectBypass()) return { mode: 'blocked', reason: 'tun-upstream-unavailable' };
  return { mode: 'endpoint', url: proxyUrl };
}
