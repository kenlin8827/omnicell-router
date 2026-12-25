import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { UsageHeatmapDay, UsageHeatmapResponse } from '../lib/api';
import { formatCompactTokens, formatCost } from '../lib/format';
import { FONT_MONO } from '../lib/fonts';
import { useI18n } from '../i18n/I18nContext';
import type { Lang } from '../i18n/types';

export interface ActivityHeatmapProps {
  heatmap: UsageHeatmapResponse | null;
  loading?: boolean;
  /** Currently selected calendar date `YYYY-MM-DD`, if any. */
  selectedDate?: string | null;
  /** Fired when a day cell is clicked. */
  onSelectDay?: (day: UsageHeatmapDay) => void;
  /** Hide the built-in title header when the parent renders a shared switcher header. */
  hideHeader?: boolean;
}

const BCP47_BY_LANG: Record<Lang, string> = {
  zh: 'zh-CN',
  en: 'en-US',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ja: 'ja-JP',
  ko: 'ko-KR',
  pt: 'pt-BR',
};

/** Generate localized short month names (Jan..Dec) for the active UI language. */
function localizedMonths(lang: Lang): string[] {
  const fmt = new Intl.DateTimeFormat(BCP47_BY_LANG[lang] ?? 'en-US', {
    month: 'short',
    timeZone: 'UTC',
  });
  return Array.from({ length: 12 }, (_, m) => fmt.format(new Date(Date.UTC(2026, m, 15))));
}

/** Generate localized short weekday names starting Monday (Mon..Sun). */
function localizedWeekdays(lang: Lang): string[] {
  const fmt = new Intl.DateTimeFormat(BCP47_BY_LANG[lang] ?? 'en-US', {
    weekday: 'short',
    timeZone: 'UTC',
  });
  // 2026-01-05 is a Monday in UTC.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2026, 0, 5 + i))));
}

/** Monday=0 .. Sunday=6 for a YYYY-MM-DD calendar date. */
function isoWeekday(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
  return (dow + 6) % 7;
}

/** Map a non-negative day total to intensity level 0..4 using a smooth sqrt scale. */
function intensityLevel(tokens: number, peak: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || peak <= 0) return 0;
  const ratio = Math.sqrt(tokens / peak);
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.78) return 3;
  return 4;
}

function shortDateRange(startDate: string, endDate: string): string {
  const fmt = (d: string) => (d.length >= 10 ? `${d.slice(5, 7)}/${d.slice(8, 10)}` : d);
  return `${fmt(startDate)}–${fmt(endDate)}`;
}

/**
 * GitHub-style calendar activity heatmap for daily token usage.
 * Clean, spacious ~21-week matrix with localized month/weekday labels and a
 * tight 3-column summary directly beneath the legend.
 */
export const ActivityHeatmap: React.FC<ActivityHeatmapProps> = ({
  heatmap,
  loading = false,
  selectedDate = null,
  onSelectDay,
  hideHeader = false,
}) => {
  const { t, lang } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [containerW, setContainerW] = useState(440);
  const [hoveredDay, setHoveredDay] = useState<{ day: UsageHeatmapDay; colIdx: number } | null>(null);

  const monthLabels = useMemo(() => localizedMonths(lang), [lang]);
  const weekdayLabels = useMemo(() => localizedWeekdays(lang), [lang]);
  const hasContent = !(loading && !heatmap);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w >= 200) setContainerW(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasContent]);

  const { columns, monthHeaders, displayStartDate, displayEndDate, peak } = useMemo(() => {
    const rawDays = heatmap?.days ?? [];
    if (rawDays.length === 0) {
      return {
        columns: [] as (UsageHeatmapDay | null)[][],
        monthHeaders: [] as { col: number; label: string }[],
        displayStartDate: heatmap?.startDate ?? '',
        displayEndDate: heatmap?.endDate ?? '',
        peak: 0,
      };
    }

    // Align the left edge to a full Monday column when we have multiple weeks.
    let days = rawDays;
    if (rawDays.length > 14) {
      const firstDow = isoWeekday(rawDays[0].date);
      if (firstDow !== 0) {
        const trim = 7 - firstDow;
        if (rawDays.length - trim >= 7) {
          days = rawDays.slice(trim);
        }
      }
    }

    const leadPad = isoWeekday(days[0].date);
    const cells: (UsageHeatmapDay | null)[] = [...Array(leadPad).fill(null), ...days];
    while (cells.length % 7 !== 0) cells.push(null);

    const cols: (UsageHeatmapDay | null)[][] = [];
    for (let i = 0; i < cells.length; i += 7) {
      cols.push(cells.slice(i, i + 7));
    }

    const headers: { col: number; label: string }[] = [];
    const colMonth = cols.map((col) => {
      const real = col.find((d): d is UsageHeatmapDay => d !== null);
      return real ? Number(real.date.slice(5, 7)) - 1 : -1;
    });
    let lastMonth = -1;
    cols.forEach((col, cIdx) => {
      const m = colMonth[cIdx];
      if (m < 0 || m >= 12) return;
      if (cIdx === 0) {
        const nextMonthDiffers = colMonth.length > 1 && colMonth[1] !== m;
        if (!nextMonthDiffers) {
          headers.push({ col: 0, label: monthLabels[m] });
        }
        lastMonth = m;
        return;
      }
      if (m !== lastMonth) {
        if (headers.length === 0 || cIdx - headers[headers.length - 1].col >= 3) {
          headers.push({ col: cIdx, label: monthLabels[m] });
        }
        lastMonth = m;
      } else {
        const hasFirst = col.some((d) => d !== null && d.date.endsWith('-01'));
        if (hasFirst) {
          const firstDay = col.find((d) => d !== null && d.date.endsWith('-01'))!;
          const m2 = Number(firstDay.date.slice(5, 7)) - 1;
          if (m2 !== lastMonth && (headers.length === 0 || cIdx - headers[headers.length - 1].col >= 3)) {
            headers.push({ col: cIdx, label: monthLabels[m2] });
            lastMonth = m2;
          }
        }
      }
    });

    return {
      columns: cols,
      monthHeaders: headers,
      displayStartDate: days[0].date,
      displayEndDate: days[days.length - 1].date,
      peak: heatmap?.dailyPeakTokens ?? 0,
    };
  }, [heatmap, monthLabels]);

  const avgPerActiveDay =
    heatmap && heatmap.activeDays > 0 ? heatmap.totalTokens / heatmap.activeDays : 0;

  const LABEL_W = 36;
  const HEADER_H = 20;
  const GAP = 4;
  const numCols = Math.max(1, columns.length);
  // Compute exact cell size to align the right edge flush with the legend & switcher.
  // Floor to 0.1px: rounding up can push svgW a fraction past containerW and raise
  // a horizontal scrollbar over the calendar for a sub-pixel overflow.
  const fitCell = (containerW - LABEL_W - (numCols - 1) * GAP) / numCols;
  const CELL = Math.max(11, Math.min(22, Math.floor(fitCell * 10) / 10));
  const STEP = CELL + GAP;
  const svgW = LABEL_W + numCols * STEP - GAP;
  const svgH = HEADER_H + 7 * STEP - GAP;

  // Auto-scroll to the most recent edge (or the selected date's column) when the
  // calendar overflows horizontally so active recent weeks are visible immediately.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || columns.length === 0) return;
    if (selectedDate) {
      const colIdx = columns.findIndex((col) => col.some((d) => d?.date === selectedDate));
      if (colIdx >= 0) {
        const colCenter = LABEL_W + colIdx * STEP + CELL / 2;
        const target = Math.max(0, colCenter - el.clientWidth * 0.7);
        el.scrollLeft = target;
        return;
      }
    }
    el.scrollLeft = el.scrollWidth;
  }, [columns, selectedDate, STEP, CELL]);

  return (
    <div className="usage-heatmap-panel">
      {!hideHeader && (
        <div className="usage-heatmap-head">
          <div>
            <div className="card-title" style={{ marginBottom: 2 }}>
              <span>{t('usage.heatmapTitle')}</span>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {t('usage.heatmapDesc')}
            </div>
          </div>
          {heatmap && displayStartDate && displayEndDate && (
            <span className="usage-heatmap-span" style={{ fontFamily: FONT_MONO }}>
              {shortDateRange(displayStartDate, displayEndDate)}
            </span>
          )}
        </div>
      )}

      {!hasContent ? (
        <div style={{ padding: '40px 0', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
          {t('common.loading')}
        </div>
      ) : (
        <>
          <div
            ref={wrapRef}
            className="usage-heatmap-grid-wrap"
            onMouseLeave={() => setHoveredDay(null)}
          >
            <div ref={scrollRef} className="usage-heatmap-scroll">
              <svg
                width={svgW}
                height={svgH}
                viewBox={`0 0 ${svgW} ${svgH}`}
                role="img"
                aria-label={t('usage.heatmapAria')}
                style={{ display: 'block' }}
              >
                {monthHeaders.map((m) => (
                  <text
                    key={`${m.col}-${m.label}`}
                    x={LABEL_W + m.col * STEP}
                    y={13}
                    fill="var(--text-dim)"
                    fontSize={11}
                  >
                    {m.label}
                  </text>
                ))}

                {weekdayLabels.map((wd, rowIdx) => (
                  <text
                    key={rowIdx}
                    x={0}
                    y={HEADER_H + rowIdx * STEP + CELL * 0.72}
                    fill="var(--text-dim)"
                    fontSize={10.5}
                  >
                    {wd}
                  </text>
                ))}

                {columns.map((col, cIdx) =>
                  col.map((day, rIdx) => {
                    if (!day) return null;
                    const level = intensityLevel(day.totalTokens, peak);
                    const isSelected = selectedDate === day.date;
                    const x = LABEL_W + cIdx * STEP;
                    const y = HEADER_H + rIdx * STEP;
                    return (
                      <rect
                        key={day.date}
                        x={x}
                        y={y}
                        width={CELL}
                        height={CELL}
                        rx={3.5}
                        className={`usage-heat-cell usage-heat-l${level}${isSelected ? ' is-selected' : ''}`}
                        style={{ cursor: onSelectDay ? 'pointer' : 'default' }}
                        tabIndex={onSelectDay ? 0 : undefined}
                        role={onSelectDay ? 'button' : undefined}
                        aria-pressed={onSelectDay ? isSelected : undefined}
                        aria-label={`${day.date}: ${day.totalTokens.toLocaleString()} ${t('usage.metricTokens')}`}
                        onMouseEnter={() => setHoveredDay({ day, colIdx: cIdx })}
                        onFocus={() => setHoveredDay({ day, colIdx: cIdx })}
                        onBlur={() => setHoveredDay((cur) => (cur?.day.date === day.date ? null : cur))}
                        onClick={() => onSelectDay?.(day)}
                        onKeyDown={(e) => {
                          if (!onSelectDay) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectDay(day);
                          }
                        }}
                      />
                    );
                  }),
                )}
              </svg>
            </div>

            {hoveredDay && (() => {
              // Continuous horizontal alignment: left-aligned at 0%, centered at
              // 50%, right-aligned at 100% — zero jump points and never overflows.
              const pct = Math.min(100, Math.max(0, ((hoveredDay.colIdx + 0.5) / Math.max(1, columns.length)) * 100));
              return (
              <div
                className="usage-chart-tooltip usage-heatmap-tooltip"
                style={{
                  left: `${pct}%`,
                  transform: `translate(${-pct}%, -100%)`,
                }}
                role="status"
              >
                <div className="usage-chart-tooltip-title">{hoveredDay.day.date}</div>
                <div className="usage-chart-tooltip-stats">
                  <span>{t('usage.chartTotalTokens')}: <strong>{hoveredDay.day.totalTokens.toLocaleString()}</strong></span>
                  <span>{t('usage.thRequests')}: <strong>{hoveredDay.day.requests.toLocaleString()}</strong></span>
                  {hoveredDay.day.inputTokens > 0 && (
                    <span>
                      {t('sessions.thTokensCached')}: <strong>{hoveredDay.day.cachedTokens.toLocaleString()}</strong>
                      {' '}({((hoveredDay.day.cachedTokens / hoveredDay.day.inputTokens) * 100).toFixed(1)}%)
                    </span>
                  )}
                  {hoveredDay.day.costUsd > 0 && (
                    <span>{t('sessions.thCost')}: <strong>{formatCost(hoveredDay.day.costUsd)}</strong></span>
                  )}
                </div>
              </div>
              );
            })()}
          </div>

          <div className="usage-heatmap-legend-row">
            {displayStartDate && displayEndDate ? (
              <span className="usage-heatmap-span" style={{ fontFamily: FONT_MONO }}>
                {shortDateRange(displayStartDate, displayEndDate)}
              </span>
            ) : <span />}
            <div className="usage-heatmap-legend">
              <span>{t('usage.heatmapLess')}</span>
              {([0, 1, 2, 3, 4] as const).map((lv) => (
                <span key={lv} className={`usage-heat-swatch usage-heat-l${lv}`} />
              ))}
              <span>{t('usage.heatmapMore')}</span>
            </div>
          </div>

          {/* Summary KPI strip sits naturally below the heatmap — no stretched gap */}
          <div className="usage-pane-footer">
            <div className="usage-pane-stat">
              <div className="usage-pane-stat-val" title={(heatmap?.totalTokens ?? 0).toLocaleString()}>
                {formatCompactTokens(heatmap?.totalTokens ?? 0)}
              </div>
              <div className="usage-pane-stat-label">{t('usage.heatmapTotalTokens')}</div>
              {heatmap && heatmap.totalRequests > 0 && (
                <div className="usage-pane-stat-sub">
                  {t('usage.heatmapTotalRequestsSub', { n: heatmap.totalRequests.toLocaleString() })}
                </div>
              )}
            </div>
            <div className="usage-pane-stat">
              <div
                className="usage-pane-stat-val"
                title={
                  heatmap?.dailyPeakDate
                    ? `${heatmap.dailyPeakDate}: ${heatmap.dailyPeakTokens.toLocaleString()}`
                    : undefined
                }
              >
                {formatCompactTokens(heatmap?.dailyPeakTokens ?? 0)}
              </div>
              <div className="usage-pane-stat-label">{t('usage.heatmapDailyPeak')}</div>
              {heatmap?.dailyPeakDate && (
                <div className="usage-pane-stat-sub" style={{ fontFamily: FONT_MONO }}>
                  {heatmap.dailyPeakDate.slice(5)}
                </div>
              )}
            </div>
            <div className="usage-pane-stat">
              <div className="usage-pane-stat-val">
                {(heatmap?.activeDays ?? 0).toLocaleString()}
              </div>
              <div className="usage-pane-stat-label">{t('usage.heatmapActiveDays')}</div>
              {avgPerActiveDay > 0 && (
                <div className="usage-pane-stat-sub">
                  {t('usage.heatmapAvgPerActiveDay', { val: formatCompactTokens(avgPerActiveDay) })}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
