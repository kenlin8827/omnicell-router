import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { RefreshCw, Search, Brain, Wrench, Eye, EyeOff, AudioLines, Video, Thermometer, Pencil, Zap, Loader2, Lock, LockOpen, Copy, PowerOff, LayoutGrid, List, X } from 'lucide-react';
import { opencodeApi, type OpenCodeModelView } from '../lib/api';
import { useModelTest, type ModelTestOutcome } from '../lib/useModelTest';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { ModelEditDialog } from '../components/ModelEditDialog';
import { Combobox } from '../components/Combobox';
import { Pagination } from '../components/Pagination';
import { ScrollTable } from '../components/ScrollTable';
import { SegGroup } from '../components/SegGroup';
import { Chip } from '../components/Chip';
import { EgressIcon } from '../components/EgressIcon';
import { ModelFamilyLogo } from '../components/ModelFamilyLogo';
import { fmtLatency } from '../lib/format';
import { copyToClipboard } from '../lib/clipboard';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
import { DEFAULT_PRICE_LABELS, PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN, priceLabelColor, priceLabelName, type PriceLabel } from '../lib/defaults';
type SortKey = 'default' | 'priceAsc' | 'priceDesc' | 'contextDesc' | 'name';

const PAGE_SIZE = 50;
const PAGE_SIZES = [10, 20, 50, 100, 200];

/** Last picked presentation for this page; table stays the default for an
 *  install that never chose one (the dense comparison is the primary job). */
const VIEW_STORAGE_KEY = 'models.view.v1';
type ModelsView = 'table' | 'card';

/** Mark sizes, one per density. The SHAPE is shared (`logoPlateStyle`'s fixed
 *  corner ratio), the size follows the row: a single 32px value grew every
 *  table row from 57px to 76px because the plate outgrew the two text lines it
 *  sits beside, and a single 20px value read as a bullet in the card. The card
 *  has room for a brand tile; the table keeps its dense scan. */
const CARD_MARK_SIZE = 32;
const TABLE_MARK_SIZE = 24;

/** Sideways floor for the table body: below it the auto layout would dump all
 *  shrinkage on the model column and break its `providerId/modelId` line one
 *  character per line, so the body scrolls sideways instead. Measured against
 *  the table's own host width, not the viewport — the sidebar changes the
 *  content width without changing the viewport. */
const TABLE_MIN_WIDTH = 680;

/** Bare icon button shared by every row/card action, so the card view cannot
 *  drift from the table's metrics. */
const iconBtn: React.CSSProperties = {
  color: 'var(--text-dim)',
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  padding: 0,
  display: 'inline-flex',
  flexShrink: 0,
};

/** Provenance badge per catalog source id. An id that is not listed is an OPERATOR row,
 *  which renders through the `models.srcBuiltin` fallback: no retired baseline spelling
 *  belongs here, because `applyRemote` lifts old payloads to the live id (the pre-rename
 *  tag is not a value any consumer can observe). */
const SOURCE_BADGE: Record<string, { color: string; labelKey: string }> = {
  'models-dev': { color: 'var(--hue-blue)', labelKey: 'models.srcModelsDev' },
  openrouter: { color: 'var(--hue-violet)', labelKey: 'models.srcOpenrouter' },
  config: { color: 'var(--accent-amber)', labelKey: 'models.srcConfig' },
  mapped: { color: '#c084fc', labelKey: 'models.srcMapped' },
  'openai-compatible': { color: 'var(--text-dim)', labelKey: 'models.srcOpenaiCompatible' },
  service: { color: 'var(--text-dim)', labelKey: 'models.srcService' },
};

const fmtContext = (n?: number): string => {
  if (!n || n <= 0) return '—';
  if (n >= 1_000_000) return `${Number.isInteger(n / 1_000_000) ? n / 1_000_000 : (n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
};

const fmtPrice = (v?: number): string =>
  typeof v === 'number' && v >= 0 ? `$${v.toFixed(2)}` : '—';

/** An operator-typed numeric bound: `128k` → 128000, `2m` → 2000000, `0.5` → 0.5.
 *  Thousands separators are accepted. Anything else returns `null` rather than
 *  `0` — an unparsable bound that read as zero would silently mean "free only". */
const parseBound = (raw: string): number | null => {
  const s = raw.trim().toLowerCase().replace(/,/g, '');
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?)([km]?)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'k' ? 1_000 : m[2] === 'm' ? 1_000_000 : 1);
};

/** Price and context-window bounds live in ONE state object: the URL writer,
 *  `activeFilters` and `clearFilters` each touch every field, and four parallel
 *  setters is where a reset starts forgetting one. */
type RangeKey = 'priceMin' | 'priceMax' | 'ctxMin' | 'ctxMax';
const EMPTY_RANGES: Record<RangeKey, string> = { priceMin: '', priceMax: '', ctxMin: '', ctxMax: '' };
const rangesFromParams = (sp: URLSearchParams): Record<RangeKey, string> => ({
  priceMin: sp.get('priceMin') || '',
  priceMax: sp.get('priceMax') || '',
  ctxMin: sp.get('ctxMin') || '',
  ctxMax: sp.get('ctxMax') || '',
});

/** Input modality read as a THREE-state fact: an absent or empty list states
 *  nothing, a non-empty one that lacks the value is a real "no". */
const modalityIn = (m: OpenCodeModelView, want: string): boolean | undefined => {
  const input = m.modalities?.input;
  if (!input?.length) return undefined;
  return input.includes(want);
};

/**
 * The capability axes this page both BADGES and FILTERS, in badge order. One
 * table for the two jobs, so a chip can never offer a fact the row does not
 * show, and vision stays the merged test (`attachment` and an `image` modality
 * are one fact carried two ways — AGENTS.md, model-service plugins).
 *
 * Tri-state on purpose: `undefined` means "not stated", never "no". Catalog
 * refresh backfills these flags only when the same bare model id appears under
 * another provider (repository step 3d), and the model editors deliberately
 * avoid pinning an explicit `false` for a flag nobody touched. So a chip matches
 * `=== true` ONLY, and the row carries a separate include-undeclared switch
 * instead of silently emptying the list on thin catalog data.
 */
type CapAxis = {
  id: 'reasoning' | 'tool_call' | 'vision' | 'audio' | 'video' | 'temperature';
  labelKey: string;
  color: string;
  icon: React.ReactNode;
  test: (m: OpenCodeModelView) => boolean | undefined;
};

const CAP_AXES: CapAxis[] = [
  { id: 'reasoning', labelKey: 'models.badgeReasoning', color: 'var(--hue-violet)', icon: <Brain size={ICON_SIZE['2xs']} />, test: (m) => m.reasoning },
  { id: 'tool_call', labelKey: 'models.badgeToolCall', color: 'var(--accent)', icon: <Wrench size={ICON_SIZE['2xs']} />, test: (m) => m.tool_call },
  {
    id: 'vision',
    labelKey: 'models.badgeVision',
    color: 'var(--hue-emerald)',
    icon: <Eye size={ICON_SIZE['2xs']} />,
    test: (m) => {
      const image = modalityIn(m, 'image');
      if (m.attachment === true || image === true) return true;
      if (m.attachment === false || image === false) return false;
      return undefined;
    },
  },
  { id: 'audio', labelKey: 'models.badgeAudio', color: 'var(--hue-pink)', icon: <AudioLines size={ICON_SIZE['2xs']} />, test: (m) => modalityIn(m, 'audio') },
  { id: 'video', labelKey: 'models.badgeVideo', color: 'var(--hue-blue)', icon: <Video size={ICON_SIZE['2xs']} />, test: (m) => modalityIn(m, 'video') },
  { id: 'temperature', labelKey: 'models.badgeTemperature', color: 'var(--hue-orange)', icon: <Thermometer size={ICON_SIZE['2xs']} />, test: (m) => m.temperature },
];

// Outline badges: transparent fill, border derived from the text hue.
// whiteSpace: nowrap — a pill never breaks mid-text (CJK allows a break
// between any two characters); squeezed badges wrap as whole units instead.
const badgeStyle = (color: string): React.CSSProperties => ({
  background: 'transparent',
  color,
  fontSize: 'var(--text-2xs)',
  fontWeight: 'var(--font-semibold)',
  padding: '2px 8px',
  borderRadius: '99px',
  border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  whiteSpace: 'nowrap',
});

/** Header-cell metrics handed to ScrollTable — the head row itself lives outside the scroll body. */
const thStyle: React.CSSProperties = {
  padding: '10px 14px',
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-medium)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-wide)',
  // Wrap rather than keep the label on one line: the head tracks are the
  // body's measured widths, and a nowrap label wider than its track is the
  // clipping that rendered as "…" on narrow columns.
  whiteSpace: 'normal',
  overflowWrap: 'break-word',
};

const tdStyle: React.CSSProperties = {
  padding: '9px 14px',
  borderBottom: '1px solid var(--divider)',
  // Center against the two-line model cell (display name + providerId/modelId).
  verticalAlign: 'middle',
};

export const ModelsPage: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [models, setModels] = useState<OpenCodeModelView[]>([]);
  const [priceLabels, setPriceLabels] = useState<PriceLabel[]>(() => DEFAULT_PRICE_LABELS.map((l) => ({ ...l })));
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [editTarget, setEditTarget] = useState<{ providerId: string; modelId: string } | null>(null);
  const { testingIds, testResults, testOne, isBusy } = useModelTest();
  const toast = useToast();
  // catalog.lockedModels — locally anchored ids whose maintained values remote
  // sources must never overwrite (explicit zeros included).
  const [lockedIds, setLockedIds] = useState<Set<string>>(new Set());

  const [query, setQuery] = useState('');
  const [provider, setProvider] = useState(searchParams.get('provider') || '');
  // Flag filters (same chips as the OCR catalog viewer); compose with each
  // other and with the search / provider filters.
  const [onlyLocked, setOnlyLocked] = useState(false);
  const [onlyHidden, setOnlyHidden] = useState(false);
  /** Required capabilities (AND, strict `=== true`), and the escape hatch for
   *  rows whose flags the catalog never stated. Both live in the URL so a
   *  filtered comparison survives a refresh and can be pasted as a link. */
  const [caps, setCaps] = useState<string[]>(() => (searchParams.get('caps') || '').split(',').filter(Boolean));
  const [includeUndeclared, setIncludeUndeclared] = useState(searchParams.get('capsUnknown') === '1');
  /** Model-type filter (ADR-0035 §3d). `''` = all; a value keeps rows whose
   *  `type` matches. `chat` also matches a row with no `type` (the documented
   *  default), so the common case is reachable without a second toggle. */
  const [typeFilter, setTypeFilter] = useState(searchParams.get('type') || '');
  /** Price-label filter: one label at a time (a model carries exactly one), in
   *  the URL like every other axis. */
  const [labelFilter, setLabelFilter] = useState(searchParams.get('priceLabel') || '');
  /** Inclusive numeric bounds, kept as text so `128k` is legal input. Empty =
   *  unbounded. In the URL like every other axis, so a comparison link carries
   *  the window it was taken under. */
  const [ranges, setRanges] = useState<Record<RangeKey, string>>(() => rangesFromParams(searchParams));
  const [sort, setSort] = useState<SortKey>('default');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [view, setView] = useState<ModelsView>(() => {
    try {
      return localStorage.getItem(VIEW_STORAGE_KEY) === 'card' ? 'card' : 'table';
    } catch {
      return 'table';
    }
  });
  const changeView = (next: ModelsView) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      /* storage disabled — the pick lasts for this session only */
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const [res, lockRes] = await Promise.all([
        opencodeApi.listModels({ maintained: true }),
        opencodeApi.lockedCatalogModels().catch(() => null),
      ]);
      setModels(res.models);
      if (res.priceLabels) setPriceLabels(res.priceLabels);
      if (lockRes) setLockedIds(new Set(lockRes.lockedModels));
      setError('');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Lock key: fully-qualified `providerId||modelId` — same-named models on
   *  different providers lock independently. */
  const rowLockKey = (m: OpenCodeModelView): string => `${m.providerId}||${m.id}`;
  const toggleLock = async (m: OpenCodeModelView) => {
    const key = rowLockKey(m);
    const locked = !lockedIds.has(key);
    try {
      const res = await opencodeApi.toggleCatalogModelLock(key, locked);
      setLockedIds(new Set(res.lockedModels));
      toast.success(locked ? t('models.lockedToast', { id: key }) : t('models.unlockedToast', { id: key }));
      await load(); // aggregation changed — refresh the rendered prices
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    }
  };

  /** Hide / show a model on the CLIENT-facing surfaces.
   *
   *  Writes the OVERRIDE layer (overrides.json) — the model keeps its defs
   *  entry and stays visible here and in the catalog viewer; boot-direct just
   *  leaves it out of the routing pool, so `/v1/models` omits it and no client
   *  request can reach it. The pool is boot-scoped, hence the restart note. */
  const toggleHidden = async (m: OpenCodeModelView) => {
    const hidden = m.disabled !== true;
    try {
      await opencodeApi.putCatalogOverride(m.providerId, m.id, { disabled: hidden });
      await load();
      toast.info(t(hidden ? 'models.hiddenToast' : 'models.shownToast', { id: `${m.providerId}/${m.id}` }));
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    }
  };

  const providerOptions = useMemo(() => {
    const map = new Map<string, { id: string; name?: string; connected: boolean; count: number }>();
    for (const m of models) {
      const e = map.get(m.providerId);
      if (e) e.count += 1;
      else map.set(m.providerId, { id: m.providerId, name: m.providerName, connected: m.connected, count: 1 });
    }
    return Array.from(map.values()).sort(
      (a, b) => Number(b.connected) - Number(a.connected) || (a.name || a.id).localeCompare(b.name || b.id)
    );
  }, [models]);

  /** Parsed once per render: the memo filters on the numbers, `activeFilters`
   *  counts them, and a filled field that does not parse is marked invalid —
   *  a bound the operator believes is applied but is not is worse than an error. */
  const boundOf = (k: RangeKey): number | null => parseBound(ranges[k]);
  const priceLo = boundOf('priceMin');
  const priceHi = boundOf('priceMax');
  const ctxLo = boundOf('ctxMin');
  const ctxHi = boundOf('ctxMax');
  const invalidBound = (k: RangeKey): boolean => ranges[k].trim() !== '' && boundOf(k) === null;

  const { filtered, capUndeclared } = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Everything but the capability axis, kept separate so the undeclared count
    // answers "what would include-undeclared reveal" under the SAME provider /
    // search / kind selection, not "how many rows lack a flag".
    const baseMatch = (m: OpenCodeModelView): boolean => {
      if (provider && m.providerId !== provider) return false;
      // flag filter composes with search/provider
      if (onlyLocked && !lockedIds.has(rowLockKey(m))) return false;
      if (onlyHidden && m.disabled !== true) return false;
      // type filter (ADR-0035 §3d): a row with no `type` IS `chat` (the
      // documented default), so 'chat' must match it too.
      if (typeFilter) {
        const k = m.type ?? 'chat';
        if (k !== typeFilter) return false;
      }
      // The backend's match against the saved label table — the same one the
      // auto tier policy admits on, not a second classification made here.
      if (labelFilter && m.priceLabel !== labelFilter) return false;
      // Numeric bounds are inclusive and require a declared value: a row whose
      // price or window the catalog never stated cannot be shown to satisfy
      // `≤ $2`, so it drops out. The field tooltips state this, unlike the
      // capability axis, which has its own undeclared escape hatch.
      if (priceLo !== null || priceHi !== null) {
        const p = m.cost?.input;
        if (typeof p !== 'number' || p < 0) return false;
        if ((priceLo !== null && p < priceLo) || (priceHi !== null && p > priceHi)) return false;
      }
      if (ctxLo !== null || ctxHi !== null) {
        const c = m.limit?.context;
        if (typeof c !== 'number' || c <= 0) return false;
        if ((ctxLo !== null && c < ctxLo) || (ctxHi !== null && c > ctxHi)) return false;
      }
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        (m.name || '').toLowerCase().includes(q) ||
        m.providerId.toLowerCase().includes(q) ||
        (m.providerName || '').toLowerCase().includes(q)
      );
    };
    const selected = CAP_AXES.filter((a) => caps.includes(a.id));
    const capMatch = (m: OpenCodeModelView, keepUndeclared: boolean): boolean =>
      selected.every((a) => {
        const v = a.test(m);
        return v === true || (v === undefined && keepUndeclared);
      });
    let list = models.filter((m) => baseMatch(m) && capMatch(m, includeUndeclared));
    const undeclared =
      selected.length === 0
        ? 0
        : models.filter((m) => baseMatch(m) && capMatch(m, true) && !capMatch(m, false)).length;
    const price = (m: OpenCodeModelView) =>
      typeof m.cost?.input === 'number' && m.cost.input >= 0 ? m.cost.input : Infinity;
    switch (sort) {
      case 'priceAsc':
        list = [...list].sort((a, b) => price(a) - price(b));
        break;
      case 'priceDesc':
        list = [...list].sort((a, b) => price(b) - price(a));
        break;
      case 'contextDesc':
        list = [...list].sort((a, b) => (b.limit?.context || 0) - (a.limit?.context || 0));
        break;
      case 'name':
        list = [...list].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
        break;
    }
    return { filtered: list, capUndeclared: undeclared };
  }, [models, query, provider, onlyLocked, onlyHidden, lockedIds, sort, typeFilter, labelFilter, caps, includeUndeclared, priceLo, priceHi, ctxLo, ctxHi]);

  /** Kinds actually present in the current list, with counts, in enum order. The
   *  filter only offers what exists (a stale enum value must not be a dead
   *  choice). */
  const typeOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of models) {
      const k = m.type ?? 'chat';
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const order = ['chat', 'image', 'video', 'embedding', 'reranking', 'decision', 'transcription', 'speech', 'realtime', 'extraction', 'audio'];
    return [...counts.entries()]
      .sort((a, b) => (order.indexOf(a[0]) + 1 || 999) - (order.indexOf(b[0]) + 1 || 999))
      .map(([k, n]) => ({ type: k, count: n }));
  }, [models]);

  /** Every label the saved table can produce, in price order (free, the range
   *  rows, unknown), with counts over the same universe `typeOptions` counts. A
   *  label nobody carries stays listed as `(0)`: unlike the kind axis it is a
   *  fact about the label table, not about the rows. */
  const labelOptions = useMemo(
    () =>
      [PRICE_LABEL_FREE, ...priceLabels.map((l) => l.id), PRICE_LABEL_UNKNOWN].map((id) => ({
        id,
        count: models.reduce((n, m) => n + (m.priceLabel === id ? 1 : 0), 0),
      })),
    [models, priceLabels]
  );

  const lockedCount = useMemo(
    () => models.filter((m) => lockedIds.has(rowLockKey(m))).length,
    [models, lockedIds]
  );
  const hiddenCount = useMemo(() => models.filter((m) => m.disabled === true).length, [models]);

  /** Declared counts per axis over the whole maintained list — the same universe
   *  `typeOptions` counts, so a facet number describes the axis, not the
   *  intersection of every other control. An axis nobody declares is not
   *  rendered (a chip whose every click empties the list is noise). */
  const capCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of CAP_AXES) {
      counts[a.id] = models.reduce((n, m) => n + (a.test(m) === true ? 1 : 0), 0);
    }
    return counts;
  }, [models]);
  const capAxes = useMemo(() => CAP_AXES.filter((a) => capCounts[a.id] > 0), [capCounts]);

  /** The URL is the shareable copy of the filter axes. One writer, because
   *  `setSearchParams` REPLACES the query: the old provider-only call wiped
   *  whatever else was set. */
  const patchParams = (patch: Record<string, string>) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setSearchParams(next, { replace: true });
  };

  const selectProvider = (id: string) => {
    setProvider(id);
    setPage(1);
    patchParams({ provider: id });
  };

  const toggleCap = (id: string) => {
    const on = caps.includes(id);
    const next = on ? caps.filter((x) => x !== id) : [...caps, id];
    setCaps(next);
    setPage(1);
    patchParams({ caps: next.join(',') });
  };

  const toggleUndeclared = () => {
    const next = !includeUndeclared;
    setIncludeUndeclared(next);
    setPage(1);
    patchParams({ capsUnknown: next ? '1' : '' });
  };

  const setRange = (key: RangeKey, raw: string) => {
    setRanges((prev) => ({ ...prev, [key]: raw }));
    setPage(1);
    patchParams({ [key]: raw.trim() });
  };

  /** Every axis that narrows the list, so an operator with six controls set does
   *  not have to hunt each one to get back to the full table. */
  const activeFilters =
    (query.trim() ? 1 : 0) +
    (provider ? 1 : 0) +
    (typeFilter ? 1 : 0) +
    (labelFilter ? 1 : 0) +
    (onlyLocked ? 1 : 0) +
    (onlyHidden ? 1 : 0) +
    caps.length +
    (includeUndeclared ? 1 : 0) +
    (priceLo !== null ? 1 : 0) +
    (priceHi !== null ? 1 : 0) +
    (ctxLo !== null ? 1 : 0) +
    (ctxHi !== null ? 1 : 0);

  const clearFilters = () => {
    setQuery('');
    setProvider('');
    setTypeFilter('');
    setLabelFilter('');
    setCaps([]);
    setIncludeUndeclared(false);
    setOnlyLocked(false);
    setOnlyHidden(false);
    setRanges(EMPTY_RANGES);
    setPage(1);
    patchParams({ provider: '', type: '', priceLabel: '', caps: '', capsUnknown: '', priceMin: '', priceMax: '', ctxMin: '', ctxMax: '' });
  };

  const pagedModels = filtered.slice((page - 1) * pageSize, page * pageSize);

  const displayNameOf = (m: OpenCodeModelView): string => m.name || m.id.split('/').pop() || m.id;

  const copyFullId = async (m: OpenCodeModelView) => {
    const full = `${m.providerId}/${m.id}`;
    (await copyToClipboard(full)) ? toast.success(full) : toast.error(t('common.failed'));
  };

  /** Second identity line: the gateway-visible `providerId/modelId` the client
   *  must address, plus its copy button. One definition for table and card. */
  const idLine = (m: OpenCodeModelView) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, minWidth: 0 }}>
      <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>
        {m.providerId}/{m.id}
      </span>
      <button style={iconBtn} title={t('models.copyFullId')} onClick={() => void copyFullId(m)}>
        <Copy size={ICON_SIZE['xs']} />
      </button>
    </div>
  );

  /** Last probe verdict for a row: latency on success, a red mark on failure. */
  const testFlag = (res: ModelTestOutcome) => (
    <span
      style={{
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-2xs)',
        whiteSpace: 'nowrap',
        color: res.ok ? 'var(--accent-emerald)' : 'var(--accent-rose)',
      }}
      title={res.ok ? `${res.latencyMs} ms` : res.error}
    >
      {res.ok ? `✓${fmtLatency(res.latencyMs ?? NaN)}` : '✗'}
    </span>
  );

  /** Probe / hide / edit / anchor — the same four actions in both views. */
  const modelActions = (m: OpenCodeModelView, rowKey: string) => (
    <>
      <button
        style={iconBtn}
        title={testingIds.has(rowKey) ? t('op.testing') : t('op.testBtn')}
        disabled={isBusy}
        onClick={() => testOne({ key: rowKey, providerId: m.providerId, modelId: m.id })}
      >
        {testingIds.has(rowKey) ? <Loader2 size={ICON_SIZE['xs']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Zap size={ICON_SIZE['xs']} />}
      </button>
      <button
        style={m.disabled === true ? { ...iconBtn, opacity: 0.6 } : iconBtn}
        title={m.disabled === true ? t('models.showInCatalog') : t('models.hideFromCatalog')}
        disabled={isBusy}
        onClick={() => void toggleHidden(m)}
      >
        {m.disabled === true ? <EyeOff size={ICON_SIZE['xs']} /> : <Eye size={ICON_SIZE['xs']} />}
      </button>
      {/* editing needs a local def to patch — `m.custom` is a PROVIDER-level flag
          and would offer the pencil on catalog-filled models, which then
          fail with "model is not defined for provider". `source === 'config'`
          is exactly "has a defs-file definition". */}
      {m.source === 'config' && (
        <button
          style={{ ...iconBtn, color: 'var(--accent)' }}
          title={t('op.pmEdit')}
          onClick={() => setEditTarget({ providerId: m.providerId, modelId: m.id })}
        >
          <Pencil size={ICON_SIZE['xs']} />
        </button>
      )}
      {m.source === 'config' ? (
        <button
          title={lockedIds.has(rowLockKey(m)) ? t('models.unlockHint') : t('models.lockHint')}
          onClick={() => void toggleLock(m)}
          style={{ ...iconBtn, color: lockedIds.has(rowLockKey(m)) ? 'var(--accent-amber)' : 'var(--text-dim)' }}
        >
          {lockedIds.has(rowLockKey(m)) ? <Lock size={ICON_SIZE['xs']} /> : <LockOpen size={ICON_SIZE['xs']} />}
        </button>
      ) : (
        <button
          title={t('models.lockNeedLocal')}
          onClick={() => toast.info(t('models.lockNeedLocal'))}
          style={{ ...iconBtn, opacity: 0.55 }}
        >
          <LockOpen size={ICON_SIZE['xs']} />
        </button>
      )}
    </>
  );

  /* One row per fact from CAP_AXES — the same table the filter chips build, so a
     badge can never advertise a capability the toolbar cannot select. */
  const capabilityBadges = (m: OpenCodeModelView) => (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
      {CAP_AXES.map((a) =>
        a.test(m) === true ? (
          <span key={a.id} style={badgeStyle(a.color)}>
            {a.icon}
            {t(a.labelKey)}
          </span>
        ) : null,
      )}
      {/* A non-chat `type` is the reason the row is OUT of the text routing
          pool, so it must be visible (ADR-0035 §3d). It is an admission field,
          not one of the CAP_AXES, so it never becomes a capability chip. */}
      {m.type && m.type !== 'chat' && (
        <span style={badgeStyle('var(--hue-pink)')} title={t('models.typeHint')}>
          {t(`models.type_${m.type}`)}
        </span>
      )}
      {!CAP_AXES.some((a) => a.test(m) === true) && <span style={{ color: 'var(--text-dim)' }}>—</span>}
      {m.disabled === true && <span style={badgeStyle('var(--text-dim)')}>{t('models.hiddenBadge')}</span>}
      {m.providerDisabled === true && (
        <span style={badgeStyle('var(--accent-rose)')} title={t('op.providerDisabledBadge')}>
          <PowerOff size={ICON_SIZE['2xs']} />
          {t('op.providerDisabledBadge')}
        </span>
      )}
    </div>
  );

  const sourceBadge = (m: OpenCodeModelView) => (
    <span style={{ ...badgeStyle(SOURCE_BADGE[m.source]?.color ?? 'var(--text-dim)'), flexShrink: 0 }}>
      {t(SOURCE_BADGE[m.source]?.labelKey ?? 'models.srcBuiltin')}
    </span>
  );

  /** Dynamic price label computed by the backend from the saved label table. */
  const priceLabelBadge = (m: OpenCodeModelView) => {
    if (!m.priceLabel) return null;
    const color = priceLabelColor(m.priceLabel, priceLabels);
    return (
      <span
        data-testid="model-price-label"
        title={t('models.priceLabelHint')}
        style={{ ...badgeStyle(color), flexShrink: 0 }}
      >
        {priceLabelName(t, m.priceLabel, priceLabels)}
      </span>
    );
  };

  /** Shared empty/loading copy — the table needs a `<td>`, the card grid a
   *  full-width cell, so only the wrapper differs. */
  const emptyMessage = (
    <>
      {t('models.empty')}
      {models.length > 0 && <div style={{ marginTop: 6, fontSize: 'var(--text-xs)' }}>{t('models.emptyFiltered')}</div>}
      {/* An empty list after a capability chip is most often thin catalog data,
          not a missing model — say so and hand over the switch that fixes it. */}
      {caps.length > 0 && !includeUndeclared && capUndeclared > 0 && (
        <div style={{ marginTop: 6, fontSize: 'var(--text-xs)' }}>{t('models.capNearMiss', { n: capUndeclared })}</div>
      )}
      {/* Empty defs plane: the page is maintained-only, so "no rows" means
          nothing was pulled yet — send the operator to the page where pulling
          happens instead of a dead end. */}
      {models.length === 0 && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 'var(--text-xs)', marginBottom: 8 }}>{t('models.emptyMaintainHint')}</div>
          <button className="btn btn-sm" onClick={() => navigate('/providers')}>
            {t('models.emptyMaintainAction')}
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className="page-stack">
      <section className="page-intro">
        <div className="page-intro-copy">
          <h1>{t('models.title')}</h1>
          <p>{t('models.desc')}</p>
        </div>
        <div className="page-intro-actions">
          <button className="btn" onClick={load} disabled={loading}>
            <RefreshCw size={ICON_SIZE['sm']} className={loading ? 'is-spinning' : undefined} />
            <span>{t('models.refresh')}</span>
          </button>
        </div>
      </section>
      <div className="card table-surface" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {error && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-rose) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)', color: 'var(--accent-rose)', fontSize: 'var(--text-md)', marginBottom: '16px' }}>
            {error}
          </div>
        )}

        {/* ---- Toolbar ---- */}
        <div className="filter-toolbar">
          <div style={{ position: 'relative', flex: 1, minWidth: 200 }}>
            <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }} />
            <input
              className="input"
              style={{ fontSize: 'var(--text-sm)', paddingLeft: 30, width: '100%' }}
              placeholder={t('models.search')}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(1); }}
            />
          </div>
          <Combobox
            style={{ fontSize: 'var(--text-sm)', width: 220, cursor: 'pointer' }}
            value={provider}
            onChange={selectProvider}
            clearable
            options={[
              { value: '', label: t('models.filterAll') },
              ...providerOptions.map((p) => ({
                value: p.id,
                label: p.name || p.id,
                meta: `(${p.count})${p.connected ? '' : ' ·'}`,
              })),
            ]}
          />
          {/* Model-type filter (ADR-0035 §3d). Only offered when the page's OWN
              rows span more than one type — a deployment whose models are all
              chat (the common case) gets no dead control, and "there is exactly
              one type" never hides the filter on a list that needs it. */}
          {typeOptions.length > 1 && (
            <Combobox
              style={{ fontSize: 'var(--text-sm)', width: 200, cursor: 'pointer' }}
              value={typeFilter}
              onChange={(v) => { setTypeFilter(v); setPage(1); patchParams({ type: v }); }}
              clearable
              options={[
                { value: '', label: t('models.filterAllTypes') },
                ...typeOptions.map((k) => ({
                  value: k.type,
                  label: t(`models.type_${k.type}`),
                  meta: `(${k.count})`,
                })),
              ]}
            />
          )}
          {/* Price label: the one axis that reaches the tier policy's admission
              lists, so an operator can list exactly what a rung admits — and the
              `unknown` rows are the ones missing a price. */}
          <Combobox
            style={{ fontSize: 'var(--text-sm)', width: 200, cursor: 'pointer' }}
            value={labelFilter}
            onChange={(v) => { setLabelFilter(v); setPage(1); patchParams({ priceLabel: v }); }}
            clearable
            options={[
              { value: '', label: t('models.filterAllLabels') },
              ...labelOptions.map((l) => ({
                value: l.id,
                label: priceLabelName(t, l.id, priceLabels),
                meta: `(${l.count})`,
              })),
            ]}
          />
          <Combobox
            style={{ fontSize: 'var(--text-sm)', width: 'auto', cursor: 'pointer' }}
            value={sort}
            onChange={(v) => { setSort(v as SortKey); setPage(1); }}
            options={[
              { value: 'default', label: t('models.sortDefault') },
              { value: 'priceAsc', label: t('models.sortPriceAsc') },
              { value: 'priceDesc', label: t('models.sortPriceDesc') },
              { value: 'contextDesc', label: t('models.sortContextDesc') },
              { value: 'name', label: t('models.sortName') },
            ]}
          />
          <Chip
            size="toolbar"
            label={
              <>
                <Lock size={ICON_SIZE['2xs']} />
                {t('catalogPage.ocrLocked', { n: lockedCount })}
              </>
            }
            pressed={onlyLocked}
            tone="amber"
            title={t('catalogPage.ocrOnlyLockedHint')}
            onToggle={() => { setOnlyLocked((v) => !v); setPage(1); }}
          />
          <Chip
            size="toolbar"
            label={
              <>
                <EyeOff size={ICON_SIZE['2xs']} />
                {t('catalogPage.ocrHidden', { n: hiddenCount })}
              </>
            }
            pressed={onlyHidden}
            title={t('catalogPage.ocrOnlyHiddenHint')}
            onToggle={() => { setOnlyHidden((v) => !v); setPage(1); }}
          />
          {/* A page-level toolbar switch: the DEFAULT `md`, not the form-row `sm`
              (SegGroup's own size contract). Glyph only, like every other icon
              control on this row — the two states are a binary the reader learns
              in one click, and the wording is 8 locales long ("Tabellenansicht",
              "Mode d'affichage"), which made a two-state switch the widest thing
              on the toolbar. `SegGroup` drops the label-width floor for an
              icon-only option and takes the tooltip as the accessible name. */}
          <div className="models-view-switch" role="group" aria-label={t('models.viewLabel')}>
            <SegGroup
              size="md"
              value={view}
              onChange={(v) => changeView(v as ModelsView)}
              options={[
                { value: 'table', icon: <List size={ICON_SIZE['sm']} aria-hidden />, title: t('models.viewTable') },
                { value: 'card', icon: <LayoutGrid size={ICON_SIZE['sm']} aria-hidden />, title: t('models.viewCards') },
              ]}
            />
          </div>
          {/* Facets and bounds share one full-width row: the first line already
              carries seven controls, and another batch of pills on it would crush
              the search input. ONE filter set for both views — table and cards are
              densities of one dataset, so an axis that existed only in the card
              view would fork state per view. */}
          <div className="filter-toolbar-row">
            {/* No visible caption: each pill already names its own axis (reasoning /
                tool calling / vision), and the group keeps the accessible one. The
                numeric axes below DO carry a caption — a bare `$` field says
                nothing.
                The group renders for an ACTIVE filter too, not only for a populated
                axis list: `caps` can arrive from the URL on a catalog where no model
                declares any capability, and gating on `capAxes` alone would hide the
                include-undeclared escape while that filter is what empties the list —
                the empty state names the switch, and the switch would be off-screen. */}
            {(capAxes.length > 0 || caps.length > 0) && (
              <div className="chip-row" role="group" aria-label={t('models.thCapabilities')}>
                {capAxes.map((a) => (
                  <Chip
                    key={a.id}
                    size="toolbar"
                    label={
                      <>
                        {a.icon}
                        <span>{t(a.labelKey)}</span>
                        <span className="chip-count" aria-hidden>{capCounts[a.id]}</span>
                      </>
                    }
                    pressed={caps.includes(a.id)}
                    title={t('models.capHint', { n: capCounts[a.id] })}
                    onToggle={() => toggleCap(a.id)}
                  />
                ))}
                {caps.length > 0 && (
                  <Chip
                    size="toolbar"
                    label={
                      <>
                        <span>{t('models.capUndeclared')}</span>
                        {capUndeclared > 0 && <span className="chip-count" aria-hidden>{capUndeclared}</span>}
                      </>
                    }
                    pressed={includeUndeclared}
                    title={t('models.capUndeclaredHint')}
                    onToggle={toggleUndeclared}
                  />
                )}
              </div>
            )}
            {/* Numeric bounds are fields, not pills: a `$2` typed into a chip row
                reads as noise, so each axis is a caption with its two inclusive
                ends. `inputMode` keeps a mobile keypad numeric while the value
                stays text, because `128k` is legal input. */}
            <div className="models-range-group" title={t('models.priceRangeHint')}>
              <span className="filter-row-label">{t('models.thInput')}</span>
              <input
                className={`input models-range-field${invalidBound('priceMin') ? ' is-invalid' : ''}`}
                aria-invalid={invalidBound('priceMin') || undefined}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                value={ranges.priceMin}
                onChange={(e) => setRange('priceMin', e.target.value)}
                placeholder={t('models.rangeMin')}
                aria-label={`${t('models.thInput')} ${t('models.rangeMin')}`}
              />
              <span className="models-range-sep" aria-hidden>–</span>
              <input
                className={`input models-range-field${invalidBound('priceMax') ? ' is-invalid' : ''}`}
                aria-invalid={invalidBound('priceMax') || undefined}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                value={ranges.priceMax}
                onChange={(e) => setRange('priceMax', e.target.value)}
                placeholder={t('models.rangeMax')}
                aria-label={`${t('models.thInput')} ${t('models.rangeMax')}`}
              />
            </div>
            <div className="models-range-group" title={t('models.contextRangeHint')}>
              <span className="filter-row-label">{t('models.thContext')}</span>
              <input
                className={`input models-range-field${invalidBound('ctxMin') ? ' is-invalid' : ''}`}
                aria-invalid={invalidBound('ctxMin') || undefined}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                value={ranges.ctxMin}
                onChange={(e) => setRange('ctxMin', e.target.value)}
                placeholder={t('models.rangeMin')}
                aria-label={`${t('models.thContext')} ${t('models.rangeMin')}`}
              />
              <span className="models-range-sep" aria-hidden>–</span>
              <input
                className={`input models-range-field${invalidBound('ctxMax') ? ' is-invalid' : ''}`}
                aria-invalid={invalidBound('ctxMax') || undefined}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                value={ranges.ctxMax}
                onChange={(e) => setRange('ctxMax', e.target.value)}
                placeholder={t('models.rangeMax')}
                aria-label={`${t('models.thContext')} ${t('models.rangeMax')}`}
              />
            </div>
            {/* An action, not a toggle: no `aria-pressed`. It wears the chip
                tier so it reads as part of the group it clears, and the `toolbar`
                size because that group is the standard field-row tier. */}
            {activeFilters > 0 && (
              <button type="button" className="chip chip--toolbar models-clear-filters" onClick={clearFilters} title={t('models.clearFiltersHint')}>
                <X size={ICON_SIZE['2xs']} />
                <span>{t('models.clearFilters')}</span>
                <span className="chip-count" aria-hidden>{activeFilters}</span>
              </button>
            )}
          </div>
        </div>

        {/* ---- Results: one dataset, two densities. The card grid keeps the
            same facts and actions as the table, just stacked for a narrower
            screen or a browsing pass. */}
        {view === 'card' ? (
          <div className="models-card-grid">
            {pagedModels.map((m) => {
              const rowKey = `${m.providerId}/${m.id}`;
              const res = testResults[rowKey];
              return (
                <article key={rowKey} className="model-card" style={m.disabled === true ? { opacity: 0.55 } : undefined}>
                  <div className="model-card-head">
                    {/* Family glyph first, the serving provider's mark second,
                        the initial last — the same chain the installed-models
                        rows use, extended for hosted catalogs. */}
                    <ModelFamilyLogo
                      name={m.name}
                      repo={m.id}
                      filename={m.id}
                      fallbackName={displayNameOf(m)}
                      providerId={m.providerId}
                      providerLogo={m.logo}
                      size={CARD_MARK_SIZE}
                    />
                    <div className="model-card-title">
                      <span className="model-card-name">{displayNameOf(m)}</span>
                      {res && testFlag(res)}
                      {res && <EgressIcon egress={res.egress} proxy={res.egressProxy} unknown="none" />}
                    </div>
                    {sourceBadge(m)}
                  </div>
                  {idLine(m)}
                  <div className="model-card-metrics">
                    <div style={{ minWidth: 0 }}>
                      <span className="model-card-metric-label">{t('models.thContext')}</span>
                      <span className="model-card-metric-value">{fmtContext(m.limit?.context)}</span>
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <span className="model-card-metric-label">{t('models.thInput')}</span>
                      <span
                        className="model-card-metric-value"
                        style={m.cost?.input !== undefined && m.cost.input < 1 ? { color: 'var(--accent-emerald)' } : undefined}
                      >
                        {fmtPrice(m.cost?.input)}
                      </span>
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <span className="model-card-metric-label">{t('models.thOutput')}</span>
                      {/* Same rule as the table: the label sits with the prices. A
                          label too wide for the column wraps under the price here,
                          never onto a line of its own in the title. */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="model-card-metric-value">{fmtPrice(m.cost?.output)}</span>
                        {priceLabelBadge(m)}
                      </div>
                    </div>
                  </div>
                  {capabilityBadges(m)}
                  <div className="model-card-foot">
                    <span className="model-card-provider">
                      {m.providerId}
                      {!m.connected && <span style={{ marginLeft: 6 }} title={t('models.notConnected')}>○</span>}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{modelActions(m, rowKey)}</div>
                  </div>
                </article>
              );
            })}
            {pagedModels.length === 0 && !loading && <div className="models-card-empty">{emptyMessage}</div>}
            {loading && <div className="models-card-empty">{t('common.loading')}</div>}
          </div>
        ) : (
        /* The head is its own row outside the scrolling body (ScrollTable), never sticky.
           minWidth: every sibling column is nowrap, so without a floor the auto layout dumps ALL
           shrinkage on the model column and its break-all name wraps one character per line on
           narrow screens — scroll sideways instead of crushing the column.
           Integer, multiple-of-4 header height: at Windows 125%/150% scaling fractional row
           boundaries put some 1px hairlines on device-pixel edges (crisp) and some straddling
           them (blurry). 4 CSS px x 1 / 1.25 / 1.5 are all integers, so every border snaps. */
        <ScrollTable
          fill
          minWidth={TABLE_MIN_WIDTH}
          headCellStyle={{ ...thStyle, height: 40 }}
          columns={[
            { key: 'model', label: t('models.thModel') },
            { key: 'provider', label: t('models.thProvider') },
            { key: 'context', label: t('models.thContext') },
            { key: 'input', label: t('models.thInput') },
            { key: 'output', label: t('models.thOutput') },
            { key: 'capabilities', label: t('models.thCapabilities') },
          ]}
        >
              {pagedModels.map((m) => {
                const rowKey = `${m.providerId}/${m.id}`;
                const res = testResults[rowKey];
                return (
                <tr key={rowKey} style={m.disabled === true ? { opacity: 0.5, height: 56 } : { height: 56 }}>
                  <td style={tdStyle}>
                    {/* Mark + two text lines in ONE flex row, so the glyph is
                        centered on the pair instead of hanging off the name
                        line. The name is ONE line (ellipsis, full text in the
                        title): a wrapping name made row heights a lottery —
                        58 / 67 / 77 / 95px in one page — because its width
                        also shares the line with the five row actions. */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <ModelFamilyLogo
                        name={m.name}
                        repo={m.id}
                        filename={m.id}
                        fallbackName={displayNameOf(m)}
                        providerId={m.providerId}
                        providerLogo={m.logo}
                        size={TABLE_MARK_SIZE}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                          <span
                            title={displayNameOf(m)}
                            style={{ fontWeight: 'var(--font-semibold)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}
                          >
                            {displayNameOf(m)}
                          </span>
                          {res && testFlag(res)}
                          {/* Egress is ALWAYS on screen, but as one glyph, not a raw
                              endpoint: the whole point of a split is knowing which
                              way a provider went, and the row only carries that one
                              bit (endpoint in the tip). Unknown (plugin wire)
                              renders nothing. */}
                          {res && <EgressIcon egress={res.egress} proxy={res.egressProxy} unknown="none" style={{ marginLeft: 4 }} />}
                          {modelActions(m, rowKey)}
                        </div>
                        {idLine(m)}
                      </div>
                    </div>
                  </td>
                  <td style={{ ...tdStyle, fontFamily: FONT_MONO, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                    {m.providerId}
                    {!m.connected && (
                      <span style={{ marginLeft: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }} title={t('models.notConnected')}>○</span>
                    )}
                  </td>
                  <td style={{ ...tdStyle, fontFamily: FONT_MONO, whiteSpace: 'nowrap' }}>{fmtContext(m.limit?.context)}</td>
                  <td style={{ ...tdStyle, fontFamily: FONT_MONO, color: m.cost?.input !== undefined && m.cost.input < 1 ? 'var(--accent-emerald)' : undefined, whiteSpace: 'nowrap' }}>
                    {fmtPrice(m.cost?.input)}
                  </td>
                  {/* The price label classifies the input+output pair, so it sits with
                      the numbers. ponytail: a long label widens this column (the
                      table scrolls) instead of squeezing the model name. */}
                  <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontFamily: FONT_MONO }}>{fmtPrice(m.cost?.output)}</span>
                      {priceLabelBadge(m)}
                    </div>
                  </td>
                  <td style={tdStyle}>{capabilityBadges(m)}</td>
                </tr>
                );
              })}
              {filtered.length === 0 && !loading && (
                <tr>
                  <td colSpan={6} style={{ padding: 24, textAlign: 'center', color: 'var(--text-dim)' }}>
                    {emptyMessage}
                  </td>
                </tr>
              )}
              {loading && (
                <tr>
                  <td colSpan={6} style={{ padding: 24, textAlign: 'center', color: 'var(--text-dim)' }}>
                    {t('common.loading')}
                  </td>
                </tr>
              )}
        </ScrollTable>
        )}

        {/* ---- Footer: pagination (summary left, controls right, one row) ---- */}
        <Pagination
          page={page}
          pageSize={pageSize}
          total={filtered.length}
          onChange={setPage}
          showSummary
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
        />

        {editTarget && (
          <ModelEditDialog
            providerId={editTarget.providerId}
            modelId={editTarget.modelId}
            onClose={() => setEditTarget(null)}
            onSaved={load}
          />
        )}
      </div>
    </div>
  );
};
