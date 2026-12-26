import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { Combobox } from './Combobox';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
interface PaginationProps {
  /** 1-based current page */
  page: number;
  pageSize: number;
  /** Total number of items across all pages */
  total: number;
  onChange: (page: number) => void;
  /** Disable every control (e.g. while loading) */
  disabled?: boolean;
  /** Show "from–to of total" summary on the left */
  showSummary?: boolean;
  /**
   * Unit word for the summary (e.g. "requests"; zh-CN passes its own counter
   * word). Omitted = the generic item wording (counter word / items). The
   * pager counts whatever `total` counts, so a caller whose items are not
   * plain records (capture pages count REQUESTS) must say so here — the
   * summary then speaks the caller's unit instead of silently relabeling
   * rows as "items".
   */
  summaryUnit?: string;
  /**
   * The caller's `total` is a LOWER BOUND, not an exact count (the source publishes no total — the MCP
   * registry answers only a cursor). The summary then reads "of at least N", so the pager shows a
   * number the list can prove instead of hiding the figure or inventing one.
   */
  totalAtLeast?: boolean;
  /**
   * The caller's list is NEWEST-FIRST: page 1 holds the newest items and
   * higher pages walk backwards into history. Page arithmetic is unchanged;
   * only the summary must count from the end (`total - page*size + 1`), or it
   * would claim the newest page is items 1–N.
   */
  newestFirst?: boolean;
  /**
   * CURSOR source: it publishes no total, only "another page exists". Numbered pages are then a
   * lie — page 3 may not exist, and jumping to it costs a cursor walk — so the bar renders
   * prev / current / next only. `hasNext` (not arithmetic over a lower bound) decides "next".
   * One component, one layout: a separate cursor pager would fork a11y, spacing and self-heal.
   */
  cursor?: boolean;
  /** Cursor mode: whether the source says another page exists (its own `hasMore`). */
  hasNext?: boolean;
  /** When provided (with onPageSizeChange), shows a per-page size selector */
  pageSizeOptions?: number[];
  onPageSizeChange?: (pageSize: number) => void;
  /** Override for the root container style (e.g. `marginTop: 0` to suppress
   *  the built-in 12px separator when the caller provides its own spacing). */
  style?: React.CSSProperties;
}

/** Page number list with ellipsis gaps: 1 2 … 6 7 8 … 19 20 */
function pageItems(current: number, totalPages: number): (number | '…')[] {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const wanted = new Set(
    [1, 2, current - 1, current, current + 1, totalPages - 1, totalPages].filter(
      (p) => p >= 1 && p <= totalPages
    )
  );
  const sorted = [...wanted].sort((a, b) => a - b);
  const items: (number | '…')[] = [];
  let prev = 0;
  for (const p of sorted) {
    if (p - prev > 1) items.push('…');
    items.push(p);
    prev = p;
  }
  return items;
}

/**
 * Shared presentational pager. Knows nothing about where data comes from:
 * server-side callers pass the API's `total` and re-fetch in `onChange`,
 * client-side callers pass `list.length` and re-slice. Data fetching,
 * slicing and refresh semantics stay in the page — never add them here.
 *
 * Layout rule: the bar renders whenever the list is non-empty — summary and
 * size selector on the left, page buttons on the right (a single page shows
 * a disabled "1"). Returns null only for an empty list.
 */
export const Pagination: React.FC<PaginationProps> = ({
  page,
  pageSize,
  total,
  onChange,
  disabled,
  showSummary,
  summaryUnit,
  newestFirst,
  totalAtLeast,
  cursor,
  hasNext,
  pageSizeOptions,
  onPageSizeChange,
  style: styleProp,
}) => {
  const { t } = useI18n();
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  // Newest-first lists count from the END: page 1 is the last `pageSize`
  // items, not items 1–N. Only the summary flips; page arithmetic is shared.
  const summaryFrom = newestFirst
    ? Math.max(1, total - page * pageSize + 1)
    : Math.min((page - 1) * pageSize + 1, total);
  const summaryTo = newestFirst ? Math.min(total, total - (page - 1) * pageSize) : Math.min(page * pageSize, total);
  const nextDisabled = cursor ? !hasNext : page >= totalPages;

  // Self-heal when the data set shrinks below the current page (deletions, filters). A cursor
  // source has no page count to heal against — its lower bound is derived from the page itself,
  // so running this would push the caller forward on every render.
  React.useEffect(() => {
    if (cursor) return;
    if (page > totalPages) onChange(totalPages);
  }, [page, totalPages, onChange, cursor]);

  const showButtons = total > 0;
  const showSelector = Boolean(pageSizeOptions && onPageSizeChange) && total > 0;
  const showLeft = (showSummary || showSelector) && total > 0;

  // Nothing to render at all (e.g. small config list without summary/selector)
  if (!showLeft && !showButtons) return null;

  const btnStyle: React.CSSProperties = {
    minWidth: 'var(--control-h-sm)',
    height: 'var(--control-h-sm)',
    padding: '0 calc(10px * var(--font-scale))',
    fontSize: 'var(--text-sm)',
    justifyContent: 'center',
    fontFamily: FONT_MONO,
  };

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginTop: 12,
        flexWrap: 'wrap',
        ...styleProp,
      }}
    >
      {showSummary && (
        <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
          {summaryUnit
            ? t('pagination.summaryUnit', {
                from: summaryFrom,
                to: summaryTo,
                total,
                unit: summaryUnit,
              })
            : t(totalAtLeast ? 'pagination.summaryAtLeast' : 'pagination.summary', {
                from: summaryFrom,
                to: summaryTo,
                total,
              })}
        </span>
      )}
      {showButtons && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
          {pageSizeOptions && onPageSizeChange && (
            <Combobox
              style={{ fontSize: 'var(--text-sm)', width: 118, height: 32, padding: '0 10px', cursor: 'pointer', marginRight: 6 }}
              value={String(pageSize)}
              onChange={(v) => onPageSizeChange(Number(v))}
              options={pageSizeOptions.map((n) => ({
                value: String(n),
                label: t('pagination.perPage', { n }),
              }))}
            />
          )}
          <button
            className="btn btn-sm"
            style={btnStyle}
            disabled={disabled || page <= 1}
            onClick={() => onChange(page - 1)}
            aria-label={t('pagination.prev')}
          >
            <ChevronLeft size={ICON_SIZE['sm']} />
          </button>
          {cursor ? (
            <span
              className="btn btn-sm btn-primary"
              style={btnStyle}
              aria-label={t('pagination.page', { n: page })}
              aria-current="page"
            >
              {page}
            </span>
          ) : (
            pageItems(page, totalPages).map((item, idx) =>
              item === '…' ? (
                <span key={`gap-${idx}`} style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', padding: '0 2px' }}>
                  …
                </span>
              ) : (
                <button
                  key={item}
                  className={`btn btn-sm ${item === page ? 'btn-primary' : ''}`}
                  style={btnStyle}
                  disabled={disabled}
                  onClick={() => onChange(item)}
                  aria-label={t('pagination.page', { n: item })}
                  aria-current={item === page ? 'page' : undefined}
                >
                  {item}
                </button>
              )
            )
          )}
          <button
            className="btn btn-sm"
            style={btnStyle}
            disabled={disabled || nextDisabled}
            onClick={() => onChange(page + 1)}
            aria-label={t('pagination.next')}
          >
            <ChevronRight size={ICON_SIZE['sm']} />
          </button>
        </div>
      )}
    </div>
  );
};
