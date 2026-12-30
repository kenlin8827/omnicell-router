import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { Chip } from './Chip';
import {
  DROPDOWN_PANEL_MAX_HEIGHT,
  DROPDOWN_PANEL_MIN_WIDTH,
  DROPDOWN_PANEL_Z,
  dropdownBadgeStyle,
  dropdownOptionStyle,
  dropdownSurfaceStyle,
  positionDropdown,
  type DropdownPosition,
} from './dropdown';
import { ICON_SIZE } from '../lib/icon-size';
export interface ComboboxOption {
  value: string;
  label: string;
  /**
   * Dim second line under `label` (e.g. a model's id under its display name).
   * A row is two lines ONLY for options that set it — an option without a
   * secondary fact keeps the one-line height, so a list never mixes row
   * heights at random.
   */
  sublabel?: string;
  /**
   * What the closed trigger shows INSTEAD of `label` (the panel still shows
   * `label` + `sublabel`). For pickers whose value is written into a client
   * config the id is the contract, so the trigger must keep it visible even
   * though the list reads name-first.
   */
  triggerLabel?: string;
  /** Right-aligned auxiliary text (e.g. model count, "not connected" marker). */
  meta?: string;
  /**
   * Hover-bubble text for a fact the row does NOT already show inline (e.g. a
   * model's id under its name). Combobox never bubbles a restatement: the
   * trigger and each row emit `data-tip` only when the text differs from what
   * is visible there, and `meta` rides the bubble only when the panel hides
   * it inline (`hoverMetaOnly`).
   */
  tip?: string;
  /** Tiny outline chip at the far right, after `meta` — the row's kind tag
   *  (e.g. model-ref kind). Pair with `badgeColor`. */
  badge?: string;
  /** CSS color for the `badge` chip (text + derived border); defaults to dim text. */
  badgeColor?: string;
  /**
   * Hover bubble for the `badge` chip itself (placed beside it). The chip is a
   * short status ("UNAVAILABLE") and the row tip explains the row, not the
   * verdict — the badge is where the WHY belongs.
   */
  badgeTip?: string;
  /** Leading color dot (e.g. theme preview swatch) — rendered in trigger and panel. */
  swatch?: string;
  /** Leading glyph (brand mark, host icon) — rendered in trigger and panel, before the label. */
  icon?: React.ReactNode;
  /** Shown but not selectable (a capability this build does not offer). */
  disabled?: boolean;
}

/** 10px color dot for `swatch` options — a real preview beats an emoji label. */
const SwatchDot: React.FC<{ color: string }> = ({ color }) => (
  <span
    aria-hidden
    style={{
      width: 10,
      height: 10,
      borderRadius: '50%',
      background: color,
      border: '1px solid rgba(128,128,128,0.35)',
      flexShrink: 0,
    }}
  />
);

const ellipsisStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * Meta that adds nothing beside the badge chip: empty, or the same text as the
 * badge. The row hides it inline, and — since the badge already states it — no
 * hover bubble repeats it either. Provider owners (`codex-cli`, `local`) stay
 * visible even when they prefix the id.
 */
export function metaCrowdsOption(o: Pick<ComboboxOption, 'meta' | 'badge'>): boolean {
  const m = (o.meta ?? '').trim().toLowerCase();
  if (!m) return true;
  return !!o.badge && o.badge.trim().toLowerCase() === m;
}

/** Trimmed, case-insensitive equality: same text states the same fact. */
function sameTipText(a: string | undefined, b: string | undefined): boolean {
  const x = (a ?? '').trim().toLowerCase();
  const y = (b ?? '').trim().toLowerCase();
  return x !== '' && x === y;
}

/** Below this panel width, prefer meta over the trailing badge chip. */
const DENSE_PANEL_WIDTH = 340;

export type ComboboxBaseProps = {
  options: ComboboxOption[];
  placeholder?: string;
  ariaLabel?: string;
  style?: React.CSSProperties;
  /** Show a clear (×) affordance when a non-empty value is selected; clearing calls onChange(''). */
  clearable?: boolean;
  /**
   * Minimum panel width — use for long labels (e.g. model ids) so options are
   * readable even when the trigger is narrow; clamped to the viewport.
   */
  panelMinWidth?: number;
  /** Override the option font for labels that are not technical identifiers. */
  optionFontFamily?: React.CSSProperties['fontFamily'];
  /**
   * Always render the filter input, even when options.length ≤ FILTER_THRESHOLD.
   * Use sparingly — for pickers where the user expects to search regardless of
   * the option count (e.g. Quick Connect key picker).
   */
  forceFilter?: boolean;
  /** Non-interactive trigger (e.g. a slot owned by another control). */
  disabled?: boolean;
  /** Validation error state — red border on the trigger, cleared by the caller. */
  invalid?: boolean;
  /** Outward handle to the trigger button — form validation scrolls to and
   *  focuses the refused field (ref into a `<button>`, not into the component). */
  triggerRef?: (el: HTMLButtonElement | null) => void;
  /**
   * Chrome level. `default` = the bordered field look (`.input`). `ghost` = no border/background
   * until hover or focus — for dense toolbars and the console header, where a row of bordered
   * boxes would read as a form instead of "current value, click to change".
   */
  variant?: 'default' | 'ghost';
  /**
   * Suppress the meta text in the trigger button. The panel still shows meta
   * inline on options (unless `hoverMetaOnly`).
   */
  hideMetaInTrigger?: boolean;
  /**
   * Never render `meta` inline — not in the trigger, not in the panel rows.
   * Meta still drives the per-option hover bubble (`data-tip`). For long
   * sentence descriptions that would truncate into noise (e.g. the
   * ingress-proxy ingress rows); short tags like member counts should stay
   * inline and NOT set this.
   */
  hoverMetaOnly?: boolean;
  /**
   * Multi-select only: drop the "selected only" filter toggle. Use when every
   * selected row is guaranteed to stay in the list (e.g. a picker that keeps
   * chosen values visible), so the filter can only add chrome.
   */
  hideSelectedOnly?: boolean;
};

/**
 * Single-select (default): value is one option value, picking closes the panel.
 * Multi-select (`multiple`): value is the selected array, picking TOGGLES the
 * option and the panel stays open; the trigger renders selected labels as
 * removable chips (and `clearable` × empties the whole selection).
 */
export type ComboboxProps = ComboboxBaseProps &
  (
    | { multiple?: false; value: string; onChange: (value: string) => void }
    | { multiple: true; value: string[]; onChange: (value: string[]) => void }
  );

/**
 * Filterable select (ARIA combobox pattern) — the app-wide dropdown: the native
 * <select> popup cannot be themed (it ignores the custom themes), so ALL selects
 * render through this component for visual consistency.
 * The filter input only appears when it earns its place: options > FILTER_THRESHOLD.
 * A CLOSED list: the trigger is a button and a value outside `options` cannot be
 * typed here — free text that suggestions only help with is `SuggestInput`.
 *
 * Implementation notes (project-specific pitfalls):
 * - Panel is rendered via createPortal(document.body): `.card` has
 *   `backdrop-filter: blur(16px)`, which makes it the containing block for
 *   fixed descendants — a non-portal panel inside a card/dialog would be
 *   positioned relative to the card instead of the viewport.
 * - Panel z-index comes from the shared dropdown chrome (between nested sub-dialogs
 *   at 210 and the global confirm dialog at 300 in the project z-index scale).
 */
/** Show the filter input only above this many options. */
const FILTER_THRESHOLD = 8;

export const Combobox: React.FC<ComboboxProps> = (props) => {
  const { options, placeholder, style, clearable, panelMinWidth, optionFontFamily, forceFilter, multiple, disabled, variant, hideMetaInTrigger, hideSelectedOnly, hoverMetaOnly, invalid, triggerRef: externalTriggerRef } = props;
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [pos, setPos] = useState<DropdownPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Dual ref binding: internal keyboard/focus logic + optional outward handle.
  const setTriggerRef = (el: HTMLButtonElement | null) => {
    (triggerRef as React.MutableRefObject<HTMLButtonElement | null>).current = el;
    externalTriggerRef?.(el);
  };
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  // Normalized selected set — single-select wraps its scalar into a 0/1-array.
  const values: string[] = multiple
    ? (props.value as string[])
    : (props.value as string)
      ? [props.value as string]
      : [];
  const activeSingleValue = multiple ? '' : (props.value as string);
  const selected = multiple ? undefined : options.find((o) => o.value === activeSingleValue);
  const showFilter = forceFilter || options.length > FILTER_THRESHOLD;

  const emitValues = (next: string[]) => {
    if (multiple) (props as { multiple: true; onChange: (v: string[]) => void }).onChange(next);
    else (props as { multiple?: false; onChange: (v: string) => void }).onChange(next[0] ?? '');
  };

  const filtered = useMemo(() => {
    const base = multiple && selectedOnly ? options.filter((o) => values.includes(o.value)) : options;
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q) ||
        (o.sublabel || '').toLowerCase().includes(q) ||
        (o.meta || '').toLowerCase().includes(q)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, query, multiple, selectedOnly, values]);

  const visible = filtered;

  const position = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    setPos(positionDropdown(el, panelMinWidth ?? DROPDOWN_PANEL_MIN_WIDTH, DROPDOWN_PANEL_MAX_HEIGHT));
  }, [panelMinWidth]);

  const openPanel = useCallback(() => {
    position();
    setQuery('');
    setSelectedOnly(false);
    setActive(Math.max(0, options.findIndex((o) => o.value === activeSingleValue)));
    setOpen(true);
  }, [position, options, activeSingleValue]);

  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  const pick = (o: ComboboxOption) => {
    if (o.disabled) return;
    if (multiple) {
      // Multi-select: toggle in place, panel STAYS open for batch picking.
      const next = values.includes(o.value)
        ? values.filter((v) => v !== o.value)
        : [...values, o.value];
      emitValues(next);
      return;
    }
    emitValues([o.value]);
    close();
  };

  // Select-all covers the rows currently on screen: a search query or the
  // "selected only" toggle narrows it to that visible subset and leaves
  // selections hidden by the current filter untouched. Disabled rows are
  // never selected.
  const selectableVisible = visible.filter((o) => !o.disabled);
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every((o) => values.includes(o.value));
  const toggleVisibleAll = () => {
    if (selectableVisible.length === 0) return;
    if (allVisibleSelected) {
      const drop = new Set(selectableVisible.map((o) => o.value));
      emitValues(values.filter((v) => !drop.has(v)));
    } else {
      const next = [...values];
      for (const o of selectableVisible) {
        if (!next.includes(o.value)) next.push(o.value);
      }
      emitValues(next);
    }
    setActive(0);
  };

  /** Move `active` by `delta`, skipping rows that cannot be picked. */
  const stepActive = (delta: number): void => {
    if (!visible.length) return;
    let next = active;
    for (let tries = 0; tries < visible.length; tries += 1) {
      next = (next + delta + visible.length) % visible.length;
      if (!visible[next].disabled) {
        setActive(next);
        return;
      }
    }
  };

  // Focus the filter input when the panel opens.
  useEffect(() => {
    if (open) filterRef.current?.focus();
  }, [open]);

  // Selection emptied while "selected only" is on → snap back to the full list.
  useEffect(() => {
    if (values.length === 0) setSelectedOnly(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.length]);

  // Keep the panel anchored to the trigger while it is open.
  useEffect(() => {
    if (!open) return;
    const onMove = () => position();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, position]);

  // Close on pointerdown outside trigger + panel.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  // Keep the active option visible in the scrolling list.
  useEffect(() => {
    const el = listRef.current?.children[active] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const onTriggerKeyDown = (e: React.KeyboardEvent) => {
    // Clear shortcut — trigger-only, so Backspace in the filter input never wipes the selection.
    if (clearable && values.length > 0 && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault();
      e.stopPropagation();
      emitValues([]);
      return;
    }
    onPanelKeyDown(e);
  };

  const onPanelKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      // Filter hidden → trigger keeps focus: open on arrow keys (Enter/Space natively click).
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        openPanel();
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      stepActive(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      stepActive(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (visible[active]) pick(visible[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  // No native `title` on the trigger — on Windows it pops over the open list.
  // Closed trigger gets the app tip ONLY for a fact its visible text does not
  // carry: an explicit `tip` (one-line rows: the id under a name), or the label
  // when the trigger renders a different `triggerLabel` (config-bound rows: the
  // name under an id trigger). A plain select does not bubble its own value —
  // hovering every dropdown must not pop a tooltip that restates it.
  const triggerText = selected ? (selected.triggerLabel ?? selected.label) : undefined;
  const triggerTip = !open && !multiple && selected
    ? [selected.tip, selected.label].find((c): c is string => !!c && !sameTipText(c, triggerText))
    : undefined;
  return (
    <>
      <button
        type="button"
        ref={setTriggerRef}
        className={`${variant === 'ghost' ? 'input input-ghost' : 'input'}${invalid ? ' is-invalid' : ''}`}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-invalid={invalid || undefined}
        aria-label={props.ariaLabel ?? (multiple && values.length > 0 ? t('combobox.selectedCount', { n: values.length }) : undefined)}
        // While the panel is open the trigger bubbles nothing: the closed-state
        // tip is stale once the list is up, and an ancestor `[data-tip]` would
        // otherwise pop over the panel (TooltipProvider takes the closest
        // `[data-tip]` match; the empty attribute makes that match yield no
        // anchor instead of climbing to the wrapper above).
        data-tip={open ? '' : triggerTip}
        disabled={disabled}
        onClick={() => { if (disabled) return; (open ? close() : openPanel()); }}
        onKeyDown={onTriggerKeyDown}
        style={{
          ...style,
          display: 'flex',
          alignItems: multiple && values.length > 0 ? 'flex-start' : 'center',
          gap: 8,
          cursor: disabled ? 'not-allowed' : 'pointer',
          textAlign: 'left',
          opacity: disabled ? 0.5 : 1,
          height: 'auto',
        }}
      >
        {selected?.swatch && <SwatchDot color={selected.swatch} />}
        {selected?.icon}
        {multiple ? (
          values.length > 0 ? (
            <span className="combobox-tags">
              {values.map((v) => {
                const opt = options.find((o) => o.value === v);
                // A config-bound option tags its ID, same rule as the trigger.
                const label = opt ? (opt.triggerLabel ?? opt.label) : v;
                return (
                  <span key={v} className="combobox-tag">
                    <span className="combobox-tag-label">{label}</span>
                    {/* span (not button): interactive content must not nest inside <button>. */}
                    <span
                      role="button"
                      tabIndex={-1}
                      aria-label={t('common.clear')}
                      title={t('common.clear')}
                      onClick={(e) => {
                        e.stopPropagation();
                        emitValues(values.filter((x) => x !== v));
                      }}
                      className="combobox-tag-remove"
                    >
                      <X size={ICON_SIZE['xs']} />
                    </span>
                  </span>
                );
              })}
            </span>
          ) : (
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color: 'var(--text-dim)',
              }}
            >
              {placeholder ?? ''}
            </span>
          )
        ) : (
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: selected ? 'var(--text-main)' : 'var(--text-dim)',
            }}
          >
            {selected ? (selected.triggerLabel ?? selected.label) : (placeholder ?? '')}
          </span>
        )}
        {!hideMetaInTrigger && selected?.meta && (
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0 }}>{selected.meta}</span>
        )}
        {clearable && values.length > 0 ? (
          // span (not button): interactive content must not nest inside <button>.
          <span
            role="button"
            tabIndex={-1}
            aria-label={t('common.clear')}
            title={t('common.clear')}
            onClick={(e) => {
              e.stopPropagation();
              emitValues([]);
            }}
            style={{ flexShrink: 0, display: 'flex', alignItems: 'center', cursor: 'pointer', color: 'var(--text-dim)', marginTop: multiple ? 2 : 0 }}
          >
            <X size={ICON_SIZE['sm']} />
          </span>
        ) : (
          <ChevronDown
            size={ICON_SIZE['sm']}
            style={{
              flexShrink: 0,
              color: 'var(--text-dim)',
              transform: open ? 'rotate(180deg)' : undefined,
              transition: 'transform 0.15s ease',
              marginTop: multiple && values.length > 0 ? 2 : 0,
            }}
          />
        )}
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            data-combobox-panel=""
            onKeyDown={onPanelKeyDown}
            style={{
              ...dropdownSurfaceStyle,
              position: 'fixed',
              left: pos.left,
              width: pos.width,
              top: pos.top,
              bottom: pos.bottom,
              zIndex: DROPDOWN_PANEL_Z,
              display: 'flex',
              flexDirection: 'column',
              maxHeight: DROPDOWN_PANEL_MAX_HEIGHT,
            }}
          >
            {(showFilter || multiple) && (
              // One toolbar row: the filter field takes the remaining width so
              // the controls span the panel without a dead gap; the "selected
              // only" pill sits against it and the explicit close × (multi-select
              // only — the panel stays open across toggles) ends the row.
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 8px', marginBottom: 6, flexShrink: 0, minWidth: 0 }}>
                {showFilter && (
                  <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 0 }}>
                    <Search
                      size={ICON_SIZE['xs']}
                      style={{
                        position: 'absolute',
                        left: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: 'var(--text-dim)',
                        pointerEvents: 'none',
                      }}
                    />
                    <input
                      ref={filterRef}
                      className="input"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setActive(0);
                      }}
                      style={{ fontSize: 'var(--text-sm)', height: 30, minHeight: 30, padding: '4px 10px', paddingLeft: 28 }}
                    />
                  </div>
                )}
                {multiple && !hideSelectedOnly && values.length > 0 && (
                  <Chip
                    size="lg"
                    label={t('combobox.showSelectedOnly')}
                    pressed={selectedOnly}
                    onToggle={() => {
                      setSelectedOnly((s) => !s);
                      setActive(0);
                    }}
                  />
                )}
                {multiple && selectableVisible.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ flexShrink: 0 }}
                    onClick={toggleVisibleAll}
                  >
                    {allVisibleSelected ? t('combobox.deselectAll') : t('combobox.selectAll')}
                  </button>
                )}
                {multiple && (
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    onClick={() => close()}
                    aria-label={t('combobox.close')}
                    title={t('combobox.close')}
                    style={{ marginLeft: 'auto', color: 'var(--text-muted)' }}
                  >
                    <X size={ICON_SIZE['sm']} />
                  </button>
                )}
              </div>
            )}
            <div ref={listRef} role="listbox" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {visible.map((o, i) => {
                const isActive = i === active;
                const isSelected = values.includes(o.value);
                const dense = (pos?.width ?? 999) < DENSE_PANEL_WIDTH;
                // Provider meta stays; on a dense panel the kind/wire chip yields
                // first so `codex-cli` / `local` remain readable beside long ids.
                const showMeta = !hoverMetaOnly && !!o.meta && !metaCrowdsOption(o);
                const showBadge = !!o.badge && !(dense && showMeta);
                const badgeEl = showBadge ? (
                  <span
                    data-tip={o.badgeTip}
                    data-tip-side={o.badgeTip ? 'right' : undefined}
                    style={dropdownBadgeStyle(o.badgeColor)}
                  >
                    {o.badge}
                  </span>
                ) : null;
                const checkEl = isSelected ? <Check size={ICON_SIZE['xs']} color="var(--accent)" style={{ flexShrink: 0, alignSelf: 'center' }} /> : null;
                // modelOption keeps ONE line (name or id, handle on the hover
                // tip) so a mixed list does not jump between one- and two-line
                // row heights — except config-bound rows, where the id is the
                // contract and must be readable at pick time: modelOption sets
                // NO tip, which selects this branch. A tooltip that restates
                // the row is noise, so the data-tip below never falls back to
                // a sublabel the row already shows inline.
                const showSublabel = !!o.sublabel && o.tip !== o.sublabel;
                // Hover bubble ONLY for a fact the row does not already show
                // inline: an explicit `tip`, a badge's own `badgeTip`, or meta
                // the panel hides for `hoverMetaOnly`. Visible text (label,
                // shown sublabel/meta/badge) is never bubbled back at the
                // pointer — plain rows and inline meta get no bubble by default.
                const visibleTexts = [
                  o.label,
                  showSublabel ? o.sublabel : undefined,
                  showMeta ? o.meta : undefined,
                  showBadge ? o.badge : undefined,
                ];
                const rowTip = [o.tip, showBadge ? o.badgeTip : undefined, showMeta ? undefined : o.meta]
                  .find((c): c is string => !!c && !visibleTexts.some((v) => sameTipText(c, v)));
                return (
                  <div
                    key={o.value || `idx-${i}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={o.disabled === true}
                    data-tip={rowTip}
                    data-tip-side={rowTip ? (hoverMetaOnly || (!showMeta && !!o.meta) ? 'right' : undefined) : undefined}
                    onMouseEnter={() => { if (!o.disabled) setActive(i); }}
                    onClick={() => pick(o)}
                    style={{
                      ...dropdownOptionStyle,
                      fontFamily: optionFontFamily ?? dropdownOptionStyle.fontFamily,
                      alignItems: showSublabel ? 'flex-start' : 'center',
                      background: isActive && !o.disabled ? 'var(--accent-bg)' : 'transparent',
                      opacity: o.disabled ? 0.55 : 1,
                      cursor: o.disabled ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {o.swatch && <SwatchDot color={o.swatch} />}
                    {o.icon}
                    {showSublabel ? (
                      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <span style={{ ...ellipsisStyle }}>{o.label}</span>
                        <span
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            minWidth: 0,
                            fontSize: 'var(--text-2xs)',
                            lineHeight: 'var(--leading-14)',
                            color: 'var(--text-dim)',
                          }}
                        >
                          <span style={{ flex: 1, minWidth: 0, ...ellipsisStyle }}>{o.sublabel}</span>
                          {showMeta && <span style={{ flexShrink: 1, minWidth: 0, maxWidth: '40%', ...ellipsisStyle }}>{o.meta}</span>}
                        </span>
                      </span>
                    ) : (
                      <span style={{ flex: 1, minWidth: 0, ...ellipsisStyle }}>{o.label}</span>
                    )}
                    {/* The kind/status chip leads, the owner trails: "RUNNING
                        local" reads as the row's state before its provider,
                        and the provider stays pinned to the row's right edge.
                        ONE chip per row, on the row's vertical middle — inside
                        the sublabel line it sat low and read as a second,
                        phantom row. Its own hover tip carries the WHY. */}
                    {badgeEl}
                    {showMeta && !showSublabel && (
                      <span
                        style={{
                          fontSize: 'var(--text-xs)',
                          color: 'var(--text-dim)',
                          flexShrink: 1,
                          minWidth: 0,
                          maxWidth: 160,
                          ...ellipsisStyle,
                        }}
                      >
                        {o.meta}
                      </span>
                    )}
                    {checkEl}
                  </div>
                );
              })}
              {visible.length === 0 && (
                <div style={{ padding: '10px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', textAlign: 'center' }}>
                  {t('common.noResults')}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
