import React from 'react';
import {
  Check,
  X,
  RefreshCw,
  Undo2,
  ArrowUpRight,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Eraser,
  Sparkles,
  Wand2,
  Search,
  AlertTriangle,
  Rocket,
} from 'lucide-react';
import { BrandIcon } from '../../components/BrandIcons';
import { Combobox } from '../../components/Combobox';
import { SegGroup } from '../../components/SegGroup';
import { InfoTip } from '../../components/InfoTip';
import { SmartAssignDialog } from '../../components/SmartAssignDialog';
import {
  ClientArtifactRow,
  ClientLaunchCommands,
  ClientHookBadge,
  ClientVersionBadge,
  ClientUpdateBadge,
  ClientProductCountBadge,
  ClientLastActive,
  ClientFollowSyncBadge,
  ClientModelChips,
} from '../../components/clients/ClientBadges';
import { GatewayCatalogSection } from '../../components/clients/GatewayCatalogSection';
import { getClientUiAdapter, supportsExtraModels, virtualDefaultFor } from '../../components/clients/adapters';
import { clientSlots, familyProductLine } from '../../components/clients/helpers';
import type { ClientStatus, ClientArtifact } from '../../lib/api';
import { pluginClientText } from '../../lib/warnings';
import { buildModelOptions } from '../../lib/gateway-models';
import { useI18n } from '../../i18n/I18nContext';
import { FONT_MONO } from '../../lib/fonts';
import { DEFAULT_CLIENT_CONTEXT_WINDOW, VIRTUAL_CONTEXT_WINDOWS } from '../../lib/defaults';
import type { ClientsCore } from './useClientsCore';
import { clientMatchesFilter } from './shared';
import { ICON_SIZE } from '../../lib/icon-size';

/** Human-readable token count for the client context-window picker. */
function formatContextWindow(tokens: number): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${tokens / 1_000}K`;
}

/**
 * ClientsRoster — the access-mode roster shared by the config and proxy tabs:
 * the search filter, the compact rows/tiles and the drilled-in detail card
 * (gateway plugin config editor, model/slot drafts, per-product actions).
 * Which access mode is on screen only decides the roster filter
 * (`hookKind === 'config'` vs everything else) — the drafts and handlers all
 * live in `useClientsCore`, so switching tabs never drops them.
 */
export const ClientsRoster: React.FC<{ core: ClientsCore; mode: 'config' | 'proxy' }> = ({ core, mode }) => {
  const { t, lang } = useI18n();
  const {
    clients,
    focusedClient,
    openClient,
    closeClient,
    filter,
    setFilter,
    viewMode,
    refreshing,
    loading,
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
    caPath,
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
    setAdvancedPlugin,
    followKeyOf,
    followExtrasOf,
    setModelMode,
    applyModelDraft,
    removeExtraModel,
    clearExtraModels,
    slotLabel,
    clientTextOf,
  } = core;

  const ctxOptions = [
    {
      value: String(DEFAULT_CLIENT_CONTEXT_WINDOW),
      label: `${formatContextWindow(DEFAULT_CLIENT_CONTEXT_WINDOW)} ${t('clients.ctxDefault')}`,
    },
    { value: String(VIRTUAL_CONTEXT_WINDOWS.lite), label: formatContextWindow(VIRTUAL_CONTEXT_WINDOWS.lite) },
    { value: String(VIRTUAL_CONTEXT_WINDOWS.ultra), label: formatContextWindow(VIRTUAL_CONTEXT_WINDOWS.ultra) },
  ];
  /** Keep an older explicit window visible instead of rendering a blank
   *  Combobox for a value outside the current preset ladder. */
  const ctxOptionsFor = (value: string) => {
    if (ctxOptions.some((option) => option.value === value)) return ctxOptions;
    const tokens = Number(value);
    return [
      ...ctxOptions,
      { value, label: Number.isFinite(tokens) && tokens > 0 ? formatContextWindow(tokens) : value },
    ];
  };
  /** One slot's model picker (adapter slot layouts and the generic slot grid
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

  // Config-bound pickers: the panel reads name-first (id on its second
  // line), but the TRIGGER keeps the id — that string is what the client
  // config file receives, so it must stay readable on the closed control.
  const modelOptions = buildModelOptions(models, {
    t,
    decorate: (_, m) =>
      m.id === 'auto' ? { label: t('clients.modelAuto'), triggerLabel: t('clients.modelAuto') } : {},
  });

  /** Slot options with an echoed-but-unlisted value (e.g. a manual foreign pin
   *  like `anthropic/claude-x`) kept visible at the top — the trigger would
   *  otherwise render empty even though a pin is active. */
  const slotOptions = (s: { key: string; value?: string }) => {
    const v = s.value;
    if (!v || v === 'auto' || modelOptions.some(o => o.value === v)) return modelOptions;
    return [{ value: v, label: v }, ...modelOptions];
  };
  const extraOptions = () =>
    // The whole catalog stays listed — multi-select toggles in place (the
    // checkmark marks what is on), so present entries must remain pickable
    // for un-toggling inside the panel. Filter by catalog kind for badges,
    // never by id prefix: registered ids may legally start with "auto".
    // Each pick is written verbatim into the client's model list, so the row
    // is config-bound: id as the trigger/tag text, name on the panel's first
    // line.
    buildModelOptions(models, { t });

  /** Effective virtual set for display: the explicit draft, else the adapter default. */
  const effectiveVirtualTiers = (clientName: string): string[] =>
    virtualSel[clientName] ?? virtualDefaultFor(clientName);

  /** Chip wall for the model-list editor (follow snapshot / custom picks).
   *  Long lists truncate to the first MODEL_CHIP_LIMIT chips with a "+N more"
   *  toggle — 85 flat chips bury the rest of the card (user escalation). */
  const renderModelChips = (clientName: string, ids: string[], onRemove?: (id: string) => void, trailing?: React.ReactNode, cell?: React.CSSProperties) => (
    <ClientModelChips
      ids={ids}
      expanded={!!extrasOpen[clientName]}
      onToggleExpanded={(next) => setExtrasOpen(prev => ({ ...prev, [clientName]: next }))}
      onRemove={onRemove}
      trailing={trailing}
      cell={cell}
    />
  );

  /** Inline model-catalog editor for a gateway-backed client. */
  const renderGatewayCatalog = (c: ClientStatus) => {
    const pluginId = c.catalogPlugin;
    if (!pluginId) return null;
    const selectedKeyId = apiKeySel[c.name] || '';
    const followKey = apiKeys.find((key) => key.id === selectedKeyId);
    return (
      <GatewayCatalogSection
        client={c}
        plugin={gatewayPlugins[pluginId]}
        draft={gatewayCfg[pluginId]}
        busy={!!gatewayCfgBusy[pluginId]}
        schema={gatewaySchema[pluginId] ?? []}
        sections={gatewaySections[pluginId] ?? []}
        apiKeys={apiKeys}
        selectedKeyId={selectedKeyId}
        keyError={!!keyError[c.name]}
        keyPickerRef={(el) => { keyPickerRefs.current[c.name] = el; }}
        onSelectKey={(v) => {
          setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
          setApiKeySel((prev) => ({ ...prev, [c.name]: v }));
          clearKeyError(c.name);
        }}
        followView={followKey ? keyModels[followKey.id] : undefined}
        models={models}
        chipsExpanded={!!extrasOpen[c.name]}
        onToggleChipsExpanded={(next) => setExtrasOpen((prev) => ({ ...prev, [c.name]: next }))}
        cardEdits={cardEdits[pluginId] ?? {}}
        onSetCardEdit={(key, value) => {
          setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
          setCardEdits((prev) => ({ ...prev, [pluginId]: { ...(prev[pluginId] ?? {}), [key]: value } }));
        }}
        mappingEdits={mappingEdits[pluginId]}
        onSetMappingEdits={(rows) => {
          setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
          setMappingEdits((prev) => ({ ...prev, [pluginId]: rows }));
        }}
        clientModels={gatewayClientModels[pluginId] ?? []}
        savedNotice={!!gatewaySavedNotice[pluginId]}
        onUpdateDraft={(patch) => {
          setGatewaySavedNotice((prev) => (prev[pluginId] ? { ...prev, [pluginId]: false } : prev));
          setGatewayCfg((prev) => (prev[pluginId] ? { ...prev, [pluginId]: { ...prev[pluginId], ...patch } } : prev));
        }}
        onSave={() => void saveGatewayCfg(pluginId)}
        onOpenAdvanced={(view) => setAdvancedPlugin(view)}
      />
    );
  };
  // Owned files are listed the same way on every card (Cursor's launcher-only
  // card and the config-path card alike): one renderer keeps the icon, spacing
  // and wrap behavior in a single place.
  const renderArtifact = (a: ClientArtifact) => <ClientArtifactRow key={a.path} artifact={a} />;
  const renderLaunchCommands = (c: ClientStatus) => <ClientLaunchCommands client={c} />;
  const renderHookBadge = (c: ClientStatus) => <ClientHookBadge client={c} />;
  const renderVersionBadge = (c: ClientStatus) => <ClientVersionBadge client={c} />;
  const renderUpdateBadge = (c: ClientStatus) => <ClientUpdateBadge client={c} />;
  const renderProductCountBadge = (c: ClientStatus) => (
    <ClientProductCountBadge client={c} clientText={clientTextOf(c)} />
  );
  const renderLastActive = (c: ClientStatus) => <ClientLastActive client={c} />;
  const renderFollowSyncBadge = (c: ClientStatus) => <ClientFollowSyncBadge client={c} />;

  /** Is THIS button the one running? Matched on client + action + product,
   *  with `resync` separating the plain setup from its row's re-hook. */
  const isActionPending = (clientName: string, action: 'setup' | 'teardown', product?: string, resync?: boolean) =>
    pendingAction !== null &&
    pendingAction.client === clientName &&
    pendingAction.action === action &&
    pendingAction.product === product &&
    !!pendingAction.resync === !!resync;
  const spinIcon = <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />;

  /** Primary takeover/teardown button; `stretched` fills the form's action row. */
  const renderActionButtons = (c: ClientStatus, stretched: boolean) => {
    if (c.metadataOnly) return null;
    // A proxy client's launcher only exists to feed its gateway plugin.
    // Hooking without a loaded plugin would proxy every request transparently
    // while the UI claims OCR is active — block the setup, never the teardown.
    const pluginId = c.catalogPlugin;
    const gatewayPlugin = pluginId ? gatewayPlugins[pluginId] : undefined;
    const pluginBlocked = !!pluginId && gatewayPlugin !== undefined && !gatewayPlugin.loaded;
    // A launcher hook only publishes a start script — no client state is taken
    // over until `ocr <client>` launches it. Its buttons share the unified
    // takeover vocabulary; the rocket icon keeps the lighter launcher semantics
    // visible.
    const isLauncher = c.hookKind === 'launcher';
    return c.hooked ? (
      <>
        <button
          className="btn btn-danger btn-sm"
          style={stretched ? { flex: 1 } : undefined}
          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'teardown'); }}
          disabled={loading}
        >
          {isActionPending(c.name, 'teardown') ? spinIcon : <Undo2 size={ICON_SIZE['xs']} />}
          <span>{t('clients.teardownBtn')}</span>
        </button>
        {/* Re-hook (the former extraModels-only "resync models" action,
            generalized): re-run setup on an ALREADY hooked client with the
            CURRENTLY SELECTED key — the setup payload resolves its plaintext
            and resync:true re-snapshots that key's model list (follow mode)
            and re-resolves alias metadata from the gateway, while keeping the
            remembered context-window hint instead of stamping the default
            context window over it. Setup is idempotent (the adapters' `_ocr_previous_*`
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
                  : t('clients.rehookTitle')
          }
          aria-label={t('clients.rehookBtn')}
          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'setup', undefined, { resync: true }); }}
          style={
            c.followCatalogIssue?.status === 'failed'
              ? { borderColor: 'var(--accent-rose)', color: 'var(--accent-rose)' }
              : c.followCatalogPending || c.followCatalogIssue?.status === 'pending'
                ? { borderColor: 'var(--accent-amber)', color: 'var(--accent-amber)' }
                : undefined
          }
        >
          <RefreshCw size={ICON_SIZE['xs']} style={isActionPending(c.name, 'setup', undefined, true) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
          <span>{t('clients.rehookBtn')}</span>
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
        {/* Same primary style as the takeover setup; the rocket icon only
            distinguishes a launcher (a start script) from a config rewrite. */}
        {isActionPending(c.name, 'setup') ? spinIcon : isLauncher ? <Rocket size={ICON_SIZE['xs']} /> : <ArrowUpRight size={ICON_SIZE['xs']} />}
        <span>{t('clients.setupBtn')}</span>
      </button>
    );
  };
  return (
    <>
        {/* Roster filter (config + proxy tabs): name / adapter id / config
            path substring. The manual tab has no roster, so it shows none. */}
        {!focusedClient && (
          <div style={{ position: 'relative', marginBottom: '12px' }}>
            <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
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
          {refreshing && clients.length > 0 && (
            <div style={{ position: 'absolute', inset: 0, zIndex: 5, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'color-mix(in srgb, var(--bg-main) 60%, transparent)', borderRadius: '10px', pointerEvents: 'none' }}>
              <RefreshCw size={ICON_SIZE['lg']} style={{ animation: 'ocr-spin 0.8s linear infinite', color: 'var(--text-dim)' }} />
            </div>
          )}
          <div style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            // Card view tiles share row heights; the drilled-in detail always
            // gets the full column, so focus forces the list container back.
            ...(viewMode === 'card' && !focusedClient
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
          {refreshing && clients.length === 0 && (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
              <RefreshCw size={ICON_SIZE['md']} style={{ animation: 'ocr-spin 0.8s linear infinite', verticalAlign: '-3px', marginRight: 8 }} />
              {t('common.loading')}
            </div>
          )}
          {clients.filter(c => {
            // Drilled in: the roster is replaced by exactly that client's card.
            if (focusedClient) return c.name === focusedClient;
            const inRoster = mode === 'proxy' ? c.hookKind !== 'config' : c.hookKind === 'config';
            return inRoster && clientMatchesFilter(c, filter);
          }).map(c => {
            const adapter = getClientUiAdapter(c.name);
            const open = focusedClient === c.name;
            const asTile = viewMode === 'card' && !open;
            // The TILE's second line: the products a family covers, and nothing
            // else — a tile has no room for a machine path, so a single client
            // gets no second line at all (the detail card names the config file
            // in full). The LIST row is the dense, table-like view and keeps the
            // path in its middle column; see the row's cell below.
            const familyLine = c.products?.length ? familyProductLine(c) : '';
            // The row drills INTO the client: the roster is replaced by the
            // detail card, so nothing expands in place.
            const openDetail = () => openClient(c.name);
            // Leaving the detail also dismisses the form's validation flag —
            // the red box belongs to the form, not to the compact row.
            const closeDetail = () => {
              closeClient();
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
                  <ChevronRight size={ICON_SIZE['sm']} className="client-chev" />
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
                  <ChevronRight size={ICON_SIZE['sm']} className="client-chev" />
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
                  const actions = c.metadataOnly ? null : (
                <div style={{ display: 'flex', gap: '8px' }}>
                  {/* Family cards act per PRODUCT (nested panels) — a family-wide
                      setup/teardown button would claim a state that does not exist. */}
                  {!c.products?.length && renderActionButtons(c, true)}
                  {clientSlots(c).length > 0 && (
                    <button className="btn btn-sm" onClick={() => handleResetModel(c.name)} disabled={loading} title={t('clients.reset')}>
                      <RotateCcw size={ICON_SIZE['xs']} />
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
                          <ChevronLeft size={ICON_SIZE['sm']} />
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
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)'}}>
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
                                      {p.exists ? <Check size={ICON_SIZE['xs']} color="var(--accent-emerald)" /> : <X size={ICON_SIZE['xs']} color="var(--text-dim)" />}
                                      <span>{t('clients.fileExists')} {p.exists ? t('clients.yes') : t('clients.no')}</span>
                                    </span>
                                    <span className="client-fact" style={{ flexWrap: 'wrap' }}>
                                      {p.caTrusted === true ? <Check size={ICON_SIZE['xs']} color="var(--accent-emerald)" /> : <X size={ICON_SIZE['xs']} color={p.caTrusted === false && p.hooked ? 'var(--accent-rose)' : 'var(--text-dim)'} />}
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
                                              disabled={loading}
                                              onClick={e => { e.stopPropagation(); void handleToggle(c.name, 'setup', p.id); }}
                                            >
                                              <RefreshCw size={ICON_SIZE['xs']} style={isActionPending(c.name, 'setup', p.id) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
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
                                        {p.agent ? <Check size={ICON_SIZE['xs']} color="var(--accent-emerald)" /> : <X size={ICON_SIZE['xs']} color="var(--text-dim)" />}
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
                                      <AlertTriangle size={ICON_SIZE['xs']} style={{ flexShrink: 0 }} />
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
                                        : p.hooked ? <Undo2 size={ICON_SIZE['xs']} /> : <ArrowUpRight size={ICON_SIZE['xs']} />}
                                      <span>{t(p.hooked ? 'clients.teardownBtn' : 'clients.setupBtn')}</span>
                                    </button>
                                    {/* Same re-hook as the plain hooked card, scoped to
                                        this product: re-run its setup with the CURRENTLY
                                        SELECTED key (resync keeps the context-window hint
                                        and re-snapshots the key's model list). */}
                                    {p.hooked && (() => {
                                      const gatewayPlugin = c.catalogPlugin ? gatewayPlugins[c.catalogPlugin] : undefined;
                                      const pluginBlocked = !!c.catalogPlugin && gatewayPlugin !== undefined && !gatewayPlugin.loaded;
                                      const rehookLabel = t('clients.rehookBtn');
                                      return (
                                        <button
                                          className="btn btn-sm"
                                          disabled={loading || pluginBlocked}
                                          title={pluginBlocked ? t('clients.gatewayPluginRequired', { client: c.displayName }) : t('clients.rehookTitle')}
                                          aria-label={rehookLabel}
                                          onClick={e => { e.stopPropagation(); handleToggle(c.name, 'setup', p.id, { resync: true }); }}
                                        >
                                          <RefreshCw size={ICON_SIZE['xs']} style={isActionPending(c.name, 'setup', p.id, true) ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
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
                              {c.exists ? <Check size={ICON_SIZE['xs']} color="var(--accent-emerald)" /> : <X size={ICON_SIZE['xs']} color="var(--text-dim)" />}
                              <span>{t('clients.fileExists')} {c.exists ? t('clients.yes') : t('clients.no')}</span>
                            </span>
                          </div>
                          {/* Same rule as the product rows: no backup metric, only the
                              anomaly that makes teardown unrecoverable. Config-rewrite
                              hooks only — launcher/service-env hooks never write a backup. */}
                          {c.hookKind === 'config' && c.hooked && !c.backupExists && (
                            <div className="client-fact" style={{ color: 'var(--accent-amber)' }}>
                              <AlertTriangle size={ICON_SIZE['xs']} style={{ flexShrink: 0 }} />
                              <span>{t('clients.backupMissingWarn')}</span>
                            </div>
                          )}
                        </div>
                        {c.metadataOnly && (
                          <div className="client-note">
                            {t('clients.metadataOnlyNote')}{c.details ? ` ${c.details}` : ''}
                          </div>
                        )}
                        {adapter?.configNoteKey && (
                          <div className="client-note">{t(adapter.configNoteKey)}</div>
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

                    {!c.metadataOnly && (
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
                      {adapter?.contextWindow && (
                  <div>
                    <div className="client-label">{t('clients.contextWindow')}</div>
                    {(() => {
                      const value = ctxSel[c.name] || String(DEFAULT_CLIENT_CONTEXT_WINDOW);
                      return (
                        <Combobox
                          value={value}
                          onChange={v => setCtxSel(prev => ({ ...prev, [c.name]: v }))}
                          options={ctxOptionsFor(value)}
                        />
                      );
                    })()}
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
                                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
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
                                    className="btn btn-xs"
                                    onClick={() => clearExtraModels(c.name)}
                                    disabled={loading}
                                    title={t('clients.modelsClearHint')}
                                  >
                                    <Eraser size={ICON_SIZE['xs']} />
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
                          {adapter?.modelListHintKey && (
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '8px' }}>
                              {t(adapter.modelListHintKey)}
                            </div>
                          )}
                        </div>
                        );
                      })()}
                {adapter?.slotsHeader && clientSlots(c).length > 0 && (
                  <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div className="client-label" style={{ marginBottom: 0 }}>
                      {t(adapter.slotsHeader.titleKey)}
                      <InfoTip text={t(adapter.slotsHeader.tipKey)} />
                    </div>
                    <span style={{ flex: 1 }} />
                    {adapter.autoFillSlots && (
                      <button className="btn btn-sm" onClick={() => handleAutoSetup(c.name)} disabled={loading}>
                        <Wand2 size={ICON_SIZE['xs']} />
                        <span>{t('clients.autoSetup')}</span>
                      </button>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => openSmartAssign(c)} disabled={loading} title={t('clients.smartBtn')}>
                      <Sparkles size={ICON_SIZE['xs']} />
                      <span>{t('clients.smartBtn')}</span>
                    </button>
                  </div>
                )}
                {clientSlots(c).length > 0 && (() => {
                  const SlotsSection = adapter?.SlotsSection;
                  if (SlotsSection) {
                    return (
                      <SlotsSection
                        client={c}
                        slots={clientSlots(c)}
                        slotLabel={(s) => slotLabel(s, c.name)}
                        renderSlotPicker={(s) => slotPicker(c, s)}
                        openSmartAssign={() => openSmartAssign(c)}
                        loading={loading}
                      />
                    );
                  }
                  return clientSlots(c)
                    .filter(s => !adapter?.roleTable || s.key === 'main')
                    .map(s => (
                      <div key={s.key}>
                        <div className="client-label">
                          {slotLabel(s, c.name)}
                        </div>
                        {slotPicker(c, s)}
                      </div>
                    ));
                })()}
                    </div>
                    )}

                {(() => {
                  const Extras = c.metadataOnly ? undefined : adapter?.DetailExtras;
                  if (!Extras) return null;
                  return (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <Extras
                        client={c}
                        slots={clientSlots(c)}
                        gatewayOptions={modelOptions}
                        agentDrafts={bindSel[c.name] || {}}
                        onAgentDraft={(name, v) => setBindSel(prev => ({ ...prev, [c.name]: { ...(prev[c.name] || {}), [name]: v } }))}
                        onAgentDraftsClear={() => setBindSel(prev => ({ ...prev, [c.name]: {} }))}
                        onAgentDraftsSeed={(drafts) => setBindSel(prev => (prev[c.name] !== undefined ? prev : { ...prev, [c.name]: drafts }))}
                        linksOn={linksOn[c.name]}
                        // Toggle is draft-only — the setup commit persists linksOn.
                        onLinksToggle={(v) => setLinksOn(prev => ({ ...prev, [c.name]: v }))}
                        openSmartAssign={() => openSmartAssign(c)}
                        loading={loading}
                      />
                    </div>
                  );
                })()}

                  </div>
                      {!c.metadataOnly && (
                      <div className="client-detail__actions">
                        {actions}
                      </div>
                      )}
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


        </div>
    </div>
    </>
  );
};