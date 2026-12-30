import React, { useState } from 'react';
import { RefreshCw, Search, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';
import type { ComboboxOption } from './Combobox';

/** One host as a rail row — ComboboxOption plus presence, so undetected hosts can dim without
 *  stretching the shared picker type. */
export type RailHostOption = ComboboxOption & { detected: boolean };

/** Persisted harness-rail width (px) and its drag bounds, shared by the rail, its splitter
 *  and the localStorage preference. Default is wider than the old fixed 200px rail so long
 *  runtime labels breathe; the operator can drag it between min and max. */
export const HARNESS_RAIL_WIDTH_KEY = 'ocr.harness.railWidth';
export const HARNESS_RAIL_DEFAULT_WIDTH = 264;
export const HARNESS_RAIL_MIN_WIDTH = 200;
export const HARNESS_RAIL_MAX_WIDTH = 480;

/**
 * The harness rail: the page's first axis, as a vertical picker left of the content column.
 * It is a persisted, splitter-resizable pane; the splitter lives immediately to its right.
 * Kind-agnostic on purpose — which hosts have an axis and what a click does are the caller's
 * decisions (`KIND_META`), so all three kinds share one implementation.
 *
 *    ┌ HARNESS ────────┐   ← `harness.railTitle`, the same word on every page (CSS uppercases it)
 *    │ [filter…      ] │   ← whenever there is more than one host to narrow
 *    │ INSTALLED       │   ← hosts whose CLI is present on this machine
 *    │ ▪ opencode   3  │   ← HostIcon + label + landed count (+ health dot when not clean)
 *    │ ─────────────── │   ← hairline between the two sections
 *    │ NOT INSTALLED   │   ← hosts still reachable by deep link / future install once present
 *    │ ▫ cursor     0  │   ← dimmed when undetected
 *
 * The two sections are a fixed split, not a pure ranking: every installed host sits above the
 * hairline, every undetected one below it. A section with no visible rows (filtered out, or the
 * catalog has none) is omitted together with its heading, so a filter never leaves an empty
 * "Not installed" block behind. The selected row is the scope — restating it as a foot caption
 * would only repeat the highlight.
 */
export const HarnessRail: React.FC<{
  hosts: RailHostOption[];
  counts: Record<string, { count: number; warn: boolean }>;
  activeId: string;
  onSelect: (id: string) => void;
  emptyKey: string;
  /** The host catalog + inventory arrive from one slow scan; until they do the rail would read as
   *  "no harness on this machine", which is a claim — show the spinner instead of the empty line. */
  loading: boolean;
}> = ({ hosts, counts, activeId, onSelect, emptyKey, loading }) => {
  const { t } = useI18n();
  const [filter, setFilter] = useState('');
  // Show as soon as there is more than one host to choose among. The old `> 8` threshold matched
  // Combobox's own filter gate, but MCP-capable landings are often fewer than that — the control
  // then never appeared on the page that most needs a quick name lookup.
  const canFilter = hosts.length > 1;
  const needle = filter.trim().toLowerCase();
  // The ACTIVE host is never filtered away: the rail must always answer "where am I", even while the
  // operator is typing a name that excludes it.
  const visible = hosts.filter(
    (option) =>
      option.value === activeId || !needle || `${option.label} ${option.value}`.toLowerCase().includes(needle)
  );
  const sections = [
    { key: 'installed', label: t('harness.railInstalled'), options: visible.filter((o) => o.detected) },
    { key: 'notInstalled', label: t('harness.railNotInstalled'), options: visible.filter((o) => !o.detected) },
  ].filter((section) => section.options.length > 0);

  const renderRow = (option: RailHostOption) => {
    const active = option.value === activeId;
    const cell = counts[option.value] ?? { count: 0, warn: false };
    const countLabel = t('harness.railCount').replace('{n}', String(cell.count));
    const aria = t('harness.railAria')
      .replace('{name}', option.label)
      .replace('{count}', String(cell.count));
    return (
      <button
        key={option.value}
        type="button"
        className={`harness-rail-row${option.detected ? '' : ' is-undetected'}`}
        // Selected state, not a toggle: the row IS the scope of the page beside it.
        aria-current={active ? 'true' : undefined}
        aria-label={option.detected ? aria : `${aria}. ${t('harness.railUndetected')}`}
        title={option.detected ? countLabel : t('harness.railUndetected')}
        // The row hands the pick to `onSelect`; what a pick RESETS is the page's business
        // (it lives with the URL effect so Back/Forward replays the same chain).
        onClick={() => onSelect(option.value)}
      >
        {option.icon}
        <span className="harness-rail-label">{option.label}</span>
        {cell.warn && <span className="harness-rail-dot" aria-hidden />}
        <span className="harness-rail-count" aria-hidden>
          {cell.count}
        </span>
      </button>
    );
  };

  return (
    <nav className="harness-rail" aria-label={t('harness.railTitle')}>
      {/* The nav stretches to the frame's full height (the border has to reach the bottom of the
          content column); the inner list pins sticky so the picker stays in view while the page
          scrolls. */}
      <div className="harness-rail-inner">
        <div className="harness-rail-title">{t('harness.railTitle')}</div>
        {canFilter && (
          <div className="harness-rail-filter">
            <Search size={ICON_SIZE['xs']} aria-hidden />
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t('harness.railFilter')}
              aria-label={t('harness.railFilter')}
              spellCheck={false}
            />
            {filter && (
              <button
                type="button"
                className="harness-rail-filter-clear"
                onClick={() => setFilter('')}
                aria-label={t('common.clear')}
                title={t('common.clear')}
              >
                <X size={ICON_SIZE['xs']} aria-hidden />
              </button>
            )}
          </div>
        )}
        {hosts.length === 0 ? (
          loading ? (
            <span className="harness-rail-empty" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} aria-hidden />
              {t('harness.scanning')}
            </span>
          ) : (
            <span className="harness-rail-empty">{t(emptyKey)}</span>
          )
        ) : visible.length === 0 ? (
          // Filtered to nothing: say so, and keep the field usable — an empty rail with no explanation
          // reads as "this machine has no runtimes".
          <span className="harness-rail-empty">{t('harness.railNoMatch')}</span>
        ) : (
          <div className="harness-rail-sections">
            {sections.map((section) => (
              <div key={section.key} className="harness-rail-section" role="group" aria-label={section.label}>
                {/* The group carries the same name: hide the visible caption from the a11y tree so
                    the label is not announced twice. */}
                <div className="harness-rail-section-title" aria-hidden>
                  {section.label}
                </div>
                {section.options.map(renderRow)}
              </div>
            ))}
          </div>
        )}
      </div>
    </nav>
  );
};
