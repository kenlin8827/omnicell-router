import React from 'react';
import { Drawer } from '../../components/Drawer';
import { useI18n } from '../../i18n/I18nContext';
import { TierMembershipMatrix, type MatrixFilter } from './TierMembershipMatrix';

export type MatrixOpen = {
  filter: MatrixFilter;
  /** When set, the table lists only these ids (an adjacent-rung diff). */
  focusIds?: string[];
  focusLabel?: string;
};

type MatrixProps = React.ComponentProps<typeof TierMembershipMatrix>;

/** Wide right drawer for the membership table. The page keeps the entry; this
 *  surface owns search, filters, and the per-rung assignment ticks. */
export const TierMembershipDrawer: React.FC<{
  open: MatrixOpen | null;
  onClose: () => void;
  onClearFocus: () => void;
  matrix: Omit<MatrixProps, 'initialFilter' | 'focusIds' | 'focusLabel' | 'onClearFocus'>;
}> = ({ open, onClose, onClearFocus, matrix }) => {
  const { t } = useI18n();
  if (!open) return null;
  const focusKey = (open.focusIds ?? []).join('\n');
  return (
    <Drawer
      title={t('tierPolicy.matrixTitle')}
      subtitle={open.focusLabel || t('tierPolicy.matrixHint')}
      onClose={onClose}
      closeLabel={t('common.close')}
      width="min(980px, 96vw)"
    >
      <TierMembershipMatrix
        key={`${open.filter}:${focusKey}`}
        initialFilter={open.filter}
        focusIds={open.focusIds}
        focusLabel={open.focusLabel}
        onClearFocus={onClearFocus}
        {...matrix}
      />
    </Drawer>
  );
};
