import type { LocalMachineSnapshot } from './api';

/** One scope for every engine: visible host usage, optionally plus a new load.
 * Unknown baselines or increments cannot yield a fabricated projected total. */
export function hostResources(machine: LocalMachineSnapshot | null, additional: { vramBytes: number | null; ramBytes: number | null }, running: boolean, now = Date.now()) {
  const fresh = machine != null && now - machine.sampledAt <= 30000;
  const gpuFresh = fresh && machine.vram != null && now - machine.vram.at <= 30000;
  const gpu = gpuFresh ? machine.vram! : null;
  const baselineVram = gpu?.usedBytes ?? null;
  const baselineRam = fresh ? machine.ramUsedBytes : null;
  const total = (base: number | null, extra: number | null) => {
    if (base == null || !Number.isFinite(base) || base < 0) return null;
    if (running) return base;
    return extra != null && Number.isFinite(extra) && extra >= 0 ? base + extra : null;
  };
  return {
    vramBytes: total(baselineVram, additional.vramBytes),
    ramBytes: total(baselineRam, additional.ramBytes),
    baselineVram, baselineRam,
    vramTotal: gpu?.totalBytes ?? null,
    ramTotal: fresh ? machine.ramTotalBytes : null,
  };
}
