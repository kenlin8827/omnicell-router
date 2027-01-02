import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OS_PROXY_CMD_TIMEOUT_MS } from '../config/defaults.js';
import {
  canRequestElevation,
  elevationOutcomeFor,
  runCapturedCommand,
  winArgumentList,
  type CapturedRun,
} from '../egress-proxy/core-elevation.js';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { caCertPath } from './ca.js';
import { ingressProxyDataPath } from './data-dir.js';
import { liveIngressListenPorts } from './ports.js';
import { osCommandEnv } from '../utils/run-command.js';
import {
  checkTunAvailability,
  gatewayHasTunPrivilege,
  isTunRestoreInFlight,
  probeTunRuntime,
  readTunCaptureState,
  type TunUnavailableReason,
} from './global-tun.js';

/**
 * Machine-wide Global Proxy ownership for OCR's inbound ingress proxy.
 *
 * Global Proxy has ONE OCR target: the inbound ingress proxy. Any application
 * on the machine that honours the OS proxy traverses the ingress rule table
 * and follows each row's egress decision, so it rides the outbound proxy
 * through the same policy instead of reaching the outbound core's mixed port
 * directly (that listener is sealed with authentication).
 *
 * Model — snapshot-and-CLEAR (2026-12 amendment, ADR-0022; the ownership
 * question dropped from the exit later the same day): the OS proxy pointer is
 * ONE machine-wide resource, and a mode switch or an exit here must take
 * effect over whoever wrote it last — this gateway or another application
 * (Clash Verge, a corporate agent).
 *  - `enable` reads the CURRENT OS proxy settings (whatever they point at),
 *    snapshots them to `<ocrHome>/ingress-proxy/global-proxy.json`, then
 *    points the OS proxy at 127.0.0.1:<port> with a bypass list.
 *  - There is exactly ONE snapshot slot, and it always holds the PRE-OCR
 *    state. Re-enabling refreshes; a changed target rewrites the OS pointer
 *    while keeping the pre-OCR payload — it never re-reads the OS, whose
 *    values at that moment are ours.
 *  - `disable` CLEARS the OS proxy settings and deletes the snapshot — it
 *    never replays the snapshot. A verbatim restore could re-point the OS at
 *    a proxy that no longer runs, or clobber whatever another application
 *    re-asserted while the state read `stale`; the machine always leaves
 *    Global Proxy direct. The snapshot payload stays on disk (and is only
 *    removed once the clear succeeded) as the record of what was overwritten,
 *    and still feeds the retired-Clash boot restore below — that boot path is
 *    EXEMPT from this amendment.
 *  - Ownership is NOT asked on the way out. With no snapshot but a proxy
 *    another application set, `disable` clears that too: the operator asked
 *    for OCR's exit to take effect, and a no-op would leave the machine
 *    captured by something they just asked to leave. It is a no-op only when
 *    nothing is set and no snapshot exists — then there is nothing to write.
 *  - The snapshot file doubles as crash detection: if it exists while the OS
 *    no longer points at our target, the state reads `stale` and the console
 *    offers one-click clear.
 *
 * Snapshots written by the retired System Proxy module
 * (`ingress-proxy/system-proxy.json`) are still read as migration input and
 * rewritten to the new filename on the next write. A legacy snapshot that
 * owned the retired Clash mixed port is restored at sidecar start-up instead
 * of leaving the machine stranded on a sealed port.
 */

const exec = promisify(execFile);

const SNAPSHOT_FILE = 'global-proxy.json';
const LEGACY_SNAPSHOT_FILE = 'system-proxy.json';
/** The operator's chosen capture mode, kept independently of the ownership
 *  markers so a restart that cannot restore TUN can still tell the console the
 *  operator selected TUN and has not started it. */
const CHOSEN_MODE_FILE = 'global-proxy-mode.json';

export type GlobalProxyState = 'off' | 'on' | 'external' | 'stale' | 'unsupported' | 'unreadable';
/** Capture mechanism: OS proxy settings or the TUN capture layer. */
export type GlobalProxyMode = 'system-proxy' | 'tun';

export interface GlobalProxyTunInfo {
  /** This machine can activate TUN capture right now. */
  available: boolean;
  reason?: TunUnavailableReason;
  /** How the core gets the privilege TUN needs (ADR-0065): the gateway
   *  already has it, or enabling TUN asks for it through the privileged core
   *  supervisor. `none` while capture is unavailable. */
  elevation: 'granted' | 'prompt' | 'none';
  /** TUN capture is active in the running core right now. */
  active: boolean;
  /** A TUN capture marker exists (active or awaiting restore). */
  configured: boolean;
  /** The operator's chosen capture mode is TUN. Unlike `configured`, this
   *  survives a restart that could not restore capture (declined consent,
   *  unavailable TUN, failed start) until the operator clears or switches
   *  modes, so the console can point back to the Global Proxy page. */
  selected: boolean;
  /** An automatic restore of the chosen TUN mode is in flight (boot resume or
   *  watchdog heal) — it may be waiting on the OS consent dialog, so the
   *  console must not read `selected && !active` as a finished failure. */
  restoring: boolean;
  ingressPort?: number;
  directPort?: number;
}

export interface GlobalProxyStatus {
  platform: NodeJS.Platform;
  supported: boolean;
  /** Mode currently owning the machine-wide capture, if any. */
  mode: GlobalProxyMode;
  /** Modes this build can activate on this machine. */
  availableModes: GlobalProxyMode[];
  state: GlobalProxyState;
  /** OS proxy server currently configured, when readable. */
  currentServer?: string;
  /** Sanitized OS read failure when the proxy state could not be inspected. */
  readError?: string;
  /** The server WE would set / have set. */
  targetServer?: string;
  /** Loopback SOCKS5 server written into the OS settings alongside HTTP(S). */
  socksServer?: string;
  override?: string;
  caPath: string;
  /** Present when OCR owns (or owned) the OS proxy — the pre-OCR record
   *  (informational; the clear action never replays it). */
  snapshot?: GlobalProxySnapshot;
  /** TUN capture availability / ownership facts. */
  tun?: GlobalProxyTunInfo;
}

interface WinSnapshot {
  ProxyEnable: number;
  ProxyServer: string;
  ProxyOverride: string;
  AutoConfigURL: string;
}
export interface MacServiceSnapshot {
  service: string;
  web: { enabled: boolean; host: string; port: number };
  secure: { enabled: boolean; host: string; port: number };
  socks?: { enabled: boolean; host: string; port: number };
  bypass: string[];
}
export interface GnomeSnapshot {
  mode: string;
  http: { host: string; port: number };
  https: { host: string; port: number };
  socks?: { host: string; port: number };
  ignoreHosts: string[];
  /** False when `ignore-hosts` could not be understood. A restore must then
   *  leave the key alone instead of writing an empty list over it. */
  ignoreHostsParsed?: boolean;
}
export interface GlobalProxySnapshot {
  platform: NodeJS.Platform;
  setAt: number;
  targetServer: string;
  win?: WinSnapshot;
  mac?: MacServiceSnapshot[];
  gnome?: GnomeSnapshot;
}

const snapshotPath = (file = SNAPSHOT_FILE): string => ingressProxyDataPath(file);

function parseSnapshot(raw: string): GlobalProxySnapshot | undefined {
  try {
    const parsed = JSON.parse(raw) as GlobalProxySnapshot & { owner?: unknown };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.targetServer !== 'string') return undefined;
    const { owner: _owner, ...snapshot } = parsed;
    return snapshot;
  } catch {
    return undefined;
  }
}

function readSnapshot(): GlobalProxySnapshot | undefined {
  for (const file of [SNAPSHOT_FILE, LEGACY_SNAPSHOT_FILE]) {
    try {
      const parsed = parseSnapshot(fs.readFileSync(snapshotPath(file), 'utf8'));
      if (parsed) return parsed;
    } catch {}
  }
  return undefined;
}

function writeSnapshot(s: GlobalProxySnapshot): void {
  fs.mkdirSync(ingressProxyDataPath(), { recursive: true });
  fs.writeFileSync(snapshotPath(), JSON.stringify(s, null, 2));
  try {
    fs.unlinkSync(snapshotPath(LEGACY_SNAPSHOT_FILE));
  } catch {}
}

function clearSnapshot(): void {
  for (const file of [SNAPSHOT_FILE, LEGACY_SNAPSHOT_FILE]) {
    try {
      fs.unlinkSync(snapshotPath(file));
    } catch {}
  }
}

let cachedChosenMode: { path: string; mode: GlobalProxyMode | null } | null = null;

export function readChosenGlobalProxyMode(): GlobalProxyMode | null {
  const file = ingressProxyDataPath(CHOSEN_MODE_FILE);
  if (cachedChosenMode?.path === file) return cachedChosenMode.mode;
  let mode: GlobalProxyMode | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; mode?: unknown };
    if (raw && raw.version === 1 && (raw.mode === 'tun' || raw.mode === 'system-proxy')) {
      mode = raw.mode;
    }
  } catch {
    mode = null;
  }
  cachedChosenMode = { path: file, mode };
  return mode;
}

export function writeChosenGlobalProxyMode(mode: GlobalProxyMode): void {
  const file = ingressProxyDataPath(CHOSEN_MODE_FILE);
  fs.mkdirSync(ingressProxyDataPath(), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, mode }, null, 2), 'utf8');
  renameWithRetry(tmp, file);
  cachedChosenMode = { path: file, mode };
}

export function clearChosenGlobalProxyMode(): void {
  const file = ingressProxyDataPath(CHOSEN_MODE_FILE);
  try {
    fs.unlinkSync(file);
  } catch {}
  cachedChosenMode = { path: file, mode: null };
}

/** Cheap check for residue of the system-proxy capture mode: an ownership
 *  snapshot (canonical or legacy) on disk. The TUN watchdog runs once every
 *  few seconds, so it consults this instead of reading the OS proxy settings
 *  on every tick. */
export function hasSystemProxySnapshot(): boolean {
  return readSnapshot() !== undefined;
}

/** Loopback + the rule table's literal `direct` hosts, in the platform's own
 *  bypass syntax. `<local>` is WinINET-only: macOS `networksetup` and GNOME
 *  `ignore-hosts` ignore it, and both need explicit IPv6 loopback. GNOME also
 *  gets the loopback CIDR in the spelling its own schema default uses
 *  (`127.0.0.0/8`) — `127.0.0.1/8` only matches if the resolver masks the
 *  address, which is not guaranteed. UI display and OS writes share this ONE
 *  list so the shown override is never a lie. */
export function buildPlatformBypassHosts(bypassList: string[], platform: NodeJS.Platform): string[] {
  const hosts = platform === 'win32'
    ? ['localhost', '127.0.0.1', '<local>']
    : platform === 'darwin'
      ? ['localhost', '127.0.0.1', '::1']
      : ['localhost', '127.0.0.1', '127.0.0.0/8', '::1'];
  for (const h of bypassList) {
    if (h && h !== '<local>' && !hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

/** Loopback + the rule table's literal `direct` hosts, in the platform's override syntax. */
export function buildOverride(bypassList: string[], platform: NodeJS.Platform): string {
  const hosts = buildPlatformBypassHosts(bypassList, platform);
  return platform === 'win32' ? hosts.join(';') : JSON.stringify(hosts);
}

/**
 * What an enable call does with the snapshot slot:
 *  - `snapshot` — no snapshot yet, so the current OS settings ARE the user's
 *    and must be recorded before we overwrite them;
 *  - `refresh` — we already point the OS at this exact endpoint; re-enabling
 *    must NOT re-read the snapshot slot (the OS now holds OUR value);
 *  - `repoint` — we own a different target; rewrite the OS pointer while
 *    keeping the PRE-OCR payload untouched.
 */
export type GlobalProxyPlan = 'snapshot' | 'refresh' | 'repoint';

export function planGlobalProxyAction(
  snapshot: Pick<GlobalProxySnapshot, 'targetServer'> | undefined,
  targetServer: string,
): GlobalProxyPlan {
  if (!snapshot) return 'snapshot';
  return snapshot.targetServer === targetServer ? 'refresh' : 'repoint';
}

/* ── win32 ─────────────────────────────────────────────────────────────── */

// Relative to [Microsoft.Win32.Registry]::CurrentUser (no `HKCU\` prefix).
const WIN_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/**
 * Test-only redirect of EVERY WinINET operation (read / set / clear / restore).
 *
 * Without it, a suite that drives the real `/api/admin/proxy/global/exit` route
 * reaches `winClear()` against the operator's actual Internet Settings and
 * deletes their `ProxyServer` / `ProxyOverride` / `AutoConfigURL` — a routine
 * `bun test` would cut a machine off its corporate PAC. Production never sets
 * this, and pointing it at the real key is refused so a test cannot "isolate"
 * itself back onto the destructive path.
 */
let winKeyPathOverride: string | undefined;

/** Canonical form of a .NET Registry CurrentUser relative key, matching the
 *  way `[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey` resolves paths. */
function normalizeWinRegKeyPath(keyPath: string): string {
  return keyPath.trim()
    .replace(/^(?:HKCU|HKEY_CURRENT_USER)\\+/i, '')
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

const WIN_KEY_CANONICAL = normalizeWinRegKeyPath(WIN_KEY);

export function setWinProxyKeyPathForTests(keyPath: string | undefined): void {
  if (keyPath !== undefined) {
    const normalized = normalizeWinRegKeyPath(keyPath);
    // Check the key itself and its ancestors/descendants: a trailing separator
    // still opens the real Internet Settings key, and a parent or child could
    // reach it through registry redirection or a shared subkey.
    if (!normalized || normalized === WIN_KEY_CANONICAL
      || normalized.startsWith(`${WIN_KEY_CANONICAL}\\`)
      || WIN_KEY_CANONICAL.startsWith(`${normalized}\\`)) {
      throw new Error('setWinProxyKeyPathForTests must not target the real Internet Settings key');
    }
  }
  winKeyPathOverride = keyPath;
}

function activeWinKey(): string {
  return winKeyPathOverride ?? WIN_KEY;
}

/**
 * Normalize the Windows Internet Settings into the single server the OS is
 * ACTUALLY using:
 *   - `ProxyEnable=0` means the `ProxyServer` value is stale → nothing;
 *   - `AutoConfigURL` (PAC) wins over the manual server when present;
 *   - WinINET's per-scheme form (`http=host:port;https=host:port`) reduces to
 *     one `host:port` (https preferred) so ownership comparison and the port
 *     label see a real endpoint.
 */
export function normalizeProxyServer(raw: string, enabled: number, pac: string): string | undefined {
  if (pac.trim()) return pac.trim();
  if (!enabled) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  const https = /(?:^|;)https=([^;]+)/i.exec(value)?.[1];
  const http = /(?:^|;)http=([^;]+)/i.exec(value)?.[1];
  return (https || http || value.split(';')[0]).trim() || undefined;
}

/**
 * WinINET access uses PowerShell's .NET `[Microsoft.Win32.Registry]` instead of
 * spawning `reg.exe`:
 *  - `reg.exe` is on this machine's security Program Blacklist, so spawning it
 *    fails with `EPERM: operation not permitted, uv_spawn 'reg'` even when the
 *    registry key itself is writable (observed in gateway.log);
 *  - structured JSON removes the text-parsing hazard where a `\s+` regex
 *    crossed lines on empty registry values and corrupted the pre-OCR snapshot;
 *  - no empty command-line `/d ""` argument, no locale-dependent `reg.exe`
 *    error strings, and it works identically in Node and Bun.
 *  The same `powershell` executable is already used by
 *  `cleanupMachineProxySettings()` on win32, so this adds no new runtime
 *  dependency. macOS uses `networksetup`, Linux GNOME uses `gsettings`.
 */
const WIN_PROXY_PS = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  // A read must not need write access: an ACL-restricted Internet Settings key
  // would otherwise break status polling, where `readCurrentServer` swallows the
  // failure and the state misreports `off`.
  '$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:OCR_WIN_REG_KEY,($env:OCR_WIN_REG_WRITE -eq \'1\'))',
  'if(-not $k){ throw "registry key not found: $env:OCR_WIN_REG_KEY" }',
  'try {',
  '  $op=$env:OCR_WIN_REG_OP',
  "  if($op -eq 'read'){",
  '    $o=[ordered]@{}',
  "    foreach($n in @('ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL')){",
  '      $v=$k.GetValue($n,$null)',
  "      if($null -eq $v){ $o[$n]= if($n -eq 'ProxyEnable'){0}else{''} }",
  "      else { $o[$n]= if($n -eq 'ProxyEnable'){ [int]$v }else{ [string]$v } }",
  '    }',
  '    $o | ConvertTo-Json -Compress',
  "  } elseif($op -eq 'set' -or $op -eq 'clear' -or $op -eq 'restore'){",
  "    if($op -eq 'set' -or $op -eq 'restore'){",
  '      $p=$env:OCR_WIN_REG_JSON | ConvertFrom-Json',
  // ConvertFrom-Json emits $null on empty/whitespace input without terminating:
  // refuse it so a missing payload can never be mistaken for a clear.
  "      if($null -eq $p -or $p -isnot [pscustomobject]){ throw 'invalid WinINET payload' }",
  '    }',
  "    if($op -eq 'set'){",
  "      $k.SetValue('ProxyEnable',1,[Microsoft.Win32.RegistryValueKind]::DWord)",
  "      $k.SetValue('ProxyServer',[string]$p.server,[Microsoft.Win32.RegistryValueKind]::String)",
  "      $k.SetValue('ProxyOverride',[string]$p.override,[Microsoft.Win32.RegistryValueKind]::String)",
  "      if($null -ne $k.GetValue('AutoConfigURL',$null)){ $k.DeleteValue('AutoConfigURL',$false) }",
  "    } elseif($op -eq 'restore'){",
  "      $k.SetValue('ProxyEnable',[int]$p.ProxyEnable,[Microsoft.Win32.RegistryValueKind]::DWord)",
  // An empty value means the snapshot recorded none, so the value is REMOVED —
  // leaving a PAC behind would keep routing traffic after a restore that never
  // claimed one, exactly as a stale ProxyServer would.
  "      foreach($n in @('ProxyServer','ProxyOverride','AutoConfigURL')){",
  '        $v=[string]$p.$n',
  "        if($v -ne ''){ $k.SetValue($n,$v,[Microsoft.Win32.RegistryValueKind]::String) }",
  "        elseif($null -ne $k.GetValue($n,$null)){ $k.DeleteValue($n,$false) }",
  '      }',
  '    } else {',
  "      $k.SetValue('ProxyEnable',0,[Microsoft.Win32.RegistryValueKind]::DWord)",
  "      foreach($n in @('ProxyServer','ProxyOverride','AutoConfigURL')){",
  '        if($null -ne $k.GetValue($n,$null)){ $k.DeleteValue($n,$false) }',
  '      }',
  '    }',
  "    '{\"ok\":true}'",
  '  } else { throw "unknown op: $op" }',
  '} finally { $k.Close() }',
].join('\n');

export interface WinProxyInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Build the PowerShell invocation for a WinINET read/set/clear. `keyPath`
 *  defaults to the ACTIVE key (production Internet Settings, or whatever
 *  `setWinProxyKeyPathForTests` redirected to) and is overridable so a suite can
 *  exercise the real .NET registry path against a throwaway HKCU key. */
export function winProxyPsArgs(
  op: 'read' | 'set' | 'clear' | 'restore',
  payload?: Record<string, unknown>,
  keyPath = activeWinKey(),
): WinProxyInvocation {
  const needsPayload = op === 'set' || op === 'restore';
  if (needsPayload && (!payload || typeof payload !== 'object' || Array.isArray(payload))) {
    throw new Error(`WinINET ${op} requires an object payload`);
  }
  // PowerShell needs only the OS runtime variables (`osCommandEnv`) — never
  // provider tokens or other gateway secrets from process.env.
  const env: NodeJS.ProcessEnv = {
    ...osCommandEnv(),
    OCR_WIN_REG_KEY: keyPath,
    OCR_WIN_REG_OP: op,
    OCR_WIN_REG_WRITE: op === 'read' ? '0' : '1',
  };
  if (payload) env.OCR_WIN_REG_JSON = JSON.stringify(payload);
  return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_PROXY_PS], env };
}

/** Serialize WinINET PowerShell operations: status polls every 5 s while an
 *  enable/exit runs read -> write -> read-back -> snapshot, and interleaving
 *  those processes can make ownership see another op's state. */
let winOpQueue: Promise<unknown> = Promise.resolve();

function serializeWinOp<T>(op: () => Promise<T>): Promise<T> {
  const next = winOpQueue.then(op, op);
  winOpQueue = next.catch(() => {});
  return next;
}

/** Parse the JSON emitted by the PowerShell `read` op into a WinSnapshot. */
export function parseWinProxyRead(stdout: string): WinSnapshot & { _server?: string } {
  const text = String(stdout).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`WinINET read returned unusable output: ${text.slice(0, 200) || '<empty>'}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`WinINET read returned unusable output: ${text.slice(0, 200) || '<empty>'}`);
  }
  const parsed = raw as Partial<WinSnapshot>;
  const ProxyEnable = Number(parsed.ProxyEnable) || 0;
  const ProxyServer = typeof parsed.ProxyServer === 'string' ? parsed.ProxyServer : '';
  const ProxyOverride = typeof parsed.ProxyOverride === 'string' ? parsed.ProxyOverride : '';
  const AutoConfigURL = typeof parsed.AutoConfigURL === 'string' ? parsed.AutoConfigURL : '';
  return {
    ProxyEnable,
    ProxyServer,
    ProxyOverride,
    AutoConfigURL,
    _server: normalizeProxyServer(ProxyServer, ProxyEnable, AutoConfigURL),
  };
}

async function winPs(op: 'read' | 'set' | 'clear' | 'restore', payload?: Record<string, unknown>): Promise<string> {
  return serializeWinOp(async () => {
    const inv = winProxyPsArgs(op, payload);
    const { stdout } = await exec(inv.command, inv.args, { env: inv.env, windowsHide: true, timeout: OS_PROXY_CMD_TIMEOUT_MS });
    return String(stdout);
  });
}

async function winRead(): Promise<WinSnapshot & { _server?: string }> {
  return parseWinProxyRead(await winPs('read'));
}

async function winSet(server: string, override: string): Promise<void> {
  await winPs('set', { server, override });
}

/**
 * WinINET per-scheme ProxyServer string: HTTP + HTTPS point at the HTTP
 * ingress listener, SOCKS at the SOCKS5 listener so SOCKS-aware applications
 * get raw TCP + UDP through the same rule table.
 */
export function winProxyServerString(targetServer: string, socksServer?: string): string {
  const schemes = `http=${targetServer};https=${targetServer}`;
  return socksServer ? `${schemes};socks=${socksServer}` : schemes;
}

async function winRestore(s: WinSnapshot): Promise<void> {
  await winPs('restore', { ...s });
}

/** One bounded diagnostic line for operator logs and console error details.
 *  PowerShell stderr carries localized parser decoration (mojibake under a
 *  non-UTF8 console codepage) and exec errors carry the entire multiline
 *  script; registry values may contain a corporate PAC URL or credentials.
 *  None of those belong in an HTTP response body. */
export function sanitizeOsProxyDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const stderr = err !== null && typeof err === 'object' && 'stderr' in err ? err.stderr : undefined;
  const source = (stderr === undefined || stderr === null ? '' : String(stderr).trim()) || raw;
  const first = source.split(/\r?\n/).map(l => l.trim()).find(Boolean) || 'OS proxy command failed';
  // Drop PowerShell's "At line:... / CategoryInfo / FullyQualifiedErrorId" padding.
  const withoutDecoration = first
    .replace(/^(?:(?![\w.-]+:\/\/)[\w.-]+(?:\s+[\w.-]+)?\s*:\s*)+/, '')
    .trim() || first;
  // Registry values may carry a corporate PAC URL or `user:pass@` credentials.
  // WinINET stores auth without a scheme, so the bare form is redacted too.
  const redacted = withoutDecoration
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi, '$1<redacted>@')
    .replace(/([^\s/:@]+):([^\s/@]+)@(?=[^\s/@])/g, '<redacted>@');
  return redacted.slice(0, 160).replace(/[\x00-\x1f\x7f]/g, ' ');
}

/** Wipe the OS proxy settings outright: proxy off, string values deleted, and
 *  any PAC the OS picked up while we owned the pointer removed with them.
 *  Verifies the resulting state so a partial clear never looks like a success. */
async function winClear(): Promise<void> {
  try {
    await winPs('clear');
  } catch (err) {
    throw new Error(`WinINET clear failed: ${sanitizeOsProxyDetail(err)}`);
  }
  const after = await winRead();
  if (after.ProxyEnable !== 0 || after.ProxyServer.trim() || after.ProxyOverride.trim() || after.AutoConfigURL.trim()) {
    // Report only WHICH values remain, never their contents: a PAC URL or
    // proxy credentials can live in those registry fields.
    const remaining = [
      after.ProxyEnable !== 0 ? 'ProxyEnable' : '',
      after.ProxyServer.trim() ? 'ProxyServer' : '',
      after.ProxyOverride.trim() ? 'ProxyOverride' : '',
      after.AutoConfigURL.trim() ? 'AutoConfigURL' : '',
    ].filter(Boolean).join(', ');
    throw new Error(`WinINET still has proxy settings after clear (${remaining})`);
  }
}

/** Machine-level proxy leftovers a reset clears (both cases matter: Windows
 *  env names are case-insensitive, but other tools read either spelling).
 *  macOS and Linux read them case-sensitively, so BOTH spellings are probed
 *  there too. */
const PROXY_ENV_NAMES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'FTP_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy', 'no_proxy',
];

/** The names as one PowerShell array literal. Every script that rides
 *  through the elevated launcher is ONE line of SINGLE quotes only —
 *  it survives as a single `Start-Process -ArgumentList` element, where
 *  only double quotes group (the ADR-0065 quoting rule). */
const PS_ENV_NAMES = `@(${PROXY_ENV_NAMES.map(n => `'${n}'`).join(',')})`;

/** Which of the names are set, per scope: one `set|<scope>|<name>` line
 *  per present value. The probe decides whether a consent dialog is
 *  worth showing at all — nothing privileged to clear, no prompt. */
const WIN_ENV_PROBE_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  `$names=${PS_ENV_NAMES}`,
  '$out=@()',
  "foreach($s in @('User','Machine')){ foreach($n in $names){ $v=[Environment]::GetEnvironmentVariable($n,$s); if(-not [string]::IsNullOrEmpty($v)){ $out += ('set|'+$s+'|'+$n) } } }",
  '$out -join [char]10',
].join('; ');

/** Delete the proxy variables from the given scopes (HKCU\Environment for
 *  User, HKLM for Machine — the caller only ever passes scopes this
 *  process is entitled to write). One line, single quotes only.
 *  Reports `removed|<scope>|<name>` / `failed|...` per PRESENT value.
 *  [Environment]::SetEnvironmentVariable broadcasts WM_SETTINGCHANGE so
 *  Explorer and new shells pick up the removal. */
export function winEnvCleanupPs(scopes: readonly string[]): string {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    `$names=${PS_ENV_NAMES}`,
    '$out=@()',
    `foreach($s in @(${scopes.map(s => `'${s}'`).join(',')})){ foreach($n in $names){ $v=[Environment]::GetEnvironmentVariable($n,$s); if([string]::IsNullOrEmpty($v)){ continue }; try { [Environment]::SetEnvironmentVariable($n,$null,$s); $a=[Environment]::GetEnvironmentVariable($n,$s); $out += if([string]::IsNullOrEmpty($a)){('removed|'+$s+'|'+$n)}else{('failed|'+$s+'|'+$n)} } catch { $out += ('failed|'+$s+'|'+$n) } } }`,
    '$out -join [char]10',
  ].join('; ');
}

/** The privileged one-shot (ADR-0065): delete the Machine-scope proxy
 *  variables and reset WinHTTP in one consent. The verdict comes from a
 *  fresh read-back, never from this script's output. */
const WIN_PRIVILEGED_CLEANUP_PS = [
  "$ErrorActionPreference='Continue'",
  `$names=${PS_ENV_NAMES}`,
  "foreach($n in $names){ $v=[Environment]::GetEnvironmentVariable($n,'Machine'); if([string]::IsNullOrEmpty($v)){ continue }; try { [Environment]::SetEnvironmentVariable($n,$null,'Machine') } catch { } }",
  'netsh winhttp reset proxy *> $null',
  'exit 0',
].join('; ');

export interface CleanupCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** The direct privileged run — for a gateway that already holds the
 *  administrator, so no consent is needed. */
export function winPrivilegedCleanupCommand(): CleanupCommand {
  return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_PRIVILEGED_CLEANUP_PS] };
}

/** The launcher the unprivileged gateway runs: asks for the consent and
 *  waits. On a refusal it prints the same `ERR=…|NATIVE=…` line the
 *  core-elevation launcher does, so the one classifier tells the
 *  operator's "no" from a session that cannot even ask. */
export function winElevatedCleanupCommand(): CleanupCommand {
  const argumentList = winArgumentList(['-NoProfile', '-NonInteractive', '-Command', WIN_PRIVILEGED_CLEANUP_PS]);
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList ${argumentList} -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    '  "EXIT=" + $p.ExitCode',
    '} catch {',
    '  $i = $_.Exception.InnerException',
    '  $hr = if ($i) { $i.HResult } else { $_.Exception.HResult }',
    '  $native = if ($i -and $i.NativeErrorCode) { $i.NativeErrorCode } else { 0 }',
    '  $type = if ($i) { $i.GetType().FullName } else { $_.Exception.GetType().FullName }',
    '  "ERR=" + $hr + "|NATIVE=" + $native + "|TYPE=" + $type + "|" + $_.Exception.Message',
    '  exit 1',
    '}',
  ].join('\n');
  return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps] };
}

/** Parse the env probe output: which names are set per scope. Pure. */
export function parseWinEnvProbe(stdout: string): { user: string[]; machine: string[] } {
  const user: string[] = [];
  const machine: string[] = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const [action, scope, name] = line.trim().split('|');
    if (action !== 'set' || !scope || !name) continue;
    if (scope === 'User') user.push(name);
    else if (scope === 'Machine') machine.push(name);
  }
  return { user, machine };
}

export type CleanupElevation = 'none' | 'granted' | 'declined' | 'unavailable';

export interface MachineProxyCleanupResult {
  /** Settings that were present and are now cleared (e.g. `User HTTP_PROXY`, `WinINET`). */
  cleared: string[];
  /** Present but left alone (needs elevation, or the consent was
   *  declined / could not be shown). */
  skipped: string[];
  failed: string[];
  /** How the privileged part got its privilege: nothing needed it
   *  (`none`), the operator consented (`granted`), declined the dialog
   *  (`declined`) or the session cannot show one (`unavailable`). */
  elevation: CleanupElevation;
  /** What the operator can run by hand to finish what is left over —
   *  commands for THIS platform, in an administrator / root terminal
   *  where one is needed. Filled only when something is left behind, so
   *  an empty list means the machine is clean. */
  manual: string[];
}


/** The commands that finish what this run could not. Platform knowledge
 *  stays here — one place builds both the automated path and the manual
 *  one — and nothing is offered when the machine is clean. */
function fillManualCommands(
  platform: 'win32' | 'darwin' | 'linux',
  result: MachineProxyCleanupResult,
  macDirty: readonly string[] = [],
): MachineProxyCleanupResult {
  const left = [...result.skipped, ...result.failed];
  if (!left.length) return result;
  const has = (re: RegExp): boolean => left.some(label => re.test(label));
  if (platform === 'win32') {
    // The whole set at once: setting an unset name to $null is a no-op, so
    // the command is safe to paste even when only one name was reported.
    if (has(/^Machine /)) {
      result.manual.push(`powershell -NoProfile -Command "foreach($n in ${PS_ENV_NAMES}){ [Environment]::SetEnvironmentVariable($n,$null,'Machine') }"`);
    }
    if (has(/^WinHTTP$/)) result.manual.push('netsh winhttp reset proxy');
  } else if (platform === 'darwin') {
    if (has(/^macOS proxy$/)) {
      for (const svc of macDirty) {
        const q = shellSingleQuote(svc);
        result.manual.push(
          `networksetup -setwebproxystate ${q} off; networksetup -setsecurewebproxystate ${q} off; networksetup -setsocksfirewallproxystate ${q} off`,
        );
      }
    }
  } else {
    if (has(/^GNOME proxy$/)) result.manual.push("gsettings set org.gnome.system.proxy mode 'none'");
    const envLeft = left.filter(label => (PROXY_ENV_NAMES as readonly string[]).includes(label));
    if (envLeft.length || has(/^Environment$/)) {
      const names = envLeft.length ? envLeft.join(' ') : PROXY_ENV_NAMES.join(' ');
      result.manual.push(`systemctl --user unset-environment ${names}`);
    }
  }
  return result;
}

export interface MachineCleanupDeps {
  platform?: NodeJS.Platform;
  /** Whether this gateway already holds the administrator/root, so no
   *  consent is needed. Default: the TUN privilege probe. */
  elevated?: () => Promise<boolean>;
  /** Whether this session can show the consent at all. Default: `canRequestElevation`. */
  canAsk?: () => boolean;
  /** Run one OS command, captured. Default: the sandboxed OS exec. */
  run?: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  /** Run the consent launcher. Injectable so no suite ever raises a real
   *  consent dialog. Default: `runCapturedCommand` from core-elevation. */
  runLauncher?: (command: CleanupCommand) => Promise<CapturedRun>;
  /** WinINET clear-and-verify (Windows). Injectable so a suite never
   *  touches the operator's real Internet Settings; resolves to whether
   *  the key WAS dirty. Default: `winClear` behind a read. */
  winInet?: () => Promise<boolean>;
  /** macOS service snapshot. Default: `macReadAllServices`. */
  macSnapshots?: () => Promise<MacServiceSnapshot[]>;
  /** macOS clear of the named services. Default: `macClear`. */
  macClearServices?: (services: string[]) => Promise<void>;
  /** GNOME settings read (Linux). Default: `gnomeRead`. */
  gnomeSnapshot?: () => Promise<GnomeSnapshot>;
  /** GNOME clear (Linux). Default: `gnomeClear`. */
  gnomeClearSettings?: () => Promise<void>;
}

let cleanupDepsOverride: MachineCleanupDeps | null = null;

/** Tests only: answer the probes, the privilege and the launcher
 *  without touching a machine. */
export function setMachineCleanupDepsForTests(deps: MachineCleanupDeps | null): void {
  cleanupDepsOverride = deps;
}

/** Parse the PowerShell env-cleanup output: one `action|scope|name` per line. */
export function parseEnvProxyCleanup(stdout: string): { cleared: string[]; skipped: string[]; failed: string[] } {
  const cleared: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [action, scope, name] = line.trim().split('|');
    if (!action || !scope || !name) continue;
    const label = `${scope} ${name}`;
    if (action === 'removed') cleared.push(label);
    else if (action === 'skipped') skipped.push(label);
    else if (action === 'failed') failed.push(label);
  }
  return { cleared, skipped, failed };
}

function defaultCleanupRun(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return exec(command, args, {
    env: osCommandEnv(),
    windowsHide: process.platform === 'win32',
    timeout: OS_PROXY_CMD_TIMEOUT_MS,
  });
}

function cleanupRun(deps: MachineCleanupDeps): (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }> {
  return deps.run ?? defaultCleanupRun;
}

async function clearWinInetAndVerify(): Promise<boolean> {
  const snap = await winRead();
  const dirty = snap.ProxyEnable !== 0 || Boolean(snap.ProxyServer.trim()) || Boolean(snap.AutoConfigURL.trim());
  await winClear();
  return dirty;
}

async function cleanupWindows(
  deps: MachineCleanupDeps,
): Promise<MachineProxyCleanupResult> {
  const run = cleanupRun(deps);
  const result: MachineProxyCleanupResult = { cleared: [], skipped: [], failed: [], elevation: 'none', manual: [] };
  // User-scope env vars and WinINET are user-level: no consent. The
  // scripts self-report which values were present.
  try {
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', winEnvCleanupPs(['User'])]);
    const env = parseEnvProxyCleanup(String(stdout));
    result.cleared.push(...env.cleared);
    result.skipped.push(...env.skipped);
    result.failed.push(...env.failed);
  } catch {
    result.failed.push('Environment');
  }
  try {
    const wasDirty = await (deps.winInet ?? clearWinInetAndVerify)();
    if (wasDirty) result.cleared.push('WinINET');
  } catch {
    result.failed.push('WinINET');
  }

  // The privileged part asks only when something is there: a probe
  // that cannot answer keeps its item out of any prompt and out of
  // the cleared set — `skipped` is the honest bucket.
  let machineSet: string[] | null = null;
  try {
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_ENV_PROBE_PS]);
    machineSet = parseWinEnvProbe(String(stdout)).machine;
  } catch {
    machineSet = null;
    result.skipped.push('Machine environment');
  }
  let winhttpDirty = false;
  try {
    const { stdout } = await run('netsh', ['winhttp', 'show', 'proxy']);
    // `show proxy` localizes its "direct access" line, but any configured
    // proxy names a host:port — that port regex is locale-independent.
    winhttpDirty = /:\d{2,5}\b/.test(String(stdout));
  } catch {
    result.skipped.push('WinHTTP');
  }
  const privilegedDirty = (machineSet?.length ?? 0) > 0 || winhttpDirty;
  if (!privilegedDirty) return fillManualCommands('win32', result);

  const markSkipped = (): void => {
    for (const name of machineSet ?? []) result.skipped.push(`Machine ${name}`);
    if (winhttpDirty) result.skipped.push('WinHTTP');
  };

  const elevated = await (deps.elevated ?? gatewayHasTunPrivilege)();
  if (elevated) {
    // Already holding the administrator: the privileged command runs
    // directly, and no consent is ever shown.
    try {
      await run('powershell', winPrivilegedCleanupCommand().args);
    } catch {
      // The read-back below reports the truth either way.
    }
  } else {
    if (!(deps.canAsk ?? canRequestElevation)()) {
      result.elevation = 'unavailable';
      markSkipped();
      return fillManualCommands('win32', result);
    }
    let runResult: CapturedRun;
    try {
      runResult = await (deps.runLauncher ?? runCapturedCommand)(winElevatedCleanupCommand());
    } catch {
      result.elevation = 'unavailable';
      markSkipped();
      return fillManualCommands('win32', result);
    }
    const verdict = elevationOutcomeFor('win32', runResult);
    if (verdict.outcome !== 'granted') {
      // The operator's "no" — or a session that cannot even ask —
      // leaves the items untouched, never half-cleared.
      result.elevation = verdict.outcome;
      markSkipped();
      return fillManualCommands('win32', result);
    }
  }
  result.elevation = 'granted';
  // Read back: the verdict comes from the machine, never the exit code.
  if (machineSet?.length) {
    let after: string[];
    try {
      const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_ENV_PROBE_PS]);
      after = parseWinEnvProbe(String(stdout)).machine;
    } catch {
      after = machineSet; // unreadable: report the honest failure
    }
    for (const name of machineSet) {
      const label = `Machine ${name}`;
      if (after.includes(name)) {
        if (!result.failed.includes(label)) result.failed.push(label);
      } else if (!result.cleared.includes(label)) {
        result.cleared.push(label);
      }
    }
  }
  if (winhttpDirty) {
    try {
      const { stdout } = await run('netsh', ['winhttp', 'show', 'proxy']);
      if (/:\d{2,5}\b/.test(String(stdout))) result.failed.push('WinHTTP');
      else result.cleared.push('WinHTTP');
    } catch {
      result.failed.push('WinHTTP');
    }
  }
  return fillManualCommands('win32', result);
}

async function cleanupMacos(
  deps: MachineCleanupDeps,
): Promise<MachineProxyCleanupResult> {
  const run = cleanupRun(deps);
  const result: MachineProxyCleanupResult = { cleared: [], skipped: [], failed: [], elevation: 'none', manual: [] };
  // User launchd environment: unprivileged.
  try {
    const set: string[] = [];
    for (const name of PROXY_ENV_NAMES) {
      const { stdout } = await run('launchctl', ['getenv', name]);
      if (String(stdout).trim() !== '') set.push(name);
    }
    for (const name of set) {
      try {
        await run('launchctl', ['unsetenv', name]);
        const { stdout } = await run('launchctl', ['getenv', name]);
        if (String(stdout).trim() === '') result.cleared.push(name);
        else result.failed.push(name);
      } catch {
        result.failed.push(name);
      }
    }
  } catch {
    result.failed.push('Environment');
  }
  // OS proxy settings: `networksetup` writes need the admin group;
  // an administrator runs them directly, anyone else gets ONE
  // authorization dialog for the whole set.
  const snapshots = deps.macSnapshots ?? macReadAllServices;
  const clearServices = deps.macClearServices ?? macClear;
  let dirty: string[] = [];
  try {
    invalidateMacReadCache();
    dirty = macDirtyServices(await snapshots());
  } catch {
    dirty = [];
  }
  if (!dirty.length) return fillManualCommands('darwin', result, dirty);
  const markSkipped = (): void => {
    result.skipped.push('macOS proxy');
  };
  let isAdmin = false;
  try {
    isAdmin = sessionUserIsAdmin(String((await run('id', ['-Gn'])).stdout));
  } catch {
    isAdmin = false;
  }
  if (isAdmin) {
    try {
      await clearServices(dirty);
      result.cleared.push('macOS proxy');
    } catch {
      result.failed.push('macOS proxy');
    }
    return fillManualCommands('darwin', result, dirty);
  }
  const elevated = await (deps.elevated ?? gatewayHasTunPrivilege)();
  if (elevated) {
    // Already root: the same writes run directly, no consent shown.
    try {
      await clearServices(dirty);
      result.cleared.push('macOS proxy');
    } catch {
      result.failed.push('macOS proxy');
    }
    return fillManualCommands('darwin', result, dirty);
  }
  if (!(deps.canAsk ?? canRequestElevation)()) {
    result.elevation = 'unavailable';
    markSkipped();
    return fillManualCommands('darwin', result, dirty);
  }
  try {
    const runResult = await (deps.runLauncher ?? runCapturedCommand)(darwinElevatedClearCommand(darwinPrivilegedClearScript(dirty)));
    const verdict = elevationOutcomeFor('darwin', runResult);
    if (verdict.outcome !== 'granted') {
      result.elevation = verdict.outcome;
      markSkipped();
      return fillManualCommands('darwin', result, dirty);
    }
  } catch {
    result.elevation = 'unavailable';
    markSkipped();
    return fillManualCommands('darwin', result, dirty);
  }
  result.elevation = 'granted';
  try {
    invalidateMacReadCache();
    const after = macDirtyServices(await snapshots());
    if (after.length === 0) result.cleared.push('macOS proxy');
    else result.failed.push('macOS proxy');
  } catch {
    result.failed.push('macOS proxy');
  }
  return fillManualCommands('darwin', result, dirty);
}

async function cleanupLinux(
  deps: MachineCleanupDeps,
): Promise<MachineProxyCleanupResult> {
  const run = cleanupRun(deps);
  const result: MachineProxyCleanupResult = { cleared: [], skipped: [], failed: [], elevation: 'none', manual: [] };
  // GNOME settings: user-level, and only when a GNOME session is here
  // to answer. No other Linux proxy surface is touched.
  try {
    const snap = await (deps.gnomeSnapshot ?? gnomeRead)();
    if (snap.mode !== 'none') {
      await (deps.gnomeClearSettings ?? gnomeClear)();
      result.cleared.push('GNOME proxy');
    }
  } catch {
    // No GNOME session (or an unreadable one): nothing to clear there.
  }
  // The systemd user environment: user-level too. An absent binary or user
  // manager (a server, a container, a system service without logind) is a
  // machine shape, not a failure: the read probe is silent, and only a
  // mutation that fails after a real listing is reported.
  try {
    const { stdout } = await run('systemctl', ['--user', 'show-environment']);
    const set = parseSystemdUserEnv(String(stdout));
    if (set.length) {
      try {
        await run('systemctl', ['--user', 'unset-environment', ...set]);
        const { stdout: after } = await run('systemctl', ['--user', 'show-environment']);
        const remain = new Set(parseSystemdUserEnv(String(after)));
        for (const name of set) {
          if (remain.has(name)) result.failed.push(name);
          else result.cleared.push(name);
        }
      } catch {
        result.failed.push('Environment');
      }
    }
  } catch {
    // No systemd user manager / user bus: nothing to clear, nothing to report.
  }
  // Everything here is user-level, so a consent is NEVER shown.
  return fillManualCommands('linux', result);
}

/**
 * Clean up machine-wide proxy leftovers that OCR did not necessarily
 * set: user / machine `HTTP(S)_PROXY`-style environment variables and
 * the OS proxy settings (WinINET / WinHTTP on Windows, `networksetup`
 * on macOS, GNOME `gsettings` on Linux). Running processes keep their
 * inherited environment until restarted.
 *
 * Each platform elevates ONLY what genuinely needs it: Windows asks
 * for one consent when machine-scope variables or WinHTTP are present;
 * macOS asks when the session user is not an administrator and services
 * are set; Linux needs no privilege at all and never asks. Nothing
 * operator-supplied crosses any consent — every script is fixed
 * constants (ADR-0065 one-shot elevated maintenance).
 */
export async function cleanupMachineProxySettings(): Promise<MachineProxyCleanupResult> {
  const deps = cleanupDepsOverride ?? {};
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return cleanupWindows(deps);
  if (platform === 'darwin') return cleanupMacos(deps);
  if (platform === 'linux') return cleanupLinux(deps);
  throw new GlobalProxyUnsupportedError(`deep cleanup not supported on ${platform}`);
}

/* ── darwin ────────────────────────────────────────────────────────────── */

/** One OS command: executable plus argv. */
export type OsCommand = [string, string[]];

export type OsCommandExec = (command: string, args: string[]) => Promise<{ stdout: string }>;

/**
 * Run OS commands strictly one at a time, stopping at the first failure.
 *
 * `networksetup` rewrites ONE network-service preferences file, so two
 * concurrent writes can race and silently drop an update. This is the single
 * path every macOS write goes through — clear, enable and restore alike — so a
 * newly added write cannot quietly reintroduce the race.
 */
export async function runOsCommandsSequentially(
  commands: OsCommand[],
  execImpl: OsCommandExec = (command, args) => exec(command, args, { timeout: OS_PROXY_CMD_TIMEOUT_MS }),
): Promise<void> {
  for (const [command, args] of commands) await execImpl(command, args);
}

/* Reading every service costs 4 `networksetup` spawns EACH, and the console
 * polls status every 5s while `readOsProxyEndpoint` runs per geo request. A
 * short TTL bounds that to one sweep per window; every write invalidates, so an
 * ownership read-back right after a write can never see a pre-write snapshot. */
const MAC_READ_TTL_MS = 1_500;

let macExecImpl: OsCommandExec | undefined;
let macReadMemo: { at: number; snaps: MacServiceSnapshot[] } | undefined;

/** Test-only executor swap — keeps the macOS contract verifiable on any host. */
export function setMacExecForTests(fn: OsCommandExec | undefined): void {
  macExecImpl = fn;
}

export function resetMacReadCacheForTests(): void {
  macReadMemo = undefined;
}

/** Drop the cached service sweep. Called by every macOS write. */
export function invalidateMacReadCache(): void {
  macReadMemo = undefined;
}

function macExec(command: string, args: string[]): Promise<{ stdout: string }> {
  return (macExecImpl ?? ((c, a) => exec(c, a, { timeout: OS_PROXY_CMD_TIMEOUT_MS })))(command, args);
}

async function macServices(): Promise<string[]> {
  const { stdout } = await macExec('networksetup', ['-listallnetworkservices']);
  return stdout
    .split('\n')
    .slice(1) // first line is the legend
    .map(l => l.replace(/^\*/, '').trim())
    .filter(l => l && !l.includes('(disabled)'));
}

export interface MacActiveProxy {
  server: string;
  bypass: string[];
}

/** First active HTTP(S) proxy across macOS services. `enableGlobalProxy`
 *  writes EVERY service, so ownership must not be judged from `macServices()[0]`
 *  alone — on many Macs the first service is Thunderbolt Bridge or Bluetooth. */
export function pickMacActiveProxy(snaps: MacServiceSnapshot[]): MacActiveProxy | undefined {
  for (const s of snaps) {
    const pick = s.secure.enabled && s.secure.host ? s.secure : s.web.enabled && s.web.host ? s.web : undefined;
    if (pick) return { server: `${pick.host}:${pick.port}`, bypass: s.bypass };
  }
  return undefined;
}

async function macRead(service: string): Promise<MacServiceSnapshot> {
  const trip = async (kind: 'web' | 'secure' | 'socksfirewall'): Promise<{ enabled: boolean; host: string; port: number }> => {
    const { stdout } = await macExec('networksetup', [`-get${kind}proxy`, service]);
    const enabled = /Enabled: Yes/.test(stdout);
    const host = /Server: (.*)/.exec(stdout)?.[1]?.trim() ?? '';
    const port = parseInt(/Port: (\d+)/.exec(stdout)?.[1] ?? '0', 10) || 0;
    return { enabled, host, port };
  };
  const { stdout } = await macExec('networksetup', ['-getproxybypassdomains', service]);
  const bypass = stdout.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('There aren'));
  return {
    service,
    web: await trip('web'),
    secure: await trip('secure'),
    socks: await trip('socksfirewall'),
    bypass,
  };
}

/** Snapshot every network service, memoized for `MAC_READ_TTL_MS`. Reads are
 *  serialized too: they spawn `networksetup` and gain nothing from overlap. */
export async function macReadAllServices(): Promise<MacServiceSnapshot[]> {
  const now = Date.now();
  if (macReadMemo && now - macReadMemo.at < MAC_READ_TTL_MS) return macReadMemo.snaps;
  const snaps: MacServiceSnapshot[] = [];
  for (const service of await macServices()) snaps.push(await macRead(service));
  macReadMemo = { at: now, snaps };
  return snaps;
}

/** The ordered `networksetup` writes that point one or more services at the
 *  ingress proxy. Pure, so the enable path's full command contract — and its
 *  ordering — is assertable on any host. */
export function macSetArgs(
  services: string | string[],
  server: string,
  overrideHosts: string[],
  socksServer?: string,
): OsCommand[] {
  const [host, port] = server.split(':');
  const list = Array.isArray(services) ? services : [services];
  return list.flatMap((service): OsCommand[] => {
    const commands: OsCommand[] = [
      ['networksetup', ['-setwebproxy', service, host!, port!]],
      ['networksetup', ['-setsecurewebproxy', service, host!, port!]],
    ];
    if (socksServer) {
      const [socksHost, socksPort] = socksServer.split(':');
      commands.push(['networksetup', ['-setsocksfirewallproxy', service, socksHost!, socksPort!]]);
    }
    commands.push(['networksetup', ['-setproxybypassdomains', service, ...overrideHosts]]);
    return commands;
  });
}

/** Every macOS write funnels here: invalidate the read cache on both sides so a
 *  read-back can never observe a pre-write state, then serialize the batch. */
async function macRunWrites(commands: OsCommand[]): Promise<void> {
  invalidateMacReadCache();
  try {
    await runOsCommandsSequentially(commands, macExec);
  } finally {
    invalidateMacReadCache();
  }
}

function macRestoreArgs(s: MacServiceSnapshot): OsCommand[] {
  const svc = s.service;
  const commands: OsCommand[] = [];
  if (s.web.enabled && s.web.host) {
    commands.push(['networksetup', ['-setwebproxy', svc, s.web.host, String(s.web.port)]]);
  } else {
    commands.push(['networksetup', ['-setwebproxystate', svc, 'off']]);
  }
  if (s.secure.enabled && s.secure.host) {
    commands.push(['networksetup', ['-setsecurewebproxy', svc, s.secure.host, String(s.secure.port)]]);
  } else {
    commands.push(['networksetup', ['-setsecurewebproxystate', svc, 'off']]);
  }
  // Older snapshots predate the SOCKS5 inlet (`socks` absent) — restore only
  // what was recorded, never invent a state for a field that did not exist.
  if (s.socks) {
    if (s.socks.enabled && s.socks.host) {
      commands.push(['networksetup', ['-setsocksfirewallproxy', svc, s.socks.host, String(s.socks.port)]]);
    } else {
      commands.push(['networksetup', ['-setsocksfirewallproxystate', svc, 'off']]);
    }
  }
  if (s.bypass.length) {
    commands.push(['networksetup', ['-setproxybypassdomains', svc, ...s.bypass]]);
  }
  return commands;
}

async function macRestore(s: MacServiceSnapshot): Promise<void> {
  await macRunWrites(macRestoreArgs(s));
}

/** Wipe the OS proxy settings outright on every service; the bypass list is
 *  left alone — it is inert once both proxies are off. */
export function macClearArgs(services: string[]): OsCommand[] {
  return services.flatMap(svc => [
    ['networksetup', ['-setwebproxystate', svc, 'off']] as OsCommand,
    ['networksetup', ['-setsecurewebproxystate', svc, 'off']] as OsCommand,
    ['networksetup', ['-setsocksfirewallproxystate', svc, 'off']] as OsCommand,
  ]);
}

async function macClear(services: string[]): Promise<void> {
  await macRunWrites(macClearArgs(services));
}

/** POSIX shell single-quoted literal (the only quoting that never
 *  interpolates). Used by the macOS privileged clear script. */
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The services a macOS clear would touch: any proxy field on. Pure. */
export function macDirtyServices(snaps: readonly MacServiceSnapshot[]): string[] {
  return snaps
    .filter(s => s.web.enabled || !!s.web.host
      || s.secure.enabled || !!s.secure.host
      || !!s.socks?.enabled || !!s.socks?.host)
    .map(s => s.service);
}

/** `id -Gn` word check: the session user is an administrator iff the
 *  `admin` group is among the groups. Pure. */
export function sessionUserIsAdmin(stdout: string): boolean {
  return /\badmin\b/.test(stdout.trim());
}

/** One shell line per `networksetup` write (single quotes throughout) —
 *  the script that crosses the macOS authorization dialog. Pure. */
export function darwinPrivilegedClearScript(services: readonly string[]): string {
  return macClearArgs([...services])
    .map(([cmd, args]) => [cmd, ...args].map(shellSingleQuote).join(' '))
    .join('; ');
}

/** osascript asks with the authorization dialog and waits (ADR-0065).
 *  The shell script ends with `exit 0` so a failed `networksetup` write
 *  reads as the authorization GRANTED and the caller's read-back — not
 *  osascript's error code — decides what was cleared. */
export function darwinElevatedClearCommand(script: string): CleanupCommand {
  return { command: 'osascript', args: ['-e', `do shell script ${shellSingleQuote(`${script}; exit 0`)} with administrator privileges`] };
}

/* ── linux GNOME ───────────────────────────────────────────────────────── */

const GNOME_DESKTOP_RE = /gnome|unity|cinnamon/i;
/** Processes that carry the desktop session's D-Bus address in /proc/<pid>/environ. */
const GNOME_SESSION_COMMS = new Set(['gnome-shell', 'gnome-session-b', 'gnome-session', 'cinnamon', 'unity']);

export interface ProcSessionEntry {
  uid: number;
  /** NUL-delimited contents of /proc/<pid>/environ. */
  environ: string;
}

/** Parse a NUL-delimited /proc/<pid>/environ blob into key/value pairs. */
export function parseProcEnviron(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const item of raw.split('\0')) {
    const eq = item.indexOf('=');
    if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return env;
}

/**
 * Recover the GNOME session environment `gsettings` needs when OCR was started
 * outside the graphical session (systemd service, root, SSH). A GNOME host
 * started from its own desktop session already has both variables and needs no
 * discovery; a service host otherwise reads `unsupported` or fails on D-Bus.
 * `DBUS_SESSION_BUS_ADDRESS` wins over uid affinity: dconf writes through that
 * bus as its owner, so a root-owned gateway can still set the desktop user's
 * proxy. Same-uid sessions are preferred when both are readable.
 *
 * The desktop / bus / runtime-dir triple is adopted from ONE process. Deciding
 * each variable independently against `base` could pair user A's desktop with
 * user B's inherited bus, and `gsettings` would then write the wrong user's
 * dconf.
 */
export function resolveGnomeSessionEnv(
  base: NodeJS.ProcessEnv,
  candidates: ProcSessionEntry[],
  selfUid?: number,
): NodeJS.ProcessEnv {
  const isGnome = (v?: string): boolean => Boolean(v && GNOME_DESKTOP_RE.test(v));
  // Already coherent — a graphical session that carries its own bus.
  if (isGnome(base.XDG_CURRENT_DESKTOP) && base.DBUS_SESSION_BUS_ADDRESS) return base;
  const usable = candidates
    .map(c => ({ uid: c.uid, env: parseProcEnviron(c.environ) }))
    .filter(({ env }) => isGnome(env.XDG_CURRENT_DESKTOP) && Boolean(env.DBUS_SESSION_BUS_ADDRESS));
  if (!usable.length) return base;
  if (selfUid !== undefined) {
    usable.sort((a, b) => Number(a.uid !== selfUid) - Number(b.uid !== selfUid));
  }
  const found = usable[0]!.env;
  return {
    ...base,
    XDG_CURRENT_DESKTOP: found.XDG_CURRENT_DESKTOP,
    DBUS_SESSION_BUS_ADDRESS: found.DBUS_SESSION_BUS_ADDRESS,
    ...(found.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: found.XDG_RUNTIME_DIR } : {}),
  };
}

/** How long a FAILED discovery is trusted before /proc is walked again. */
export const GNOME_DISCOVERY_RETRY_MS = 30_000;

/**
 * Should /proc be walked again? `platformSupported()` calls `gnomeExecEnv()` and
 * the console polls status every 5s, so an un-memoized failure would re-read a
 * thousand proc files synchronously on every poll. A success is sticky (the
 * session bus does not move); a failure retries once the window lapses, which
 * is what lets a service that booted before desktop login pick the session up.
 */
export function shouldRescanGnomeSession(
  memo: { at: number; ok: boolean } | undefined,
  now: number,
  retryMs = GNOME_DISCOVERY_RETRY_MS,
): boolean {
  if (!memo) return true;
  if (memo.ok) return false;
  return now - memo.at >= retryMs;
}

export interface ProcReader {
  readdir(dir: string): string[];
  readFile(path: string): string;
}

const nodeProcReader: ProcReader = {
  readdir: dir => fs.readdirSync(dir),
  readFile: path => fs.readFileSync(path, 'utf8'),
};

/** Reading another process's environ is the expensive part; the `comm` probe is
 *  cheap, so every pid is screened and only matches pay for the full read. */
const PROC_ENVIRON_READ_CAP = 64;

let gnomeSessionEnvMemo: { at: number; ok: boolean; env: NodeJS.ProcessEnv } | undefined;

/**
 * Collect the desktop-session environments visible in /proc.
 *
 * Every pid is screened — `readdirSync('/proc')` is unordered, so capping the
 * pid list would silently drop the one process that carries the session bus
 * address and make discovery fail for reasons that depend on process count.
 */
export function readProcDesktopSessions(reader: ProcReader = nodeProcReader): ProcSessionEntry[] {
  const out: ProcSessionEntry[] = [];
  let pids: string[];
  try {
    pids = reader.readdir('/proc').filter(p => /^\d+$/.test(p));
  } catch {
    return out;
  }
  let environReads = 0;
  for (const pid of pids) {
    try {
      const comm = reader.readFile(`/proc/${pid}/comm`).trim();
      if (!GNOME_SESSION_COMMS.has(comm)) continue;
      const status = reader.readFile(`/proc/${pid}/status`);
      const uid = Number(/^Uid:\s*(\d+)/m.exec(status)?.[1] ?? -1);
      if (environReads >= PROC_ENVIRON_READ_CAP) break;
      const environ = reader.readFile(`/proc/${pid}/environ`);
      environReads += 1;
      out.push({ uid, environ });
    } catch {
      // Process exited or is not readable — skip it.
    }
  }
  return out;
}

/** Environment passed to every `gsettings` invocation. */
export function gnomeExecEnv(): NodeJS.ProcessEnv {
  if (process.platform !== 'linux') return process.env;
  const now = Date.now();
  if (gnomeSessionEnvMemo && !shouldRescanGnomeSession(gnomeSessionEnvMemo, now)) {
    return gnomeSessionEnvMemo.env;
  }
  const resolved = resolveGnomeSessionEnv(
    process.env,
    readProcDesktopSessions(),
    typeof process.getuid === 'function' ? process.getuid() : undefined,
  );
  gnomeSessionEnvMemo = { at: now, ok: Boolean(resolved.DBUS_SESSION_BUS_ADDRESS), env: resolved };
  return resolved;
}

/** Test-only cache reset for env-dependent assertions. */
export function resetGnomeSessionEnvCacheForTests(): void {
  gnomeSessionEnvMemo = undefined;
}

export interface GnomeIgnoreHosts {
  hosts: string[];
  /** False when the value was never understood. A restore must then leave the
   *  key alone rather than write an empty list over the operator's bypass. */
  parsed: boolean;
}

/** Parse GVariant `as` text for `ignore-hosts`: gsettings prints single-quoted
 *  strings (`@as ['localhost', '127.0.0.1']`), which JSON.parse rejects. */
export function parseGnomeIgnoreHostsResult(raw: string): GnomeIgnoreHosts {
  const body = String(raw).trim().replace(/^@as\s*/, '');
  if (!body) return { hosts: [], parsed: false };
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      if (parsed.some(x => typeof x !== 'string')) return { hosts: [], parsed: false };
      return { hosts: parsed as string[], parsed: true };
    }
  } catch {}
  // A GVariant `as` value is a complete ['...', ...] array. A truncated or
  // suffixed value must be marked unparsed so a restore never writes a
  // partial bypass list over the operator's ignore-hosts.
  if (!body.startsWith('[') || !body.endsWith(']')) return { hosts: [], parsed: false };
  const inner = body.slice(1, -1);
  const out: string[] = [];
  const token = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', a: '\a', b: '\b', f: '\f', v: '\v' };
  let position = 0;
  let afterValue = false;
  for (const m of inner.matchAll(token)) {
    const parts = inner.slice(position, m.index).split(',');
    if (parts.length > 2 || parts.some(part => !/^\s*$/.test(part))) return { hosts: [], parsed: false };
    const hadComma = parts.length === 2;
    if (hadComma !== afterValue) return { hosts: [], parsed: false };
    position = m.index + m[0].length;
    const literal = m[1] ?? m[2] ?? '';
    out.push(literal.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e: string) => {
      if (e.startsWith('u') || e.startsWith('U')) return String.fromCodePoint(parseInt(e.slice(1), 16));
      return escapes[e] ?? e;
    }));
    afterValue = true;
  }
  if (!/^\s*$/.test(inner.slice(position))) return { hosts: [], parsed: false };
  return { hosts: out, parsed: true };
}

export function parseGnomeIgnoreHosts(raw: string): string[] {
  return parseGnomeIgnoreHostsResult(raw).hosts;
}

let gnomeExecImpl: OsCommandExec | undefined;

/** Test-only executor swap — keeps the GNOME contract verifiable on any host
 *  and keeps a suite off the developer's own dconf. */
export function setGnomeExecForTests(fn: OsCommandExec | undefined): void {
  gnomeExecImpl = fn;
}

/** Every `gsettings` spawn goes through here, reads and writes alike. */
function gnomeExec(command: string, args: string[]): Promise<{ stdout: string }> {
  const run = gnomeExecImpl ?? ((c, a) => exec(c, a, { env: gnomeExecEnv(), timeout: OS_PROXY_CMD_TIMEOUT_MS }));
  return run(command, args);
}

async function gnomeRead(): Promise<GnomeSnapshot> {
  const g = async (key: string): Promise<string> => {
    const { stdout } = await gnomeExec('gsettings', ['get', 'org.gnome.system.proxy', key]);
    return stdout.trim();
  };
  const parseHost = (v: string): string => (/^['"](.*)['"]$/.exec(v)?.[1] ?? v);
  const trip = async (kind: 'http' | 'https' | 'socks'): Promise<GnomeSnapshot['http']> => ({
    host: parseHost(await g(`${kind}.host`)),
    port: parseInt(await g(`${kind}.port`), 10) || 0,
  });
  const ignore = parseGnomeIgnoreHostsResult(await g('ignore-hosts'));
  return {
    mode: parseHost(await g('mode')),
    http: await trip('http'),
    https: await trip('https'),
    socks: await trip('socks'),
    ignoreHosts: ignore.hosts,
    ignoreHostsParsed: ignore.parsed,
  };
}

async function gnomeSet(server: string, ignoreHosts: string[], socksServer?: string): Promise<void> {
  const [host, port] = server.split(':');
  const s = async (key: string, val: string): Promise<void> => {
    await gnomeExec('gsettings', ['set', 'org.gnome.system.proxy', key, val]);
  };
  await s('mode', "'manual'");
  await s('http.host', `'${host}'`);
  await s('http.port', port);
  await s('https.host', `'${host}'`);
  await s('https.port', port);
  if (socksServer) {
    const [socksHost, socksPort] = socksServer.split(':');
    await s('socks.host', `'${socksHost}'`);
    await s('socks.port', socksPort);
  }
  await s('ignore-hosts', JSON.stringify(ignoreHosts));
}

async function gnomeRestore(snap: GnomeSnapshot): Promise<void> {
  const set = async (key: string, val: string): Promise<void> => {
    await gnomeExec('gsettings', ['set', 'org.gnome.system.proxy', key, val]);
  };
  await set('mode', `'${snap.mode === 'manual' ? 'manual' : 'none'}'`);
  if (snap.mode === 'manual') {
    await set('http.host', `'${snap.http.host}'`);
    await set('http.port', String(snap.http.port));
    await set('https.host', `'${snap.https.host}'`);
    await set('https.port', String(snap.https.port));
    if (snap.socks) {
      await set('socks.host', `'${snap.socks.host}'`);
      await set('socks.port', String(snap.socks.port));
    }
    // Only replay a bypass list we actually understood — writing `[]` over an
    // unparseable read would silently wipe the operator's ignore-hosts.
    if (snap.ignoreHostsParsed !== false) {
      await set('ignore-hosts', JSON.stringify(snap.ignoreHosts));
    }
  }
}

/** Wipe the OS proxy settings outright: mode none. Host/port values are left
 *  in place — gsettings has no wipe, and an inert `none` mode is the cleared
 *  state GNOME's own settings UI shows. */
export function gnomeClearArgs(): [string, string[]] {
  return ['gsettings', ['set', 'org.gnome.system.proxy', 'mode', "'none'"]];
}

async function gnomeClear(): Promise<void> {
  const [cmd, args] = gnomeClearArgs();
  await gnomeExec(cmd, args);
}

/** Keys set in the systemd user environment that name a proxy variable.
 *  Lines are `KEY=val`; names are case-sensitive here, so both spellings
 *  of every name are probed. Pure. */
export function parseSystemdUserEnv(stdout: string): string[] {
  const wanted = new Set(PROXY_ENV_NAMES);
  return String(stdout).split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && l.includes('='))
    .map(l => l.slice(0, l.indexOf('=')))
    .filter(n => wanted.has(n));
}

/* ── public surface ────────────────────────────────────────────────────── */

function platformSupported(platform: NodeJS.Platform): boolean {
  if (platform === 'win32' || platform === 'darwin') return true;
  if (platform !== 'linux') return false;
  return Boolean(GNOME_DESKTOP_RE.test(gnomeExecEnv().XDG_CURRENT_DESKTOP ?? ''));
}

/** Current OS proxy server, for ownership comparison. A read failure is
 *  distinct from "no proxy configured": callers must not mistake an
 *  ACL/D-Bus failure for `off` and leave a captured machine unreported. */
async function readCurrentServer(platform: NodeJS.Platform): Promise<string | undefined> {
  if (platform === 'win32') return (await winRead())._server || undefined;
  if (platform === 'darwin') return pickMacActiveProxy(await macReadAllServices())?.server;
  if (platform === 'linux') {
    const g = await gnomeRead();
    return g.mode === 'manual' && g.http.host ? `${g.http.host}:${g.http.port}` : undefined;
  }
  return undefined;
}

/** The HTTP proxy the OS itself is using right now, with its bypass list —
 *  the egress a normal application on this machine would take. A PAC
 *  (`AutoConfigURL`) is NOT resolvable from a socket probe, so it yields
 *  nothing and callers fall back to a direct connection instead of guessing. */
export interface OsProxyEndpoint {
  /** `host:port`, possibly with `user:pass@` — Windows stores auth that way. */
  server: string;
  bypass: string[];
}

export async function readOsProxyEndpoint(): Promise<OsProxyEndpoint | undefined> {
  const platform = process.platform;
  try {
    if (platform === 'win32') {
      const s = await winRead();
      if (!s.ProxyEnable || s.AutoConfigURL.trim()) return undefined;
      const server = pickWinServer(s.ProxyServer);
      if (!server) return undefined;
      return { server, bypass: s.ProxyOverride.split(';').map(v => v.trim()).filter(Boolean) };
    }
    if (platform === 'darwin') {
      return pickMacActiveProxy(await macReadAllServices());
    }
    if (platform === 'linux') {
      const g = await gnomeRead();
      if (g.mode !== 'manual') return undefined;
      const pick = g.https.host ? g.https : g.http.host ? g.http : undefined;
      return pick ? { server: `${pick.host}:${pick.port}`, bypass: g.ignoreHosts } : undefined;
    }
  } catch {
    // A probe must never fail because the OS settings are unreadable; the
    // caller treats "no endpoint" as "connect directly".
    return undefined;
  }
  return undefined;
}

/** WinINET's per-scheme form (`http=host:port;https=host:port`) reduces to
 *  one endpoint; an `http://` prefix is stripped but `user:pass@` is kept.
 *  A SOCKS-only config (`socks=host:port`) yields nothing: the machine route
 *  speaks the HTTP proxy protocol, and reporting a direct run is honester
 *  than dialing `socks=...` as a hostname. */
function pickWinServer(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  const https = /(?:^|;)https=([^;]+)/i.exec(value)?.[1];
  const http = /(?:^|;)http=([^;]+)/i.exec(value)?.[1];
  const pick = (https || http || value.split(';')[0]).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!pick || /^[a-z]+=/i.test(pick)) return undefined;
  return pick;
}

function ipv4ToInt(addr: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some(n => n > 255)) return undefined;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '::1' || /^127\./.test(host);

/**
 * Would the OS send `host` through its proxy, given the OS bypass list?
 * Covers the syntaxes the three platforms actually store: WinINET wildcards
 * (`192.168.*`, `<local>`), macOS/Linux CIDR entries and domain suffixes.
 * Loopback is ALWAYS direct — a proxy in front of a loopback target would
 * either loop back into this gateway or fail for no diagnosable reason.
 */
export function osProxyBypasses(host: string, bypass: string[]): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackHost(name)) return true;
  const ip = ipv4ToInt(name);
  for (const entry of bypass) {
    const e = entry.trim().toLowerCase();
    if (!e) continue;
    if (e === '*') return true;
    if (e === '<local>') {
      // WinINET: plain host names, no dot. An IP address is never "<local>".
      if (!name.includes('.') && !ip) return true;
      continue;
    }
    if (e.includes('/') && ip !== undefined) {
      const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(e);
      if (m) {
        const base = ipv4ToInt(m[1]);
        const bits = Number(m[2]);
        if (base !== undefined && bits >= 0 && bits <= 32) {
          const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
          if ((ip & mask) === (base & mask)) return true;
        }
      }
      continue;
    }
    if (e.startsWith('*.')) {
      const suffix = e.slice(1); // `.example.com`
      if (name === e.slice(2) || name.endsWith(suffix)) return true;
      continue;
    }
    if (e.startsWith('.')) {
      if (name === e.slice(1) || name.endsWith(e)) return true;
      continue;
    }
    if (e.includes('*')) {
      const pattern = e.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      if (new RegExp(`^${pattern}$`).test(name)) return true;
      continue;
    }
    if (name === e) return true;
  }
  return false;
}

export async function getGlobalProxyStatus(targetPort: number, bypassList: string[]): Promise<GlobalProxyStatus> {
  const platform = process.platform;
  const supported = platformSupported(platform);
  const livePorts = liveIngressListenPorts({
    ...(getRuntimeConfigRef()?.ingressProxy ?? {}),
    port: targetPort,
  });
  const targetServer = `127.0.0.1:${livePorts.port}`;
  const socksPort = livePorts.socksPort;
  const socksServer = `127.0.0.1:${socksPort}`;
  const tunState = readTunCaptureState();
  const tunAvailability = await checkTunAvailability();
  let tunActive = false;
  if (tunState) {
    const probe = await probeTunRuntime(getRuntimeConfigRef()?.proxy);
    tunActive = probe.reachable && probe.enabled;
  }
  const tun: GlobalProxyTunInfo = {
    available: tunAvailability.available,
    ...(tunAvailability.reason ? { reason: tunAvailability.reason } : {}),
    elevation: tunAvailability.elevation ?? 'none',
    active: tunActive,
    configured: tunState !== null,
    // A marker from before the chosen-mode record existed still means TUN
    // was the selected mode.
    selected: tunState !== null || readChosenGlobalProxyMode() === 'tun',
    restoring: isTunRestoreInFlight(),
    ...(tunState ? { ingressPort: tunState.ingressPort, directPort: tunState.directPort } : {}),
  };
  const availableModes: GlobalProxyMode[] = [];
  if (supported) availableModes.push('system-proxy');
  if (tunAvailability.available) availableModes.push('tun');
  const base: GlobalProxyStatus = {
    platform,
    supported,
    mode: tunState ? 'tun' : 'system-proxy',
    availableModes,
    state: supported ? 'off' : 'unsupported',
    targetServer,
    ...(supported ? { socksServer } : {}),
    override: buildOverride(bypassList, platform),
    caPath: caCertPath(getRuntimeConfigRef()?.ingressProxy?.caDir),
    tun,
  };
  if (tunState) {
    return { ...base, state: tunActive ? 'on' : 'stale' };
  }
  if (!supported) return base;
  const snapshot = readSnapshot();
  let currentServer: string | undefined;
  let readError: string | undefined;
  try {
    currentServer = await readCurrentServer(platform);
  } catch (err) {
    // An inaccessible ACL-restricted key or dropped D-Bus session is NOT "off":
    // the machine may still be captured, so surface a distinct state.
    readError = sanitizeOsProxyDetail(err);
  }
  if (readError) {
    return { ...base, state: 'unreadable', currentServer, snapshot, readError };
  }
  if (snapshot) {
    // Ownership is judged against OUR current target, not the snapshot's
    // original target: a snapshot written before the ingress port moved (or
    // by the retired Clash target) is stale, never "active".
    const owned = currentServer === targetServer;
    return { ...base, state: owned ? 'on' : 'stale', currentServer, snapshot };
  }
  return { ...base, state: currentServer ? 'external' : 'off', currentServer };
}

/**
 * Commit the OS proxy pointer only after reading it back as our target:
 * GNOME/macOS perform several separate `gsettings` / `networksetup` writes,
 * and a mid-way failure must not persist a snapshot while leaving the machine
 * half-captured and OCR believing it owns nothing.
 *
 * `rollback` is what keeps an unconfirmed attempt from stranding the machine.
 * By the time the read-back runs, the OS already points at OCR; without a
 * snapshot the status reads `external` and `disableGlobalProxy` becomes a
 * no-op, and macOS/Linux have no deep-cleanup escape hatch. So a failed
 * verification — and a failed `apply` — put the OS back before throwing. A
 * rollback failure is reported alongside the original error rather than
 * replacing it, because the ownership verdict is the actionable part.
 */
export async function commitGlobalProxyOwnership(
  apply: () => Promise<void>,
  readOwnership: () => Promise<string | undefined>,
  persistSnapshot: () => void,
  targetServer: string,
  rollback?: () => Promise<void>,
): Promise<void> {
  // A rollback failure must never mask the verdict that is actually actionable.
  const undoOrReport = async (verdict: string): Promise<void> => {
    if (!rollback) return;
    try {
      await rollback();
    } catch (err) {
      throw new Error(`${verdict}; rollback also failed: ${sanitizeOsProxyDetail(err)}`);
    }
  };

  let actual: string | undefined;
  try {
    await apply();
    actual = await readOwnership();
  } catch (err) {
    const verdict = `OS proxy ownership not confirmed after set: ${sanitizeOsProxyDetail(err)}`;
    await undoOrReport(verdict);
    throw new Error(verdict);
  }

  if (actual === targetServer) {
    try {
      persistSnapshot();
    } catch (err) {
      // The OS now points at us but the capture record could not be written
      // (disk full / permissions): a capture with no snapshot cannot be told
      // apart from another application's proxy, so roll back to the pre-OCR
      // state instead of leaving the pointer set without an owner record.
      const verdict = `OS proxy ownership snapshot could not be saved: ${sanitizeOsProxyDetail(err)}`;
      await undoOrReport(verdict);
      throw new Error(verdict);
    }
    return;
  }
  const verdict = `OS proxy ownership not confirmed after set (expected ${targetServer}, got a different server)`;
  await undoOrReport(verdict);
  throw new Error(verdict);
}

/** Map an enable failure to a structured, localizable console error. */
export class GlobalProxyUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlobalProxyUnsupportedError';
  }
}

export function globalProxyEnableError(err: unknown): { statusCode: number; code: string; detail: string } {
  const detail = sanitizeOsProxyDetail(err);
  const unsupported = err instanceof GlobalProxyUnsupportedError;
  return {
    statusCode: unsupported ? 409 : 500,
    code: unsupported ? 'unsupported-platform' : 'system-proxy-enable-failed',
    detail,
  };
}

/** Point the OS proxy at the ingress proxy, snapshotting the pre-OCR state first. */
export async function enableGlobalProxy(
  targetPort: number,
  bypassList: string[],
  socksPort?: number,
): Promise<GlobalProxyStatus> {
  const platform = process.platform;
  if (!platformSupported(platform)) throw new GlobalProxyUnsupportedError(`global proxy not supported on ${platform}`);
  const livePorts = liveIngressListenPorts({
    ...(getRuntimeConfigRef()?.ingressProxy ?? {}),
    port: targetPort,
    ...(socksPort !== undefined ? { socksPort } : {}),
  });
  const targetServer = `127.0.0.1:${livePorts.port}`;
  const effectiveSocksPort = livePorts.socksPort;
  const socksServer = `127.0.0.1:${effectiveSocksPort}`;
  const snapshot = readSnapshot();
  const plan = planGlobalProxyAction(snapshot, targetServer);
  const overrideHosts = buildPlatformBypassHosts(bypassList, platform);
  // `refresh` and `repoint` both keep the snapshot's PRE-OCR payload; only a
  // first `snapshot` reads the OS. A refresh still re-asserts the pointer (and
  // the SOCKS server) idempotently so a moved `ingressProxy.socksPort` lands.
  const original = plan === 'snapshot' ? undefined : snapshot;
  let persistSnapshot = (): void => {};
  let rollBackOsProxy: () => Promise<void> = async () => {};
  await commitGlobalProxyOwnership(
    async () => {
      if (platform === 'win32') {
        const snap = original ? original.win! : await winRead();
        persistSnapshot = () => writeSnapshot({ platform, setAt: Date.now(), targetServer, win: snap });
        // Restore the pre-OCR payload (including any corporate PAC) on a failed
        // first enable; only clear outright when there was no snapshot to keep.
        rollBackOsProxy = () => snap ? winRestore(snap) : winClear();
        await winSet(winProxyServerString(targetServer, socksServer), overrideHosts.join(';'));
      } else if (platform === 'darwin') {
        const snaps = original ? original.mac! : await macReadAllServices();
        // Derive the target service list from the same snapshot we persist, so
        // a service appearing mid-sweep cannot be written without a record.
        const services = snaps.map(s => s.service);
        persistSnapshot = () => writeSnapshot({ platform, setAt: Date.now(), targetServer, mac: snaps });
        // Restore the pre-enable snapshot on BOTH a first attempt and a
        // repoint: `snaps` IS the pre-OCR state in either case. Clearing would
        // wipe a corporate proxy the snapshot exists to preserve.
        rollBackOsProxy = async () => {
          for (const service of snaps) await macRestore(service);
        };
        // Sequential: every write targets the same preferences file.
        await macRunWrites(macSetArgs(services, targetServer, overrideHosts, socksServer));
      } else {
        const snap = original ? original.gnome! : await gnomeRead();
        persistSnapshot = () => writeSnapshot({ platform, setAt: Date.now(), targetServer, gnome: snap });
        rollBackOsProxy = () => snap ? gnomeRestore(snap) : gnomeClear();
        await gnomeSet(targetServer, overrideHosts, socksServer);
      }
    },
    () => readCurrentServer(platform),
    () => persistSnapshot(),
    targetServer,
    // The OS already points at OCR by the time the read-back runs. If ownership
    // cannot be confirmed, put the machine back rather than leave it captured
    // with no snapshot — status would read `external` and exit would no-op.
    async () => { await rollBackOsProxy(); },
  );
  writeChosenGlobalProxyMode('system-proxy');
  return getGlobalProxyStatus(targetPort, bypassList);
}

async function restoreSnapshotPayload(snapshot: GlobalProxySnapshot): Promise<void> {
  if (snapshot.win) await winRestore(snapshot.win);
  // Sequential for the same reason enable is: one shared preferences file.
  for (const service of snapshot.mac ?? []) await macRestore(service);
  if (snapshot.gnome) await gnomeRestore(snapshot.gnome);
}

/**
 * Retired System Proxy snapshots that owned the Clash mixed port are restored
 * at sidecar start-up: the mixed port is now sealed, so leaving the OS
 * pointing at it would cut the machine off the network. This boot path still
 * RESTORES (the 2026-12 clear amendment does not apply): the machine is
 * stranded on a sealed port, and returning the actual pre-Clash state is the
 * honest fix.
 */
export async function restoreRetiredClashProxy(): Promise<boolean> {
  const platform = process.platform;
  if (!platformSupported(platform)) return false;
  if (fs.existsSync(snapshotPath())) return false;
  let legacy: (GlobalProxySnapshot & { owner?: unknown }) | undefined;
  try {
    legacy = JSON.parse(fs.readFileSync(snapshotPath(LEGACY_SNAPSHOT_FILE), 'utf8')) as GlobalProxySnapshot & { owner?: unknown };
  } catch {
    return false;
  }
  if (!legacy || legacy.owner !== 'clash' || typeof legacy.targetServer !== 'string') return false;
  // If the ingress port happens to equal the retired mixed port, the OS pointer
  // may already be OUR live ingress target — never restore over it.
  const fp = getRuntimeConfigRef()?.ingressProxy;
  if (fp?.enabled === true && legacy.targetServer === `127.0.0.1:${liveIngressListenPorts(fp).port}`) return false;
  if ((await readCurrentServer(platform)) !== legacy.targetServer) return false;
  const { owner: _owner, ...snapshot } = legacy;
  await restoreSnapshotPayload(snapshot);
  clearSnapshot();
  return true;
}

/**
 * Exit Global Proxy by CLEARING the OS proxy settings (2026-12 amendment,
 * ADR-0022 — the action never replays the snapshot): a verbatim restore could
 * re-point the OS at a proxy that no longer runs, or clobber whatever another
 * application re-asserted while the state read `stale`.
 *
 * Ownership is not asked. The pointer is one machine-wide resource, and this
 * is the exit of a mode the operator is leaving: a proxy another application
 * set (no snapshot, state `external`) is cleared exactly like OCR's own, so a
 * switch and an exit take effect regardless of who wrote the pointer last.
 * With nothing set and no snapshot there is nothing to write, so none is.
 */
export async function disableGlobalProxy(targetPort: number, bypassList: string[]): Promise<GlobalProxyStatus> {
  const platform = process.platform;
  const snapshot = readSnapshot();
  let current: string | undefined;
  try {
    current = await readCurrentServer(platform);
  } catch {
    // Unreadable OS settings: the status reports `unreadable`. Writing a clear
    // over a key this process cannot read would be a guess, so it is not made.
    current = undefined;
  }
  if (!snapshot && !current) return getGlobalProxyStatus(targetPort, bypassList);
  // Keep the snapshot if the OS clear fails: it is the only copy of the
  // pre-OCR state and the console offers a retry through the same action.
  if (platform === 'win32') await winClear();
  else if (platform === 'darwin') await macClear(await macServices());
  else await gnomeClear();
  clearSnapshot();
  return getGlobalProxyStatus(targetPort, bypassList);
}
