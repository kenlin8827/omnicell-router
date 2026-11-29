import { describe, expect, test } from 'bun:test';
import { ramKeepGib, resourceEnv, resourcePlan, resourceReserves } from '../../src/local/resources.js';

const GiB = 1_073_741_824;

describe('the resource switch', () => {
  test('a 12 GB display card keeps the 1536 MiB floor in both modes', () => {
    const reserves = resourceReserves({ vramMb: 12_288 });
    expect(reserves).toEqual({ work: 1536, performance: 1536 });
  });

  test('a 24 GB card leaves the fifth in work mode and only the floor in performance', () => {
    const reserves = resourceReserves({ vramMb: 24_576 });
    // A fifth of 24 GB is 4915; the 1536 cap applies only to cards of 16 GB or less.
    expect(reserves.work).toBe(4915);
    expect(reserves.performance).toBe(1024);
  });

  test('no reading counts as a display card, never as a headless one', () => {
    expect(resourceReserves({})).toEqual({ work: 1536, performance: 1536 });
  });

  test('a GPU-side vision reader raises the floor to 2048', () => {
    expect(resourceReserves({ vramMb: 12_288, visionOnGpu: true })).toEqual({ work: 2048, performance: 2048 });
  });

  test('work mode adds the RAM the engine must keep free; performance does not', () => {
    const work = resourcePlan({ headroom: true, vramMb: 12_288, ramBytes: 32 * GiB });
    expect(work).toEqual({ mode: 'work', reserveMib: 1536, ramKeepGib: 7 });
    expect(resourceEnv(work)).toEqual({ STRATA_RAM_KEEP_GIB: '7' });

    const perf = resourcePlan({ headroom: false, vramMb: 12_288, ramBytes: 32 * GiB });
    expect(perf).toEqual({ mode: 'performance', reserveMib: 1536 });
    expect(resourceEnv(perf)).toEqual({});
  });

  test('the RAM figure is a fifth of the PC, clamped to 5-8 GiB', () => {
    expect(ramKeepGib(16 * GiB)).toBe(5);
    expect(ramKeepGib(32 * GiB)).toBe(7);
    expect(ramKeepGib(64 * GiB)).toBe(8);
    expect(ramKeepGib(128 * GiB)).toBe(8);
  });
});
