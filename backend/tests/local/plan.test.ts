/**
 * planPlacement / autoCtx / nglForPlan: the automatic-layer-plan math. The console
 * preview and the runner's launch resolve through these same functions
 * (ADR-0043 §4), so the layer split, the ctx ladder and the `-ngl` mapping
 * are pinned here.
 */
import { describe, expect, test } from 'bun:test';
import { autoCtx, engineOwnedCtx, nglForPlan, planPlacement, KV_ELEM_Q8_0, type PlanInput } from '../../src/local/plan.js';
import type { GgufMeta } from '../../src/local/gguf.js';

const GB = 1024 ** 3;

const LLAMA32: GgufMeta = {
  ok: true,
  arch: 'llama',
  layers: 32,
  maxCtx: 131072,
  embedding: 4096,
  heads: 32,
  kvHeads: 8,
  headDim: 128,
};

function input(over: Partial<PlanInput>): PlanInput {
  return {
    sizeBytes: 4 * GB,
    meta: LLAMA32,
    ramBytes: 32 * GB,
    backend: 'vulkan',
    ctx: 8192,
    ...over,
  };
}

describe('planPlacement', () => {
  test('a model that fits VRAM places every layer on the GPU', () => {
    const plan = planPlacement(input({ vramMb: 12288 }));
    expect(plan.fullGpu).toBe(true);
    expect(plan.gpuLayers).toBe(32);
    expect(plan.ramBytes).toBe(0);
    expect(plan.diskStreamed).toBe(false);
    expect(nglForPlan(plan)).toBe(999);
  });

  test('short VRAM splits layers between GPU and RAM', () => {
    // 16 GB over 48 layers ≈ 350 MB/layer; 12 GB VRAM fits only a share.
    const meta: GgufMeta = { ...LLAMA32, layers: 48 };
    const plan = planPlacement(input({ sizeBytes: 16 * GB, meta, vramMb: 12288 }));
    expect(plan.fullGpu).toBe(false);
    expect(plan.gpuLayers).toBeGreaterThan(0);
    expect(plan.gpuLayers).toBeLessThan(48);
    expect(plan.ramBytes).toBeGreaterThan(0);
    expect(plan.diskStreamed).toBe(false);
    expect(nglForPlan(plan)).toBe(plan.gpuLayers);
  });

  test('the cpu backend never layers: everything in RAM, ngl 0', () => {
    const plan = planPlacement(input({ backend: 'cpu' }));
    expect(plan.gpuLayers).toBe(0);
    expect(plan.fullGpu).toBe(false);
    expect(plan.vramBytes).toBe(0);
    expect(plan.ramBytes).toBeGreaterThan(0);
    expect(nglForPlan(plan)).toBe(0);
  });

  test('an operator-pinned gpuLayersOverride replaces the budget split', () => {
    const meta: GgufMeta = { ...LLAMA32, layers: 48 };
    const plan = planPlacement(input({ sizeBytes: 16 * GB, meta, vramMb: 12288, gpuLayersOverride: 10 }));
    expect(plan.gpuLayers).toBe(10);
    expect(plan.fullGpu).toBe(false);
    // The remaining 38 layers spill to RAM.
    expect(plan.ramBytes).toBeGreaterThan(0);
    expect(plan.vramBytes).toBeGreaterThan(0);
    expect(nglForPlan(plan)).toBe(10);
  });

  test('the override is clamped to the declared layer count', () => {
    // Tiny VRAM, but the operator insists on more layers than the model has.
    const plan = planPlacement(input({ vramMb: 4096, gpuLayersOverride: 999 }));
    expect(plan.gpuLayers).toBe(32);
    expect(plan.fullGpu).toBe(true);
    expect(nglForPlan(plan)).toBe(999);
  });

  test('the cpu backend ignores the override', () => {
    const plan = planPlacement(input({ backend: 'cpu', gpuLayersOverride: 10 }));
    expect(plan.gpuLayers).toBe(0);
    expect(nglForPlan(plan)).toBe(0);
  });

  test('weights beyond the RAM budget stream from disk', () => {
    const plan = planPlacement(input({ backend: 'cpu', sizeBytes: 40 * GB }));
    expect(plan.diskStreamed).toBe(true);
  });

  test('the KV cache grows with ctx and shrinks with q8', () => {
    const f16 = planPlacement(input({ ctx: 32768 }));
    const q8 = planPlacement(input({ ctx: 32768, kvElemBytes: KV_ELEM_Q8_0 }));
    expect(f16.kvBytes).toBeGreaterThan(q8.kvBytes);
    // layers × kvHeads × headDim × 2 (K+V) × elem × ctx.
    expect(f16.kvBytes).toBe(32 * 8 * 128 * 2 * 2 * 32768);
  });

  test('an unparsed header still plans by file size alone', () => {
    const plan = planPlacement(input({ meta: null, vramMb: 12288 }));
    expect(plan.layers).toBe(0);
    expect(plan.gpuLayers).toBe(0);
    expect(plan.kvBytes).toBe(0);
    expect(plan.diskStreamed).toBe(false);
  });

  test('a MoE checkpoint estimates speed from the active expert share', () => {
    const dense = planPlacement(input({ vramMb: 12288 }));
    const moe = planPlacement(input({
      vramMb: 12288,
      meta: { ...LLAMA32, experts: 128, expertsUsed: 8 },
    }));
    expect(moe.estTokPerSec).toBeGreaterThan(dense.estTokPerSec);
  });
});

describe('planPlacement — the drafter is charged too', () => {
  const DRAFT: GgufMeta = { ok: true, arch: 'llama', layers: 1, embedding: 4096, heads: 32, kvHeads: 8, headDim: 128 };

  test('a GPU drafter takes VRAM out of the budget before the split', () => {
    // 16 GB over 48 layers ≈ 350 MB/layer. Without a drafter 12 GB holds ~33
    // layers; a 3 GB draft must push that down instead of being ignored.
    const meta: GgufMeta = { ...LLAMA32, layers: 48 };
    const base = planPlacement(input({ sizeBytes: 16 * GB, meta, vramMb: 12288 }));
    const withDraft = planPlacement(input({
      sizeBytes: 16 * GB,
      meta,
      vramMb: 12288,
      draft: { sizeBytes: 3 * GB, meta: DRAFT },
    }));
    expect(withDraft.gpuLayers).toBeLessThan(base.gpuLayers);
    expect(withDraft.draftBytes).toBe(3 * GB);
    expect(withDraft.draftVramBytes).toBeGreaterThanOrEqual(3 * GB);
    expect(withDraft.vramBytes).toBeGreaterThan(base.vramBytes - 3 * GB);
    expect(withDraft.ramBytes).toBeGreaterThan(base.ramBytes);
  });

  test('a drafter kept in RAM is charged to RAM, not VRAM', () => {
    const base = planPlacement(input({ vramMb: 12288 }));
    const plan = planPlacement(input({
      vramMb: 12288,
      draft: { sizeBytes: 2 * GB, meta: DRAFT, ngl: 0 },
    }));
    expect(plan.draftVramBytes).toBe(0);
    expect(plan.draftBytes).toBe(2 * GB);
    expect(plan.ramBytes).toBe(base.ramBytes + 2 * GB);
    expect(plan.gpuLayers).toBe(base.gpuLayers);
  });

  test('a drafter cannot fit on the GPU alone → every target layer spills', () => {
    const meta: GgufMeta = { ...LLAMA32, layers: 48 };
    const plan = planPlacement(input({
      sizeBytes: 16 * GB,
      meta,
      vramMb: 8192,
      draft: { sizeBytes: 16 * GB, meta: DRAFT },
    }));
    expect(plan.gpuLayers).toBe(0);
    expect(plan.fullGpu).toBe(false);
    // The drafter still shows as VRAM the launch will try to hold.
    expect(plan.draftVramBytes).toBeGreaterThanOrEqual(16 * GB);
  });

  test('a CPU placement charges the drafter to RAM', () => {
    const base = planPlacement(input({ backend: 'cpu' }));
    const plan = planPlacement(input({ backend: 'cpu', draft: { sizeBytes: 1 * GB, meta: DRAFT } }));
    expect(plan.draftVramBytes).toBe(0);
    expect(plan.ramBytes).toBe(base.ramBytes + 1 * GB);
  });

  test('a partially offloaded drafter is charged proportionally', () => {
    const draft: GgufMeta = { ...DRAFT, layers: 4 };
    const plan = planPlacement(input({ vramMb: 12288, draft: { sizeBytes: 4 * GB, meta: draft, ngl: 2 } }));
    expect(plan.draftVramBytes).toBeGreaterThanOrEqual(2 * GB);
    expect(plan.draftVramBytes).toBeLessThan(2.5 * GB);
  });

  test('a quantized draft cache is charged at its own element size', () => {
    // The drafter's KV rides the same ctx, so `--spec-draft-type-k/v q8_0`
    // halves it. Charging f16 for a cache the launch asks to be q8_0 would
    // under-report the split the engine will actually allocate.
    const f16 = planPlacement(input({ vramMb: 12288, draft: { sizeBytes: 1 * GB, meta: DRAFT } }));
    const q8 = planPlacement(input({
      vramMb: 12288,
      draft: { sizeBytes: 1 * GB, meta: DRAFT, kvElemBytes: 1.125 },
    }));
    const f16Kv = f16.draftVramBytes! - 1 * GB;
    const q8Kv = q8.draftVramBytes! - 1 * GB;
    expect(f16Kv).toBeGreaterThan(0);
    expect(q8Kv).toBeCloseTo(f16Kv * (1.125 / 2), 0);
  });
});

describe('autoCtx', () => {
  /** autoCtx takes the input without a ctx (it IS the ctx picker). */
  const seed = (over: Partial<PlanInput>): Omit<PlanInput, 'ctx'> => {
    const seeded = input(over);
    return {
      sizeBytes: seeded.sizeBytes,
      meta: seeded.meta,
      ramBytes: seeded.ramBytes,
      backend: seeded.backend,
      ...(seeded.vramMb != null ? { vramMb: seeded.vramMb } : {}),
    };
  };

  test('picks a ladder step within the model ceiling', () => {
    const ctx = autoCtx(seed({ vramMb: 12288 }));
    expect(ctx).toBeGreaterThanOrEqual(8192);
    expect(ctx).toBeLessThanOrEqual(LLAMA32.maxCtx!);
  });

  test('never exceeds the model ceiling', () => {
    const meta: GgufMeta = { ...LLAMA32, maxCtx: 16384 };
    expect(autoCtx(seed({ meta }))).toBeLessThanOrEqual(16384);
  });

  test('a huge KV geometry backs off to a smaller rung', () => {
    const wide: GgufMeta = { ...LLAMA32, layers: 80, kvHeads: 64, headDim: 256, maxCtx: 131072 };
    const small: GgufMeta = { ...LLAMA32, layers: 12, kvHeads: 1, headDim: 64, maxCtx: 131072 };
    const wideCtx = autoCtx(seed({ meta: wide }));
    const smallCtx = autoCtx(seed({ meta: small }));
    expect(wideCtx).toBeLessThan(smallCtx);
    expect(wideCtx).toBeGreaterThanOrEqual(8192);
  });
});

describe('engineOwnedCtx', () => {
  test('an engine without resolveCtx loads its ceiling, never the request', () => {
    // The launch has no ctx flag to carry (Magnitude): echoing the ladder pick
    // in /plan would show a context the run never loads (ADR-0043).
    expect(engineOwnedCtx({}, { requested: 65536, profile: {}, meta: LLAMA32 })).toBe(32768);
    expect(engineOwnedCtx({}, { requested: 65536, profile: {}, meta: { ...LLAMA32, maxCtx: 8192 } })).toBe(8192);
    expect(engineOwnedCtx({}, { requested: 0, profile: {}, meta: null })).toBe(32768);
  });

  test('an engine with resolveCtx maps the request through its own hook', () => {
    const runtime = { resolveCtx: ({ requested }: { requested: number }) => (requested > 0 ? Math.min(requested, 4096) : 2048) };
    expect(engineOwnedCtx(runtime, { requested: 8192, profile: {}, meta: LLAMA32 })).toBe(4096);
    expect(engineOwnedCtx(runtime, { requested: 0, profile: {}, meta: LLAMA32 })).toBe(2048);
  });
});
