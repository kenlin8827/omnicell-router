/**
 * Engine catalog tab: the official per-engine model tables (single-open
 * accordion with kind/cat/query filters). Presentation only — state and
 * callbacks come from `useMarketCore` via the shell.
 */
import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, Download, Eye, Loader2, MemoryStick } from 'lucide-react';
import { type LocalEngineCatalogFamily, type LocalEngineCatalogModel } from '../../lib/api';
import { refusalPartName } from '../../lib/local-engine-verdict';
import { useI18n } from '../../i18n/I18nContext';
import { SearchInput } from '../../components/SearchInput';
import { Chip } from '../../components/Chip';
import { ModelFamilyLogo } from '../../components/ModelFamilyLogo';
import { ModelFamilyFilter } from '../../components/ModelFamilyFilter';
import { modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../../lib/model-families';
import {
  CAT_KEY,
  CAT_PILLS,
  CAT_TAG,
  CatTag,
  LIST_SCROLL,
  MetricBadge,
  SPIN,
  TAB_COLUMN,
  catalogAnchor,
  catalogFamilyTags,
  catalogKindOf,
  catalogModelReadsPictures,
  filterCatalogFamilies,
  fmtSize,
  groupCatalogByRepo,
} from './shared';
import type { MarketCore } from './useMarketCore';

/**
 * `owner/Qwen3.5-4B-MTP-GGUF` → `Qwen3.5-4B-MTP`. A repository is the
 * only identity a catalog row carries; a family can hold several of them, and
 * two `Q4` rows under one header are otherwise indistinguishable. The listing
 * is anchored to one official HF account, so there is no owner to disambiguate.
 */
const catalogModelBase = (repo: string): string =>
  (repo.split('/').at(-1) ?? repo).replace(/-gguf$/i, '');

export const CatalogTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t, lang } = useI18n();
  const {
    catalog,
    catalogLoading,
    catalogError,
    catalogEngine,
    catalogGates,
    catalogQuery,
    changeCatalogQuery,
    catalogKindFilterable,
    catalogKindFilter,
    changeCatalogKind,
    catalogCat,
    changeCatalogCat,
    catalogFamily,
    changeCatalogFamily,
    openModel,
    toggleModel,
    showCatalogDetails,
    setShowCatalogDetails,
    rowStates,
    downloadCatalogModel,
    renderTransferProgress,
    renderTransferCell,
    renderInstalledCell,
    renderPreparingCell,
  } = core;
  /** Catalog rows as matcher facts, memoized so the filter's option counts do
   *  not re-walk every size on each render. */
  const familyFacts = useMemo(
    () => catalog?.families.flatMap((family) => family.models.map((model) => ({ repo: model.repo, name: model.id }))) ?? [],
    [catalog],
  );

  /**
   * One size of one catalog family, as a row inside the family's accordion
   * body. The two numbers an operator compares sit on the name line as
   * MICRO-BADGES — download and the engine's RAM plan — each with its own icon
   * so the column reads without labels.
   *
   * The size's copy and its provenance are NOT shown by default: an expanded
   * family is a comparison table (pick a size by its numbers), and two extra
   * prose lines under every row turned twelve sizes into a wall of 10px text
   * whose own ellipsis hid the end of each sentence. They stay reachable two
   * ways — the row's tooltip, and the "details" toggle in the toolbar, which
   * renders them inline for an operator who is reading rather than comparing.
   */

  const renderCatalogModel = (family: LocalEngineCatalogFamily, model: LocalEngineCatalogModel, first: boolean) => {
    const anchor = catalogAnchor(model);
    const transferId: `model:${string}` = `model:${model.repo}/${anchor.path}`;
    // The gateway's answer, not this page's guess: a size the catalog declares
    // for another machine (`requires`) or another engine version stays visible
    // — the catalog is the engine's table of contents — and every gate renders
    // as a NOTE beside a download that stays offered (ADR-0045, 2026-12-08
    // amendment): the engine couples to the PLATFORM, the weights are
    // engine-agnostic bytes worth having (another engine, another machine), and
    // only the runtime launch verdict keeps a size unlaunchable.
    const gate = catalogGates[family.id]?.[model.id];
    // The CODE picks the words and the PART picks the jump, so a code this build
    // has no copy for (an engine's own) still renders a sentence and a working
    // install link. A machine fact (`needs-nvidia`, an unverifiable
    // `requires` token) names a host property no click changes — same note, no
    // jump.
    const dependencyNote = gate == null
      ? null
      : gate.code === 'shape-engine-required'
        ? t('localModels.catalogGateShapeEngine', { component: gate.part?.name ?? '—' })
        : gate.code === 'front-end-required'
          ? t('localModels.catalogGateFrontEnd', { part: refusalPartName(gate.part, { t, lang }) })
          : gate.code === 'engine-not-installed'
            ? t('localModels.catalogGateEngineMissing', { engine: catalogEngine?.name ?? '' })
            : gate.code === 'engine-too-old'
              ? t('localModels.catalogGateEngineOld', { version: gate.param ?? '—' })
              : gate.code === 'needs-nvidia'
                ? t('localModels.catalogGateNeedsNvidia')
                : gate.code === 'unknown-requirement'
                  ? t('localModels.catalogGateRequirement', { requirement: gate.param ?? '—' })
                  : gate.part
                    ? t('localModels.catalogGatePart', { part: gate.part.name })
                    : null;
    /** The engines page, at the card's asset list — and, when the gate named
     *  one part, at that part's row: the operator lands on the button that
     *  installs exactly what the row said was missing. A gate about the ENGINE
     *  itself (absent, or older than the size needs) lands on its setup block,
     *  where the target chips and the install/update button live. */
    const dependencyAsset = gate?.part?.asset ?? null;
    const dependencyBlock = gate?.code === 'engine-not-installed' || gate?.code === 'engine-too-old'
      ? 'setup'
      : 'assets';
    const enginesHref = catalogEngine
      ? `/local-engines${dependencyAsset ? `?asset=${encodeURIComponent(dependencyAsset)}` : ''}#engine-${dependencyBlock}-${encodeURIComponent(catalogEngine.id)}`
      : '/local-engines';
    const provenance = `${model.repo}${model.revision ? `@${model.revision.slice(0, 8)}` : ''}`;
    const detailLine = [
      model.about,
      provenance,
      ...(dependencyNote ? [dependencyNote] : []),
      ...(model.minEngine ? [t('localModels.catalogMinEngine', { version: model.minEngine })] : []),
      ...(model.files.length > 1 ? [t('localModels.shardBadge', { n: model.files.length })] : []),
    ].filter(Boolean).join(' · ');
    return (
      <div
        key={`${family.id}:${model.id}`}
        className="catalog-row"
        style={{ borderTop: first ? 'none' : '1px solid var(--divider)' }}
      >
        <div className="catalog-ident" title={detailLine}>
          <div className="catalog-name">
            <span className="catalog-size-name">{model.id}</span>
            <span className="catalog-metrics">
              <MetricBadge icon={<Download size={11} />} label={fmtSize(model.downloadBytes)} title={t('localModels.catalogSizeHint')} />
              {model.ramGb != null && (
                <MetricBadge icon={<MemoryStick size={11} />} label={t('localModels.catalogRam', { gb: model.ramGb })} title={t('localModels.catalogRamHint')} />
              )}
              {/* The family's vision badge is a claim about SOME size; this is
                  the one that says THIS size's download carries the reader. */}
              {catalogModelReadsPictures(model) && (
                <MetricBadge icon={<Eye size={11} />} label={t('localModels.catVision')} title={t('localModels.catalogVisionHint')} />
              )}
            </span>
          </div>
          {showCatalogDetails && model.about && <div className="catalog-copy">{model.about}</div>}
          {showCatalogDetails && (
            <div className="catalog-prov">
              <span className="mono">{provenance}</span>
              {model.minEngine && <span> · {t('localModels.catalogMinEngine', { version: model.minEngine })}</span>}
              {model.files.length > 1 && <span> · {t('localModels.shardBadge', { n: model.files.length })}</span>}
              {dependencyNote && <span> · {dependencyNote}</span>}
            </div>
          )}
        </div>
        <div className="catalog-action">
          <div className="catalog-action-line">
            {dependencyNote && (
              <span className="catalog-dependency">
                {/* The glyph opens the WARNING group ("something is missing"),
                    then the note names it; when the gate named an installable
                    PART a quiet LINK jumps to its install button — not a
                    second button; two bordered buttons in one cell read as two
                    equal steps. A machine fact (`needs-nvidia`, an
                    unverifiable `requires` token) gets no link: nothing on any
                    page installs a GPU. The download control stays rightmost so
                    the column's primary action never moves, and every note is
                    about the LAUNCH, never the bytes, so the download beside it
                    always runs. */}
                <AlertTriangle size={12} className="catalog-warn-icon" />
                <span className="catalog-dependency-note" title={dependencyNote}>{dependencyNote}</span>
                {gate?.part?.asset && (
                  <Link
                    to={enginesHref}
                    className="link-quiet"
                    title={t('localModels.catalogInstallDependencyHint')}
                  >
                    <span>{t('localModels.catalogInstallDependency')}</span>
                    <ArrowRight size={12} />
                  </Link>
                )}
              </span>
            )}
            {renderTransferProgress(transferId) ?? (
              rowStates[`${model.repo}/${anchor.path}`] === 'preparing'
                ? renderPreparingCell()
                : rowStates[`${model.repo}/${anchor.path}`] === 'installed'
                  ? renderInstalledCell(() => downloadCatalogModel(family, model))
                  : renderTransferCell(transferId, () => downloadCatalogModel(family, model))
            )}
          </div>
        </div>
      </div>
    );
  };

  /**
   * The engine's own catalog (`localModels.tabEngine`) as a SINGLE-OPEN
   * accordion with TWO levels: MODEL (repository) → SIZE. There is no family
   * tier — the family's facts (lab, tags, layout) are demoted to the model
   * header's badges, and a repo that the vendor's curated table and the Hub
   * scan both list merges into ONE card. Opening one model folds the previous,
   * so exactly one model's sizes are on screen; collapsed is the default.
   * The per-host readiness verdict is the gateway's and lives on the SIZE rows
   * (a missing part is a note plus a jump), because the gate is per size.
   *
   * The filter above the table searches family copy, size id/about, repository
   * and requirements: its first surviving model opens, and every header's
   * count reads the KEPT sizes, so a header never promises hidden rows.
   */

  const renderCatalog = () => {
    if (catalogLoading && !catalog) {
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <Loader2 size={12} style={SPIN} />
          <span>{t('localModels.catalogLoading')}</span>
        </div>
      );
    }
    if (!catalog) {
      return (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          {catalogError && catalogError !== 'no-catalog'
            ? catalogError
            : t('localModels.catalogUnavailable', { engine: catalogEngine?.name ?? '' })}
        </div>
      );
    }
    const filtering = catalogQuery.trim().length > 0 || catalogKindFilter !== 'all' || catalogCat !== 'all' || catalogFamily !== '';
    const rows = filterCatalogFamilies(catalog.families, catalogQuery, catalogKindFilter, catalogCat, catalogFamily);
    const modelGroups = groupCatalogByRepo(rows);
    return (
      <div style={TAB_COLUMN}>
        {/* Compatibility chips own the row ABOVE the query — but ONLY on a
            table that actually mixes general GGUF families with the engine's
            own packs. A single-class table (every family is GGUF) has nothing
            for this axis to separate, so "engine pack" would be a permanently
            empty chip. */}
        {catalogKindFilterable && (
          <div className="chip-row" role="group" aria-label={t('localModels.catalogKindLabel')}>
            <Chip label={t('localModels.catalogKindAll')} pressed={catalogKindFilter === 'all'} onToggle={() => changeCatalogKind('all')} />
            <Chip
              label={t('localModels.catalogKindGeneral')}
              pressed={catalogKindFilter === 'general'}
              onToggle={() => changeCatalogKind('general')}
              title={t('localModels.catalogKindGeneralHint')}
            />
            <Chip
              label={t('localModels.catalogKindDedicated')}
              pressed={catalogKindFilter === 'dedicated'}
              onToggle={() => changeCatalogKind('dedicated')}
              title={t('localModels.catalogKindDedicatedHint')}
            />
          </div>
        )}
        {/* The use-case axis, the SAME pills the recommended tab carries: the
            tag a row wears has to be filterable here too, or it is decoration. */}
        <div className="chip-row" role="group" aria-label={t('localModels.catalogCatLabel')}>
          {CAT_PILLS.map((key) => (
            <Chip
              key={key}
              label={key === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[key]}`)}
              pressed={catalogCat === key}
              onToggle={() => changeCatalogCat(key)}
            />
          ))}
        </div>
        {/* The query owns its own row above the toolbar: a long hint and two
            chips on the same line left the input ~120px wide. */}
        <div className="catalog-filter-row">
          <SearchInput
            value={catalogQuery}
            onChange={changeCatalogQuery}
            placeholder={t('localModels.catalogSearchPlaceholder')}
            style={{ maxWidth: 420 }}
          />
          <ModelFamilyFilter
            items={familyFacts}
            value={catalogFamily}
            onChange={changeCatalogFamily}
            allLabel={t('localModels.familyAll')}
            otherLabel={t('localModels.familyOther')}
            style={{ width: 180 }}
          />
        </div>
        {/* Toolbar: hint text (may wrap), then the version chip and the Details
            toggle, all CENTER-aligned on one line — they used to be top-aligned,
            which put the 27px toggle ~4px below the 18px text's centre. */}
        <div className="catalog-toolbar">
          <span className="catalog-toolbar-hint">{t('localModels.catalogHint')}</span>
          {catalog.version && <span className="badge catalog-toolbar-version">v{catalog.version}</span>}
          {/* Per-size copy and provenance are hidden by default; this is the
              only way to bring them back, so it is a labelled control with its
              pressed state visible — never an unmarked icon. */}
          <Chip
            label={t('localModels.catalogDetails')}
            pressed={showCatalogDetails}
            onToggle={() => setShowCatalogDetails((value) => !value)}
            title={t('localModels.catalogDetailsHint')}
          />
        </div>
        <div style={LIST_SCROLL}>
          <div className="catalog-families">
            {filtering && modelGroups.length === 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {catalogQuery.trim()
                  ? t('localModels.catalogNoMatch', { query: catalogQuery.trim() })
                  : catalogFamily
                    ? t('localModels.familyEmpty', {
                      family: catalogFamily === UNKNOWN_FAMILY_FILTER
                        ? t('localModels.familyOther')
                        : modelFamilyLabelById(catalogFamily),
                    })
                    : catalogCat !== 'all'
                      ? t('localModels.catalogCatEmpty', { cat: t(`localModels.${CAT_KEY[catalogCat]}`) })
                      : t('localModels.catalogKindEmpty', {
                        kind: t(catalogKindFilter === 'general' ? 'localModels.catalogKindGeneral' : 'localModels.catalogKindDedicated'),
                      })}
              </div>
            )}
            {modelGroups.map(({ repo, rows: pairs }) => {
              // Single-open: the model the operator picked (or the query's
              // first survivor) is the only body rendered below a header.
              const open = openModel === repo;
              // A repo can be declared by a curated family AND appear in the
              // Hub supplement. The first row's family supplies the header's
              // facts; each size keeps its own family for gates + downloads.
              const family = pairs[0].family;
              const layout = family.layout;
              const familyKind = catalogKindOf(family);
              const layoutLabel = layout.kind === 'gguf-pack'
                ? `${t('localModels.catalogLayoutPack')}${(layout.packArgs ?? []).length > 0 ? ` ${(layout.packArgs ?? []).join(' ')}` : ''}`
                : layout.kind === 'gguf-inplace'
                  ? t('localModels.catalogLayoutInplace', { arch: layout.arch ?? '—', mtp: String(layout.mtp ?? '—') })
                  : layout.kind === 'shape-pack'
                    ? t('localModels.catalogLayoutShape', { component: layout.component, roles: layout.roles.join(' / ') })
                    : t('localModels.catalogLayoutReady', { roles: layout.roles.join(' / ') });
              const sizes = pairs.map(({ model }) => model.downloadBytes);
              const smallest = sizes.length > 0 ? fmtSize(Math.min(...sizes)) : '';
              const largest = sizes.length > 0 ? fmtSize(Math.max(...sizes)) : '';
              // Compare FORMATTED values so 119.2 GB – 119.2 GB folds to one.
              const sizeText = sizes.length === 0 ? '' : smallest === largest ? smallest : `${smallest} – ${largest}`;
              return (
                <div key={repo} data-catalog-model={repo} className={`form-section form-section-card${open ? '' : ' form-section-card-closed'}`}>
                  {/* One grid for every header: fixed indicator column, the
                      title truncating first, the count never wrapping. */}
                  <button
                    type="button"
                    className="form-section-toggle catalog-family-head"
                    aria-expanded={open}
                    onClick={() => toggleModel(repo)}
                    title={[repo, family.title, family.about, family.license].filter(Boolean).join('\n') || undefined}
                  >
                    <span className="catalog-chevron" data-open={open ? 'true' : 'false'}>
                      {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                    </span>
                    <ModelFamilyLogo name={catalogModelBase(repo)} repo={repo} size={36} />
                    {/* The model — not the family — is the headline. The repo
                        basename is what an operator searches for and installs. */}
                    <span className="catalog-family-title">{catalogModelBase(repo)}</span>
                    <span className="catalog-use-tags">
                      {catalogFamilyTags(family).map((tag) => (
                        <CatTag key={tag} fg={CAT_TAG[tag]} label={t(`localModels.${CAT_KEY[tag]}`)} />
                      ))}
                    </span>
                    <span
                      className="badge badge-tone catalog-kind-badge"
                      style={{ '--badge-tone': familyKind === 'general' ? 'var(--accent-emerald)' : 'var(--accent-violet)' } as React.CSSProperties}
                      title={t(familyKind === 'general' ? 'localModels.catalogKindGeneralHint' : 'localModels.catalogKindDedicatedHint')}
                    >
                      {t(familyKind === 'general' ? 'localModels.catalogKindGeneralTag' : 'localModels.catalogKindDedicatedTag')}
                    </span>
                    {/* The family keeps a quiet by-line: it is provenance, not
                        a navigable level — the tooltip carries its full copy. */}
                    <span className="catalog-family-by">{family.title}</span>
                    <span className="badge catalog-layout-badge">{layoutLabel}</span>
                    <span className="catalog-family-count">
                      {pairs.length === 1
                        ? t('localModels.catalogVariantsOne')
                        : t('localModels.catalogVariants', { n: pairs.length })}
                      {sizeText && <span> · {sizeText}</span>}
                    </span>
                  </button>
                  {open && (
                    <div className="form-section-card-body catalog-family-body">
                      {showCatalogDetails && (
                        <div className="catalog-family-about">
                          {repo}
                          {family.about && <div style={{ opacity: 0.8 }}>{family.about}</div>}
                          {family.license && <div style={{ opacity: 0.8 }}>{family.license}</div>}
                        </div>
                      )}
                      {/* One repository can carry two naming systems: the
                          vendor's short quant codes (Q4 / Q6 / DFLASH) and the
                          Hub scan's full path ids (BF16/…, MTP/…). They are
                          different KINDS of row — the curated ones have drafter
                          /projector/dependency semantics, the scanned ones are
                          bytes only — so a flat run of 28 reads as noise. Split
                          by provenance (`vendor: false` = scan) under a plain
                          LABEL: no third accordion level, the two layers stay
                          model → size. Each row keeps its own family for its
                          gate + download, and a group present with zero rows
                          after a filter is not rendered at all. */}
                      {(() => {
                        const curated = pairs.filter(({ model }) => model.vendor !== false);
                        const scanned = pairs.filter(({ model }) => model.vendor === false);
                        const groups: { key: string; label: string; hint: string; rows: typeof pairs }[] = [
                          { key: 'curated', label: t('localModels.catalogSourceCurated'), hint: t('localModels.catalogSourceCuratedHint'), rows: curated },
                          { key: 'hub', label: t('localModels.catalogSourceHub'), hint: t('localModels.catalogSourceHubHint'), rows: scanned },
                        ].filter((group) => group.rows.length > 0);
                        return groups.map((group, groupIndex) => (
                          <div className="catalog-size-group" key={group.key}>
                            {groups.length > 1 && (
                              <div className="catalog-size-group-head" title={group.hint}>
                                <span>{group.label}</span>
                                <span className="catalog-size-group-count">
                                  {t('localModels.catalogVariants', { n: group.rows.length })}
                                </span>
                              </div>
                            )}
                            {group.rows.map(({ family: rowFamily, model }, index) =>
                              renderCatalogModel(rowFamily, model, groupIndex === 0 && index === 0))}
                          </div>
                        ));
                      })()}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  return renderCatalog();
};
