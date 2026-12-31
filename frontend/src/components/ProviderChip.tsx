import React from 'react';
import { FONT_MONO } from '../lib/fonts';

/**
 * Provider-namespace chip: the provider id rendered as a literal monospace
 * pill. Attribute position (after a row's name — /tiers board, pool table,
 * membership matrix, /combos cards): the chip says WHICH provider the model
 * belongs to, so it shows the bare id; a trailing `/` would advertise a
 * prefix join that does not happen (the name does not continue the address).
 * Legend position (`prefix` — the sessions switch trail): the chip REPLACES
 * the literal `provider/` the rows below omit, so there the slash is the
 * whole point: `deepseek/` + `deepseek-chat` reads as one address again.
 * Single-sourced so the pill never drifts between pages.
 *
 * `textTransform`/`letterSpacing` are reset explicitly: this chip can render
 * inside uppercase fold headers, and both properties INHERIT — without the
 * reset the id is shouted in caps (`DEEPSEEK/`) and letter-spaced like a
 * section label, which is wrong for a literal identifier.
 *
 * The text is an identifier, not UI copy: `ns` is the provider id verbatim,
 * and no i18n key belongs to it. `title` carries context (e.g. the shared
 * prefix legend) and is left to the caller.
 *
 * `plain` drops the pill chrome (background, border, padding) and reads as a
 * muted caption line for cards that stack the provider under the model name
 * instead of trailing it after the name in a table row.
 */
const PROVIDER_CHIP_STYLE: React.CSSProperties = {
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-2xs)',
  fontWeight: 'var(--font-medium)',
  color: 'var(--text-dim)',
  background: 'var(--chip-bg)',
  border: '1px solid var(--card-border)',
  padding: '1px 8px',
  borderRadius: '4px',
  wordBreak: 'break-all',
  textTransform: 'none',
  letterSpacing: 'var(--tracking-normal)',
  flexShrink: 0,
};

const PLAIN_PROVIDER_CHIP_STYLE: React.CSSProperties = {
  ...PROVIDER_CHIP_STYLE,
  background: 'transparent',
  border: 'none',
  padding: 0,
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-regular)',
};

export const ProviderChip: React.FC<{ ns: string; title?: string; prefix?: boolean; plain?: boolean }> = ({ ns, title, prefix, plain }) => (
  <span title={title} style={plain ? PLAIN_PROVIDER_CHIP_STYLE : PROVIDER_CHIP_STYLE}>
    {prefix ? `${ns}/` : ns}
  </span>
);
