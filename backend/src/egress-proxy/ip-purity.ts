/**
 * IP purity lookup for the proxy core panel (ADR-0022).
 *
 * Goes through the core's mixed port so the answer describes the node the
 * operator is actually using, matching the site's own browser call: the
 * internal API answers an unsigned request with an `x-k`/`x-t` challenge and
 * only accepts the HMAC-signed retry on the SAME HTTP/2 session. Each call
 * therefore opens one CONNECT tunnel → TLS (ALPN h2) → single h2 session, probes
 * `/api/info/ip-risk/8.8.8.8` for the egress address, then asks risk, basic and
 * best-effort bot-ratio for that address. Nothing is persisted and no password
 * or proxy URL is ever echoed into an error string.
 */
import crypto from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';

export const IPPURE_API_ORIGIN = 'https://api.123169.xyz';

const IPPURE_TARGET_HOST = 'api.123169.xyz';
const IPPURE_TARGET_PORT = 443;
const IPPURE_TIMEOUT_MS = 12_000;
const IPPURE_PROBE_IP = '8.8.8.8';
const IPPURE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const IPPURE_HEADERS: Record<string, string> = {
  'user-agent': IPPURE_USER_AGENT,
  origin: 'https://ippure.com',
  referer: 'https://ippure.com/',
  accept: '*/*',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

export type IpPurityRiskLevel = 'very-clean' | 'clean' | 'neutral' | 'light-risk' | 'medium-risk' | 'high-risk';

export type IpPurityErrorCode = 'ip-purity-timeout' | 'ip-purity-proxy' | 'ip-purity-upstream';

export class IpPurityError extends Error {
  readonly code: IpPurityErrorCode;

  constructor(code: IpPurityErrorCode, message: string) {
    super(message);
    this.name = 'IpPurityError';
    this.code = code;
  }
}

export interface IpPurityAsnInfo {
  number?: number;
  organization?: string;
  isResidential?: boolean;
  type?: string;
  domain?: string;
  cidr?: string;
  prefix?: number;
  range?: string;
}

export interface IpPurityGeoInfo {
  country?: string;
  countryCode?: string;
  region?: string;
  regionCode?: string;
  city?: string;
  postalCode?: string;
  timeZone?: string;
}

export interface IpPurityTraits {
  isBroadcast: boolean;
  isWarp: boolean;
}

export interface IpPurityBotRatio {
  bot?: number;
  human?: number;
}

export interface IpPurityResult {
  ip: string;
  riskScore: number;
  riskLevel: IpPurityRiskLevel;
  asn?: IpPurityAsnInfo;
  geo?: IpPurityGeoInfo;
  traits: IpPurityTraits;
  botRatio?: IpPurityBotRatio;
  checkedAt: number;
}

export interface IpPurityQueryOptions {
  /** Loopback mixed-port endpoint, e.g. `http://ocr:<derived>@127.0.0.1:7890`. */
  proxyUrl: string;
  timeoutMs?: number;
}

export interface IpPurityBuildInput {
  ip: string;
  riskScore: number;
  basic?: unknown;
  botclass?: unknown;
  checkedAt?: number;
}

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const textField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const numField = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

/** Segment boundaries from ippure.com: first upper bound >= score wins. */
export function riskLevelForScore(score: number): IpPurityRiskLevel {
  if (score <= 15) return 'very-clean';
  if (score <= 25) return 'clean';
  if (score <= 40) return 'neutral';
  if (score <= 50) return 'light-risk';
  if (score <= 70) return 'medium-risk';
  return 'high-risk';
}

function parseAsn(basic: UnknownRecord): IpPurityAsnInfo | undefined {
  const raw = isRecord(basic.asn) ? basic.asn : null;
  if (!raw) return undefined;
  const asn: IpPurityAsnInfo = {};
  const number = numField(raw.number);
  if (number !== undefined) asn.number = number;
  const organization = textField(raw.organization);
  if (organization) asn.organization = organization;
  if (typeof raw.is_residential === 'boolean') asn.isResidential = raw.is_residential;
  const type = textField(raw.type);
  if (type) asn.type = type;
  const domain = textField(raw.domain);
  if (domain) asn.domain = domain;
  const network = isRecord(raw.network) ? raw.network : null;
  if (network) {
    const cidr = textField(network.cidr);
    if (cidr) asn.cidr = cidr;
    const prefix = numField(network.prefix);
    if (prefix !== undefined) asn.prefix = prefix;
    const range = textField(network.range);
    if (range) asn.range = range;
  }
  return Object.keys(asn).length ? asn : undefined;
}

/** Prefer MaxMind, then DB-IP, then IP2Location — the same order the site shows. */
function parseGeo(basic: UnknownRecord): IpPurityGeoInfo | undefined {
  const geo = isRecord(basic.geo) ? basic.geo : null;
  if (!geo) return undefined;
  const raw = [geo.MaxMind, geo['DB-IP'], geo.IP2Location].find(isRecord);
  if (!raw) return undefined;
  const info: IpPurityGeoInfo = {};
  const country = textField(raw.country);
  if (country) info.country = country;
  const countryCode = textField(raw.country_code);
  if (countryCode) info.countryCode = countryCode;
  const region = textField(raw.subdivisions);
  if (region) info.region = region;
  const regionCode = textField(raw.subdivisions_code);
  if (regionCode) info.regionCode = regionCode;
  const city = textField(raw.city);
  if (city) info.city = city;
  const postalCode = textField(raw.postal_code);
  if (postalCode) info.postalCode = postalCode;
  const timeZone = textField(raw.time_zone);
  if (timeZone) info.timeZone = timeZone;
  return Object.keys(info).length ? info : undefined;
}

function parseTraits(basic: UnknownRecord): IpPurityTraits {
  const traits = isRecord(basic.traits) ? basic.traits : {};
  return {
    isBroadcast: traits.is_broadcast === true,
    isWarp: traits.is_warp === true,
  };
}

function parseBotRatio(botclass: unknown): IpPurityBotRatio | undefined {
  if (!isRecord(botclass)) return undefined;
  const bot = numField(botclass.bot);
  const human = numField(botclass.human);
  if (bot === undefined && human === undefined) return undefined;
  return {
    ...(bot !== undefined ? { bot } : {}),
    ...(human !== undefined ? { human } : {}),
  };
}

/** Normalize the three ippure payloads into the console-facing shape. */
export function buildIpPurityResult(input: IpPurityBuildInput): IpPurityResult {
  const basic = isRecord(input.basic) ? input.basic : {};
  const score = Math.min(100, Math.max(0, input.riskScore));
  const asn = parseAsn(basic);
  const geo = parseGeo(basic);
  const botRatio = parseBotRatio(input.botclass);
  return {
    ip: input.ip,
    riskScore: score,
    riskLevel: riskLevelForScore(score),
    ...(asn ? { asn } : {}),
    ...(geo ? { geo } : {}),
    traits: parseTraits(basic),
    ...(botRatio ? { botRatio } : {}),
    checkedAt: input.checkedAt ?? Date.now(),
  };
}

type QueryOverride = (opts: IpPurityQueryOptions) => Promise<IpPurityResult>;

let queryOverride: QueryOverride | undefined;

/** Test seam — route tests exercise error mapping without touching the network. */
export function setIpPurityQueryForTests(impl?: QueryOverride): void {
  queryOverride = impl;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return textField(value[0]);
  return textField(value);
}

function connectViaProxy(proxyUrl: string, targetHost: string, targetPort: number): Promise<net.Socket> {
  let proxy: URL;
  try {
    proxy = new URL(proxyUrl);
  } catch {
    return Promise.reject(new IpPurityError('ip-purity-proxy', 'invalid proxy URL'));
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    return Promise.reject(new IpPurityError('ip-purity-proxy', 'unsupported proxy protocol'));
  }
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  if (!proxyHost || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    return Promise.reject(new IpPurityError('ip-purity-proxy', 'invalid proxy address'));
  }
  const authHeader = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined;
  return new Promise((resolve, reject) => {
    const socket = proxy.protocol === 'https:'
      ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
      : net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    let buffer = '';
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new IpPurityError('ip-purity-proxy', message));
    };
    const sendConnect = () => {
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        ...(authHeader ? [`Proxy-Authorization: ${authHeader}`] : []),
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    };
    const onError = (err: Error) => fail(`proxy connection failed: ${err.message}`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      if (settled) return;
      settled = true;
      cleanup();
      const head = buffer.slice(0, end);
      const rest = buffer.slice(end + 4);
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        socket.destroy();
        reject(new IpPurityError('ip-purity-proxy', `proxy rejected CONNECT: ${head.split('\r\n')[0] || 'no status'}`));
        return;
      }
      if (rest.length) socket.unshift(Buffer.from(rest, 'latin1'));
      socket.pause();
      resolve(socket);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.once(proxy.protocol === 'https:' ? 'secureConnect' : 'connect', sendConnect);
  });
}

function wrapTls(socket: net.Socket): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: IPPURE_TARGET_HOST,
      ALPNProtocols: ['h2'],
    });
    let settled = false;
    const cleanup = () => {
      secure.removeListener('secureConnect', onSecure);
      secure.removeListener('error', onError);
    };
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      secure.on('error', () => {});
      resolve(secure);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      secure.destroy();
      reject(new IpPurityError('ip-purity-upstream', `TLS handshake failed: ${err.message}`));
    };
    secure.once('secureConnect', onSecure);
    secure.once('error', onError);
  });
}

function openH2Session(secure: tls.TLSSocket): Promise<http2.ClientHttp2Session> {
  if (secure.alpnProtocol !== 'h2') {
    secure.destroy();
    return Promise.reject(new IpPurityError('ip-purity-upstream', 'upstream did not negotiate HTTP/2'));
  }
  return new Promise((resolve, reject) => {
    const session = http2.connect(IPPURE_API_ORIGIN, { createConnection: () => secure });
    let settled = false;
    const cleanup = () => {
      session.removeListener('connect', onConnect);
      session.removeListener('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      session.on('error', () => {});
      resolve(session);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      session.destroy();
      reject(new IpPurityError('ip-purity-upstream', `HTTP/2 session failed: ${err.message}`));
    };
    session.once('connect', onConnect);
    session.once('error', onError);
  });
}

interface H2Response {
  status: number;
  headers: http2.IncomingHttpHeaders;
  json: unknown;
}

function h2GetJson(
  session: http2.ClientHttp2Session,
  path: string,
  extraHeaders: Record<string, string> = {},
): Promise<H2Response> {
  return new Promise((resolve, reject) => {
    let status = 0;
    let headers: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    let req: http2.ClientHttp2Stream;
    try {
      req = session.request({
        ':method': 'GET',
        ':path': path,
        ':scheme': 'https',
        ':authority': IPPURE_TARGET_HOST,
        ...IPPURE_HEADERS,
        ...extraHeaders,
      });
    } catch (err) {
      reject(new IpPurityError('ip-purity-upstream', `request failed: ${(err as Error).message}`));
      return;
    }
    req.on('response', (h) => {
      status = Number(h[':status'] ?? 0);
      headers = h;
    });
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      finish(() => {
        if (status < 200 || status >= 300) {
          reject(new IpPurityError('ip-purity-upstream', `upstream answered HTTP ${status}`));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          reject(new IpPurityError('ip-purity-upstream', 'upstream answered malformed JSON'));
          return;
        }
        resolve({ status, headers, json: parsed });
      });
    });
    req.on('error', (err) => {
      finish(() => reject(new IpPurityError('ip-purity-upstream', `request failed: ${err.message}`)));
    });
    req.end();
  });
}

/**
 * One ippure API call: unsigned challenge, then signed retry on the same h2
 * session. The key is bound to the connection, so a second session would fail.
 */
async function ippureGet(session: http2.ClientHttp2Session, path: string): Promise<UnknownRecord> {
  const first = await h2GetJson(session, path);
  if (isRecord(first.json) && first.json.ok === true) return first.json;
  const key = headerValue(first.headers['x-k']);
  const timestamp = headerValue(first.headers['x-t']);
  if (!key || !timestamp) {
    throw new IpPurityError('ip-purity-upstream', 'upstream challenge missing');
  }
  const fullUrl = `${IPPURE_API_ORIGIN}${path}`;
  const signature = crypto
    .createHmac('sha256', key)
    .update(['GET', fullUrl, '', timestamp].join('-'))
    .digest('hex');
  const signed = await h2GetJson(session, path, {
    'x-k': key,
    'x-t': `${timestamp}-${signature}`,
  });
  if (!isRecord(signed.json) || signed.json.ok !== true) {
    throw new IpPurityError('ip-purity-upstream', 'upstream rejected the signed request');
  }
  return signed.json;
}

async function queryViaNetwork(opts: IpPurityQueryOptions): Promise<IpPurityResult> {
  const timeoutMs = opts.timeoutMs ?? IPPURE_TIMEOUT_MS;
  let raw: net.Socket | undefined;
  let secure: tls.TLSSocket | undefined;
  let session: http2.ClientHttp2Session | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new IpPurityError('ip-purity-timeout', 'IP purity lookup timed out'));
    }, timeoutMs);
  });
  const run = async (): Promise<IpPurityResult> => {
    raw = await connectViaProxy(opts.proxyUrl, IPPURE_TARGET_HOST, IPPURE_TARGET_PORT);
    secure = await wrapTls(raw);
    session = await openH2Session(secure);
    const probe = await ippureGet(session, `/api/info/ip-risk/${IPPURE_PROBE_IP}`);
    const ip = textField(probe.my_ip);
    if (!ip || !net.isIP(ip)) {
      throw new IpPurityError('ip-purity-upstream', 'upstream did not report an egress IP');
    }
    const target = encodeURIComponent(ip);
    const riskBody = await ippureGet(session, `/api/info/ip-risk/${target}`);
    const riskData = isRecord(riskBody.data) ? riskBody.data : null;
    const score = riskData ? numField(riskData.risk_score) : undefined;
    if (score === undefined) {
      throw new IpPurityError('ip-purity-upstream', 'upstream risk response missing score');
    }
    const basicBody = await ippureGet(session, `/api/info/ip-basic/${target}`);
    if (!isRecord(basicBody.data)) {
      throw new IpPurityError('ip-purity-upstream', 'upstream basic response missing data');
    }
    let botclass: unknown;
    const basic = basicBody.data;
    const asnRaw = isRecord(basic.asn) ? basic.asn : null;
    const asnNumber = asnRaw ? numField(asnRaw.number) : undefined;
    if (asnNumber !== undefined) {
      try {
        const botBody = await ippureGet(session, `/api/info/asn/botclass/${asnNumber}`);
        botclass = botBody.data;
      } catch (err) {
        if (err instanceof IpPurityError && err.code === 'ip-purity-timeout') throw err;
      }
    }
    return buildIpPurityResult({ ip, riskScore: score, basic, botclass });
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      session?.destroy();
    } catch {}
    try {
      secure?.destroy();
    } catch {}
    try {
      raw?.destroy();
    } catch {}
  }
}

/** Query ippure.com through the proxy url and normalize the result. */
export async function queryIpPurity(opts: IpPurityQueryOptions): Promise<IpPurityResult> {
  if (queryOverride) return queryOverride(opts);
  return queryViaNetwork(opts);
}
