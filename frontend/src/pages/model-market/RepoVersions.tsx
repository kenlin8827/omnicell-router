/**
 * One Hub repository's version ladder, rendered INSIDE an expanded market
 * card. Each size is its own download: no radio selection, no shared footer
 * button, so the ladder can be scanned top-down and the wanted quant clicked
 * where it sits.
 *
 * The dialog has TWO entry points with different semantics. Opened by a
 * size's download it asks which extras to carry ALONG ("download with the
 * weights"). Opened by the footer's extra-files button it downloads exactly
 * the ticked extras THEMSELVES — no weights, no registry row — and remembers
 * the selection so the next size's download carries it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Paperclip, RefreshCw } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { Dialog } from '../../components/Dialog';
import { InfoTip } from '../../components/InfoTip';
import { SPIN, fmtSize, pickDefaultFile, quantBits, useCooldownSeconds } from './shared';
import { QuantRow } from './QuantRow';
import type { LocalHfCompanionEntry, LocalHfFileEntry } from '../../lib/api';
import type { MarketCore } from './useMarketCore';
import { ICON_SIZE } from '../../lib/icon-size';

const FIT_LABEL = {
  gpu: 'fitGpu',
  split: 'fitSplit',
  ram: 'fitRam',
  toobig: 'fitTooBig',
} as const;

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** `…-00001-of-00002.gguf` under a "2 parts" badge reads like a FILE to pick, not
 *  a quant to install. The shard tail is dropped from the row text — the badge
 *  already says the set is split, and the tooltip lists every part. A lone
 *  shard (an incomplete upload is shown file by file) keeps its tail: there it
 *  IS the file's name. */
const rowFileName = (file: LocalHfFileEntry): string => {
  const name = baseName(file.path);
  return (file.shardCount ?? 1) > 1 ? name.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '') : name;
};

/** Hover text: the real path, then one line per shard — what a download will
 *  actually fetch, with each part's own size. */
const rowTitle = (file: LocalHfFileEntry): string => {
  const parts = file.parts;
  if (!parts || parts.length < 2) return file.path;
  return [file.path, ...parts.map((part, index) => `${index + 1}/${parts.length} · ${part.path} · ${fmtSize(part.size)}`)].join('\n');
};

/** `draft-dflash` + `…Q4_K_M.gguf` → `DFLASH · Q4_K_M`: the filename
 *  repeats the repo name, which the card header already carries. */
const drafterLabel = (file: LocalHfCompanionEntry): string => {
  const kind = (file.kind ?? '').replace(/^draft-/, '');
  const filename = baseName(file.path);
  const quant = filename.match(/(?:BF16|F16|F32|IQ\d+(?:_[A-Z0-9]+)*|Q\d+(?:_[A-Z0-9]+)*)/i)?.[0] ?? '';
  const tag = [kind, quant].filter(Boolean).join(' · ');
  return tag || filename;
};

/** Filename tokens that describe precision, not identity. */
const QUANT_TOKEN = /^(?:q\d.*|iq\d.*|bf16|f16|f32|gguf|imatrix|hf|of|\d{4,})$/;

const nameTokens = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !QUANT_TOKEN.test(token));

const sharedTokens = (a: readonly string[], b: readonly string[]): number => {
  const have = new Set(a);
  return b.reduce((n, token) => (have.has(token) ? n + 1 : n), 0);
};

/** Same precision with or without the `_M` / `_S` / `_L` tail (`Q5_K` ↔
 *  `Q5_K_M`) or Unsloth's `UD-` prefix: a size's defaults must follow the
 *  quant it actually carries. */
const sameQuant = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (!a || !b) return false;
  const left = a.toUpperCase().replace(/^UD-/, '');
  const right = b.toUpperCase().replace(/^UD-/, '');
  return left === right || left.startsWith(`${right}_`) || right.startsWith(`${left}_`);
};

/**
 * The companions that fit ONE size: per drafter kind the head with the most
 * shared name tokens, then the same quant, then the smaller file; one
 * projector under the same ranking (a BF16 weight defaults to the BF16
 * projector, otherwise the smallest). Predictable enough to be pre-checked,
 * never a silent "download everything".
 */
const matchingCompanionPaths = (
  file: LocalHfFileEntry,
  drafters: readonly LocalHfCompanionEntry[],
  projectors: readonly LocalHfCompanionEntry[],
): string[] => {
  const targetTokens = nameTokens(baseName(file.path));
  const best = (candidates: readonly LocalHfCompanionEntry[]): LocalHfCompanionEntry | undefined =>
    [...candidates].sort((a, b) => {
      const byName =
        sharedTokens(targetTokens, nameTokens(baseName(b.path))) -
        sharedTokens(targetTokens, nameTokens(baseName(a.path)));
      if (byName !== 0) return byName;
      const byQuant = Number(sameQuant(b.quant, file.quant)) - Number(sameQuant(a.quant, file.quant));
      if (byQuant !== 0) return byQuant;
      return (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER);
    })[0];

  const byKind = new Map<string, LocalHfCompanionEntry[]>();
  for (const drafter of drafters) {
    const kind = drafter.kind ?? '';
    byKind.set(kind, [...(byKind.get(kind) ?? []), drafter]);
  }
  const picks: LocalHfCompanionEntry[] = [];
  for (const head of byKind.values()) {
    const pick = best(head);
    if (pick) picks.push(pick);
  }
  const projector = best(projectors);
  if (projector) picks.push(projector);
  return picks.map((companion) => companion.path);
};

export const RepoVersions: React.FC<{ core: MarketCore; repo: string }> = ({ core, repo }) => {
  const { t } = useI18n();
  const {
    repoFiles,
    loadRepoFiles,
    companionsFor,
    selectedCompanionPaths,
    setCompanionPaths,
    companionInputs,
    downloadCompanions,
    checkCompanions,
    visibleFiles,
    speedForBytes,
    fitFor,
    downloadModel,
    renderDownloadCell,
    renderTransferProgress,
    compatEngine,
    compatEngines,
  } = core;

  const state = repoFiles[repo];
  const files = state?.files;
  const shown = files ? visibleFiles(files) : undefined;
  const rateLimitSeconds = useCooldownSeconds(state?.rateLimitedUntil);
  const cooling = state?.rateLimitedUntil != null && rateLimitSeconds > 0;
  const autoRetriedRef = useRef(false);
  useEffect(() => {
    autoRetriedRef.current = false;
  }, [repo]);
  useEffect(() => {
    const until = state?.rateLimitedUntil;
    if (!state?.error || until == null || autoRetriedRef.current) return;
    const delay = until - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => {
      if (autoRetriedRef.current) return;
      autoRetriedRef.current = true;
      void loadRepoFiles(repo, { keepStale: true });
    }, delay + 100);
    return () => clearTimeout(timer);
  }, [state?.error, state?.rateLimitedUntil, repo, loadRepoFiles]);
  // The Hub ladder's speed is a generic GGUF estimate, not any one engine's
  // plan. Once the operator narrows the list to a specific engine, that
  // estimate no longer answers the question: show "—" instead of a number
  // the selected engine never declared.
  const selectedEngine = compatEngines.find((engine) => engine.id === compatEngine) ?? null;

  // One flat ladder: rows with a quant label first (the size an operator
  // scans for), then whatever stayed unlabeled ("other") — smallest first
  // within each group. The Hub's folders are upload layout, so size, not
  // storage path, stays the scan axis; the preferred quant keeps its
  // "recommended" mark, not the top slot.
  const entries = [...(shown ?? [])].sort(
    (a, b) => Number(!a.quant) - Number(!b.quant) || a.size - b.size,
  );
  const best = entries.length > 1 ? pickDefaultFile(entries) : null;

  const companions = companionsFor(repo);
  const chosenPaths = new Set(selectedCompanionPaths(repo));
  // A drafter's own quant is independent of the target's; order the menu so
  // equivalent-precision rows sit together (kind, then the drafter's size)
  // instead of the tree's arbitrary upload order.
  const drafters = companions
    .filter((file) => file.role === 'drafter')
    .sort((a, b) => (a.kind ?? '').localeCompare(b.kind ?? '') || (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER));
  const projectors = companions
    .filter((file) => file.role === 'projector')
    .sort((a, b) => (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER));
  // Adapters are never pre-checked: a LoRA changes what the model answers, so
  // it rides only when the operator ticks it in this dialog.
  const loras = companions
    .filter((file) => file.role === 'lora')
    .sort((a, b) => (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER));
  // A control vector is steering data, not weights: it only works on a model
  // whose layer count it fits, and llama.cpp serves WITHOUT it when it does not
  // (no error). Never pre-checked for the same reason as a LoRA.
  const controls = companions
    .filter((file) => file.role === 'control')
    .sort((a, b) => (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER));
  const companionBytes = companions
    .filter((file) => chosenPaths.has(file.path))
    .reduce((sum, file) => sum + file.size, 0);

  /** The companion dialog: `file` is the size whose download opened it, or
   *  `null` when the extra-files button opened it on its own. */
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingFile, setPendingFile] = useState<LocalHfFileEntry | null>(null);
  /** The split size whose shard list the operator opened — the ladder's
   *  "N 个分片" badge is a button, same as the engine catalog's. */
  const [shardFile, setShardFile] = useState<LocalHfFileEntry | null>(null);
  const shardParts = shardFile
    ? shardFile.parts && shardFile.parts.length > 0
      ? shardFile.parts
      : [{ path: shardFile.path, size: shardFile.size, sha256: shardFile.sha256 }]
    : [];
  const [pendingPaths, setPendingPaths] = useState<string[]>([]);
  /** path → already on disk (verified); refilled on every open so the badge
   *  reflects the disk NOW, not the page load. A failed check stays empty. */
  const [localState, setLocalState] = useState<Record<string, boolean>>({});
  const dialogTokenRef = useRef(0);
  const pendingSet = new Set(pendingPaths);

  const openCompanionDialog = (file: LocalHfFileEntry | null) => {
    const token = ++dialogTokenRef.current;
    setPendingPaths(file ? matchingCompanionPaths(file, drafters, projectors) : selectedCompanionPaths(repo));
    setPendingFile(file);
    setLocalState({});
    setDialogOpen(true);
    void checkCompanions(repo, companions).then((local) => {
      if (dialogTokenRef.current === token) setLocalState(local);
    });
  };

  const closeCompanionDialog = () => {
    dialogTokenRef.current += 1;
    setDialogOpen(false);
    setPendingFile(null);
  };

  /** A size's download is one click UNLESS the repo ships extras: then the
   *  click asks which of them to carry, every time. */
  const requestDownload = (file: LocalHfFileEntry) => {
    if (companions.length === 0) {
      downloadModel(repo, file);
      return;
    }
    openCompanionDialog(file);
  };

  const toggleCompanion = (path: string) =>
    setPendingPaths((prev) => (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]));

  /** Projectors are alternates of ONE component: picking one replaces the
   *  current choice, clicking it again drops the projector. */
  const toggleProjector = (path: string) =>
    setPendingPaths((prev) => {
      const others = projectors.filter((file) => file.path !== path).map((file) => file.path);
      const rest = prev.filter((item) => !others.includes(item));
      return rest.includes(path) ? rest.filter((item) => item !== path) : [...rest, path];
    });

  // Only the files still MISSING count toward the confirm: a companion
  // already on disk is reused byte-for-byte, so it joins neither the figure
  // nor the file count — and a pick that is entirely on disk says so instead
  // of promising a download that would transfer nothing.
  const missingPending = pendingPaths.filter((path) => localState[path] !== true);
  const pendingBytes = companions
    .filter((file) => missingPending.includes(file.path))
    .reduce((sum, file) => sum + file.size, 0);
  // The weights are not part of the disk check: they always count.
  const pendingTotal = (pendingFile?.size ?? 0) + pendingBytes;
  const companionTransferId = `companions:${repo}`;

  const confirmCompanions = () => {
    const file = pendingFile;
    setCompanionPaths(repo, pendingPaths);
    closeCompanionDialog();
    if (file) downloadModel(repo, file, pendingPaths);
  };

  /** The footer button's confirm: download the ticked extras THEMSELVES (no
   *  weights) and remember the pick for the next size's download. */
  const confirmCompanionDownload = () => {
    setCompanionPaths(repo, pendingPaths);
    closeCompanionDialog();
    downloadCompanions(repo, companionInputs(repo, pendingPaths));
  };

  const renderRow = (file: LocalHfFileEntry, bestPath: string | null) => {
    const bits = quantBits(file.quant);
    const fit = fitFor(file.size);
    const speed = selectedEngine ? null : speedForBytes(repo, file.size);
    const tooBig = fit === 'toobig';
    const speedText = tooBig
      ? t('localModels.fitTooBig')
      : speed
        ? t('localModels.estSpeed', { n: speed.tps })
        : '—';
    return (
      <QuantRow
        key={file.path}
        bits={bits != null ? `${bits}-bit` : null}
        name={file.quant ?? t('localModels.quantOther')}
        badges={(
          <>
            {file.path === bestPath && <span className="badge badge-info hf-quant-badge">{t('localModels.quantBest')}</span>}
            {file.shardCount != null && file.shardCount > 1 && (
              <button
                type="button"
                className="badge hf-quant-badge badge-btn"
                title={t('localModels.catalogFilesHint')}
                onClick={() => setShardFile(file)}
              >
                {t('localModels.shardBadge', { n: file.shardCount })}
              </button>
            )}
          </>
        )}
        file={rowFileName(file)}
        size={fmtSize(file.size)}
        speed={speedText}
        speedTitle={selectedEngine && !tooBig
          ? `${selectedEngine.name} · ${t('localModels.catalogNoSpeed')}`
          : fit ? t(`localModels.${FIT_LABEL[fit]}`) : undefined}
        speedTone={tooBig ? 'slow' : speed?.badge ?? 'none'}
        title={rowTitle(file)}
        action={renderDownloadCell(repo, file, () => requestDownload(file))}
      />
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {state?.error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
          <span>{cooling ? t('localModels.rateLimited', { seconds: rateLimitSeconds }) : t('localModels.loadFailed')}</span>
          <InfoTip text={state.error} variant="warning" />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              autoRetriedRef.current = false;
              void loadRepoFiles(repo, { keepStale: true });
            }}
            disabled={state.loading || cooling}
          >
            <RefreshCw size={ICON_SIZE['xs']} />
            <span>{t('localModels.retry')}</span>
          </button>
        </div>
      )}
      {!files && !state?.error && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 4px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <Loader2 size={ICON_SIZE['xs']} style={SPIN} />
          <span>{t('localModels.filesLoading')}</span>
        </div>
      )}
      {files && files.length === 0 && companions.length === 0 && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNone')}</div>
      )}
      {files && files.length > 0 && shown?.length === 0 && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNoMatch')}</div>
      )}

      {shown && (shown.length > 0 || companions.length > 0) && (
        <>
          <div className="hf-quant-table">
            {entries.map((file) => renderRow(file, best))}
          </div>
          {/* A steering/adapter repo (control vectors, LoRA dumps) ships NO
              weights: the ladder is empty by construction. Saying so beats the
              "no matching files" line, which reads like a filter problem. */}
          {files && files.length === 0 && companions.length > 0 && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', padding: '4px 2px' }}>
              {t('localModels.companionsOnlyHint', { n: companions.length })}
            </div>
          )}
          {companions.length > 0 && (
            <div className="hf-quant-footer">
              <div className="hf-quant-companions">
                {renderTransferProgress(companionTransferId, { showAsset: true }) ?? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => openCompanionDialog(null)}
                    title={t('localModels.companionsStandaloneHint')}
                  >
                    <Paperclip size={ICON_SIZE['sm']} />
                    <span>{t('localModels.companionsButton', { n: companions.length })}</span>
                  </button>
                )}
                {chosenPaths.size > 0 && (
                  <span className="hf-quant-total">
                    {t('localModels.companionsSelected', { n: chosenPaths.size })} · {fmtSize(companionBytes)}
                  </span>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {dialogOpen && (
        <Dialog
          title={t(pendingFile ? 'localModels.companionsTitle' : 'localModels.companionsDownloadTitle')}
          subtitle={pendingFile ? `${baseName(pendingFile.path)} · ${fmtSize(pendingFile.size)}` : undefined}
          onClose={closeCompanionDialog}
          closeLabel={t('common.close')}
          width={560}
          footerLeft={(
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setPendingPaths([])}
              disabled={pendingPaths.length === 0}
            >
              {t('localModels.companionsClear')}
            </button>
          )}
          footerRight={(
            <>
              {pendingTotal > 0 && <span className="hf-quant-total">{fmtSize(pendingTotal)}</span>}
              <button type="button" className="btn" onClick={closeCompanionDialog}>
                {t('common.cancel')}
              </button>
              {pendingFile ? (
                <button type="button" className="btn btn-primary" onClick={confirmCompanions}>
                  {t('localModels.modelDownload')}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={confirmCompanionDownload}
                  disabled={missingPending.length === 0}
                >
                  {pendingPaths.length > 0 && missingPending.length === 0
                    ? t('localModels.companionsAllDownloaded')
                    : t('localModels.companionsDownload', { n: missingPending.length })}
                </button>
              )}
            </>
          )}
        >
          <div className="hf-companion-dialog">
            <p className="hf-companion-hint">
              {t(pendingFile ? 'localModels.companionsHint' : 'localModels.companionsStandaloneHint')}
            </p>
            {drafters.length > 0 && (
              <div className="hf-companion-section">
                <div className="hf-companion-head">
                  <span>{t('localModels.companionDrafter')}</span>
                  <span>{drafters.filter((file) => pendingSet.has(file.path)).length} / {drafters.length}</span>
                </div>
                <div className="hf-companion-list">
                  {drafters.map((file) => (
                    <label key={file.path} className="hf-companion-row" title={file.path}>
                      <input
                        type="checkbox"
                        checked={pendingSet.has(file.path)}
                        onChange={() => toggleCompanion(file.path)}
                      />
                      <span className="hf-companion-name">{drafterLabel(file)}</span>
                      <span className="hf-companion-tail">
                        {localState[file.path] === true && (
                          <span className="badge badge-success">{t('localModels.companionsOnDisk')}</span>
                        )}
                        <span className="hf-companion-size">{fmtSize(file.size)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {projectors.length > 0 && (
              <div className="hf-companion-section">
                <div className="hf-companion-head">
                  <span>{t('localModels.companionProjector')}</span>
                  <span>{projectors.filter((file) => pendingSet.has(file.path)).length} / {projectors.length}</span>
                </div>
                <div className="hf-companion-list">
                  {projectors.map((file) => (
                    <label key={file.path} className="hf-companion-row" title={file.path}>
                      <input
                        type="checkbox"
                        checked={pendingSet.has(file.path)}
                        onChange={() => toggleProjector(file.path)}
                      />
                      <span className="hf-companion-name">{baseName(file.path)}</span>
                      <span className="hf-companion-tail">
                        {localState[file.path] === true && (
                          <span className="badge badge-success">{t('localModels.companionsOnDisk')}</span>
                        )}
                        <span className="hf-companion-size">{fmtSize(file.size)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {loras.length > 0 && (
              <div className="hf-companion-section">
                <div className="hf-companion-head">
                  <span>{t('localModels.companionLora')}</span>
                  <span>{loras.filter((file) => pendingSet.has(file.path)).length} / {loras.length}</span>
                </div>
                <div className="hf-companion-list">
                  {loras.map((file) => (
                    <label key={file.path} className="hf-companion-row" title={file.path}>
                      <input
                        type="checkbox"
                        checked={pendingSet.has(file.path)}
                        onChange={() => toggleCompanion(file.path)}
                      />
                      <span className="hf-companion-name">{baseName(file.path)}</span>
                      <span className="hf-companion-tail">
                        {localState[file.path] === true && (
                          <span className="badge badge-success">{t('localModels.companionsOnDisk')}</span>
                        )}
                        <span className="hf-companion-size">{fmtSize(file.size)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {controls.length > 0 && (
              <div className="hf-companion-section">
                <div className="hf-companion-head">
                  <span>{t('localModels.companionControl')}</span>
                  <span>{controls.filter((file) => pendingSet.has(file.path)).length} / {controls.length}</span>
                </div>
                <div className="hf-companion-list">
                  {controls.map((file) => (
                    <label key={file.path} className="hf-companion-row" title={file.path}>
                      <input
                        type="checkbox"
                        checked={pendingSet.has(file.path)}
                        onChange={() => toggleCompanion(file.path)}
                      />
                      <span className="hf-companion-name">{baseName(file.path)}</span>
                      <span className="hf-companion-tail">
                        {localState[file.path] === true && (
                          <span className="badge badge-success">{t('localModels.companionsOnDisk')}</span>
                        )}
                        <span className="hf-companion-size">{fmtSize(file.size)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Dialog>
      )}

      {shardFile && (
        <Dialog
          title={t('localModels.catalogFilesTitle', { n: shardParts.length })}
          subtitle={`${shardFile.quant ?? rowFileName(shardFile)} · ${fmtSize(shardFile.size)} · ${repo}`}
          onClose={() => setShardFile(null)}
          closeLabel={t('common.close')}
          width={680}
        >
          <div className="catalog-files-list">
            {shardParts.map((part, index) => (
              <div key={part.path} className="catalog-file-row">
                <span className="badge hf-quant-badge">
                  {t('localModels.shardPartBadge', { i: index + 1, n: shardParts.length })}
                </span>
                <div className="catalog-file-main">
                  <span className="catalog-file-path">{part.path}</span>
                  {part.sha256 && <span className="catalog-file-hash" title={part.sha256}>{part.sha256}</span>}
                </div>
                <span className="catalog-file-size">{fmtSize(part.size)}</span>
              </div>
            ))}
          </div>
        </Dialog>
      )}
    </div>
  );
};
