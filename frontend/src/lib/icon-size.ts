/**
 * Shared Lucide icon scale. Every value resolves to a CSS custom property from
 * `styles/typography.css`, whose size derives from `--font-scale`; the console
 * font-size preference can therefore scale text and icons together without a
 * second setting or per-call-site edits.
 *
 * Pick a tier here instead of passing a raw pixel number to a Lucide icon. A
 * pixel number is appropriate only for non-typographic artwork whose box is
 * driven by an external size prop (brand/engine/provider logos, charts).
 *
 * Tiers pair with the control-height tiers in `styles/shell.css`:
 * - `2xs`  10px — micro metadata glyphs inside dense chips/badges
 * - `xs`   12px — compact row actions (`.btn-sm`) and inline icons
 * - `sm`   14px — standard controls (`.btn`, inputs, toolbars, menus)
 * - `md`   16px — icon-only dialog controls and KPI/feature affordances
 * - `lg`   18px — navigation rows and section headings
 * - `xl`   20px — larger feature marks and empty-state glyphs
 * - `2xl`  24px — prominent marks
 * - `3xl`  28px — large empty-state illustrations
 */
export const ICON_SIZE = {
  '2xs': 'var(--icon-2xs, 10px)',
  xs: 'var(--icon-xs, 12px)',
  sm: 'var(--icon-sm, 14px)',
  md: 'var(--icon-md, 16px)',
  lg: 'var(--icon-lg, 18px)',
  xl: 'var(--icon-xl, 20px)',
  '2xl': 'var(--icon-2xl, 24px)',
  '3xl': 'var(--icon-3xl, 28px)',
} as const;

export type IconSizeTier = keyof typeof ICON_SIZE;

/**
 * Scaled CSS length for non-tier artwork whose layout box is computed in pixels
 * (brand/engine/provider logo plates, optical-size marks, charts). Keeps those
 * drawings aligned with the text when `--font-scale` changes while preserving
 * their numeric props for composition. Typography and Lucide glyphs use the
 * tokens above instead.
 */
export const scaledPx = (px: number): string => `calc(${px}px * var(--font-scale, 1))`;
