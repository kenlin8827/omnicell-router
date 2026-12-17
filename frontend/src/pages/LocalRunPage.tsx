/**
 * Local Run console — the launch page for one local model.
 *
 * Left: launch options — the engine+target pick among the installed builds,
 * the context ladder with the planner's auto pick, speculative decoding, the
 * switches the chosen engine actually accepts, and the advanced argument
 * drawer.
 * Right: this computer and the auto-tiering plan — the machine snapshot that
 * collapses to one line and expands to the free VRAM/RAM bars, the plan bars
 * (which ARE the launch: `-ngl`, `-c`), the exact command it will spawn, the
 * speed / first-load estimates, then Tune and the start/stop control with the
 * live run's counters. Free memory never rewrites the plan.
 * Live runs sit in a strip above the picker: the name selects that
 * model and restores the launch form from that run's recorded options; Stop
 * ends the run. Once the selected run is ready, gateway usage
 * (model id, cURL, direct endpoint) opens from a one-line button into a
 * dialog so the launch card stays short.
 *
 * The page polls `/runs` (fast while a launch is starting or serving, on a slow
 * idle beat otherwise) so the picker's running badge stays honest, and `/logs`
 * while the log drawer is open. A model preselected on the Installed page
 * arrives as `?model=<id>`.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams, useOutletContext } from 'react-router-dom';
import { peekLocalEngines, peekLocalModels, readLocalEngines, readLocalModels } from '../lib/local-cache';
import {
  AlertTriangle, BrainCircuit, Check, ChevronDown, ChevronRight, Copy, Cpu, FolderCog, FolderOpen, Gauge, Hammer, HardDrive,
  MemoryStick, Microchip,
  Image as ImageIcon, Loader2, Maximize2, Minimize2, Play, ScrollText, Sparkles, Square, Terminal, Zap,
} from 'lucide-react';
import {
  api,
  type GatewayStatusResponse,
  type LocalBuildJob,
  type LocalDraftCandidate,
  type LocalEngineCatalogRow,
  type LocalEngineProfileGroup,
  type LocalEnginesResponse,
  type LocalEngineVerdict,
  type LocalInstalledModel,
  type LocalLaunchDefaults,
  type LocalPlanResponse,
  type LocalRun,
  type LocalRunLogLine,
  type LocalRunStats,
  type LocalMachineSnapshot,
  type LocalRunsResponse,
  type LocalSmartLaunchCandidate,
  type LocalTuneJob,
  type LocalTuneResult,
} from '../lib/api';
import { gatewayBaseUrl } from '../lib/gateway-url';
import { InfoTip } from '../components/InfoTip';
import { EngineLogo } from '../components/EngineLogo';
import { fmtGiB, fmtLatency, formatSpeed } from '../lib/format';
import { engineProfileOf, hasEngineProfile } from '../lib/local-profile';
import { bestEngineChoice, rememberedEngineChoice, launchFormFor, type LaunchRecommendationMode } from '../lib/local-launch';
import { localModelDisplayName, localModelGatewayId } from '../lib/local-model';
import { liveLocalRunStates, localRunBadge } from '../lib/local-run-badge';
import { localBuildErrorMessage, localRunErrorMessage, localRunStatusLabel } from '../lib/local-run-error';
import { engineRefusal } from '../lib/local-engine-verdict';
import { engineLaunchableHere } from '../lib/local-engine-build';
import { LOCAL_CTX_LADDER } from '../lib/defaults';
import { draftCandidatesFor, drafterPossibleFor, draftFileLabel, isProjectorFile, pickAutoDraft, PROJECTOR_FILE_NAME } from '../lib/local-draft';
import { useI18n } from '../i18n/I18nContext';
import { pickLocaleText } from '../lib/plugin-config';
import { engineText } from '../lib/engine-text';
import { resourcesForRun } from '../lib/run-resources';
import { ResourceProgress } from '../components/ResourceProgress';
import { hostResources } from '../lib/host-resources';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { Dialog } from '../components/Dialog';
import { ClearRunLogButton, LocalRunLogPane } from '../components/LocalRunLogPane';
import { SegGroup } from '../components/SegGroup';
import { EngineProfileFields } from '../components/EngineProfileFields';
import { FilePickerModal } from '../components/FilePickerModal';
import { ModelFamilyLogo } from '../components/ModelFamilyLogo';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Idle cadence for the run-list poll: nothing is live, so this only has to
 *  notice a launch made elsewhere and keep the picker's running badge honest. */
const LOCAL_RUNS_IDLE_POLL_MS = 10_000;
const EMPTY_PROFILE_GROUPS: readonly LocalEngineProfileGroup[] = [];

const fmtCtxK = (ctx: number): string => (ctx >= 1024 ? `${Math.round(ctx / 1024)}K` : String(ctx));

/** Extra variation label for a Tune candidate row, omitting tags already shown
 *  by the context, resource-mode, and drafting-off cells. */
function tuneCandidateBadge(
  label?: string,
  patch?: Record<string, unknown>,
  drafting?: string,
): string {
  const trimmed = label?.trim();
  if (
    trimmed
    && trimmed !== 'baseline'
    && trimmed !== 'full performance'
    && trimmed !== 'leave room'
    && !(drafting === 'off' && trimmed === 'drafting off')
    && !/^\d+K ctx$/.test(trimmed)
  ) {
    return trimmed;
  }
  if (!patch) return '';
  return Object.entries(patch)
    .filter(([key, value]) => !(key === 'drafting' && value === 'off'))
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(', ');
}
/** Directory half of a model path, for the "model files" readout. */
const dirOf = (filePath: string): string => filePath.replace(/[\\/][^/\\]+$/, '');

/** One argv word written the way a shell needs it (display only). */
const shellWord = (word: string): string => (
  /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(word) ? word : `"${word.replace(/(["\\])/g, '\\$1')}"`
);

/** One process's full command line, binary first. */
const commandLineOf = (cmd: string, args: readonly string[]): string =>
  [cmd, ...args].map(shellWord).join(' ');

/**
 * One selectable engine install: engine id + build target (llama.cpp · Vulkan).
 * `blocked` carries the ENGINE's own refusal (ADR-0045) — the console never
 * decides why an engine cannot serve a file, it renders the verdict.
 */
interface EngineChoice {
  engine: string;
  /** The engine's display name (`llama.cpp`); the first segment of the
   *  two-axis engine pick reads it, one row per ENGINE, not per build. */
  engineName: string;
  engineLogo?: string;
  target: string;
  /** The target's own label (`CUDA 13.5`, `CPU`) — the second segment of the
   *  two-axis pick, where the engine name is already the first row. */
  targetLabel: string;
  backend: string;
  label: string;
  /** The component that provides this target without an install record
   *  (a shape component); rides the tooltip, never the label. */
  component?: string;
}

/** GPU build over CPU. Catalog order breaks ties, and the catalog IS the
 *  operator's engine order (the engine card on /local-settings, ADR-0045
 *  amendment 2026-12-13) — no per-engine ranking here. */

function engineChoicesFor(catalog: LocalEnginesResponse, model: LocalInstalledModel): EngineChoice[] {
  const out: EngineChoice[] = [];
  for (const engine of catalog.engines) {
    if (!engine.runtime) continue;
    // The per-engine console switch (ADR-0045 §10): a disabled engine never
    // lands in the picker, whatever a cached meta verdict says — the backend
    // refuses the launch anyway, so offering it is a dead choice.
    if (engine.enabled === false) continue;
    if (model.meta?.engines?.[engine.id]?.serves !== true) continue;
    // A declared launch row (a shape component) is a launch choice even
    // though the engine itself has no install record. The launch is addressed by
    // engine + target only, so a target is offered ONCE and an install wins:
    // the component that serves THIS model is resolved by the engine, not here.
    const seen = new Set<string>();
    const engineChoices: EngineChoice[] = [];
    for (const row of [...engine.installs, ...engine.launchTargets]) {
      if (seen.has(row.target)) continue;
      seen.add(row.target);
      const target = engine.targets.find((item) => item.id === row.target);
      engineChoices.push({
        engine: engine.id,
        engineName: engine.name,
        ...(engine.logo ? { engineLogo: engine.logo } : {}),
        target: row.target,
        targetLabel: target?.label ?? row.target,
        backend: target?.backend ?? 'cpu',
        label: `${engine.name} · ${target?.label ?? row.target}`,
        ...(row.component ? { component: row.component } : {}),
      });
    }
    // CPU builds are the fallback: they run anything, slowly. Inside ONE
    // engine they come LAST (ADR-0045) — the install list is sorted by
    // target id, so "cpu" would otherwise lead — while that engine's GPU
    // builds keep its own target order. The partition is per engine, NOT a
    // global CPU-last pass, so one engine's builds stay adjacent in the
    // picker instead of being split by another engine's GPU build.
    out.push(...engineChoices.filter((c) => c.backend !== 'cpu'), ...engineChoices.filter((c) => c.backend === 'cpu'));
  }
  return out;
}

/** Section caption row (mirrors the engines page's sectionTitle). */
const sectionTitle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6,
  fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)',
};

/** One group of launch controls, framed the way /local-engines frames its
 *  forms (a hairline fieldset, legend on the border). The left column is a
 *  FORM, so its groups are hairline frames; the plan column's blocks are filled
 *  cards, because they are READOUTS. Same block rhythm, different weight —
 *  filling these too would make the form shout as loud as its own result. */
const runGroup: React.CSSProperties = {
  border: '1px solid var(--divider)', borderRadius: 10,
  padding: '12px 14px', margin: 0,
  display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0,
};

/** The legend rides the group's border, so it carries the caption the inner
 *  heading used to own; it takes the border's own padding to sit on the line. */
const runLegend: React.CSSProperties = { ...sectionTitle, fontSize: 'var(--text-xs)', padding: '0 6px' };

/** Axis caption over one SegGroup row of the engine picker: the ONLY thing
 *  that separates the engine axis from its build axis — both chip rows keep
 *  the same weight. */
const runAxisLabel: React.CSSProperties = { fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' };

/** One capability panel INSIDE a group frame: a tinted inset that separates
 *  the group's features from each other without a full sub-card (which would
 *  outweigh the hairline fieldset that contains them). */
const runSub: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0,
  background: 'var(--bg-elev)', border: '1px solid var(--divider)',
  borderRadius: 8, padding: '10px 12px',
};

/** One residency bar of the plan panel (GPU / RAM / disk). */
const PlanBar: React.FC<{
  label: string;
  used: string;
  detail?: string;
  ratio: number | null;
  /** Inside a containing card (the machine card, the plan card) the sub-card
   *  chrome would double up. */
  plain?: boolean;
}> = ({ label, used, detail, ratio, plain }) => {
  return (
    <div className={plain ? undefined : 'sub-card'} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: plain ? 0 : '10px 14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 'var(--text-xs)' }}>
        <span style={{ fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>{label}</span>
        <span style={{ color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>{used}</span>
      </div>
      <ResourceProgress label={label} value={used} ratio={ratio} />
      {detail ? (
        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{detail}</div>
      ) : null}
    </div>
  );
};

/** A labelled switch row (LAN access / the KV-cache switch / crash restart). */
const ToggleRow: React.FC<{
  label: string;
  hint?: string;
  on: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  /** Optional leading icon — used by bare rows (no section header above). */
  icon?: React.ReactNode;
}> = ({ label, hint, on, onChange, disabled, icon }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: 6 }}>
        {icon}
        {label}
      </span>
      {hint && <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{hint}</span>}
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      style={{
        flexShrink: 0, width: 38, height: 22, borderRadius: 999, border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
        background: on ? 'var(--accent)' : 'var(--divider)', position: 'relative', transition: 'background 0.15s ease',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <span
        style={{
          position: 'absolute', top: 2, left: on ? 18 : 2, width: 18, height: 18, borderRadius: '50%',
          background: 'var(--bg-card, #fff)', transition: 'left 0.15s ease',
        }}
      />
    </button>
  </div>
);

export const LocalRunPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [params, setParams] = useSearchParams();
  // The gateway's listen port, for the ready-state gateway snippet (the same
  // outlet context ApiKeysPage builds its quick-connect URLs from).
  const { status } = useOutletContext<{ status: GatewayStatusResponse | null }>();

  const [models, setModels] = useState<LocalInstalledModel[]>(() => peekLocalModels()?.models ?? []);
  const [engines, setEngines] = useState<LocalEnginesResponse | null>(() => peekLocalEngines() ?? null);
  const [runs, setRuns] = useState<LocalRun[]>([]);
  const [resourceMachine, setResourceMachine] = useState<LocalMachineSnapshot | null>(null);
  /** Per-run throughput keyed by run id (ADR-0046). Absent = no counters yet
   *  (a fresh run, or a gateway without the monitor route) — the card then
   *  renders without the strip rather than showing zeros as if it were idle. */
  const [runStats, setRunStats] = useState<Map<string, LocalRunStats>>(new Map());
  const [loading, setLoading] = useState(() => !(peekLocalModels() && peekLocalEngines()));

  const [modelId, setModelId] = useState(() => params.get('model') ?? peekLocalModels()?.models[0]?.id ?? '');
  const [enginePick, setEnginePick] = useState(''); // `engine:target`
  const autoSelection = useRef(true);
  const skipHydrateForRef = useRef<string | null>(null);
  const [recommendations, setRecommendations] = useState<LocalSmartLaunchCandidate[]>([]);
  const [smartSummary, setSmartSummary] = useState<LocalSmartLaunchCandidate | null>(null);
  const [showRecommendations, setShowRecommendations] = useState(false);
  const [recommending, setRecommending] = useState(false);
  const [recommendMode, setRecommendMode] = useState<LaunchRecommendationMode>(() => {
    try { return localStorage.getItem('ocr_local_launch_recommend_mode') === 'performance' ? 'performance' : 'balanced'; }
    catch { return 'balanced'; }
  });
  const [ctxPick, setCtxPick] = useState<number>(0); // 0 = auto
  const [nglPick, setNglPick] = useState<number>(-1); // -1 = auto
  const [kvQ8, setKvQ8] = useState(true);
  const [autoRestart, setAutoRestart] = useState(true);
  // The resource switch: true = leave room for the desktop (the planner's
  // default budget), false = full performance. Re-plans live like every knob.
  const [headroom, setHeadroom] = useState(true);
  /** Bumped after a capability switch (spec/vision) writes the profile, so
   *  the plan — and with it the engine's declaration chips — re-resolves. */
  const [planNonce, setPlanNonce] = useState(0);
  const [extraArgs, setExtraArgs] = useState('');
  const [detectingDrafts, setDetectingDrafts] = useState(false);
  /** Hand-edit the paired draft GGUF path (hidden until asked). */
  const [editDraftPath, setEditDraftPath] = useState(false);
  /** Server-side path picker for draft GGUF / mmproj overrides. */
  const [pathPicker, setPathPicker] = useState<null | { field: 'draftModel' | 'mmproj'; path: string }>(null);
  /** Blocked-engine rows below the picker fold away by default (operator
   *  request): one toggle row carries the count, expanding shows the reasons. */
  const [showBlocked, setShowBlocked] = useState(false);
  const [benchmarking, setBenchmarking] = useState(false);
  const [benchSpeed, setBenchSpeed] = useState<number | null>(null);
  /** Cleared on unmount so the tune poll loop stops calling setState/navigating. */
  const pageAlive = useRef(true);
  /** "Tune this model" in flight: the stage line and the winning reading. */
  const [tuning, setTuning] = useState(false);
  /** The running tune's id, so the only exit from a multi-minute, GPU-heavy
   *  job is not "reload the page". */
  const [tuneJobId, setTuneJobId] = useState<string | null>(null);
  const [tuneStage, setTuneStage] = useState('');
  const [tuneNote, setTuneNote] = useState<string | null>(null);
  /** Every candidate the last tune measured, so the operator sees the spread the
   *  winner was chosen from instead of a single unexplained number. */
  const [tuneRows, setTuneRows] = useState<LocalTuneResult[]>([]);
  const [tuneBest, setTuneBest] = useState<LocalTuneResult | null>(null);
  /** Shapes this machine refused to launch. Shown beside the measured rows so a
   *  short candidate list never reads as a silent omission. */
  const [tuneSkipped, setTuneSkipped] = useState<Array<{ ctx: number; headroom: boolean; reason: string; label?: string }>>([]);
  /** Whether that reading reached a profile (false = measured only). */
  const [tunePersisted, setTunePersisted] = useState(true);
  /** Search the drafter axis too: measure the same (ctx, mode) with it off.
   *  Off by default — it adds a full model load for one comparison. */
  const [tuneDrafting, setTuneDrafting] = useState(false);
  /** Closed by default: the engine derives its own launch inputs, so extra
   *  args and the engine profile are the exception path, and open control rows
   *  would stretch the form for a value most launches never set.
   *  Shut is not hidden — the trigger line still reports the overrides the next
   *  Start will reuse, and `needsSetup` opens it from the unlock row. */
  const [showAdvanced, setShowAdvanced] = useState(true);
  /** The drafter block collapses to one line — the launch form is dense and a
   *  launch that will not draft only needs it out of the way, not gone. */
  const [showSpec, setShowSpec] = useState(true);
  /** The launch command opens in a dialog (the panel stays one line): a long
   *  argv needs width, not a scroll box. `commandFull` maximizes that dialog. */
  const [showCommand, setShowCommand] = useState(false);
  const [commandFull, setCommandFull] = useState(false);
  /** Machine card opens on the free bars; collapsing leaves icon chips. */
  const [showMachine, setShowMachine] = useState(true);
  const [showAccel, setShowAccel] = useState(false);
  /** Gateway usage (model id, cURL, direct endpoint) stays in a dialog. */
  const [showGateway, setShowGateway] = useState(false);
  /** The run-log drawer opens by DEFAULT: while a launch is starting the log is
   *  the only progress signal there is, and after a failure it is what the
   *  operator came for. Its polling is gated on the run's status instead, so
   *  an open drawer over an ended run costs nothing. */
  const [showLogs, setShowLogs] = useState(true);
  const [logs, setLogs] = useState<LocalRunLogLine[]>([]);
  const [builds, setBuilds] = useState<LocalBuildJob[]>([]);
  const [showBuildLogs, setShowBuildLogs] = useState(false);
  const [buildLogLines, setBuildLogLines] = useState<LocalRunLogLine[]>([]);
  const [plan, setPlan] = useState<LocalPlanResponse | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState('');
  const [starting, setStarting] = useState(false);
  /** Engine id whose in-flight build should chain into a launch (the operator
   *  clicked "build & run" — ADR-0045 §9). */
  const buildThenRunRef = useRef<string | null>(null);
  /** Engine id waiting for its verdict to flip to runnable before starting. */
  const [pendingAutoStart, setPendingAutoStart] = useState<string | null>(null);

  const selectedModel = models.find((m) => m.id === modelId) ?? null;

  /** Runnable engine installs for the selected model, one entry per build. */
  const engineChoices: EngineChoice[] = useMemo(
    () => (engines && selectedModel ? engineChoicesFor(engines, selectedModel) : []),
    [engines, selectedModel],
  );

  /**
   * Installed engines that CANNOT launch this model, one row per engine. They
   * stay visible because the refusal is information: "not this family" is why
   * an installed engine is missing from the picker, and "no profile yet" is the
   * one block the operator can clear from this page (ADR-0044 §4).
   */
  const blockedEngines = useMemo(() => {
    if (!engines || !selectedModel) return [];
    // The verdict is spread, not copied field by field: adding a field to
    // `LocalEngineVerdict` (the refusal `part`, say) must reach the row that
    // renders it without a second edit here.
    const out: Array<LocalEngineVerdict & { id: string; name: string; logo?: string; reason: string; notInstalled?: boolean }> = [];
    for (const engine of engines.engines) {
      if (!engine.runtime) continue;
      // The per-engine console switch (ADR-0045 §10): a disabled engine is
      // hidden outright — the engines page, the run picker and the market
      // tabs all hide it, and a refusal row for a state the operator chose
      // is noise, not information.
      if (engine.enabled === false) continue;
      const verdict = selectedModel.meta?.engines?.[engine.id];
      if (!verdict) continue;
      if (!engineLaunchableHere(engine)) {
        // A serving verdict with no local build is invisible otherwise: the
        // scan says the engine can serve this file, while the picker needs an
        // install. List it here so the engine is not silently absent.
        if (verdict.serves === true) {
          out.push({
            id: engine.id,
            name: engine.name,
            ...(engine.logo ? { logo: engine.logo } : {}),
            serves: true,
            reason: '',
            notInstalled: true,
          });
        }
        continue;
      }
      if (verdict.serves) continue;
      if (!verdict.family && !verdict.needsSetup && !verdict.buildable) continue;
      out.push({
        ...verdict,
        id: engine.id,
        name: engine.name,
        ...(engine.logo ? { logo: engine.logo } : {}),
        reason: verdict.reason ?? '',
        needsSetup: verdict.needsSetup === true,
        buildable: verdict.buildable === true,
      });
    }
    return out;
  }, [engines, selectedModel]);

  const launchableChoices = engineChoices;
  const choice = launchableChoices.find((c) => `${c.engine}:${c.target}` === enginePick) ?? launchableChoices[0] ?? null;

  /** The picker's FIRST axis: one entry per engine, catalog order — an engine
   *  with five builds is still one chip, never five siblings. */
  const engineGroups = useMemo(() => {
    const groups: Array<{ engine: string; engineName: string; engineLogo?: string; choices: EngineChoice[] }> = [];
    for (const c of launchableChoices) {
      const group = groups.find((g) => g.engine === c.engine);
      if (group) group.choices.push(c);
      else groups.push({ engine: c.engine, engineName: c.engineName, engineLogo: c.engineLogo, choices: [c] });
    }
    return groups;
  }, [launchableChoices]);
  const choiceGroup = choice ? engineGroups.find((g) => g.engine === choice.engine) ?? null : null;

  /** First axis: keep the CURRENT target when the new engine also offers it
   *  (the CPU build of another engine is the usual hit), else that engine's
   *  own default — `engineChoicesFor` already puts its GPU builds first. */
  const pickEngine = (engineId: string) => {
    autoSelection.current = false;
    setSmartSummary(null);
    const group = engineGroups.find((g) => g.engine === engineId);
    if (!group) return;
    const next = bestEngineChoice(group.choices, selectedModel ?? undefined);
    if (next) setEnginePick(`${next.engine}:${next.target}`);
  };
  const pickTarget = (target: string) => {
    autoSelection.current = false;
    setSmartSummary(null);
    if (choice) setEnginePick(`${choice.engine}:${target}`);
  };

  const catalogOf = useCallback(
    (engineId: string | undefined): LocalEngineCatalogRow | null =>
      (engineId ? engines?.engines.find((e) => e.id === engineId) : null) ?? null,
    [engines]
  );

  /**
   * The engine whose launch profile the drawer renders (ADR-0045): the picked
   * engine when it takes one, otherwise the first installed engine whose gate
   * says "profile missing" — that is the one case the operator cannot select,
   * so hiding its form would leave them with no way to unblock it.
   */
  const profileEngine = useMemo<LocalEngineCatalogRow | null>(() => {
    if (!engines || !selectedModel) return null;
    const picked = catalogOf(choice?.engine);
    if (picked?.runtime?.profile) return picked;
    for (const engine of engines.engines) {
      if (!engine.runtime?.profile) continue;
      // A disabled engine never owns the profile drawer: the switch is the
      // live half of the cached verdict (a flip never rescans).
      if (engine.enabled === false) continue;
      if (selectedModel.meta?.engines?.[engine.id]?.needsSetup) return engine;
    }
    return null;
  }, [engines, selectedModel, choice?.engine, catalogOf]);

  /** The picked engine's runtime info (control gating lives in this block). */
  const activeRuntime = catalogOf(choice?.engine)?.runtime ?? null;

  /** The controls THIS model's launch honours. The plan answers per model when
   *  the gateway narrows them (one engine, several load mechanisms — a
   *  shape family takes no `--kv` and has no draft depth); the engine card's
   *  static table is the fallback, and is what an older gateway can send. */
  const activeAccepts = plan?.accepts ?? activeRuntime?.accepts ?? null;
  /** The shared ctx ladder reaches this launch at all. Absent on an older
   *  gateway = yes; `false` means the engine resolves the window itself, so a
   *  picker here would be a number the launch never reads. */
  const showCtxLadder = activeRuntime?.ctxInput !== false;
  const showResourceMode = activeRuntime?.placement === 'gateway' || activeAccepts?.resources === true;
  const showLayerPick = activeAccepts?.ngl !== false && activeRuntime?.placement !== 'engine' && choice?.backend !== 'cpu';
  /** The whole WHAT-IT-COSTS frame is those three inputs; an engine that owns
   *  all of them leaves nothing to put here, so the frame goes with them. */
  const showResourceGroup = showCtxLadder || showResourceMode || showLayerPick;

  /** Active run of the selected model (latest first from the backend). */
  const activeRun: LocalRun | null = useMemo(
    () => runs.find((r) => r.modelId === modelId && (r.status === 'starting' || r.status === 'ready' || r.status === 'stopping')) ?? null,
    [runs, modelId],
  );

  /** Live state per installed model — the picker's running chip. */
  const liveStates = useMemo(() => liveLocalRunStates(runs), [runs]);

  /** The run the log drawer shows: the live one, else the model's latest run
   *  whatever its status — a FAILED launch keeps its engine log viewable.
   *  The ring is snapshotted to disk, so a gateway restart replays it; only
   *  an explicit prune drops it (ADR-0043 §5). */
  const drawerRun: LocalRun | null = useMemo(
    () => activeRun ?? runs.find((r) => r.modelId === modelId) ?? null,
    [runs, modelId, activeRun],
  );

  const refreshRuns = useCallback(async () => {
    try {
      const data: LocalRunsResponse = await api.listLocalRuns();
      setRuns(data.runs);
    } catch {
      // A transient poll failure keeps the previous view.
    }
  }, []);

  /** Live throughput for the run cards (ADR-0046). The counters live behind
   *  `/monitor`; fetching them here is what keeps the operator from having to
   *  go FIND the monitor page to see whether a model is actually serving. */
  const refreshStats = useCallback(async () => {
    try {
      const data = await api.getLocalMonitor();
      setResourceMachine(data.machine ?? null);
      // A null row means this process never counted that run; keeping it out of
      // the map is exactly the card's "no counters yet" state (never zeros).
      setRunStats(
        new Map(
          data.runs
            .filter((row): row is typeof row & { stats: LocalRunStats } => row.stats !== null)
            .map((row) => [row.run.id, row.stats])
        )
      );
    } catch {
      // A gateway that predates the monitor route answers 404: the cards then
      // simply show no counters, never an error.
    }
  }, []);

  const refreshBuilds = useCallback(async () => {
    try {
      const data = await api.listLocalBuilds();
      setBuilds(data.jobs);
    } catch {
      // A transient poll failure keeps the previous view.
    }
  }, []);

  /** Build jobs of the selected model, newest first (the API's own order). */
  const modelBuilds = useMemo(() => builds.filter((b) => b.modelId === modelId), [builds, modelId]);
  const activeBuild = modelBuilds.find((b) => b.status === 'building') ?? null;
  const latestBuild = modelBuilds[0] ?? null;

  useEffect(() => {
    void (async () => {
      try {
        const [modelList, engineList] = await Promise.all([readLocalModels(), readLocalEngines()]);
        setModels(modelList.models);
        setEngines(engineList);
        if (!modelId && modelList.models.length > 0) setModelId(modelList.models[0].id);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    })();
    void refreshRuns();
    void refreshBuilds();
    void refreshStats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll runs and builds while anything is live. The drawers open by default,
  // so "open" must NOT be what keeps this timer alive: a log ring stops growing
  // the moment its run ends, and polling a static ring forever is pure noise.
  // Each drawer polls only while its target can still write.
  useEffect(() => {
    const anyLive =
      runs.some((r) => r.status === 'starting' || r.status === 'ready') ||
      builds.some((b) => b.status === 'building');
    const runLogsLive = showLogs && drawerRun != null
      && (drawerRun.status === 'starting' || drawerRun.status === 'ready');
    const buildLogsLive = showBuildLogs && latestBuild?.status === 'building';
    if (!anyLive && !runLogsLive && !buildLogsLive) {
      // Idle: the picker's running badge still has to notice a launch made
      // elsewhere (the Installed Models page, another console tab), so the RUN
      // list keeps a slow beat. Host samples still refresh for the launch
      // forecast; build and log rings need no idle polling.
      const timer = setInterval(() => { void refreshRuns(); }, LOCAL_RUNS_IDLE_POLL_MS);
      const statsTimer = setInterval(() => { void refreshStats(); }, 2000);
      return () => { clearInterval(timer); clearInterval(statsTimer); };
    }
    const timer = setInterval(() => {
      void refreshRuns();
      void refreshBuilds();
      void refreshStats();
      if (runLogsLive && drawerRun) {
        void api.getLocalRunLogs(drawerRun.id).then((data) => setLogs(data.lines)).catch(() => undefined);
      }
      if (buildLogsLive && latestBuild) {
        void api.getLocalBuildLogs(latestBuild.id).then((data) => setBuildLogLines(data.lines)).catch(() => undefined);
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [runs, builds, showLogs, showBuildLogs, drawerRun, latestBuild, refreshRuns, refreshBuilds, refreshStats]);

  // The drawer follows its target: opening it, or the target changing (model
  // switch, live → failed handoff), refetches the ring once. An ended run's
  // ring is static, so the poll above only matters while a run is live.
  useEffect(() => {
    if (!showLogs) return;
    if (!drawerRun) {
      setLogs([]);
      return;
    }
    void api.getLocalRunLogs(drawerRun.id).then((data) => setLogs(data.lines)).catch(() => undefined);
    // `status` is in the deps because the live→ended handoff keeps the same id:
    // the final lines (exit code, failure marker) land after the last poll tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showLogs, drawerRun?.id, drawerRun?.status]);

  // A model pick lands on the best build (GPU over CPU). A running-instance
  // pick sets this so the recorded engine is left alone. A manual click sticks
  // until the next model pick — this effect only fills an empty or impossible pick.
  const stickToRunEngine = useRef(false);
  const recommendationChoicesKey = launchableChoices.map((c) => `${c.engine}:${c.target}`).join('|');
  const rememberedChoice = selectedModel ? rememberedEngineChoice(launchableChoices, selectedModel, runs) : null;

  const applySmartCandidate = useCallback((candidate: LocalSmartLaunchCandidate, updatedModel?: LocalInstalledModel) => {
    skipHydrateForRef.current = `${shownModelId.current}:${candidate.engine}:${candidate.target}`;
    setEnginePick(`${candidate.engine}:${candidate.target}`);
    setCtxPick(candidate.options.ctx);
    setNglPick(candidate.options.ngl);
    setKvQ8(candidate.options.kvCacheQ8);
    setHeadroom(candidate.options.headroom);
    setExtraArgs(candidate.options.extraArgs.length ? candidate.options.extraArgs.join(' ') : '');
    if (updatedModel) {
      setModels((prev) => prev.map((m) => (m.id === updatedModel.id ? updatedModel : m)));
    }
    setSmartSummary(candidate);
    setPlanNonce((n) => n + 1);
  }, []);

  const smartSeqRef = useRef(0);
  const smartAbortRef = useRef<AbortController | null>(null);

  const runSmartSelect = async (opts?: { engine?: string; target?: string; mode?: LaunchRecommendationMode }) => {
    if (!selectedModel) return;
    const effectiveMode = opts?.mode ?? recommendMode;
    const targetModelId = selectedModel.id;
    smartAbortRef.current?.abort();
    const controller = new AbortController();
    smartAbortRef.current = controller;
    const seq = ++smartSeqRef.current;
    setRecommending(true);
    try {
      const res = await api.recommendLocalLaunch(
        {
          modelId: targetModelId,
          mode: effectiveMode,
          ...(opts?.engine ? { engine: opts.engine } : {}),
          ...(opts?.target ? { target: opts.target } : {}),
          applyProfile: true,
        },
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      );
      if (seq !== smartSeqRef.current || shownModelId.current !== targetModelId) return;
      if (!opts?.engine) setRecommendations(res.candidates);
      if (res.best) {
        autoSelection.current = false;
        applySmartCandidate(res.best, res.model);
        const modeLabel = t(effectiveMode === 'performance' ? 'localModels.smartModePerformance' : 'localModels.smartModeBalanced');
        const summaryStr = engineText(res.best.summary ?? undefined, { t, lang });
        toast.success(
          summaryStr
            ? t('localModels.smartConfiguredToast', { engine: res.best.engineName, mode: modeLabel, summary: summaryStr })
            : t('localModels.smartConfiguredGenericToast', { mode: modeLabel }),
        );
      } else {
        toast.info(t('localModels.smartNoCandidates'));
      }
    } catch (err) {
      if (seq !== smartSeqRef.current || controller.signal.aborted) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === smartSeqRef.current) setRecommending(false);
    }
  };

  // Passive first-use recommendation: when opening a model with no launch
  // history yet, ask the backend recommender (read-only, applyProfile: false)
  // so engine, target, and inference options start at sensible values.
  useEffect(() => {
    smartAbortRef.current?.abort();
    const seq = ++smartSeqRef.current;
    setRecommendations([]);
    setSmartSummary(null);
    if (!selectedModel || !launchableChoices.length) {
      setRecommending(false);
      return;
    }
    if (rememberedChoice) {
      if (autoSelection.current) setEnginePick(`${rememberedChoice.engine}:${rememberedChoice.target}`);
      setRecommending(false);
      return;
    }
    if (!autoSelection.current) {
      setRecommending(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    smartAbortRef.current = controller;
    setRecommending(true);
    const model = selectedModel;
    void api.recommendLocalLaunch(
      { modelId: model.id, mode: recommendMode, applyProfile: false },
      AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    ).then((res) => {
      if (cancelled || seq !== smartSeqRef.current || shownModelId.current !== model.id) return;
      setRecommendations(res.candidates);
      setRecommending(false);
      if (autoSelection.current && res.best) {
        applySmartCandidate(res.best);
      } else if (autoSelection.current) {
        const fallback = bestEngineChoice(launchableChoices, model);
        if (fallback) setEnginePick(`${fallback.engine}:${fallback.target}`);
      }
    }).catch(() => {
      if (cancelled || seq !== smartSeqRef.current) return;
      setRecommending(false);
      if (autoSelection.current) {
        const fallback = bestEngineChoice(launchableChoices, model);
        if (fallback) setEnginePick(`${fallback.engine}:${fallback.target}`);
      }
    });
    return () => { cancelled = true; controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModel?.id, recommendationChoicesKey, rememberedChoice?.engine, rememberedChoice?.target]);
  useEffect(() => {
    if (launchableChoices.length === 0) return;
    if (launchableChoices.some((c) => `${c.engine}:${c.target}` === enginePick)) return;
    if (stickToRunEngine.current && drawerRun) {
      const recorded = `${drawerRun.engine}:${drawerRun.target}`;
      if (launchableChoices.some((c) => `${c.engine}:${c.target}` === recorded)) {
        setEnginePick(recorded);
        return;
      }
    }
    const best = rememberedChoice ?? bestEngineChoice(launchableChoices, selectedModel ?? undefined);
    if (best) setEnginePick(`${best.engine}:${best.target}`);
  }, [launchableChoices, enginePick, drawerRun]);

  // The advanced drawer opens by DEFAULT: since ADR-0045 §8 an empty profile is
  // the normal case (the engine derives its launch inputs), so it is the only
  // place the launch knobs live and the operator should not have to hunt for
  // them — a stored override still raises the chip on the toggle.

  // The placement plan: re-asked whenever a plan input changes (debounced).
  const planTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!modelId || !choice) {
      setPlan(null);
      setPlanLoading(false);
      return;
    }
    let cancelled = false;
    setPlanLoading(true);
    if (planTimer.current) clearTimeout(planTimer.current);
    planTimer.current = setTimeout(() => {
      void api.getLocalPlan({
        modelId,
        engine: choice.engine,
        target: choice.target,
        ...(ctxPick > 0 ? { ctx: ctxPick } : {}),
        ...(nglPick >= 0 && choice.backend !== 'cpu' ? { ngl: nglPick } : {}),
        kvq8: kvQ8,
        headroom,
        // The launch options that change the engine argv, so the plan's
        // command panel describes the launch the Start button would fire.
        extraArgs: extraArgs.trim() ? extraArgs.trim().split(/\s+/).slice(0, 32) : [],
      }).then((data) => {
        if (cancelled) return;
        setPlan(data);
        setPlanError('');
        setPlanLoading(false);
      }).catch((err) => {
        if (cancelled) return;
        setPlan(null);
        setPlanError(err instanceof Error ? err.message : String(err));
        setPlanLoading(false);
      });
    }, 250);
    return () => {
      cancelled = true;
      if (planTimer.current) clearTimeout(planTimer.current);
    };
  }, [modelId, choice, ctxPick, nglPick, kvQ8, headroom, extraArgs, planNonce]);

  /** Write one run's recorded launch back into the form. `options.ctx === 0`
   *  and `options.ngl < 0` stay "auto" — those are what the operator submitted;
   *  the resolved numbers live on `run.ctx` / `run.ngl`. The model picker
   *  passes `engine: false` so the best build wins instead of the recorded one. */
  const fillFromRun = (run: LocalRun, opts?: { engine?: boolean }) => {
    if (opts?.engine !== false) setEnginePick(`${run.engine}:${run.target}`);
    const o = run.options;
    if (!o) return;
    setCtxPick(o.ctx ?? 0);
    setNglPick(o.ngl ?? -1);
    setKvQ8(o.kvCacheQ8 ?? true);
    setAutoRestart(o.autoRestart ?? true);
    setHeadroom(o.headroom ?? true);
    setExtraArgs(o.extraArgs?.length ? o.extraArgs.join(' ') : '');
  };

  /** Seed the form from host-side launchDefaults (last successful Start / tune). */
  const fillFromDefaults = (defaults: Partial<LocalLaunchDefaults>) => {
    setCtxPick(defaults.ctx ?? 0);
    setNglPick(defaults.ngl ?? -1);
    setKvQ8(defaults.kvCacheQ8 ?? true);
    setAutoRestart(defaults.autoRestart ?? true);
    setHeadroom(defaults.headroom ?? true);
    setExtraArgs(defaults.extraArgs?.length ? defaults.extraArgs.join(' ') : '');
  };

  const runForModel = (id: string): LocalRun | undefined =>
    runs.find((r) => r.modelId === id && (r.status === 'starting' || r.status === 'ready' || r.status === 'stopping'))
    ?? runs.find((r) => r.modelId === id);

  const pickModel = (id: string) => {
    autoSelection.current = true;
    stickToRunEngine.current = false;
    // A MANUAL pick wins over the tune-follow loop: the loop applies a result
    // only while `shownModelId` still names the job's model, so updating it
    // HERE is what keeps a running tune from rewriting a form the operator
    // just pointed at a different model.
    shownModelId.current = id;
    setModelId(id);
    setParams(id ? { model: id } : {}, { replace: true });
    const model = models.find((m) => m.id === id);
    if (model && engines) {
      const choices = engineChoicesFor(engines, model);
      const best = rememberedEngineChoice(choices, model, runs) ?? bestEngineChoice(choices, model);
      if (best) setEnginePick(`${best.engine}:${best.target}`);
    }
  };

  /** The running-instance row: restore that launch, including its engine. */
  const pickRun = (id: string) => {
    autoSelection.current = false;
    stickToRunEngine.current = true;
    setModelId(id);
    setParams(id ? { model: id } : {}, { replace: true });
    const run = runForModel(id);
    if (run) fillFromRun(run);
  };

  const start = async (pick?: EngineChoice) => {
    // An explicit pick lets the build→run chain launch the engine it just
    // built without waiting for the picker state to settle.
    const chosen = pick ?? choice;
    if (!selectedModel || !chosen || starting) return;
    autoSelection.current = false;
    setStarting(true);
    try {
      const launch = (forceHostRam: boolean) =>
        api.startLocalRun({
          modelId: selectedModel.id,
          engine: chosen.engine,
          target: chosen.target,
          ctx: ctxPick,
          // A cpu build never layers; the manual pick only rides GPU backends.
          ngl: chosen.backend === 'cpu' ? -1 : nglPick,
          kvCacheQ8: kvQ8,
          autoRestart,
          headroom,
          extraArgs: extraArgs.trim() ? extraArgs.trim().split(/\s+/).slice(0, 32) : [],
          ...(forceHostRam ? { forceHostRam: true } : {}),
        });
      let result = await launch(false);
      // The host-RAM gate is advice, not a veto: one confirmation carries the
      // operator's explicit override, and a retry never asks twice.
      if (result.status !== 'ok' && result.code === 'host-ram-short') {
        const forced = await confirmDialog({
          title: t('localModels.runHostRamTitle'),
          description: result.message,
          confirmLabel: t('localModels.runHostRamForce'),
          warning: true,
        });
        if (!forced) {
          await refreshRuns();
          return;
        }
        result = await launch(true);
      }
      if (result.status !== 'ok') {
        toast.error(result.message || t('localModels.runFailed'));
      } else {
        toast.success(t('localModels.runStarted'));
        setShowLogs(true);
        // A successful Start writes launchDefaults; keep the list in sync so a
        // later model re-pick seeds from what we just launched.
        void api.getLocalModels().then((list) => setModels(list.models)).catch(() => undefined);
      }
      await refreshRuns();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  /** The model the form currently shows, readable from a callback that started
   *  earlier (the tune poll outlives the selection it was started from). */
  const shownModelId = useRef(modelId);
  useEffect(() => {
    shownModelId.current = modelId;
  }, [modelId]);

  /**
   * Drive ONE tune job to its end and apply the result to the form. Shared by
   * the button and the reattach-on-load path, so a reload mid-tune resumes the
   * same UI instead of orphaning a multi-minute GPU job whose only Stop button
   * is on this page.
   *
   * The result is applied only while the job's model is still the one on
   * screen: switching models mid-tune must not rewrite a different model's
   * form with these numbers.
   */
  const followTune = async (initial: LocalTuneJob) => {
    setTuning(true);
    setTuneStage('');
    setTuneNote(null);
    setTuneRows([]);
    setTuneBest(null);
    setTuneSkipped([]);
    setTuneJobId(initial.id);
    try {
      let job = initial;
      // Poll until the job leaves `running`. A null answer means the job is
      // GONE (a gateway restart drops the in-memory registry) — that must end
      // the loop with an error, not leave `job.state === 'running'` true and
      // re-poll an id the server no longer knows forever.
      let lost = false;
      while (job.state === 'running' && pageAlive.current) {
        const total = job.total || 1;
        setTuneStage(t('localModels.runTuneProgress', { i: Math.min(job.index + 1, total), n: total }));
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!pageAlive.current) return;
        const next = await api.getLocalTune(job.id);
        if (!next.job) {
          lost = true;
          toast.error(next.message || t('localModels.runFailed'));
          break;
        }
        job = next.job;
      }
      if (!pageAlive.current || lost) return;
      if (job.state === 'done' && job.best) {
        const onScreen = shownModelId.current === job.modelId;
        setTuneRows(job.results);
        setTuneBest(job.best);
        setTuneSkipped(job.skipped ?? []);
        const spread = job.best.stddev;
        setTuneNote(
          spread !== undefined
            ? t('localModels.runTuneReading', { n: String(job.best.tokPerSec), spread: String(spread) })
            : `${job.best.tokPerSec} tok/s`
        );
        setTunePersisted(job.persisted !== false);
        if (onScreen) {
          // Seed the launch form with the winner so the next Start reuses it —
          // including measured-only engines that keep no launch profile. Do not
          // wait for refreshRuns: the job carries the numbers the relaunch used.
          setCtxPick(job.best.ctx);
          setHeadroom(job.best.headroom);
          stickToRunEngine.current = true;
        }
        // A winner that is NOT the fastest reading was chosen on purpose (it
        // sits inside the measurement's noise band and keeps more context).
        // Saying so is what makes the number trustworthy.
        if (job.fastest && (job.fastest.ctx !== job.best.ctx
          || job.fastest.headroom !== job.best.headroom
          || job.fastest.drafting !== job.best.drafting
          || JSON.stringify(job.fastest.patch ?? {}) !== JSON.stringify(job.best.patch ?? {}))) {
          toast.info(
            t('localModels.runTuneNearest', {
              n: String(job.best.tokPerSec),
              ctx: fmtCtxK(job.best.ctx),
              fast: String(job.fastest.tokPerSec),
              fastCtx: fmtCtxK(job.fastest.ctx),
            })
          );
        }
        toast.success(
          job.persisted === false
            ? t('localModels.runTuneNotSaved', { n: job.best.tokPerSec, ctx: job.best.ctx })
            : t('localModels.runTuneDone', { n: job.best.tokPerSec, ctx: job.best.ctx })
        );
      } else if (job.state === 'cancelled') {
        toast.info(t('localModels.runTuneCancelled'));
      } else {
        toast.error(job.error || t('localModels.runFailed'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (pageAlive.current) {
        setTuning(false);
        setTuneStage('');
        setTuneJobId(null);
        // A tune may have saved a profile and left the winner running: re-read
        // both, and re-resolve the plan so its ctx chips reflect the saved mode.
        void api.getLocalModels().then((list) => setModels(list.models)).catch(() => undefined);
        void refreshRuns();
        setPlanNonce((n) => n + 1);
      }
    }
  };

  /**
   * "Tune this model": the gateway tries a few (context, resource mode) pairs,
   * measures each with the same fixed prompt, keeps the fastest (and saves it
   * when the engine's profile can hold it), leaves that launch running, and
   * seeds the form with the winner so the next Start reuses it even when the
   * engine keeps no launch profile. Each candidate is a full model load, so the
   * progress line reports which one it is on.
   */
  const tuneModel = async () => {
    if (!selectedModel || !choice || tuning) return;
    setTuning(true);
    setTuneStage('');
    setTuneNote(null);
    setTuneRows([]);
    setTuneBest(null);
    setTuneSkipped([]);
    setTuneJobId(null);
    try {
      const started = await api.startLocalTune({
        modelId: selectedModel.id,
        engine: choice.engine,
        // The picked build is the one measured: an engine with several installs
        // would otherwise tune a build the operator is not looking at.
        ...(choice.target ? { target: choice.target } : {}),
        headroom,
        ...(tuneDrafting ? { axes: { drafting: true } } : {}),
      });
      if (started.status !== 'ok' || !started.job) {
        toast.error(started.message || t('localModels.runFailed'));
        setTuning(false);
        return;
      }
      if (!pageAlive.current) return;
      await followTune(started.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      setTuning(false);
    }
  };

  /** A page reload during a tune REATTACHES to the running job instead of
   *  orphaning it: the job keeps loading models for many minutes, and without
   *  this the operator has no progress line and no Stop button (the gateway's
   *  own list route is the only handle). Runs once per page load, after the
   *  engine table answers — a finished job is ignored, because its result was
   *  already applied and replaying it would rewrite the form on every visit. */
  const tuneResumeTried = useRef(false);
  useEffect(() => {
    if (tuneResumeTried.current || !engines || models.length === 0) return;
    tuneResumeTried.current = true;
    void (async () => {
      const list = await api.listLocalTunes().catch(() => null);
      const running = list?.jobs.find((job) => job.state === 'running');
      if (!running || !pageAlive.current) return;
      const model = models.find((m) => m.id === running.modelId);
      if (!model) return;
      // Select the job's model/engine, or the progress line would describe a
      // job whose form is on screen showing something else. No launch row for
      // that (model, engine) means there is no panel to attach to — leaving it
      // alone is better than disabling a button with nothing to explain it; the
      // job's own name still comes back in the next `tune-running` refusal.
      const choices = engineChoicesFor(engines, model);
      const picked = choices.find((c) => c.engine === running.engine && (!running.target || c.target === running.target))
        ?? choices.find((c) => c.engine === running.engine);
      if (!picked) return;
      if (running.modelId !== shownModelId.current) {
        stickToRunEngine.current = true;
        setModelId(running.modelId);
        setParams({ model: running.modelId }, { replace: true });
      }
      // Adopt the selection NOW, not when the effect that mirrors `modelId`
      // runs: if the job finished between the list call and this point, the
      // poll returns on its first check and would otherwise judge the result
      // against the PREVIOUS model and skip the form seeding.
      shownModelId.current = running.modelId;
      autoSelection.current = false;
      setEnginePick(`${picked.engine}:${picked.target}`);
      await followTune(running);
    })().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engines, models.length]);

  /** Ask the gateway to stop the running tune. The job settles as `cancelled`,
   *  which the poll loop above reports; the partial run is stopped server-side. */
  const cancelTune = async () => {
    if (!tuneJobId) return;
    const result = await api.cancelLocalTune(tuneJobId);
    if (result.status !== 'ok') toast.error(result.message || t('localModels.runFailed'));
  };

  /** The console's "measure speed": one fixed prompt, the engine's own count.
   *  Distinct from `localModels.runEstSpeed` — that is the plan's estimate. */
  const measureSpeed = async (run: LocalRun) => {
    if (benchmarking) return;
    setBenchmarking(true);
    try {
      const result = await api.benchmarkLocalRun(run.id);
      if (result.status !== 'ok' || !result.result) {
        toast.error(result.message || t('localModels.runFailed'));
        return;
      }
      setBenchSpeed(result.result.tokPerSec);
      toast.success(t('localModels.runBenchmarkDone', { n: result.result.tokPerSec, tokens: result.result.tokens }));
      // The gateway remembered this reading on the model row; re-ask the plan so
      // the speed card shows the measured number instead of the estimate.
      setPlanNonce((n) => n + 1);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBenchmarking(false);
    }
  };

  const stop = async (run: LocalRun) => {
    const result = await api.stopLocalRun(run.id);
    if (result.status !== 'ok') toast.error(result.message || t('localModels.runStopFailed'));
    await refreshRuns();
  };

  /**
   * Build & run (ADR-0045 §9): the engine builds the launch input it derives
   * (a tokenizer or draft layer, by the workspace's own tooling); when the
   * job finishes the model's verdict flips to runnable and the launch fires
   * with the automatic parameter set. One click, no tooling command line.
   */
  const buildAndRun = async (engineId: string) => {
    if (!selectedModel || activeBuild) return;
    const result = await api.startLocalBuild({ modelId: selectedModel.id, engine: engineId });
    if (result.status !== 'ok' || !result.job) {
      toast.error(result.message || t('localModels.runBuildFailed'));
      return;
    }
    buildThenRunRef.current = engineId;
    toast.success(t('localModels.runBuildStarted'));
    setShowBuildLogs(true);
    await refreshBuilds();
  };

  // The build→run chain: when the job this page started finishes, refresh the
  // model rows (the backend rescanned the verdict) and enable the auto-start.
  useEffect(() => {
    const engineId = buildThenRunRef.current;
    if (!engineId) return;
    const job = builds.find((b) => b.modelId === modelId && b.engine === engineId);
    if (!job || job.status === 'building') return;
    buildThenRunRef.current = null;
    if (job.status !== 'done') {
      toast.error(job.error || t('localModels.runBuildFailed'));
      return;
    }
    toast.success(t('localModels.runBuildDone'));
    setPendingAutoStart(engineId);
    void api.getLocalModels().then((list) => setModels(list.models)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builds, modelId]);

  // The pending launch: fires once the rebuilt verdict makes the engine a
  // launchable choice for this model.
  useEffect(() => {
    if (!pendingAutoStart || activeRun || starting) return;
    const target = launchableChoices.find((c) => c.engine === pendingAutoStart);
    if (!target) return;
    setPendingAutoStart(null);
    autoSelection.current = false;
    setEnginePick(`${target.engine}:${target.target}`);
    void start(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoStart, launchableChoices, activeRun, starting]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('localModels.runCopied'));
    } catch {
      toast.error(t('localModels.runCopyFailed'));
    }
  };

  // The label is the model NAME — never the GGUF header name (meta.name):
  // several quants/variants of one family share the same internal name, which
  // makes the picker rows indistinguishable. The name is assigned automatically
  // at install/import (ADR-0044 §7) and IS the id tail a client addresses
  // (`local/<name>`), so the label is exactly what the operator types; two files
  // with equal stems stay distinguishable because the dedup suffix is baked into
  // the name. The meta column stays the uniform `quant · size` for every row; the
  // full filename moves to the hover tooltip, so the underlying file stays
  // identifiable. The leading icon is the model FAMILY's mark (combobox renders
  // `icon` in trigger and rows), shared with the Installed page's rows.
  const modelOptions: ComboboxOption[] = models
    .filter((m) => m.enabled !== false)
    .map((m) => ({
      value: m.id,
      label: localModelDisplayName(m),
      meta: `${m.quant ? `${m.quant} · ` : ''}${fmtGiB(m.size)}`,
      tip: m.filename,
      icon: <ModelFamilyLogo name={m.name} repo={m.repo} filename={m.filename} metaName={m.meta?.name} metaArch={m.meta?.arch} size={22} />,
      // The picker's value is the installed-model id, the same key a run
      // records, so the live state comes straight from `runs` — the badge is
      // the only signal that separates "start it" from "already serving".
      ...localRunBadge(liveStates.get(m.id), t),
    }));

  // The placement half of the plan response (null until the planner answered,
  // and ALWAYS null for an engine-owned placement — ADR-0044 §5).
  const pp = plan?.plan ?? null;
  const declaration = plan?.mode === 'declared' ? plan.declaration ?? null : null;
  // The exact process(es) the Start button would spawn — both placement modes.
  const launchCommand = plan?.command ?? null;
  const commandText = launchCommand
    ? launchCommand.processes.map((proc) => commandLineOf(proc.cmd, proc.args)).join('\n')
    : '';
  // Expanded: name, totals, then the free bars. Collapsed: an icon chip
  // per pool so the two numbers stay distinct. Totals are what the planner
  // budgets against.
  const vramFreeBytes = plan?.vramFreeMb != null ? plan.vramFreeMb * 1_048_576 : null;
  const machineName = !plan ? '' : (plan.gpus && plan.gpus.length > 0 ? plan.gpus.join(' · ') : t('localModels.runMachineNoGpu'));
  const machineIdentity = !plan ? '' : [
    machineName,
    plan.vramMb != null && plan.vramMb > 0 ? `${fmtGiB(plan.vramMb * 1_048_576)} ${t('localModels.runGpuLabel')}` : '',
    plan.ramBytes > 0 ? `${fmtGiB(plan.ramBytes)} ${t('localModels.runRamLabel')}` : '',
  ].filter(Boolean).join(' · ');
  const vramChip = plan != null && plan.vramMb != null && plan.vramMb > 0
    ? fmtGiB(plan.vramMb * 1_048_576)
    : '';
  const ramChip = plan != null && plan.ramBytes > 0
    ? fmtGiB(plan.ramBytes)
    : '';
  // Warning only. Recomputing -ngl from free memory would make the preview
  // disagree with the launch the moment another process touches the card.
  const memoryTight = pp != null && (
    (vramFreeBytes != null && pp.backend !== 'cpu' && pp.vramBytes > vramFreeBytes)
    || (plan?.ramFreeBytes != null && pp.ramBytes > plan.ramFreeBytes)
  );

  // ctx readout: the typed value, else the planner's auto pick, else what a
  // declared engine resolved (it answers `ctx`, never `autoCtx`).
  const effectiveCtx = ctxPick > 0 ? ctxPick : plan?.autoCtx ?? plan?.ctx ?? 0;
  // A live instance owns this card even while the launch form previews a
  // different engine/configuration. Return to estimates only after it ends.
  const resourceRun = activeRun;
  const liveResources = resourcesForRun(resourceRun, resourceMachine);

  // The ctx ladder is backend-owned (the plan response carries it); the mirror
  // in lib/defaults only covers the first paint before the plan lands.
  const ctxSteps: readonly number[] = plan?.ctxLadder ?? LOCAL_CTX_LADDER;
  // A saved/tuned context may be outside the preset ladder. Keep it visible
  // in numerical order without changing the planner's actual search ladder.
  const displayedCtxSteps = [...new Set([...ctxSteps, ...(ctxPick > 0 ? [ctxPick] : [])])].sort((a, b) => a - b);
  // The ceiling a step is disabled against: the planner's for a gateway-owned
  // placement, else the model's own trained context.
  const ctxCeiling = pp?.maxCtx ?? selectedModel?.meta?.maxCtx ?? 0;

  /** The picked engine's stored profile — the capability switches read it. */
  const profileOfChoice = selectedModel && choice ? engineProfileOf(selectedModel, choice.engine) : null;

  // When there is no active run on this engine, seed the form from host-side
  // launchDefaults (last successful Start / tune winner). Fall back to an
  // engine profile's resourceMode when nothing was remembered yet.
  // An active run's fillFromRun owns the form and must not be overridden.
  useEffect(() => {
    if (!choice || !selectedModel) return;
    const hydrateKey = `${selectedModel.id}:${choice.engine}:${choice.target}`;
    if (skipHydrateForRef.current === hydrateKey) {
      skipHydrateForRef.current = null;
      return;
    }
    skipHydrateForRef.current = null;
    fillFromDefaults(launchFormFor(selectedModel, choice, runs));
    // Re-seed on model/engine change and when defaults/mode arrive after a
    // models refresh — never on every keystroke of an unrelated form field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedModel?.id,
    choice?.engine,
    choice?.target,
    JSON.stringify(selectedModel?.launchDefaults?.[choice?.engine ?? '']),
    profileOfChoice?.resourceMode,
    modelId,
    runs.find((r) => r.modelId === modelId && r.engine === choice?.engine && r.target === choice?.target && ['starting', 'ready', 'stopping'].includes(r.status))?.id,
  ]);


  // A measured speed belongs to ONE run: switching model or engine must not
  // leave the previous model's figure beside a different launch.
  useEffect(() => {
    setBenchSpeed(null);
    setEditDraftPath(false);
  }, [selectedModel?.id, choice?.engine]);

  // Import/download already scan; a record with no pairing, or one written
  // before the scan carried candidates, gets one scan so Auto and the picker
  // read the same facts.
  const autoDetectFor = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!selectedModel) return;
    // Import/download already scan; a record written before the scan carried
    // per-engine candidates is "not scanned" for the picker. One Detect makes
    // Auto and the select read the same facts; a rich record never re-scans
    // here (Rescan, import and download are the explicit refresh points).
    const draftKnown = selectedModel.draftMatch != null
      && (!choice || Array.isArray(selectedModel.draftMatch.candidates?.[choice.engine]));
    if (draftKnown && selectedModel.projectorMatch != null) return;
    if (autoDetectFor.current.has(selectedModel.id)) return;
    autoDetectFor.current.add(selectedModel.id);
    setDetectingDrafts(true);
    void api.detectModelCompanions()
      .then((result) => setModels(result.models))
      .catch(() => { /* soft: the full list stays until the operator rescans */ })
      .finally(() => setDetectingDrafts(false));
  }, [selectedModel?.id, selectedModel?.draftMatch, selectedModel?.projectorMatch, choice?.engine]);

  // The tune poll loop lives in a handler, not an effect; this is its unmount
  // gate, so navigating away stops it instead of polling a dead page.
  useEffect(() => {
    pageAlive.current = true;
    return () => {
      pageAlive.current = false;
    };
  }, []);

  // The run page owns the draft select and the vision-projector path (it is
  // where the paired draft GGUF is picked alongside the choice), the projector
  // row only where the model's own field list offers one. The profile
  // drawer renders everything the ENGINE did not mark `runPageOwned`, so a
  // second control for one stored value can never be painted — and no field
  // key or label string is matched here. The drawer's rows are the MODEL's
  // when the plan narrows them for the picked engine (a shape family reads no
  // `--kv`, so it must not offer one here either).
  const drawerSource =
    plan?.fields && profileEngine?.id === choice?.engine
      ? plan.fields
      : (profileEngine?.runtime?.profile?.groups ?? EMPTY_PROFILE_GROUPS);
  const profileGroups = useMemo(
    () =>
      drawerSource
        .map((group) => ({
          ...group,
          fields: group.fields.filter((field) => field.runPageOwned !== true),
        }))
        .filter((group) => group.fields.length > 0),
    [drawerSource],
  );

  /** The form rows for THIS model: the plan's narrowed list when the gateway
   *  sends one (one engine, several load mechanisms), else the engine card's
   *  static groups. */
  const formGroups = plan?.fields ?? activeRuntime?.profile?.groups ?? [];
  /** Whether this launch reads an operator-supplied projector PATH. A shape
   *  family's projector is a pinned catalog role file, so its form offers the
   *  switch only (`fieldsFor`); the path row follows the model's own field list,
   *  not the engine id. */
  const offersProjectorPath = formGroups
    .flatMap((group) => group.fields)
    .some((field) => field.key === 'mmproj');
  const specField = formGroups
    .flatMap((group) => group.fields)
    .find((field) => field.runPageOwned === true && field.kind === 'select') ?? null;
  /** llama.cpp's primary pick is a TYPE word it also has to translate into
   *  argv (`specType`); every other engine keeps its own key. The console
   *  branches on the KEY, never on the engine id (ADR-0045). */
  const llamaSpec = specField?.key === 'specType';
  const storedSpecRaw = specField ? profileOfChoice?.[specField.key] : undefined;
  const storedSpecType = typeof storedSpecRaw === 'string' ? storedSpecRaw : '';
  const storedDraftModel = typeof profileOfChoice?.draftModel === 'string' ? profileOfChoice.draftModel : '';
  /** Every option the scan proved on this machine, built-ins and files alike. */
  const draftCandidates = specField && choice
    ? draftCandidatesFor(choice.engine, selectedModel?.draftMatch)
    : [];
  /** The scan finished for THIS engine: its candidate list exists even when
   *  empty. Until then an absent row is "not scanned", not "unsupported". */
  const draftScanKnown = !!choice
    && Array.isArray(selectedModel?.draftMatch?.candidates?.[choice.engine]);
  /** Candidate-driven engines share ONE select: llama.cpp's scan (always) and
   *  a plugin engine that answers its `draftChoices` hook. Without a scan the
   *  declared static options are still the rows. */
  const scanDriven = llamaSpec || draftScanKnown;
  const storedCandidate = scanDriven && storedSpecType
    ? draftCandidates.find((candidate) => candidate.kind === storedSpecType && (candidate.filePath ?? '') === storedDraftModel)
    : undefined;
  /** A stored mode no row offers any more (the file vanished, the build
   *  dropped the type) must not appear as an option, and must not keep
   *  launching behind Auto. */
  const staleStoredType = scanDriven && draftScanKnown && storedSpecType !== '' && storedSpecType !== 'off'
    && (storedCandidate?.reasonCode === 'unsupported-by-build'
      || (!storedCandidate && !storedDraftModel));
  // Empty means Auto. Only a model with NO stored pick can auto-resolve: an
  // operator's mode or path always wins over the scan's priority.
  const autoPick = scanDriven && !storedSpecType && !storedDraftModel
    ? pickAutoDraft(choice?.engine ?? '', selectedModel?.draftMatch)
    : null;
  const specValue = (() => {
    if (!specField) return '';
    if (!scanDriven) {
      if (specField.options?.some((option) => option.value === storedSpecRaw)) return String(storedSpecRaw);
      return specField.options?.some((option) => option.value === 'off') && profileOfChoice?.mtp === 'off' ? 'off' : '';
    }
    if (storedSpecType === 'off') return 'off';
    if (staleStoredType) return '';
    if (storedSpecType || storedDraftModel) {
      if (storedCandidate) return storedCandidate.id;
      return storedDraftModel ? 'custom' : '';
    }
    return '';
  })();
  const effectiveCandidate = scanDriven ? (storedCandidate ?? autoPick) : null;
  const effectiveSpec = scanDriven
    ? (effectiveCandidate?.kind ?? (staleStoredType ? '' : storedSpecType))
    : (specValue || '');
  /** Static label from the engine's declarative table (engine-owned kinds). */
  const specStaticLabel = (value: string): string => {
    const option = specField?.options?.find((candidate) => candidate.value === value);
    if (!option) return value;
    return option.labelKey ? (typeof option.labelKey === 'string' ? t(option.labelKey) : pickLocaleText(option.labelKey, lang) ?? '') : option.label ?? '';
  };
  const draftCandidateLabel = (candidate: LocalDraftCandidate): string => {
    if (candidate.labelKey) return t(candidate.labelKey);
    if (candidate.label) return candidate.label;
    return specStaticLabel(candidate.kind);
  };
  /** One label rule for the select's rows, the auto badge and the collapsed
   *  header: the mode the launch will run must read the same everywhere. */
  const specOptionLabel = (value: string): string => {
    if (value === 'custom') return t('localModels.runCompanionCustom');
    const candidate = draftCandidates.find((row) => row.kind === value);
    return candidate ? draftCandidateLabel(candidate) : specStaticLabel(value);
  };
  /** Extra `--spec-type` values stored beside the primary pick (llama.cpp's
   *  comma-separated list). They live on the same profile, so the file row and
   *  the launch flag must see them too. */
  const extraSpecTypes = specValue === 'off'
    ? []
    : (Array.isArray(profileOfChoice?.extraSpecTypes)
        ? profileOfChoice.extraSpecTypes.filter((value): value is string => typeof value === 'string')
        : []);
  const effectiveSpecs = [...new Set([effectiveSpec, ...extraSpecTypes].filter(Boolean))];
  /** Whether THIS launch can use a drafter at all, which is what the estimate
   *  card's note is about. Auto with no usable candidate drafts nothing. */
  const drafterPossible = drafterPossibleFor({
    acceptsSpec: activeAccepts?.spec === true,
    effectiveSpec,
    scanDriven,
    hasCandidate: effectiveCandidate != null,
    storedDraftModel,
    extraSpecTypes,
    llamaSpec,
  });
  const specNeedsModel = scanDriven
    ? effectiveCandidate?.needsFile === true
      || (specValue !== 'off' && !effectiveCandidate && storedDraftModel !== '')
    : effectiveSpecs.some(
        (value) => specField?.options?.find((option) => option.value === value)?.needsModel === true,
      );
  const specOptions: ComboboxOption[] = (() => {
    if (!specField) return [];
    const placeholder = typeof specField.placeholderKey === 'string'
      ? t(specField.placeholderKey)
      : pickLocaleText(specField.placeholderKey ?? {}, lang) ?? '';
    if (!scanDriven) {
      return [
        { value: '', label: placeholder },
        ...(specField.options ?? []).map((option) => ({
          value: option.value,
          label: option.labelKey
            ? (typeof option.labelKey === 'string' ? t(option.labelKey) : pickLocaleText(option.labelKey, lang) ?? '')
            : option.label ?? '',
        })),
      ];
    }
    // Auto first; then the modes this build/engine provides, then the files
    // found on disk, then the operator's own file. A mode the machine cannot
    // run is never offered (llama.cpp's rule, now every engine's: the scan's
    // rows ARE the option list and the static table is only the labels).
    const rows: ComboboxOption[] = [{ value: '', label: placeholder }];
    const push = (candidate: LocalDraftCandidate): void => {
      if (candidate.reasonCode === 'unsupported-by-build') return;
      const facts = [
        candidate.source === 'builtin'
          ? t('localModels.runDraftSourceBuiltin')
          : candidate.source === 'engine'
            ? t('localModels.runDraftSourceEngine')
            : t('localModels.runDraftSourceFile'),
        candidate.filename,
        candidate.size != null && candidate.size > 0 ? fmtGiB(candidate.size) : '',
      ].filter(Boolean);
      rows.push({
        value: candidate.id,
        label: draftCandidateLabel(candidate),
        sublabel: facts.join(' · '),
        ...(candidate.available
          ? {}
          : {
              badge: t('localModels.runDraftUnavailable'),
              badgeColor: 'var(--accent-amber)',
              disabled: true,
              // The chip states the verdict; its hover states the WHY.
              badgeTip: candidate.reasonCode === 'vocabulary-mismatch'
                ? t('localModels.runDraftUnavailableVocab')
                : t('localModels.runDraftUnavailableMissing'),
            }),
      });
    };
    // Grouped by what the choice IS: a mode the engine reads without a file,
    // then an actual external file. The grouping is the indicator.
    for (const candidate of draftCandidates) {
      if (candidate.source !== 'artifact') push(candidate);
    }
    for (const candidate of draftCandidates) {
      if (candidate.source === 'artifact') push(candidate);
    }
    // Only an engine that reads a drafter FILE off the profile gets the row
    // (`draftFile`), so a mode-only select never offers a path it ignores.
    if (specField.draftFile === true) {
      rows.push({
        value: 'custom',
        label: specValue === 'custom' && storedDraftModel
          ? `${t('localModels.runCompanionCustom')} · ${draftFileLabel(storedDraftModel)}`
          : t('localModels.runCompanionCustom'),
      });
    }
    const off = specField.options?.find((option) => option.value === 'off');
    if (off) rows.push({ value: 'off', label: specStaticLabel('off') });
    return rows;
  })();
  /** The drafter axis Tune can search: only when THIS launch's form offers an
   *  explicit `off`, so the extra candidate compares "what I have" with "without
   *  the draft layer". Found by declaration (llama.cpp's `specType`, the
   *  `drafting`), never by engine id. A family whose drafter is mandatory has
   *  nothing to measure, and its form would not render the switch either.
   *  `drafterPossible` is the other half: auto with nothing paired drafts
   *  nothing, so an `off` candidate there would buy a full model load to
   *  measure the configuration the baseline already ran. */
  const canSearchDrafting = specField?.runPageOwned === true
    && specField.kind === 'select'
    && specField.options?.some((option) => option.value === 'off') === true
    && drafterPossible;
  const pairedDraftPath = (() => {
    if (scanDriven) return effectiveCandidate?.filePath ?? storedDraftModel;
    if (!specNeedsModel) return '';
    const stored = typeof profileOfChoice?.draftModel === 'string' ? profileOfChoice.draftModel : '';
    if (stored) return stored;
    for (const value of effectiveSpecs) {
      const paired = selectedModel?.draftMatch?.files?.[value];
      if (paired) return paired;
    }
    return '';
  })();
  const visionOff = profileOfChoice?.mmproj === 'off';
  const storedProjector = typeof profileOfChoice?.mmproj === 'string' && profileOfChoice.mmproj !== 'off'
    ? profileOfChoice.mmproj
    : '';
  /** Projector files the scan proved for THIS engine and model, best first. */
  const projectorCandidates = choice
    ? selectedModel?.projectorMatch?.candidates?.[choice.engine] ?? []
    : [];
  /** This engine pairs its projector by its OWN scan — the scan answered a
   *  list, but the launch takes no projector input (`vision` off, no `mmproj`
   *  row). The console can only SHOW the pairing; a switch or picker here
   *  would write a value nothing reads (ADR-0043). Mirrors `draftScanKnown`:
   *  data-driven, never an engine id. */
  const projectorScanOnly = choice != null
    && Array.isArray(selectedModel?.projectorMatch?.candidates?.[choice.engine])
    && activeAccepts?.vision !== true
    && !offersProjectorPath;
  /** The projector that scan will pair: the first file actually on disk. */
  const autoProjectorPath = projectorCandidates.find((candidate) => candidate.available)?.filePath
    || declaration?.resolved?.mmproj
    || '';
  /** The projector the launch will pair with: a stored override, else the path
   *  the engine resolved (catalog pin / family role / auto-discovered mmproj).
   *  Echoing it keeps a blank override reading as "follows the model", not as a
   *  mandatory pick. */
  const shownProjector = storedProjector
    || declaration?.resolved?.mmproj
    || projectorCandidates.find((candidate) => candidate.available)?.filePath
    || '';
  const storedProjectorId = storedProjector
    ? projectorCandidates.find((candidate) => candidate.filePath === storedProjector)?.id ?? 'custom'
    : '';
  const projectorOptions: ComboboxOption[] = (() => {
    const auto = t('localModels.runMmprojAuto');
    const rows: ComboboxOption[] = [{ value: '', label: auto }];
    for (const candidate of projectorCandidates) {
      const source = candidate.source === 'model'
        ? t('localModels.runMmprojSourceModel')
        : candidate.source === 'catalog'
          ? t('localModels.runMmprojSourceCatalog')
          : t('localModels.runMmprojSourceScan');
      const facts = [
        source,
        candidate.size != null && candidate.size > 0 ? fmtGiB(candidate.size) : '',
      ].filter(Boolean);
      rows.push({
        value: candidate.id,
        label: candidate.filename,
        sublabel: facts.join(' · '),
        ...(candidate.available
          ? {}
          : {
              badge: t('localModels.runDraftUnavailable'),
              badgeColor: 'var(--accent-amber)',
              disabled: true,
              // The chip states the verdict; its hover states the WHY.
              badgeTip: t('localModels.runMmprojUnavailableMissing'),
            }),
      });
    }
    // The operator's own path is a first-class row, not a separate button: it
    // opens the file picker and, once stored, carries the file's name.
    rows.push({
      value: 'custom',
      label: storedProjector && storedProjectorId === 'custom'
        ? `${t('localModels.runCompanionCustom')} · ${draftFileLabel(storedProjector)}`
        : t('localModels.runCompanionCustom'),
    });
    return rows;
  })();
  /** Writes only an override: Auto deletes the key so the engine resolves. */
  const onProjectorChange = (value: string): void => {
    if (value === 'custom') {
      setPathPicker({ field: 'mmproj', path: shownProjector || selectedModel?.filePath || '' });
      return;
    }
    if (value === '') {
      if (storedProjector) void saveCapability({ mmproj: null });
      return;
    }
    const picked = projectorCandidates.find((candidate) => candidate.id === value);
    if (picked?.filePath && picked.filePath !== storedProjector) {
      void saveCapability({ mmproj: picked.filePath });
    }
  };

  /**
   * Persist one capability switch (speculative draft / vision sidecar) into the
   * picked engine's profile: the value merges over the stored record, `null`
   * deletes the key (back to auto-discovery). The engine's profile owns how
   * "off" is expressed — the console only writes the sentinel and never names
   * the mechanism. The plan re-asks afterwards so the declaration chips follow
   * the switch immediately.
   */
  const saveCapability = async (patch: Record<string, string | null>) => {
    if (!selectedModel || !choice) return;
    const merged: Record<string, unknown> = { ...(profileOfChoice ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    const result = await api.setLocalEngineProfile(selectedModel.id, choice.engine, merged);
    if (result.status !== 'ok' || !result.model) {
      toast.error(result.message || t('localModels.runFailed'));
      return;
    }
    setModels((prev) => prev.map((m) => (result.model && m.id === result.model.id ? result.model : m)));
    setPlanNonce((n) => n + 1);
  };
  // A stale stored mode cannot launch: clear it once so the select, the plan
  // and the argv all agree on Auto instead of a hidden value.
  useEffect(() => {
    if (!specField || !scanDriven || !staleStoredType) return;
    void saveCapability({
      [specField.key]: null,
      draftModel: null,
      ...(llamaSpec ? { extraSpecTypes: null } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanDriven, staleStoredType, selectedModel?.id, choice?.engine]);
  const onSpecChange = (v: string) => {
    if (!specField) return;
    if (!scanDriven) {
      // Static-option engines: the declared value IS the pick.
      const paired = v ? selectedModel?.draftMatch?.files?.[v] : undefined;
      const needsModel = Boolean(
        v && v !== 'off' && specField.options?.find((option) => option.value === v)?.needsModel === true,
      );
      // A new type must never inherit the previous type's GGUF: an EAGLE-3 file
      // left on a DFlash choice launches `--spec-type draft-dflash -md <eagle>`.
      // Keep the path only when another selected type still needs it.
      const extraNeedsModel = extraSpecTypes.some(
        (value) => specField.options?.find((option) => option.value === value)?.needsModel === true,
      );
      void saveCapability({
        [specField.key]: v ? v : null,
        ...(specField.key === 'drafting' && profileOfChoice?.mtp === 'off' ? { mtp: null } : {}),
        ...(needsModel ? { draftModel: paired ?? null } : extraNeedsModel && v !== 'off' ? {} : { draftModel: null }),
      });
      return;
    }
    if (v === 'custom') {
      setPathPicker({ field: 'draftModel', path: pairedDraftPath || selectedModel?.filePath || '' });
      return;
    }
    if (!v) {
      // Auto: clear both halves so the scan's priority decides again.
      void saveCapability({
        [specField.key]: null,
        draftModel: null,
        ...(llamaSpec ? { extraSpecTypes: null } : {}),
      });
      return;
    }
    if (v === 'off') {
      void saveCapability({
        [specField.key]: 'off',
        draftModel: null,
        ...(llamaSpec ? { extraSpecTypes: null } : {}),
      });
      return;
    }
    const candidate = draftCandidates.find((row) => row.id === v);
    if (!candidate) return;
    if (!candidate.available) {
      toast.error(t('localModels.runDraftUnavailable'));
      return;
    }
    void saveCapability({
      // The engine's own mode word; a file choice carries its path beside it.
      [specField.key]: candidate.kind,
      draftModel: candidate.filePath ?? null,
      ...(specField.key === 'drafting' && profileOfChoice?.mtp === 'off' ? { mtp: null } : {}),
      ...(llamaSpec ? { extraSpecTypes: null } : {}),
    });
  };
  /** A browsed/typed drafter file becomes the profile's draft file AND its
   *  mode: the backend's inspector is the authority on what the file can draft
   *  for, so a custom path never silently keeps a mode the file cannot serve. */
  const applyDraftFile = async (picked: string): Promise<boolean> => {
    if (!selectedModel || !choice) return false;
    try {
      const result = await api.inspectLocalDrafter(selectedModel.id, picked, choice.engine);
      const candidate = result.candidate;
      if (result.status !== 'ok' || !candidate || !candidate.available) {
        toast.error(result.message || t('localModels.runDraftUnavailable'));
        return false;
      }
      if (result.patch) {
        // The ENGINE names how a picked file is stored (a plugin's mode word
        // beside `draftModel`); engines that answer no patch keep llama.cpp's
        // type+path spelling the route produced.
        await saveCapability(result.patch);
        return true;
      }
      await saveCapability({ specType: candidate.kind, draftModel: candidate.filePath ?? picked, extraSpecTypes: null });
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
  const endpoint = activeRun ? `http://${activeRun.host}:${activeRun.port}${activeRun.apiPath}` : '';
  // The gateway-facing identity of the selected model — what a client actually
  // calls (`local/<name ?? repo/file>`, ADR-0044 §7). Registration rides every
  // pool rebuild (ADR-0044 §1), so this id is callable through the gateway the
  // moment the run reports ready; the raw endpoint above is debug info only
  // (dialing it bypasses routing, capture and protocol conversion).
  const gwModelId = selectedModel ? localModelGatewayId(selectedModel) : '';
  const gwBase = gatewayBaseUrl(status?.port);
  // The copyable quick-call sample. Console copy-paste snippets are sanctioned
  // non-i18n copy (same convention as ApiKeysPage's connect tabs).
  const gwCurl = `curl ${gwBase}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <API_KEY>" \\
  -d '{
    "model": "${gwModelId}",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`;

  // First-load readout: an engine that declares its eager bytes (maps
  // the pack's dense half, not the whole GGUF) names the base; everything
  // else loads the whole file. ONE display rate for both (no drift twin).
  const firstLoadMin = selectedModel
    ? Math.max(1, Math.round((declaration?.firstLoadBytes ?? selectedModel.size) / 1_073_741_824 / 1.5))
    : 0;
  const modelBudget = {
    vramBytes: pp?.vramBytes ?? plan?.resourceEstimate?.vramBytes ?? null,
    ramBytes: pp?.ramBytes ?? declaration?.ramResident?.bytes ?? null,
  };
  const resourceReading = !resourceRun && planLoading
    && modelBudget.vramBytes == null && modelBudget.ramBytes == null;
  const resourceMissingLabel = t(resourceReading ? 'localModels.runResourceReading' : 'localModels.runResourceUnknown');
  const hostUsage = hostResources(resourceMachine, modelBudget, resourceRun != null);
  // Title readout for the layer pick: the typed value, else the planner's.
  const effectiveNgl = nglPick >= 0 ? nglPick : pp?.gpuLayers ?? null;

  const liveRuns = runs.filter((r) => r.status === 'ready' || r.status === 'starting');

  if (loading) {
    return <div className="pane-section"><div className="pane-section-scroll"><div className="card">{t('common.loading')}</div></div></div>;
  }

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        {liveRuns.length > 0 && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ ...sectionTitle, color: 'var(--text-dim)' }}>
              <BrainCircuit size={13} />
              <span>{t('localModels.runLiveModels')}</span>
            </div>
            {liveRuns.map((run) => {
              const runModel = models.find((m) => m.id === run.modelId);
              const selected = run.modelId === modelId;
              return (
                <div key={run.id} className="sub-card" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', fontSize: 'var(--text-xs)' }}>
                  {runModel ? (
                    <ModelFamilyLogo name={runModel.name} repo={runModel.repo} filename={runModel.filename} metaName={runModel.meta?.name} metaArch={runModel.meta?.arch} size={22} />
                  ) : (
                    <HardDrive size={12} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />
                  )}
                  <button
                    type="button"
                    onClick={() => pickRun(run.modelId)}
                    title={t('localModels.runPickLive')}
                    style={{
                      flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      textAlign: 'left', fontFamily: 'var(--font-mono)',
                      background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                      color: selected ? 'var(--accent)' : 'var(--text-main)',
                    }}
                  >
                    {runModel ? localModelDisplayName(runModel) : run.modelId} · :{run.port}
                  </button>
                  <span style={{ color: 'var(--text-dim)', flexShrink: 0 }}>{localRunStatusLabel(run.status, t)}</span>
                  <button type="button" className="btn btn-sm btn-danger" style={{ flexShrink: 0 }} onClick={() => void stop(run)}>
                    <Square size={12} />
                    <span>{t('localModels.runStop')}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Head: model picker + manage link (the screenshot's top row). */}
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 320px', minWidth: 260 }}>
              <Combobox
                options={modelOptions}
                value={modelId}
                onChange={pickModel}
                placeholder={t('localModels.runSelectModel')}
                /* One family usually has a dozen quant files; the picker is
                   a search surface, so the filter shows from the first
                   option (the >8 threshold default is for small selects). */
                forceFilter
                style={{ height: 40 }}
              />
            </div>
            <Link to="/installed-models" className="btn btn-sm" style={{ textDecoration: 'none', flexShrink: 0 }}>
              <FolderCog size={13} />
              <span>{t('localModels.runManage')}</span>
            </Link>
          </div>
          {selectedModel && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {selectedModel.quant && <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{selectedModel.quant}</span>}
              {selectedModel.meta?.arch && <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{selectedModel.meta.arch}</span>}
              {selectedModel.meta?.moe && (
                <span className="badge" style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-violet)', borderColor: 'var(--accent-violet)' }}>MoE</span>
              )}
              {selectedModel.repo === 'local-import' ? (
                <span>{t('localModels.importedRepo')}</span>
              ) : (
                <Link
                  to={`/model-market/huggingface?repo=${encodeURIComponent(selectedModel.repo)}`}
                  style={{ color: 'var(--accent)' }}
                  title={t('localModels.openInMarket')}
                >
                  {selectedModel.repo}
                </Link>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'stretch' }}>
            {/* Left: launch options — the engine + target pick, the context
                ladder, speculative decoding and every switch the chosen engine
                actually accepts. The plan column to the right re-plans live
                from these controls. */}
            <div onChangeCapture={() => { autoSelection.current = false; setSmartSummary(null); }} style={{ flex: '1.1 1 420px', minWidth: 340, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Group 1 — WHAT gets loaded. */}
              <fieldset style={runGroup}>
                <legend style={runLegend}>
                  <Cpu size={13} />
                  <span>{t('localModels.runEngine')}</span>
                </legend>
                {/* Engine pick, two labelled axes of equal-weight chips. Row 1:
                 *  one segment per ENGINE — a multi-build engine (llm.asm:
                 *  four PTX variants + CPU) must not flood the picker with
                 *  sibling chips. Row 2: the build (target) of the picked
                 *  engine that serves this model (KV variant / CPU / a shape
                 *  component). The fixed caption above each row is what
                 *  separates the axes — not chip size. */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={runSub}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                      {recommending && <Loader2 size={13} style={{ ...SPIN, alignSelf: 'center' }} />}
                      <button type="button" aria-expanded={showRecommendations} aria-controls="launch-recommendation-details"
                        onClick={() => setShowRecommendations((open) => !open)}
                        style={{ flex: 1, minWidth: 120, display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, color: 'inherit', cursor: 'pointer', fontSize: 'var(--text-xs)', textAlign: 'left' }}>
                        {showRecommendations ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        {t('localModels.smartDetails')}
                      </button>
                      <SegGroup size="sm" optionMinWidth={56} value={recommendMode} onChange={(value) => {
                        const mode: LaunchRecommendationMode = value === 'performance' ? 'performance' : 'balanced';
                        autoSelection.current = false;
                        setRecommendMode(mode);
                        try { localStorage.setItem('ocr_local_launch_recommend_mode', mode); } catch { /* Optional UI preference. */ }
                        if (selectedModel && launchableChoices.length > 0) {
                          void runSmartSelect({ mode });
                        }
                      }} options={[
                        { value: 'balanced', label: t('localModels.smartModeBalanced') },
                        { value: 'performance', label: t('localModels.smartModePerformance') },
                      ]} />
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={recommending || !selectedModel || launchableChoices.length === 0}
                        onClick={() => void runSmartSelect()}
                        title={t('localModels.smartSelectTip')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        <Sparkles size={13} />
                        <span>{t('localModels.smartSelectBtn')}</span>
                      </button>
                      {choice && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={recommending || !selectedModel}
                          onClick={() => void runSmartSelect({ engine: choice.engine, target: choice.target })}
                          title={t('localModels.smartTuneCurrentTip')}
                        >
                          {t('localModels.smartTuneCurrent')}
                        </button>
                      )}
                    </div>
                    {smartSummary && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 'var(--text-2xs)', color: 'var(--accent)' }}>
                        <Sparkles size={11} />
                        <span>
                          {t('localModels.smartConfiguredPrefix')}
                          <strong>{smartSummary.engineName} ({smartSummary.targetLabel})</strong>
                          {engineText(smartSummary.summary ?? undefined, { t, lang }) ? ` · ${engineText(smartSummary.summary ?? undefined, { t, lang })}` : ''}
                        </span>
                      </div>
                    )}
                    {showRecommendations && <div id="launch-recommendation-details" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span style={{ fontSize: 'var(--text-xs)' }}>{t(recommendMode === 'performance'
                      ? 'localModels.smartStrategyPerformance'
                      : 'localModels.smartStrategyBalanced')}</span>
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                      {t('localModels.smartExplainer')}
                    </span>
                    {!recommending && recommendations.length === 0 && <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                      {t(rememberedChoice ? 'localModels.smartRememberedHint' : 'localModels.smartEmptyHint')}
                    </span>}
                    {recommendations.map((row, index) => {
                      const rowSummary = engineText(row.summary ?? undefined, { t, lang });
                      return (
                        <div key={`${row.engine}:${row.target}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 'var(--text-2xs)' }}>
                          <span>{index + 1}. <strong>{row.engineName}</strong> ({row.targetLabel})</span>
                          <span>≈ {row.speed === null ? '—' : `${formatSpeed(row.speed)} tok/s`}</span>
                          <span>VRAM ≈ {row.vram === null ? '—' : fmtGiB(row.vram)}</span>
                          <span>RAM ≈ {row.ram === null ? '—' : fmtGiB(row.ram)}</span>
                          {row.disk && <span style={{ color: 'var(--accent-amber)' }}>{t('localModels.smartDiskStreaming')}</span>}
                          {rowSummary && <span style={{ color: 'var(--text-dim)' }}>· {rowSummary}</span>}
                          {!row.usable && <span style={{ color: 'var(--accent-rose)' }}>{row.error || t('localModels.smartUnavailable')}</span>}
                          {row.usable && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ minHeight: 0, padding: '1px 7px', fontSize: 'var(--text-2xs)', marginLeft: 'auto' }}
                              disabled={recommending}
                              onClick={() => void runSmartSelect({ engine: row.engine, target: row.target })}
                            >
                              {t('localModels.smartApply')}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    </div>}
                  </div>
                  {launchableChoices.length > 0 ? (
                    <>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 1 }}>
                        <span style={runAxisLabel}>{t('localModels.runEngineLabel')}</span>
                        <SegGroup
                          size="md"
                          wrap
                          value={choice?.engine ?? ''}
                          onChange={pickEngine}
                          options={engineGroups.map((g) => ({
                            value: g.engine,
                            label: g.engineName,
                            icon: <EngineLogo logo={g.engineLogo} size={16} />,
                          }))}
                        />
                      </div>
                      {choiceGroup && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 1 }}>
                          <span style={runAxisLabel}>{t('localModels.runBuildTarget')}</span>
                          <SegGroup
                            size="md"
                            wrap
                            value={choice?.target ?? ''}
                            onChange={pickTarget}
                            options={choiceGroup.choices.map((c) => ({
                              value: c.target,
                              label: c.targetLabel,
                              title: c.component ?? (c.backend === 'cpu' ? 'CPU' : 'GPU'),
                            }))}
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                      <span>
                        {t('localModels.runNoEngine')}{' '}
                        <Link to="/local-engines" style={{ color: 'var(--accent)' }}>{t('localModels.runGoEngines')}</Link>
                      </span>
                    </div>
                  )}
                  {/* Blocked engines COLLAPSE by default (operator request): the
                      refusal rows are information, not controls, and the picker
                      above is the decision this group is about. One toggle row
                      carries the count; expanding shows EVERY blocked engine —
                      the reason plus, where this page can clear it, the action
                      (add profile / build the pack). */}
                  {blockedEngines.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
                      <button
                        type="button"
                        onClick={() => setShowBlocked((prev) => !prev)}
                        style={{
                          background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                          color: 'var(--text-dim)', fontSize: 'var(--text-2xs)', fontFamily: 'inherit',
                          display: 'inline-flex', alignItems: 'center', gap: 5, alignSelf: 'flex-start',
                        }}
                      >
                        {showBlocked ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        <AlertTriangle size={11} style={{ color: 'var(--accent-amber)' }} />
                        <span>{t('localModels.runBlockedCount', { count: blockedEngines.length })}</span>
                      </button>
                      {showBlocked && blockedEngines.map((engine) => {
                        const refusal = engineRefusal(engine, engine.id, t, lang);
                        return (
                        <div
                          key={engine.id}
                          style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <span className="badge" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-2xs)', opacity: 0.7 }}>
                            <EngineLogo logo={engine.logo} size={14} />
                            {engine.name}
                          </span>
                          <span style={{ flex: '1 1 220px', minWidth: 0 }}>
                            {engine.notInstalled ? t('localModels.engineNotInstalled') : refusal?.message ?? engine.reason}
                          </span>
                          {engine.notInstalled ? (
                            <Link
                              to={`/local-engines#engine-card-${encodeURIComponent(engine.id)}`}
                              title={t('localModels.engineNotInstalled')}
                              style={{ color: 'var(--accent)', fontSize: 'inherit', flexShrink: 0, textDecoration: 'none' }}
                            >
                              {t('localModels.runGoEngines')}
                            </Link>
                          ) : refusal?.jump && (
                            <Link
                              to={refusal.jump.to}
                              title={refusal.jump.hint}
                              style={{ color: 'var(--accent)', fontSize: 'inherit', flexShrink: 0, textDecoration: 'none' }}
                            >
                              {refusal.jump.label}
                            </Link>
                          )}
                          {engine.needsSetup && (
                            <button
                              type="button"
                              onClick={() => setShowAdvanced(true)}
                              style={{
                                background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                                color: 'var(--accent)', fontSize: 'inherit', fontFamily: 'inherit', flexShrink: 0,
                              }}
                            >
                              {t('localModels.runAddProfile')}
                            </button>
                          )}
                          {engine.buildable && (
                            activeBuild && activeBuild.engine === engine.id ? (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--accent)', flexShrink: 0 }}>
                                <Loader2 size={11} style={SPIN} />
                                {t('localModels.runBuilding')}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void buildAndRun(engine.id)}
                                style={{
                                  background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                                  color: 'var(--accent)', fontSize: 'inherit', fontFamily: 'inherit', flexShrink: 0,
                                  display: 'inline-flex', alignItems: 'center', gap: 4,
                                }}
                              >
                                <Hammer size={11} />
                                {t('localModels.runBuild')}
                              </button>
                            )
                          )}
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </fieldset>

              {/* Group 2 — WHAT IT COSTS. The ctx ladder, the resource mode and
                  the layer split are the three inputs the plan column's GPU /
                  RAM bars are computed from, so they share one frame: the plan
                  on the right is literally this group resolved. */}
              {showResourceGroup && (
              <fieldset style={runGroup}>
                <legend style={runLegend}>
                  <Gauge size={13} />
                  <span>{t('localModels.runGroupResources')}</span>
                </legend>
                {/* Context ladder. Offered only to a launch that reads it:
                    `accepts.ctx === false` means the engine resolves the window
                    itself, so a picker here would be a number the launch
                    ignores (and `/plan` answers the launch's own ctx). */}
                {showCtxLadder && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={sectionTitle}>
                    <span>{t('localModels.runCtxTitle', { n: effectiveCtx > 0 ? fmtCtxK(effectiveCtx) : '—' })}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {/* Same metrics as the engine SegGroup (md): 5px/12px padding,
                     *  text-sm — one shared control height across both rows. The
                     *  .btn-sm min-height (30px) made these read taller than the
                     *  engine pills they sit under. */}
                    <button
                      type="button"
                      className={ctxPick === 0 ? 'btn btn-primary' : 'btn'}
                      style={{ minHeight: 0, padding: '5px 12px', fontSize: 'var(--text-sm)' }}
                      onClick={() => setCtxPick(0)}
                    >
                      {t('localModels.runCtxAuto')}
                    </button>
                    {displayedCtxSteps.map((step) => (
                      <button
                        key={step}
                        type="button"
                        disabled={ctxCeiling > 0 && step > ctxCeiling}
                        className={ctxPick === step ? 'btn btn-primary' : 'btn'}
                        title={!ctxSteps.includes(step) ? t('localModels.runCtxMeasured') : undefined}
                        style={{ minHeight: 0, padding: '5px 12px', fontSize: 'var(--text-sm)' }}
                        onClick={() => setCtxPick(step)}
                      >
                        {fmtCtxK(step)}
                      </button>
                    ))}
                  </div>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runCtxHint')}</span>
                </div>
                )}

                {/* Resource mode — the planner's budget switch, or an engine that
                    maps the switch to its own flags (pool workers / VRAM
                    reserve / RAM to keep free). An engine-owned placement that
                    does NOT map it budgets itself, so there is nothing to offer
                    (ADR-0044 §5). */}
                {showResourceMode && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={sectionTitle}>
                      <Gauge size={13} />
                      <span>{t('localModels.runResources')}</span>
                    </div>
                    <SegGroup
                      size="md"
                      wrap
                      value={headroom ? 'room' : 'perf'}
                      onChange={(v) => setHeadroom(v === 'room')}
                      options={[
                        { value: 'room', label: t('localModels.runResourcesBalanced') },
                        { value: 'perf', label: t('localModels.runResourcesPerf') },
                      ]}
                    />
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runResourcesHint')}</span>
                  </div>
                )}

                {/* GPU layer count — only an engine that takes `-ngl` has one: a
                    cpu build never layers, and an engine-owned placement
                    (its `--expert-cache`) has no layer knob at all
                    (ADR-0044 §5 / ADR-0045). */}
                {showLayerPick && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={sectionTitle}>
                      <span>{t('localModels.runNglTitle', { n: effectiveNgl != null ? String(effectiveNgl) : '—' })}</span>
                    </div>
                    {/* ONE frame for the pair: Auto is the field's "empty" state and the
                        number is its value, so they share a control rather than sitting
                        side by side as a badge and a box of two different heights. Both
                        halves use ONE type size: the field's — a smaller label next to the
                        value reads as misaligned even when both are box-centered. */}
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <div className="input-group" style={{ height: 32, alignItems: 'stretch' }}>
                        <button
                          type="button"
                          aria-pressed={nglPick < 0}
                          style={{
                            display: 'inline-flex', alignItems: 'center', padding: '0 12px', minHeight: 0,
                            borderRadius: 0, border: 'none', fontSize: 'var(--text-sm)',
                            fontFamily: 'inherit', fontWeight: 'var(--font-semibold)',
                            background: nglPick < 0 ? 'var(--btn-primary-bg)' : 'transparent',
                            color: nglPick < 0 ? 'var(--btn-primary-text)' : 'var(--text-dim)',
                            cursor: 'pointer',
                          }}
                          onClick={() => setNglPick(-1)}
                        >
                          {t('localModels.runCtxAuto')}
                        </button>
                        <input
                          className="input"
                          type="number"
                          min={0}
                          aria-label={t('localModels.runNglTitle', { n: effectiveNgl != null ? String(effectiveNgl) : '—' })}
                          {...(pp?.layers ? { max: pp.layers, placeholder: `0-${pp.layers}` } : { placeholder: '0' })}
                          value={nglPick >= 0 ? nglPick : ''}
                          onChange={(e) => {
                            const raw = e.target.value;
                            if (raw === '') {
                              setNglPick(-1);
                              return;
                            }
                            const n = Math.floor(Number(raw));
                            if (!Number.isFinite(n) || n < 0) return;
                            setNglPick(pp?.layers ? Math.min(pp.layers, n) : n);
                          }}
                          /* Keep `.input`'s own vertical symmetry (7px top/bottom): a
                             fixed-height frame plus `align-self: stretch` gives the value a
                             real content box, so the glyphs center the same way they do in
                             every other `.input` on the page. `minHeight: 0` cancels the
                             shell's 36px minimum — inside this 32px frame it overflows and
                             the clipped glyphs sit a few pixels below the Auto label. */
                          style={{ width: 96, minHeight: 0, boxSizing: 'border-box', padding: '7px 10px', fontSize: 'var(--text-sm)', border: 'none', borderRadius: 0, background: 'transparent', alignSelf: 'stretch' }}
                        />
                      </div>
                      {pp?.layers != null && pp.layers > 0 && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                          {t('localModels.runNglTotal', { n: pp.layers })}
                        </span>
                      )}
                    </div>
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runNglHint')}</span>
                  </div>
                )}
              </fieldset>
              )}

              {/* Group 3 — WHAT IT CAN DO: the model-level features and the
                  engine-level switches. One frame, because these are all
                  "capabilities of this launch" rather than numbers the plan
                  resolves. */}
              <fieldset style={runGroup}>
                <legend style={runLegend}>
                  <Zap size={13} />
                  <span>{t('localModels.runGroupOptions')}</span>
                </legend>

                {/* Speculative draft. Empty = Auto (both engines). The picker
                    only lists what this machine can run once draftMatch exists.
                    Collapsible: the header states what WILL run (auto included)
                    and warns when the pick needs a file that is not there, so a
                    collapsed block never hides a launch blocker. The knobs for
                    the picked type live in the advanced drawer, which the plan
                    narrows to the rows that type actually reads. */}
                {specField && (
                  <div style={runSub}>
                    <div style={sectionTitle}>
                      <button
                        type="button"
                        onClick={() => setShowSpec((v) => !v)}
                        aria-expanded={showSpec}
                        title={t('localModels.runSpecToggle')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit' }}
                      >
                        {showSpec ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <BrainCircuit size={13} />
                        <span>{t('localModels.runSpec')}</span>
                      </button>
                      <InfoTip text={engineText(specField.hint, { t, lang }) ?? t('localModels.runSpecHint')} />
                      {!showSpec && (
                        <span
                          className="badge"
                          style={{
                            fontSize: 'var(--text-2xs)',
                            color: effectiveSpec === 'off' ? 'var(--text-dim)' : 'var(--accent)',
                            borderColor: effectiveSpec === 'off' ? undefined : 'var(--accent)',
                          }}
                        >
                          {effectiveSpec === 'off'
                            ? t('localModels.runSpecOff')
                            : effectiveSpec
                              ? t('localModels.runSpecAutoUsing', { name: specOptionLabel(effectiveSpec) })
                              : scanDriven
                                ? t('localModels.runDraftAutoNone')
                                : t('localModels.runSpecAuto')}
                        </span>
                      )}
                      {!showSpec && specNeedsModel && pairedDraftPath && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {draftFileLabel(pairedDraftPath)}
                        </span>
                      )}
                      {!showSpec && specNeedsModel && !pairedDraftPath && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-rose)' }}>{t('localModels.runSpecNoFile')}</span>
                      )}
                      {showSpec && autoPick && specValue === '' && (
                        <span className="badge" style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent)', borderColor: 'var(--accent)' }}>
                          {t('localModels.runSpecAutoUsing', { name: specOptionLabel(autoPick.kind) })}
                        </span>
                      )}
                      <span style={{ flex: 1 }} />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={detectingDrafts}
                        title={t('localModels.runSpecDetect')}
                        onClick={() => {
                          setDetectingDrafts(true);
                          void api.detectModelCompanions()
                            .then((result) => setModels(result.models))
                            .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)))
                            .finally(() => setDetectingDrafts(false));
                        }}
                      >
                        {detectingDrafts ? <Loader2 size={12} style={SPIN} /> : null}
                        <span>{selectedModel?.draftMatch ? t('localModels.runSpecRescan') : t('localModels.runSpecDetect')}</span>
                      </button>
                    </div>
                    {showSpec && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <Combobox value={specValue} onChange={onSpecChange} options={specOptions} />
                        {/* Step two, and only when step one reads weights: MTP (heads in
                            the main GGUF), the n-gram variants and `off` read no file,
                            so the row does not exist for them. One file serves every
                            selected weight-reading type — llama.cpp takes one `-md`. */}
                        {specNeedsModel && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 500 }}>
                              {t('localModels.runDraftModel')}
                            </span>
                            {pairedDraftPath && !editDraftPath ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                                  {t('localModels.runDraftPaired', { name: draftFileLabel(pairedDraftPath) })}
                                </span>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ minHeight: 0, padding: '2px 8px', fontSize: 'var(--text-2xs)' }}
                                  onClick={() => setEditDraftPath(true)}
                                >
                                  {t('localModels.runDraftEditPath')}
                                </button>
                              </div>
                            ) : (
                              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                                <input
                                  className="input"
                                  key={`${choice?.engine ?? ''}:${selectedModel?.id ?? ''}:${pairedDraftPath}`}
                                  defaultValue={pairedDraftPath}
                                  placeholder="…/draft.gguf"
                                  spellCheck={false}
                                  onBlur={(e) => {
                                    const next = e.target.value.trim();
                                    if (next === storedDraftModel || (!storedDraftModel && next === pairedDraftPath)) {
                                      if (pairedDraftPath) setEditDraftPath(false);
                                      return;
                                    }
                                    if (!next) {
                                      void saveCapability({ draftModel: null });
                                      return;
                                    }
                                    void applyDraftFile(next).then((ok) => {
                                      if (ok) setEditDraftPath(false);
                                    });
                                  }}
                                  style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', flex: 1, minWidth: 0 }}
                                />
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ flexShrink: 0, placeContent: 'center' }}
                                  title={t('localModels.browse')}
                                  onClick={() => setPathPicker({
                                    field: 'draftModel',
                                    path: pairedDraftPath || selectedModel?.filePath || '',
                                  })}
                                >
                                  <FolderOpen size={13} />
                                </button>
                              </div>
                            )}
                            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runDraftModelHint')}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Vision sidecar — same capability-driven rule as the draft.
                    An engine that pairs its projector by its own scan (the
                    launch reads no projector input) gets a read-only status
                    row: the file the scan will pair, or that none exists. */}
                {(activeAccepts?.vision || offersProjectorPath || projectorScanOnly) && (
                  <div style={runSub}>
                    <div style={sectionTitle}>
                      <ImageIcon size={13} />
                      <span>{t('localModels.runVision')}</span>
                    </div>
                    {projectorScanOnly ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span
                          title={autoProjectorPath || undefined}
                          style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        >
                          {autoProjectorPath
                            ? t('localModels.runMmprojAutoUsing', { name: draftFileLabel(autoProjectorPath) })
                            : t('localModels.runMmprojAutoNone')}
                        </span>
                        <InfoTip text={t('localModels.runMmprojReadOnlyHint')} />
                      </div>
                    ) : (
                      <>
                        <ToggleRow
                          label={t('localModels.runVisionLabel')}
                          hint={t('localModels.runVisionHint')}
                          on={!visionOff}
                          onChange={(on) => void saveCapability({ mmproj: on ? null : 'off' })}
                        />
                        {!visionOff && offersProjectorPath && (
                          <>
                            <Combobox
                              value={storedProjectorId}
                              onChange={onProjectorChange}
                              options={projectorOptions}
                              placeholder={t('localModels.runMmprojPath')}
                            />
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              {!storedProjector && shownProjector && (
                                <span
                                  title={shownProjector}
                                  style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                  {t('localModels.runMmprojAutoUsing', { name: draftFileLabel(shownProjector) })}
                                </span>
                              )}
                              <InfoTip text={t('localModels.runMmprojHint')} />
                            </div>
                          </>
                        )}
                        {!visionOff && !offersProjectorPath && (
                          // A role-file family has no path row: the engine pairs
                          // its PINNED projector itself. The readout still names
                          // the file (or that none is on disk), so an "on"
                          // switch over a missing pack never reads as text-only
                          // by surprise.
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span
                              title={autoProjectorPath || undefined}
                              style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            >
                              {autoProjectorPath
                                ? t('localModels.runMmprojAutoUsing', { name: draftFileLabel(autoProjectorPath) })
                                : t('localModels.runMmprojAutoNone')}
                            </span>
                            <InfoTip text={t('localModels.runMmprojReadOnlyHint')} />
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Inference speed & stability — the two shared controls whose
                    value reaches the argv of every engine: the KV cache type
                    (`kv`) and crash restart. An engine that does not read the
                    KV boolean never gets a switch that changes nothing; it
                    sees only the restart row (ADR-0043 preview ≠ launch). */}
                <div style={runSub}>
                  {activeAccepts?.kv === false ? (
                    <ToggleRow label={t('localModels.runAutoRestart')} on={autoRestart} onChange={setAutoRestart} />
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowAccel((v) => !v)}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left' }}
                      >
                        <Zap size={13} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />
                        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>{t('localModels.runAccel')}</span>
                        {showAccel ? <ChevronDown size={13} style={{ color: 'var(--text-dim)' }} /> : <ChevronRight size={13} style={{ color: 'var(--text-dim)' }} />}
                      </button>
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                        {t('localModels.runAccelSummary', {
                          kv: kvQ8 ? 'Q8' : 'F16',
                          rs: autoRestart ? t('localModels.runToggleOn') : t('localModels.runToggleOff'),
                        })}
                      </span>
                      {showAccel && (
                        /* The expanded switches stay plain (no inset of their
                           own): they live INSIDE the accel panel's tint, and a
                           second frame there would double the chrome. */
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 2 }}>
                          <ToggleRow label={t('localModels.runKvQ8')} hint={t('localModels.runKvQ8Hint')} on={kvQ8} onChange={setKvQ8} />
                          <ToggleRow label={t('localModels.runAutoRestart')} on={autoRestart} onChange={setAutoRestart} />
                        </div>
                      )}
                    </>
                  )}
                </div>
              </fieldset>

              {/* Advanced: launch arguments — ONE drawer for every engine. It shows
                  the rows that engine actually takes, from the engine's own
                  descriptor; ctx / KV / extra args / host stay the shared
                  controls above and are never duplicated here. The trigger sits
                  OUTSIDE the group above: a drawer's own frame appears only once
                  it is open, so folding the trigger into a group would promise a
                  body the operator has not asked to see. Shut by default — the
                  engine fills these in, so only an override is worth the height —
                  and while shut its header carries that override in one line. */}
              {/* The drawer STRETCHES to the column: its card carries the shared
                  extra-arguments field, which is a full-width input. Only the
                  trigger hugs its own text (alignSelf below), so a profile with
                  no fields (an engine that derives every launch input) still
                  leaves a card as wide as the groups above it. */}
              {profileEngine?.runtime?.profile && selectedModel && profileGroups.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, maxWidth: '100%' }}>
                  <button
                    type="button"
                    onClick={() => setShowAdvanced((v) => !v)}
                    aria-expanded={showAdvanced}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)', fontSize: 'var(--text-xs)', alignSelf: 'flex-start' }}
                  >
                    {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{t('localModels.runAdvanced')}</span>
                    {/* "Unset" is no longer a warning: the engine derives its own
                        launch inputs, so an empty profile is the normal case and
                        only a real override is worth a chip (ADR-0045 §8). */}
                    {hasEngineProfile(selectedModel, profileEngine.id) && (
                      <span className="badge badge-success" style={{ fontSize: 'var(--text-2xs)' }}>
                        {t('localModels.engineProfileConfigured')}
                      </span>
                    )}
                  </button>
                  {showAdvanced && (
                    <div className="sub-card" style={{ padding: '10px 14px' }}>
                      <EngineProfileFields
                        model={selectedModel}
                        engine={profileEngine.id}
                        engineName={profileEngine.name}
                        intro={engineText(profileEngine.runtime.profile.intro, { t, lang }) ?? ''}
                        groups={profileGroups}
                        onSaved={(updated) => {
                          // The saved record carries the re-derived meta (the
                          // engine lands in `runnable`), so picker and plan
                          // refresh from one row.
                          setModels((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
                          // A saved profile can change the ROWS this launch reads
                          // (a new draft type brings its own knobs), so the plan
                          // is re-asked for its narrowed form.
                          setPlanNonce((n) => n + 1);
                          // Configured in order to RUN it: land the picker there
                          // instead of making them hunt for the now-unblocked row.
                          if (updated.meta?.runnable.includes(profileEngine.id)) {
                            const install = profileEngine.installs[0];
                            if (install) setEnginePick(`${profileEngine.id}:${install.target}`);
                          }
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

            </div>

            {/* Right: this computer and the layered placement plan — what the
                launch would actually spend and produce. The machine card opens
                on the free bars and collapses to one line; free memory never
                rewrites the plan, and the bars are the launch itself (`-ngl`,
                `-c`). The action tail sits here too: Tune (which measures the
                very plan shown above and stores the fastest candidate) and the
                start/stop control with the live run's counters, so the column
                that answers "what will happen" is also the one that starts it. */}
            <div style={{ flex: '1 1 380px', minWidth: 320, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* Opens on the free bars. Collapsed leaves a GPU chip and a RAM chip. */}
              <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: showMachine ? '10px 14px' : '8px 14px' }}>
                <button
                  type="button"
                  onClick={() => setShowMachine((v) => !v)}
                  style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left' }}
                >
                  <span style={{ ...sectionTitle, flexShrink: 0 }}>
                    {showMachine ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <HardDrive size={13} />
                    <span>{t('localModels.runMachine')}</span>
                  </span>
                  {!showMachine && vramChip && (
                    <span title={t('localModels.runGpuLabel')} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 400, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                      <Microchip size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                      {vramChip}
                    </span>
                  )}
                  {!showMachine && ramChip && (
                    <span title={t('localModels.runRamLabel')} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 400, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                      <MemoryStick size={13} style={{ color: 'var(--accent-emerald)', flexShrink: 0 }} />
                      {ramChip}
                    </span>
                  )}
                </button>
                {showMachine && (
                  <>
                    {machineIdentity && (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{machineIdentity}</span>
                    )}
                  </>
                )}
                {/* What THIS launch would spend, in the planner's own numbers. */}
                {pp && (
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {pp.backend === 'cpu'
                      ? t('localModels.runMachineUseCpu', { ram: fmtGiB(pp.ramBytes) })
                      : t('localModels.runMachineUse', { vram: fmtGiB(pp.vramBytes), ram: fmtGiB(pp.ramBytes) })}
                  </span>
                )}
                {/* The drafter is a second model on the same device: name its
                    cost instead of folding it into the total, and surface the
                    engine's own reason it would not load. */}
                {plan?.draft && (
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {pp && pp.backend !== 'cpu' && plan.draft.vramBytes > 0
                      ? t('localModels.runDraftFootprint', { name: plan.draft.name, vram: fmtGiB(plan.draft.vramBytes) })
                      : t('localModels.runDraftFootprintRam', { name: plan.draft.name, bytes: fmtGiB(plan.draft.bytes) })}
                  </span>
                )}
                {plan?.draft?.problem && (
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-rose)', lineHeight: 'var(--leading-normal)' }}>
                    {plan.draft.problem}
                  </span>
                )}
                {selectedModel && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                      <span style={{ flexShrink: 0 }}>{t('localModels.runModelFiles')}</span>
                      <code style={{ fontFamily: 'var(--font-mono)', minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {dirOf(selectedModel.filePath)}
                      </code>
                      {plan?.storage && plan.storage.media !== 'unknown' && (
                        <span
                          className="badge"
                          title={[plan.storage.mount, plan.storage.device].filter(Boolean).join(' · ') || undefined}
                          style={{
                            flexShrink: 0,
                            fontSize: 'var(--text-2xs)',
                            ...(plan.storage.media === 'hdd' || plan.storage.media === 'network'
                              ? { color: 'var(--accent-amber)', borderColor: 'var(--accent-amber)' }
                              : {}),
                          }}
                        >
                          {plan.storage.media === 'ssd'
                            ? `${plan.storage.bus === 'nvme' ? 'NVMe ' : plan.storage.bus === 'sata' ? 'SATA ' : ''}${t('localModels.runStorageSsd')}`
                            : plan.storage.media === 'hdd'
                              ? t('localModels.runStorageHdd')
                              : t('localModels.runStorageNetwork')}
                        </span>
                      )}
                    </div>
                    {plan?.storage && (plan.storage.media === 'hdd' || plan.storage.media === 'network') && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 6,
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'rgba(217, 119, 6, 0.1)',
                          color: 'var(--accent-amber)',
                          fontSize: 'var(--text-2xs)',
                          lineHeight: 'var(--leading-normal)',
                        }}
                      >
                        <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                        <span>
                          {t(
                            plan.storage.media === 'hdd' ? 'localModels.runStorageHddWarn' : 'localModels.runStorageNetworkWarn',
                            { target: [plan.storage.mount, plan.storage.device].filter(Boolean).join(' · ') || dirOf(selectedModel.filePath) },
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* One scope: projected host pressure before launch, actual host
                  usage while running. Model contribution is secondary detail. */}
              <div className="sub-card" data-resource-mode={resourceRun ? 'live' : 'estimate'} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <span style={{ fontSize: 'var(--text-base)', fontWeight: 700 }}>{t(resourceRun ? 'localModels.runResourceLive' : 'localModels.runResourceBudget')}</span>
                {resourceRun && resourceRun.requestDefaults?.temperature != null && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 'var(--text-sm)' }}>
                    <span>{t('localModels.runDefaultTemperature')}：<strong>{resourceRun.requestDefaults.temperature}</strong> · {engines?.engines.find(engine => engine.id === resourceRun.engine)?.name ?? resourceRun.engine}</span>
                    <button type="button" className="btn btn-sm" onClick={() => { pickRun(resourceRun.modelId); setShowAdvanced(true); }}>{t('common.edit')}</button>
                  </div>
                )}
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t(resourceRun ? 'localModels.runHostLiveHint' : 'localModels.runHostEstimateHint')}</span>
                {!resourceRun && planError && <span style={{ color: 'var(--accent-rose)' }}>{planError}</span>}
                <PlanBar plain label={t('localModels.runGpuLabel')}
                  used={hostUsage.vramBytes != null && hostUsage.vramTotal ? `${resourceRun ? '' : '≈ '}${fmtGiB(hostUsage.vramBytes)} / ${fmtGiB(hostUsage.vramTotal)}` : resourceMissingLabel}
                  detail={!resourceRun && hostUsage.baselineVram != null ? `${fmtGiB(hostUsage.baselineVram)} + ${modelBudget.vramBytes != null ? '≈ ' + fmtGiB(modelBudget.vramBytes) : resourceReading ? t('localModels.runResourceReading') : '?'}` : undefined}
                  ratio={hostUsage.vramBytes != null && hostUsage.vramTotal ? hostUsage.vramBytes / hostUsage.vramTotal : null} />
                <PlanBar plain label={t('localModels.runRamLabel')}
                  used={hostUsage.ramBytes != null && hostUsage.ramTotal ? `${resourceRun ? '' : '≈ '}${fmtGiB(hostUsage.ramBytes)} / ${fmtGiB(hostUsage.ramTotal)}` : resourceMissingLabel}
                  detail={!resourceRun && hostUsage.baselineRam != null ? `${fmtGiB(hostUsage.baselineRam)} + ${modelBudget.ramBytes != null ? '≈ ' + fmtGiB(modelBudget.ramBytes) : resourceReading ? t('localModels.runResourceReading') : '?'}` : undefined}
                  ratio={hostUsage.ramBytes != null && hostUsage.ramTotal ? hostUsage.ramBytes / hostUsage.ramTotal : null} />
                <details style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  <summary style={{ cursor: 'pointer' }}>{t('localModels.runModelContribution')}</summary>
                  <div>{t('localModels.runGpuLabel')}: {(resourceRun ? liveResources.vramBytes : modelBudget.vramBytes) != null ? (resourceRun ? '' : '≈ ') + fmtGiB((resourceRun ? liveResources.vramBytes : modelBudget.vramBytes)!) : resourceMissingLabel}</div>
                  <div>{t('localModels.runRamLabel')}: {(resourceRun ? liveResources.ramBytes : modelBudget.ramBytes) != null ? (resourceRun ? '' : '≈ ') + fmtGiB((resourceRun ? liveResources.ramBytes : modelBudget.ramBytes)!) : resourceMissingLabel}</div>
                  <div>{resourceRun ? t('localModels.runResourceRss') : resourceReading ? t('localModels.runResourceReading') : engineText(plan?.resourceEstimate?.detail, { t, lang })}</div>
                </details>
              </div>

              {/* Per-launch raw CLI flags sit right above the command preview so
                  operators can immediately see appended flags in the generated
                  command without mixing them with persisted profile fields. */}
              <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '10px 14px' }}>
                <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)' }}>{t('localModels.runExtraArgs')}</span>
                <input
                  className="input"
                  value={extraArgs}
                  onChange={(e) => setExtraArgs(e.target.value)}
                  placeholder="--no-warmup --prio 2"
                  spellCheck={false}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}
                />
              </div>

              {/* The full command this launch will spawn, for every engine —
                  built by the runner's own plan path (ADR-0045), so what is
                  shown is exactly what Start executes. This panel stays ONE
                  line: the header clips the first argv and opens everything in
                  a dialog, where a long command line (and a generated
                  config) can be read at full width or maximized instead of
                  scrolling inside a short box. An engine that owns placement
                  also declares its capability chips here. */}
              {(launchCommand || plan?.commandError || declaration) && (
                <div
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 6,
                    padding: '10px 12px', borderRadius: 8,
                    border: '1px dashed var(--divider)', background: 'transparent',
                    fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 1.6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => setShowCommand(true)}
                      disabled={!launchCommand}
                      title={launchCommand ? t('localModels.runCommandHint') : undefined}
                      style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1, background: 'none', border: 'none', padding: 0, cursor: launchCommand ? 'pointer' : 'default', textAlign: 'left', color: 'inherit' }}
                    >
                      <Terminal size={13} style={{ flexShrink: 0, color: 'var(--text-dim)' }} />
                      <span style={{ ...sectionTitle, fontSize: 'var(--text-xs)', flexShrink: 0 }}>{t('localModels.runCommandTitle')}</span>
                      {launchCommand && (
                        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                          {commandLineOf(launchCommand.processes[0]?.cmd ?? '', launchCommand.processes[0]?.args ?? [])}
                        </span>
                      )}
                    </button>
                    {launchCommand && (
                      <button
                        className="btn btn-sm"
                        style={{ flexShrink: 0, minHeight: 0, padding: '2px 8px' }}
                        onClick={() => void copy(commandText)}
                      >
                        <Copy size={11} />
                        <span>{t('localModels.runCopy')}</span>
                      </button>
                    )}
                  </div>
                  {plan?.commandError ? (
                    <div style={{ color: 'var(--accent-amber)' }}>{plan.commandError}</div>
                  ) : null}
                  {declaration && declaration.features.length > 0 && (
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      {declaration.features.map((feature) => (
                        <span key={feature.label} style={{ color: feature.on ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
                          {feature.on ? '✓' : '·'} {feature.label}
                        </span>
                      ))}
                    </div>
                  )}
                  {declaration?.warnings && declaration.warnings.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {declaration.warnings.map((warning) => (
                        <div
                          key={warning.code}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 6,
                            padding: '6px 8px',
                            borderRadius: 6,
                            background: warning.severity === 'warning' ? 'rgba(217, 119, 6, 0.1)' : 'rgba(59, 130, 246, 0.08)',
                            color: warning.severity === 'warning' ? 'var(--accent-amber)' : 'var(--text-dim)',
                            fontSize: 'var(--text-2xs)',
                            lineHeight: 'var(--leading-normal)',
                          }}
                        >
                          <AlertTriangle
                            size={12}
                            style={{ flexShrink: 0, marginTop: 2, color: warning.severity === 'warning' ? 'var(--accent-amber)' : 'var(--accent)' }}
                          />
                          <span>{engineText(warning.message, { t, lang })}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* The plan's own output: how fast this launch should run and how
                  long the first load takes. The speed number is bandwidth only
                  — draft acceleration never changes it (use Measure). */}
              <div style={{ display: 'flex', gap: 10 }}>
                <div className="sub-card" style={{ flex: 1, padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    {plan?.benchmark ? t('localModels.runMeasuredSpeed') : t('localModels.runEstSpeed')}
                  </span>
                  <span style={{ fontSize: 'var(--text-base)', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                    {plan?.benchmark
                      ? plan.benchmark.stddev !== undefined
                        ? t('localModels.runTuneReading', { n: String(plan.benchmark.tokPerSec), spread: String(plan.benchmark.stddev) })
                        : `${plan.benchmark.tokPerSec} tok/s`
                      : pp
                        ? t('localModels.estSpeed', { n: pp.estTokPerSec })
                        : declaration?.estTokPerSec != null
                          ? t('localModels.estSpeed', { n: declaration.estTokPerSec })
                          : '—'}
                  </span>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    {plan?.benchmark
                      ? t('localModels.runMeasuredSpeedNote', { ctx: plan.benchmark.ctx })
                      : t(drafterPossible ? 'localModels.runEstSpeedNote' : 'localModels.runEstSpeedNoDraft')}
                  </span>
                  {/* An engine-owned resident set that does not fit is the
                      single fact that changes what this number MEANS: experts
                      come off the drive instead of RAM. Say it here — the card
                      colors the count, this says why. */}
                  {!plan?.benchmark && declaration?.ramResident && !declaration.ramResident.fits && (
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                      {t('localModels.runEstSpeedDiskNote', {
                        need: (declaration.ramResident.bytes / 1_073_741_824).toFixed(1),
                        free: (declaration.ramResident.availableBytes / 1_073_741_824).toFixed(1),
                      })}
                    </span>
                  )}
                </div>
                <div className="sub-card" style={{ flex: 1, padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runFirstLoad')}</span>
                  <span style={{ fontSize: 'var(--text-base)', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                    {t('localModels.runFirstLoadValue', { n: firstLoadMin })}
                  </span>
                </div>
              </div>

              {/* Tune: tries a few measured launches and keeps the fastest. A
                  full-width row, not a chip — it reloads the model per
                  candidate, so its cost has to be legible before the click. */}
              {selectedModel && choice && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {canSearchDrafting && (
                    <div className="sub-card" style={{ padding: '8px 12px' }}>
                      <ToggleRow
                        label={t('localModels.runTuneAxisDrafting')}
                        hint={t('localModels.runTuneAxisDraftingHint')}
                        on={tuneDrafting}
                        onChange={setTuneDrafting}
                        disabled={tuning}
                      />
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      style={{ flex: 1, justifyContent: 'center', minHeight: 34, padding: '8px 12px', fontSize: 'var(--text-base)', fontWeight: 'var(--font-semibold)' }}
                      disabled={tuning}
                      title={t('localModels.runTuneHint')}
                      onClick={() => void tuneModel()}
                    >
                      {tuning ? <Loader2 size={14} style={SPIN} /> : <Gauge size={14} />}
                      <span>{t('localModels.runTune')}</span>
                    </button>
                    {tuning && tuneJobId && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ flexShrink: 0, minHeight: 34 }}
                        title={t('common.cancel')}
                        onClick={() => void cancelTune()}
                      >
                        <Square size={12} />
                        <span>{t('common.cancel')}</span>
                      </button>
                    )}
                  </div>
                  {tuning && tuneStage ? (
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{tuneStage}</span>
                  ) : tuneNote ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                      <span className="badge badge-success" style={{ fontSize: 'var(--text-2xs)', fontVariantNumeric: 'tabular-nums' }}>{tuneNote}</span>
                      <span>{tunePersisted ? t('localModels.runTuneSaved') : t('localModels.runTuneMeasuredNote')}</span>
                    </span>
                  ) : (
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runTuneShort')}</span>
                  )}
                  {/* The measurements the winner was picked from. A tune that
                      shows only "X tok/s" asks to be trusted; the full set lets
                      the operator see whether the winner actually stood out or
                      won a tie. Simple rows, no scrolling table. */}
                  {!tuning && tuneRows.length > 0 && (
                    <div className="sub-card" style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runTuneCandidates')}</span>
                      {tuneRows.map((row, index) => {
                        const winner = tuneBest !== null
                          && row.ctx === tuneBest.ctx
                          && row.headroom === tuneBest.headroom
                          && row.drafting === tuneBest.drafting
                          && JSON.stringify(row.patch ?? {}) === JSON.stringify(tuneBest.patch ?? {});
                        const badgeText = tuneCandidateBadge(row.label, row.patch, row.drafting);
                        return (
                          <span
                            key={`${row.ctx}-${row.headroom}-${row.drafting ?? 'on'}-${row.label ?? ''}-${index}`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              fontSize: 'var(--text-2xs)',
                              fontVariantNumeric: 'tabular-nums',
                              color: winner ? 'var(--text)' : 'var(--text-dim)',
                              fontWeight: winner ? 'var(--font-semibold)' : undefined,
                            }}
                          >
                            <span style={{ width: 14, flexShrink: 0 }}>
                              {winner ? <Check size={12} style={{ color: 'var(--accent-emerald)' }} /> : null}
                            </span>
                            <span style={{ minWidth: 44 }}>{fmtCtxK(row.ctx)}</span>
                            <span>{row.headroom ? t('localModels.runResourcesBalanced') : t('localModels.runResourcesPerf')}</span>
                            {row.drafting === 'off' && (
                              <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{t('localModels.runSpecOff')}</span>
                            )}
                            {badgeText && (
                              <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{badgeText}</span>
                            )}
                            <span style={{ flex: 1 }} />
                            <span>{`${row.tokPerSec} tok/s${row.stddev !== undefined ? ` ± ${row.stddev}` : ''}`}</span>
                          </span>
                        );
                      })}
                      {tuneSkipped.map((row, index) => {
                        const skipBadge = tuneCandidateBadge(row.label);
                        return (
                          <span
                            key={`skip-${row.ctx}-${row.headroom}-${row.label ?? ''}-${index}`}
                            title={row.reason}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              fontSize: 'var(--text-2xs)',
                              fontVariantNumeric: 'tabular-nums',
                              color: 'var(--text-dim)',
                            }}
                          >
                            <span style={{ width: 14, flexShrink: 0, display: 'flex' }}>
                              <AlertTriangle size={11} style={{ color: 'var(--accent-amber, var(--warning, #d97706))' }} />
                            </span>
                            <span style={{ minWidth: 44 }}>{fmtCtxK(row.ctx)}</span>
                            <span>{row.headroom ? t('localModels.runResourcesBalanced') : t('localModels.runResourcesPerf')}</span>
                            {skipBadge && (
                              <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{skipBadge}</span>
                            )}
                            <span style={{ flex: 1 }} />
                            <span>{t('localModels.runTuneSkipped')}</span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {activeRun ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)' }}>
                    {activeRun.status === 'ready' ? (
                      <span className="badge badge-success">
                        <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-emerald)' }} />
                        {t('localModels.runReady')}
                      </span>
                    ) : activeRun.status === 'starting' ? (
                      <span className="badge badge-warning">
                        <Loader2 size={11} style={SPIN} />
                        {t('localModels.runStarting')}
                      </span>
                    ) : (
                      <span className="badge">{localRunStatusLabel(activeRun.status, t)}</span>
                    )}
                    <span style={{ color: 'var(--text-dim)' }}>
                      {activeRun.engine} · {activeRun.target} · ctx {activeRun.ctx} · ngl {activeRun.ngl}
                    </span>
                    {activeRun.status === 'ready' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ flexShrink: 0, minHeight: 0, padding: '3px 10px', fontSize: 'var(--text-xs)' }}
                        disabled={benchmarking}
                        title={t('localModels.runBenchmark')}
                        onClick={() => void measureSpeed(activeRun)}
                      >
                        {benchmarking ? <Loader2 size={11} style={SPIN} /> : <Gauge size={11} />}
                        <span>{t('localModels.runBenchmark')}</span>
                      </button>
                    )}
                    {benchSpeed != null && (
                      <span className="badge badge-success" style={{ fontSize: 'var(--text-2xs)', fontVariantNumeric: 'tabular-nums' }}>
                        {benchSpeed} tok/s
                      </span>
                    )}
                  </div>
                  {activeRun.status === 'ready' && (
                    <button
                      type="button"
                      onClick={() => setShowGateway(true)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)', fontSize: 'var(--text-xs)', alignSelf: 'flex-start' }}
                    >
                      <ChevronRight size={13} />
                      <span>{t('localModels.runGatewayTitle')}</span>
                    </button>
                  )}
                  {localRunErrorMessage(activeRun, t) && (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{localRunErrorMessage(activeRun, t)}</div>
                  )}
                  {/* Throughput right where the run was started: the counters
                      answer "is it actually serving?", which is the question
                      the run card raises. The full board stays at
                      /local-monitor (per-run history, rolling averages). */}
                  {activeRun.status === 'ready' && (() => {
                    const stats = runStats.get(activeRun.id);
                    if (!stats || stats.requests === 0) return null;
                    const tps = stats.decodeTps ? formatSpeed(stats.decodeTps.last) : null;
                    return (
                      <div
                        className="sub-card"
                        style={{
                          display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center',
                          padding: '8px 14px', fontSize: 'var(--text-2xs)', lineHeight: 'var(--leading-tight, 1.25)',
                        }}
                        title={t('localMonitor.windowHint')}
                      >
                        <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                          <span style={{ color: 'var(--text-dim)' }}>{t('localMonitor.inFlight')}</span>
                          <strong style={{ fontVariantNumeric: 'tabular-nums', color: stats.inFlight > 0 ? 'var(--accent-teal, var(--accent))' : 'var(--text)' }}>
                            {stats.inFlight}
                          </strong>
                        </span>
                        <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                          <span style={{ color: 'var(--text-dim)' }}>{t('localMonitor.requests')}</span>
                          <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{stats.requests}</strong>
                        </span>
                        {stats.errors > 0 && (
                          <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                            <span style={{ color: 'var(--text-dim)' }}>{t('localMonitor.errors')}</span>
                            <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--accent-rose, var(--accent-rose))' }}>{stats.errors}</strong>
                          </span>
                        )}
                        {tps !== null && (
                          <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                            <span style={{ color: 'var(--text-dim)' }}>{t('localMonitor.decode')}</span>
                            <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{tps}</strong>
                          </span>
                        )}
                        {stats.ttftMs && (
                          <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                            <span style={{ color: 'var(--text-dim)' }}>{t('localMonitor.ttft')}</span>
                            <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtLatency(stats.ttftMs.last)}</strong>
                          </span>
                        )}
                        <Link to="/local-monitor" style={{ marginLeft: 'auto', color: 'var(--accent)', textDecoration: 'none' }}>
                          {t('localMonitor.title')} →
                        </Link>
                      </div>
                    );
                  })()}
                  <button className="btn btn-danger" style={{ justifyContent: 'center' }} onClick={() => void stop(activeRun)}>
                    <Square size={13} />
                    <span>{t('localModels.runStop')}</span>
                  </button>
                </div>
              ) : (
                <>
                {memoryTight && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                    {t('localModels.runMachineTight')}
                  </div>
                )}
                <button
                  className="btn btn-primary"
                  style={{ justifyContent: 'center', height: 42, fontSize: 'var(--text-sm)' }}
                  disabled={!selectedModel || !choice || starting || recommending}
                  onClick={() => void start()}
                >
                  {starting ? <Loader2 size={15} style={SPIN} /> : <Play size={15} />}
                  <span>{starting ? t('localModels.runStarting') : t('localModels.runStart')}</span>
                </button>
                </>
              )}
            </div>
          </div>

          {/* Build-log drawer (`localModels.runBuildLogs`): the build tooling's
              own output, shown while a build runs and kept for the latest one. */}
          {latestBuild && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  setShowBuildLogs((v) => !v);
                  if (!showBuildLogs) {
                    void api.getLocalBuildLogs(latestBuild.id).then((data) => setBuildLogLines(data.lines)).catch(() => undefined);
                  }
                }}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)', fontSize: 'var(--text-xs)', alignSelf: 'flex-start' }}
              >
                {showBuildLogs ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <Hammer size={13} />
                <span>{t('localModels.runBuildLogs')}</span>
                {latestBuild.status === 'building' ? (
                  <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>
                    <Loader2 size={10} style={SPIN} />
                    {t('localModels.runBuilding')}
                  </span>
                ) : latestBuild.status === 'done' ? (
                  <span className="badge badge-success" style={{ fontSize: 'var(--text-2xs)' }}>{t('localModels.runBuildDoneShort')}</span>
                ) : (
                  <span className="badge badge-warning" style={{ fontSize: 'var(--text-2xs)' }}>{t('localModels.runBuildFailed')}</span>
                )}
              </button>
              {localBuildErrorMessage(latestBuild, t) && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{localBuildErrorMessage(latestBuild, t)}</div>
              )}
              {showBuildLogs && (
                <LocalRunLogPane lines={buildLogLines} title={t('localModels.runBuildLogs')} />
              )}
            </div>
          )}

          {/* `localModels.runLogs` — the run-log drawer, open by default. Its
              target is `drawerRun`: the live run, else the model's latest ended
              run, so a failed launch keeps its engine log in place. No target
              yet renders the one-line empty state, not a blank well. */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}
              >
                {showLogs ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <ScrollText size={13} />
                <span>{t('localModels.runLogs')}</span>
                {drawerRun && drawerRun !== activeRun && (
                  <span className={drawerRun.status === 'failed' ? 'badge badge-danger' : 'badge'} style={{ fontSize: 'var(--text-2xs)' }}>
                    {localRunStatusLabel(drawerRun.status, t)}
                  </span>
                )}
              </button>
              {showLogs && drawerRun && logs.length > 0 && (
                <ClearRunLogButton
                  onClear={async () => {
                    await api.clearLocalRunLogs(drawerRun.id);
                    setLogs([]);
                  }}
                  style={{ marginLeft: 'auto' }}
                />
              )}
            </div>
            {drawerRun && localRunErrorMessage(drawerRun, t) && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{localRunErrorMessage(drawerRun, t)}</div>
            )}
            {showLogs && (
              <LocalRunLogPane
                lines={drawerRun ? logs : []}
                title={t('localModels.runLogs')}
                onClear={drawerRun && logs.length > 0 ? async () => {
                  await api.clearLocalRunLogs(drawerRun.id);
                  setLogs([]);
                } : undefined}
              />
            )}
          </div>
        </div>
      </div>
      {activeRun?.status === 'ready' && showGateway && (
        <Dialog
          title={t('localModels.runGatewayTitle')}
          subtitle={t('localModels.runGatewayHint', { base: `${gwBase}/v1` })}
          onClose={() => setShowGateway(false)}
          closeLabel={t('common.close')}
          width={720}
        >
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <code style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', background: 'var(--chip-bg)', borderRadius: 6, padding: '6px 10px' }}>
              {gwModelId}
            </code>
            <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => void copy(gwModelId)}>
              <Copy size={12} />
              <span>{t('localModels.runCopy')}</span>
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runGatewayCurl')}</span>
              <button className="btn btn-sm" style={{ flexShrink: 0, minHeight: 0, padding: '2px 8px' }} onClick={() => void copy(gwCurl)}>
                <Copy size={11} />
                <span>{t('localModels.runCopy')}</span>
              </button>
            </div>
            <pre style={{ margin: 0, padding: '8px 10px', borderRadius: 6, background: 'var(--chip-bg)', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6, overflowX: 'auto', whiteSpace: 'pre' }}>{gwCurl}</pre>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', flexShrink: 0 }}>{t('localModels.runGatewayDirect')}</span>
            <code style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
              {endpoint}
            </code>
            <button className="btn btn-sm" style={{ flexShrink: 0, minHeight: 0, padding: '2px 8px' }} onClick={() => void copy(endpoint)}>
              <Copy size={11} />
            </button>
          </div>
        </Dialog>
      )}
      {/* The launch command, at a width a long argv deserves. The panel that
          opens this is one line; here the dialog body is the only scroller, so
          nothing nests and the maximized view reads like a terminal dump. */}
      {showCommand && launchCommand && (
        <Dialog
          title={t('localModels.runCommandTitle')}
          subtitle={t('localModels.runCommandHint')}
          onClose={() => setShowCommand(false)}
          closeLabel={t('common.close')}
          full={commandFull}
          width={900}
          maxSize={commandFull ? undefined : { width: '900px', height: '80vh' }}
          headerActions={
            <>
              <button
                type="button"
                className="btn btn-sm"
                style={{ display: 'flex', alignItems: 'center', height: 24, padding: '0 6px' }}
                onClick={() => setCommandFull((v) => !v)}
                title={commandFull ? t('localModels.runCommandCollapse') : t('localModels.runCommandExpand')}
                aria-label={commandFull ? t('localModels.runCommandCollapse') : t('localModels.runCommandExpand')}
              >
                {commandFull ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ display: 'flex', alignItems: 'center', gap: 4, height: 24, padding: '0 8px' }}
                onClick={() => void copy(commandText)}
              >
                <Copy size={11} />
                <span>{t('localModels.runCopy')}</span>
              </button>
            </>
          }
        >
          {launchCommand.processes.map((proc) => (
            <div key={proc.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                <span style={{ color: 'var(--text-main)', fontWeight: 'var(--font-semibold)', fontFamily: 'var(--font-mono)' }}>
                  {proc.name}{proc.aux ? ' · aux' : ''}
                </span>
                {proc.port != null && <span>:{proc.port}</span>}
                {proc.cwd && <span>{t('localModels.runCommandCwd')}: {proc.cwd}</span>}
              </div>
              <pre style={{
                margin: 0, padding: '10px 12px', borderRadius: 6,
                background: 'var(--chip-bg)', color: 'var(--text-main)',
                fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)',
                lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
              }}>
                {`$ ${commandLineOf(proc.cmd, proc.args)}`}
              </pre>
              {/* A `--config <file>` argv hides the engine command line inside a
                  file the launch writes; the dialog shows the bytes it
                  will land, because that file IS the engine's argv. */}
              {proc.derived?.map((file) => (
                <div key={file.path} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>
                    {t('localModels.runCommandWrites')}: <span style={{ fontFamily: 'var(--font-mono)' }}>{file.path}</span>
                  </div>
                  <pre style={{
                    margin: 0, padding: '10px 12px', borderRadius: 6,
                    background: 'var(--chip-bg)', color: 'var(--text-main)',
                    fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)',
                    lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                  }}>
                    {file.content}
                  </pre>
                </div>
              ))}
            </div>
          ))}
        </Dialog>
      )}
      <FilePickerModal
        open={pathPicker !== null}
        mode="file"
        models
        accept={pathPicker?.field === 'draftModel' ? ['gguf', 'safetensors'] : ['gguf']}
        namePattern={pathPicker?.field === 'mmproj' ? PROJECTOR_FILE_NAME : undefined}
        initialPath={pathPicker?.path ?? ''}
        onPick={(picked) => {
          if (!pathPicker) return;
          const field = pathPicker.field;
          setPathPicker(null);
          if (field === 'draftModel') {
            void applyDraftFile(picked).then((ok) => {
              if (ok) setEditDraftPath(false);
            });
          } else {
            // The picker already hides these, but a typed-looking path or a
            // stale listing must never hand the loader the weights file.
            if (!isProjectorFile(picked)) {
              toast.error(t('localModels.runMmprojPickInvalid'));
              return;
            }
            void saveCapability({ mmproj: picked });
          }
        }}
        onClose={() => setPathPicker(null)}
      />
    </div>
  );
};
