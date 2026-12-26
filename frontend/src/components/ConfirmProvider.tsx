import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { useBodyScrollLock } from '../lib/useBodyScrollLock';
import { useBackdropDismiss } from '../lib/useBackdropDismiss';
import { ICON_SIZE } from '../lib/icon-size';

export interface ConfirmOptions {
  title: string;
  description?: string;
  /** Danger actions get a red confirm button and a warning icon. */
  danger?: boolean;
  /** Warning notice: amber warning icon, but the confirm action itself stays non-destructive (primary button). */
  warning?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Opt-in: blur the page behind the overlay. Default: dim only, no blur. */
  blur?: boolean;
  /**
   * ONE extra decision that belongs to the same confirmation (e.g. "also
   * remove the plugin's settings"). A second dialog for a second question is
   * worse: the operator has already committed to the action, and an extra
   * modal reads as a nag rather than a choice.
   *
   * Only `useConfirmChoice` can read `checked` — the plain `useConfirm`
   * resolves the confirmation alone, so a caller that ignores the box cannot
   * silently act on it.
   */
  checkbox?: { label: string; defaultChecked?: boolean };
}

/** What a confirmation resolved to: the button, plus the optional box. */
export interface ConfirmChoiceResult {
  confirmed: boolean;
  checked: boolean;
}

export type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;
/** Same dialog, keeping the checkbox answer (`checked` is false when the
 *  options declared no box). */
export type ConfirmChoiceFn = (options: ConfirmOptions) => Promise<ConfirmChoiceResult>;

interface ConfirmController {
  confirm: ConfirmFn;
  confirmChoice: ConfirmChoiceFn;
}

const ConfirmContext = createContext<ConfirmController | null>(null);

interface ActiveConfirm {
  options: ConfirmOptions;
  resolve: (value: ConfirmChoiceResult) => void;
}

/**
 * Global confirmation dialog replacing native `window.confirm`.
 * Mount <ConfirmProvider> once near the app root, then anywhere below it:
 *   const confirmDialog = useConfirm();
 *   if (await confirmDialog({ title: '...', danger: true })) { ... }
 */
export const ConfirmProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const [active, setActive] = useState<ActiveConfirm | null>(null);
  const activeRef = useRef<ActiveConfirm | null>(null);
  const [checked, setChecked] = useState(false);
  /** Mirrors `checked` for `close`, which runs from key handlers and the
   *  backdrop — a closure over state would read the value from its render. */
  const checkedRef = useRef(false);
  checkedRef.current = checked;
  const backdrop = useBackdropDismiss(() => close(false));
  useBodyScrollLock(!!active);

  const confirmChoice = useCallback<ConfirmChoiceFn>((options) => {
    return new Promise<ConfirmChoiceResult>((resolve) => {
      const entry = { options, resolve };
      activeRef.current = entry;
      setChecked(!!options.checkbox?.defaultChecked);
      setActive(entry);
    });
  }, []);

  const confirm = useCallback<ConfirmFn>(
    async (options) => (await confirmChoice(options)).confirmed,
    [confirmChoice]
  );

  const close = useCallback((result: boolean) => {
    const entry = activeRef.current;
    if (!entry) return;
    activeRef.current = null;
    entry.resolve({ confirmed: result, checked: result && !!entry.options.checkbox && checkedRef.current });
    setActive(null);
  }, []);

  // Esc = cancel, Enter = confirm (no-op when nothing is open)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(false);
      else if (e.key === 'Enter') close(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, close]);

  const o = active?.options;
  const danger = !!o?.danger;
  const warn = !danger && !!o?.warning;

  return (
    <ConfirmContext.Provider value={{ confirm, confirmChoice }}>
      {children}
      {o && (
        <div
          {...backdrop}
          style={{
            position: 'fixed',
            inset: 0,
            // Above ALL feature dialogs (page modals 100 / dialogs 200 / nested 210)
            zIndex: 300,
            background: 'var(--scrim)',
            backdropFilter: o?.blur ? 'blur(8px)' : undefined,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
            animation: 'ocr-fade-in 0.15s ease',
          }}
        >
          <div
            className="card"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: 400,
              padding: '22px',
              boxShadow: '0 20px 40px rgba(0,0,0,0.6)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
              animation: 'ocr-pop-in 0.18s ease',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 8,
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: danger
                    ? 'color-mix(in srgb, var(--accent-rose) 15%, transparent)'
                    : warn
                      ? 'color-mix(in srgb, var(--accent-amber) 15%, transparent)'
                      : 'var(--accent-bg)',
                  color: danger ? 'var(--accent-rose)' : warn ? 'var(--accent-amber)' : 'var(--accent)',
                }}
              >
                {danger || warn ? <AlertTriangle size={ICON_SIZE['lg']} /> : <HelpCircle size={ICON_SIZE['lg']} />}
              </div>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 'var(--text-lg)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)', lineHeight: 'var(--leading-24)', letterSpacing: 'var(--tracking-tight)', wordBreak: 'break-word' }}>
                  {o.title}
                </div>
                {o.description && (
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-snug)', wordBreak: 'break-word', maxHeight: '45vh', overflowY: 'auto' }}>
                    {o.description}
                  </div>
                )}
              </div>
            </div>
            {o.checkbox && (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 'var(--text-sm)',
                  color: 'var(--text-main)',
                  lineHeight: 'var(--leading-snug)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => setChecked(e.target.checked)}
                  style={{ marginTop: 2, flexShrink: 0 }}
                />
                <span style={{ wordBreak: 'break-word' }}>{o.checkbox.label}</span>
              </label>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button className="btn" onClick={() => close(false)}>
                {o.cancelLabel ?? t('common.cancel')}
              </button>
              <button
                className={danger ? 'btn btn-danger' : 'btn btn-primary'}
                autoFocus
                onClick={() => close(true)}
              >
                {o.confirmLabel ?? t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </ConfirmContext.Provider>
  );
};

export const useConfirm = (): ConfirmFn => {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm must be used within a ConfirmProvider');
  return ctx.confirm;
};

/** The same dialog, keeping the `checkbox` answer. Use it when the options
 *  declare one — `useConfirm` drops it on purpose. */
export const useConfirmChoice = (): ConfirmChoiceFn => {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirmChoice must be used within a ConfirmProvider');
  return ctx.confirmChoice;
};
