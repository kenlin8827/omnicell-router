import React from 'react';
import { Globe } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE, type IconSizeTier } from '../lib/icon-size';

/**
 * Micro-badge toggling between the machine-translated text (`MT`) and the source (`ORIG`).
 */
export const TranslationBadge: React.FC<{
  showingTranslation: boolean;
  onToggle: (e: React.MouseEvent<HTMLButtonElement>) => void;
}> = ({ showingTranslation, onToggle }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="badge"
      onClick={onToggle}
      title={showingTranslation ? t('harness.showOriginal') : t('harness.translated')}
      aria-pressed={showingTranslation}
      style={{
        flex: '0 0 auto',
        fontSize: 'var(--text-2xs)',
        padding: '0 5px',
        letterSpacing: 'var(--tracking-normal)',
        lineHeight: 'var(--leading-15)',
        cursor: 'pointer',
        border: '1px solid var(--divider)',
        background: 'transparent',
        color: showingTranslation ? 'var(--text-dim)' : 'var(--accent-emerald)',
      }}
    >
      {showingTranslation ? t('harness.mtBadge') : t('harness.origBadge')}
    </button>
  );
};

/**
 * Compact icon button triggering on-demand translation for a single description.
 */
export const TranslateButton: React.FC<{
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  size?: IconSizeTier;
  compact?: boolean;
}> = ({ onClick, size = 'xs', compact = false }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={compact ? 'btn btn-xs btn-icon' : 'btn btn-sm btn-icon'}
      onClick={onClick}
      title={t('harness.translate')}
      aria-label={t('harness.translate')}
      style={{ flex: '0 0 auto' }}
    >
      <Globe size={ICON_SIZE[size]} aria-hidden />
    </button>
  );
};
