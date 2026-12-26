import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OS_PROXY_CMD_TIMEOUT_MS } from '../config/defaults.js';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { caCertPath } from './ca.js';
import { ingressProxyDataPath } from './data-dir.js';
import { liveIngressListenPorts } from './ports.js';
import {
  checkTunAvailability,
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
 * Model — snapshot-and-CLEAR, never blind-off (2026-12 amendment, ADR-0022):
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
 *  - Without a snapshot Global Proxy owns nothing, so disable is a NO-OP — it
 *    never blind-offs a proxy it did not set.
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

export type GlobalProxyState = 'off' | 'on' | 'external' | 'stale' | 'unsupported' | 'unreadable';
/** Capture mechanism: OS proxy settings or the TUN capture layer. */
export type GlobalProxyMode = 'system-proxy' | 'tun';

export interface GlobalProxyTunInfo {
  /** This machine can activate TUN capture right now. */
  available: boolean;
  reason?: TunUnavailableReason;
  /** TUN capture is active in the running core right now. */
  active: boolean;
  /** A TUN capture marker exists (active or awaiting restore). */
  configured: boolean;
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
interface MacServiceSnapshot {
  service: string;
  web: { enabled: boolean; host: string; port: number };
  secure: { enabled: boolean; host: string; port: number };
  socks?: { enabled: boolean; host: string; port: number };
  bypass: string[];
}
interface GnomeSnapshot {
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

/** True when OCR holds an OS-proxy ownership snapshot (Global Proxy set, or
 *  once set, the OS pointer). */
export function hasOwnedSystemProxySnapshot(): boolean {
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
  // PowerShell needs only the OS runtime variables — never provider tokens or
  // other gateway secrets from process.env.
  const env: NodeJS.ProcessEnv = {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    ...(process.env.TEMP !== undefined ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP !== undefined ? { TMP: process.env.TMP } : {}),
    ...(process.env.PATHEXT !== undefined ? { PATHEXT: process.env.PATHEXT } : {}),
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
 *  env names are case-insensitive, but other tools read either spelling). */
const WIN_PROXY_ENV_NAMES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'FTP_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy', 'no_proxy',
];

// Deletes the proxy variables from HKCU\Environment (User) and, when elevated,
// HKLM (Machine). [Environment]::SetEnvironmentVariable broadcasts
// WM_SETTINGCHANGE so Explorer and new shells pick up the removal.
const WIN_ENV_CLEANUP_PS = [
  '$ErrorActionPreference="SilentlyContinue"',
  `$names=@(${WIN_PROXY_ENV_NAMES.map(n => `'${n}'`).join(',')})`,
  '$admin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
  '$out=@()',
  'foreach($s in @("User","Machine")){',
  '  foreach($n in $names){',
  '    $v=[Environment]::GetEnvironmentVariable($n,$s)',
  '    if([string]::IsNullOrEmpty($v)){ continue }',
  '    if($s -eq "Machine" -and -not $admin){ $out += "skipped|$s|$n"; continue }',
  '    try {',
  '      [Environment]::SetEnvironmentVariable($n,$null,$s)',
  '      $after=[Environment]::GetEnvironmentVariable($n,$s)',
  '      if([string]::IsNullOrEmpty($after)){ $out += "removed|$s|$n" } else { $out += "failed|$s|$n" }',
  '    } catch { $out += "failed|$s|$n" }',
  '  }',
  '}',
  '$out -join [char]10',
].join('\n');

export interface MachineProxyCleanupResult {
  /** Settings that were present and are now cleared (e.g. `User HTTP_PROXY`, `WinINET`). */
  cleared: string[];
  /** Present but left alone (needs elevation, or WinHTTP refused). */
  skipped: string[];
  failed: string[];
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

/**
 * Clean up machine-wide proxy leftovers that OCR did not necessarily set: user /
 * machine `HTTP(S)_PROXY`-style environment variables, the Windows WinINET
 * proxy and the WinHTTP proxy. Running processes keep their inherited
 * environment until restarted.
 */
export async function cleanupMachineProxySettings(): Promise<MachineProxyCleanupResult> {
  if (process.platform !== 'win32') throw new Error('unsupported-platform');
  const result: MachineProxyCleanupResult = { cleared: [], skipped: [], failed: [] };
  try {
    const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_ENV_CLEANUP_PS], { windowsHide: true, timeout: OS_PROXY_CMD_TIMEOUT_MS });
    const env = parseEnvProxyCleanup(String(stdout));
    result.cleared.push(...env.cleared);
    result.skipped.push(...env.skipped);
    result.failed.push(...env.failed);
  } catch {
    result.failed.push('Environment');
  }
  try {
    const snap = await winRead();
    const dirty = snap.ProxyEnable !== 0 || Boolean(snap.ProxyServer.trim()) || Boolean(snap.AutoConfigURL.trim());
    await winClear();
    if (dirty) result.cleared.push('WinINET');
  } catch {
    result.failed.push('WinINET');
  }
  try {
    // `show proxy` localizes its "direct access" line, but any configured
    // proxy names a host:port — that ports regex is locale-independent.
    const shown = await exec('netsh', ['winhttp', 'show', 'proxy'], { windowsHide: true, timeout: OS_PROXY_CMD_TIMEOUT_MS });
    const configured = /:\d{2,5}\b/.test(String(shown.stdout));
    await exec('netsh', ['winhttp', 'reset', 'proxy'], { windowsHide: true, timeout: OS_PROXY_CMD_TIMEOUT_MS });
    if (configured) result.cleared.push('WinHTTP');
  } catch {
    result.skipped.push('WinHTTP');
  }
  return result;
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

async function gnomeRead(): Promise<GnomeSnapshot> {
  const env = gnomeExecEnv();
  const g = async (key: string): Promise<string> => {
    const { stdout } = await exec('gsettings', ['get', 'org.gnome.system.proxy', key], { env, timeout: OS_PROXY_CMD_TIMEOUT_MS });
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
  const env = gnomeExecEnv();
  const s = async (key: string, val: string): Promise<void> => {
    await exec('gsettings', ['set', 'org.gnome.system.proxy', key, val], { env, timeout: OS_PROXY_CMD_TIMEOUT_MS });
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
  const env = gnomeExecEnv();
  const set = async (key: string, val: string): Promise<void> => {
    await exec('gsettings', ['set', 'org.gnome.system.proxy', key, val], { env, timeout: OS_PROXY_CMD_TIMEOUT_MS });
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
  await exec(cmd, args, { env: gnomeExecEnv(), timeout: OS_PROXY_CMD_TIMEOUT_MS });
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
    active: tunActive,
    configured: tunState !== null,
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
      // (disk full / permissions): leaving it captured with no snapshot would
      // make status read `external` and turn disable into a no-op.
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
 */
export async function disableGlobalProxy(targetPort: number, bypassList: string[]): Promise<GlobalProxyStatus> {
  const platform = process.platform;
  const snapshot = readSnapshot();
  if (!snapshot) {
    // Nothing owned — deliberately a no-op: without a snapshot Global Proxy
    // never held the pointer, so touching the OS proxy here could blind-off
    // a proxy OCR never set (a user's clash/v2ray).
    return getGlobalProxyStatus(targetPort, bypassList);
  }
  // Keep the snapshot if the OS clear fails: it is the only copy of the
  // pre-OCR state and the console offers a retry through the same action.
  if (platform === 'win32') await winClear();
  else if (platform === 'darwin') await macClear(await macServices());
  else await gnomeClear();
  clearSnapshot();
  return getGlobalProxyStatus(targetPort, bypassList);
}

/**
 * Remove every residue of the system-proxy capture mode before TUN takes
 * over. An ownership snapshot (including the legacy `system-proxy.json`) is
 * cleared through the verified disable path; a still-set OS pointer to our
 * ingress raises so TUN is never armed while the machine is captured twice.
 * Without an ownership snapshot OCR never armed the OS proxy, so an external
 * proxy is deliberately left untouched.
 */
export async function clearSystemProxyResidueBeforeTun(targetPort: number, bypassList: string[]): Promise<void> {
  const snapshot = readSnapshot();
  if (!snapshot) return;
  await disableGlobalProxy(targetPort, bypassList);
  if (readSnapshot()) {
    throw new Error('the OS proxy ownership snapshot could not be cleared');
  }
  if (!platformSupported(process.platform)) return;
  const livePorts = liveIngressListenPorts({
    ...(getRuntimeConfigRef()?.ingressProxy ?? {}),
    port: targetPort,
  });
  const targetServer = `127.0.0.1:${livePorts.port}`;
  let current: string | undefined;
  let readable = true;
  try {
    current = await readCurrentServer(process.platform);
  } catch {
    readable = false;
  }
  if (readable && current === targetServer) {
    throw new Error(`the OS proxy still points at ${targetServer} after clearing the system-proxy mode`);
  }
}
