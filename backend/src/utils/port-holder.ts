/**
 * Who is LISTENING on a local TCP port (ADR-0060 revision 2026-12-19).
 *
 * ONE implementation for every caller that has to name a listener it holds no
 * pid record for: the mihomo and headroom sidecars stopping a core that was
 * started by hand, and the inbound proxy explaining a refused bind. It used to
 * be copied per module, one copy async with a timeout and one `spawnSync`
 * without — the same lookup answering to two different liveness contracts.
 *
 * Async on purpose: both tools are process creations that routinely take
 * seconds on Windows, and the callers run on boot / stop / start-failure paths
 * — a `spawnSync` here would freeze the event loop behind a PowerShell cold
 * start. The lookup is best-effort: a missing tool, a timeout or an unparseable
 * answer all read as "unknown" (`null`), never as a failure of the caller.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PORT_HOLDER_LOOKUP_TIMEOUT_MS } from '../config/defaults.js';

const exec = promisify(execFile);

/** What is known about the listening owner of a local TCP port. */
export interface PortHolder {
  pid: number;
  /** Executable name without path or extension; absent when it could not be read. */
  name?: string;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** First integer token of the tool's first line; `null` for anything else. */
function firstPid(stdout: string): number | null {
  const token = stdout.trim().split(/\r?\n/)[0]?.trim().split(/\s+/)[0];
  if (!token || !/^\d+$/.test(token)) return null;
  const pid = Number(token);
  return pid > 0 ? pid : null;
}

/**
 * Windows: one PowerShell call answers both facts, so a pid-only caller never
 * pays a second process creation for a name it will drop.
 */
const windowsScript = (port: number, withName: boolean): string =>
  withName
    ? `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ` +
      "Select-Object -First 1; if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; " +
      "'{0} {1}' -f $c.OwningProcess, $p.ProcessName }"
    : `(Get-NetTCPConnection -LocalPort ${port} -State Listen | Select-Object -First 1).OwningProcess`;

/** macOS / Linux: `comm` may carry a path (`/Applications/X.app/…/X`); keep the basename. */
async function posixName(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: PORT_HOLDER_LOOKUP_TIMEOUT_MS,
    });
    const name = stdout.trim().split(/\r?\n/)[0]?.trim();
    if (!name) return undefined;
    return name.slice(name.lastIndexOf('/') + 1) || undefined;
  } catch {
    return undefined;
  }
}

async function lookup(port: number, withName: boolean): Promise<PortHolder | null> {
  if (!validPort(port)) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await exec('powershell', ['-NoProfile', '-Command', windowsScript(port, withName)], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: PORT_HOLDER_LOOKUP_TIMEOUT_MS,
      });
      const pid = firstPid(stdout);
      if (pid === null) return null;
      const name = stdout.trim().split(/\r?\n/)[0]?.trim().split(/\s+/).slice(1).join(' ').trim();
      return name ? { pid, name } : { pid };
    }
    const { stdout } = await exec('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8', timeout: PORT_HOLDER_LOOKUP_TIMEOUT_MS });
    const pid = firstPid(stdout);
    if (pid === null) return null;
    // The name is a second tool run, so only a caller that asked for it pays.
    const name = withName ? await posixName(pid) : undefined;
    return name ? { pid, name } : { pid };
  } catch {
    return null;
  }
}

/** The pid listening on a local port, or `null` when it cannot be identified. */
export async function pidByPort(port: number): Promise<number | null> {
  return (await lookup(port, false))?.pid ?? null;
}

/**
 * The pid AND process name of the listener on a local port — what a "port
 * already in use" report owes the operator, because a bare pid forces them to
 * open a task manager to learn which program to close or reconfigure.
 */
export async function findPortHolder(port: number): Promise<PortHolder | null> {
  return lookup(port, true);
}
