import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ELEVATION_DEADLINE_MS,
  SUPERVISOR_ROLE_FLAG,
  canRequestElevation,
  elevationCommandFor,
  elevationOutcomeFor,
  requestCoreElevation,
  winArgumentList,
  type ElevationLauncherLike,
  type ElevationRequest,
} from '../../src/egress-proxy/core-elevation.js';

const RUNTIME = { bin: '/opt/ocr/bin/ocr-backend.exe', args: [] as string[] };
const SPEC = '/home/op/.omnicell-router/envs/default/mihomo/core-supervisor.spec.json';
const LOG = '/home/op/.omnicell-router/envs/default/mihomo/core-supervisor.log';
const DIGEST = 'f'.repeat(64);
const request = (over: Partial<ElevationRequest> = {}): ElevationRequest => ({ runtime: RUNTIME, specPath: SPEC, specSha256: DIGEST, logPath: LOG, ...over });

/** The values of a PowerShell single-quoted array literal, as the cmdlet sees them. */
function psArrayValues(literal: string): string[] {
  return [...literal.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
}

/**
 * The CRT's own command-line parser (the `CommandLineToArgvW` rules): only
 * double quotes group, and a backslash is literal unless it runs into one.
 * This is how the elevated child splits what PowerShell joined for it.
 */
function crtSplit(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (ch === '\\') {
      let run = 1;
      while (line[i + run] === '\\') run++;
      if (line[i + run] === '"') {
        current += '\\'.repeat(Math.floor(run / 2));
        if (run % 2 === 1) current += '"';
        i += run % 2 === 1 ? run : run - 1;
        continue;
      }
      current += '\\'.repeat(run);
      i += run - 1;
      continue;
    }
    if (!quoted && (ch === ' ' || ch === '\t')) {
      if (current) out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

class FakeLauncher extends EventEmitter {
  pid = 4321;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed: string[] = [];
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal ?? 'SIGTERM');
    return true;
  }
  finish(code: number | null, stdout = '', stderr = ''): void {
    if (stdout) this.stdout.emit('data', stdout);
    if (stderr) this.stderr.emit('data', stderr);
    this.emit('exit', code);
  }
}

describe('canRequestElevation', () => {
  test('Desktop sessions can ask on every platform; SSH sessions never can', () => {
    expect(canRequestElevation('win32', {})).toBe(true);
    expect(canRequestElevation('darwin', {})).toBe(true);
    expect(canRequestElevation('darwin', { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' })).toBe(false);
    expect(canRequestElevation('darwin', { SSH_TTY: '/dev/ttys000' })).toBe(false);
    expect(canRequestElevation('linux', { SSH_CLIENT: 'x' })).toBe(false);
    // win32-OpenSSH marks its sessions the same way; there the consent dialog
    // cannot be shown either, and the launcher's "cancelled" would be read as
    // the operator's refusal.
    expect(canRequestElevation('win32', { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' })).toBe(false);
  });

  test('Linux needs a display and a pkexec the session can resolve', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-elev-path-'));
    expect(canRequestElevation('linux', { PATH: empty })).toBe(false);
    expect(canRequestElevation('linux', { PATH: empty, DISPLAY: ':0' })).toBe(false);
    const bin = path.join(empty, 'bin');
    fs.mkdirSync(bin);
    // The PATH resolver is host-platform aware: Windows only counts a
    // PATHEXT-suffixed file as runnable.
    fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'pkexec.exe' : 'pkexec'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(canRequestElevation('linux', { PATH: bin, WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(canRequestElevation('linux', { PATH: bin, DISPLAY: ':0', SSH_CONNECTION: 'x' })).toBe(false);
    // An AppImage's FUSE mount is invisible to root: pkexec could never exec
    // the backend inside it, so the manual elevated start stays the path.
    expect(canRequestElevation('linux', { PATH: bin, DISPLAY: ':0', APPIMAGE: '/home/op/Downloads/OmniCellRouter.AppImage' })).toBe(false);
    expect(canRequestElevation('aix', {})).toBe(false);
    fs.rmSync(empty, { recursive: true, force: true });
  });
});

describe('elevationCommandFor', () => {
  test('Windows elevates OUR binary through Start-Process -Verb RunAs and reports cancellation by HRESULT', () => {
    const command = elevationCommandFor('win32', RUNTIME, SPEC, DIGEST, LOG)!;
    expect(command.cmd).toBe('powershell');
    expect(command.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    const ps = command.args[3]!;
    expect(ps).toContain(`-FilePath '${RUNTIME.bin}'`);
    expect(ps).toContain(`-ArgumentList '"${SUPERVISOR_ROLE_FLAG}"','"${SPEC}"','"${DIGEST}"'`);
    expect(ps).toContain('-Verb RunAs -WindowStyle Hidden -PassThru');
    expect(ps).toContain('"PID=" + $p.Id');
    expect(ps).toContain('"ERR=" + $hr + "|NATIVE=" + $native + "|TYPE=" + $type');
    expect(ps).not.toContain('cmd.exe');
    // Single quotes inside a path are doubled, PowerShell-style.
    const quoted = elevationCommandFor('win32', { bin: "C:\\op's\\ocr.exe", args: [] }, SPEC, DIGEST, LOG)!;
    expect(quoted.args[3]).toContain(`-FilePath 'C:\\op''s\\ocr.exe'`);
    // A profile with a space in its name: each `-ArgumentList` element is the
    // argument in CRT quoting (double quotes). A bare single-quoted element
    // splits at the space, and the supervisor never reads its spec.
    const spaced = elevationCommandFor('win32', RUNTIME, 'C:\\Users\\First Last\\spec.json', DIGEST, LOG)!;
    expect(spaced.args[3]).toContain(`-ArgumentList '"${SUPERVISOR_ROLE_FLAG}"','"C:\\Users\\First Last\\spec.json"','"${DIGEST}"'`);
    // A working directory rides along when the entry needs one (dev tree).
    const withCwd = elevationCommandFor('win32', { ...RUNTIME, args: ['run', 'x.ts'], cwd: 'D:\\repo' }, SPEC, DIGEST, LOG)!;
    expect(withCwd.args[3]).toContain(`-WorkingDirectory 'D:\\repo'`);
    expect(withCwd.args[3]).toContain(`'"run"','"x.ts"','"${SUPERVISOR_ROLE_FLAG}"','"${SPEC}"','"${DIGEST}"'`);
  });

  test('the Windows argument elements survive the child\'s CRT parsing: spaces, quotes and trailing backslashes included', () => {
    // What the elevated process receives: PowerShell joins the array
    // elements with spaces, the child splits them by the CRT rules.
    const roundTrip = (args: string[]): string[] => crtSplit(psArrayValues(winArgumentList(args)).join(' '));
    const args = [
      'run',
      '--no-env-file',
      'D:\\repo dir\\index.ts',
      SUPERVISOR_ROLE_FLAG,
      'C:\\Users\\First Last\\.omnicell-router\\envs\\default\\mihomo\\core-supervisor.spec.json',
      DIGEST,
    ];
    expect(roundTrip(args)).toEqual(args);
    // A single quote in a path is doubled inside the literal, restored by PowerShell.
    expect(roundTrip(["C:\\op's\\x"])).toEqual(["C:\\op's\\x"]);
    // A trailing backslash cannot escape the closing quote.
    expect(roundTrip(['C:\\dir\\'])).toEqual(['C:\\dir\\']);
    // A double quote inside an argument arrives as one literal quote.
    expect(roundTrip(['say "hi"'])).toEqual(['say "hi"']);
  });

  test('macOS detaches the supervisor on every descriptor and against HUP, then echoes its pid', () => {
    const command = elevationCommandFor('darwin', { bin: '/Applications/OCR.app/ocr-backend', args: [] }, SPEC, DIGEST, LOG)!;
    expect(command.cmd).toBe('osascript');
    expect(command.args).toEqual([
      '-e',
      `do shell script "nohup '/Applications/OCR.app/ocr-backend' '${SUPERVISOR_ROLE_FLAG}' '${SPEC}' '${DIGEST}' > '${LOG}' 2>&1 < /dev/null & echo $!" with administrator privileges`,
    ]);
    // A single quote in a path is escaped for the shell (`'\''`), and that
    // backslash again for the AppleScript string literal (`\\`).
    const awkward = elevationCommandFor('darwin', { bin: "/op's/ocr", args: [] }, '/s', DIGEST, '/l')!;
    expect(awkward.args[1]).toContain(String.raw`nohup '/op'\\''s/ocr'`);
  });

  test('Linux runs the supervisor in the foreground under pkexec, one argument each', () => {
    const command = elevationCommandFor('linux', RUNTIME, SPEC, DIGEST, LOG)!;
    expect(command).toEqual({ cmd: 'pkexec', args: [RUNTIME.bin, SUPERVISOR_ROLE_FLAG, SPEC, DIGEST] });
    expect(elevationCommandFor('aix', RUNTIME, SPEC, DIGEST, LOG)).toBeNull();
  });
});

describe('elevationOutcomeFor', () => {
  test('Windows: a pid means granted; the cancellation HRESULT means declined; anything else is unavailable', () => {
    expect(elevationOutcomeFor('win32', { code: 0, stdout: 'PID=1234\r\n', stderr: '', notFound: false })).toEqual({ outcome: 'granted', detail: '' });
    expect(elevationOutcomeFor('win32', {
      code: 1,
      stdout: 'ERR=-2147023673|NATIVE=1223|This command cannot be run due to the error: 操作已被用户取消。\r\n',
      stderr: '',
      notFound: false,
    })).toEqual({ outcome: 'declined', detail: 'the administrator prompt was dismissed' });
    const other = elevationOutcomeFor('win32', { code: 1, stdout: 'ERR=-2147467259|NATIVE=0|boom\r\n', stderr: '', notFound: false });
    expect(other.outcome).toBe('unavailable');
    expect(other.detail).toContain('boom');
    expect(elevationOutcomeFor('win32', { code: null, stdout: '', stderr: '', notFound: true }).outcome).toBe('unavailable');
  });

  test('macOS: user cancelled is declined, no GUI session is unavailable — by error code, not message text', () => {
    expect(elevationOutcomeFor('darwin', { code: 1, stdout: '', stderr: 'execution error: User canceled. (-128)\n', notFound: false })).toEqual({
      outcome: 'declined',
      detail: 'the authorization dialog was cancelled',
    });
    expect(elevationOutcomeFor('darwin', { code: 1, stdout: '', stderr: 'execution error: No user interaction allowed. (-1713)\n', notFound: false }).outcome).toBe('unavailable');
  });

  test('Linux: no session, no agent or nothing to exec is unavailable; only the helper\'s own line is a dismissal', () => {
    expect(elevationOutcomeFor('linux', { code: 127, stdout: '', stderr: 'No session for cookie\n', notFound: false }).outcome).toBe('unavailable');
    // A caller outside a logind session (systemd user service, cron) gets the
    // same 126 + "Not authorized" as a dismissed dialog — never the operator's answer.
    expect(elevationOutcomeFor('linux', { code: 126, stdout: '', stderr: 'Error executing command as user root: Not authorized\n', notFound: false }).outcome).toBe('unavailable');
    expect(elevationOutcomeFor('linux', {
      code: 126,
      stdout: '',
      stderr: 'polkit-agent-helper-1: error response to PolicyKit daemon: GDBus.Error:org.freedesktop.PolicyKit1.Error.Failed: No session for cookie\nError executing command as user root: Not authorized\n',
      notFound: false,
    }).outcome).toBe('unavailable');
    expect(elevationOutcomeFor('linux', {
      code: 126,
      stdout: '',
      stderr: '==== AUTHENTICATION FAILED ====\nError executing command as user root: Not authorized\n',
      notFound: false,
    }).outcome).toBe('declined');
    expect(elevationOutcomeFor('linux', { code: 126, stdout: '', stderr: 'Failed to execute: Permission denied\n', notFound: false }).outcome).toBe('unavailable');
  });
});

describe('requestCoreElevation', () => {
  const fastSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5)));

  test('waits for the launcher and classifies its exit', async () => {
    const launcher = new FakeLauncher();
    const result = await requestCoreElevation(
      request(),
      {
        platform: 'win32',
        sleep: fastSleep,
        spawnImpl: (_cmd, _args, opts) => {
          expect(opts).toMatchObject({ windowsHide: true, shell: false });
          setTimeout(() => launcher.finish(0, 'PID=9001\r\n'), 10);
          return launcher;
        },
      },
    );
    expect(result.outcome).toBe('granted');
  });

  test('a dismissed dialog is declined', async () => {
    const launcher = new FakeLauncher();
    const result = await requestCoreElevation(
      request(),
      {
        platform: 'win32',
        sleep: fastSleep,
        spawnImpl: () => {
          setTimeout(() => launcher.finish(1, 'ERR=-2147023673|NATIVE=1223|cancelled\r\n'), 10);
          return launcher;
        },
      },
    );
    expect(result.outcome).toBe('declined');
  });

  test('a foreground launcher (pkexec) counts as granted once the privileged side shows up', async () => {
    const launcher = new FakeLauncher() as ElevationLauncherLike;
    let polls = 0;
    const result = await requestCoreElevation(
      request(),
      {
        platform: 'linux',
        sleep: fastSleep,
        spawnImpl: (_cmd, _args, opts) => {
          // Linux: detached, so the launcher can outlive this request.
          expect(opts.detached).toBe(true);
          return launcher;
        },
        statusAppeared: () => {
          polls += 1;
          return polls >= 3;
        },
      },
    );
    expect(result.outcome).toBe('granted');
  });

  test('a launcher that never answers is killed at the deadline and reported unavailable', async () => {
    const launcher = new FakeLauncher();
    const result = await requestCoreElevation(
      request(),
      {
        platform: 'darwin',
        sleep: fastSleep,
        deadlineMs: 30,
        spawnImpl: () => launcher,
      },
    );
    expect(result.outcome).toBe('unavailable');
    expect(launcher.killed).toContain('SIGKILL');
    expect(ELEVATION_DEADLINE_MS).toBeGreaterThan(0);
  });

  test('a missing helper is unavailable, never a crash', async () => {
    const result = await requestCoreElevation(
      request(),
      {
        platform: 'linux',
        sleep: fastSleep,
        spawnImpl: () => {
          const missing = new FakeLauncher();
          setTimeout(() => missing.emit('error', Object.assign(new Error('spawn pkexec ENOENT'), { code: 'ENOENT' })), 5);
          return missing;
        },
      },
    );
    expect(result.outcome).toBe('unavailable');
  });

  test('a launcher that throws synchronously is unavailable, never a rejection', async () => {
    // `finish` runs before any deadline timer exists; it must not reach for one.
    const result = await requestCoreElevation(request(), {
      platform: 'win32',
      sleep: fastSleep,
      spawnImpl: () => {
        throw new Error('spawn failed');
      },
    });
    expect(result.outcome).toBe('unavailable');
    expect(result.detail).toContain('spawn failed');
  });
});
