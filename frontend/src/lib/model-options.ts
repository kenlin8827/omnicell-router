import { createElement, type ReactNode } from 'react';
import { Route } from 'lucide-react';
import { ModelFamilyLogo } from '../components/ModelFamilyLogo';
import { logoPlateStyle } from './logo-plate';
import { modelFamily } from './model-families';

/** Fixed row mark size — the Combobox row metric, so one picker's gutter is
 *  every picker's gutter. */
const MODEL_MARK_SIZE = 16;

/**
 * Mark for a VIRTUAL address — `auto`, a tier name, a combo ref. These are
 * routing stages the gateway resolves, not models: a slash-less id has no
 * provider to show, and a monogram (`A`, `L`, `P`) reads as a brand letter for
 * something that is not a brand. Same plate and same 16px gutter, so the row
 * still lines up with the model marks around it.
 */
function routeMark(size = MODEL_MARK_SIZE): ReactNode {
  return createElement(
    'span',
    {
      'aria-hidden': true,
      style: { ...logoPlateStyle(size), background: 'transparent', color: 'var(--text-dim)' },
    },
    createElement(Route, { size: Math.round(size * 0.8) })
  );
}

/**
 * Mark for ONE model row (a picker option or any other model surface): family
 * glyph → the serving provider's mark → the identity's initial. It is ALWAYS
 * returned (never omitted for an unmatched id) because the icon is also the
 * row's left gutter: a mix of marked and unmarked rows in one panel reads as
 * two lists. The provider is the id's leading segment (`providerId/modelId`),
 * the only spelling pickers list.
 *
 * A slash-less id is not provider-addressed. It still keeps a family mark when
 * its name names a full model (`Qwen3 32B` behind the handle `gmodel`), and is
 * otherwise a virtual routing entry.
 */
export function modelMark(id: string, name: string, size = MODEL_MARK_SIZE): ReactNode {
  const providerId = id.includes('/') ? id.split('/')[0] : undefined;
  // The MODEL segment decides the family. Many hosts are themselves family keywords
  // (`cerebras`, `minimax`, `cohere`, `stepfun`), and `modelFamily` takes the EARLIEST
  // match, so feeding it the whole address marks a nameless `cerebras/qwen-3-32b` row
  // with the host's glyph — the exact "a claude row must not show the host's logo"
  // mistake this chain exists to avoid.
  const modelId = providerId ? id.slice(providerId.length + 1) : id;
  const facts = { name: name || modelId, repo: modelId, filename: modelId };
  if (!providerId) {
    return modelFamily(facts)
      ? createElement(ModelFamilyLogo, { ...facts, fallbackName: name || modelId, size })
      : routeMark(size);
  }
  return createElement(ModelFamilyLogo, {
    ...facts,
    fallbackName: name || modelId,
    providerId,
    size,
  });
}

/**
 * Mark for a RESOLVED model identity — a usage row, a failure event, a served
 * model in a trace. Unlike `modelMark` (the picker/address mark), a slash-less
 * id here is a real model, never a virtual routing entry, so an unrecognized
 * identity falls back to its initial instead of the route glyph.
 *
 * The trailing path segment drives family matching: observability ids are
 * registered keys and may carry namespaced prefixes (`cerebras/qwen-3` from a
 * nested catalog), and a host that is itself a family keyword would otherwise
 * win the earliest-match search and mark the row with the wrong family.
 */
export function modelIdentityMark(id: string, providerId?: string, size = MODEL_MARK_SIZE): ReactNode {
  const trimmed = id.trim();
  const slash = trimmed.lastIndexOf('/');
  const segment = slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
  return createElement(ModelFamilyLogo, {
    name: segment,
    fallbackName: segment,
    providerId: providerId || undefined,
    size,
  });
}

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

/** One picker row: the display pairing plus its fixed-size mark. */
export interface ModelOption {
  value: string;
  label: string;
  sublabel?: string;
  triggerLabel?: string;
  tip?: string;
  icon: ReactNode;
}

/**
 * Display for ONE addressable model row in a picker — the single rule every
 * model dropdown uses (never re-derived per page).
 *
 * When a def has a human name (`GLM-5.4` for id `gmodel`) the option carries
 * both: `label` = name, `sublabel` = id. Display-only pickers render the name
 * on ONE line with the id on the hover tip (`tip`), so a mixed list of named
 * and nameless models stays even height — a second inline line next to one-line
 * neighbours was the jarring jump. A def with NO name — or a "name" that only
 * repeats the id (`catalogModelToDef` writes the id tail as a fallback for bare
 * /v1/models rows) — keeps ONE line, the id. Filtering still matches `sublabel`.
 *
 * `configBound` is for pickers whose value is written VERBATIM into a client
 * config (slot pins, agent rows, combo members, allowed-model lists): there the
 * id is the contract with that file and must be readable AT PICK TIME, not only
 * on a mouse hover — keyboard navigation and touch get no tip at all. The row
 * therefore renders TWO lines (name over id; NO `tip`, which is exactly what
 * flips Combobox to its two-line row) and the closed trigger keeps the id —
 * its tooltip falls back to the name (`Combobox` reads `label` there), the one
 * fact the id-only trigger text does not carry.
 *
 * `tip` carries a fact the row does not show: the id under a display name.
 * Config-bound rows and nameless rows show every fact inline and set none — a
 * tooltip that restates the row is noise, and Combobox never bubbles visible
 * text back at the pointer.
 */
/**
 * The def's human name when it adds a fact beyond the address, else
 * `undefined`. A name that only repeats the id — or the id's last path
 * segment — says nothing the id does not already say. Compared
 * case-insensitively: catalog pulls routinely title-case an id
 * (`Deepseek-V4.1-Flash` for `deepseek-v4.1-flash`), and that is the same
 * string, not a second fact. (The models dialog edits by the same rule.)
 *
 * `modelOption` uses this to decide its one-line vs two-line row; non-picker
 * model rows (the /tiers board, pool tables) use the SAME rule to decide
 * whether a name may lead at all — a nameless model must not look labelled.
 */
export function modelDisplayName(id: string, name?: string): string | undefined {
  const n = (name ?? '').trim();
  if (!n) return undefined;
  const lower = n.toLowerCase();
  if (lower === id.toLowerCase() || lower === id.split('/').pop()!.toLowerCase()) return undefined;
  return n;
}

export function modelOption(
  id: string,
  name?: string,
  opts: { configBound?: boolean } = {},
): ModelOption {
  const icon = modelMark(id, (name ?? '').trim());
  const dn = modelDisplayName(id, name);
  if (!dn) {
    // One line, the id — already the whole row, so it sets no tip (a bubble
    // that restates the row is never rendered).
    return { value: id, label: id, icon };
  }
  if (opts.configBound) {
    return { value: id, label: dn, sublabel: id, triggerLabel: id, icon };
  }
  return { value: id, label: dn, sublabel: id, tip: id, icon };
}

export interface ModelRefParts {
  /** Leading `provider/` namespace, undefined for a bare or `combo:` ref. */
  provider?: string;
  /** Everything after the namespace — the model segment, or the whole ref. */
  model: string;
}

/**
 * Split ONE addressable model ref into its two display halves. The /tiers
 * board, pool table and membership matrix lead the row with the model segment
 * (or the def's human name) and trail a bare `ProviderChip` with the provider
 * id, so the provider is stated exactly once per row and the full ref still
 * reads off the row — unlike a hover tip, which touch and keyboard users
 * never get. A `combo:` ref has no provider half; a slash-less ref is not
 * provider-addressed (a member glob like `gpt-*`, a virtual id). Splitting on
 * the FIRST slash matches `modelMark` above, so nested catalog ids
 * (`github/model-roadmap/gpt-5`) keep their tail segment intact.
 */
export function modelRefParts(ref: string): ModelRefParts {
  if (ref.startsWith('combo:')) return { model: ref };
  const slash = ref.indexOf('/');
  if (slash <= 0) return { model: ref };
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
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
