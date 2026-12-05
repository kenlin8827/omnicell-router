/**
 * Client update check — is there a NEWER published version of a client than the
 * one this machine has?
 *
 * Same shape as the gateway's own release check (`update/check.ts`): asynchronous,
 * cached, never on the request path of a model call, and DISPLAY-ONLY — nothing
 * here installs, downloads, or gates anything. A failure is a log line and an
 * `error` field, never a gateway error.
 *
 * The split that matters (ADR-0042's rule, applied to release channels): the
 * engine knows how to READ a release source; the hook that owns the client
 * declares WHICH source (`ClientAdapter.updateSource`). There is deliberately
 * no `if (client === 'claude')` table here — a vendor moving channels is a hook
 * or package release, never an engine release.
 *
 * One queue, bounded concurrency, hooked clients first. Not a thread per
 * client: ten clients spawning ten parallel registry calls on every console
 * load is exactly the fan-out the release check avoids. A check is made at most
 * once per success TTL (or per failure TTL, so an offline box retries sooner
 * without hammering the registry), and a stale entry answers instantly while
 * the queue refreshes it in the background.
 */
import { APP_VERSION } from '../../version.js';
import { isNewerVersion } from '../../utils/semver.js';
import { proxiedFetch } from '../../utils/proxy.js';
import type { ClientUpdateInfo, ClientUpdateSource } from '../types.js';

/** Re-asking a registry after a successful answer. */
export const CLIENT_UPDATE_SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;
/** Shorter retry after a network/API failure — an offline box must recover
 *  without waiting the full success window, yet never probe on every load. */
export const CLIENT_UPDATE_FAILURE_TTL_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 8000;
/** Source requests in flight at once. Two is enough to keep a ten-client roster
 *  from serializing into a visible crawl, low enough that a console load never
 *  looks like a burst from the machine. */
const MAX_CONCURRENT_CHECKS = 2;

type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A package name we are willing to put into a registry URL. */
const NPM_PACKAGE_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;
/** `owner/repo` — no path traversal, no query, nothing but the two segments. */
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
/** One segment of a dotted JSON pick: identifier-ish only, so a declaration can
 *  never walk into a path, a query or a prototype key. */
const PICK_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Where a human goes to get the new version — built from the DECLARED source,
 *  never from a payload field (a registry response must not choose a URL the
 *  browser will open). */
export function updateSourceUrl(source: ClientUpdateSource): string {
  switch (source.kind) {
    case 'npm':
      return `https://www.npmjs.com/package/${source.package}`;
    case 'github':
      return `https://github.com/${source.repo}/releases/latest`;
    case 'endpoint':
      return source.page;
  }
}

/** An absolute HTTPS URL, or an error naming the declaration that is wrong.
 *  Credentials are refused: a source URL ends up in logs and error strings, and
 *  a declared secret has no business being fetched repeatedly by a roster poll. */
function httpsUrl(spec: string, what: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(spec);
  } catch {
    throw new Error(`invalid ${what} '${spec}'`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${what} must be https: '${spec}'`);
  if (parsed.username || parsed.password) throw new Error(`${what} must not carry credentials`);
  return parsed;
}

/** `a.b.c` → a reader for that field path. */
function pickPath(spec: string): (payload: unknown) => unknown {
  const segments = spec.split('.');
  if (segments.some((segment) => !PICK_SEGMENT_RE.test(segment) || PROTOTYPE_KEYS.has(segment))) {
    throw new Error(`invalid endpoint pick '${spec}'`);
  }
  return (payload) =>
    segments.reduce<unknown>(
      (node, key) =>
        node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined,
      payload
    );
}

/** Version token normalization shared by every source kind. */
function versionToken(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^[vV]/, '') : '';
}

/** The source endpoint plus how to read the version out of its body, or an
 *  error naming the declaration that is wrong. */
function endpointFor(source: ClientUpdateSource): {
  url: string;
  accept: string;
  version: (response: Response) => Promise<string>;
} {
  if (source.kind === 'npm') {
    if (!NPM_PACKAGE_RE.test(source.package)) throw new Error(`invalid npm package name '${source.package}'`);
    return {
      url: `https://registry.npmjs.org/${source.package}/latest`,
      accept: 'application/json',
      version: async (response) => {
        const payload = (await response.json()) as Record<string, unknown>;
        const version = versionToken(payload.version);
        if (!version) throw new Error('payload carries no version');
        return version;
      },
    };
  }
  if (source.kind === 'github') {
    if (!GITHUB_REPO_RE.test(source.repo)) throw new Error(`invalid github repo '${source.repo}'`);
    return {
      url: `https://api.github.com/repos/${source.repo}/releases/latest`,
      accept: 'application/json',
      version: async (response) => {
        const payload = (await response.json()) as Record<string, unknown>;
        const version = versionToken(payload.tag_name);
        if (!version) throw new Error('payload carries no version');
        return version;
      },
    };
  }
  const url = httpsUrl(source.url, 'endpoint url');
  // The human page is validated too: it is what the console opens, and a typo
  // must surface as a check error, not as a dead link.
  httpsUrl(source.page, 'endpoint page');
  if (!source.pick) {
    return {
      url: url.toString(),
      accept: 'text/plain',
      version: async (response) => {
        // Vendors that publish through a shell installer probe (xAI's install.sh)
        // answer with the bare version as the first non-empty line.
        const line = (await response.text())
          .split(/\r?\n/)
          .map((entry) => entry.trim())
          .find(Boolean) ?? '';
        const version = versionToken(line);
        // An HTML error page or captive portal must never become a "version":
        // only a line starting with a digit counts.
        if (!version || !/^\d/.test(version)) throw new Error('payload carries no version');
        return version;
      },
    };
  }
  const pick = pickPath(source.pick);
  return {
    url: url.toString(),
    accept: 'application/json',
    version: async (response) => {
      const version = versionToken(pick((await response.json()) as unknown));
      if (!version) throw new Error('payload carries no version');
      return version;
    },
  };
}

async function fetchLatest(source: ClientUpdateSource, fetchImpl: UpdateFetch): Promise<string> {
  const endpoint = endpointFor(source);
  const response = await fetchImpl(endpoint.url, {
    headers: {
      Accept: endpoint.accept,
      'User-Agent': `OmniCellRouter/${APP_VERSION}`,
    },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return endpoint.version(response);
}

interface Entry {
  source: ClientUpdateSource;
  latest: string | null;
  checkedAt?: string;
  error?: string;
  lastAttemptAt: number;
  inFlight?: Promise<void>;
}

interface Job {
  client: string;
  /** Lower runs first — the roster passes 0 for a hooked client. */
  priority: number;
  seq: number;
}

export interface ClientUpdateRequest {
  client: string;
  source: ClientUpdateSource;
  /** Installed version, when the probe could read one; drives `available`. */
  installed: string | null;
  /** 0 = hooked (checked first), 1 = installed but not hooked, 2 = the rest. */
  priority: number;
}

export interface ClientUpdateChecker {
  /** Cached answer; enqueues a background check when the entry is stale. */
  snapshot(request: ClientUpdateRequest): ClientUpdateInfo;
  /** One pass over the whole roster — the stale rows are queued TOGETHER, so a
   *  hooked client is dialed before the rest instead of in arrival order. */
  snapshotAll(requests: ClientUpdateRequest[]): Record<string, ClientUpdateInfo>;
  /** Force a check for every request and wait for the answers (bounded by the
   *  request timeout) — the console's manual "check now" button. */
  checkNow(requests: ClientUpdateRequest[]): Promise<Record<string, ClientUpdateInfo>>;
}

export interface ClientUpdateCheckerOptions {
  fetchImpl?: UpdateFetch;
  now?: () => number;
}

export function createClientUpdateChecker(options: ClientUpdateCheckerOptions = {}): ClientUpdateChecker {
  const fetchImpl = options.fetchImpl ?? proxiedFetch;
  const now = options.now ?? Date.now;

  const entries = new Map<string, Entry>();
  const queue: Job[] = [];
  const idleWaiters: (() => void)[] = [];
  let running = 0;
  let seq = 0;

  const entryFor = (request: ClientUpdateRequest): Entry => {
    const existing = entries.get(request.client);
    // A hook may re-declare its source (a package upgrade); the new one wins
    // and the old answer is dropped rather than shown against the wrong channel.
    if (existing && JSON.stringify(existing.source) === JSON.stringify(request.source)) return existing;
    const fresh: Entry = { source: request.source, latest: null, lastAttemptAt: 0 };
    entries.set(request.client, fresh);
    return fresh;
  };

  const ttl = (entry: Entry): number =>
    entry.error ? CLIENT_UPDATE_FAILURE_TTL_MS : CLIENT_UPDATE_SUCCESS_TTL_MS;

  const run = (entry: Entry): Promise<void> => {
    const pending = (async () => {
      try {
        entry.latest = await fetchLatest(entry.source, fetchImpl);
        entry.checkedAt = new Date(now()).toISOString();
        entry.error = undefined;
      } catch (cause) {
        // Keep the last successful answer visible; only the retry timing moves.
        entry.error = cause instanceof Error && cause.message ? cause.message : String(cause);
      } finally {
        entry.lastAttemptAt = now();
        entry.inFlight = undefined;
      }
    })();
    entry.inFlight = pending;
    return pending;
  };

  const pump = (): void => {
    while (running < MAX_CONCURRENT_CHECKS && queue.length > 0) {
      const job = queue.shift()!;
      const entry = entries.get(job.client);
      if (!entry || entry.inFlight) continue;
      running += 1;
      void run(entry).finally(() => {
        running -= 1;
        pump();
      });
    }
    if (running === 0 && queue.length === 0) {
      const waiters = idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  };

  /** Resolves once the queue has drained — `checkNow`'s barrier. */
  const drain = (): Promise<void> =>
    running === 0 && queue.length === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => { idleWaiters.push(resolve); });

  const enqueue = (client: string, priority: number): void => {
    // One queued job per client: a roster poll must not stack duplicates.
    if (queue.some((job) => job.client === client)) return;
    queue.push({ client, priority, seq: (seq += 1) });
  };

  /**
   * Queue a BATCH, priority first, and only THEN start it. This is what makes a
   * hooked client jump the line for real: enqueueing one row at a time would
   * start the first two arrivals before the roster ever reached the hooked one.
   */
  const enqueueAll = (jobs: { client: string; priority: number }[]): void => {
    for (const job of jobs) enqueue(job.client, job.priority);
    // Stable by priority, then by arrival — the rest keep roster order.
    queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    pump();
  };

  const infoOf = (request: ClientUpdateRequest, entry: Entry): ClientUpdateInfo => ({
    latest: entry.latest,
    // A version we could not read can never manufacture an update notice.
    available: !!entry.latest && !!request.installed && isNewerVersion(entry.latest, request.installed),
    url: updateSourceUrl(entry.source),
    ...(entry.checkedAt ? { checkedAt: entry.checkedAt } : {}),
    checking: entry.inFlight !== undefined,
    ...(entry.error ? { error: entry.error } : {}),
  });

  const isStale = (entry: Entry): boolean =>
    !entry.inFlight && (entry.lastAttemptAt === 0 || now() - entry.lastAttemptAt >= ttl(entry));

  const snapshot = (request: ClientUpdateRequest): ClientUpdateInfo => {
    const entry = entryFor(request);
    if (isStale(entry)) enqueueAll([{ client: request.client, priority: request.priority }]);
    return infoOf(request, entry);
  };

  /** One pass over the WHOLE roster: the stale rows are queued together, so the
   *  hooked ones are checked first instead of in arrival order. */
  const snapshotAll = (requests: ClientUpdateRequest[]): Record<string, ClientUpdateInfo> => {
    const stale: { client: string; priority: number }[] = [];
    const rows = requests.map((request) => {
      const entry = entryFor(request);
      if (isStale(entry)) stale.push({ client: request.client, priority: request.priority });
      return { request, entry };
    });
    if (stale.length > 0) enqueueAll(stale);
    const out: Record<string, ClientUpdateInfo> = {};
    for (const { request, entry } of rows) out[request.client] = infoOf(request, entry);
    return out;
  };

  const checkNow = async (requests: ClientUpdateRequest[]): Promise<Record<string, ClientUpdateInfo>> => {
    const batch: { client: string; priority: number }[] = [];
    for (const request of requests) {
      const entry = entryFor(request);
      // An in-flight check already answers this request; never double-dial.
      if (entry.inFlight) continue;
      // Bypass the TTL — the button says "check now".
      entry.lastAttemptAt = 0;
      batch.push({ client: request.client, priority: request.priority });
    }
    // One batch, so the hooked clients are dialed first (see `enqueueAll`).
    if (batch.length > 0) enqueueAll(batch);
    await drain();
    const out: Record<string, ClientUpdateInfo> = {};
    for (const request of requests) {
      const entry = entryFor(request);
      out[request.client] = infoOf(request, entry);
    }
    return out;
  };

  return { snapshot, snapshotAll, checkNow };
}

let singleton: ClientUpdateChecker | null = null;

/** Process-wide checker (one cache, one queue per gateway). */
export function getClientUpdateChecker(): ClientUpdateChecker {
  if (!singleton) singleton = createClientUpdateChecker();
  return singleton;
}
