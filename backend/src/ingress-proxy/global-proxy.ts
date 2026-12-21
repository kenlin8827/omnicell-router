import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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

export type GlobalProxyState = 'off' | 'on' | 'external' | 'stale' | 'unsupported';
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

/** Loopback + the rule table's literal `direct` hosts, in the platform's override syntax. */
export function buildOverride(bypassList: string[], platform: NodeJS.Platform): string {
  const hosts = ['localhost', '127.0.0.1', '<local>'];
  for (const h of bypassList) {
    if (h) hosts.push(h);
  }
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

const WIN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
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

async function winRead(): Promise<WinSnapshot & { _server?: string }> {
  const { stdout } = await exec('reg', ['query', WIN_KEY]);
  const get = (name: string): string => {
    const m = new RegExp(`\\s${name}\\s+REG_(SZ|DWORD)\\s+(.*)`, 'i').exec(stdout);
    return m ? m[2].trim() : '';
  };
  const hex = (v: string): number => (v.startsWith('0x') ? parseInt(v, 16) : parseInt(v, 10) || 0);
  return {
    ProxyEnable: hex(get('ProxyEnable')),
    ProxyServer: get('ProxyServer'),
    ProxyOverride: get('ProxyOverride'),
    AutoConfigURL: get('AutoConfigURL'),
    _server: normalizeProxyServer(get('ProxyServer'), hex(get('ProxyEnable')), get('AutoConfigURL')),
  };
}

async function winSet(server: string, override: string): Promise<void> {
  const args = (v: string, t: string, d: string): string[] => ['add', WIN_KEY, '/v', v, '/t', t, '/d', d, '/f'];
  await exec('reg', args('ProxyEnable', 'REG_DWORD', '1'));
  await exec('reg', args('ProxyServer', 'REG_SZ', server));
  await exec('reg', args('ProxyOverride', 'REG_SZ', override));
  // A PAC URL wins over ProxyEnable/ProxyServer — park it while we own the proxy.
  await exec('reg', ['delete', WIN_KEY, '/v', 'AutoConfigURL', '/f']).catch(() => {});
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
  const args = (v: string, t: string, d: string): string[] => ['add', WIN_KEY, '/v', v, '/t', t, '/d', d, '/f'];
  await exec('reg', args('ProxyEnable', 'REG_DWORD', String(s.ProxyEnable)));
  await exec('reg', args('ProxyServer', 'REG_SZ', s.ProxyServer));
  await exec('reg', args('ProxyOverride', 'REG_SZ', s.ProxyOverride));
  if (s.AutoConfigURL) await exec('reg', args('AutoConfigURL', 'REG_SZ', s.AutoConfigURL)).catch(() => {});
}

/** Wipe the OS proxy settings outright: proxy off, fields blanked, and any
 *  PAC the OS picked up while we owned the pointer removed with them. */
async function winClear(): Promise<void> {
  const args = (v: string, t: string, d: string): string[] => ['add', WIN_KEY, '/v', v, '/t', t, '/d', d, '/f'];
  await exec('reg', args('ProxyEnable', 'REG_DWORD', '0'));
  await exec('reg', args('ProxyServer', 'REG_SZ', ''));
  await exec('reg', args('ProxyOverride', 'REG_SZ', ''));
  // winSet parks AutoConfigURL for the same reason: a PAC surviving the clear
  // would keep routing traffic after Global Proxy is gone.
  await exec('reg', ['delete', WIN_KEY, '/v', 'AutoConfigURL', '/f']).catch(() => {});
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
    const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_ENV_CLEANUP_PS], { windowsHide: true });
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
    const shown = await exec('netsh', ['winhttp', 'show', 'proxy'], { windowsHide: true });
    const configured = /:\d{2,5}\b/.test(String(shown.stdout));
    await exec('netsh', ['winhttp', 'reset', 'proxy'], { windowsHide: true });
    if (configured) result.cleared.push('WinHTTP');
  } catch {
    result.skipped.push('WinHTTP');
  }
  return result;
}

/* ── darwin ────────────────────────────────────────────────────────────── */

async function macServices(): Promise<string[]> {
  const { stdout } = await exec('networksetup', ['-listallnetworkservices']);
  return stdout
    .split('\n')
    .slice(1) // first line is the legend
    .map(l => l.replace(/^\*/, '').trim())
    .filter(l => l && !l.includes('(disabled)'));
}

async function macRead(service: string): Promise<MacServiceSnapshot> {
  const trip = async (kind: 'web' | 'secure' | 'socksfirewall'): Promise<{ enabled: boolean; host: string; port: number }> => {
    const { stdout } = await exec('networksetup', [`-get${kind}proxy`, service]);
    const enabled = /Enabled: Yes/.test(stdout);
    const host = /Server: (.*)/.exec(stdout)?.[1]?.trim() ?? '';
    const port = parseInt(/Port: (\d+)/.exec(stdout)?.[1] ?? '0', 10) || 0;
    return { enabled, host, port };
  };
  const { stdout } = await exec('networksetup', ['-getproxybypassdomains', service]);
  const bypass = stdout.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('There aren'));
  return {
    service,
    web: await trip('web'),
    secure: await trip('secure'),
    socks: await trip('socksfirewall'),
    bypass,
  };
}

async function macSet(service: string, server: string, overrideHosts: string[], socksServer?: string): Promise<void> {
  const [host, port] = server.split(':');
  await exec('networksetup', ['-setwebproxy', service, host, port]);
  await exec('networksetup', ['-setsecurewebproxy', service, host, port]);
  if (socksServer) {
    const [socksHost, socksPort] = socksServer.split(':');
    await exec('networksetup', ['-setsocksfirewallproxy', service, socksHost, socksPort]);
  }
  await exec('networksetup', ['-setproxybypassdomains', service, ...overrideHosts]);
}

async function macRestore(s: MacServiceSnapshot): Promise<void> {
  const svc = s.service;
  if (s.web.enabled && s.web.host) {
    await exec('networksetup', ['-setwebproxy', svc, s.web.host, String(s.web.port)]);
  } else {
    await exec('networksetup', ['-setwebproxystate', svc, 'off']);
  }
  if (s.secure.enabled && s.secure.host) {
    await exec('networksetup', ['-setsecurewebproxy', svc, s.secure.host, String(s.secure.port)]);
  } else {
    await exec('networksetup', ['-setsecurewebproxystate', svc, 'off']);
  }
  // Older snapshots predate the SOCKS5 inlet (`socks` absent) — restore only
  // what was recorded, never invent a state for a field that did not exist.
  if (s.socks) {
    if (s.socks.enabled && s.socks.host) {
      await exec('networksetup', ['-setsocksfirewallproxy', svc, s.socks.host, String(s.socks.port)]);
    } else {
      await exec('networksetup', ['-setsocksfirewallproxystate', svc, 'off']);
    }
  }
  if (s.bypass.length) {
    await exec('networksetup', ['-setproxybypassdomains', svc, ...s.bypass]);
  }
}

/** Wipe the OS proxy settings outright on every service; the bypass list is
 *  left alone — it is inert once both proxies are off. */
async function macClear(services: string[]): Promise<void> {
  await Promise.all(services.flatMap(svc => [
    exec('networksetup', ['-setwebproxystate', svc, 'off']),
    exec('networksetup', ['-setsecurewebproxystate', svc, 'off']),
    exec('networksetup', ['-setsocksfirewallproxystate', svc, 'off']),
  ]));
}

/* ── linux GNOME ───────────────────────────────────────────────────────── */

async function gnomeRead(): Promise<GnomeSnapshot> {
  const g = async (key: string): Promise<string> => {
    const { stdout } = await exec('gsettings', ['get', 'org.gnome.system.proxy', key]);
    return stdout.trim();
  };
  const parseHost = (v: string): string => (/^'(.*)'$/.exec(v)?.[1] ?? v.replace(/^'/, '').replace(/'$/, ''));
  const trip = async (kind: 'http' | 'https' | 'socks'): Promise<GnomeSnapshot['http']> => ({
    host: parseHost(await g(`${kind}.host`)),
    port: parseInt(await g(`${kind}.port`), 10) || 0,
  });
  const ignoreRaw = await g('ignore-hosts');
  let ignoreHosts: string[] = [];
  try {
    ignoreHosts = JSON.parse(ignoreRaw.replace(/^@as /, '')) as string[];
  } catch {}
  return {
    mode: parseHost(await g('mode')),
    http: await trip('http'),
    https: await trip('https'),
    socks: await trip('socks'),
    ignoreHosts,
  };
}

async function gnomeSet(server: string, ignoreHosts: string[], socksServer?: string): Promise<void> {
  const [host, port] = server.split(':');
  const s = async (key: string, val: string): Promise<void> => {
    await exec('gsettings', ['set', 'org.gnome.system.proxy', key, val]);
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
    await exec('gsettings', ['set', 'org.gnome.system.proxy', key, val]);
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
    await set('ignore-hosts', JSON.stringify(snap.ignoreHosts));
  }
}

/** Wipe the OS proxy settings outright: mode none. Host/port values are left
 *  in place — gsettings has no wipe, and an inert `none` mode is the cleared
 *  state GNOME's own settings UI shows. */
async function gnomeClear(): Promise<void> {
  await exec('gsettings', ['set', 'org.gnome.system.proxy', 'mode', "'none'"]);
}

/* ── public surface ────────────────────────────────────────────────────── */

function platformSupported(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin' || (platform === 'linux' && Boolean(process.env.XDG_CURRENT_DESKTOP && /gnome|unity|cinnamon/i.test(process.env.XDG_CURRENT_DESKTOP)));
}

/** Current OS proxy server, for ownership comparison. */
async function readCurrentServer(platform: NodeJS.Platform): Promise<string | undefined> {
  try {
    if (platform === 'win32') return (await winRead())._server || undefined;
    if (platform === 'darwin') {
      const svc = (await macServices())[0];
      if (!svc) return undefined;
      const s = await macRead(svc);
      const pick = s.secure.enabled && s.secure.host ? s.secure : s.web.enabled && s.web.host ? s.web : undefined;
      return pick ? `${pick.host}:${pick.port}` : undefined;
    }
    if (platform === 'linux') {
      const g = await gnomeRead();
      return g.mode === 'manual' && g.http.host ? `${g.http.host}:${g.http.port}` : undefined;
    }
  } catch {
    return undefined;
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
      for (const svc of await macServices()) {
        const s = await macRead(svc);
        const pick = s.secure.enabled && s.secure.host ? s.secure : s.web.enabled && s.web.host ? s.web : undefined;
        if (pick) return { server: `${pick.host}:${pick.port}`, bypass: s.bypass };
      }
      return undefined;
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
  const currentServer = await readCurrentServer(platform);
  if (snapshot) {
    // Ownership is judged against OUR current target, not the snapshot's
    // original target: a snapshot written before the ingress port moved (or
    // by the retired Clash target) is stale, never "active".
    const owned = currentServer === targetServer;
    return { ...base, state: owned ? 'on' : 'stale', currentServer, snapshot };
  }
  return { ...base, state: currentServer ? 'external' : 'off', currentServer };
}

/** Point the OS proxy at the ingress proxy, snapshotting the pre-OCR state first. */
export async function enableGlobalProxy(
  targetPort: number,
  bypassList: string[],
  socksPort?: number,
): Promise<GlobalProxyStatus> {
  const platform = process.platform;
  if (!platformSupported(platform)) throw new Error(`global proxy not supported on ${platform}`);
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
  const overrideHosts = ['localhost', '127.0.0.1', '<local>', ...bypassList.filter(Boolean)];
  // `refresh` and `repoint` both keep the snapshot's PRE-OCR payload; only a
  // first `snapshot` reads the OS. A refresh still re-asserts the pointer (and
  // the SOCKS server) idempotently so a moved `ingressProxy.socksPort` lands.
  const original = plan === 'snapshot' ? undefined : snapshot;
  if (platform === 'win32') {
    const snap = original ? original.win! : await winRead();
    await winSet(winProxyServerString(targetServer, socksServer), buildOverride(bypassList, platform));
    writeSnapshot({ platform, setAt: Date.now(), targetServer, win: snap });
  } else if (platform === 'darwin') {
    const services = await macServices();
    const snaps = original ? original.mac! : await Promise.all(services.map(macRead));
    await Promise.all(services.map(svc => macSet(svc, targetServer, overrideHosts, socksServer)));
    writeSnapshot({ platform, setAt: Date.now(), targetServer, mac: snaps });
  } else {
    const snap = original ? original.gnome! : await gnomeRead();
    await gnomeSet(targetServer, overrideHosts, socksServer);
    writeSnapshot({ platform, setAt: Date.now(), targetServer, gnome: snap });
  }
  return getGlobalProxyStatus(targetPort, bypassList);
}

async function restoreSnapshotPayload(snapshot: GlobalProxySnapshot): Promise<void> {
  if (snapshot.win) await winRestore(snapshot.win);
  if (snapshot.mac) await Promise.all(snapshot.mac.map(macRestore));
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
