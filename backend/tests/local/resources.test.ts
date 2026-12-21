import { beforeAll, describe, expect, test } from 'bun:test';
import { strataPluginAvailable } from '../helpers/strata-plugin.js';

const GiB = 1_073_741_824;

type Resources = typeof import('../../../plugins/strata-engine/src/resources.js');
let ramBudgetBytes: Resources['ramBudgetBytes'];
let ramKeepGib: Resources['ramKeepGib'];
let ramNeedFits: Resources['ramNeedFits'];
let resourceEnv: Resources['resourceEnv'];
let resourcePlan: Resources['resourcePlan'];
let resourceReserves: Resources['resourceReserves'];

beforeAll(async () => {
  if (!strataPluginAvailable()) return;
  const mod = await import('../../../plugins/strata-engine/src/resources.js');
  ({ ramBudgetBytes, ramKeepGib, ramNeedFits, resourceEnv, resourcePlan, resourceReserves } = mod);
});

describe.skipIf(!strataPluginAvailable())('the resource switch', () => {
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
    expect(work).toEqual({ mode: 'work', reserveMib: 1536, host: 'general', ramKeepGib: 7 });
    expect(resourceEnv(work)).toEqual({ STRATA_RAM_KEEP_GIB: '7' });

    const perf = resourcePlan({ headroom: false, vramMb: 12_288, ramBytes: 32 * GiB });
    expect(perf).toEqual({ mode: 'performance', reserveMib: 1536, host: 'general' });
    expect(resourceEnv(perf)).toEqual({});
  });

  test('the q4-lite host keeps its vendor figures and never gets the env channel', () => {
    // The host tag rides on the plan because the delivery is host-specific:
    // the general engine reads the figure from `env`, the q4-lite host from
    // its own `--ram-reserve-mib` flag (registry.ts) — the env variable is a
    // name its binary does not know.
    const work = resourcePlan({ headroom: true, host: 'q4-lite', vramMb: 12_288, ramBytes: 64 * GiB });
    expect(work).toEqual({ mode: 'work', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 13 });
    expect(resourceEnv(work)).toEqual({});
    const perf = resourcePlan({ headroom: false, host: 'q4-lite', vramMb: 12_288, ramBytes: 64 * GiB });
    expect(perf).toEqual({ mode: 'performance', reserveMib: 1536, host: 'q4-lite', ramKeepGib: 2 });
    expect(resourceEnv(perf)).toEqual({});
  });

  test('the RAM figure is a fifth of the PC, clamped to 5-8 GiB', () => {
    expect(ramKeepGib(16 * GiB)).toBe(5);
    expect(ramKeepGib(32 * GiB)).toBe(7);
    expect(ramKeepGib(64 * GiB)).toBe(8);
    expect(ramKeepGib(128 * GiB)).toBe(8);
  });

  test('a resident set that eats the budget drops the keep instead of starving the arena', () => {
    // The measured failure: a 64 GiB PC with a browser holding half of it
    // (36 GiB free), a 33 GiB expert arena, and the fifth-of-the-PC figure
    // asking the engine for 8 GiB more — `expert arena needs 41.02 GiB …
    // 12.61 GiB short`, experts streamed off the drive. "Leave room" measured
    // against the machine's TOTAL is what produced that demand; measured
    // against what is free, there is nothing left to keep and the arena lands.
    const plan = resourcePlan({
      headroom: true,
      vramMb: 12_288,
      ramBytes: 64 * GiB,
      ramAvailableBytes: 36 * GiB,
      ramNeedBytes: 35_454_976_000,
    });
    expect(plan).toEqual({ mode: 'work', reserveMib: 1536, host: 'general' });
    expect(resourceEnv(plan)).toEqual({});
    expect(ramNeedFits(36 * GiB, 35_454_976_000)).toBe(true);
    // …and the same budget does NOT hold the arena when the machine is smaller.
    expect(ramNeedFits(34 * GiB, 35_454_976_000)).toBe(false);
  });

  test('the keep shrinks to what the budget can spare, and never below the OS floor', () => {
    // 40 GiB free, 33 GiB claimed: 7 GiB spare, minus the 2 GiB margin.
    const tight = resourcePlan({ headroom: true, vramMb: 12_288, ramBytes: 128 * GiB, ramAvailableBytes: 40 * GiB, ramNeedBytes: 35_454_976_000 });
    expect(tight.ramKeepGib).toBe(4);
    // Idle host: the vendor's figure stands unchanged.
    const idle = resourcePlan({ headroom: true, vramMb: 12_288, ramBytes: 128 * GiB, ramAvailableBytes: 120 * GiB, ramNeedBytes: 35_454_976_000 });
    expect(idle.ramKeepGib).toBe(8);
  });

  test('an absent reading budgets against the machine, so an idle host behaves as before', () => {
    const plan = resourcePlan({ headroom: true, vramMb: 12_288, ramBytes: 32 * GiB, ramNeedBytes: 4 * GiB });
    expect(plan.ramKeepGib).toBe(7);
    expect(ramBudgetBytes(32 * GiB, undefined)).toBe(32 * GiB);
    // A reading can never exceed the machine itself.
    expect(ramBudgetBytes(32 * GiB, 64 * GiB)).toBe(32 * GiB);
  });
});
