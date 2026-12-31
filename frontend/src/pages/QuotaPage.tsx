import { progressPercent } from '../lib/progress';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Wallet, RefreshCw, Search, FileJson, Copy, ArrowUpRight, TriangleAlert } from 'lucide-react';
import {
  api,
  opencodeApi,
  type ProviderCredentialQuotaRow,
  type CredentialQuotaView,
  type QuotaWindow,
  type LastProbeCapture,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { fmtDur, fmtLatency } from '../lib/format';
import { CLI_LOGIN_QUOTA_PREFIX } from '../lib/defaults';
import { credentialDisplayName, credentialFallbackName } from '../lib/credential-name';
import { ProviderLogo } from '../components/ProviderLogo';
import { Dialog } from '../components/Dialog';
import { SegGroup } from '../components/SegGroup';
import { RefreshControl } from '../components/RefreshControl';
import { useToast } from '../components/ToastProvider';
import { byQuotaUrgency, byWindowClass, headlineWindow } from '../lib/quotaRank';
import { failureCaption, quotaStateWord, quotaSyncFailed, staleNumbersPrefix, type TFn } from '../lib/quotaFailure';
import { useQuotaRefresh } from '../lib/useQuotaRefresh';
import { useQuotaOverview } from '../lib/useQuotaOverview';
import { quotaUnitLabel } from '../lib/quota-unit';
import { quotaWindowLabel } from '../lib/quota-window-label';

import { FONT_MONO } from '../lib/fonts';
import { copyToClipboard } from '../lib/clipboard';
import { ICON_SIZE } from '../lib/icon-size';
/**
 * Quota tracking overview — every CONNECTED provider credential of a
 * covered provider with its tracked allowance. Coverage ships with the release,
 * activation follows credentials: a credential row appears the moment its provider is
 * covered and its credential exists; the badge starts `unverified` and lands on
 * real numbers after the first probe. This page is display-only by contract —
 * nothing here gates routing.
 *
 * Layout: the console's standard page intro (title + subtitle, with the
 * auto-refresh toggle and manual refresh in its actions — the manual refresh
 * invalidates the probe schedule, then the backend runs one bounded probe cycle
 * inside the request, so pressing it really does show fresh numbers) over a
 * snapshot the shared 60 s poller keeps revalidating while its toggle is on, a
 * filter toolbar (status segment + search) with the aggregate readout (covered
 * credentials / low-quota windows / next reset) and then a responsive card
 * grid — one usage-meter card per covered credential, the standard quota-widget
 * pattern: identity + provenance badge in the header, one full-width bar per
 * window (caption line above the bar: window label + reset countdown on
 * the left, the value on the right), plan/entry and the last-probe raw-body
 * button in the footer. Full-width bars keep every meter on the same track no
 * matter how long the labels are — the old table squeezed bars into a column
 * beside variable-width text. Uncovered credentials are never rendered (no coverage
 * ⇒ no quota to show). Synced rows lead, unread ones sink. The release
 * coverage plan, the rejected quotaProbes entries and the burn-event ledger
 * stay on the `GET /api/admin/quota` diagnostics contract — they are not
 * rendered here.
 */

const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-sm)' };

/** Pretty-print a captured probe body: parsed JSON → indented, text → verbatim. */
function prettyBody(b: unknown): string {
  if (b === undefined || b === null) return '—';
  if (typeof b === 'string') return b;
  try {
    return JSON.stringify(b, null, 2);
  } catch {
    return String(b);
  }
}

const STATE_COLORS: Record<string, string> = {
  probed: 'var(--accent)',
  declared: 'var(--text-dim)',
  unverified: 'var(--accent-amber)',
  stale: 'var(--accent-rose)',
};

const pctColor = (p: number): string =>
  p < 10 ? 'var(--accent-rose)' : p < 25 ? 'var(--accent-amber)' : 'var(--accent)';

/** A recorded probe failure colors the badge rose: an upstream verdict (dead
 *  key, plan refusal) is not a neutral "no data yet" state. */
const badgeColor = (quota: CredentialQuotaView): string =>
  quota.badge === 'unverified' && quota.lastFailure
    ? 'var(--accent-rose)'
    : (STATE_COLORS[quota.badge] ?? 'var(--text-dim)');

const BadgePill: React.FC<{ quota: CredentialQuotaView; t: TFn }> = ({ quota, t }) => {
  const color = badgeColor(quota);
  return (
    <span
      style={{
        fontSize: 'var(--text-xs)',
        fontWeight: 'var(--font-semibold)',
        padding: '2px 8px',
        borderRadius: '99px',
        border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
        color,
        background: 'transparent',
        whiteSpace: 'nowrap',
      }}
    >
      {quotaStateWord(quota, t)}
    </span>
  );
};

/**
 * One quota window as a usage meter: a caption line (window label + reset
 * countdown left, value right) over a REMAINING bar spanning the full card
 * width — the fill tracks `remainingPct`, the same plane as the labeled
 * `{pct}% left` beside it, never the used fraction. The bar only appears when
 * the window carries a percentage.
 */
const WindowMeter: React.FC<{ w: QuotaWindow; t: (k: string, p?: Record<string, string | number>) => string }> = ({ w, t }) => {
  const pct = w.remainingPct;
  // A cash-balance pool has no cap to measure against — the snapshot flattens
  // it to used=0 / total=balance, so its percent is always 100 and a bar would
  // be meaningless. Show the absolute amount instead.
  const isBalance = w.nameCode === 'balance' && w.total !== null;
  const amount = Math.max(0, (w.total ?? 0) - (w.used ?? 0));
  const noCap = !isBalance && (w.unlimited || (w.total === null && pct === null));
  const label = quotaWindowLabel(w, t);
  let value: string;
  let valueColor: string;
  if (isBalance) {
    const unit = quotaUnitLabel(w.nameArg, t);
    value = `${amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ''}`;
    valueColor = amount <= 0 ? 'var(--accent-rose)' : 'var(--text-main)';
  } else if (noCap) {
    value = t('quotaPage.windowNoCap');
    valueColor = 'var(--text-dim)';
  } else if (pct !== null) {
    // Both planes on one line, each LABELED: "used 1 / 100 · 99% left" — an
    // unlabeled value collides two mental models (used/total then remaining %)
    // and reads as a contradiction.
    value =
      w.total !== null
        ? t('quotaPage.windowUsedOf', {
            used: (w.used ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 }),
            total: w.total.toLocaleString(undefined, { maximumFractionDigits: 2 }),
            pct: Math.round(pct),
          })
        : t('quotaPage.windowPctLeft', { pct: Math.round(pct) });
    valueColor = pctColor(pct);
  } else {
    // No percentage (a total-only or zero-total window): the value is still the
    // REMAINING / total counts, so it carries the remaining label — a bare
    // "91 / 100" next to other meters reads as used/total.
    value = t('op.quotaLeftAbs', {
      remaining: amount.toLocaleString(),
      total: (w.total ?? 0).toLocaleString(),
    });
    valueColor = 'var(--text-main)';
  }
  let caption = label;
  if (w.resetAt !== null) {
    caption +=
      w.resetAt > Date.now()
        ? t('quotaPage.windowResets', { when: fmtDur(w.resetAt - Date.now(), t) })
        : t('quotaPage.windowExpired');
  }
  return (
    <div style={{ marginTop: '10px', minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '10px', minWidth: 0 }}>
        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} title={caption}>
          {caption}
        </span>
        <span style={{ ...MONO, fontWeight: 'var(--font-bold)', color: valueColor, flexShrink: 0 }}>{value}</span>
      </div>
      {pct !== null && !isBalance && !noCap && (
        <div style={{ marginTop: '5px', height: '6px', borderRadius: '3px', background: 'var(--chip-bg)', overflow: 'hidden' }}>
          <div
            style={{
              height: '100%',
              width: `${progressPercent(pct) ?? 0}%`,
              borderRadius: '3px',
              background: pctColor(pct),
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      )}
    </div>
  );
};

/**
 * OpenCode pay-as-you-go billing observations (NOT the live workspace
 * balance): an inset well below the meters, with a tinted strip for the last
 * 402 payment failure and the house quiet link to the console. Kept visually
 * apart from the usage meters so an informational billing note never reads as
 * a quota window.
 */
const OpenCodeBillingPanel: React.FC<{
  billing: NonNullable<ProviderCredentialQuotaRow['openCodeBilling']>;
  usd: Intl.NumberFormat;
  lang: string;
  t: TFn;
}> = ({ billing, usd, lang, t }) => {
  const failureAt = billing.lastPaymentFailureAt;
  const cost = billing.observedCostUsd;
  const hasCost = cost !== undefined;
  const iconTone =
    failureAt !== undefined
      ? {
          background: 'color-mix(in srgb, var(--accent-rose) 11%, transparent)',
          border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)',
          color: 'var(--accent-rose)',
        }
      : hasCost
        ? { background: 'var(--accent-bg)', border: '1px solid var(--accent-border)', color: 'var(--accent)' }
        : { background: 'var(--chip-bg)', border: '1px solid var(--divider)', color: 'var(--text-dim)' };
  return (
    <div
      style={{
        marginTop: '10px',
        padding: '10px 12px',
        borderRadius: '10px',
        background: 'var(--well-bg)',
        border: '1px solid var(--card-border)',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0 }}>
        <span
          aria-hidden
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '26px',
            height: '26px',
            borderRadius: '8px',
            flexShrink: 0,
            ...iconTone,
          }}
        >
          <Wallet size={ICON_SIZE['sm']} />
        </span>
        <div
          style={{
            minWidth: 0,
            flex: 1,
            fontSize: 'var(--text-sm)',
            lineHeight: 'var(--leading-snug)',
            color: hasCost ? 'var(--text-main)' : 'var(--text-muted)',
            wordBreak: 'break-word',
          }}
        >
          {cost !== undefined
            ? t('quotaPage.openCodeDebits', { cost: usd.format(cost) })
            : t('quotaPage.openCodeNoDebits')}
        </div>
      </div>
      {failureAt !== undefined && (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '6px',
            padding: '5px 8px',
            borderRadius: '7px',
            fontSize: 'var(--text-xs)',
            lineHeight: 'var(--leading-snug)',
            color: 'var(--accent-rose)',
            background: 'color-mix(in srgb, var(--accent-rose) 9%, transparent)',
            border: '1px solid color-mix(in srgb, var(--accent-rose) 24%, transparent)',
            wordBreak: 'break-word',
          }}
        >
          <TriangleAlert size={ICON_SIZE['xs']} aria-hidden style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{t('quotaPage.openCodePaymentFailure', { when: new Date(failureAt).toLocaleString(lang) })}</span>
        </div>
      )}
      <a
        href="https://opencode.ai/console"
        target="_blank"
        rel="noreferrer"
        className="link-quiet"
        style={{ width: '100%', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', fontSize: 'var(--text-sm)', whiteSpace: 'normal' }}
      >
        <span style={{ minWidth: 0 }}>{t('quotaPage.openCodeBalanceLink')}</span>
        <ArrowUpRight size={ICON_SIZE['sm']} aria-hidden style={{ flexShrink: 0, marginTop: '2px' }} />
      </a>
    </div>
  );
};

export const QuotaPage: React.FC = () => {
  const { lang, t } = useI18n();
  const usd = new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
  // Shared snapshot source (also feeds the sidebar peek): stale data paints
  // immediately and the one 60 s poller revalidates it, so a number that moved
  // while the page was open lands here without any action.
  const overview = useQuotaOverview();
  const { autoRefresh, setAutoRefresh } = overview;
  const data = overview.data ?? null;
  const error = overview.error ? overview.error.message : null;
  const [q, setQ] = useState('');
  const [logoMap, setLogoMap] = useState<Record<string, string>>({});
  const [lastProbe, setLastProbe] = useState<{ title: string; http: LastProbeCapture | null } | null>(null);
  // Status segmented control: the default view hides sync-failed credentials (a
  // stale snapshot or a covered credential whose last probe has a recorded verdict)
  // so the healthy directory stays scannable; the failure slice and the full
  // directory are one click away.
  const [statusFilter, setStatusFilter] = useState<'ok' | 'failed' | 'all'>('ok');
  const toast = useToast();

  // provider id → logo URL (OCR catalog view); logos are decorative, failures ignored
  useEffect(() => {
    (async () => {
      try {
        const res = await opencodeApi.listProviders();
        const map: Record<string, string> = {};
        for (const p of res?.providers || []) if (p.id && p.logo) map[p.id] = p.logo as string;
        setLogoMap(map);
      } catch {
        // decorative only
      }
    })();
  }, []);

  // Manual refresh: shared with the sidebar peek (lib/useQuotaRefresh) — the
  // backend invalidates and runs one bounded probe cycle inside the request,
  // so the re-read below already carries fresh numbers. Each card passes its
  // own identity: one upstream request instead of the whole directory.
  const { refresh, isRefreshing, busy } = useQuotaRefresh(overview.refresh);

  // Human name for a credential row: the operator's credential label, else the MASKED
  // key — the exact string the credentials list shows, so "which key is this"
  // is answered by what the user actually pasted. The store's machine id is
  // never rendered (it used to leak here as an unreadable UUID); the
  // display-safe key hash stays in the tooltip and the search.
  const credentialName = useCallback(
    (row: ProviderCredentialQuotaRow): string => {
      // The machine login's row names itself: the backend flags it (`machineLogin`)
      // because it has no stored row and no label. Everything else goes through the
      // ONE resolver, falling back to the masked key then `#prefix` (then the
      // localized placeholder), never a bare "unnamed" wall.
      if (row.keyHashPrefix === CLI_LOGIN_QUOTA_PREFIX) return t('quotaPage.cliLogin');
      return credentialDisplayName(row, {
        unnamed: credentialFallbackName(row, t('op.credentialUnnamed')),
        machineLogin: t('op.credentialMachineLogin'),
      });
    },
    [t]
  );

  const filteredCredentials = useMemo(() => {
    let rows = (data?.credentials ?? []).filter((r) => r.covered || r.openCodeBilling);
    if (statusFilter !== 'all') {
      rows = rows.filter((r) => (statusFilter === 'failed') === quotaSyncFailed(r.quota));
    }
    if (q) {
      const needle = q.toLowerCase();
      // Row identity only: provider + credential (label or key-hash). Plan/entry
      // metadata is deliberately not searchable.
      rows = rows.filter((r) =>
        // The visible name participates too, or a row whose name is generated (the
        // machine login) could never be found by what the operator reads.
        `${r.providerId} ${r.keyHashPrefix} ${r.maskedKey ?? ''} ${r.label ?? ''} ${credentialName(r)}`.toLowerCase().includes(needle)
      );
    }
    // Urgency-first ordering (shared with the sidebar peek): the scarcest
    // window leads, drained balances next, sync failures and never-read
    // credentials sink to the bottom. See lib/quotaRank.ts.
    rows = [...rows].sort(byQuotaUrgency);
    return rows;
  }, [data, q, statusFilter, credentialName]);

  // Compact summary strip — aggregate signals over probe-covered credentials only,
  // not billing-only rows (the search box does not affect it): how many
  // windows are nearly drained, and when the earliest live window resets.
  // Display-only, like everything on this page.
  const summary = useMemo(() => {
    const rows = (data?.credentials ?? []).filter((r) => r.covered);
    if (rows.length === 0) return null;
    const now = Date.now();
    // "Low" counts CREDENTIALS whose headline window is under 10%, not raw meters: a
    // credential whose base/bonus pools are used up (0%) while a reward pool still
    // holds 8% reads as 8% on the chip, the peek row and the badge, so it must
    // not inflate this count with two 0% meters. A credential with no percentage
    // headline is not judged here (the chip falls back to its cash balance).
    let lowWindows = 0;
    let nextReset: number | null = null;
    for (const r of rows) {
      const windows = r.quota?.windows ?? [];
      const tightest = headlineWindow(windows);
      if (tightest && tightest.remainingPct < 10) lowWindows += 1;
      for (const w of windows) {
        if (w.resetAt !== null && w.resetAt > now && (nextReset === null || w.resetAt < nextReset)) nextReset = w.resetAt;
      }
    }
    // Failed-sync credentials are NOT counted here: the status segment below carries
    // that number (quotaPage.filterFailed) — a second chip would read as drift.
    return { credentials: rows.length, lowWindows, nextReset };
  }, [data]);

  // Per-segment counts over all visible credentials (search-independent): the bare
  // state words are short (2 CJK chars), so each segment carries its count —
  // that is also what makes the healthy tab's hidden rows discoverable.
  const statusCounts = useMemo(() => {
    const rows = (data?.credentials ?? []).filter((r) => r.covered || r.openCodeBilling);
    const failed = rows.filter((r) => quotaSyncFailed(r.quota)).length;
    return { ok: rows.length - failed, failed, all: rows.length };
  }, [data]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', height: '100%', minHeight: 0 }}>
      {/* ── Page intro: identity + refresh, same shape as every other console
          page (UsagePage): h1 + one-line subtitle, actions on the right. ──── */}
      <section className="page-intro">
        <div className="page-intro-copy">
          <div className="page-title-row">
            <Wallet size={ICON_SIZE['xl']} color="var(--accent)" style={{ flexShrink: 0 }} />
            <h1>{t('quotaPage.pageTitle')}</h1>
          </div>
          <p>{t('quotaPage.pageSubtitle')}</p>
        </div>
        <div className="page-intro-actions">
          <RefreshControl
            size="md"
            autoRefresh={autoRefresh}
            onAutoRefreshChange={setAutoRefresh}
            autoLabel={t('quotaPage.autoRefresh')}
            autoHint={t('quotaPage.autoRefreshHint')}
            refreshLabel={t('quotaPage.refreshNow')}
            onRefresh={() => void refresh()}
            loading={busy || isRefreshing()}
          />
        </div>
      </section>

      {data && !data.enabled && (
        <div style={{ padding: '6px 10px', fontSize: 'var(--text-sm)', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)', color: 'var(--accent-amber)' }}>
          {t('quotaPage.disabledBanner')}
        </div>
      )}

      {/* ── Filter toolbar: status segment (healthy by default, the failure
          slice on demand), free-text search, then the aggregate readout on
          the right as quiet text — the chips it replaced were a third boxed
          control reading as buttons beside the real filters. ───────────── */}
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
        <SegGroup
          size="md"
          value={statusFilter}
          onChange={(v) => setStatusFilter(v as 'ok' | 'failed' | 'all')}
          options={([
            ['ok', t('quotaPage.filterOk')],
            ['failed', t('quotaPage.filterFailed')],
            ['all', t('quotaPage.filterAll')],
          ] as const).map(([f, label]) => ({
            value: f,
            label,
            count: statusCounts[f],
          }))}
        />
        <div style={{ position: 'relative', width: '300px', maxWidth: '100%' }}>
          <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
          <input
            className="input"
            style={{ width: '100%', height: 'var(--control-h-md)', boxSizing: 'border-box', fontSize: 'var(--text-sm)', paddingLeft: '30px' }}
            placeholder={t('quotaPage.searchPlaceholder')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {summary && (
          <div
            style={{
              ...MONO,
              marginLeft: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: '14px',
              flexWrap: 'wrap',
              fontSize: 'var(--text-xs)',
              color: 'var(--text-dim)',
            }}
          >
            <span title={t('quotaPage.sumCredentials', { n: summary.credentials })}>
              {t('quotaPage.sumCredentials', { n: summary.credentials })}
            </span>
            <span style={{ color: summary.lowWindows > 0 ? 'var(--accent-rose)' : undefined }}>
              {t('quotaPage.sumLow', { n: summary.lowWindows })}
            </span>
            {summary.nextReset !== null && (
              <span style={{ color: 'var(--accent)' }}>
                {t('quotaPage.sumNextReset', { when: fmtDur(summary.nextReset - Date.now(), t) })}
              </span>
            )}
          </div>
        )}
      </div>

      {/* ── Connected credentials directory — the single surface ──────────── */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {error && (
          <div style={{ padding: '10px 14px', fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>{error}</div>
        )}
        {filteredCredentials.length === 0 ? (
          <div style={{ padding: '24px 14px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-md)' }}>
            {t('quotaPage.credentialsEmpty')}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(330px, 1fr))', gap: '12px', alignContent: 'start', paddingRight: '2px' }}>
            {filteredCredentials.map((row: ProviderCredentialQuotaRow) => {
              // Visible line: the upstream plan name only (product data, never
              // translated — like "GLM lite"). The entry id is machine
              // provenance: it stays available in the tooltip, not inline.
              const meta = row.quota?.plan ?? '';
              const metaTitle = [row.quota?.plan, row.quota?.entryId].filter(Boolean).join(' · ');
              return (
                <div key={`${row.providerId}#${row.keyHashPrefix}`} className="card" style={{ padding: '14px 16px', minWidth: 0 }}>
                  {/* Header: identity + provenance badge + read freshness */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0 }}>
                    <ProviderLogo providerId={row.providerId} logoMap={logoMap} size={30} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-bold)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.providerId}>
                        {row.providerId}
                      </div>
                      <div style={{ ...MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={[credentialName(row), row.maskedKey && row.maskedKey !== credentialName(row) ? row.maskedKey : null, `#${row.keyHashPrefix}`].filter(Boolean).join(' · ')}>
                        {credentialName(row)}
                      </div>
                    </div>
                    <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: '3px', flexShrink: 0 }}>
                      {!row.quota ? (
                        <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>—</span>
                      ) : (
                        <BadgePill quota={row.quota} t={t} />
                      )}
                      {row.quota?.verifiedAt && (
                        <span style={{ ...MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                          {t('quotaPage.agoLine', { when: fmtDur(Date.now() - row.quota.verifiedAt, t) })}
                        </span>
                      )}
                    </div>
                  </div>
                  {/* One usage meter per tracked window — session-class
                      (short-period) caps lead, credit pools sink; class ties
                      keep declaration order (byWindowClass). A credential with
                      no numbers shows the recorded verdict (why it is empty)
                      instead of a mute dash. A credential that HAS numbers but is
                      stale shows the verdict UNDER them: the meters are the
                      last good read, the line is why they stopped moving. */}
                  {(row.covered || row.quota) && (row.quota && row.quota.windows.length > 0 ? (
                    <>
                      {[...row.quota.windows].sort(byWindowClass).map((w) => <WindowMeter key={w.name} w={w} t={t} />)}
                      {(() => {
                        const failed = failureCaption(row.quota, t);
                        // Numbers on the card are the last SUCCESSFUL read — a
                        // failing probe over live-looking bars reads as a
                        // contradiction unless the line says so first.
                        const stale = staleNumbersPrefix(row.quota, t, (ms) => fmtDur(ms, t));
                        return failed ? (
                          <div
                            style={{
                              marginTop: '8px',
                              fontSize: 'var(--text-xs)',
                              color: 'var(--accent-rose)',
                              wordBreak: 'break-word',
                            }}
                            title={failed}
                          >
                            {stale ? `${stale} · ` : ''}
                            {failed}
                          </div>
                        ) : null;
                      })()}
                    </>
                  ) : (() => {
                    const failed = failureCaption(row.quota, t);
                    return (
                      <div
                        style={{
                          marginTop: '10px',
                          fontSize: 'var(--text-sm)',
                          color: failed ? 'var(--accent-rose)' : 'var(--text-dim)',
                          wordBreak: 'break-word',
                        }}
                        title={failed ?? undefined}
                      >
                        {failed ?? t('quotaPage.neverProbed')}
                      </div>
                    );
                  })())}
                  {row.openCodeBilling && (
                    <OpenCodeBillingPanel billing={row.openCodeBilling} usd={usd} lang={lang} t={t} />
                  )}
                  {/* Footer: plan/entry provenance + raw last-probe body */}
                  {row.covered && <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                      marginTop: '12px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--divider)',
                      minWidth: 0,
                    }}
                  >
                    <span style={{ ...MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} title={metaTitle || undefined}>
                      {meta}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                      {/* Per-credential refresh: ONE upstream request instead of
                          the whole directory — quota is per (provider × credential),
                          so this is the precise, cheap path. */}
                      <button
                        className="btn btn-xs btn-icon"
                        disabled={isRefreshing({ providerId: row.providerId, keyHashPrefix: row.keyHashPrefix })}
                        title={t('quotaPage.refreshCredential')}
                        onClick={() => void refresh({ providerId: row.providerId, keyHashPrefix: row.keyHashPrefix })}
                      >
                        <RefreshCw
                          size={ICON_SIZE['sm']}
                          style={
                            isRefreshing({ providerId: row.providerId, keyHashPrefix: row.keyHashPrefix })
                              ? { animation: 'ocr-spin 0.8s linear infinite' }
                              : undefined
                          }
                        />
                      </button>
                      <button
                        className="btn btn-xs btn-icon"
                        title={t('quotaPage.lastProbeBtn')}
                        onClick={async () => {
                          const title = `${row.providerId} · ${credentialName(row)}`;
                          try {
                            const res = await api.getLastProbe(row.providerId, row.keyHashPrefix);
                            setLastProbe({ title, http: res.http });
                          } catch {
                            setLastProbe({ title, http: null });
                          }
                        }}
                      >
                        <FileJson size={ICON_SIZE['sm']} />
                      </button>
                    </div>
                  </div>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Last-probe dialog: the raw quota-endpoint response, pretty-printed ─ */}
      {lastProbe && (
        <Dialog
          title={t('quotaPage.lastProbeTitle')}
          subtitle={lastProbe.title}
          width={720}
          onClose={() => setLastProbe(null)}
          closeLabel={t('common.close')}
          headerActions={
            lastProbe.http ? (
              <button
                className="btn"
                title={t('quotaPage.lastProbeCopy')}
                onClick={async () => {
                  const ok = await copyToClipboard(prettyBody(lastProbe.http!.body));
                  if (ok) toast.success(t('quotaPage.lastProbeCopied'));
                  else toast.error(t('quotaPage.lastProbeCopyFailed'));
                }}
              >
                <Copy size={ICON_SIZE['sm']} />
                {t('quotaPage.lastProbeCopy')}
              </button>
            ) : undefined
          }
        >
          {lastProbe.http ? (
            <>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline', marginBottom: 6 }}>
                <span style={{ ...MONO, fontWeight: 'var(--font-bold)', color: lastProbe.http.ok ? 'var(--accent)' : 'var(--accent-rose)' }}>
                  {lastProbe.http.status != null ? `HTTP ${lastProbe.http.status}` : t('quotaPage.lastProbeNetwork')}
                </span>
                {lastProbe.http.durationMs !== undefined && (
                  <span style={{ ...MONO, color: 'var(--text-dim)' }} title={`${lastProbe.http.durationMs} ms`}>{fmtLatency(lastProbe.http.durationMs)}</span>
                )}
              </div>
              {/* A transport failure has no body to inspect — the captured cause
                  IS the whole answer, so it prints where the body would. */}
              {lastProbe.http.detail && (
                <div style={{ ...MONO, color: 'var(--accent-rose)', marginBottom: 8, wordBreak: 'break-all' }}>
                  {lastProbe.http.detail}
                </div>
              )}
              <div style={{ ...MONO, color: 'var(--text-dim)', marginBottom: 8, wordBreak: 'break-all' }}>{lastProbe.http.url}</div>
              <pre
                style={{
                  margin: 0,
                  maxHeight: 420,
                  overflow: 'auto',
                  fontSize: 'var(--text-sm)',
                  lineHeight: 'var(--leading-normal)',
                  fontFamily: FONT_MONO,
                  color: 'var(--text-main)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  background: 'var(--card-bg)',
                  border: '1px solid var(--card-border)',
                  borderRadius: 8,
                  padding: 12,
                }}
              >
                {prettyBody(lastProbe.http.body)}
              </pre>
            </>
          ) : (
            <div style={{ fontSize: 'var(--text-md)', color: 'var(--text-dim)', padding: '12px 0' }}>{t('quotaPage.lastProbeEmpty')}</div>
          )}
        </Dialog>
      )}
    </div>
  );
};
