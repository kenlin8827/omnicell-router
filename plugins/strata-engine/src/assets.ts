/**
 * The installation parts a Strata launch needs BESIDE its engine record: the
 * front-end runtime every launch goes through, and the per-geometry shape
 * engines (ADR-0045 §7). They are assets of the INSTALL, not of a model, so the
 * engines page lists, installs and removes them from this declaration — nothing
 * a launch needs can sit on disk invisible.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EngineAsset, EngineAssetResult, EngineDetectSummary, InstallEvent } from '../../../backend/src/local/engine-runtime.js';
import {
  ensureControlBundle,
  ensureShapeComponent,
  readControlState,
  removeShapeComponent,
  shapeAssetId,
  shapeAssetItems,
  shapeComponentOf,
  strataControlPackage,
  STRATA_FRONT_ASSET_ID,
  STRATA_FRONT_ENTRY,
  STRATA_FRONT_LABEL,
} from './strata-shapes.js';
import {
  strataControlRoot,
  strataFrontEndReady,
  strataRuntimeDir,
} from './helpers.js';

/**
 * The front-end runtime as a console row (ADR-0045 §7).
 *
 * Every Strata launch goes THROUGH `serve/server.py`, so this is an installed
 * fact of the machine, not a per-model one. A setup pin can point at the
 * operator's own workspace; that tree is `managed: false` — the gateway neither
 * reinstalls nor deletes what it did not unpack.
 */
export function strataFrontEndAsset(): EngineAsset {
  const root = strataControlRoot();
  const managed = path.resolve(root) === path.resolve(strataRuntimeDir());
  const state = managed ? readControlState(root) : null;
  const offered = strataControlPackage();
  return {
    id: STRATA_FRONT_ASSET_ID,
    kind: 'front-end',
    label: STRATA_FRONT_LABEL,
    name: STRATA_FRONT_ENTRY,
    ...(strataFrontEndReady()
      ? {
        installed: {
          ...(state?.version ? { version: state.version } : {}),
          installDir: root,
          ...(state?.installedAt ? { installedAt: state.installedAt } : {}),
          managed,
        },
      }
      : {}),
    ...(offered
      ? { offered: { version: offered.version, ...(offered.size > 0 ? { bytes: offered.size } : {}) } }
      : {}),
  };
}

/**
 * Install one Strata asset: the front-end runtime, or a shape engine
 * (`shape:strata-hy4`). Always a reinstall of the pinned archive — the console
 * offers the action only when something is missing or a newer build exists.
 */
export async function installStrataAsset(
  assetId: string,
  opts: { signal?: AbortSignal; onEvent?: (event: InstallEvent) => void; detect?: EngineDetectSummary; restart?: boolean } = {},
): Promise<EngineAssetResult> {
  if (assetId === STRATA_FRONT_ASSET_ID) {
    // A ready PINNED workspace is what launches use; unpacking our own tree
    // beside it would download 60+ MB nobody reads.
    if (strataFrontEndReady() && path.resolve(strataControlRoot()) !== path.resolve(strataRuntimeDir())) {
      return { ok: true, fetched: false };
    }
    const result = await ensureControlBundle({
      dest: strataRuntimeDir(),
      force: true,
      ...(opts.restart ? { restart: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    });
    return result.ok ? { ok: true, fetched: result.fetched } : result;
  }
  const component = shapeComponentOf(assetId);
  if (!component) return { ok: false, code: 'unknown-asset', error: `unknown asset '${assetId}'` };
  if (!shapeAssetItems().some((item) => item.id === shapeAssetId(component))) {
    return { ok: false, code: 'unknown-asset', error: `this Strata table offers no '${component}' component` };
  }
  const result = await ensureShapeComponent({
    component,
    force: true,
    ...(opts.restart ? { restart: true } : {}),
    ...(opts.detect ? { detect: opts.detect } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  });
  return result.ok ? { ok: true, fetched: result.fetched } : { ok: false, code: result.code, error: result.error };
}

/** Delete one Strata asset. A pinned workspace is refused: it is not ours. */
export function removeStrataAsset(assetId: string): EngineAssetResult {
  if (assetId === STRATA_FRONT_ASSET_ID) {
    const root = strataControlRoot();
    if (path.resolve(root) !== path.resolve(strataRuntimeDir())) {
      return {
        ok: false,
        code: 'pinned-workspace',
        error: `the Strata front-end path is pinned by the engine setup (${root}); clear the pin to let the gateway manage it`,
      };
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, code: 'delete-failed', error: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, fetched: false };
  }
  const component = shapeComponentOf(assetId);
  if (!component) return { ok: false, code: 'unknown-asset', error: `unknown asset '${assetId}'` };
  const removed = removeShapeComponent(component);
  return removed.ok ? { ok: true, fetched: false } : removed;
}
