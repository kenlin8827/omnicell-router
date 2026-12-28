import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';
import { canMaskText } from '../lib/secret-mask';

/**
 * The console's one secret input: a value that stays masked by default with a
 * single reveal toggle riding inside its right edge.
 *
 * `mode` keeps the two meanings apart:
 * - `secret` (default) — a credential that is NOT a login (API key, token,
 *   gateway password, node password). It must not look like a password field
 *   to browser managers: Chrome prefills saved site logins and drapes save /
 *   generate prompts over any `type="password"` box. The field therefore
 *   renders a text input masked by `.secret-mask` where the browser supports
 *   `-webkit-text-security`, and only falls back to `type="password"` (with
 *   read-only-until-focus against autofill) on browsers that lack it.
 * - `login` — a real sign-in field (the console login gate), where the
 *   browser's password manager SHOULD fill and save. It stays a native
 *   `type="password"` field and only flips to `text` while revealed.
 */
export interface SecretInputProps {
  value: string;
  onChange: (value: string) => void;
  /** `secret` = credential (default), `login` = sign-in field. */
  mode?: 'secret' | 'login';
  /** Hide the reveal toggle (the value can never be shown in clear). */
  revealable?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  /** Accessible name for the input when no `<label htmlFor>` is attached. */
  ariaLabel?: string;
  title?: string;
  /** Login mode only — defaults to `current-password`; secret mode is always `off`. */
  autoComplete?: string;
  /** Layout for the wrapper (flex / width). */
  className?: string;
  style?: React.CSSProperties;
  /** Typography / padding overrides for the inner input. */
  inputStyle?: React.CSSProperties;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  onBlur?: React.FocusEventHandler<HTMLInputElement>;
  onFocus?: React.FocusEventHandler<HTMLInputElement>;
}

export const SecretInput: React.FC<SecretInputProps> = ({
  value,
  onChange,
  mode = 'secret',
  revealable = true,
  disabled,
  readOnly,
  autoFocus,
  placeholder,
  ariaLabel,
  title,
  autoComplete,
  className,
  style,
  inputStyle,
  onKeyDown,
  onBlur,
  onFocus,
}) => {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  // Firefox fallback: the field is a real password input, so it stays
  // read-only until focused — a manager cannot write into a read-only field on
  // mount, and the first user focus unlocks typing.
  const [touched, setTouched] = useState(false);
  const maskable = canMaskText();
  const guardAutofill = mode === 'secret' && !maskable;

  const secretHint = mode === 'login' ? 'current-password' : 'off';
  const type: 'text' | 'password' =
    mode === 'login' ? (revealed ? 'text' : 'password') : maskable ? 'text' : revealed ? 'text' : 'password';
  const maskedByClass = mode === 'secret' && maskable && !revealed;
  const toggleLabel = t(revealed ? 'common.hideSecret' : 'common.showSecret');

  return (
    <div className={['secret-input', className].filter(Boolean).join(' ')} style={style}>
      <input
        className={['input', maskedByClass ? 'secret-mask' : ''].filter(Boolean).join(' ')}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        readOnly={readOnly || (guardAutofill && !touched)}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={ariaLabel}
        title={title}
        autoComplete={mode === 'login' ? (autoComplete ?? secretHint) : 'off'}
        spellCheck={false}
        data-lpignore="true"
        data-1p-ignore="true"
        data-bwignore="true"
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          if (guardAutofill && !touched) setTouched(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          // A revealed secret hides again as soon as focus leaves the field;
          // the toggle's mousedown preventDefault keeps focus here while
          // clicking the toggle itself.
          if (revealed) setRevealed(false);
          onBlur?.(e);
        }}
        style={{ ...inputStyle, ...(revealable ? { paddingRight: 'calc(36px * var(--font-scale, 1))' } : null) }}
      />
      {revealable && (
        <button
          type="button"
          className="secret-input-toggle"
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-pressed={revealed}
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setRevealed((v) => !v)}
        >
          {revealed ? <EyeOff size={ICON_SIZE.sm} aria-hidden="true" /> : <Eye size={ICON_SIZE.sm} aria-hidden="true" />}
        </button>
      )}
    </div>
  );
};
