import React, { useState, useEffect, useCallback, useRef, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Zap, Scale, Brain, Sparkles, Save, RefreshCw, Plus, X, Eye, GripVertical, Search, ArrowUp, ArrowDown, ArrowRightLeft, Pencil, Trash2, AlertTriangle, Activity, Loader2, Wand2, Tags } from 'lucide-react';
import { api, opencodeApi, type GatewayModelRow, type TierPoolInfo, type ComboView, type TierTestResult } from '../lib/api';
import { useConfirm } from '../components/ConfirmProvider';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import {
  DROPDOWN_PANEL_Z,
  dropdownSurfaceStyle,
  positionDropdown,
  type DropdownPosition,
} from '../components/dropdown';
import { Dialog } from '../components/Dialog';
import { TierModelMark } from './tiers/TierModelMark';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { effortOptionList, EFFORT_LADDER, EFFORT_MAP_GRID, EFFORT_UNSET, EFFORT_I18N_KEY, normalizeEffortMap, serializeEffortMap, setMappedLevel, type ReasoningEffort } from '../lib/effort';
import { memberRuleMatch } from '../lib/glob';
import { fmtLatency } from '../lib/format';
import { EMPTY_GATEWAY_MODELS, buildModelOptions, useGatewayModels } from '../lib/gateway-models';
import { modelDisplayName, modelRefParts } from '../lib/model-options';
import { ProviderChip } from '../components/ProviderChip';
import { comboOptionIcon } from '../lib/modelRefBadge';
import { MEMBER_ACTIONS_W, MEMBER_GUTTER_W, MEMBER_QUICK_CHIP_CAP, MEMBER_WEIGHT_INPUT } from '../lib/member-row-rails';
import { useDragSort } from '../lib/use-drag-sort';
import {
  MEMBER_WEIGHT_MAX,
  DEFAULT_PRICE_LABELS,
  DEFAULT_TIER_PRICE_LABELS,
  PRICE_LABEL_FREE,
  PRICE_LABEL_UNKNOWN,
  priceLabelColor,
  priceLabelName,
  type PriceLabel,
} from '../lib/defaults';
import { type SelectionStrategy, normalizeSelection } from '../lib/selection';

import { FONT_MONO } from '../lib/fonts';
import { BOARD_TIERS, adjacentDiff, isBoardTier, overrideKeyOf, overridesAfterTick, previousTier, rankInPool, type BoardTier } from '../lib/tier-board';
import { useSwr } from '../lib/swr-store';
import { TierMembershipDrawer, type MatrixOpen } from './tiers/TierMembershipDrawer';
import { autoExcludeReasonKey, autoReasonTip, type TFunc } from './tiers/auto-verdict-text';
import { TierAutoNotesDialog, type AutoNotesFocus } from './tiers/TierAutoNotesDialog';
import { TierPriceLabelsDialog, type PriceLabelTier } from './tiers/TierPriceLabelsDialog';
import { ICON_SIZE } from '../lib/icon-size';
type Tier = 'lite' | 'plus' | 'pro' | 'ultra';

/** thinking-level vocabulary — the shared ladder (mirrors backend EFFORT_LADDER). */
const EFFORT_LEVELS = EFFORT_LADDER;

/** One member rule row. `effortMap` values: '' / missing = passthrough. */
interface MemberRow {
  pattern: string;
  weight?: number; // ≥ 1; undefined = 1 (orders priority too: weight desc, then list order)
  effortMap: Record<string, string>;
}

interface TierPolicyForm {
  members: MemberRow[]; // order = priority / failover chain
  selection: SelectionStrategy;
}

type MembershipMode = 'auto' | 'manual';

const TIER_KEYS: Tier[] = ['lite', 'plus', 'pro', 'ultra'];

const ALL_AUTO_MODES: Record<Tier, MembershipMode> = { lite: 'auto', plus: 'auto', pro: 'auto', ultra: 'auto' };
const ALL_MANUAL_MODES: Record<Tier, MembershipMode> = { lite: 'manual', plus: 'manual', pro: 'manual', ultra: 'manual' };

/** Mirror of the backend per-tier mode resolver — first paint before pools return. */
function modesFromTiers(tiers: any): Record<Tier, MembershipMode> {
  if (!tiers || typeof tiers !== 'object' || Object.keys(tiers).length === 0) return { ...ALL_MANUAL_MODES };
  const curated = TIER_KEYS.some((k) => Array.isArray(tiers[k]?.members) && tiers[k].members.length > 0);
  const legacy = tiers.membershipMode === 'auto' || tiers.membershipMode === 'manual' ? tiers.membershipMode as MembershipMode : undefined;
  const out = { ...ALL_AUTO_MODES };
  for (const key of TIER_KEYS) {
    const explicit = tiers[key]?.membershipMode;
    // A present but unknown spelling stays manual, matching the backend
    // resolver. Falling through to auto would show a pool the router will not build.
    out[key] = explicit === 'auto' || explicit === 'manual'
      ? explicit
      : explicit !== undefined
        ? 'manual'
        : legacy ?? (curated ? 'manual' : 'auto');
  }
  return out;
}

/** On-disk price labels + per-rung label lists; `null` = field absent (factory). */
function labelsFromTiers(tiers: any): { labels: PriceLabel[] | null; rungs: Record<Tier, string[] | null> } {
  const listOf = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null);
  return {
    labels: Array.isArray(tiers?.priceLabels) && tiers.priceLabels.length > 0 ? (tiers.priceLabels as PriceLabel[]) : null,
    rungs: {
      lite: listOf(tiers?.lite?.autoPriceLabels),
      plus: listOf(tiers?.plus?.autoPriceLabels),
      pro: listOf(tiers?.pro?.autoPriceLabels),
      ultra: listOf(tiers?.ultra?.autoPriceLabels),
    },
  };
}

/** On-disk per-model manual assignments for auto rungs (`tiers.overrides`).
 *  Keys stay as written (ids match case-insensitively); junk entries drop. */
function overridesFromTiers(tiers: any): Record<string, BoardTier[]> {
  const out: Record<string, BoardTier[]> = {};
  for (const [id, list] of Object.entries(tiers?.overrides ?? {})) {
    if (Array.isArray(list)) out[id] = list.filter(isBoardTier);
  }
  return out;
}

const TIERS: { key: Tier; labelKey: string; descKey: string; icon: typeof Zap; color: string }[] = [
  { key: 'lite', labelKey: 'tierPolicy.tierLite', descKey: 'tierPolicy.tierDescLite', icon: Zap, color: 'var(--accent-emerald)' },
  { key: 'plus', labelKey: 'tierPolicy.tierPlus', descKey: 'tierPolicy.tierDescPlus', icon: Scale, color: 'var(--accent)' },
  { key: 'pro', labelKey: 'tierPolicy.tierPro', descKey: 'tierPolicy.tierDescPro', icon: Brain, color: 'var(--accent-violet)' },
  { key: 'ultra', labelKey: 'tierPolicy.tierUltra', descKey: 'tierPolicy.tierDescUltra', icon: Sparkles, color: 'var(--accent-amber, var(--accent))' },
];

const splitPatterns = (s: string): string[] =>
  s
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);

const memberRowFromRaw = (raw: unknown): MemberRow | null => {
  if (!raw || typeof raw !== 'object') return null;
  const pattern = typeof (raw as any).pattern === 'string' ? (raw as any).pattern.trim() : '';
  if (!pattern) return null;
  const row: MemberRow = { pattern, effortMap: normalizeEffortMap((raw as any).effortMap) };
  const w = Number((raw as any).weight);
  if (Number.isFinite(w) && w >= 1) row.weight = w;
  return row;
};

const toFormMembers = (rules: unknown): MemberRow[] =>
  Array.isArray(rules) ? rules.map(memberRowFromRaw).filter((m): m is MemberRow => m !== null) : [];

const defaultFormFor = (): TierPolicyForm => ({ members: [], selection: 'priority' });

/** Stable row keys (pattern + occurrence, NOT index): index keys remount rows
 *  on live reorder; stable keys let React MOVE the same node instead. */
const memberRowKeys = (members: readonly { pattern: string }[]): string[] => {
  const seen = new Map<string, number>();
  return members.map((m) => {
    const occ = seen.get(m.pattern) ?? 0;
    seen.set(m.pattern, occ + 1);
    return `${m.pattern}#${occ}`;
  });
};

const formFromPolicy = (p: any): TierPolicyForm => ({
  members: toFormMembers(p?.members),
  selection: normalizeSelection(p?.selection),
});

/**
 * Manual rungs send `members` (an explicit `[]` means the operator emptied
 * the list). Auto rungs keep disk members dormant; a save of an auto rung
 * writes `selection` only. tiers.exclude round-trips untouched elsewhere.
 */
const buildTierPolicy = (f: TierPolicyForm): Record<string, unknown> => {
  const members = f.members
    .map((m) => {
      const rule: Record<string, unknown> = { pattern: m.pattern.trim() };
      if (m.weight != null) rule.weight = Math.max(1, Math.round(m.weight));
      const map = serializeEffortMap(m.effortMap);
      if (Object.keys(map).length) rule.effortMap = map;
      return rule;
    })
    .filter((r) => (r.pattern as string).length > 0);
  return { members, selection: f.selection };
};

const REASON_LABEL_KEY: Record<string, string> = {
  exclude: 'tierPolicy.reasonExclude',
};

/** Compact window for a badge: 1000000 → 1M, 960000 → 960K. The full count stays in the tip. */
const compactWindow = (raw: string): string => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return raw;
  if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1_000 && n % 1_000 === 0) return `${n / 1_000}K`;
  return raw;
};

/** One badge per auto fact. The joined sentence truncated on the card row. */
const autoNoteBadges = (
  t: TFunc,
  labels: readonly PriceLabel[],
  notes: string[] | undefined,
): { key: string; label: string; tip: string; warn: boolean; color?: string }[] => {
  if (!notes || notes.length === 0) return [];
  const out: { key: string; label: string; tip: string; warn: boolean; color?: string }[] = [];
  for (const note of notes) {
    if (note.startsWith('label:')) {
      const id = note.slice('label:'.length);
      const label = priceLabelName(t, id, labels);
      out.push({ key: note, label, tip: t('tierPolicy.autoNotePriceLabel', { label }), warn: false, color: priceLabelColor(id, labels) });
    } else if (note === 'labels:unavailable') {
      const label = t('tierPolicy.autoNoteLabelsUnavailableShort');
      out.push({ key: note, label, tip: t('tierPolicy.autoNoteLabelsUnavailable'), warn: true });
    } else if (note === 'window:undeclared') {
      const label = t('tierPolicy.autoNoteWindowUndeclared');
      out.push({ key: note, label, tip: label, warn: false });
    } else if (note.startsWith('window:')) {
      const raw = note.slice('window:'.length);
      out.push({
        key: note,
        label: t('tierPolicy.autoNoteWindow', { n: compactWindow(raw) }),
        tip: t('tierPolicy.autoNoteWindow', { n: raw }),
        warn: false,
      });
    } else if (note === 'price:known') {
      const label = t('tierPolicy.autoNotePriceKnown');
      out.push({ key: note, label, tip: label, warn: false });
    } else if (note === 'price:unknown') {
      out.push({
        key: note,
        label: t('tierPolicy.autoNotePriceUnknownShort'),
        tip: t('tierPolicy.autoNotePriceUnknown'),
        warn: true,
      });
    } else if (note.startsWith('configTier:')) {
      const label = t('tierPolicy.autoNoteConfigTier', { tier: note.slice('configTier:'.length) });
      out.push({ key: note, label, tip: label, warn: false });
    }
  }
  return out;
};

const AutoFactBadges: React.FC<{
  notes: string[] | undefined;
  labels: readonly PriceLabel[];
  t: TFunc;
}> = ({ notes, labels, t }) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
    {autoNoteBadges(t, labels, notes).map((badge) => {
      const tone = badge.color ?? (badge.warn ? 'var(--accent-amber)' : undefined);
      return (
        <span
          key={badge.key}
          data-tip={badge.tip}
          style={{
            fontSize: 'var(--text-2xs)',
            fontWeight: 'var(--font-semibold)',
            lineHeight: 'var(--leading-14)',
            padding: '1px 7px',
            borderRadius: 999,
            whiteSpace: 'nowrap',
            color: tone ?? 'var(--text-dim)',
            border: `1px solid ${tone ? `color-mix(in srgb, ${tone} 45%, transparent)` : 'var(--card-border)'}`,
          }}
        >
          {badge.label}
        </span>
      );
    })}
  </span>
);

/** Uniform height for every small button/input on this page.
 *  Removed: the page's controls used to be pinned to 30px with line-height 1
 *  and 2-4px paddings, a size below every other page's controls — buttons
 *  now ride the STANDARD .btn scale (36px, line-height 1.1, text-sm) and
 *  compact ones use .btn-sm, exactly like the rest of the console. The
 *  constant is gone; only member-row-rails.ts pins an explicit input height. */

/** Pill switch with both mode labels inside the track. A boolean Switch can
 *  only show one side, so Auto and Manual would have to sit outside it. */
const MembershipModeSwitch: React.FC<{
  value: MembershipMode;
  disabled: boolean;
  autoLabel: string;
  manualLabel: string;
  autoHint: string;
  manualHint: string;
  groupLabel: string;
  onChange: (mode: MembershipMode) => void;
}> = ({ value, disabled, autoLabel, manualLabel, autoHint, manualHint, groupLabel, onChange }) => (
  <div
    role="radiogroup"
    aria-label={groupLabel}
    style={{
      position: 'relative',
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      height: 36,
      padding: 3,
      borderRadius: 999,
      border: '1px solid var(--card-border)',
      background: 'var(--well-bg)',
      flexShrink: 0,
      opacity: disabled ? 0.55 : 1,
    }}
  >
    <span
      aria-hidden
      style={{
        position: 'absolute',
        top: 3,
        bottom: 3,
        left: 3,
        width: 'calc(50% - 3px)',
        borderRadius: 999,
        background: 'color-mix(in srgb, var(--accent) 28%, transparent)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 42%, transparent)',
        transform: value === 'auto' ? 'translateX(0)' : 'translateX(100%)',
        transition: 'transform 180ms ease',
        pointerEvents: 'none',
      }}
    />
    {(['auto', 'manual'] as const).map((mode) => {
      const selected = value === mode;
      return (
        <button
          key={mode}
          type="button"
          role="radio"
          aria-checked={selected}
          disabled={disabled}
          data-tip={mode === 'auto' ? autoHint : manualHint}
          onClick={() => onChange(mode)}
          style={{
            position: 'relative',
            zIndex: 1,
            border: 'none',
            background: 'transparent',
            color: selected ? 'var(--text-main)' : 'var(--text-dim)',
            fontSize: 'var(--text-sm)',
            fontWeight: selected ? 'var(--font-semibold)' : 'var(--font-medium)',
            padding: '0 12px',
            cursor: disabled ? 'not-allowed' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {mode === 'auto' ? autoLabel : manualLabel}
        </button>
      );
    })}
  </div>
);

export const TiersPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  // Committed (on-disk) tier policies — the view-mode baseline. Editing never
  // mutates these; edits go into `drafts` and only a successful save copies a
  // draft back over the committed entry.
  const [committed, setCommitted] = useState<Record<Tier, TierPolicyForm>>({
    lite: defaultFormFor(),
    plus: defaultFormFor(),
    pro: defaultFormFor(),
    ultra: defaultFormFor(),
  });
  // Per-tier edit-mode draft. `null` = VIEW mode (read-only card showing the
  // committed policy); a form object = EDIT mode for that card. Each card
  // flips independently — the unsaved state IS the edit state, so it cannot
  // be overlooked the way an implicit dirty form could.
  const [drafts, setDrafts] = useState<Record<Tier, TierPolicyForm | null>>({
    lite: null,
    plus: null,
    pro: null,
    ultra: null,
  });
  // The policy a card actually renders: its live draft while editing, else
  // the committed state. Kept as a memo so all existing `forms[...]` readers
  // (pool preview, chain positions, pickers) see the displayed policy.
  const forms = useMemo<Record<Tier, TierPolicyForm>>(
    () => ({
      lite: drafts.lite ?? committed.lite,
      plus: drafts.plus ?? committed.plus,
      pro: drafts.pro ?? committed.pro,
      ultra: drafts.ultra ?? committed.ultra,
    }),
    [drafts, committed],
  );
  // tiers.exclude (GLOBAL denylist) has no card on this page — it is edited on
  // the raw-YAML page and via the pool modal's exclude actions. It is still
  // round-tripped here because the backend replaces the whole `tiers` object
  // on save (omitting it would wipe it). `committedExclude` is its on-disk
  // baseline for dirty tracking: modal exclude edits are drafts too until a
  // tier save commits them.
  const [globalExclude, setGlobalExclude] = useState('');
  const [committedExclude, setCommittedExclude] = useState('');
  const [loading, setLoading] = useState(true);
  const [savingTier, setSavingTier] = useState<Tier | null>(null);
  const [pendingSaveTier, setPendingSaveTier] = useState<Tier | null>(null);
  // Quick-add popover (the combo editor's wildcard bulk-add): ONE tier's
  // panel can be open at a time, anchored to that tier's add-row button.
  // Unlike the combo editor it commits the PATTERN, not its expansion —
  // tier members are match rules evaluated by the backend at request time.
  const [quick, setQuick] = useState<{ tier: Tier } | null>(null);
  const [quickPos, setQuickPos] = useState<DropdownPosition | null>(null);
  const [quickPattern, setQuickPattern] = useState('');
  const [quickCellW, setQuickCellW] = useState<number | null>(null);
  const quickBtnRefs = useRef<Partial<Record<Tier, HTMLButtonElement | null>>>({});
  const quickPanelRef = useRef<HTMLDivElement | null>(null);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const [mapTarget, setMapTarget] = useState<{ tier: Tier; index: number } | null>(null);
  const [saveWarnings, setSaveWarnings] = useState<
    { kind: string; tier?: string; pattern?: string; model?: string; window?: number; rung?: number }[] | null
  >(null);
  // Modal dismissal (Escape / backdrop press+release / ×) is owned by the
  // shared <Dialog> — the page supplies onClose only. Stacked modals block
  // the layers beneath via `closeDisabled` (see the edit Dialog below).
  // Per-tier end-to-end test (POST /api/admin/tiers/:tier/test): latest result
  // per tier card + in-flight markers. Result shows inline (✓ms / ✗) with the
  // full detail on hover, mirroring the combo test button.
  const [tierTests, setTierTests] = useState<Partial<Record<Tier, TierTestResult>>>({});
  const [testingTiers, setTestingTiers] = useState<Set<Tier>>(new Set());
  // Per-tier member-list containers: flash-scroll needs the live list node;
  // drag-sort reads it through the `data-drag-list` attribute.
  const listRefs = useRef<Partial<Record<Tier, HTMLDivElement | null>>>({});
  // Flash highlight for the row that was just added (or, for a duplicate
  // input, the EXISTING twin the input pointed at) — cleared after the
  // animation so the same row can flash again.
  const [flash, setFlash] = useState<{ tier: Tier; key: string } | null>(null);
  /** Shared console catalog. `efforts` is a model's declared thinking-level
   *  list — the ONLY levels its effort map may target. */
  const { data: gatewayModelsData, error: gatewayModelsError } = useGatewayModels();
  const gatewayModels = gatewayModelsData ?? EMPTY_GATEWAY_MODELS;
  // The membership table's rows ARE the model list page's rows: the same read
  // (`/api/admin/models?maintained=1`), so every model that page can reach is a
  // row here and a provider under operator takedown is the only thing hidden.
  const { data: maintainedData, error: maintainedError } = useSwr('models-maintained', () =>
    opencodeApi.listModels({ maintained: true }),
  );
  const [comboCatalog, setComboCatalog] = useState<ComboView[]>([]);
  const [comboCatalogReady, setComboCatalogReady] = useState(false);
  // Both picker catalogs settled? Distinguishes "still loading" (stay quiet)
  // from "loaded and genuinely empty" (show the picker-empty hint).
  const catalogReady =
    comboCatalogReady && (gatewayModelsData !== undefined || gatewayModelsError !== undefined)
      && (maintainedData !== undefined || maintainedError !== undefined);
  const [pools, setPools] = useState<Record<string, TierPoolInfo>>({});
  const [poolsLive, setPoolsLive] = useState<Record<string, TierPoolInfo>>({});
  const [poolsError, setPoolsError] = useState<string | null>(null);
  const [poolModalTier, setPoolModalTier] = useState<Tier | null>(null);
  const [poolMode, setPoolMode] = useState<'preview' | 'live'>('preview');
  const [poolFilter, setPoolFilter] = useState('');
  const [logoMap, setLogoMap] = useState<Record<string, string>>({});
  const [poolsLoadingMode, setPoolsLoadingMode] = useState<'preview' | 'live' | null>(null);
  const [poolsAt, setPoolsAt] = useState<number | null>(null);
  const [poolsLiveAt, setPoolsLiveAt] = useState<number | null>(null);
  const [membershipModes, setMembershipModes] = useState<Record<Tier, MembershipMode>>({ ...ALL_AUTO_MODES });
  const [autoVerdicts, setAutoVerdicts] = useState<NonNullable<Awaited<ReturnType<typeof api.getLiveTierPools>>['autoVerdicts']>>([]);
  const [modeSwitching, setModeSwitching] = useState<Tier | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  // tiers.overrides — per-model manual assignment for AUTO rungs, as on disk.
  const [overrides, setOverrides] = useState<Record<string, BoardTier[]>>({});
  const [matrixOpen, setMatrixOpen] = useState<MatrixOpen | null>(null);
  const [autoNotesFocus, setAutoNotesFocus] = useState<AutoNotesFocus | null>(null);
  // AUTO price labels (ADR-0003 §2). `null` = config leaves the field unset
  // (factory); the effective values resolve the factory table the same way
  // the backend does (factory id lists drop ids of deleted labels).
  const [priceLabels, setPriceLabels] = useState<PriceLabel[] | null>(null);
  const [rungPriceLabels, setRungPriceLabels] = useState<Record<Tier, string[] | null>>({
    lite: null,
    plus: null,
    pro: null,
    ultra: null,
  });
  const [priceLabelsOpen, setPriceLabelsOpen] = useState(false);
  const [savingPriceLabels, setSavingPriceLabels] = useState(false);
  const effectivePriceLabels = useMemo<PriceLabel[]>(
    () => priceLabels ?? DEFAULT_PRICE_LABELS.map((l) => ({ ...l })),
    [priceLabels],
  );
  const effectiveRungLabels = useMemo<Record<Tier, string[]>>(() => {
    const known = new Set<string>([PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN, ...effectivePriceLabels.map((l) => l.id)]);
    const out = {} as Record<Tier, string[]>;
    for (const key of TIER_KEYS) {
      out[key] = rungPriceLabels[key] ?? DEFAULT_TIER_PRICE_LABELS[key].filter((id) => known.has(id));
    }
    return out;
  }, [effectivePriceLabels, rungPriceLabels]);
  const anyAuto = TIER_KEYS.some((key) => membershipModes[key] === 'auto');
  const tierIsAuto = (tier: Tier) => membershipModes[tier] === 'auto';

  const buildTiersPayload = useCallback((modes: Record<Tier, MembershipMode> = membershipModes): Record<string, unknown> => {
    const tiers: Record<string, unknown> = {};
    if (priceLabels) tiers.priceLabels = priceLabels;
    for (const { key } of TIERS) {
      const policy = buildTierPolicy(forms[key]);
      const labels = rungPriceLabels[key];
      tiers[key] = {
        ...policy,
        membershipMode: modes[key],
        ...(labels ? { autoPriceLabels: labels } : {}),
      };
    }
    const ex = splitPatterns(globalExclude);
    if (ex.length) tiers.exclude = ex;
    if (Object.keys(overrides).length) tiers.overrides = overrides;
    return tiers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forms, globalExclude, membershipModes, overrides, priceLabels, rungPriceLabels]);

  // Pool numbers = EPHEMERAL preview computed from the current FORM state
  // (server-side pure projection, live pools untouched). Real membership is
  // rewritten only by a per-tier save → applyTierConfigNow commit.
  //
  // The card footer count is driven by `poolsLive` (committed state) — what
  // routing will actually use after the next save — NOT by `pools` (the form
  // preview, which jumps on every keystroke). The preview pool is only shown
  // inside the detail modal, where its ephemeral nature is explicit.
  const loadPools = useCallback(async (modes?: Record<Tier, MembershipMode>) => {
    setPoolsLoadingMode('preview');
    try {
      const res = await api.previewTierPools(buildTiersPayload(modes));
      setPools(res.pools || {});
      if (res.membershipModes) {
        setMembershipModes({
          lite: res.membershipModes.lite === 'auto' ? 'auto' : 'manual',
          plus: res.membershipModes.plus === 'auto' ? 'auto' : 'manual',
          pro: res.membershipModes.pro === 'auto' ? 'auto' : 'manual',
          ultra: res.membershipModes.ultra === 'auto' ? 'auto' : 'manual',
        });
      }
      if (res.autoVerdicts) setAutoVerdicts(res.autoVerdicts);
      setPoolsAt(Date.now());
      setPoolsError(null);
    } catch (err: any) {
      setPoolsError(err?.message || 'error');
    } finally {
      setPoolsLoadingMode(null);
    }
  }, [buildTiersPayload]);

  /** Live (committed) pool snapshot — the registry's committed member projection after the last applyTierConfigNow. */
  const loadLivePools = useCallback(async () => {
    setPoolsLoadingMode('live');
    try {
      const res = await api.getLiveTierPools();
      setPoolsLive(res.pools || {});
      if (res.membershipModes) {
        setMembershipModes({
          lite: res.membershipModes.lite === 'auto' ? 'auto' : 'manual',
          plus: res.membershipModes.plus === 'auto' ? 'auto' : 'manual',
          pro: res.membershipModes.pro === 'auto' ? 'auto' : 'manual',
          ultra: res.membershipModes.ultra === 'auto' ? 'auto' : 'manual',
        });
      }
      if (res.autoVerdicts) setAutoVerdicts(res.autoVerdicts);
      setPoolsLiveAt(Date.now());
    } catch (err: any) {
      // Live endpoint is best-effort; preview endpoint already surfaces errors.
    } finally {
      setPoolsLoadingMode(null);
    }
  }, []);

  // Debounced live preview while editing the form.
  useEffect(() => {
    if (loading) return;
    const t = setTimeout(() => void loadPools(), 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forms, globalExclude, loading, membershipModes, overrides, priceLabels, rungPriceLabels]);

  // provider id → logo URL (OCR catalog view); logos are decorative, failures ignored
  const ensureLogos = useCallback(async () => {
    try {
      const res = await opencodeApi.listProviders();
      const map: Record<string, string> = {};
      for (const p of res?.providers || []) if (p.id && p.logo) map[p.id] = p.logo as string;
      setLogoMap(map);
    } catch {
      // decorative only
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const cfg = await api.getConfig();
        const tiers = cfg?.tiers || {};
        const committedForms = {
          lite: formFromPolicy(tiers.lite),
          plus: formFromPolicy(tiers.plus),
          pro: formFromPolicy(tiers.pro),
          ultra: formFromPolicy(tiers.ultra),
        };
        setCommitted(committedForms);
        // Fresh load discards any in-flight drafts (initial mount: no-ops).
        setDrafts({ lite: null, plus: null, pro: null, ultra: null });
        const ex = (tiers.exclude || []).join('\n');
        setGlobalExclude(ex);
        setCommittedExclude(ex);
        const modes = modesFromTiers(tiers);
        setMembershipModes(modes);
        const lbl = labelsFromTiers(tiers);
        setPriceLabels(lbl.labels);
        setRungPriceLabels(lbl.rungs);
        setOverrides(overridesFromTiers(tiers));
        await loadPools(modes);
        await loadLivePools();
        void ensureLogos();
        // Member-picker combos; non-blocking, a failure just leaves the list
        // empty (and ready=true so the picker can explain itself instead of
        // looking broken). The model catalog arrives through the shared hook.
        api
          .getCombos()
          .then((r) => setComboCatalog(r.combos || []))
          .catch(() => {})
          .finally(() => setComboCatalogReady(true));
      } catch (err: any) {
        toast.error(t('common.failed') + err.message);
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ─── edit/view mode + dirty tracking ─────────────────────── */

  /** Patch the edit-mode draft of one tier; no-op in view mode. Draft rows
   *  share structure with the committed form but every mutation path copies
   *  (spread) — so a draft can safely reference committed rows until edited. */
  const updateDraft = (tier: Tier, patch: Partial<TierPolicyForm>) =>
    setDrafts((prev) => (prev[tier] ? { ...prev, [tier]: { ...prev[tier]!, ...patch } } : prev));

  const patchDraftMembers = (tier: Tier, fn: (members: MemberRow[]) => MemberRow[]) =>
    setDrafts((prev) => {
      const d = prev[tier];
      return d ? { ...prev, [tier]: { ...d, members: fn(d.members) } } : prev;
    });

  /** Policy-equality signature: buildTierPolicy normalizes (trims patterns,
   *  drops empty weights/maps), so a draft that round-trips to the same
   *  policy JSON is NOT dirty (e.g. typing weight 1 = the default). */
  const policySig = (f: TierPolicyForm) => JSON.stringify(buildTierPolicy(f));
  const draftDirty = (tier: Tier) => drafts[tier] !== null && policySig(drafts[tier]!) !== policySig(committed[tier]);
  const excludeDirty = splitPatterns(globalExclude).join('\n') !== splitPatterns(committedExclude).join('\n');
  const isDirty = TIERS.some(({ key }) => draftDirty(key)) || excludeDirty;

  const startEdit = (tier: Tier) => {
    setDrafts((prev) => ({ ...prev, [tier]: committed[tier] }));
  };

  const cancelEdit = async (tier: Tier) => {
    if (draftDirty(tier)) {
      const meta = TIERS.find((x) => x.key === tier);
      const ok = await confirmDialog({
        title: t('tierPolicy.discardConfirmTitle'),
        description: t('tierPolicy.discardConfirmDesc', { tier: meta ? t(meta.labelKey) : tier }),
        danger: true,
        confirmLabel: t('tierPolicy.discardConfirmBtn'),
      });
      if (!ok) return;
    }
    setDrafts((prev) => ({ ...prev, [tier]: null }));
  };

  // Warn before closing / refreshing the tab while any draft is unsaved.
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  // Intercept in-app navigation while dirty. Sidebar links are plain anchors
  // (BrowserRouter has no useBlocker without a data router), so a capture-
  // phase click listener catches the intent before the router acts on it:
  // confirm first, navigate only on explicit "leave & discard".
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return;
      const anchor = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== '_self') return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#')) return;
      const url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      // Strip the router basename (vite base '/admin/') — navigate() re-adds it.
      const bare = import.meta.env.BASE_URL.replace(/\/$/, '');
      const path = bare && url.pathname.startsWith(`${bare}/`) ? url.pathname.slice(bare.length) : url.pathname;
      void confirmDialog({
        title: t('tierPolicy.leaveConfirmTitle'),
        description: t('tierPolicy.leaveConfirmDesc'),
        danger: true,
        confirmLabel: t('tierPolicy.leaveConfirmBtn'),
      }).then((ok) => {
        if (ok) navigate(path + url.search + url.hash);
      });
    };
    document.addEventListener('click', handler, true);
    return () => document.removeEventListener('click', handler, true);
  }, [isDirty, confirmDialog, navigate, t]);

  /* ─── member-list editing (draft-only; edit mode is the gate) ── */

  /** The ONE append path for both the picker and the quick-add popover.
   *  Rules match case-insensitively (glob), so duplicates are detected the
   *  same way: a duplicate is NOT appended — instead the EXISTING row is
   *  flashed and scrolled into view, so "re-adding" gives honest feedback
   *  instead of a silent twin. New rows append at the end and flash. */
  const appendMembers = (tier: Tier, patterns: string[]) => {
    const draft = drafts[tier];
    if (!draft) return;
    const clean = [...new Set(patterns.map((p) => p.trim()).filter(Boolean))];
    if (clean.length === 0) return;
    const current = draft.members;
    const members = [...current];
    let flashKey: string | null = null;
    for (const p of clean) {
      const dupIdx = members.findIndex((m) => m.pattern.toLowerCase() === p.toLowerCase());
      if (dupIdx >= 0) {
        // Duplicate: flash + scroll to the existing twin (occurrence-stable key, same as the row's React key).
        const occ = members.slice(0, dupIdx).filter((m) => m.pattern === members[dupIdx].pattern).length;
        flashKey = `${members[dupIdx].pattern}#${occ}`;
        continue;
      }
      members.push({ pattern: p, effortMap: {} });
      const occ = members.slice(0, -1).filter((m) => m.pattern === p).length;
      flashKey = `${p}#${occ}`;
    }
    if (members.length === current.length && !flashKey) return;
    updateDraft(tier, { members });
    if (flashKey) setFlash({ tier, key: flashKey });
  };

  /* ─── quick-add popover (wildcard bulk-add, combo-editor parity) ── */

  /** Registered model ids the quick-add preview matches against. Tiers save
   *  the PATTERN itself (backend `memberRuleMatch` re-evaluates it per
   *  request), so this list is a spot-check, never the payload. */
  const registeredModelIds = useMemo(
    () => gatewayModels.filter((m) => m.kind === 'model').map((m) => m.id),
    [gatewayModels],
  );

  /** Full id → human name for every model the catalog names distinctly (the
   *  one display rule behind modelOption — a def "name" that merely repeats
   *  the id is NOT stored, so a nameless row keeps showing its id instead of
   *  looking labelled). Powers the board's pool / matrix rows: the name leads,
   *  the id rides the tip (tier members keep showing their PATTERN inline —
   *  a glob has no single name, and the pattern is the config contract). */
  const modelNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const g of gatewayModels) {
      const dn = modelDisplayName(g.id, g.name);
      if (dn) map[g.id] = dn;
    }
    // A maintained model the routing pool withheld (hidden, takedown) is still
    // a board row: name it from the list the model list page shows.
    for (const m of maintainedData?.models ?? []) {
      const id = `${m.providerId}/${m.id}`;
      const dn = modelDisplayName(id, m.name);
      if (dn) map[id] = dn;
    }
    return map;
  }, [gatewayModels, maintainedData]);

  const quickMatch = useMemo(() => {
    const p = quickPattern.trim();
    if (!p) return null;
    const registered = new Set(registeredModelIds.map((id) => id.toLowerCase()));
    const isRegistered = (id: string) => registered.has(id.trim().toLowerCase());
    const hits = registeredModelIds.filter((id) => memberRuleMatch(p, id, isRegistered));
    const exists = quick
      ? forms[quick.tier].members.some((m) => m.pattern.toLowerCase() === p.toLowerCase())
      : false;
    return { hits, exists };
  }, [quickPattern, registeredModelIds, forms, quick]);

  const placeQuick = useCallback((tier: Tier) => {
    const el = quickBtnRefs.current[tier];
    setQuickPos(el ? positionDropdown(el, 340, 300) : null);
  }, []);

  const closeQuick = useCallback(() => {
    setQuick(null);
    setQuickPos(null);
    setQuickPattern('');
  }, []);

  const commitQuick = () => {
    if (!quick || !quickMatch || quickMatch.exists) return;
    appendMembers(quick.tier, [quickPattern.trim()]);
    closeQuick();
  };

  // Escape belongs to the popover while it is open — the shared Dialog's own
  // window listener would otherwise throw away the whole draft.
  useEffect(() => {
    if (!quick) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeQuick();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [quick, closeQuick]);

  // Re-anchor on reflow, dismiss on pointerdown outside trigger + panel (the
  // same pair of rules the Combobox popup applies to its own panel).
  useEffect(() => {
    if (!quick) return;
    const tier = quick.tier;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (quickPanelRef.current?.contains(target) || quickBtnRefs.current[tier]?.contains(target)) return;
      closeQuick();
    };
    const onReflow = () => placeQuick(tier);
    window.addEventListener('scroll', onReflow, true);
    window.addEventListener('resize', onReflow);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [quick, placeQuick, closeQuick]);

  useEffect(() => {
    if (quick) quickInputRef.current?.focus();
  }, [quick]);

  // One closing editor at a time: cancelling it must not strand its popover.
  useEffect(() => {
    if (!quick) return;
    if (drafts[quick.tier] === null) closeQuick();
  }, [drafts, quick, closeQuick]);

  // The add-row trigger is the widest thing in the trailing action column
  // (locale-dependent label), and the member rows reuse that measured width so
  // both columns end on the same x — the combo editor's `actionsW` rule.
  const editingTier = TIERS.find(({ key }) => drafts[key] !== null)?.key ?? null;
  useLayoutEffect(() => {
    const el = editingTier ? quickBtnRefs.current[editingTier] : null;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      const w = el.offsetWidth;
      if (w > 0) setQuickCellW(w);
      else raf = requestAnimationFrame(measure);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [editingTier]);

  const actionCellW = quickCellW ? `${quickCellW}px` : MEMBER_ACTIONS_W;

  /** Change a member rule's weight: ≥ 2 is stored; 1 / blank = default (not written). */
  const updateWeight = (tier: Tier, index: number, raw: string) => {
    const n = Math.round(Number(raw));
    patchDraftMembers(tier, (members) => {
      if (!members[index]) return members;
      const next = [...members];
      next[index] = { ...next[index] };
      if (!Number.isFinite(n) || n <= 1) delete next[index].weight;
      else next[index].weight = Math.min(n, MEMBER_WEIGHT_MAX);
      return next;
    });
  };

  /** Replace one row's match rule (pattern / exact id / `combo:` ref) while
   *  keeping its weight and thinking-level map. */
  const setMemberPattern = (tier: Tier, index: number, pattern: string) =>
    patchDraftMembers(tier, (members) => {
      if (!members[index] || !pattern || members[index].pattern === pattern) return members;
      const next = [...members];
      next[index] = { ...next[index], pattern };
      return next;
    });

  /** Every member of a tier paired with its REAL index (edit actions target
   *  that index; the list renders in config order). */
  const membersWithIndex = (tier: Tier, form: TierPolicyForm = forms[tier]) => form.members.map((m, idx) => ({ m, idx }));

  /** idx → effective chain position (weight desc, then list order) — mirrors the backend sort. */
  const chainPositions = (tier: Tier, form: TierPolicyForm = forms[tier]) => {
    const pos = new Map<number, number>();
    form.members
      .map((m, idx) => ({ m, idx }))
      .sort((a, b) => (b.m.weight ?? 1) - (a.m.weight ?? 1) || a.idx - b.idx)
      .forEach(({ idx }, n) => pos.set(idx, n + 1));
    return pos;
  };

  /** Every pickable member value: active combos first (a pick adds ONE
      `combo:<id>` rule — an indirection the backend expands at every commit
      point, so pools follow later combo edits), then registered models. Only
      real registrations may enter pools — virtual auto* ids and variant
      sibling ids are not registrations. */
  const memberOptionPool = (): ComboboxOption[] => {
    const comboOptions: ComboboxOption[] = comboCatalog
      .filter((c) => c.active !== false && c.disabled !== true)
      .map((c) => ({
        value: `combo:${c.id}`,
        label: c.id,
        icon: comboOptionIcon(),
        badge: t('tierPolicy.comboBadge'),
        badgeColor: 'var(--accent-violet)',
        meta: t('tierPolicy.comboMemberCount', { n: (c.members || []).filter((m) => m.registered).length }),
      }));
    // No tier meta in this picker: it composes THIS tier's rules, so a
    // model's memberships elsewhere are noise, not a decision input.
    // A member rule's pattern IS the model id (it may also be a hand-written
    // glob), so the picker is config-bound: the id stays on the trigger while
    // the name leads the panel row.
    const modelOptions = buildModelOptions(gatewayModels, {
      t,
      kinds: ['model'],
      configBound: true,
      meta: 'none',
    });
    return [...comboOptions, ...modelOptions];
  };

  /** Options for ONE row's picker. A rule is a pattern (glob / substring /
   *  exact id) or a `combo:` ref, so its current value may not exist in the
   *  catalog at all — it is always (re)injected as the first option, or the
   *  trigger would render the row as empty. Values claimed by OTHER rows stay
   *  hidden, so a pick can never create a duplicate. */
  const memberRowOptions = (pool: ComboboxOption[], tier: Tier, index: number): ComboboxOption[] => {
    const self = forms[tier].members[index]?.pattern ?? '';
    const usedElsewhere = new Set(
      forms[tier].members.filter((_, j) => j !== index).map((m) => m.pattern)
    );
    const options = pool.filter((o) => !usedElsewhere.has(o.value));
    if (self && !options.some((o) => o.value === self)) {
      options.unshift(
        self.startsWith('combo:')
          ? { value: self, label: self.slice('combo:'.length), icon: comboOptionIcon(), badge: t('tierPolicy.comboBadge'), badgeColor: 'var(--accent-violet)' }
          : { value: self, label: self }
      );
    }
    return options;
  };

  /** Declared thinking levels the gateway can actually serve for one member
   *  rule. A rule is a PATTERN (glob / substring, ADR-0003) or a `combo:` ref,
   *  so the honest answer is the UNION over every registered model it claims —
   *  offering a level none of them declares would just be clamped straight back
   *  by `downgradeReasoning`. `undefined` = the rule claims no registered model
   *  yet (typo, unsaved combo, model not booted): keep the full ladder rather
   *  than lock the operator out of a rule the registry may still resolve. */
  const effortLevelsForPattern = (pattern: string): string[] | undefined => {
    const raw = pattern.trim();
    if (!raw) return undefined;
    const combo = raw.startsWith('combo:') ? comboCatalog.find((c) => `combo:${c.id}` === raw) : undefined;
    // A rule is a PATTERN (glob / substring) or a `combo:` ref. The match uses
    // the shared member-rule semantics — including the full-id exact pin — so a
    // registered full id resolves to ITS model only, never to a longer sibling.
    const registered = new Set(gatewayModels.filter((g) => g.kind === 'model').map((g) => g.id.toLowerCase()));
    const claimed = combo
      ? combo.members
          .filter((m) => m.registered)
          .map((m) => gatewayModels.find((g) => g.id === m.id))
          .filter((m): m is GatewayModelRow => m !== undefined)
      : gatewayModels.filter((m) => m.kind === 'model' && memberRuleMatch(raw, m.id, (id) => registered.has(id.toLowerCase())));
    if (claimed.length === 0) return undefined;
    const declared = new Set<string>();
    for (const m of claimed) for (const lvl of m.efforts ?? []) declared.add(lvl);
    return EFFORT_LEVELS.filter((lvl) => declared.has(lvl));
  };

  const removeMember = (tier: Tier, index: number) =>
    patchDraftMembers(tier, (members) => members.filter((_, i) => i !== index));

  /** Clear ALL member rules of one tier (draft-only, like removeMember):
      useful as a "reset this tier" action. Still requires Save to commit —
      the empty list IS the intent (explicit `[]` clears the tier's pool). */
  const clearMembers = async (tier: Tier) => {
    if (!drafts[tier] || drafts[tier]!.members.length === 0) return;
    const meta = TIERS.find((x) => x.key === tier);
    const ok = await confirmDialog({
      title: t('tierPolicy.clearMembersConfirmTitle', { tier: meta ? t(meta.labelKey) : tier }),
      description: t('tierPolicy.clearMembersConfirmDesc'),
      danger: true,
      confirmLabel: t('tierPolicy.clearMembers'),
    });
    if (!ok) return;
    updateDraft(tier, { members: [] });
  };

  const moveMember = (tier: Tier, index: number, dir: -1 | 1) =>
    patchDraftMembers(tier, (members) => {
      const to = index + dir;
      if (to < 0 || to >= members.length) return members;
      const next = [...members];
      [next[index], next[to]] = [next[to], next[index]];
      return next;
    });

  const reorderMember = (tier: Tier, from: number, to: number) =>
    patchDraftMembers(tier, (members) => {
      if (from === to || to < 0 || to >= members.length) return members;
      const next = [...members];
      const [row] = next.splice(from, 1);
      next.splice(to, 0, row);
      return next;
    });

  const moveMemberTop = (tier: Tier, index: number) =>
    patchDraftMembers(tier, (members) => {
      if (index <= 0) return members;
      const next = [...members];
      const [row] = next.splice(index, 1);
      next.unshift(row);
      return next;
    });

  /* ─── pointer drag-sort (shared use-drag-sort) ───────────── */

  const { startDrag } = useDragSort((group, fromKey, toKey) => {
    const tier = group as Tier;
    patchDraftMembers(tier, (members) => {
      const keys = memberRowKeys(members);
      const from = keys.indexOf(fromKey);
      const to = keys.indexOf(toKey);
      if (from < 0 || to < 0 || from === to) return members;
      const next = [...members];
      const [row] = next.splice(from, 1);
      next.splice(to, 0, row!);
      return next;
    });
  });

  // Flash feedback: after the (possibly batched) add/filter render, scroll
  // the flashed row into view and let the one-shot animation fade it out.
  useEffect(() => {
    if (!flash) return;
    const el = listRefs.current[flash.tier]?.querySelector<HTMLElement>(`[data-mkey="${CSS.escape(flash.key)}"]`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const timer = setTimeout(() => setFlash(null), 1400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flash]);

  const updateEffortMap = (tier: Tier, index: number, level: string, value: string) =>
    patchDraftMembers(tier, (members) => {
      if (!members[index]) return members;
      const next = [...members];
      next[index] = { ...next[index], effortMap: setMappedLevel(next[index].effortMap, level, value) };
      return next;
    });

  const clearEffortMap = (tier: Tier, index: number) =>
    patchDraftMembers(tier, (members) => {
      if (!members[index]) return members;
      const next = [...members];
      next[index] = { ...next[index], effortMap: {} };
      return next;
    });

  /** Fill a thinking FLOOR as effortMap rows: every client level BELOW the
   *  chosen minimum maps to it; at-or-above levels keep their existing
   *  mapping (untouched = the operator's own table wins). Choosing a level
   *  also clears the `none` row's passthrough (none → min) — that is the
   *  whole point of a floor. Re-picking a LOWER minimum does not un-map
   *  higher rows; "Clear all mappings" resets. */
  const applyMinEffort = (tier: Tier, index: number, raw: string) => {
    if (!(EFFORT_LEVELS as readonly string[]).includes(raw)) return;
    const min = raw as ReasoningEffort;
    const minRank = EFFORT_LEVELS.indexOf(min);
    patchDraftMembers(tier, (members) => {
      if (!members[index]) return members;
      const next = [...members];
      const row = { ...next[index] };
      const map = { ...row.effortMap };
      for (const lvl of EFFORT_LEVELS) {
        if (EFFORT_LEVELS.indexOf(lvl) < minRank) map[lvl] = min;
      }
      row.effortMap = map;
      next[index] = row;
      return next;
    });
  };

  /** One real minimal completion through the production pipeline, pinned to
   * the tier via the auto-<tier> virtual entry — the same force_tier path a
   * client's request takes. Only the SELECTED member (default credential / round-robin
   * pick) is exercised, never the whole pool; an empty tier lands on its
   * degraded fallback model, which modelUsed surfaces verbatim. Precondition
   * failures (unknown tier) localize via the reasonCode. */
  const handleTierTest = useCallback(
    async (tier: Tier) => {
      if (testingTiers.has(tier)) return;
      setTestingTiers((prev) => {
        const next = new Set(prev);
        next.add(tier);
        return next;
      });
      try {
        const res = await api.testTier(tier);
        setTierTests((prev) => ({ ...prev, [tier]: res }));
        if (res.ok) {
          const base = t('tierPolicy.testOk', { tier, model: res.modelUsed || '—', n: fmtLatency(res.latencyMs ?? NaN) });
          toast.success(
            res.failoverOccurred && res.failoverPath?.length
              ? base + t('tierPolicy.testOkFailover', { path: res.failoverPath.join(' → ') })
              : base
          );
        } else {
          toast.error(t('tierPolicy.testFailed', { tier, error: res.error || `HTTP ${res.httpStatus ?? '?'}` }));
        }
      } catch (err: any) {
        const failMsg = err?.reasonCode === 'unknown_tier' ? t('tierPolicy.testUnknownTier') : err?.message || String(err);
        const failed: TierTestResult = { status: 'ok', ok: false, tier, error: failMsg };
        setTierTests((prev) => ({ ...prev, [tier]: failed }));
        toast.error(t('tierPolicy.testFailed', { tier, error: failMsg }));
      } finally {
        setTestingTiers((prev) => {
          const next = new Set(prev);
          next.delete(tier);
          return next;
        });
      }
    },
    [t, toast, testingTiers]
  );

  /** Save ONE tier only: merge over the LATEST disk state so other tiers'
   *  edit drafts are never committed by a single-tier save. On success the
   *  draft becomes the committed baseline and the card flips back to view
   *  mode; the global denylist riding along in the same payload is baseline'd
   *  too (its own dirty flag clears as well). */
  const doSaveTier = async (tier: Tier) => {
    setSavingTier(tier);
    try {
      const latest = await api.getConfig();
      const tiersPayload: Record<string, unknown> = { ...(latest?.tiers || {}) };
      const previous = (latest?.tiers?.[tier] ?? {}) as Record<string, unknown>;
      const mode = previous.membershipMode === 'auto' || previous.membershipMode === 'manual'
        ? previous.membershipMode
        : membershipModes[tier];
      // Auto membership is projected, not edited. Persist the strategy and
      // leave the dormant member list exactly as it is on disk.
      tiersPayload[tier] = mode === 'auto'
        ? { ...previous, membershipMode: 'auto', selection: (drafts[tier] ?? committed[tier]).selection }
        : {
            ...buildTierPolicy(drafts[tier] ?? committed[tier]),
            membershipMode: mode,
          };
      const ex = splitPatterns(globalExclude);
      if (ex.length) tiersPayload.exclude = ex;
      else delete tiersPayload.exclude;
      await api.saveConfig({ tiers: tiersPayload });
      const meta = TIERS.find((x) => x.key === tier);
      toast.success(t('tierPolicy.savedTier', { tier: meta ? t(meta.labelKey) : tier }));
      setSaveWarnings(null);
      // Commit: draft → baseline, card back to view mode.
      setCommitted((prev) => (drafts[tier] ? { ...prev, [tier]: drafts[tier]! } : prev));
      setDrafts((prev) => ({ ...prev, [tier]: null }));
      setCommittedExclude(globalExclude);
      await loadPools();
      await loadLivePools();
    } catch (err: any) {
      toast.error(t('common.saveFailed') + err.message);
    } finally {
      setSavingTier(null);
    }
  };

  const runCheck = async (): Promise<any[]> => {
    try {
      // Dry-run check first (overlap / orphan warnings, non-blocking).
      const check = await api.checkTiers(buildTiersPayload());
      return check?.warnings || [];
    } catch {
      // The check endpoint is best-effort — never block saving on it.
      return [];
    }
  };

  const saveTier = async (tier: Tier) => {
    setSavingTier(tier);
    // An auto save changes selection only; dormant member patterns are not
    // routing rules, so the orphan/overlap check would warn about a list
    // routing does not read.
    const warnings = membershipModes[tier] === 'auto' ? [] : await runCheck();
    setSavingTier(null);
    if (warnings.length > 0) {
      setPendingSaveTier(tier);
      setSaveWarnings(warnings);
      return;
    }
    await doSaveTier(tier);
  };

  const openPoolModal = (tier: Tier) => {
    setPoolModalTier(tier);
    setPoolFilter('');
    setPoolMode('preview');
    void loadPools();
    void loadLivePools();
    ensureLogos();
  };

  const persistAutoExclude = async (nextExclude: string) => {
    const latest = await api.getConfig();
    const tiersPayload: Record<string, unknown> = { ...(latest?.tiers || {}) };
    const ex = splitPatterns(nextExclude);
    if (ex.length) tiersPayload.exclude = ex;
    else delete tiersPayload.exclude;
    await api.saveConfig({ tiers: tiersPayload });
    setCommittedExclude(nextExclude);
    await loadPools();
    await loadLivePools();
  };

  /** Add a model to the GLOBAL denylist (exact id) — writes tiers.exclude (its own field). */
  const addToExclude = (modelId: string) => {
    setGlobalExclude((prev) => {
      const lines = splitPatterns(prev);
      if (lines.includes(modelId)) return prev;
      const next = [...lines, modelId].join('\n');
      if (anyAuto) {
        void persistAutoExclude(next).catch((err: any) => toast.error(t('common.saveFailed') + (err?.message || String(err))));
      }
      return next;
    });
    // Intentionally keep the pool modal open so the user can batch-exclude multiple models
    // without re-opening it. The model disappears from the candidate list and reappears
    // in the "excluded by policy" section below — both visible in the same view.
    toast.success(t(anyAuto ? 'tierPolicy.addedToExcludeAuto' : 'tierPolicy.addedToExclude'));
  };

  /** One tick of the membership table, saved immediately. An AUTO rung writes
   *  `tiers.overrides` — the model's auto rungs become exactly what the live
   *  pools show after the tick — so a model the policy never admitted, or put
   *  in the wrong rungs, can be assigned by hand and handed back later. A
   *  MANUAL rung adds / removes an exact-id rule in that rung's member list. */
  const setModelTier = async (modelId: string, tier: BoardTier, next: boolean) => {
    if (drafts[tier] !== null) {
      toast.error(t('tierPolicy.assignBusyEdit'));
      return;
    }
    setBusyModelId(modelId);
    try {
      const latest = await api.getConfig();
      const tiersPayload: Record<string, any> = { ...(latest?.tiers || {}) };
      let nextOverrides: Record<string, BoardTier[]> = { ...(tiersPayload.overrides || {}) };
      let updated: TierPolicyForm | null = null;
      if (membershipModes[tier] === 'auto') {
        const ticked = BOARD_TIERS.filter((x) => membershipModes[x] === 'auto' && rankInPool(poolsLive[x], modelId) !== undefined);
        nextOverrides = overridesAfterTick(nextOverrides, modelId, tier, next, ticked);
      } else {
        updated = formFromPolicy(latest?.tiers?.[tier]);
        const isExact = (m: MemberRow) => m.pattern.toLowerCase() === modelId.toLowerCase();
        updated.members = next
          ? (updated.members.some(isExact) ? updated.members : [...updated.members, { pattern: modelId, effortMap: {} }])
          : updated.members.filter((m) => !isExact(m));
        tiersPayload[tier] = { ...tiersPayload[tier], ...buildTierPolicy(updated), membershipMode: 'manual' };
      }
      if (Object.keys(nextOverrides).length) tiersPayload.overrides = nextOverrides;
      else delete tiersPayload.overrides;
      await api.saveConfig({ tiers: tiersPayload });
      setOverrides(nextOverrides);
      const committedForm = updated;
      if (committedForm) setCommitted((prev) => ({ ...prev, [tier]: committedForm }));
      const meta = TIERS.find((x) => x.key === tier);
      toast.success(t(next ? 'tierPolicy.assignAdded' : 'tierPolicy.assignRemoved', {
        id: modelId,
        tier: meta ? t(meta.labelKey) : tier,
      }));
      await loadPools();
      await loadLivePools();
    } catch (err: any) {
      toast.error(t('common.saveFailed') + (err?.message || String(err)));
    } finally {
      setBusyModelId(null);
    }
  };

  /** Drop a model's override: its auto rungs go back to the declared policy. */
  const restoreModelAuto = async (modelId: string) => {
    setBusyModelId(modelId);
    try {
      const latest = await api.getConfig();
      const tiersPayload: Record<string, any> = { ...(latest?.tiers || {}) };
      const nextOverrides: Record<string, BoardTier[]> = { ...(tiersPayload.overrides || {}) };
      const key = overrideKeyOf(nextOverrides, modelId);
      if (key === undefined) return;
      delete nextOverrides[key];
      // An omitted `overrides` keeps what is on disk, so the last entry has to
      // be cleared with an explicit null (same rule as priceLabels).
      if (Object.keys(nextOverrides).length) tiersPayload.overrides = nextOverrides;
      else tiersPayload.overrides = null;
      await api.saveConfig({ tiers: tiersPayload });
      setOverrides(nextOverrides);
      toast.success(t('tierPolicy.assignRestored', { id: modelId }));
      await loadPools();
      await loadLivePools();
    } catch (err: any) {
      toast.error(t('common.saveFailed') + (err?.message || String(err)));
    } finally {
      setBusyModelId(null);
    }
  };

  /** Remove a model from the GLOBAL denylist — restores it to whatever pools its member lists claim (still callable by id regardless). */
  const removeFromExclude = (modelId: string) => {
    setGlobalExclude((prev) => {
      const lines = splitPatterns(prev).filter((x) => x !== modelId);
      const next = lines.join('\n');
      if (anyAuto) {
        void persistAutoExclude(next).catch((err: any) => toast.error(t('common.saveFailed') + (err?.message || String(err))));
      }
      return next;
    });
    toast.success(t(anyAuto ? 'tierPolicy.removedFromExcludeAuto' : 'tierPolicy.removedFromExclude'));
  };

  const applyLoadedTiers = (tiers: any) => {
    const committedForms = {
      lite: formFromPolicy(tiers.lite),
      plus: formFromPolicy(tiers.plus),
      pro: formFromPolicy(tiers.pro),
      ultra: formFromPolicy(tiers.ultra),
    };
    setCommitted(committedForms);
    setDrafts({ lite: null, plus: null, pro: null, ultra: null });
    const ex = (tiers.exclude || []).join('\n');
    setGlobalExclude(ex);
    setCommittedExclude(ex);
    setMembershipModes(modesFromTiers(tiers));
    const lbl = labelsFromTiers(tiers);
    setPriceLabels(lbl.labels);
    setRungPriceLabels(lbl.rungs);
    setOverrides(overridesFromTiers(tiers));
  };

  /** Save the price-label dialog. `null` fields are sent explicitly so the
   *  backend resets them to factory (omitting would keep the disk value). */
  const savePriceLabels = async (
    labels: PriceLabel[] | null,
    rungLabels: Record<PriceLabelTier, string[] | null>,
  ) => {
    setSavingPriceLabels(true);
    try {
      const latest = await api.getConfig();
      const tiersPayload: Record<string, unknown> = { ...(latest?.tiers || {}) };
      tiersPayload.priceLabels = labels;
      for (const key of TIER_KEYS) {
        const previous = (tiersPayload[key] ?? {}) as Record<string, unknown>;
        tiersPayload[key] = { ...previous, autoPriceLabels: rungLabels[key] };
      }
      await api.saveConfig({ tiers: tiersPayload });
      setPriceLabels(labels);
      setRungPriceLabels({ ...rungLabels });
      setPriceLabelsOpen(false);
      toast.success(t('tierPolicy.priceLabelsSaved'));
      await loadPools();
      await loadLivePools();
    } catch (err: any) {
      toast.error(t('common.saveFailed') + (err?.message || String(err)));
    } finally {
      setSavingPriceLabels(false);
    }
  };

  const switchMembershipMode = async (tier: Tier, next: MembershipMode) => {
    if (next === membershipModes[tier] || modeSwitching) return;
    const meta = TIERS.find((x) => x.key === tier);
    const tierLabel = meta ? t(meta.labelKey) : tier;
    // The switch never writes members: a saved list (if any) becomes the rung's
    // manual list, an absent one leaves the rung empty until the membership
    // table ticks models into it.
    const dormant = committed[tier].members.length;
    const ok = await confirmDialog({
      title: t(next === 'manual' ? 'tierPolicy.switchToManualTitle' : 'tierPolicy.switchToAutoTitle', { tier: tierLabel }),
      description: t(
        next === 'manual'
          ? (dormant > 0 ? 'tierPolicy.switchToManualDesc' : 'tierPolicy.switchToManualEmpty')
          : 'tierPolicy.switchToAutoDesc',
        { tier: tierLabel },
      ),
    });
    if (!ok) return;
    setModeSwitching(tier);
    try {
      const res = await api.setTierMembershipMode(tier, next);
      const cfg = await api.getConfig();
      applyLoadedTiers((res.tiers && typeof res.tiers === 'object' ? res.tiers : cfg?.tiers) || {});
      toast.success(t(next === 'auto' ? 'tierPolicy.switchedToAuto' : 'tierPolicy.switchedToManual', { tier: tierLabel }));
      const latestTiers = (res.tiers && typeof res.tiers === 'object' ? res.tiers : cfg?.tiers) || {};
      const preview = await api.previewTierPools(latestTiers);
      setPools(preview.pools || {});
      if (preview.autoVerdicts) setAutoVerdicts(preview.autoVerdicts);
      if (preview.membershipModes) setMembershipModes(modesFromTiers(latestTiers));
      setPoolsAt(Date.now());
      await loadLivePools();
    } catch (err: any) {
      toast.error(t('common.saveFailed') + (err?.message || String(err)));
    } finally {
      setModeSwitching(null);
    }
  };

  const recomputeAutoPools = async () => {
    if (recomputing) return;
    setRecomputing(true);
    try {
      await api.recomputeTierPools();
      await loadPools();
      await loadLivePools();
      toast.success(t('tierPolicy.recomputed'));
    } catch (err: any) {
      toast.error(t('common.failed') + (err?.message || String(err)));
    } finally {
      setRecomputing(false);
    }
  };

  const labelStyle = { fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)', display: 'block', marginBottom: '6px' } as const;

  const modalTierMeta = poolModalTier ? TIERS.find((x) => x.key === poolModalTier) : undefined;
  const boardModelIds = useMemo(
    () => (maintainedData?.models ?? []).filter((m) => !m.providerDisabled).map((m) => `${m.providerId}/${m.id}`),
    [maintainedData],
  );
  // Committed member patterns per rung: the membership table locks a manual
  // rung's tick when only a glob / combo rule claims the model.
  const memberPatterns = useMemo(
    () => Object.fromEntries(TIER_KEYS.map((key) => [key, committed[key].members.map((m) => m.pattern)])) as Record<Tier, string[]>,
    [committed],
  );
  const modalPoolSet = poolModalTier ? (poolMode === 'live' ? poolsLive[poolModalTier] : pools[poolModalTier]) : undefined;
  const modalPool = modalPoolSet;
  const modalStrategy: SelectionStrategy = poolModalTier ? forms[poolModalTier].selection : 'priority';
  const modalTotalWeight = modalPool?.pool.reduce((s, m) => s + m.weight, 0) ?? 0;
  const modalQ = poolFilter.trim().toLowerCase();
  // Search matches the id, the provider and the name the row now leads with,
  // so filtering by either spelling finds the same row.
  const modalVisiblePool =
    modalPool?.pool.filter((m) => !modalQ || m.id.toLowerCase().includes(modalQ) || m.provider.toLowerCase().includes(modalQ) || (modelNames[m.id] ?? '').toLowerCase().includes(modalQ)) ?? [];
  const modalVisibleExcluded = modalPool?.excluded.filter((e) => !modalQ || e.id.toLowerCase().includes(modalQ)) ?? [];

  // Virtual scroll: row height is fixed (every pool row pins its height to ROW_H).
  // 50+ row pools would otherwise mount ~50 logos + buttons; viewport render
  // keeps DOM work proportional to visible rows regardless of pool size.
  //
  // Layout (C-style pure flow, no sticky): list-header sits above the scroll
  // container, status bar below it — both are flex-shrink:0 siblings of the
  // scroll container, never overlap rows, never need to reserve pixel space.
  // 44 (not 38): the 26px exclude button needs ~8px of visible air above/below —
  // at 38 the content box (25px) is SMALLER than the button, which read as the
  // button being stuffed to the row edges ("not centered"). Also the
  // virtualization unit: padTop/padBottom and scroll math derive from it.
  const ROW_H = 44;
  const OVERSCAN = 10;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setViewportH(el.clientHeight);
    setScrollTop(0); // fresh container = fresh scroll position
    const ro = new ResizeObserver(() => setViewportH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [poolModalTier]); // reset when modal opens (different tier)
  const virtual = useMemo(() => {
    const total = modalVisiblePool.length;
    if (viewportH === 0) return { start: 0, end: total, total, padTop: 0, padBottom: 0 };
    const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
    const visibleRows = Math.max(1, Math.ceil(viewportH / ROW_H)) + OVERSCAN * 2;
    const end = Math.min(total, start + visibleRows);
    return { start, end, total, padTop: start * ROW_H, padBottom: (total - end) * ROW_H };
  }, [modalVisiblePool.length, scrollTop, viewportH]);

  return (
    <div className="tiers-page">
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            <Zap size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('tierPolicy.title')}</span>
          </div>
          {anyAuto && (
            <div className="tiers-head-notes">
              <button
                type="button"
                className="tiers-head-note"
                data-testid="tiers-auto-rules-open"
                onClick={() => setAutoNotesFocus('rules')}
              >
                {t('tierPolicy.autoRulesTitle')}
              </button>
              {autoVerdicts.some((v) => !v.admitted) && (
                <button
                  type="button"
                  className="tiers-head-note"
                  data-testid="tiers-auto-excluded-open"
                  onClick={() => setAutoNotesFocus('excluded')}
                >
                  {t('tierPolicy.autoExcludedTitle', { n: autoVerdicts.filter((v) => !v.admitted).length })}
                </button>
              )}
            </div>
          )}
          {/* Tier chips: the page's tier INDEX. A click only scrolls the grid
              to that tier's card — editing and pool detail stay on the card. */}
          <div className="tiers-head-actions">
            <button
              type="button"
              className="btn"
              data-testid="tiers-matrix-open"
              disabled={loading || !catalogReady}
              onClick={() => setMatrixOpen({ filter: 'all' })}
            >
              <span>{t('tierPolicy.matrixTitle')}</span>
              <span className="chip-count" aria-hidden>{boardModelIds.length}</span>
            </button>
            <button
              className="btn"
              data-testid="tiers-price-labels-open"
              disabled={loading}
              onClick={() => setPriceLabelsOpen(true)}
            >
              <Tags size={ICON_SIZE['sm']} />
              <span>{t('tierPolicy.priceLabelsBtn')}</span>
              <span className="chip-count" aria-hidden>{effectivePriceLabels.length + 2}</span>
            </button>
            {/* Always rendered: a mode flip under the page (or a save elsewhere)
                must never make the entry vanish. Recompute rebuilds the direct
                pool — catalog facts and pricing — whether or not a rung is auto. */}
            <button
              className="btn"
              disabled={loading || modeSwitching !== null || recomputing}
              data-tip={t('tierPolicy.recomputeHint')}
              onClick={() => void recomputeAutoPools()}
            >
              <RefreshCw size={ICON_SIZE['sm']} />
              <span>{t('tierPolicy.recomputeBtn')}</span>
            </button>
            {TIERS.map(({ key: navTier, labelKey: navLabel, icon: NavIcon, color: navColor }) => (
              <button
                key={navTier}
                className="btn"
                style={{ color: navColor, flexShrink: 0 }}
                disabled={loading}
                title={t('tierPolicy.chipLocateHint')}
                onClick={() => {
                  document.getElementById(`tier-card-${navTier}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
              >
                <NavIcon size={ICON_SIZE['sm']} />
                <span>{t(navLabel)}</span>
              </button>
            ))}
          </div>
        </div>
        {/* Saving is per-card: each tier card carries its own edit →
            save/cancel cycle. An auto rung edits selection only; its members
            stay the projected pool. */}
        {anyAuto && gatewayModels.length === 0 && catalogReady && (
          <div style={{ marginTop: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
            {t('tierPolicy.autoEmptyNoModels')}
          </div>
        )}
      </div>

      {/* The board is the page's INTERNAL scroll region: the header stays
          put, and the four cards scroll in this region. The membership map
          opens in a drawer. Columns skip the 3-up
          wrap (Ultra falling below the fold on 1920) — 1 / 2×2 / 4. */}
      <div className="tiers-board" data-testid="tiers-board">
      <div className="tiers-board-grid">
        {TIERS.map(({ key: tier, labelKey, descKey, icon: Icon, color }) => {
          const isEditing = drafts[tier] !== null;
          const testRes = tierTests[tier];
          const isTesting = testingTiers.has(tier);
          // Tier title: ONE source for both surfaces — the view card's header
          // row and the edit Dialog's title slot. A <span> (not <div>) so it
          // stays valid inside the Dialog's <h3>. `editing` only gates the
          // unsaved badge, which belongs to the edit surface.
          const tierTitleEl = (editing: boolean) => (
            <span style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', color, minWidth: 0 }}>
              <Icon size={ICON_SIZE['md']} />
              <span>{t(labelKey)}</span>
              {/* Dirty marker: only exists while the card is in edit mode
                  with a draft that differs from the committed policy —
                  the unsaved state is always visible at its source. */}
              {editing && draftDirty(tier) && (
                <span
                  style={{
                    fontSize: 'var(--text-2xs)',
                    fontWeight: 'var(--font-semibold)',
                    padding: '1px 7px',
                    borderRadius: 999,
                    flexShrink: 0,
                    color: 'var(--accent-amber, var(--accent))',
                    border: '1px solid color-mix(in srgb, var(--accent-amber, var(--accent)) 45%, transparent)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {t('tierPolicy.unsavedBadge')}
                </span>
              )}
            </span>
          );
          // ONE card-body renderer for BOTH surfaces: the grid cell always
          // renders the read-only committed view (`editing = false`), and the
          // edit surface is the SAME tree rendered into the <Dialog>
          // (`editing = true`). Rendering a separate edit tree out of the grid
          // used to remove the tier's card while its dialog was open, so the
          // remaining cards reflowed into the vacated column on every open /
          // close; keeping the view card in place keeps the grid stable.
          const renderCard = (editing: boolean) => {
          const f = editing ? drafts[tier] ?? committed[tier] : committed[tier];
          const pos = chainPositions(tier, f);
          // One catalog pool per card; the add-row hides claimed values while
          // each row's own picker hides only what OTHER rows claim.
          const memberPool = memberOptionPool();
          const pickOptions = memberPool.filter((o) => !f.members.some((m) => m.pattern === o.value));
          // Card footer pool numbers are mode-dependent: VIEW mode shows the
          // COMMITTED (live) projection — the single source of truth for what
          // routing uses; EDIT mode shows the ephemeral preview computed from
          // the draft ("what would happen if I saved now"). The preview's
          // ephemeral nature stays explicit in the detail modal.
          const poolInfo = editing ? pools[tier] ?? poolsLive[tier] : poolsLive[tier] ?? pools[tier];
          const autoMode = tierIsAuto(tier);
          const cardEl = (
            <div
              // The scroll-anchor id belongs to the grid card only; a second
              // copy inside the dialog would duplicate it.
              id={editing ? undefined : `tier-card-${tier}`}
              className={editing ? undefined : 'tier-policy-card'}
              style={{
                // Dialog mode strips the card chrome: the shared <Dialog>
                // owns the surface (bg / border / shadow / padding / scroll
                // cap), so what remains here is the bare editing body.
                ...(editing
                  ? { minWidth: 0 }
                  : {
                      background: 'var(--card-bg)',
                      border: '1px solid var(--card-border)',
                      // Tier identity: 2px accent top bar + border lightly tinted with
                      // the tier color — separates adjacent cards and makes each
                      // tier's silhouette self-identifying at a glance.
                      borderTop: `2px solid ${color}`,
                      borderColor: `color-mix(in srgb, ${color} 25%, var(--card-border))`,
                      borderRadius: '10px',
                      boxShadow: '0 1px 3px rgba(0, 0, 0, 0.12)',
                      padding: '12px 14px',
                    }),
                display: 'flex',
                flexDirection: 'column',
                gap: editing ? '14px' : '8px',
              }}
            >
              {/* Header row exists only on the view card — the edit Dialog
                  carries the title in its own chrome. */}
              {!editing && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                {tierTitleEl(editing)}
                {/* Mode switch sits immediately left of Test. Both labels live
                    inside the pill. The cluster wraps under the title when the
                    card is too narrow for title + switch + Test/Edit. */}
                <div style={{ marginLeft: 'auto', display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
                  <MembershipModeSwitch
                    value={membershipModes[tier]}
                    disabled={loading || modeSwitching !== null}
                    autoLabel={t('tierPolicy.membershipAuto')}
                    manualLabel={t('tierPolicy.membershipManual')}
                    autoHint={t('tierPolicy.membershipAutoHint')}
                    manualHint={t('tierPolicy.membershipManualHint')}
                    groupLabel={t('tierPolicy.membershipMode')}
                    onChange={(mode) => void switchMembershipMode(tier, mode)}
                  />
                  {/* Dialog mode: commit actions move to the footer bar
                      (modal convention) — the header carries only the title
                      and the unsaved badge. */}
                  {!editing && (
                    <>
                      {testRes && (
                        <span
                          style={{
                            alignSelf: 'center',
                            fontFamily: FONT_MONO,
                            fontSize: 'var(--text-2xs)',
                            whiteSpace: 'nowrap',
                            color: testRes.ok ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                          }}
                          title={
                            testRes.ok
                              ? `${testRes.modelUsed || '—'}${
                                  testRes.failoverOccurred && testRes.failoverPath?.length
                                    ? ` (${testRes.failoverPath.join(' → ')})`
                                    : ''
                                }${testRes.servedCredentialPrefix ? ` · ${testRes.servedCredentialPrefix}` : ''} — ${testRes.latencyMs ?? 0} ms`
                              : testRes.error
                          }
                        >
                          {testRes.ok ? `✓${fmtLatency(testRes.latencyMs ?? NaN)}` : '✗'}
                        </span>
                      )}
                      <button
                        className="btn"
                        style={{ minWidth: '82px', flexShrink: 0 }}
                        title={t('tierPolicy.testBtnHint')}
                        disabled={isTesting}
                        onClick={() => void handleTierTest(tier)}
                      >
                        {isTesting ? <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Activity size={ICON_SIZE['sm']} />}
                        <span>{t('tierPolicy.testBtn')}</span>
                      </button>
                      <button
                        className="btn btn-primary"
                        style={{ minWidth: '82px', flexShrink: 0 }}
                        disabled={loading}
                        onClick={() => startEdit(tier)}
                      >
                        <Pencil size={ICON_SIZE['sm']} />
                        <span>{t(autoMode ? 'tierPolicy.editStrategyBtn' : 'tierPolicy.editBtn')}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
              )}

              {/* Full description, wrapped — never truncated: the tier's role
                  is the operator's primary orientation cue, and a clipped tail
                  reads as missing copy at narrow card widths. */}
              <div
                data-tip={t(descKey)}
                style={{
                  fontSize: 'var(--text-sm)',
                  color: 'var(--text-dim)',
                  lineHeight: 'var(--leading-snug)',
                  // Pull up against the view card's header row, but NEVER in
                  // the edit dialog: there this is the scroll body's first
                  // child, and a negative margin pushes the first line above
                  // the padding box where `overflow: auto` clips it — the
                  // beheaded-line bug.
                  marginTop: editing ? '0px' : '-4px',
                  ...(editing
                    ? {}
                    : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }),
                }}
              >
                {t(descKey)}
              </div>

              {/* Selection strategy (weight comes from the member rules) —
                  above the members list, matching the combo editor's order. */}
              <div>
                {editing ? (
                <>
                <label style={labelStyle}>{t('tierPolicy.selection')}</label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {(['priority', 'weighted_round_robin', 'round_robin'] as SelectionStrategy[]).map((s) => (
                    <button
                      key={s}
                      type="button"
                      // STANDARD rail (36px), same as the combo editor's
                      // strategy toggle — the commit bar never out-sizes it.
                      className={`btn ${f.selection === s ? 'btn-primary' : ''}`}
                      aria-pressed={f.selection === s}
                      style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                      onClick={() => updateDraft(tier, { selection: s })}
                    >
                      {t(s === 'priority' ? 'tierPolicy.selPriority' : s === 'weighted_round_robin' ? 'tierPolicy.selWeighted' : 'tierPolicy.selRoundRobin')}
                    </button>
                  ))}
                </div>
                </>
                ) : (
                <div className="tier-strategy-line">
                  <strong>
                    {t(f.selection === 'priority' ? 'tierPolicy.selPriority' : f.selection === 'weighted_round_robin' ? 'tierPolicy.selWeighted' : 'tierPolicy.selRoundRobin')}
                  </strong>
                  {(() => {
                    const prev = previousTier(tier);
                    if (!prev) return null;
                    if (!poolsLiveAt) return null;
                    const diff = adjacentDiff(poolsLive[prev], poolsLive[tier]);
                    const prevMeta = TIERS.find((x) => x.key === prev);
                    const prevLabel = prevMeta ? t(prevMeta.labelKey) : prev;
                    const changed = diff.added.length > 0 || diff.removed.length > 0;
                    if (!changed) {
                      return <span className="tier-diff-same">{t('tierPolicy.diffVsPrevSame', { tier: prevLabel })}</span>;
                    }
                    return (
                      <button
                        type="button"
                        className="tier-diff-jump"
                        data-tip={t('tierPolicy.diffVsPrevHint')}
                        disabled={!catalogReady}
                        onClick={() => {
                          const ids = [...diff.removed, ...diff.added];
                          setMatrixOpen({
                            filter: 'all',
                            focusIds: ids,
                            focusLabel: t('tierPolicy.matrixDiffFocus', { tier: t(labelKey), prev: prevLabel }),
                          });
                        }}
                      >
                        {t('tierPolicy.diffVsPrev', { tier: prevLabel, added: diff.added.length, removed: diff.removed.length })}
                      </button>
                    );
                  })()}
                </div>
                )}
              </div>

              {/* Manual member list is the pool source. Auto rungs render the
                  projected pool instead; list order is the chain. */}
              {/* Members section = the grid card's FLEXIBLE MIDDLE: slack
                  flows into the list so a short pool next to a tall sibling
                  grows its list box instead of a dead gap above the footer.
                  In the EDIT DIALOG there are no sibling cards to align with,
                  so the section hugs its content — growing here would punch
                  a hole between the rows and the add-controls below. */}
              <div style={{ display: 'flex', flexDirection: 'column', ...(editing ? { flex: '0 0 auto' } : { flex: '1 1 auto', minHeight: 0 }) }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <label style={{ ...labelStyle, marginBottom: 0 }}>{t(editing ? (autoMode ? 'tierPolicy.autoMembersTitle' : 'tierPolicy.membersTitle') : (autoMode ? 'tierPolicy.autoMembersTitleView' : 'tierPolicy.membersTitleView'))}</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t(autoMode ? 'tierPolicy.autoMembersCount' : 'tierPolicy.membersCount', { n: autoMode ? (poolInfo?.pool.length ?? 0) : f.members.length })}</span>
                    {editing && !autoMode && f.members.length > 0 && (
                      <button
                        className="btn btn-danger btn-sm"
                        data-tip={t('tierPolicy.clearMembersHint')}
                        style={{ flexShrink: 0 }}
                        disabled={savingTier !== null || loading}
                        onClick={() => void clearMembers(tier)}
                      >
                        <Trash2 size={ICON_SIZE['sm']} />
                        <span>{t('tierPolicy.clearMembers')}</span>
                      </button>
                    )}
                  </div>
                </div>
                {/* The list flex-grows (basis auto) so a short pool next to a
                    tall sibling still fills its card — the grid card is capped
                    at EXACTLY 5 of its 40px rows, so maxHeight =
                    5*40 + 4*6 = 224px. The dialog's rows are one-line controls
                    and get 45vh; longer pools scroll internally either way. */}
                <div
                  // Drag-sort / edge-scroll touch the EDIT body's list, never
                  // the read-only grid card — keep a single owner.
                  className={editing ? undefined : 'tier-member-preview'}
                  data-drag-list={editing ? '' : undefined}
                  ref={editing ? (el) => {
                    listRefs.current[tier] = el;
                  } : undefined}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    marginTop: '6px',
                    // Dialog mode: hug the rows (no flex growth, no min-height
                    // padding) — slack must not open a hole above the picker.
                    // View mode keeps the CSS min-height so a short pool's
                    // preview box stays readable.
                    ...(editing
                      ? { flex: '0 0 auto' as const }
                      : { flex: '1 1 auto' as const }),
                    // Dialog mode gives the list real room; the view card
                    // list is a short preview and scrolls internally.
                    ...(editing ? { maxHeight: '45vh' } : {}),
                    overflowY: 'auto',
                    paddingRight: membersWithIndex(tier, f).length > 5 ? '4px' : undefined,
                  }}
                >
                  {/* Empty pool: a single centered warning icon instead of a
                      full text line — the explanation lives in the hover
                      title. Same !loading guard as before: forms start as
                      empty arrays before the config fetch resolves, so don't
                      flash a false "empty pool" warning. */}
                  {!loading && (autoMode ? (poolInfo?.pool.length ?? 0) === 0 : f.members.length === 0) && (
                    <div
                      data-tip={t(
                        autoMode
                          ? gatewayModels.length === 0
                            ? 'tierPolicy.autoEmptyNoModels'
                            : 'tierPolicy.autoMembersEmpty'
                          : 'tierPolicy.membersEmpty',
                      )}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'default' }}
                    >
                      <AlertTriangle size={ICON_SIZE['sm']} color="var(--accent-rose)" />
                    </div>
                  )}
                  {/* Stable row keys (pattern + occurrence, NOT index): index
                      keys remount every shifted row on live reorder, which
                      used to detach the dragged DOM node mid-drag. Occurrence-
                      stable keys let React MOVE the same node instead — which
                      is also what keeps the drag grip's pointer capture (and
                      its keydown focus) alive across swaps. */}
                  {autoMode ? (
                    (poolInfo?.pool ?? []).map((m, i) => {
                      const name = modelNames[m.id];
                      const parts = modelRefParts(m.id);
                      const provider = m.provider || parts.provider;
                      const verdict = autoReasonTip(t, effectivePriceLabels, m.reason);
                      // The name leads when the def has one. The provider is
                      // stated by its own chip (same pill as the sessions
                      // switch trail), so a nameless row shows only the MODEL
                      // segment; the full ref rides the tip ahead of the
                      // verdict either way.
                      const tip = name ? [m.id, verdict].filter(Boolean).join('\n') : (verdict || m.id);
                      return (
                      <div
                        key={m.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          height: '36px',
                          padding: '0 8px',
                          border: '1px solid var(--card-border)',
                          borderRadius: 8,
                          flexShrink: 0,
                        }}
                      >
                        <span style={{ minWidth: '22px', flexShrink: 0, fontSize: 'var(--text-xs)', fontFamily: FONT_MONO, color: 'var(--text-dim)', textAlign: 'right' }}>
                          #{i + 1}
                        </span>
                        <TierModelMark id={m.id} name={name} providerId={m.provider} logoMap={logoMap} size={20} />
                        <span
                          data-tip={tip}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontFamily: FONT_MONO,
                            fontSize: 'var(--text-sm)',
                            fontWeight: 'var(--font-semibold)',
                          }}
                        >
                          {name ?? parts.model}
                        </span>
                        {/* Name leads, provider trails: the name is what the eye
                            scans for; the chip is an attribute, and in a vertical
                            list the trailing chips align into a scan column. */}
                        {provider && <ProviderChip ns={provider} />}
                        <AutoFactBadges notes={m.reason?.notes} labels={effectivePriceLabels} t={t} />
                      </div>
                      );
                    })
                  ) : (() => {
                    const rowKeys = memberRowKeys(f.members);
                    return membersWithIndex(tier, f).map(({ m, idx: i }) => {
                      const mapped = Object.values(m.effortMap).filter(Boolean).length;
                      const isComboRef = m.pattern.startsWith('combo:');
                      const parts = modelRefParts(m.pattern);
                      const rowKey = rowKeys[i]!;
                      const isFlashed = flash?.tier === tier && flash.key === rowKey;
                      /* VIEW mode: the same row, minus every control — chain
                         position, pattern (+combo badge), and quiet weight /
                         effort-map summaries as plain text. */
                      if (!editing) {
                        return (
                          <div
                            key={rowKey}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              height: '36px',
                              padding: '0 8px',
                              border: '1px solid var(--card-border)',
                              borderRadius: 8,
                              flexShrink: 0,
                            }}
                          >
                            <span
                              data-tip={t('tierPolicy.memberWeightHint')}
                              style={{
                                minWidth: '22px',
                                flexShrink: 0,
                                fontSize: 'var(--text-xs)',
                                fontFamily: FONT_MONO,
                                color: 'var(--text-dim)',
                                textAlign: 'right',
                              }}
                            >
                              #{pos.get(i) ?? ''}
                            </span>
                            <TierModelMark id={m.pattern} logoMap={logoMap} size={20} />
                            <span
                              data-tip={m.pattern}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                fontFamily: FONT_MONO,
                                fontSize: 'var(--text-sm)',
                                fontWeight: 'var(--font-semibold)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                              }}
                            >
                              {isComboRef && (
                                <span
                                  style={{
                                    fontSize: 'var(--text-2xs)',
                                    fontWeight: 'var(--font-semibold)',
                                    flexShrink: 0,
                                    padding: '0 6px',
                                    borderRadius: 999,
                                    color: 'var(--accent-violet)',
                                    border: '1px solid color-mix(in srgb, var(--accent-violet) 45%, transparent)',
                                  }}
                                >
                                  {t('tierPolicy.comboBadge')}
                                </span>
                              )}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {isComboRef ? m.pattern.slice('combo:'.length) : parts.model}
                              </span>
                            </span>
                            {parts.provider && <ProviderChip ns={parts.provider} />}
                            {f.selection === 'weighted_round_robin' && m.weight != null && (
                              <span
                                data-tip={t('tierPolicy.memberWeightHint')}
                                style={{ flexShrink: 0, fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}
                              >
                                ×{m.weight}
                              </span>
                            )}
                            {mapped > 0 && (
                              <span style={{ flexShrink: 0, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                                {t('tierPolicy.effortMapBtn')} {mapped}
                              </span>
                            )}
                          </div>
                        );
                      }
                      return (
                      <div
                        key={rowKey}
                        data-drag-item=""
                        data-drag-id={rowKey}
                        data-mkey={rowKey}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '4px 6px',
                          // Same wrap contract as the combo editor: a narrow
                          // viewport wraps the picker onto its own full-width
                          // line instead of cramming five flexShrink:0 controls
                          // into a row that cannot fit them.
                          flexWrap: 'wrap',
                          // The flashed row plays the one-shot ocr-flash
                          // highlight (index.css). Drag placeholder styling is
                          // owned by the shared use-drag-sort hook.
                          border: '1px solid var(--card-border)',
                          borderRadius: 6,
                          flexShrink: 0,
                          animation: isFlashed ? 'ocr-flash 1.2s ease-out 1' : undefined,
                        }}
                      >
                        {/* Combo-editor gutter: the grip is the shared pointer
                            drag handle AND the keyboard-reorder handle
                            (focus + arrows / Home / End); the number is the
                            effective chain position. */}
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', width: MEMBER_GUTTER_W, flexShrink: 0, color: 'var(--text-dim)' }}>
                          <button
                            type="button"
                            data-tip={t('tierPolicy.dragSort')}
                            aria-label={t('tierPolicy.dragSort')}
                            onPointerDown={(e) => startDrag(tier, rowKey, e)}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                                e.preventDefault();
                                moveMember(tier, i, e.key === 'ArrowUp' ? -1 : 1);
                              } else if (e.key === 'Home') {
                                e.preventDefault();
                                moveMemberTop(tier, i);
                              } else if (e.key === 'End') {
                                e.preventDefault();
                                if (i < f.members.length - 1) reorderMember(tier, i, f.members.length - 1);
                              }
                            }}
                            style={{
                              cursor: 'grab',
                              color: 'var(--text-dim)',
                              display: 'inline-flex',
                              flexShrink: 0,
                              background: 'transparent',
                              border: 'none',
                              padding: 0,
                              touchAction: 'none',
                            }}
                          >
                            <GripVertical size={ICON_SIZE['sm']} />
                          </button>
                          <span
                            data-tip={t('tierPolicy.memberWeightHint')}
                            style={{ fontSize: 'var(--text-xs)', fontFamily: FONT_MONO, textAlign: 'right', flexShrink: 0 }}
                          >
                            #{pos.get(i) ?? ''}
                          </span>
                        </span>
                        {/* The row's own picker: a pick replaces the rule in
                            place (pattern / exact id / combo ref) and keeps
                            its weight and thinking-level map. */}
                        <Combobox
                          value={m.pattern}
                          onChange={(v) => setMemberPattern(tier, i, v)}
                          options={memberRowOptions(memberPool, tier, i)}
                          panelMinWidth={320}
                          // Full-height picker (36px, the .input floor) — a
                          // pinned 30px height would read cramped next to
                          // the page's other pickers; it keeps the same wrapped
                          // line the combo editor's rows use.
                          style={{ flex: 1, minWidth: '180px', fontSize: 'var(--text-sm)', padding: '4px 8px' }}
                        />
                        {/* Weight is the rotation share — it only means
                            something under `weighted_round_robin`. Chain
                            order under `priority` comes from the list order
                            (drag), and `round_robin` forces all weights to 1. */}
                        {f.selection === 'weighted_round_robin' && (
                          <label
                            style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0 }}
                          >
                            {t('combos.weight')}
                            <input
                              type="number"
                              min={1}
                              max={MEMBER_WEIGHT_MAX}
                              step={1}
                              className="input"
                              data-tip={t('tierPolicy.memberWeightHint')}
                              style={MEMBER_WEIGHT_INPUT}
                              value={m.weight ?? 1}
                              onChange={(e) => updateWeight(tier, i, e.target.value)}
                            />
                          </label>
                        )}
                        <button
                          className="btn btn-sm"
                          style={{ flexShrink: 0 }}
                          data-tip={t('tierPolicy.effortMapHint')}
                          onClick={() => setMapTarget({ tier, index: i })}
                        >
                          <ArrowRightLeft size={ICON_SIZE['sm']} />
                          <span>{mapped > 0 ? `${t('tierPolicy.effortMapBtn')} ${mapped}` : t('tierPolicy.effortMapBtn')}</span>
                        </button>
                        {/* Fixed-width action cluster (same rails as the combo
                            editor) — the grip drag covers "move to top", so
                            only the ±1 nudges and remove live here. The width
                            is the add-row trigger's measured width so both
                            columns end on the same x. */}
                        <span style={{ display: 'flex', gap: '4px', width: actionCellW, justifyContent: 'space-between', flexShrink: 0 }}>
                          <button
                            className="btn btn-icon"
                            style={{ flexShrink: 0 }}
                            disabled={i === 0}
                            data-tip={t('tierPolicy.moveUp')}
                            onClick={() => moveMember(tier, i, -1)}
                          >
                            <ArrowUp size={ICON_SIZE['sm']} />
                          </button>
                          <button
                            className="btn btn-icon"
                            style={{ flexShrink: 0 }}
                            disabled={i === f.members.length - 1}
                            data-tip={t('tierPolicy.moveDown')}
                            onClick={() => moveMember(tier, i, 1)}
                          >
                            <ArrowDown size={ICON_SIZE['sm']} />
                          </button>
                          <button
                            className="btn btn-icon"
                            style={{ flexShrink: 0 }}
                            data-tip={t('tierPolicy.removeMember')}
                            onClick={() => removeMember(tier, i)}
                          >
                            <Trash2 size={ICON_SIZE['sm']} />
                          </button>
                        </span>
                      </div>
                    );
                    });
                  })()}
                </div>
                {/* Picker first (high-frequency, error-proof path); the
                    trigger's popover takes the wildcard bulk-add that the
                    combo editor also puts behind this button. Edit mode only:
                    view mode renders a purely read-only member list. */}
                {editing && !autoMode && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '4px 6px',
                    // The combo editor's add-row: a dashed slot that is an
                    // input, not data — it never joins the member list.
                    // flexWrap: the row is one control wide on a narrow
                    // viewport, not a squeezed 180px sliver squeezed beside
                    // its rail cells.
                    flexWrap: 'wrap',
                    border: '1px dashed var(--divider)',
                    borderRadius: 6,
                  }}
                >
                  {/* The rail is empty except for this icon, so center it —
                      a left-aligned + reads as a stray glyph next to the
                      member rows' grip + number pair above. */}
                  <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: MEMBER_GUTTER_W, flexShrink: 0, color: 'var(--text-dim)' }}>
                    <Plus size={ICON_SIZE['sm']} />
                  </span>
                  <Combobox
                    value=""
                    onChange={(v) => {
                      // combo:<id> options store the ref verbatim — the backend
                      // expands it at every commit point (pools follow combo edits)
                      if (v) appendMembers(tier, [v]);
                    }}
                    options={pickOptions}
                    placeholder={t('tierPolicy.pickModelBtn')}
                    panelMinWidth={320}
                    forceFilter
                    style={{ flex: 1, minWidth: '180px', fontSize: 'var(--text-sm)', padding: '4px 8px' }}
                  />
                  <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', width: actionCellW, flexShrink: 0 }}>
                    <button
                      ref={(el) => { quickBtnRefs.current[tier] = el; }}
                      className="btn"
                      style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                      data-tip={t('tierPolicy.membersHint')}
                      onClick={() => {
                        if (quick?.tier === tier) {
                          closeQuick();
                          return;
                        }
                        placeQuick(tier);
                        setQuick({ tier });
                      }}
                    >
                      <Wand2 size={ICON_SIZE['sm']} />
                      <span>{t('tierPolicy.quickAdd')}</span>
                    </button>
                  </span>
                </div>
                )}
                {editing && !autoMode && catalogReady && pickOptions.length === 0 && (
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginTop: '4px' }}>
                    {t('tierPolicy.pickEmptyHint')}
                  </div>
                )}
                {editing && !autoMode && quick && quickPos && createPortal(
                  <div
                    ref={quickPanelRef}
                    style={{
                      position: 'fixed',
                      ...quickPos,
                      zIndex: DROPDOWN_PANEL_Z,
                      ...dropdownSurfaceStyle,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      padding: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        <Wand2 size={ICON_SIZE['sm']} />
                        {t('tierPolicy.quickAdd')}
                      </span>
                      <button className="btn btn-icon" onClick={closeQuick} title={t('common.cancel')}>
                        <X size={ICON_SIZE['sm']} />
                      </button>
                    </div>
                    <input
                      ref={quickInputRef}
                      className="input"
                      style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
                      placeholder={t('tierPolicy.addMemberPlaceholder')}
                      value={quickPattern}
                      onChange={(e) => setQuickPattern(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitQuick();
                        }
                      }}
                    />
                    {quickMatch ? (
                      quickMatch.exists ? (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-rose)' }}>{t('tierPolicy.quickExists')}</span>
                      ) : quickMatch.hits.length > 0 ? (
                        <>
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                            {t('tierPolicy.quickPreview', { count: quickMatch.hits.length })}
                          </span>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', maxHeight: '120px', overflowY: 'auto' }}>
                            {quickMatch.hits.slice(0, MEMBER_QUICK_CHIP_CAP).map((id) => (
                              <span
                                key={id}
                                title={id}
                                style={{
                                  fontFamily: FONT_MONO,
                                  fontSize: 'var(--text-2xs)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  background: 'var(--bg-elev)',
                                  color: 'var(--text-muted)',
                                }}
                              >
                                {id}
                              </span>
                            ))}
                            {quickMatch.hits.length > MEMBER_QUICK_CHIP_CAP && (
                              <span
                                title={quickMatch.hits.slice(MEMBER_QUICK_CHIP_CAP).join('\n')}
                                style={{
                                  fontFamily: FONT_MONO,
                                  fontSize: 'var(--text-2xs)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  border: '1px solid var(--divider)',
                                  color: 'var(--text-dim)',
                                }}
                              >
                                +{quickMatch.hits.length - MEMBER_QUICK_CHIP_CAP}
                              </span>
                            )}
                          </div>
                        </>
                      ) : (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{t('tierPolicy.quickNoMatch')}</span>
                      )
                    ) : (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{t('tierPolicy.membersHint')}</span>
                    )}
                    <button
                      className="btn"
                      style={{ alignSelf: 'flex-end' }}
                      disabled={!quickMatch || quickMatch.exists}
                      onClick={commitQuick}
                    >
                      {t('tierPolicy.quickConfirm')}
                    </button>
                  </div>,
                  document.body
                )}
              </div>

              {/* Candidate pool summary → opens the detail modal.
                  marginTop:auto pins it to the card bottom so the footers of
                  all four tier cards align regardless of member-list length.
                  Dialog mode hides it entirely: the pool's live state isn't
                  part of the editing surface. */}
              {!editing && (
              <div
                style={{
                  borderTop: '1px solid var(--divider)',
                  paddingTop: '8px',
                  marginTop: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <span
                  style={{
                    fontSize: 'var(--text-xs)',
                    color: poolsError ? 'var(--accent-rose)' : 'var(--text-dim)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {poolsError
                    ? poolsError.includes('404')
                      ? t('tierPolicy.poolUnavailable')
                      : t('tierPolicy.poolLoadFailed')
                    : poolInfo
                      ? `${t('tierPolicy.poolTitle')} ${poolInfo.pool.length} · ${t('tierPolicy.excludedTitle')} ${poolInfo.excluded.length}`
                      : `${t('tierPolicy.poolTitle')} …`}
                </span>
                <button className="btn" style={{ flexShrink: 0 }} onClick={() => openPoolModal(tier)}>
                  <Eye size={ICON_SIZE['sm']} />
                  <span>{t('tierPolicy.viewPool')}</span>
                </button>
              </div>
              )}
            </div>
          );
          return cardEl;
          };
          // Dialog footer: the commit bar. Modal convention puts the primary
          // actions bottom-right — the shared <Dialog> footerRight slot owns
          // the bar (borderTop / spacing included), so the card proper no
          // longer renders a footer row while editing. The commit buttons use
          // the STANDARD .btn scale (36px / text-sm): they must never read as
          // smaller than the body's controls (e.g. the strategy toggle).
          const editFooterEl = (
            <>
              <button
                className="btn"
                style={{ flexShrink: 0 }}
                disabled={savingTier !== null}
                onClick={() => void cancelEdit(tier)}
              >
                <X size={ICON_SIZE['sm']} />
                <span>{t('tierPolicy.cancelEdit')}</span>
              </button>
              <button
                className="btn btn-primary"
                style={{ flexShrink: 0 }}
                disabled={savingTier !== null || loading || !draftDirty(tier)}
                onClick={() => void saveTier(tier)}
              >
                <Save size={ICON_SIZE['sm']} />
                <span>{savingTier === tier ? t('common.loading') : t('tierPolicy.saveTierBtn')}</span>
              </button>
            </>
          );
          // The grid cell ALWAYS renders the committed view card; while the
          // tier is in edit mode the SAME body is additionally mounted in the
          // shared <Dialog> (which owns ALL modal chrome: overlay, Escape,
          // backdrop press+release, scroll lock, footer bar).
          // closeDisabled: while a stacked modal (pool / effort-map /
          // warnings) covers this dialog, every dismissal path of THIS
          // layer is blocked — one Escape press must not close two layers.
          // onClose = cancelEdit, which already asks before discarding a
          // dirty draft.
          return (
            <React.Fragment key={tier}>
              {renderCard(false)}
              {isEditing && (
                <Dialog
                  title={tierTitleEl(true)}
                  onClose={() => void cancelEdit(tier)}
                  closeLabel={t('common.close')}
                  closeDisabled={!!poolModalTier || !!mapTarget || !!saveWarnings}
                  width={720}
                  footerRight={editFooterEl}
                >
                  {renderCard(true)}
                </Dialog>
              )}
            </React.Fragment>
          );
        })}
      </div>
      </div>
      <TierAutoNotesDialog
        focus={anyAuto ? autoNotesFocus : null}
        excluded={autoVerdicts.filter((v) => !v.admitted).map((v) => ({
          id: v.id,
          reason: t(autoExcludeReasonKey(v.excludeReason)),
        }))}
        logoMap={logoMap}
        modelNames={modelNames}
        onClose={() => setAutoNotesFocus(null)}
      />
      <TierPriceLabelsDialog
        open={priceLabelsOpen}
        labels={effectivePriceLabels}
        rungLabels={effectiveRungLabels}
        saving={savingPriceLabels}
        onClose={() => setPriceLabelsOpen(false)}
        onSave={(l, r) => void savePriceLabels(l, r)}
      />
      <TierMembershipDrawer
        open={matrixOpen}
        onClose={() => setMatrixOpen(null)}
        onClearFocus={() => setMatrixOpen({ filter: 'all' })}
        matrix={{
          modelIds: boardModelIds,
          pools: poolsLive,
          modes: membershipModes,
          overrides,
          excludedIds: splitPatterns(committedExclude),
          verdicts: autoVerdicts,
          labels: effectivePriceLabels,
          memberPatterns,
          busyId: busyModelId,
          onToggle: (id, tier, next) => void setModelTier(id, tier, next),
          onRestore: (id) => void restoreModelAuto(id),
          onRecompute: () => void recomputeAutoPools(),
          recomputing,
          catalogReady,
          logoMap,
          modelNames,
        }}
      />

      {/* Candidate pool detail modal — shared <Dialog>: headerActions holds
          the mode toggle / refreshed-at / counts / refresh; the body holds
          search + the virtualized table. */}
      {poolModalTier && (
        <Dialog
          title={
            <span style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
              {modalTierMeta && <modalTierMeta.icon size={ICON_SIZE['md']} color={modalTierMeta.color} />}
              <span>
                {modalTierMeta ? t(modalTierMeta.labelKey) : ''} ·{' '}
                {t('tierPolicy.poolTitleBase', {
                  mode: t(poolMode === 'live' ? 'tierPolicy.poolTabLive' : 'tierPolicy.poolTabPreview'),
                })}
              </span>
            </span>
          }
          headerActions={
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 0, border: '1px solid var(--card-border)', borderRadius: 6, padding: 3, height: 36, minHeight: 36, boxSizing: 'border-box' }}>
                    {(['preview', 'live'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          setPoolMode(m);
                          if (m === 'live') void loadLivePools();
                          else void loadPools();
                        }}
                        className={poolMode === m ? 'btn btn-primary' : 'btn'}
                        style={{ padding: '7px 13px', fontSize: 'var(--text-sm)', borderRadius: 4, height: 30, minHeight: 30, boxSizing: 'border-box', flexShrink: 0, border: 'none' }}
                        data-tip={t(m === 'preview' ? 'tierPolicy.poolTabPreviewHint' : 'tierPolicy.poolTabLiveHint')}
                      >
                        {t(m === 'preview' ? 'tierPolicy.poolTabPreview' : 'tierPolicy.poolTabLive')}
                        {poolMode === m && poolsLoadingMode === m && (
                          <span style={{ marginLeft: 6, fontSize: 'var(--text-2xs)', animation: 'ocr-spin 0.9s linear infinite', display: 'inline-block' }}>↻</span>
                        )}
                      </button>
                    ))}
                  </div>
                  {(() => {
                    const at = poolMode === 'live' ? poolsLiveAt : poolsAt;
                    return at ? (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO }}>
                        {t('tierPolicy.refreshedAt')} {new Date(at).toLocaleTimeString()}
                      </span>
                    ) : null;
                  })()}
                  {modalPool && (
                    <span
                      data-tip={`${t('tierPolicy.poolTitle')} ${modalPool.pool.length} · ${t('tierPolicy.excludedTitle')} ${modalPool.excluded.length}`}
                      style={{
                        fontSize: 'var(--text-2xs)',
                        color: 'var(--text-dim)',
                        fontFamily: FONT_MONO,
                        padding: '2px 8px',
                        borderRadius: 4,
                        background: 'var(--card-border)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t('tierPolicy.poolCount', { n: modalPool.pool.length })}
                      {modalQ ? ` · ${t('tierPolicy.poolFilteredCount', { shown: modalVisiblePool.length, total: modalPool.pool.length })}` : ''}
                      {' · '}
                      {modalPool.excluded.length}
                    </span>
                  )}
                  <button
                    className="btn"
                    style={{ opacity: poolsLoadingMode === poolMode ? 0.7 : 1, flexShrink: 0 }}
                    data-tip={t('tierPolicy.refreshHint')}
                    disabled={poolsLoadingMode !== null}
                    onClick={() => void (poolMode === 'live' ? loadLivePools() : loadPools())}
                  >
                    <RefreshCw
                      size={ICON_SIZE['sm']}
                      style={poolsLoadingMode === poolMode ? { animation: 'ocr-spin 0.9s linear infinite' } : undefined}
                    />
                    <span>{t('tierPolicy.refresh')}</span>
                  </button>
              </div>
            </>
          }
          onClose={() => setPoolModalTier(null)}
          closeLabel={t('common.close')}
          width={860}
        >

              <div style={{ position: 'relative', flexShrink: 0 }}>
                <Search
                  size={ICON_SIZE['sm']}
                  style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }}
                />
                <input
                  type="text"
                  className="input"
                  style={{ paddingLeft: '30px', fontSize: 'var(--text-sm)' }}
                  placeholder={t('tierPolicy.poolSearch')}
                  value={poolFilter}
                  onChange={(e) => setPoolFilter(e.target.value)}
                />
              </div>

              {poolsError ? (
                <div
                  style={{
                    padding: '12px',
                    borderRadius: '8px',
                    background: 'color-mix(in srgb, var(--accent-rose) 12%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)',
                    color: 'var(--accent-rose)',
                    fontSize: 'var(--text-sm)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                  }}
                >
                  <span>
                    {poolsError.includes('404')
                      ? t('tierPolicy.poolUnavailable')
                      : `${t('tierPolicy.poolLoadFailed')} (${poolsError})`}
                  </span>
                  <button
                    className="btn"
                    style={{ flexShrink: 0 }}
                    disabled={poolsLoadingMode !== null}
                    onClick={() => void loadPools()}
                  >
                    <RefreshCw size={ICON_SIZE['sm']} />
                    <span>{t('tierPolicy.poolRetry')}</span>
                  </button>
                </div>
              ) : !modalPool ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('common.loading')}</div>
              ) : (
                <>
                  {/* List header — pure flow sibling of the scroll container,
                      never overlaps rows. Sits above the scroll viewport. */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      padding: '4px 8px',
                      borderBottom: '1px solid var(--divider)',
                      fontSize: 'var(--text-2xs)',
                      fontWeight: 'var(--font-semibold)',
                      color: 'var(--text-dim)',
                      flexShrink: 0,
                    }}
                  >
                    <span style={{ width: 7, flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0 }}>{t('tierPolicy.colModel')}</span>
                    <span style={{ flexShrink: 0, fontFamily: FONT_MONO }}>
                      {t('tierPolicy.colInput')} / {t('tierPolicy.colOutput')} · {t('tierPolicy.colWeight')}
                      {modalStrategy === 'weighted_round_robin' ? ` · ${t('tierPolicy.colShare')}` : ''}
                    </span>
                    <span style={{ width: 96, flexShrink: 0, textAlign: 'right' }}>{t('tierPolicy.colActions')}</span>
                  </div>

                  <div
                    key={poolModalTier ?? 'closed'}
                    ref={scrollRef}
                    onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
                    style={{ overflowY: 'auto', flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}
                  >
                    {modalVisiblePool.length === 0 ? (
                      <div style={{ padding: '10px 8px', fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>
                        {modalQ ? t('common.noResults') : t('tierPolicy.poolEmpty')}
                      </div>
                    ) : (
                      <>
                        {virtual.padTop > 0 && <div style={{ height: virtual.padTop }} />}
                        {modalVisiblePool.slice(virtual.start, virtual.end).map((m, idx) => {
                          const realIdx = virtual.start + idx;
                          const name = modelNames[m.id];
                          const parts = modelRefParts(m.id);
                          const provider = m.provider || parts.provider;
                          // Canonical full ref for the tip: a pool id already
                          // carries the prefix; a bare one gets `provider/`
                          // prepended instead of the old duplicated join.
                          const ref = parts.provider ? m.id : `${m.provider}/${parts.model}`;
                          const segs = [
                            `$${m.inputPrice ?? '?'} / $${m.outputPrice ?? '?'}`,
                            `${m.weight}x`,
                            ...(modalStrategy === 'weighted_round_robin' && modalTotalWeight > 0
                              ? [`${Math.round((m.weight / modalTotalWeight) * 100)}%`]
                              : []),
                            ...(m.priority != null ? [`P${m.priority}`] : []),
                          ].join(' · ');
                          return (
                            <div
                              key={m.id}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '10px',
                                padding: '6px 8px',
                                borderBottom: '1px solid var(--divider)',
                                fontSize: 'var(--text-sm)',
                                height: ROW_H,
                                boxSizing: 'border-box',
                              }}
                            >
                              <span
                                data-tip={m.healthy ? t('tierPolicy.poolHealthy') : t('tierPolicy.poolUnhealthy')}
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: m.healthy ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                                  flexShrink: 0,
                                }}
                              />
                              <TierModelMark id={m.id} name={name} providerId={m.provider} logoMap={logoMap} size={20} />
                              <span
                                data-tip={[ref, poolModalTier && tierIsAuto(poolModalTier) ? autoReasonTip(t, effectivePriceLabels, m.reason) : ''].filter(Boolean).join('\n')}
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  fontFamily: FONT_MONO,
                                  fontWeight: 'var(--font-semibold)',
                                }}
                              >
                                {name ?? parts.model}
                              </span>
                              {provider && <ProviderChip ns={provider} />}
                              {poolModalTier && tierIsAuto(poolModalTier) && (
                                <AutoFactBadges notes={m.reason?.notes} labels={effectivePriceLabels} t={t} />
                              )}
                              {modalStrategy === 'priority' && realIdx === 0 && (
                                <span
                                  style={{
                                    flexShrink: 0,
                                    fontSize: 'var(--text-2xs)',
                                    padding: '1px 5px',
                                    borderRadius: 999,
                                    border: '1px solid var(--accent)',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  {t('tierPolicy.preferredBadge')}
                                </span>
                              )}
                              <span style={{ flexShrink: 0, fontFamily: FONT_MONO, color: 'var(--text-muted)' }}>
                                {segs}
                              </span>
                              {/* alignItems: center matters — a flex wrapper's
                                  default (stretch) falls back to flex-start for
                                  a child with a definite height, pinning the
                                  button to the row's top edge. */}
                              <span style={{ width: 96, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                                {splitPatterns(globalExclude).includes(m.id) ? (
                                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('tierPolicy.alreadyExcluded')}</span>
                                ) : (
                                  <button
                                    className="btn btn-sm"
                                    style={{ flexShrink: 0 }}
                                    data-tip={t('tierPolicy.excludeBtnHint')}
                                    onClick={() => addToExclude(m.id)}
                                  >
                                    <X size={ICON_SIZE['xs']} />
                                    <span>{t('tierPolicy.excludeBtn')}</span>
                                  </button>
                                )}
                              </span>
                            </div>
                          );
                        })}
                        {virtual.padBottom > 0 && <div style={{ height: virtual.padBottom }} />}
                      </>
                    )}
                  </div>

                  {/* Status bar — pure flow sibling below the scroll container,
                      never overlaps rows. Mirrors the top header positionally. */}
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '4px 10px',
                      fontSize: 'var(--text-2xs)',
                      fontFamily: FONT_MONO,
                      color: 'var(--text-dim)',
                      borderTop: '1px solid var(--divider)',
                      flexShrink: 0,
                      minHeight: 26,
                      boxSizing: 'border-box',
                    }}
                  >
                    <span>
                      {modalVisiblePool.length === 0
                        ? '—'
                        : modalQ
                          ? t('tierPolicy.poolFilteredCount', { shown: modalVisiblePool.length, total: modalPool?.pool.length ?? 0 })
                          : t('tierPolicy.poolRange', {
                              from: Math.min(scrollTop === 0 ? 1 : Math.floor(scrollTop / ROW_H) + 1, modalVisiblePool.length || 1),
                              to: Math.min(Math.ceil((scrollTop + viewportH) / ROW_H), modalVisiblePool.length),
                              total: modalVisiblePool.length,
                            })}
                    </span>
                    <span>
                      {modalPool
                        ? `${t('tierPolicy.excludedTitle')} ${modalPool.excluded.length}`
                        : ''}
                    </span>
                  </div>

                  {modalVisibleExcluded.length > 0 && (
                    <details open style={{ flexShrink: 0 }}>
                      <summary
                        data-tip={t('tierPolicy.excludedSectionHint')}
                        style={{
                          cursor: 'pointer',
                          fontSize: 'var(--text-xs)',
                          fontWeight: 'var(--font-semibold)',
                          color: 'var(--accent-rose)',
                          userSelect: 'none',
                          padding: '6px 10px',
                          borderRadius: 6,
                          background: 'color-mix(in srgb, var(--accent-rose) 6%, transparent)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          listStyle: 'none',
                        }}
                      >
                        <span aria-hidden style={{ fontSize: 'var(--text-2xs)', width: 10, display: 'inline-block' }}>▼</span>
                        {t('tierPolicy.excludedTitle')} ({modalVisibleExcluded.length})
                      </summary>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '6px', padding: '0 8px 8px' }}>
                        {modalVisibleExcluded.map((e) => (
                          <button
                            key={e.id}
                            type="button"
                            data-tip={t('tierPolicy.excludedReasonHint', { reason: t(REASON_LABEL_KEY[e.reason] || e.reason) })}
                            onClick={() => removeFromExclude(e.id)}
                            style={{
                              fontSize: 'var(--text-2xs)',
                              padding: '2px 4px 2px 7px',
                              borderRadius: 6,
                              background: 'color-mix(in srgb, var(--accent-rose) 12%, transparent)',
                              border: '1px solid color-mix(in srgb, var(--accent-rose) 30%, transparent)',
                              color: 'var(--accent-rose)',
                              fontFamily: FONT_MONO,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                            }}
                          >
                            <span>{e.id} · {t(REASON_LABEL_KEY[e.reason] || e.reason)}</span>
                            <span
                              aria-hidden
                              style={{
                                fontSize: 'var(--text-xs)',
                                lineHeight: 'var(--leading-none)',
                                padding: '0 3px',
                                borderRadius: 4,
                                background: 'color-mix(in srgb, var(--accent-rose) 25%, transparent)',
                              }}
                            >
                              ×
                            </span>
                          </button>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}
        </Dialog>
      )}

      {/* thinking-level map editor — one row per client level. */}
      {mapTarget &&
        (() => {
          const row = forms[mapTarget.tier].members[mapTarget.index];
          const tierMeta = TIERS.find((x) => x.key === mapTarget.tier);
          if (!row || !tierMeta) return null;
          // Options for the TARGET column: the levels every model this rule
          // claims actually declares (union), never the full ladder — see
          // effortLevelsForPattern. `undefined` keeps the ladder for a rule
          // whose models are not resolvable yet.
          const targetLevels = effortLevelsForPattern(row.pattern) ?? [...EFFORT_LEVELS];
          const targetOptions = [
            { value: '', label: t('tierPolicy.effortPassthrough') },
            ...effortOptionList(t, targetLevels).filter((o) => o.value !== EFFORT_UNSET),
          ];
          return (
            <Dialog
              title={t('tierPolicy.effortMapEditTitle')}
              subtitle={t('tierPolicy.effortMapHint')}
              onClose={() => setMapTarget(null)}
              closeLabel={t('common.close')}
              width={460}
              footerLeft={
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  {/* Thinking FLOOR as a one-click map fill: pick a minimum,
                      every client level below it maps to that level. Pure
                      effortMap — no separate floor field. The picker resets
                      after each fill (value pinned to ''). */}
                  <Combobox
                    value={''}
                    onChange={(v) => applyMinEffort(mapTarget.tier, mapTarget.index, v)}
                    placeholder={t('tierPolicy.minEffortBtn')}
                    clearable={false}
                    options={EFFORT_LEVELS.filter((l) => l !== 'none' && l !== 'minimal').map((l) => ({
                      value: l,
                      label: `${l} ${t(`op.${EFFORT_I18N_KEY[l as ReasoningEffort]}`)}`,
                    }))}
                    style={{ width: 170, fontSize: 'var(--text-sm)', padding: '4px 8px' }}
                    panelMinWidth={200}
                  />
                  <button
                    className="btn"
                    onClick={() => clearEffortMap(mapTarget.tier, mapTarget.index)}
                  >
                    <X size={ICON_SIZE['sm']} />
                    <span>{t('tierPolicy.clearEffortMap')}</span>
                  </button>
                </div>
              }
              footerRight={
                <button className="btn btn-primary" onClick={() => setMapTarget(null)}>
                  {t('common.confirm')}
                </button>
              }
            >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {/* Table header band: left = owning tier, right = model id
                      (moved here from the dialog title so the header carries
                      the full tier+model context the title used to lack). */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: EFFORT_MAP_GRID,
                      columnGap: '10px',
                      alignItems: 'center',
                      paddingBottom: '6px',
                      borderBottom: '1px solid var(--divider)',
                    }}
                  >
                    <span
                      style={{
                        gridColumn: '1 / 3',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontSize: 'var(--text-sm)',
                        fontWeight: 'var(--font-semibold)',
                        color: tierMeta.color,
                        overflow: 'hidden',
                        whiteSpace: 'nowrap',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      <tierMeta.icon size={ICON_SIZE['xs']} />
                      <span>{t(tierMeta.labelKey)}</span>
                    </span>
                    <span
                      data-tip={row.pattern}
                      style={{
                        fontFamily: FONT_MONO,
                        fontSize: 'var(--text-xs)',
                        color: 'var(--text-muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {row.pattern}
                    </span>
                  </div>
                  {EFFORT_LEVELS.map((lvl) => (
                    <div
                      key={lvl}
                      style={{ display: 'grid', gridTemplateColumns: EFFORT_MAP_GRID, columnGap: '10px', alignItems: 'center' }}
                    >
                      <span
                        data-tip={t(`op.${EFFORT_I18N_KEY[lvl]}`)}
                        style={{ width: '78px', flexShrink: 0, display: 'flex', alignItems: 'baseline', gap: '4px', overflow: 'hidden' }}
                      >
                        <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', flexShrink: 0 }}>
                          {lvl}
                        </span>
                        <span
                          style={{
                            fontSize: 'var(--text-2xs)',
                            color: 'var(--text-dim)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {t(`op.${EFFORT_I18N_KEY[lvl]}`)}
                        </span>
                      </span>
                      <span style={{ color: 'var(--text-dim)', textAlign: 'center' }}>→</span>
                      <Combobox
                        value={row.effortMap[lvl] ?? ''}
                        onChange={(v) => updateEffortMap(mapTarget.tier, mapTarget.index, lvl, v)}
                        options={targetOptions}
                        style={{ width: '100%', fontSize: 'var(--text-sm)', padding: '5px 10px' }}
                        panelMinWidth={170}
                      />
                    </div>
                  ))}
                </div>
            </Dialog>
          );
        })()}

      {/* Pre-save check warnings  — non-blocking, user decides. */}
      {saveWarnings && (
        <Dialog
          title={t('tierPolicy.saveCheckTitle')}
          onClose={() => setSaveWarnings(null)}
          closeLabel={t('common.close')}
          width={560}
          footerRight={
            <>
              <button className="btn" onClick={() => setSaveWarnings(null)}>
                {t('tierPolicy.saveCheckBack')}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const tier = pendingSaveTier;
                  setSaveWarnings(null);
                  setPendingSaveTier(null);
                  if (tier) void doSaveTier(tier);
                }}
              >
                {t('tierPolicy.saveCheckContinue')}
              </button>
            </>
          }
        >
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>{t('tierPolicy.saveCheckIntro')}</div>
          <ul style={{ margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {saveWarnings.map((w, i) => (
              <li key={i} style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-amber, var(--accent))', lineHeight: 'var(--leading-snug)'}}>
                {w.kind === 'deadCombo'
                  ? t('tierPolicy.saveCheckDeadCombo', { tier: w.tier ?? '', combo: (w.pattern ?? '').slice('combo:'.length) })
                  : w.kind === 'windowBelowRung'
                    ? t('tierPolicy.saveCheckWindowBelowRung', {
                        tier: w.tier ?? '',
                        model: w.model ?? '',
                        window: String(w.window ?? ''),
                        rung: String(w.rung ?? ''),
                      })
                    : t('tierPolicy.saveCheckOrphan', { tier: w.tier ?? '', pattern: w.pattern ?? '' })}
              </li>
            ))}
          </ul>
        </Dialog>
      )}
    </div>
  );
};
