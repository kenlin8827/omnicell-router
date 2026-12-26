import { progressPercent } from '../../lib/progress';
/**
 * useMarketCore — the shared data plane behind the model-market page: HF
 * search state, curated/catalog reads, the repo-tree cache, the fit plane,
 * downloads, the transfer subscription, egress-read stamping and the download /
 * transfer cells the catalog and the version ladder consume.
 * The shell owns routing, the egress switch UI and the transfer strip; the
 * three tab components own nothing but rendering. Bodies moved verbatim from
 * the former single-file page — only their home changed. The per-tab browse
 * states live here (not in the remounting tab components) so a tab
 * round-trip keeps every filter and effect exactly as the single-file page
 * did.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Download, Loader2, RefreshCw } from 'lucide-react';
import {
  api,
  MarketRateLimitError,
  type LocalCatalogGates,
  type LocalDetectResponse,
  type LocalEgress,
  type LocalEngineCatalog,
  type LocalEngineCatalogMeta,
  type LocalEngineCatalogFamily,
  type LocalEngineCatalogModel,
  type LocalHfFileEntry,
  type LocalHfCompanionEntry,
  type LocalHfCompanionInput,
  type LocalHfEngineCompatTier,
  type LocalHfModelSummary,
  type LocalHfRecommendedMeta,
  type LocalHfRecommendedResponse,
  type LocalHfSearchResponse,
  type LocalModelDownloadResult,
} from '../../lib/api';
import { canPauseTransfer, cancelTransfer, ensureTransferDescriptor, getTransferSnapshot, hasTransferDescriptor, pauseTransfer, restartTransfer, resumeTransfer, startTransfer, subscribeTransfers } from '../../lib/transferStore';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { useLocalModelEgress } from '../../lib/useLocalModelEgress';
import type { LocalModelMirrorState } from '../../lib/useLocalModelMirror';
import { readLocalEngines, readLocalModels } from '../../lib/local-cache';
import {
  ACTION_BTN_STYLE,
  HF_SEARCH_CLIENT_FRESH_MS,
  PINNED_REPOS,
  hfBrowseMemory,
  isRepoFilesSettled,
  mergeRecommended,
  normalizeHfSearchKey,
  type RecommendedItem,
  type RepoFilesMemoryEntry,
  SPIN,
  activeFraction,
  catalogMemory,
  catalogAnchor,
  filterCatalogFamilies,
  firstCatalogModelRepo,
  catalogKindOf,
  fitBucket,
  fitBucketFits,
  fmtBytes,
  fmtSpeed,
  fmtSize,
  hfRateLimitScopeKey,
  quantBits,
  persistCatalogEngines,
  rateLimitMatches,
  readPersistedCatalogEngines,
  rememberCatalog,
  rememberHfBrowse,
  rememberHfSearchIn,
  rememberRepoFilesIn,
  rememberTable,
  sanitizeRememberedRepoFiles,
  OPTIONAL_ATTACHMENT_ROLES,
  type CatalogKind,
  type TabId,
} from './shared';
import { type CatKey } from '../../lib/hf-model-cats';
import { ICON_SIZE } from '../../lib/icon-size';

const INITIAL_RECOMMENDED_PROBES = 8;
/** Cap concurrent background repo-tree probes to 2 so HuggingFace metadata
 *  fetches never saturate the browser's 6-connection per-origin HTTP/1.1 pool
 *  and starve navigation to other console pages. */
const MAX_BG_PROBE_CONCURRENCY = 2;

/** The object `useMarketCore` returns: everything the shell and the three tab
 *  components read. Presentation state rides along so the tabs stay pure
 *  renderers (they unmount on every tab switch; this hook never does). */
export interface MarketCore {
  // HF search data plane
  market: LocalHfSearchResponse | null;
  marketQuery: string;
  setMarketQuery: React.Dispatch<React.SetStateAction<string>>;
  marketLoading: boolean;
  /** Search failure message shown inline when the result list stays empty or stale. */
  marketError: string | null;
  /** Epoch ms until a structured search rate-limit cooldown expires. */
  marketRateLimitedUntil: number | null;
  lastSearchQuery: string | null;
  runSearch: (query: string, opts?: { keepStale?: boolean; auto?: boolean; refresh?: boolean }) => Promise<void>;
  /** The repo a `?repo=` deep link names, validated by the shell. The search
   *  tab pins and expands it; its initial query is this id. */
  focusRepo: string | null;
  // Search-tab filter axes (held here so the refresh button can read them)
  searchCat: 'all' | CatKey;
  setSearchCat: React.Dispatch<React.SetStateAction<'all' | CatKey>>;
  /** Loaded engines that declare Hub-compat vocabulary — the engine filter's
   *  options. Empty = no engine can prove anything before download, so the
   *  control stays hidden. */
  compatEngines: { id: string; name: string; logo?: string }[];
  /** The engine whose compat tier the filter and every row badge read; `''` =
   *  the strongest tier across all loaded engines (no filtering). */
  compatEngine: string;
  setCompatEngine: React.Dispatch<React.SetStateAction<string>>;
  /** One repo's compat tier for the selected engine (or the aggregate). */
  compatTierFor: (repo: string) => LocalHfEngineCompatTier | null;
  /** Repo trees (the search results expand inline) */
  repoFiles: Record<string, RepoFilesMemoryEntry>;
  loadRepoFiles: (repo: string, opts?: { keepStale?: boolean; refresh?: boolean; signal?: AbortSignal }) => Promise<void>;
  /** Probe the trees a first screen needs; already-loaded/in-flight repos are
   *  skipped, so filters and remounts never re-burst the Hub. `concurrency`
   *  overrides the background pool width for an explicit, blocking filter. */
  ensureRepoFiles: (repos: string[], opts?: { keepStale?: boolean; refresh?: boolean; concurrency?: number }) => Promise<void>;
  loadCurated: (keepStale?: boolean) => Promise<void>;
  /** The Recommended tab's merged rows: pinned curated + live Hub trending. */
  recommended: RecommendedItem[];
  recommendedMeta: LocalHfRecommendedMeta | null;
  recommendedLoading: boolean;
  recommendedCompatLoading: boolean;
  // Fit plane (recommended cards + the expanded version tables)
  fitOnly: boolean;
  setFitOnly: React.Dispatch<React.SetStateAction<boolean>>;
  detect: LocalDetectResponse | null;
  vramBudget: number | null;
  /** True once the probe gave EITHER a VRAM or a RAM reading — the fit filter
   *  works on RAM-only machines too, not just on NVIDIA hosts. */
  fitAvailable: boolean;
  visibleFiles: (files: LocalHfFileEntry[]) => LocalHfFileEntry[];
  /** Fit bucket for one file on this machine, including "cannot fit": the
   *  version table labels those rows but withholds a speed they cannot reach.
   *  `null` = no probe. */
  fitFor: (bytes: number) => 'gpu' | 'split' | 'ram' | 'toobig' | null;
  /** Estimate for one Hub file's download size on this machine. Engine
   *  catalogs do not use it: they drive speed from `estTokPerSec` or the
   *  engine's own RAM plan. */
  speedForBytes: (repo: string, bytes: number) => { tps: number; badge: 'smooth' | 'run' | 'slow' } | null;
  /** Header headline for one Hub repo: the 4–8 bit band's estimate range on
   *  this machine. Null when no probe, a pinned engine, or no such quant. */
  speedRangeFor: (repo: string, files: LocalHfFileEntry[]) => { min: number; max: number } | null;
  rowStates: Record<string, 'installed' | 'preparing'>;
  // Recommended tab
  cat: 'all' | CatKey;
  setCat: React.Dispatch<React.SetStateAction<'all' | CatKey>>;
  tabLoading: boolean;
  // Catalog tab
  catalogEngines: { id: string; name: string; logo?: string }[];
  /** `/engines` answered at least once this session: the catalog tab strip —
  *  or its absence — is the registry's fact, not a still-pending read. */
  enginesAnswered: boolean;
  catalogEngine: { id: string; name: string; logo?: string } | null;
  catalog: LocalEngineCatalog | null;
  setCatalog: React.Dispatch<React.SetStateAction<LocalEngineCatalog | null>>;
  /** Provenance/freshness of the served table (ADR-0056): seed vs revalidated
   *  snapshot, whether a background pass is due, and the newest pass failure.
   *  Null until the first answer (or when the engine ships no catalog). */
  catalogMeta: LocalEngineCatalogMeta | null;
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
  loadCatalog: (engineId: string, refresh?: boolean) => Promise<void>;
  /** Swap in a remembered table for `engineId` and invalidate any in-flight
   *  catalog response so it can never overwrite this engine. */
  restoreCatalog: (engineId: string) => void;
  runDetect: () => Promise<LocalDetectResponse | null>;
  // Egress / mirror read stamps (the live values come from the shell's hooks)
  egressAtRead: LocalEgress | null;
  setEgressAtRead: React.Dispatch<React.SetStateAction<LocalEgress | null>>;
  mirrorAtRead: string | null;
  setMirrorAtRead: React.Dispatch<React.SetStateAction<string | null>>;
  // Transfers
  transfers: ReturnType<typeof getTransferSnapshot>;
  // Downloads
  downloadModel: (repo: string, file: LocalHfFileEntry, companionPaths?: string[]) => void;
  /** Extra files the repo ships beside the weights (drafters, projector). */
  companionsFor: (repo: string) => LocalHfCompanionEntry[];
  /** Companion paths a download will carry: projectors by default, no
   *  drafter until the operator picks one. */
  selectedCompanionPaths: (repo: string) => string[];
  /** Replace one repo's companion set (the companion dialog). */
  setCompanionPaths: (repo: string, paths: string[]) => void;
  /** The download payloads a Hub repo's companion picks map to. */
  companionInputs: (repo: string, paths?: string[]) => LocalHfCompanionInput[];
  /** Download extra files ALONE — the footer button's dialog (no weights,
   *  no registry row). The bytes sit where a later weights install fetches
   *  them, so that install reuses them. */
  downloadCompanions: (repo: string, companions: LocalHfCompanionInput[]) => void;
  /** Which of these companions already sit on disk, verified (`path` →
   *  downloaded). The picker badges them and counts only the rest; a failed
   *  read answers `{}` so the dialog degrades to a plain download list. */
  checkCompanions: (
    repo: string,
    files: Array<{ path: string; size?: number; sha256?: string; parts?: Array<{ path: string; size?: number; sha256?: string }> }>,
  ) => Promise<Record<string, boolean>>;
  downloadCatalogModel: (
    family: LocalEngineCatalogFamily,
    model: LocalEngineCatalogModel,
    opts?: { includeMmproj?: boolean; attachments?: string[] },
  ) => void;
  // Refresh (the header button)
  refreshTab: () => Promise<void>;
  refreshing: boolean;
  // Shared row renderers
  /** `showAsset` names the file the bytes belong to — needed where the block
   *  does not replace a row's own Download button (the companions footer). */
  renderTransferProgress: (transferId: string, opts?: { showAsset?: boolean }) => React.ReactNode | null;
  renderTransferCell: (transferId: `model:${string}`, onStart: () => void) => React.ReactNode;
  renderInstalledCell: (onReinstall: () => void) => React.ReactNode;
  renderPreparingCell: () => React.ReactNode;
  renderDownloadCell: (repo: string, file: LocalHfFileEntry, onStart?: () => void) => React.ReactNode;
}

export function useMarketCore(
  egressState: ReturnType<typeof useLocalModelEgress>,
  mirrorState: LocalModelMirrorState,
  tab: TabId,
  engineParam: string | undefined,
  focusRepo: string | null,
): MarketCore {
  const { t } = useI18n();
  const toast = useToast();
  const { egress, known: egressKnown } = egressState;
  const { endpoint: mirrorEndpoint, known: mirrorKnown } = mirrorState;
  const rateLimitScope = egressKnown && mirrorKnown ? hfRateLimitScopeKey(egress, mirrorEndpoint) : null;
  const settingsBusy = egressState.busy || mirrorState.busy;

  const [market, setMarket] = useState<LocalHfSearchResponse | null>(() => {
    if (focusRepo) return hfBrowseMemory?.searches[normalizeHfSearchKey(focusRepo)]?.response ?? null;
    return hfBrowseMemory?.lastResult ?? null;
  });
  const [marketQuery, setMarketQuery] = useState(() => focusRepo ?? hfBrowseMemory?.lastQuery ?? '');
  const [lastSearchQuery, setLastSearchQuery] = useState<string | null>(() => {
    if (focusRepo) {
      const key = normalizeHfSearchKey(focusRepo);
      return hfBrowseMemory?.searches[key] ? key : null;
    }
    return hfBrowseMemory?.lastResult ? normalizeHfSearchKey(hfBrowseMemory.lastQuery) : null;
  });
  const [marketLoading, setMarketLoading] = useState(false);
  const [searchRefreshing, setSearchRefreshing] = useState(false);
  const [marketError, setMarketError] = useState<string | null>(null);
  /** Search cooldown tagged with the route it was charged to, so switching
   *  mirror/egress never inherits the previous route's countdown. */
  const [marketRateLimit, setMarketRateLimit] = useState<{ scope: string | null; epoch: number; until: number } | null>(null);
  const [scopeEpoch, setScopeEpoch] = useState(0);
  /** Fit + category filter pills (recommended tab; fit-only on search). */
  const [fitOnly, setFitOnly] = useState(false);
  const [cat, setCat] = useState<'all' | CatKey>('all');
  /** Use-case axis of the HuggingFace search tab. Separate from `cat` for the
   *  same reason as `catalogCat`: the three tabs filter apart. */
  const [searchCat, setSearchCat] = useState<'all' | CatKey>('all');
  /** The engine the search tab's compat filter and every row badge read.
   *  `''` = every loaded engine (the aggregate strongest tier). Options arrive
   *  with the same `/engines` read that paints the catalog tabs. */
  const [compatEngines, setCompatEngines] = useState<{ id: string; name: string; logo?: string }[]>(catalogMemory?.compatEngines ?? []);
  const [compatSelection, setCompatEngine] = useState('');
  const [tabLoading, setTabLoading] = useState(false);
  /** Gate the trending read behind the registry read: the tab bar and every
   *  catalog tab are decided by `/engines`, and a fresh page must dispatch
   *  that request first (the browser's per-origin queue is shallow). */
  const [enginesAnswered, setEnginesAnswered] = useState(catalogMemory?.answered === true);
  const [recommendedAnswer, setRecommendedAnswer] = useState<LocalHfRecommendedResponse>();
  const [pinnedModels, setPinnedModels] = useState<LocalHfModelSummary[]>([]);
  const [recommendedLoading, setRecommendedLoading] = useState(false);
  const pinnedStats = useMemo(() => {
    const map: Record<string, LocalHfModelSummary> = {};
    for (const row of pinnedModels) map[row.id] = row;
    return map;
  }, [pinnedModels]);
  const recommended = useMemo(() => mergeRecommended(recommendedAnswer?.items, pinnedStats), [recommendedAnswer, pinnedStats]);
  const recommendedMeta = recommendedAnswer?.meta ?? null;
  const recommendedRef = useRef<RecommendedItem[]>(recommended);
  useEffect(() => {
    recommendedRef.current = recommended;
  }, [recommended]);
  /** Repo files currently rendered by the market. Reads always go through the gateway. */
  const [repoFiles, setRepoFiles] = useState<Record<string, RepoFilesMemoryEntry>>(() => (
    hfBrowseMemory ? sanitizeRememberedRepoFiles(hfBrowseMemory.repoFiles) : {}
  ));
  const repoFilesRef = useRef(repoFiles);
  const updateRepoFiles = useCallback((
    updater: (prev: Record<string, RepoFilesMemoryEntry>) => Record<string, RepoFilesMemoryEntry>,
  ) => {
    const next = updater(repoFilesRef.current);
    repoFilesRef.current = next;
    rememberHfBrowse({ repoFiles: sanitizeRememberedRepoFiles(next) });
    setRepoFiles(next);
  }, []);
  /** Cancels in-flight background HF probes on unmount so leaving the market
   *  immediately frees browser connections for the destination page. */
  const unmountAbortRef = useRef<AbortController>(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    unmountAbortRef.current = controller;
    return () => {
      controller.abort();
    };
  }, []);
  const searchAbortRef = useRef<AbortController | null>(null);
  const marketAutoRetriedRef = useRef(false);
  const marketQueryRef = useRef(marketQuery);
  useEffect(() => {
    marketQueryRef.current = marketQuery;
  }, [marketQuery]);
  /** Repo → companion paths the operator picked. Absent = the default set
   *  (projectors, no drafter). */
  const [selectedCompanions, setSelectedCompanions] = useState<Record<string, string[]>>({});
  /** A selection naming an engine the registry no longer lists falls back to
   *  the aggregate instead of pinning a filter nothing can satisfy. */
  const compatEngine = compatEngines.some((engine) => engine.id === compatSelection) ? compatSelection : '';
  const compatTierFor = useCallback((repo: string): LocalHfEngineCompatTier | null => {
    const compat = repoFiles[repo]?.engineCompat;
    if (!compat) return null;
    return compatEngine ? compat.engines[compatEngine] ?? null : compat.tier;
  }, [repoFiles, compatEngine]);
  const inFlight = useRef<Map<string, Promise<void>>>(new Map());
  /** Sequence guards: a slow answer for a previous query/engine must never
   *  overwrite the one now on screen. */
  const searchSeqRef = useRef(0);
  /** Per-engine catalog ownership: only the newest read for an engine may
   *  write its cache; only the engine currently shown may update the UI. */
  const catalogTokenRef = useRef(0);
  const catalogLatestRef = useRef<Map<string, number>>(new Map());
  const catalogInFlight = useRef<Map<string, { promise: Promise<void>; refresh: boolean; token: number }>>(new Map());
  const catalogShownRef = useRef<string | null>(engineParam ?? null);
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
   *  first frame instead of behind the engines fetch. A reload wipes the
   *  module-scope memory, so the last registry answer this browser saw is
   *  read from the persisted copy — the engine tabs (and the bare `catalog`
   *  route's normalization to its first tab) paint on the FIRST frame and the
   *  registry revalidates behind them. A registry answer that does not include
   *  a seeded id redirects exactly as before — the seed never overrides what
   *  the registry says. */
  const [catalogEngines, setCatalogEngines] = useState<{ id: string; name: string; logo?: string }[]>(() => {
    if (catalogMemory) return catalogMemory.engines;
    const persisted = readPersistedCatalogEngines();
    if (engineParam && !persisted.some((engine) => engine.id === engineParam)) {
      return [{ id: engineParam, name: engineParam }, ...persisted];
    }
    if (persisted.length > 0) return persisted;
    return engineParam ? [{ id: engineParam, name: engineParam }] : [];
  });
  /** The tab the route names (`catalog/<engineId>`); a bare `catalog` or an
   *  id the registry no longer reports normalizes to the first engine — the
   *  same replace rule the unknown-tab redirect below applies to the tab
   *  segment itself. (Before the registry answers, the optimistic seed above
   *  makes the URL's own engine the match.) */
  const catalogEngine = catalogEngines.find((e) => e.id === engineParam) ?? catalogEngines[0] ?? null;
  const initialTable = engineParam ? catalogMemory?.tables[engineParam] : undefined;
  const [catalog, setCatalog] = useState<LocalEngineCatalog | null>(initialTable?.catalog ?? null);
  const [catalogMeta, setCatalogMeta] = useState<LocalEngineCatalogMeta | null>(initialTable?.meta ?? null);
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
  const [egressAtRead, setEgressAtReadState] = useState<LocalEgress | null>(() => hfBrowseMemory?.egressAtRead ?? null);
  const egressAtReadRef = useRef<LocalEgress | null>(egressAtRead);
  const setEgressAtRead: React.Dispatch<React.SetStateAction<LocalEgress | null>> = useCallback((value) => {
    const next = typeof value === 'function' ? value(egressAtReadRef.current) : value;
    egressAtReadRef.current = next;
    rememberHfBrowse({ egressAtRead: next });
    setEgressAtReadState(next);
  }, []);
  const egressRef = useRef<LocalEgress>('direct');
  const knownRef = useRef(false);
  /** The effective mirror the rows currently on screen were read from. Same
   *  stale-list contract as the egress stamp: a switch applies to the NEXT
   *  read, and the notice points the operator at the refresh button. */
  const [mirrorAtRead, setMirrorAtReadState] = useState<string | null>(() => hfBrowseMemory?.mirrorAtRead ?? null);
  const mirrorAtReadRef = useRef<string | null>(mirrorAtRead);
  const setMirrorAtRead: React.Dispatch<React.SetStateAction<string | null>> = useCallback((value) => {
    const next = typeof value === 'function' ? value(mirrorAtReadRef.current) : value;
    mirrorAtReadRef.current = next;
    rememberHfBrowse({ mirrorAtRead: next });
    setMirrorAtReadState(next);
  }, []);
  const mirrorRef = useRef('');
  const mirrorKnownRef = useRef(false);
  const rateLimitScopeRef = useRef(rateLimitScope);
  const settingsBusyRef = useRef(settingsBusy);
  const scopeEpochRef = useRef(scopeEpoch);
  const prevSettingsBusyRef = useRef(settingsBusy);
  useEffect(() => {
    egressRef.current = egress;
    knownRef.current = egressKnown;
    mirrorRef.current = mirrorEndpoint;
    mirrorKnownRef.current = mirrorKnown;
    rateLimitScopeRef.current = rateLimitScope;
    settingsBusyRef.current = settingsBusy;
    scopeEpochRef.current = scopeEpoch;
  }, [egress, egressKnown, mirrorEndpoint, mirrorKnown, rateLimitScope, settingsBusy, scopeEpoch]);
  /** A committed settings switch starts a fresh cooldown epoch: reads that
   *  began under the previous settings can no longer lend their 429 to the
   *  new mirror. Initial settings loading alone does not bump it. */
  useEffect(() => {
    if (settingsBusy) {
      prevSettingsBusyRef.current = true;
      return;
    }
    if (prevSettingsBusyRef.current) {
      prevSettingsBusyRef.current = false;
      setScopeEpoch((epoch) => epoch + 1);
    }
  }, [settingsBusy]);
  /** Stamp the egress and mirror a finished read used. Skipped while a saved
   *  setting is still unknown: the backend read the SAVED value, which the page
   *  has not seen yet, so stamping the local default would invent a stale
   *  warning on every load. */
  const markRead = useCallback(() => {
    if (knownRef.current) setEgressAtRead(egressRef.current);
    if (mirrorKnownRef.current) setMirrorAtRead(mirrorRef.current);
  }, [setEgressAtRead, setMirrorAtRead]);
  /** Route metadata captured at read start (a settings switch must not file
   *  the late answer under the new route). Requests issued while a settings
   *  PUT is still saving carry no scope string; the epoch bump on commit hides
   *  them instead. */
  const captureRateLimitRoute = useCallback((): { scope: string | null; epoch: number } => ({
    scope: settingsBusyRef.current ? null : rateLimitScopeRef.current,
    epoch: scopeEpochRef.current,
  }), []);

  /** Fetch one repo's GGUF tree once; concurrent callers share the flight.
   *  `keepStale` re-reads WITHOUT dropping the rows already on screen (a
   *  refresh, unlike a first read): the operator sees the old quants until the
   *  new answer lands, instead of the list collapsing to spinners. */
  const loadRepoFiles = useCallback((repo: string, opts?: { keepStale?: boolean; refresh?: boolean; signal?: AbortSignal }): Promise<void> => {
    const forceRefresh = opts?.refresh === true || opts?.keepStale === true;
    const refreshKey = `refresh:${repo}`;
    const flightKey = forceRefresh ? refreshKey : repo;
    const shared = inFlight.current.get(refreshKey) ?? (forceRefresh ? undefined : inFlight.current.get(repo));
    if (shared) return shared;
    if (!forceRefresh && isRepoFilesSettled(repoFilesRef.current[repo])) {
      return Promise.resolve();
    }
    const route = captureRateLimitRoute();
    updateRepoFiles((prev) => rememberRepoFilesIn(
      prev,
      repo,
      { ...prev[repo], loading: true, error: undefined, rateLimitedUntil: undefined, rateLimitScope: undefined, rateLimitEpoch: undefined },
    ));
    let flight!: Promise<void>;
    flight = (async () => {
      try {
        const data = await api.getHfModelFiles(repo, { signal: opts?.signal, refresh: forceRefresh });
        if (inFlight.current.get(flightKey) !== flight) return;
        const entry = {
          loading: false,
          files: data.files.filter((f) => f.path.toLowerCase().endsWith('.gguf')),
          companions: data.companions ?? [],
          engineCompat: data.engineCompat ?? null,
        };
        updateRepoFiles((prev) => rememberRepoFilesIn(prev, repo, entry));
        markRead();
      } catch (err) {
        if (inFlight.current.get(flightKey) !== flight) return;
        if ((err instanceof DOMException && err.name === 'AbortError') || opts?.signal?.aborted) {
          updateRepoFiles((prev) => {
            const cur = prev[repo];
            if (!cur) return prev;
            if (cur.files) return { ...prev, [repo]: { ...cur, loading: false } };
            const next = { ...prev };
            delete next[repo];
            return next;
          });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const rateLimited = err instanceof MarketRateLimitError;
        const rateLimitFields = rateLimited
          ? {
              rateLimitedUntil: Date.now() + Math.max(0, err.retryAfterMs),
              rateLimitScope: route.scope,
              rateLimitEpoch: route.epoch,
            }
          : { rateLimitedUntil: undefined, rateLimitScope: undefined, rateLimitEpoch: undefined };
        updateRepoFiles((prev) => rememberRepoFilesIn(
          prev,
          repo,
          forceRefresh
            ? { ...prev[repo], loading: false, error: message, ...rateLimitFields }
            : { loading: false, error: message, ...rateLimitFields },
        ));
      }
    })();
    if (forceRefresh) inFlight.current.delete(repo);
    inFlight.current.set(flightKey, flight);
    void flight.finally(() => {
      if (inFlight.current.get(flightKey) === flight) inFlight.current.delete(flightKey);
    }).catch(() => undefined);
    return flight;
  }, [markRead, captureRateLimitRoute, updateRepoFiles]);

  /** Run a batch of background repo-tree probes with a low concurrency cap so
   *  they never saturate the browser's 6-connection per-origin pool. */
  const probeReposPool = useCallback(async (repos: string[], opts?: { keepStale?: boolean; refresh?: boolean; signal?: AbortSignal; concurrency?: number }): Promise<void> => {
    const queue = [...new Set(repos)];
    if (queue.length === 0) return;
    const signal = opts?.signal ?? unmountAbortRef.current.signal;
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length && !signal.aborted) {
        const repo = queue[cursor++];
        if (!repo) break;
        await loadRepoFiles(repo, { keepStale: opts?.keepStale, refresh: opts?.refresh, signal });
      }
    };
    const width = Math.min(opts?.concurrency ?? MAX_BG_PROBE_CONCURRENCY, queue.length);
    const workers = Array.from({ length: width }, () => worker());
    await Promise.all(workers);
  }, [loadRepoFiles]);


  const runSearch = useCallback(async (query: string, opts?: { keepStale?: boolean; auto?: boolean; refresh?: boolean }) => {
    if (opts?.auto !== true) marketAutoRetriedRef.current = false;
    const routeStale =
      (knownRef.current && egressAtReadRef.current != null && egressAtReadRef.current !== egressRef.current)
      || (mirrorKnownRef.current && mirrorAtReadRef.current != null && mirrorAtReadRef.current !== mirrorRef.current);
    const effectiveRefresh = opts?.refresh === true || (routeStale && opts?.auto !== true);
    const normalizedKey = normalizeHfSearchKey(query);
    const cachedEntry = hfBrowseMemory?.searches[normalizedKey];

    if (!effectiveRefresh && !opts?.keepStale && cachedEntry) {
      const fresh =
        !cachedEntry.response.stale
        && !cachedEntry.response.lastError
        && Date.now() - cachedEntry.fetchedAt < HF_SEARCH_CLIENT_FRESH_MS;
      if (fresh) {
        searchAbortRef.current?.abort();
        searchSeqRef.current += 1;
        setMarketError(null);
        setMarketRateLimit(null);
        setMarketLoading(false);
        setMarket(cachedEntry.response);
        setLastSearchQuery(normalizedKey);
        rememberHfBrowse({ lastQuery: query, lastResult: cachedEntry.response });
        const firstScreen = cachedEntry.response.models
          .slice(0, INITIAL_RECOMMENDED_PROBES)
          .map((model) => model.id)
          .filter((id) => !isRepoFilesSettled(repoFilesRef.current[id]));
        if (firstScreen.length > 0) {
          void probeReposPool(firstScreen, { signal: unmountAbortRef.current.signal });
        }
        return;
      }
    }

    const seq = ++searchSeqRef.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const signal = AbortSignal.any([controller.signal, unmountAbortRef.current.signal]);
    const route = captureRateLimitRoute();
    setMarketLoading(true);
    setMarketError(null);
    setMarketRateLimit(null);
    if (!opts?.keepStale) {
      if (cachedEntry) {
        setMarket(cachedEntry.response);
        setLastSearchQuery(normalizedKey);
      } else {
        setMarket(null); // drop the previous result list while the new one loads
        setLastSearchQuery(null);
      }
    }
    try {
      const results = await api.searchHfModels(query, 24, { signal, refresh: effectiveRefresh });
      if (seq !== searchSeqRef.current || signal.aborted) return;
      setMarket(results);
      setLastSearchQuery(normalizedKey);
      rememberHfBrowse({
        lastQuery: query,
        lastResult: results,
        searches: rememberHfSearchIn(hfBrowseMemory?.searches ?? {}, query, {
          response: results,
          fetchedAt: Date.now(),
        }),
      });
      markRead();
      // Paint results IMMEDIATELY once the search API answers; repo trees
      // hydrate progressively in the background with a 2-slot pool instead of
      // holding a blank spinner across 24 HuggingFace round trips.
      setMarketLoading(false);
      const firstScreen = results.models.slice(0, INITIAL_RECOMMENDED_PROBES).map((model) => model.id);
      if (effectiveRefresh) {
        const probeTargets = [
          ...firstScreen,
          ...results.models
            .slice(INITIAL_RECOMMENDED_PROBES)
            .map((model) => model.id)
            .filter((id) => repoFilesRef.current[id] != null),
        ];
        setSearchRefreshing(true);
        try {
          await probeReposPool(probeTargets, { keepStale: true, refresh: true, signal });
        } finally {
          if (seq === searchSeqRef.current) setSearchRefreshing(false);
        }
      } else {
        const uncached = firstScreen.filter((id) => !isRepoFilesSettled(repoFilesRef.current[id]));
        if (uncached.length > 0) void probeReposPool(uncached, { signal });
      }
    } catch (err) {
      if ((err instanceof DOMException && err.name === 'AbortError') || signal.aborted) return;
      if (seq !== searchSeqRef.current) return;
      if (err instanceof MarketRateLimitError) {
        setMarketError(err.message);
        setMarketRateLimit({
          scope: route.scope,
          epoch: route.epoch,
          until: Date.now() + Math.max(0, err.retryAfterMs),
        });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setMarketError(message);
      toast.error(message);
    } finally {
      if (seq === searchSeqRef.current) setMarketLoading(false);
    }
  }, [toast, markRead, probeReposPool, captureRateLimitRoute]);

  const marketRateLimitActive = marketRateLimit != null &&
    rateLimitMatches(marketRateLimit.scope, marketRateLimit.epoch, rateLimitScope, scopeEpoch);
  const marketRateLimitedUntil = marketRateLimitActive ? marketRateLimit!.until : null;
  const visibleMarketError = marketRateLimit != null && !marketRateLimitActive ? null : marketError;

  useEffect(() => {
    if (marketRateLimitedUntil == null || marketAutoRetriedRef.current) return;
    const delay = marketRateLimitedUntil - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => {
      if (marketAutoRetriedRef.current) return;
      marketAutoRetriedRef.current = true;
      void runSearch(marketQueryRef.current, { keepStale: true, auto: true });
    }, delay + 100);
    return () => clearTimeout(timer);
  }, [marketRateLimitedUntil, runSearch]);

  /** Switching mirror/egress after a rate-limited search retries the current
   *  query on the new route once the settings save settles. */
  useEffect(() => {
    if (settingsBusy || marketRateLimit == null) return;
    if (rateLimitMatches(marketRateLimit.scope, marketRateLimit.epoch, rateLimitScope, scopeEpoch)) return;
    setMarketRateLimit(null);
    setMarketError(null);
    void runSearch(marketQueryRef.current, { keepStale: true, refresh: true });
  }, [settingsBusy, marketRateLimit, rateLimitScope, scopeEpoch, runSearch]);

  const visibleRepoFiles = useMemo<Record<string, RepoFilesMemoryEntry>>(() => {
    let changed = false;
    const next: Record<string, RepoFilesMemoryEntry> = {};
    for (const [repo, entry] of Object.entries(repoFiles)) {
      if (entry.rateLimitedUntil == null ||
          rateLimitMatches(entry.rateLimitScope, entry.rateLimitEpoch, rateLimitScope, scopeEpoch)) {
        next[repo] = entry;
        continue;
      }
      changed = true;
      const { rateLimitedUntil: _until, rateLimitScope: _scope, rateLimitEpoch: _epoch, ...rest } = entry;
      next[repo] = rest;
    }
    return changed ? next : repoFiles;
  }, [repoFiles, rateLimitScope, scopeEpoch]);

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
  const resolveCatalogEngines = useCallback(async (): Promise<{ id: string; name: string; logo?: string }[]> => {
    try {
      const engines = await readLocalEngines();
      // The per-engine console switch (ADR-0045 §10): a disabled engine ships
      // no tab and no compat-filter entry — its download route refuses anyway,
      // so a browsable table (or a "runs on X" chip) whose every click fails
      // is the worse lie. Enabling it brings both back on the next read.
      const registry = engines.engines.map((engine) => ({ id: engine.id, name: engine.name, ...(engine.logo ? { logo: engine.logo } : {}), enabled: engine.enabled !== false, hubCompat: engine.runtime?.hubCompat === true, catalog: engine.runtime?.catalog === true }));
      const list = registry.filter((engine) => engine.enabled && engine.catalog).map(({ id, name, logo }) => ({ id, name, ...(logo ? { logo } : {}) }));
      const compat = registry.filter((engine) => engine.enabled && engine.hubCompat).map(({ id, name, logo }) => ({ id, name, ...(logo ? { logo } : {}) }));
      setCatalogEngines(list);
      setCompatEngines(compat);
      rememberCatalog({ engines: list, compatEngines: compat, answered: true });
      persistCatalogEngines(list);
      setEnginesAnswered(true);
      if (list.length === 0) {
        catalogShownRef.current = null;
        setCatalog(null);
        setCatalogMeta(null);
        setCatalogGates({});
        setCatalogError(null);
        setCatalogLoading(false);
      }
      return list;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      catalogShownRef.current = null;
      setCatalogEngines([]);
      setCompatEngines([]);
      setCatalog(null);
      setCatalogMeta(null);
      setCatalogGates({});
      setCatalogError(message);
      setCatalogLoading(false);
      rememberCatalog({ engines: [], compatEngines: [], answered: true });
      setEnginesAnswered(true);
      return [];
    }
  }, []);

  /** The engine's own catalog table (a gateway memory read over the committed
   *  module table, ADR-0045 §5). Concurrent callers for the same engine share
   *  one flight — an effect rerun must never replace an awaited `refresh=1`
   *  read with a plain cached read. */
  const loadCatalog = useCallback((engineId: string, refresh?: boolean): Promise<void> => {
    const existing = catalogInFlight.current.get(engineId);
    const reusable = existing && (!refresh || existing.refresh) ? existing : null;
    const switched = catalogShownRef.current !== engineId;
    catalogShownRef.current = engineId;
    if (switched) {
      // Never paint one engine's table under another engine's tab while the
      // new read is in flight; a remembered copy is restored by `restoreCatalog`.
      setCatalog(null);
      setCatalogMeta(null);
      setCatalogGates({});
      setCatalogError(null);
    }
    setCatalogLoading(true);
    rememberTable(engineId, { pending: true });
    if (reusable) return reusable.promise;

    const token = ++catalogTokenRef.current;
    catalogLatestRef.current.set(engineId, token);
    const flight = (async () => {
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
        const meta = answer.catalogMeta ?? null;
        if (catalogLatestRef.current.get(engineId) !== token) return;
        rememberTable(engineId, { pending: false, catalog: answer.catalog, meta, gates: answer.gates ?? {}, error: message });
        if (catalogShownRef.current !== engineId) return;
        setCatalog(answer.catalog);
        setCatalogMeta(meta);
        setCatalogGates(answer.gates ?? {});
        setCatalogError(message);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (catalogLatestRef.current.get(engineId) !== token) return;
        rememberTable(engineId, { pending: false, catalog: null, meta: null, gates: {}, error: message });
        if (catalogShownRef.current !== engineId) return;
        setCatalog(null);
        setCatalogMeta(null);
        setCatalogGates({});
        setCatalogError(message);
      } finally {
        if (catalogLatestRef.current.get(engineId) === token && catalogShownRef.current === engineId) {
          setCatalogLoading(false);
        }
      }
    })();
    const entry = { promise: flight, refresh: refresh === true, token };
    catalogInFlight.current.set(engineId, entry);
    void flight.finally(() => {
      if (catalogInFlight.current.get(engineId) === entry) catalogInFlight.current.delete(engineId);
    }).catch(() => undefined);
    return flight;
  }, []);

  /** Swap the active catalog state to one engine's remembered table. Any
   *  in-flight response for another engine can no longer touch the UI because
   *  `catalogShownRef` now names this one. */
  const restoreCatalog = useCallback((engineId: string) => {
    catalogShownRef.current = engineId;
    const table = catalogMemory?.tables[engineId];
    setCatalog(table?.catalog ?? null);
    setCatalogMeta(table?.meta ?? null);
    setCatalogGates(table?.gates ?? {});
    setCatalogError(table?.error ?? null);
    setCatalogLoading(false);
  }, []);

  /** The recommended tab's initial probe: the first screenful, not every row.
   *  Remaining cards load on expand (`ensureRepoFiles`), and an explicit
   *  refresh re-reads the whole current list. Runs through the concurrency-capped
   *  background pool so cards paint immediately and browser connections stay free. */
  const loadCurated = useCallback(async (keepStale?: boolean) => {
    if (keepStale) setTabLoading(true);
    try {
      const repos = recommendedRef.current.map((row) => row.repo);
      const probe = keepStale ? repos : repos.slice(0, INITIAL_RECOMMENDED_PROBES);
      await probeReposPool(probe, keepStale ? { keepStale: true } : undefined);
    } finally {
      if (keepStale) setTabLoading(false);
    }
  }, [probeReposPool]);

  const ensureRepoFiles = useCallback(async (repos: string[], opts?: { keepStale?: boolean; refresh?: boolean; concurrency?: number }) => {
    const forceRefresh = opts?.refresh === true || opts?.keepStale === true;
    const pending = forceRefresh
      ? repos
      : repos.filter((repo) => !isRepoFilesSettled(repoFilesRef.current[repo]));
    await probeReposPool(pending, opts);
  }, [probeReposPool]);

  // A selected engine judges the whole recommendation list. Track unresolved
  // trees from the first render, including reads already owned by another
  // caller: loadRepoFiles shares the in-flight promise instead of starting a
  // second read.
  const recommendedCompatLoading = !!compatEngine && recommended.some(({ repo }) => {
    const state = repoFiles[repo];
    return !state || state.loading;
  });
  useEffect(() => {
    if (tab === 'recommended' && compatEngine) {
      void ensureRepoFiles(recommended.map(({ repo }) => repo));
    }
  }, [tab, compatEngine, recommended, ensureRepoFiles]);

  const recommendedRead = useRef<AbortController | null>(null);
  const readRecommended = useCallback(async (refresh = false) => {
    recommendedRead.current?.abort();
    const controller = new AbortController();
    recommendedRead.current = controller;
    const signal = controller.signal;
    setRecommendedLoading(true);
    if (PINNED_REPOS.length > 0) {
      void api.getHfModelSummaries(PINNED_REPOS, { signal, refresh })
        .then(({ models }) => {
          if (!signal.aborted) setPinnedModels(models);
        })
        .catch(() => undefined);
    }
    try {
      const answer = await api.getHfRecommended({ signal, refresh, wait: refresh, force: refresh });
      if (!signal.aborted) {
        setRecommendedAnswer(answer);
        markRead();
      }
    } catch {
      // Keep the current rows if the gateway cannot be reached.
    } finally {
      if (!signal.aborted) setRecommendedLoading(false);
    }
  }, [markRead]);
  useEffect(() => {
    if (tab !== 'recommended' || !enginesAnswered) return;
    void readRecommended();
    return () => recommendedRead.current?.abort();
  }, [tab, enginesAnswered, readRecommended]);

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
      await Promise.allSettled([readRecommended(true), loadCurated(true)]);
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
    // Search: re-run the query it was showing (empty query = the default listing).
    await runSearch(marketQuery, { keepStale: true, refresh: true });
  }, [tab, marketQuery, loadCurated, readRecommended, resolveCatalogEngines, loadCatalog, runSearch, catalogEngine?.id]);

  /** The active tab's own in-flight flag, so the header shows one spinner. */
  const refreshing = tab === 'recommended'
    ? tabLoading || recommendedLoading || recommendedCompatLoading
    : tab === 'catalog'
      ? catalogLoading
      : marketLoading || searchRefreshing;

  const vramBudget = detect?.report.vramMb != null ? detect.report.vramMb * 1_048_576 * 0.92 : null;
  const ramBudget = detect?.report.ramMb != null ? detect.report.ramMb * 1_048_576 * 0.9 : null;
  const fitAvailable = vramBudget != null || ramBudget != null;

  /** Hardware-fit bucket for one file. A RAM-only probe (no NVIDIA VRAM
   *  reading) still answers `ram` / `toobig`, so the fit filter works there;
   *  null only when the probe gave no budget at all. */
  const fitFor = (bytes: number): 'gpu' | 'split' | 'ram' | 'toobig' | null =>
    fitBucket(bytes, vramBudget, ramBudget);

  /** Rough tokens/s for one download size on this machine (see header comment). */
  const speedForBytes = (repo: string, bytes: number): { tps: number; badge: 'smooth' | 'run' | 'slow' } | null => {
    const fit = fitFor(bytes);
    if (!fit) return null;
    let bandwidth = 50; // GB/s — dual-channel system RAM ballpark
    if (fit === 'gpu') bandwidth = 250; // VRAM ballpark
    else if (fit === 'split') bandwidth = 110;
    const frac = activeFraction(repo);
    const touchedGB = Math.max(0.3, (bytes * (frac ?? 1)) / 1e9);
    const tps = Math.max(1, Math.round(bandwidth / touchedGB));
    return { tps, badge: tps >= 12 ? 'smooth' : tps >= 4 ? 'run' : 'slow' };
  };


  /** Files visible under the current `localModels.fitOnly` filter. On a
   *  VRAM machine GPU/split placements fit (a RAM-only placement is hidden);
   *  on a RAM-only machine the `ram` bucket is the runnable placement and only
   *  `toobig` is hidden. No probe budget keeps every file (filter is a no-op). */
  const visibleFiles = useCallback(
    (files: LocalHfFileEntry[]): LocalHfFileEntry[] => {
      if (!fitOnly || !fitAvailable) return files;
      return files.filter((f) => fitBucketFits(fitFor(f.size), vramBudget));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fitOnly, fitAvailable, vramBudget, ramBudget],
  );

  /** The card-header headline: the 4–8 bit band's estimate range. The band
   *  keeps the summary out of the 1–3 bit and BF16 endpoints, which describe
   *  niche choices rather than the working band. */
  const speedRangeFor = (repo: string, files: LocalHfFileEntry[]): { min: number; max: number } | null => {
    if (compatEngine) return null; // rows withhold the generic estimate when an engine is pinned
    let min = Infinity;
    let max = -Infinity;
    for (const file of visibleFiles(files)) {
      const bits = quantBits(file.quant);
      if (bits == null || bits < 4 || bits > 8) continue;
      if (fitFor(file.size) === 'toobig') continue;
      const speed = speedForBytes(repo, file.size);
      if (speed == null) continue;
      if (speed.tps < min) min = speed.tps;
      if (speed.tps > max) max = speed.tps;
    }
    return min === Infinity ? null : { min, max };
  };

  /** Every extra file the repo ships beside the weights. */
  const companionsFor = (repo: string): LocalHfCompanionEntry[] => repoFiles[repo]?.companions ?? [];

  /** The default companion set: ONE projector rides along (a vision model
   *  without it cannot read images; the repo ships alternates at different
   *  precisions, so the smallest is the cheapest working one), and no
   *  drafter (speculative decoding is an optional speedup the operator
   *  picks). */
  const defaultCompanionPaths = (repo: string): string[] => {
    const projectors = companionsFor(repo).filter((file) => file.role === 'projector');
    const smallest = [...projectors].sort((a, b) => (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER))[0];
    return smallest ? [smallest.path] : [];
  };

  /** Companion paths a download will carry. */
  const selectedCompanionPaths = (repo: string): string[] => {
    const all = companionsFor(repo).map((file) => file.path);
    const chosen = selectedCompanions[repo];
    return (chosen ?? defaultCompanionPaths(repo)).filter((path) => all.includes(path));
  };
  /** Replace one repo's companion set (the companion dialog). */
  const setCompanionPaths = (repo: string, paths: string[]) => {
    const all = new Set(companionsFor(repo).map((file) => file.path));
    setSelectedCompanions((prev) => ({ ...prev, [repo]: paths.filter((path) => all.has(path)) }));
  };

  /** The companions a download will carry: the explicit set when the caller
   *  just confirmed it, else the operator's remembered pick. */
  const companionInputs = (repo: string, companionPaths?: string[]): LocalHfCompanionInput[] => {
    const chosen = new Set(companionPaths ?? selectedCompanionPaths(repo));
    return companionsFor(repo)
      .filter((file) => chosen.has(file.path))
      .map((file) => ({
        path: file.path,
        role: file.role,
        ...(file.kind ? { kind: file.kind } : {}),
        ...(file.size > 0 ? { size: file.size } : {}),
        ...(file.sha256 ? { sha256: file.sha256 } : {}),
        ...(file.parts && file.parts.length > 1 ? { parts: file.parts } : {}),
      }));
  };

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
      const [models, builds] = await Promise.all([readLocalModels(), api.listLocalBuilds()]);
      const next: Record<string, 'installed' | 'preparing'> = {};
      for (const row of models.models) next[row.id] = 'installed';
      // A LIVE build wins: the model is on disk, but its launch input is not
      // finished, and that is the state the operator must not click past.
      for (const job of builds.jobs) {
        if (job.status === 'building') next[job.modelId] = 'preparing';
      }
      setRowStates((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) return prev;
        return next;
      });
    } catch {
      // The row state is advisory; a failed poll keeps the last known state.
    }
  }, []);

  // Poll while the page is open: 3s while a download or build is actively moving,
  // 15s when idle (and skipped while the tab is hidden) so idle browsing never
  // thrashes the backend or forces unnecessary re-renders.
  const hasActiveModelWork = useMemo(
    () =>
      Object.values(rowStates).some((state) => state === 'preparing') ||
      Object.entries(transfers).some(([id, entry]) => id.startsWith('model:') && entry.phase === 'active'),
    [rowStates, transfers],
  );
  useEffect(() => {
    void syncRowStates();
    const intervalMs = hasActiveModelWork ? 3_000 : 15_000;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void syncRowStates();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [syncRowStates, hasActiveModelWork]);

  // A resumed descriptor has no original row callbacks; refresh the installed
  // / building state as soon as any transfer settles.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSettled = () => { void syncRowStates(); };
    window.addEventListener('ocr:transfer-settled', onSettled);
    return () => window.removeEventListener('ocr:transfer-settled', onSettled);
  }, [syncRowStates]);

  // The downloads strip is global, while `catalog` only holds the engine
  // painted right now (on non-catalog tabs it defaults to the FIRST catalog
  // engine, which may be strata rather than llm-asm). A reattached model job
  // with no stored recipe (another tab, a fresh session, a reload race) must
  // therefore be matched against EVERY catalog engine's table, or Pause stays
  // hidden for a model published by another engine (e.g. llm-asm Qwen).
  const scannedCatalogsRef = useRef(new Map<string, LocalEngineCatalog | null>());
  const scanInFlightRef = useRef(new Set<string>());
  const scanFailedAtRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (!catalogEngine) return;
    const missing = Object.keys(transfers).filter((id) => {
      const entry = transfers[id];
      return id.startsWith('model:') && entry?.phase === 'active' && entry.reattached && !hasTransferDescriptor(id);
    });
    if (missing.length === 0) return;
    const adoptFrom = (engineId: string, table: LocalEngineCatalog | null | undefined): void => {
      if (!table) return;
      for (const family of table.families) {
        for (const model of family.models) {
          const id = `model:${model.repo}/${catalogAnchor(model).path}`;
          if (!missing.includes(id) || hasTransferDescriptor(id)) continue;
          const current = getTransferSnapshot()[id];
          if (!current || current.phase !== 'active' || !current.reattached) continue;
          ensureTransferDescriptor(id, {
            kind: 'catalog-model',
            engineId,
            family: family.id,
            model: model.id,
            repo: model.repo,
          });
        }
      }
    };
    for (const engine of catalogEngines) {
      if (engine.id === catalogEngine.id && catalog) {
        adoptFrom(engine.id, catalog);
        continue;
      }
      if (scannedCatalogsRef.current.has(engine.id)) {
        adoptFrom(engine.id, scannedCatalogsRef.current.get(engine.id));
        continue;
      }
      if (scanInFlightRef.current.has(engine.id)) continue;
      const failedAt = scanFailedAtRef.current.get(engine.id);
      if (failedAt && Date.now() - failedAt < 15_000) continue;
      scanInFlightRef.current.add(engine.id);
      void api.getLocalEngineCatalog(engine.id).then((answer) => {
        scanFailedAtRef.current.delete(engine.id);
        scannedCatalogsRef.current.set(engine.id, answer.catalog);
        adoptFrom(engine.id, answer.catalog);
      }).catch(() => {
        scanFailedAtRef.current.set(engine.id, Date.now());
      }).finally(() => {
        scanInFlightRef.current.delete(engine.id);
      });
    }
  }, [catalog, catalogEngine, catalogEngines, transfers]);

  /** Stream one GGUF file down (transfer key `model:<repo>/<filename>`). The loop runs
   *  at module scope — route switches never touch it; only the Cancel button
   *  or closing the app stops it (staged bytes persist either way). */
  const downloadModel = (repo: string, file: LocalHfFileEntry, companionPaths?: string[]) => {
    const transferId: `model:${string}` = `model:${repo}/${file.path}`;
    const parts = file.parts && file.parts.length > 1 ? file.parts : null;
    const companions = companionInputs(repo, companionPaths);
    const companionBytes = companions.reduce(
      (sum, companion) => sum + (companion.parts?.reduce((partSum, part) => partSum + (part.size ?? 0), 0) ?? companion.size ?? 0),
      0,
    );
    const withCompanions = companions.length > 0 ? { companions } : {};
    void startTransfer(transferId, {
      descriptor: parts
        ? { kind: 'hf-group', repo, parts, ...(companions.length > 0 ? { companions } : {}) }
        : {
            kind: 'hf-model',
            repo,
            filename: file.path,
            ...(file.size > 0 ? { size: file.size } : {}),
            ...(file.sha256 ? { sha256: file.sha256 } : {}),
            ...(companions.length > 0 ? { companions } : {}),
          },
      initial: {
        stage: 'download',
        asset: file.path,
        downloaded: 0,
        total: file.size + companionBytes,
        assetIndex: 1,
        assetTotal: parts?.length ?? 1,
      },
      request: (signal, onEvent, runOpts) => parts
        ? api.downloadHfModelGroup(repo, parts, {
          ...withCompanions,
          signal,
          onEvent,
          ...(runOpts?.restart ? { restart: true } : {}),
        })
        : api.downloadHfModel(repo, file.path, {
          ...withCompanions,
          signal,
          // The tree API's LFS digest: the gateway verifies the finished file
          // before it becomes a registry row.
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(file.size > 0 ? { size: file.size } : {}),
          ...(runOpts?.restart ? { restart: true } : {}),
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

  /** Download extra files ALONE (transfer key `companions:<repo>`) — the
   *  footer button's dialog. No weights, no registry row: the bytes land in
   *  the models tree where a later weights install fetches them, so that
   *  install reuses them. One batch per repo; a second confirm supersedes. */
  const downloadCompanions = (repo: string, companions: LocalHfCompanionInput[]) => {
    if (companions.length === 0) return;
    const transferId = `companions:${repo}`;
    const total = companions.reduce(
      (sum, companion) => sum + (companion.parts?.reduce((partSum, part) => partSum + (part.size ?? 0), 0) ?? companion.size ?? 0),
      0,
    );
    const assetTotal = companions.reduce((n, companion) => n + Math.max(1, companion.parts?.length ?? 1), 0);
    void startTransfer(transferId, {
      descriptor: { kind: 'hf-companions', repo, companions },
      initial: { stage: 'download', asset: companions[0].path, downloaded: 0, total, assetIndex: 1, assetTotal },
      request: (signal, onEvent, runOpts) => api.downloadHfCompanions(repo, companions, {
        signal,
        onEvent,
        ...(runOpts?.restart ? { restart: true } : {}),
      }),
      onOk: (result: LocalModelDownloadResult) => {
        if (result.status === 'ok') {
          // A re-confirm over files already on disk transfers nothing: say
          // that instead of reporting a download that never happened.
          const files = result.files ?? [];
          if (files.length > 0 && files.every((file) => file.skipped)) {
            toast.info(t('localModels.companionsAlreadyLocal'));
          } else {
            toast.success(t('localModels.companionsDownloaded'));
          }
        } else if (result.code === 'download-aborted') toast.info(t('localModels.installCancelled'));
        else toast.error(result.error || result.message || t('localModels.companionsDownloadFailed'));
      },
      onCancelled: () => toast.info(t('localModels.installCancelled')),
      onError: (message) => toast.error(message),
    });
  };

  /** Which of the given companions are already on disk, verified — the same
   *  check `downloadRepoFile` skips on. A failed read answers `{}`: the
   *  dialog then lists everything as needing a download, which is honest. */
  const checkCompanions = async (
    repo: string,
    files: Array<{ path: string; size?: number; sha256?: string; parts?: Array<{ path: string; size?: number; sha256?: string }> }>,
  ): Promise<Record<string, boolean>> => {
    try {
      const answer = await api.checkHfCompanions(repo, files);
      return Object.fromEntries(answer.files.map((file) => [file.path, file.downloaded]));
    } catch {
      return {};
    }
  };

  /** Install one model from the engine's own catalog (its pinned files at its
   *  pinned commit). Transfer key `model:<repo>/<shard 1>` — the same strip, the same
   *  cancel path, the same resumable staged bytes as a Hub download. */
  const downloadCatalogModel = (
    family: LocalEngineCatalogFamily,
    model: LocalEngineCatalogModel,
    opts: { includeMmproj?: boolean; attachments?: string[] } = {},
  ) => {
    if (!catalogEngine) return;
    const includeMmproj = opts.includeMmproj ?? true;
    const anchor = catalogAnchor(model);
    const transferId: `model:${string}` = `model:${model.repo}/${anchor.path}`;
    // The size column quotes the bytes this click will fetch: a deselected
    // attachment (projector, drafter sidecar, vision pack) is not downloaded,
    // so it must not inflate the transfer bar. The required files are never
    // subtracted — the backend does not filter them either.
    const skippedAttachments = opts.attachments
      ? model.files
        .filter((file) => file.role != null && OPTIONAL_ATTACHMENT_ROLES.has(file.role) && !opts.attachments!.includes(file.path))
        .reduce((sum, file) => sum + file.size, 0)
      : 0;
    const total = Math.max(0,
      model.downloadBytes
      - (model.mmproj && !includeMmproj ? model.mmproj.size : 0)
      - skippedAttachments);
    void startTransfer(transferId, {
      descriptor: {
        kind: 'catalog-model',
        engineId: catalogEngine.id,
        family: family.id,
        model: model.id,
        repo: model.repo,
        ...(opts.includeMmproj === false ? { includeMmproj: false } : {}),
        ...(opts.attachments ? { attachments: opts.attachments } : {}),
      },
      initial: { stage: 'download', asset: anchor.path, downloaded: 0, total, assetIndex: 1, assetTotal: model.files.length },
      request: (signal, onEvent, runOpts) => api.downloadLocalCatalogModel(catalogEngine.id, family.id, model.id, model.repo, {
        includeMmproj,
        ...(opts.attachments ? { attachments: opts.attachments } : {}),
        signal,
        onEvent,
        ...(runOpts?.restart ? { restart: true } : {}),
      }),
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
  const renderTransferProgress = (transferId: string, opts?: { showAsset?: boolean }): React.ReactNode | null => {
    const entry = transfers[transferId];
    const paused = entry?.phase === 'paused';
    const run = entry && (entry.phase === 'active' || entry.phase === 'paused') ? entry.run : undefined;
    if (!run) return null;
    const ratio = run.total > 0 ? (run.downloaded / run.total) * 100 : 0;
    const pct = (progressPercent(Math.floor(ratio)) ?? 0);
    // A multi-GB file at a few hundred KB/s stays under one percent for
    // minutes, and an integer readout then looks frozen — the click reads as
    // "nothing happened". Show the fraction below 10% and the byte counter
    // below it, so the row always moves.
    const pctLabel = run.total > 0 ? `${ratio < 10 ? ratio.toFixed(1) : String(pct)}%` : '';
    const assetName = run.asset.split('/').pop() || run.asset;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 170 }}>
        {/* A row's cell inherits its identity from the row; the companions
            footer has no row, so it must name the file being fetched. */}
        {opts?.showAsset && assetName && (
          <span
            title={run.asset}
            style={{
              fontSize: 'var(--text-2xs)',
              color: 'var(--text-dim)',
              maxWidth: 200,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {assetName}
          </span>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'space-between' }}>
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: paused ? 'var(--accent-amber)' : 'var(--text-dim)', fontVariantNumeric: 'tabular-nums', minWidth: 34 }}
            title={paused ? t('localModels.modelDownloadPaused') : undefined}
          >
            {!paused && <span className="model-transfer-live" aria-hidden="true" />}
            {paused ? t('localModels.modelDownloadPaused') : pctLabel}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {paused ? (
              <>
                <button className="btn btn-sm" onClick={() => resumeTransfer(transferId)}>
                  {t('localModels.modelDownloadResume')}
                </button>
                <button className="btn btn-sm" onClick={() => restartTransfer(transferId)}>
                  {t('localModels.modelDownloadRestart')}
                </button>
              </>
            ) : canPauseTransfer(transferId) ? (
              <button className="btn btn-sm" onClick={() => pauseTransfer(transferId)}>
                {t('localModels.modelDownloadPause')}
              </button>
            ) : null}
            <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>
              {t('common.cancel')}
            </button>
          </span>
        </div>
        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
          <span>{run.total > 0 ? `${fmtBytes(run.downloaded)} / ${fmtSize(run.total)}` : fmtBytes(run.downloaded)}</span>
          {!paused && entry?.phase === 'active' && run.speedBps != null && (
            <span style={{ color: run.speedBps > 0 ? 'var(--text-main)' : 'var(--text-dim)' }}>{fmtSpeed(run.speedBps)}</span>
          )}
        </span>
        <div className="model-transfer-track">
          <div
            className="model-transfer-fill"
            style={{ width: `${pct}%`, background: paused ? 'var(--accent-amber)' : 'var(--accent)' }}
          />
          {!paused && <div className="model-transfer-shimmer" aria-hidden="true" />}
        </div>
      </div>
    );
  };

  const renderTransferCell = (transferId: `model:${string}`, onStart: () => void) => renderTransferProgress(transferId) ?? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <button className="btn btn-sm btn-primary" style={ACTION_BTN_STYLE} onClick={onStart}>
        <Download size={ICON_SIZE['sm']} />
        <span>{t('localModels.modelDownload')}</span>
      </button>
      {hasTransferDescriptor(transferId) && (
        <button
          className="btn btn-sm"
          title={t('localModels.modelDownloadRestart')}
          aria-label={t('localModels.modelDownloadRestart')}
          onClick={() => restartTransfer(transferId)}
        >
          <RefreshCw size={ICON_SIZE['xs']} />
        </button>
      )}
    </span>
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
      <Loader2 size={ICON_SIZE['xs']} style={SPIN} />
      <span>{t('localModels.runBuilding')}</span>
    </span>
  );

  const renderDownloadCell = (repo: string, file: LocalHfFileEntry, onStart?: () => void) => {
    const transferId: `model:${string}` = `model:${repo}/${file.path}`;
    const state = rowStates[`${repo}/${file.path}`];
    const start = onStart ?? (() => downloadModel(repo, file));
    return renderTransferProgress(transferId) ?? (
      state === 'preparing'
        ? renderPreparingCell()
        : state === 'installed'
          ? renderInstalledCell(start)
          : renderTransferCell(transferId, start)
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
    const active = value.trim() !== '' || catalogKindFilter !== 'all' || catalogCat !== 'all' || catalogFamily !== '';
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


  return {
    market,
    focusRepo,
    marketQuery,
    setMarketQuery,
    marketLoading,
    marketError: visibleMarketError,
    marketRateLimitedUntil,
    lastSearchQuery,
    runSearch,
    searchCat,
    setSearchCat,
    compatEngines,
    compatEngine,
    setCompatEngine,
    compatTierFor,
    repoFiles: visibleRepoFiles,
    loadRepoFiles,
    loadCurated,
    ensureRepoFiles,
    recommended,
    recommendedMeta,
    recommendedLoading,
    recommendedCompatLoading,
    fitOnly,
    setFitOnly,
    detect,
    vramBudget,
    fitAvailable,
    visibleFiles,
    fitFor,
    speedForBytes,
    speedRangeFor,
    companionsFor,
    selectedCompanionPaths,
    setCompanionPaths,
    rowStates,
    cat,
    setCat,
    tabLoading,
    catalogEngines,
    enginesAnswered,
    catalogEngine,
    catalog,
    setCatalog,
    catalogMeta,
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
    restoreCatalog,
    runDetect,
    egressAtRead,
    setEgressAtRead,
    mirrorAtRead,
    setMirrorAtRead,
    transfers,
    downloadModel,
    companionInputs,
    downloadCompanions,
    checkCompanions,
    downloadCatalogModel,
    refreshTab,
    refreshing,
    renderTransferProgress,
    renderTransferCell,
    renderInstalledCell,
    renderPreparingCell,
    renderDownloadCell,
  };
}
