import type { ProviderRegistry } from '../providers/registry.js';
import type { CatalogModel, CatalogProviderRecord } from '../opencode/catalog/types.js';
import type { GatewayCatalog, GatewayCatalogCapabilities } from '../plugins/types.js';
import {
  comboEnvelope,
  findMemberCatalogRecords,
  resolvedOutputCap,
  tierAliasEnvelope,
  TIER_LADDER,
  type VirtualEnvelope,
} from '../providers/virtual-meta.js';
import { EFFORT_LADDER, modelSupportsEfforts } from '../types/router.js';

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
 *    envelope for LIMITS (declared rung window for tier aliases and `auto`
 *    per ADR-0041, safe-min context for combos, intersection vision) and the
 *    permissive full ladder for EFFORT — the gateway clamps per request and
 *    reports the served level on `X-OCR-Thinking-*`, the same contract
 *    `/v1/models` already publishes for virtual refs (see virtual-meta.ts);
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
    // exactly the claim `virtualModelsDevBlock` already makes for
    // `/v1/models` (reasoning: true + the full ladder). Keeping the two
    // surfaces identical matters more than a per-pool intersection the
    // client cannot act on.
    ...(env.memberCount > 0
      ? { thinking: true, supportedEfforts: [...EFFORT_LADDER] }
      : {}),
  };
}

function concreteCapabilities(
  cat: CatalogModel | undefined,
  supported: readonly string[] | undefined,
  defaultEffort: string | undefined,
  registrationMaxOutputTokens?: number
): GatewayCatalogCapabilities {
  // The served model's effective output cap: registration declaration first,
  // catalog fallback (one rule shared with the virtual envelopes).
  const maxOutputTokens = resolvedOutputCap(registrationMaxOutputTokens, cat);
  const vision =
    cat?.attachment === true ||
    (Array.isArray(cat?.modalities?.input) && cat.modalities.input.includes('image'));
  // Tri-state: a declared `reasoning: false` is the catalog SAYING it does not
  // reason; an absent field is "not stated" and must not be turned into a
  // claim either way. A resolved ladder implies reasoning.
  const reasoningDeclared = cat?.reasoning === false ? false : cat?.reasoning === true ? true : undefined;
  const thinks = reasoningDeclared ?? (supported && supported.length > 0 ? true : undefined);
  // A pin the ladder cannot serve is not a fact this id can state — the
  // pipeline would clamp the ask away, so advertising it would pre-select a
  // level the request never sends. Publish it only where it survives.
  const pinned = defaultEffort && supported?.includes(defaultEffort) ? defaultEffort : undefined;
  return {
    ...(cat?.limit?.context ? { contextWindow: cat.limit.context } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(vision ? { vision: true } : {}),
    ...(thinks !== undefined ? { thinking: thinks } : {}),
    ...(supported && supported.length > 0 ? { supportedEfforts: [...supported] } : {}),
    ...(pinned ? { defaultEffort: pinned } : {}),
  };
}

/**
 * Registry identity for the projection: every input that can change the
 * result without a source sync (model ids, home tiers, resolved effort
 * tables, the always-think fact, variant siblings, combo compositions).
 * Catalog-side drift is picked up on the next rebuild regardless — a catalog
 * sync lands far less often than a console save.
 */
function registrySignature(registry: ProviderRegistry): string {
  const parts: string[] = [];
  for (const model of registry.getAllModels()) {
    parts.push(
      `${model.id}\u0001${model.tier ?? ''}\u0001${(model.supportedReasoningEfforts ?? []).join(',')}` +
        `\u0001${model.supportsReasoningEffort === true ? '1' : ''}\u0001${model.reasoningDisableable === false ? '0' : ''}` +
        `\u0001${model.defaultEffort ?? ''}\u0001${model.maxOutputTokens ?? ''}`
    );
  }
  for (const variant of registry.getVariantExposures()) parts.push(`v:${variant.id}`);
  for (const combo of registry.getCombos()) {
    parts.push(
      `c:${combo.id}\u0001${combo.disabled === true ? 'off' : 'on'}\u0001${combo.models
        .map((m) => (typeof m === 'string' ? m : m.id))
        .join(',')}`
    );
  }
  return parts.join('\u0002');
}

/** Ids-only catalog — the pre-capability shape, used while a build is in flight. */
function baseCatalog(registry: ProviderRegistry): GatewayCatalog {
  return {
    virtualModels: ['auto', ...TIER_LADDER],
    models: registry.getAllModels().map((m) => ({ id: m.id, label: m.upstreamModel })),
  };
}

/** Build the capability map against one catalog snapshot. */
async function project(
  registry: ProviderRegistry,
  listCatalog: () => Promise<CatalogProviderRecord[]>
): Promise<{ catalog: GatewayCatalog; names: Map<string, string> }> {
  const catalog = baseCatalog(registry);
  const capabilities: Record<string, GatewayCatalogCapabilities> = {};

  // Memoize the catalog list for this build: every envelope / lookup call
  // would otherwise re-fetch the same in-memory aggregate.
  let providers: CatalogProviderRecord[] | undefined;
  const listOnce = async (): Promise<CatalogProviderRecord[]> => {
    if (!providers) {
      try {
        providers = await listCatalog();
      } catch {
        providers = [];
      }
    }
    return providers;
  };

  const models = registry.getAllModels();
  const { byId } = await findMemberCatalogRecords(
    models.map((m) => m.id),
    listOnce
  );
  // The display name rides on the SAME snapshot as the capabilities: a
  // resolution read is synchronous and must never await the catalog. Absent
  // name (no record, or a record that states none) stays absent.
  const names = new Map<string, string>();
  for (const [id, cat] of byId) {
    const name = typeof cat.name === 'string' ? cat.name.trim() : '';
    if (name) names.set(id, name);
  }
  for (const model of models) {
    const supported = modelSupportsEfforts(
      model.supportedReasoningEfforts,
      model.supportsReasoningEffort,
      model.reasoningDisableable
    );
    const variants = (model.variants ?? []).map((v) => ({
      id: `${model.id}-${v.id}`,
      effort: v.reasoningEffort,
    }));
    capabilities[model.id] = {
      ...concreteCapabilities(byId.get(model.id), supported, model.defaultEffort, model.maxOutputTokens),
      ...(variants.length > 0 ? { variants } : {}),
    };
  }

  // Virtual refs (auto + tier aliases) and combos: member-set envelope.
  for (const alias of ['auto', ...TIER_LADDER]) {
    const env = await tierAliasEnvelope(registry, listOnce, alias);
    if (env.memberCount === 0) continue;
    capabilities[alias] = virtualCapabilities(env);
  }
  for (const combo of registry.getCombos()) {
    if (combo.disabled === true) continue;
    const env = await comboEnvelope(registry, listOnce, combo);
    if (env.memberCount === 0) continue;
    capabilities[combo.id] = virtualCapabilities(env);
  }

  return { catalog: { ...catalog, capabilities }, names };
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

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly listCatalog: () => Promise<CatalogProviderRecord[]>
  ) {}

  get(): GatewayCatalog {
    const signature = registrySignature(this.registry);
    if (this.snapshot && this.builtSignature === signature) return this.snapshot;
    if (this.inFlight !== signature) {
      this.inFlight = signature;
      void project(this.registry, this.listCatalog)
        .then((next) => {
          // A rebuild for a stale signature must not overwrite a newer one.
          if (this.inFlight !== signature) return;
          this.snapshot = next.catalog;
          this.names = next.names;
          this.builtSignature = signature;
        })
        .catch(() => {
          // best effort — the ids-only shape keeps serving
        })
        .finally(() => {
          if (this.inFlight === signature) this.inFlight = undefined;
        });
    }
    return this.snapshot ?? baseCatalog(this.registry);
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
