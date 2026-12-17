/**
 * Reading one engine's launch profile off a model record.
 *
 * ADR-0045 stores profiles per engine in `model.profiles[engineId]`. The
 * pre-package single-engine field was re-keyed by the gateway's boot
 * migration, so the console reads exactly one shape.
 *
 * `launchDefaults` is a SEPARATE host-owned store (last successful Start /
 * tune winner). Pages that seed the run form read it through
 * `launchDefaultsOf` — never through the profile helpers.
 */
import type { LocalInstalledModel, LocalLaunchDefaults } from './api';

/** One engine's stored profile. */
export function engineProfileOf(
  model: LocalInstalledModel,
  engineId: string
): Record<string, unknown> | null {
  const stored = model.profiles?.[engineId];
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return stored as Record<string, unknown>;
  }
  return null;
}

/** True when the record carries a non-empty profile for that engine. */
export function hasEngineProfile(model: LocalInstalledModel, engineId: string): boolean {
  const profile = engineProfileOf(model, engineId);
  return !!profile && Object.keys(profile).length > 0;
}

/** Host-side last-successful-launch form for one engine, when present. */
export function launchDefaultsOf(
  model: LocalInstalledModel,
  engineId: string
): LocalLaunchDefaults | null {
  const stored = model.launchDefaults?.[engineId];
  if (!stored || typeof stored !== 'object') return null;
  return stored;
}
