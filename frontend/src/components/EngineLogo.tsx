/**
 * Local inference engine mark: one plate + one resolver for every local
 * surface (`/local-engines`, `/local-settings`, etc.).
 *
 * The engine catalog supplies `logo`:
 * - Plugin engines (`source: 'plugin'`): `/api/admin/plugins/<pluginId>/logo`,
 *   populated by the plugin host from `plugin.json`'s `logo` asset.
 * - Core engines (`source: 'core'`): a bundled asset path relative to the
 *   console's base URL (e.g. `engine-logos/llamacpp.svg`).
 *
 * Never branches on engine ids (ADR-0045). When an engine declares no logo or
 * the asset fails to load, falls back cleanly to a generic HardDrive glyph
 * inside the same fixed-size plate so rows never shift.
 */
import React, { useEffect, useState } from 'react';
import { HardDrive } from 'lucide-react';
import { logoPlateStyle } from '../lib/logo-plate';

export function resolveEngineLogoSrc(logo?: string): string | null {
  if (!logo) return null;
  const trimmed = logo.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) return trimmed;
  return `${import.meta.env.BASE_URL}${trimmed.replace(/^\.\//, '')}`;
}

export interface EngineLogoProps {
  logo?: string;
  size?: number;
}

export const EngineLogo: React.FC<EngineLogoProps> = ({ logo, size = 22 }) => {
  const src = resolveEngineLogoSrc(logo);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);

  const plate = logoPlateStyle(size);
  if (!src || failed) {
    return (
      <span style={{ ...plate, background: 'var(--logo-letter-bg)' }} aria-hidden="true">
        <HardDrive size={Math.max(11, Math.round(size * 0.62))} style={{ color: 'var(--text-dim)' }} />
      </span>
    );
  }
  return (
    <span style={plate} aria-hidden="true">
      <img
        src={src}
        width={size}
        height={size}
        alt=""
        loading="lazy"
        style={{ width: size, height: size, objectFit: 'contain', display: 'block' }}
        onError={() => setFailed(true)}
      />
    </span>
  );
};
