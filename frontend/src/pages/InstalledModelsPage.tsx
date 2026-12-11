/**
 * Local Models — the local GGUF registry as its own page.
 *
 * Rows come from two sources: files downloaded through the marketplace
 * (repo = the HF id, lives under `<ocrHome>/models`) and files imported from
 * anywhere on this machine (repo `local-import`, registered in place — the
 * file is never copied, and removing the row keeps the file on disk). The
 * page lists both, totals the models-dir disk usage, and offers per-row
 * removal with a confirm dialog.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Eye, FolderOpen, FolderPlus, Hammer, HardDrive, Loader2, Pencil, Play, Power, PowerOff, Trash2 } from 'lucide-react';
import {
  api,
  type LocalBuildJob,
  type LocalImportSource,
  type LocalInstalledModel,
  type LocalModelSource,
  type LocalLibrarySource,
  type LocalEngineCatalogRow,
  type LocalModelsListResponse,
} from '../lib/api';
import { localModelDisplayName, localModelGatewayId } from '../lib/local-model';
import { matchesModelFamily, modelFamilyLabelById, UNKNOWN_FAMILY_FILTER } from '../lib/model-families';
import { liveLocalRunStates, localRunBadge, type LiveLocalRunState } from '../lib/local-run-badge';
import { engineRefusal } from '../lib/local-engine-verdict';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { SearchInput } from '../components/SearchInput';
import { ModelFamilyLogo } from '../components/ModelFamilyLogo';
import { ModelFamilyFilter } from '../components/ModelFamilyFilter';
import { Combobox } from '../components/Combobox';
import { Dialog } from '../components/Dialog';
import { FilePickerModal } from '../components/FilePickerModal';
import { Pagination } from '../components/Pagination';
import { SegGroup } from '../components/SegGroup';
import { formatTimestamp, fmtGiB } from '../lib/format';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Repo marker the backend stamps on imported rows (keep in sync with model-store). */
const IMPORT_REPO = 'local-import';

/** Every provenance a row can carry, in the filter's display order. */
const SOURCE_ORDER: LocalModelSource[] = ['download', 'huggingface', 'lmstudio', 'ollama', 'path'];

/** Installed rows are tall cards: page in dozens, like the combo list. */
const INSTALLED_PAGE_SIZE = 12;
const INSTALLED_PAGE_SIZES = [12, 24, 48];

/** i18n keys for the provenance labels — a map, not a built key, so the
 *  console i18n verifier can resolve every key statically. */
const SOURCE_LABEL_KEYS: Record<LocalModelSource, string> = {
  download: 'localModels.sourceDownload',
  huggingface: 'localModels.sourceHuggingFace',
  lmstudio: 'localModels.sourceLmStudio',
  ollama: 'localModels.sourceOllama',
  path: 'localModels.sourcePath',
};

/** A legacy row (written before provenance was stamped) falls back to the one
 *  fact it carries: an HF repo id means a gateway download, else an import.
 *  The backend backfills the real source at boot, so this is a write-failure
 *  fallback, never the normal answer. */
const modelSource = (model: LocalInstalledModel): LocalModelSource =>
  model.source ?? (model.repo === IMPORT_REPO ? 'path' : 'download');

/** One chip label per drafter. n-gram variants collapse to a single chip. */
function draftChipLabels(model: LocalInstalledModel, t: (key: string) => string): string[] {
  const choices = model.draftMatch?.choices;
  if (!choices) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const label = (value: string): string => {
    if (value === 'draft-simple') return t('localModels.runSpecDraftSimple');
    if (value === 'draft-eagle3') return 'EAGLE-3';
    if (value === 'draft-mtp' || value === 'mtp') return 'MTP';
    if (value === 'draft-dflash') return 'DFlash';
    if (value === 'draft-dflash2' || value === 'dflash2') return 'DFlash2';
    if (value === 'draft-dspark') return 'DSpark';
    if (value === 'draft-lilicorr') return 'LiliCorr';
    if (value.startsWith('ngram-')) return 'n-gram';
    return value;
  };
  for (const list of Object.values(choices)) {
    for (const value of list) {
      const text = label(value);
      if (seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

const fmtSize = (bytes: number): string => {
  if (bytes >= 1_073_741_824) return fmtGiB(bytes);
  return `${(bytes / 1_048_576).toFixed(0)} MB`;
};

/** Capability tags an engine may declare for a served model, and the copy the
 *  console renders. The vocabulary is the ENGINE's (ADR-0045) — a tag missing
 *  here is skipped, never guessed, so a newer engine can declare more without
 *  the console inventing a label for it. */
const CAPABILITY_CHIPS: Record<string, { label: string; hint: string }> = {
  vision: { label: 'localModels.capVision', hint: 'localModels.capVisionHint' },
};

/** Hard cap on row action buttons per line on a WIDE layout. Enforced by
 *  rendering explicit lines rather than relying on flex wrapping: the same tray
 *  width fits four short CJK labels but only three long German ones, so a
 *  width-based wrap would silently stop capping in some locales. Under the
 *  stacked (narrow) breakpoint the buttons share ONE line instead.
 *
 *  THREE is not arbitrary — it is the tray's fixed trio (Run · Enable/Disable ·
 *  Remove). Because the first line is then identical on every row, the tray's
 *  content width is identical too, so the provenance column never shifts; a
 *  fourth slot on line one makes the one row that has it wider and drags the
 *  whole column left. */
const ACTIONS_PER_LINE = 3;

const chunk = <T,>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** Matches the `.installed-row` stacking breakpoint in index.css. */
const STACKED_QUERY = '(max-width: 1080px)';

const useStackedRow = (): boolean => {
  const [stacked, setStacked] = useState(() => window.matchMedia(STACKED_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(STACKED_QUERY);
    const sync = (): void => setStacked(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return stacked;
};

/**
 * One engine's Pack build as a row button (ADR-0045 §9 — import → Pack → Run).
 * A not-runnable model's build is its primary action (rendered first, in the
 * primary style); a runnable model's build is an extra step that wraps onto the
 * tray's second line. Every label is the CURRENT wording at its natural width —
 * the tray is content-sized and right-aligned, so a wider label only grows the
 * tray leftwards instead of padding its buttons.
 */
const PackActionButton: React.FC<{
  /** Engine name — only when several engines need their own build. */
  label: string | null;
  building: boolean;
  primary?: boolean;
  onStart: () => void;
}> = ({ label, building, primary, onStart }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={primary ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
      style={{ flexShrink: 0 }}
      disabled={building}
      title={t('localModels.modelPackAction')}
      onClick={onStart}
    >
      {building ? <Loader2 size={12} style={SPIN} /> : <Hammer size={12} />}
      <span>{label ?? (building ? t('localModels.runBuilding') : t('localModels.packAction'))}</span>
    </button>
  );
};

export const InstalledModelsPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  /** Stacked layout (the CSS breakpoint): actions share one line there instead
   *  of being capped per line. */
  const stacked = useStackedRow();
  const actionsPerLine = stacked ? Number.MAX_SAFE_INTEGER : ACTIONS_PER_LINE;
  const [installed, setInstalled] = useState<LocalModelsListResponse | null>(null);
  /** Engine catalog, for display names + which engines take a launch profile
   *  (ADR-0045: this page names no engine). */
  const [engines, setEngines] = useState<LocalEngineCatalogRow[]>([]);
  const [loading, setLoading] = useState(true);
  /** Import dialog (Path escape hatch, or a known library). */
  const [importOpen, setImportOpen] = useState(false);
  const [importSource, setImportSource] = useState<LocalImportSource>('path');
  const [importPath, setImportPath] = useState('');
  const [libraries, setLibraries] = useState<LocalLibrarySource[]>([]);
  const [librariesLoading, setLibrariesLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [detectingDrafts, setDetectingDrafts] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** Engine build jobs (ADR-0045 §9) — a building one spins the row's Pack button. */
  const [builds, setBuilds] = useState<LocalBuildJob[]>([]);
  /** Live runs, for the "Running" chip on the model that owns one — the row's
   *  Run action stays a link to the run page, so without this chip a serving
   *  model reads exactly like an idle one. */
  const [liveRuns, setLiveRuns] = useState<Map<string, LiveLocalRunState>>(() => new Map());
  /** Client-side filter for the model list (filename / repo / quant). */
  const [query, setQuery] = useState('');
  /** Status filter: all / enabled / disabled (the enable-disable switch). */
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  /** Source filter: '' = every provenance; otherwise the row's origin. */
  const [sourceFilter, setSourceFilter] = useState<LocalModelSource | ''>('');
  /** Family filter: the recognized bloodline of a row (unknown rows stay under all). */
  const [familyFilter, setFamilyFilter] = useState('');
  /** Client-side paging over the FILTERED registry: the list is one read, so
   *  a page is a display slice, never a query (ADR-0043). */
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(INSTALLED_PAGE_SIZE);
  const [toggling, setToggling] = useState<string | null>(null);
  /** Inline rename state (ADR-0044 §7): the row being named + the draft.
   *  Every row HAS a name, so opening prefills the current one; saving an empty
   *  draft RESETS to the automatically derived name (never a nameless record —
   *  the displayed name and the registered id tail are one token). */
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  /** Ids of jobs SEEN mid-build; their exit is what triggers the verdict refresh. */
  const buildingRef = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    try {
      setInstalled(await api.getLocalModels());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const refreshBuilds = useCallback(async () => {
    try {
      const data = await api.listLocalBuilds();
      setBuilds(data.jobs);
    } catch {
      // A transient poll failure keeps the previous view.
    }
  }, []);

  const refreshRuns = useCallback(async () => {
    try {
      const data = await api.listLocalRuns();
      const next = liveLocalRunStates(data.runs);
      setLiveRuns((prev) => {
        if (prev.size === next.size && [...prev].every(([id, state]) => next.get(id) === state)) return prev;
        return next;
      });
    } catch {
      // A transient poll failure keeps the previous view.
    }
  }, []);

  useEffect(() => {
    void refresh();
    void api.getLocalEngines().then((res) => setEngines(res.engines)).catch(() => undefined);
    void refreshBuilds();
    void refreshRuns();
  }, [refresh, refreshBuilds, refreshRuns]);

  // The run list gets a steady slow beat: a launch made on the run page (or in
  // another tab) has to turn this page's Run action into a "Running" row
  // without a reload, and the read is one registry file.
  useEffect(() => {
    const timer = setInterval(() => void refreshRuns(), 10_000);
    return () => clearInterval(timer);
  }, [refreshRuns]);

  // Poll while any build is live.
  useEffect(() => {
    if (!builds.some((b) => b.status === 'building')) return;
    const timer = setInterval(() => void refreshBuilds(), 2000);
    return () => clearInterval(timer);
  }, [builds, refreshBuilds]);

  // A finished build flipped the model's verdict server-side (rescanModelMeta):
  // refresh the rows so the Pack button becomes the Run button.
  useEffect(() => {
    const seen = buildingRef.current;
    for (const job of builds) {
      if (job.status === 'building') {
        seen.add(job.id);
        continue;
      }
      if (!seen.has(job.id)) continue;
      seen.delete(job.id);
      if (job.status === 'done') toast.success(t('localModels.packDone'));
      else toast.error(job.error || t('localModels.runBuildFailed'));
      void refresh();
    }
  }, [builds, refresh, toast, t]);

  /** Pack from the models page (ADR-0045 §9): the engine builds the launch
   *  input it derived as missing (the pack); Run stays a separate
   *  click that appears once the rescan flips the verdict. */
  const startPack = async (model: LocalInstalledModel, engineId: string) => {
    const result = await api.startLocalBuild({ modelId: model.id, engine: engineId });
    if (result.status !== 'ok' || !result.job) {
      toast.error(result.message || t('localModels.runBuildFailed'));
      return;
    }
    toast.success(t('localModels.packStarted'));
    await refreshBuilds();
  };

  const engineName = useCallback(
    (id: string): string => engines.find((engine) => engine.id === id)?.name ?? id,
    [engines]
  );


  const removeModel = async (model: LocalInstalledModel) => {
    // Downloaded rows delete the weights from disk (shards, packs and
    // sidecars go with the anchor) — a destructive action that deserves the
    // danger styling and an explicit cost statement. Imported rows only
    // unregister: the file is the user's own and is never touched, so a
    // plain confirmation states what actually happens instead of scaring.
    const imported = model.repo === IMPORT_REPO;
    const ok = await confirmDialog({
      title: t('localModels.modelRemoveConfirmTitle'),
      description: imported
        ? `${model.filename} · ${fmtSize(model.size)}\n${t('localModels.modelRemoveImportedBody')}`
        : `${model.filename} · ${fmtSize(model.size)}\n${t('localModels.modelRemoveBody')}`,
      confirmLabel: t('localModels.modelRemove'),
      danger: !imported,
    });
    if (!ok) return;
    const result = await api.removeLocalModel(model.id);
    if (result.status === 'ok') {
      toast.success(t('localModels.modelRemoved'));
      void refresh();
    } else {
      toast.error(result.message || t('localModels.modelDownloadFailed'));
    }
  };

  const models = installed?.models ?? [];
  /** AND-axis shared by the list and its counts: '' accepts every provenance. */
  const matchesSource = (m: LocalInstalledModel): boolean =>
    sourceFilter === '' || modelSource(m) === sourceFilter;
  /** AND-axis shared by the list and its counts: '' accepts every family. */
  const matchesFamily = (m: LocalInstalledModel): boolean =>
    matchesModelFamily(m, familyFilter);
  // Filter over every field a row shows — filename, model name, repo,
  // quant and the header name — so a pasted model name lands on its whole
  // quant family. The status, source and family filters are ANDs on top of it.
  const visibleModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    const byStatus = (m: LocalInstalledModel): boolean =>
      statusFilter === 'all' || (statusFilter === 'disabled') === (m.enabled === false);
    const byQuery = (m: LocalInstalledModel): boolean =>
      `${m.filename} ${m.name ?? ''} ${m.repo} ${m.quant ?? ''} ${m.meta?.name ?? ''}`.toLowerCase().includes(q);
    return models.filter((m) => byStatus(m) && matchesSource(m) && matchesFamily(m) && byQuery(m));
  }, [models, query, statusFilter, sourceFilter, familyFilter]);
  // A family can disappear when a row is removed (or a refresh lands); drop a
  // stale selection rather than leaving an empty list with no matching option.
  useEffect(() => {
    if (familyFilter && !models.some((m) => matchesModelFamily(m, familyFilter))) setFamilyFilter('');
  }, [models, familyFilter]);
  useEffect(() => {
    setPage(1);
  }, [query, statusFilter, sourceFilter, familyFilter]);
  const pageCount = Math.max(1, Math.ceil(visibleModels.length / pageSize));
  /** Clamp: a refresh or a deletion can shrink the list under the current
   *  page before the pager's own self-heal effect runs. */
  const safePage = Math.min(page, pageCount);
  const pagedModels = useMemo(
    () => visibleModels.slice((safePage - 1) * pageSize, safePage * pageSize),
    [visibleModels, safePage, pageSize],
  );
  /** The row list owns the scroll; a new page or a re-scoped filter must
   *  start at its top, or a deep scroll would hide the new slice's first
   *  rows behind the toolbar. */
  const listScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [safePage, pageSize, query, statusFilter, sourceFilter, familyFilter]);
  const sourceCounts = useMemo(() => {
    const counts = new Map<LocalModelSource, number>();
    for (const model of models) {
      const source = modelSource(model);
      counts.set(source, (counts.get(source) ?? 0) + 1);
    }
    return counts;
  }, [models]);
  /** Offer the source filter only when the list spans more than one origin:
   *  a registry of pure downloads needs no dead control (same rule as the
   *  model-type filter on the Models page). */
  const sourceOptions = SOURCE_ORDER.filter((source) => (sourceCounts.get(source) ?? 0) > 0);
  const disabledCount = useMemo(
    () => models.filter((m) => m.enabled === false && matchesSource(m) && matchesFamily(m)).length,
    [models, sourceFilter, familyFilter]
  );
  /** The All chip counts every model matching the SEARCH, source and family,
   *  not the current status filter (under "Disabled" the old code showed the
   *  disabled count). */
  const allCount = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) =>
      (sourceFilter === '' || modelSource(m) === sourceFilter) &&
      matchesModelFamily(m, familyFilter) &&
      `${m.filename} ${m.name ?? ''} ${m.repo} ${m.quant ?? ''} ${m.meta?.name ?? ''}`.toLowerCase().includes(q)
    ).length;
  }, [models, query, sourceFilter, familyFilter]);

  /** Enable / disable one model. A disabled model leaves the run picker and
   *  the gateway catalog (the pool refresh re-lists it out); re-enabling
   *  restores both. A model with a live run is refused by the backend. */
  const toggleEnabled = async (model: LocalInstalledModel) => {
    if (toggling) return;
    setToggling(model.id);
    try {
      // Send the OPPOSITE of the current state: `enabled === false` means
      // "currently disabled, enable it"; an absent field means enabled, so
      // the same expression flips it to disable.
      const result = await api.setLocalModelEnabled(model.id, model.enabled === false);
      if (result.status !== 'ok' || !result.model) {
        toast.error(result.message || t('localModels.modelToggleFailed'));
        return;
      }
      const updated = result.model;
      setInstalled((prev) =>
        prev ? { ...prev, models: prev.models.map((m) => (m.id === updated.id ? updated : m)) } : prev
      );
      toast.success(
        updated.enabled === false
          ? t('localModels.modelDisabledToast', { name: localModelDisplayName(updated) })
          : t('localModels.modelEnabledToast', { name: localModelDisplayName(updated) })
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setToggling(null);
    }
  };

  /** Save (or RESET, on an empty draft, to the automatically derived name) the
   *  name of one row. The backend answer carries the re-registered gateway id
   *  and the config spots that still reference the OLD id (tier rules / combos /
   *  key access / settings) — the rename is applied, the references are a loud
   *  warning, never a silent rewrite (ADR-0044 §7). */
  const saveRename = async (model: LocalInstalledModel) => {
    if (renaming) return;
    setRenaming(true);
    try {
      const result = await api.setLocalModelName(model.id, renameDraft.trim());
      if (result.status !== 'ok' || !result.model) {
        toast.error(result.message || t('localModels.modelNameFailed'));
        return;
      }
      const updated = result.model;
      setInstalled((prev) =>
        prev ? { ...prev, models: prev.models.map((m) => (m.id === updated.id ? updated : m)) } : prev
      );
      setRenameId(null);
      const refs = result.references ?? [];
      if (refs.length > 0 && result.previousGatewayId && result.previousGatewayId !== result.gatewayId) {
        toast.info(
          t('localModels.modelNameRefsWarning', {
            n: refs.length,
            from: result.previousGatewayId,
            to: result.gatewayId ?? '',
          })
        );
      } else {
        toast.success(t('localModels.modelNameSaved'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRenaming(false);
    }
  };

  const refreshLibraries = useCallback(async () => {
    setLibrariesLoading(true);
    try {
      const res = await api.listLocalLibraries();
      setLibraries(res.libraries);
    } catch {
      setLibraries([]);
    } finally {
      setLibrariesLoading(false);
    }
  }, []);

  /** Open the import dialog; probe libraries only on open. */
  const openImportDialog = () => {
    setImportOpen(true);
    void refreshLibraries();
  };
  /** Dismissal paths yield to the layers above: an active import keeps the
   *  dialog up (progress and the result land here), and the file picker owns
   *  Escape while it is open (its own listener closes only the picker). */
  const closeImportDialog = () => {
    if (importing || pickerOpen) return;
    setImportOpen(false);
  };

  const selectedLibrary = libraries.find((row) => row.id === importSource) ?? null;

  /** Import one .gguf file / folder, or every unit from a known library. */
  const runImport = async () => {
    if (importing) return;
    if (importSource === 'path' && !importPath.trim()) return;
    if (importSource !== 'path' && (!selectedLibrary?.present || selectedLibrary.modelCount <= 0)) return;
    setImporting(true);
    try {
      const result = await api.importLocalModels(importPath.trim(), importSource);
      if (result.imported.length > 0) {
        toast.success(t('localModels.importDone', { n: result.imported.length }));
        setImportOpen(false);
        setImportPath('');
        setImportSource('path');
        void refresh();
      } else if (result.skipped > 0) {
        toast.info(t('localModels.importDuplicate'));
      } else {
        toast.error(result.errors[0] || t('localModels.importNoneFound'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const detectDrafts = async () => {
    if (detectingDrafts) return;
    setDetectingDrafts(true);
    try {
      await api.detectModelDrafts();
      await refresh();
      toast.success(t('localModels.installedDraftsDone'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDetectingDrafts(false);
    }
  };

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'var(--text-lg)', fontWeight: 700 }}>{t('localModels.installedTitle')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            {installed && installed.diskUsageBytes > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <HardDrive size={12} />
                {t('localModels.diskUsage')}: {fmtSize(installed.diskUsageBytes)}
              </span>
            )}
            {installed && installed.partialBytes > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <HardDrive size={12} />
                {t('localModels.partialBytes', { size: fmtSize(installed.partialBytes) })}
              </span>
            )}
            <button className="btn btn-sm" style={{ flexShrink: 0 }} disabled={detectingDrafts} onClick={() => void detectDrafts()}>
              {detectingDrafts && <Loader2 size={12} style={SPIN} />}
              <span>{t('localModels.runSpecDetect')}</span>
            </button>
            <button className="btn btn-sm btn-primary" style={{ flexShrink: 0 }} onClick={openImportDialog}>
              <FolderPlus size={13} />
              <span>{t('localModels.importAction')}</span>
            </button>
          </div>
        </div>

        {loading ? (
          /* The shell above (title, actions) is already live:
             only the list waits for the registry read, and it says so instead
             of holding the whole page hostage to a slow scan. */
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={13} style={SPIN} />
            <span>{t('localModels.installedLoading')}</span>
          </div>
        ) : models.length === 0 ? (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.installedNone')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
            {/* Source filter leads the row: on this page provenance is the
                first question ("where did this come from"), and it only
                appears once the registry spans more than one origin. The
                family axis follows (also only when it has something to
                separate), then search (it grows) and the enable/disable
                chips. */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              {sourceOptions.length > 1 && (
                <Combobox
                  style={{ fontSize: 'var(--text-sm)', width: 190, cursor: 'pointer' }}
                  value={sourceFilter}
                  onChange={(v) => setSourceFilter(v as LocalModelSource | '')}
                  clearable
                  options={[
                    { value: '', label: t('localModels.sourceAll') },
                    ...sourceOptions.map((source) => ({
                      value: source,
                      label: t(SOURCE_LABEL_KEYS[source]),
                      meta: `(${sourceCounts.get(source) ?? 0})`,
                    })),
                  ]}
                />
              )}
              <ModelFamilyFilter
                items={models}
                value={familyFilter}
                onChange={setFamilyFilter}
                allLabel={t('localModels.familyAll')}
                otherLabel={t('localModels.familyOther')}
                style={{ width: 170 }}
              />
              <SearchInput value={query} onChange={setQuery} placeholder={t('localModels.installedSearchPlaceholder')} style={{ flex: '1 1 240px', maxWidth: 360 }} />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {(['all', 'enabled', 'disabled'] as const).map((status) => (
                  <button
                    key={status}
                    type="button"
                    className="btn btn-sm"
                    aria-pressed={statusFilter === status}
                    onClick={() => setStatusFilter(status)}
                    style={statusFilter === status ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
                  >
                    {status === 'all' && (
                      <span>{t('localModels.statusAll')}{disabledCount > 0 ? ` (${allCount})` : ''}</span>
                    )}
                    {status === 'enabled' && <span>{t('localModels.statusEnabled')}</span>}
                    {status === 'disabled' && (
                      <span>{t('localModels.statusDisabled')}{disabledCount > 0 ? ` (${disabledCount})` : ''}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
            {/* Rows own the scroll: the header, the filter toolbar above and
                the pager below stay put while the list itself scrolls. The
                pane never scrolls, so the pager cannot be scrolled away. */}
            <div ref={listScrollRef} style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflowY: 'auto' }}>
            {visibleModels.length === 0 ? (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {familyFilter
                  ? t('localModels.familyEmpty', {
                    family: familyFilter === UNKNOWN_FAMILY_FILTER
                      ? t('localModels.familyOther')
                      : modelFamilyLabelById(familyFilter),
                  })
                  : t('localModels.installedSearchEmpty')}
              </div>
            ) : null}
            {pagedModels.map((model) => {
              /* Family-locked engines that CANNOT serve yet: the family match
                 is what makes them worth offering, the `?` names the gap
                 (ADR-0045 §8). A serving engine is already named by the
                 runnable badges — rendering it here too would duplicate it.
                 A disabled engine is skipped outright: the cached verdicts
                 were derived under whatever switch state held at scan time
                 (a flip never rescans — the backend refuses the work anyway),
                 so the catalog's `enabled` flag is the live half of the
                 verdict. */
              const gapEngines = engines.filter((engine) => {
                if (engine.enabled === false) return false;
                const verdict = model.meta?.engines?.[engine.id];
                return verdict?.family === true && verdict.serves !== true;
              });
              /* Capability tags are the ENGINE's declaration (ADR-0045): the row
                 chips the union over the engines that CAN serve the file, and
                 the tooltip names the declaring engines. Nothing is inferred
                 from the filename — a projector the engine does not pair with
                 these weights declares nothing, so no badge is earned. */
              const capabilities = new Map<string, string[]>();
              for (const engine of engines) {
                if (engine.enabled === false) continue;
                const verdict = model.meta?.engines?.[engine.id];
                if (verdict?.serves !== true) continue;
                for (const tag of verdict.capabilities ?? []) {
                  capabilities.set(tag, [...(capabilities.get(tag) ?? []), engine.name]);
                }
              }
              /* Action tray inputs: what the row can do, and what it still has
                 to build first (ADR-0045 §9 — import → Pack → Run). A model
                 that already RUNS can still be `preparable` (a draft
                 layer, ~2× decode): that build rides the second line, so the
                 difference in speed is visible and finable instead of silent.
                 `runnable`/`packable` read the cached verdicts through the
                 catalog's enabled filter (a flip never rescans). */
              const runnableEngines = (model.meta?.runnable ?? []).filter(
                (id) => engines.find((engine) => engine.id === id)?.enabled !== false,
              );
              const runnable = runnableEngines.length > 0;
              const liveState = liveRuns.get(model.id);
              const liveChip = localRunBadge(liveState, t);
              const hasBadges =
                !!liveChip.badge ||
                !!model.quant ||
                runnableEngines.length > 0 ||
                !!model.meta?.moe ||
                gapEngines.length > 0 ||
                capabilities.size > 0;
              const packable = engines.filter((engine) => {
                if (engine.enabled === false) return false;
                const verdict = model.meta?.engines?.[engine.id];
                return verdict?.buildable === true || verdict?.preparable === true;
              });
              /* A not-runnable model's Pack build IS its primary action, so it
                 leads the tray; a runnable model's Pack build is an extra step
                 and rides the second line. */
              const primaryPack = runnable ? null : packable[0] ?? null;
              const trailingPacks = runnable ? packable : packable.slice(1);
              /* The tray's buttons in visual order; `chunk` below enforces the
                 three-per-line cap, so this is the whole action list. */
              const rowActions: React.ReactNode[] = [
                /* Navigation only: the row lands on the run page with the
                   model preselected, and the LAUNCH stays an explicit click
                   there (the planner's automatic parameter set is already the
                   default, so nothing is lost by the extra step). The button
                   is FIXED on every row and states WHY it cannot be clicked:
                   a DISABLED model points at the enable switch (the run page's
                   picker omits it), and a NOT-RUNNABLE model has no engine to
                   serve it yet — its Pack build (or an engine install) is the
                   forward path, so the tip names that instead of vanishing.
                   Both render as non-links: a keyboard user must not be able
                   to activate a path the mouse cannot. */
                model.enabled === false ? (
                  <span
                    key="run"
                    className="btn btn-sm btn-primary"
                    aria-disabled="true"
                    style={{ textDecoration: 'none', opacity: 0.5, cursor: 'not-allowed' }}
                    title={t('localModels.modelDisabledHint')}
                  >
                    <Play size={12} />
                    <span>{t('localModels.runAction')}</span>
                  </span>
                ) : runnable ? (
                  <Link
                    key="run"
                    to={`/local-run?model=${encodeURIComponent(model.id)}`}
                    className="btn btn-sm btn-primary"
                    style={{ textDecoration: 'none' }}
                  >
                    <Play size={12} />
                    <span>{t('localModels.runAction')}</span>
                  </Link>
                ) : (
                  <span
                    key="run"
                    className="btn btn-sm btn-primary"
                    aria-disabled="true"
                    style={{ textDecoration: 'none', opacity: 0.5, cursor: 'not-allowed' }}
                    title={t('localModels.runNotRunnableHint')}
                  >
                    <Play size={12} />
                    <span>{t('localModels.runAction')}</span>
                  </span>
                ),
                primaryPack ? (
                  <PackActionButton
                    key="pack-primary"
                    label={packable.length > 1 ? engineName(primaryPack.id) : null}
                    building={builds.some(
                      (b) => b.modelId === model.id && b.engine === primaryPack.id && b.status === 'building'
                    )}
                    primary
                    onStart={() => void startPack(model, primaryPack.id)}
                  />
                ) : null,
                <button
                  key="toggle"
                  type="button"
                  className="btn btn-sm"
                  style={{ flexShrink: 0 }}
                  title={
                    model.enabled === false
                      ? t('localModels.modelEnableAction')
                      : t('localModels.modelDisableAction')
                  }
                  disabled={toggling === model.id}
                  onClick={() => void toggleEnabled(model)}
                >
                  {toggling === model.id ? <Loader2 size={12} style={SPIN} /> : model.enabled === false ? <Power size={12} /> : <PowerOff size={12} />}
                  <span>{model.enabled === false ? t('localModels.modelEnable') : t('localModels.modelDisable')}</span>
                </button>,
                <button
                  key="remove"
                  type="button"
                  className="btn btn-sm installed-row-remove"
                  style={{ flexShrink: 0 }}
                  title={t('localModels.modelRemoveConfirmTitle')}
                  onClick={() => void removeModel(model)}
                >
                  <Trash2 size={12} />
                  <span>{t('localModels.modelRemove')}</span>
                </button>,
                ...trailingPacks.map((engine) => (
                  <PackActionButton
                    key={`pack-${engine.id}`}
                    label={packable.length > 1 ? engineName(engine.id) : null}
                    building={builds.some(
                      (b) => b.modelId === model.id && b.engine === engine.id && b.status === 'building'
                    )}
                    onStart={() => void startPack(model, engine.id)}
                  />
                )),
              ].filter(Boolean) as React.ReactNode[];
              return (
              <div key={model.id} className="sub-card installed-row">
                <div className="installed-row-main">
                  <ModelFamilyLogo
                    name={localModelDisplayName(model)}
                    repo={model.repo}
                    filename={model.filename}
                    metaName={model.meta?.name}
                    metaArch={model.meta?.arch}
                    size={36}
                  />
                  <div className="installed-row-body">
                  {renameId === model.id ? (
                    /* Inline rename (ADR-0044 §7): Enter saves, Escape cancels.
                       The draft starts at the current name (never blank); an
                       empty value resets to the automatically derived name. */
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveRename(model);
                        if (e.key === 'Escape') setRenameId(null);
                      }}
                    >
                      <input
                        className="input"
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        placeholder={t('localModels.modelNamePlaceholder')}
                        spellCheck={false}
                        style={{ flex: '1 1 180px', minWidth: 0, height: 28, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}
                      />
                      <button className="btn btn-sm btn-primary" style={{ flexShrink: 0 }} disabled={renaming} onClick={() => void saveRename(model)}>
                        {renaming ? <Loader2 size={12} style={SPIN} /> : <span>{t('localModels.modelNameSave')}</span>}
                      </button>
                      <button className="btn btn-sm" style={{ flexShrink: 0 }} disabled={renaming} onClick={() => setRenameId(null)}>
                        <span>{t('common.cancel')}</span>
                      </button>
                    </div>
                  ) : (
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                    {/* The title IS the model name (ADR-0044 §7), and that name
                        is also the registered gateway id tail (`local/<name>`,
                        shown on hover): the two planes can never disagree
                        because there is only one token. The file moves to the
                        tertiary line below at all times.
                        Never ellipsized: GGUF names carry their identity in the
                        tail (quant, shard, size), so the full token wraps
                        instead of hiding the part that tells two files apart. */}
                    <span
                      style={{ fontSize: 'var(--text-sm)', fontWeight: 600, fontFamily: 'var(--font-mono)', flex: '0 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}
                      title={localModelGatewayId(model)}
                    >
                      {localModelDisplayName(model)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ flexShrink: 0, minHeight: 0, padding: '1px 6px' }}
                      title={t('localModels.modelNameAction')}
                      onClick={() => {
                        setRenameId(model.id);
                        // Prefill the current name — the display identity is
                        // exactly the token a client addresses.
                        setRenameDraft(localModelDisplayName(model));
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                  </div>
                  )}
                  {/* The file is its own tertiary line (ADR-0044 §7): the name
                      owns the title spot, and folding the file into the
                      source/size/date line would make it run long. Wraps rather
                      than truncates — the quant suffix lives at the end of the
                      filename. Hover still shows the full path. */}
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }} title={model.filePath}>
                    {model.filename}
                  </div>
                  {/* Capability chips, inline in the info block (quant / which
                      engines can serve it / MoE). They used to sit in their own
                      status column, but the only true STATE it carried — the
                      "disabled" badge — duplicated the action button, so the
                      column went away and the capability facts moved here. */}
                  {hasBadges && (
                    <div className="installed-row-chips">
                      {/* Live state FIRST: it is the one chip that changes, and
                          it says whether the Run action has already happened. */}
                      {liveChip.badge && (
                        <span
                          className="badge"
                          style={{
                            fontSize: 'var(--text-2xs)',
                            color: liveChip.badgeColor,
                            borderColor: liveChip.badgeColor,
                          }}
                        >
                          {liveChip.badge}
                        </span>
                      )}
                      {model.quant && <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{model.quant}</span>}
                      {/* Runnable-engine badges: which engines can serve this
                          file, from the verdict block of the header scan —
                          minus engines the operator has switched off. */}
                      {runnableEngines.map((engine) => (
                        <span key={engine} className="badge badge-success" style={{ fontSize: 'var(--text-2xs)' }}>
                          {engineName(engine)}
                        </span>
                      ))}
                      {model.meta?.moe && (
                        <span
                          className="badge"
                          style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-violet)', borderColor: 'var(--accent-violet)' }}
                          title={t('localModels.moeHint')}
                        >
                          MoE{model.meta.experts ? ` · ${model.meta.expertsUsed ?? '?'}⁄${model.meta.experts}` : ''}
                        </span>
                      )}
                      {[...capabilities.entries()].map(([tag, owners]) => {
                        const copy = CAPABILITY_CHIPS[tag];
                        if (!copy) return null;
                        return (
                          <span
                            key={tag}
                            className="badge"
                            style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent)', borderColor: 'var(--accent)' }}
                            title={t(copy.hint, { engines: owners.join(' · ') })}
                          >
                            <Eye size={10} style={{ flexShrink: 0 }} />
                            {t(copy.label)}
                          </span>
                        );
                      })}
                      {gapEngines.map((engine) => {
                        const verdict = model.meta?.engines?.[engine.id];
                        const refusal = engineRefusal(verdict, engine.id, t, lang);
                        return (
                          <span
                            key={engine.id}
                            className="badge"
                            style={{ fontSize: 'var(--text-2xs)' }}
                            title={refusal?.message}
                          >
                            {/* A refusal is a STATE, not a fact: the bare " ?"
                                suffix read as a typo, so the amber triangle
                                carries it (same mark the engines page uses). */}
                            {!verdict?.buildable && (
                              <AlertTriangle size={10} style={{ color: 'var(--accent-amber)', flexShrink: 0 }} />
                            )}
                            {engine.name}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.installedDrafts')}</span>
                    {model.draftMatch ? (
                      draftChipLabels(model, t).length > 0 ? (
                        draftChipLabels(model, t).map((label) => (
                          <span key={label} className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{label}</span>
                        ))
                      ) : (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.installedDraftsEmpty')}</span>
                      )
                    ) : (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.installedDraftsNone')}</span>
                    )}
                  </div>
                  </div>
                </div>
                {/* Provenance facts — size / origin / date — in their OWN
                    column instead of a fourth line under the title. Stacked so
                    the column's height matches the facts block beside it, and
                    every row scans the same way: what it is, how big/fresh,
                    what can be done with it. A downloaded row shows its HF
                    repo id as a direct link to the model page; an imported row
                    has no upstream to jump to. */}
                <div className="installed-row-facts">
                  <span className="installed-row-size">{fmtSize(model.size)}</span>
                  {model.repo === IMPORT_REPO ? (
                    <span>{t(SOURCE_LABEL_KEYS[modelSource(model)])}</span>
                  ) : (
                    <a
                      href={`https://huggingface.co/${model.repo}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: 'var(--accent)', overflowWrap: 'anywhere' }}
                      title={model.repo}
                    >
                      {model.repo}
                    </a>
                  )}
                  <span>{formatTimestamp(model.downloadedAt)}</span>
                </div>
                {/* Action tray — its OWN column (grid area `actions`), rendered
                    as explicit LINES: at most THREE buttons per line on a WIDE
                    layout, all of them on one line once the row stacks (narrow).

                    The tray is sized by its CONTENT and right-aligned to the
                    row's edge: a fixed width left a wide empty band inside the
                    column (Chinese labels are ~70px, German ~110px) and padded
                    every button to the width of its longest alternative wording.
                    Buttons therefore keep their natural width, and a label that
                    grows (Building pack…) grows the tray leftwards. Splitting at
                    three also keeps the tray's width IDENTICAL across rows,
                    because line one is always the fixed trio below — so the
                    provenance column never shifts. The first line is right-aligned
                    to the row's edge; a wrapped line is CENTERED under it, so it
                    reads as an extension of the line above rather than a separate
                    column. Chunking in JS (not `flex-wrap`) is what enforces the
                    cap: a width-based wrap fits four short CJK labels where it
                    only holds three long German ones. Order is primary (Run, or
                    the Pack build when the model cannot run yet) · Enable/Disable
                    · Remove, with any FURTHER Pack build appended last so it lands
                    on the wrapped line. */}
                <div className="installed-row-actions">
                  {chunk(rowActions, actionsPerLine).map((line, lineIndex) => (
                    <div
                      key={lineIndex}
                      className={
                        lineIndex === 0
                          ? 'installed-row-action-line'
                          : 'installed-row-action-line installed-row-action-line-wrapped'
                      }
                    >
                      {line}
                    </div>
                  ))}
                </div>
              </div>
              );
            })}
            </div>
            {visibleModels.length > 0 && (
              <Pagination
                page={safePage}
                pageSize={pageSize}
                total={visibleModels.length}
                onChange={setPage}
                showSummary
                pageSizeOptions={INSTALLED_PAGE_SIZES}
                onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
              />
            )}
          </div>
        )}
        </div>
      </div>
      {importOpen && (
        <Dialog
          title={t('localModels.importAction')}
          onClose={closeImportDialog}
          closeLabel={t('common.cancel')}
          closeDisabled={importing}
          width={620}
          footerRight={
            <>
              <button className="btn" onClick={closeImportDialog} disabled={importing}>
                {t('common.cancel')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void runImport()}
                disabled={
                  importing ||
                  (importSource === 'path' ? !importPath.trim() : !selectedLibrary?.present || selectedLibrary.modelCount <= 0)
                }
              >
                {importing ? <Loader2 size={12} style={SPIN} /> : <FolderPlus size={12} />}
                <span>{t('localModels.importAction')}</span>
              </button>
            </>
          }
        >
          {/* Enter submits from the path field; the footer button is the same
              call, so the keyboard path never diverges from the click path.
              The handler sits on the path row, NOT the whole dialog: a source
              pill's Enter must only switch the source. */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <SegGroup
              size="sm"
              wrap
              value={importSource}
              onChange={(v) => setImportSource(v as LocalImportSource)}
              options={[
                { value: 'path', label: t('localModels.importSourcePath') },
                { value: 'huggingface', label: t('localModels.importSourceHuggingFace') },
                { value: 'lmstudio', label: t('localModels.importSourceLmStudio') },
                { value: 'ollama', label: t('localModels.importSourceOllama') },
              ]}
            />
            <div
              style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !importing) void runImport();
              }}
            >
              {importSource === 'path' ? (
                <>
                  <SearchInput value={importPath} onChange={setImportPath} placeholder={t('localModels.importPlaceholder')} style={{ flex: '1 1 240px', maxWidth: 'none' }} />
                  <button className="btn" style={{ height: 36, flexShrink: 0 }} onClick={() => setPickerOpen(true)}>
                    <FolderOpen size={14} />
                    <span>{t('localModels.browse')}</span>
                  </button>
                </>
              ) : (
                <div style={{ flex: '1 1 240px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {librariesLoading ? (
                    <span>…</span>
                  ) : !selectedLibrary?.present ? (
                    <span>
                      {t('localModels.importLibraryMissing', {
                        name:
                          importSource === 'huggingface'
                            ? 'HuggingFace'
                            : importSource === 'lmstudio'
                              ? 'LM Studio'
                              : 'Ollama',
                      })}
                    </span>
                  ) : selectedLibrary.modelCount <= 0 ? (
                    <span>{t('localModels.importLibraryEmpty')}</span>
                  ) : (
                    <span>{t('localModels.importLibraryReady', { n: selectedLibrary.modelCount, path: selectedLibrary.root ?? '' })}</span>
                  )}
                </div>
              )}
            </div>
          </div>
        </Dialog>
      )}
      <FilePickerModal
        open={pickerOpen}
        mode="file"
        accept={['gguf']}
        allowPickDir
        initialPath={importPath}
        onPick={(p) => {
          setImportPath(p);
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
};
