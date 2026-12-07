/**
 * The console's ONE spelling of a live local run, for every model picker and
 * registry row that can name a `local/<name>` registration (ADR-0044 §7).
 *
 * A local model keeps its gateway registration while it is STOPPED — a call
 * then answers `local_run_inactive` (503), not "unknown model" — so the
 * catalog can never say whether a row is servable. Only the run list can, and
 * that answer is a STATE with one vocabulary: `ready` → "Running",
 * `starting` → "Starting". Declaring the words and their colors here means a
 * page cannot invent a third spelling, and a change lands everywhere at once.
 */
import type { LocalRun } from './api';

/** The two run states worth marking. Stopping/stopped/failed are NOT badged:
 *  a failed launch already has its own error surface, and a stopped model is
 *  a row's DEFAULT state — a chip on every stopped row would be noise. */
export type LiveLocalRunState = 'ready' | 'starting';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** Badge fields for a picker row — spread into a `ComboboxOption` (or read
 *  directly by a hand-rolled listbox). An absent state spreads to nothing. */
export function localRunBadge(
  state: LiveLocalRunState | undefined,
  t: T
): { badge?: string; badgeColor?: string } {
  if (!state) return {};
  return state === 'starting'
    ? { badge: t('localModels.runStatusStarting'), badgeColor: 'var(--accent-amber)' }
    : { badge: t('localModels.runReady'), badgeColor: 'var(--accent-emerald)' };
}

/**
 * `run.modelId` (the installed-model registry id) → its live state.
 *
 * Keyed by the INSTALLED id, not the gateway id: that is what a run records,
 * and a picker that lists gateway ids maps through `localModelGatewayId`
 * (`local/<name>`) at its own read site, where the installed row is at hand.
 * The run list is newest-first, so the first live row for a model wins.
 */
export function liveLocalRunStates(
  runs: readonly Pick<LocalRun, 'modelId' | 'status'>[]
): Map<string, LiveLocalRunState> {
  const live = new Map<string, LiveLocalRunState>();
  for (const run of runs) {
    if (run.status !== 'ready' && run.status !== 'starting') continue;
    if (!live.has(run.modelId)) live.set(run.modelId, run.status);
  }
  return live;
}
