import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate, useNavigationType } from 'react-router-dom';
import type { SmartAssignTarget } from '../../components/SmartAssignDialog';
import {
  getClientUiAdapter,
  supportsExtraModels,
  virtualDefaultFor,
  type ClientActionDrafts,
  type ClientAdapterHostApi,
} from '../../components/clients/adapters';
import {
  clientSlots,
  clientActionErrorText,
  VIRTUAL_MODEL_IDS,
  sameModelSelection,
  type GatewayPluginState,
} from '../../components/clients/helpers';
import {
  api,
  opencodeApi,
  type ClientModelOption,
  type ClientStatus,
  type ApiKeyItem,
  type ClientProfileMemoryEntry,
  type PluginViewInfo,
  type PluginClientText,
  type CaTrustResponse,
  type PluginConfigFieldInfo,
  type PluginConfigSectionInfo,
} from '../../lib/api';
import { EMPTY_GATEWAY_MODELS, useGatewayModels } from '../../lib/gateway-models';
import { gatewayBaseUrl } from '../../lib/gateway-url';
import {
  DEFAULT_CLIENT_CONTEXT_WINDOW,
  PLUGIN_MODEL_MAPPINGS_KEY,
  PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT,
} from '../../lib/defaults';
import { formatMappingSpec, gatewayModeValue, gatewayVocabulary, parseGatewayCfg, type MappingRow, type GatewayCfgDraft } from '../../lib/plugin-config';
import { pluginClientText, pluginWarningText } from '../../lib/warnings';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { useConfirm } from '../../components/ConfirmProvider';
import { clientsDetailPath, clientsRosterTab, clientsTabPath, type ClientsTab } from './shared';

/**
 * useClientsCore — the shared data plane behind the clients page: the roster
 * read, every per-client form draft (slots, models, mode, agent links, context
 * window, API key), the gateway plugin config drafts, form memory, smart
 * assign and setup/teardown actions. Bodies moved verbatim from the former
 * single-file page — only their home changed.
 *
 * The shell owns routing and the card chrome; the three tab components
 * (`ClientsConfigTab` / `ClientsProxyTab` / `ClientsManualTab`) render from
 * this ONE controller object, called once by the shell — so a tab round-trip
 * never remounts the drafts and keeps every filter and effect exactly as the
 * single-file page did.
 *
 * `tab` is the routed access mode (`config` / `proxy` / `manual`): the proxy
 * prerequisite poll runs only while the proxy tab is on screen, and a tab
 * change (including browser Back/Forward) clears the form-validation flag,
 * mirroring the old in-page tab switch. `clientId` is the optional THIRD
 * route segment — the drilled-in client is a URL too, so the detail is a deep
 * link and Back returns to the roster. The controller verifies it against a
 * loaded roster before exposing `focusedClient`; the shell corrects the URL
 * when the segment is unknown or names the other roster's client.
 */
export function useClientsCore(tab: ClientsTab, clientId: string | null) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const [clients, setClients] = useState<ClientStatus[]>([]);
  /** True once the FIRST roster load has settled (success or failure). Until
   *  then, an empty `clients` array says nothing about whether a deep-linked
   *  client exists — the shell must not "correct" the URL off an empty array. */
  const [rosterReady, setRosterReady] = useState(false);
  /** The single client whose detail card has REPLACED the roster (null = list).
   *  Drill-in by design: rows stay compact and the tall form gets the whole
   *  content area behind a back bar — no inline expansion, no overlay. It is
   *  DERIVED from `:clientId`, not local view state, and only becomes visible
   *  once the roster can vouch for it AND its `hookKind` belongs to `tab`.
   *  Every draft lives in page-level state keyed by client name, so leaving
   *  the detail never loses edits. */
  const detailClient = clientId && rosterReady ? clients.find(c => c.name === clientId) : undefined;
  const detailOwner = detailClient ? clientsRosterTab(detailClient.hookKind) : null;
  const focusedClient = detailClient && detailOwner === tab ? detailClient.name : null;
  const [loading, setLoading] = useState(false);
  /** WHICH card/action a click started. `loading` is page-wide (it disables
   *  every card), so it cannot tell the pressed button that it is the one
   *  running; a slow setup otherwise looked frozen (click, nothing moves).
   *  `resync` keeps the plain setup and the re-hook button of one row apart. */
  const [pendingAction, setPendingAction] = useState<{
    client: string;
    action: 'setup' | 'teardown';
    product?: string;
    resync?: boolean;
  } | null>(null);
  /** Roster refresh in flight (getStatus reload). Separate from `loading`:
   *  setup/teardown actions keep the cards interactive-looking and must not
   *  collapse the list into a spinner — only a roster (re)load does. */
  const [refreshing, setRefreshing] = useState(false);
  /** Manual "check for new client versions" in flight (its own spinner: the
   *  button bypasses the checker's TTL and waits for the registries). */
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  /** Clipboard affordance that ships with an action notice (e.g. a chrome://
   *  URL the browser refuses to open from a page, so copy is the only path). */
  const [actionNoticeCopy, setActionNoticeCopy] = useState<{ label: string; text: string } | null>(null);
  /** Follow-catalog auto-resync state (pending / failed issues for banner + cards). */
  const [followSync, setFollowSync] = useState<{
    enabled: boolean;
    pending: string[];
    failed: string[];
    lastRunAt?: number;
  }>({
    enabled: true,
    pending: [],
    failed: [],
  });
  const lastFollowRunSeen = useRef<number>(0);
  /** Per-client per-slot model selection ('auto' = intelligent routing default) */
  const [modelSel, setModelSel] = useState<Record<string, Record<string, string>>>({});
  /** Gateway-routable models (virtual + registered) from the shared console catalog. */
  const { data: gatewayModels } = useGatewayModels();
  const models = gatewayModels ?? EMPTY_GATEWAY_MODELS;
  /** Gateway API keys (Claude auth token writer) */
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  /** Per-client selected API key id — setup resolves the plaintext secret via
   *  api.revealApiKey before writing into the client config (client config
   *  backups cover regrets); the picker is mandatory. */
  const [apiKeySel, setApiKeySel] = useState<Record<string, string>>({});
  /** Clients whose key picker is flagged by a refused setup: red trigger + a
   *  scroll-to/focus. Cleared when a key is picked, another action starts, the
   *  card folds back or the operator leaves the tab — never sticky. */
  const [keyError, setKeyError] = useState<Record<string, true>>({});
  const clearKeyError = (clientName: string) =>
    setKeyError((prev) => {
      if (!(clientName in prev)) return prev;
      const { [clientName]: _dropped, ...rest } = prev;
      return rest;
    });
  /** DOM handles of the key pickers, keyed by client name — the validation
   *  feedback scrolls the refused card's picker into view and focuses it. */
  const keyPickerRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  /** Detail drill-in/out is NAVIGATION now, so a Back press returns to the
   *  previous page instead of leaving the page, and a deep link names one
   *  card. The roster decides which tab owns a client — an action can reveal
   *  a card while the operator is on a different view, and the URL must not
   *  lie. */
  const openClient = (name: string) =>
    navigate(clientsDetailPath(clientsRosterTab(clients.find(c => c.name === name)?.hookKind), name));
  /** Leaving a detail returns to the page that linked in (the overview's
   *  client card, another tab) via history; only an entry with no pushed
   *  parent — a fresh deep link or a URL-correction replace — falls back to
   *  the tab roster. */
  const closeClient = () => {
    if (navigationType === 'PUSH') navigate(-1);
    else navigate(clientsTabPath(tab));
  };

  /** A refused setup flags the key picker AND reveals its card. The card only
   *  exists after the next route commit, so the focus request waits here (a
   *  layout effect on the derived focus) instead of firing rAF from inside an
   *  async handler that raced the render. */
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!focusedClient || pendingFocus.current !== focusedClient) return;
    pendingFocus.current = null;
    const raf = requestAnimationFrame(() => {
      const el = keyPickerRefs.current[focusedClient];
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      el?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [focusedClient]);

  /** Per-client context window in tokens (adapter-declared picker; default 200K) */
  const [ctxSel, setCtxSel] = useState<Record<string, string>>({});
  /** Adapter-owned modal (e.g. the post-setup VS Code SecretStorage guide) —
   *  the page renders whatever an adapter opens via its host API. */
  const [adapterModal, setAdapterModal] = useState<React.ReactNode>(null);
  /** Active roster watch started by an adapter's `afterAction` (bounded poll). */
  const rosterWatchRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (rosterWatchRef.current !== null) window.clearInterval(rosterWatchRef.current);
  }, []);
  /** Gateway-backed clients are plugin-driven, not config-writing adapters:
   *  each model surface lives in its plugin config but is edited on THIS client
   *  card. Keyed by PLUGIN id (the config owner). */
  const [gatewayCfg, setGatewayCfg] = useState<Record<string, GatewayCfgDraft>>({});
  const [gatewayCfgBusy, setGatewayCfgBusy] = useState<Record<string, boolean>>({});
  /** Edits to `placement: 'card'` fields, keyed by PLUGIN id then config key.
   *  Holds only the touched keys; display falls back to the committed plugin
   *  values, so an empty map shows exactly what the plugin holds. Cleared by a
   *  successful save — the response's values are the new committed baseline. */
  const [cardEdits, setCardEdits] = useState<Record<string, Record<string, string | string[]>>>({});
  /** Row drafts of a `mappings` field, keyed by PLUGIN id. A row table cannot
   *  live in `cardEdits` as a spec array: a half-typed row (no target yet) is
   *  not a spec and would disappear on the next keystroke. The draft keeps row
   *  OBJECTS; only a save folds them back into `clientId=target[#label]`. */
  const [mappingEdits, setMappingEdits] = useState<Record<string, MappingRow[]>>({});
  /** Client-owned models reported by each gateway's `clientModels()` hook,
   *  fetched through `getPluginConfig` / `putPluginConfig`. */
  const [gatewayClientModels, setGatewayClientModels] = useState<Record<string, ClientModelOption[]>>({});
  /** Schema + sections of each gateway plugin, kept so the card renders its
   *  `placement: 'card'` fields from the plugin's own declaration (no console
   *  knowledge of plugin keys). */
  const [gatewaySchema, setGatewaySchema] = useState<Record<string, PluginConfigFieldInfo[]>>({});
  const [gatewaySections, setGatewaySections] = useState<Record<string, PluginConfigSectionInfo[]>>({});
  /** Post-save hint per plugin id: the catalog is live in the gateway already,
   *  but the CLIENT caches its own model list — point at an app restart instead
   *  of a hook teardown, which never refreshes that list. */
  const [gatewaySavedNotice, setGatewaySavedNotice] = useState<Record<string, boolean>>({});
  /** Loaded/disabled state per gateway plugin. Without it the proxy can still be
   *  installed, but the client sees no OCR catalog: the card must say so instead
   *  of advertising a model list that does not exist. */
  const [gatewayPlugins, setGatewayPlugins] = useState<Record<string, GatewayPluginState>>({});
  /** Advisory texts each package declares in its manifest (`warningLabels`),
   *  refreshed with the same plugin read: a plugin-owned warning code renders
   *  from the plugin's own wording, never from a core i18n key. */
  const [pluginWarnLabels, setPluginWarnLabels] = useState<
    Record<string, Record<string, string | Record<string, string>>>
  >({});
  /** Client copy each package declares in its manifest (`clientText`):
   *  setup/teardown toasts, hook hint, per-reasonCode errors and family
   *  strings — refreshed with the same plugin read, resolved by the row's
   *  `pluginId`, never by a core client-id table. */
  const [pluginClientTexts, setPluginClientTexts] = useState<
    Record<string, PluginClientText>
  >({});
  /** This client row's package-declared copy: resolved by the row's
   *  `pluginId`, never by a core client-id table. */
  const clientTextOf = (c: ClientStatus): PluginClientText | undefined =>
    c.pluginId ? pluginClientTexts[c.pluginId] : undefined;
  /** In-place plugin settings drawer. It edits only the protocol/runtime keys —
   *  the model surface stays in the card editor — so opening it never navigates
   *  away or drops this card's draft. */
  const [advancedPlugin, setAdvancedPlugin] = useState<PluginViewInfo | null>(null);
  /** Per-client extra concrete models (adapter-declared model-list editor) */
  const [extraSel, setExtraSel] = useState<Record<string, string[]>>({});
  /** Per-client custom virtual-tier draft (custom mode): the explicit set the
   *  switcher gets. Undefined = untouched draft — the setup payload omits
   *  `virtualModels` and the adapter injects its own default block. */
  const [virtualSel, setVirtualSel] = useState<Record<string, string[] | undefined>>({});
  /** Expanded/collapsed state of long model-chip walls (follow/custom lists). */
  const [extrasOpen, setExtrasOpen] = useState<Record<string, boolean>>({});
  /** Family cards: which IDE tab is selected, keyed by client name → product id.
   *  The tab row carries every IDE's hook/CA state, so selecting one is about
   *  showing ITS files/actions, never about discovering which IDE is broken.
   *  Falls back to the first product when unset or when a stale id survives a
   *  status refresh. One selection per family card. */
  const [activeProduct, setActiveProduct] = useState<Record<string, string>>({});
  /** Per-client model-list source: 'default' exposes no concrete models (the
   *  console renders it as the "Default" tab — the adapter's own virtual-entry
   *  block applies), 'follow' mirrors the selected API key's effective access,
   *  'custom' keeps the manual picker. */
  const [modeSel, setModeSel] = useState<Record<string, 'default' | 'custom' | 'follow'>>({});
  /** keyId → effective-model view cache (follow mode, lazy-loaded) */
  const [keyModels, setKeyModels] = useState<Record<string, Awaited<ReturnType<typeof api.getKeyModels>>>>({});
  /** Per-client agent/role draft: name → gateway model ref ('' = inherit). */
  const [bindSel, setBindSel] = useState<Record<string, Record<string, string>>>({});
  /** Agent/role link table visibility (adapter-declared agent bindings). OFF = the form declares
   *  "not configuring subagents": the table hides and the setup payload omits
   *  the agent bindings entirely (no sweep — existing overrides survive).
   *  Seeded ON iff links exist (echo or memory); persisted via memory. */
  const [linksOn, setLinksOn] = useState<Record<string, boolean>>({});
  /** Environment-persisted form memory (config.yaml `clientProfileMemory`) —
   *  the full snapshot written at each setup commit (see rememberDraft). */
  const [mem, setMem] = useState<Record<string, ClientProfileMemoryEntry> | null>(null);
  /** Synchronous mirror of `mem`: consecutive commit writes before a
   *  re-render must build on each other, not on a stale snapshot. */
  const memRef = useRef<Record<string, ClientProfileMemoryEntry> | null>(null);
  /** Clients whose extras draft was already hydrated from memory — the
   *  hydration must happen exactly once, never on late effect re-runs. */
  const extrasSeeded = useRef<Set<string>>(new Set());
  /** Smart-assign dialog target: client name + the sub-agent rows built from
   *  the CURRENT draft state, plus the gateway-model candidate basis. */
  const [smartFor, setSmartFor] = useState<{
    name: string;
    targets: SmartAssignTarget[];
    /** Candidate basis: gateway models, permission-scoped to the client's
     *  selected API key when one is picked. */
    basis: { id: string; name?: string; kind?: string; members?: number; wire?: string }[];
    scopeHint: string;
  } | null>(null);

  /** Manual-tab connectivity probe: optional API key draft + last result. */
  const [manualKey, setManualKey] = useState('');
  const [manualTest, setManualTest] = useState<{ state: 'running' | 'ok' | 'fail'; detail?: string } | null>(null);
  /** Roster filter (config + proxy tabs): case-insensitive substring over
   *  display name, adapter name and config path — both rosters keep growing. */
  const [filter, setFilter] = useState('');
  /** Roster presentation. Card tiles are the default — the roster keeps
   *  growing and a grid scans faster — but an explicit list choice sticks
   *  across reloads, mirroring the harness pages' persisted layout. */
  const [viewMode, setViewMode] = useState<'list' | 'card'>(() =>
    localStorage.getItem('clients.view') === 'list' ? 'list' : 'card'
  );
  useEffect(() => {
    localStorage.setItem('clients.view', viewMode);
  }, [viewMode]);
  /** Live gateway port for the manual-endpoint guide (status poll; the
   *  snippet helper owns the origin/daemon fallbacks and the viewer host). */
  const [port, setPort] = useState<string>('');
  const gwBase = gatewayBaseUrl(port ? Number(port) : undefined);
  /** Inbound ingress-proxy runtime state — the proxy-tab prerequisite banner
   *  reads it (null = older gateway without the field, banner suppressed). */
  const [fpEnabled, setFpEnabled] = useState<boolean | null>(null);
  const [fpRunning, setFpRunning] = useState<boolean | null>(null);
  /** Exact MITM CA path (from the console CA card) for the trust hints —
   *  the CA is machine-wide now, so the hint must print the real path rather
   *  than assume it lives under this book-set's OCR_HOME. */
  const [caPath, setCaPath] = useState('');
  /** OS trust verdict for the MITM CA — the proxy tab's prerequisite banner
   *  names it before the operator hooks a launcher and discovers TLS failures
   *  only at use time. */
  const [caTrust, setCaTrust] = useState<CaTrustResponse | null>(null);
  /** `refresh=true` (manual button / after a hook flip) bypasses the backend
   *  roster SWR cache; plain mounts serve the fresh-window snapshot. */
  const loadClients = async (refresh = false) => {
    setRefreshing(true);
    try {
      // Roster (the slow half — subprocess version probes) and the lightweight
      // status shell load in PARALLEL from their split endpoints; the 3s-polled
      // status no longer carries the roster (backend GET /api/admin/clients).
      const [roster, data] = await Promise.all([api.getClients(refresh), api.getStatus()]);
      const list = roster.clients || [];
      // Dynamic roster order (render-time, once per roster load): most
      // recently active client first, then most recently hooked (the setup-time
      // fallback), then the backend's registry order as the stable tie-break
      // (CLIENT_RUNTIME_ORDER product list, then remaining registered hooks).
      // Only this load sorts — the 3s status poll never reorders, so cards
      // can't jump mid-edit. lastActiveAt/lastSetupAt are display-only backend
      // ledger fields; a gateway predating them sorts purely by registry order.
      const sorted = [...list].sort(
        (a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || (b.lastSetupAt ?? 0) - (a.lastSetupAt ?? 0)
      );
      // ONE normalization point: every filter/card below reads `hookKind`
      // unconditionally, and a gateway predating the field must classify as
      // 'config' (keeps the API-key gate) rather than as a keyless proxy hook.
      setClients(sorted.map(c => ({ ...c, hookKind: c.hookKind ?? 'config' })));
      if (data.port) setPort(String(data.port));
      setFpEnabled(data.ingressProxy ? data.ingressProxy.enabled : null);
      setFpRunning(data.ingressProxy ? data.ingressProxy.running : null);
      // Seed selections from the client config's current slot values (don't clobber unsaved edits)
      setModelSel(prev => {
        const next = { ...prev };
        for (const c of list) {
          if (next[c.name] === undefined) {
            const slots: Record<string, string> = {};
            for (const s of clientSlots(c)) {
              slots[s.key] = s.value || s.default || 'auto';
            }
            next[c.name] = slots;
          }
        }
        return next;
      });
      // A proxy client's model surface is owned by its gateway PLUGIN, not by
      // the launcher adapter: re-read the plugin list on every status refresh
      // so installing/enabling it updates the cards without a full reload.
      opencodeApi.listPlugins()
        .then((res) => {
          const next: Record<string, GatewayPluginState> = {};
          // Which packages own a client's model surface is DECLARED by the
          // hooks themselves (`catalogPlugin`), so this refresh covers every
          // gateway-backed client without naming one.
          const catalogIds = new Set(
            list.map((c) => c.catalogPlugin).filter((id): id is string => !!id),
          );
          for (const id of catalogIds) {
            const plugin = (res.plugins || []).find((p) => p.id === id);
            next[id] = {
              installed: !!plugin,
              loaded: !!plugin?.loaded && !plugin?.disabled,
              disabled: !!plugin?.disabled,
              view: plugin ?? null,
            };
          }
          setGatewayPlugins(next);
          const labels: Record<string, Record<string, string | Record<string, string>>> = {};
          const texts: Record<string, PluginClientText> = {};
          for (const p of res.plugins || []) {
            if (p.warningLabels) labels[p.id] = p.warningLabels;
            if (p.clientText) texts[p.id] = p.clientText;
          }
          setPluginWarnLabels(labels);
          setPluginClientTexts(texts);
        })
        .catch(err => console.error('gateway plugin status:', err));
      // If a gateway card declaring `modelMappings` is already open, refresh
      // its client-owned model list on roster refresh without touching drafts.
      const focusedId = focusedClient ? list.find((c) => c.name === focusedClient)?.catalogPlugin : undefined;
      if (
        focusedId &&
        gatewayCfg[focusedId] &&
        (gatewaySchema[focusedId] ?? []).some((field) => field.key === PLUGIN_MODEL_MAPPINGS_KEY)
      ) {
        opencodeApi
          .getPluginConfig(focusedId)
          .then((cfg) => {
            setGatewayClientModels((prev) => ({ ...prev, [focusedId]: cfg.clientModels ?? [] }));
          })
          .catch(() => {});
      }
      // Role-table clients seed their link-table draft
      // from the slot echo (bare ref / native pin verbatim).
      setBindSel(prev => {
        const next = { ...prev };
        for (const c of list) {
          if (!getClientUiAdapter(c.name)?.roleTable || next[c.name] !== undefined) continue;
          const rows: Record<string, string> = {};
          for (const s of clientSlots(c)) {
            if (s.key === 'main') continue;
            rows[s.key] = s.value || '';
          }
          next[c.name] = rows;
        }
        return next;
      });
      setExtraSel(prev => {
        const next = { ...prev };
        for (const c of list) {
          if (next[c.name] === undefined) next[c.name] = c.extraModels || [];
        }
        return next;
      });
      try {
        const sync = await api.getFollowCatalogSyncState();
        setFollowSync({
          enabled: sync.enabled,
          pending: sync.pending,
          failed: sync.failed,
          lastRunAt: sync.lastRun?.at,
        });
        if (sync.lastRun && sync.lastRun.at > lastFollowRunSeen.current) {
          lastFollowRunSeen.current = sync.lastRun.at;
          if (sync.lastRun.synced > 0 || sync.lastRun.failed > 0) {
            const msg = t('clients.followSyncToast', {
              synced: sync.lastRun.synced,
              skipped: sync.lastRun.skipped,
              failed: sync.lastRun.failed,
            });
            if (sync.lastRun.failed > 0) toast.warning(msg);
            else toast.success(msg);
          }
        }
      } catch {
        /* sync status is advisory */
      }
    } catch (err) {
      console.error(err);
    } finally {
      setRefreshing(false);
      setRosterReady(true);
    }
  };

  /** Ask the registries the hooks declare, right now. Display-only: the gateway
   *  installs nothing, so the worst outcome is "nothing newer". */
  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    try {
      const updates = await api.checkClientUpdates();
      // The rows carry the answers, so the roster must be rebuilt to show them.
      await loadClients(true);
      const behind = Object.values(updates).filter(u => u.available).length;
      if (behind > 0) toast.warning(t('clients.updateCheckBehind', { n: behind }));
      else toast.success(t('clients.updateCheckUpToDate'));
    } catch {
      toast.error(t('clients.updateCheckFailed'));
    } finally {
      setCheckingUpdates(false);
    }
  };

  const retryFollowSync = async () => {
    setLoading(true);
    try {
      const run = await api.retryFollowCatalogSync();
      const stillRunning = (run?.errors || []).some((e) => e.reason === 'ide_running');
      if (stillRunning) {
        const proceed = await confirmDialog({
          title: t('clients.ideRunningTitle'),
          description: t('clients.followSyncRunningConfirm'),
        });
        if (proceed) {
          await api.retryFollowCatalogSync({ acknowledgeRunning: true });
        }
      }
      await loadClients(true);
    } catch (err: any) {
      toast.error(err?.message || t('common.saveFailed'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadClients();
    api.getApiKeys().then(r => setApiKeys((r.keys || []).filter(k => k.enabled))).catch(() => {});
    api.getClientProfileMemory().then(m => { memRef.current = m; setMem(m); }).catch(() => { memRef.current = {}; setMem({}); });
    api.getProxyCaMeta().then(m => setCaPath(m.path)).catch(() => {});
    api.getProxyCaTrust().then(setCaTrust).catch(() => {});
  }, []);

  // The proxy-tab prerequisite banner reads a mount-time snapshot, but the
  // ingress proxy can come up AFTER this page loaded (gateway restart with
  // ingressProxy.enabled, or a re-enable). While the proxy tab is the active
  // view, poll JUST the ingress-proxy state (same 4s cadence as the Proxy
  // Access page) so a banner that no longer matches reality clears itself;
  // switching tabs stops the poll — no standing background traffic.
  useEffect(() => {
    if (tab !== 'proxy') return;
    let alive = true;
    const tick = () => api.getStatus()
      .then(s => {
        if (!alive) return;
        setFpEnabled(s.ingressProxy ? s.ingressProxy.enabled : null);
        setFpRunning(s.ingressProxy ? s.ingressProxy.running : null);
      })
      .catch(() => {});
    tick();
    const iv = setInterval(tick, 4000);
    return () => { alive = false; clearInterval(iv); };
  }, [tab]);

  const focusedPluginId = focusedClient ? clients.find((c) => c.name === focusedClient)?.catalogPlugin : undefined;

  // A focused client can vanish from the roster (plugin removed, adapter
  // disabled). No local fallback here: the derived focus simply becomes null,
  // and the shell's URL verdict replaces the dead detail with the roster, so
  // ONE place owns the "client no longer exists" answer.

  // A gateway client's model surface is plugin config, not the launcher
  // adapter. Load it when the card is opened (or the plugin's build changes)
  // AND the plugin is loaded; a missing/disabled plugin has no config endpoint
  // and must not look like an empty catalog.
  //
  // The plugin-shipped suggestion list (presets) is refreshed on EVERY open:
  // a hot-reloaded plugin can add presets while the card's draft stays cached,
  // and a stale list left "Add preset rows" disabled with nothing missing.
  const focusedPluginLoaded = !!gatewayPlugins[focusedPluginId ?? '']?.loaded;
  const focusedPluginVersion = gatewayPlugins[focusedPluginId ?? '']?.view?.version ?? '';
  useEffect(() => {
    if (!focusedPluginId || !focusedPluginLoaded) return;
    const hadConfig = !!gatewayCfg[focusedPluginId];
    let alive = true;
    if (!hadConfig) setGatewayCfgBusy((prev) => ({ ...prev, [focusedPluginId]: true }));
    opencodeApi.getPluginConfig(focusedPluginId)
      .then((cfg) => {
        if (!alive) return;
        setGatewaySchema((prev) => ({ ...prev, [focusedPluginId]: cfg.schema ?? [] }));
        setGatewaySections((prev) => ({ ...prev, [focusedPluginId]: cfg.sections ?? [] }));
        setGatewayClientModels((prev) => ({ ...prev, [focusedPluginId]: cfg.clientModels ?? [] }));
        if (hadConfig) return;
        const parsed = parseGatewayCfg(cfg.values ?? {}, gatewayVocabulary(cfg.schema ?? []));
        setGatewayCfg((prev) => ({ ...prev, [focusedPluginId]: parsed }));
      })
      .catch((err) => { if (alive && !hadConfig) console.error(`${focusedPluginId} plugin config:`, err); })
      .finally(() => {
        if (alive && !hadConfig) setGatewayCfgBusy((prev) => ({ ...prev, [focusedPluginId]: false }));
      });
    return () => { alive = false; };
    // `gatewayCfg` is intentionally excluded: the draft is only hydrated once
    // per open, and re-running on draft changes would clobber in-progress edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedPluginId, focusedPluginLoaded, focusedPluginVersion]);

  // The client-model suggestions are a LIVE list (the plugin captures
  // the client's catalog request and re-pulls it on its own), so a card
  // left open while the list fills must not stay stale. Poll ONLY the
  // suggestion list — never the config the card edits — for a plugin
  // that declares `modelMappings`.
  useEffect(() => {
    const pluginId = focusedPluginId;
    if (!pluginId) return;
    if (!(gatewaySchema[pluginId] ?? []).some((field) => field.key === PLUGIN_MODEL_MAPPINGS_KEY)) return;
    let alive = true;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      opencodeApi
        .getPluginConfig(pluginId)
        .then((cfg) => {
          if (alive) setGatewayClientModels((prev) => ({ ...prev, [pluginId]: cfg.clientModels ?? [] }));
        })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    }, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, [focusedPluginId, gatewaySchema]);

  // Follow mode on a gateway card is the same snapshot idea as the clients
  // above: the card's picked key is the single source, so its effective view
  // is loaded for the live preview; Save writes the snapshot into the plugin.
  useEffect(() => {
    const pending = new Set<string>();
    for (const [pluginId, draft] of Object.entries(gatewayCfg)) {
      if (draft.modelListMode !== 'follow') continue;
      const clientName = clients.find((c) => c.catalogPlugin === pluginId)?.name ?? '';
      const picked = apiKeys.find((k) => k.id === (apiKeySel[clientName] || ''));
      if (picked && !keyModels[picked.id]) pending.add(picked.id);
    }
    for (const keyId of pending) {
      api.getKeyModels(keyId)
        .then((view) => setKeyModels((prev) => ({ ...prev, [keyId]: view })))
        .catch(() => {});
    }
  }, [gatewayCfg, keyModels, apiKeySel, apiKeys]);

  // Seed the gateway card's key picker from the stored binding once BOTH the
  // plugin config and the key list are available (they load independently).
  // An in-page pick always wins; this only fills an empty slot.
  useEffect(() => {
    if (!focusedPluginId) return;
    const parsed = gatewayCfg[focusedPluginId];
    if (!parsed?.boundKeyId) return;
    const clientName = clients.find((c) => c.catalogPlugin === focusedPluginId)?.name ?? '';
    const bound = apiKeys.find((k) => k.id === parsed.boundKeyId);
    if (!bound) return;
    setApiKeySel((prev) => (prev[clientName] ? prev : { ...prev, [clientName]: bound.id }));
  }, [focusedPluginId, gatewayCfg, apiKeys]);

  /** Catalog-relevant draft fields differ from the committed values — after
   *  such a save the client must re-read its own model list. Follow mode always
   *  re-snapshots the key's allowed list at save time, so it counts too. */
  const gatewayCatalogDirty = (draft: GatewayCfgDraft, pluginId: string): boolean => {
    const base = parseGatewayCfg(draft.values ?? {}, draft);
    // The mapping table is a catalog shape: saving it changes the labels the
    // client renders, so the client must re-read its list afterwards.
    if (mappingEdits[pluginId]) return true;
    return (
      draft.model !== base.model ||
      draft.forceModel !== base.forceModel ||
      draft.catalogReplace !== base.catalogReplace ||
      draft.catalogPrefix !== base.catalogPrefix ||
      draft.modelListMode !== base.modelListMode ||
      !sameModelSelection(draft.models, base.models) ||
      draft.modelListMode === 'follow'
    );
  };

  /** Persist the card's model-catalog draft into the plugin config. Returns
   *  false when nothing was saved (no draft, no usable key, write failed) —
   *  the takeover path uses that to refuse a half-applied hook. */
  const saveGatewayCfg = async (pluginId: string): Promise<boolean> => {
    const draft = gatewayCfg[pluginId];
    if (!draft) return false;
    // Without the declaration this card cannot know which keys exist: a save
    // built from an empty schema would drop every operator value (the mapping
    // table included). Refuse until the config endpoint answered.
    if ((gatewaySchema[pluginId] ?? []).length === 0) {
      toast.error(t('clients.gatewaySchemaUnavailable'));
      return false;
    }
    const catalogChanged = gatewayCatalogDirty(draft, pluginId);
    // Every OCR-routed completion is charged to this key (ADR-0017): limits,
    // model access and usage attribution all hang on it, so the card cannot
    // save an unbound gateway.
    const clientName = clients.find((c) => c.catalogPlugin === pluginId)?.name ?? '';
    const picked = apiKeys.find((k) => k.id === (apiKeySel[clientName] || ''));
    if (!picked) {
      toast.error(t('clients.apiKeyRequired'));
      return false;
    }
    // A dead key would make every OCR-routed turn 401 at dispatch; refuse the
    // save instead of persisting a binding that looks configured.
    const expiry = picked.expiresAt ? Date.parse(picked.expiresAt) : NaN;
    if (picked.enabled === false || (!Number.isNaN(expiry) && expiry <= Date.now())) {
      toast.error(t('clients.apiKeyUnusable'));
      return false;
    }
    setGatewayCfgBusy((prev) => ({ ...prev, [pluginId]: true }));
    try {
      let models = draft.models;
      if (draft.modelListMode === 'follow') {
        // Always re-read: the snapshot must reflect the key's policy at save
        // time, never a list cached before the operator changed it.
        const view = await api.getKeyModels(picked.id);
        setKeyModels((prev) => ({ ...prev, [picked.id]: view }));
        models = view.models.filter((model) => model.allowed).map((model) => model.id);
      }
      // The gateway config may have changed in the Advanced drawer since this
      // card hydrated; start from the live values so a card save (or takeover)
      // never reverts a drawer edit that is not represented in the draft.
      const fresh = await opencodeApi.getPluginConfig(pluginId);
      const baseValues = fresh.values && typeof fresh.values === 'object' ? fresh.values : draft.values;
      // Only DECLARED keys are written. A gateway whose model surface is a
      // mapping table declares none of the shared catalog keys, and echoing a
      // stored one back would make the host drop it with a warning on every
      // save (and quietly re-add a dead knob to the config file).
      const declared = new Set((gatewaySchema[pluginId] ?? []).map((field) => field.key));
      const shared: Record<string, unknown> = {
        model: draft.model,
        forceModel: draft.forceModel,
        catalogReplace: draft.catalogReplace,
        catalogPrefix: draft.catalogPrefix,
        // Persist the plugin's own unset spelling — `default` is UI vocabulary.
        modelListMode: gatewayModeValue(draft, draft.modelListMode),
        models,
      };
      const mappingRows = mappingEdits[pluginId];
      const values: Record<string, unknown> = {
        ...Object.fromEntries(Object.entries(baseValues).filter(([key]) => declared.has(key))),
        // `placement: 'card'` fields are edited on this card; carry the overlay
        // through takeover-driven saves exactly like the explicit Save button.
        ...Object.fromEntries(Object.entries(cardEdits[pluginId] ?? {}).filter(([key]) => declared.has(key))),
        ...Object.fromEntries(Object.entries(shared).filter(([key]) => declared.has(key))),
        ...(declared.has(PLUGIN_MODEL_MAPPINGS_KEY) && mappingRows
          ? { [PLUGIN_MODEL_MAPPINGS_KEY]: mappingRows.map(formatMappingSpec).filter(Boolean) }
          : {}),
        ...(draft.keyField ? { [draft.keyField]: picked.id } : {}),
      };
      const res = await opencodeApi.putPluginConfig(pluginId, values);
      setGatewayCfg((prev) => ({ ...prev, [pluginId]: parseGatewayCfg(res.values ?? values, draft) }));
      if (res.clientModels) {
        setGatewayClientModels((prev) => ({ ...prev, [pluginId]: res.clientModels ?? [] }));
      }
      // The response values are the new committed baseline; the card-owned
      // overlay has nothing left to shadow. A FAILED save keeps it for retry.
      setCardEdits((prev) => (prev[pluginId] ? { ...prev, [pluginId]: {} } : prev));
      setMappingEdits((prev) => {
        if (!prev[pluginId]) return prev;
        const next = { ...prev };
        delete next[pluginId];
        return next;
      });
      // Only a catalog-shaped save needs the client to re-read its list; a
      // dropped value (warning) means the advertised list did NOT change.
      setGatewaySavedNotice((prev) => ({ ...prev, [pluginId]: catalogChanged && res.warnings.length === 0 }));
      // The backend drops keys the running plugin build does not declare (a
      // gateway started before the manifest listed them), so a plain success
      // toast would report a save that silently lost the model choice.
      const failedSurfaces = (res.surfaces ?? []).filter((surface) => !surface.ok);
      if (res.warnings.length > 0) {
        toast.warning(t('clients.gatewaySaveDropped', { warnings: res.warnings.join('; ') }));
      } else if (failedSurfaces.length > 0) {
        // The catalog is saved, but a client picker it feeds could not be
        // re-materialized — say so instead of a clean success.
        toast.warning(failedSurfaces.map((surface) => surface.message).join('; '));
      } else {
        toast.success(t('pluginPage.configSaved'));
      }
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setGatewayCfgBusy((prev) => ({ ...prev, [pluginId]: false }));
    }
  };


  /** Seed selections once the committed form memory is in: the full snapshot
   *  the last setup applied (see rememberDraft) wins — the form restores what
   *  the user last hooked, not external drift.
   *  Per-client undefined guard never clobbers in-page edits. */
  useEffect(() => {
    if (mem === null) return;
    // API-key form memory: the last-written key re-seeds the picker (resolved
    // by stable id, never the raw token). A stale id (deleted/disabled key)
    // seeds nothing — setup then demands a fresh pick. Gateway clients are
    // excluded: their picker belongs to the plugin card and seeds from the
    // stored gateway binding, so a stale setup memory must never masquerade as
    // the current binding (saving the card would then rewrite the binding).
    setApiKeySel(prev => {
      const next = { ...prev };
      for (const c of clients) {
        if (next[c.name] !== undefined || c.catalogPlugin) continue;
        const id = mem[c.name]?.apiKeyId;
        const k = id ? apiKeys.find(x => x.id === id) : undefined;
        if (k) next[c.name] = k.id;
      }
      return next;
    });
    setLinksOn(prev => {
      const next = { ...prev };
      for (const c of clients) {
        if (!getClientUiAdapter(c.name)?.agentBindings) continue;
        if (next[c.name] !== undefined) continue;
        // Persisted choice wins; absent → ON iff agent picks already exist in
        // memory — a configured client must not wake up looking unconfigured,
        // a fresh one stays collapsed.
        const memEntry = mem[c.name];
        if (memEntry?.linksOn !== undefined) {
          next[c.name] = memEntry.linksOn;
          continue;
        }
        next[c.name] = Object.keys(memEntry?.agentModels || {}).length > 0;
      }
      return next;
    });
    setModeSel(prev => {
      const next = { ...prev };
      for (const c of clients) {
        // Seeding heuristic: memory wins; an already-hooked client WITH extra
        // models falls back to 'custom' (never default a live list to 'default' —
        // that would silently wipe it on the next setup); empty config → 'default'.
        if (next[c.name] === undefined) {
          next[c.name] = mem[c.name]?.modelMode || (c.extraModels && c.extraModels.length > 0 ? 'custom' : 'default');
        }
      }
      return next;
    });
    setVirtualSel(prev => {
      const next = { ...prev };
      for (const c of clients) {
        if (!supportsExtraModels(c.name) || next[c.name] !== undefined) continue;
        // Memory is the only source: the config echo cannot express a scoped
        // virtual block (getStatus strips the router-owned ids), so an absent
        // memory entry stays undefined = adapter default.
        next[c.name] = mem[c.name]?.virtualModels;
      }
      return next;
    });

    // Context window: seed the picker from the last APPLIED value so the
    // number the form displays is the number the next setup writes — an
    // untouched picker must not display the default while the payload silently
    // carries the remembered window from an earlier setup.
    setCtxSel(prev => {
      const next = { ...prev };
      for (const c of clients) {
        if (next[c.name] !== undefined) continue;
        const cw = mem[c.name]?.contextWindow;
        if (cw) {
          next[c.name] = String(
            cw === PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT ? DEFAULT_CLIENT_CONTEXT_WINDOW : cw,
          );
        }
      }
      return next;
    });
    // Extras: the committed snapshot wins over the echo seed on first
    // hydration (loadClients already claimed the slot from the config echo).
    // A ref marks each client hydrated so late effect re-runs (apiKeys or
    // memory arriving) never clobber in-page edits.
    const freshExtras = clients.filter(c => !extrasSeeded.current.has(c.name));
    for (const c of freshExtras) extrasSeeded.current.add(c.name);
    setExtraSel(prev => {
      const next = { ...prev };
      for (const c of freshExtras) {
        const extras = mem[c.name]?.extraModels;
        if (extras !== undefined) next[c.name] = [...extras];
      }
      return next;
    });
  }, [clients, mem, apiKeys]);

  /** COMMIT-POINT form memory: called ONLY when a setup APPLIED something —
   *  never on mid-form edits (draft fiddling must not overwrite the memory of
   *  the last applied configuration; it would also storm the config-write
   *  path with whole-config POSTs per pick). Snapshots the FULL form state
   *  the setup applied: manual role/agent refs (native pins included), role-
   *  table main pick, slot drafts, the custom model-list draft, mode, key id and
   *  the link-table toggle. Written into the ACTIVE environment's config.yaml
   *  (book-set scoped — switching envs switches the memory too). memRef keeps
   *  two rapid commits from clobbering each other via a stale snapshot. */
  const rememberDraft = (
    clientName: string,
    appliedContextWindow: number | undefined,
    applied: {
      models: Record<string, string>;
      agentModels?: Record<string, string>;
      extraModels: string[];
      virtualModels?: string[];
      modelMode: 'default' | 'custom' | 'follow';
      apiKeyId?: string;
    },
  ) => {
    const entry: ClientProfileMemoryEntry = {
      // Store the payload this setup actually applied (not the raw draft):
      // links-off must leave agentModels absent, and opencode's recorded
      // `models` must survive a metadata-only replay. Normalization mirrors
      // the backend setup route's cleaned fields.
      ...(applied.agentModels !== undefined ? { agentModels: applied.agentModels } : {}),
      models: applied.models,
      modelMode: applied.modelMode,
      apiKeyId: applied.apiKeyId || '',
      // The window this setup actually applied; when the payload omitted it
      // (resync with no prior memory), the previous value stays on file and
      // the memory carries it forward.
      contextWindow: appliedContextWindow ?? (memRef.current || mem || {})[clientName]?.contextWindow,
      linksOn: linksOn[clientName],
      // Keep the applied model-list selection with the memory: a metadata-only
      // resync replays these exact arrays, and an omitted virtualModels field
      // (adapter default block) must not resurrect an older custom subset.
      extraModels: [...applied.extraModels],
      ...(applied.virtualModels !== undefined ? { virtualModels: [...applied.virtualModels] } : {}),
    };
    // Pure updater required: computing `next` (and firing the POST) inside the
    // setMem updater would double-invoke under StrictMode / concurrent render.
    const next = { ...(memRef.current || mem || {}), [clientName]: entry };
    memRef.current = next;
    setMem(next);
    api.saveClientProfileMemory(next).catch(e => console.warn('profile memory save failed:', e));
  };

  /** The key object behind a client's apiKey selection (undefined = nothing picked). */
  const followKeyOf = (clientName: string): ApiKeyItem | undefined =>
    apiKeys.find(k => k.id === (apiKeySel[clientName] || ''));

  /** The key's allowed model view (follow preview): virtual tier entries the
   *  policy admits (injected by the adapters per the same verdict) plus the
   *  allowed concrete rows — mirrors the API-key effective view exactly. */
  const followExtrasOf = (k: ApiKeyItem): string[] =>
    (keyModels[k.id]?.models || []).filter(m => m.allowed).map(m => m.id);

  /** Flip the model-list source (draft only — the setup commit persists it). */
  const setModelMode = (clientName: string, mode: 'default' | 'custom' | 'follow') => {
    setModeSel(prev => ({ ...prev, [clientName]: mode }));
  };

  /** Lazy-load the effective-model view when a follow selection has a key picked. */
  useEffect(() => {
    for (const c of clients) {
      if (modeSel[c.name] !== 'follow') continue;
      const k = followKeyOf(c.name);
      if (!k || keyModels[k.id]) continue;
      api.getKeyModels(k.id).then(v => setKeyModels(prev => ({ ...prev, [k.id]: v }))).catch(() => {});
    }
  }, [clients, modeSel, apiKeySel, apiKeys, keyModels]);

  /** Live draft snapshot of one client's form — the input every adapter hook
   *  (payload builder, memory remember/restore, smart assign) reads. */
  const draftsOf = (clientName: string): ClientActionDrafts => ({
    models: modelSel[clientName] || {},
    agentDrafts: bindSel[clientName] || {},
    linksOn: linksOn[clientName],
    extras: extraSel[clientName] || [],
    virtuals: virtualSel[clientName],
    mode: modeSel[clientName] ?? 'default',
    contextWindow: ctxSel[clientName],
    apiKeyId: apiKeySel[clientName],
  });

  /** Host services client UI adapters may call from their hooks. */
  const adapterHost: ClientAdapterHostApi = {
    openModal: (node) => setAdapterModal(node),
    closeModal: () => setAdapterModal(null),
    watchRoster: (match, opts) => {
      if (rosterWatchRef.current !== null) window.clearInterval(rosterWatchRef.current);
      const intervalMs = opts?.intervalMs ?? 2500;
      const timeoutMs = opts?.timeoutMs ?? 120_000;
      const startedAt = Date.now();
      const iv = window.setInterval(async () => {
        if (Date.now() - startedAt > timeoutMs) {
          window.clearInterval(iv);
          rosterWatchRef.current = null;
          return;
        }
        try {
          const roster = await api.getClients(true);
          if ((roster.clients || []).some(match)) {
            window.clearInterval(iv);
            rosterWatchRef.current = null;
            await loadClients(true);
          }
        } catch {
          /* keep waiting for the client-side change */
        }
      }, intervalMs);
      rosterWatchRef.current = iv as unknown as number;
    },
  };

  /**
   * `product` narrows a family card's action to ONE product (JetBrains IDEs,
   * Qoder editions).
   * `acknowledgeRunning` carries the operator's consent for acting on a client
   * that is running right now: the backend refuses with `ide_running` first, the
   * dialog below asks, and only the SECOND call carries the flag.
   */
  const handleToggle = async (
    clientName: string,
    action: 'setup' | 'teardown',
    product?: string,
    opts: { acknowledgeRunning?: boolean; resync?: boolean } = {},
  ) => {
    // Every refusal below fires while the roster is still showing — the fix
    // (key picker, model mode, context form) lives inside the detail card, so
    // reveal it alongside the toast instead of making the operator find the
    // row again.
    const revealCard = () => openClient(clientName);
    // Form-validation feedback for the key picker: flag it red, navigate into
    // the card, and let the pending-focus layout effect scroll + focus the
    // field once the detail route has committed.
    const flagKeyError = () => {
      setKeyError((prev) => ({ ...prev, [clientName]: true }));
      pendingFocus.current = clientName;
      openClient(clientName);
    };
    // A retry starts from a clean slate — the old red box must not survive a
    // fresh attempt that may pass this time.
    clearKeyError(clientName);
    setLoading(true);
    setPendingAction({ client: clientName, action, product, resync: opts.resync });
    // This client's owning package (row `pluginId`) declares the presentation
    // copy: success toast, failure errors, hook hint. Core adapters declare
    // none and keep the console-owned copy.
    const rowClient = clients.find(c => c.name === clientName);
    const adapter = getClientUiAdapter(clientName);
    const rowPluginId = rowClient?.pluginId;
    const rowClientText = rowPluginId ? pluginClientTexts[rowPluginId] : undefined;
    try {
      // A gateway client's model list is the plugin config, not the launcher
      // adapter — takeover must apply the catalog draft the card is showing,
      // or the hook lands with the plugin still on its old list (the classic
      // "picked follow, still only auto + tiers" report). The explicit Save
      // button keeps the same contract; this only mirrors it.
      const gatewayPluginId = clients.find((c) => c.name === clientName)?.catalogPlugin;
      if (action === 'setup' && gatewayPluginId) {
        // Every OCR-routed turn is charged to the bound key; a takeover without
        // one produces a hooked client that 401s on every OCR model. Refuse it
        // here instead of letting setup succeed half-configured.
        const picked = apiKeys.find((k) => k.id === (apiKeySel[clientName] || ''));
        const expiry = picked?.expiresAt ? Date.parse(picked.expiresAt) : NaN;
        if (!picked || picked.enabled === false || (!Number.isNaN(expiry) && expiry <= Date.now())) {
          toast.error(t('clients.gatewayKeyRequired'));
          flagKeyError();
          return;
        }
        // Always persist on a takeover: this re-reads a follow key and
        // re-materializes the model surfaces the plugin owns, so a repeated
        // setup picks up catalog metadata drift even when the draft is clean.
        if (gatewayCfg[gatewayPluginId] && !(await saveGatewayCfg(gatewayPluginId))) {
          revealCard();
          return;
        }
      }
      let extras = extraSel[clientName] || [];
      let virtuals: string[] | undefined;
      if (action === 'setup' && supportsExtraModels(clientName)) {
        const mode = modeSel[clientName] ?? 'default';
        if (mode === 'default') {
          // Explicit 'default': no concrete extras; the virtual block stays at the
          // adapter default (declared per adapter; usually the full auto* block).
          extras = [];
        } else if (mode === 'follow') {
          // Follow mode: the hook exposes exactly the models the picked key can
          // use (snapshot at setup — the key's policy is the single source of
          // truth). Virtual tier entries ride separately: the adapters inject
          // the `allowed` subset, so the switcher matches the key's effective
          // view instead of promising entries the policy would 403.
          const k = followKeyOf(clientName);
          if (!k) {
            toast.error(t('clients.followNoKey'));
            revealCard();
            return;
          }
          // Always re-read on setup: a repeated hook must apply the key's
          // current allowed list, never a snapshot cached before an edit.
          const view = await api.getKeyModels(k.id);
          setKeyModels(prev => ({ ...prev, [k.id]: view }));
          extras = view.models.filter(m => !m.virtual && m.allowed).map(m => m.id);
          virtuals = view.models.filter(m => m.virtual && m.allowed).map(m => m.id);
        } else {
          // Custom mode: the virtual-tier draft decides the block — undefined
          // (untouched) stays absent so the adapter default applies; an array
          // (possibly empty) scopes the block to that set.
          virtuals = virtualSel[clientName];
        }
      }
      // The picker is mandatory for key-writing clients: without an explicit
      // key there is nothing to write — refuse rather than silently keep the
      // previous token. Proxy hooks write no key at all (service env or
      // launcher scripts), so they are exempt — their form does not even
      // render the key picker.
      const hookKind = clients.find(c => c.name === clientName)?.hookKind ?? 'config';
      const keyless = hookKind !== 'config';
      const selectedKeyId = apiKeySel[clientName] || '';
      if (action === 'setup' && !keyless && !selectedKeyId) {
        toast.error(t('clients.apiKeyRequired'));
        flagKeyError();
        return;
      }
      let resolvedApiKey: string | undefined;
      if (action === 'setup' && !(keyless && !gatewayPluginId) && selectedKeyId) {
        try {
          const { key: plainKey } = await api.revealApiKey(selectedKeyId);
          if (!plainKey) {
            toast.error(t('common.failed'));
            revealCard();
            return;
          }
          resolvedApiKey = plainKey;
        } catch (err: any) {
          toast.error(err?.message || t('common.failed'));
          revealCard();
          return;
        }
      }
      const drafts = draftsOf(clientName);
      const actionCtx = rowClient && action === 'setup'
        ? {
            client: rowClient,
            action,
            product,
            resync: opts.resync,
            drafts,
            slots: clientSlots(rowClient),
            gatewayModelIds: new Set(models.map((m) => m.id)),
            t,
            lang,
          }
        : null;
      // Adapter-owned payload fields (agent bindings / role-table main pick).
      // Undeclared fields fall back to the generic draft payload.
      const payloadPatch = actionCtx ? adapter?.buildSetupPayload?.(actionCtx) : undefined;
      // Normalize once and use these exact values for BOTH the wire payload
      // and the remembered snapshot: memory must describe what was applied,
      // or a metadata-only replay rewrites a different config.
      const appliedModels = Object.fromEntries(
        Object.entries(payloadPatch?.models ?? drafts.models).map(([key, value]) => [
          key,
          String(value ?? 'auto').trim() || 'auto',
        ]),
      );
      const appliedAgentModels = payloadPatch?.agentModels !== undefined
        ? Object.fromEntries(
            Object.entries(payloadPatch.agentModels)
              .map(([agent, value]) => [agent, String(value ?? '').trim()] as const)
              .filter(([, value]) => value && value !== 'auto'),
          )
        : undefined;
      const appliedExtras = extras.map((value) => String(value ?? '').trim()).filter(Boolean);
      const appliedVirtuals = virtuals !== undefined
        ? VIRTUAL_MODEL_IDS.filter((id) => virtuals.map((value) => String(value ?? '').trim()).includes(id))
        : undefined;
      const selectedContext = ctxSel[clientName] ? Number(ctxSel[clientName]) : undefined;
      const rememberedContext = (memRef.current || mem || {})[clientName]?.contextWindow;
      const fallbackContext = rememberedContext === PREVIOUS_CLIENT_CONTEXT_WINDOW_DEFAULT
        ? DEFAULT_CLIENT_CONTEXT_WINDOW
        : rememberedContext;
      const rawContextWindow = selectedContext !== undefined
        ? selectedContext
        : fallbackContext ?? (opts.resync ? undefined : DEFAULT_CLIENT_CONTEXT_WINDOW);
      const appliedContextWindow = rawContextWindow !== undefined && Number.isFinite(rawContextWindow) && rawContextWindow > 0
        ? Math.floor(rawContextWindow)
        : undefined;
      const appliedMode = modeSel[clientName] ?? 'default';
      // Consent only ever rides the SECOND call: the first one must be able to
      // come back with `ide_running` and let the dialog below ask.
      const acknowledge = opts.acknowledgeRunning === true ? { acknowledgeRunning: true } : {};
      const res = await api.toggleClient(clientName, action, action === 'setup' ? {
        models: appliedModels,
        ...(resolvedApiKey ? { apiKey: resolvedApiKey } : {}),
        ...(appliedContextWindow !== undefined ? { contextWindow: appliedContextWindow } : {}),
        extraModels: appliedExtras,
        ...(appliedVirtuals !== undefined ? { virtualModels: appliedVirtuals } : {}),
        ...(appliedAgentModels !== undefined ? { agentModels: appliedAgentModels } : {}),
        ...(product ? { product } : {}),
        // Backend stamps the authoritative follow-resync index from these.
        modelMode: appliedMode,
        ...(apiKeySel[clientName] ? { apiKeyId: apiKeySel[clientName] } : {}),
        ...acknowledge,
      } : { ...(product ? { product } : {}), ...acknowledge });
      // Success notices are the owning package's declared copy
      // (`clientText.setupOk/teardownOk`), resolved by the row's `pluginId`;
      // core adapters fall back to the backend's own message.
      const okText = pluginClientText(
        action === 'setup' ? rowClientText?.setupOk : rowClientText?.teardownOk,
        lang
      );
      // Post-action adapter hook: notice override + side effects (reload watch,
      // secret modal, agent-inventory reset) declared by the client's adapter.
      const afterCtx = rowClient
        ? {
            host: adapterHost,
            client: rowClient,
            action,
            product,
            result: res,
            resolvedApiKey,
            drafts,
            t,
            lang,
          }
        : null;
      const after = afterCtx ? adapter?.afterAction?.(afterCtx) : undefined;
      setActionNotice(after?.notice ?? okText ?? (res.message || 'Updated'));
      setActionNoticeCopy(after?.copy ?? null);
      // Setup succeeded, but the hooked client can still fail at USE time
      // (untrusted CA, proxy not listening). Advise, never block: the CA is
      // routinely imported right after hooking.
      if (action === 'setup' && res.warnings?.length) {
        // Show ALL advisories: a listener warning must not hide the CA one.
        // Core codes keep core copy; any other code is the owning package's —
        // its text comes from that package's manifest (`warningLabels`), so the
        // plugin owns the wording and the console only picks a locale + params.
        const warnKey: Record<string, string> = {
          ca_not_trusted: 'clients.warnCaNotTrusted',
          ca_trust_unknown: 'clients.warnCaTrustUnknown',
          proxy_not_running: 'clients.warnProxyNotRunning',
          ide_running: 'clients.warnIdeRunning',
          ide_truststore_readonly: 'clients.warnIdeTruststoreReadonly',
          exclusive_teardown: 'clients.warnExclusiveTeardown',
        };
        const hookPluginId = clients.find(c => c.name === clientName)?.pluginId;
        const labels = hookPluginId ? pluginWarnLabels[hookPluginId] : undefined;
        toast.warning(
          res.warnings
            .map(warn =>
              warnKey[warn.code]
                ? t(warnKey[warn.code], warn.params)
                : pluginWarningText(labels, warn.code, warn.params, lang) ??
                  t('clients.warnUndeclaredAdvisory', { code: warn.code })
            )
            .join(' ')
        );
      }
      if (action === 'setup') {
        // The hook's forced probe just refreshed the backend cache; mirror it so
        // the tab banner agrees with the toast immediately.
        api.getProxyCaTrust().then(setCaTrust).catch(() => {});
        // Write-through: the memory mirrors the exact payload this setup just
        // applied, including the normalized context window and optional
        // agent/extra/virtual selections.
        rememberDraft(clientName, appliedContextWindow, {
          models: appliedModels,
          agentModels: appliedAgentModels,
          extraModels: appliedExtras,
          virtualModels: appliedVirtuals,
          modelMode: appliedMode,
          apiKeyId: apiKeySel[clientName] || undefined,
        });
      }
      // Drop the agent-link draft after an apply so the adapter's agent
      // table re-seeds from the committed config echo.
      if (adapter?.agentBindings) {
        setBindSel(prev => {
          const { [clientName]: _dropped, ...rest } = prev;
          return rest;
        });
      }
      await loadClients(true);
      setTimeout(() => {
        setActionNotice(null);
        setActionNoticeCopy(null);
      }, after?.ttlMs ?? 3000);
    } catch (err: any) {
      // A running client is a CONSENT stop, not a failure: the backend wrote
      // nothing yet and hands back what it detected. Ask, then re-run the SAME
      // action with `acknowledgeRunning` — the write is fine, it is just undone
      // when the app exits and rewrites its settings from memory.
      if (err?.reasonCode === 'ide_running' && !opts.acknowledgeRunning) {
        const proceed = await confirmDialog({
          title: t('clients.ideRunningTitle'),
          description: t(action === 'setup' ? 'clients.ideRunningSetup' : 'clients.ideRunningTeardown', {
            products: err.params?.products ?? '',
          }),
          warning: true,
          confirmLabel: t('clients.ideRunningContinue'),
          cancelLabel: t('common.cancel'),
        });
        if (proceed) {
          await handleToggle(clientName, action, product, { ...opts, acknowledgeRunning: true });
          return;
        }
        revealCard();
        return;
      }
      revealCard();
      toast.error(clientActionErrorText(err, t, rowClientText?.errors, lang, adapter?.reasonText));
    } finally {
      // EVERY exit clears the busy flag: success, a refusal inside the try, and
      // the consent-cancel path above. Leaving it set disabled the whole card
      // after the first successful action (setup or teardown both ended with
      // grey, unclickable buttons).
      setLoading(false);
      setPendingAction(null);
    }
  };

  /** Restore the form drafts to the remembered form state (the write-through
   *  mirror of the last selections — see rememberDraft). STRICTLY from memory,
   *  no live-echo fallback: a field without memory resets to its blank/default
   *  instead of borrowing the current config state (predictable over clever:
   *  no memory → nothing to restore). Useful after a setup re-seeded the link
   *  drafts from the config echo. Purely a draft operation — client config
   *  files and the memory itself are never touched (hook removal is
   *  Teardown's job, re-apply is Setup's). */
  const handleResetModel = (clientName: string) => {
    const c = clients.find(x => x.name === clientName);
    const m = mem?.[clientName];
    const memModels = m?.models || {};
    // Slot drafts: the committed ref snapshot restores manual picks; the
    // slot's role default is the last resort — the live echo is deliberately
    // NOT consulted.
    const slots: Record<string, string> = {};
    for (const s of clientSlots(c)) {
      slots[s.key] = memModels[s.key] || s.default || 'auto';
    }
    setModelSel(prev => ({ ...prev, [clientName]: slots }));
    setExtraSel(prev => ({ ...prev, [clientName]: m?.extraModels ? [...m.extraModels] : [] }));
    setVirtualSel(prev => ({ ...prev, [clientName]: m?.virtualModels }));
    setModeSel(prev => ({ ...prev, [clientName]: m?.modelMode || 'default' }));
    setApiKeySel(prev => {
      const next = { ...prev };
      const k = m?.apiKeyId ? apiKeys.find(x => x.id === m.apiKeyId) : undefined;
      next[clientName] = k ? k.id : '';
      return next;
    });
    // Adapter-owned agent drafts + link-table toggle: the owning adapter
    // restores its own rows from the committed memory (agentModels).
    const restore = c
      ? getClientUiAdapter(clientName)?.restoreDraft?.({
          client: c,
          slots: clientSlots(c),
          memory: m,
          t,
        })
      : undefined;
    if (restore?.agentDrafts !== undefined) {
      const drafts = restore.agentDrafts;
      setBindSel(prev => ({ ...prev, [clientName]: drafts }));
    }
    if (restore?.linksOn !== undefined) {
      const nextOn = restore.linksOn;
      setLinksOn(prev => ({ ...prev, [clientName]: nextOn }));
    }
  };

  /** One-click slot fill ("auto setup", adapter-declared): drafts every slot
   *  at the adapter's own role default instead of manual combobox picks. The
   *  defaults ride on the slot records the backend reports, never restated
   *  here. Draft-only like handleResetModel: the committed memory is not
   *  consulted and Take Over still commits. */
  const handleAutoSetup = (clientName: string) => {
    const c = clients.find(x => x.name === clientName);
    const slots: Record<string, string> = {};
    for (const s of clientSlots(c)) {
      slots[s.key] = s.default || 'auto';
    }
    setModelSel(prev => ({ ...prev, [clientName]: slots }));
  };

  const slotLabels: Record<string, string> = {
    main: t('clients.slotMain'),
    opus: t('clients.slotOpus'),
    sonnet: t('clients.slotSonnet'),
    haiku: t('clients.slotHaiku'),
    fable: t('clients.slotFable'),
    fallback: t('clients.slotFallback'),
    utility: t('clients.slotUtility'),
    decision: t('clients.slotDecision'),
    delegation: t('clients.slotDelegation'),
  };

  /** Slot label: known keys map to i18n; discovered rows may carry the
   *  client's own display name (`agent.<dir>` keys can be an ASCII folding
   *  of a non-ASCII profile name — the hook supplies the readable one). */
  const slotLabel = (s: { key: string; label?: string }, clientName?: string): string => {
    const adapterLabel = clientName
      ? getClientUiAdapter(clientName)?.slotLabel?.(s, t)
      : undefined;
    if (adapterLabel) return adapterLabel;
    return slotLabels[s.key] || s.label || (s.key.startsWith('agent.') ? s.key.slice('agent.'.length) : s.key);
  };
  /** Slot/agent rows the smart-assign decider fills — built from the CURRENT
   *  draft state (never the saved config). Assignments are direct gateway
   *  model refs written into the drafts verbatim. */
  const openSmartAssign = async (c: ClientStatus) => {
    const adapter = getClientUiAdapter(c.name);
    const drafts = draftsOf(c.name);
    const slots = clientSlots(c);
    // Adapter-declared targets (e.g. an agent inventory) win; otherwise the
    // client's slots map directly (role-table clients split main vs roles).
    const adapterTargets = adapter?.smartAssignTargets?.({
      client: c,
      action: 'setup',
      drafts,
      slots,
      gatewayModelIds: new Set(models.map((m) => m.id)),
      t,
      lang,
    });
    const targets: SmartAssignTarget[] = adapterTargets ?? slots.map(s => ({
      key: s.key,
      label: slotLabel(s, c.name),
      // The role's own description (agent file / roster); the decider uses
      // it as context. Never synthesized — role sets are discovered.
      role: s.description,
      current: adapter?.roleTable && s.key !== 'main'
        ? drafts.agentDrafts[s.key]
        : drafts.models[s.key],
    }));
    if (targets.length === 0) return;

    // Permission scoping: the client's traffic will carry its selected API
    // key, so candidates only make sense within that key's model access.
    // No key picked yet = show everything but say so (the setup will
    // demand a key before anything is written).
    let basis = models;
    let scopeHint = t('clients.smartScopeNone');
    const key = followKeyOf(c.name);
    if (key) {
      const view = keyModels[key.id] || (await api.getKeyModels(key.id).catch(() => null));
      if (view) {
        setKeyModels(prev => (prev[key.id] ? prev : { ...prev, [key.id]: view }));
        const allowed = new Set(view.models.filter(m => m.allowed).map(m => m.id));
        basis = models.filter(m => allowed.has(m.id));
        scopeHint = t('clients.smartScopeKey');
      }
    }
    if (basis.length === 0) {
      toast.error(t('clients.smartScopeEmpty'));
      return;
    }
    setSmartFor({
      name: c.name,
      targets,
      basis,
      scopeHint,
    });
  };

  /** Write decider assignments back into the page's DRAFT state (never
   *  config). Role-table clients split their `main` slot pick (modelSel) from
   *  the role rows (agent draft); agent-binding clients write every row to the
   *  agent draft. Values are model refs written verbatim. */
  const applySmartAssignments = (clientName: string, assignments: Record<string, string>) => {
    const adapter = getClientUiAdapter(clientName);
    if (adapter?.roleTable) {
      // Role-table clients: `main` is a slot pick, roles are table rows.
      const { main, ...roles } = assignments;
      if (main) setModelSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), main } }));
      if (Object.keys(roles).length > 0) {
        setBindSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), ...roles } }));
        setLinksOn(prev => ({ ...prev, [clientName]: true }));
      }
      return;
    }
    if (adapter?.agentBindings) {
      setBindSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), ...assignments } }));
      setLinksOn(prev => ({ ...prev, [clientName]: true }));
      return;
    }
    setModelSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), ...assignments } }));
  };

  /** Multi-select toggle → route the next set into the two drafts: virtual
   *  tier ids into the virtual draft (materializing the adapter default only
   *  when the set actually changes — an untouched draft keeps the payload
   *  absent), everything else into the concrete extras draft. */
  const applyModelDraft = (clientName: string, next: string[]) => {
    const virtualNext = next.filter(id => VIRTUAL_MODEL_IDS.includes(id));
    setExtraSel(prev => ({ ...prev, [clientName]: next.filter(id => !VIRTUAL_MODEL_IDS.includes(id)) }));
    setVirtualSel(prev => {
      const effective = prev[clientName] ?? virtualDefaultFor(clientName);
      const changed = virtualNext.length !== effective.length || virtualNext.some(id => !effective.includes(id));
      return changed ? { ...prev, [clientName]: virtualNext } : prev;
    });
  };

  const removeExtraModel = (clientName: string, id: string) => {
    if (VIRTUAL_MODEL_IDS.includes(id)) {
      // Removing a default-present virtual entry materializes the draft
      // (adapter default minus this id); an already-materialized draft just
      // drops the id. Untouched drafts keep the payload absent.
      setVirtualSel(prev => {
        const cur = prev[clientName] ?? virtualDefaultFor(clientName);
        return { ...prev, [clientName]: cur.filter(m => m !== id) };
      });
      return;
    }
    setExtraSel(prev => ({ ...prev, [clientName]: (prev[clientName] || []).filter(m => m !== id) }));
  };

  /** Clear the whole custom model draft in one click — everything the chip
   *  wall shows: concrete picks empty out AND the virtual draft materializes
   *  as an explicitly EMPTY block (undefined would fall back to the adapter
   *  default, so the wall would look untouched and the click a no-op).
   *  Restoring the default block is the Default mode segment, not this. */
  const clearExtraModels = (clientName: string) => {
    setExtraSel(prev => ({ ...prev, [clientName]: [] }));
    setVirtualSel(prev => ({ ...prev, [clientName]: [] }));
  };

  // A tab is a ROUTE now: navigating tabs (including browser Back/Forward)
  // clears the form-validation flag the old in-page tab switch discarded.
  // The drilled-in detail is NOT cleared here — it is a URL segment, and the
  // shell's verdict decides whether it survives a tab change (same roster)
  // or is corrected (other roster). LAYOUT effect so the red box never paints
  // under the new tab even for one frame.
  const prevTab = useRef<ClientsTab>(tab);
  useLayoutEffect(() => {
    if (prevTab.current === tab) return;
    prevTab.current = tab;
    setKeyError({});
  }, [tab]);

  return {
    // shell: card chrome, roster counters, banners, drawer
    clients,
    loading,
    refreshing,
    checkingUpdates,
    handleCheckUpdates,
    loadClients,
    viewMode,
    setViewMode,
    focusedClient,
    openClient,
    closeClient,
    rosterReady,
    detailClient,
    detailOwner,
    actionNotice,
    actionNoticeCopy,
    followSync,
    retryFollowSync,
    advancedPlugin,
    setAdvancedPlugin,
    adapterModal,
    // routed tabs: config / proxy chrome + the manual probe draft
    gwBase,
    fpEnabled,
    fpRunning,
    caTrust,
    caPath,
    manualKey,
    setManualKey,
    manualTest,
    setManualTest,
    // roster + drilled-in detail
    filter,
    setFilter,
    pendingAction,
    keyError,
    clearKeyError,
    keyPickerRefs,
    apiKeys,
    apiKeySel,
    setApiKeySel,
    keyModels,
    models,
    modelSel,
    setModelSel,
    extraSel,
    virtualSel,
    modeSel,
    ctxSel,
    setCtxSel,
    bindSel,
    setBindSel,
    linksOn,
    setLinksOn,
    extrasOpen,
    setExtrasOpen,
    activeProduct,
    setActiveProduct,
    gatewayCfg,
    setGatewayCfg,
    gatewayCfgBusy,
    gatewaySchema,
    gatewaySections,
    gatewayPlugins,
    gatewaySavedNotice,
    setGatewaySavedNotice,
    cardEdits,
    setCardEdits,
    mappingEdits,
    setMappingEdits,
    gatewayClientModels,
    saveGatewayCfg,
    handleToggle,
    handleResetModel,
    handleAutoSetup,
    openSmartAssign,
    applySmartAssignments,
    smartFor,
    setSmartFor,
    followKeyOf,
    followExtrasOf,
    setModelMode,
    applyModelDraft,
    removeExtraModel,
    clearExtraModels,
    slotLabel,
    clientTextOf,
  };
}

/** Everything the shell and the three tab components read off the controller. */
export type ClientsCore = ReturnType<typeof useClientsCore>;
