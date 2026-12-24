import React, { useId } from 'react';

export type SparklineProps = {
  /**
   * The series values, oldest first. The layout is fixed (viewBox space), so
   * any length renders; the stat tile feeds it one point per time bucket.
   */
  values: number[];
  /** Rendered width in px (viewBox units map 1:1). */
  width?: number;
  /** Rendered height in px. */
  height?: number;
  /**
   * Stroke color. Per the stat-tile contract the line sits in a de-emphasis
   * hue; the CURRENT period's endpoint dot wears the accent. Pass the accent
   * here and gray for `dotColor` to invert (line accent, plain end).
   */
  color?: string;
  /** End-dot color; defaults to `color`. A 2px surface ring keeps it legible. */
  dotColor?: string;
  /** Surface color behind the ring (CSS var string, e.g. 'var(--card-bg)'). */
  surfaceColor?: string;
  /** Render a soft vertical gradient fill under the line. */
  fill?: boolean;
  /** Render smooth cubic segments clamped to the data range (no overshoot). */
  smooth?: boolean;
  /** Stroke thickness in px. */
  strokeWidth?: number;
  /** Accessible summary when the tile's own label doesn't carry the series. */
  ariaLabel?: string;
};

/** Build a smooth path without vertical overshoot (Fritsch-Carlson style clamping). */
function buildSmoothPath(pts: { x: number; y: number }[], minY: number, maxY: number): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M${pts[0].x.toFixed(2)},${pts[0].y.toFixed(2)}`;
  const clamp = (v: number) => Math.max(minY, Math.min(maxY, v));
  const parts = [`M${pts[0].x.toFixed(2)},${pts[0].y.toFixed(2)}`];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clamp(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clamp(p2.y - (p3.y - p1.y) / 6);
    parts.push(
      `C${cp1x.toFixed(2)},${cp1y.toFixed(2)} ${cp2x.toFixed(2)},${cp2y.toFixed(2)} ${p2.x.toFixed(2)},${p2.y.toFixed(2)}`,
    );
  }
  return parts.join(' ');
}

/**
 * Inline-SVG trend line for stat tiles — no chart library, one <path> plus an
 * end dot (and optional gradient area wash). Fixed viewBox scaled to the
 * rendered box, so the line reflows cleanly with the card.
 */
export const Sparkline: React.FC<SparklineProps> = ({
  values,
  width = 120,
  height = 32,
  color = 'var(--text-dim)',
  dotColor,
  surfaceColor = 'var(--card-bg)',
  fill = false,
  smooth = false,
  strokeWidth = 2,
  ariaLabel,
}) => {
  const gradId = useId();
  const n = values.length;
  const stroke = dotColor ?? color;
  if (n === 0) {
    return <svg width={width} height={height} aria-hidden="true" role="img" />;
  }

  // Flat series still draw a calm baseline rather than collapsing to an edge.
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  const padTop = 6;
  const padBottom = 6;
  const isAllZero = max === 0 && min === 0;
  const yFor = (v: number) => {
    if (span === 0) return isAllZero ? height - padBottom : height / 2;
    return height - padBottom - ((v - min) / span) * (height - padTop - padBottom);
  };

  // n points spread across [r, w-r]; single point centers.
  const r = 6;
  const xFor = (i: number) => (n === 1 ? width / 2 : r + (i / (n - 1)) * (width - r * 2));

  const pts = values.map((v, i) => ({ x: xFor(i), y: yFor(v) }));
  const linePath = smooth
    ? buildSmoothPath(pts, padTop, height - padBottom)
    : pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');

  const first = pts[0];
  const last = pts[pts.length - 1];
  const baseY = height - 1;
  const areaPath = `${linePath} L${last.x.toFixed(2)},${baseY.toFixed(2)} L${first.x.toFixed(2)},${baseY.toFixed(2)} Z`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={ariaLabel}
      aria-hidden={ariaLabel === undefined ? true : undefined}
      style={{ display: 'block', flexShrink: 0, overflow: 'visible' }}
    >
      {fill && !isAllZero && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity={0.24} />
            <stop offset="100%" stopColor={stroke} stopOpacity={0} />
          </linearGradient>
        </defs>
      )}
      {fill && !isAllZero && (
        <path d={areaPath} fill={`url(#${gradId})`} stroke="none" />
      )}
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={isAllZero ? 0.35 : 1}
        strokeDasharray={isAllZero ? '3 3' : undefined}
      />
      {/* End marker: subtle halo + filled dot with surface ring so it stays
          legible where it overlaps the line. */}
      {!isAllZero && (
        <circle
          cx={last.x}
          cy={last.y}
          r={6.5}
          fill={stroke}
          fillOpacity={0.18}
        />
      )}
      <circle
        cx={last.x}
        cy={last.y}
        r={3.5}
        fill={stroke}
        fillOpacity={isAllZero ? 0.45 : 1}
        stroke={surfaceColor}
        strokeWidth={1.75}
      />
    </svg>
  );
};
