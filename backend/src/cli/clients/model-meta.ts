import type { ProviderRegistry } from '../../providers/registry.js';
import type { ModelRegistration } from '../../config/types.js';
import type { CatalogModel, CatalogProviderRecord } from '../../opencode/catalog/types.js';
import { modelSupportsEfforts, type ReasoningEffort } from '../../types/router.js';
import { comboEnvelope, pricingFromCost, tierAliasEnvelope, virtualContextWindow } from '../../providers/virtual-meta.js';
import { resolveModel } from '../../providers/model-resolution.js';
import { VIRTUAL_AUTO_IDS } from '../types.js';

/**
 * Shared catalog facts for client adapters that write model entries. Each
 * adapter projects only the fields its target format supports.
 */

export interface ClientModelMeta {
  /** Catalog display name for the client's model picker. */
  name?: string;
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
    off: 'none',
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

/** Catalog price block in the client-cost shape (cacheWrite defaults to 0). */
function catalogCost(cat: CatalogModel): ClientModelMeta['cost'] {
  return piCost(pricingFromCost(cat.cost));
}

/** Display fields shared by registry-hit and catalog-only resolution. */
function displayMeta(cat: CatalogModel): Omit<ClientModelMeta, 'reasoning'> {
  const declaredInput = Array.isArray(cat.modalities?.input) ? cat.modalities!.input! : undefined;
  // Same image-input rule as the gateway catalog envelopes: `attachment`
  // and an image modality are OR-ed; an explicit false/absent observation is
  // preserved as the tri-state (no false claim from a missing field).
  const hasImage =
    cat.attachment === true
      ? true
      : declaredInput !== undefined
        ? declaredInput.includes('image')
        : cat.attachment === false
          ? false
          : undefined;
  const cost = catalogCost(cat);
  return {
    ...(cat.name ? { name: cat.name } : {}),
    ...(cat.tool_call !== undefined ? { toolCall: cat.tool_call } : {}),
    ...(cat.limit?.context ? { contextWindow: cat.limit.context } : {}),
    ...(cat.limit?.output ? { maxTokens: cat.limit.output } : {}),
    ...(hasImage ? { input: ['text', 'image'] } : {}),
    ...(hasImage !== undefined ? { imageInput: hasImage } : {}),
    ...(cost ? { cost } : {}),
  };
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 ? value : undefined;
}

/** Registration facts fill anything the catalog leaves undeclared; catalog
 *  display fields remain the shared fallback (local models may have no catalog row). */
async function registrationMeta(
  reg: ModelRegistration,
  catalogList: () => Promise<CatalogProviderRecord[]>
): Promise<ClientModelMeta> {
  const cat = await findCatalogModel(reg.id, catalogList);
  const base = cat ? displayMeta(cat) : {};
  const supported = modelSupportsEfforts(
    reg.supportedReasoningEfforts,
    reg.supportsReasoningEffort,
    reg.reasoningDisableable
  );
  const regImage = Array.isArray(reg.modalities?.input)
    ? reg.modalities!.input!.includes('image')
    : undefined;
  const imageInput = regImage !== undefined ? regImage : base.imageInput;
  const cost = piCost(reg.pricing) ?? base.cost;
  const contextWindow = positive(reg.contextWindow) ?? base.contextWindow;
  const maxTokens = positive(reg.maxOutputTokens) ?? base.maxTokens;
  const toolCall = reg.toolCall !== undefined ? reg.toolCall : base.toolCall;
  const meta: ClientModelMeta = {
    ...base,
    reasoning: !!supported,
    ...(supported ? { thinkingLevelMap: piThinkingLevelMap(supported) } : {}),
  };
  if (contextWindow !== undefined) meta.contextWindow = contextWindow;
  if (maxTokens !== undefined) meta.maxTokens = maxTokens;
  if (toolCall !== undefined) meta.toolCall = toolCall;
  if (imageInput !== undefined) {
    meta.imageInput = imageInput;
    if (imageInput) meta.input = ['text', 'image'];
    else delete meta.input;
  }
  if (cost) meta.cost = cost;
  return meta;
}

/** Catalog lookup: full registered form `${provider}/${model}` first, then bare model id. */
async function findCatalogModel(
  id: string,
  catalogList: () => Promise<CatalogProviderRecord[]>
): Promise<CatalogModel | undefined> {
  let providers: CatalogProviderRecord[];
  try {
    providers = await catalogList();
  } catch {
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
 * display data, a resolver failure must not fail the client setup.
 */
export async function resolveClientModelMeta(ids: string[]): Promise<Record<string, ClientModelMeta>> {
  const unique = [...new Set(ids.map((id) => (id || '').trim()).filter(Boolean))];
  const out: Record<string, ClientModelMeta> = {};
  if (unique.length === 0) return out;
  const deps = metaDepsSource?.();
  if (!deps) {
    for (const id of unique) if (VIRTUAL_AUTO_IDS.has(id)) out[id] = declaredVirtualMeta(id);
    return out;
  }

  const registry = deps.registry;
  const combos = new Set(registry.getCombos().map((c) => c.id));
  const variantExposures = registry.getVariantExposures();
  const variants = new Set(variantExposures.map((v) => v.id));
  const catalogList = deps.catalogList;

  for (const id of unique) {
    const declared = VIRTUAL_AUTO_IDS.has(id) ? declaredVirtualMeta(id) : undefined;
    try {
      if (VIRTUAL_AUTO_IDS.has(id)) {
        // Static base (name/ladder) stays in the caller (pi.ts PI_ALIAS_META);
        // the aggregated tier-member envelope rides on top when a registry is
        // live. Effort ladder stays the permissive full map — see virtual-meta.
        const env = await tierAliasEnvelope(registry, catalogList, id);
        out[id] = { ...declared, ...envToDisplayMeta(env), reasoning: true, thinkingLevelMap: piThinkingLevelMap() };
        continue;
      }
      if (combos.has(id)) {
        // Aggregate member capabilities from the fixed config list (see
        // virtual-meta.ts); the ladder stays permissive — each member is
        // clamped per request.
        const combo = registry.getCombos().find((c) => c.id === id);
        const env = combo ? await comboEnvelope(registry, catalogList, combo) : { memberCount: 0 };
        out[id] = { ...envToDisplayMeta(env), reasoning: true, thinkingLevelMap: piThinkingLevelMap() };
        continue;
      }
      if (variants.has(id)) {
        const exposure = variantExposures.find((v) => v.id === id);
        if (exposure?.base) {
          // A variant id pins its effort: the client must not draw a thinking
          // picker for it, but it still shows the base model's name, limits,
          // modalities, tool flag and price (same block `/v1/models` emits).
          const baseMeta = await registrationMeta(exposure.base, catalogList);
          delete baseMeta.thinkingLevelMap;
          out[id] = { ...baseMeta, reasoning: false };
          continue;
        }
        out[id] = { reasoning: false };
        continue;
      }
      const reg = registry.getModel(id) ?? registry.getModelsByUpstreamName(id)[0];
      if (reg) {
        out[id] = await registrationMeta(reg, catalogList);
        continue;
      }
      // Unregistered but catalogued (registry reloaded between UI and setup):
      // derive the effort ladder straight from the catalog's reasoningOptions,
      // through the SAME boot rule so a client's level list matches what the
      // router would serve (never `none` on an always-think row, never a ladder
      // on a budget-only/toggle row).
      const cat = await findCatalogModel(id, catalogList);
      if (cat) {
        const { effortLadderFor, catalogDisableable } = await import('../../providers/boot-direct.js');
        const supported = effortLadderFor(
          { ...cat, reasoningDisableable: cat.reasoningDisableable ?? catalogDisableable(cat) },
          cat.reasoning === true
        );
        out[id] = {
          ...displayMeta(cat),
          reasoning: !!supported,
          ...(supported ? { thinkingLevelMap: piThinkingLevelMap(supported) } : {}),
        };
      }
    } catch {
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
