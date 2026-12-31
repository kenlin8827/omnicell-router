import React from 'react';
import { Drawer } from '../../components/Drawer';
import { useI18n } from '../../i18n/I18nContext';
import type { BoardTier, PoolLike } from '../../lib/tier-board';
import { TierMembershipMatrix, type MatrixFilter } from './TierMembershipMatrix';

export type MatrixOpen = {
  filter: MatrixFilter;
  /** When set, the table lists only these ids (an adjacent-rung diff). */
  focusIds?: string[];
  focusLabel?: string;
};

/** Wide right drawer for the four-rung membership table. The page keeps the
 *  entry; this surface owns search, filters, and unpooled join. */
export const TierMembershipDrawer: React.FC<{
  open: MatrixOpen | null;
  onClose: () => void;
  onClearFocus: () => void;
  modelIds: string[];
  pools: Partial<Record<BoardTier, PoolLike>>;
  excludedIds: string[];
  manualTiers: BoardTier[];
  joiningId: string | null;
  catalogReady: boolean;
  logoMap: Record<string, string>;
  /** See TierMembershipMatrix.modelNames — full id → catalog name. */
  modelNames?: Record<string, string>;
  onJoin: (modelId: string, tier: BoardTier) => void;
}> = ({ open, onClose, onClearFocus, ...matrix }) => {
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
        embedded
        initialFilter={open.filter}
        focusIds={open.focusIds}
        focusLabel={open.focusLabel}
        onClearFocus={onClearFocus}
        {...matrix}
      />
    </Drawer>
  );
};
