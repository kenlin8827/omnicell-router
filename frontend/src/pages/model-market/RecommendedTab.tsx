/**
 * Recommended tab: the curated marketplace cards (cat filter pills + FitChip
 * + per-repo file reads). Presentation only — every state and callback it
 * renders comes from `useMarketCore` via the shell.
 */
import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { Chip } from '../../components/Chip';
import { ModelFamilyFilter } from '../../components/ModelFamilyFilter';
import { matchesModelFamily, modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../../lib/model-families';
import { CAT_KEY, CAT_PILLS, CAT_TAG, CURATED, CatTag, FitChip, LIST_SCROLL, SPIN, TAB_COLUMN } from './shared';
import type { MarketCore } from './useMarketCore';

export const RecommendedTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t, lang } = useI18n();
  const {
    repoFiles,
    visibleFiles,
    cat,
    setCat,
    fitOnly,
    setFitOnly,
    vramBudget,
    tabLoading,
    renderModelRow,
  } = core;
  const [familyFilter, setFamilyFilter] = useState('');

  const renderRecommended = () => {
    const descLang: 'zh' | 'en' = lang === 'zh' ? 'zh' : 'en';
    const rows = CURATED.filter((c) =>
      (cat === 'all' || c.cats.includes(cat)) &&
      matchesModelFamily({ name: c.name, repo: c.repo }, familyFilter));
    const anyVisible = rows.some((c) => {
      const state = repoFiles[c.repo];
      if (!state?.files) return true; // still loading — keep the slot
      return visibleFiles(state.files).length > 0;
    });
    return (
      <div style={TAB_COLUMN}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <FitChip label={t('localModels.fitOnly')} pressed={fitOnly} disabled={vramBudget == null} onToggle={() => setFitOnly((v) => !v)} title={vramBudget == null ? t('localModels.noGpu') : undefined} />
          <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />
          {CAT_PILLS.map((key) => (
            <Chip
              key={key}
              label={key === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[key]}`)}
              pressed={cat === key}
              onToggle={() => setCat(key)}
            />
          ))}
          <ModelFamilyFilter
            items={CURATED}
            value={familyFilter}
            onChange={setFamilyFilter}
            allLabel={t('localModels.familyAll')}
            otherLabel={t('localModels.familyOther')}
            style={{ width: 170 }}
          />
        </div>
        {tabLoading && rows.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={12} style={SPIN} />
            <span>{t('localModels.filesLoading')}</span>
          </div>
        )}
        <div style={LIST_SCROLL}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {rows.map((c) => {
              const state = repoFiles[c.repo];
              const metaLine = (
                <>
                  {c.vendor} · {c.desc[descLang]}
                  <span style={{ opacity: 0.7 }}> · {c.repo}</span>
                </>
              );
              const badges = (
                <>
                  {c.cats.map((k) => (
                    <CatTag key={k} fg={CAT_TAG[k]} label={t(`localModels.${CAT_KEY[k]}`)} />
                  ))}
                </>
              );
              return renderModelRow(c.repo, c.name, metaLine, badges, state?.files, state?.error);
            })}
          </div>
          {!anyVisible && !tabLoading && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {familyFilter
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

  return renderRecommended();
};
