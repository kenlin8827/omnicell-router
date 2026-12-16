import path from 'node:path';
/**
 * The host seam (ADR-0049 §4): the core capabilities this engine needs, handed
 * in by the LOADER (the plugin host in production, a test fixture in tests) —
 * never imported from backend paths. A packaged bundle cannot reach
 * `backend/src/*`, so every core fact the engine reads (paths, settings, GGUF
 * headers, the install archive pump, the egress proxy env) crosses the
 * contract's `EngineHostSdk`, and the engine module stays self-contained.
 *
 * The host is process-wide because the engine's modules are singletons over
 * their disk facts; `setStrataHost` throws on a second DIFFERENT instance —
 * a re-install without a loader reset is a packaging bug, never a silent
 * override. Tests swap it through `resetStrataHost`.
 */
import type { EngineHostSdk as StrataPluginHost } from '../../../backend/src/local/engine-runtime.js';

export type { StrataPluginHost };

let host: StrataPluginHost | null = null;

/** Install the host for this process. Throws on a re-set with a DIFFERENT
 *  instance — a second loader means a packaging bug, never a silent override. */
export function setStrataHost(next: StrataPluginHost): void {
  if (host && host !== next) throw new Error('strata engine host already installed for this process');
  host = next;
}

export function strataHost(): StrataPluginHost {
  if (!host) throw new Error('strata engine loaded without a host — createPlugin(host) was never called');
  return host;
}

/** Test seam: drop the host (test teardown). */
export function resetStrataHost(): void {
  host = null;
}

/** All engine-owned runtime data shares the binary installation's namespace. */
export function strataHomeDir(): string {
  return path.join(strataHost().engineInstallRoot(), 'strata');
}
