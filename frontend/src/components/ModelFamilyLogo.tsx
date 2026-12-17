/**
 * The local-model family mark: one plate + one resolver for every local
 * surface (installed rows, the run picker, the model market).
 *
 * A recognized family draws its bundled SVG (see `lib/model-families.ts`;
 * artwork and provenance in `public/model-logos/NOTICE.txt`). An unrecognized
 * identity falls back to its own initial, so a row is never blank — including
 * market/search rows, whose identity is the repository or model name.
 *
 * Decorative by contract (`aria-hidden`): every host prints the row's name
 * next to this mark, so the icon adds no second label or tooltip.
 */
import React, { useEffect, useState } from 'react';
import { DEFAULT_GLYPH_ART_SCALE, modelFamily } from '../lib/model-families';
import { logoPlateStyle } from '../lib/logo-plate';

/** First letter/number of the identity; empty when it has neither. */
const initialOf = (name: string): string => {
  for (const ch of name) {
    if (/[\p{L}\p{N}]/u.test(ch)) return ch.toUpperCase();
  }
  return '';
};

export interface ModelFamilyLogoProps {
  /** Display/model name — the strongest family keyword source. */
  name?: string;
  repo?: string;
  filename?: string;
  metaName?: string;
  metaArch?: string;
  /** Letter source when no family matches; defaults to `name` → filename → repo. */
  fallbackName?: string;
  size?: number;
}

export const ModelFamilyLogo: React.FC<ModelFamilyLogoProps> = ({
  name,
  repo,
  filename,
  metaName,
  metaArch,
  fallbackName,
  size = 24,
}) => {
  const family = modelFamily({ name, repo, filename, meta: { name: metaName, arch: metaArch } });
  const src = family ? `${import.meta.env.BASE_URL}model-logos/${family.id}.svg` : null;
  const [failed, setFailed] = useState(false);
  // A row can change family (rename, page slice): a previous 404 must not
  // poison the next source.
  useEffect(() => setFailed(false), [src]);
  const plate = logoPlateStyle(size);
  const identity = (fallbackName || name || filename || repo || '').replace(/^local-import\//i, '').trim();
  const monogram = initialOf(identity);
  if (!src || failed) {
    if (!monogram) return null;
    return (
      <span style={{ ...plate, background: 'var(--logo-letter-bg)' }} aria-hidden="true">
        <span
          style={{
            fontSize: Math.round(size * 0.55),
            fontWeight: 'var(--font-bold)',
            color: 'var(--logo-letter-ink)',
            textTransform: 'uppercase',
            lineHeight: 'var(--leading-none)',
          }}
        >
          {monogram}
        </span>
      </span>
    );
  }
  // Vendor illustrations are wider than tall: crop them to the square plate,
  // otherwise a contained strip reads smaller than the glyphs beside it.
  const vendored = family?.vendored === true;
  const artSize = Math.round(size * (family?.artScale ?? (vendored ? 1 : DEFAULT_GLYPH_ART_SCALE)));
  return (
    <span style={plate} aria-hidden="true">
      <img
        src={src}
        width={artSize}
        height={artSize}
        alt=""
        loading="lazy"
        style={vendored ? { objectFit: 'cover', objectPosition: '38% 50%' } : { objectFit: 'contain' }}
        onError={() => setFailed(true)}
      />
    </span>
  );
};
