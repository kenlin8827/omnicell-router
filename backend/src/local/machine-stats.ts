/**
 * Host-side resource readings for the Run Monitor board.
 *
 * Counters (`run-stats.ts`) answer "how fast"; this module answers "why".
 * A run pinned at 6 tok/s is only diagnosable if the operator can see that the
 * card is full, the RAM is swapping or every core is busy — and the gateway
 * host IS the machine running the model, so `os` + `nvidia-smi` read exactly
 * the thing the operator is asking about, not a remote approximation.
 *
 * Two rules shape the implementation:
 *
 * - **Sampling is decoupled from request handling.** The console polls the
 *   monitor every two seconds while anything is live; a probe that shells out
 *   must never sit in that path. One process-local sampler owns the cadence and
 *   the route only reads the latest snapshot.
 * - **The sampler only runs while somebody is watching.** Every monitor request
 *   touches it; after a minute with no reader it stops, so an idle gateway pays
 *   nothing for a page nobody has open (the same reasoning that stops the
 *   board's own polling when nothing runs).
 *
 * VRAM is the expensive reading: on Windows every `nvidia-smi` is a process
 * creation, so it is sampled on a slower beat than RAM/CPU. RAM and CPU come
 * from `os` and cost nothing.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';

function readProcesses(): Array<{ pid: number; parentPid: number; rssBytes: number }> {
  const result: Array<{ pid: number; parentPid: number; rssBytes: number }> = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const status = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const parent = status.match(/^PPid:\s*(\d+)/m);
        const rss = status.match(/^VmRSS:\s*(\d+)\s+kB/m);
        if (parent && rss) result.push({ pid: Number(entry), parentPid: Number(parent[1]), rssBytes: Number(rss[1]) * 1024 });
      } catch { /* Exited or inaccessible process: no invented zero reading. */ }
    }
  } catch { /* Non-procfs host: no process attribution. */ }
  return result;
}

/** One GPU process's VRAM footprint, as the driver reports it. */
export interface MachineVramProcess {
  pid: number;
  usedBytes: number;
}

/** The discrete-GPU half of a snapshot. `null` on the snapshot means either
 *  "no GPU answered" or "the first probe has not landed yet" — `vramProbed`
 *  tells those apart. */
export interface MachineVram {
  usedBytes: number;
  totalBytes: number;
  /** Mean SM utilisation across GPUs, when the driver reports it. */
  utilizationPct: number | null;
  /** Hottest GPU, in °C. */
  temperatureC: number | null;
  gpus: string[];
  /** Per-process VRAM (best effort: WDDM drivers often report a partial list,
   *  in which case this is short or empty rather than wrong). */
  procs: MachineVramProcess[];
  /** When THIS reading was taken. It rides its own beat, so it can be older
   *  than `sampledAt`. */
  at: number;
}

export interface MachineSnapshot {
  /** Process residency/ancestry where the OS exposes it; absent is unreadable. */
  processes?: Array<{ pid: number; parentPid: number; rssBytes: number }>;
  /** When the RAM/CPU figures were taken. */
  sampledAt: number;
  platform: string;
  arch: string;
  /** CPU model as the OS reports it (empty on some VMs). */
  cpuModel: string;
  /** Logical processors. */
  cores: number;
  /** Logical cores busy right now — "4 / 16 cores" is the actionable form; a
   *  bare 25% hides whether the engine's `--threads` matches the machine. */
  cpuBusyCores: number;
  cpuPct: number;
  ramTotalBytes: number;
  ramUsedBytes: number;
  vram: MachineVram | null;
  /** A discrete-GPU probe has completed at least once, so a null `vram` means
   *  "none answered" rather than "not measured yet". */
  vramProbed: boolean;
}

/** How often RAM/CPU are re-read. Matches the board's live poll so a reading is
 *  never older than one refresh. */
export const MACHINE_TICK_MS = 2_000;
/** VRAM rides every Nth tick — a subprocess per probe, not a syscall. */
export const MACHINE_VRAM_EVERY = 3;
/** No reader for this long and the sampler stops. */
export const MACHINE_IDLE_STOP_MS = 60_000;

interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface MachineStatsDeps {
  cpus?: () => Array<{ model: string; times: CpuTimes }>;
  totalmem?: () => number;
  freemem?: () => number;
  probeVram?: () => Promise<MachineVram | null>;
  now?: () => number;
}

let testDeps: MachineStatsDeps | null = null;

/** Test seam: swap the OS readers and the GPU probe. */
export function setMachineStatsDepsForTests(deps: MachineStatsDeps | null): void {
  testDeps = deps;
  stopSampler();
  snapshot = null;
  lastCpu = null;
  lastTouch = 0;
  tickCount = 0;
  vramProbed = false;
  vramMisses = 0;
  probing = false;
  procsUnusableProbes = 0;
  procsProbeSeq = 0;
  lastProcs = [];
}

function now(deps?: MachineStatsDeps): number {
  return deps?.now?.() ?? Date.now();
}

function cpus(deps?: MachineStatsDeps) {
  return deps?.cpus?.() ?? os.cpus();
}

let snapshot: MachineSnapshot | null = null;
let lastCpu: Array<{ times: CpuTimes }> | null = null;
let timer: NodeJS.Timeout | null = null;
let lastTouch = 0;
let tickCount = 0;
let vramProbed = false;
/** True while a probe is in flight, so a slow `nvidia-smi` never overlaps. */
let probing = false;
/** Consecutive probes with no answer. A box without `nvidia-smi` must not pay
 *  a failing subprocess every six seconds for the whole time the page is open,
 *  so after a few misses the probe drops to a minute beat. */
let vramMisses = 0;

/** Probe cadence in ticks: every `MACHINE_VRAM_EVERY` while a GPU answers,
 *  every 30 ticks (a minute) once several probes have come back empty. */
function vramEveryTicks(): number {
  return vramMisses >= 3 ? 30 : MACHINE_VRAM_EVERY;
}

function sumTimes(times: CpuTimes): { busy: number; total: number } {
  const busy = times.user + times.nice + times.sys + times.irq;
  return { busy, total: busy + times.idle };
}

/** Busy share between two `os.cpus()` reads. A first read has no predecessor,
 *  so it falls back to the cumulative-since-boot average — a real number that
 *  is replaced by the true instant reading one tick later. */
function cpuUsage(current: Array<{ times: CpuTimes }>, previous: Array<{ times: CpuTimes }> | null): { pct: number; busyCores: number } {
  let busy = 0;
  let total = 0;
  const length = Math.min(current.length, previous?.length ?? current.length);
  for (let i = 0; i < length; i += 1) {
    const cur = sumTimes(current[i]!.times);
    const prev = previous ? sumTimes(previous[i]!.times) : { busy: 0, total: 0 };
    busy += Math.max(0, cur.busy - prev.busy);
    total += Math.max(0, cur.total - prev.total);
  }
  if (total <= 0) return { pct: 0, busyCores: 0 };
  const pct = Math.min(100, (busy / total) * 100);
  return { pct, busyCores: (pct / 100) * current.length };
}

function runCapture(command: string, args: string[], timeoutMs = 6000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout) => {
        resolve({ ok: !err, stdout: typeof stdout === 'string' ? stdout : '' });
      });
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

/**
 * Read discrete VRAM from the NVIDIA driver. `nvidia-smi` is the only portable
 * source for live VRAM on this platform pair; an AMD/Intel box answers nothing
 * and the snapshot simply has no GPU half (the page says so rather than
 * drawing an empty gauge).
 */
/** Consecutive probes whose process table answered with rows but no usable
 *  memory figure — the Windows WDDM shape (`pid, [N/A]`). After a few of those
 *  the query drops to a minute beat: it scans every process, and a driver that
 *  never attributes memory should not cost that scan every six seconds. A
 *  driver that starts attributing resets the gap immediately. */
let procsUnusableProbes = 0;
/** VRAM probe counter, so the process table can ride a slower multiple of it. */
let procsProbeSeq = 0;
/** Last attribution the driver actually gave, reused while the query is throttled. */
let lastProcs: MachineVramProcess[] = [];

function procsProbeGap(): number {
  return procsUnusableProbes >= 3 ? 10 : 1;
}

async function probeNvidia(nowMs: number): Promise<MachineVram | null> {
  if (process.platform === 'darwin') return null;
  procsProbeSeq += 1;
  const askForProcs = procsProbeSeq % procsProbeGap() === 0;
  const [memory, procs] = await Promise.all([
    runCapture('nvidia-smi', [
      '--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu',
      '--format=csv,noheader,nounits',
    ]),
    askForProcs
      ? runCapture('nvidia-smi', ['--query-compute-apps=pid,used_gpu_memory', '--format=csv,noheader,nounits'])
      : Promise.resolve({ ok: false, stdout: '' }),
  ]);
  if (!memory.ok || !memory.stdout.trim()) return null;

  let usedBytes = 0;
  let totalBytes = 0;
  let utilSum = 0;
  let utilCount = 0;
  let temperatureC: number | null = null;
  const gpus: string[] = [];
  for (const line of memory.stdout.split('\n')) {
    const parts = line.split(',').map((part) => part.trim());
    if (parts.length < 3) continue;
    const [name, usedRaw, totalRaw, utilRaw, tempRaw] = parts;
    const used = Number(usedRaw);
    const total = Number(totalRaw);
    if (!Number.isFinite(total) || total <= 0) continue;
    // A total with no readable `used` is a reading that could not be taken; a 0
    // there draws "the card is empty", the most misleading answer possible
    // (ADR-0046: null, never 0), so the card is skipped exactly like one the
    // driver hid.
    if (!Number.isFinite(used) || used < 0) continue;
    gpus.push(name ?? 'GPU');
    usedBytes += used;
    totalBytes += total;
    const util = Number(utilRaw);
    if (Number.isFinite(util) && util >= 0) {
      utilSum += util;
      utilCount += 1;
    }
    const temp = Number(tempRaw);
    if (Number.isFinite(temp) && temp > 0) temperatureC = Math.max(temperatureC ?? 0, temp);
  }
  if (totalBytes <= 0) return null;

  // A skipped query reuses the previous attribution rather than reporting an
  // empty card — the throttle is about cost, not about the reading.
  let byPid: MachineVramProcess[] = askForProcs ? [] : lastProcs;
  if (askForProcs && procs.ok) {
    let rows = 0;
    for (const line of procs.stdout.split('\n')) {
      if (!line.trim()) continue;
      rows += 1;
      const [pidRaw, usedRaw] = line.split(',').map((part) => part.trim());
      const pid = Number(pidRaw);
      const used = Number(usedRaw);
      // The driver prints "[N/A]" for unreadable rows and a sentence when no
      // process is attached; both fail the numeric check.
      if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(used) || used <= 0) continue;
      byPid.push({ pid, usedBytes: used * 1_048_576 });
    }
    // Rows but no figures is a driver limitation, not an idle card; an empty
    // table (no processes) clears the count so attribution resumes the moment a
    // run claims the card.
    procsUnusableProbes = rows > 0 && byPid.length === 0 ? procsUnusableProbes + 1 : 0;
    lastProcs = byPid;
  }

  return {
    usedBytes: usedBytes * 1_048_576,
    totalBytes: totalBytes * 1_048_576,
    utilizationPct: utilCount > 0 ? utilSum / utilCount : null,
    temperatureC,
    gpus,
    procs: byPid,
    at: nowMs,
  };
}

function takeTick(): void {
  const deps = testDeps ?? undefined;
  const at = now(deps);
  const current = cpus(deps);
  const usage = cpuUsage(current, lastCpu);
  lastCpu = current;

  const totalmem = deps?.totalmem ?? os.totalmem;
  const freemem = deps?.freemem ?? os.freemem;
  const ramTotalBytes = totalmem();
  let available = freemem();
  // Linux cache is reclaimable: MemFree alone wrongly counts it as pressure.
  if (process.platform === 'linux' && !testDeps) {
    try {
      const match = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s*(\d+)\s+kB/m);
      if (match) available = Math.min(ramTotalBytes, Number(match[1]) * 1024);
    } catch { /* Use the OS fallback when MemAvailable cannot be read. */ }
  }
  const ramUsedBytes = Math.max(0, ramTotalBytes - available);

  const previousVram = snapshot?.vram ?? null;
  snapshot = {
    ...(process.platform === 'linux' && !testDeps ? { processes: readProcesses() } : {}),
    sampledAt: at,
    platform: process.platform,
    arch: process.arch,
    cpuModel: current[0]?.model?.trim() || '',
    cores: current.length,
    cpuBusyCores: usage.busyCores,
    cpuPct: usage.pct,
    ramTotalBytes,
    ramUsedBytes,
    vram: previousVram,
    vramProbed,
  };

  if (tickCount % vramEveryTicks() === 0 && !probing) {
    probing = true;
    const probe = deps?.probeVram ?? ((ms: number) => probeNvidia(ms));
    void probe(at)
      .then((vram) => {
        vramProbed = true;
        vramMisses = vram ? 0 : vramMisses + 1;
        const latest = snapshot;
        if (latest) {
          latest.vramProbed = true;
          // A failed probe keeps the last good reading: a transient driver
          // hiccup is not evidence that the card vanished, and `vram.at` tells
          // the page how old it is.
          if (vram) latest.vram = vram;
        }
      })
      .catch(() => {
        vramProbed = true;
        vramMisses += 1;
        if (snapshot) snapshot.vramProbed = true;
      })
      .finally(() => {
        probing = false;
      });
  }
  tickCount += 1;
}

function stopSampler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function startSampler(at: number): void {
  lastTouch = at;
  if (timer) return;
  takeTick();
  timer = setInterval(() => {
    const tickAt = now(testDeps ?? undefined);
    if (tickAt - lastTouch > MACHINE_IDLE_STOP_MS) {
      stopSampler();
      return;
    }
    takeTick();
  }, MACHINE_TICK_MS);
  // Never hold the process open: the sampler is a console convenience, not
  // part of the gateway's lifecycle.
  timer.unref?.();
}

/**
 * Mark a reader as present and make sure the sampler is running. Call this from
 * the monitor route — that request is the only reason the sampler exists.
 */
export function touchMachineSampler(): void {
  const at = now(testDeps ?? undefined);
  if (!timer) {
    startSampler(at);
    return;
  }
  lastTouch = at;
}

/**
 * The latest reading. Synchronously takes one if none exists yet, so the first
 * paint already has RAM/CPU; the GPU half lands on the next poll.
 */
export function machineSnapshot(): MachineSnapshot | null {
  if (!snapshot) {
    if (!timer) lastTouch = now(testDeps ?? undefined);
    takeTick();
  }
  return snapshot;
}

/** Take a reading now (tests and any future caller that wants an immediate
 *  sample). The CPU/RAM half is synchronous; the GPU half resolves on a later
 *  turn, exactly as it does on the sampler's own beat. */
export function sampleMachineNow(): MachineSnapshot {
  takeTick();
  return snapshot!;
}

/** Drop the snapshot and stop sampling. Used by tests; production stops itself
 *  through the idle window (`MACHINE_IDLE_STOP_MS`) when the console closes. */
export function stopMachineSampler(): void {
  stopSampler();
  snapshot = null;
  lastCpu = null;
  lastTouch = 0;
  tickCount = 0;
  vramProbed = false;
  vramMisses = 0;
  probing = false;
  procsUnusableProbes = 0;
  procsProbeSeq = 0;
  lastProcs = [];
}
