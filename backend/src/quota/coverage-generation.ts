/**
 * Coverage-generation signal (ADR-0009 §5): the EFFECTIVE quota plan is
 * derived from two mutable universes that keep changing long after boot — the
 * set of LOADED model-service plugins (each may declare `quotaCheck`) and the
 * provider-defs map that resolves a provider id to a wire. Both commit at
 * their own atomic swap points.
 *
 * A plan computed once at construction therefore keeps probing the universe it
 * was born into: a plugin installed, reloaded, or enabled inside the running
 * process never gains coverage, and the console renders its provider as
 * uncovered — no quota row at all, right beside a healthy connection (the
 * production case was a boot-time engine-refused plugin whose contract-matching
 * replacement landed in-process seconds later).
 *
 * So the plan is rebuilt LAZILY, the first time it is read after one of those
 * commit points bumped this counter. Same direction as `claimPluginWires`: the
 * producers PUSH, consumers ASK. Deliberately a leaf module with no imports, so
 * the plugin host and the pool builder can bump it without pulling the quota
 * engine (or anything it imports) into their own load graph.
 */

let generation = 0;

/** Record that quota coverage inputs changed (plugin registry or provider defs). */
export function noteQuotaCoverageInputsChanged(): void {
  generation += 1;
}

/** Monotonic stamp a cached plan compares itself against. */
export function quotaCoverageGeneration(): number {
  return generation;
}
