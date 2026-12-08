/**
 * HuggingFace search tab: the query surface, result rows and the per-repo
 * detail view (version rows, folder anchors, scrollspy wiring). State and
 * callbacks come from `useMarketCore` via the shell.
 */
import React, { useCallback } from 'react';
import { ArrowLeft, ExternalLink, Loader2, Search } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { SearchInput } from '../../components/SearchInput';
import { InfoTip } from '../../components/InfoTip';
import { Chip } from '../../components/Chip';
import { hfModelCats } from '../../lib/hf-model-cats';
import {
  ACTION_BTN_STYLE,
  CAT_KEY,
  CAT_PILLS,
  CAT_TAG,
  HF_HOT_KEYWORDS,
  LIST_SCROLL,
  SPIN,
  TAB_COLUMN,
  CatTag,
  StrataCompatBadge,
  fmtSize,
  versionOrder,
} from './shared';
import type { LocalHfFileEntry, LocalHfModelSummary } from '../../lib/api';
import type { MarketCore } from './useMarketCore';

export const SearchTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t } = useI18n();
  const {
    detailRepo,
    market,
    repoFiles,
    searchCat,
    setSearchCat,
    strataOnly,
    setStrataOnly,
    marketQuery,
    setMarketQuery,
    marketLoading,
    runSearch,
    fileFilter,
    setFileFilter,
    activeAnchor,
    setActiveAnchor,
    spySuppressUntil,
    listScrollRef,
    setDetailRepo,
    loadRepoFiles,
    renderSpeedCell,
    renderDownloadCell,
  } = core;

  /** Open the repo detail view (`localModels.viewVersions`); entering lazy-loads the tree once. */
  const openRepo = useCallback((repo: string) => {
    setDetailRepo(repo);
    setFileFilter('');
    setActiveAnchor(null);
    void loadRepoFiles(repo);
  }, [loadRepoFiles]);

  /** One lean search-result row: repo name + capability tags | downloads/likes | `localModels.viewVersions`. */
  const renderSearchRow = (model: LocalHfModelSummary) => (
    <div key={model.id} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '13px 4px', borderBottom: '1px solid var(--divider)' }}>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span
          title={model.id}
          style={{ minWidth: 0, flex: '0 1 auto', fontSize: 'var(--text-sm)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {model.id}
        </span>
        {model.gated && (
          <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>
        )}
        <StrataCompatBadge tier={repoFiles[model.id]?.strata?.tier ?? null} />
        {hfModelCats(model).map((k) => (
          <CatTag key={k} fg={CAT_TAG[k]} label={t(`localModels.${CAT_KEY[k]}`)} />
        ))}
      </div>
      <span style={{ flexShrink: 0, width: 240, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
        {t('localModels.downloadsLabel')} {model.downloads.toLocaleString('en-US')} · {t('localModels.likesLabel')} {model.likes.toLocaleString('en-US')}
      </span>
      <button className="btn btn-sm" style={{ flexShrink: 0, ...ACTION_BTN_STYLE }} onClick={() => openRepo(model.id)}>
        {t('localModels.viewVersions')}
      </button>
    </div>
  );

  /** One version row in the detail view: quant title over filename | size |
   *  speed estimate | download — the reference product's detail anatomy. */
  const renderVersionRow = (repo: string, file: LocalHfFileEntry, last: boolean) => (
    <div key={file.path} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '13px 0', borderBottom: last ? 'none' : '1px solid var(--divider)' }}>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-main)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {file.quant ?? t('localModels.quantOther')}
          {file.shardCount != null && file.shardCount > 1 && (
            <span className="badge" style={{ fontSize: 'var(--text-2xs)', marginLeft: 8 }}>
              {t('localModels.shardBadge', { n: file.shardCount })}
            </span>
          )}
        </span>
        <span title={file.path} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {file.path.slice(file.path.lastIndexOf('/') + 1)}
        </span>
      </div>
      <span style={{ flexShrink: 0, width: 90, fontSize: 'var(--text-sm)', color: 'var(--text-main)', fontVariantNumeric: 'tabular-nums' }}>
        {fmtSize(file.size)}
      </span>
      {renderSpeedCell(repo, file)}
      {renderDownloadCell(repo, file)}
    </div>
  );

  const renderRepoDetail = (repo: string) => {
    const state = repoFiles[repo];
    const files = state?.files;
    const summary = market?.models.find((m) => m.id === repo);
    const sorted = files ? [...files].sort(versionOrder) : [];
    // Version filter: match against the whole path (covers quant tags and,
    // in multi-model collections, the per-model folder names).
    const needle = fileFilter.trim().toLowerCase();
    const matched = needle ? sorted.filter((f) => f.path.toLowerCase().includes(needle)) : sorted;
    // Multi-model collections (files spread across top-level folders, e.g.
    // audio.cpp-gguf's per-model dirs) group by folder so the repeated quant
    // labels stop reading as noise; single-model repos stay one flat list.
    const grouped = matched.some((f) => f.path.includes('/'));
    const groups = new Map<string, LocalHfFileEntry[]>();
    for (const file of matched) {
      const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
      const bucket = groups.get(dir);
      if (bucket) bucket.push(file);
      else groups.set(dir, [file]);
    }
    return (
      <div style={TAB_COLUMN}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flexWrap: 'wrap' }}>
          <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => { setDetailRepo(null); setFileFilter(''); }}>
            <ArrowLeft size={13} />
            <span>{t('localModels.detailBack')}</span>
          </button>
          <span
            title={repo}
            style={{ fontSize: 'var(--text-base)', fontWeight: 700, fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {repo}
          </span>
          <a
            href={`${market?.endpoint ?? 'https://huggingface.co'}/${repo}`}
            target="_blank"
            rel="noreferrer"
            title={repo}
            style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--text-dim)', flexShrink: 0 }}
          >
            <ExternalLink size={14} />
          </a>
          <StrataCompatBadge tier={repoFiles[repo]?.strata?.tier ?? null} />
          {summary?.gated && <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>}
          {summary && hfModelCats(summary).map((k) => (
            <CatTag key={k} fg={CAT_TAG[k]} label={t(`localModels.${CAT_KEY[k]}`)} />
          ))}
        </div>
        {summary && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
            {t('localModels.downloadsLabel')} {summary.downloads.toLocaleString('en-US')} · {t('localModels.likesLabel')} {summary.likes.toLocaleString('en-US')}
          </div>
        )}
        {sorted.length > 0 && (
          <SearchInput
            value={fileFilter}
            onChange={(v) => { setFileFilter(v); setActiveAnchor(null); }}
            placeholder={t('localModels.filterVersions')}
            style={{ flex: '0 0 auto' }}
          />
        )}
        {sorted.length > 0 && matched.length === 0 && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNoMatch')}</div>
        )}
        {state?.error && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <span>{t('localModels.loadFailed')}</span>
            <InfoTip text={state.error} variant="warning" />
          </div>
        )}
        {!files && !state?.error && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={12} style={SPIN} />
            <span>{t('localModels.filesLoading')}</span>
          </div>
        )}
        {files && files.length === 0 && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNone')}</div>
        )}
        {/* Quick anchors: one chip per folder group, so a repo whose tree
            spans many model folders is jumped into without scrolling the whole
            list looking for the header. Sits in the fixed header column (the
            same plane as the filter input), never scrolls with the list. The
            pressed chip is the SCROLLSPY's (the group in view), not a click
            latch: scrolling updates it live. */}
        {grouped && groups.size > 4 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flex: '0 0 auto' }}>
            {[...groups.keys()].map((dir, i) => (
              <button
                key={dir || '_root'}
                className="chip"
                aria-pressed={activeAnchor === i}
                onClick={() => {
                  spySuppressUntil.current = performance.now() + 1000;
                  setActiveAnchor(i);
                  document.getElementById(`hf-group-${i}`)?.scrollIntoView({ block: 'start' });
                }}
                title={dir || repo}
              >
                {dir || repo}
              </button>
            ))}
          </div>
        )}
        <div style={LIST_SCROLL} ref={listScrollRef}>
          {matched.length > 0 && !grouped && (
            <div className="sub-card" style={{ padding: '4px 16px' }}>
              {matched.map((file, i) => renderVersionRow(repo, file, i === matched.length - 1))}
            </div>
          )}
          {matched.length > 0 && grouped && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {[...groups.entries()].map(([dir, entries], i) => (
                <div key={dir || '_root'} id={`hf-group-${i}`} data-hf-group={i} style={{ display: 'flex', flexDirection: 'column', gap: 6, scrollMarginTop: 8 }}>
                  {dir && (
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700 }}>{dir}</span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{entries.length}</span>
                    </div>
                  )}
                  {/* Group members read small→large: within one folder the
                      size ladder IS the fidelity ladder, so quants ascend
                      instead of jumping around the preferred-quant tier list
                      the flat list uses for its default-first order. */}
                  <div className="sub-card" style={{ padding: '4px 16px' }}>
                    {[...entries].sort((a, b) => a.size - b.size).map((file, j) => renderVersionRow(repo, file, j === entries.length - 1))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSearch = () => {
    if (detailRepo) return renderRepoDetail(detailRepo);
    const results = market?.models ?? [];
    const models = results.filter((model) => searchCat === 'all' || hfModelCats(model).includes(searchCat));
    // Strata filter: ON means "show only repos a badge proves compatible" —
    // the same tiers the row badge renders (a `no` or unknown row is filtered
    // out, since the badge itself renders nothing there).
    const strataOk = (repo: string) => {
      const tier = repoFiles[repo]?.strata?.tier;
      return tier === 'native' || tier === 'inplace' || tier === 'verified' || tier === 'possible';
    };
    const visible = strataOnly ? models.filter((model) => strataOk(model.id)) : models;
    return (
      <div style={TAB_COLUMN}>
        {/* The tag a result row wears is filterable here too, the same pills the
            recommended and catalog tabs carry — otherwise the badge is decoration. */}
        <div className="chip-row" role="group" aria-label={t('localModels.marketHot')}>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', alignSelf: 'center' }}>{t('localModels.marketHot')}</span>
          {HF_HOT_KEYWORDS.map((keyword) => (
            <Chip
              key={keyword}
              label={keyword}
              pressed={marketQuery === keyword}
              onToggle={() => {
                setMarketQuery(keyword);
                if (!marketLoading) void runSearch(keyword);
              }}
            />
          ))}
        </div>
        <div
          style={{ display: 'flex', gap: 10, alignItems: 'center' }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !marketLoading) void runSearch(marketQuery);
          }}
        >
          <SearchInput value={marketQuery} onChange={setMarketQuery} placeholder={t('localModels.marketSearchPlaceholder')} />
          <button
            className="btn btn-primary"
            style={{ height: 36, minWidth: 84, justifyContent: 'center', flexShrink: 0 }}
            onClick={() => void runSearch(marketQuery)}
            disabled={marketLoading}
          >
            {marketLoading ? <Loader2 size={14} style={SPIN} /> : <Search size={14} />}
            <span>{t('localModels.searchAction')}</span>
          </button>
        </div>
        <div className="chip-row" role="group" aria-label={t('localModels.catalogCatLabel')}>
          <Chip
            label={t('localModels.strataOnlyChip')}
            pressed={strataOnly}
            onToggle={() => setStrataOnly((v) => !v)}
            title={t('localModels.strataVerifiedTip')}
          />
          <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />
          {CAT_PILLS.map((key) => (
            <Chip
              key={key}
              label={key === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[key]}`)}
              pressed={searchCat === key}
              onToggle={() => setSearchCat(key)}
            />
          ))}
        </div>
        {marketLoading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '18px 4px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            <Loader2 size={14} style={SPIN} />
            <span>{t('localModels.searching')}</span>
          </div>
        )}
        {market?.message && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{market.message}</div>
        )}
        <div style={LIST_SCROLL}>
          {!marketLoading && visible.length > 0 && (
            <div style={{ borderTop: '1px solid var(--divider)' }}>
              {visible.map(renderSearchRow)}
            </div>
          )}
          {market && visible.length === 0 && !market.message && !marketLoading && (
            // A pill filtered everything out of a NON-empty answer: the query
            // matched, so pointing at the keyword would send the operator in
            // circles. Only a genuinely empty answer blames the search term.
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {results.length > 0
                ? strataOnly
                  ? t('localModels.strataOnlyEmpty')
                  : searchCat !== 'all'
                    ? t('localModels.marketCatEmpty', { cat: t(`localModels.${CAT_KEY[searchCat]}`) })
                    : t('localModels.strataOnlyEmpty')
                : t('localModels.marketEmpty')}
            </div>
          )}
        </div>
      </div>
    );
  };

  return renderSearch();
};
