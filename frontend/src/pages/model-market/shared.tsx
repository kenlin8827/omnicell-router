/**
 * Module-scope vocabulary for the model-market page family (the shell and its
 * three tabs): style tokens, formatting helpers, catalog taxonomy helpers,
 * the curated repo list, shared badges/chips, the quant-preference table,
 * route vocabulary and the module-level browse caches. Moved verbatim from
 * the former single-file page. This module imports nothing from the hook or
 * the tabs — everything else imports from here.
 */
import React from 'react';
import { Code, Eye, File, LayoutGrid, Lightbulb, MessageSquare, Package, type LucideIcon } from 'lucide-react';
import { type LocalEngineCatalogFamily, type LocalEngineCatalogFile, type LocalEngineCatalogModel, type LocalHfEngineCompatTier, type LocalHfFileEntry, type LocalHfModelSummary, type LocalHfRecommendedItem } from '../../lib/api';
import { fmtGiB } from '../../lib/format';
import { HF_CAT_ORDER, type CatKey } from '../../lib/hf-model-cats';
import { Chip } from '../../components/Chip';
import { useI18n } from '../../i18n/I18nContext';
import { matchesModelFamily } from '../../lib/model-families';
import {
  type LocalCatalogGates,
  type LocalDetectResponse,
  type LocalEgress,
  type LocalEngineCatalog,
  type LocalEngineCatalogMeta,
  type LocalHfCompanionEntry,
  type LocalHfModelFilesResponse,
  type LocalHfSearchResponse,
} from '../../lib/api';
import { ICON_SIZE } from '../../lib/icon-size';

export const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Remaining seconds on a structured rate-limit cooldown; 0 once expired. */
export function cooldownSecondsLeft(until: number | null | undefined, now = Date.now()): number {
  if (until == null || until <= now) return 0;
  return Math.ceil((until - now) / 1000);
}

/** The HuggingFace route a rate-limit cooldown belongs to: egress + mirror. */
export function hfRateLimitScopeKey(egress: string, endpoint: string): string {
  return `${egress}|${endpoint}`;
}

/** Whether a stored cooldown belongs to the route currently in effect.
 *  A cooldown recorded while settings were still unknown has no scope string;
 *  it matches the initial resolution but stops matching once that request's
 *  settings epoch changes (a mirror/egress switch). */
export function rateLimitMatches(
  scope: string | null | undefined,
  epoch: number | undefined,
  currentScope: string | null,
  currentEpoch: number,
): boolean {
  if (scope != null) return currentScope == null || scope === currentScope;
  if (epoch != null) return epoch === currentEpoch;
  return true;
}

/** Re-render on a short cadence while a cooldown is active so the localised
 *  countdown ticks down and the retry control unlocks at expiry. */
export function useCooldownSeconds(until: number | null | undefined): number {
  const [, tick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (until == null || until <= Date.now()) return;
    const timer = setInterval(() => {
      tick();
      if (Date.now() >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  return cooldownSecondsLeft(until);
}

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

/** Current transfer rate, measured from the moving progress samples. Kept
 *  separate from byte totals so a slow crawl still shows whether bytes move. */
export const fmtSpeed = (bytesPerSecond: number): string => {
  const rate = Math.max(0, bytesPerSecond);
  if (rate >= 1_073_741_824) return `${(rate / 1_073_741_824).toFixed(2)} GiB/s`;
  if (rate >= 1_048_576) return `${(rate / 1_048_576).toFixed(1)} MB/s`;
  if (rate >= 1024) return `${(rate / 1024).toFixed(0)} KB/s`;
  return `${Math.round(rate)} B/s`;
};

const COMPACT_COUNT = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
export const fmtCompact = (value: number): string => COMPACT_COUNT.format(value);

/** A repo id's namespace — the hub owner segment, empty for a bare id. The
 *  card byline's fallback when a curated entry names no vendor. */
export const repoOwner = (repo: string): string =>
  repo.includes('/') ? repo.slice(0, repo.indexOf('/')) : '';

/** A repo's last path segment without the GGUF file-format suffix every
 *  quant repo carries: the suffix names the format, not the model. */
export const modelDisplayName = (repo: string): string =>
  repo.slice(repo.lastIndexOf('/') + 1).replace(/-gguf$/i, '');

/** Quick-search chips on the marketplace's search tab: one click fills the
 *  query and runs the search. Family names the Hub's GGUF index answers well. */
export const HF_HOT_KEYWORDS = ['qwen', 'unsloth', 'uncensored'];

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
  if (layout.kind === 'gguf-inplace') return [layout.arch ?? ''];
  if (layout.kind === 'checkpoint') return ['checkpoint', 'safetensors'];
  return layout.roles;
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
 *  - `general`   — GGUF files the engine reads in place: llama.cpp serves them
 *                  directly too;
 *  - `dedicated` — engine-native artefacts (a ready-made pack, a shape pack):
 *                  only the engine that publishes this table runs them.
 * Some tables mix both classes (GGUF families beside their own shape/ready
 * packs); others are entirely one class (every family is GGUF).
 * The console therefore shows this axis only when the active table has two
 * classes to separate — a permanently empty chip is not a filter.
 */
export type CatalogKind = 'general' | 'dedicated';
export const catalogKindOf = (family: LocalEngineCatalogFamily): CatalogKind =>
  family.layout.kind === 'gguf-inplace' ? 'general' : 'dedicated';

/**
 * Whether ONE size ships a picture reader — a pinned `mmproj`, or the family's
 * `vision` role file). This is the badge's only
 * evidence: the family's copy may say "reads pictures", but only the artefacts
 * say whether a download can.
 */
export const catalogModelReadsPictures = (model: LocalEngineCatalogModel): boolean =>
  model.mmproj != null || model.files.some((file) => file.role === 'vision');

/** The role vocabulary engine-catalog files declare, in the order a size row
 *  shows them: `pack` / `dense` are the weights, `ple` / `embd` are required
 *  sidecars, `mtp` / `vision` are optional features, `tokenizer` / `template`
 *  are launch inputs. A role this build has no copy for still renders by its
 *  raw name — the row never hides a file the engine's own table declares. */
export const CATALOG_ROLE_ORDER = ['pack', 'dense', 'ple', 'embd', 'mtp', 'vision', 'tokenizer', 'template'] as const;

const CATALOG_ROLE_KEYS: Record<string, string> = {
  pack: 'catalogRolePack',
  dense: 'catalogRoleDense',
  ple: 'catalogPleBadge',
  embd: 'catalogRoleEmbd',
  mtp: 'catalogRoleMtp',
  vision: 'catalogRoleVision',
  tokenizer: 'catalogRoleTokenizer',
  template: 'catalogRoleTemplate',
};

export interface CatalogRoleGroup {
  role: string;
  /** i18n key under `localModels`; undefined for a role with no copy yet. */
  key?: string;
  files: LocalEngineCatalogFile[];
}

/** One catalog size's files grouped by the role they play — the PLE table,
 *  the token embedding, the pack files, a draft sidecar — known roles first
 *  in the declared order, unknown roles after (alphabetical). */
export const catalogRoleGroups = (model: LocalEngineCatalogModel): CatalogRoleGroup[] => {
  const byRole = new Map<string, LocalEngineCatalogFile[]>();
  for (const file of model.files) {
    if (!file.role) continue;
    const list = byRole.get(file.role);
    if (list) list.push(file);
    else byRole.set(file.role, [file]);
  }
  const rank = (role: string): number => {
    const at = (CATALOG_ROLE_ORDER as readonly string[]).indexOf(role);
    return at === -1 ? CATALOG_ROLE_ORDER.length : at;
  };
  return [...byRole.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([role, files]) => ({ role, key: CATALOG_ROLE_KEYS[role], files }));
};

/** Roles a catalog download may SKIP: a drafter sidecar and a vision pack are
 *  FEATURES (draft speed, pictures), while every other role is a launch
 *  precondition — the pack, the PLE table, the tokenizer — never skippable.
 *  Mirrors the backend's `OPTIONAL_CATALOG_ROLES` (model-store.ts). */
export const OPTIONAL_ATTACHMENT_ROLES: ReadonlySet<string> = new Set(['mtp', 'vision']);

/** Every optional attachment ONE size offers: its projector pin plus its
 *  optional-role files (a drafter sidecar, a vision pack). These are the rows
 *  the picker lists and the bytes a deselect removes. */
export const catalogAttachmentsOf = (model: LocalEngineCatalogModel): LocalEngineCatalogFile[] => [
  ...(model.mmproj ? [model.mmproj] : []),
  ...model.files.filter((file) => file.role != null && OPTIONAL_ATTACHMENT_ROLES.has(file.role)),
];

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

export interface CatalogFamilyGroup {
  key: string;
  family: LocalEngineCatalogFamily;
  rows: CatalogModelRow[];
  repos: string[];
}

/** Group filtered catalog families into ONE card per family (`family.id`), so
 *  different sizes of the same model line (e.g. Qwen2.5 7B/14B/32B) live
 *  together inside one expandable card instead of splitting into duplicate cards. */
export const groupCatalogByFamily = (
  rows: { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[],
): CatalogFamilyGroup[] => {
  const groups: CatalogFamilyGroup[] = [];
  const byId = new Map<string, number>();
  for (const { family, models } of rows) {
    if (models.length === 0) continue;
    let index = byId.get(family.id);
    if (index === undefined) {
      index = groups.length;
      byId.set(family.id, index);
      groups.push({ key: family.id, family, rows: [], repos: [] });
    }
    const group = groups[index];
    for (const model of models) {
      group.rows.push({ family, model });
      if (!group.repos.includes(model.repo)) group.repos.push(model.repo);
    }
  }
  return groups;
};

/** Quant sizes inside one model card are ordered by total download size,
 *  smallest first (ties resolved by id for a stable order). */
export const compareCatalogModelsBySize = (a: LocalEngineCatalogModel, b: LocalEngineCatalogModel): number =>
  a.downloadBytes - b.downloadBytes || a.id.localeCompare(b.id);

/** Parameter scale parsed from a catalog model id (`35B-A3B` → 35, `0.8B` → 0.8). */
export const catalogParamBillions = (id: string): number => {
  const match = id.match(/(\d+(?:\.\d+)?)B/i);
  return match ? Number(match[1]) : 0;
};

/** Model cards lead most-advanced-first: parameter scale descending, newest
 *  release (`createdAt`) descending, then repo id. Family order itself is the
 *  catalog declaration order (newest / most advanced family first). */
export const compareCatalogModelCards = (a: LocalEngineCatalogModel, b: LocalEngineCatalogModel): number =>
  catalogParamBillions(b.id) - catalogParamBillions(a.id)
  || (b.createdAt ?? '').localeCompare(a.createdAt ?? '')
  || a.repo.localeCompare(b.repo);

/** Flatten a family's rows in card display order: models most-advanced-first,
 *  quant sizes ascending inside each repository card. */
export const orderCatalogModels = (models: LocalEngineCatalogModel[]): LocalEngineCatalogModel[] => {
  const byRepo = new Map<string, LocalEngineCatalogModel[]>();
  for (const model of models) {
    const rows = byRepo.get(model.repo);
    if (rows) rows.push(model);
    else byRepo.set(model.repo, [model]);
  }
  return [...byRepo.values()]
    .sort((a, b) => compareCatalogModelCards(a[0], b[0]))
    .flatMap((rows) => rows.sort(compareCatalogModelsBySize));
};

export interface CatalogModelGroup {
  key: string;
  /** The repo this card represents (`repo = huggingface model repo`). */
  repo: string;
  /** First family contributing rows — header/layout metadata. */
  family: LocalEngineCatalogFamily;
  rows: CatalogModelRow[];
  families: LocalEngineCatalogFamily[];
}

/** Group filtered catalog rows into ONE card per MODEL repository (the
 *  HuggingFace layout): a model's quant sizes live inside its own card, never
 *  mixed with sibling parameter sizes or other repos. Cards follow family
 *  order then advanced-first card priority; sizes inside each card stay
 *  ascending by total download size. */
export const groupCatalogByModel = (
  rows: { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[],
): CatalogModelGroup[] => {
  const groups: CatalogModelGroup[] = [];
  const byRepo = new Map<string, CatalogModelGroup>();
  for (const { family, models } of rows) {
    if (models.length === 0) continue;
    for (const model of models) {
      let group = byRepo.get(model.repo);
      if (!group) {
        group = { key: model.repo, repo: model.repo, family, rows: [], families: [] };
        byRepo.set(model.repo, group);
        groups.push(group);
      }
      group.rows.push({ family, model });
      if (!group.families.includes(family)) group.families.push(family);
    }
  }
  for (const group of groups) {
    group.rows.sort((a, b) => compareCatalogModelsBySize(a.model, b.model));
  }
  const familyOrder = new Map<string, number>();
  rows.forEach(({ family }, index) => {
    if (!familyOrder.has(family.id)) familyOrder.set(family.id, index);
  });
  groups.sort((a, b) =>
    (familyOrder.get(a.family.id) ?? 0) - (familyOrder.get(b.family.id) ?? 0)
    || compareCatalogModelCards(a.rows[0].model, b.rows[0].model)
    || a.repo.localeCompare(b.repo));
  return groups;
};

/** The first surviving catalog model card key, for accordion auto-open on a filter. */
export const firstCatalogModelRepo = (
  rows: { family: LocalEngineCatalogFamily; models: LocalEngineCatalogModel[] }[],
): string | null => groupCatalogByModel(rows)[0]?.key ?? null;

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
  const owned = ordered.flatMap((family) => {
    // One model, two formats: a family that ships its own pack ALSO lists the
    // GGUF bytes that pack was built from, so the same model would render as
    // two cards. This tab answers "what does THIS engine install" — keep the
    // native pack rows; the GGUF source stays downloadable from the Hub tab.
    // A family whose only artefacts are GGUF is a general row (and a ready
    // pack converted FOR the engine is finished work, not a source): untouched.
    const nativeModels = family.models.filter((model) =>
      !(catalogAnchor(model)?.path ?? '').toLowerCase().endsWith('.gguf'));
    const available = orderCatalogModels(nativeModels.length > 0 ? nativeModels : family.models);
    // Drop families with no size rows so an empty card never renders. The same
    // pass applies the family axis to the sizes, not just the header, so a
    // filtered catalog never shows a header whose every body row is hidden.
    const models = familyFilter === ''
      ? available
      : available.filter((model) => matchesModelFamily({ repo: model.repo, name: model.id }, familyFilter));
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
 * Curated copy for the marketplace's front page: `pinned` rows always lead the
 * tab, the rest are name/vendor/tag overrides for repos the live Hub-trending
 * list happens to carry. Membership is dynamic; only the copy is curated.
 * Other locales fall back to en (same policy as the yaml comment panel).
 */
export interface CuratedRepo {
  repo: string;
  name: string;
  vendor: string;
  cats: CatKey[];
  /** Pinned picks always lead the tab, even when the Hub trending list does
   *  not carry them. Unpinned rows are copy overrides only: membership comes
   *  from the live list. */
  pinned?: boolean;
  /** Never show, even if the live list carries it. */
  hidden?: boolean;
  desc: { zh: string; en: string };
}

export const CAT_KEY: Record<CatKey, string> = { chat: 'catChat', code: 'catCode', vision: 'catVision', reasoning: 'catReasoning' };

/** The use-case pills every tab carries, in one order: `all`, then the badge
 *  order the rows render. Declared once so the three filter rows can never
 *  drift apart. */
export const CAT_PILLS: ('all' | CatKey)[] = ['all', ...HF_CAT_ORDER];

/** Category tag color — theme-adaptive accents so both color schemes work.
 *  Code gets a dedicated blue: in the light scheme `--accent-emerald` and the
 *  brand teal sit ~12° apart, so Chat/Code were indistinguishable at badge
 *  size; blue also matches the common "editor" reading. */
export const CAT_TAG: Record<CatKey, string> = {
  chat: 'var(--accent-emerald)',
  code: 'var(--accent-blue)',
  vision: 'var(--accent-amber)',
  reasoning: 'var(--accent-violet)',
};

/** Glyph per use case — a scanning aid beside the localized word, never a
 *  replacement: the text stays the badge's content and the icon is hidden
 *  from assistive tech. */
const CAT_ICON: Record<CatKey, LucideIcon> = {
  chat: MessageSquare,
  code: Code,
  vision: Eye,
  reasoning: Lightbulb,
};

/** Category tag — a plain `.badge` outline whose hue comes from `--badge-tone`.
 *  Badges here are outline-only by house rule (see `.badge-*` in index.css):
 *  a tinted block reads as a noise patch on the row surface. Tone and copy
 *  both derive from the key, so a caller cannot pair a label with the wrong
 *  hue. */
export const CatTag: React.FC<{ cat: CatKey }> = ({ cat }) => {
  const { t } = useI18n();
  const Icon = CAT_ICON[cat];
  return (
    <span className="badge badge-tone" style={{ '--badge-tone': CAT_TAG[cat] } as React.CSSProperties}>
      <Icon className="cat-tag-icon" size={ICON_SIZE['xs']} strokeWidth={2.5} aria-hidden />
      {t(`localModels.${CAT_KEY[cat]}`)}
    </span>
  );
};

/** The card header's speed headline: the 4–8 bit band's estimate on this
 *  machine (Hub) or the engine's per-size figures (catalog). Text only — the
 *  per-row dot already carries the tone; a second glyph here would compete
 *  with the use-case tags. */
export const SpeedRangeLabel: React.FC<{ min: number; max: number; hint: string }> = ({ min, max, hint }) => {
  const { t } = useI18n();
  return (
    <span title={hint}>
      {min === max
        ? t('localModels.estSpeed', { n: min })
        : t('localModels.estSpeedRange', { min, max })}
    </span>
  );
};

/** Use-case filter pill: the SAME glyph the card badge wears, so the row above
 *  a result and the tag on it read as one vocabulary. `all` gets the grid —
 *  the full set — and every glyph inherits the chip's state colour, so a
 *  pressed pill tints icon and label together. */
export const CatChip: React.FC<{ cat: 'all' | CatKey; pressed: boolean; onToggle: () => void }> = ({ cat, pressed, onToggle }) => {
  const { t } = useI18n();
  const Icon = cat === 'all' ? LayoutGrid : CAT_ICON[cat];
  return (
    <Chip
      size="toolbar"
      pressed={pressed}
      onToggle={onToggle}
      label={(
        <>
          <Icon className="cat-chip-icon" size={ICON_SIZE['xs']} strokeWidth={2.5} aria-hidden />
          {cat === 'all' ? t('localModels.catAll') : t(`localModels.${CAT_KEY[cat]}`)}
        </>
      )}
    />
  );
};

/** Glyph per compatibility class: a plain weights file vs the engine's own
 *  pack. `all` reuses the grid, so "everything" reads the same on both filter
 *  rows. */
const CAT_KIND_ICON: Record<CatalogKind, LucideIcon> = {
  general: File,
  dedicated: Package,
};

/** The compatibility-axis counterpart of `CatChip`. The label stays with the
 *  caller because the filter spells the class out (`General (GGUF)`). */
export const CatKindChip: React.FC<{
  kind: 'all' | CatalogKind;
  label: string;
  pressed: boolean;
  onToggle: () => void;
  title?: string;
}> = ({ kind, label, pressed, onToggle, title }) => {
  const Icon = kind === 'all' ? LayoutGrid : CAT_KIND_ICON[kind];
  return (
    <Chip
      size="toolbar"
      pressed={pressed}
      onToggle={onToggle}
      title={title}
      label={(
        <>
          <Icon className="cat-chip-icon" size={ICON_SIZE['xs']} strokeWidth={2.5} aria-hidden />
          {label}
        </>
      )}
    />
  );
};

export const CURATED: CuratedRepo[] = [
  // Static seed AND editorial priority: newer / more advanced generation
  // first, lightweight or older models after (the same advanced-first axis
  // ADR-0058 fixes for the catalog tab). `.filter(pinned)` is the pinned
  // prefix, and the fallback list is this declaration order verbatim.
  { repo: 'unsloth/GLM-4.6-GGUF', name: 'GLM-4.6', vendor: '智谱', cats: ['chat', 'code'], pinned: true, desc: { zh: '智谱旗舰，编程和智能体任务强', en: 'Zhipu flagship; strong at coding and agent tasks' } },
  { repo: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', name: 'Qwen3 Coder 30B', vendor: 'Qwen', cats: ['code'], pinned: true, desc: { zh: '编程特化 MoE，聚合 30B 激活 3B，编码利器', en: 'Code-tuned MoE: 30B total, 3B active per token' } },
  { repo: 'unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF', name: 'Qwen3.5 30B-A3B', vendor: 'Qwen', cats: ['chat', 'reasoning'], desc: { zh: 'MoE 模型，每次只激活 3B，速度非常快', en: 'MoE with only 3B active per token — very fast' } },
  { repo: 'unsloth/Qwen3-8B-GGUF', name: 'Qwen3 8B', vendor: 'Qwen', cats: ['chat'], pinned: true, desc: { zh: '8B 全能款，12G 显存的甜点', en: 'Capable 8B all-rounder; sweet spot at 12 GB' } },
  { repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', name: 'Qwen3 4B', vendor: 'Qwen', cats: ['chat'], desc: { zh: '中等大小，8G 显存即可流畅对话的甜点款', en: 'Mid-size sweet spot; smooth chat on 8 GB VRAM' } },
  { repo: 'unsloth/gpt-oss-20b-GGUF', name: 'gpt-oss 20B', vendor: 'OpenAI', cats: ['reasoning'], pinned: true, desc: { zh: 'OpenAI 开源 MoE，16G 显存就能流畅跑', en: 'OpenAI open MoE; runs smoothly on 16 GB VRAM' } },
  { repo: 'prism-ml/Ternary-Bonsai-8B-gguf', name: 'Ternary Bonsai 8B', vendor: 'Prism ML', cats: ['chat'], pinned: true, desc: { zh: 'llm.asm 引擎直接能跑的三元模型：1.58-bit Qwen3-8B，文件只有 2.2 GB', en: 'The ternary model the llm.asm engine runs: 1.58-bit Qwen3-8B in a 2.2 GB file' } },
  { repo: 'unsloth/gemma-3-4b-it-GGUF', name: 'Gemma 3 4B', vendor: 'Google', cats: ['chat', 'vision'], pinned: true, desc: { zh: '为笔记本和小显存设计，纯 CPU 也能跑，能看图', en: 'Laptop-friendly; runs on pure CPU and reads images' } },
  { repo: 'unsloth/SmolLM3-3B-GGUF', name: 'SmolLM3 3B', vendor: 'HuggingFace', cats: ['chat'], desc: { zh: '小巧全能，低配电脑友好', en: 'Tiny all-rounder; friendly to low-end machines' } },
  { repo: 'unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF', name: 'DeepSeek-R1 7B', vendor: 'DeepSeek', cats: ['reasoning'], desc: { zh: '推理蒸馏模型，数学与逻辑链强', en: 'Reasoning distill; strong math and chain-of-thought' } },
  { repo: 'unsloth/Qwen2.5-VL-7B-Instruct-GGUF', name: 'Qwen2.5 VL 7B', vendor: 'Qwen', cats: ['vision'], pinned: true, desc: { zh: '视觉理解，看图识文档', en: 'Vision-language; reads images and documents' } },
  { repo: 'unsloth/Llama-3.2-3B-Instruct-GGUF', name: 'Llama 3.2 3B', vendor: 'Meta', cats: ['chat'], desc: { zh: '入门首选，低配电脑也能流畅对话', en: 'Easy entry point; smooth even on modest hardware' } },
];

/** Repo ids the Recommended tab always leads with. The hook reads their exact
 *  Hub metadata so a pinned card is not the one card without figures. */
export const PINNED_REPOS: string[] = CURATED
  .filter((row) => row.pinned === true && !row.hidden)
  .map((row) => row.repo);

/** One rendered recommended card: a live Hub row, a pinned curated row, or a
 *  curated override merged onto a live row. */
export interface RecommendedItem {
  repo: string;
  name: string;
  vendor: string;
  cats: CatKey[];
  desc?: { zh: string; en: string };
  pinned?: boolean;
  downloads?: number;
  likes?: number;
  /** Hub trending score (higher = hotter) when the snapshot carried it. */
  trendingScore?: number;
  gated?: boolean;
}

/** Heat comparator for the Recommended tab: higher trendingScore first, then
 *  downloads, then likes, then repo id. Rows from an older snapshot with no
 *  score return 0 so the caller keeps the snapshot's stored (trending) order. */
export const compareRecommendedHeat = (a: RecommendedItem, b: RecommendedItem): number => {
  if (a.trendingScore == null && b.trendingScore == null) return 0;
  const scoreA = a.trendingScore ?? Number.NEGATIVE_INFINITY;
  const scoreB = b.trendingScore ?? Number.NEGATIVE_INFINITY;
  if (scoreA !== scoreB) return scoreB - scoreA;
  const downloadsA = a.downloads ?? 0;
  const downloadsB = b.downloads ?? 0;
  if (downloadsA !== downloadsB) return downloadsB - downloadsA;
  const likesA = a.likes ?? 0;
  const likesB = b.likes ?? 0;
  if (likesA !== likesB) return likesB - likesA;
  return a.repo.localeCompare(b.repo);
};

/** Merge the Hub snapshot, exact figures for the pinned picks, and the curated
 *  copy. With no live answer, the curated list is the offline seed (pinned
 *  rows still borrow their exact figures when that read succeeded). With one,
 *  only pinned curated rows are force-added; every other card comes from the
 *  snapshot. */
export const mergeRecommended = (
  live: LocalHfRecommendedItem[] | undefined,
  stats?: Record<string, LocalHfModelSummary>,
): RecommendedItem[] => {
  const overrides = new Map(CURATED.filter((row) => !row.hidden).map((row) => [row.repo, row]));
  /** Exact Hub figures for one repo, when the summary read answered. */
  const figures = (repo: string): { downloads: number; likes: number; gated?: boolean } | null => {
    const stat = stats?.[repo];
    if (!stat) return null;
    return { downloads: stat.downloads, likes: stat.likes, ...(stat.gated ? { gated: true } : {}) };
  };
  if (!live || live.length === 0) {
    return CURATED.filter((row) => !row.hidden).map((row) => ({
      ...row,
      pinned: row.pinned === true,
      ...(figures(row.repo) ?? {}),
    }));
  }
  const liveByRepo = new Map(live.map((row) => [row.repo, row]));
  const pinned: RecommendedItem[] = CURATED
    .filter((row) => row.pinned === true && !row.hidden)
    .map((row) => {
      const current = liveByRepo.get(row.repo);
      liveByRepo.delete(row.repo);
      const stat = current ?? stats?.[row.repo];
      return {
        ...row,
        pinned: true,
        ...(stat ? { downloads: stat.downloads, likes: stat.likes, ...(stat.gated ? { gated: true } : {}) } : {}),
      };
    });
  const dynamic: RecommendedItem[] = [...liveByRepo.values()].map((row) => {
    const curated = overrides.get(row.repo);
    return {
      repo: row.repo,
      name: curated?.name ?? row.name,
      vendor: curated?.vendor ?? row.vendor,
      cats: curated?.cats ?? row.cats,
      ...(curated?.desc ? { desc: curated.desc } : {}),
      downloads: row.downloads,
      likes: row.likes,
      ...(row.trendingScore != null ? { trendingScore: row.trendingScore } : {}),
      ...(row.gated ? { gated: true } : {}),
    };
  });
  // Recommended-tab order: editorial picks first (declaration order), then
  // live Hub rows by heat descending. The live snapshot is already in
  // trending order, so a comparator returning 0 leaves that order intact.
  return [...pinned, ...dynamic.sort(compareRecommendedHeat)];
};

/** Tiers that ARE a positive compatibility claim — the engine filter keeps
 *  exactly these rows; `unsupported` and unknown are dropped. */
export const POSITIVE_COMPAT_TIERS: Readonly<Partial<Record<LocalHfEngineCompatTier, true>>> = {
  native: true,
  inplace: true,
  verified: true,
  possible: true,
};

/** Default-quant preference — Q4_K_M first (the community default), then
 *  4-bit variants, then the fidelity ladder. */
export const QUANT_PREF = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_XL', 'IQ4_XS', 'Q4_0', 'Q5_K_M', 'Q6_K', 'Q8_0'];

export const pickDefaultFile = (files: LocalHfFileEntry[]): string => {
  // The Hub payload collapses a size's shards into ONE entry (`shardCount`),
  // so every entry is a whole size and the quant preference decides directly.
  for (const quant of QUANT_PREF) {
    // Hub repos prefix the SAME quant (`UD-Q4_K_M`, `UD-IQ4_XS`) — the suffix
    // is the community default, the vendor prefix is not a different quant.
    const hit = files.find((f) => (f.quant ?? '').toUpperCase().endsWith(quant));
    if (hit) return hit.path;
  }
  const sorted = [...files].sort((a, b) => a.size - b.size);
  return sorted[Math.floor(sorted.length / 2)]?.path ?? files[0]?.path ?? '';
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

/**
 * Bit width a quant tag names (`UD-Q4_K_XL` → 4, `IQ2_M` → 2, `BF16` → 16).
 * The marketplace's leading scan axis: the ladder every download page groups
 * by. Null when the tag names no width (an unknown vendor tag).
 */
export const quantBits = (quant: string | undefined): number | null => {
  if (!quant) return null;
  const tag = quant.toUpperCase();
  const float = /(?:^|[-_])B?F(16|32)(?:$|[-_])/.exec(tag);
  if (float) return Number(float[1]);
  const fixed = /(?:^|[-_])(?:IQ|TQ|Q)(\d+)(?:$|[-_])/.exec(tag);
  return fixed ? Number(fixed[1]) : null;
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

/** "Fits my machine" pill — Chip with a disabled posture (`.chip` has no disabled
 *  state; without a VRAM reading the filter cannot be evaluated, so it renders
 *  inert and the tooltip explains why). */
/** Hardware-fit bucket for one download size. With a discrete VRAM reading
 *  (NVIDIA today) `gpu` / `split` are the fits and a file beyond system RAM is
 *  `toobig`; WITHOUT a VRAM reading (AMD/Intel/macOS/CPU-only, where the probe
 *  reports RAM only) a file that fits system RAM is `ram` — still runnable, so
 *  "fits my machine" must not be an inert button there. Null = no hardware
 *  budget at all (probe pending or failed). */
export type FitBucket = 'gpu' | 'split' | 'ram' | 'toobig';

export const fitBucket = (
  bytes: number,
  vramBudget: number | null,
  ramBudget: number | null,
): FitBucket | null => {
  if (vramBudget != null) {
    if (bytes <= vramBudget) return 'gpu';
    if (bytes <= vramBudget * 2.4) return 'split';
    return ramBudget != null && bytes > ramBudget ? 'toobig' : 'ram';
  }
  if (ramBudget == null) return null;
  return bytes <= ramBudget ? 'ram' : 'toobig';
};

/** Whether a fit bucket counts as "fits my machine" for the fit-only switch.
 *  With VRAM the switch hides RAM-only placements; on a RAM-only machine the
 *  `ram` bucket IS the runnable placement. */
export const fitBucketFits = (fit: FitBucket | null, vramBudget: number | null): boolean => {
  if (fit == null) return true; // no probe: the filter is a no-op
  if (vramBudget == null) return fit === 'ram';
  return fit === 'gpu' || fit === 'split';
};

export const FitChip: React.FC<{ pressed: boolean; disabled: boolean; onToggle: () => void; label: string; title?: string }> = ({ pressed, disabled, onToggle, label, title }) =>
  disabled ? (
    <span className="chip chip--toolbar" style={{ opacity: 0.5, cursor: 'not-allowed' }} title={title}>
      {label}
    </span>
  ) : (
    <Chip size="toolbar" label={label} pressed={pressed} onToggle={onToggle} title={title} />
  );

/**
 * The machine probe, the engine that ships a catalog and that catalog's table,
 * remembered at module scope. The probe shells out to vendor CLIs (seconds)
 * and the catalog is a gateway memory read. Held here, a route switch back
 * paints the tab bar and the table on the first frame; the mount still
 * revalidates in the background, so a reinstalled engine lands without a reload.
 */
/** ONE catalog engine's own table read, remembered per engine id. */
export interface CatalogMemoryTable {
  /** An engine's table has not landed yet (the operator left the page
   *  mid-read). Remembered so the revisit shows the spinner, not the
   *  "this engine ships no catalog" answer it has not earned. */
  pending: boolean;
  catalog: LocalEngineCatalog | null;
  /** Provenance/freshness of the remembered table (ADR-0056): a remount
   *  restores the same seed/snapshot wording the first visit showed. */
  meta: LocalEngineCatalogMeta | null;
  gates: LocalCatalogGates;
  error: string | null;
}
export interface MarketEngineSummary {
  id: string;
  name: string;
  logo?: string;
}

export interface RepoFilesMemoryEntry {
  loading: boolean;
  error?: string;
  /** Epoch ms until a structured rate-limit cooldown expires. */
  rateLimitedUntil?: number;
  /** Route key (`egress|endpoint`) + settings epoch the cooldown belongs to. */
  rateLimitScope?: string | null;
  rateLimitEpoch?: number;
  files?: LocalHfFileEntry[];
  companions?: LocalHfCompanionEntry[];
  engineCompat?: LocalHfModelFilesResponse['engineCompat'];
}

export interface CatalogMemory {
  detect: LocalDetectResponse | null;
  /** EVERY engine the registry reports `catalog: true` for — the market
   *  renders one tab per entry, not a single official table. */
  engines: MarketEngineSummary[];
  /** EVERY loaded engine that declares Hub-compat vocabulary — the search
   *  tab's engine filter, remembered so the control paints with the tab bar. */
  compatEngines: MarketEngineSummary[];
  /** `/engines` answered at least once: "no catalog engine" is a FACT then,
   *  not "not asked yet" — the remembered-tab reset depends on the difference. */
  answered: boolean;
  tables: Record<string, CatalogMemoryTable>;
}
export let catalogMemory: CatalogMemory | null = null;
const EMPTY_CATALOG_MEMORY: CatalogMemory = {
  detect: null,
  engines: [],
  compatEngines: [],
  answered: false,
  tables: {},
};
export const rememberCatalog = (patch: Partial<Omit<CatalogMemory, 'tables'>>): void => {
  catalogMemory = { ...EMPTY_CATALOG_MEMORY, ...catalogMemory, ...patch };
};
/** Repo trees are large; keep the most recently touched ones and stop the
 *  display state from growing throughout a market visit. */
export const REPO_FILES_MEMORY_MAX_ENTRIES = 80;
export function rememberRepoFilesIn<T>(map: Record<string, T>, repo: string, entry: T): Record<string, T> {
  const next: Record<string, T> = { ...map };
  delete next[repo];
  next[repo] = entry;
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - REPO_FILES_MEMORY_MAX_ENTRIES; i += 1) {
    delete next[keys[i]!];
  }
  return next;
}
export const rememberTable = (engineId: string, patch: Partial<CatalogMemoryTable>): void => {
  const base: CatalogMemory = catalogMemory ?? { ...EMPTY_CATALOG_MEMORY, answered: true };
  catalogMemory = {
    ...base,
    tables: { ...base.tables, [engineId]: { ...(base.tables[engineId] ?? { pending: false, catalog: null, meta: null, gates: {}, error: null }), ...patch } },
  };
};

export const HF_SEARCH_MEMORY_MAX_ENTRIES = 20;
export const HF_SEARCH_CLIENT_FRESH_MS = 30_000;

export interface HfSearchMemoryEntry {
  response: LocalHfSearchResponse;
  fetchedAt: number;
}

export interface HfBrowseMemory {
  lastQuery: string;
  lastResult: LocalHfSearchResponse | null;
  searches: Record<string, HfSearchMemoryEntry>;
  repoFiles: Record<string, RepoFilesMemoryEntry>;
  egressAtRead: LocalEgress | null;
  mirrorAtRead: string | null;
}

export let hfBrowseMemory: HfBrowseMemory | null = null;

const EMPTY_HF_BROWSE_MEMORY: HfBrowseMemory = {
  lastQuery: '',
  lastResult: null,
  searches: {},
  repoFiles: {},
  egressAtRead: null,
  mirrorAtRead: null,
};

export function normalizeHfSearchKey(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function rememberHfSearchIn<T>(map: Record<string, T>, query: string, entry: T): Record<string, T> {
  const key = normalizeHfSearchKey(query);
  const next: Record<string, T> = { ...map };
  delete next[key];
  next[key] = entry;
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - HF_SEARCH_MEMORY_MAX_ENTRIES; i += 1) {
    delete next[keys[i]!];
  }
  return next;
}

export function isRepoFilesSettled(entry: RepoFilesMemoryEntry | undefined): boolean {
  return entry != null && !entry.loading && entry.files != null && !entry.error;
}

export function sanitizeRememberedRepoFiles(
  map: Record<string, RepoFilesMemoryEntry>,
): Record<string, RepoFilesMemoryEntry> {
  const out: Record<string, RepoFilesMemoryEntry> = {};
  for (const [repo, entry] of Object.entries(map)) {
    if (!entry.files) continue;
    out[repo] = entry.loading ? { ...entry, loading: false } : entry;
  }
  return out;
}

export const rememberHfBrowse = (patch: Partial<HfBrowseMemory>): void => {
  hfBrowseMemory = { ...EMPTY_HF_BROWSE_MEMORY, ...hfBrowseMemory, ...patch };
};

export const resetHfBrowseMemory = (): void => {
  hfBrowseMemory = null;
};

/**
 * Last registry answer this browser saw — the catalog engines the market
 * renders tabs for. A RELOAD wipes the module-scope memory above, and waiting
 * for `/engines` to answer before painting the engine tab (and starting its
 * table read) is exactly the delay the operator sees when landing on
 * `/model-market/catalog/`. A display cache only: every successful registry
 * answer replaces it (including an empty list), and a failed read never
 * touches it. Client-local, like the search history.
 */
const CATALOG_ENGINES_KEY = 'ocr.modelMarket.catalogEngines.v1';

export function readPersistedCatalogEngines(): MarketEngineSummary[] {
  try {
    const raw = localStorage.getItem(CATALOG_ENGINES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const out: MarketEngineSummary[] = [];
    for (const row of parsed) {
      const id = typeof (row as { id?: unknown } | null)?.id === 'string' ? (row as { id: string }).id : '';
      const name = typeof (row as { name?: unknown } | null)?.name === 'string' ? (row as { name: string }).name : '';
      const logo = typeof (row as { logo?: unknown } | null)?.logo === 'string' && (row as { logo: string }).logo.trim()
        ? (row as { logo: string }).logo
        : undefined;
      if (id && name && !out.some((engine) => engine.id === id)) {
        out.push({ id, name, ...(logo ? { logo } : {}) });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function persistCatalogEngines(engines: MarketEngineSummary[]): void {
  try {
    if (engines.length === 0) localStorage.removeItem(CATALOG_ENGINES_KEY);
    else localStorage.setItem(CATALOG_ENGINES_KEY, JSON.stringify(engines.map(({ id, name, logo }) => ({ id, name, ...(logo ? { logo } : {}) }))));
  } catch {
    // Best-effort: storage may be full or disabled.
  }
}
