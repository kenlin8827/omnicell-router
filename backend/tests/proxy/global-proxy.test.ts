import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as gp from '../../src/ingress-proxy/global-proxy.js';
import { normalizeProxyServer, planGlobalProxyAction, osProxyBypasses, winProxyServerString, parseEnvProxyCleanup, winProxyPsArgs, parseWinProxyRead, macClearArgs, gnomeClearArgs, parseProcEnviron, resolveGnomeSessionEnv, parseGnomeIgnoreHosts } from '../../src/ingress-proxy/global-proxy.js';
import { mihomoDirectSocksEndpoint, mihomoDirectProxyEndpoint } from '../../src/egress-proxy/mihomo-auth.js';

/**
 * Global Proxy's only authoritative input is the OS setting itself — not
 * installed software, not process names. These cases pin the read: a disabled
 * ProxyServer is stale, a PAC URL is active, and WinINET's per-scheme form
 * still yields one host:port for ownership comparison.
 */

describe('global proxy ownership read', () => {
  it('ignores a stale ProxyServer when ProxyEnable is off', () => {
    assert.equal(normalizeProxyServer('127.0.0.1:7890', 0, ''), undefined);
  });

  it('reduces WinINET per-scheme values to one endpoint (https preferred)', () => {
    assert.equal(normalizeProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891', 1, ''), '127.0.0.1:7891');
    assert.equal(normalizeProxyServer('127.0.0.1:7890', 1, ''), '127.0.0.1:7890');
  });

  it('treats a PAC URL as the active proxy', () => {
    assert.equal(normalizeProxyServer('', 0, 'http://wpad.example/proxy.pac'), 'http://wpad.example/proxy.pac');
  });

});

/**
 * ONE snapshot slot, ONE OCR target (the ingress proxy). The plan is the
 * safety-critical decision: only a FIRST enable may read the OS into the
 * snapshot — once we own it, re-enabling or repointing must never re-snapshot,
 * or the user's original settings are lost forever.
 */
describe('global proxy ownership plan', () => {
  it('snapshots when nothing is owned yet', () => {
    assert.equal(planGlobalProxyAction(undefined, '127.0.0.1:4555'), 'snapshot');
  });

  it('refreshes the same endpoint without touching the snapshot', () => {
    assert.equal(planGlobalProxyAction({ targetServer: '127.0.0.1:4555' }, '127.0.0.1:4555'), 'refresh');
    assert.equal(planGlobalProxyAction({ targetServer: '127.0.0.1:7890' }, '127.0.0.1:7890'), 'refresh');
  });

  it('repoints a different target while keeping the pre-OCR payload', () => {
    assert.equal(planGlobalProxyAction({ targetServer: '127.0.0.1:4555' }, '127.0.0.1:7890'), 'repoint');
    assert.equal(planGlobalProxyAction({ targetServer: '127.0.0.1:7890' }, '127.0.0.1:4555'), 'repoint');
  });
});

/**
 * The machine route of the endpoint check asks "would the OS send this host
 * through its proxy?" — mis-answer it either way and the route measures the
 * wrong path. Loopback is always direct; every syntax the three platforms
 * actually store must be understood.
 */
describe('OS proxy bypass matching', () => {
  it('never proxies loopback', () => {
    assert.equal(osProxyBypasses('127.0.0.1', []), true);
    assert.equal(osProxyBypasses('127.8.9.10', ['example.com']), true);
    assert.equal(osProxyBypasses('localhost', []), true);
    assert.equal(osProxyBypasses('::1', []), true);
  });

  it('matches WinINET wildcards and <local>', () => {
    assert.equal(osProxyBypasses('192.168.1.20', ['192.168.*']), true);
    assert.equal(osProxyBypasses('10.5.0.9', ['10.*']), true);
    assert.equal(osProxyBypasses('example.com', ['<local>']), false, 'a dotted name is not <local>');
    assert.equal(osProxyBypasses('intranet', ['<local>']), true);
    assert.equal(osProxyBypasses('api.example.com', ['example.com']), false);
  });

  it('matches CIDR entries in both directions', () => {
    assert.equal(osProxyBypasses('10.1.2.3', ['10.0.0.0/8']), true);
    assert.equal(osProxyBypasses('11.1.2.3', ['10.0.0.0/8']), false);
    assert.equal(osProxyBypasses('172.31.255.1', ['172.16.0.0/12']), true);
    assert.equal(osProxyBypasses('172.32.0.1', ['172.16.0.0/12']), false);
  });

  it('matches domain suffixes and single-host wildcards', () => {
    assert.equal(osProxyBypasses('api.example.com', ['.example.com']), true);
    assert.equal(osProxyBypasses('example.com', ['.example.com']), true);
    assert.equal(osProxyBypasses('sub.api.example.com', ['*.example.com']), true);
    assert.equal(osProxyBypasses('example.com.evil.org', ['.example.com']), false);
  });

  it('proxies an unmatched public host', () => {
    assert.equal(osProxyBypasses('www.google.com', ['localhost', '127.*', '192.168.*']), false);
    assert.equal(osProxyBypasses('8.8.8.8', ['192.168.*']), false);
  });
});

describe('global proxy SOCKS5 wiring', () => {
  it('WinINET per-scheme value carries http, https and socks endpoints', () => {
    assert.equal(
      winProxyServerString('127.0.0.1:4555', '127.0.0.1:4556'),
      'http=127.0.0.1:4555;https=127.0.0.1:4555;socks=127.0.0.1:4556',
    );
    assert.equal(winProxyServerString('127.0.0.1:4555'), 'http=127.0.0.1:4555;https=127.0.0.1:4555');
    // The HTTP(S) target is still extracted for ownership comparison.
    assert.equal(
      normalizeProxyServer(winProxyServerString('127.0.0.1:4555', '127.0.0.1:4556'), 1, ''),
      '127.0.0.1:4555',
    );
  });

  it('the sealed direct listener exposes both an HTTP and a SOCKS5 endpoint', () => {
    const http = mihomoDirectProxyEndpoint(4666, 'secret');
    const socks = mihomoDirectSocksEndpoint(4666, 'secret');
    assert.ok(http.url.startsWith('http://ocr:') && http.url.endsWith('@127.0.0.1:4666'));
    assert.ok(socks.url.startsWith('socks5://ocr:') && socks.url.endsWith('@127.0.0.1:4666'));
    assert.equal(http.origin, 'http://127.0.0.1:4666');
    assert.equal(socks.origin, 'socks5://127.0.0.1:4666');
    // No secret -> bare loopback URL (never a half-formed user:pass@ segment).
    assert.equal(mihomoDirectSocksEndpoint(4666, '').url, 'socks5://127.0.0.1:4666');
  });
});

describe('machine-wide proxy reset env cleanup parser', () => {
  it('groups removed, skipped and failed env names by scope', () => {
    const out = parseEnvProxyCleanup([
      'removed|User|HTTP_PROXY',
      'removed|User|HTTPS_PROXY',
      'skipped|Machine|ALL_PROXY',
      'failed|User|NO_PROXY',
      '',
      'garbage',
      'removed|User',
    ].join('\r\n'));
    assert.deepEqual(out.cleared, ['User HTTP_PROXY', 'User HTTPS_PROXY']);
    assert.deepEqual(out.skipped, ['Machine ALL_PROXY']);
    assert.deepEqual(out.failed, ['User NO_PROXY']);
  });

  it('returns empty buckets for empty output', () => {
    const out = parseEnvProxyCleanup('');
    assert.deepEqual(out, { cleared: [], skipped: [], failed: [] });
  });
});

/**
 * The three OS backends must all expose a pure, inspectable command contract so
 * every platform's clear action can be verified on any host (including CI):
 * win32 -> PowerShell .NET RegistryKey (never `reg.exe`),
 * darwin -> networksetup, GNOME -> gsettings.
 */
describe('cross-platform OS proxy clear contract', () => {
  it('win32 never spawns reg.exe and passes the key/op through env', () => {
    for (const op of ['read', 'set', 'clear'] as const) {
      const inv = winProxyPsArgs(op, op === 'set' ? { server: '127.0.0.1:4555', override: 'localhost' } : undefined);
      assert.equal(inv.command, 'powershell');
      assert.equal(inv.args[0], '-NoProfile');
      assert.ok(inv.args[3]!.includes('[Microsoft.Win32.Registry]'));
      assert.equal(inv.env.OCR_WIN_REG_OP, op);
      assert.equal(inv.env.OCR_WIN_REG_KEY, 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings');
      assert.equal(String(inv.args).includes('reg.exe'), false);
      assert.equal(String(inv.args).includes('/d'), false);
    }
    const set = winProxyPsArgs('set', { server: 'http=127.0.0.1:4555;https=127.0.0.1:4555', override: 'localhost;<local>' });
    assert.deepEqual(JSON.parse(String(set.env.OCR_WIN_REG_JSON)), {
      server: 'http=127.0.0.1:4555;https=127.0.0.1:4555',
      override: 'localhost;<local>',
    });
  });

  it('parses structured WinINET read output without line-based regex hazards', () => {
    const empty = parseWinProxyRead('{"ProxyEnable":0,"ProxyServer":"","ProxyOverride":"","AutoConfigURL":""}');
    assert.equal(empty.ProxyEnable, 0);
    assert.equal(empty.ProxyServer, '');
    assert.equal(empty._server, undefined);
    const active = parseWinProxyRead(JSON.stringify({
      ProxyEnable: 1,
      ProxyServer: 'http=127.0.0.1:4555;https=127.0.0.1:4555;socks=127.0.0.1:4556',
      ProxyOverride: 'localhost;127.0.0.1;<local>',
      AutoConfigURL: 'http://example/proxy.pac',
    }));
    assert.equal(active._server, 'http://example/proxy.pac');
    const scheme = parseWinProxyRead(JSON.stringify({
      ProxyEnable: 1,
      ProxyServer: 'http=127.0.0.1:4555;https=127.0.0.1:4555;socks=127.0.0.1:4556',
      ProxyOverride: 'localhost',
      AutoConfigURL: '',
    }));
    assert.equal(scheme._server, '127.0.0.1:4555');
  });

  it('darwin turns every active service off with networksetup', () => {
    assert.deepEqual(macClearArgs(['Wi-Fi', 'Ethernet']), [
      ['networksetup', ['-setwebproxystate', 'Wi-Fi', 'off']],
      ['networksetup', ['-setsecurewebproxystate', 'Wi-Fi', 'off']],
      ['networksetup', ['-setsocksfirewallproxystate', 'Wi-Fi', 'off']],
      ['networksetup', ['-setwebproxystate', 'Ethernet', 'off']],
      ['networksetup', ['-setsecurewebproxystate', 'Ethernet', 'off']],
      ['networksetup', ['-setsocksfirewallproxystate', 'Ethernet', 'off']],
    ]);
  });

  it('GNOME clears proxy mode to none via gsettings', () => {
    assert.deepEqual(gnomeClearArgs(), ['gsettings', ['set', 'org.gnome.system.proxy', 'mode', "'none'"]]);
  });
});

/**
 * GNOME hosts started outside the graphical session (systemd service, root,
 * SSH) lose `XDG_CURRENT_DESKTOP` and `DBUS_SESSION_BUS_ADDRESS`. Recovering
 * them from the desktop session's /proc environ is what keeps `gsettings` from
 * reporting "unsupported" or failing on D-Bus autolaunch.
 */
describe('GNOME desktop session discovery', () => {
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

  it('parses NUL-delimited /proc environ entries', () => {
    assert.deepEqual(parseProcEnviron('A=1\0B=two=three\0\0BAD'), { A: '1', B: 'two=three' });
  });

  it('leaves a complete graphical-session environment untouched', () => {
    const base = {
      XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      PATH: '/usr/bin',
    };
    assert.equal(resolveGnomeSessionEnv(base, [session(1000, 'GNOME', 'unix:path=/run/user/2000/bus')], 1000), base);
  });

  it('recovers desktop and session bus from a same-uid GNOME process', () => {
    const out = resolveGnomeSessionEnv({ PATH: '/usr/bin' }, [
      session(1001, 'ubuntu:GNOME', 'unix:path=/run/user/1001/bus', '/run/user/1001'),
      session(1000, 'ubuntu:GNOME', 'unix:path=/run/user/1000/bus', '/run/user/1000'),
    ], 1000);
    assert.equal(out.XDG_CURRENT_DESKTOP, 'ubuntu:GNOME');
    assert.equal(out.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    assert.equal(out.XDG_RUNTIME_DIR, '/run/user/1000');
    assert.equal(out.PATH, '/usr/bin');
  });

  it('allows a root-owned gateway to use the desktop user session bus', () => {
    const out = resolveGnomeSessionEnv({ XDG_CURRENT_DESKTOP: 'GNOME' }, [
      session(1000, 'ubuntu:GNOME', 'unix:path=/run/user/1000/bus'),
    ], 0);
    assert.equal(out.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    // The whole triple travels together: an inherited desktop without a bus is
    // not coherent with a bus borrowed from another session.
    assert.equal(out.XDG_CURRENT_DESKTOP, 'ubuntu:GNOME');
  });

  it('does not borrow a non-GNOME session', () => {
    const base = { PATH: '/usr/bin' };
    assert.equal(resolveGnomeSessionEnv(base, [session(1000, 'KDE', 'unix:path=/run/user/1000/bus')], 1000), base);
  });
});

/** GVariant prints `as` arrays with single quotes; JSON.parse alone loses the
 *  entire OS bypass list on every GNOME read. */
describe('GNOME ignore-hosts parsing', () => {
  it('reads GVariant single-quoted arrays', () => {
    assert.deepEqual(
      parseGnomeIgnoreHosts("@as ['localhost', '127.0.0.1/8', '::1']"),
      ['localhost', '127.0.0.1/8', '::1'],
    );
  });

  it('still reads JSON-style arrays and handles escapes', () => {
    assert.deepEqual(parseGnomeIgnoreHosts('["localhost", "a\\u0027b"]'), ['localhost', "a'b"]);
    assert.deepEqual(parseGnomeIgnoreHosts('[]'), []);
    assert.deepEqual(parseGnomeIgnoreHosts('garbage'), []);
  });
});

/**
 * Cross-platform parity gates: written BEFORE the fix, these fail on the
 * current code and prove the four P1 defects are real rather than theoretical.
 */
describe('cross-platform OS proxy parity gates', () => {
  it('never writes the WinINET-only <local> token into macOS/GNOME bypass lists', () => {
    const linux = gp.buildOverride(['example.com'], 'linux');
    const mac = gp.buildOverride(['example.com'], 'darwin');
    assert.equal(linux.includes('<local>'), false, 'GNOME ignore-hosts does not understand <local>');
    assert.equal(mac.includes('<local>'), false, 'networksetup does not understand <local>');
    assert.ok(linux.includes('::1'), 'GNOME must preserve IPv6 loopback bypass');
    assert.ok(mac.includes('::1'), 'macOS must preserve IPv6 loopback bypass');
    assert.equal(gp.buildOverride(['example.com'], 'win32').includes('<local>'), true);
  });

  it('resolves macOS ownership across every network service, not just the first', () => {
    const pick = (gp as unknown as Record<string, unknown>).pickMacActiveProxy;
    assert.ok(typeof pick === 'function', 'macOS ownership must be computed by a shared multi-service resolver');
    const inactive = { service: 'Thunderbolt Bridge', web: { enabled: false, host: '', port: 0 }, secure: { enabled: false, host: '', port: 0 }, bypass: [] };
    const active = { service: 'Wi-Fi', web: { enabled: true, host: '127.0.0.1', port: 4555 }, secure: { enabled: true, host: '127.0.0.1', port: 4555 }, bypass: ['localhost'] };
    assert.deepEqual((pick as Function)([inactive, active]), { server: '127.0.0.1:4555', bypass: ['localhost'] });
  });

  it('never records a snapshot unless the OS proxy actually points at the target', async () => {
    const commit = (gp as unknown as Record<string, unknown>).commitGlobalProxyOwnership;
    assert.ok(typeof commit === 'function', 'enabling must verify OS ownership before recording a snapshot');
    let snapshotted = false;
    await assert.rejects(
      (commit as Function)(async () => {}, async () => undefined, () => { snapshotted = true; }, '127.0.0.1:4555'),
    );
    assert.equal(snapshotted, false, 'a failed ownership check must not persist the snapshot');
    await (commit as Function)(async () => {}, async () => '127.0.0.1:4555', () => { snapshotted = true; }, '127.0.0.1:4555');
    assert.equal(snapshotted, true);
  });

  it('classifies enable failures into a localizable code plus sanitized detail', () => {
    const classify = (gp as unknown as Record<string, unknown>).globalProxyEnableError;
    assert.ok(typeof classify === 'function', 'enable failures need structured, localizable errors');
    assert.deepEqual((classify as Function)(new gp.GlobalProxyUnsupportedError('global proxy not supported on linux')), {
      statusCode: 409, code: 'unsupported-platform', detail: 'global proxy not supported on linux',
    });
    assert.deepEqual((classify as Function)(new Error('WinINET clear failed: unsupported-platform')), {
      statusCode: 500, code: 'system-proxy-enable-failed', detail: 'WinINET clear failed: unsupported-platform',
    });
    assert.deepEqual((classify as Function)(new Error('gsettings: Schema not found')), {
      statusCode: 500, code: 'system-proxy-enable-failed', detail: 'Schema not found',
    });
  });
});

/** Real Windows end-to-end proof against a throwaway HKCU key — never touches
 *  the operator's Internet Settings. Exercises the exact PowerShell backend
 *  used by enable/read/clear, including empty values and a PAC. */
describe('win32 PowerShell registry backend round-trip', { skip: process.platform !== 'win32' }, () => {
  const exec = promisify(execFile);
  const key = `Software\\OmniCellRouterTest\\global-proxy-${process.pid}-${Date.now()}`;
  const ps = async (script: string) => exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, OCR_TEST_KEY: key },
    windowsHide: true,
  });
  const invoke = async (op: 'read' | 'set' | 'clear' | 'restore', payload?: Record<string, unknown>) => {
    const inv = winProxyPsArgs(op, payload, key);
    return String((await exec(inv.command, inv.args, { env: inv.env, windowsHide: true })).stdout);
  };

  it('reads empty values, sets a proxy, clears it and verifies no leftovers', async () => {
    await ps('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
    try {
      const initial = parseWinProxyRead(await invoke('read'));
      assert.equal(initial.ProxyEnable, 0);
      assert.equal(initial.ProxyServer, '');
      assert.equal(initial.ProxyOverride, '');
      assert.equal(initial.AutoConfigURL, '');
      assert.equal(initial._server, undefined);

      const server = 'http=127.0.0.1:4555;https=127.0.0.1:4555;socks=127.0.0.1:4556';
      const override = 'localhost;127.0.0.1;<local>';
      await invoke('set', { server, override });
      const enabled = parseWinProxyRead(await invoke('read'));
      assert.equal(enabled.ProxyEnable, 1);
      assert.equal(enabled.ProxyServer, server);
      assert.equal(enabled.ProxyOverride, override);
      assert.equal(enabled._server, '127.0.0.1:4555');

      const pac = 'http://example/proxy.pac';
      await invoke('restore', { ProxyEnable: 1, ProxyServer: pac, ProxyOverride: 'localhost', AutoConfigURL: '' });
      const restored = parseWinProxyRead(await invoke('read'));
      assert.equal(restored.ProxyEnable, 1);
      assert.equal(restored.ProxyServer, pac);
      assert.equal(restored._server, pac);

      await invoke('clear');
      const cleared = parseWinProxyRead(await invoke('read'));
      assert.equal(cleared.ProxyEnable, 0);
      assert.equal(cleared.ProxyServer, '');
      assert.equal(cleared.ProxyOverride, '');
      assert.equal(cleared.AutoConfigURL, '');
      assert.equal(cleared._server, undefined);
    } finally {
      await ps('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
    }
  });

  it('reads the real HKCU Internet Settings via the default key path', async () => {
    const inv = winProxyPsArgs('read');
    const out = parseWinProxyRead(String((await exec(inv.command, inv.args, { env: inv.env, windowsHide: true })).stdout));
    assert.equal(typeof out.ProxyEnable, 'number');
    assert.equal(typeof out.ProxyServer, 'string');
    assert.equal(typeof out.ProxyOverride, 'string');
    assert.equal(typeof out.AutoConfigURL, 'string');
  });
});
