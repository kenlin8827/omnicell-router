import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { UsageBucketRow, UsageSeriesItem } from '../lib/api';
import { formatCompactTokens, formatTzLabel } from '../lib/format';
import { FONT_MONO } from '../lib/fonts';
import { useI18n } from '../i18n/I18nContext';

/**
 * Palette for stacked series — built from the console's semantic accent tokens
 * plus two distinct hues so up to 8 series stay legible on both dark and light
 * themes. Series beyond the cap fold into "Other" (`var(--text-dim)`).
 */
const SERIES_COLORS = [
  'var(--accent-blue)',
  'var(--accent)',
  'var(--accent-violet)',
  'var(--accent-amber)',
  'var(--accent-emerald)',
  'var(--accent-rose)',
  '#06b6d4',
  '#f97316',
] as const;

const OTHER_KEY = '__other__';
const OTHER_COLOR = 'var(--text-dim)';
const MAX_LEGEND_SERIES = SERIES_COLORS.length;

export type StackedChartMetric = 'tokens' | 'requests';

export interface UsageStackedBarChartProps {
  /** Zero-filled buckets, oldest first. */
  buckets: UsageBucketRow[];
  /** Window legend items sorted by total tokens desc (from `seriesBy`). */
  series?: UsageSeriesItem[];
  /** Width of each bucket in ms (used to format tick labels and tooltips). */
  bucketMs: number;
  /** Metric plotted on the Y axis: total tokens (in + out) or request count. */
  metric?: StackedChartMetric;
  /** Currently selected bucketStartMs (highlights that bar and dims others). */
  selectedBucketMs?: number | null;
  /** Fired when a bar is clicked (clicking the active bar toggles selection). */
  onSelectBucket?: (bucket: UsageBucketRow) => void;
  /** Chart SVG height in px. */
  height?: number;
  /** Whether to show the model legend strip above the bars. */
  showLegend?: boolean;
  /** Optional footer note; pass `null` to omit the footer line completely. */
  footerHint?: string | null;
  /** Optional empty-state overlay rendered when every bucket is zero. */
  emptyOverlay?: React.ReactNode;
  /** Optional display-name formatter so anonymous/unknown/egress localize consistently. */
  labelFor?: (id: string, name: string) => string;
  /** Currently active dimension filter id (highlights matching legend chip). */
  activeSeriesId?: string | null;
  /** Fired when a legend item is clicked (toggles filter on that dimension value). */
  onSelectSeriesItem?: (id: string) => void;
}

const bucketMetricValue = (b: UsageBucketRow, metric: StackedChartMetric): number =>
  metric === 'requests' ? b.requests : b.inputTokens + b.outputTokens;

const segmentMetricValue = (
  s: { requests: number; inputTokens: number; outputTokens: number },
  metric: StackedChartMetric,
): number => (metric === 'requests' ? s.requests : s.inputTokens + s.outputTokens);

/** Compute a clean human-readable ceiling and 4-5 grid ticks. */
function niceAxisScale(maxVal: number): { max: number; ticks: number[] } {
  if (maxVal <= 0) return { max: 1, ticks: [0] };
  const roughStep = maxVal / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / pow;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = niceNorm * pow;
  const top = Math.ceil(maxVal / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step * 0.001; v += step) {
    ticks.push(v);
    if (ticks.length > 8) break;
  }
  return { max: top, ticks };
}

function formatTickLabel(ms: number, bucketMs: number, spanMs: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  if (bucketMs >= 86_400_000) return `${mm}/${dd}`;
  if (spanMs > 36 * 3_600_000) return `${mm}/${dd} ${hh}:00`;
  return `${hh}:${min}`;
}

function formatRangeLabel(startMs: number, bucketMs: number): string {
  const s = new Date(startMs);
  const e = new Date(startMs + bucketMs);
  const y = s.getFullYear();
  const mm = String(s.getMonth() + 1).padStart(2, '0');
  const dd = String(s.getDate()).padStart(2, '0');
  if (bucketMs >= 86_400_000) {
    return `${y}-${mm}-${dd}`;
  }
  const sh = String(s.getHours()).padStart(2, '0');
  const sm = String(s.getMinutes()).padStart(2, '0');
  const eh = String(e.getHours()).padStart(2, '0');
  const em = String(e.getMinutes()).padStart(2, '0');
  return `${y}/${mm}/${dd} ${sh}:${sm} ~ ${eh}:${em}`;
}

/**
 * Responsive inline-SVG stacked bar chart for hourly/daily usage.
 * Measures its container width via ResizeObserver so coordinates map 1:1 to
 * CSS pixels — crisp typography, edge-to-edge fill, and zero letterboxing.
 */
export const UsageStackedBarChart: React.FC<UsageStackedBarChartProps> = ({
  buckets,
  series,
  bucketMs,
  metric = 'tokens',
  selectedBucketMs = null,
  onSelectBucket,
  height = 220,
  showLegend = true,
  footerHint,
  emptyOverlay,
  labelFor,
  activeSeriesId = null,
  onSelectSeriesItem,
}) => {
  const { t } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [containerW, setContainerW] = useState(640);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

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
  }, []);

  const { legend, colorById } = useMemo(() => {
    const items = (series ?? []).filter((s) => segmentMetricValue(s, metric) > 0);
    const top = items.slice(0, MAX_LEGEND_SERIES);
    const hasOther = items.length > MAX_LEGEND_SERIES;
    const map = new Map<string, string>();
    const out: { id: string; name: string; color: string }[] = top.map((s, idx) => {
      const color = SERIES_COLORS[idx % SERIES_COLORS.length];
      map.set(s.id, color);
      return { id: s.id, name: labelFor ? labelFor(s.id, s.name) : s.name, color };
    });
    if (hasOther) {
      map.set(OTHER_KEY, OTHER_COLOR);
      out.push({ id: OTHER_KEY, name: t('usage.chartOther'), color: OTHER_COLOR });
    }
    return { legend: out, colorById: map };
  }, [series, metric, t, labelFor]);

  const maxVal = useMemo(
    () => buckets.reduce((acc, b) => Math.max(acc, bucketMetricValue(b, metric)), 0),
    [buckets, metric],
  );
  const isEmpty = maxVal <= 0;
  const { max: axisMax, ticks } = useMemo(() => niceAxisScale(maxVal), [maxVal]);

  const spanMs = buckets.length > 1
    ? buckets[buckets.length - 1].bucketStartMs - buckets[0].bucketStartMs
    : bucketMs;

  // 1:1 CSS-pixel geometry so text stays razor-sharp and fills 100% width.
  const VB_W = containerW;
  const VB_H = height;
  const PAD_L = isEmpty ? 28 : 48;
  const PAD_R = 10;
  const PAD_T = 10;
  const PAD_B = 26;
  const PLOT_W = Math.max(120, VB_W - PAD_L - PAD_R);
  const PLOT_H = Math.max(40, VB_H - PAD_T - PAD_B);

  const n = buckets.length;
  const slotW = n > 0 ? PLOT_W / n : PLOT_W;
  const barW = Math.max(4, Math.min(28, slotW * 0.58));
  const maxLabels = Math.max(4, Math.floor(PLOT_W / 58));
  const labelEvery = n <= maxLabels ? 1 : Math.ceil(n / maxLabels);

  const hoveredBucket = hoveredIndex !== null ? buckets[hoveredIndex] : null;
  const hoveredLeftPct =
    hoveredIndex !== null && n > 0
      ? ((PAD_L + (hoveredIndex + 0.5) * slotW) / VB_W) * 100
      : 50;

  const tzLabel = formatTzLabel(new Date().getTimezoneOffset());

  return (
    <div className="usage-stacked-chart">
      {showLegend && legend.length > 0 && (
        <div className="usage-chart-legend" role="list" aria-label={t('usage.chartLegendAria')}>
          {legend.map((item) => {
            const clickable = Boolean(onSelectSeriesItem) && item.id !== OTHER_KEY;
            const isActive = activeSeriesId !== null && activeSeriesId === item.id;
            return clickable ? (
              <button
                key={item.id || 'anonymous'}
                type="button"
                role="listitem"
                aria-pressed={isActive}
                className={`usage-chart-legend-item usage-chart-legend-btn${isActive ? ' is-active' : ''}`}
                title={item.name}
                onClick={() => onSelectSeriesItem?.(item.id)}
              >
                <span className="usage-chart-swatch" style={{ background: item.color }} />
                <span className="usage-chart-legend-name">{item.name}</span>
              </button>
            ) : (
              <span key={item.id || 'anonymous'} className="usage-chart-legend-item" role="listitem" title={item.name}>
                <span className="usage-chart-swatch" style={{ background: item.color }} />
                <span className="usage-chart-legend-name">{item.name}</span>
              </span>
            );
          })}
        </div>
      )}

      <div
        ref={wrapRef}
        className="usage-chart-canvas-wrap"
        onMouseLeave={() => setHoveredIndex(null)}
      >
        <svg
          width="100%"
          height={VB_H}
          viewBox={`0 0 ${VB_W} ${VB_H}`}
          role="img"
          aria-label={t('usage.chartAria')}
          style={{ display: 'block', overflow: 'visible' }}
        >
          {/* Horizontal gridlines + Y-axis labels */}
          {isEmpty ? (
            <>
              {[0, 0.33, 0.66, 1].map((ratio) => {
                const y = PAD_T + PLOT_H - ratio * PLOT_H;
                return (
                  <line
                    key={ratio}
                    x1={PAD_L}
                    y1={y}
                    x2={VB_W - PAD_R}
                    y2={y}
                    stroke="var(--divider)"
                    strokeDasharray={ratio === 0 ? undefined : '3 3'}
                    strokeWidth={1}
                    opacity={ratio === 0 ? 1 : 0.7}
                  />
                );
              })}
              <text
                x={PAD_L - 8}
                y={PAD_T + PLOT_H + 3.5}
                textAnchor="end"
                fill="var(--text-dim)"
                fontSize={10.5}
                fontFamily={FONT_MONO}
              >
                0
              </text>
            </>
          ) : (
            ticks.map((tick) => {
              const y = PAD_T + PLOT_H - (tick / axisMax) * PLOT_H;
              return (
                <g key={tick}>
                  <line
                    x1={PAD_L}
                    y1={y}
                    x2={VB_W - PAD_R}
                    y2={y}
                    stroke="var(--divider)"
                    strokeDasharray={tick === 0 ? undefined : '3 3'}
                    strokeWidth={1}
                  />
                  <text
                    x={PAD_L - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--text-dim)"
                    fontSize={10.5}
                    fontFamily={FONT_MONO}
                  >
                    {formatCompactTokens(tick)}
                  </text>
                </g>
              );
            })
          )}

          {/* Stacked bars + interactive hit columns */}
          {buckets.map((bucket, idx) => {
            const total = bucketMetricValue(bucket, metric);
            const cx = PAD_L + (idx + 0.5) * slotW;
            const barX = cx - barW / 2;
            const isSelected = selectedBucketMs !== null && bucket.bucketStartMs === selectedBucketMs;
            const isDimmed = selectedBucketMs !== null && !isSelected;
            const isHovered = hoveredIndex === idx;

            // Group breakdown slices into legend slots + Other.
            const rawBreakdown = bucket.breakdown ?? [];
            const slices: { key: string; value: number; color: string }[] = [];
            if (rawBreakdown.length > 0 && colorById.size > 0) {
              let otherSum = 0;
              for (const seg of rawBreakdown) {
                const v = segmentMetricValue(seg, metric);
                if (v <= 0) continue;
                const color = colorById.get(seg.id);
                if (color) slices.push({ key: seg.id, value: v, color });
                else otherSum += v;
              }
              if (otherSum > 0) {
                slices.push({ key: OTHER_KEY, value: otherSum, color: OTHER_COLOR });
              }
            } else if (total > 0) {
              slices.push({ key: 'total', value: total, color: 'var(--accent-blue)' });
            }

            let yCursor = PAD_T + PLOT_H;
            const totalBarH = !isEmpty && total > 0 ? Math.max(2, (total / axisMax) * PLOT_H) : 0;

            return (
              <g
                key={bucket.bucketStartMs}
                className="usage-bar-col"
                style={{ cursor: onSelectBucket && !isEmpty ? 'pointer' : 'default' }}
                tabIndex={onSelectBucket && !isEmpty ? 0 : undefined}
                role={onSelectBucket ? 'button' : undefined}
                aria-pressed={onSelectBucket ? isSelected : undefined}
                aria-label={`${formatRangeLabel(bucket.bucketStartMs, bucketMs)}: ${total.toLocaleString()}`}
                onMouseEnter={() => { if (!isEmpty) setHoveredIndex(idx); }}
                onFocus={() => { if (!isEmpty) setHoveredIndex(idx); }}
                onBlur={() => setHoveredIndex((cur) => (cur === idx ? null : cur))}
                onClick={() => onSelectBucket?.(bucket)}
                onKeyDown={(e) => {
                  if (!onSelectBucket) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectBucket(bucket);
                  }
                }}
              >
                {/* Hover/selection column backdrop */}
                <rect
                  x={PAD_L + idx * slotW}
                  y={PAD_T}
                  width={slotW}
                  height={PLOT_H}
                  fill={
                    isSelected
                      ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                      : isHovered
                        ? 'var(--surface-hover)'
                        : 'transparent'
                  }
                  rx={3}
                />

                {/* Stacked segments (bottom to top) */}
                {slices.map((slice, sIdx) => {
                  const segH = Math.max(1, (slice.value / total) * totalBarH);
                  yCursor -= segH;
                  const isTop = sIdx === slices.length - 1;
                  return (
                    <rect
                      key={slice.key}
                      x={barX}
                      y={yCursor}
                      width={barW}
                      height={segH}
                      rx={isTop ? 2.5 : 0}
                      fill={slice.color}
                      opacity={isDimmed ? 0.35 : 1}
                    />
                  );
                })}

                {/* Selection ring around the chosen bar */}
                {isSelected && totalBarH > 0 && (
                  <rect
                    x={barX - 1.5}
                    y={PAD_T + PLOT_H - totalBarH - 1.5}
                    width={barW + 3}
                    height={totalBarH + 3}
                    rx={3.5}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={1.5}
                  />
                )}

                {/* X-axis tick label */}
                {(idx % labelEvery === 0 || (idx === n - 1 && n <= 8)) && (
                  <text
                    x={cx}
                    y={VB_H - 6}
                    textAnchor="middle"
                    fill={isSelected ? 'var(--accent)' : 'var(--text-dim)'}
                    fontWeight={isSelected ? 600 : 400}
                    fontSize={10.5}
                    fontFamily={FONT_MONO}
                  >
                    {formatTickLabel(bucket.bucketStartMs, bucketMs, spanMs)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {/* Empty-state overlay inside plot area */}
        {isEmpty && emptyOverlay && (
          <div className="usage-chart-empty-overlay">
            {emptyOverlay}
          </div>
        )}

        {/* Floating hover tooltip */}
        {!isEmpty && hoveredBucket && (
          <div
            className="usage-chart-tooltip"
            style={{
              left: `${Math.min(82, Math.max(18, hoveredLeftPct))}%`,
            }}
            role="status"
          >
            <div className="usage-chart-tooltip-title">
              {formatRangeLabel(hoveredBucket.bucketStartMs, bucketMs)}
            </div>
            <div className="usage-chart-tooltip-stats">
              <span>{t('usage.chartTotalTokens')}: <strong>{(hoveredBucket.inputTokens + hoveredBucket.outputTokens).toLocaleString()}</strong></span>
              <span>{t('usage.thRequests')}: <strong>{hoveredBucket.requests.toLocaleString()}</strong></span>
              {hoveredBucket.inputTokens > 0 && (
                <span>
                  {t('sessions.thTokensCached')}: <strong>{hoveredBucket.cachedTokens.toLocaleString()}</strong>
                  {' '}({((hoveredBucket.cachedTokens / hoveredBucket.inputTokens) * 100).toFixed(1)}%)
                </span>
              )}
            </div>
            {hoveredBucket.breakdown && hoveredBucket.breakdown.length > 0 && (
              <div className="usage-chart-tooltip-list">
                {hoveredBucket.breakdown.slice(0, 5).map((seg) => {
                  const val = segmentMetricValue(seg, metric);
                  if (val <= 0) return null;
                  const color = colorById.get(seg.id) ?? OTHER_COLOR;
                  return (
                    <div key={seg.id || 'anonymous'} className="usage-chart-tooltip-row">
                      <span className="usage-chart-swatch" style={{ background: color }} />
                      <span className="usage-chart-tooltip-name">{labelFor ? labelFor(seg.id, seg.name) : seg.name}</span>
                      <span className="usage-chart-tooltip-val">{formatCompactTokens(val)}</span>
                    </div>
                  );
                })}
                {hoveredBucket.breakdown.length > 5 && (
                  <div className="usage-chart-tooltip-more">
                    +{hoveredBucket.breakdown.length - 5} {t('usage.chartMoreSeries')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {footerHint !== null && (
        <div className="usage-chart-footer">
          {footerHint ?? t('usage.chartFooterHint', { tz: tzLabel })}
        </div>
      )}
    </div>
  );
};
