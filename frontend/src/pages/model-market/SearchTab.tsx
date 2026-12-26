/**
 * HuggingFace search tab: the query surface and the result cards. A result
 * expands IN PLACE (`RepoVersions`) into the quant ladder where every size
 * downloads on its own, with the drafter / projector dialog — no detail
 * page, so the operator never leaves the list. The header anatomy follows
 * the Strata catalog accordion; state and callbacks come from
 * `useMarketCore`.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Flame, History, Loader2, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { SearchInput } from '../../components/SearchInput';
import { Dialog } from '../../components/Dialog';
import { Chip } from '../../components/Chip';
import { Combobox } from '../../components/Combobox';
import { EngineLogo } from '../../components/EngineLogo';
import { ModelFamilyFilter } from '../../components/ModelFamilyFilter';
import { hfModelCats } from '../../lib/hf-model-cats';
import { matchesModelFamily, modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../../lib/model-families';
import {
  CAT_KEY,
  CAT_PILLS,
  HF_HOT_KEYWORDS,
  CatChip,
  LIST_SCROLL,
  modelDisplayName,
  POSITIVE_COMPAT_TIERS,
  repoOwner,
  SPIN,
  SpeedRangeLabel,
  TAB_COLUMN,
  CatTag,
  useCooldownSeconds,
} from './shared';
import { RepoVersions } from './RepoVersions';
import { ModelCard } from './ModelCard';
import type { LocalHfModelSummary } from '../../lib/api';
import type { MarketCore } from './useMarketCore';
import { ICON_SIZE } from '../../lib/icon-size';

/** Recent HuggingFace queries, newest first. Client-local: the history is a
 *  convenience for one browser, not account state, so it never reaches the API. */
const SEARCH_HISTORY_KEY = 'ocr.modelMarket.searchHistory.v1';
const SEARCH_HISTORY_LIMIT = 10;

function readSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function writeSearchHistory(next: string[]): void {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Best-effort: storage may be full or disabled.
  }
}

export const SearchTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t } = useI18n();
  const {
    market,
    focusRepo,
    repoFiles,
    searchCat,
    setSearchCat,
    compatEngines,
    compatEngine,
    setCompatEngine,
    compatTierFor,
    marketQuery,
    setMarketQuery,
    marketLoading,
    marketError,
    marketRateLimitedUntil,
    runSearch,
    loadRepoFiles,
    ensureRepoFiles,
    speedRangeFor,
  } = core;
  const [keywordsOpen, setKeywordsOpen] = useState(false);
  const [history, setHistory] = useState<string[]>(readSearchHistory);
  const rateLimitSeconds = useCooldownSeconds(marketRateLimitedUntil);
  const cooling = marketRateLimitedUntil != null && rateLimitSeconds > 0;
  const errorText = marketError ?? market?.message ?? null;
  /** Single-open accordion over the current answer. */
  const [openModel, setOpenModel] = useState<string | null>(null);
  /** Family axis over the CURRENT answer: options are derived from results. */
  const [familyFilter, setFamilyFilter] = useState('');
  const familyFacts = useMemo(
    () => (market?.models ?? []).map((model) => ({ repo: model.id })),
    [market]
  );
  useEffect(() => {
    if (!market) return;
    if (familyFilter && !familyFacts.some((item) => matchesModelFamily(item, familyFilter))) setFamilyFilter('');
  }, [market, familyFilter, familyFacts]);

  /** Newest first, case-insensitively deduped, capped; the stored spelling follows the latest run. */
  const rememberQuery = useCallback((query: string) => {
    setHistory((prev) => {
      const next = [query, ...prev.filter((item) => item.toLowerCase() !== query.toLowerCase())].slice(0, SEARCH_HISTORY_LIMIT);
      writeSearchHistory(next);
      return next;
    });
  }, []);

  const submitSearch = useCallback((raw: string): boolean => {
    if (marketLoading) return false;
    const query = raw.trim();
    setMarketQuery(query);
    if (query) rememberQuery(query);
    void runSearch(query);
    return true;
  }, [marketLoading, rememberQuery, runSearch, setMarketQuery]);

  const pickKeyword = useCallback((query: string) => {
    if (submitSearch(query)) setKeywordsOpen(false);
  }, [submitSearch]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    try {
      localStorage.removeItem(SEARCH_HISTORY_KEY);
    } catch {
      // Best-effort.
    }
  }, []);

  /** A named compat engine judges EVERY result, so its trees must load; the
   *  search itself only pre-probes the first screen (pooled in the core). */
  const resultKey = (market?.models ?? []).map((model) => model.id).join('|');
  useEffect(() => {
    if (compatEngine && resultKey) void ensureRepoFiles(resultKey.split('|'));
  }, [compatEngine, resultKey, ensureRepoFiles]);

  /** Open one repo in place; entering lazy-loads the tree once. */
  const toggleRepo = useCallback((repo: string) => {
    if (openModel !== repo) void loadRepoFiles(repo);
    setOpenModel(openModel === repo ? null : repo);
  }, [openModel, loadRepoFiles]);

  /** A `?repo=` deep link OPENS the named repo: its ladder is why the operator
   *  left the installed table, so the tree loads and the card expands without a
   *  second click. Keyed on the id alone — re-running when the tree lands would
   *  re-open a card the operator just folded. */
  useEffect(() => {
    if (!focusRepo) return;
    setOpenModel(focusRepo);
    void loadRepoFiles(focusRepo);
  }, [focusRepo, loadRepoFiles]);

  /** The repo's page on the OFFICIAL hub, never the mirror: the icon is an
   *  escape hatch to the source site (license, README, discussions), and a
   *  mirror is a download route, not a different model page. */
  const HUB_URL = 'https://huggingface.co';

  /**
   * One result card: the shared market anatomy (`ModelCard`) over the repo's
   * version ladder (`RepoVersions`). The whole header toggles the body. A deep
   * link may name a repo the Hub index returned no summary for, so the summary
   * is optional: without it the card is built from the id and its tree — the
   * ladder is the fact the operator came for.
   */
  const renderModelCard = (repo: string, summary?: LocalHfModelSummary) => {
    const open = openModel === repo;
    const owner = repoOwner(repo);
    const name = modelDisplayName(repo);
    const files = repoFiles[repo]?.files;
    const speedRange = files ? speedRangeFor(repo, files) : null;
    return (
      <ModelCard
        key={repo}
        repo={repo}
        title={name}
        titleAttr={summary ? `${repo}\n${t('localModels.likesLabel')} ${summary.likes.toLocaleString('en-US')}` : repo}
        open={open}
        onToggle={() => toggleRepo(repo)}
        tags={summary ? hfModelCats(summary).map((key) => (
          <CatTag key={key} cat={key} />
        )) : undefined}
        badges={summary?.gated ? (
          <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>
        ) : undefined}
        byline={owner}
        meta={summary || speedRange ? (
          <>
            {summary && <>{t('localModels.downloadsLabel')} {summary.downloads.toLocaleString('en-US')}</>}
            {summary && speedRange && ' · '}
            {speedRange && (
              <SpeedRangeLabel
                min={speedRange.min}
                max={speedRange.max}
                hint={t('localModels.estSpeedHint')}
              />
            )}
          </>
        ) : null}
        hubUrl={`${HUB_URL}/${repo}`}
      >
        <RepoVersions core={core} repo={repo} />
      </ModelCard>
    );
  };

  const renderSearch = () => {
    const results = market?.models ?? [];
    // A `?repo=` deep link PINS the named repo above the filters and the
    // answer: the operator asked for this repo, not for a search, and the Hub's
    // GGUF index may rank it far down or not list it at all. The pin follows
    // the initial query — a new search makes the answer the answer, and
    // searching the id again pins it again.
    const pinnedRepo = focusRepo && marketQuery.trim().toLowerCase() === focusRepo.toLowerCase() ? focusRepo : null;
    const pinnedId = pinnedRepo?.toLowerCase() ?? null;
    const pinnedSummary = pinnedId ? results.find((model) => model.id.toLowerCase() === pinnedId) : undefined;
    const rest = pinnedId ? results.filter((model) => model.id.toLowerCase() !== pinnedId) : results;
    const models = rest.filter((model) =>
      (searchCat === 'all' || hfModelCats(model).includes(searchCat)) &&
      matchesModelFamily({ repo: model.id }, familyFilter));
    // Engine-compat filter: a NAMED engine keeps only repos ITS OWN evidence
    // proves compatible; unknown or `unsupported` rows are dropped. The empty
    // selection keeps every row. The rows do not repeat the badges — the
    // select above is the one place engine support is chosen.
    const compatOk = (repo: string) => {
      const tier = compatTierFor(repo);
      return tier !== null && POSITIVE_COMPAT_TIERS[tier] === true;
    };
    const visible = compatEngine ? models.filter((model) => compatOk(model.id)) : models;
    const compatName = compatEngines.find((engine) => engine.id === compatEngine)?.name ?? compatEngine;
    return (
      <>
        <div style={TAB_COLUMN}>
        {/* The tag a result row wears is filterable here too, the same pills the
            recommended and catalog tabs carry — otherwise the badge is decoration. */}
        <div
          style={{ display: 'flex', gap: 10, alignItems: 'center' }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.target instanceof HTMLInputElement) submitSearch(marketQuery);
          }}
        >
          <SearchInput value={marketQuery} onChange={setMarketQuery} placeholder={t('localModels.marketSearchPlaceholder')} />
          <button
            type="button"
            className="btn"
            style={{ justifyContent: 'center', flexShrink: 0, whiteSpace: 'nowrap' }}
            onClick={() => setKeywordsOpen(true)}
            title={t('localModels.marketHot')}
          >
            <Flame size={ICON_SIZE['sm']} />
            <span>{t('localModels.marketHot')}</span>
          </button>
          <button
            className="btn btn-primary"
            style={{ minWidth: 84, justifyContent: 'center', flexShrink: 0 }}
            onClick={() => submitSearch(marketQuery)}
            disabled={marketLoading}
          >
            {marketLoading ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Search size={ICON_SIZE['sm']} />}
            <span>{t('localModels.searchAction')}</span>
          </button>
        </div>

        <div className="chip-row" role="group" aria-label={t('localModels.catalogCatLabel')}>
          {CAT_PILLS.map((key) => (
            <CatChip key={key} cat={key} pressed={searchCat === key} onToggle={() => setSearchCat(key)} />
          ))}
          <ModelFamilyFilter
            items={familyFacts}
            value={familyFilter}
            onChange={setFamilyFilter}
            allLabel={t('localModels.familyAll')}
            otherLabel={t('localModels.familyOther')}
            style={{ width: 170 }}
          />
          {compatEngines.length > 0 && (
            // Immediately after the category pills: the engine axis narrows
            // the SAME results, so it reads as the next filter in the row.
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />
              <Combobox
                value={compatEngine}
                onChange={setCompatEngine}
                options={[
                  { value: '', label: t('localModels.compatEngineAll') },
                  ...compatEngines.map((engine) => ({
                    value: engine.id,
                    label: engine.name,
                    icon: <EngineLogo logo={engine.logo} size={16} />,
                  })),
                ]}
                style={{ width: 'auto', minWidth: 132 }}
              />
            </span>
          )}
        </div>
        {marketLoading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '18px 4px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
            <span>{t('localModels.searching')}</span>
          </div>
        )}
        {errorText && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <span title={errorText}>
              {cooling ? t('localModels.rateLimited', { seconds: rateLimitSeconds }) : errorText}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => { void runSearch(marketQuery, { keepStale: true, refresh: true }); }}
              disabled={marketLoading || cooling}
            >
              {marketLoading ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <RefreshCw size={ICON_SIZE['xs']} />}
              <span>{t('localModels.retry')}</span>
            </button>
          </div>
        )}
        {!errorText && market?.stale && market.lastError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <span title={market.lastError}>{t('localModels.marketSearchStale')}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => { void runSearch(marketQuery, { keepStale: true, refresh: true }); }}
              disabled={marketLoading || cooling}
            >
              {marketLoading ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <RefreshCw size={ICON_SIZE['xs']} />}
              <span>{t('localModels.retry')}</span>
            </button>
          </div>
        )}
        <div style={LIST_SCROLL}>
          {(pinnedRepo || (!marketLoading && visible.length > 0)) && (
            <div className="catalog-families">
              {pinnedRepo && renderModelCard(pinnedRepo, pinnedSummary)}
              {!marketLoading && visible.map((model) => renderModelCard(model.id, model))}
            </div>
          )}
          {market && visible.length === 0 && !pinnedRepo && !errorText && !marketLoading && (
            // A pill filtered everything out of a NON-empty answer: the query
            // matched, so pointing at the keyword would send the operator in
            // circles. Only a genuinely empty answer blames the search term.
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {results.length > 0
                ? compatEngine
                  ? t('localModels.compatEngineEmpty', { engine: compatName })
                  : familyFilter
                    ? t('localModels.familyEmpty', {
                      family: familyFilter === UNKNOWN_FAMILY_FILTER
                        ? t('localModels.familyOther')
                        : modelFamilyLabelById(familyFilter),
                    })
                    : searchCat !== 'all'
                      ? t('localModels.marketCatEmpty', { cat: t(`localModels.${CAT_KEY[searchCat]}`) })
                      : t('localModels.marketEmpty')
                : t('localModels.marketEmpty')}
            </div>
          )}
        </div>
      </div>
        {keywordsOpen && (
          <Dialog
            title={t('localModels.marketHot')}
            onClose={() => setKeywordsOpen(false)}
            closeLabel={t('common.close')}
            width={520}
            footerLeft={(
              <button
                type="button"
                className="btn btn-sm"
                onClick={clearHistory}
                disabled={history.length === 0}
              >
                <Trash2 size={ICON_SIZE['xs']} />
                <span>{t('localModels.marketHistoryClear')}</span>
              </button>
            )}
            footerRight={(
              <button type="button" className="btn btn-primary" onClick={() => setKeywordsOpen(false)}>
                {t('common.close')}
              </button>
            )}
          >
            <div className="chip-row" role="group" aria-label={t('localModels.marketHot')}>
              {HF_HOT_KEYWORDS.map((keyword) => (
                <Chip
                  key={keyword}
                  label={keyword}
                  pressed={marketQuery === keyword}
                  onToggle={() => pickKeyword(keyword)}
                />
              ))}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <History size={ICON_SIZE['xs']} />
                <span>{t('localModels.marketHistory')}</span>
              </span>
              {history.length === 0 ? (
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.marketHistoryEmpty')}</span>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {history.map((item) => (
                    <button
                      key={item}
                      type="button"
                      className="btn btn-sm"
                      title={item}
                      onClick={() => pickKeyword(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </Dialog>
        )}
      </>
    );
  };

  return renderSearch();
};
