import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Globe, Key, Plug } from 'lucide-react';
import { Dialog } from './Dialog';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { opencodeApi, type PluginAuthType } from '../lib/api';
import { WebLoginDialog } from './WebLoginDialog';
import { ICON_SIZE } from '../lib/icon-size';
import { SecretInput } from './SecretInput';

type SavedResponse = Awaited<ReturnType<typeof opencodeApi.connectProvider>>;

/** Unified "add credential" entry point for every provider card (connected
 *  quick-add and catalog connect share it). The key form always renders; a
 *  plugin that declares console web-authorization additionally gets a method
 *  switch that hands over to the shared device-flow dialog. A plugin-declared
 *  authTypes array overrides both the tab ORDER and the default selection
 *  (first entry). Hosting this in ONE dialog keeps every future auth method a
 *  single-place change. */
export const AddCredentialDialog: React.FC<{
  providerId: string;
  providerName: string;
  /** Console web-login (plugin device flow) available alongside the key form. */
  webLogin?: boolean;
  webLoginSubmit?: boolean;
  /** Plugin-declared credential methods in display order (first = default). */
  authTypes?: PluginAuthType[];
  /** Plugin-provided, already-localized how-to hint for the key form
   *  ("where to get this key" / fallback-tab explanation). Optional. */
  keyHint?: string;
  /** Multi-credential store: the key lands as a NEW credential; single-key store: replaces. */
  multiCredential: boolean;
  /** Error surface: map a failed connect rejection to a localized message.
   *  Defaults to the raw message — pass the caller's reasonCode mapper. */
  formatError?: (err: unknown) => string;
  onClose: () => void;
  /** Key saved — the caller announces (added/updated/head-preserved) and refreshes. */
  onSaved: (res: SavedResponse) => void;
  /** Web-login / no-credential flow finished — the caller refreshes and reports
   *  the connect-time model fill. `fillWarning` is a NON-credential pull failure
   *  (the connection still stands), so it must reach the caller's announcer as
   *  data rather than disappear behind a narrower prop type. */
  onConnected: (fill?: { modelsFilled?: number; fillError?: string; fillWarning?: string; providerReEnabled?: boolean }) => void;
}> = ({ providerId, providerName, webLogin, webLoginSubmit, authTypes, keyHint, multiCredential, formatError, onClose, onSaved, onConnected }) => {
  const { t } = useI18n();
  // Ordered method list: plugin-declared authTypes wins (unknown entries and
  // unavailable ones filtered out); legacy fallback is key-first with the web
  // tab after it. The default selection is always the FIRST entry.
  const methods = useMemo<('key' | 'web' | 'none')[]>(() => {
    if (authTypes) {
      return authTypes
        .map((m) => (m === 'webLogin' ? 'web' : m) as 'key' | 'web' | 'none')
        .filter((m): m is 'key' | 'web' | 'none' => m === 'none' || m === 'key' || (m === 'web' && Boolean(webLogin)));
    }
    return webLogin ? ['key', 'web'] : ['key'];
  }, [authTypes, webLogin]);
  const [method, setMethod] = useState<'key' | 'web' | 'none'>(() => methods[0] ?? 'key');

  /**
   * Is this machine's plugin login usable RIGHT NOW?
   *
   * The no-credential door's only credential is the CLI login this machine holds,
   * so discovering it is missing only AFTER a click wastes the operator's time. The
   * console asks the plugin for a cheap stat and reports the answer up front.
   *
   * Two rules this check must obey, because it is a HINT and not a gate:
   * - it never blocks the door (a wrong guess must not close an escape hatch);
   * - it settles on its own, so a hanging request cannot leave the dialog stuck.
   */
  const [loginState, setLoginState] = useState<'idle' | 'checking' | 'ready' | 'missing'>('idle');
  const [loginCommand, setLoginCommand] = useState<string | undefined>(undefined);
  // Guards the START, not the result: putting the state in the dependency list made
  // the effect re-run on its own first setState, whose cleanup then cancelled the
  // in-flight request — the dialog sat on "checking" forever. It records WHICH
  // provider was checked, so the same mounted dialog reused for another provider
  // (the card under the modal changed) asks again instead of showing a stale verdict.
  const checkedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (method !== 'none' || checkedRef.current === providerId) return;
    checkedRef.current = providerId;
    setLoginCommand(undefined);
    setLoginState('checking');
    let cancelled = false;
    // A check that has not answered by then is treated as "unknown": better to show
    // nothing than to sit on a spinner the operator cannot get past.
    const giveUp = window.setTimeout(() => { if (!cancelled) setLoginState('idle'); }, 5000);
    const settle = (next: 'ready' | 'missing' | 'idle') => {
      window.clearTimeout(giveUp);
      if (!cancelled) setLoginState(next);
    };
    const api = opencodeApi as { localLoginStatus?: typeof opencodeApi.localLoginStatus };
    if (typeof api.localLoginStatus !== 'function') {
      // An older backend has no such route: say nothing rather than guess.
      settle('idle');
      return () => { cancelled = true; window.clearTimeout(giveUp); };
    }
    api
      .localLoginStatus(providerId)
      .then((r) => {
        if (!r?.supported) return settle('idle');
        setLoginCommand(r.command);
        settle(r.available ? 'ready' : 'missing');
      })
      .catch(() => settle('idle'));
    return () => { cancelled = true; window.clearTimeout(giveUp); };
  }, [method, providerId]);

  // Segmented method switch: same pill chrome as the catalog filter. Shared
  // by BOTH surfaces — the key form AND the web-login dialog render it, or a
  // web-first default would trap the user in the device-flow dialog.
  const renderMethodSwitch = () =>
    methods.length > 1 ? (
      <div style={{ display: 'inline-flex', border: '1px solid var(--card-border)', borderRadius: 8, overflow: 'hidden', alignSelf: 'flex-start' }}>
        {methods.map((m, i) => (
          <button
            key={m}
            style={{
              padding: '6px 14px',
              fontSize: 'var(--text-sm)',
              fontWeight: method === m ? 'var(--font-bold)' : 'var(--font-medium)',
              color: method === m ? 'var(--accent)' : 'var(--text-dim)',
              background: method === m ? 'var(--surface-hover)' : 'transparent',
              border: 'none',
              borderRight: i < methods.length - 1 ? '1px solid var(--card-border)' : 'none',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
            onClick={() => setMethod(m)}
          >
            {m === 'key' ? <Key size={ICON_SIZE['xs']} /> : m === 'web' ? <Globe size={ICON_SIZE['xs']} /> : null}
            <span>{m === 'key' ? t('op.connectMethodKey') : m === 'web' ? t('op.webLoginBtn') : t('op.connectMethodNone')}</span>
          </button>
        ))}
      </div>
    ) : null;
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** The browser door exists only when the plugin declares it. */
  const webAvailable = methods.includes('web');

  /** The `none` door: materialize the preset and let the plugin's own login serve it.
   *
   *  No fallback credential exists on this door, so a refusal means NOT connected.
   *  The dialog stays open with the reason and points at the two doors that do not
   *  need a working terminal login. */
  const connectWithoutCredential = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await opencodeApi.connectLocal(providerId);
      onConnected(res);
    } catch (err: any) {
      if (err?.reasonCode === 'local_login_unavailable') {
        // The backend refused on evidence from the plugin, so this is a verdict,
        // not a warning: say it plainly and point at the door that works.
        setError(t('op.connectLocalRefused'));
      } else {
        setError(formatError ? formatError(err) : err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  // Method switch to web login: hand the surface over to the dedicated
  // device-flow dialog (its own Dialog chrome — no nested-dialog tricks).
  if (method === 'web') {
    return (
      <WebLoginDialog
        providerId={providerId}
        providerName={providerName}
        submitSupported={Boolean(webLoginSubmit)}
        switcher={renderMethodSwitch()}
        onClose={onClose}
        onConnected={onConnected}
      />
    );
  }

  if (method === 'none' || (authTypes && methods.length === 0)) {
    // A plugin that owns its login needs no credential, but "connect" is still an
    // ACTION: the provider must materialize its def (and pull a catalog) before it
    // routes anything. Without this the tab was a paragraph of text — an operator
    // read the hint, saw no button, and stayed disconnected.
    const blocked = loginState === 'missing';
    return (
      <Dialog
        title={providerName}
        onClose={onClose}
        closeLabel={t('common.cancel')}
        width={480}
        footerRight={
          <button
            className="btn btn-sm btn-primary"
            // Only a request in flight disables this. The login check never does: it
            // is a heuristic (a file stat), and a wrong or hanging guess that greys
            // the button out would leave the operator with no way to connect at all.
            disabled={busy}
            title={blocked ? t('op.connectLocalNoLogin') : undefined}
            onClick={connectWithoutCredential}
          >
            <Plug size={ICON_SIZE['xs']} />
            <span>{t('op.connectBtn')}</span>
          </button>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {renderMethodSwitch()}
          {keyHint && (
            <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{keyHint}</p>
          )}
          {/* A hint, never a gate: unknown states show nothing at all. Suppressed
              once there is a real error — two copies of the same sentence read as a
              bug, and the error is the one that carries the verdict. */}
          {blocked && !error && (
            <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--accent-amber, #d97706)', lineHeight: 'var(--leading-snug)'}}>
              {t('op.connectLocalNoLoginInDialog')}
              {loginCommand && (
                <code style={{ display: 'block', marginTop: 4, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' }}>{loginCommand}</code>
              )}
            </p>
          )}
          {loginState === 'ready' && !error && (
            <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--accent-emerald)' }}>{t('op.loginReady')}</p>
          )}
          {error && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p style={{ color: 'var(--accent-rose)', fontSize: 'var(--text-sm)', margin: 0, lineHeight: 'var(--leading-snug)'}}>{error}</p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {/* The verdict may be wrong (this door's check is a heuristic), so the
                    operator must be able to overrule it — retry is the primary action.
                    The second action names the door it opens, and only when that door
                    exists (`methods`): most plugins have no browser sign-in at all. */}
                <button className="btn btn-sm" disabled={busy} onClick={connectWithoutCredential}>
                  <Plug size={ICON_SIZE['xs']} />
                  <span>{t('op.retryConnect')}</span>
                </button>
                {webAvailable && (
                  <button
                    className="btn btn-sm"
                    onClick={() => { setError(''); setMethod('web'); }}
                    title={t('op.switchMethodTip')}
                  >
                    <Globe size={ICON_SIZE['xs']} />
                    <span>{t('op.switchToWebLogin')}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </Dialog>
    );
  }

  const save = async () => {
    const trimmed = key.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    try {
      onSaved(await opencodeApi.connectProvider(providerId, trimmed));
    } catch (err) {
      setError(formatError ? formatError(err) : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={t(multiCredential ? 'op.addKeyCredential' : 'op.updateKey')}
      subtitle={providerName}
      onClose={onClose}
      closeLabel={t('common.cancel')}
      width={480}
      footerRight={
        <button className="btn btn-sm btn-primary" disabled={busy || !key.trim()} onClick={save}>
          <Check size={ICON_SIZE['xs']} />
          <span>{t(multiCredential ? 'op.saveKey' : 'op.updateKey')}</span>
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {renderMethodSwitch()}
        {/* Plugin knowledge: where this key comes from, or why the key tab is
            a fallback (workbuddy: web-login is the primary path). Content is
            plugin-provided and localized server-side, like the preset name. */}
        {keyHint && (
          <p style={{ display: 'flex', gap: 6, alignItems: 'flex-start', margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
            <Key size={ICON_SIZE['xs']} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
            <span>{keyHint}</span>
          </p>
        )}
        <SecretInput
          style={{ width: '100%' }}
          inputStyle={{ fontSize: 'var(--text-md)' }}
          placeholder={t(multiCredential ? 'op.addKeyPrompt' : 'op.updateKeyPrompt')}
          value={key}
          onChange={(value) => { setKey(value); setError(''); }}
          autoFocus
          onKeyDown={(e) => e.key === 'Enter' && save()}
        />
        {error && <p style={{ color: 'var(--accent-rose)', fontSize: 'var(--text-sm)', margin: 0 }}>{error}</p>}
      </div>
    </Dialog>
  );
};
