import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity, AlertOctagon, Archive, Send,
  BarChart3, Boxes, BrainCircuit, Cable, ChevronDown, CloudDownload, Compass, Cpu,
  DoorOpen, FileCode2, FlaskConical, FolderCog, FolderOpen, Gauge, Globe, KeyRound, Layers, LayoutGrid, ListFilter, LogOut, Menu,
  Monitor, MonitorCog, MonitorSmartphone, Moon, Network, Package, PanelLeftClose, PanelLeftOpen, Play, Plug,
  Puzzle, RotateCcw, ScrollText, Search, Server, Settings, ShieldAlert,
  ShieldCheck, Shuffle, Sliders, Sun, Timer, Users, Wallet, Waves, Waypoints, Zap, Github, HardDriveDownload, type LucideIcon,
} from 'lucide-react';
import { api, opencodeApi, type GatewayStatusResponse, type UpdateCheckResponse } from '../lib/api';
import { gatewayBaseUrl } from '../lib/gateway-url';
import { resolveStoredTheme, resolveThemePreference, THEME_STORAGE_KEY, type ThemePreference } from '../lib/theme';
import { readNavPreference, NAV_STYLE_CHANGED_EVENT, NAV_LOCAL_GROUP_ID, type NavPreference } from '../lib/navStyle';
import { nextRecentRoutes, readRecentRoutes, registryPathFor, writeRecentRoutes } from '../lib/navRecent';
import { useI18n } from '../i18n/I18nContext';
import { LANGUAGES } from '../i18n/languages';
import type { Lang } from '../i18n/types';
import { useConfirm } from './ConfirmProvider';
import { useToast } from './ToastProvider';
import { Combobox } from './Combobox';
import { QuotaPeek } from './QuotaPeek';
import { CommandPalette, type CommandItem } from './CommandPalette';
import { UpdateBanner } from './UpdateBanner';
import { TunRestartNotice } from './TunRestartNotice';
import { WindowControls } from './WindowControls';
import { DownloadCenter } from './DownloadCenter';
import { copyToClipboard } from '../lib/clipboard';
import { useSwr } from '../lib/swr-store';
import { useFailureUnread } from '../lib/useFailureUnread';
import { GITHUB_REPO_URL } from '../lib/links';
import { PlaygroundPage } from '../pages/PlaygroundPage';
import { USAGE_OBSERVATION_PATH } from '../pages/UsagePage';
import { STAR_REMINDER_CHANGED_EVENT, isStarNudgeDone } from '../lib/starReminder';
import { ICON_SIZE } from '../lib/icon-size';

/** Latest release the operator dismissed; a NEWER release prompts again. */
const UPDATE_DISMISSED_KEY = 'ocr_update_dismissed_version';
/** How often an open console re-reads the gateway's cached update snapshot.
 *  The gateway's own 6 h success TTL keeps the GitHub call rate unchanged. */
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

interface NavItemDef {
  to: string;
  labelKey: string;
  icon: LucideIcon;
  badge?: string;
  end?: boolean;
}

interface NavGroupDef {
  id: string;
  headingKey: string;
  /** 12px caption under the rail glyph when the operator turns captions on;
   *  short on purpose (long headings ellipsize at 76px). */
  shortKey: string;
  icon: LucideIcon;
  items: NavItemDef[];
}

const NAV_GROUP_DEFS: NavGroupDef[] = [
  { id: 'grp-overview', headingKey: 'nav.grpOverview', shortKey: 'nav.shortOverview', icon: Activity, items: [
    { to: '/', labelKey: 'nav.overview', icon: LayoutGrid, end: true },
    { to: '/usage', labelKey: 'nav.usage', icon: BarChart3 },
  ] },
  { id: 'grp-access', headingKey: 'nav.grpAccess', shortKey: 'nav.shortAccess', icon: Cable, items: [
    { to: '/api-keys', labelKey: 'nav.apiKeys', icon: KeyRound },
    { to: '/clients', labelKey: 'nav.clients', icon: MonitorSmartphone },
    // A bench glyph, not a chat bubble: the row is the API playground (protocol
    // surface + params + tools), and bubbles stay reserved for rows that open a
    // message list (sessions, snapshot dialogs).
    { to: '/playground', labelKey: 'nav.playground', icon: FlaskConical },
  ] },
  { id: 'grp-upstream', headingKey: 'nav.grpUpstream', shortKey: 'nav.shortUpstream', icon: Server, items: [
    { to: '/providers', labelKey: 'nav.providers', icon: Plug },
    { to: '/models', labelKey: 'nav.models', icon: Cpu },
    { to: '/token-saver', labelKey: 'nav.tokenSaver', icon: Zap },
    { to: '/catalog', labelKey: 'nav.catalogSources', icon: CloudDownload },
  ] },
  /** The name-resolution chain, in the order the pipeline walks it (ADR-0003):
   *  combos and tiers are the exact-match stages, auto is the smart cascade,
   *  route-entries the explicit overrides, each an exact-match or override
   *  stage of the name-resolution chain.
   *  There is deliberately NO terminal "unresolved name" page any more: the
   *  fallback mechanism was deleted outright (ADR-0026), and a name that
   *  survives none of these stages moves that answer to whoever owns the
   *  traffic — the gateway plugin that answered the request.
   *  It precedes the Proxy group: model routing is active by default while
   *  every proxy switch is opt-in, so the inactive transport domain must not
   *  split model definitions from model routing. */
  { id: 'grp-traffic', headingKey: 'nav.grpTraffic', shortKey: 'nav.shortTraffic', icon: Shuffle, items: [
    { to: '/combos', labelKey: 'nav.combos', icon: Layers },
    { to: '/tiers', labelKey: 'nav.tiers', icon: Network },
    { to: '/auto', labelKey: 'nav.auto', icon: BrainCircuit },
    { to: '/route-entries', labelKey: 'nav.routeEntries', icon: Waypoints },
  ] },
  /** Local inference (llama.cpp / Strata engines) and the HuggingFace model
   *  market share one group: local models lead (the actual payload), the
   *  market is how you get more, and engines are the infrastructure that
   *  runs them. The run monitor sits LAST: it observes whatever the rows above
   *  it configured and launched, so it reads as the end of the workflow rather
   *  than a step inside it.
   *
   *  The GROUP sits after the name-resolution chain (Traffic), not beside
   *  Upstream: nothing here exists until an engine and a model are installed,
   *  while routing is active by default — the same opt-in rule that keeps the
   *  Proxy group out of the definition→routing path. Local models are a model
   *  SOURCE (registered as local/<name>), but the default console defines,
   *  routes, and only then offers the optional execution domain. */
  { id: NAV_LOCAL_GROUP_ID, headingKey: 'nav.grpLocal', shortKey: 'nav.shortLocal', icon: HardDriveDownload, items: [
    { to: '/local-run', labelKey: 'nav.localRun', icon: Play },
    { to: '/installed-models', labelKey: 'nav.installedModels', icon: FolderOpen },
    { to: '/model-market', labelKey: 'nav.modelMarket', icon: Package },
    { to: '/local-engines', labelKey: 'nav.localEngines', icon: HardDriveDownload },
    { to: '/local-settings', labelKey: 'nav.localSettings', icon: Settings },
    // Run Monitor observes whatever the rows above it configured and launched,
    // so it closes the group: it reads as the end of the local workflow rather
    // than a step inside it (ADR-0046).
    { to: '/local-monitor', labelKey: 'nav.localMonitor', icon: Activity },
  ] },
  /** Proxy capability home (ADR-0018/0022 axis): the inbound ingress-proxy
   *  rule table, the outbound endpoint, the model-scoped rule table
   *  (proxy.modelRules, model globs → direct/proxy plus a target) and the
   *  host-scoped companion table (proxy.hostRules, hostname globs steering
   *  already-proxied traffic) live together. Both egress-rule pages only act
   *  while the outbound proxy is enabled and their target picker reads the
   *  endpoints/groups configured here, so they sit beside Outbound Proxy. Global Proxy leads the group:
   *  it is the machine-wide entry that admits other applications, and it
   *  points at the ingress proxy. Inbound follows: a request enters here
   *  before any egress decision is made, and its settings, traffic log and
   *  host summary live together as tabs of the inbound-proxy family.
   *  Placed after BOTH model-side groups on purpose: `ingressProxy.enabled`,
   *  `proxy.enabled` and `proxy.mihomo.enabled` all default to false, so this
   *  group is an opt-in transport domain, not a step between defining a model
   *  and routing a request to it. */
  { id: 'grp-proxy', headingKey: 'nav.grpProxy', shortKey: 'nav.shortProxy', icon: Globe, items: [
    { to: '/proxy/global', labelKey: 'nav.globalProxy', icon: MonitorCog },
    { to: '/proxy/ingress', labelKey: 'nav.proxyAccess', icon: DoorOpen },
    { to: '/proxy/egress', labelKey: 'nav.proxy', icon: Send },
    { to: '/proxy/model-egress-rules', labelKey: 'nav.modelEgressRules', icon: ListFilter },
    { to: '/proxy/host-egress-rules', labelKey: 'nav.hostEgressRules', icon: Waypoints },
  ] },
  { id: 'grp-safety', headingKey: 'nav.grpSafety', shortKey: 'nav.shortSafety', icon: ShieldCheck, items: [
    { to: '/guardrails', labelKey: 'nav.guardrails', icon: ShieldAlert },
    { to: '/breaker-rules', labelKey: 'nav.breakerRules', icon: Timer },
  ] },
  { id: 'grp-observability', headingKey: 'nav.grpObservability', shortKey: 'nav.shortObservability', icon: Waves, items: [
    { to: '/sessions', labelKey: 'nav.sessions', icon: Users },
    { to: USAGE_OBSERVATION_PATH, labelKey: 'nav.usageObservation', icon: BarChart3 },
    { to: '/failures', labelKey: 'nav.failures', icon: AlertOctagon },
    { to: '/quota', labelKey: 'nav.quota', icon: Wallet },
    { to: '/rate-limit', labelKey: 'nav.rateLimit', icon: Gauge },
    { to: '/captures', labelKey: 'nav.captures', icon: Archive },
    { to: '/logs', labelKey: 'nav.logs', icon: ScrollText },
  ] },
  { id: 'grp-harness', headingKey: 'nav.grpHarness', shortKey: 'nav.shortHarness', icon: Boxes, items: [
    { to: '/harness/plugins', labelKey: 'nav.plugins', icon: Layers },
    { to: '/harness/skills', labelKey: 'nav.skills', icon: Zap },
    { to: '/harness/mcp', labelKey: 'nav.mcp', icon: Plug },
    { to: '/harness/mcp-debug', labelKey: 'nav.mcpBrowser', icon: Compass },
  ] },
  { id: 'grp-system', headingKey: 'nav.grpSystem', shortKey: 'nav.shortSystem', icon: Settings, items: [
    { to: '/environments', labelKey: 'nav.environments', icon: FolderCog },
    { to: '/settings', labelKey: 'nav.settings', icon: Sliders },
    { to: '/plugins/installed', labelKey: 'nav.pluginsManage', icon: Puzzle },
    { to: '/yaml', labelKey: 'nav.yaml', icon: FileCode2 },
  ] },
];

/** Palette-recency addresses: nav rows only. `registryPathFor` folds a tab or
 *  detail URL back to the row it is a VIEW of, because the palette's items are
 *  nav rows: recording `/clients/proxy` verbatim gets silently discarded and
 *  the page the operator actually visited never ranks as visited. */
const NAV_REGISTRY_PATHS = NAV_GROUP_DEFS.flatMap((group) => group.items.map((item) => item.to));

const ROUTE_META_KEYS: Record<string, { groupKey: string; titleKey: string }> = {
  '/': { groupKey: 'nav.grpOverview', titleKey: 'nav.overview' },
  '/usage': { groupKey: 'nav.grpOverview', titleKey: 'nav.usage' },
  [USAGE_OBSERVATION_PATH]: { groupKey: 'nav.grpObservability', titleKey: 'nav.usageObservation' },
  '/tiers': { groupKey: 'nav.grpTraffic', titleKey: 'nav.tiers' },
  '/route-entries': { groupKey: 'nav.grpTraffic', titleKey: 'nav.routeEntries' },
  '/auto': { groupKey: 'nav.grpTraffic', titleKey: 'nav.auto' },
  '/combos': { groupKey: 'nav.grpTraffic', titleKey: 'nav.combos' },
  '/api-keys': { groupKey: 'nav.grpAccess', titleKey: 'nav.apiKeys' },
  '/playground': { groupKey: 'nav.grpAccess', titleKey: 'nav.playground' },
  '/providers': { groupKey: 'nav.grpUpstream', titleKey: 'nav.providers' },
  '/models': { groupKey: 'nav.grpUpstream', titleKey: 'nav.models' },
  '/catalog': { groupKey: 'nav.grpUpstream', titleKey: 'nav.catalogSources' },
  '/harness/plugins': { groupKey: 'nav.grpHarness', titleKey: 'nav.plugins' },
  '/harness/skills': { groupKey: 'nav.grpHarness', titleKey: 'nav.skills' },
  '/harness/mcp': { groupKey: 'nav.grpHarness', titleKey: 'nav.mcp' },
  '/harness/mcp-debug': { groupKey: 'nav.grpHarness', titleKey: 'nav.mcpBrowser' },
  '/proxy/global': { groupKey: 'nav.grpProxy', titleKey: 'nav.globalProxy' },
  '/proxy/egress': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  // The proxy core panel's sections are routed under `/proxy/egress/mihomo/`:
  // each keeps its own bookmark/Back entry and MRU folds them onto the Outbound
  // Proxy row. The retired `/proxy/egress/mihomo/test` section (endpoint probe
  // is now a nodes-page dialog, ADR-0022), `/proxy/egress/clash/*` and
  // `/proxy/clash` keys stay listed for the transient pre-redirect render.
  '/proxy/egress/mihomo/dashboard': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/general': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/subscriptions': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/nodes': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/rules': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/logs': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/dns': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/mihomo/test': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/dashboard': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/general': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/subscriptions': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/nodes': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/rules': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/logs': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/dns': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/egress/clash/test': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  // Retired: the proxy core panel folded into `/proxy/egress` below the mode
  // selector (ADR-0022 amendment); kept so a transient pre-redirect render stays
  // in group.
  '/proxy/clash': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/mihomo': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxy' },
  '/proxy/model-egress-rules': { groupKey: 'nav.grpProxy', titleKey: 'nav.modelEgressRules' },
  '/proxy/host-egress-rules': { groupKey: 'nav.grpProxy', titleKey: 'nav.hostEgressRules' },
  // Retired: the same page spelled as part of the egress family. Kept so the
  // transient pre-redirect render stays in the Proxy group.
  '/proxy/egress-patterns': { groupKey: 'nav.grpProxy', titleKey: 'nav.modelEgressRules' },
  '/local-engines': { groupKey: 'nav.grpLocal', titleKey: 'nav.localEngines' },
  // The market's tabs are routes, not view state; the bare path is the
  // canonical short address (the page redirects it to `recommended`).
  '/model-market': { groupKey: 'nav.grpLocal', titleKey: 'nav.modelMarket' },
  '/model-market/recommended': { groupKey: 'nav.grpLocal', titleKey: 'nav.modelMarket' },
  // Each view's segment names WHAT it reads: an engine's own table
  // (`catalog`) or the HuggingFace Hub.
  '/model-market/catalog': { groupKey: 'nav.grpLocal', titleKey: 'nav.modelMarket' },
  '/model-market/huggingface': { groupKey: 'nav.grpLocal', titleKey: 'nav.modelMarket' },
  '/installed-models': { groupKey: 'nav.grpLocal', titleKey: 'nav.installedModels' },
  '/local-run': { groupKey: 'nav.grpLocal', titleKey: 'nav.localRun' },
  '/local-monitor': { groupKey: 'nav.grpLocal', titleKey: 'nav.localMonitor' },
  '/local-settings': { groupKey: 'nav.grpLocal', titleKey: 'nav.localSettings' },
  '/token-saver': { groupKey: 'nav.grpUpstream', titleKey: 'nav.tokenSaver' },
  '/proxy/ingress': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxyAccess' },
  '/proxy/ingress/log': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxyAccess' },
  '/proxy/ingress/hosts': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxyAccess' },
  // Retired flat addresses of the inbound-proxy family's tabs — kept so a
  // transient pre-redirect render stays in the Proxy group.
  '/proxy/ingress-log': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxyAccess' },
  '/proxy/ingress-hosts': { groupKey: 'nav.grpProxy', titleKey: 'nav.proxyAccess' },
  // The clients page's access-mode tabs are routes too: tab segments are
  // registered explicitly so breadcrumbs hit them exactly rather than through
  // the `/clients` prefix fallback, while MRU folds them back to `/clients`.
  '/clients': { groupKey: 'nav.grpAccess', titleKey: 'nav.clients' },
  '/clients/config': { groupKey: 'nav.grpAccess', titleKey: 'nav.clients' },
  '/clients/proxy': { groupKey: 'nav.grpAccess', titleKey: 'nav.clients' },
  '/clients/manual': { groupKey: 'nav.grpAccess', titleKey: 'nav.clients' },
  '/guardrails': { groupKey: 'nav.grpSafety', titleKey: 'nav.guardrails' },
  '/breaker-rules': { groupKey: 'nav.grpSafety', titleKey: 'nav.breakerRules' },
  '/sessions': { groupKey: 'nav.grpObservability', titleKey: 'nav.sessions' },
  '/rate-limit': { groupKey: 'nav.grpObservability', titleKey: 'nav.rateLimit' },
  '/failures': { groupKey: 'nav.grpObservability', titleKey: 'nav.failures' },
  '/quota': { groupKey: 'nav.grpObservability', titleKey: 'nav.quota' },
  '/logs': { groupKey: 'nav.grpObservability', titleKey: 'nav.logs' },
  '/captures': { groupKey: 'nav.grpObservability', titleKey: 'nav.captures' },
  '/environments': { groupKey: 'nav.grpSystem', titleKey: 'nav.environments' },
  '/settings': { groupKey: 'nav.grpSystem', titleKey: 'nav.settings' },
  '/plugins/installed': { groupKey: 'nav.grpSystem', titleKey: 'nav.pluginsManage' },
  '/plugins/market': { groupKey: 'nav.grpSystem', titleKey: 'nav.pluginsMarket' },
  '/plugins/updates': { groupKey: 'nav.grpSystem', titleKey: 'nav.pluginsUpdates' },
  // The retired flat address: same family, same group, so a historical link
  // lands in the panel it was saved from while the route redirects onward.
  '/plugins': { groupKey: 'nav.grpSystem', titleKey: 'nav.pluginsManage' },
  '/yaml': { groupKey: 'nav.grpSystem', titleKey: 'nav.yaml' },
};

/**
 * Which group the panel lists, derived from the pathname. Navigation owns the
 * selection: landing on a page selects its group, while a rail click only
 * previews another group until the next navigation. Deliberately not persisted
 * — a reload shows the group of the page actually open rather than a preview
 * left over from the previous session.
 *
 * `ROUTE_META_KEYS` is consulted FIRST, because a family can list ONE nav entry
 * while still owning several sibling paths: `/plugins/installed` is the nav row,
 * and `/plugins/market` / `/plugins/updates` are its siblings — a nav-only match
 * would drop those two into the first group. It also resolves the retired flat
 * `/plugins`, which no nav row points at any more but which still redirects.
 */
function groupIdForPath(pathname: string): string {
  const meta =
    ROUTE_META_KEYS[pathname] ??
    Object.keys(ROUTE_META_KEYS)
      .filter((route) => route !== '/' && pathname.startsWith(`${route}/`))
      .sort((a, b) => b.length - a.length)
      .map((route) => ROUTE_META_KEYS[route])[0];
  // `groupKey` is an I18N KEY (`nav.grpSystem`), NOT a group id (`grp-system`).
  // Returning it directly matched no group, so the sidebar rendered empty; the
  // lookup below is the only correct translation between the two vocabularies.
  if (meta) {
    const byHeading = NAV_GROUP_DEFS.find((group) => group.headingKey === meta.groupKey);
    if (byHeading) return byHeading.id;
  }
  const match = NAV_GROUP_DEFS.find((group) =>
    group.items.some((item) => item.to === pathname || (item.to !== '/' && pathname.startsWith(`${item.to}/`)))
  );
  return match?.id ?? NAV_GROUP_DEFS[0].id;
}

export const Layout: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { lang, setLang, t } = useI18n();
  const confirmDialog = useConfirm();
  const toast = useToast();
  const [status, setStatus] = useState<GatewayStatusResponse | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [activeGroupId, setActiveGroupId] = useState<string>(() => groupIdForPath(location.pathname));
  const [compact, setCompact] = useState(() => localStorage.getItem('ocr_nav_compact') === '1');
  const [navPreference, setNavPreference] = useState<NavPreference>(readNavPreference);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** `flat` + collapsible only: which groups the operator folded away. Starts
   *  empty (everything open) and is never persisted — see lib/navStyle. */
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  // Empty-query ordering for the command palette (see lib/navRecent).
  const [recentRoutes, setRecentRoutes] = useState<string[]>(readRecentRoutes);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => resolveThemePreference(localStorage.getItem(THEME_STORAGE_KEY)));
  /** The playground keeps its component state across navigation: a running
   *  chat stream, the transcript, the selected tab and the form fields must
   *  survive a trip to another page. React Router unmounts an outlet page, so
   *  the page is hosted HERE instead — mounted on first visit and thereafter
   *  only hidden (`display: none`), with the outlet's canvas hidden in turn.
   *  Lazy on purpose: a console session that never opens the playground never
   *  mounts its effects. */
  const isPlayground = location.pathname === '/playground';
  const [playgroundMounted, setPlaygroundMounted] = useState(isPlayground);
  useEffect(() => {
    if (isPlayground) setPlaygroundMounted(true);
  }, [isPlayground]);

  /** Once the operator used the star CTA, the header repository button drops
   *  its "star us" tooltip — it stays a plain repo link. Re-read on the shared
   *  change event (same document) and on `storage` (another tab / window). */
  const [starNudgeDone, setStarNudgeDone] = useState(isStarNudgeDone);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null);
  const [dismissedUpdate, setDismissedUpdate] = useState<string>(() => {
    try {
      return localStorage.getItem(UPDATE_DISMISSED_KEY) ?? '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    const sync = () => setNavPreference(readNavPreference());
    window.addEventListener(NAV_STYLE_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(NAV_STYLE_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  useEffect(() => {
    const sync = () => setStarNudgeDone(isStarNudgeDone());
    window.addEventListener(STAR_REMINDER_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(STAR_REMINDER_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const [webAuthActive, setWebAuthActive] = useState(false);

  useEffect(() => {
    const applyTheme = () => document.documentElement.setAttribute('data-theme', resolveStoredTheme(themePreference));
    applyTheme();
    localStorage.setItem(THEME_STORAGE_KEY, themePreference);
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', applyTheme);
    return () => media.removeEventListener('change', applyTheme);
  }, [themePreference]);
  useEffect(() => localStorage.setItem('ocr_nav_compact', compact ? '1' : '0'), [compact]);

  useEffect(() => {
    api.getAuthSession()
      .then((session) => setWebAuthActive(Boolean(session.webAuth?.active)))
      .catch(() => setWebAuthActive(false));
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const data = await api.getStatus();
      setStatus(data);
      setStatusError(false);
    } catch (error) {
      console.warn('Failed to poll gateway status:', error);
      setStatusError(true);
    }
  }, []);

  useEffect(() => {
    refreshStatus();
    // A hidden window has no reader for the header lamp: skip the beat, and
    // catch up immediately when the operator comes back.
    const interval = setInterval(() => {
      if (document.hidden) return;
      void refreshStatus();
    }, 3000);
    const onVisible = () => {
      if (!document.hidden) void refreshStatus();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshStatus]);

  /** The console re-reads the gateway's cached update snapshot on a cadence
   *  (a long-lived window must learn about a release without a reload), and
   *  once more when the window regains focus. While the gateway's GitHub call
   *  is still in flight the answer is `checking: true` and a few short polls
   *  collect the settled snapshot. Failures are silent — a gateway with no
   *  egress must not grow an error strip for a display-only check. */
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let attempts = 0;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      attempts += 1;
      try {
        const info = await api.getUpdateCheck();
        if (cancelled) return;
        setUpdateInfo(info);
        if (info.checking && attempts < 5) timer = window.setTimeout(poll, 4000);
      } catch {
        // Display-only: older gateways and offline starts simply show nothing.
      } finally {
        inFlight = false;
      }
    };
    const tick = () => {
      attempts = 0;
      window.clearTimeout(timer);
      void poll();
    };
    tick();
    const interval = window.setInterval(tick, UPDATE_CHECK_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  /** Plugin-upgrade badge: how many installed plugins have a newer version in a
   *  repository the registry names (ADR-0037 §7). Read through the SHARED store
   *  key `plugin-updates`, so the sidebar badge, the family tab strip and the
   *  updates page all cost ONE request between them — three independent effects
   *  used to run the same comparison three times.
   *
   *  Display-only and silent on failure: a gateway with no registry, or no
   *  egress, must not grow an error strip for this. */
  const updateFeed = useSwr('plugin-updates', (signal) => opencodeApi.getPluginUpdates({ signal }), {
    staleTime: 0,
    revalidateOnFocus: 'throttled',
  });
  const pluginUpdates = updateFeed.data?.updates?.length ?? 0;

  /** Unread failure rows. Opening `/failures` is the read receipt, so the
   *  badge stays off while that page is showing and returns only for a new
   *  id or a coalesced row whose `lastTs` moved after the read. */
  const failuresUnread = useFailureUnread(
    status?.env?.name,
    location.pathname === '/failures' || location.pathname.startsWith('/failures/'),
  );

  /** Nav rows with the upgrade count folded in — the badge is a RENDER input,
   *  never a second copy of the count stored in the nav table. */
  const navItemBadge = (to: string): string | undefined => {
    if (to === '/plugins/installed' && pluginUpdates > 0) return String(pluginUpdates);
    if (to === '/failures') return failuresUnread.badge;
    return undefined;
  };

  const currentRouteMeta = ROUTE_META_KEYS[location.pathname] ??
    Object.keys(ROUTE_META_KEYS)
      .filter((route) => route !== '/' && location.pathname.startsWith(`${route}/`))
      .sort((a, b) => b.length - a.length)
      .map((route) => ROUTE_META_KEYS[route])[0] ??
    { groupKey: 'nav.grpOverview', titleKey: 'nav.overview' };

  const routeGroupId = groupIdForPath(location.pathname);

  /** Navigation owns the selection: landing on a page selects its group, so a
   *  deep link never leaves the panel showing an unrelated section. */
  useEffect(() => {
    setMobileOpen(false);
    setActiveGroupId(routeGroupId);
  }, [location.pathname, routeGroupId]);

  /** Recency ranking for the palette. Registry paths only: parameterised detail
   *  routes have no palette entry to rank, and a routed TAB (e.g.
   *  `/clients/proxy`, `/model-market/catalog`) folds back to its nav row. */
  useEffect(() => {
    if (!ROUTE_META_KEYS[location.pathname]) return;
    const registryPath = registryPathFor(location.pathname, NAV_REGISTRY_PATHS);
    if (!registryPath) return;
    const next = nextRecentRoutes(readRecentRoutes(), registryPath);
    writeRecentRoutes(next);
    setRecentRoutes(next);
  }, [location.pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((value) => !value);
      }
      if (event.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const commandItems = useMemo<CommandItem[]>(() =>
    NAV_GROUP_DEFS.flatMap((group) => group.items.map((item) => ({
      to: item.to, label: t(item.labelKey), group: t(group.headingKey), icon: item.icon,
    }))), [t]);

  const copyGatewayUrl = () => {
    if (!status) return;
    const url = gatewayBaseUrl(status.port);
    void copyToClipboard(url)
      .then((ok) => (ok ? toast.success(t('nav.footerUrlCopied')) : toast.error(t('common.failed') + url)));
  };

  const handleRestartGateway = async () => {
    const ok = await confirmDialog({ title: t('header.restartConfirm') });
    if (!ok) return;
    try {
      const result = await api.restartGateway();
      if (result.status === 'failed') {
        toast.error(result.message || t('header.restartFailed'));
        return;
      }
      toast.info(t('header.restarting'));
    } catch {
      toast.error(t('header.restartFailed'));
      setTimeout(() => window.location.reload(), 1500);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    for (let attempt = 0; attempt < 86; attempt += 1) {
      try {
        const response = await fetch('/health', { signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          window.location.reload();
          return;
        }
      } catch {
        // The replacement process is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    toast.error(t('header.restartTimeout'));
    window.location.reload();
  };

  const themeOptions = [
    { value: 'light', label: t('header.themes.light'), icon: <Sun size={ICON_SIZE['sm']} /> },
    { value: 'dark', label: t('header.themes.dark'), icon: <Moon size={ICON_SIZE['sm']} /> },
    { value: 'system', label: t('header.themes.system'), icon: <Monitor size={ICON_SIZE['sm']} /> },
  ];

  const gatewayOnline = Boolean(status) && !statusError;
  const trippedBreakers = status?.circuitBreakers?.tripped || 0;
  /** Rail click: selecting a group also re-opens a collapsed panel instead of
   *  leaving the click inert, which is the only way back out of compact mode. */
  /** Rail click. Switching to a DIFFERENT group also opens that group's first
   *  item: otherwise the panel shows a section whose rows are all unselected
   *  while the header still names the page you came from, i.e. the click looks
   *  like it did nothing. Re-clicking the group you are already in must NOT yank
   *  you off a deep page — it only unfolds the panel. */
  const selectGroup = (groupId: string) => {
    setCompact(false);
    if (groupId === activeGroupId) return;
    setActiveGroupId(groupId);
    const landing = NAV_GROUP_DEFS.find((group) => group.id === groupId)?.items[0];
    if (landing) navigate(landing.to);
  };
  const activeGroupDef = NAV_GROUP_DEFS.find((group) => group.id === activeGroupId) ?? NAV_GROUP_DEFS[0];
  /** Sidebar listing only: a hidden group's pages stay routable, breadcrumbed
   *  and palette-searchable — this drops a row, never a page. The group the
   *  current page belongs to is ALWAYS listed, otherwise a deep link into a
   *  hidden group would render a panel of unrelated rows under a heading that
   *  names the page you are actually on. */
  const listedGroups = NAV_GROUP_DEFS.filter(
    (group) => group.id !== NAV_LOCAL_GROUP_ID
      || navPreference.localGroupVisible
      || group.id === routeGroupId,
  );
  const navStyle = navPreference.style;
  /** `compact` only ever means "fold the rail's item list away", so it applies
   *  to the rail style alone; flat IS the list. */
  const railCollapsed = navStyle === 'rail' && compact;
  /** Below 900px the sidebar is a drawer; a persisted compact flag must not
   *  leave that drawer showing a rail with no panel in it. */
  const showPanel = !railCollapsed || mobileOpen;
  const railLabels = navStyle === 'rail' && navPreference.railLabels;
  /** Row density belongs to the long list, so only `flat` honours it. */
  const denseRows = navStyle === 'flat' && navPreference.density === 'compact';
  const foldableGroups = navStyle === 'flat' && navPreference.collapsible;

  const renderNavItem = (item: NavItemDef) => {
    const Icon = item.icon;
    return (
      <NavLink key={item.to} to={item.to} end={item.end}
        className={({ isActive }) => `nav-item${isActive ? ' is-active' : ''}`}
        title={item.to === '/failures' && failuresUnread.unreadCount > 0
          ? t('nav.failuresUnread', { count: failuresUnread.unreadCount })
          : undefined}>
        <Icon size={ICON_SIZE['lg']} /><span className="nav-item-label">{t(item.labelKey)}</span>
        {item.badge && <span className="nav-item-badge">{item.badge}</span>}
        {!item.badge && navItemBadge(item.to) ? (
          <span className={`nav-item-badge${item.to === '/failures' ? ' is-alert' : ''}`}>{navItemBadge(item.to)}</span>
        ) : null}
      </NavLink>
    );
  };

  const latestRelease = updateInfo?.updateAvailable ? updateInfo.latestVersion : null;
  const showUpdate = Boolean(latestRelease && latestRelease !== dismissedUpdate);
  const dismissUpdate = () => {
    if (!latestRelease) return;
    setDismissedUpdate(latestRelease);
    try {
      localStorage.setItem(UPDATE_DISMISSED_KEY, latestRelease);
    } catch {
      // Persistence is best-effort; the banner stays hidden for this mount.
    }
  };

  return (
    <div className="app-shell">
      {mobileOpen && <button className="sidebar-scrim" type="button" aria-label={t('common.close')} onClick={() => setMobileOpen(false)} />}
      <aside className={`app-sidebar is-${navStyle}${railCollapsed ? ' is-compact' : ''}${railLabels ? ' has-rail-labels' : ''}${denseRows ? ' is-dense' : ''}${mobileOpen ? ' is-mobile-open' : ''}`}>
        {/* First level: one glyph per group. The rail is the stable anchor —
            its group buttons never move, so muscle memory survives whatever
            the panel is showing. Only the rail style has one. */}
        {navStyle === 'rail' && <div className="app-rail">
          <NavLink to="/" className="brand-mark-link" aria-label="OmniCellRouter">
            <span className="brand-mark"><Zap size={ICON_SIZE['xl']} strokeWidth={2.4} /></span>
          </NavLink>
          <nav className="rail-nav" aria-label={t('nav.consoleTag')}>
            {listedGroups.map((group) => {
              const GroupIcon = group.icon;
              const isActive = group.id === activeGroupDef.id;
              const groupBadge = group.id === 'grp-observability' ? failuresUnread.badge : undefined;
              const groupTitle = groupBadge
                ? `${t(group.headingKey)} · ${t('nav.failuresUnread', { count: failuresUnread.unreadCount })}`
                : t(group.headingKey);
              return (
                <button type="button" key={group.id}
                  className={`rail-btn${isActive ? ' is-active' : ''}${railLabels ? ' has-caption' : ''}`}
                  onClick={() => selectGroup(group.id)} title={groupTitle}
                  aria-label={groupTitle} aria-controls={showPanel ? 'nav-panel' : undefined}
                  aria-current={isActive ? 'true' : undefined}>
                  <GroupIcon size={ICON_SIZE['2xl']} />
                  {railLabels && <span className="rail-btn-label">{t(group.shortKey)}</span>}
                  {groupBadge ? <span className="rail-btn-badge">{groupBadge}</span> : null}
                </button>
              );
            })}
          </nav>
          <div className="rail-footer">
            <button type="button" className="app-icon-button sidebar-collapse" onClick={() => setCompact((value) => !value)}
              title={t(railCollapsed ? 'nav.expand' : 'nav.collapse')} aria-label={t(railCollapsed ? 'nav.expand' : 'nav.collapse')}>
              {railCollapsed ? <PanelLeftOpen size={ICON_SIZE['md']} /> : <PanelLeftClose size={ICON_SIZE['md']} />}
            </button>
          </div>
        </div>}

        {/* Second level: the item list. A rail lists the selected group; flat
            lists every group under a static label. Nothing is hidden by hover
            or by a fold in either style. */}
        {showPanel && <div className="app-navpanel">
          <div className="panel-brand">
            <div className="brand-copy">
              <NavLink to="/" className="brand-name"><strong>OmniCellRouter</strong></NavLink>
              <small>
                {showUpdate && updateInfo && latestRelease ? (
                  <a className="brand-update" href={updateInfo.releaseUrl} target="_blank" rel="noreferrer"
                    title={t('update.banner', { version: latestRelease, current: updateInfo.currentVersion })}
                    aria-label={t('update.banner', { version: latestRelease, current: updateInfo.currentVersion })}>
                    {t('nav.version', { version: status?.version ?? __APP_VERSION__ })} → {latestRelease}
                  </a>
                ) : (
                  <>{t('nav.consoleTag')} · {t('nav.version', { version: status?.version ?? __APP_VERSION__ })}</>
                )}
              </small>
            </div>
          </div>

          {/* The `Ctrl K` badge only where the row has room for it: in the rail
              style the panel is 188-196px wide and the badge would eat ~46px of
              it, truncating the label. Header search and the palette itself
              still advertise the shortcut either way. */}
          <button type="button" className="sidebar-search" onClick={() => setPaletteOpen(true)} title={t('nav.searchPlaceholder')}>
            <Search size={ICON_SIZE['sm']} /><span>{t('nav.searchPlaceholder')}</span>
            {navStyle === 'flat' && <kbd>Ctrl K</kbd>}
          </button>

          {/* rail: the selected group's items. flat: every group under a static
              label. */}
          {navStyle === 'rail' && <>
            <div className="panel-heading">{t(activeGroupDef.headingKey)}</div>
            <nav className="sidebar-nav" id="nav-panel" aria-label={t(activeGroupDef.headingKey)}>
              {activeGroupDef.items.map(renderNavItem)}
            </nav>
          </>}

          {navStyle === 'flat' && <nav className="sidebar-nav" id="nav-panel" aria-label={t('nav.consoleTag')}>
            {listedGroups.map((group) => {
              if (!foldableGroups) {
                return (
                  <React.Fragment key={group.id}>
                    <div className="panel-heading">{t(group.headingKey)}</div>
                    {group.items.map(renderNavItem)}
                  </React.Fragment>
                );
              }
              const isCollapsed = Boolean(collapsedGroups[group.id]);
              return (
                <div className="nav-group" key={group.id}>
                  {/* The trigger keeps `.panel-heading` typography and only adds
                      button behaviour, so the folded and unfolded lists are
                      typographically identical. */}
                  <button type="button" className="panel-heading is-trigger" aria-expanded={!isCollapsed}
                    onClick={() => setCollapsedGroups((previous) => ({ ...previous, [group.id]: !previous[group.id] }))}>
                    <span>{t(group.headingKey)}</span>
                    <ChevronDown size={ICON_SIZE['sm']} className={isCollapsed ? 'is-collapsed' : ''} />
                  </button>
                  {!isCollapsed && <div className="nav-group-items">{group.items.map(renderNavItem)}</div>}
                </div>
              );
            })}
          </nav>}

          <div className="sidebar-footer">
            <div className="sidebar-status-row">
              <span className={`status-dot${gatewayOnline ? ' is-online' : ''}`} title={t(gatewayOnline ? 'nav.footerOnline' : 'nav.footerOffline')} />
              {status ? <button type="button" onClick={copyGatewayUrl} title={t('nav.footerCopyUrl', { url: gatewayBaseUrl(status.port) })}>:{status.port}</button>
                : <span>{t('nav.footerOffline')}</span>}
            </div>
            {status && <button type="button" className="sidebar-env" onClick={() => navigate('/environments')} title={status.env?.configPath}>
              <FolderCog size={ICON_SIZE['xs']} /><span>{status.env?.name ?? '—'}</span>
            </button>}
            <div className="sidebar-quota"><QuotaPeek /></div>
          </div>
        </div>}
      </aside>

      <div className="app-workspace">
        {/* Frameless desktop shell: the header doubles as the window title
            bar. `deep` = drag anywhere in this subtree except clickable
            elements (buttons, inputs, links); double-click toggles maximize. */}
        <header className="app-header" data-tauri-drag-region="deep">
          <div className="header-heading">
            <button type="button" className="app-icon-button mobile-menu" onClick={() => setMobileOpen(true)} aria-label={t('nav.openMenu')} title={t('nav.openMenu')}>
              <Menu size={ICON_SIZE['xl']} />
            </button>
            <div className="header-breadcrumb">
              <span>{t(currentRouteMeta.groupKey)}</span><i>/</i><strong>{t(currentRouteMeta.titleKey)}</strong>
            </div>
            <span className={`header-health${gatewayOnline ? ' is-online' : ''}`}>
              <span className="status-dot" />{t(gatewayOnline ? 'nav.footerOnline' : 'nav.footerOffline')}
            </span>
          </div>
          <div className="header-actions">
            <button type="button" className="header-search" onClick={() => setPaletteOpen(true)}>
              <Search size={ICON_SIZE['sm']} /><span>{t('nav.searchPlaceholder')}</span><kbd>Ctrl K</kbd>
            </button>
            <div className="header-preferences" title={t('header.switchLang')}>
              <Globe size={ICON_SIZE['sm']} />
              <Combobox variant="ghost" value={lang} onChange={(value) => setLang(value as Lang)} options={LANGUAGES}
                style={{ width: 'auto', padding: '7px 6px', fontSize: 'var(--text-sm)' }} />
            </div>
            <Combobox variant="ghost" value={themePreference} onChange={(value) => setThemePreference(resolveThemePreference(value))} options={themeOptions}
              style={{ width: 136, flexShrink: 0, padding: '7px 8px', fontSize: 'var(--text-sm)' }} />
            {/* Repository link, same 36px icon-button anatomy as its neighbours:
                the header's icon row is the one place a lone brand glyph reads
                as native chrome. A plain anchor — the desktop shell's external
                link interceptor routes it to the system browser. */}
            <a className="app-icon-button header-github" href={GITHUB_REPO_URL} target="_blank" rel="noreferrer"
              title={t(starNudgeDone ? 'starReminder.footerRepo' : 'starReminder.footerStar')}
              aria-label={t(starNudgeDone ? 'starReminder.footerRepo' : 'starReminder.footerStar')}>
              <Github size={ICON_SIZE['md']} />
            </a>
            <DownloadCenter />
            <span className="header-separator" />
            <button className="app-icon-button" onClick={handleRestartGateway} title={t('header.restart')} aria-label={t('header.restart')}>
              <RotateCcw size={ICON_SIZE['md']} />
            </button>
            <button className="app-icon-button" onClick={() => navigate('/tiers')} title={t('nav.tiers')} aria-label={t('nav.tiers')}>
              <Network size={ICON_SIZE['md']} />
            </button>
            <button className="app-icon-button header-breaker" onClick={() => navigate('/guardrails')} title={t('nav.guardrails')} aria-label={t('nav.guardrails')}>
              <ShieldAlert size={ICON_SIZE['md']} />{trippedBreakers > 0 && <span>{trippedBreakers}</span>}
            </button>
            {webAuthActive && <button className="app-icon-button" title={t('settings.waLogout')} aria-label={t('settings.waLogout')}
              onClick={async () => {
                const ok = await confirmDialog({ title: t('settings.waLogoutConfirmTitle'), description: t('settings.waLogoutConfirmDesc'), confirmLabel: t('settings.waLogout') });
                if (ok) api.logout().finally(() => window.location.reload());
              }}><LogOut size={ICON_SIZE['md']} /></button>}
          </div>
          <WindowControls />
        </header>
        {showUpdate && updateInfo && latestRelease && (
          <UpdateBanner
            currentVersion={updateInfo.currentVersion}
            latestVersion={latestRelease}
            releaseUrl={updateInfo.releaseUrl}
            onDismiss={dismissUpdate}
          />
        )}
        <TunRestartNotice status={status} />
        <main className="app-main">
          <div className="page-canvas" style={isPlayground ? { display: 'none' } : undefined}>
            <Outlet context={{ status, statusError, refreshStatus }} />
          </div>
          {playgroundMounted && (
            <div className="page-canvas" style={isPlayground ? undefined : { display: 'none' }}>
              <PlaygroundPage active={isPlayground} />
            </div>
          )}
        </main>
      </div>
      <CommandPalette open={paletteOpen} items={commandItems} recent={recentRoutes} onClose={() => setPaletteOpen(false)} onSelect={(to) => navigate(to)} />
    </div>
  );
};
