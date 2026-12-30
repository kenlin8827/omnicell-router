import type { ProviderRegistry } from '../providers/registry.js';
import type { ModelRegistration, ModelVariant } from '../config/types.js';
import type { CatalogProviderRecord } from '../opencode/catalog/types.js';
import type { GatewayCatalog, GatewayCatalogCapabilities } from '../plugins/types.js';
import {
  comboEnvelope,
  findMemberCatalogRecords,
  resolveModelFacts,
  tierAliasEnvelope,
  TIER_LADDER,
  type ResolvedModelFacts,
  type VirtualEnvelope,
} from '../providers/virtual-meta.js';
import { EFFORT_LADDER } from '../types/router.js';
import { resolveModelReasoning, type ResolvedModelReasoning } from '../providers/reasoning-ladder.js';

/**
 * The capability half of the gateway catalog handed to client-gateway plugins
 * (ADR-0017 `catalog()`).
 *
 * A vendor client draws its model picker, its compaction budget and its
 * thinking-level control from whatever the gateway advertises. The ids alone
 * are not enough: with capabilities absent a client either invents a number
 * (Cursor's 200K constant compacted a 1M-context model early) or offers no
 * level at all. This module projects the REAL facts the routing plane already
 * holds — the resolved effort ladder (post ADR-0035 `none` withholding) and the
 * catalog `limit` / modalities — into ONE map keyed by gateway-visible id.
 *
 * Shape rules (they are what keeps the advertisement honest):
 *  - a concrete id reports what its registration will actually serve;
 *  - a virtual id (`auto` / tier alias / combo) reports the member-set
 *    envelope for the capabilities this record carries (declared rung window
 *    for tier aliases and `auto` per ADR-0041, safe-min context for combos,
 *    union image input) and the permissive full ladder for EFFORT — the
 *    gateway clamps per request and reports the served level on
 *    `X-OCR-Thinking-*`, the same contract `/v1/models` already publishes for
 *    virtual refs (see virtual-meta.ts). The wider envelope (tool,
 *    structured-output, temperature, pricing, leader name) stays on the
 *    `/v1/models` block;
 *  - an id whose facts are unknown is ABSENT from the map, never defaulted.
 */

/** Limiting envelope values for a virtual ref, in the gateway vocabulary. */
function virtualCapabilities(env: VirtualEnvelope): GatewayCatalogCapabilities {
  return {
    ...(env.contextWindow ? { contextWindow: env.contextWindow } : {}),
    ...(env.maxTokens ? { maxOutputTokens: env.maxTokens } : {}),
    ...(env.imageInput ? { vision: true } : {}),
    // Virtual refs resolve their member per request; the gateway clamps to
    // what the member can serve, so the ladder is advertised permissively —
    // exactly the claim `virtualModelsDevBlock` makes for a non-empty
    // `/v1/models` alias (reasoning: true + the full ladder). An empty alias
    // has no member to route and makes no thinking claim.
    ...(env.memberCount > 0
      ? { thinking: true, supportedEfforts: [...EFFORT_LADDER] }
      : {}),
  };
}

function concreteCapabilities(
  facts: ResolvedModelFacts,
  reasoning: ResolvedModelReasoning,
  defaultEffort: string | undefined
): GatewayCatalogCapabilities {
  // Registration declaration first, catalog fallback — the ONE resolver shared
  // with client metadata and `/v1/models`. An explicit registration input
  // denial suppresses a catalog `attachment:true`.
  const maxOutputTokens = facts.maxOutputTokens;
  const contextWindow = facts.contextWindow;
  const supported = reasoning.supported;
  // A pin the ladder cannot serve is not a fact this id can state — the
  // pipeline would clamp the ask away, so advertising it would pre-select a
  // level the request never sends. Publish it only where it survives.
  const pinned =
    defaultEffort && reasoning.picker && (supported as readonly string[] | undefined)?.includes(defaultEffort)
      ? (defaultEffort as GatewayCatalogCapabilities['defaultEffort'])
      : undefined;
  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    // Tri-state: undefined = unstated (omitted), false = an explicit denial
    // that a gateway must honour rather than treat as "no fact".
    ...(facts.imageInput !== undefined ? { vision: facts.imageInput } : {}),
    ...(reasoning.thinking !== undefined ? { thinking: reasoning.thinking } : {}),
    ...(reasoning.picker && supported ? { supportedEfforts: [...supported] } : {}),
    ...(pinned ? { defaultEffort: pinned } : {}),
  };
}

/**
 * Registry identity for the projection: every input that can change the
 * result (model ids, home tiers, resolved effort tables, the always-think
 * fact, variant siblings, combo compositions, registration limits/modalities
 * and the catalog-facts revision bumped by every pool rebuild).
 */
function registrySignature(registry: ProviderRegistry): string {
  const parts: string[] = [];
  const catalogRevision =
    (registry as { getCatalogFactsRevision?: () => number }).getCatalogFactsRevision?.() ?? 0;
  for (const model of registry.getAllModels()) {
    parts.push(
      `${model.id}\u0001${model.tier ?? ''}\u0001${(model.supportedReasoningEfforts ?? []).join(',')}` +
        `\u0001${model.supportsReasoningEffort === true ? '1' : model.supportsReasoningEffort === false ? '0' : ''}` +
        `\u0001${model.reasoningDisableable === false ? '0' : model.reasoningDisableable === true ? '1' : ''}` +
        `\u0001${model.defaultEffort ?? ''}\u0001${model.maxOutputTokens ?? ''}` +
        `\u0001${model.upstreamModel ?? ''}\u0001${model.contextWindow ?? ''}` +
        `\u0001${JSON.stringify(model.modalities ?? null)}` +
        `\u0001${model.toolCall === true ? '1' : model.toolCall === false ? '0' : ''}` +
        `\u0001${model.structuredOutput === true ? '1' : model.structuredOutput === false ? '0' : ''}` +
        `\u0001${model.temperature === true ? '1' : model.temperature === false ? '0' : ''}` +
        `\u0001${JSON.stringify(model.pricing ?? null)}` +
        `\u0001${(model.variants ?? []).map((v) => `${v.id}:${v.reasoningEffort ?? ''}`).join(',')}`
    );
  }
  for (const variant of registry.getVariantExposures()) {
    parts.push(`v:${variant.id}\u0001${variant.base.id}\u0001${variant.variant.reasoningEffort ?? ''}`);
  }
  for (const combo of registry.getCombos()) {
    parts.push(
      `c:${combo.id}\u0001${combo.disabled === true ? 'off' : 'on'}\u0001${combo.models
        .map((m) => (typeof m === 'string' ? m : m.id))
        .join(',')}`
    );
  }
  const projectionRegistry = registry as {
    getTierPolicies?: () => unknown;
    getAutoAllowedTiers?: () => unknown;
    getAutoDecision?: () => { fingerprint?: string } | null;
  };
  parts.push(`tiers:${JSON.stringify(projectionRegistry.getTierPolicies?.() ?? null)}`);
  parts.push(`autoAllowed:${JSON.stringify(projectionRegistry.getAutoAllowedTiers?.() ?? null)}`);
  parts.push(`autoDecision:${projectionRegistry.getAutoDecision?.()?.fingerprint ?? ''}`);
  parts.push(`cat:${catalogRevision}`);
  return parts.join('\u0002');
}

/** Ids-only catalog — the pre-capability shape, used while a build is in flight. */
function baseCatalog(registry: ProviderRegistry): GatewayCatalog {
  const models = registry.getAllModels().map((m) => ({ id: m.id, label: m.upstreamModel }));
  const seen = new Set(models.map((m) => m.id));
  const exposures =
    typeof (registry as { getVariantExposures?: () => { id: string; base: { upstreamModel: string }; variant: { id: string } }[] })
      .getVariantExposures === 'function'
      ? registry.getVariantExposures()
      : [];
  for (const exposure of exposures) {
    if (seen.has(exposure.id)) continue;
    seen.add(exposure.id);
    models.push({
      id: exposure.id,
      label: `${exposure.base.upstreamModel}-${exposure.variant.id}`,
    });
  }
  const combos =
    typeof (registry as { getCombos?: () => { id: string; disabled?: boolean; models?: unknown[] }[] })
      .getCombos === 'function'
      ? registry.getCombos()
      : [];
  for (const combo of combos) {
    if (combo.disabled === true) continue;
    if (Array.isArray(combo.models) && combo.models.length === 0) continue;
    if (
      typeof (registry as { resolveCombo?: (id: string) => unknown[] }).resolveCombo === 'function' &&
      registry.resolveCombo(combo.id).length === 0
    ) {
      continue;
    }
    if (seen.has(combo.id)) continue;
    seen.add(combo.id);
    models.push({ id: combo.id, label: combo.id });
  }
  return {
    virtualModels: ['auto', ...TIER_LADDER],
    models,
  };
}

export interface ProjectedGatewayCatalog {
  catalog: GatewayCatalog;
  names: Map<string, string>;
  /** True when `listCatalog` rejected; callers that publish a refreshed
   *  surface must reject the build instead of persisting registration facts as
   *  if the catalog had said nothing. */
  catalogFetchFailed: boolean;
}

/** Build the capability map against one catalog snapshot. `onlyIds` is used
 *  by follow-catalog fingerprinting to project just the ids a surface exposes
 *  through the SAME capability rules (never a second copy of the matrix). */
export async function projectGatewayCatalog(
  registry: ProviderRegistry,
  listCatalog: () => Promise<CatalogProviderRecord[]>,
  onlyIds?: ReadonlySet<string>
): Promise<ProjectedGatewayCatalog> {
  const catalog = baseCatalog(registry);
  if (onlyIds) catalog.models = catalog.models.filter((m) => onlyIds.has(m.id));
  const capabilities: Record<string, GatewayCatalogCapabilities> = {};

  // Memoize the catalog list for this build: every envelope / lookup call
  // would otherwise re-fetch the same in-memory aggregate.
  let providers: CatalogProviderRecord[] | undefined;
  let catalogFetchFailed = false;
  const listOnce = async (): Promise<CatalogProviderRecord[]> => {
    if (!providers) {
      try {
        providers = await listCatalog();
      } catch {
        catalogFetchFailed = true;
        providers = [];
      }
    }
    return providers;
  };

  const models = registry.getAllModels().filter((m) => !onlyIds || onlyIds.has(m.id));
  const exposures =
    typeof (registry as { getVariantExposures?: () => { id: string; base: ModelRegistration; variant: ModelVariant }[] })
      .getVariantExposures === 'function'
      ? registry.getVariantExposures()
      : [];
  const catalogIds = new Set(models.map((m) => m.id));
  for (const exposure of exposures) {
    if (!onlyIds || onlyIds.has(exposure.id)) catalogIds.add(exposure.base.id);
  }
  const { byId } = await findMemberCatalogRecords([...catalogIds], listOnce);
  // The display name rides on the SAME snapshot as the capabilities: a
  // resolution read is synchronous and must never await the catalog. Absent
  // name (no record, or a record that states none) stays absent.
  const names = new Map<string, string>();
  for (const [id, cat] of byId) {
    const name = typeof cat.name === 'string' ? cat.name.trim() : '';
    if (name) names.set(id, name);
  }
  for (const model of models) {
    const cat = byId.get(model.id);
    const reasoning = resolveModelReasoning(model, cat);
    const variants = (model.variants ?? []).map((v) => ({
      id: `${model.id}-${v.id}`,
      effort: v.reasoningEffort,
    }));
    capabilities[model.id] = {
      ...concreteCapabilities(resolveModelFacts(model, cat), reasoning, model.defaultEffort),
      ...(variants.length > 0 ? { variants } : {}),
    };
  }

  // Pinned variant siblings are advertised ids too: they inherit their base
  // model's limits/vision/thinking facts, while the variant id itself pins the
  // effort (no supportedEfforts/defaultEffort picker, no recursive variants).
  for (const exposure of exposures) {
    if (onlyIds && !onlyIds.has(exposure.id)) continue;
    const baseCat = byId.get(exposure.base.id);
    const baseCaps = concreteCapabilities(
      resolveModelFacts(exposure.base, baseCat),
      resolveModelReasoning(exposure.base, baseCat),
      undefined
    );
    const variantCaps: GatewayCatalogCapabilities = { ...baseCaps };
    delete variantCaps.supportedEfforts;
    delete variantCaps.defaultEffort;
    capabilities[exposure.id] = variantCaps;
    const baseName = typeof baseCat?.name === 'string' ? baseCat.name.trim() : '';
    if (baseName) names.set(exposure.id, baseName);
  }

  // Virtual refs (auto + tier aliases) and combos: member-set envelope.
  for (const alias of ['auto', ...TIER_LADDER]) {
    if (onlyIds && !onlyIds.has(alias)) continue;
    const env = await tierAliasEnvelope(registry, listOnce, alias);
    const caps = virtualCapabilities(env);
    // An empty rung still publishes its DECLARED window (ADR-0041); only a
    // ref with no stated facts at all stays absent.
    if (Object.keys(caps).length > 0) capabilities[alias] = caps;
    if (env.leaderName) names.set(alias, env.leaderName);
  }
  for (const combo of registry.getCombos()) {
    if (onlyIds && !onlyIds.has(combo.id)) continue;
    if (combo.disabled === true) continue;
    const env = await comboEnvelope(registry, listOnce, combo);
    if (env.leaderName) names.set(combo.id, env.leaderName);
    const caps = virtualCapabilities(env);
    if (Object.keys(caps).length === 0) {
      catalog.models = catalog.models.filter((m) => m.id !== combo.id);
      continue;
    }
    capabilities[combo.id] = caps;
  }

  return { catalog: { ...catalog, capabilities }, names, catalogFetchFailed };
}

/**
 * Async-refresh snapshot: `catalog()` is a SYNC host seam called on the
 * request path, so a registry change kicks a background rebuild and the
 * previous snapshot keeps serving until it lands. The first call after boot
 * answers with ids only (the pre-existing contract) — never a blocked request.
 */
export class GatewayCatalogProjection {
  private snapshot: GatewayCatalog | undefined;
  private names: Map<string, string> | undefined;
  private builtSignature = '';
  private inFlight: string | undefined;
  private inFlightPromise: Promise<void> | undefined;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly listCatalog: () => Promise<CatalogProviderRecord[]>
  ) {}

  private kickRebuild(signature: string): Promise<void> {
    if (this.inFlight === signature && this.inFlightPromise) return this.inFlightPromise;
    this.inFlight = signature;
    const promise = projectGatewayCatalog(this.registry, this.listCatalog)
      .then((next) => {
        // A rebuild for a stale signature must not overwrite a newer one.
        if (this.inFlight !== signature) return;
        if (next.catalogFetchFailed) {
          throw new Error('gateway catalog projection: catalog source unavailable');
        }
        if (registrySignature(this.registry) !== signature) {
          throw new Error('gateway catalog projection stale: registry changed during rebuild');
        }
        this.snapshot = next.catalog;
        this.names = next.names;
        this.builtSignature = signature;
      })
      .finally(() => {
        if (this.inFlight === signature) {
          this.inFlight = undefined;
          this.inFlightPromise = undefined;
        }
      });
    this.inFlightPromise = promise;
    return promise;
  }

  get(): GatewayCatalog {
    const signature = registrySignature(this.registry);
    if (this.snapshot && this.builtSignature === signature) return this.snapshot;
    if (this.inFlight !== signature) {
      void this.kickRebuild(signature).catch(() => {
        // get() is the synchronous best-effort read path; ensureFresh() is the
        // failure-propagating write path.
      });
    }
    return this.snapshot ?? baseCatalog(this.registry);
  }

  /** Wait for the current snapshot to match the live registry/catalog. Used
   *  by metadata writes that must not snapshot a pre-rebuild capability map. */
  async ensureFresh(): Promise<void> {
    const signature = registrySignature(this.registry);
    if (this.snapshot && this.builtSignature === signature) return;
    await this.kickRebuild(signature);
    if (registrySignature(this.registry) !== signature) {
      throw new Error('gateway catalog projection stale: registry changed during rebuild');
    }
    if (!this.snapshot || this.builtSignature !== signature) {
      throw new Error('gateway catalog projection failed');
    }
  }

  /**
   * Catalog display name for a gateway-visible id, read from the SAME
   * snapshot as `get()`. Ensure-first: a caller that only ever resolves
   * models still kicks the (best-effort) build. Undefined until the first
   * build lands (or when the catalog states none) — never a guess.
   */
  nameOf(id: string): string | undefined {
    this.get();
    return this.names?.get(id);
  }
}
