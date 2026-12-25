import React from 'react';
import { LayoutGrid, List, RefreshCw, Search, Trash2, Users, X } from 'lucide-react';
import type { SessionRecord } from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import { Chip } from '../../../components/Chip';
import { Combobox } from '../../../components/Combobox';
import { SegGroup } from '../../../components/SegGroup';
import { Switch } from '../../../components/Switch';
import { TIER_LABEL } from '../constants';
import type { SessionFilters } from '../hooks/useSessionFilters';

/**
 * Header, filter strip and row-filter checkboxes of the sessions page.
 * Presentational only: every piece of state is owned by `useSessionFilters`
 * and handed in through `filters`.
 */
export const SessionsFilterBar: React.FC<{
  filters: SessionFilters;
  loading: boolean;
  total: number;
  autoRefresh: boolean;
  onAutoRefreshChange: (checked: boolean) => void;
  onClearAll: () => void;
  onRefresh: () => void;
}> = ({ filters, loading, total, autoRefresh, onAutoRefreshChange, onClearAll, onRefresh }) => {
  const { t } = useI18n();
  return (
    <>
      <div className="card-header">
        <div className="card-title">
          <Users size={18} color="var(--accent-violet)" />
          <span>{t('sessions.sessionsTitle')}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="btn btn-sm btn-danger" onClick={onClearAll} disabled={loading || total === 0}>
            <Trash2 size={12} />
            <span>{t('sessions.clearAll')}</span>
          </button>
          <label
            title={t('sessions.autoRefreshHint')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              // Match the 30px height of the neighbouring `.btn-sm` controls so
              // the switch sits on their line and keeps a 30px hit area.
              minHeight: 30,
              padding: '0 6px',
              fontSize: 'var(--text-xs)',
              color: autoRefresh ? 'var(--text-main)' : 'var(--text-dim)',
              cursor: 'pointer',
              userSelect: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            <Switch size="sm" checked={autoRefresh} onChange={onAutoRefreshChange} />
            <span>{t('sessions.autoRefresh')}</span>
          </label>
          <button className="btn btn-sm" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={12} style={loading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            <span>{t('sessions.refresh')}</span>
          </button>
        </div>
      </div>

      <div className="session-filter-strip">
        <div className="session-filter-head">
          <div className="chip-row" style={{ flexWrap: 'nowrap', gap: 8 }}>
            {(
              [
                { value: '', labelKey: 'sessions.daysAll', tipKey: 'sessions.daysAllTip' },
                { value: '1', labelKey: 'sessions.daysToday', tipKey: 'sessions.daysTodayTip' },
                { value: '7', labelKey: 'sessions.days7', tipKey: 'sessions.days7Tip' },
                { value: '30', labelKey: 'sessions.days30', tipKey: 'sessions.days30Tip' },
              ] as const
            ).map(({ value, labelKey, tipKey }) => (
              <Chip
                key={labelKey}
                label={t(labelKey)}
                title={t(tipKey)}
                pressed={filters.daysFilter === value}
                onToggle={() => filters.setDaysFilter(value)}
              />
            ))}
          </div>
        </div>
        {/* Selectors + search as ONE unit — see the strip comment above. Under
            1100px the recency chips take the whole first row, which drops this
            group onto its own row without spending an empty line on a spacer. */}
        <div className="session-filter-group">
          <Combobox
            value={filters.apiKeyFilter}
            onChange={filters.setApiKeyFilter}
            options={[
              { value: '', label: t('sessions.apiKeyAll') },
              ...filters.apiKeyOptions.map((k) => ({ value: k.id, label: k.name })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 180 }}
          />
          <Combobox
            value={filters.clientFilter}
            onChange={filters.setClientFilter}
            options={[
              { value: '', label: t('sessions.clientAll') },
              ...filters.clientOptions.map((o) => ({
                value: o.id,
                label: o.id === 'unknown' ? t('sessions.clientOther') : o.label,
              })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 180 }}
          />
          <Combobox
            value={filters.tierFilter}
            onChange={filters.setTierFilter}
            options={[
              { value: '', label: t('sessions.tierAll') },
              ...(Object.keys(TIER_LABEL) as SessionRecord['maxTier'][]).map((tier) => ({
                value: tier,
                label: t(TIER_LABEL[tier]),
              })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 130 }}
          />
          {/* Search takes the remaining width; its own label row would be
              noise — the magnifier icon and placeholder already name it. */}
          <div className="session-filter-search">
            <Search
              size={12}
              style={{
                position: 'absolute',
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-dim)',
                pointerEvents: 'none',
              }}
            />
            <input
              className="input"
              value={filters.filterInput}
              onChange={(e) => filters.setFilterInput(e.target.value)}
              placeholder={t('sessions.filterPlaceholder')}
              style={{
                fontSize: 'var(--text-sm)',
                padding: filters.filterInput ? '5px 26px 5px 24px' : '5px 8px 5px 24px',
                width: '100%',
              }}
            />
            {filters.filterInput && (
              <button
                type="button"
                className="input-clear"
                aria-label={t('common.clear')}
                title={t('common.clear')}
                onClick={() => filters.setFilterInput('')}
              >
                <X size={11} strokeWidth={2.5} />
              </button>
            )}
          </div>
        </div>
        {/* Body layout toggle: table rows vs one full-width card per session.
            The choice is remembered like the row filters, so the operator
            returns to the layout they chose, not to ours.
            ICON-ONLY: the two layouts are told apart by silhouette, not by
            words — `List` (stacked table rows) vs `LayoutGrid` (four tiles) —
            so the pair costs one glyph of width instead of four characters,
            and the wording lives in the tooltip + aria-label. Uses the shared
            `SegGroup` so it matches the view switches on every other page. */}
        <div style={{ marginLeft: 'auto', flex: '0 0 auto' }} role="group" aria-label={t('sessions.viewModeLabel')}>
          <SegGroup
            size="sm"
            height={36}
            optionMinWidth={36}
            value={filters.viewMode}
            onChange={(v) => filters.setViewMode(v as 'list' | 'cards')}
            options={[
              { value: 'list', icon: <List size={14} aria-hidden />, title: t('sessions.viewModeList') },
              { value: 'cards', icon: <LayoutGrid size={14} aria-hidden />, title: t('sessions.viewModeCards') },
            ]}
          />
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16, margin: '0 0 12px 0' }}>
        <p
          style={{
            flex: 1,
            fontSize: 'var(--text-md)',
            color: 'var(--text-muted)',
            lineHeight: 'var(--leading-normal)',
            margin: 0,
          }}
        >
          {t('sessions.sessionsDesc')}
        </p>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 16,
            paddingTop: 2,
            flexShrink: 0,
            marginLeft: 'auto',
          }}
        >
          <FilterToggle
            label={t('sessions.hideInternal')}
            title={t('sessions.hideInternalTip')}
            checked={filters.hideInternal}
            onChange={filters.setHideInternal}
          />
          <FilterToggle
            label={t('sessions.hideOneShot')}
            title={t('sessions.hideOneShotTip')}
            checked={filters.hideOneShot}
            onChange={filters.setHideOneShot}
          />
          <FilterToggle
            label={t('sessions.hideSubagents')}
            title={t('sessions.hideSubagentsTip')}
            checked={filters.hideSubagents}
            onChange={filters.setHideSubagents}
          />
          <FilterToggle
            label={t('sessions.hasChildren')}
            title={t('sessions.hasChildrenTip')}
            checked={filters.hasChildren}
            onChange={filters.setHasChildren}
          />
        </div>
      </div>
    </>
  );
};

const FilterToggle: React.FC<{
  label: string;
  title: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}> = ({ label, title, checked, onChange }) => (
  <label
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: 5,
      fontSize: 'var(--text-sm)',
      color: 'var(--text-dim)',
      whiteSpace: 'nowrap',
      cursor: 'pointer',
      userSelect: 'none',
    }}
    title={title}
  >
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      style={{ accentColor: 'var(--accent)' }}
    />
    {label}
  </label>
);
