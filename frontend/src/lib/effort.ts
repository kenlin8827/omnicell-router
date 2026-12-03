/**
 * Frontend mirror of the backend 7-level thinking-effort ladder
 * (backend/src/types/router.ts `EFFORT_LADDER`). The wire value is
 * always one of these 7 strings; `none` is a real effort value meaning
 * "do not think", NOT a default or an omitted-field placeholder.
 *
 * Components import this constant rather than restating the array
 * inline so the dropdown, labels, autofill detector, and any future
 * formatter all share a single source of truth.
 */
export const EFFORT_LADDER = [
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
] as const;
export type ReasoningEffort = (typeof EFFORT_LADDER)[number];

/**
 * Thinking-budget estimate per level — mirror of backend `EFFORT_TO_BUDGET`
 * (`backend/src/types/router.ts`). A budget-only catalog row (`budget_tokens`
 * with no effort table) turns its `max` window into a level list through this
 * map: a level whose estimate exceeds the window is one the vendor cannot fund.
 */
export const EFFORT_TO_BUDGET: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 16384,
  xhigh: 32768,
  max: 65536,
};

/** UI-only "unset" sentinel for form fields. The save payload treats
 * this as "do not write the wire field at all" (i.e. `undefined` over
 * the wire), so it is NOT a member of `EFFORT_LADDER`. */
export const EFFORT_UNSET = '' as const;
export type EffortValue = ReasoningEffort | typeof EFFORT_UNSET;

/** Shared column template for the effort-map dialog's header + data rows:
 * [level label] [arrow] [mapped-level combobox]. ONE declaration — both the
 * tier page and the combos page render the same table. */
export const EFFORT_MAP_GRID = '78px 14px minmax(0, 1fr)';

/** i18n key for each reasoning-effort level. The label rendering is
 * `<wire> <localized>` so the protocol token the client will send
 * stays in view. */
export const EFFORT_I18N_KEY: Record<ReasoningEffort, string> = {
  none: 'pmEffortNone',
  minimal: 'pmEffortMinimal',
  low: 'pmEffortLow',
  medium: 'pmEffortMedium',
  high: 'pmEffortHigh',
  xhigh: 'pmEffortXhigh',
  max: 'pmEffortMax',
};

/** Normalize a raw config `effortMap` into the ladder-keyed form shape:
 *  unknown keys/values dropped; a missing key = passthrough. */
export const normalizeEffortMap = (raw: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (raw && typeof raw === 'object') {
    for (const k of EFFORT_LADDER) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === 'string' && (EFFORT_LADDER as readonly string[]).includes(v)) out[k] = v;
    }
  }
  return out;
};

/** Compact a form map to its ladder-known, non-empty entries before a write.
 *  Returns a fresh object; an empty result means "omit the key", never `{}`. */
export const serializeEffortMap = (map: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of EFFORT_LADDER) if (map[k]) out[k] = map[k];
  return out;
};

/** Write/erase ONE mapped level; '' = passthrough (the key is dropped, never `''`). */
export const setMappedLevel = (map: Record<string, string>, level: string, value: string): Record<string, string> => {
  const next = { ...map };
  if (value) next[level] = value;
  else delete next[level];
  return next;
};

/** Build the dropdown option list for a Combobox. Returns
 * `[{value, label}, ...]` with one entry for "unset" plus one per level in
 * `levels` (default: the full ladder). Pass a model's declared subset to keep
 * a picker from offering a level that model does not support. The label
 * format is:
 *   - `EFFORT_UNSET`  → the i18n `pmUnset` label (e.g. "unset")
 *   - `<effort>`      → `<effort><sep><localized>` so users see both the
 *                       protocol token and a short hint in their language
 */
export const effortOptionList = (t: (k: string) => string, levels: readonly string[] = EFFORT_LADDER, sep = ' ') =>
  [EFFORT_UNSET, ...levels].map((o) => ({
    value: o,
    label: o === EFFORT_UNSET ? t('op.pmUnset') : `${o}${sep}${t(`op.${EFFORT_I18N_KEY[o as ReasoningEffort]}`)}`,
  }));

/**
 * Frontend mirror of backend `effortLadderFor` + `catalogDisableable`: resolve
 * a catalog model record's effective thinking-level list.
 *  - `effort`-type options: values ∩ EFFORT_LADDER; a `toggle` beside the table
 *    restores the `none` rung (off is its own control);
 *  - `budget_tokens` (no table): the window maps onto the ladder — `max` drops
 *    levels beyond what it funds; `min > 0` with no toggle forbids `none`;
 *  - `toggle` / unresolvable: [] (no explicit level control);
 *  - an EMPTY options array is "always-on, no control" → [];
 *  - no options: legacy boolean → full-ladder fallback.
 * `budget.min` beside an EFFORT TABLE never decides on/off (a relay floor); it
 * only gates `none` for a budget-ONLY row. Keep in lockstep with the backend so
 * the edit dialog offers exactly what routing would serve.
 */
export function effectiveEffortLadder(m: {
  reasoning?: boolean;
  reasoningOptions?: { type: string; values?: string[]; min?: number; max?: number }[];
}): string[] {
  const opts = m.reasoningOptions;
  if (Array.isArray(opts) && opts.length === 0) return [];
  if (!Array.isArray(opts)) {
    return m.reasoning === true ? [...EFFORT_LADDER] : [];
  }
  const hasToggle = opts.some((o) => o?.type === 'toggle');
  const effortOpt = opts.find((o) => o?.type === 'effort');
  const hasTable = !!(effortOpt && Array.isArray(effortOpt.values) && effortOpt.values.length > 0);
  if (hasTable) {
    const allowed = effortOpt!.values!.filter((v) => (EFFORT_LADDER as readonly string[]).includes(v));
    if (allowed.length > 0) {
      return hasToggle && !allowed.includes('none') ? ['none', ...allowed] : allowed;
    }
  }
  if (hasToggle && !hasTable) {
    // bare toggle → no budget below means on/off only
    if (!opts.some((o) => o?.type === 'budget_tokens')) return [];
  }
  const budget = opts.find((o) => o?.type === 'budget_tokens');
  if (budget) {
    const ceiling = typeof budget.max === 'number' ? budget.max : undefined;
    const floor = typeof budget.min === 'number' && budget.min > 0 ? budget.min : undefined;
    const noneAllowed = hasToggle || floor === undefined;
    const base = noneAllowed ? [...EFFORT_LADDER] : EFFORT_LADDER.filter((e) => e !== 'none');
    const within = base.filter((e) => {
      if (e === 'none') return noneAllowed;
      const b = EFFORT_TO_BUDGET[e];
      if (ceiling !== undefined && b > ceiling) return false;
      if (floor !== undefined && b < floor) return false;
      return true;
    });
    if (within.length > 0) return within;
    const preferred = floor !== undefined
      ? base.filter((e) => e !== 'none').sort((a, b) => EFFORT_TO_BUDGET[a] - EFFORT_TO_BUDGET[b])[0]
      : base[0];
    return [preferred ?? base[0]!];
  }
  return [];
}

