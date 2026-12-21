/**
 * Minimal SOCKS5 wire client used by the ingress datagram/tunnel dialer.
 *
 * Only what the outbound path needs: RFC 1928 CONNECT / UDP ASSOCIATE and
 * RFC 1929 username/password authentication (used by the mihomo mixed port
 * and by operator-supplied `socks5://user:pass@host:port` URLs). No GSSAPI,
 * no BIND, no FRAG support for UDP (datagram fragmentation is rejected by
 * the relay, never silently reassembled).
 *
 * The module is shared by `egress.ts` (openViaProxy / openUdpViaProxy) and the
 * SOCKS5 ingress listener (`socks.ts`) so both sides parse addresses the same
 * way.
 */
import net from 'node:net';

export const SOCKS5_VERSION = 0x05;
export const SOCKS5_CMD_CONNECT = 0x01;
export const SOCKS5_CMD_UDP_ASSOCIATE = 0x03;

export const SOCKS5_REP_SUCCEEDED = 0x00;
export const SOCKS5_REP_GENERAL_FAILURE = 0x01;
export const SOCKS5_REP_NOT_ALLOWED = 0x02;
export const SOCKS5_REP_NETWORK_UNREACHABLE = 0x03;
export const SOCKS5_REP_HOST_UNREACHABLE = 0x04;
export const SOCKS5_REP_CONNECTION_REFUSED = 0x05;
export const SOCKS5_REP_COMMAND_NOT_SUPPORTED = 0x07;
export const SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED = 0x08;

export interface Socks5Upstream {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/** A socket that has completed the SOCKS5 greeting, plus any bytes already read. */
class SocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private ended = false;
  private error: Error | null = null;
  private readonly onData = (chunk: Buffer): void => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  };
  private readonly onEnd = (): void => {
    this.ended = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  };
  private readonly onError = (err: Error): void => {
    this.error = err;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  };

  constructor(private readonly sock: net.Socket, private readonly timer: NodeJS.Timeout) {
    sock.on('data', this.onData);
    sock.on('end', this.onEnd);
    sock.on('close', this.onEnd);
    sock.on('error', this.onError);
  }

  async readExact(n: number): Promise<Buffer> {
    for (;;) {
      if (this.buf.length >= n) {
        const out = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        return out;
      }
      if (this.error) throw this.error;
      if (this.ended) throw new Error('SOCKS5 proxy closed the connection');
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  detach(): Buffer {
    clearTimeout(this.timer);
    this.sock.removeListener('data', this.onData);
    this.sock.removeListener('end', this.onEnd);
    this.sock.removeListener('close', this.onEnd);
    this.sock.removeListener('error', this.onError);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

function encodePort(port: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(port, 0);
  return b;
}

/** Encode one address for a SOCKS5 request / UDP datagram header. */
export function encodeSocks5Address(host: string, port: number): Buffer {
  const raw = (host || '').trim().replace(/^\[|\]$/g, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (v4 && v4.slice(1).every((n) => Number(n) <= 255)) {
    return Buffer.concat([Buffer.from([0x01, Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])]), encodePort(port)]);
  }
  const v6 = net.isIPv6(raw);
  if (v6) {
    // Expand `::` / drop zone so the 16-byte form is exact.
    const bytes = ipv6Bytes(raw);
    if (bytes) return Buffer.concat([Buffer.from([0x04]), bytes, encodePort(port)]);
  }
  const hostBytes = Buffer.from(raw, 'utf8');
  if (hostBytes.length > 255) throw new Error('SOCKS5 host name too long');
  return Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes, encodePort(port)]);
}

function ipv6Bytes(addr: string): Buffer | null {
  const clean = addr.split('%')[0];
  try {
    // Use URL parsing to normalize compressed notation without external deps.
    const u = new URL(`http://[${clean}]/`);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const parts = host.split('::');
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right];
    const out = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(groups[i] || '0', 16) || 0, i * 2);
    return out;
  } catch {
    return null;
  }
}

/** Read one address from `buf` starting at `offset`; returns the decoded host/port. */
export function readSocks5Address(buf: Buffer, offset: number): { host: string; port: number; next: number } | null {
  if (offset + 1 > buf.length) return null;
  const atyp = buf[offset];
  let host: string;
  let p = offset + 1;
  if (atyp === 0x01) {
    if (p + 4 + 2 > buf.length) return null;
    host = `${buf[p]}.${buf[p + 1]}.${buf[p + 2]}.${buf[p + 3]}`;
    p += 4;
  } else if (atyp === 0x04) {
    if (p + 16 + 2 > buf.length) return null;
    const groups: string[] = [];
    for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(p + i * 2).toString(16));
    host = groups.join(':');
    p += 16;
  } else if (atyp === 0x03) {
    if (p + 1 > buf.length) return null;
    const len = buf[p];
    p += 1;
    if (p + len + 2 > buf.length) return null;
    host = buf.subarray(p, p + len).toString('utf8');
    p += len;
  } else {
    return null;
  }
  const port = buf.readUInt16BE(p);
  return { host, port, next: p + 2 };
}

export function socks5Reply(code: number, host = '127.0.0.1', port = 0): Buffer {
  let addr: Buffer;
  if (code !== SOCKS5_REP_SUCCEEDED) addr = Buffer.from([0x01, 0, 0, 0, 0, 0, 0]);
  else addr = encodeSocks5Address(host, port);
  return Buffer.concat([Buffer.from([SOCKS5_VERSION, code, 0x00]), addr]);
}

/** Authenticate + open a CONNECT tunnel through a SOCKS5 proxy. */
export function socks5Connect(upstream: Socks5Upstream, targetHost: string, targetPort: number, timeoutMs = 15_000): Promise<net.Socket> {
  return socks5Handshake<net.Socket>(upstream, timeoutMs, async (send, read, sock) => {
    send(Buffer.concat([
      Buffer.from([SOCKS5_VERSION, SOCKS5_CMD_CONNECT, 0x00]),
      encodeSocks5Address(targetHost, targetPort),
    ]));
    const head = await read(4);
    if (head[1] !== SOCKS5_REP_SUCCEEDED) throw new Error(`SOCKS5 CONNECT rejected (code ${head[1]})`);
    await readAddress(read, head[3]);
    return sock;
  });
}

/** Authenticate + establish a UDP ASSOCIATE relay through a SOCKS5 proxy. */
export function socks5UdpAssociate(upstream: Socks5Upstream, timeoutMs = 15_000): Promise<{
  control: net.Socket;
  relayHost: string;
  relayPort: number;
}> {
  return socks5Handshake(upstream, timeoutMs, async (send, read, sock) => {
    send(Buffer.concat([
      Buffer.from([SOCKS5_VERSION, SOCKS5_CMD_UDP_ASSOCIATE, 0x00]),
      encodeSocks5Address('0.0.0.0', 0),
    ]));
    const head = await read(4);
    if (head[1] !== SOCKS5_REP_SUCCEEDED) throw new Error(`SOCKS5 UDP ASSOCIATE rejected (code ${head[1]})`);
    const addr = await readAddress(read, head[3]);
    const host = !addr.host || addr.host === '0.0.0.0' || addr.host === '0:0:0:0:0:0:0:0'
      ? upstream.host
      : addr.host;
    return { control: sock, relayHost: host, relayPort: addr.port || upstream.port };
  });
}

async function readAddress(
  read: (n: number) => Promise<Buffer>,
  atyp: number,
): Promise<{ host: string; port: number }> {
  if (atyp === 0x01) {
    const b = await read(6);
    return { host: `${b[0]}.${b[1]}.${b[2]}.${b[3]}`, port: b.readUInt16BE(4) };
  }
  if (atyp === 0x04) {
    const b = await read(18);
    const groups: string[] = [];
    for (let i = 0; i < 8; i++) groups.push(b.readUInt16BE(i * 2).toString(16));
    return { host: groups.join(':'), port: b.readUInt16BE(16) };
  }
  if (atyp === 0x03) {
    const len = (await read(1))[0];
    const name = (await read(len)).toString('utf8');
    const port = (await read(2)).readUInt16BE(0);
    return { host: name, port };
  }
  throw new Error(`SOCKS5 unsupported address type ${atyp}`);
}

/**
 * Shared greeting + optional RFC 1929 auth. `finish` performs the command
 * request, and the returned socket is paused with any pipelined bytes
 * unshifted back — a server-first protocol (SMTP, TLS) may speak before the
 * caller pipes it.
 */
async function socks5Handshake<T>(
  upstream: Socks5Upstream,
  timeoutMs: number,
  finish: (
    send: (b: Buffer) => void,
    read: (n: number) => Promise<Buffer>,
    sock: net.Socket,
  ) => Promise<T>,
): Promise<T> {
  const hasAuth = Boolean(upstream.username || upstream.password);
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: upstream.host, port: upstream.port });
    // Cover the TCP connect too: a blackholed remote proxy never emits
    // 'connect' or 'error' before the OS SYN timeout, which would otherwise
    // pin the caller forever (the handshake timeout below starts only after
    // the socket connects).
    const connectTimer = setTimeout(() => {
      s.destroy();
      reject(new Error('SOCKS5 proxy connect timeout'));
    }, timeoutMs);
    const onErr = (err: Error): void => {
      clearTimeout(connectTimer);
      s.removeListener('connect', onConnect);
      reject(err);
    };
    const onConnect = (): void => {
      clearTimeout(connectTimer);
      s.removeListener('error', onErr);
      resolve(s);
    };
    s.once('error', onErr);
    s.once('connect', onConnect);
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    sock.pause();
    const timerRef = setTimeout(() => sock.destroy(new Error('SOCKS5 proxy handshake timeout')), timeoutMs);
    timer = timerRef;
    const reader = new SocketReader(sock, timerRef);
    sock.resume();
    const read = (n: number): Promise<Buffer> => reader.readExact(n);
    const send = (b: Buffer): void => {
      sock.write(b);
    };
    const methods = hasAuth ? Buffer.from([SOCKS5_VERSION, 2, 0x00, 0x02]) : Buffer.from([SOCKS5_VERSION, 1, 0x00]);
    send(methods);
    const greeting = await read(2);
    if (greeting[0] !== SOCKS5_VERSION) throw new Error('SOCKS5 proxy answered a bad version');
    const method = greeting[1];
    if (method === 0xff) throw new Error('SOCKS5 proxy rejected all authentication methods');
    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication but no credentials were configured');
      const user = Buffer.from(upstream.username || '', 'utf8');
      const pass = Buffer.from(upstream.password || '', 'utf8');
      send(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const auth = await read(2);
      if (auth[1] !== 0x00) throw new Error('SOCKS5 proxy authentication failed');
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 proxy selected unsupported auth method ${method}`);
    }
    const result = await finish(send, read, sock);
    const rest = reader.detach();
    // `detach()` drops the reader's error listener; keep a sink so a late
    // ECONNRESET can never turn into an uncaught 'error' before the caller's
    // own handler lands.
    sock.on('error', () => {});
    sock.pause();
    if (rest.length) sock.unshift(rest);
    return result;
  } catch (err) {
    if (timer) clearTimeout(timer);
    sock.destroy();
    throw err;
  }
}

/** Wrap a SOCKS5 UDP relay packet: header + payload. */
export function encodeUdpDatagram(host: string, port: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.alloc(3), encodeSocks5Address(host, port), payload]);
}

/** Decode a SOCKS5 UDP relay packet; null when malformed or fragmented. */
export function decodeUdpDatagram(buf: Buffer): { host: string; port: number; payload: Buffer } | null {
  if (buf.length < 4) return null;
  if (buf[0] !== 0 || buf[1] !== 0) return null;
  if (buf[2] !== 0) return null; // FRAG: fragmentation unsupported
  const addr = readSocks5Address(buf, 3);
  if (!addr) return null;
  return { host: addr.host, port: addr.port, payload: buf.subarray(addr.next) };
}
