/** Recommended tab: pinned marketplace picks plus the Hub's current trending
 * GGUF repos, in the SAME card anatomy as every other market view
 * (`ModelCard` + `RepoVersions`), folded by default (single-open accordion).
 * Every expanded quant row carries its own size, shard count, speed and
 * download control. Presentation only — state comes from `useMarketCore`.
 */
import React, { useEffect, useState } from 'react';
import { Flame, Loader2 } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { ModelFamilyFilter } from '../../components/ModelFamilyFilter';
import { SearchInput } from '../../components/SearchInput';
import { Combobox } from '../../components/Combobox';
import { EngineLogo } from '../../components/EngineLogo';
import { matchesModelFamily, modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../../lib/model-families';
import { CAT_KEY, CAT_PILLS, CatChip, CatTag, FitChip, LIST_SCROLL, POSITIVE_COMPAT_TIERS, SPIN, SpeedRangeLabel, TAB_COLUMN, fmtCompact } from './shared';
import { ModelCard } from './ModelCard';
import { RepoVersions } from './RepoVersions';
import type { MarketCore } from './useMarketCore';
import { ICON_SIZE } from '../../lib/icon-size';

/** The repo's page on the OFFICIAL hub — a mirror is a download route, not a
 *  different model page. */
const HUB_URL = 'https://huggingface.co';
/** Probe only what a first screen can show; expand and filter add the rest. */
const FIRST_SCREEN_PROBES = 8;

export const RecommendedTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t, lang } = useI18n();
  const {
    recommended,
    recommendedMeta,
    recommendedLoading,
    recommendedCompatLoading,
    ensureRepoFiles,
    repoFiles,
    compatEngines,
    compatEngine,
    compatTierFor,
    setCompatEngine,
    cat,
    setCat,
    fitOnly,
    setFitOnly,
    vramBudget,
    fitAvailable,
    tabLoading,
    visibleFiles,
    speedRangeFor,
  } = core;
  const [familyFilter, setFamilyFilter] = useState('');
  const [query, setQuery] = useState('');
  /** Single-open accordion over the picks, the same posture as the other two
   *  views: at most one version ladder is on screen at a time, all folded at
   *  mount. Expanding a card loads its tree on demand. */
  const [openModel, setOpenModel] = useState<string | null>(null);

  const descLang: 'zh' | 'en' = lang === 'zh' ? 'zh' : 'en';
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = recommended.filter((c) => {
    if (cat !== 'all' && !c.cats.includes(cat)) return false;
    if (!matchesModelFamily({ name: c.name, repo: c.repo }, familyFilter)) return false;
    if (terms.length === 0) return true;
    const haystack = [c.name, c.repo, c.vendor, c.desc?.zh, c.desc?.en, ...c.cats.map((key) => t(`localModels.${CAT_KEY[key]}`))]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  // A repo whose whole ladder the fit filter hides leaves the list, exactly
  // as the flat row vanished before: a header over an empty body would promise
  // a download this machine cannot run. A named engine also removes repos its
  // own evidence does not prove. While trees are unresolved, the list shows
  // loading; publish the complete filtered result only after they settle.
  const visibleRows = rows.filter((c) => {
    const files = repoFiles[c.repo]?.files;
    if (compatEngine && files) {
      const tier = compatTierFor(c.repo);
      if (tier === null || POSITIVE_COMPAT_TIERS[tier] !== true) return false;
    }
    return !files || visibleFiles(files).length > 0;
  });
  const compatName = compatEngines.find((engine) => engine.id === compatEngine)?.name ?? compatEngine;

  // The first screen probes its own trees; later rows load on expand. While
  // the fit filter is on it judges EVERY row, so resolve the rest instead of
  // leaving unprobed cards in place (which made the pill look inert).
  const fitActive = fitOnly && fitAvailable;
  const fitPending = fitActive
    ? rows.filter((row) => {
      const state = repoFiles[row.repo];
      return !state?.files && state?.loading !== false;
    }).length
    : 0;
  const fitResolving = fitPending > 0;
  const probeKey = fitActive
    ? recommended.map((row) => row.repo).join('|')
    : visibleRows.slice(0, FIRST_SCREEN_PROBES).map((row) => row.repo).join('|');
  useEffect(() => {
    if (probeKey) void ensureRepoFiles(probeKey.split('|'), fitActive ? { concurrency: 6 } : undefined);
  }, [probeKey, ensureRepoFiles, fitActive]);

  const loading = (recommendedLoading && recommended.length === 0) || recommendedCompatLoading;
  const refreshingTrees = tabLoading && !loading;

  const updatedLabel = recommendedMeta?.fetchedAt
    ? new Date(recommendedMeta.fetchedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
    : '';
  const sourceText = recommendedMeta?.source === 'fallback'
    ? t('localModels.marketOfflineSeed')
    : recommendedMeta?.stale && recommendedMeta.lastError
      ? t('localModels.marketTrendingStale')
      : `${t('localModels.marketTrending')}${updatedLabel ? ` · ${t('localModels.marketTrendingUpdated', { time: updatedLabel })}` : ''}`;
  const sourceTone = recommendedMeta?.source === 'fallback' || recommendedMeta?.lastError
    ? 'var(--accent-amber)'
    : 'var(--text-dim)';

  return (
    <div style={TAB_COLUMN}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <SearchInput value={query} onChange={setQuery} placeholder={t('localModels.marketFilterPlaceholder')} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <FitChip label={t('localModels.fitOnly')} pressed={fitActive} disabled={!fitAvailable} onToggle={() => setFitOnly((v) => !v)} title={!fitAvailable ? t('localModels.fitNoProbe') : undefined} />
        <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />
        {CAT_PILLS.map((key) => (
          <CatChip key={key} cat={key} pressed={cat === key} onToggle={() => setCat(key)} />
        ))}
        <ModelFamilyFilter
          items={recommended}
          value={familyFilter}
          onChange={setFamilyFilter}
          allLabel={t('localModels.familyAll')}
          otherLabel={t('localModels.familyOther')}
          style={{ width: 170 }}
        />
        {compatEngines.length > 0 && (
          // The engine axis narrows the SAME picks; the cards do not repeat
          // the evidence as badges — this select is the one place it is read.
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
        {recommendedMeta && (
          <span
            style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: sourceTone, whiteSpace: 'nowrap' }}
            title={recommendedMeta.lastError}
          >
            {sourceText}
          </span>
        )}
      </div>
      {(loading || refreshingTrees || fitActive) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          {(loading || refreshingTrees || fitResolving) && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
          <span>
            {loading || refreshingTrees
              ? t('localModels.filesLoading')
              : fitResolving
                ? t('localModels.fitFiltering', { done: rows.length - fitPending, total: rows.length })
                : t('localModels.fitMatched', { n: visibleRows.length })}
          </span>
        </div>
      )}
      <div style={LIST_SCROLL}>
        {!loading && <div className="catalog-families">
          {visibleRows.map((c) => {
            const state = repoFiles[c.repo];
            const speedRange = state?.files ? speedRangeFor(c.repo, state.files) : null;
            /** Folded cards still answer "is this repo split?" — the badge
             *  names the range across its sharded sizes, and the tooltip
             *  carries each size's exact shard count. */
            const shardedFiles = (state?.files ? visibleFiles(state.files) : [])
              .filter((file) => (file.shardCount ?? 1) > 1);
            const shardCounts = shardedFiles.map((file) => file.shardCount ?? 1);
            const minShards = shardCounts.length > 0 ? Math.min(...shardCounts) : 0;
            const maxShards = shardCounts.length > 0 ? Math.max(...shardCounts) : 0;
            const meta = c.downloads != null || speedRange ? (
              <>
                {c.downloads != null && <>{t('localModels.downloadsLabel')} {fmtCompact(c.downloads)}</>}
                {c.downloads != null && speedRange && ' · '}
                {speedRange && (
                  <SpeedRangeLabel
                    min={speedRange.min}
                    max={speedRange.max}
                    hint={t('localModels.estSpeedHint')}
                  />
                )}
              </>
            ) : null;
            return (
              <ModelCard
                key={c.repo}
                repo={c.repo}
                title={c.name}
                titleAttr={c.desc ? `${c.repo} · ${c.desc[descLang]}` : c.repo}
                open={openModel === c.repo}
                onToggle={() => {
                  if (openModel !== c.repo) void ensureRepoFiles([c.repo]);
                  setOpenModel(openModel === c.repo ? null : c.repo);
                }}
                tags={c.cats.map((key) => (
                  <CatTag key={key} cat={key} />
                ))}
                badges={(
                  <>
                    {c.pinned && (
                      <span className="badge badge-info">
                        <Flame className="market-pin-icon" size={ICON_SIZE['xs']} strokeWidth={2.5} aria-hidden />
                        {t('localModels.marketPinned')}
                      </span>
                    )}
                    {c.gated && (
                      <span className="badge badge-amber" title={t('localModels.marketGatedToken')}>
                        {t('localModels.marketGatedToken')}
                      </span>
                    )}
                    {shardedFiles.length > 0 && (
                      <span
                        className="badge hf-quant-badge"
                        title={shardedFiles
                          .map((file) => `${file.quant ?? t('localModels.quantOther')}: ${t('localModels.shardBadge', { n: file.shardCount ?? 1 })}`)
                          .join('\n')}
                      >
                        {minShards === maxShards
                          ? t('localModels.shardBadge', { n: minShards })
                          : t('localModels.shardBadgeRange', { min: minShards, max: maxShards })}
                      </span>
                    )}
                  </>
                )}
                byline={c.vendor}
                meta={meta}
                hubUrl={`${HUB_URL}/${c.repo}`}
              >
                <RepoVersions core={core} repo={c.repo} />
              </ModelCard>
            );
          })}
        </div>}
        {visibleRows.length === 0 && !loading && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {compatEngine
              ? t('localModels.compatEngineEmpty', { engine: compatName })
              : query.trim()
                ? t('localModels.marketFilterEmpty', { query: query.trim() })
                : familyFilter
                  ? t('localModels.familyEmpty', {
                    family: familyFilter === UNKNOWN_FAMILY_FILTER
                      ? t('localModels.familyOther')
                      : modelFamilyLabelById(familyFilter),
                  })
                  : t('localModels.marketEmpty')}
          </div>
        )}
      </div>
    </div>
  );
};
