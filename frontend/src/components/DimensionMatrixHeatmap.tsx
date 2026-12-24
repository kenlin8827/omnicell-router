import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { UsageBucketRow, UsageSeriesItem } from '../lib/api';
import { formatCompactTokens } from '../lib/format';
import { FONT_MONO } from '../lib/fonts';
import { useI18n } from '../i18n/I18nContext';
import type { StackedChartMetric } from './UsageStackedBarChart';

export interface DimensionMatrixHeatmapProps {
  /** Zero-filled buckets across the active window, oldest first. */
  buckets: UsageBucketRow[];
  /** Sorted series items for the current dimension. */
  series: UsageSeriesItem[];
  /** Bucket width in ms (hourly or daily). */
  bucketMs: number;
  /** Metric controlling cell intensity: tokens (in + out) or requests. */
  metric?: StackedChartMetric;
  /** Optional display-name formatter so anonymous/unknown/egress localize consistently. */
  labelFor?: (id: string, name: string) => string;
  /** Currently selected bucketStartMs, if any. */
  selectedBucketMs?: number | null;
  /** Currently filtered dimension id, if any. */
  activeItemId?: string | null;
  /** Fired when a cell is clicked (passes bucket and optional dimension item id). */
  onSelectCell?: (bucket: UsageBucketRow, itemId: string) => void;
  /** Fired when a row label is clicked (toggles dimension filter). */
  onSelectItem?: (itemId: string) => void;
  /** Maximum number of dimension rows shown in the matrix. */
  maxRows?: number;
}

const MAX_DEFAULT_ROWS = 8;

function intensityLevel(val: number, peak: number): 0 | 1 | 2 | 3 | 4 {
  if (val <= 0 || peak <= 0) return 0;
  const ratio = Math.sqrt(val / peak);
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.78) return 3;
  return 4;
}

function formatColTick(ms: number, bucketMs: number, spanMs: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  if (bucketMs >= 86_400_000) return `${mm}/${dd}`;
  if (spanMs > 36 * 3_600_000) return `${mm}/${dd}`;
  return `${hh}:00`;
}

function formatSlotRange(startMs: number, bucketMs: number): string {
  const s = new Date(startMs);
  const y = s.getFullYear();
  const mm = String(s.getMonth() + 1).padStart(2, '0');
  const dd = String(s.getDate()).padStart(2, '0');
  if (bucketMs >= 86_400_000) return `${y}-${mm}-${dd}`;
  const e = new Date(startMs + bucketMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${y}/${mm}/${dd} ${pad(s.getHours())}:${pad(s.getMinutes())} ~ ${pad(e.getHours())}:${pad(e.getMinutes())}`;
}

/**
 * Dimension x Time matrix heatmap: rows are the top items of the active
 * dimension (model, provider, client, key, tier, effort, wire, egress) and
 * columns are the active window's hourly or daily buckets. Lets operators
 * compare activity hot spots across items at a glance and click to drill down.
 */
export const DimensionMatrixHeatmap: React.FC<DimensionMatrixHeatmapProps> = ({
  buckets,
  series,
  bucketMs,
  metric = 'tokens',
  labelFor,
  selectedBucketMs = null,
  activeItemId = null,
  onSelectCell,
  onSelectItem,
  maxRows = MAX_DEFAULT_ROWS,
}) => {
  const { t } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [containerW, setContainerW] = useState(440);
  const [hovered, setHovered] = useState<{
    rowLabel: string;
    bucket: UsageBucketRow;
    colIdx: number;
    tokens: number;
    requests: number;
    cachedTokens: number;
    inputTokens: number;
  } | null>(null);

  const rows = useMemo(() => {
    const active = series.filter((s) =>
      metric === 'requests' ? s.requests > 0 : s.inputTokens + s.outputTokens > 0,
    );
    return active.slice(0, maxRows).map((s) => ({
      id: s.id,
      label: labelFor ? labelFor(s.id, s.name) : s.name,
      total: metric === 'requests' ? s.requests : s.inputTokens + s.outputTokens,
    }));
  }, [series, metric, maxRows, labelFor]);

  // The wrap element only mounts once there are rows to draw, so re-run the
  // measurement when that branch first appears.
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
  }, [rows.length]);

  // Pre-index bucket breakdowns by `${rowId}` -> stats for O(1) cell lookup.
  const { cellLookup, peakCell, activeCells } = useMemo(() => {
    const rowSet = new Set(rows.map((r) => r.id));
    const lookup = new Map<
      string,
      { value: number; tokens: number; requests: number; inputTokens: number; cachedTokens: number }
    >();
    let peak = 0;
    let nonZero = 0;
    buckets.forEach((b, cIdx) => {
      for (const seg of b.breakdown ?? []) {
        if (!rowSet.has(seg.id)) continue;
        const tokens = seg.inputTokens + seg.outputTokens;
        const val = metric === 'requests' ? seg.requests : tokens;
        if (val > 0) {
          nonZero++;
          if (val > peak) peak = val;
        }
        lookup.set(`${seg.id}::${cIdx}`, {
          value: val,
          tokens,
          requests: seg.requests,
          inputTokens: seg.inputTokens,
          cachedTokens: seg.cachedTokens,
        });
      }
    });
    return { cellLookup: lookup, peakCell: peak, activeCells: nonZero };
  }, [rows, buckets, metric]);

  const numCols = Math.max(1, buckets.length);
  const LABEL_W = Math.min(132, Math.max(88, Math.floor(containerW * 0.28)));
  const HEADER_H = 18;
  const GAP = 3;
  const availW = Math.max(120, containerW - LABEL_W);
  const cellW = Math.max(9, Math.floor((availW - (numCols - 1) * GAP) / numCols));
  const cellH = Math.max(18, Math.min(24, rows.length <= 5 ? 24 : 18));
  const stepX = cellW + GAP;
  const stepY = cellH + GAP;
  const svgW = LABEL_W + numCols * stepX - GAP;
  const svgH = HEADER_H + Math.max(1, rows.length) * stepY - GAP;

  const spanMs =
    buckets.length > 1 ? buckets[buckets.length - 1].bucketStartMs - buckets[0].bucketStartMs : bucketMs;
  const maxColLabels = Math.max(3, Math.floor((numCols * stepX) / 48));
  const colLabelEvery = numCols <= maxColLabels ? 1 : Math.ceil(numCols / maxColLabels);

  if (rows.length === 0) {
    return (
      <div className="usage-matrix-empty">
        <span>{t('usage.matrixEmpty')}</span>
      </div>
    );
  }

  return (
    <div className="usage-matrix-wrap">
      <div
        ref={wrapRef}
        className="usage-heatmap-grid-wrap"
        onMouseLeave={() => setHovered(null)}
      >
        <div className="usage-heatmap-scroll">
          <svg
            width={svgW}
            height={svgH}
            viewBox={`0 0 ${svgW} ${svgH}`}
            role="img"
            aria-label={t('usage.matrixAria')}
            style={{ display: 'block' }}
          >
            {/* Column time labels */}
            {buckets.map((b, cIdx) => {
              if (cIdx % colLabelEvery !== 0) return null;
              const isSelectedCol = selectedBucketMs !== null && b.bucketStartMs === selectedBucketMs;
              return (
                <text
                  key={b.bucketStartMs}
                  x={LABEL_W + cIdx * stepX + cellW / 2}
                  y={12}
                  textAnchor="middle"
                  fill={isSelectedCol ? 'var(--accent)' : 'var(--text-dim)'}
                  fontWeight={isSelectedCol ? 600 : 400}
                  fontSize={9.5}
                  fontFamily={FONT_MONO}
                >
                  {formatColTick(b.bucketStartMs, bucketMs, spanMs)}
                </text>
              );
            })}

            {/* Rows: dimension item label + time-slot cells */}
            {rows.map((row, rIdx) => {
              const y = HEADER_H + rIdx * stepY;
              const isActiveRow = activeItemId !== null && activeItemId === row.id;
              const clippedLabel =
                row.label.length > 16 ? `${row.label.slice(0, 15)}…` : row.label;
              return (
                <g key={row.id || 'anonymous'}>
                  <text
                    x={0}
                    y={y + cellH - 3.5}
                    fill={isActiveRow ? 'var(--accent)' : 'var(--text-muted)'}
                    fontWeight={isActiveRow ? 600 : 400}
                    fontSize={10.5}
                    style={{ cursor: onSelectItem ? 'pointer' : 'default' }}
                    onClick={() => onSelectItem?.(row.id)}
                  >
                    <title>{`${row.label} (${formatCompactTokens(row.total)})`}</title>
                    {clippedLabel}
                  </text>

                  {buckets.map((bucket, cIdx) => {
                    const stats = cellLookup.get(`${row.id}::${cIdx}`);
                    const val = stats?.value ?? 0;
                    const level = intensityLevel(val, peakCell);
                    const isSelectedCol =
                      selectedBucketMs !== null && bucket.bucketStartMs === selectedBucketMs;
                    const x = LABEL_W + cIdx * stepX;
                    return (
                      <rect
                        key={`${row.id}-${bucket.bucketStartMs}`}
                        x={x}
                        y={y}
                        width={cellW}
                        height={cellH}
                        rx={3}
                        className={`usage-heat-cell usage-heat-l${level}${isSelectedCol ? ' is-selected' : ''}`}
                        style={{ cursor: onSelectCell ? 'pointer' : 'default' }}
                        tabIndex={onSelectCell ? 0 : undefined}
                        role={onSelectCell ? 'button' : undefined}
                        aria-pressed={onSelectCell ? isSelectedCol : undefined}
                        aria-label={`${row.label} · ${formatSlotRange(bucket.bucketStartMs, bucketMs)}: ${val.toLocaleString()}`}
                        onMouseEnter={() =>
                          setHovered({
                            rowLabel: row.label,
                            bucket,
                            colIdx: cIdx,
                            tokens: stats?.tokens ?? 0,
                            requests: stats?.requests ?? 0,
                            inputTokens: stats?.inputTokens ?? 0,
                            cachedTokens: stats?.cachedTokens ?? 0,
                          })
                        }
                        onFocus={() =>
                          setHovered({
                            rowLabel: row.label,
                            bucket,
                            colIdx: cIdx,
                            tokens: stats?.tokens ?? 0,
                            requests: stats?.requests ?? 0,
                            inputTokens: stats?.inputTokens ?? 0,
                            cachedTokens: stats?.cachedTokens ?? 0,
                          })
                        }
                        onBlur={() => setHovered(null)}
                        onClick={() => onSelectCell?.(bucket, row.id)}
                        onKeyDown={(e) => {
                          if (!onSelectCell) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectCell(bucket, row.id);
                          }
                        }}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </div>

        {hovered && (() => {
          // Continuous horizontal alignment: left-aligned at 0%, centered at
          // 50%, right-aligned at 100% — zero jump points and never overflows.
          const pct = Math.min(100, Math.max(0, ((LABEL_W + (hovered.colIdx + 0.5) * stepX) / Math.max(1, svgW)) * 100));
          return (
          <div
            className="usage-chart-tooltip usage-heatmap-tooltip"
            style={{
              left: `${pct}%`,
              transform: `translate(${-pct}%, -100%)`,
            }}
            role="status"
          >
            <div className="usage-chart-tooltip-title">{hovered.rowLabel}</div>
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginBottom: 4, fontFamily: FONT_MONO }}>
              {formatSlotRange(hovered.bucket.bucketStartMs, bucketMs)}
            </div>
            <div className="usage-chart-tooltip-stats">
              <span>{t('usage.chartTotalTokens')}: <strong>{hovered.tokens.toLocaleString()}</strong></span>
              <span>{t('usage.thRequests')}: <strong>{hovered.requests.toLocaleString()}</strong></span>
              {hovered.inputTokens > 0 && (
                <span>
                  {t('sessions.thTokensCached')}: <strong>{hovered.cachedTokens.toLocaleString()}</strong>
                  {' '}({((hovered.cachedTokens / hovered.inputTokens) * 100).toFixed(1)}%)
                </span>
              )}
            </div>
          </div>
          );
        })()}
      </div>

      <div className="usage-heatmap-legend">
        <span>{t('usage.heatmapLess')}</span>
        {([0, 1, 2, 3, 4] as const).map((lv) => (
          <span key={lv} className={`usage-heat-swatch usage-heat-l${lv}`} />
        ))}
        <span>{t('usage.heatmapMore')}</span>
      </div>

      <div className="usage-heatmap-summary">
        <div className="usage-heatmap-stat">
          <div className="usage-heatmap-stat-val">{series.length.toLocaleString()}</div>
          <div className="usage-heatmap-stat-label">{t('usage.matrixActiveItems')}</div>
        </div>
        <div className="usage-heatmap-stat">
          <div className="usage-heatmap-stat-val" title={peakCell.toLocaleString()}>
            {formatCompactTokens(peakCell)}
          </div>
          <div className="usage-heatmap-stat-label">{t('usage.matrixPeakSlot')}</div>
        </div>
        <div className="usage-heatmap-stat">
          <div className="usage-heatmap-stat-val">{activeCells.toLocaleString()}</div>
          <div className="usage-heatmap-stat-label">{t('usage.matrixHotCells')}</div>
        </div>
      </div>
    </div>
  );
};
