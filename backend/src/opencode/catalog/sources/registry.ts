import {
  BASELINE_CATALOG_SOURCE,
  BUILTIN_SOURCE_ID,
  DEFAULT_CATALOG_SOURCES,
  type CatalogSourceConfig,
  type SourceMapConfig,
} from '../../../config/types.js';
import { normalizeModelsDev } from './models-dev.js';
import { normalizeOpenRouter } from './openrouter.js';
import type { CatalogModel, CatalogProviderRecord, CatalogSourceId, CatalogCost, CatalogLimit, CatalogModalities } from '../types.js';

/**
 * Normalizer registry — the extension point for catalog sources.
 *
 * Adding a source of a KNOWN type is pure config (config.yaml `catalog.sources`).
 * A NEW response shape is onboarded with a DECLARATIVE field mapping
 * (type: 'custom' + map: SourceMapConfig — still pure config); registering a
 * hand-written normalizer here is only for shapes a field map cannot express.
 */

export interface RemoteSourceDef {
  id: string;
  type: CatalogSourceConfig['type'];
  url: string;
  enabled: boolean;
  priority: number;
  /** type: 'custom' only — declarative field mapping (see SourceMapConfig) */
  map?: SourceMapConfig;
}

export interface ParsedSource {
  providers?: CatalogProviderRecord[];
  models?: CatalogModel[];
}

/** /v1/models (OpenAI-compatible) — bare model ids, rarely any pricing. */
export function normalizeOpenAICompatible(raw: any): CatalogModel[] {
  const data: any[] = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
  return data
    .filter((m) => m?.id)
    .map((m) => ({
      id: String(m.id),
      name: m.name || undefined,
      limit: { context: m.context_length ?? m.context_window ?? m.max_model_len },
      source: 'openai-compatible' as const,
    }));
}

/** dotted-path getter ('pricing.prompt' → raw.pricing.prompt) */
export function pickPath(obj: any, path: string): any {
  return String(path)
    .split('.')
    .reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function asNumber(v: any): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/**
 * type: 'custom' — DECLARATIVE mapping (SourceMapConfig) from an arbitrary
 * JSON payload to OCR standard fields. This is the zero-code extension point:
 * onboarding a new catalog shape = writing a mapping, not code.
 */
export function normalizeMapped(raw: any, map: SourceMapConfig): CatalogModel[] {
  const list = map.items ? pickPath(raw, map.items) : raw;
  if (!Array.isArray(list)) return [];
  const scale = typeof map.costScale === 'number' && map.costScale > 0 ? map.costScale : 1;
  const models: CatalogModel[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = pickPath(item, map.id);
    if (id === undefined || id === null || String(id).trim() === '') continue;
    const m: CatalogModel = { id: String(id), source: 'mapped' as const };
    if (map.name) {
      const name = pickPath(item, map.name);
      if (name !== undefined && name !== null && String(name).trim() !== '') m.name = String(name);
    }
    const cost: CatalogCost = {};
    for (const [k, path] of [
      ['input', map.inputCost],
      ['output', map.outputCost],
      ['cache_read', map.cacheReadCost],
      ['cache_write', map.cacheWriteCost],
    ] as const) {
      if (!path) continue;
      const v = asNumber(pickPath(item, path));
      if (v !== undefined) cost[k] = v * scale;
    }
    if (Object.keys(cost).length > 0) m.cost = cost;
    const limit: CatalogLimit = {};
    if (map.context) {
      const v = asNumber(pickPath(item, map.context));
      if (v !== undefined && v > 0) limit.context = v;
    }
    if (map.output) {
      const v = asNumber(pickPath(item, map.output));
      if (v !== undefined && v > 0) limit.output = v;
    }
    if (Object.keys(limit).length > 0) m.limit = limit;
    if (map.toolCall) m.tool_call = Boolean(pickPath(item, map.toolCall));
    if (map.reasoning) m.reasoning = Boolean(pickPath(item, map.reasoning));
    if (map.modalitiesInput || map.modalitiesOutput) {
      const input = map.modalitiesInput ? pickPath(item, map.modalitiesInput) : undefined;
      const output = map.modalitiesOutput ? pickPath(item, map.modalitiesOutput) : undefined;
      const mod: CatalogModalities = {};
      if (Array.isArray(input)) mod.input = input.map(String);
      if (Array.isArray(output)) mod.output = output.map(String);
      if (Object.keys(mod).length > 0) m.modalities = mod;
    }
    models.push(m);
  }
  return models;
}

const REGISTRY: Record<CatalogSourceConfig['type'], (raw: any, map?: SourceMapConfig) => ParsedSource> = {
  'provider-catalog': (raw) => ({ providers: normalizeModelsDev(raw) }),
  'model-list': (raw) => ({ models: normalizeOpenRouter(raw) }),
  'openai-compatible': (raw) => ({ models: normalizeOpenAICompatible(raw) }),
  custom: (raw, map) => ({ models: map ? normalizeMapped(raw, map) : [] }),
};

export function parseByType(type: CatalogSourceConfig['type'], raw: any, map?: SourceMapConfig): ParsedSource | null {
  const parse = REGISTRY[type];
  if (!parse) return null;
  try {
    return parse(raw, map);
  } catch {
    return null;
  }
}

export function isKnownSourceType(type: string): type is CatalogSourceConfig['type'] {
  return type === 'provider-catalog' || type === 'model-list' || type === 'openai-compatible' || type === 'custom';
}

/**
 * Baseline spellings that older releases PERSISTED into `catalog.sources`. Read-only
 * input aliases, the same doctrine as `providers/protocol.ts:canonicalProtocol`: the
 * row is repointed where it is read, no write path emits these spellings again, and no
 * config migration or dual-file state read is added. Matching is VERBATIM on id AND url
 * AND type — a row the operator re-pointed at their own mirror keeps its own id.
 *   - `builtin`    — the baseline before the 2026-10-09 restructure
 *   - `opencode`   — the baseline from 2026-10-09 until models.dev was restored as origin
 */
export const RETIRED_BASELINE_ROWS: ReadonlyArray<Pick<CatalogSourceConfig, 'id' | 'type' | 'url'>> = [
  { id: 'builtin', type: 'provider-catalog', url: 'https://models.dev/api.json' },
  { id: 'opencode', type: 'provider-catalog', url: 'https://models.opencode.ai/api.json' },
];

/** The exact shape of a retired default row (id + type + url, all verbatim). */
export function isRetiredBaselineRow(row: Pick<CatalogSourceConfig, 'id' | 'type' | 'url'>): boolean {
  return RETIRED_BASELINE_ROWS.some((r) => r.id === row.id && r.type === row.type && r.url === row.url);
}

/**
 * Lift the RETIRED baseline spellings a payload can carry onto the canonical tag. The
 * ids come from `RETIRED_BASELINE_ROWS`, so one list owns both axes (config row and
 * provenance tag) and a future rename lands in exactly one place.
 *
 * Why this is not defensive: a per-source cache is keyed by the RESOLVED row id, so the
 * file the `opencode` baseline wrote (`catalog/opencode.json`) is never read again — but
 * the one-shot replay in `repository.ts:syncRemote` DOES read `catalog-v2-builtin`, the
 * flat name from before the restructure, and that payload is stamped `sources: ['builtin']`
 * / `source: 'builtin'`. Unlifted, those records read as UNCOVERED: the whole baseline
 * catalog gets badged CUSTOM and `isBuiltinCatalogProvider` sends every builtin provider
 * down the LIVE-first pull instead of the catalog-first one, for as long as the replayed
 * payload stays inside the freshness window. Lifting at the read boundary (never per
 * consumer) is the same doctrine as `providers/protocol.ts:canonicalProtocol`.
 */
export function canonicalSourceTag(tag: CatalogSourceId): CatalogSourceId {
  return RETIRED_BASELINE_ROWS.some((r) => r.id === tag) ? BUILTIN_SOURCE_ID : tag;
}

/**
 * Every source tag in one parsed payload, retired spellings lifted. A payload that is
 * already canonical (every fetch made by a current build) is returned BY IDENTITY, so the
 * repository's content digest and record identity are untouched on the common path — the
 * baseline books hundreds of providers, and rewriting them per pass to change nothing
 * would re-aggregate the whole catalog and rewrite a multi-MB store.
 */
export function liftRetiredSourceTags(parsed: ParsedSource): ParsedSource {
  const retired = (tag: CatalogSourceId | undefined): boolean => tag !== undefined && tag !== BUILTIN_SOURCE_ID
    && RETIRED_BASELINE_ROWS.some((r) => r.id === tag);
  const liftModels = (models?: CatalogModel[]): CatalogModel[] | undefined =>
    models?.map((m) => (m && retired(m.source) ? { ...m, source: BUILTIN_SOURCE_ID } : m));
  const needsLift = parsed.providers?.some((p) => p && (p.sources?.some(retired) || p.models?.some((m) => retired(m?.source))))
    || parsed.models?.some((m) => retired(m?.source));
  if (!needsLift) return parsed;
  return {
    ...parsed,
    providers: parsed.providers?.map((p) => (p
      // `?? p.models` keeps the field's own presence: a record without a model list stays
      // without one, rather than gaining an `undefined` where the type requires an array.
      ? { ...p, sources: p.sources?.map(canonicalSourceTag) ?? p.sources, models: liftModels(p.models) ?? p.models }
      : p)),
    models: liftModels(parsed.models),
  };
}

/**
 * Configured sources, falling back to built-in defaults. DISABLED entries are
 * retained (enabled=false) so the console can list and re-enable them; callers
 * that only want active sources must filter on `enabled` themselves.
 *
 * The mandatory baseline is enforced HERE, not only by the console mutation
 * locks: only the baseline source seeds model ENTRIES (repository step 2), so a
 * hand-edited `catalog.sources` that dropped its row — or one still carrying a
 * retired baseline id — would otherwise aggregate providers with zero models.
 * A persisted retired-default row becomes the baseline when no canonical row is
 * configured; with the canonical row present it is DROPPED (it is the same
 * payload that row fetches, so keeping it — even disabled — is a dead row in the
 * console); a missing row is appended from `BASELINE_CATALOG_SOURCE`; a
 * present-but-disabled one is forced back on. A user row that keeps the baseline
 * id is honored verbatim (its own url/priority win).
 */
export function resolveSources(cfg?: CatalogSourceConfig[]): RemoteSourceDef[] {
  // Drop unusable rows BEFORE the baseline is looked for. The order is the whole
  // guarantee: a hand-edited row that keeps the baseline id but blanks `url` (or
  // `type`) can never be dialed, so if it were allowed to satisfy the id check
  // below, injection would be skipped and the row would then be filtered away —
  // resolving to ZERO baseline sources, i.e. providers aggregated with no models.
  const configured = (cfg && cfg.length > 0 ? cfg : DEFAULT_CATALOG_SOURCES).filter(
    (s) => Boolean(s.id && s.type && s.url)
  );
  // The FIRST row owning the baseline role wins: a retired row becomes the
  // baseline (new id + url, its own priority kept); any later retired row — or
  // any retired row when the canonical one is already configured — is dropped,
  // never a second catalog re-downloading the same payload and never two rows
  // sharing the baseline id.
  let baselineClaimed = configured.some((s) => s.id === BUILTIN_SOURCE_ID);
  const rows = configured
    .map((s) => {
      if (!isRetiredBaselineRow(s)) return s;
      if (baselineClaimed) return null;
      baselineClaimed = true;
      return { ...s, id: BUILTIN_SOURCE_ID, url: BASELINE_CATALOG_SOURCE.url };
    })
    .filter((s): s is CatalogSourceConfig => s !== null);
  const list = rows.some((s) => s.id === BUILTIN_SOURCE_ID) ? rows : [...rows, BASELINE_CATALOG_SOURCE];
  return list
    .map((s) => ({
      id: s.id,
      type: s.type,
      url: s.url,
      enabled: s.id === BUILTIN_SOURCE_ID ? true : s.enabled !== false,
      priority: typeof s.priority === 'number' ? s.priority : 50,
      map: s.map,
    }))
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}
