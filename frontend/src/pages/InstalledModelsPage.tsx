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
import { AlertTriangle, ChevronDown, Copy, Eye, FolderOpen, FolderPlus, Hammer, HardDrive, LayoutGrid, List, Loader2, Pencil, Play, Plus, Power, PowerOff, Trash2, X } from 'lucide-react';
import {
  api,
  type LocalBuildJob,
  type LocalImportSource,
  type LocalInstalledCompanion,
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
import { engineLaunchableHere } from '../lib/local-engine-build';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { SearchInput } from '../components/SearchInput';
import { ModelFamilyLogo } from '../components/ModelFamilyLogo';
import { EngineLogo } from '../components/EngineLogo';
import { ModelFamilyFilter } from '../components/ModelFamilyFilter';
import { Combobox } from '../components/Combobox';
import { Dialog } from '../components/Dialog';
import { FilePickerModal } from '../components/FilePickerModal';
import { Pagination } from '../components/Pagination';
import { SegGroup } from '../components/SegGroup';
import { ScrollTable } from '../components/ScrollTable';
import { formatTimestamp, fmtGiB } from '../lib/format';
import { copyToClipboard } from '../lib/clipboard';
import { peekLocalEngines, peekLocalModels, readLocalEngines, readLocalModels } from '../lib/local-cache';
import { ICON_SIZE } from '../lib/icon-size';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Repo marker the backend stamps on imported rows (keep in sync with model-store). */
const IMPORT_REPO = 'local-import';

/** Every provenance a row can carry, in the filter's display order. */
const SOURCE_ORDER: LocalModelSource[] = ['download', 'huggingface', 'lmstudio', 'ollama', 'path'];

/** Shared paging for the card and table views. */
const COMPANION_PREVIEW_LIMIT = 2;
// v2: v1 auto-wrote the old 'card' default on first mount, so every stored
// value pins cards; the bump lets the new list default apply once.
const VIEW_STORAGE_KEY = 'installed-models.view.v2';
type InstalledModelsView = 'card' | 'list';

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

/** i18n keys for the companion roles — the same four groups the market's
 *  download dialog offers, so a file is called one thing in both places. */
const COMPANION_ROLE_KEYS: Record<LocalInstalledCompanion['role'], string> = {
  drafter: 'localModels.companionDrafter',
  projector: 'localModels.companionProjector',
  lora: 'localModels.companionLora',
  control: 'localModels.companionControl',
};

/** A legacy row (written before provenance was stamped) falls back to the one
 *  fact it carries: an HF repo id means a gateway download, else an import.
 *  The backend backfills the real source at boot, so this is a write-failure
 *  fallback, never the normal answer. */
const modelSource = (model: LocalInstalledModel): LocalModelSource =>
  model.source ?? (model.repo === IMPORT_REPO ? 'path' : 'download');

/** One chip per usable drafter. n-gram variants collapse to a single chip. */
function draftChipLabels(model: LocalInstalledModel, t: (key: string) => string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const label = (value: string, named?: string): string => {
    if (named) return named;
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
  const add = (value: string, named?: string): void => {
    const text = value.startsWith('ngram-') ? 'n-gram' : label(value, named);
    if (seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  const candidates = model.draftMatch?.candidates;
  if (candidates) {
    for (const list of Object.values(candidates)) {
      for (const candidate of list) {
        if (candidate.available === false) continue;
        add(candidate.kind, candidate.labelKey ? t(candidate.labelKey) : candidate.label);
      }
    }
    return out;
  }
  for (const list of Object.values(model.draftMatch?.choices ?? {})) {
    for (const value of list) add(value);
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

/**
 * One engine's Pack build as a row button (ADR-0045 §9 — import → Pack → Run).
 * A not-runnable model's build is its primary action (rendered first, in the
 * primary style); a runnable model's build follows the management actions.
 * Labels retain their natural width and the footer wraps when needed.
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
      {building ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Hammer size={ICON_SIZE['xs']} />}
      <span>{label ?? (building ? t('localModels.runBuilding') : t('localModels.packAction'))}</span>
    </button>
  );
};

interface PackActionOption {
  engineId: string;
  engineName: string;
  engineLogo?: string;
  building: boolean;
  hint?: string;
  onStart: () => void;
}

/** Collapse multiple buildable engines into ONE dropdown button so a row never
 *  crowds its action tray with N parallel build buttons. */
const PackActionControl: React.FC<{
  options: PackActionOption[];
  primary?: boolean;
}> = ({ options, primary }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  if (options.length === 0) return null;
  if (options.length === 1) {
    const only = options[0];
    return (
      <PackActionButton
        label={null}
        building={only.building}
        primary={primary}
        onStart={only.onStart}
      />
    );
  }

  const anyBuilding = options.some((opt) => opt.building);
  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <button
        type="button"
        className={primary ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
        aria-expanded={open}
        aria-haspopup="menu"
        title={t('localModels.modelPackAction')}
        onClick={() => setOpen((prev) => !prev)}
      >
        {anyBuilding ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Hammer size={ICON_SIZE['xs']} />}
        <span>{anyBuilding ? t('localModels.runBuilding') : t('localModels.packAction')}</span>
        <ChevronDown size={ICON_SIZE['xs']} aria-hidden />
      </button>
      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            right: 0,
            zIndex: 30,
            minWidth: 220,
            maxWidth: 320,
            padding: 4,
            borderRadius: 'var(--radius-md, 8px)',
            border: '1px solid var(--border)',
            background: 'var(--bg-elevated, var(--bg-panel))',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {options.map((opt) => (
            <button
              key={opt.engineId}
              type="button"
              role="menuitem"
              disabled={opt.building}
              title={opt.hint}
              onClick={() => {
                setOpen(false);
                opt.onStart();
              }}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: 2,
                width: '100%',
                padding: '6px 8px',
                border: 'none',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'transparent',
                color: 'var(--text)',
                textAlign: 'left',
                cursor: opt.building ? 'not-allowed' : 'pointer',
                opacity: opt.building ? 0.6 : 1,
                fontSize: 'var(--text-xs)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 'var(--font-medium)'}}>
                {opt.building ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Hammer size={ICON_SIZE['xs']} />}
                <EngineLogo logo={opt.engineLogo} size={14} />
                <span>{opt.engineName}</span>
              </span>
              {opt.hint && (
                <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-title)'}}>
                  {opt.hint}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const InstalledModelsPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [installed, setInstalled] = useState<LocalModelsListResponse | null>(() => peekLocalModels() ?? null);
  /** Engine catalog, for display names + which engines take a launch profile
   *  (ADR-0045: this page names no engine). */
  const [engines, setEngines] = useState<LocalEngineCatalogRow[]>(() => peekLocalEngines()?.engines ?? []);
  const [loading, setLoading] = useState(() => !peekLocalModels());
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
  // The list is the first-visit default (denser, scannable); unavailable storage never blocks the page.
  const [viewMode, setViewMode] = useState<InstalledModelsView>(() => {
    try { return localStorage.getItem(VIEW_STORAGE_KEY) === 'card' ? 'card' : 'list'; }
    catch { return 'list'; }
  });
  useEffect(() => {
    try { localStorage.setItem(VIEW_STORAGE_KEY, viewMode); }
    catch { /* The view still works when browser storage is unavailable. */ }
  }, [viewMode]);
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
  /** Attach dialog (ADR-0045 amendment): the row it targets, and which source
   *  the operator is filling in. A steering/LoRA repo ships no weights, so the
   *  market ladder has no size to hang its file on — this is that path. */
  const [attachFor, setAttachFor] = useState<LocalInstalledModel | null>(null);
  const [attachSource, setAttachSource] = useState<'path' | 'repo'>('path');
  const [attachPath, setAttachPath] = useState('');
  const [attachRepo, setAttachRepo] = useState('');
  const [attachFile, setAttachFile] = useState('');
  const [attaching, setAttaching] = useState(false);
  const [attachPickerOpen, setAttachPickerOpen] = useState(false);
  /** Models-root-relative path of the companion being detached (spins its ×). */
  const [detaching, setDetaching] = useState<string | null>(null);
  const [extrasModelId, setExtrasModelId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setInstalled(await readLocalModels());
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
    void readLocalEngines().then((res) => setEngines(res.engines)).catch(() => undefined);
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

  const engineLogo = useCallback(
    (id: string): string | undefined => engines.find((engine) => engine.id === id)?.logo,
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
  const extrasModel = models.find((model) => model.id === extrasModelId);

  /** Open the attach dialog for one row. A row from a real repo prefills that
   *  repo (a projector/drafter usually lives beside the weights), an imported
   *  row cannot — there is no upstream to name. */
  const openAttach = (model: LocalInstalledModel): void => {
    setAttachFor(model);
    setAttachSource('path');
    setAttachPath('');
    setAttachRepo(model.repo === IMPORT_REPO ? '' : model.repo);
    setAttachFile('');
  };

  const closeAttach = (): void => {
    if (attaching || attachPickerOpen) return;
    setAttachFor(null);
  };

  const runAttach = async (): Promise<void> => {
    if (!attachFor) return;
    const pathInput = attachPath.trim();
    const repoInput = attachRepo.trim();
    const fileInput = attachFile.trim();
    if (attachSource === 'path' ? !pathInput : !repoInput || !fileInput) return;
    const input = attachSource === 'path' ? { path: pathInput } : { repo: repoInput, file: fileInput };
    setAttaching(true);
    try {
      const result = await api.attachModelCompanion(attachFor.id, input);
      const name = result.path.split(/[\\/]/).pop() ?? result.path;
      if (result.already) {
        toast.info(t('localModels.companionsAlready'));
      } else {
        toast.success(t('localModels.companionsAttached', {
          role: t(COMPANION_ROLE_KEYS[result.role]),
          name,
        }));
      }
      // Every warning is a launch that would fail or do nothing (layer count,
      // arch mismatch): said NOW, while the operator can still pick another
      // file, instead of at the first failed start.
      for (const warning of result.warnings) toast.warning(warning);
      setAttachFor(null);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAttaching(false);
    }
  };

  const copyModelPath = (model: LocalInstalledModel): void => {
    void copyToClipboard(model.filePath).then((ok) => {
      if (ok) toast.success(t('common.copied'));
      else toast.error(t('common.copyFailed'));
    });
  };

  const detachCompanion = async (model: LocalInstalledModel, companion: LocalInstalledCompanion): Promise<void> => {
    const name = companion.path.split(/[\\/]/).pop() ?? companion.path;
    const ok = await confirmDialog({
      title: t('localModels.companionsDetachConfirmTitle'),
      description: t('localModels.companionsDetachConfirmBody', { name }),
      confirmLabel: t('localModels.companionsDetach'),
      danger: true,
    });
    if (!ok) return;
    setDetaching(companion.path);
    try {
      await api.detachModelCompanion(model.id, companion.path);
      toast.success(t('localModels.companionsDetached'));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDetaching(null);
    }
  };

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
    listScrollRef.current?.querySelector('.scroll-table-viewport, .installed-models-list')?.scrollTo({ top: 0 });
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
      await api.detectModelCompanions();
      await refresh();
      toast.success(t('localModels.installedDraftsDone'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDetectingDrafts(false);
    }
  };

  const emptyModels = familyFilter
    ? t('localModels.familyEmpty', {
        family: familyFilter === UNKNOWN_FAMILY_FILTER ? t('localModels.familyOther') : modelFamilyLabelById(familyFilter),
      })
    : t('localModels.installedSearchEmpty');

  const modelRows = pagedModels.map((model) => {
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
       layer, ~2× decode): that build stays visible in the footer, so the
       difference in speed is visible and finable instead of silent.
       `runnable`/`packable` read the cached verdicts through the
       catalog's enabled filter (a flip never rescans). */
    const runnableEngines = (model.meta?.runnable ?? []).filter(
      (id) => engines.find((engine) => engine.id === id)?.enabled !== false,
    );
    const runnable = runnableEngines.length > 0;
    const liveState = liveRuns.get(model.id);
    const liveChip = localRunBadge(liveState, t);
    const hasEngineBadges = runnableEngines.length > 0 || gapEngines.length > 0;
    const hasCapabilityBadges =
      !!liveChip.badge ||
      !!model.quant ||
      !!model.meta?.moe ||
      capabilities.size > 0;
    const packable = engines.filter((engine) => {
      if (engine.enabled === false) return false;
      const verdict = model.meta?.engines?.[engine.id];
      return verdict?.buildable === true || verdict?.preparable === true;
    });
    const packOptions: PackActionOption[] = packable.map((engine) => {
      const verdict = model.meta?.engines?.[engine.id];
      return {
        engineId: engine.id,
        engineName: engineName(engine.id),
        ...(engine.logo ? { engineLogo: engine.logo } : {}),
        building: builds.some(
          (b) => b.modelId === model.id && b.engine === engine.id && b.status === 'building'
        ),
        hint: verdict?.reason,
        onStart: () => void startPack(model, engine.id),
      };
    });
    const showPrimaryPack = !runnable && packOptions.length > 0;
    const showTrailingPack = runnable && packOptions.length > 0;
    // Primary actions lead; model management follows on the right.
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
          <Play size={ICON_SIZE['xs']} />
          <span>{t('localModels.runAction')}</span>
        </span>
      ) : runnable ? (
        <Link
          key="run"
          to={`/local-run?model=${encodeURIComponent(model.id)}`}
          className="btn btn-sm btn-primary"
          style={{ textDecoration: 'none' }}
        >
          <Play size={ICON_SIZE['xs']} />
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
          <Play size={ICON_SIZE['xs']} />
          <span>{t('localModels.runAction')}</span>
        </span>
      ),
      showPrimaryPack ? (
        <PackActionControl key="pack-primary" options={packOptions} primary />
      ) : null,
      <button
        key="toggle"
        type="button"
        className="btn btn-sm installed-row-toggle"
        style={{ flexShrink: 0 }}
        title={
          model.enabled === false
            ? t('localModels.modelEnableAction')
            : t('localModels.modelDisableAction')
        }
        disabled={toggling === model.id}
        onClick={() => void toggleEnabled(model)}
      >
        {toggling === model.id ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : model.enabled === false ? <Power size={ICON_SIZE['xs']} /> : <PowerOff size={ICON_SIZE['xs']} />}
        <span>{model.enabled === false ? t('localModels.modelEnable') : t('localModels.modelDisable')}</span>
      </button>,
      <button
        key="remove"
        type="button"
        className="btn btn-sm installed-row-remove"
        style={{ flexShrink: 0 }}
        title={t('localModels.modelRemoveConfirmTitle')}
        aria-label={t('localModels.modelRemove')}
        onClick={() => void removeModel(model)}
      >
        <Trash2 size={ICON_SIZE['xs']} />
      </button>,
      showTrailingPack ? (
        <PackActionControl key="pack-trailing" options={packOptions} />
      ) : null,
    ].filter(Boolean) as React.ReactNode[];
    const engineBadges = hasEngineBadges ? (
      <div className="installed-row-chips">
        {/* Runnable-engine badges: which engines can serve this
            file, from the verdict block of the header scan —
            minus engines the operator has switched off. A serving
            engine with no launchable build here keeps the badge
            (the capability is real) but carries the amber triangle
            and links to its engine card: the scan verdict never
            implies a local install. */}
        {runnableEngines.map((engine) => {
          const row = engines.find((item) => item.id === engine);
          const needsInstall = Boolean(row) && !engineLaunchableHere(row);
          const badgeStyle: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--text-2xs)' };
          const content = (
            <>
              {needsInstall && <AlertTriangle size={ICON_SIZE['2xs']} style={{ color: 'var(--accent-amber)', flexShrink: 0 }} />}
              <EngineLogo logo={engineLogo(engine)} size={13} />
              {engineName(engine)}
            </>
          );
          return needsInstall ? (
            <Link
              key={engine}
              to={`/local-engines#engine-card-${encodeURIComponent(engine)}`}
              className="badge badge-engine"
              style={{ ...badgeStyle, textDecoration: 'none' }}
              title={t('localModels.engineNotInstalled')}
            >
              {content}
            </Link>
          ) : (
            <span key={engine} className="badge badge-engine" style={badgeStyle}>
              {content}
            </span>
          );
        })}
        {gapEngines.map((engine) => {
          const verdict = model.meta?.engines?.[engine.id];
          const refusal = engineRefusal(verdict, engine.id, t, lang);
          return (
            <span
              key={engine.id}
              className="badge badge-engine-gap"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--text-2xs)' }}
              title={refusal?.message}
            >
              {/* A refusal is a STATE, not a fact: the bare " ?"
                  suffix read as a typo, so the amber triangle
                  carries it (same mark the engines page uses). */}
              {!verdict?.buildable && (
                <AlertTriangle size={ICON_SIZE['2xs']} style={{ color: 'var(--accent-amber)', flexShrink: 0 }} />
              )}
              <EngineLogo logo={engine.logo} size={13} />
              {engine.name}
            </span>
          );
        })}
      </div>
    ) : null;
    const capabilityBadges = hasCapabilityBadges ? (
      <div className="installed-row-chips">
        {/* Live state FIRST: the ONE semantic accent on the row, using a
            small status dot so static spec chips stay calm and monochrome. */}
        {liveChip.badge && (
          <span
            className="badge"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 'var(--text-2xs)',
              color: 'var(--text-main)',
            }}
          >
            <span
              aria-hidden
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: liveChip.badgeColor,
                flexShrink: 0,
              }}
            />
            {liveChip.badge}
          </span>
        )}
        {model.quant && <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{model.quant}</span>}
        {model.meta?.moe && (
          <span
            className="badge"
            style={{ fontSize: 'var(--text-2xs)' }}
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
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--text-2xs)' }}
              title={t(copy.hint, { engines: owners.join(' · ') })}
            >
              <Eye size={ICON_SIZE['2xs']} style={{ flexShrink: 0 }} />
              {t(copy.label)}
            </span>
          );
        })}
      </div>
    ) : null;
    const identity = (
      <div className="installed-row-main">
        <div className="installed-row-logo">
        <ModelFamilyLogo
          name={localModelDisplayName(model)}
          repo={model.repo}
          filename={model.filename}
          metaName={model.meta?.name}
          metaArch={model.meta?.arch}
          size={32}
        />
        </div>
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
              {renaming ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <span>{t('localModels.modelNameSave')}</span>}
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
            className="installed-row-name"
            title={localModelGatewayId(model)}
          >
            {localModelDisplayName(model)}
          </span>
          <button
            type="button"
            className="btn btn-xs btn-icon"
            style={{ flexShrink: 0 }}
            title={t('localModels.modelNameAction')}
            onClick={() => {
              setRenameId(model.id);
              // Prefill the current name — the display identity is
              // exactly the token a client addresses.
              setRenameDraft(localModelDisplayName(model));
            }}
          >
            <Pencil size={ICON_SIZE['xs']} />
          </button>
        </div>
        )}
        {/* The file is its own tertiary line (ADR-0044 §7): the name
            owns the title spot, and folding the file into the
            source/size/date line would make it run long. Wraps rather
            than truncates — the quant suffix lives at the end of the
            filename. Hover still shows the full path; the button
            copies it (launch configs elsewhere need it pasted). */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }} title={model.filePath}>
          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere', minWidth: 0 }}>
            {model.filename}
          </span>
          <button
            type="button"
            className="btn btn-xs btn-icon"
            style={{ flexShrink: 0 }}
            title={t('localModels.modelPathCopy')}
            aria-label={t('localModels.modelPathCopy')}
            onClick={() => copyModelPath(model)}
          >
            <Copy size={ICON_SIZE['xs']} />
          </button>
        </div>
        {capabilityBadges}
        </div>
      </div>
    );
    const companions = model.companions ?? [];
    const drafts = draftChipLabels(model, t);
    const draftsText = model.draftMatch
      ? drafts.length > 0 ? drafts.join(' · ') : t('localModels.installedDraftsEmpty')
      : t('localModels.installedDraftsNone');
    // The overview has a bounded preview; the dialog owns the complete collection.
    const details = (
      <div className="installed-row-details installed-model-extras">
        <div className="installed-model-extras-main">
          <div className="installed-model-extras-rows">
            <div className="installed-model-extras-summary">
              <span>{t('localModels.installedDrafts')}</span>
              {drafts.length > 0 ? (
                <button type="button" className="installed-model-extras-value installed-model-extras-draft" title={draftsText} onClick={() => setExtrasModelId(model.id)}>{draftsText}</button>
              ) : (
                <span className="installed-model-extras-value">{draftsText}</span>
              )}
            </div>
            <div className="installed-model-extras-summary">
              <span>{t('localModels.companionsInstalled')}</span>
              {companions.length === 0 ? (
                <span className="installed-model-extras-value">{t('localModels.companionsInstalledNone')}</span>
              ) : (
                <button type="button" className="btn btn-sm installed-model-extras-open" onClick={() => setExtrasModelId(model.id)}>
                  {t('localModels.modelExtrasOpen')} · {companions.length}
                </button>
              )}
            </div>
          </div>
          <button type="button" className="btn btn-sm installed-model-extras-add" title={t('localModels.companionsAttachHint')} onClick={() => openAttach(model)}>
            <Plus size={ICON_SIZE['xs']} />{t('localModels.companionsAttach')}
          </button>
        </div>
        <div className="installed-model-extras-preview">
          {companions.slice(0, COMPANION_PREVIEW_LIMIT).map((companion) => (
            <span key={companion.path} className="installed-model-extras-file" title={companion.path}>
              <span>{t(COMPANION_ROLE_KEYS[companion.role])}</span>
              <span>{companion.path.split(/[\\/]/).pop()}</span>
            </span>
          ))}
        </div>
      </div>
    );
    // Storage and provenance stay visible in both views.
    const facts = (
      <div className="installed-row-facts">
        <span className="installed-row-size"><HardDrive size={ICON_SIZE['sm']} />{fmtSize(model.size)}</span>
        {model.repo === IMPORT_REPO ? (
          <span>{t(SOURCE_LABEL_KEYS[modelSource(model)])}</span>
        ) : (
          <Link
            to={`/model-market/huggingface?repo=${encodeURIComponent(model.repo)}`}
            style={{ color: 'var(--accent)', overflowWrap: 'anywhere' }}
            title={t('localModels.openInMarket')}
          >
            {model.repo}
          </Link>
        )}
        <span>{formatTimestamp(model.downloadedAt)}</span>
      </div>
    );
    const actions = (
      <div className="installed-row-actions">
        {rowActions}
      </div>
    );
    return viewMode === 'card' ? (
      <div key={model.id} className="sub-card installed-row" data-disabled={model.enabled === false} data-live={liveState != null}>
        {identity}
        {details}
        {facts}
        {engineBadges && <div className="installed-row-engines">{engineBadges}</div>}
        {actions}
      </div>
    ) : (
      <tr key={model.id} className="installed-table-row" data-disabled={model.enabled === false}>
        <td>{identity}</td>
        <td>{engineBadges ?? <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}>—</span>}</td>
        <td>{facts}</td>
        <td>{details}</td>
        <td>{actions}</td>
      </tr>
    );
  });

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        <div className="card installed-models-card">
        <div className="installed-models-header">
          <div className="installed-models-heading">
          <div className="installed-models-title">
            <span style={{ fontSize: 'var(--text-lg)', fontWeight: 'var(--font-semibold)'}}>{t('localModels.installedTitle')}</span>
            {!loading && <span className="installed-models-count">{allCount}</span>}
          </div>
          <div className="installed-models-storage">
            {installed && installed.diskUsageBytes > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <HardDrive size={ICON_SIZE['xs']} />
                {t('localModels.diskUsage')}: {fmtSize(installed.diskUsageBytes)}
              </span>
            )}
            {installed && installed.partialBytes > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <HardDrive size={ICON_SIZE['xs']} />
                {t('localModels.partialBytes', { size: fmtSize(installed.partialBytes) })}
              </span>
            )}
          </div>
          </div>
          <div className="installed-models-header-actions">
            <button className="btn btn-sm" style={{ flexShrink: 0 }} disabled={detectingDrafts} onClick={() => void detectDrafts()}>
              {detectingDrafts && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
              <span>{t('localModels.runSpecDetect')}</span>
            </button>
            <button className="btn btn-sm btn-primary" style={{ flexShrink: 0 }} onClick={openImportDialog}>
              <FolderPlus size={ICON_SIZE['sm']} />
              <span>{t('localModels.importAction')}</span>
            </button>
          </div>
        </div>

        {loading ? (
          /* The shell above (title, actions) is already live:
             only the list waits for the registry read, and it says so instead
             of holding the whole page hostage to a slow scan. */
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
            <span>{t('localModels.installedLoading')}</span>
          </div>
        ) : models.length === 0 ? (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.installedNone')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
            <div className="installed-models-toolbar">
              <SearchInput value={query} onChange={setQuery} placeholder={t('localModels.installedSearchPlaceholder')} style={{ flex: '1 1 260px', minWidth: 0 }} />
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
              <div className="installed-models-status">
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
              <div className="installed-models-view" role="group" aria-label={t('localModels.viewLabel')}>
                <SegGroup
                  size="sm"
                  optionMinWidth={36}
                  value={viewMode}
                  onChange={(value) => setViewMode(value as InstalledModelsView)}
                  options={[
                    { value: 'list', icon: <List size={ICON_SIZE['sm']} aria-hidden />, title: t('localModels.viewList') },
                    { value: 'card', icon: <LayoutGrid size={ICON_SIZE['sm']} aria-hidden />, title: t('localModels.viewCards') },
                  ]}
                />
              </div>
            </div>
            {/* Rows own the scroll: the header, the filter toolbar above and
                the pager below stay put while the list itself scrolls. The
                pane never scrolls, so the pager cannot be scrolled away. */}
            <div ref={listScrollRef} className="installed-models-results">
              {viewMode === 'card' ? (
                <div className="installed-models-list">
                  {modelRows.length > 0 ? modelRows : <div className="installed-models-empty">{emptyModels}</div>}
                </div>
              ) : (
                <ScrollTable
                  fill
                  minWidth={1120}
                  columns={[
                    { key: 'model', label: t('localModels.columnModel'), width: '32%' },
                    { key: 'engines', label: t('localModels.columnEngines'), width: '18%' },
                    { key: 'storage', label: t('localModels.columnStorage'), width: '17%' },
                    { key: 'attachments', label: t('localModels.companionsInstalled'), width: '16%' },
                    { key: 'actions', label: t('localModels.columnActions'), width: 196 },
                  ]}
                  empty={emptyModels}
                >{modelRows}</ScrollTable>
              )}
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
      {extrasModel && (
        <Dialog
          title={t('localModels.modelExtrasTitle')}
          subtitle={localModelDisplayName(extrasModel)}
          width={720}
          onClose={() => setExtrasModelId(null)}
          closeLabel={t('common.close')}
          closeDisabled={detaching !== null}
          footerRight={
            <button className="btn btn-primary" disabled={detaching !== null} onClick={() => { setExtrasModelId(null); openAttach(extrasModel); }}>
              <Plus size={ICON_SIZE['xs']} />{t('localModels.companionsAttach')}
            </button>
          }
        >
          <div className="installed-model-extras-dialog">
            <div>
              <h4>{t('localModels.installedDrafts')}</h4>
              <div className="installed-model-extras-drafts">
                {draftChipLabels(extrasModel, t).length > 0
                  ? draftChipLabels(extrasModel, t).map((label) => <span className="badge" key={label}>{label}</span>)
                  : <span>{t(extrasModel.draftMatch ? 'localModels.installedDraftsEmpty' : 'localModels.installedDraftsNone')}</span>}
              </div>
            </div>
            <div>
              <h4>{t('localModels.companionsInstalled')} · {extrasModel.companions?.length ?? 0}</h4>
              {(extrasModel.companions ?? []).length === 0 && <span>{t('localModels.companionsInstalledNone')}</span>}
              {(extrasModel.companions ?? []).map((companion) => (
                <div key={companion.path} className="installed-model-extras-item">
                  <div>
                    <span className="badge">{t(COMPANION_ROLE_KEYS[companion.role])}</span>
                    <span className="installed-model-extras-item-name">{companion.path.split(/[\\/]/).pop()}</span>
                    <span className="installed-model-extras-item-path">{companion.path}{companion.size != null ? ' · ' + fmtSize(companion.size) : ''}</span>
                  </div>
                  <button type="button" className="btn btn-sm" title={t('localModels.companionsDetach')} aria-label={t('localModels.companionsDetach')} disabled={detaching !== null} onClick={() => void detachCompanion(extrasModel, companion)}>
                    {detaching === companion.path ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <X size={ICON_SIZE['xs']} />}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </Dialog>
      )}
      {attachFor && (
        <Dialog
          title={t('localModels.companionsAttach')}
          onClose={closeAttach}
          closeLabel={t('common.cancel')}
          closeDisabled={attaching}
          width={620}
          footerRight={
            <>
              <button className="btn" onClick={closeAttach} disabled={attaching}>
                {t('common.cancel')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void runAttach()}
                disabled={
                  attaching ||
                  (attachSource === 'path' ? !attachPath.trim() : !attachRepo.trim() || !attachFile.trim())
                }
              >
                {attaching ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Plus size={ICON_SIZE['xs']} />}
                <span>{t('localModels.companionsAttach')}</span>
              </button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Which model this lands on: a wrong row is the one mistake this
                dialog cannot detect for the operator. */}
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>
              {attachFor.filename}
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.companionsAttachHint')}</div>
            <SegGroup
              size="sm"
              wrap
              value={attachSource}
              onChange={(v) => setAttachSource(v as 'path' | 'repo')}
              options={[
                { value: 'path', label: t('localModels.companionsAttachSourcePath') },
                { value: 'repo', label: t('localModels.companionsAttachSourceRepo') },
              ]}
            />
            <div
              style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !attaching && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement) void runAttach();
              }}
            >
              {attachSource === 'path' ? (
                <>
                  <SearchInput value={attachPath} onChange={setAttachPath} placeholder={t('localModels.companionsAttachPath')} style={{ flex: '1 1 240px', maxWidth: 'none' }} />
                  <button className="btn" style={{ flexShrink: 0 }} onClick={() => setAttachPickerOpen(true)}>
                    <FolderOpen size={ICON_SIZE['sm']} />
                    <span>{t('localModels.browse')}</span>
                  </button>
                </>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 320px' }}>
                  <input
                    className="input"
                    value={attachRepo}
                    onChange={(e) => setAttachRepo(e.target.value)}
                    placeholder={t('localModels.companionsAttachRepo')}
                    spellCheck={false}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}
                  />
                  <input
                    className="input"
                    value={attachFile}
                    onChange={(e) => setAttachFile(e.target.value)}
                    placeholder={t('localModels.companionsAttachFile')}
                    spellCheck={false}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}
                  />
                </div>
              )}
            </div>
          </div>
        </Dialog>
      )}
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
                {importing ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <FolderPlus size={ICON_SIZE['xs']} />}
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
                if (e.key === 'Enter' && !importing && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement) void runImport();
              }}
            >
              {importSource === 'path' ? (
                <>
                  <SearchInput value={importPath} onChange={setImportPath} placeholder={t('localModels.importPlaceholder')} style={{ flex: '1 1 240px', maxWidth: 'none' }} />
                  <button className="btn" style={{ flexShrink: 0 }} onClick={() => setPickerOpen(true)}>
                    <FolderOpen size={ICON_SIZE['sm']} />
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
      {/* A hand-picked file for the attach dialog: the operator copies a .gguf
          next to the weights (or anywhere) and names it here. */}
      <FilePickerModal
        open={attachPickerOpen}
        mode="file"
        models
        accept={['gguf']}
        allowPickDir
        initialPath={attachPath}
        onPick={(p) => {
          setAttachPath(p);
          setAttachPickerOpen(false);
        }}
        onClose={() => setAttachPickerOpen(false)}
      />
      <FilePickerModal
        open={pickerOpen}
        mode="file"
        models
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
