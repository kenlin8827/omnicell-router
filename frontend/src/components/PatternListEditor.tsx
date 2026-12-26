import React, { useEffect, useRef } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';

/** Controlled glob rows. The caller owns any shortcuts and the save boundary. */
export const PatternListEditor: React.FC<{
  label: string;
  patterns: string[];
  onChange: (patterns: string[]) => void;
  disabled?: boolean;
  initialFocus?: boolean;
}> = ({ label, patterns, onChange, disabled, initialFocus }) => {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<number | null>(null);

  const focusRow = (index: number) => {
    const input = listRef.current?.querySelectorAll('input')[index];
    (input ?? addRef.current)?.focus();
  };

  useEffect(() => {
    if (initialFocus) focusRow(0);
  }, [initialFocus]);

  useEffect(() => {
    if (pendingFocus.current === null) return;
    focusRow(pendingFocus.current);
    pendingFocus.current = null;
  }, [patterns.length]);

  return (
    <div ref={listRef} role="group" aria-label={label} style={{ display: 'grid', gap: 8 }}>
      {patterns.map((pattern, index) => {
        const rowLabel = `${label} ${index + 1}`;
        return (
          <div key={index} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              aria-label={rowLabel}
              className="input"
              placeholder={t('proxy.pattern')}
              value={pattern}
              disabled={disabled}
              style={{ minWidth: 0, flex: 1, fontFamily: 'var(--font-mono)' }}
              onChange={event => onChange(patterns.map((row, i) => i === index ? event.target.value : row))}
            />
            <button
              type="button"
              className="btn btn-danger btn-sm btn-icon"
              aria-label={`${t('common.delete')}: ${rowLabel}`}
              disabled={disabled}
              onClick={() => {
                pendingFocus.current = Math.min(index, patterns.length - 2);
                onChange(patterns.filter((_, i) => i !== index));
              }}
            >
              <Trash2 size={ICON_SIZE['sm']} aria-hidden="true" />
            </button>
          </div>
        );
      })}
      <button
        ref={addRef}
        type="button"
        className="btn btn-sm"
        style={{ justifySelf: 'start' }}
        disabled={disabled}
        onClick={() => {
          pendingFocus.current = patterns.length;
          onChange([...patterns, '']);
        }}
      >
        <Plus size={ICON_SIZE['sm']} aria-hidden="true" />
        {t('proxy.addPattern')}
      </button>
    </div>
  );
};
