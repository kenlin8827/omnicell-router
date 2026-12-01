/**
 * Shared ordering for model/picker Combobox option lists.
 *
 * Centralised here so every model dropdown orders the same way:
 *   1. pinned values first, in the caller-given order — virtual entries
 *      (`auto`, `combo:*`, …) are pinned explicitly, never left to luck of
 *      the alphabet,
 *   2. the currently selected value,
 *   3. everything else: usage-frequency descending (when the caller supplies
 *      a `usage` map), then VALUE (the model id) ascending (`localeCompare` —
 *      model ids are ASCII so this is effectively a byte sort).
 *
 * The ordering key is the id even though pickers now LEAD with the human name
 * (`modelOption` below): sorting by the display name scattered one provider's
 * models across the alphabet and made the register of available models
 * impossible to scan. Ids are provider-prefixed, so id order keeps a provider
 * clustered exactly as the catalog lists it.
 *
 * No per-model usage aggregate exists in the backend today, so `usage` is
 * optional and every call site currently degrades to id order. When an
 * aggregate lands, pass it here — do NOT add per-page sorts.
 *
 * The Combobox component itself stays order-agnostic — callers own ordering,
 * the component only filters.
 */
export interface SortableOption {
  value: string;
  label?: string;
  /** Backend catalog namespace tag: 'auto' | 'combo' | 'model' | variant. */
  kind?: string;
}

/**
 * Display for ONE addressable model row in a picker — the single rule every
 * model dropdown uses (never re-derived per page).
 *
 * The panel always shows BOTH facts when a def has a human name (`GLM-5.4` for
 * id `gmodel`): the name on the primary line, the gateway-visible id beneath
 * it, because the id is what gets written into config and must stay
 * verifiable. A def with NO name — or a "name" that only repeats the id
 * (`catalogModelToDef` writes the id tail as a fallback for bare /v1/models
 * rows, and operators routinely paste the id into the name field) — keeps ONE
 * line, the id. So a mixed list never pads nameless rows into two-line height,
 * and never hides the id on the row that actually has a name.
 *
 * `configBound` is for pickers whose value is written VERBATIM into a client
 * config (slot pins, agent rows, combo members, allowed-model lists): there the
 * trigger shows the id too, because the id is the contract with that file — the
 * panel still carries the name on its first line.
 */
export function modelOption(
  id: string,
  name?: string,
  opts: { configBound?: boolean } = {},
): { value: string; label: string; sublabel?: string; triggerLabel?: string } {
  const n = (name ?? '').trim();
  // A name that only repeats the id — or the id's last path segment — says
  // nothing the id does not already say. Compared case-insensitively: catalog
  // pulls routinely title-case an id (`Deepseek-V4.1-Flash` for
  // `deepseek-v4.1-flash`), and that is the same string, not a second fact.
  // (The models dialog edits by the same rule.)
  const lower = n.toLowerCase();
  const redundant = !n || lower === id.toLowerCase() || lower === id.split('/').pop()!.toLowerCase();
  if (redundant) return { value: id, label: id };
  return {
    value: id,
    label: n,
    sublabel: id,
    ...(opts.configBound ? { triggerLabel: id } : {}),
  };
}

export interface ModelSortOptions {
  /** Values pinned to the top, in the given order (virtual entries). */
  pinned?: string[];
  /** Currently selected value — placed right after the pinned group. */
  selected?: string;
  /** Optional usage counts (higher = more used = earlier). */
  usage?: Map<string, number>;
}

export function sortModelOptions<T extends SortableOption>(options: readonly T[], opts: ModelSortOptions = {}): T[] {
  const { pinned = [], selected, usage } = opts;
  // Namespace groups stay ahead of everything, mirroring the backend catalog
  // order (console.ts): auto* aliases, then combos, then the rest. A `combo:`
  // value prefix counts too (tier member pickers encode combos that way).
  const groupRank = (o: SortableOption): number => {
    if (o.kind === 'auto' || o.kind === 'tier' || o.value === 'auto') return 0;
    if (o.kind === 'combo' || o.value.startsWith('combo:')) return 1;
    return 2;
  };
  const rank = (v: string): number => {
    const p = pinned.indexOf(v);
    if (p !== -1) return p;
    if (selected !== undefined && v === selected) return pinned.length;
    return pinned.length + 1;
  };
  // Ordering key is the ID, never the display label: rows now read
  // name-first (`modelOption`), and sorting by the human name would scatter one
  // provider's models across the alphabet instead of keeping them clustered the
  // way the catalog lists them. `value` is always the id.
  const key = (o: T) => o.value;
  return [...options].sort((a, b) => {
    const ga = groupRank(a);
    const gb = groupRank(b);
    if (ga !== gb) return ga - gb;
    const ra = rank(a.value);
    const rb = rank(b.value);
    if (ra !== rb) return ra - rb;
    if (usage) {
      const ua = usage.get(a.value) ?? 0;
      const ub = usage.get(b.value) ?? 0;
      if (ua !== ub) return ub - ua;
    }
    return key(a).localeCompare(key(b));
  });
}
