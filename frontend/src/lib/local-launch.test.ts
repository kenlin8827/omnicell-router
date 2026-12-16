import { describe, expect, it } from 'vitest';
import { bestEngineChoice, rememberedEngineChoice, launchFormFor, rankLaunchPlans } from './local-launch';
import type { LocalInstalledModel, LocalPlanResponse, LocalRun } from './api';

const cpu = { engine: 'first', target: 'cpu', backend: 'cpu' };
const gpu = { engine: 'second', target: 'cuda', backend: 'cuda' };
const other = { engine: 'second', target: 'vulkan', backend: 'vulkan' };
const model = { id: 'm' } as LocalInstalledModel;

describe('remembered engine and target', () => {
  it('keeps the latest successful pair even when it is CPU and lower priority', () => {
    const saved = { ...model, launchHistory: [
      { engine: 'second', target: 'cuda', at: 1 },
      { engine: 'first', target: 'cpu', at: 2 },
    ] } as LocalInstalledModel;
    expect(rememberedEngineChoice([gpu, cpu], saved)).toBe(cpu);
  });
  it('requests fresh selection on first use or when the last pair is unavailable', () => {
    expect(rememberedEngineChoice([gpu], model)).toBeNull();
    const saved = { ...model, launchHistory: [{ engine: 'first', target: 'cpu', at: 2 }] } as LocalInstalledModel;
    expect(rememberedEngineChoice([gpu], saved)).toBeNull();
  });
  it('uses legacy successful runs and ignores failed attempts that never became ready', () => {
    const success = { modelId: 'm', engine: 'first', target: 'cpu', status: 'stopped', startedAt: 1, readyAt: 2 } as LocalRun;
    const failed = { modelId: 'm', engine: 'second', target: 'cuda', status: 'failed', startedAt: 3 } as LocalRun;
    expect(rememberedEngineChoice([gpu, cpu], model, [failed, success])).toBe(cpu);
  });
  it('follows the active instance and never reads another model history', () => {
    const active = { modelId: 'm', engine: 'second', target: 'vulkan', status: 'ready', startedAt: 3 } as LocalRun;
    expect(rememberedEngineChoice([gpu, other], model, [active])).toBe(other);
    expect(rememberedEngineChoice([gpu, other], { ...model, id: 'another' }, [active])).toBeNull();
  });
});

describe('launch selection and engine-scoped memory', () => {
  it('prefers acceleration then operator catalog order, with empty fallback', () => {
    expect(bestEngineChoice([])).toBeNull();
    expect(bestEngineChoice([cpu])).toBe(cpu);
    expect(bestEngineChoice([cpu, gpu])).toBe(gpu);
    expect(bestEngineChoice([other, gpu])).toBe(other);
  });
  it('restores a successful target within the preferred engine only', () => {
    const saved = { ...model, launchHistory: [{ engine: 'second', target: 'vulkan', at: 1 }] } as LocalInstalledModel;
    expect(bestEngineChoice([gpu, other], saved)).toBe(other);
    expect(bestEngineChoice([gpu], saved)).toBe(gpu);
    const preferred = { engine: 'preferred', target: 'cuda', backend: 'cuda' };
    expect(bestEngineChoice([preferred, other], saved)).toBe(preferred);
    expect(bestEngineChoice([cpu, gpu], { ...saved, launchHistory: [{ engine: 'first', target: 'cpu', at: 2 }] } as LocalInstalledModel)).toBe(gpu);
  });
  it('never carries argv from another engine or a failed attempt', () => {
    const saved = { ...model, launchDefaults: { second: { ctx: 8192, ngl: -1, kvCacheQ8: true, autoRestart: true, headroom: true, extraArgs: ['--saved'] } } };
    const failed = { modelId: 'm', engine: 'second', target: 'cuda', status: 'failed', options: { extraArgs: ['--bad'] } } as LocalRun;
    expect(launchFormFor(saved, gpu, [failed])).toEqual(saved.launchDefaults!.second);
    expect(launchFormFor(saved, cpu, [failed])).toEqual({ headroom: true });
  });
  it('restores live options only for the exact model, engine and target', () => {
    const live = { modelId: 'm', engine: 'second', target: 'cuda', status: 'ready', options: { ctx: 4096 } } as LocalRun;
    expect(launchFormFor(model, gpu, [live])).toEqual({ ctx: 4096 });
    expect(launchFormFor(model, other, [live])).toEqual({ headroom: true });
    expect(launchFormFor({ ...model, id: 'another' }, gpu, [live])).toEqual({ headroom: true });
  });
});

const gib = 1024 ** 3;
function preview(speed: number, memory: number, disk = false): LocalPlanResponse {
  return { plan: { estTokPerSec: speed, vramBytes: memory * gib, ramBytes: 2 * gib, diskStreamed: disk },
    vramMb: 16 * 1024, ramBytes: 32 * gib } as LocalPlanResponse;
}
describe('balanced launch ranking', () => {
  it('trades a small speed gain for resources in balanced mode, and speed in performance mode', () => {
    const rows = [{ choice: gpu, plan: preview(100, 14) }, { choice: other, plan: preview(90, 4) }];
    expect(rankLaunchPlans(rows, 'balanced')[0].target).toBe('vulkan');
    expect(rankLaunchPlans(rows, 'performance')[0].target).toBe('cuda');
  });
  it('keeps capacity penalties in performance mode', () => {
    const rows = [{ choice: gpu, plan: preview(100, 32) }, { choice: other, plan: preview(90, 4) }];
    expect(rankLaunchPlans(rows, 'performance')[0].target).toBe('vulkan');
  });
  it('uses speed and prefers lower resource pressure at the same speed', () => {
    expect(rankLaunchPlans([{ choice: gpu, plan: preview(20, 14) }, { choice: other, plan: preview(20, 4) }])[0].target).toBe('vulkan');
    expect(rankLaunchPlans([{ choice: gpu, plan: preview(100, 10) }, { choice: other, plan: preview(10, 4) }])[0].target).toBe('cuda');
  });
  it('penalizes disk streaming and over-capacity plans', () => {
    expect(rankLaunchPlans([{ choice: gpu, plan: preview(20, 4, true) }, { choice: other, plan: preview(20, 4) }])[0].target).toBe('vulkan');
    expect(rankLaunchPlans([{ choice: gpu, plan: preview(100, 32) }, { choice: other, plan: preview(20, 4) }])[0].target).toBe('vulkan');
  });
  it('falls back on unknown data and excludes refused previews', () => {
    const unknown = { plan: null } as LocalPlanResponse;
    expect(rankLaunchPlans([{ choice: gpu, plan: unknown }])).toEqual([]);
    expect(rankLaunchPlans([{ choice: gpu, plan: { ...preview(100, 4), commandError: 'missing artifact' } }])).toEqual([]);
  });
  it('does not change rankings with free memory or unqualified benchmarks', () => {
    const a = preview(20, 4);
    const b = preview(20, 4);
    b.vramFreeMb = 1;
    b.ramFreeBytes = 1;
    b.benchmark = { tokPerSec: 999, ctx: 4096, headroom: true, at: 1, tokens: 100, ms: 10 };
    const ranked = rankLaunchPlans([{ choice: gpu, plan: a }, { choice: other, plan: b }]);
    expect(ranked[0].score).toBe(ranked[1].score);
    expect(ranked[0].target).toBe('cuda');
  });
});
