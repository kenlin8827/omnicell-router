import { catalogModelToDef } from '../provider-defs.js';
import { loadConfig } from '../../config/index.js';
import { assertAllowedUpstream, UpstreamUrlError } from '../../utils/upstream-url-guard.js';
import { redactUpstreamBody } from '../../observability/upstream-body-redaction.js';
import { proxiedFetch } from '../../utils/proxy.js';
import { setHeaderCaseInsensitive } from '../../providers/executors/http-json.js';
import type { CatalogModel } from './types.js';
import { normalizeOpenAICompatible } from './sources/registry.js';
import { anthropicMessagesUrl, baseForWire, wireFor } from '../../providers/wire.js';
import { isPluginWire } from '../../providers/plugin-wires.js';
import { isMachineLoginValue } from '../credentials/types.js';

/**
 * Model pull engine for provider definitions (providers.json).
 *
 * Three paths, chosen automatically by console routes AND the periodic
 * auto-pull scheduler (catalog.autoPullModels + catalog.autoPullPatterns):
 *  - plugin:   plugin-owned model-service wire → the plugin's own pullModels()
 *              (no /models route exists on that transport class — qoder's
 *              exchange host answers 404; its catalog lives on the signed
 *              /algo gateway, which only the plugin can fetch)
 *  - live:     provider has baseURL + credential → pull its own model list,
 *              with the request built for the def's WIRE (Anthropic x-api-key +
 *              /v1/models + pagination, Gemini x-goog-api-key + {models}, every
 *              other wire Bearer + {data}), plus the def's own headers
 *  - catalog:  otherwise → static merged catalog (builtin → extensions)
 *  - merged:   BUILTIN providers (first-party catalog coverage) with a live
 *              capability → catalog first (metadata-authoritative base), then
 *              a live /v1/models pass that only tops up ids the catalog lacks
 *
 * The PERIODIC sweep is opt-in per provider: only providers declared in
 * catalog.autoPullPatterns are swept, and only within their glob pattern —
 * an undeclared provider (e.g. an aggregator gateway with hundreds of
 * upstream models) never gets its full list written back. Both paths are
 * ADD-ONLY: models already defined in the defs file are never overwritten —
 * locally maintained values stay source-proof. Manual console pulls are
 * unaffected by the whitelist (pattern passed per-request there).
 */

export interface PullResult {
  httpStatus: number;
  body: Record<string, any>;
}

/** Bound for model-list pagination — a broken upstream must never loop. */
const MAX_MODEL_LIST_PAGES = 10;
const MODEL_LIST_PAGE_SIZE = '1000';
/** The ONE live list request's transport ceiling. */
const LIVE_PULL_TIMEOUT_MS = 15000;

interface LiveModelListResult {
  ok: boolean;
  models: CatalogModel[];
  /** Human-readable failure — every caller surfaces this verbatim. */
  error?: string;
  reasonCode?: 'pull_unreachable' | 'pull_redirect' | 'pull_http' | 'pull_non_json';
  url: string;
  httpStatus?: number;
  upstreamBody?: string;
  cause?: string;
  authHint?: boolean;
}

/** The def's wire, resolved the same way the executors resolve it. */
async function defWire(def: any): Promise<string> {
  const { primaryProtocol, normalizeProtocols } = await import('../../providers/protocols-field.js');
  const protocols = normalizeProtocols(def?.protocols ?? def?.package ?? def?.npm);
  return protocols.length > 0 ? wireFor(primaryProtocol(protocols)) : 'openai-chat';
}

/** Where a wire's model list lives: Anthropic's /v1/models mount (same base
 *  normalization the /messages executor applies), /models everywhere else. */
function liveModelsUrl(wire: string, baseURL: string): string {
  const base = baseForWire(wire as any, String(baseURL).replace(/\/+$/, ''));
  if (wire === 'anthropic-messages') {
    return anthropicMessagesUrl(base).replace(/\/messages$/, '/models');
  }
  return `${base}/models`;
}

/** The credential carrier each wire actually accepts — NOT Bearer for all. */
function liveAuthHeaders(wire: string, key: string): Record<string, string> {
  // No empty-key branch: both callers (`pullLiveModels`, the auto-pull sweep) refuse the
  // dial before reaching here, so a keyless ask has no path to this function.
  if (wire === 'anthropic-messages') return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  if (wire === 'google-gemini') return { 'x-goog-api-key': key };
  return { Authorization: `Bearer ${key}` };
}

function withQuery(url: string, params: Record<string, string>): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/** One list page → models (+ the query params that fetch the next page). */
function normalizeModelListPage(raw: any, wire: string): { models: CatalogModel[]; next?: Record<string, string> } {
  if (wire === 'google-gemini') {
    const list: any[] = Array.isArray(raw?.models) ? raw.models : [];
    const models = list
      .map((m) => {
        const rawName = String(m?.name ?? '');
        // Gemini names entries `models/<id>`; the def id the executor addresses
        // is the bare one.
        const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
        return { id, name: m?.displayName || undefined, source: 'openai-compatible' as const };
      })
      .filter((m) => m.id);
    const token = typeof raw?.nextPageToken === 'string' && raw.nextPageToken ? raw.nextPageToken : undefined;
    return { models, ...(token ? { next: { pageToken: token, pageSize: MODEL_LIST_PAGE_SIZE } } : {}) };
  }
  // OpenAI-compatible family ({data:[…]}). Anthropic answers the same shape but
  // names the model in `display_name` and paginates on has_more/last_id.
  const models = normalizeOpenAICompatible(raw).map((m) => {
    if (wire !== 'anthropic-messages') return m;
    const match = Array.isArray(raw?.data) ? raw.data.find((r: any) => String(r?.id) === m.id) : undefined;
    const display = match?.display_name;
    return display && !m.name ? { ...m, name: String(display) } : m;
  });
  const lastId = raw?.has_more === true && typeof raw?.last_id === 'string' ? raw.last_id : undefined;
  return { models, ...(lastId ? { next: { limit: MODEL_LIST_PAGE_SIZE, after_id: lastId } } : {}) };
}

/**
 * The ONE live model-list request, shared by the manual/connect pull and the
 * periodic sweep so the two can never drift. Wire-aware auth + URL + response
 * shape + pagination; operator-declared def headers win over the wire defaults;
 * the dial honours the egress proxy (a model-less call matches `provider/*`).
 */
async function fetchLiveModelList(opts: {
  providerId: string;
  baseURL: string;
  wire: string;
  key: string;
  headers?: Record<string, string>;
}): Promise<LiveModelListResult> {
  const url = liveModelsUrl(opts.wire, opts.baseURL);
  let pageUrl =
    opts.wire === 'anthropic-messages'
      ? withQuery(url, { limit: MODEL_LIST_PAGE_SIZE })
      : opts.wire === 'google-gemini'
        ? withQuery(url, { pageSize: MODEL_LIST_PAGE_SIZE })
        : url;
  const models: CatalogModel[] = [];
  for (let page = 0; page < MAX_MODEL_LIST_PAGES; page++) {
    const headers = liveAuthHeaders(opts.wire, opts.key);
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      if (typeof v === 'string') setHeaderCaseInsensitive(headers, k, v);
    }
    let res: Response;
    try {
      res = await proxiedFetch(
        pageUrl,
        { headers, redirect: 'manual', signal: AbortSignal.timeout(LIVE_PULL_TIMEOUT_MS) },
        { provider: opts.providerId }
      );
    } catch (err: any) {
      const cause = err?.cause?.code || err?.cause?.message || err?.message;
      return {
        ok: false,
        models,
        url,
        reasonCode: 'pull_unreachable',
        cause: cause ? String(cause) : undefined,
        error: `cannot reach ${url}${cause ? ` (${String(cause)})` : ''}`,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        models,
        url,
        reasonCode: 'pull_redirect',
        error: `Upstream redirected (${res.status}); credentialed pulls do not follow redirects.`,
      };
    }
    if (!res.ok) {
      const rawBody = await res.text().catch(() => '');
      const text = redactUpstreamBody(rawBody, headers);
      return {
        ok: false,
        models,
        url,
        reasonCode: 'pull_http',
        httpStatus: res.status,
        upstreamBody: text || undefined,
        authHint: res.status === 401 || res.status === 403,
        error: `Upstream answered HTTP ${res.status} for ${url}${text ? `: ${text}` : ''}`,
      };
    }
    const raw = await res.json().catch(() => null);
    if (!raw) {
      return { ok: false, models, url, reasonCode: 'pull_non_json', error: `Upstream answered non-JSON for ${url}` };
    }
    const parsed = normalizeModelListPage(raw, opts.wire);
    models.push(...parsed.models);
    if (!parsed.next) break;
    pageUrl = withQuery(pageUrl, parsed.next);
  }
  return { ok: true, models, url };
}

export async function pullLiveModels(id: string, opts: { pattern?: string; ids?: string[]; dryRun?: boolean }): Promise<PullResult> {
  const { getProviderNodeById, getProviderModelDefs, upsertProviderModel, matchesGlobPattern, expandEnvTemplate } =
    await import('../user-config.js');
  const def = getProviderNodeById(id);
  if (!def) {
    return { httpStatus: 404, body: { success: false, error: `Provider '${id}' is not defined in the provider defs file` } };
  }
  const baseURL = expandEnvTemplate(def?.options?.baseURL);
  if (!baseURL) {
    return { httpStatus: 400, body: { success: false, error: `Provider '${id}' has no baseURL configured` } };
  }
  // Self-loop / metadata / insecure-public refusal — same gate as console test.
  try {
    assertAllowedUpstream(String(baseURL), loadConfig().port);
  } catch (err) {
    const msg = err instanceof UpstreamUrlError ? err.message : String(err);
    return { httpStatus: 400, body: { success: false, error: msg, reasonCode: err instanceof UpstreamUrlError ? err.reasonCode : 'invalid_upstream_url' } };
  }
  // raw key from the BOUND store (every credential flavor lands there: v2 db
  // pushes, v1/standalone imports into the ocr file) — direct auth.json reads
  // would miss v2-managed and standalone credentials.json keys. Inline
  // precedence above the store kept (Decision 1).
  const { getCredentialStore } = await import('../credentials/index.js');
  const store = await getCredentialStore();
  const inlineKey = expandEnvTemplate(def?.options?.apiKey);
  // The machine-login marker (`ocr:machine`) is not a secret: sending it as a
  // Bearer token would guarantee a 401 on a provider whose real door is the CLI
  // login it stands for. Treat it as "no key" so the caller takes the door that
  // owns the login instead of the /models route that cannot use one.
  const stored = store.resolveKey(id)?.key;
  const key = inlineKey || (isMachineLoginValue(stored) ? undefined : stored);
  if (!key) {
    return {
      httpStatus: 400,
      body: {
        success: false,
        authHint: true,
        error: `No API key for '${id}' (credential store or inline) — cannot authenticate against ${baseURL}`,
      },
    };
  }

  // Wire-aware request: the wire decides the URL mount, the credential carrier
  // and the response shape; the def's own headers ride along (they win).
  const live = await fetchLiveModelList({
    providerId: id,
    baseURL: String(baseURL),
    wire: await defWire(def),
    key,
    headers: def?.options?.headers ?? def?.headers,
  });
  if (!live.ok) {
    return {
      httpStatus: live.reasonCode === 'pull_http' ? (live.httpStatus === 401 || live.httpStatus === 403 ? 401 : 502) : 502,
      body: {
        success: false,
        reasonCode: live.reasonCode,
        url: live.url,
        // Always present: the connect-time fill and the console pull surface
        // this sentence, and a generic "auto-fill failed" hides the operator's
        // actual fix (wrong key vs wrong endpoint).
        error: live.error,
        ...(live.httpStatus !== undefined ? { httpStatus: live.httpStatus } : {}),
        ...(live.upstreamBody ? { upstreamBody: live.upstreamBody } : {}),
        ...(live.cause ? { cause: live.cause } : {}),
        ...(live.authHint ? { authHint: live.authHint } : {}),
      },
    };
  }
  // Auto-enrich from the aggregated catalog (pricing/limits/modalities for the
  // same ids) BEFORE writing — fill-missing-only, own entries excluded.
  const enriched = await enrichFromCatalog(live.models, id);
  const pattern = opts.pattern?.trim();
  // Explicit id selection (console pull-preview click-to-select) narrows the
  // matched set on TOP of the pattern; ids not matched are simply absent.
  const idFilter = opts.ids?.length ? new Set(opts.ids.map(String)) : undefined;
  const matched = enriched.filter(
    (m) => (!pattern || matchesGlobPattern(pattern, m.id)) && (!idFilter || idFilter.has(m.id))
  );
  const existing = getProviderModelDefs(id) || {};
  const pullable = matched.filter((m) => !(m.id in existing));
  if (opts.dryRun) {
    return { httpStatus: 200, body: { status: 'ok', live: true, matched: matched.length, pullable: pullable.length, models: pullable } };
  }
  let pulled = 0;
  for (const m of pullable) {
    const result = upsertProviderModel(id, m.id, catalogModelToDef(m));
    if (!result.success) return { httpStatus: 400, body: result };
    pulled++;
  }
  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      success: true,
      live: true,
      matched: matched.length,
      pullable: pullable.length,
      pulled,
      skipped: matched.length - pullable.length,
    },
  };
}

export async function pullCatalogModels(id: string, opts: { pattern?: string; ids?: string[]; dryRun?: boolean }): Promise<PullResult> {
  const { getProviderModelDefs, upsertProviderModel, matchesGlobPattern } = await import('../user-config.js');
  const { catalogRepository } = await import('./repository.js');
  const provider = await catalogRepository.getProvider(id);
  if (!provider) {
    return { httpStatus: 404, body: { success: false, error: `Provider '${id}' not found in the model catalog` } };
  }
  const existing = getProviderModelDefs(id) || {};
  const pattern = opts.pattern?.trim();
  // Explicit id selection (console pull-preview click-to-select) narrows the
  // matched set on TOP of the pattern; ids not matched are simply absent.
  const idFilter = opts.ids?.length ? new Set(opts.ids.map(String)) : undefined;
  const matched = provider.models.filter(
    (m) => (!pattern || matchesGlobPattern(pattern, m.id)) && (!idFilter || idFilter.has(m.id))
  );
  const pullable = matched.filter((m) => !(m.id in existing)); // never overwrite maintained defs
  // self-hosted gateways are absent from the static catalog — say so instead of a silent 0
  const notInCatalog = provider.sources.every((s) => s === 'config');
  const hint = notInCatalog && matched.length === 0 ? 'not-in-catalog' : undefined;
  if (opts.dryRun) {
    return { httpStatus: 200, body: { status: 'ok', matched: matched.length, pullable: pullable.length, models: pullable, hint } };
  }
  // Landing spot: the provider's own defs node (EVERY connected provider has
  // one — connect-time doctrine, see ensureConnectedProviderBook below).
  let pulled = 0;
  for (const m of pullable) {
    const result = upsertProviderModel(id, m.id, catalogModelToDef(m));
    if (!result.success) return { httpStatus: 400, body: result };
    pulled++;
  }
  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      success: true,
      matched: matched.length,
      pullable: pullable.length,
      pulled,
      skipped: matched.length - pullable.length,
      ...(hint ? { hint } : {}),
    },
  };
}

export interface AutoPullEntry {
  providerId: string;
  mode: 'live' | 'catalog' | 'merged' | 'plugin' | 'skipped';
  pulled: number;
  skipped?: number;
  /** Already-defined models whose stale `disabled` flag was cleared by this
   *  sweep (plugin pulls only) — the defs file changed without any new model,
   *  so the routing pool still needs a resync. */
  cleared?: number;
  error?: string;
}

/** How much usable data a CatalogModel carries — tie-break between equal matches. */
function infoScore(m: CatalogModel): number {
  let s = 0;
  if (m.name) s += 1;
  if (typeof m.cost?.input === 'number' && m.cost.input >= 0) s += 2;
  if (typeof m.cost?.output === 'number' && m.cost.output >= 0) s += 2;
  if (typeof m.limit?.context === 'number' && m.limit.context > 0) s += 1;
  if (m.modalities?.input?.length || m.modalities?.output?.length) s += 1;
  return s;
}

/**
 * Enrich freshly pulled models from the aggregated catalog (fill-missing-only):
 * bare /v1/models lists carry just ids, while the catalog (models.dev,
 * OpenRouter, …) holds authoritative pricing/limits/modalities for the same
 * ids. Matching is by bare id (last '/' segment), excluding the provider's own
 * entries; among duplicates the info-richest record wins. Values already
 * present on the pulled model (e.g. live context_length) are never overwritten.
 */
export async function enrichFromCatalog(models: CatalogModel[], excludeProviderId: string): Promise<CatalogModel[]> {
  const { catalogRepository } = await import('./repository.js');
  const unified = await catalogRepository.list();
  const byBare = new Map<string, CatalogModel[]>();
  for (const p of unified) {
    if (p.id === excludeProviderId) continue; // never enrich from itself
    for (const m of p.models) {
      const bare = (m.id.includes('/') ? m.id.slice(m.id.lastIndexOf('/') + 1) : m.id).toLowerCase();
      const arr = byBare.get(bare);
      if (arr) arr.push(m);
      else byBare.set(bare, [m]);
    }
  }
  const best = (bareId: string): CatalogModel[] => {
    const cands = byBare.get(bareId.toLowerCase());
    if (!cands || cands.length === 0) return [];
    return [...cands].sort((a, b) => infoScore(b) - infoScore(a));
  };
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return models.map((m) => {
    const bare = m.id.includes('/') ? m.id.slice(m.id.lastIndexOf('/') + 1) : m.id;
    const hits = best(bare);
    if (hits.length === 0) return m;
    const out: CatalogModel = { ...m };
    out.name = out.name || hits[0].name || out.id.split('/').pop();
    // MERGE field-by-field across ALL matching entries (info-richest first):
    // one entry may carry pricing while another carries context/modalities.
    out.cost = { ...(out.cost ?? {}) };
    out.limit = { ...(out.limit ?? {}) };
    for (const hit of hits) {
      for (const k of ['input', 'output', 'cache_read', 'cache_write'] as const) {
        if (out.cost[k] === undefined && num(hit.cost?.[k]) !== undefined) out.cost[k] = num(hit.cost?.[k]);
      }
      for (const k of ['context', 'output'] as const) {
        if (out.limit[k] === undefined && num(hit.limit?.[k]) !== undefined) out.limit[k] = num(hit.limit?.[k]);
      }
      if (!out.modalities?.input?.length && !out.modalities?.output?.length && hit.modalities) out.modalities = hit.modalities;
      if (out.tool_call === undefined && hit.tool_call !== undefined) out.tool_call = hit.tool_call;
      if (out.reasoning === undefined && hit.reasoning !== undefined) out.reasoning = hit.reasoning;
    }
    if (!Object.values(out.cost).some((v) => v !== undefined)) delete out.cost;
    if (out.limit.context === undefined && out.limit.output === undefined) delete out.limit;
    return out;
  });
}

/**
 * One auto-pull sweep over DECLARED defs-file providers (ADD-ONLY per
 * provider). Gated by catalog.autoPullModels (master switch, default ON) and
 * catalog.autoPullPatterns (per-provider opt-in: providerId → glob). A
 * provider absent from the pattern map — or mapped to a blank string — is
 * skipped entirely, and a declared provider's pull is bounded by its pattern.
 * Both are checked live so console edits are hot. Failures are captured per
 * provider — a sweep never throws.
 */
export async function autoPullProviderModels(): Promise<AutoPullEntry[]> {
  const cfg = loadConfig().catalog;
  if (cfg?.autoPullModels === false) return [];
  const patterns = cfg?.autoPullPatterns ?? {};
  const { listConfigProviders, expandEnvTemplate, getProviderNodeById, matchesGlobPattern } =
    await import('../user-config.js');
  // keys from the BOUND store (same rule as pullLiveModels — inline above the
  // store); the store covers every credential flavor (standalone imports, v2
  // pushes), so no snapshot read is needed here.
  const { getCredentialStore } = await import('../credentials/index.js');
  const credStore = await getCredentialStore();

  // Phase 1 — concurrent FETCH (network only, no writes): resolve each
  // provider's candidate model list from its own /v1/models or the catalog.
  const jobs = await Promise.all(
    listConfigProviders().map(async (v): Promise<{ id: string; mode: AutoPullEntry['mode']; models: CatalogModel[]; error?: string; pluginWire?: string; pattern?: string; apiKey?: string }> => {
      // Opt-in gate: an undeclared provider is never swept — no fetch, no
      // catalog lookup, no writes. This is what keeps an aggregator gateway's
      // full upstream list from being materialized every sync period.
      const pattern = patterns[v.id]?.trim();
      if (!pattern) return { id: v.id, mode: 'skipped', models: [] };
      const def = getProviderNodeById(v.id);
      if (!def) return { id: v.id, mode: 'skipped', models: [] };
      // Plugin-provided model-service wire: the model source is the plugin's
      // own pullModels() — a /models GET cannot exist on this transport class
      // (qoder's exchange host answers 404 by design; its catalog lives on the
      // signed /algo gateway). Same dispatch as autoPullProvider (console pull,
      // connect-time fill); the fetch itself runs in Phase 2 because a plugin
      // pull writes as it goes and writes must stay serial.
      const { primaryProtocol, normalizeProtocols } = await import('../../providers/protocols-field.js');
      const protocols = normalizeProtocols(def?.protocols ?? def?.package ?? def?.npm);
      const wire = protocols.length > 0 ? wireFor(primaryProtocol(protocols)) : 'unroutable';
      if (isPluginWire(wire)) {
        // Same rule as the live path below: inline template first, then the
        // store's active row. A plugin that can run credentialless treats an
        // absent key as "this machine's own login"; one that cannot answers
        // with its own refusal, which the sweep reports as data.
        //
        // The machine-login marker is NOT a secret: handing `ocr:machine` to a
        // plugin as `apiKey` would sign the vendor request with the literal
        // marker and earn a guaranteed 401. Absent is the honest answer.
        const storedKey = credStore.resolveKey(v.id)?.key;
        const pluginKey = expandEnvTemplate(def?.options?.apiKey) ||
          (storedKey && !isMachineLoginValue(storedKey) ? storedKey : undefined);
        return {
          id: v.id,
          mode: 'plugin',
          models: [],
          pluginWire: wire,
          pattern,
          ...(pluginKey ? { apiKey: pluginKey } : {}),
        };
      }
      const baseURL = expandEnvTemplate(def?.options?.baseURL);
      if (baseURL) {
        try {
          assertAllowedUpstream(String(baseURL), loadConfig().port);
        } catch (err) {
          return {
            id: v.id,
            mode: 'skipped',
            models: [],
            error: err instanceof UpstreamUrlError ? err.message : String(err),
          };
        }
      }
      const inlineKey = expandEnvTemplate(def?.options?.apiKey);
      // Same marker rule as `pullLiveModels`: a machine-login row carries no
      // token, so it must not become a Bearer header here either.
      const storedKey = credStore.resolveKey(v.id)?.key;
      const key = inlineKey || (isMachineLoginValue(storedKey) ? undefined : storedKey);
      if (baseURL && key) {
        // Builtin (first-party catalog) providers merge: the static catalog is
        // the metadata-authoritative base, the live list only tops up ids the
        // catalog does not know yet (dedup by id, catalog entries win).
        // Same wire-aware request as the manual/connect pull (one engine, no
        // drift): the sweep used to assume Bearer + /models, which silently
        // failed for every Anthropic/Gemini def.
        const live = await fetchLiveModelList({
          providerId: v.id,
          baseURL: String(baseURL),
          wire,
          key,
          headers: def?.options?.headers ?? def?.headers,
        });
        const liveModels = live.ok ? live.models.filter((m) => matchesGlobPattern(pattern, m.id)) : undefined;
        const liveError = live.ok ? undefined : live.error;
        if (await isBuiltinCatalogProvider(v.id)) {
          const { catalogRepository } = await import('./repository.js');
          const provider = await catalogRepository.getProvider(v.id);
          const catalogModels = (provider?.models ?? []).filter((m) => matchesGlobPattern(pattern, m.id));
          if (!catalogModels.length && !liveModels?.length) return { id: v.id, mode: 'skipped', models: [] };
          const seen = new Set(catalogModels.map((m) => m.id));
          const enriched = await enrichFromCatalog(liveModels ?? [], v.id);
          return {
            id: v.id,
            mode: 'merged',
            models: [...catalogModels, ...enriched.filter((m) => !seen.has(m.id))],
            ...(liveError && !catalogModels.length ? { error: liveError } : {}),
          };
        }
        if (liveError) return { id: v.id, mode: 'live', models: [], error: liveError };
        const models = await enrichFromCatalog(liveModels ?? [], v.id);
        return { id: v.id, mode: 'live', models };
      }
      const { catalogRepository } = await import('./repository.js');
      const provider = await catalogRepository.getProvider(v.id);
      if (!provider || provider.models.length === 0) return { id: v.id, mode: 'skipped', models: [] };
      return {
        id: v.id,
        mode: 'catalog',
        models: provider.models.filter((m) => matchesGlobPattern(pattern, m.id)),
      };
    })
  );

  // Phase 2 — SERIAL WRITE: writeProviderDefs is a whole-map read-modify-write over the shared
  // defs file, so model upserts must never run concurrently.
  const { getProviderModelDefs, upsertProviderModel } = await import('../user-config.js');
  const out: AutoPullEntry[] = [];
  for (const job of jobs) {
    if (job.mode === 'skipped') {
      out.push({ providerId: job.id, mode: 'skipped', pulled: 0, ...(job.error ? { error: job.error } : {}) });
      continue;
    }
    if (job.mode === 'plugin') {
      // Serial like every other write: a plugin pull fetches AND upserts, and
      // defs writes must never interleave. ADD-ONLY still holds — the plugin's
      // pullModels skips ids already defined in the defs file. A missing
      // plugin surfaces as data; the sweep never throws.
      const { getModelServicePlugin } = await import('../../plugins/host.js');
      const plugin = job.pluginWire ? getModelServicePlugin(job.pluginWire) : undefined;
      if (!plugin?.pullModels) {
        out.push({
          providerId: job.id,
          mode: 'plugin',
          pulled: 0,
          error: `the ${job.pluginWire} plugin is not installed (console /plugins)`,
        });
        continue;
      }
      try {
        const res = await plugin.pullModels(job.id, { pattern: job.pattern, ...(job.apiKey ? { apiKey: job.apiKey } : {}) });
        const body = res.body;
        const failed = body?.success === false || res.httpStatus >= 400;
        const cleared = Number(body?.cleared ?? 0);
        out.push({
          providerId: job.id,
          mode: 'plugin',
          pulled: failed ? 0 : Number(body?.pulled ?? 0),
          ...(!failed && cleared > 0 ? { cleared } : {}),
          ...(failed
            ? { error: String(body?.error ?? body?.reasonCode ?? `HTTP ${res.httpStatus}`) }
            : { skipped: Number(body?.skipped ?? 0) }),
        });
      } catch (err) {
        out.push({
          providerId: job.id,
          mode: 'plugin',
          pulled: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }
    if (job.error) {
      out.push({ providerId: job.id, mode: job.mode, pulled: 0, error: job.error });
      continue;
    }
    const hasNode = Boolean(getProviderNodeById(job.id));
    if (!hasNode) {
      // Unification doctrine: every CONNECTED provider has a defs node (created
      // at connect/bind). A nodeless provider is not connected — nothing to
      // write into, and the sweep never fabricates connections.
      out.push({ providerId: job.id, mode: 'skipped', pulled: 0 });
      continue;
    }
    const existing = getProviderModelDefs(job.id) || {};
    let pulled = 0;
    for (const m of job.models) {
      if (m.id in existing) continue; // ADD-ONLY: maintained defs are source-proof
      if (upsertProviderModel(job.id, m.id, catalogModelToDef(m)).success) pulled++;
    }
    out.push({ providerId: job.id, mode: job.mode, pulled, skipped: job.models.length - pulled });
  }
  return out;
}

/**
 * True when the provider exists in the aggregated catalog AND is not custom —
 * i.e. its sources include the first-party provider catalog (`BUILTIN_SOURCE_ID`;
 * retired spellings are lifted before aggregation, so this never names a dead id).
 * Builtin providers get CATALOG-FIRST pulls: the live /v1/models list of a
 * first-party upstream is bare (ids + display names only), while the catalog
 * carries the curated pricing/limits/modalities the router and console rely on.
 */
export async function isBuiltinCatalogProvider(id: string): Promise<boolean> {
  const { catalogRepository, isCustomProvider } = await import('./repository.js');
  const provider = await catalogRepository.getProvider(id);
  return Boolean(provider && !isCustomProvider(provider));
}

/**
 * Merged pull for BUILTIN providers: static catalog sets the metadata-authoritative
 * base, then a live /v1/models pass (ADD-ONLY, same as everywhere) fills in ids the
 * catalog does not know yet. Both passes only ever write models absent from the
 * defs file, so operator-maintained values stay source-proof regardless of order.
 */
export async function pullMergedModels(id: string, opts: { pattern?: string; ids?: string[]; dryRun?: boolean }): Promise<PullResult> {
  const catalogResult = await pullCatalogModels(id, opts);
  // Catalog failure (not in catalog / no def node): fall through to live-only.
  if (!catalogResult.body.success && !catalogResult.body.status) return catalogResult;
  if (catalogResult.body.hint) return catalogResult; // not-in-catalog etc. — nothing to merge onto
  const { getProviderNodeById, expandEnvTemplate } = await import('../user-config.js');
  const { getCredentialStore } = await import('../credentials/index.js');
  const def = getProviderNodeById(id);
  const store = await getCredentialStore();
  const liveCapable = Boolean(def?.options?.baseURL && (expandEnvTemplate(def?.options?.apiKey) || store.listCredentials(id).some((a) => a.routable)));
  if (!liveCapable) return catalogResult;
  const liveResult = await pullLiveModels(id, opts);
  // Explicit-failure check (=== false): a dryRun preview body carries no
  // `success` key at all — truthiness here would classify a SUCCESSFUL live
  // preview as a dead upstream and drop the merge to catalog-only.
  if (liveResult.body.success === false) {
    // Catalog data already landed (or previewed) — a dead upstream must not
    // erase it; surface the live failure as data alongside the catalog outcome.
    return {
      httpStatus: 200,
      body: { ...catalogResult.body, live: false, liveError: liveResult.body },
    };
  }
  if (opts.dryRun) {
    // Both previews returned matched model lists — union by id, catalog first
    // (its entries carry the richer metadata for shared ids).
    const seen = new Set<string>();
    const models = [...(catalogResult.body.models ?? []), ...(liveResult.body.models ?? [])].filter((m: any) =>
      !seen.has(m.id) ? seen.add(m.id) : false
    );
    return {
      httpStatus: 200,
      body: {
        ...catalogResult.body,
        live: true,
        matched: models.length,
        pullable: models.length,
        models,
      },
    };
  }
  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      success: true,
      live: true,
      pulled: Number(catalogResult.body.pulled ?? 0) + Number(liveResult.body.pulled ?? 0),
      skipped: Number(catalogResult.body.skipped ?? 0) + Number(liveResult.body.skipped ?? 0),
    },
  };
}

/**
 * Pull one provider's models with the automatic live/catalog choice — the SAME
 * dispatch the console pull route and the periodic scheduler use. Shared so the
 * create route can opportunistically top up a brand-new provider in one gesture.
 * Builtin (first-party catalog) providers take the merged catalog+live path:
 * catalog sets the authoritative metadata base, live only tops up new ids.
 */
export async function autoPullProvider(
  id: string,
  opts: { pattern?: string; ids?: string[]; dryRun?: boolean } = {}
): Promise<PullResult> {
  const { getProviderNodeById, expandEnvTemplate } = await import('../user-config.js');
  const { getCredentialStore } = await import('../credentials/index.js');
  const def = getProviderNodeById(id);
  // Plugin-provided model-service wire: the model source is the plugin's own
  // pullModels() — a plain /models GET cannot exist on this transport class.
  const { primaryProtocol, normalizeProtocols } = await import('../../providers/protocols-field.js');
  const protocols = normalizeProtocols(def?.protocols ?? def?.package ?? def?.npm);
  const npmWire = protocols.length > 0 ? wireFor(primaryProtocol(protocols)) : 'unroutable';
  if (isPluginWire(npmWire)) {
    // The executor's wire id is also the protocol id a plugin labels its own
    // model list with, so the message names the wire the def resolved to.
    const { getModelServicePlugin } = await import('../../plugins/host.js');
    const plugin = getModelServicePlugin(npmWire);
    if (!plugin?.pullModels) {
      return { httpStatus: 400, body: { success: false, error: `the ${npmWire} plugin is not installed (console /plugins)` } };
    }
    // A plugin pull IS a credential-bearing call: it asks the vendor for the
    // model list, and that list belongs to whichever account is active. Without
    // the key here, a provider authorized only in the console could never fill
    // its own catalog. Same rule as the sweep and the live pull: inline template
    // first, then the store's active row. The machine-login marker is not a
    // secret (it would sign the request with `ocr:machine` and 401), so it is
    // treated as "no key" here exactly as in the sweep and the live pull.
    const pullStore = await getCredentialStore();
    const storedPullKey = pullStore.resolveKey(id)?.key;
    const pullKey = expandEnvTemplate(def?.options?.apiKey) ||
      (storedPullKey && !isMachineLoginValue(storedPullKey) ? storedPullKey : undefined);
    return plugin.pullModels(id, { ...opts, ...(pullKey ? { apiKey: pullKey } : {}) });
  }
  // B4: live capability keyed on the BOUND store (pullLiveModels resolves the
  // same way — one source, no live/catalog branch mismatch). P3-5: capability
  // only — listCredentials is masked, no raw key ever enters here.
  const store = await getCredentialStore();
  const inlineKey = expandEnvTemplate(def?.options?.apiKey);
  const liveCapable = Boolean(def?.options?.baseURL && (inlineKey || store.listCredentials(id).some((a) => a.routable)));
  if (await isBuiltinCatalogProvider(id)) {
    return liveCapable ? pullMergedModels(id, opts) : pullCatalogModels(id, opts);
  }
  return liveCapable ? pullLiveModels(id, opts) : pullCatalogModels(id, opts);
}

export interface ConnectedProviderBook {
  /** True when this call created the provider's defs node. */
  nodeCreated: boolean;
  /** Model defs written by the auto-fill (0 when the node already had models). */
  pulled: number;
  /** Best-effort fill failure — never fails the connect, surfaces as data. */
  fillError?: string;
}

/**
 * Connect-time doctrine: EVERY connected provider owns a defs node whose
 * models are the provider's universe. Called after a credential lands
 * (console connect, provider create, boot bind sweep):
 *
 *  1. Node absent → create it, seeding the effective baseURL from the explicit
 *     override or the aggregated catalog record (so live pull works uniformly —
 *     the historical credential-only class had no node to carry one).
 *  1b. Node PRESENT but carrying no `baseURL` → seed the same effective
 *     baseURL into it. This is not cosmetic: the boot bind deliberately creates
 *     BARE nodes (it must never wait on the aggregation), so on a hard cutover
 *     every legacy store-backed provider arrives here with a baseURL-less node,
 *     and the documented recovery gesture (re-connect without retyping the
 *     baseURL) would otherwise leave the node permanently unable to live-pull.
 *  2. Node has no models yet → auto-fill: live /v1/models first (baseURL +
 *     store key), static catalog fallback. A node that already has models is
 *     operator-owned truth — never re-filled here.
 *
 * Best-effort end to end: fill failures ride `fillError`, the caller's own
 * operation (connect/create/bind) always succeeds.
 */
export async function ensureConnectedProviderBook(
  id: string,
  opts: { baseURL?: string } = {}
): Promise<ConnectedProviderBook> {
  const { getProviderNodeById, getProviderModelDefs, upsertProviderDef } = await import('../user-config.js');
  let nodeCreated = false;
  // NOTE: getProviderNodeById reads the NORMALIZED view, which drops retired-
  // shape nodes (Decision 9) — a connect on such a provider deliberately
  // rebuilds it from the catalog (the key just went to the store; the boot
  // exclusion asked the operator to migrate). The bind sweep, by contrast,
  // checks the RAW file and never resurrects (see factory.ts).
  const existing = getProviderNodeById(id);
  // The catalog lookup is only paid for when a baseURL/name is actually needed
  // (node absent, or present-but-baseless) — an operator-owned node needs no
  // network on this path.
  let catalogName: string | undefined;
  let catalogProtocols: string[] | undefined;
  let catalogBase: string | undefined;
  if ((!existing || !existing.options?.baseURL) && !opts.baseURL) {
    try {
      const { catalogRepository } = await import('./repository.js');
      const rec = await catalogRepository.getProvider(id);
      catalogName = rec?.name;
      catalogProtocols = rec?.protocols;
      catalogBase = rec?.baseURL || rec?.api;
    } catch {
      // catalog unavailable → node without baseURL; catalog-path fill still applies
    }
  }
  if (!existing) {
    const up = upsertProviderDef({ id, name: catalogName, protocols: catalogProtocols, baseURL: opts.baseURL || catalogBase });
    if (!up.success) return { nodeCreated: false, pulled: 0, fillError: up.error };
    nodeCreated = true;
  } else if (!existing.options?.baseURL) {
    // Baseless node (the bind sweep's shape). Merging, not rebuilding: every
    // other slot the operator owns (name/protocols/headers/models/env/canonical/body)
    // rides through untouched.
    const baseURL = opts.baseURL || catalogBase;
    if (baseURL) {
      const up = upsertProviderDef({
        id,
        name: existing.name,
        protocols: existing.protocols,
        baseURL,
        headers: existing.options?.headers,
        models: existing.models,
        options: existing.options,
        env: existing.env,
        canonical: existing.canonical,
        body: existing.body,
      });
      if (!up.success) return { nodeCreated: false, pulled: 0, fillError: up.error };
    }
  }
  if (Object.keys(getProviderModelDefs(id) ?? {}).length > 0) {
    return { nodeCreated, pulled: 0 }; // operator-owned models — never re-filled
  }
  let res = await autoPullProvider(id, {});
  if (!res.body?.success) {
    // The static catalog is a FALLBACK, not a success. Keeping its `pulled: 0`
    // and dropping the live error would report "connected, 0 models, no problem"
    // for a lane that actually answered 401 — the operator would have no idea the
    // account was rejected. The live failure stays primary; a fallback that found
    // nothing is reported as that failure, not as an empty-but-happy result.
    const liveError = String(res.body?.error ?? 'model auto-fill failed');
    const fallback = await pullCatalogModels(id, {});
    const fallbackPulled = fallback.body?.pulled ?? 0;
    return {
      nodeCreated,
      pulled: fallbackPulled,
      ...(fallbackPulled > 0 ? {} : { fillError: liveError }),
    };
  }
  return { nodeCreated, pulled: res.body?.pulled ?? 0 };
}
