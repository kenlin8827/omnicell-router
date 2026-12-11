import type { CSSProperties } from 'react';

/**
 * The fixed tile behind every brand/logo mark.
 *
 * Brand artwork is never filtered or theme-inverted (the mid-gray marks turn
 * to mud under invert), so it always draws on a light ground: a white tile in
 * dark themes and no fill in the light theme, whose card surface is already
 * the ground the artwork was painted for. The monogram fallback carries no
 * brand artwork and overrides the background with `--logo-letter-bg`.
 *
 * The plate carries no border: brand artwork already supplies its own edge,
 * and a frame around a monogram is chrome, not identity.
 *
 * Fixed size is part of the contract: a row whose icon 404s must measure the
 * same before and after the fallback, never shift the text next to it.
 */
export function logoPlateStyle(size: number): CSSProperties {
  return {
    width: size,
    height: size,
    borderRadius: Math.max(6, Math.round(size * 0.28)),
    background: 'var(--logo-plate-bg)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  };
}
