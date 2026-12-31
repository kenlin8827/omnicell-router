import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { providerLogoSources } from '../components/ProviderLogo';
import { logoPlateStyle } from '../lib/logo-plate';
import { Link, useSearchParams } from 'react-router-dom';
import { Key, Check, RefreshCw, Trash2, Plug, Plus, Cpu, Zap, Upload, Download, AlertTriangle, Pencil, Unplug, Clock, ShieldAlert, Ban, PowerOff, Power, Copy, Gauge, GripVertical, ArrowUpToLine, ArrowUp, ArrowDown, ListOrdered, RotateCcw, CloudDownload } from 'lucide-react';
import {
  opencodeApi,
  api,
  type OpenCodeProviderView,
  type OpenCodeCatalogProvider,
  type CredentialStoreStatus,
  type CredentialStoreKind,
  type CredentialStoreCapabilities,
  type CredentialStoreDegradedCode,
  type CredentialExcludedReasonCode,
  type SyncPreconditionCode,
  type CredentialSyncClientView,
  type CredentialSyncOutcome,
  type CredentialMeta,
  type CredentialHealth,
  type CredentialWriteReasonCode,
  type CredentialRevealReasonCode,
  type RateLimitSnapshotEntry,
  type CredentialQuotaView,
  type QuotaWindow,
  type ProtocolVocabularyEntry,
  COOLDOWN_ONLY_RULE,
  type ProtocolPresenceMap,
  type PluginAuthType,
} from '../lib/api';
import { CREDENTIAL_WEIGHT_MAX, DEFAULT_PROVIDER_PROTOCOL, PROVIDER_LOGO_MAX_BYTES } from '../lib/defaults';
import { pickLogoFile } from '../lib/logo-pick';
import { isDesktopShell } from '../lib/download';
import { moveProviderToPriority, normalizeProviderPriority, readProviderPriority, writeProviderPriority } from '../lib/provider-priority';
import {
  LimitsEditor,
  compileLimitDrafts,
  draftFromRule,
  ruleLabel,
  ruleText,
  type LimitDraft,
} from '../components/RateLimitEditor';
import { ProviderModelsDialog } from '../components/ProviderModelsDialog';
import { SearchInput } from '../components/SearchInput';
import { Dialog } from '../components/Dialog';
import { ScrollTable, type ScrollTableColumn } from '../components/ScrollTable';
import { AddCredentialDialog } from '../components/AddCredentialDialog';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { Combobox } from '../components/Combobox';
import { Pagination } from '../components/Pagination';
import { EgressIcon } from '../components/EgressIcon';
import { Switch } from '../components/Switch';
import { InfoTip } from '../components/InfoTip';
import { SecretInput } from '../components/SecretInput';
import { useModelTest } from '../lib/useModelTest';
import { fmtLatency } from '../lib/format';
import { byWindowClass, headlineWindow } from '../lib/quotaRank';
import { quotaUnitLabel } from '../lib/quota-unit';
import { quotaWindowLabel } from '../lib/quota-window-label';
import { QUOTA_SNAPSHOT_POLL_MS } from '../lib/useQuotaOverview';
import { FALLBACK_PROTOCOL_VOCABULARY } from '../lib/protocol-vocabulary';
import { failureCaption } from '../lib/quotaFailure';

import { FONT_MONO } from '../lib/fonts';
import { copyToClipboard } from '../lib/clipboard';
import { credentialDisplayName, credentialFallbackName } from '../lib/credential-name';
import { ICON_SIZE } from '../lib/icon-size';
/** Shared provider display sort: localized display name A→Z (case-insensitive),
 *  falling back to the id when a row carries no display name (def-only
 *  providers often have no `name`), with id as the stable tiebreak. Both the
 *  Connected tab and the catalog "All" tab render through this — the raw wire
 *  orders (providers.json write order, models.dev source order) carry no
 *  meaning for finding a provider. */
const byDisplayName = (a: { id: string; name?: string }, b: { id: string; name?: string }): number =>
  (a.name ?? a.id).localeCompare(b.name ?? b.id, undefined, { sensitivity: 'base' }) ||
  a.id.localeCompare(b.id);
// Nested-card surface (bg/border/radius/padding) is the global .sub-card
// class in index.css — single source of truth across all pages and themes.
const cardFlex: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
};

const CATALOG_PAGE_SIZE = 20;
const CONNECTED_PAGE_SIZE = 12;
// Perceptible-click floor: a fast local API would otherwise spin for <100ms and
// look like nothing happened. Data renders as soon as it lands; only the button
// state release stretches to this floor. 1000ms+ was rejected as sluggish.
const MIN_SPIN_MS = 400;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const CONNECTED_PAGE_SIZES = [12, 24, 48];
const CATALOG_PAGE_SIZES = [10, 20, 50, 100, 200];


/** One editable header row (2-column editor state). */
interface HeaderRow {
  name: string;
  value: string;
}
const rowsToHeaders = (rows: HeaderRow[]): Record<string, string> | undefined => {
  const h: Record<string, string> = {};
  for (const r of rows) {
    const k = r.name.trim();
    const v = r.value.trim();
    if (k && v) h[k] = v;
  }
  return Object.keys(h).length > 0 ? h : undefined;
};
const headersToRows = (headers?: Record<string, string>): HeaderRow[] =>
  Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));

/** Two-column header rows editor: name | value | remove, plus an add-row
 *  affordance. Blank rows are ignored on serialize. */
const HeadersEditor: React.FC<{
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  disabled?: boolean;
}> = ({ rows, onChange, disabled }) => {
  const { t } = useI18n();
  const setRow = (i: number, patch: Partial<HeaderRow>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {rows.map((r, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr) auto', gap: 6, alignItems: 'center' }}>
          <input
            className="input"
            style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
            placeholder={t('op.headerNamePh')}
            value={r.name}
            disabled={disabled}
            onChange={e => setRow(i, { name: e.target.value })}
          />
          <input
            className="input"
            style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
            placeholder={t('op.headerValuePh')}
            value={r.value}
            disabled={disabled}
            onChange={e => setRow(i, { value: e.target.value })}
          />
          <button
            className="btn btn-sm"
            style={{ color: 'var(--accent-rose)', flexShrink: 0 }}
            disabled={disabled}
            title={t('op.headerRemove')}
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
          >
            <Trash2 size={ICON_SIZE['xs']} />
          </button>
        </div>
      ))}
      <div>
        <button className="btn btn-sm" disabled={disabled} onClick={() => onChange([...rows, { name: '', value: '' }])}>
          <Plus size={ICON_SIZE['xs']} />
          <span>{t('op.headerAdd')}</span>
        </button>
      </div>
    </div>
  );
};

/** Live input mask for the custom-provider id field. Mirrors the backend wire
 *  contract `isValidProviderId` (backend/src/opencode/user-config.ts):
 *  lowercase slug over [a-z0-9._-] with a leading letter/digit. Stripping and
 *  lowercasing on keystroke (paste included) means the field can only hold a
 *  rule-conforming id - the user always sees exactly what will be stored. */
const normalizeProviderIdInput = (raw: string): string =>
  raw.toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '');

/** Wait for the URL/key field to SETTLE before dialing: a probe per keystroke would
 *  be three requests per character, and a half-typed host answers nothing useful. */
const PROTOCOL_DETECT_DEBOUNCE_MS = 900;
/** A verdict is a clickable chip, never an auto-edit of the declaration. */
const detectChipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '1px 7px',
  borderRadius: 999,
  border: '1px solid var(--card-border)',
  background: 'var(--chip-bg)',
  color: 'var(--accent)',
  fontSize: 'var(--text-2xs)',
  cursor: 'pointer',
};

/** Custom-provider form cell: a real label sits above the control and the
 *  placeholder is free to show an example — a typed field must not lose its
 *  identity when its placeholder disappears.
 *
 *  A field's `hint` rides an InfoTip BESIDE its label, never as a text line
 *  under the control (same rule as components/EngineProfileFields.tsx): this
 *  form is one dense grid, and a per-field explanation row doubles its height
 *  for no gained comprehension. Nothing here is syntax the operator types
 *  against — the id input normalizes, the protocol list is a dropdown — so no
 *  hint has to stay readable while typing. */
const FormField: React.FC<{ label: string; required?: boolean; hint?: string; style?: React.CSSProperties; children: React.ReactNode }> = ({ label, required, hint, style, children }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, ...style }}>
    <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      {label}
      {required && <span style={{ color: 'var(--accent-rose)', marginLeft: 3 }} aria-hidden>*</span>}
      {hint && <InfoTip text={hint} />}
    </span>
    {children}
  </div>
);

/** Provider logo on the theme-resolved plate, unfiltered (see index.css):
 *  white tile under dark themes, no fill on light cards. Bundled official
 *  glyph first, catalog/plugin logo next, accent monogram chip last (source
 *  chain: lib/provider-logos + catalog). */
const ProviderLogo: React.FC<{ id: string; logo?: string; size?: number }> = ({ id, logo, size = 28 }) => {
  const sources = providerLogoSources(id, logo);
  const [step, setStep] = useState(0);
  useEffect(() => setStep(0), [id, logo]);
  const src = sources[step];
  const chip = logoPlateStyle(size);
  if (!src) {
    return (
      <div style={{ ...chip, background: 'var(--logo-letter-bg)' }}>
        <span
          style={{
            fontWeight: 'var(--font-semibold)',
            fontSize: size * 0.52,
            color: 'var(--logo-letter-ink)',
            textTransform: 'uppercase',
            lineHeight: 'var(--leading-none)',
          }}
        >
          {id.slice(0, 1)}
        </span>
      </div>
    );
  }
  return (
    <div style={chip}>
      <img
        src={src}
        alt={id}
        width={Math.round(size * 0.88)}
        height={Math.round(size * 0.88)}
        onError={() => setStep((s) => s + 1)}
        style={{ objectFit: 'contain' }}
        loading="lazy"
      />
    </div>
  );
};

/** Image-file picker for the logo fields: a LABEL wrapping a real
 *  hidden `<input type=file>`. Clicking the label opens the chooser
 *  natively — a detached input + programmatic `.click()` opens no
 *  chooser at all inside the desktop WebView2 shell. The input
 *  resets after each pick so selecting the SAME file again
 *  re-fires change. */
const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon';
const LogoPickLabel: React.FC<{
  onPick: (file: File) => void;
  disabled?: boolean;
  title?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}> = ({ onPick, disabled, title, style, children }) => {
  if (isDesktopShell()) {
    // Remote console in the desktop shell: the engine swallows
    // the <input type=file> chooser — pick through the native
    // dialog (logo-pick.ts).
    return (
      <button
        type="button"
        className="btn btn-sm"
        title={title}
        disabled={disabled}
        style={{ cursor: disabled ? 'default' : 'pointer', ...style }}
        onClick={() => void pickLogoFile().then((f) => { if (f) onPick(f); })}
      >
        {children}
      </button>
    );
  }
  return (
    <label
      className="btn btn-sm"
      title={title}
      style={{ cursor: disabled ? 'default' : 'pointer', ...style }}
    >
      <input
        type="file"
        accept={LOGO_ACCEPT}
        disabled={disabled}
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) onPick(file);
        }}
      />
      {children}
    </label>
  );
};

/** Create-form logo preview: the picked file as an object URL (revoked
 *  on change), or the empty letter chip when nothing is picked yet.
 *  Once created, the def's real mark renders through `ProviderLogo`. */
const LogoChipPreview: React.FC<{ file: File | null; size?: number }> = ({ file, size = 28 }) => {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) {
      setUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  const chip = logoPlateStyle(size);
  if (!url) return <div style={{ ...chip, background: 'var(--logo-letter-bg)' }} />;
  return (
    <div style={chip}>
      <img
        src={url}
        alt=""
        width={Math.round(size * 0.88)}
        height={Math.round(size * 0.88)}
        style={{ objectFit: 'contain' }}
      />
    </div>
  );
};

// Outline badges: transparent fill, border derived from the text hue (the
// bg param is legacy at call sites — kept for signature stability).
// whiteSpace: nowrap — a pill never breaks mid-text (CJK allows a break
// between any two characters); squeezed badges wrap as whole units instead.
const badgeStyle = (color: string, _bg: string): React.CSSProperties => ({
  background: 'transparent',
  color,
  fontSize: 'var(--text-2xs)',
  fontWeight: 'var(--font-semibold)',
  padding: '2px 8px',
  borderRadius: '99px',
  border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
  whiteSpace: 'nowrap',
});

type TFn = (path: string, params?: Record<string, string | number>) => string;


/** Provider-takedown marker: a FILLED pill (the meta chips stay outline-only)
 *  so a disabled provider card reads as out of service at a glance, not just
 *  by reading a small label among the identity chips. */
const takedownBadgeStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  alignSelf: 'flex-start',
  background: 'color-mix(in srgb, var(--accent-rose) 14%, transparent)',
  color: 'var(--accent-rose)',
  border: '1px solid color-mix(in srgb, var(--accent-rose) 45%, transparent)',
  borderRadius: '99px',
  padding: '2px 9px',
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-semibold)',
  lineHeight: 'var(--leading-tight)',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

/** One card footer geometry for every card: the utility triad is ALWAYS the
 *  chip row's trailing pair (edit / takedown / delete live at the same corner
 *  on every card at every width), with the action row below it. The old
 *  measured fit moved the triad between rows per card and per viewport, so
 *  sibling cards disagreed with each other and a resize shuffled controls. */
/** Relative "last synced" label (just now / N min ago / …) — "never" when absent. */
const syncTimeAgo = (ts: number | undefined, t: TFn): string => {
  if (!ts) return t('op.syncNever');
  const diff = Date.now() - ts;
  if (diff < 60_000) return t('op.syncJustNow');
  if (diff < 3_600_000) return t('op.syncMinutesAgo', { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t('op.syncHoursAgo', { n: Math.floor(diff / 3_600_000) });
  return t('op.syncDaysAgo', { n: Math.floor(diff / 86_400_000) });
};

/** One-line outcome summary under a "last synced" timestamp (masked metadata only). */
const syncOutcomeText = (o: CredentialSyncOutcome | undefined, t: TFn): string => {
  if (!o) return '';
  if (o.precondition) {
    const map: Record<string, string> = {
      client_absent: 'op.syncPrecClientAbsent',
      client_unreadable: 'op.syncPrecClientUnreadable',
      service_unreachable: 'op.syncPrecServiceUnreachable',
    };
    return t(map[o.precondition] ?? 'op.syncGenericFailure');
  }
  const failed = o.entries.filter((e) => e.action === 'failed').length;
  const skipped = o.entries.filter((e) => e.action === 'skipped').length;
  const parts: string[] = [];
  if (o.pulled !== undefined) {
    parts.push(o.entries.length === 0 ? t('op.syncReadEmpty') : t('op.syncReadSummary', { n: o.pulled ?? 0, d: o.deduped ?? 0 }));
  } else {
    parts.push(o.entries.length === 0 ? t('op.syncWriteEmpty') : t('op.syncWriteSummary', { n: o.pushed ?? 0, d: o.deduped ?? 0 }));
  }
  if (skipped > 0) parts.push(t('op.syncSkippedCount', { n: skipped }));
  if (failed > 0) parts.push(t('op.syncFailedCount', { n: failed }));
  // The def half of a v2 write: rendered provider nodes. A failed reload is NOT
  // a metric — it is a state warning, so it rides the row's badge cluster (short
  // label + full explanation on hover) instead of bloating this dim summary.
  if (o.defsMaterialized !== undefined) parts.push(t('op.syncDefsSummary', { n: o.defsMaterialized }));
  // The def half of a READ: the client's hand-written provider defs are imported
  // add-only, through the adapter of the client that was synced.
  if (o.defsImported !== undefined && (o.defsImported > 0 || (o.defsConverted ?? 0) > 0)) {
    parts.push(t('op.syncDefsImported', { n: o.defsImported, c: o.defsConverted ?? 0 }));
  }
  return parts.join(' · ');
};

/** State warnings that must NOT be folded into the dim one-line summary —
 * they are conditions, not counts (e.g. the client keeps serving stale defs
 * until the next successful push). Callers render them as a badge (row) or
 * append them to a toast (manual run). */
const syncOutcomeWarnings = (o: CredentialSyncOutcome | undefined, t: TFn): string[] => {
  const out: string[] = [];
  if (o?.defsChanged === true && o.defsReloaded === false) out.push(t('op.syncDefsReloadFailed'));
  return out;
};

/** Tooltip for an outcome line: the PROVIDER dimension behind the credential
 *  counts. Returned only when the two differ — a provider holding several keys
 *  is the one case where "9 credentials" reads as "9 providers" (the line's
 *  visible text is the credential count, so a title equal to it says nothing). */
const syncOutcomeBreakdown = (o: CredentialSyncOutcome | undefined, t: TFn): string => {
  if (!o || o.entries.length === 0) return '';
  const byProvider = new Map<string, number>();
  for (const e of o.entries) byProvider.set(e.provider, (byProvider.get(e.provider) ?? 0) + 1);
  if (byProvider.size === o.entries.length) return '';
  const list = Array.from(byProvider.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([provider, n]) => `${provider} ×${n}`)
    .join(' · ');
  return t('op.syncProvidersBreakdown', { p: byProvider.size, list });
};

const syncHeadCell: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-semibold)',
  color: 'var(--text-dim)',
  borderBottom: '1px solid var(--divider)',
  paddingBottom: 6,
};
const syncTimeCell: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  fontSize: 'var(--text-sm)',
  color: 'var(--text-main)',
};
const syncOutcomeStyle: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-snug)',
};

// the credential-store API serves machine-readable codes ONLY;
// these tables own all user-visible copy (unknown codes fall back to the raw
// code string — loud, never a wrong localized claim).
const STORE_KIND_LABEL: Partial<Record<CredentialStoreKind, string>> = {
  'opencode-v2': 'op.storeKindOpencodeV2',
  'opencode-v2-readonly': 'op.storeKindOpencodeV2Readonly',
  ocr: 'op.storeKindOcr',
};
const STORE_DEGRADED_LABEL: Partial<Record<CredentialStoreDegradedCode, string>> = {
  bind_failed: 'op.storeDegradedBind',
};
const EXCLUDED_REASON_LABEL: Partial<Record<CredentialExcludedReasonCode, string>> = {
  db_unreadable: 'op.exclDbUnreadable',
  no_routable_credential: 'op.exclNoRoutable',
  reconcile_push_failed: 'op.exclReconcilePushFailed',
  bind_failed: 'op.exclBindFailed',
};
// Sync-path precondition codes. ocJson keeps the machine code on the error; only
// KNOWN codes get a localized claim — unknown codes fall back to the raw string,
// loud over pretty-but-wrong.
const SYNC_PRECONDITION_LABEL: Partial<Record<SyncPreconditionCode, string>> = {
  service_unreachable: 'op.pushOpencodeV2Unreachable',
  client_unreadable: 'op.pushOpencodeV2DbUnreadable',
  client_absent: 'op.syncPrecClientAbsent',
};
/**
 * Credential-store write reasonCodes — the per-credential routes AND provider
 * connect/key/create share console.ts `mapStoreWriteFailure`.
 */
const WRITE_REASON_LABEL: Partial<Record<CredentialWriteReasonCode, string>> = {
  credential_not_found: 'op.reasonCredentialNotFound',
  capability_unsupported: 'op.reasonCapabilityUnsupported',
  integration_unmatched: 'op.reasonIntegrationUnmatched',
  invalid_label: 'op.reasonInvalidLabel',
  store_readonly: 'op.reasonStoreReadonly',
  store_unreadable: 'op.reasonStoreUnreadable',
  write_failed: 'op.reasonWriteFailed',
  no_key_identity: 'op.reasonNoKeyIdentity',
  invalid_reason: 'op.reasonInvalidReason',
};
/**
 * Reveal-route preconditions (console.ts `credentialReveal`).
 * The store-layer failures of the same route already ride WRITE_REASON_LABEL
 * (shared failure mapper); these three are the password-gate vocabulary.
 */
const REVEAL_REASON_LABEL: Partial<Record<CredentialRevealReasonCode, string>> = {
  webauth_required: 'op.reasonWebauthRequired',
  invalid_password: 'op.reasonInvalidPassword',
  too_many_attempts: 'op.reasonTooManyAttempts',
};

/** Cooldown chip text — mm:ss under an hour, h:mm:ss above. */
function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Per-credential quota badge — four states, display-only (never
 * gates routing). Compact label = the headline window's remaining percent,
 * labeled as remaining (`{pct}% left` / `剩 {pct}%`, the same plane wording as
 * the peek chip and page meter) or a one-word state (declared / unverified);
 * the tooltip lists every window with its reset countdown, plus provenance
 * (plan / entry / verified). Staleness is honest: a probe failure keeps the
 * last values and dims the badge — the store, not the badge, is the source of
 * truth.
 */
function QuotaBadge({ quota }: { quota: CredentialQuotaView }) {
  const { t } = useI18n();
  const now = Date.now();
  const tightest = headlineWindow(quota.windows);

  let color = 'var(--text-dim)';
  let label = '';
  if (quota.badge === 'probed') {
    const pct = tightest?.remainingPct ?? null;
    color = pct === null ? 'var(--text-dim)' : pct < 10 ? 'var(--accent-rose)' : pct < 25 ? 'var(--accent-amber)' : 'var(--accent)';
    label = pct === null ? '•' : t('op.quotaLeft', { pct: Math.round(pct) });
  } else if (quota.badge === 'stale') {
    color = 'var(--text-dim)';
    label = tightest ? t('op.quotaLeft', { pct: Math.round(tightest.remainingPct) }) : '—';
  } else if (quota.badge === 'declared') {
    label = t('op.quotaBadgeDeclared');
  } else {
    // unverified — covered, waiting for the first result.
    label = '…';
  }

  const lines: string[] = [];
  if (quota.badge === 'stale' && quota.lastFailureAt) {
    lines.push(t('op.quotaStaleSince', { when: formatCountdown(Math.max(0, now - quota.lastFailureAt)) }));
  }
  // The recorded verdict (upstream status + its own words) — a covered credential
  // that was rejected or whose plan is inactive must not read as
  // "waiting for the first sync".
  const failed = failureCaption(quota, t);
  if (failed) lines.push(failed);
  if (quota.badge === 'unverified' && !failed) lines.push(t('op.quotaUnverified'));
  if (quota.plan) lines.push(t('op.quotaPlan', { plan: quota.plan }));
  if (quota.windows.length === 0) {
    lines.push(t('op.quotaNoData'));
  } else {
    // One label vocabulary with the quota page and the peek panel; the
    // headline (what the badge number shows) leads, the rest follow in window
    // class order. `tightest` is a fresh copy from `headlineWindow` and the
    // source array keeps its declaration order, so the headline's source is the
    // FIRST window that is content-equal to it — dropping that index leaves
    // every other window (including any identical twin) in place. The balance
    // keeps its unit, localized like everywhere else.
    const headline = tightest as (QuotaWindow & { remainingPct: number }) | null;
    const headlineIdx = headline
      ? quota.windows.findIndex(
          (c) =>
            c.name === headline.name &&
            c.used === headline.used &&
            c.total === headline.total &&
            c.remainingPct === headline.remainingPct
        )
      : -1;
    const ordered: QuotaWindow[] = headline
      ? [headline, ...quota.windows.filter((_, i) => i !== headlineIdx).sort(byWindowClass)]
      : [...quota.windows].sort(byWindowClass);
    for (const w of ordered) {
      const unit = w.nameCode === 'balance' ? quotaUnitLabel(w.nameArg, t) : '';
      let desc: string;
      if (w.nameCode === 'balance' && w.total !== null) {
        const amount = fmtNum(Math.max(0, (w.total ?? 0) - (w.used ?? 0)));
        desc = t('op.quotaBalance', { amount: unit ? `${amount} ${unit}` : amount });
      } else if (w.unlimited || w.total === null) desc = t('op.quotaNoCap');
      else if (w.remainingPct !== null && w.total === 100) desc = t('op.quotaLeft', { pct: Math.round(w.remainingPct) });
      else if (w.remainingPct !== null) {
        // Both halves stay labeled as remaining: a bare "8%" before "505 left
        // of 5968" can still be read as the used share.
        desc = `${t('op.quotaLeft', { pct: Math.round(w.remainingPct) })} · ${t('op.quotaLeftAbs', { remaining: fmtNum((w.total ?? 0) - (w.used ?? 0)), total: fmtNum(w.total ?? 0) })}`;
      } else desc = t('op.quotaLeftAbs', { remaining: fmtNum((w.total ?? 0) - (w.used ?? 0)), total: fmtNum(w.total ?? 0) });
      if (w.resetAt && w.resetAt > now) desc += ` · ${t('op.quotaResets', { when: formatCountdown(w.resetAt - now) })}`;
      lines.push(`${quotaWindowLabel(w, t)}: ${desc}`);
    }
  }
  if (quota.verifiedAt && quota.badge !== 'unverified') {
    lines.push(t('op.quotaVerified', { when: formatCountdown(Math.max(0, now - quota.verifiedAt)) }));
  }
  if (quota.entryId) lines.push(quota.entryId);

  return (
    <span
      style={{ ...badgeStyle(color, 'transparent'), display: 'inline-flex', alignItems: 'center', gap: 3, opacity: quota.badge === 'stale' || quota.badge === 'unverified' ? 0.7 : 1 }}
      title={lines.join('\n')}
    >
      <Gauge size={ICON_SIZE['2xs']} />
      {label}
    </span>
  );
}

/** Trim long decimals for tooltip text (quota values carry unit noise). */
function fmtNum(n: number): string {
  return n >= 100 ? String(Math.round(n)) : String(Math.round(n * 100) / 100);
}

/**
 * 1-second clock for the cooldown chips. Ticks only until the LAST cooldown on
 * screen expires (`untilMax`), then the effect cleans itself up — no idle 1 Hz
 * re-render of a page nobody is watching.
 */
function useCountdownClock(untilMax: number): number {
  const [now, setNow] = useState(() => Date.now());
  const ticking = untilMax > now;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
}

/**
 * Local binding of the shared resolver (`lib/credential-name`). OCR never invents a
 * name: unlabeled rows name themselves by the masked key, then `#prefix`, and only
 * a credential with neither falls through to the localized unnamed placeholder.
 */
function credentialName(a: CredentialMeta, unnamed: string, machineLogin?: string): string {
  return credentialDisplayName(a, {
    unnamed: credentialFallbackName(a, unnamed),
    ...(machineLogin ? { machineLogin } : {}),
  });
}

type CredentialZoomRowProps = {
  credential: CredentialHealth;
  caps: CredentialStoreCapabilities;
  /** The zoom table's weight column exists only for a store that carries one;
   *  header and every row cell must agree or the measured column tracks shift. */
  showWeight: boolean;
  /** This row has a request in flight — only one row is busy at a time. */
  pending: boolean;
  /** A connectivity probe for THIS credential row is in flight (multi-credential: per-row, not per-card). */
  testing: boolean;
  /** Open the page-owned label dialog (the row never hosts an inline input). */
  onStartRename: () => void;
  /** Shared tick clock (cooldown chips). */
  now: number;
  onPin: (a: CredentialHealth) => void;
  /** One-shot upstream probe with THIS row's exact key (bypasses head selection). */
  onTest: (a: CredentialHealth) => void;
  onDisconnect: (a: CredentialHealth) => void;
  onToggleDisabled: (a: CredentialHealth) => void;
  onClearSuspect: (a: CredentialHealth) => void;
  /**
   * Reveal re-enters the console password, so the copy affordance only exists
   * where that password is set (webAuth.passwordHash — independent of the
   * login switch). Disabled-with-reason, never silently absent — a
   * mystery-disabled button is the same UX bug as an unlabeled one.
   */
  canReveal: boolean;
  onCopyKey: (a: CredentialHealth) => void;
  /** Open the outbound rate-limit overlay editor for THIS credential. */
  onEditLimits: (a: CredentialHealth) => void;
  /**
   * Open the page-owned weight dialog for THIS credential (zoom-table editor;
   * absent = the store cannot carry weights, the row renders a read-only ×N
   * badge).
   */
  onEditWeight?: (a: CredentialHealth) => void;
};

/** Compact icon-button look shared by every per-credential action. */
const CRED_ICON_BTN: React.CSSProperties = { padding: '2px 6px', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-none)'};
/** One row height for every zoom-table control: the weight button, the icon
 *  buttons and the status chips all sit on the same 28px baseline. */
const ZOOM_CTRL: React.CSSProperties = { height: 28, minHeight: 0, padding: '2px 6px', lineHeight: 'var(--leading-none)', fontSize: 'var(--text-sm)' };
const CRED_ICON_BTN_LG: React.CSSProperties = { ...ZOOM_CTRL, padding: '2px 7px' };

/**
 * Status badges for one credential — used by the maintenance (zoom) table so
 * the table can never disagree with itself on what a row "says". Word badges
 * keep icon + text; icon-only markers lean on `title`.
 */
const CredentialStatusBadges: React.FC<{ credential: CredentialHealth; remaining: number }> = ({ credential, remaining }) => {
  const { t } = useI18n();
  const hasStateMarker = credential.disabled || !credential.routable || credential.suspect;
  // Explicit "normal" word: an empty cell reads as broken data. A row with a
  // leading marker is never "normal", and any chip (cooldown / limits / quota)
  // is a state of its own — the word only fills an otherwise empty cell.
  const showsNormal = !hasStateMarker && remaining <= 0 && (credential.limits ?? []).length === 0 && !credential.quota;
  return (
    <>
      {/* Leading state slot: the fixed width keeps the chips that FOLLOW a
          state badge aligned across rows. It exists ONLY when this row has a
          marker — an unconditional spacer pushed a healthy row's chip (and the
          "normal" word) ~58px right of the header, which read as centered in a
          left-aligned column. */}
      {hasStateMarker && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 58, flex: '0 0 58px' }}>
          {credential.disabled && (
            <span
              style={{ ...badgeStyle('var(--accent-rose)', 'color-mix(in srgb, var(--accent-rose) 12%, transparent)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}
              title={credential.disabledReason ? `${t('op.credentialDisabledTip')} · ${credential.disabledReason}` : t('op.credentialDisabledTip')}
            >
              <PowerOff size={ICON_SIZE['2xs']} />
              {t('op.credentialDisabled')}
            </span>
          )}
          {!credential.routable && (
            <span style={{ display: 'inline-flex', color: 'var(--text-dim)' }} title={t('op.credentialNotRoutableTip')}>
              <Ban size={ICON_SIZE['xs']} />
            </span>
          )}
          {credential.suspect && (
            <span style={{ display: 'inline-flex', color: 'var(--accent-rose)' }} title={t('op.credentialSuspectTip')}>
              <AlertTriangle size={ICON_SIZE['xs']} />
            </span>
          )}
        </span>
      )}
      {showsNormal && <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('op.credentialZoomStatusNormal')}</span>}
      {remaining > 0 && (
        <span
          style={{ ...badgeStyle('var(--accent-amber)', 'color-mix(in srgb, var(--accent-amber) 12%, transparent)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}
          title={t('op.credentialOpenModelBreakers', { n: credential.openModelBreakers })}
        >
          <Clock size={ICON_SIZE['2xs']} />
          {formatCountdown(remaining)}
        </span>
      )}
      {/* Outbound caps active for THIS credential (config credentials: overlay).
          The count is the rule count; per-rule detail lives in the tooltip. */}
      {(credential.limits ?? []).length > 0 && (
        <span
          style={{ ...badgeStyle('var(--accent)', 'color-mix(in srgb, var(--accent) 12%, transparent)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}
          title={(credential.limits ?? []).map((r) => ruleLabel(r, t)).join('\n')}
        >
          <Gauge size={ICON_SIZE['2xs']} />
          {(credential.limits ?? []).length}
        </span>
      )}
      {/* Quota tracking badge: present only when the provider is COVERED —
          absence != the `unverified` state. Display-only, never gates routing.
          The machine-login row has NO quota of its own: the addressable account is the
          provider's `cli-login` credential (same budget, one row), so a badge here would sit
          on "waiting for the first probe" forever. Say not-applicable instead. */}
      {credential.quota && !credential.machineLogin && <QuotaBadge quota={credential.quota} />}
      {credential.machineLogin && (
        <span
          style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}
          title={t('op.credentialMachineLoginQuotaTip')}
        >
          —
        </span>
      )}
    </>
  );
};

/**
 * Per-credential action buttons — the single source of action availability
 * (Decision 1: capability-first) used by the maintenance (zoom) table.
 * Icon-only with full title + aria-label; the zoom table puts the labels in
 * its per-action column headers and renders ONE action per column via
 * `only` (the cell is empty when the row's state hides the action).
 */
type CredentialActionKind = 'test' | 'pin' | 'rename' | 'copy' | 'clearSuspect' | 'limits' | 'toggle' | 'disconnect';

type CredentialActionsProps = {
  credential: CredentialHealth;
  caps: CredentialStoreCapabilities;
  pending: boolean;
  testing: boolean;
  canReveal: boolean;
  /** Zoom-table sizing (slightly larger hit area). */
  large?: boolean;
  /** Render only this action (zoom-table per-column mode); omit for the full cluster. */
  only?: CredentialActionKind;
  /** Borderless inline look for buttons embedded beside cell text (rename beside the name, copy beside the key). */
  ghost?: boolean;
  onStartRename: () => void;
  onPin: (a: CredentialHealth) => void;
  onTest: (a: CredentialHealth) => void;
  onCopyKey: (a: CredentialHealth) => void;
  onClearSuspect: (a: CredentialHealth) => void;
  onEditLimits: (a: CredentialHealth) => void;
  onToggleDisabled: (a: CredentialHealth) => void;
  onDisconnect: (a: CredentialHealth) => void;
};

const CredentialActions: React.FC<CredentialActionsProps> = ({
  credential,
  caps,
  pending,
  testing,
  canReveal,
  large = false,
  only,
  ghost = false,
  onStartRename,
  onPin,
  onTest,
  onCopyKey,
  onClearSuspect,
  onEditLimits,
  onToggleDisabled,
  onDisconnect,
}) => {
  const { t } = useI18n();
  const btn: React.CSSProperties = ghost
    ? { ...CRED_ICON_BTN_LG, border: 'none', background: 'transparent', color: 'var(--text-dim)', padding: '2px 4px' }
    : large
      ? CRED_ICON_BTN_LG
      : CRED_ICON_BTN;
  const icon = large ? 13 : 12;
  // Action availability is capability-first (Decision 1: branch on flags,
  // never on `kind`). Disabled affordances keep the blocked-tooltip pattern so
  // the reason is never a mystery.
  const actionTip = (supported: boolean, okLabel: string) =>
    supported ? okLabel : t('op.reasonCapabilityUnsupported');
  // Pin-to-top is a reorder: shown on every non-head row (a takedown row
  // keeps the button, disabled with its reason — an empty cell reads as a
  // missing affordance). The store must advertise the capability, else say so.
  const pinTip = !caps.reorder
    ? t('op.reasonCapabilityUnsupported')
    : credential.disabled
      ? t('op.credentialDisabledTip')
      : t('op.credentialPinTip');
  // Every action applies to every row now: the machine-login marker IS a stored
  // credential, so rename / reorder / weight / disconnect all reach a real row.
  const want = (kind: CredentialActionKind) => only === undefined || only === kind;
  return (
    <>
      {/* Per-credential connectivity probe: pins the store row THIS line
          names — the card-level Test rotates the enabled chain and reports
          whichever credential answered, so this row is never silently skipped. */}
      {want('test') && credential.routable && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={testing || pending}
          title={testing ? t('op.testing') : t('op.credentialTestTip')}
          aria-label={t('op.credentialTest')}
          onClick={() => onTest(credential)}
        >
          {testing ? (
            <RefreshCw size={icon} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
          ) : (
            <Zap size={icon} />
          )}
        </button>
      )}
      {want('pin') && !credential.active && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={!caps.reorder || credential.disabled || !credential.routable || pending}
          title={pinTip}
          aria-label={t('op.credentialPin')}
          onClick={() => onPin(credential)}
        >
          <ArrowUpToLine size={icon} />
        </button>
      )}
      {want('rename') && (
        <button
          className="btn btn-sm"
          style={btn}
          // A machine-login row's name is fixed (it comes from i18n, not a label), so
          // there is nothing to edit — the route refuses it too.
          disabled={!caps.rename || credential.machineLogin || pending}
          title={
            credential.machineLogin
              ? t('op.credentialMachineLoginFixedName')
              : actionTip(caps.rename, t('op.credentialRename'))
          }
          aria-label={t('op.credentialRename')}
          onClick={onStartRename}
        >
          <Pencil size={icon} />
        </button>
      )}
      {/* Raw-key export for the row the operator can name. Only api-key rows
          have anything to reveal (oauth material never leaves any surface). The
          machine-login marker is not a secret — `revealKey` would hand back the
          literal `ocr:machine`, so it offers no copy action at all. */}
      {want('copy') && credential.type === 'api' && credential.routable && !credential.machineLogin && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={!canReveal || pending}
          title={canReveal ? t('op.credentialCopyKey') : t('op.credentialCopyNeedsAuthTip')}
          aria-label={t('op.credentialCopyKey')}
          onClick={() => onCopyKey(credential)}
        >
          <Copy size={icon} />
        </button>
      )}
      {want('clearSuspect') && credential.suspect && credential.keyHashPrefix && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={pending}
          title={t('op.credentialClearSuspect')}
          aria-label={t('op.credentialClearSuspect')}
          onClick={() => onClearSuspect(credential)}
        >
          <ShieldAlert size={icon} />
        </button>
      )}
      {/* Outbound rate-limit overlay — CONFIG-side governance: the caps live
          in OCR's own config.yaml, not in the credential store. Routable rows
          only: a credential that can never carry traffic has nothing to shape. */}
      {want('limits') && credential.keyHashPrefix && credential.routable && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={pending}
          title={t('op.credentialLimitsTip')}
          aria-label={t('op.credentialLimits')}
          onClick={() => onEditLimits(credential)}
        >
          <Gauge size={icon} />
        </button>
      )}
      {/* Takedown first, destruction last: this is the safe lever, and the
          two must never be confused for one another. */}
      {want('toggle') && (
        <button
          className="btn btn-sm"
          style={btn}
          disabled={pending}
          title={credential.disabled ? t('op.credentialEnableTip') : t('op.credentialDisableTip')}
          aria-label={credential.disabled ? t('op.credentialEnable') : t('op.credentialDisable')}
          onClick={() => onToggleDisabled(credential)}
        >
          {credential.disabled ? <Power size={icon} /> : <PowerOff size={icon} />}
        </button>
      )}
      {want('disconnect') && (
        <button
          className="btn btn-sm"
          style={{ ...btn, color: 'var(--accent-rose)' }}
          disabled={pending}
          title={t('op.credentialDisconnect')}
          aria-label={t('op.credentialDisconnect')}
          onClick={() => onDisconnect(credential)}
        >
          <Unplug size={icon} />
        </button>
      )}
    </>
  );
};

/** Head cells for the ScrollTable: override its uppercase label treatment
 *  (wrong for CJK) and wrap labels that do not fit their fixed column track
 *  — clipping them to "…" made the action columns read as dots. The
 *  horizontal inset matches ZOOM_TD's, so a left-aligned column's header sits
 *  exactly over its body text (centered columns stay centered either way). */
const ZOOM_HEAD: React.CSSProperties = {
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-semibold)',
  color: 'var(--text-dim)',
  padding: '7px 8px',
  textTransform: 'none',
  letterSpacing: 'var(--tracking-normal)',
  whiteSpace: 'normal',
  overflowWrap: 'break-word',
  lineHeight: 'var(--leading-16)',
  overflow: 'hidden',
};
const ZOOM_TD: React.CSSProperties = {
  padding: '6px 8px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'middle',
  whiteSpace: 'nowrap',
};

/** One credential of the maintenance (zoom) dialog — a table row: the labels
 *  live in the column headers, the actions stay icon-only (hover for the
 *  full name). */
const CredentialZoomRow: React.FC<CredentialZoomRowProps> = ({
  credential,
  caps,
  showWeight,
  pending,
  testing,
  onStartRename,
  now,
  onPin,
  onTest,
  onDisconnect,
  onToggleDisabled,
  onClearSuspect,
  canReveal,
  onCopyKey,
  onEditLimits,
  onEditWeight,
}) => {
  const { t } = useI18n();
  const remaining = credential.cooldownUntilMs !== undefined ? credential.cooldownUntilMs - now : 0;
  const name = credentialName(credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin'));
  // One shared helper renders every per-column action — the pin/test/limits/
  // toggle/disconnect columns and the ghost copy/clear-suspect embeds all use
  // the same availability logic.
  const action = (kind: 'test' | 'pin' | 'copy' | 'clearSuspect' | 'limits' | 'toggle' | 'disconnect') => (
    <CredentialActions
      large
      only={kind}
      credential={credential}
      caps={caps}
      pending={pending}
      testing={testing}
      canReveal={canReveal}
      onStartRename={onStartRename}
      onPin={onPin}
      onTest={onTest}
      onCopyKey={onCopyKey}
      onClearSuspect={onClearSuspect}
      onEditLimits={onEditLimits}
      onToggleDisabled={onToggleDisabled}
      onDisconnect={onDisconnect}
    />
  );
  return (
    <tr>
      <td style={{ ...ZOOM_TD, fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }} title={name}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          {/* Long labels (emails, ≤80 chars) ellipsize INSIDE the measured
              column — the full value stays on the cell tooltip and in the
              rename dialog, never pushing the chip/actions out of the cell. */}
          <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
          {/* Rename lives beside the name it edits, not in its own column —
              and it opens the page-owned label DIALOG: an inline input plus
              its save/cancel controls overflowed this measured column. */}
          <CredentialActions
            large
            ghost
            only="rename"
            credential={credential}
            caps={caps}
            pending={pending}
            testing={testing}
            canReveal={canReveal}
            onStartRename={onStartRename}
            onPin={onPin}
            onTest={onTest}
            onCopyKey={onCopyKey}
            onClearSuspect={onClearSuspect}
            onEditLimits={onEditLimits}
            onToggleDisabled={onToggleDisabled}
            onDisconnect={onDisconnect}
          />
        </span>
      </td>
      <td style={{ ...ZOOM_TD, fontSize: 'var(--text-md)', fontFamily: FONT_MONO, color: 'var(--text-dim)', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {credential.maskedKey && (
            <span
              title={credential.keyHashPrefix ? t('op.credentialPrefixTip', { prefix: credential.keyHashPrefix, id: credential.id }) : undefined}
            >
              {credential.maskedKey}
            </span>
          )}
          {/* Copy sits beside the key it copies. */}
          <CredentialActions large ghost only="copy" credential={credential} caps={caps} pending={pending} testing={testing} canReveal={canReveal} onStartRename={onStartRename} onPin={onPin} onTest={onTest} onCopyKey={onCopyKey} onClearSuspect={onClearSuspect} onEditLimits={onEditLimits} onToggleDisabled={onToggleDisabled} onDisconnect={onDisconnect} />
        </span>
      </td>
      {/* Weight: the cell shows the current spread weight and opens the
          page-owned weight dialog — never an inline number input, so the
          measured column tracks never depend on a row's edit state. The
          column exists only when showWeight, matching the conditional header. */}
      {showWeight && (
        <td style={{ ...ZOOM_TD, textAlign: 'center' }}>
          {caps?.weight && onEditWeight ? (
            <button
              className="btn btn-xs"
              style={{ ...ZOOM_CTRL, fontVariantNumeric: 'tabular-nums' }}
              disabled={pending}
              title={t('op.credentialWeightTip')}
              aria-label={t('op.credentialWeight')}
              onClick={() => onEditWeight(credential)}
            >
              {credential.weight ?? 1}
            </button>
          ) : (
            (credential.weight ?? 1) > 1 && (
              <span style={{ fontSize: 'var(--text-md)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                ×{credential.weight}
              </span>
            )
          )}
        </td>
      )}
      {/* Status: left-aligned so badges start at the same x on every row. The
          conditional state badge lives in a fixed-width leading slot inside
          CredentialStatusBadges, so the timing/limit chips never shift. */}
      <td style={ZOOM_TD}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <CredentialStatusBadges credential={credential} remaining={remaining} />
          {/* Suspect-clear is a per-row conditional (suspect rows only), so it
              rides the status cell instead of an always-empty column. */}
          {action('clearSuspect')}
        </span>
      </td>
      {/* One action per column — the short header above names the action; the
          full label stays on the button's title / aria-label. */}
      {(['pin', 'test', 'limits', 'toggle', 'disconnect'] as const).map((kind) => (
        <td key={kind} style={{ ...ZOOM_TD, padding: '6px 2px', textAlign: 'center' }}>
          {action(kind)}
        </td>
      ))}
    </tr>
  );
};

type RevealDialogProps = {
  credential: CredentialHealth;
  password: string;
  error: string;
  busy: boolean;
  onPassword: (v: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
};

/**
 * Reveal password gate. The raw key is NEVER rendered or held
 * here — the confirm handler passes the response straight to the clipboard.
 * The input draft is cleared by the caller on close (the page-lifetime unlock
 * keeps the verified password in a ref, out of the DOM).
 */
const RevealKeyDialog: React.FC<RevealDialogProps> = ({
  credential,
  password,
  error,
  busy,
  onPassword,
  onCancel,
  onConfirm,
}) => {
  const { t } = useI18n();
  const name = credentialName(credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin'));
  return (
    <Dialog
      title={t('op.copyKeyTitle', { label: name })}
      subtitle={t('op.copyKeyDesc')}
      onClose={onCancel}
      closeLabel={t('common.cancel')}
      width={400}
      footerRight={
        <>
          <button className="btn" onClick={onCancel}>
            <span>{t('common.cancel')}</span>
          </button>
          <button className="btn btn-primary" disabled={busy || !password} onClick={onConfirm}>
            <Copy size={ICON_SIZE['xs']} />
            <span>{busy ? t('op.copyKeyCopying') : t('op.copyKeyConfirm')}</span>
          </button>
        </>
      }
    >
      <SecretInput
        value={password}
        onChange={onPassword}
        autoFocus
        placeholder={t('op.copyKeyPassword')}
        style={{ marginBottom: 8 }}
        inputStyle={{ fontSize: 'var(--text-sm)' }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onConfirm();
          if (e.key === 'Escape') onCancel();
        }}
      />
      {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{error}</div>}
    </Dialog>
  );
};

/**
 * Outbound rate-limit overlay editor for ONE credential. Caps shape traffic
 * toward the provider (outbound); the window list is the live sliding-ledger
 * view, so what the operator enables is immediately verifiable.
 */
const CredentialLimitsDialog: React.FC<{
  providerId: string;
  credential: CredentialHealth;
  drafts: LimitDraft[];
  windows: RateLimitSnapshotEntry[];
  busy: boolean;
  onChangeDrafts: (next: LimitDraft[]) => void;
  onCancel: () => void;
  onSave: () => void;
}> = ({ providerId, credential, drafts, windows, busy, onChangeDrafts, onCancel, onSave }) => {
  const { t } = useI18n();
  const name = credentialName(credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin'));
  return (
    <Dialog
      title={t('op.credentialLimitsTitle', { label: name })}
      subtitle={t('op.credentialLimitsDesc', { provider: providerId })}
      onClose={onCancel}
      closeLabel={t('common.cancel')}
      width={460}
      footerRight={
        <>
          <button className="btn" onClick={onCancel}>
            <span>{t('common.cancel')}</span>
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={onSave}>
            <Check size={ICON_SIZE['xs']} />
            <span>{t('common.confirm')}</span>
          </button>
        </>
      }
    >
      <LimitsEditor value={drafts} onChange={onChangeDrafts} />

        {windows.length > 0 && (
          <div>
            <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)', marginBottom: 6 }}>
              {t('op.credentialLimitsWindows')}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {windows.map((w) => {
                const scopedModel = w.subject.includes('#') ? w.subject.slice(w.subject.indexOf('#') + 1) : undefined;
                const cooling = w.rule === COOLDOWN_ONLY_RULE;
                const hasCooldown = (w.cooldownMs ?? 0) > 0;
                return (
                  <div
                    key={`${w.subject}|${w.rule}`}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 'var(--text-sm)',
                      fontFamily: FONT_MONO,
                      color: w.retryAfterMs > 0 || cooling || hasCooldown ? 'var(--accent-amber)' : 'var(--text-dim)',
                    }}
                  >
                    <span>{cooling ? scopedModel ?? t('guardrails.scopeProviderCredential') : ruleText(w.rule, t)}</span>
                    <span>
                      {cooling
                        ? t('op.credentialLimitsCooldown', { s: Math.ceil((w.cooldownMs ?? 0) / 1000) })
                        : `${w.used} / ${w.limit}${
                            hasCooldown
                              ? ` · ${t('op.credentialLimitsCooldown', { s: Math.ceil((w.cooldownMs ?? 0) / 1000) })}`
                              : ''
                          }${w.retryAfterMs > 0 ? ` · ${t('op.credentialLimitsRetryIn', { s: Math.ceil(w.retryAfterMs / 1000) })}` : ''}`}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
    </Dialog>
  );
};

/**
 * Label editor for ONE credential. A DIALOG, not an inline cell editor: the
 * maintenance table measures its columns from the first row, and an inline
 * input plus its save/cancel buttons overflowed the name column into the key
 * column. Empty input is the CLEAR gesture (backend: '' is a valid label).
 */
const CredentialLabelDialog: React.FC<{
  credential: CredentialHealth;
  busy: boolean;
  onCancel: () => void;
  onSave: (label: string) => void;
}> = ({ credential, busy, onCancel, onSave }) => {
  const { t } = useI18n();
  const current = credential.label?.trim() ?? '';
  const [draft, setDraft] = useState(credential.label ?? '');
  const next = draft.trim();
  const submit = () => {
    if (busy || next === current) return;
    onSave(next);
  };
  return (
    <Dialog
      title={t('op.credentialRename')}
      subtitle={credentialName(credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin'))}
      onClose={onCancel}
      closeLabel={t('common.cancel')}
      closeDisabled={busy}
      width={420}
      footerRight={
        <>
          <button className="btn" onClick={onCancel}>
            <span>{t('common.cancel')}</span>
          </button>
          {/* An emptied draft is the CLEAR gesture — the title says so. */}
          <button
            className="btn btn-primary"
            disabled={busy || next === current}
            title={next ? t('op.credentialRename') : t('op.credentialClearLabel')}
            onClick={submit}
          >
            <Check size={ICON_SIZE['xs']} />
            <span>{t('common.confirm')}</span>
          </button>
        </>
      }
    >
      <input
        className="input"
        style={{ fontSize: 'var(--text-sm)', width: '100%' }}
        aria-label={t('op.credentialLabelPlaceholder')}
        placeholder={t('op.credentialLabelPlaceholder')}
        maxLength={80}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // Enter with an empty draft is the CLEAR gesture, not a no-op.
          if (e.key === 'Enter') submit();
        }}
        autoFocus
      />
    </Dialog>
  );
};

/**
 * Spread-weight editor for ONE credential — same dialog-only rule as the label
 * editor (no inline number input inside the measured table). Shapes NEW-session
 * placement only; the backend clamps, and the draft mirrors the same 1..MAX range.
 */
const CredentialWeightDialog: React.FC<{
  credential: CredentialHealth;
  busy: boolean;
  onCancel: () => void;
  onSave: (weight: number) => void;
}> = ({ credential, busy, onCancel, onSave }) => {
  const { t } = useI18n();
  const current = credential.weight ?? 1;
  const [draft, setDraft] = useState(String(current));
  const parsed = Math.floor(Number(draft));
  const next = draft.trim() && Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), CREDENTIAL_WEIGHT_MAX) : current;
  const submit = () => {
    if (busy || next === current) return;
    onSave(next);
  };
  return (
    <Dialog
      title={t('op.credentialWeight')}
      subtitle={t('op.credentialWeightTip')}
      onClose={onCancel}
      closeLabel={t('common.cancel')}
      closeDisabled={busy}
      width={420}
      footerRight={
        <>
          <button className="btn" onClick={onCancel}>
            <span>{t('common.cancel')}</span>
          </button>
          <button className="btn btn-primary" disabled={busy || next === current} onClick={submit}>
            <Check size={ICON_SIZE['xs']} />
            <span>{t('common.confirm')}</span>
          </button>
        </>
      }
    >
      <input
        type="number"
        className="input"
        min={1}
        max={CREDENTIAL_WEIGHT_MAX}
        style={{ fontSize: 'var(--text-sm)', width: '100%' }}
        aria-label={t('op.credentialWeight')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
        }}
        autoFocus
      />
    </Dialog>
  );
};
/** Inline rank editor: typing a number moves the provider there on Enter or
 *  blur. It is the keyboard path to a long jump ("1" pins the row to the top)
 *  and stays a plain number until the field is hovered or focused. */
const PriorityRankInput: React.FC<{
  rank: number;
  total: number;
  label: string;
  onCommit: (rank: number) => void;
}> = ({ rank, total, label, onCommit }) => {
  const [value, setValue] = useState(String(rank));
  useEffect(() => setValue(String(rank)), [rank]);
  const commit = () => {
    const parsed = Math.round(Number(value));
    if (!value.trim() || !Number.isFinite(parsed)) {
      setValue(String(rank));
      return;
    }
    const next = Math.min(Math.max(parsed, 1), total);
    setValue(String(next));
    if (next !== rank) onCommit(next);
  };
  return (
    <input
      type="number"
      className="input provider-priority-rank"
      min={1}
      max={total}
      value={value}
      aria-label={label}
      title={label}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
};
/** One row of the priority editor: identity only, resolved from the keyed set. */
type PriorityDialogRow = { id: string; name?: string; logo?: string };

/** Ordered editor for the console-local provider preference. The order is a
 * property of the whole keyed set (cards sort by it, Model Combos seeds or
 * reorders members from it), so it is edited in ONE list instead of a control
 * repeated on every card. Draft is staged: Done commits once, Cancel discards,
 * Reset returns the list to the id-sorted default (an EMPTY draft, so Done
 * persists `[]` and the card rank markers disappear). */
const ProviderPriorityDialog: React.FC<{
  order: readonly string[];
  rows: readonly PriorityDialogRow[];
  savedOrder: readonly string[];
  keyedIds: ReadonlySet<string>;
  onCancel: () => void;
  onCommit: (next: string[]) => void;
}> = ({ order, rows, savedOrder, keyedIds, onCancel, onCommit }) => {
  const { t } = useI18n();
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r] as const)), [rows]);
  const defaultIds = useMemo(
    () => rows.map((r) => r.id).sort((a, b) => a.localeCompare(b)),
    [rows],
  );
  /** Empty draft = the default (id-sorted) order. The initial draft is the
   * order the page currently shows, so opening the dialog reveals the truth. */
  const [draft, setDraft] = useState<string[]>(() => [...order]);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  /** Insertion gap in `displayedIds` (0..length) while a row is dragged. */
  const [dropAt, setDropAt] = useState<number | null>(null);
  const displayedIds = draft.length > 0 ? draft : defaultIds;
  const displayed = displayedIds
    .map((id) => byId.get(id))
    .filter((row): row is PriorityDialogRow => Boolean(row));
  const dirty = displayedIds.length !== order.length || displayedIds.some((id, i) => id !== order[i]);
  const atDefault = displayedIds.length === defaultIds.length && displayedIds.every((id, i) => id === defaultIds[i]);
  const commit = () => {
    // Disconnected providers are not editable here and must survive a save.
    const kept = savedOrder.filter((id) => !keyedIds.has(id));
    onCommit(draft.length > 0 ? [...displayedIds, ...kept] : kept);
  };
  return (
    <Dialog
      title={t('op.providerPriorityDialogTitle')}
      subtitle={t('op.providerPriorityTip')}
      onClose={onCancel}
      closeLabel={t('common.cancel')}
      width={460}
      maxSize={{ width: 'min(460px, 92vw)' }}
      footerLeft={(
        <button className="btn" disabled={atDefault} onClick={() => setDraft([])}>
          <RotateCcw size={ICON_SIZE['xs']} />
          <span>{t('op.providerPriorityReset')}</span>
        </button>
      )}
      footerRight={(
        <>
          <button className="btn" onClick={onCancel}>
            <span>{t('common.cancel')}</span>
          </button>
          <button className="btn btn-primary" disabled={!dirty} onClick={commit}>
            <Check size={ICON_SIZE['xs']} />
            <span>{t('common.confirm')}</span>
          </button>
        </>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: '52vh', overflowY: 'auto' }}>
        {displayed.map((row, index) => (
          <div
            key={row.id}
            data-priority-row=""
            onDragOver={(e) => {
              if (!draggingId) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              const rect = e.currentTarget.getBoundingClientRect();
              const next = index + (e.clientY > rect.top + rect.height / 2 ? 1 : 0);
              setDropAt((prev) => (prev === next ? prev : next));
            }}
            onDrop={(e) => {
              e.preventDefault();
              const id = draggingId;
              const gap = dropAt;
              setDraggingId(null);
              setDropAt(null);
              if (!id || gap === null) return;
              const from = displayedIds.indexOf(id);
              if (from < 0) return;
              setDraft(moveProviderToPriority(displayedIds, id, gap > from ? gap - 1 : gap));
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 0',
              opacity: draggingId === row.id ? 0.45 : undefined,
              boxShadow: draggingId && dropAt === index
                ? 'inset 0 2px 0 var(--accent)'
                : draggingId && dropAt === displayed.length && index === displayed.length - 1
                  ? 'inset 0 -2px 0 var(--accent)'
                  : undefined,
            }}
          >
            <span
              draggable
              aria-hidden="true"
              title={t('op.providerPriorityDrag')}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', row.id);
                setDraggingId(row.id);
                const rowEl = e.currentTarget.closest('[data-priority-row]');
                if (rowEl) e.dataTransfer.setDragImage(rowEl, 12, 12);
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDropAt(null);
              }}
              style={{ display: 'inline-flex', flexShrink: 0, cursor: 'grab', color: 'var(--text-dim)', userSelect: 'none' }}
            >
              <GripVertical size={ICON_SIZE['sm']} />
            </span>
            <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
              <span
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  bottom: 0,
                  display: 'flex',
                  alignItems: 'center',
                  pointerEvents: 'none',
                  fontFamily: FONT_MONO,
                  fontSize: 'var(--text-2xs)',
                  color: 'var(--text-dim)',
                }}
              >
                #
              </span>
              <PriorityRankInput
                rank={index + 1}
                total={displayed.length}
                label={t('op.providerPriorityRank')}
                onCommit={(rank) => setDraft(moveProviderToPriority(displayedIds, row.id, rank - 1))}
              />
            </span>
            <ProviderLogo id={row.id} logo={row.logo} size={22} />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
              <span style={{ fontSize: 'var(--text-sm)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.name ?? row.id}>
                {row.name ?? row.id}
              </span>
              {row.name && row.name !== row.id && (
                <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.id}>
                  {row.id}
                </span>
              )}
            </div>
            <button
              className="btn btn-xs btn-icon"
              style={{ border: 'none', background: 'transparent', boxShadow: 'none' }}
              disabled={index === 0}
              title={t('combos.moveUp')}
              aria-label={`${row.name ?? row.id} — ${t('combos.moveUp')}`}
              onClick={() => setDraft(moveProviderToPriority(displayedIds, row.id, index - 1))}
            >
              <ArrowUp size={ICON_SIZE['xs']} />
            </button>
            <button
              className="btn btn-xs btn-icon"
              style={{ border: 'none', background: 'transparent', boxShadow: 'none' }}
              disabled={index === displayed.length - 1}
              title={t('combos.moveDown')}
              aria-label={`${row.name ?? row.id} — ${t('combos.moveDown')}`}
              onClick={() => setDraft(moveProviderToPriority(displayedIds, row.id, index + 1))}
              autoFocus={index === 0}
            >
              <ArrowDown size={ICON_SIZE['xs']} />
            </button>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
        {t('op.providerPriorityDialogHint')}
      </div>
    </Dialog>
  );
};

export const ProvidersPage: React.FC = () => {
  const { t } = useI18n();
  const confirmDialog = useConfirm();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [ocProviders, setOcProviders] = useState<OpenCodeProviderView[]>([]);
  const [storeStatus, setStoreStatus] = useState<CredentialStoreStatus | null>(null);
  const [catalog, setCatalog] = useState<OpenCodeCatalogProvider[]>([]);
  const [catalogSource, setCatalogSource] = useState('');
  const [catalogQuery, setCatalogQuery] = useState('');
  // Unified add-credential dialog: every provider card (connected quick-add,
  // catalog connect) opens the SAME dialog; it hosts the key form and hands
  // web-login-capable providers over to the device-flow dialog.
  const [addCredential, setAddCredential] = useState<{
    id: string;
    name: string;
    webLogin?: boolean;
    webLoginSubmit?: boolean;
    authTypes?: PluginAuthType[];
    keyHint?: string;
  } | null>(null);
  const [modelsPanelId, setModelsPanelId] = useState<string | null>(null);
  const { testingIds, testResults, testAll, testOne, testAllTargets } = useModelTest();
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'ok' | 'err'>('ok');
  const [ocError, setOcError] = useState('');
  const [busy, setBusy] = useState(false);

  // Controlled key reveal. The gate is a re-entry of the console password
  // (a secret the browser does not keep after login), so the flow exists
  // whenever a console password is set — whether or not console login is
  // enabled. The session probe is the same one App's boot gate uses.
  const [canRevealKey, setCanRevealKey] = useState(false);
  const [revealTarget, setRevealTarget] = useState<CredentialHealth | null>(null);
  const [revealPassword, setRevealPassword] = useState('');
  const [revealError, setRevealError] = useState('');
  const [revealBusy, setRevealBusy] = useState(false);
  /**
   * Page-lifetime unlock (operator-accepted relaxation):
   * after ONE deliberate dialog entry the verified password lives in this REF
   * — memory only, never storage, never rendered, gone on reload — and later
   * copies are one click. A 401 (or reload) takes the unlock away.
   */
  const revealPassRef = useRef('');

  // Outbound rate-limit overlay editor (config `credentials:`): the dialog is
  // page-owned like the reveal gate — the row only names its target.
  const [limitsTarget, setLimitsTarget] = useState<{ providerId: string; credential: CredentialHealth } | null>(null);
  const [limitsDraft, setLimitsDraft] = useState<LimitDraft[]>([]);
  const [limitsWindows, setLimitsWindows] = useState<RateLimitSnapshotEntry[]>([]);
  const [limitsBusy, setLimitsBusy] = useState(false);

  // Custom provider create form
  const [form, setForm] = useState<{ id: string; name: string; baseURL: string; protocols: string[]; apiKey: string; pullPattern: string; headerRows: HeaderRow[] }>({ id: '', name: '', baseURL: '', protocols: [], apiKey: '', pullPattern: '', headerRows: [] });
  // The picked logo rides OUTSIDE `form`: it is a file handle, not a
  // def field, and it uploads only once the def exists.
  const [formLogo, setFormLogo] = useState<File | null>(null);
  const [customProtocolDraft, setCustomProtocolDraft] = useState('');
  const [editCustomProtocolDraft, setEditCustomProtocolDraft] = useState('');
  /** A typed protocol id joins the draft list at the END — `protocols[0]` stays the
   *  primary wire, so appending never overrides a dropdown selection. Enter in the
   *  lane and the `+` button share these.
   *
   *  Lowercased HERE, at the lane that feeds the list: every protocol id is lowercase
   *  on disk and in the vocabulary (`providers/protocol.ts:currentProtocol` also folds
   *  case on a read), so the stored value and the `credentialless` lookup in this
   *  page must see the same canonical spelling the backend will. Typing `Qoder`
   *  otherwise matches no vocabulary row and the key gate demands a key for a wire
   *  that needs none. */
  const addCustomProtocol = () => {
    const id = customProtocolDraft.trim().toLowerCase();
    if (!id || form.protocols.includes(id)) return;
    setForm({ ...form, protocols: [...form.protocols, id] });
    setCustomProtocolDraft('');
  };
  const addEditCustomProtocol = () => {
    const id = editCustomProtocolDraft.trim().toLowerCase();
    if (!id || !editDef || editDef.protocols.includes(id)) return;
    setEditDef({ ...editDef, protocols: [...editDef.protocols, id] });
    setEditCustomProtocolDraft('');
  };
  /** Back to the untouched create form — the one shape the state initializes with,
   *  so a reset never leaves a half-filled field that the operator then submits. */
  const resetCustomForm = () => {
    setForm({ id: '', name: '', baseURL: '', protocols: [], apiKey: '', pullPattern: '', headerRows: [] });
    setFormLogo(null);
    setCustomProtocolDraft('');
    // A verdict belongs to the URL that was just thrown away.
    setDetect(null);
  };
  /** The reset button earns its place only once the form differs from that state;
   *  the protocol list counts as dirty only when something is declared, since an
   *  empty list IS the pristine state, so a pristine form never shows two buttons. */
  const customFormDirty = !!formLogo
    || form.headerRows.length > 0
    || form.protocols.length > 0
    || !!(form.id || form.name || form.baseURL || form.apiKey || form.pullPattern || customProtocolDraft);
  /** Provider-def edit dialog (connected card pencil): def-node providers only.
   *  `logo` mirrors the row's current mark: the upload path when an upload
   *  exists, the sourced path otherwise (the Remove button only offers an
   *  upload for removal). */
  const [editDef, setEditDef] = useState<{ id: string; name: string; baseURL: string; savedBaseURL: string; protocols: string[]; pullPattern: string; headerRows: HeaderRow[]; logo?: string } | null>(null);
  const [savingDef, setSavingDef] = useState(false);
  /**
   * Manual protocol detection for the EDIT dialog. Nothing here runs on its own: the
   * operator clicks, and the route pairs the def's SAVED baseURL with the credential
   * already bound to the provider — so a URL still being edited is never probed with a
   * stored key, which is why the trigger is disabled while the field differs from what
   * is saved.
   *
   * A verdict never writes the declaration: `protocols[0]` is the wire a LIVE provider
   * dials, so changing it stays a click.
   */
  const [editDetect, setEditDetect] = useState<{ url: string; running: boolean; verdicts: ProtocolPresenceMap } | null>(null);
  /** Why a probe could not answer, as the route's reasonCode. A missing credential must
   *  never read as "the host speaks nothing". */
  const [editDetectReason, setEditDetectReason] = useState<'no_key' | 'no_enabled_credential' | 'no_base_url' | null>(null);
  const editDetectSeq = useRef(0);
  const editDetectCtrl = useRef<AbortController | null>(null);
  // A probe in flight when the page unmounts must not resolve into state on a
  // gone component: closing the dialog aborts it, leaving the page must too.
  useEffect(() => () => editDetectCtrl.current?.abort(), []);
  const editDetection = useMemo(() => {
    const entries = Object.entries(editDetect?.verdicts ?? {});
    return {
      present: entries.filter(([, verdict]) => verdict === 'present').map(([protocol]) => protocol),
      inconclusive: entries.some(([, verdict]) => verdict === 'unknown'),
    };
  }, [editDetect]);
  /** The field belongs to the dialog, the probe to the def: they must agree before a
   *  verdict can be shown as a statement about what the operator is looking at. */
  const editUrlDirty = !!editDef && editDef.baseURL.trim() !== editDef.savedBaseURL.trim();
  const clearEditDetect = () => {
    editDetectSeq.current += 1;
    editDetectCtrl.current?.abort();
    editDetectCtrl.current = null;
    setEditDetect(null);
    setEditDetectReason(null);
  };
  const runEditDetect = () => {
    if (!editDef || editUrlDirty) return;
    const { id } = editDef;
    const url = editDef.savedBaseURL.trim();
    const seq = ++editDetectSeq.current;
    editDetectCtrl.current?.abort();
    const ctrl = new AbortController();
    editDetectCtrl.current = ctrl;
    setEditDetectReason(null);
    setEditDetect({ url, running: true, verdicts: {} });
    void opencodeApi
      .detectProviderProtocolsFor(id, ctrl.signal)
      .then((res) => {
        if (seq !== editDetectSeq.current) return;
        setEditDetect({ url, running: false, verdicts: res.protocols ?? {} });
      })
      .catch((err: any) => {
        if (seq !== editDetectSeq.current || ctrl.signal.aborted) return;
        setEditDetect(null);
        const reason = err?.reasonCode;
        if (reason === 'no_key' || reason === 'no_enabled_credential' || reason === 'no_base_url') {
          setEditDetectReason(reason);
        } else {
          toast.error(reasonError(err));
        }
      });
  };
  const appendEditDetectedProtocol = (protocol: string) => {
    if (!editDef || editDef.protocols.includes(protocol)) return;
    setEditDef({ ...editDef, protocols: [...editDef.protocols, protocol] });
  };
  const promoteEditDetectedProtocol = (protocol: string) => {
    if (!editDef) return;
    setEditDef({ ...editDef, protocols: [protocol, ...editDef.protocols.filter((p) => p !== protocol)] });
  };
  /** Every dismissal path of the def edit dialog (×, Escape, backdrop, Cancel)
   *  goes through here, so none of them can close under an in-flight save. A verdict
   *  belongs to the dialog it was asked in, so leaving drops it too. */
  const closeDefEdit = () => { if (!savingDef) { setEditDef(null); setEditCustomProtocolDraft(''); clearEditDetect(); } };
  const openDefEdit = (p: OpenCodeProviderView) => {
    setEditDef({
      id: p.id,
      name: p.name ?? '',
      baseURL: p.baseURL ?? '',
      // What detection dials, kept beside the editable copy: the probe pairs THIS url
      // with the bound credential, so a field that has drifted from it must not be
      // described by a verdict about the old one.
      savedBaseURL: p.baseURL ?? '',
      // What the def declares, nothing more. An empty list is a faithful display, not
      // a missing fact: it already means openai-chat downstream, and the writer
      // materializes that default on the next save whether the operator touched the
      // field or not (user-config.ts `DEFAULT_PROTOCOLS`).
      protocols: p.protocols ?? [],
      pullPattern: p.autoPullPattern ?? '',
      headerRows: headersToRows(p.headers),
      logo: p.logo,
    });
    setEditCustomProtocolDraft('');
    clearEditDetect();
  };
  /** Upload a logo for ANY rendered provider id — a def (edit dialog)
   *  or a catalog-covered row (connect tab). The logo is console
   *  state; it applies immediately, no def field involved. */
  const uploadLogoFor = async (id: string, file: File) => {
    if (file.size > PROVIDER_LOGO_MAX_BYTES) {
      toast.error(t('op.logoTooLarge'));
      return;
    }
    try {
      await opencodeApi.uploadProviderLogo(id, file);
      toast.success(t('op.logoSaved'));
      await refreshAll();
      await loadCatalog();
    } catch (err) {
      toast.error(reasonError(err));
    }
  };
  /** Replace the def's uploaded logo. Applies immediately (the logo is
   *  console state, not a def field — the dialog's Save is for def
   *  fields), then mirrors the new serving path into the dialog. */
  const replaceDefLogo = async (file: File) => {
    if (!editDef) return;
    if (file.size > PROVIDER_LOGO_MAX_BYTES) {
      toast.error(t('op.logoTooLarge'));
      return;
    }
    setSavingDef(true);
    try {
      const res = await opencodeApi.uploadProviderLogo(editDef.id, file);
      setEditDef((prev) => (prev ? { ...prev, logo: res.logo } : prev));
      toast.success(t('op.logoSaved'));
      await refreshAll();
    } catch (err) {
      toast.error(reasonError(err));
    } finally {
      setSavingDef(false);
    }
  };
  /** Clear the def's uploaded logo. Offered only when the current mark
   *  IS the upload — a sourced (catalog/plugin) mark has no upload to
   *  remove, and removing it here would lie about what was deleted. */
  const removeDefLogo = async () => {
    if (!editDef || !opencodeApi.isProviderLogoPath(editDef.logo, editDef.id)) return;
    setSavingDef(true);
    try {
      await opencodeApi.deleteProviderLogo(editDef.id);
      setEditDef((prev) => (prev ? { ...prev, logo: undefined } : prev));
      toast.success(t('op.logoRemoved'));
      await refreshAll();
    } catch (err) {
      toast.error(reasonError(err));
    } finally {
      setSavingDef(false);
    }
  };
  const saveDefEdit = async () => {
    if (!editDef) return;
    setSavingDef(true);
    try {
      await opencodeApi.updateProvider(editDef.id, {
        name: editDef.name.trim() || undefined,
        baseURL: editDef.baseURL.trim() || undefined,
        protocols: editDef.protocols,
        // Always sent: an emptied editor CLEARS the def's headers (the
        // backend contract is presence = full replace).
        headers: rowsToHeaders(editDef.headerRows) ?? {},
        // Same presence contract: blank clears the auto-pull whitelist entry.
        pullPattern: editDef.pullPattern.trim(),
      });
      showNotice(t('op.saveDefDone'));
      setEditDef(null); setEditCustomProtocolDraft('');
      // A save can move the URL the verdict was about.
      clearEditDetect();
      await refreshAll();
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setSavingDef(false);
    }
  };
  const [activeTab, setActiveTab] = useState<'connected' | 'catalog' | 'custom' | 'sync'>('connected');
  /** Async protocol detection for the create form. The probe asks each protocol's OWN
   *  dial endpoint with an unexecutable body (no messages, an impossible model id), so it
   *  spends zero tokens, cannot produce content, and still separates chat from responses —
   *  which share a `/models` mount and answer shape. It dials through `proxiedFetch`, so
   *  the operator's egress policy applies exactly as it will to a real call.
   *
   *  It runs only once a key is in the field. It fills `form.protocols` in exactly one
   *  case — the declaration is EMPTY, where the field would otherwise silently mean
   *  `openai-chat` (backend `primaryProtocol()`) whatever the host turns out to speak. Into
   *  a non-empty list nothing is ever written: `protocols[0]` is the primary wire the
   *  executor dials, so a silent reorder is a routing change, and those verdicts stay
   *  clickable chips. A stale row hides itself (`detect.url` no longer matches the field)
   *  instead of showing a verdict for a URL that was just edited. */
  const [detect, setDetect] = useState<{ url: string; running: boolean; verdicts: ProtocolPresenceMap } | null>(null);
  /** The map is one protocol per key; these two lines are the whole read of it. */
  const detection = useMemo(() => {
    const entries = Object.entries(detect?.verdicts ?? {});
    return {
      present: entries.filter(([, verdict]) => verdict === 'present').map(([protocol]) => protocol),
      inconclusive: entries.some(([, verdict]) => verdict === 'unknown'),
    };
  }, [detect]);
  const detectSeq = useRef(0);
  /** Bumped by the row's re-check button: the verdicts depend on the URL, key and headers,
   *  so clearing the declaration alone cannot start a probe — this is the extra dep that
   *  lets the operator ask again without touching the key field. */
  const [detectNonce, setDetectNonce] = useState(0);
  useEffect(() => {
    const url = form.baseURL.trim();
    const key = form.apiKey.trim();
    const seq = ++detectSeq.current;
    // Key first, or the row is noise: an unauthenticated knock lands on the gatekeeper in
    // front of the router, which answers every mount alike (measured on a compatible-mode
    // relay: ONE identical 400 on `/chat/completions`, `/responses` and `/v1/messages`).
    // That names the host's family, not its protocols — and a create without a key is
    // refused by the backend for every credential-carrying protocol anyway.
    if (activeTab !== 'custom' || !key || !/^https?:\/\/[^/\s]+/i.test(url)) {
      setDetect(null);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      if (seq !== detectSeq.current) return;
      setDetect({ url, running: true, verdicts: {} });
      void opencodeApi
        .detectProviderProtocols(
          {
            baseURL: url,
            apiKey: form.apiKey.trim(),
            headers: rowsToHeaders(form.headerRows),
            providerId: form.id.trim() || undefined,
          },
          ctrl.signal,
        )
        .then((res) => {
          if (seq !== detectSeq.current) return;
          const verdicts = res.protocols ?? {};
          setDetect({ url, running: false, verdicts });
          const present = Object.entries(verdicts).filter(([, verdict]) => verdict === 'present').map(([protocol]) => protocol);
          if (!present.length) return;
          // Functional update: the guard is the CURRENT value, not the one this effect
          // closed over when the operator was still typing. Every probe that finds the
          // field empty fills it — a hand-clear is an invitation to re-decide, not a lock.
          setForm((prev) => (prev.protocols.length ? prev : { ...prev, protocols: present }));
        })
        .catch(() => {
          // A cancelled probe, or one the ADMIN plane refused, carries no verdict about
          // the upstream — the row disappears instead of claiming "nothing answered".
          if (seq !== detectSeq.current || ctrl.signal.aborted) return;
          setDetect(null);
        });
    }, PROTOCOL_DETECT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
    // `form.id` rides along only as the egress-policy label; re-probing on a rename is
    // harmless and keeps the verdict attached to the row the operator is filling.
    // `form.protocols` is deliberately NOT a dep: the fill writes it, and a re-check is
    // the operator's own click.
  }, [activeTab, form.baseURL, form.apiKey, form.headerRows, form.id, detectNonce]);
  const appendDetectedProtocol = (protocol: string) => {
    if (form.protocols.includes(protocol)) return;
    setForm({ ...form, protocols: [...form.protocols, protocol] });
  };
  const promoteDetectedProtocol = (protocol: string) => {
    setForm({ ...form, protocols: [protocol, ...form.protocols.filter((p) => p !== protocol)] });
  };
  // Three-state catalog filter (all / connected / unconnected). The old binary
  // "hide connected" toggle could not answer "which catalog entries have I
  // already connected?" — the segmented filter covers both directions.
  const [catalogFilter, setCatalogFilter] = useState<'all' | 'connected' | 'unconnected'>('all');
  // Origin filter: 'all' | 'builtin' | 'custom' | 'plugin' (any) | a plugin id.
  const [catalogOrigin, setCatalogOrigin] = useState('all');
  const [connectedQuery, setConnectedQuery] = useState('');
  const [connectedOrigin, setConnectedOrigin] = useState('all');
  // Takedown filter for the Connected tab: disabled providers stay listed
  // (they are not deleted), so the tab needs an explicit all/enabled/disabled
  // selector instead of relying on the badge as the only signal.
  const [connectedStatus, setConnectedStatus] = useState<'all' | 'enabled' | 'disabled'>('enabled');
  /** Console-local provider consumption order. Edited in ONE ordered dialog
   *  (the toolbar Priority button); Model Combos reads it for auto-create and
   *  per-combo reordering. */
  const [providerPriority, setProviderPriority] = useState<string[]>(readProviderPriority);
  const [priorityOpen, setPriorityOpen] = useState(false);
  /** Focus returns here after the dialog closes (Done / Cancel / Escape). */
  const priorityBtnRef = useRef<HTMLButtonElement | null>(null);
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogPageSize, setCatalogPageSize] = useState(CATALOG_PAGE_SIZE);
  const [connectedPage, setConnectedPage] = useState(1);
  const [connectedPageSize, setConnectedPageSize] = useState(CONNECTED_PAGE_SIZE);
  const [refreshingConnected, setRefreshingConnected] = useState(false);
  // Transient "just copied" marker for a card's endpoint (Check icon swap).
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);
  // Connect landing: a FIRST connection asks the Connected tab to jump to that
  // provider's card (see focusConnectedCard / the effect below).
  const [focusProviderId, setFocusProviderId] = useState<string | null>(null);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  // The backend-owned OCR protocol vocabulary (providers/vocabulary.ts) —
  // dropdown order and display labels come from here, so the gateway's wire
  // truth and the UI never drift apart.
  const [protocolVocabulary, setProtocolVocabulary] = useState<ProtocolVocabularyEntry[]>([]);
  useEffect(() => {
    opencodeApi.getProtocolVocabulary().then(setProtocolVocabulary).catch(() => {
      /* fail-open: the form falls back to the curated list below */
    });
  }, []);

  /** Protocol id → display label (vocabulary-driven). */
  const displayProtocol = useCallback((protocol?: string): string | undefined => {
    if (!protocol) return undefined;
    const hit = protocolVocabulary.find((e) => e.package === protocol || e.alias === protocol);
    return hit ? hit.alias : protocol;
  }, [protocolVocabulary]);

  // Protocol dropdown options: the vocabulary's ordered ids ARE the list — the
  // wire truth is backend data, not a frontend copy. Catalog-observed packages
  // do NOT ride through: the catalog carries unroutable SDKs (azure, bedrock,
  // vertex — SDK-side signing). Anything else can still be typed.
  const protocolOptions = useMemo(
    () => (protocolVocabulary.length > 0 ? protocolVocabulary.map((e) => e.alias) : FALLBACK_PROTOCOL_VOCABULARY.map((e) => e.alias)),
    [protocolVocabulary]
  );

  /**
   * AXIS 1 of the key gate — does the PRIMARY WIRE want a key at all? The backend
   * refuses a def that routes nothing: with no credential it is excluded from the
   * routing pool (`no_credential`, providers/boot-direct.ts) and has no console row
   * either (the Connected tab lists providers WITH a credential, the connect catalog
   * drops pure defs-file rows), so a keyless create is a record the operator can
   * neither see nor delete. The exception is a protocol whose model-service plugin
   * declares a login-less mode — read from the `credentialless` flag on the same
   * vocabulary rows the dropdown renders, never a frontend list. Empty protocols mean
   * the `openai-chat` default (backend `primaryProtocol()`), so a blank list wants one.
   */
  const customKeyWanted = useMemo(() => {
    const primary = form.protocols[0] || DEFAULT_PROVIDER_PROTOCOL;
    return protocolVocabulary.find((e) => e.alias === primary || e.package === primary)?.credentialless !== true;
  }, [form.protocols, protocolVocabulary]);

  const connectedIds = useMemo(() => new Set(ocProviders.map((p) => p.id)), [ocProviders]);
  // "Hide connected" in the catalog tab means HAS A CREDENTIAL — a merely
  // defined provider (e.g. a plugin-registered preset awaiting its key) must
  // stay searchable; connectedIds is the pre-write snapshot for the connect flow.
  /**
   * The providers that are actually CONNECTED — a credential exists for them.
   * One derivation for every consumer on this page (card list, badge, status
   * counts, origin options, catalog "connected" filter), so they can never
   * disagree.
   *
   * A DEF is not a connection: plugin presets, the boot credential-bind sweep
   * and a hand-written defs entry all materialize nodes with no key behind
   * them. Those stay fully registered and routable — they are simply not
   * "connected", and the catalog tab is where they surface as connectable
   * rows. (Listing them here used to present providers the operator never
   * connected, including ones they had deliberately deleted.)
   */
  const keyedProviders = useMemo(() => ocProviders.filter((p) => p.auth.connected), [ocProviders]);
  const keyedProviderIds = useMemo(() => new Set(keyedProviders.map((p) => p.id)), [keyedProviders]);

  /**
   * AXIS 2 — does this ID already hold a credential? A credential outlives a def
   * deleted without `purgeAuth`, and `POST /api/admin/providers` accepts an empty body
   * key in that case (it consults the bound store, exactly as boot resolves
   * `inlineKey || storeCreds[0]?.key || resolved?.key`). Re-connecting the def of a
   * still-keyed provider is therefore a routable record, so the form must not demand a
   * key the gateway would ignore — the gate stays one rule with the server.
   */
  const customKeyBound =
    form.id.trim() !== '' && keyedProviderIds.has(form.id.trim());
  const customKeyRequired = customKeyWanted && !customKeyBound;

  /** Effective order for the cards: saved preference first, then unlisted
   *  connected providers by id (the same fallback auto-create uses). */
  const priorityOrder = useMemo(() => {
    const connected = keyedProviders.map((p) => p.id);
    const visible = new Set(connected);
    const listed = providerPriority.filter((id) => visible.has(id));
    const seen = new Set(listed);
    return [...listed, ...connected.filter((id) => !seen.has(id)).sort((a, b) => a.localeCompare(b))];
  }, [keyedProviders, providerPriority]);
  const priorityRankById = useMemo(
    () => new Map(priorityOrder.map((id, i) => [id, i] as const)),
    [priorityOrder],
  );
  /** Persist a card edit. Disconnected providers are not editable here, so
   *  their saved preference rides at the tail rather than being dropped. */
  const commitProviderPriority = useCallback((next: readonly string[]) => {
    const clean = normalizeProviderPriority(next);
    setProviderPriority(clean);
    writeProviderPriority(clean);
  }, []);
  /** Every close path restores focus to the toolbar trigger. */
  const closePriorityDialog = useCallback(() => {
    setPriorityOpen(false);
    requestAnimationFrame(() => priorityBtnRef.current?.focus());
  }, []);
  /** Dialog rows: the keyed set in effective order, carrying identity. */
  const priorityRows = useMemo(
    () => priorityOrder.map((id) => {
      const provider = keyedProviders.find((p) => p.id === id);
      return { id, name: provider?.name, logo: provider?.logo };
    }),
    [keyedProviders, priorityOrder],
  );

  // Decision 1: whether a submitted key ADDS an credential or OVERWRITES the only
  // one is a capability of the bound store, never a name-check on `kind` — the
  // ocr landing gets append semantics for free, a future single-credential store
  // would get overwrite without the UI changing.
  const multiCredentialStore = !!storeStatus?.capabilities.multiCredential;
  /**
   * The file the BOUND store addresses — the truth behind every "stored in X"
   * claim on this page. Since the credential-truth unification the factory binds
   * the OCR book only (credentials/sync.ts), so today this is `credentials.json`;
   * the name is still READ from the status endpoint instead of hardcoded —
   * `StoreKind` still carries the opencode-v2 spellings, and an earlier build that
   * assumed one filename for every binding mislabeled the credential source.
   * Basename only (the full path is printed in the store-status row), and the
   * neutral word when the status endpoint failed — never a guessed filename.
   */
  const sinkLabel = useMemo(() => {
    const file = storeStatus?.credentialFile;
    const base = file ? file.split(/[\\/]/).pop() : '';
    return base || t('op.credentialStoreNeutral');
  }, [storeStatus, t]);
  /**
   * Credential writes on an integration-scoped sink (opencode v2) address a
   * REGISTERED integration. A provider whose integration was retired upstream
   * keeps routing its existing key but refuses every write — and that is exactly
   * the confusing case, because the card looks healthy. Gate the affordance on
   * the same registry the write consults. Absent list = unknown (the registry was
   * unreachable): change NOTHING, let the write answer with its honest 409.
   * Match is case-insensitive, mirroring resolveIntegrationId() on the backend.
   */
  const integrationIds = useMemo(
    () => (storeStatus?.integrations ? new Set(storeStatus.integrations.map((i) => i.toLowerCase())) : null),
    [storeStatus]
  );
  const canWriteCredential = (providerId: string): boolean =>
    integrationIds === null || integrationIds.has(providerId.toLowerCase());
  // `none` alone means the plugin owns login. Absent stays the key form.
  const declinesCredential = (authTypes?: PluginAuthType[]): boolean =>
    Array.isArray(authTypes) && authTypes.includes('none') && !authTypes.some((t) => t === 'key' || t === 'webLogin');
  // ---- per-credential drill-down ----------------------------------------------------
  // The masked detail lives inside storeStatus (GET credential-store carries
  // it) so a write route's refreshed `credentials` array can patch it in place —
  // one source of truth, no second fetch.
  const credentialsByProvider = useMemo(() => {
    const map = new Map<string, CredentialHealth[]>();
    for (const a of storeStatus?.credentials ?? []) if (a.credentials && a.credentials.length > 0) map.set(a.providerId, a.credentials);
    return map;
  }, [storeStatus]);
  const maxCooldownUntil = useMemo(() => {
    let until = 0;
    for (const list of credentialsByProvider.values()) for (const a of list) until = Math.max(until, a.cooldownUntilMs ?? 0);
    return until;
  }, [credentialsByProvider]);
  const now = useCountdownClock(maxCooldownUntil);
  const [pendingCredential, setPendingCredential] = useState<string | null>(null);
  // Credential whose label / spread-weight dialog is open. The row cells never
  // own an input (an inline editor overflowed the measured column); the dialog
  // stays open until the write succeeds, so a failure keeps the draft.
  const [renameTarget, setRenameTarget] = useState<CredentialHealth | null>(null);
  const [weightTarget, setWeightTarget] = useState<CredentialHealth | null>(null);
  // Provider whose credential list is open in the zoom dialog (page-scoped:
  // the dialog shares the card rows' handler wiring).
  const [zoomProviderId, setZoomProviderId] = useState<string | null>(null);
  // Full probe-failure text for the card's failure-detail dialog: the row
  // itself only shows the classification (see composeProbeErrorShort).
  const [probeDetail, setProbeDetail] = useState<{ providerId: string; error: string } | null>(null);

  const applyCredentialList = (providerId: string, credentials: CredentialHealth[]) =>
    setStoreStatus((prev) =>
      prev
        ? {
            ...prev,
            credentials: prev.credentials.map((a) =>
              a.providerId !== providerId
                ? a
                : {
                    ...a,
                    credentials,
                    // The overview counters are derivable from the detail list —
                    // patch them too so a disconnect never leaves a stale total.
                    total: credentials.length,
                    routable: credentials.filter((x) => x.routable).length,
                    activeCredentialId: credentials.find((x) => x.active)?.id ?? null,
                  }
            ),
          }
        : prev
    );

  /**
   * Gap #8 tail: known machine codes localize, unknown codes stay raw + loud.
   * The `as` only guides the table lookup — the code string itself arrives
   * untrusted from the HTTP body, and an unknown code never gets a guess.
   */
  const reasonError = (err: any): string => {    const code: string | undefined = err?.reasonCode;
    const key = code
      ? WRITE_REASON_LABEL[code as CredentialWriteReasonCode]
        ?? SYNC_PRECONDITION_LABEL[code as SyncPreconditionCode]
        ?? REVEAL_REASON_LABEL[code as CredentialRevealReasonCode]
      : undefined;
    if (key) return t(key);
    const message = err?.message ?? 'unknown error';
    return code ? t('op.reasonGenericCode', { code, message }) : t('op.reasonGeneric', { message });
  };

  const handleCredentialPin = async (a: CredentialHealth) => {
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      // Reorder is a full permutation: move the pinned row to the head and
      // keep the remaining order stable.
      const list = credentialsByProvider.get(a.providerId) ?? [a];
      const orderedIds = [a.id, ...list.filter((c) => c.id !== a.id).map((c) => c.id)];
      const res = await opencodeApi.reorderProviderCredentials(a.providerId, orderedIds);
      applyCredentialList(a.providerId, res.credentials);
      toast.success(t('op.credentialPinned', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }));
      // The card's own masked key mirrors the default credential — keep it honest.
      await loadOpenCodeProviders();
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  /**
   * Operator takedown toggle. Reversible and non-destructive (the key stays in
   * the store), so no confirmation gate — unlike disconnect, which deletes the
   * only copy and must double-confirm (Decision 8).
   */
  const handleCredentialToggleDisabled = async (a: CredentialHealth) => {
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = a.disabled
        ? await opencodeApi.enableProviderCredential(a.providerId, a.id)
        : await opencodeApi.disableProviderCredential(a.providerId, a.id);
      applyCredentialList(a.providerId, res.credentials);
      if (a.disabled) {
        toast.success(t('op.credentialEnabled', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }));
      } else {
        toast.info(t('op.credentialDisabledOk', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }));
      }
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  /** Empty `label` is the CLEAR gesture (backend: '' is a valid label value). */
  const handleCredentialRename = async (a: CredentialHealth, label: string) => {
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = await opencodeApi.renameProviderCredential(a.providerId, a.id, label);
      applyCredentialList(a.providerId, res.credentials);
      setRenameTarget(null);
      toast.success(label ? t('op.credentialRenamed', { label }) : t('op.credentialLabelCleared'));
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  /** Spread weight commit (page-owned weight dialog). Shapes NEW-session placement only. */
  const handleCredentialWeight = async (a: CredentialHealth, weight: number) => {
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = await opencodeApi.setProviderCredentialWeight(a.providerId, a.id, weight);
      applyCredentialList(a.providerId, res.credentials);
      setWeightTarget(null);
      toast.success(t('op.credentialWeightSet', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')), weight }));
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  const handleCredentialDisconnect = async (a: CredentialHealth) => {
    const name = credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin'));
    const ok = await confirmDialog({
      title: t('op.credentialDisconnectConfirm', { label: name }),
      description: t('op.credentialDisconnectPurge'),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = await opencodeApi.disconnectProviderCredential(a.providerId, a.id);
      applyCredentialList(a.providerId, res.credentials);
      // A delete is a REVOCATION: report the client half honestly instead of a
      // blanket "disconnected" (the OCR row being gone says nothing about the
      // copy opencode routes from).
      const revoke = res.clientRevoke;
      if (revoke?.result === 'deleted') {
        toast.success(t('op.credentialRevokedEverywhere', { label: name, client: revoke.clientId }));
      } else if (revoke?.result === 'failed') {
        toast.info(t('op.credentialRevokeClientFailed', { label: name, reason: revoke.detail ?? t('op.syncGenericFailure') }));
      } else if (revoke) {
        toast.info(t('op.credentialRevokeClientSkipped', { label: name, reason: revoke.result }));
      } else {
        toast.success(t('op.credentialDisconnected', { label: name }));
      }
      // The credential set behind the card changed; the provider view must follow.
      await loadOpenCodeProviders();
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  /**
   * Decision 6 explicit admin door. The suspect flag lives in OCR's own state
   * file, not in the credential store.
   */
  const handleCredentialClearSuspect = async (a: CredentialHealth) => {
    if (!a.keyHashPrefix) return;
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = await api.clearSuspectCredential(a.providerId, a.keyHashPrefix);
      toast.info(res.cleared ? t('op.credentialSuspectCleared', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }) : t('op.credentialSuspectNone', { label: credentialName(a, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }));
      await loadCredentialStore();
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setPendingCredential(null);
    }
  };

  /** Open the overlay editor for one credential: seed the draft from the row's
   *  active rules and pull the live windows so usage shows up immediately. */
  const openLimitsDialog = async (providerId: string, a: CredentialHealth) => {
    if (!a.keyHashPrefix) return;
    setLimitsTarget({ providerId, credential: a });
    setLimitsDraft((a.limits ?? []).map(draftFromRule));
    setLimitsBusy(true);
    try {
      const snap = await api.getRateLimitWindows();
      const subject = `credential:${providerId}:${a.keyHashPrefix}`;
      // The credential's own window rows plus the `#<model>` subject rows a
      // plain upstream 429 cools — a cooled model is skipped with no local rule
      // to explain it, so the model-subject row is the only place the operator
      // can see why.
      setLimitsWindows(
        snap.windows.filter((w) => w.subject === subject || w.subject.startsWith(`${subject}#`))
      );
    } catch (err) {
      console.warn('[ratelimit] live window snapshot fetch failed', err);
      setLimitsWindows([]);
    } finally {
      setLimitsBusy(false);
    }
  };

  /** Upsert the entry (empty compile result = null = remove it). saveConfig
   *  hot-reloads the limiter, so a successful write is already in effect. */
  const handleSaveCredentialLimits = async () => {
    if (!limitsTarget?.credential.keyHashPrefix) return;
    const compiled = compileLimitDrafts(limitsDraft, t);
    if (compiled.error) {
      toast.error(compiled.error);
      return;
    }
    setLimitsBusy(true);
    try {
      const res = await api.setCredentialLimits({
        provider: limitsTarget.providerId,
        keyHashPrefix: limitsTarget.credential.keyHashPrefix,
        limits: compiled.rules ?? null,
      });
      if (!res.success) {
        toast.error(typeof res.error === 'string' && res.error ? res.error : t('common.saveFailed'));
        return;
      }
      toast.success(compiled.rules?.length ? t('op.credentialLimitsSaved') : t('op.credentialLimitsCleared'));
      setLimitsTarget(null);
      await loadCredentialStore(); // the caps ride the withCredentialHealth overlay — refresh rows
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setLimitsBusy(false);
    }
  };

  /**
   * Password dialog — the LOCKED branch of the copy gesture (see
   * `handleCredentialCopyKey`). The key never transits this page's state: every
   * response passes straight into the clipboard and is forgotten.
   */
  const openRevealDialog = (a: CredentialHealth) => {
    setRevealTarget(a);
    setRevealPassword('');
    setRevealError('');
  };

  /**
   * Copy gesture: with the page unlocked (a verified password in `revealPassRef`)
   * this is a silent one-click reveal; otherwise it opens the password dialog and
   * the confirm handler installs the unlock. This is the row's `onCopyKey`.
   */
  const handleCredentialCopyKey = async (a: CredentialHealth) => {
    if (!revealPassRef.current) {
      openRevealDialog(a);
      return;
    }
    setPendingCredential(`${a.providerId}:${a.id}`);
    try {
      const res = await opencodeApi.revealProviderKey(a.providerId, a.id, revealPassRef.current);
      if (!(await copyToClipboard(res.key))) {
        // A failed clipboard write is NOT an API error: surface the localized
        // copy toast instead of routing a machine token through reasonError.
        toast.error(t('op.copyFailed'));
        return;
      }
      toast.success(t('op.credentialKeyCopied'));
    } catch (err: any) {
      if (err?.reasonCode === 'invalid_password') {
        // The held password stopped being true (changed upstream, or the
        // bucket was hot) — take the unlock away and fall back to the dialog.
        revealPassRef.current = '';
        openRevealDialog(a);
      } else {
        toast.error(reasonError(err));
      }
    } finally {
      setPendingCredential(null);
    }
  };

  const handleRevealConfirm = async () => {
    if (!revealTarget || !revealPassword) return;
    setRevealBusy(true);
    try {
      const res = await opencodeApi.revealProviderKey(revealTarget.providerId, revealTarget.id, revealPassword);
      if (!(await copyToClipboard(res.key))) {
        setRevealError(t('op.copyFailed'));
        return;
      }
      revealPassRef.current = revealPassword;
      setRevealTarget(null);
      setRevealPassword('');
      toast.success(t('op.credentialKeyCopiedUnlocked'));
    } catch (err: any) {
      setRevealError(reasonError(err));
    } finally {
      setRevealBusy(false);
    }
  };

  // Origin-filter predicate shared by both tabs: builtin = covered by the
  // built-in models.dev catalog; custom = self-declared AND plugin-free
  // (plugin rows answer to the plugin / per-plugin options instead).
  const matchOrigin = (origin: string, p: { custom: boolean; pluginOrigin?: string }): boolean =>
    origin === 'builtin'
      ? !p.custom
      : origin === 'custom'
        ? p.custom && !p.pluginOrigin
        : origin === 'plugin'
          ? Boolean(p.pluginOrigin)
          : origin === 'all' || p.pluginOrigin === origin;
  // One origin-dropdown option list for both tabs (built from each tab's own
  // plugin id set).
  const originFilterOptions = (pluginIds: string[]) => [
    { value: 'all', label: t('op.filterOriginAll') },
    { value: 'builtin', label: t('op.filterOriginBuiltin') },
    { value: 'custom', label: t('op.filterOriginCustom') },
    { value: 'plugin', label: t('op.filterOriginPlugin') },
    ...pluginIds.map((id) => ({ value: id, label: `${t('op.pluginTag')} · ${id}` })),
  ];
  // Plugin ids among connected providers (mirrors the catalog tab's origin
  // dropdown options). Scoped to the SAME population `connectedResults` renders:
  // an option derived from a def with no credential would be selectable while
  // matching no card (a plugin that registered a preset the operator never
  // connected is exactly that case).
  const connectedPluginIds = useMemo(
    () => [
      ...new Set(
        keyedProviders
          .map((p) => p.pluginOrigin)
          .filter((p): p is string => Boolean(p))
      ),
    ],
    [keyedProviders]
  );
  const connectedResults = useMemo(() => {
    const q = connectedQuery.trim().toLowerCase();
    const list = keyedProviders.filter(
      (p) =>
        !q ||
        p.id.toLowerCase().includes(q) ||
        (p.name || '').toLowerCase().includes(q) ||
        (p.baseURL || '').toLowerCase().includes(q) ||
        p.models.some((m) => m.toLowerCase().includes(q))
    );
    return list
      .filter((p) => matchOrigin(connectedOrigin, p))
      .filter((p) => connectedStatus === 'all' || Boolean(p.disabled) === (connectedStatus === 'disabled'))
      .sort((a, b) =>
        (priorityRankById.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (priorityRankById.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        byDisplayName(a, b)
      );
  }, [keyedProviders, connectedQuery, connectedOrigin, connectedStatus, priorityRankById]);
  const takedownCount = useMemo(() => keyedProviders.filter((p) => p.disabled).length, [keyedProviders]);
  /** The Connected tab's badge and its status-filter counts — the same
   *  population `connectedResults` renders, never `ocProviders.length`. */
  const keyedCount = keyedProviders.length;
  const pagedConnected = useMemo(() => {
    const start = (connectedPage - 1) * connectedPageSize;
    return connectedResults.slice(start, start + connectedPageSize);
  }, [connectedResults, connectedPage, connectedPageSize]);

  /**
   * Land the operator on a provider they JUST connected. A first connection
   * adds a card to the Connected tab, which may sit behind another tab, a
   * filter, or page 2+ — the announcement alone left them to go find it.
   * Filters reset because they were chosen for the OLD list; the destination
   * is "show me the thing I just created".
   */
  const focusConnectedCard = (id: string) => {
    setActiveTab('connected');
    setConnectedQuery('');
    setConnectedOrigin('all');
    setConnectedStatus('enabled');
    setConnectedPage(1);
    setFocusProviderId(id);
  };

  // Second half of the connect landing: once the refreshed list is in hand,
  // flip to the page holding the card, then scroll to and flash it (same
  // one-shot ring as the settings section nav). A miss is final — callers only
  // ask for focus AFTER a successful refresh, so an absent id means the
  // provider did not land in the Connected list (never a "wait longer").
  useEffect(() => {
    if (!focusProviderId) return;
    const index = connectedResults.findIndex((p) => p.id === focusProviderId);
    if (index < 0) {
      setFocusProviderId(null);
      return;
    }
    const targetPage = Math.floor(index / connectedPageSize) + 1;
    if (connectedPage !== targetPage) {
      setConnectedPage(targetPage);
      return;
    }
    setFocusProviderId(null);
    const el = document.getElementById(`provider-card-${focusProviderId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('jump-flash');
    void el.offsetWidth; // restart the CSS animation
    el.classList.add('jump-flash');
  }, [focusProviderId, connectedResults, connectedPage, connectedPageSize]);

  const catalogResults = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    let list = q
      ? catalog.filter((c) => (c.id || '').toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q))
      : [...catalog];
    if (catalogFilter !== 'all') {
      const wantConnected = catalogFilter === 'connected';
      list = list.filter((c) => keyedProviderIds.has(c.id) === wantConnected);
    }
    list = list.filter((c) => matchOrigin(catalogOrigin, c));
    // Same display sort as the Connected tab — a copy, never the state array.
    return list.sort(byDisplayName);
  }, [catalog, catalogQuery, catalogFilter, catalogOrigin, keyedProviderIds]);
  // Plugin ids present in the catalog (for the origin filter dropdown).
  const catalogPluginIds = useMemo(
    () => [...new Set(catalog.map((c) => c.pluginOrigin).filter((p): p is string => Boolean(p)))],
    [catalog]
  );

  // Web-login capability for the unified add-credential dialog: only catalog
  // rows carry webLogin/webLoginSubmit (plugin-driven), so connected-tab cards
  // resolve it through the same catalog snapshot — never a duplicated flag.
  const webLoginByProvider = useMemo(
    () => new Map(catalog.map((c) => [c.id, { webLogin: c.webLogin, webLoginSubmit: c.webLoginSubmit, authTypes: c.authTypes, keyHint: c.keyHint }])),
    [catalog]
  );

  const pagedCatalog = catalogResults.slice(
    (catalogPage - 1) * catalogPageSize,
    catalogPage * catalogPageSize
  );

  // Segmented controls (page tabs, takedown filter): one bordered chip track,
  // the active segment marked by accent text + weight alone — a raised surface
  // (or its own inner border) inside the track read as a second box. Counts
  // stay plain tabular text for the same reason.
  const segStyle = (active: boolean, fontSize = 'var(--text-md)'): React.CSSProperties => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '6px 12px',
    borderRadius: 7,
    fontSize,
    fontWeight: active ? 'var(--font-semibold)' : 'var(--font-medium)',
    color: active ? 'var(--accent)' : 'var(--text-muted)',
    background: 'transparent',
    border: '1px solid transparent',
    cursor: 'pointer',
    transition: 'color 0.15s',
    whiteSpace: 'nowrap',
  });
  const countStyle = (active: boolean): React.CSSProperties => ({
    fontSize: 'var(--text-2xs)',
    fontVariantNumeric: 'tabular-nums',
    color: active ? 'var(--accent)' : 'var(--text-dim)',
  });
  const segTrackStyle: React.CSSProperties = {
    display: 'inline-flex',
    gap: 2,
    padding: 4,
    borderRadius: 10,
    background: 'var(--chip-bg)',
    border: '1px solid var(--card-border)',
    alignSelf: 'flex-start',
    width: 'fit-content',
  };

  const loadOpenCodeProviders = async (): Promise<OpenCodeProviderView[] | null> => {
    try {
      const res = await opencodeApi.listProviders();
      setOcProviders(res.providers);
      setOcError('');
      return res.providers;
    } catch (err: any) {
      setOcError(err.message);
      return null;
    }
  };

  // Badge source. Quiet on failure: an unreachable status endpoint
  // must not fake-red the page — the badge simply stays absent. The resolved
  // status (or null) is also RETURNED so the delete flow can re-arbitrate the
  // Decision 8 confirm without waiting for the state round-trip.
  const loadCredentialStore = async (): Promise<CredentialStoreStatus | null> => {
    try {
      const res = await opencodeApi.getCredentialStore();
      setStoreStatus(res.store);
      return res.store;
    } catch {
      setStoreStatus(null);
      return null;
    }
  };

  // ---- credential sync (client ⇄ OCR file) ---------------------------------
  const [syncClients, setSyncClients] = useState<CredentialSyncClientView[]>([]);
  // `${clientId}:${direction}` of the in-flight manual run — one direction at a
  // time per client; both of the client's buttons disable while it runs.
  const [syncBusyKey, setSyncBusyKey] = useState<string | null>(null);

  const loadCredentialSync = async (): Promise<void> => {
    try {
      const res = await opencodeApi.getCredentialSync();
      setSyncClients(res.clients || []);
    } catch {
      // unreachable status endpoint must not fake-red the tab — it stays empty
    }
  };

  const handleSyncToggle = async (clientId: string, direction: 'read' | 'write', enabled: boolean) => {
    // Optimistic patch; the persisted echo (or a reload on failure) wins.
    setSyncClients((prev) =>
      prev.map((c) => (c.id === clientId ? { ...c, [direction === 'read' ? 'autoRead' : 'autoWrite']: enabled } : c))
    );
    try {
      const res = await opencodeApi.toggleCredentialSync(clientId, direction, enabled);
      setSyncClients((prev) => prev.map((c) => (c.id === clientId ? { ...res.client, id: clientId } : c)));
    } catch (err: any) {
      showNotice(err?.message ?? String(err), 'err');
      loadCredentialSync();
    }
  };

  const handleSyncRun = async (clientId: string, direction: 'read' | 'write') => {
    setSyncBusyKey(`${clientId}:${direction}`);
    const started = Date.now();
    try {
      const res = await opencodeApi.runCredentialSync(clientId, direction);
      // Perceptible-click floor, same contract as the rest of this page.
      const elapsed = Date.now() - started;
      if (elapsed < MIN_SPIN_MS) await sleep(MIN_SPIN_MS - elapsed);
      await loadCredentialSync();
      // The run reports gate/entry failures in-band (HTTP 200) — surface them.
      // Wording mirrors the "last synced" cell so toast and table agree.
      const outcome = direction === 'read' ? res.read : res.write;
      const failed = outcome?.entries.filter((e) => e.action === 'failed').length ?? 0;
      const label = t(direction === 'read' ? 'op.syncPull' : 'op.syncPush');
      const summary = outcome
        ? [syncOutcomeText(outcome, t), ...syncOutcomeWarnings(outcome, t)].filter(Boolean).join(' · ')
        : t('op.syncGenericFailure');
      if (!outcome || outcome.precondition || failed > 0) {
        toast.error(t('op.syncToastFail', { label, summary }));
      } else if (outcome.entries.length === 0) {
        toast.info(t('op.syncToastOk', { label, summary }));
      } else {
        toast.success(t('op.syncToastOk', { label, summary }));
      }
    } catch (err: any) {
      toast.error(reasonError(err));
      await sleep(MIN_SPIN_MS); // the spinner must stay perceptible on failure too
      loadCredentialSync();
    } finally {
      setSyncBusyKey(null);
    }
  };

  /** Returns whether the fetch succeeded. On a MANUAL refresh failure the
   * loaded catalog is kept (the caller surfaces an error notice — emptying the
   * list on a hiccup would destroy good data, cp-dataloss); initial load keeps
   * its original reset-to-empty behavior. */
  const loadCatalog = async (refresh = false): Promise<boolean> => {
    try {
      const res = await opencodeApi.catalog(refresh);
      setCatalog(res.providers);
      setCatalogSource(res.source);
      return true;
    } catch {
      if (!refresh) {
        setCatalog([]);
        setCatalogSource('none');
      }
      return false;
    }
  };

  useEffect(() => {
    // Catalog + auth session are mount-once. The provider/credential-store
    // rosters moved to the tab-entry effect below — the initial 'connected'
    // tab triggers them there, without a duplicate mount fetch.
    loadCatalog();
    api
      .getAuthSession()
      .then((s) => setCanRevealKey(Boolean(s.webAuth?.hasPassword)))
      .catch(() => setCanRevealKey(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every tab entry re-pulls that tab's own data — outcomes and rosters move
  // without page reloads (auto-sync runs on the gateway; other surfaces mutate
  // credentials) and a stale view invites wrong actions. The catalog tab is
  // deliberately absent: its loader resets the list to empty on failure and the
  // tab carries an explicit refresh button instead.
  useEffect(() => {
    if (activeTab === 'connected' || activeTab === 'custom') refreshAll();
    else if (activeTab === 'sync') loadCredentialSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  // The connected roster carries live badges (quota per credential, rate-limit
  // and breaker state) that the gateway mutates on its own cadence without any
  // page action. Re-read once a minute — but only while the tab is actually
  // being looked at: a hidden document and an open dialog (`data-ocr-dialog`)
  // have no reader, and re-rendering rows behind a form only risks disturbing
  // it. The manual refresh button is still the way to force a read.
  useEffect(() => {
    if (activeTab !== 'connected') return;
    const timer = setInterval(() => {
      if (document.hidden || document.querySelector('[data-ocr-dialog]')) return;
      void refreshAll();
    }, QUOTA_SNAPSHOT_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  // Deep link from /models: /providers?openModels=<id> opens the model
  // maintenance dialog once the list has loaded. Every connected row owns a
  // defs node, so presence is the only gate.
  useEffect(() => {
    const target = searchParams.get('openModels');
    if (!target || ocProviders.length === 0) return;
    if (ocProviders.some((x) => x.id === target)) setModelsPanelId(target);
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocProviders, searchParams]);

  const noticeTimer = useRef<ReturnType<typeof setTimeout>>();
  const showNotice = (msg: string, tone: 'ok' | 'err' = 'ok') => {
    clearTimeout(noticeTimer.current); // a newer notice owns the dismiss timer
    setNotice(msg);
    setNoticeTone(tone);
    noticeTimer.current = setTimeout(() => setNotice(''), 4000);
  };

  /** Credential mutations change both the provider view AND the bound-store status. */
  const refreshAll = async (): Promise<boolean> => {
    const [providers] = await Promise.all([loadOpenCodeProviders(), loadCredentialStore()]);
    return providers !== null;
  };

  /**
   * Report what the connect-time model book did. The announcement rule for every
   * "hand this key to the store" gesture lives with `announceConnect`; this half
   * is the connect-time FILL outcome, which every door shares.
   *
   * `modelsFilled: 0` alone is ambiguous: the pull may have found nothing new
   * because the book was ALREADY full (the common reconnect), or because the
   * upstream refused. `fillError` separates the two — and it must be shown
   * first, since "connected, 0 models" reads as success when the lane is dead. */
  const announceFill = (
    fill: { modelsFilled?: number; fillError?: string; fillWarning?: string } | undefined,
    /** The success sentence for THIS door — shown when the fill said nothing
     *  (an already-complete book). Absent = a silent success is acceptable. */
    okNotice?: string
  ) => {
    if (!fill) {
      if (okNotice) showNotice(okNotice);
      return;
    }
    if (fill.fillError) {
      toast.error(t('op.connectModelsFailed', { reason: fill.fillError }));
      return;
    }
    if ((fill.modelsFilled ?? 0) > 0) {
      // A lane that connected but could not read its book still counts: say the
      // connection worked and mention the pull problem separately, so the operator
      // knows the provider IS routed and only its model list is missing.
      toast.success(t('op.connectModelsFilled', { n: String(fill.modelsFilled) }));
      if (fill.fillWarning) toast.info(fill.fillWarning);
      return;
    }
    // 0 new rows with no error means the book was already complete — stay silent
    // about the pull, but the CONNECT still succeeds and must say so somewhere.
    if (fill.fillWarning) toast.info(fill.fillWarning);
    else if (okNotice) showNotice(okNotice);
  };

  /**
   * One announcement rule for every "hand this key to the store" gesture (the
   * catalog connect and the card key submit are the SAME route): dedup says
   * which credential already owns the key, a first connection says connected, and a
   * key onto an already-connected provider states what the sink actually did —
   * appended an credential (multi-credential store) or replaced the only one.
   */
  const announceConnect = (res: Awaited<ReturnType<typeof opencodeApi.connectProvider>>, id: string) => {
    announceFill(res);
    // A NEW key lifts a provider-level takedown (backend rule); say so, or the
    // provider silently rejoining the pool reads as a refresh artifact.
    if (res.providerReEnabled) toast.success(t('op.providerAutoEnabled', { id }));
    if (res.deduped) {
      toast.info(t('op.keyAlreadyExists', { label: res.credential ? credentialName(res.credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) : id }));
      return;
    }
    if (!connectedIds.has(id)) {
      showNotice(t('op.connectOk', { sink: sinkLabel }));
      return;
    }
    // The sink moved the default credential and we moved it back — say so, or the
    // operator cannot tell why the new row is not starred.
    if (res.headPreserved) {
      const added = res.credential ? credentialName(res.credential, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) : id;
      toast.info(t('op.headPreserved', { added, head: credentialName(res.headPreserved, t('op.credentialUnnamed'), t('op.credentialMachineLogin')) }));
      return;
    }
    showNotice(t(multiCredentialStore ? 'op.keyAdded' : 'op.keyUpdated', { sink: sinkLabel }));
  };

  /** Enable a preset that logs in outside the credential store.
   *
   *  A refusal here is NOT a transient error: this door's only credential is the
   *  machine's CLI login, so "not connected" has to be said plainly, with the ways
   *  out offered in the dialog's own vocabulary instead of a shell command. */
  const connectLocal = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await opencodeApi.connectLocal(id);
      announceFill(res, t('op.connectLocalOk'));
      const [providersOk] = await Promise.all([refreshAll(), loadCatalog()]);
      // This door only exists for a NOT-yet-connected provider, so a success
      // always grows the Connected tab — land on the new card.
      if (providersOk) focusConnectedCard(id);
    } catch (err: any) {
      if (err?.reasonCode === 'local_login_unavailable') {
        toast.error(t('op.connectLocalNoLogin'));
      } else {
        showNotice(reasonError(err), 'err');
      }
    } finally {
      setBusy(false);
    }
  };

  /** Batch test: bounded concurrency over the currently visible connected providers. */
  const handleTestAllProviders = () =>
    testAllTargets(connectedResults.map((p) => ({ key: p.id, providerId: p.id })));

  const handleDelete = async (p: OpenCodeProviderView) => {
    // Decision 8: the OCR file is the credential truth — the purge deletes its
    // rows, so the confirm names the sink. If the key is also synced into
    // opencode, the client keeps its copy until the next sync run.
    // Three-layer honesty about the def-node judgment: the view's `defNode`
    // is a list-load snapshot; the backend re-checks the file at DELETE time
    // (its runtime check is the only actor). Between those moments a def node
    // can appear or vanish (concurrent sessions edit the defs file), so the
    // confirm wording re-checks right before the dialog, and the success
    // toast follows the response's runtime `defRemoved` — never a snapshot.
    let hasDefNode = p.defNode;
    try {
      const fresh = (await opencodeApi.listProviders()).providers.find((x) => x.id === p.id);
      if (fresh) hasDefNode = fresh.defNode;
    } catch {
      // keep the snapshot — an unreachable list endpoint must not block the dialog
    }
    const ok = await confirmDialog({
      title: hasDefNode ? t('op.deleteConfirm', { id: p.id }) : t('op.deleteConfirmCredOnly', { id: p.id }),
      description: t(hasDefNode ? 'op.deletePurge' : 'op.deletePurgeCredOnly', { sink: sinkLabel }),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await opencodeApi.deleteProvider(p.id, true);
      const failed = res.purge?.failed ?? [];
      // Decision 8 honesty: the config node may be gone while keys are NOT —
      // never show the plain 'deleted' notice when the store reports a partial
      // purge (success=false whenever attempted>0 && removed<attempted; the
      // double test guards against a malformed reply claiming success).
      if (res.success === false || failed.length > 0) {
        const detail =
          failed.map((f) => `${f.credentialId}: ${f.reason}`).join('; ') || t('op.purgeFailedUnknown');
        toast.error(t('op.purgeFailed', { detail }));
      } else {
        // Runtime truth wins: a def that appeared/vanished after the pre-dialog
        // re-check is reported as it actually happened.
        const defRemoved = res.defRemoved ?? hasDefNode;
        showNotice(t(defRemoved ? 'op.deleted' : 'op.deletedCredOnly'));
      }
      await refreshAll();
    } catch (err: any) {
      toast.error(reasonError(err));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Provider-level operator takedown — the coarse counterpart of the
   * per-credential switch. The card, defs node, models and credentials all
   * stay; the backend drops the provider from the routing pool in the same
   * request, so `/v1/models` follows immediately and a single click restores
   * exactly the previous pool.
   */
  const handleToggleProviderDisabled = async (p: OpenCodeProviderView) => {
    const disabling = !p.disabled;
    if (disabling) {
      const ok = await confirmDialog({
        title: t('op.providerDisableConfirmTitle', { id: p.id }),
        description: t('op.providerDisableConfirmDesc', { n: p.modelsCount ?? p.models.length }),
        danger: true,
        confirmLabel: t('op.providerDisable'),
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      if (disabling) await opencodeApi.disableProvider(p.id);
      else await opencodeApi.enableProvider(p.id);
      toast.success(t(disabling ? 'op.providerDisabledToast' : 'op.providerEnabledToast', { id: p.id }));
      await loadOpenCodeProviders();
    } catch (err) {
      toast.error(reasonError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCustom = async () => {
    const id = form.id.trim();
    if (!id || !form.baseURL.trim()) {
      toast.error(t('op.idAndUrlRequired'));
      return;
    }
    // Same gate as the backend refusal, on both of its axes: a def with no key
    // anywhere routes nothing and has no row, while an id that already holds a
    // credential is routable without a body value. Never send a create the server
    // would reject, and never block one it would accept.
    if (customKeyRequired && !form.apiKey.trim()) {
      toast.error(t('op.keyRequired'));
      return;
    }
    if (formLogo && formLogo.size > PROVIDER_LOGO_MAX_BYTES) {
      toast.error(t('op.logoTooLarge'));
      return;
    }
    setBusy(true);
    try {
      await opencodeApi.createProvider({
        id,
        name: form.name.trim() || undefined,
        baseURL: form.baseURL.trim(),
        // Absent when nothing was picked. On a create the two shapes are one outcome —
        // the writer materializes openai-chat for an empty set either way
        // (user-config.ts `DEFAULT_PROTOCOLS`) — and the edit dialog sends the raw
        // list because there `[]` means "cleared" and must not read back as untouched.
        protocols: form.protocols.length ? form.protocols : undefined,
        headers: rowsToHeaders(form.headerRows),
        apiKey: form.apiKey.trim() || undefined,
        pullPattern: form.pullPattern.trim() || undefined,
      });
      // The logo decorates the NOW-EXISTING def — uploaded after the
      // create. Best-effort: a failed upload keeps the def and the edit
      // dialog offers a retry, so it never rolls back the provider.
      if (formLogo) {
        try {
          await opencodeApi.uploadProviderLogo(id, formLogo);
          showNotice(t('op.logoSaved'));
        } catch (err) {
          toast.error(reasonError(err));
        }
      }
      showNotice(t('op.customTitle') + ' ✓');
      resetCustomForm();
      // Landing mirrors every other connect door: the created provider grows the
      // Connected tab, so land on its card. The refreshed roster is the arbiter —
      // an env reference this gateway cannot resolve, or a login-less protocol
      // whose def carries no credential, still has no Connected row, so there is
      // no card to land on and the form stays put.
      const [providers] = await Promise.all([loadOpenCodeProviders(), loadCredentialStore()]);
      if (providers?.some((p) => p.id === id && p.auth.connected)) focusConnectedCard(id);
    } catch (err: any) {
      toast.error(reasonError(err));
      // The def may have survived the failure (integration_unmatched keeps it for
      // the post-restart retry) — refresh so the row shows up without a manual reload.
      await refreshAll();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%' }}>
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column'}}>
        <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <Plug size={ICON_SIZE['lg']} color="var(--accent)" />
          <span style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-lg)' }}>{t('op.title')}</span>
        </div>
        {/* No tooltip here: the bound store's FULL path is printed in the
            store-status row below, and the client config path belongs to the
            Clients page — hovering this sentence for it named a file the
            sentence never mentions. */}
        <p style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)', margin: '0 0 12px' }}>{t('op.desc', { sink: sinkLabel })}</p>

        {notice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: noticeTone === 'err' ? 'color-mix(in srgb, var(--accent-rose) 12%, transparent)' : 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: `1px solid ${noticeTone === 'err' ? 'color-mix(in srgb, var(--accent-rose) 30%, transparent)' : 'color-mix(in srgb, var(--accent-emerald) 30%, transparent)'}`, color: noticeTone === 'err' ? 'var(--accent-rose)' : 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            {noticeTone === 'err' ? <AlertTriangle size={ICON_SIZE['md']} /> : <Check size={ICON_SIZE['md']} />}
            <span>{notice}</span>
          </div>
        )}
        {ocError && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-rose) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)', color: 'var(--accent-rose)', fontSize: 'var(--text-md)', marginBottom: '16px' }}>
            {ocError}
          </div>
        )}

        {/* ---- Tabs ---- */}
        <div
          role="tablist"
          style={{ ...segTrackStyle, marginBottom: 12 }}
        >
          <button
            role="tab"
            aria-selected={activeTab === 'connected'}
            style={segStyle(activeTab === 'connected')}
            onClick={() => setActiveTab('connected')}
          >
            <Plug size={ICON_SIZE['sm']} />
            <span>{t('op.tabConnected')}</span>
            <span style={countStyle(activeTab === 'connected')}>{keyedCount}</span>
          </button>
          <button
            role="tab"
            aria-selected={activeTab === 'catalog'}
            style={segStyle(activeTab === 'catalog')}
            onClick={() => setActiveTab('catalog')}
          >
            <CloudDownload size={ICON_SIZE['sm']} />
            <span>{t('op.tabCatalog')}</span>
            <span style={countStyle(activeTab === 'catalog')}>{catalogResults.length}</span>
          </button>
          <button
            role="tab"
            aria-selected={activeTab === 'custom'}
            style={segStyle(activeTab === 'custom')}
            onClick={() => setActiveTab('custom')}
          >
            <Plus size={ICON_SIZE['sm']} />
            <span>{t('op.tabCustom')}</span>
          </button>
          <button
            role="tab"
            aria-selected={activeTab === 'sync'}
            style={segStyle(activeTab === 'sync')}
            onClick={() => setActiveTab('sync')}
          >
            <RefreshCw size={ICON_SIZE['sm']} />
            <span>{t('op.syncTab')}</span>
          </button>
        </div>

        {/* Scrollable tab content: the tab bars stay fixed, long lists scroll here. */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {activeTab === 'connected' && (<>
        {/* ---- Connected providers: bound credential-store status (defs file providers map ∪ bound store) ---- */}
        {/* Full-height flex column: the store-status note + filter toolbar stay
            pinned, only the provider card grid scrolls in the nested container. */}
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        {storeStatus && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, margin: '0 0 12px', flexShrink: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {storeStatus.degradedCode ? (
                <span
                  style={{ ...badgeStyle('var(--accent-amber)', 'color-mix(in srgb, var(--accent-amber) 12%, transparent)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}
                  title={storeStatus.detail}
                >
                  <AlertTriangle size={ICON_SIZE['2xs']} />
                  {t(STORE_DEGRADED_LABEL[storeStatus.degradedCode] ?? 'op.storeDegradedGeneric')}
                </span>
              ) : (
                <span style={badgeStyle('var(--text-dim)', 'var(--chip-bg)')}>
                  {t(STORE_KIND_LABEL[storeStatus.kind] ?? storeStatus.kind)}
                </span>
              )}
              <span
                style={{ fontSize: 'var(--text-2xs)', fontFamily: FONT_MONO, color: 'var(--text-muted)', maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={`${t('op.storeCredentialFile')}: ${storeStatus.credentialFile}`}
              >
                {storeStatus.credentialFile}
              </span>
            </div>
            {storeStatus.excluded.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 2 }}>
                <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)' }}>
                  {t('op.excludedTitle', { n: storeStatus.excluded.length })}
                </span>
                {storeStatus.excluded.map((e) => (
                  <div key={`${e.provider}:${e.reasonCode}`} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }} title={e.detail}>
                    <span style={{ fontFamily: FONT_MONO }}>{e.provider}</span>
                    <span> — {t(EXCLUDED_REASON_LABEL[e.reasonCode] ?? e.reasonCode)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {/* Divider under the toolbar separates the filter controls from the
            provider card grid (the catalog tab has the same rule). */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', flexShrink: 0, borderBottom: '1px solid var(--card-border)', paddingBottom: 12, marginBottom: 14 }}>
          {/* Takedown state leads the toolbar as a segmented control (three
              fixed states, no need to open a menu): disabled providers stay
              in the list, so this is the fastest way to find them. Origin
              below it then narrows within the chosen state. */}
          <div role="group" aria-label={t('op.filterStatus')} style={{ ...segTrackStyle, flexShrink: 0 }}>
            {([
              ['all', t('op.filterStatusAll'), keyedCount],
              ['enabled', t('op.filterStatusEnabled'), keyedCount - takedownCount],
              ['disabled', t('op.filterStatusDisabled'), takedownCount],
            ] as const).map(([value, label, count]) => {
              const active = connectedStatus === value;
              return (
                <button
                  key={value}
                  aria-pressed={active}
                  style={segStyle(active, 'var(--text-sm)')}
                  onClick={() => { setConnectedStatus(value); setConnectedPage(1); }}
                >
                  <span>{label}</span>
                  <span style={countStyle(active)}>{count}</span>
                </button>
              );
            })}
          </div>
          {/* Origin filter: the second-coarsest selector, refining the
              takedown state above (same shape as the catalog tab's). */}
          <Combobox
            style={{ fontSize: 'var(--text-sm)', flexShrink: 0, width: 'fit-content', minWidth: 180 }}
            forceFilter
            value={connectedOrigin}
            onChange={(v) => { setConnectedOrigin(v || 'all'); setConnectedPage(1); }}
            placeholder={t('op.filterOrigin')}
            options={originFilterOptions(connectedPluginIds)}
          />
          <SearchInput
            style={{ maxWidth: 420 }}
            placeholder={t('op.searchConnected')}
            value={connectedQuery}
            onChange={(v) => { setConnectedQuery(v); setConnectedPage(1); }}
          />
          <button
            className="btn btn-sm"
            disabled={refreshingConnected}
            title={t('op.refreshConnected')}
            onClick={async () => {
              setRefreshingConnected(true);
              const start = Date.now();
              let ok = false;
              try {
                ok = await refreshAll();
              } finally {
                await sleep(Math.max(0, MIN_SPIN_MS - (Date.now() - start)));
                setRefreshingConnected(false);
              }
              // On failure the red ocError banner already carries the message.
              if (ok) showNotice(t('op.refreshDone'));
            }}
          >
            <RefreshCw size={ICON_SIZE['xs']} style={refreshingConnected ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            <span>{t('op.refreshConnected')}</span>
          </button>
          <button
            className="btn btn-sm"
            disabled={testAll.running || testingIds.size > 0 || connectedResults.length === 0}
            title={t('op.testAllBtn')}
            onClick={handleTestAllProviders}
          >
            {testAll.running ? <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Zap size={ICON_SIZE['xs']} />}
            <span>{testAll.running ? t('op.testAllRunning', { done: testAll.done, n: testAll.total }) : t('op.testAllBtn')}</span>
          </button>
          {keyedProviders.length >= 2 && (
            <button
              ref={priorityBtnRef}
              className="btn btn-sm"
              title={t('op.providerPriorityTip')}
              aria-haspopup="dialog"
              onClick={() => setPriorityOpen(true)}
            >
              <ListOrdered size={ICON_SIZE['xs']} />
              <span>{t('op.providerPriorityBtn')}</span>
            </button>
          )}
        </div>
        {/* Responsive, capped at 3 columns: the min track is a THIRD of the row
            (minus gaps), so a wide screen never stretches 4+ cards into slivers.
            The 340px floor is deliberate: below ~1050px of row width three cards
            cramp (URL text truncates, action rows wrap), so mid-size windows
            drop to 2 columns instead.
            auto-fill (not auto-fit): empty tracks keep their width, so a single
            card sits at one-third of the row instead of stretching full width. */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(max(340px, calc((100% - 28px) / 3)), 1fr))', gridAutoRows: '1fr', gap: '14px' }}>
          {pagedConnected.map(p => {
            const credentialList = credentialsByProvider.get(p.id) ?? [];
            const probe = testResults[p.id];
            // Success detail rides the chip's hover tip; the single-test toast
            // already states model + latency once.
            const probeTip = probe?.ok
              ? [
                  probe.model ?? p.id,
                  fmtLatency(probe.latencyMs ?? NaN),
                  probe.credential
                    ? credentialName(probe.credential as CredentialMeta, t('op.credentialUnnamed'), t('op.credentialMachineLogin'))
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined;
            /** Failure chip's visible class text; the full short verdict rides
             *  the hover tip and the upstream body stays behind a click. */
            const probeError = probe && !probe.ok ? probe.errorShort || probe.error || t('op.testFailMsg') : undefined;
            const caps = storeStatus?.capabilities;
            // Live = routable AND not taken down; a disabled row is in neither
            // the spread nor the failover pool, so it never counts when deciding
            // whether the card may look live.
            const liveIds = credentialList.filter((a) => a.routable && !a.disabled).map((a) => a.id);
            // Pill tint / dot colour; text stays dim when everything is live.
            const healthColor = liveIds.length === 0 ? 'var(--accent-rose)' : liveIds.length < credentialList.length ? 'var(--accent-amber)' : 'var(--accent-emerald)';
            // Key writes need a registered integration (see canWriteCredential).
            const keyWritable = canWriteCredential(p.id);
            const noCredential = declinesCredential(p.authTypes);
            return (
            <div
              key={p.id}
              id={`provider-card-${p.id}`}
              className="sub-card provider-card"
              data-disabled={p.disabled ? 'true' : undefined}
              // Takedown is a card-level state, so the surface says it too: a
              // rose tint + border that no enabled card can show. A small chip
              // alone was indistinguishable from the other identity chips.
              style={p.disabled ? {
                ...cardFlex,
                background: 'color-mix(in srgb, var(--accent-rose) 4%, var(--bg-elev))',
                borderColor: 'color-mix(in srgb, var(--accent-rose) 40%, var(--card-border))',
              } : cardFlex}
            >
              {/* Logo owns the left rail and centers against the identity +
                  chip band only; the action bar below stays indented to the
                  same content column so nothing sits under the logo. */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                <div style={p.disabled ? { flexShrink: 0, filter: 'grayscale(1)', opacity: 0.55 } : { flexShrink: 0 }}>
                  <ProviderLogo id={p.id} logo={p.logo} size={48} />
                </div>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* Identity header: text column left, credential health READOUT
                  right. Every control lives in the footer action bar, so the
                  header never mixes reading state with acting on it. */}
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 2 }}>
                  {/* Human name leads; the provider id is the canonical key so
                      it stays visible, just demoted to monospace secondary. */}
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                    <span style={{ minWidth: 0, fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', lineHeight: 'var(--leading-title)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.name ?? p.id}>{p.name ?? p.id}</span>
                  </span>
                  {/* Provenance rides the id line as PLAIN TEXT, not a pill: the
                      bordered box was what crowded this line (three boxes abreast
                      at text-2xs read as clutter), and a lone pill row unbalanced
                      the header. The full plugin id stays visible; the accent
                      link is the jump, the dim mono id yields via ellipsis. */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, fontSize: 'var(--text-2xs)', fontFamily: FONT_MONO }}>
                    {p.name && p.name !== p.id && (
                      <span style={{ flexShrink: 0, color: 'var(--text-dim)', whiteSpace: 'nowrap' }} title={p.id}>{p.id}</span>
                    )}
                    {p.pluginOrigin && (
                      <>
                        {p.name && p.name !== p.id && <span style={{ color: 'var(--text-dim)', flexShrink: 0 }}>·</span>}
                        <Link
                          to={`/plugins/installed?plugin=${p.pluginOrigin}`}
                          style={{ color: 'var(--accent)', textDecoration: 'none', whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}
                          title={t('op.pluginOriginTip', { plugin: p.pluginOrigin })}
                        >
                          {t('op.pluginTag')} · {p.pluginOrigin}
                        </Link>
                      </>
                    )}
                    {/* Every card keeps this secondary line populated so the
                        chip band and action bar sit at the same height across
                        a grid row; without it, cards whose name equals the id
                        collapse a line and the pinned footer opens a dead row. */}
                    {!(p.name && p.name !== p.id) && !p.pluginOrigin && (
                      <span style={{ color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                        {p.custom ? t('op.filterOriginCustom') : t('op.filterOriginBuiltin')}
                      </span>
                    )}
                  </div>
                  {/* Endpoint sits under the name, not on its own full-width
                      row: the header already spends 48px on the logo, and a
                      separate band left a dead gap to the right of short ids.
                      The row is fit-content, NOT flex:1 — the copy glyph must
                      sit against the endpoint it copies. A stretched text
                      column pushed the glyph to the card's far edge whenever
                      the URL was shorter than the column (every api.* host). */}
                  {p.baseURL ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, width: 'fit-content', maxWidth: '100%' }}>
                      <span style={{ flex: '0 1 auto', minWidth: 0, fontSize: 'var(--text-2xs)', fontFamily: FONT_MONO, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.baseURL}>
                        {p.baseURL}
                      </span>
                      <button
                        className="btn btn-sm"
                        style={{ flexShrink: 0, border: 'none', background: 'transparent', boxShadow: 'none', padding: '0 2px', height: 16, minHeight: 16, color: copiedEndpoint === p.id ? 'var(--accent)' : 'var(--text-dim)' }}
                        title={t('common.copy')}
                        aria-label={t('common.copy')}
                        onClick={() => {
                          void navigator.clipboard?.writeText(p.baseURL ?? '').then(() => {
                            setCopiedEndpoint(p.id);
                            window.setTimeout(() => setCopiedEndpoint((cur) => (cur === p.id ? null : cur)), 1200);
                          });
                        }}
                      >
                        {copiedEndpoint === p.id ? <Check size={ICON_SIZE['xs']} /> : <Copy size={ICON_SIZE['xs']} />}
                      </button>
                    </span>
                  ) : (
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontStyle: 'italic' }}>{t('op.noBaseUrl')}</span>
                  )}
                  {/* Takedown marker lives with the identity (not among the
                      capability chips) and carries the operator's reason. */}
                  {p.disabled && (
                    <span
                      style={takedownBadgeStyle}
                      title={p.disabledReason ? `${t('op.providerDisabledBadge')} — ${p.disabledReason}` : t('op.providerDisabledBadge')}
                    >
                      <PowerOff size={ICON_SIZE['xs']} />
                      {t('op.providerDisabledBadge')}
                    </span>
                  )}
                </div>
              {caps && !noCredential && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                  {credentialList.length > 0 ? (
                    <>
                    {/* Read-only health readout — NOT a control. */}
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 7,
                        fontSize: 'var(--text-xs)',
                        fontVariantNumeric: 'tabular-nums',
                        color: liveIds.length === 0 ? 'var(--accent-rose)' : liveIds.length < credentialList.length ? 'var(--accent-amber)' : 'var(--text-dim)',
                      }}
                      title={
                        liveIds.length === 0
                          ? t('op.credentialsAllDisabledTip')
                          : liveIds.length > 1
                            ? t('op.credentialsSpreadHint', { n: liveIds.length })
                            : t('op.credentialDefaultTip')
                      }
                    >
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          flexShrink: 0,
                          background: healthColor,
                        }}
                      />
                      {liveIds.length} / {credentialList.length}
                    </span>
                    </>
                  ) : (
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('op.credentialsNone')}</span>
                  )}
                </div>
                )}
              </div>

                <div className="provider-card-chips">
                    {(p.protocols?.length ?? 0) > 0 && (
                      <span
                        style={{ ...badgeStyle('var(--text-dim)', 'var(--chip-bg)'), fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', flexShrink: 0 }}
                        title={`${(p.protocols ?? []).map((x) => displayProtocol(x) ?? x).join(', ')} — ${t('catalogPage.ocrEditNpmHint')}`}
                      >
                        {(p.protocols ?? []).map((x) => displayProtocol(x) ?? x).join(', ')}
                      </span>
                    )}
                    {/* Probe verdict is ONE chip in the status band for BOTH
                        outcomes — neither adds a row, so a test never reflows
                        the card grid. Success: model/latency/credential on the
                        hover tip. Failure: short classification on the hover
                        tip, click opens the upstream body (multi-line JSON is
                        the wrong payload for a hover bubble). */}
                    {probe && (probe.ok ? (
                      <span
                        data-tip={probeTip}
                        aria-label={`${t('op.probeOkChip')} — ${probeTip}`}
                        tabIndex={0}
                        style={{ ...badgeStyle('var(--accent-emerald)', ''), display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'help', flexShrink: 0 }}
                      >
                        <Check size={ICON_SIZE['2xs']} />
                        {t('op.probeOkChip')}
                        <EgressIcon egress={probe.egress} proxy={probe.egressProxy} unknown="none" size="2xs" />
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-tip={probeError}
                        aria-label={`${probeError} — ${t('op.probeDetailOpen')}`}
                        onClick={() => setProbeDetail({ providerId: p.id, error: probe.error || t('op.testFailMsg') })}
                        style={{ ...badgeStyle('var(--accent-rose)', ''), display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', flexShrink: 0 }}
                      >
                        <AlertTriangle size={ICON_SIZE['2xs']} />
                        {t('op.testFailMsg')}
                        <EgressIcon egress={probe.egress} proxy={probe.egressProxy} unknown="none" size="2xs" />
                      </button>
                    ))}
                    {p.custom && <span style={badgeStyle('var(--accent)', 'var(--accent-bg)')} title={t('op.badgeCustomTip')}>{t('op.badgeCustom')}</span>}
                    {p.auth.inline && (
                      <span style={{ ...badgeStyle('var(--accent-amber)', 'color-mix(in srgb, var(--accent-amber) 12%, transparent)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Key size={ICON_SIZE['2xs']} />
                        {t('op.badgeFileKey')}
                      </span>
                    )}
                    {p.auth.type === 'oauth' && <span style={badgeStyle('var(--hue-violet)', 'var(--hue-violet-soft)')}>{t('op.badgeOauth')}</span>}
                    {/* No maintained def-node models = the boot pool excludes
                        this provider ("no models maintained in the config"),
                        so nothing routes. Plain text signal instead of another
                        bordered pill: ten cards showing it must not read as
                        ten alerts. */}
                    {p.models.length === 0 && (
                      <button
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0, padding: 0, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--accent-amber)', fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-semibold)', lineHeight: 'var(--leading-tight)'}}
                        disabled={busy}
                        title={t('op.pmEmptyBadgeTip')}
                        aria-label={t('op.pmEmptyBadgeTip')}
                        onClick={() => setModelsPanelId(p.id)}
                      >
                        <AlertTriangle size={ICON_SIZE['2xs']} />
                        {t('op.pmEmptyBadge')}
                      </button>
                    )}
                    {/* The api-key sink badge ("credentials.json") was removed:
                        the bound store is PAGE-level truth (stated in the page
                        description), identical on every card — a per-card
                        repetition carried zero information. */}
                </div>
                </div>
                </div>

                {/* Action bar holding every control on the card — labeled
                    primary actions on the left, icon utilities on the right.
                    `models` is the DEF-NODE list and is the routing truth: the
                    boot pool excludes a provider with no maintained models even
                    when the catalog knows some (see the "[OCR] excluded" log). */}
                <div className="provider-card-foot" style={{ marginLeft: 60 }}>
                {/* Primary actions are bordered text buttons; edit / takedown /
                    delete are borderless icon-only tools on the right.
                    Three borders read lighter than six, and every action stays
                    one click away on the same row. */}
                {noCredential && p.keyHint && (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}} title={p.keyHint}>
                    {p.keyHint}
                  </span>
                )}
                <div className="provider-card-actions">
                  {!noCredential && (
                  <button
                    className="btn btn-sm"
                    disabled={!(caps && credentialList.length > 0) && !keyWritable}
                    title={
                      caps && credentialList.length > 0
                        ? t('op.credentialManage')
                        : !keyWritable
                            ? t('op.integrationMissingTip')
                            : t(multiCredentialStore ? 'op.addKeyCredentialTip' : 'op.updateKeyTip')
                    }
                    onClick={() =>
                      caps && credentialList.length > 0
                        ? setZoomProviderId(p.id)
                        : setAddCredential({ id: p.id, name: p.name ?? p.id, ...(webLoginByProvider.get(p.id) ?? {}) })
                    }
                  >
                    <Key size={ICON_SIZE['xs']} />
                    <span className="provider-card-label-short">{t('op.actCredential')}</span>
                    <span className="provider-card-label-long">
                      {caps && credentialList.length > 0
                        ? t('op.credentialManage')
                        : t(multiCredentialStore ? 'op.addKeyCredential' : 'op.updateKey')}
                    </span>
                  </button>
                  )}
                    <button
                      className="btn btn-sm"
                      disabled={testingIds.size > 0 || testAll.running}
                      title={testingIds.has(p.id) ? t('op.testing') : t('op.testBtn')}
                      onClick={() => testOne({ key: p.id, providerId: p.id })}
                    >
                      {testingIds.has(p.id) ? <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Zap size={ICON_SIZE['xs']} />}
                      <span className="provider-card-label-short">{t('op.actTest')}</span>
                      <span className="provider-card-label-long">{t('op.testBtn')}</span>
                    </button>
                    <button
                      className="btn btn-sm"
                      style={modelsPanelId === p.id ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
                      disabled={busy}
                      title={t('op.pmManage')}
                      onClick={() => setModelsPanelId(p.id)}
                    >
                      <Cpu size={ICON_SIZE['xs']} />
                      <span className="provider-card-label-short">{t('op.actModels')}</span>
                      <span className="provider-card-label-long">{t('op.pmManage')}</span>
                    </button>
                    <span className="provider-card-utils">
                      {p.defNode && (
                        <button
                          className="btn btn-sm provider-card-util"
                          disabled={busy}
                          title={t('op.editDefTitle')}
                          aria-label={t('op.editDefTitle')}
                          onClick={() => openDefEdit(p)}
                        >
                          <Pencil size={ICON_SIZE['sm']} />
                        </button>
                      )}
                      <button
                        className="btn btn-sm provider-card-util"
                        style={p.disabled ? { color: 'var(--accent-emerald)' } : undefined}
                        disabled={busy || testingIds.size > 0 || testAll.running}
                        title={t(p.disabled ? 'op.providerEnable' : 'op.providerDisable')}
                        aria-label={t(p.disabled ? 'op.providerEnable' : 'op.providerDisable')}
                        onClick={() => handleToggleProviderDisabled(p)}
                      >
                        {p.disabled ? <Power size={ICON_SIZE['sm']} /> : <PowerOff size={ICON_SIZE['sm']} />}
                      </button>
                      <button
                        className="btn btn-sm provider-card-util"
                        style={{ color: 'var(--accent-rose)' }}
                        disabled={busy || testingIds.size > 0 || testAll.running}
                        title={t('op.deleteBtn')}
                        aria-label={t('op.deleteBtn')}
                        onClick={() => handleDelete(p)}
                      >
                        <Trash2 size={ICON_SIZE['sm']} />
                      </button>
                    </span>
                </div>
              </div>
              </div>

              {modelsPanelId === p.id && (
                <ProviderModelsDialog
                  providerId={p.id}
                  providerName={p.name}
                  protocols={p.protocols}
                  onClose={() => setModelsPanelId(null)}
                  onChanged={loadOpenCodeProviders}
                />
              )}
            </div>
            );
          })}
          {connectedResults.length === 0 && !ocError && (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
              {keyedProviders.length === 0
                ? t('op.emptyConnected')
                : t('op.emptyFiltered', { n: keyedProviders.length })}
            </div>
          )}
        </div>
        </div>
        </div>

        </>)}

        {activeTab === 'catalog' && (<>
        {/* ---- Connect catalog provider ---- */}
        {/* Full-height flex column: the source note + filter toolbar stay pinned,
            only the card grid scrolls inside the nested container below. */}
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <p style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', margin: '0 0 12px', flexShrink: 0 }}>
          {t('op.connectDesc')} · {t('op.catalogSource', { source: catalogSource || 'none' })}
        </p>
        {/* Divider under the toolbar separates the filter controls from the
            provider card grid below. */}
        <div style={{ display: 'flex', gap: 8, flexShrink: 0, borderBottom: '1px solid var(--card-border)', paddingBottom: 12, marginBottom: 14 }}>
          {/* Origin filter leads the toolbar: it is the coarsest selector, so
              it sits leftmost and the search/filter controls refine within it. */}
          <Combobox
            style={{ fontSize: 'var(--text-sm)', flexShrink: 0, width: 'fit-content', minWidth: 180 }}
            forceFilter
            value={catalogOrigin}
            onChange={(v) => { setCatalogOrigin(v || 'all'); setCatalogPage(1); }}
            placeholder={t('op.filterOrigin')}
            options={originFilterOptions(catalogPluginIds)}
          />
          <SearchInput
            placeholder={t('op.searchCatalog')}
            value={catalogQuery}
            onChange={(v) => { setCatalogQuery(v); setCatalogPage(1); }}
          />
          <button
            className="btn btn-sm"
            disabled={refreshingCatalog}
            onClick={async () => {
              setRefreshingCatalog(true);
              const start = Date.now();
              const ok = await loadCatalog(true);
              await sleep(Math.max(0, MIN_SPIN_MS - (Date.now() - start)));
              setRefreshingCatalog(false);
              showNotice(ok ? t('op.refreshDone') : t('op.refreshFailed'), ok ? 'ok' : 'err');
            }}
          >
            <RefreshCw size={ICON_SIZE['xs']} style={refreshingCatalog ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            <span>{t('op.refreshCatalog')}</span>
          </button>
          {/* Segmented control: one bordered pill, inner cells share edges —
              three lone buttons read as unrelated actions. */}
          <div style={{ display: 'inline-flex', border: '1px solid var(--card-border)', borderRadius: 8, overflow: 'hidden', flexShrink: 0 }}>
            {(['all', 'connected', 'unconnected'] as const).map((f) => (
              <button
                key={f}
                style={{
                  padding: '6px 14px',
                  fontSize: 'var(--text-sm)',
                  fontWeight: catalogFilter === f ? 'var(--font-bold)' : 'var(--font-medium)',
                  color: catalogFilter === f ? 'var(--accent)' : 'var(--text-dim)',
                  background: catalogFilter === f ? 'var(--surface-hover)' : 'transparent',
                  border: 'none',
                  borderRight: f !== 'unconnected' ? '1px solid var(--card-border)' : 'none',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
                onClick={() => { setCatalogFilter(f); setCatalogPage(1); }}
              >
                {f === 'all' ? t('op.filterAll') : f === 'connected' ? t('op.tabConnected') : t('op.filterUnconnected')}
              </button>
            ))}
          </div>
        </div>
        {/* Same responsive cap as the connected grid — one column rhythm across
            the page's tabs (3 cards per row on a wide screen, floor 280px).
            auto-fill keeps empty tracks, so few-card results don't stretch. */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(max(280px, calc((100% - 20px) / 3)), 1fr))', gridAutoRows: '1fr', gap: '10px' }}>
          {pagedCatalog.map(c => {
            // badge = HAS A CREDENTIAL — a merely-defined provider (plugin preset
            // awaiting its key) must not read as already connected
            const connected = keyedProviderIds.has(c.id);
            const noCredential = declinesCredential(c.authTypes);
            return (
              // Connected rows keep their place in the grid: static badge plus a
              // quick "add credential" affordance that opens the same inline key
              // editor as a fresh connect (connectProvider adds one credential).
              <div key={c.id} className="sub-card provider-card" style={cardFlex}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ProviderLogo id={c.id} logo={c.logo} size={42} />
                  <LogoPickLabel
                    title={t('op.fLogoTip')}
                    style={{ flexShrink: 0, padding: '2px 4px' }}
                    onPick={(f) => void uploadLogoFor(c.id, f)}
                  >
                    <Upload size={ICON_SIZE['xs']} />
                  </LogoPickLabel>
                  <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                    {/* id + protocol share the secondary line so the display
                        name gets the full card width (it was truncating at
                        "Volcengine A…" whenever the npm badge sat beside it).
                        The plugin badge lives here too and the row WRAPS:
                        on a narrow card the badge drops to its own line instead
                        of being pushed past the card edge (it sat in the outer
                        header flex with flexShrink 0, so a short name column
                        could not absorb it). */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, rowGap: 2, minWidth: 0, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.id}</span>
                      {(c.protocols?.length ?? 0) > 0 && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, flexShrink: 0, border: '1px solid var(--chip-bg)', borderRadius: 4, padding: '0 4px' }} title={t('catalogPage.ocrEditNpmHint')}>
                          {(c.protocols ?? []).map((x) => displayProtocol(x) ?? x).join(', ')}
                        </span>
                      )}
                      {c.pluginOrigin && (
                        <Link
                          to={`/plugins/installed?plugin=${c.pluginOrigin}`}
                          style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent)', flexShrink: 0, whiteSpace: 'nowrap', border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)', borderRadius: 4, padding: '1px 4px', textDecoration: 'none' }}
                          title={t('op.pluginOriginTip', { plugin: c.pluginOrigin })}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {t('op.pluginTag')} · {c.pluginOrigin}
                        </Link>
                      )}
                    </div>
                  </div>
                  {(c.baseURL || c.api) && (
                    <button
                      className="btn btn-xs btn-icon"
                      style={{ flexShrink: 0 }}
                      title={`${c.baseURL || c.api} — ${t('op.copyBaseUrl')}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void copyToClipboard(c.baseURL || c.api!).then((ok) => {
                          showNotice(
                            ok ? t('op.baseUrlCopied') : t('common.failed'),
                            ok ? 'ok' : 'err',
                          );
                        });
                      }}
                    >
                      <Copy size={ICON_SIZE['xs']} />
                    </button>
                  )}
                </div>
                {/* marginTop auto absorbs the slack so the meta + status rows sit
                    at the card bottom and align across the grid row. */}
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginTop: 'auto' }}>
                  <span>{t('op.modelsCount', { n: c.modelCount })}</span>
                  {typeof c.priceFrom === 'number' && (
                    <span style={{ color: 'var(--accent-emerald)' }}>{t('op.priceFrom', { price: c.priceFrom })}</span>
                  )}
                </div>
                {connected ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '7px 0' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-emerald)', flex: 1 }}>
                        <Check size={ICON_SIZE['xs']} />
                        <span>{t('op.alreadyConnected')}</span>
                      </span>
                      {!noCredential && (
                        <button
                          className="btn btn-sm"
                          disabled={!canWriteCredential(c.id)}
                          title={canWriteCredential(c.id) ? t('op.addCredentialQuickTip') : t('op.integrationMissingTip')}
                          onClick={() => setAddCredential({ id: c.id, name: c.name, webLogin: c.webLogin, webLoginSubmit: c.webLoginSubmit, authTypes: c.authTypes, keyHint: webLoginByProvider.get(c.id)?.keyHint })}
                        >
                          <Plug size={ICON_SIZE['xs']} />
                          <span>{t('op.addCredentialQuick')}</span>
                        </button>
                      )}
                    </div>
                    {noCredential && c.keyHint && (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{c.keyHint}</span>
                    )}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <button
                      className="btn btn-sm"
                      disabled={noCredential ? busy : !canWriteCredential(c.id)}
                      title={!noCredential && !canWriteCredential(c.id) ? t('op.integrationMissingTip') : undefined}
                      onClick={() => {
                        if (noCredential) {
                          void connectLocal(c.id);
                          return;
                        }
                        setAddCredential({ id: c.id, name: c.name, webLogin: c.webLogin, webLoginSubmit: c.webLoginSubmit, authTypes: c.authTypes, keyHint: c.keyHint });
                      }}
                      style={{ flex: 1 }}
                    >
                      <Plug size={ICON_SIZE['xs']} />
                      <span>{t('op.connectBtn')}</span>
                    </button>
                    {noCredential && c.keyHint && (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{c.keyHint}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {catalog.length === 0 && (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('op.catalogEmpty')}</div>
          )}
        </div>
        </div>
        </div>

        </>)}

        {activeTab === 'custom' && (<>
        {/* ---- Custom provider form ---- */}
        <p style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', margin: '0 0 12px' }}>{t('op.customDesc')}</p>
        {/* Capped two-column form (was an uncapped 3-col grid that stretched every
            input to ~900px on wide screens). Base URL spans the row — it is the one
            long value. auto-fit collapses to a single column below ~580px. */}
        <div style={{ maxWidth: 720, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(280px, 100%), 1fr))', gap: '12px 14px' }}>
          <FormField label={t('op.fId')} required hint={t('op.idRule')}>
            <input className="input" style={{ fontSize: 'var(--text-sm)' }} placeholder={t('op.phId')} value={form.id} onChange={e => setForm({ ...form, id: normalizeProviderIdInput(e.target.value) })} />
          </FormField>
          <FormField label={t('op.fName')}>
            <input className="input" style={{ fontSize: 'var(--text-sm)' }} placeholder={t('op.phName')} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
          </FormField>
          <FormField label={t('op.fLogo')} hint={t('op.fLogoTip')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <LogoChipPreview file={formLogo} />
              <LogoPickLabel onPick={setFormLogo}>
                <Upload size={ICON_SIZE['xs']} />
                <span>{t(formLogo ? 'op.fLogoReplace' : 'op.fLogoPick')}</span>
              </LogoPickLabel>
              {formLogo && (
                <button type="button" className="btn btn-sm" onClick={() => setFormLogo(null)}>
                  <Trash2 size={ICON_SIZE['xs']} />
                  <span>{t('op.fLogoRemove')}</span>
                </button>
              )}
            </div>
          </FormField>
          <FormField label={t('op.fBaseUrl')} required style={{ gridColumn: '1 / -1' }}>
            <input className="input" style={{ fontSize: 'var(--text-sm)' }} placeholder={t('op.phBaseUrl')} value={form.baseURL} onChange={e => setForm({ ...form, baseURL: e.target.value })} />
          </FormField>
          {/* Key cell spans the row: long sk- values want the width. It sits BEFORE the
              protocol declaration because the detection row under that field needs the
              credential — an unauthenticated knock lands on the gatekeeper mounted ahead
              of the router, which answers every mount alike, and that names the host's
              family at best.
              The inline switch is GONE (ADR-0006): the value decides —
              a literal key lands in the bound credential store, a
              {env:VAR} value becomes the def's env reference. No
              surface writes key material into providers.json. */}
          <FormField
            label={t('op.fKey', { sink: sinkLabel })}
            required={customKeyRequired}
            style={{ gridColumn: '1 / -1' }}
            hint={
              // Three states, never one string covering two reasons: the wire needs no
              // key, this id already holds one, or key material is required.
              customKeyWanted
                ? customKeyBound ? t('op.fKeyBoundTip') : t('op.fKeyTip')
                : t('op.fKeyOptionalTip')
            }
          >
            <SecretInput style={{ flex: '1 1 auto', minWidth: 0 }} inputStyle={{ fontSize: 'var(--text-sm)' }} placeholder={t('op.phKey')} value={form.apiKey} onChange={value => setForm({ ...form, apiKey: value })} />
          </FormField>
          {/* Protocol is the last dial fact of the create form, and matches the edit
              dialog order, in a full-width cell so the dropdown, the custom-id lane
              and `+` share ONE row. It opens EMPTY: an empty list already resolves to
              openai-chat (user-config.ts DEFAULT_PROTOCOLS), so the field would be
              lying if it pre-declared one, and the detection row underneath gets the
              job of filling it once a key is in. The list stays the operator's to
              order afterwards, since protocols[0] is the primary wire
              (providers/protocols-field.ts). */}
          <FormField label={t('op.fNpmLabel')} hint={t('op.fNpmTip')} style={{ gridColumn: '1 / -1' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Combobox
                multiple
                clearable
                style={{ fontSize: 'var(--text-sm)', cursor: 'pointer', flex: 1, minWidth: 0 }}
                /* The trigger degrades to "N selected", which tells a screen reader
                   nothing about WHICH field that is. */
                ariaLabel={`${t('op.fNpmLabel')} · ${t('combobox.selectedCount', { n: form.protocols.length })}`}
                value={form.protocols}
                onChange={(v) => setForm({ ...form, protocols: v })}
                placeholder={t('op.fNpm')}
                options={[
                  ...form.protocols
                    .filter((p) => !protocolOptions.includes(p))
                    .map((p) => ({ value: p, label: p })),
                  ...protocolOptions.map((pkg) => ({ value: pkg, label: pkg })),
                ]}
              />
              <input
                className="input"
                style={{ fontSize: 'var(--text-sm)', flex: 1, minWidth: 0 }}
                placeholder={t('op.fNpmCustom')}
                value={customProtocolDraft}
                onChange={(e) => setCustomProtocolDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  addCustomProtocol();
                }}
              />
              <button type="button" className="btn btn-sm" style={{ flex: 'none' }} title={t('op.fNpmCustom')} onClick={addCustomProtocol}>
                +
              </button>
            </div>
            {/* Detection row — one line, and only for the URL currently in the field. */}
            {detect && detect.url === form.baseURL.trim() && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                {detect.running ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
                    {t('op.detectProbing')}
                  </span>
                ) : detection.present.length === 0 ? (
                  // `absent` means the host answered and refused every endpoint;
                  // `unknown` means nothing usable came back — different problems.
                  <span>{detection.inconclusive ? t('op.detectUnknown') : t('op.detectNone')}</span>
                ) : (
                  <>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {t('op.detectLabel')}
                      <InfoTip text={t('op.detectTip')} />
                    </span>
                    {detection.present.map((protocol) => {
                      const index = form.protocols.indexOf(protocol);
                      if (index === 0) {
                        return (
                          <span key={protocol} style={{ ...detectChipStyle, color: 'var(--accent-emerald)', cursor: 'default' }}>
                            <Check size={ICON_SIZE['xs']} />
                            {protocol}
                          </span>
                        );
                      }
                      const primary = index > 0;
                      return (
                        <button
                          key={protocol}
                          type="button"
                          style={detectChipStyle}
                          title={primary ? t('op.detectPromote', { protocol }) : t('op.detectAdd', { protocol })}
                          onClick={() => (primary ? promoteDetectedProtocol(protocol) : appendDetectedProtocol(protocol))}
                        >
                          {protocol}
                          {primary ? <ArrowUpToLine size={ICON_SIZE['xs']} /> : <Plus size={ICON_SIZE['xs']} />}
                        </button>
                      );
                    })}
                  </>
                )}
                {/* Re-check is offered whenever the field holds a finished verdict: the
                    probe needs a key and a URL, both of which the operator may have
                    changed upstream (a rotated key, a new header) without the row ever
                    asking again. */}
                {!detect.running && (
                  /* `.btn-note`, never `.btn-sm`: this row is 11px text, and a bordered
                     30px control beside chips that tall floats out of it as a box (the
                     same reason EgressNote's action slot has no chrome). The verdict
                     chips are the actions here; re-check is a quiet escape hatch. */
                  <button
                    type="button"
                    className="btn-note"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flex: 'none' }}
                    title={t('op.detectRetry')}
                    onClick={() => setDetectNonce((n) => n + 1)}
                  >
                    <RefreshCw size={ICON_SIZE['2xs']} />
                    {t('op.detectRetry')}
                  </button>
                )}
              </div>
            )}
          </FormField>
          <FormField label={t('op.fPullPattern')} style={{ gridColumn: '1 / -1' }} hint={t('op.fPullPatternTip')}>
            <input className="input" style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }} placeholder={t('op.phPullPattern')} value={form.pullPattern} onChange={e => setForm({ ...form, pullPattern: e.target.value })} />
          </FormField>
          <FormField label={t('op.fHeaders')} style={{ gridColumn: '1 / -1' }}>
            <HeadersEditor rows={form.headerRows} onChange={headerRows => setForm({ ...form, headerRows })} />
          </FormField>
        </div>
        <div style={{ maxWidth: 720, marginTop: 14, display: 'flex', gap: 8 }}>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={handleCreateCustom}>
            <Plus size={ICON_SIZE['xs']} />
            <span>{busy ? t('op.creating') : t('op.createBtn')}</span>
          </button>
          {customFormDirty && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={resetCustomForm}>
              <RotateCcw size={ICON_SIZE['xs']} />
              <span>{t('op.formReset')}</span>
            </button>
          )}
        </div>
        </>)}

        {activeTab === 'sync' && (<>
        {/* ---- Credential sync (client ⇄ OCR file; the OCR file is the single truth) ---- */}
        <p style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-relaxed)', margin: '0 0 7px' }}>{t('op.syncDesc')}</p>
        <p style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-relaxed)', margin: '0 0 14px' }}>{t('op.syncDescModes')}</p>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns:
              'minmax(150px, 1.1fr) minmax(200px, 1.4fr) minmax(130px, 1fr) minmax(130px, 1fr) minmax(120px, 0.9fr)',
            gap: '12px 14px',
            alignItems: 'start',
          }}
        >
          <div style={syncHeadCell}>{t('op.syncColClient')}</div>
          <div style={syncHeadCell}>{t('op.syncColAuto')}</div>
          <div style={syncHeadCell}>{t('op.syncColLastRead')}</div>
          <div style={syncHeadCell}>{t('op.syncColLastWrite')}</div>
          <div style={{ ...syncHeadCell, textAlign: 'right' }}>{t('op.syncColAction')}</div>
          {syncClients.map((c) => {
            const readBusy = syncBusyKey === `${c.id}:read`;
            const writeBusy = syncBusyKey === `${c.id}:write`;
            const clientBusy = readBusy || writeBusy;
            return (
            <React.Fragment key={c.id}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 }}>
                <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)'}}>{c.label}</span>
                {!c.present && (
                  // Absent client: compact amber warning glyph + hover bubble
                  // instead of a text badge (the condition is static per client).
                  <InfoTip variant="warning" text={t('op.syncClientAbsent')} />
                )}
                {c.present && !c.writeReady && (
                  <span style={badgeStyle('var(--text-dim)', 'transparent')}>{t('op.syncServiceMissing')}</span>
                )}
                {c.present && c.defsDrift === true && !(c.lastWrite?.defsChanged === true && c.lastWrite.defsReloaded === false) && (
                  // The client's materialized `providers` slot is behind the defs
                  // book. Autosync is OFF by default, so this is the normal state
                  // after any provider/model edit — it must be VISIBLE, because a
                  // silent drift is indistinguishable from a working push.
                  <span style={badgeStyle('var(--accent-amber)', 'transparent')} title={t('op.syncDefsDriftTip')}>
                    {t('op.syncDefsDrift')}
                  </span>
                )}
                {c.lastWrite?.defsChanged === true && c.lastWrite.defsReloaded === false && (
                  // A changed def render the client refused to reload: it keeps
                  // serving the OLD provider list until the next push. This is a
                  // condition, not a count — it belongs here, not in the dim
                  // one-line outcome summary under "last write".
                  <span style={badgeStyle('var(--accent-rose)', 'transparent')} title={t('op.syncDefsReloadFailed')}>
                    {t('op.syncDefsReloadFailedShort')}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 16, paddingTop: 2 }}>
                <label
                  style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-sm)', color: 'var(--text-main)', cursor: 'pointer' }}
                  title={t('op.syncAutoReadTip')}
                >
                  <Switch
                    size="sm"
                    checked={c.autoRead}
                    onChange={(v) => handleSyncToggle(c.id, 'read', v)}
                  />
                  <span>{t('op.syncAutoRead')}</span>
                </label>
                <label
                  style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-sm)', color: 'var(--text-main)', cursor: 'pointer' }}
                  title={t('op.syncAutoWriteTip')}
                >
                  <Switch
                    size="sm"
                    checked={c.autoWrite}
                    onChange={(v) => handleSyncToggle(c.id, 'write', v)}
                  />
                  <span>{t('op.syncAutoWrite')}</span>
                </label>
              </div>
              <div style={syncTimeCell}>
                <div>{syncTimeAgo(c.lastReadAt, t)}</div>
                {syncOutcomeText(c.lastRead, t) && (
                  <div style={syncOutcomeStyle} title={syncOutcomeBreakdown(c.lastRead, t) || undefined}>
                    {syncOutcomeText(c.lastRead, t)}
                  </div>
                )}
              </div>
              <div style={syncTimeCell}>
                <div>{syncTimeAgo(c.lastWriteAt, t)}</div>
                {syncOutcomeText(c.lastWrite, t) && (
                  <div style={syncOutcomeStyle} title={syncOutcomeBreakdown(c.lastWrite, t) || undefined}>
                    {syncOutcomeText(c.lastWrite, t)}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                {/* Manual sync is per-direction: pull = client → OCR, push = OCR → client. */}
                <button
                  className="btn btn-sm"
                  title={t('op.syncPullTip')}
                  disabled={clientBusy}
                  onClick={() => handleSyncRun(c.id, 'read')}
                >
                  <Download
                    size={ICON_SIZE['xs']}
                    style={readBusy ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
                  />
                  <span>{t('op.syncPull')}</span>
                </button>
                <button
                  className="btn btn-sm"
                  title={t('op.syncPushTip')}
                  disabled={clientBusy}
                  onClick={() => handleSyncRun(c.id, 'write')}
                >
                  <Upload
                    size={ICON_SIZE['xs']}
                    style={writeBusy ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
                  />
                  <span>{t('op.syncPush')}</span>
                </button>
              </div>
            </React.Fragment>
            );
          })}
        </div>
        {syncClients.length === 0 && (
          <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)', marginTop: 10 }}>{t('op.syncEmpty')}</div>
        )}
        </>)}
        </div>

        {/* Tab-scoped pagination pinned below the scroll area (never scrolls away). */}
        {activeTab === 'connected' && connectedResults.length > 0 && (
          <Pagination
            page={connectedPage}
            pageSize={connectedPageSize}
            total={connectedResults.length}
            onChange={setConnectedPage}
            showSummary
            pageSizeOptions={CONNECTED_PAGE_SIZES}
            onPageSizeChange={(s) => { setConnectedPageSize(s); setConnectedPage(1); }}
          />
        )}
        {activeTab === 'catalog' && catalogResults.length > 0 && (
          <Pagination
            page={catalogPage}
            pageSize={catalogPageSize}
            total={catalogResults.length}
            onChange={setCatalogPage}
            showSummary
            pageSizeOptions={CATALOG_PAGE_SIZES}
            onPageSizeChange={(s) => { setCatalogPageSize(s); setCatalogPage(1); }}
          />
        )}

        {/* Decision 10 password gate — fixed overlay, mounted outside the tab
            bodies so a tab switch cannot orphan it mid-reveal. */}
        {/* Unified add-credential dialog — the ONLY surface for "hand this key
            to the store": connected quick-add, catalog connect and web-login-
            capable plugins all funnel here. Save announcements reuse the shared
            announceConnect rule; the device-flow callback refreshes catalog +
            connected views. */}
        {addCredential &&
          (() => {
            const ac = addCredential;
            return (
              <AddCredentialDialog
                providerId={ac.id}
                providerName={ac.name}
                webLogin={ac.webLogin}
                webLoginSubmit={ac.webLoginSubmit}
                authTypes={ac.authTypes}
                keyHint={ac.keyHint}
                multiCredential={multiCredentialStore}
                formatError={reasonError}
                onClose={() => setAddCredential(null)}
                onSaved={(res) => {
                  // connectedIds is the pre-write snapshot — a first connect is
                  // NOT in it yet; announce lands before refreshAll() returns.
                  announceConnect(res, ac.id);
                  // A first connection grows the Connected tab, so land on its
                  // card. A deduped key, or another key on an already-connected
                  // provider, changes no card — stay where the operator is.
                  const landOnCard = !res.deduped && !keyedProviderIds.has(ac.id);
                  setAddCredential(null);
                  void refreshAll().then((ok) => {
                    if (ok && landOnCard) focusConnectedCard(ac.id);
                  });
                }}
                onConnected={(fill) => {
                  if (fill?.providerReEnabled) toast.success(t('op.providerAutoEnabled', { id: ac.id }));
                  announceFill(fill);
                  const landOnCard = !keyedProviderIds.has(ac.id);
                  setAddCredential(null);
                  loadCatalog();
                  void refreshAll().then((ok) => {
                    if (ok && landOnCard) focusConnectedCard(ac.id);
                  });
                }}
              />
            );
          })()}

        {revealTarget && (
          <RevealKeyDialog
            credential={revealTarget}
            password={revealPassword}
            error={revealError}
            busy={revealBusy}
            onPassword={setRevealPassword}
            onCancel={() => {
              setRevealTarget(null);
              setRevealPassword('');
            }}
            onConfirm={handleRevealConfirm}
          />
        )}

        {/* Outbound rate-limit overlay editor — same fixed-overlay mount rule
            as the reveal gate (a tab switch must not orphan it). */}
        {limitsTarget && (
          <CredentialLimitsDialog
            providerId={limitsTarget.providerId}
            credential={limitsTarget.credential}
            drafts={limitsDraft}
            windows={limitsWindows}
            busy={limitsBusy}
            onChangeDrafts={setLimitsDraft}
            onCancel={() => setLimitsTarget(null)}
            onSave={handleSaveCredentialLimits}
          />
        )}

        {/* Per-provider credential maintenance — a TABLE: the labels live in
            the column headers, the actions stay icon-only (title + aria-label
            carry the full name), so the dialog stays narrow. Rows reuse the
            shared badge/action components, so availability logic cannot
            drift, and share the page-owned handler wiring. */}
        {zoomProviderId && ocProviders.some((x) => x.id === zoomProviderId) && (() => {
          const p = ocProviders.find((x) => x.id === zoomProviderId)!;
          const caps = storeStatus?.capabilities;
          const credentialList = credentialsByProvider.get(p.id) ?? [];
          const showWeight = Boolean(caps?.weight);
          const actLabel = (short: string, full: string) => <span title={full}>{short}</span>;
          // Width budget: the dialog's content box is 860px max minus 40px
          // card padding, the 2px body rail and the ~8px vertical scrollbar
          // gutter — 808px measured. These tracks total 784px, so the DEFAULT
          // dialog renders with no horizontal scrollbar; the remaining slack
          // stretches the tracks proportionally. The weight header carries an
          // InfoTip after its label, so it needs room for both to sit on one
          // line; the action tracks are wide enough for their labels to wrap
          // at most once in long locales instead of clipping to "…".
          const zoomColumns: ScrollTableColumn[] = [
            { key: 'name', label: t('op.credentialZoomColName'), width: 140 },
            { key: 'key', label: t('op.credentialZoomColKey'), width: 148 },
            ...(showWeight ? [{ key: 'weight', width: 80, align: 'center' as const, label: <>{t('op.credentialWeight')} <InfoTip text={t('op.credentialWeightTip')} /></> }] : []),
            { key: 'status', label: t('op.credentialZoomColStatus'), width: 200 },
            { key: 'pin', width: 44, align: 'center' as const, label: actLabel(t('op.credentialZoomColPin'), t('op.credentialPin')) },
            { key: 'test', width: 44, align: 'center' as const, label: actLabel(t('op.credentialZoomColTest'), t('op.credentialTest')) },
            { key: 'limits', width: 44, align: 'center' as const, label: actLabel(t('op.credentialZoomColLimits'), t('op.credentialLimits')) },
            { key: 'toggle', width: 44, align: 'center' as const, label: actLabel(t('op.credentialZoomColToggle'), `${t('op.credentialDisable')} / ${t('op.credentialEnable')}`) },
            { key: 'disconnect', width: 44, align: 'center' as const, label: actLabel(t('op.credentialZoomColDisconnect'), t('op.credentialDisconnect')), headStyle: { color: 'var(--accent-rose)' } },
          ];
          const zoomMinWidth = zoomColumns.reduce((sum, c) => sum + (typeof c.width === 'number' ? c.width : 0), 0);
          const rowProps = (a: CredentialHealth) => ({
            credential: a,
            caps: caps!,
            showWeight,
            pending: pendingCredential === `${p.id}:${a.id}`,
            testing: testingIds.has(`${p.id}:${a.id}`),
            onTest: (acc: CredentialHealth) => testOne({ key: `${p.id}:${acc.id}`, providerId: p.id, credentialId: acc.id }),
            onStartRename: () => setRenameTarget(a),
            now,
            onPin: handleCredentialPin,
            onDisconnect: handleCredentialDisconnect,
            onToggleDisabled: handleCredentialToggleDisabled,
            onClearSuspect: handleCredentialClearSuspect,
            canReveal: canRevealKey,
            onCopyKey: handleCredentialCopyKey,
            onEditLimits: (acc: CredentialHealth) => openLimitsDialog(p.id, acc),
            onEditWeight: (acc: CredentialHealth) => setWeightTarget(acc),
          });
          return (
            <Dialog
              title={p.id}
              subtitle={t('op.credentialZoomDesc')}
              onClose={() => setZoomProviderId(null)}
              closeLabel={t('common.close')}
              width={640}
              maxSize={{ width: 'min(860px, 94vw)' }}
              footerLeft={
                <button
                  className="btn"
                  disabled={!canWriteCredential(p.id)}
                  title={
                    !canWriteCredential(p.id)
                      ? t('op.integrationMissingTip')
                      : t(multiCredentialStore ? 'op.addKeyCredentialTip' : 'op.updateKeyTip')
                  }
                  onClick={() => {
                    // Hand the screen to the add dialog: both are Dialog
                    // portals at the same layer, and the later-mounted one
                    // would otherwise sit UNDER this table.
                    setZoomProviderId(null);
                    setAddCredential({ id: p.id, name: p.name ?? p.id, ...(webLoginByProvider.get(p.id) ?? {}) });
                  }}
                >
                  {multiCredentialStore ? <Plus size={ICON_SIZE['xs']} /> : <Key size={ICON_SIZE['xs']} />}
                  <span>{t(multiCredentialStore ? 'op.addKeyCredential' : 'op.updateKey')}</span>
                </button>
              }
              footerRight={
                <button className="btn" onClick={() => setZoomProviderId(null)}>
                  <span>{t('common.close')}</span>
                </button>
              }
            >
              {caps && credentialList.length > 0 && (
                <ScrollTable
                  minWidth={zoomMinWidth}
                  headCellStyle={ZOOM_HEAD}
                  columns={zoomColumns}
                >
                  {credentialList.map((a) => (
                    <CredentialZoomRow key={a.id} {...rowProps(a)} />
                  ))}
                </ScrollTable>
              )}
            </Dialog>
          );
        })()}

        {/* Credential editors live OUTSIDE the zoom table (rendered after it so
            their portals stack above it) — the row cells own no inputs. */}
        {renameTarget && (
          <CredentialLabelDialog
            credential={renameTarget}
            busy={pendingCredential === `${renameTarget.providerId}:${renameTarget.id}`}
            onCancel={() => setRenameTarget(null)}
            onSave={(label) => handleCredentialRename(renameTarget, label)}
          />
        )}
        {weightTarget && (
          <CredentialWeightDialog
            credential={weightTarget}
            busy={pendingCredential === `${weightTarget.providerId}:${weightTarget.id}`}
            onCancel={() => setWeightTarget(null)}
            onSave={(weight) => handleCredentialWeight(weightTarget, weight)}
          />
        )}

        {priorityOpen && (
          <ProviderPriorityDialog
            order={priorityOrder}
            rows={priorityRows}
            savedOrder={providerPriority}
            keyedIds={keyedProviderIds}
            onCancel={closePriorityDialog}
            onCommit={(next) => {
              commitProviderPriority(next);
              showNotice(t('op.providerPrioritySaved'));
              closePriorityDialog();
            }}
          />
        )}

        {/* Probe failure detail: the card row keeps only the classification;
            the full (redacted, 600-char-bounded) upstream body lands here,
            where it stays inside the viewport and is selectable/copyable. */}
        {probeDetail && (
          <Dialog
            title={t('op.probeDetailTitle')}
            subtitle={probeDetail.providerId}
            onClose={() => setProbeDetail(null)}
            closeLabel={t('common.close')}
            width={720}
            footerLeft={
              <button
                className="btn"
                onClick={async () => {
                  if (await copyToClipboard(probeDetail.error)) toast.success(t('op.probeDetailCopied'));
                  else toast.error(t('op.copyFailed'));
                }}
              >
                <Copy size={ICON_SIZE['xs']} />
                <span>{t('common.copy')}</span>
              </button>
            }
            footerRight={
              <button className="btn" onClick={() => setProbeDetail(null)}>
                <span>{t('common.close')}</span>
              </button>
            }
          >
            <pre
              style={{
                margin: 0,
                fontFamily: FONT_MONO,
                fontSize: 'var(--text-xs)',
                lineHeight: 'var(--leading-normal)',
                color: 'var(--text-main)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'text',
              }}
            >
              {probeDetail.error}
            </pre>
          </Dialog>
        )}

        {/* Provider-def edit dialog — the shared Dialog shell owns the scrim,
            the × button, Escape, the backdrop press+release guard and the body
            scroll lock, and mounts into document.body so a tab switch cannot
            orphan it. Its overlay rides at 210, BELOW the Combobox panel layer
            (DROPDOWN_PANEL_Z 220): this dialog hosts the protocols Combobox, so
            a higher overlay would open the panel underneath it. */}
        {editDef && (
          <Dialog
            title={`${t('op.editDefTitle')} — ${editDef.id}`}
            onClose={closeDefEdit}
            closeLabel={t('common.close')}
            closeDisabled={savingDef}
            width={560}
            footerRight={
              <>
                <button className="btn" disabled={savingDef} onClick={closeDefEdit}>{t('op.cancelDefEdit')}</button>
                <button className="btn btn-primary" disabled={savingDef} onClick={saveDefEdit}>
                  <Check size={ICON_SIZE['xs']} />
                  <span>{savingDef ? t('op.savingDef') : t('op.saveDef')}</span>
                </button>
              </>
            }
          >
            <FormField label={t('op.fName')}>
              <input className="input" style={{ fontSize: 'var(--text-sm)' }} value={editDef.name} onChange={e => setEditDef({ ...editDef, name: e.target.value })} />
            </FormField>
            {/* Logo before Base URL: same order as the custom-provider form
                (id, name, logo, base URL), so the two surfaces read alike. */}
            <FormField label={t('op.fLogo')} hint={t('op.fLogoTip')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <ProviderLogo id={editDef.id} logo={editDef.logo} size={28} />
                <LogoPickLabel disabled={savingDef} onPick={(f) => void replaceDefLogo(f)}>
                  <Upload size={ICON_SIZE['xs']} />
                  <span>{t(editDef.logo ? 'op.fLogoReplace' : 'op.fLogoPick')}</span>
                </LogoPickLabel>
                {opencodeApi.isProviderLogoPath(editDef.logo, editDef.id) && (
                  <button type="button" className="btn btn-sm" disabled={savingDef} onClick={() => void removeDefLogo()}>
                    <Trash2 size={ICON_SIZE['xs']} />
                    <span>{t('op.fLogoRemove')}</span>
                  </button>
                )}
              </div>
            </FormField>
            <FormField label={t('op.fBaseUrl')}>
              <input className="input" style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }} value={editDef.baseURL} onChange={e => setEditDef({ ...editDef, baseURL: e.target.value })} />
            </FormField>
            <FormField label={t('op.fNpmLabel')} hint={t('op.detectEditTip')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Combobox
                  multiple
                  clearable
                  style={{ fontSize: 'var(--text-sm)', cursor: 'pointer', flex: 1, minWidth: 0 }}
                  ariaLabel={`${t('op.fNpmLabel')} · ${t('combobox.selectedCount', { n: editDef.protocols.length })}`}
                  value={editDef.protocols}
                  onChange={(v) => setEditDef({ ...editDef, protocols: v })}
                  placeholder={t('op.fNpm')}
                  options={[
                    ...editDef.protocols
                      .filter((p) => !protocolOptions.includes(p))
                      .map((p) => ({ value: p, label: p })),
                    ...protocolOptions.map((pkg) => ({ value: pkg, label: pkg })),
                  ]}
                />
                <input
                  className="input"
                  style={{ fontSize: 'var(--text-sm)', flex: 1, minWidth: 0 }}
                  placeholder={t('op.fNpmCustom')}
                  value={editCustomProtocolDraft}
                  onChange={(e) => setEditCustomProtocolDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    addEditCustomProtocol();
                  }}
                />
                <button type="button" className="btn btn-secondary btn-icon-md" style={{ flex: 'none' }} title={t('op.fNpmCustom')} onClick={addEditCustomProtocol}>
                  +
                </button>
                {/* The ONE trigger: asking the first time and asking again are the same
                    control, so the verdict row below never grows a second one. A URL
                    that differs from the saved one disables it — the probe would
                    describe a host the operator is no longer looking at, and a stored
                    key is only ever paired with the URL the def already holds. */}
                <button
                  type="button"
                  className="btn"
                  style={{ flex: 'none' }}
                  disabled={savingDef || editUrlDirty || !!editDetect?.running}
                  title={editUrlDirty ? t('op.detectEditSaveFirst') : undefined}
                  onClick={runEditDetect}
                >
                  <RefreshCw size={ICON_SIZE['sm']} style={editDetect?.running ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                  <span>{editDetect && !editDetect.running ? t('op.detectRetry') : t('op.detectEditAction')}</span>
                </button>
              </div>
              {editUrlDirty && (
                <span style={{ marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
                  {t('op.detectEditSaveFirst')}
                </span>
              )}
              {/* Verdict row — only ever shown for the URL the def actually has saved. */}
              {!editUrlDirty && editDetect && editDetect.url === editDef.savedBaseURL.trim() && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                  {editDetect.running ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <RefreshCw size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
                      {t('op.detectProbing')}
                    </span>
                  ) : editDetection.present.length === 0 ? (
                    // `absent` means the host answered and refused every endpoint;
                    // `unknown` means nothing usable came back — different problems.
                    <span>{editDetection.inconclusive ? t('op.detectUnknown') : t('op.detectNone')}</span>
                  ) : (
                    <>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        {t('op.detectLabel')}
                      </span>
                      {editDetection.present.map((protocol) => {
                        const index = editDef.protocols.indexOf(protocol);
                        if (index === 0) {
                          return (
                            <span key={protocol} style={{ ...detectChipStyle, color: 'var(--accent-emerald)', cursor: 'default' }}>
                              <Check size={ICON_SIZE['xs']} />
                              {protocol}
                            </span>
                          );
                        }
                        const primary = index > 0;
                        return (
                          <button
                            key={protocol}
                            type="button"
                            style={detectChipStyle}
                            title={primary ? t('op.detectPromote', { protocol }) : t('op.detectAdd', { protocol })}
                            onClick={() => (primary ? promoteEditDetectedProtocol(protocol) : appendEditDetectedProtocol(protocol))}
                          >
                            {protocol}
                            {primary ? <ArrowUpToLine size={ICON_SIZE['xs']} /> : <Plus size={ICON_SIZE['xs']} />}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
              {/* A probe that could not run says WHY. "Nothing answered" would be a
                  statement about the host; a missing credential is not. */}
              {!editUrlDirty && editDetectReason === 'no_key' && (
                <span style={{ marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
                  {t('op.detectEditNoKey')}
                </span>
              )}
              {!editUrlDirty && editDetectReason === 'no_enabled_credential' && (
                <span style={{ marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
                  {t('op.detectEditNoCredential')}
                </span>
              )}
              {!editUrlDirty && editDetectReason === 'no_base_url' && (
                <span style={{ marginTop: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
                  {t('op.detectEditNoBaseUrl')}
                </span>
              )}
            </FormField>
            <FormField label={t('op.fPullPattern')} hint={t('op.fPullPatternTip')}>
              <input className="input" style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }} placeholder={t('op.phPullPattern')} value={editDef.pullPattern} onChange={e => setEditDef({ ...editDef, pullPattern: e.target.value })} />
            </FormField>
            <FormField label={t('op.fHeaders')} hint={t('op.fHeadersTip')}>
              <HeadersEditor rows={editDef.headerRows} onChange={headerRows => setEditDef({ ...editDef, headerRows })} disabled={savingDef} />
            </FormField>
        </Dialog>
      )}
      </div>
    </div>
  );
};
