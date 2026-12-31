import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AlertOctagon, Search, Inbox, Eraser, Trash2, Copy, Eye, ArrowRight, X, AlertCircle, KeyRound, Clock, LayoutGrid, ListFilter } from 'lucide-react';
import {
  api,
  type FailureEvent,
  type FailureErrorClass,
  type FailureEventRole,
  type FailureScopeBasis,
  type BreakerTripScope,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { Combobox } from '../components/Combobox';
import { InfoTip } from '../components/InfoTip';
import { SegGroup } from '../components/SegGroup';
import { ScrollTable, stickyBodyCell } from '../components/ScrollTable';
import { Drawer } from '../components/Drawer';
import { RefreshControl } from '../components/RefreshControl';
import { modelIdentityMark } from '../lib/model-options';

import { FONT_MONO } from '../lib/fonts';
import { copyToClipboard } from '../lib/clipboard';
import { ICON_SIZE } from '../lib/icon-size';
import { credentialDisplayName, credentialFallbackName } from '../lib/credential-name';
/**
 * Model-call failure observability — the "which model × credential
 * failed, and why" plane. Two sections over the same failure_events ledger
 * (backend observability/failure-events.ts): a per-model-credential aggregation
 * strip (total failed calls, cause breakdown, last seen) and the coalesced
 * event list itself. The model × credential tuple is the attribution unit the
 * breaker tuples and the quota ledger already use, so a dead credential inside
 * a healthy pool stays a distinct row instead of reading as "the model failed".
 * The ledger records
 * every failed upstream model call from the serving pool and the judge decision
 * layer; it is a bounded ring durably mirrored in traces.db, so it survives
 * restarts.
 */

const REFRESH_MS = 3000;
// Auto-refresh is a persisted preference, so a reader who pauses it keeps it
// paused across reloads (same convention as the captures tail toggle).
const AUTO_REFRESH_KEY = 'ocr.failures.autoRefresh';

/** One hue per diagnosed cause, so two causes that co-occur on one card never
 *  paint the distribution bar and the cause pills the same colour. The six
 *  causes read the `--fail-*` tokens (index.css): theme hues leveled into one
 *  chroma/lightness band with severity-ordered lightness, so the palette sits
 *  inside the console's teal/slate world, critical classes carry the weight,
 *  and the distribution bar still separates under CVD. MANUAL/UNKNOWN stay
 *  neutral — they are the absence of a diagnosis, not a cause. */
const CLASS_COLORS: Record<FailureErrorClass, string> = {
  QUOTA_EXHAUSTED: 'var(--fail-quota)',
  AUTHENTICATION_ERROR: 'var(--fail-auth)',
  RATE_LIMITED: 'var(--fail-rate)',
  SERVICE_UNAVAILABLE: 'var(--fail-service)',
  CLIENT_ERROR: 'var(--fail-client)',
  MANUAL: 'var(--text-muted)',
  UNKNOWN: 'var(--text-dim)',
  TIMEOUT: 'var(--fail-timeout)',
};

/** Blast radius the breaker applied (mirrors backend `TripScope`) — reuses the
 *  guardrails scope labels so both pages word the same radius the same way. */
const TRIP_SCOPE_KEY: Record<BreakerTripScope, string> = {
  model: 'guardrails.scopeModel',
  model_credential: 'guardrails.scopeModelCredential',
  provider_credential: 'guardrails.scopeProviderCredential',
  provider: 'guardrails.scopeProvider',
};

/** What resolved that radius: the classifier's diagnosis, a breaker rule
 *  override, or a multi-model 429 escalation (`trip.rateLimit.escalate`). */
const TRIP_BASIS_KEY: Record<FailureScopeBasis, string> = {
  classifier: 'failuresPage.tripBasisClassifier',
  rule: 'failuresPage.tripBasisRule',
  escalation: 'failuresPage.tripBasisEscalation',
};

/** Role is provenance (which layer emitted the row), not cause: it carries no
 *  hue, so the cause palette owns every colour on the page and a `serving` pill
 *  can no longer read as a `CLIENT_ERROR` pill (both used to be --accent). */
const ROLE_BADGE_STYLE: React.CSSProperties = {
  background: 'transparent',
  color: 'var(--text-muted)',
  border: '1px solid var(--divider)',
  maxWidth: '100%',
};

const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-sm)' };

/** Fixed column tracks, px. The MESSAGE column is deliberately absent: it is the
 *  one elastic track, so the table fills any window instead of always demanding a
 *  horizontal scroll (the fixed eight already exceed a laptop's content width).
 *  Its floor lives in `MESSAGE_MIN_W` — below that the two-line clamp would show
 *  a fragment — and beyond it the extra pixels go to the message, which is the
 *  only column whose content is lossy otherwise. The action column stays PINNED
 *  right (sticky) for the windows that still scroll. */
const COL_W = {
  time: 168,
  role: 96,
  model: 200,
  credential: 150,
  errorClass: 128,
  status: 78,
  actions: 114,
} as const;
const MESSAGE_MIN_W = 240;
const COL_MIN_WIDTH = Object.values(COL_W).reduce((sum, w) => sum + w, 0) + MESSAGE_MIN_W;

const TD: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'middle',
  whiteSpace: 'nowrap',
};

/** Same cell box, content centered — the at-a-glance columns (time, role,
 *  model, credential, cause, status) read as a centered ledger grid. */
const CENTER_TD: React.CSSProperties = { ...TD, textAlign: 'center' };

/** The drawer's main info is ONE bordered descriptions table (label / value
 *  cells), not a stack of label-over-value blocks: every value lives in a real
 *  cell, so a long model id or a `#prefix` wraps inside its own column instead
 *  of knocking the neighbouring cell out of alignment, and the whole panel
 *  reads as a single record rather than a loose grid. */
const DESC_CELL: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'top',
};
const DESC_LABEL: React.CSSProperties = {
  ...DESC_CELL,
  width: 92,
  whiteSpace: 'nowrap',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
  background: 'var(--chip-bg)',
};
const DESC_VALUE: React.CSSProperties = {
  ...DESC_CELL,
  fontSize: 'var(--text-sm)',
  color: 'var(--text-main)',
  wordBreak: 'break-word',
};

/** One descriptions row: an even number of label/value pairs. A lone pair
 *  takes the REST OF THE ROW (`colSpan={3}`) instead of leaving an empty
 *  phantom cell — a wrapped uuid has no business being squeezed into 1/4 of
 *  the width. */
const DescRow: React.FC<{ cells: Array<[React.ReactNode, React.ReactNode]> }> = ({ cells }) => (
  <tr>
    {cells.length === 1 ? (
      <>
        <td className="desc-label" style={DESC_LABEL}>
          {cells[0]![0]}
        </td>
        <td colSpan={3} style={DESC_VALUE}>
          {cells[0]![1]}
        </td>
      </>
    ) : (
      cells.map(([label, value], i) => (
        <React.Fragment key={i}>
          <td className="desc-label" style={i > 0 ? { ...DESC_LABEL, borderLeft: '1px solid var(--divider)' } : DESC_LABEL}>
            {label}
          </td>
          <td style={DESC_VALUE}>{value}</td>
        </React.Fragment>
      ))
    )}
  </tr>
);

const DescTable: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ border: '1px solid var(--divider)', borderRadius: 6, overflow: 'hidden' }}>
    <table className="desc-table" style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'auto' }}>
      <tbody>{children}</tbody>
    </table>
  </div>
);

/** The ledger stores the REGISTERED model id: some providers namespace it as
 *  `<provider>/<model>` (qoder → `qoder/dfmodel`), others do not. The drawer
 *  names the model × credential, so it always renders the qualified id — `qoder` alone is not
 *  a model, and a bare `dfmodel` without its provider is not one either. The
 *  list keeps exactly what the ledger recorded.
 */
function qualifiedModel(model: string, provider: string): string {
  const prefix = `${provider}/`;
  return model.startsWith(prefix) ? model : `${prefix}${model}`;
}

/** Absolute stamp for the detail drawer: a row inspected minutes after the
 *  fact must not read as "just now", and the ledger survives restarts. */
function fmtFullTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  // The ledger survives restarts — entries can age past midnight, so a
  // non-today row carries its date.
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`;
}

/** Event time-window presets (client-side: the ring is capped at 500 rows). */
const TIME_RANGES: Record<string, number> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

type FailureTab = 'overview' | 'events';
const FAILURE_TABS = ['overview', 'events'] as const;
type CredentialRef = Pick<FailureEvent, 'keyHashPrefix' | 'credentialLabel' | 'credentialMaskedKey' | 'credentialMachineLogin'>;
type FailureTarget = Pick<FailureEvent, 'model' | 'provider'> & CredentialRef;

interface FailureTargetAgg extends FailureTarget {
  key: string;
  total: number;
  classes: Partial<Record<FailureErrorClass, number>>;
  lastTs: number;
}

function failureTargetKey({ provider, model, keyHashPrefix }: FailureTarget): string {
  return JSON.stringify([provider, model, keyHashPrefix ?? '']);
}

export const FailuresPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [events, setEvents] = useState<FailureEvent[]>([]);
  const [activeTab, setActiveTab] = useState<FailureTab>('overview');
  const [eventTarget, setEventTarget] = useState<FailureTarget | null>(null);
  const [role, setRole] = useState('');
  const [errorClass, setErrorClass] = useState('');
  const [timeRange, setTimeRange] = useState('');
  const [q, setQ] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(() => {
    try {
      return localStorage.getItem(AUTO_REFRESH_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(0);
  const requestSeq = useRef(0);
  // Detail drawer holds the row ID, never a snapshot: the 3 s poll may coalesce
  // the row (×N grows, lastTs moves) or drop it (deleted / cleared). Resolving
  // from the live list keeps the panel truthful and closes it when the row is gone.
  const [detailId, setDetailId] = useState<string | null>(null);
  const detailEvent = useMemo(
    () => (detailId ? events.find((e) => e.id === detailId) ?? null : null),
    [detailId, events]
  );

  // A background poll is silent: it never spins the refresh button and never
  // stacks onto a read already in flight. Manual refreshes own the busy state.
  const loadData = useCallback(async (silent = false) => {
    if (silent && inFlightRef.current) return;
    inFlightRef.current++;
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const ev = await api.getFailureEvents();
      if (seq === requestSeq.current) {
        setEvents(ev.events);
        setError(null);
      }
    } catch (err: any) {
      if (seq === requestSeq.current) setError(err?.message || String(err));
    } finally {
      inFlightRef.current--;
      if (!silent && seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_REFRESH_KEY, autoRefresh ? '1' : '0');
    } catch {
      /* storage unavailable — the switch just won't persist */
    }
  }, [autoRefresh]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Polling stops while the tab is hidden and catches up as soon as it is
  // visible again, so a background tab neither wastes requests nor shows a
  // stale ledger on return.
  useEffect(() => {
    const onVisibility = () => {
      const visible = !document.hidden;
      setTabVisible(visible);
      if (visible && autoRefresh) void loadData(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [autoRefresh, loadData]);

  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => {
      void loadData(true);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible, loadData]);

  // Credential identity of the failed call: the operator's label (joined from
  // the provider's live chain by the GET route, like session rows), the fixed
  // machine-login name, else the masked key the operator pasted, else the
  // display-safe `#prefix` fingerprint. An absent prefix means no credential
  // could be attributed (chain-less provider, or the call failed before
  // selection) — the row is model-scope.
  const credentialCell = useCallback(
    (e: CredentialRef): string => {
      if (!e.keyHashPrefix) return '—';
      return credentialDisplayName(
        { label: e.credentialLabel, machineLogin: e.credentialMachineLogin },
        {
          unnamed: credentialFallbackName(
            { maskedKey: e.credentialMaskedKey, keyHashPrefix: e.keyHashPrefix },
            t('op.credentialUnnamed'),
          ),
          machineLogin: t('op.credentialMachineLogin'),
        },
      );
    },
    [t]
  );

  // Hover identity: the name (when labeled / machine login), the display-safe
  // masked key and the `#prefix` the ledger and rate-limit/quota surfaces key
  // on. The unnamed placeholder is omitted from the tooltip — the masked key
  // and prefix answer "which credential" on their own.
  const credentialTitle = useCallback(
    (e: CredentialRef): string => {
      if (!e.keyHashPrefix) return t('failuresPage.credentialUnattributed');
      const parts: string[] = [];
      const name = credentialDisplayName(
        { label: e.credentialLabel, machineLogin: e.credentialMachineLogin },
        { unnamed: t('op.credentialUnnamed'), machineLogin: t('op.credentialMachineLogin') },
      );
      if (name !== t('op.credentialUnnamed')) parts.push(name);
      if (e.credentialMaskedKey && !e.credentialMachineLogin) parts.push(e.credentialMaskedKey);
      parts.push(`#${e.keyHashPrefix}`);
      return parts.join(' · ');
    },
    [t]
  );

  const handleClear = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('failuresPage.clearConfirmTitle'),
      description: t('failuresPage.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('failuresPage.clear'),
    });
    if (!ok) return;
    try {
      await api.clearFailureEvents();
      toast.success(t('failuresPage.clearDone'));
      loadData();
    } catch (err: any) {
      toast.error(t('failuresPage.clearFailed') + ' ' + (err?.message || err));
    }
  }, [confirmDialog, toast, t, loadData]);

  // Single-event delete: optimistic row drop, refetch only on failure. No
  // confirm dialog — one bounded observability row (a coalesced ×N
  // observation dies whole, which is the intended unit).
  const handleRemove = useCallback(async (id: string) => {
    try {
      await api.deleteFailureEvent(id);
      requestSeq.current++;
      setEvents((prev) => prev.filter((e) => e.id !== id));
      setLoading(false);
    } catch (err: any) {
      toast.error(t('failuresPage.removeFailed') + ' ' + (err?.message || err));
      loadData();
    }
  }, [toast, t, loadData]);

  const copyDetailJson = useCallback(async () => {
    if (!detailEvent) return;
    const ok = await copyToClipboard(JSON.stringify(detailEvent, null, 2));
    if (ok) toast.success(t('failuresPage.detailCopied'));
    else toast.error(t('failuresPage.detailCopyFailed'));
  }, [detailEvent, toast, t]);

  const matches = useCallback(
    (e: FailureEvent): boolean => {
      if (role && e.role !== role) return false;
      if (errorClass && e.errorClass !== errorClass) return false;
      if (timeRange) {
        const span = TIME_RANGES[timeRange];
        if (span && Date.now() - e.lastTs > span) return false;
      }
      if (q) {
        const hay = `${e.model} ${e.provider} ${e.keyHashPrefix ?? ''} ${credentialCell(e)} ${e.message} ${e.sessionId ?? ''} ${e.status ?? ''}`.toLowerCase();
        if (!hay.includes(q.toLowerCase())) return false;
      }
      return true;
    },
    [role, errorClass, timeRange, q, credentialCell]
  );

  const filteredEvents = useMemo(() => events.filter(matches), [events, matches]);

  const tableEvents = useMemo(() => {
    if (!eventTarget) return filteredEvents;
    const selectedKey = failureTargetKey(eventTarget);
    return filteredEvents.filter((e) => failureTargetKey(e) === selectedKey);
  }, [eventTarget, filteredEvents]);

  // Both panels use the shared filters. The drill-down only narrows the ledger
  // so the overview remains a way to discover and select other targets.
  // Sort by total desc, then recency.
  const targetAggs = useMemo(() => {
    const byTarget = new Map<string, FailureTargetAgg>();
    for (const e of filteredEvents) {
      const key = failureTargetKey(e);
      let agg = byTarget.get(key);
      if (!agg) {
        agg = {
          key,
          model: e.model,
          provider: e.provider,
          keyHashPrefix: e.keyHashPrefix,
          credentialLabel: e.credentialLabel,
          credentialMaskedKey: e.credentialMaskedKey,
          credentialMachineLogin: e.credentialMachineLogin,
          total: 0,
          classes: {},
          lastTs: 0,
        };
        byTarget.set(key, agg);
      }
      agg.total += e.count;
      agg.classes[e.errorClass] = (agg.classes[e.errorClass] ?? 0) + e.count;
      if (e.lastTs > agg.lastTs) agg.lastTs = e.lastTs;
    }
    return [...byTarget.values()].sort((a, b) => b.total - a.total || b.lastTs - a.lastTs);
  }, [filteredEvents]);

  const classLabel = (c: FailureErrorClass): string => {
    switch (c) {
      case 'QUOTA_EXHAUSTED':
        return t('failuresPage.classQuota');
      case 'AUTHENTICATION_ERROR':
        return t('failuresPage.classAuth');
      case 'RATE_LIMITED':
        return t('failuresPage.classRate');
      case 'SERVICE_UNAVAILABLE':
        return t('failuresPage.classService');
      case 'CLIENT_ERROR':
        return t('failuresPage.classClient');
      case 'MANUAL':
        return t('failuresPage.classManual');
      case 'TIMEOUT':
        return t('failuresPage.classTimeout');
      default:
        return t('failuresPage.classUnknown');
    }
  };

  const roleLabel = (r: FailureEventRole): string =>
    r === 'serving'
      ? t('failuresPage.roleServing')
      : r === 'judge'
        ? t('failuresPage.roleJudge')
        : t('failuresPage.roleProbe');

  const presentClasses = useMemo(() => {
    const set = new Set<FailureErrorClass>(events.map((e) => e.errorClass));
    return [...set];
  }, [events]);

  // Outline pill (the shared `.badge-*` language): transparent fill, border
  // derived from the text hue — a tinted block beside every other page's
  // outline badges read as a noise patch in a dense table.
  const classBadge = (c: FailureErrorClass) => (
    <span
      className="badge"
      title={classLabel(c)}
      style={{
        background: 'transparent',
        color: CLASS_COLORS[c],
        border: `1px solid color-mix(in srgb, ${CLASS_COLORS[c]} 45%, transparent)`,
        maxWidth: '100%',
      }}
    >
      {/* The label ellipsizes inside the pill: the Cause column is narrow on
          purpose, and `.badge` is nowrap, so a long locale label (de-DE
          `Dienst nicht verfügbar`) must shorten instead of pushing the pill
          out of its cell. */}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{classLabel(c)}</span>
    </span>
  );

  const roleBadge = (r: FailureEventRole) => (
    <span className="badge" title={roleLabel(r)} style={ROLE_BADGE_STYLE}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{roleLabel(r)}</span>
    </span>
  );

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '12px', height: '100%', minHeight: 0 }}>
      <div style={{ flexShrink: 0 }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px', marginBottom: 0 }}>
          <div className="card-title">
            <AlertOctagon size={ICON_SIZE['lg']} color="var(--accent-amber)" />
            <span>{t('nav.failures')}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button className="btn btn-sm btn-danger" onClick={handleClear} disabled={events.length === 0}>
              <Eraser size={ICON_SIZE['xs']} />
              <span>{t('failuresPage.clear')}</span>
            </button>
            <RefreshControl
              autoRefresh={autoRefresh}
              onAutoRefreshChange={setAutoRefresh}
              autoLabel={t('failuresPage.autoRefresh')}
              autoHint={t('failuresPage.autoHint')}
              refreshLabel={t('failuresPage.refresh')}
              onRefresh={() => { void loadData(); }}
              loading={loading}
            />
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <div
        role="tablist"
        aria-label={t('nav.failures')}
        style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 12, background: 'var(--chip-bg)', border: '1px solid var(--card-border)' }}
        onKeyDown={(e) => {
          let nextTab: FailureTab;
          if (e.key === 'Home') nextTab = 'overview';
          else if (e.key === 'End') nextTab = 'events';
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') nextTab = activeTab === 'overview' ? 'events' : 'overview';
          else return;
          e.preventDefault();
          setActiveTab(nextTab);
          e.currentTarget.querySelector<HTMLButtonElement>(`#failures-tab-${nextTab}`)?.focus();
        }}
      >
        {FAILURE_TABS.map((tab) => (
          <button
            key={tab}
            id={`failures-tab-${tab}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            aria-controls={`failures-panel-${tab}`}
            tabIndex={activeTab === tab ? 0 : -1}
            className="page-tab"
            onClick={() => setActiveTab(tab)}
          >
            {tab === 'overview' ? <LayoutGrid size={ICON_SIZE['sm']} aria-hidden="true" /> : <ListFilter size={ICON_SIZE['sm']} aria-hidden="true" />}
            <span>{t(tab === 'overview' ? 'failuresPage.overviewTab' : 'failuresPage.eventsTitle')}</span>
          </button>
        ))}
        </div>
        <span style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          {t('failuresPage.shownOf', { shown: (activeTab === 'overview' ? filteredEvents : tableEvents).length, total: events.length })}
        </span>
      </div>
      <div style={{ flexShrink: 0 }}>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <SegGroup
            value={role}
            onChange={setRole}
            options={[
              { value: '', label: t('failuresPage.roleAll') },
              { value: 'serving', label: t('failuresPage.roleServing') },
              { value: 'judge', label: t('failuresPage.roleJudge') },
            ]}
          />
          <Combobox
            value={errorClass}
            onChange={setErrorClass}
            options={[
              { value: '', label: t('failuresPage.classAll') },
              ...presentClasses.map((c) => ({ value: c, label: classLabel(c) })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '160px' }}
          />
          <div style={{ position: 'relative', flex: 1, minWidth: '180px', maxWidth: '320px' }}>
            <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '8px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
            <input
              className="input"
              style={{ width: '100%', fontSize: 'var(--text-sm)', padding: '5px 10px 5px 26px' }}
              aria-label={t('failuresPage.searchPlaceholder')}
              placeholder={t('failuresPage.searchPlaceholder')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <InfoTip text={t('failuresPage.ledgerHint')} />
          <Combobox
            value={timeRange}
            onChange={setTimeRange}
            options={[
              { value: '', label: t('failuresPage.timeAll') },
              { value: '5m', label: t('failuresPage.time5m') },
              { value: '1h', label: t('failuresPage.time1h') },
              { value: '24h', label: t('failuresPage.time24h') },
              { value: '7d', label: t('failuresPage.time7d') },
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '130px', marginLeft: 'auto' }}
          />
        </div>
        {error && (
          <div role="alert" style={{ marginTop: '8px', color: 'var(--accent-rose)', fontSize: 'var(--text-sm)' }}>{error}</div>
        )}
      </div>

      <div
        id="failures-panel-overview"
        role="tabpanel"
        aria-labelledby="failures-tab-overview"
        hidden={activeTab !== 'overview'}
        tabIndex={0}
        style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto' }}
      >
        {activeTab === 'overview' && <>
          <div className="card-header"><div className="card-title">{t('failuresPage.byModelCredentialTitle')}</div></div>
          {targetAggs.length === 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '18px' }}>
              <Inbox size={ICON_SIZE['xl']} />
              <span>{events.length === 0 ? t('failuresPage.eventsEmpty') : t('failuresPage.filterEmpty')}</span>
            </div>
          ) : (
            <div className="failure-target-grid">
              {targetAggs.map((agg) => {
                const allCauses = (Object.entries(agg.classes) as Array<[FailureErrorClass, number]>)
                  .sort(([, a], [, b]) => b - a);
                const causes = allCauses.slice(0, 3);
                const dominantColor = CLASS_COLORS[causes[0]?.[0] ?? 'UNKNOWN'];
                return (
                  <button
                    key={agg.key}
                    type="button"
                    className="failure-target-card"
                    style={{ '--target-color': dominantColor } as React.CSSProperties}
                    onClick={() => {
                      setEventTarget(agg);
                      setActiveTab('events');
                      document.getElementById('failures-tab-events')?.focus();
                    }}
                  >
                    <span className="failure-target-head">
                      {modelIdentityMark(agg.model, agg.provider, 18)}
                      <span className="failure-target-model" title={agg.model}>{agg.model}</span>
                      <ArrowRight size={ICON_SIZE['sm']} aria-hidden="true" className="failure-target-arrow" />
                    </span>
                    <span className="failure-target-meta">
                      <span
                        className={`failure-target-cred${agg.keyHashPrefix ? '' : ' is-unattributed'}`}
                        title={credentialTitle(agg)}
                      >
                        <KeyRound size={ICON_SIZE['xs']} aria-hidden="true" />
                        <span>{agg.keyHashPrefix ? credentialCell(agg) : t('failuresPage.credentialUnattributed')}</span>
                      </span>{' '}
                      <span className="failure-target-last" title={fmtFullTime(agg.lastTs)}>
                        <Clock size={ICON_SIZE['xs']} aria-hidden="true" />
                        <span>{t('failuresPage.cardLastSeen', { time: fmtTime(agg.lastTs) })}</span>
                      </span>
                    </span>
                    <span className="failure-target-metric">
                      <span className="failure-target-total" title={t('failuresPage.cardTotal', { n: agg.total })}>
                        <span className="failure-target-icon">
                          <AlertCircle size={ICON_SIZE['sm']} aria-hidden="true" />
                        </span>
                        <span className="failure-target-total-text">{t('failuresPage.cardTotal', { n: agg.total })}</span>
                      </span>
                    </span>
                    <span className="failure-target-bar" aria-hidden="true">
                      {allCauses.map(([c, n]) => (
                        <span key={c} style={{ width: `${(n / agg.total) * 100}%`, background: CLASS_COLORS[c] }} />
                      ))}
                    </span>
                    <span className="failure-target-causes">
                      {causes.map(([c, n]) => (
                        <span
                          key={c}
                          className="failure-target-cause"
                          style={{ '--cause-color': CLASS_COLORS[c] } as React.CSSProperties}
                        >
                          <span>{classLabel(c)}</span>
                          <span className="failure-target-cause-n">×{n}</span>
                        </span>
                      ))}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </>}
      </div>

      <div
        id="failures-panel-events"
        role="tabpanel"
        aria-labelledby="failures-tab-events"
        hidden={activeTab !== 'events'}
        tabIndex={0}
        style={{ display: activeTab === 'events' ? 'flex' : 'none', flexDirection: 'column', flex: '1 1 0', minHeight: 0 }}
      >
        {activeTab === 'events' && <>
        {eventTarget && (
          <div style={{ marginBottom: '12px' }}>
            <button
              type="button"
              className="btn btn-sm"
              aria-label={`${t('usage.clearFilter')}: ${eventTarget.model} ${eventTarget.keyHashPrefix ? credentialCell(eventTarget) : t('failuresPage.credentialUnattributed')}`}
              title={t('usage.clearFilter')}
              onClick={() => {
                setEventTarget(null);
                document.getElementById('failures-panel-events')?.focus();
              }}
              style={{ ...MONO, maxWidth: '100%' }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {eventTarget.model} · {eventTarget.keyHashPrefix ? credentialCell(eventTarget) : t('failuresPage.credentialUnattributed')}
              </span>
              <X size={ICON_SIZE['xs']} aria-hidden="true" style={{ flexShrink: 0 }} />
            </button>
          </div>
        )}
        <ScrollTable
          fill
          columns={[
            { key: 'time', label: t('failuresPage.colTime'), width: COL_W.time },
            { key: 'role', label: t('failuresPage.colRole'), width: COL_W.role, align: 'center' },
            { key: 'model', label: t('failuresPage.colModel'), width: COL_W.model, align: 'center' },
            { key: 'credential', label: t('failuresPage.colCredential'), width: COL_W.credential, align: 'center' },
            { key: 'class', label: t('failuresPage.colClass'), width: COL_W.errorClass, align: 'center' },
            { key: 'status', label: t('failuresPage.colStatus'), width: COL_W.status, align: 'center' },
            { key: 'message', label: t('failuresPage.colMessage') },
            {
              key: 'actions',
              label: t('failuresPage.colActions'),
              width: COL_W.actions,
              align: 'center',
              sticky: 'right',
            },
          ]}
          minWidth={COL_MIN_WIDTH}
          headCellStyle={{ padding: '6px 10px' }}
          empty={
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
              <Inbox size={ICON_SIZE['3xl']} />
              <span>{events.length === 0 ? t('failuresPage.eventsEmpty') : t('failuresPage.filterEmpty')}</span>
            </div>
          }
        >
          {tableEvents.map((e) => (
            <tr
              key={e.id}
              onClick={() => setDetailId(e.id)}
              style={{ cursor: 'pointer' }}
            >
              <td style={{ ...TD, ...MONO }}>
                {/* The count must never be pushed out by a dated stamp: the
                    time ellipsizes, ×N stays whole (a clipped "×1…" reads as a
                    different number, and a spilling one painted over the Role
                    column). */}
                <span style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={fmtFullTime(e.lastTs)}>
                    {fmtTime(e.lastTs)}
                  </span>
                  {e.count > 1 && (
                    <span style={{ flex: '0 0 auto', color: 'var(--text-muted)' }}>×{e.count}</span>
                  )}
                </span>
              </td>
              <td style={{ ...CENTER_TD, overflow: 'hidden' }}>{roleBadge(e.role)}</td>
              <td style={{ ...CENTER_TD, ...MONO, overflow: 'hidden', textOverflow: 'ellipsis' }} title={e.model}>
                <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', minWidth: 0 }}>
                  {modelIdentityMark(e.model, e.provider)}
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {e.model}
                  </span>
                </span>
              </td>
              <td
                style={{ ...CENTER_TD, ...MONO, overflow: 'hidden', textOverflow: 'ellipsis', color: e.keyHashPrefix ? undefined : 'var(--text-dim)' }}
                title={credentialTitle(e)}
              >
                {credentialCell(e)}
              </td>
              <td style={{ ...CENTER_TD, overflow: 'hidden' }}>{classBadge(e.errorClass)}</td>
              <td style={{ ...CENTER_TD, ...MONO }}>{e.status ?? '—'}</td>
              {/* Session is NOT a column: nine columns already squeezed the
                  message out of the window, and the session id is a detail-lens
                  field (the drawer shows it, the search box still matches it). */}
              {/* The CLAMP only works if the cell may wrap: TD carries
                  `whiteSpace: nowrap` for the one-line columns, so the
                  message cell restores normal wrapping (a badge-style nowrap
                  here truncated the message to ONE clipped line). */}
              <td style={{ ...TD, color: 'var(--text-dim)', whiteSpace: 'normal' }} title={e.message}>
                <div style={{ ...MONO, wordBreak: 'break-all', lineHeight: 'var(--leading-loose)', padding: '4px 0', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {e.message}
                </div>
              </td>
              {/* One PINNED action column: view / copy / delete live in a single
                  sticky cell — two sticky cells would both sit at right:0 and
                  overlap, and one column is the row's whole click surface. The
                  eye exists because row-click alone is an invisible affordance
                  (the SessionsPage precedent). */}
              <td style={{ ...stickyBodyCell, ...TD, padding: '6px 8px' }}>
                <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px' }}>
                  <button
                    className="btn btn-xs btn-icon"
                    title={t('failuresPage.detailOpen')}
                    style={{ color: 'var(--text-dim)' }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setDetailId(e.id);
                    }}
                  >
                    <Eye size={ICON_SIZE['xs']} />
                  </button>
                  <button
                    className="btn btn-xs btn-icon"
                    title={t('failuresPage.copyMessage')}
                    style={{ color: 'var(--text-dim)' }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      void copyToClipboard(e.message).then((ok) =>
                        ok ? toast.success(t('failuresPage.messageCopied')) : toast.error(t('failuresPage.messageCopyFailed')),
                      );
                    }}
                  >
                    <Copy size={ICON_SIZE['xs']} />
                  </button>
                  <button
                    className="btn btn-xs btn-icon"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      handleRemove(e.id);
                    }}
                    title={t('failuresPage.removeRow')}
                    style={{ color: 'var(--text-dim)' }}
                  >
                    <Trash2 size={ICON_SIZE['xs']} />
                  </button>
                </span>
              </td>
            </tr>
          ))}
        </ScrollTable>
        </>}
      </div>

      {/* Detail lens: read-only, rendered from the SAME FailureEvent object the
          row renders — no second fetch, so the panel cannot drift from the
          ledger, and it carries the one thing the table must truncate: the
          full error message. Breaker / quota / rate-limit state is deliberately
          NOT duplicated here; those planes own their own surfaces. */}
      {detailEvent && (
        <Drawer
          title={
            <>
              <span>{t('failuresPage.detailTitle')}</span>
              {/* The event id earns its place in the HEADING rather than as a
                  descriptions field: it is the record's handle (the delete route
                  takes it), and here it costs no table row. */}
              <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-md)', color: 'var(--text-dim)' }}>
                {' - '}
                {detailEvent.id}
              </span>
            </>
          }
          subtitle={
            <span style={{ ...MONO, color: 'var(--text-dim)', display: 'inline-flex', alignItems: 'center', gap: '6px', maxWidth: '100%', minWidth: 0 }}>
              {modelIdentityMark(qualifiedModel(detailEvent.model, detailEvent.provider), detailEvent.provider)}
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {qualifiedModel(detailEvent.model, detailEvent.provider)}
              </span>
              {' '}
              <span style={{ flexShrink: 0 }}>{credentialCell(detailEvent)}</span>
            </span>
          }
          onClose={() => setDetailId(null)}
          closeLabel={t('failuresPage.detailClose')}
          width="min(660px, 94vw)"
          footer={
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button className="btn" onClick={() => void copyDetailJson()}>
                <Copy size={ICON_SIZE['xs']} />
                <span>{t('failuresPage.detailCopyJson')}</span>
              </button>
              <button
                className="btn"
                onClick={() => {
                  const id = detailEvent.id;
                  setDetailId(null);
                  void handleRemove(id);
                }}
                title={t('failuresPage.removeRow')}
                style={{ color: 'var(--text-dim)' }}
              >
                <Trash2 size={ICON_SIZE['xs']} />
                <span>{t('failuresPage.detailDelete')}</span>
              </button>
            </div>
          }
        >
          <DescTable>
            <DescRow
              cells={[
                [t('failuresPage.colRole'), roleBadge(detailEvent.role)],
                [t('failuresPage.colClass'), classBadge(detailEvent.errorClass)],
              ]}
            />
            <DescRow
              cells={[
                [t('failuresPage.colStatus'), <span style={MONO}>{detailEvent.status ?? '—'}</span>],
                [t('failuresPage.detailOccurrences'), <span style={MONO}>×{detailEvent.count}</span>],
              ]}
            />
            <DescRow
              cells={[
                [t('failuresPage.detailProvider'), <span style={MONO}>{detailEvent.provider}</span>],
                [
                  t('failuresPage.colCredential'),
                  <span style={MONO} title={credentialTitle(detailEvent)}>
                    {detailEvent.keyHashPrefix ? credentialCell(detailEvent) : t('failuresPage.credentialUnattributed')}
                  </span>,
                ],
              ]}
            />
            <DescRow
              cells={[
                [t('failuresPage.detailFirstSeen'), <span style={MONO}>{fmtFullTime(detailEvent.ts)}</span>],
                [t('failuresPage.detailLastSeen'), <span style={MONO}>{fmtFullTime(detailEvent.lastTs)}</span>],
              ]}
            />
            <DescRow cells={[[t('failuresPage.colSession'), <span style={MONO}>{detailEvent.sessionId ?? '—'}</span>]]} />
            {/* Blast radius + why (ADR-0004): the ledger carries the breaker's
                verdict so an operator can tell a single-model cooldown from a
                provider-credential-wide one, and a classifier verdict from a rule
                override or a multi-model 429 escalation. Absent when the
                attempt never reached the breaker. */}
            {detailEvent.tripScope && (
              <DescRow
                cells={[
                  [
                    t('failuresPage.detailBreakerVerdict'),
                    <span style={MONO}>{t(TRIP_SCOPE_KEY[detailEvent.tripScope])}</span>,
                  ],
                  [
                    t('failuresPage.detailBreakerWhy'),
                    <span style={MONO}>
                      {detailEvent.tripBasis ? t(TRIP_BASIS_KEY[detailEvent.tripBasis]) : '—'}
                    </span>,
                  ],
                ]}
              />
            )}
            {/* The message is the payload the ledger exists to keep (complete
                redacted upstream error, up to 16 KiB) and the one thing the
                table must truncate — so it is a full-width row of the SAME
                table, not a detached box. */}
            <tr>
              <td className="desc-label" style={DESC_LABEL}>
                {t('failuresPage.colMessage')}
              </td>
              <td colSpan={3} style={{ ...DESC_VALUE, padding: 0 }}>
                <div
                  style={{
                    ...MONO,
                    padding: '10px 12px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    lineHeight: 'var(--leading-loose)',
                    maxHeight: '40vh',
                    overflow: 'auto',
                    userSelect: 'text',
                  }}
                >
                  {detailEvent.message}
                </div>
              </td>
            </tr>
          </DescTable>
        </Drawer>
      )}
    </div>
  );
};
