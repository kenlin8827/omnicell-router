import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type ProjectItem,
  type SessionHandoffMode,
  type SessionHandoffResult,
  type SessionHandoffTarget,
} from '../../../../lib/api';
import { startDownload } from '../../../../lib/download-manager';
import { isDesktopShell } from '../../../../lib/download';
import { useI18n } from '../../../../i18n/I18nContext';
import { useToast } from '../../../../components/ToastProvider';
import type { ComboboxOption } from '../../../../components/Combobox';
import { positionDropdown, type DropdownPosition } from '../../../../components/dropdown';
import { EMPTY_GATEWAY_MODELS, buildModelOptions, useGatewayModels } from '../../../../lib/gateway-models';
import { reconcileProjectSelection } from '../../../../components/ProjectPicker';
import { HANDOFF_TARGET_LABELS } from '../../constants';

export interface SessionHandoffController {
  target: SessionHandoffTarget;
  changeTarget: (v: string) => void;
  mode: SessionHandoffMode;
  result: SessionHandoffResult | null;
  busy: boolean;
  dir: string;
  projects: ProjectItem[];
  projectId: string;
  workspacePath: string;
  changeProject: (next: { projectId: string; workspacePath: string }) => void;
  changeProjects: (projects: ProjectItem[], activeId: string | null) => void;
  model: string;
  summarizerFor: 'migrate' | 'export' | null;
  summarizerPos: DropdownPosition | null;
  summarizerFilter: string;
  setSummarizerFilter: (v: string) => void;
  summarizerHover: number | null;
  setSummarizerHover: (i: number | null) => void;
  summarizerOptions: ComboboxOption[];
  summarizerInputRef: React.RefObject<HTMLInputElement>;
  summarizerPanelRef: React.RefObject<HTMLDivElement>;
  pickSummarizer: (model: string) => void;
  closeSummarizer: () => void;
  modeMenuOpen: boolean;
  modeMenuPos: DropdownPosition | null;
  modeMenuHover: SessionHandoffMode | null;
  setModeMenuHover: (m: SessionHandoffMode | null) => void;
  modeMenuRef: React.RefObject<HTMLDivElement>;
  toggleModeMenu: () => void;
  closeModeMenu: () => void;
  selectMode: (value: SessionHandoffMode) => void;
  /** The one migrate button: anchors both the mode menu and the compact
   *  summarizer menu. */
  migrateBtnRef: React.RefObject<HTMLButtonElement>;
  exportBtnRef: React.RefObject<HTMLButtonElement>;
  onExportClick: () => void;
}

/**
 * Handoff panel state (ADR-0039): target + working dir + mode, the
 * action-time summarizer menu and the mode dropdown, for one transcript
 * dialog (the hook is mounted per dialog open).
 */
export function useSessionHandoff(sessionId: string): SessionHandoffController {
  const { t } = useI18n();
  const toast = useToast();
  const { data: gatewayModels } = useGatewayModels();
  // Compact-mode summarizer list: chat-addressable models only (systemone rows
  // are decision-wire only), names-first with no config binding.
  const handoffModelOptions: ComboboxOption[] = useMemo(
    () =>
      buildModelOptions(gatewayModels ?? EMPTY_GATEWAY_MODELS, {
        t,
        configBound: false,
        exclude: (m) => m.wire === 'systemone',
      }),
    [gatewayModels, t],
  );

  // Handoff panel state (ADR-0039): target + working dir are operator choices
  // (the gateway cannot see the client's cwd), so they live in the dialog.
  const [handoffTarget, setHandoffTarget] = useState<SessionHandoffTarget>('pi');
  /**
   * Migration mode (ADR-0039 §8): `fork` copies every part verbatim;
   * `compact` has a picked model summarize the conversation agent-style (the
   * summary replaces it in the target); `trim` mechanically strips bulk with
   * no model calls. The mode applies to BOTH the migration and the header's
   * JSONL export, so the downloaded file matches what would be written.
   * The migrate button itself carries no mode label — it is a generic
   * trigger whose menu is the three execution choices (`selectMode` runs
   * the picked one) — so the initial value only governs export before the
   * first pick: verbatim, like the migrate default used to be.
   */
  const [handoffMode, setHandoffMode] = useState<SessionHandoffMode>('fork');
  /**
   * `compact` mode only: the summarizer model last picked in the action-time
   * menu. Never shipped as a default — the menu opens on the migrate/export
   * click and pre-checks this value, so every run passes through an explicit
   * pick (the cost decision) before any model call is made.
   */
  const [handoffModel, setHandoffModel] = useState('');
  /**
   * Working directory for the new client session, chosen as PROJECT + WORKSPACE
   * instead of typed by hand — the projects page already owns "which directories
   * does this operator work in", and a free-text path is how a session silently
   * lands under the wrong project (pi and omp bucket sessions by exactly this
   * directory). The workspace axis is the project's main space (its own path) or
   * a linked git worktree, derived live; `handoffWorkspacePath` empty = main
   * space. The migrate button stays disabled until a project resolves a path.
   */
  const [handoffProjectId, setHandoffProjectId] = useState('');
  const [handoffWorkspacePath, setHandoffWorkspacePath] = useState('');
  const [handoffProjects, setHandoffProjects] = useState<ProjectItem[]>([]);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffResult, setHandoffResult] = useState<SessionHandoffResult | null>(null);
  const handoffDir = useMemo(
    () => handoffWorkspacePath || (handoffProjects.find((p) => p.id === handoffProjectId)?.path ?? ''),
    [handoffWorkspacePath, handoffProjects, handoffProjectId]
  );

  // Projects load once per dialog mount — they feed the handoff
  // working-directory picker. The summarizer list reads the shared catalog.
  useEffect(() => {
    let alive = true;
    void api
      .listProjects()
      .then((data) => {
        if (!alive) return;
        setHandoffProjects(data.projects);
        setHandoffProjectId((prev) => prev || reconcileProjectSelection(null, data.projects, data.activeId));
      })
      .catch(() => {
        if (alive) setHandoffProjects([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Summarizer menu (ADR-0039 §8): compact's model pick happens AT ACTION
  // TIME — clicking the migrate button or the header export opens a model
  // list anchored to that control, and picking a model starts the action with
  // it immediately. The footer carries no standing picker (it read as abrupt
  // and ate the row's width); the pick itself is the run's explicit cost
  // confirmation, so no hidden default ever runs.
  const [summarizerFor, setSummarizerFor] = useState<'migrate' | 'export' | null>(null);
  const [summarizerPos, setSummarizerPos] = useState<DropdownPosition | null>(null);
  const [summarizerFilter, setSummarizerFilter] = useState('');
  const [summarizerHover, setSummarizerHover] = useState<number | null>(null);
  const summarizerAnchorRef = useRef<HTMLButtonElement | null>(null);
  const summarizerPanelRef = useRef<HTMLDivElement>(null);
  const summarizerInputRef = useRef<HTMLInputElement>(null);
  const migrateBtnRef = useRef<HTMLButtonElement>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);
  const closeSummarizer = useCallback(() => {
    setSummarizerFor(null);
    setSummarizerPos(null);
    setSummarizerFilter('');
    setSummarizerHover(null);
    summarizerAnchorRef.current = null;
  }, []);
  const openSummarizer = (purpose: 'migrate' | 'export', anchor: HTMLButtonElement | null) => {
    summarizerAnchorRef.current = anchor;
    setSummarizerPos(anchor ? positionDropdown(anchor, 320, 360) : null);
    setSummarizerFilter('');
    setSummarizerHover(null);
    setSummarizerFor(purpose);
  };
  useEffect(() => {
    if (!summarizerFor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeSummarizer();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [summarizerFor, closeSummarizer]);
  useEffect(() => {
    if (!summarizerFor) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (summarizerPanelRef.current?.contains(target) || summarizerAnchorRef.current?.contains(target)) return;
      closeSummarizer();
    };
    const onReflow = () => {
      setSummarizerPos(summarizerAnchorRef.current ? positionDropdown(summarizerAnchorRef.current, 320, 360) : null);
    };
    window.addEventListener('scroll', onReflow, true);
    window.addEventListener('resize', onReflow);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [summarizerFor, closeSummarizer]);
  useEffect(() => {
    if (summarizerFor) summarizerInputRef.current?.focus();
  }, [summarizerFor]);
  const summarizerOptions = useMemo(() => {
    const q = summarizerFilter.trim().toLowerCase();
    if (!q) return handoffModelOptions;
    return handoffModelOptions.filter((o) =>
      `${o.label} ${o.sublabel ?? ''} ${o.value}`.toLowerCase().includes(q)
    );
  }, [handoffModelOptions, summarizerFilter]);
  /** Run the migration in `mode` (passed explicitly — the menu pick's state
   *  update has not landed yet when this fires). `modelOverride` is the
   *  just-picked summarizer, for the same reason. */
  const runMigration = async (mode: SessionHandoffMode, modelOverride?: string) => {
    const model = modelOverride ?? handoffModel;
    setHandoffBusy(true);
    setHandoffResult(null);
    try {
      const result = await api.migrateSession(sessionId, {
        target: handoffTarget,
        workingDir: handoffDir,
        mode,
        ...(mode === 'compact' ? { model } : {}),
      });
      setHandoffResult(result);
      toast.success(
        t('sessions.handoffDone', { target: HANDOFF_TARGET_LABELS[handoffTarget], n: String(result.messages) })
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setHandoffBusy(false);
    }
  };
  /** Download the session JSONL. Same override contract as `runMigration`. */
  const runExport = async (modelOverride?: string) => {
    const model = modelOverride ?? handoffModel;
    const result = await startDownload({
      url: api.sessionJsonlExportUrl(
        sessionId,
        // opencode has no JSONL session format; its download falls back to Pi,
        // matching the opencode export path in ADR-0039 §4b. Every other target
        // (including gemini-cli and qwen-code) renders its own session JSONL.
        handoffTarget === 'opencode' ? 'pi' : handoffTarget,
        handoffDir,
        handoffMode,
        handoffMode === 'compact' ? model : undefined
      ),
      fallbackName: `${sessionId}.jsonl`,
    });
    if (result.ok) {
      // The desktop shell shows the saved path in the Download Center; only a
      // plain browser needs the toast.
      if (!isDesktopShell()) toast.success(t('sessions.handoffExported'));
    } else if (!result.canceled) {
      toast.error(result.error ?? t('common.failed'));
    }
  };
  /** A summarizer pick IS the run: close the menu, remember the pick, act. */
  const pickSummarizer = (model: string) => {
    const purpose = summarizerFor;
    setHandoffModel(model);
    closeSummarizer();
    if (purpose === 'migrate') void runMigration('compact', model);
    else if (purpose === 'export') void runExport(model);
  };
  // Mode menu (opened by the migrate button itself): a portal panel anchored
  // to that button, dismissed on Escape / outside pointerdown and re-anchored
  // on scroll/resize — the console's one dropdown-panel contract (dropdown.ts,
  // same rules the tier quick-add popover applies).
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [modeMenuPos, setModeMenuPos] = useState<DropdownPosition | null>(null);
  const [modeMenuHover, setModeMenuHover] = useState<SessionHandoffMode | null>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const placeModeMenu = useCallback(() => {
    setModeMenuPos(migrateBtnRef.current ? positionDropdown(migrateBtnRef.current, 320, 300) : null);
  }, []);
  const closeModeMenu = useCallback(() => {
    setModeMenuOpen(false);
    setModeMenuPos(null);
    setModeMenuHover(null);
  }, []);
  // Escape belongs to the panel while it is open — the shared Dialog's own
  // window listener would otherwise close the whole transcript dialog.
  useEffect(() => {
    if (!modeMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeModeMenu();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [modeMenuOpen, closeModeMenu]);
  useEffect(() => {
    if (!modeMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (modeMenuRef.current?.contains(target) || migrateBtnRef.current?.contains(target)) return;
      closeModeMenu();
    };
    const onReflow = () => placeModeMenu();
    window.addEventListener('scroll', onReflow, true);
    window.addEventListener('resize', onReflow);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [modeMenuOpen, placeModeMenu, closeModeMenu]);
  const changeTarget = (v: string) => {
    setHandoffTarget(v as SessionHandoffTarget);
    setHandoffResult(null);
  };
  const changeProject = (next: { projectId: string; workspacePath: string }) => {
    setHandoffProjectId(next.projectId);
    setHandoffWorkspacePath(next.workspacePath);
    setHandoffResult(null);
  };
  const changeProjects = (projects: ProjectItem[], activeId: string | null) => {
    setHandoffProjects(projects);
    const next = reconcileProjectSelection(handoffProjectId, projects, activeId);
    if (next !== handoffProjectId) setHandoffWorkspacePath('');
    setHandoffProjectId(next);
  };
  const toggleModeMenu = () => {
    if (modeMenuOpen) {
      closeModeMenu();
      return;
    }
    placeModeMenu();
    setModeMenuOpen(true);
  };
  /** Picking a mode RUNS it — the menu is the action chooser. Compact first
   *  asks for its summarizer, anchored to the same button. */
  const selectMode = (value: SessionHandoffMode) => {
    setHandoffMode(value);
    setHandoffResult(null);
    closeModeMenu();
    if (value === 'compact') openSummarizer('migrate', migrateBtnRef.current);
    else void runMigration(value);
  };
  /** Export click: compact asks for its summarizer at click time, anchored to
   *  the export button; the pick runs the export, nothing is parked. */
  const onExportClick = () => {
    if (handoffMode === 'compact') openSummarizer('export', exportBtnRef.current);
    else void runExport();
  };

  return {
    target: handoffTarget,
    changeTarget,
    mode: handoffMode,
    result: handoffResult,
    busy: handoffBusy,
    dir: handoffDir,
    projects: handoffProjects,
    projectId: handoffProjectId,
    workspacePath: handoffWorkspacePath,
    changeProject,
    changeProjects,
    model: handoffModel,
    summarizerFor,
    summarizerPos,
    summarizerFilter,
    setSummarizerFilter,
    summarizerHover,
    setSummarizerHover,
    summarizerOptions,
    summarizerInputRef,
    summarizerPanelRef,
    pickSummarizer,
    closeSummarizer,
    modeMenuOpen,
    modeMenuPos,
    modeMenuHover,
    setModeMenuHover,
    modeMenuRef,
    toggleModeMenu,
    closeModeMenu,
    selectMode,
    migrateBtnRef,
    exportBtnRef,
    onExportClick,
  };
}
