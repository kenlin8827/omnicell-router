/**
 * The Strata engine plugin — `local-engine` part (ADR-0048 §2, package form).
 *
 * `createPlugin(host)` is called ONCE by the plugin host; the host instance is
 * installed process-wide (the engine's modules are singletons over their disk
 * facts) and this engine's own def is handed to the shape installer through
 * the ref seam, so no module imports the registry it registers into.
 */
import type { EngineDef } from '../../backend/src/local/engines.js';
import type { StrataPluginHost } from './src/host.js';
import { setStrataHost } from './src/host.js';
import { setStrataEngineRef } from './src/host-ref.js';
import { STRATA_DEF } from './src/engine-def.js';

export type { StrataPluginHost };

export function createPlugin(host: StrataPluginHost): { engine: EngineDef } {
  setStrataHost(host);
  setStrataEngineRef(STRATA_DEF);
  return { engine: STRATA_DEF };
}
