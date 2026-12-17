/**
 * Strata's public surface.
 *
 * The module is split by responsibility — `helpers` (disk + catalog facts),
 * `registry` (the adapter table), `adapters/*` (one load mechanism each),
 * `config` (the generated run config), `profile` (the run form + declared
 * summary), `assets` (installation parts) — but every caller keeps importing
 * `strata.js`, which re-exports this file. The engine id, the public names and
 * the module cycle (`strata` → `strata-shapes` → `engines` → `strata`) are
 * unchanged (ADR-0045).
 */
export type {
  StrataKv,
  StrataLayout,
  StrataLayoutAdapter,
  StrataLayoutContext,
  StrataLayoutKind,
  StrataLayoutResult,
  StrataProfile,
  StrataProfileResult,
} from './types.js';

export {
    asProfile,
  catalogFamilyFor,
  normalizeStrataProfile,
  projectorChoicesForModel,
  shapeTokenizerDir,
  strataCatalog,
  strataControlRoot,
  strataDataDir,
  strataDraftLayerPresent,
  isDir,
  packFolderName,
  strataFrontEndReady,
  strataPackTarget,
  strataPython,
  strataRuntimeDir,
  setStrataCatalogForTests,
} from './helpers.js';

export {
  adapterFor,
  layoutKindFor,
  resolveStrataLayout,
  strataEngineArgs,
  STRATA_ADAPTERS,
} from './registry.js';

export { buildStrataConfig, strataConfigDir, strataConfigPath, writeStrataConfig } from './config.js';

export { resourcePlan } from './resources.js';

export { strataShapeFit } from './fit.js';
export type { StrataShapeFit, StrataShapeFitInput } from './fit.js';

export { acceptsFor, fieldsFor, STRATA_PROFILE, STRATA_SETUP } from './profile.js';

export { installStrataAsset, removeStrataAsset, strataFrontEndAsset } from './assets.js';

export { STRATA_RUNTIME } from './runtime.js';
