import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Layers, Plus, Trash2, ArrowUp, ArrowDown, ArrowRightLeft, ArrowUpDown, AlertTriangle, Search, Pencil, X, Wand2, GripVertical, Power, Zap, Loader2, Sparkles } from 'lucide-react';
import { createPortal } from 'react-dom';
import { api, opencodeApi, type ComboView, type ComboMemberView, type ComboTestResult, type GatewayModelRow } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { useBodyScrollLock } from '../lib/useBodyScrollLock';
import { Combobox } from '../components/Combobox';
import { ModelPicker } from '../components/ModelPicker';
import { Dialog } from '../components/Dialog';
import { InfoTip } from '../components/InfoTip';
import {
  DROPDOWN_PANEL_Z,
  dropdownSurfaceStyle,
  positionDropdown,
  type DropdownPosition,
} from '../components/dropdown';
import { Pagination } from '../components/Pagination';
import { fmtLatency } from '../lib/format';
import { EMPTY_GATEWAY_MODELS, buildModelOptions, useGatewayModels, type ModelListRow } from '../lib/gateway-models';
import { memberRuleMatch } from '../lib/glob';
import { modelDisplayName, modelMark, modelRefParts } from '../lib/model-options';
import { ProviderChip } from '../components/ProviderChip';
import { effortOptionList, EFFORT_I18N_KEY, EFFORT_LADDER, EFFORT_MAP_GRID, EFFORT_UNSET, normalizeEffortMap, serializeEffortMap, setMappedLevel, type ReasoningEffort } from '../lib/effort';

import { FONT_MONO } from '../lib/fonts';
import { MEMBER_ACTIONS_W, MEMBER_GUTTER_W, MEMBER_QUICK_CHIP_CAP, MEMBER_WEIGHT_INPUT } from '../lib/member-row-rails';
import { MEMBER_WEIGHT_MAX } from '../lib/defaults';
import { type SelectionStrategy, normalizeSelection } from '../lib/selection';
import { readProviderPriority } from '../lib/provider-priority';
import {
  buildAutoComboCandidates,
  cleanAutoGroupLabel,
  finalizeAutoGroups,
  sortAutoMembers,
  type AutoComboCandidate,
  type AutoComboGroup,
  type AutoComboMember,
  type AutoComboSource,
} from '../lib/combo-auto';
import { ICON_SIZE } from '../lib/icon-size';
/** Explicit label map — never derive the i18n key from the value: the canonical
 *  `weighted_round_robin` would camel-case into a key that does not exist.
 *  Anything outside the two rotation spellings reads as the default. */
const selectionLabelKey = (s: SelectionStrategy): string =>
  s === 'weighted_round_robin' ? 'combos.selWeighted' : s === 'round_robin' ? 'combos.selRoundRobin' : 'combos.selPriority';

/** Virtual model ids routing owns — a combo must never shadow them. */
const RESERVED_COMBO_IDS = new Set(['auto', 'lite', 'plus', 'pro', 'ultra']);
const COMBOS_PAGE_SIZE = 12;
const COMBOS_PAGE_SIZES = [12, 24, 48];
/** Combo cards show at most this many member chips; longer chains collapse into a "+N more" row. */
const COMBO_PREVIEW_MEMBERS = 6;


/** Same default as smart-assign: the middle rung reasons well without making
 *  a whole regrouping pass flagship-priced. */
const DEFAULT_REGROUP_DECIDER = 'plus';
const REGROUP_DECIDER_MEMORY_KEY = 'ocr_comboRegroup_decider';

/** Thinking-level vocabulary (mirrors backend EFFORT_LADDER via lib/effort). */
const EFFORT_LEVELS = EFFORT_LADDER;

interface MemberDraft {
  id: string;
  weight: number;
  /** This member's OWN thinking-level translation ('' / missing = passthrough).
   *  Each member carries its own table because one combo may mix models with
   *  different ladders — a block-wide table would flatten them. The gateway
   *  decides precedence; the console only edits the table. */
  effortMap: Record<string, string>;
}

interface ComboDraft {
  id: string;
  selection: SelectionStrategy;
  disabled: boolean;
  models: MemberDraft[];
  note: string;
}

/** Keep the operator's per-member settings when a regroup overwrites the
 *  membership: retained members stay in their established order (a priority
 *  strategy reads it), removed members drop, and new ones append at weight 1. */
const mergeAutoMembers = (existing: ComboDraft, members: readonly AutoComboMember[]): MemberDraft[] => {
  const wanted = new Set(members.map((m) => m.id));
  const seen = new Set<string>();
  const merged: MemberDraft[] = [];
  for (const prior of existing.models) {
    if (!wanted.has(prior.id) || seen.has(prior.id)) continue;
    merged.push(prior);
    seen.add(prior.id);
  }
  for (const m of members) {
    if (seen.has(m.id)) continue;
    merged.push({ id: m.id, weight: 1, effortMap: {} });
    seen.add(m.id);
  }
  return merged;
};

/** Reorder one saved combo's members by the console provider preference,
 *  preserving every member's weight/effort map. Unlisted providers keep the
 *  same id order auto-create uses, so both entry points agree. */
const sortDraftMembersByProvider = (
  models: readonly MemberDraft[],
  providerPriority: readonly string[],
): MemberDraft[] => {
  const byId = new Map(models.map((m) => [m.id, m]));
  return sortAutoMembers(models.map((m) => ({ id: m.id, connected: true })), providerPriority)
    .flatMap((m) => {
      const member = byId.get(m.id);
      return member ? [member] : [];
    });
};

/** Config payload → editable draft (members may arrive as strings or {id, weight}). */
const toDraft = (c: ComboView): ComboDraft => ({
  id: c.id,
  selection: normalizeSelection(c.selection),
  disabled: c.disabled === true,
  models: (c.members || []).map((m: ComboMemberView) => ({ id: m.id, weight: m.weight ?? 1, effortMap: normalizeEffortMap(m.effortMap) })),
  note: c.note || '',
});

/** Draft → config payload; a weight-1, map-less member serializes as a bare string for readable YAML. */
const toPayload = (d: ComboDraft) => {
  return {
    id: d.id.trim(),
    selection: d.selection,
    ...(d.disabled ? { disabled: true } : {}),
    ...(d.note.trim() ? { note: d.note.trim() } : {}),
    // An empty member table is OMITTED, never `{}`: on the read side `undefined`
    // means passthrough, and the config sanitizer drops an empty map for the same reason.
    models: d.models.map(m => {
      const effortMap = serializeEffortMap(m.effortMap);
      const hasMap = Object.keys(effortMap).length > 0;
      if (m.weight > 1 || hasMap) {
        return { id: m.id, ...(m.weight > 1 ? { weight: m.weight } : {}), ...(hasMap ? { effortMap } : {}) };
      }
      return m.id;
    }),
  };
};

/** Draft-level validation ('' = valid). Kept in sync between the drawer and card badges. */
const validateDraft = (draft: ComboDraft, all: ComboDraft[], selfIndex: number, modelIds: ReadonlySet<string>): string => {
  const id = draft.id.trim();
  if (!id) return 'combos.warnEmptyId';
  if (RESERVED_COMBO_IDS.has(id)) return 'combos.warnReservedId';
  if (modelIds.has(id)) return 'combos.warnShadowModel';
  if (all.some((c, i) => i !== selfIndex && c.id.trim() === id)) return 'combos.warnDupId';
  if (draft.models.length === 0) return 'combos.warnNoMembers';
  const seen = new Set<string>();
  for (const m of draft.models) {
    if (!m.id) return 'combos.warnEmptyMember';
    if (seen.has(m.id)) return 'combos.warnDupMember';
    seen.add(m.id);
  }
  return '';
};

const BREAKER_DOT_COLOR: Record<string, string> = {
  CLOSED: 'var(--accent-emerald)',
  OPEN: 'var(--accent-rose)',
  HALF_OPEN: 'var(--accent-amber)',
};

/** Breaker-state dot for one member chip on a combo card. */
const HealthDot: React.FC<{ member?: ComboMemberView }> = ({ member }) => {
  if (!member) return null; // unregistered — the chip itself is already styled as a warning
  const color = BREAKER_DOT_COLOR[member.breakerState || 'CLOSED'] || BREAKER_DOT_COLOR.CLOSED;
  return (
    <span
      title={member.breakerState || 'CLOSED'}
      style={{ width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0 }}
    />
  );
};

/**
 * The member list is structurally `realRows ++ [addRow]`: the LAST slot is always
 * a blank row used to append, so there is no "add member" button and no way to
 * end up with zero rows. Typing an id into the add-row promotes it into the real
 * range and a fresh blank takes its place (the row keeps its key/index, so focus
 * and caret survive the promotion).
 *
 * The add-row is a rendering slot, never data: validation and save both go
 * through `realMembers`, so config.yaml can never receive an empty member and the
 * cards/counts on the page never see the phantom row.
 */
const BLANK_MEMBER = (): MemberDraft => ({ id: '', weight: 1, effortMap: {} });
/**
 * The add-row and the real rows must share one leading gutter and one trailing
 * action cell, otherwise their pickers and weight boxes sit a few px off each
 * other and the list reads as two different kinds of row. The rails themselves
 * are declared once in lib/member-row-rails (the tier editor uses the same
 * ones). MEMBER_ACTIONS_W is only the first-paint width here: the real one is
 * measured from the quick-add button (see actionsW) so the column is flush in
 * every locale.
 */
const withAddRow = (real: readonly MemberDraft[]): MemberDraft[] => [...real, BLANK_MEMBER()];
const realMembers = (models: readonly MemberDraft[]): MemberDraft[] => models.slice(0, -1);
/** Seed the editor from a saved draft: a trailing blank is adopted as the add-row. */
const asEditorList = (models: readonly MemberDraft[]): MemberDraft[] =>
  withAddRow(models.length > 0 && models[models.length - 1].id.trim() === '' ? models.slice(0, -1) : models);

/** Centered editor dialog for one combo (portal, Esc/backdrop close). */
const ComboDialog: React.FC<{
  draft: ComboDraft;
  isNew: boolean;
  all: ComboDraft[];
  selfIndex: number; // -1 for new
  /** Full gateway catalog; member candidates are filtered to connected providers. */
  models: readonly GatewayModelRow[];
  /** Provider ids whose credentials are connected (combo member candidates). */
  connected: ReadonlySet<string>;
  /** Every registered physical model id (incl. unconnected providers). */
  registeredIds: ReadonlySet<string>;
  /** Declared thinking levels per registered model id (catalog `efforts`). */
  modelEfforts: Readonly<Record<string, readonly string[]>>;
  onClose: () => void;
  onSave: (draft: ComboDraft) => Promise<boolean>;
}> = ({ draft, isNew, all, selfIndex, models, connected, registeredIds, modelEfforts, onClose, onSave }) => {
  const { t } = useI18n();
  const toast = useToast();
  /**
   * Registered rows of connected providers only — virtual tier aliases (auto +
   * bare tier names) and combos are owned_by 'omnicell-router'. Tier presence is
   * deliberately NOT the criterion: combos are the sanctioned way to call models
   * that no tier member list claims, so those must stay selectable here.
   */
  const isMemberCandidate = useCallback(
    (m: ModelListRow) => !!m.owned_by && m.owned_by !== 'omnicell-router' && connected.has(m.owned_by),
    [connected],
  );
  // Combo members are written into config VERBATIM, so the option is
  // config-bound: the id stays visible on the trigger, the name leads the panel row.
  const modelOptions = useMemo(
    () => buildModelOptions(models, { t, configBound: true, include: isMemberCandidate }),
    [models, t, isMemberCandidate],
  );
  // Display names for member ids, resolved with the same rule the pickers use.
  // Read-only context lines (the effort-map dialog's member band) lead with the
  // name and keep the full id in the tooltip; the member rows themselves stay
  // id-inline because they are config-bound picker triggers.
  const modelNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const m of models) {
      // Physical rows only: a tier/combo alias member must keep showing the
      // alias id — that id is the config value, not a label to prettify.
      if ((m.kind === 'model' || m.kind === 'variant') && m.id) {
        const dn = modelDisplayName(m.id, m.name);
        if (dn) names[m.id] = dn;
      }
    }
    return names;
  }, [models]);
  const [work, setWork] = useState<ComboDraft>(() => ({ ...draft, models: asEditorList(draft.models) }));
  const [pattern, setPattern] = useState('');
  /**
   * Wildcard bulk-add lives in a popover anchored to the add-row button, not in the
   * dialog body: a hit list of dozens of models would push the member list around.
   * It reuses the `Combobox` popup primitives (portal + fixed panel + outside-click)
   * so the two cannot drift, and it stays BELOW the Escape order: while it is open,
   * Escape cancels the popover instead of throwing away the whole draft.
   */
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickPos, setQuickPos] = useState<DropdownPosition | null>(null);
  const quickBtnRef = useRef<HTMLButtonElement>(null);
  const quickPanelRef = useRef<HTMLDivElement>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  /**
   * One action column for every row: the member rows hold three icon buttons and
   * the add-row one text button, and the label length is locale-dependent, so the
   * shared width is measured from the button instead of guessed. The trio then
   * stretches to the same box, which makes the column flush on BOTH edges.
   */
  const [actionsW, setActionsW] = useState<number | null>(null);
  const placeQuick = useCallback(
    () => setQuickPos(quickBtnRef.current ? positionDropdown(quickBtnRef.current, 340, 320) : null),
    []
  );
  const closeQuick = useCallback(() => {
    setQuickOpen(false);
    setPattern('');
  }, []);
  const [saving, setSaving] = useState(false);
  // Native HTML5 drag-and-drop for member rows. A row is only draggable while
  // its grip handle is held (gripIdx), so text selection inside the member
  // Combobox inputs keeps working.
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const [gripIdx, setGripIdx] = useState<number | null>(null);
  // Index (into the real member list) whose per-member map dialog is open.
  const [mapIdx, setMapIdx] = useState<number | null>(null);
  useBodyScrollLock(true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // While the quick-add popover is open, Escape cancels it, not the draft.
      if (quickOpen) {
        closeQuick();
        return;
      }
      // The per-member map dialog owns Escape while it is open — closing it must
      // not also throw away the whole combo draft.
      if (mapIdx !== null) {
        setMapIdx(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, quickOpen, closeQuick, mapIdx]);

  // Re-anchor while the dialog scrolls, and dismiss on pointerdown outside
  // trigger + panel (the same pair of rules Combobox applies to its own panel).
  useEffect(() => {
    if (!quickOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (quickPanelRef.current?.contains(target) || quickBtnRef.current?.contains(target)) return;
      closeQuick();
    };
    window.addEventListener('scroll', placeQuick, true);
    window.addEventListener('resize', placeQuick);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', placeQuick, true);
      window.removeEventListener('resize', placeQuick);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [quickOpen, placeQuick, closeQuick]);

  useEffect(() => {
    if (quickOpen) quickInputRef.current?.focus();
  }, [quickOpen]);

  useEffect(() => {
    const el = quickBtnRef.current;
    if (!el) return;
    // The button is flex-shrink:0 inside the cell, so its natural width never
    // depends on actionsW and measuring it cannot feed back into its own size.
    // A 0 reading means it has no layout box yet (this effect can run before the
    // portal subtree is laid out), NOT that the column is 0px wide: taking it
    // literally spills both action cells out of the row, so keep the fallback and
    // re-measure on the next frame instead.
    let raf = 0;
    const measure = () => {
      const w = el.offsetWidth;
      if (w > 0) setActionsW(w);
      else raf = requestAnimationFrame(measure);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  const actionCellW = actionsW ? `${actionsW}px` : MEMBER_ACTIONS_W;

  const members = realMembers(work.models);
  const warn = validateDraft({ ...work, models: members }, all, selfIndex, registeredIds);
  /**
   * Target levels for ONE member's map: the levels THAT member declares — a
   * level it does not serve would be clamped straight back by
   * `downgradeReasoning`. Falls back to the full ladder while the member id is
   * still unresolved (typed but not yet registered) so the operator is never
   * locked out. Each member carries its OWN table, so this is per-member, never
   * a union across the chain.
   */
  const levelsForMember = (id: string): readonly string[] => {
    const declared = new Set(modelEfforts[id] ?? []);
    const own = EFFORT_LEVELS.filter(l => declared.has(l));
    return own.length ? own : EFFORT_LEVELS;
  };
  const patch = (p: Partial<ComboDraft>) => setWork(prev => ({ ...prev, ...p }));

  /**
   * Edit one row. Writing an id into the add-row commits it as a member and opens
   * a new add-row below; a weight-only tweak does NOT commit (an id-less member
   * would light up the warnEmptyMember badge for what is still just an input).
   */
  const patchMember = (idx: number, p: Partial<MemberDraft>) =>
    setWork(prev => {
      const real = realMembers(prev.models);
      if (idx < real.length) {
        return { ...prev, models: withAddRow(real.map((m, i) => (i === idx ? { ...m, ...p } : m))) };
      }
      const next = { ...prev.models[prev.models.length - 1], ...p };
      return { ...prev, models: next.id.trim() ? withAddRow([...real, next]) : [...real, next] };
    });

  /** Fill a thinking FLOOR as effortMap rows — same one-click fill as the
   *  tier editor: every client level BELOW the chosen minimum maps to it;
   *  at-or-above levels keep their existing mapping. */
  const applyMinEffort = (idx: number, raw: string) => {
    if (!(EFFORT_LEVELS as readonly string[]).includes(raw)) return;
    const min = raw as ReasoningEffort;
    const minRank = EFFORT_LEVELS.indexOf(min);
    patchMember(idx, {
      effortMap: Object.fromEntries(
        EFFORT_LEVELS.filter(lvl => EFFORT_LEVELS.indexOf(lvl) < minRank).map(lvl => [lvl, min]),
      ),
    });
  };
  const removeMember = (idx: number) =>
    setWork(prev => ({ ...prev, models: withAddRow(realMembers(prev.models).filter((_, j) => j !== idx)) }));
  const moveMember = (idx: number, dir: -1 | 1) =>
    setWork(prev => {
      const next = realMembers(prev.models);
      const target = idx + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return { ...prev, models: withAddRow(next) };
    });
  /** Drag-and-drop reorder: move the member at `from` to position `to`. */
  const reorderMember = (from: number, to: number) =>
    setWork(prev => {
      const next = realMembers(prev.models);
      const [moved] = next.splice(from, 1);
      // Clamped so dropping on the add-row means "move to the end", and the
      // phantom row can never be pushed into the middle of the chain.
      next.splice(Math.min(to, next.length), 0, moved);
      return { ...prev, models: withAddRow(next) };
    });

  /**
   * A model already in the chain is not offered again. `ModelPicker` is
   * select-only (it never commits typed text), so excluding picked rows stops a
   * duplicate at the input instead of after it; `warnDupMember` stays in
   * `validateDraft` as the legacy-data backstop. A row always keeps its own id
   * so its label resolves.
   */
  const memberIds = useMemo(() => new Set(realMembers(work.models).map(m => m.id)), [work.models]);

  /**
   * Wildcard bulk-add is two-step: the input matches live and the hit list is
   * shown, and only the confirm (Enter is the same action once that list is on
   * screen) appends. Models already in the chain are reported as skipped instead
   * of being filtered out silently.
   *
   * Matching is the SAME member-rule vocabulary the tier page and the backend
   * speak (`memberRuleMatch`): `*` / `?` globs, no wildcard = substring, and a
   * registered full id pins only itself — never a longer sibling. A private
   * `*`-only anchored regex here used to diverge on all three counts.
   */
  const patternMatch = useMemo(() => {
    const p = pattern.trim();
    if (!p) return null;
    // The exact-pin test must read the FULL registered universe, not the
    // connected-only hit list: a registered model whose provider is offline
    // is still a registered id, so naming it exactly must not fall back to
    // substring and swallow a connected longer sibling.
    const registeredLower = new Set(Array.from(registeredIds, (id) => id.toLowerCase()));
    const isRegistered = (id: string) => registeredLower.has(id.trim().toLowerCase());
    const hits = modelOptions.filter(o => memberRuleMatch(p, o.value, isRegistered));
    return { fresh: hits.filter(o => !memberIds.has(o.value)), skipped: hits.filter(o => memberIds.has(o.value)) };
  }, [pattern, modelOptions, memberIds, registeredIds]);
  const commitPattern = () => {
    if (!patternMatch || patternMatch.fresh.length === 0) return;
    const add = patternMatch.fresh.map(o => ({ id: o.value, weight: 1, effortMap: {} }));
    setWork(prev => ({ ...prev, models: withAddRow([...realMembers(prev.models), ...add]) }));
    setPattern('');
    toast.success(t('combos.patternAdded', { count: add.length }));
  };

  const handleSave = async () => {
    if (warn || saving) return;
    setSaving(true);
    // The add-row is an input, not a member — it never leaves the dialog.
    const ok = await onSave({ ...work, models: members });
    setSaving(false);
    if (ok) onClose();
  };

  // Close on backdrop click only when BOTH press and release happen on the
  // overlay itself — a click that starts inside the form and ends on the
  // overlay (text-selection drag) must not dismiss the dialog. While the
  // quick-add popover is open the backdrop click belongs to that layer alone
  // (its own pointerdown handler dismisses it), so the draft survives.
  /**
   * Chips in the quick-add preview are a spot-check, not the decision (the count
   * line carries that), so each list is capped (`MEMBER_QUICK_CHIP_CAP`, shared
   * with the tier editor) and the tail collapses into one `+N` chip whose
   * tooltip still names every hidden id. Keeps the popover about half as tall
   * for a broad wildcard like `*`.
   */
  const chipTail = (list: { value: string; label: string }[]) => {
    const hidden = list.slice(MEMBER_QUICK_CHIP_CAP);
    if (hidden.length === 0) return null;
    return (
      <span
        title={hidden.map(o => o.value).join('\n')}
        style={{
          fontFamily: FONT_MONO,
          fontSize: 'var(--text-2xs)',
          padding: '2px 6px',
          borderRadius: '4px',
          border: '1px solid var(--divider)',
          color: 'var(--text-dim)',
        }}
      >
        +{hidden.length}
      </span>
    );
  };

  const mouseDownOnOverlay = React.useRef(false);

  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 210,
        background: 'var(--scrim)',
        display: 'flex',
        overflowY: 'auto',
        padding: '16px',
        animation: 'ocr-fade-in 0.15s ease',
      }}
      onMouseDown={e => {
        mouseDownOnOverlay.current = e.target === e.currentTarget && !quickOpen;
      }}
      onMouseUp={e => {
        setGripIdx(null); // disable even if the pointer left the grip handle
        if (!quickOpen && mouseDownOnOverlay.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="card"
        style={{
          margin: 'auto',
          width: '100%',
          maxWidth: 640,
          maxHeight: '85vh',
          overflow: 'hidden',
          boxShadow: '0 20px 40px rgba(0,0,0,0.6)',
          display: 'flex',
          flexDirection: 'column',
          animation: 'ocr-pop-in 0.18s ease',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '14px 16px',
            borderBottom: '1px solid var(--divider)',
          }}
        >
          <Layers size={ICON_SIZE['md']} color="var(--accent)" />
          <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)'}}>
            {isNew ? t('combos.newCombo') : `${t('combos.edit')} · ${draft.id || '…'}`}
          </span>
          <button className="btn btn-secondary btn-icon-md" style={{ marginLeft: 'auto' }} onClick={onClose}>
            <X size={ICON_SIZE['sm']} />
          </button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
              {t('combos.comboId')}
            </label>
            <input
              type="text"
              placeholder={t('combos.comboIdPlaceholder')}
              value={work.id}
              onChange={e => patch({ id: e.target.value })}
              className="input"
              style={{ fontFamily: FONT_MONO }}
            />
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
              {t('combos.selection')}
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              {(['priority', 'weighted_round_robin', 'round_robin'] as SelectionStrategy[]).map(s => (
                <button
                  key={s}
                  type="button"
                  className={work.selection === s ? 'btn btn-primary' : 'btn'}
                  style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                  onClick={() => patch({ selection: s })}
                >
                  {t(selectionLabelKey(s))}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('combos.members')}
              </label>
              <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                {t('combos.memberCount', { count: members.length })}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {work.models.map((member, mIdx) => {
                const isAddRow = mIdx === work.models.length - 1;
                const known = registeredIds.has(member.id);
                return (
                  <div
                    key={mIdx}
                    draggable={gripIdx === mIdx}
                    onDragStart={e => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', String(mIdx)); // Firefox requires data to start a drag
                      setDragIdx(mIdx);
                    }}
                    onDragOver={e => {
                      if (dragIdx === null) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (overIdx !== mIdx) setOverIdx(mIdx);
                    }}
                    onDrop={e => {
                      e.preventDefault();
                      if (dragIdx !== null && dragIdx !== mIdx) reorderMember(dragIdx, mIdx);
                      setDragIdx(null);
                      setOverIdx(null);
                      setGripIdx(null);
                    }}
                    onDragEnd={() => {
                      setDragIdx(null);
                      setOverIdx(null);
                      setGripIdx(null);
                    }}
                    style={{
                      display: 'flex',
                      gap: '6px',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      borderRadius: '6px',
                      border: dragIdx !== null && overIdx === mIdx && dragIdx !== mIdx
                        ? '1px dashed var(--accent)'
                        : isAddRow
                          ? '1px dashed var(--divider)'
                          : '1px solid transparent',
                      opacity: dragIdx === mIdx ? 0.4 : 1,
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        // The add-row rail holds only the +, so center it there;
                        // real rows stay left-packed (grip + number).
                        justifyContent: isAddRow ? 'center' : undefined,
                        gap: '6px',
                        width: MEMBER_GUTTER_W,
                        flexShrink: 0,
                        color: 'var(--text-dim)',
                      }}
                    >
                      {isAddRow ? <Plus size={ICON_SIZE['sm']} /> : (
                        <span
                          title={t('combos.dragSort')}
                          onMouseDown={() => setGripIdx(mIdx)}
                          onMouseUp={() => setGripIdx(null)}
                          style={{ cursor: 'grab', display: 'inline-flex' }}
                        >
                          <GripVertical size={ICON_SIZE['sm']} />
                        </span>
                      )}
                      {/* Real rows carry their 1-based chain number; the
                          add-row drops that cell entirely (the picker's start
                          x comes from the fixed gutter width, not this cell),
                          leaving the rail empty so the + centers in it. */}
                      {!isAddRow && (
                        <span style={{ fontSize: 'var(--text-xs)', width: '22px', textAlign: 'right' }}>
                          {`${mIdx + 1}.`}
                        </span>
                      )}
                    </span>
                    <ModelPicker
                      models={models}
                      include={isMemberCandidate}
                      exclude={(m) => memberIds.has(m.id) && m.id !== member.id}
                      value={member.id}
                      onChange={v => patchMember(mIdx, { id: v })}
                      placeholder={isAddRow ? t('combos.addRowPlaceholder') : t('combos.memberPlaceholder')}
                      panelMinWidth={360}
                      style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', flex: 1, minWidth: '220px' }}
                    />
                    {/* ONLY `weighted_round_robin` reads member weight (rotation
                        share); priority and round_robin ignore it, so the field
                        is not offered under them. */}
                    {work.selection === 'weighted_round_robin' && (
                      <label
                        style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
                      >
                        {t('combos.weight')}
                        <input
                          type="number"
                          min={1}
                          max={MEMBER_WEIGHT_MAX}
                          value={member.weight}
                          onChange={e => patchMember(mIdx, { weight: Math.min(MEMBER_WEIGHT_MAX, Math.max(1, Number(e.target.value) || 1)) })}
                          className="input"
                          style={MEMBER_WEIGHT_INPUT}
                        />
                      </label>
                    )}
                    {!isAddRow && member.id && (() => {
                      const mapped = Object.values(member.effortMap).filter(Boolean).length;
                      return (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                          data-tip={t('tierPolicy.effortMapHint')}
                          onClick={() => setMapIdx(mIdx)}
                        >
                          <ArrowRightLeft size={ICON_SIZE['2xs']} />
                          <span style={{ marginLeft: 4 }}>{mapped > 0 ? `${t('tierPolicy.effortMapBtn')} ${mapped}` : t('tierPolicy.effortMapBtn')}</span>
                        </button>
                      );
                    })()}
                    {!isAddRow && (
                      <div
                        style={{
                          display: 'flex',
                          gap: '4px',
                          width: actionCellW,
                          justifyContent: 'space-between',
                          flexShrink: 0,
                        }}
                      >
                        <button
                          className="btn btn-xs btn-icon"
                          disabled={mIdx === 0}
                          onClick={() => moveMember(mIdx, -1)}
                          title={t('combos.moveUp')}
                        >
                          <ArrowUp size={ICON_SIZE['sm']} />
                        </button>
                        <button
                          className="btn btn-xs btn-icon"
                          disabled={mIdx >= members.length - 1}
                          onClick={() => moveMember(mIdx, 1)}
                          title={t('combos.moveDown')}
                        >
                          <ArrowDown size={ICON_SIZE['sm']} />
                        </button>
                        <button
                          className="btn btn-danger btn-xs btn-icon"
                          onClick={() => removeMember(mIdx)}
                        >
                          <Trash2 size={ICON_SIZE['sm']} />
                        </button>
                      </div>
                    )}
                    {isAddRow && (
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          width: actionCellW,
                          flexShrink: 0,
                        }}
                      >
                        <button
                          ref={quickBtnRef}
                          className="btn"
                          style={{ flexShrink: 0 }}
                          onClick={() => {
                            if (quickOpen) {
                              closeQuick();
                              return;
                            }
                            placeQuick();
                            setQuickOpen(true);
                          }}
                          title={t('combos.patternHint')}
                        >
                          <Wand2 size={ICON_SIZE['sm']} />
                          <span>{t('combos.quickAdd')}</span>
                        </button>
                      </div>
                    )}
                    {!known && member.id && (
                      <div style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '5px', fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
                        <AlertTriangle size={ICON_SIZE['xs']} />
                        <span>{t('combos.unregisteredWarn')}</span>
                      </div>
                    )}
                  </div>
                );
              })}
              {quickOpen &&
                quickPos &&
                createPortal(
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
                        {t('combos.quickAdd')}
                      </span>
                      <button
                        className="btn btn-xs btn-icon"
                        onClick={closeQuick}
                        title={t('common.cancel')}
                      >
                        <X size={ICON_SIZE['sm']} />
                      </button>
                    </div>
                    <input
                      ref={quickInputRef}
                      className="input"
                      style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO }}
                      placeholder={t('combos.patternPlaceholder')}
                      value={pattern}
                      onChange={e => setPattern(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitPattern();
                        }
                      }}
                    />
                    {!patternMatch ? (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>{t('combos.patternHint')}</span>
                    ) : (
                      <>
                        <span
                          style={{
                            fontSize: 'var(--text-xs)',
                            // Rose only for a real miss — everything-already-present is
                            // informational, not an error.
                            color:
                              !patternMatch.fresh.length && !patternMatch.skipped.length
                                ? 'var(--accent-rose)'
                                : 'var(--text-dim)',
                          }}
                        >
                          {patternMatch.fresh.length
                            ? t('combos.patternPreview', { count: patternMatch.fresh.length, skipped: patternMatch.skipped.length })
                            : patternMatch.skipped.length
                              ? t('combos.patternAllPresent')
                              : t('combos.patternNoMatch')}
                        </span>
                        {patternMatch.fresh.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', maxHeight: '160px', overflowY: 'auto' }}>
                            {patternMatch.fresh.slice(0, MEMBER_QUICK_CHIP_CAP).map(o => (
                              <span
                                key={o.value}
                                title={o.label}
                                style={{
                                  fontFamily: FONT_MONO,
                                  fontSize: 'var(--text-2xs)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  background: 'var(--bg-elev)',
                                  color: 'var(--text-muted)',
                                }}
                              >
                                {o.value}
                              </span>
                            ))}
                            {chipTail(patternMatch.fresh)}
                          </div>
                        )}
                        {patternMatch.skipped.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' }}>
                            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('combos.patternSkipped')}</span>
                            {patternMatch.skipped.slice(0, MEMBER_QUICK_CHIP_CAP).map(o => (
                              <span
                                key={o.value}
                                title={o.label}
                                style={{
                                  fontFamily: FONT_MONO,
                                  fontSize: 'var(--text-2xs)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  border: '1px solid var(--divider)',
                                  color: 'var(--text-dim)',
                                }}
                              >
                                {o.value}
                              </span>
                            ))}
                            {chipTail(patternMatch.skipped)}
                          </div>
                        )}
                      </>
                    )}
                    <button
                      className="btn btn-sm"
                      style={{ alignSelf: 'flex-end' }}
                      onClick={commitPattern}
                      disabled={!patternMatch || patternMatch.fresh.length === 0}
                    >
                      {patternMatch && patternMatch.fresh.length > 0
                        ? t('combos.patternConfirm', { count: patternMatch.fresh.length })
                        : t('combos.patternAdd')}
                    </button>
                  </div>,
                  document.body
                )}
            </div>
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
              {t('combos.noteLabel')}
            </label>
            <textarea
              className="input"
              rows={2}
              placeholder={t('combos.notePlaceholder')}
              value={work.note}
              onChange={e => patch({ note: e.target.value })}
              style={{ fontSize: 'var(--text-sm)', resize: 'vertical' }}
            />
          </div>

          {warn && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>
              <AlertTriangle size={ICON_SIZE['sm']} />
              <span>{t(warn)}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '10px',
            padding: '12px 16px',
            borderTop: '1px solid var(--divider)',
          }}
        >
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn btn-primary" onClick={handleSave} disabled={!!warn || saving}>
            {t('combos.saveBtn')}
          </button>
        </div>
      </div>
      {/* Per-member thinking-level table (ADR-0003): ONE table per model, so a
          chain may mix models with different ladders without flattening them. */}
      {mapIdx !== null && members[mapIdx] && (() => {
        const member = members[mapIdx];
        const targetOptions = [
          { value: '', label: t('tierPolicy.effortPassthrough') },
          ...effortOptionList(t, levelsForMember(member.id)).filter(o => o.value !== EFFORT_UNSET),
        ];
        const mapped = Object.values(member.effortMap).filter(Boolean).length;
        return (
          <Dialog
            title={t('tierPolicy.effortMapEditTitle')}
            subtitle={t('tierPolicy.effortMapHint')}
            onClose={() => setMapIdx(null)}
            closeLabel={t('common.close')}
            width={460}
            footerLeft={
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                {/* Thinking FLOOR as a one-click map fill — same as the tier
                    editor's dialog. The picker resets after each fill. */}
                <Combobox
                  value={''}
                  onChange={(v) => applyMinEffort(mapIdx, v)}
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
                  onClick={() => patchMember(mapIdx, { effortMap: {} })}
                  disabled={mapped === 0}
                >
                  <X size={ICON_SIZE['xs']} />
                  <span style={{ marginLeft: 4 }}>{t('tierPolicy.clearEffortMap')}</span>
                </button>
              </div>
            }
            footerRight={
              <button className="btn btn-primary" onClick={() => setMapIdx(null)}>
                {t('common.confirm')}
              </button>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {/* Context band: which member this table belongs to. */}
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
                  data-tip={member.id}
                  style={{
                    gridColumn: '1 / -1',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontFamily: FONT_MONO,
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {/* name leads, provider chip pinned right (same rule as the card rows) */}
                  {modelMark(member.id, modelNames[member.id] ?? '', 16)}
                  {(() => {
                    const p = modelRefParts(member.id);
                    return (
                      <>
                        <span style={{ flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{modelNames[member.id] ?? p.model}</span>
                        {p.provider && <ProviderChip ns={p.provider} />}
                      </>
                    );
                  })()}
                </span>
              </div>
              {EFFORT_LEVELS.map(lvl => (
                <div key={lvl} style={{ display: 'grid', gridTemplateColumns: EFFORT_MAP_GRID, columnGap: '10px', alignItems: 'center' }}>
                  <span
                    data-tip={t(`op.${EFFORT_I18N_KEY[lvl]}`)}
                    style={{ width: '78px', flexShrink: 0, display: 'flex', alignItems: 'baseline', gap: '4px', overflow: 'hidden' }}
                  >
                    <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', flexShrink: 0 }}>{lvl}</span>
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t(`op.${EFFORT_I18N_KEY[lvl]}`)}
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-dim)', textAlign: 'center' }}>→</span>
                  <Combobox
                    value={member.effortMap[lvl] ?? ''}
                    onChange={v => patchMember(mapIdx, { effortMap: setMappedLevel(member.effortMap, lvl, v) })}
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
    </div>,
    document.body
  );
};

/**
 * Create picker shared by both entry points. `auto` groups the CURRENT
 * physical catalog by display name; `ai` asks a decider model for a fresh
 * partition first. Both modes show the same review list, checkbox selection
 * and create footer, so id/conflict policy never forks.
 */
const ComboCreateDialog: React.FC<{
  mode: 'auto' | 'ai';
  existingComboIds: ReadonlyMap<string, string>;
  onClose: () => void;
  /** Resolves true when the whole section was persisted (dialog then closes). */
  onCreate: (candidates: AutoComboCandidate[]) => Promise<boolean>;
  /** Switch between name-based grouping and the independent AI regroup view. */
  onSwitchMode: (mode: 'auto' | 'ai') => void;
}> = ({ mode, existingComboIds, onClose, onCreate, onSwitchMode }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [candidates, setCandidates] = useState<AutoComboCandidate[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  /** Full gateway-model list: the decider picker offers the same universe as
   *  smart-assign (virtual aliases resolve through the backend cascade). */
  const [models, setModels] = useState<AutoComboSource[] | null>(null);
  /** Connected provider ids, for the per-member reachability marker. */
  const [connectedProviders, setConnectedProviders] = useState<ReadonlySet<string>>(new Set());
  /** Provider ids in consumption order; edited on the Providers page and read
   *  once per dialog mount. */
  const [providerPriority] = useState<string[]>(readProviderPriority);
  const providerPriorityRef = useRef(providerPriority);
  providerPriorityRef.current = providerPriority;
  /** Collision universe for re-finalizing AI-regrouped groups. */
  const [takenModelIds, setTakenModelIds] = useState<ReadonlySet<string>>(new Set());
  const [aiBusy, setAiBusy] = useState(false);
  const [decider, setDecider] = useState(
    () => localStorage.getItem(REGROUP_DECIDER_MEMORY_KEY) || DEFAULT_REGROUP_DECIDER,
  );
  const [resolvedDecider, setResolvedDecider] = useState('');

  useEffect(() => {
    // StrictMode double-invokes this effect: a stale load must never overwrite
    // a preview the operator already built.
    let alive = true;
    // A mode switch must not show the previous mode's rows or filter state.
    setCandidates(null);
    setSelected(new Set());
    setFilter('');
    setError('');
    // One-shot paired read (catalog + providers): this wizard resets on
    // effect re-runs, so it must not ride shared-cache revalidation mid-selection.
    Promise.all([api.listGatewayModels(), opencodeApi.listProviders()])
      .then(([gatewayModels, provRes]) => {
        if (!alive) return;
        const connected = new Set((provRes.providers || []).filter((p) => p.auth?.connected).map((p) => p.id));
        const reserved = new Set([...RESERVED_COMBO_IDS].map((id) => id.toLowerCase()));
        const taken = new Set(
          gatewayModels.filter((m) => m.kind === 'model' || m.kind === 'variant').map((m) => m.id.toLowerCase()),
        );
        setModels(gatewayModels);
        setConnectedProviders(connected);
        setTakenModelIds(taken);
        if (mode === 'auto') {
          const next = buildAutoComboCandidates(
            gatewayModels,
            connected,
            existingComboIds,
            reserved,
            taken,
            providerPriorityRef.current,
          );
          setCandidates(next);
          // Start with nothing checked: a fresh window never carries a previous
          // selection, and which groups to create is the operator's call.
          setSelected(new Set());
        } else {
          // The AI dialog starts empty: the preview appears after a regroup.
          setCandidates([]);
          setSelected(new Set());
        }
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [existingComboIds, mode]);

  /** The AI regroups every physical model, independent of the filter and of
   *  the current preview's grouping. */
  const sourceModels = useMemo(
    () => (models || []).filter((m) => m.kind === 'model' && m.id),
    [models],
  );

  /** One member record per physical model, carrying its live reachability.
   *  Built from the catalog, not from candidates: the AI dialog has no
   *  deterministic preview to borrow the members from. */
  const sourceMembers = useMemo(() => {
    const members = new Map<string, AutoComboMember>();
    for (const model of sourceModels) {
      members.set(model.id, {
        id: model.id,
        provider: model.owned_by || model.id.split('/')[0],
        connected: model.owned_by === 'local' || Boolean(model.owned_by && connectedProviders.has(model.owned_by)),
      });
    }
    return members;
  }, [sourceModels, connectedProviders]);

  // Legal decider rows: variants are excluded (they pin an effort the decision
  // executor cannot apply); the picker itself renders through `ModelPicker`.
  const deciderModels = useMemo(
    () => (models || []).filter((m) => m.kind !== 'variant'),
    [models],
  );

  useEffect(() => {
    if (mode !== 'ai' || deciderModels.length === 0) return;
    if (decider && deciderModels.some((m) => m.id === decider)) return;
    const fallback = deciderModels.some((m) => m.id === DEFAULT_REGROUP_DECIDER) ? DEFAULT_REGROUP_DECIDER : '';
    if (fallback !== decider) setDecider(fallback);
  }, [deciderModels, decider, mode]);

  useEffect(() => {
    if (mode !== 'ai') return;
    setResolvedDecider('');
    if (!decider) return;
    let alive = true;
    api
      .resolveDecider(decider)
      .then((r) => {
        if (alive && r && r.resolved !== decider) setResolvedDecider(r.resolved);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [decider, mode]);

  const create = async () => {
    if (!candidates || selected.size === 0) return;
    setBusy(true);
    try {
      const picked = candidates
        .filter((c) => selected.has(c.id))
        .map((c) => ({ ...c, members: sortAutoMembers(c.members, providerPriority) }));
      if (await onCreate(picked)) onClose();
    } finally {
      setBusy(false);
    }
  };

  const filterQuery = filter.trim().toLowerCase();
  const visibleCandidates = useMemo(() => {
    if (!candidates) return [];
    if (!filterQuery) return candidates;
    return candidates.filter(
      (candidate) =>
        candidate.id.toLowerCase().includes(filterQuery) ||
        candidate.label.toLowerCase().includes(filterQuery) ||
        candidate.members.some((m) => m.id.toLowerCase().includes(filterQuery)),
    );
  }, [candidates, filterQuery]);

  const runAi = async () => {
    if (!decider || aiBusy || sourceModels.length === 0) return;
    setAiBusy(true);
    try {
      const res = await api.suggestComboGroups(
        decider,
        sourceModels.map((m) => ({ id: m.id, name: m.name, provider: m.owned_by })),
      );
      const nextGroups: AutoComboGroup[] = [];
      for (const group of res.groups || []) {
        const members: AutoComboMember[] = [];
        const seen = new Set<string>();
        for (const id of group.members) {
          const member = sourceMembers.get(id);
          if (!member || seen.has(id)) continue;
          seen.add(id);
          members.push(member);
        }
        if (members.length > 0) {
          nextGroups.push({ label: cleanAutoGroupLabel(group.label, members), named: true, members, aiGrouped: true });
        }
      }
      if (nextGroups.length === 0) {
        toast.error(t('combos.autoAiFailed'));
        return;
      }
      localStorage.setItem(REGROUP_DECIDER_MEMORY_KEY, decider);
      const next = finalizeAutoGroups(nextGroups, existingComboIds, RESERVED_COMBO_IDS, takenModelIds, providerPriority);
      setCandidates(next);
      // A fresh AI preview starts unchecked, like the name-based list.
      setSelected(new Set());
      toast.success(t('combos.autoAiApplied', { count: next.length }));
    } catch (err: unknown) {
      toast.error(`${t('combos.autoAiFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAiBusy(false);
    }
  };

  return (
    <Dialog
      title={t(mode === 'ai' ? 'combos.smartTitle' : 'combos.autoTitle')}
      subtitle={t(mode === 'ai' ? 'combos.smartHint' : 'combos.autoHint')}
      onClose={onClose}
      closeLabel={t('common.close')}
      closeDisabled={busy || aiBusy}
      width={720}
      headerActions={
        mode === 'auto' ? (
          <button
            type="button"
            className="btn"
            disabled={busy || aiBusy}
            onClick={() => onSwitchMode('ai')}
          >
            <Sparkles size={ICON_SIZE['sm']} />
            {t('combos.autoAiOpen')}
          </button>
        ) : undefined
      }
      footerLeft={
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            className="btn"
            disabled={busy || aiBusy || !visibleCandidates.some((c) => !c.conflict)}
            onClick={() =>
              setSelected((prev) => {
                const next = new Set(prev);
                for (const c of visibleCandidates) if (!c.conflict) next.add(c.id);
                return next;
              })
            }
          >
            {t('combos.autoSelectAll')}
          </button>
          <button
            className="btn"
            disabled={busy || aiBusy || selected.size === 0}
            onClick={() => setSelected(new Set())}
          >
            {t('combos.autoClear')}
          </button>

        </div>
      }
      footerRight={
        <>
          <button className="btn" onClick={onClose} disabled={busy || aiBusy}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void create()}
            disabled={busy || aiBusy || selected.size === 0}
          >
            {t('combos.autoCreateBtn', { count: selected.size })}
          </button>
        </>
      }
    >
      {error ? (
        <div style={{ color: 'var(--accent-rose)', fontSize: 'var(--text-sm)' }}>
          {t('common.failed')}
          {error}
        </div>
      ) : candidates === null ? (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('common.loading')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', minHeight: 0 }}>
          {mode === 'ai' && (
            <div
              aria-busy={aiBusy}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid var(--divider)',
                background: 'var(--bg-elev)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                <Sparkles size={ICON_SIZE['sm']} color="var(--accent)" style={{ marginTop: 2, flexShrink: 0 }} />
                <span style={{ flex: 1, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
                  {t('combos.autoAiHint')}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {t('combos.autoAiDecider')}
                </span>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <ModelPicker
                    models={models ?? []}
                    exclude={(m) => m.kind === 'variant'}
                    value={decider}
                    onChange={setDecider}
                    placeholder={t('combos.autoAiDecider')}
                    panelMinWidth={360}
                    disabled={aiBusy}
                  />
                </div>
                <button
                  className="btn btn-primary"
                  onClick={() => void runAi()}
                  disabled={aiBusy || !decider || sourceModels.length === 0}
                >
                  {aiBusy ? (
                    <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
                  ) : (
                    <Sparkles size={ICON_SIZE['sm']} />
                  )}
                  {t(candidates && candidates.length > 0 ? 'combos.autoAiRerun' : 'combos.autoAiRun')}
                </button>
              </div>
              {resolvedDecider && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO }}>
                  → {resolvedDecider}
                </div>
              )}
              {aiBusy && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {t('combos.autoAiBusy')}
                </div>
              )}
            </div>
          )}
          <div style={{ padding: '0 6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t('combos.autoProviderPriorityFromCards')}
          </div>
          {sourceModels.length === 0 ? (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('combos.autoEmpty')}</div>
          ) : candidates.length === 0 ? (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
              {t(mode === 'ai' ? 'combos.autoAiPrompt' : 'combos.autoEmpty')}
            </div>
          ) : (
            <>
          {/* The dialog body is a scroll container: a full-bleed input clips its
              outer focus ring on the top and sides, leaving only the bottom band
              visible — which reads as a drop shadow. Reserve the ring's spread. */}
          <div style={{ padding: 6 }}>
            <div style={{ position: 'relative' }}>
              <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }} />
              <input
                className="input"
                autoFocus
                placeholder={t('combos.autoFilterPlaceholder')}
                aria-label={t('combos.autoFilterPlaceholder')}
                value={filter}
                disabled={busy || aiBusy}
                onChange={(e) => setFilter(e.target.value)}
                style={{ paddingLeft: 30, paddingRight: filter ? 26 : 10, width: '100%' }}
              />
              {filter && !aiBusy && (
                <span
                  role="button"
                  aria-label={t('combos.autoFilterClear')}
                  title={t('combos.autoFilterClear')}
                  onClick={() => setFilter('')}
                  className="input-clear"
                >
                  <X size={ICON_SIZE['xs']} strokeWidth={2.5} />
                </span>
              )}
            </div>
          </div>
          <div style={{ padding: '0 6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-snug)'}}>
            {t('combos.autoOrderHint')}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', overflowY: 'auto', maxHeight: '58vh', paddingRight: '4px' }}>
            {visibleCandidates.length === 0 && (
              <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('combos.autoNoMatch')}</div>
            )}
            {visibleCandidates.map((c) => (
            <label
              key={`${c.id}:${c.label}`}
              style={{
                display: 'flex',
                gap: '10px',
                padding: '10px 12px',
                borderRadius: '8px',
                border: `1px solid ${c.conflict ? 'var(--accent-rose)' : c.updatesExisting ? 'var(--accent-amber)' : 'var(--divider)'}`,
                background: 'var(--bg-elev)',
                opacity: c.conflict ? 0.65 : 1,
                cursor: c.conflict ? 'not-allowed' : 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={selected.has(c.id)}
                disabled={busy || aiBusy || Boolean(c.conflict)}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (checked) next.add(c.id);
                    else next.delete(c.id);
                    return next;
                  });
                }}
                style={{ marginTop: '3px', flexShrink: 0 }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', wordBreak: 'break-all' }}>
                    {c.id || '—'}
                  </span>
                  {c.label !== c.id && c.label.toLowerCase() !== c.id && (
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', wordBreak: 'break-word' }}>{c.label}</span>
                  )}
                  {c.aiGrouped && (
                    <span
                      title={t('combos.autoAiBadge')}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                        fontSize: 'var(--text-2xs)',
                        color: 'var(--accent)',
                        border: '1px solid var(--divider)',
                        borderRadius: '999px',
                        padding: '1px 6px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <Sparkles size={ICON_SIZE['2xs']} />
                      {t('combos.autoAiBadge')}
                    </span>
                  )}
                  <span style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                    {t('combos.memberCount', { count: c.members.length })}
                  </span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                  {c.members.map((m) => (
                    <span
                      key={m.id}
                      title={m.connected ? m.id : `${m.id} — ${t('combos.autoOfflineMember')}`}
                      style={{
                        fontFamily: FONT_MONO,
                        fontSize: 'var(--text-2xs)',
                        padding: '2px 6px',
                        borderRadius: '4px',
                        border: `1px ${m.connected ? 'solid' : 'dashed'} ${m.connected ? 'var(--divider)' : 'var(--accent-amber)'}`,
                        color: m.connected ? 'var(--text-muted)' : 'var(--accent-amber)',
                        wordBreak: 'break-all',
                      }}
                    >
                      {m.id}
                    </span>
                  ))}
                </div>
                {c.updatesExisting && !c.conflict && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                    <ArrowRightLeft size={ICON_SIZE['xs']} />
                    <span>{t('combos.autoUpdateExisting')}</span>
                  </div>
                )}
                {c.conflict && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>
                    <AlertTriangle size={ICON_SIZE['xs']} />
                    <span>{t(c.conflict)}</span>
                  </div>
                )}
              </div>
            </label>
          ))}
          </div>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
};

export const CombosPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [combos, setCombos] = useState<ComboDraft[] | null>(null);
  // Introspection meta by combo id (active flag + member registered/tier/
  // breaker state) for card rendering.
  const [meta, setMeta] = useState<Record<string, ComboView>>({});
  const { data: gatewayModelsData } = useGatewayModels();
  const gatewayModels = gatewayModelsData ?? EMPTY_GATEWAY_MODELS;
  const [connectedProviders, setConnectedProviders] = useState<ReadonlySet<string>>(new Set());
  // Registered physical models only — virtual tier aliases (auto + bare tier
  // names) and combos are owned_by 'omnicell-router'. Tier presence is
  // deliberately NOT the criterion: combos are the sanctioned way to call
  // models that no tier member list claims, so those must stay selectable here.
  // Every registered physical model id (incl. unconnected providers) tells
  // "unregistered" apart from "provider offline" for existing members.
  const registeredIds = useMemo<ReadonlySet<string>>(
    () => new Set(gatewayModels.filter((m) => m.owned_by !== 'omnicell-router').map((m) => m.id)),
    [gatewayModels],
  );
  // Declared thinking levels per registered model id — the per-member map's
  // target column offers only levels that member can actually serve.
  const modelEfforts = useMemo<Record<string, readonly string[]>>(() => {
    const efforts: Record<string, readonly string[]> = {};
    for (const m of gatewayModels) {
      if (m.owned_by !== 'omnicell-router' && m.efforts?.length) efforts[m.id] = m.efforts;
    }
    return efforts;
  }, [gatewayModels]);
  // Physical model display names for the read-only surfaces (card member chips):
  // the name leads and the full id stays in the row tooltip, resolved with the
  // same rule as the pickers. Pattern quick-add chips and auto-create candidate
  // chips keep the id inline — those ids are exactly what gets written into
  // config.yaml, so the contract stays readable at a glance.
  const modelNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const m of gatewayModels) {
      if ((m.kind === 'model' || m.kind === 'variant') && m.id) {
        const dn = modelDisplayName(m.id, m.name);
        if (dn) names[m.id] = dn;
      }
    }
    return names;
  }, [gatewayModels]);
  const [editing, setEditing] = useState<{ draft: ComboDraft; index: number } | null>(null); // index -1 = new
  const [, setSaving] = useState(false);
  const [combosPage, setCombosPage] = useState(1);
  const [combosPageSize, setCombosPageSize] = useState(COMBOS_PAGE_SIZE);
  // Absolute combo indices whose member chain is expanded past COMBO_PREVIEW_MEMBERS.
  // Cleared whenever the list order could shift (paging / save) so indices never point at the wrong card.
  const [expandedCards, setExpandedCards] = useState<Set<number>>(new Set());
  // One-shot end-to-end combo tests (card ⚡ button): per-combo in-flight set
  // and last result; the result chip persists visually until the next click.
  const [testingCombos, setTestingCombos] = useState<Set<string>>(new Set());
  const [testResults, setTestResults] = useState<Record<string, ComboTestResult>>({});

  // Card-list drag-and-drop (same grip-drag pattern as the member rows in
  // ComboDialog): a card is only draggable while its grip is held, so text
  // selection on the cards keeps working.
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const [gripIdx, setGripIdx] = useState<number | null>(null);
  // Create picker mode: deterministic name groups or an AI regrouping.
  const [createMode, setCreateMode] = useState<'auto' | 'ai' | null>(null);
  /** Existing combo ids (lower-cased) → stored id; a regroup updates these in
   *  place and keeps their strategy, weights, effort maps and note. */
  const existingComboIds = useMemo<ReadonlyMap<string, string>>(
    () => new Map((combos || [])
      .filter((c) => c.id.trim())
      .map((c) => [c.id.trim().toLowerCase(), c.id.trim()] as const)),
    [combos],
  );

  const refreshMeta = useCallback(() => {
    api
      .getCombos()
      .then(res => {
        const next: Record<string, ComboView> = {};
        for (const c of res.combos || []) next[c.id] = c;
        setMeta(next);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    Promise.all([api.getCombos(), opencodeApi.listProviders()])
      .then(([comboRes, provRes]) => {
        const byId: Record<string, ComboView> = {};
        for (const c of comboRes.combos || []) byId[c.id] = c;
        setMeta(byId);
        setCombos((comboRes.combos || []).map(toDraft));
        const connected = new Set((provRes.providers || []).filter(p => p.auth?.connected).map(p => p.id));
        setConnectedProviders(connected);
      })
      .catch(err => {
        console.error('Failed to load combos:', err);
        setCombos([]);
      });
  }, []);

  /** Persist the whole combos list (server merges the section + hot-applies). */
  const persist = useCallback(
    async (next: ComboDraft[]) => {
      setSaving(true);
      try {
        await api.saveConfig({ combos: next.map(toPayload) });
        toast.success(t('combos.savedNotice'));
        refreshMeta();
        setExpandedCards(new Set()); // deletes can shift indices — drop per-card expansion
        return true;
      } catch (err: any) {
        toast.error(t('common.failed') + err.message);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [refreshMeta, t, toast]
  );

  const handleDrawerSave = useCallback(
    async (draft: ComboDraft): Promise<boolean> => {
      if (!combos) return false;
      const next = [...combos];
      if (editing && editing.index >= 0) next[editing.index] = draft;
      else next.push(draft);
      setCombos(next); // optimistic commit; revert on failure keeps the drawer state coherent
      const ok = await persist(next);
      if (!ok) setCombos(combos);
      return ok;
    },
    [combos, editing, persist]
  );

  /** Create or update one priority combo per checked auto-group, persisting the
   *  whole section in ONE save. Existing combos keep their strategy, weights,
   *  effort maps, note and order; only the membership is regrouped. */
  const handleCreateCombos = useCallback(
    async (candidates: AutoComboCandidate[]): Promise<boolean> => {
      if (!combos || candidates.length === 0) return false;
      const next = [...combos];
      const indexById = new Map(combos.map((c, i) => [c.id.trim().toLowerCase(), i]));
      for (const c of candidates) {
        const idx = indexById.get(c.id.trim().toLowerCase());
        if (idx === undefined) {
          next.push({
            id: c.id,
            selection: 'priority',
            disabled: false,
            models: c.members.map((m) => ({ id: m.id, weight: 1, effortMap: {} })),
            note: '',
          });
          continue;
        }
        const prior = next[idx];
        next[idx] = { ...prior, models: mergeAutoMembers(prior, c.members) };
      }
      setCombos(next);
      const saved = await persist(next);
      if (!saved) setCombos(combos);
      return saved;
    },
    [combos, persist],
  );

  const handleDelete = useCallback(
    async (idx: number) => {
      if (!combos) return;
      const target = combos[idx];
      const ok = await confirmDialog({
        title: t('combos.deleteTitle'),
        description: target.id,
        danger: true,
      });
      if (!ok) return;
      const next = combos.filter((_, i) => i !== idx);
      setCombos(next);
      const saved = await persist(next);
      if (!saved) setCombos(combos);
    },
    [combos, persist, t, confirmDialog]
  );

  /** Flip the operator-disable flag and persist the whole list (server hot-applies). */
  const handleToggleDisabled = useCallback(
    async (idx: number) => {
      if (!combos) return;
      const next = combos.map((c, i) => (i === idx ? { ...c, disabled: !c.disabled } : c));
      setCombos(next);
      const saved = await persist(next);
      if (!saved) setCombos(combos);
    },
    [combos, persist]
  );

  /** Apply the console provider preference to ONE saved combo's member chain.
   *  Weights/effort maps survive; the confirm gate keeps an accidental routing
   *  order change out, and an unset preference points at Auto-create. */
  const handleReorderCombo = useCallback(
    async (idx: number) => {
      if (!combos) return;
      const target = combos[idx];
      const priority = readProviderPriority();
      if (priority.length === 0) {
        toast.info(t('combos.reorderNoPriority'));
        return;
      }
      const ordered = sortDraftMembersByProvider(target.models, priority);
      if (ordered.every((m, i) => m.id === target.models[i]?.id)) {
        toast.info(t('combos.reorderUnchanged'));
        return;
      }
      const ok = await confirmDialog({
        title: t('combos.reorderTitle'),
        description: t('combos.reorderConfirm', { combo: target.id }),
        warning: true,
        confirmLabel: t('combos.reorderByPriority'),
      });
      if (!ok) return;
      const next = combos.map((c, i) => (i === idx ? { ...c, models: ordered } : c));
      setCombos(next);
      const saved = await persist(next);
      if (!saved) setCombos(combos);
    },
    [combos, confirmDialog, persist, t, toast],
  );

  /** Move the card at `from` to position `to` (list order = config order) and persist.
   *  Sole reorder path — grip drag only reaches cards on the current page; for
   *  cross-page moves the user widens the page size (48) or pages first. */
  const reorderCombo = useCallback(
    async (from: number, to: number) => {
      if (!combos || from === to || to < 0 || to >= combos.length) return;
      const next = [...combos];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      setExpandedCards(new Set()); // order shifted — member expansion may point at the wrong card
      setCombos(next);
      const saved = await persist(next);
      if (!saved) setCombos(combos);
    },
    [combos, persist]
  );

  /** One real minimal completion through the production pipeline. Precondition
   * throws (the id went inactive between render and click) localize via the
   * reasonCode; genuine chain failures show the gateway's own message. */
  const handleTest = useCallback(
    async (comboId: string) => {
      if (!comboId || testingCombos.has(comboId)) return;
      setTestingCombos(prev => new Set(prev).add(comboId));
      try {
        const res = await api.testCombo(comboId);
        setTestResults(prev => ({ ...prev, [comboId]: res }));
        if (res.ok) {
          const base = t('combos.testOk', { combo: comboId, model: res.modelUsed || '—', n: fmtLatency(res.latencyMs ?? NaN) });
          toast.success(
            res.failoverOccurred && res.failoverPath?.length
              ? base + t('combos.testOkFailover', { path: res.failoverPath.join(' → ') })
              : base
          );
        } else {
          toast.error(t('combos.testFailed', { combo: comboId, error: res.error || `HTTP ${res.httpStatus ?? '?'}` }));
        }
      } catch (err: any) {
        const failMsg = err?.reasonCode === 'combo_inactive' ? t('combos.testInactive') : err?.message || String(err);
        const failed: ComboTestResult = {
          status: 'ok',
          ok: false,
          combo: comboId,
          error: failMsg,
        };
        setTestResults(prev => ({ ...prev, [comboId]: failed }));
        toast.error(t('combos.testFailed', { combo: comboId, error: failMsg }));
      } finally {
        setTestingCombos(prev => {
          const next = new Set(prev);
          next.delete(comboId);
          return next;
        });
      }
    },
    [t, toast, testingCombos]
  );

  if (combos === null) {
    return <div style={{ color: 'var(--text-dim)' }}>Loading...</div>;
  }

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="card-header">
        <div className="card-title">
          <Layers size={ICON_SIZE['lg']} color="var(--accent)" />
          <span>{t('combos.title')}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button className="btn" onClick={() => setCreateMode('auto')} title={t('combos.autoHint')} disabled={combos === null}>
            <Wand2 size={ICON_SIZE['sm']} />
            <span>{t('combos.autoCreate')}</span>
          </button>
          <button className="btn" onClick={() => setCreateMode('ai')} title={t('combos.smartHint')} disabled={combos === null}>
            <Sparkles size={ICON_SIZE['sm']} />
            <span>{t('combos.smartCreate')}</span>
          </button>
          <button
            className="btn btn-primary"
            onClick={() => setEditing({ draft: { id: '', selection: 'priority', disabled: false, models: [{ id: '', weight: 1, effortMap: {} }], note: '' }, index: -1 })}
          >
            <Plus size={ICON_SIZE['sm']} />
            <span>{t('combos.addCombo')}</span>
          </button>
        </div>
      </div>

      {combos.length === 0 ? (
        <div style={{ fontSize: 'var(--text-md)', color: 'var(--text-dim)', padding: '16px 0' }}>{t('combos.empty')}</div>
      ) : (
        // 340px floor (was 300, the Guardrails stat-card width): a combo card
        // is denser than a stat card — index + health dot + name + provider
        // chip + weight must fit, and an ellipsis here eats the model tail,
        // which is the differentiating part of the id. auto-fill still
        // degrades to one column on narrow panes.
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '14px', flex: 1, minHeight: 0, overflowY: 'auto', alignContent: 'start' }}>
          {combos
            .slice((combosPage - 1) * combosPageSize, combosPage * combosPageSize)
            .map((combo, rel) => {
            // idx must stay the ABSOLUTE index into `combos` — edit/delete address by it.
            const idx = (combosPage - 1) * combosPageSize + rel;
            const comboMeta = meta[combo.id.trim()];
            const membersMeta = comboMeta?.members || [];
            const inactive = comboMeta ? comboMeta.active === false : false;
            const isDisabled = combo.disabled;
            const modelIds = registeredIds;
            const warn = validateDraft(combo, combos, idx, modelIds);
            // Unroutable = every member's registration probe came back false
            // (meta loaded, members configured) — the routing path fail-fasts
            // this combo, so the card must say so beyond per-chip styling.
            const unroutable =
              !warn && membersMeta.length > 0 && combo.models.length > 0 && membersMeta.every((m) => !m.registered);
            const cid = combo.id.trim();
            const testRes = testResults[cid];
            const isTesting = testingCombos.has(cid);
            const collapsed = combo.models.length > COMBO_PREVIEW_MEMBERS && !expandedCards.has(idx);
            const shownMembers = collapsed ? combo.models.slice(0, COMBO_PREVIEW_MEMBERS) : combo.models;
            return (
              <div
                key={idx}
                className="card"
                draggable={gripIdx === idx}
                onDragStart={e => {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', String(idx)); // Firefox requires data to start a drag
                  setDragIdx(idx);
                }}
                onDragOver={e => {
                  if (dragIdx === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (overIdx !== idx) setOverIdx(idx);
                }}
                onDrop={e => {
                  e.preventDefault();
                  if (dragIdx !== null && dragIdx !== idx) void reorderCombo(dragIdx, idx);
                  setDragIdx(null);
                  setOverIdx(null);
                  setGripIdx(null);
                }}
                onDragEnd={() => {
                  setDragIdx(null);
                  setOverIdx(null);
                  setGripIdx(null);
                }}
                style={{
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  margin: 0,
                  opacity: isDisabled ? 0.55 : dragIdx === idx ? 0.4 : 1,
                  borderColor: dragIdx !== null && overIdx === idx && dragIdx !== idx ? 'var(--accent)' : warn || inactive ? 'var(--accent-rose)' : undefined,
                  borderStyle: dragIdx !== null && overIdx === idx && dragIdx !== idx ? 'dashed' : undefined,
                }}
              >
                {/* Card head: grip + id + strategy badge */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span
                    title={t('combos.dragSort')}
                    onMouseDown={() => setGripIdx(idx)}
                    onMouseUp={() => setGripIdx(null)}
                    style={{ cursor: 'grab', color: 'var(--text-dim)', display: 'inline-flex', flexShrink: 0 }}
                  >
                    <GripVertical size={ICON_SIZE['sm']} />
                  </span>
                  <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', wordBreak: 'break-all' }}>
                    {combo.id.trim() || <span style={{ color: 'var(--accent-rose)' }}>—</span>}
                  </span>
                  {inactive && (
                    <span
                      title={t('combos.inactiveWarn')}
                      style={{ fontSize: 'var(--text-2xs)', padding: '2px 6px', borderRadius: '10px', color: 'var(--accent-rose)', border: '1px solid var(--accent-rose)', whiteSpace: 'nowrap' }}
                    >
                      {t('combos.inactiveBadge')}
                    </span>
                  )}
                  {isDisabled && (
                    <span
                      title={t('combos.disabledWarn')}
                      style={{ fontSize: 'var(--text-2xs)', padding: '2px 6px', borderRadius: '10px', color: 'var(--accent-amber)', border: '1px solid var(--accent-amber)', whiteSpace: 'nowrap' }}
                    >
                      {t('combos.disabledBadge')}
                    </span>
                  )}
                  <span
                    style={{
                      marginLeft: 'auto',
                      fontSize: 'var(--text-2xs)',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      border: '1px solid var(--card-border)',
                      color: 'var(--text-dim)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t(selectionLabelKey(combo.selection))}
                  </span>
                </div>

                {combo.note.trim() && (
                  <div
                    title={combo.note}
                    style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {combo.note}
                  </div>
                )}

                {/* Member chips (failover chain order) */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  {shownMembers.map((m, mIdx) => {
                    const mm = membersMeta.find(x => x.id === m.id);
                    const unregistered = m.id && mm && !mm.registered;
                    const dn = modelNames[m.id];
                    // Same rule as the /tiers rows: the provider goes into a
                    // chip and the text keeps the model half, so the config
                    // value stays reconstructable inline. Slash-less alias
                    // members (tier/combo refs) have no provider half and
                    // render verbatim — they ARE the config value.
                    const parts = modelRefParts(m.id);
                    const provider = mm?.provider || parts.provider;
                    return (
                      <div
                        key={mIdx}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '7px',
                          fontSize: 'var(--text-sm)',
                          padding: '5px 8px',
                          borderRadius: '6px',
                          background: 'var(--bg-elev)',
                          border: unregistered ? '1px dashed var(--accent-rose)' : '1px solid transparent',
                        }}
                      >
                        <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-2xs)', width: '14px' }}>{mIdx + 1}</span>
                        <HealthDot member={mm} />
                        {modelMark(m.id, dn ?? '', 16)}
                        <span title={m.id} style={{ flex: '1 1 auto', fontFamily: FONT_MONO, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {dn || parts.model || <span style={{ color: 'var(--accent-rose)' }}>{t('combos.warnEmptyMember')}</span>}
                        </span>
                        {/* Name leads; the provider chip rides the RIGHT edge so
                            the chips of stacked members align into one scan
                            column regardless of name length or ×weight (the
                            weight therefore sits BEFORE the chip, not at the
                            edge; in /tiers rows fact badges trail the chip,
                            so the chip stays inline there). The name is
                            flex:1, so nothing needs marginLeft:auto anymore. */}
                        {combo.selection === 'weighted_round_robin' && (m.weight ?? 1) > 1 && (
                          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>×{m.weight}</span>
                        )}
                        {provider && <ProviderChip ns={provider} />}
                      </div>
                    );
                  })}
                  {combo.models.length > COMBO_PREVIEW_MEMBERS && (
                    <button
                      className="btn btn-xs"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={e => {
                        e.stopPropagation();
                        setExpandedCards(prev => {
                          const next = new Set(prev);
                          if (next.has(idx)) next.delete(idx);
                          else next.add(idx);
                          return next;
                        });
                      }}
                    >
                      {collapsed
                        ? t('combos.showMoreMembers', { count: combo.models.length - COMBO_PREVIEW_MEMBERS })
                        : t('combos.collapseMembers')}
                    </button>
                  )}
                </div>

                {/* Card foot: count + actions — pinned to the card bottom so
                    footers align across cards of different member counts
                    (grid rows stretch cards to equal height). */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: 'auto', paddingTop: '2px' }}>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {combo.models.length} {t('combos.membersUnit')}
                  </span>
                  {/* Long hints stay out of the foot row — the rose border and
                      dashed member chips already carry the visible signal. */}
                  {(warn || unroutable) && <InfoTip variant="danger" text={t(warn || 'combos.warnAllUnregistered')} />}
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    {testRes && (
                      <span
                        style={{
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
                      className="btn btn-xs"
                      title={isTesting ? t('op.testing') : t('combos.testBtn')}
                      disabled={isTesting || inactive || !cid}
                      onClick={e => {
                        e.stopPropagation();
                        void handleTest(cid);
                      }}
                    >
                      {isTesting ? <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Zap size={ICON_SIZE['sm']} />}
                    </button>
                    <button
                      className="btn btn-xs btn-icon"
                      style={{ opacity: 1, color: isDisabled ? 'var(--accent-amber)' : undefined }}
                      title={isDisabled ? t('combos.enableBtn') : t('combos.disableBtn')}
                      onClick={e => {
                        e.stopPropagation();
                        void handleToggleDisabled(idx);
                      }}
                    >
                      <Power size={ICON_SIZE['sm']} />
                    </button>
                    {combo.models.length > 1 && (
                      <button
                        className="btn btn-xs btn-icon"
                        title={t('combos.reorderByPriority')}
                        onClick={e => {
                          e.stopPropagation();
                          void handleReorderCombo(idx);
                        }}
                      >
                        <ArrowUpDown size={ICON_SIZE['sm']} />
                      </button>
                    )}
                    <button
                      className="btn btn-xs btn-icon"
                      title={t('combos.edit')}
                      onClick={e => {
                        e.stopPropagation();
                        setEditing({ draft: { ...combo, models: combo.models.map(m => ({ ...m })) }, index: idx });
                      }}
                    >
                      <Pencil size={ICON_SIZE['sm']} />
                    </button>
                    <button
                      className="btn btn-danger btn-xs btn-icon"
                      onClick={e => {
                        e.stopPropagation();
                        void handleDelete(idx);
                      }}
                    >
                      <Trash2 size={ICON_SIZE['sm']} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {combos !== null && combos.length > 0 && (
        <Pagination
          page={combosPage}
          pageSize={combosPageSize}
          total={combos.length}
          onChange={p => { setCombosPage(p); setExpandedCards(new Set()); }}
          showSummary
          pageSizeOptions={COMBOS_PAGE_SIZES}
          onPageSizeChange={(s) => { setCombosPageSize(s); setCombosPage(1); setExpandedCards(new Set()); }}
        />
      )}

      {editing && (
        <ComboDialog
          draft={editing.draft}
          isNew={editing.index < 0}
          all={combos}
          selfIndex={editing.index}
          models={gatewayModels}
          connected={connectedProviders}
          registeredIds={registeredIds}
          modelEfforts={modelEfforts}
          onClose={() => setEditing(null)}
          onSave={handleDrawerSave}
        />
      )}

      {createMode && (
        <ComboCreateDialog
          mode={createMode}
          existingComboIds={existingComboIds}
          onClose={() => setCreateMode(null)}
          onCreate={handleCreateCombos}
          onSwitchMode={setCreateMode}
        />
      )}
    </div>
  );
};
