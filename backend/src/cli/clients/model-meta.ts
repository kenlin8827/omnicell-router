import type { ProviderRegistry } from '../../providers/registry.js';
import type { ModelRegistration } from '../../config/types.js';
import type { CatalogModel, CatalogProviderRecord } from '../../opencode/catalog/types.js';
import { type ReasoningEffort } from '../../types/router.js';
import { comboEnvelope, resolveModelFacts, tierAliasEnvelope, virtualContextWindow } from '../../providers/virtual-meta.js';
import { resolveModelReasoning } from '../../providers/reasoning-ladder.js';
import { resolveModel } from '../../providers/model-resolution.js';
import { VIRTUAL_AUTO_IDS } from '../types.js';

/**
 * Shared catalog facts for client adapters that write model entries. Each
 * adapter projects only the fields its target format supports.
 */

export interface ClientModelMeta {
  /** Catalog display name for the client's model picker. */
  name?: string;
  /**
   * OCR provider serving the model (registry hit only). Carried so hook
   * display names can show `· provider` even when the id itself is bare
   * (no `<provider>/` prefix); undefined for tier aliases and combos, which
   * fan out across providers.
   */
  provider?: string;
  /** Whether the model declares tool-calling support. */
  toolCall?: boolean;
  /** Whether the client should expose a thinking-level picker at all. */
  reasoning: boolean;
  /** pi `thinkingLevelMap` — pi level → wire value; null marks an unsupported level. */
  thinkingLevelMap?: Record<string, string | null>;
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
  /** pi `input` modalities — only written when the catalog declares image input. */
  input?: string[];
  /** Explicit tri-state image input capability when declared by catalog/envelope. */
  imageInput?: boolean;
}

/**
 * Gateway-side dependency seam for client-hook metadata. The server injects
 * its live registry + catalog at boot; the standalone CLI leaves it unset —
 * there virtual aliases still carry their declared windows while concrete ids
 * fall back to bare entries (nothing to resolve against). Module state, last
 * injection wins: the isolated test runner gives every file its own process.
 */
export interface GatewayMetaDeps {
  registry: ProviderRegistry;
  catalogList: () => Promise<CatalogProviderRecord[]>;
}

let metaDepsSource: (() => GatewayMetaDeps | undefined) | undefined;

export function setGatewayMetaDeps(fn: (() => GatewayMetaDeps | undefined) | undefined): void {
  metaDepsSource = fn;
}

/** True when the server injected its live registry + catalog (the hook runs inside the gateway). */
export function hasGatewayModelRegistry(): boolean {
  return !!metaDepsSource?.();
}

/** Live registry + catalog seam for callers that also fingerprint gateway capabilities. */
export function getGatewayMetaDeps(): GatewayMetaDeps | undefined {
  return metaDepsSource?.();
}

/**
 * Which of `ids` the live gateway can route as named models. resolveModel
 * falls through to auto for an id it cannot name, so a picker row carrying an
 * unroutable slug would silently run a different model.
 *
 * ALLOW-LIST on purpose: a new resolution kind must be classified here before
 * it can reach a client picker, never admitted by default. Without injected
 * deps nothing resolves (empty set).
 */
const ROUTABLE_RESOLUTION_KINDS = new Set(['tier', 'registered', 'variant', 'legacy', 'combo']);

export function routableModelIds(ids: string[]): Set<string> {
  const deps = metaDepsSource?.();
  const out = new Set<string>();
  if (!deps) return out;
  for (const raw of ids) {
    const id = (raw || '').trim();
    if (!id) continue;
    try {
      const resolved = resolveModel(id, deps.registry);
      if (ROUTABLE_RESOLUTION_KINDS.has(resolved.kind)) out.add(id);
    } catch {
      // best-effort — a registry failure must not fail the client setup
    }
  }
  return out;
}

/**
 * pi thinking-level keys in display order. pi's ladder has two rungs the
 * gateway vocabulary does not: `off` maps to the gateway's explicit `'none'`
 * wire value, and `minimal` has no gateway rung at all (always null — pi
 * hides it). Remaining rungs map identity; levels the model cannot serve are
 * null so the client never offers them. Without a supported set the FULL
 * identity map applies — the permissive declaration for dynamic targets
 * (auto* aliases, combos) whose actual model is resolved per request by the
 * gateway, which clamps to what it can serve and reports the truth via the
 * X-OCR-Thinking-* headers.
 */
export function piThinkingLevelMap(supported?: readonly ReasoningEffort[]): Record<string, string | null> {
  if (!supported) {
    return { off: 'none', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
  }
  const has = (lvl: ReasoningEffort) => supported.includes(lvl);
  return {
    off: has('none') ? 'none' : null,
    minimal: null,
    low: has('low') ? 'low' : null,
    medium: has('medium') ? 'medium' : null,
    high: has('high') ? 'high' : null,
    xhigh: has('xhigh') ? 'xhigh' : null,
    max: has('max') ? 'max' : null,
  };
}

/** Declared metadata for a virtual alias, independent of a live registry. */
function declaredVirtualMeta(id: string): ClientModelMeta {
  const contextWindow = virtualContextWindow(id);
  return {
    ...(contextWindow ? { contextWindow } : {}),
    reasoning: true,
    thinkingLevelMap: piThinkingLevelMap(),
  };
}

/** Convert a gateway envelope into the pi entry vocabulary (snake_case cost handled). */
function envToDisplayMeta(env: {
  contextWindow?: number;
  maxTokens?: number;
  imageInput?: boolean;
  toolCall?: boolean;
  pricing?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
  leaderName?: string;
}): Omit<ClientModelMeta, 'reasoning'> {
  return {
    ...(env.leaderName ? { name: env.leaderName } : {}),
    ...(env.contextWindow ? { contextWindow: env.contextWindow } : {}),
    ...(env.maxTokens ? { maxTokens: env.maxTokens } : {}),
    ...(env.imageInput ? { input: ['text', 'image'] } : {}),
    ...(env.imageInput !== undefined ? { imageInput: env.imageInput } : {}),
    ...(env.toolCall !== undefined ? { toolCall: env.toolCall } : {}),
    ...(env.pricing ? { cost: piCost(env.pricing) } : {}),
  };
}

/** pi cost block — all four fields required by pi's schema, cacheWrite defaulting to 0.
 *  Accepts both vocabularies: registry pricing (camelCase cacheRead/cacheWrite)
 *  and catalog CatalogCost (snake_case cache_read/cache_write). */
function piCost(pricing: { input?: number; output?: number; cacheRead?: number; cache_read?: number; cacheWrite?: number; cache_write?: number } | undefined): ClientModelMeta['cost'] {
  if (!pricing) return undefined;
  return {
    input: pricing.input ?? 0,
    output: pricing.output ?? 0,
    cacheRead: pricing.cacheRead ?? pricing.cache_read ?? 0,
    cacheWrite: pricing.cacheWrite ?? pricing.cache_write ?? 0,
  };
}

/** Display fields shared by registry-hit and catalog-only resolution. */
function displayMeta(cat: CatalogModel): Omit<ClientModelMeta, 'reasoning'> {
  const facts = resolveModelFacts(undefined, cat);
  const cost = piCost(facts.pricing);
  return {
    ...(cat.name ? { name: cat.name } : {}),
    ...(facts.toolCall !== undefined ? { toolCall: facts.toolCall } : {}),
    ...(facts.contextWindow !== undefined ? { contextWindow: facts.contextWindow } : {}),
    ...(facts.maxOutputTokens !== undefined ? { maxTokens: facts.maxOutputTokens } : {}),
    ...(facts.imageInput ? { input: ['text', 'image'] } : {}),
    ...(facts.imageInput !== undefined ? { imageInput: facts.imageInput } : {}),
    ...(cost ? { cost } : {}),
  };
}

/** Registration facts fill anything the catalog leaves undeclared; catalog
 *  display fields remain the shared fallback (local models may have no catalog row). */
async function registrationMeta(
  reg: ModelRegistration,
  catalogList: () => Promise<CatalogProviderRecord[]>,
  strictCatalog?: boolean
): Promise<ClientModelMeta> {
  const cat = await findCatalogModel(reg.id, catalogList, strictCatalog);
  const facts = resolveModelFacts(reg, cat);
  const base: Omit<ClientModelMeta, 'reasoning'> = {
    ...(cat?.name ? { name: cat.name } : {}),
  };
  const reasoning = resolveModelReasoning(reg, cat);
  const cost = piCost(facts.pricing);
  const meta: ClientModelMeta = {
    ...base,
    ...(reg.provider ? { provider: reg.provider } : {}),
    reasoning: reasoning.picker,
    ...(reasoning.picker && reasoning.supported
      ? { thinkingLevelMap: piThinkingLevelMap(reasoning.supported) }
      : {}),
  };
  if (facts.contextWindow !== undefined) meta.contextWindow = facts.contextWindow;
  if (facts.maxOutputTokens !== undefined) meta.maxTokens = facts.maxOutputTokens;
  if (facts.toolCall !== undefined) meta.toolCall = facts.toolCall;
  if (facts.imageInput !== undefined) {
    meta.imageInput = facts.imageInput;
    if (facts.imageInput) meta.input = ['text', 'image'];
  }
  if (cost) meta.cost = cost;
  return meta;
}

/** Catalog lookup: full registered form `${provider}/${model}` first, then bare model id. */
async function findCatalogModel(
  id: string,
  catalogList: () => Promise<CatalogProviderRecord[]>,
  strictCatalog?: boolean
): Promise<CatalogModel | undefined> {
  let providers: CatalogProviderRecord[];
  try {
    providers = await catalogList();
  } catch (err) {
    if (strictCatalog) throw err;
    return undefined;
  }
  for (const rec of providers) {
    for (const m of rec.models) {
      if (`${rec.id}/${m.id}` === id) return m;
    }
  }
  for (const rec of providers) {
    const m = rec.models.find((x) => x.id === id);
    if (m) return m;
  }
  return undefined;
}

/**
 * Resolve per-id client metadata from the live gateway truth. Effort support
 * and pricing come from the registry (post-override, post tier replay);
 * display fields (name / context / max output / modalities) come from the
 * catalog. Combo ids resolve as dynamic targets (permissive full ladder —
 * each member is clamped per request); variant sibling ids declare
 * reasoning:false, the variant id itself pins the effort. Virtual aliases
 * resolve their declared windows even without a live registry; any other id
 * resolving to nothing is absent from the result — the caller writes a bare
 * entry. Unknown/unavailable catalog never throws: metadata is best-effort
 * display data, a resolver failure must not fail the client setup. Callers
 * that fingerprint a follow-sync rewrite pass `strictCatalog` so a catalog
 * outage fails the sync instead of stamping degraded metadata.
 */
export async function resolveClientModelMeta(
  ids: string[],
  opts?: { strictCatalog?: boolean }
): Promise<Record<string, ClientModelMeta>> {
  const unique = [...new Set(ids.map((id) => (id || '').trim()).filter(Boolean))];
  const out: Record<string, ClientModelMeta> = {};
  if (unique.length === 0) return out;
  const deps = metaDepsSource?.();
  if (!deps) {
    for (const id of unique) if (VIRTUAL_AUTO_IDS.has(id)) out[id] = declaredVirtualMeta(id);
    return out;
  }

  const strictCatalog = opts?.strictCatalog === true;
  const registry = deps.registry;
  const combos = new Set(registry.getCombos().map((c) => c.id));
  const variantExposures = registry.getVariantExposures();
  const variants = new Set(variantExposures.map((v) => v.id));
  let strictList: Promise<CatalogProviderRecord[]> | undefined;
  const catalogList = strictCatalog
    ? () => (strictList ??= deps.catalogList())
    : deps.catalogList;
  if (strictCatalog) await catalogList();

  for (const id of unique) {
    const declared = VIRTUAL_AUTO_IDS.has(id) ? declaredVirtualMeta(id) : undefined;
    try {
      if (VIRTUAL_AUTO_IDS.has(id)) {
        // Static base (name/ladder) stays in the caller (pi.ts PI_ALIAS_META);
        // the aggregated tier-member envelope rides on top when a registry is
        // live. A non-empty ref keeps the permissive full ladder (see
        // virtual-meta); an empty alias keeps only its declared window.
        const env = await tierAliasEnvelope(registry, catalogList, id);
        const meta: ClientModelMeta = { ...declared, ...envToDisplayMeta(env), reasoning: false };
        if (env.memberCount > 0) {
          meta.reasoning = true;
          meta.thinkingLevelMap = piThinkingLevelMap();
        } else {
          delete meta.thinkingLevelMap;
        }
        out[id] = meta;
        continue;
      }
      if (combos.has(id)) {
        // Aggregate member capabilities from the fixed config list (see
        // virtual-meta.ts); a non-empty combo keeps the permissive ladder —
        // each member is clamped per request.
        const combo = registry.getCombos().find((c) => c.id === id);
        const env = combo ? await comboEnvelope(registry, catalogList, combo) : { memberCount: 0 };
        const meta: ClientModelMeta = { ...envToDisplayMeta(env), reasoning: false };
        if (env.memberCount > 0) {
          meta.reasoning = true;
          meta.thinkingLevelMap = piThinkingLevelMap();
        }
        out[id] = meta;
        continue;
      }
      if (variants.has(id)) {
        const exposure = variantExposures.find((v) => v.id === id);
        if (exposure?.base) {
          // A variant id pins its effort: the client must not draw a thinking
          // picker for it, but it still shows the base model's name, limits,
          // modalities, tool flag and price (same block `/v1/models` emits).
          const baseMeta = await registrationMeta(exposure.base, catalogList, strictCatalog);
          delete baseMeta.thinkingLevelMap;
          out[id] = { ...baseMeta, reasoning: false };
          continue;
        }
        out[id] = { reasoning: false };
        continue;
      }
      const reg = registry.getModel(id) ?? registry.getModelsByUpstreamName(id)[0];
      if (reg) {
        out[id] = await registrationMeta(reg, catalogList, strictCatalog);
        continue;
      }
      // Unregistered but catalogued (registry reloaded between UI and setup):
      // derive the effort ladder straight from the catalog's reasoningOptions,
      // through the SAME boot rule so a client's level list matches what the
      // router would serve (never `none` on an always-think row, never a ladder
      // on a budget-only/toggle row).
      const cat = await findCatalogModel(id, catalogList, strictCatalog);
      if (cat) {
        const reasoning = resolveModelReasoning(undefined, cat);
        out[id] = {
          ...displayMeta(cat),
          reasoning: reasoning.picker,
          ...(reasoning.picker && reasoning.supported
            ? { thinkingLevelMap: piThinkingLevelMap(reasoning.supported) }
            : {}),
        };
      }
    } catch (err) {
      if (strictCatalog) throw err;
      // best-effort — an unresolvable concrete id stays absent (bare entry);
      // a virtual alias keeps its declared window.
      if (declared) out[id] = declared;
    }
  }
  return out;
}

/**
 * The ONE model-list composition for config hooks — the piece every adapter
 * used to hand-roll (11 copies with drifting subtleties: some excluded `main`
 * from the virtual block, some deduped extras, some dropped tier chips).
 *
 * The rule: `main` leads; the virtual tier block follows, scoped by
 * `virtualModels` when the mode declares one (follow mode) and reduced by
 * every id the extras list already carries; extras then close the list,
 * deduped. A tier entry inside `extraModels` is a CHIP — it leaves the block
 * and takes its extras position, but is never lost.
 *
 * Two adapters (openclaw, hermes) document a different custom-mode contract:
 * a chip list IS the whole selection, written verbatim. They take
 * `chipList` + `rawExtras` and compose that branch locally — the composition
 * parts stay shared, only the final order differs.
 */
/**
 * Picker display name for a config-hook model row. Clients that draw the
 * entry's name without its id (Antigravity, Gemini CLI, OpenClaw) collide on
 * the catalog name alone: every tier alias inherits its leader model's name,
 * and one OCR provider entry serves many upstreams — five "GLM 5.3" rows are
 * indistinguishable by name alone. Tier aliases stay their routing-slot id;
 * a provider-qualified id carries its upstream namespace as a suffix
 * ("GLM 5.3 · zhipuai-coding-plan"); a bare id resolved to a registered
 * model carries its registering provider instead (meta.provider). An
 * unresolved or identical name stays the bare id.
 */
export function hookDisplayName(
  id: string,
  meta: Pick<ClientModelMeta, 'name' | 'provider'> | undefined,
): string {
  if (VIRTUAL_AUTO_IDS.has(id)) return id;
  const name = meta?.name?.trim();
  if (!name || name === id) return id;
  const cut = id.lastIndexOf('/');
  const namespace = cut > 0 ? id.slice(0, cut) : meta?.provider?.trim();
  return namespace && namespace !== name ? `${name} · ${namespace}` : name;
}

export interface HookModelList {
  /** Trimmed main slot id (`'auto'` when omitted). */
  main: string;
  /** Final standard order: main, then the virtual block, then extras. Deduped. */
  ids: string[];
  /** The scoped virtual block: `main` and chip-carrying extras removed. */
  virtuals: string[];
  /** Trimmed, deduped, `main`-free extras (tier chips included). */
  extras: string[];
  /** Raw trimmed extras, in the caller's order (verbatim-branch input). */
  rawExtras: string[];
  /** True when a NON-scoped extraModels list itself carries tier entries. */
  chipList: boolean;
}

export function composeHookModelIds(
  mainRaw: string | undefined,
  options?: { virtualModels?: string[]; extraModels?: string[] },
): HookModelList {
  const main = mainRaw?.trim() || 'auto';
  const rawExtras = (options?.extraModels || []).map(id => (id || '').trim()).filter(Boolean);
  const scoped = Array.isArray(options?.virtualModels);
  const block = scoped
    ? [...VIRTUAL_AUTO_IDS].filter(id => options!.virtualModels!.includes(id))
    : [...VIRTUAL_AUTO_IDS];
  const extras = [...new Set(rawExtras.filter(id => id !== main))];
  const virtuals = block.filter(id => id !== main && !extras.includes(id));
  const chipList = !scoped && rawExtras.some(id => VIRTUAL_AUTO_IDS.has(id));
  const ids = [...new Set([main, ...virtuals, ...extras])];
  return { main, ids, virtuals, extras, rawExtras, chipList };
}
