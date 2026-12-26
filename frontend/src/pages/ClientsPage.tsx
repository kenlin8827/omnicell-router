import React, { useEffect } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { Terminal, LayoutGrid, List, ArrowUpRight, RefreshCw, Check, Copy, AlertTriangle } from 'lucide-react';
import { SegGroup } from '../components/SegGroup';
import { PluginConfigDrawer } from '../components/PluginConfigDrawer';
import { copyToClipboard } from '../lib/clipboard';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useClientsCore } from './clients/useClientsCore';
import { ClientsConfigTab } from './clients/ClientsConfigTab';
import { ClientsProxyTab } from './clients/ClientsProxyTab';
import { ClientsManualTab } from './clients/ClientsManualTab';
import { clientsDetailPath, clientsTabPath, isClientsTab, type ClientsTab } from './clients/shared';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * Route guard for the clients page: a bare `/clients` or an unknown segment
 * lands on `/clients/config` (`replace`, so Back never bounces through the
 * redirect). The check happens BEFORE the page renders, so a bad deep link
 * never mounts `useClientsCore` and never starts the roster/status fetches it
 * would immediately discard.
 */
export const ClientsRoute: React.FC = () => {
  const { tab, clientId } = useParams();
  if (!isClientsTab(tab)) return <Navigate to={clientsTabPath('config')} replace />;
  return <ClientsPage tab={tab} clientId={clientId} />;
};

/**
 * Clients page shell — the access-mode tab is a ROUTE: `/clients/config`
 * (config-writing hooks), `/clients/proxy` (ingress-proxy hooks) and
 * `/clients/manual` (the manual hookup guide). An optional third segment is
 * the drilled-in client (`/clients/config/omp`), so a detail card is a deep
 * link too and Back returns to the roster instead of leaving the page.
 *
 * Data owns the URL's claim: the controller verifies `:clientId` against a
 * LOADED roster before exposing `focusedClient`, and THIS shell corrects a
 * wrong tab / unknown id with `replace`. Every draft, effect and handler
 * still lives in ONE `useClientsCore` instance called here — the three tab
 * components are pure render over that controller — so a route change (same
 * element) never drops a draft or a filter.
 */
export const ClientsPage: React.FC<{ tab: ClientsTab; clientId?: string }> = ({ tab, clientId }) => {
  const { t } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();

  const core = useClientsCore(tab, clientId ?? null);
  const {
    clients,
    loading,
    refreshing,
    checkingUpdates,
    handleCheckUpdates,
    loadClients,
    viewMode,
    setViewMode,
    focusedClient,
    actionNotice,
    actionNoticeCopy,
    followSync,
    retryFollowSync,
    advancedPlugin,
    setAdvancedPlugin,
    adapterModal,
    rosterReady,
    detailOwner,
    detailClient,
  } = core;

  /** A deep-linked detail cannot be verified until the first roster load. Show
   *  a plain loading placeholder meanwhile — painting the roster chrome for
   *  one frame and then hiding it when the detail resolves is a visible flicker
   *  on a slow gateway. */
  const awaitingDetail = Boolean(clientId) && !rosterReady;

  /** Roster-scoped header actions. The manual tab has no roster, and a
   *  drilled-in detail owns the whole area, so neither offers them. Refresh is
   *  NOT in this set: the detail reads its own facts (hooked state, version,
   *  update badge) off the same roster, so re-reading it there is meaningful. */
  const rosterChromeVisible = !focusedClient && !awaitingDetail && tab !== 'manual';

  /** ONE place decides whether the URL is lying, and only AFTER the first
   *  roster load: an empty array before that is not evidence a client is
   *  gone. Unknown id -> back to its tab's roster; a client whose `hookKind`
   *  belongs to the OTHER roster -> keep the detail but fix the tab segment
   *  (`replace`, so Back never bounces through the correction). Both tabs
   *  use the same path family, so proxy details deep-link exactly like config
   *  ones. `manual` owns no roster: a client id there resolves to its owner. */
  useEffect(() => {
    if (!clientId || !rosterReady) return;
    if (!detailClient) {
      navigate(clientsTabPath(tab), { replace: true });
      return;
    }
    if (detailOwner && detailOwner !== tab) navigate(clientsDetailPath(detailOwner, detailClient.name), { replace: true });
  }, [clientId, tab, rosterReady, detailClient, detailOwner, navigate]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%', minHeight: 0 }}>
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div className="card-header">
          <div className="card-title">
            <Terminal size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('clients.title')}</span>
            {/* Hooked/total over the roster the active access-mode tab shows
                (config + proxy); manual hookup has no roster and shows none. */}
            {tab !== 'manual' && (() => {
              const roster = clients.filter(c => (tab === 'proxy' ? c.hookKind !== 'config' : c.hookKind === 'config'));
              const hooked = roster.filter(c => c.hooked).length;
              return (
                // A count is not a verdict: 0 hooked / 10 total painted in the
                // success hue claims the opposite of what it says, so the
                // neutral outline carries the zero case.
                <span className={`badge ${hooked > 0 ? 'badge-success' : 'client-idle'}`} style={{ marginLeft: '10px' }}>
                  {t('clients.hookedCount', { hooked, total: roster.length })}
                </span>
              );
            })()}
          </div>
          <div style={{ display: 'flex', alignItems: 'stretch', gap: '8px' }}>
            {rosterChromeVisible && (
              <SegGroup
                value={viewMode}
                onChange={v => setViewMode(v as 'list' | 'card')}
                size="md"
                options={[
                  { value: 'card', icon: <LayoutGrid size={ICON_SIZE['sm']} aria-hidden />, label: t('clients.viewCard'), title: t('clients.viewCard') },
                  { value: 'list', icon: <List size={ICON_SIZE['sm']} aria-hidden />, label: t('clients.viewList'), title: t('clients.viewList') },
                ]}
              />
            )}
            {/* Whole-roster action (all declared release sources, hooked
                first) whose result is a global count plus per-row badges:
                neither surface exists while a detail card fills the page. */}
            {rosterChromeVisible && (
              <button className="btn btn-sm" onClick={handleCheckUpdates} disabled={loading || refreshing || checkingUpdates} title={t('clients.checkUpdatesTip')}>
                <ArrowUpRight size={ICON_SIZE['xs']} style={checkingUpdates ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                <span>{t(checkingUpdates ? 'clients.checkingUpdates' : 'clients.checkUpdates')}</span>
              </button>
            )}
            <button className="btn btn-sm" onClick={() => loadClients(true)} disabled={loading || refreshing}>
              <RefreshCw size={ICON_SIZE['xs']} style={refreshing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              <span>{t('clients.refresh')}</span>
            </button>
          </div>
        </div>

        {actionNotice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-emerald) 30%, transparent)', color: 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
            <Check size={ICON_SIZE['md']} />
            <span>{actionNotice}</span>
            {actionNoticeCopy && (
              <button
                className="btn btn-sm"
                onClick={() =>
                  void copyToClipboard(actionNoticeCopy.text).then((ok) =>
                    ok ? toast.success(t('common.copied')) : toast.error(t('common.copyFailed'))
                  )
                }
                style={{ marginLeft: 'auto', flexShrink: 0 }}
              >
                <Copy size={ICON_SIZE['xs']} />
                <span>{actionNoticeCopy.label}</span>
              </button>
            )}
          </div>
        )}

        {(followSync.pending.length > 0 || followSync.failed.length > 0) && (
          <div style={{
            padding: '10px 14px',
            borderRadius: '8px',
            background: followSync.failed.length > 0
              ? 'color-mix(in srgb, var(--accent-rose) 12%, transparent)'
              : 'color-mix(in srgb, var(--accent-amber) 12%, transparent)',
            border: followSync.failed.length > 0
              ? '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)'
              : '1px solid color-mix(in srgb, var(--accent-amber) 30%, transparent)',
            color: followSync.failed.length > 0 ? 'var(--accent-rose)' : 'var(--accent-amber)',
            fontSize: 'var(--text-md)',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            marginBottom: '16px',
            flexWrap: 'wrap',
          }}>
            <AlertTriangle size={ICON_SIZE['md']} />
            <span style={{ flex: 1, minWidth: 0 }}>
              {followSync.failed.length > 0 && followSync.pending.length > 0
                ? t('clients.followSyncBannerMixed', { pending: followSync.pending.length, failed: followSync.failed.length })
                : followSync.failed.length > 0
                  ? t('clients.followSyncBannerFailed', { n: followSync.failed.length })
                  : t('clients.followSyncPending', { n: followSync.pending.length })}
            </span>
            <button className="btn btn-sm" onClick={() => retryFollowSync()} disabled={loading}>
              <RefreshCw size={ICON_SIZE['xs']} />
              <span>{t('clients.followSyncNow')}</span>
            </button>
          </div>
        )}

        {/* Access-mode tabs — three ways in: written config (token hook),
            transparent MITM proxy, or a manual baseURL+key hookup. Each tab is
            its own ROUTE (`/clients/config|proxy|manual`), so refresh, Back and
            a deep link keep the view; the strip is hidden once drilled into a
            client: switching rosters would orphan the detail. */}
        {!focusedClient && !awaitingDetail && (
          <div style={{ marginBottom: '12px' }}>
            <SegGroup
              size="lg"
              value={tab}
              onChange={v => { if (v !== tab) navigate(clientsTabPath(v as ClientsTab)); }}
              options={[
                { value: 'config', label: t('clients.tabHook') },
                { value: 'proxy', label: t('clients.tabProxy') },
                { value: 'manual', label: t('clients.tabManual') },
              ]}
            />
          </div>
        )}

        {awaitingDetail && (
          <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
            <RefreshCw size={ICON_SIZE['md']} style={{ animation: 'ocr-spin 0.8s linear infinite', verticalAlign: '-3px', marginRight: 8 }} />
            {t('common.loading')}
          </div>
        )}
        {!awaitingDetail && tab === 'config' && <ClientsConfigTab core={core} />}
        {!awaitingDetail && tab === 'proxy' && <ClientsProxyTab core={core} />}
        {!awaitingDetail && tab === 'manual' && <ClientsManualTab core={core} />}
      </div>
      {advancedPlugin ? (
        <PluginConfigDrawer
          plugin={advancedPlugin}
          cardClientName={clients.find((c) => c.catalogPlugin === advancedPlugin.id)?.displayName}
          onClose={() => setAdvancedPlugin(null)}
          showClientsGuide={false}
        />
      ) : null}
      {adapterModal}
    </div>
  );
};
