import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, CornerDownLeft, Search, X, type LucideIcon } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';

export interface CommandItem {
  to: string;
  label: string;
  group: string;
  icon: LucideIcon;
}

interface CommandPaletteProps {
  open: boolean;
  items: CommandItem[];
  /** Route paths in MRU order; ranks the list while the query is empty. */
  recent?: string[];
  onClose: () => void;
  onSelect: (to: string) => void;
}

/** Keyboard-first navigation across the complete console route catalogue. */
export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, items, recent, onClose, onSelect }) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) {
      // An empty query opens on the pages actually used last, then the registry
      // order. This list is the only navigation surface that is not contextual,
      // so recency ranks here rather than in the sidebar.
      const ranked = (recent ?? [])
        .map((to) => items.find((item) => item.to === to))
        .filter((item): item is CommandItem => Boolean(item));
      const seen = new Set(ranked.map((item) => item.to));
      return [...ranked, ...items.filter((item) => !seen.has(item.to))];
    }
    return items.filter((item) =>
      `${item.label} ${item.group} ${item.to}`.toLocaleLowerCase().includes(q)
    );
  }, [items, query, recent]);

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    setQuery('');
    setActive(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      previousFocus.current?.focus();
    };
  }, [open]);

  useEffect(() => setActive(0), [query]);

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector(`[data-command-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  if (!open) return null;

  const choose = (to: string) => {
    onSelect(to);
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((value) => (filtered.length ? (value + 1) % filtered.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((value) => (filtered.length ? (value - 1 + filtered.length) % filtered.length : 0));
    } else if (event.key === 'Enter' && filtered[active]) {
      event.preventDefault();
      choose(filtered[active].to);
    } else if (event.key === 'Tab') {
      const focusable = Array.from(
        rootRef.current?.querySelectorAll<HTMLElement>('input, button:not([tabindex="-1"])') ?? []
      ).filter((element) => !element.hasAttribute('disabled'));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  return createPortal(
    <div className="command-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div
        ref={rootRef}
        className="command-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('nav.searchPlaceholder')}
        onKeyDown={onKeyDown}
      >
        <div className="command-input-row">
          <Search size={ICON_SIZE['xl']} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('nav.searchPlaceholder')}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-results"
            aria-autocomplete="list"
            aria-activedescendant={filtered[active] ? `command-option-${active}` : undefined}
          />
          <kbd>Ctrl K</kbd>
          <button type="button" className="app-icon-button" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>
            <X size={ICON_SIZE['md']} />
          </button>
        </div>
        <div id="command-results" className="command-results" role="listbox">
          {filtered.map((item, index) => {
            const Icon = item.icon;
            return (
              <button
                id={`command-option-${index}`}
                data-command-index={index}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                className="command-option"
                key={item.to}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(item.to)}
              >
                <span className="command-option-icon"><Icon size={ICON_SIZE['md']} /></span>
                <span className="command-option-copy">
                  <strong>{item.label}</strong>
                  <small>{item.group}</small>
                </span>
                {index === active ? <CornerDownLeft size={ICON_SIZE['sm']} /> : <ArrowUpRight size={ICON_SIZE['sm']} />}
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="command-empty">
              <Search size={ICON_SIZE['2xl']} />
              <span>{t('common.noResults')}</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
