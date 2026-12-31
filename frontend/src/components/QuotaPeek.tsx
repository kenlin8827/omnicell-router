import { progressPercent } from '../lib/progress';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Wallet, RefreshCw } from 'lucide-react';
import type { QuotaWindow, CredentialQuotaView, ProviderCredentialQuotaRow } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { fmtDur } from '../lib/format';
import { credentialDisplayName, credentialFallbackName } from '../lib/credential-name';
import { byQuotaUrgency, headlineWindow, quotaAlert } from '../lib/quotaRank';
import { failureCaption, quotaStateWord, quotaSyncFailed } from '../lib/quotaFailure';
import { useQuotaRefresh } from '../lib/useQuotaRefresh';
import { useQuotaOverview } from '../lib/useQuotaOverview';
import { quotaUnitLabel } from '../lib/quota-unit';
import { quotaWindowLabel } from '../lib/quota-window-label';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
/**
 * Sidebar-resident quota peek — the wallet chip in the footer's right slot.
 * Hover opens a compact glass panel to the RIGHT of the chip (portal-mounted
 * on document.body: the sidebar's backdrop-filter traps fixed positioning
 * and its overflow would clip an in-column panel); click navigates to the
 * full quota directory. Display-only, like the quota page itself: nothing
 * here gates routing.
 *
 * Row anatomy (a compact usage-meter card per covered credential — the standard
 * quota-widget pattern where the REMAINING-quota bar spans the full row width,
 * so every meter shares the exact same track): line 1 = provider + the
 * headline window's remaining percentage (or the cash balance); line 2 = the
 * bar, whose fill tracks `remainingPct`; line 3 = a quiet caption under the
 * bar (window label + labeled `used / total` counts, reset countdown right).
 * Rows are hover tiles (.quota-peek-row in index.css), not table lines.
 *
 * Hover continuity across the chip→panel gap is kept by a 250ms close delay
 * shared between the chip wrapper and the panel.
 *
 * Data: the shared quota snapshot (lib/useQuotaOverview) — one poller and one
 * request serve this peek and the /quota page — re-read every 60 s and whenever
 * the panel opens; the header's refresh button runs the same synchronous manual
 * refresh as the quota page (shared lib/useQuotaRefresh), so a stale number
 * never forces a navigation. The chip reports the tightest USABLE remaining
 * window across ALL covered, trustworthy credentials (rose <10%, amber <25%) —
 * never the panel's filtered slice — ranking exhausted credentials last so one
 * drained credential
 * cannot pin the chip while quota is still available elsewhere; it only falls
 * back to an exhausted state (balance empty, then 0%) when nothing usable
 * remains. A funded cash balance can lead when no percentage window is usable:
 * the chip shows the wallet icon + amount + localized unit (the footer slot is
 * 196px and also carries the status dot + port chip; a leading "Balance" word is
 * omitted there), while its title/aria-label and the hover panel state it
 * explicitly as a balance.
 */

const MONO: React.CSSProperties = { fontFamily: FONT_MONO };

const pctColor = (p: number): string =>
  p < 10 ? 'var(--accent-rose)' : p < 25 ? 'var(--accent-amber)' : 'var(--accent)';

export const QuotaPeek: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  // Same shared snapshot as the /quota page: one poller, one request.
  const { data, refresh: refreshOverview } = useQuotaOverview();
  const btnRef = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Same status segments as the quota page, same default: sync-failed
  // credentials stay out of the healthy view so the at-a-glance panel lists
  // only credentials whose numbers are trustworthy.
  const [peekFilter, setPeekFilter] = useState<'ok' | 'failed' | 'all'>('ok');

  const cancelClose = useCallback(() => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  // Close model follows Radix HoverCard's safe-polygon pattern: while the
  // panel is open, document-level pointermove is the ONLY close trigger.
  // A pointer that moves OUTSIDE both the chip and the panel (each rect
  // padded, so the chip→panel gap stays traversable) starts a short close
  // timer; any move back inside disarms it. Nothing else closes the panel:
  // a stationary cursor never fires pointermove, so layout shifts (the
  // status-segment swap shrinking this bottom-anchored panel out from under
  // the cursor, re-renders, jitter) can no longer synthesize a mouseleave
  // and hide it mid-use; fast diagonal sweeps that clip a panel edge for a
  // frame re-enter before the timer fires.
  useEffect(() => {
    if (!open) return;
    const contains = (r: DOMRect | undefined, x: number, y: number, pad: number) =>
      !!r && x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
    const onMove = (e: MouseEvent) => {
      const inside =
        contains(btnRef.current?.getBoundingClientRect(), e.clientX, e.clientY, 12) ||
        contains(panelRef.current?.getBoundingClientRect(), e.clientX, e.clientY, 6);
      if (inside) cancelClose();
      else if (!closeTimer.current) closeTimer.current = setTimeout(() => setOpen(false), 200);
    };
    document.addEventListener('mousemove', onMove);
    return () => {
      document.removeEventListener('mousemove', onMove);
      cancelClose();
    };
  }, [open, cancelClose]);

  const openPanel = useCallback(() => {
    cancelClose();
    if (btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      setPos({ left: r.right + 10, bottom: window.innerHeight - r.bottom });
    }
    setOpen(true);
  }, [cancelClose]);

  // Opening the panel reads once immediately; the shared 60 s poller covers
  // the rest, and a failed read leaves the last good numbers in place.
  useEffect(() => {
    if (open) void refreshOverview();
  }, [open, refreshOverview]);

  // Same manual refresh as the quota page header (one shared hook): the POST
  // invalidates + probes inside the request, then the shared key is re-read —
  // the peek never needs to wait for the next poll.
  const { refresh, isRefreshing } = useQuotaRefresh(refreshOverview);

  // Same urgency-first order as the quota page, narrowed by the status
  // segment (the healthy default hides sync-failed credentials).
  const rows = useMemo(
    () =>
      (data?.credentials ?? [])
        .filter((r) => r.covered)
        .filter((r) => peekFilter === 'all' || (peekFilter === 'failed') === quotaSyncFailed(r.quota))
        .sort(byQuotaUrgency),
    [data, peekFilter]
  );

  // Every covered credential, independent of the status segment — the panel header
  // labels its pill "covered credentials", the same count the page summary reports.
  // Showing the filtered slice under that label read as a lost coverage count.
  const coveredTotal = useMemo(() => (data?.credentials ?? []).filter((r) => r.covered).length, [data]);

  // Global availability alert for the chip, computed over EVERY covered,
  // trustworthy credential — never from `rows`, which the panel's status segment
  // filters (the footer chip must not move when the reader flips the panel
  // filter). Usable quota (percentage > 0 or funded cash balance) leads;
  // exhausted rows rank last (quotaRank.quotaAlert).
  const alert = useMemo(() => quotaAlert(data?.credentials ?? []), [data]);

  const winLabel = (w: QuotaWindow): string => quotaWindowLabel(w, t);

  const badgeWord = (quota: CredentialQuotaView): string => quotaStateWord(quota, t);

  const credentialNameOf = (r: ProviderCredentialQuotaRow): string =>
    credentialDisplayName(r, {
      unnamed: credentialFallbackName(r, t('op.credentialUnnamed')),
      machineLogin: t('op.credentialMachineLogin'),
    });

  const alertWindow = alert?.kind === 'window' ? alert.window : null;
  const balanceAmount = (w: QuotaWindow, remaining: number): string => {
    const amount = remaining.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const unit = quotaUnitLabel(w.nameArg, t);
    return unit ? `${amount} ${unit}` : amount;
  };
  const lamp =
    alert === null
      ? 'var(--text-dim)'
      : alert.kind === 'balance'
        ? alert.remaining <= 0
          ? 'var(--accent-rose)'
          : 'var(--accent)'
        : pctColor(alertWindow!.remainingPct);
  // A funded cash balance is the wallet icon + amount and unit — no leading
  // "Balance" word: the wallet icon already names the plane and the footer slot is
  // 196px. The amount is the shrinkable part and the unit never truncates; the
  // full "Balance: <amount> <unit>" stays in the title/aria-label and the hover panel.
  const chipBalance =
    alert?.kind === 'balance' && alert.remaining > 0
      ? { amount: alert.remaining.toLocaleString(undefined, { maximumFractionDigits: 2 }), unit: quotaUnitLabel(alert.window.nameArg, t) }
      : null;
  const chipText =
    alert === null
      ? t('nav.quotaPeekTitle')
      : alert.kind === 'balance'
        ? alert.remaining <= 0
          ? t('nav.quotaPeekBalanceEmpty')
          : ''
        : t('quotaPage.windowPctLeft', { pct: Math.round(alertWindow!.remainingPct) });
  // Whole-chip summary: what is tight, whose, and when it resets. The button's
  // own `title` carries the explicit "remaining" wording of a funded balance,
  // so the compact chip stays unambiguous on hover and for a screen reader.
  const alertSummary = (() => {
    if (alert === null) return t('nav.quotaPeekTitle');
    const owner = `${alert.row.providerId} · ${credentialNameOf(alert.row)}`;
    if (alert.kind === 'balance') {
      const state =
        alert.remaining <= 0
          ? t('nav.quotaPeekBalanceEmpty')
          : t('nav.quotaPeekBalanceShortTitle', { amount: balanceAmount(alert.window, alert.remaining) });
      return `${owner} · ${winLabel(alert.window)} · ${state}`;
    }
    const parts = [
      owner,
      winLabel(alert.window),
      t('quotaPage.windowPctLeft', { pct: Math.round(alert.window.remainingPct) }),
    ];
    if (alert.window.resetAt !== null && alert.window.resetAt > Date.now()) {
      parts.push(t('quotaPage.peekResets', { when: fmtDur(alert.window.resetAt - Date.now(), t) }));
    }
    return parts.join(' · ');
  })();
  const chipAria = alert === null ? t('nav.quotaPeekTitle') : `${t('nav.quotaPeekTitle')} — ${alertSummary}`;

  return (
    <div
      style={{ position: 'relative', display: 'inline-flex', flexShrink: 0, minWidth: 0 }}
      onMouseEnter={openPanel}
    >
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          setOpen(false);
          navigate('/quota');
        }}
        aria-label={chipAria}
        title={alert === null ? undefined : alertSummary}
        style={{
          background: 'none',
          border: 'none',
          padding: '2px 4px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          cursor: 'pointer',
          minWidth: 0,
          maxWidth: '100%',
        }}
      >
        <Wallet size={ICON_SIZE['sm']} color={lamp} style={{ flexShrink: 0 }} />
        {/* Text readout: tightest usable remaining window across all
            trustworthy credentials, a funded cash balance (compact amount +
            unit; the explicit "balance" word rides title/aria-label and the
            hover panel), an exhausted fallback (balance empty / remaining 0%),
            or the panel name while data is absent (loading, gateway down, or no
            credentials). The wording names the plane — never a bare percentage that
            could read as usage. Ellipsis is a last-resort guard for a long
            amount at large font scales; the compact form is sized to fit. */}
        {chipBalance ? (
          <span style={{ display: 'inline-flex', alignItems: 'baseline', ...MONO, fontSize: 'var(--text-xs)', fontWeight: 'var(--font-bold)', color: lamp, whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden' }}>
            <span style={{ flexShrink: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{chipBalance.amount}</span>
            {chipBalance.unit ? (
              <span style={{ flexShrink: 0, fontWeight: 'var(--font-medium)', color: 'var(--text-dim)' }}>{' '}{chipBalance.unit}</span>
            ) : null}
          </span>
        ) : (
          <span style={{ ...MONO, fontSize: 'var(--text-xs)', fontWeight: 'var(--font-bold)', color: lamp, whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {chipText}
          </span>
        )}
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            style={{ position: 'fixed', left: pos.left, bottom: pos.bottom, width: '340px', zIndex: 100 }}
          >
            <div
              style={{
                background: 'color-mix(in srgb, var(--card-bg) 92%, transparent)',
                backdropFilter: 'blur(18px) saturate(1.3)',
                border: '1px solid color-mix(in srgb, var(--accent) 16%, var(--card-border))',
                borderRadius: '12px',
                boxShadow: '0 18px 50px rgba(0, 0, 0, 0.45)',
                padding: '12px 12px 10px',
              }}
            >
              {/* Header: identity + covered-credential count pill */}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '0 2px 10px',
                  borderBottom: '1px solid var(--divider)',
                  marginBottom: '6px',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <Wallet size={ICON_SIZE['sm']} color="var(--accent)" />
                  <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-bold)', letterSpacing: 'var(--tracking-wide)', color: 'var(--text-main)' }}>
                    {t('nav.quotaPeekTitle')}
                  </span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                  {/* Manual refresh lives here too: the peek is the at-a-glance
                      surface, so a stale number must be re-fetchable in place
                      instead of forcing a trip to /admin/quota. */}
                  <button
                    className="quota-peek-sync"
                    disabled={isRefreshing()}
                    title={t('quotaPage.refreshNow')}
                    aria-label={t('quotaPage.refreshNow')}
                    onClick={(e) => {
                      e.stopPropagation();
                      void refresh();
                    }}
                  >
                    <RefreshCw size={ICON_SIZE['xs']} style={isRefreshing() ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                  </button>
                  <span
                    style={{
                      ...MONO,
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-dim)',
                      border: '1px solid var(--card-border)',
                      borderRadius: '999px',
                      padding: '2px 8px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t('quotaPage.sumCredentials', { n: coveredTotal })}
                  </span>
                </span>
              </div>
              {data && !data.enabled && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', padding: '2px 2px 6px' }}>{t('nav.quotaPeekOff')}</div>
              )}
              {/* Status segments — same words and default as the page, sized
                  down for the 340px panel. The count pill above stays on the
                  covered-credential total across every segment. */}
              <div style={{ display: 'flex', gap: '4px', padding: '0 2px 8px' }}>
                {(['ok', 'failed', 'all'] as const).map((f) => (
                  <button
                    key={f}
                    style={{
                      padding: '2px 9px',
                      fontSize: 'var(--text-xs)',
                      border: '1px solid var(--card-border)',
                      borderRadius: '999px',
                      cursor: 'pointer',
                      background: peekFilter === f ? 'var(--accent)' : 'transparent',
                      color: peekFilter === f ? 'var(--bg)' : 'var(--text-dim)',
                      fontWeight: peekFilter === f ? 'var(--font-bold)' : 'var(--font-regular)',
                    }}
                    onClick={() => setPeekFilter(f)}
                  >
                    {f === 'ok' ? t('quotaPage.filterOk') : f === 'failed' ? t('quotaPage.filterFailed') : t('quotaPage.filterAll')}
                  </button>
                ))}
              </div>
              {rows.length === 0 ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', padding: '10px 2px' }}>{t('nav.quotaPeekNoCredentials')}</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: 'min(60vh, 460px)', overflowY: 'auto' }}>
                  {rows.map((r) => {
                    // The row's name, through the ONE resolver: this surface used to
                    // read `r.label` directly, so the machine-login row (no stored
                    // label) showed as nothing at all.
                    const credentialName = credentialNameOf(r);
                    const windows = r.quota?.windows ?? [];
                    const w = headlineWindow(windows);
                    const balance = w ? undefined : windows.find((x) => x.nameCode === 'balance');
                    // A stale read keeps its numbers AND its cause. The peek row
                    // has no second line to spare, so the verdict rides the hover
                    // title (the quota page renders it inline under the meters).
                    const failed = failureCaption(r.quota, t);
                    let headValue: React.ReactNode;
                    let subLabel = '';
                    let pct: number | null = null;
                    let resetText: string | null = null;
                    if (w) {
                      pct = w.remainingPct;
                      // Both planes stay LABELED here too: an unlabeled bare
                      // "9%" beside "5544.96 / 6077" reads as the inverse
                      // ratio (the caption counts are USED, the headline is
                      // LEFT) — the page meter carries the same two labels.
                      headValue = (
                        <span style={{ ...MONO, fontSize: 'var(--text-md)', fontWeight: 'var(--font-bold)', color: pctColor(pct), flexShrink: 0 }}>
                          {t('quotaPage.windowPctLeft', { pct: Math.round(pct) })}
                        </span>
                      );
                      subLabel =
                        w.used !== null && w.total !== null
                          ? `${winLabel(w)} · ${t('quotaPage.usedOf', {
                              used: w.used.toLocaleString(),
                              total: w.total.toLocaleString(),
                            })}`
                          : winLabel(w);
                      if (w.resetAt !== null && w.resetAt > Date.now()) {
                        resetText = t('quotaPage.peekResets', { when: fmtDur(w.resetAt - Date.now(), t) });
                      }
                    } else if (balance) {
                      const amount = Math.max(0, (balance.total ?? 0) - (balance.used ?? 0));
                      headValue = (
                        <span style={{ ...MONO, fontSize: 'var(--text-md)', fontWeight: 'var(--font-bold)', color: amount <= 0 ? 'var(--accent-rose)' : 'var(--text-main)', flexShrink: 0 }}>
                          {amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          {balance.nameArg ? <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-medium)', color: 'var(--text-dim)' }}> {quotaUnitLabel(balance.nameArg, t)}</span> : null}
                        </span>
                      );
                      subLabel = winLabel(balance);
                    } else {
                      const quota = r.quota;
                      headValue = (
                        <span
                          style={{
                            fontSize: 'var(--text-xs)',
                            fontWeight: 'var(--font-semibold)',
                            color: quota?.badge === 'stale' || failed ? 'var(--accent-rose)' : 'var(--text-dim)',
                            flexShrink: 0,
                          }}
                        >
                          {quota ? badgeWord(quota) : '—'}
                        </span>
                      );
                      // A recorded verdict explains the empty state — a bare
                      // "unverified" would read as "still waiting for the first sync".
                      if (failed) subLabel = failed;
                    }
                    return (
                      <div
                        key={`${r.providerId}#${r.keyHashPrefix}`}
                        className="quota-peek-row"
                        style={{ padding: '8px 10px', minWidth: 0 }}
                        title={`${[r.providerId, credentialName, r.maskedKey && r.maskedKey !== credentialName ? r.maskedKey : null, `#${r.keyHashPrefix}`].filter(Boolean).join(' · ')}${failed ? ` — ${failed}` : ''}`}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '10px', minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: 'var(--text-sm)',
                              fontWeight: 'var(--font-semibold)',
                              color: 'var(--text-main)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              minWidth: 0,
                            }}
                          >
                            {r.providerId}
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                            {/* Per-credential refresh, revealed on row hover (opacity,
                                no layout shift): one upstream request instead of
                                the whole directory — same action as the quota
                                page's card footer. */}
                            <button
                              className="quota-peek-refresh"
                              style={{
                                background: 'none',
                                border: 'none',
                                padding: 0,
                                display: 'inline-flex',
                                alignItems: 'center',
                                cursor: 'pointer',
                                color: 'var(--text-dim)',
                              }}
                              disabled={isRefreshing({ providerId: r.providerId, keyHashPrefix: r.keyHashPrefix })}
                              title={t('quotaPage.refreshCredential')}
                              aria-label={t('quotaPage.refreshCredential')}
                              onClick={() => void refresh({ providerId: r.providerId, keyHashPrefix: r.keyHashPrefix })}
                            >
                              <RefreshCw
                                size={ICON_SIZE['2xs']}
                                style={
                                  isRefreshing({ providerId: r.providerId, keyHashPrefix: r.keyHashPrefix })
                                    ? { animation: 'ocr-spin 0.8s linear infinite' }
                                    : undefined
                                }
                              />
                            </button>
                            {headValue}
                          </span>
                        </div>
                        {pct !== null && (
                          // The meter itself: full row width, so every bar shares
                          // the same track and the fill reads as remaining quota.
                          <div
                            style={{
                              marginTop: '6px',
                              height: '6px',
                              borderRadius: '3px',
                              background: 'var(--chip-bg)',
                              overflow: 'hidden',
                            }}
                          >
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
                        {(subLabel || resetText) && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '10px', marginTop: '4px', minWidth: 0 }}>
                            <span
                              style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}
                              title={subLabel || undefined}
                            >
                              {subLabel}
                            </span>
                            {resetText && <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap', flexShrink: 0 }}>{resetText}</span>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
