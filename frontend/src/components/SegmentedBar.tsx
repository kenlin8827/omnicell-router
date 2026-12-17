import React from 'react';

export type Segment = {
  /** Segment key — also the i18n/legend lookup. */
  key: string;
  /** Display name (localized by the caller). */
  label: string;
  /** Absolute value this segment contributes. Zero draws nothing. */
  value: number;
  /** Fill color (CSS var or hex) — the project's semantic accent tokens. */
  color: string;
};

export type SegmentedBarProps = {
  segments: Segment[];
  /** Bar thickness; the thin figure is 8px (4px in dense rows). */
  height?: number;
  /** Corner radius; thin figures are fully rounded. */
  radius?: number;
  /** Native tooltip per segment: `${label}: ${share}%`. Built by the caller. */
  titleFor?: (segment: Segment, sharePct: number) => string;
  style?: React.CSSProperties;
};

/**
 * Thin segmented bar — ONE whole split into parts, read at a glance beside
 * figures the caller prints (the bar itself carries no text, per the thin
 * figure spec: the text beside it does that job). Segments are separated by a
 * 2px surface gap (the spacer that does the separating — never a stroke), a
 * part at zero draws nothing, and the caller renders the legend so each row's
 * swatch doubles as its key.
 *
 * An inline-SVG build (no chart library): one rect per segment laid on a
 * fixed 0..1000 viewBox scaled to the rendered width, so rounding artifacts
 * never leave sub-pixel gaps between segments.
 */
export const SegmentedBar: React.FC<SegmentedBarProps> = ({
  segments,
  height = 8,
  radius = 4,
  titleFor,
  style,
}) => {
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const drawn = segments.filter(s => s.value > 0 && total > 0);
  if (drawn.length === 0) {
    return <div style={{ height, ...style }} aria-hidden="true" />;
  }

  // Lay out in viewBox units (0..1000), converting each segment's span to px
  // at render time minus the 2px surface gap so neighbors stay distinct.
  const SCALE = 1000;
  const GAP_PX = 2;
  let acc = 0;
  const laid = drawn.map(s => {
    const start = acc;
    acc += (s.value / total) * SCALE;
    return { ...s, startPct: (start / SCALE) * 100, widthPct: ((acc - start) / SCALE) * 100 };
  });

  return (
    <div
      style={{
        height,
        borderRadius: radius,
        overflow: 'hidden',
        /* The container rounds the OUTER ends (thin-figure look) while the
           inner segments stay square and rely on the 2px surface gap. */
        ...style,
      }}
    >
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${SCALE} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={drawn.map(s => `${s.label} ${(s.value / total * 100).toFixed(1)}%`).join(', ')}
        style={{ display: 'block' }}
      >
        {laid.map(s => {
          const sharePct = (s.value / total) * 100;
          // The gap eats into the DRAWN span: each non-edge segment yields
          // GAP_PX total (half on each side), so neighbors stay distinct
          // without any stroke.
          const yieldLeft = s !== laid[0];
          const yieldRight = s !== laid[laid.length - 1];
          const x = (s.startPct / 100) * SCALE + (yieldLeft ? GAP_PX / 2 : 0);
          const w = Math.max(
            1,
            (s.widthPct / 100) * SCALE - (yieldLeft ? GAP_PX / 2 : 0) - (yieldRight ? GAP_PX / 2 : 0),
          );
          return (
            <rect key={s.key} x={x} y={0} width={w} height={height} fill={s.color}>
              {titleFor && <title>{titleFor(s, sharePct)}</title>}
            </rect>
          );
        })}
      </svg>
    </div>
  );
};
