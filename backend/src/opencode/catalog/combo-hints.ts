/**
 * Combo auto-create naming hints (console-only, ADR-0003 vocabulary).
 *
 * The console groups registered physical models by display name. A model that
 * resolves to an `opencode-go` catalog entry (exact normalized id tail / full
 * display name, or its own `canonical_model_id`) is merged with every other
 * model resolving to the same catalog FAMILY and named with the family's
 * representative catalog name. The family is the canonical id when the entry
 * declares one, else the entry id.
 *
 * Exact matching is deliberately strict: normalized id tail OR normalized full
 * display name, and only when the lookup resolves to exactly one entry. An
 * ambiguous or conflicting lookup falls back to the model's own canonical
 * family (if any), then to no hint — the caller keeps name/id grouping.
 */
import type { CatalogModel, CatalogProviderRecord } from './types.js';

export type ComboHintMatch = 'canonical' | 'id' | 'name';

export interface ComboHint {
  /** Representative opencode-go catalog entry id for the family. */
  id: string;
  /** The representative entry's display name (never an id-derived fallback). */
  label: string;
  /** Merge key: the entry's canonical id when declared, else its id. */
  family: string;
  match: ComboHintMatch;
}

export interface ComboHintModel {
  id: string;
  /** Provider id; the registered id is `<provider>/<model>`. */
  provider: string;
  /** Effective def display name; undefined means the id tail. */
  name?: string;
}

interface CatalogIndex {
  byOpencodeGoId: Map<string, CatalogModel[]>;
  byOpencodeGoName: Map<string, CatalogModel[]>;
  byCanonical: Map<string, CatalogModel[]>;
  /** provider id -> model id -> catalog record. */
  byProviderModel: Map<string, Map<string, CatalogModel>>;
  opencodeGoCount: number;
}

const OPENCODE_GO_PROVIDER = 'opencode-go';

/**
 * The console's merge key: case and every separator/punctuation run are
 * ignored; digits stay, so `k3-256k` never collapses into `k3`. Kept in sync
 * with `frontend/src/lib/combo-auto.ts` `autoMergeKey` — that is the display
 * rule, this is the catalog lookup rule.
 */
export const comboAliasKey = (value: string): string => {
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  return normalized.replace(/[^\p{L}\p{N}]+/gu, '') || normalized;
};

const lastIdSegment = (id: string): string => id.split('/').pop() || id;

const effectiveLabel = (m: ComboHintModel): string => {
  const name = (m.name || '').trim().replace(/\s+/g, ' ');
  return name && name.toLowerCase() !== m.id.toLowerCase() ? name : lastIdSegment(m.id);
};

const FREE_RE = /(?:^|[-_\s])free(?:$|[-_\s])/i;

const isFree = (m: CatalogModel): boolean => FREE_RE.test(m.id) || FREE_RE.test(m.name || '');

/** Deterministic representative when several entries share one canonical id
 *  (e.g. free/paid SKUs): non-free, non-deprecated, enabled, then id. */
const preferredEntry = (entries: readonly CatalogModel[]): CatalogModel | undefined => {
  if (entries.length === 0) return undefined;
  return [...entries].sort((a, b) =>
    Number(isFree(a)) - Number(isFree(b))
    || Number(a.status === 'deprecated') - Number(b.status === 'deprecated')
    || Number(a.disabled === true) - Number(b.disabled === true)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0];
};

const pushTo = (map: Map<string, CatalogModel[]>, key: string, model: CatalogModel): void => {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(model);
  else map.set(key, [model]);
};

/** The catalog is cached by the repository; index it once per catalog array.
 *  A source refresh replaces the array and therefore the cache entry. */
const indexCache = new WeakMap<readonly CatalogProviderRecord[], CatalogIndex>();

const buildIndex = (providers: readonly CatalogProviderRecord[]): CatalogIndex => {
  const cached = indexCache.get(providers);
  if (cached) return cached;
  const byOpencodeGoId = new Map<string, CatalogModel[]>();
  const byOpencodeGoName = new Map<string, CatalogModel[]>();
  const byCanonical = new Map<string, CatalogModel[]>();
  const byProviderModel = new Map<string, Map<string, CatalogModel>>();
  const opencodeGo = providers.find((p) => p.id === OPENCODE_GO_PROVIDER);
  for (const provider of providers) {
    const models = new Map<string, CatalogModel>();
    for (const model of provider.models || []) {
      if (model.id) models.set(model.id, model);
    }
    byProviderModel.set(provider.id, models);
  }
  const ogModels = opencodeGo?.models || [];
  for (const model of ogModels) {
    if (!model.id) continue;
    pushTo(byOpencodeGoId, comboAliasKey(model.id), model);
    pushTo(byOpencodeGoName, comboAliasKey(model.name || ''), model);
    pushTo(byCanonical, (model.canonical_model_id || '').trim(), model);
  }
  const index: CatalogIndex = {
    byOpencodeGoId,
    byOpencodeGoName,
    byCanonical,
    byProviderModel,
    opencodeGoCount: ogModels.length,
  };
  indexCache.set(providers, index);
  return index;
};

const hintOf = (entry: CatalogModel, match: ComboHintMatch, index: CatalogIndex): ComboHint => {
  const canonical = (entry.canonical_model_id || '').trim();
  // Every member of one canonical family must share the family's representative
  // label, not whichever alias happened to match this model.
  const representative = canonical
    ? preferredEntry(index.byCanonical.get(canonical) || []) || entry
    : entry;
  return {
    id: representative.id,
    label: (representative.name || '').trim() || representative.id,
    family: canonical || representative.id,
    match,
  };
};

/**
 * Exact alias lookup. Any ambiguous side (two entries share the normalized
 * key) or a conflict between the id and name lookups refuses to merge: two
 * different models resolving to different entries must not be united merely
 * because one side happened to be unique.
 */
const exactHint = (model: ComboHintModel, index: CatalogIndex): ComboHint | undefined => {
  const idMatches = index.byOpencodeGoId.get(comboAliasKey(lastIdSegment(model.id))) || [];
  const nameMatches = index.byOpencodeGoName.get(comboAliasKey(effectiveLabel(model))) || [];
  if (idMatches.length > 1 || nameMatches.length > 1) return undefined;
  const byId = idMatches.length === 1 ? idMatches[0] : undefined;
  const byName = nameMatches.length === 1 ? nameMatches[0] : undefined;
  if (byId && byName && byId.id !== byName.id) return undefined;
  if (byId) return hintOf(byId, 'id', index);
  if (byName) return hintOf(byName, 'name', index);
  return undefined;
};

const canonicalHint = (own: CatalogModel | undefined, index: CatalogIndex): ComboHint | undefined => {
  const canonical = (own?.canonical_model_id || '').trim();
  if (!canonical) return undefined;
  const preferred = preferredEntry(index.byCanonical.get(canonical) || []);
  return preferred ? hintOf(preferred, 'canonical', index) : undefined;
};

const resolveOne = (
  model: ComboHintModel,
  own: CatalogModel | undefined,
  index: CatalogIndex,
): ComboHint | undefined => exactHint(model, index) || canonicalHint(own, index);

/** Resolve hints for a batch of registered models. Ids not present in the map
 *  simply fall back to the console's name/id grouping. */
export function resolveComboHints(
  models: readonly ComboHintModel[],
  providers: readonly CatalogProviderRecord[],
): Map<string, ComboHint> {
  const index = buildIndex(providers);
  const out = new Map<string, ComboHint>();
  if (index.opencodeGoCount === 0) return out;
  for (const model of models) {
    if (!model.id || !model.provider) continue;
    const prefix = `${model.provider}/`;
    const mid = model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id;
    const own = index.byProviderModel.get(model.provider)?.get(mid);
    const hint = resolveOne(model, own, index);
    if (hint) out.set(model.id, hint);
  }
  return out;
}
