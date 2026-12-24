/**
 * The model mark: one plate + one resolver for every surface that shows a
 * model (installed rows, the run picker, the model market, catalog cards).
 *
 * Precedence:
 *
 * 1. a recognized family draws its bundled glyph (see `lib/model-families.ts`;
 *    artwork and provenance in `public/model-logos/NOTICE.txt`);
 * 2. otherwise a host that names its provider (`providerId`) draws the
 *    provider's mark through the same chain `ProviderLogo` uses — bundled
 *    official glyph, uploaded/catalog logo, then monogram. A reseller's
 *    catalog is the case this exists for: `acme/gemini-2.5-pro` matches the
 *    Gemini family, while an unrecognized hosted id still shows whose account
 *    serves it;
 * 3. an unresolved identity falls back to its own initial, so a row is never
 *    blank — including market/search rows, whose identity is the repository
 *    or model name.
 *
 * Decorative by contract (`aria-hidden`): every host prints the row's name
 * next to this mark, so the icon adds no second label or tooltip.
 */
import React, { useEffect, useState } from 'react';
import { DEFAULT_GLYPH_ART_SCALE, modelFamily } from '../lib/model-families';
import { logoPlateStyle } from '../lib/logo-plate';
import { providerLogoSources } from './ProviderLogo';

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
  /** Serving provider: used ONLY when no family matches (hosted catalog rows). */
  providerId?: string;
  /** That provider's logo URL (`opencodeApi` row `logo`), or a bundled asset stem. */
  providerLogo?: string;
}

export const ModelFamilyLogo: React.FC<ModelFamilyLogoProps> = ({
  name,
  repo,
  filename,
  metaName,
  metaArch,
  fallbackName,
  size = 24,
  providerId,
  providerLogo,
}) => {
  const family = modelFamily({ name, repo, filename, meta: { name: metaName, arch: metaArch } });
  const sources = family
    ? [`${import.meta.env.BASE_URL}model-logos/${family.id}.svg`]
    : providerId
      ? providerLogoSources(providerId, providerLogo)
      : [];
  // A row can change family or provider (rename, page slice, refreshed logo):
  // restart at the first source so a previous 404 cannot poison the next one.
  const sourceKey = sources.join('\n');
  const [step, setStep] = useState(0);
  useEffect(() => setStep(0), [sourceKey]);
  const src = sources[step] ?? null;
  const plate = logoPlateStyle(size);
  const identity = (fallbackName || name || filename || repo || '').replace(/^local-import\//i, '').trim();
  const monogram = initialOf(identity);
  if (!src) {
    if (!monogram) return null;
    return (
      <span style={{ ...plate, background: 'var(--logo-letter-bg)' }} aria-hidden="true">
        <span
          style={{
            fontSize: Math.max(11, Math.round(size * 0.55)),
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
        onError={() => setStep((s) => s + 1)}
      />
    </span>
  );
};
