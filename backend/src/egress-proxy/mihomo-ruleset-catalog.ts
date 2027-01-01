/**
 * Stale-while-revalidate catalog of MetaCubeX `.mrs` rule-sets (ADR-0022).
 *
 * Returns the disk-cached catalog (or the curated built-in fallback) instantly,
 * then refreshes in the background from the non-recursive GitHub Trees API for
 * `geo/geosite` and `geo/geoip` when stale. Failed refreshes preserve any
 * existing disk cache and back off for a short cooldown window.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MIHOMO_BUILTIN_RULE_PROVIDERS, MIHOMO_RULESET_CATALOG_TTL_MS } from '../config/defaults.js';
import type { MihomoRuleProvider } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { githubFetch } from '../utils/github.js';

export { MIHOMO_RULESET_CATALOG_TTL_MS };
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const CATALOG_FILE = 'ruleset-catalog.json';
const CATALOG_CACHE_VERSION = 1;
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'omnicell-router';
const MAX_TREE_ENTRIES = 5_000;
const VALID_TREE_MRS_FILE_RE = /^[A-Za-z0-9._!@-]+\.mrs$/;
const VALID_CATALOG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const GEOSITE_TREE_URL = 'https://api.github.com/repos/MetaCubeX/meta-rules-dat/git/trees/meta:geo/geosite';
const GEOIP_TREE_URL = 'https://api.github.com/repos/MetaCubeX/meta-rules-dat/git/trees/meta:geo/geoip';
const RAW_BASE = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo';

export interface MihomoRuleCatalogEntry extends MihomoRuleProvider {
  size?: number;
  featured?: boolean;
}

export interface MihomoRuleCatalogMeta {
  source: 'cache' | 'builtin';
  total: number;
  updatedAt?: number;
  stale: boolean;
  refreshing: boolean;
  error?: string;
}

export interface MihomoRuleCatalogResult {
  catalog: MihomoRuleCatalogEntry[];
  catalogMeta: MihomoRuleCatalogMeta;
}

interface CatalogEtags {
  geosite?: string;
  geoip?: string;
}

interface DiskCatalog {
  version: number;
  updatedAt: number;
  items: MihomoRuleCatalogEntry[];
  etags?: CatalogEtags;
}

interface CatalogRefreshOutcome {
  ok: boolean;
  error?: string;
}

interface CatalogState {
  inflight: Map<string, Promise<CatalogRefreshOutcome>>;
  lastError?: string;
  lastFailedAt?: number;
}

interface GitHubTreeEntry {
  path?: unknown;
  type?: unknown;
  size?: unknown;
}

const states = new Map<string, CatalogState>();
let testFetchImpl: typeof fetch | undefined;

export function setRuleSetCatalogFetchForTests(fn?: typeof fetch): void {
  testFetchImpl = fn;
}

export function resetRuleSetCatalogStateForTests(): void {
  states.clear();
}

function stateFor(workDir: string): CatalogState {
  let state = states.get(workDir);
  if (!state) {
    state = { inflight: new Map() };
    states.set(workDir, state);
  }
  return state;
}

function builtinCatalog(): MihomoRuleCatalogEntry[] {
  return MIHOMO_BUILTIN_RULE_PROVIDERS.map((item) => ({ ...item, featured: true }));
}

function deriveProviderId(kind: 'geosite' | 'geoip', stem: string): string {
  const slug = stem
    .replace(/!/g, 'not-')
    .replace(/@/g, '-at-')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = slug ? `${kind}-${slug}` : `${kind}-set`;
  return base.slice(0, 64);
}

function deriveProviderName(kind: 'geosite' | 'geoip', stem: string): string {
  if (kind === 'geoip') {
    return stem.length <= 3 ? `${stem.toUpperCase()} IPs` : `${stem} IPs`;
  }
  return stem;
}

/** Merge non-recursive geosite + geoip tree responses with curated built-ins. */
export function buildRuleSetCatalogFromTrees(
  geositeTree: readonly GitHubTreeEntry[],
  geoipTree: readonly GitHubTreeEntry[],
): MihomoRuleCatalogEntry[] {
  const builtinByUrl = new Map<string, MihomoRuleProvider>();
  const builtinOrder = new Map<string, number>();
  MIHOMO_BUILTIN_RULE_PROVIDERS.forEach((item, index) => {
    builtinByUrl.set(item.url, item);
    builtinOrder.set(item.id.toLowerCase(), index);
  });

  const featuredFound = new Map<string, MihomoRuleCatalogEntry>();
  const others: MihomoRuleCatalogEntry[] = [];
  const usedIds = new Set<string>(MIHOMO_BUILTIN_RULE_PROVIDERS.map((item) => item.id.toLowerCase()));

  const ingest = (kind: 'geosite' | 'geoip', entries: readonly GitHubTreeEntry[]) => {
    const behavior = kind === 'geoip' ? 'ipcidr' : 'domain';
    let accepted = 0;
    for (const raw of entries) {
      if (accepted >= MAX_TREE_ENTRIES) break;
      if (!raw || typeof raw !== 'object') continue;
      if (raw.type !== 'blob') continue;
      const relPath = typeof raw.path === 'string' ? raw.path.trim() : '';
      if (!VALID_TREE_MRS_FILE_RE.test(relPath) || relPath.includes('..')) continue;
      accepted += 1;
      const url = `${RAW_BASE}/${kind}/${relPath}`;
      const size = typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0
        ? raw.size
        : undefined;
      const builtin = builtinByUrl.get(url);
      if (builtin) {
        featuredFound.set(builtin.id.toLowerCase(), {
          ...builtin,
          featured: true,
          ...(size !== undefined ? { size } : {}),
        });
        continue;
      }
      const stem = relPath.slice(0, -4);
      let id = deriveProviderId(kind, stem);
      let key = id.toLowerCase();
      if (usedIds.has(key)) {
        let suffix = 2;
        while (suffix < 1000) {
          const tag = `-${suffix}`;
          const candidate = `${id.slice(0, 64 - tag.length)}${tag}`;
          if (!usedIds.has(candidate.toLowerCase())) {
            id = candidate;
            key = candidate.toLowerCase();
            break;
          }
          suffix += 1;
        }
      }
      if (usedIds.has(key)) continue;
      usedIds.add(key);
      others.push({
        id,
        name: deriveProviderName(kind, stem),
        behavior,
        format: 'mrs',
        url,
        ...(size !== undefined ? { size } : {}),
      });
    }
  };

  ingest('geosite', geositeTree);
  ingest('geoip', geoipTree);

  const featured: MihomoRuleCatalogEntry[] = MIHOMO_BUILTIN_RULE_PROVIDERS.map((item) => (
    featuredFound.get(item.id.toLowerCase()) ?? { ...item, featured: true }
  ));
  featured.sort((a, b) => (builtinOrder.get(a.id.toLowerCase()) ?? 0) - (builtinOrder.get(b.id.toLowerCase()) ?? 0));
  others.sort((a, b) => a.id.localeCompare(b.id));
  return [...featured, ...others];
}

function catalogFilePath(workDir: string): string {
  return path.join(workDir, CATALOG_FILE);
}

function readCachedCatalog(workDir: string): DiskCatalog | null {
  try {
    const raw = fs.readFileSync(catalogFilePath(workDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<DiskCatalog>;
    if (
      parsed?.version !== CATALOG_CACHE_VERSION
      || typeof parsed.updatedAt !== 'number'
      || !Number.isFinite(parsed.updatedAt)
      || !Array.isArray(parsed.items)
      || parsed.items.length === 0
    ) {
      return null;
    }
    const validItems = parsed.items.filter((item): item is MihomoRuleCatalogEntry => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Partial<MihomoRuleCatalogEntry>;
      return (
        typeof rec.id === 'string'
        && VALID_CATALOG_ID_RE.test(rec.id)
        && typeof rec.name === 'string'
        && rec.name.trim().length > 0
        && rec.format === 'mrs'
        && (rec.behavior === 'domain' || rec.behavior === 'ipcidr')
        && typeof rec.url === 'string'
        && rec.url.startsWith(`${RAW_BASE}/`)
        && !rec.url.includes('..')
      );
    });
    if (validItems.length === 0) return null;
    return {
      version: parsed.version,
      updatedAt: parsed.updatedAt,
      items: validItems,
      ...(parsed.etags && typeof parsed.etags === 'object' ? { etags: parsed.etags } : {}),
    };
  } catch {
    return null;
  }
}

function writeCachedCatalog(
  workDir: string,
  items: MihomoRuleCatalogEntry[],
  updatedAt: number,
  etags?: CatalogEtags,
): void {
  fs.mkdirSync(workDir, { recursive: true });
  const file = catalogFilePath(workDir);
  const tmp = `${file}.tmp`;
  const payload: DiskCatalog = {
    version: CATALOG_CACHE_VERSION,
    updatedAt,
    items,
    ...(etags && (etags.geosite || etags.geoip) ? { etags } : {}),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  renameWithRetry(tmp, file);
}

type TreeFetchOutcome =
  | { kind: 'ok'; tree: GitHubTreeEntry[]; etag?: string }
  | { kind: 'not-modified'; etag?: string }
  | { kind: 'rate-limited' };

async function fetchTree(
  transport: ReturnType<typeof githubFetch>,
  url: string,
  etag?: string,
): Promise<TreeFetchOutcome> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'application/vnd.github+json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(etag ? { 'If-None-Match': etag } : {}),
  };
  const outcome = await transport.read<TreeFetchOutcome>(
    url,
    { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    async (res) => {
      const nextEtag = res.headers.get('etag')?.trim() || undefined;
      if (res.status === 304) {
        return { kind: 'not-modified', ...(nextEtag ? { etag: nextEtag } : etag ? { etag } : {}) };
      }
      if (res.status === 429) {
        return { kind: 'rate-limited' };
      }
      if (res.status === 403) {
        const remaining = res.headers.get('x-ratelimit-remaining');
        const bodyText = await res.text().catch(() => '');
        if (remaining === '0' || /rate limit/i.test(bodyText)) {
          return { kind: 'rate-limited' };
        }
        return null;
      }
      if (!res.ok) return null;
      const body = await res.json().catch(() => null) as { tree?: unknown } | null;
      return body && Array.isArray(body.tree)
        ? { kind: 'ok', tree: body.tree as GitHubTreeEntry[], ...(nextEtag ? { etag: nextEtag } : {}) }
        : null;
    },
  );
  if (!outcome) {
    throw new Error(`failed to fetch rule-set catalog tree (${url})`);
  }
  if (outcome.kind === 'rate-limited') {
    throw new Error('GitHub API rate limit exceeded');
  }
  return outcome;
}

async function fetchCatalogFromGitHub(
  fetchImpl: typeof fetch,
  prevCache: DiskCatalog | null,
  routeKey: 'direct' | 'node' = 'direct',
): Promise<{ items: MihomoRuleCatalogEntry[]; etags: CatalogEtags }> {
  const transport = githubFetch(fetchImpl, routeKey);
  let [geositeRes, geoipRes] = await Promise.all([
    fetchTree(transport, GEOSITE_TREE_URL, prevCache?.etags?.geosite),
    fetchTree(transport, GEOIP_TREE_URL, prevCache?.etags?.geoip),
  ]);
  if (geositeRes.kind === 'not-modified' && geoipRes.kind === 'not-modified' && prevCache) {
    return {
      items: prevCache.items,
      etags: {
        ...(geositeRes.etag ? { geosite: geositeRes.etag } : {}),
        ...(geoipRes.etag ? { geoip: geoipRes.etag } : {}),
      },
    };
  }
  if (geositeRes.kind === 'not-modified') {
    geositeRes = await fetchTree(transport, GEOSITE_TREE_URL);
  }
  if (geoipRes.kind === 'not-modified') {
    geoipRes = await fetchTree(transport, GEOIP_TREE_URL);
  }
  if (geositeRes.kind !== 'ok' || geoipRes.kind !== 'ok') {
    throw new Error('failed to fetch rule-set catalog tree');
  }
  const items = buildRuleSetCatalogFromTrees(geositeRes.tree, geoipRes.tree);
  if (items.length === 0) throw new Error('rule-set catalog was empty');
  return {
    items,
    etags: {
      ...(geositeRes.etag ? { geosite: geositeRes.etag } : {}),
      ...(geoipRes.etag ? { geoip: geoipRes.etag } : {}),
    },
  };
}

function startRefreshJob(
  workDir: string,
  resolveFetch: () => Promise<typeof fetch>,
  routeKey: 'direct' | 'node' = 'direct',
): Promise<CatalogRefreshOutcome> {
  const state = stateFor(workDir);
  const existing = state.inflight.get(routeKey);
  if (existing) return existing;
  let job!: Promise<CatalogRefreshOutcome>;
  job = (async () => {
    try {
      const fetchImpl = testFetchImpl ?? await resolveFetch();
      const prevCache = readCachedCatalog(workDir);
      const { items, etags } = await fetchCatalogFromGitHub(fetchImpl, prevCache, routeKey);
      writeCachedCatalog(workDir, items, Date.now(), etags);
      state.lastError = undefined;
      state.lastFailedAt = undefined;
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      state.lastError = error;
      state.lastFailedAt = Date.now();
      return { ok: false, error };
    } finally {
      if (state.inflight.get(routeKey) === job) {
        state.inflight.delete(routeKey);
      }
    }
  })();
  state.inflight.set(routeKey, job);
  return job;
}

function snapshotOf(workDir: string): MihomoRuleCatalogResult {
  const cached = readCachedCatalog(workDir);
  const state = stateFor(workDir);
  const catalog = cached ? cached.items : builtinCatalog();
  const stale = !cached || Date.now() - cached.updatedAt > MIHOMO_RULESET_CATALOG_TTL_MS;
  return {
    catalog,
    catalogMeta: {
      source: cached ? 'cache' : 'builtin',
      total: catalog.length,
      ...(cached ? { updatedAt: cached.updatedAt } : {}),
      stale,
      refreshing: state.inflight.size > 0,
      ...(state.lastError ? { error: state.lastError } : {}),
    },
  };
}

export interface GetRuleSetCatalogSwrOptions {
  fetchImpl?: typeof fetch;
  fetchFactory?: () => Promise<typeof fetch>;
  background?: boolean;
  routeKey?: 'direct' | 'node';
}

/**
 * Stale-while-revalidate read of the rule-set catalog. Always returns cached
 * data (or built-in fallback) immediately without awaiting the network.
 */
export function getRuleSetCatalogSwr(
  workDir: string,
  opts: GetRuleSetCatalogSwrOptions = {},
): MihomoRuleCatalogResult {
  const current = snapshotOf(workDir);
  const state = stateFor(workDir);
  const inCooldown = state.lastFailedAt !== undefined && Date.now() - state.lastFailedAt < FAILURE_COOLDOWN_MS;
  if (opts.background !== false && current.catalogMeta.stale && state.inflight.size === 0 && !inCooldown) {
    const resolveFetch = opts.fetchFactory ?? (async () => opts.fetchImpl ?? fetch);
    void startRefreshJob(workDir, resolveFetch, opts.routeKey ?? 'direct');
    return {
      catalog: current.catalog,
      catalogMeta: { ...current.catalogMeta, refreshing: true },
    };
  }
  return current;
}

/** Explicitly refresh the rule-set catalog and persist on success. */
export async function refreshRuleSetCatalog(
  workDir: string,
  opts: { fetchImpl?: typeof fetch; fetchFactory?: () => Promise<typeof fetch>; routeKey?: 'direct' | 'node' } = {},
): Promise<MihomoRuleCatalogResult & { ok: boolean; error?: string }> {
  const resolveFetch = opts.fetchFactory ?? (async () => opts.fetchImpl ?? fetch);
  const outcome = await startRefreshJob(workDir, resolveFetch, opts.routeKey ?? 'direct');
  const next = snapshotOf(workDir);
  return {
    ok: outcome.ok,
    ...next,
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}
