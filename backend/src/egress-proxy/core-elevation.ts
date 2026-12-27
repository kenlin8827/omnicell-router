/**
 * Requesting elevation for the proxy core (ADR-0065) — the gateway side.
 *
 * The gateway stays unprivileged and asks the operating system to start the
 * privileged proxy-core supervisor (`core-supervisor.ts`) under
 * `--proxy-core-supervisor <spec>`. One request per platform, each answered
 * by the OS's own consent UI:
 *
 *   Windows  PowerShell `Start-Process -Verb RunAs` (UAC consent)
 *   macOS    `osascript … with administrator privileges` (authorization dialog)
 *   Linux    `pkexec` (polkit authentication agent)
 *
 * Elevation does not carry an environment across the boundary — a consented
 * process gets the account's default one, pkexec a scrubbed one — so the
 * supervisor learns everything from the spec file and nothing from us.
 *
 * The outcome is three-valued because the console says three different
 * things: `declined` (the operator said no), `unavailable` (this session
 * cannot ask at all — no GUI session, no polkit agent, no pkexec) and
 * `granted`. Windows reports the user's cancellation as a specific HRESULT
 * and macOS as a specific AppleScript error, so the two are told apart by
 * code, never by localized message text.
 *
 * Nothing here imports a project module except the PATH resolver: this file
 * is imported by the TUN capability probe, which is a leaf.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { commandResolves, osCommandEnv } from '../utils/run-command.js';

export type ElevationOutcome = 'granted' | 'declined' | 'unavailable';

export interface ElevationRuntime {
  /** Absolute path of THIS binary (the compiled sidecar, or bun in a dev tree). */
  bin: string;
  /** Arguments that turn it into the gateway entry — the supervisor flag is appended. */
  args: string[];
  cwd?: string;
}

export interface ElevationRequest {
  runtime: ElevationRuntime;
  specPath: string;
  /** SHA-256 of the exact bytes `specPath` holds. It rides on the command
   *  line — the one input that crosses the consent boundary — so the
   *  privileged role can refuse a spec rewritten in the user-writable work
   *  dir while the dialog was up. */
  specSha256: string;
  /** Where the privileged side redirects its output (macOS shell form; the
   *  Windows and Linux launchers hand the supervisor a log fd instead). */
  logPath: string;
}

export interface ElevationResult {
  outcome: ElevationOutcome;
  detail: string;
}

export const SUPERVISOR_ROLE_FLAG = '--proxy-core-supervisor';

/** How long the operator may look at the consent dialog. UAC itself gives up
 *  after two minutes; the other platforms have no such bound. */
export const ELEVATION_DEADLINE_MS = 5 * 60_000;

const SSH_ENV_KEYS = ['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT'] as const;

/**
 * Can this process ask for elevation at all? A consent dialog needs an
 * interactive desktop session: over SSH, or on Linux without a display or a
 * polkit agent to answer for, the request cannot even be shown, and the
 * console must offer the manual path (`sudo ocr start`) instead of a prompt
 * that never appears.
 */
export function canRequestElevation(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // Every platform needs an interactive desktop session. An SSH session has
  // none (win32-OpenSSH marks its sessions the same way), and the launcher's
  // "cancelled" answer there would otherwise be read as the operator's refusal.
  if (SSH_ENV_KEYS.some((key) => !!env[key])) return false;
  if (platform === 'win32') return true;
  if (platform === 'darwin') return true;
  if (platform === 'linux') {
    // An AppImage runs out of a FUSE mount only the mounting user may read:
    // root cannot exec the backend inside it, so pkexec can only fail. The
    // manual elevated start stays the path there (the .deb installs to a
    // root-owned /usr/bin and has no such limit).
    if (env.APPIMAGE) return false;
    // Resolved against the given PATH first, the live one as a fallback.
    return (!!env.DISPLAY || !!env.WAYLAND_DISPLAY)
      && commandResolves('pkexec', (env.PATH || '').split(path.delimiter).filter(Boolean));
  }
  return false;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * One `Start-Process -ArgumentList` element. With `-Verb` the cmdlet joins the
 * elements with spaces and hands the string to ShellExecute, and the CHILD
 * parses it by the CRT rules, where only double quotes group. A PowerShell
 * single-quoted element therefore splits at its first space (measured on
 * Windows PowerShell 5.1: a spec path under a profile with a space in its
 * name never reached the supervisor). So the element's VALUE is the argument
 * in CRT quoting, itself spelled as a PowerShell literal.
 */
function winArgument(value: string): string {
  // CRT quoting: backslashes are literal unless they run into a double quote,
  // and a run ending the argument is doubled so it cannot escape the closer.
  const quoted = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  return psQuote(quoted);
}

/** The PowerShell array literal handed to `-ArgumentList`. Pure, so the
 *  spelling is assertable on any host. */
export function winArgumentList(args: string[]): string {
  return args.map(winArgument).join(',');
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** AppleScript string literal (double quotes; the shell form only uses single quotes). */
function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * The launcher command for one platform. Pure, so the three spellings are
 * assertable without a consent dialog.
 */
export function elevationCommandFor(
  platform: NodeJS.Platform,
  runtime: ElevationRuntime,
  specPath: string,
  specSha256: string,
  logPath: string,
): { cmd: string; args: string[] } | null {
  const roleArgs = [...runtime.args, SUPERVISOR_ROLE_FLAG, specPath, specSha256];
  if (platform === 'win32') {
    // The elevated program is OUR binary, never a cmd wrapper: the consent
    // dialog names what is actually being elevated. Cancelled consent is
    // reported by HRESULT so the outcome survives a localized Windows.
    // `-FilePath` / `-WorkingDirectory` are PowerShell strings; the
    // `-ArgumentList` elements are the child's own quoted arguments.
    const argumentList = winArgumentList(roleArgs);
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      'try {',
      `  $p = Start-Process -FilePath ${psQuote(runtime.bin)} -ArgumentList ${argumentList} -Verb RunAs -WindowStyle Hidden -PassThru${runtime.cwd ? ` -WorkingDirectory ${psQuote(runtime.cwd)}` : ''}`,
      '  "PID=" + $p.Id',
      '} catch {',
      '  $inner = $_.Exception.InnerException',
      '  $hr = if ($inner) { $inner.HResult } else { $_.Exception.HResult }',
      '  $native = if ($inner -and $inner.NativeErrorCode) { $inner.NativeErrorCode } else { 0 }',
      '  $type = if ($inner) { $inner.GetType().FullName } else { $_.Exception.GetType().FullName }',
      '  "ERR=" + $hr + "|NATIVE=" + $native + "|TYPE=" + $type + "|" + $_.Exception.Message',
      '  exit 1',
      '}',
    ].join('\n');
    return { cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', ps] };
  }
  if (platform === 'darwin') {
    // Backgrounded inside the privileged shell so osascript returns at once
    // with the supervisor pid. `do shell script` only returns once every
    // output descriptor is closed and the trampoline may hang up its
    // children when it exits, so the job is detached on all three standard
    // descriptors and ignores HUP; it outlives the AppleScript run.
    const sh = `nohup ${[shQuote(runtime.bin), ...roleArgs.map(shQuote)].join(' ')} > ${shQuote(logPath)} 2>&1 < /dev/null & echo $!`;
    return { cmd: 'osascript', args: ['-e', `do shell script ${appleScriptString(sh)} with administrator privileges`] };
  }
  if (platform === 'linux') {
    // pkexec stays in the foreground as the supervisor's parent; the caller
    // watches the status file, not this launcher's exit.
    return { cmd: 'pkexec', args: [runtime.bin, ...roleArgs] };
  }
  return null;
}

/** One captured run of a launcher: exit code, both streams. */
export interface CapturedRun {
  code: number | null;
  stdout: string;
  stderr: string;
  notFound: boolean;
}

/**
 * Spawn one launcher, capture both streams, and give up after the
 * elevation deadline: the operator may sit on the consent dialog
 * and UAC itself gives up after two minutes, but past the deadline
 * the launcher is dropped so the run can never hang its caller.
 * Shared by every one-shot elevated command (the core supervisor's
 * launcher is NOT one — it never waits on the elevated process).
 */
export function runCapturedCommand(
  command: { command: string; args: string[]; env?: NodeJS.ProcessEnv },
  deadlineMs = ELEVATION_DEADLINE_MS,
): Promise<CapturedRun> {
  return new Promise<CapturedRun>((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      env: command.env ?? osCommandEnv(),
      // PowerShell's own console never flashes; the consent dialog
      // is a separate secure-desktop window regardless.
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, stdout, stderr, notFound: false });
    }, deadlineMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, notFound: false });
    });
  });
}

/** ERROR_CANCELLED, as PowerShell surfaces it from a dismissed UAC dialog. */
const WIN_CANCELLED_HR = -2147023673; // 0x800704C7
const WIN_CANCELLED_NATIVE = 1223;
const MAC_CANCELLED_RE = /User canceled|-128\b/;
const MAC_NO_DIALOG_RE = /No user interaction allowed|-1713\b|not allowed to send Apple events|-1743\b/;
const WIN_CANCELLED_RE = /canceled by the user|cancelled by the user/i;
/** pkexec reports a dismissed dialog and a caller with no logind session
 *  alike as exit 126 + "Not authorized"; only the helper's own line tells the
 *  operator's "no" from "nobody could even ask". */
const LINUX_AUTH_FAILED_RE = /AUTHENTICATION FAILED|dismissed|cancelled|canceled/i;
const LINUX_NO_AGENT_RE = /No session for cookie|No polkit authentication agent|polkit|Failed to execute|not found|execvp|Command not found|error response to PolicyKit/i;

/**
 * Classify a launcher that exited before the supervisor showed up.
 * Pure: the exit code and both streams are the whole input.
 */
export function elevationOutcomeFor(
  platform: NodeJS.Platform,
  result: { code: number | null; stdout: string; stderr: string; notFound: boolean },
): ElevationResult {
  if (result.notFound) {
    return { outcome: 'unavailable', detail: 'the elevation helper is not installed' };
  }
  if (result.code === 0 || /^PID=\d+/m.test(result.stdout)) {
    return { outcome: 'granted', detail: '' };
  }
  const text = `${result.stdout}\n${result.stderr}`;
  if (platform === 'win32') {
    const hr = /ERR=(-?\d+)/.exec(text);
    const native = /NATIVE=(\d+)/.exec(text);
    if ((hr && Number(hr[1]) === WIN_CANCELLED_HR) || (native && Number(native[1]) === WIN_CANCELLED_NATIVE) || WIN_CANCELLED_RE.test(text)) {
      return { outcome: 'declined', detail: 'the administrator prompt was dismissed' };
    }
    return { outcome: 'unavailable', detail: text.trim().split('\n').filter(Boolean).pop() ?? 'elevation could not be requested' };
  }
  if (platform === 'darwin') {
    if (MAC_CANCELLED_RE.test(text)) return { outcome: 'declined', detail: 'the authorization dialog was cancelled' };
    if (MAC_NO_DIALOG_RE.test(text)) return { outcome: 'unavailable', detail: 'no interactive session can show the authorization dialog' };
    return { outcome: 'unavailable', detail: text.trim() || 'elevation could not be requested' };
  }
  if (platform === 'linux') {
    // No session / no agent / nothing to exec is never the operator's answer.
    if (LINUX_NO_AGENT_RE.test(text) || result.code === 127) {
      return { outcome: 'unavailable', detail: text.trim() || 'polkit could not be reached from this session' };
    }
    // pkexec answers 126 for a dismissed dialog AND for a caller outside a
    // logind session; only the helper's own line means the operator said no.
    if (LINUX_AUTH_FAILED_RE.test(text)) {
      return { outcome: 'declined', detail: 'the authentication dialog was dismissed' };
    }
    return { outcome: 'unavailable', detail: text.trim() || 'polkit could not be reached from this session' };
  }
  return { outcome: 'unavailable', detail: `${platform} cannot request elevation` };
}

export interface ElevationDeps {
  spawnImpl?: (cmd: string, args: string[], opts: Record<string, unknown>) => ElevationLauncherLike;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  /** Poll hook: has the privileged side written a status carrying our token yet? */
  statusAppeared?: () => boolean;
}

export interface ElevationLauncherLike {
  pid?: number;
  once(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  stdout?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
}

/**
 * Ask the OS to start the supervisor and wait until it exists (status file
 * carrying our token) or the request is refused. Never waits for the
 * supervisor to EXIT — on Linux the launcher is its parent and lives as long
 * as it does.
 */
export async function requestCoreElevation(
  request: ElevationRequest,
  deps: ElevationDeps = {},
): Promise<ElevationResult> {
  const platform = deps.platform ?? process.platform;
  const command = elevationCommandFor(platform, request.runtime, request.specPath, request.specSha256, request.logPath);
  if (!command) return { outcome: 'unavailable', detail: `${platform} cannot request elevation` };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadlineMs = deps.deadlineMs ?? ELEVATION_DEADLINE_MS;
  const spawnImpl = deps.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, args, opts as never) as unknown as ElevationLauncherLike);
  const statusAppeared = deps.statusAppeared ?? (() => false);

  return await new Promise<ElevationResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let exited: { code: number | null; notFound: boolean } | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let proc: ElevationLauncherLike;
    const finish = (result: ElevationResult): void => {
      if (settled) return;
      settled = true;
      // Declared before the launch: a launcher that throws synchronously
      // settles here while no timer exists yet.
      clearTimeout(timer);
      resolve(result);
    };
    try {
      proc = spawnImpl(command.cmd, command.args, {
        // Windows: PowerShell's own console never flashes; the consent
        // dialog is a separate secure-desktop window regardless.
        windowsHide: true,
        shell: false,
        detached: platform === 'linux',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      finish({ outcome: 'unavailable', detail: `could not start ${command.cmd} (${code ?? 'spawn failed'})` });
      return;
    }
    proc.stdout?.on('data', (chunk: unknown) => { stdout += String(chunk); });
    proc.stderr?.on('data', (chunk: unknown) => { stderr += String(chunk); });
    proc.once('error', (err: NodeJS.ErrnoException) => {
      exited = { code: null, notFound: err.code === 'ENOENT' };
    });
    proc.once('exit', (code: number | null) => {
      exited = { code, notFound: exited?.notFound ?? false };
    });
    timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ outcome: 'unavailable', detail: 'no answer to the elevation request in time' });
    }, deadlineMs);
    const poll = async (): Promise<void> => {
      for (;;) {
        if (settled) return;
        if (statusAppeared()) {
          finish({ outcome: 'granted', detail: '' });
          return;
        }
        if (exited) {
          // Give a still-running stream a beat to flush before classifying.
          await sleep(50);
          finish(elevationOutcomeFor(platform, { code: exited.code, stdout, stderr, notFound: exited.notFound }));
          return;
        }
        await sleep(200);
      }
    };
    void poll();
  });
}
