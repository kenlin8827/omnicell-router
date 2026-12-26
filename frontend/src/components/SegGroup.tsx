import React from 'react';

/**
 * Joined segmented switch (single-select): one bordered container, shared
 * dividers. Used for view-mode switches and short mutually exclusive filters.
 * `aria-pressed` per button keeps the group keyboard-reachable; labels are
 * always caller-supplied i18n strings.
 *
 * `size`: three control-height tiers, measured on the OUTER frame (button
 * min-height + the group's 1px top/bottom border): 'sm' (30px, `--text-xs`)
 * matches `.btn-sm`, 'md' (36px, the default, `--text-sm`) matches `.input` /
 * Combobox so a switch beside a field reads as its peer, and 'lg' (40px,
 * `--text-md`) is a page-level primary mode switch.
 *
 * `embedded`: the group is one ZONE of a larger frame — a mode switch
 * sitting on ONE SIDE of the field it governs ('start' before the field,
 * 'end' after it), or one of ADJACENT zones ('none': no divider of its own;
 * the neighbouring zone draws the shared divider). The outer frame already
 * draws the outer border, radius and the focus ring, so the group drops its
 * own chrome and keeps only the divider on the side that faces the
 * neighbouring control — two visible frames inside one frame read as two
 * controls.
 */
/** Per-size metrics. `minHeight` floors the SEGMENT FILL (the group frame adds
 *  its 2px border): 28 → a 30px frame matching `.btn-sm`, 34 → a 36px frame
 *  matching `.input`, 38 → a 40px page-level switch. A pin, not padding alone,
 *  keeps the height the same across font stacks (padding-only heights drifted
 *  27→30px, so an md switch read half a step shorter than every field beside
 *  it). `minWidth` floors short labels (Rules / Direct, Request / Hex):
 *  equal-height padding alone lets a two-character option collapse into a
 *  cramped chip next to its neighbours, so every segment keeps a comfortable
 *  hit target instead. */
const SIZES = {
  sm: { pad: '4px 10px', font: 'var(--text-xs)', radius: 6, minWidth: 44, minHeight: 28 },
  md: { pad: '6px 13px', font: 'var(--text-sm)', radius: 8, minWidth: 64, minHeight: 34 },
  lg: { pad: '8px 16px', font: 'var(--text-md)', radius: 10, minWidth: 80, minHeight: 38 },
} as const;

export const SegGroup: React.FC<{
  value: string;
  onChange: (v: string) => void;
  /** `icon` renders before the label; omit `label` for an icon-only switch (the title becomes the
   *  accessible name). `count` renders a trailing pill after the label (tabular digits, tinted
   *  from the segment's own text color) — the quantity affordance for a filtered segment, never a
   *  second text block. `disabled` greys the segment out (e.g. a ctx step above the
   *  planner's ceiling) — the option stays visible but cannot be picked. */
  options: { value: string; label?: string; count?: React.ReactNode; title?: string; icon?: React.ReactNode; disabled?: boolean }[];
  size?: 'sm' | 'md' | 'lg';
  embedded?: 'start' | 'end' | 'none';
  /** Fixed control height (px or CSS length). Only for a row where the NEIGHBOURS are pinned to the
   *  same number (`HarnessPage`'s header band sets it on its `.btn-sm`s too). To merely share a row
   *  with `.btn`/`.input`, put `alignItems: 'stretch'` on the row instead and leave this unset: all
   *  standard-tier controls sit on the shared 36px height, and stretch absorbs any later change in
   *  that height — a lone pin used to leave the switch 2.6px short of the padding-derived buttons
   *  beside it. */
  height?: number | string;
  /** Overrides the size's own minimum width per option button — use it to widen the hit targets
   *  of very short labels (Request / Hex) beyond the `sm`/`md`/`lg` floor. */
  optionMinWidth?: number;
  /** Let the group AUTO-WRAP when the column is too narrow for one row (long
   *  labels, many options). Each segment then carries its own border with a
   *  -1px overlap, so segments still read JOINED inside a wrapped row instead
   *  of falling apart into floating chips. Implies a block-level group. */
  wrap?: boolean;
}> = ({ value, onChange, options, size = 'md', embedded, height, optionMinWidth, wrap }) => {
  const m = SIZES[size];
  return (
  <div
    role="group"
    style={{
      display: wrap ? 'flex' : 'inline-flex',
      alignItems: 'stretch',
      ...(wrap ? { flexWrap: 'wrap' as const, gap: 6 } : {}),
      /* Hug the segments even when the parent is a column flex box (a `.sub-card`
       * field stack): a stretched group paints a dead full-width track beside the
       * switch, which reads as an empty input rather than a mode selector. A
       * wrapping group claims the row instead — it needs the width to know
       * WHERE to break. */
      width: wrap ? '100%' : 'fit-content',
      /* Wrapped rows paint their own per-segment borders; the container frame
       * (and its clipping) would double-draw them. */
      overflow: wrap ? undefined : 'hidden',
      ...(embedded
        ? {
            border: 'none',
            borderRight: embedded === 'start' ? '1px solid var(--divider)' : 'none',
            borderLeft: embedded === 'end' ? '1px solid var(--divider)' : 'none',
            borderRadius: 0,
            background: 'transparent',
          }
        : wrap
          ? { background: 'transparent' }
          : {
              border: '1px solid var(--divider)',
              borderRadius: m.radius,
              background: 'var(--btn-bg)',
            }),
      ...(height ? { height } : {}),
    }}
  >
    {options.map((o, i) => {
      const active = value === o.value;
      return (
        <button
          key={o.value || 'all'}
          type="button"
          aria-pressed={active}
          /* The current pick never disables itself: greying it out would trap
           * the operator with no way back to another segment. */
          disabled={o.disabled && !active}
          /* A disabled segment is exactly where the reason lives: the tip is
           * the only channel a disabled button has, so it is NEVER dropped. */
          title={o.title}
          aria-label={o.label ? undefined : (o.title ?? o.value)}
          onClick={() => onChange(o.value)}
          style={{
            padding: height ? `0 ${m.pad.split(' ')[1]}` : m.pad,
            /* An explicit `height` IS the row's pinned size (HarnessPage,
               SessionsFilterBar); the tier floor must not override it. */
            minHeight: height ? undefined : m.minHeight,
            /* The label's own strut must match the neighbouring buttons/inputs'
               leading (16px, not the inherited `normal` 1.6 = 20.8px): with a
               taller strut the text area centers but the glyph ink sits ~2px
               low inside the segment, which reads as not vertically centered. */
            lineHeight: 'var(--leading-16)',
            boxSizing: 'border-box',
            /* A wrapped segment carries its own 2px border (the container draws
             * none), and `border-box` would subtract it from the `minHeight`
             * floor — so the floor is lowered by the border to keep the outer
             * height on the tier (28 → 30, 34 → 36), the same frame the joined
             * group draws. */
            ...(wrap ? { minHeight: height ? undefined : m.minHeight + 2 } : {}),
            fontSize: m.font,
            justifyContent: 'center',
            /* The floor applies to labelled options only: an icon-only switch has no
             * text to pad out, and a 64px icon chip reads as a broken empty button. */
            minWidth: optionMinWidth ?? (o.label ? m.minWidth : undefined),
            display: 'inline-flex',
            alignItems: 'center',
            height: height ?? undefined,
            gap: 6,
            /* Wrapped rows: the container draws no frame, so each segment
             * borders itself; the group's 6px gap keeps them apart as a chip
             * row that wraps cleanly. The unselected fill is the chip bg —
             * a transparent segment over the page reads as borderless, the
             * 9%-alpha divider alone is invisible on both themes. */
            border: wrap ? '1px solid var(--divider)' : 'none',
            ...(wrap ? { borderRadius: m.radius, background: active ? 'var(--btn-primary-bg)' : 'var(--chip-bg)' }
              : { borderRight: i < options.length - 1 ? '1px solid var(--divider)' : 'none', background: active ? 'var(--btn-primary-bg)' : 'transparent' }),
            color: active ? 'var(--btn-primary-text)' : 'var(--text-main)',
            cursor: o.disabled ? 'not-allowed' : 'pointer',
            opacity: o.disabled ? 0.4 : 1,
            whiteSpace: 'nowrap',
          }}
        >
          {o.icon}
          {o.label}
          {o.count != null && o.count !== '' && <span className="chip-count">{o.count}</span>}
        </button>
      );
    })}
  </div>
  );
};
