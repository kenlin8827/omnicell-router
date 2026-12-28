import { useEffect, useRef } from 'react';

/**
 * Scrolls an element into view and plays a one-shot highlight flash when
 * `highlighted` is true. Used by the table row and the card view to mark the
 * session the operator just located from the chronology rail.
 *
 * The effect keys on `highlighted`, so it fires both when a row already on the
 * page is targeted and when a cross-page navigation lands a fresh row that
 * mounts with the flag set. The flash class is removed after the animation so a
 * later re-target of the SAME id (flag toggled off then on again) replays it.
 */
export const useScrollHighlight = <T extends HTMLElement>(highlighted: boolean): React.RefObject<T> => {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!highlighted) return;
    const el = ref.current;
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('session-highlight-flash');
    const timer = setTimeout(() => {
      el.classList.remove('session-highlight-flash');
    }, 1400);
    return () => clearTimeout(timer);
  }, [highlighted]);
  return ref;
};
