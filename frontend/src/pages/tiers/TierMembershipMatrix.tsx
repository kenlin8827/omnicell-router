import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Combobox } from '../../components/Combobox';
import { ScrollTable } from '../../components/ScrollTable';
import { useI18n } from '../../i18n/I18nContext';
import { TierModelMark } from './TierModelMark';
import { ProviderChip } from '../../components/ProviderChip';
import { modelRefParts } from '../../lib/model-options';
import {
  BOARD_TIERS,
  matrixRows,
  unpooledIds,
  type BoardTier,
  type PoolLike,
} from '../../lib/tier-board';
import { ICON_SIZE } from '../../lib/icon-size';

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
  /** Full id → catalog name for rows where the name adds a fact beyond the
   *  id (built with modelDisplayName in TiersPage). When present a cell leads
   *  with the name and the id rides the hover title — the same rule the model
   *  pickers follow. Absent (or no entry) → id inline, unchanged. */
  modelNames?: Record<string, string>;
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
  modelNames = {},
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
      // Search matches either spelling — the row shows a name but the id is
      // still what a user pastes from a log.
      if (q && !row.id.toLowerCase().includes(q) && !(modelNames[row.id] ?? '').toLowerCase().includes(q)) return false;
      if (filter === 'overlap') return row.tiers.length > 1;
      return true;
    });
  }, [rows, query, filter, focusSet, modelNames]);

  const unpooledVisible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? unpooled.filter((id) => id.toLowerCase().includes(q) || (modelNames[id] ?? '').toLowerCase().includes(q))
      : unpooled;
  }, [unpooled, query, modelNames]);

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
  // Unpooled rows belong to the unpooled tab's own list: there the table would
  // just mirror the list underneath it (four blank rung columns), so the table
  // and the list are mutually exclusive views instead of two stacked copies.
  const unpooledView = filter === 'unpooled';
  const columns = [
    { key: 'model', label: t('tierPolicy.colModel') },
    ...BOARD_TIERS.map((tier) => ({
      key: tier,
      label: tierLabel(tier),
      align: 'center' as const,
      width: 96,
    })),
  ];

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
              size={ICON_SIZE['sm']}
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

      {!unpooledView && focusSet && (
        <div className="tiers-matrix-focus">
          <span>{focusLabel || t('tierPolicy.matrixFocusHint', { n: focusSet.size })}</span>
          {onClearFocus && (
            <button type="button" className="btn btn-sm" onClick={onClearFocus}>
              {t('tierPolicy.matrixFocusClear')}
            </button>
          )}
        </div>
      )}

      {!unpooledView && (
        <div className="tiers-matrix-scroll">
          <ScrollTable
            maxHeight={embedded ? 520 : 420}
            minWidth={560}
            empty={emptyText}
            columns={columns}
          >
            {visible.map((row) => {
              const dn = modelNames[row.id];
              const parts = modelRefParts(row.id);
              return (
              <tr key={row.id}>
                <td>
                  <div className="tiers-matrix-id" data-tip={row.id}>
                    <TierModelMark id={row.id} name={dn} logoMap={logoMap} size={18} />
                    <span>{dn ?? parts.model}</span>
                    {parts.provider && <ProviderChip ns={parts.provider} />}
                  </div>
                </td>
                {BOARD_TIERS.map((tier) => (
                  <td key={tier} className="tiers-matrix-rank">
                    {row.ranks[tier] != null ? t('tierPolicy.matrixRank', { n: row.ranks[tier]! }) : null}
                  </td>
                ))}
              </tr>
              );
            })}
          </ScrollTable>
        </div>
      )}

      {unpooledView && (
        <div className="tiers-unpooled">
          <div className="tiers-unpooled-head">
            <div className="tiers-unpooled-copy">
              <div className="tiers-unpooled-title">
                {t('tierPolicy.unpooledTitle', { n: unpooled.length })}
              </div>
              <div className="tiers-unpooled-hint">
                {manualTiers.length === 0 ? t('tierPolicy.joinNeedManual') : t('tierPolicy.unpooledHint')}
              </div>
            </div>
            {manualTiers.length > 1 && joinTarget && (
              <div className="tiers-unpooled-target">
                <span>{t('tierPolicy.joinTargetLabel')}</span>
                <Combobox
                  value={joinTarget}
                  onChange={(v) => setJoinTier(v as BoardTier)}
                  options={manualTiers.map((tier) => ({
                    value: tier,
                    label: tierLabel(tier),
                  }))}
                  style={{ width: 160, fontSize: 'var(--text-sm)' }}
                />
              </div>
            )}
          </div>
          {!catalogReady || modelIds.length === 0 ? (
            <div className="tiers-unpooled-empty">{emptyText}</div>
          ) : unpooled.length === 0 ? (
            <div className="tiers-unpooled-empty">{t('tierPolicy.unpooledEmpty')}</div>
          ) : unpooledVisible.length === 0 ? (
            <div className="tiers-unpooled-empty">{t('tierPolicy.matrixEmpty')}</div>
          ) : (
            unpooledVisible.map((id) => {
              const dn = modelNames[id];
              const parts = modelRefParts(id);
              return (
              <div key={id} className="tiers-unpooled-row">
                <TierModelMark id={id} name={dn} logoMap={logoMap} size={18} />
                <span className="tiers-unpooled-id" data-tip={id}>{dn ?? parts.model}</span>
                {parts.provider && <ProviderChip ns={parts.provider} />}
                {manualTiers.length > 0 && joinTarget && (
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
                )}
              </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
};
