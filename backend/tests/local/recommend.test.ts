import { describe, expect, test } from 'bun:test';
import { LLAMACPP_RUNTIME, normalizeLlamaProfile } from '../../src/local/llamacpp.js';
import { rankSmartCandidates, type SmartLaunchCandidate } from '../../src/local/recommend.js';

const sampleMeta = {
  ok: true as const,
  arch: 'qwen3',
  layers: 36,
  maxCtx: 32768,
  heads: 32,
  kvHeads: 8,
  headDim: 128,
  embedding: 4096,
};

function candidate(overrides: Partial<SmartLaunchCandidate>): SmartLaunchCandidate {
  return {
    engine: 'llama.cpp',
    engineName: 'llama.cpp',
    target: 'cuda',
    targetLabel: 'CUDA',
    backend: 'cuda',
    options: { ctx: 16384, ngl: -1, kvCacheQ8: true, headroom: true, extraArgs: [] },
    profile: { flashAttn: true },
    summary: null,
    speed: 60,
    vram: 8 * 1024 ** 3,
    ram: 0,
    pressure: 0.35,
    disk: false,
    score: 0,
    usable: true,
    ...overrides,
  };
}

describe('LLAMACPP_RUNTIME.recommendLaunch', () => {
  test('recommends full-GPU balanced config with Q8 KV and reasoning parser for Qwen3', () => {
    const rec = LLAMACPP_RUNTIME.recommendLaunch!({
      modelPath: '/models/Qwen3-8B-Q4_K_M.gguf',
      meta: sampleMeta,
      sizeBytes: 5 * 1024 ** 3,
      target: 'cuda',
      backend: 'cuda',
      mode: 'balanced',
      vramMb: 24 * 1024,
      ramBytes: 64 * 1024 ** 3,
    });
    expect(rec).toBeTruthy();
    if (!rec || rec instanceof Promise) throw new Error('expected sync recommendation');
    expect(rec.options?.headroom).toBe(true);
    expect(rec.options?.kvCacheQ8).toBe(true);
    expect(rec.options?.ngl).toBe(-1);
    expect(rec.options?.ctx).toBeGreaterThanOrEqual(8192);
    expect(rec.profile?.flashAttn).toBe(true);
    expect(rec.profile?.reasoning).toBe(true);
    expect(rec.profile?.threads).toBeUndefined();
    const normalized = normalizeLlamaProfile(rec.profile);
    expect(normalized.ok).toBe(true);
  });

  test('performance mode with ample VRAM upgrades KV cache to FP16', () => {
    const rec = LLAMACPP_RUNTIME.recommendLaunch!({
      modelPath: '/models/Llama-3.1-8B-Q4_K_M.gguf',
      meta: { ...sampleMeta, arch: 'llama' },
      sizeBytes: 5 * 1024 ** 3,
      target: 'cuda',
      backend: 'cuda',
      mode: 'performance',
      vramMb: 24 * 1024,
      ramBytes: 64 * 1024 ** 3,
    });
    if (!rec || rec instanceof Promise) throw new Error('expected sync recommendation');
    expect(rec.options?.headroom).toBe(false);
    expect(rec.options?.kvCacheQ8).toBe(false);
    expect(rec.profile?.reasoning).toBeUndefined();
  });

  test('CPU or hybrid offload recommends CPU threads and Q8 KV', () => {
    const rec = LLAMACPP_RUNTIME.recommendLaunch!({
      modelPath: '/models/Llama-3.1-70B-Q4_K_M.gguf',
      meta: { ...sampleMeta, layers: 80 },
      sizeBytes: 40 * 1024 ** 3,
      target: 'cuda',
      backend: 'cuda',
      mode: 'balanced',
      vramMb: 12 * 1024,
      ramBytes: 64 * 1024 ** 3,
    });
    if (!rec || rec instanceof Promise) throw new Error('expected sync recommendation');
    expect(rec.options?.kvCacheQ8).toBe(true);
    expect(typeof rec.profile?.threads).toBe('number');
    expect(Number(rec.profile?.threads)).toBeGreaterThanOrEqual(1);
  });
});

describe('rankSmartCandidates', () => {
  test('prefers faster candidate in performance mode and lower-pressure in balanced mode', () => {
    const fastHeavy = candidate({ target: 'cuda', speed: 95, pressure: 0.9 });
    const steadyLight = candidate({ target: 'vulkan', speed: 75, pressure: 0.25 });

    const perfRanked = rankSmartCandidates([fastHeavy, steadyLight], 'performance');
    expect(perfRanked[0].target).toBe('cuda');

    const balRanked = rankSmartCandidates([fastHeavy, steadyLight], 'balanced');
    expect(balRanked[0].target).toBe('vulkan');
  });

  test('penalizes disk streaming and pushes unusable candidates to the end', () => {
    const diskStreamed = candidate({ target: 'cuda', speed: 80, pressure: 0.4, disk: true });
    const resident = candidate({ target: 'vulkan', speed: 70, pressure: 0.4, disk: false });
    const broken = candidate({ target: 'broken', speed: 999, pressure: 0.1, usable: false, error: 'missing dll' });

    const ranked = rankSmartCandidates([broken, diskStreamed, resident], 'balanced');
    expect(ranked[0].target).toBe('vulkan');
    expect(ranked[ranked.length - 1].target).toBe('broken');
  });
});
