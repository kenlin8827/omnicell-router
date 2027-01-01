import { priceLabelName, type PriceLabel } from '../../lib/defaults';

/** Auto-policy verdict → text. ONE source for every surface that explains why
 *  a model was (or was not) auto-assigned: pool rows, the excluded lists and
 *  the membership table's status column. */
export type TFunc = (key: string, vars?: Record<string, string | number>) => string;

/** The verdict shape shared by `TierPoolModel.reason` and `autoVerdicts`. */
export interface AutoVerdictLike {
  admitted: boolean;
  excludeReason?: string;
  notes?: string[];
}

const AUTO_EXCLUDE_KEY: Record<string, string> = {
  local: 'tierPolicy.autoReasonLocal',
  exclude: 'tierPolicy.autoReasonExclude',
  systemone: 'tierPolicy.autoReasonSystemone',
  'config-tier-other': 'tierPolicy.autoReasonConfigTierOther',
};

/** i18n key for a veto reason; an unknown code renders its own name. */
export const autoExcludeReasonKey = (excludeReason: string | undefined): string =>
  AUTO_EXCLUDE_KEY[excludeReason || ''] || excludeReason || 'tierPolicy.autoExcluded';

export const formatAutoNotes = (
  t: TFunc,
  labels: readonly PriceLabel[],
  notes: string[] | undefined,
): string => {
  if (!notes || notes.length === 0) return '';
  return notes
    .map((note) => {
      if (note === 'window:undeclared') return t('tierPolicy.autoNoteWindowUndeclared');
      if (note.startsWith('window:')) return t('tierPolicy.autoNoteWindow', { n: note.slice('window:'.length) });
      if (note === 'price:known') return t('tierPolicy.autoNotePriceKnown');
      if (note === 'price:unknown') return t('tierPolicy.autoNotePriceUnknown');
      if (note === 'labels:unavailable') return t('tierPolicy.autoNoteLabelsUnavailable');
      if (note.startsWith('label-skip:')) return t('tierPolicy.autoNoteLabelSkip', { tier: note.slice('label-skip:'.length) });
      if (note.startsWith('label:')) return t('tierPolicy.autoNotePriceLabel', { label: priceLabelName(t, note.slice('label:'.length), labels) });
      if (note.startsWith('configTier:')) return t('tierPolicy.autoNoteConfigTier', { tier: note.slice('configTier:'.length) });
      return note;
    })
    .join(' · ');
};

/** Why a model is in (or out of) the auto pools: the veto reason when it was
 *  refused, the decision facts when it was admitted. */
export const autoReasonTip = (
  t: TFunc,
  labels: readonly PriceLabel[],
  reason: AutoVerdictLike | undefined,
): string => {
  if (!reason) return '';
  if (!reason.admitted) return t(autoExcludeReasonKey(reason.excludeReason));
  return formatAutoNotes(t, labels, reason.notes);
};
