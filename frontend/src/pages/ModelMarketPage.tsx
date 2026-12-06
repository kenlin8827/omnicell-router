/**
 * Model Marketplace — LocModel-shaped: tabbed front page (curated picks /
 * HuggingFace search), one card per model with a quant dropdown, a
 * hardware-fit speed estimate and a one-click download. Every row cross-checks
 * the downloaded-file registry, so a file that is already installed offers a
 * re-download (same button width, no extra status tag) on every tab; the
 * registry itself — rename, disable, delete, import — stays on the separate
 * Installed Models page.
 *
 * Row anatomy — recommended tab (4 columns, mirroring the reference product):
 *   [ name + tags + one-liner ] [ quant Combobox + size ] [ speed badge + bar ] [ download ]
 * Search tab rows stay lean like the reference: [ repo ] [ downloads/likes ] [ versions ];
 * expanding a row lazy-loads its GGUF tree and lists versions with speed +
 * download (no eager per-repo probing for search results).
 *
 * The speed column is an estimate, not a benchmark: bytes-touched-per-token
 * (full file, or the MoE active fraction when the repo name carries `NxB-AyB`)
 * over an assumed memory bandwidth (VRAM 250 GB/s, split 110, RAM 50) — enough
 * to rank "smooth / runnable / struggling", labelled as an estimate.
 *
 * Downloads stream with live NDJSON progress (leg `model:<repo>/<filename>`);
 * a cancelled transfer keeps its staged bytes and the next click resumes.
 * The market reads the Hub through the gateway (`HF_ENDPOINT` picks a mirror —
 * hf-mirror.com where the hub is not directly reachable), and its LEG is the
 * operator's choice: `direct` or the outbound proxy (`local-settings.json`
 * `egress`), switchable here and on the engines and local-settings pages —
 * one stored setting, three painted switches (`useLocalModelEgress`). The two
 * compose — the mirror picks the host, the leg picks how the connection
 * leaves the machine.
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, Download, ExternalLink, HardDriveDownload, Loader2, MemoryStick, Microchip, RefreshCw, RotateCw, Search, Sparkles } from 'lucide-react';
import {
  api,
  type LocalCatalogGates,
  type LocalDetectResponse,
  type LocalEgress,
  type LocalEngineCatalog,
  type LocalEngineCatalogFamily,
  type LocalEngineCatalogModel,
  type LocalHfFileEntry,
  type LocalHfModelSummary,
  type LocalHfSearchResponse,
  type LocalModelDownloadResult,
} from '../lib/api';
import {
  cancelTransfer,
  getTransferSnapshot,
  startTransfer,
  subscribeTransfers,
} from '../lib/transferStore';
import { InfoTip } from '../components/InfoTip';
import { fmtGiB } from '../lib/format';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { SearchInput } from '../components/SearchInput';
import { Chip } from '../components/Chip';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { SegGroup } from '../components/SegGroup';
import { useLocalModelEgress } from '../lib/useLocalModelEgress';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** One width for every action-column button (download / re-download / view
 *  versions), so the column never shifts when a row changes state. */
const ACTION_BTN_STYLE: React.CSSProperties = { minWidth: 92, justifyContent: 'center' };

/** The tab body is a fixed header column over a scrolling list: filters, the
 *  catalog toolbar and the search box stay in place while only the cards
 *  scroll. Letting the whole page scroll rode the controls off the top after
 *  the first screenful, so every narrow-the-list action cost a scroll back up.
 *  Same anatomy as the plugins market. */
const TAB_COLUMN: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  flex: 1,
  minHeight: 0,
};
const LIST_SCROLL: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  // Reserve the rail even when the list fits, so the row grid never re-widths
  // the first time it grows past one screen.
  scrollbarGutter: 'stable',
  paddingRight: 2,
};

const fmtSize = (bytes: number): string => {
  if (bytes >= 1_073_741_824) return fmtGiB(bytes);
  return `${(bytes / 1_048_576).toFixed(0)} MB`;
};

/** Live byte counter: whole MB (or GB) is too coarse while a multi-GB file
 *  crawls — a download that visibly moves must move on screen too. */
const fmtBytes = (bytes: number): string => {
  if (bytes >= 1_073_741_824) return fmtGiB(bytes);
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
};

/**
 * The file a catalog row anchors at. The catalog reader resolves it once
 * (`model.anchor`) so the install route and this console register and display
 * the same transfer; the fallback only covers an older backend answer.
 */
const catalogAnchor = (model: LocalEngineCatalogModel) =>
  model.files.find((file) => file.path === model.anchor) ?? model.files.find((file) => file.role === 'dense') ?? model.files[0];

type CatKey = 'chat' | 'code' | 'vision' | 'reasoning';

/**
 * Curated front-page picks — every repo is probed for its GGUF tree, so the
 * list stays honest when upstream reuploads. The gateway holds each tree read
 * in a short window (`backend/src/local/hf.ts`), so a revisit re-renders from
 * that cache instead of re-asking the Hub. One line of zh/en copy each;
 * other locales fall back to en (same policy as the yaml comment panel).
 */
interface CuratedRepo {
  repo: string;
  name: string;
  vendor: string;
  cats: CatKey[];
  desc: { zh: string; en: string };
}

const CAT_KEY: Record<CatKey, string> = { chat: 'catChat', code: 'catCode', vision: 'catVision', reasoning: 'catReasoning' };

/** Category tag color — theme-adaptive accents so both color schemes work. */
const CAT_TAG: Record<CatKey, string> = {
  chat: 'var(--accent-emerald)',
  code: 'var(--accent)',
  vision: 'var(--accent-amber)',
  reasoning: 'var(--accent-violet)',
};

/** Category tag — a plain `.badge` outline whose hue comes from `--badge-tone`.
 *  Badges here are outline-only by house rule (see `.badge-*` in index.css):
 *  a tinted block reads as a noise patch on the row surface. */
const CatTag: React.FC<{ fg: string; label: string }> = ({ fg, label }) => (
  <span className="badge badge-tone" style={{ '--badge-tone': fg } as React.CSSProperties}>
    {label}
  </span>
);

const CURATED: CuratedRepo[] = [
  { repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', name: 'Qwen3 4B', vendor: 'Qwen', cats: ['chat'], desc: { zh: '中等大小，8G 显存即可流畅对话的甜点款', en: 'Mid-size sweet spot; smooth chat on 8 GB VRAM' } },
  { repo: 'unsloth/Qwen3-8B-GGUF', name: 'Qwen3 8B', vendor: 'Qwen', cats: ['chat'], desc: { zh: '8B 全能款，12G 显存的甜点', en: 'Capable 8B all-rounder; sweet spot at 12 GB' } },
  { repo: 'unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF', name: 'Qwen3.5 30B-A3B', vendor: 'Qwen', cats: ['chat', 'reasoning'], desc: { zh: 'MoE 模型，每次只激活 3B，速度非常快', en: 'MoE with only 3B active per token — very fast' } },
  { repo: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', name: 'Qwen3 Coder 30B', vendor: 'Qwen', cats: ['code'], desc: { zh: '编程特化 MoE，聚合 30B 激活 3B，编码利器', en: 'Code-tuned MoE: 30B total, 3B active per token' } },
  { repo: 'unsloth/GLM-4.6-GGUF', name: 'GLM-4.6', vendor: '智谱', cats: ['chat', 'code'], desc: { zh: '智谱旗舰，编程和智能体任务强', en: 'Zhipu flagship; strong at coding and agent tasks' } },
  { repo: 'unsloth/gpt-oss-20b-GGUF', name: 'gpt-oss 20B', vendor: 'OpenAI', cats: ['reasoning'], desc: { zh: 'OpenAI 开源 MoE，16G 显存就能流畅跑', en: 'OpenAI open MoE; runs smoothly on 16 GB VRAM' } },
  { repo: 'unsloth/gemma-3-4b-it-GGUF', name: 'Gemma 3 4B', vendor: 'Google', cats: ['chat', 'vision'], desc: { zh: '为笔记本和小显存设计，纯 CPU 也能跑，能看图', en: 'Laptop-friendly; runs on pure CPU and reads images' } },
  { repo: 'unsloth/Llama-3.2-3B-Instruct-GGUF', name: 'Llama 3.2 3B', vendor: 'Meta', cats: ['chat'], desc: { zh: '入门首选，低配电脑也能流畅对话', en: 'Easy entry point; smooth even on modest hardware' } },
  { repo: 'unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF', name: 'DeepSeek-R1 7B', vendor: 'DeepSeek', cats: ['reasoning'], desc: { zh: '推理蒸馏模型，数学与逻辑链强', en: 'Reasoning distill; strong math and chain-of-thought' } },
  { repo: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF', name: 'Qwen2.5 VL 7B', vendor: 'Qwen', cats: ['vision'], desc: { zh: '视觉理解，看图识文档', en: 'Vision-language; reads images and documents' } },
  { repo: 'unsloth/SmolLM3-3B-GGUF', name: 'SmolLM3 3B', vendor: 'HuggingFace', cats: ['chat'], desc: { zh: '小巧全能，低配电脑友好', en: 'Tiny all-rounder; friendly to low-end machines' } },
];

/** Default-quant preference — Q4_K_M first (the community default), then
 *  4-bit variants, then the fidelity ladder; shards only as last resort. */
const QUANT_PREF = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_XL', 'IQ4_XS', 'Q4_0', 'Q5_K_M', 'Q6_K', 'Q8_0'];

const pickDefaultFile = (files: LocalHfFileEntry[]): string => {
  const whole = files.filter((f) => !/-\d+-of-\d+/.test(f.path));
  const pool = whole.length > 0 ? whole : files;
  for (const quant of QUANT_PREF) {
    const hit = pool.find((f) => (f.quant ?? '').toUpperCase() === quant);
    if (hit) return hit.path;
  }
  const sorted = [...pool].sort((a, b) => a.size - b.size);
  return sorted[Math.floor(sorted.length / 2)]?.path ?? pool[0]?.path ?? '';
};

/** Version-list order: preferred quants first (community defaults on top),
 *  then smallest first within the same tier. */
const versionOrder = (a: LocalHfFileEntry, b: LocalHfFileEntry): number => {
  const rank = (f: LocalHfFileEntry) => {
    const idx = QUANT_PREF.indexOf((f.quant ?? '').toUpperCase());
    return idx === -1 ? QUANT_PREF.length : idx;
  };
  return rank(a) - rank(b) || a.size - b.size;
};

/** MoE active fraction from a repo name (`Qwen3-30B-A3B` → 0.1). */
const activeFraction = (repo: string): number | undefined => {
  const match = /(\d+(?:\.\d+)?)B-A(\d+(?:\.\d+)?)B/i.exec(repo);
  if (!match) return undefined;
  const total = Number(match[1]);
  const active = Number(match[2]);
  return total > 0 && active > 0 && active < total ? active / total : undefined;
};

type TabId = 'recommended' | 'official' | 'search';

/**
 * A metric micro-badge: icon + value, with the label in the tooltip. Three of
 * them (download / RAM / VRAM) column-align by position, so the icons carry the
 * meaning and the row stays one line tall.
 */
const MetricBadge: React.FC<{ icon: React.ReactNode; label: string; title?: string; tone?: 'warn' }> = ({ icon, label, title, tone }) => (
  <span
    className={tone === 'warn' ? 'badge badge-warning' : 'badge'}
    title={title}
    style={{ fontSize: 'var(--text-xs)', display: 'inline-flex', alignItems: 'center', gap: 4, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
  >
    {icon}
    {label}
  </span>
);

/** "Fits my machine" pill — Chip with a disabled posture (`.chip` has no disabled
 *  state; without a VRAM reading the filter cannot be evaluated, so it renders
 *  inert and the tooltip explains why). */
const FitChip: React.FC<{ pressed: boolean; disabled: boolean; onToggle: () => void; label: string; title?: string }> = ({ pressed, disabled, onToggle, label, title }) =>
  disabled ? (
    <span className="chip" style={{ opacity: 0.5, cursor: 'not-allowed' }} title={title}>
      {label}
    </span>
  ) : (
    <Chip label={label} pressed={pressed} onToggle={onToggle} title={title} />
  );

/**
 * Marketplace browsing place (active tab, open repo detail), kept OUTSIDE the
 * component: live downloads survive navigation at module scope already, and
 * resetting the browsing context under a still-running download made the
 * transfer look orphaned.
 */
let place: { tab: TabId; detailRepo: string | null } = { tab: 'recommended', detailRepo: null };

/**
 * The machine probe, the engine that ships a catalog and that catalog's table,
 * remembered at module scope like `place`. The probe shells out to vendor CLIs
 * (seconds) and the catalog read EXECUTES the engine's bundle (cached in the
 * gateway by the bundle's signature, but only once something asks). Held here,
 * a route switch back paints the tab bar, the table and the fit badges on the
 * first frame; the mount still revalidates in the background, so a reinstalled
 * engine or a memory upgrade lands without a reload.
 */
interface CatalogMemory {
  detect: LocalDetectResponse | null;
  engine: { id: string; name: string } | null;
  /** `/engines` answered at least once: "no catalog engine" is a FACT then,
   *  not "not asked yet" — the remembered-tab reset depends on the difference. */
  answered: boolean;
  /** An engine was named but its table has not landed yet (the operator left
   *  the page mid-read). Remembered so the revisit shows the spinner, not the
   *  "this engine ships no catalog" answer it has not earned. */
  pending: boolean;
  catalog: LocalEngineCatalog | null;
  gates: LocalCatalogGates;
  error: string | null;
}
let catalogMemory: CatalogMemory | null = null;
const rememberCatalog = (patch: Partial<CatalogMemory>): void => {
  catalogMemory = { detect: null, engine: null, answered: false, pending: false, catalog: null, gates: {}, error: null, ...catalogMemory, ...patch };
};

export const ModelMarketPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();

  // Place state at module scope: downloads already survive navigation
  // (`lib/transferStore`), and coming back to the list while the detail view
  // you were downloading from is gone read as "my download vanished" — the
  // strip showed it, but the context around it was reset.
  const [tab, setTabState] = useState<TabId>(place.tab);
  const setTab = (next: TabId) => { place.tab = next; setTabState(next); };
  const [market, setMarket] = useState<LocalHfSearchResponse | null>(null);
  const [marketQuery, setMarketQuery] = useState('');
  const [marketLoading, setMarketLoading] = useState(false);
  /** Fit + category filter pills (recommended tab; fit-only on search). */
  const [fitOnly, setFitOnly] = useState(false);
  const [cat, setCat] = useState<'all' | CatKey>('all');
  const [tabLoading, setTabLoading] = useState(true);
  /** Repo → GGUF tree cache, shared by both tabs. */
  const [repoFiles, setRepoFiles] = useState<Record<string, { loading: boolean; error?: string; files?: LocalHfFileEntry[] }>>({});
  const inFlight = useRef<Set<string>>(new Set());
  /** Selected quant (file path) per repo. */
  const [selectedFile, setSelectedFile] = useState<Record<string, string>>({});
  /** Repo currently open in the detail view (null = the results list).
   *  Module-backed so a route switch preserves the browsing place. */
  const [detailRepo, setDetailRepoState] = useState<string | null>(place.detailRepo);
  const setDetailRepo = (next: string | null) => { place.detailRepo = next; setDetailRepoState(next); };
  /** Version-filter text inside the detail view. */
  const [fileFilter, setFileFilter] = useState('');
  /** Detection runs once on mount, silently: it feeds fit hints + speed estimates. */
  const [detect, setDetect] = useState<LocalDetectResponse | null>(catalogMemory?.detect ?? null);
  /** The engine whose OWN catalog this console can offer (ADR-0045 §5). The
   *  market names no engine: it shows the tab when `/engines` reports one, and
   *  labels it with the engine's own name. */
  const [catalogEngine, setCatalogEngine] = useState<{ id: string; name: string } | null>(catalogMemory?.engine ?? null);
  const [catalog, setCatalog] = useState<LocalEngineCatalog | null>(catalogMemory?.catalog ?? null);
  /** Entries the gateway has already resolved as unrunnable on THIS machine
   *  (the catalog's own `minEngine` / `requires` checked against the host), so
   *  a 129 GB download never starts for an engine that will refuse at launch. */
  const [catalogGates, setCatalogGates] = useState<LocalCatalogGates>(catalogMemory?.gates ?? {});
  /** Starts true only until `/engines` has answered once (or while a remembered
   *  read is still owed): the "no engine here" reset below must not fire before
   *  that answer, or a remembered official-tab visit bounces back. */
  const [catalogLoading, setCatalogLoading] = useState(!catalogMemory?.answered || catalogMemory?.pending === true);
  const [catalogError, setCatalogError] = useState<string | null>(catalogMemory?.error ?? null);
  /** Which catalog families are expanded — independently (several may be open;
   *  see `toggleFamily`). All collapsed by default: the family list is the
   *  table of contents, and every state reset returns to it. */
  const [openFamilies, setOpenFamilies] = useState<Record<string, boolean>>({});
  /** Per-size copy and provenance, off by default — an expanded family is a
   *  comparison table, not a document. The detail lines stay one click away
   *  (`localModels.catalogDetails`) and always in the row tooltip. */
  const [showCatalogDetails, setShowCatalogDetails] = useState(false);
  /** The market's leg (ADR-0022 / ADR-0044), shared with the engines and
   *  settings pages: `direct` or the operator's outbound proxy. The backend
   *  owns the setting; this copy is painted from `/settings` on mount and from
   *  the PUT's answer. */
  const leg = useLocalModelEgress();
  const { egress, known: egressKnown, busy: egressBusy, proxyConfigured } = leg;

  // Live transfer view state lives at module scope (`lib/transferStore`), so a
  // route switch neither cancels a download nor loses its progress bar.
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);
  /** The downloads-in-flight strip starts expanded; the operator can fold
   *  it away, and a NEWLY started download re-opens it so a fresh task is
   *  never hidden. */
  const [stripOpen, setStripOpen] = useState(true);
  const prevStripLegs = useRef(0);
  const stripLegCount = Object.keys(transfers).filter((leg) => leg.startsWith('model:')).length;
  useEffect(() => {
    if (stripLegCount > prevStripLegs.current) setStripOpen(true);
    prevStripLegs.current = stripLegCount;
  }, [stripLegCount]);

  /** The leg the rows currently on screen were read over. Rows outlive a
   *  switch (a repo's file list does not depend on the route), so this is what
   *  lets the page say "this list is stale" — the industry-standard way to
   *  surface a setting that applies to the NEXT read instead of re-reading
   *  under the operator. `null` = nothing read yet. */
  const [legAtRead, setLegAtRead] = useState<LocalEgress | null>(null);
  const egressRef = useRef<LocalEgress>('direct');
  const knownRef = useRef(false);
  useEffect(() => {
    egressRef.current = egress;
    knownRef.current = egressKnown;
  }, [egress, egressKnown]);
  /** Stamp the leg a finished read used. Skipped while the saved leg is still
   *  unknown: the backend read the SAVED leg, which the page has not seen yet,
   *  so stamping the local default would invent a stale warning on every load. */
  const markRead = useCallback(() => {
    if (!knownRef.current) return;
    setLegAtRead(egressRef.current);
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
        [repo]: { loading: false, files: data.files.filter((f) => f.path.toLowerCase().endsWith('.gguf')) },
      }));
      markRead();
    } catch (err) {
      setRepoFiles((prev) => ({ ...prev, [repo]: { loading: false, error: err instanceof Error ? err.message : String(err) } }));
    } finally {
      inFlight.current.delete(repo);
    }
  }, [markRead]);

  /** Open the repo detail view (`localModels.viewVersions`); entering lazy-loads the tree once. */
  const openRepo = useCallback((repo: string) => {
    setDetailRepo(repo);
    setFileFilter('');
    void loadRepoFiles(repo);
  }, [loadRepoFiles]);

  const runSearch = useCallback(async (query: string) => {
    setMarketLoading(true);
    setMarket(null); // drop the previous result list while the new one loads
    try {
      setMarket(await api.searchHfModels(query));
      markRead();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setMarketLoading(false);
    }
  }, [toast, markRead]);

  /**
   * Flip the market's leg. This SAVES and repaints — nothing else.
   *
   * It deliberately does not re-issue the visible reads. Rows already on screen
   * are facts about a repo (which files exist), not about the route they came
   * over, so they stay valid across a switch; re-reading here would blank the
   * curated cards, collapse an open detail view and throw away the operator's
   * scroll position for data that did not change. It would also turn a switch
   * into a burst of failures when the newly picked leg cannot dial.
   *
   * The next read — the refresh button, a new search, a new detail view — uses
   * the new leg, because the backend drops its read-through cache on the PUT.
   * A failed PUT paints the previous segment back (the hook rolls the leg
   * back): the switch never claims a leg the backend did not accept.
   */
  const changeEgress = async (next: LocalEgress): Promise<void> => {
    const previous = egress;
    try {
      await leg.change(next);
    } catch (err) {
      toast.error(`${t('localModels.egressSaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toast.success(t('localModels.egressSaved'));
    // Everything on screen was read before this moment, i.e. over the previous
    // leg — that is exactly the "list is stale" state the notice reports.
    setLegAtRead(previous);
  };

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

  /** WHICH engine ships a catalog — a registry read with no host probing, so
   *  the tab can render from this answer alone while its table is still
   *  loading. Returns the engine id, or null when this build offers none. */
  const resolveCatalogEngine = useCallback(async (): Promise<string | null> => {
    setCatalogError(null);
    try {
      const engines = await api.getLocalEngines();
      const withCatalog = engines.engines.find((engine) => engine.runtime?.catalog === true);
      if (!withCatalog) {
        setCatalogEngine(null);
        setCatalog(null);
        setCatalogLoading(false);
        rememberCatalog({ engine: null, answered: true, pending: false, catalog: null, gates: {}, error: null });
        return null;
      }
      const engine = { id: withCatalog.id, name: withCatalog.name };
      setCatalogEngine(engine);
      // A DIFFERENT engine's remembered table is not this engine's answer: drop
      // it (and say a read is owed) rather than render the wrong families.
      const sameEngine = catalogMemory?.engine?.id === engine.id;
      if (!sameEngine) {
        setCatalog(null);
        setCatalogGates({});
      }
      rememberCatalog(sameEngine
        ? { engine, answered: true, pending: false }
        : { engine, answered: true, pending: true, catalog: null, gates: {}, error: null });
      return withCatalog.id;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCatalogEngine(null);
      setCatalog(null);
      setCatalogGates({});
      setCatalogError(message);
      setCatalogLoading(false);
      rememberCatalog({ engine: null, answered: true, pending: false, catalog: null, gates: {}, error: message });
      return null;
    }
  }, []);

  /** The engine's own catalog table. The detected RAM/VRAM ride along so the
   *  ENGINE can project its own VRAM use and fit verdict for this host. */
  const loadCatalog = useCallback(async (engineId: string, report?: LocalDetectResponse['report'] | null) => {
    setCatalogLoading(true);
    rememberCatalog({ pending: true });
    try {
      const answer = await api.getLocalEngineCatalog(engineId, {
        ...(report?.ramMb ? { ramGb: report.ramMb / 1024 } : {}),
        ...(report?.vramMb ? { vramGb: report.vramMb / 1024 } : {}),
      });
      // `code` answers "the bundle is not installed" — a state the console
      // phrases in the operator's language (the backend never sends UI prose).
      // `message` stays for a genuinely unexpected failure (a thrown read).
      const message = answer.catalog
        ? null
        : answer.code === 'engine-not-installed'
          ? 'engine-not-installed'
          : answer.message ?? null;
      setCatalog(answer.catalog);
      setCatalogGates(answer.gates ?? {});
      if (!answer.catalog) setCatalogError(message);
      rememberCatalog({ catalog: answer.catalog, gates: answer.gates ?? {}, error: message });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCatalog(null);
      setCatalogGates({});
      setCatalogError(message);
      rememberCatalog({ catalog: null, gates: {}, error: message });
    } finally {
      setCatalogLoading(false);
      rememberCatalog({ pending: false });
    }
  }, []);

  useEffect(() => {
    // The engine registry answers in-process, the host probe runs vendor CLIs:
    // they are independent reads, so they fly together. Waiting for the probe
    // first kept the catalog TAB out of the tab bar for seconds. With a
    // remembered answer the render is already complete, so this pass is pure
    // revalidation — it replaces what the server no longer says (a reinstalled
    // bundle, a different engine) and nothing else.
    void (async () => {
      const [answer, engineId] = await Promise.all([runDetect(), resolveCatalogEngine()]);
      void runSearch('');
      if (engineId) await loadCatalog(engineId, answer?.report);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A catalog tab from a previous visit (module-scoped `place`) must not strand
  // the operator on a tab this build no longer offers.
  useEffect(() => {
    if (tab === 'official' && !catalogLoading && !catalogEngine) setTab('recommended');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, catalogLoading, catalogEngine]);

  // Recommended tab: probe every curated repo up-front so each card shows its
  // quant dropdown immediately.
  useEffect(() => {
    setTabLoading(true);
    void Promise.all(CURATED.map((c) => loadRepoFiles(c.repo))).finally(() => setTabLoading(false));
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
      setTabLoading(true);
      try {
        await Promise.all(CURATED.map((c) => loadRepoFiles(c.repo, { keepStale: true })));
      } finally {
        setTabLoading(false);
      }
      return;
    }
    if (tab === 'official') {
      // The engine list AND its table: a reinstalled bundle or a new catalog
      // release is exactly what this button exists to pick up.
      const answer = await runDetect();
      const engineId = await resolveCatalogEngine();
      if (engineId) await loadCatalog(engineId, answer?.report);
      return;
    }
    // Search: an open detail view re-reads that repo's tree; the list re-runs
    // the query it was showing (empty query = the default listing).
    if (place.detailRepo) {
      await loadRepoFiles(place.detailRepo, { keepStale: true });
      return;
    }
    await runSearch(marketQuery);
  }, [tab, marketQuery, loadRepoFiles, runDetect, resolveCatalogEngine, loadCatalog, runSearch]);

  /** The active tab's own in-flight flag, so the header shows one spinner. */
  const refreshing = tab === 'recommended'
    ? tabLoading
    : tab === 'official'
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

  /** Stream one GGUF file down (leg `model:<repo>/<filename>`). The loop runs
   *  at module scope — route switches never touch it; only the Cancel button
   *  or closing the app stops it (staged bytes persist either way). */
  const downloadModel = (repo: string, file: LocalHfFileEntry) => {
    const leg: `model:${string}` = `model:${repo}/${file.path}`;
    const parts = file.parts && file.parts.length > 1 ? file.parts : null;
    void startTransfer(leg, {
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
   *  pinned commit). Leg `model:<repo>/<shard 1>` — the same strip, the same
   *  cancel path, the same resumable staged bytes as a Hub download. */
  const downloadCatalogModel = (family: LocalEngineCatalogFamily, model: LocalEngineCatalogModel) => {
    if (!catalogEngine) return;
    const anchor = catalogAnchor(model);
    const leg: `model:${string}` = `model:${model.repo}/${anchor.path}`;
    void startTransfer(leg, {
      initial: { stage: 'download', asset: anchor.path, downloaded: 0, total: model.downloadBytes, assetIndex: 1, assetTotal: model.files.length },
      request: (signal, onEvent) => api.downloadLocalCatalogModel(catalogEngine.id, family.id, model.id, { signal, onEvent }),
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
  /** The progress readout for a leg, or null when nothing is running. Split out
   *  because a row's ACTION column has to branch on "is a transfer live here"
   *  BEFORE its installed/preparing state: a re-download from an installed row
   *  must show its progress, and a state that swallows it makes the click look
   *  like it did nothing. */
  const renderTransferProgress = (leg: `model:${string}`): React.ReactNode | null => {
    const entry = transfers[leg];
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
          <button className="btn btn-sm" onClick={() => cancelTransfer(leg)}>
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

  const renderTransferCell = (leg: `model:${string}`, onStart: () => void) => renderTransferProgress(leg) ?? (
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
    const leg: `model:${string}` = `model:${repo}/${file.path}`;
    const state = rowStates[`${repo}/${file.path}`];
    return renderTransferProgress(leg) ?? (
      state === 'preparing'
        ? renderPreparingCell()
        : state === 'installed'
          ? renderInstalledCell(() => downloadModel(repo, file))
          : renderTransferCell(leg, () => downloadModel(repo, file))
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
      <div className="sub-card" style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '12px 16px' }}>
        <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>{name}</span>
            {badges}
          </div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
            {metaLine}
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

  const renderRecommended = () => {
    const descLang: 'zh' | 'en' = lang === 'zh' ? 'zh' : 'en';
    const rows = CURATED.filter((c) => cat === 'all' || c.cats.includes(cat));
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
          {(['all', 'chat', 'code', 'vision', 'reasoning'] as const).map((key) => (
            <Chip
              key={key}
              label={key === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[key]}`)}
              pressed={cat === key}
              onToggle={() => setCat(key)}
            />
          ))}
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
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.marketEmpty')}</div>
          )}
        </div>
      </div>
    );
  };

  /**
   * Families expand INDEPENDENTLY (several may be open). Single-open was tried
   * and reverted: closing one body while another grows moved every header below
   * the pointer, and on this page that read as the list "jumping" — the family
   * list is a reference table, so nothing an operator did not touch should move.
   * With independent bodies the only thing that changes is the card that was
   * clicked. Collapsed stays the default; nothing is persisted.
   */
  const toggleFamily = (id: string) =>
    setOpenFamilies((prev) => ({ ...prev, [id]: prev[id] !== true }));

  /**
   * One size of one catalog family, as a row inside the family's accordion
   * body. The three numbers an operator compares sit on the name line as
   * MICRO-BADGES — download, RAM plan, VRAM use — each with its own icon so the
   * column reads without labels; the engine's own fit verdict (tight / spills)
   * adds a warning chip only when it is not plain "fits".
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
    const leg: `model:${string}` = `model:${model.repo}/${anchor.path}`;
    const fitBad = model.fit === 'spills' || model.fit === 'tight';
    const fitText = model.fit === 'spills'
      ? t('localModels.catalogFitSpills')
      : t('localModels.catalogFitTight');
    // The gateway's answer, not this page's guess: a size the catalog declares
    // for another machine (`requires`) or another engine version stays visible
    // — the catalog is the engine's table of contents — but offers no install
    // that could only fail at launch.
    const gate = catalogGates[family.id]?.[model.id];
    const gateText = gate == null
      ? null
      : gate.code === 'engine-too-old'
        ? t('localModels.catalogGateEngineOld', { version: gate.param ?? '—' })
        : gate.code === 'needs-nvidia'
          ? t('localModels.catalogGateNeedsNvidia')
          : t('localModels.catalogGateRequirement', { requirement: gate.param ?? '—' });
    const provenance = `${model.repo}${model.revision ? `@${model.revision.slice(0, 8)}` : ''}`;
    const detailLine = [
      model.about,
      provenance,
      ...(gateText ? [gateText] : []),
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
              {model.vramGb != null && (
                <MetricBadge
                  icon={<Microchip size={11} />}
                  label={t('localModels.catalogVram', { gb: model.vramGb })}
                  title={fitBad ? `${t('localModels.catalogVramHint')} — ${fitText}` : t('localModels.catalogVramHint')}
                  tone={model.fit === 'spills' ? 'warn' : undefined}
                />
              )}
              {fitBad && (
                <span className="badge badge-warning catalog-fit-flag" title={fitText}>
                  <AlertTriangle size={10} aria-hidden />
                  {fitText}
                </span>
              )}
            </span>
          </div>
          {showCatalogDetails && model.about && <div className="catalog-copy">{model.about}</div>}
          {showCatalogDetails && (
            <div className="catalog-prov">
              <span className="mono">{provenance}</span>
              {model.minEngine && <span> · {t('localModels.catalogMinEngine', { version: model.minEngine })}</span>}
              {model.files.length > 1 && <span> · {t('localModels.shardBadge', { n: model.files.length })}</span>}
            </div>
          )}
        </div>
        <div className="catalog-action">
          {gateText
            ? <span className="catalog-blocked-note" title={gateText}>{gateText}</span>
            : renderTransferProgress(leg) ?? (
              rowStates[`${model.repo}/${anchor.path}`] === 'preparing'
                ? renderPreparingCell()
                : rowStates[`${model.repo}/${anchor.path}`] === 'installed'
                  ? renderInstalledCell(() => downloadCatalogModel(family, model))
                  : renderTransferCell(leg, () => downloadCatalogModel(family, model))
            )}
        </div>
      </div>
    );
  };

  /**
   * The engine's own catalog (`localModels.tabOfficial`) as an ACCORDION: one
   * collapsed header per family (`localModels.catalogVariants` sizes · size
   * range · readiness), opened to reveal its sizes. Collapsed is the default —
   * the family list is the operator's table of contents, and 20+ size rows at
   * once buried the families nobody was scrolling to. The copy, the pins and
   * the readiness verdicts are ALL the engine's: a family the gateway cannot
   * install here says so in the header instead of offering a dead action.
   */
  const renderOfficial = () => {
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
          {catalogError === 'engine-not-installed'
            ? t('localModels.catalogNeedsInstall', { engine: catalogEngine?.name ?? '' })
            : catalogError ?? t('localModels.catalogNoEngine')}
        </div>
      );
    }
    return (
      <div style={TAB_COLUMN}>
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
            {catalog.families.map((family) => {
              const open = openFamilies[family.id] === true;
              // The layout is the engine's declaration of how these weights become
              // a launch, so it drives the badge — and every layout here has a
              // path now (pack the GGUFs / read them in place / the files ARE the
              // pack).
              const layout = family.layout;
              const layoutLabel = layout.kind === 'gguf-pack'
                ? `${t('localModels.catalogLayoutPack')}${(layout.packArgs ?? []).length > 0 ? ` ${(layout.packArgs ?? []).join(' ')}` : ''}`
                : layout.kind === 'gguf-inplace'
                  ? t('localModels.catalogLayoutInplace', { arch: layout.arch ?? '—', mtp: String(layout.mtp ?? '—') })
                  : t('localModels.catalogLayoutReady', { roles: layout.roles.join(' / ') });
              const sizes = family.models.map((model) => model.downloadBytes);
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
                    <span className="catalog-family-by">{family.by}</span>
                    {/* The layout is a RUN ATTRIBUTE, so it is shown for every
                        family — it is what the engine will do with these weights
                        (pack them / read them in place / they are its own format),
                        not a verdict on whether they may be installed. */}
                    <span className="badge catalog-layout-badge">
                      {layoutLabel}
                    </span>
                    <span className="catalog-family-count">
                      {family.models.length > 0 && (
                        <>
                          {family.models.length === 1
                            ? t('localModels.catalogVariantsOne')
                            : t('localModels.catalogVariants', { n: family.models.length })}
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
                      {family.models.map((model, index) => renderCatalogModel(family, model, index === 0))}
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

  /** One lean search-result row: repo name | downloads/likes | `localModels.viewVersions`. */
  const renderSearchRow = (model: LocalHfModelSummary) => (
    <div key={model.id} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '13px 4px', borderBottom: '1px solid var(--divider)' }}>
      <span
        title={model.id}
        style={{ flex: '1 1 auto', minWidth: 0, fontSize: 'var(--text-sm)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {model.id}
        {model.gated && (
          <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)', marginLeft: 8 }}>gated</span>
        )}
      </span>
      <span style={{ flexShrink: 0, width: 240, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
        {t('localModels.downloadsLabel')} {model.downloads.toLocaleString('en-US')} · {t('localModels.likesLabel')} {model.likes.toLocaleString('en-US')}
      </span>
      <button className="btn btn-sm" style={{ flexShrink: 0, ...ACTION_BTN_STYLE }} onClick={() => openRepo(model.id)}>
        {t('localModels.viewVersions')}
      </button>
    </div>
  );

  /** One version row in the detail view: quant title over filename | size |
   *  speed estimate | download — the reference product's detail anatomy. */
  const renderVersionRow = (repo: string, file: LocalHfFileEntry, last: boolean) => (
    <div key={file.path} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '13px 0', borderBottom: last ? 'none' : '1px solid var(--divider)' }}>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-main)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {file.quant ?? t('localModels.quantOther')}
          {file.shardCount != null && file.shardCount > 1 && (
            <span className="badge" style={{ fontSize: 'var(--text-2xs)', marginLeft: 8 }}>
              {t('localModels.shardBadge', { n: file.shardCount })}
            </span>
          )}
        </span>
        <span title={file.path} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {file.path.slice(file.path.lastIndexOf('/') + 1)}
        </span>
      </div>
      <span style={{ flexShrink: 0, width: 90, fontSize: 'var(--text-sm)', color: 'var(--text-main)', fontVariantNumeric: 'tabular-nums' }}>
        {fmtSize(file.size)}
      </span>
      {renderSpeedCell(repo, file)}
      {renderDownloadCell(repo, file)}
    </div>
  );

  /** The view `localModels.viewVersions` opens (like the reference product): back bar + repo
   *  header with stats, then one card listing every GGUF version. */
  const renderRepoDetail = (repo: string) => {
    const state = repoFiles[repo];
    const files = state?.files;
    const summary = market?.models.find((m) => m.id === repo);
    const sorted = files ? [...files].sort(versionOrder) : [];
    // Version filter: match against the whole path (covers quant tags and,
    // in multi-model collections, the per-model folder names).
    const needle = fileFilter.trim().toLowerCase();
    const matched = needle ? sorted.filter((f) => f.path.toLowerCase().includes(needle)) : sorted;
    // Multi-model collections (files spread across top-level folders, e.g.
    // audio.cpp-gguf's per-model dirs) group by folder so the repeated quant
    // labels stop reading as noise; single-model repos stay one flat list.
    const grouped = matched.some((f) => f.path.includes('/'));
    const groups = new Map<string, LocalHfFileEntry[]>();
    for (const file of matched) {
      const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
      const bucket = groups.get(dir);
      if (bucket) bucket.push(file);
      else groups.set(dir, [file]);
    }
    return (
      <div style={TAB_COLUMN}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => { setDetailRepo(null); setFileFilter(''); }}>
            <ArrowLeft size={13} />
            <span>{t('localModels.detailBack')}</span>
          </button>
          <span
            title={repo}
            style={{ fontSize: 'var(--text-base)', fontWeight: 700, fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {repo}
          </span>
          <a
            href={`${market?.endpoint ?? 'https://huggingface.co'}/${repo}`}
            target="_blank"
            rel="noreferrer"
            title={repo}
            style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--text-dim)', flexShrink: 0 }}
          >
            <ExternalLink size={14} />
          </a>
          {summary?.gated && <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>}
        </div>
        {summary && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
            {t('localModels.downloadsLabel')} {summary.downloads.toLocaleString('en-US')} · {t('localModels.likesLabel')} {summary.likes.toLocaleString('en-US')}
          </div>
        )}
        {sorted.length > 0 && (
          <SearchInput
            value={fileFilter}
            onChange={setFileFilter}
            placeholder={t('localModels.filterVersions')}
            style={{ flex: '0 0 auto' }}
          />
        )}
        {sorted.length > 0 && matched.length === 0 && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNoMatch')}</div>
        )}
        {state?.error && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <span>{t('localModels.loadFailed')}</span>
            <InfoTip text={state.error} variant="warning" />
          </div>
        )}
        {!files && !state?.error && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={12} style={SPIN} />
            <span>{t('localModels.filesLoading')}</span>
          </div>
        )}
        {files && files.length === 0 && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.filesNone')}</div>
        )}
        <div style={LIST_SCROLL}>
          {matched.length > 0 && !grouped && (
            <div className="sub-card" style={{ padding: '4px 16px' }}>
              {matched.map((file, i) => renderVersionRow(repo, file, i === matched.length - 1))}
            </div>
          )}
          {matched.length > 0 && grouped && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {[...groups.entries()].map(([dir, entries]) => (
                <div key={dir || '_root'} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {dir && (
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700 }}>{dir}</span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{entries.length}</span>
                    </div>
                  )}
                  <div className="sub-card" style={{ padding: '4px 16px' }}>
                    {entries.map((file, i) => renderVersionRow(repo, file, i === entries.length - 1))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSearch = () =>
    detailRepo ? (
      renderRepoDetail(detailRepo)
    ) : (
      <div style={TAB_COLUMN}>
        <div
          style={{ display: 'flex', gap: 10, alignItems: 'center' }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !marketLoading) void runSearch(marketQuery);
          }}
        >
          <SearchInput value={marketQuery} onChange={setMarketQuery} placeholder={t('localModels.marketSearchPlaceholder')} />
          <button
            className="btn btn-primary"
            style={{ height: 36, minWidth: 84, justifyContent: 'center', flexShrink: 0 }}
            onClick={() => void runSearch(marketQuery)}
            disabled={marketLoading}
          >
            {marketLoading ? <Loader2 size={14} style={SPIN} /> : <Search size={14} />}
            <span>{t('localModels.searchAction')}</span>
          </button>
        </div>
        {marketLoading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '18px 4px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            <Loader2 size={14} style={SPIN} />
            <span>{t('localModels.searching')}</span>
          </div>
        )}
        {market?.message && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{market.message}</div>
        )}
        <div style={LIST_SCROLL}>
          {!marketLoading && (market?.models ?? []).length > 0 && (
            <div style={{ borderTop: '1px solid var(--divider)' }}>
              {(market?.models ?? []).map(renderSearchRow)}
            </div>
          )}
          {market && market.models.length === 0 && !market.message && !marketLoading && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.marketEmpty')}</div>
          )}
        </div>
      </div>
    );

  const tabs: { id: TabId; label: string }[] = [
    { id: 'recommended', label: t('localModels.tabRecommended') },
    // The engine's own catalog, labelled with the engine's own name — the
    // console adds no product name of its own (ADR-0045 §5).
    ...(catalogEngine ? [{ id: 'official' as const, label: t('localModels.tabOfficial', { engine: catalogEngine.name }) }] : []),
    { id: 'search', label: t('localModels.tabSearch') },
  ];

  /** Aggregated downloads-in-flight strip: every in-flight marketplace download pinned in
   *  one place, visible from both tabs AND the repo detail view — a download
   *  started in one repo's rows should not vanish when the operator drills
   *  into another. Entries self-clear shortly after they settle. */
  const renderTransferStrip = () => {
    const rows = Object.entries(transfers).filter(([leg]) => leg.startsWith('model:'));
    if (rows.length === 0) return null;
    return (
      <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 14px' }}>
        <button
          type="button"
          onClick={() => setStripOpen((v) => !v)}
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', fontWeight: 600, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-main)', alignSelf: 'flex-start' }}
          aria-expanded={stripOpen}
        >
          {stripOpen ? <ChevronDown size={13} style={{ color: 'var(--text-dim)' }} /> : <ChevronRight size={13} style={{ color: 'var(--text-dim)' }} />}
          <HardDriveDownload size={13} style={{ color: 'var(--text-dim)' }} />
          <span>{t('downloads.title')}</span>
          <span className="badge" style={{ fontSize: 'var(--text-2xs)', background: 'var(--chip-bg)', color: 'var(--text-dim)' }}>
            {rows.filter(([, entry]) => entry.phase === 'active').length}
          </span>
        </button>
        {stripOpen && rows.map(([leg, entry]) => {
          const run = entry.phase === 'active' ? entry.run : undefined;
          const pct = run && run.total > 0 ? Math.min(100, Math.floor((run.downloaded / run.total) * 100)) : 0;
          const name = leg.slice('model:'.length).split('/').pop() || leg;
          const stateText = entry.phase === 'ok' ? t('localModels.modelDownloadDone')
            : entry.phase === 'cancelled' ? t('localModels.installCancelled')
              : entry.phase === 'error' ? entry.error || t('localModels.modelDownloadFailed')
                : run && run.total > 0 ? t('localModels.installingPct', { pct }) : t('localModels.installing');
          return (
            <div key={leg} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--text-xs)', fontWeight: 500 }} title={leg}>
                  {name}
                </span>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                  {run && run.downloaded > 0 ? `${fmtBytes(run.downloaded)}${run.total > 0 ? ` / ${fmtSize(run.total)}` : ''}` : stateText}
                </span>
                {entry.phase === 'active' ? (
                  <button className="btn btn-sm" onClick={() => cancelTransfer(leg)}>{t('common.cancel')}</button>
                ) : (
                  <span style={{ fontSize: 'var(--text-xs)', color: entry.phase === 'ok' ? 'var(--accent-emerald)' : entry.phase === 'error' ? 'var(--accent-rose)' : 'var(--text-dim)', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {stateText}
                  </span>
                )}
              </div>
              {entry.phase === 'active' && (
                <div style={{ height: 3, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
                  <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.2s ease' }} />
                </div>
              )}
              {entry.phase === 'error' && entry.error && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', overflowWrap: 'anywhere' }}>{entry.error}</div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    // The page is one height-bound column: the card fills the canvas and its
    // chrome (title, egress switch, transfer strip, tabs) never moves — only
    // the tab body's list scrolls (see TAB_COLUMN / LIST_SCROLL). Wrapping the
    // whole card in a page-level scrollbar made the title and filters ride off
    // the top, and the pane-section margins put that scrollbar outside the card.
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 'var(--text-lg)', fontWeight: 700 }}>{t('localModels.marketTitle')}</span>
            {market?.endpoint && (
              <span className="badge" style={{ fontSize: 'var(--text-2xs)', background: 'var(--chip-bg)', color: 'var(--text-dim)' }} title={t('localModels.marketSource')}>
                {market.endpoint.replace(/^https?:\/\//, '')}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            {/* The market's leg. `md`: this is a persisted mode switch, not a
                dense in-row filter — the same setting the launcher and the
                settings form paint, so all three keep one size. The saved
                setting is the truth; until that read lands, show a placeholder
                rather than a switch sitting on `direct` — a failed read must
                not look like a saved pick that reverted. */}
            {egressKnown ? (
              <SegGroup
                size="md"
                value={egress}
                onChange={(v) => void changeEgress(v as LocalEgress)}
                options={[
                  { value: 'direct', label: t('localModels.egressDirect'), title: t('localModels.egressDirectHint'), disabled: egressBusy },
                  { value: 'proxy', label: t('localModels.egressProxy'), title: t('localModels.egressProxyHint'), disabled: egressBusy },
                ]}
              />
            ) : (
              <Loader2 size={13} style={SPIN} aria-label={t('common.refresh')} />
            )}
            {detect && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <Sparkles size={12} style={{ color: 'var(--accent-amber)' }} />
                {detect.report.gpus.length > 0 ? detect.report.gpus[0] : t('localModels.noGpu')}
                {detect.report.vramMb ? ` · VRAM ${detect.report.vramMb >= 1024 ? `${(detect.report.vramMb / 1024).toFixed(1)} GB` : `${detect.report.vramMb} MB`}` : ''}
              </span>
            )}
          </div>
        </div>

        {egressKnown && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t(egress === 'direct' ? 'localModels.egressDirectHint' : 'localModels.egressProxyHint')}
          </div>
        )}

        {egressKnown && legAtRead && legAtRead !== egress && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <RotateCw size={12} />
            <span>{t('localModels.egressStaleList', { leg: t(legAtRead === 'direct' ? 'localModels.egressDirect' : 'localModels.egressProxy') })}</span>
          </div>
        )}

        {egress === 'proxy' && !proxyConfigured && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <AlertTriangle size={12} />
            <span>{t('localModels.egressNoEndpoint')}</span>
          </div>
        )}

        {renderTransferStrip()}

        <div style={{ display: 'flex', alignItems: 'center', gap: 18, borderBottom: '1px solid var(--divider)' }}>
          <div style={{ display: 'flex', gap: 18 }}>
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  borderBottom: `2px solid ${tab === item.id ? 'var(--accent)' : 'transparent'}`,
                  padding: '6px 2px',
                  marginBottom: -1,
                  fontSize: 'var(--text-sm)',
                  fontWeight: tab === item.id ? 600 : 400,
                  color: tab === item.id ? 'var(--text-main)' : 'var(--text-dim)',
                  cursor: 'pointer',
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          {/* One control for all three tabs: its action is the ACTIVE tab's read
              (`refreshTab`), so the tabs stay a plain row of labels. The Search
              tab's own button still searches; this re-reads what is shown. */}
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginLeft: 'auto', marginBottom: 6, flexShrink: 0 }}
            onClick={() => void refreshTab()}
            disabled={refreshing}
            title={t('common.refresh')}
            aria-label={t('common.refresh')}
          >
            <RefreshCw size={13} style={refreshing ? SPIN : undefined} />
          </button>
        </div>

        {tab === 'recommended' && renderRecommended()}
        {tab === 'official' && renderOfficial()}
        {tab === 'search' && renderSearch()}
      </div>
    </div>
  );
};
