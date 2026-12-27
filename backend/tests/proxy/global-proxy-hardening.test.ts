import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as gp from '../../src/ingress-proxy/global-proxy.js';
import { setTunAvailabilityForTests } from '../../src/ingress-proxy/global-tun.js';
import { ingressProxyDataPath } from '../../src/ingress-proxy/data-dir.js';

const exec = promisify(execFile);

/**
 * Hardening gates for the OS-proxy backends. Every case here was written
 * BEFORE its fix and fails on the pre-hardening module, so a green run is
 * evidence the defect is closed rather than a restatement of current behaviour.
 *
 * Nothing in this file may touch the operator's real OS proxy settings: the
 * win32 cases run against a throwaway HKCU key and the macOS/GNOME cases use
 * injected executors and readers.
 */

const WIN_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

type AnyRecord = Record<string, unknown>;
const member = (name: string): unknown => (gp as unknown as AnyRecord)[name];
const call = (name: string, ...args: unknown[]): unknown => {
  const fn = member(name);
  assert.equal(typeof fn, 'function', `global-proxy must export ${name}`);
  return (fn as (...a: unknown[]) => unknown)(...args);
};

/* ── P0: no suite may reach the operator's real Internet Settings ──────── */

describe('win32 registry key isolation', () => {
  it('redirects every WinINET operation away from the real key on demand', () => {
    // A test that exercises `winClear()` through the real route has no way to
    // stay off the operator's Internet Settings unless the key path itself is
    // redirectable. Without this seam, running `bun test` on Windows deletes
    // the machine's real ProxyServer / ProxyOverride / AutoConfigURL.
    assert.equal(gp.winProxyPsArgs('read').env.OCR_WIN_REG_KEY, WIN_KEY, 'production default stays the real key');
    assert.equal(gp.winProxyPsArgs('clear').env.OCR_WIN_REG_KEY, WIN_KEY);

    call('setWinProxyKeyPathForTests', 'Software\\OmniCellRouterTest\\redirected');
    try {
      const payload = { server: '127.0.0.1:4555', override: 'localhost' };
      for (const op of ['read', 'set', 'clear', 'restore'] as const) {
        assert.equal(
          gp.winProxyPsArgs(op, op === 'set' || op === 'restore' ? payload : undefined).env.OCR_WIN_REG_KEY,
          'Software\\OmniCellRouterTest\\redirected',
          `${op} must honour the redirected key`,
        );
      }
    } finally {
      call('setWinProxyKeyPathForTests', undefined);
    }
    assert.equal(gp.winProxyPsArgs('clear').env.OCR_WIN_REG_KEY, WIN_KEY, 'the override must be reversible');
  });

  it('refuses to redirect onto the real Internet Settings key', () => {
    // A test that "isolates" itself by pointing the override at the production
    // key would silently reintroduce the P0. Fail loudly instead.
    for (const unsafe of [
      WIN_KEY,
      `HKCU\\${WIN_KEY}`,
      `HKEY_CURRENT_USER\\${WIN_KEY}`,
      `${WIN_KEY}\\`,
      `  ${WIN_KEY}  `,
      WIN_KEY.slice(0, WIN_KEY.lastIndexOf('\\')),
      `${WIN_KEY}\\Subkey`,
    ]) {
      assert.throws(() => call('setWinProxyKeyPathForTests', unsafe), /must not target/i, unsafe);
    }
    assert.equal(gp.winProxyPsArgs('clear').env.OCR_WIN_REG_KEY, WIN_KEY);
  });
});

describe('WinINET PowerShell invocation hygiene', () => {
  it('requires an object payload for set/restore and passes no gateway secrets', () => {
    assert.throws(() => gp.winProxyPsArgs('set'), /requires an object payload/i);
    assert.throws(() => gp.winProxyPsArgs('restore'), /requires an object payload/i);
    const inv = gp.winProxyPsArgs('set', { server: '127.0.0.1:4555', override: 'localhost' });
    assert.equal('OCR_WIN_REG_JSON' in inv.env, true);
    assert.equal('DATABASE_URL' in inv.env, false);
    assert.equal('PATH' in inv.env, process.env.PATH !== undefined);
  });
});

describe('sanitized OS proxy error details', () => {
  it('keeps one bounded diagnostic line without stderr decoration or registry values', () => {
    const detail = gp.sanitizeOsProxyDetail({
      message: 'Command failed: powershell -NoProfile -NonInteractive -Command <script>',
      stderr: 'Set-ItemProperty : Access denied\r\n    + CategoryInfo : PermissionDenied\r\nAt line:1 char:1\r\n',
    });
    assert.equal(detail, 'Access denied');
    assert.equal(detail.includes('CategoryInfo'), false);
    const withSecret = gp.sanitizeOsProxyDetail(new Error('Command failed: http://user:secret@corp.example/proxy.pac'));
    assert.equal(withSecret.includes('secret'), false, 'PAC URLs with credentials must not ride in the detail');
    assert.equal(withSecret.length <= 160, true);
    // A bare `user:pass@host` (WinINET stores auth without a scheme) is just
    // as sensitive as the URL form.
    const withBareCredentials = gp.sanitizeOsProxyDetail(new Error('registry value rejected: user:secret@corp.example:8080'));
    assert.equal(withBareCredentials.includes('secret'), false);
    assert.equal(withBareCredentials.includes('user:'), false);
  });

  it('classifies unsupported platform by error type, never by message text', () => {
    assert.equal(gp.globalProxyEnableError(new gp.GlobalProxyUnsupportedError('global proxy not supported on linux')).statusCode, 409);
    assert.equal(gp.globalProxyEnableError(new Error('WinINET clear failed: unsupported-platform')).statusCode, 500);
  });
});

/* ── P1: an unconfirmed ownership must not strand the machine ──────────── */

describe('global proxy ownership commit', () => {
  it('rolls the OS proxy back when ownership cannot be confirmed', async () => {
    // Pre-fix: `apply()` already pointed the OS at OCR, the read-back fails,
    // the snapshot is never written — the machine is captured, status reads
    // `external`, and `disableGlobalProxy` becomes a no-op — the machine
    // would stay proxied until the operator ran a manual reset by hand.
    const order: string[] = [];
    await assert.rejects(call(
      'commitGlobalProxyOwnership',
      async () => { order.push('apply'); },
      async () => undefined,
      () => { order.push('snapshot'); },
      '127.0.0.1:4555',
      async () => { order.push('rollback'); },
    ) as Promise<unknown>);
    assert.deepEqual(order, ['apply', 'rollback'], 'rollback must run and the snapshot must never be written');
  });

  it('reports the ownership failure even when the rollback itself fails', async () => {
    await assert.rejects(
      call(
        'commitGlobalProxyOwnership',
        async () => {},
        async () => '127.0.0.1:9999',
        () => { throw new Error('snapshot must not be written'); },
        '127.0.0.1:4555',
        async () => { throw new Error('rollback boom'); },
      ) as Promise<unknown>,
      /ownership not confirmed/i,
    );
  });

  it('rolls back when the ownership read-back itself throws', async () => {
    const order: string[] = [];
    await assert.rejects(call(
      'commitGlobalProxyOwnership',
      async () => { order.push('apply'); },
      async () => { throw new Error('D-Bus disconnected'); },
      () => { order.push('snapshot'); throw new Error('snapshot must not be written'); },
      '127.0.0.1:4555',
      async () => { order.push('rollback'); },
    ) as Promise<unknown>, /D-Bus disconnected/);
    assert.deepEqual(order, ['apply', 'rollback']);
  });

  it('rolls back when apply itself fails half-way', async () => {
    // A multi-step gsettings/networksetup batch that dies on step 3 has already
    // pointed part of the OS at OCR. Same stranding risk as a failed read-back.
    const order: string[] = [];
    await assert.rejects(call(
      'commitGlobalProxyOwnership',
      async () => { order.push('apply'); throw new Error('networksetup: step 3 failed'); },
      async () => { order.push('read'); return '127.0.0.1:4555'; },
      () => { order.push('snapshot'); },
      '127.0.0.1:4555',
      async () => { order.push('rollback'); },
    ) as Promise<unknown>, /step 3 failed/);
    assert.deepEqual(order, ['apply', 'rollback']);
  });

  it('never echoes the OS-reported server in the ownership verdict', async () => {
    await assert.rejects(
      call(
        'commitGlobalProxyOwnership',
        async () => {},
        async () => 'user:secret@corp.example:8080',
        () => { throw new Error('snapshot must not be written'); },
        '127.0.0.1:4555',
      ) as Promise<unknown>,
      (err: Error) => {
        assert.match(err.message, /ownership not confirmed/i);
        assert.equal(err.message.includes('secret'), false);
        assert.equal(err.message.includes('corp.example'), false);
        return true;
      },
    );
  });

  it('does not roll back when ownership is confirmed', async () => {
    let rolledBack = false;
    let snapshotted = false;
    await call(
      'commitGlobalProxyOwnership',
      async () => {},
      async () => '127.0.0.1:4555',
      () => { snapshotted = true; },
      '127.0.0.1:4555',
      async () => { rolledBack = true; },
    );
    assert.equal(rolledBack, false);
    assert.equal(snapshotted, true);
  });

  it('rolls back when the ownership snapshot cannot be persisted', async () => {
    const order: string[] = [];
    await assert.rejects(call(
      'commitGlobalProxyOwnership',
      async () => { order.push('apply'); },
      async () => '127.0.0.1:4555',
      () => { order.push('snapshot'); throw new Error('ENOSPC: no space left'); },
      '127.0.0.1:4555',
      async () => { order.push('rollback'); },
    ) as Promise<unknown>, /snapshot could not be saved: no space left/);
    assert.deepEqual(order, ['apply', 'snapshot', 'rollback']);
  });
});

describe('macOS rollback restores the pre-enable snapshot', () => {
  it('restores every service instead of wiping the machine when ownership cannot be confirmed', async () => {
    const prevHome = process.env.OCR_HOME;
    process.env.OCR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gp-rollback-'));
    const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const recorded: string[][] = [];
    const fakeExec = async (_cmd: string, args: string[]) => {
      recorded.push(args);
      switch (args[0]) {
        case '-listallnetworkservices':
          return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' };
        case '-getwebproxy':
          return { stdout: 'Enabled: Yes\nServer: corp-proxy.local\nPort: 8080\n' };
        case '-getsecurewebproxy':
          return { stdout: 'Enabled: No\nServer: \nPort: 0\n' };
        case '-getsocksfirewallproxy':
          return { stdout: 'Enabled: No\nServer: \nPort: 0\n' };
        case '-getproxybypassdomains':
          return { stdout: '*.corp.local\n' };
        default:
          return { stdout: '' };
      }
    };
    gp.resetMacReadCacheForTests();
    gp.setMacExecForTests(fakeExec);
    try {
      await assert.rejects(gp.enableGlobalProxy(4555, []), /ownership not confirmed/i);
      assert.ok(
        recorded.some((a) => a[0] === '-setwebproxy' && a[2] === 'corp-proxy.local' && a[3] === '8080'),
        'rollback must restore the pre-enable proxy instead of leaving the machine direct',
      );
      assert.equal(
        recorded.some((a) => a[0] === '-setwebproxystate' && a[2] === 'off'),
        false,
        'rollback must not wipe the pre-enable proxy',
      );
    } finally {
      gp.setMacExecForTests(undefined);
      gp.resetMacReadCacheForTests();
      Object.defineProperty(process, 'platform', prevPlatform);
      if (prevHome === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = prevHome;
    }
  });
});

/* ── P1: networksetup writes must not race on the shared preferences file ── */

describe('macOS networksetup write ordering', () => {
  it('emits the full ordered command list for one service', () => {
    assert.deepEqual(call('macSetArgs', 'Wi-Fi', '127.0.0.1:4555', ['localhost', '::1'], '127.0.0.1:4556'), [
      ['networksetup', ['-setwebproxy', 'Wi-Fi', '127.0.0.1', '4555']],
      ['networksetup', ['-setsecurewebproxy', 'Wi-Fi', '127.0.0.1', '4555']],
      ['networksetup', ['-setsocksfirewallproxy', 'Wi-Fi', '127.0.0.1', '4556']],
      ['networksetup', ['-setproxybypassdomains', 'Wi-Fi', 'localhost', '::1']],
    ]);
  });

  it('covers every service so enable cannot fall back to a first-service read', () => {
    const args = call('macSetArgs', ['Wi-Fi', 'Thunderbolt Bridge'], '127.0.0.1:4555', ['localhost'], undefined) as Array<[string, string[]]>;
    const touched = new Set(args.filter(([, a]) => a[0] === '-setwebproxy').map(([, a]) => a[1]));
    assert.deepEqual([...touched], ['Wi-Fi', 'Thunderbolt Bridge']);
    assert.equal(args.some(([, a]) => a[0] === '-setsocksfirewallproxy'), false, 'no SOCKS server means no SOCKS write');
  });

  it('never runs two networksetup commands at once', async () => {
    // `macClear` was serialized for exactly this reason; the enable path was
    // left on `Promise.all`, racing on the same preferences plist.
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: string[] = [];
    await call(
      'runOsCommandsSequentially',
      call('macSetArgs', 'Wi-Fi', '127.0.0.1:4555', ['localhost'], '127.0.0.1:4556'),
      async (_cmd: string, args: string[]) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 1));
        seen.push(args[0]!);
        inFlight -= 1;
        return { stdout: '' };
      },
    );
    assert.equal(maxInFlight, 1, 'networksetup writes must be strictly sequential');
    assert.deepEqual(seen, ['-setwebproxy', '-setsecurewebproxy', '-setsocksfirewallproxy', '-setproxybypassdomains']);
  });

  it('stops at the first failure instead of continuing the batch', async () => {
    const seen: string[] = [];
    await assert.rejects(call(
      'runOsCommandsSequentially',
      call('macSetArgs', 'Wi-Fi', '127.0.0.1:4555', ['localhost'], undefined),
      async (_cmd: string, args: string[]) => {
        seen.push(args[0]!);
        if (args[0] === '-setsecurewebproxy') throw new Error('networksetup: boom');
        return { stdout: '' };
      },
    ) as Promise<unknown>);
    assert.deepEqual(seen, ['-setwebproxy', '-setsecurewebproxy']);
  });
});

/* ── P2: macOS status polling must not respawn networksetup every 5s ────── */

describe('macOS read cache', () => {
  const fakeStdout = (cmd: string, args: string[]): string => {
    if (args[0] === '-listallnetworkservices') return 'An asterisk (*) denotes a network service.\nWi-Fi\nThunderbolt Bridge\n';
    if (args[0] === '-getproxybypassdomains') return 'localhost\n127.0.0.1\n';
    if (args[0] === '-getwebproxy') return 'Enabled: Yes\nServer: 127.0.0.1\nPort: 4555\n';
    return 'Enabled: No\nServer:\nPort: 0\n';
  };

  it('reads every service once per TTL window and rescans after invalidation', async () => {
    let spawns = 0;
    call('setMacExecForTests', async (cmd: string, args: string[]) => {
      spawns += 1;
      assert.equal(cmd, 'networksetup');
      return { stdout: fakeStdout(cmd, args) };
    });
    try {
      call('resetMacReadCacheForTests');
      const first = await call('macReadAllServices') as Array<{ service: string }>;
      assert.deepEqual(first.map(s => s.service), ['Wi-Fi', 'Thunderbolt Bridge']);
      const afterFirst = spawns;
      assert.ok(afterFirst > 0, 'the first read must actually spawn networksetup');

      await call('macReadAllServices');
      assert.equal(spawns, afterFirst, 'a second read inside the TTL must not respawn networksetup');

      // Every write path invalidates, so enable's read-back never sees a
      // pre-write snapshot of the services.
      call('invalidateMacReadCache');
      await call('macReadAllServices');
      assert.ok(spawns > afterFirst, 'invalidation must force a rescan');
    } finally {
      call('setMacExecForTests', undefined);
      call('resetMacReadCacheForTests');
    }
  });
});

/* ── P2: GNOME session discovery cost and coherence ─────────────────────── */

describe('GNOME session discovery budget', () => {
  it('does not rescan /proc on every poll when discovery keeps failing', () => {
    // `platformSupported()` calls `gnomeExecEnv()` and the console polls every
    // 5s. Pre-fix a FAILED discovery is never memoized, so a non-GNOME Linux
    // host (or a service that booted before login) re-walks /proc synchronously
    // on every poll.
    assert.equal(call('shouldRescanGnomeSession', undefined, 0), true);
    assert.equal(call('shouldRescanGnomeSession', { at: 0, ok: false }, 1_000), false, 'inside the retry window');
    assert.equal(call('shouldRescanGnomeSession', { at: 0, ok: false }, 29_999), false);
    assert.equal(call('shouldRescanGnomeSession', { at: 0, ok: false }, 30_001), true, 'retry once the window lapses');
    assert.equal(call('shouldRescanGnomeSession', { at: 0, ok: true }, 10_000_000), false, 'a success is sticky');
  });

  it('finds a desktop session beyond the first 512 pids', () => {
    // `readdirSync('/proc')` is unordered, so slicing the first 512 pids can
    // silently drop the one process that carries the session bus address.
    const pids = Array.from({ length: 600 }, (_, i) => String(i + 1));
    const gnomePid = '551';
    const files: Record<string, string> = {
      [`/proc/${gnomePid}/comm`]: 'gnome-shell\n',
      [`/proc/${gnomePid}/status`]: 'Name:\tgnome-shell\nUid:\t1000\t1000\t1000\t1000\n',
      [`/proc/${gnomePid}/environ`]: 'XDG_CURRENT_DESKTOP=ubuntu:GNOME\0DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\0',
    };
    const reader = {
      readdir: (dir: string) => (dir === '/proc' ? pids : []),
      readFile: (p: string) => {
        if (!(p in files)) throw new Error(`ENOENT: ${p}`);
        return files[p]!;
      },
    };
    const out = call('readProcDesktopSessions', reader) as Array<{ uid: number }>;
    assert.equal(out.length, 1, 'the GNOME session past the old 512-pid cut must still be discovered');
    assert.equal(out[0]!.uid, 1000);
  });

  it('skips unreadable processes without giving up on the rest', () => {
    const reader = {
      readdir: () => ['1', '2', '3'],
      readFile: (p: string) => {
        if (p === '/proc/2/comm') return 'gnome-shell\n';
        if (p === '/proc/2/status') return 'Uid:\t1000\t1000\t1000\t1000\n';
        if (p === '/proc/2/environ') return 'XDG_CURRENT_DESKTOP=GNOME\0DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\0';
        throw new Error(`EACCES: ${p}`);
      },
    };
    assert.equal((call('readProcDesktopSessions', reader) as unknown[]).length, 1);
  });
});

describe('GNOME session env coherence', () => {
  const session = (uid: number, desktop: string, bus: string, runtimeDir = '/run/user/1000') => ({
    uid,
    environ: [
      `XDG_CURRENT_DESKTOP=${desktop}`,
      `DBUS_SESSION_BUS_ADDRESS=${bus}`,
      `XDG_RUNTIME_DIR=${runtimeDir}`,
      'PATH=/usr/bin',
      '',
    ].join('\0'),
  });

  it('never mixes one user’s desktop with another user’s session bus', () => {
    // Pre-fix each variable is decided independently against `base`, so an
    // inherited bus from user 2000 could be paired with user 1000's GNOME
    // desktop — gsettings would then write the wrong user's dconf.
    const out = gp.resolveGnomeSessionEnv(
      {
        PATH: '/usr/bin',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/2000/bus',
        XDG_RUNTIME_DIR: '/run/user/2000',
      },
      [session(1000, 'ubuntu:GNOME', 'unix:path=/run/user/1000/bus', '/run/user/1000')],
      0,
    );
    assert.equal(out.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    assert.equal(out.XDG_CURRENT_DESKTOP, 'ubuntu:GNOME');
    assert.equal(out.XDG_RUNTIME_DIR, '/run/user/1000');
  });

  it('adopts the whole triple when only the desktop was inherited', () => {
    const out = gp.resolveGnomeSessionEnv(
      { XDG_CURRENT_DESKTOP: 'GNOME', PATH: '/usr/bin' },
      [session(1000, 'ubuntu:GNOME', 'unix:path=/run/user/1000/bus', '/run/user/1000')],
      0,
    );
    assert.equal(out.XDG_CURRENT_DESKTOP, 'ubuntu:GNOME', 'desktop must travel with the bus it belongs to');
    assert.equal(out.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    assert.equal(out.XDG_RUNTIME_DIR, '/run/user/1000');
  });

  it('still leaves a complete graphical-session environment untouched', () => {
    const base = {
      XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      PATH: '/usr/bin',
    };
    assert.equal(gp.resolveGnomeSessionEnv(base, [session(2000, 'GNOME', 'unix:path=/run/user/2000/bus')], 1000), base);
  });
});

/* ── P2/P3: registry access and parsing robustness ──────────────────────── */

describe('win32 registry read access', () => {
  it('opens the key read-only for a read and writable for a mutation', () => {
    // Pre-fix every op opens with write access, so an ACL-restricted Internet
    // Settings key breaks status polling (readCurrentServer swallows it and the
    // state misreports `off`) even though nothing needed to write.
    const payload = { server: '127.0.0.1:4555', override: 'localhost' };
    assert.equal(gp.winProxyPsArgs('read').env.OCR_WIN_REG_WRITE, '0');
    assert.equal(gp.winProxyPsArgs('set', payload).env.OCR_WIN_REG_WRITE, '1');
    assert.equal(gp.winProxyPsArgs('clear').env.OCR_WIN_REG_WRITE, '1');
    assert.equal(gp.winProxyPsArgs('restore', { ProxyEnable: 0, ProxyServer: '', ProxyOverride: '', AutoConfigURL: '' }).env.OCR_WIN_REG_WRITE, '1');
  });
});

describe('WinINET read parsing', () => {
  it('reports unusable output as a WinINET failure instead of a bare SyntaxError', () => {
    for (const bad of ['', '   ', 'not json', 'WARNING: something\r\n{"ProxyEnable":0}', 'null']) {
      assert.throws(
        () => gp.parseWinProxyRead(bad),
        /WinINET/i,
        `output ${JSON.stringify(bad)} must fail as a WinINET read error`,
      );
    }
  });

  it('still parses a valid payload', () => {
    const out = gp.parseWinProxyRead('{"ProxyEnable":1,"ProxyServer":"127.0.0.1:4555","ProxyOverride":"localhost","AutoConfigURL":""}');
    assert.equal(out.ProxyEnable, 1);
    assert.equal(out._server, '127.0.0.1:4555');
  });
});

describe('GNOME bypass list', () => {
  it('uses the platform’s own loopback CIDR spelling', () => {
    // GNOME's schema default is `127.0.0.0/8`; `127.0.0.1/8` only matches if
    // the resolver masks the address, which is not guaranteed.
    const linux = gp.buildPlatformBypassHosts([], 'linux');
    assert.equal(linux.includes('127.0.0.0/8'), true);
    assert.equal(linux.includes('127.0.0.1/8'), false);
  });
});

describe('GNOME ignore-hosts parsing', () => {
  it('distinguishes an empty list from an unparseable one', () => {
    // Pre-fix a parse failure returns `[]`, which `gnomeRestore` would then
    // write back — silently wiping the operator's bypass list.
    assert.deepEqual(call('parseGnomeIgnoreHostsResult', '@as []'), { hosts: [], parsed: true });
    assert.deepEqual(call('parseGnomeIgnoreHostsResult', "@as ['localhost']"), { hosts: ['localhost'], parsed: true });
    assert.deepEqual(call('parseGnomeIgnoreHostsResult', '@as ["localhost", "127.0.0.0/8"]'), { hosts: ['localhost', '127.0.0.0/8'], parsed: true });
    for (const malformed of ['garbage', '', "@as ['a'", "@as ['a'] garbage", "@as ['localhost', 123]", "@as ['a' 'b']"]) {
      assert.deepEqual(call('parseGnomeIgnoreHostsResult', malformed), { hosts: [], parsed: false }, malformed);
    }
  });

  it('keeps the legacy string-array helper working', () => {
    assert.deepEqual(gp.parseGnomeIgnoreHosts("@as ['localhost', '::1']"), ['localhost', '::1']);
  });
});

/* ── win32 round-trip against a throwaway key ───────────────────────────── */

describe('win32 registry backend round-trip (throwaway key)', { skip: process.platform !== 'win32' }, () => {
  const key = `Software\\OmniCellRouterTest\\hardening-${process.pid}-${Date.now()}`;
  const ps = async (script: string): Promise<void> => {
    await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OCR_TEST_KEY: key },
      windowsHide: true,
    });
  };
  const invoke = async (op: 'read' | 'set' | 'clear' | 'restore', payload?: Record<string, unknown>): Promise<string> => {
    const inv = gp.winProxyPsArgs(op, payload, key);
    return String((await exec(inv.command, inv.args, { env: inv.env, windowsHide: true })).stdout);
  };

  it('refuses a whitespace payload instead of silently clearing the key', async () => {
    await ps('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
    try {
      await invoke('set', { server: 'http=127.0.0.1:4555', override: 'localhost' });
      const inv = gp.winProxyPsArgs('set', { server: 'http=127.0.0.1:4555', override: 'localhost' }, key);
      await assert.rejects(
        exec(inv.command, inv.args, { env: { ...inv.env, OCR_WIN_REG_JSON: '   ' }, windowsHide: true }),
        /invalid WinINET payload/i,
      );
      assert.equal(gp.parseWinProxyRead(await invoke('read')).ProxyServer, 'http=127.0.0.1:4555');
    } finally {
      await ps('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
    }
  });

  it('drops a PAC that a restore with an empty AutoConfigURL no longer claims', async () => {
    await ps('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
    try {
      await invoke('set', { server: 'http=127.0.0.1:4555', override: 'localhost' });
      // A PAC appears while OCR owns the pointer.
      await invoke('restore', { ProxyEnable: 1, ProxyServer: '', ProxyOverride: '', AutoConfigURL: 'http://example/proxy.pac' });
      assert.equal(gp.parseWinProxyRead(await invoke('read')).AutoConfigURL, 'http://example/proxy.pac');

      // Restoring a snapshot that recorded NO PAC must remove it, exactly like
      // ProxyServer / ProxyOverride are removed when empty.
      await invoke('restore', { ProxyEnable: 0, ProxyServer: '', ProxyOverride: '', AutoConfigURL: '' });
      const after = gp.parseWinProxyRead(await invoke('read'));
      assert.equal(after.AutoConfigURL, '', 'an empty AutoConfigURL must delete the value, not leave it behind');
      assert.equal(after.ProxyEnable, 0);
    } finally {
      await ps('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
    }
  });
});

/* ── the exit asks nobody whose proxy it is (ADR-0022, 2026-12 amendment) ── */

describe('the exit clears a system proxy another application set', () => {
  // Pre-amendment `disableGlobalProxy` was gated on the ownership snapshot: a
  // proxy Clash Verge or a corporate agent had set (state `external`) survived
  // the operator's exit, and so did a mode switch to TUN. The pointer is one
  // machine-wide resource; the exit clears whatever is there.

  /** Runs a case as another platform: the branch under test, not the host's. */
  const withPlatform = async <T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> => {
    const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      return await fn();
    } finally {
      Object.defineProperty(process, 'platform', prevPlatform);
    }
  };

  beforeEach(() => {
    // No snapshot of ours anywhere in this block: that is the whole point.
    fs.rmSync(path.join(ingressProxyDataPath(), 'global-proxy.json'), { force: true });
    // The status call inside the exit probes TUN availability; answer it here
    // so no case spawns the host's privilege probes.
    setTunAvailabilityForTests({ available: false, reason: 'platform-unsupported' });
  });

  afterEach(() => {
    gp.setMacExecForTests(undefined);
    gp.resetMacReadCacheForTests();
    gp.setGnomeExecForTests(undefined);
    gp.setWinProxyKeyPathForTests(undefined);
    setTunAvailabilityForTests(undefined);
  });

  it('win32: a foreign proxy in the key is cleared, and nothing is written over a key that is already clear', { skip: process.platform !== 'win32' }, async () => {
    const key = `Software\\OmniCellRouterTest\\foreign-exit-${process.pid}-${Date.now()}`;
    const ps = async (script: string): Promise<void> => {
      await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, OCR_TEST_KEY: key },
        windowsHide: true,
      });
    };
    const invoke = async (op: 'read' | 'set' | 'clear', payload?: Record<string, unknown>): Promise<string> => {
      const inv = gp.winProxyPsArgs(op, payload, key);
      return String((await exec(inv.command, inv.args, { env: inv.env, windowsHide: true })).stdout);
    };

    await ps('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
    try {
      await invoke('set', { server: 'http=127.0.0.1:7890', override: '' });
      gp.setWinProxyKeyPathForTests(key);
      const status = await gp.disableGlobalProxy(4555, []);
      const after = gp.parseWinProxyRead(await invoke('read'));
      assert.equal(status.state, 'off', 'the exit leaves the machine direct');
      assert.equal(status.snapshot, undefined, 'no snapshot was ever written');
      assert.equal(after.ProxyEnable, 0);
      assert.equal(after.ProxyServer, '');
    } finally {
      gp.setWinProxyKeyPathForTests(undefined);
      await ps('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
    }
  });

  it('macOS: no snapshot of ours and a proxy on the wire — every service is cleared', async () => {
    const recorded: string[][] = [];
    let enabled = true;
    gp.resetMacReadCacheForTests();
    gp.setMacExecForTests(async (_cmd, args) => {
      recorded.push(args);
      switch (args[0]) {
        case '-listallnetworkservices':
          return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' };
        case '-getwebproxy':
          return { stdout: enabled ? 'Enabled: Yes\nServer: 127.0.0.1\nPort: 7890\n' : 'Enabled: No\nServer: \nPort: 0\n' };
        case '-setwebproxystate':
          enabled = false;
          return { stdout: '' };
        default:
          return { stdout: 'Enabled: No\nServer: \nPort: 0\n' };
      }
    });
    await withPlatform('darwin', async () => {
      const status = await gp.disableGlobalProxy(4555, []);
      assert.deepEqual(
        recorded.filter((a) => a[0].startsWith('-set')).map((a) => a.slice(0, 2)),
        [['-setwebproxystate', 'Wi-Fi'], ['-setsecurewebproxystate', 'Wi-Fi'], ['-setsocksfirewallproxystate', 'Wi-Fi']],
        'the clear must run although this gateway wrote no snapshot',
      );
      assert.equal(status.state, 'off');
      assert.equal(status.snapshot, undefined);
    });
  });

  it('GNOME: no snapshot of ours and a manual proxy — mode is set to none', async () => {
    const recorded: string[][] = [];
    let mode = 'manual';
    gp.setGnomeExecForTests(async (_cmd, args) => {
      recorded.push(args);
      if (args[0] === 'get') {
        if (args[2] === 'mode') return { stdout: `'${mode}'` };
        if (args[2] === 'http.host') return { stdout: "'127.0.0.1'" };
        if (args[2] === 'http.port') return { stdout: '7890' };
      }
      if (args[0] === 'set' && args[2] === 'mode') mode = args[3] === "'none'" ? 'none' : mode;
      return { stdout: "''" };
    });
    await withPlatform('linux', async () => {
      await gp.disableGlobalProxy(4555, []);
      assert.deepEqual(recorded.filter((a) => a[0] === 'set'), [['set', 'org.gnome.system.proxy', 'mode', "'none'"]]);
      assert.equal(mode, 'none');
    });
  });

  it('writes nothing when no proxy is set and no snapshot exists', async () => {
    // The other side of the amendment: ownership is not asked, but an exit over
    // a machine that is already direct has nothing to write and writes nothing.
    const recorded: string[][] = [];
    gp.resetMacReadCacheForTests();
    gp.setMacExecForTests(async (_cmd, args) => {
      recorded.push(args);
      if (args[0] === '-listallnetworkservices') return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' };
      return { stdout: 'Enabled: No\nServer: \nPort: 0\n' };
    });
    await withPlatform('darwin', async () => {
      const status = await gp.disableGlobalProxy(4555, []);
      assert.equal(status.state, 'off');
      assert.equal(recorded.some((a) => a[0].startsWith('-set')), false, 'no write may run');
    });
  });

  it('still clears a proxy the OS cannot be read for when a snapshot exists, and keeps the snapshot on failure', async () => {
    // The snapshot is the only copy of the pre-OCR state: a clear that fails
    // must not delete it, or the console could no longer offer a retry.
    const snapshot = path.join(ingressProxyDataPath(), 'global-proxy.json');
    fs.mkdirSync(ingressProxyDataPath(), { recursive: true });
    fs.writeFileSync(snapshot, JSON.stringify({ platform: 'darwin', setAt: Date.now(), targetServer: '127.0.0.1:4555', mac: [] }));
    const recorded: string[][] = [];
    gp.resetMacReadCacheForTests();
    gp.setMacExecForTests(async (_cmd, args) => {
      recorded.push(args);
      // The services list answers; every proxy read and every write is refused.
      if (args[0] === '-listallnetworkservices') return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' };
      throw new Error('networksetup: authorization refused');
    });
    try {
      await withPlatform('darwin', async () => {
        await assert.rejects(gp.disableGlobalProxy(4555, []), /authorization refused/);
        assert.equal(fs.existsSync(snapshot), true, 'the snapshot survives a failed clear');
        assert.equal(recorded.some((a) => a[0].startsWith('-set')), true, 'the clear was attempted despite the unreadable proxy');
      });
    } finally {
      fs.rmSync(snapshot, { force: true });
    }
  });
});
