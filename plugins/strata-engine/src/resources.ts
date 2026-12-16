/**
 * The run console's resource switch ("leave room for my work" vs "full
 * performance"), as the numbers an engine-owned placement writes into its
 * launch input.
 *
 * The rule is the vendor's own (`native-resources.mjs` in the Strata app), not
 * a gateway invention: the same floors, the same cap on a small card, the same
 * RAM-keep figure. It exists because VRAM left below ~1-1.5 GiB makes the
 * Windows display driver page GPU memory to system RAM, and decode then falls
 * to a few tokens a second — the engine warns about exactly this in its log.
 *
 * Everything here is a machine fact + one operator choice; nothing is measured.
 */

/** A display card of 16 GB or less keeps this free even at "full performance". */
const DISPLAY_RESERVE_MIB_SMALL = 1536;
/** Above 16 GB the same floor is one GiB. */
const DISPLAY_RESERVE_MIB_LARGE = 1024;
/** A GPU-side vision reader needs its own room on top of the floor. */
const PICTURES_RESERVE_MIB = 2048;
/** "Leave room" asks for a fifth of the card, but no more than this below 16 GB. */
const WORK_FIFTH_CAP_MIB = 1536;
/** Below this card size the fifth is capped (a fifth of 12 GB cost ~20% speed vs the cap). */
const SMALL_CARD_GB = 16;
/** Never keep less than this for the OS: below it the machine swaps and the
 *  engine's own threads stall harder than a smaller cache would. */
const RAM_KEEP_MIN_GIB = 2;
/** Slack left on top of an engine's declared resident set, so the allocator's
 *  own overhead does not land in the OS's free list. */
const RAM_FIT_MARGIN_GIB = 2;
/** The q4-lite host keeps a FIFTH of the machine free at "leave room" — its
 *  Qwen4 family's own rule (12.8 GiB on a 64 GB PC), no clamp. */
const Q4_RAM_KEEP_WORK_FRACTION = 0.2;
/** ...and a fixed system figure at "full performance" (the same 2048 MiB its
 *  own app keeps). */
const Q4_RAM_KEEP_PERFORMANCE_GIB = 2;

export type ResourceMode = 'work' | 'performance';

export interface ResourcePlan {
  mode: ResourceMode;
  /** The VRAM kept free for the desktop and the driver, in MiB — written as
   *  the family's own reserve flag (`registry.ts` owns the spelling). */
  reserveMib: number;
  /** Which host reads the RAM figure: the general engine takes it from the
   *  environment (`STRATA_RAM_KEEP_GIB`, `resourceEnv`), while the q4-lite
   *  host declares its own `--ram-reserve-mib` flag (`registry.ts`) and never
   *  reads that name. */
  host: 'general' | 'q4-lite';
  /** RAM kept free for the operator's other work, GiB. */
  ramKeepGib?: number;
}

/** RAM "leave room" asks the engine to keep free: 20% of the PC, clamped 5-8 GiB. */
export function ramKeepGib(ramBytes: number): number {
  const gb = ramBytes / 1_073_741_824;
  return Math.min(8, Math.max(5, Math.ceil(gb * 0.2)));
}

export interface ResourceInput {
  /** The console's switch; true = "leave room for my work". */
  headroom: boolean;
  /** Detected total VRAM in MiB; absent = no reading (treated as a display card). */
  vramMb?: number;
  /** Total system RAM in bytes. */
  ramBytes: number;
  /** RAM available to a launch right now, in bytes (`os.freemem`, the same
   *  reading the engine itself budgets with). The resident set has to fit in
   *  THIS, not in the machine: a browser holding half of RAM leaves the arena
   *  nowhere to land even though the total says otherwise. Absent = assume the
   *  whole machine is free. */
  ramAvailableBytes?: number;
  /** A vision reader that runs on the GPU needs room of its own. Strata's
   *  encoder runs on the CPU in this gateway, so this is false unless an
   *  engine says otherwise. */
  visionOnGpu?: boolean;
  /** Bytes the launch must keep RESIDENT in RAM (Strata: the expert arena the
   *  pack declares). "Leave room" may not ask for more than what is left after
   *  it, or the engine falls back to streaming every expert from disk — the
   *  opposite of what the switch is for, and minutes of silence at the first
   *  prompt. Absent = the launch declares no resident need. */
  ramNeedBytes?: number;
  /** Which HOST reads the RAM figure — they keep different amounts free. The
   *  general engine follows the launch-budget rule below; the q4-lite host has
   *  its Qwen4 family's own figures (a fifth of the machine / a fixed 2 GiB),
   *  so its switch actually moves the number on a small card too. Absent =
   *  general. */
  host?: 'general' | 'q4-lite';
}

/**
 * The reserve pair for this machine, exactly as the vendor computes it:
 * `headless` is unknown to us and therefore counts as a display card.
 */
export function resourceReserves(input: Pick<ResourceInput, 'vramMb' | 'visionOnGpu'>): { work: number; performance: number } {
  const vramGb = (input.vramMb ?? 0) / 1024;
  const known = vramGb > 0;
  const pictures = input.visionOnGpu === true;
  const floor = !known
    ? DISPLAY_RESERVE_MIB_SMALL
    : vramGb > SMALL_CARD_GB
      ? DISPLAY_RESERVE_MIB_LARGE
      : DISPLAY_RESERVE_MIB_SMALL;
  const safety = Math.max(pictures ? PICTURES_RESERVE_MIB : floor, 0);
  if (!known) return { work: safety, performance: safety };
  const fifth = Math.floor(vramGb * 1024 * 0.2);
  const cap = vramGb <= SMALL_CARD_GB ? WORK_FIFTH_CAP_MIB : Number.POSITIVE_INFINITY;
  return { work: Math.max(safety, Math.min(fifth, cap)), performance: safety };
}

/** The plan one launch writes. Both modes always resolve a reserve, so the
 *  answer is never null — `resourceEnv` takes null only because a caller may
 *  have no plan at all (an engine that does not map the switch). */
export function resourcePlan(input: ResourceInput): ResourcePlan {
  const reserves = resourceReserves(input);
  const host = input.host ?? 'general';
  if (host === 'q4-lite') {
    const keep = input.headroom
      ? Math.max(Q4_RAM_KEEP_PERFORMANCE_GIB, Math.round((input.ramBytes / 1_073_741_824) * Q4_RAM_KEEP_WORK_FRACTION))
      : Q4_RAM_KEEP_PERFORMANCE_GIB;
    return { mode: input.headroom ? 'work' : 'performance', reserveMib: input.headroom ? reserves.work : reserves.performance, host, ramKeepGib: keep };
  }
  if (input.headroom) {
    const keep = ramKeepForNeed(
      ramKeepGib(input.ramBytes),
      ramBudgetBytes(input.ramBytes, input.ramAvailableBytes),
      input.ramNeedBytes,
    );
    // A launch whose resident set leaves no room for the OS gets no figure at
    // all: asking the engine to keep 8 GiB free when it needs everything back
    // only guarantees the arena misses (`expert arena needs 41.02 GiB ... 12.61
    // GiB short`), and the engine's own default is no worse.
    return { mode: 'work', reserveMib: reserves.work, host, ...(keep != null ? { ramKeepGib: keep } : {}) };
  }
  return { mode: 'performance', reserveMib: reserves.performance, host };
}

/**
 * The bytes a launch may spend on its resident set: what is AVAILABLE now when
 * the host reports it, else the machine's total. "Leave room" is measured
 * against this, not against the machine — the vendor's fifth-of-the-PC figure
 * already assumes an idle desktop, and a machine whose RAM is half held by a
 * browser needs no extra figure kept free.
 */
export function ramBudgetBytes(ramBytes: number, ramAvailableBytes?: number): number {
  if (ramAvailableBytes == null || ramAvailableBytes <= 0) return ramBytes;
  return Math.min(ramBytes, ramAvailableBytes);
}

/**
 * The RAM figure a "leave room" launch can actually afford. The vendor's
 * fifth-of-the-PC rule is a fact about the machine, not about what is running
 * on it: on a PC where the engine's own resident set is most of the budget,
 * the figure is exactly what pushes the set over the edge. The launch therefore
 * keeps the smaller of the two, and none when nothing is left to give.
 */
export function ramKeepForNeed(defaultKeep: number, budgetBytes: number, needBytes?: number): number | undefined {
  if (needBytes == null || needBytes <= 0) return defaultKeep;
  const spare = Math.floor((budgetBytes - needBytes) / 1_073_741_824) - RAM_FIT_MARGIN_GIB;
  if (spare < RAM_KEEP_MIN_GIB) return undefined;
  return Math.min(defaultKeep, spare);
}

/** Whether a resident set lands in RAM at all: the budget has to hold it plus
 *  the allocator's own slack. False is the difference between experts served
 *  from RAM and experts streamed off the drive. */
export function ramNeedFits(budgetBytes: number, needBytes: number): boolean {
  return needBytes + RAM_FIT_MARGIN_GIB * 1_073_741_824 <= budgetBytes;
}

/** The engine environment a plan writes into the run config's `env` block —
 *  the general host's channel (`strata.exe` has always read this name). The
 *  q4-lite host declares the same figure as its own `--ram-reserve-mib` flag
 *  (written by `registry.ts`) and never reads the variable. */
export function resourceEnv(plan: ResourcePlan | null): Record<string, string> {
  if (!plan?.ramKeepGib || plan.host === 'q4-lite') return {};
  return { STRATA_RAM_KEEP_GIB: String(plan.ramKeepGib) };
}
