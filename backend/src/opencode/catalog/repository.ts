import { createHash } from 'node:crypto';
import { OpenCodeConnector } from '../connector.js';
import { listConfigProviders, getProviderNodeById } from '../user-config.js';
import { getProviderDefsPath } from '../provider-defs.js';
import { providerLogosSignature, providerLogoApiPath } from '../provider-logos.js';
import { BUILTIN_SOURCE_ID, type CatalogConfig, type CatalogSourceConfig, type SourceMapConfig } from '../../config/types.js';
import {
  CATALOG_FETCH_TIMEOUT_MS,
  CATALOG_SYNC_INTERVAL_MIN_MS,
  CATALOG_SYNC_RETRY_MS,
  DEFAULT_CATALOG_SYNC_INTERVAL_MS,
} from '../../config/defaults.js';
import {
  resolveSources,
  parseByType,
  isKnownSourceType,
  isRetiredBaselineRow,
  liftRetiredSourceTags,
  RETIRED_BASELINE_ROWS,
  type RemoteSourceDef,
  type ParsedSource,
} from './sources/registry.js';
import { modelsDevLogoUrl } from './sources/models-dev.js';
import { readCacheFile, retireCacheFile, writeCacheFile } from './cache.js';
import { readOverridesStore, getOverridesStorePath } from './overrides-store.js';
import { proxiedFetch } from '../../utils/proxy.js';
import { CATALOG_USER_AGENT } from './constants.js';
import { poolRefreshHookReady, requestPoolRefresh, runPoolRefresh } from '../../providers/pool-refresh.js';
import { loadConfig, getConfigPath } from '../../config/index.js';
import { readOcrStore, writeOcrStore, getOcrStorePath } from './ocr-store.js';
import { ocrCredentialsFile } from '../credentials/paths.js';
import fs from 'node:fs';
import { localLogoApiPath } from './logos.js';
import type { CatalogModel, CatalogProviderRecord, CatalogSourceId } from './types.js';

/**
 * Config-driven multi-source catalog aggregator.
 *
 * Remote sources are declared in config.yaml (`catalog.sources`) — id/type/url/
 * enabled/priority — and dispatched through the normalizer registry. Adding a
 * source of a known type requires zero code changes.
 *
 * Merge semantics (fill-missing-only): sources are processed in ascending
 * `priority` — the mandatory baseline (models.dev) first, then extension sources.
 * Config definitions are established before all remotes, so they win by order.
 * A later source may only fill fields that are
 * absent / empty / zero; non-blank values are never overwritten. Every
 * provider/model keeps the `source` marker of its creating source.
 *
 * A DISABLED source is excluded from the aggregation (and from auto-sync)
 * entirely — its payload stays available to the console data viewer, and
 * manual refresh keeps working (updating only its per-source cache/view).
 */

const SERVICE_TTL_MS = 5 * 60 * 1000;
/** OpenRouter's official brand glyph (verified 200). */
const OPENROUTER_BRAND_LOGO = 'https://openrouter.ai/brand/v2/openrouter-glyph-light.svg';

/**
 * A value a later source may fill: absent, empty, or zero. Anything else is
 * "already known" and never overwritten — first non-blank value wins.
 */
export function isBlank(v: any): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (typeof v === 'number') return v === 0;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

function isPlainObject(v: any): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Shape check: a cached payload must look like a ParsedSource (providers and/or models arrays). */
function looksLikeParsed(v: unknown): v is ParsedSource {
  return Boolean(
    v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    (Array.isArray((v as any).providers) || Array.isArray((v as any).models))
  );
}

/**
 * Fill-missing-only value merge: blank base → overlay; blank overlay → base;
 * two plain objects → recurse (nested containers like `cost`/`limit` merge per
 * field); otherwise the first non-blank value wins.
 */
export function mergeFillMissing(base: any, overlay: any): any {
  if (isBlank(base)) return overlay;
  if (isBlank(overlay)) return base;
  if (isPlainObject(base) && isPlainObject(overlay)) {
    const out: any = { ...base };
    for (const [k, v] of Object.entries(overlay)) out[k] = mergeFillMissing(base[k], v);
    return out;
  }
  return base;
}

/**
 * One model entry the aggregate OWNS. `aggregate()` writes onto the entries it
 * produces — step 3d assigns inherited `cost` / `limit` / `name` / `modalities` /
 * `tool_call` / `reasoning`, step 3e assigns the override-plane fields — and those
 * entries are reached straight out of a source payload (`unified.set(md.id,
 * { ...md, models: md.models })`). Without a copy here the writes land inside
 * `remote.parsed`, so the console's source view (`sourceData`) displays
 * gateway-inherited values as source data, an override that is later REMOVED never
 * reverts while the upstream bytes are stable, and the content digest makes that
 * permanent: `applyRemote` keeps the previous payload on an unchanged digest instead
 * of replacing it, which is exactly what the rebuild-avoidance gate is for.
 *
 * The sub-objects are copied too, shallowly: 7,800 entries x 3 small objects is
 * nothing next to the aggregation that already copies every one of them into the
 * cross-provider index. The scope is the PAYLOAD: a field a later step fills in from
 * a config overlay (`mergeFillMissing` returns the overlay value by reference when the
 * base field is blank) still points at the parsed `providers.json` node, so aggregate
 * steps must keep ASSIGNING onto model entries rather than mutating them in place.
 */
function ownModel(m: CatalogModel): CatalogModel {
  return {
    ...m,
    cost: m.cost ? { ...m.cost } : m.cost,
    limit: m.limit ? { ...m.limit } : m.limit,
    modalities: m.modalities ? { ...m.modalities } : m.modalities,
  };
}

/** The whole model list of a source payload, copied for the aggregate to own. */
function ownModels(models: CatalogModel[]): CatalogModel[] {
  return models.map(ownModel);
}

/**
 * Extension sources may only ENRICH existing model entries (fill-missing per
 * field) — never add new ones. The model universe is defined by config + the
 * builtin baseline; anything else is an overlay, not a source of truth.
 */
export function fillOnlyModels(base: CatalogModel[], overlay: CatalogModel[], locked?: Set<string>): CatalogModel[] {
  if (overlay.length === 0 || base.length === 0) return base;
  const byId = new Map(overlay.map((m) => [m.id, m]));
  return base.map((b) => (byId.has(b.id) ? mergeModels([b], [byId.get(b.id)!], locked)[0] : b));
}

/**
 * Union-merge model lists by id with fill-missing-only semantics: the first
 * source to set a field owns it (undefined / '' / 0 / empty container count as
 * unset); later sources only fill blanks, recursing into nested objects
 * (`cost`, `limit`). `source` stays the creating source.
 *
 * `locked` (catalog.lockedModels, bare model ids): a locked id that ALREADY has
 * a base entry is skipped entirely by overlays — its locally maintained values
 * stand as-is, INCLUDING explicit zeros (which fill-missing would otherwise
 * treat as unset and backfill from a remote source).
 */
export function mergeModels(base: CatalogModel[], overlay: CatalogModel[], locked?: Set<string>): CatalogModel[] {
  const byId = new Map<string, CatalogModel>();
  for (const m of base) byId.set(m.id, m);
  for (const m of overlay) {
    const existing = byId.get(m.id);
    if (!existing) {
      // An overlay-only entry joins the aggregate as a COPY: the payload it came from
      // stays pristine (see `ownModel`).
      byId.set(m.id, ownModel(m));
      continue;
    }
    if (locked?.has(m.id)) continue;
    const ocr: any = { ...existing };
    for (const [k, v] of Object.entries(m)) {
      if (k === 'source') continue;
      ocr[k] = mergeFillMissing((existing as any)[k], v);
    }
    byId.set(m.id, ocr as CatalogModel);
  }
  return Array.from(byId.values());
}

/**
 * Is this provider CUSTOM (console badge)? DYNAMIC, never stored: a provider is
 * custom iff it is NOT covered by a curated provider catalog. Self-declared
 * relays and catalog-unknown ids are custom; anything the baseline books cover
 * is not, no matter how it connected. Exported so the rule has ONE definition
 * and one test.
 */
export function isCustomProvider(rec: { sources: readonly CatalogSourceId[] }): boolean {
  // ONE id, no alias list here: retired baseline spellings are lifted at the read
  // boundary (`applyRemote` → `sources/registry.ts:liftRetiredSourceTags`), so a replayed
  // pre-rename cache arrives canonical and every consumer tests the live id only.
  return !rec.sources.includes(BUILTIN_SOURCE_ID);
}

function addSource(sources: CatalogSourceId[], s: CatalogSourceId): CatalogSourceId[] {
  return sources.includes(s) ? sources : [...sources, s];
}

interface ServiceProbe {
  available: boolean;
  baseURLs: Map<string, string>;
}

interface RemoteState {
  def: RemoteSourceDef;
  parsed: ParsedSource;
  origin: 'network' | 'cache' | 'stale' | 'none';
  /** last successful sync (epoch ms) — fetch time from network, write time from cache */
  fetchedAt?: number;
  lastError?: string;
  /** sha256 of the NORMALIZED payload — content identity (see `applyRemote`) */
  digest: string;
}

/** Console view of one catalog source: config def joined with its live sync state. */
export interface CatalogSourceView {
  id: string;
  type: CatalogSourceConfig['type'];
  url: string;
  enabled: boolean;
  priority: number;
  /** mandatory baseline (models.dev) — locked against removal/disabling */
  builtin: boolean;
  origin: RemoteState['origin'];
  fetchedAt?: number;
  lastError?: string;
  /** provider + model records currently ocr from this source */
  records: number;
}

/**
 * Content identity of one source's payload. Hashed over the NORMALIZED records, not
 * the raw body: a re-formatted or re-ordered response that yields the same providers
 * and models is not a change, and the aggregation would rewrite it identically.
 */
function payloadDigest(parsed: ParsedSource): string {
  return createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
}

function positiveNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Fill-missing catalog facts from one candidate row (shared by cross-provider
 * bare-id inheritance and live-pull enrichment). Own values always win; a
 * `variants` declaration is never inherited, and an input-only limit survives
 * because cleanup only drops a limit with no key left.
 */
export function inheritCatalogModelFacts(target: CatalogModel, hit: CatalogModel): void {
  const costKeys: Array<'input' | 'output' | 'cache_read' | 'cache_write'> = [];
  for (const key of ['input', 'output', 'cache_read', 'cache_write'] as const) {
    if (positiveNumber(target.cost?.[key]) === undefined && positiveNumber(hit.cost?.[key]) !== undefined) {
      costKeys.push(key);
    }
  }
  if (costKeys.length > 0) {
    const cost = { ...(target.cost ?? {}) };
    for (const key of costKeys) cost[key] = positiveNumber(hit.cost?.[key]);
    target.cost = cost;
  }
  const limitKeys: Array<'context' | 'input' | 'output'> = [];
  for (const key of ['context', 'input', 'output'] as const) {
    if (positiveNumber(target.limit?.[key]) === undefined && positiveNumber(hit.limit?.[key]) !== undefined) {
      limitKeys.push(key);
    }
  }
  if (limitKeys.length > 0) {
    const limit = { ...(target.limit ?? {}) };
    for (const key of limitKeys) limit[key] = positiveNumber(hit.limit?.[key]);
    target.limit = limit;
  }
  const fillInput = !target.modalities?.input?.length && hit.modalities?.input?.length;
  const fillOutput = !target.modalities?.output?.length && hit.modalities?.output?.length;
  if (fillInput || fillOutput) {
    target.modalities = {
      ...(target.modalities ?? {}),
      ...(fillInput ? { input: [...hit.modalities!.input!] } : {}),
      ...(fillOutput ? { output: [...hit.modalities!.output!] } : {}),
    };
  }
  if (target.tool_call === undefined && hit.tool_call !== undefined) target.tool_call = hit.tool_call;
  if (target.reasoning === undefined && hit.reasoning !== undefined) target.reasoning = hit.reasoning;
  if (target.attachment === undefined && hit.attachment !== undefined) target.attachment = hit.attachment;
  if (target.temperature === undefined && hit.temperature !== undefined) target.temperature = hit.temperature;
  if (target.structured_output === undefined && hit.structured_output !== undefined) {
    target.structured_output = hit.structured_output;
  }
  if (target.reasoningDisableable === undefined && hit.reasoningDisableable !== undefined) {
    target.reasoningDisableable = hit.reasoningDisableable;
  }
  if (target.reasoningOptions === undefined && hit.reasoningOptions !== undefined) {
    target.reasoningOptions = hit.reasoningOptions.map((row) => ({
      ...row,
      ...(Array.isArray((row as { values?: unknown[] }).values)
        ? { values: [...(row as { values: unknown[] }).values] }
        : {}),
    })) as CatalogModel['reasoningOptions'];
  }
  if (target.defaultEffort === undefined && hit.defaultEffort !== undefined) target.defaultEffort = hit.defaultEffort;
  if (target.interleaved === undefined && hit.interleaved !== undefined) target.interleaved = { ...hit.interleaved };
  if (target.status === undefined && hit.status !== undefined) target.status = hit.status;
  if (!target.name && hit.name) target.name = hit.name;
  if (target.type === undefined && hit.type !== undefined) target.type = hit.type;
}

/** Drop empty cost/limit ledgers after fill-missing inheritance. */
export function pruneEmptyCatalogFacts(model: CatalogModel): void {
  if (model.cost && !Object.values(model.cost).some((value) => value !== undefined)) delete model.cost;
  if (
    model.limit &&
    model.limit.context === undefined &&
    model.limit.input === undefined &&
    model.limit.output === undefined
  ) {
    delete model.limit;
  }
}

/** Facts auto tier membership reads. A price/window/capability change with no
 *  new model id must still rebuild registrations — otherwise auto pools keep
 *  ranking yesterday's catalog. */
export function catalogFactsSignature(providers: CatalogProviderRecord[] | null): string {
  if (!providers) return '';
  const rows: string[] = [];
  for (const rec of providers) {
    rows.push(JSON.stringify(['provider', rec.id, rec.api ?? '', rec.baseURL ?? '', rec.protocols ?? null]));
    for (const model of rec.models) {
      rows.push(JSON.stringify([
        rec.id,
        model.id,
        model.name ?? '',
        model.cost?.input ?? '',
        model.cost?.output ?? '',
        model.cost?.cache_read ?? '',
        model.cost?.cache_write ?? '',
        model.limit?.context ?? '',
        model.limit?.input ?? '',
        model.limit?.output ?? '',
        model.tool_call ?? '',
        model.status ?? '',
        model.reasoning ?? '',
        model.reasoningDisableable ?? '',
        model.reasoningOptions ?? null,
        model.defaultEffort ?? '',
        model.type ?? '',
        model.disabled ?? '',
        model.attachment ?? '',
        model.temperature ?? '',
        model.modalities ?? null,
        model.structured_output ?? '',
        model.interleaved ?? null,
        model.protocols ?? null,
        model.variants ?? null,
      ]));
    }
  }
  return rows.sort().join('|');
}

/** Throw helper carrying an HTTP status for console routes. */
function sourceError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

export class CatalogRepository {
  private remote = new Map<string, RemoteState>();
  private serviceProbe: ServiceProbe | null = null;
  private serviceProbedAt = 0;
  private timer?: NodeJS.Timeout;
  /** `stop()` ran: an in-flight pass must not schedule a successor (see `syncTick`). */
  private stopped = false;
  /** epoch ms of the scheduled pass; 0 = not started (the ladder is per-pass, so the
   *  next run is NOT always `now + syncIntervalMs` — see `scheduleTick`) */
  private nextTickAt = 0;
  private connector: OpenCodeConnector | null = null;
  private sources: RemoteSourceDef[] = resolveSources();
  private intervalMs = DEFAULT_CATALOG_SYNC_INTERVAL_MS;
  /** Last catalog-facts signature; a change rebuilds the live pool. */
  private lastAutoFactsSig = '';
  private started = false;
  // Static ocr-catalog store (catalog/ocr.json): the repository RUNS on
  // this materialized aggregation. list() serves the in-memory copy; a rebuild
  // happens only when a source sync lands NEW CONTENT or the signature
  // (config/defs mtimes + source defs + per-source payload digests + locked ids)
  // drifts — then the store is rewritten. An unchanged revalidation writes nothing.
  private ocr: CatalogProviderRecord[] | null = null;
  private ocrDirty = true;
  private ocrSig = '';

  /**
   * Apply config before start(). If `catalog.sources` is empty/omitted the
   * built-in defaults (openrouter, models.dev) are used.
   */
  applyConfig(catalog?: CatalogConfig): this {
    if (this.started) return this;
    // The floor applies to EVERY read of the knob, not just the console route: a pass
    // re-dials every enabled source AND the same value is the per-source freshness
    // window, so a hand-edited `syncIntervalMs: 5000` would hammer the origin and serve
    // nothing but cache-busted fetches. `intervalMs` is therefore always >= the floor.
    const configured = catalog?.syncIntervalMs;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
      this.intervalMs = Math.max(CATALOG_SYNC_INTERVAL_MIN_MS, Math.floor(configured));
    }
    this.sources = resolveSources(catalog?.sources);
    return this;
  }

  /** Test hook: drop all singleton state (timer, remote caches, sources,
   *  materialized store) so a test process can boot a fresh catalog against
   *  its own mocks. Production code never calls this. */
  resetForTests(): void {
    this.stop();
    this.remote.clear();
    this.sources = resolveSources();
    this.intervalMs = DEFAULT_CATALOG_SYNC_INTERVAL_MS;
    this.started = false;
    this.stopped = false;
    this.ocr = null;
    this.ocrDirty = true;
    this.ocrSig = '';
    this.nextTickAt = 0;
    this.serviceProbe = null;
    this.serviceProbedAt = 0;
  }

  /** Boot-time sync of every enabled source + periodic refresh. */
  async start(): Promise<void> {
    this.started = true;
    this.stopped = false;
    await Promise.all(this.enabledSources().map((def) => this.syncRemote(def)));
    // Disabled sources: hydrate the console viewer from their per-source disk
    // cache WITHOUT network — disabled means no auto-sync/aggregation, not
    // data loss; manual refresh stays available.
    for (const def of this.sources.filter((s) => !s.enabled)) {
      const cached = readCacheFile<ParsedSource>(`catalog/${def.id}`);
      if (looksLikeParsed(cached?.data) && cached) {
        this.applyRemote(def, cached.data, 'cache', cached.fetchedAt);
      }
    }
    // A boot revalidation that left any source on stale/absent data is retried in
    // the retry window, not a full period later.
    this.scheduleTick(this.nextDelayMs());
    // Materialize / load the static ocr store up front — if it exists and the
    // signature matches, boot runs on it with zero aggregation.
    await this.ensureOcrStore().catch(() => undefined);
    this.lastAutoFactsSig = catalogFactsSignature(this.ocr);
    console.log(`[OCR] Catalog store: ${this.ocrLoadOrigin} (${this.ocr?.length ?? 0} providers) — ${getOcrStorePath()}`);
    // Auto-pull models for custom providers in the background (ADD-ONLY,
    // gated by catalog.autoPullModels + the per-provider autoPullPatterns
    // whitelist) — boot completes without waiting for it. The boot fire waits
    // for the plugin host's first load: catalog start precedes
    // loadInstalledPlugins(), and a plugin-owned wire answers the pull through
    // its own pullModels() — sweeping first would read every plugin wire as
    // "plugin is not installed".
    void (async () => {
      const { pluginsReady } = await import('../../plugins/host.js');
      await pluginsReady;
      await this.autoPullSafely();
    })();
  }

  /** Auto-pull sweep with full failure containment (scheduler + boot hook). */
  private async autoPullSafely(): Promise<void> {
    try {
      const { autoPullProviderModels } = await import('./auto-pull.js');
      const results = await autoPullProviderModels();
      const pulled = results.reduce((n, r) => n + r.pulled, 0);
      if (pulled > 0) {
        console.log(`[OCR] Auto model pull: +${pulled} models across ${results.filter((r) => r.pulled > 0).length} providers`);
        // The defs file just changed — resync the live pool so the new models
        // are routable (and visible in the matrix) without a restart/console hit.
        requestPoolRefresh();
      }
      // Stale `disabled` flags cleared on defined models change the defs file
      // with no new model — the pool must resync too, or a previously hidden
      // model stays excluded from routing until the next restart.
      const cleared = results.reduce((n, r) => n + (r.cleared ?? 0), 0);
      if (cleared > 0) {
        console.log(`[OCR] Auto model pull: cleared stale hidden flags on ${cleared} model(s)`);
        if (pulled === 0) requestPoolRefresh();
      }
    } catch (err) {
      // best effort — next sync period retries, but say so: a wire that throws on
      // every sweep would otherwise look like a provider with no new models.
      console.warn(`[OCR] Auto model pull: sweep failed (${err instanceof Error ? err.message : String(err)}) — retrying next period`);
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.nextTickAt = 0;
    this.stopped = true;
  }

  /**
   * The ONE place the ladder's next delay is decided: a pass that left the aggregate
   * behind (any source on stale cache or on nothing — `isDegraded`) comes back in
   * `CATALOG_SYNC_RETRY_MS`, a clean one on the configured period. Boot's first pass and
   * every scheduled successor read the same rule, so the two can never drift.
   */
  private nextDelayMs(): number {
    return this.isDegraded() ? CATALOG_SYNC_RETRY_MS : this.intervalMs;
  }

  private enabledSources(): RemoteSourceDef[] {
    return this.sources.filter((s) => s.enabled);
  }

  /** The effective period (floor applied) — reported by the sources view so the
   *  console shows what the repository RUNS on, not what the file says. */
  get syncInterval(): number {
    return this.intervalMs;
  }

  /**
   * Schedule the next pass. SELF-CHAINING (a timeout, not `setInterval`)
   * because the delay is decided per pass: `CATALOG_SYNC_RETRY_MS` after a degraded
   * pass, the configured period after a clean one, always capped by the period so a
   * short user setting is never lengthened. Unref'd: an idle gateway still exits, and
   * a long sleep resumes on the next fire rather than in a burst.
   */
  private scheduleTick(delayMs = this.intervalMs): void {
    // The ONE stop latch for the ladder. Every caller can race an in-flight network pass:
    // `start()` schedules after its boot sync, `syncTick()` after its pass, and
    // `setSyncInterval()` while the repository may already be torn down by `stop()` (which
    // leaves `started` true). Refusing here — the only place a timer is set — means a stopped
    // repository can never be resurrected by whichever await lands last, and `nextSyncAt`
    // stays 0, which is what the console reports as "not scheduled".
    if (this.stopped) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.nextTickAt = 0;
      return;
    }
    clearTimeout(this.timer);
    // No extra floor here: `applyConfig`/`setSyncInterval` keep `intervalMs` at or above
    // `CATALOG_SYNC_INTERVAL_MIN_MS`, and the retry window is a constant above it too,
    // so the capped delay can never fall below the floor.
    const ms = Math.min(delayMs, this.intervalMs);
    this.nextTickAt = Date.now() + ms;
    this.timer = setTimeout(() => void this.syncTick(), ms);
    this.timer.unref();
  }

  /** Epoch ms of the scheduled pass (0 = stopped). Exposed because the ladder is not
   *  derivable from `syncIntervalMs` alone — a degraded source comes back sooner. */
  get nextSyncAt(): number {
    return this.nextTickAt;
  }

  /**
   * Is the SERVED AGGREGATE behind? A required (baseline) source on stale cache or on
   * nothing at all is degraded — most of the model universe came from there. A
   * non-required source that fell back to its OWN cache is not: the aggregate still
   * carries that source's records, the per-source row reports the `warn`, and serving
   * them is exactly what stale-while-revalidate means. One that contributed NOTHING is.
   * This verdict also picks the scheduler delay (see `syncTick`).
   */
  private isDegraded(): boolean {
    return this.enabledSources().some((d) => {
      const st = this.remote.get(d.id);
      if (!st) return false;
      const empty = st.origin === 'none' && !!st.lastError;
      return d.id === BUILTIN_SOURCE_ID ? st.origin === 'stale' || empty : empty;
    });
  }

  /**
   * One scheduler pass: revalidate every enabled source, rebuild the store, then run
   * the auto-pull sweep, and schedule the next one (sooner when anything is degraded).
   * The scheduled timer calls this; it is public so a test can drive exactly one pass
   * instead of waiting out a day, and it never rejects — a failed pass must not break
   * the ladder. A pass still running when `stop()` lands must not resurrect it either.
   */
  async syncTick(): Promise<'healthy' | 'degraded'> {
    try {
      await Promise.all(this.enabledSources().map((def) => this.syncRemote(def)));
      await this.ensureOcrStore();
      await this.refreshPoolsIfFactsChanged();
      await this.autoPullSafely();
    } catch (err) {
      console.warn(`[OCR] Catalog sync tick: rebuild failed (${err instanceof Error ? err.message : String(err)})`);
    }
    const verdict = this.isDegraded() ? 'degraded' : 'healthy';
    this.scheduleTick(this.nextDelayMs());
    return verdict;
  }

  /** Hot-apply a new auto-sync period (ms) — reschedules the ladder at once. */
  setSyncInterval(ms: number): void {
    if (!Number.isFinite(ms) || ms < CATALOG_SYNC_INTERVAL_MIN_MS) {
      throw sourceError(400, `syncIntervalMs must be a number >= ${CATALOG_SYNC_INTERVAL_MIN_MS} (1 minute)`);
    }
    this.intervalMs = Math.floor(ms);
    if (this.started) this.scheduleTick();
  }

  get lastSyncOrigin(): string {
    return this.sources
      .map((def) => `${def.id}:${this.remote.get(def.id)?.origin ?? 'none'}`)
      .join(', ');
  }

  /**
   * Cache names a previous build used for THIS row's payload, and that nothing in this
   * build reads: the pre-restructure flat name (`catalog-v2-<id>.json`; the baseline row
   * was id `builtin` back then) and, for the baseline, the nested name of every retired
   * baseline id (`catalog/opencode.json`). A nested name a RESOLVED row owns is excluded —
   * an operator may run a mirror row named after a retired baseline, and that file is that
   * row's live cache, not garbage.
   */
  private staleCacheNames(def: RemoteSourceDef, cacheName: string): string[] {
    // Newest era FIRST, because `syncRemote` breaks an equal `fetchedAt` by list order (a
    // stable sort): the nested name of a retired baseline id is a later build's payload
    // than the pre-restructure flat one.
    const names: string[] = [];
    if (def.id === BUILTIN_SOURCE_ID) {
      // `slice(1)` skips the FIRST retired row: that era predates nested naming, so it wrote
      // only the flat file (pushed below) and a nested `catalog/builtin.json` never existed.
      // Reversed because `RETIRED_BASELINE_ROWS` is oldest-first and the tie-break wants the
      // newest era, so appending a future rename keeps this list correct.
      for (const retired of RETIRED_BASELINE_ROWS.slice(1).reverse()) {
        if (retired.id === BUILTIN_SOURCE_ID || this.sources.some((s) => s.id === retired.id)) continue;
        names.push(`catalog/${retired.id}`);
      }
      // Same ownership rule as the nested names: an operator row literally id'd `builtin`
      // reads that file as ITS stale cache (`staleCacheNames` hands it back in the other
      // branch), so the baseline must not race it for the payload.
      if (!this.sources.some((s) => s.id === 'builtin')) names.push('catalog-v2-builtin');
    } else {
      names.push(`catalog-v2-${def.id}`);
    }
    return names.filter((n) => n !== cacheName);
  }

  private async syncRemote(def: RemoteSourceDef, force = false): Promise<void> {
    // Per-source cache: ~/.cache/omnicell-router/catalog/<sourceId>.json
    const cacheName = `catalog/${def.id}`;
    let cached = readCacheFile<ParsedSource>(cacheName);
    // One-shot migration of payload a PREVIOUS build cached under a name this build does
    // not read (see `staleCacheNames`). This is not cosmetic: the cache is keyed by the
    // RESOLVED row id, so on the first boot after a baseline rename the retired file is
    // the ONLY catalog an offline install has — replaying it forward is what keeps the
    // baseline serving models instead of degrading the pass to `origin: 'none'`.
    if (!cached) {
      const found = this.staleCacheNames(def, cacheName)
        .map((name) => ({ state: readCacheFile<ParsedSource>(name) }))
        .filter((e) => e.state?.data)
        .sort((a, b) => (b.state?.fetchedAt ?? 0) - (a.state?.fetchedAt ?? 0))[0];
      if (found?.state?.data && looksLikeParsed(found.state.data)) {
        // Lifted BEFORE the copy: a read path must not re-emit a retired spelling either,
        // so the cache this build writes carries canonical provenance tags. Only a payload
        // THIS build can serve is copied forward — an unreadable shape (a pre-restructure
        // bare array) must not create a successor, because that would license the sweep
        // below to delete the only file the install holds.
        writeCacheFile(cacheName, liftRetiredSourceTags(found.state.data));
        cached = found.state;
      }
    }
    // Those names are unreachable from here on (~9 MB of them for the baseline), so they
    // do not stay in the cache directory. `retireCacheFile` only removes one once the
    // successor is actually on disk, so an install that has fetched nothing yet — or cannot
    // write its cache at all — keeps the only payload it has.
    for (const name of this.staleCacheNames(def, cacheName)) retireCacheFile(name, cacheName);
    // Shape validation: pre-repository caches stored a bare array and
    // must NOT be treated as a valid ParsedSource.
    const cachedValid = looksLikeParsed(cached?.data);
    // `force` (manual console refresh) bypasses the freshness window and always
    // re-fetches from the network.
    const fresh = !force && cachedValid && cached && Date.now() - cached.fetchedAt < this.intervalMs;

    if (fresh && cached) {
      this.applyRemote(def, cached.data, 'cache', cached.fetchedAt);
      return;
    }

    try {
      const res = await proxiedFetch(def.url, {
        signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
        headers: { 'User-Agent': CATALOG_USER_AGENT },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = parseByType(def.type, await res.json(), def.map);
      if (!parsed) throw new Error(`no normalizer registered for type '${def.type}'`);
      const nonEmpty = (parsed.providers?.length || parsed.models?.length || 0) > 0;
      if (nonEmpty) writeCacheFile(cacheName, parsed);
      this.applyRemote(def, parsed, nonEmpty ? 'network' : 'none', Date.now(), nonEmpty ? undefined : 'payload contained no records');
    } catch (err: any) {
      const message = err?.message || String(err);
      // `lastError` only reaches the console page, so an unattended box can sit on
      // a degraded source for a whole sync period without a trace in the log.
      if (cachedValid && cached) {
        console.warn(
          `[OCR] Catalog source '${def.id}': revalidate failed (${message}) — serving cache from ${new Date(cached.fetchedAt!).toISOString()}`
        );
        this.applyRemote(def, cached.data, 'stale', cached.fetchedAt, message);
      } else {
        console.warn(`[OCR] Catalog source '${def.id}': sync failed (${message}) — no cache to fall back to`);
        this.applyRemote(def, {}, 'none', undefined, message);
      }
    }
  }

  private applyRemote(
    def: RemoteSourceDef,
    raw: ParsedSource,
    origin: RemoteState['origin'],
    fetchedAt?: number,
    lastError?: string,
  ): void {
    // The ONE read boundary for source payloads: a cache written before a baseline rename
    // carries the retired tag (`sources: ['builtin']` on the pre-restructure flat file this
    // method still replays), and lifted here no consumer downstream has to know a retired
    // spelling ever existed. `isCustomProvider` therefore stays a single-id test.
    const parsed = liftRetiredSourceTags(raw);
    const prev = this.remote.get(def.id);
    const digest = payloadDigest(parsed);
    // CONTENT identity. `fetchedAt` advances on EVERY revalidation while a model
    // catalog is byte-stable for days, so treating a new fetch time as a change used
    // to re-aggregate 300+ providers and rewrite a multi-MB store on every pass.
    // Unchanged bytes keep the previous payload (stable record identity for anything
    // holding a reference) and leave the store clean; only a digest change rebuilds.
    if (prev && prev.digest === digest) {
      this.remote.set(def.id, { ...prev, origin, fetchedAt, lastError });
      return;
    }
    this.remote.set(def.id, { def, parsed, origin, fetchedAt, lastError, digest });
    this.ocrDirty = true; // source CONTENT changed → ocr store needs a rebuild
  }

  // ── Console source management (runtime mutations; routes persist config.yaml) ──

  private findDef(id: string): RemoteSourceDef | undefined {
    return this.sources.find((s) => s.id === id);
  }

  /** All configured sources (INCLUDING disabled) joined with their live sync state. */
  sourceStates(): CatalogSourceView[] {
    return [...this.sources]
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      .map((def) => {
        const st = this.remote.get(def.id);
        const parsed = st?.parsed ?? {};
        return {
          id: def.id,
          type: def.type,
          url: def.url,
          enabled: def.enabled,
          priority: def.priority,
          builtin: def.id === BUILTIN_SOURCE_ID,
          origin: st?.origin ?? 'none',
          fetchedAt: st?.fetchedAt,
          lastError: st?.lastError,
          records: (parsed.providers?.length || 0) + (parsed.models?.length || 0),
        };
      });
  }

  private stateOf(id: string): CatalogSourceView {
    const view = this.sourceStates().find((s) => s.id === id);
    if (!view) throw sourceError(500, `catalog source '${id}' vanished after mutation`);
    return view;
  }

  /**
   * Register a new source and sync it immediately (force, no cache shortcut).
   * Persisting the updated list to config.yaml is the caller's job (console route).
   */
  async addSource(input: {
    id: string;
    type: string;
    url: string;
    priority?: number;
    enabled?: boolean;
    map?: SourceMapConfig;
  }): Promise<CatalogSourceView> {
    const id = String(input.id || '').trim().toLowerCase();    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
      throw sourceError(400, `invalid source id '${input.id}' (2-64 chars: a-z 0-9 . _ -)`);
    }
    if (id === BUILTIN_SOURCE_ID) {
      throw sourceError(403, `'${BUILTIN_SOURCE_ID}' is the mandatory baseline source and cannot be redefined`);
    }
    // A retired default row is a read-only alias (sources/registry.ts): with the
    // canonical baseline present, `resolveSources` DROPS this exact shape, so an
    // add that reproduced it would create a source that vanishes on the next
    // restart. A mirror of that host is welcome — under its own id.
    if (isRetiredBaselineRow({ id, type: input.type as CatalogSourceConfig['type'], url: String(input.url).trim() })) {
      throw sourceError(403, `'${id}' at that url is the retired baseline row; the baseline is '${BUILTIN_SOURCE_ID}' — add a mirror under a different id`);
    }
    if (!isKnownSourceType(String(input.type || ''))) {
      throw sourceError(400, `unknown source type '${input.type}'`);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.url);
    } catch {
      throw sourceError(400, `invalid source url '${input.url}'`);
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw sourceError(400, 'source url must be http(s)');
    }
    if (this.findDef(id)) {
      throw sourceError(409, `catalog source '${id}' already exists`);
    }
    if (input.type === 'custom' && (!input.map || !input.map.id)) {
      throw sourceError(400, `type 'custom' requires a field mapping (map.id is required)`);
    }
    const def: RemoteSourceDef = {
      id,
      type: input.type as CatalogSourceConfig['type'],
      url: String(input.url).trim(),
      enabled: input.enabled !== false,
      priority:
        typeof input.priority === 'number' && input.priority >= 1 && input.priority <= 999
          ? Math.floor(input.priority)
          : 50,
      map: input.map,
    };
    this.sources.push(def);
    if (def.enabled) await this.syncRemote(def, true);
    return this.stateOf(id);
  }

  /** Remove a source at runtime (baseline is locked). Caller persists config.yaml. */
  removeSource(id: string): void {
    if (id === BUILTIN_SOURCE_ID) {
      throw sourceError(403, 'the baseline catalog source is mandatory and cannot be removed');
    }
    const idx = this.sources.findIndex((s) => s.id === id);
    if (idx === -1) throw sourceError(404, `catalog source '${id}' not found`);
    this.sources.splice(idx, 1);
    this.remote.delete(id);
  }

/**
 * Enable/disable at runtime. Disabled = excluded from the OCR aggregation
 * only: the in-memory payload is RETAINED for the console data viewer and
 * manual refresh keeps working (no auto-sync, no boot network for it).
 * Caller persists.
 */
async setSourceEnabled(id: string, enabled: boolean): Promise<CatalogSourceView> {
    const def = this.findDef(id);
    if (!def) throw sourceError(404, `catalog source '${id}' not found`);
    if (id === BUILTIN_SOURCE_ID && !enabled) {
      throw sourceError(403, 'the baseline catalog source is mandatory and cannot be disabled');
    }
    def.enabled = enabled;
    if (enabled) await this.syncRemote(def, true);
    return this.stateOf(id);
  }

  /**
   * Force a network re-sync of one source right now (bypasses cache freshness).
   * Works for DISABLED sources too — data lands in the per-source cache and
   * the console viewer, but never enters the OCR aggregation while disabled.
   */
  async refreshSource(id: string): Promise<CatalogSourceView> {
    const def = this.findDef(id);
    if (!def) throw sourceError(404, `catalog source '${id}' not found`);
    await this.syncRemote(def, true);
    await this.ensureOcrStore();
    await this.autoPullSafely(); // source data changed → custom providers may gain models
    await this.refreshPoolsIfFactsChanged();
    return this.stateOf(id);
  }

  /**
   * Force a network re-sync of every source (console "refresh all") — disabled
   * sources included: refresh updates only their per-source cache/view, the
   * aggregation still skips them while disabled.
   */
  async refreshAll(): Promise<void> {
    await Promise.all(this.sources.map((def) => this.syncRemote(def, true)));
    await this.ensureOcrStore();
    await this.autoPullSafely();
    await this.refreshPoolsIfFactsChanged();
  }

  /**
   * Rebuild live pools when catalog facts that auto membership reads have
   * moved. The signature advances only after a successful rebuild, so a
   * failed refresh is retried on the next sync instead of being forgotten.
   */
  private async refreshPoolsIfFactsChanged(): Promise<void> {
    const factsSig = catalogFactsSignature(this.ocr);
    if (factsSig === this.lastAutoFactsSig) return;
    if (!poolRefreshHookReady()) return;
    try {
      await runPoolRefresh();
      this.lastAutoFactsSig = factsSig;
    } catch (err) {
      console.warn(`[OCR] Catalog fact drift did not refresh pools (${err instanceof Error ? err.message : String(err)}) — will retry`);
    }
  }

  /**
   * In-memory parsed payload of one source — exactly what the console data
   * viewer shows (identical to the on-disk catalog/<id>.json `data` field).
   */
  sourceData(id: string): {
    source: CatalogSourceView;
    fetchedAt?: number;
    providers?: CatalogProviderRecord[];
    models?: CatalogModel[];
  } {
    const def = this.findDef(id);
    if (!def) throw sourceError(404, `catalog source '${id}' not found`);
    const st = this.remote.get(id);
    const parsed = st?.parsed ?? {};
    return {
      source: this.stateOf(id),
      fetchedAt: st?.fetchedAt,
      providers: parsed.providers ?? [],
      models: parsed.models ?? [],
    };
  }

  /** Runtime defs (including disabled) — console routes persist these to config.yaml. */
  configuredSources(): RemoteSourceDef[] {
    return this.sources.map((d) => ({ ...d }));
  }

  /** Remote entries producing model lists (ENABLED only), ascending priority. */
  private modelSources(): RemoteState[] {
    return [...this.remote.values()]
      .filter((r) => r.def.enabled && Array.isArray(r.parsed.models) && r.parsed.models!.length > 0)
      .sort((a, b) => a.def.priority - b.def.priority);
  }

  /** OpenRouter-style `vendor/model` → vendor → models (first writer wins per id). */
  private demuxByVendor(): Map<string, CatalogModel[]> {
    const map = new Map<string, CatalogModel[]>();
    for (const src of this.modelSources()) {
      for (const m of src.parsed.models!) {
        const slash = m.id.indexOf('/');
        if (slash <= 0) continue;
        const vendor = m.id.slice(0, slash);
        if (!map.has(vendor)) map.set(vendor, []);
        map.get(vendor)!.push({ ...m, id: m.id.slice(slash + 1) });
      }
    }
    return map;
  }

  private configModelsFor(id: string): CatalogModel[] {
    const node = getProviderNodeById(id);
    if (!node?.models || typeof node.models !== 'object') return [];
    // Config defs use the OpenCode v2 schema (`capabilities{tools,input,output}`);
    // CatalogModel is the snake_case models.dev view (`tool_call`, `modalities`).
    // Normalize v2 → snake_case fill-missing-style so view consumers (e.g. the
    // /models capability column) see one shape; explicit snake_case fields and
    // `capabilities` itself are kept untouched.
    return Object.entries<any>(node.models).map(([mid, m]) => {
      const def = m && typeof m === 'object' ? m : {};
      const caps = def.capabilities && typeof def.capabilities === 'object' ? def.capabilities : {};
      const modalities: Record<string, string[]> = {
        ...(Array.isArray(caps.input) && caps.input.length > 0
          ? { input: caps.input.map((x: any) => String(x)) }
          : {}),
        ...(Array.isArray(caps.output) && caps.output.length > 0
          ? { output: caps.output.map((x: any) => String(x)) }
          : {}),
      };
      return {
        ...def,
        tool_call: def.tool_call ?? (typeof caps.tools === 'boolean' ? caps.tools : undefined),
        reasoning:
          def.reasoning !== undefined
            ? def.reasoning
            : typeof caps.reasoning === 'boolean'
              ? caps.reasoning
              : undefined,
        structured_output:
          def.structured_output ??
          (typeof caps.structuredOutput === 'boolean'
            ? caps.structuredOutput
            : typeof caps.structured_output === 'boolean'
              ? caps.structured_output
              : undefined),
        attachment:
          def.attachment ??
          (Array.isArray(caps.input) && caps.input.length > 0
            ? caps.input.map((x: any) => String(x)).includes('image')
            : undefined),
        modalities:
          Object.keys(modalities).length > 0
            ? { ...modalities, ...(isPlainObject(def.modalities) ? def.modalities : {}) }
            : def.modalities,
        id: mid,
        source: 'config' as const,
      };
    });
  }

  /** Unified, management-safe catalog view (no secrets). Served from the static ocr store. */
  async list(): Promise<CatalogProviderRecord[]> {
    return this.ensureOcrStore();
  }

  /**
   * Aggregation signature: everything that can change the ocr result OUTSIDE
   * a source sync — provider-defs file edits (providers/models), and
   * config.yaml edits (catalog.sources CRUD, lockedModels). Source data itself
   * flips ocrDirty via applyRemote().
   */
  private ocrSignature(): string {
    const mtime = (p?: string): number => {
      try {
        return p && fs.existsSync(p) ? Math.round(fs.statSync(p).mtimeMs) : 0;
      } catch {
        return 0;
      }
    };
    const srcs = this.sources.map((s) => `${s.id}:${s.url}:${s.enabled}:${s.priority}`).join('|');
    // Per-source CONTENT digest (not `fetchedAt`): a sync that lands new records
    // always drifts it, so the store is never served stale against a fresher
    // per-source cache — while a revalidation that changes nothing rebuilds nothing.
    const digests = this.sources.map((s) => `${s.id}:${this.remote.get(s.id)?.digest ?? '-'}`).join('|');
    const locked = (loadConfig().catalog?.lockedModels ?? []).join(',');
    const overridesMtime = mtime(getOverridesStorePath());
    // The defs file replaced opencode.jsonc as the def truth: its mtime drives
    // the rebuild, and the jsonc mtime stays OUT — a materialization rewrite
    // must not look like a source change. The credentials file is IN: `connected`
    // is derived from bound-store credential presence (see aggregate step 4b),
    // so a key add/remove must drift the signature or the store serves the old
    // connected flags until restart.
    const defsMtime = mtime(getProviderDefsPath());
    // The logo directory is IN: an upload/delete changes the logo the
    // defs views carry, and the store must not serve the old set.
    return `${defsMtime}:${providerLogosSignature()}:${mtime(getConfigPath())}:${srcs}:${digests}:${locked}:${overridesMtime}:${mtime(ocrCredentialsFile())}`;
  }

  private ocrLoadOrigin = 'not-built';

  /**
   * Serve the ocr catalog from the in-memory copy, lazily rebuilding from
   * (a) the static store when its signature matches, else (b) a fresh
   * aggregation that is then materialized to catalog-ocr.json.
   */
  async ensureOcrStore(): Promise<CatalogProviderRecord[]> {
    const sig = this.ocrSignature();
    if (this.ocr && !this.ocrDirty && sig === this.ocrSig) return this.ocr;

    // Cold start (no in-memory copy yet): the repository RUNS on the static
    // store when it exists and its signature still matches the environment.
    if (!this.ocr) {
      const store = readOcrStore();
      if (store && store.sig === sig) {
        this.ocr = store.providers;
        this.ocrSig = sig;
        this.ocrDirty = false;
        this.ocrLoadOrigin = 'loaded-from-store';
        return this.ocr;
      }
    }

    const providers = await this.aggregate();
    this.ocr = providers;
    this.ocrDirty = false;
    this.ocrSig = sig;
    this.ocrLoadOrigin = this.ocrLoadOrigin === 'not-built' ? 'generated' : 'rebuilt';
    writeOcrStore(sig, providers);
    return providers;
  }

  private async aggregate(): Promise<CatalogProviderRecord[]> {
    // catalog.lockedModels — locally anchored models whose maintained values
    // (including explicit zero prices, which fill-missing would backfill) are
    // never overwritten by any remote source. Entries are fully-qualified
    // 'providerId||modelId' keys; bare model ids (legacy) lock across providers.
    // Read live from config.yaml so console changes apply on the next
    // aggregation without a restart.
    const lockedRaw = loadConfig().catalog?.lockedModels ?? [];
    const isLocked = (providerId: string, modelId: string): boolean =>
      lockedRaw.includes(`${providerId}||${modelId}`) || lockedRaw.includes(modelId);
    const lockedFor = (providerId: string): Set<string> => {
      const own = lockedRaw
        .filter((k) => k.startsWith(`${providerId}||`))
        .map((k) => k.slice(providerId.length + 2));
      return new Set([...own, ...lockedRaw.filter((k) => !k.includes('||'))]);
    };
    const unified = new Map<string, CatalogProviderRecord>();

    // 1. defs-file provider definitions — real-time, top precedence.
    //    `connected` here means "inline key present"; bound-store credential
    //    presence ORs in at step 4b. The frozen auth.json snapshot feeds NO
    //    view — its only readers live in the credentials layer (one-shot
    //    import / v1 sync client), so a stale snapshot can never masquerade
    //    as a connected provider.
    for (const v of listConfigProviders()) {
      unified.set(v.id, {
        id: v.id,
        name: v.name,
        protocols: v.protocols,
        baseURL: v.baseURL,
        // Operator-uploaded logo (provider-logos.ts) — defs precedence:
        // later catalog sources only fill blanks, so the upload wins
        // over a sourced mark. `localLogoApiPath` (step 5) passes the
        // local serving path through untouched.
        ...(v.logo ? { logo: v.logo } : {}),
        // dynamic tag — final value derived at the step-5 mapping
        custom: false,
        connected: v.auth.connected,
        sources: ['config'],
        models: this.configModelsFor(v.id),
      });
    }

    const orByVendor = this.demuxByVendor();

    // 2. provider-catalog sources (ascending priority; builtin is the baseline):
    //    later sources only fill blanks on existing records (config was first).
    //    DISABLED sources are skipped — their data stays viewer-only.
    for (const src of [...this.remote.values()]
      .filter((r) => r.def.enabled && Array.isArray(r.parsed.providers) && r.parsed.providers!.length > 0)
      .sort((a, b) => a.def.priority - b.def.priority)) {
      const isBaseline = src.def.id === BUILTIN_SOURCE_ID;
      for (const md of src.parsed.providers!) {
        const existing = unified.get(md.id);
        if (!existing) {
          // Provider records may be created by any provider-catalog source, but
          // model ENTRIES only by the builtin baseline (config came earlier and
          // keeps priority through fill-missing order).
          unified.set(md.id, { ...md, models: isBaseline ? ownModels(md.models) : [] });
          continue;
        }
        existing.name = existing.name || md.name;
        existing.logo = existing.logo || md.logo;
        existing.api = existing.api || md.api;
        existing.doc = existing.doc || md.doc;
        existing.env = existing.env || md.env;
        existing.sources = addSource(existing.sources, src.def.id as CatalogSourceId);
        if (isBaseline) existing.models = mergeModels(existing.models, md.models, lockedFor(existing.id));
      }
    }

    // 3. model-list sources: enrich EXISTING providers/models only (fill-missing),
    //    never add model entries — builtin + config define the model universe.
    const ownRecordDone = new Set<string>();
    for (const src of this.modelSources()) {
      const sourceId = src.def.id as CatalogSourceId;
      for (const [vendor, models] of orByVendor) {
        const rec = unified.get(vendor);
        if (!rec) continue;
        rec.sources = addSource(rec.sources, sourceId);
        rec.models = fillOnlyModels(rec.models, models, lockedFor(rec.id));
      }
      // First-party record for the source itself (e.g. 'openrouter')
      if (!ownRecordDone.has(src.def.id)) {
        ownRecordDone.add(src.def.id);
        const rec = unified.get(src.def.id);
        const models = src.parsed.models!;
        if (rec) {
          rec.models = fillOnlyModels(rec.models, models, lockedFor(rec.id));
          rec.sources = addSource(rec.sources, sourceId);
          if (src.def.id === 'openrouter') rec.logo = OPENROUTER_BRAND_LOGO;
        } else {
          unified.set(src.def.id, {
            id: src.def.id,
            name: src.def.id,
            logo: src.def.id === 'openrouter' ? OPENROUTER_BRAND_LOGO : modelsDevLogoUrl(src.def.id),
            custom: false,
            connected: false,
            sources: [sourceId],
            models: [], // extension source — no model entries of its own
          });
        }
      }
    }

    // 3d. cross-provider bare-id inheritance: a model whose pricing is missing
    // or zero (plan-type providers carry all-zero rows) inherits reference
    // values from OTHER providers' entries with the same bare id (last '/'
    // segment), info-richest first. Field-level fill-missing: own values win.
    const byBare = new Map<string, Array<CatalogModel & { __pid: string }>>();
    for (const rec of unified.values()) {
      for (const m of rec.models) {
        const bare = m.id.slice(m.id.lastIndexOf('/') + 1).toLowerCase();
        const entry: CatalogModel & { __pid: string } = { ...m, cost: m.cost ? { ...m.cost } : undefined, limit: m.limit ? { ...m.limit } : undefined, modalities: m.modalities ? { ...m.modalities } : undefined, __pid: rec.id };
        const arr = byBare.get(bare);
        if (arr) arr.push(entry);
        else byBare.set(bare, [entry]);
      }
    }
    const posNum = positiveNumber;
    const infoOf = (m: CatalogModel): number => {
      let s = 0;
      if (m.name) s += 1;
      if (posNum(m.cost?.input)) s += 2;
      if (posNum(m.cost?.output)) s += 2;
      if (posNum(m.limit?.context)) s += 1;
      if (m.modalities?.input?.length || m.modalities?.output?.length) s += 1;
      return s;
    };
    for (const rec of unified.values()) {
      for (const m of rec.models) {
        if (isLocked(rec.id, m.id)) continue; // anchored: source data may not touch it
        const bare = m.id.slice(m.id.lastIndexOf('/') + 1).toLowerCase();
        const cands = (byBare.get(bare) ?? [])
          .filter((o) => o.__pid !== rec.id)
          .sort((a, b) => infoOf(b) - infoOf(a));
        if (cands.length === 0) continue;
        for (const hit of cands) inheritCatalogModelFacts(m, hit);
        pruneEmptyCatalogFacts(m);
      }
    }

    // 3e. aggregate overrides — field-level edits made in the OCR Catalog viewer,
    // applied LAST so they always win over sourced values. This is a separate
    // editing plane from defs-file definitions (provider layer).
    const overrides = readOverridesStore();
    if (overrides) {
      for (const [key, entry] of Object.entries(overrides.models)) {
        const sep = key.indexOf('||');
        if (sep <= 0) continue;
        const rec = unified.get(key.slice(0, sep));
        const model = rec?.models.find((x) => x.id === key.slice(sep + 2));
        if (!model) continue;
        if (entry.name !== undefined) model.name = entry.name;
        if (entry.cost) model.cost = { ...(model.cost ?? {}), ...entry.cost };
        if (entry.limit) model.limit = { ...(model.limit ?? {}), ...entry.limit };
        if (entry.modalities) model.modalities = entry.modalities;
        if (entry.tool_call !== undefined) model.tool_call = entry.tool_call;
        if (entry.reasoning !== undefined) model.reasoning = entry.reasoning;
        if (entry.temperature !== undefined) model.temperature = entry.temperature;
        if (entry.supportsDeveloperRole !== undefined) model.supportsDeveloperRole = entry.supportsDeveloperRole;
        if (entry.disabled !== undefined) model.disabled = entry.disabled;
        if (entry.reasoningEfforts !== undefined) {
          model.reasoningOptions =
            entry.reasoningEfforts.length > 0
              ? [{ type: 'effort', values: [...entry.reasoningEfforts] }]
              : [{ type: 'toggle' }]; // empty = no explicit level control
        }
        if (entry.protocols !== undefined) model.protocols = entry.protocols;
        if (entry.defaultEffort !== undefined) {
          if (entry.defaultEffort === null) delete model.defaultEffort; // clear → follow catalog/def
          else model.defaultEffort = entry.defaultEffort;
        }
        if (entry.variants !== undefined) {
          // UI short shape → def shape; effort-less entries are dropped (they
          // contribute nothing routable — see boot-direct routableVariants).
          model.variants = entry.variants
            .filter((v) => v.id && v.effort)
            .map((v) => ({ id: v.id, settings: { reasoningEffort: v.effort } }));
        }
        // Operator type correction — the ONLY editing plane for admission, since
        // the routing pool decides on the model's type (e.g. opt a genuinely
        // dual-use image model into the text pool).
        if (entry.type !== undefined && entry.type !== null) {
          model.type = entry.type;
        }
      }
    }

    // 4. live service baseURL hints (effective routing endpoints)
    const service = await this.probeService();
    if (service.available) {
      for (const [id, baseURL] of service.baseURLs) {
        const rec = unified.get(id);
        if (!rec) continue;
        rec.baseURL = rec.baseURL || baseURL;
        rec.sources = addSource(rec.sources, 'service');
      }
    }

    // 4b. bound-store credential presence → `connected`. The store is the single
    // credential truth; auth.json is a frozen migration snapshot and inline defs
    // keys are the exception, so steps 1/1b/2 systematically under-report — a
    // provider routing fine on a store credential would read disconnected here.
    // Any stored credential (same rule the provider grid applies) marks the
    // provider connected; an unreadable store degrades to the sourced flag.
    try {
      const { getCredentialStore } = await import('../credentials/index.js');
      const store = await getCredentialStore();
      const storeConnected = new Set(store.credentialsOverview().map((o) => o.providerId));
      if (storeConnected.size > 0) {
        for (const rec of unified.values()) {
          if (storeConnected.has(rec.id)) rec.connected = true;
        }
      }
    } catch {
      // store unreadable / not bound yet — keep the auth.json + inline-derived flag
    }

    // 5. serve logos through the local disk-cache proxy (offline-safe page loads).
    //    An operator upload outranks every sourced mark for CATALOG-only
    //    providers too — the route accepts uploads for catalog-covered ids
    //    (the connect catalog renders those rows), same precedence as the
    //    defs views above.
    return Array.from(unified.values())
      .map((rec) => ({ ...rec, logo: localLogoApiPath(providerLogoApiPath(rec.id) ?? rec.logo), custom: isCustomProvider(rec) }))
      .sort(
        (a, b) =>
          Number(b.custom || b.connected) - Number(a.custom || a.connected) ||
          (a.name || '').localeCompare(b.name || '')
      );
  }

  async getProvider(id: string): Promise<CatalogProviderRecord | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }

  /** Cheapest known input price ($/1M); negative promo prices are ignored. */
  minInputPrice(rec: CatalogProviderRecord): number | undefined {
    const prices = rec.models
      .map((m) => m.cost?.input)
      .filter((v): v is number => typeof v === 'number' && v >= 0);
    return prices.length > 0 ? Math.min(...prices) : undefined;
  }

  private async probeService(): Promise<ServiceProbe> {
    if (this.serviceProbe && Date.now() - this.serviceProbedAt < SERVICE_TTL_MS) {
      return this.serviceProbe;
    }
    const probe: ServiceProbe = { available: false, baseURLs: new Map() };
    try {
      if (!this.connector) this.connector = new OpenCodeConnector();
      if (this.connector.isAvailable()) {
        const providers = await this.connector.getProviders();
        for (const p of providers) {
          const baseURL = p?.settings?.baseURL;
          if (p?.id && typeof baseURL === 'string') probe.baseURLs.set(p.id, baseURL);
        }
        probe.available = true;
      }
    } catch {
      // service offline — keep cached negative result for the TTL window
    }
    this.serviceProbe = probe;
    this.serviceProbedAt = Date.now();
    return probe;
  }
}

/** Process-wide singleton (scheduler runs once per gateway). */
export const catalogRepository = new CatalogRepository();
