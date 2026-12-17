import type { LocalMachineSnapshot, LocalRun } from './api';

export function resourcesForRun(run: LocalRun | null, machine: LocalMachineSnapshot | null, now = Date.now()) {
  if (!run || !machine || machine.sampledAt < run.startedAt || now - machine.sampledAt > 30000) return { vramBytes: null, ramBytes: null };
  const roots = [run.pid, ...(run.aux ?? []).map(row => row.pid)].filter((pid): pid is number => typeof pid === 'number');
  const pids = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const proc of machine.processes ?? []) if (pids.has(proc.parentPid) && !pids.has(proc.pid)) { pids.add(proc.pid); changed = true; }
  }
  const procs = machine.processes?.filter(proc => pids.has(proc.pid)) ?? [];
  const gpu = machine.vram && machine.vram.at >= run.startedAt && now - machine.vram.at <= 30000 ? machine.vram.procs.filter(proc => pids.has(proc.pid)) : [];
  return {
    vramBytes: gpu.length ? gpu.reduce((sum, proc) => sum + proc.usedBytes, 0) : null,
    ramBytes: roots.length && roots.every(pid => procs.some(proc => proc.pid === pid)) ? procs.reduce((sum, proc) => sum + proc.rssBytes, 0) : null,
  };
}
