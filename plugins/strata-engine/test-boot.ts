/**
 * Test boot for this package's tests (ADR-0048 §4): install the engine through
 * the SAME path the plugin host uses — `createPlugin(host)` — so the registry
 * state, the host seam and the shape state are the ones a load produces, and a
 * test that forgets a seam fails on the first host read.
 *
 * The host here is a partial stand-in over the SANDBOX home (the test sets
 * `OCR_HOME` before importing): GGUF header reads and archive installs need
 * the core modules, so a test that exercises those passes them in — the same
 * contract the plugin host satisfies in production.
 */
import { engineById, registerEngine, unregisterEngine, type EngineDef } from '../../backend/src/local/engines.js';
import { installArchiveToDest } from '../../backend/src/local/install.js';
import { readLocalModelSettings, resolveHfEndpoint, resolveHfToken, resolveModelsDir } from '../../backend/src/local/settings.js';
import { localProxyEnv } from '../../backend/src/local/transport.js';
import { readGgufMeta } from '../../backend/src/local/gguf.js';
import { LOCAL_DEFAULT_CTX } from '../../backend/src/config/defaults.js';
import { pipeChildLines } from '../../backend/src/local/engine-runtime.js';
import { getOcrHomeDir } from '../../backend/src/cli/paths.js';
import { engineInstallRoot } from '../../backend/src/local/engines.js';
import type { EngineHostSdk } from '../../backend/src/local/engine-runtime.js';
import { resetStrataHost, setStrataHost } from './src/host.js';
import { resetStrataEngineRef, setStrataEngineRef } from './src/host-ref.js';
import { createPlugin, type StrataPluginHost } from './index.js';

/** Install one strata engine for the running test process. Call in `beforeAll`
 *  (after `OCR_HOME` is set); the sandbox helpers re-point the home per test
 *  and the engine's disk reads follow it. */
export function installStrataForTests(host?: Partial<EngineHostSdk>): void {
  const sdk: EngineHostSdk = {
    ocrHome: () => getOcrHomeDir(),
    defaultCtx: () => LOCAL_DEFAULT_CTX,
    // The real settings reads: the sandbox `OCR_HOME` (set by ./sandbox-home.js)
    // keeps them off the operator's home, and the settings-route tests re-point
    // the home per file expecting these to follow it.
    readGgufMeta: (path) => readGgufMeta(path),
    readLocalModelSettings: () => readLocalModelSettings(),
    hfCredentials: () => {
      const { url } = resolveHfEndpoint();
      const { token } = resolveHfToken();
      return { endpoint: url, ...(token ? { token } : {}) };
    },
    modelsDir: () => resolveModelsDir().dir,
    proxyEnv: () => localProxyEnv(),
    installedEngines: () => [],
    engineInstallRoot: () => engineInstallRoot(),
    // The real pump: the shapes tests stub `fetch` and land archives through
    // the same download+sha256+unpack path production uses.
    installArchive: async (input) => {
      const landed = await installArchiveToDest({
        url: input.url,
        asset: input.url.split('/').pop() ?? 'archive',
        dest: input.dest,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(input.size ? { size: input.size } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.onEvent
          ? {
              onProgress: (done: number, total: number) => input.onEvent!({ phase: 'progress', done, total }),
            }
          : {}),
      });
      return landed.ok ? ({ ok: true, dir: input.dest } as const) : landed;
    },
    pipeChildLines: (pipe, onLine) => pipeChildLines(pipe, onLine),
    spawnChild: () => {
      throw new Error('test host does not spawn');
    },
    killChild: () => {},
    ...host,
  } as StrataPluginHost;
  unregisterEngine('strata');
  resetStrataHost();
  setStrataHost(sdk);
  const returned = createPlugin(sdk);
  const engine = returned.engine as EngineDef;
  setStrataEngineRef(engine);
  registerEngine({ ...engine, source: 'plugin' });
}

export function uninstallStrataForTests(): void {
  unregisterEngine('strata');
  resetStrataHost();
  resetStrataEngineRef();
}

export { engineById };
