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
import {
  AlertTriangle, BrainCircuit, Check, ChevronDown, ChevronRight, Copy, Cpu, FolderCog, FolderOpen, Gauge, Hammer, HardDrive,
  MemoryStick, Microchip,
  Image as ImageIcon, Loader2, Maximize2, Minimize2, Play, ScrollText, Square, Terminal, Zap,
} from 'lucide-react';
import {
  api,
  type GatewayStatusResponse,
  type LocalBuildJob,
  type LocalEngineCatalogRow,
  type LocalEnginesResponse,
  type LocalEngineVerdict,
  type LocalInstalledModel,
  type LocalLaunchDefaults,
  type LocalPlanResponse,
  type LocalRun,
  type LocalRunLogLine,
  type LocalRunStats,
  type LocalRunsResponse,
  type LocalTuneJob,
  type LocalTuneResult,
} from '../lib/api';
import { gatewayBaseUrl } from '../lib/gateway-url';
import { fmtGiB, fmtLatency, formatSpeed } from '../lib/format';
import { engineProfileOf, hasEngineProfile, launchDefaultsOf } from '../lib/local-profile';
import { localModelDisplayName, localModelGatewayId } from '../lib/local-model';
import { liveLocalRunStates, localRunBadge } from '../lib/local-run-badge';
import { localBuildErrorMessage, localRunErrorMessage, localRunStatusLabel } from '../lib/local-run-error';
import { engineRefusal } from '../lib/local-engine-verdict';
import { LOCAL_CTX_LADDER } from '../lib/defaults';
import { draftFileLabel, draftOptionOffered, offeredDraftValues, pickLlamaAutoDraft } from '../lib/local-draft';
import { useI18n } from '../i18n/I18nContext';
import { pickLocaleText } from '../lib/plugin-config';
import { engineText } from '../lib/engine-text';
import { useToast } from '../components/ToastProvider';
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

const fmtCtxK = (ctx: number): string => (ctx >= 1024 ? `${Math.round(ctx / 1024)}K` : String(ctx));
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

/** GPU build over CPU. Catalog order breaks ties, and that order puts the
 *  (the specialized engine) ahead of llama.cpp — no per-engine ranking here. */
function bestEngineChoice(choices: readonly EngineChoice[]): EngineChoice | null {
  return choices.find((c) => c.backend !== 'cpu') ?? choices[0] ?? null;
}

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
  ratio: number;
  tone: 'gpu' | 'ram' | 'disk';
  /** Inside a containing card (the machine card, the plan card) the sub-card
   *  chrome would double up. */
  plain?: boolean;
}> = ({ label, used, detail, ratio, tone, plain }) => {
  const color = tone === 'gpu' ? 'var(--accent)' : tone === 'ram' ? 'var(--accent-emerald)' : 'var(--text-dim)';
  return (
    <div className={plain ? undefined : 'sub-card'} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: plain ? 0 : '10px 14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 'var(--text-xs)' }}>
        <span style={{ fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>{label}</span>
        <span style={{ color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>{used}</span>
      </div>
      <div style={{ height: 5, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
        <div style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%`, height: '100%', background: color, transition: 'width 0.3s ease' }} />
      </div>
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
  const [params, setParams] = useSearchParams();
  // The gateway's listen port, for the ready-state gateway snippet (the same
  // outlet context ApiKeysPage builds its quick-connect URLs from).
  const { status } = useOutletContext<{ status: GatewayStatusResponse | null }>();

  const [models, setModels] = useState<LocalInstalledModel[]>([]);
  const [engines, setEngines] = useState<LocalEnginesResponse | null>(null);
  const [runs, setRuns] = useState<LocalRun[]>([]);
  /** Per-run throughput keyed by run id (ADR-0046). Absent = no counters yet
   *  (a fresh run, or a gateway without the monitor route) — the card then
   *  renders without the strip rather than showing zeros as if it were idle. */
  const [runStats, setRunStats] = useState<Map<string, LocalRunStats>>(new Map());
  const [loading, setLoading] = useState(true);

  const [modelId, setModelId] = useState(params.get('model') ?? '');
  const [enginePick, setEnginePick] = useState(''); // `engine:target`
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
  const [tuneSkipped, setTuneSkipped] = useState<Array<{ ctx: number; headroom: boolean; reason: string }>>([]);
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
  const [showAdvanced, setShowAdvanced] = useState(false);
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
    const out: Array<LocalEngineVerdict & { id: string; name: string; reason: string }> = [];
    for (const engine of engines.engines) {
      if (!engine.runtime || (engine.installs.length === 0 && engine.launchTargets.length === 0)) continue;
      // The per-engine console switch (ADR-0045 §10): a disabled engine is
      // hidden outright — the engines page, the run picker and the market
      // tabs all hide it, and a refusal row for a state the operator chose
      // is noise, not information.
      if (engine.enabled === false) continue;
      const verdict = selectedModel.meta?.engines?.[engine.id];
      if (!verdict || verdict.serves) continue;
      if (!verdict.family && !verdict.needsSetup && !verdict.buildable) continue;
      out.push({
        ...verdict,
        id: engine.id,
        name: engine.name,
        reason: verdict.reason ?? '',
        needsSetup: verdict.needsSetup === true,
        buildable: verdict.buildable === true,
      });
    }
    return out;
  }, [engines, selectedModel]);

  const launchableChoices = engineChoices;
  const choice = launchableChoices.find((c) => `${c.engine}:${c.target}` === enginePick) ?? launchableChoices[0] ?? null;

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
        const [modelList, engineList] = await Promise.all([api.getLocalModels(), api.getLocalEngines()]);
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
      // list alone keeps a slow beat. Builds, counters and log rings stay
      // fetched only while something is live — polling those idle is noise.
      const timer = setInterval(() => void refreshRuns(), LOCAL_RUNS_IDLE_POLL_MS);
      return () => clearInterval(timer);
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
    const best = bestEngineChoice(launchableChoices);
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
      return;
    }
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
        setPlan(data);
        setPlanError('');
      }).catch((err) => {
        setPlan(null);
        setPlanError(err instanceof Error ? err.message : String(err));
      });
    }, 250);
    return () => {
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
  const fillFromDefaults = (defaults: LocalLaunchDefaults) => {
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
      const best = bestEngineChoice(engineChoicesFor(engines, model));
      if (best) setEnginePick(`${best.engine}:${best.target}`);
    }
    const run = runForModel(id);
    if (run) {
      fillFromRun(run, { engine: false });
      return;
    }
    // No live run: prefer the remembered form for the engine we just picked.
    if (model && engines) {
      const best = bestEngineChoice(engineChoicesFor(engines, model));
      const remembered = best ? launchDefaultsOf(model, best.engine) : null;
      if (remembered) fillFromDefaults(remembered);
    }
  };

  /** The running-instance row: restore that launch, including its engine. */
  const pickRun = (id: string) => {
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
    setStarting(true);
    try {
      const result = await api.startLocalRun({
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
      });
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
          || job.fastest.drafting !== job.best.drafting)) {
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
      const picked = engineChoicesFor(engines, model).find((c) => c.engine === running.engine);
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
   * (the pack, by the workspace's own packer); when the job finishes
   * the model's verdict flips to runnable and the launch fires with the
   * automatic parameter set. One click, no packer command line.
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
    ? (vramFreeBytes != null ? `${fmtGiB(vramFreeBytes)} / ${fmtGiB(plan.vramMb * 1_048_576)}` : fmtGiB(plan.vramMb * 1_048_576))
    : '';
  const ramChip = plan != null && plan.ramBytes > 0
    ? (plan.ramFreeBytes != null ? `${fmtGiB(plan.ramFreeBytes)} / ${fmtGiB(plan.ramBytes)}` : fmtGiB(plan.ramBytes))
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

  // The ctx ladder is backend-owned (the plan response carries it); the mirror
  // in lib/defaults only covers the first paint before the plan lands.
  const ctxSteps: readonly number[] = plan?.ctxLadder ?? LOCAL_CTX_LADDER;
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
    if (drawerRun?.modelId === modelId && choice.engine === drawerRun.engine) return;
    const defaults = launchDefaultsOf(selectedModel, choice.engine);
    if (defaults) {
      fillFromDefaults(defaults);
      return;
    }
    const mode = profileOfChoice?.resourceMode;
    if (mode === 'work') setHeadroom(true);
    else if (mode === 'performance') setHeadroom(false);
    // Re-seed on model/engine change and when defaults/mode arrive after a
    // models refresh — never on every keystroke of an unrelated form field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedModel?.id,
    choice?.engine,
    selectedModel?.launchDefaults?.[choice?.engine ?? '']?.ctx,
    selectedModel?.launchDefaults?.[choice?.engine ?? '']?.headroom,
    profileOfChoice?.resourceMode,
    modelId,
    drawerRun?.id,
    drawerRun?.engine,
  ]);

  // Opening a model that has a run restores the form from that run (page load
  // included — the list arrives after the first paint). The id is stable
  // across the status poll, so editing the form is not overwritten.
  useEffect(() => {
    if (!modelId || !drawerRun || drawerRun.modelId !== modelId) return;
    fillFromRun(drawerRun, { engine: stickToRunEngine.current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, drawerRun?.id]);

  // A measured speed belongs to ONE run: switching model or engine must not
  // leave the previous model's figure beside a different launch.
  useEffect(() => {
    setBenchSpeed(null);
    setEditDraftPath(false);
  }, [selectedModel?.id, choice?.engine]);

  // Import/download already scan; if this model still has no pairing, scan
  // once so Auto has something to resolve and the picker can filter.
  const autoDetectFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedModel || selectedModel.draftMatch != null) return;
    if (autoDetectFor.current === selectedModel.id) return;
    autoDetectFor.current = selectedModel.id;
    setDetectingDrafts(true);
    void api.detectModelDrafts()
      .then((result) => setModels(result.models))
      .catch(() => { /* soft: the full list stays until the operator rescans */ })
      .finally(() => setDetectingDrafts(false));
  }, [selectedModel?.id, selectedModel?.draftMatch]);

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
      : (profileEngine?.runtime?.profile?.groups ?? []);
  const profileGroups = drawerSource
    .map((group) => ({
      ...group,
      fields: group.fields.filter((field) => field.runPageOwned !== true),
    }))
    .filter((group) => group.fields.length > 0);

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
  const specStored = specField ? profileOfChoice?.[specField.key] : undefined;
  const specValue = specField && specField.options?.some((option) => option.value === specStored)
    ? String(specStored)
    : specField?.key === 'drafting' && profileOfChoice?.mtp === 'off'
      ? 'off'
      : '';
  // Empty = auto. For display of "will use X" and the paired file, resolve
  // the llama.cpp-shaped select (`specType`) the same way the launch does —
  // branch on the field key, never on the engine id (ADR-0045).
  const autoPick = !specValue && specField?.key === 'specType'
    ? pickLlamaAutoDraft(choice?.engine ?? '', selectedModel?.draftMatch)
    : null;
  const effectiveSpec = specValue || autoPick?.specType || '';
  /** One label rule for the select's rows, the auto badge and the collapsed
   *  header: the type the launch will run must read the same everywhere. */
  const specOptionLabel = (value: string): string => {
    const option = specField?.options?.find((candidate) => candidate.value === value);
    if (!option) return value;
    return option.labelKey ? (typeof option.labelKey === 'string' ? t(option.labelKey) : pickLocaleText(option.labelKey, lang) ?? '') : option.label ?? '';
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
   *  card's note is about. Three states say no: an explicit `off`, an engine
   *  with no draft control, and llama.cpp's auto with nothing paired (auto
   *  never picks n-gram, so an empty resolution means no drafter). A note that
   *  promises "draft speed needs Measure" over a launch that will not draft is
   *  telling the operator to buy something that is not for sale. */
  const drafterPossible = activeAccepts?.spec === true
    && effectiveSpec !== 'off'
    && !(specField?.key === 'specType' && effectiveSpecs.length === 0);
  const specNeedsModel = effectiveSpecs.some(
    (value) => specField?.options?.find((option) => option.value === value)?.needsModel === true,
  );
  const offered = choice && specField
    ? offeredDraftValues(choice.engine, selectedModel?.draftMatch, specValue)
    : null;
  const specOptions = specField
    ? [
        { value: '', label: typeof specField.placeholderKey === 'string' ? t(specField.placeholderKey) : pickLocaleText(specField.placeholderKey ?? {}, lang) ?? '' },
        ...(specField.options ?? [])
          .filter((option) => draftOptionOffered(option, offered))
          .map((option) => ({
            value: option.value,
            label: option.labelKey ? (typeof option.labelKey === 'string' ? t(option.labelKey) : pickLocaleText(option.labelKey, lang) ?? '') : option.label ?? '',
          })),
      ]
    : [];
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
    if (!specNeedsModel) return '';
    const stored = typeof profileOfChoice?.draftModel === 'string' ? profileOfChoice.draftModel : '';
    // Auto resolution wins over a stored path: `resolveLlamaDraft` prefers the
    // pairing it picked, so the value the panel echoes must be the same file.
    if (autoPick?.draftModel) return autoPick.draftModel;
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
  /** The projector the launch will pair with: a stored override, else the path
   *  the engine resolved (catalog pin / family role / auto-discovered mmproj).
   *  Echoing it keeps a blank override reading as "follows the model", not as a
   *  mandatory pick. */
  const shownProjector = storedProjector || declaration?.resolved?.mmproj || '';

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
  const onSpecChange = (v: string) => {
    if (!specField) return;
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
      ...(specField.key === 'specType'
        ? needsModel
          ? { draftModel: paired ?? null }
          : extraNeedsModel && v !== 'off'
            ? {}
            : { draftModel: null }
        : {}),
      ...(specField.key === 'drafting' && profileOfChoice?.mtp === 'off' ? { mtp: null } : {}),
    });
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
  // Title readout for the layer pick: the typed value, else the planner's.
  const effectiveNgl = nglPick >= 0 ? nglPick : pp?.gpuLayers ?? null;
  const planHeadline = declaration
    ? t('localModels.runPlanDeclared')
    : !pp
      ? ''
      : pp.backend === 'cpu'
        ? t('localModels.runPlanCpu')
        : pp.fullGpu
          ? t('localModels.runPlanFullGpu', { layers: pp.layers })
          : t('localModels.runPlanSplit', { gpu: fmtGiB(pp.vramBytes), ram: fmtGiB(pp.ramBytes) });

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
              <span>{selectedModel.repo === 'local-import' ? t('localModels.importedRepo') : selectedModel.repo}</span>
            </div>
          )}

          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'stretch' }}>
            {/* Left: launch options — the engine + target pick, the context
                ladder, speculative decoding and every switch the chosen engine
                actually accepts. The plan column to the right re-plans live
                from these controls. */}
            <div style={{ flex: '1.1 1 420px', minWidth: 340, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Group 1 — WHAT gets loaded. */}
              <fieldset style={runGroup}>
                <legend style={runLegend}>
                  <Cpu size={13} />
                  <span>{t('localModels.runEngine')}</span>
                </legend>
                {/* Engine pick — one SPLIT button per installed (engine,
                 *  target) build: the engine name is the left half, the build
                 *  target the right, one thin internal divider between. The
                 *  button is still ONE option — clicking anywhere picks that
                 *  engine+target pair — but the two facts stay visually
                 *  separable only when the engine actually offers SEVERAL
                 *  builds in this picker; a lone build shows the name alone. */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {launchableChoices.length > 0 ? (
                    <SegGroup
                      size="md"
                      wrap
                      value={choice ? `${choice.engine}:${choice.target}` : ''}
                      onChange={setEnginePick}
                      options={launchableChoices.map((c) => {
                        // Split the button ONLY when this engine actually
                        // offers several builds HERE — an engine with one
                        // installed build (or one declared target) has no
                        // axis to separate, so the segment shows the name
                        // alone instead of a constant tail.
                        const several = launchableChoices.filter((o) => o.engine === c.engine).length > 1;
                        return {
                          value: `${c.engine}:${c.target}`,
                          label: c.engineName,
                          labejudge: several ? c.targetLabel : undefined,
                          title: c.component ?? (c.backend === 'cpu' ? 'CPU' : 'GPU'),
                        };
                      })}
                    />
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
                          <span className="badge" style={{ fontSize: 'var(--text-2xs)', opacity: 0.7 }}>{engine.name}</span>
                          <span style={{ flex: '1 1 220px', minWidth: 0 }}>{refusal?.message ?? engine.reason}</span>
                          {refusal?.jump && (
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
                    {ctxSteps.map((step) => (
                      <button
                        key={step}
                        type="button"
                        disabled={ctxCeiling > 0 && step > ctxCeiling}
                        className={ctxPick === step ? 'btn btn-primary' : 'btn'}
                        style={{ minHeight: 0, padding: '5px 12px', fontSize: 'var(--text-sm)' }}
                        onClick={() => setCtxPick(step)}
                      >
                        {fmtCtxK(step)}
                      </button>
                    ))}
                    {/* A Tune winner can be a context the ladder does not carry
                        (the planner's own auto answer, or a resolved engine ctx).
                        Its chip must exist, or a filled form would show NO pick. */}
                    {ctxPick > 0 && !ctxSteps.includes(ctxPick) && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ minHeight: 0, padding: '5px 12px', fontSize: 'var(--text-sm)' }}
                        title={t('localModels.runCtxMeasured')}
                        onClick={() => setCtxPick(ctxPick)}
                      >
                        {fmtCtxK(ctxPick)}
                      </button>
                    )}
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
                              : t('localModels.runSpecAuto')}
                        </span>
                      )}
                      {!showSpec && specNeedsModel && pairedDraftPath && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {draftFileLabel(pairedDraftPath)}
                        </span>
                      )}
                      {!showSpec && specNeedsModel && !pairedDraftPath && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--danger)' }}>{t('localModels.runSpecNoFile')}</span>
                      )}
                      {showSpec && autoPick && !specValue && (
                        <span className="badge" style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent)', borderColor: 'var(--accent)' }}>
                          {t('localModels.runSpecAutoUsing', { name: specOptionLabel(autoPick.specType) })}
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
                          void api.detectModelDrafts()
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
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{engineText(specField.hint, { t, lang }) ?? t('localModels.runSpecHint')}</span>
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
                                    const prev = typeof profileOfChoice?.draftModel === 'string' ? profileOfChoice.draftModel : '';
                                    if (next === prev) {
                                      if (pairedDraftPath) setEditDraftPath(false);
                                      return;
                                    }
                                    void saveCapability({ draftModel: next || null }).then(() => {
                                      if (next) setEditDraftPath(false);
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

                {/* Vision sidecar — same capability-driven rule as the draft. */}
                {activeAccepts?.vision && (
                  <div style={runSub}>
                    <div style={sectionTitle}>
                      <ImageIcon size={13} />
                      <span>{t('localModels.runVision')}</span>
                    </div>
                    <ToggleRow
                      label={t('localModels.runVisionLabel')}
                      hint={t('localModels.runVisionHint')}
                      on={!visionOff}
                      onChange={(on) => void saveCapability({ mmproj: on ? null : 'off' })}
                    />
                    {!visionOff && offersProjectorPath && (
                      <>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            className="input"
                            key={`${choice?.engine ?? ''}:${selectedModel?.id ?? ''}:${shownProjector}`}
                            defaultValue={shownProjector}
                            placeholder={t('localModels.runMmprojPath')}
                            spellCheck={false}
                            onBlur={(e) => {
                              const next = e.target.value.trim();
                              // Compare against what is DISPLAYED (override or the
                              // resolved path), so a no-op blur never pins the
                              // auto-resolved projector as an override.
                              if (next === shownProjector) return;
                              void saveCapability({ mmproj: next || null });
                            }}
                            style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', flex: 1, minWidth: 0 }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ flexShrink: 0, placeContent: 'center' }}
                            title={t('localModels.browse')}
                            onClick={() => setPathPicker({
                              field: 'mmproj',
                              path: shownProjector || selectedModel?.filePath || '',
                            })}
                          >
                            <FolderOpen size={13} />
                          </button>
                        </div>
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.runMmprojHint')}</span>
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
                  {profileEngine && selectedModel && hasEngineProfile(selectedModel, profileEngine.id) && (
                    <span className="badge badge-success" style={{ fontSize: 'var(--text-2xs)' }}>
                      {t('localModels.engineProfileConfigured')}
                    </span>
                  )}
                </button>
                {!showAdvanced && extraArgs.trim() !== '' && (
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    <code style={{ fontFamily: 'var(--font-mono)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {extraArgs.trim()}
                    </code>
                  </span>
                )}
                {showAdvanced && (
                  <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 14px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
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
                    {profileEngine?.runtime?.profile && selectedModel && profileGroups.length > 0 && (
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
                    )}
                  </div>
                )}
              </div>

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
                    {plan && plan.vramFreeMb != null && plan.vramMb != null && plan.vramMb > 0 && (
                      <PlanBar
                        plain
                        label={t('localModels.runGpuLabel')}
                        used={t('localModels.runMachineFree', {
                          free: fmtGiB(plan.vramFreeMb * 1_048_576),
                          total: fmtGiB(plan.vramMb * 1_048_576),
                        })}
                        ratio={plan.vramFreeMb / plan.vramMb}
                        tone="gpu"
                      />
                    )}
                    {plan && plan.ramFreeBytes != null && plan.ramBytes > 0 && (
                      <PlanBar
                        plain
                        label={t('localModels.runRamLabel')}
                        used={t('localModels.runMachineFree', {
                          free: fmtGiB(plan.ramFreeBytes),
                          total: fmtGiB(plan.ramBytes),
                        })}
                        ratio={plan.ramFreeBytes / plan.ramBytes}
                        tone="ram"
                      />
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
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--danger)', lineHeight: 'var(--leading-normal)' }}>
                    {plan.draft.problem}
                  </span>
                )}
                {selectedModel && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    <span style={{ flexShrink: 0 }}>{t('localModels.runModelFiles')}</span>
                    <code style={{ fontFamily: 'var(--font-mono)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {dirOf(selectedModel.filePath)}
                    </code>
                  </div>
                )}
              </div>

              {/* ONE card for the plan: the headline and the three residency
                  meters are one statement ("this is what the launch costs"),
                  so they share a frame — three separate sub-cards under a
                  borderless title read as three unrelated boxes. The bars go
                  `plain` for the same reason the machine card's do: a card
                  inside a card doubles the chrome. */}
              <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: 'var(--text-base)', fontWeight: 700 }}>{t('localModels.runPlanTitle')}</span>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {planError || planHeadline || t('localModels.runPlanLoading')}
                  </span>
                </div>

                {pp && (
                  <>
                    {pp.backend !== 'cpu' && pp.vramTotalBytes > 0 && (
                      <PlanBar
                        plain
                        label={t('localModels.runGpuLabel')}
                        used={`${fmtGiB(pp.vramBytes)} / ${fmtGiB(pp.vramTotalBytes)}`}
                        detail={pp.fullGpu
                          ? t('localModels.runGpuDetailFull', { layers: pp.layers, ctx: fmtCtxK(pp.ctx) })
                          : t('localModels.runGpuDetailSplit', { gpuLayers: pp.gpuLayers, layers: pp.layers, ctx: fmtCtxK(pp.ctx) })}
                        ratio={pp.vramTotalBytes > 0 ? pp.vramBytes / pp.vramTotalBytes : 0}
                        tone="gpu"
                      />
                    )}
                    <PlanBar
                      plain
                      label={t('localModels.runRamLabel')}
                      used={`${fmtGiB(pp.ramBytes)} / ${fmtGiB(pp.ramTotalBytes)}`}
                      detail={pp.backend === 'cpu'
                        ? t('localModels.runRamDetailCpu', { reserve: fmtGiB(pp.ramReserveBytes) })
                        : pp.fullGpu
                          ? t('localModels.runRamDetailIdle')
                          : t('localModels.runRamDetailSplit', { layers: Math.max(0, pp.layers - pp.gpuLayers), reserve: fmtGiB(pp.ramReserveBytes) })}
                      ratio={pp.ramTotalBytes > 0 ? pp.ramBytes / pp.ramTotalBytes : 0}
                      tone="ram"
                    />
                    <PlanBar
                      plain
                      label={t('localModels.runDiskLabel')}
                      used={pp.diskStreamed ? fmtGiB(Math.max(0, pp.ramBytes - pp.ramTotalBytes)) : '0.0 GiB'
                      }
                      detail={pp.diskStreamed ? t('localModels.runDiskStream') : t('localModels.runDiskNone')}
                      ratio={pp.diskStreamed ? 0.35 : 0}
                      tone="disk"
                    />
                  </>
                )}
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
                        : t('localModels.estSpeed', { n: plan.benchmark.tokPerSec })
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
                          && row.drafting === tuneBest.drafting;
                        return (
                          <span
                            key={`${row.ctx}-${row.headroom}-${row.drafting ?? 'on'}-${index}`}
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
                            <span style={{ flex: 1 }} />
                            <span>{`${row.tokPerSec} tok/s${row.stddev !== undefined ? ` ± ${row.stddev}` : ''}`}</span>
                          </span>
                        );
                      })}
                      {tuneSkipped.map((row, index) => (
                        <span
                          key={`skip-${row.ctx}-${row.headroom}-${index}`}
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
                          <span style={{ flex: 1 }} />
                          <span>{t('localModels.runTuneSkipped')}</span>
                        </span>
                      ))}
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
                            <strong style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--accent-rose, var(--danger))' }}>{stats.errors}</strong>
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
                  disabled={!selectedModel || !choice || starting}
                  onClick={() => void start()}
                >
                  {starting ? <Loader2 size={15} style={SPIN} /> : <Play size={15} />}
                  <span>{starting ? t('localModels.runStarting') : t('localModels.runStart')}</span>
                </button>
                </>
              )}
            </div>
          </div>

          {/* Build-log drawer (`localModels.runBuildLogs`): the packer's own
              output, shown while a build runs and kept for the latest one. */}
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
        accept={pathPicker?.field === 'draftModel' ? ['gguf'] : undefined}
        initialPath={pathPicker?.path ?? ''}
        onPick={(picked) => {
          if (!pathPicker) return;
          const field = pathPicker.field;
          setPathPicker(null);
          if (field === 'draftModel') {
            void saveCapability({ draftModel: picked }).then(() => setEditDraftPath(false));
          } else {
            void saveCapability({ mmproj: picked });
          }
        }}
        onClose={() => setPathPicker(null)}
      />
    </div>
  );
};
