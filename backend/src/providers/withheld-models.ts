/**
 * Withheld models — the ids the gateway KNOWS about but keeps out of the routing pool.
 *
 * The pool builder excludes a provider or a model for reasons that are all
 * deterministic from the operator's point of view: a provider takedown, a model
 * the operator disabled in the catalog, a provider with no credential, a
 * definition that cannot be routed at all. Those ids leave the registry, which
 * keeps no memory of a retired model, so a client that keeps naming one used to
 * fall through the addressing ladder to `auto` and be served a DIFFERENT model
 * with no signal anywhere — the same silent model drift the `#variant` typo and
 * disabled-combo branches of the ladder exist to prevent.
 *
 * This module is that memory: the pool builder records what it withheld, the
 * registry installs the record with each pool apply, and the ladder consults it
 * as the LAST step before `auto` / unresolved. Only ids recorded here are
 * refused; an unknown name (a typo, a model the gateway has never seen) keeps
 * the documented `auto` fallback, and transient exclusions (`db_unreadable`,
 * `bind_failed`, `reconcile_push_failed`) are deliberately NOT recorded so a
 * store read that fails once cannot turn every pinned request into a 404.
 */

/** Machine-readable cause, aligned with `DirectBootResult.excluded[].reasonCode`. */
export type WithheldReasonCode =
  | 'operator_disabled'
  | 'model_disabled'
  | 'no_credential'
  | 'base_url_undetermined'
  | 'legacy_shaped_node'
  | 'self_loop'
  | 'invalid_upstream_url'
  | 'model_not_routable';

export interface WithheldModel {
  /** Full routing id (`<provider>/<model>`) as a client would address it. */
  id: string;
  provider: string;
  /** Bare upstream name, for the legacy bare-name addressing form. */
  upstreamModel?: string;
  reasonCode: WithheldReasonCode;
  /** Variant ids the definition declares, so both sibling forms are attributed. */
  variantIds?: string[];
}

export interface WithheldModelView {
  /** Exact id, `<id>-<variant>` sibling, `<id>#<variant>` or bare upstream name. */
  lookup(modelId: string): WithheldModel | undefined;
  readonly size: number;
}

export const EMPTY_WITHHELD_MODEL_VIEW: WithheldModelView = {
  lookup: () => undefined,
  size: 0,
};

export function buildWithheldModelView(entries: readonly WithheldModel[]): WithheldModelView {
  const byKey = new Map<string, WithheldModel>();
  // Bare names are the only ambiguous form (two providers can serve the same
  // upstream name). Deterministic first-wins by sorted id keeps the answer
  // stable across rebuilds instead of depending on exclusion order.
  const ordered = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const entry of ordered) {
    if (!entry.id) continue;
    byKey.set(entry.id, entry);
    for (const variantId of entry.variantIds ?? []) {
      if (!variantId) continue;
      if (!byKey.has(`${entry.id}-${variantId}`)) byKey.set(`${entry.id}-${variantId}`, entry);
      if (!byKey.has(`${entry.id}#${variantId}`)) byKey.set(`${entry.id}#${variantId}`, entry);
    }
    const bare = entry.upstreamModel;
    if (bare && !bare.includes('/') && !byKey.has(bare)) byKey.set(bare, entry);
  }
  return {
    lookup: (modelId: string) => (modelId ? byKey.get(modelId) : undefined),
    size: byKey.size,
  };
}

/**
 * The refusal a client gets. Named ids only — never the operator's free-text
 * takedown note, which is control-plane information and would leak into a
 * downstream error body.
 */
export function withheldMessage(requested: string, withheld: WithheldModel): string {
  const subject = `Model '${requested}'`;
  switch (withheld.reasonCode) {
    case 'operator_disabled':
      return `${subject} is not available — its provider '${withheld.provider}' is disabled by the operator. Re-enable the provider in the console or choose another model.`;
    case 'model_disabled':
      return `${subject} is not available — it is disabled in the model catalog. Enable it in the console or choose another model.`;
    case 'no_credential':
      return `${subject} is not available — its provider '${withheld.provider}' has no usable credential. Connect the provider in the console or choose another model.`;
    case 'base_url_undetermined':
      return `${subject} is not available — its provider '${withheld.provider}' has no resolvable endpoint. Fix the provider in the console or choose another model.`;
    case 'legacy_shaped_node':
      return `${subject} is not available — its provider '${withheld.provider}' uses a retired configuration shape. Re-save the provider in the console or choose another model.`;
    case 'self_loop':
      return `${subject} is not available — its provider '${withheld.provider}' points back at this gateway. Fix the provider endpoint in the console or choose another model.`;
    case 'invalid_upstream_url':
      return `${subject} is not available — its provider '${withheld.provider}' has an invalid upstream URL. Fix the provider in the console or choose another model.`;
    case 'model_not_routable':
    default:
      return `${subject} is not available — this gateway cannot route it (model type, modalities or wire unsupported). Choose another model.`;
  }
}
