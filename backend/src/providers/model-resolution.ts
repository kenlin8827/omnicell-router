import type { ModelRegistration, ModelVariant } from '../config/types.js';
import { tierFromVirtualEntry } from '../auth/model-access.js';
import type { ReasoningEffort, TierLevel } from '../types/router.js';
import { withheldMessage, type WithheldModel } from './withheld-models.js';

/**
 * The model-resolution ladder (ADR-0003's addressing ladder), extracted from
 * the request pipeline so every reader — execution, the console, and a
 * client-gateway plugin's metadata preview — asks ONE question the same way.
 *
 * This function is PURE: it reads the registry, never mutates a request, never
 * draws a selection and never advances a rotation cursor. The caller applies
 * the mutations (forceTier, rewrite to the variant base, effort pin) and keeps
 * its own admission checks (API-key model policy) out of here.
 *
 * Order is the shipped contract and must not be rearranged:
 *   tier alias → registered id → variant sibling → withheld id → `#` typo →
 *   bare upstream name → combo id → `auto` / unresolved.
 */
export interface ModelRegistryView {
  getModel(modelId: string): ModelRegistration | undefined;
  resolveVariantRef(modelId: string): { base: ModelRegistration; variant: ModelVariant } | null;
  getModelsByUpstreamName(bareName: string, upstreamHost?: string): ModelRegistration[];
  isCombo(modelId: string): boolean;
  isComboDisabled(modelId: string): boolean;
  resolveCombo(comboId: string): ModelRegistration[];
  /**
   * The withheld entry a requested id names — an id the pool builder KNOWS and
   * deliberately kept out of routing (provider takedown, model disabled in the
   * catalog, provider with no credential, unroutable definition). Optional so a
   * caller with a narrower registry view keeps compiling; an implementation that
   * omits it simply never refuses on that axis. A live id / variant / combo /
   * live bare name must always win over a withheld entry — that ordering is the
   * implementation's job (see `ProviderRegistry.withheldModel`).
   */
  withheldModel?(modelId: string): WithheldModel | undefined;
}

export type ModelResolution =
  | { kind: 'tier'; tier: TierLevel }
  | { kind: 'registered'; model: ModelRegistration }
  | { kind: 'variant'; model: ModelRegistration; variantId: string; effort: ReasoningEffort }
  | { kind: 'legacy'; model: ModelRegistration }
  | { kind: 'combo'; comboId: string }
  | { kind: 'auto' }
  | { kind: 'unresolved' }
  | { kind: 'error'; statusCode: 404; message: string };

export interface ModelResolutionOptions {
  /**
   * ORIGINAL host the client dialed on the MITM transport (after TLS termination).
   * Only breaks ties for a bare upstream name; the native /v1 path passes
   * nothing because its `Host` header is client-controlled.
   */
  upstreamHost?: string;
}

export function resolveModel(
  requested: string | undefined,
  registry: ModelRegistryView,
  opts?: ModelResolutionOptions
): ModelResolution {
  // Routing-name matching trims once. `request.model` itself stays verbatim
  // end-to-end (wire/capture bytes are never rewritten).
  const modelName = (requested ?? '').trim();
  const bareTier = tierFromVirtualEntry(modelName);
  if (bareTier) return { kind: 'tier', tier: bareTier };

  if (modelName && modelName !== 'auto') {
    const specific = registry.getModel(modelName);
    if (specific) return { kind: 'registered', model: specific };

    const variantRef = registry.resolveVariantRef(modelName);
    if (variantRef) {
      return {
        kind: 'variant',
        model: variantRef.base,
        variantId: variantRef.variant.id,
        effort: variantRef.variant.reasoningEffort,
      };
    }

    // Known-but-withheld ids refuse LOUDLY. A provider the operator disabled, a
    // model disabled in the catalog, a provider with no credential and a
    // definition that cannot be routed all leave the pool deterministically, so
    // silently falling through to `auto` would serve a DIFFERENT model with no
    // signal anywhere — the same invisible drift the `#variant` typo and
    // disabled-combo branches below exist to prevent. An id the gateway has
    // never seen keeps the documented `auto` fallback; transient exclusions are
    // never recorded as withheld (providers/withheld-models.ts).
    const withheld = registry.withheldModel?.(modelName);
    if (withheld) {
      return { kind: 'error', statusCode: 404, message: withheldMessage(modelName, withheld) };
    }

    if (modelName.includes('#')) {
      // `#variant` is explicit syntax — a typo must fail loud instead of
      // silently auto-routing (invisible model drift is exactly the
      // failure mode variant ids exist to prevent).
      const hash = modelName.indexOf('#');
      return {
        kind: 'error',
        statusCode: 404,
        message: `Variant '${modelName.slice(hash + 1)}' not found for model '${modelName.slice(0, hash)}'`,
      };
    }

    // Bare upstream name (no provider prefix). A live combo id keeps the
    // combo meaning — resolving the same name to one physical same-named
    // member would be the model/billing drift the combo contract forbids.
    const bareHits = registry.getModelsByUpstreamName(modelName, opts?.upstreamHost);
    if (bareHits.length > 0 && !registry.isCombo(modelName)) {
      return { kind: 'legacy', model: bareHits[0] };
    }
  }

  const comboByName = modelName && registry.isCombo(modelName) ? modelName : undefined;
  if (comboByName) {
    if (registry.isComboDisabled(comboByName)) {
      return {
        kind: 'error',
        statusCode: 404,
        message: `Combo '${comboByName}' is disabled — re-enable it in the console or choose another model.`,
      };
    }
    if (registry.resolveCombo(comboByName).length === 0) {
      return {
        kind: 'error',
        statusCode: 404,
        message: `Combo '${comboByName}' has no registered member models — sync the member providers' model lists (console provider pull) or fix the ids in config.combos; boot logs name every provider excluded for zero models.`,
      };
    }
    return { kind: 'combo', comboId: comboByName };
  }

  if (modelName === 'auto') return { kind: 'auto' };
  return { kind: 'unresolved' };
}
