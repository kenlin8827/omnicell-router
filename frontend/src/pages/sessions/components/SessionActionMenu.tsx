import React, { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';
import { DROPDOWN_PANEL_Z, dropdownSurfaceStyle } from '../../../components/dropdown';

export interface SessionActionMenuItem {
  key: string;
  label: string;
  icon: LucideIcon;
  danger?: boolean;
  onSelect: () => void;
}

/**
 * Cursor-anchored quick-action menu for a chronology-rail node: the same action
 * set the row/card action bar offers, reachable without locating the row first.
 * Mounted in a portal (the rail lives inside the blurred `.card`, which would
 * otherwise be the containing block for fixed descendants) and clamped to the
 * viewport once its size is measured.
 *
 * Keyboard: the first item takes focus on open, Arrow keys cycle, Home/End
 * jump, Escape dismisses without reaching the narrow-viewport drawer's own
 * Escape listener; outside press, scroll and resize dismiss as well.
 */
export const SessionActionMenu: React.FC<{
  /** Viewport point (clientX/clientY) the menu opens at. */
  x: number;
  y: number;
  /** Accessible name of the menu — the session it acts on. */
  label: string;
  items: SessionActionMenuItem[];
  /** Dismiss request (Escape, outside press, scroll, resize). Item selection
   *  closes through the item's own handler. */
  onClose: () => void;
}> = ({ x, y, label, items, onClose }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const onPointerDown = (e: MouseEvent) => {
      if (menu.contains(e.target as Node)) return;
      onCloseRef.current();
    };
    const dismiss = () => onCloseRef.current();
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [x, y]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const nodes = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (nodes.length === 0) return;
    const current = nodes.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    } else if (e.key === 'Tab') {
      onCloseRef.current();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      nodes[current < 0 ? 0 : (current + 1) % nodes.length]!.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nodes[current < 0 ? nodes.length - 1 : (current - 1 + nodes.length) % nodes.length]!.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      nodes[0]!.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      nodes[nodes.length - 1]!.focus();
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => {
        // Right-click on the menu must not open the document-level context menu.
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{
        position: 'fixed',
        left: x,
        top: y,
        zIndex: DROPDOWN_PANEL_Z,
        ...dropdownSurfaceStyle,
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 200,
        maxWidth: 320,
      }}
    >
      {items.map((item) => {
        const ItemIcon = item.icon;
        return (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            className={item.danger ? 'session-menu-item session-menu-item-danger' : 'session-menu-item'}
            onClick={item.onSelect}
          >
            <ItemIcon size={13} />
            {item.label}
          </button>
        );
      })}
    </div>,
    document.body,
  );
};
