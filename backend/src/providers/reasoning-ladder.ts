import type { ModelRegistration } from '../config/types.js';
import type { CatalogModel } from '../opencode/catalog/types.js';
import { catalogDisableable } from '../opencode/catalog/reasoning-declaration.js';
import {
  EFFORT_LADDER,
  EFFORT_TO_BUDGET,
  modelSupportsEfforts,
  type ReasoningEffort,
} from '../types/router.js';

/**
 * Catalog `reasoning_options` → the gateway's effort ladder for
 * `supportedReasoningEfforts`.
 *  - `effort`: intersect values with EFFORT_LADDER — the real tiers
 *    (glm-5.3 only has low/high/max, o3 has no xhigh, so the "boolean expands
 *    into the full ladder" assumption over-declares for this model set). A
 *    `toggle` beside the table means off is its own control, so `none` joins
 *    the table even when the vendor did not spell it as a level;
 *  - `budget_tokens` (no table): the window maps onto the ladder. `min > 0`
 *    with no off-toggle forbids `none` (zero is out of range — Gemini 2.5 Pro,
 *    Anthropic claude's native shape); `min` absent/≤0 allows it; a `toggle`
 *    beside the budget always allows it. `max` drops levels beyond the funded
 *    window. Every rung is a real budget on the native-budget wire, so nothing
 *    is invented — and the capability (`none` plus the levels) is preserved
 *    rather than collapsed to `[]`;
 *  - `toggle` alone: `[]` — on/off with no levels (a bare toggle is the ONE
 *    honest no-level shape, and resolving it to `[]` is what stops the qoder
 *    1210 replay; it is never `undefined`, which would re-expand to a ladder);
 *  - legacy data with no reasoning_options: fall back to the boolean-expanded
 *    ladder (backward compatibility).
 *
 * Shapes that read as "nothing declared" but mean three DIFFERENT things:
 *  - `reasoningOptions === []` (per-source declaration): the vendor publishes
 *    a table-less, toggle-less row — always-on, no control → `[]`, never the
 *    full ladder. Otherwise 971 always-on rows would advertise all seven
 *    levels and every ask would be "downgraded" onto a level the model does
 *    not name (ADR-0035 rule 3a).
 *  - `reasoningOptions === undefined` on a model the def marks reasoning-only:
 *    same honest `[]` when the model is `reasoningDisableable: false` (a
 *    hand-written def, or a plugin that withheld the table deliberately);
 *  - `reasoningOptions === undefined` otherwise: nothing declared → the
 *    documented boolean expansion.
 */
export function effortLadderFor(
  catModel: CatalogModel | undefined,
  isReasoning: boolean
): readonly ReasoningEffort[] | undefined {
  // An explicit catalog denial is authoritative: a stale ladder/options row
  // never resurrects reasoning for a model the catalog declares non-reasoning.
  if (catModel?.reasoning === false) return undefined;
  const opts = catModel?.reasoningOptions;
  if (Array.isArray(opts) && opts.length === 0) {
    // Always-on, no level control (models.dev's empty `reasoning_options`) OR a
    // def that deliberately withheld the table on an always-think model. Both
    // are "no explicit level", never the boolean-expanded ladder.
    if (catModel?.reasoningDisableable === false) return [];
    return isReasoning ? [] : undefined;
  }
  if (!Array.isArray(opts)) {
    // Legacy data with no options at all: the boolean expands to the full
    // ladder — minus `none` when the def states the model always thinks.
    return isReasoning ? fullLadder(catModel?.reasoningDisableable) : undefined;
  }
  const disableableForWithholding = catModel?.reasoningDisableable ?? catalogDisableable(catModel);
  const budget = opts.find((o) => o?.type === 'budget_tokens');
  const minBudget = budget && typeof budget.min === 'number' && budget.min > 0 ? budget.min : undefined;
  const maxBudget = budget && typeof budget.max === 'number' ? budget.max : undefined;
  const effortOpt = opts.find((o) => o?.type === 'effort');
  if (effortOpt && Array.isArray(effortOpt.values) && effortOpt.values.length > 0) {
    const allowed = effortOpt.values.filter(
      (v): v is ReasoningEffort => (EFFORT_LADDER as readonly string[]).includes(v)
    );
    if (allowed.length > 0) {
      // A declared `toggle` beside the table means off is a real control; the
      // table simply does not spell it as a level. Restore `none` so a client's
      // explicit off (and the `none` ladder rung) reaches the wire as on/off.
      const withToggleNone =
        opts.some((o) => o?.type === 'toggle') && !allowed.includes('none') ? ['none' as ReasoningEffort, ...allowed] : allowed;
      // A budget window BESIDE the table bounds only what it describes: a rung
      // whose budget estimate OVERFLOWS `max` is one the vendor rejects (e.g.
      // `max` 65536 on a `{max:63999}` relay) → trim. A rung whose estimate sits
      // BELOW `min` is still a legal request (the adapter's `Math.max(floor, …)`
      // raises it; the estimate is an abstraction, not the field value), so it
      // is KEPT. `none` is a DISABLED block the table itself declares, NOT a tiny
      // budget, so a positive `min` never trims a `none` the table spelled — the
      // table is the authority for off on a table+budget row (a budget-only row
      // is judged by `catalogDisableable` instead). Only `max` is a hard bound.
      const trimmed = budget
        ? withToggleNone.filter((e) => e === 'none' || maxBudget === undefined || EFFORT_TO_BUDGET[e] <= maxBudget)
        : withToggleNone;
      return withoutForbiddenNone(trimmed, disableableForWithholding);
    }
  }
  // A declared `toggle` beside an unnamable/absent table is the ONE "on/off,
  // no levels" truth (the bare toggle) — but only when there is NO budget, which
  // is itself a control (handled just below).
  if (!budget) {
    if (opts.some((o) => o?.type === 'toggle')) return [];
    // A declared table with NO usable level is "no explicit level control" —
    // never expanded into a full ladder. `[]` already withholds `none`: the
    // router reads it as "no level to offer", and the wire-side clamp keeps the
    // model's own always-think behaviour (the qoder 1210 replay is the net).
    return [];
  }
  // A budget IS the model's reasoning control (with or without a toggle beside
  // it — Gemini 2.5 Flash / claude-haiku ship `toggle + budget`): the caller
  // sets a token window, so map the window onto the ladder so a level ask
  // becomes a concrete budget on the native-budget wire. The ladder must stay
  // INSIDE the window on BOTH ends:
  //  - `max` drops rungs whose budget estimate exceeds the funded ceiling;
  //  - `min` drops every rung whose budget is BELOW the vendor's floor — except
  //    `none` when a toggle (or a zero-legal `min`) says off exists, because
  //    "off" is a DISABLED block, not a tiny budget. Without this, a `none` ask
  //    on an always-think budget model clamps to `minimal` (512) and sends a
  //    budget the vendor rejects (measured: 135 rows, e.g. claude `min: 1024`).
  // Every surviving rung is a budget the model accepts, so nothing is invented.
  if (!isReasoning) return undefined;
  const hasToggle = opts.some((o) => o?.type === 'toggle');
  const noneAllowed = hasToggle || minBudget === undefined;
  const base = disableableForWithholding === false || !noneAllowed
    ? EFFORT_LADDER.filter((e) => e !== 'none')
    : EFFORT_LADDER;
  const within = base.filter((e) => {
    if (e === 'none') return noneAllowed; // off = disabled block, not a budget
    const b = EFFORT_TO_BUDGET[e];
    if (maxBudget !== undefined && b > maxBudget) return false;
    if (minBudget !== undefined && b < minBudget) return false;
    return true;
  });
  // Never an empty array (the model was SELECTED and must be served at some
  // level — `[]` reads as "no control"). When the window filtered everything,
  // fall back to the rung nearest the window's floor/ceiling.
  if (within.length > 0) return within;
  const preferred = minBudget !== undefined
    ? [...base].filter((e) => e !== 'none').sort((a, b) => EFFORT_TO_BUDGET[a] - EFFORT_TO_BUDGET[b])[0]
    : base[0];
  return [preferred ?? base[0]!];
}

/** The boolean-expanded ladder, honouring an always-think declaration. */
function fullLadder(disableable: boolean | undefined): readonly ReasoningEffort[] {
  return disableable === false ? EFFORT_LADDER.filter((e) => e !== 'none') : EFFORT_LADDER;
}

/** Strip `none` from a declared table when the def says the model always
 *  thinks. A table that empties under the strip stays EMPTY (no level control)
 *  — it must never fall back to a ladder that re-admits the forbidden level. */
function withoutForbiddenNone(
  levels: readonly ReasoningEffort[],
  disableable: boolean | undefined
): readonly ReasoningEffort[] {
  if (disableable !== false) return levels;
  return levels.filter((e) => e !== 'none');
}

export interface ResolvedModelReasoning {
  /** Tri-state reasoning capability: undefined = unstated. */
  thinking?: boolean;
  /** Effective effort ladder; [] = on/off with no caller-visible levels. */
  supported?: ReasoningEffort[];
  /** True when the client picker has at least one level to offer. */
  picker: boolean;
  /** True when the model always thinks (none forbidden). */
  alwaysThinks: boolean;
}

/**
 * ONE resolution for a model's reasoning capability: registration first, then
 * catalog fallback, with an explicit catalog `reasoning:false` authoritative.
 * Shared by client metadata, `/v1/models` blocks, and the gateway capability
 * map so the three surfaces cannot drift.
 */
export function resolveModelReasoning(
  reg: ModelRegistration | undefined,
  cat: CatalogModel | undefined
): ResolvedModelReasoning {
  if (cat?.reasoning === false) {
    return { thinking: false, supported: undefined, picker: false, alwaysThinks: false };
  }
  const regDisableable =
    typeof reg?.reasoningDisableable === 'boolean' ? reg.reasoningDisableable : undefined;
  const catDisableable = cat?.reasoningDisableable ?? catalogDisableable(cat);
  const effectiveDisableable = regDisableable ?? catDisableable;
  const alwaysThinks = effectiveDisableable === false;

  const explicitEmptyRegLadder =
    Array.isArray(reg?.supportedReasoningEfforts) && reg.supportedReasoningEfforts.length === 0;
  let supported: ReasoningEffort[] | undefined = explicitEmptyRegLadder
    ? undefined
    : modelSupportsEfforts(
        reg?.supportedReasoningEfforts,
        reg?.supportsReasoningEffort,
        reg?.reasoningDisableable
      );
  if (supported === undefined && !explicitEmptyRegLadder) {
    const ladderCat = cat
      ? { ...cat, reasoningDisableable: effectiveDisableable }
      : undefined;
    const derived = effortLadderFor(ladderCat, cat?.reasoning === true);
    supported = derived ? [...derived] : undefined;
  }
  const thinking =
    cat?.reasoning === true
      ? true
      : cat?.reasoning === false
        ? false
        : supported !== undefined || alwaysThinks
          ? true
          : undefined;
  return {
    ...(thinking !== undefined ? { thinking } : {}),
    ...(supported !== undefined ? { supported } : {}),
    picker: supported !== undefined && supported.length > 0,
    alwaysThinks,
  };
}
