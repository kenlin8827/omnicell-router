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
 * Downloads stream with live NDJSON progress (transfer key `model:<repo>/<filename>`);
 * a cancelled transfer keeps its staged bytes and the next click resumes.
 * The market reads the Hub through the gateway (`HF_ENDPOINT` picks a mirror —
 * hf-mirror.com where the hub is not directly reachable), and its egress is the
 * operator's choice: `direct` or the outbound proxy (`local-settings.json`
 * `egress`), switchable here and on the engines and local-settings pages —
 * one stored setting, three painted switches (`useLocalModelEgress`). The two
 * compose — the mirror picks the host, the egress picks how the connection
 * leaves the machine.
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, ArrowRight, ChevronDown, ChevronRight, Download, ExternalLink, Eye, HardDriveDownload, Loader2, MemoryStick, RefreshCw, RotateCw, Search, Sparkles } from 'lucide-react';
import {
  api,
  type LocalCatalogGates,
  type LocalDetectResponse,
  type LocalEgress,
  type LocalEngineCatalog,
  type LocalEngineCatalogFamily,
  type LocalEngineCatalogModel,
  type LocalHfFileEntry,
  type LocalHfModelFilesResponse,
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
import { hfModelCats, HF_CAT_ORDER, type CatKey } from '../lib/hf-model-cats';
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

/** Quick-search chips on the marketplace's search tab: one click fills the
 *  query and runs the search. Family names the Hub's GGUF index answers well. */
const HF_HOT_KEYWORDS = ['qwen3', 'llama', 'deepseek', 'gemma', 'gpt-oss', 'glm', 'mistral', 'unsloth'];

/**
 * The file a catalog row anchors at. The catalog reader resolves it once
 * (`model.anchor`) so the install route and this console register and display
 * the same transfer; the fallback only covers an older backend answer.
 */
const catalogAnchor = (model: LocalEngineCatalogModel) =>
  model.files.find((file) => file.path === model.anchor) ?? model.files.find((file) => file.role === 'dense') ?? model.files[0];

/** The layout's own vocabulary (`--component`, roles, engine arch), so a query
 *  for a component name finds the families it runs. */
const catalogLayoutTerms = (family: LocalEngineCatalogFamily): string[] => {
  const layout = family.layout;
  if (layout.kind === 'shape-pack') return [layout.component, ...layout.roles];
  if (layout.kind === 'ready-pack') return layout.roles;
  if (layout.kind === 'gguf-inplace') return [layout.arch ?? ''];
  return [layout.packProfile ?? '', ...(layout.packArgs ?? [])];
};

/**
 * The vendor's own families lead. A `shape-pack` row is the engine's NATIVE
 * format — it only runs on the matching shape engine this gateway installs — so
 * the families the vendor ships FOR this engine come before third-party GGUFs.
 * Within each group the table's declared order is kept (`Array#sort` is stable),
 * so this is a priority, not a second ordering.
 */
const leadingFamilies = (families: LocalEngineCatalogFamily[]): LocalEngineCatalogFamily[] =>
  [...families].sort((a, b) => Number(b.layout.kind === 'shape-pack') - Number(a.layout.kind === 'shape-pack'));

/**
 * Compatibility class of a catalog family — the one question the operator asks
 * of a row ("will this run outside this engine?"):
 *  - `general`   — GGUF files: llama.cpp serves them directly, and this engine
 *                  either reads them in place or packs them;
 *  - `dedicated` — engine-native artefacts (the `.strata` pack, the `.bin`
 *                  pack): only the engine that publishes this table runs them.
 * The table is the engine's, so BOTH classes appear in it — which is why the
 * tab is named after the table and this axis is a filter, not a route.
 */
type CatalogKind = 'general' | 'dedicated';
const catalogKindOf = (family: LocalEngineCatalogFamily): CatalogKind =>
  family.layout.kind === 'gguf-pack' || family.layout.kind === 'gguf-inplace' ? 'general' : 'dedicated';

/**
 * Whether ONE size ships a picture reader — a pinned `mmproj`, or the family's
 * `vision` role file (`<name>-Vision.strata`). This is the badge's only
 * evidence: the family's copy may say "reads pictures", but only the artefacts
 * say whether a download can.
 */
const catalogModelReadsPictures = (model: LocalEngineCatalogModel): boolean =>
  model.mmproj != null || model.files.some((file) => file.role === 'vision');

/**
 * The tags a catalog family wears: the use cases its table declares, plus
 * `vision` when any of its sizes carries a projector. `vision` is DERIVED, not
 * declared (`EngineCatalogTag` has no such member) — a family whose copy talks
 * about pictures while its files ship none keeps the sentence and loses the
 * badge.
 */
const catalogFamilyTags = (family: LocalEngineCatalogFamily): CatKey[] => {
  const tags: CatKey[] = [...(family.tags ?? [])];
  if (family.models.some(catalogModelReadsPictures)) tags.push('vision');
  return tags;
};

/**
 * The catalog rows a filter keeps. A matching SIZE narrows the family to those
 * rows — the query named a quant, so showing its eleven siblings buries the
 * answer. Only when no size of a family matches does a hit on the family's own
 * copy (`about` / `by` / layout) keep the whole family, because there the match
 * names the family rather than one row. A kind filter applies to the FAMILY
 * (its layout is the family's), so it runs first and the query only narrows
 * what survived it. The use-case filter is the family's too, and it reads the
 * same derived tag list the header renders.
 */
const filterCatalogFamilies = (
  families: LocalEngineCatalogFamily[],
  query: string,
  kind: 'all' | CatalogKind = 'all',
  useCase: 'all' | CatKey = 'all',
): { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[] => {
  const ordered = leadingFamilies(families)
    .filter((family) => kind === 'all' || catalogKindOf(family) === kind)
    .filter((family) => useCase === 'all' || catalogFamilyTags(family).includes(useCase));
  const needle = query.trim().toLowerCase();
  if (!needle) return ordered.map((family) => ({ family, models: family.models }));
  const hits = (...values: (string | undefined)[]) =>
    values.some((value) => (value ?? '').toLowerCase().includes(needle));
  return ordered.flatMap((family) => {
    const models = family.models.filter((model) =>
      hits(model.id, model.about, model.repo, model.minEngine, ...(model.requires ?? [])));
    if (models.length > 0) return [{ family, models }];
    const familyHit = hits(family.about, family.by, family.title, family.license, ...catalogLayoutTerms(family));
    return familyHit ? [{ family, models: family.models }] : [];
  });
};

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

/** The use-case pills every tab carries, in one order: `all`, then the badge
 *  order the rows render. Declared once so the three filter rows can never
 *  drift apart. */
const CAT_PILLS: ('all' | CatKey)[] = ['all', ...HF_CAT_ORDER];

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

/** The Strata compatibility badge, one per repo row (recommended card,
 *  search row and detail-view header). The tier is what the tree + config + header PROVE
 *  (`HfStrataCompat`). FIXED label `Strata`; the tier shows ONLY in the
 *  border/text tone (green = native/inplace, accent = header-verified
 *  packable, amber = config-hint possible) and the exact meaning in the
 *  per-tier hover tooltip. A `no` renders nothing: a negative is not a
 *  compatibility claim. */
const StrataCompatBadge: React.FC<{ tier: 'native' | 'inplace' | 'verified' | 'possible' | 'unsupported' | null }> = ({ tier }) => {
  const { t } = useI18n();
  if (!tier || tier === 'unsupported') return null;
  const tone =
    tier === 'possible' ? 'var(--accent-amber)'
    : tier === 'verified' ? 'var(--accent)'
    : 'var(--accent-emerald)';
  const tip =
    tier === 'native' ? 'localModels.strataNativeTip'
    : tier === 'inplace' ? 'localModels.strataInplaceTip'
    : tier === 'verified' ? 'localModels.strataVerifiedTip'
    : 'localModels.strataPossibleTip';
  return (
    <span
      className="badge badge-tone"
      style={{ '--badge-tone': tone, flexShrink: 0 } as React.CSSProperties}
      title={t(tip)}
    >
      Strata
    </span>
  );
};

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

type TabId = 'recommended' | 'catalog' | 'search';

/**
 * The URL segment a tab lives at. A segment names WHAT the view reads:
 * `catalog` is an engine's own table (ADR-0045 §5 — it holds both general GGUF
 * families and that engine's native packs, so it is named after the table, not
 * after a format), and `huggingface` is the Hub search.
 */
const TAB_SEGMENT: Record<TabId, string> = {
  recommended: 'recommended',
  catalog: 'catalog',
  search: 'huggingface',
};

/** Segment → tab, derived from `TAB_SEGMENT` so a segment is declared once. */
const TAB_FROM_SEGMENT = new Map<string, TabId>(
  (Object.entries(TAB_SEGMENT) as [TabId, string][]).map(([id, segment]) => [segment, id]),
);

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
 * Marketplace browsing place (the open repo detail), kept OUTSIDE the
 * component: live downloads survive navigation at module scope already, and
 * resetting the browsing context under a still-running download made the
 * transfer look orphaned. The ACTIVE TAB is not state — it is the URL
 * (`/model-market/:tab`), so every view keeps its own bookmark, back-button
 * entry and deep link (the plugin family's rule).
 */
let place: { detailRepo: string | null } = { detailRepo: null };

/**
 * The machine probe, the engine that ships a catalog and that catalog's table,
 * remembered at module scope like `place`. The probe shells out to vendor CLIs
 * (seconds) and the catalog is a gateway memory read. Held here, a route switch
 * back paints the tab bar and the table on the first frame; the mount still
 * revalidates in the background, so a reinstalled engine lands without a reload.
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

  // The tab is a ROUTE, not view state: `/model-market/recommended|catalog|
  // huggingface` each keep their own bookmark, Back entry and deep link. The
  // whole page (egress switch, transfer strip, caches) stays mounted across a
  // tab change because it is the same element — there is no second layout to
  // lose state to. `place.detailRepo` is the only browsing context still held
  // at module scope (see above).
  const { tab: tabParam } = useParams();
  const tab: TabId = (tabParam && TAB_FROM_SEGMENT.get(tabParam)) || 'recommended';
  const navigate = useNavigate();
  const [market, setMarket] = useState<LocalHfSearchResponse | null>(null);
  const [marketQuery, setMarketQuery] = useState('');
  const [marketLoading, setMarketLoading] = useState(false);
  /** Fit + category filter pills (recommended tab; fit-only on search). */
  const [fitOnly, setFitOnly] = useState(false);
  const [cat, setCat] = useState<'all' | CatKey>('all');
  /** Use-case axis of the HuggingFace search tab. Separate from `cat` for the
   *  same reason as `catalogCat`: the three tabs filter apart. */
  const [searchCat, setSearchCat] = useState<'all' | CatKey>('all');
  /** Search tab: show only repos the compat badge proves Strata-capable. */
  const [strataOnly, setStrataOnly] = useState(false);
  const [tabLoading, setTabLoading] = useState(true);
  /** Repo → GGUF tree cache, shared by both tabs. */
  const [repoFiles, setRepoFiles] = useState<Record<string, { loading: boolean; error?: string; files?: LocalHfFileEntry[]; strata?: LocalHfModelFilesResponse['strata'] }>>({});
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
   *  that answer, or a remembered catalog-tab visit bounces back. */
  const [catalogLoading, setCatalogLoading] = useState(!catalogMemory?.answered || catalogMemory?.pending === true);
  const [catalogError, setCatalogError] = useState<string | null>(catalogMemory?.error ?? null);
  /** The catalog family currently expanded — a SINGLE-OPEN accordion (see
   *  `toggleFamily`): at most one family's sizes are on screen, so the cards
   *  below it never get pushed past the fold by a second body. `null` = all
   *  collapsed, which is the default and where every reset returns. */
  const [openFamily, setOpenFamily] = useState<string | null>(null);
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
  /** Per-size copy and provenance, off by default — an expanded family is a
   *  comparison table, not a document. The detail lines stay one click away
   *  (`localModels.catalogDetails`) and always in the row tooltip. */
  const [showCatalogDetails, setShowCatalogDetails] = useState(false);
  /** The market's egress (ADR-0022 / ADR-0044), shared with the engines and
   *  settings pages: `direct` or the operator's outbound proxy. The backend
   *  owns the setting; this copy is painted from `/settings` on mount and from
   *  the PUT's answer. */
  const egressState = useLocalModelEgress();
  const { egress, known: egressKnown, busy: egressBusy, proxyConfigured } = egressState;

  // Live transfer view state lives at module scope (`lib/transferStore`), so a
  // route switch neither cancels a download nor loses its progress bar.
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);
  /** The downloads-in-flight strip starts expanded; the operator can fold
   *  it away, and a NEWLY started download re-opens it so a fresh task is
   *  never hidden. */
  const [stripOpen, setStripOpen] = useState(true);
  const prevStripCount = useRef(0);
  const stripCount = Object.keys(transfers).filter((transferId) => transferId.startsWith('model:')).length;
  useEffect(() => {
    if (stripCount > prevStripCount.current) setStripOpen(true);
    prevStripCount.current = stripCount;
  }, [stripCount]);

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
        [repo]: { loading: false, files: data.files.filter((f) => f.path.toLowerCase().endsWith('.gguf')), strata: data.strata ?? null },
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
    setActiveAnchor(null);
    void loadRepoFiles(repo);
  }, [loadRepoFiles]);

  const runSearch = useCallback(async (query: string) => {
    setMarketLoading(true);
    setMarket(null); // drop the previous result list while the new one loads
    try {
      const results = await api.searchHfModels(query);
      setMarket(results);
      markRead();
      // Compat prefetch: the badge belongs ON the search row (the operator
      // decides from it before opening), and the tier needs the tree the
      // detail view loads anyway — fire one shared read per result; failures
      // stay silent (a repo that cannot be read simply shows no badge).
      void Promise.allSettled(results.models.map((m) => loadRepoFiles(m.id)));
    } finally {
      setMarketLoading(false);
    }
  }, [toast, markRead, loadRepoFiles]);

  /**
   * Flip the market's egress. This SAVES and repaints — nothing else.
   *
   * It deliberately does not re-issue the visible reads. Rows already on screen
   * are facts about a repo (which files exist), not about the route they came
   * over, so they stay valid across a switch; re-reading here would blank the
   * curated cards, collapse an open detail view and throw away the operator's
   * scroll position for data that did not change. It would also turn a switch
   * into a burst of failures when the newly picked egress cannot dial.
   *
   * The next read — the refresh button, a new search, a new detail view — uses
   * the new egress, because the backend drops its read-through cache on the PUT.
   * A failed PUT paints the previous segment back (the hook rolls the egress
   * back): the switch never claims an egress the backend did not accept.
   */
  const changeEgress = async (next: LocalEgress): Promise<void> => {
    const previous = egress;
    try {
      await egressState.change(next);
    } catch (err) {
      toast.error(`${t('localModels.egressSaveFail')}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toast.success(t('localModels.egressSaved'));
    // Everything on screen was read before this moment, i.e. over the previous
    // egress — that is exactly the "list is stale" state the notice reports.
    setEgressAtRead(previous);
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

  /** The engine's own catalog table (a gateway memory read over the committed
   *  module table, ADR-0045 §5). */
  const loadCatalog = useCallback(async (engineId: string) => {
    setCatalogLoading(true);
    rememberCatalog({ pending: true });
    try {
      const answer = await api.getLocalEngineCatalog(engineId);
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
      if (!answer.catalog) setCatalogError(message);
      else setCatalogError(null);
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
      const engineId = await resolveCatalogEngine();
      void runDetect();
      void runSearch('');
      if (!engineId) return;
      await loadCatalog(engineId);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A bare path or an unknown segment lands on a real tab URL, so a bookmark
  // and a reload always name one view. `replace` keeps Back from bouncing
  // through the redirect.
  useEffect(() => {
    if (!tabParam || !TAB_FROM_SEGMENT.has(tabParam)) {
      navigate(`/model-market/${TAB_SEGMENT.recommended}`, { replace: true });
    }
  }, [tabParam, navigate]);

  // A `catalog` URL on a build whose engine publishes no table must not
  // strand the operator on a tab this build does not offer.
  useEffect(() => {
    if (tab === 'catalog' && !catalogLoading && !catalogEngine) {
      navigate(`/model-market/${TAB_SEGMENT.recommended}`, { replace: true });
    }
  }, [tab, catalogLoading, catalogEngine, navigate]);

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
    if (tab === 'catalog') {
      // The engine list AND its table: a reinstalled bundle or a new catalog
      // release is exactly what this button exists to pick up.
      const engineId = await resolveCatalogEngine();
      if (engineId) await loadCatalog(engineId);
      return;
    }
    // Search: an open detail view re-reads that repo's tree; the list re-runs
    // the query it was showing (empty query = the default listing).
    if (place.detailRepo) {
      await loadRepoFiles(place.detailRepo, { keepStale: true });
      return;
    }
    await runSearch(marketQuery);
  }, [tab, marketQuery, loadRepoFiles, resolveCatalogEngine, loadCatalog, runSearch]);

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
        else if (result.code === 'catalog-not-installable') {
          // Only a MACHINE fact refuses now (a missing part is a note, not a
          // block), so the gate's own message names what no page can change.
          // Re-read the gates anyway: the note beside the row is the gateway's
          // answer and must not lag behind a change made in another tab.
          void loadCatalog(catalogEngine.id);
          toast.error(result.message ?? t('localModels.modelDownloadFailed'));
        } else toast.error(result.error || result.message || t('localModels.modelDownloadFailed'));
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
      <div className="sub-card" style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '12px 16px' }}>
        <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>{name}</span>
            {badges}
            <StrataCompatBadge tier={repoFiles[repo]?.strata?.tier ?? null} />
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
          {CAT_PILLS.map((key) => (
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
   * The catalog is a SINGLE-OPEN accordion: at most one family's body is shown,
   * and expanding a family folds the one that was open. The family list is the
   * operator's table of contents, so it never turns into several pages of size
   * rows stacked on top of each other. Clicking the open family folds it, and
   * nothing is persisted.
   */
  const toggleFamily = (id: string) =>
    setOpenFamily((prev) => (prev === id ? null : id));

  /**
   * The query moves the accordion too: its first surviving family opens so the
   * sizes it matched are visible, and clearing the query folds every body. The
   * open state is set HERE, not in an effect, so the header and the body it
   * reveals land in the same render (no one-frame collapsed flash). An explicit
   * click still wins until the query changes again.
   */
  const changeCatalogQuery = (value: string) => {
    setCatalogQuery(value);
    const first = value.trim() && catalog
      ? filterCatalogFamilies(catalog.families, value, catalogKind, catalogCat)[0]?.family.id
      : undefined;
    setOpenFamily(first ?? null);
  };

  /** The kind filter moves the accordion exactly as the query does: the first
   *  family that survives opens, and going back to `all` folds everything. */
  const changeCatalogKind = (next: 'all' | CatalogKind) => {
    setCatalogKind(next);
    const first = catalog && (next !== 'all' || catalogCat !== 'all' || catalogQuery.trim())
      ? filterCatalogFamilies(catalog.families, catalogQuery, next, catalogCat)[0]?.family.id
      : undefined;
    setOpenFamily(first ?? null);
  };

  /** The use-case pills are the third axis and follow the same rule: the first
   *  surviving family opens so the sizes behind the header are visible. */
  const changeCatalogCat = (next: 'all' | CatKey) => {
    setCatalogCat(next);
    const first = catalog && (next !== 'all' || catalogKind !== 'all' || catalogQuery.trim())
      ? filterCatalogFamilies(catalog.families, catalogQuery, catalogKind, next)[0]?.family.id
      : undefined;
    setOpenFamily(first ?? null);
  };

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
    // — the catalog is the engine's table of contents — but offers no install
    // that could only fail at launch.
    const gate = catalogGates[family.id]?.[model.id];
    // Two classes of gate, one rule (ADR-0045). A MISSING PART (a shape engine,
    // the front-end runtime, the engine itself) or an engine below the catalog's
    // floor is a NOTE: its weights are the expensive half and are worth
    // downloading now, so the row keeps its download control and adds the jump
    // to the part's install button on the engines page. What the operator
    // cannot do is LAUNCH it yet, and the runtime verdict says exactly that. A
    // gate about THIS MACHINE (no NVIDIA driver, a requirement this build cannot
    // verify) is a plain refusal: no click on any page changes it.
    // The CODE picks the words and the PART picks the jump, so a code this build
    // has no copy for (an engine's own) still renders a sentence and a working
    // install link — the same rule the run page's refusal follows. A gate naming
    // no part either is a MACHINE fact: no click on any page clears it, so it is
    // a plain refusal instead of a note beside a download control.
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
              : gate.part
                ? t('localModels.catalogGatePart', { part: gate.part.name })
                : null;
    const gateText = gate == null
      ? null
      : gate.code === 'needs-nvidia'
        ? t('localModels.catalogGateNeedsNvidia')
        : gate.code === 'unknown-requirement'
          ? t('localModels.catalogGateRequirement', { requirement: gate.param ?? '—' })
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
          {gateText
            ? (
              <span className="catalog-blocked-note" title={gateText}>
                <AlertTriangle size={12} className="catalog-warn-icon" />
                <span>{gateText}</span>
              </span>
            )
            : (
              <div className="catalog-action-line">
                {dependencyNote && (
                  <span className="catalog-dependency">
                    {/* The glyph opens the WARNING group ("something is
                        missing"), then the note names the part, then a quiet
                        LINK jumps to its install button — not a second button.
                        This action belongs on ANOTHER page, and two bordered
                        buttons in one cell read as two equal steps; the download
                        control stays rightmost so the column's primary action
                        never moves. What the note says is about the LAUNCH,
                        never the bytes, so the download beside it still runs. */}
                    <AlertTriangle size={12} className="catalog-warn-icon" />
                    <span className="catalog-dependency-note" title={dependencyNote}>{dependencyNote}</span>
                    <Link
                      to={enginesHref}
                      className="link-quiet"
                      title={t('localModels.catalogInstallDependencyHint')}
                    >
                      <span>{t('localModels.catalogInstallDependency')}</span>
                      <ArrowRight size={12} />
                    </Link>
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
            )}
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

  /** One lean search-result row: repo name + capability tags | downloads/likes | `localModels.viewVersions`. */
  const renderSearchRow = (model: LocalHfModelSummary) => (
    <div key={model.id} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '13px 4px', borderBottom: '1px solid var(--divider)' }}>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span
          title={model.id}
          style={{ minWidth: 0, flex: '0 1 auto', fontSize: 'var(--text-sm)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {model.id}
        </span>
        {model.gated && (
          <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>
        )}
        <StrataCompatBadge tier={repoFiles[model.id]?.strata?.tier ?? null} />
        {hfModelCats(model).map((k) => (
          <CatTag key={k} fg={CAT_TAG[k]} label={t(`localModels.${CAT_KEY[k]}`)} />
        ))}
      </div>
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flexWrap: 'wrap' }}>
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
          <StrataCompatBadge tier={repoFiles[repo]?.strata?.tier ?? null} />
          {summary?.gated && <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>gated</span>}
          {summary && hfModelCats(summary).map((k) => (
            <CatTag key={k} fg={CAT_TAG[k]} label={t(`localModels.${CAT_KEY[k]}`)} />
          ))}
        </div>
        {summary && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
            {t('localModels.downloadsLabel')} {summary.downloads.toLocaleString('en-US')} · {t('localModels.likesLabel')} {summary.likes.toLocaleString('en-US')}
          </div>
        )}
        {sorted.length > 0 && (
          <SearchInput
            value={fileFilter}
            onChange={(v) => { setFileFilter(v); setActiveAnchor(null); }}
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
        {/* Quick anchors: one chip per folder group, so a repo whose tree
            spans many model folders is jumped into without scrolling the whole
            list looking for the header. Sits in the fixed header column (the
            same plane as the filter input), never scrolls with the list. The
            pressed chip is the SCROLLSPY's (the group in view), not a click
            latch: scrolling updates it live. */}
        {grouped && groups.size > 4 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flex: '0 0 auto' }}>
            {[...groups.keys()].map((dir, i) => (
              <button
                key={dir || '_root'}
                className="chip"
                aria-pressed={activeAnchor === i}
                onClick={() => {
                  spySuppressUntil.current = performance.now() + 1000;
                  setActiveAnchor(i);
                  document.getElementById(`hf-group-${i}`)?.scrollIntoView({ block: 'start' });
                }}
                title={dir || repo}
              >
                {dir || repo}
              </button>
            ))}
          </div>
        )}
        <div style={LIST_SCROLL} ref={listScrollRef}>
          {matched.length > 0 && !grouped && (
            <div className="sub-card" style={{ padding: '4px 16px' }}>
              {matched.map((file, i) => renderVersionRow(repo, file, i === matched.length - 1))}
            </div>
          )}
          {matched.length > 0 && grouped && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {[...groups.entries()].map(([dir, entries], i) => (
                <div key={dir || '_root'} id={`hf-group-${i}`} data-hf-group={i} style={{ display: 'flex', flexDirection: 'column', gap: 6, scrollMarginTop: 8 }}>
                  {dir && (
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700 }}>{dir}</span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{entries.length}</span>
                    </div>
                  )}
                  {/* Group members read small→large: within one folder the
                      size ladder IS the fidelity ladder, so quants ascend
                      instead of jumping around the preferred-quant tier list
                      the flat list uses for its default-first order. */}
                  <div className="sub-card" style={{ padding: '4px 16px' }}>
                    {[...entries].sort((a, b) => a.size - b.size).map((file, j) => renderVersionRow(repo, file, j === entries.length - 1))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSearch = () => {
    if (detailRepo) return renderRepoDetail(detailRepo);
    const results = market?.models ?? [];
    const models = results.filter((model) => searchCat === 'all' || hfModelCats(model).includes(searchCat));
    // Strata filter: ON means "show only repos a badge proves compatible" —
    // the same tiers the row badge renders (a `no` or unknown row is filtered
    // out, since the badge itself renders nothing there).
    const strataOk = (repo: string) => {
      const tier = repoFiles[repo]?.strata?.tier;
      return tier === 'native' || tier === 'inplace' || tier === 'verified' || tier === 'possible';
    };
    const visible = strataOnly ? models.filter((model) => strataOk(model.id)) : models;
    return (
      <div style={TAB_COLUMN}>
        {/* The tag a result row wears is filterable here too, the same pills the
            recommended and catalog tabs carry — otherwise the badge is decoration. */}
        <div className="chip-row" role="group" aria-label={t('localModels.marketHot')}>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', alignSelf: 'center' }}>{t('localModels.marketHot')}</span>
          {HF_HOT_KEYWORDS.map((keyword) => (
            <Chip
              key={keyword}
              label={keyword}
              pressed={marketQuery === keyword}
              onToggle={() => {
                setMarketQuery(keyword);
                if (!marketLoading) void runSearch(keyword);
              }}
            />
          ))}
        </div>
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
        <div className="chip-row" role="group" aria-label={t('localModels.catalogCatLabel')}>
          <Chip
            label={t('localModels.strataOnlyChip')}
            pressed={strataOnly}
            onToggle={() => setStrataOnly((v) => !v)}
            title={t('localModels.strataVerifiedTip')}
          />
          <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />
          {CAT_PILLS.map((key) => (
            <Chip
              key={key}
              label={key === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[key]}`)}
              pressed={searchCat === key}
              onToggle={() => setSearchCat(key)}
            />
          ))}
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
          {!marketLoading && visible.length > 0 && (
            <div style={{ borderTop: '1px solid var(--divider)' }}>
              {visible.map(renderSearchRow)}
            </div>
          )}
          {market && visible.length === 0 && !market.message && !marketLoading && (
            // A pill filtered everything out of a NON-empty answer: the query
            // matched, so pointing at the keyword would send the operator in
            // circles. Only a genuinely empty answer blames the search term.
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {results.length > 0
                ? strataOnly
                  ? t('localModels.strataOnlyEmpty')
                  : searchCat !== 'all'
                    ? t('localModels.marketCatEmpty', { cat: t(`localModels.${CAT_KEY[searchCat]}`) })
                    : t('localModels.strataOnlyEmpty')
                : t('localModels.marketEmpty')}
            </div>
          )}
        </div>
      </div>
    );
  };

  const tabs: { id: TabId; label: string }[] = [
    { id: 'recommended', label: t('localModels.tabRecommended') },
    { id: 'search', label: t('localModels.tabSearch') },
    // The engine's own catalog, labelled with the engine's own name — the
    // console adds no product name of its own (ADR-0045 §5).
    ...(catalogEngine ? [{ id: 'catalog' as const, label: t('localModels.tabOfficial', { engine: catalogEngine.name }) }] : []),
  ];

  /** Aggregated downloads-in-flight strip: every in-flight marketplace download pinned in
   *  one place, visible from both tabs AND the repo detail view — a download
   *  started in one repo's rows should not vanish when the operator drills
   *  into another. Entries self-clear shortly after they settle. */
  const renderTransferStrip = () => {
    const rows = Object.entries(transfers).filter(([transferId]) => transferId.startsWith('model:'));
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
        {stripOpen && rows.map(([transferId, entry]) => {
          const run = entry.phase === 'active' ? entry.run : undefined;
          const pct = run && run.total > 0 ? Math.min(100, Math.floor((run.downloaded / run.total) * 100)) : 0;
          const name = transferId.slice('model:'.length).split('/').pop() || transferId;
          const stateText = entry.phase === 'ok' ? t('localModels.modelDownloadDone')
            : entry.phase === 'cancelled' ? t('localModels.installCancelled')
              : entry.phase === 'error' ? entry.error || t('localModels.modelDownloadFailed')
                : run && run.total > 0 ? t('localModels.installingPct', { pct }) : t('localModels.installing');
          return (
            <div key={transferId} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--text-xs)', fontWeight: 500 }} title={transferId}>
                  {name}
                </span>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                  {run && run.downloaded > 0 ? `${fmtBytes(run.downloaded)}${run.total > 0 ? ` / ${fmtSize(run.total)}` : ''}` : stateText}
                </span>
                {entry.phase === 'active' ? (
                  <button className="btn btn-sm" onClick={() => cancelTransfer(transferId)}>{t('common.cancel')}</button>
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
            {/* The market's egress. `md`: this is a persisted mode switch, not a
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

        {egressKnown && egressAtRead && egressAtRead !== egress && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
            <RotateCw size={12} />
            <span>{t('localModels.egressStaleList', { egress: t(egressAtRead === 'direct' ? 'localModels.egressDirect' : 'localModels.egressProxy') })}</span>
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
          {/* A tab is a padded target, not a run of plain text with a 2px
              seam — deliberately LARGER than the plugin family strip's
              `8px 12px` geometry, since this strip sits alone at the top of
              the market page (no sidebar-level nav above it) and is the
              page's first touch point. */}
          <div style={{ display: 'flex', gap: 4 }}>
            {tabs.map((item) => (
              <Link
                key={item.id}
                to={`/model-market/${TAB_SEGMENT[item.id]}`}
                aria-current={tab === item.id ? 'page' : undefined}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: `2px solid ${tab === item.id ? 'var(--accent)' : 'transparent'}`,
                  padding: '11px 18px',
                  marginBottom: -1,
                  fontSize: 'var(--text-md)',
                  fontWeight: tab === item.id ? 'var(--font-semibold)' : 'var(--font-regular)',
                  color: tab === item.id ? 'var(--text-main)' : 'var(--text-dim)',
                  cursor: 'pointer',
                  textDecoration: 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                {item.label}
              </Link>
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
        {tab === 'catalog' && renderCatalog()}
        {tab === 'search' && renderSearch()}
      </div>
    </div>
  );
};
