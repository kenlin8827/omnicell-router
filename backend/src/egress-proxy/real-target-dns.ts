import net from 'node:net';
import dgram from 'node:dgram';
import tls from 'node:tls';
import { lookup as dnsLookup } from 'node:dns/promises';
import { directFetch } from '../utils/proxy.js';
import { DEFAULT_MIHOMO_DNS_NAMESERVERS } from '../config/defaults.js';

/**
 * Resolve a hostname's real target addresses without the proxy core's fake-ip
 * layer: TUN mode answers local applications with 198.18.0.0/16 (fc00::/18),
 * so those are first-layer placeholders rather than the final destination. This
 * queries the configured upstream resolvers directly through the same transport
 * family (DoH / DoUDP / DoTCP / DoT / system) and drops any fake-ip answer.
 */

const FAKE_IPV4_FIRST_OCTETS = [198, 18];

function parseIpv6Groups(raw: string): number[] | null {
  let text = raw.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const out: number[] = [];
    for (const part of side.split(':')) {
      if (!part || !/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (!right) return null;
  if (left.length + right.length >= 8) return null;
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

export function isFakeIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((part) => Number(part));
    return parts[0] === FAKE_IPV4_FIRST_OCTETS[0] && parts[1] === FAKE_IPV4_FIRST_OCTETS[1];
  }
  if (net.isIPv6(ip)) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return false;
    // mihomo's fake-ip-range6 is fc00::/18: fc 00 + the top two bits of the
    // third byte zero, i.e. the second 16-bit group is in 0000..3fff.
    return groups[0] === 0xfc00 && groups[1] <= 0x3fff;
  }
  return false;
}

const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;

function encodeDnsQuery(id: number, host: string, qtype: number): Buffer {
  const labels = host.replace(/\.$/, '').split('.').filter(Boolean);
  const parts: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // recursion desired
  header.writeUInt16BE(1, 4); // one question
  parts.push(header);
  for (const label of labels) {
    const bytes = Buffer.from(label, 'ascii');
    if (bytes.length > 63) throw new Error('dns label too long');
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  const tail = Buffer.alloc(5);
  tail.writeUInt8(0, 0);
  tail.writeUInt16BE(qtype, 1);
  tail.writeUInt16BE(1, 3); // IN
  parts.push(tail);
  return Buffer.concat(parts);
}

function skipDnsName(buf: Buffer, offset: number): number | null {
  let pos = offset;
  for (let guard = 0; guard < 128; guard++) {
    if (pos >= buf.length) return null;
    const len = buf[pos];
    if (len === 0) return pos + 1;
    if ((len & 0xc0) === 0xc0) return pos + 2 < buf.length ? pos + 2 : null;
    if (len > 63) return null;
    pos += 1 + len;
  }
  return null;
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  }
  return groups.join(':');
}

interface DecodedDnsAnswer {
  type: number;
  data: string;
}

function decodeDnsResponse(buf: Buffer, expectedId: number): { rcode: number; answers: DecodedDnsAnswer[] } | null {
  if (buf.length < 12) return null;
  if (buf.readUInt16BE(0) !== expectedId) return null;
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x0f;
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qdcount; i++) {
    const next = skipDnsName(buf, off);
    if (next === null) return null;
    off = next + 4;
    if (off > buf.length) return null;
  }
  const answers: DecodedDnsAnswer[] = [];
  for (let i = 0; i < ancount; i++) {
    const next = skipDnsName(buf, off);
    if (next === null) return null;
    off = next;
    if (off + 10 > buf.length) return null;
    const type = buf.readUInt16BE(off);
    const rdlen = buf.readUInt16BE(off + 8);
    const dataStart = off + 10;
    const dataEnd = dataStart + rdlen;
    if (dataEnd > buf.length) return null;
    if (type === DNS_TYPE_A && rdlen === 4) {
      answers.push({ type, data: `${buf[dataStart]}.${buf[dataStart + 1]}.${buf[dataStart + 2]}.${buf[dataStart + 3]}` });
    } else if (type === DNS_TYPE_AAAA && rdlen === 16) {
      answers.push({ type, data: formatIpv6(buf.subarray(dataStart, dataEnd)) });
    }
    off = dataEnd;
  }
  return { rcode, answers };
}

type ParsedServer =
  | { kind: 'system' }
  | { kind: 'doh'; url: string; host: string }
  | { kind: 'udp' | 'tcp' | 'tls'; host: string; port: number };

function parseDnsServer(raw: string): ParsedServer | null {
  if (raw === 'system') return { kind: 'system' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const ip = raw.replace(/^\[|\]$/g, '');
    return net.isIP(ip) ? { kind: 'udp', host: ip, port: 53 } : null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'https:') return { kind: 'doh', url: raw, host };
  if (url.protocol === 'udp:' || url.protocol === 'tcp:' || url.protocol === 'tls:') {
    const port = url.port ? Number(url.port) : url.protocol === 'tls:' ? 853 : 53;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { kind: url.protocol.slice(0, -1) as 'udp' | 'tcp' | 'tls', host, port };
  }
  return null;
}

function queryUdp(host: string, port: number, query: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const finish = (err: Error | null, data?: Buffer): void => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      if (err) reject(err);
      else resolve(data as Buffer);
    };
    const timer = setTimeout(() => finish(new Error('dns-timeout')), timeoutMs);
    socket.once('error', (err) => finish(err));
    socket.once('message', (msg) => finish(null, Buffer.from(msg)));
    socket.send(query, port, host, (err) => {
      if (err) finish(err);
    });
  });
}

function queryStream(socket: net.Socket, query: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let expected: number | null = null;
    const finish = (err: Error | null, data?: Buffer): void => {
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(data as Buffer);
    };
    const timer = setTimeout(() => finish(new Error('dns-timeout')), timeoutMs);
    socket.once('error', (err) => finish(err));
    socket.once('close', () => {
      if (expected === null || received < expected + 2) finish(new Error('dns-closed'));
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      const all = Buffer.concat(chunks);
      if (expected === null && all.length >= 2) expected = all.readUInt16BE(0);
      if (expected !== null && all.length >= expected + 2) {
        finish(null, all.subarray(2, 2 + expected));
      }
    });
    const framed = Buffer.alloc(query.length + 2);
    framed.writeUInt16BE(query.length, 0);
    query.copy(framed, 2);
    socket.write(framed);
  });
}

function queryTcp(host: string, port: number, query: Buffer, timeoutMs: number, secure: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket: net.Socket = secure
      ? tls.connect({
          host,
          port,
          servername: net.isIP(host) ? undefined : host,
          rejectUnauthorized: true,
        })
      : net.connect({ host, port });
    const onConnect = (): void => {
      queryStream(socket, query, timeoutMs).then(resolve, reject);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('dns-timeout'));
    }, timeoutMs);
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      onConnect();
    });
  });
}

export interface RealTargetDnsOptions {
  nameservers?: string[];
  /** Optional proxied fetch for DoH queries (via the core's mixed port). */
  fetchImpl?: typeof fetch;
  lookupImpl?: typeof dnsLookup;
  timeoutMs?: number;
}

async function queryServer(
  server: ParsedServer,
  host: string,
  qtype: number,
  opts: RealTargetDnsOptions,
): Promise<string[]> {
  if (server.kind === 'system') {
    const lookup = opts.lookupImpl ?? dnsLookup;
    const list = await lookup(host, { all: true, verbatim: true });
    const familyMatches = qtype === DNS_TYPE_A ? net.isIPv4 : net.isIPv6;
    return list.map((entry) => entry.address).filter((address) => familyMatches(address));
  }
  const id = Math.floor(Math.random() * 0xffff);
  const query = encodeDnsQuery(id, host, qtype);
  const timeoutMs = opts.timeoutMs ?? 1500;
  let response: Buffer;
  if (server.kind === 'doh') {
    const fetchImpl = opts.fetchImpl ?? directFetch;
    const res = await fetchImpl(server.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/dns-message',
        Accept: 'application/dns-message',
      },
      body: new Uint8Array(query),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    response = Buffer.from(await res.arrayBuffer());
  } else if (server.kind === 'udp') {
    response = await queryUdp(server.host, server.port, query, timeoutMs);
  } else {
    response = await queryTcp(server.host, server.port, query, timeoutMs, server.kind === 'tls');
  }
  const decoded = decodeDnsResponse(response, id);
  if (!decoded || decoded.rcode !== 0) return [];
  return decoded.answers
    .filter((answer) => answer.type === qtype && net.isIP(answer.data) !== 0)
    .map((answer) => answer.data);
}

/**
 * Resolve `host` through the configured upstream resolvers, returning only real
 * (non-fake-ip) addresses. A + AAAA prefer A like the core resolver; each server
 * query is bounded by `timeoutMs`.
 */
export async function resolveRealTargetIps(host: string, opts: RealTargetDnsOptions = {}): Promise<string[]> {
  const nameservers = opts.nameservers?.length ? opts.nameservers : DEFAULT_MIHOMO_DNS_NAMESERVERS;
  const servers = nameservers.map(parseDnsServer).filter((server): server is ParsedServer => server !== null);
  if (servers.length === 0) return [];
  const queryType = async (qtype: number): Promise<string[]> => {
    const results = await Promise.all(
      servers.map((server) => queryServer(server, host, qtype, opts).catch(() => [] as string[])),
    );
    for (const result of results) {
      const real = [...new Set(result.filter((ip) => net.isIP(ip) !== 0 && !isFakeIp(ip)))];
      if (real.length > 0) return real;
    }
    return [];
  };
  const v4 = await queryType(DNS_TYPE_A);
  if (v4.length > 0) return v4;
  return queryType(DNS_TYPE_AAAA);
}
