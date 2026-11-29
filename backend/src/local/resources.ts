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

export type ResourceMode = 'work' | 'performance';

export interface ResourcePlan {
  mode: ResourceMode;
  /** `--vram-reserve-mib` — VRAM left free for the desktop and the driver. */
  reserveMib: number;
  /** `STRATA_RAM_KEEP_GIB` — RAM kept free for the operator's other work. */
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
  /** A vision reader that runs on the GPU needs room of its own. Strata's
   *  encoder runs on the CPU in this gateway, so this is false unless an
   *  engine says otherwise. */
  visionOnGpu?: boolean;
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
  if (input.headroom) {
    return { mode: 'work', reserveMib: reserves.work, ramKeepGib: ramKeepGib(input.ramBytes) };
  }
  return { mode: 'performance', reserveMib: reserves.performance };
}

/** The engine environment a plan writes into the run config's `env` block. */
export function resourceEnv(plan: ResourcePlan | null): Record<string, string> {
  if (!plan?.ramKeepGib) return {};
  return { STRATA_RAM_KEEP_GIB: String(plan.ramKeepGib) };
}
