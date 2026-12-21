/**
 * Direct loopback HTTP/TCP for the gateway's OWN management dials (ADR-0022).
 *
 * The mihomo controller client and the sidecar readiness probe dial
 * `http://127.0.0.1:<port>` — a loopback address that must always mean the
 * LOCAL SOCKET, never a machine route. On Bun neither high-level transport
 * can promise that: `fetch` honours `HTTP_PROXY` / `HTTPS_PROXY` from the
 * environment around every call, and so does the `node:http` shim (both
 * verified on Bun 1.3.14 — a dead machine proxy fails a loopback fetch AND a
 * `node:http` request to a live local server, and the per-call
 * `fetch(url, { proxy })` option has no "off" spelling). An install whose
 * machine proxy points at this gateway's own ingress port therefore puts the
 * controller probe into the ingress's client queue; when that queue
 * saturates — a TUN-captured machine whose core is down floods the ingress
 * with doomed tunnels — the probe starves behind client CONNECTs, the
 * readiness window expires, and the sidecar kills a perfectly healthy core:
 * a self-starvation loop only a gateway restart breaks.
 *
 * The ONE clean layer is a raw TCP socket: `node:net` speaks no proxy
 * protocol on any runtime. `loopbackFetch` is a minimal HTTP/1.0 client over
 * that socket — HTTP/1.0 on purpose, because it forbids chunked framing and
 * forces close-delimited responses, so the reader only ever has to count
 * Content-Length bytes or read to EOF; no keep-alive, no pooling, nothing to
 * leak. This seam does not scrub the operator's environment (see
 * utils/proxy.ts for the same stance on direct verdicts) — it keeps the
 * gateway's own loopback dials out of any proxy's queue instead. The same
 * reasoning gives `loopbackPortListening`: a raw TCP connect answers
 * "something bound this port" without an HTTP round trip, which the
 * not-ready diagnosis uses to tell a listening core the probe cannot see
 * from a core that never bound its ports.
 *
 * Two Bun 1.3.14 findings are load-bearing here (both reproduced in testing,
 * both disappear with the shapes this module uses):
 *   - a `Response` built over a subarray VIEW of the socket's read buffers
 *     segfaulted Bun within ~40 % of test runs — the body handed to
 *     `Response` is always a copy (`Buffer.from`);
 *   - resolving or destroying the socket synchronously inside its own
 *     'data' / 'close' / 'error' callback crashed the same way — every
 *     settle is deferred out of the callback with `queueMicrotask`.
 */
import net from 'node:net';

const HEADER_END = '\r\n\r\n';
/** Headers are bounded well past anything the controller answers with. */
const HEADER_MAX_BYTES = 32 * 1024;

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function parseUrl(input: string | URL | Request): URL {
  const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
  if (url.protocol !== 'http:') {
    throw new TypeError(`loopbackFetch dials http:// only (got ${url.protocol})`);
  }
  return url;
}

/** One HTTP/1.0 request over a fresh socket. Resolves once the body is fully
 *  read (Content-Length counted, or EOF on a close-delimited response); the
 *  socket is always destroyed — there is no pooling to leak. */
function rawRequest(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal | undefined,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const socket = net.connect({ host: url.hostname, port: Number(url.port) || 80 });
    const chunks: Buffer[] = [];
    let buffer = Buffer.alloc(0);
    let status = 0;
    let responseHeaders: Record<string, string> | null = null;
    let contentLength = -1;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      // Settle OUTSIDE the socket callback: resolving or destroying the
      // socket synchronously inside its own 'data'/'close'/'error' event
      // segfaulted Bun 1.3.14 in testing.
      queueMicrotask(() => {
        socket.destroy();
        reject(err);
      });
    };
    const finish = (response: RawResponse): void => {
      if (settled) return;
      settled = true;
      queueMicrotask(() => {
        socket.destroy();
        resolve(response);
      });
    };

    socket.on('error', fail);
    if (signal) {
      const onAbort = (): void => {
        fail(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.on('data', (chunk: Buffer) => {
      if (responseHeaders === null) {
        buffer = Buffer.concat([buffer, chunk]);
        const cut = buffer.indexOf(HEADER_END);
        if (cut < 0) {
          if (buffer.length > HEADER_MAX_BYTES) fail(new Error('loopback response header block exceeded 32KiB'));
          return;
        }
        const head = buffer.subarray(0, cut).toString('latin1');
        const rest = buffer.subarray(cut + HEADER_END.length);
        buffer = Buffer.alloc(0);
        const lines = head.split('\r\n');
        status = Number(lines[0]?.split(' ')[1]);
        if (!Number.isInteger(status) || status <= 0) {
          fail(new Error(`loopback response carried no status line (${lines[0] ?? 'empty'})`));
          return;
        }
        responseHeaders = {};
        for (const line of lines.slice(1)) {
          const sep = line.indexOf(':');
          if (sep > 0) (responseHeaders as Record<string, string>)[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
        }
        const declared = Number((responseHeaders as Record<string, string>)['content-length']);
        contentLength = Number.isInteger(declared) && declared >= 0 ? declared : -1;
        if (rest.length > 0) chunks.push(rest);
      } else {
        chunks.push(chunk);
      }
      if (contentLength >= 0 && chunks.reduce((n, c) => n + c.length, 0) >= contentLength) {
        // Buffer.from() copies: a subarray view over the read buffers must
        // never reach the Response (Bun 1.3.14 segfaulted on shared views).
        finish({
          status,
          headers: responseHeaders as Record<string, string>,
          body: Buffer.from(Buffer.concat(chunks).subarray(0, contentLength)),
        });
      }
    });

    socket.on('close', () => {
      if (responseHeaders === null) {
        fail(new Error('loopback connection closed before a response header arrived'));
        return;
      }
      // HTTP/1.0 without Content-Length: the body ended with the connection.
      finish({ status, headers: responseHeaders as Record<string, string>, body: Buffer.from(Buffer.concat(chunks)) });
    });

    const path = `${url.pathname}${url.search}` || '/';
    const requestLines = [
      `${method} ${path} HTTP/1.0`,
      `Host: ${url.hostname}:${url.port || 80}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    ];
    if (body !== undefined) requestLines.push(`Content-Length: ${Buffer.byteLength(body)}`);
    socket.write(`${requestLines.join('\r\n')}\r\n\r\n`);
    if (body !== undefined) socket.write(body);
  });
}

/**
 * Fetch-shaped transport that dials the URL's own loopback host over a raw
 * socket, bypassing every proxy environment variable. Responses are buffered
 * — controller payloads are small JSON documents, never streams. `http://`
 * only: these are machine-local management endpoints and no caller points
 * them at TLS.
 */
export function loopbackFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = parseUrl(input);
  if (init?.body !== undefined && typeof init.body !== 'string') {
    throw new TypeError('loopbackFetch accepts string bodies only (the controller calls are JSON)');
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of new Headers(init?.headers).entries()) headers[name] = value;
  return rawRequest(url, init?.method ?? 'GET', headers, init?.body, init?.signal ?? undefined).then((raw) => {
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw.headers)) {
      if (value) responseHeaders[name] = value;
    }
    return new Response(raw.body, { status: raw.status, headers: responseHeaders });
  });
}

/**
 * True when something ACCEPTS TCP connections on 127.0.0.1:<port> within the
 * timeout. A refused connect is a definitive "no listener"; a timeout reads
 * as no too — a loopback listener that cannot finish a handshake within
 * 600 ms is not one an HTTP probe could have reached either.
 */
export function loopbackPortListening(port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
