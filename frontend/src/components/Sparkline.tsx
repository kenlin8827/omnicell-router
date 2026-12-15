import React from 'react';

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
  /** Accessible summary when the tile's own label doesn't carry the series. */
  ariaLabel?: string;
};

/**
 * Inline-SVG trend line for stat tiles — no chart library, one <path> plus an
 * end dot. Fixed viewBox scaled to the rendered box, so the line reflows with
 * the card. Specs follow the dataviz method: 2px round-capped line, >= 8px
 * end marker with a 2px surface ring, no gridlines, no axis — a tile's trend
 * is a shape, not a chart to read values off (the tile's value + sub carry
 * the numbers).
 */
export const Sparkline: React.FC<SparklineProps> = ({
  values,
  width = 120,
  height = 32,
  color = 'var(--text-dim)',
  dotColor,
  surfaceColor = 'var(--card-bg)',
  ariaLabel,
}) => {
  const n = values.length;
  const stroke = dotColor ?? color;
  if (n === 0) {
    return <svg width={width} height={height} aria-hidden="true" role="img" />;
  }

  // Flat series still draw a mid-height line rather than collapsing to the
  // top or bottom edge.
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  const padY = 3; // room for the 2px stroke + end-dot radius inside the box
  const yFor = (v: number) =>
    span === 0 ? height / 2 : height - padY - ((v - min) / span) * (height - padY * 2);

  // n points spread across [r, w-r]; single point centers.
  const r = 4; // end-marker radius — also the x-inset on both ends
  const xFor = (i: number) => (n === 1 ? width / 2 : r + (i / (n - 1)) * (width - r * 2));

  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(2)},${yFor(v).toFixed(2)}`).join(' ');
  const lastX = xFor(n - 1);
  const lastY = yFor(values[n - 1]);

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={ariaLabel}
      aria-hidden={ariaLabel === undefined ? true : undefined}
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path
        d={d}
        fill="none"
        stroke={color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* End marker: filled dot + 2px surface ring so it stays legible where
          it overlaps the line (the ring is part of the mark, not a border). */}
      <circle
        cx={lastX}
        cy={lastY}
        r={4}
        fill={stroke}
        stroke={surfaceColor}
        strokeWidth={2}
      />
    </svg>
  );
};
