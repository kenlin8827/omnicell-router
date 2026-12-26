import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import {
  DROPDOWN_PANEL_Z,
  dropdownBadgeStyle,
  dropdownOptionStyle,
  dropdownSurfaceStyle,
  positionDropdown,
  type DropdownPosition,
} from './dropdown';
import { ICON_SIZE } from '../lib/icon-size';

/** Suggestion lists are short (a scan captures literals, not a catalogue) — keep the panel compact. */
const PANEL_MAX_HEIGHT = 240;

const ellipsisStyle: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

/**
 * One suggestion. A bare string is the value and its own text; an object adds a
 * display label above the value and an optional status chip (e.g. a "preset"
 * mark on a row the plugin ships ready-made rather than one the client reported).
 */
export type SuggestSuggestion = {
  value: string;
  /** Shown above the value: a two-line row. Omit it for a one-line row. */
  label?: string;
  /** Tiny status chip at the row's right edge. Pair with `badgeTip`. */
  badge?: string;
  /** Hover bubble for the chip — the chip is a short mark; the row is where the WHY lives. */
  badgeTip?: string;
};

export type SuggestInputProps = {
  value: string;
  onChange: (value: string) => void;
  /** Hint values, never a closed enum: the input always accepts text outside this list. */
  suggestions: readonly (string | SuggestSuggestion)[];
  placeholder?: string;
  title?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  disabled?: boolean;
  /** Panel width floor in px: the panel never shrinks below it, even for a narrow input. */
  panelMinWidth?: number;
  style?: React.CSSProperties;
  'aria-label'?: string;
};

/**
 * A string suggestion is its own value. Whether a label is worth a second line
 * is the CALLER's call (it knows its ids) — this only shapes the input.
 */
function toSuggestion(suggestion: string | SuggestSuggestion): SuggestSuggestion {
  return typeof suggestion === 'string' ? { value: suggestion } : suggestion;
}

/**
 * Editable combobox: the input IS the value (free text), and `suggestions` open a themed
 * dropdown of what a scan recognized. A native <datalist> renders an unthemed OS popup, so
 * this reuses the Combobox panel chrome (shared via `dropdown.ts`) while keeping typing direct.
 */
export const SuggestInput: React.FC<SuggestInputProps> = ({
  value,
  onChange,
  suggestions,
  placeholder,
  title,
  inputMode,
  disabled,
  panelMinWidth,
  style,
  ...rest
}) => {
  const [open, setOpen] = useState(false);
  /** null = show every suggestion (opened by click/arrow); a string = the typed query filters. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<DropdownPosition | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** Set when the panel opens: the first render must show the HEAD of the list,
   *  not jump to the active row (see the scroll effect below). */
  const justOpened = useRef(false);
  const listId = useId();

  const items = useMemo(() => suggestions.map(toSuggestion), [suggestions]);
  const filtered = useMemo(() => {
    const q = (query ?? '').trim().toLowerCase();
    if (!q) return items;
    return items.filter((s) => s.value.toLowerCase().includes(q) || (s.label ?? '').toLowerCase().includes(q));
  }, [items, query]);
  const panelVisible = open && filtered.length > 0;

  const position = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    setPos(positionDropdown(el, panelMinWidth, PANEL_MAX_HEIGHT));
  }, [panelMinWidth]);

  const openPanel = useCallback(() => {
    // Silence IS the empty state: a panel that opens to say "no
    // matches" is noise, not affordance. The field's placeholder and
    // (in the mapping editor) the catalog-empty line below carry the
    // explanation, and the picker self-fills once the catalog lands.
    if (items.length === 0) return;
    position();
    setQuery(null);
    setActive(Math.max(0, items.findIndex((s) => s.value === value)));
    justOpened.current = true;
    setOpen(true);
  }, [position, items, value]);

  const pick = (s: string) => {
    onChange(s);
    setQuery(null);
    setOpen(false);
    inputRef.current?.focus();
  };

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

  // Close on pointerdown outside the input and the panel.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || inputRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  // Keep the active option visible in the scrolling list. On the OPEN render
  // we deliberately stay at the top: the current value can sit at the very end
  // of a long list (e.g. shipped presets appended after hundreds of observed
  // client ids), and scrolling it into view would hide the entire catalogue
  // the operator just opened the panel to pick from.
  useEffect(() => {
    if (!open) return;
    if (justOpened.current) {
      justOpened.current = false;
      if (listRef.current) listRef.current.scrollTop = 0;
      return;
    }
    const el = listRef.current?.children[active] as HTMLElement | undefined;
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (filtered.length === 0) return;
      e.preventDefault();
      if (!open) {
        openPanel();
        return;
      }
      setActive((i) =>
        e.key === 'ArrowDown' ? (i + 1) % filtered.length : (i - 1 + filtered.length) % filtered.length
      );
      return;
    }
    if (e.key === 'Enter') {
      if (!panelVisible || !filtered[active]) return;
      e.preventDefault();
      pick(filtered[active]!.value);
      return;
    }
    if (e.key === 'Escape' && open) {
      // Close the panel without letting a surrounding dialog consume the same Escape.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  return (
    <>
      <input
        {...rest}
        ref={inputRef}
        className="input"
        type="text"
        autoComplete="off"
        role="combobox"
        aria-expanded={panelVisible}
        aria-controls={panelVisible ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={panelVisible && filtered[active] !== undefined ? `${listId}-${active}` : undefined}
        value={value}
        title={title}
        placeholder={placeholder}
        inputMode={inputMode}
        disabled={disabled}
        style={style}
        onChange={(e) => {
          onChange(e.target.value);
          setQuery(e.target.value);
          setActive(0);
          if (!open) {
            position();
            setOpen(items.length > 0);
          }
        }}
        onClick={() => {
          if (!open) openPanel();
        }}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && (panelRef.current?.contains(next) || inputRef.current?.contains(next))) return;
          setOpen(false);
        }}
      />

      {panelVisible &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            data-suggest-panel=""
            // Keep focus in the input so the click lands before any blur-driven close.
            onMouseDown={(e) => e.preventDefault()}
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
              maxHeight: PANEL_MAX_HEIGHT,
            }}
          >
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}
            >
              {filtered.map((s, i) => {
                const selected = s.value === value;
                return (
                  <div
                    // Index key: a filtered view is stateless per row, and two
                    // suggestions may legitimately carry one value.
                    key={i}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(s.value)}
                    style={{
                      ...dropdownOptionStyle,
                      // A labelled row is two lines (label over value), top-aligned.
                      alignItems: s.label ? 'flex-start' : 'center',
                      background: i === active ? 'var(--accent-bg)' : 'transparent',
                    }}
                  >
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                      {s.label && <span style={ellipsisStyle}>{s.label}</span>}
                      <span
                        style={{
                          ...ellipsisStyle,
                          fontSize: s.label ? 'var(--text-2xs)' : undefined,
                          lineHeight: s.label ? 'var(--leading-14)' : undefined,
                          color: s.label ? 'var(--text-dim)' : undefined,
                        }}
                      >
                        {s.value}
                      </span>
                    </span>
                    {s.badge && (
                      <span data-tip={s.badgeTip} data-tip-side={s.badgeTip ? 'right' : undefined} style={dropdownBadgeStyle()}>
                        {s.badge}
                      </span>
                    )}
                    {selected && <Check size={ICON_SIZE['xs']} color="var(--accent)" style={{ flexShrink: 0, alignSelf: 'center' }} />}
                  </div>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
