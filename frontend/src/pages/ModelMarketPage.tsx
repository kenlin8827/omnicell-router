import { progressPercent } from '../lib/progress';
/**
 * Model Marketplace — one card layout for every view (curated picks, the
 * HuggingFace search, each engine's own table): the `ModelCard` anatomy of
 * chevron · logo · model · tags · badges · byline · count, expanding in place
 * into that view's body. The Hub views open a `RepoVersions` quant ladder
 * (speed estimate, one download per size, the drafter / projector dialog);
 * the engine catalog opens its own size rows. Every row cross-checks the
 * downloaded-file registry, so a file that is already installed offers a
 * re-download (same button width, no extra status tag) on every tab; the
 * registry itself — rename, disable, delete, import — stays on the separate
 * Installed Models page.
 *
 * The speed readout is an estimate, not a benchmark: bytes-touched-per-token
 * (full file, or the MoE active fraction when the repo name carries `NxB-AyB`)
 * over an assumed memory bandwidth (VRAM 250 GB/s, split 110, RAM 50) — enough
 * to rank "smooth / runnable / struggling", labelled as an estimate.
 * Engine catalogs do not reuse that footprint: they use the engine's declared
 * `estTokPerSec` or its own `ramGb` plan, and show "—" when it declares neither.
 *
 * Downloads stream with live NDJSON progress (transfer key `model:<repo>/<filename>`);
 * a cancelled transfer keeps its staged bytes and the next click resumes.
 * The market reads the Hub through the gateway (`HF_ENDPOINT` picks a mirror —
 * hf-mirror.com where the hub is not directly reachable), and its egress is the
 * operator's choice: `direct` or the outbound proxy (`local-settings.json`
 * `egress`), switchable here and on the engines and local-settings pages —
 * one stored setting, three painted switches (`useLocalModelEgress`). The two
 * compose — the mirror picks the host, the egress picks how the connection
 * leaves the machine.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronRight, HardDriveDownload, Loader2, RefreshCw, RotateCw, Sparkles } from 'lucide-react';
import { type LocalEgress } from '../lib/api';
import { canPauseTransfer, canRestartTransfer, cancelTransfer, hasTransferDescriptor, pauseTransfer, restartTransfer, resumeTransfer } from '../lib/transferStore';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { SegGroup } from '../components/SegGroup';
import { EngineLogo } from '../components/EngineLogo';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { useLocalModelEgress } from '../lib/useLocalModelEgress';
import { useLocalModelMirror } from '../lib/useLocalModelMirror';
import { HF_MIRROR_PRESETS } from '../lib/hf-mirrors';
import { SPIN, TAB_FROM_SEGMENT, TAB_SEGMENT, catalogMemory, fmtBytes, fmtSize, fmtSpeed, normalizeHfSearchKey, type TabId } from './model-market/shared';
import { useMarketCore } from './model-market/useMarketCore';
import { CatalogTab } from './model-market/CatalogTab';
import { RecommendedTab } from './model-market/RecommendedTab';
import { SearchTab } from './model-market/SearchTab';
import { ICON_SIZE } from '../lib/icon-size';

/** Repo id guard for the `?repo=` deep link, mirroring the backend's: the id is
 *  only ever rendered as a card and sent to the tree read, never spliced into a
 *  URL path — an id outside `owner/name` is not a model, so it is ignored. */
const REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\/[A-Za-z0-9][A-Za-z0-9._-]{0,94}$/;

/** Host shown on a mirror row/trigger (`url` is stored normalized). */
const hostOf = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/+$/, '');

export const ModelMarketPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();

  // The tab is a ROUTE, not view state: `/model-market/recommended|catalog|
  // huggingface` each keep their own bookmark, Back entry and deep link. The
  // whole page (egress switch, transfer strip, caches) stays mounted across a
  // tab change because it is the same element — there is no second layout to
  // lose state to. The HF results expand in place, so no browsing context
  // needs to outlive the tab either.
  // The per-engine route (`catalog/<engine>`) carries NO `tab` segment — the
  // engine id IS the tab. Its presence decides the view before the segment
  // map is consulted.

  const { tab: tabParam, engine: engineParam } = useParams();
  /** `?repo=` is the installed page's "locate this model" link: it names ONE
   *  repo so the HuggingFace tab opens that repo's version ladder instead of
   *  the Hub's landing results. The mount read below searches it. */
  const [searchParams] = useSearchParams();
  const repoParam = searchParams.get('repo');
  const focusRepo = repoParam && REPO_ID_RE.test(repoParam) ? repoParam : null;
  const tab: TabId = engineParam
    ? 'catalog'
    : (tabParam && TAB_FROM_SEGMENT.get(tabParam)) || 'recommended';
  const navigate = useNavigate();

  /** The market's egress (ADR-0022 / ADR-0044), shared with the engines and
   *  settings pages: `direct` or the operator's outbound proxy. The backend
   *  owns the setting; this copy is painted from `/settings` on mount and from
   *  the PUT's answer. */
  const egressState = useLocalModelEgress();
  const mirrorState = useLocalModelMirror();
  const core = useMarketCore(egressState, mirrorState, tab, engineParam, focusRepo);
  const {
    market,
    marketQuery,
    lastSearchQuery,
    detect,
    transfers,
    egressAtRead,
    setEgressAtRead,
    mirrorAtRead,
    setMirrorAtRead,
    catalogEngines,
    catalogError,
    enginesAnswered,
    catalogEngine,
    restoreCatalog,
    resolveCatalogEngines,
    runDetect,
    runSearch,
    ensureRepoFiles,
    setMarketQuery,
    loadCatalog,
    refreshTab,
    refreshing,
  } = core;
  const { egress, known: egressKnown, busy: egressBusy, proxyConfigured } = egressState;
  const {
    endpoint: mirrorEndpoint,
    source: mirrorSource,
    presets: mirrorPresets,
    known: mirrorKnown,
    busy: mirrorBusy,
  } = mirrorState;

  /** The downloads-in-flight strip starts expanded; the operator can fold
   *  it away, and a NEWLY started download re-opens it so a fresh task is
   *  never hidden. */
  const [stripOpen, setStripOpen] = useState(true);
  const prevStripCount = useRef(0);
  const stripCount = Object.keys(transfers).filter((transferId) => transferId.startsWith('model:')).length;
  useEffect(() => {
    if (stripCount > prevStripCount.current) setStripOpen(true);
    prevStripCount.current = stripCount;
  }, [stripCount]);

  /**
   * Flip the market's egress. This SAVES and repaints — nothing else.
   *
   * It deliberately does not re-issue the visible reads. Rows already on screen
   * are facts about a repo (which files exist), not about the route they came
   * over, so they stay valid across a switch; re-reading here would blank the
   * curated cards, collapse an open detail view and throw away the operator's
   * scroll position for data that did not change. It would also turn a switch
   * into a burst of failures when the newly picked egress cannot dial.
   *
   * Cached Hub metadata is shared across routes. The refresh button explicitly
   * reads through the selected egress.
   * A failed PUT paints the previous segment back (the hook rolls the egress
   * back): the switch never claims an egress the backend did not accept.
   */
  const changeEgress = async (next: LocalEgress): Promise<void> => {
    const previous = egress;
    try {
      await egressState.change(next);
    } catch (err) {
      toast.error(`${t('localModels.egressSaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toast.success(t('localModels.egressSaved'));
    // Everything on screen was read before this moment, i.e. over the previous
    // egress — that is exactly the "list is stale" state the notice reports.
    setEgressAtRead(previous);
  };

  /**
   * Switch the HuggingFace mirror. Same contract as the egress switch: the
   * pick SAVES and repaints, and the next read uses it; rows already on screen
   * stay (repo files do not depend on which mirror answered) and the stale
   * notice points at the refresh button. A failed PUT rolls back via the hook.
   */
  const changeMirror = async (next: string): Promise<void> => {
    if (!next || next === mirrorEndpoint) return;
    const previous = mirrorEndpoint;
    try {
      await mirrorState.change(next);
    } catch (err) {
      toast.error(`${t('localModels.mirrorSaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toast.success(t('localModels.mirrorSaved'));
    setMirrorAtRead(previous);
  };

  /** Built-in presets, the operator's saved rows, then the effective endpoint
   *  when it is none of those (e.g. set via HF_ENDPOINT) — the trigger must
   *  always name the mirror actually in effect. */
  const mirrorOptions = ((): ComboboxOption[] => {
    const rows: ComboboxOption[] = [];
    const seen = new Set<string>();
    const add = (url: string, meta?: string) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      rows.push({ value: url, label: hostOf(url), meta, tip: url });
    };
    for (const preset of HF_MIRROR_PRESETS) add(preset.url, preset.badgeKey ? t(`localModels.${preset.badgeKey}`) : undefined);
    for (const preset of mirrorPresets) add(preset.url, preset.label);
    if (mirrorEndpoint) {
      const sourceKey = mirrorSource === 'setting' ? 'sourceSetting' : mirrorSource === 'env' ? 'sourceEnv' : 'sourceDefault';
      add(mirrorEndpoint, t(`localModels.${sourceKey}`));
    }
    return rows;
  })();

  useEffect(() => {
    // The engine registry answers in-process; the host probe shells out to
    // vendor CLIs, so reuse the session-cached reading when already present.
    // Tab-specific Hub reads (`recommended` / `search` / `catalog`) fire lazily
    // when their own tab is active, never all at once on mount.
    void (async () => {
      await resolveCatalogEngines();
      if (!catalogMemory?.detect) void runDetect();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Lazy-load the HuggingFace search listing only when the Search tab is
   *  actually opened (or a `?repo=` deep link targets it), avoiding a 24-repo
   *  probe storm while browsing Recommended or an engine Catalog. Switching
   *  tabs keeps the already-fetched answer without clearing or refetching. */
  const searchBootedRef = useRef(false);
  useEffect(() => {
    if (!enginesAnswered) return;
    if (tab !== 'search' && !focusRepo) {
      searchBootedRef.current = false;
      return;
    }
    if (searchBootedRef.current) return;
    searchBootedRef.current = true;
    const targetQuery = focusRepo ?? marketQuery;
    if (market !== null && lastSearchQuery === normalizeHfSearchKey(targetQuery)) {
      void ensureRepoFiles(market.models.slice(0, 8).map((model) => model.id));
      return;
    }
    void runSearch(targetQuery);
  }, [tab, enginesAnswered, focusRepo, marketQuery, market, lastSearchQuery, runSearch, ensureRepoFiles]);

  /** A `?repo=` that changes while this page stays mounted (history Back /
   *  Forward between two deep links): the mount read above captured the first
   *  id, so re-run the search for the new one. SearchTab opens and loads the
   *  card itself; the list query must follow or the card has no row to pin. */
  const appliedFocusRef = useRef(focusRepo);
  useEffect(() => {
    if (appliedFocusRef.current === focusRepo) return;
    appliedFocusRef.current = focusRepo;
    if (!focusRepo) return;
    setMarketQuery(focusRepo);
    void runSearch(focusRepo);
  }, [focusRepo, setMarketQuery, runSearch]);

  // A bare path or an unknown segment lands on a real tab URL, so a bookmark
  // and a reload always name one view. The per-engine route names the tab by
  // its engine id alone, so an absent `tab` there is CORRECT. `replace` keeps
  // Back from bouncing through the redirect.
  useEffect(() => {
    if ((tabParam && !TAB_FROM_SEGMENT.has(tabParam)) || (!tabParam && !engineParam)) {
      navigate(`/model-market/${TAB_SEGMENT.recommended}`, { replace: true });
    }
  }, [tabParam, engineParam, navigate]);

  // A `catalog` URL on a build whose engines publish no table must not strand
  // the operator on a tab this build does not offer.
  useEffect(() => {
    if (tab === 'catalog' && enginesAnswered && catalogEngines.length === 0 && !catalogError) {
      navigate(`/model-market/${TAB_SEGMENT.recommended}`, { replace: true });
    }
  }, [tab, enginesAnswered, catalogEngines.length, catalogError, navigate]);

  // The catalog tab is PER ENGINE: the segment names the engine
  // (`catalog/<engine>`). A bare `catalog` or an id the registry no longer
  // reports normalizes to the first engine's address (`replace`, like the
  // unknown-tab redirect), and the named engine's own table is loaded once
  // per engine — a remembered read swaps in on the first frame and only a
  // registry-noticed change re-reads.
  useEffect(() => {
    if (tab !== 'catalog' || !catalogEngine) return;
    if (engineParam !== catalogEngine.id) {
      navigate(`/model-market/catalog/${catalogEngine.id}`, { replace: true });
      return;
    }
    const table = catalogMemory?.tables[catalogEngine.id];
    if (table && !table.pending && (table.catalog !== null || table.error !== null)) {
      restoreCatalog(catalogEngine.id);
      return;
    }
    // No cached answer (or a previous visit died mid-read): fetch it again.
    void loadCatalog(catalogEngine.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, engineParam, catalogEngine?.id, catalogEngines, navigate]);

  /** ONE catalog tab per engine, each labelled with the engine's own name —
   *  the console adds no product name of its own (ADR-0045 §5). The suffix is
   *  "engine", not "official": this is a table the ENGINE VENDOR declares, not
   *  a gateway endorsement, and "official" also collides with the plugin
   *  market's own "official registry" badge. The segment names the engine
   *  (`catalog/<engine>`), so each table keeps its own bookmark, Back entry and
   *  deep link. */
  const tabs: { id: TabId; label: string; segment: string; icon: React.ReactNode }[] = [
    {
      id: 'recommended',
      label: t('localModels.tabRecommended'),
      segment: TAB_SEGMENT.recommended,
      icon: <Sparkles size={ICON_SIZE['sm']} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--accent-amber)' }} />,
    },
    {
      id: 'search',
      label: t('localModels.tabSearch'),
      segment: TAB_SEGMENT.search,
      icon: (
        <img
          src={`${import.meta.env.BASE_URL}provider-logos/huggingface.svg`}
          width={17}
          height={17}
          alt=""
          aria-hidden="true"
          style={{ flexShrink: 0, display: 'block' }}
        />
      ),
    },
    ...catalogEngines.map((e) => ({
      id: 'catalog' as const,
      label: t('localModels.tabEngine', { engine: e.name }),
      segment: `catalog/${e.id}`,
      icon: <EngineLogo logo={e.logo} size={16} />,
    })),
  ];

  /** Aggregated downloads-in-flight strip: every in-flight marketplace download pinned in
   *  one place, visible from every tab — a download started in one repo's
   *  rows should not vanish when the operator opens another. Entries
   *  self-clear shortly after they settle. */
  const renderTransferStrip = () => {
    const rows = Object.entries(transfers).filter(([transferId]) => transferId.startsWith('model:'));
    if (rows.length === 0) return null;
    return (
      <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 14px' }}>
        <button
          type="button"
          onClick={() => setStripOpen((v) => !v)}
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-main)', alignSelf: 'flex-start' }}
          aria-expanded={stripOpen}
        >
          {stripOpen ? <ChevronDown size={ICON_SIZE['sm']} style={{ color: 'var(--text-dim)' }} /> : <ChevronRight size={ICON_SIZE['sm']} style={{ color: 'var(--text-dim)' }} />}
          <HardDriveDownload size={ICON_SIZE['sm']} style={{ color: 'var(--text-dim)' }} />
          <span>{t('downloads.title')}</span>
          <span className="badge" style={{ fontSize: 'var(--text-2xs)', background: 'var(--chip-bg)', color: 'var(--text-dim)' }}>
            {rows.filter(([, entry]) => entry.phase === 'active' || entry.phase === 'paused').length}
          </span>
        </button>
        {stripOpen && rows.map(([transferId, entry]) => {
          const paused = entry.phase === 'paused';
          const run = entry.phase === 'active' || entry.phase === 'paused' ? entry.run : undefined;
          const pct = run && run.total > 0 ? (progressPercent(Math.floor((run.downloaded / run.total) * 100)) ?? 0) : 0;
          const name = transferId.slice('model:'.length).split('/').pop() || transferId;
          const speedText = entry.phase === 'active' && run?.speedBps != null ? ` · ${fmtSpeed(run.speedBps)}` : '';
          const stateText = entry.phase === 'ok' ? t('localModels.modelDownloadDone')
            : paused ? t('localModels.modelDownloadPaused')
              : entry.phase === 'cancelled' ? t('localModels.installCancelled')
                : entry.phase === 'error' ? entry.error || t('localModels.modelDownloadFailed')
                  : `${run && run.total > 0 ? t('localModels.installingPct', { pct }) : t('localModels.installing')}${speedText}`;
          return (
            <div key={transferId} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--text-xs)', fontWeight: 'var(--font-medium)'}} title={transferId}>
                  {name}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: paused ? 'var(--accent-amber)' : 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                  {entry.phase === 'active' && <span className="model-transfer-live" aria-hidden="true" />}
                  {run && run.downloaded > 0
                    ? `${paused ? `${t('localModels.modelDownloadPaused')} · ` : ''}${fmtBytes(run.downloaded)}${run.total > 0 ? ` / ${fmtSize(run.total)}` : ''}${speedText}`
                    : stateText}
                </span>
                {entry.phase === 'active' ? (
                  <>
                    {/* A reattached job has no local request plan (the page was
                        reloaded), so it can only be cancelled, not paused. */}
                    {canPauseTransfer(transferId) && (
                      <button className="btn btn-sm" onClick={() => pauseTransfer(transferId)}>{t('localModels.modelDownloadPause')}</button>
                    )}
                    {canRestartTransfer(transferId) && (
                      <button className="btn btn-sm" onClick={() => restartTransfer(transferId)}>{t('localModels.modelDownloadRestart')}</button>
                    )}
                    <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>{t('common.cancel')}</button>
                  </>
                ) : paused ? (
                  <>
                    <button className="btn btn-sm" onClick={() => resumeTransfer(transferId)}>{t('localModels.modelDownloadResume')}</button>
                    {canRestartTransfer(transferId) && (
                      <button className="btn btn-sm" onClick={() => restartTransfer(transferId)}>{t('localModels.modelDownloadRestart')}</button>
                    )}
                    <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>{t('common.cancel')}</button>
                  </>
                ) : (
                  <>
                    <span style={{ fontSize: 'var(--text-xs)', color: entry.phase === 'ok' ? 'var(--accent-emerald)' : entry.phase === 'error' ? 'var(--accent-rose)' : 'var(--text-dim)', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {stateText}
                    </span>
                    {(entry.phase === 'error' || entry.phase === 'cancelled') && hasTransferDescriptor(transferId) && (
                      <button className="btn btn-sm" onClick={() => restartTransfer(transferId)}>{t('localModels.modelDownloadRestart')}</button>
                    )}
                  </>
                )}
              </div>
              {(entry.phase === 'active' || paused) && (
                <div className="model-transfer-track">
                  <div
                    className="model-transfer-fill"
                    style={{ width: `${pct}%`, background: paused ? 'var(--accent-amber)' : 'var(--accent)' }}
                  />
                  {!paused && <div className="model-transfer-shimmer" aria-hidden="true" />}
                </div>
              )}
              {entry.phase === 'error' && entry.error && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', overflowWrap: 'anywhere' }}>{entry.error}</div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    // The page is one height-bound column: the card fills the canvas and its
    // chrome (title, egress switch, transfer strip, tabs) never moves — only
    // the tab body's list scrolls (see TAB_COLUMN / LIST_SCROLL). Wrapping the
    // whole card in a page-level scrollbar made the title and filters ride off
    // the top, and the pane-section margins put that scrollbar outside the card.
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 'var(--text-lg)', fontWeight: 'var(--font-semibold)'}}>{t('localModels.marketTitle')}</span>
            {mirrorKnown ? (
              <Combobox
                variant="ghost"
                hideMetaInTrigger
                value={mirrorEndpoint}
                onChange={(value) => void changeMirror(value)}
                options={mirrorOptions}
                disabled={mirrorBusy}
                style={{ width: 'auto', minWidth: 150 }}
              />
            ) : (
              <Loader2 size={ICON_SIZE['sm']} style={SPIN} aria-label={t('localModels.mirrorLabel')} />
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            {/* The market's egress. `md`: this is a persisted mode switch, not a
                dense in-row filter — the same setting the launcher and the
                settings form paint, so all three keep one size. The saved
                setting is the truth; until that read lands, show a placeholder
                rather than a switch sitting on `direct` — a failed read must
                not look like a saved pick that reverted. */}
            {egressKnown ? (
              <SegGroup
                size="md"
                value={egress}
                onChange={(v) => void changeEgress(v as LocalEgress)}
                options={[
                  { value: 'direct', label: t('localModels.egressDirect'), title: t('localModels.egressDirectHint'), disabled: egressBusy },
                  { value: 'proxy', label: t('localModels.egressProxy'), title: t('localModels.egressProxyHint'), disabled: egressBusy },
                ]}
              />
            ) : (
              <Loader2 size={ICON_SIZE['sm']} style={SPIN} aria-label={t('common.refresh')} />
            )}
            {detect && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <Sparkles size={ICON_SIZE['xs']} style={{ color: 'var(--accent-amber)' }} />
                {detect.report.gpus.length > 0 ? detect.report.gpus[0] : t('localModels.noGpu')}
                {detect.report.vramMb ? ` · VRAM ${detect.report.vramMb >= 1024 ? `${(detect.report.vramMb / 1024).toFixed(1)} GiB` : `${detect.report.vramMb} MB`}` : ''}
              </span>
            )}
          </div>
        </div>

        {egressKnown && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t(egress === 'direct' ? 'localModels.egressDirectHint' : 'localModels.egressProxyHint')}
          </div>
        )}

        {egressKnown && egressAtRead && egressAtRead !== egress && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <RotateCw size={ICON_SIZE['xs']} />
            <span>{t('localModels.egressStaleList', { egress: t(egressAtRead === 'direct' ? 'localModels.egressDirect' : 'localModels.egressProxy') })}</span>
          </div>
        )}

        {mirrorKnown && mirrorAtRead && mirrorAtRead !== mirrorEndpoint && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <RotateCw size={ICON_SIZE['xs']} />
            <span>{t('localModels.mirrorStaleList', { mirror: hostOf(mirrorAtRead) })}</span>
          </div>
        )}

        {egress === 'proxy' && !proxyConfigured && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <AlertTriangle size={ICON_SIZE['xs']} />
            <span>{t('localModels.egressNoEndpoint')}</span>
          </div>
        )}

        {renderTransferStrip()}

        <div style={{ display: 'flex', alignItems: 'center', gap: 18, borderBottom: '1px solid var(--divider)' }}>
          {/* A tab is a padded target, not a run of plain text with a 2px
              seam — the same geometry as the family tab strips, since this
              strip sits alone at the top of the market page and is the
              page's first touch point. */}
          <div style={{ display: 'flex', gap: 4 }}>
            {/* The active tab is named by its SEGMENT, not its id: several
                catalog engines share the `catalog` tab id, one per engine. */}
            {(() => {
              const activeSegment = tab === 'catalog' ? `catalog/${catalogEngine?.id ?? ''}` : TAB_SEGMENT[tab];
              return tabs.map((item) => (
                <Link
                  key={item.segment}
                  to={`/model-market/${item.segment}`}
                  aria-current={activeSegment === item.segment ? 'page' : undefined}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    background: 'transparent',
                    border: 'none',
                    borderBottom: `2px solid ${activeSegment === item.segment ? 'var(--accent)' : 'transparent'}`,
                    padding: '11px 18px',
                    marginBottom: -1,
                    fontSize: 'var(--text-md)',
                    fontWeight: activeSegment === item.segment ? 'var(--font-semibold)' : 'var(--font-regular)',
                    color: activeSegment === item.segment ? 'var(--text-main)' : 'var(--text-dim)',
                    cursor: 'pointer',
                    textDecoration: 'none',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {item.icon}
                  {item.label}
                </Link>
              ));
            })()}
            {/* The catalog view is active but the registry has not answered yet
                (no remembered list to paint): show the engine tab's slot as a
                placeholder now — the tab must not pop into the strip later. */}
            {tab === 'catalog' && !enginesAnswered && catalogEngines.length === 0 && (
              <span
                aria-hidden="true"
                className="ocr-skeleton-row"
                style={{ alignSelf: 'center', width: 96, height: 18, margin: 0, borderRadius: 4 }}
              />
            )}
</div>

          {/* One control for all three tabs: its action is the ACTIVE tab's read
              (`refreshTab`), so the tabs stay a plain row of labels. The Search
              tab's own button still searches; this re-reads what is shown. */}
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginLeft: 'auto', marginBottom: 6, flexShrink: 0 }}
            onClick={() => void refreshTab()}
            disabled={refreshing}
            title={t('common.refresh')}
            aria-label={t('common.refresh')}
          >
            <RefreshCw size={ICON_SIZE['sm']} style={refreshing ? SPIN : undefined} />
          </button>
        </div>

        {tab === 'recommended' && <RecommendedTab core={core} />}
        {tab === 'catalog' && <CatalogTab core={core} />}
        {tab === 'search' && <SearchTab core={core} />}
      </div>
    </div>
  );
};
