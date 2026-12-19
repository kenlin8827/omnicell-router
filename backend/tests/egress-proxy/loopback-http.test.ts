import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loopbackFetch, loopbackPortListening } from '../../src/egress-proxy/loopback-http.js';

let server: http.Server;
let port = 0;
let sawPostBody = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    // Both body-carrying methods take the write path: PUT is what the
    // controller's config-reload call uses, POST the generic JSON form.
    if (req.method === 'POST' || req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        sawPostBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ meta: true, version: 'v1.19.34' }));
  });
  // beforeAll must WAIT for the bind: node's listen is async, and the first
  // test would otherwise race it and read ECONNREFUSED against its own server.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

describe('loopback-http', () => {
  // The whole point of this transport: Bun's fetch honours HTTP_PROXY for
  // loopback targets (no default exemption), so the poisoned env is the
  // REGRESSION environment, not a side detail.
  const poisoned = {
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    http_proxy: 'http://127.0.0.1:1',
    https_proxy: 'http://127.0.0.1:1',
  };
  let saved: Record<string, string | undefined> = {};
  const noProxyKeys = ['NO_PROXY', 'no_proxy'];
  let savedNoProxy: Record<string, string | undefined> = {};

  beforeAll(() => {
    saved = {};
    savedNoProxy = {};
    for (const [k, v] of Object.entries(poisoned)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    // A machine NO_PROXY loopback exemption would let a bare fetch bypass the
    // poisoned proxy and make the control below pass vacuously.
    for (const k of noProxyKeys) {
      savedNoProxy[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const [k, v] of Object.entries(savedNoProxy)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('GET answers the local server even with a dead machine proxy in the env', async () => {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/version`, {
      headers: { Authorization: 'Bearer secret' },
      signal: AbortSignal.timeout(2000),
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version?: string };
    expect(body.version).toBe('v1.19.34');
  });

  test('POST carries the JSON body and the status code through', async () => {
    const res = await loopbackFetch(`http://127.0.0.1:${port}/configs?force=true`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/tmp/config.yaml' }),
      signal: AbortSignal.timeout(2000),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { ok?: boolean }).ok).toBe(true);
    expect(sawPostBody).toBe(JSON.stringify({ path: '/tmp/config.yaml' }));
  });

  test('a plain runtime fetch under the same poisoned env FAILS — the control that justifies this transport', () => {
    // Bun snapshots the proxy environment at process START, so patching
    // process.env inside this process cannot reproduce the poisoned runtime —
    // spawn a child that boots with the env already in place.
    const script = [
      "import http from 'node:http';",
      "const srv = http.createServer((_q, s) => s.end('ok'));",
      "await new Promise((r) => srv.listen(0, '127.0.0.1', r));",
      'const port = srv.address().port;',
      'let failed = false;',
      "try { await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(2000) }); }",
      'catch { failed = true; }',
      'srv.close();',
      'process.exit(failed ? 0 : 1);',
    ].join('\n');
    const env: Record<string, string | undefined> = { ...process.env, ...poisoned };
    delete env.NO_PROXY;
    delete env.no_proxy;
    const res = spawnSync(process.execPath, ['--no-env-file', '-e', script], { env, timeout: 10_000 });
    expect(res.status).toBe(0);
  });

  test('abort through AbortSignal.timeout rejects instead of hanging on a silent server', async () => {
    const silent = http.createServer(() => {
      /* never answers */
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    const silentPort = (silent.address() as AddressInfo).port;
    // The assertion is "rejects promptly", not a specific error name: the
    // abort reason is runtime-internal (Bun surfaces its own Error shape).
    const started = Date.now();
    await loopbackFetch(`http://127.0.0.1:${silentPort}/`, { signal: AbortSignal.timeout(120) })
      .then(
        () => {
          throw new Error('expected the abort to reject the fetch');
        },
        () => undefined,
      );
    expect(Date.now() - started).toBeLessThan(1500);
    silent.close();
  });

  test('loopbackPortListening answers true for the live listener and false for a dead port', async () => {
    expect(await loopbackPortListening(port)).toBe(true);
    expect(await loopbackPortListening(1)).toBe(false);
  });

  test('non-http schemes are refused, not silently mis-dialed', async () => {
    expect(() => loopbackFetch(`https://127.0.0.1:${port}/`)).toThrow(TypeError);
  });
});
