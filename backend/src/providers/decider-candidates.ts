/**
 * Decision-plane model resolution — ONE cascade for every name that stands in
 * for "the model that answers a decision" (routing judge, console smart assign,
 * combo regrouping, `GET /api/admin/decider/resolve`).
 *
 * The CHAT ladder (ADR-0003 §1) is deliberately not reused here: a decision
 * call has no session ratchet, no tier escalation, no schema cascade and no
 * client-facing 404 contract. What it needs is (a) the decision-wire read that
 * keeps `systemone`-wire models in view (ADR-0008 §7) and (b) an ORDERED
 * candidate CHAIN, because a decision model that cannot answer leaves the
 * cascade at the default tier with nobody to blame.
 *
 * Four accepted spellings, in this order:
 *   1. a registered model id          → that model alone;
 *   2. a combo id                     → its REGISTERED members in config order
 *      (`resolveCombo`, never `pickComboLeader` — see the cursor rule below);
 *      a DISABLED combo (operator takedown, ADR-0003 §3) resolves to nothing;
 *   3. a bare tier alias `lite|plus|pro|ultra` → that rung's decision-surface
 *      pool in chain order (lite = price-then-id, so the cheapest answers
 *      first and a failure walks upward; plus/pro/ultra = declared window
 *      descending, so the strongest answers first and a failure walks down);
 *   4. empty / `auto`                 → `systemone.defaultModel`, resolved by
 *      the SAME cascade one level deep (a surface default may itself name a
 *      combo or a tier alias); never a second `auto`.
 *
 * Combo cursor rule: resolving a name must NEVER advance a rotation cursor.
 * `pickComboLeader` is the CHAT leader pick and consumes one rotation slot per
 * call; a decider preview that "resolves without spending anything"
 * (`routes/console.ts`) would otherwise steal a serving turn from the
 * operator's own traffic. Config order is the combo's failover order already
 * (ADR-0003 §3), which is all a decision chain needs — `selection`,
 * per-member `effortMap`, session bypass and cross-tier escalation stay
 * chat-surface semantics and are never read here.
 *
 * Health is an ORDERING input here, never an admission gate (ADR-0001 §4):
 * candidate ordering consults breaker health only to try a degraded candidate
 * LAST, not to drop it — a transient outage must not turn automatic routing
 * into the default tier. The executing decision call (`systemone/decide.ts`)
 * still admits through the shared registry gate (`admitExecution`) and records
 * its outcome (`recordSuccessScoped` / `recordFailureScoped`) like every other
 * non-orchestrator caller. `resolveDecider` keeps the stricter head-only
 * contract its console callers rely on, where an empty tier pool stays an
 * explicit refusal.
 */

import type { ModelRegistration } from '../config/types.js';
import type { TierLevel } from '../types/router.js';
import { loadConfig } from '../config/index.js';
import { MEMBER_TIER_ORDER } from './member-match.js';
import type { ProviderRegistry } from './registry.js';

export interface DeciderCandidate {
  model: ModelRegistration;
  /** Breaker/credential health read at resolve time (never a veto). */
  available: boolean;
}

export interface DeciderOptions {
  /**
   * Value used for spelling 4. Callers holding a live config object pass
   * `config.systemone?.defaultModel`; callers holding none let this module read
   * the disk config, which is what the console routes do today.
   */
  defaultModel?: string;
}

const isTierAlias = (raw: string): raw is TierLevel =>
  (MEMBER_TIER_ORDER as readonly string[]).includes(raw);

/**
 * The ordered candidate chain behind one decider name. Empty means the name
 * resolves to NOTHING routable (unknown id, combo with no registered members,
 * unconfigured tier pool, or neither a pick nor a default model) — callers
 * refuse loudly, they never invent a model.
 */
export function deciderCandidates(
  registry: ProviderRegistry,
  raw: string | undefined,
  opts?: DeciderOptions
): DeciderCandidate[] {
  const name = (raw || '').trim();

  let chain: ModelRegistration[];
  if (!name || name === 'auto') {
    const fallback = (opts?.defaultModel ?? loadConfig().systemone?.defaultModel ?? '').trim();
    // One level only: `auto → auto` is nothing routable, never a self-reference.
    chain = !fallback || fallback === 'auto'
      ? []
      : deciderCandidates(registry, fallback, { defaultModel: '' }).map((c) => c.model);
  } else if (isTierAlias(name)) {
    // healthyOnly = false: the chain keeps its unhealthy tail (see the header).
    chain = registry.getCandidateModelsForTier(name, false, { decisionSurface: true });
  } else if (registry.isCombo(name)) {
    // `disabled: true` is an operator takedown (ADR-0003 §3): the chat ladder
    // fails an explicit naming fast, and the decision plane must not keep
    // dialing the taken-down combo's members either. Empty = refused, never
    // silently served.
    chain = registry.isComboDisabled(name) ? [] : registry.resolveCombo(name);
  } else {
    const model = registry.getModel(name);
    chain = model ? [model] : [];
  }

  // Stable partition: available candidates first, declared order preserved
  // inside each group, so a healthy pool resolves exactly the head the chat
  // surfaces would have picked. One health read per candidate.
  const pairs = chain.map(model => ({ model, available: registry.modelAvailable(model).available }));
  pairs.sort((a, b) => Number(!a.available) - Number(!b.available));
  return pairs;
}

/**
 * The single PHYSICAL model that answers for a decider name — the console
 * cascade, unchanged: a registered id as-is, a combo's first member, a tier
 * alias's healthy decision-surface pool head, `auto`/empty →
 * `systemone.defaultModel`. `undefined` = nothing routable behind the name;
 * callers must refuse, never silently fall back.
 *
 * A tier alias keeps the explicit-refusal contract (all-unhealthy pool →
 * `undefined`, mirroring the `/v1/systemone` 503), because a console caller
 * wants to be told the rung is down rather than dial a breaker-open model.
 */
export function resolveDecider(
  registry: ProviderRegistry,
  raw: string | undefined,
  opts?: DeciderOptions
): ModelRegistration | undefined {
  const candidates = deciderCandidates(registry, raw, opts);
  if (candidates.length === 0) return undefined;
  if (isTierAlias((raw || '').trim())) return candidates.find(c => c.available)?.model;
  return candidates[0].model;
}
