/**
 * Proxy core panel — the managed-core half of the outbound proxy capability. It
 * is a component, not a page: EgressPage renders it below its mode selector
 * when the selected mode is `mihomo`, and retired addresses (`/proxy/clash`,
 * `/proxy-clash`, `/proxy/egress/clash/*`) redirect there (ADR-0022 amendment).
 * It owns the sidecar lifecycle, subscriptions, nodes, rules and connectivity
 * checks; the outbound endpoint selection itself stays on EgressPage, and the
 * model-scoped patterns on EgressPatternsPage.
 *
 * The shell only guards loading, renders the navigation rail and the live-node
 * pill; every tab is its own component under `./mihomo/`, sharing state through
 * the controller in `./mihomo/useMihomoPanelController`.
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { Globe, Layers, LayoutDashboard, Network, Rss, ScrollText, SlidersHorizontal, Terminal } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { useMihomoPanelController } from './mihomo/useMihomoPanelController';
import { MihomoPanelContext } from './mihomo/context';
import type { ProxyMode, Tab } from './mihomo/shared';
import { DashboardTab } from './mihomo/DashboardTab';
import { GeneralTab } from './mihomo/GeneralTab';
import { GroupsTab } from './mihomo/GroupsTab';
import { SubscriptionsTab } from './mihomo/SubscriptionsTab';
import { NodesTab } from './mihomo/NodesTab';
import { RulesTab } from './mihomo/RulesTab';
import { LogsTab } from './mihomo/LogsTab';
import { DnsTab } from './mihomo/DnsTab';
import { ICON_SIZE } from '../../lib/icon-size';

type ProxyModeProp = ProxyMode;

/** The Mihomo scope's sections, rendered as a vertical menu (a section switch
 *  is navigation, not a second tab strip under the page's own tabs). */
const SUB_TABS: { value: Tab; icon: React.ReactNode; labelKey: string }[] = [
  { value: 'dashboard', icon: <LayoutDashboard size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabDashboard' },
  { value: 'general', icon: <SlidersHorizontal size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabGeneral' },
  { value: 'subscriptions', icon: <Rss size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabSubscriptions' },
  { value: 'groups', icon: <Layers size={ICON_SIZE['sm']} />, labelKey: 'proxy.proxyGroupsTitle' },
  { value: 'nodes', icon: <Network size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabNodes' },
  { value: 'rules', icon: <ScrollText size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabRules' },
  { value: 'dns', icon: <Globe size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabDns' },
  { value: 'logs', icon: <Terminal size={ICON_SIZE['sm']} />, labelKey: 'proxy.tabLogs' },
];

/** `mode` is the OUTBOUND mode the hosting page has selected (its draft, not
 *  the last saved value): the panel's polling cadence and the auto-start
 *  default follow the selector the operator is looking at, so a mode switch
 *  takes effect in the panel before the page is saved. Omitted = read from the
 *  panel's own config snapshot (tests and any future standalone use).
 *  `headerSlot` is the hosting card-header's status slot: the pill portals
 *  there so it sits right-aligned beside the page controls; without one
 *  (standalone use) it renders in its own row above the panel. */
export const MihomoPanel: React.FC<{ mode?: ProxyModeProp; headerSlot?: HTMLElement | null }> = ({ mode: modeProp, headerSlot }) => {
  const { t: tContext } = useI18n();
  const controller = useMihomoPanelController(modeProp);
  const { t, loading, proxy, coreReady, currentNode, currentReading, groupType, jumpToCurrentNode, tab, setTab } = controller;

  if (loading || !proxy) {
    return <div style={{ color: 'var(--text-dim)' }}>{tContext('common.loading')}</div>;
  }

  // The node actually in use, on every scope: a micro-label pill instead of a
  // settings row, and clicking it anchors to that row in the list — "which node
  // am I on" is answerable without opening a tab.
  const currentPill = coreReady ? (
    <button type="button" className="current-node" onClick={() => jumpToCurrentNode()}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: currentNode ? 'var(--accent-emerald)' : 'var(--accent-amber)' }} />
      <span style={{ color: 'var(--text-dim)' }}>{t('proxy.nodeCurrent')}</span>
      <span className="node-name">{currentNode ? currentNode.name : t('proxy.nodeNone')}</span>
      {currentNode && (
        <span style={{ color: 'var(--text-dim)' }}>
          {currentNode.name === 'DIRECT' ? t('proxy.direct') : currentNode.type}
          {currentReading.state === 'measured' ? ` · ${t('proxy.nodeDelay', { ms: currentReading.ms ?? 0 })}` : ''}
        </span>
      )}
      {groupType !== 'select' && <span className="badge badge-amber">{t('proxy.nodeAutoBadge')}</span>}
    </button>
  ) : null;

  return (
    <MihomoPanelContext.Provider value={controller}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', flex: 1, minHeight: 0 }}>
      {currentPill && (headerSlot ? createPortal(currentPill, headerSlot) : (
        <div style={{ display: 'flex', justifyContent: 'flex-start', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
          {currentPill}
        </div>
      ))}
        <div className="page-split">
          <nav className="page-subnav" aria-label={t('proxy.tabMihomo')}>
            {SUB_TABS.map(item => (
              <button
                key={item.value}
                type="button"
                aria-pressed={tab === item.value}
                className={tab === item.value ? 'nav-item is-active' : 'nav-item'}
                onClick={() => setTab(item.value)}
              >
                {item.icon}
                <span className="nav-item-label">{t(item.labelKey)}</span>
              </button>
            ))}
          </nav>
          <div className="page-split-body">
              {tab === 'dashboard' && <DashboardTab />}
              {tab === 'general' && <GeneralTab />}
              {tab === 'groups' && <GroupsTab />}
              {tab === 'dns' && <DnsTab />}
              {tab === 'subscriptions' && <SubscriptionsTab />}
              {tab === 'logs' && <LogsTab />}
              {tab === 'rules' && <RulesTab />}
              {tab === 'nodes' && <NodesTab />}
          </div>
        </div>
    </div>
    </MihomoPanelContext.Provider>
  );
};
