/**
 * useMarketCore — the shared data plane behind the model-market page: HF
 * search state, curated/catalog reads, the repo-tree cache, the fit plane,
 * downloads, the transfer subscription, egress-read stamping and the row
 * render helpers the recommended cards and the detail view both consume.
 * The shell owns routing, the egress switch UI and the transfer strip; the
 * three tab components own nothing but rendering. Bodies moved verbatim from
 * the former single-file page — only their home changed. The per-tab browse
 * states live here (not in the remounting tab components) so a tab
 * round-trip keeps every filter and effect exactly as the single-file page
 * did.
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Download, Loader2 } from 'lucide-react';
import {
  api,
  type LocalCatalogGates,
  type LocalDetectResponse,
  type LocalEgress,
  type LocalEngineCatalog,
  type LocalEngineCatalogFamily,
  type LocalEngineCatalogModel,
  type LocalHfFileEntry,
  type LocalHfEngineCompatTier,
  type LocalHfModelFilesResponse,
  type LocalHfSearchResponse,
  type LocalModelDownloadResult,
} from '../../lib/api';
import { cancelTransfer, getTransferSnapshot, startTransfer, subscribeTransfers } from '../../lib/transferStore';
import { InfoTip } from '../../components/InfoTip';
import { ModelFamilyLogo } from '../../components/ModelFamilyLogo';
import { Combobox, type ComboboxOption } from '../../components/Combobox';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { useLocalModelEgress } from '../../lib/useLocalModelEgress';
import {
  ACTION_BTN_STYLE,
  CURATED,
  SPIN,
  EngineCompatBadges,
  activeFraction,
  catalogMemory,
  catalogAnchor,
  filterCatalogFamilies,
  firstCatalogModelRepo,
  catalogKindOf,
  fmtBytes,
  fmtSize,
  pickDefaultFile,
  place,
  rememberCatalog,
  rememberTable,
  type CatalogKind,
  type TabId,
} from './shared';
import { type CatKey } from '../../lib/hf-model-cats';

/** The object `useMarketCore` returns: everything the shell and the three tab
 *  components read. Presentation state rides along so the tabs stay pure
 *  renderers (they unmount on every tab switch; this hook never does). */
export interface MarketCore {
  // HF search data plane
  market: LocalHfSearchResponse | null;
  marketQuery: string;
  setMarketQuery: React.Dispatch<React.SetStateAction<string>>;
  marketLoading: boolean;
  runSearch: (query: string) => Promise<void>;
  // Search-tab filter axes (held here so the refresh button can read them)
  searchCat: 'all' | CatKey;
  setSearchCat: React.Dispatch<React.SetStateAction<'all' | CatKey>>;
  /** Loaded engines that declare Hub-compat vocabulary — the engine filter's
   *  options. Empty = no engine can prove anything before download, so the
   *  control stays hidden. */
  compatEngines: { id: string; name: string }[];
  /** The engine whose compat tier the filter and every row badge read; `''` =
   *  the strongest tier across all loaded engines (no filtering). */
  compatEngine: string;
  setCompatEngine: React.Dispatch<React.SetStateAction<string>>;
  /** One repo's compat tier for the selected engine (or the aggregate). */
  compatTierFor: (repo: string) => LocalHfEngineCompatTier | null;
  // Repo trees + the detail view
  repoFiles: Record<string, { loading: boolean; error?: string; files?: LocalHfFileEntry[]; engineCompat?: LocalHfModelFilesResponse['engineCompat'] }>;
  loadRepoFiles: (repo: string, opts?: { keepStale?: boolean }) => Promise<void>;
  loadCurated: (keepStale?: boolean) => Promise<void>;
  detailRepo: string | null;
  setDetailRepo: (next: string | null) => void;
  fileFilter: string;
  setFileFilter: React.Dispatch<React.SetStateAction<string>>;
  activeAnchor: number | null;
  setActiveAnchor: React.Dispatch<React.SetStateAction<number | null>>;
  spySuppressUntil: React.MutableRefObject<number>;
  listScrollRef: React.MutableRefObject<HTMLDivElement | null>;
  // Fit plane (recommended cards + detail view)
  fitOnly: boolean;
  setFitOnly: React.Dispatch<React.SetStateAction<boolean>>;
  detect: LocalDetectResponse | null;
  vramBudget: number | null;
  visibleFiles: (files: LocalHfFileEntry[]) => LocalHfFileEntry[];
  rowStates: Record<string, 'installed' | 'preparing'>;
  // Recommended tab
  cat: 'all' | CatKey;
  setCat: React.Dispatch<React.SetStateAction<'all' | CatKey>>;
  tabLoading: boolean;
  // Catalog tab
  catalogEngines: { id: string; name: string }[];
  catalogEngine: { id: string; name: string } | null;
  catalog: LocalEngineCatalog | null;
  setCatalog: React.Dispatch<React.SetStateAction<LocalEngineCatalog | null>>;
  catalogGates: LocalCatalogGates;
  setCatalogGates: React.Dispatch<React.SetStateAction<LocalCatalogGates>>;
  catalogLoading: boolean;
  setCatalogLoading: React.Dispatch<React.SetStateAction<boolean>>;
  catalogError: string | null;
  setCatalogError: React.Dispatch<React.SetStateAction<string | null>>;
  openModel: string | null;
  toggleModel: (repo: string) => void;
  catalogQuery: string;
  changeCatalogQuery: (value: string) => void;
  changeCatalogKind: (next: 'all' | CatalogKind) => void;
  /** False when the active table has only ONE compatibility class — there is
   *  nothing for the kind chips to separate there (every family is GGUF). */
  catalogKindFilterable: boolean;
  /** The kind actually applied: always `all` on a single-class table, so a
   *  choice kept from another engine's mixed table cannot blank this one. */
  catalogKindFilter: 'all' | CatalogKind;
  catalogCat: 'all' | CatKey;
  changeCatalogCat: (next: 'all' | CatKey) => void;
  catalogFamily: string;
  changeCatalogFamily: (next: string) => void;
  showCatalogDetails: boolean;
  setShowCatalogDetails: React.Dispatch<React.SetStateAction<boolean>>;
  resolveCatalogEngines: () => Promise<{ id: string; name: string }[]>;
  loadCatalog: (engineId: string) => Promise<void>;
  runDetect: () => Promise<LocalDetectResponse | null>;
  // Egress read stamp (the live egress comes from the shell's own hook call)
  egressAtRead: LocalEgress | null;
  setEgressAtRead: React.Dispatch<React.SetStateAction<LocalEgress | null>>;
  // Transfers
  transfers: ReturnType<typeof getTransferSnapshot>;
  // Downloads
  downloadModel: (repo: string, file: LocalHfFileEntry) => void;
  downloadCatalogModel: (family: LocalEngineCatalogFamily, model: LocalEngineCatalogModel) => void;
  // Refresh (the header button)
  refreshTab: () => Promise<void>;
  refreshing: boolean;
  // Shared row renderers
  renderModelRow: (repo: string, name: string, metaLine: React.ReactNode, badges: React.ReactNode, files: LocalHfFileEntry[] | undefined, filesError: string | undefined) => React.ReactNode;
  renderTransferProgress: (transferId: `model:${string}`) => React.ReactNode | null;
  renderTransferCell: (transferId: `model:${string}`, onStart: () => void) => React.ReactNode;
  renderInstalledCell: (onReinstall: () => void) => React.ReactNode;
  renderPreparingCell: () => React.ReactNode;
  renderDownloadCell: (repo: string, file: LocalHfFileEntry) => React.ReactNode;
  renderSpeedCell: (repo: string, file: LocalHfFileEntry) => React.ReactNode;
}

export function useMarketCore(
  egressState: ReturnType<typeof useLocalModelEgress>,
  tab: TabId,
  engineParam: string | undefined,
): MarketCore {
  const { t } = useI18n();
  const toast = useToast();
  const { egress, known: egressKnown } = egressState;

  const [market, setMarket] = useState<LocalHfSearchResponse | null>(null);
  const [marketQuery, setMarketQuery] = useState('');
  const [marketLoading, setMarketLoading] = useState(false);
  /** Fit + category filter pills (recommended tab; fit-only on search). */
  const [fitOnly, setFitOnly] = useState(false);
  const [cat, setCat] = useState<'all' | CatKey>('all');
  /** Use-case axis of the HuggingFace search tab. Separate from `cat` for the
   *  same reason as `catalogCat`: the three tabs filter apart. */
  const [searchCat, setSearchCat] = useState<'all' | CatKey>('all');
  /** The engine the search tab's compat filter and every row badge read.
   *  `''` = every loaded engine (the aggregate strongest tier). Options arrive
   *  with the same `/engines` read that paints the catalog tabs. */
  const [compatEngines, setCompatEngines] = useState<{ id: string; name: string }[]>(catalogMemory?.compatEngines ?? []);
  const [compatSelection, setCompatEngine] = useState('');
  const [tabLoading, setTabLoading] = useState(true);
  /** Repo → GGUF tree cache, shared by both tabs. */
  const [repoFiles, setRepoFiles] = useState<Record<string, { loading: boolean; error?: string; files?: LocalHfFileEntry[]; engineCompat?: LocalHfModelFilesResponse['engineCompat'] }>>({});
  /** A selection naming an engine the registry no longer lists falls back to
   *  the aggregate instead of pinning a filter nothing can satisfy. */
  const compatEngine = compatEngines.some((engine) => engine.id === compatSelection) ? compatSelection : '';
  const compatTierFor = useCallback((repo: string): LocalHfEngineCompatTier | null => {
    const compat = repoFiles[repo]?.engineCompat;
    if (!compat) return null;
    return compatEngine ? compat.engines[compatEngine] ?? null : compat.tier;
  }, [repoFiles, compatEngine]);
  const inFlight = useRef<Set<string>>(new Set());
  /** Selected quant (file path) per repo. */
  const [selectedFile, setSelectedFile] = useState<Record<string, string>>({});
  /** Repo currently open in the detail view (null = the results list).
   *  Module-backed so a route switch preserves the browsing place. */
  const [detailRepo, setDetailRepoState] = useState<string | null>(place.detailRepo);
  const setDetailRepo = (next: string | null) => { place.detailRepo = next; setDetailRepoState(next); };
  /** Version-filter text inside the detail view. */
  const [fileFilter, setFileFilter] = useState('');
  /** Scrollspy state for the folder-group anchors: the index of the group
   *  currently in view (null = none observed / not grouped). */
  const [activeAnchor, setActiveAnchor] = useState<number | null>(null);
  /** Suppresses spy updates while a click-driven scrollIntoView is in flight,
   *  so the observer's interim picks as the scroll crosses groups do not
   *  repaint a chip other than the one clicked. */
  const spySuppressUntil = useRef(0);
  /** The scrolling list container, to observe from and to compute visibility. */
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  /** Detection runs once on mount, silently: it feeds fit hints + speed estimates. */
  const [detect, setDetect] = useState<LocalDetectResponse | null>(catalogMemory?.detect ?? null);
  /** EVERY engine the registry reports `catalog: true` for — the market
   *  renders one official tab per entry, each labelled with the engine's own
   *  name (ADR-0045 §5: the console adds no product name of its own).
   *
   *  A deep link (`/catalog/official`) must show its tab on the FIRST frame,
   *  not after `/engines` answers: the URL itself already names one engine,
   *  so before any remembered answer exists it is seeded optimistically with
   *  that id (label = id until the registry's answer upgrades it to the
   *  engine's own name). Seeding also starts the engine's table read on the
   *  first frame instead of behind the engines fetch. A registry answer that
   *  does not include the seeded id redirects exactly as before — the seed
   *  never overrides what the registry says. */
  const [catalogEngines, setCatalogEngines] = useState<{ id: string; name: string }[]>(
    catalogMemory?.engines ?? (engineParam ? [{ id: engineParam, name: engineParam }] : []),
  );
  /** The tab the route names (`catalog/<engineId>`); a bare `catalog` or an
   *  id the registry no longer reports normalizes to the first engine — the
   *  same replace rule the unknown-tab redirect below applies to the tab
   *  segment itself. (Before the registry answers, the optimistic seed above
   *  makes the URL's own engine the match.) */
  const catalogEngine = catalogEngines.find((e) => e.id === engineParam) ?? catalogEngines[0] ?? null;
  const initialTable = engineParam ? catalogMemory?.tables[engineParam] : undefined;
  const [catalog, setCatalog] = useState<LocalEngineCatalog | null>(initialTable?.catalog ?? null);
  /** Entries the gateway has already resolved as unrunnable on THIS machine
   *  (the catalog's own `minEngine` / `requires` checked against the host), so
   *  a 129 GB download never starts for an engine that will refuse at launch. */
  const [catalogGates, setCatalogGates] = useState<LocalCatalogGates>(initialTable?.gates ?? {});
  /** Starts true only until `/engines` has answered once (or while a remembered
   *  read is still owed): the "no engine here" reset below must not fire before
   *  that answer, or a remembered catalog-tab visit bounces back. */
  const [catalogLoading, setCatalogLoading] = useState(!catalogMemory?.answered || initialTable?.pending === true);
  const [catalogError, setCatalogError] = useState<string | null>(initialTable?.error ?? null);
  /** The catalog MODEL (repository) currently expanded — a SINGLE-OPEN
   *  accordion (see `toggleModel`): the console is MODEL → SIZE, two levels,
   *  with no family tier. At most one model's sizes are on screen, so the
   *  cards below it never get pushed past the fold by a second body. `null` =
   *  all collapsed, which is the default and where every reset returns. */
  const [openModel, setOpenModel] = useState<string | null>(null);
  /** Free-text filter over the catalog (family title/by/about, size id/about,
   *  repo, requirements). The table is 12 families × up to 8 sizes, so finding
   *  one row by scrolling means opening every family; a query instead hides the
   *  families with no hit and opens the first one that has a hit. */
  const [catalogQuery, setCatalogQuery] = useState('');
  /** General (GGUF, runs on llama.cpp too) vs dedicated (engine-native pack)
   *  — the compatibility axis, applied over the whole family. */
  const [catalogKind, setCatalogKind] = useState<'all' | CatalogKind>('all');
  /** Use-case axis of the catalog (the same chat / code / vision / reasoning
   *  pills the recommended tab carries), separate state so the two tabs filter
   *  apart. */
  const [catalogCat, setCatalogCat] = useState<'all' | CatKey>('all');
  /** Brand/family axis of the catalog, derived from the same registry the row
   *  logos use. `''` = every family. */
  const [catalogFamily, setCatalogFamily] = useState('');
  /** A table whose families are ALL one compatibility class (every family is
   *  `gguf-inplace` → `general`) has nothing for this axis to separate. Hide
   *  the chips there; keep them where a table mixes GGUF families with
   *  engine-native packs. The state stays, so a choice made on a mixed table is
   *  not lost when the operator switches engine tabs. */
  const catalogKindFilterable = new Set((catalog?.families ?? []).map(catalogKindOf)).size > 1;
  const catalogKindFilter = catalogKindFilterable ? catalogKind : 'all';
  /** Per-size copy and provenance, off by default — an expanded family is a
   *  comparison table, not a document. The detail lines stay one click away
   *  (`localModels.catalogDetails`) and always in the row tooltip. */
  const [showCatalogDetails, setShowCatalogDetails] = useState(false);

  // Live transfer view state lives at module scope (`lib/transferStore`), so a
  // route switch neither cancels a download nor loses its progress bar.
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);

  /** The egress the rows currently on screen were read over. Rows outlive a
   *  switch (a repo's file list does not depend on the route), so this is what
   *  lets the page say "this list is stale" — the industry-standard way to
   *  surface a setting that applies to the NEXT read instead of re-reading
   *  under the operator. `null` = nothing read yet. */
  const [egressAtRead, setEgressAtRead] = useState<LocalEgress | null>(null);
  const egressRef = useRef<LocalEgress>('direct');
  const knownRef = useRef(false);
  useEffect(() => {
    egressRef.current = egress;
    knownRef.current = egressKnown;
  }, [egress, egressKnown]);
  /** Stamp the egress a finished read used. Skipped while the saved egress is still
   *  unknown: the backend read the SAVED egress, which the page has not seen yet,
   *  so stamping the local default would invent a stale warning on every load. */
  const markRead = useCallback(() => {
    if (!knownRef.current) return;
    setEgressAtRead(egressRef.current);
  }, []);

  /** Fetch one repo's GGUF tree once; concurrent callers share the flight.
   *  `keepStale` re-reads WITHOUT dropping the rows already on screen (a
   *  refresh, unlike a first read): the operator sees the old quants until the
   *  new answer lands, instead of the list collapsing to spinners. */
  const loadRepoFiles = useCallback(async (repo: string, opts?: { keepStale?: boolean }) => {
    if (inFlight.current.has(repo)) return;
    inFlight.current.add(repo);
    setRepoFiles((prev) => ({
      ...prev,
      [repo]: opts?.keepStale ? { ...prev[repo], loading: true, error: undefined } : { loading: true },
    }));
    try {
      const data = await api.getHfModelFiles(repo);
      setRepoFiles((prev) => ({
        ...prev,
        [repo]: { loading: false, files: data.files.filter((f) => f.path.toLowerCase().endsWith('.gguf')), engineCompat: data.engineCompat ?? null },
      }));
      markRead();
    } catch (err) {
      setRepoFiles((prev) => ({ ...prev, [repo]: { loading: false, error: err instanceof Error ? err.message : String(err) } }));
    } finally {
      inFlight.current.delete(repo);
    }
  }, [markRead]);


  const runSearch = useCallback(async (query: string) => {
    setMarketLoading(true);
    setMarket(null); // drop the previous result list while the new one loads
    try {
      const results = await api.searchHfModels(query);
      setMarket(results);
      markRead();
      // Compat prefetch: the badge belongs ON the search row (the operator
      // decides from it before opening), and the tier needs the tree the
      // detail view loads anyway — one shared read per result. AWAITED: a row
      // without its engine chip is not a finished answer, so the search stays
      // busy until this page's repos have answered; failures stay silent (a
      // repo that cannot be read simply shows no badge).
      await Promise.allSettled(results.models.map((m) => loadRepoFiles(m.id)));
    } finally {
      setMarketLoading(false);
    }
  }, [toast, markRead, loadRepoFiles]);

  const runDetect = useCallback(async () => {
    try {
      const answer = await api.detectLocalDependencies();
      setDetect(answer);
      rememberCatalog({ detect: answer });
      return answer;
    } catch {
      // Fit hints are optional; a failed probe just hides the badges.
      return null;
    }
  }, []);

  /** WHICH engines ship a catalog AND which declare Hub-compat vocabulary —
   *  ONE registry read with no host probing, so the tabs and the search tab's
   *  engine filter render from this answer alone while their tables are still
   *  loading. Returns every catalog engine, empty when this build offers none. */
  const resolveCatalogEngines = useCallback(async (): Promise<{ id: string; name: string }[]> => {
    try {
      const engines = await api.getLocalEngines();
      // The per-engine console switch (ADR-0045 §10): a disabled engine ships
      // no tab and no compat-filter entry — its download route refuses anyway,
      // so a browsable table (or a "runs on X" chip) whose every click fails
      // is the worse lie. Enabling it brings both back on the next read.
      const registry = engines.engines.map((engine) => ({ id: engine.id, name: engine.name, enabled: engine.enabled !== false, hubCompat: engine.runtime?.hubCompat === true, catalog: engine.runtime?.catalog === true }));
      const list = registry.filter((engine) => engine.enabled && engine.catalog).map(({ id, name }) => ({ id, name }));
      const compat = registry.filter((engine) => engine.enabled && engine.hubCompat).map(({ id, name }) => ({ id, name }));
      setCatalogEngines(list);
      setCompatEngines(compat);
      rememberCatalog({ engines: list, compatEngines: compat, answered: true });
      if (list.length === 0) {
        setCatalog(null);
        setCatalogGates({});
        setCatalogError(null);
        setCatalogLoading(false);
      }
      return list;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCatalogEngines([]);
      setCompatEngines([]);
      setCatalog(null);
      setCatalogGates({});
      setCatalogError(message);
      setCatalogLoading(false);
      rememberCatalog({ engines: [], compatEngines: [], answered: true });
      return [];
    }
  }, []);

  /** The engine's own catalog table (a gateway memory read over the committed
   *  module table, ADR-0045 §5). */
  const loadCatalog = useCallback(async (engineId: string, refresh?: boolean) => {
    setCatalogLoading(true);
    rememberTable(engineId, { pending: true });
    try {
      const answer = await api.getLocalEngineCatalog(engineId, refresh);
      // `code` answers "this engine published no table" — a state the console
      // phrases in the operator's language (the backend never sends UI prose).
      // `message` stays for a genuinely unexpected failure (a thrown read).
      const message = answer.catalog
        ? null
        : answer.code === 'no-catalog'
          ? answer.code
          : answer.message ?? null;
      setCatalog(answer.catalog);
      setCatalogGates(answer.gates ?? {});
      setCatalogError(message);
      rememberTable(engineId, { pending: false, catalog: answer.catalog, gates: answer.gates ?? {}, error: message });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCatalog(null);
      setCatalogGates({});
      setCatalogError(message);
      rememberTable(engineId, { pending: false, catalog: null, gates: {}, error: message });
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  /** The recommended tab's probe: every curated repo up-front so each card
   *  shows its quant dropdown immediately. NOT a mount effect — the page's
   *  mount read (`/engines`, which decides the tab bar and every catalog tab)
   *  must be the FIRST request this page issues, or a browser's per-origin
   *  connection limit queues it behind this HF burst and the official tabs
   *  appear only after the slowest Hub read settles. */
  const loadCurated = useCallback(async (keepStale?: boolean) => {
    setTabLoading(true);
    try {
      await Promise.all(CURATED.map((c) => loadRepoFiles(c.repo, keepStale ? { keepStale: true } : undefined)));
    } finally {
      setTabLoading(false);
    }
  }, [loadRepoFiles]);

  /**
   * Re-read whatever the ACTIVE tab is showing. The three tabs read from three
   * different sources (curated repo trees / the engine's catalog / a Hub query),
   * so "refresh" cannot be one shared call — but the operator should not have to
   * hunt for three different buttons. One control, its action follows the tab.
   *
   * Rows already on screen are kept while the read is in flight (`keepStale`),
   * so a refresh revalidates instead of collapsing the list. A download in
   * flight is untouched: it rides `transferStore`, not these reads.
   */
  const refreshTab = useCallback(async () => {
    if (tab === 'recommended') {
      await loadCurated(true);
      return;
    }
    if (tab === 'catalog') {
      // The engine list AND the active engine's table: a reinstalled bundle or
      // a new catalog release is exactly what this button exists to pick up.
      // The re-read carries `refresh`: an engine that keeps its table warm from
      // live sources (SWR) revalidates NOW, answering with the fresh table.
      const engines = await resolveCatalogEngines();
      const active = engines.find((e) => e.id === catalogEngine?.id) ?? engines[0];
      if (active) await loadCatalog(active.id, true);
      return;
    }
    // Search: an open detail view re-reads that repo's tree; the list re-runs
    // the query it was showing (empty query = the default listing).
    if (place.detailRepo) {
      await loadRepoFiles(place.detailRepo, { keepStale: true });
      return;
    }
    await runSearch(marketQuery);
  }, [tab, marketQuery, loadCurated, resolveCatalogEngines, loadCatalog, runSearch, catalogEngine?.id]);

  /** The active tab's own in-flight flag, so the header shows one spinner. */
  const refreshing = tab === 'recommended'
    ? tabLoading
    : tab === 'catalog'
      ? catalogLoading
      : detailRepo
        ? repoFiles[detailRepo]?.loading === true
        : marketLoading;

  const vramBudget = detect?.report.vramMb != null ? detect.report.vramMb * 1_048_576 * 0.92 : null;

  /** Hardware-fit bucket for one file; null when the probe is missing. */
  const fitLevel = (bytes: number): 'gpu' | 'split' | 'ram' | null => {
    if (vramBudget == null) return null;
    if (bytes <= vramBudget) return 'gpu';
    if (bytes <= vramBudget * 2.4) return 'split';
    return 'ram';
  };

  /** Rough tokens/s for one file on this machine (see header comment). */
  const speedFor = (repo: string, file: LocalHfFileEntry): { tps: number; badge: 'smooth' | 'run' | 'slow' } | null => {
    const fit = fitLevel(file.size);
    if (!fit) return null;
    let bandwidth = 50; // GB/s — dual-channel system RAM ballpark
    if (fit === 'gpu') bandwidth = 250; // VRAM ballpark
    else if (fit === 'split') bandwidth = 110;
    const frac = activeFraction(repo);
    const touchedGB = Math.max(0.3, (file.size * (frac ?? 1)) / 1e9);
    const tps = Math.max(1, Math.round(bandwidth / touchedGB));
    return { tps, badge: tps >= 12 ? 'smooth' : tps >= 4 ? 'run' : 'slow' };
  };

  /** Files visible under the current `localModels.fitOnly` filter. */
  const visibleFiles = useCallback(
    (files: LocalHfFileEntry[]): LocalHfFileEntry[] =>
      fitOnly && vramBudget != null ? files.filter((f) => (fitLevel(f.size) ?? 'ram') !== 'ram') : files,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fitOnly, vramBudget],
  );

  /**
   * Per-row install state, keyed by the registry id the download registers
   * (`<repo>/<shard 1>`). "Downloaded" is not "runnable", so the row has three
   * states and EVERY tab must show all of them: while `preparing` the download
   * button would invite a second click that does nothing useful, and once
   * `installed` an unqualified "Download" reads as "this never took". The
   * engine catalog and the Hub tabs share one registry-id spelling, so one map
   * serves every row shape.
   */
  const [rowStates, setRowStates] = useState<Record<string, 'installed' | 'preparing'>>({});

  const syncRowStates = useCallback(async () => {
    try {
      const [models, builds] = await Promise.all([api.getLocalModels(), api.listLocalBuilds()]);
      const next: Record<string, 'installed' | 'preparing'> = {};
      for (const row of models.models) next[row.id] = 'installed';
      // A LIVE build wins: the model is on disk, but its launch input is not
      // finished, and that is the state the operator must not click past.
      for (const job of builds.jobs) {
        if (job.status === 'building') next[job.modelId] = 'preparing';
      }
      setRowStates(next);
    } catch {
      // The row state is advisory; a failed poll keeps the last known state.
    }
  }, []);

  // Poll while the page is open. The row state must flip BOTH ways by itself —
  // `installed` the moment a download lands (from ANY tab), `preparing` while a
  // build runs (which may have been started from the installed page or by the
  // auto-prepare), and back to `installed` when it finishes or fails. Two local
  // admin GETs every few seconds is cheaper than a stale action that tells the
  // operator a finished model is still busy (or that a busy one is ready).
  useEffect(() => {
    void syncRowStates();
    const timer = setInterval(() => void syncRowStates(), 3000);
    return () => clearInterval(timer);
  }, [syncRowStates]);

  /** Stream one GGUF file down (transfer key `model:<repo>/<filename>`). The loop runs
   *  at module scope — route switches never touch it; only the Cancel button
   *  or closing the app stops it (staged bytes persist either way). */
  const downloadModel = (repo: string, file: LocalHfFileEntry) => {
    const transferId: `model:${string}` = `model:${repo}/${file.path}`;
    const parts = file.parts && file.parts.length > 1 ? file.parts : null;
    void startTransfer(transferId, {
      initial: { stage: 'download', asset: file.path, downloaded: 0, total: file.size, assetIndex: 1, assetTotal: parts?.length ?? 1 },
      request: (signal, onEvent) => parts
        ? api.downloadHfModelGroup(repo, parts, { signal, onEvent })
        : api.downloadHfModel(repo, file.path, {
          signal,
          // The tree API's LFS digest: the gateway verifies the finished file
          // before it becomes a registry row.
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(file.size > 0 ? { size: file.size } : {}),
          onEvent,
        }),
      onOk: (result: LocalModelDownloadResult) => {
        if (result.status === 'ok') {
          toast.success(t('localModels.modelDownloadDone'));
          // Flip the row to Installed now; the page's poll keeps it current
          // from here.
          void syncRowStates();
        } else if (result.code === 'download-aborted') toast.info(t('localModels.installCancelled'));
        else toast.error(result.error || result.message || t('localModels.modelDownloadFailed'));
      },
      onCancelled: () => toast.info(t('localModels.installCancelled')),
      onError: (message) => toast.error(message),
    });
  };

  /** Install one model from the engine's own catalog (its pinned files at its
   *  pinned commit). Transfer key `model:<repo>/<shard 1>` — the same strip, the same
   *  cancel path, the same resumable staged bytes as a Hub download. */
  const downloadCatalogModel = (family: LocalEngineCatalogFamily, model: LocalEngineCatalogModel) => {
    if (!catalogEngine) return;
    const anchor = catalogAnchor(model);
    const transferId: `model:${string}` = `model:${model.repo}/${anchor.path}`;
    void startTransfer(transferId, {
      initial: { stage: 'download', asset: anchor.path, downloaded: 0, total: model.downloadBytes, assetIndex: 1, assetTotal: model.files.length },
      request: (signal, onEvent) => api.downloadLocalCatalogModel(catalogEngine.id, family.id, model.id, model.repo, { signal, onEvent }),
      onOk: (result: LocalModelDownloadResult) => {
        if (result.status === 'ok') {
          toast.success(t('localModels.modelDownloadDone'));
          // "Downloaded" is not "runnable": the prepare step runs on its own now.
          // Say so, and say what to do when it could NOT start — the Pack button
          // on the installed row is the retry, and a long pack that dies halfway
          // is retried from there too.
          if (result.prepare?.status === 'started') toast.info(t('localModels.catalogPreparing'));
          else if (result.prepare?.status === 'refused') toast.info(t('localModels.catalogPrepareManual'));
          // Flip the row now; the page's poll keeps it current from here.
          void syncRowStates();
        } else if (result.code === 'download-aborted') toast.info(t('localModels.installCancelled'));
        else toast.error(result.error || result.message || t('localModels.modelDownloadFailed'));
      },
      onCancelled: () => toast.info(t('localModels.installCancelled')),
      onError: (message) => toast.error(message),
    });
  };

  /** Download / progress column — shared by every row shape. */
  /** The progress readout for a transfer, or null when nothing is running. Split out
   *  because a row's ACTION column has to branch on "is a transfer live here"
   *  BEFORE its installed/preparing state: a re-download from an installed row
   *  must show its progress, and a state that swallows it makes the click look
   *  like it did nothing. */
  const renderTransferProgress = (transferId: `model:${string}`): React.ReactNode | null => {
    const entry = transfers[transferId];
    const run = entry?.phase === 'active' ? entry.run : undefined;
    if (!run) return null;
    const ratio = run.total > 0 ? (run.downloaded / run.total) * 100 : 0;
    const pct = Math.min(100, Math.floor(ratio));
    // A multi-GB file at a few hundred KB/s stays under one percent for
    // minutes, and an integer readout then looks frozen — the click reads as
    // "nothing happened". Show the fraction below 10% and the byte counter
    // below it, so the row always moves.
    const pctLabel = run.total > 0 ? `${ratio < 10 ? ratio.toFixed(1) : String(pct)}%` : '';
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 150 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'space-between' }}>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums', minWidth: 34 }}>{pctLabel}</span>
          <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>
            {t('common.cancel')}
          </button>
        </div>
        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
          {run.total > 0 ? `${fmtBytes(run.downloaded)} / ${fmtSize(run.total)}` : fmtBytes(run.downloaded)}
        </span>
        <div style={{ height: 3, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.2s ease' }} />
        </div>
      </div>
    );
  };

  const renderTransferCell = (transferId: `model:${string}`, onStart: () => void) => renderTransferProgress(transferId) ?? (
    <button className="btn btn-sm btn-primary" style={ACTION_BTN_STYLE} onClick={onStart}>
      <Download size={13} />
      <span>{t('localModels.modelDownload')}</span>
    </button>
  );

  /** Registry-backed state of one downloaded row, shared by the engine catalog
   *  and the Hub tabs: `installed` offers a re-download in the SAME button box
   *  as the download it replaces (no separate "Installed" tag — the action
   *  already states the file is here), `preparing` says the bytes are here but
   *  the launch input is still being built. */
  const renderInstalledCell = (onReinstall: () => void) => (
    <button
      className="btn btn-sm"
      style={ACTION_BTN_STYLE}
      onClick={onReinstall}
      title={t('localModels.catalogReinstall')}
    >
      {t('localModels.catalogReinstall')}
    </button>
  );

  const renderPreparingCell = () => (
    <span className="catalog-preparing" title={t('localModels.catalogPreparing')}>
      <Loader2 size={12} style={SPIN} />
      <span>{t('localModels.runBuilding')}</span>
    </span>
  );

  const renderDownloadCell = (repo: string, file: LocalHfFileEntry) => {
    const transferId: `model:${string}` = `model:${repo}/${file.path}`;
    const state = rowStates[`${repo}/${file.path}`];
    return renderTransferProgress(transferId) ?? (
      state === 'preparing'
        ? renderPreparingCell()
        : state === 'installed'
          ? renderInstalledCell(() => downloadModel(repo, file))
          : renderTransferCell(transferId, () => downloadModel(repo, file))
    );
  };

  /** Speed column: fit/speed badge + estimate bar + `~N tok/s` readout. */
  const renderSpeedCell = (repo: string, file: LocalHfFileEntry) => {
    const speed = speedFor(repo, file);
    if (!speed) return <div style={{ width: 150, flexShrink: 0 }} />;
    const badge =
      speed.badge === 'smooth' ? { cls: 'badge badge-success', key: 'localModels.speedSmooth' }
      : speed.badge === 'run' ? { cls: 'badge badge-warning', key: 'localModels.speedRunnable' }
      : { cls: 'badge', key: 'localModels.speedStruggling' };
    const pct = Math.min(100, Math.round((speed.tps / 50) * 100));
    return (
      <div style={{ width: 150, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className={badge.cls}>{t(badge.key)}</span>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
            {t('localModels.estSpeed', { n: speed.tps })}
          </span>
        </div>
        <div style={{ height: 4, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
          <div
            style={{
              width: `${pct}%`,
              height: '100%',
              borderRadius: 999,
              background: speed.badge === 'smooth' ? 'var(--badge-success-text, var(--accent))' : speed.badge === 'run' ? 'var(--accent-amber)' : 'var(--text-dim)',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>
    );
  };

  /** Quant dropdown (selection carries its own size label), the row's second column. */
  const renderQuantCell = (repo: string, files: LocalHfFileEntry[]) => {
    const options: ComboboxOption[] = files.map((f) => ({
      value: f.path,
      label: f.quant ?? f.path,
      meta: `${fmtSize(f.size)}${f.shardCount != null && f.shardCount > 1 ? ` · ${t('localModels.shardBadge', { n: f.shardCount })}` : ''}`,
    }));
    const chosen = selectedFile[repo] && files.some((f) => f.path === selectedFile[repo])
      ? selectedFile[repo]
      : pickDefaultFile(files);
    return (
      <div style={{ width: 200, flexShrink: 0 }}>
        <Combobox
          options={options}
          value={chosen}
          onChange={(value) => setSelectedFile((prev) => ({ ...prev, [repo]: value }))}
          style={{ fontSize: 'var(--text-sm)', height: 30 }}
        />
      </div>
    );
  };

  /** The one card layout both tabs render: info | quant | speed | download. */
  const renderModelRow = (repo: string, name: string, metaLine: React.ReactNode, badges: React.ReactNode, files: LocalHfFileEntry[] | undefined, filesError: string | undefined) => {
    const shown = files ? visibleFiles(files) : undefined;
    if (files && shown && shown.length === 0) return null; // filtered out entirely
    const chosenPath = selectedFile[repo] && shown?.some((f) => f.path === selectedFile[repo])
      ? selectedFile[repo]
      : shown && shown.length > 0 ? pickDefaultFile(shown) : undefined;
    const chosenFile = shown?.find((f) => f.path === chosenPath);
    return (
      <div className="sub-card" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
          <ModelFamilyLogo name={name} repo={repo} size={36} />
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>{name}</span>
              {badges}
              <EngineCompatBadges compat={repoFiles[repo]?.engineCompat ?? null} engines={compatEngines} selected={compatEngine} />
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
              {metaLine}
            </div>
          </div>
        </div>
        {files && shown && shown.length > 0 && (
          <>
            {renderQuantCell(repo, shown)}
            {chosenFile && renderSpeedCell(repo, chosenFile)}
            {chosenFile && renderDownloadCell(repo, chosenFile)}
          </>
        )}
        {!files && (
          <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {filesError ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--accent-amber)' }}>
                <span>{t('localModels.loadFailed')}</span>
                <InfoTip text={filesError} variant="warning" />
              </span>
            ) : (
              <><Loader2 size={12} style={SPIN} /><span>{t('localModels.filesLoading')}</span></>
            )}
          </div>
        )}
      </div>
    );
  };

  const toggleModel = (repo: string) =>
    setOpenModel((prev) => (prev === repo ? null : repo));

  /**
   * The query moves the accordion too: its first surviving MODEL opens so the
   * sizes it matched are visible, and clearing the query folds every body. The
   * open state is set HERE, not in an effect, so the header and the body it
   * reveals land in the same render (no one-frame collapsed flash). An explicit
   * click still wins until the query changes again.
   */
  const changeCatalogQuery = (value: string) => {
    setCatalogQuery(value);
    const active = value.trim() !== '' || catalogFamily !== '';
    const first = active && catalog
      ? firstCatalogModelRepo(filterCatalogFamilies(catalog.families, value, catalogKindFilter, catalogCat, catalogFamily))
      : undefined;
    setOpenModel(first ?? null);
  };

  /** The kind filter moves the accordion exactly as the query does: the first
   *  model that survives opens, and going back to `all` folds everything. */
  const changeCatalogKind = (next: 'all' | CatalogKind) => {
    setCatalogKind(next);
    const applied = catalogKindFilterable ? next : 'all';
    const first = catalog && (applied !== 'all' || catalogCat !== 'all' || catalogQuery.trim() || catalogFamily !== '')
      ? firstCatalogModelRepo(filterCatalogFamilies(catalog.families, catalogQuery, applied, catalogCat, catalogFamily))
      : undefined;
    setOpenModel(first ?? null);
  };

  /** The use-case pills and the family filter follow the same rule: the first
   *  surviving model opens so the sizes behind the header are visible. Every
   *  axis is combined so an auto-open never points at a row another axis hid. */
  const changeCatalogCat = (next: 'all' | CatKey) => {
    setCatalogCat(next);
    const first = catalog && (next !== 'all' || catalogKindFilter !== 'all' || catalogQuery.trim() || catalogFamily !== '')
      ? firstCatalogModelRepo(filterCatalogFamilies(catalog.families, catalogQuery, catalogKindFilter, next, catalogFamily))
      : undefined;
    setOpenModel(first ?? null);
  };

  /** Family is the fourth filter axis; it narrows the size rows and therefore
   *  moves the accordion exactly like the other three. */
  const changeCatalogFamily = (next: string) => {
    setCatalogFamily(next);
    const first = catalog && (next !== '' || catalogKindFilter !== 'all' || catalogCat !== 'all' || catalogQuery.trim())
      ? firstCatalogModelRepo(filterCatalogFamilies(catalog.families, catalogQuery, catalogKindFilter, catalogCat, next))
      : undefined;
    setOpenModel(first ?? null);
  };

  /** Scrollspy for the folder-group anchors (detail view, `groups.size > 4`).
   *  The effect watches every `[data-hf-group]` block inside the scrolling
   *  list; the group whose block crosses the container's upper half becomes
   *  the pressed chip. Suppressed while a click-driven scrollIntoView flies
   *  (the pass-through groups would repaint the wrong chip mid-flight); the
   *  effect re-runs on `detailRepo` and the filter text because both rebuild
   *  the observed set. */
  useEffect(() => {
    const container = listScrollRef.current;
    if (!container || detailRepo == null) return;
    const blocks = Array.from(container.querySelectorAll<HTMLElement>('[data-hf-group]'));
    if (blocks.length === 0) return;
    const pick = () => {
      if (performance.now() < spySuppressUntil.current) return;
      const box = container.getBoundingClientRect();
      const mid = box.top + box.height / 2;
      let current: number | null = null;
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].getBoundingClientRect().top <= mid) current = i;
        else break;
      }
      setActiveAnchor(current);
    };
    pick();
    container.addEventListener('scroll', pick, { passive: true });
    return () => container.removeEventListener('scroll', pick);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- repoFiles[detailRepo] is the async tree read; its arrival rebuilds the observed blocks
  }, [detailRepo, fileFilter, detailRepo ? repoFiles[detailRepo]?.files : null]);

  return {
    market,
    marketQuery,
    setMarketQuery,
    marketLoading,
    runSearch,
    searchCat,
    setSearchCat,
    compatEngines,
    compatEngine,
    setCompatEngine,
    compatTierFor,
    repoFiles,
    loadRepoFiles,
    loadCurated,
    detailRepo,
    setDetailRepo,
    fileFilter,
    setFileFilter,
    activeAnchor,
    setActiveAnchor,
    spySuppressUntil,
    listScrollRef,
    fitOnly,
    setFitOnly,
    detect,
    vramBudget,
    visibleFiles,
    rowStates,
    cat,
    setCat,
    tabLoading,
    catalogEngines,
    catalogEngine,
    catalog,
    setCatalog,
    catalogGates,
    setCatalogGates,
    catalogLoading,
    setCatalogLoading,
    catalogError,
    setCatalogError,
    openModel,
    toggleModel,
    catalogQuery,
    changeCatalogQuery,
    changeCatalogKind,
    catalogKindFilterable,
    catalogKindFilter,
    catalogCat,
    changeCatalogCat,
    catalogFamily,
    changeCatalogFamily,
    showCatalogDetails,
    setShowCatalogDetails,
    resolveCatalogEngines,
    loadCatalog,
    runDetect,
    egressAtRead,
    setEgressAtRead,
    transfers,
    downloadModel,
    downloadCatalogModel,
    refreshTab,
    refreshing,
    renderModelRow,
    renderTransferProgress,
    renderTransferCell,
    renderInstalledCell,
    renderPreparingCell,
    renderDownloadCell,
    renderSpeedCell,
  };
}
