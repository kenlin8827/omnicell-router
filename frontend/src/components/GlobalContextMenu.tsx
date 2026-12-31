import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Copy, Printer, RotateCw } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { copyToClipboard } from '../lib/clipboard';
import { ICON_SIZE } from '../lib/icon-size';
import {
  CONTEXT_MENU_CHANGED_EVENT,
  CONTEXT_MENU_STORAGE_KEY,
  readContextMenuEnabled,
} from '../lib/contextMenuPreference';
import { dropdownSurfaceStyle } from './dropdown';

/** Above every overlay the console mounts (viewers at 900/960, dialogs at
 *  210, confirm at 300, command palette at 260); only toasts (400) are below
 *  it, which is acceptable because the menu lives at the pointer. */
const CONTEXT_MENU_Z = 1000;

interface ContextMenuState {
  /** Viewport point the menu anchors at (clientX/clientY). */
  x: number;
  y: number;
  /** Text selected when the menu opened; empty hides the Copy item. */
  selection: string;
  /** Whether `history.back()` has a previous console entry to return to. */
  canGoBack: boolean;
}

/** Native menus stay for editable fields: blocking them there would remove
 *  paste/spellcheck/autofill, which the custom menu does not reimplement.
 *  CodeMirror's contenteditable surface is covered by the contenteditable
 *  check. */
const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
};

/** React Router keeps the entry index in history.state.idx (0 = first entry in
 *  this tab). Fall back to history.length when the state shape is foreign. */
const hasPreviousEntry = (): boolean => {
  const state = window.history.state as { idx?: unknown } | null;
  if (state && typeof state.idx === 'number') return state.idx > 0;
  return window.history.length > 1;
};

/**
 * Console-wide right-click menu, mounted once beside the app root so it also
 * covers the login screen. Replaces the browser menu on non-editable surfaces
 * with Back / Reload, plus Copy when text is selected (the one action users
 * would otherwise lose by suppressing the native menu).
 *
 * Components that own a local context menu (e.g. the sessions rail) call
 * `preventDefault()` in their own handler; this document-level listener runs
 * in the bubble phase and yields on `defaultPrevented`.
 *
 * On by default: Settings → Menu & Navigation can turn it off (browser-local),
 * which hands right-click back to the browser's native menu.
 */
export const GlobalContextMenu: React.FC = () => {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(readContextMenuEnabled);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Re-read the preference when Settings toggles it (same document) or another
  // window writes the storage key.
  useEffect(() => {
    const sync = () => setEnabled(readContextMenuEnabled());
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== CONTEXT_MENU_STORAGE_KEY) return;
      sync();
    };
    window.addEventListener(CONTEXT_MENU_CHANGED_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CONTEXT_MENU_CHANGED_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Turning the preference off dismisses an open menu and hands the next
  // right-click back to the browser.
  useEffect(() => {
    if (!enabled) setMenu(null);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const onContextMenu = (e: MouseEvent) => {
      // A component-level menu already claimed this event.
      if (e.defaultPrevented) return;
      // Editable fields keep the native menu (paste / spellcheck).
      if (isEditableTarget(e.target)) return;
      e.preventDefault();
      const target = e.target instanceof Element ? e.target : null;
      // A right-click on the open menu itself keeps it open.
      if (target?.closest('[data-global-context-menu]')) return;
      let x = e.clientX;
      let y = e.clientY;
      // Keyboard-invoked context menus report (0, 0); anchor to the target.
      if (x === 0 && y === 0 && target) {
        const rect = target.getBoundingClientRect();
        x = rect.left + 12;
        y = rect.bottom;
      }
      const selection = window.getSelection();
      const selected = selection && !selection.isCollapsed ? selection.toString() : '';
      setMenu({ x, y, selection: selected, canGoBack: hasPreviousEntry() });
    };
    document.addEventListener('contextmenu', onContextMenu);
    return () => document.removeEventListener('contextmenu', onContextMenu);
  }, [enabled]);

  // Dismiss on outside press, scroll, resize or window blur while open.
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setMenu(null);
    };
    const dismiss = () => setMenu(null);
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [menu]);

  // Clamp inside the viewport once measured, then focus the first enabled item.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return;
    const rect = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - rect.height - 8))}px`;
    el.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [menu]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const nodes = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (nodes.length === 0) return;
    const current = nodes.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setMenu(null);
    } else if (e.key === 'Tab') {
      setMenu(null);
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

  if (!menu) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('contextMenu.label')}
      data-global-context-menu=""
      onKeyDown={onKeyDown}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{
        position: 'fixed',
        left: menu.x,
        top: menu.y,
        zIndex: CONTEXT_MENU_Z,
        ...dropdownSurfaceStyle,
        // Native context menus appear at the pointer with no fade; the shared
        // pop-in (opacity 0 + 10px slide, 120ms) reads as lag on a right-click.
        animation: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 200,
      }}
    >
      <button
        type="button"
        role="menuitem"
        className="context-menu-item"
        disabled={!menu.canGoBack}
        onClick={() => {
          setMenu(null);
          window.history.back();
        }}
      >
        <ArrowLeft size={ICON_SIZE['sm']} />
        {t('contextMenu.back')}
      </button>
      <button
        type="button"
        role="menuitem"
        className="context-menu-item"
        onClick={() => {
          setMenu(null);
          window.location.reload();
        }}
      >
        <RotateCw size={ICON_SIZE['sm']} />
        {t('contextMenu.reload')}
      </button>
      <button
        type="button"
        role="menuitem"
        className="context-menu-item"
        onClick={() => {
          setMenu(null);
          window.print();
        }}
      >
        <Printer size={ICON_SIZE['sm']} />
        {t('contextMenu.print')}
      </button>
      {menu.selection && (
        <button
          type="button"
          role="menuitem"
          className="context-menu-item"
          onClick={() => {
            const text = menu.selection;
            setMenu(null);
            void copyToClipboard(text);
          }}
        >
          <Copy size={ICON_SIZE['sm']} />
          {t('contextMenu.copy')}
        </button>
      )}
    </div>,
    document.body,
  );
};
