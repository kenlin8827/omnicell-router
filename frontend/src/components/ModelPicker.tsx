import React, { useMemo } from 'react';
import { Combobox, type ComboboxBaseProps, type ComboboxOption } from './Combobox';
import { useI18n } from '../i18n/I18nContext';
import {
  EMPTY_GATEWAY_MODELS,
  buildModelOptions,
  useGatewayModels,
  type ModelListRow,
  type ModelOptionMeta,
  type ModelPickerOption,
} from '../lib/gateway-models';

/**
 * The ONE model dropdown: a Combobox whose options come from the gateway
 * catalog through the shared builder. Standard pickers render this component
 * directly (catalog read included); hosts that already hold the catalog or
 * need a custom list pass `models` / `include` / `exclude` / `decorate`.
 */

type ModelPickerCatalogProps = {
  /** Catalog rows. Omit to read the shared `/api/admin/gateway-models` entry. */
  models?: readonly ModelListRow[];
  /** Keep only rows whose `kind` is listed (e.g. `['model']` drops virtual ids). */
  kinds?: readonly string[];
  /** Row predicate — true keeps the row (e.g. connected providers only). */
  include?: (row: ModelListRow) => boolean;
  /** Row predicate — true drops the row (e.g. already-picked members, variants). */
  exclude?: (row: ModelListRow) => boolean;
  /** Value is written verbatim into a config/client file. Default `true`. */
  configBound?: boolean;
  /** Render the kind chip (auto / tier / combo / variant). Default `true`. */
  kindBadge?: boolean;
  /** Right-hand meta text. Default `'comboCount'`. */
  meta?: ModelOptionMeta;
  /** Host-specific row overrides, merged last (e.g. a translated `auto` label). */
  decorate?: (option: Readonly<ComboboxOption>, row: ModelListRow) => Partial<ComboboxOption>;
};

type ModelPickerBaseProps = Omit<ComboboxBaseProps, 'options'> & ModelPickerCatalogProps;

type ModelPickerValueProps =
  | { multiple?: false; value: string; onChange: (value: string) => void }
  | { multiple: true; value: string[]; onChange: (value: string[]) => void };

export type ModelPickerProps = ModelPickerBaseProps & ModelPickerValueProps;

type ModelPickerViewProps = ModelPickerBaseProps & { models: readonly ModelListRow[] } & ModelPickerValueProps;

/**
 * Public picker. An explicit `models` list renders straight from it (no
 * catalog request); otherwise a sibling component reads the shared SWR entry
 * so hook order stays stable.
 */
export const ModelPicker: React.FC<ModelPickerProps> = (props) => {
  if (props.models !== undefined) {
    return <ModelPickerView {...(props as ModelPickerViewProps)} />;
  }
  return <CatalogModelPicker {...props} />;
};

const CatalogModelPicker: React.FC<ModelPickerProps> = (props) => {
  const { data } = useGatewayModels();
  return (
    <ModelPickerView
      {...(props as ModelPickerViewProps)}
      models={data ?? EMPTY_GATEWAY_MODELS}
    />
  );
};

const ModelPickerView: React.FC<ModelPickerViewProps> = (props) => {
  const {
    models,
    kinds,
    include,
    exclude,
    configBound,
    kindBadge,
    meta,
    decorate,
    multiple,
    value,
    onChange,
    ...combobox
  } = props;
  const { t } = useI18n();
  const selected = !multiple && typeof value === 'string' ? value : '';
  const options = useMemo(
    () =>
      buildModelOptions(models, {
        t,
        kinds,
        include,
        exclude,
        configBound,
        kindBadge,
        meta,
        decorate,
        selected: selected || undefined,
      }),
    [models, t, kinds, include, exclude, configBound, kindBadge, meta, decorate, selected],
  );

  // Closed list: a single value outside the filtered options (an offline
  // provider's combo member, a foreign hand-written pin, a hidden row) still
  // has to read as the trigger's selection instead of a blank placeholder.
  // It is display-only: an id the list no longer offers (disabled provider,
  // hidden model) is shown as the current selection, never re-pickable.
  let rendered: ComboboxOption[] = options;
  if (selected && !options.some((o) => o.value === selected)) {
    const row = models.find((r) => r.id === selected);
    const injected: ModelPickerOption[] = row
      ? buildModelOptions([row], { t, configBound, kindBadge, meta, decorate })
      : [{ value: selected, label: selected }];
    rendered = [...injected.map((o) => ({ ...o, disabled: true })), ...options];
  }

  if (multiple) {
    return (
      <Combobox
        {...combobox}
        multiple
        value={value as string[]}
        onChange={onChange as (value: string[]) => void}
        options={rendered}
      />
    );
  }
  return (
    <Combobox
      {...combobox}
      value={value as string}
      onChange={onChange as (value: string) => void}
      options={rendered}
    />
  );
};
