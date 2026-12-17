/**
 * One filter control for model-family discovery, shared by the installed
 * registry and every marketplace tab.
 *
 * Options are DERIVED from the rows on screen: only families that actually
 * occur are offered, and a list with a single family renders no control (a
 * dropdown whose every choice returns the same list is noise, the same rule
 * the source/kind filters follow). Unrecognized rows are offered as an Other
 * bucket so they can be isolated; the all option still includes them.
 */
import React, { useMemo } from 'react';
import { Combobox } from './Combobox';
import {
  MODEL_FAMILIES,
  modelFamily,
  modelFamilyLabel,
  UNKNOWN_FAMILY_FILTER,
  type ModelFamily,
  type ModelIconFacts,
} from '../lib/model-families';

export interface ModelFamilyCount {
  family: ModelFamily;
  count: number;
}

/** Count the recognized families in `items`, in the registry's display order. */
export function modelFamilyCounts(items: readonly ModelIconFacts[]): ModelFamilyCount[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const family = modelFamily(item);
    if (!family) continue;
    counts.set(family.id, (counts.get(family.id) ?? 0) + 1);
  }
  return MODEL_FAMILIES.flatMap((family) => {
    const count = counts.get(family.id);
    return count ? [{ family, count }] : [];
  });
}

export interface ModelFamilyFilterProps {
  /** The rows in the active list; every family that occurs becomes an option. */
  items: readonly ModelIconFacts[];
  /** Selected family id; `''` = all. */
  value: string;
  onChange: (value: string) => void;
  /** Localized label for the all-family option (e.g. "All families"). */
  allLabel: string;
  /** Localized label for the bucket of rows no family rule recognizes. */
  otherLabel: string;
  style?: React.CSSProperties;
}

export const ModelFamilyFilter: React.FC<ModelFamilyFilterProps> = ({
  items,
  value,
  onChange,
  allLabel,
  otherLabel,
  style,
}) => {
  const families = useMemo(() => modelFamilyCounts(items), [items]);
  // One bucket for rows no rule recognizes: without it, an operator who wants
  // to see the fallback monograms has to eyeball every known family's list.
  const knownCount = families.reduce((total, entry) => total + entry.count, 0);
  const unknownCount = items.length - knownCount;
  const choices = families.length + (unknownCount > 0 ? 1 : 0);
  // Hide only an UNUSED single-family control. An active selection stays on
  // screen even if the list shrinks to one family, or the user would have no
  // way to clear it.
  if (choices < 2 && value === '') return null;
  return (
    <Combobox
      style={{ fontSize: 'var(--text-sm)', width: 190, cursor: 'pointer', ...style }}
      value={value}
      onChange={onChange}
      clearable
      options={[
        { value: '', label: allLabel },
        ...families.map(({ family, count }) => ({
          value: family.id,
          label: modelFamilyLabel(family),
          meta: `(${count})`,
        })),
        ...(unknownCount > 0
          ? [{ value: UNKNOWN_FAMILY_FILTER, label: otherLabel, meta: `(${unknownCount})` }]
          : []),
      ]}
    />
  );
};
