import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Combobox } from '../../components/Combobox';
import { ScrollTable } from '../../components/ScrollTable';
import { useI18n } from '../../i18n/I18nContext';
import { TierModelMark } from './TierModelMark';
import {
  BOARD_TIERS,
  matrixRows,
  unpooledIds,
  type BoardTier,
  type PoolLike,
} from '../../lib/tier-board';

export type MatrixFilter = 'all' | 'overlap' | 'unpooled';

export const TierMembershipMatrix: React.FC<{
  modelIds: string[];
  pools: Partial<Record<BoardTier, PoolLike>>;
  excludedIds: string[];
  manualTiers: BoardTier[];
  joiningId: string | null;
  onJoin: (modelId: string, tier: BoardTier) => void;
  /** Catalog fetch finished. Until then an empty id list is "still loading". */
  catalogReady?: boolean;
  logoMap?: Record<string, string>;
  /** Drawer chrome already carries the title and the standing hint. */
  embedded?: boolean;
  initialFilter?: MatrixFilter;
  focusIds?: string[];
  focusLabel?: string;
  onClearFocus?: () => void;
}> = ({
  modelIds,
  pools,
  excludedIds,
  manualTiers,
  joiningId,
  onJoin,
  catalogReady = true,
  logoMap = {},
  embedded = false,
  initialFilter = 'all',
  focusIds,
  focusLabel,
  onClearFocus,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<MatrixFilter>(initialFilter);
  const [joinTier, setJoinTier] = useState<BoardTier | ''>(manualTiers[0] ?? '');

  const rows = useMemo(() => matrixRows(modelIds, pools), [modelIds, pools]);
  const unpooled = useMemo(
    () => unpooledIds(modelIds, pools, excludedIds),
    [modelIds, pools, excludedIds],
  );
  const focusSet = useMemo(
    () => (focusIds && focusIds.length > 0 ? new Set(focusIds) : null),
    [focusIds],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (focusSet && !focusSet.has(row.id)) return false;
      if (q && !row.id.toLowerCase().includes(q)) return false;
      if (filter === 'overlap') return row.tiers.length > 1;
      if (filter === 'unpooled') return row.tiers.length === 0;
      return true;
    });
  }, [rows, query, filter, focusSet]);

  const joinTarget = (manualTiers.includes(joinTier as BoardTier) ? joinTier : manualTiers[0]) as
    | BoardTier
    | undefined;
  const tierLabel = (tier: BoardTier) => t(
    tier === 'lite' ? 'tierPolicy.tierLite'
      : tier === 'plus' ? 'tierPolicy.tierPlus'
        : tier === 'pro' ? 'tierPolicy.tierPro'
          : 'tierPolicy.tierUltra',
  );
  const emptyText = !catalogReady
    ? t('common.loading')
    : modelIds.length === 0
      ? t('tierPolicy.autoEmptyNoModels')
      : t('tierPolicy.matrixEmpty');

  return (
    <section
      className={embedded ? 'tiers-matrix tiers-matrix-embedded' : 'tiers-matrix'}
      id="tiers-matrix"
      data-testid="tiers-matrix"
    >
      <div className="tiers-matrix-head">
        {!embedded && (
          <div className="tiers-matrix-title">
            <strong>{t('tierPolicy.matrixTitle')}</strong>
            <span>{t('tierPolicy.matrixHint')}</span>
          </div>
        )}
        <div className="tiers-matrix-tools">
          <div className="tiers-matrix-filters" role="tablist" aria-label={t('tierPolicy.matrixTitle')}>
            <button type="button" className={filter === 'all' ? 'btn btn-primary' : 'btn'} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              {t('tierPolicy.matrixFilterAll')}
            </button>
            <button type="button" className={filter === 'overlap' ? 'btn btn-primary' : 'btn'} aria-pressed={filter === 'overlap'} onClick={() => setFilter('overlap')}>
              {t('tierPolicy.matrixFilterOverlap')}
            </button>
            <button type="button" className={filter === 'unpooled' ? 'btn btn-primary' : 'btn'} aria-pressed={filter === 'unpooled'} onClick={() => setFilter('unpooled')}>
              {t('tierPolicy.matrixFilterUnpooled')}
            </button>
          </div>
          <label className="tiers-matrix-search">
            <Search
              size={13}
              style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }}
            />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('tierPolicy.matrixSearch')}
            />
          </label>
        </div>
      </div>

      {focusSet && (
        <div className="tiers-matrix-focus">
          <span>{focusLabel || t('tierPolicy.matrixFocusHint', { n: focusSet.size })}</span>
          {onClearFocus && (
            <button type="button" className="btn btn-sm" onClick={onClearFocus}>
              {t('tierPolicy.matrixFocusClear')}
            </button>
          )}
        </div>
      )}

      <div className="tiers-matrix-scroll">
        <ScrollTable
          maxHeight={embedded ? 520 : 420}
          minWidth={560}
          empty={emptyText}
          columns={[
            { key: 'model', label: t('tierPolicy.colModel') },
            { key: 'lite', label: t('tierPolicy.tierLite'), align: 'center', width: 72 },
            { key: 'plus', label: t('tierPolicy.tierPlus'), align: 'center', width: 72 },
            { key: 'pro', label: t('tierPolicy.tierPro'), align: 'center', width: 72 },
            { key: 'ultra', label: t('tierPolicy.tierUltra'), align: 'center', width: 72 },
          ]}
        >
          {visible.map((row) => (
            <tr key={row.id}>
              <td>
                <div className="tiers-matrix-id" data-tip={row.id}>
                  <TierModelMark id={row.id} logoMap={logoMap} size={18} />
                  <span>{row.id}</span>
                </div>
              </td>
              {BOARD_TIERS.map((tier) => (
                <td key={tier} className="tiers-matrix-rank">
                  {row.ranks[tier] != null ? t('tierPolicy.matrixRank', { n: row.ranks[tier]! }) : '—'}
                </td>
              ))}
            </tr>
          ))}
        </ScrollTable>
      </div>

      {catalogReady && unpooled.length > 0 && (
      <div className="tiers-unpooled">
        <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-bold)', color: 'var(--text-dim)' }}>
          {t('tierPolicy.unpooledTitle', { n: unpooled.length })}
        </div>
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)' }}>
          {manualTiers.length === 0 ? t('tierPolicy.joinNeedManual') : t('tierPolicy.unpooledHint')}
        </div>
        {unpooled.map((id) => (
            <div key={id} className="tiers-unpooled-row">
              <TierModelMark id={id} logoMap={logoMap} size={18} />
              <span className="tiers-unpooled-id" data-tip={id}>{id}</span>
              {manualTiers.length > 0 && joinTarget && (
                <>
                  {manualTiers.length > 1 && (
                    <Combobox
                      value={joinTarget}
                      onChange={(v) => setJoinTier(v as BoardTier)}
                      options={manualTiers.map((tier) => ({
                        value: tier,
                        label: tierLabel(tier),
                      }))}
                      style={{ width: 160, fontSize: 'var(--text-sm)' }}
                    />
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-tip={t('tierPolicy.joinUnpooledHint')}
                    disabled={joiningId !== null}
                    onClick={() => onJoin(id, joinTarget)}
                  >
                    {manualTiers.length === 1
                      ? t('tierPolicy.joinUnpooledTo', { tier: tierLabel(joinTarget) })
                      : t('tierPolicy.joinUnpooled')}
                  </button>
                </>
              )}
            </div>
          ))}
      </div>
      )}
    </section>
  );
};
