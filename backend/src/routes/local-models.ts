/**
 * Admin routes for the local inference family: engines (the console's Local
 * Engines page), the installed-model registry, the HuggingFace market, run
 * control and local settings.
 *
 * Mounted under /api/admin/local-models/*, so the console auth preHandler
 * covers them. Install streams NDJSON like the mihomo core installer:
 * `stage`/`progress` events, then exactly one `result`.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { detectDependencies, summarizeDetect, type DetectReport } from '../local/detect.js';
import {
  ENGINES,
  catalogEngineInstalled,
  catalogModelGate,
  engineById,
  engineRuntimeInfo,
  installedEngineVersion,
  installedEngineFor,
  installedEnginesFor,
  launchableEngines,
  probeEngineAvailability,
  recommendTargets,
  sortEnginesByOperatorOrder,
  sortEnginesForConsole,
  type EngineAvailability,
  type EngineDef,
} from '../local/engines.js';
import { catalogMetaFor, effectiveCatalog, noteCatalogRead, refreshCatalogNow } from '../local/engine-catalog-store.js';
import { resolveCatalogModel, type EngineAsset, type EngineCatalogLayout } from '../local/engine-runtime.js';
import { fetchHfModelSummary, hfEndpoint, hfRateLimitDetails, isValidRepoId, loadHfModelPayload, peekHfModelPayload, searchHfModelsWithMeta, warmHfModelPayloads } from '../local/hf.js';
import { readHfRecommended } from '../local/hf-recommended.js';
import { DRAFT_SCAN_VERSION } from '../local/draft-match.js';
import { readGgufMeta, readGgufMetaCached } from '../local/gguf.js';
import { classifyModelFileRole, isInternalSidecarName } from '../local/model-file-roles.js';
import { serverBinaryFor } from '../local/install.js';
import {
  attachModelCompanion,
  companionLocalStates,
  detachModelCompanion,
  downloadCatalogModel,
  downloadHfCompanions,
  downloadHfModel,
  downloadHfModelGroup,
  importLocalModels,
  invalidateModelsDiskUsage,
  refreshCompanionMatches,
  refreshCompanionMatchFor,
  listInstalledModels,
  modelsDiskUsage,
  rescanInstalledModels,
  readInstalledModels,
  profileFor,
  benchmarkFor,
  recordModelBenchmark,
  removeHfModel,
  setEngineProfile,
  setModelEnabled,
  setModelName,
  type ModelDownloadEvent,
  type HfCompanionInput,
} from '../local/model-store.js';
import { importFromLibrary, listFsPlaces, listLibrarySources, type LibrarySourceId } from '../local/library-import.js';
import { librarySyncState, syncLibraries } from '../local/library-sync.js';
import { loadConfig } from '../config/index.js';
import { localModelId } from '../local/local-provider.js';
import { requestPoolRefresh } from '../providers/pool-refresh.js';
import { installEngine, pruneSupersededInstall, uninstallEngine, type InstallEvent } from '../local/install.js';
import {
  engineDownloadPartBytes,
  invalidatePartBytes,
  modelPartBytes,
  startAbandonedPartSweep,
} from '../local/part-sweep.js';
import { autoCtx, engineOwnedCtx, nglForPlan, planPlacement, CTX_LADDER, KV_ELEM_Q8_0 } from '../local/plan.js';
import {
  benchmarkLocalRun,
  clearRunLog,
  deleteLocalRun,
  getLocalRun,
  listLocalRuns,
  pruneLocalRuns,
  restoreLocalRuns,
  runLogs,
  previewLocalLaunch,
  startLocalRun,
  stopLocalRun,
  activeRunFor,
  DEFAULT_RUN_OPTIONS,
  type LocalRunOptions,
} from '../local/runner.js';
import { buildLogs, listBuildJobs, prepareAfterDownload, startBuildJob } from '../local/build-jobs.js';
import { cancelTuneJob, getTuneJob, listTuneJobs, startTuneJob } from '../local/tune.js';
import { recommendLocalLaunch } from '../local/recommend.js';
import { countersSince, dropStats, pruneStats, statsFor } from '../local/run-stats.js';
import { machineSnapshot, touchMachineSampler } from '../local/machine-stats.js';
import { detectStorageForPath } from '../local/storage.js';
import {
  DEFAULT_DOWNLOAD_CONNECTIONS,
  HF_MIRROR_PRESETS_MAX,
  HF_MIRROR_PRESET_LABEL_MAX,
  LIBRARY_SYNC_SOURCE_IDS,
  MAX_DOWNLOAD_CONNECTIONS,
  defaultModelsDir,
  isEngineEnabledByDefault,
  isMirrorUrl,
  normalizeMirrorUrl,
  readLocalModelSettings,
  resolveDownloadConnections,
  resolveEngineEnabled,
  resolveHfEndpoint,
  resolveHfToken,
  resolveLibrarySyncSources,
  resolveLocalEgress,
  resolveModelsDir,
  resolvePipIndex,
  writeLocalModelSettings,
  type HfMirrorPreset,
} from '../local/settings.js';
import { localGitHubTransport, localProxyConfigured, localTransport } from '../local/transport.js';

/**
 * Live installs keyed by transfer id (`model:<repo>/<file>`, `engine:<id>`,
 * `companions:<repo>`). The gateway owns a transfer once it starts: a console
 * window closing, reloading or losing its network only detaches the progress
 * stream (`raw.on('close')`) and the server-side download keeps running to
 * completion (fetching, verifying, registering). Reopening the console shows
 * the installed row; clicking Download again supersedes the old attempt and
 * resumes its staged `.part` (ADR-0022 keeps the bytes). Only the explicit
 * cancel endpoint aborts a transfer.
 */
interface LiveTransferRun {
  stage: string;
  asset: string;
  downloaded: number;
  total: number;
  assetIndex: number;
  assetTotal: number;
  /** A stage with no byte stream of its own (pip installs): the console shows
   *  an indeterminate bar instead of the previous asset's stale 100% bytes. */
  indeterminate?: boolean;
}

interface LiveTransfer {
  abort: AbortController;
  transferId: string;
  startedAt: number;
  updatedAt: number;
  run: LiveTransferRun;
}

type FinishedTransferPhase = 'ok' | 'error' | 'cancelled';

interface FinishedTransfer {
  phase: FinishedTransferPhase;
  run?: LiveTransferRun;
  endedAt: number;
}

const liveTransfers = new Map<string, LiveTransfer>();
/** Brief outcome cache so a console that reconnects just as a job ends can
 *  settle its rehydrated progress bar instead of guessing. */
const finishedTransfers = new Map<string, FinishedTransfer>();
const FINISHED_TRANSFER_TTL_MS = 10_000;

function pruneFinishedTransfers(now = Date.now()): void {
  for (const [id, row] of finishedTransfers) {
    if (now - row.endedAt > FINISHED_TRANSFER_TTL_MS) finishedTransfers.delete(id);
  }
}

function applyTransferEvent(entry: LiveTransfer, evt: Record<string, unknown>): void {
  const type = typeof evt.type === 'string' ? evt.type : '';
  if (type === 'result') {
    const phase: FinishedTransferPhase = evt.status === 'ok'
      ? 'ok'
      : evt.code === 'download-aborted'
        ? 'cancelled'
        : 'error';
    finishedTransfers.set(entry.transferId, {
      phase,
      ...(entry.run ? { run: { ...entry.run } } : {}),
      endedAt: Date.now(),
    });
    pruneFinishedTransfers();
    return;
  }
  if (type === 'stage') {
    if (typeof evt.stage === 'string') entry.run.stage = evt.stage;
    if (typeof evt.asset === 'string' && evt.asset) entry.run.asset = evt.asset;
    if (typeof evt.assetIndex === 'number' && Number.isFinite(evt.assetIndex)) entry.run.assetIndex = evt.assetIndex;
    if (typeof evt.assetTotal === 'number' && Number.isFinite(evt.assetTotal)) entry.run.assetTotal = evt.assetTotal;
    if (evt.indeterminate === true) entry.run.indeterminate = true;
    else delete entry.run.indeterminate;
    entry.updatedAt = Date.now();
    return;
  }
  if (type === 'download-start') {
    if (typeof evt.asset === 'string' && evt.asset) entry.run.asset = evt.asset;
    if (typeof evt.total === 'number' && Number.isFinite(evt.total)) entry.run.total = evt.total;
    entry.run.downloaded = 0;
    entry.run.stage = 'download';
    delete entry.run.indeterminate;
    entry.updatedAt = Date.now();
    return;
  }
  if (type === 'progress') {
    if (typeof evt.asset === 'string' && evt.asset) entry.run.asset = evt.asset;
    if (typeof evt.downloaded === 'number' && Number.isFinite(evt.downloaded)) entry.run.downloaded = evt.downloaded;
    if (typeof evt.total === 'number' && Number.isFinite(evt.total)) entry.run.total = evt.total;
    entry.run.stage = 'download';
    entry.updatedAt = Date.now();
  }
}

function startEngineTransfer(raw: ServerResponse, transferId: string): {
  signal: AbortSignal;
  send: (evt: Record<string, unknown>) => void;
  finish: () => void;
} {
  let closed = false;
  const abort = new AbortController();
  const previous = liveTransfers.get(transferId);
  if (previous && !previous.abort.signal.aborted) {
    // A second tab / re-opened page claiming the same transfer: stop the old
    // run so two attempts never write one `.part`. Its staged bytes stay, so
    // the new attempt resumes from them instead of restarting at zero.
    try {
      previous.abort.abort(new Error('superseded by a new transfer'));
    } catch {
      // already settled
    }
  }
  const now = Date.now();
  finishedTransfers.delete(transferId);
  const entry: LiveTransfer = {
    abort,
    transferId,
    startedAt: now,
    updatedAt: now,
    run: {
      stage: 'download',
      asset: '',
      downloaded: 0,
      total: 0,
      assetIndex: 1,
      assetTotal: 1,
    },
  };
  liveTransfers.set(transferId, entry);
  raw.on('close', () => {
    // Detach only. The job keeps running server-side so a browser refresh or
    // a flaky client connection cannot kill a multi-GB model download.
    closed = true;
  });
  return {
    signal: abort.signal,
    send: (evt) => {
      // Track progress even when the console has already detached: a page
      // reload reattaches to this snapshot while the gateway keeps pulling.
      if (liveTransfers.get(transferId) === entry) applyTransferEvent(entry, evt);
      if (closed) return;
      try {
        raw.write(`${JSON.stringify(evt)}\n`);
      } catch {
        closed = true;
      }
    },
    finish: () => {
      if (liveTransfers.get(transferId) === entry) liveTransfers.delete(transferId);
      if (!raw.writableEnded) raw.end();
    },
  };
}

function installEventToPayload(event: InstallEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

/**
 * The installation parts the catalog gate asks about, read from the engine's own
 * `assets()` declaration — a core route holds no vendor-shaped path knowledge and
 * never spells an asset id. A full `EngineAsset` row satisfies `CatalogPartFacts`,
 * so the gate reads the SAME table the engines page lists: the id it links to is
 * the id that page installs, by construction.
 */
function engineAssets(engine: EngineDef): readonly EngineAsset[] {
  return engine.runtime?.assets?.() ?? [];
}

/**
 * The component a family's layout names, if any. The ONE layout fact the catalog
 * gate reads — what launches the file — never the mechanism name, so a fifth
 * mechanism participates by declaring a component.
 */
function launchedBy(layout: EngineCatalogLayout): string | undefined {
  return 'component' in layout ? layout.component : undefined;
}

/**
 * Whether a run still pins a binary inside `dir`.
 *
 * A run records the ABSOLUTE binary path in `runs.json`, so both a live engine
 * and a merely recorded one keep their build: deleting a running engine's
 * binary fails on Windows and would leave an un-restartable process on POSIX.
 */
async function engineDirInUse(dir: string): Promise<boolean> {
  try {
    const runs = await listLocalRuns();
    return runs.some((run) => (
      typeof run.binary === 'string'
      && run.binary.length > 0
      && path.resolve(run.binary).startsWith(dir + path.sep)
    ));
  } catch {
    // An unreadable run list must not license a delete.
    return true;
  }
}

/**
 * Whether a run that can still ANSWER is serving a binary inside `dir`.
 *
 * Only serving statuses count. `engineDirInUse` (the upgrade sweep) is stricter
 * on purpose — a merely recorded build is kept there because a restart may still
 * want it — but for an uninstall a stopped or failed record cannot be using the
 * build, and refusing would leave the operator with a dead-end: stop the model,
 * click uninstall, "in use". A run that is `starting` (including the gap before
 * an automatic respawn), `ready` or `stopping` does hold it.
 */
async function engineBuildInUse(dir: string): Promise<boolean> {
  const runs = await listLocalRuns().catch(() => null);
  if (!runs) return true; // an unreadable run list must not license a delete
  return runs.some(
    (run) =>
      (run.status === 'starting' || run.status === 'ready' || run.status === 'stopping')
      && typeof run.binary === 'string'
      && run.binary.length > 0
      && path.resolve(run.binary).startsWith(dir + path.sep),
  );
}

/**
 * Whether ANY run of this engine can still answer. An installation asset (the
 * front-end runtime, a shape engine) is not named by `run.binary` — the
 * front-end is the launcher, not the binary — so the per-directory checks above
 * cannot see it. Deleting or re-unpacking an asset under a live run would break
 * it mid-flight, so the asset routes ask the engine id instead.
 */
async function engineRunsLive(engineId: string): Promise<boolean> {
  const runs = await listLocalRuns().catch(() => null);
  if (!runs) return true;
  return runs.some(
    (run) => run.engine === engineId
      && (run.status === 'starting' || run.status === 'ready' || run.status === 'stopping'),
  );
}

function modelEventToPayload(event: ModelDownloadEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

/** The console's companion payload, validated field by field. Shared by the
 *  two downloads that accept companions (with weights / extras alone), so the
 *  wire shape can never drift between them. */
function parseHfCompanions(raw: unknown): HfCompanionInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const row = (entry ?? {}) as { repo?: unknown; path?: unknown; size?: unknown; sha256?: unknown; role?: unknown; kind?: unknown; parts?: unknown };
    if (typeof row.path !== 'string' || !row.path.trim()) return [];
    const parts = Array.isArray(row.parts)
      ? row.parts.flatMap((rawPart) => {
          const part = (rawPart ?? {}) as { path?: unknown; size?: unknown; sha256?: unknown };
          if (typeof part.path !== 'string' || !part.path.trim()) return [];
          return [{
            path: part.path,
            ...(typeof part.size === 'number' && Number.isFinite(part.size) && part.size > 0 ? { size: part.size } : {}),
            ...(typeof part.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(part.sha256) ? { sha256: part.sha256.toLowerCase() } : {}),
          }];
        })
      : [];
    return [{
      ...(typeof row.repo === 'string' && row.repo.trim() ? { repo: row.repo.trim() } : {}),
      path: row.path,
      ...(typeof row.size === 'number' && Number.isFinite(row.size) && row.size > 0 ? { size: row.size } : {}),
      ...(typeof row.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(row.sha256) ? { sha256: row.sha256.toLowerCase() } : {}),
      ...(row.role === 'drafter' || row.role === 'projector' || row.role === 'lora' || row.role === 'control' ? { role: row.role } : {}),
      ...(typeof row.kind === 'string' && row.kind.trim() ? { kind: row.kind.trim() } : {}),
      ...(parts.length > 0 ? { parts } : {}),
    }];
  });
}

/**
 * The launch form's run options, parsed the same way for the launch and its
 * command preview — one reader, so the preview cannot describe an argv the
 * launch would not build. Clamps mirror the console's own inputs.
 */
function parseRunOptions(body: Record<string, unknown>): Partial<LocalRunOptions> {
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const v = Number(body[key]);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
  };
  const bool = (key: string, fallback: boolean): boolean =>
    typeof body[key] === 'boolean' ? (body[key] as boolean) : fallback;
  const extraArgs = Array.isArray(body.extraArgs)
    ? (body.extraArgs as unknown[]).filter((a): a is string => typeof a === 'string' && a.trim().length > 0).slice(0, 32)
    : [];
  return {
    ctx: num('ctx', DEFAULT_RUN_OPTIONS.ctx, 0, 2_000_000),
    ngl: num('ngl', DEFAULT_RUN_OPTIONS.ngl, -1, 10_000),
    kvCacheQ8: bool('kvCacheQ8', DEFAULT_RUN_OPTIONS.kvCacheQ8),
    autoRestart: bool('autoRestart', DEFAULT_RUN_OPTIONS.autoRestart),
    headroom: bool('headroom', DEFAULT_RUN_OPTIONS.headroom),
    extraArgs,
  };
}

/** The one refusal text for a disabled engine's write actions (ADR-0045 §10): the
 *  code names the switch, the message names the page that owns it. */
function engineDisabledMessage(engine: { name: string }): string {
  return `${engine.name} is disabled in local settings — enable it there before installing, building or launching`;
}

export function registerLocalModelRoutes(app: FastifyInstance): void {
  // Catalog + install state: everything the engine cards render in one read.
  // `installs` carries EVERY build target installed for the engine (a CPU
  // fallback beside the GPU build) — the run console picks among them.
  app.get('/api/admin/local-models/engines', async () => {
    return {
      status: 'ok' as const,
      platform: process.platform,
      arch: process.arch,
      // Abandoned archives staged under `engines/downloads`, before the
      // retention sweep reclaims them (ADR-0022).
      partialBytes: engineDownloadPartBytes(),
      // The operator's engine order leads this list (engine card on
      // /local-settings); unlisted engines keep the consoleRank order after
      // them. The run picker reads THIS sequence.
      engines: sortEnginesByOperatorOrder(sortEnginesForConsole(ENGINES)).map((engine) => ({
        id: engine.id,
        name: engine.name,
        ...(engine.logo ? { logo: engine.logo } : {}),
        repo: engine.repo,
        // The per-engine console switch (ADR-0045 §10): a disabled engine keeps
        // its card but refuses install/build/launch, so the console can dim the
        // actions instead of letting the click discover the refusal.
        enabled: resolveEngineEnabled(engine.id, engine.enabledByDefault),
        description: engine.description,
        ...(engine.descriptionKey ? { descriptionKey: engine.descriptionKey } : {}),
        binaryNames: engine.binaryNames,
        targets: engine.targets(process.platform, process.arch),
        installs: installedEnginesFor(engine.id),
        // Rows the engine starts WITHOUT an install record (per-geometry shape
        // components, ADR-0045 §7). Kept beside `installs` on purpose: the
        // engine card's "installed" state must stay about the engine itself,
        // while the run picker offers these as launch choices.
        launchTargets: engine.runtime?.launchTargets?.() ?? [],
        // Parts of the INSTALLATION the engine manages itself — a front-end
        // runtime every launch goes through, per-geometry shape engines. The
        // card lists them with their own install/remove actions, so an asset
        // that landed during a model download cannot sit on disk invisible.
        assets: engine.runtime?.assets?.() ?? [],
        // The console renders the run form FROM this block: placement owner,
        // which shared controls the build takes, and the operator profile's
        // field schema. A new engine needs no console change (ADR-0045).
        runtime: engineRuntimeInfo(engine),
      })),
    };
  });

  // The placement plan and the catalog gates need the machine reading; the
  // probe shells out to vendor CLIs (seconds), so it is cached briefly and
  // single-flighted — concurrent readers share ONE probe instead of each
  // spawning their own. A stale reading answers immediately and refreshes in
  // the background, so a catalog read (a memory read, ADR-0056) never waits
  // on a re-probe.
  let detectCache: { at: number; report: DetectReport } | null = null;
  let detectFlight: Promise<DetectReport> | null = null;
  const runDetectProbe = (): Promise<DetectReport> => {
    if (detectFlight) return detectFlight;
    detectFlight = detectDependencies()
      .then((report) => {
        detectCache = { at: Date.now(), report };
        return report;
      })
      .finally(() => {
        detectFlight = null;
      });
    return detectFlight;
  };
  const cachedDetect = async (): Promise<DetectReport> => {
    if (detectCache && Date.now() - detectCache.at < 60_000) return detectCache.report;
    if (detectCache) {
      void runDetectProbe().catch(() => undefined);
      return detectCache.report;
    }
    return runDetectProbe();
  };

  // Dependency probe + per-engine default target. Runs vendor CLIs with short
  // timeouts; a missing tool is a failed check row, never an error. A plain
  // call answers from the shared 60 s cache (the market's silent fit-hint
  // read must not spawn nvidia-smi/vulkaninfo/rocminfo/clinfo on every page
  // visit); `?refresh=1` — the engines page's explicit Detect button — issues
  // a fresh pass, joining one already in flight, and FEEDS the cache above.
  app.post('/api/admin/local-models/detect', async (req) => {
    const refresh = String((req.query as { refresh?: string } | undefined)?.refresh ?? '') === '1';
    const report = refresh ? await runDetectProbe() : await cachedDetect();
    // The recommendation is per-engine catalog data: adding an engine with a
    // `recommendTarget` automatically extends this map (ADR-0045).
    return { status: 'ok' as const, report, recommended: recommendTargets(summarizeDetect(report)) };
  });

  // Release availability: which catalog targets the CURRENT release actually
  // ships, per engine. The console disables the chips with no asset instead of
  // letting the install click discover it. Cached briefly — GitHub rate limits
  // are shared across every console on this host.
  let availabilityCache: { at: number; rows: EngineAvailability[] } | null = null;
  app.get('/api/admin/local-models/engines/availability', async () => {
    if (availabilityCache && Date.now() - availabilityCache.at < 600_000) {
      return { status: 'ok' as const, checkedAt: availabilityCache.at, engines: availabilityCache.rows };
    }
    // No transport argument: the probe resolves the market's own route inside its
    // try, so a proxy refusal lands in that row's `error` instead of a 500 here.
    const rows = await Promise.all(ENGINES.map((engine) => probeEngineAvailability(engine)));
    availabilityCache = { at: Date.now(), rows };
    return { status: 'ok' as const, checkedAt: availabilityCache.at, engines: rows };
  });

  // The engine's OWN model catalog (ADR-0045 §5, ADR-0056). Served from the
  // stale-while-revalidate store: the committed seed or the last verified
  // snapshot, whichever is newer — a memory read, no network, nothing a
  // request can hang on. A read of a stale table kicks a BACKGROUND
  // revalidation; `?refresh=1` (the console's refresh button) runs and AWAITS
  // one pass, answering `catalogMeta` either way so the console can state
  // whether it is looking at a revalidated snapshot, a stale one, or the seed.
  // The gates travel with it so the console can annotate a size with what it
  // still needs, BEFORE the click.
  app.get('/api/admin/local-models/engines/:id/catalog', async (req, reply) => {
    const engine = engineById(String((req.params as { id?: string }).id ?? ''));
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    const forceRefresh = String((req.query as { refresh?: string }).refresh ?? '') === '1';
    let catalog = null;
    if (forceRefresh) {
      catalog = await refreshCatalogNow(engine);
    } else {
      noteCatalogRead(engine);
    }
    if (!catalog) catalog = effectiveCatalog(engine);
    const catalogMeta = catalogMetaFor(engine);
    if (!catalog) {
      return {
        status: 'ok' as const,
        catalog: null,
        code: 'no-catalog' as const,
        message: 'this engine ships no model table',
        ...(catalogMeta ? { catalogMeta } : {}),
      };
    }
    const machine = summarizeDetect(await cachedDetect());
    const engineVersion = installedEngineVersion(engine.id);
    const assets = engineAssets(engine);
    const engineInstalled = catalogEngineInstalled(engine, assets);
    const gates: Record<string, Record<string, ReturnType<typeof catalogModelGate>>> = {};
    for (const family of catalog.families) {
      const rows: Record<string, ReturnType<typeof catalogModelGate>> = {};
      for (const model of family.models) {
        const gate = catalogModelGate(model, {
          ...(engineVersion ? { engineVersion } : {}),
          machine,
          component: launchedBy(family.layout),
          engineInstalled,
          assets,
        });
        if (!gate.ok) rows[model.id] = gate;
      }
      if (Object.keys(rows).length > 0) gates[family.id] = rows;
    }
    // A failed forced refresh is reported beside the STILL-SERVED table —
    // stale beats empty — and `catalogMeta.lastError` carries the same fact.
    const refreshError = forceRefresh ? (catalogMeta?.lastError ?? null) : null;
    return { status: 'ok' as const, catalog, gates, ...(catalogMeta ? { catalogMeta } : {}), ...(refreshError ? { refreshError } : {}) };
  });

  // Install one catalog model: the engine's pinned files, at the engine's
  // commit, verified against the engine's own digests. Streaming NDJSON, one stream
  // per repo anchor file, so two sizes download side by side and the market's
  // transfer strip can cancel either.
  app.post('/api/admin/local-models/engines/:id/catalog/download', async (req, reply) => {
    const engine = engineById(String((req.params as { id?: string }).id ?? ''));
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
      return reply.status(400).send({ status: 'error', code: 'engine-disabled', message: engineDisabledMessage(engine) });
    }
    // Install exactly the table the console showed: the effective catalog
    // (snapshot ?? seed), never a bare runtime read that could disagree with
    // what was on screen a moment ago (ADR-0056).
    const catalog = effectiveCatalog(engine);
    if (!catalog) {
      return reply.status(404).send({
        status: 'error',
        code: 'no-catalog',
        message: 'this engine ships no model table',
      });
    }
    const body = (req.body ?? {}) as { family?: unknown; model?: unknown; repo?: unknown; mmproj?: unknown; attachments?: unknown; restart?: unknown };
    const restart = body.restart === true;
    const familyId = typeof body.family === 'string' ? body.family : '';
    const modelId = typeof body.model === 'string' ? body.model : '';
    const repo = typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined;
    // The optional attachments the console had ticked: a drafter sidecar and a
    // vision pack are features, not launch preconditions. Absent = everything
    // pinned (the historical full set); required roles are never filtered.
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter((value): value is string => typeof value === 'string')
      : undefined;
    // A size id is NOT unique inside a family (several repos ship an `NVFP4`
    // row). `repo` selects the one the console actually showed; without it an
    // ambiguous request is refused instead of installing the first match.
    const lookup = resolveCatalogModel(catalog, familyId, modelId, repo);
    if (!lookup.ok) {
      const message = lookup.reason === 'unknown-family'
        ? `unknown catalog family '${familyId}'`
        : lookup.reason === 'unknown-model'
          ? `unknown catalog model '${modelId}'`
          : lookup.reason === 'unknown-repo'
            ? `repo '${repo}' declares no catalog model '${modelId}'`
            : `catalog model '${modelId}' is declared by several repositories; a repo is required`;
      return reply.status(400).send({ status: 'error', message });
    }
    const model = lookup.model;
    // Every layout is installable: a family the engine reads in place needs only
    // its GGUF (the tokenizer is prepared by the build), a ready-pack family
    // needs its pinned files in their roles (the download IS the placement), and
    // a shape-pack family needs its pack file beside the component the engine
    // runs. What differs is the ANCHOR the registry row points at — resolved
    // once by the catalog reader (`model.anchor`), so this route and the
    // console cannot disagree.
    const anchorPath = model.anchor ?? (model.files.find((file) => file.role === 'dense') ?? model.files[0]).path;
    const anchor = model.files.find((file) => file.path === anchorPath) ?? model.files[0];

    // The projector and the optional-role files (a drafter sidecar, a vision
    // pack) are the attachments: the weights are engine-agnostic bytes, while
    // these are feature choices the operator may keep off the disk. Absence of
    // the flags keeps the historical set (everything pinned); the pack, the
    // PLE table and the tokenizer are never optional.
    const includeMmproj = body.mmproj !== false;
    // What the size NEEDS is annotated by the catalog read (`gates`) and the
    // console shows it beside the control; the download itself is NEVER gated
    // (ADR-0045, 2026-12-08 amendment): the engine couples to the platform, the
    // weights are engine-agnostic bytes, and only the runtime launch verdict
    // decides compatibility. This route downloads WEIGHTS; it never installs an
    // engine's parts as a side effect of a model click.

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const transferId = `model:${model.repo}/${anchor.path}`;
    const t = startEngineTransfer(raw, transferId);
    let lastProgress = 0;
    try {
      const onEvent = (event: ModelDownloadEvent) => {
        if (event.type === 'progress') {
          const now = Date.now();
          if (now - lastProgress < 100 && event.downloaded !== event.total) return;
          lastProgress = now;
        }
        t.send(modelEventToPayload(event));
      };
      const result = await downloadCatalogModel({
        repo: model.repo,
        ...(model.revision ? { revision: model.revision } : {}),
        files: model.files,
        anchor: anchor.path,
        ...(includeMmproj && model.mmproj ? { mmproj: model.mmproj } : {}),
        ...(model.tokenizer ? { tokenizer: model.tokenizer } : {}),
        ...(attachments ? { attachments } : {}),
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        onEvent,
      });
      // Close the loop: "downloaded" is not "runnable". A model whose launch
      // input the ENGINE derives (a pack, or the in-place tokenizer) is prepared
      // right here, so download → prepare → run needs no third click. A refused
      // start is REPORTED, never silent: the operator can always start it by hand
      // (the model stays `buildable`, so its Pack button is still there), which is
      // the retry path when a long pack dies halfway.
      const prepare = result.ok
        ? await prepareAfterDownload({ id: result.installed.id, filePath: result.installed.filePath }, engine.id)
        : undefined;
      t.send({
        type: 'result',
        status: result.ok ? 'ok' : 'error',
        ...(result.ok
          ? { installed: result.installed, resumedFrom: result.resumedFrom, ...(prepare ? { prepare } : {}) }
          : { code: result.code, error: result.error }),
      });
      if (result.ok) requestPoolRefresh();
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', code: aborted ? 'download-aborted' : 'install-failed', error: aborted ? 'download cancelled' : message });
    }
    t.finish();
  });

  // Recent release tags for the version picker. llama.cpp walks its prerelease
  // stream; a single-channel engine answers with its one tag.
  app.get('/api/admin/local-models/engines/:id/releases', async (req, reply) => {
    const engine = engineById(String((req.params as { id?: string }).id ?? ''));
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    try {
      // Version choice is the engine's business: a nightly-tag engine ships
      // `listTags`, a single-channel engine answers with its one release tag.
      const tags = engine.listTags
        ? await engine.listTags(localGitHubTransport())
        : [(await engine.resolveRelease(localGitHubTransport())).tag];
      return { status: 'ok', tags };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'release lookup failed';
      return { status: 'error', message };
    }
  });

  // Streaming install. One NDJSON stream per engine, so downloads of DIFFERENT
  // engines run side by side while two clicks on the SAME engine serialise
  // inside the installer's lock.
  app.post('/api/admin/local-models/engines/:id/install', async (req, reply) => {
    const engineId = String((req.params as { id?: string }).id ?? '');
    const engine = engineById(engineId);
    if (!engine) {
      return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    }
    if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
      return reply.status(400).send({ status: 'error', code: 'engine-disabled', message: engineDisabledMessage(engine) });
    }
    const body = (req.body ?? {}) as { target?: unknown; version?: unknown; restart?: unknown };
    const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined;
    const version = typeof body.version === 'string' && body.version.trim() ? body.version.trim() : undefined;
    const restart = body.restart === true;

    // A build the machine cannot run is a 500 MB download that dies at launch:
    // the engine declares what each target needs (`requires`), the dependency
    // probe answers it, and a mismatch is refused HERE. A probe that could not
    // run at all is a soft failure — offline machines keep every chip usable
    // (the same rule the release-availability probe follows).
    const targets = engine.targets(process.platform, process.arch);
    const wanted = targets.find((row) => row.id === (target ?? targets[0]?.id));
    if (wanted && wanted.requires.length > 0) {
      try {
        const report = await cachedDetect();
        const okDeps = new Set(report.checks.filter((check) => check.ok).map((check) => check.id));
        // Only requirements the probe actually answered can veto: a check the
        // platform never produces (`intel-sycl` on a machine without the tool)
        // still reports `ok: false`, which IS an answer.
        const missing = wanted.requires.filter((dep) => !okDeps.has(dep));
        if (missing.length > 0) {
          return reply.status(409).send({
            status: 'error',
            code: 'target-requirements-unmet',
            missing,
            message: `the ${wanted.label} build needs ${missing.join(', ')}, which this machine does not report — pick another target or install the runtime first`,
          });
        }
      } catch {
        // No probe answer: never block on an unknown.
      }
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    // The transfer id names the engine AND the build target: a CUDA install and a CPU
    // install of the same engine are independent transfers.
    const transferId = `engine:${engineId}:${target ?? 'auto'}`;
    const t = startEngineTransfer(raw, transferId);
    let lastProgress = 0;
    try {
      const result = await installEngine({
        engineId,
        ...(target ? { target } : {}),
        ...(version ? { version } : {}),
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        onEvent: (event) => {
          // Coalesce byte ticks to one per 100ms; stage events always pass.
          if (event.type === 'progress') {
            const now = Date.now();
            if (now - lastProgress < 100 && event.downloaded !== event.total) return;
            lastProgress = now;
          }
          t.send(installEventToPayload(event));
        },
      });
      // The upgrade sweep runs BEFORE the result goes out, so a `refresh()`
      // triggered by that result can never resurrect the old version row: by
      // then the record and the directory agree.
      // Verdicts read the runtime the install just wrote. A list that ran
      // while the engine's front-end was still absent stays on that refusal
      // until something re-derives it (ADR-0045 §13).
      if (result.ok) rescanInstalledModels();
      if (result.ok && result.supersededDir) {
        // The usage probe is async (it health-checks live runs), so the
        // decision is resolved here and handed over: the sweep itself stays
        // synchronous and completes before the result is reported.
        const keep = await engineDirInUse(path.resolve(result.supersededDir));
        pruneSupersededInstall(result.supersededDir, () => keep);
      }
      // `supersededDir` is internal housekeeping (the console renders only
      // `installed`), so it never rides the wire.
      const payload: Record<string, unknown> = { ...result };
      delete payload.supersededDir;
      t.send({ type: 'result', status: result.ok ? 'ok' : 'error', ...payload });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', ok: false, code: aborted ? 'download-aborted' : 'install-failed', error: aborted ? 'download cancelled' : message });
    }
    t.finish();
  });

  // Cancel a transfer the operator walked away from (keepalive fetch on page
  // leave). The .part files stay staged; the next click resumes.
  app.post('/api/admin/local-models/engines/transfers/cancel', async (req) => {
    const body = (req.body ?? {}) as { transferId?: unknown };
    const transferId = typeof body.transferId === 'string' ? String(body.transferId) : '';
    const entry = liveTransfers.get(transferId);
    if (!entry) return { status: 'ok', cancelled: false };
    entry.abort.abort(new Error('cancelled by the console'));
    return { status: 'ok', cancelled: true };
  });

  // Active transfer snapshots for a refreshed / newly opened console. The
  // NDJSON streams are detached when a page reloads, but the gateway-side jobs
  // keep running; the market and engines pages poll this to re-attach their
  // progress bars instead of showing a Download button while bytes are moving.
  app.get('/api/admin/local-models/engines/transfers', async () => {
    const now = Date.now();
    pruneFinishedTransfers(now);
    return {
      status: 'ok' as const,
      transfers: [...liveTransfers.values()].map((entry) => ({
        transferId: entry.transferId,
        phase: 'active' as const,
        run: { ...entry.run },
        startedAt: entry.startedAt,
        updatedAt: entry.updatedAt,
      })),
      finished: [...finishedTransfers.entries()].map(([transferId, row]) => ({
        transferId,
        phase: row.phase,
        ...(row.run ? { run: { ...row.run } } : {}),
        endedAt: row.endedAt,
      })),
    };
  });

  app.delete('/api/admin/local-models/engines/:id', async (req, reply) => {
    const engineId = String((req.params as { id?: string }).id ?? '');
    if (!engineById(engineId)) {
      return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    }
    const target = String((req.query as { target?: unknown }).target ?? '').trim();
    if (!target) {
      return reply.status(400).send({ status: 'error', message: 'target is required (an engine may have several installs)' });
    }
    // A build a LIVE run is serving must not be deleted: its record names the
    // ABSOLUTE binary path, so a run started from this directory would keep a
    // process alive (POSIX: on an unlinked binary, unrestartable) while the
    // console can no longer see the install it came from. Same rule the model
    // delete applies to weights, and the same helper the upgrade sweep uses.
    const record = installedEngineFor(engineId, target);
    if (record && await engineBuildInUse(path.resolve(record.installDir))) {
      return reply.status(409).send({
        status: 'error',
        code: 'engine-in-use',
        message: 'a run is using this build; stop it before uninstalling the engine',
      });
    }
    const result = uninstallEngine(engineId, target);
    if (!result.ok) return reply.status(400).send({ status: 'error', message: result.error ?? 'uninstall failed' });
    return { status: 'ok' };
  });

  // Install one part of the INSTALLATION (a front-end runtime, a shape engine). Same NDJSON protocol as the engine install, on its own stream
  // (`asset:<engine>:<asset>`), so it cancels independently and its bytes never
  // mix with the engine's own progress.
  app.post('/api/admin/local-models/engines/:id/assets/install', async (req, reply) => {
    const engine = engineById(String((req.params as { id?: string }).id ?? ''));
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
      return reply.status(400).send({ status: 'error', code: 'engine-disabled', message: engineDisabledMessage(engine) });
    }
    if (!engine.runtime?.installAsset) {
      return reply.status(400).send({ status: 'error', message: `${engine.name} declares no installable assets` });
    }
    const assetId = typeof (req.body as { asset?: unknown } | null)?.asset === 'string'
      ? (req.body as { asset: string }).asset.trim()
      : '';
    const restart = (req.body as { restart?: unknown } | null)?.restart === true;
    if (!assetId) return reply.status(400).send({ status: 'error', message: 'asset is required' });
    // The asset's id must be one the engine DECLARES: the console echoes ids
    // from the same list, so an unknown one is a stale page or a hand-made
    // request, never something to pass through.
    if (!(engine.runtime.assets?.() ?? []).some((asset) => asset.id === assetId)) {
      return reply.status(404).send({ status: 'error', message: `unknown asset '${assetId}'` });
    }
    // The installer CLEARS its destination before extracting, and the front-end
    // is shared by every run of the engine, so a live run holds these files
    // exactly like it holds the engine build (DELETE /engines/:id refuses the
    // same way). Answer before the hijack: nothing is streamed, nothing unpacked.
    if (await engineRunsLive(engine.id)) {
      return reply.status(409).send({
        status: 'error',
        code: 'asset-in-use',
        message: 'a run of this engine is live; stop it before reinstalling installation files',
      });
    }
    // The machine summary is resolved BEFORE the hijack: the probe shells out to
    // vendor CLIs, and a shape install picks its target from it.
    const detect = summarizeDetect(await cachedDetect());

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const transferId = `asset:${engine.id}:${assetId}`;
    const t = startEngineTransfer(raw, transferId);
    let lastProgress = 0;
    try {
      const result = await engine.runtime.installAsset(assetId, {
        signal: t.signal,
        detect,
        ...(restart ? { restart: true } : {}),
        onEvent: (event) => {
          if (event.type === 'progress') {
            const now = Date.now();
            if (now - lastProgress < 100 && event.downloaded !== event.total) return;
            lastProgress = now;
          }
          t.send(installEventToPayload(event));
        },
      });
      // A shape engine clears a catalog gate and a front-end unblocks every
      // launch, so the cached per-model verdicts must be re-derived here — the
      // same rule the engine install follows.
      if (result.ok) rescanInstalledModels();
      t.send({ type: 'result', status: result.ok ? 'ok' : 'error', ...result });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({
        type: 'result',
        status: 'error',
        ok: false,
        code: aborted ? 'download-aborted' : 'install-failed',
        error: aborted ? 'download cancelled' : message,
      });
    }
    t.finish();
  });

  // Remove one installation asset (a shape engine, or the gateway-owned
  // front-end tree). A live run of the engine holds these files, and a pinned
  // workspace is refused by the engine itself.
  app.delete('/api/admin/local-models/engines/:id/assets/:asset', async (req, reply) => {
    const engineId = String((req.params as { id?: string }).id ?? '');
    const engine = engineById(engineId);
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    if (!engine.runtime?.removeAsset) {
      return reply.status(400).send({ status: 'error', message: `${engine.name} declares no removable assets` });
    }
    const assetId = String((req.params as { asset?: unknown }).asset ?? '').trim();
    if (!assetId) return reply.status(400).send({ status: 'error', message: 'asset is required' });
    if (await engineRunsLive(engineId)) {
      return reply.status(409).send({
        status: 'error',
        code: 'asset-in-use',
        message: 'a run of this engine is live; stop it before removing installation files',
      });
    }
    const result = await engine.runtime.removeAsset(assetId);
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    rescanInstalledModels();
    return { status: 'ok' };
  });

  // ---- HuggingFace marketplace ------------------------------------------

  // The Recommended tab's data plane: a persisted SWR snapshot of Hub-trending
  // GGUF repos. Failures never 5xx — the snapshot (or the console's seed) is
  // the answer, with `meta.stale`/`meta.lastError` saying what happened.
  app.get('/api/admin/local-models/hf/recommended', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const query = req.query as { refresh?: unknown; wait?: unknown; force?: unknown };
    const flag = (value: unknown) => value === '1' || value === 'true';
    const answer = await readHfRecommended({
      refresh: flag(query.refresh),
      wait: flag(query.wait),
      force: flag(query.force),
    });
    void warmHfModelPayloads(answer.items.map((item) => item.repo));
    return {
      status: 'ok' as const,
      ...answer,
    };
  });

  // Exact Hub metadata for a small set of repos. The Recommended tab's pinned
  // picks are editorial, not trending, so their cards would otherwise be the
  // only rows without downloads/likes. One round trip hydrates them; a repo
  // the Hub no longer serves is reported in `missing`, never as a 5xx (the
  // curated copy still renders, just without figures).
  app.get('/api/admin/local-models/hf/summaries', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    const query: unknown = req.query;
    const rawParam = query !== null && typeof query === 'object' && 'repos' in query ? query.repos : undefined;
    const raw = typeof rawParam === 'string' ? rawParam : '';
    const repos = [...new Set(raw.split(',').map((repo) => repo.trim()).filter(Boolean))];
    if (repos.length === 0) return reply.status(400).send({ status: 'error', message: 'repos is required' });
    if (repos.length > 20) return reply.status(400).send({ status: 'error', message: 'at most 20 repos per read' });
    const invalid = repos.find((repo) => !isValidRepoId(repo));
    if (invalid) return reply.status(400).send({ status: 'error', message: `invalid model id: ${invalid}` });
    const settled = await Promise.allSettled(repos.map((repo) => fetchHfModelSummary(repo, undefined, req.signal, refresh)));
    const models = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const missing = repos.filter((_, index) => settled[index].status === 'rejected');
    void warmHfModelPayloads(models.map((model) => model.id));
    return {
      status: 'ok' as const,
      models,
      ...(missing.length > 0 ? { missing } : {}),
    };
  });

  // Model-card search (GGUF-serving repos, most-downloaded first). Failures
  // degrade to an empty list + message instead of a 5xx: a rate-limited Hub
  // must still render the rest of the page.
  app.get('/api/admin/local-models/hf/search', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    const query = String((req.query as { q?: unknown }).q ?? '');
    const limit = Number((req.query as { limit?: unknown }).limit ?? 24);
    const clampedLimit = Number.isFinite(limit) ? limit : 24;
    try {
      const answer = await searchHfModelsWithMeta(query, clampedLimit, { queueSignal: req.signal, refresh });
      void warmHfModelPayloads(answer.models.map((model) => model.id));
      return {
        status: 'ok' as const,
        models: answer.models,
        endpoint: hfEndpoint(),
        stale: answer.stale,
        fetchedAt: answer.fetchedAt,
        ...(answer.lastError ? { lastError: answer.lastError } : {}),
      };
    } catch (err) {
      const limited = hfRateLimitDetails(err);
      return {
        status: 'ok' as const,
        models: [],
        endpoint: hfEndpoint(),
        message: err instanceof Error ? err.message : 'search failed',
        ...(limited ?? {}),
      };
    }
  });

  // The file tree of one repo: every GGUF with real byte size + LFS sha256,
  // which the quant picker and the download verifier both need. Split-weight
  // shards collapse into ONE entry anchored at shard 1 (`shardCount` + the
  // `parts` list the group download sends back) with the summed byte size —
  // a shard is never a downloadable unit of its own.
  //
  // The console aborts this read at 20 s. The payload assembly lives in
  // local/hf.ts: tree + compat + quant-label fill run concurrently inside one
  // budget, a finished answer is cached by repo (fresh 12 h, stale served
  // while revalidating), and a slow/failed enrichment returns partial
  // metadata instead of failing the expand.
  app.get('/api/admin/local-models/hf/model', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const query = req.query as { id?: unknown; refresh?: string };
    const refresh = query.refresh === '1';
    const repo = String(query.id ?? '');
    if (!isValidRepoId(repo)) {
      return reply.status(400).send({ status: 'error', message: 'invalid model id' });
    }
    const hit = peekHfModelPayload(repo);
    if (hit && !refresh) {
      if (hit.stale && (hit.retryAt ?? 0) <= Date.now()) {
        void loadHfModelPayload(repo, { background: true }).catch(() => undefined);
      }
      return hit.data;
    }
    try {
      return await loadHfModelPayload(repo, { queueSignal: req.signal, refresh });
    } catch (err) {
      const limited = hfRateLimitDetails(err);
      if (limited) {
        return reply.status(429).send({
          status: 'error',
          ...limited,
          message: err instanceof Error ? err.message : 'tree lookup rate limited',
        });
      }
      return reply.status(502).send({ status: 'error', message: err instanceof Error ? err.message : 'tree lookup failed' });
    }
  });

  // Installed model list + disk usage in one read (the management card).
  // `diskUsageBytes` counts the whole tree (staged `.part` files included);
  // `partialBytes` is the share an interrupted download staged and the
  // retention sweep will reclaim.
  app.get('/api/admin/local-models/models', async () => {
    // A pairing produced by an older scan schema is re-derived ONCE on the
    // read path the console paints from (the `META_SCAN_VERSION` rule applied
    // to the draft scan): a widened engine answer — e.g. a shape family's
    // pinned MTP sidecar — must not stay invisible on cached rows until the
    // operator happens to press Detect.
    const models = listInstalledModels().map((row) => (
      row.draftMatch && row.draftMatch.scan !== DRAFT_SCAN_VERSION
        ? refreshCompanionMatchFor(row.id) ?? row
        : row
    ));
    return {
      status: 'ok' as const,
      models,
      diskUsageBytes: modelsDiskUsage(),
      partialBytes: modelPartBytes(),
    };
  });

  // Streaming model download. One NDJSON stream per file (`model:<repo>/<file>`)
  // so several quant downloads run side by side; cancel goes through the
  // shared transfers map (the /engines/transfers/cancel route above). The
  // caller passes the tree API's size + LFS sha256 so a finished download is
  // verified before it becomes a registry row (spliced resume is refused).
  // A split-weight model arrives as `files` (every shard, shard 1 first) and
  // registers ONE row anchored at shard 1; the transfer id names that anchor.
  app.post('/api/admin/local-models/models/download', async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: unknown; filename?: unknown; size?: unknown; sha256?: unknown; files?: unknown; companions?: unknown; restart?: unknown };
    const repo = typeof body.repo === 'string' ? body.repo : '';
    const restart = body.restart === true;
    const filename = typeof body.filename === 'string' ? body.filename : '';
    const groupParts = Array.isArray(body.files)
      ? body.files
          .map((part) => {
            const row = (part ?? {}) as { path?: unknown; size?: unknown; sha256?: unknown };
            return {
              path: typeof row.path === 'string' ? row.path : '',
              size: typeof row.size === 'number' && Number.isFinite(row.size) && row.size > 0 ? row.size : undefined,
              sha256: typeof row.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(row.sha256) ? row.sha256.toLowerCase() : undefined,
            };
          })
          .filter((part) => part.path)
      : [];
    const companions: HfCompanionInput[] = parseHfCompanions(body.companions);
    if (!repo || (groupParts.length < 2 && !filename)) {
      return reply.status(400).send({ status: 'error', message: 'repo and filename (or files) are required' });
    }
    const size = typeof body.size === 'number' && Number.isFinite(body.size) && body.size > 0 ? body.size : undefined;
    const sha256 = typeof body.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(body.sha256) ? body.sha256.toLowerCase() : undefined;

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const anchor = groupParts.length >= 2 ? groupParts[0].path : filename;
    const transferId = `model:${repo}/${anchor}`;
    const t = startEngineTransfer(raw, transferId);
    let lastProgress = 0;
    try {
      const onEvent = (event: ModelDownloadEvent) => {
        if (event.type === 'progress') {
          const now = Date.now();
          if (now - lastProgress < 100 && event.downloaded !== event.total) return;
          lastProgress = now;
        }
        t.send(modelEventToPayload(event));
      };
      const result = groupParts.length >= 2
        ? await downloadHfModelGroup({
            repo,
            parts: groupParts,
            ...(companions.length > 0 ? { companions } : {}),
            ...(restart ? { restart: true } : {}),
            signal: t.signal,
            onEvent,
          })
        : await downloadHfModel({
            repo,
            filename,
            ...(size != null ? { size } : {}),
            ...(sha256 ? { sha256 } : {}),
            ...(companions.length > 0 ? { companions } : {}),
            ...(restart ? { restart: true } : {}),
            signal: t.signal,
            onEvent,
          });
      t.send({
        type: 'result',
        status: result.ok ? 'ok' : 'error',
        ...(result.ok
          ? { installed: result.installed, resumedFrom: result.resumedFrom }
          : { code: result.code, error: result.error }),
      });
      // A new row is a new routable `local/<id>` (ADR-0044 §6) — resync now so
      // /v1/models and the pool see it without a restart.
      if (result.ok) requestPoolRefresh();
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', code: aborted ? 'download-aborted' : 'install-failed', error: aborted ? 'download cancelled' : message });
    }
    t.finish();
  });

  // Streaming companion-ONLY download: the extra files a repo ships beside its
  // weights, fetched WITHOUT weights and WITHOUT a registry row (the market
  // footer button). Bytes land where a later weights install fetches them, so
  // that install skips them via the verified mark. A companion never becomes
  // an installed row — it is only reachable through the model that owns it.
  app.post('/api/admin/local-models/models/companions/download', async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: unknown; companions?: unknown; restart?: unknown };
    const repo = typeof body.repo === 'string' ? body.repo : '';
    const restart = body.restart === true;
    const companions = parseHfCompanions(body.companions);
    if (!repo || companions.length === 0) {
      return reply.status(400).send({ status: 'error', message: 'repo and companions are required' });
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    const transferId = `companions:${repo}`;
    const t = startEngineTransfer(raw, transferId);
    let lastProgress = 0;
    try {
      const onEvent = (event: ModelDownloadEvent) => {
        if (event.type === 'progress') {
          const now = Date.now();
          if (now - lastProgress < 100 && event.downloaded !== event.total) return;
          lastProgress = now;
        }
        t.send(modelEventToPayload(event));
      };
      const result = await downloadHfCompanions({
        repo,
        companions,
        ...(restart ? { restart: true } : {}),
        signal: t.signal,
        onEvent,
      });
      t.send({
        type: 'result',
        status: result.ok ? 'ok' : 'error',
        ...(result.ok ? { files: result.files } : { code: result.code, error: result.error }),
      });
    } catch (err) {
      const aborted = t.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      t.send({ type: 'result', status: 'error', code: aborted ? 'download-aborted' : 'install-failed', error: aborted ? 'download cancelled' : message });
    }
    t.finish();
  });

  // Soft probe of known on-disk libraries (HuggingFace cache / LM Studio /
  // Ollama). Discovery only — never dials their HTTP APIs. The Path source
  // needs no entry here. `sync` reports the background beat's last run; the
  // switch state lives in the settings response.
  app.get('/api/admin/local-models/libraries', async () => ({
    status: 'ok' as const,
    libraries: listLibrarySources(),
    sync: librarySyncState(),
  }));

  // One explicit scan of every source the operator switched ON. The same
  // engine feeds the periodic beat; a call that lands while a run is in
  // flight is refused instead of stacking a second walk.
  app.post('/api/admin/local-models/libraries/sync', async (_req, reply) => {
    if (librarySyncState().running) {
      return reply.status(409).send({
        status: 'error',
        code: 'sync-running',
        message: 'a library sync is already running',
      });
    }
    const sources = resolveLibrarySyncSources();
    if (sources.length === 0) {
      return reply.status(400).send({
        status: 'error',
        code: 'no-sources',
        message: 'enable at least one library source first',
      });
    }
    return { status: 'ok' as const, sync: syncLibraries(sources) };
  });

  // Import .gguf files that already exist on this machine. `source` selects
  // the discovery path (`path` | `huggingface` | `lmstudio` | `ollama`);
  // `path` is required only for the Path source. Records point at the
  // original files — nothing is copied, and deleting an imported row keeps
  // the file on disk.
  app.post('/api/admin/local-models/models/import', async (req, reply) => {
    const body = (req.body ?? {}) as { path?: unknown; source?: unknown };
    const sourceRaw = typeof body.source === 'string' ? body.source.trim().toLowerCase() : 'path';
    const source = (
      sourceRaw === 'huggingface' || sourceRaw === 'lmstudio' || sourceRaw === 'ollama' || sourceRaw === 'path'
        ? sourceRaw
        : null
    ) as LibrarySourceId | null;
    if (!source) {
      return reply.status(400).send({
        status: 'error',
        message: 'source must be path, huggingface, lmstudio, or ollama',
      });
    }
    const result =
      source === 'path'
        ? (() => {
            const target = typeof body.path === 'string' ? body.path.trim() : '';
            if (!target) return null;
            return importLocalModels(target);
          })()
        : importFromLibrary(source);
    if (!result) {
      return reply.status(400).send({ status: 'error', message: 'path is required' });
    }
    if (result.imported.length > 0) requestPoolRefresh();
    return {
      status: 'ok' as const,
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors,
    };
  });

  // Which chosen companions are already on disk (verified) — the market's
  // picker badges them and counts only the rest, so a dialog reopened after a
  // download states what is already there instead of offering the bytes again.
  app.post('/api/admin/local-models/models/companions/check', async (req, reply) => {
    const body = (req.body ?? {}) as { repo?: unknown; companions?: unknown };
    const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
    if (!isValidRepoId(repo)) {
      return reply.status(400).send({ status: 'error', message: 'repo is required' });
    }
    const companions = parseHfCompanions(body.companions);
    return { status: 'ok' as const, files: companionLocalStates(repo, companions) };
  });

  // Re-pair every installed model with the drafters AND projectors on disk.
  // Import and download already do this; the button repeats it after a file
  // arrives.
  app.post('/api/admin/local-models/models/companions/detect', async () => ({
    status: 'ok' as const,
    models: refreshCompanionMatches(),
  }));

  // A hand-picked drafter file for the run page's "custom" source. Read-only:
  // the caller saves the returned kind/path through the profile route.
  app.post('/api/admin/local-models/models/:id/drafts/inspect', async (req, reply) => {
    const params = req.params as { id?: unknown };
    const id = typeof params.id === 'string' ? params.id : '';
    const model = readInstalledModels()[id];
    if (!model) return reply.status(404).send({ status: 'error', code: 'not-found', message: 'model is not installed' });
    const rawBody = req.body;
    const body = rawBody && typeof rawBody === 'object' ? rawBody as Record<string, unknown> : {};
    const engine = typeof body.engine === 'string' && body.engine.trim()
      ? body.engine.trim()
      : (sortEnginesByOperatorOrder(launchableEngines())[0]?.id ?? '');
    const runtime = engineById(engine)?.runtime;
    const inspect = runtime?.inspectDraftFile;
    if (!inspect) {
      return reply.status(409).send({ status: 'error', code: 'no-custom-drafter', message: `${engine} does not take a custom drafter file` });
    }
    const filePath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!filePath) return reply.status(400).send({ status: 'error', code: 'path-required', message: 'a drafter file path is required' });
    const meta = readGgufMeta(model.filePath);
    const verdict = inspect({ filePath, modelPath: model.filePath, meta: meta.ok ? meta : null, binary: serverBinaryFor(engine) });
    if (!verdict.ok) {
      return reply.status(409).send({
        status: 'error',
        code: verdict.code,
        message: verdict.error,
        ...(verdict.candidate ? { candidate: verdict.candidate } : {}),
      });
    }
    return {
      status: 'ok' as const,
      candidate: verdict.candidate ?? {
        id: `artifact:${path.resolve(filePath)}`,
        source: 'artifact' as const,
        kind: Object.entries(verdict.patch).find(([key]) => key !== 'draftModel')?.[1] ?? '',
        ...(verdict.label ? { label: verdict.label } : {}),
        filePath: path.resolve(filePath),
        filename: path.basename(filePath),
        needsFile: true,
        auto: false,
        available: true,
      },
      patch: verdict.patch,
    };
  });

  // Attach a projector / draft head / LoRA adapter / control vector to an
  // installed row. This is the ONLY way a steering repo's file reaches a
  // launch: such a repo ships no weights, so the market ladder has no size to
  // hang the download on (`POST …/models/install` would install a file no
  // engine can serve). The header decides what the file IS; a checkpoint is
  // refused, because hanging weights on a row registers a second model no
  // verdict ever sees. Warnings are facts about THIS row (layer count, arch),
  // i.e. the launch that would otherwise silently do nothing.
  app.post('/api/admin/local-models/models/:id/companions', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await attachModelCompanion(id, {
      ...(typeof body.path === 'string' && body.path.trim() ? { path: body.path.trim() } : {}),
      ...(typeof body.repo === 'string' && body.repo.trim() ? { repo: body.repo.trim() } : {}),
      ...(typeof body.file === 'string' && body.file.trim() ? { file: body.file.trim() } : {}),
      ...(typeof body.size === 'number' && Number.isFinite(body.size) ? { size: body.size } : {}),
      ...(typeof body.sha256 === 'string' && body.sha256.trim() ? { sha256: body.sha256.trim() } : {}),
    });
    if (!result.ok) {
      const status =
        result.code === 'not-found' ? 404
          : result.code === 'download-failed' ? 502
            : result.code === 'adapter-as-target' ? 409
              : 400;
      return reply.status(status).send({ status: 'error', code: result.code, message: result.error });
    }
    return {
      status: 'ok' as const,
      model: result.model,
      role: result.role,
      path: result.path,
      already: result.already,
      warnings: result.warnings,
    };
  });

  // Detach one companion and reclaim its bytes (unless another row lists the
  // same file). The weights are untouched and the row stays installed.
  app.delete('/api/admin/local-models/models/:id/companions', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    // `?path=` first: a proxy may strip a DELETE body, and this route's whole
    // input is one string. The body stays a fallback for a caller that sends it.
    const query = req.query as { path?: unknown };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = (typeof query.path === 'string' && query.path.trim()) || (typeof body.path === 'string' ? body.path.trim() : '');
    if (!raw) return reply.status(400).send({ status: 'error', code: 'invalid-file', message: 'a companion path is required' });
    const result = detachModelCompanion(id, raw);
    if (!result.ok) {
      const status = result.code === 'not-found' ? 404 : 500;
      return reply.status(status).send({ status: 'error', code: result.code, message: result.error });
    }
    return { status: 'ok' as const, model: result.model };
  });

  app.delete('/api/admin/local-models/models/:id', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    // Deleting under a LIVE engine is worse than disabling under one: the
    // process keeps running from weights this route is about to unlink (on
    // Windows the delete fails with EBUSY; on POSIX it succeeds against an
    // unlinked inode), and the run record is left pointing at a model that no
    // longer exists — visible in the monitor, impossible to restart. The
    // enable/disable switch already refuses this state for the same reason.
    if (activeRunFor(id)) {
      return reply.status(409).send({
        status: 'error',
        code: 'run-live',
        message: 'the model has a live run; stop it before removing it',
      });
    }
    const result = removeHfModel(id);
    // The files went AFTER the registry write: drop the cached tree totals so
    // the next poll reports the reclaimed bytes.
    invalidateModelsDiskUsage();
    invalidatePartBytes();
    if (!result.ok) {
      return { status: 'error', message: result.error ?? 'remove failed' };
    }
    // The model universe is part of the routable pool (ADR-0044 §6): drop the
    // `local/<id>` registration now instead of at the next restart.
    requestPoolRefresh();
    return { status: 'ok' };
  });

  // ---- Operator launch profiles (ADR-0044 §4 → ADR-0045) ----------------
  // Some engines' command lines need inputs no GGUF header carries (a compiled
  // pack, the MTP draft head, optionally a PLE table and an expert binary), so
  // the profile is operator data stored ON the model record, keyed
  // by engine. The engine's runtime owns validation; this route is a transport.
  // Setting one is what turns a family-matching engine from a badge into a
  // runnable choice.
  const putProfile = async (req: { params: unknown; body: unknown }, reply: import('fastify').FastifyReply, engineId: string) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!engineById(engineId)) {
      return reply.status(404).send({ status: 'error', message: `unknown engine '${engineId}'` });
    }
    const body = (req.body ?? {}) as { profile?: unknown };
    const raw = body.profile ?? req.body;
    const result = setEngineProfile(id, engineId, raw);
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    requestPoolRefresh();
    return { status: 'ok' as const, model: result.model };
  };

  const deleteProfile = async (req: { params: unknown }, engineId: string) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const result = setEngineProfile(id, engineId, null);
    if (!result.ok) return { status: 'error' as const, code: result.code, message: result.error };
    requestPoolRefresh();
    return { status: 'ok' as const, model: result.model };
  };

  app.put<{ Params: { id: string; engine: string } }>('/api/admin/local-models/models/:id/profiles/:engine', async (req, reply) =>
    putProfile(req, reply, String(req.params.engine ?? ''))
  );

  app.delete<{ Params: { id: string; engine: string } }>('/api/admin/local-models/models/:id/profiles/:engine', async (req) =>
    deleteProfile(req, String(req.params.engine ?? ''))
  );

  // ---- Model name (ADR-0044 §7) ------------------------------------------
  // The name becomes the gateway id tail: `local/<name>`. Renaming RETIRES the
  // old id, so the answer names every config spot still pointing at it — tier
  // member pins, combos, key policies, gateway-internal model picks. Nothing is
  // rewritten: the operator moves those references deliberately (loud, never
  // silent). An empty value resets to the automatically derived name; a record
  // never goes nameless, because its name is also what the console shows and
  // what the launched server answers as.
  app.put('/api/admin/local-models/models/:id/name', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const body = (req.body ?? {}) as { name?: unknown };
    const before = readInstalledModels()[id];
    if (!before) return reply.status(404).send({ status: 'error', message: 'model is not installed' });
    const previousGatewayId = localModelId(before);
    const result = setModelName(id, body.name);
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    const gatewayId = localModelId(result.model);
    const references: { kind: 'tier' | 'combo' | 'key' | 'setting'; ref: string }[] = [];
    if (gatewayId !== previousGatewayId) {
      const config = loadConfig();
      for (const tier of ['lite', 'plus', 'pro', 'ultra'] as const) {
        for (const rule of config.tiers?.[tier]?.members ?? []) {
          if (rule.pattern === previousGatewayId) references.push({ kind: 'tier', ref: `${tier}: ${rule.pattern}` });
        }
      }
      for (const pattern of config.tiers?.exclude ?? []) {
        if (pattern === previousGatewayId) references.push({ kind: 'tier', ref: `exclude: ${pattern}` });
      }
      for (const combo of config.combos ?? []) {
        const hit = combo.models.some((member) => (typeof member === 'string' ? member : member.id) === previousGatewayId);
        if (hit) references.push({ kind: 'combo', ref: combo.id });
      }
      for (const key of config.apiKeys ?? []) {
        if (key.modelAccess?.models?.includes(previousGatewayId)) {
          references.push({ kind: 'key', ref: `${key.name} (${key.id})` });
        }
      }
      // A decider pick may name this model directly or stand in for a CHAIN that
      // contains it (a combo, ADR-0001 §4) — both are references the operator
      // must move. A bare tier alias is deliberately not reported: it claims a
      // pool the tier rows above already cover, and the alias itself survives
      // the model's retirement.
      const deciderRefs: { ref: string; picked?: string }[] = [
        { ref: 'judge.model', picked: config.judge?.model },
        { ref: 'systemone.defaultModel', picked: config.systemone?.defaultModel },
        { ref: 'defaultModels.translation', picked: config.defaultModels?.translation },
      ];
      for (const { ref, picked } of deciderRefs) {
        const name = (picked || '').trim();
        if (!name) continue;
        if (name === previousGatewayId) {
          references.push({ kind: 'setting', ref });
          continue;
        }
        const viaCombo = (config.combos ?? []).find(
          (combo) => combo.id === name &&
            combo.models.some((member) => (typeof member === 'string' ? member : member.id) === previousGatewayId)
        );
        if (viaCombo) references.push({ kind: 'setting', ref: `${ref} → combo ${viaCombo.id}` });
      }
    }
    // The registration id changed: the pool must re-list this model under the
    // new `local/<name>` now, not at the next restart (ADR-0044 §6).
    requestPoolRefresh();
    return {
      status: 'ok' as const,
      model: result.model,
      gatewayId,
      ...(gatewayId !== previousGatewayId ? { previousGatewayId } : {}),
      references,
    };
  });

  // ---- Operator enable/disable switch ------------------------------------
  // `enabled: false` retires the gateway id (`local/<…>`) but keeps the file
  // and the registry row: /v1/models omits it, no client can address it, and
  // the run page no longer offers it. A model with a LIVE run is refused —
  // disabling would orphan an adopted engine the stop button then cannot see.
  app.put('/api/admin/local-models/models/:id/enabled', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const body = (req.body ?? {}) as { enabled?: unknown };
    // Explicit boolean only: a typo (`{enabled: "false"}`, `{}`) must not read
    // as `false` and silently unregister a model's gateway id.
    if (typeof body.enabled !== 'boolean') {
      return reply.status(400).send({ status: 'error', code: 'invalid-body', message: '`enabled` must be true or false' });
    }
    const enabled = body.enabled;
    const record = readInstalledModels()[id];
    if (!record) return reply.status(404).send({ status: 'error', message: 'model is not installed' });
    if (!enabled && activeRunFor(id)) {
      return reply.status(409).send({
        status: 'error',
        code: 'run-live',
        message: 'the model has a live run; stop it before disabling',
      });
    }
    const result = setModelEnabled(id, enabled);
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    requestPoolRefresh();
    return { status: 'ok' as const, model: result.model };
  });

  // ---- Settings (mirror / token / storage dir) ---------------------------

  // One read for the settings page: every effective value plus where it came
  // from, so the UI can badge "page config / environment variable / default".
  // The token is never returned in clear — just whether one is set and its last
  // 4 chars.
  app.get('/api/admin/local-models/settings', async () => {
    const stored = readLocalModelSettings();
    const endpoint = resolveHfEndpoint();
    const token = resolveHfToken();
    const dir = resolveModelsDir();
    const egress = resolveLocalEgress();
    const downloadConnections = resolveDownloadConnections();
    const pipIndex = resolvePipIndex();
    return {
      status: 'ok' as const,
      hfEndpoint: endpoint.url,
      hfEndpointSource: endpoint.source,
      hfEndpointStored: stored.hfEndpoint ?? '',
      /** Operator-added mirror rows, shown beside the built-in presets. Picker
       *  data only: the effective mirror is `hfEndpoint` above. */
      hfEndpointPresets: stored.hfEndpointPresets ?? [],
      hfTokenSet: token.source !== 'none',
      hfTokenSource: token.source,
      hfTokenHint: token.token ? `••••${token.token.slice(-4)}` : '',
      modelsDir: dir.dir,
      modelsDirSource: dir.source,
      defaultModelsDir: defaultModelsDir(),
      /** Python package index for spawned pip installs (engine front-ends):
       *  effective URL + source, and the console-stored override ('' unset). */
      pipIndex: pipIndex.url,
      pipIndexSource: pipIndex.source,
      pipIndexStored: stored.pipIndex ?? '',
      /** The market's egress route (ADR-0022 / ADR-0044) and where it came from. */
      egress: egress.egress,
      egressSource: egress.source,
      /** `proxy` picked and an endpoint exists. False with `egress: 'proxy'`
       *  means every read will refuse — the console warns before that. */
      proxyEndpointConfigured: localProxyConfigured(),
      /** Engine-level setup values per engine id (ADR-0045 §10), validated on
       *  write by the owning engine's `setup.normalize`. */
      engineSetup: stored.engineSetup ?? {},
      /** The per-engine console switch (ADR-0045 §10). Only disabled rows are
       *  stored — the console reads this map for the switches' current state. */
      engines: stored.engines ?? {},
      /** The operator's engine preference order (ADR-0045 amendment
       *  2026-12-13), empty = catalog order alone. The engine card paints it
       *  and its up arrow writes it back. */
      engineOrder: stored.engineOrder ?? [],
      /** Library auto-sync opt-ins (ADR-0043): only `true` rows are stored,
       *  and a source is scanned only while its row is on. */
      librarySync: stored.librarySync ?? {},
      /** Parallel range connections per large download (ADR-0059) and where
       *  the effective value came from (1 = sequential). */
      downloadConnections: downloadConnections.connections,
      downloadConnectionsSource: downloadConnections.source,
      /** The path each engine uses when nothing is pinned — the console shows
       *  these in the setup form, so the operator sees the directory a launch
       *  will use. Computed by each engine's own setup.resolve. */
      engineSetupResolved: Object.fromEntries(
        ENGINES.flatMap((engine) => {
          const resolve = engine.runtime?.setup?.resolve;
          if (!resolve) return [];
          const resolved = resolve({ binary: installedEnginesFor(engine.id)[0]?.binaries[0] });
          return Object.keys(resolved).length > 0 ? [[engine.id, resolved]] : [];
        })
      ),
    };
  });

  // Partial update: omitted keys stay unchanged; an explicit empty string
  // clears a field (falling back to env/default). The token field uses the
  // same rule but the UI only ever sends it when the operator typed a new
  // one, so an accidental clear means deliberately saving an empty field.
  app.put('/api/admin/local-models/settings', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stored = readLocalModelSettings();
    const egressBefore = resolveLocalEgress().egress;
    if (body.egress !== undefined) {
      if (body.egress !== 'direct' && body.egress !== 'proxy') {
        return reply.status(400).send({ status: 'error', message: "egress must be 'direct' or 'proxy'" });
      }
      // `direct` is the built-in default, so it is stored by ABSENCE — one
      // spelling of the default, not two disk shapes that mean the same thing.
      if (body.egress === 'proxy') stored.egress = 'proxy';
      else delete stored.egress;
    }
    if (typeof body.hfEndpoint === 'string') {
      const value = normalizeMirrorUrl(body.hfEndpoint);
      if (value && !isMirrorUrl(value)) {
        return reply.status(400).send({ status: 'error', message: 'mirror URL must start with http:// or https://' });
      }
      if (value) stored.hfEndpoint = value;
      else delete stored.hfEndpoint;
    }
    // Operator-added mirror presets: the WHOLE list per call (add and remove
    // are both a list replacement), validated so the picker never renders a
    // row the market cannot dial or a row with no chip text. Built-in presets
    // are not stored here. The console always sends objects (the add dialog
    // collects URL + label); read-side tolerance for bare strings is for files
    // this field briefly stored, not a second write contract.
    if (body.hfEndpointPresets !== undefined) {
      if (!Array.isArray(body.hfEndpointPresets)) {
        return reply.status(400).send({ status: 'error', message: 'hfEndpointPresets must be an array of { url, label }' });
      }
      const presets: HfMirrorPreset[] = [];
      for (const raw of body.hfEndpointPresets) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return reply.status(400).send({ status: 'error', message: 'every mirror preset must be an object with url and label' });
        }
        const entry = raw as Record<string, unknown>;
        if (typeof entry.url !== 'string' || typeof entry.label !== 'string') {
          return reply.status(400).send({ status: 'error', message: 'every mirror preset needs a url and a label' });
        }
        const value = normalizeMirrorUrl(entry.url);
        if (!value) continue;
        if (!isMirrorUrl(value)) {
          return reply.status(400).send({ status: 'error', message: `mirror preset '${value}' must start with http:// or https://` });
        }
        const label = entry.label.trim();
        if (!label) {
          return reply.status(400).send({ status: 'error', message: `mirror preset '${value}' needs a label` });
        }
        if ([...label].length > HF_MIRROR_PRESET_LABEL_MAX) {
          return reply.status(400).send({
            status: 'error',
            message: `mirror label '${label}' is longer than ${HF_MIRROR_PRESET_LABEL_MAX} characters`,
          });
        }
        if (!presets.some((preset) => preset.url === value)) presets.push({ url: value, label });
      }
      if (presets.length > HF_MIRROR_PRESETS_MAX) {
        return reply.status(400).send({ status: 'error', message: `at most ${HF_MIRROR_PRESETS_MAX} mirror presets` });
      }
      if (presets.length > 0) stored.hfEndpointPresets = presets;
      else delete stored.hfEndpointPresets;
    }
    if (typeof body.hfToken === 'string') {
      const value = body.hfToken.trim();
      if (value) stored.hfToken = value;
      else delete stored.hfToken;
    }
    if (typeof body.modelsDir === 'string') {
      const value = body.modelsDir.trim();
      if (value) stored.modelsDir = value;
      else delete stored.modelsDir;
    }
    if (typeof body.pipIndex === 'string') {
      const value = normalizeMirrorUrl(body.pipIndex);
      if (value && !isMirrorUrl(value)) {
        return reply.status(400).send({ status: 'error', message: 'pip index URL must start with http:// or https://' });
      }
      if (value) stored.pipIndex = value;
      else delete stored.pipIndex;
    }
    // Engine setup (ADR-0045 §10): per-engine string maps, validated by the
    // OWNING engine's normalize — the route knows no field names. An empty
    // object clears that engine's setup.
    if (body.engineSetup !== undefined) {
      if (!body.engineSetup || typeof body.engineSetup !== 'object' || Array.isArray(body.engineSetup)) {
        return reply.status(400).send({ status: 'error', message: 'engineSetup must be an object keyed by engine id' });
      }
      const next = { ...(stored.engineSetup ?? {}) };
      for (const [engineId, raw] of Object.entries(body.engineSetup as Record<string, unknown>)) {
        const engine = engineById(engineId);
        const spec = engine?.runtime?.setup;
        if (!engine || !spec) {
          return reply.status(400).send({ status: 'error', message: `engine '${engineId}' takes no setup` });
        }
        const normalized = spec.normalize(raw);
        if (!normalized.ok) {
          return reply.status(400).send({ status: 'error', message: normalized.error });
        }
        if (Object.keys(normalized.setup).length > 0) next[engineId] = normalized.setup;
        else delete next[engineId];
      }
      if (Object.keys(next).length > 0) stored.engineSetup = next;
      else delete stored.engineSetup;
    }
    // Engine console switches (ADR-0045 §10): per-engine `{ enabled: boolean }`,
    // explicit boolean only (the same rule as the model enabled route — a typo
    // must not read as `false` and silently disable an engine). Only rows that
    // DIVERGE from the engine's default state are stored: for an engine that
    // is enabled by default `true` deletes the entry, for one whose EngineDef
    // declares `enabledByDefault: false` `false` does — absence always means
    // the default, never a stale override.
    //
    // A flip deliberately does NOT rescan the installed models. The cached
    // verdicts in `installed.json` are display-only: every enforcement point
    // (launch, install, build, tune) asks `resolveEngineEnabled` itself, so a
    // disabled engine is refused on the click regardless of what any cache
    // says. The console pages read the engine catalog's `enabled` flag beside
    // the cached verdicts, so the badge/picker updates with the next catalog
    // read — no full meta re-derivation can be justified by a display refresh.
    if (body.engines !== undefined) {
      if (!body.engines || typeof body.engines !== 'object' || Array.isArray(body.engines)) {
        return reply.status(400).send({ status: 'error', message: 'engines must be an object keyed by engine id' });
      }
      const next = { ...(stored.engines ?? {}) };
      for (const [engineId, raw] of Object.entries(body.engines as Record<string, unknown>)) {
        const engine = engineById(engineId);
        if (!engine) {
          return reply.status(400).send({ status: 'error', message: `unknown engine '${engineId}'` });
        }
        const enabled = (raw as { enabled?: unknown } | null)?.enabled;
        if (typeof enabled !== 'boolean') {
          return reply.status(400).send({ status: 'error', message: `engine '${engineId}' needs an explicit enabled boolean` });
        }
        if (isEngineEnabledByDefault(engine.enabledByDefault) === enabled) delete next[engineId];
        else next[engineId] = { enabled };
      }
      if (Object.keys(next).length > 0) stored.engines = next;
      else delete stored.engines;
    }
    // Operator engine preference order (ADR-0045 amendment 2026-12-13): the
    // WHOLE list per call — the engine card sends it after every move. Unknown
    // ids are refused (a typo must not become an inert row), duplicates
    // collapse at their first position, order is trimmed. A list whose
    // EFFECTIVE order equals the catalog order — and an empty list — is stored
    // by absence: absence is the one spelling of the default.
    if (body.engineOrder !== undefined) {
      if (!Array.isArray(body.engineOrder)) {
        return reply.status(400).send({ status: 'error', message: 'engineOrder must be an array of engine ids' });
      }
      const order: string[] = [];
      for (const raw of body.engineOrder) {
        if (typeof raw !== 'string') {
          return reply.status(400).send({ status: 'error', message: 'engineOrder must be an array of engine ids' });
        }
        const id = raw.trim();
        if (!id || order.includes(id)) continue;
        if (!engineById(id)) {
          return reply.status(400).send({ status: 'error', message: `unknown engine '${id}'` });
        }
        order.push(id);
      }
      const catalogOrder = sortEnginesForConsole(ENGINES).map((engine) => engine.id);
      const effective = [...order, ...catalogOrder.filter((id) => !order.includes(id))];
      if (order.length === 0 || JSON.stringify(effective) === JSON.stringify(catalogOrder)) delete stored.engineOrder;
      else stored.engineOrder = order;
    }
    // Library auto-sync switches (ADR-0043). Per source, explicit boolean —
    // `true` stores, `false` deletes (absence is "off"). Storing a flip never
    // scans: the console's own Sync Now call is the immediate run, and a flip
    // made straight through the API is picked up by the periodic beat.
    if (body.librarySync !== undefined) {
      if (!body.librarySync || typeof body.librarySync !== 'object' || Array.isArray(body.librarySync)) {
        return reply.status(400).send({ status: 'error', message: 'librarySync must be an object keyed by library id' });
      }
      const next = { ...(stored.librarySync ?? {}) };
      for (const [rawSource, rawEnabled] of Object.entries(body.librarySync as Record<string, unknown>)) {
        const source = rawSource as (typeof LIBRARY_SYNC_SOURCE_IDS)[number];
        if (!LIBRARY_SYNC_SOURCE_IDS.includes(source)) {
          return reply.status(400).send({
            status: 'error',
            message: `unknown library '${rawSource}' (expected ${LIBRARY_SYNC_SOURCE_IDS.join(', ')})`,
          });
        }
        if (typeof rawEnabled !== 'boolean') {
          return reply.status(400).send({ status: 'error', message: `library '${source}' needs an explicit boolean` });
        }
        if (rawEnabled) next[source] = true;
        else delete next[source];
      }
      if (Object.keys(next).length > 0) stored.librarySync = next;
      else delete stored.librarySync;
    }
    // Parallel download connections (ADR-0059): an integer in
    // [1, MAX_DOWNLOAD_CONNECTIONS]; the built-in default is stored by ABSENCE,
    // matching the egress rule (one spelling of the default on disk).
    if (body.downloadConnections !== undefined) {
      const value = body.downloadConnections;
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > MAX_DOWNLOAD_CONNECTIONS
      ) {
        return reply.status(400).send({
          status: 'error',
          message: `downloadConnections must be an integer between 1 and ${MAX_DOWNLOAD_CONNECTIONS}`,
        });
      }
      if (value === DEFAULT_DOWNLOAD_CONNECTIONS) delete stored.downloadConnections;
      else stored.downloadConnections = value;
    }
    try {
      writeLocalModelSettings(stored);
    } catch (err) {
      return reply.status(500).send({ status: 'error', message: err instanceof Error ? err.message : 'could not save settings' });
    }
    // Release availability measures the selected route. Hub metadata is shared
    // across routes and the market can explicitly refresh it on the new one.
    if (resolveLocalEgress().egress !== egressBefore) {
      availabilityCache = null;
    }
    return { status: 'ok' };
  });

  // The DFlash2 drafter (ADR-0045 §13), delegated to whichever engine declares
  // `drafterFetch` — the route holds no engine name (ADR-0049 §2). A start
  // never downloads the artefact; the engine card on the engines page runs the
  // engine's own fetch into its data directory. An engine that declares none
  // answers `no-drafter`, and the console hides the row it never offered. The
  // operator's engine order picks among multiple declarers.
  const drafterEngine = () => sortEnginesByOperatorOrder(launchableEngines()).find((engine) => engine.runtime?.drafterFetch) ?? null;

  app.get('/api/admin/local-models/settings/drafter', async () => {
    const fetch = drafterEngine()?.runtime?.drafterFetch;
    if (!fetch) return { status: 'ok' as const, available: false, present: false, dir: '', job: null, noDrafter: true };
    return { status: 'ok' as const, ...fetch.status() };
  });

  app.post('/api/admin/local-models/settings/drafter', async (_req, reply) => {
    const fetch = drafterEngine()?.runtime?.drafterFetch;
    if (!fetch) return reply.status(409).send({ status: 'error', code: 'no-drafter', message: 'no registered engine offers a drafter fetch' });
    const result = fetch.start();
    if (!result.ok) {
      return reply.status(409).send({ status: 'error', code: result.code, message: result.error });
    }
    return { status: 'ok' as const, job: result.job };
  });

  app.delete('/api/admin/local-models/settings/drafter', async () => {
    const fetch = drafterEngine()?.runtime?.drafterFetch;
    return { status: 'ok' as const, job: fetch ? fetch.cancel() : null };
  });

  // Latency probe for the mirror presets (and any custom URL): a HEAD to the
  // base URL with a 4s cap. Server-side on purpose — a browser fetch would
  // trip the mirrors' CORS; round-trip time is what the picker sorts by.
  app.post('/api/admin/local-models/settings/mirrors/ping', async (req) => {
    const raw = typeof (req.body as { url?: unknown } | null)?.url === 'string'
      ? (req.body as { url: string }).url.trim()
      : '';
    if (!/^https?:\/\//i.test(raw)) {
      return { status: 'error', message: 'invalid URL' };
    }
    const started = Date.now();
    try {
      // Probed over the market's OWN route: a latency number measured on a
      // different path than the downloads take would be a lie the picker sorts by.
      const res = await localTransport()(raw, {
        method: 'HEAD',
        headers: { 'User-Agent': 'omnicell-router' },
        signal: AbortSignal.timeout(4000),
      });
      await res.body?.cancel().catch(() => undefined);
      return { status: 'ok' as const, ok: true, ms: Date.now() - started, code: res.status };
    } catch (err) {
      return { status: 'ok' as const, ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : 'ping failed' };
    }
  });

  // ---- Server-side directory browser (the console's folder picker) -------

  // One listing per call: dirs always; files when `files=1`. Optional `ext` is a
  // comma-separated extension list (no dots) — empty means every file. No path
  // on Windows enumerates drives (the picker's start screen); elsewhere it
  // falls back to the home directory. Every ok payload also carries `home` and
  // `places` (a flexible quick-jump list — today HF / LM Studio / Ollama, any
  // future root is just another row). With `models=1` (a model-file picker)
  // file entries carry a model `role` when one is recognizable and the
  // gateway's own `.sha256` / `.part` sidecars are never listed; ordinary file
  // listings skip both. Read-only.
  app.get('/api/admin/local-models/fs', async (req, reply) => {
    const raw = String((req.query as { path?: unknown }).path ?? '').trim();
    const wantFiles = String((req.query as { files?: unknown }).files ?? '') === '1';
    const wantModels = String((req.query as { models?: unknown }).models ?? '') === '1';
    const exts = String((req.query as { ext?: unknown }).ext ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean);
    const home = os.homedir();
    const places = listFsPlaces();

    type FsEntry = { name: string; path: string; type: 'dir' | 'file'; role?: string };
    type FsOk = {
      status: 'ok';
      path: string;
      parent: string | null;
      home: string;
      places: Array<{ id: string; path: string; labelKey: string }>;
      entries: FsEntry[];
    };

    const listDir = (dir: string): FsOk | { status: 'error'; message: string } => {
      let resolved: string;
      try {
        resolved = path.resolve(dir);
      } catch {
        return { status: 'error', message: 'invalid path' };
      }
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(resolved, { withFileTypes: true });
      } catch (err) {
        return { status: 'error', message: err instanceof Error ? err.message : 'could not read the directory' };
      }
      const entries: FsEntry[] = [];
      for (const d of dirents) {
        try {
          if (d.isDirectory()) {
            entries.push({ name: d.name, path: path.join(resolved, d.name), type: 'dir' });
          } else if (wantFiles && d.isFile()) {
            if (wantModels && isInternalSidecarName(d.name)) continue;
            if (exts.length === 0 || exts.some((ext) => d.name.toLowerCase().endsWith(`.${ext}`))) {
              const filePath = path.join(resolved, d.name);
              const role = wantModels ? classifyModelFileRole(filePath) : null;
              entries.push({ name: d.name, path: filePath, type: 'file', ...(role ? { role } : {}) });
            }
          }
        } catch {
          // A raced deletion or a permission oddity — skip the entry, keep the listing.
        }
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) : a.type === 'dir' ? -1 : 1));
      const parent = path.dirname(resolved);
      return { status: 'ok' as const, path: resolved, parent: parent !== resolved ? parent : null, home, places, entries };
    };

    if (!raw) {
      if (process.platform === 'win32') {
        const drives: FsEntry[] = [];
        for (let code = 65; code <= 90; code++) {
          const drive = `${String.fromCharCode(code)}:\\`;
          try {
            if (fs.existsSync(drive)) drives.push({ name: drive, path: drive, type: 'dir' });
          } catch {
            // Unreadable drive letter — skip it.
          }
        }
        return { status: 'ok' as const, path: '', parent: null, home, places, entries: drives };
      }
      return listDir(home);
    }
    const result = listDir(raw);
    if (result.status === 'ok') return result;
    // The requested dir may not exist yet (a fresh models dir before the first
    // download, a renamed path) — climb to the nearest existing ancestor so
    // the picker still opens somewhere sensible instead of dead-ending.
    let cur = path.resolve(raw);
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      const attempt = listDir(cur);
      if (attempt.status === 'ok') return attempt;
    }
    return reply.status(400).send(result);
  });

  // ---- Runs (launch / stop / logs) ---------------------------------------

  // Adopt survivors of a previous gateway lifetime (fire-and-forget at route
  // registration = server boot).
  void restoreLocalRuns();
  // A part is only kept for the next RETRY; one whose model is never fetched
  // again has no registry row to delete (ADR-0022), so boot + an hourly pass
  // reclaim it.
  startAbandonedPartSweep();

  // The placement-plan panel (`localModels.runPlanTitle`): what a launch of this
  // model on this engine target would place where (and the ctx/ngl the runner
  // would resolve).
  app.get('/api/admin/local-models/plan', async (req, reply) => {
    const q = req.query as {
      modelId?: unknown; engine?: unknown; target?: unknown; ctx?: unknown; kvq8?: unknown; ngl?: unknown;
      headroom?: unknown; extraArgs?: unknown;
    };
    const modelId = String(q.modelId ?? '');
    const stored = readInstalledModels()[modelId];
    if (!stored) return reply.status(404).send({ status: 'error', message: 'unknown model' });
    // The console asks for a plan on every control change, so the drafter and
    // projector pairing is refreshed here too: a head or mmproj file that
    // arrived after the last import is paired by the time the panel draws it
    // (the write happens only when a pairing changed, never on an unchanged
    // refresh).
    const model = refreshCompanionMatchFor(stored.id) ?? stored;
    // No engine named: the first launchable one that can serve this model in
    // the operator's engine order (unlisted engines keep the registry ranking
    // after them), else that list's first launch target. Never a hardcoded
    // engine id — that would silently break the day llama.cpp is not
    // installed.
    const launchOrder = sortEnginesByOperatorOrder(launchableEngines());
    const engineId =
      String(q.engine ?? '') ||
      launchOrder.find((candidate) => model.meta?.engines?.[candidate.id]?.serves)?.id ||
      launchOrder[0]?.id ||
      '';
    const engine = engineById(engineId);
    if (!engine) return reply.status(404).send({ status: 'error', message: 'unknown engine' });
    const installs = installedEnginesFor(engineId);
    const target = String(q.target ?? '') || installs.find((i) => i.target !== 'cpu')?.target || installs[0]?.target || '';
    const targetDef = engine.targets(process.platform, process.arch).find((t) => t.id === target);
    const kvq8 = String(q.kvq8 ?? '1') !== '0';
    // The resource switch ("leave room" vs "full performance"): one budget
    // input shared by the preview and the launch (preview ≠ launch is the bug
    // ADR-0043 names), inert for an engine-owned placement.
    const headroom = String(q.headroom ?? '1') !== '0';
    const meta = model.meta ?? null;
    const report = await cachedDetect();
    // The machine card's facts ride every plan response — the same cached
    // probe the planner's totals come from. Free memory is display-only.
    const machine = {
      gpus: report.gpus,
      vramMb: report.vramMb ?? null,
      vramFreeMb: report.vramFreeMb ?? null,
      ramBytes: os.totalmem(),
      ramFreeBytes: os.freemem(),
    };
    const header = readGgufMetaCached(model.filePath, { fileType: true });
    const input = {
      sizeBytes: model.size,
      meta: meta
        ? {
            ok: true as const,
            ...(header.fileType != null ? { fileType: header.fileType } : {}),
            ...(meta.arch ? { arch: meta.arch } : {}),
            ...(meta.layers != null ? { layers: meta.layers } : {}),
            ...(meta.maxCtx != null ? { maxCtx: meta.maxCtx } : {}),
            ...(meta.experts != null ? { experts: meta.experts } : {}),
            ...(meta.expertsUsed != null ? { expertsUsed: meta.expertsUsed } : {}),
            ...(meta.heads != null ? { heads: meta.heads } : {}),
            ...(meta.kvHeads != null ? { kvHeads: meta.kvHeads } : {}),
            ...(meta.headDim != null ? { headDim: meta.headDim } : {}),
            ...(meta.embedding != null ? { embedding: meta.embedding } : {}),
          }
        : null,
      ...(report.vramMb != null ? { vramMb: report.vramMb } : {}),
      ramBytes: os.totalmem(),
      backend: targetDef?.backend ?? 'cpu',
      kvElemBytes: kvq8 ? KV_ELEM_Q8_0 : 2,
      headroom,
    };
    const requestedCtx = Number(q.ctx ?? 0);
    // A real reading this host took (Speed / Tune), per engine. Display only:
    // it never feeds the planner, but it is the ONLY speed answer for a pack
    // the gateway cannot introspect (no header, no declared load model), so the
    // card shows
    // it instead of an empty estimate.
    const measured = benchmarkFor(model, engineId);
    // The exact process(es) this launch would spawn. Built by the runner's own
    // plan path (ADR-0045) with `preview`, so nothing is written or reserved;
    // a model that cannot launch answers its refusal here instead of failing
    // the whole plan panel.
    const previewOptions: Partial<LocalRunOptions> = {
      ctx: Number.isFinite(requestedCtx) && requestedCtx >= 256 ? Math.floor(requestedCtx) : 0,
      ngl: (targetDef?.backend ?? 'cpu') === 'cpu' ? -1 : (Number(q.ngl ?? -1) >= 0 ? Math.floor(Number(q.ngl)) : -1),
      kvCacheQ8: kvq8,
      headroom,
      extraArgs: typeof q.extraArgs === 'string' && q.extraArgs.trim()
        ? q.extraArgs.trim().split(/\s+/).slice(0, 32)
        : [],
    };
    const [preview, detectedStorage] = await Promise.all([
      previewLocalLaunch({
        modelId,
        engine: engineId,
        ...(target ? { target } : {}),
        options: previewOptions,
        detect: report,
      }).catch((err: unknown): { ok: false; code: string; error: string } => ({
        ok: false,
        code: 'preview-failed',
        error: err instanceof Error ? err.message : String(err),
      })),
      detectStorageForPath(model.filePath),
    ]);
    const storageInfo = detectedStorage.media !== 'unknown' || detectedStorage.device || detectedStorage.mount
      ? detectedStorage
      : undefined;
    const command = preview.ok
      ? { command: preview.command }
      : { command: null, commandError: preview.error };
    // ADR-0044 §5 / ADR-0045: an engine that owns its own placement has no
    // `-ngl` to preview. Answering with layer bars
    // would be a preview of a decision the engine makes internally — the exact
    // "preview ≠ launch" bug ADR-0043 forbids. Such a plan is DECLARED.
    if (engine.runtime?.placement === 'engine') {
      const spec = engine.runtime.profile;
      const profile = spec ? profileFor(model, engine.id) : undefined;
      // No profile is the NORMAL case (ADR-0045 §8): an engine that derives its
      // own launch inputs gates on `serves()`, not on a stored record. A model
      // the engine cannot serve says so — in the engine's words, naming the
      // missing artefact instead of demanding a directory.
      const verdict = engine.runtime.serves({ modelPath: model.filePath, meta: input.meta, profile });
      if (!verdict.serves) {
        return reply.status(400).send({
          status: 'error',
          code: 'engine-cannot-serve',
          message: verdict.reason ?? `${engine.name} cannot serve this model`,
        });
      }
      const ctx = engineOwnedCtx(engine.runtime, {
        requested: previewOptions.ctx ?? 0,
        profile,
        meta: input.meta,
        sizeBytes: model.size,
        ...(report.vramMb != null ? { vramMb: report.vramMb } : {}),
      });
      // The controls and the form rows for THIS model, not just this engine: one
      // engine may serve several load mechanisms whose launch parameters differ
      // a shape family may take no `--kv` and have no draft depth; an in-place
      // family may have no drafter at all). Sending the engine's table here
      // is what stops the run form from offering a switch the launch ignores.
      const where = {
        modelPath: model.filePath,
        meta: input.meta,
        sizeBytes: model.size,
        headroom,
        ...(target ? { target } : {}),
        ...(report.vramMb != null ? { vramMb: report.vramMb } : {}),
        // The same two host readings the machine card shows: the declared
        // summary's RAM verdict must be about the machine as it is NOW, not
        // about one that has nothing else running.
        ramBytes: machine.ramBytes,
        ramAvailableBytes: machine.ramFreeBytes,
        ...(storageInfo ? { storage: storageInfo } : {}),
        // The stored record the rows are for — an engine whose row set
        // depends on a stored choice narrows here, not in the console.
        profile,
        ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
        ...(model.projectorMatch ? { projectorMatch: model.projectorMatch } : {}),
        engineId: engine.id,
      };
      const modelAccepts = engine.runtime.acceptsFor
        ? engine.runtime.acceptsFor({ modelPath: model.filePath, meta: input.meta, profile })
        : engine.runtime.accepts;
      const modelGroups = spec?.fieldsFor ? spec.fieldsFor(where) : null;
      let resourceEstimate: { vramBytes: number; detail: import('../local/engine-runtime.js').EngineText } | null = null;
      try {
        const estimate = await engine.runtime.estimateResources?.({ ...where, ctx });
        if (estimate && Number.isFinite(estimate.vramBytes) && estimate.vramBytes > 0) resourceEstimate = estimate;
      } catch { /* An unavailable estimate never prevents a valid launch. */ }
      return {
        status: 'ok' as const,
        mode: 'declared' as const,
        resourceEstimate,
        plan: null,
        ngl: -1,
        ctx,
        autoCtx: null,
        target,
        backend: targetDef?.backend ?? 'cpu',
        ...machine,
        ...(storageInfo ? { storage: storageInfo } : {}),
        // The context ladder the console renders (backend-owned — the page
        // mirrors nothing). The engine's own ceiling still applies.
        ctxLadder: [...CTX_LADDER],
        // The engine's own summary of what the launch will pass. The console's
        // command panel renders `command` below; `declaration.argv` stays part
        // of this contract for the declared summary (ADR-0045).
        declaration: spec
          ? spec.describe(profile, ctx, kvq8, where)
          : { argv: [], features: [] },
        ...command,
        // The controls THIS model's launch honours, and the override rows it
        // actually reads (absent = the engine's static groups are the form).
        accepts: modelAccepts,
        ...(modelGroups ? { fields: modelGroups } : {}),
        // The last measured reading for THIS model on THIS engine (Speed /
        // Tune). Absent until one is taken; the console then falls back to the
        // engine's own estimate.
        ...(measured ? { benchmark: measured } : {}),
      };
    }
    const requestedNgl = Number(q.ngl ?? -1);
    const gpuLayersOverride = Number.isFinite(requestedNgl) && requestedNgl >= 0 ? Math.floor(requestedNgl) : undefined;
    // The stored record this launch reads, and the `where` every engine hook
    // sees: the profile is part of it because an engine's FORM depends on it
    // (llama.cpp's draft type decides which knob rows exist), exactly as its
    // paths and attachment do.
    const storedProfile = profileFor(model, engine.id) ?? {};
    const where = {
      modelPath: model.filePath,
      meta: input.meta,
      sizeBytes: model.size,
      headroom,
      ...(report.vramMb != null ? { vramMb: report.vramMb } : {}),
      ramBytes: machine.ramBytes,
      ramAvailableBytes: machine.ramFreeBytes,
      ...(storageInfo ? { storage: storageInfo } : {}),
      profile: storedProfile,
      ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
    };
    // Extra weights this launch loads beside the model (a drafter), resolved by
    // the engine exactly as the spawn plan resolves them. Charged here so the
    // GPU split the panel shows is the split the launch will use.
    const attachment = engine.runtime?.profile?.attachment?.(storedProfile, model.filePath, where);
    const draftInput = attachment
      ? {
          draft: {
            sizeBytes: attachment.sizeBytes,
            meta: attachment.meta,
            ...(attachment.ngl !== undefined ? { ngl: attachment.ngl } : {}),
            ...(attachment.kvElemBytes !== undefined ? { kvElemBytes: attachment.kvElemBytes } : {}),
          },
        }
      : {};
    const ctx = Number.isFinite(requestedCtx) && requestedCtx >= 256 ? Math.floor(requestedCtx) : autoCtx({ ...input, ...draftInput });
    // ngl >= 0 pins the GPU layer count the operator typed on the console;
    // absent, the planner derives the split from the VRAM budget.
    const plan = planPlacement({ ...input, ...draftInput, ctx, ...(gpuLayersOverride != null ? { gpuLayersOverride } : {}) });
    // The profile rows THIS launch reads — narrowed from the stored record (the
    // picked draft type decides which knob groups exist), the same way the
    // declared branch narrows a shape family. One form for every placement
    // mode; the console never matches a field key.
    const modelFields = engine.runtime?.profile?.fieldsFor?.(where) ?? null;
    return {
      status: 'ok' as const,
      plan,
      ngl: nglForPlan(plan),
      autoCtx: autoCtx({ ...input, ...draftInput }),
      target,
      backend: targetDef?.backend ?? 'cpu',
      ...machine,
      ...(storageInfo ? { storage: storageInfo } : {}),
      ctxLadder: [...CTX_LADDER],
      ...command,
      ...(measured ? { benchmark: measured } : {}),
      ...(modelFields ? { fields: modelFields } : {}),
      // The drafter as the launch will load it — path, cost, and the engine's
      // own reason it would not load. `problem` is never a guess: absent means
      // the gateway knows of none.
      ...(attachment
        ? {
            draft: {
              role: attachment.role,
              name: path.basename(attachment.path),
              path: attachment.path,
              bytes: attachment.sizeBytes,
              vramBytes: plan.draftVramBytes ?? 0,
              ...(attachment.problem ? { problem: attachment.problem } : {}),
            },
          }
        : {}),
    };
  });

  // Every run the gateway knows, live health applied. The console polls this.
  app.get('/api/admin/local-models/runs', async () => {
    return { status: 'ok' as const, runs: await listLocalRuns() };
  });

  // The monitor board (ADR-0046): every known run with its gateway-side counters
  // merged in, plus a machine summary. One request serves the page — the launcher's
  // `/runs` poll stays launch-shaped and is not widened into a board payload.
  //
  // Counters are PROCESS-LOCAL (ADR-0046 §4): a gateway restart zeroes them while an
  // adopted run keeps serving, so each row's `stats` is NULL when this process never
  // observed the run — never a blank struct, which the console would print as "0
  // requests" over a record that served plenty under a previous process. The window's
  // own start rides on the summary (`countersSince`) so the page can date it.
  app.get('/api/admin/local-models/monitor', async () => {
    // This request is the sampler's only reason to exist: touch it now and the
    // background beat stops by itself once the console is closed.
    touchMachineSampler();
    const runs = await listLocalRuns();
    const rows = runs.map((run) => ({ run, stats: statsFor(run.id) }));
    // `live` counts what can actually answer right now; `inFlight` is the gauge
    // sum across every run, the number the whole board exists to show.
    const liveRows = runs.filter((run) => run.status === 'ready');
    const inFlight = rows.reduce((sum, row) => sum + (row.stats?.inFlight ?? 0), 0);
    // Counters for runs the registry already pruned are dropped here — a
    // stopped-and-pruned run's traffic must not linger as phantom history. Via
    // the module's own pruner: a read route must not mutate state directly.
    pruneStats(new Set(runs.map((run) => run.id)));
    return {
      status: 'ok' as const,
      runs: rows,
      summary: {
        totalRuns: runs.length,
        liveRuns: liveRows.length,
        inFlight,
        // The gateway's own port, so the board can say where clients point
        // (the same fact the ready-state snippet on /local-run renders).
        gatewayPort: loadConfig().port,
        // Start of the counting window (this process boot). A row with no
        // `stats` predates it, and the page says so instead of printing zeros.
        countersSince: countersSince(),
        now: Date.now(),
      },
      // Host-side readings: the "why" beside the counters' "how fast". Sampling
      // is process-local and reader-driven (see machine-stats.ts), never part of
      // this request's latency.
      machine: machineSnapshot(),
    };
  });

  // Smart launch recommender: asks each eligible engine's `recommendLaunch()`
  // hook for optimal inference options & profile fields, validates via preview,
  // and ranks candidates. When `applyProfile: true`, persists the winning
  // engine's recommended profile atomically and returns the updated model.
  app.post('/api/admin/local-models/recommend', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modelId = String(body.modelId ?? '');
    if (!modelId) return reply.status(400).send({ status: 'error', message: 'modelId is required' });
    const mode = body.mode === 'performance' ? 'performance' : 'balanced';
    const engine = typeof body.engine === 'string' && body.engine.trim() ? body.engine.trim() : undefined;
    const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined;
    const applyProfile = body.applyProfile === true;

    const report = await cachedDetect();
    const rec = await recommendLocalLaunch({
      modelId,
      mode,
      ...(engine ? { engine } : {}),
      ...(target ? { target } : {}),
      detect: report,
    });
    if (!rec.ok) {
      return reply.status(rec.code === 'unknown-model' ? 404 : 400).send({
        status: 'error',
        code: rec.code,
        message: rec.error,
      });
    }

    let model = rec.model;
    let profileApplied = false;
    if (applyProfile && rec.result.best && rec.result.best.profile !== null) {
      const saved = setEngineProfile(model.id, rec.result.best.engine, rec.result.best.profile);
      if (saved.ok) {
        model = saved.model;
        profileApplied = true;
        requestPoolRefresh();
      }
    }

    return {
      status: 'ok' as const,
      ...rec.result,
      profileApplied,
      model,
    };
  });

  // Launch a model on an installed engine target. The body carries the run
  // options; ctx 0 / ngl -1 mean the planner resolves them (the same numbers
  // the /plan preview showed). `forceHostRam` overrides the ADR-0055 host-RAM
  // gate — an explicit operator decision, never implied by another field.
  app.post('/api/admin/local-models/runs', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    // No engine named: the operator's engine order leads the launchable list
    // (ADR-0045 amendment 2026-12-13), the registry ranking is the fallback.
    const engine = typeof body.engine === 'string' && body.engine.trim()
      ? body.engine.trim()
      : (sortEnginesByOperatorOrder(launchableEngines())[0]?.id ?? '');
    const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined;
    if (!modelId) return reply.status(400).send({ status: 'error', message: 'modelId is required' });
    const options = parseRunOptions(body);
    const forceHostRam = body.forceHostRam === true;
    const result = await startLocalRun({ modelId, engine, ...(target ? { target } : {}), options, ...(forceHostRam ? { forceHostRam: true } : {}) });
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    return { status: 'ok' as const, run: result.run };
  });

  app.post('/api/admin/local-models/runs/:id/stop', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const result = stopLocalRun(id);
    if (!result.ok) return reply.status(400).send({ status: 'error', message: result.error ?? 'stop failed' });
    return { status: 'ok' };
  });

  app.get('/api/admin/local-models/runs/:id', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const run = await getLocalRun(id);
    if (!run) return reply.status(404).send({ status: 'error', message: 'unknown run' });
    return { status: 'ok' as const, run };
  });

  // Measure one running model: a fixed prompt, the engine's own token count
  // over wall time. The console's "measure speed" button reads this so the
  // plan panel's ESTIMATE and a real reading can be compared.
  app.post('/api/admin/local-models/runs/:id/benchmark', async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const run = await getLocalRun(id);
    if (!run) return reply.status(404).send({ status: 'error', code: 'unknown-run', message: `unknown run '${id}'` });
    const result = await benchmarkLocalRun(id);
    if (!result.ok) {
      return reply.status(result.code === 'unknown-run' ? 404 : 400).send({ status: 'error', code: result.code, message: result.error });
    }
    // Remember the reading on the model row: it is the only speed answer a pack
    // the gateway cannot introspect will ever have, and the plan
    // card shows it as "measured on this machine".
    const recorded = recordModelBenchmark(run.modelId, run.engine, {
      ...result.result,
      ctx: run.ctx,
      headroom: run.options.headroom,
    });
    return {
      status: 'ok' as const,
      result: result.result,
      ...(recorded.ok ? {} : { persisted: false }),
    };
  });

  // Tune this model: try a few (context, resource mode) pairs, measure each
  // with the same fixed prompt the speed button uses, keep the fastest and save
  // it on the model. One job at a time per model; the console polls the job.
  // `axes` opts into the extra single-variable searches (currently the drafter).
  app.post('/api/admin/local-models/tunes', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const engine = typeof body.engine === 'string' ? body.engine.trim() : '';
    if (!modelId || !engine) return reply.status(400).send({ status: 'error', message: 'modelId and engine are required' });
    // The build target the run form has picked: an engine with several installed
    // builds (a CPU and a GPU one) would otherwise tune whichever build the
    // runner prefers, not the one the operator is looking at.
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    const rawAxes = body.axes && typeof body.axes === 'object' ? (body.axes as Record<string, unknown>) : null;
    const axes = rawAxes ? { drafting: rawAxes.drafting === true } : undefined;
    const result = startTuneJob({ modelId, engine, headroom: body.headroom !== false, ...(target ? { target } : {}), ...(axes ? { axes } : {}) });
    if (!result.ok) return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    return { status: 'ok' as const, job: result.job };
  });

  app.get('/api/admin/local-models/tunes', async () => ({ status: 'ok' as const, jobs: listTuneJobs() }));

  app.get('/api/admin/local-models/tunes/:id', async (req, reply) => {
    const job = getTuneJob(String((req.params as { id?: string }).id ?? ''));
    if (!job) return reply.status(404).send({ status: 'error', message: 'unknown tune job' });
    return { status: 'ok' as const, job };
  });

  app.post('/api/admin/local-models/tunes/:id/cancel', async (req, reply) => {
    const result = cancelTuneJob(String((req.params as { id?: string }).id ?? ''));
    if (!result.ok) return reply.status(400).send({ status: 'error', message: result.error ?? 'cancel failed' });
    return { status: 'ok' as const };
  });

  // The run-log drawer (`localModels.runLogs`): the newest N lines of the run's
  // in-memory ring (engine stdout/stderr plus the gateway's own lifecycle
  // markers).
  app.get('/api/admin/local-models/runs/:id/logs', async (req) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const limit = Number((req.query as { limit?: unknown }).limit ?? 300);
    return { status: 'ok' as const, lines: runLogs(id, Number.isFinite(limit) ? Math.min(Math.max(1, limit), 1000) : 300) };
  });

  // Clear one run's transcript (ring + on-disk snapshot). The run record and
  // its counters stay — only the log goes — and a live run keeps capturing new
  // output. Idempotent: an unknown id answers ok.
  app.delete<{ Params: { id: string } }>('/api/admin/local-models/runs/:id/logs', async (req) => {
    clearRunLog(req.params.id);
    return { status: 'ok' as const };
  });

  // Engine build jobs (ADR-0045 §9): the engine builds the launch input it
  // derives — with the workspace's own tooling — so the operator never runs
  // that tooling by hand. A build is not a run: no port, no health
  // probe; the console polls the job list and the per-job log ring.
  app.post('/api/admin/local-models/builds', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const engine = typeof body.engine === 'string' ? body.engine.trim() : '';
    if (!modelId || !engine) {
      return reply.status(400).send({ status: 'error', message: 'modelId and engine are required' });
    }
    const result = await startBuildJob({ modelId, engine });
    if (!result.ok) {
      return reply.status(400).send({ status: 'error', code: result.code, message: result.error });
    }
    return { status: 'ok' as const, job: result.job };
  });

  app.get('/api/admin/local-models/builds', async () => {
    return { status: 'ok' as const, jobs: listBuildJobs() };
  });

  // The build-log drawer: the newest N lines of the job's in-memory ring.
  app.get('/api/admin/local-models/builds/:id/logs', async (req) => {
    const id = String((req.params as { id?: unknown }).id ?? '');
    const limit = Number((req.query as { limit?: unknown }).limit ?? 300);
    return { status: 'ok' as const, lines: buildLogs(id, Number.isFinite(limit) ? Math.min(Math.max(1, limit), 1000) : 300) };
  });

  // Drop ended run records from the registry (history hygiene; never touches
  // a live run). Counters are dropped with their record — a pruned run's
  // traffic must not linger on the monitor board (ADR-0046 §4).
  app.delete('/api/admin/local-models/runs', async () => {
    const pruned = pruneLocalRuns();
    if (pruned > 0) {
      pruneStats(new Set((await listLocalRuns()).map((run) => run.id)));
    }
    return { status: 'ok' as const, pruned };
  });

  // Drop ONE ended run record. A live run is refused by `deleteLocalRun`, and
  // its counters go with the record — a deleted run's traffic must not linger
  // as phantom history (same rule as the bulk prune above, ADR-0046 §4).
  app.delete('/api/admin/local-models/runs/:id', async (req, reply) => {
    const id = String((req.params as { id?: unknown }).id ?? '');
    const result = deleteLocalRun(id);
    if (!result.ok) {
      const code = result.code === 'not-found' ? 404 : result.code === 'run-live' ? 409 : 500;
      return reply.code(code).send({ status: 'error' as const, code: result.code, error: result.error });
    }
    dropStats(id);
    return { status: 'ok' as const };
  });}
