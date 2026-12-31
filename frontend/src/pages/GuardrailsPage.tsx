import React, { useState, useMemo, useEffect } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { isTakenDown } from '../lib/guardrails-matrix';
import { ShieldAlert, RefreshCw, RotateCcw, Ban, Zap, Loader2, AlertTriangle, KeyRound } from 'lucide-react';
import { api, opencodeApi, type GatewayStatusResponse, type BreakerInfo, type BreakerTripScope, type CredentialHealth } from '../lib/api';
import { useModelTest, type ModelTestTarget } from '../lib/useModelTest';
import { buildModelCredentialCards, effectiveState, effectiveCooldown, isModelWideTrip, type ModelCredentialCard } from '../lib/guardrails-matrix';
import { TIER_BADGE, TIER_LABEL, isBoardTier } from '../lib/tier-board';
import { formatReason } from '../lib/reason';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Combobox } from '../components/Combobox';
import { Dialog } from '../components/Dialog';
import { RadioGroup } from '../components/RadioGroup';
import { EMPTY_GATEWAY_MODELS, buildModelOptions, useGatewayModels } from '../lib/gateway-models';
import { modelDisplayName, modelMark, modelRefParts } from '../lib/model-options';
import { ProviderChip } from '../components/ProviderChip';
import { Pagination } from '../components/Pagination';
import { fmtLatency } from '../lib/format';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
const BREAKER_PAGE_SIZE = 20;
const BREAKER_PAGE_SIZES = [10, 20, 50, 100, 200];

/** Card identity rail: the model mark column, its gap to the content column and
 *  the content-column offset every body row (reason, failures, actions) shares,
 *  so nothing sits under the mark (same rail rule as the provider card). */
const CARD_MARK_SIZE = 36;
const CARD_MARK_GAP = 8;
const CARD_TEXT_COLUMN = `${CARD_MARK_SIZE + CARD_MARK_GAP}px`;

/** Credential drill-down option value — provider-scoped like the backend
 *  credential identity (`providerId::keyHashPrefix`): the same fingerprint can
 *  exist under two providers and must stay two filter options, not one. */
const credentialFilterValue = (provider: string, prefix: string) => `${provider}::${prefix}`;

type StateFilter = 'ALL' | 'OPEN' | 'HALF_OPEN' | 'CLOSED' | 'TAKEDOWN';

// Tripped first, half-open probes next, healthy last; longer remaining cooldown first within a state
const STATE_ORDER: Record<BreakerInfo['state'], number> = { OPEN: 0, HALF_OPEN: 1, CLOSED: 2 };

const TRIP_PRESETS: { label: string; ms: number }[] = [
  { label: '30m', ms: 30 * 60 * 1000 },
  { label: '1h', ms: 3600 * 1000 },
  { label: '6h', ms: 6 * 3600 * 1000 },
  { label: '12h', ms: 12 * 3600 * 1000 },
  { label: '24h', ms: 24 * 3600 * 1000 },
  { label: '7d', ms: 7 * 24 * 3600 * 1000 },
];

/** Trip scopes in panel order — 'model' first = default flow. */
const TRIP_SCOPES: BreakerTripScope[] = ['model', 'model_credential', 'provider_credential', 'provider'];
const SCOPE_LABEL_KEY: Record<BreakerTripScope, string> = {
  model: 'guardrails.scopeModel',
  model_credential: 'guardrails.scopeModelCredential',
  provider_credential: 'guardrails.scopeProviderCredential',
  provider: 'guardrails.scopeProvider',
};

/** Header stat pill: `.badge` with the EN-oriented casing/spacing reset — these
    carry localized sentences ("Models 7 · credentials 19"), not single state words. */
const STAT_BADGE: React.CSSProperties = {
  textTransform: 'none',
  letterSpacing: 'var(--tracking-normal)',
  fontSize: 'var(--text-2xs)',
  borderColor: 'var(--card-border)',
  whiteSpace: 'nowrap',
};

export const GuardrailsPage: React.FC = () => {
  const { status, refreshStatus } = useOutletContext<{
    status: GatewayStatusResponse | null;
    refreshStatus?: () => Promise<void>;
  }>();
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  // Exact-scope drill-downs (each Combobox carries its own filter input):
  // provider narrows the grid to one provider, model to one modelId;
  // credential narrows to one credential's model-credential cards.
  const [providerFilter, setProviderFilter] = useState('');
  const [modelIdFilter, setModelIdFilter] = useState('');
  const [credentialFilter, setCredentialFilter] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('ALL');
  const [breakerPage, setBreakerPage] = useState(1);
  const [breakerPageSize, setBreakerPageSize] = useState(BREAKER_PAGE_SIZE);
  const [isResetting, setIsResetting] = useState(false);
  const [resettingModel, setResettingModel] = useState<string | null>(null);
  // Trip dialog — keyed by the card's own key; the card is looked up live from
  // allItems so the 3s status poll never leaves a stale snapshot behind.
  const [tripKey, setTripKey] = useState<string | null>(null);
  const [tripReason, setTripReason] = useState('');
  const [trippingKey, setTrippingKey] = useState<string | null>(null);
  // Dialog scope — 'model' keeps the legacy whole-model request shape.
  const [tripScope, setTripScope] = useState<BreakerTripScope>('model');
  const [tripDurationMs, setTripDurationMs] = useState(TRIP_PRESETS[0].ms);
  const [resettingScope, setResettingScope] = useState(false);
  const [resettingCard, setResettingCard] = useState<string | null>(null);
  // Credential roster source: the bound store's masked credentials, fetched once
  // per page. null = not tried, [] = none/unreadable.
  const [storeCredentials, setStoreCredentials] = useState<CredentialHealth[] | null>(null);
  /** Human labels for the model drill-down. Breaker rows carry ids only, so the
   *  name map comes from the shared console catalog. */
  const { data: gatewayModels } = useGatewayModels();
  const modelNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const row of gatewayModels ?? EMPTY_GATEWAY_MODELS) if (row.name) map[row.id] = row.name;
    return map;
  }, [gatewayModels]);

  // Localized option rows are rebuilt per language; the code→key table is static.
  const scopeOptions = useMemo(
    () => TRIP_SCOPES.map((s) => ({ value: s, label: t(SCOPE_LABEL_KEY[s]) })),
    [t]
  );

  const loadStoreCredentials = async (force = false) => {
    if (!force && storeCredentials !== null) return;
    try {
      const res = await opencodeApi.getCredentialStore();
      setStoreCredentials(res.store.credentials.flatMap((a) => a.credentials ?? []));
    } catch {
      // Never blank a good roster on a transient error — keep the last load.
      if (storeCredentials === null) setStoreCredentials([]);
    }
  };

  // The grid is roster-driven (every model × every credential), so the credential
  // list must be present at first paint — fetch on mount (self-guarded).
  useEffect(() => {
    loadStoreCredentials();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openTripDialog = (c: ModelCredentialCard) => {
    setTripKey(c.key);
    setTripReason('');
    setTripDurationMs(TRIP_PRESETS[0].ms);
    // Single-credential columns (store chain of 1, or the config-baked key)
    // route through the no-prefix path — only the model breaker gates them.
    setTripScope(c.chainLen >= 2 ? 'model_credential' : 'model');
    loadStoreCredentials();
  };

  const closeTripDialog = () => {
    setTripKey(null);
    setTripReason('');
    setTripScope('model');
    setTripDurationMs(TRIP_PRESETS[0].ms);
  };

  const { testingIds, testResults, testOne, isBusy } = useModelTest();

  // Model layer (every registered model carries a boot-created breaker) plus
  // the additive model-credential layer. Older gateways omit
  // `modelCredentials` — cards then resolve through the model-mirror/no-record rules.
  const modelBreakers: BreakerInfo[] = status?.circuitBreakers?.breakers || [];
  const modelCredentialBreakers: BreakerInfo[] = status?.circuitBreakers?.modelCredentials?.breakers || [];
  const openCount = status?.circuitBreakers?.tripped || 0;
  const halfOpenCount = status?.circuitBreakers?.halfOpen || 0;
  const totalBreakers = status?.circuitBreakers?.total || 0;
  const modelCredentialOpen = status?.circuitBreakers?.modelCredentials?.tripped || 0;
  const modelCredentialHalf = status?.circuitBreakers?.modelCredentials?.halfOpen || 0;
  const modelCredentialTotal = status?.circuitBreakers?.modelCredentials?.total || 0;

  // The full matrix: models × credentials (join/fold semantics live in the
  // pure guardrails-matrix module, pinned by scripts/check-guardrails-matrix).
  const allItems = useMemo<ModelCredentialCard[]>(
    () =>
      buildModelCredentialCards(
        modelBreakers,
        modelCredentialBreakers,
        storeCredentials ?? [],
        status?.credentialHashes ?? [],
        {
          unnamed: t('op.credentialUnnamed'),
          configKey: t('guardrails.configKey'),
          machineLogin: t('op.credentialMachineLogin'),
        }
      ),
    [modelBreakers, modelCredentialBreakers, storeCredentials, status, t]
  );

  const tripCard = tripKey ? allItems.find((c) => c.key === tripKey) ?? null : null;
  /** Blast-radius preview for the trip dialog: the model × credential cards the
   *  chosen scope covers. Mirrors what the server walks: model = every
   *  credential of the model; provider_credential = every model of the provider
   *  on that credential; provider = every card of the provider. */
  const tripAffected = useMemo(() => {
    if (!tripCard) return 0;
    if (tripScope === 'model') return allItems.filter((c) => c.modelId === tripCard.modelId).length;
    if (tripScope === 'model_credential') return 1;
    if (tripScope === 'provider_credential') return allItems.filter((c) => c.provider === tripCard.provider && c.prefix === tripCard.prefix).length;
    return allItems.filter((c) => c.provider === tripCard.provider).length;
  }, [allItems, tripCard, tripScope]);

  // KPI counters aligned with the tabs: derived from the CARDS via
  // effectiveState (tuple truth + takedowns), never from the two payload
  // layers added together (the model fold IS the tuples' worst state now).
  const openCards = allItems.filter((c) => !isTakenDown(c) && effectiveState(c) === 'OPEN').length;
  const halfOpenCards = allItems.filter((c) => !isTakenDown(c) && effectiveState(c) === 'HALF_OPEN').length;

  // ROUTABLE credential count per model: tuples that selection can actually use —
  // neither tripped (state==='OPEN') nor operator-taken-down. HALF_OPEN still
  // serves probe traffic, so it counts as routable. A card with NO tuple
  // record (`snap === undefined`) has never failed and IS routable. This is
  // the truth behind the single-point-of-risk badge (chainLen - open - takedown), NOT the
  // raw OPEN count: a disabled sibling makes a healthy credential a single point
  // even with zero breakers tripped.
  const routableCredentialsByModel = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of allItems) {
      if (c.synthetic) continue;
      if (!isTakenDown(c) && c.snap?.state !== 'OPEN') m.set(c.modelId, (m.get(c.modelId) ?? 0) + 1);
    }
    return m;
  }, [allItems]);


  // Drill-down selectors: distinct providers / model ids present in the grid.
  // modelId is globally unique (provider-prefixed), so meta shows card count
  // for providers and the owning provider for models.
  const providerFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of allItems) counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1);
    return [...counts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([value, n]) => ({ value, label: value, meta: String(n) }));
  }, [allItems]);

  const modelFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of allItems) {
      if (providerFilter !== '' && c.provider !== providerFilter) continue;
      if (!seen.has(c.modelId)) seen.set(c.modelId, c.provider);
    }
    // A filter row WRITES nothing, so the name can lead and the id ride the
    // second line (that id is what the operator then greps for in traces).
    return buildModelOptions(
      [...seen].map(([id, owned_by]) => ({ id, owned_by, name: modelNameById[id] })),
      { t, configBound: false, meta: 'provider', kindBadge: false },
    );
  }, [allItems, providerFilter, modelNameById, t]);

  // Drill-down selector: every store credential that has at least one card,
  // cascaded by the provider pick. The option value is the provider-scoped
  // identity (provider::prefix), so the same fingerprint under two providers
  // stays two options; the credential NAME leads, with a key glyph and the
  // hash prefix riding the hover tip. The provider and masked key ride in
  // `meta` — Combobox filtering matches meta too, so a 'sk-…abcd' fragment
  // search still works here. The raw key never reaches the browser, so it
  // cannot be a search term by design.
  const credentialFilterOptions = useMemo(() => {
    const seen = new Map<string, { label: string; provider: string; prefix: string; maskedKey?: string }>();
    for (const c of allItems) {
      if (c.synthetic || !c.prefix) continue;
      if (providerFilter !== '' && c.provider !== providerFilter) continue;
      const value = credentialFilterValue(c.provider, c.prefix);
      if (seen.has(value)) continue;
      seen.set(value, { label: c.label, provider: c.provider, prefix: c.prefix, maskedKey: c.maskedKey });
    }
    return [...seen]
      .sort(
        ([, a], [, b]) =>
          a.label.localeCompare(b.label) ||
          a.provider.localeCompare(b.provider) ||
          a.prefix.localeCompare(b.prefix)
      )
      .map(([value, v]) => ({
        value,
        label: v.label,
        icon: <KeyRound size={ICON_SIZE['xs']} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--text-dim)' }} />,
        tip: t('guardrails.keyHashBadge', { prefix: v.prefix }),
        meta: [v.provider, v.maskedKey].filter(Boolean).join(' · '),
      }));
  }, [allItems, providerFilter, t]);

  // Reconcile drill-downs against live data (status re-polls every ~3s): a
  // vanished provider/model/credential must not linger as an invisible active
  // filter. Downstream lists are already cascaded by providerFilter, so
  // clearing staleness upstream re-settles the whole chain on next render.
  useEffect(() => {
    if (providerFilter && !providerFilterOptions.some((o) => o.value === providerFilter)) {
      setProviderFilter('');
    } else if (modelIdFilter && !modelFilterOptions.some((o) => o.value === modelIdFilter)) {
      setModelIdFilter('');
    } else if (credentialFilter && !credentialFilterOptions.some((o) => o.value === credentialFilter)) {
      setCredentialFilter('');
    } else {
      return;
    }
    setBreakerPage(1);
  }, [providerFilter, providerFilterOptions, modelIdFilter, modelFilterOptions, credentialFilter, credentialFilterOptions]);

  const filteredItems = useMemo<ModelCredentialCard[]>(() => {
    return allItems
      .filter((c) => {
        if (providerFilter !== '' && c.provider !== providerFilter) return false;
        if (modelIdFilter !== '' && c.modelId !== modelIdFilter) return false;
        if (
          credentialFilter !== '' &&
          (c.synthetic || credentialFilterValue(c.provider, c.prefix) !== credentialFilter)
        ) {
          return false;
        }
        // A takedown card lives ONLY in the dedicated takedown tab (+ all) — never double
        // listed under the breaker-open / healthy tabs, which are pure breaker states.
        if (stateFilter === 'TAKEDOWN') {
          if (!isTakenDown(c)) return false;
        } else if (isTakenDown(c)) {
          return false;
        } else if (stateFilter !== 'ALL' && effectiveState(c) !== stateFilter) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const sa = effectiveState(a);
        const sb = effectiveState(b);
        return STATE_ORDER[sa] !== STATE_ORDER[sb]
          ? STATE_ORDER[sa] - STATE_ORDER[sb]
          : effectiveCooldown(b) - effectiveCooldown(a);
      });
  }, [allItems, stateFilter, providerFilter, modelIdFilter, credentialFilter]);
  const pagedItems = filteredItems.slice(
    (breakerPage - 1) * breakerPageSize,
    breakerPage * breakerPageSize
  );

  const handleResetAll = async () => {
    // Blast radius = every model AND every model-credential breaker, manual trips included.
    // The counts mirror what `reset()` iterates server-side (manager.reset).
    const ok = await confirmDialog({
      title: t('guardrails.resetAllConfirmTitle'),
      description: t('guardrails.resetAllConfirmDesc', {
        total: totalBreakers + modelCredentialTotal,
        open: openCount + modelCredentialOpen,
        half: halfOpenCount + modelCredentialHalf,
      }),
      danger: true,
      confirmLabel: t('guardrails.resetAll'),
    });
    if (!ok) return;
    setIsResetting(true);
    try {
      await api.resetBreakers();
      toast.success(t('guardrails.resetSuccess'));
      void refreshStatus?.(); // immediate card refresh — don't wait for the 3s poll
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    } finally {
      setIsResetting(false);
    }
  };

  /** Model-level reset (also clears the model's model-credential breakers — today's `reset(modelId)` semantics). */
  const handleResetOne = async (modelId: string) => {
    setResettingModel(modelId);
    try {
      const res = await api.resetBreakers(modelId);
      if ((res.resetCount ?? 0) > 0) toast.success(t('guardrails.resetOneSuccess', { model: modelId }));
      else toast.info(t('guardrails.resetScopeNone'));
      loadStoreCredentials(true); // takedown badges / roster refresh
      void refreshStatus?.();
    } catch (err: any) {
      toast.error(t('guardrails.resetOneFailed') + err.message);
    } finally {
      setResettingModel(null);
    }
  };

  /** Trip from the dialog's target card at the chosen scope. The card supplies the
   *  targets — model/provider_credential for the narrow scopes, provider for the
   *  host-level takedown; the dialog only picks the blast radius. */
  const handleTrip = async (c: ModelCredentialCard, cooldownMs: number) => {
    const scope = tripScope;
    setTrippingKey(c.key);
    const opts = { reason: tripReason.trim() || undefined, cooldownMs };
    try {
      if (scope === 'model') {
        await api.tripBreaker(c.modelId, opts);
        toast.success(t('guardrails.tripSuccess', { model: c.modelId }));
      } else {
        const target = scope === 'provider' ? { provider: c.provider } : { model: c.modelId, credential: c.prefix };
        const res = await api.tripBreakersScoped(scope, { ...target, ...opts });
        toast.success(t('guardrails.tripScopeSuccess', { scope: t(SCOPE_LABEL_KEY[scope]), n: res.affected ?? 0 }));
      }
      loadStoreCredentials(true); // takedown badges / roster refresh
      closeTripDialog();
      void refreshStatus?.(); // immediate card refresh — don't wait for the 3s poll
    } catch (err: any) {
      toast.error(t('guardrails.tripFailed') + err.message);
    } finally {
      setTrippingKey(null);
    }
  };

  /** Scoped reset from the trip dialog — the undo door for a model_credential/provider_credential/provider trip. */
  const handleResetScope = async (c: ModelCredentialCard) => {
    const scope = tripScope;
    if (scope === 'model') return;
    // A provider-credential-wide reset clears every model-credential breaker of this key for the
    // active provider (manager.resetByScope 'provider_credential' skips other providers'
    // rows sharing the same prefix) — count from the same predicate it walks.
    // Provider-wide resets get the same confirm door: both are bulk undos.
    if (scope === 'provider_credential' || scope === 'provider') {
      const mine =
        scope === 'provider'
          ? modelCredentialBreakers.filter((p) => p.provider === c.provider)
          : modelCredentialBreakers.filter((p) => p.keyHashPrefix === c.prefix && p.provider === c.provider);
      const ok = await confirmDialog({
        title:
          scope === 'provider'
            ? t('guardrails.resetProviderConfirmTitle', { provider: c.provider })
            : t('guardrails.resetProviderCredentialConfirmTitle', { credential: c.label }),
        description:
          scope === 'provider'
            ? t('guardrails.resetProviderConfirmDesc', {
                total: mine.length,
                open: mine.filter((p) => p.state === 'OPEN').length,
                half: mine.filter((p) => p.state === 'HALF_OPEN').length,
              })
            : t('guardrails.resetProviderCredentialConfirmDesc', {
                total: mine.length,
                open: mine.filter((p) => p.state === 'OPEN').length,
                half: mine.filter((p) => p.state === 'HALF_OPEN').length,
              }),
        danger: true,
        confirmLabel: t('guardrails.resetScope'),
      });
      if (!ok) return;
    }
    setResettingScope(true);
    try {
      const target = scope === 'provider' ? { provider: c.provider } : { model: c.modelId, credential: c.prefix };
      const res = await api.resetBreakersScoped(scope, target);
      const n = res.resetCount ?? 0;
      if (n > 0) {
        toast.success(t('guardrails.resetScopeSuccess', { n }));
        loadStoreCredentials(true); // takedown badges / roster refresh
      } else toast.info(t('guardrails.resetScopeNone'));
      void refreshStatus?.();
    } catch (err: any) {
      toast.error(t('guardrails.resetOneFailed') + err.message);
    } finally {
      setResettingScope(false);
    }
  };

  /**
   * Recover a card AT THE SCOPE IT WAS TRIPPED WITH (symmetric with the trip):
   * the tuple's recorded `scope` label picks the undo —
   *   'model'            -> reset every tuple of the model (model-level recovery)
   *   'provider_credential' -> reset every tuple of (provider, provider credential)
   *   'model_credential' -> reset exactly this (model × credential) tuple
   *   'provider'         -> reset every tuple of every model of the provider
   * A model-mirror card (chain-less sentinel) resets the model's tuples.
   */
  const handleRecoverCard = async (c: ModelCredentialCard) => {
    setResettingCard(c.key);
    const scope = c.snap?.scope;
    try {
      if (c.snapSource === 'model-mirror' || scope === 'model') {
        const res = await api.resetBreakers(c.modelId);
        if ((res.resetCount ?? 0) > 0) toast.success(t('guardrails.resetModelScopeSuccess', { model: c.modelId }));
        else toast.info(t('guardrails.resetScopeNone'));
      } else if (scope === 'provider') {
        const res = await api.resetBreakersScoped('provider', { provider: c.provider });
        if ((res.resetCount ?? 0) > 0) toast.success(t('guardrails.resetScopeSuccess', { n: res.resetCount ?? 0 }));
        else toast.info(t('guardrails.resetScopeNone'));
      } else if (scope === 'provider_credential') {
        // Aim at the SNAP's own tuple key (the real prefix for a chained
        // provider; '' only for a chain-less sentinel trip).
        const res = await api.resetBreakersScoped('provider_credential', { model: c.modelId, credential: c.snapPrefix ?? c.prefix });
        if ((res.resetCount ?? 0) > 0) toast.success(t('guardrails.resetScopeSuccess', { n: res.resetCount ?? 0 }));
        else toast.info(t('guardrails.resetScopeNone'));
      } else {
        const res = await api.resetBreakersScoped('model_credential', { model: c.modelId, credential: c.snapPrefix ?? c.prefix });
        if ((res.resetCount ?? 0) > 0) toast.success(t('guardrails.resetModelCredentialSuccess', { model: c.modelId, credential: c.label }));
        else toast.info(t('guardrails.resetScopeNone'));
      }
      loadStoreCredentials(true); // takedown badges / roster refresh
      void refreshStatus?.();
    } catch (err: any) {
      toast.error(t('guardrails.resetOneFailed') + err.message);
    } finally {
      setResettingCard(null);
    }
  };

  const categoryLabel = (cat?: string) => {
    switch (cat) {
      case 'QUOTA_EXHAUSTED': return t('guardrails.catQuota');
      case 'AUTHENTICATION_ERROR': return t('guardrails.catAuth');
      case 'RATE_LIMITED': return t('guardrails.catRate');
      case 'SERVICE_UNAVAILABLE': return t('guardrails.catService');
      case 'CLIENT_ERROR': return t('guardrails.catClient');
      case 'MANUAL': return t('guardrails.catManual');
      default: return t('guardrails.catUnknown');
    }
  };

  const stateLabel = (state: string) =>
    state === 'OPEN'
      ? t('guardrails.stateTripped')
      : state === 'HALF_OPEN'
        ? t('guardrails.stateHalfOpen')
        : t('guardrails.stateHealthy');

  const formatCooldown = (ms: number) =>
    ms >= 3600 * 1000
      ? t('guardrails.cooldownH', { h: (ms / (3600 * 1000)).toFixed(1) })
      : t('guardrails.cooldown', { sec: Math.round(ms / 1000) });

  /**
   * Probe pinned to THIS card's credential (ProvidersPage's per-credential channel):
   * credentialId selects the store row, the bare model id completes the model × credential target. The
   * synthetic config-key column has no store row to pin — the provider probe
   * IS that key (there is no chain). An orphan prefix (credential gone) gets no
   * probe: the default credential would answer for a credential nobody selected.
   */
  const cardTestTarget = (c: ModelCredentialCard): ModelTestTarget | null => {
    const provPrefix = `${c.provider}/`;
    const bare = c.modelId.startsWith(provPrefix) ? c.modelId.slice(provPrefix.length) : c.modelId;
    if (c.synthetic) return { key: c.key, providerId: c.provider, modelId: bare };
    if (!c.credentialId) return null;
    return { key: c.key, providerId: c.provider, modelId: bare, credentialId: c.credentialId };
  };

  const stateFilters: { key: StateFilter; label: string }[] = [
    { key: 'ALL', label: `${t('guardrails.stateAll')} (${allItems.length})` },
    { key: 'OPEN', label: `${t('guardrails.stateTripped')} (${allItems.filter((c) => !isTakenDown(c) && effectiveState(c) === 'OPEN').length})` },
    { key: 'HALF_OPEN', label: `${t('guardrails.stateHalfOpen')} (${allItems.filter((c) => !isTakenDown(c) && effectiveState(c) === 'HALF_OPEN').length})` },
    { key: 'CLOSED', label: `${t('guardrails.stateHealthy')} (${allItems.filter((c) => !isTakenDown(c) && effectiveState(c) === 'CLOSED').length})` },
    // Takedowns are a management dimension, not a breaker state — their own tab.
    { key: 'TAKEDOWN', label: `${t('op.credentialDisabled')} (${allItems.filter(isTakenDown).length})` },
  ];

  /** The one card shape: a (model × credential) entry, label up front. */
  const renderModelCredentialCard = (c: ModelCredentialCard) => {
    const state = effectiveState(c);
    const isClosed = state === 'CLOSED';
    const isOpen = state === 'OPEN';
    const noRecord = !c.snap && !c.modelSnap;
    const borderColor = isOpen
      ? 'var(--accent-rose)'
      : state === 'HALF_OPEN'
        ? 'var(--accent-amber)'
        : 'var(--card-border)';
    const res = testResults[c.key];
    const pTest = cardTestTarget(c);
    const testing = pTest && testingIds.has(pTest.key);
    const cardTripped = !!c.snap && c.snap.state !== 'CLOSED';
    // The fold counts as a model-level takedown ONLY when IT was model-scoped:
    // a credential/model_credential sibling trip raises the same worst-state fold, and
    // showing it here would relabel that fault as a model outage.
    const modelTripped = isModelWideTrip(c);
    // Routable count (see routableCredentialsByModel): OPEN **and** takedown
    // both remove a credential from the pool. Badge fires exactly when the model is
    // one failure/takedown away from total outage.
    const routable = routableCredentialsByModel.get(c.modelId) ?? 0;
    const singlePoint = c.chainLen >= 2 && routable === 1;
    // The card's OWN tuple is the only truth: a sibling credential's trip or
    // the derived model fold never leaks counts/cooldowns onto this card.
    const statSnap = c.snap;
    const cooldown = effectiveCooldown(c);
    const tier = c.modelSnap?.tier;
    const boardTier = isBoardTier(tier) ? tier : null;
    const modelParts = modelRefParts(c.modelId);
    const modelName = modelNameById[c.modelId];
    const displayName = modelDisplayName(c.modelId, modelName);
    const provider = c.provider || modelParts.provider;
    return (
      <div
        key={c.key}
        style={{
          padding: '12px 14px',
          borderRadius: '8px',
          background: 'var(--bg-elev)',
          border: `1px solid ${borderColor}`,
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: CARD_MARK_GAP, minWidth: 0, flex: '1 1 auto' }}>
            {modelMark(c.modelId, modelName ?? '', CARD_MARK_SIZE)}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px', minWidth: 0, flex: '1 1 auto' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' }}>
                <span
                  style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', fontFamily: FONT_MONO, overflowWrap: 'anywhere' }}
                  // Name leads like every other catalog row — the model segment or its def
                  // name, never the provider prefix; the provider and credential share the
                  // caption line beneath it and the full id (the breaker's storage key)
                  // stays one hover away.
                  title={displayName ? `${c.modelId} · ${displayName}` : c.modelId}
                >
                  {displayName ?? modelParts.model}
                </span>
                {tier && (
                  // Pool-membership tag (ADR-0003): which `auto`/effort pool this
                  // model serves — rides the model name (the Sessions badge
                  // convention) instead of the action footer, so the badge reads
                  // as a model attribute. A known tier uses the shared colored
                  // tier micro-badge; an unexpected tier string prints verbatim.
                  boardTier ? (
                    <span
                      className={`badge ${TIER_BADGE[boardTier]}`}
                      style={{ fontSize: 'var(--text-2xs)', whiteSpace: 'nowrap', flexShrink: 0 }}
                      title={t('guardrails.tierBadge')}
                    >
                      {t(TIER_LABEL[boardTier])}
                    </span>
                  ) : (
                    <span
                      style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap', flexShrink: 0 }}
                      title={t('guardrails.tierBadge')}
                    >
                      {tier}
                    </span>
                  )
                )}
                {res && (
                  <span
                    style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', whiteSpace: 'nowrap', color: res.ok ? 'var(--accent-emerald)' : 'var(--accent-rose)' }}
                    title={res.ok ? `${res.latencyMs} ms` : res.error}
                  >
                    {res.ok ? `✓${fmtLatency(res.latencyMs ?? NaN)}` : '✗'}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexWrap: 'wrap' }}>
                {provider && <ProviderChip ns={provider} plain />}
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    minWidth: 0,
                    fontWeight: 'var(--font-semibold)',
                    color: 'var(--text-main)',
                  }}
                  // The row prints the credential NAME; its key hash prefix and masked
                  // key stay one hover away (the raw key never leaves the password-gated
                  // reveal route). An unmatched prefix has no name — the orphan contract
                  // falls back to `#prefix` and explains itself on hover.
                  title={
                    c.unmatched
                      ? t('guardrails.unmatchedHint')
                      : c.synthetic
                        ? c.maskedKey
                        : t('guardrails.keyHashBadge', { prefix: c.prefix }) + (c.maskedKey ? ` · ${c.maskedKey}` : '')
                  }
                >
                  <KeyRound size={ICON_SIZE['xs']} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--text-dim)' }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.label}</span>
                </span>
                {singlePoint && c.snap?.state !== 'OPEN' && (
                  // Model-level heads-up: after excluding THIS card's own tuple, the
                  // model is one failure away from total outage. Hidden only when the
                  // card's OWN tuple is OPEN (risk materialized; HALF_OPEN still
                  // routes and is exactly the danger window the badge exists for).
                  <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)', whiteSpace: 'nowrap' }} title={t('guardrails.singlePointTip')}>
                    {t('guardrails.singlePoint')}
                  </span>
                )}
                {c.suspect && (
                  <span style={{ display: 'inline-flex', color: 'var(--accent-rose)' }} title={t('op.credentialSuspectTip')}>
                    <AlertTriangle size={ICON_SIZE['xs']} />
                  </span>
                )}
                {c.disabled && (
                  <span style={{ display: 'inline-flex', color: 'var(--accent-rose)' }} title={c.disabledReason || t('op.credentialDisabledTip')}>
                    <Ban size={ICON_SIZE['xs']} />
                  </span>
                )}
              </div>
            </div>
          </div>
          <span
            className={`badge ${c.disabled || c.suspect ? 'badge-danger' : isClosed ? 'badge-success' : isOpen ? 'badge-danger' : 'badge-warning'}`}
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            title={
              c.disabled
                ? c.disabledReason || t('op.credentialDisabledTip')
                : c.suspect
                  ? t('op.credentialSuspectTip')
                  : noRecord
                    ? t('guardrails.noModelCredentialRecords')
                    : undefined
            }
          >
            {c.disabled ? t('op.credentialDisabled') : c.suspect ? t('op.credentialSuspectBadge') : stateLabel(state)}
          </span>
        </div>
        {/* Body rows share the content column beside the mark (the provider-card
            rail rule): reason, failures and actions never sit under the logo. */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginLeft: CARD_TEXT_COLUMN }}>

          {cardTripped && c.snap?.reason && (
            <div
              style={{
                fontSize: 'var(--text-xs)',
                color: c.snap.state === 'OPEN' ? 'var(--accent-rose)' : 'var(--accent-amber)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                lineHeight: 'var(--leading-snug)',
              }}
            >
              {statSnap?.category && (
                <span
                  className="badge badge-warning"
                  style={{ fontSize: 'var(--text-2xs)', marginRight: '6px', whiteSpace: 'nowrap' }}
                >
                  {categoryLabel(statSnap.category)}
                </span>
              )}
              {c.snap.scope && c.snap.scope !== 'model_credential' && (
                <span
                  className="badge badge-warning"
                  style={{ fontSize: 'var(--text-2xs)', marginRight: '6px', whiteSpace: 'nowrap' }}
                  title={t(SCOPE_LABEL_KEY[c.snap.scope])}
                >
                  {t(SCOPE_LABEL_KEY[c.snap.scope])}
                </span>
              )}
              {formatReason(c.snap.reasonCode, c.snap.reasonParams, c.snap.reason, t)}
            </div>
          )}
          {modelTripped && !cardTripped && c.modelSnap?.reason && (
            <div
              title={c.modelSnap.reason}
              style={{
                fontSize: 'var(--text-xs)',
                color: 'var(--text-dim)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                lineHeight: 'var(--leading-snug)',
              }}
            >
              {c.modelSnap?.category && (
                <span
                  className="badge badge-warning"
                  style={{ fontSize: 'var(--text-2xs)', marginRight: '6px', whiteSpace: 'nowrap' }}
                >
                  {categoryLabel(c.modelSnap.category)}
                </span>
              )}
              {t('guardrails.modelLevel')}: {formatReason(c.modelSnap.reasonCode, c.modelSnap.reasonParams, c.modelSnap.reason, t)}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
              <span>{t('guardrails.failures', { count: statSnap?.consecutiveFailures ?? 0 })}</span>
            </span>
            {cooldown > 0 && <span style={{ color: 'var(--accent-amber)', whiteSpace: 'nowrap' }}>{formatCooldown(cooldown)}</span>}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center', gap: '6px', minHeight: '26px', flexWrap: 'wrap', marginTop: 'auto' }}>
            {pTest && (
              <button
                className="btn btn-sm"
                style={{ whiteSpace: 'nowrap' }}
                disabled={isBusy}
                onClick={() => testOne(pTest)}
                title={c.synthetic ? undefined : t('op.credentialTestTip')}
              >
                {testing ? <Loader2 size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Zap size={ICON_SIZE['xs']} />}
                <span>{testing ? t('op.testing') : t('op.testBtn')}</span>
              </button>
            )}
            {cardTripped ? (
              <button
                className="btn btn-sm"
                disabled={resettingCard === c.key}
                onClick={() => handleRecoverCard(c)}
                title={c.snap?.scope ? t(SCOPE_LABEL_KEY[c.snap.scope]) : undefined}
              >
                <RotateCcw size={ICON_SIZE['xs']} />
                <span>
                  {resettingCard === c.key
                    ? t('guardrails.resetting')
                    : c.snap?.scope === 'model'
                      ? t('guardrails.resetModelLevel')
                      : c.snap?.scope === 'provider'
                        ? t('guardrails.resetProviderScope')
                        : c.snap?.scope === 'provider_credential'
                          ? t('guardrails.resetProviderCredentialScope')
                          : t('guardrails.resetOne')}
                </span>
              </button>
            ) : modelTripped ? (
              <button
                className="btn btn-sm"
                disabled={resettingModel === c.modelId}
                onClick={() => handleResetOne(c.modelId)}
                title={t('guardrails.modelLevel')}
              >
                <RotateCcw size={ICON_SIZE['xs']} />
                <span>{resettingModel === c.modelId ? t('guardrails.resetting') : t('guardrails.resetModelLevel')}</span>
              </button>
            ) : (
              <button
                className="btn btn-sm"
                onClick={() => openTripDialog(c)}
              >
                <Ban size={ICON_SIZE['xs']} />
                <span>{t('guardrails.tripOne')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* Circuit Breaker Matrix — observation only; rule editing lives on /breaker-rules.
          The roster counts ride in this card's header: the old two-card KPI strip cost
          ~120px of viewport plus a 24px gap and only restated these numbers one screen
          above the tiles it summarized. */}
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="card-title" style={{ flexWrap: 'wrap' }}>
            <ShieldAlert size={ICON_SIZE['lg']} color="var(--accent-rose)" />
            <span>{t('guardrails.title')}</span>
            {/* Same truth as the grid: the roster-driven model × credential
                tuples. The backend model-credential count only covers MATERIALIZED tuple
                breakers (lazy — created on first failure/action), so it would
                under-report and disagree with the tiles below. */}
            <span className="badge" style={{ ...STAT_BADGE, color: 'var(--text-muted)' }} title={t('guardrails.totalBreakers')}>
              {t('guardrails.modelCredentialSplit', { m: totalBreakers, p: allItems.length })}
            </span>
            {/* SAME filter as the breaker-open tab below (effectiveState): tuple truth
                plus operator takedowns. The model layer is a DERIVED fold of the
                same tuples — adding `openCount` counted one model-scope trip
                twice (once per model fold, once per tuple). */}
            <span
              className="badge"
              style={{ ...STAT_BADGE, color: openCards > 0 ? 'var(--accent-rose)' : 'var(--accent-emerald)' }}
              title={`${t('guardrails.openBreakers')}\n${openCards > 0 ? t('guardrails.openSubTripped') : t('guardrails.openSubSafe')}`}
            >
              {t('guardrails.stateTripped')} {openCards}
            </span>
            {halfOpenCards > 0 && (
              <span className="badge" style={{ ...STAT_BADGE, color: 'var(--accent-amber)' }} title={t('guardrails.stateHalfOpen')}>
                {t('guardrails.stateHalfOpen')} {halfOpenCards}
              </span>
            )}
            {modelCredentialOpen > 0 && (
              <span className="badge" style={{ ...STAT_BADGE, color: 'var(--accent-rose)' }}>
                {t('guardrails.modelCredentialTrippedSub', { n: modelCredentialOpen })}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '10px' }}>
            <Link
              className="btn btn-sm"
              to="/breaker-rules"
              title={t('guardrails.editRulesLink')}
              style={{ display: 'flex', alignItems: 'center', whiteSpace: 'nowrap' }}
            >
              <span>{t('guardrails.editRulesLink')}</span>
            </Link>
            <button className="btn btn-primary" onClick={handleResetAll} disabled={isResetting}>
              <RefreshCw size={ICON_SIZE['sm']} style={isResetting ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              <span>{isResetting ? t('guardrails.resetting') : t('guardrails.resetAll')}</span>
            </button>
          </div>
        </div>

        {/* Filter bar — provider / model / credential drill-downs (filterable Comboboxes) */}
        <div style={{ marginBottom: '12px', display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
          {providerFilterOptions.length > 0 && (
            <Combobox
              value={providerFilter}
              onChange={(v) => { setProviderFilter(v); setBreakerPage(1); }}
              options={providerFilterOptions}
              placeholder={t('guardrails.providerFilter')}
              clearable
              forceFilter
              style={{ fontSize: 'var(--text-sm)', padding: '7px 12px', minWidth: 160, width: 'auto', flexShrink: 0 }}
              panelMinWidth={260}
            />
          )}
          {modelFilterOptions.length > 0 && (
            <Combobox
              value={modelIdFilter}
              onChange={(v) => { setModelIdFilter(v); setBreakerPage(1); }}
              options={modelFilterOptions}
              placeholder={t('guardrails.modelFilter')}
              clearable
              forceFilter
              style={{ fontSize: 'var(--text-sm)', padding: '7px 12px', minWidth: 260, flex: '1 1 260px' }}
              panelMinWidth={320}
            />
          )}
          {credentialFilterOptions.length > 0 && (
            <Combobox
              value={credentialFilter}
              onChange={(v) => { setCredentialFilter(v); setBreakerPage(1); }}
              options={credentialFilterOptions}
              placeholder={t('guardrails.credentialFilter')}
              clearable
              forceFilter
              style={{ fontSize: 'var(--text-sm)', padding: '7px 12px', minWidth: 260, flex: '1 1 260px' }}
              panelMinWidth={280}
            />
          )}
        </div>

        {/* State Filter Chips */}
        <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
          {stateFilters.map(sf => (
            <button
              key={sf.key}
              className="btn btn-sm"
              onClick={() => { setStateFilter(sf.key); setBreakerPage(1); }}
              style={
                stateFilter === sf.key
                  ? { background: 'var(--btn-primary-bg)', color: 'var(--btn-primary-text)', borderColor: 'var(--btn-primary-bg)' }
                  : undefined
              }
            >
              {sf.label}
            </button>
          ))}
        </div>

        {/* Matrix Grid — every card is one model × credential identity */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '12px', flex: 1, minHeight: 0, overflowY: 'auto', alignContent: 'start' }}>
          {pagedItems.length > 0 ? (
            pagedItems.map(renderModelCredentialCard)
          ) : status && modelBreakers.length === 0 ? (
            <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-dim)', gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center' }}>
              <div>{t('guardrails.emptyMatrix')}</div>
              <Link className="btn" style={{ textDecoration: 'none' }} to="/providers">
                {t('guardrails.emptyMatrixCta')}
              </Link>
            </div>
          ) : (
            <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-dim)', gridColumn: '1 / -1' }}>
              {t('guardrails.noMatch')}
            </div>
          )}
        </div>
        <Pagination
          page={breakerPage}
          pageSize={breakerPageSize}
          total={filteredItems.length}
          onChange={setBreakerPage}
          pageSizeOptions={BREAKER_PAGE_SIZES}
          onPageSizeChange={(s) => { setBreakerPageSize(s); setBreakerPage(1); }}
        />
      </div>
      {tripCard ? (
        <Dialog
          title={t('guardrails.tripDialogTitle')}
          subtitle={(
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                {modelDisplayName(tripCard.modelId, modelNameById[tripCard.modelId])}
              </span>
              {tripCard.provider && <ProviderChip ns={tripCard.provider} plain />}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-main)', fontWeight: 'var(--font-semibold)' }}>
                <KeyRound size={ICON_SIZE['xs']} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--text-dim)' }} />
                <span>{tripCard.label}</span>
              </span>
            </span>
          )}
          onClose={closeTripDialog}
          closeLabel={t('common.close')}
          closeDisabled={trippingKey !== null}
          width={520}
          footerLeft={tripScope !== 'model' ? (
            <button
              className="btn btn-sm"
              disabled={resettingScope || trippingKey !== null}
              onClick={() => handleResetScope(tripCard)}
              title={t('guardrails.tripScopeTip')}
            >
              <RotateCcw size={ICON_SIZE['xs']} />
              <span>{resettingScope ? t('guardrails.resetting') : t('guardrails.resetScope')}</span>
            </button>
          ) : undefined}
          footerRight={(
            <>
              <button className="btn btn-sm" disabled={trippingKey !== null} onClick={closeTripDialog}>
                {t('guardrails.tripCancel')}
              </button>
              <button
                className="btn btn-sm btn-primary"
                disabled={trippingKey !== null}
                onClick={() => handleTrip(tripCard, tripDurationMs)}
              >
                <Ban size={ICON_SIZE['xs']} />
                <span>{t('guardrails.tripConfirm')}</span>
              </button>
            </>
          )}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('guardrails.tripScopeLabel')}
              </span>
              {/* Single-credential columns hide model_credential/provider_credential (they
                  collapse onto the model tuple) but keep provider — a host-level
                  takedown is a distinct blast radius even for a chainless provider. */}
              <span style={{ display: 'inline-flex' }}>
                <Combobox
                  value={tripScope}
                  onChange={(v) => setTripScope((TRIP_SCOPES as string[]).includes(v) ? (v as BreakerTripScope) : 'model')}
                  options={tripCard.chainLen >= 2 ? scopeOptions : scopeOptions.filter((o) => o.value === 'model' || o.value === 'provider')}
                  style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', width: '100%', maxWidth: 320 }}
                  panelMinWidth={210}
                />
              </span>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                {tripCard.chainLen >= 2 ? t('guardrails.tripScopeTip') : `${t('guardrails.singleCredHint')} ${t('guardrails.tripScopeTip')}`}
              </span>
              <span style={{ fontSize: 'var(--text-xs)', color: tripScope === 'model' ? 'var(--text-dim)' : 'var(--accent-amber)' }}>
                {t('guardrails.tripBlastRadius', { n: tripAffected })}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('guardrails.tripDurationLabel')}
              </span>
              <RadioGroup
                value={String(tripDurationMs)}
                onChange={(v) => setTripDurationMs(Number(v))}
                options={TRIP_PRESETS.map((p) => ({ value: String(p.ms), label: p.label }))}
                ariaLabel={t('guardrails.tripDurationLabel')}
              />
            </div>
            <input
              type="text"
              className="input"
              aria-label={t('guardrails.tripReasonPlaceholder')}
              style={{ fontSize: 'var(--text-sm)', padding: '6px 10px' }}
              placeholder={t('guardrails.tripReasonPlaceholder')}
              value={tripReason}
              onChange={(e) => setTripReason(e.target.value)}
            />
          </div>
        </Dialog>
      ) : null}
    </div>
  );
};
