import React, { useMemo, useState } from 'react';
import { Check, RefreshCw, Search } from 'lucide-react';
import { ScrollTable } from '../../components/ScrollTable';
import { useI18n } from '../../i18n/I18nContext';
import { TierModelMark } from './TierModelMark';
import { ProviderChip } from '../../components/ProviderChip';
import { modelRefParts } from '../../lib/model-options';
import { memberRuleMatch } from '../../lib/glob';
import {
  BOARD_TIERS,
  assignmentStatus,
  membershipOf,
  overrideKeyOf,
  rankInPool,
  type AssignmentStatus,
  type BoardTier,
  type PoolLike,
} from '../../lib/tier-board';
import type { PriceLabel } from '../../lib/defaults';
import { autoReasonTip } from './auto-verdict-text';
import { ICON_SIZE } from '../../lib/icon-size';

export type MatrixFilter = 'all' | AssignmentStatus;

const FILTERS: MatrixFilter[] = ['all', 'auto', 'manual', 'unassigned'];
const FILTER_KEY: Record<MatrixFilter, string> = {
  all: 'tierPolicy.matrixFilterAll',
  auto: 'tierPolicy.matrixFilterAuto',
  manual: 'tierPolicy.matrixFilterManual',
  unassigned: 'tierPolicy.matrixFilterUnassigned',
};

interface AssignmentRow {
  id: string;
  /** Live pool membership per rung — what the ticks show. */
  member: Record<BoardTier, boolean>;
  status: AssignmentStatus;
  /** A `tiers.overrides` entry pins this model's auto rungs by hand. */
  overridden: boolean;
  /** In the global denylist: no toggle can put it in a pool. */
  denied: boolean;
  /** Manual rungs where only a glob / combo rule claims the model: the
   *  claiming pattern, or null when it comes from a `combo:` reference. */
  locked: Partial<Record<BoardTier, string | null>>;
  /** Why the auto policy did (or did not) assign it — the status tooltip. */
  tip: string;
}

/**
 * One row per registered model: what the auto policy assigned, and a tick per
 * rung to assign it by hand. A tick saves immediately — an AUTO rung writes
 * `tiers.overrides` (that model's auto rungs become exactly the ticked ones),
 * a MANUAL rung adds / removes an exact-id rule in its member list.
 */
export const TierMembershipMatrix: React.FC<{
  modelIds: string[];
  /** LIVE pools — the single source of what routing uses. */
  pools: Partial<Record<BoardTier, PoolLike>>;
  modes: Record<BoardTier, 'auto' | 'manual'>;
  /** `tiers.overrides` as on disk: exact id → auto rungs. */
  overrides: Record<string, BoardTier[]>;
  /** Global denylist patterns (`tiers.exclude`). */
  excludedIds: string[];
  /** Auto-policy verdicts (live) — the "why" behind an automatic assignment. */
  verdicts: { id: string; admitted: boolean; excludeReason?: string; notes: string[] }[];
  labels: readonly PriceLabel[];
  /** Committed member patterns per rung (lock detection in manual rungs). */
  memberPatterns: Record<BoardTier, string[]>;
  /** Model whose row is saving; every tick waits for it (no lost updates). */
  busyId: string | null;
  onToggle: (modelId: string, tier: BoardTier, next: boolean) => void;
  onRestore: (modelId: string) => void;
  /** Re-run the auto policy over fresh catalog facts (rebuilds the direct
   *  pool). Always provided — the button must not vanish on a mode flip. */
  onRecompute?: () => void;
  recomputing?: boolean;
  /** Catalog fetch finished. Until then an empty id list is "still loading". */
  catalogReady?: boolean;
  logoMap?: Record<string, string>;
  /** Full id → catalog name for rows where the name adds a fact beyond the
   *  id (built with modelDisplayName in TiersPage). When present a cell leads
   *  with the name and the id rides the hover title — the same rule the model
   *  pickers follow. Absent (or no entry) → id inline, unchanged. */
  modelNames?: Record<string, string>;
  initialFilter?: MatrixFilter;
  focusIds?: string[];
  focusLabel?: string;
  onClearFocus?: () => void;
}> = ({
  modelIds,
  pools,
  modes,
  overrides,
  excludedIds,
  verdicts,
  labels,
  memberPatterns,
  busyId,
  onToggle,
  onRestore,
  onRecompute,
  recomputing = false,
  catalogReady = true,
  logoMap = {},
  modelNames = {},
  initialFilter = 'all',
  focusIds,
  focusLabel,
  onClearFocus,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<MatrixFilter>(initialFilter);

  const rows = useMemo<AssignmentRow[]>(() => {
    const verdictById = new Map(verdicts.map((v) => [v.id, v]));
    const autoTiers = BOARD_TIERS.filter((tier) => modes[tier] === 'auto');
    // Member rules evaluate exactly as the backend does: a no-wildcard pattern
    // that names a registered full id is an exact pin, anything else is a
    // substring match, and `combo:` refs never match a bare id.
    const registered = new Set(modelIds.map((x) => x.trim().toLowerCase()));
    const seen = new Set<string>();
    const out: AssignmentRow[] = [];
    for (const id of modelIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const member = {} as Record<BoardTier, boolean>;
      for (const tier of BOARD_TIERS) member[tier] = rankInPool(pools[tier], id) !== undefined;
      // The denylist is unconditional — the backend matches it as a plain glob
      // (no exact pin), which is `memberRuleMatch` with nothing registered.
      const denied = excludedIds.some((pattern) => memberRuleMatch(pattern, id, () => false))
        || BOARD_TIERS.some((tier) => pools[tier]?.excluded?.some((e) => e.id === id));
      const overridden = !denied && overrideKeyOf(overrides, id) !== undefined;
      const locked: Partial<Record<BoardTier, string | null>> = {};
      if (!denied) {
        for (const tier of BOARD_TIERS) {
          if (modes[tier] !== 'manual' || !member[tier]) continue;
          const patterns = memberPatterns[tier] ?? [];
          if (patterns.some((p) => p.toLowerCase() === id.toLowerCase())) continue;
          locked[tier] = patterns.find((p) => memberRuleMatch(p, id, (x) => registered.has(x.trim().toLowerCase()))) ?? null;
        }
      }
      out.push({
        id,
        member,
        denied,
        overridden,
        locked,
        status: denied ? 'unassigned' : assignmentStatus(membershipOf(id, pools), autoTiers, overridden),
        // The "why" rides the tooltip only: inline it wrapped the status column
        // onto a second line for every long reason.
        tip: autoReasonTip(t, labels, verdictById.get(id)),
      });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }, [modelIds, pools, modes, overrides, excludedIds, verdicts, labels, memberPatterns, t]);

  const counts = useMemo(() => {
    const out: Record<MatrixFilter, number> = { all: rows.length, auto: 0, manual: 0, unassigned: 0 };
    for (const row of rows) out[row.status] += 1;
    return out;
  }, [rows]);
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
      return filter === 'all' || row.status === filter;
    });
  }, [rows, query, filter, focusSet, modelNames]);

  const tierLabel = (tier: BoardTier) => t(
    tier === 'lite' ? 'tierPolicy.tierLite'
      : tier === 'plus' ? 'tierPolicy.tierPlus'
        : tier === 'pro' ? 'tierPolicy.tierPro'
          : 'tierPolicy.tierUltra',
  );
  const busy = busyId !== null;
  const showAction = rows.some((row) => row.overridden);
  const emptyText = !catalogReady
    ? t('common.loading')
    : modelIds.length === 0
      ? t('tierPolicy.autoEmptyNoModels')
      : t('tierPolicy.matrixEmpty');
  const columns = [
    { key: 'model', label: t('tierPolicy.colModel') },
    { key: 'status', label: t('tierPolicy.matrixColStatus'), width: 190 },
    ...BOARD_TIERS.map((tier) => ({
      key: tier,
      label: (
        // The full tier name ("Ultra · 顶级") is wider than a tick column, so
        // the id carries the header and the name rides the tooltip.
        <span className="tiers-matrix-rung" data-tip={tierLabel(tier)}>
          {tier}
          <small>{t(modes[tier] === 'auto' ? 'tierPolicy.membershipAuto' : 'tierPolicy.membershipManual')}</small>
        </span>
      ),
      align: 'center' as const,
      width: 92,
    })),
    ...(showAction ? [{ key: 'action', label: '', width: 108, align: 'right' as const }] : []),
  ];

  return (
    <section
      className="tiers-matrix tiers-matrix-embedded"
      id="tiers-matrix"
      data-testid="tiers-matrix"
    >
      <div className="tiers-matrix-head">
        <div className="tiers-matrix-tools">
          <div className="tiers-matrix-filters" role="tablist" aria-label={t('tierPolicy.matrixTitle')}>
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                className={filter === f ? 'btn btn-primary' : 'btn'}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {t(FILTER_KEY[f])}
                <span className="chip-count" aria-hidden>{counts[f]}</span>
              </button>
            ))}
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
          {onRecompute && (
            <button
              type="button"
              className="btn"
              disabled={busy || recomputing}
              data-tip={t('tierPolicy.recomputeHint')}
              onClick={onRecompute}
            >
              <RefreshCw size={ICON_SIZE['sm']} />
              <span>{t('tierPolicy.recomputeBtn')}</span>
            </button>
          )}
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
        <ScrollTable maxHeight={520} minWidth={620} empty={emptyText} columns={columns}>
          {visible.map((row) => {
            const dn = modelNames[row.id];
            const parts = modelRefParts(row.id);
            const rowName = dn ?? parts.model;
            return (
              <tr key={row.id}>
                <td>
                  <div className="tiers-matrix-id" data-tip={row.id}>
                    <TierModelMark id={row.id} name={dn} logoMap={logoMap} size={18} />
                    <span>{rowName}</span>
                    {parts.provider && <ProviderChip ns={parts.provider} />}
                  </div>
                </td>
                <td>
                  <span className={`tiers-matrix-status is-${row.status}`} data-tip={row.tip || undefined}>
                    {t(FILTER_KEY[row.status])}
                  </span>
                </td>
                {BOARD_TIERS.map((tier) => {
                  const on = row.member[tier];
                  const lockedBy = row.locked[tier];
                  const isLocked = lockedBy !== undefined;
                  const disabled = busy || row.denied || isLocked;
                  const tip = row.denied
                    ? t('tierPolicy.assignLockedExclude')
                    : lockedBy
                      ? t('tierPolicy.assignLockedRule', { pattern: lockedBy })
                      : isLocked
                        ? t('tierPolicy.assignLockedCombo')
                        : t('tierPolicy.assignHint');
                  return (
                    <td key={tier} className="tiers-matrix-cell">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={on}
                        aria-label={`${rowName} → ${tierLabel(tier)}`}
                        className={on ? 'tiers-matrix-toggle is-on' : 'tiers-matrix-toggle'}
                        disabled={disabled}
                        data-tip={tip}
                        onClick={() => onToggle(row.id, tier, !on)}
                      >
                        {on && <Check size={ICON_SIZE['sm']} strokeWidth={3} />}
                      </button>
                    </td>
                  );
                })}
                {showAction && (
                  <td className="tiers-matrix-action">
                    {row.overridden && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        data-tip={t('tierPolicy.assignRestoreHint')}
                        onClick={() => onRestore(row.id)}
                      >
                        {t('tierPolicy.assignRestore')}
                      </button>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </ScrollTable>
      </div>
    </section>
  );
};
