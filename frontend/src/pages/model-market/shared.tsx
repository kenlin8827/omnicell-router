/**
 * Module-scope vocabulary for the model-market page family (the shell and its
 * three tabs): style tokens, formatting helpers, catalog taxonomy helpers,
 * the curated repo list, shared badges/chips, the quant-preference table,
 * route vocabulary and the module-level browse caches. Moved verbatim from
 * the former single-file page. This module imports nothing from the hook or
 * the tabs — everything else imports from here.
 */
import React from 'react';
import { type LocalEngineCatalogFamily, type LocalEngineCatalogModel, type LocalHfEngineCompat, type LocalHfEngineCompatTier, type LocalHfFileEntry } from '../../lib/api';
import { fmtGiB } from '../../lib/format';
import { HF_CAT_ORDER, type CatKey } from '../../lib/hf-model-cats';
import { Chip } from '../../components/Chip';
import { useI18n } from '../../i18n/I18nContext';
import { matchesModelFamily } from '../../lib/model-families';
import { type LocalCatalogGates, type LocalDetectResponse, type LocalEngineCatalog } from '../../lib/api';

export const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** One width for every action-column button (download / re-download / view
 *  versions), so the column never shifts when a row changes state. */
export const ACTION_BTN_STYLE: React.CSSProperties = { minWidth: 92, justifyContent: 'center' };

/** The tab body is a fixed header column over a scrolling list: filters, the
 *  catalog toolbar and the search box stay in place while only the cards
 *  scroll. Letting the whole page scroll rode the controls off the top after
 *  the first screenful, so every narrow-the-list action cost a scroll back up.
 *  Same anatomy as the plugins market. */
export const TAB_COLUMN: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  flex: 1,
  minHeight: 0,
};
export const LIST_SCROLL: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  // Reserve the rail even when the list fits, so the row grid never re-widths
  // the first time it grows past one screen.
  scrollbarGutter: 'stable',
  paddingRight: 2,
};

export const fmtSize = (bytes: number): string => {
  if (bytes >= 1_073_741_824) return fmtGiB(bytes);
  return `${(bytes / 1_048_576).toFixed(0)} MB`;
};

/** Live byte counter: whole MB (or GB) is too coarse while a multi-GB file
 *  crawls — a download that visibly moves must move on screen too. */
export const fmtBytes = (bytes: number): string => {
  if (bytes >= 1_073_741_824) return fmtGiB(bytes);
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
};

/** Quick-search chips on the marketplace's search tab: one click fills the
 *  query and runs the search. Family names the Hub's GGUF index answers well. */
export const HF_HOT_KEYWORDS = ['qwen3', 'llama', 'deepseek', 'gemma', 'gpt-oss', 'glm', 'mistral', 'unsloth'];

/**
 * The file a catalog row anchors at. The catalog reader resolves it once
 * (`model.anchor`) so the install route and this console register and display
 * the same transfer; the fallback only covers an older backend answer.
 */
export const catalogAnchor = (model: LocalEngineCatalogModel) =>
  model.files.find((file) => file.path === model.anchor) ?? model.files.find((file) => file.role === 'dense') ?? model.files[0];

/** The layout's own vocabulary (`--component`, roles, engine arch), so a query
 *  for a component name finds the families it runs. */
export const catalogLayoutTerms = (family: LocalEngineCatalogFamily): string[] => {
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
export const leadingFamilies = (families: LocalEngineCatalogFamily[]): LocalEngineCatalogFamily[] =>
  [...families].sort((a, b) => Number(b.layout.kind === 'shape-pack') - Number(a.layout.kind === 'shape-pack'));

/**
 * Compatibility class of a catalog family — the one question the operator asks
 * of a row ("will this run outside this engine?"):
 *  - `general`   — GGUF files: llama.cpp serves them directly, and this engine
 *                  either reads them in place or packs them;
 *  - `dedicated` — engine-native artefacts (a native pack, the `.bin` pack):
 *                  only the engine that publishes this table runs them.
 * Some tables mix both classes (GGUF families beside their own shape/ready
 * packs); others are entirely one class (every family is GGUF).
 * The console therefore shows this axis only when the active table has two
 * classes to separate — a permanently empty chip is not a filter.
 */
export type CatalogKind = 'general' | 'dedicated';
export const catalogKindOf = (family: LocalEngineCatalogFamily): CatalogKind =>
  family.layout.kind === 'gguf-pack' || family.layout.kind === 'gguf-inplace' ? 'general' : 'dedicated';

/**
 * Whether ONE size ships a picture reader — a pinned `mmproj`, or the family's
 * `vision` role file). This is the badge's only
 * evidence: the family's copy may say "reads pictures", but only the artefacts
 * say whether a download can.
 */
export const catalogModelReadsPictures = (model: LocalEngineCatalogModel): boolean =>
  model.mmproj != null || model.files.some((file) => file.role === 'vision');

/**
 * The tags a catalog family wears: the use cases its table declares, plus
 * `vision` when any of its sizes carries a projector. `vision` is DERIVED, not
 * declared (`EngineCatalogTag` has no such member) — a family whose copy talks
 * about pictures while its files ship none keeps the sentence and loses the
 * badge.
 */
export const catalogFamilyTags = (family: LocalEngineCatalogFamily): CatKey[] => {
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
/** One (family, size) pair. A repo can appear in a curated family AND in the
 *  Hub supplement (its undeclared quants), so the family is kept per row —
 *  gates and the download call are keyed by it. */
export interface CatalogModelRow {
  family: LocalEngineCatalogFamily;
  model: LocalEngineCatalogModel;
}

/** Flatten the filtered families into model cards keyed by repository. The
 *  accordion is MODEL → SIZE, so the family header is gone and a repo appearing
 *  under two families merges into one card. Cards are NEWEST FIRST by the Hub
 *  repo's `createdAt` (ISO 8601 — lexical order is chronological order); a
 *  repo present on both the vendor table and the Hub scan carries the same
 *  stamp on every row, so the first row speaks for the whole card. Rows without
 *  a stamp (another engine's table, or an older snapshot) sort LAST and keep
 *  their relative order, so a partial catalog never invents a date. */
export const groupCatalogByRepo = (
  rows: { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[],
): { repo: string; rows: CatalogModelRow[] }[] => {
  const groups: { repo: string; rows: CatalogModelRow[] }[] = [];
  const byRepo = new Map<string, number>();
  for (const { family, models } of rows) {
    for (const model of models) {
      let index = byRepo.get(model.repo);
      if (index === undefined) {
        index = groups.length;
        byRepo.set(model.repo, index);
        groups.push({ repo: model.repo, rows: [] });
      }
      groups[index].rows.push({ family, model });
    }
  }
  return groups.sort((a, b) => {
    const left = a.rows[0]?.model.createdAt;
    const right = b.rows[0]?.model.createdAt;
    if (!left && !right) return 0;
    if (!left) return 1;
    if (!right) return -1;
    return right.localeCompare(left);
  });
};

/** The first surviving model card, for the accordion auto-open on a filter.
 *  Must read the SAME order the table renders — sorting lives in
 *  `groupCatalogByRepo`, so this derives from it rather than from the family
 *  order (which is the engine's declaration, not the display order). */
export const firstCatalogModelRepo = (
  rows: { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[],
): string | null => groupCatalogByRepo(rows)[0]?.repo ?? null;

export const filterCatalogFamilies = (
  families: LocalEngineCatalogFamily[],
  query: string,
  kind: 'all' | CatalogKind = 'all',
  useCase: 'all' | CatKey = 'all',
  familyFilter = '',
): { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[] => {
  const ordered = leadingFamilies(families)
    .filter((family) => kind === 'all' || catalogKindOf(family) === kind)
    .filter((family) => useCase === 'all' || catalogFamilyTags(family).includes(useCase));
  // Drop families with no size rows so an empty card never renders. The same
  // pass applies the family axis to the sizes, not just the header, so a
  // filtered catalog never shows a header whose every body row is hidden.
  const owned = ordered.flatMap((family) => {
    const models = familyFilter === ''
      ? family.models
      : family.models.filter((model) => matchesModelFamily({ repo: model.repo, name: model.id }, familyFilter));
    return models.length > 0 ? [{ family, models }] : [];
  });
  const needle = query.trim().toLowerCase();
  if (!needle) return owned;
  const hits = (...values: (string | undefined)[]) =>
    values.some((value) => (value ?? '').toLowerCase().includes(needle));
  return owned.flatMap(({ family, models }) => {
    const matches = models.filter((model) =>
      hits(model.id, model.about, model.repo, model.minEngine, ...(model.requires ?? [])));
    if (matches.length > 0) return [{ family, models: matches }];
    const familyHit = hits(family.about, family.by, family.title, family.license, ...catalogLayoutTerms(family));
    return familyHit ? [{ family, models }] : [];
  });
};

/**
 * Curated front-page picks — every repo is probed for its GGUF tree, so the
 * list stays honest when upstream reuploads. The gateway holds each tree read
 * in a short window (`backend/src/local/hf.ts`), so a revisit re-renders from
 * that cache instead of re-asking the Hub. One line of zh/en copy each;
 * other locales fall back to en (same policy as the yaml comment panel).
 */
export interface CuratedRepo {
  repo: string;
  name: string;
  vendor: string;
  cats: CatKey[];
  desc: { zh: string; en: string };
}

export const CAT_KEY: Record<CatKey, string> = { chat: 'catChat', code: 'catCode', vision: 'catVision', reasoning: 'catReasoning' };

/** The use-case pills every tab carries, in one order: `all`, then the badge
 *  order the rows render. Declared once so the three filter rows can never
 *  drift apart. */
export const CAT_PILLS: ('all' | CatKey)[] = ['all', ...HF_CAT_ORDER];

/** Category tag color — theme-adaptive accents so both color schemes work. */
export const CAT_TAG: Record<CatKey, string> = {
  chat: 'var(--accent-emerald)',
  code: 'var(--accent)',
  vision: 'var(--accent-amber)',
  reasoning: 'var(--accent-violet)',
};

/** Category tag — a plain `.badge` outline whose hue comes from `--badge-tone`.
 *  Badges here are outline-only by house rule (see `.badge-*` in index.css):
 *  a tinted block reads as a noise patch on the row surface. */
export const CatTag: React.FC<{ fg: string; label: string }> = ({ fg, label }) => (
  <span className="badge badge-tone" style={{ '--badge-tone': fg } as React.CSSProperties}>
    {label}
  </span>
);

export const CURATED: CuratedRepo[] = [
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

/** One engine's compat badge. The tier is what the tree + config + header
 *  PROVE for ONE engine, so the label names that engine (several engines can
 *  prove the same repo — one chip each). The tier shows ONLY in the border /
 *  text tone (green = native/inplace, accent = header-verified packable,
 *  amber = config-hint possible) and the exact meaning in the per-tier hover
 *  tooltip. A `no` renders nothing: a negative is not a compatibility claim. */
export const EngineCompatBadge: React.FC<{ tier: LocalHfEngineCompatTier | null; engine?: string }> = ({ tier, engine }) => {
  const { t } = useI18n();
  if (!tier || tier === 'unsupported') return null;
  const tone =
    tier === 'possible' ? 'var(--accent-amber)'
    : tier === 'verified' ? 'var(--accent)'
    : 'var(--accent-emerald)';
  const tip =
    tier === 'native' ? 'localModels.engineCompatNativeTip'
    : tier === 'inplace' ? 'localModels.engineCompatInplaceTip'
    : tier === 'verified' ? 'localModels.engineCompatVerifiedTip'
    : 'localModels.engineCompatPossibleTip';
  return (
    <span
      className="badge badge-tone"
      style={{ '--badge-tone': tone, flexShrink: 0 } as React.CSSProperties}
      title={engine ? `${engine} · ${t(tip)}` : t(tip)}
    >
      {engine ?? t('localModels.engineCompatBadge')}
    </span>
  );
};

/** Tiers that ARE a positive compatibility claim — the engine filter keeps
 *  exactly these rows (the badge renders nothing for `unsupported`). */
export const POSITIVE_COMPAT_TIERS: Readonly<Partial<Record<LocalHfEngineCompatTier, true>>> = {
  native: true,
  inplace: true,
  verified: true,
  possible: true,
};

/** Every engine that proved this repo, one chip each — the marketplace's
 *  compat evidence is per engine, so collapsing it into one generic badge
 *  would hide which engine can actually run the row. `engines` is the LIVE
 *  compat-capable list from `/engines`: it decides WHICH chips may render, so
 *  an engine the operator disabled (or one a stale payload remembered) stops
 *  claiming the row even while older evidence sits in the cache. `selected`
 *  narrows the chips to the filter's engine (the row list is already narrowed
 *  to it). */
export const EngineCompatBadges: React.FC<{
  compat: LocalHfEngineCompat | null | undefined;
  engines: { id: string; name: string }[];
  selected?: string;
}> = ({ compat, engines, selected }) => {
  if (!compat) return null;
  const rows = engines
    .filter((engine) => !selected || engine.id === selected)
    .map((engine) => ({ id: engine.id, name: engine.name, tier: compat.engines[engine.id] }))
    .filter((row): row is { id: string; name: string; tier: LocalHfEngineCompatTier } =>
      row.tier !== undefined && POSITIVE_COMPAT_TIERS[row.tier] === true);
  if (rows.length === 0) return null;
  return (
    <>
      {rows.map(({ id, name, tier }) => (
        <EngineCompatBadge key={id} engine={name} tier={tier} />
      ))}
    </>
  );
};

/** Default-quant preference — Q4_K_M first (the community default), then
 *  4-bit variants, then the fidelity ladder; shards only as last resort. */
export const QUANT_PREF = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_XL', 'IQ4_XS', 'Q4_0', 'Q5_K_M', 'Q6_K', 'Q8_0'];

export const pickDefaultFile = (files: LocalHfFileEntry[]): string => {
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
export const versionOrder = (a: LocalHfFileEntry, b: LocalHfFileEntry): number => {
  const rank = (f: LocalHfFileEntry) => {
    const idx = QUANT_PREF.indexOf((f.quant ?? '').toUpperCase());
    return idx === -1 ? QUANT_PREF.length : idx;
  };
  return rank(a) - rank(b) || a.size - b.size;
};

/** MoE active fraction from a repo name (`Qwen3-30B-A3B` → 0.1). */
export const activeFraction = (repo: string): number | undefined => {
  const match = /(\d+(?:\.\d+)?)B-A(\d+(?:\.\d+)?)B/i.exec(repo);
  if (!match) return undefined;
  const total = Number(match[1]);
  const active = Number(match[2]);
  return total > 0 && active > 0 && active < total ? active / total : undefined;
};

export type TabId = 'recommended' | 'catalog' | 'search';

/**
 * The URL segment a tab lives at. A segment names WHAT the view reads:
 * `catalog` is an engine's own table (ADR-0045 §5 — it holds both general GGUF
 * families and that engine's native packs, so it is named after the table, not
 * after a format), and `huggingface` is the Hub search.
 */
export const TAB_SEGMENT: Record<TabId, string> = {
  recommended: 'recommended',
  catalog: 'catalog',
  search: 'huggingface',
};

/** Segment → tab, derived from `TAB_SEGMENT` so a segment is declared once. */
export const TAB_FROM_SEGMENT = new Map<string, TabId>(
  (Object.entries(TAB_SEGMENT) as [TabId, string][]).map(([id, segment]) => [segment, id]),
);

/**
 * A metric micro-badge: icon + value, with the label in the tooltip. Three of
 * them (download / RAM / VRAM) column-align by position, so the icons carry the
 * meaning and the row stays one line tall.
 */
export const MetricBadge: React.FC<{ icon: React.ReactNode; label: string; title?: string; tone?: 'warn' }> = ({ icon, label, title, tone }) => (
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
export const FitChip: React.FC<{ pressed: boolean; disabled: boolean; onToggle: () => void; label: string; title?: string }> = ({ pressed, disabled, onToggle, label, title }) =>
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
export let place: { detailRepo: string | null } = { detailRepo: null };

/**
 * The machine probe, the engine that ships a catalog and that catalog's table,
 * remembered at module scope like `place`. The probe shells out to vendor CLIs
 * (seconds) and the catalog is a gateway memory read. Held here, a route switch
 * back paints the tab bar and the table on the first frame; the mount still
 * revalidates in the background, so a reinstalled engine lands without a reload.
 */
/** ONE catalog engine's own table read, remembered per engine id. */
export interface CatalogMemoryTable {
  /** An engine's table has not landed yet (the operator left the page
   *  mid-read). Remembered so the revisit shows the spinner, not the
   *  "this engine ships no catalog" answer it has not earned. */
  pending: boolean;
  catalog: LocalEngineCatalog | null;
  gates: LocalCatalogGates;
  error: string | null;
}
export interface CatalogMemory {
  detect: LocalDetectResponse | null;
  /** EVERY engine the registry reports `catalog: true` for — the market
   *  renders one tab per entry, not a single official table. */
  engines: { id: string; name: string }[];
  /** EVERY loaded engine that declares Hub-compat vocabulary — the search
   *  tab's engine filter, remembered so the control paints with the tab bar. */
  compatEngines: { id: string; name: string }[];
  /** `/engines` answered at least once: "no catalog engine" is a FACT then,
   *  not "not asked yet" — the remembered-tab reset depends on the difference. */
  answered: boolean;
  tables: Record<string, CatalogMemoryTable>;
}
export let catalogMemory: CatalogMemory | null = null;
export const rememberCatalog = (patch: Partial<Omit<CatalogMemory, 'tables'>>): void => {
  catalogMemory = { detect: null, engines: [], compatEngines: [], answered: false, tables: {}, ...catalogMemory, ...patch };
};
export const rememberTable = (engineId: string, patch: Partial<CatalogMemoryTable>): void => {
  const base: CatalogMemory = catalogMemory ?? { detect: null, engines: [], compatEngines: [], answered: true, tables: {} };
  catalogMemory = {
    ...base,
    tables: { ...base.tables, [engineId]: { ...(base.tables[engineId] ?? { pending: false, catalog: null, gates: {}, error: null }), ...patch } },
  };
};
