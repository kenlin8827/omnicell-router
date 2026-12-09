/**
 * This engine's own EngineDef, as the loader handed it to `createPlugin` —
 * read through a setter instead of the registry the engine registers into
 * (ADR-0048 §4: an engine module never imports the registry). The shape
 * installer asks it for `targets()` / `recommendTarget()` to pick a build
 * target when no general install exists yet.
 */
import type { EngineDef } from '../../../backend/src/local/engines.js';

let engine: EngineDef | null = null;

/** Install the def; called by `createPlugin`. */
export function setStrataEngineRef(def: EngineDef): void {
  engine = def;
}

/** Test seam / defensive clear. */
export function resetStrataEngineRef(): void {
  engine = null;
}

export function engineRef(): EngineDef | null {
  return engine;
}

export type { EngineDef };
