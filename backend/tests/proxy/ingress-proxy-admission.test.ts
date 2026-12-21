import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIngressProxyServer } from '../../src/ingress-proxy/server.js';
import { assertIngressProxyBindSafety } from '../../src/ingress-proxy/index.js';
import { isApiKeyUsable } from '../../src/auth/api-keys.js';
import { initProxyConfig } from '../../src/utils/proxy.js';

/**
 * Inbound proxy admission and the bind gate — ADR-0008 §3.
 *
 * The inbound proxy authenticates NOBODY. It is a loopback-only transport:
 * the ONLY boundary is the bind address, and a bind that is reachable from
 * another machine fails the start rather than running open. Model identity is
 * not an admission concern at all — it comes from the client-gateway plugin's
 * bound key at dispatch (see gateway-binding.test.ts).
 */

function tmpCaDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-fp-admission-'));
}

/** Open a raw socket to the proxy and resolve with everything it answers. */
function rawExchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(request));
    let buf = '';
    sock.on('data', (d: Buffer) => {
      buf += d.toString('latin1');
    });
    sock.on('error', reject);
    sock.on('close', () => resolve(buf));
    setTimeout(() => {
      sock.destroy();
      resolve(buf);
    }, 1500);
  });
}

describe('ingress-proxy: bind safety gate', () => {
  it('admits literal loopback only; any other bind is refused', () => {
    assert.doesNotThrow(() => assertIngressProxyBindSafety('127.0.0.1'));
    assert.doesNotThrow(() => assertIngressProxyBindSafety('localhost'));
    assert.doesNotThrow(() => assertIngressProxyBindSafety('::1'));
    assert.doesNotThrow(() => assertIngressProxyBindSafety(''));

    // An unauthenticated MITM proxy must never be reachable off-box.
    assert.throws(() => assertIngressProxyBindSafety('0.0.0.0'), /not loopback/);
    assert.throws(() => assertIngressProxyBindSafety('192.168.1.10'), /not loopback/);
    assert.throws(() => assertIngressProxyBindSafety('0.0.0.0'), { name: 'IngressBindSafetyError' });
  });
});

describe('ingress-proxy: no inbound credential', () => {
  it('admits a CONNECT that presents no credential at all', async () => {
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpCaDir(),
      intercept: async () => false,
    });
    try {
      const plain = await rawExchange(handle.port, 'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n');
      assert.match(plain, /^HTTP\/1\.1 200 Connection Established/, plain);
    } finally {
      await handle.close();
    }
  });

  it('admits a credential-less plain (absolute-form) request', async () => {
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpCaDir(),
      intercept: async () => false,
    });
    try {
      const plain = await rawExchange(handle.port, 'GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n');
      // Never a 407: there is no credential to demand. The exchange reaches the
      // forward route (an unreachable fixture host answers 502 instead).
      assert.doesNotMatch(plain, /407 Proxy Authentication Required/, plain);
    } finally {
      await handle.close();
    }
  });
});

describe('ingress-proxy: a blind tunnel with no outbound proxy is refused before the 200', () => {
  it('answers 502 as the FIRST status line, never a 200 the client would read as a tunnel', async () => {
    initProxyConfig(undefined);
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpCaDir(),
      rules: [{ match: '*', ingress: 'passthrough', egress: 'proxy' }],
      intercept: async () => false,
    });
    try {
      const raw = await rawExchange(handle.port, 'CONNECT blockme.test:443 HTTP/1.1\r\nHost: blockme.test:443\r\n\r\n');
      assert.match(raw, /^HTTP\/1\.1 502/, raw);
      assert.match(raw, /no outbound proxy is configured/, raw);
      // A 200 followed by the refusal would be unreadable: the client is in
      // tunnel mode after the 200 and parses the status line as tunnel bytes.
      assert.doesNotMatch(raw, /200 Connection Established/, raw);
    } finally {
      await handle.close();
      initProxyConfig(undefined);
    }
  });
});

describe('ingress-proxy: key usability', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');

  it('requires enabled and unexpired keys, and never expires an unparseable date', () => {
    assert.equal(isApiKeyUsable({ enabled: true }, now), true);
    assert.equal(isApiKeyUsable({ enabled: false }, now), false);
    assert.equal(isApiKeyUsable({ enabled: true, expiresAt: '2025-12-31T23:59:59Z' }, now), false);
    assert.equal(isApiKeyUsable({ enabled: true, expiresAt: '2026-01-01T00:00:01Z' }, now), true);
    assert.equal(isApiKeyUsable({ enabled: true, expiresAt: 'not-a-date' }, now), true);
    assert.equal(isApiKeyUsable(undefined, now), false);
  });
});
