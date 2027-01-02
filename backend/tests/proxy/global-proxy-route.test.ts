import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import { beginTunRestoreInFlight, clearTunCaptureState, readTunCaptureState, resetTunCaptureStateCacheForTests, setTunAdapterProbeForTests, setTunAvailabilityForTests } from '../../src/ingress-proxy/global-tun.js';
import { ingressProxyDataPath } from '../../src/ingress-proxy/data-dir.js';
import { setTunAdapterRemovalDepsForTests, type TunAdapterRemovalDeps } from '../../src/ingress-proxy/tun-adapter-removal.js';
import type { AddressableTunAdapter } from '../../src/ingress-proxy/global-tun.js';
import { winProxyPsArgs, parseWinProxyRead, setWinProxyKeyPathForTests, setMacExecForTests, setGnomeExecForTests, setMachineCleanupDepsForTests, type OsCommandExec, clearChosenGlobalProxyMode, writeChosenGlobalProxyMode } from '../../src/ingress-proxy/global-proxy.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';

// The exit clears whatever system proxy is present, whoever set it. A suite must
// not offer it the operator's own settings to clear: on Windows the WinINET key
// is redirected to a throwaway, and on macOS / GNOME these executors answer
// "nothing is set" instead of spawning networksetup or gsettings.
const nothingSetOnMac: OsCommandExec = async (_cmd, args) => (args[0] === '-listallnetworkservices'
  ? { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' }
  : { stdout: 'Enabled: No\nServer: \nPort: 0\n' });
const nothingSetOnGnome: OsCommandExec = async (_cmd, args) => ({ stdout: args[0] === 'get' && args[2] === 'mode' ? "'none'" : "''" });

/**
 * Global Proxy has ONE OCR target: the ingress proxy. Both capture modes
 * (system proxy and TUN) refuse to point the machine at an ingress that is
 * disabled or not listening, and TUN activation reports the concrete
 * capability reason when this machine cannot run it.
 */
describe('/api/admin/proxy/global single ingress target', () => {
  before(() => {
    const saved = saveConfig({ ingressProxy: { enabled: false } });
    assert.equal(saved.success, true);
    setIngressProxyStatus({ running: false });
    setTunAvailabilityForTests(undefined);
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
  });

  it('reports capture modes and ingress running state', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    assert.equal(body.mode, 'system-proxy');
    assert.ok(body.availableModes.includes('system-proxy'));
    assert.equal(typeof body.tun, 'object');
    assert.equal(body.tun.configured, false);
    assert.equal(body.tun.active, false);
    assert.equal(body.tun.selected, false);
    assert.equal(body.tun.restoring, false);
    assert.equal(body.ingress.port, cfg.ingressProxy?.port ?? 4555);
    assert.equal(body.ingress.enabled, false);
    assert.equal(body.ingress.running, false);
    assert.equal(typeof body.ingress.socksPort, 'number');
    assert.notEqual(body.ingress.socksPort, body.ingress.port);
    assert.deepEqual(body.forward, { tcp: 'rules', udp: 'reject' });
    assert.equal('clash' in body, false);
    await app.close();
  });

  it('reports a persisted TUN selection even when capture is not active after a restart', async () => {
    writeChosenGlobalProxyMode('tun');
    try {
      const cfg = loadConfig();
      cfg.host = '127.0.0.1';
      cfg.webAuth = { enabled: false };
      const { app } = createServer(cfg);
      const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      assert.equal(res.statusCode, 200);
      const body = res.json() as Record<string, any>;
      assert.equal(body.mode, 'system-proxy');
      assert.equal(body.state, 'off');
      assert.equal(body.tun.configured, false);
      assert.equal(body.tun.active, false);
      assert.equal(body.tun.selected, true);
      await app.close();
    } finally {
      clearChosenGlobalProxyMode();
    }
  });

  it('reports a TUN restore in flight while the consent dialog is unanswered', async () => {
    writeChosenGlobalProxyMode('tun');
    const endRestore = beginTunRestoreInFlight();
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      assert.equal(res.statusCode, 200);
      const body = res.json() as Record<string, any>;
      assert.equal(body.tun.selected, true);
      assert.equal(body.tun.restoring, true);

      // The lightweight summary on /api/admin/status carries the same three
      // booleans without running OS proxy subprocess probes.
      const statusRes = await app.inject({ method: 'GET', url: '/api/admin/status' });
      assert.equal(statusRes.statusCode, 200);
      assert.deepEqual((statusRes.json() as Record<string, any>).globalProxy?.tun, {
        selected: true,
        active: false,
        restoring: true,
      });

      endRestore();
      const after = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      const afterBody = after.json() as Record<string, any>;
      assert.equal(afterBody.tun.selected, true);
      assert.equal(afterBody.tun.restoring, false);

      const statusAfter = await app.inject({ method: 'GET', url: '/api/admin/status' });
      assert.equal(statusAfter.statusCode, 200);
      assert.deepEqual((statusAfter.json() as Record<string, any>).globalProxy?.tun, {
        selected: true,
        active: false,
        restoring: false,
      });
    } finally {
      endRestore();
      clearChosenGlobalProxyMode();
      await app.close();
    }
  });

  it('reports a pending restart (enabled, not running) and a boot start failure separately', async () => {
    saveConfig({ ingressProxy: { enabled: true } });
    setIngressProxyStatus({ running: false, error: 'port in use' });
    try {
      const cfg = loadConfig();
      cfg.host = '127.0.0.1';
      cfg.webAuth = { enabled: false };
      const { app } = createServer(cfg);
      const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      assert.equal(res.statusCode, 200);
      const body = res.json() as Record<string, any>;
      assert.equal(body.ingress.enabled, true);
      assert.equal(body.ingress.running, false);
      assert.equal(body.ingress.error, 'port in use');
      await app.close();
    } finally {
      saveConfig({ ingressProxy: { enabled: false } });
      setIngressProxyStatus({ running: false });
    }
  });

  it('carries the classified failure (errorCode / errorDetail / nextRetryAt) on the ingress gate payload', async () => {
    saveConfig({ ingressProxy: { enabled: true } });
    setIngressProxyStatus({
      running: false,
      error: 'the socks5 listener cannot bind 127.0.0.1:4556 — the port is already in use (pid 424242, holder-proc)',
      errorCode: 'port_in_use',
      errorDetail: { listener: 'socks5', host: '127.0.0.1', port: 4556, holderPid: 424242, holderName: 'holder-proc' },
      attempts: 3,
      nextRetryAt: Date.now() + 30_000,
    });
    try {
      const cfg = loadConfig();
      cfg.host = '127.0.0.1';
      cfg.webAuth = { enabled: false };
      const { app } = createServer(cfg);
      const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      assert.equal(res.statusCode, 200);
      const ingress = (res.json() as Record<string, any>).ingress;
      assert.equal(ingress.errorCode, 'port_in_use');
      assert.equal(ingress.errorDetail.listener, 'socks5');
      assert.equal(ingress.errorDetail.holderPid, 424242);
      assert.equal(ingress.errorDetail.holderName, 'holder-proc');
      assert.notEqual(ingress.nextRetryAt, undefined, 'the gate says a retry beat is scheduled');
      await app.close();
    } finally {
      saveConfig({ ingressProxy: { enabled: false } });
      setIngressProxyStatus({ running: false });
    }
  });

  it('refuses to enable while ingress is disabled and has no retired target body', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const plain = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: {} });
    assert.equal(plain.statusCode, 409);
    assert.equal(plain.json().code, 'ingress-not-running');
    const tun = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: { mode: 'tun' } });
    assert.equal(tun.statusCode, 409);
    assert.equal(tun.json().code, 'ingress-not-running');
    const clash = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: { target: 'clash' } });
    assert.equal(clash.statusCode, 409);
    assert.equal(clash.json().code, 'ingress-not-running');
    await app.close();
  });

  it('exits through the single endpoint without claiming cleanup on a plain exit', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const ps = promisify(execFile);
    const key = `Software\\OmniCellRouterTest\\route-exit-${process.pid}-${Date.now()}`;
    const runPs = (script: string) => ps('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OCR_TEST_KEY: key },
      windowsHide: true,
    });
    if (process.platform === 'win32') {
      await runPs('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
      setWinProxyKeyPathForTests(key);
    }
    setMacExecForTests(nothingSetOnMac);
    setGnomeExecForTests(nothingSetOnGnome);
    try {
      const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: {} });
      assert.equal(res.statusCode, 200);
      const body = res.json() as Record<string, any>;
      assert.equal('cleanup' in body, false);
      assert.equal(typeof body.state, 'string');
      const retiredDisable = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/disable', payload: {} });
      assert.equal(retiredDisable.statusCode, 404);
      const retiredReset = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/reset', payload: {} });
      assert.equal(retiredReset.statusCode, 404);
    } finally {
      setWinProxyKeyPathForTests(undefined);
      setMacExecForTests(undefined);
      setGnomeExecForTests(undefined);
      if (process.platform === 'win32') {
        await runPs('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
      }
      await app.close();
    }
  });

  it('names the TUN device of another application when it refuses a TUN enable', async () => {
    saveConfig({ ingressProxy: { enabled: true } });
    setIngressProxyStatus({ running: true, port: loadConfig().ingressProxy?.port ?? 4555 });
    setTunAvailabilityForTests({ available: true });
    // Another application's TUN carries the route to the Internet. It cannot be
    // taken over — the device belongs to another process — so the enable is
    // refused before anything starts, and the console is told WHICH device.
    setTunAdapterProbeForTests(async () => ({
      supported: true,
      adapters: [{ device: 'utun9', status: 'connected', defaultRoute: true }],
    }));
    try {
      const cfg = loadConfig();
      cfg.host = '127.0.0.1';
      cfg.webAuth = { enabled: false };
      const { app } = createServer(cfg);
      const refused = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: { mode: 'tun' } });
      await app.close();
      assert.equal(refused.statusCode, 409);
      assert.equal(refused.json().code, 'tun-conflict');
      assert.equal(refused.json().detail, 'utun9');
      assert.equal(readTunCaptureState(), null, 'refused before anything started, so no marker was written');
    } finally {
      setTunAdapterProbeForTests(null);
      setTunAvailabilityForTests(undefined);
      saveConfig({ ingressProxy: { enabled: false } });
      setIngressProxyStatus({ running: false });
      clearTunCaptureState();
      resetTunCaptureStateCacheForTests();
    }
  });

  it('lists the TUN adapters on demand and reports a failed listing as one', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const adapters = [
      { device: 'utun5', status: 'connected', defaultRoute: true },
      { device: 'utun0', defaultRoute: false },
    ];
    setTunAdapterProbeForTests(async () => ({ supported: true, adapters }));
    try {
      const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/global/tun-adapters' });
      assert.equal(listed.statusCode, 200);
      assert.deepEqual(listed.json(), { supported: true, adapters });

      // The status the console polls every 5 s carries no adapter list: the
      // listing is one platform command and runs on demand only.
      const status = (await app.inject({ method: 'GET', url: '/api/admin/proxy/global' })).json() as Record<string, unknown>;
      assert.equal('adapters' in status, false);
      assert.equal('tunAdapters' in status, false);
      assert.equal('adapters' in (status.tun as Record<string, unknown>), false);

      setTunAdapterProbeForTests(async () => { throw new Error('powershell not found'); });
      const failed = await app.inject({ method: 'GET', url: '/api/admin/proxy/global/tun-adapters' });
      assert.equal(failed.statusCode, 500);
      assert.equal(failed.json().code, 'probe-failed');
    } finally {
      setTunAdapterProbeForTests(null);
      await app.close();
    }
  });

  it('uninstalls the ticked leftover Wintun adapters on request only, from a candidate set it recomputes itself', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const URL = '/api/admin/proxy/global/tun-adapters/remove-leftovers';
    const leftover = (device: string, instanceId: string): AddressableTunAdapter => ({ device, status: 'disconnected', defaultRoute: false, kind: 'wintun', instanceId, removable: true });
    const ran: string[] = [];
    const deps = (over: Partial<TunAdapterRemovalDeps>): TunAdapterRemovalDeps => ({
      platform: 'win32',
      elevated: async () => false,
      canAsk: () => true,
      list: async () => ({ supported: true, adapters: [leftover('a', 'ROOT\\WINTUN\\0000'), leftover('b', 'ROOT\\WINTUN\\0001')] }),
      run: async (command) => {
        ran.push(command.args.at(-1) ?? '');
        return { code: 0, stdout: 'EXIT=0', stderr: '', notFound: false };
      },
      ...over,
    });
    try {
      // Success: one launcher for what was ticked, and the answer is read
      // back from a second listing.
      setTunAdapterRemovalDepsForTests(deps({
        list: async () => ({ supported: true, adapters: ran.length === 0 ? [leftover('a', 'ROOT\\WINTUN\\0000'), leftover('b', 'ROOT\\WINTUN\\0001')] : [] }),
      }));
      const res = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a', 'b'] } });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { removed: ['a', 'b'], failed: [], skipped: [] });
      assert.equal(ran.length, 1);
      assert.ok(ran[0].includes('-Verb RunAs'));

      // The selection only narrows: a ticked name that is not a candidate at
      // the moment of the call never reaches the command line and comes back
      // as skipped; with nothing ticked being a candidate the administrator is
      // never asked.
      ran.length = 0;
      setTunAdapterRemovalDepsForTests(deps({
        list: async () => ({ supported: true, adapters: ran.length === 0 ? [leftover('b', 'ROOT\\WINTUN\\0001')] : [] }),
      }));
      const narrowed = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a', 'b'] } });
      assert.equal(narrowed.statusCode, 200);
      assert.deepEqual(narrowed.json(), { removed: ['b'], failed: [], skipped: ['a'] });
      assert.equal(ran.length, 1);
      assert.ok(ran[0].includes('ROOT\\WINTUN\\0001'));
      assert.ok(!ran[0].includes('WINTUN\\0000'));

      ran.length = 0;
      setTunAdapterRemovalDepsForTests(deps({ list: async () => ({ supported: true, adapters: [] }) }));
      const idle = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a'] } });
      assert.equal(idle.statusCode, 409);
      assert.equal(idle.json().code, 'nothing-to-remove');
      assert.equal(ran.length, 0);

      // A body that is not a selection is refused before anything is listed.
      let listed = 0;
      setTunAdapterRemovalDepsForTests(deps({
        list: async () => { listed += 1; return { supported: true, adapters: [] as AddressableTunAdapter[] }; },
      }));
      for (const payload of [{}, { devices: [] }, { devices: 'a' }, { devices: ['a', 1] }]) {
        const malformed = await app.inject({ method: 'POST', url: URL, payload });
        assert.equal(malformed.statusCode, 400);
        assert.equal(malformed.json().code, 'invalid-devices');
      }
      assert.equal(listed, 0);
      assert.equal(ran.length, 0);

      // The operator's answer to the consent is a 409 of its own, and so is a
      // session that cannot ask; only a platform without leftovers is a 400.
      setTunAdapterRemovalDepsForTests(deps({
        run: async () => ({ code: 1, stdout: 'ERR=-2147023673|NATIVE=1223|TYPE=x|canceled by the user', stderr: '', notFound: false }),
      }));
      const declined = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a'] } });
      assert.equal(declined.statusCode, 409);
      assert.equal(declined.json().code, 'elevation-declined');

      setTunAdapterRemovalDepsForTests(deps({ canAsk: () => false }));
      const noDialog = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a'] } });
      assert.equal(noDialog.statusCode, 409);
      assert.equal(noDialog.json().code, 'elevation-unavailable');

      setTunAdapterRemovalDepsForTests(deps({ platform: 'darwin' }));
      const elsewhere = await app.inject({ method: 'POST', url: URL, payload: { devices: ['a'] } });
      assert.equal(elsewhere.statusCode, 400);
      assert.equal(elsewhere.json().code, 'unsupported-platform');
    } finally {
      setTunAdapterRemovalDepsForTests(null);
      await app.close();
    }
  });

  it('answers deep cleanup on every supported platform and refuses one with none', async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    setMacExecForTests(nothingSetOnMac);
    setGnomeExecForTests(nothingSetOnGnome);
    const key = `Software\\OmniCellRouterTest\\route-deep-${process.pid}-${Date.now()}`;
    const ps = promisify(execFile);
    const runPs = (script: string) => ps('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OCR_TEST_KEY: key },
      windowsHide: true,
    });
    if (process.platform === 'win32') {
      await runPs('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
      setWinProxyKeyPathForTests(key);
    }
    const realPlatform = process.platform;
    try {
      // The cleanup probes, privilege and launcher are injected: no consent
      // dialog is ever raised and nothing on this machine is read or written.
      setMachineCleanupDepsForTests({
        platform: 'linux',
        run: async () => ({ stdout: '', stderr: '' }),
        gnomeSnapshot: async () => ({
          mode: 'none',
          http: { host: '', port: 0 },
          https: { host: '', port: 0 },
          ignoreHosts: [],
        }),
      });
      const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: { deep: true } });
      assert.equal(res.statusCode, 200);
      const cleanup = (res.json() as Record<string, any>).cleanup;
      assert.equal(typeof cleanup.elevation, 'string');
      assert.ok(Array.isArray(cleanup.cleared));
      assert.ok(Array.isArray(cleanup.skipped));
      assert.ok(Array.isArray(cleanup.failed));

      // A platform that has no deep cleanup at all is still a 400.
      Object.defineProperty(process, 'platform', { value: 'aix', configurable: true });
      const refused = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: { deep: true } });
      assert.equal(refused.statusCode, 400);
      assert.equal(refused.json().code, 'unsupported-platform');
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      setMachineCleanupDepsForTests(null);
      setWinProxyKeyPathForTests(undefined);
      setMacExecForTests(undefined);
      setGnomeExecForTests(undefined);
      if (process.platform === 'win32') {
        await runPs('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
      }
      await app.close();
    }
  });

  it('advertises TUN mode from availability and reports its concrete refusal reason', async () => {
    saveConfig({ ingressProxy: { enabled: true } });
    setIngressProxyStatus({ running: true, port: loadConfig().ingressProxy?.port ?? 4555 });
    setTunAvailabilityForTests({ available: true });
    try {
      const cfg = loadConfig();
      cfg.host = '127.0.0.1';
      cfg.webAuth = { enabled: false };
      const { app } = createServer(cfg);
      const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/global' });
      assert.equal(listed.statusCode, 200);
      const body = listed.json() as Record<string, any>;
      assert.ok(body.availableModes.includes('tun'));
      assert.equal(body.tun.available, true);

      setTunAvailabilityForTests({ available: false, reason: 'privilege-required' });
      const refused = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: { mode: 'tun' } });
      assert.equal(refused.statusCode, 409);
      assert.equal(refused.json().code, 'privilege-required');

      const bad = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/enable', payload: { mode: 'bogus' } });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json().code, 'invalid-mode');
      await app.close();
    } finally {
      setTunAvailabilityForTests(undefined);
      saveConfig({ ingressProxy: { enabled: false } });
      setIngressProxyStatus({ running: false });
    }
  });

  // Real end-to-end proof on Windows: with an ownership snapshot present, the
  // exit route clears WinINET through the PowerShell .NET backend (no reg.exe)
  // and removes the snapshot.
  //
  // The WinINET key is REDIRECTED to a throwaway HKCU key. Without that, this
  // route reaches `winClear()` against the operator's real Internet Settings and
  // deletes their ProxyServer / ProxyOverride / AutoConfigURL — a routine
  // `bun test` would cut a machine off its corporate PAC. The test also reads
  // the real key before and after to prove it was never touched.
  it('exits cleanly with a real WinINET snapshot without spawning reg.exe', { skip: process.platform !== 'win32' }, async () => {
    const ps = promisify(execFile);
    const key = `Software\\OmniCellRouterTest\\route-${process.pid}-${Date.now()}`;
    const runPs = (script: string) => ps('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OCR_TEST_KEY: key },
      windowsHide: true,
    });
    const readKey = async (keyPath?: string): Promise<Record<string, unknown>> => {
      const inv = winProxyPsArgs('read', undefined, keyPath);
      const { stdout } = await ps(inv.command, inv.args, { env: inv.env, windowsHide: true });
      const { _server, ...rest } = parseWinProxyRead(String(stdout));
      return rest;
    };

    await runPs('$ErrorActionPreference="Stop"; [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:OCR_TEST_KEY).Close()');
    const realBefore = await readKey();

    const snapshot = ingressProxyDataPath('global-proxy.json');
    fs.mkdirSync(ingressProxyDataPath(), { recursive: true });
    fs.writeFileSync(snapshot, JSON.stringify({
      platform: 'win32',
      setAt: Date.now(),
      targetServer: '127.0.0.1:4555',
      win: { ProxyEnable: 1, ProxyServer: 'http=127.0.0.1:4555', ProxyOverride: 'localhost', AutoConfigURL: '' },
    }));
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    setWinProxyKeyPathForTests(key);
    try {
      const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: {} });
      assert.equal(res.statusCode, 200);
      assert.equal('detail' in res.json(), false, 'no error detail on a successful clear');
      assert.equal(fs.existsSync(snapshot), false, 'snapshot removed only after a verified clear');

      const state = await readKey(key);
      assert.equal(state.ProxyEnable, 0);
      assert.equal(state.ProxyServer, '');
      assert.equal(state.ProxyOverride, '');
      assert.equal(state.AutoConfigURL, '');
    } finally {
      setWinProxyKeyPathForTests(undefined);
      await app.close();
      try { fs.unlinkSync(snapshot); } catch {}
      await runPs('$ErrorActionPreference="SilentlyContinue"; [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:OCR_TEST_KEY)');
    }

    assert.deepEqual(
      await readKey(),
      realBefore,
      'the exit route must never touch the operator\'s real Internet Settings',
    );
  });
});
