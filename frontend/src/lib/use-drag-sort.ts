import { useCallback, useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

/**
 * Shared pointer-based drag-sort used by every reorderable list in the console
 * (tier members, price-label pills, combo members/cards, provider priority).
 *
 * Callers mark their list container with `data-drag-list`, every reorderable
 * item with `data-drag-item` + `data-drag-id`, and call `startDrag` from a
 * pointerdown handler. The hook then:
 *  - clones the item into a fixed-position "ghost" that follows the pointer
 *    with a lift shadow, while the source slot keeps a dashed placeholder;
 *  - hit-tests the pointer against sibling items and calls `onReorder` when it
 *    enters another item (stable under live re-renders thanks to a swap lock);
 *  - auto-scrolls the nearest scrollable ancestor when near its top/bottom;
 *  - cleans up ghost, classes and listeners on pointerup/cancel/Escape/blur.
 *
 * No React state is involved during the drag: the ghost and classes are DOM
 * mutations, so pointer moves never re-render large pages.
 */
export function useDragSort(
  onReorder: (group: string, fromId: string, toId: string) => void,
): {
  startDrag: (
    group: string,
    id: string,
    e: ReactPointerEvent<HTMLElement>,
    opts?: { disabled?: boolean; item?: HTMLElement | null },
  ) => void;
} {
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const startDrag = useCallback(
    (
      group: string,
      id: string,
      e: ReactPointerEvent<HTMLElement>,
      opts?: { disabled?: boolean; item?: HTMLElement | null },
    ) => {
      if (e.button !== 0 || opts?.disabled) return;
      const handle = e.currentTarget as HTMLElement;
      const sourceEl = opts?.item ?? handle.closest<HTMLElement>('[data-drag-item]');
      if (!sourceEl) return;
      const container = sourceEl.closest<HTMLElement>('[data-drag-list]');
      if (!container) return;

      // Starting a new drag while one is somehow still active: dispose first.
      cleanupRef.current?.();
      e.preventDefault();

      const rect = sourceEl.getBoundingClientRect();
      const session = {
        group,
        id,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        offsetX: e.clientX - rect.left,
        offsetY: e.clientY - rect.top,
        rect,
        container,
        sourceEl,
        ghost: null as HTMLElement | null,
        moved: false,
        lastTarget: null as string | null,
        lockRect: null as DOMRect | null,
      };

      const createGhost = () => {
        const clone = sourceEl.cloneNode(true) as HTMLElement;
        clone.removeAttribute('data-drag-item');
        clone.removeAttribute('data-drag-id');
        clone.removeAttribute('draggable');
        clone.setAttribute('aria-hidden', 'true');
        clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
        clone.querySelectorAll('[data-drag-item], [data-drag-id]').forEach((el) => {
          el.removeAttribute('data-drag-item');
          el.removeAttribute('data-drag-id');
        });
        // React keeps form values as DOM properties; cloneNode copies attributes.
        const srcFields = sourceEl.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          'input, textarea, select',
        );
        const cloneFields = clone.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          'input, textarea, select',
        );
        srcFields.forEach((src, i) => {
          const dst = cloneFields[i];
          if (!dst) return;
          if (src instanceof HTMLInputElement && dst instanceof HTMLInputElement) {
            dst.value = src.value;
            dst.checked = src.checked;
          } else {
            dst.value = src.value;
          }
        });
        clone.classList.add('drag-ghost');
        Object.assign(clone.style, {
          left: '0',
          top: '0',
          width: `${session.rect.width}px`,
          height: `${session.rect.height}px`,
          transform: `translate3d(${session.rect.left}px, ${session.rect.top}px, 0) scale(1.02)`,
        });
        document.body.appendChild(clone);
        session.ghost = clone;
      };

      const placeGhost = (x: number, y: number) => {
        if (!session.ghost) return;
        session.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.02)`;
      };

      const autoScroll = (clientX: number, clientY: number) => {
        let el: HTMLElement | null = session.container;
        while (el && el !== document.body) {
          const style = getComputedStyle(el);
          if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) break;
          el = el.parentElement;
        }
        if (!el || el === document.body) return;
        const r = el.getBoundingClientRect();
        if (clientX < r.left || clientX > r.right) return;
        const edge = 32;
        if (clientY < r.top + edge) el.scrollTop -= 14;
        else if (clientY > r.bottom - edge) el.scrollTop += 14;
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== session.pointerId) return;
        const dx = ev.clientX - session.startX;
        const dy = ev.clientY - session.startY;
        if (!session.moved) {
          if (Math.hypot(dx, dy) < 3) return;
          session.moved = true;
          document.body.classList.add('drag-sorting');
          sourceEl.classList.add('drag-source');
          createGhost();
        }
        ev.preventDefault();
        placeGhost(ev.clientX - session.offsetX, ev.clientY - session.offsetY);
        autoScroll(ev.clientX, ev.clientY);

        // The pointer is still in the slot just vacated/occupied; wait until it
        // leaves before considering another swap (prevents chained jumps when
        // the dragged item is smaller than the one it replaced).
        if (session.lockRect) {
          const r = session.lockRect;
          if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
            return;
          }
          session.lockRect = null;
        }

        const items = Array.from(session.container.querySelectorAll<HTMLElement>('[data-drag-item]'));
        const dragged = items.find((el) => el.dataset.dragId === session.id) ?? null;
        // Re-assert the placeholder class: React may reuse DOM nodes after a
        // reorder when keys are not the drag ids.
        for (const el of items) {
          if (el.classList.contains('drag-source') && el !== dragged) el.classList.remove('drag-source');
        }
        dragged?.classList.add('drag-source');

        let target: HTMLElement | null = null;
        for (const el of items) {
          if (el === dragged) continue;
          const r = el.getBoundingClientRect();
          if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
            target = el;
            break;
          }
        }
        if (!target) {
          session.lastTarget = null;
          return;
        }
        const targetId = target.dataset.dragId;
        if (!targetId || targetId === session.id || targetId === session.lastTarget) return;
        session.lastTarget = targetId;
        session.lockRect = target.getBoundingClientRect();
        onReorderRef.current(session.group, session.id, targetId);
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('keydown', onKeyDown);
        session.ghost?.remove();
        document.body.classList.remove('drag-sorting');
        session.container.querySelectorAll('.drag-source').forEach((el) => el.classList.remove('drag-source'));
        session.sourceEl.classList.remove('drag-source');
        cleanupRef.current = null;
      };

      const onEnd = (ev?: PointerEvent) => {
        if (ev && ev.pointerId !== session.pointerId) return;
        cleanup();
      };

      const onWindowBlur = () => cleanup();

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') cleanup();
      };

      cleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('keydown', onKeyDown);
    },
    [],
  );

  return { startDrag };
}
