import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import { clearTunCaptureState, resetTunCaptureStateCacheForTests, setTunAvailabilityForTests } from '../../src/ingress-proxy/global-tun.js';
import { ingressProxyDataPath } from '../../src/ingress-proxy/data-dir.js';
import { winProxyPsArgs, parseWinProxyRead, setWinProxyKeyPathForTests } from '../../src/ingress-proxy/global-proxy.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';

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
    assert.equal(body.ingress.port, cfg.ingressProxy?.port ?? 4555);
    assert.equal(body.ingress.enabled, false);
    assert.equal(body.ingress.running, false);
    assert.equal(typeof body.ingress.socksPort, 'number');
    assert.notEqual(body.ingress.socksPort, body.ingress.port);
    assert.deepEqual(body.forward, { tcp: 'rules', udp: 'reject' });
    assert.equal('clash' in body, false);
    await app.close();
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
    const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: {} });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    assert.equal('cleanup' in body, false);
    assert.equal(typeof body.state, 'string');
    const retiredDisable = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/disable', payload: {} });
    assert.equal(retiredDisable.statusCode, 404);
    const retiredReset = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/reset', payload: {} });
    assert.equal(retiredReset.statusCode, 404);
    await app.close();
  });

  it('refuses deep cleanup on non-Windows platforms', { skip: process.platform === 'win32' }, async () => {
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    const { app } = createServer(cfg);
    const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/global/exit', payload: { deep: true } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().code, 'unsupported-platform');
    await app.close();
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
