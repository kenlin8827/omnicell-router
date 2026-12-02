import type { CatalogModel } from './types.js';

/**
 * The catalog's DECLARED on/off fact for a reasoning model — the one reader of
 * "may this model be turned off?", shared by the boot/routing side
 * (`providers/boot-direct.ts`) and the published-capability side
 * (`providers/virtual-meta.ts`).
 *
 * It lives in this neutral module rather than `boot-direct` because both
 * consumers need it and `virtual-meta` is imported by `boot-direct`, so
 * exporting it from `boot-direct` would close a load-time module cycle — the
 * same class of failure as the `surfaces/table.ts` cycle the body-admission ADR
 * documents.
 *
 * models.dev spells "off exists" four ways, and this function reads all four:
 *  - a bare `toggle` row (no effort table) — an on/off control, no levels;
 *  - an effort table containing `none` — off is spelled as a level;
 *  - a `toggle` beside an effort table or budget — off is that toggle;
 *  - a budget whose `min` is absent or ≤ 0 — budget ZERO is a legal request.
 *
 * It spells "always thinks" three ways:
 *  - an effort table WITHOUT `none` and WITHOUT a `toggle` (2,873 rows — OpenAI
 *    `gpt-5` / `gpt-6-astra`, Gemini 3.x). A `budget` beside the table does NOT
 *    cancel this: `min: 1024` is a relay's thinking-ON floor, not the off fact,
 *    and reading it as "always thinks" clamped real off-asks up to `low` on the
 *    162 claude-opus relay rows — a silent capability LOSS.
 *  - an empty `[]` (971 rows — MiniMax M2): always-on, no control at all;
 *  - a budget-only row with `min > 0` and no toggle: zero is out of range, so
 *    off is inexpressible (87 rows — Anthropic claude `min: 1024`, Gemini 2.5
 *    Pro `min: 128`).
 *
 * The `min` of a budget-only row therefore DOES decide (zero legal or not);
 * the `min` beside an effort table does NOT (the table shape decides). Returns
 * `undefined` only when the declaration states no ladder and no budget.
 */
export function catalogDisableable(catModel: CatalogModel | undefined): boolean | undefined {
  const opts = catModel?.reasoningOptions;
  if (!Array.isArray(opts) || opts.length === 0) return undefined;
  const hasToggle = opts.some((o) => o?.type === 'toggle');
  const effort = opts.find((o) => o?.type === 'effort');
  const hasEffortTable = !!(effort && Array.isArray(effort.values) && effort.values.length > 0);

  // A bare toggle (no table to decide against) asserts off on its own.
  if (hasToggle && !hasEffortTable && !opts.some((o) => o?.type === 'budget_tokens')) return true;

  if (hasEffortTable) {
    // `none` in the table ⇒ off is a level. Otherwise the TOGGLE decides (a
    // toggle beside the table is off; no toggle ⇒ always-think). A budget
    // beside the table never overrides either way.
    if (effort!.values!.includes('none')) return true;
    return hasToggle ? true : false;
  }

  // A toggle + budget (no table) ⇒ off is the toggle. A budget ZERO is also
  // legal there, but the toggle already answers `true`; keep reading `min`
  // below so a budget-only row is judged by its range.
  const budget = opts.find((o) => o?.type === 'budget_tokens');
  if (budget) {
    if (hasToggle) return true;
    // Budget-only: `min > 0` ⇒ zero out of range ⇒ always-think; absent or ≤ 0
    // ⇒ zero legal ⇒ off exists.
    return typeof budget.min === 'number' && budget.min > 0 ? false : true;
  }
  // A toggle with no table and no budget already returned above; anything left
  // states no ladder and no budget: "no control", which withholds nothing.
  return undefined;
}
