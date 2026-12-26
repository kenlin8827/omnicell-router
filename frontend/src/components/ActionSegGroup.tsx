import React from 'react';
import { SegGroup } from './SegGroup';

/**
 * One framed control for "pick a route/mode, then run the action that dials
 * it": the segments come first, the action button sits at the right edge, and
 * a hairline divider separates them inside ONE border.
 *
 * The reading order is selector-then-commit — the same left-to-right flow as
 * a form field followed by its submit button — so the pick and the action it
 * governs read as one compound control rather than a mode switch next to an
 * unrelated button. Use it when choosing a segment does nothing on its own and
 * only changes what the adjacent action does (a download route, a probe route,
 * a smart-select strategy); a switch whose pick applies immediately (a saved
 * setting, a view filter) stays a standalone `SegGroup`.
 *
 * `size` selects the whole control's tier: the outer height matches
 * `.btn-<size>` and `SegGroup size`, and the route group NEVER draws its own
 * frame — the outer element owns border, radius and clipping. Labels are
 * caller-supplied i18n strings.
 */
export const ActionSegGroup: React.FC<{
  /** Accessible name for the whole compound control. */
  ariaLabel: string;
  size?: 'sm' | 'md';
  /** Current segment value. */
  value: string;
  onChange: (v: string) => void;
  /** One entry per segment; rendered as the leading zone. */
  options: React.ComponentProps<typeof SegGroup>['options'];
  /** Action verb — the control's rightmost, commit zone. */
  actionLabel: string;
  actionIcon: React.ReactNode;
  onAction: () => void;
  actionDisabled?: boolean;
  actionTitle?: string;
  /** Outer style overrides; `flexShrink: 0` is the default so a
   *  space-between header never squashes the segments. */
  style?: React.CSSProperties;
}> = ({
  ariaLabel, size = 'sm', value, onChange, options, actionLabel, actionIcon,
  onAction, actionDisabled, actionTitle, style,
}) => (
  <div
    role="group"
    aria-label={ariaLabel}
    style={{
      display: 'inline-flex',
      alignItems: 'stretch',
      height: size === 'md' ? 'var(--control-h-md)' : 'var(--control-h-sm)',
      flexShrink: 0,
      border: '1px solid var(--card-border)',
      borderRadius: 'var(--shell-control-radius)',
      background: 'var(--btn-bg)',
      overflow: 'hidden',
      ...style,
    }}
  >
    <SegGroup
      size={size}
      embedded="none"
      value={value}
      onChange={onChange}
      options={options}
    />
    <span aria-hidden style={{ width: 1, background: 'var(--card-border)', flexShrink: 0 }} />
    <button
      type="button"
      className={size === 'md' ? 'btn' : 'btn btn-sm'}
      disabled={actionDisabled}
      title={actionTitle}
      onClick={onAction}
      style={{
        height: '100%',
        minHeight: 0,
        border: 'none',
        borderRadius: 0,
        background: 'transparent',
        padding: size === 'md'
          ? '0 calc(14px * var(--font-scale))'
          : '0 calc(11px * var(--font-scale))',
      }}
    >
      {actionIcon}
      <span>{actionLabel}</span>
    </button>
  </div>
);
