/**
 * Host-side readings for the Run Monitor board.
 *
 * These tests pin the rules that make the module safe to sit behind a
 * two-second poll: a missing reading is `null` (never a zero that reads as
 * "nothing is using the card"), and per-process VRAM attribution is passed
 * through untouched so a run card can claim its own share.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  machineSnapshot,
  sampleMachineNow,
  setMachineStatsDepsForTests,
  stopMachineSampler,
  type MachineVram,
} from '../../src/local/machine-stats.js';

const GiB = 1_073_741_824;

/** Cumulative-since-boot CPU counters, the shape `os.cpus()` returns. */
function times(user: number, idle: number) {
  return { user, nice: 0, sys: 0, idle, irq: 0 };
}

afterEach(() => {
  setMachineStatsDepsForTests(null);
  stopMachineSampler();
});

describe('machine snapshot', () => {
  test('reads RAM and CPU from the OS', () => {
    setMachineStatsDepsForTests({
      cpus: () => [0, 1, 2, 3].map(() => ({ model: 'Test CPU', times: times(100, 900) })),
      totalmem: () => 64 * GiB,
      freemem: () => 48 * GiB,
      probeVram: async () => null,
    });

    const snapshot = machineSnapshot();
    expect(snapshot?.ramTotalBytes).toBe(64 * GiB);
    expect(snapshot?.ramUsedBytes).toBe(16 * GiB);
    expect(snapshot?.cores).toBe(4);
    expect(snapshot?.cpuModel).toBe('Test CPU');
  });

  test('CPU percentage is the delta between two readings, not since boot', () => {
    let cpu = times(0, 1_000);
    setMachineStatsDepsForTests({
      cpus: () => [0, 1, 2, 3].map(() => ({ model: 'CPU', times: cpu })),
      totalmem: () => 64 * GiB,
      freemem: () => 32 * GiB,
      probeVram: async () => null,
    });

    sampleMachineNow();
    // Across all four cores: 400 units busy over 1,600 units of wall time.
    cpu = times(400, 2_200);
    const second = sampleMachineNow();
    expect(second.cpuPct).toBe(25);
    expect(second.cpuBusyCores).toBe(1);
  });

  test('a missing GPU is null, not zero', () => {
    setMachineStatsDepsForTests({
      cpus: () => [{ model: 'CPU', times: times(1, 1) }],
      totalmem: () => 8 * GiB,
      freemem: () => 4 * GiB,
      probeVram: async () => null,
    });

    const snapshot = machineSnapshot();
    expect(snapshot?.vram).toBeNull();
    // Before the probe resolves the page must say "sampling", not "no GPU".
    expect(snapshot?.vramProbed).toBe(false);
  });

  test('a reported GPU keeps its per-process attribution', async () => {
    const vram: MachineVram = {
      usedBytes: 21 * GiB,
      totalBytes: 24 * GiB,
      utilizationPct: 92,
      temperatureC: 71,
      gpus: ['Test GPU'],
      procs: [{ pid: 4242, usedBytes: 20 * GiB }],
      at: 5,
    };
    setMachineStatsDepsForTests({
      cpus: () => [{ model: 'CPU', times: times(1, 1) }],
      totalmem: () => 64 * GiB,
      freemem: () => 32 * GiB,
      probeVram: async () => vram,
    });

    machineSnapshot();
    // The probe settles on the microtask queue; let it land.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const snapshot = machineSnapshot();
    expect(snapshot?.vramProbed).toBe(true);
    expect(snapshot?.vram?.totalBytes).toBe(24 * GiB);
    expect(snapshot?.vram?.procs).toEqual([{ pid: 4242, usedBytes: 20 * GiB }]);
    expect(snapshot?.vram?.gpus).toEqual(['Test GPU']);
  });

  test('a failing probe marks the snapshot probed instead of throwing', async () => {
    setMachineStatsDepsForTests({
      cpus: () => [{ model: 'CPU', times: times(1, 1) }],
      totalmem: () => 8 * GiB,
      freemem: () => 4 * GiB,
      probeVram: async () => {
        throw new Error('nvidia-smi exploded');
      },
    });

    machineSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const snapshot = machineSnapshot();
    expect(snapshot?.vram).toBeNull();
    expect(snapshot?.vramProbed).toBe(true);
  });
});
