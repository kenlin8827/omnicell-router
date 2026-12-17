/**
 * GitHub source selection for anonymous public reads (ADR-0048).
 *
 * ONE vocabulary for every GitHub consumer:
 *
 * - `githubSourcesFor(url, egressKey)` expands the operator's mirror templates
 *   around a URL the classifier recognises. The origin is ALWAYS the final
 *   source; a mirror is optional.
 * - `githubFetch` wraps a transport: small reads (release lookups, update
 *   checks, metadata) fail over source by source, preferring the fastest
 *   healthy mirror. A 404/401/410 belongs to the RESOURCE and demotes nothing;
 *   a 403/408/429 or a transport failure demotes the SOURCE for a short window.
 * - `gitEnvFor` is the clone-side equivalent. A prefix mirror becomes
 *   `url.<mirror><origin>/.insteadOf=https://github.com/`, so git appends the
 *   full origin URL; an authenticated clone never touches a mirror.
 *
 * The safety line is enforced here, not by callers: only GET/HEAD without an
 * `Authorization`/`Cookie`/`Proxy-Authorization` header is mirror-eligible, and
 * only `api.github.com`, `raw.githubusercontent.com`,
 * `github.com/<owner>/<repo>/raw/*`, release assets, repository source
 * archives, release pages and clone URLs are classified. A redirect target is
 * never reclassified.
 */
import {
  GITHUB_CLONE_CAPABILITY_STALE_MS,
  GITHUB_CLONE_CAPABILITY_TTL_MS,
  GITHUB_CLONE_PROBE_TIMEOUT_MS,
  GITHUB_MIRRORS_MAX,
  GITHUB_RATE_LIMIT_DEMOTE_MS,
  GITHUB_TRANSPORT_DEMOTE_MS,
} from '../config/defaults.js';
import type { GitHubConfig } from '../config/types.js';
import { resolveEgress, type EgressVerdict, type PluginEgressMode } from './proxy.js';

const GITHUB_ORIGIN = 'https://github.com';
const PROBE_URL = `${GITHUB_ORIGIN}/octocat/Hello-World`;
const GITHUB_USER_AGENT = 'omnicellrouter-harness';
/** A small mirror read's FIRST BYTE is bounded; the caller owns the body deadline. */
const MIRROR_REQUEST_TIMEOUT_MS = 8_000;
let mirrorFirstByteTimeoutMs = MIRROR_REQUEST_TIMEOUT_MS;

export type GitHubUrlClass = 'api' | 'raw' | 'asset' | 'git' | 'page' | 'archive';
export type GitHubFailureDisposition = 'transport' | 'rate' | 'resource' | 'content';

/** A GitHub read with a content-aware fallback to the origin. */
export interface GitHubTransport {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /**
   * Read a small response through the policy, then judge its content. A null
   * verdict on a mirror answer demotes that (egress, kind, mirror) and retries
   * the origin; a null verdict on the origin is final. The wrapper never parses
   * a body itself, so callers keep their own schema and their own signal.
   */
  read<R>(
    url: string,
    init: RequestInit | undefined,
    accept: (res: Response) => Promise<R | null>,
  ): Promise<R | null>;
}

export interface ParsedGitHubMirrors {
  mirrors: string[];
  rejected: string[];
}

/** `https://host/` prefix or `https://host/{url}` template, nothing else. */
export function expandGitHubMirror(mirror: string, url: string): string {
  if (mirror.includes('{url}')) return mirror.replace('{url}', url);
  return mirror.endsWith('/') ? `${mirror}${url}` : `${mirror}/${url}`;
}

/**
 * Normalize and validate the operator's list. Invalid entries are returned
 * alongside the valid ones so the save path can answer 400 while the boot path
 * can warn and keep loading.
 */
export function parseGitHubMirrors(raw: unknown): ParsedGitHubMirrors {
  const values: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) if (typeof entry === 'string') values.push(entry);
  } else if (typeof raw === 'string') {
    values.push(...raw.split(/\r?\n|,/));
  }
  const mirrors: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const input of values) {
    let value = input.trim();
    if (!value) continue;
    if (mirrors.length + rejected.length >= GITHUB_MIRRORS_MAX * 4) {
      // A wall of junk must not turn a config read into unbounded work.
      break;
    }
    if ((value.match(/\{url\}/g) ?? []).length > 1) {
      rejected.push(value);
      continue;
    }
    if (!value.includes('{url}') && !value.endsWith('/')) value = `${value}/`;
    if (value === `${GITHUB_ORIGIN}/`) {
      // The bare origin is already the final fallback; accepting it as a mirror
      // would nest `https://github.com/<full url>` in front of every read.
      continue;
    }
    const expanded = expandGitHubMirror(value, PROBE_URL);
    let parsed: URL;
    try {
      parsed = new URL(expanded);
    } catch {
      rejected.push(value);
      continue;
    }
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      rejected.push(value);
      continue;
    }
    if (seen.has(value)) continue;
    if (mirrors.length >= GITHUB_MIRRORS_MAX) {
      rejected.push(value);
      continue;
    }
    seen.add(value);
    mirrors.push(value);
  }
  return { mirrors, rejected };
}

/** The runtime snapshot: the operator's list, or none after a malformed save. */
let activeMirrors: string[] = [];

export function configureGitHubMirrors(raw: unknown): ParsedGitHubMirrors {
  const parsed = parseGitHubMirrors(raw);
  activeMirrors = parsed.mirrors;
  health.clear();
  // A replaced list invalidates per-mirror clone verdicts: a mirror re-added
  // after an outage must be probed again, not served from an old refusal.
  cloneCapability.clear();
  return parsed;
}

/** Config sanitizer: invalid entries are dropped, never fatal on a read path. */
export function sanitizeGitHubConfig(raw: unknown): GitHubConfig {
  return { mirrors: parseGitHubMirrors((raw as GitHubConfig | undefined)?.mirrors).mirrors };
}

/** Tiny public files the probe exercises — one per mirror-eligible transport
 *  shape the gateway actually reads: a raw file, an API lookup, a repo source
 *  archive (github.com) and an anonymous git smart-HTTP advertisement. A mirror
 *  that answers only one of them is NOT usable for the gateway and is reported
 *  as a failure, so a partial proxy like an API-blocking mirror cannot pass. */
const GITHUB_MIRROR_PROBE_TARGETS: ReadonlyArray<{
  kind: GithubMirrorCheckKind;
  url: string;
  /** null = accepted; otherwise a short failure reason. */
  accept: (res: Response) => Promise<string | null>;
}> = [
  {
    kind: 'raw',
    url: 'https://raw.githubusercontent.com/octocat/Hello-World/master/README',
    accept: async res => {
      const contentType = res.headers.get('content-type') ?? '';
      const text = await res.text();
      if (/text\/html/i.test(contentType) || /<html/i.test(text) || !text.includes('Hello World')) {
        return 'unexpected content';
      }
      return null;
    },
  },
  {
    kind: 'api',
    url: 'https://api.github.com/repos/octocat/Hello-World',
    accept: async res => {
      const text = await res.text();
      if (/text\/html/i.test(text) || !text.trimStart().startsWith('{')) return 'unexpected content';
      try {
        const body = JSON.parse(text) as { full_name?: unknown };
        return body.full_name === 'octocat/Hello-World' ? null : 'unexpected content';
      } catch {
        return 'unexpected content';
      }
    },
  },
  {
    kind: 'archive',
    url: 'https://github.com/octocat/Hello-World/archive/refs/heads/master.tar.gz',
    accept: async res => {
      // The tarball is binary; a 200 HTML block page must fail. Gzip magic
      // bytes are enough to tell a real archive from an interstitial.
      const head = new Uint8Array(await res.arrayBuffer()).subarray(0, 2);
      if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) return 'unexpected content';
      return null;
    },
  },
  {
    kind: 'git',
    url: 'https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack',
    accept: async res => {
      const text = await res.text();
      return text.includes('# service=git-upload-pack') ? null : 'unexpected content';
    },
  },
];

export type GithubMirrorCheckKind = 'raw' | 'api' | 'archive' | 'git';

export interface GithubMirrorCheckResult {
  kind: GithubMirrorCheckKind;
  ok: boolean;
  ms: number;
  code?: number;
  error?: string;
}

export interface GithubMirrorProbeResult {
  ok: boolean;
  ms: number;
  code?: number;
  error?: string;
  checks: GithubMirrorCheckResult[];
}

/**
 * Probe ONE mirror prefix/template on every transport shape the gateway uses
 * (raw file, API, source archive, anonymous git smart HTTP) for the console's
 * test button (ADR-0048). All four run in parallel and ALL must pass: a mirror
 * that serves raw but 404s the API is unusable for release lookups and must
 * not show up as healthy. Measurement only: no config change, no health
 * demotion, no failover — the caller supplies the fetch bound to the egress
 * path its GitHub reads use. Returns null when the input is not a valid mirror.
 */
export async function probeGithubMirror(
  raw: string,
  fetchImpl: typeof fetch,
  timeoutMs = 6_000,
): Promise<GithubMirrorProbeResult | null> {
  const parsed = parseGitHubMirrors([raw]);
  const mirror = parsed.mirrors[0];
  if (!mirror || parsed.rejected.length > 0) return null;
  const started = Date.now();
  const checks = await Promise.all(
    GITHUB_MIRROR_PROBE_TARGETS.map(async target => {
      const url = expandGitHubMirror(mirror, target.url);
      const checkStarted = Date.now();
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: { 'User-Agent': 'omnicell-router' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const ms = Date.now() - checkStarted;
        if (!res.ok) {
          // Drain/cancel the body so the connection can be reused/closed.
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          return { kind: target.kind, ok: false, ms, code: res.status, error: `HTTP ${res.status}` };
        }
        const rejection = await target.accept(res);
        if (rejection) return { kind: target.kind, ok: false, ms, code: res.status, error: rejection };
        return { kind: target.kind, ok: true, ms, code: res.status };
      } catch (err) {
        return {
          kind: target.kind,
          ok: false,
          ms: Date.now() - checkStarted,
          error: err instanceof Error ? err.message : 'probe failed',
        };
      }
    }),
  );
  const failed = checks.filter(c => !c.ok);
  const ms = Date.now() - started;
  if (failed.length === 0) return { ok: true, ms, code: 200, checks };
  return {
    ok: false,
    ms,
    code: failed[0]!.code,
    error: failed.map(c => `${c.kind}: ${c.error ?? 'failed'}`).join('; '),
    checks,
  };
}

/** True for the anonymous resource shapes a mirror may serve. */
export function classifyGitHubUrl(url: string): GitHubUrlClass | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === 'api.github.com') return 'api';
  if (host === 'raw.githubusercontent.com') return 'raw';
  if (host !== 'github.com') return undefined;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length >= 5 && parts[2] === 'releases' && parts[3] === 'download') return 'asset';
  if (parts.length >= 4 && parts[2] === 'raw') return 'raw';
  if (parts.length >= 4 && parts[2] === 'archive') return 'archive';
  if (parts.length >= 3 && parts[2] === 'releases') return 'page';
  if (parts.length === 2 && parts[1]!.toLowerCase().endsWith('.git')) return 'git';
  return undefined;
}

interface SourceHealth {
  /** Last successful time-to-first-byte, used only for ordering. */
  ttfbMs?: number;
  demotedUntil?: number;
  at: number;
}

const health = new Map<string, SourceHealth>();

function healthKey(egressKey: string, kind: GitHubUrlClass, source: string): string {
  return `${egressKey}\u0000${kind}\u0000${source}`;
}

export function noteGitHubSourceSuccess(
  egressKey: string,
  kind: GitHubUrlClass,
  source: string,
  ttfbMs: number,
): void {
  health.set(healthKey(egressKey, kind, source), { ttfbMs, at: Date.now() });
}

export function noteGitHubSourceFailure(
  egressKey: string,
  kind: GitHubUrlClass,
  source: string,
  disposition: GitHubFailureDisposition,
  ttfbMs?: number,
): void {
  const key = healthKey(egressKey, kind, source);
  const previous = health.get(key);
  const sample = ttfbMs ?? previous?.ttfbMs;
  if (disposition === 'resource') {
    // The mirror answered; the resource did not exist. Record the observed TTFB
    // so a mirror that 404s one asset is never mistaken for an untested one,
    // but demote nothing: another URL may be present.
    health.set(key, {
      ...(sample !== undefined ? { ttfbMs: sample } : {}),
      at: Date.now(),
    });
    return;
  }
  const duration = disposition === 'rate' ? GITHUB_RATE_LIMIT_DEMOTE_MS : GITHUB_TRANSPORT_DEMOTE_MS;
  health.set(key, {
    ...(sample !== undefined ? { ttfbMs: sample } : {}),
    demotedUntil: Date.now() + duration,
    at: Date.now(),
  });
}

function isHealthy(egressKey: string, kind: GitHubUrlClass, source: string): boolean {
  const entry = health.get(healthKey(egressKey, kind, source));
  return !entry?.demotedUntil || entry.demotedUntil <= Date.now();
}

function ttfbFor(egressKey: string, kind: GitHubUrlClass, source: string): number | undefined {
  return health.get(healthKey(egressKey, kind, source))?.ttfbMs;
}

/**
 * Ordered candidates for one URL: untested mirrors first in operator order
 * (one passive sample each), then tested mirrors by measured TTFB, then the
 * origin. A demoted mirror is skipped, never retried inside the same
 * operation; the origin is never skipped.
 */
export function githubSourcesFor(url: string, egressKey: string, kind = classifyGitHubUrl(url)): string[] {
  if (!kind) return [url];
  const candidates = activeMirrors
    .map((mirror, index) => ({ source: expandGitHubMirror(mirror, url), identity: mirror, index }))
    .filter(({ source, identity }) => source !== url && isHealthy(egressKey, kind, identity))
    .sort((a, b) => {
      const aTtfb = ttfbFor(egressKey, kind, a.identity);
      const bTtfb = ttfbFor(egressKey, kind, b.identity);
      if (aTtfb === undefined || bTtfb === undefined) {
        if (aTtfb === bTtfb) return a.index - b.index;
        return aTtfb === undefined ? -1 : 1;
      }
      return aTtfb - bTtfb || a.index - b.index;
    })
    .map(({ source }) => source);
  return [...candidates, url];
}

/** Test seam: shorten or restore the mirror FIRST-BYTE deadline. */
export function setGitHubMirrorTimeoutForTests(ms?: number): void {
  mirrorFirstByteTimeoutMs = ms ?? MIRROR_REQUEST_TIMEOUT_MS;
}

/**
 * The health-cache identity of one expanded source: the operator's mirror entry
 * (so speed learned on one URL orders every later URL), or the origin URL.
 */
export function githubSourceIdentity(source: string, original: string): string {
  if (source === original) return original;
  return activeMirrors.find((mirror) => expandGitHubMirror(mirror, original) === source) ?? source;
}

/** The health-cache key for a resolved egress verdict. */
function egressKeyFor(verdict: EgressVerdict): string {
  if (verdict.mode === 'proxy') return `proxy:${verdict.origin}`;
  return verdict.wantsProxy ? 'refused' : 'direct';
}

/** The health-cache key for one target, resolved through the same proxy policy. */
export function proxyKeyFor(
  url: string,
  match?: { provider?: string; model?: string },
  egress?: PluginEgressMode,
): string {
  return egressKeyFor(resolveEgress(url, match, egress));
}

function requestMethod(input: string | URL | Request, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (input instanceof Request) return input.method.toUpperCase();
  return 'GET';
}

function requestHeaders(input: string | URL | Request, init?: RequestInit): Headers {
  if (init?.headers) return new Headers(init.headers);
  if (input instanceof Request) return new Headers(input.headers);
  return new Headers();
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

function mirrorEligible(
  input: string | URL | Request,
  init: RequestInit | undefined,
  kind: GitHubUrlClass | undefined,
): boolean {
  if (!kind) return false;
  const method = requestMethod(input, init);
  if (method !== 'GET' && method !== 'HEAD') return false;
  const headers = requestHeaders(input, init);
  return !(
    headers.has('authorization') ||
    headers.has('cookie') ||
    headers.has('proxy-authorization') ||
    headers.has('github-token')
  );
}

function failureDisposition(status: number): GitHubFailureDisposition {
  if (status === 403 || status === 408 || status === 429) return 'rate';
  if (status >= 500) return 'transport';
  return 'resource';
}

/** A mirror's 2xx HTML answer to an API URL cannot be GitHub's JSON. */
function isUnusableApiResponse(response: Response): boolean {
  if (response.status < 200 || response.status >= 300) return false;
  return (response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
}

const responseSource = new WeakMap<Response, string>();

/** The source URL that produced this response (absent for an ineligible call). */
function githubSourceOf(response: Response): string | undefined {
  return responseSource.get(response);
}

/**
 * Wrap a transport so anonymous GitHub GET/HEAD calls fail over through the
 * configured mirrors. Callers pass the transport ALREADY bound to their egress
 * (`localTransport()`, `proxiedFetch`, …); this wrapper never re-resolves it.
 *
 * The mirror deadline covers response HEADERS only. A body that is still
 * useful after an 8 s first byte (a 60 s tarball read, for example) is bounded
 * by the caller's own signal, not by the mirror selection timeout.
 */
export function githubFetch(fetchImpl: typeof fetch, egressKey: string): GitHubTransport {
  const transport = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const original = urlOf(input);
    const kind = classifyGitHubUrl(original);
    if (!mirrorEligible(input, init, kind) || !kind) return fetchImpl(input, init);

    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const sources = githubSourcesFor(original, egressKey, kind);
    for (const source of sources) {
      const isOrigin = source === original;
      const identity = isOrigin ? source : githubSourceIdentity(source, original);
      const started = Date.now();
      if (isOrigin) {
        const response = await fetchImpl(
          input instanceof Request ? new Request(source, input) : source,
          init,
        );
        responseSource.set(response, source);
        return response;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), mirrorFirstByteTimeoutMs);
      (timeout as unknown as { unref?: () => void }).unref?.();
      const mirrorSignal = requestSignal
        ? AbortSignal.any([requestSignal, controller.signal])
        : controller.signal;
      try {
        const response = await fetchImpl(
          input instanceof Request ? new Request(source, input) : source,
          { ...init, signal: mirrorSignal },
        );
        if (response.status >= 200 && response.status < 400) {
          if (kind === 'api' && isUnusableApiResponse(response)) {
            await response.body?.cancel().catch(() => undefined);
            noteGitHubSourceFailure(egressKey, kind, identity, 'content');
            continue;
          }
          noteGitHubSourceSuccess(egressKey, kind, identity, Date.now() - started);
          responseSource.set(response, source);
          return response;
        }
        await response.body?.cancel().catch(() => undefined);
        noteGitHubSourceFailure(
          egressKey,
          kind,
          identity,
          failureDisposition(response.status),
          Date.now() - started,
        );
        // A mirror's 404/401/410 says nothing about the next mirror; fall
        // through. The ORIGIN is last and its answer is authoritative.
      } catch (error) {
        if (requestSignal?.aborted) throw error;
        noteGitHubSourceFailure(egressKey, kind, identity, 'transport');
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new Error('github sources exhausted');
  }) as GitHubTransport;

  transport.read = async <R>(
    url: string,
    init: RequestInit | undefined,
    accept: (res: Response) => Promise<R | null>,
  ): Promise<R | null> => {
    const response = await transport(url, init);
    let value: R | null;
    try {
      value = await accept(response);
    } catch {
      value = null;
    }
    if (value !== null) return value;

    const source = githubSourceOf(response);
    await response.body?.cancel().catch(() => undefined);
    if (!source || source === url) return null;

    const kind = classifyGitHubUrl(url);
    if (!kind) return null;
    noteGitHubSourceFailure(
      egressKey,
      kind,
      githubSourceIdentity(source, url),
      'content',
    );
    if (init?.signal?.aborted) return null;
    let origin: Response;
    try {
      origin = await fetchImpl(url, init);
    } catch {
      return null;
    }
    responseSource.set(origin, url);
    try {
      return await accept(origin);
    } catch {
      await origin.body?.cancel().catch(() => undefined);
      return null;
    }
  };

  return transport;
}

export interface GitEnvInput {
  /** `Authorization: Basic …` for one private clone. Mutually exclusive with `mirror`. */
  authorization?: string;
  /** ONE mirror prefix; the full origin URL is appended so git's rewrite
   *  produces `<mirror>/https://github.com/...` (a bare prefix replacement
   *  would drop the origin path). A `{url}` template cannot be expressed. */
  mirror?: string;
  proxy?: string;
}

/**
 * Environment-only git configuration: argv is visible to every local process,
 * GIT_CONFIG_* is inherited by exactly one child. A token and a mirror are
 * mutually exclusive by construction — a mirror never sees a credential.
 */
export function gitEnvFor(input: GitEnvInput): NodeJS.ProcessEnv {
  const config: Array<[string, string]> = [];
  if (input.authorization) {
    config.push(['http.https://github.com/.extraheader', input.authorization]);
  } else if (input.mirror && !input.mirror.includes('{url}')) {
    const base = expandGitHubMirror(input.mirror, `${GITHUB_ORIGIN}/`);
    config.push([`url.${base}.insteadOf`, `${GITHUB_ORIGIN}/`]);
  }
  if (input.proxy) config.push(['http.proxy', input.proxy]);
  config.push(['http.version', 'HTTP/1.1']);
  config.push(['credential.helper', '']);
  config.push(['http.lowSpeedLimit', '1024']);
  config.push(['http.lowSpeedTime', '30']);
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: String(config.length),
    GIT_TERMINAL_PROMPT: '0',
  };
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** `Authorization` header value for a GitHub PAT used as a git password. */
export function gitAuthorization(token: string): string {
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`;
}

interface CloneCapability {
  ok: boolean;
  at: number;
  refreshing?: boolean;
}

const cloneCapability = new Map<string, CloneCapability>();
const cloneProbes = new Map<string, Promise<boolean>>();

function cloneKey(egressKey: string, mirror: string): string {
  return `${egressKey}\u0000${mirror}`;
}

async function probeCloneCapability(
  mirror: string,
  repoUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  const infoRefs = `${repoUrl.replace(/\/$/, '')}/info/refs?service=git-upload-pack`;
  const url = expandGitHubMirror(mirror, infoRefs);
  const timeout = AbortSignal.timeout(GITHUB_CLONE_PROBE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': GITHUB_USER_AGENT, Accept: '*/*' },
      signal: combined,
    });
    const contentType = response.headers.get('content-type') ?? '';
    await response.body?.cancel().catch(() => undefined);
    return response.ok && contentType.toLowerCase().includes('application/x-git-upload-pack-advertisement');
  } catch {
    return false;
  }
}

/**
 * Mirrors that claim the smart clone protocol, in operator order. The cache is
 * per (egress, mirror); a stale entry is served while ONE background probe
 * refreshes it, so a clone never waits on a probe that already has an answer.
 */
export async function githubCloneSourcesFor(
  repoUrl: string,
  egressKey: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  // `git` rewrites a literal URL prefix (`url.<prefix>.insteadOf`); a `{url}`
  // template cannot be expressed that way, so only prefix mirrors are offered.
  const cloneMirrors = activeMirrors.filter((mirror) => !mirror.includes('{url}'));
  if (cloneMirrors.length === 0 || classifyGitHubUrl(repoUrl) !== 'git') return [];
  const now = Date.now();
  const ready = new Map<string, boolean>();
  const cold: { mirror: string; probe: Promise<boolean> }[] = [];
  for (const mirror of cloneMirrors) {
    const key = cloneKey(egressKey, mirror);
    const cached = cloneCapability.get(key);
    if (cached && now - cached.at < GITHUB_CLONE_CAPABILITY_TTL_MS) {
      if (cached.ok) ready.set(mirror, true);
      continue;
    }
    if (cached && now - cached.at < GITHUB_CLONE_CAPABILITY_STALE_MS) {
      if (cached.ok) ready.set(mirror, true);
      if (!cached.refreshing) {
        cached.refreshing = true;
        void probeCloneCapability(mirror, repoUrl, fetchImpl)
          .then((ok) => cloneCapability.set(key, { ok, at: Date.now() }))
          .catch(() => { cached.refreshing = false; });
      }
      continue;
    }
    let probe = cloneProbes.get(key);
    if (!probe) {
      probe = probeCloneCapability(mirror, repoUrl, fetchImpl, signal)
        .then((ok) => {
          cloneCapability.set(key, { ok, at: Date.now() });
          return ok;
        })
        .finally(() => cloneProbes.delete(key));
      cloneProbes.set(key, probe);
    }
    cold.push({ mirror, probe });
  }
  // Every cold mirror is probed at once: N sequential 8 s probes would make a
  // clone wait longer than the clone itself. Results still come back in
  // operator order, because git tries the mirrors in that order.
  const probed = await Promise.all(
    cold.map(async ({ mirror, probe }) => ({ mirror, ok: await probe.catch(() => false) })),
  );
  for (const { mirror, ok } of probed) {
    if (ok) ready.set(mirror, true);
  }
  return cloneMirrors.filter((mirror) => ready.get(mirror) === true);
}

/** Test seam: forget health and clone-capability observations. */
export function resetGitHubSourcesForTests(): void {
  health.clear();
  cloneCapability.clear();
  cloneProbes.clear();
  mirrorFirstByteTimeoutMs = MIRROR_REQUEST_TIMEOUT_MS;
}
