/**
 * Engine catalog tab: the official per-engine model tables (single-open
 * accordion with kind/cat/query filters). Presentation only — state and
 * callbacks come from `useMarketCore` via the shell.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Paperclip, RefreshCw } from 'lucide-react';
import {
  type LocalEngineCatalogFamily,
  type LocalEngineCatalogFile,
  type LocalEngineCatalogModel,
} from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { SearchInput } from '../../components/SearchInput';
import { Chip } from '../../components/Chip';
import { Dialog } from '../../components/Dialog';
import { ModelFamilyFilter } from '../../components/ModelFamilyFilter';
import { ModelCard } from './ModelCard';
import { EngineCatalogRow, catalogBytes, catalogSpeed } from './EngineCatalogRow';
import { modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../../lib/model-families';
import {
  CAT_KEY,
  CAT_PILLS,
  CatChip,
  CatKindChip,
  CatTag,
  LIST_SCROLL,
  SpeedRangeLabel,
  TAB_COLUMN,
  catalogAttachmentsOf,
  catalogFamilyTags,
  filterCatalogFamilies,
  fmtSize,
  groupCatalogByModel,
  modelDisplayName,
  repoOwner,
} from './shared';
import type { MarketCore } from './useMarketCore';
import { ICON_SIZE } from '../../lib/icon-size';

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Every attachment a repo's sizes offer, one per path: the projector pins and
 *  the optional-role files (drafter sidecars, vision packs). */
const catalogAttachments = (pairs: { model: LocalEngineCatalogModel }[]): LocalEngineCatalogFile[] => {
  const files = new Map<string, LocalEngineCatalogFile>();
  for (const { model } of pairs) {
    for (const file of catalogAttachmentsOf(model)) {
      if (!files.has(file.path)) files.set(file.path, file);
    }
  }
  return [...files.values()];
};

/** The card-header estimate range across a repo's sizes, excluding sizes the
 *  probe calls too big and using the SAME per-size formula as the rows. */
const catalogSpeedRange = (
  pairs: { model: LocalEngineCatalogModel }[],
  attachments: readonly string[],
  fitFor: MarketCore['fitFor'],
): { min: number; max: number } | null => {
  let min = Infinity;
  let max = -Infinity;
  for (const { model } of pairs) {
    const footprint = model.ramGb != null ? model.ramGb * 1e9 : catalogBytes(model, attachments);
    if (fitFor(footprint) === 'toobig') continue;
    const speed = catalogSpeed(model);
    if (speed == null) continue;
    if (speed.tps < min) min = speed.tps;
    if (speed.tps > max) max = speed.tps;
  }
  return min === Infinity ? null : { min, max };
};

interface AttachmentPicker {
  repo: string;
  family: LocalEngineCatalogFamily;
  /** The size whose download opened the picker; null = the footer button. */
  model: LocalEngineCatalogModel | null;
  files: LocalEngineCatalogFile[];
  pending: string[];
  /** path → already on disk (verified); empty until the check answers, and a
   *  failed check stays empty (every file then reads as needing a download). */
  local: Record<string, boolean>;
}

export const CatalogTab: React.FC<{ core: MarketCore }> = ({ core }) => {
  const { t } = useI18n();
  const {
    catalog,
    catalogMeta,
    catalogLoading,
    loadCatalog,
    catalogError,
    catalogEngine,
    fitFor,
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
    downloadCatalogModel,
    downloadCompanions,
    checkCompanions,
    renderTransferProgress,
  } = core;
  const [attachmentSelection, setAttachmentSelection] = useState<Record<string, Record<string, boolean>>>({});
  const [picker, setPicker] = useState<AttachmentPicker | null>(null);
  const pickerTokenRef = useRef(0);
  const engineKey = catalogEngine?.id ?? '';
  const selectionKey = (repo: string) => `${engineKey}:${repo}`;

  useEffect(() => {
    pickerTokenRef.current += 1;
    setPicker(null);
  }, [engineKey]);

  /** The attachment set a repo's downloads carry. Per-path boolean map so one
   *  model's subset never leaks stale paths into or silently unchecks another
   *  model's attachments; unseen paths default to checked. */
  const selectedAttachments = (repo: string, files: LocalEngineCatalogFile[]): string[] => {
    const saved = attachmentSelection[selectionKey(repo)];
    return files.filter((file) => saved?.[file.path] !== false).map((file) => file.path);
  };

  const openAttachmentPicker = (
    repo: string,
    family: LocalEngineCatalogFamily,
    files: LocalEngineCatalogFile[],
    model: LocalEngineCatalogModel | null,
  ) => {
    const token = ++pickerTokenRef.current;
    setPicker({ repo, family, model, files, pending: selectedAttachments(repo, files), local: {} });
    // Which files are already on disk: the dialog badges them and counts only
    // the rest, so a reopened picker states what is already there.
    void checkCompanions(repo, files).then((local) => {
      if (pickerTokenRef.current !== token) return;
      setPicker((current) => (current != null && current.repo === repo ? { ...current, local } : current));
    });
  };

  const closeAttachmentPicker = () => {
    pickerTokenRef.current += 1;
    setPicker(null);
  };

  const toggleAttachment = (path: string) => {
    setPicker((current) => {
      if (current == null) return current;
      const pending = current.pending.includes(path)
        ? current.pending.filter((item) => item !== path)
        : [...current.pending, path];
      return { ...current, pending };
    });
  };

  const confirmAttachments = () => {
    if (picker == null) return;
    const { repo, family, model, files, pending } = picker;
    const allowed = new Set(files.map((file) => file.path));
    const filteredPending = pending.filter((p) => allowed.has(p));
    setAttachmentSelection((prev) => {
      const key = selectionKey(repo);
      const nextMap: Record<string, boolean> = { ...(prev[key] ?? {}) };
      for (const file of files) nextMap[file.path] = filteredPending.includes(file.path);
      return { ...prev, [key]: nextMap };
    });
    setPicker(null);
    if (model) {
      downloadCatalogModel(family, model, {
        includeMmproj: model.mmproj ? filteredPending.includes(model.mmproj.path) : false,
        attachments: filteredPending,
      });
      return;
    }
    // Footer-button open: download the ticked attachments THEMSELVES (no
    // weights, no registry row); the pick is remembered for the next size.
    // The backend's companion roles: a vision pack is a projector, a drafter
    // sidecar is a drafter.
    downloadCompanions(repo, files
      .filter((file) => filteredPending.includes(file.path))
      .map((file) => ({
        path: file.path,
        size: file.size,
        sha256: file.sha256,
        role: file.role === 'mtp' ? ('drafter' as const) : ('projector' as const),
      })));
  };

  /** Catalog rows as matcher facts, memoized so the filter's option counts do
   *  not re-walk every size on each render. */
  const familyFacts = useMemo(
    () => catalog?.families.flatMap((family) => family.models.map((model) => ({ repo: model.repo, name: model.id }))) ?? [],
    [catalog],
  );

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
      // The table is a gateway memory read, but the first read of an engine
      // still has a round-trip; paint the card list's shape NOW so the engine
      // catalog reads as already open and fills in, instead of an empty panel
      // that only grows cards once the answer lands.
      return (
        <div style={TAB_COLUMN}>
          <div style={LIST_SCROLL} role="status" aria-busy="true" aria-label={t('localModels.catalogLoading')}>
            <div className="catalog-families">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="ocr-skeleton-row" style={{ height: 62, margin: 0 }} />
              ))}
            </div>
          </div>
        </div>
      );
    }
    if (!catalog) {
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <span>
            {catalogError && catalogError !== 'no-catalog'
              ? catalogError
              : t('localModels.catalogUnavailable', { engine: catalogEngine?.name ?? '' })}
          </span>
          {catalogError && catalogError !== 'no-catalog' && catalogEngine && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => { void loadCatalog(catalogEngine.id, true); }}
              disabled={catalogLoading}
            >
              <RefreshCw size={ICON_SIZE['xs']} />
              <span>{t('localModels.retry')}</span>
            </button>
          )}
        </div>
      );
    }
    const filtering = catalogQuery.trim().length > 0 || catalogKindFilter !== 'all' || catalogCat !== 'all' || catalogFamily !== '';
    const rows = filterCatalogFamilies(catalog.families, catalogQuery, catalogKindFilter, catalogCat, catalogFamily);
    const modelGroups = groupCatalogByModel(rows);
    // The confirm fetches only what is NOT on disk: a downloaded attachment is
    // reused, so it leaves both the byte figure and the button's file count.
    const missingPending = picker == null ? [] : picker.pending.filter((path) => picker.local[path] !== true);
    const pickerTotal = picker == null
      ? 0
      : picker.model
        ? catalogBytes(picker.model, missingPending)
        : picker.files
          .filter((file) => missingPending.includes(file.path))
          .reduce((sum, file) => sum + file.size, 0);
    return (
      <div style={TAB_COLUMN}>
        {/* Compatibility chips own the row ABOVE the query — but ONLY on a
            table that actually mixes general GGUF families with the engine's
            own packs. A single-class table (every family is GGUF) has nothing
            for this axis to separate, so "engine pack" would be a permanently
            empty chip. */}
        {catalogKindFilterable && (
          <div className="chip-row" role="group" aria-label={t('localModels.catalogKindLabel')}>
            <CatKindChip
              kind="all"
              label={t('localModels.catalogKindAll')}
              pressed={catalogKindFilter === 'all'}
              onToggle={() => changeCatalogKind('all')}
            />
            <CatKindChip
              kind="general"
              label={t('localModels.catalogKindGeneral')}
              pressed={catalogKindFilter === 'general'}
              onToggle={() => changeCatalogKind('general')}
              title={t('localModels.catalogKindGeneralHint')}
            />
            <CatKindChip
              kind="dedicated"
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
            <CatChip key={key} cat={key} pressed={catalogCat === key} onToggle={() => changeCatalogCat(key)} />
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
          {/* Provenance of the served table (ADR-0056): the committed seed, a
              revalidated snapshot, a pass in flight, or the newest failure over
              a still-served table. Revalidation runs in the gateway's
              background; this line is how the operator sees it happened. */}
          {catalogMeta && (() => {
            const when = catalogMeta.generatedAt ? new Date(catalogMeta.generatedAt).toLocaleString() : '';
            const state = catalogMeta.refreshing
              ? t('localModels.catalogSwrRefreshing')
              : catalogMeta.lastError
                ? t('localModels.catalogSwrError', { message: catalogMeta.lastError })
                : catalogMeta.source === 'snapshot'
                  ? t(catalogMeta.stale ? 'localModels.catalogSwrStale' : 'localModels.catalogSwrFresh', { when })
                  : t('localModels.catalogSwrSeed');
            return (
              <span
                className="catalog-toolbar-hint catalog-toolbar-swr"
                title={t('localModels.catalogSwrHint')}
                data-state={catalogMeta.lastError ? 'error' : catalogMeta.source}
              >
                {state}
              </span>
            );
          })()}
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
            {modelGroups.map(({ key, repo, family, rows: pairs, families }) => {
              // Single-open: the model card the operator picked (or the
              // query's first survivor) is the only body rendered below a
              // header.
              const open = openModel === key;
              const singleRepo = repo;
              const title = modelDisplayName(repo) || family.title;
              const layout = family.layout;
              const layoutLabel = layout.kind === 'gguf-inplace'
                ? t('localModels.catalogLayoutInplace', { arch: layout.arch ?? '—', mtp: String(layout.mtp ?? '—') })
                : layout.kind === 'shape-pack'
                  ? t('localModels.catalogLayoutShape', { component: layout.component, roles: layout.roles.join(' / ') })
                  : layout.kind === 'checkpoint'
                    ? t('localModels.catalogLayoutCheckpoint')
                    : t('localModels.catalogLayoutReady', { roles: layout.roles.join(' / ') });
              const attachments = singleRepo ? catalogAttachments(pairs) : [];
              const chosenAttachments = singleRepo ? selectedAttachments(singleRepo, attachments) : [];
              const sizes = pairs.map(({ model }) =>
                catalogBytes(model, selectedAttachments(model.repo, catalogAttachmentsOf(model))),
              );
              const chosenAttachmentBytes = attachments
                .filter((file) => chosenAttachments.includes(file.path))
                .reduce((sum, file) => sum + file.size, 0);
              const smallest = sizes.length > 0 ? fmtSize(Math.min(...sizes)) : '';
              const largest = sizes.length > 0 ? fmtSize(Math.max(...sizes)) : '';
              // Compare FORMATTED values so 119.2 GB – 119.2 GB folds to one.
              const sizeText = sizes.length === 0 ? '' : smallest === largest ? smallest : `${smallest} – ${largest}`;
              const speedRange = catalogSpeedRange(pairs, chosenAttachments, fitFor);
              return (
                <ModelCard
                  key={key}
                  repo={repo}
                  title={title}
                  titleAttr={[title, family.by, family.about, family.license, repo].filter(Boolean).join('\n') || undefined}
                  open={open}
                  onToggle={() => toggleModel(key)}
                  tags={[...new Set(families.flatMap((item) => catalogFamilyTags(item)))].map((tag) => (
                    <CatTag key={tag} cat={tag} />
                  ))}
                  infoTip={layoutLabel}
                  byline={repoOwner(repo) || family.by}
                  meta={sizeText || speedRange ? (
                    <>
                      {sizeText && <span title={t('localModels.catalogSizeHint')}>{sizeText}</span>}
                      {sizeText && speedRange && ' · '}
                      {speedRange && (
                        <SpeedRangeLabel
                          min={speedRange.min}
                          max={speedRange.max}
                          hint={t('localModels.estSpeedHintCatalog')}
                        />
                      )}
                    </>
                  ) : null}
                  hubUrl={`https://huggingface.co/${repo}`}
                >
                      {showCatalogDetails && (
                        <div className="catalog-family-about">
                          {singleRepo}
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
                        return groups.map((group) => (
                          <div className="catalog-size-group" key={group.key}>
                            {groups.length > 1 && (
                              <div className="catalog-size-group-head" title={group.hint}>
                                <span>{group.label}</span>
                                <span className="catalog-size-group-count">
                                  {t('localModels.catalogVariants', { n: group.rows.length })}
                                </span>
                              </div>
                            )}
                            {group.rows.map(({ family: rowFamily, model }) => {
                              const rowAttachments = singleRepo ? attachments : catalogAttachmentsOf(model);
                              return (
                                <EngineCatalogRow
                                  key={`${rowFamily.id}:${model.repo}:${model.id}`}
                                  core={core}
                                  family={rowFamily}
                                  model={model}
                                  attachments={rowAttachments}
                                  selected={selectedAttachments(model.repo, rowAttachments)}
                                  onOpenPicker={(picked) => openAttachmentPicker(model.repo, rowFamily, catalogAttachmentsOf(picked), picked)}
                                />
                              );
                            })}
                          </div>
                        ));
                      })()}
                      {singleRepo && attachments.length > 0 && (
                        <div className="hf-quant-footer">
                          <div className="hf-quant-companions">
                            {renderTransferProgress(`companions:${singleRepo}`, { showAsset: true }) ?? (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => openAttachmentPicker(singleRepo, family, attachments, null)}
                                title={t('localModels.companionsStandaloneHint')}
                              >
                                <Paperclip size={ICON_SIZE['sm']} />
                                <span>{t('localModels.companionsButton', { n: attachments.length })}</span>
                              </button>
                            )}
                            {chosenAttachments.length > 0 && (
                              <span className="hf-quant-total">
                                {t('localModels.companionsSelected', { n: chosenAttachments.length })} · {fmtSize(chosenAttachmentBytes)}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                </ModelCard>
              );
            })}
          </div>
        </div>
        {picker && (() => {
          // Two kinds of attachment share one picker: a drafter sidecar and a
          // vision pack/projector. Grouping states which is which, so a
          // `-MTP.strata` row is never mistaken for a second projector.
          const groups = [
            { key: 'drafter', label: t('localModels.companionDrafter'), files: picker.files.filter((file) => file.role === 'mtp') },
            { key: 'projector', label: t('localModels.companionProjector'), files: picker.files.filter((file) => file.role !== 'mtp') },
          ].filter((group) => group.files.length > 0);
          return (
          <Dialog
            title={t(picker.model ? 'localModels.companionsTitle' : 'localModels.companionsDownloadTitle')}
            subtitle={picker.model ? `${picker.model.id} · ${fmtSize(pickerTotal)}` : undefined}
            onClose={closeAttachmentPicker}
            closeLabel={t('common.close')}
            width={560}
            footerLeft={(
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPicker((current) => current == null ? current : { ...current, pending: [] })}
                disabled={picker.pending.length === 0}
              >
                {t('localModels.companionsClear')}
              </button>
            )}
            footerRight={(
              <>
                {pickerTotal > 0 && <span className="hf-quant-total">{fmtSize(pickerTotal)}</span>}
                <button type="button" className="btn" onClick={closeAttachmentPicker}>{t('common.cancel')}</button>
                {picker.model ? (
                  <button type="button" className="btn btn-primary" onClick={confirmAttachments}>
                    {t('localModels.modelDownload')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={confirmAttachments}
                    disabled={missingPending.length === 0}
                  >
                    {picker.pending.length > 0 && missingPending.length === 0
                      ? t('localModels.companionsAllDownloaded')
                      : t('localModels.companionsDownload', { n: missingPending.length })}
                  </button>
                )}
              </>
            )}
          >
            <div className="hf-companion-dialog">
              <p className="hf-companion-hint">
                {t(picker.model ? 'localModels.companionsHint' : 'localModels.companionsStandaloneHint')}
              </p>
              {groups.map((group) => (
                <div className="hf-companion-section" key={group.key}>
                  <div className="hf-companion-head">
                    <span>{group.label}</span>
                    <span>
                      {group.files.filter((file) => picker.pending.includes(file.path)).length} / {group.files.length}
                    </span>
                  </div>
                  <div className="hf-companion-list">
                    {group.files.map((file) => (
                      <label key={file.path} className="hf-companion-row" title={file.path}>
                        <input
                          type="checkbox"
                          checked={picker.pending.includes(file.path)}
                          onChange={() => toggleAttachment(file.path)}
                        />
                        <span className="hf-companion-name">{baseName(file.path)}</span>
                        <span className="hf-companion-tail">
                          {picker.local[file.path] === true && (
                            <span className="badge badge-success">{t('localModels.companionsOnDisk')}</span>
                          )}
                          <span className="hf-companion-size">{fmtSize(file.size)}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Dialog>
          );
        })()}
      </div>
    );
  };

  return renderCatalog();
};
