import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProxyServer, planGlobalProxyAction, osProxyBypasses, winProxyServerString, parseEnvProxyCleanup } from '../../src/ingress-proxy/global-proxy.js';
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
    // No secret -> bare loopback URL (never a broken credential pair).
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
