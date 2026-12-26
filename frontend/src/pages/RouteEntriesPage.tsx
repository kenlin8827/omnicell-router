import React, { useState, useEffect, useCallback } from 'react';
import { Waypoints as RouteIcon, RefreshCw, Search, Trash2, Copy, X, Eraser } from 'lucide-react';
import { api, type CriteriaProfile, type RouteEntryRow, type WorkProfile } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Combobox } from '../components/Combobox';
import { Pagination } from '../components/Pagination';

import { FONT_MONO } from '../lib/fonts';
import { copyToClipboard } from '../lib/clipboard';
import { EFFORT_LADDER } from '../lib/effort';
import { ICON_SIZE } from '../lib/icon-size';
/**
 * Route-entry experience table (ADR-0011) — every prompt the gateway has
 * learned to route. A learned row belongs to the criteria variant that earned
 * it (ADR-0001 §4a): it is served only while a request resolves to that
 * variant, so switching the work mode stops serving judgments made under
 * another ladder. Human edits land as immutable `human` rows (confidence 1.0,
 * immune to automatic rewrite, applicable to EVERY variant); delete removes
 * the row. The tier/effort editors commit on change; snippets (when captured)
 * are the human-readable aid next to the 16-hex prompt hash.
 */

const TIERS = ['lite', 'plus', 'pro', 'ultra'];
const EFFORTS = EFFORT_LADDER;
type SortKey = 'updatedAt' | 'hitCount' | 'sessionCount';

// Per-page options for the experience table (the server hard-caps limit at 500).
const PAGE_SIZES = [10, 20, 50, 100, 200];

const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-sm)' };

const SOURCE_COLORS: Record<string, string> = {
  human: 'var(--accent-emerald)',
  judge_confident: 'var(--accent)',
};

export const RouteEntriesPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [rows, setRows] = useState<RouteEntryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [gate, setGate] = useState<{ enabled?: boolean; snippetEnabled?: boolean } | null>(null);
  /** The CONFIGURED `routing.auto.workProfile` — each request resolves its
   *  criteria variant from it (auto resolves per request), so this is context
   *  for the rows, not a label on them. */
  const [workProfile, setWorkProfile] = useState<WorkProfile | null>(null);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortKey>('updatedAt');
  const [page, setPage] = useState(1); // 1-based (shared Pagination contract)
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (opts?: { q?: string; sort?: SortKey; page?: number; pageSize?: number }) => {
    const search = opts?.q ?? q;
    const sortBy = opts?.sort ?? sort;
    const p = opts?.page ?? page;
    const size = opts?.pageSize ?? pageSize;
    setLoading(true);
    try {
      const res = await api.getRouteEntries({
        limit: size,
        offset: (p - 1) * size,
        q: search || undefined,
        sort: sortBy,
      });
      setRows(res.rows);
      setTotal(res.total);
      setGate(res.gate);
      setWorkProfile(res.workProfile ?? null);
    } catch (err: any) {
      toast.error(t('routeEntries.loadFailed') + ' ' + err.message);
    } finally {
      setLoading(false);
    }
  }, [q, sort, page, pageSize, t, toast]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTier = async (row: RouteEntryRow, tier: string) => {
    try {
      await api.updateRouteEntry(row.promptHash, { tier, effort: row.effort ?? null }, row.criteriaProfile);
      toast.success(t('routeEntries.savedOk'));
      load();
    } catch (err: any) {
      toast.error(t('routeEntries.saveFailed') + ' ' + err.message);
    }
  };

  const handleEffort = async (row: RouteEntryRow, effort: string | null) => {
    try {
      await api.updateRouteEntry(row.promptHash, { tier: row.tier, effort }, row.criteriaProfile);
      toast.success(t('routeEntries.savedOk'));
      load();
    } catch (err: any) {
      toast.error(t('routeEntries.saveFailed') + ' ' + err.message);
    }
  };

  const handleDelete = async (row: RouteEntryRow) => {
    try {
      await api.deleteRouteEntry(row.promptHash, row.criteriaProfile);
      toast.success(t('routeEntries.deleteOk'));
      // Optimistic removal: a learned row is scoped to (promptHash, criteriaProfile)
      // while a human row clears every variant for that prompt.
      setRows((prev) => {
        const matchesDeleted = (x: RouteEntryRow) =>
          row.criteriaProfile !== undefined
            ? x.promptHash === row.promptHash && x.criteriaProfile === row.criteriaProfile
            : x.promptHash === row.promptHash;
        const next = prev.filter((x) => !matchesDeleted(x));
        const removed = prev.length - next.length;
        setTotal((n) => Math.max(0, n - Math.max(1, removed)));
        return next;
      });
    } catch (err: any) {
      toast.error(t('routeEntries.deleteFailed') + ' ' + err.message);
    }
  };

  // Copy the stored snippet (first 200 chars of the prompt — the row's whole
  // human-readable content; the hash above is selectable as-is). Disabled
  // when the row has no snippet (snippet capture off at write time).
  const handleCopyPrompt = async (row: RouteEntryRow) => {
    if (!row.snippet) return;
    const ok = await copyToClipboard(row.snippet);
    if (ok) toast.success(t('routeEntries.copyPromptOk'));
    else toast.error(t('routeEntries.copyPromptFailed'));
  };

  // Editor option labels: the wire identifier stays the anchor (it is the
  // stored fact — route-entry rows, model ids like lite, and the
  // X-OCR-Thinking-* headers all speak it verbatim); the localized gloss is
  // appended when the locale has one (zh), and dropped when it doesn't (en).
  const tierOptionLabel = (v: string): string => {
    const gloss =
      v === 'lite'
        ? t('routeEntries.glossTierLite')
        : v === 'plus'
          ? t('routeEntries.glossTierPlus')
          : v === 'pro'
            ? t('routeEntries.glossTierPro')
            : v === 'ultra'
              ? t('routeEntries.glossTierUltra')
              : '';
    return gloss ? `${v} · ${gloss}` : v;
  };
  const effortOptionLabel = (v: string): string => {
    const gloss =
      v === 'none'
        ? t('routeEntries.glossEffortNone')
        : v === 'minimal'
          ? t('routeEntries.glossEffortMinimal')
          : v === 'low'
            ? t('routeEntries.glossEffortLow')
            : v === 'medium'
              ? t('routeEntries.glossEffortMedium')
              : v === 'high'
                ? t('routeEntries.glossEffortHigh')
                : v === 'xhigh'
                  ? t('routeEntries.glossEffortXhigh')
                  : v === 'max'
                    ? t('routeEntries.glossEffortMax')
                    : '';
    return gloss ? `${v} · ${gloss}` : v;
  };
  // Two vocabularies, two facts, on purpose: the CONFIGURED profile (what this
  // install resolves NEW prompts with — `auto` is not a variant) and the
  // RESOLVED variant a row was LEARNED under (never `auto`).
  const workProfileLabel: Record<WorkProfile, string> = {
    auto: t('auto.workProfileAuto'),
    coding: t('auto.workProfileCoding'),
    general: t('auto.workProfileGeneral'),
  };
  const criteriaProfileLabel: Record<CriteriaProfile, string> = {
    balanced: t('decision.criteriaProfileBalanced'),
    coding: t('decision.criteriaProfileCoding'),
    general: t('decision.criteriaProfileGeneral'),
  };
  const handleClearAll = async () => {
    const ok = await confirmDialog({
      title: t('routeEntries.clearConfirmTitle'),
      description: t('routeEntries.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('routeEntries.clearAll'),
    });
    if (!ok) return;
    try {
      await api.clearRouteEntries();
      toast.success(t('routeEntries.clearDone'));
      setRows([]);
      setTotal(0);
      setPage(1);
    } catch (err: any) {
      toast.error(t('routeEntries.clearFailed') + ' ' + (err?.message || err));
    }
  };

  const tierOptions = TIERS.map((v) => ({ value: v, label: tierOptionLabel(v) }));
  const effortOptions = EFFORTS.map((v) => ({ value: v, label: effortOptionLabel(v) }));

  const thStyle: React.CSSProperties = {
    textAlign: 'left', fontSize: 'var(--text-xs)', textTransform: 'uppercase', letterSpacing: 'var(--tracking-label)',
    color: 'var(--text-dim)', padding: '8px 10px', borderBottom: '1px solid var(--divider)',
    whiteSpace: 'normal', overflowWrap: 'break-word',
  };
  const tdStyle: React.CSSProperties = { padding: '8px 10px', borderBottom: '1px solid var(--divider)', verticalAlign: 'middle', fontSize: 'var(--text-sm)' };

  const sortTh = (labelKey: string, key: SortKey) => (
    <th
      style={{ ...thStyle, cursor: 'pointer', userSelect: 'none' }}
      onClick={() => { setSort(key); setPage(1); load({ sort: key, page: 1 }); }}
      aria-sort={sort === key ? 'descending' : 'none'}
      title={t('routeEntries.sortBy')}
    >
      {t(`routeEntries.${labelKey}`)}{sort === key ? ' ▾' : ''}
    </th>
  );

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="card-header">
        <div className="card-title">
          <RouteIcon size={ICON_SIZE['lg']} color="var(--accent)" />
          <span>{t('routeEntries.pageTitle')}</span>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: 1, justifyContent: 'flex-end' }}>
          <div style={{ position: 'relative' }}>
            <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
            <input
              className="input"
              placeholder={t('routeEntries.searchPlaceholder')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { setPage(1); load({ q, page: 1 }); } }}
              style={{ paddingLeft: 26, paddingRight: 26, width: 340 }}
            />
            {q && (
              <span
                role="button"
                aria-label={t('routeEntries.clearSearch')}
                title={t('routeEntries.clearSearch')}
                onClick={() => { setQ(''); setPage(1); load({ q: '', page: 1 }); }}
                className="input-clear"
              >
                <X size={ICON_SIZE['xs']} strokeWidth={2.5} />
              </span>
            )}
          </div>
          <button className="btn" onClick={() => load()} disabled={loading}>
            <RefreshCw size={ICON_SIZE['sm']} style={loading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} /> {t('routeEntries.refresh')}
          </button>
          <button className="btn" onClick={handleClearAll} disabled={total === 0} title={t('routeEntries.clearConfirmTitle')}>
            <Eraser size={ICON_SIZE['sm']} /> {t('routeEntries.clearAll')}
          </button>
        </div>
      </div>
      <p style={{ fontSize: 'var(--text-md)', color: 'var(--text-muted)', lineHeight: 'var(--leading-normal)', margin: '0 0 12px 0' }}>
        {t('routeEntries.pageSubtitle')}
      </p>

      {gate && gate.enabled === false && (
        <div style={{ background: 'var(--bg-elev)', border: '1px solid var(--divider)', borderRadius: 8, padding: '10px 14px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: 12 }}>
          {t('routeEntries.gateDisabled')}
        </div>
      )}
      {gate && gate.enabled !== false && (
        <div style={{ background: 'var(--bg-elev)', border: '1px solid var(--divider)', borderRadius: 8, padding: '10px 14px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: 12 }}>
          {t('routeEntries.directiveNote')}
        </div>
      )}
      {workProfile && (
        <div style={{ background: 'var(--bg-elev)', border: '1px solid var(--divider)', borderRadius: 8, padding: '10px 14px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: 12 }}>
          {t('routeEntries.workProfileNote', { profile: workProfileLabel[workProfile] })}
        </div>
      )}

      {/* Full-height column: this wrapper is the only scroll region — the
          pager below stays pinned to the bottom of the page (Sessions
          pattern: flex:1 + minHeight:0 bound the scroll area). */}
      <div style={{ overflow: 'auto', flex: 1, minHeight: 0, scrollbarGutter: 'stable' }}>
        {rows.length === 0 ? (
          // Empty state: centered in the full-height card — no header shell
          // for a zero-row table; loading shares the same slot.
          <div style={{ height: '100%', minHeight: 180, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center', color: 'var(--text-dim)', maxWidth: 560 }}>
              <RouteIcon size={ICON_SIZE['3xl']} style={{ opacity: 0.55 }} />
              <div style={{ fontSize: 'var(--text-md)', lineHeight: 'var(--leading-relaxed)'}}>
                {loading ? t('routeEntries.loading') : t('routeEntries.empty')}
              </div>
            </div>
          </div>
        ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 900 }}>
          <thead>
            <tr>
              <th style={thStyle}>{t('routeEntries.colPrompt')}</th>
              <th style={thStyle}>{t('routeEntries.colTier')}</th>
              <th style={thStyle}>{t('routeEntries.colEffort')}</th>
              <th style={thStyle}>{t('routeEntries.colSource')}</th>
              {sortTh('colHits', 'hitCount')}
              {sortTh('colSessions', 'sessionCount')}
              {sortTh('colUpdated', 'updatedAt')}
              <th style={thStyle}></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.promptHash}#${row.criteriaProfile ?? 'human'}`}>
                <td style={{ ...tdStyle, maxWidth: 420 }}>
                  <div style={{ ...MONO, color: 'var(--text-dim)', marginBottom: 2 }}>{row.promptHash}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={row.snippet ?? undefined}>
                      {row.snippet ?? <span style={{ color: 'var(--text-dim)' }}>{t('routeEntries.noSnippet')}</span>}
                    </div>
                    <button
                      className="btn btn-xs btn-icon"
                      onClick={() => handleCopyPrompt(row)}
                      disabled={!row.snippet}
                      title={t('routeEntries.copyPrompt')}
                      style={{ flexShrink: 0, color: 'var(--text-dim)' }}
                    >
                      <Copy size={ICON_SIZE['xs']} />
                    </button>
                  </div>
                </td>
                <td style={tdStyle}>
                  <Combobox
                    value={row.tier}
                    onChange={(v) => handleTier(row, v)}
                    options={tierOptions}
                    style={{ width: 124, padding: '4px 8px', fontSize: 'var(--text-sm)' }}
                  />
                </td>
                <td style={tdStyle}>
                  <Combobox
                    value={row.effort ?? ''}
                    onChange={(v) => handleEffort(row, v || null)}
                    options={effortOptions}
                    clearable
                    placeholder={t('routeEntries.effortDefault')}
                    style={{ width: 124, padding: '4px 8px', fontSize: 'var(--text-sm)' }}
                  />
                </td>
                <td style={tdStyle}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                    <span style={{
                      fontSize: 'var(--text-xs)', padding: '2px 8px', borderRadius: 999,
                      color: SOURCE_COLORS[row.source] ?? 'var(--text-dim)',
                      border: `1px solid ${SOURCE_COLORS[row.source] ?? 'var(--divider)'}`,
                      whiteSpace: 'nowrap',
                    }}>
                      {t(`routeEntries.source_${row.source}`)}
                    </span>
                    <span style={{ ...MONO, color: 'var(--text-dim)' }}>{Math.round((row.confidence ?? 0) * 100)}%</span>
                  </div>
                  <div
                    style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginTop: 3, whiteSpace: 'nowrap' }}
                    title={t('routeEntries.criteriaScopeHint')}
                  >
                    {row.criteriaProfile
                      ? t('routeEntries.criteriaScopedTo', { variant: criteriaProfileLabel[row.criteriaProfile] })
                      : row.source === 'human'
                        ? t('routeEntries.criteriaHumanScope')
                        : null}
                  </div>
                </td>
                <td style={{ ...tdStyle, ...MONO }}>{row.hitCount}</td>
                <td style={{ ...tdStyle, ...MONO }}>{row.sessionCount}</td>
                <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}>
                  {new Date(row.updatedAt).toLocaleString()}
                </td>
                <td style={tdStyle}>
                  <button className="btn btn-sm btn-icon" onClick={() => handleDelete(row)} title={t('routeEntries.delete')}>
                    <Trash2 size={ICON_SIZE['sm']} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </div>
      <div style={{ padding: '0 14px' }}>
        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          onChange={(p) => { setPage(p); load({ page: p }); }}
          disabled={loading}
          showSummary
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={(s) => { setPageSize(s); setPage(1); load({ pageSize: s, page: 1 }); }}
        />
      </div>
    </div>
  );
};
