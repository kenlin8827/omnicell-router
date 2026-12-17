import type { LocalEngineCatalogRow } from './api';

/**
 * Whether the catalog row has something this host can launch: an install
 * record, or a declared launch row (a per-geometry shape component).
 *
 * A scan verdict (`serves`) is capability only — an engine can serve a file in
 * principle while no build is installed here, so the run picker and the model
 * badges both ask THIS for the launch fact.
 */
export function engineLaunchableHere(
  engine: Pick<LocalEngineCatalogRow, 'runtime' | 'installs' | 'launchTargets'> | undefined,
): boolean {
  if (!engine?.runtime) return false;
  return engine.installs.length > 0 || engine.launchTargets.length > 0;
}
