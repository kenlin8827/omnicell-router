import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { ruleDecision } from '../../src/ingress-proxy/egress.js';
import { captureGatewayExchange } from '../../src/ingress-proxy/gateway-capture.js';
import { createProxyInterceptor } from '../../src/ingress-proxy/interceptor.js';
import { createIngressProxyServer } from '../../src/ingress-proxy/server.js';
import {
  claimIngressFor,
  commitGateways,
  removeGateway,
  setGatewayOperatorCapture,
  stageGateway,
} from '../../src/plugins/gateways.js';
import type { ClientGatewayPlugin } from '../../src/plugins/types.js';

let tmpHome = '';
let oldHome: string | undefined;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gw-capture-'));
  oldHome = process.env.OCR_HOME;
  process.env.OCR_HOME = tmpHome;
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = oldHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

class FakeCaptureRes extends EventEmitter {
  statusCode = 200;
  headers: Record<string, unknown> = {};
  chunks: Buffer[] = [];

  writeHead(status: number, headers?: Record<string, unknown>): this {
    this.statusCode = status;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
    }
    return this;
  }

  getHeader(name: string): unknown {
    return this.headers[name.toLowerCase()];
  }

  write(chunk: unknown, encodingOrCb?: unknown, cb?: unknown): boolean {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : 'utf8';
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc));
    }
    if (typeof encodingOrCb === 'function') (encodingOrCb as () => void)();
    else if (typeof cb === 'function') (cb as () => void)();
    return true;
  }

  end(chunk?: unknown, encodingOrCb?: unknown, cb?: unknown): this {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      this.write(chunk, encodingOrCb);
    }
    if (typeof encodingOrCb === 'function') (encodingOrCb as () => void)();
    else if (typeof cb === 'function') (cb as () => void)();
    return this;
  }
}

function readDayRows(pluginId: string): Record<string, unknown>[] {
  const dir = path.join(tmpHome, 'plugins', 'traffic', pluginId);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  const rows: Record<string, unknown>[] = [];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) rows.push(JSON.parse(line) as Record<string, unknown>);
  }
  return rows;
}

function readSidecar(pluginId: string, ref: unknown): Buffer | undefined {
  if (typeof ref !== 'string') return undefined;
  return fs.readFileSync(path.join(tmpHome, 'plugins', 'traffic', pluginId, 'bodies', ref));
}

describe('captureGatewayExchange', () => {
  it('captures async-read request bytes and write+end response without double-writing, and redacts headers', async () => {
    const reqPayload = Buffer.from('{"hello":"world"}', 'utf8');
    const stream = Readable.from([reqPayload.subarray(0, 7), reqPayload.subarray(7)]);
    const req = Object.assign(stream, {
      method: 'POST',
      url: '/v1/generate',
      httpVersionMajor: 1,
      headers: {
        host: 'api.capture.test',
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        cookie: 'sid=123',
        'x-trace': 'ok',
      },
    }) as unknown as http.IncomingMessage;
    const res = new FakeCaptureRes();

    await captureGatewayExchange('gw-unit', req, res as unknown as http.ServerResponse, async () => {
      // Yield first to prove captureGatewayExchange did NOT resume/drain `req` eagerly.
      await new Promise((r) => setTimeout(r, 15));
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        req.on('data', (d: Buffer) => chunks.push(d));
        req.on('end', () => resolve());
        req.on('error', reject);
      });
      expect(Buffer.concat(chunks)).toEqual(reqPayload);

      res.writeHead(201, { 'content-type': 'application/json; charset=utf-8' });
      res.write('{"part":1,');
      res.end('"done":true}');
    });

    const rows = readDayRows('gw-unit');
    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(row.authority).toBe('api.capture.test');
    expect(row.method).toBe('POST');
    expect(row.path).toBe('/v1/generate');
    expect(row.status).toBe(201);
    expect(row.resContentType).toBe('application/json; charset=utf-8');
    expect(row.reqBodyBytes).toBe(reqPayload.length);
    expect(row.resBodyBytes).toBe(Buffer.byteLength('{"part":1,"done":true}'));
    expect((row.reqHeaders as Record<string, string>).authorization).toBe('[REDACTED]');
    expect((row.reqHeaders as Record<string, string>).cookie).toBe('[REDACTED]');
    expect((row.reqHeaders as Record<string, string>)['x-trace']).toBe('ok');
    expect(readSidecar('gw-unit', row.reqBodyFile)).toEqual(reqPayload);
    expect(readSidecar('gw-unit', row.resBodyFile)?.toString('utf8')).toBe('{"part":1,"done":true}');
    expect(Buffer.concat(res.chunks).toString('utf8')).toBe('{"part":1,"done":true}');
  });

  it('redacts request-header secrets that appear in captured UTF-8 bodies', async () => {
    const secret = 'secret-token-value';
    const reqPayload = Buffer.from(`{"authorization":"Bearer ${secret}"}`, 'utf8');
    const stream = Readable.from([reqPayload]);
    const req = Object.assign(stream, {
      method: 'POST',
      url: '/v1/generate',
      httpVersionMajor: 1,
      headers: {
        host: 'api.capture.test',
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
      },
    }) as unknown as http.IncomingMessage;
    const res = new FakeCaptureRes();

    await captureGatewayExchange('gw-redact', req, res as unknown as http.ServerResponse, async () => {
      await new Promise<void>((resolve, reject) => {
        req.on('data', () => {});
        req.on('end', () => resolve());
        req.on('error', reject);
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`{"echo":"Bearer ${secret}"}`);
    });

    const rows = readDayRows('gw-redact');
    expect(rows.length).toBe(1);
    const row = rows[0]!;
    expect(readSidecar('gw-redact', row.reqBodyFile)?.toString('utf8')).toBe('{"authorization":"[REDACTED]"}');
    expect(readSidecar('gw-redact', row.resBodyFile)?.toString('utf8')).toBe('{"echo":"[REDACTED]"}');
    expect(readSidecar('gw-redact', row.reqBodyFile)?.includes(secret)).toBe(false);
  });

  it('skips creating sidecar .bin files for bodyless GET requests', async () => {
    const req = Object.assign(Readable.from([]), {
      method: 'GET',
      url: '/v1/models',
      httpVersionMajor: 2,
      headers: { ':authority': 'api.capture.test' },
    }) as unknown as http.IncomingMessage;
    const res = new FakeCaptureRes();

    await captureGatewayExchange('gw-empty', req, res as unknown as http.ServerResponse, async () => {
      res.writeHead(204);
      res.end();
    });

    const rows = readDayRows('gw-empty');
    expect(rows.length).toBe(1);
    expect(rows[0]!.wire).toBe('h2');
    expect(rows[0]!.reqBodyBytes).toBe(0);
    expect(rows[0]!.resBodyBytes).toBe(0);
    expect(rows[0]!.reqBodyFile).toBeUndefined();
    expect(rows[0]!.resBodyFile).toBeUndefined();
    expect(fs.existsSync(path.join(tmpHome, 'plugins', 'traffic', 'gw-empty', 'bodies'))).toBe(false);
  });
});

describe('claimIngressFor with core captureTraffic override', () => {
  const HOST = 'capture-hook.test';
  const ID = 'capture-hook';

  afterEach(() => {
    removeGateway(ID);
    commitGateways();
  });

  it('forces intercept while capture is enabled even when plugin ingressFor answers passthrough', () => {
    const gw: ClientGatewayPlugin = {
      hosts: [HOST],
      match: () => true,
      handle: async () => {},
      ingressFor: () => 'passthrough',
    };
    stageGateway(ID, gw, undefined, false);
    commitGateways();

    expect(claimIngressFor(HOST)).toBe('passthrough');
    setGatewayOperatorCapture(ID, true);
    expect(claimIngressFor(HOST)).toBe('intercept');
    setGatewayOperatorCapture(ID, false);
    expect(claimIngressFor(HOST)).toBe('passthrough');
  });
});

function connectViaProxy(proxyPort: number, targetHost: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${targetHost}:${port} HTTP/1.1\r\nHost: ${targetHost}:${port}\r\n\r\n`);
    });
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        sock.removeListener('data', onData);
        resolve(sock);
      }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

function tlsOver(socket: net.Socket, servername: string, ca: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket, servername, ca, rejectUnauthorized: true }, () => resolve(t));
    t.on('error', reject);
  });
}

describe('ingress-proxy e2e: outer gateway capture toggles decrypt + capture without plugin support', () => {
  const ID = 'capture-e2e';
  const HOST = 'capture-e2e.test';

  afterEach(() => {
    removeGateway(ID);
    commitGateways();
  });

  it('blind-tunnels when capture is off, then decrypts + handles + captures exact bytes when turned on', async () => {
    let handleCalls = 0;
    const gw: ClientGatewayPlugin = {
      hosts: [HOST],
      match: () => true,
      ingressFor: () => 'passthrough',
      handle: async (req, res) => {
        handleCalls += 1;
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
          req.on('data', (d: Buffer) => chunks.push(d));
          req.on('end', () => resolve());
          req.on('error', reject);
        });
        const body = JSON.stringify({ echo: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
    };
    stageGateway(ID, gw, undefined, false);
    commitGateways();

    const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gw-cap-ca-'));
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir,
      rules: [{ match: '*', ingress: 'passthrough', egress: 'direct' }],
      interceptPosture: 'claims',
      intercept: createProxyInterceptor({} as never),
    });

    let tlsSock: tls.TLSSocket | undefined;
    try {
      // 1. Capture OFF: plugin says passthrough -> blind tunnel, no decrypt, no feed.
      const dOff = ruleDecision(HOST);
      expect([dOff.action, dOff.tunnel, dOff.reason]).toEqual(['direct', true, 'claim']);
      const tunnelSock = await connectViaProxy(handle.port, HOST, 443);
      tunnelSock.on('error', () => {});
      await new Promise<void>((resolve) => {
        tunnelSock.on('close', () => resolve());
        setTimeout(resolve, 600);
      });
      tunnelSock.destroy();
      expect(handleCalls).toBe(0);
      expect(readDayRows(ID)).toEqual([]);

      // 2. Capture ON: core flips host to intercept, handles request, writes feed outside plugin.
      setGatewayOperatorCapture(ID, true);
      const dOn = ruleDecision(HOST);
      expect([dOn.action, dOn.tunnel, dOn.reason]).toEqual(['direct', false, 'claim']);

      const sock = await connectViaProxy(handle.port, HOST, 443);
      tlsSock = await tlsOver(sock, HOST, handle.caCertPem);
      const reqBody = '{"prompt":"hello"}';
      const rawReply = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for intercepted client response')), 5000);
        let acc = '';
        tlsSock!.on('data', (d: Buffer) => {
          acc += d.toString('utf8');
          if (acc.includes('{"echo":')) {
            clearTimeout(timer);
            resolve(acc);
          }
        });
        tlsSock!.write(
          `POST /v1/chat HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reqBody)}\r\nConnection: close\r\n\r\n${reqBody}`,
        );
      });
      expect(rawReply).toContain('200 OK');
      expect(handleCalls).toBe(1);

      // Give the finally hook a tick to flush the sidecar streams and append the JSONL row.
      await new Promise((r) => setTimeout(r, 80));
      const rows = readDayRows(ID);
      expect(rows.length).toBe(1);
      expect(rows[0]!.authority).toBe(HOST);
      expect(rows[0]!.method).toBe('POST');
      expect(rows[0]!.path).toBe('/v1/chat');
      expect(rows[0]!.status).toBe(200);
      expect(readSidecar(ID, rows[0]!.reqBodyFile)?.toString('utf8')).toBe(reqBody);
      expect(readSidecar(ID, rows[0]!.resBodyFile)?.toString('utf8')).toBe(JSON.stringify({ echo: reqBody }));

      // 3. Capture OFF again: returns immediately to blind tunnel.
      setGatewayOperatorCapture(ID, false);
      const dBack = ruleDecision(HOST);
      expect([dBack.action, dBack.tunnel, dBack.reason]).toEqual(['direct', true, 'claim']);
    } finally {
      try {
        tlsSock?.destroy();
      } catch {}
      await handle.close();
      fs.rmSync(caDir, { recursive: true, force: true });
    }
  });
});
