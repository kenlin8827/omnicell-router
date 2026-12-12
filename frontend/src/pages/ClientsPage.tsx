import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Terminal, Check, X, RefreshCw, Undo2, ArrowUpRight, RotateCcw, ChevronLeft, ChevronRight, Eraser, Sparkles, Wand2, Copy, Activity, Search, AlertTriangle, Rocket, LayoutGrid, List } from 'lucide-react';
import { BrandIcon } from '../components/BrandIcons';
import { Combobox } from '../components/Combobox';
import { SegGroup } from '../components/SegGroup';
import { InfoTip } from '../components/InfoTip';
import { AgentRowsTable } from '../components/AgentRowsTable';
import { SmartAssignDialog, type SmartAssignTarget } from '../components/SmartAssignDialog';
import { PluginConfigDrawer } from '../components/PluginConfigDrawer';
import { api, opencodeApi, type ClientStatus, type ClientArtifact, type ApiKeyItem, type OpenCodeAgentView, type ClientProfileMemoryEntry, type PluginViewInfo, type PluginClientText, type CaTrustResponse, type PluginConfigFieldInfo, type PluginConfigSectionInfo } from '../lib/api';
import { modelRefBadge } from '../lib/modelRefBadge';
import { effortOptionList, EFFORT_LADDER } from '../lib/effort';
import { gatewayBaseUrl } from '../lib/gateway-url';
import { formatMappingSpec, gatewayCardShape, gatewayModeValue, gatewayVocabulary, matchMappingPattern, parseMappingRows, parseGatewayCfg, pickLocaleText, SHARED_GATEWAY_CARD_KEYS, type MappingRow, type GatewayCfgDraft } from '../lib/plugin-config';
import { pluginClientText, pluginWarningText } from '../lib/warnings';
import { sortModelOptions, modelOption } from '../lib/model-options';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { FONT_MONO } from '../lib/fonts';
import { lastActiveParts } from '../lib/format';
import { copyToClipboard } from '../lib/clipboard';
/**
 * Slots to render for a client. An explicit `[]` means the client is
 * slot-less by design (proxy hooks route traffic transparently and keep the
 * client's native models — no model picker).
 */
const clientSlots = (c: ClientStatus | undefined): { key: string; value?: string; default?: string; description?: string; label?: string }[] => c?.modelSlots ?? [];

/** House small-table styles (mirrors the RateLimitPage TH/TD pair). */
const SLOT_TH: React.CSSProperties = {
  padding: '6px 10px',
  textAlign: 'left',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
  borderBottom: '1px solid var(--divider)',
  whiteSpace: 'nowrap',
};
const SLOT_TD: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'middle',
};

/**
 * Clients whose adapter honors `extraModels` (setup writes main + extras as a
 * multi-entry models list into the hook config; getStatus echoes it back).
 * These get the shared model-list editor (none / custom / follow).
 */
const supportsExtraModels = (name: string): boolean =>
  name === 'opencode' || name === 'dsh' || name === 'pi' || name === 'omp' || name === 'grok' || name === 'kimi' || name === 'openclaw' || name === 'workbuddy' || name === 'codex' || name === 'cline' || name === 'hermes';

/**
 * Secondary line of a FAMILY card: the products this machine actually has.
 * A family (JetBrains IDEs, Qoder) has no single config file to name, but it
 * must still carry the roster's shared three-line skeleton — naming the
 * covered products keeps that middle line meaningful instead of leaving a
 * reserved blank gap between the identity and the machine facts.
 */
const familyProductLine = (c: ClientStatus): string =>
  (c.products ?? [])
    .filter(p => p.available !== false)
    .map(p => p.displayName)
    .join(' · ');

/** Core reasonCodes whose copy stays console-owned (shared by every adapter).
 *  Package adapters' codes resolve through the owning plugin's
 *  `clientText.errors[reasonCode]` — the console never string-references a
 *  package client id. */
const CLIENT_REASON_KEY: Record<string, string> = {
  not_active: 'clients.clientErrNotActive',
  takeover_lost: 'clients.clientErrTakeoverLost',
};

type TFn = (key: string, params?: Record<string, string | number>) => string;

/** Localize a client setup/teardown failure: the owning package's declared
 *  error text (`clientText.errors[reasonCode]`) wins — vendor-distinct copy
 *  (e.g. which proxy env var to point at) beats the generic line. A mapped
 *  CORE reasonCode is the fallback for adapters that declare nothing
 *  (workbuddy, future core hooks); anything else falls back to the raw server
 *  message — loud, never swallowed. */
const clientActionErrorText = (
  err: unknown,
  t: TFn,
  errors: Record<string, string | Record<string, string>> | undefined,
  lang: string
): string => {
  const e = err as { reasonCode?: string; params?: Record<string, string>; message?: string };
  const declared = e?.reasonCode
    ? pluginClientText(errors?.[e.reasonCode], lang, e.params)
    : undefined;
  if (declared) return declared;
  const key = e?.reasonCode ? CLIENT_REASON_KEY[e.reasonCode] : undefined;
  if (key) return t(key, e.params ?? {});
  return t('common.failed') + (e?.message ?? String(err));
};

/**
 * Clients whose non-main slots are ROLE rows (pi's subagent roles, omp's
 * modelRoles): main lives in modelSel, roles in the link-table draft
 * (bindSel) — see piLinkPayload/applySmartAssignments.
 */
const isRoleTableClient = (name: string): boolean => name === 'pi' || name === 'omp';

/** Model-chip lists longer than this render truncated behind a "+N more" chip toggle. */
const MODEL_CHIP_LIMIT = 12;

/** The gateway's virtual tier namespace (bare alias + tier aliases), canonical order —
 *  mirrors backend VIRTUAL_AUTO_IDS (cli/types.ts). */
const VIRTUAL_MODEL_IDS = ['auto', 'lite', 'plus', 'pro', 'ultra'];

/** Adapter default virtual block when a custom-mode setup omits `virtualModels`:
 *  opencode/dsh/pi/omp/kimi/workbuddy/openclaw/codex/cline/hermes inject the full
 *  block, grok injects none (its own historical default). Keep in sync with
 *  the adapters. */
const virtualDefaultFor = (clientName: string): string[] =>
  clientName === 'grok' ? [] : [...VIRTUAL_MODEL_IDS];

/** A gateway plugin's model surface lives in its plugin config but is edited
 *  HERE (client card), not on the Plugins page: the model list is part of "how
 *  this client connects", while the plugin page keeps protocol/runtime
 *  settings. The draft shape and its schema-derived vocabulary live in
 *  `lib/plugin-config`: the card speaks each gateway's DECLARED spelling, never
 *  one gateway's. */

/** Same model ids, order-insensitive: the chip wall is an unordered set. */
function sameModelSelection(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/**
 * The `ocr <verb>` launch commands a hook publishes (`ClientHookStatus.launch`).
 * The FIRST verb is the primary start command, the rest are alternates. No
 * table here: a packaged hook's verbs (`cursor`, `qoder-cli`, …) arrive with
 * its status row, exactly like a built-in hook's. Retired spellings are
 * dropped — the chip copies a command that must still run, and a retired word
 * is refused at the CLI.
 */
const launchCommandsOf = (c: ClientStatus): { primary: string; alt?: string } | null => {
  const verbs = (c.launch ?? []).filter((v) => !(c.launchAliases ?? []).includes(v));
  return verbs.length
    ? { primary: `ocr ${verbs[0]}`, ...(verbs[1] ? { alt: `ocr ${verbs[1]}` } : {}) }
    : null;
};

interface GatewayPluginState {
  installed: boolean;
  loaded: boolean;
  disabled: boolean;
  /** Full plugin view for the in-place settings drawer (name/version). */
  view: PluginViewInfo | null;
}

export const ClientsPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [clients, setClients] = useState<ClientStatus[]>([]);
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
  /** Gateway-routable models (virtual + registered) from /v1/models */
  const [models, setModels] = useState<{ id: string; name?: string; tier?: string; kind?: string; members?: number; efforts?: string[] }[]>([]);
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
  /** Per-client context window in tokens (claude compaction envs; default 256K) */
  const [ctxSel, setCtxSel] = useState<Record<string, string>>({});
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
  const [mappingEdits, setMappingEdits] = useState<Record<string, { key: string; rows: MappingRow[] }>>({});
  /** Batch-add draft per plugin: a wildcard over the client's reported ids and
   *  the OCR model every match should map to. */
  const [mappingBatch, setMappingBatch] = useState<Record<string, { pattern: string; target: string }>>({});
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
  /** Per-client extra concrete models (model-list editors: opencode/dsh/pi) */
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
  /** OpenCode agent inventory (lazy: loaded when the opencode detail opens) */
  const [agents, setAgents] = useState<OpenCodeAgentView[] | null>(null);
  /** Inventory fetch failed. `agents` deliberately STAYS null: the setup
   *  payload omits agent bindings whenever the inventory has not loaded, and
   *  an empty-list fallback here would let a plain Apply sweep every binding
   *  off the config. Retry re-triggers the lazy-load effect. */
  const [agentsError, setAgentsError] = useState(false);
  /** Per-client agent/role draft: name → gateway model ref ('' = inherit). */
  const [bindSel, setBindSel] = useState<Record<string, Record<string, string>>>({});
  /** Agent/role link table visibility (opencode, pi). OFF = the form declares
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

  const ctxOptions = [
    { value: '262144', label: `256K ${t('clients.ctxDefault')}` },
    { value: '131072', label: '128K' },
    { value: '200000', label: '200K' },
    { value: '1048576', label: '1M' },
  ];
  /** The single client whose detail card has REPLACED the roster (null = list).
   *  Drill-in by design: rows stay compact and the tall form gets the whole
   *  content area behind a back bar — no inline expansion, no overlay. Every
   *  draft lives in page-level state keyed by client name, so leaving the
   *  detail never loses edits. */
  const [focusedClient, setFocusedClient] = useState<string | null>(null);
  /** Access-mode tabs: 'hook' = setup adapters writing tokens/models into the
   *  client's own config, 'proxy' = ingress-proxy hooks (service env or launcher
   *  scripts), 'manual' = the hookup guide for anything the gateway can't auto-hook. */
  const [activeTab, setActiveTab] = useState<'hook' | 'proxy' | 'manual'>('hook');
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
      // recently active client first, then most recently hooked, then the
      // backend's registry order (Array.sort is stable). Only this load
      // sorts — the 3s status poll never reorders, so cards can't jump
      // mid-edit. lastActiveAt/lastSetupAt are display-only backend ledger
      // fields; a gateway predating them sorts purely by registry order.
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
      // pi/omp role rows live in the same link-table draft shape as opencode's:
      // seeded from the slot echo (bare ref / native pin verbatim).
      setBindSel(prev => {
        const next = { ...prev };
        for (const c of list) {
          if (!isRoleTableClient(c.name) || next[c.name] !== undefined) continue;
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
    api.listGatewayModels().then(setModels).catch(() => {});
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
    if (activeTab !== 'proxy') return;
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
  }, [activeTab]);

  const focusedPluginId = focusedClient ? clients.find((c) => c.name === focusedClient)?.catalogPlugin : undefined;

  // A focused client can vanish from the roster (plugin removed, adapter
  // disabled): fall back to the list instead of trapping the operator in an
  // empty detail area whose back bar no longer mounts.
  useEffect(() => {
    if (focusedClient && clients.length > 0 && !clients.some(c => c.name === focusedClient)) {
      setFocusedClient(null);
    }
  }, [clients, focusedClient]);

  // A gateway client's model surface is plugin config, not the launcher
  // adapter. Load it only when the card is opened AND the plugin is loaded; a
  // missing/disabled plugin has no config endpoint and must not look like an
  // empty catalog.
  useEffect(() => {
    if (!focusedPluginId) return;
    if (gatewayCfg[focusedPluginId] || !gatewayPlugins[focusedPluginId]?.loaded) return;
    let alive = true;
    setGatewayCfgBusy((prev) => ({ ...prev, [focusedPluginId]: true }));
    opencodeApi.getPluginConfig(focusedPluginId)
      .then((cfg) => {
        if (!alive) return;
        const parsed = parseGatewayCfg(cfg.values ?? {}, gatewayVocabulary(cfg.schema ?? []));
        setGatewayCfg((prev) => ({ ...prev, [focusedPluginId]: parsed }));
        setGatewaySchema((prev) => ({ ...prev, [focusedPluginId]: cfg.schema ?? [] }));
        setGatewaySections((prev) => ({ ...prev, [focusedPluginId]: cfg.sections ?? [] }));

      })
      .catch((err) => { if (alive) console.error(`${focusedPluginId} plugin config:`, err); })
      .finally(() => {
        if (alive) setGatewayCfgBusy((prev) => ({ ...prev, [focusedPluginId]: false }));
      });
    return () => { alive = false; };
  }, [focusedPluginId, gatewayCfg, gatewayPlugins, apiKeys]);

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
      const mappingField = (gatewaySchema[pluginId] ?? []).find((field) => field.control === 'mappings');
      const mappingRows = mappingEdits[pluginId];
      const values: Record<string, unknown> = {
        ...Object.fromEntries(Object.entries(draft.values).filter(([key]) => declared.has(key))),
        // `placement: 'card'` fields are edited on this card; carry the overlay
        // through takeover-driven saves exactly like the explicit Save button.
        ...Object.fromEntries(Object.entries(cardEdits[pluginId] ?? {}).filter(([key]) => declared.has(key))),
        ...Object.fromEntries(Object.entries(shared).filter(([key]) => declared.has(key))),
        ...(mappingField && mappingRows
          ? { [mappingField.key]: mappingRows.rows.map(formatMappingSpec).filter(Boolean) }
          : {}),
        ...(draft.keyField ? { [draft.keyField]: picked.id } : {}),
      };
      const res = await opencodeApi.putPluginConfig(pluginId, values);
      setGatewayCfg((prev) => ({ ...prev, [pluginId]: parseGatewayCfg(res.values ?? values, draft) }));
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

  /** The catalog draft no longer matches the values it was parsed from — the
   *  operator changed a mode/chip/default and expects the next takeover to
   *  apply it, exactly like the explicit Save button would. */
  const gatewayDraftDirty = (draft: GatewayCfgDraft | undefined, clientName: string): boolean => {
    if (!draft) return false;
    const base = parseGatewayCfg(draft.values ?? {}, draft);
    const pickedId = apiKeySel[clientName] || '';
    // Card-owned edits must dirty the card too: a takeover without this check
    // would hook the client and leave the operator's card rows unsaved.
    const cardPluginId = clients.find((cl) => cl.name === clientName)?.catalogPlugin ?? '';
    return (
      draft.model !== base.model ||
      draft.forceModel !== base.forceModel ||
      draft.catalogReplace !== base.catalogReplace ||
      draft.catalogPrefix !== base.catalogPrefix ||
      draft.modelListMode !== base.modelListMode ||
      !sameModelSelection(draft.models, base.models) ||
      draft.boundKeyId !== pickedId ||
      Object.keys(cardEdits[cardPluginId] ?? {}).length > 0 ||
      !!mappingEdits[cardPluginId]
    );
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
        if (c.name !== 'opencode' && !isRoleTableClient(c.name)) continue;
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
    // untouched picker must not display 256K while the payload silently
    // carries the remembered window from an earlier setup.
    setCtxSel(prev => {
      const next = { ...prev };
      for (const c of clients) {
        if (next[c.name] !== undefined) continue;
        const cw = mem[c.name]?.contextWindow;
        if (cw) next[c.name] = String(cw);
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
   *  the setup applied: manual role/agent refs (native pins included), pi/omp
   *  main pick, slot drafts, the custom model-list draft, mode, key id and
   *  the link-table toggle. Written into the ACTIVE environment's config.yaml
   *  (book-set scoped — switching envs switches the memory too). memRef keeps
   *  two rapid commits from clobbering each other via a stale snapshot. */
  const rememberDraft = (clientName: string, appliedContextWindow?: number) => {
    const ms = modelSel[clientName] || {};
    const ds = bindSel[clientName] || {};
    const roleRows = isRoleTableClient(clientName) || clientName === 'opencode';
    const entry: ClientProfileMemoryEntry = {
      // The raw manual refs verbatim (native pins included) — the snapshot
      // must reproduce the rows exactly as the form showed them.
      agentModels: roleRows
        ? Object.fromEntries(Object.entries(ds).filter(([, v]) => v && v !== 'auto'))
        : undefined,
      models: clientName === 'opencode'
        ? undefined
        : isRoleTableClient(clientName)
          ? { main: ms.main || 'auto' }
          : ms,
      modelMode: modeSel[clientName] ?? 'default',
      apiKeyId: apiKeySel[clientName] || '',
      // The window this setup actually applied; when the payload omitted it
      // (resync with no prior memory), the previous value stays on file and
      // the memory carries it forward.
      contextWindow: appliedContextWindow ?? (memRef.current || mem || {})[clientName]?.contextWindow,
      linksOn: linksOn[clientName],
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

  /** Lazy-load the OpenCode agent inventory when the opencode detail first opens. */
  const opencodeOpen = focusedClient === 'opencode';
  useEffect(() => {
    if (opencodeOpen && agents === null && !agentsError && linksOn['opencode'] !== false) {
      api.listOpencodeAgents().then(setAgents).catch(() => setAgentsError(true));
    }
  }, [opencodeOpen, agents, agentsError, linksOn]);

  /** Seed opencode's agent-link draft once the inventory loads: each row
   *  mirrors the config's current agent model (router-owned values arrive
   *  stripped to the bare ref; native pins verbatim). One draft per inventory
   *  load — after an apply the cache is dropped (setAgents(null)) and the
   *  draft entry is cleared so the fresh committed truth re-seeds; the guard
   *  keeps in-page edits alive across unrelated clients-load refreshes. */
  useEffect(() => {
    if (agents === null) return;
    setBindSel(prev => {
      if (prev['opencode'] !== undefined) return prev; // in-page edits win until the next apply commit
      const next: Record<string, string> = {};
      for (const a of agents) next[a.name] = a.model || '';
      return { ...prev, opencode: next };
    });
  }, [agents]);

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
    const revealCard = () => setFocusedClient(clientName);
    // Form-validation feedback for the key picker: flag it red, drill into the
    // card, then scroll + focus the field once React has committed the swap.
    const flagKeyError = () => {
      setKeyError((prev) => ({ ...prev, [clientName]: true }));
      setFocusedClient(clientName);
      // Smooth-scroll first, then focus with `preventScroll` — a plain focus()
      // teleports instantly and races the smooth scroll, producing a jump.
      requestAnimationFrame(() => {
        const el = keyPickerRefs.current[clientName];
        el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        el?.focus({ preventScroll: true });
      });
    };
    // A retry starts from a clean slate — the old red box must not survive a
    // fresh attempt that may pass this time.
    clearKeyError(clientName);
    setLoading(true);
    setPendingAction({ client: clientName, action, product, resync: opts.resync });
    // This client's owning package (row `pluginId`) declares the presentation
    // copy: success toast, failure errors, hook hint. Core adapters declare
    // none and keep the console-owned copy.
    const rowPluginId = clients.find(c => c.name === clientName)?.pluginId;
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
        if (gatewayDraftDirty(gatewayCfg[gatewayPluginId], clientName)) {
          if (!(await saveGatewayCfg(gatewayPluginId))) { revealCard(); return; }
        }
      }
      let extras = extraSel[clientName] || [];
      let virtuals: string[] | undefined;
      if (action === 'setup' && supportsExtraModels(clientName)) {
        const mode = modeSel[clientName] ?? 'default';
        if (mode === 'default') {
          // Explicit 'default': no concrete extras; the virtual block stays at the
          // adapter default (full auto* block for the JSON clients, none for grok).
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
          const view = opts.resync || !keyModels[k.id] ? await api.getKeyModels(k.id) : keyModels[k.id];
          // A forced resync must always overwrite the cache: the follow
          // preview chips on the card show the snapshot that was just
          // written, never the stale one the page loaded with.
          setKeyModels(prev => (opts.resync || !prev[k.id] ? { ...prev, [k.id]: view } : prev));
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
      const piPayload = piLinkPayload(clientName);
      const agentPayload = opencodeAgentPayload(clientName);
      // Consent only ever rides the SECOND call: the first one must be able to
      // come back with `ide_running` and let the dialog below ask.
      const acknowledge = opts.acknowledgeRunning === true ? { acknowledgeRunning: true } : {};
      const res = await api.toggleClient(clientName, action, action === 'setup' ? {
        models: piPayload.models,
        ...(resolvedApiKey ? { apiKey: resolvedApiKey } : {}),
        contextWindow: ctxSel[clientName]
          ? Number(ctxSel[clientName])
          : (memRef.current || mem || {})[clientName]?.contextWindow ?? (opts.resync ? undefined : 262144),
        extraModels: extras,
        ...(virtuals !== undefined ? { virtualModels: virtuals } : {}),
        ...(piPayload.agentModels ? { agentModels: piPayload.agentModels } : {}),
        ...agentPayload,
        ...(product ? { product } : {}),
        // Backend stamps the authoritative follow-resync index from these.
        modelMode: modeSel[clientName] ?? 'default',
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
      setActionNotice(okText ?? (res.message || 'Updated'));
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
        // Write-through: the memory mirrors the drafts this setup just
        // applied — the same selections the payload was built from.
        rememberDraft(clientName, Number(ctxSel[clientName]) || undefined);
      }
      // Refresh the agent inventory cache and drop the link draft so the
      // table re-seeds from the committed config (the lazy-load effect
      // refetches; the seed effect re-tags linked rows from the fresh echo).
      if (clientName === 'opencode') setAgents(null);
      if (clientName === 'opencode' || isRoleTableClient(clientName)) {
        setBindSel(prev => {
          const { [clientName]: _dropped, ...rest } = prev;
          return rest;
        });
      }
      await loadClients(true);
      setTimeout(() => setActionNotice(null), 3000);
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
      toast.error(clientActionErrorText(err, t, rowClientText?.errors, lang));
    } finally {
      // EVERY exit clears the busy flag: success, a refusal inside the try, and
      // the consent-cancel path above. Leaving it set disabled the whole card
      // after the first successful action (setup or teardown both ended with
      // grey, unclickable buttons).
      setLoading(false);
      setPendingAction(null);
    }
  };

  /**
   * Agent-binding payload for the opencode setup call. Draft row values:
   *  - '' / 'auto'         → omitted (inherit the default model);
   *  - a gateway-known ref → manual row, sent via `agentModels`;
   *  - anything else       → a native (non-router) pin echoed from the config —
   *                          never re-sent (re-sending would re-route it through
   *                          the gateway).
   * Omitted entirely until the agent inventory has loaded: a stale/absent draft
   * must never touch the agent node.
   */
  const opencodeAgentPayload = (clientName: string): { agentModels?: Record<string, string> } => {
    // agents === null: inventory not loaded — a stale/absent draft must never
    // touch the agent node. Switch OFF: the form declares "not configuring" —
    // the payload is omitted entirely (no sweep; existing overrides survive).
    if (clientName !== 'opencode' || agents === null || linksOn[clientName] === false) return {};
    const known = new Set(models.map(m => m.id));
    const manual: Record<string, string> = {};
    for (const [agent, raw] of Object.entries(bindSel[clientName] || {})) {
      const v = (raw || '').trim();
      if (!v || v === 'auto') continue;
      if (!known.has(v)) continue;
      manual[agent] = v;
    }
    return { agentModels: manual };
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
    const memAgent = m?.agentModels || {};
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
    if (isRoleTableClient(clientName)) {
      // pi/omp role drafts live in bindSel (loadClients seeds them there and
      // the link table renders from it): the committed agentModels restore
      // manual refs, everything else blanks.
      setBindSel(prev => {
        const draft: Record<string, string> = {};
        for (const s of clientSlots(c)) {
          if (s.key === 'main') continue;
          draft[s.key] = memAgent[s.key] || '';
        }
        return { ...prev, [clientName]: draft };
      });
    } else if (clientName === 'opencode') {
      // Remembered agentModels restore manual refs verbatim; agents the user
      // never picked stay unselected (blank — the mirror records what the form
      // showed, it never invents an 'auto' pick).
      setBindSel(prev => {
        const draft: Record<string, string> = {};
        for (const a of agents || []) draft[a.name] = memAgent[a.name] || '';
        return { ...prev, [clientName]: draft };
      });
    }
    setModeSel(prev => ({ ...prev, [clientName]: m?.modelMode || 'default' }));
    setApiKeySel(prev => {
      const next = { ...prev };
      const k = m?.apiKeyId ? apiKeys.find(x => x.id === m.apiKeyId) : undefined;
      next[clientName] = k ? k.id : '';
      return next;
    });
    if (clientName === 'opencode' || isRoleTableClient(clientName)) {
      setLinksOn(prev => ({ ...prev, [clientName]: m?.linksOn ?? Object.keys(memAgent).length > 0 }));
    }
  };

  /** One-click slot fill for claude ("auto setup"): drafts every slot at the
   *  adapter's own role default — main=auto, haiku=lite, sonnet=plus,
   *  opus=pro, fable=ultra — instead of five manual combobox picks. The
   *  defaults ride on the slot records the backend reports (claude.ts
   *  modelSlots), never restated here. Draft-only like handleResetModel: the
   *  committed memory is not consulted and Take Over still commits. */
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
    // hermes' main slot IS its default agent — the agent matrix reads
    // agent-first, so the row is labeled as an agent, not a model tier.
    if (clientName === 'hermes' && s.key === 'main') return t('clients.slotDefaultAgent');
    return slotLabels[s.key] || s.label || (s.key.startsWith('agent.') ? s.key.slice('agent.'.length) : s.key);
  };

  /** One slot's model picker (the hermes table and the generic slot grid
   *  render the same control — only the layout differs). */
  const slotPicker = (c: ClientStatus, s: { key: string }) => (
    <Combobox
      value={modelSel[c.name]?.[s.key] || 'auto'}
      onChange={v =>
        setModelSel(prev => ({
          ...prev,
          [c.name]: { ...(prev[c.name] || {}), [s.key]: v || 'auto' },
        }))
      }
      options={s.key === 'main' ? slotOptions(s) : [
        // Secondary slots default to "not set": the value is only written
        // when the user picks a concrete model.
        { value: 'auto', label: t('clients.slotUnset') },
        ...slotOptions(s).filter(o => o.value !== 'auto'),
      ]}
      panelMinWidth={360}
    />
  );

  const modelOptions = sortModelOptions(models
    .map(m => {
      // Config-bound pickers: the panel reads name-first (id on its second
      // line), but the TRIGGER keeps the id — that string is what the client
      // config file receives, so it must stay readable on the closed control.
      const disp = modelOption(m.id, m.name, { configBound: true });
      return {
        ...disp,
        label: m.id === 'auto' ? t('clients.modelAuto') : disp.label,
        triggerLabel: m.id === 'auto' ? t('clients.modelAuto') : disp.triggerLabel,
        kind: m.kind,
        meta: m.kind === 'combo' && m.members !== undefined
          ? t('models.memberCount', { n: m.members })
          : undefined,
        ...modelRefBadge(m.kind, t),
      };
    }));

  /** Slot options with an echoed-but-unlisted value (e.g. a manual foreign pin
   *  like `anthropic/claude-x`) kept visible at the top — the trigger would
   *  otherwise render empty even though a pin is active. */
  const slotOptions = (s: { key: string; value?: string }) => {
    const v = s.value;
    if (!v || v === 'auto' || modelOptions.some(o => o.value === v)) return modelOptions;
    return [{ value: v, label: v }, ...modelOptions];
  };

  /** pi/omp payload: main stays a plain model pick; the role-link table's
   *  drafts become manual refs (agentModels). Native pins echoed verbatim are
   *  never re-sent. Other clients pass their slot map through unchanged. */
  const piLinkPayload = (clientName: string): { models: Record<string, string>; agentModels?: Record<string, string> } => {
    if (!isRoleTableClient(clientName)) return { models: modelSel[clientName] || {} };
    // Switch OFF = "not configuring roles": main still applies, the role
    // payload is omitted entirely (no sweep; existing overrides survive).
    if (linksOn[clientName] === false) return { models: { main: modelSel[clientName]?.main || 'auto' } };
    const known = new Set(models.map(m => m.id));
    const manual: Record<string, string> = {};
    for (const [role, raw] of Object.entries(bindSel[clientName] || {})) {
      const v = (raw || '').trim();
      if (!v || v === 'auto') continue;
      if (!known.has(v)) continue;
      manual[role] = v;
    }
    return {
      models: { main: modelSel[clientName]?.main || 'auto' },
      agentModels: manual,
    };
  };

  /** Slot/agent rows the smart-assign decider fills — built from the CURRENT
   *  draft state (never the saved config). Assignments are direct gateway
   *  model refs written into the drafts verbatim. */
  const openSmartAssign = async (c: ClientStatus) => {
    let targets: SmartAssignTarget[];
    if (isRoleTableClient(c.name)) {
      targets = clientSlots(c)
        .map(s => ({
          key: s.key,
          label: slotLabel(s, c.name),
          // The role's own description (agent file / roster); the decider uses
          // it as context. Never synthesized — role sets are discovered.
          role: s.description,
          current: s.key === 'main' ? modelSel[c.name]?.main : bindSel[c.name]?.[s.key],
        }));
    } else if (c.name === 'opencode') {
      targets = (agents || []).map(a => ({ key: a.name, label: a.name, role: a.description || a.mode, current: bindSel[c.name]?.[a.name] }));
    } else {
      targets = clientSlots(c).map(s => ({ key: s.key, label: slotLabel(s, c.name), role: s.description, current: modelSel[c.name]?.[s.key] }));
    }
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
   *  config). pi's `main` is a slot pick (modelSel), not a link-table row —
   *  split it off; everything else goes to the link-table draft. Values are
   *  model refs written verbatim. */
  const applySmartAssignments = (clientName: string, assignments: Record<string, string>) => {
    if (isRoleTableClient(clientName)) {
      const { main, ...roles } = assignments;
      if (main) setModelSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), main } }));
      if (Object.keys(roles).length > 0) {
        setBindSel(prev => ({ ...prev, [clientName]: { ...(prev[clientName] || {}), ...roles } }));
        setLinksOn(prev => ({ ...prev, [clientName]: true }));
      }
      return;
    }
    if (clientName === 'opencode') {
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

  const extraOptions = () =>
    // The whole catalog stays listed — multi-select toggles in place (the
    // checkmark marks what is on), so present entries must remain pickable
    // for un-toggling inside the panel. Filter by catalog kind for badges,
    // never by id prefix: registered ids may legally start with "auto".
    // Each pick is written verbatim into the client's model list, so the row
    // is config-bound: id as the trigger/tag text, name on the panel's first
    // line.
    models.map(m => ({ ...modelOption(m.id, m.name, { configBound: true }), ...modelRefBadge(m.kind, t) }));

  /** Clear the whole custom model draft in one click — everything the chip
   *  wall shows: concrete picks empty out AND the virtual draft materializes
   *  as an explicitly EMPTY block (undefined would fall back to the adapter
   *  default, so the wall would look untouched and the click a no-op).
   *  Restoring the default block is the Default mode segment, not this. */
  const clearExtraModels = (clientName: string) => {
    setExtraSel(prev => ({ ...prev, [clientName]: [] }));
    setVirtualSel(prev => ({ ...prev, [clientName]: [] }));
  };

  /** Effective virtual set for display: the explicit draft, else the adapter default. */
  const effectiveVirtualTiers = (clientName: string): string[] =>
    virtualSel[clientName] ?? virtualDefaultFor(clientName);

  /** Chip wall for the model-list editor (follow snapshot / custom picks).
   *  Long lists truncate to the first MODEL_CHIP_LIMIT chips with a "+N more"
   *  toggle — 85 flat chips bury the rest of the card (user escalation). */
  const renderModelChips = (clientName: string, ids: string[], onRemove?: (id: string) => void, trailing?: React.ReactNode, cell?: React.CSSProperties) => {
    const open = !!extrasOpen[clientName];
    const truncated = !open && ids.length > MODEL_CHIP_LIMIT;
    const shown = truncated ? ids.slice(0, MODEL_CHIP_LIMIT) : ids;
    const chipStyle: React.CSSProperties = {
      padding: '3px 10px',
      borderRadius: '999px',
      border: '1px solid var(--card-border)',
      fontSize: 'var(--text-xs)',
      fontFamily: FONT_MONO,
    };
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginBottom: '6px', ...cell }}>
        {shown.map(id => (
          <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', ...chipStyle }}>
            {id}
            {onRemove && (
              <button onClick={() => onRemove(id)} style={{ display: 'inline-flex', cursor: 'pointer', color: 'var(--text-dim)', background: 'none', border: 'none', padding: 0 }}>
                <X size={10} />
              </button>
            )}
          </span>
        ))}
        {truncated && (
          <button
            type="button"
            title={t('clients.modelsShowAll', { n: ids.length })}
            onClick={() => setExtrasOpen(prev => ({ ...prev, [clientName]: true }))}
            style={{ ...chipStyle, display: 'inline-flex', alignItems: 'center', cursor: 'pointer', background: 'var(--chip-bg)', color: 'var(--accent)' }}
          >
            +{ids.length - MODEL_CHIP_LIMIT} {t('clients.modelsMore')}
          </button>
        )}
        {!truncated && ids.length > MODEL_CHIP_LIMIT && (
          <button
            type="button"
            onClick={() => setExtrasOpen(prev => ({ ...prev, [clientName]: false }))}
            style={{ ...chipStyle, display: 'inline-flex', alignItems: 'center', cursor: 'pointer', background: 'transparent', color: 'var(--text-dim)' }}
          >
            {t('clients.modelsCollapse')}
          </button>
        )}
        {trailing}
      </div>
    );
  };

  /** Inline model-catalog editor for a gateway-backed client. The plugin owns
   *  the catalog; this card edits the model-catalog subset of its config
   *  (mode / snapshot / replace / default / force), while the Plugins drawer
   *  holds the protocol/runtime keys. Same contract for every gateway client. */
  const renderGatewayCatalog = (c: ClientStatus) => {
    const pluginId = c.catalogPlugin;
    if (!pluginId) return null;
    const plugin = gatewayPlugins[pluginId];
    const draft = gatewayCfg[pluginId];
    const busy = !!gatewayCfgBusy[pluginId];
    return (
      <div className="client-panel" style={{ fontSize: 'var(--text-xs)' }}>
        <div className="client-panel__title">
          {t('clients.gatewayModels', { client: c.displayName })}
          <InfoTip text={t('clients.gatewayModelsInfo', { client: c.displayName })} />
        </div>
        {plugin && !plugin.loaded ? (
          <div style={{ color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
            {plugin.installed
              ? t(plugin.disabled ? 'clients.gatewayPluginDisabled' : 'clients.gatewayPluginNotLoaded', { client: c.displayName })
              : t('clients.gatewayPluginMissing', { client: c.displayName })}
          </div>
        ) : busy && !draft ? (
          <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>
        ) : draft ? (
          (() => {
            const mode = draft.modelListMode;
            const followKey = apiKeys.find((key) => key.id === (apiKeySel[c.name] || ''));
            const followView = followKey ? keyModels[followKey.id] : undefined;
            // Default = no list set: every shipped gateway then advertises its
            // built-in virtual entries only. The unset spelling is the
            // manifest's own (never inferred here — ADR-0017: it is not
            // contract), so the preview is the built-in block, not the registry.
            const listed = mode === 'default'
              ? VIRTUAL_MODEL_IDS
              : mode === 'custom'
                ? draft.models
                : followView
                  ? followView.models.filter((model) => model.allowed).map((model) => model.id)
                  : draft.models;
            const visible = [...new Set(listed)];
            // Manifest declarations for this plugin: the card renders its own
            // `placement` choices instead of branching on the plugin id.
            const schema = gatewaySchema[pluginId] ?? [];
            const sections = gatewaySections[pluginId] ?? [];
            // The shared blocks are DECLARED vocabulary: a gateway that keeps
            // its model surface elsewhere (a mapping table) declares none of
            // these keys and gets neither the list editor nor the routing row.
            const shape = gatewayCardShape(schema);
            const hideDefaultModel = schema.find((field) => field.key === 'model')?.placement === 'none';
            const defaultOptions = [...new Set([
              draft.model,
              ...visible,
            ].filter(Boolean))];
            const update = (patch: Partial<GatewayCfgDraft>): void => {
              // The notice describes the last COMMITTED save — a new draft edit
              // makes it stale (the next save re-raises it when needed).
              setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
              setGatewayCfg((prev) => (prev[pluginId] ? { ...prev, [pluginId]: { ...prev[pluginId], ...patch } } : prev));
            };
            return (
              /* Form layout: one label column (sized by the widest label, so
                 every label starts on the same rail) and one value column.
                 Everything that is not a label is a VALUE of its row: the mode
                 toggles, the chip wall and the replace toggle belong to the
                 model-list row; the force toggle belongs to the default-model
                 row; the actions close the value column. Baselines align so a
                 label sits on the text line of the control it names. */
              <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: '8px', rowGap: '12px', alignItems: 'baseline' }}>
                <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                  {t('clients.gatewayApiKey')}{' '}
                  <InfoTip text={t('clients.gatewayApiKeyHint')} />
                </span>
                <Combobox
                  style={{ gridColumn: 2, minWidth: 0 }}
                  value={apiKeySel[c.name] || ''}
                  onChange={(v) => {
                    setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
                    setApiKeySel((prev) => ({ ...prev, [c.name]: v }));
                    clearKeyError(c.name);
                  }}
                  options={apiKeys.map((key) => ({
                    value: key.id,
                    label: key.name,
                    meta: key.key.length > 12 ? `${key.key.slice(0, 8)}…${key.key.slice(-4)}` : undefined,
                  }))}
                  placeholder={t('clients.apiKeySelect')}
                  panelMinWidth={320}
                  invalid={!!keyError[c.name]}
                  triggerRef={el => { keyPickerRefs.current[c.name] = el; }}
                />
                {!apiKeySel[c.name] ? (
                  <span style={{ gridColumn: '1 / -1', color: 'var(--accent-amber)', fontSize: 'var(--text-xs)' }}>
                    {t('clients.gatewayKeyRequired')}
                  </span>
                ) : null}

                {shape.modelList && (
                <>
                <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{t('clients.gatewayModelList')}</span>
                <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <SegGroup
                      size="sm"
                      value={mode}
                      onChange={v => update({ modelListMode: v as 'default' | 'custom' | 'follow' })}
                      options={([
                        ['default', 'clients.modelModeDefault'],
                        ['custom', 'clients.modelModeCustom'],
                        ['follow', 'clients.modelModeFollow'],
                      ] as const).map(([value, key]) => ({ value, label: t(key), disabled: busy }))}
                    />
                  </div>

                  {mode === 'follow' && (
                    !followKey ? (
                      <div style={{ color: 'var(--accent-amber)' }}>{t('clients.followNoKey')}</div>
                    ) : !followView ? (
                      <div style={{ color: 'var(--text-dim)' }}>{t('clients.followLoading')}</div>
                    ) : (
                      <>
                        {renderModelChips(c.name, visible, undefined, undefined, { marginBottom: 0 })}
                        <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                          {t('clients.followCount', { n: visible.length })} · {t('clients.gatewayFollowSnapshot')}
                        </div>
                      </>
                    )
                  )}

                  {mode === 'custom' && (
                    <>
                      <Combobox
                        value=""
                        onChange={(id) => {
                          if (id && !draft.models.includes(id)) {
                            update({ models: [...draft.models, id] });
                          }
                        }}
                        options={models
                          .filter((model) => !draft.models.includes(model.id))
                          .map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                        placeholder={t('clients.addModel')}
                        panelMinWidth={320}
                      />
                      {renderModelChips(
                        c.name,
                        draft.models,
                        (id) => update({ models: draft.models.filter((model) => model !== id) }),
                        undefined,
                        { marginBottom: 0 },
                      )}
                    </>
                  )}

                  {mode === 'default' && (
                    <>
                      {renderModelChips(
                        c.name,
                        visible,
                        undefined,
                        <span style={{ color: 'var(--text-dim)' }}>
                          {t(draft.catalogReplace ? 'clients.gatewayReplaceSummary' : 'clients.gatewayAppendSummary', { n: visible.length })}
                        </span>,
                        { marginBottom: 0 },
                      )}
                      <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                        {t('clients.modelModeUnsetHint')}
                      </div>
                    </>
                  )}

                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                    <input
                      type="checkbox"
                      checked={draft.catalogReplace}
                      disabled={busy}
                      onChange={(e) => update({ catalogReplace: e.target.checked })}
                    />
                    {t('clients.gatewayReplace', { client: c.displayName })}
                  </label>
                  {/* Replace mode publishes its own unprefixed list, so the
                      prefix only governs the appended entries (same rule the
                      manifest's visibleWhen encodes). */}
                  {!draft.catalogReplace && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                      <input
                        type="checkbox"
                        checked={draft.catalogPrefix}
                        disabled={busy}
                        onChange={(e) => update({ catalogPrefix: e.target.checked })}
                      />
                      {t('clients.gatewayCatalogPrefix')}
                    </label>
                  )}
                </div>
                </>
                )}

                {/* The gateway routing default (`model` / `forceModel`) is a
                    RELAY concept. A hook whose client always names its model
                    declares that field `placement: 'none'` — the card then
                    skips the row instead of offering dead config. */}
                {shape.routingDefault && !hideDefaultModel && (
                  <>
                    <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{t('clients.gatewayDefaultModel')}</span>
                    <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                      <Combobox
                        style={{ minWidth: 0 }}
                        value={draft.model}
                        onChange={(model) => update({ model })}
                        options={defaultOptions.map((id) => ({ value: id, label: id }))}
                        placeholder={t('clients.gatewayDefaultModel')}
                        panelMinWidth={320}
                      />
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                        <input
                          type="checkbox"
                          checked={draft.forceModel}
                          disabled={busy}
                          onChange={(e) => update({ forceModel: e.target.checked })}
                        />
                        {t('clients.gatewayForceModel')}
                      </label>
                    </div>
                  </>
                )}

                {(() => {
                  // Card-owned fields come from the plugin's OWN declaration:
                  // `placement: 'card'` minus the keys the shared catalog
                  // editor above already renders (core gateway vocabulary).
                  // Titles, hints and defaults are the manifest's locale maps,
                  // so a plugin adds a card row without touching the console.
                  const fields = schema.filter(
                    (field) => field.placement === 'card' && SHARED_GATEWAY_CARD_KEYS[field.key] !== true
                  );
                  if (!fields.length) return null;
                  const edits = cardEdits[pluginId] ?? {};
                  const committed = draft.values ?? {};
                  const valueOf = (field: PluginConfigFieldInfo): string => {
                    if (field.key in edits) return String(edits[field.key]);
                    const raw = committed[field.key];
                    if (typeof raw === 'string') return raw;
                    return typeof field.default === 'string' ? field.default : '';
                  };
                  const setCard = (key: string, value: string): void => {
                    setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
                    setCardEdits((prev) => ({ ...prev, [pluginId]: { ...(prev[pluginId] ?? {}), [key]: value } }));
                  };
                  const listed = [...new Set(visible.map((id) => id.replace(/^ocr\//, '')))];
                  const groups = new Map<string, PluginConfigFieldInfo[]>();
                  for (const field of fields) {
                    const id = field.section ?? '';
                    groups.set(id, [...(groups.get(id) ?? []), field]);
                  }
                  return [...groups].map(([sectionId, sectionFields]) => {
                    const section = sections.find((entry) => entry.id === sectionId);
                    const heading = pickLocaleText(section?.title, lang);
                    const hint = pickLocaleText(section?.desc, lang);
                    return (
                      <React.Fragment key={sectionId || 'card'}>
                        {heading && (
                          <div style={{ gridColumn: '1 / -1', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-dim)' }}>
                            {heading} {hint ? <InfoTip text={hint} /> : null}
                          </div>
                        )}
                        {sectionFields.map((field) => {
                          const label = pickLocaleText(field.title, lang) ?? field.key;
                          const value = valueOf(field);
                          return (
                            <React.Fragment key={field.key}>
                              <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{label}</span>
                          {field.control === 'model' ? (
                            <Combobox
                              style={{ gridColumn: 2, minWidth: 0 }}
                              value={value}
                              clearable
                              disabled={busy}
                              onChange={(v) => setCard(field.key, v ?? '')}
                              options={[...new Set([value, ...listed])].filter(Boolean).map((id) => ({ value: id, label: id }))}
                              placeholder={label}
                            />
                          ) : field.control === 'mappings' ? (
                            <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                              {(() => {
                                // The mapping table: the client's own model id
                                // on the left, the OCR model it should serve on
                                // the right, plus the thinking level that id
                                // means. Rows are DRAFTS (row objects), so a
                                // half-typed row survives the next keystroke.
                                const committedSpecs = Array.isArray(committed[field.key])
                                  ? (committed[field.key] as unknown[]).map(String)
                                  : [];
                                const rows = mappingEdits[pluginId]?.rows ?? parseMappingRows(committedSpecs);
                                // Client ids the hook observed in its own catalog
                                // reads — the picker options AND the pattern source.
                                const catalogIds = [...new Set(c.catalogIds ?? [])];
                                const batch = mappingBatch[pluginId] ?? { pattern: '', target: '' };
                                const setBatch = (next: { pattern: string; target: string }): void =>
                                  setMappingBatch((prev) => ({ ...prev, [pluginId]: next }));
                                const setRows = (next: MappingRow[]): void => {
                                  setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
                                  setMappingEdits((prev) => ({ ...prev, [pluginId]: { key: field.key, rows: next } }));
                                };
                                const patchRow = (index: number, patch: Partial<MappingRow>): void =>
                                  setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
                                // Declared thinking levels of a row's target: a
                                // registered model offers only the ladder it declares
                                // (the pipeline clamps anything else back), narrowed to
                                // the shared six the console can label; a
                                // virtual/combo/variant address declares none, so the
                                // full ladder applies.
                                const levelOptionsFor = (target: string): readonly string[] => {
                                  const declared = models.find((model) => model.id === target)?.efforts ?? [];
                                  const levels = declared.filter((level) => (EFFORT_LADDER as readonly string[]).includes(level));
                                  return levels.length > 0 ? levels : EFFORT_LADDER;
                                };
                                const rowGrid: React.CSSProperties = {
                                  display: 'grid',
                                  gridTemplateColumns: 'minmax(120px, 1fr) minmax(150px, 1.2fr) minmax(96px, 0.7fr) minmax(80px, 1fr) 24px',
                                  gap: '6px',
                                  alignItems: 'center',
                                };
                                return (
                                  <>
                                    <div style={{ ...rowGrid, color: 'var(--text-dim)' }}>
                                      <span>{t('clients.mappingRowClientId')}</span>
                                      <span>{t('clients.mappingRowTarget')}</span>
                                      <span>{t('clients.mappingRowLevel')}</span>
                                      <span>{t('clients.mappingRowLabel')}</span>
                                      <span />
                                    </div>
                                    {rows.map((row, index) => (
                                      <div key={index} style={rowGrid}>
                                        {catalogIds.length > 0 ? (
                                          <Combobox
                                            value={row.clientId}
                                            disabled={busy}
                                            allowCustom
                                            onChange={(v) => patchRow(index, { clientId: v ?? '' })}
                                            // The row's own value stays listed: an id
                                            // the client has not reported (yet) must
                                            // still render, never look cleared.
                                            options={[...new Set([row.clientId, ...catalogIds])].filter(Boolean).map((id) => ({ value: id, label: id }))}
                                            placeholder="gemini-4-argon-high"
                                            panelMinWidth={320}
                                          />
                                        ) : (
                                          <input
                                            className="input"
                                            value={row.clientId}
                                            disabled={busy}
                                            onChange={(e) => patchRow(index, { clientId: e.target.value })}
                                            placeholder="gemini-4-argon-high"
                                            style={{ fontFamily: FONT_MONO }}
                                          />
                                        )}
                                        <Combobox
                                          value={row.target}
                                          disabled={busy}
                                          onChange={(v) => {
                                            const target = v ?? '';
                                            // A level the new target cannot serve would
                                            // be clamped away downstream — clear it rather
                                            // than store a pin that never applies.
                                            patchRow(index, levelOptionsFor(target).includes(row.effort) ? { target } : { target, effort: '' });
                                          }}
                                          options={models.map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                                          placeholder={t('clients.mappingRowTarget')}
                                          panelMinWidth={320}
                                        />
                                        <Combobox
                                          value={row.effort}
                                          disabled={busy}
                                          clearable
                                          onChange={(v) => patchRow(index, { effort: v ?? '' })}
                                          options={effortOptionList(t, levelOptionsFor(row.target)).filter((option) => option.value !== '')}
                                          placeholder={t('clients.mappingRowLevel')}
                                          panelMinWidth={200}
                                        />
                                        <input
                                          className="input"
                                          value={row.label}
                                          disabled={busy}
                                          onChange={(e) => patchRow(index, { label: e.target.value })}
                                          placeholder={row.target ? 'OCR · ' + row.target + (row.effort ? ' · ' + row.effort : '') : t('clients.mappingRowLabel')}
                                        />
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => setRows(rows.filter((_, i) => i !== index))}
                                          title={t('clients.mappingRowRemove')}
                                          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)' }}
                                        >
                                          <X size={12} />
                                        </button>
                                      </div>
                                    ))}
                                    {rows.length === 0 && (
                                      <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('clients.mappingEmpty')}</span>
                                    )}
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        disabled={busy}
                                        onClick={() => setRows([...rows, { clientId: '', target: '', effort: '', label: '' }])}
                                      >
                                        {t('clients.mappingAdd')}
                                      </button>
                                      <span style={{ width: 12 }} />
                                      {catalogIds.length > 0 ? (
                                        // Same control as a row's client-id cell:
                                        // the catalog ids are suggestions, and a
                                        // wildcard pattern is typed straight in.
                                        <Combobox
                                          style={{ width: 150, fontFamily: FONT_MONO }}
                                          value={batch.pattern}
                                          disabled={busy}
                                          allowCustom
                                          onChange={(v) => setBatch({ ...batch, pattern: v ?? '' })}
                                          options={catalogIds.map((id) => ({ value: id, label: id }))}
                                          placeholder={t('clients.mappingPatternPlaceholder')}
                                          panelMinWidth={240}
                                        />
                                      ) : (
                                        <input
                                          className="input"
                                          style={{ width: 150, fontFamily: FONT_MONO }}
                                          value={batch.pattern}
                                          disabled={busy}
                                          onChange={(e) => setBatch({ ...batch, pattern: e.target.value })}
                                          placeholder={t('clients.mappingPatternPlaceholder')}
                                          title={t('clients.mappingPatternHint')}
                                        />
                                      )}
                                      <InfoTip text={t('clients.mappingPatternHint')} />
                                      {catalogIds.length > 0 ? (
                                        <Combobox
                                          style={{ width: 220 }}
                                          value={batch.target}
                                          disabled={busy}
                                          onChange={(v) => setBatch({ ...batch, target: v })}
                                          options={models.map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                                          placeholder={t('clients.mappingRowTarget')}
                                          panelMinWidth={320}
                                        />
                                      ) : null}
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        disabled={busy || catalogIds.length === 0 || !batch.pattern.trim()}
                                        onClick={() => {
                                          if (!batch.target) {
                                            toast.error(t('clients.mappingPatternNeedsTarget'));
                                            return;
                                          }
                                          const matches = matchMappingPattern(batch.pattern, catalogIds).filter(
                                            (id) => !rows.some((row) => row.clientId === id),
                                          );
                                          if (matches.length === 0) {
                                            toast.error(t('clients.mappingPatternNoMatch'));
                                            return;
                                          }
                                          setRows([
                                            ...rows,
                                            ...matches.map((id) => ({ clientId: id, target: batch.target, effort: '', label: '' })),
                                          ]);
                                          setBatch({ pattern: '', target: batch.target });
                                        }}
                                      >
                                        {t('clients.mappingAddByPattern')}
                                      </button>
                                    </div>
                                    {catalogIds.length === 0 ? (
                                      <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                                        {t('clients.mappingCatalogEmpty')}
                                      </span>
                                    ) : null}
                                  </>
                                );
                              })()}
                            </div>
                          ) : (
                            <input
                              className="input"
                              style={{ gridColumn: 2, minWidth: 0 }}
                              value={value}
                              disabled={busy}
                              onChange={(e) => setCard(field.key, e.target.value)}
                              placeholder={label}
                            />
                          )}
                            </React.Fragment>
                          );
                        })}
                      </React.Fragment>
                    );
                  });
                })()}

                <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {/* The clickable actions own one row; the auto-save note is a
                      caption beneath it, not a peer control. Before the launcher
                      exists the card's only primary action is "Generate launcher"
                      at the bottom — setup already commits a dirty catalog draft
                      (see handleToggle), so no second Save button is shown. */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {c.hooked && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={() => void saveGatewayCfg(pluginId)}
                      >
                        {t('pluginPage.configSave')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!plugin?.view}
                      onClick={() => setAdvancedPlugin(plugin?.view ?? null)}
                    >
                      {t('clients.gatewayAdvancedSettings')}
                    </button>
                  </div>
                  {!c.hooked && (
                    <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                      {t('clients.gatewayAutoSaveHint')}
                    </span>
                  )}
                </div>
                {gatewaySavedNotice[pluginId] && (
                  <div style={{ gridColumn: '1 / -1', padding: '8px 10px', borderRadius: '6px', background: 'color-mix(in srgb, var(--accent) 8%, transparent)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: 'var(--text-muted)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)' }}>
                    {t('clients.gatewayCatalogRestartNotice', { client: c.displayName })}
                  </div>
                )}
              </div>
            );
          })()
        ) : (
          <Link className="btn btn-sm" to={plugin?.installed ? `/plugins/installed?plugin=${pluginId}` : '/plugins/installed'}>
            {plugin?.installed ? t('clients.gatewayConfigureModels') : t('clients.gatewayInstallPlugin')}
          </Link>
        )}
      </div>
    );
  };

  // Owned files are listed the same way on every card (Cursor's launcher-only
  // card and the config-path card alike): one renderer keeps the icon, spacing
  // and wrap behavior in a single place.
  const renderArtifact = (a: ClientArtifact) => (
    <div key={a.path} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', wordBreak: 'break-all', marginTop: '3px' }}>
      {a.exists ? <Check size={12} color="var(--accent-emerald)" style={{ flexShrink: 0 }} /> : <X size={12} color="var(--text-dim)" style={{ flexShrink: 0 }} />}
      <span>{a.path}</span>
    </div>
  );

  /**
   * The launch-command block for a READY launcher client: the `ocr` verb is
   * the actionable next step, so it gets a copyable command row (not buried
   * in hint prose). Hidden until hooked — before that the card's single
   * primary action is generating the launcher, and the command would only
   * invite a run that silently passes through un-proxied.
   */
  const renderLaunchCommands = (c: ClientStatus) => {
    if (!c.hooked || c.hookKind !== 'launcher') return null;
    const cmds = launchCommandsOf(c);
    if (!cmds) return null;
    const copy = (text: string) =>
      copyToClipboard(text).then((ok) =>
        ok ? toast.success(t('clients.manualCopied')) : toast.error(t('common.failed')),
      );
    // One grid for BOTH rows; the pill column is `minmax(0, max-content)` —
    // sized by the widest command, both pills stretch to the same width, and
    // each pill carries its copy icon at its right edge. A command is a short
    // token, not a form field: hugging the content keeps the button beside
    // the text it copies instead of stranded at the card's far end.
    const row = (label: string, cmd: string) => (
      <div key={cmd} style={{ display: 'contents' }}>
        <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', whiteSpace: 'nowrap' }}>{label}</span>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', minWidth: 0, background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '6px', padding: '4px 6px 4px 10px' }}>
          <code style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', color: 'var(--text-main)' }}>
            {cmd}
          </code>
          <button
            type="button"
            className="btn btn-sm"
            style={{ flexShrink: 0 }}
            title={t('clients.manualCopied')}
            onClick={() => void copy(cmd)}
          >
            <Copy size={11} />
          </button>
        </div>
      </div>
    );
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-semibold)' }}>
          {t('clients.launchCmdLabel')}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'max-content minmax(0, max-content)', columnGap: '10px', rowGap: '8px', alignItems: 'center' }}>
          {row(t('clients.launchCmdDesktop'), cmds.primary)}
          {cmds.alt ? row(t('clients.launchCmdAlt'), cmds.alt) : null}
        </div>
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('clients.launchCmdQuit', { client: c.displayName })}
        </div>
      </div>
    );
  };

  /** Roster badges, rendered identically on the tile, the list row and the
   *  detail bar — ONE vocabulary for "what state is this client in". */
  const renderHookBadge = (c: ClientStatus) =>
    c.hooked ? (
      <span className="badge badge-success">
        {t(c.hookKind === 'launcher' ? 'clients.launcherHookedBadge' : 'overview.hooked')}
      </span>
    ) : (
      <span className="badge client-idle">
        {t(c.hookKind === 'launcher' ? 'clients.launcherNotHookedBadge' : 'overview.notHooked')}
      </span>
    );

  /** Installed CLI version — a fact chip with THREE honest outcomes: the
   *  version, "not installed" (the probe found no such command), or "version
   *  unknown" (the command is there but told us nothing). Only the middle one
   *  may tell an operator to install something. */
  const renderVersionBadge = (c: ClientStatus) => {
    const v = c.version;
    if (!v) return null;
    if (v.state === 'missing') {
      return (
        <span className="badge client-version" data-tone="missing" title={t('clients.versionMissingTip')}>
          {t('clients.versionMissing')}
        </span>
      );
    }
    if (v.state === 'unknown' || !v.current) {
      return (
        <span className="badge client-version" data-tone="unknown" title={t('clients.versionUnknownTip')}>
          {t('clients.versionUnknown')}
        </span>
      );
    }
    return (
      <span
        className="badge client-version"
        data-warn={v.meetsMin ? 'false' : 'true'}
        title={v.meetsMin ? t('clients.versionOk') : t('clients.versionBelow', { min: v.min || '?' })}
      >
        v{v.current}
      </span>
    );
  };

  /** Newest published version, when the hook declares a release channel and the
   *  check found something newer than this machine. Display-only: the link
   *  opens the vendor's own page, OCR never installs or upgrades anything.
   *  The chip carries the VERSION only — it always sits right after the
   *  installed one, so "v2.1.325 ↗ 2.1.337" already says everything a
   *  "new version available" label would repeat. */
  const renderUpdateBadge = (c: ClientStatus) => {
    const u = c.update;
    if (!u?.available || !u.latest) return null;
    return (
      <a
        className="badge client-update"
        href={u.url}
        target="_blank"
        rel="noreferrer noopener"
        title={t('clients.updateAvailableTip', { latest: u.latest, current: c.version?.current ?? '?' })}
        onClick={e => e.stopPropagation()}
      >
        <ArrowUpRight size={11} />
        {u.latest}
      </a>
    );
  };

  /** Family cards: how many SUPPORTED products this machine actually has — the
   *  tab strip also lists the absent ones, disabled, so counting the whole
   *  roster would overstate it. */
  const renderProductCountBadge = (c: ClientStatus) => {
    if (!c.products) return null;
    const installed = c.products.filter(p => p.available !== false).length;
    if (installed <= 1) return null;
    const label = pluginClientText(clientTextOf(c)?.family?.product_count, lang, { n: installed });
    return label ? <span className="badge client-idle">{label}</span> : null;
  };

  /** Last inference traffic fingerprinted to this client (backend activity
   *  ledger). The roster is ORDERED by it, so the stamp is what explains the
   *  order; a client with no traffic this boot shows none. */
  const renderLastActive = (c: ClientStatus) => {
    const at = c.lastActiveAt;
    const parts = at ? lastActiveParts(at) : null;
    if (!at || !parts) return null;
    return (
      <span className="client-stamp" title={`${t('sessions.thActive')} · ${new Date(at).toLocaleString()}`}>
        <Activity size={11} />
        {parts.date ? `${parts.date} ${parts.time}` : parts.time}
      </span>
    );
  };

  /** Follow-mode model-list sync state as a ROSTER pill + an InfoTip carrying
   *  the full cause. The advisory STRIP that used to sit under the card was
   *  the roster's only failure signal AND it made that card taller than its
   *  neighbours, which the card grid stretches into a whole row — so the state
   *  moves into the fact line (visible, aligned) and only the long reason is
   *  progressive-disclosure. `pending` is informational, `failed` is not: it
   *  needs the operator to rebind, so it keeps a coloured pill of its own. */
  const renderFollowSyncBadge = (c: ClientStatus) => {
    const issue = c.followCatalogIssue;
    const failed = issue?.status === 'failed';
    const pending = !failed && (c.followCatalogPending || issue?.status === 'pending');
    if (!failed && !pending) return null;
    const reason = issue?.reason;
    const detail = failed
      ? reason === 'api_key_unusable'
        ? t('clients.followSyncCardKeyUnusable')
        : t('clients.followSyncCardFailed', { reason: reason || '' })
      : t('clients.followSyncCardPending');
    return (
      <>
        <span className="badge client-sync" data-tone={failed ? 'failed' : 'pending'}>
          <AlertTriangle size={10} />
          {t(failed ? 'clients.followSyncChipFailed' : 'clients.followSyncChipPending')}
        </span>
        <InfoTip variant={failed ? 'danger' : 'warning'} text={detail} />
      </>
    );
  };

  /** Is THIS button the one running? Matched on client + action + product,
   *  with `resync` separating the plain setup from its row's re-hook. */
  const isActionPending = (clientName: string, action: 'setup' | 'teardown', product?: string, resync?: boolean) =>
    pendingAction !== null &&
    pendingAction.client === clientName &&
    pendingAction.action === action &&
    pendingAction.product === product &&
    !!pendingAction.resync === !!resync;
  const spinIcon = <RefreshCw size={12} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />;

  /** Primary takeover/teardown button; `stretched` fills the form's action row. */
  const renderActionButtons = (c: ClientStatus, stretched: boolean) => {
    // A proxy client's launcher only exists to feed its gateway plugin.
    // Hooking without a loaded plugin would proxy every request transparently
    // while the UI claims OCR is active — block the setup, never the teardown.
    const pluginId = c.catalogPlugin;
    const gatewayPlugin = pluginId ? gatewayPlugins[pluginId] : undefined;
    const pluginBlocked = !!pluginId && gatewayPlugin !== undefined && !gatewayPlugin.loaded;
    // A launcher hook only publishes a start script — no client state is taken
    // over until `ocr <client>` launches it. Its buttons say "generate/delete
    // launcher" instead of "take over/tear down (restore original)", which
    // would imply a persistent modification that never happened.
    const isLauncher = c.hookKind === 'launcher';
    return c.hooked ? (
      <>
        <button
          className="btn btn-danger btn-sm"
          style={stretched ? { flex: 1 } : undefined}
          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'teardown'); }}
          disabled={loading}
        >
          {isActionPending(c.name, 'teardown') ? spinIcon : <Undo2 size={12} />}
          <span>{t(isLauncher ? 'clients.launcherTeardownBtn' : 'clients.teardownBtn')}</span>
        </button>
        {/* Re-hook (the former extraModels-only "resync models" action,
            generalized): re-run setup on an ALREADY hooked client with the
            CURRENTLY SELECTED key — the setup payload resolves its plaintext
            and resync:true re-snapshots that key's model list (follow mode)
            and re-resolves alias metadata from the gateway, while keeping the
            remembered context-window hint instead of stamping the 262144
            default over it. Setup is idempotent (the adapters' `_ocr_previous_*`
            guards make the second pass a pure overwrite). This is also the act
            that refreshes the activity ledger's lastSetupAt, so a re-hooked
            client floats up in the dynamic roster order. */}
        <button
          className="btn btn-sm"
          disabled={loading || pluginBlocked}
          title={
            c.followCatalogIssue?.status === 'failed'
              ? t('clients.followSyncFailedBadge')
              : c.followCatalogPending || c.followCatalogIssue?.status === 'pending'
                ? t('clients.followSyncPendingBadge')
                : pluginBlocked
                  ? t('clients.gatewayPluginRequired', { client: c.displayName })
                  : t(isLauncher ? 'clients.launcherRehookBtn' : 'clients.rehookTitle')
          }
          aria-label={t(isLauncher ? 'clients.launcherRehookBtn' : 'clients.rehookBtn')}
          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'setup', undefined, { resync: true }); }}
          style={
            c.followCatalogIssue?.status === 'failed'
              ? { borderColor: 'var(--accent-rose)', color: 'var(--accent-rose)' }
              : c.followCatalogPending || c.followCatalogIssue?.status === 'pending'
                ? { borderColor: 'var(--accent-amber)', color: 'var(--accent-amber)' }
                : undefined
          }
        >
          <RefreshCw size={12} style={isActionPending(c.name, 'setup', undefined, true) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
          <span>{t(isLauncher ? 'clients.launcherRehookBtn' : 'clients.rehookBtn')}</span>
        </button>
      </>
    ) : (
      <button
        className="btn btn-primary btn-sm"
        style={stretched ? { flex: 1 } : undefined}
        onClick={e => { e.stopPropagation(); handleToggle(c.name, 'setup'); }}
        disabled={loading || pluginBlocked}
        title={pluginBlocked ? t('clients.gatewayPluginRequired', { client: c.displayName }) : undefined}
      >
        {/* Same primary style as the takeover setup, but the icon names the
            lighter semantics: a launcher only generates a start script, it
            does not take the client's config over. */}
        {isActionPending(c.name, 'setup') ? spinIcon : isLauncher ? <Rocket size={12} /> : <ArrowUpRight size={12} />}
        <span>{t(isLauncher ? 'clients.launcherSetupBtn' : 'clients.setupBtn')}</span>
      </button>
    );
  };


  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', height: '100%', minHeight: 0 }}>
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div className="card-header">
          <div className="card-title">
            <Terminal size={18} color="var(--accent)" />
            <span>{t('clients.title')}</span>
            {/* Hooked/total over the roster the active access-mode tab shows
                (hook + proxy); manual hookup has no roster and shows none. */}
            {activeTab !== 'manual' && (() => {
              const roster = clients.filter(c => activeTab === 'proxy' ? c.hookKind !== 'config' : c.hookKind === 'config');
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
            {/* Roster layout toggle: the manual tab has no roster, and the
                drilled-in detail owns the whole area, so neither offers it. */}
            {!focusedClient && activeTab !== 'manual' && (
              <SegGroup
                value={viewMode}
                onChange={v => setViewMode(v as 'list' | 'card')}
                size="md"
                options={[
                  { value: 'card', icon: <LayoutGrid size={14} aria-hidden />, label: t('clients.viewCard'), title: t('clients.viewCard') },
                  { value: 'list', icon: <List size={14} aria-hidden />, label: t('clients.viewList'), title: t('clients.viewList') },
                ]}
              />
            )}
            <button className="btn btn-sm" onClick={handleCheckUpdates} disabled={loading || refreshing || checkingUpdates} title={t('clients.checkUpdatesTip')}>
              <ArrowUpRight size={12} style={checkingUpdates ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              <span>{t(checkingUpdates ? 'clients.checkingUpdates' : 'clients.checkUpdates')}</span>
            </button>
            <button className="btn btn-sm" onClick={() => loadClients(true)} disabled={loading || refreshing}>
              <RefreshCw size={12} style={refreshing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              <span>{t('clients.refresh')}</span>
            </button>
          </div>
        </div>

        {actionNotice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-emerald) 30%, transparent)', color: 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            <Check size={16} />
            <span>{actionNotice}</span>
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
            <AlertTriangle size={16} />
            <span style={{ flex: 1, minWidth: 0 }}>
              {followSync.failed.length > 0 && followSync.pending.length > 0
                ? t('clients.followSyncBannerMixed', { pending: followSync.pending.length, failed: followSync.failed.length })
                : followSync.failed.length > 0
                  ? t('clients.followSyncBannerFailed', { n: followSync.failed.length })
                  : t('clients.followSyncPending', { n: followSync.pending.length })}
            </span>
            <button className="btn btn-sm" onClick={() => retryFollowSync()} disabled={loading}>
              <RefreshCw size={12} />
              <span>{t('clients.followSyncNow')}</span>
            </button>
          </div>
        )}

        {!focusedClient && activeTab === 'hook' && (
          <p style={{ fontSize: 'var(--text-md)', color: 'var(--text-muted)', lineHeight: 'var(--leading-normal)', marginBottom: '12px' }}>
            {t('clients.desc', { base: `${gwBase}/v1` })}
          </p>
        )}

        {/* Access-mode tabs — three ways in: written config (token hook),
            transparent MITM proxy, or a manual baseURL+key hookup. Hidden once
            drilled into a client: switching rosters would orphan the detail. */}
        {!focusedClient && (
        <div style={{ marginBottom: '16px' }}>
          <SegGroup
            size="lg"
            value={activeTab}
            onChange={v => { setKeyError({}); setActiveTab(v as typeof activeTab); }}
            options={[
              { value: 'hook', label: t('clients.tabHook') },
              { value: 'proxy', label: t('clients.tabProxy') },
              { value: 'manual', label: t('clients.tabManual') },
            ]}
          />
        </div>
        )}
        {/* Proxy-tab prerequisite: every proxy hook needs the inbound forward
            proxy (service env or launcher) — without it the takeover is dead
            on arrival, so say so BEFORE the setup button. */}
        {!focusedClient && activeTab === 'proxy' && (fpEnabled === false || fpRunning === false || caTrust?.trusted === false) && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-amber) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-amber) 35%, transparent)', color: 'var(--accent-amber)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <X size={14} />
            <span style={{ flex: 1 }}>
              {t(
                fpEnabled === false
                  ? 'clients.fpPrereqOff'
                  : fpRunning === false
                    ? 'clients.fpPrereqDown'
                    : 'clients.warnCaNotTrusted',
                { path: caPath || '<appData>/ingress-proxy/ca.pem' },
              )}
            </span>
            <Link
              to={fpEnabled === false || fpRunning === false ? '/proxy/ingress' : '/proxy/ingress?view=wizard'}
              style={{ color: 'var(--accent)', textDecoration: 'none', flexShrink: 0 }}
            >
              {t(fpEnabled === false || fpRunning === false ? 'nav.proxyAccess' : 'ingressProxy.helpTitle')} →
            </Link>
          </div>
        )}


        {/* Roster filter (config + proxy tabs): name / adapter id / config
            path substring. The manual tab has no roster, so it shows none. */}
        {!focusedClient && activeTab !== 'manual' && (
          <div style={{ position: 'relative', marginBottom: '12px' }}>
            <Search size={13} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
            <input
              value={filter}
              onChange={e => setFilter(e.target.value)}
              placeholder={t('clients.filterPh')}
              style={{ width: '100%', boxSizing: 'border-box', padding: '7px 10px 7px 30px', borderRadius: '8px', border: '1px solid var(--card-border)', background: 'var(--well-bg)', color: 'var(--text-main)', fontSize: 'var(--text-md)' }}
            />
          </div>
        )}
        {/* Roster: one compact row (or tile) per client — identity + status.
            It carries NO actions: setup, teardown, re-hook and launcher copies
            all live in the detail, so a misclick on a row can never act on a
            client. Clicking a row DRILLS IN — the list is replaced by that
            client's detail card with a back bar; nothing expands inline. The
            roster's own refresh feedback lives HERE, over the list: a first
            load (no data yet) shows a centered placeholder; a re-load keeps the
            cards visible under a translucent spinner veil instead of hiding
            them. */}
        <div className="client-roster" style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {refreshing && activeTab !== 'manual' && clients.length > 0 && (
            <div style={{ position: 'absolute', inset: 0, zIndex: 5, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'color-mix(in srgb, var(--bg-main) 60%, transparent)', borderRadius: '10px', pointerEvents: 'none' }}>
              <RefreshCw size={18} style={{ animation: 'ocr-spin 0.8s linear infinite', color: 'var(--text-dim)' }} />
            </div>
          )}
          <div style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            // Card view tiles share row heights; the drilled-in detail always
            // gets the full column, so focus forces the list container back.
            ...(viewMode === 'card' && !focusedClient && activeTab !== 'manual'
              ? {
                  display: 'grid',
                  // At most THREE columns: a tile is a two-line identity block,
                  // so an uncapped `minmax(300px, 1fr)` packed four of them
                  // into a wide roster and each one became a 4:1 strip with
                  // most of its width empty beside a short name. The track
                  // floor rises with the column count so the third column
                  // appears only when 340 px each actually fits (`min(100%, …)`
                  // keeps a narrow roster from overflowing instead of stacking).
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, max(340px, calc((100% - 28px) / 3))), 1fr))',
                  // Without an explicit max-content row the tracks get squeezed
                  // into the scroll container's height and clip every tile.
                  gridAutoRows: 'max-content',
                  alignContent: 'start',
                  gap: '14px',
                  alignItems: 'stretch',
                  // The scrollport clips at its own edge, so a hover shadow on
                  // the first or last row would be cut in half. A couple of
                  // pixels of vertical room keeps every edge whole; horizontal
                  // padding stays 0 so the grid keeps the page's left edge.
                  padding: '2px 0 10px',
                }
              : { display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'stretch' }),
          }}>
          {activeTab !== 'manual' && refreshing && clients.length === 0 && (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
              <RefreshCw size={16} style={{ animation: 'ocr-spin 0.8s linear infinite', verticalAlign: '-3px', marginRight: 8 }} />
              {t('common.loading')}
            </div>
          )}
          {clients.filter(c => {
            // Drilled in: the roster is replaced by exactly that client's card.
            if (focusedClient) return c.name === focusedClient;
            const inRoster = activeTab === 'proxy'
              ? c.hookKind !== 'config'
              : activeTab === 'hook' && c.hookKind === 'config';
            return inRoster
              && (!filter || [c.displayName, c.name, c.configPath].some(v => (v || '').toLowerCase().includes(filter.toLowerCase())));
          }).map(c => {
            const open = focusedClient === c.name;
            const asTile = viewMode === 'card' && activeTab !== 'manual' && !open;
            // The TILE's second line: the products a family covers, and nothing
            // else — a tile has no room for a machine path, so a single client
            // gets no second line at all (the detail card names the config file
            // in full). The LIST row is the dense, table-like view and keeps the
            // path in its middle column; see the row's cell below.
            const familyLine = c.products?.length ? familyProductLine(c) : '';
            // The row drills INTO the client: the roster is replaced by the
            // detail card, so nothing expands in place.
            const openDetail = () => setFocusedClient(c.name);
            // Leaving the detail also dismisses the form's validation flag —
            // the red box belongs to the form, not to the compact row.
            const closeDetail = () => {
              setFocusedClient(null);
              clearKeyError(c.name);
            };
            return (
              <div
                key={c.name}
                className={`client-card${asTile ? ' client-card--tile' : open ? '' : ' client-card--row'}`}
                style={{
                  // The drilled card's sticky bars need the roster's scroll
                  // container as their scrolling ancestor — clipping it would
                  // trap them inside a non-scrolling card.
                  overflow: open ? 'visible' : 'hidden',
                  flexShrink: 0,
                  ...(open
                    // The detail card fills the roster area: its content column
                    // grows so the action bar lands on the card's bottom edge
                    // even when the form is short.
                    ? { display: 'flex', flexDirection: 'column', flexGrow: 1 }
                    : {}),
                  // A tile needs its wrapper to carry the column so the row
                  // height comes from CONTENT; a percentage height on the tile
                  // itself would be a cyclic percentage here and collapse it.
                  ...(asTile ? { display: 'flex', flexDirection: 'column' } : {}),
                }}
              >
                {!open && (asTile ? (
                // Card tile: identity block (plate, name, takeover state, and —
                // for a family — the products it covers) plus ONE line of
                // machine facts under it. No actions — the whole tile is one
                // drill-in target, exactly like a row.
                <div
                  className="client-tile"
                  role="button"
                  tabIndex={0}
                  onClick={openDetail}
                  onKeyDown={e => {
                    // The fact line can hold a focusable InfoTip; its own key
                    // handling must not also drill into the card.
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openDetail();
                    }
                  }}
                >
                  <span className="client-plate">
                    <BrandIcon name={c.icon ?? c.name} size={28} />
                  </span>
                  <div className="client-tile__body">
                    <div className="client-tile__title">
                      <span className="client-name" title={c.shortName ?? c.displayName}>
                        {c.shortName ?? c.displayName}
                      </span>
                      {renderHookBadge(c)}
                    </div>
                    {familyLine && (
                      // A family card names the products it covers. A tile has no
                      // room for a machine path, so a single client renders NO
                      // second line — not an invisible reservation that read as a
                      // hole between the name and the fact line.
                      <span className="client-path" title={familyLine}>
                        {familyLine}
                      </span>
                    )}
                    {(c.version || c.update?.available || c.lastActiveAt || c.followCatalogIssue || c.followCatalogPending || (c.products?.filter(p => p.available !== false).length ?? 0) > 1) && (
                      <div className="client-meta">
                        {renderFollowSyncBadge(c)}
                        {renderVersionBadge(c)}
                        {renderUpdateBadge(c)}
                        {renderProductCountBadge(c)}
                        {renderLastActive(c)}
                      </div>
                    )}
                  </div>
                  {/* The chevron is the CARD's drill-in affordance, not the
                      title's: as a sibling it can sit on the title's line
                      beside the takeover pill without taking any of the
                      name's width, so the right corner reads as one cluster
                      (state, then drill-in). */}
                  <ChevronRight size={15} className="client-chev" />
                </div>
                ) : (
                <div
                  className="client-row"
                  role="button"
                  tabIndex={0}
                  onClick={openDetail}
                  onKeyDown={e => {
                    // The fact line can hold a focusable InfoTip; its own key
                    // handling must not also drill into the card.
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openDetail();
                    }
                  }}
                >
                  <span className="client-plate client-plate--sm">
                    <BrandIcon name={c.icon ?? c.name} size={17} />
                  </span>
                  <span className="client-name" title={c.shortName ?? c.displayName}>
                    {c.shortName ?? c.displayName}
                  </span>
                  {/* The row's middle column: a family's covered products, or
                      a single client's config file. The LIST is the dense,
                      table-like view, so the column earns its width here — the
                      tile stays lean, and the detail card names the path in
                      full either way. */}
                  <span
                    className={`client-row__path${c.products?.length ? ' client-row__path--family' : ''}`}
                    title={familyLine || c.configPath}
                  >
                    {familyLine || c.configPath}
                  </span>
                  {/* Facts read left to right, ending on the STATE: the row's
                      facts cluster is right-aligned (the path column absorbs
                      the width), so the last item is the one whose right edge
                      is identical on every row. That makes the takeover pill
                      the roster's one steady column, exactly where the card
                      tile puts it — identity on the left, verdict on the
                      right, drill-in after it. Ordered before it: the sync
                      alert (an exception worth seeing first), the family
                      count, then the machine facts (version, newer release,
                      last traffic) in the order they answer "what is on this
                      machine". */}
                  <span className="client-row__facts">
                    {renderFollowSyncBadge(c)}
                    {renderProductCountBadge(c)}
                    {renderVersionBadge(c)}
                    {renderUpdateBadge(c)}
                    {renderLastActive(c)}
                    {renderHookBadge(c)}
                  </span>
                  <ChevronRight size={15} className="client-chev" />
                </div>
                ))}

                {/* The sync state lives in the card's fact line as a pill +
                    InfoTip (renderFollowSyncBadge) — no block-level strip, so
                    every card keeps the same height. */}

                {/* Drill-in detail: the roster is REPLACED by this card. The
                    IIFE keeps the JSX in place so drafts, refs and validation
                    state mount in exactly ONE spot. */}
                {open && (() => {
                  // Pinned to the card's bottom edge: teardown/rehook are the
                  // card's primary and destructive actions, and a form long
                  // enough to scroll must never park them out of sight.
                  const actions = (
                <div style={{ display: 'flex', gap: '8px' }}>
                  {/* Family cards act per PRODUCT (nested panels) — a family-wide
                      setup/teardown button would claim a state that does not exist. */}
                  {!c.products?.length && renderActionButtons(c, true)}
                  {clientSlots(c).length > 0 && (
                    <button className="btn btn-sm" onClick={() => handleResetModel(c.name)} disabled={loading} title={t('clients.reset')}>
                      <RotateCcw size={12} />
                      <span>{t('clients.reset')}</span>
                    </button>
                  )}
                </div>
                  );
                  return (
                    <>
                      {/* Back bar: the only way out of the drill-in. Sticky so
                          it stays reachable however long the form scrolls. */}
                      <div className="client-detail__bar">
                        <button className="btn btn-sm" onClick={closeDetail} style={{ flexShrink: 0 }}>
                          <ChevronLeft size={13} />
                          <span>{t('clients.backToList')}</span>
                        </button>
                        <span className="client-plate client-plate--sm">
                          <BrandIcon name={c.icon ?? c.name} size={17} />
                        </span>
                        <span className="client-name" style={{ flexShrink: 0 }}>
                          {c.shortName ?? c.displayName}
                        </span>
                        {renderHookBadge(c)}
                        {renderVersionBadge(c)}
                        {renderUpdateBadge(c)}
                        {c.configPath && (
                          <span title={c.configPath} style={{ flex: 1, minWidth: 0, textAlign: 'right', fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {c.configPath}
                          </span>
                        )}
                        {renderLastActive(c)}
                      </div>
                  <div className="client-detail__body">
                    {/* The gateway's model surface describes the WHOLE client, so
                        it leads the detail body — above the product rows that
                        only its members carry. */}
                    {renderGatewayCatalog(c)}

                    {/* Family products: a HORIZONTAL tab strip over the WHOLE
                        roster — present products first (their canonical order),
                        absent ones appended disabled, so the family's coverage
                        stays visible instead of shrinking to what happens to be
                        installed. Each present product keeps its own install,
                        artifacts, trust state and action together — an IDE's
                        config root with its JBR truststore, a Qoder edition's
                        launcher pair with its own data home. Only the selected
                        product's detail body mounts — one clear focus instead
                        of a tall wall of open panels. Status deliberately lives
                        in the detail, not as a dot on the tab: an unlabelled
                        7px dot needs a hover to decode and reads as noise,
                        while the detail states it in plain text. */}
                    {!!c.products?.length && (() => {
                      const chosenId = activeProduct[c.name];
                      const selectable = c.products.filter(p => p.available !== false);
                      const selected = selectable.find(p => p.id === chosenId) ?? selectable[0];
                      const notInstalled = pluginClientText(clientTextOf(c)?.family?.not_installed, lang);
                      const tabStyle = (active: boolean, unavailable: boolean): React.CSSProperties => ({
                        display: 'inline-flex', alignItems: 'center', gap: 7,
                        padding: '6px 11px', borderRadius: 8,
                        border: '1px solid ' + (active ? 'var(--accent)' : 'var(--card-border)'),
                        background: active ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : 'var(--btn-bg)',
                        color: active ? 'var(--accent)' : 'var(--text-main)',
                        fontSize: 'var(--text-xs)', fontWeight: active ? 'var(--font-semibold)' : 'var(--font-medium)',
                        cursor: unavailable ? 'default' : 'pointer',
                        opacity: unavailable ? 0.45 : 1,
                        whiteSpace: 'nowrap', userSelect: 'none',
                      });
                      const panels = (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                          {/* Tab strip — names only; hook/CA state is stated in the
                              detail body. `role=tablist` keeps it keyboard
                              discoverable; clicking a tab never bubbles to the card. */}
                          <div role="tablist" aria-label={pluginClientText(clientTextOf(c)?.family?.product_count, lang, { n: c.products.length }) ?? String(c.products.length)} style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                            {c.products.map(p => {
                              // An absent product is listed for coverage only:
                              // disabling the tab (not hiding it) is what keeps
                              // the roster honest without advertising an action.
                              const unavailable = p.available === false;
                              return (
                                <button
                                  key={p.id}
                                  type="button"
                                  role="tab"
                                  aria-selected={p.id === selected?.id}
                                  aria-disabled={unavailable || undefined}
                                  disabled={unavailable}
                                  title={unavailable ? notInstalled : undefined}
                                  onClick={e => {
                                    e.stopPropagation();
                                    if (unavailable) return;
                                    setActiveProduct(prev => ({ ...prev, [c.name]: p.id }));
                                  }}
                                  style={tabStyle(p.id === selected?.id, unavailable)}
                                >
                                  <BrandIcon name={p.icon ?? p.id} size={14} />
                                  <span>{p.displayName}</span>
                                </button>
                              );
                            })}
                          </div>
                          {/* Detail panel for the selected IDE only. Nothing to
                              show when the machine has none of them — the tabs
                              above already say which ones exist. */}
                          {selected && (
                          <div role="tabpanel" className="client-panel">
                            {(() => {
                              const p = selected;
                              return (
                                <>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-bold)' }}>
                                      <BrandIcon name={p.icon ?? p.id} size={16} />
                                      {p.displayName}
                                    </span>
                                    {/* Long build numbers (Android Studio's AI-xxx…)
                                        belong in the detail header, never on the
                                        tab — one of them blew a tab to ~300px. */}
                                    {p.version && (
                                      <span
                                        title={p.version}
                                        style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                      >
                                        {p.version}
                                      </span>
                                    )}
                                    <span style={{ flex: 1 }} />
                                    {/* Vocabulary follows the CARD's hookKind, same as the
                                        collapsed badge: a launcher product reports launcher
                                        state ("ready"), never takeover state. */}
                                    {p.hooked ? (
                                      <span className="badge badge-success">{t(c.hookKind === 'launcher' ? 'clients.launcherHookedBadge' : 'overview.hooked')}</span>
                                    ) : (
                                      <span className="badge client-idle">{t(c.hookKind === 'launcher' ? 'clients.launcherNotHookedBadge' : 'overview.notHooked')}</span>
                                    )}
                                  </div>
                                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
                                    {t(c.hookKind === 'launcher' ? 'clients.launcherPaths' : 'clients.configPath')}
                                    {/* The artifacts list already starts with the
                                        settings file / primary launcher; the raw path is
                                        the fallback for a product nothing ran yet. */}
                                    {p.artifacts.length ? p.artifacts.map(renderArtifact) : (
                                      <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', wordBreak: 'break-all', marginTop: '3px' }}>
                                        {p.configPath}
                                      </div>
                                    )}
                                  </div>
                                  <div className="client-facts">
                                    <span className="client-fact">
                                      {p.exists ? <Check size={12} color="var(--accent-emerald)" /> : <X size={12} color="var(--text-dim)" />}
                                      <span>{t('clients.fileExists')} {p.exists ? t('clients.yes') : t('clients.no')}</span>
                                    </span>
                                    <span className="client-fact" style={{ flexWrap: 'wrap' }}>
                                      {p.caTrusted === true ? <Check size={12} color="var(--accent-emerald)" /> : <X size={12} color={p.caTrusted === false && p.hooked ? 'var(--accent-rose)' : 'var(--text-dim)'} />}
                                      {/* Trust is per product install (a JetBrains IDE
                                          reads its own JBR cacerts, Qoder its Electron/Node
                                          stack), so an UNHOOKED product legitimately
                                          lacks the material — setup checks/imports it. A
                                          hooked product's absence is fixed by re-running
                                          setup for THAT product (idempotent). */}
                                      {!p.hooked && p.caTrusted !== true ? (
                                        pluginClientText(clientTextOf(c)?.family?.ca, lang) && pluginClientText(clientTextOf(c)?.family?.ca_not_hooked, lang) ? (
                                          <span>{pluginClientText(clientTextOf(c)?.family?.ca, lang)} {pluginClientText(clientTextOf(c)?.family?.ca_not_hooked, lang)}</span>
                                        ) : null
                                      ) : p.caTrusted === false ? (
                                        <>
                                          {pluginClientText(clientTextOf(c)?.family?.ca, lang) && pluginClientText(clientTextOf(c)?.family?.ca_absent, lang) && (
                                            <span style={{ color: 'var(--accent-rose)' }}>
                                              {pluginClientText(clientTextOf(c)?.family?.ca, lang)} {pluginClientText(clientTextOf(c)?.family?.ca_absent, lang)}
                                            </span>
                                          )}
                                          {pluginClientText(clientTextOf(c)?.family?.ca_reimport, lang) && (
                                            <button
                                              className="btn btn-sm"
                                              style={{ gap: '5px' }}
                                              disabled={loading}
                                              onClick={e => { e.stopPropagation(); void handleToggle(c.name, 'setup', p.id); }}
                                            >
                                              <RefreshCw size={11} style={isActionPending(c.name, 'setup', p.id) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                                              <span>{pluginClientText(clientTextOf(c)?.family?.ca_reimport, lang)}</span>
                                            </button>
                                          )}
                                        </>
                                      ) : (
                                        pluginClientText(clientTextOf(c)?.family?.ca, lang) && (
                                          <span>
                                            {pluginClientText(clientTextOf(c)?.family?.ca, lang)}{' '}
                                            {p.caTrusted === true
                                              ? pluginClientText(clientTextOf(c)?.family?.ca_imported, lang)
                                              : pluginClientText(clientTextOf(c)?.family?.ca_unknown, lang)}
                                          </span>
                                        )
                                      )}
                                    </span>
                                    {/* Launcher products never provision an ACP agent, so
                                        an "agent: none" row would be noise there. */}
                                    {(c.hookKind !== 'launcher' || p.agent) && (
                                      <span className="client-fact">
                                        {p.agent ? <Check size={12} color="var(--accent-emerald)" /> : <X size={12} color="var(--text-dim)" />}
                                        <span>{p.agent ? `${p.agent.name} ${p.agent.version}` : t('clients.none')}</span>
                                      </span>
                                    )}
                                  </div>
                                  {/* Backup is reversible state, not a metric: only its
                                      ABSENCE under a live takeover is actionable — teardown
                                      could no longer restore the operator's own file.
                                      Config-rewrite hooks only; launcher hooks never write
                                      a backup, so the row would be a false alarm there. */}
                                  {c.hookKind === 'config' && p.hooked && !p.backupExists && (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                                      <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                                      <span>{t('clients.backupMissingWarn')}</span>
                                    </div>
                                  )}
                                  <div style={{ display: 'flex', gap: '8px' }}>
                                    <button
                                      className={p.hooked ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm'}
                                      style={{ flex: 1 }}
                                      onClick={e => { e.stopPropagation(); handleToggle(c.name, p.hooked ? 'teardown' : 'setup', p.id); }}
                                      disabled={loading}
                                    >
                                      {isActionPending(c.name, p.hooked ? 'teardown' : 'setup', p.id)
                                        ? spinIcon
                                        : p.hooked ? <Undo2 size={12} /> : <ArrowUpRight size={12} />}
                                      <span>{t(p.hooked
                                        ? (c.hookKind === 'launcher' ? 'clients.launcherTeardownBtn' : 'clients.teardownBtn')
                                        : (c.hookKind === 'launcher' ? 'clients.launcherSetupBtn' : 'clients.setupBtn'))}</span>
                                    </button>
                                    {/* Same re-hook as the plain hooked card, scoped to
                                        this product: re-run its setup with the CURRENTLY
                                        SELECTED key (resync keeps the context-window hint
                                        and re-snapshots the key's model list). */}
                                    {p.hooked && (() => {
                                      const gatewayPlugin = c.catalogPlugin ? gatewayPlugins[c.catalogPlugin] : undefined;
                                      const pluginBlocked = !!c.catalogPlugin && gatewayPlugin !== undefined && !gatewayPlugin.loaded;
                                      const rehookLabel = t(c.hookKind === 'launcher' ? 'clients.launcherRehookBtn' : 'clients.rehookBtn');
                                      return (
                                        <button
                                          className="btn btn-sm"
                                          disabled={loading || pluginBlocked}
                                          title={pluginBlocked ? t('clients.gatewayPluginRequired', { client: c.displayName }) : t('clients.rehookTitle')}
                                          aria-label={rehookLabel}
                                          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'setup', p.id, { resync: true }); }}
                                        >
                                          <RefreshCw size={12} style={isActionPending(c.name, 'setup', p.id, true) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                                          <span>{rehookLabel}</span>
                                        </button>
                                      );
                                    })()}
                                  </div>
                                </>
                              );
                            })()}
                          </div>
                          )}
                        </div>
                      );
                      return panels;
                    })()}
                    {c.products?.length ? null : c.hookKind === 'launcher' ? (
                      // Launcher hooks own scripts, not a config file: every
                      // launcher setup writes is listed with its own existence
                      // mark (the CLI launcher only exists while the vendor CLI
                      // is installed). A family card omits this list — every
                      // product panel already enumerates its own scripts, so
                      // the card-level copy would repeat each path once more.
                      <div className="client-panel">
                        <div className="client-panel__title">{t('clients.launcherPaths')}</div>
                        {[{ path: c.configPath, exists: c.exists }, ...(c.artifacts ?? [])].map(renderArtifact)}
                      </div>
                    ) : (
                      <>
                        <div className="client-panel">
                          <div className="client-panel__title">{t('clients.configPath')}</div>
                          <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                            {c.configPath}
                          </div>
                          {c.artifacts?.map(renderArtifact)}
                          <div className="client-facts">
                            <span className="client-fact">
                              {c.exists ? <Check size={12} color="var(--accent-emerald)" /> : <X size={12} color="var(--text-dim)" />}
                              <span>{t('clients.fileExists')} {c.exists ? t('clients.yes') : t('clients.no')}</span>
                            </span>
                          </div>
                          {/* Same rule as the product rows: no backup metric, only the
                              anomaly that makes teardown unrecoverable. Config-rewrite
                              hooks only — launcher/service-env hooks never write a backup. */}
                          {c.hookKind === 'config' && c.hooked && !c.backupExists && (
                            <div className="client-fact" style={{ color: 'var(--accent-amber)' }}>
                              <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                              <span>{t('clients.backupMissingWarn')}</span>
                            </div>
                          )}
                        </div>
                        {c.name === 'workbuddy' && (
                          <div className="client-note">{t('clients.workbuddyHint')}</div>
                        )}
                        {c.name === 'codex' && (
                          <div className="client-note">{t('clients.codexHint')}</div>
                        )}
                      </>
                    )}

                    {(c.hookKind !== 'config') && renderLaunchCommands(c)}

                    {(c.hookKind !== 'config') && (
                      <div className="client-note">
                        {/* Per-client hint from the owning package's
                            `clientText.hint`; core adapters keep the generic
                            console copy (`clients.caHint`). */}
                        {pluginClientText(clientTextOf(c)?.hint, lang, { caPath: caPath || '<appData>/ingress-proxy/ca.pem' }) ?? t('clients.caHint', { caPath: caPath || '<appData>/ingress-proxy/ca.pem' })}
                      </div>
                    )}

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                {(c.hookKind === 'config') && (
                  <div style={{ gridColumn: '1 / -1' }}>
                    <div className="client-label">{t('clients.apiKey')}</div>
                    <Combobox
                      value={apiKeySel[c.name] || ''}
                      onChange={v => {
                        setApiKeySel(prev => ({ ...prev, [c.name]: v }));
                        clearKeyError(c.name);
                      }}
                      options={apiKeys.map(k => ({ value: k.id, label: k.name, meta: k.key.length > 12 ? `${k.key.slice(0, 8)}…${k.key.slice(-4)}` : undefined }))}
                      placeholder={t('clients.apiKeySelect')}
                      invalid={!!keyError[c.name]}
                      triggerRef={el => { keyPickerRefs.current[c.name] = el; }}
                    />
                    {!!keyError[c.name] && (
                      <div style={{ marginTop: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
                        {t('clients.apiKeyRequired')}
                      </div>
                    )}
                  </div>
                )}
                      {c.name === 'claude' && (
                  <div>
                    <div className="client-label">{t('clients.contextWindow')}</div>
                    <Combobox
                      value={ctxSel[c.name] || '262144'}
                      onChange={v => setCtxSel(prev => ({ ...prev, [c.name]: v }))}
                      options={ctxOptions}
                    />
                  </div>
                )}
                {supportsExtraModels(c.name) && (() => {
                        const mode = modeSel[c.name] ?? 'default';
                        const follow = mode === 'follow';
                        const fk = follow ? followKeyOf(c.name) : undefined;
                        const followLoaded = !!fk && !!keyModels[fk.id];
                        const followList = fk && followLoaded ? followExtrasOf(fk) : [];
                        return (
                        <div style={{ gridColumn: '1 / -1' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
                            <div className="client-label" style={{ marginBottom: 0 }}>{t('clients.models')} <InfoTip text={t('clients.modelsInfo')} /></div>
                            <SegGroup
                              size="sm"
                              value={mode}
                              onChange={v => setModelMode(c.name, v as 'default' | 'custom' | 'follow')}
                              options={([
                                ['default', 'clients.modelModeDefault'],
                                ['custom', 'clients.modelModeCustom'],
                                ['follow', 'clients.modelModeFollow'],
                              ] as const).map(([value, key]) => ({ value, label: t(key), disabled: loading }))}
                            />
                          </div>
                          {follow ? (
                            <>
                              {!fk && (
                                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('clients.followNoKey')}</div>
                              )}
                              {!!fk && !followLoaded && (
                                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('clients.followLoading')}</div>
                              )}
                              {followLoaded && (
                                <>
                                  {renderModelChips(c.name, followList)}
                                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                                    {t('clients.followCount', { n: followList.length })} · {t('clients.followSnapshot')}
                                  </div>
                                </>
                              )}
                            </>
                          ) : mode === 'default' ? (
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('clients.modelModeDefaultBlockHint')}</div>
                          ) : (
                            <>
                              {(() => {
                                // One wall, two sources: the virtual tier entries
                                // (adapter default block until edited) lead, concrete
                                // picks follow — mirroring the switcher's own order.
                                const merged = [...effectiveVirtualTiers(c.name), ...(extraSel[c.name] || [])];
                                if (merged.length === 0) return null;
                                return renderModelChips(
                                  c.name,
                                  merged,
                                  id => removeExtraModel(c.name, id),
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    style={{ fontSize: 'var(--text-xs)' }}
                                    onClick={() => clearExtraModels(c.name)}
                                    disabled={loading}
                                    title={t('clients.modelsClearHint')}
                                  >
                                    <Eraser size={11} />
                                    <span>{t('clients.modelsClear')}</span>
                                  </button>
                                );
                              })()}
                              <Combobox
                                multiple
                                value={[...effectiveVirtualTiers(c.name), ...(extraSel[c.name] || [])]}
                                onChange={next => applyModelDraft(c.name, next)}
                                options={extraOptions()}
                                placeholder={t('clients.addModel')}
                                panelMinWidth={360}
                              />
                            </>
                          )}
                          {isRoleTableClient(c.name) && (
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '8px' }}>
                              {t(c.name === 'pi' ? 'clients.piMetaHint' : 'clients.ompMetaHint')}
                            </div>
                          )}
                        </div>
                        );
                      })()}
                {(c.name === 'claude' || c.name === 'hermes') && clientSlots(c).length > 0 && (
                  <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div className="client-label" style={{ marginBottom: 0 }}>
                      {c.name === 'hermes' ? t('clients.agentMatrixTitle') : t('clients.slotsTitle')}
                      <InfoTip text={c.name === 'hermes' ? t('clients.agentMatrixTip') : t('clients.autoSetupTip')} />
                    </div>
                    <span style={{ flex: 1 }} />
                    {c.name === 'claude' && (
                      <button className="btn btn-sm" onClick={() => handleAutoSetup(c.name)} disabled={loading}>
                        <Wand2 size={12} />
                        <span>{t('clients.autoSetup')}</span>
                      </button>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => openSmartAssign(c)} disabled={loading} title={t('clients.smartBtn')}>
                      <Sparkles size={12} />
                      <span>{t('clients.smartBtn')}</span>
                    </button>
                  </div>
                )}
                {c.name === 'hermes' && clientSlots(c).length > 0 ? (
                  // The agent matrix IS a table: one row per agent, the model
                  // picker in the second column.
                  <div style={{ gridColumn: '1 / -1' }}>
                    <table style={{ width: '100%', maxWidth: 640, borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                      <colgroup>
                        <col style={{ width: 160 }} />
                        <col style={{ width: 200 }} />
                        <col />
                      </colgroup>
                      <thead>
                        <tr>
                          <th style={SLOT_TH}>{t('clients.slotColAgent')}</th>
                          <th style={SLOT_TH}>{t('clients.slotColModel')}</th>
                          <th style={SLOT_TH}>{t('clients.slotColDesc')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {clientSlots(c).map(s => (
                          <tr key={s.key}>
                            <td style={SLOT_TD}>
                              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={slotLabel(s, c.name)}>
                                {slotLabel(s, c.name)}
                              </div>
                              {/* Identity line: the directory name is the payload
                               *  key (`agent.<dir>` — what setup writes), shown
                               *  under the display name and omitted when it merely
                               *  repeats it (ASCII profiles decode to themselves). */}
                              {s.key.startsWith('agent.') &&
                                s.key.slice('agent.'.length).toLowerCase() !== slotLabel(s, c.name).toLowerCase() && (
                                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>
                                    {s.key.slice('agent.'.length)}
                                  </div>
                                )}
                            </td>
                            <td style={SLOT_TD}>{slotPicker(c, s)}</td>
                            <td style={{ ...SLOT_TD, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                              {s.key === 'delegation' ? t('clients.slotDelegationTip') : s.description}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : clientSlots(c).filter(s => !isRoleTableClient(c.name) || s.key === 'main').map(s => (
                  <div key={s.key}>
                    <div className="client-label">
                      {slotLabel(s, c.name)}
                    </div>
                    {slotPicker(c, s)}
                  </div>
                ))}
                    </div>

                {isRoleTableClient(c.name) && (
                  <div style={{ gridColumn: '1 / -1' }}>
                    <AgentRowsTable
                      rows={clientSlots(c).filter(s => s.key !== 'main').map(s => ({ name: s.key, current: s.value }))}
                      emptyText={t('clients.rowsEmpty')}
                      headerAction={
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ flexShrink: 0, fontSize: 'var(--text-xs)' }}
                          onClick={() => openSmartAssign(c)}
                          disabled={loading}
                          title={t('clients.smartBtn')}
                        >
                          <Sparkles size={11} />
                          <span>{t('clients.smartBtn')}</span>
                        </button>
                      }
                      gatewayOptions={modelOptions}
                      drafts={bindSel[c.name] || {}}
                      onDraft={(name, v) => setBindSel(prev => ({ ...prev, [c.name]: { ...(prev[c.name] || {}), [name]: v } }))}
                      onClear={() => setBindSel(prev => ({ ...prev, [c.name]: {} }))}
                      hint={t(c.name === 'pi' ? 'clients.rowsHintPi' : 'clients.rowsHintOmp')}
                      label={t('clients.rowsLabel')}
                      on={linksOn[c.name]}
                      // Toggle is draft-only — the setup commit persists linksOn.
                      onToggle={v => setLinksOn(prev => ({ ...prev, [c.name]: v }))}
                      linkedCount={Object.values(bindSel[c.name] || {}).filter(Boolean).length}
                    />
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '8px' }}>
                      {t(c.name === 'pi' ? 'clients.piMetaHint' : 'clients.ompMetaHint')}
                    </div>
                  </div>
                )}


                {c.name === 'opencode' && (
                  <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
                    <AgentRowsTable
                      rows={(agents || []).map(a => ({ name: a.name, mode: a.mode, current: a.model || a.effective }))}
                      loading={agents === null}
                      error={agentsError}
                      onRetry={() => setAgentsError(false)}
                      emptyText={t('clients.rowsEmpty')}
                      headerAction={
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ flexShrink: 0, fontSize: 'var(--text-xs)' }}
                          onClick={() => openSmartAssign(c)}
                          disabled={loading}
                          title={t('clients.smartBtn')}
                        >
                          <Sparkles size={11} />
                          <span>{t('clients.smartBtn')}</span>
                        </button>
                      }
                      gatewayOptions={modelOptions}
                      drafts={bindSel[c.name] || {}}
                      onDraft={(name, v) => setBindSel(prev => ({ ...prev, [c.name]: { ...(prev[c.name] || {}), [name]: v } }))}
                      onClear={() => setBindSel(prev => ({ ...prev, [c.name]: {} }))}
                      hint={t('clients.rowsHint')}
                      label={t('clients.rowsLabel')}
                      on={linksOn[c.name]}
                      // Toggle is draft-only — the setup commit persists linksOn.
                      onToggle={v => setLinksOn(prev => ({ ...prev, [c.name]: v }))}
                      linkedCount={Object.values(bindSel[c.name] || {}).filter(Boolean).length}
                      showSort
                    />
                  </div>
                )}

                  </div>
                      <div className="client-detail__actions">
                        {actions}
                      </div>
                    </>
                  );
                })()}
              </div>
            );
          })}

          {smartFor && (
            <SmartAssignDialog
              clientName={smartFor.name}
              targets={smartFor.targets}
              models={smartFor.basis}
              scopeHint={smartFor.scopeHint}
              onClose={() => setSmartFor(null)}
              onApply={a => applySmartAssignments(smartFor.name, a)}
            />
          )}

          {/* Manual hookup guide: any client speaking the OpenAI or Anthropic wire
              protocol. Documentation + a live connectivity probe — no backend
              adapter, no status, no setup buttons. */}
          {activeTab === 'manual' && (
          <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '14px', background: 'var(--bg-elev)', border: '1px solid var(--card-border)', borderRadius: '10px', flexShrink: 0 }}>
            <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-relaxed)' }}>
              {t('clients.otherIntro')}
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)' }}>
              <div>{t('clients.otherStep1')}</div>
              <div>{t('clients.otherStep2')}</div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '12px' }}>
              {([
                { proto: t('clients.otherProtoOpenai'), base: `${gwBase}/v1`, endpoints: 'POST /v1/chat/completions · /v1/responses · /v1/models', auth: t('clients.otherOpenaiAuth') },
                { proto: t('clients.otherProtoAnthropic'), base: gwBase, endpoints: 'POST /v1/messages', auth: t('clients.otherAnthropicAuth') },
              ] as const).map(x => (
                <div key={x.proto} style={{ background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '8px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{x.proto}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <code style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', color: 'var(--text-main)', wordBreak: 'break-all', flex: 1 }}>
                      {x.base}
                    </code>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ flexShrink: 0 }}
                      title={t('clients.manualCopied')}
                      onClick={() => {
                        void copyToClipboard(x.base).then((ok) =>
                          ok ? toast.success(t('clients.manualCopied')) : toast.error(t('common.failed')),
                        );
                      }}
                    >
                      <Copy size={11} />
                    </button>
                  </div>
                  <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {x.endpoints}
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{x.auth}</div>
                </div>
              ))}
            </div>

            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)' }}>
                {t('clients.otherStep3')}
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={manualKey}
                  onChange={e => setManualKey(e.target.value)}
                  placeholder={t('clients.manualKeyPh')}
                  style={{ flex: '1 1 220px', minWidth: 0, padding: '6px 10px', borderRadius: '8px', border: '1px solid var(--card-border)', background: 'var(--well-bg)', color: 'var(--text-main)', fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
                />
                <button
                  className="btn btn-primary btn-sm"
                  disabled={manualTest?.state === 'running'}
                  onClick={async () => {
                    setManualTest({ state: 'running' });
                    try {
                      const res = await fetch(`${gwBase}/v1/models`, {
                        headers: manualKey
                          ? { Authorization: `Bearer ${manualKey}`, 'x-api-key': manualKey, 'anthropic-version': '2023-06-01' }
                          : {},
                      });
                      if (!res.ok) throw new Error(`HTTP ${res.status}`);
                      const body = await res.json();
                      const n = Array.isArray(body?.data) ? body.data.length : 0;
                      setManualTest({ state: 'ok', detail: String(n) });
                    } catch (err) {
                      setManualTest({ state: 'fail', detail: err instanceof Error ? err.message : String(err) });
                    }
                  }}
                >
                  <Activity size={12} />
                  <span>{t('clients.manualTest')}</span>
                </button>
              </div>
              {manualTest?.state === 'ok' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--accent-emerald)' }}>
                  <Check size={14} />
                  <span>{t('clients.manualTestOk', { n: manualTest.detail || '0' })}</span>
                </div>
              )}
              {manualTest?.state === 'fail' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--accent-amber)' }}>
                  <X size={14} />
                  <span>{t('clients.manualTestFail', { detail: manualTest.detail || '' })}</span>
                </div>
              )}
            </div>

            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-relaxed)' }}>
              {t('clients.otherMore')}{' '}
              <Link to="/api-keys" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
                {t('nav.apiKeys')} →
              </Link>
            </div>
          </div>
          )}
        </div>
        </div>
      </div>
      {advancedPlugin ? (
        <PluginConfigDrawer
          plugin={advancedPlugin}
          cardClientName={clients.find((c) => c.catalogPlugin === advancedPlugin.id)?.displayName}
          onClose={() => setAdvancedPlugin(null)}
          showClientsGuide={false}
        />
      ) : null}
    </div>
  );
};
