/**
 * Engine catalog tab: the official per-engine model tables (single-open
 * accordion with kind/cat/query filters). Presentation only — state and
 * callbacks come from `useMarketCore` via the shell.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, Download, Eye, Loader2, MemoryStick } from 'lucide-react';
import { type LocalEngineCatalogFamily, type LocalEngineCatalogModel } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { SearchInput } from '../../components/SearchInput';
import { Chip } from '../../components/Chip';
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
} from './shared';
import type { MarketCore } from './useMarketCore';

export const CatalogTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t } = useI18n();
  const {
    catalog,
    catalogLoading,
    catalogError,
    catalogEngine,
    catalogGates,
    catalogQuery,
    changeCatalogQuery,
    catalogKind,
    changeCatalogKind,
    catalogCat,
    changeCatalogCat,
    openFamily,
    toggleFamily,
    showCatalogDetails,
    setShowCatalogDetails,
    rowStates,
    downloadCatalogModel,
    renderTransferProgress,
    renderTransferCell,
    renderInstalledCell,
    renderPreparingCell,
  } = core;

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
          ? t('localModels.catalogGateFrontEnd')
          : gate.code === 'engine-not-installed'
            ? t('localModels.catalogGateEngineMissing', { engine: catalogEngine?.name ?? 'Strata' })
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
   * The engine's own catalog (`localModels.tabOfficial`) as a SINGLE-OPEN
   * accordion: one collapsed header per family (`localModels.catalogVariants`
   * sizes · size range), opening one folds the previous, so exactly one
   * family's sizes are revealed at a time. Collapsed is the default — the
   * family list is the operator's table of contents, and 20+ size rows at once
   * buried the families nobody was scrolling to. The copy and the pins are
   * the table's; the per-host readiness verdict is the gateway's and lives on
   * the SIZE rows (a missing part is a note plus a jump), because the gate is
   * per size: one size can need a shape engine the sibling sizes do not.
   *
   * The filter above the table searches the whole catalog (family copy, size
   * id/about, repository, requirements, layout vocabulary): its first surviving
   * family opens (single-open, so exactly one) and every header's count reads
   * the KEPT sizes, so a header never promises rows the filter hid.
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
    const filtering = catalogQuery.trim().length > 0 || catalogKind !== 'all' || catalogCat !== 'all';
    const rows = filterCatalogFamilies(catalog.families, catalogQuery, catalogKind, catalogCat);
    return (
      <div style={TAB_COLUMN}>
        {/* Compatibility chips own the row ABOVE the query. The table mixes
            general GGUF families with the engine's own packs, so "will this run
            outside this engine?" is a first-class filter, not a detail line. */}
        <div className="chip-row" role="group" aria-label={t('localModels.catalogKindLabel')}>
          <Chip label={t('localModels.catalogKindAll')} pressed={catalogKind === 'all'} onToggle={() => changeCatalogKind('all')} />
          <Chip
            label={t('localModels.catalogKindGeneral')}
            pressed={catalogKind === 'general'}
            onToggle={() => changeCatalogKind('general')}
            title={t('localModels.catalogKindGeneralHint')}
          />
          <Chip
            label={t('localModels.catalogKindDedicated')}
            pressed={catalogKind === 'dedicated'}
            onToggle={() => changeCatalogKind('dedicated')}
            title={t('localModels.catalogKindDedicatedHint')}
          />
        </div>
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
            {filtering && rows.length === 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {catalogQuery.trim()
                  ? t('localModels.catalogNoMatch', { query: catalogQuery.trim() })
                  : catalogCat !== 'all'
                    ? t('localModels.catalogCatEmpty', { cat: t(`localModels.${CAT_KEY[catalogCat]}`) })
                    : t('localModels.catalogKindEmpty', {
                      kind: t(catalogKind === 'general' ? 'localModels.catalogKindGeneral' : 'localModels.catalogKindDedicated'),
                    })}
              </div>
            )}
            {rows.map(({ family, models }) => {
              // Single-open: the family the operator picked (or the query's
              // first survivor) is the only body rendered below a header.
              const open = openFamily === family.id;
              // The layout is the engine's declaration of how these weights become
              // a launch, so it drives the badge — and every layout here has a
              // path now (pack the GGUFs / read them in place / the files ARE the
              // pack).
              const layout = family.layout;
              const familyKind = catalogKindOf(family);
              const layoutLabel = layout.kind === 'gguf-pack'
                ? `${t('localModels.catalogLayoutPack')}${(layout.packArgs ?? []).length > 0 ? ` ${(layout.packArgs ?? []).join(' ')}` : ''}`
                : layout.kind === 'gguf-inplace'
                  ? t('localModels.catalogLayoutInplace', { arch: layout.arch ?? '—', mtp: String(layout.mtp ?? '—') })
                  : layout.kind === 'shape-pack'
                    ? t('localModels.catalogLayoutShape', { component: layout.component, roles: layout.roles.join(' / ') })
                    : t('localModels.catalogLayoutReady', { roles: layout.roles.join(' / ') });
              const sizes = models.map((model) => model.downloadBytes);
              const smallest = sizes.length > 0 ? fmtSize(Math.min(...sizes)) : '';
              const largest = sizes.length > 0 ? fmtSize(Math.max(...sizes)) : '';
              // A family whose sizes all round to the same figure (NVFP4's two
              // builds) reads as a broken range: compare the FORMATTED values, so
              // 119.2 GB – 119.2 GB collapses to one figure.
              const sizeText = sizes.length === 0 ? '' : smallest === largest ? smallest : `${smallest} – ${largest}`;
              return (
                <div key={family.id} data-catalog-family={family.id} className={`form-section form-section-card${open ? '' : ' form-section-card-closed'}`}>
                  {/* One grid for every header: fixed indicator column, the title
                      truncating first, the count never wrapping. Without the fixed
                      columns a long title + by-line + refusal chip re-flowed onto a
                      second line, so some headers were 41px and others 47px. */}
                  <button
                    type="button"
                    className="form-section-toggle catalog-family-head"
                    aria-expanded={open}
                    onClick={() => toggleFamily(family.id)}
                    title={[family.about, family.license].filter(Boolean).join('\n') || undefined}
                  >
                    {/* The indicator leads the row: on a collapsed accordion the
                        left edge is where the eye looks for "there is more". */}
                    <span className="catalog-chevron" data-open={open ? 'true' : 'false'}>
                      {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                    </span>
                    <span className="catalog-family-title">{family.title}</span>
                    {/* The use-case tags lead the facts: what the family is FOR
                        is the first question a row answers, and it is the same
                        badge the recommended tab wears. `vision` here is the
                        derived one — the family's downloads carry a projector. */}
                    <span className="catalog-use-tags">
                      {catalogFamilyTags(family).map((tag) => (
                        <CatTag key={tag} fg={CAT_TAG[tag]} label={t(`localModels.${CAT_KEY[tag]}`)} />
                      ))}
                    </span>
                    {/* Compatibility tag beside the title: the filter above can
                        prove the axis exists, but a row must still say which
                        class it belongs to without the operator filtering. */}
                    <span
                      className="badge badge-tone catalog-kind-badge"
                      style={{ '--badge-tone': familyKind === 'general' ? 'var(--accent-emerald)' : 'var(--accent-violet)' } as React.CSSProperties}
                      title={t(familyKind === 'general' ? 'localModels.catalogKindGeneralHint' : 'localModels.catalogKindDedicatedHint')}
                    >
                      {t(familyKind === 'general' ? 'localModels.catalogKindGeneralTag' : 'localModels.catalogKindDedicatedTag')}
                    </span>
                    <span className="catalog-family-by">{family.by}</span>
                    {/* The layout is a RUN ATTRIBUTE, so it is shown for every
                        family — it is what the engine will do with these weights
                        (pack them / read them in place / they are its own format),
                        not a verdict on whether they may be installed. */}
                    <span className="badge catalog-layout-badge">
                      {layoutLabel}
                    </span>
                    <span className="catalog-family-count">
                      {models.length > 0 && (
                        <>
                          {models.length === 1
                            ? t('localModels.catalogVariantsOne')
                            : t('localModels.catalogVariants', { n: models.length })}
                          {sizeText && <span> · {sizeText}</span>}
                        </>
                      )}
                    </span>
                  </button>
                  {open && (
                    <div className="form-section-card-body catalog-family-body">
                      {/* The family's own copy is one line of context, not a
                          paragraph: showed in full when the operator asked for
                          details, otherwise it is the header's tooltip. */}
                      {showCatalogDetails && (
                        <div className="catalog-family-about">
                          {family.about}
                          {family.license && <div style={{ opacity: 0.8 }}>{family.license}</div>}
                        </div>
                      )}
                      {models.map((model, index) => renderCatalogModel(family, model, index === 0))}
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
