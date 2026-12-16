/**
 * Smart launch recommender for `/admin/local-run`.
 *
 * Orchestrates engine-owned `EngineRuntime.recommendLaunch()` hooks across all
 * launchable `(engine, target)` pairs for a model, validates each candidate
 * through `previewLocalLaunch` (using `profileOverride` so nothing is mutated
 * on disk during evaluation), and ranks them by speed vs. resource pressure.
 *
 * Strictly engine-agnostic (ADR-0045): core never branches on an engine id.
 */
import os from 'node:os';
import type { DetectReport } from './detect.js';
import type {
  EngineLaunchRecommendation,
  EngineProfileWhere,
  EngineRecommendInput,
  EngineRecommendMode,
  EngineStorageInfo,
  EngineText,
} from './engine-runtime.js';
import {
  engineById,
  installedEnginesFor,
  launchableEngines,
  sortEnginesByOperatorOrder,
  type EngineDef,
} from './engines.js';
import { readGgufMetaCached, type GgufMeta } from './gguf.js';
import {
  modelsRoot,
  profileFor,
  readInstalledModels,
  refreshCompanionMatchFor,
  type InstalledModel,
} from './model-store.js';
import { autoCtx, engineOwnedCtx, KV_ELEM_Q8_0, planPlacement } from './plan.js';
import { previewLocalLaunch } from './runner.js';
import { resolveEngineEnabled } from './settings.js';
import { detectStorageForPath } from './storage.js';

export interface SmartLaunchOptions {
  ctx: number;
  ngl: number;
  kvCacheQ8: boolean;
  headroom: boolean;
  extraArgs: string[];
}

export interface SmartLaunchCandidate {
  engine: string;
  engineName: string;
  target: string;
  targetLabel: string;
  backend: string;
  options: SmartLaunchOptions;
  /** Normalized engine-private profile recommended for this engine (null = engine has no profile). */
  profile: Record<string, unknown> | null;
  /** Human-readable summary from the engine's recommender (if provided). */
  summary: EngineText | null;
  /** Comparable decode throughput estimate (tok/s) at shared comparison context. */
  speed: number | null;
  /** Comparable VRAM footprint (bytes) at shared comparison context. */
  vram: number | null;
  /** Comparable RAM footprint (bytes) at shared comparison context. */
  ram: number | null;
  /** Higher of VRAM/RAM pressure fraction against total machine capacity. */
  pressure: number | null;
  /** True when the model spills to disk streaming. */
  disk: boolean;
  /** Composite ranking score (higher is better). */
  score: number;
  /** True when `previewLocalLaunch` succeeded with zero command error. */
  usable: boolean;
  /** Refusal/preview error when `usable` is false. */
  error?: string;
}

export interface SmartRecommendResult {
  mode: EngineRecommendMode;
  best: SmartLaunchCandidate | null;
  candidates: SmartLaunchCandidate[];
}

export interface RecommendLocalLaunchInput {
  modelId: string;
  mode?: EngineRecommendMode;
  /** Optional engine filter (when smart-filling for one specific engine). */
  engine?: string;
  /** Optional target filter (when smart-filling for one specific build target). */
  target?: string;
  /** Machine hardware report (supplied by the route's cached detect). */
  detect: DetectReport;
}

const positive = (n: number | null | undefined): number | null =>
  n != null && Number.isFinite(n) && n > 0 ? n : null;

function ggufMetaForModel(model: InstalledModel): GgufMeta | null {
  const meta = model.meta;
  if (!meta) return null;
  const header = readGgufMetaCached(model.filePath, { fileType: true });
  return {
    ok: true,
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
    ...(header.hasNextn != null ? { hasNextn: header.hasNextn } : {}),
  };
}

interface CandidateSeed {
  engine: EngineDef;
  target: string;
  targetLabel: string;
  backend: string;
  binary?: string;
  orderIndex: number;
}

async function evaluateCandidate(
  seed: CandidateSeed,
  model: InstalledModel,
  meta: GgufMeta | null,
  mode: EngineRecommendMode,
  detect: DetectReport,
  ramBytes: number,
  storage: EngineStorageInfo | undefined,
): Promise<SmartLaunchCandidate> {
  const { engine, target, targetLabel, backend, binary } = seed;
  const runtime = engine.runtime!;
  const storedProfile = profileFor(model, engine.id);
  const root = modelsRoot();

  const recInput: EngineRecommendInput = {
    modelPath: model.filePath,
    meta,
    sizeBytes: model.size,
    target,
    backend,
    ...(binary ? { binary } : {}),
    mode,
    ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
    ramBytes,
    ...(storage ? { storage } : {}),
    ...(storedProfile !== undefined ? { profile: storedProfile } : {}),
    ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
    ...(model.projectorMatch ? { projectorMatch: model.projectorMatch } : {}),
    modelsRoot: root,
  };

  let rec: EngineLaunchRecommendation | null = null;
  if (typeof runtime.recommendLaunch === 'function') {
    try {
      rec = (await runtime.recommendLaunch(recInput)) ?? null;
    } catch {
      rec = null;
    }
  }

  // Normalize recommended profile via the engine's own validator.
  let recommendedProfile: Record<string, unknown> | null = null;
  if (runtime.profile) {
    if (rec?.profile) {
      const normalized = runtime.profile.normalize(rec.profile);
      if (normalized.ok && normalized.profile && typeof normalized.profile === 'object') {
        recommendedProfile = normalized.profile as Record<string, unknown>;
      }
    }
    if (recommendedProfile === null && storedProfile && typeof storedProfile === 'object') {
      recommendedProfile = storedProfile as Record<string, unknown>;
    }
    if (recommendedProfile === null) {
      recommendedProfile = {};
    }
  }

  const headroom = rec?.options?.headroom ?? (mode === 'balanced');
  const kvCacheQ8 = rec?.options?.kvCacheQ8 ?? true;
  const extraArgs = Array.isArray(rec?.options?.extraArgs) ? rec!.options!.extraArgs.slice(0, 32) : [];

  // Resolve concrete recommended ctx & ngl.
  let ctx = rec?.options?.ctx && rec.options.ctx >= 256 ? Math.floor(rec.options.ctx) : 0;
  let ngl = backend === 'cpu'
    ? -1
    : (rec?.options?.ngl != null && rec.options.ngl >= 0 ? Math.floor(rec.options.ngl) : -1);

  if (runtime.placement === 'gateway') {
    if (ctx === 0) {
      ctx = autoCtx({
        sizeBytes: model.size,
        meta,
        ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
        ramBytes,
        backend,
        kvElemBytes: kvCacheQ8 ? KV_ELEM_Q8_0 : 2,
        headroom,
      });
    }
  } else {
    ctx = engineOwnedCtx(runtime, {
      requested: ctx,
      profile: recommendedProfile ?? undefined,
      meta,
      sizeBytes: model.size,
      ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
    });
    ngl = -1;
  }

  const options: SmartLaunchOptions = { ctx, ngl, kvCacheQ8, headroom, extraArgs };

  // Validate launchability with the exact recommended options + profileOverride.
  const preview = await previewLocalLaunch({
    modelId: model.id,
    engine: engine.id,
    target,
    options,
    detect,
    ...(recommendedProfile ? { profileOverride: recommendedProfile } : {}),
  }).catch((err: unknown): { ok: false; code: string; error: string } => ({
    ok: false,
    code: 'preview-failed',
    error: err instanceof Error ? err.message : String(err),
  }));

  // Compute comparable metrics at a shared context (up to 4K) so engines are
  // ranked apples-to-apples regardless of their default context ladder.
  const compareCtx = Math.min(4096, meta?.maxCtx && meta.maxCtx >= 256 ? meta.maxCtx : 4096);
  let speed: number | null = null;
  let vram: number | null = null;
  let ram: number | null = null;
  let disk = false;

  if (runtime.placement === 'gateway') {
    const comparePlan = planPlacement({
      sizeBytes: model.size,
      meta,
      ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
      ramBytes,
      backend,
      ctx: compareCtx,
      kvElemBytes: kvCacheQ8 ? KV_ELEM_Q8_0 : 2,
      headroom,
      ...(ngl >= 0 ? { gpuLayersOverride: ngl } : {}),
    });
    speed = positive(comparePlan.estTokPerSec);
    vram = comparePlan.vramBytes;
    ram = comparePlan.ramBytes;
    disk = comparePlan.diskStreamed;
  } else {
    const where: EngineProfileWhere = {
      modelPath: model.filePath,
      meta,
      sizeBytes: model.size,
      target,
      ...(binary ? { binary } : {}),
      ...(detect.vramMb != null ? { vramMb: detect.vramMb } : {}),
      ramBytes,
      ramAvailableBytes: os.freemem(),
      ...(storage ? { storage } : {}),
      headroom,
      ...(model.draftMatch ? { draftMatch: model.draftMatch } : {}),
      ...(model.projectorMatch ? { projectorMatch: model.projectorMatch } : {}),
      profile: recommendedProfile ?? undefined,
    };
    const declaration = runtime.profile?.describe(recommendedProfile ?? {}, compareCtx, kvCacheQ8, where);
    let estVram: number | null = null;
    if (typeof runtime.estimateResources === 'function') {
      try {
        const res = await runtime.estimateResources({ ...where, ctx: compareCtx });
        if (res && Number.isFinite(res.vramBytes) && res.vramBytes > 0) estVram = res.vramBytes;
      } catch {
        estVram = null;
      }
    }
    speed = positive(declaration?.estTokPerSec);
    vram = estVram;
    ram = declaration?.ramResident?.bytes ?? null;
    disk = ram != null && ramBytes > 0 && ram > ramBytes;
  }

  const ratios = [
    vram != null && positive(detect.vramMb) ? vram / (detect.vramMb! * 1_048_576) : null,
    ram != null && positive(ramBytes) ? ram / ramBytes : null,
  ].filter((v): v is number => v !== null && Number.isFinite(v));
  const pressure = ratios.length > 0 ? Math.max(...ratios) : null;

  return {
    engine: engine.id,
    engineName: engine.name,
    target,
    targetLabel,
    backend,
    options,
    profile: recommendedProfile,
    summary: rec?.summary ?? null,
    speed,
    vram,
    ram,
    pressure,
    disk,
    score: 0,
    usable: preview.ok,
    ...(preview.ok ? {} : { error: preview.error }),
  };
}

/** Rank evaluated candidates using speed vs. resource pressure weighted by mode. */
export function rankSmartCandidates(
  candidates: SmartLaunchCandidate[],
  mode: EngineRecommendMode,
): SmartLaunchCandidate[] {
  const usable = candidates.filter((c) => c.usable);
  const unusable = candidates.filter((c) => !c.usable);
  const maxSpeed = Math.max(0, ...usable.map((c) => c.speed ?? 0));
  const speedWeight = mode === 'performance' ? 0.9 : 0.65;

  for (const row of usable) {
    const speedScore = row.speed === null || maxSpeed <= 0 ? 0.5 : row.speed / maxSpeed;
    const resourceScore = row.pressure === null ? 0.5 : 1 - Math.min(1, row.pressure);
    const gpuBonus = row.backend !== 'cpu' ? 0.05 : 0;
    row.score =
      speedWeight * speedScore +
      (1 - speedWeight) * resourceScore +
      gpuBonus -
      (row.disk ? 0.2 : 0) -
      (row.pressure !== null && row.pressure > 1 ? 1 : 0);
  }
  for (const row of unusable) {
    row.score = -999;
  }

  // Stable sort: higher score wins; ties preserve catalog/operator engine order.
  usable.sort((a, b) => b.score - a.score);
  return [...usable, ...unusable];
}

export async function recommendLocalLaunch(
  input: RecommendLocalLaunchInput,
): Promise<{ ok: true; result: SmartRecommendResult; model: InstalledModel } | { ok: false; code: string; error: string }> {
  const stored = readInstalledModels()[input.modelId];
  if (!stored) return { ok: false, code: 'unknown-model', error: 'unknown model' };
  const model = refreshCompanionMatchFor(stored.id) ?? stored;
  const mode: EngineRecommendMode = input.mode === 'performance' ? 'performance' : 'balanced';
  const meta = ggufMetaForModel(model);
  const ramBytes = os.totalmem();
  const detectedStorage = await detectStorageForPath(model.filePath);
  const storage: EngineStorageInfo | undefined =
    detectedStorage.media !== 'unknown' || detectedStorage.device || detectedStorage.mount
      ? detectedStorage
      : undefined;

  // Build ordered candidate list respecting operator engine priority (ADR-0045).
  const orderedEngines = input.engine
    ? [engineById(input.engine)].filter((e): e is EngineDef => Boolean(e?.runtime))
    : sortEnginesByOperatorOrder(launchableEngines());

  const seeds: CandidateSeed[] = [];
  let orderIndex = 0;

  for (const engine of orderedEngines) {
    if (!engine.runtime) continue;
    if (!resolveEngineEnabled(engine.id, engine.enabledByDefault !== false)) continue;
    const storedVerdict = model.meta?.engines?.[engine.id];
    const serves = storedVerdict
      ? storedVerdict.serves
      : engine.runtime.serves({ modelPath: model.filePath, meta, profile: profileFor(model, engine.id) }).serves;
    if (!serves) continue;

    const installs = installedEnginesFor(engine.id);
    const launchRows = engine.runtime.launchTargets?.({
      modelPath: model.filePath,
      ...(meta?.arch ? { arch: meta.arch } : {}),
    }) ?? [];
    const seenTargets = new Set<string>();
    const targetDefs = engine.targets(process.platform, process.arch);
    for (const install of installs) {
      seenTargets.add(install.target);
      if (input.target && install.target !== input.target) continue;
      const def = targetDefs.find((t) => t.id === install.target);
      seeds.push({
        engine,
        target: install.target,
        targetLabel: def?.label ?? install.target,
        backend: def?.backend ?? 'cpu',
        binary: install.binaries?.[0],
        orderIndex: orderIndex++,
      });
    }
    for (const row of launchRows) {
      if (seenTargets.has(row.target)) continue;
      seenTargets.add(row.target);
      if (input.target && row.target !== input.target) continue;
      const def = targetDefs.find((t) => t.id === row.target);
      seeds.push({
        engine,
        target: row.target,
        targetLabel: def?.label ?? row.target,
        backend: def?.backend ?? 'cpu',
        binary: row.binaries?.[0],
        orderIndex: orderIndex++,
      });
    }
  }

  if (seeds.length === 0) {
    return { ok: true, result: { mode, best: null, candidates: [] }, model };
  }

  const evaluated = await Promise.all(
    seeds.map((seed) => evaluateCandidate(seed, model, meta, mode, input.detect, ramBytes, storage)),
  );
  const ranked = rankSmartCandidates(evaluated, mode);
  const best = ranked.find((c) => c.usable) ?? null;
  return { ok: true, result: { mode, best, candidates: ranked }, model };
}
