import path from 'node:path';
import type { EngineRuntime } from '../engine-runtime.js';
import { basaltAssets, installBasaltAsset, removeBasaltAsset } from './assets.js';
import { basaltConfigPath, serializeBasaltConfig, buildBasaltConfig, writeBasaltConfig } from './config.js';
import {
  BASALT_DEFAULT_CTX,
  BASALT_MAX_CTX,
  asBasaltProfile,
  basaltCudaRuntimeDir,
  basaltModelName,
  basaltPython,
  isBasaltPack,
  isFile,
} from './helpers.js';
import { BASALT_CATALOG } from './catalog.js';
import { basaltLiveCatalog } from './catalog-live.js';
import { BASALT_PROFILE } from './profile.js';

/**
 * Basalt is an engine-owned placement: the pack already carries its experts
 * and draft layers, so the gateway never plans `-ngl` layers. The process the
 * gateway spawns is the vendor's Python front-end, which then launches
 * `bin/basalt`; `serve/server.py` is the endpoint every request reaches.
 */
export const BASALT_RUNTIME: EngineRuntime = {
  placement: 'engine',
  accepts: {
    ngl: false,
    threads: false,
    flashAttn: false,
    kv: false,
    reasoning: false,
    spec: false,
    vision: false,
    resources: false,
  },
  serves: ({ modelPath }) => {
    if (!isBasaltPack(modelPath)) {
      return {
        serves: false,
        family: false,
        reason: 'Basalt loads .basalt packs; this file is not one',
      };
    }
    if (!basaltCudaRuntimeDir()) {
      return {
        serves: false,
        family: true,
        code: 'cuda-runtime-required',
        reason: 'the release archive ships no CUDA libraries and no CUDA 13 runtime is on the library path — install the CUDA 13 toolkit, or pin its bin directory with OCR_BASALT_CUDA',
      };
    }
    if (!basaltPython()) {
      return {
        serves: false,
        family: true,
        code: 'front-end-required',
        part: { asset: 'python', name: '.venv' },
        reason: 'Basalt runs through its Python front-end, and the .venv is not installed',
      };
    }
    return { serves: true, family: true };
  },
  resolveCtx: ({ requested }) => {
    if (Number.isFinite(requested) && requested >= 256) {
      return Math.min(BASALT_MAX_CTX, Math.floor(requested));
    }
    return BASALT_DEFAULT_CTX;
  },
  spawnPlan: async (facts) => {
    const installDir = path.dirname(path.dirname(facts.binary));
    const serverPy = path.join(installDir, 'serve', 'server.py');
    if (!isFile(serverPy)) {
      return { error: `Basalt's serve/server.py is missing from ${installDir}; reinstall the engine` };
    }
    const python = basaltPython();
    if (!python) {
      return { error: 'Basalt needs its Python front-end; install the .venv from the Basalt engine card' };
    }
    const profile = asBasaltProfile(facts.profile);
    const servedName = facts.servedName?.trim() || basaltModelName(facts.modelPath);
    const configInput = {
      modelPath: facts.modelPath,
      servedName,
      ctx: facts.ctx,
      profile,
      host: facts.host,
      port: facts.port,
    };
    let derived: Array<{ path: string; content: string }> | undefined;
    if (facts.preview) {
      derived = [{ path: basaltConfigPath(servedName, facts.ctx), content: serializeBasaltConfig(buildBasaltConfig(configInput)) }];
    } else {
      const written = writeBasaltConfig(configInput);
      if (!written.ok) return { error: written.error };
    }
    const configPath = basaltConfigPath(servedName, facts.ctx);
    // The archive carries no CUDA libraries (the vendor's platforms doc: "on
    // the library path (PATH on Windows)"), so a runtime found outside PATH is
    // prepended here — a toolkit install the operator never put on PATH must
    // still launch. When it IS on PATH this is a harmless duplicate entry.
    const cudaDir = basaltCudaRuntimeDir();
    return [
      {
        key: facts.runId,
        cmd: python,
        args: [serverPy, '--config', configPath, '--engine-bin', facts.binary, ...facts.options.extraArgs],
        cwd: installDir,
        aux: false,
        name: 'engine',
        port: facts.port,
        env: {
          PYTHONUNBUFFERED: '1',
          PYTHONUTF8: '1',
          VIRTUAL_ENV: path.dirname(path.dirname(python)),
          ...(cudaDir ? { PATH: `${cudaDir}${path.delimiter}${process.env.Path ?? process.env.PATH ?? ''}` } : {}),
        },
        ...(derived ? { derived } : {}),
      },
    ];
  },
  profile: BASALT_PROFILE,
  // The committed table stays the synchronous answer (layout ownership, and the
  // market's offline fallback); the vendor's own Hub owner is the live table, so
  // a pack uploaded tomorrow is reachable without a gateway release.
  catalog: () => BASALT_CATALOG,
  catalogLive: () => basaltLiveCatalog(),
  assets: basaltAssets,
  installAsset: installBasaltAsset,
  removeAsset: removeBasaltAsset,
  // `/health` answers 200 as soon as the HTTP server is up, even while the
  // model is still loading behind it (`loaded:false`, `loading:true`). Launch
  // readiness is the moment the page can serve a request, so `loading` keeps
  // the run `starting` until the pack is actually resident.
  ready: (health) => {
    if (health == null || typeof health !== 'object') return true;
    return (health as { loading?: unknown }).loading !== true;
  },
};
