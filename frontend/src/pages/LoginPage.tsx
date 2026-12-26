import React, { useState } from 'react';
import { Lock, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * Full-screen console login view. Rendered by the App-level gate when
 * GET /api/admin/auth/session reports webAuth active + unauthenticated.
 * The session itself is an HttpOnly cookie set by POST /api/admin/auth/login.
 */
// Username-only persistence — the password is never stored anywhere but memory.
const REMEMBER_KEY = 'ocr_login_username';

export const LoginPage: React.FC<{ onSuccess: () => void; expired?: boolean }> = ({ onSuccess, expired = false }) => {
  const { t } = useI18n();
  // Default to checked — un-checking is an explicit, per-visit choice.
  const [remember, setRemember] = useState(true);
  const [username, setUsername] = useState(() => localStorage.getItem(REMEMBER_KEY) || '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await api.login(username.trim(), password);
      if (remember) localStorage.setItem(REMEMBER_KEY, username.trim());
      onSuccess();
    } catch (err: any) {
      // Backend API messages are English by convention — localize at the UI
      // layer by status code; fall back to the raw message for the unexpected.
      if (err?.status === 429) {
        const m = /Retry in (\d+)s/.exec(err?.message || '');
        setError(m ? t('authLogin.locked').replace('{n}', m[1]) : t('authLogin.failed'));
      } else if (err?.status === 401) {
        setError(t('authLogin.failed'));
      } else {
        setError(err?.message || t('authLogin.failed'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        width: '100%', // body/#root are display:flex — without this the wrapper shrinks to content width and hugs left
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'var(--bg)',
        padding: '20px',
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="card"
        style={{ width: '360px', maxWidth: '100%', padding: '28px', display: 'flex', flexDirection: 'column', gap: '14px' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <ShieldCheck size={ICON_SIZE['2xl']} color="var(--accent)" />
          <div>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-xl)', lineHeight: 'var(--leading-24)', letterSpacing: 'var(--tracking-tight)' }}>{t('authLogin.title')}</div>
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('authLogin.subtitle')}</div>
          </div>
        </div>
        {/* Expiry notice, not an error: the session simply ran out (or the
            gateway restarted with a new cookie secret) while the console was
            open. The gate re-appears with this line so the form is not read as
            a first-time login. */}
        {expired && !error && (
          <div
            style={{
              fontSize: 'var(--text-xs)',
              color: 'var(--accent-amber)',
              lineHeight: 'var(--leading-normal)',
              padding: '8px 10px',
              borderRadius: '6px',
              border: '1px solid var(--divider)',
              background: 'var(--well-bg)',
            }}
          >
            {t('authLogin.expired')}
          </div>
        )}

        <div>
          <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
            {t('authLogin.username')}
          </label>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
            className="input"
          />
        </div>

        <div>
          <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
            {t('authLogin.password')}
          </label>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            className="input"
          />
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', cursor: 'pointer', userSelect: 'none' }}>
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => {
              setRemember(e.target.checked);
              // Un-checking clears the stored name right away, not on next submit.
              if (!e.target.checked) localStorage.removeItem(REMEMBER_KEY);
            }}
            style={{ accentColor: 'var(--accent)', width: '14px', height: '14px' }}
          />
          <span>{t('authLogin.remember')}</span>
        </label>

        {error && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              background: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              color: 'var(--accent-rose)',
              fontSize: 'var(--text-sm)',
            }}
          >
            {error}
          </div>
        )}

        <button className="btn btn-primary" type="submit" disabled={submitting || !username.trim() || !password}>
          <Lock size={ICON_SIZE['sm']} />
          <span>{submitting ? t('authLogin.submitting') : t('authLogin.submit')}</span>
        </button>
      </form>
    </div>
  );
};
