/**
 * One size of one engine catalog family, rendered on the shared QuantRow
 * anatomy. Copy and provenance stay behind the toolbar's details toggle: an
 * expanded family is a comparison table first.
 */
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { refusalPartName } from '../../lib/local-engine-verdict';
import type {
  LocalEngineCatalogFamily,
  LocalEngineCatalogFile,
  LocalEngineCatalogModel,
} from '../../lib/api';
import { Dialog } from '../../components/Dialog';
import { QuantRow } from './QuantRow';
import { activeFraction, catalogAnchor, catalogAttachmentsOf, catalogModelReadsPictures, catalogRoleGroups, fmtSize, quantBits } from './shared';
import type { MarketCore } from './useMarketCore';
import { ICON_SIZE } from '../../lib/icon-size';

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const FIT_LABEL = {
  gpu: 'fitGpu',
  split: 'fitSplit',
  ram: 'fitRam',
  toobig: 'fitTooBig',
} as const;

/** Rounded tokens/s for one catalog size, from the engine's declared figure
 *  or its own RAM plan. ONE formula for the row and the card-header range:
 *  a header that counted a size the row labels differently would be a second
 *  truth. */
export const catalogSpeed = (model: LocalEngineCatalogModel): { tps: number; badge: 'smooth' | 'run' | 'slow' } | null => {
  const declared = model.estTokPerSec != null && Number.isFinite(model.estTokPerSec) && model.estTokPerSec > 0
    ? model.estTokPerSec
    : null;
  if (declared != null) {
    const tps = Math.round(declared);
    return { tps, badge: tps >= 12 ? 'smooth' : tps >= 4 ? 'run' : 'slow' };
  }
  if (model.ramGb == null) return null;
  // `ramGb` is the ENGINE's system-RAM plan, so this uses the RAM bandwidth,
  // not the faster split/VRAM figure `speedForBytes` would pick from the same
  // footprint.
  const touchedGb = Math.max(0.3, model.ramGb * (activeFraction(model.repo) ?? 1));
  const tps = Math.max(1, Math.round(50 / touchedGb));
  return { tps, badge: tps >= 12 ? 'smooth' : tps >= 4 ? 'run' : 'slow' };
};

/** Bit width from a size id or its anchor filename. Engine ids carry vendor
 *  vocabulary (`UD-IQ2_XXS`, `3.0BIT`, `Compact`), so both are tried before
 *  giving up — the column must never invent a precision. */
const catalogBits = (id: string, anchorPath: string): number | null => {
  const direct = quantBits(id) ?? quantBits(baseName(anchorPath));
  if (direct != null) return direct;
  const named = /(\d+(?:\.\d+)?)\s*BIT/i.exec(id);
  return named ? Number(named[1]) : null;
};

/** The bytes one row fetches with the chosen attachment set: the required
 *  files always count, an attachment counts only when ticked. */
export const catalogBytes = (model: LocalEngineCatalogModel, selected: readonly string[]): number => {
  const attachments = catalogAttachmentsOf(model);
  const fixed = Math.max(0, model.downloadBytes - attachments.reduce((sum, file) => sum + file.size, 0));
  const picked = attachments
    .filter((file) => selected.includes(file.path))
    .reduce((sum, file) => sum + file.size, 0);
  return fixed + picked;
};

export const EngineCatalogRow: React.FC<{
  core: MarketCore;
  family: LocalEngineCatalogFamily;
  model: LocalEngineCatalogModel;
  /** Every attachment this repo's sizes offer (projectors, drafter sidecars,
   *  vision packs). */
  attachments: LocalEngineCatalogFile[];
  /** The attachment set the repo's downloads carry. */
  selected: string[];
  onOpenPicker: (model: LocalEngineCatalogModel) => void;
}> = ({ core, family, model, attachments, selected, onOpenPicker }) => {
  const { t, lang } = useI18n();
  const {
    catalogGates,
    catalogEngine,
    rowStates,
    fitFor,
    downloadCatalogModel,
    renderTransferProgress,
    renderTransferCell,
    renderInstalledCell,
    renderPreparingCell,
  } = core;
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
  // install link. A machine fact (`needs-nvidia`, an unverifiable `requires`
  // token) names a host property no click changes — same note, no jump.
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
  /** The files of this size grouped by role (`ple` table, `embd` embedding,
   *  `mtp` draft, `tokenizer`, …). Unknown roles still get one badge each;
   *  `vision` is left to the capability badge above, and `ple` is left to the
   *  shard dialog — the PLE sidecar is already one of the files the shard
   *  badge counts, and the dialog labels it. */
  const roleGroups = catalogRoleGroups(model);
  const roleLabel = (group: { role: string; key?: string }): string =>
    group.key ? t(`localModels.${group.key}`) : group.role.toUpperCase();
  const badgeRoleGroups = roleGroups.filter((group) => group.role !== 'vision' && group.role !== 'ple');
  const [filesOpen, setFilesOpen] = useState(false);
  /** The label of one file's role (`PLE 表`, `模型包`, …); an unroled file is
   *  the anchor or one of the weight shards. */
  const fileRoleLabel = (file: LocalEngineCatalogFile): string => {
    if (file.role) {
      const group = roleGroups.find((row) => row.role === file.role);
      return group ? roleLabel(group) : file.role.toUpperCase();
    }
    return file.path === anchor.path ? t('localModels.catalogFileAnchor') : t('localModels.catalogFileWeight');
  };
  const detailLine = [
    model.about,
    provenance,
    ...(dependencyNote ? [dependencyNote] : []),
    ...(model.minEngine ? [t('localModels.catalogMinEngine', { version: model.minEngine })] : []),
    ...(model.files.length > 1 ? [t('localModels.shardBadge', { n: model.files.length })] : []),
    ...badgeRoleGroups.map((group) => roleLabel(group)),
  ].filter(Boolean).join(' · ');
  const bytes = catalogBytes(model, selected);
  const footprint = model.ramGb != null ? model.ramGb * 1e9 : bytes;
  const projectorPath = model.mmproj?.path ?? null;
  const projectorSelected = projectorPath != null && selected.includes(projectorPath);
  /** This size's own optional files that are ticked (a vision pack, a drafter
   *  sidecar). `vision` is a family claim; this badge is about THIS row's
   *  download, so a deselected vision pack removes it. */
  const visionPicked = model.files.some((file) => file.role === 'vision' && selected.includes(file.path));
  const readsPictures = catalogModelReadsPictures(model) && (visionPicked || projectorSelected);
  const bits = catalogBits(model.id, anchor.path);
  const rawFit = fitFor(footprint);
  // `ramGb` is a SYSTEM-RAM plan, not a total footprint: a 24 GB plan that
  // exceeds VRAM is still a RAM placement, not a split placement. Keep the
  // capacity verdict (toobig/null) and label the rest as RAM.
  const fit = model.ramGb != null
    ? rawFit === 'toobig' ? 'toobig' : rawFit ? 'ram' : null
    : rawFit;
  const speed = catalogSpeed(model);
  const tooBig = fit === 'toobig';
  const fitLabel = fit ? t(`localModels.${FIT_LABEL[fit]}`) : undefined;
  const speedTitle = speed && catalogEngine
    ? [catalogEngine.name, fitLabel].filter(Boolean).join(' · ')
    : !speed && !tooBig && catalogEngine
      ? `${catalogEngine.name} · ${t('localModels.catalogNoSpeed')}`
      : fitLabel;
  const startDownload = () => {
    // Any attachment this size carries (a projector pin, a drafter sidecar, a
    // vision pack) opens the picker: the operator's remembered ticks apply to
    // THIS click, so a download never silently fetches bytes the picker could
    // have removed.
    if (catalogAttachmentsOf(model).some((file) => attachments.some((row) => row.path === file.path))) {
      onOpenPicker(model);
      return;
    }
    downloadCatalogModel(family, model);
  };
  return (
    <>
    <QuantRow
      bits={bits != null ? `${Number.isInteger(bits) ? bits : bits.toFixed(1)}-bit` : null}
      name={model.id}
      badges={(
        <>
          {model.ramGb != null && (
            <span className="badge hf-quant-badge" title={t('localModels.catalogRamHint')}>
              {t('localModels.catalogRam', { gb: model.ramGb })}
            </span>
          )}
          {readsPictures && (
            <span className="badge hf-quant-badge" title={t('localModels.catalogVisionHint')}>
              {t('localModels.catVision')}
            </span>
          )}
          {badgeRoleGroups.map((group) => (
            <button
              key={group.role}
              type="button"
              className="badge hf-quant-badge badge-btn"
              title={t('localModels.catalogRoleHint', {
                role: roleLabel(group),
                files: group.files.map((file) => file.path).join(', '),
              })}
              onClick={() => setFilesOpen(true)}
            >
              {roleLabel(group)}
              {group.files.length > 1 ? ` ×${group.files.length}` : ''}
            </button>
          ))}
          {model.files.length > 1 && (
            <button
              type="button"
              className="badge hf-quant-badge badge-btn"
              title={t('localModels.catalogFilesHint')}
              onClick={() => setFilesOpen(true)}
            >
              {t('localModels.shardBadge', { n: model.files.length })}
            </button>
          )}
        </>
      )}
      file={baseName(anchor.path)}
      details={core.showCatalogDetails ? (
        <>
          {model.about && (
            <span className="catalog-copy" style={{ flexBasis: '100%' }}>{model.about}</span>
          )}
          <span className="catalog-prov" style={{ flexBasis: '100%' }}>
            <span className="mono">{provenance}</span>
            {model.minEngine && <span> · {t('localModels.catalogMinEngine', { version: model.minEngine })}</span>}
            {model.files.length > 1 && <span> · {t('localModels.shardBadge', { n: model.files.length })}</span>}
            {roleGroups.map((group) => (
              <span key={group.role}> · {roleLabel(group)}: <span className="mono">{group.files.map((file) => file.path).join(', ')}</span></span>
            ))}
            {dependencyNote && <span> · {dependencyNote}</span>}
          </span>
        </>
      ) : undefined}
      size={fmtSize(bytes)}
      sizeTitle={t('localModels.catalogSizeHint')}
      speed={tooBig ? t('localModels.fitTooBig') : speed ? t('localModels.estSpeed', { n: speed.tps }) : '—'}
      speedTitle={speedTitle}
      speedTone={tooBig ? 'slow' : speed?.badge ?? 'none'}
      title={detailLine}
      wrapIdent
      action={(
        <>
          {dependencyNote && (
            <span className="catalog-dependency">
              {/* The glyph opens the WARNING group ("something is missing"),
                  then the note names it; when the gate named an installable
                  PART a quiet LINK jumps to its install button — not a
                  second button. The download control stays rightmost so the
                  column's primary action never moves, and every note is about
                  the LAUNCH, never the bytes, so the download beside it always
                  runs. */}
              <AlertTriangle size={ICON_SIZE['xs']} className="catalog-warn-icon" />
              <span className="catalog-dependency-note" title={dependencyNote}>{dependencyNote}</span>
              {/* An engine-level gate names no ASSET: the jump lands on the
                  engine's setup block, where its install control lives. */}
              {(gate?.part?.asset || gate?.code === 'engine-not-installed' || gate?.code === 'engine-too-old') && (
                <Link
                  to={enginesHref}
                  className="link-quiet"
                  title={t('localModels.catalogInstallDependencyHint')}
                >
                  <span>{t('localModels.catalogInstallDependency')}</span>
                  <ArrowRight size={ICON_SIZE['xs']} />
                </Link>
              )}
            </span>
          )}
          {renderTransferProgress(transferId) ?? (
            rowStates[`${model.repo}/${anchor.path}`] === 'preparing'
              ? renderPreparingCell()
              : rowStates[`${model.repo}/${anchor.path}`] === 'installed'
                ? renderInstalledCell(startDownload)
                : renderTransferCell(transferId, startDownload)
          )}
        </>
      )}
    />
    {filesOpen && (
      <Dialog
        title={t('localModels.catalogFilesTitle', { n: model.files.length })}
        subtitle={`${model.id} · ${fmtSize(model.downloadBytes)} · ${model.repo}`}
        onClose={() => setFilesOpen(false)}
        closeLabel={t('common.close')}
        width={680}
      >
        <div className="catalog-files-list">
          {model.files.map((file) => (
            <div key={file.path} className="catalog-file-row">
              <span className="badge hf-quant-badge">{fileRoleLabel(file)}</span>
              <div className="catalog-file-main">
                <span className="catalog-file-path">{file.path}</span>
                {file.sha256 && <span className="catalog-file-hash" title={file.sha256}>{file.sha256}</span>}
              </div>
              <span className="catalog-file-size">{fmtSize(file.size)}</span>
            </div>
          ))}
        </div>
      </Dialog>
    )}
    </>
  );
};
