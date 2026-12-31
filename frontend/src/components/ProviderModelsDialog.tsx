import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Trash2, Download, Eye, EyeOff, Pencil, Check, X, Eraser, Loader2, AudioLines, Video, Thermometer, Wand2, Zap, Search, ArrowUp, ArrowDown } from 'lucide-react';
import { opencodeApi, type OpenCodeModelView, type CredentialHealth } from '../lib/api';
import { matchCatalogModel, catalogAutofillPatch, detectEffortLevel } from '../lib/catalogAutofill';
import { effortOptionList } from '../lib/effort';
import { modalityLabel } from '../lib/modality';
import { credentialDisplayName, credentialFallbackName } from '../lib/credential-name';
import { useI18n } from '../i18n/I18nContext';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { useBodyScrollLock } from '../lib/useBodyScrollLock';
import { useBackdropDismiss } from '../lib/useBackdropDismiss';
import { useModelTest, apiErrorText } from '../lib/useModelTest';
import { deleteModelReferenceWarning } from '../lib/model-references';
import { Combobox } from '../components/Combobox';
import { EgressIcon } from './EgressIcon';
import { Switch } from './Switch';
import { fmtLatency } from '../lib/format';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
/** Backdrop blur is opt-in per dialog (default: dim only, no blur). */
const overlayStyle = (blur: boolean): React.CSSProperties => ({
  position: 'fixed',
  inset: 0,
  zIndex: 200,
  background: 'var(--scrim)',
  backdropFilter: blur ? 'blur(8px)' : undefined,
  display: 'flex',
  overflowY: 'auto',
  padding: '16px',
  animation: 'ocr-fade-in 0.15s ease',
});

const dialogStyle: React.CSSProperties = {
  margin: 'auto',
  width: '100%',
  maxWidth: 860,
  maxHeight: '85vh',
  overflow: 'hidden', // inner regions scroll; header/actions stay pinned
  padding: '20px',
  boxShadow: '0 20px 40px rgba(0,0,0,0.6)',
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  animation: 'ocr-pop-in 0.18s ease',
};

const formOverlayStyle = (blur: boolean): React.CSSProperties => ({ ...overlayStyle(blur), zIndex: 210 });

const formDialogStyle: React.CSSProperties = {
  ...dialogStyle,
  maxWidth: 520,
};

/** Scrollable body region between a pinned header and pinned footer. */
const formBodyStyle: React.CSSProperties = {
  overflowY: 'auto',
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  paddingRight: 2,
};

const formFooterStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 10,
  paddingTop: 10,
  borderTop: '1px solid var(--divider)',
};

const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 8px',
  // Transparent rows + hairline separators (list-group): gray pill-per-row
  // stacked on the white dialog read as heavy blocks ("abrupt").
  fontSize: 'var(--text-sm)',
  cursor: 'default',
};

// Outline badges: transparent fill, border derived from the text hue (the
// bg param is legacy at call sites — kept for signature stability).
const badge = (color: string, _bg: string): React.CSSProperties => ({
  color,
  background: 'transparent',
  border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
  fontSize: 'var(--text-2xs)',
  fontWeight: 'var(--font-semibold)',
  padding: '1px 6px',
  borderRadius: 99,
  whiteSpace: 'nowrap',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
});

const fieldLabelStyle: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-semibold)',
  color: 'var(--text-dim)',
  display: 'block',
  marginBottom: 4,
};

const MODALITY_OPTIONS = ['text', 'image', 'audio', 'video', 'pdf'] as const;

/** One height for every control in the dialog header: the standard control tier
 *  (`--control-h-md`, 36px) that `.btn`, `.input` and Combobox already use. */
const HEADER_CONTROL_HEIGHT = 36;

const headerControlStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  height: HEADER_CONTROL_HEIGHT,
  minHeight: HEADER_CONTROL_HEIGHT,
};

// Effort dropdown options come from lib/effort.ts (single source of truth):
// 7-level ladder + a UI "unset" sentinel, labels rendered as
// `<wire> (<localized>)` so users see the protocol token they will send
// on the wire, with a short hint in their language.

const fmtContext = (n?: number): string => {
  if (!n || n <= 0) return '';
  if (n >= 1_000_000) return `${Number.isInteger(n / 1_000_000) ? n / 1_000_000 : (n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000)}K`;
};

const fmtPrice = (v?: number): string => (typeof v === 'number' && v >= 0 ? `$${v.toFixed(2)}` : '—');

// -- v1/v2 definition readers -------------------------------------------------

const defTools = (d: any): boolean => d?.capabilities?.tools ?? d?.tool_call === true;
const defInput = (d: any): string[] => d?.capabilities?.input ?? d?.modalities?.input ?? [];
const defOutput = (d: any): string[] => d?.capabilities?.output ?? d?.modalities?.output ?? [];
const defThinking = (d: any): boolean =>
  d?.reasoning === true || Boolean(d?.settings?.reasoningEffort) || (Array.isArray(d?.variants) && d.variants.length > 0);
const defVision = (d: any): boolean => d?.attachment === true || defInput(d).includes('image');
const defAudio = (d: any): boolean => defInput(d).includes('audio');
const defVideo = (d: any): boolean => defInput(d).includes('video');

// -- form state ----------------------------------------------------------------

interface VariantRow {
  id: string;
  effort: string;
}

interface ModelFormState {
  id: string;
  name: string;
  modelID: string;
  tools: boolean;
  inputMod: string[];
  outputMod: string[];
  contextLimit: string;
  outputLimit: string;
  costInput: string;
  costOutput: string;
  costCacheRead: string;
  costCacheWrite: string;
  reasoningEffort: string;
  headersText: string;
  bodyText: string;
  reasoningField: string;
  variants: VariantRow[];
}

const emptyForm: ModelFormState = {
  id: '',
  name: '',
  modelID: '',
  tools: false,
  inputMod: ['text'],
  outputMod: ['text'],
  contextLimit: '',
  outputLimit: '',
  reasoningEffort: '',
  headersText: '',
  bodyText: '',
  reasoningField: '',
  costInput: '',
  costOutput: '',
  costCacheRead: '',
  costCacheWrite: '',
  variants: [],
};

interface PullPreview {
  matched: number;
  pullable: number;
  models: OpenCodeModelView[];
}

/** Normalized list row — raw definition (v1 or v2 shape). Every row comes
 *  from providers.json (this dialog is the config writer), so there is no
 *  per-row provenance to render. */
interface ModelRow {
  id: string;
  def: any;
}

export const ProviderModelsDialog: React.FC<{
  providerId: string;
  providerName?: string;
  /** Declared outbound protocols for this provider — when 2+, the dialog
   *  offers a protocol pin so each wire can be probed independently. */
  protocols?: string[];
  blur?: boolean;
  onClose: () => void;
  onChanged?: () => void;
}> = ({ providerId, providerName, protocols, blur = false, onClose, onChanged }) => {
  const { t } = useI18n();
  const confirmDialog = useConfirm();
  const toast = useToast();
  useBodyScrollLock(true);

  const [rows, setRows] = useState<ModelRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null);
  const busy = pending !== null;

  const [pattern, setPattern] = useState('');
  const [filter, setFilter] = useState('');
  /** Pull picker: opened by the section's pull button, filled by a dry-run
   *  listing. The listing is only the pullable DELTA (existing definitions
   *  never appear), so every row starts checked — the dialog + confirm is the
   *  review gate, not the checkbox layer. */
  const [pullOpen, setPullOpen] = useState(false);
  const [preview, setPreview] = useState<PullPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<{ mode: 'add' | 'edit'; data: ModelFormState } | null>(null);
  const [hover, setHover] = useState<{ row: ModelRow; top: number; left: number; width: number } | null>(null);
  /** Probe credential pin — '' = let the gateway pick (default credential).
   *  Only enabled + routable rows are offered: a disabled credential is out of
   *  service, so probing with it would report a failure routing never produces. */
  const [credentialId, setCredentialId] = useState('');
  const [probeCredentials, setProbeCredentials] = useState<CredentialHealth[]>([]);
  /** Probe protocol pin — '' = provider primaryProtocol(protocols[]). Shown
   *  only when the provider declared 2+ protocols (single-wire providers have
   *  nothing to choose). */
  const [protocolId, setProtocolId] = useState('');
  const { testingIds, testResults, testAll, testOne, testAllTargets } = useModelTest();

  const load = async () => {
    setLoading(true);
    try {
      // raw provider defs (providers.json) — v1 or v2 shape, kept verbatim.
      // Every connected provider owns a node (connect-time doctrine); an empty
      // models map is a valid, fillable universe.
      const res = await opencodeApi.listProviderModels(providerId);
      // NO display sort: the defs file is the order truth (the client defs push
      // renders it verbatim), so the list shows the stored order and ↑/↓ move
      // rows by rewriting it.
      setRows(Object.entries(res.models || {}).map(([id, d]: [string, any]) => ({ id, def: d || {} })));
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);

  /** Credential picker source: this provider's enabled + routable rows, in
   *  chain order (the console already sinks disabled rows to the tail). A
   *  failed fetch leaves the list empty — the probe then falls back to the
   *  default credential exactly as before, so the picker is additive, never blocking. */
  useEffect(() => {
    let alive = true;
    setCredentialId('');
    setProtocolId('');
    opencodeApi
      .getCredentialStore()
      .then((res) => {
        if (!alive) return;
        const row = res.store?.credentials?.find((a) => a.providerId === providerId);
        setProbeCredentials((row?.credentials ?? []).filter((c) => c.routable && !c.disabled));
      })
      .catch(() => {
        if (alive) setProbeCredentials([]);
      });
    return () => {
      alive = false;
    };
  }, [providerId]);

  /** Picker options — unnamed rows fall back to the same label ProvidersPage uses;
   *  the FIRST option is the default credential, i.e. what an unpinned probe hits. */
  const credentialOptions = probeCredentials.map((c) => ({
    value: c.id,
    label: credentialDisplayName(c, {
      unnamed: credentialFallbackName(c, t('op.credentialUnnamed')),
      machineLogin: t('op.credentialMachineLogin'),
    }),
    meta: c.maskedKey || undefined,
  }));

  const protocolOptions = (protocols ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ value: p, label: p }));

  /** The pin only applies to probes, never to anything stored. */
  const pinnedCredential = credentialId || undefined;
  const pinnedProtocol = protocolId || undefined;

  // Local view-only filter — never mutates `rows`; the upstream "Test All"
  // button keeps targeting the full set so its semantics stay "all models of
  // this provider", independent of what the user has typed in the filter.
  const filterText = filter.trim().toLowerCase();
  const filteredRows = filterText
    ? rows.filter((row) => {
        const d = row.def || {};
        const name = (d.name || row.id.split('/').pop() || '').toLowerCase();
        return row.id.toLowerCase().includes(filterText) || name.includes(filterText);
      })
    : rows;

  const run = (action: string, fn: () => Promise<void>) => {
    setPending(action);
    (async () => {
      try {
        await fn();
      } catch (err: any) {
        // Pull/test failures ride as machine reasonCodes — localize known
        // codes, unknown ones stay raw + loud (gap #8 rule).
        toast.error(apiErrorText(err, providerId, t));
      } finally {
        setPending(null);
      }
    })();
  };

  /** Batch probe every listed model with the pinned credential/protocol (if any) —
   *  confirmation above 20 real requests lives in useModelTest. */
  const handleTestAll = () =>
    testAllTargets(
      rows.map((row) => ({
        key: row.id,
        providerId,
        modelId: row.id,
        credentialId: pinnedCredential,
        protocol: pinnedProtocol,
      })),
    );

  const refreshAll = async () => {
    await load();
    onChanged?.();
  };

  const openAdd = () => setForm({ mode: 'add', data: { ...emptyForm, tools: true } });

  const [filling, setFilling] = useState(false);

  /** Auto-fill blank form fields from the best catalog match (never overwrites entered values). */
  const handleAutofill = async () => {
    if (!form) return;
    const f = form.data;
    const want = f.modelID.trim() || f.id.trim();
    if (!want) {
      toast.info(t('op.pmAutofillNoId'));
      return;
    }
    setFilling(true);
    try {
      const hit = await matchCatalogModel(providerId, f.modelID, f.id);
      if (!hit) {
        toast.info(t('op.pmAutofillNone', { id: want }));
        return;
      }
      const m = hit.model;
      const p = catalogAutofillPatch(m);
      const effort = detectEffortLevel([f.modelID, f.id]);
      setForm((prev) => {
        if (!prev) return prev;
        const d = { ...prev.data };
        const isDefaultMod = (a: string[]) => a.length === 1 && a[0] === 'text';
        if (!d.name && p.name) d.name = p.name;
        if (!d.contextLimit && p.contextLimit) d.contextLimit = p.contextLimit;
        if (!d.outputLimit && p.outputLimit) d.outputLimit = p.outputLimit;
        if (!d.costInput && p.costInput) d.costInput = p.costInput;
        if (!d.costOutput && p.costOutput) d.costOutput = p.costOutput;
        if (!d.costCacheRead && p.costCacheRead) d.costCacheRead = p.costCacheRead;
        if (!d.costCacheWrite && p.costCacheWrite) d.costCacheWrite = p.costCacheWrite;
        // add-mode tools=true is just a preset — catalog capability is authoritative;
        // in edit mode the user's toggle is intentional and stays untouched
        if (prev.mode === 'add' && p.tools != null) d.tools = p.tools;
        if (isDefaultMod(d.inputMod) && p.inputMod) d.inputMod = [...p.inputMod];
        if (isDefaultMod(d.outputMod) && p.outputMod) d.outputMod = [...p.outputMod];
        // reasoning effort encoded in the id itself ('...-high') — fill when unset
        if (!d.reasoningEffort && effort) d.reasoningEffort = effort;
        return { ...prev, data: d };
      });
      const matchedId = `${m.providerId}/${m.id}`;
      toast.success(
        hit.alternatives > 1
          ? t('op.pmAutofillAmbiguous', { n: hit.alternatives, id: matchedId })
          : t('op.pmAutofillMatched', { id: matchedId })
      );
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    } finally {
      setFilling(false);
    }
  };

  const openEdit = (row: ModelRow) => {
    const d = row.def || {};
    setForm({
      mode: 'edit',
      data: {
        id: row.id,
        name: d.name || '',
        modelID: d.modelID || '',
        tools: defTools(d),
        inputMod: defInput(d).length ? [...defInput(d)] : ['text'],
        outputMod: defOutput(d).length ? [...defOutput(d)] : ['text'],
        contextLimit: d.limit?.context ? String(d.limit.context) : '',
        outputLimit: d.limit?.output ? String(d.limit.output) : '',
        costInput: typeof d.cost?.input === 'number' ? String(d.cost.input) : '',
        costOutput: typeof d.cost?.output === 'number' ? String(d.cost.output) : '',
        costCacheRead: typeof d.cost?.cache_read === 'number' ? String(d.cost.cache_read) : '',
        costCacheWrite: typeof d.cost?.cache_write === 'number' ? String(d.cost.cache_write) : '',
        reasoningEffort: d.settings?.reasoningEffort || '',
        headersText: Object.entries(d.headers || {})
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n'),
        bodyText: d.body && Object.keys(d.body).length > 0 ? JSON.stringify(d.body, null, 2) : '',
        reasoningField: d.compatibility?.reasoningField || '',
        variants: Array.isArray(d.variants)
          ? d.variants.map((v: any) => ({ id: v.id || '', effort: v.settings?.reasoningEffort || '' }))
          : [],
      },
    });
  };

  const handleFormSave = () =>
    run('save', async () => {
      if (!form) return;
      const f = form.data;
      // full-definition editor: composite fields are always sent so emptying
      // one clears it; absent keys keep their old values on PATCH
      const payload: any = {
        name: f.name.trim() || undefined,
        modelID: f.modelID.trim() || undefined,
        capabilities: { tools: f.tools, input: f.inputMod, output: f.outputMod },
        settings: f.reasoningEffort ? { reasoningEffort: f.reasoningEffort } : {},
        headersText: f.headersText,
        bodyText: f.bodyText,
        compatibility: f.reasoningField.trim() ? { reasoningField: f.reasoningField.trim() } : {},
        variants: f.variants.filter((v) => v.id.trim()).map((v) => ({ id: v.id.trim(), settings: v.effort ? { reasoningEffort: v.effort } : undefined })),
        contextLimit: f.contextLimit ? Number(f.contextLimit) : undefined,
        outputLimit: f.outputLimit ? Number(f.outputLimit) : undefined,
      };
      // cost ($/1M): always sent — the backend treats a present `cost` key as
      // full replace, so blanking a field clears the stored value. Invalid
      // input (non-numeric / negative) is dropped, i.e. treated as blank.
      const cost: Record<string, number> = {};
      const costNum = (s: string): number | undefined => {
        const t = s.trim();
        if (!t) return undefined;
        const n = Number(t);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };
      const cIn = costNum(f.costInput);
      const cOut = costNum(f.costOutput);
      const cRead = costNum(f.costCacheRead);
      const cWrite = costNum(f.costCacheWrite);
      if (cIn !== undefined) cost.input = cIn;
      if (cOut !== undefined) cost.output = cOut;
      if (cRead !== undefined) cost.cache_read = cRead;
      if (cWrite !== undefined) cost.cache_write = cWrite;
      payload.cost = cost;
      if (!payload.capabilities.tools && payload.capabilities.input.length === 0 && payload.capabilities.output.length === 0) {
        payload.capabilities = {};
      }
      try {
        if (f.bodyText.trim()) JSON.parse(f.bodyText);
      } catch {
        toast.error(t('op.pmBodyInvalid'));
        return;
      }
      if (form.mode === 'add') {
        if (!f.id.trim()) return;
        await opencodeApi.addProviderModel(providerId, { id: f.id.trim(), ...payload });
      } else {
        await opencodeApi.updateProviderModel(providerId, f.id, payload);
      }
      setForm(null);
      setHover(null);
      await refreshAll();
    });

  /** Hide / show a model in the catalog. Writes the OVERRIDE layer
   *  (overrides.json) — the single writer of the flag, shared with the model
   *  list rows, so what either surface shows is what the routing pool does. */
  const handleToggleHidden = (mid: string, hidden: boolean) =>
    run('toggle-hidden', async () => {
      await opencodeApi.putCatalogOverride(providerId, mid, { disabled: hidden });
      await refreshAll();
      // The catalog store rebuilds immediately, but the ROUTING pool is built
      // at boot — without this note the row looks hidden while the model keeps
      // serving until a restart.
      toast.info(t(hidden ? 'models.hiddenToast' : 'models.shownToast', { id: `${providerId}/${mid}` }));
    });

  const handleDelete = async (mid: string) => {
    let warning: string | undefined;
    try {
      const res = await opencodeApi.modelReferences(providerId, mid);
      warning = deleteModelReferenceWarning(res.references || [], t);
    } catch {
      /* the reference read is advisory — a failed read never blocks the delete */
    }
    const ok = await confirmDialog({
      title: t('op.pmDeleteConfirm', { id: mid }),
      description: warning,
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    run('delete', async () => {
      await opencodeApi.deleteProviderModel(providerId, mid);
      await refreshAll();
    });
  };

  /** Open the pull picker: fetch the pullable delta first and only open the
   *  dialog when there is something to choose. An empty catalog (or a delta
   *  that is entirely already defined) answers with a toast instead of an
   *  empty popup. The listing starts fully checked; confirm reviews it. */
  const openPull = async () => {
    setPreview(null);
    setSelected(new Set());
    setPending('preview');
    try {
      const res = await opencodeApi.pullProviderModels(providerId, { pattern: pattern.trim() || undefined, dryRun: true });
      const models = (res.models as OpenCodeModelView[]) || [];
      if (models.length === 0) {
        if (res.hint === 'not-in-catalog') toast.error(t('op.pmNotInCatalog'));
        else if ((res.matched || 0) === 0) toast.info(t('op.pmNoMatch'));
        else toast.info(t('op.pmMatched', { matched: res.matched || 0, pullable: res.pullable || 0 }));
        return;
      }
      setPreview({ matched: res.matched || 0, pullable: res.pullable || 0, models });
      setSelected(new Set(models.map((m) => m.id)));
      setPullOpen(true);
    } catch (err: any) {
      toast.error(apiErrorText(err, providerId, t));
    } finally {
      setPending(null);
    }
  };

  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** The listing starts fully checked; toggling off clears every box at once. */
  const allSelected = !!preview && preview.models.length > 0 && selected.size === preview.models.length;
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set((preview?.models ?? []).map((m) => m.id)));

  /** Pull ONLY the checked ids — the backend filters by explicit ids, so the
   *  pattern can never widen the write behind the operator's back. */
  const handlePullSelected = () =>
    run('pull', async () => {
      const res = await opencodeApi.pullProviderModels(providerId, { ids: [...selected] });
      const pulled = (res.models as string[])?.length || 0;
      toast.success(t('op.pmPulled', { n: pulled, s: res.skipped || 0 }));
      setPullOpen(false);
      setPreview(null);
      setSelected(new Set());
      await refreshAll();
    });

  /** Delete ONLY rows with a failed test result — untested / passing rows are
   *  never touched, so a blank result sheet can never wipe the list. A blank
   *  failure sheet gets a hint instead of a destructive no-op. */
  const failedIds = rows.filter((r) => testResults[r.id] && !testResults[r.id].ok).map((r) => r.id);

  const handleDeleteFailed = async () => {
    if (failedIds.length === 0) {
      toast.info(t('op.pmDeleteFailedNone'));
      return;
    }
    const ok = await confirmDialog({
      title: t('op.pmDeleteFailedConfirm', { n: failedIds.length }),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    run('delete-failed', async () => {
      for (const id of failedIds) {
        await opencodeApi.deleteProviderModel(providerId, id);
      }
      toast.success(t('op.pmCleared', { n: failedIds.length }));
      await refreshAll();
    });
  };

  const handleClear = async () => {
    const p = pattern.trim();
    const message = p
      ? t('op.pmClearPatternConfirm', { id: providerId, pattern: p })
      : t('op.pmClearAllConfirm', { id: providerId });
    const ok = await confirmDialog({
      title: message,
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    run('clear', async () => {
      const res = await opencodeApi.clearProviderModels(providerId, p || undefined);
      toast.success(t('op.pmCleared', { n: res.removed || 0 }));
      setPreview(null);
      await refreshAll();
    });
  };

  /**
   * Move one row one slot and PERSIST the new order.
   *
   * The neighbour is taken from the filtered view (so ↑/↓ under a filter moves
   * past the row the operator actually sees), while the payload is the full id
   * list — the endpoint rewrites the provider's model map. The defs file is the
   * order truth, so the local list is updated optimistically and reloaded from
   * disk only when the write fails.
   */
  const moveRow = async (rowId: string, dir: -1 | 1) => {
    if (busy) return;
    const order = rows.map((r) => r.id);
    const visible = filteredRows.map((r) => r.id);
    const vi = visible.indexOf(rowId);
    const neighbour = vi >= 0 ? visible[vi + dir] : undefined;
    if (!neighbour) return;
    const from = order.indexOf(rowId);
    const to = order.indexOf(neighbour);
    if (from < 0 || to < 0 || from === to) return;
    order.splice(from, 1);
    order.splice(to, 0, rowId);
    const byId = new Map(rows.map((r) => [r.id, r]));
    setRows(order.map((id) => byId.get(id)!));
    setPending('reorder');
    try {
      await opencodeApi.reorderProviderModels(providerId, order);
      onChanged?.();
    } catch (err: any) {
      toast.error(apiErrorText(err, providerId, t));
      await load(); // the persisted order wins — restore what is actually on disk
    } finally {
      setPending(null);
    }
  };

  const showHoverCard = (row: ModelRow, e: React.MouseEvent) => {
    if (form) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 16);
    const beside = rect.right + 10 + width <= window.innerWidth - 8
      ? rect.right + 10
      : rect.left - width - 10;
    const left = Math.max(8, Math.min(beside, window.innerWidth - width - 8));
    setHover({ row, top: Math.max(8, Math.min(rect.top, window.innerHeight - 300)), left, width });
  };

  const spin: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

  const modalityChecks = (
    key: 'inputMod' | 'outputMod'
  ) => (
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
      {MODALITY_OPTIONS.map((m) => (
        <label key={m} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: FONT_MONO }}>
          <input
            type="checkbox"
            checked={form!.data[key].includes(m)}
            onChange={(e) =>
              setForm({
                ...form!,
                data: {
                  ...form!.data,
                  [key]: e.target.checked ? [...form!.data[key], m] : form!.data[key].filter((x) => x !== m),
                },
              })
            }
          />
          {modalityLabel(t, m)}
        </label>
      ))}
    </div>
  );

  // Close on backdrop click only when BOTH press and release happen on the
  // overlay itself (shared guard: useBackdropDismiss).
  const backdrop = useBackdropDismiss(onClose);
  // The pull picker is its own overlay with its own guard — dismissing it
  // abandons the selection and never touches the managed model list.
  const pullBackdrop = useBackdropDismiss(() => setPullOpen(false));
  // The nested add/edit form is a SECOND overlay with its OWN active state — it
  // must not share the parent's guard, and a text-selection drag that starts
  // inside a field and ends on the scrim must not throw away the in-progress
  // form. This used to be a plain `onClick`, which dismissed on any drag-out.
  const formBackdrop = useBackdropDismiss(() => setForm(null));

  return createPortal(
    <div
      style={overlayStyle(blur)}
      {...backdrop}
    >
      <div className="card" onClick={(e) => e.stopPropagation()} style={dialogStyle}>
        {/* ---- Header ---- */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)'}}>{t('op.pmTitle')}</span>
          <span style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO, color: 'var(--accent)' }}>{providerName || providerId}</span>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {filterText
              ? `${filteredRows.length} / ${rows.length}`
              : t('op.modelsCount', { n: rows.length })}
          </span>
          {loading && rows.length > 0 && <Loader2 size={ICON_SIZE['xs']} style={{ ...spin, color: 'var(--text-dim)' }} />}
          {(credentialOptions.length > 0 || protocolOptions.length > 1) && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center', flexShrink: 1, minWidth: 0 }}>
              {protocolOptions.length > 1 && (
                <Combobox
                  variant="ghost"
                  clearable
                  value={protocolId}
                  onChange={setProtocolId}
                  options={protocolOptions}
                  placeholder={t('op.pmTestProtocolDefault')}
                  panelMinWidth={220}
                  style={{ ...headerControlStyle, width: 'auto', maxWidth: 200, minWidth: 110, flexShrink: 1, padding: '0 6px', fontSize: 'var(--text-xs)' }}
                />
              )}
              {credentialOptions.length > 0 && (
                <Combobox
                  variant="ghost"
                  clearable
                  value={credentialId}
                  onChange={setCredentialId}
                  options={credentialOptions}
                  placeholder={t('op.pmTestCredentialDefault')}
                  panelMinWidth={260}
                  style={{ ...headerControlStyle, width: 'auto', maxWidth: 210, minWidth: 110, flexShrink: 1, padding: '0 6px', fontSize: 'var(--text-xs)' }}
                />
              )}
            </div>
          )}
          <button
            className="btn"
            style={{ ...headerControlStyle, gap: 4, marginLeft: credentialOptions.length > 0 || protocolOptions.length > 1 ? undefined : 'auto' }}
            disabled={testAll.running || testingIds.size > 0 || rows.length === 0}
            title={
              protocolId
                ? t('op.pmTestProtocolTip', { protocol: protocolId })
                : credentialId
                  ? t('op.pmTestCredentialTip', { credential: credentialOptions.find((o) => o.value === credentialId)?.label ?? credentialId })
                  : t('op.testAllBtn')
            }
            onClick={handleTestAll}
          >
            {testAll.running ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Zap size={ICON_SIZE['sm']} />}
            <span>{testAll.running ? t('op.testAllRunning', { done: testAll.done, n: testAll.total }) : t('op.testAllBtn')}</span>
          </button>
          <button className="btn btn-secondary btn-icon-md" onClick={onClose}>
            <X size={ICON_SIZE['sm']} />
          </button>
        </div>

        {/* ---- Filter + manual add ---- */}
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {rows.length > 0 && (
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center', flex: 1 }}>
              <Search
                size={ICON_SIZE['xs']}
                style={{ position: 'absolute', left: 8, color: 'var(--text-dim)', pointerEvents: 'none' }}
              />
              <input
                className="input"
                style={{ fontSize: 'var(--text-sm)', padding: '4px 24px 4px 24px', width: '100%' }}
                placeholder={t('op.pmFilterPlaceholder')}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {filter && (
                <button
                  type="button"
                  onClick={() => setFilter('')}
                  title={t('common.clear')}
                  style={{
                    position: 'absolute',
                    right: 4,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 18,
                    height: 18,
                    padding: 0,
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-dim)',
                    cursor: 'pointer',
                    borderRadius: 4,
                  }}
                >
                  <X size={ICON_SIZE['xs']} />
                </button>
              )}
            </div>
          )}
          <button
            className="btn btn-primary"
            style={{ marginLeft: rows.length > 0 ? undefined : 'auto' }}
            disabled={busy}
            onClick={openAdd}
          >
            <Plus size={ICON_SIZE['sm']} />
            <span>{t('op.pmAddModel')}</span>
          </button>
        </div>

        {/* ---- Model list ---- */}
        {rows.length === 0 ? (
          <div style={{ minHeight: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            {loading ? t('common.loading') : t('op.pmEmpty')}
          </div>
        ) : filteredRows.length === 0 ? (
          <div style={{ minHeight: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            {t('op.pmNoMatch')}
          </div>
        ) : (
          <div
            className="list-group"
            style={{ flex: 1, minHeight: 120, display: 'flex', flexDirection: 'column', overflowY: 'auto', opacity: loading ? 0.55 : 1, transition: 'opacity 0.15s ease' }}
            onScroll={() => setHover(null)}
          >
            {filteredRows.map((row, idx) => {
              const d = row.def || {};
              const effort = d.settings?.reasoningEffort;
              // Hoisted out of the JSX tree: repeated `testResults[row.id]`
              // indexing is unprovable for TS narrowing across `? :` branches.
              const probe = testResults[row.id];
              return (
                <div
                  key={row.id}
                  className="list-row"
                  style={{ ...rowStyle, opacity: d.disabled === true ? 0.45 : 1 }}
                  onMouseEnter={(e) => showHoverCard(row, e)}
                  onMouseLeave={() => setHover(null)}
                >
                  <span
                    style={{
                      fontFamily: FONT_MONO,
                      fontWeight: 'var(--font-semibold)',
                      flexShrink: 0,
                      // Never wrap: the wrap-break of a long id mid-token
                      // reads as two models; overflow sideways-ellipsis and
                      // let the hover card carry the full id instead.
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      maxWidth: '55%',
                    }}
                  >
                    {row.id}
                  </span>
                  {d.modelID && d.modelID !== row.id && <span style={{ color: 'var(--text-dim)', fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)' }}>→ {d.modelID}</span>}
                  {/* Name only when explicitly set AND not a repeat of the id —
                      a fallback to the id tail rendered the id twice. */}
                  {d.name && d.name !== row.id && d.name !== row.id.split('/').pop() && <span style={{ color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>}
                  {defThinking(d) && <span style={badge('var(--hue-violet)', 'var(--hue-violet-soft)')} title={t('models.badgeReasoning')}>{effort ? `R·${effort}` : 'R'}</span>}
                  {defTools(d) && <span style={badge('var(--accent)', 'var(--accent-bg)')} title={t('models.badgeToolCall')}>T</span>}
                  {defVision(d) && <span style={badge('var(--hue-emerald)', 'var(--hue-emerald-soft)')} title={t('models.badgeVision')}><Eye size={ICON_SIZE['2xs']} /></span>}
                  {defAudio(d) && <span style={badge('var(--hue-pink)', 'var(--hue-pink-soft)')} title={t('models.badgeAudio')}><AudioLines size={ICON_SIZE['2xs']} /></span>}
                  {defVideo(d) && <span style={badge('var(--hue-blue)', 'var(--hue-blue-soft)')} title={t('models.badgeVideo')}><Video size={ICON_SIZE['2xs']} /></span>}
                  {d.temperature === true && <span style={badge('var(--hue-orange)', 'var(--hue-orange-soft)')} title={t('models.badgeTemperature')}><Thermometer size={ICON_SIZE['2xs']} /></span>}
                  {Array.isArray(d.variants) && d.variants.length > 0 && (
                    <span style={badge('#e879f9', 'rgba(232,121,249,0.12)')} title={t('op.pmVariants')}>#{d.variants.length}</span>
                  )}
                  {d.disabled === true && <span style={badge('var(--text-dim)', 'var(--chip-bg)')}>{t('models.hiddenBadge')}</span>}
                  {d.limit?.context ? <span style={{ fontFamily: FONT_MONO, color: 'var(--text-dim)', marginLeft: 'auto' }}>{fmtContext(d.limit.context)}</span> : null}
                  {probe && (
                    <span
                      style={{
                        fontFamily: FONT_MONO,
                        fontSize: 'var(--text-2xs)',
                        whiteSpace: 'nowrap',
                        color: probe.ok ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                        marginLeft: d.limit?.context ? 0 : 'auto',
                      }}
                      title={
                        probe.ok
                          ? [
                              `${probe.latencyMs} ms`,
                              probe.kind,
                              probe.credential
                                ? credentialDisplayName(probe.credential, {
                                    unnamed: credentialFallbackName(probe.credential, t('op.credentialUnnamed')),
                                    machineLogin: t('op.credentialMachineLogin'),
                                  })
                                : undefined,
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : probe.error
                      }
                    >
                      {probe.ok ? `✓${fmtLatency(probe.latencyMs ?? NaN)}` : '✗'}
                    </span>
                  )}
                  {/* Egress is ALWAYS visible in the row, next to the verdict it
                      qualifies — but as one glyph, not a raw endpoint: this
                      dialog is where models get wired to a split, so the row must
                      show which way it went, and the tip carries the endpoint.
                      Unknown (plugin wire) renders nothing. */}
                  {probe && (
                    <EgressIcon
                      egress={probe.egress}
                      proxy={probe.egressProxy}
                      unknown="none"
                      style={{ marginLeft: 4 }}
                    />
                  )}
                  <div className="row-actions" style={{ display: 'flex', gap: 4, marginLeft: d.limit?.context || probe ? 0 : 'auto' }}>
                    <button
                      className="btn btn-sm btn-icon"
                      title={t('op.pmMoveUp')}
                      disabled={busy || idx === 0}
                      onClick={() => moveRow(row.id, -1)}
                    >
                      <ArrowUp size={ICON_SIZE['xs']} />
                    </button>
                    <button
                      className="btn btn-sm btn-icon"
                      title={t('op.pmMoveDown')}
                      disabled={busy || idx === filteredRows.length - 1}
                      onClick={() => moveRow(row.id, 1)}
                    >
                      <ArrowDown size={ICON_SIZE['xs']} />
                    </button>
                    <button
                      className="btn btn-sm btn-icon"
                      title={t('op.testBtn')}
                      disabled={testingIds.size > 0 || testAll.running}
                      onClick={() =>
                        testOne({
                          key: row.id,
                          providerId,
                          modelId: row.id,
                          credentialId: pinnedCredential,
                          protocol: pinnedProtocol,
                        })
                      }
                    >
                      {testingIds.has(row.id) ? <Loader2 size={ICON_SIZE['xs']} style={spin} /> : <Zap size={ICON_SIZE['xs']} />}
                    </button>
                    <button
                      className="btn btn-sm btn-icon"
                      style={d.disabled === true ? { color: 'var(--text-dim)' } : undefined}
                      title={d.disabled === true ? t('models.showInCatalog') : t('models.hideFromCatalog')}
                      onClick={() => handleToggleHidden(row.id, d.disabled !== true)}
                      disabled={busy || testingIds.size > 0 || testAll.running}
                    >
                      {d.disabled === true ? <EyeOff size={ICON_SIZE['xs']} /> : <Eye size={ICON_SIZE['xs']} />}
                    </button>
                    <button className="btn btn-sm btn-icon" title={t('op.pmEdit')} onClick={() => openEdit(row)} disabled={busy}>
                      <Pencil size={ICON_SIZE['xs']} />
                    </button>
                    <button className="btn btn-sm btn-icon" style={{ color: 'var(--accent-rose)' }} onClick={() => handleDelete(row.id)} disabled={busy || testingIds.size > 0 || testAll.running}>
                      <Trash2 size={ICON_SIZE['xs']} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* ---- Catalog pull section: pattern narrows what the picker offers;
             the pull button NEVER writes anything by itself — it opens a
             checkbox dialog (the pullable delta preselected) and only the
             checked ids are added. Clear sits right-aligned so the destructive
             action never sits next to pull by reflex. ---- */}
        <div style={{ border: '1px solid var(--divider)', borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)' }}>{t('op.pmPullSection')}</span>
            <div style={{ flex: 1 }} />
            <button
              className="btn"
              style={{ color: 'var(--accent-amber)' }}
              disabled={busy || failedIds.length === 0}
              onClick={() => void handleDeleteFailed()}
              title={t('op.pmDeleteFailedConfirm', { n: failedIds.length })}
            >
              {pending === 'delete-failed' ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Trash2 size={ICON_SIZE['sm']} />}
              <span>{t('op.pmDeleteFailed')}</span>
              {failedIds.length > 0 && <span style={{ opacity: 0.7 }}>&nbsp;{failedIds.length}</span>}
            </button>
            <button className="btn" style={{ color: 'var(--accent-rose)' }} disabled={busy || rows.length === 0} onClick={handleClear} title={pattern.trim() ? t('op.pmClearPattern') : t('op.pmClearAll')}>
              {pending === 'clear' ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Eraser size={ICON_SIZE['sm']} />}
              <span>{pattern.trim() ? t('op.pmClearPattern') : t('op.pmClearAll')}</span>
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              className="input"
              style={{ fontSize: 'var(--text-sm)', flex: 1, minWidth: 0 }}
              placeholder={t('op.pmPatternShort')}
              title={t('op.pmPattern')}
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
            />
            <button
              className="btn btn-primary"
              style={{ flexShrink: 0, minWidth: 96, justifyContent: 'center' }}
              disabled={busy}
              onClick={() => void openPull()}
              title={t('op.pmPullModels')}
            >
              {pending === 'preview' || pending === 'pull' ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Download size={ICON_SIZE['sm']} />}
              <span>{t('op.pmPullModels')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* ---- Hover card ---- */}
      {hover && !form && createPortal(
        <div
          style={{
            position: 'fixed',
            top: hover.top,
            left: hover.left,
            zIndex: 220,
            width: hover.width,
            maxHeight: 300,
            overflowY: 'auto',
            padding: '12px 14px',
            borderRadius: 10,
            background: 'var(--card-bg)',
            border: '1px solid var(--card-border)',
            boxShadow: '0 16px 40px rgba(0,0,0,0.55)',
            fontSize: 'var(--text-xs)',
            pointerEvents: 'none',
            animation: 'ocr-fade-in 0.12s ease',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {(() => {
            const d = hover.row.def || {};
            return (
              <>
                <div style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', wordBreak: 'break-all', marginBottom: 2 }}>
                  {hover.row.id}
                  {d.disabled === true && <span style={{ color: 'var(--text-dim)', fontWeight: 'var(--font-regular)'}}> ({t('models.hiddenBadge')})</span>}
                </div>
                {d.name && d.name !== hover.row.id && d.name !== hover.row.id.split('/').pop() && <div style={{ color: 'var(--text-dim)', marginBottom: 4 }}>{d.name}</div>}
                {d.modelID && (
                  <div style={{ fontFamily: FONT_MONO, color: 'var(--text-dim)', fontSize: 'var(--text-xs)', marginBottom: 6 }}>
                    modelID → {d.modelID}
                  </div>
                )}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
                  {defThinking(d) && <span style={badge('var(--hue-violet)', 'var(--hue-violet-soft)')}>{t('models.badgeReasoning')}{d.settings?.reasoningEffort ? `·${d.settings.reasoningEffort}` : ''}</span>}
                  {defTools(d) && <span style={badge('var(--accent)', 'var(--accent-bg)')}>{t('models.badgeToolCall')}</span>}
                  {defVision(d) && <span style={badge('var(--hue-emerald)', 'var(--hue-emerald-soft)')}>{t('models.badgeVision')}</span>}
                  {defAudio(d) && <span style={badge('var(--hue-pink)', 'var(--hue-pink-soft)')}>{t('models.badgeAudio')}</span>}
                  {defVideo(d) && <span style={badge('var(--hue-blue)', 'var(--hue-blue-soft)')}>{t('models.badgeVideo')}</span>}
                  {d.temperature === true && <span style={badge('var(--hue-orange)', 'var(--hue-orange-soft)')}>{t('models.badgeTemperature')}</span>}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '3px 12px', color: 'var(--text-dim)' }}>
                  <span>{t('models.thContext')}</span>
                  <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{d.limit?.context ? fmtContext(d.limit.context) : '—'}</span>
                  <span>{t('op.pmEditOutput')}</span>
                  <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{d.limit?.output ? fmtContext(d.limit.output) : '—'}</span>
                  <span>{t('models.thInput')}</span>
                  <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{fmtPrice(d.cost?.input)}</span>
                  <span>{t('models.thOutput')}</span>
                  <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{fmtPrice(d.cost?.output)}</span>
                  {typeof d.cost?.cache_read === 'number' && (<><span>{t('models.costCacheRead')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{fmtPrice(d.cost.cache_read)}</span></>)}
                  {typeof d.cost?.cache_write === 'number' && (<><span>{t('models.costCacheWrite')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{fmtPrice(d.cost.cache_write)}</span></>)}
                  {defInput(d).length > 0 && (<><span>{t('models.modalitiesInput')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{defInput(d).map((m) => modalityLabel(t, m)).join(', ')}</span></>)}
                  {defOutput(d).length > 0 && (<><span>{t('models.modalitiesOutput')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{defOutput(d).map((m) => modalityLabel(t, m)).join(', ')}</span></>)}
                  {d.settings?.reasoningEffort && (<><span>{t('op.pmSettingsReasoning')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{d.settings.reasoningEffort}</span></>)}
                  {d.compatibility?.reasoningField && (<><span>{t('op.pmReasoningField')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>{d.compatibility.reasoningField}</span></>)}
                  {Object.keys(d.headers || {}).length > 0 && (<><span>{t('op.pmHeaders')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)', wordBreak: 'break-all' }}>{Object.entries(d.headers).map(([k, v]) => `${k}: ${v}`).join(' · ')}</span></>)}
                  {d.body && Object.keys(d.body).length > 0 && (<><span>{t('op.pmBody')}</span><span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)', wordBreak: 'break-all' }}>{JSON.stringify(d.body)}</span></>)}
                  {Array.isArray(d.variants) && d.variants.length > 0 && (
                    <>
                      <span>{t('op.pmVariants')}</span>
                      <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)' }}>
                        {d.variants.map((v: any) => `${v.id}${v.settings?.reasoningEffort ? `(${v.settings.reasoningEffort})` : ''}`).join(', ')}
                      </span>
                    </>
                  )}
                </div>
              </>
            );
          })()}
        </div>,
        document.body
      )}

      {/* ---- Pull picker dialog: the pullable delta starts fully checked; the
           confirm step is the review gate and writes only the checked ids. ---- */}
      {pullOpen && (
        <div {...pullBackdrop} style={formOverlayStyle(blur)}>
          <div className="card" onClick={(e) => e.stopPropagation()} style={{ ...formDialogStyle, maxWidth: 620 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Download size={ICON_SIZE['sm']} />
              <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)'}}>{t('op.pmPullSection')}</span>
              <span style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO, color: 'var(--accent)' }}>{providerName || providerId}</span>
              <button
                className="btn btn-secondary btn-icon-md"
                style={{ marginLeft: 'auto' }}
                disabled={pending === 'pull'}
                onClick={() => setPullOpen(false)}
              >
                <X size={ICON_SIZE['sm']} />
              </button>
            </div>
            {preview && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('op.pmMatched', { matched: preview.matched, pullable: preview.pullable })}
              </span>
            )}
            <div style={formBodyStyle}>
              <div className="list-group" style={{ flex: 1, minHeight: 120, maxHeight: 360, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
                {(preview?.models ?? []).map((m) => (
                  <label key={m.id} className="list-row" style={{ ...rowStyle, cursor: 'pointer', gap: 8 }}>
                    <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggleSelected(m.id)} />
                    <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-semibold)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.id}</span>
                    {m.name && m.name !== m.id && (
                      <span style={{ color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                    )}
                    {m.limit?.context ? (
                      <span style={{ fontFamily: FONT_MONO, color: 'var(--text-dim)', marginLeft: 'auto' }}>{fmtContext(m.limit.context)}</span>
                    ) : null}
                  </label>
                ))}
              </div>
            </div>
            <div style={formFooterStyle}>
              {preview && preview.models.length > 0 && (
                <>
                  <button
                    className="btn"
                    style={{ alignSelf: 'center' }}
                    disabled={busy}
                    onClick={toggleAll}
                  >
                    {allSelected ? t('op.pmDeselectAll') : t('op.pmSelectAll')}
                  </button>
                  <div style={{ flex: 1 }} />
                </>
              )}
              <button className="btn" disabled={pending === 'pull'} onClick={() => setPullOpen(false)}>
                {t('common.cancel')}
              </button>
              <button className="btn btn-primary" disabled={busy || selected.size === 0} onClick={handlePullSelected}>
                {pending === 'pull' ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Download size={ICON_SIZE['sm']} />}
                <span>{t('op.pmPullSelected', { n: selected.size })}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Nested add/edit form dialog (opencode v2 model editor) ---- */}
      {form && (
        <div {...formBackdrop} style={formOverlayStyle(blur)}>
          <div className="card" onClick={(e) => e.stopPropagation()} style={formDialogStyle}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)'}}>
                {form.mode === 'add' ? t('op.pmAddTitle') : t('op.pmEditTitle')}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  className="btn"
                  title={t('op.pmAutofillTip')}
                  disabled={filling}
                  onClick={handleAutofill}
                >
                  {filling ? <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} /> : <Wand2 size={ICON_SIZE['sm']} />}
                  <span>{t('op.pmAutofill')}</span>
                </button>
                <button className="btn btn-secondary btn-icon-md" onClick={() => setForm(null)}>
                  <X size={ICON_SIZE['sm']} />
                </button>
              </div>
            </div>

            <div style={formBodyStyle}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmAddId')}</label>
                <input
                  className="input"
                  style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO, width: '100%', opacity: form.mode === 'edit' ? 0.6 : 1 }}
                  value={form.data.id}
                  disabled={form.mode === 'edit'}
                  onChange={(e) => setForm({ ...form, data: { ...form.data, id: e.target.value } })}
                  autoFocus={form.mode === 'add'}
                />
              </div>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmModelID')}</label>
                <input
                  className="input"
                  style={{ fontSize: 'var(--text-sm)', fontFamily: FONT_MONO, width: '100%' }}
                  placeholder="gpt-5.2"
                  value={form.data.modelID}
                  onChange={(e) => setForm({ ...form, data: { ...form.data, modelID: e.target.value } })}
                />
              </div>
            </div>

            <div>
              <label style={fieldLabelStyle}>{t('op.pmEditName')}</label>
              <input
                className="input"
                style={{ fontSize: 'var(--text-sm)', width: '100%' }}
                value={form.data.name}
                onChange={(e) => setForm({ ...form, data: { ...form.data, name: e.target.value } })}
                onKeyDown={(e) => e.key === 'Enter' && handleFormSave()}
              />
            </div>

            {/* capabilities */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', cursor: 'pointer' }}>
                <Switch size="sm" checked={form.data.tools} onChange={(v) => setForm({ ...form, data: { ...form.data, tools: v } })} />
                {t('models.badgeToolCall')}
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 12px', alignItems: 'center' }}>
          <span style={fieldLabelStyle}>{t('models.modalitiesInput')}</span>
          {modalityChecks('inputMod')}
          <span style={fieldLabelStyle}>{t('models.modalitiesOutput')}</span>
          {modalityChecks('outputMod')}
            </div>

            {/* limit */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmEditContext')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" placeholder="200000" value={form.data.contextLimit} onChange={(e) => setForm({ ...form, data: { ...form.data, contextLimit: e.target.value } })} />
              </div>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmEditOutput')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" placeholder="64000" value={form.data.outputLimit} onChange={(e) => setForm({ ...form, data: { ...form.data, outputLimit: e.target.value } })} />
              </div>
            </div>

            {/* pricing ($/1M) — feeds tiering & FinOps cost calc via the daemon sync */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmCostInput')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" step="any" min="0" placeholder="3.00" value={form.data.costInput} onChange={(e) => setForm({ ...form, data: { ...form.data, costInput: e.target.value } })} />
              </div>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmCostOutput')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" step="any" min="0" placeholder="15.00" value={form.data.costOutput} onChange={(e) => setForm({ ...form, data: { ...form.data, costOutput: e.target.value } })} />
              </div>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmCostCacheRead')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" step="any" min="0" placeholder="0.30" value={form.data.costCacheRead} onChange={(e) => setForm({ ...form, data: { ...form.data, costCacheRead: e.target.value } })} />
              </div>
              <div>
                <label style={fieldLabelStyle}>{t('op.pmCostCacheWrite')}</label>
                <input className="input" style={{ fontSize: 'var(--text-sm)', width: '100%' }} type="number" step="any" min="0" placeholder="3.75" value={form.data.costCacheWrite} onChange={(e) => setForm({ ...form, data: { ...form.data, costCacheWrite: e.target.value } })} />
              </div>
            </div>

            {/* thinking level */}
            <div>
              <label style={fieldLabelStyle}>{t('op.pmSettingsReasoning')}</label>
              <Combobox
                style={{ fontSize: 'var(--text-sm)', width: '100%', cursor: 'pointer' }}
                value={form.data.reasoningEffort}
                onChange={(v) => setForm({ ...form, data: { ...form.data, reasoningEffort: v } })}
                options={effortOptionList(t)}
              />
            </div>

            {/* variants */}
            <div>
              <label style={fieldLabelStyle}>{t('op.pmVariants')}</label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {form.data.variants.map((v, i) => (
                  <div key={i} style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      style={{ fontSize: 'var(--text-sm)', flex: 1, fontFamily: FONT_MONO }}
                      placeholder="variant-id"
                      value={v.id}
                      onChange={(e) => {
                        const variants = [...form.data.variants];
                        variants[i] = { ...v, id: e.target.value };
                        setForm({ ...form, data: { ...form.data, variants } });
                      }}
                    />
                    <Combobox
                      style={{ fontSize: 'var(--text-sm)', width: 110, cursor: 'pointer' }}
                      value={v.effort}
                      options={effortOptionList(t)}
                      onChange={(effort) => {
                        const variants = [...form.data.variants];
                        variants[i] = { ...v, effort };
                        setForm({ ...form, data: { ...form.data, variants } });
                      }}
                    />
                    <button className="btn btn-icon-md" onClick={() => setForm({ ...form, data: { ...form.data, variants: form.data.variants.filter((_, j) => j !== i) } })}>
                      <X size={ICON_SIZE['sm']} />
                    </button>
                  </div>
                ))}
                <button
                  className="btn"
                  style={{ alignSelf: 'flex-start' }}
                  onClick={() => setForm({ ...form, data: { ...form.data, variants: [...form.data.variants, { id: '', effort: '' }] } })}
                >
                  <Plus size={ICON_SIZE['sm']} />
                  <span>{t('op.pmAdd')}</span>
                </button>
              </div>
            </div>

            {/* compatibility / headers / body */}
            <div>
              <label style={fieldLabelStyle}>{t('op.pmReasoningField')}</label>
              <input
                className="input"
                style={{ fontSize: 'var(--text-sm)', width: '100%', fontFamily: FONT_MONO }}
                placeholder="reasoning_content"
                list="ocr-thinking-fields"
                value={form.data.reasoningField}
                onChange={(e) => setForm({ ...form, data: { ...form.data, reasoningField: e.target.value } })}
              />
              <datalist id="ocr-thinking-fields">
                <option value="reasoning" />
                <option value="reasoning_content" />
                <option value="reasoning_text" />
              </datalist>
            </div>
            <div>
              <label style={fieldLabelStyle}>{t('op.pmHeaders')}</label>
              <textarea
                className="input"
                style={{ fontSize: 'var(--text-sm)', width: '100%', minHeight: 44, fontFamily: FONT_MONO, resize: 'vertical' }}
                placeholder={'X-Team: platform'}
                value={form.data.headersText}
                onChange={(e) => setForm({ ...form, data: { ...form.data, headersText: e.target.value } })}
              />
            </div>
            <div>
              <label style={fieldLabelStyle}>{t('op.pmBody')}</label>
              <textarea
                className="input"
                style={{ fontSize: 'var(--text-sm)', width: '100%', minHeight: 44, fontFamily: FONT_MONO, resize: 'vertical' }}
                placeholder={'{ "store": false }'}
                value={form.data.bodyText}
                onChange={(e) => setForm({ ...form, data: { ...form.data, bodyText: e.target.value } })}
              />
            </div>
            </div>

            <div style={formFooterStyle}>
              <button className="btn" onClick={() => setForm(null)}>
                {t('op.pmCancel')}
              </button>
              <button className="btn btn-primary" disabled={busy || (form.mode === 'add' && !form.data.id.trim())} onClick={handleFormSave}>
                {pending === 'save' ? <Loader2 size={ICON_SIZE['sm']} style={spin} /> : <Check size={ICON_SIZE['sm']} />}
                <span>{t('op.pmSave')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
};
