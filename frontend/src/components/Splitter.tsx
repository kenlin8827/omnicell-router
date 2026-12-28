import React, { useCallback, useRef, useState } from 'react';

/**
 * Vertical split-panel splitter, two pieces:
 *
 *   - `useSplitterWidth` — width state + drag behaviour + (opt-in)
 *     localStorage persistence, clamped to [min, max] on both load and
 *     drag. Pages keep their own flex layout and bind `width` to the
 *     pane's style.
 *   - `VSplitter` — the grab strip: 5px column, col-resize cursor,
 *     accent highlight on hover/drag, double-click resets.
 *
 * Supports keyboard resizing when the host supplies the width bounds.
 */
export interface SplitterWidthOptions {
  /** localStorage key; omit for session-only (unpersisted) width. */
  storageKey?: string;
  initial: number;
  min: number;
  max: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export const useSplitterWidth = ({ storageKey, initial, min, max }: SplitterWidthOptions) => {
  const [width, setWidth] = useState<number>(() => {
    if (!storageKey) return initial;
    try {
      const v = Number(localStorage.getItem(storageKey));
      return Number.isFinite(v) && v >= min && v <= max ? v : initial;
    } catch {
      return initial;
    }
  });
  const [hot, setHot] = useState(false); // pointer over the strip, or dragging
  const drag = useRef<{ startX: number; startW: number; latest: number } | null>(null);

  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      drag.current = { startX: e.clientX, startW: width, latest: width };
      setHot(true);
      // Keep the col-resize cursor and stop text selection while the
      // pointer races across the page mid-drag.
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
      const onMove = (ev: MouseEvent) => {
        if (!drag.current) return;
        const w = clamp(drag.current.startW + ev.clientX - drag.current.startX, min, max);
        drag.current.latest = w;
        setWidth(w);
      };
      const onUp = () => {
        if (drag.current && storageKey) {
          try { localStorage.setItem(storageKey, String(drag.current.latest)); } catch { /* storage unavailable */ }
        }
        drag.current = null;
        setHot(false);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [width, min, max, storageKey]
  );

  const reset = useCallback(() => {
    if (storageKey) {
      try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ }
    }
    setWidth(initial);
  }, [storageKey, initial]);

  const nudge = useCallback((delta: number) => {
    const next = clamp(width + delta, min, max);
    setWidth(next);
    if (storageKey) {
      try { localStorage.setItem(storageKey, String(next)); } catch { /* storage unavailable */ }
    }
  }, [storageKey, width, min, max]);

  return { width, hot, onResizeStart, reset, setHot, nudge };
};

export const VSplitter: React.FC<{
  hot: boolean;
  onResizeStart: (e: React.MouseEvent) => void;
  onHotChange: (hot: boolean) => void;
  onReset: () => void;
  label?: string;
  width?: number;
  min?: number;
  max?: number;
  onNudge?: (delta: number) => void;
}> = ({ hot, onResizeStart, onHotChange, onReset, label, width, min, max, onNudge }) => (
  <div
    role="separator"
    className={onNudge ? 'splitter-resizable' : undefined}
    aria-orientation="vertical"
    aria-label={label}
    aria-valuenow={onNudge ? width : undefined}
    aria-valuemin={onNudge ? min : undefined}
    aria-valuemax={onNudge ? max : undefined}
    tabIndex={onNudge ? 0 : undefined}
    onKeyDown={(event) => {
      if (!onNudge || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      event.preventDefault();
      onNudge((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 40 : 10));
    }}
    onMouseDown={onResizeStart}
    onMouseEnter={() => onHotChange(true)}
    onMouseLeave={() => onHotChange(false)}
    onDoubleClick={onReset}
    style={{
      width: 5,
      flexShrink: 0,
      cursor: 'col-resize',
      background: hot ? 'var(--accent)' : 'transparent',
      opacity: hot ? 0.55 : 1,
      transition: 'background 0.12s ease',
    }}
  />
);
