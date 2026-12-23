import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Rich-content hover card — the layout-capable sibling of the `[data-tip]`
 * string tooltip in TooltipProvider. Use it where the hover has to present a
 * small table or list (rows with micro-badges) instead of one sentence.
 *
 * Anchored to the trigger, portaled to <body> so card overflow / backdrop
 * filters never clip it, centered above when there is headroom and flipped
 * below near the top edge, clamped to the viewport. Hover-open only: a metric
 * line is not a control, and giving every KPI tile a tab stop would turn the
 * session list into a keyboard maze.
 */

const BUBBLE_MAX_WIDTH = 340;
const GAP = 8;
const FLIP_HEADROOM = 280;
const SHOW_DELAY_MS = 350;

type CardPos = { left: number; top: number; below: boolean; width: number };

export const HoverCard: React.FC<{
  /** When undefined (nothing measured), renders the wrapper with no hover. */
  content?: React.ReactNode;
  children: React.ReactNode;
  /** Preferred bubble width; clamped to the viewport. */
  width?: number;
  /** Grid/flex contexts need a block-level wrapper; inline flights use span. */
  as?: 'span' | 'div';
  className?: string;
  style?: React.CSSProperties;
}> = ({ content, children, width = BUBBLE_MAX_WIDTH, as: Tag = 'span', className, style }) => {
  const triggerRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const [pos, setPos] = useState<CardPos | null>(null);

  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const w = Math.min(width, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8));
    const below = r.top < FLIP_HEADROOM;
    setPos({ left, top: below ? r.bottom + GAP : r.top - GAP, below, width: w });
  }, [width]);

  const clearTimer = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  };

  const show = () => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      place();
    }, SHOW_DELAY_MS);
  };

  const hide = () => {
    clearTimer();
    setPos(null);
  };

  useEffect(() => () => clearTimer(), []);

  useEffect(() => {
    if (!pos) return;
    const reposition = () => place();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPos(null);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', hide);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', hide);
    };
  }, [pos, place]);

  if (content === undefined || content === null) {
    return (
      <Tag ref={(el: HTMLElement | null) => { triggerRef.current = el; }} className={className} style={style}>
        {children}
      </Tag>
    );
  }
  return (
    <>
      <Tag
        ref={(el: HTMLElement | null) => {
          triggerRef.current = el;
        }}
        className={className}
        style={style}
        onMouseEnter={show}
        onMouseLeave={hide}
      >
        {children}
      </Tag>
      {pos &&
        createPortal(
          <div
            role="tooltip"
            style={{
              position: 'fixed',
              left: pos.left,
              top: pos.top,
              transform: pos.below ? undefined : 'translateY(-100%)',
              width: pos.width,
              zIndex: 230,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--card-bg)',
              border: '1px solid var(--card-border)',
              boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
              color: 'var(--text-main)',
              fontSize: 'var(--text-sm)',
              lineHeight: 'var(--leading-normal)',
              textAlign: 'left',
              pointerEvents: 'none',
            }}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
};
