/**
 * Shape-fit projection (ADR-0045): the card side is the vendor fit model's
 * VRAM occupancy and the host side is its resident RAM need, for the four
 * dedicated shape-pack families.
 *
 * The vendor fit tables are not part of this checkout (the runtime never
 * reads the vendor tree). `strataShapeFit()` therefore answers `null` — no
 * estimate — instead of inventing figures: the callers treat `null` as
 * "no shape fit for this row", leaving the pack declaration / `ramGb` plan
 * untouched. When the vendor tables are embedded here, return the projected
 * `{ vramBytes, ramBytes }` for the matching family/model.
 */
import type { StrataProfile } from './types.js';

export interface StrataShapeFitInput {
  familyId: string;
  modelId: string;
  ctx: number;
  /** Detected VRAM in MiB; absent when the card is not known. */
  vramMb?: number;
  /** Total host RAM in bytes. */
  ramBytes: number;
  profile?: StrataProfile | Record<string, unknown>;
  mtp?: boolean;
  vision?: boolean;
}

export interface StrataShapeFit {
  /** Projected card-side occupancy in bytes. */
  vramBytes: number;
  /** Projected host-side resident need in bytes (0 = nothing on the host). */
  ramBytes: number;
}

export function strataShapeFit(_input: StrataShapeFitInput): StrataShapeFit | null {
  return null;
}
