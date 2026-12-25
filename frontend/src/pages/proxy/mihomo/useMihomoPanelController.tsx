/**
 * State and actions for the proxy core panel. Tabs are presentational components that
 * read this controller through MihomoPanelContext; keeping the state here preserves
 * in-progress drafts and readings across tab switches.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { isAbortError, canPauseTransfer, canRestartTransfer, cancelTransfer, getTransferSnapshot, pauseTransfer, restartTransfer, resumeTransfer, startTransfer, subscribeTransfers } from '../../../lib/transferStore';
import { Save, Square } from 'lucide-react';
import { ICON_SIZE } from '../../../lib/icon-size';
import { InfoTip } from '../../../components/InfoTip';
import { api, OcApiError, type InstallMihomoResult, type MihomoCoreLogLine, type MihomoDnsLogLine, type MihomoDnsQueryResult, type MihomoGeoRoute, type MihomoGeoReport, type MihomoGroupType, type MihomoIpPurityResult, type MihomoManualNode, type MihomoNodeCatalog, type MihomoNodeSource, type MihomoProviderInfo, type MihomoProxyGroup, type MihomoProxyGroupConfig, type MihomoProxyNode, type MihomoRoutingMode, type MihomoStatus, type MihomoRuleRow, type MihomoSubscription, type MihomoSubscriptionNodes, type MihomoCustomRule, type MihomoRuleImportResult, type MihomoRuleTarget } from '../../../lib/api';
import { DEFAULT_DNS_TEST_DOMAIN, DEFAULT_MIHOMO_CONTROLLER_PORT, DEFAULT_MIHOMO_GROUP, DEFAULT_MIHOMO_GROUP_INTERVAL_SEC, DEFAULT_MIHOMO_GROUP_TOLERANCE_MS, DEFAULT_MIHOMO_MIXED_PORT, DEFAULT_MIHOMO_SUB_INTERVAL_SEC, DEFAULT_MIHOMO_TEST_URL, MIHOMO_DNS_LOG_RING_CAPACITY, MIHOMO_GROUP_INTERVAL_MAX_SEC, MIHOMO_GROUP_INTERVAL_MIN_SEC, MIHOMO_GROUP_TOLERANCE_MAX_MS, MIHOMO_GROUPS_MAX, MIHOMO_LOG_RING_CAPACITY } from '../../../lib/defaults';
import { pruneReadings, delayRank, UNTESTED_DELAY, type DelayReading } from '../../../lib/delay';
import { useI18n } from '../../../i18n/I18nContext';
import { useToast } from '../../../components/ToastProvider';
import { useConfirm } from '../../../components/ConfirmProvider';
import { CORE_ERROR_KEYS, MANUAL_RULE_SOURCE, TEST_PRESETS_STORAGE_KEY, TEST_URL_PRESETS, mihomoTabPath, parseEgressRoute, loadVisibleTestPresetIds, nodeSourceKey, type ProbeRoute, type ProxyMode, type ProxyShape, type Tab, type UrlProbe } from './shared';
import { emptyNodeDraft, nodeDraftValid, nodeIdentityValid, nodePayload, nodeToDraft, type NodeDraft } from './node-draft';

const PROXY_GROUP_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PROXY_GROUP_RESERVED_NAMES = new Set([
  'proxy', 'direct', 'reject', 'reject-drop', 'pass', 'global', 'compatible',
]);

/** Rules whose target named a custom group that just disappeared fall back to
 *  the PROXY alias, matching the backend sanitizer (canonical group names are
 *  compared case-insensitively). */
function fallbackRulesForDroppedGroups(
  rules: MihomoCustomRule[] | undefined,
  dropped: ReadonlySet<string>,
): MihomoCustomRule[] | undefined {
  if (!rules || dropped.size === 0) return rules;
  let changed = false;
  const next = rules.map((rule) => {
    const target = typeof rule.target === 'string' ? rule.target.trim().toLowerCase() : '';
    if (!target || !dropped.has(target)) return rule;
    changed = true;
    return { ...rule, target: 'PROXY' };
  });
  return changed ? next : rules;
}

export function useMihomoPanelController(modeProp?: ProxyMode) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const [proxy, setProxy] = useState<ProxyShape | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const navigate = useNavigate();
  const { '*': splat } = useParams();
  // The active section is a ROUTE segment, not view state: `/proxy/egress` and
  // `/proxy/egress/*` render the same shell, so switching sections never drops
  // the controller's drafts or readings. Landing without a canonical section
  // keeps the dashboard visible until EgressPage normalizes the URL.
  const route = parseEgressRoute(splat);
  const routeTab = route.kind === 'mihomo' ? route.tab : null;
  const tab: Tab = routeTab ?? 'dashboard';
  const setTab = useCallback((next: Tab) => {
    if (routeTab === next) return;
    navigate(mihomoTabPath(next));
  }, [navigate, routeTab]);
  const [status, setStatus] = useState<MihomoStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [subs, setSubs] = useState<MihomoSubscription[]>([]);
  /** Cached node identities per subscription for custom-group picking; read
   *  when the Groups tab opens, empty until then. */
  const [subscriptionNodes, setSubscriptionNodes] = useState<MihomoSubscriptionNodes[]>([]);
  const [providers, setProviders] = useState<MihomoProviderInfo[]>([]);
  const [groups, setGroups] = useState<MihomoProxyGroup[]>([]);
  const [nodes, setNodes] = useState<MihomoProxyNode[]>([]);
  const [rules, setRules] = useState<MihomoRuleRow[]>([]);
  /** Latency readings produced by THIS console, keyed by node name. The
   *  controller snapshot only carries provider history; "testing", "timeout"
   *  and "error" exist nowhere else, and folding them into `node.delay` would
   *  let a sentinel masquerade as a measurement. */
  const [delayReadings, setDelayReadings] = useState<Record<string, DelayReading>>({});
  const [group, setGroup] = useState(DEFAULT_MIHOMO_GROUP);
  const [query, setQuery] = useState('');
  const [delaySort, setDelaySort] = useState<'none' | 'asc' | 'desc'>('none');
  /** '' = every source. A mixed selector group draws nodes from several
   *  subscriptions plus the manual list, and "show me only this source" is the
   *  useful cut; `manual` and `sub:<id>` are the stable keys. */
  const [sourceFilter, setSourceFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [groupType, setGroupType] = useState<MihomoGroupType>('select');
  /** The add form only ever creates: editing a row opens `editSub` as a dialog,
   *  so a half-filled add form can never be mistaken for an edit in progress. */
  const [newSub, setNewSub] = useState({ name: '', url: '', interval: String(DEFAULT_MIHOMO_SUB_INTERVAL_SEC), proxy: '' });
  const [editSub, setEditSub] = useState<{ id: string; name: string; url: string; interval: string; proxy: string; enabled: boolean } | null>(null);
  /** Manual-node dialog: null = closed. Its own busy flag keeps the dialog
   *  locked while the core reconciles, without disabling unrelated controls. */
  const [nodeDialog, setNodeDialog] = useState<NodeDraft | null>(null);
  const [nodeCatalog, setNodeCatalog] = useState<MihomoNodeCatalog | null>(null);
  const [nodeFieldError, setNodeFieldError] = useState<{ field?: string; message: string } | null>(null);
  const [nodeBusy, setNodeBusy] = useState(false);
  /** Last unsaved-node probe result; cleared on every field edit so a stale
   *  "reachable" never describes a different server. */
  const [nodeTest, setNodeTest] = useState<{ state: 'idle' | 'running' | 'ok' | 'fail'; ms?: number; error?: string }>({ state: 'idle' });
  /** Connectivity-check results keyed by `<route>|<url>`: each route keeps its own
   *  answer, so switching between the tunnel and direct baselines never
   *  overwrites the other side of the comparison. */
  const [urlProbes, setUrlProbes] = useState<Record<string, UrlProbe>>({});
  /** Which route the probes take. Default `tunnel` keeps the historical
   *  behavior; `direct` is the comparison baseline (no core required). */
  const [probeRoute, setProbeRoute] = useState<ProbeRoute>('tunnel');
  const [urlBatch, setUrlBatch] = useState<{ running: boolean; done: number; total: number }>({ running: false, done: 0, total: 0 });
  /** Endpoint connectivity dialog, opened from the nodes header, the Groups
   *  tab's probe-URL row, or a retired `/mihomo/test` link. An ad-hoc endpoint
   *  typed inside it is a probe target, not a second copy of the config field:
   *  only the Groups tab writes it. */
  const [endpointTestOpen, setEndpointTestOpen] = useState(() => route.kind === 'mihomo' && route.openTest === true);
  const retiredTestLink = route.kind === 'mihomo' && route.openTest === true;
  useEffect(() => {
    if (retiredTestLink) setEndpointTestOpen(true);
  }, [retiredTestLink]);
  const [customTestUrl, setCustomTestUrl] = useState('');
  /** Preset cards the operator wants in the endpoint dialog; persisted in this
   *  browser only — it is a console preference, not gateway config. */
  const [visiblePresetIds, setVisiblePresetIds] = useState<string[]>(() => loadVisibleTestPresetIds());
  const [presetManagerOpen, setPresetManagerOpen] = useState(false);
  const [presetDraftIds, setPresetDraftIds] = useState<string[]>([]);
  /** True while a routing-mode write is in flight: the selector already shows
   *  the requested mode (optimistic), so the mismatch banner — which compares
   *  that baseline against the LAST live snapshot — would flash "LIVE: <old>"
   *  for the two controller round-trips the write needs. A change the operator
   *  just made is not a deviation; suppress the banner until the snapshot is
   *  refreshed, then let a real mismatch (core refused / another client won)
   *  show again. */
  const [routingPending, setRoutingPending] = useState(false);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.getMihomoStatus());
    } catch {
      // The card shows the last known status; a blip must not clear it.
    }
  }, []);

  const refreshSubs = useCallback(async () => {
    const body = await api.getMihomoSubscriptions();
    const list = body.subscriptions || [];
    setSubs(list);
    setProviders(body.providers || []);
    return list;
  }, []);

  const refreshSubscriptionNodes = useCallback(async () => {
    const body = await api.getMihomoSubscriptionNodes();
    setSubscriptionNodes(body.subscriptions || []);
  }, []);


  const refreshNodes = useCallback(async (forGroup?: string) => {
    // Always asked with the group on screen: the server resolves each member's
    // type/delay from the live controller snapshot, so a group the console
    // merely switched to must be requested, not re-mapped from another group's
    // node list (that remap is what produced rows typed "Unknown").
    const body = await api.getMihomoProxies(forGroup);
    setGroups(body.groups || []);
    setNodes(body.nodes || []);
    // Console readings age out like Clash Verge's delay cache: after 30 minutes
    // the number no longer describes the node, so a cell must not keep it.
    setDelayReadings(prev => pruneReadings(prev));
    // The RUNNING group's kind, not the saved config: the console may only pick
    // a node while mihomo is in `select` mode.
    setGroupType(body.groupType ?? 'select');
    if (body.group) setGroup(body.group);
    // A filter that no longer matches anything in the new group would hide every
    // row and look like an empty group; drop it instead.
    setSourceFilter(prev => (prev && (body.nodes || []).some(node => nodeSourceKey(node.source) === prev) ? prev : ''));
  }, []);

  /** A failed fetch and an empty table are different facts: an unreachable
   *  controller used to render as "no rules", which reads as "this config has
   *  no rules" — the opposite of the truth. Keep the reason and show it. */
  const [rulesError, setRulesError] = useState<string | null>(null);
  const refreshRules = useCallback(async () => {
    try {
      setRules(await api.getMihomoRules());
      setRulesError(null);
    } catch (err: any) {
      setRules([]);
      setRulesError(err?.message ? String(err.message) : String(err));
      throw err;
    }
  }, []);

  /** A failed geo read keeps the last report on screen: a transient error must
   *  not turn installed files into "not downloaded". */
  const refreshGeo = useCallback(async () => {
    try {
      setGeo(await api.getMihomoGeo());
    } catch {
      /* keep the last known report */
    }
  }, []);

  useEffect(() => {
    api.getConfig().then(cfg => {
      const next = (cfg.proxy || {}) as ProxyShape;
      if (!next.mode) next.mode = 'manual';
      setProxy(next);
      setSubs(next.mihomo?.subscriptions || []);
      setLoading(false);
    }).catch(console.error);
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if ((modeProp ?? proxy?.mode) !== 'mihomo') return;
    const timer = window.setInterval(() => { void refreshStatus(); }, 4000);
    return () => window.clearInterval(timer);
  }, [modeProp, proxy?.mode, refreshStatus]);

  /** The core's captured output. The ring outlives a crashed core, so reading
   *  it needs no live controller; polling runs only while this section is open. */
  const [coreLogs, setCoreLogs] = useState<MihomoCoreLogLine[]>([]);
  /** DNS capture is lease-based and only runs while the DNS section is open. */
  const [dnsLogs, setDnsLogs] = useState<MihomoDnsLogLine[]>([]);
  /** One-shot DNS test dialog: query goes through the live core's resolver. */
  const [dnsTestOpen, setDnsTestOpen] = useState(false);
  const [dnsTestDomain, setDnsTestDomain] = useState(DEFAULT_DNS_TEST_DOMAIN);
  const [dnsTestRunning, setDnsTestRunning] = useState(false);
  const [dnsTestResult, setDnsTestResult] = useState<MihomoDnsQueryResult | null>(null);
  const [dnsTestError, setDnsTestError] = useState<string | null>(null);
  const dnsTestSeqRef = useRef(0);

  /** IP purity check: goes through the running core's node and is read-only. */
  const [ipPurityOpen, setIpPurityOpen] = useState(false);
  const [ipPurityRunning, setIpPurityRunning] = useState(false);
  const [ipPurityResult, setIpPurityResult] = useState<MihomoIpPurityResult | null>(null);
  const [ipPurityError, setIpPurityError] = useState<string | null>(null);
  const ipPuritySeqRef = useRef(0);
  /** Core and geo downloads run for minutes and may run at the same time. They
   *  live in the module-scope transfer registry (`lib/transferStore`): leaving
   *  the page neither cancels them nor loses their progress readout, because a
   *  route change is not "the app is closing". The gateway still gets told
   *  first-class on a real cancel (each transfer carries its `cancelMihomoTransfer`
   *  key), the partial file stays on disk, and the next click resumes where it
   *  stopped (ADR-0022). */
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);
  /** Active or paused run view of one mihomo transfer, or undefined when idle/finished. */
  const mihomoRun = (transferId: string) => {
    const entry = transfers[transferId];
    if (!entry || (entry.phase !== 'active' && entry.phase !== 'paused')) return undefined;
    return entry.run ?? { stage: 'download' as const, asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 };
  };
  const coreRun = mihomoRun('mihomo:core');

  /** Pause / Resume / Restart / Cancel controls shared by the mihomo transfers
   *  (core binary and geo databases are GitHub release assets fetched through
   *  the same resumable downloader). `restart` re-runs the plan with
   *  `restart: true`, discarding the staged `.part` and starting at byte zero. */
  const mihomoTransferActions = (transferId: string) => {
    const entry = transfers[transferId];
    if (!entry || (entry.phase !== 'active' && entry.phase !== 'paused')) return null;
    return (
      <>
        {entry.phase === 'active' && canPauseTransfer(transferId) && (
          <button className="btn btn-sm" onClick={() => pauseTransfer(transferId)}>
            {t('localModels.modelDownloadPause')}
          </button>
        )}
        {entry.phase === 'paused' && (
          <button className="btn btn-sm" onClick={() => resumeTransfer(transferId)}>
            {t('localModels.modelDownloadResume')}
          </button>
        )}
        {canRestartTransfer(transferId) && (
          <button className="btn btn-sm" onClick={() => restartTransfer(transferId)}>
            {t('localModels.modelDownloadRestart')}
          </button>
        )}
        <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>
          <Square size={ICON_SIZE['sm']} />
          <span>{t('common.cancel')}</span>
        </button>
      </>
    );
  };

  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const logFollowRef = useRef(true);
  /** Last row id held locally — the incremental poll's cursor. */
  const logCursorRef = useRef<string | undefined>(undefined);
  const dnsLogCursorRef = useRef<string | undefined>(undefined);
  const refreshLogs = useCallback(async () => {
    try {
      const page = await api.getMihomoLogs(logCursorRef.current);
      setCoreLogs((prev) => {
        // A reset (first poll, ring eviction, or a clear) replaces the copy;
        // otherwise the tick appends only the rows that are new.
        const merged = page.reset ? page.lines : [...prev, ...page.lines];
        return merged.length > MIHOMO_LOG_RING_CAPACITY
          ? merged.slice(merged.length - MIHOMO_LOG_RING_CAPACITY)
          : merged;
      });
      const last = page.lines[page.lines.length - 1];
      if (last) logCursorRef.current = last.id;
      else if (page.reset) logCursorRef.current = undefined;
    } catch {
      // A failed poll keeps the previous lines: a gateway restart must not
      // blank the pane that exists to explain failures.
    }
  }, []);

  const refreshDnsLogs = useCallback(async () => {
    try {
      const page = await api.getMihomoDnsLogs(dnsLogCursorRef.current);
      setDnsLogs((prev) => {
        const merged = page.reset ? page.lines : [...prev, ...page.lines];
        return merged.length > MIHOMO_DNS_LOG_RING_CAPACITY
          ? merged.slice(merged.length - MIHOMO_DNS_LOG_RING_CAPACITY)
          : merged;
      });
      const last = page.lines[page.lines.length - 1];
      if (last) dnsLogCursorRef.current = last.id;
      else if (page.reset) dnsLogCursorRef.current = undefined;
      return page;
    } catch {
      return null;
    }
  }, []);

  /** Controller-backed actions need a live core; without one the API answers 409.
   * Keep the buttons clickable: explain and send the operator to the core card. */
  const coreReady = status?.running === true;
  /** The configured MATCH group. The Nodes tab may browse a custom group, but
   *  every other surface describes this main route. */
  const mainGroup = (proxy?.mihomo?.selectedGroup ?? '').trim() || DEFAULT_MIHOMO_GROUP;

  useEffect(() => {
    if (tab === 'nodes' || group === mainGroup) return;
    setGroup(mainGroup);
    void refreshNodes(mainGroup).catch(() => {});
  }, [tab, group, mainGroup, refreshNodes]);

  useEffect(() => {
    if (tab === 'subscriptions') void refreshSubs().catch(console.error);
    if (tab === 'groups') void refreshSubscriptionNodes().catch(() => {});
    if (tab === 'nodes') {
      void refreshNodes().catch(toastFailure);
      void ensureNodeCatalog();
    }
    if (tab === 'rules') {
      if (coreReady) void refreshRules().catch(toastFailure);
      else {
        // The live table is what the running core loaded; a deep link or reload
        // on this section must not toast + bounce to General just because the
        // core is down. The section renders the offline hint instead.
        setRules([]);
        setRulesError(null);
      }
    }
    if (tab === 'general') void refreshGeo();
  }, [tab, coreReady, refreshSubs, refreshSubscriptionNodes, refreshNodes, refreshRules, refreshGeo]);

  // Two seconds is a diagnostic cadence, not a live tail: the core logs at
  // warning level, so there is rarely more than a line per event.
  useEffect(() => {
    if (tab !== 'logs') return;
    void refreshLogs();
    const timer = window.setInterval(() => { void refreshLogs(); }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, refreshLogs]);

  // DNS capture raises the live core to debug and holds a short lease that
  // each poll renews; leaving the DNS section or unmounting restores `warning`.
  // An adopted core has no captured stdout, so it is not activated.
  useEffect(() => {
    if (tab !== 'dns') return;
    if (!status?.running || status?.adopted) return;
    let cancelled = false;
    let timer: number | null = null;
    let inFlight = false;
    let stopped = false;
    const stopCapture = () => {
      if (stopped) return;
      stopped = true;
      void api.setMihomoDnsCapture(false).catch(() => {});
    };
    const activate = async (): Promise<void> => {
      try {
        await api.setMihomoDnsCapture(true);
      } catch {
        return;
      }
      if (cancelled) return;
      dnsLogCursorRef.current = undefined;
      setDnsLogs([]);
      await refreshDnsLogs();
    };
    const tick = async (): Promise<void> => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const page = await refreshDnsLogs();
        if (cancelled) return;
        if (page && !page.active) {
          // The lease lapsed while the tab was hidden or throttled: re-arm and
          // start a fresh ring so the pane does not keep stale debug lines.
          await activate();
        }
      } finally {
        inFlight = false;
      }
    };
    void activate().then(() => {
      if (cancelled) return;
      timer = window.setInterval(() => { void tick(); }, 2000);
    });
    return () => {
      cancelled = true;
      if (timer != null) window.clearInterval(timer);
      stopCapture();
      // The backend ring is scoped to the capture session; drop the local
      // copy too so a stopped/adopted core or a revisit never shows stale lines.
      dnsLogCursorRef.current = undefined;
      setDnsLogs([]);
    };
  }, [tab, status?.running, status?.adopted, refreshDnsLogs]);

  // Leaving the DNS section closes the test dialog: the controller outlives
  // tabs, so an open dialog would otherwise reappear on return.
  useEffect(() => {
    if (tab === 'dns' || !dnsTestOpen) return;
    dnsTestSeqRef.current += 1;
    setDnsTestOpen(false);
    setDnsTestRunning(false);
  }, [tab, dnsTestOpen]);

  // The IP purity dialog belongs to the nodes section and closes on leave.
  useEffect(() => {
    if (tab === 'nodes' || !ipPurityOpen) return;
    ipPuritySeqRef.current += 1;
    setIpPurityOpen(false);
    setIpPurityRunning(false);
  }, [tab, ipPurityOpen]);

  // The endpoint-test dialog belongs to the nodes section and closes on leave.
  useEffect(() => {
    if (tab === 'nodes' || !endpointTestOpen) return;
    setPresetManagerOpen(false);
    setEndpointTestOpen(false);
  }, [tab, endpointTestOpen]);

  // Follow the tail unless the operator scrolled up to read an earlier line.
  useEffect(() => {
    if (!logFollowRef.current) return;
    const el = logScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [coreLogs, dnsLogs, tab]);

  const mihomo = proxy?.mihomo ?? {};
  const mode: ProxyMode = modeProp ?? (proxy?.mode === 'mihomo' ? 'mihomo' : 'manual');

  /** Validate a custom group name the same way the config sanitizer does, so a
   *  save never silently drops a group the operator just typed. */
  const proxyGroupNameError = useCallback((name: string, index = -1): 'invalid' | 'reserved' | null => {
    const value = name.trim();
    if (!value || !PROXY_GROUP_NAME_RE.test(value)) return 'invalid';
    const key = value.toLowerCase();
    if (PROXY_GROUP_RESERVED_NAMES.has(key) || key === mainGroup.toLowerCase()) return 'reserved';
    if ((mihomo.subscriptions ?? []).some((sub) => sub.id.toLowerCase() === key)) return 'reserved';
    if ((mihomo.manualNodes ?? []).some((node) => node.name.toLowerCase() === key)) return 'reserved';
    if ((mihomo.groups ?? []).some((item, i) => i !== index && item.name.toLowerCase() === key)) return 'reserved';
    return null;
  }, [mainGroup, mihomo.groups, mihomo.manualNodes, mihomo.subscriptions]);

  // The header pill names the live node on EVERY scope, so the node list is
  // fetched once as soon as a core is running — not only when the nodes tab is
  // opened. An offline core has nothing to report and is not polled.
  useEffect(() => {
    if (!coreReady || nodes.length > 0) return;
    void refreshNodes().catch(() => {});
  }, [coreReady, nodes.length, refreshNodes]);

  /** Land on the core card: the Mihomo scope's basic-settings tab. */
  const showCoreCard = () => {
    setTab('general');
    requestAnimationFrame(() => {
      document.getElementById('mihomo-core-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const requireCore = (): boolean => {
    if (coreReady) return true;
    toast.error(t('proxy.notRunning'));
    showCoreCard();
    return false;
  };

  /** A 409 `not-running` means the core is down, not that the request failed. */
  const toastFailure = (err: unknown) => {
    const code = err instanceof OcApiError ? err.reasonCode : undefined;
    const key = code ? CORE_ERROR_KEYS[code] : undefined;
    if (key) {
      toast.error(t(key));
      if (code === 'not-running') showCoreCard();
      return;
    }
    toast.error(`${t('common.failed')}: ${(err as any)?.message || err}`);
  };

  /** Failed core/install operation (plain result, not a thrown error). */
  const toastResultFailure = (result: { error?: string | null; code?: string | null }) => {
    const key = result.code ? CORE_ERROR_KEYS[result.code] : undefined;
    toast.error(key ? t(key) : (result.error || t('proxy.notRunning')));
  };

  const clearCoreLogs = async () => {
    try {
      await api.clearMihomoLogs();
      logCursorRef.current = undefined;
      setCoreLogs([]);
    } catch (err) {
      toastFailure(err);
    }
  };

  const clearDnsLogs = async () => {
    try {
      await api.clearMihomoDnsLogs();
      dnsLogCursorRef.current = undefined;
      setDnsLogs([]);
    } catch (err) {
      toastFailure(err);
    }
  };

  const openDnsTest = () => {
    dnsTestSeqRef.current += 1;
    setDnsTestDomain(DEFAULT_DNS_TEST_DOMAIN);
    setDnsTestResult(null);
    setDnsTestError(null);
    setDnsTestRunning(false);
    setDnsTestOpen(true);
  };

  const closeDnsTest = () => {
    dnsTestSeqRef.current += 1;
    setDnsTestOpen(false);
    setDnsTestRunning(false);
  };

  const runDnsTest = async () => {
    const domain = dnsTestDomain.trim();
    if (!domain || dnsTestRunning) return;
    const seq = ++dnsTestSeqRef.current;
    setDnsTestRunning(true);
    setDnsTestError(null);
    setDnsTestResult(null);
    try {
      const result = await api.queryMihomoDns(domain, { lang });
      if (seq !== dnsTestSeqRef.current) return;
      setDnsTestResult(result);
    } catch (err) {
      if (seq !== dnsTestSeqRef.current) return;
      const code = err instanceof OcApiError ? err.reasonCode : undefined;
      const key = code ? CORE_ERROR_KEYS[code] : undefined;
      setDnsTestError(key ? t(key) : ((err as any)?.message || String(err)));
    } finally {
      if (seq === dnsTestSeqRef.current) setDnsTestRunning(false);
      void refreshDnsLogs();
    }
  };

  const openIpPurity = () => {
    setIpPurityOpen(true);
  };

  const closeIpPurity = () => {
    ipPuritySeqRef.current += 1;
    setIpPurityOpen(false);
    setIpPurityRunning(false);
  };

  const openEndpointTest = () => {
    setEndpointTestOpen(true);
  };

  const closeEndpointTest = () => {
    setPresetManagerOpen(false);
    setEndpointTestOpen(false);
  };

  const runIpPurity = async () => {
    if (ipPurityRunning) return;
    const seq = ++ipPuritySeqRef.current;
    setIpPurityRunning(true);
    setIpPurityError(null);
    setIpPurityResult(null);
    try {
      const result = await api.queryMihomoIpPurity();
      if (seq !== ipPuritySeqRef.current) return;
      setIpPurityResult(result);
    } catch (err) {
      if (seq !== ipPuritySeqRef.current) return;
      const code = err instanceof OcApiError ? err.reasonCode : undefined;
      const key = code ? CORE_ERROR_KEYS[code] : undefined;
      setIpPurityError(key ? t(key) : ((err as any)?.message || String(err)));
    } finally {
      if (seq === ipPuritySeqRef.current) setIpPurityRunning(false);
    }
  };

  /** Outbound mode changes apply to the LIVE core (no restart) and persist. */
  const changeRoutingMode = async (mode: MihomoRoutingMode) => {
    const previous = proxy?.mihomo?.routingMode ?? 'rule';
    patchMihomo({ routingMode: mode });
    setRoutingPending(true);
    try {
      const result = await api.setMihomoRoutingMode(mode);
      if (result.routingMode) patchMihomo({ routingMode: result.routingMode });
      await refreshStatus();
      if (result.warning) toast.error(t('proxy.routingNotApplied'));
    } catch (err) {
      patchMihomo({ routingMode: previous });
      toastFailure(err);
    } finally {
      setRoutingPending(false);
    }
  };

  /** Baseline key for the unsaved badge. `mihomo.enabled` is excluded: the
   *  backend derives it from `proxy.mode`, so it is not an edit made here. */
  const mihomoKey = (p: ProxyShape) => {
    const draft: Record<string, unknown> = { ...(p.mihomo || {}) };
    delete draft.enabled;
    return JSON.stringify(draft);
  };

  const patchMihomo = (partial: NonNullable<ProxyShape['mihomo']>) => setProxy(prev => ({
    ...(prev || {}),
    mihomo: { ...(prev?.mihomo || {}), ...partial },
  }));

  /**
   * The slice of `proxy` this page owns. `mode`, `enabled` and `url` belong to
   * EgressPage and are never rewritten here. `mihomo.enabled` is a backend
   * derivation of the mode, so it is dropped too — writing it back would just
   * restate a value this page does not own.
   */
  const mihomoDraft = (): NonNullable<ProxyShape['mihomo']> => {
    const draft: NonNullable<ProxyShape['mihomo']> = { ...mihomo };
    delete draft.enabled;
    return draft;
  };

  const draftKey = JSON.stringify(mihomoDraft());
  // Baseline for the "unsaved" badge: captured once after the first load and
  // refreshed after every successful write. Node selection counts too — the file
  // on disk really does differ until a save lands.
  const [savedKey, setSavedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!proxy) return;
    setSavedKey(prev => prev ?? JSON.stringify(mihomoDraft()));
  }, [proxy]);
  const dirty = savedKey !== null && savedKey !== draftKey;

  /**
   * Merge-on-write. Three pages share one `proxy:` section, so a save here must
   * re-read the document first: writing this page's load-time snapshot would
   * roll back a mode/URL change made on EgressPage (or patterns edited on
   * EgressPatternsPage) since the console opened. Returns the section as written
   * so the caller can adopt it as the new baseline.
   */
  const persistMihomo = async (): Promise<ProxyShape> => {
    const cfg = await api.getConfig();
    const latest = (cfg.proxy || {}) as ProxyShape;
    const next: ProxyShape = {
      ...latest,
      mihomo: { ...(latest.mihomo || {}), ...mihomoDraft() },
    };
    await api.saveConfig({ proxy: next });
    return next;
  };

  const handleSave = async () => {
    if (!proxy) return;
    setSaving(true);
    try {
      const next = await persistMihomo();
      setProxy(next);
      setSavedKey(mihomoKey(next));
      toast.success(t('proxy.savedNotice'));
      void refreshStatus();
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setSaving(false);
    }
  };

  // Operator-authored rules. Kept separate from the live table below: this is
  // the DRAFT the console writes into the generated config, the table is what
  // the running core actually loaded.
  const [customRules, setCustomRules] = useState<MihomoCustomRule[]>([]);
  const [customRulesDirty, setCustomRulesDirty] = useState(false);
  const [customRulesSynced, setCustomRulesSynced] = useState(false);
  /** Batch selection: row indices in the draft. Cleared whenever rows move. */
  const [ruleSel, setRuleSel] = useState<Set<number>>(new Set());
  const [importOpen, setImportOpen] = useState(false);
  const [importSource, setImportSource] = useState<'subscription' | 'text'>('subscription');
  const [importSubId, setImportSubId] = useState('');
  const [importText, setImportText] = useState('');
  const [importMap, setImportMap] = useState(true);
  const [importResult, setImportResult] = useState<MihomoRuleImportResult | null>(null);
  /** Rows the operator ticked in the preview. Import is two-phase on purpose:
   *  parsing is cheap, but moving traffic is not — nothing lands in the draft
   *  until the list on screen has been agreed to. */
  const [importPicked, setImportPicked] = useState<Set<number>>(new Set());
  /** "Default rules" dialog: LAN baseline + the opt-in CN direct preset. The
   *  rows come from the backend (one declaration, shared with the ones seeded
   *  into a fresh config) — the console never hardcodes a payload. */
  const [presetOpen, setPresetOpen] = useState(false);
  const [presetRows, setPresetRows] = useState<{ defaults: MihomoCustomRule[]; cn: MihomoCustomRule[] } | null>(null);
  const [presetPickDefaults, setPresetPickDefaults] = useState(true);
  const [presetPickCn, setPresetPickCn] = useState(false);
  const [presetGeoPresent, setPresetGeoPresent] = useState(false);
  /** The CN-preset geo download lives in the transfer store: progress and busy
   *  state derive from it, so both survive a route switch. */
  const presetEntry = transfers['mihomo:geo:machine'];
  const presetRun = mihomoRun('mihomo:geo:machine');
  const presetPaused = presetEntry?.phase === 'paused';
  const presetBusy = presetRun !== undefined;
  /** Installed geo databases (GEOIP/GEOSITE rules read them). Their refresh is
   *  an explicit operator action: the core itself never downloads them, and a
   *  missing pair makes both the rule save and the core start refuse. */
  const [geo, setGeo] = useState<MihomoGeoReport | null>(null);
  const [geoRoute, setGeoRoute] = useState<MihomoGeoRoute>('machine');
  const geoSyncEntry = transfers[`mihomo:geo:${geoRoute}`];
  const geoSyncRun = mihomoRun(`mihomo:geo:${geoRoute}`);
  const geoSyncPaused = geoSyncEntry?.phase === 'paused';
  const geoBusy = geoSyncRun !== undefined;
  /** The rules section has TWO views that never render together: the editable
   *  draft and the read-only table of what the core actually loaded. Mixing them
   *  on one screen made the operator guess which rows were in force. */
  const [rulesView, setRulesView] = useState<'edit' | 'live'>('live');
  /** Bucket used for rows that carry no provenance label. */
  const [ruleSourceFilter, setRuleSourceFilter] = useState('');
  /** Preview filter: a 200-row import is a haystack, not a list. */
  const [importFilter, setImportFilter] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  useEffect(() => {
    if (!proxy || customRulesSynced) return;
    setCustomRules(proxy.mihomo?.rules ?? []);
    setCustomRulesSynced(true);
  }, [proxy, customRulesSynced]);

  const editRule = (index: number, patch: Partial<MihomoCustomRule>) => {
    setCustomRules(prev => prev.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
    setCustomRulesDirty(true);
  };

  const addRule = (rule: MihomoCustomRule) => {
    setCustomRules(prev => [...prev, { type: rule.type, payload: rule.payload, target: rule.target }]);
    setCustomRulesDirty(true);
  };

  const removeRule = (index: number) => {
    setCustomRules(prev => prev.filter((_, i) => i !== index));
    setCustomRulesDirty(true);
  };

  /** Order is the semantics: earlier rules win, so moving a row changes routing. */
  const moveRule = (index: number, delta: number) => {
    setCustomRules(prev => {
      const next = [...prev];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setCustomRulesDirty(true);
  };

  const saveCustomRules = async () => {
    setBusy('rules');
    try {
      const result = await api.setMihomoCustomRules(customRules);
      const savedRules = result.rules ?? customRules;
      setCustomRules(savedRules);
      setCustomRulesDirty(false);
      // The rule write is a whole-list PUT that persists server-side; keep the
      // page's `proxy` copy in step, or the next general save (which rewrites
      // the whole proxy section) would quietly restore the old rule table.
      if (proxy) {
        const nextProxy: ProxyShape = { ...proxy, mihomo: { ...mihomo, rules: savedRules } };
        setProxy(nextProxy);
        if (!dirty) {
          setSavedKey(mihomoKey(nextProxy));
        }
      }
      toast.success(t('proxy.rulesApply'));
      await refreshStatus();
      await refreshRules().catch(() => {});
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const customRulesValid = customRules.every(rule => rule.payload.trim().length > 0);

  const openPresets = async () => {
    setPresetRows(null);
    setPresetPickDefaults(true);
    setPresetPickCn(false);
    setPresetOpen(true);
    try {
      const [presets, geo] = await Promise.all([api.getMihomoRulePresets(), api.getMihomoGeo()]);
      setPresetRows({ defaults: presets.defaults, cn: presets.cn });
      setPresetGeoPresent(geo.present);
    } catch (err: any) {
      setPresetOpen(false);
      toastFailure(err);
    }
  };

  /**
   * Add the ticked preset rows to the draft (deduped — re-applying is normal).
   * A CN preset row cannot exist without the geo databases: the save route and
   * the core start both refuse one, so the download happens HERE, before the
   * rows land in the draft rather than as a failed save afterwards.
   */
  const applyPresets = async () => {
    if (!presetRows) return;
    const wanted = [
      ...(presetPickDefaults ? presetRows.defaults : []),
      ...(presetPickCn ? presetRows.cn : []),
    ];
    if (wanted.length === 0) return;
    try {
      if (presetPickCn && !presetGeoPresent) {
        // The geo download runs in the transfer store: progress survives a
        // route switch, and `await` still gates the rule merge below on it.
        const geoResult: { current: Awaited<ReturnType<typeof api.downloadMihomoGeo>> | null } = { current: null };
        await startTransfer('mihomo:geo:machine', {
          initial: { stage: 'download', asset: 'geoip', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
          cancelRemote: () => api.cancelMihomoTransfer('geo:machine'),
          request: (signal, onEvent, runOpts) => api.downloadMihomoGeo('machine', {
            onProgress: (file, downloaded, total) => onEvent({ stage: 'download', asset: file, downloaded, total }),
            ...(runOpts?.restart ? { restart: true } : {}),
            signal,
          }),
          onOk: (result) => { geoResult.current = result; },
        });
        if (!geoResult.current || !geoResult.current.ok || !geoResult.current.present) {
          if (geoResult.current) toast.error(t(CORE_ERROR_KEYS[geoResult.current.code ?? ''] ?? 'proxy.errGeoDownload'));
          return;
        }
        setPresetGeoPresent(true);
      }
      const seen = new Set(customRules.map(rule => `${rule.type}|${rule.payload}|${rule.target}`));
      const merged = [...customRules];
      let added = 0;
      for (const rule of wanted) {
        const key = `${rule.type}|${rule.payload}|${rule.target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(rule);
        added += 1;
      }
      if (added > 0) {
        setCustomRules(merged);
        setCustomRulesDirty(true);
        toast.success(t('proxy.rulesPresetAdded', { n: added }));
      } else {
        toast.success(t('proxy.rulesPresetNothing'));
      }
      setPresetOpen(false);
    } catch (err: any) {
      if (!isAbortError(err)) toastFailure(err);
    }
  };

  /**
   * Refresh the geo databases over the selected route (ADR-0022). `refresh` makes
   * "sync" mean what the button says — existing (possibly stale) copies are
   * replaced — while a failed download keeps the old files: new bytes land in
   * a temp file first.
   */
  const syncGeo = () => {
    const transferId = `mihomo:geo:${geoRoute}`;
    void startTransfer<Awaited<ReturnType<typeof api.downloadMihomoGeo>>>(transferId, {
      initial: { stage: 'download', asset: 'geoip', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
      cancelRemote: () => api.cancelMihomoTransfer(`geo:${geoRoute}`),
      request: (signal, onEvent, runOpts) => api.downloadMihomoGeo(geoRoute, {
        refresh: true,
        ...(runOpts?.restart ? { restart: true } : {}),
        onProgress: (file, downloaded, total) => onEvent({ stage: 'download', asset: file, downloaded, total }),
        signal,
      }),
      onOk: (result) => {
        if (result.ok && result.present) toast.success(t('proxy.geoSyncDone'));
        else toast.error(t(CORE_ERROR_KEYS[result.code ?? ''] ?? 'proxy.errGeoDownload'));
        void refreshGeo();
      },
      onCancelled: () => { void refreshGeo(); },
      onError: (message) => { toast.error(message); void refreshGeo(); },
    });
  };

  const toggleRuleSel = (index: number) => {
    setRuleSel(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  /** Backend-stamped provenance labels are rendered localized; any other label
   *  is a subscription name and passes through verbatim. */
  const ruleSourceLabel = (source?: string): string => {
    const label = source?.trim();
    if (label === 'default') return t('proxy.rulesSourceDefault');
    if (label === 'preset') return t('proxy.rulesSourcePreset');
    return label || t('proxy.rulesSourceManual');
  };

  /** Provenance labels present in the draft, with row counts ('' = all). */
  const ruleSourceOptions = (() => {
    const counts = new Map<string, number>();
    let unlabelled = 0;
    for (const rule of customRules) {
      const label = rule.source?.trim();
      if (!label) unlabelled += 1;
      else counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const rows = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value, label: ruleSourceLabel(value), meta: String(count) }));
    if (unlabelled > 0) rows.push({ value: MANUAL_RULE_SOURCE, label: t('proxy.rulesSourceManual'), meta: String(unlabelled) });
    return rows;
  })();

  /** Rows the operator can see right now — selection and select-all follow the
   *  filter, so "clean up by source" is one tick plus delete. */
  const ruleRows = customRules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => !ruleSourceFilter || (rule.source?.trim() || MANUAL_RULE_SOURCE) === ruleSourceFilter);
  const visibleRuleIndexes = ruleRows.map(row => row.index);

  const allRulesSelected = visibleRuleIndexes.length > 0 && visibleRuleIndexes.every(index => ruleSel.has(index));
  const toggleAllRules = () => {
    setRuleSel(allRulesSelected ? new Set() : new Set(visibleRuleIndexes));
  };

  /** Batch target rewrite — the reason a multi-select matters after an import. */
  const batchSetTarget = (target: MihomoRuleTarget) => {
    setCustomRules(prev => prev.map((rule, index) => (ruleSel.has(index) ? { ...rule, target } : rule)));
    setCustomRulesDirty(true);
  };

  const batchRemove = () => {
    setCustomRules(prev => prev.filter((_, index) => !ruleSel.has(index)));
    setRuleSel(new Set());
    setCustomRulesDirty(true);
  };

  /** Moving a contiguous block keeps the selected rows together; the indices are
   *  walked in the direction of travel so no row is shifted twice. */
  const batchMove = (delta: number) => {
    setCustomRules(prev => {
      const next = [...prev];
      const ordered = [...ruleSel].sort((a, b) => (delta < 0 ? a - b : b - a));
      for (const index of ordered) {
        const target = index + delta;
        if (target < 0 || target >= next.length) continue;
        [next[index], next[target]] = [next[target], next[index]];
      }
      return next;
    });
    setRuleSel(new Set());
    setCustomRulesDirty(true);
  };

  const runImport = async () => {
    setImportBusy(true);
    try {
      const result = await api.importMihomoRules({
        source: importSource,
        subscriptionId: importSource === 'subscription' ? importSubId : undefined,
        text: importSource === 'text' ? importText : undefined,
        mapUnknownTarget: importMap,
      });
      setImportResult(result);
      // Preview first: every parsed row starts ticked, and the operator unticks
      // what should stay out. No merge happens here.
      setImportPicked(new Set(result.rules.map((_, index) => index)));
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setImportBusy(false);
    }
  };

  const importPreview = importResult?.rules ?? [];
  const importQuery = importFilter.trim().toLowerCase();
  /** Indices into `importPreview` (the checkbox set is indexed by the FULL list,
   *  so filtering never drops a tick the operator already made). */
  const importVisible = importPreview
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => !importQuery
      || rule.payload.toLowerCase().includes(importQuery)
      || rule.type.toLowerCase().includes(importQuery)
      || rule.target.toLowerCase().includes(importQuery));

  const toggleImportPick = (index: number) => {
    setImportPicked(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  /** Merge ONLY the ticked rows into the draft. Duplicates of rows already in the
   *  list are skipped (an import must be idempotent — re-importing is normal). */
  const commitImport = () => {
    const picked = importPreview.filter((_, index) => importPicked.has(index));
    if (picked.length === 0) return;
    const seen = new Set(customRules.map(rule => `${rule.type}|${rule.payload}|${rule.target}`));
    const merged = [...customRules];
    let added = 0;
    for (const rule of picked) {
      const key = `${rule.type}|${rule.payload}|${rule.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(rule);
      added += 1;
    }
    setCustomRules(merged);
    if (added > 0) setCustomRulesDirty(true);
    toast.success(t('proxy.rulesImportAdded', { n: added }));
    setImportOpen(false);
    setImportResult(null);
    setImportPicked(new Set());
  };

  /**
   * Adopt the run policy the server just persisted. The start/stop routes write
   * `mihomo.autoStart` themselves (that is what makes the intent survive the
   * next unrelated config save), so the local copy is stale right after a click.
   * Only that one field is pulled back — a draft typed but not saved stays.
   */
  const adoptAutoStart = async () => {
    try {
      const cfg = await api.getConfig();
      const value = ((cfg.proxy || {}) as ProxyShape).mihomo?.autoStart;
      if (value === undefined) return;
      patchMihomo({ autoStart: value });
      // Rewriting the baseline too: this write came from the server, not from an
      // unsaved edit, so the badge must not light up because of it.
      setSavedKey(JSON.stringify({ ...mihomoDraft(), autoStart: value }));
    } catch {
      // The status pill already answers whether the core is up; a failed config
      // read here only costs the toggle its precision until the next refresh.
    }
  };

  /**
   * Run policy, persisted the moment it is flipped — unlike the rest of this
   * card, which is a draft until Save. The point of the switch is to change what
   * happens at boot, so leaving it as an unsaved draft would be misleading.
   */
  const setAutoStart = async (value: boolean) => {
    setBusy('autoStart');
    try {
      const cfg = await api.getConfig();
      const latest = (cfg.proxy || {}) as ProxyShape;
      const next: ProxyShape = {
        ...latest,
        // The draft rides along: this is a save, and silently dropping typed but
        // unsaved fields would be a worse surprise than committing them.
        mihomo: { ...(latest.mihomo || {}), ...mihomoDraft(), autoStart: value },
      };
      await api.saveConfig({ proxy: next });
      setProxy(next);
      setSavedKey(mihomoKey(next));
      await refreshStatus();
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const runCore = async (action: 'start' | 'stop' | 'restart' | 'install') => {
    // The install download runs in the module-scope transfer registry: a route
    // switch does not cancel it, and the card re-attaches to its progress on
    // return. The store entry drives the button label and the cancel control.
    if (action === 'install') {
      void startTransfer<InstallMihomoResult>('mihomo:core', {
        initial: { stage: 'download', asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
        cancelRemote: () => api.cancelMihomoTransfer('core'),
        request: (signal, onEvent, runOpts) => api.installMihomo(
          (downloaded, total) => onEvent({ stage: 'download', asset: '', downloaded, total }),
          signal,
          runOpts?.restart ? { restart: true } : {},
        ),
        onOk: (result) => {
          if (result.ok === false || result.status === 'error') toastResultFailure(result);
          else toast.success(t('proxy.installed'));
          void refreshStatus();
        },
        onError: (message) => toast.error(message),
      });
      return;
    }
    setBusy(action);
    try {
      if (proxy) {
        const next = await persistMihomo();
        setProxy(next);
        setSavedKey(mihomoKey(next));
      }
      const result = action === 'start' ? await api.startMihomo()
        : action === 'stop' ? await api.stopMihomo()
        : await api.restartMihomo();
      if (result.ok === false || result.status === 'error') {
        toastResultFailure(result);
      } else {
        toast.success(t('proxy.savedNotice'));
      }
      await refreshStatus();
      await adoptAutoStart();
    } catch (err: any) {
      // A cancelled transfer is an outcome, not a failure (ADR-0022).
      if (!isAbortError(err)) toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  /** Install button label: percentage while the size is known, MB otherwise. */
  const installLabel = (): string => {
    if (!coreRun) return status?.installed ? t('proxy.reinstall') : t('proxy.install');
    if (coreRun.total > 0) {
      const pct = Math.min(100, Math.floor((coreRun.downloaded / coreRun.total) * 100));
      return t('proxy.installingPct', { pct });
    }
    if (coreRun.downloaded > 0) return t('proxy.installingSize', { mb: (coreRun.downloaded / 1048576).toFixed(1) });
    return t('proxy.installing');
  };

  /** Add form: always creates and always enabled. The enable state is a row
   *  property (see `toggleSub`), never a field of the create form. */
  const addSub = async () => {
    const interval = Number(newSub.interval);
    setBusy('sub');
    try {
      await api.addMihomoSubscription({
        name: newSub.name.trim(),
        url: newSub.url.trim(),
        interval: Number.isFinite(interval) ? interval : DEFAULT_MIHOMO_SUB_INTERVAL_SEC,
        proxy: newSub.proxy.trim(),
        enabled: true,
      });
      setNewSub({ name: '', url: '', interval: String(DEFAULT_MIHOMO_SUB_INTERVAL_SEC), proxy: '' });
      commitSubs(await refreshSubs());
      toast.success(t('proxy.savedNotice'));
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const saveSubEdit = async () => {
    if (!editSub) return;
    const interval = Number(editSub.interval);
    setBusy('sub');
    try {
      await api.updateMihomoSubscription(editSub.id, {
        name: editSub.name.trim(),
        url: editSub.url.trim(),
        interval: Number.isFinite(interval) ? interval : DEFAULT_MIHOMO_SUB_INTERVAL_SEC,
        proxy: editSub.proxy.trim(),
        enabled: editSub.enabled,
      });
      setEditSub(null);
      commitSubs(await refreshSubs());
      toast.success(t('proxy.savedNotice'));
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  /** Per-row enable/disable: a one-click state flip, not a form edit. Applied
   *  optimistically because a refresh round-trip on a slow core makes a plain
   *  toggle feel broken; the previous value is restored if the write fails. */
  const toggleSub = async (sub: MihomoSubscription, enabled: boolean) => {
    const previous = sub.enabled !== false;
    setSubs(prev => prev.map(item => (item.id === sub.id ? { ...item, enabled } : item)));
    setBusy(`toggle:${sub.id}`);
    try {
      const result = await api.updateMihomoSubscription(sub.id, { enabled });
      if (result.status === 'error') {
        setSubs(prev => prev.map(item => (item.id === sub.id ? { ...item, enabled: previous } : item)));
        toast.error(result.message || t('common.failed'));
        return;
      }
      commitSubs(await refreshSubs());
      toast.success(t('proxy.savedNotice'));
    } catch (err: any) {
      setSubs(prev => prev.map(item => (item.id === sub.id ? { ...item, enabled: previous } : item)));
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const removeSub = async (sub: MihomoSubscription) => {
    const ok = await confirm({ title: t('proxy.subDelete'), description: sub.name, danger: true, confirmLabel: t('common.delete') });
    if (!ok) return;
    try {
      await api.deleteMihomoSubscription(sub.id);
      commitSubs(await refreshSubs());
    } catch (err: any) {
      toastFailure(err);
    }
  };

  /** Keep the page's `proxy` copy of the subscription list in step with what the
   *  server just wrote: a general save (and the implicit save before start /
   *  stop / restart) rewrites the whole proxy section, so a stale copy would
   *  silently undo the subscription mutation. Rebaseline the unsaved badge only
   *  when the page was clean — a subscription write never persisted other edits. */
  const commitSubs = (next: MihomoSubscription[]) => {
    setSubs(next);
    if (!proxy) return;
    // A deleted subscription loses its picked nodes in the stored config (the
    // loader only accepts configured ids); mirror that in the draft so the
    // Groups tab never keeps a node no save can retain. A disabled subscription
    // stays configured and keeps its picked nodes.
    const knownSubs = new Set(next.map((sub) => sub.id));
    const currentGroups = mihomo.groups ?? [];
    const droppedGroups = new Set<string>();
    let groupsChanged = false;
    const groups: MihomoProxyGroupConfig[] = [];
    for (const group of currentGroups) {
      const picks = group.subscriptionNodes;
      if (!picks) {
        groups.push(group);
        continue;
      }
      const kept = Object.entries(picks).filter(([id]) => knownSubs.has(id));
      if (kept.length === Object.keys(picks).length) {
        groups.push(group);
        continue;
      }
      groupsChanged = true;
      const nextGroup: MihomoProxyGroupConfig = kept.length === 0
        ? (() => {
          const rest = { ...group };
          delete rest.subscriptionNodes;
          return rest;
        })()
        : { ...group, subscriptionNodes: Object.fromEntries(kept) };
      // The backend sanitizer drops a memberless group; mirror it in the draft
      // and move rules that targeted the group to the PROXY alias.
      if ((nextGroup.proxies ?? []).length === 0 && Object.keys(nextGroup.subscriptionNodes ?? {}).length === 0) {
        droppedGroups.add(group.name.toLowerCase());
        continue;
      }
      groups.push(nextGroup);
    }
    const nextRules = fallbackRulesForDroppedGroups(mihomo.rules, droppedGroups);
    let nextSelectedNodes = mihomo.selectedNodes;
    if (droppedGroups.size > 0 && mihomo.selectedNodes) {
      const keptEntries = Object.entries(mihomo.selectedNodes).filter(([name]) => !droppedGroups.has(name.toLowerCase()));
      if (keptEntries.length !== Object.keys(mihomo.selectedNodes).length) {
        nextSelectedNodes = Object.fromEntries(keptEntries);
      }
    }
    const nextCustomRules = fallbackRulesForDroppedGroups(customRules, droppedGroups);
    if (nextCustomRules && nextCustomRules !== customRules) setCustomRules(nextCustomRules);
    const nextProxy: ProxyShape = {
      ...proxy,
      mihomo: {
        ...mihomo,
        subscriptions: next,
        ...(groupsChanged ? { groups } : {}),
        ...(nextRules !== mihomo.rules ? { rules: nextRules } : {}),
        ...(nextSelectedNodes !== mihomo.selectedNodes ? { selectedNodes: nextSelectedNodes } : {}),
      },
    };
    setProxy(nextProxy);
    if (!dirty) {
      setSavedKey(mihomoKey(nextProxy));
    }
  };

  /** Persist the local manual-node list after a server write. Rebaseline the
   *  unsaved badge ONLY when the page was clean: unrelated unsaved edits must
   *  stay flagged, and the node write did not persist them. */
  const commitManualNodes = (
    next: MihomoManualNode[],
    patch?: Partial<NonNullable<ProxyShape['mihomo']>>,
  ) => {
    const nextProxy: ProxyShape = {
      ...(proxy || {}),
      mihomo: { ...mihomo, manualNodes: next, ...patch },
    };
    setProxy(nextProxy);
    if (!dirty) {
      setSavedKey(mihomoKey(nextProxy));
    }
  };

  /** A raw row whose protocol the typed whitelist does not support (tuic,
   *  wireguard, …) keeps its identity-only form: the form cannot model it. */
  const rawNodeForm = Boolean(nodeDialog?.id && nodeDialog.yaml)
    && !(nodeCatalog?.protocols ?? []).includes(nodeDialog?.type ?? '');

  const saveNode = async () => {
    if (!nodeDialog) return;
    setNodeBusy(true);
    try {
      // A YAML-authored row for a supported protocol sends the same modeled
      // fields the form shows; the backend overlays exactly those onto the
      // stored mapping, so unmodeled keys stay untouched. An unsupported
      // protocol sends identity only — the form never saw its options.
      const body = nodeDialog.mode === 'yaml'
        ? { yaml: nodeDialog.yaml }
        : rawNodeForm
          ? { name: nodeDialog.name.trim(), server: nodeDialog.server.trim(), port: Number(nodeDialog.port) }
          : nodePayload(nodeDialog);
      const updateResult = nodeDialog.id
        ? await api.updateMihomoNode(nodeDialog.id, body)
        : null;
      const result = updateResult ?? await api.addMihomoNode(body as Omit<MihomoManualNode, 'id'> | { yaml: string });
      // A paste may carry several mappings at once.
      const savedNodes = result.nodes ?? (result.node ? [result.node] : []);
      if (savedNodes.length > 0) {
        const current = mihomo.manualNodes ?? [];
        const byId = new Map(savedNodes.map(node => [node.id, node]));
        const next = current.map(node => byId.get(node.id) ?? node);
        for (const node of savedNodes) {
          if (!next.some(item => item.id === node.id)) next.push(node);
        }
        // A rename also rewrote group memberships, remembered picks and
        // subscription download routes on the server; adopt them so a later
        // general save cannot write the old name back. Only an update carries
        // these fields.
        const patch: Partial<NonNullable<ProxyShape['mihomo']>> = {};
        if (updateResult?.groups) patch.groups = updateResult.groups;
        if (updateResult?.selectedNodes) patch.selectedNodes = updateResult.selectedNodes;
        if (updateResult?.subscriptions) patch.subscriptions = updateResult.subscriptions;
        commitManualNodes(next, patch);
        if (updateResult?.subscriptions) setSubs(updateResult.subscriptions);
      }
      setNodeDialog(null);
      setNodeFieldError(null);
      await refreshNodes();
      toast.success(t('proxy.savedNotice'));
    } catch (err: any) {
      // The backend names the offending field; keep the dialog open and put the
      // message on that control instead of a toast the operator must memorise.
      if (err instanceof OcApiError && err.reasonCode === 'invalid-node-field') {
        const field = (err.body as { field?: string } | undefined)?.field;
        setNodeFieldError({ field, message: t('proxy.nodeFieldInvalid', { field: field ?? '' }) });
      } else {
        toastFailure(err);
      }
    } finally {
      setNodeBusy(false);
    }
  };

  const removeNode = async (node: MihomoManualNode) => {
    const ok = await confirm({ title: t('proxy.nodeDelete'), description: node.name, danger: true, confirmLabel: t('common.delete') });
    if (!ok) return;
    try {
      const result = await api.deleteMihomoNode(node.id);
      // Removing the last member of a custom group makes the backend drop it
      // and point its rules at PROXY; adopt the same target in both drafts.
      const droppedGroups = new Set<string>();
      if (result.groups) {
        const surviving = new Set(result.groups.map((group) => group.name.toLowerCase()));
        for (const group of mihomo.groups ?? []) {
          if (!surviving.has(group.name.toLowerCase())) droppedGroups.add(group.name.toLowerCase());
        }
      }
      const nextRules = fallbackRulesForDroppedGroups(mihomo.rules, droppedGroups);
      const nextCustomRules = fallbackRulesForDroppedGroups(customRules, droppedGroups);
      if (nextCustomRules && nextCustomRules !== customRules) setCustomRules(nextCustomRules);
      const selectedNodes = result.selectedNodes ?? Object.fromEntries(
        Object.entries(mihomo.selectedNodes ?? {}).filter(([, name]) => name.toLowerCase() !== node.name.toLowerCase()),
      );
      commitManualNodes(
        (mihomo.manualNodes ?? []).filter(item => item.id !== node.id),
        {
          selectedNodes,
          ...(result.groups ? { groups: result.groups } : {}),
          ...(result.subscriptions ? { subscriptions: result.subscriptions } : {}),
          ...(nextRules !== mihomo.rules ? { rules: nextRules } : {}),
        },
      );
      if (result.subscriptions) setSubs(result.subscriptions);
      await refreshNodes();
    } catch (err: any) {
      toastFailure(err);
    }
  };

  const ensureNodeCatalog = async (): Promise<MihomoNodeCatalog | null> => {
    if (nodeCatalog) return nodeCatalog;
    try {
      const { status: _status, ...catalog } = await api.getMihomoNodeCatalog();
      setNodeCatalog(catalog);
      return catalog;
    } catch (err: any) {
      toastFailure(err);
      return null;
    }
  };

  const openNodeDialog = (draft: NodeDraft) => {
    setNodeTest({ state: 'idle' });
    setNodeFieldError(null);
    setNodeDialog(draft);
  };

  const addNode = async () => {
    if (!(await ensureNodeCatalog())) return;
    openNodeDialog(emptyNodeDraft());
  };

  const editNode = async (manualId: string) => {
    try {
      const catalog = await ensureNodeCatalog();
      if (!catalog) return;
      const { nodes } = await api.getMihomoNodes();
      const node = nodes.find(item => item.id === manualId);
      if (node) openNodeDialog(nodeToDraft(node));
    } catch (err: any) {
      toastFailure(err);
    }
  };

  const patchNodeDraft = (partial: Partial<NodeDraft>) => {
    setNodeTest({ state: 'idle' });
    setNodeFieldError(null);
    setNodeDialog(prev => (prev ? { ...prev, ...partial } : prev));
  };

  /** Reachability is all the backend can prove for an unsaved node: the core
   *  has no route for it yet, so a full delay test would need a save + restart. */
  const probeNodeDraft = async () => {
    if (!nodeDialog) return;
    const body = nodeDialog.mode === 'yaml'
      ? { yaml: nodeDialog.yaml }
      : { server: nodeDialog.server.trim(), port: Number(nodeDialog.port) };
    setNodeTest({ state: 'running' });
    try {
      const result = await api.testMihomoNode(body);
      setNodeTest(result.reachable
        ? { state: 'ok', ms: result.ms }
        : { state: 'fail', error: result.error || 'error' });
    } catch (err: any) {
      setNodeTest({ state: 'fail', error: err?.message || 'error' });
    }
  };

  /** Probe one endpoint on the CURRENT route. Results stay keyed by `<route>|<url>`
   *  so a batch over several candidates does not overwrite the previous answer
   *  and switching routes keeps both sides of the comparison;
   *  failures stay on the row (no toast per URL) — a batch would otherwise
   *  stack one popup per dead endpoint. */
  const probeUrl = async (url: string) => {
    const route = probeRoute;
    const key = `${route}|${url}`;
    setUrlProbes(prev => ({ ...prev, [key]: { state: 'testing' } }));
    try {
      const result = await api.testMihomoUrl(url, route === 'tunnel' ? group || undefined : undefined, route);
      setUrlProbes(prev => ({
        ...prev,
        [key]: result.reachable
          ? { state: 'ok', ms: result.ms, node: result.node, via: result.via, proxy: result.proxy }
          : {
            state: 'fail',
            node: result.node,
            via: result.via,
            proxy: result.proxy,
            error: result.error || 'error',
          },
      }));
    } catch (err) {
      setUrlProbes(prev => ({
        ...prev,
        [key]: { state: 'fail', error: err instanceof Error ? err.message : 'error' },
      }));
      toastFailure(err);
    }
  };

  /** Current-route answer for one URL (the other route's answer stays in state). */
  const probeOf = (url: string): UrlProbe | undefined => urlProbes[`${probeRoute}|${url}`];

  /** "Is this test URL usable here?" is a question about several candidate
   *  endpoints, not one: the presets are real service hosts, and one may be
   *  blocked by the node while another answers. Probes take the current route
   *  and never write the config — choosing a winner stays an
   *  explicit field edit (the card sets it), so a probe cannot silently change
   *  what the core health-checks. */
  const probeEveryUrl = async () => {
    // Only the tunnel route needs the core; the machine route answers with a
    // stopped core — that is exactly when the comparison matters.
    if (probeRoute === 'tunnel' && !requireCore()) return;
    const targets = Array.from(new Set([...visiblePresets.map(preset => preset.url), activeTestUrl]));
    setUrlBatch({ running: true, done: 0, total: targets.length });
    let done = 0;
    await Promise.all(targets.map(async url => {
      await probeUrl(url);
      done += 1;
      setUrlBatch({ running: true, done, total: targets.length });
    }));
    setUrlBatch({ running: false, done: targets.length, total: targets.length });
  };

  const refreshOne = async (id: string) => {
    if (!requireCore()) return;
    setBusy(`refresh:${id}`);
    try {
      await api.refreshMihomoSubscription(id);
      await refreshSubs();
      toast.success(t('proxy.subRefresh'));
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const refreshAll = async () => {
    if (!requireCore()) return;
    setBusy('refresh-all');
    try {
      const result = await api.refreshAllMihomoSubscriptions();
      await refreshSubs();
      if (result.failed?.length) {
        toast.error(t('proxy.subRefreshPartial', { ok: result.refreshed?.length ?? 0, failed: result.failed.length }));
      } else {
        toast.success(t('proxy.subRefreshAll'));
      }
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const selectNode = async (name: string) => {
    if (!requireCore()) return;
    const wasDirty = dirty;
    setBusy(`select:${name}`);
    try {
      await api.selectMihomoProxy(group, name);
      setNodes(prev => prev.map(node => ({ ...node, selected: node.name === name })));
      const selectedNodes = { ...(mihomo.selectedNodes || {}), [group]: name };
      // `selectedGroup` is the main MATCH group; selecting a node in a custom
      // group must not move the catch-all route there.
      const nextProxy: ProxyShape = { ...(proxy || {}), mihomo: { ...mihomo, selectedNodes } };
      setProxy(nextProxy);
      // The select route already wrote the file. Rebaseline only when the page
      // was clean; unrelated unsaved edits must keep the badge on.
      if (!wasDirty) {
        setSavedKey(mihomoKey(nextProxy));
      }
    } catch (err: any) {
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const addProxyGroup = () => {
    const current = mihomo.groups ?? [];
    if (current.length >= MIHOMO_GROUPS_MAX) return;
    const used = new Set([
      mainGroup.toLowerCase(),
      ...PROXY_GROUP_RESERVED_NAMES,
      ...(mihomo.subscriptions ?? []).map((sub) => sub.id.toLowerCase()),
      ...(mihomo.manualNodes ?? []).map((node) => node.name.toLowerCase()),
      ...current.map((item) => item.name.toLowerCase()),
    ]);
    let i = 1;
    while (used.has(`group-${i}`)) i += 1;
    const next: MihomoProxyGroupConfig = { name: `GROUP-${i}`, type: 'select', proxies: ['DIRECT'] };
    patchMihomo({ groups: [...current, next] });
  };

  /** Edit one custom group and keep every reference in step: renaming moves
   *  the remembered pick, rewrites rule targets and subscription download
   *  paths; switching to an automatic type drops `DIRECT` and any remembered
   *  pin, matching the backend sanitizer. */
  const updateProxyGroup = (index: number, patch: Partial<MihomoProxyGroupConfig>) => {
    const current = (mihomo.groups ?? [])[index];
    if (!current) return;
    const oldName = current.name;
    const nextName = patch.name !== undefined ? patch.name.trim() : oldName;
    if (!nextName) return;
    // Reject an invalid or duplicate rename instead of writing state the
    // backend would later drop on save.
    if (patch.name !== undefined && nextName !== oldName && proxyGroupNameError(nextName, index)) return;
    const nextType = patch.type ?? current.type;
    const nextProxies = nextType !== 'select' && !patch.proxies
      ? (current.proxies ?? []).filter((item) => item.toUpperCase() !== 'DIRECT')
      : (patch.proxies ?? current.proxies);
    const nextGroups = (mihomo.groups ?? []).map((item, i) => (i === index
      ? {
        ...item,
        ...patch,
        name: nextName,
        type: nextType,
        ...(nextProxies !== undefined ? { proxies: nextProxies } : {}),
      }
      : item));
    const renamed = nextName !== oldName;
    const selectedNodes = { ...(mihomo.selectedNodes ?? {}) };
    if (renamed && selectedNodes[oldName] !== undefined) {
      selectedNodes[nextName] = selectedNodes[oldName];
      delete selectedNodes[oldName];
    }
    if (nextType !== 'select') delete selectedNodes[nextName];
    const nextRules = renamed
      ? (mihomo.rules ?? []).map((rule) => (rule.target === oldName ? { ...rule, target: nextName } : rule))
      : mihomo.rules;
    let subsChanged = false;
    const nextSubs = renamed
      ? (mihomo.subscriptions ?? []).map((sub) => {
        if (sub.proxy !== oldName) return sub;
        subsChanged = true;
        return { ...sub, proxy: nextName };
      })
      : (mihomo.subscriptions ?? []);
    setProxy((prev) => (prev
      ? {
        ...prev,
        mihomo: {
          ...(prev.mihomo ?? {}),
          groups: nextGroups,
          selectedNodes,
          ...(nextRules !== undefined ? { rules: nextRules } : {}),
          ...(subsChanged ? { subscriptions: nextSubs } : {}),
        },
      }
      : prev));
    if (subsChanged) setSubs(nextSubs);
    if (renamed && customRules.some((rule) => rule.target === oldName)) {
      setCustomRules((prev) => prev.map((rule) => (rule.target === oldName ? { ...rule, target: nextName } : rule)));
      setCustomRulesDirty(true);
    }
  };

  /** Delete a custom group; rules that targeted it fall back to the main group
   *  alias and subscription download paths stop naming it. */
  const removeProxyGroup = (index: number) => {
    const current = (mihomo.groups ?? [])[index];
    if (!current) return;
    const oldName = current.name;
    const nextGroups = (mihomo.groups ?? []).filter((_, i) => i !== index);
    const selectedNodes = { ...(mihomo.selectedNodes ?? {}) };
    delete selectedNodes[oldName];
    const nextRules = (mihomo.rules ?? []).map((rule) => (rule.target === oldName ? { ...rule, target: 'PROXY' } : rule));
    let subsChanged = false;
    const nextSubs = (mihomo.subscriptions ?? []).map((sub) => {
      if (sub.proxy !== oldName) return sub;
      subsChanged = true;
      const { proxy: _proxy, ...rest } = sub;
      return rest;
    });
    setProxy((prev) => (prev
      ? {
        ...prev,
        mihomo: {
          ...(prev.mihomo ?? {}),
          groups: nextGroups,
          selectedNodes,
          rules: nextRules,
          ...(subsChanged ? { subscriptions: nextSubs } : {}),
        },
      }
      : prev));
    if (subsChanged) setSubs(nextSubs);
    if (customRules.some((rule) => rule.target === oldName)) {
      setCustomRules((prev) => prev.map((rule) => (rule.target === oldName ? { ...rule, target: 'PROXY' } : rule)));
      setCustomRulesDirty(true);
    }
  };

  /** The URL actually used by the next test: the field wins over the persisted
   *  value, so an unsaved edit is exercised without a save + core restart. */
  const activeTestUrl = (mihomo.testUrl ?? '').trim() || DEFAULT_MIHOMO_TEST_URL;
  const visiblePresets = TEST_URL_PRESETS.filter(preset => visiblePresetIds.includes(preset.id));

  const openPresetManager = () => {
    setPresetDraftIds(visiblePresetIds);
    setPresetManagerOpen(true);
  };

  const savePresetSelection = () => {
    // Store in catalogue order so the grid never reshuffles by click order.
    const ids = TEST_URL_PRESETS.map(p => p.id).filter(id => presetDraftIds.includes(id));
    setVisiblePresetIds(ids);
    try { localStorage.setItem(TEST_PRESETS_STORAGE_KEY, JSON.stringify(ids)); } catch { /* best-effort */ }
    setPresetManagerOpen(false);
  };

  const togglePresetDraft = (id: string, checked: boolean) => {
    setPresetDraftIds(prev => checked ? [...prev, id] : prev.filter(v => v !== id));
  };

  const nodeSubmittable = nodeDialog
    ? nodeDialog.mode === 'yaml'
      ? Boolean(nodeDialog.yaml.trim())
      : rawNodeForm
        ? nodeIdentityValid(nodeDialog)
        : nodeDraftValid(nodeDialog)
    : false;

  const markReading = (name: string, reading: DelayReading) => {
    setDelayReadings(prev => ({ ...prev, [name]: reading }));
  };

  /** What the table shows for a row: a reading this console took, else the
   *  measurement the core reported, else untested. */
  const readingOf = useCallback((node: MihomoProxyNode): DelayReading => {
    const measured = delayReadings[node.name];
    if (measured) return measured;
    return typeof node.delay === 'number' && node.delay > 0
      ? { state: 'measured', ms: node.delay, at: 0 }
      : UNTESTED_DELAY;
  }, [delayReadings]);

  const testNode = async (name: string) => {
    if (!requireCore()) return;
    setBusy(`test:${name}`);
    // In flight is a state of its own: the row must not keep showing the
    // previous number while a new measurement is pending.
    markReading(name, { state: 'testing', at: Date.now() });
    try {
      const result = await api.testMihomoDelay(name, false, activeTestUrl);
      const ms = typeof result.delay === 'number' && result.delay > 0 ? result.delay : undefined;
      markReading(name, ms === undefined
        ? { state: 'timeout', at: Date.now() }
        : { state: 'measured', ms, at: Date.now() });
    } catch (err) {
      // A thrown call is a controller/protocol failure, not a timeout; the two
      // stay distinguishable so a broken core does not look like a dead node.
      markReading(name, {
        state: err instanceof OcApiError && err.reasonCode === 'timeout' ? 'timeout' : 'error',
        at: Date.now(),
      });
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const testAll = async () => {
    if (!requireCore()) return;
    setBusy('test-all');
    const names = nodes.map(node => node.name);
    const startedAt = Date.now();
    // Every row enters "testing" up front: an in-flight batch leaves no cell
    // claiming an older measurement. All testings share one rank, so the sort
    // order cannot churn while results are arriving.
    setDelayReadings(prev => {
      const next = { ...prev };
      for (const name of names) next[name] = { state: 'testing', at: startedAt };
      return next;
    });
    try {
      const result = await api.testMihomoDelay(group, true, activeTestUrl);
      const delays = result.delays || {};
      const settledAt = Date.now();
      // The batch covers every member: a name missing from the response (or
      // reported as 0) failed its test, so its old number is stale.
      setDelayReadings(prev => {
        const next = { ...prev };
        for (const name of names) {
          const ms = delays[name];
          next[name] = typeof ms === 'number' && ms > 0
            ? { state: 'measured', ms, at: settledAt }
            : { state: 'timeout', at: settledAt };
        }
        return next;
      });
      // A batch is the one action whose whole point is the ranking, so it
      // answers "which node is fastest" without a second click. Promoted only
      // from the neutral state: an operator who already chose descending keeps
      // that choice, and the header arrow stays the sole source of the order.
      setDelaySort(prev => (prev === 'none' ? 'asc' : prev));
    } catch (err) {
      // The batch itself never ran: an error per row is the honest reading,
      // not N timeouts blaming the nodes. A controller-reported timeout is the
      // exception — mihomo answered "every member failed", which is each row's
      // own outcome, so the toast is the localized timeout and the rows say so.
      const failedAt = Date.now();
      const timedOut = err instanceof OcApiError && err.reasonCode === 'timeout';
      setDelayReadings(prev => {
        const next = { ...prev };
        for (const name of names) next[name] = { state: timedOut ? 'timeout' : 'error', at: failedAt };
        return next;
      });
      toastFailure(err);
    } finally {
      setBusy(null);
    }
  };

  const providerById = useMemo(() => {
    const map = new Map<string, MihomoProviderInfo>();
    for (const provider of providers) map.set(provider.name, provider);
    return map;
  }, [providers]);

  /** The node the group is actually routing through right now. Rendered OUTSIDE
   *  the scrolling body and above the filters that may hide it: "which node am I
   *  on" must never require scrolling a 100-row list or clearing a filter. */
  const currentNode = useMemo(() => nodes.find(node => node.selected) ?? null, [nodes]);
  const currentReading = currentNode ? readingOf(currentNode) : UNTESTED_DELAY;
  // A purity result describes the node selected when it was taken; switching
  // nodes (or losing the selection) invalidates it instead of showing a stale answer.
  const currentNodeName = currentNode?.name ?? null;
  useEffect(() => {
    ipPuritySeqRef.current += 1;
    setIpPurityResult(null);
    setIpPurityError(null);
    setIpPurityRunning(false);
  }, [currentNodeName]);
  const currentRowRef = useRef<HTMLTableRowElement | null>(null);
  /** Set by the header pill: after the tab switch renders, scroll that row into
   *  view. State (not a direct DOM call) because the row does not exist until the
   *  nodes tab has mounted. */
  const [scrollToCurrent, setScrollToCurrent] = useState(false);

  const jumpToCurrentNode = () => {
    setTab('nodes');
    setScrollToCurrent(true);
    if (nodes.length === 0) void refreshNodes().catch(toastFailure);
  };

  useEffect(() => {
    if (!scrollToCurrent || tab !== 'nodes') return;
    const row = currentRowRef.current;
    if (!row) return; // the list is still loading; the next nodes update re-runs this
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setScrollToCurrent(false);
  }, [scrollToCurrent, tab, nodes]);

  /** The source filter narrows the TYPE options too: choosing an airport must
   *  not keep offering a protocol only another airport provides. A type whose
   *  last member disappeared with the source change simply stops filtering. */
  const typeOptions = useMemo(() => {
    const byType = new Map<string, number>();
    for (const node of nodes) {
      if (sourceFilter && nodeSourceKey(node.source) !== sourceFilter) continue;
      if (!node.type || node.type === 'Unknown') continue;
      byType.set(node.type, (byType.get(node.type) ?? 0) + 1);
    }
    return [...byType.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  }, [nodes, sourceFilter]);

  const activeType = typeOptions.some(option => option.type === typeFilter) ? typeFilter : '';

  const visibleNodes = useMemo(() => {
    let scoped = sourceFilter ? nodes.filter(node => nodeSourceKey(node.source) === sourceFilter) : nodes;
    if (activeType) scoped = scoped.filter(node => node.type === activeType);
    const q = query.trim().toLowerCase();
    if (!q) return scoped;
    return scoped.filter(node => node.name.toLowerCase().includes(q) || node.type.toLowerCase().includes(q));
  }, [nodes, query, sourceFilter, activeType]);

  /** Subscription id → the name the operator gave it. The config list carries
   *  it; the live subs fetch refreshes it after a rename without a full reload. */
  const subscriptionNameById = useMemo(() => {
    const byId = new Map<string, string>();
    for (const sub of mihomo.subscriptions ?? []) byId.set(sub.id, sub.name || sub.id);
    for (const sub of subs) byId.set(sub.id, sub.name || sub.id);
    return byId;
  }, [mihomo.subscriptions, subs]);

  /** Choices for a subscription's own download path. The vocabulary mirrors the
   *  Geo sync card's routes — this machine's direct route, or through a node —
   *  plus the generated group, because an empty value (follow the rules) is a
   *  real state and the default. Live provider nodes only exist once the core
   *  fetched them, so manual nodes are listed from the config first. */
  const subProxyOptions = useMemo(() => {
    const options: Array<{ value: string; label: string; meta?: string }> = [
      { value: '', label: t('proxy.subProxyFollow') },
      { value: 'DIRECT', label: t('proxy.subProxyMachine') },
      { value: group, label: `${t('proxy.group')}: ${group}` },
    ];
    const seen = new Set(options.map(option => option.value));
    for (const custom of mihomo.groups ?? []) {
      const name = custom.name?.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      options.push({ value: name, label: `${t('proxy.group')}: ${name}` });
    }
    for (const node of mihomo.manualNodes ?? []) {
      if (!node.name || seen.has(node.name)) continue;
      seen.add(node.name);
      options.push({ value: node.name, label: node.name, meta: node.type });
    }
    for (const node of nodes) {
      if (node.source.kind === 'builtin' || !node.name || seen.has(node.name)) continue;
      seen.add(node.name);
      options.push({ value: node.name, label: node.name, meta: node.type });
    }
    return options;
  }, [group, mihomo.groups, mihomo.manualNodes, nodes, t]);

  /** Rule targets: built-ins plus every configured custom group. A historical
   *  target whose group no longer exists stays listed so the editor never
   *  silently changes a saved rule. */
  const ruleTargetOptions = useMemo(() => {
    const options: Array<{ value: string; label: string }> = [
      { value: 'PROXY', label: 'PROXY' },
      { value: 'DIRECT', label: 'DIRECT' },
      { value: 'REJECT', label: 'REJECT' },
    ];
    const seen = new Set(options.map(option => option.value));
    for (const custom of mihomo.groups ?? []) {
      const name = custom.name?.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      options.push({ value: name, label: name });
    }
    for (const rule of customRules) {
      const target = rule.target?.trim();
      if (!target || seen.has(target)) continue;
      seen.add(target);
      options.push({ value: target, label: target });
    }
    return options;
  }, [mihomo.groups, customRules]);

  /** One label per origin that actually contributed a node. Built-ins are
   *  deliberately absent: filtering to DIRECT is a list of one and the source
   *  column already says what it is. */
  const sourceOptions = useMemo(() => {
    const byKey = new Map<string, { key: string; label: string; count: number }>();
    for (const node of nodes) {
      if (node.source.kind === 'builtin') continue;
      const key = nodeSourceKey(node.source);
      const label = node.source.kind === 'manual'
        ? t('proxy.nodeSourceManual')
        : subscriptionNameById.get(node.source.id ?? '') ?? node.source.id ?? '';
      const entry = byKey.get(key);
      if (entry) entry.count += 1;
      else byKey.set(key, { key, label, count: 1 });
    }
    return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [nodes, subscriptionNameById, t]);

  /** Resolved display label for the table's source column. */
  const sourceLabel = (source: MihomoNodeSource): string => {
    if (source.kind === 'manual') return t('proxy.nodeSourceManual');
    if (source.kind === 'builtin') return t('proxy.nodeSourceBuiltin');
    return subscriptionNameById.get(source.id ?? '') ?? source.id ?? '';
  };

  // Delay sort starts neutral (config order is meaningful), and a completed
  // batch promotes it to ascending (see testAll). A state is not a number:
  // measurements come first (asc or desc), then timeouts, errors, in-flight
  // tests and untested rows — so descending never floats the "—" rows to the
  // top. Ties break on name to stay stable across
  // re-renders.
  const sortedNodes = useMemo(() => {
    if (delaySort === 'none') return visibleNodes;
    const dir = delaySort === 'asc' ? 1 : -1;
    return [...visibleNodes].sort((a, b) => {
      const ra = readingOf(a);
      const rb = readingOf(b);
      const rank = delayRank(ra.state) - delayRank(rb.state);
      if (rank !== 0) return rank;
      if (ra.state === 'measured' && ra.ms !== rb.ms) return ((ra.ms ?? 0) - (rb.ms ?? 0)) * dir;
      return a.name.localeCompare(b.name);
    });
  }, [visibleNodes, delaySort, readingOf]);

  /**
   * Save action row: the fixed footer of a scrolling pane section, so the
   * fields scroll and the action never does.
   * The hint names the scope: a save writes the `mihomo` block (core settings,
   * subscriptions, node selection, rules) and merges over whatever the sibling
   * proxy pages have on disk — the button must not read as "save this field".
   * The badge is the only honest way to answer "did my edit land yet".
   */
  const saveBar = (hintKey: string) => (
    <div className="pane-section-footer">
      {/* Action on the LEADING edge, aligned with the fields above it; the hint
          trails it, so the button never floats at a pane's far corner. */}
      <button className="btn btn-primary" onClick={() => void handleSave()} disabled={saving || !dirty}>
        <Save size={ICON_SIZE['sm']} />
        <span>{t('proxy.saveBtn')}</span>
      </button>
      {dirty && <span className="badge badge-warning">{t('proxy.unsaved')}</span>}
      {/* The scope is a paragraph of truth, not a slogan — but a paragraph in a
          footer reads as documentation nobody reads. It lives in the InfoTip
          beside the button, one hover away and never in the way. */}
      <InfoTip text={t(hintKey)} />
    </div>
  );

  return {
    t, proxy, loading, saving, tab, setTab, status, busy, setBusy, subs, setSubs, subscriptionNodes, providers, groups, nodes, setNodes, rules, delayReadings, group, setGroup, query, setQuery, delaySort, setDelaySort, sourceFilter, setSourceFilter, typeFilter, setTypeFilter, groupType, setGroupType,
    newSub, setNewSub, editSub, setEditSub, nodeDialog, setNodeDialog, nodeCatalog, nodeFieldError, setNodeFieldError, nodeBusy, setNodeBusy, nodeTest, setNodeTest,
    probeRoute, setProbeRoute, urlBatch, customTestUrl, setCustomTestUrl, visiblePresetIds, presetManagerOpen, setPresetManagerOpen, presetDraftIds, setPresetDraftIds, routingPending,
    refreshStatus, refreshSubs, refreshNodes, rulesError, refreshRules, refreshGeo, coreLogs, dnsLogs, transfers, mihomoRun, coreRun, mihomoTransferActions,
    logScrollRef, logFollowRef, logCursorRef, dnsLogCursorRef, refreshLogs, refreshDnsLogs, mihomo, mode, coreReady, showCoreCard, requireCore, toast, toastFailure, toastResultFailure, clearCoreLogs, clearDnsLogs,
    dnsTestOpen, dnsTestDomain, setDnsTestDomain, dnsTestRunning, dnsTestResult, dnsTestError, openDnsTest, closeDnsTest, runDnsTest,
    ipPurityOpen, ipPurityRunning, ipPurityResult, ipPurityError, openIpPurity, closeIpPurity, runIpPurity,
    endpointTestOpen, openEndpointTest, closeEndpointTest,
    changeRoutingMode, mihomoKey, patchMihomo, mihomoDraft, draftKey, savedKey, setSavedKey, dirty, persistMihomo, handleSave,
    customRules, setCustomRules, customRulesDirty, customRulesSynced, ruleSel, setRuleSel,
    importOpen, setImportOpen, importSource, setImportSource, importSubId, setImportSubId, importText, setImportText, importMap, setImportMap, importResult, setImportResult, importPicked, setImportPicked,
    presetOpen, setPresetOpen, presetRows, presetPickDefaults, setPresetPickDefaults, presetPickCn, setPresetPickCn, presetGeoPresent, setPresetGeoPresent, presetEntry, presetRun, presetPaused, presetBusy,
    geo, setGeo, geoRoute, setGeoRoute, geoSyncEntry, geoSyncRun, geoSyncPaused, geoBusy,
    rulesView, setRulesView, ruleSourceFilter, setRuleSourceFilter, importFilter, setImportFilter, importBusy,
    editRule, addRule, removeRule, moveRule, saveCustomRules, customRulesValid, openPresets, applyPresets, syncGeo, toggleRuleSel, ruleSourceLabel, ruleSourceOptions, ruleRows, allRulesSelected, toggleAllRules,
    batchSetTarget, batchRemove, batchMove, runImport, importPreview, importVisible, toggleImportPick, commitImport,
    setAutoStart, runCore, installLabel, addSub, saveSubEdit, toggleSub, removeSub, commitSubs, commitManualNodes,
    addProxyGroup, updateProxyGroup, removeProxyGroup, proxyGroupNameError, ruleTargetOptions,
    rawNodeForm, saveNode, removeNode, ensureNodeCatalog, openNodeDialog, addNode, editNode, patchNodeDraft, probeNodeDraft, probeUrl, probeOf, probeEveryUrl,
    refreshOne, refreshAll, selectNode, activeTestUrl, visiblePresets, openPresetManager, savePresetSelection, togglePresetDraft, nodeSubmittable, markReading, readingOf, testNode, testAll,
    providerById, currentNode, currentReading, currentRowRef, scrollToCurrent, setScrollToCurrent, jumpToCurrentNode, typeOptions, activeType, visibleNodes, subscriptionNameById, subProxyOptions, sourceOptions, sourceLabel, sortedNodes, saveBar,
  };
}
