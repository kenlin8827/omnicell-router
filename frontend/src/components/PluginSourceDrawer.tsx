import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderGit2, Pencil, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';

import {
  OcApiError,
  opencodeApi,
  type PluginMarketSourceIndexState,
  type PluginMarketSourceScanOutcome,
  type PluginMarketSourceView,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Drawer } from '../components/Drawer';
import { Dialog } from '../components/Dialog';
import { FONT_MONO } from '../lib/fonts';
import { CAN_MASK_TEXT } from '../lib/secret-mask';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * Plugin SOURCES (ADR-0037 §9/§10).
 *
 * A source is a SCOPE first and a token second. `target` names where to
 * look — `owner`, `owner/repo` or `owner/pattern*` — and `token` is an OPTIONAL
 * field on that same row: empty means "public repositories only", which is what
 * makes adding a repository work without pasting a secret.
 *
 * THREE surfaces, one per verb, and each lands where its subject is:
 *
 *  - the SYNC is the drawer's `headerActions` — it is the verb that produces
 *    this whole list, so it belongs beside the title, not under it (the harness
 *    sources drawer made the same move for the same reason);
 *  - the LIST is the body: one row per source carrying the outcome of the LAST
 *    scan, painted on the row that can be fixed;
 *  - ADD and EDIT are one DIALOG with a footer. Two fields and a secret deserve
 *    a Save that sits under all of them, and the inline variant put the token
 *    under the button — a form whose verb comes before its last field.
 *
 * There is deliberately no "verify this repository" panel. The scan already asks
 * GitHub once per SOURCE and reports, per source, whether it was refused (`401`
 * expired, `404` not visible to this token); that verdict rides WITH the
 * index (`sourceIndexState().sources`), so it survives a reload. A separate probe
 * over a hand-typed `owner/repo` answered a DIFFERENT question — the market's
 * saved token, not this row's — and charged a round trip the sync had
 * already paid for.
 *
 * `target` identifies the row being edited and the dialog's scope field is
 * EDITABLE — a rename keeps `addedAt`, the label and the token (which the
 * console can never show, so remove + add would mean re-pasting a secret nobody
 * can read back). Colliding with another row is refused at the API boundary.
 */

const LABEL: React.CSSProperties = {
  display: 'block',
  marginBottom: 4,
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-medium)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
};
const HINT: React.CSSProperties = {
  margin: '6px 0 0',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
};
const SOURCE_ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
  padding: '10px 12px',
  background: 'var(--card-bg)',
  border: '1px solid var(--card-border)',
  borderRadius: 8,
};
const FIELD: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 };
const ROW_LINE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  marginTop: 3,
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
};
/** One scan verdict line under a row: dim for a good scan, rose for a refusal. */
const SCAN_LINE: React.CSSProperties = {
  display: 'flex',
  gap: 6,
  alignItems: 'flex-start',
  marginTop: 4,
  fontSize: 'var(--text-xs)',
  lineHeight: 'var(--leading-normal)',
  color: 'var(--text-dim)',
};
const SECTION_SUMMARY: React.CSSProperties = {
  padding: '10px 12px',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
  background: 'var(--bg-elev)',
  border: '1px solid var(--divider)',
  borderRadius: 8,
};

/** Which dialog is open. In EDIT mode `target` is the row's CURRENT scope (the
 *  identity the request is keyed on) and `nextTarget` is the scope it should
 *  carry afterwards; `authenticated` says whether the row already HAS a
 *  token — a public row must get a usable token box, one with a token may
 *  only replace or clear. */
interface SourceForm {
  mode: 'add' | 'edit';
  target: string;
  nextTarget: string;
  label: string;
  token: string;
  clearToken: boolean;
  authenticated: boolean;
}

export const PluginSourceDrawer: React.FC<{ onClose: () => void; onChanged?: () => void }> = ({
  onClose,
  onChanged,
}) => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();

  const [sources, setSources] = useState<PluginMarketSourceView[]>([]);
  const [sourceIndex, setSourceIndex] = useState<PluginMarketSourceIndexState | null>(null);
  /** Per-source outcome of the LAST scan, keyed by `target`. Read from the index
   *  on mount (so it survives a reload) and replaced by every sync answer. */
  const [outcomes, setOutcomes] = useState<PluginMarketSourceScanOutcome[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  /** The one add/edit form. `null` = no dialog. */
  const [form, setForm] = useState<SourceForm | null>(null);
  /** A token-bearing edit REPLACES it: the old value is never shown,
   *  so the operator has to say so explicitly before the box is enabled. */
  const [replacingToken, setReplacingToken] = useState(false);

  const scanByTarget = useMemo(() => {
    const map = new Map<string, PluginMarketSourceScanOutcome>();
    for (const row of outcomes) map.set(row.target.toLowerCase(), row);
    return map;
  }, [outcomes]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [sourceList, indexState] = await Promise.all([
        opencodeApi.getPluginMarketSources(),
        opencodeApi.getPluginMarketSourceIndex().catch(() => null),
      ]);
      setSources(sourceList.sources ?? []);
      setSourceIndex(indexState);
      setOutcomes(indexState?.sources ?? []);
    } catch {
      setSources([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openAdd = (): void => {
    setReplacingToken(false);
    setForm({ mode: 'add', target: '', nextTarget: '', label: '', token: '', clearToken: false, authenticated: false });
  };

  const openEdit = (row: PluginMarketSourceView): void => {
    setReplacingToken(false);
    setForm({
      mode: 'edit',
      target: row.target,
      nextTarget: row.target,
      label: row.label ?? '',
      token: '',
      clearToken: false,
      authenticated: row.authenticated,
    });
  };

  const sync = async (): Promise<void> => {
    setSyncing(true);
    try {
      const state = await opencodeApi.refreshPluginMarketSourceIndex();
      setSourceIndex(state);
      setOutcomes(state.sources ?? []);
      toast.success(
        t('pluginMarket.sourceSynced', { found: String(state.count ?? 0), scanned: String(state.scanned ?? 0) })
      );
      onChanged?.();
    } catch (err) {
      // A REFUSED run (every source unreadable) still names each source: paint
      // those rows so the failure lands where it can be fixed, not only in a
      // toast that scrolls away.
      const body = err instanceof OcApiError ? (err.body as { sources?: PluginMarketSourceScanOutcome[] }) : undefined;
      if (Array.isArray(body?.sources) && body.sources.length > 0) setOutcomes(body.sources);
      toast.error(`${t('pluginMarket.sourceSyncFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  };

  const saveForm = async (): Promise<void> => {
    if (!form) return;
    const scope = form.mode === 'add' ? form.target : form.nextTarget;
    if (!scope.trim()) {
      toast.warning(t('pluginMarket.sourceTargetRequired'));
      return;
    }
    // The label is REQUIRED (ADR-0037 §9): it is the name every card of this
    // source prints. A blank one is refused by the backend; validate it here so
    // the operator gets the message without a round trip.
    const label = form.label.trim();
    if (!label) {
      toast.warning(t('pluginMarket.sourceLabelRequired'));
      return;
    }
    // The identity a mutation is keyed on, and the busy marker that belongs to
    // it — the dialog, not a row, since this is the only request it can send.
    const key = form.mode === 'add' ? 'add' : form.target;
    const wasEdit = form.mode === 'edit';
    const renamed = wasEdit && scope.trim().toLowerCase() !== form.target.toLowerCase();
    const credentialsChanged = wasEdit && Boolean(form.token.trim() || form.clearToken);
    setBusy(key);
    try {
      const res = wasEdit
        ? await opencodeApi.updatePluginMarketSource({
            target: form.target,
            // Omitted when unchanged, so a label-only save never implies a rename.
            ...(renamed ? { nextTarget: scope.trim() } : {}),
            // Required (checked above), so it is always sent.
            label,
            // `undefined` = keep. The console never received the value, so an
            // untouched box must not be read as "clear".
            ...(form.token.trim() ? { token: form.token } : form.clearToken ? { token: null } : {}),
          })
        : await opencodeApi.addPluginMarketSource({
            target: scope,
            label,
            ...(form.token.trim() ? { token: form.token } : {}),
          });
      setSources(res.sources ?? []);
      if (wasEdit && (renamed || credentialsChanged)) {
        // The last scan described the OLD token / scope: drop the verdict so
        // it reads "not scanned yet" instead of a stale success or failure. A
        // LABEL-only save changes neither, so the verdict is still true and
        // must stay — nothing is re-scanned to replace it.
        const dropped = [form.target, scope.trim()].map((value) => value.toLowerCase());
        setOutcomes((prev) => prev.filter((entry) => !dropped.includes(entry.target.toLowerCase())));
      }
      setForm(null);
      onChanged?.();
      toast.success(t(wasEdit ? 'pluginMarket.sourceEditOk' : 'pluginMarket.sourceAdded'));
      // A save that changes what a scan READS (a new source, a changed scope, a
      // replaced or cleared token) leaves the index describing fields that no
      // longer exist. Run the SAME Sync verb once, in the background, so the
      // just-saved scope shows its repositories without a second click.
      if (!wasEdit || renamed || credentialsChanged) void sync();
    } catch (err) {
      const prefix = t(wasEdit ? 'pluginMarket.sourceEditFail' : 'pluginMarket.sourceAddFail');
      toast.error(`${prefix}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (row: PluginMarketSourceView): Promise<void> => {
    // A row carrying a PAT is the only irreversible delete here (the value is
    // never shown again), so that one asks first; a public scope is re-addable.
    if (row.authenticated) {
      const confirmed = await confirmDialog({
        title: t('pluginMarket.sourceRemoveConfirm', { target: row.target }),
        description: t('pluginMarket.sourceRemoveConfirmDetail'),
        danger: true,
        confirmLabel: t('pluginMarket.sourceRemove'),
      });
      if (!confirmed) return;
    }
    setBusy(row.target);
    try {
      const res = await opencodeApi.removePluginMarketSource(row.target);
      setSources(res.sources ?? []);
      setOutcomes((prev) => prev.filter((entry) => entry.target.toLowerCase() !== row.target.toLowerCase()));
      // The backend PRUNED the index with the row (§9), so the summary line must
      // not keep describing the larger list the deleted scope used to justify —
      // and removing the last source leaves no index at all.
      const state = await opencodeApi.getPluginMarketSourceIndex().catch(() => null);
      setSourceIndex(state);
      if (state) setOutcomes(state.sources ?? []);
      onChanged?.();
      toast.success(t('pluginMarket.sourceRemoved'));
    } catch (err) {
      toast.error(`${t('pluginMarket.sourceRemoveFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  /** One line for the whole scan: what it produced, when, and what it had to
   *  skip. Absent index = "not synced yet", never a fake zero. */
  const scanSummary = ((): string => {
    if (syncing) return t('pluginMarket.sourceSyncing');
    if (sourceIndex?.state === 'ready') {
      const parts = [
        t('pluginMarket.sourceSyncSummary', {
          found: String(sourceIndex.count ?? 0),
          scanned: String(sourceIndex.scanned ?? 0),
        }),
      ];
      if ((sourceIndex.notPlugins ?? 0) > 0) parts.push(t('pluginMarket.sourceSyncNotPlugins', { n: sourceIndex.notPlugins ?? 0 }));
      if (sourceIndex.builtAt) {
        parts.push(t('pluginMarket.sourceSyncAt', { time: new Date(sourceIndex.builtAt).toLocaleString() }));
      }
      return parts.join(' · ');
    }
    return sources.length === 0 ? t('pluginMarket.sourceListEmpty') : t('pluginMarket.sourceSyncNotBuilt');
  })();

  const syncButton = (
    <button
      type="button"
      className="btn btn-sm"
      onClick={() => void sync()}
      disabled={syncing || sources.length === 0}
      title={sources.length === 0 ? t('pluginMarket.sourceListEmpty') : t('pluginMarket.sourceSyncHint')}
    >
      <RefreshCw size={ICON_SIZE['sm']} aria-hidden style={syncing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
      {syncing ? t('pluginMarket.sourceSyncing') : t('pluginMarket.sourceSync')}
    </button>
  );

  return (
    <Drawer
      title={t('pluginMarket.sourceTitle')}
      subtitle={t('pluginMarket.sourceSubtitle')}
      headerActions={syncButton}
      onClose={onClose}
      closeLabel={t('common.close')}
      width="min(680px, 94vw)"
    >
      <p style={{ margin: 0, ...HINT }}>{t('pluginMarket.sourceDesc')}</p>

      <div style={SECTION_SUMMARY}>{scanSummary}</div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)'}}>
            {t('pluginMarket.sourceListTitle')}
          </div>
          <div style={{ ...HINT, marginTop: 2 }}>{t('pluginMarket.sourceListDesc')}</div>
        </div>
        <button type="button" className="btn btn-sm btn-primary" onClick={openAdd} disabled={syncing || form !== null}>
          <Plus size={ICON_SIZE['xs']} aria-hidden />
          {t('pluginMarket.sourceAdd')}
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {sources.length === 0 ? (
          <div style={{ ...SOURCE_ROW, color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
            <FolderGit2 size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginMarket.sourceListEmpty')}
          </div>
        ) : (
          sources.map((row) => {
            const scan = scanByTarget.get(row.target.toLowerCase());
            const busyRow = busy === row.target;
            return (
              <div key={row.target} style={SOURCE_ROW}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontFamily: FONT_MONO,
                      fontSize: 'var(--text-sm)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {row.target}
                  </div>
                  <div style={ROW_LINE}>
                    {row.label ? <span>{row.label}</span> : null}
                    {/* The token is a FIELD of the row, so the row says
                        whether it has one — a row without one is not a broken
                        row, it is a public source. */}
                    <span
                      className="badge"
                      title={t(row.authenticated ? 'pluginMarket.sourceAuthHint' : 'pluginMarket.sourcePublicHint')}
                    >
                      {t(row.authenticated ? 'pluginMarket.sourceAuth' : 'pluginMarket.sourcePublic')}
                    </span>
                    {row.hint ? <span style={{ fontFamily: FONT_MONO }}>{row.hint}</span> : null}
                  </div>
                  {/* The row's own verdict from the last scan: which of MY
                      sources cannot be read, and why. */}
                  {scan ? (
                    scan.error ? (
                      <div style={{ ...SCAN_LINE, color: 'var(--accent-rose)' }}>
                        <TriangleAlert size={ICON_SIZE['xs']} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
                        <span>{scan.error}</span>
                      </div>
                    ) : (
                      <>
                        <div style={SCAN_LINE}>
                          {t('pluginMarket.sourceScanOk', {
                            scanned: String(scan.scanned),
                            found: String(scan.found),
                          })}
                          {scan.notPlugins > 0 ? ` · ${t('pluginMarket.sourceScanNotPlugins', { n: scan.notPlugins })}` : ''}
                        </div>
                        {/* A 403 is NOT "no manifest": the repository was listed
                            but could not be read. Naming the count (and a couple
                            of names) is what turns this from a mystery into a
                            "grant Contents: Read-only" task. */}
                        {(scan.forbidden ?? 0) > 0 ? (
                          <div
                            style={{ ...SCAN_LINE, color: 'var(--accent-amber)' }}
                            title={(scan.forbiddenRepos ?? []).join('\n')}
                          >
                            <TriangleAlert size={ICON_SIZE['xs']} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
                            <span>
                              {t('pluginMarket.sourceScanForbidden', { n: scan.forbidden ?? 0 })}
                              {scan.forbiddenRepos && scan.forbiddenRepos.length > 0
                                ? ` (${scan.forbiddenRepos.slice(0, 3).join(', ')}${scan.forbiddenRepos.length > 3 ? '…' : ''})`
                                : ''}
                            </span>
                          </div>
                        ) : null}
                      </>
                    )
                  ) : sourceIndex?.state === 'ready' ? (
                    <div style={SCAN_LINE}>{t('pluginMarket.sourceScanNever')}</div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openEdit(row)}
                  disabled={busyRow || syncing || form !== null}
                  title={t('pluginMarket.sourceEdit')}
                  aria-label={t('pluginMarket.sourceEdit')}
                >
                  <Pencil size={ICON_SIZE['xs']} aria-hidden />
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => void remove(row)}
                  disabled={busyRow || syncing || form !== null}
                  title={t('pluginMarket.sourceRemove')}
                  aria-label={t('pluginMarket.sourceRemove')}
                >
                  <Trash2 size={ICON_SIZE['xs']} aria-hidden />
                </button>
              </div>
            );
          })
        )}
      </div>

      {form ? (
        <Dialog
          title={t(form.mode === 'add' ? 'pluginMarket.sourceAddTitle' : 'pluginMarket.sourceEditTitle')}
          subtitle={t('pluginMarket.sourceFormHint')}
          onClose={() => setForm(null)}
          closeLabel={t('common.cancel')}
          closeDisabled={busy !== null}
          width={520}
          footerRight={
            <>
              <button type="button" className="btn" onClick={() => setForm(null)} disabled={busy !== null}>
                {t('common.cancel')}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void saveForm()} disabled={busy !== null}>
                {busy !== null ? t('pluginMarket.sourceSaving') : t('common.save')}
              </button>
            </>
          }
        >
          {form.mode === 'add' ? (
            <div style={FIELD}>
              <label style={{ ...LABEL, marginBottom: 0 }}>{t('pluginMarket.sourceTarget')}</label>
              {/* Every control in this dialog opts OUT of browser / password-manager
                  autofill: a plugin source form is not a login, so a filled-in
                  "username" or a "save this password?" bubble is noise over a
                  scope string. See the token box below for the strictest case. */}
              <input
                className="input"
                style={{ width: '100%', fontFamily: FONT_MONO }}
                placeholder={t('pluginMarket.sourceTargetPlaceholder')}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                value={form.target}
                onChange={(e) => setForm({ ...form, target: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveForm();
                }}
              />
              <div style={{ ...HINT, marginTop: 0 }}>{t('pluginMarket.sourceTargetHint')}</div>
            </div>
          ) : (
            // The scope IS editable: a rename keeps the row's `addedAt` and its
            // token (which the console cannot show, so remove + add would mean
            // re-pasting a secret nobody can read back).
            <div style={FIELD}>
              <label style={{ ...LABEL, marginBottom: 0 }}>{t('pluginMarket.sourceTarget')}</label>
              <input
                className="input"
                style={{ width: '100%', fontFamily: FONT_MONO }}
                placeholder={t('pluginMarket.sourceTargetPlaceholder')}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                value={form.nextTarget}
                onChange={(e) => setForm({ ...form, nextTarget: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveForm();
                }}
              />
              <div style={{ ...HINT, marginTop: 0 }}>{t('pluginMarket.sourceTargetRenameHint')}</div>
            </div>
          )}

          <div style={FIELD}>
            <label style={{ ...LABEL, marginBottom: 0 }}>{t('pluginMarket.sourceLabel')}</label>
            <input
              className="input"
              style={{ width: '100%' }}
              placeholder={t('pluginMarket.sourceLabelPlaceholder')}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveForm();
              }}
            />
            <div style={{ ...HINT, marginTop: 0 }}>{t('pluginMarket.sourceLabelRequired')}</div>
          </div>

          <div style={FIELD}>
            <label style={{ ...LABEL, marginBottom: 0 }}>{t('pluginMarket.sourceToken')}</label>
            <input
              className="input secret-mask"
              // `type="password"` is unusable here: Chrome (and any manager on the
              // same heuristic) treats it as a login field even with
              // `autoComplete="new-password"` — it prefills a saved site credential
              // on mount and drapes "save / generate password" over the box. No
              // autocomplete value suppresses that; not being a password field is
              // the only reliable lever, `.secret-mask` doing the masking (the
              // ProvidersPage re-auth gate uses the same recipe). A browser that cannot
              // mask a text input keeps a real password field instead of showing
              // the PAT in clear.
              type={CAN_MASK_TEXT ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              style={{ width: '100%', fontFamily: FONT_MONO }}
              // A stored value is never echoed, so an EXISTING token can
              // only be replaced or cleared — its box starts out inert. A row
              // with no token has nothing to protect: the box is simply a
              // token field.
              disabled={form.authenticated && !replacingToken && !form.clearToken}
              placeholder={t(
                form.authenticated && !replacingToken
                  ? 'pluginMarket.sourceTokenKeep'
                  : 'pluginMarket.sourceTokenPlaceholder'
              )}
              value={form.token}
              onChange={(e) => setForm({ ...form, token: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveForm();
              }}
            />
            <div style={{ ...HINT, marginTop: 0 }}>{t('pluginMarket.sourceTokenHint')}</div>
            {/* Both boxes describe a token that EXISTS; without one there is
                nothing to clear and nothing to replace. */}
            {form.mode === 'edit' && form.authenticated ? (
              <label
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
              >
                <input
                  type="checkbox"
                  autoComplete="off"
                  checked={form.clearToken}
                  onChange={(e) => {
                    setForm({ ...form, clearToken: e.target.checked, token: '' });
                    if (e.target.checked) setReplacingToken(false);
                  }}
                />
                {t('pluginMarket.sourceTokenClear')}
              </label>
            ) : null}
            {form.mode === 'edit' && form.authenticated && !form.clearToken ? (
              <label
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
              >
                <input
                  type="checkbox"
                  autoComplete="off"
                  checked={replacingToken}
                  onChange={(e) => {
                    setReplacingToken(e.target.checked);
                    if (!e.target.checked) setForm({ ...form, token: '' });
                  }}
                />
                {t('pluginMarket.sourceTokenReplace')}
              </label>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </Drawer>
  );
};
