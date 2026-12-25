import type { ComboboxOption } from '../components/Combobox';
import { api, type GatewayModelRow } from './api';
import { modelOption, sortModelOptions, type SortableOption } from './model-options';
import { modelRefBadge } from './modelRefBadge';
import { useSwr, type UseSwrResult } from './swr-store';

/**
 * Gateway model catalog — ONE shared read and ONE option builder behind every
 * model picker. Pages no longer fetch `/api/admin/gateway-models` to assemble
 * their own option rows: the display rule (`modelOption`), the kind chips and
 * the combo member count are applied here, once.
 */

/** Stable empty catalog: hook consumers use this while the first read is in
 *  flight so effects / memos keyed on the list do not re-run every render. */
export const EMPTY_GATEWAY_MODELS: GatewayModelRow[] = [];

/**
 * The catalog shape a picker consumes: the wide api row, or any subset a page
 * already holds (id plus the display/filter fields it has).
 */
export interface ModelListRow {
  id: string;
  owned_by?: string;
  name?: string;
  kind?: string;
  members?: number;
  wire?: string;
  efforts?: readonly string[];
  tiers?: readonly string[];
}

export type ModelTranslate = (path: string, params?: Record<string, string | number>) => string;

/** Right-hand meta rule for a picker row. Default `'comboCount'`. */
export type ModelOptionMeta = 'none' | 'comboCount' | 'provider' | 'providerOrComboCount';

export type ModelPickerOption = ComboboxOption & SortableOption;

export interface ModelOptionBuildOptions {
  t: ModelTranslate;
  /** Keep only rows whose `kind` is listed (undefined = every kind). */
  kinds?: readonly string[];
  /** Row predicate — true keeps the row (e.g. connected providers, chat wires). */
  include?: (row: ModelListRow) => boolean;
  /** Row predicate — true drops the row (already-picked members, variants…). */
  exclude?: (row: ModelListRow) => boolean;
  /**
   * The value is written verbatim into a config / client file, so the id is
   * the contract and stays readable at pick time (two-line rows, id trigger).
   * Default `true` — runtime-only picks opt out.
   */
  configBound?: boolean;
  /** Render the kind chip (auto / tier / combo / variant). Default `true`. */
  kindBadge?: boolean;
  /** Right-hand meta text. Default `'comboCount'`. */
  meta?: ModelOptionMeta;
  /** Host-specific row overrides, merged last (e.g. a translated label for `auto`). */
  decorate?: (option: Readonly<ComboboxOption>, row: ModelListRow) => Partial<ComboboxOption>;
  /** Currently selected value — ordered right after any kind group head. */
  selected?: string;
}

export const GATEWAY_MODELS_SWR_KEY = 'gateway-models';

/**
 * Shared `/api/admin/gateway-models` read — one SWR entry for every model
 * picker on the page (mount revalidation is staleTime 0, so a picker opened
 * after a config save sees the new catalog). Model pickers and pages that
 * derive rows from the catalog read it here instead of fetching again.
 */
export function useGatewayModels(): UseSwrResult<GatewayModelRow[]> {
  return useSwr<GatewayModelRow[]>(GATEWAY_MODELS_SWR_KEY, () => api.listGatewayModels());
}

/**
 * Build picker options for a gateway model catalog row list.
 *
 * One rule for every picker: `modelOption` pairs name/id, the kind chip comes
 * from `modelRefBadge`, combo rows carry their member count, and the final
 * order is `sortModelOptions` (auto/tier first, combos next, then id order).
 */
export function buildModelOptions(
  models: readonly ModelListRow[],
  opts: ModelOptionBuildOptions,
): ModelPickerOption[] {
  const { t, configBound = true, kindBadge = true, meta = 'comboCount' } = opts;
  const kinds = opts.kinds ? new Set(opts.kinds) : undefined;
  const options: ModelPickerOption[] = [];
  for (const row of models) {
    if (kinds && (!row.kind || !kinds.has(row.kind))) continue;
    if (opts.include && !opts.include(row)) continue;
    if (opts.exclude && opts.exclude(row)) continue;
    const option: ModelPickerOption = {
      ...modelOption(row.id, row.name, { configBound }),
      kind: row.kind,
    };
    if (kindBadge) Object.assign(option, modelRefBadge(row.kind, t));
    if (meta !== 'none') {
      const combo =
        (meta === 'comboCount' || meta === 'providerOrComboCount') &&
        row.kind === 'combo' &&
        row.members !== undefined;
      if (combo) {
        option.meta = t('models.memberCount', { n: row.members! });
      } else if ((meta === 'provider' || meta === 'providerOrComboCount') && row.owned_by) {
        option.meta = row.owned_by;
      }
    }
    if (opts.decorate) Object.assign(option, opts.decorate(option, row));
    options.push(option);
  }
  return sortModelOptions(options, { selected: opts.selected });
}

/**
 * Overlay a key-scoped `/v1/models` list on the shared catalog: the scoped ids
 * decide MEMBERSHIP (what the selected key may address), the catalog supplies
 * the display metadata (name/kind/wire/efforts) the client list does not carry.
 * A scoped id absent from the catalog still renders with its own id/owner.
 */
export function mergeScopedModels(
  scoped: readonly { id: string; owned_by?: string }[],
  catalog: readonly ModelListRow[],
): ModelListRow[] {
  const byId = new Map(catalog.map((row) => [row.id, row]));
  return scoped.map((row) => {
    const meta = byId.get(row.id);
    return meta
      ? { ...meta, id: row.id, owned_by: row.owned_by ?? meta.owned_by }
      : { id: row.id, owned_by: row.owned_by };
  });
}
