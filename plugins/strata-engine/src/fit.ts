/**
 * Package-owned resource budgets for the dedicated shape families: the card
 * side (weights, working memory, KV / pools, the experts the card holds) and
 * the host side (PLE / Engram tables, experts the card cannot hold, host KV,
 * CPU vision), translated from the vendor's own fit modules (qwen4_fit.py,
 * hy4_fit.py, inkling_fit.py, ling32_fit.py). The runtime carries the constants
 * and Ling's rank table, so it never reads the vendor tree.
 *
 * The projection assumes a CUDA card (the engine facts carry no vendor field);
 * OS / driver reserves and runtime scratch stay out of the numbers (ADR-0045).
 */
import { LING32_MAX_SLAB, LING32_RANK_BYTES } from './ling32-ranks.js';
import type { StrataProfile } from './types.js';

const GIB = 2 ** 30;
const MIB = 2 ** 20;
const GB = 1e9;
const GIB_TO_GB = GIB / GB;

export interface StrataShapeFitInput {
  familyId: string;
  modelId: string;
  ctx: number;
  /** Detected VRAM of the card, MiB; absent = no estimate. */
  vramMb?: number;
  /** Total system RAM, bytes (Inkling and Ling place experts against it). */
  ramBytes?: number;
  profile?: StrataProfile;
  /** The launch enables the MTP sidecar (Qwen4 only). */
  mtp?: boolean;
  /** The launch enables the vision shard. */
  vision?: boolean;
}

export interface StrataShapeFit {
  /** VRAM the launch occupies (capped at the card's detected size). */
  vramBytes: number;
  /** Host-side resident need (decimal GB, like the vendor's RAM figures). */
  ramBytes: number;
}

/** Python's round(value, digits) for the vendor formulas (exact binary value, half-even at integer ties). */
function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  if (digits <= 0) {
    const floor = Math.floor(value);
    const rounded = value - floor === 0.5 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(value);
    return rounded * 10 ** -digits;
  }
  // For digits >= 1 no binary double equals a decimal half-way point, so
  // toFixed's exact-binary nearest rounding equals Python's round().
  return Number(value.toFixed(digits));
}

function intOf(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function positiveInt(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const out = Math.trunc(n);
  return out > 0 ? out : undefined;
}

// ---- Qwen4 (qwen4_fit.py) ----
const QWEN4_BUILD_BYTES: Record<string, number> = {
  Compact: 11_489_329_152,
  Balanced: 22_636_199_936,
  Ultra: 28_078_309_376,
};
const QWEN4_PLE_Q4_BYTES = 11_520_226_288;
const QWEN4_MTP_BYTES = 375_226_368;
const QWEN4_KV_BYTES_PER_TOKEN: Record<string, number> = {
  fp16: 20_480,
  int8: 10_560,
  fp8: 10_560,
  k8v4: 8_160,
  q4_0: 5_760,
};
const QWEN4_INDEXER_BYTES_PER_TOKEN = 1280;
const QWEN4_GDN_STATE_BYTES = 30 * 32 * 128 * 128 * 4;
const QWEN4_WORK_GIB = 1.5;
const QWEN4_VISION_GPU_GIB = 1.2;
const DEFAULT_CONTEXT = 131_072;

function qwen4Fit(input: StrataShapeFitInput, cardBytes: number, cardGib: number, ctx: number): StrataShapeFit | null {
  const buildBytes = QWEN4_BUILD_BYTES[input.modelId];
  if (buildBytes == null) return null;
  const profile = input.profile ?? {};
  // The gateway writes `--kv <profile.kv or int8>` for this family; an unknown
  // word counts as fp16 exactly as the vendor's `kv_bytes_per_token` does.
  const kv = String(profile.kv ?? 'int8').toLowerCase();
  const kvBytes = QWEN4_KV_BYTES_PER_TOKEN[kv] ?? QWEN4_KV_BYTES_PER_TOKEN.fp16;
  const parallel = Math.max(1, intOf(profile.parallel, 1));
  const kvGib = (ctx * (kvBytes + QWEN4_INDEXER_BYTES_PER_TOKEN) + QWEN4_GDN_STATE_BYTES) * parallel / GIB;
  const weightsGib =
    (buildBytes + (input.mtp ? QWEN4_MTP_BYTES : 0)) / GIB +
    (input.vision ? QWEN4_VISION_GPU_GIB : 0);
  const needGib = weightsGib + kvGib + QWEN4_WORK_GIB;
  const vramBytes = Math.round(Math.min(cardGib, needGib) * GIB);
  const spillBytes = Math.max(0, needGib - cardGib) * GIB;
  return {
    vramBytes: Math.min(cardBytes, vramBytes),
    ramBytes: QWEN4_PLE_Q4_BYTES + Math.round(spillBytes),
  };
}

// ---- Hy4-Flash (hy4_fit.py) ----
const HY4_BUILDS: Record<string, { denseGb: number; bodiesGb: number }> = {
  'SQ-64': { denseGb: 5.80, bodiesGb: 56.04 },
  'SQ-96': { denseGb: 6.50, bodiesGb: 82.93 },
  'SQ-128': { denseGb: 7.30, bodiesGb: 105.76 },
};
const HY4_VRAM_NON_EXPERT_GB = 2.0;
const HY4_AUTHOR_CONTEXT = 20_480;
const HY4_KV_GB_PER_TOKEN = 34.7e-6;
const HY4_HOT_ENGRAM_GB = 0.90;
const HY4_VISION_GB = 0.934;
const HY4_HOST_PIN_HEADROOM_GB = 3.8;
const HY4_ENGINE_IDX_B = 12.0 * 512.0 + 12.0 * 64.0;
const HY4_ENGINE_WKV_GB = 0.03;
const HY4_ENGINE_CUBLAS_GB = 0.08;
const HY4_ENGINE_EMBED_HOST_GB = 0.38;
const HY4_ENGINE_MARGIN_GB = 0.32;
const HY4_ENGINE_DENSE_EXTRA_GB = 0.12;

interface Hy4EnginePlan {
  trunkGb: number;
  reserveGb: number;
  hostNeedGb: number;
  hostEmbed: boolean;
}

function hy4EnginePlan(vramGib: number, ctx: number, denseGb: number): Hy4EnginePlan {
  const n = ctx;
  const v = vramGib;
  const tot = v * GIB_TO_GB;
  const hostEmbed = v < 48.0;
  const trunk = denseGb + HY4_ENGINE_DENSE_EXTRA_GB - (hostEmbed && denseGb > 0.5 ? HY4_ENGINE_EMBED_HOST_GB : 0);
  const kvRowB = 1152.0;
  const perPos = 12.0 * kvRowB + HY4_ENGINE_IDX_B;
  const initSlots = v < 48.0 && n > 16384 ? 16384 : n;
  const kvInitGb = (Math.floor((initSlots + 8 + 15) / 16) * 16) * perPos / GB;
  const wkv = HY4_ENGINE_WKV_GB;
  const cublasGb = HY4_ENGINE_CUBLAS_GB;
  const estWorkGb = (c: number): number => {
    const arena = Math.max(2.0 * c * 16384.0 * 4.0, c * 16.0 * 1536.0 * 6.0) / GB;
    return arena + c * 0.195e6 / GB + 0.22 + 30.0 * (512.0 + c) * kvRowB / GB;
  };
  let chunk = tot >= 44.0
    ? (n >= 8192 ? 8192 : 4096)
    : (tot >= 15.0 ? 4096 : (tot >= 11.5 ? 2048 : 1024));
  const workCap = tot >= 15.0 ? 0.22 : 0.16;
  while (chunk > 256 && estWorkGb(chunk) > workCap * tot) chunk = Math.floor(chunk / 2);
  while (chunk > 256 && trunk + estWorkGb(chunk) + kvInitGb + wkv + cublasGb + 0.55 > tot) chunk = Math.floor(chunk / 2);
  const work = estWorkGb(chunk);
  const slots = Math.floor((n + 8 + 15) / 16) * 16;
  const rows = 12.0 * slots * kvRowB / GB;
  const pivg = (12.0 * n * 512.0 + 12.0 * (Math.floor(n / 4) + 8) * 256.0) / GB;
  let mask = trunk + work + pivg + rows + wkv + cublasGb + 0.35 > tot ? 1 : 0;
  let devPos = 0;
  if (mask & 1) {
    const avail = tot - trunk - work - wkv - cublasGb - 0.35;
    const dp = avail > 0 ? Math.floor(Math.floor(avail * GB / perPos) / 1024) * 1024 : 0;
    if (dp >= 4096 && dp < n) {
      mask &= ~1;
      devPos = dp;
    }
  }
  const hostKv = (mask & 1) || devPos ? rows + (devPos ? pivg : 0.0) : 0.0;
  const hostNeed = hostKv > 0.0 ? hostKv + HY4_ENGINE_MARGIN_GB : 0.0;
  const kvRes = (mask & 1)
    ? 0.0
    : (initSlots < n ? kvInitGb : (devPos ? devPos * perPos / GB : rows + pivg));
  const pfRes = mask !== 0 || tot >= 64.0
    ? 0.0
    : (tot >= 21.5 ? 0.82 : (tot >= 14.5 ? 0.56 : (tot >= 10.0 ? 0.34 : 0.22)));
  const margin = tot < 14.5 ? 0.32 : 0.45;
  const reserve = work + kvRes + wkv + cublasGb + pfRes + margin;
  return {
    trunkGb: roundTo(trunk, 2),
    reserveGb: roundTo(reserve, 3),
    hostNeedGb: roundTo(hostNeed, 3),
    hostEmbed,
  };
}

function hy4Fit(input: StrataShapeFitInput, cardBytes: number, cardGib: number, ctx: number): StrataShapeFit | null {
  const build = HY4_BUILDS[input.modelId];
  if (!build) return null;
  let fixedGb: number;
  let hostKvGb = 0;
  let hostEmbedGb = 0;
  if (ctx > HY4_AUTHOR_CONTEXT && cardGib > 0) {
    const plan = hy4EnginePlan(cardGib, ctx, build.denseGb);
    fixedGb = plan.trunkGb + plan.reserveGb;
    hostKvGb = plan.hostNeedGb;
    hostEmbedGb = plan.hostEmbed ? HY4_ENGINE_EMBED_HOST_GB : 0;
  } else {
    fixedGb = build.denseGb + HY4_VRAM_NON_EXPERT_GB +
      Math.max(0, (ctx > 0 ? ctx : DEFAULT_CONTEXT) - HY4_AUTHOR_CONTEXT) * HY4_KV_GB_PER_TOKEN;
  }
  const roomGb = Math.max(0, cardGib * GIB_TO_GB - fixedGb);
  const inVramGb = Math.min(build.bodiesGb, roomGb);
  const vramBytes = Math.min(cardBytes, Math.round((fixedGb + inVramGb) * GB));
  const ramGb =
    (build.bodiesGb - inVramGb) +
    HY4_HOT_ENGRAM_GB +
    (input.vision ? HY4_VISION_GB : 0) +
    hostEmbedGb +
    (hostKvGb > 0 ? hostKvGb + HY4_HOST_PIN_HEADROOM_GB : 0);
  return { vramBytes, ramBytes: Math.round(ramGb * GB) };
}

// ---- Inkling-2-Mini (inkling_fit.py) ----
const INKLING_BUILDS: Record<string, { denseGb: number; bodiesGb: number }> = {
  'SQ-20': { denseGb: 3.67, bodiesGb: 15.68 },
  'SQ-15': { denseGb: 2.07, bodiesGb: 12.28 },
  'SQ-10': { denseGb: 1.87, bodiesGb: 8.60 },
};
const INKLING_VRAM_DRIVER_GB = 1.30;
const INKLING_VRAM_HYBRID_WORKSPACE_GB = 0.85;
const INKLING_KV_GROW_FACTOR = 1.60;
const INKLING_SLOT_WORKSPACE_EXTRA_GB = 0.54;
const INKLING_DSPARK_BASE_GB = 0.11;
const INKLING_DSPARK_KV_BYTES_PER_TOK = 4096;
const INKLING_OS_RESERVE_GB = 4.50;
const INKLING_VRAM_SAFETY_GB = 0.30;
const INKLING_KV_CARD_HEADROOM_GB = 0.50;
const INKLING_VISION_GB = 0.637;
const INKLING_MAX_PARALLEL = 64;
const INKLING_GLOBAL_KV_FP16 = 32768;
const INKLING_GLOBAL_KV_FP8 = 16384;
const INKLING_SWA_AND_SCONV_FP16 = 0.172;
const INKLING_SWA_AND_SCONV_FP8 = 0.088;

function inklingClampSlots(parallel: number): number {
  return Math.max(1, Math.min(INKLING_MAX_PARALLEL, intOf(parallel, 1) || 1));
}

function inklingDsparkGb(ctx: number): number {
  const n = Math.max(1024, intOf(ctx, DEFAULT_CONTEXT));
  return roundTo(INKLING_DSPARK_BASE_GB + n * INKLING_DSPARK_KV_BYTES_PER_TOK / GB, 3);
}

function inklingGlobalKvGb(ctx: number, slots: number, fp8Kv: boolean): number {
  const n = Math.max(1024, intOf(ctx, DEFAULT_CONTEXT));
  if (fp8Kv || slots >= 16) {
    const perTok = INKLING_GLOBAL_KV_FP8 / GB;
    const activeCtx = slots >= 16 ? Math.min(n, 4096) : n;
    return roundTo(slots * activeCtx * perTok, 3);
  }
  return roundTo(slots * n * (INKLING_GLOBAL_KV_FP16 / GB), 3);
}

function inklingGlobalKvTotalGb(ctx: number, slots: number, fp8Kv: boolean): number {
  const n = Math.max(1024, intOf(ctx, DEFAULT_CONTEXT));
  const perTok = (fp8Kv || slots >= 16 ? INKLING_GLOBAL_KV_FP8 : INKLING_GLOBAL_KV_FP16) / GB;
  return roundTo(slots * n * perTok, 3);
}

function inklingSwaSconvGb(slots: number, fp8Kv: boolean): number {
  const fixed = fp8Kv || slots >= 16 ? INKLING_SWA_AND_SCONV_FP8 : INKLING_SWA_AND_SCONV_FP16;
  return roundTo(slots * fixed, 3);
}

function inklingNonExpertGb(
  ctx: number,
  parallel: number,
  vision: boolean,
  fp8Kv: boolean,
  hybrid: boolean,
  hostOffloadGlobalKv: boolean,
): number {
  const slots = inklingClampSlots(parallel);
  let kvVram: number;
  if (hostOffloadGlobalKv) {
    kvVram = inklingSwaSconvGb(slots, fp8Kv);
  } else {
    kvVram = roundTo(
      inklingGlobalKvGb(ctx, slots, fp8Kv) * INKLING_KV_GROW_FACTOR + inklingSwaSconvGb(slots, fp8Kv),
      3,
    );
  }
  return roundTo(
    INKLING_VRAM_DRIVER_GB +
      (hybrid ? INKLING_VRAM_HYBRID_WORKSPACE_GB : 0) +
      (slots >= 8 ? INKLING_SLOT_WORKSPACE_EXTRA_GB : 0) +
      inklingDsparkGb(ctx) +
      kvVram +
      (vision ? INKLING_VISION_GB : 0),
    3,
  );
}

function inklingFit(input: StrataShapeFitInput, cardBytes: number, cardGib: number, ctx: number): StrataShapeFit | null {
  const build = INKLING_BUILDS[input.modelId];
  if (!build) return null;
  const ramBytes = Number(input.ramBytes);
  if (!Number.isFinite(ramBytes) || ramBytes <= 0) return null;
  const vGib = cardGib;
  const vramGb = Math.max(0, vGib * GIB_TO_GB - (vGib > 0 ? INKLING_VRAM_SAFETY_GB : 0));
  const ramGb = ramBytes / GB;
  const parallel = inklingClampSlots(input.profile?.parallel ?? 1);
  // CUDA defaults: auto FP8 KV, DSpark on, explicit CUDA backend (host KV offload available).
  const fp8Kv = true;
  const visionInVram = Boolean(input.vision && vGib > 12.5);
  const globKv = inklingGlobalKvTotalGb(ctx, parallel, fp8Kv);
  const ramAvailForModel = Math.max(0, ramGb - INKLING_OS_RESERVE_GB - (input.vision ? INKLING_VISION_GB : 0));
  const vramBytesOf = (occupancyGb: number): number => Math.min(cardBytes, Math.round(occupancyGb * GB));
  const cpuVisionGb = input.vision && !visionInVram ? INKLING_VISION_GB : 0;

  const fullNeed = build.denseGb + build.bodiesGb +
    inklingNonExpertGb(ctx, parallel, visionInVram, fp8Kv, false, false);
  const kvHeadroom = globKv > 1.0 ? INKLING_KV_CARD_HEADROOM_GB : 0;
  if (vramGb > 0 && fullNeed + kvHeadroom <= vramGb) {
    return {
      vramBytes: vramBytesOf(fullNeed),
      ramBytes: Math.round(cpuVisionGb * GB),
    };
  }

  const canOffloadKv = ramAvailForModel >= globKv;
  const fullNeedOffload = build.denseGb + build.bodiesGb +
    inklingNonExpertGb(ctx, parallel, visionInVram, fp8Kv, false, true);
  if (vramGb > 0 && canOffloadKv && fullNeedOffload <= vramGb) {
    const hostKvGb = roundTo(globKv, 2);
    return {
      vramBytes: vramBytesOf(fullNeedOffload),
      ramBytes: Math.round((hostKvGb + cpuVisionGb) * GB),
    };
  }

  const useHostKv = canOffloadKv && (vGib <= 13.0 || globKv > 1.5);
  const hostKvUsed = useHostKv ? globKv : 0;
  const gpuRoom = Math.max(0, vramGb - build.denseGb -
    inklingNonExpertGb(ctx, parallel, visionInVram, fp8Kv, true, useHostKv));
  const inVram = Math.min(build.bodiesGb, gpuRoom);
  const occupancy = build.denseGb + inVram +
    inklingNonExpertGb(ctx, parallel, visionInVram, fp8Kv, true, useHostKv);
  const hostKvGb = roundTo(hostKvUsed, 2);
  return {
    vramBytes: vramBytesOf(occupancy),
    ramBytes: Math.round(((build.bodiesGb - inVram) + hostKvGb + cpuVisionGb) * GB),
  };
}

// ---- Ling-3.2-Air (ling32_fit.py) ----
const LING_VRAM_MARGIN_B = 600 * MIB;
const LING_CUDA_CTX_B = 450 * MIB;
const LING_CUDA_SCRATCH_B = 100 * MIB;
const LING_KDA_STATE_BYTES = 2 * 35 * 2 * MIB;
const LING_ACT_EXTRA_BYTES = 1200 * 1024;
const LING_ACT_FIXED_B = 64 * MIB;
const LING_RAM_HEADROOM_B = 6 * GIB;
const LING_HOST_FIXED_B = 1536 * MIB;
const LING_TRUNK_BYTES = 3_904_313_472 + 56 * MIB;
const LING_LOOKAHEAD_BYTES = Math.trunc(51.25 * MIB);
const LING_LATENT_BYTES_PER_TOKEN = 7 * 576 * 4;
const LING_VOCAB = 157184;
const LING_VISION_GPU_MIN_GIB = 24.0;
const LING_VISION_CPU_HOST_BYTES = 1 * GIB;
const LING_VISION_GPU_TOTAL_BYTES = Math.trunc(1.6 * GIB);
const LING_POOL_AUTO_MAX = 32 * GIB + 512 * MIB;
const LING_POOL_RESERVE_B = 256 * MIB;
const LING_POOL_FIXED_CREDIT_B = 512 * MIB;
const LING_POOL_SLOTS_MIN = 24;
const LING_POOL_SLOTS_MAX = 8192;
const LING_SMALL_SLAB_BYTES = 4_577_000;
const LING_KV_INIT_ROWS = 16384;
const LING_SERVE_LOGITS_ROWS = 32;

const LING_PREFIX: number[] = (() => {
  const prefix = [0];
  for (const bytes of LING32_RANK_BYTES) prefix.push(prefix[prefix.length - 1] + Math.trunc(bytes));
  return prefix;
})();
const LING_TOTAL_BYTES = LING_PREFIX[LING_PREFIX.length - 1];
const LING_N_EXP = LING_PREFIX.length - 1;

function lingBytesOfRanks(r: number): number {
  return LING_PREFIX[Math.max(0, Math.min(intOf(r, 0), LING_N_EXP))];
}

function lingRanksFitting(budget: number): number {
  let lo = 0;
  let hi = LING_N_EXP;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (LING_PREFIX[mid] <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lingChunkFor(vramGib: number): number {
  if (vramGib < 7.5) return 256;
  if (vramGib < 9.0) return 2048;
  if (vramGib < 11.5) return 256;
  return vramGib < 44.0 ? 2048 : 1024;
}

function lingEngineChunk(deviceGib: number): number {
  return deviceGib >= 70.0 ? 4096 : deviceGib >= 30.0 ? 2048 : 1024;
}

interface LingTierPlan {
  ok: boolean;
  mode: 'A' | 'B' | 'C' | '';
  vram_fixed: number;
  dyn_bytes: number;
  vram_prefix_bytes: number;
  host_fixed: number;
  chunk: number;
}

function lingPlanTier(args: {
  vramBytes: number;
  ramBytes: number;
  ctx: number;
  chunk: number;
  visionVram: number;
  visionHost: number;
  kvInit: number;
}): LingTierPlan {
  const run = (kvRows: number): LingTierPlan => {
    const { vramBytes, ramBytes, ctx, chunk, visionVram, visionHost } = args;
    const vramTotal = vramBytes;
    const marginBudget = vramTotal > LING_VRAM_MARGIN_B ? vramTotal - LING_VRAM_MARGIN_B : 0;
    const poolMode = marginBudget <= LING_POOL_AUTO_MAX;
    let vramBudget = poolMode
      ? (vramTotal > LING_POOL_RESERVE_B ? vramTotal - LING_POOL_RESERVE_B : 0)
      : marginBudget;
    const latent = (kvRows || ctx) * LING_LATENT_BYTES_PER_TOKEN;
    const lrows = Math.min(LING_SERVE_LOGITS_ROWS, chunk);
    const act = chunk * LING_ACT_EXTRA_BYTES + lrows * LING_VOCAB * 4 + LING_ACT_FIXED_B;
    let vramFixed =
      LING_CUDA_CTX_B + LING_CUDA_SCRATCH_B + LING_TRUNK_BYTES + latent + LING_KDA_STATE_BYTES +
      act + LING_LOOKAHEAD_BYTES + visionVram;
    if (poolMode) {
      vramFixed -= Math.min(vramFixed, LING_POOL_FIXED_CREDIT_B);
    }
    const margin = Math.floor(vramBudget / (poolMode ? 100 : 40));
    const freeExperts = vramBudget > vramFixed + margin ? vramBudget - vramFixed - margin : 0;
    const ramCap = ramBytes > LING_RAM_HEADROOM_B ? ramBytes - LING_RAM_HEADROOM_B : 0;
    const hostFixed = LING_HOST_FIXED_B + visionHost;
    const ramFree = ramCap > hostFixed ? ramCap - hostFixed : 0;

    if (freeExperts >= LING_TOTAL_BYTES) {
      return {
        ok: true,
        mode: 'A',
        vram_fixed: vramFixed,
        dyn_bytes: 0,
        vram_prefix_bytes: LING_TOTAL_BYTES,
        host_fixed: hostFixed,
        chunk,
      };
    }

    const dynTarget = Math.min(4096 * MIB, Math.floor(vramBudget / 8));
    let slots = Math.trunc(dynTarget / Math.max(1, LING32_MAX_SLAB));
    slots = Math.max(24, Math.min(slots, 800));
    let dynBytes = slots * LING32_MAX_SLAB;
    if (poolMode) {
      const poolFree = freeExperts > 0 ? freeExperts : 0;
      slots = Math.max(LING_POOL_SLOTS_MIN, Math.min(Math.floor(poolFree / Math.max(1, LING32_MAX_SLAB)), LING_POOL_SLOTS_MAX));
      dynBytes = slots * LING32_MAX_SLAB;
      if (LING_SMALL_SLAB_BYTES > 0 && LING_SMALL_SLAB_BYTES < LING32_MAX_SLAB) {
        const nbig = Math.max(24, Math.min(64, Math.floor(slots / 80)));
        const bigBytes = nbig * LING32_MAX_SLAB;
        const nsmall = poolFree > bigBytes ? Math.floor((poolFree - bigBytes) / LING_SMALL_SLAB_BYTES) : 0;
        slots = Math.max(LING_POOL_SLOTS_MIN, Math.min(nsmall + nbig, LING_POOL_SLOTS_MAX));
        dynBytes = (slots - nbig) * LING_SMALL_SLAB_BYTES + bigBytes;
      }
    }
    const prefixBudget = freeExperts > dynBytes ? freeExperts - dynBytes : 0;
    const vramRanks = poolMode ? 0 : lingRanksFitting(prefixBudget);
    const vramPrefixBytes = lingBytesOfRanks(vramRanks);
    const rest = LING_TOTAL_BYTES - vramPrefixBytes;
    const bFits = ramFree >= rest;
    if (bFits) {
      return {
        ok: true,
        mode: 'B',
        vram_fixed: vramFixed,
        dyn_bytes: dynBytes,
        vram_prefix_bytes: vramPrefixBytes,
        host_fixed: hostFixed,
        chunk,
      };
    }
    // Mode C
    // Mode C: the vendor's warm RAM tier is not projected separately —
    // desired RAM counts every non-VRAM rank (the SSD overflow included) so
    // the machine check warns where the planner would read from the drive.
    return {
      ok: true,
      mode: 'C',
      vram_fixed: vramFixed,
      dyn_bytes: dynBytes,
      vram_prefix_bytes: vramPrefixBytes,
      host_fixed: hostFixed,
      chunk,
    };
  };

  if (args.kvInit) {
    const first = run(Math.min(args.ctx, args.kvInit));
    if (first.ok && first.mode === 'A') return run(0);
    return first;
  }
  return run(0);
}

function lingPlan(vramBytes: number, ramBytes: number, ctx: number, vision: boolean): LingTierPlan {
  const vramGib = vramBytes / GIB;
  const encVram = vision ? (vramGib >= LING_VISION_GPU_MIN_GIB ? LING_VISION_GPU_TOTAL_BYTES : 0) : 0;
  const encHost = vision ? (vramGib >= LING_VISION_GPU_MIN_GIB ? 0 : LING_VISION_CPU_HOST_BYTES) : 0;
  const chunk = lingChunkFor(vramGib);
  const runAt = (ch: number): LingTierPlan => lingPlanTier({
    vramBytes,
    ramBytes,
    ctx,
    chunk: ch,
    visionVram: encVram,
    visionHost: encHost,
    kvInit: LING_KV_INIT_ROWS,
  });
  const got = runAt(chunk);
  if (got.ok && got.mode === 'A') {
    const top = lingEngineChunk(vramGib);
    for (const big of [top, 2048]) {
      if (got.chunk < big && big <= top) {
        const again = runAt(big);
        if (again.ok && again.mode === 'A') return again;
      }
    }
  }
  return got;
}

function lingFit(input: StrataShapeFitInput, cardBytes: number, cardGib: number, ctx: number): StrataShapeFit | null {
  if (input.modelId !== 'SQ-96') return null;
  if (LING_N_EXP === 0 || LING32_MAX_SLAB <= 0) return null;
  const ramBytesInput = Number(input.ramBytes);
  if (!Number.isFinite(ramBytesInput) || ramBytesInput <= 0) return null;
  const vramBytesInput = Math.max(0, Math.trunc(cardBytes));
  const ramBytesInt = Math.max(0, Math.trunc(ramBytesInput));
  const got = lingPlan(vramBytesInput, ramBytesInt, ctx, Boolean(input.vision));
  if (!got.ok) return null;
  const plannedVram = got.vram_fixed + got.dyn_bytes + got.vram_prefix_bytes;
  return {
    vramBytes: Math.min(cardBytes, plannedVram),
    // Host side: process fixed block plus every rank the card does not hold
    // (card share excluded; Mode C's SSD overflow is counted as desired RAM).
    ramBytes: got.host_fixed + (LING_TOTAL_BYTES - got.vram_prefix_bytes),
  };
}

/**
 * Project one shape-family launch's VRAM and host-RAM budget from the machine
 * facts and the resolved profile. Null when the family/model is not a shape
 * pack with vendor fit numbers, or the needed readings are missing.
 */
export function strataShapeFit(input: StrataShapeFitInput): StrataShapeFit | null {
  if (!input || typeof input.familyId !== 'string' || typeof input.modelId !== 'string') return null;
  const ctx = positiveInt(input.ctx);
  if (ctx == null) return null;
  const vramMb = Number(input.vramMb);
  if (!Number.isFinite(vramMb) || vramMb <= 0) return null;
  const cardBytes = Math.trunc(vramMb * MIB);
  if (!Number.isFinite(cardBytes) || cardBytes <= 0) return null;
  const cardGib = vramMb / 1024;
  let fit: StrataShapeFit | null;
  switch (input.familyId) {
    case 'qwen4-35b-a3b':
      fit = qwen4Fit(input, cardBytes, cardGib, ctx);
      break;
    case 'hy4-flash':
      fit = hy4Fit(input, cardBytes, cardGib, ctx);
      break;
    case 'inkling-2-mini':
      fit = inklingFit(input, cardBytes, cardGib, ctx);
      break;
    case 'ling-3.2-air':
      fit = lingFit(input, cardBytes, cardGib, ctx);
      break;
    default:
      fit = null;
  }
  if (!fit) return null;
  if (!Number.isFinite(fit.vramBytes) || fit.vramBytes <= 0) return null;
  if (!Number.isFinite(fit.ramBytes) || fit.ramBytes < 0) return null;
  return { vramBytes: Math.round(fit.vramBytes), ramBytes: Math.round(fit.ramBytes) };
}
