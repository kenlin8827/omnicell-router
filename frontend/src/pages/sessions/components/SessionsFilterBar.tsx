import React from 'react';
import { LayoutGrid, List, MonitorSmartphone, PanelLeft, Search, Trash2, Users, X } from 'lucide-react';
import type { SessionRecord } from '../../../lib/api';
import { useI18n } from '../../../i18n/I18nContext';
import { Combobox } from '../../../components/Combobox';
import { InfoTip } from '../../../components/InfoTip';
import { RefreshControl } from '../../../components/RefreshControl';
import { SegGroup } from '../../../components/SegGroup';
import { TIER_LABEL } from '../../../lib/tier-board';
import type { SessionFilters } from '../hooks/useSessionFilters';
import { ICON_SIZE } from '../../../lib/icon-size';
import { FONT_MONO } from '../../../lib/fonts';
import { ClientFamilyIcon } from './ClientFamilyIcon';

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
  /** Whether the chronology rail is folded. The toolbar toggle owns open/close
   *  so the rail no longer needs its own header button or an orphan strip. */
  railCollapsed: boolean;
  onToggleRail: () => void;
  /** Timeline node count. It rides the toggle because the inline rail carries no
   *  header of its own — one panel, one title, one count. */
  railTotal?: number;
}> = ({
  filters,
  loading,
  total,
  autoRefresh,
  onAutoRefreshChange,
  onClearAll,
  onRefresh,
  railCollapsed,
  onToggleRail,
  railTotal,
}) => {
  const { t } = useI18n();
  return (
    <>
      <div className="card-header">
        <div className="card-title">
          <Users size={ICON_SIZE['lg']} color="var(--accent-violet)" />
          <span>{t('sessions.sessionsTitle')}</span>
          {/* Page-scope explanation rides the page TITLE, not the toolbar row:
              the rail toggle owns that row, and a lone icon beside it read as
              the timeline's own help instead of the page's. */}
          <InfoTip text={t('sessions.sessionsDesc')} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div className="seg-toggle" role="group" aria-label={t('overview.rangeLabel')}>
            {(
              [
                { value: '', labelKey: 'sessions.daysAll', tipKey: 'sessions.daysAllTip' },
                { value: '1', labelKey: 'sessions.daysToday', tipKey: 'sessions.daysTodayTip' },
                { value: '7', labelKey: 'sessions.days7', tipKey: 'sessions.days7Tip' },
                { value: '30', labelKey: 'sessions.days30', tipKey: 'sessions.days30Tip' },
              ] as const
            ).map(({ value, labelKey, tipKey }) => (
              <button
                key={value || 'all'}
                type="button"
                aria-pressed={filters.daysFilter === value}
                title={t(tipKey)}
                onClick={() => filters.setDaysFilter(value)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
          <RefreshControl
            autoRefresh={autoRefresh}
            onAutoRefreshChange={onAutoRefreshChange}
            autoLabel={t('sessions.autoRefresh')}
            autoHint={t('sessions.autoRefreshHint')}
            refreshLabel={t('sessions.refresh')}
            onRefresh={onRefresh}
            loading={loading}
          />
          <button className="btn btn-sm btn-danger" onClick={onClearAll} disabled={loading || total === 0}>
            <Trash2 size={ICON_SIZE['xs']} />
            <span>{t('sessions.clearAll')}</span>
          </button>
        </div>
      </div>

      <div className="session-filter-strip">
        {/* Search and selectors stay together as the available width changes. */}
        <div className="session-filter-group">
          {/* Search takes the remaining width; its own label row would be
              noise — the magnifier icon and placeholder already name it. */}
          <div className="session-filter-search">
            <Search
              size={ICON_SIZE['xs']}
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
                <X size={ICON_SIZE['xs']} strokeWidth={2.5} />
              </button>
            )}
          </div>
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
            optionFontFamily="var(--font-sans)"
            options={[
              { value: '', label: t('sessions.clientAll'), icon: <MonitorSmartphone size={ICON_SIZE['md']} aria-hidden /> },
              ...filters.clientOptions.map((o) => ({
                value: o.id,
                label: o.id === 'unknown' ? t('sessions.clientOther') : o.label,
                icon: <ClientFamilyIcon id={o.id} />,
              })),
            ]}
            style={{ fontFamily: 'var(--font-sans)', fontSize: 'var(--text-sm)', padding: '5px 8px', width: 180 }}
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

        </div>
      </div>

      <div className="session-filter-options">
        {/* The rail toggle lives here so collapse/expand share one control in
            the toolbar instead of being split between the rail header and an
            orphan thin strip when folded. */}
        <button
          type="button"
          className="btn btn-sm sessions-rail-toggle"
          aria-pressed={!railCollapsed}
          aria-label={railCollapsed ? t('sessions.chronologyExpand') : t('sessions.chronologyCollapse')}
          title={railCollapsed ? t('sessions.chronologyExpand') : t('sessions.chronologyCollapse')}
          onClick={onToggleRail}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 8px',
            color: railCollapsed ? 'var(--text-dim)' : 'var(--accent)',
          }}
        >
          <PanelLeft size={ICON_SIZE['sm']} />
          <span style={{ fontSize: 'var(--text-sm)' }}>{t('sessions.chronologyTitle')}</span>
          {/* Count only while the rail is open: the summaries query is disabled
              when folded, so 0 there would read as an empty timeline. */}
          {!railCollapsed && typeof railTotal === 'number' && railTotal > 0 && (
            <span
              style={{
                fontSize: 'var(--text-2xs)',
                color: 'var(--text-dim)',
                fontFamily: FONT_MONO,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {railTotal.toLocaleString()}
            </span>
          )}
        </button>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '8px 16px',
            minWidth: 0,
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
        {/* Body layout toggle: table rows vs one full-width card per session.
            Rides the chronology/tool row below the filter strip so every
            layout control sits together and the strip stays one uninterrupted
            filter line. Right-anchored to the row end, so the chronology
            toggle and row filters stay left and the layout switch owns the
            trailing edge. The choice is remembered like the row filters, so
            the operator returns to the layout they chose, not to ours.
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
              { value: 'list', icon: <List size={ICON_SIZE['sm']} aria-hidden />, title: t('sessions.viewModeList') },
              { value: 'cards', icon: <LayoutGrid size={ICON_SIZE['sm']} aria-hidden />, title: t('sessions.viewModeCards') },
            ]}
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
