/**
 * Hub compat is per ENGINE, not a union. The marketplace's filter names one
 * loaded engine and keeps only the repos THAT engine's own declarations prove,
 * so the probe must attribute every tier to the engine that proved it instead
 * of collapsing them into one badge.
 */
import '../helpers/sandbox-home.js';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  engineById,
  engineDeclaresHubCompat,
  engineRuntimeInfo,
  engineServedArches,
  registerEngine,
  unregisterEngine,
  type EngineDef,
} from '../../src/local/engines.js';
import { fetchHfEngineCompat, resetHfCache, type HfFileEntry } from '../../src/local/hf.js';
import { writeLocalModelSettings } from '../../src/local/settings.js';
import { buildGguf } from '../helpers/gguf-builder.js';

const NATIVE_ID = 'compat-native-stub';
const INPLACE_ID = 'compat-inplace-stub';

/** An engine shaped from ONLY what this probe reads. */
function engineDef(id: string, runtime: EngineDef['runtime']): EngineDef {
  return {
    id,
    name: id,
    repo: `example/${id}`,
    description: 'compat probe test double',
    binaryNames: [],
    targets: () => [],
    matchAssets: () => null,
    resolveRelease: async () => ({ tag: 'v0', assets: [] }),
    runtime,
  };
}

function stubEngine(id: string, runtime: EngineDef['runtime']): EngineDef {
  const engine = engineDef(id, runtime);
  registerEngine(engine);
  return engine;
}


stubEngine(NATIVE_ID, {
  placement: 'engine',
  accepts: { ngl: false, kv: false, spec: false, vision: false },
  serves: () => ({ serves: true, family: true }),
  spawnPlan: async () => ({ error: 'test double never launches' }),
  catalog: () => ({
    version: 'v0',
    families: [{
      id: 'native-family',
      title: 'Native Family',
      by: 'example',
      about: 'test double',
      layout: { kind: 'shape-pack', roles: ['pack'], component: 'shape-test' },
      models: [{
        id: 'pack',
        about: 'test double',
        repo: 'example/native',
        files: [{ path: 'weights.strata', size: 1, sha256: '0'.repeat(64) }],
        downloadBytes: 1,
      }],
    }],
  }),
});

stubEngine(INPLACE_ID, {
  placement: 'gateway',
  accepts: { ngl: true, kv: false, spec: false, vision: false },
  serves: () => ({ serves: true, family: true }),
  spawnPlan: async () => ({ error: 'test double never launches' }),
  catalog: () => ({
    version: 'v0',
    families: [{
      id: 'inplace-family',
      title: 'Inplace Family',
      by: 'example',
      about: 'test double',
      layout: { kind: 'gguf-inplace' },
      models: [{
        id: 'q4',
        about: 'test double',
        repo: 'example/inplace',
        files: [{ path: 'model.gguf', size: 1, sha256: '0'.repeat(64) }],
        downloadBytes: 1,
      }],
    }],
  }),
});

const file = (path: string): HfFileEntry => ({ path, size: 1 });

afterAll(() => {
  unregisterEngine(NATIVE_ID);
  unregisterEngine(INPLACE_ID);
});

describe('fetchHfEngineCompat — per-engine attribution', () => {
  test('a native pack belongs to its engine; an inplace pin to its own', async () => {
    const compat = await fetchHfEngineCompat('example/both', [file('weights.strata'), file('model.gguf')]);
    expect(compat).not.toBeNull();
    expect(compat!.engines[NATIVE_ID]).toBe('native');
    expect(compat!.engines[INPLACE_ID]).toBe('inplace');
    expect(compat!.tier).toBe('native');
  });

  test('a native-only tree leaves the other engine absent, never guessed', async () => {
    const compat = await fetchHfEngineCompat('example/native-only', [file('weights.strata')]);
    expect(compat).toEqual({ tier: 'native', engines: { [NATIVE_ID]: 'native' } });
  });

  test('an inplace repo proves nothing for the pack engine', async () => {
    const compat = await fetchHfEngineCompat('example/inplace-only', [file('model.gguf')]);
    expect(compat).toEqual({ tier: 'inplace', engines: { [INPLACE_ID]: 'inplace' } });
  });
});

describe('fetchHfEngineCompat — the per-engine console switch', () => {
  test('a disabled engine contributes no tier and no filter entry', async () => {
    writeLocalModelSettings({ engines: { [NATIVE_ID]: { enabled: false } } });
    try {
      const compat = await fetchHfEngineCompat('example/both', [file('weights.strata'), file('model.gguf')]);
      expect(compat).not.toBeNull();
      expect(compat!.engines[NATIVE_ID]).toBeUndefined();
      expect(compat!.engines[INPLACE_ID]).toBe('inplace');
      expect(compat!.tier).toBe('inplace');
    } finally {
      writeLocalModelSettings({});
    }
  });
});

describe('engine registry — hub compat declaration', () => {
  test('an engine that declares what it serves is a filter entry', () => {
    expect(engineRuntimeInfo(engineById(NATIVE_ID)!)?.hubCompat).toBe(true);
  });

  test('catalog-declared arches count even without a runtime arch list', () => {
    const def = engineDef('compat-arch-catalog-stub', {
      placement: 'gateway',
      accepts: { ngl: false, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      catalog: () => ({
        families: [{
          id: 'arch-family',
          title: 'Arch Family',
          by: 'example',
          about: 'test double',
          architectures: ['qwen3'],
          layout: { kind: 'gguf-inplace' },
          models: [],
        }],
      }),
    });
    expect(engineDeclaresHubCompat(def)).toBe(true);
    expect(engineServedArches(def)).toEqual(['qwen3']);
  });

  test('llama.cpp declares no compat vocabulary, so it is not a filter entry', () => {
    expect(engineRuntimeInfo(engineById('llamacpp')!)?.hubCompat).toBeUndefined();
  });
});

describe('fetchHfEngineCompat — header evidence outranks a config hint', () => {
  test('a served GGUF header is verified even when config.json maps to no arch', async () => {
    const id = 'compat-header-wins-stub';
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      familyArches: ['qwen3moe'],
      // Config says "no" (the model_type maps outside the served set); the
      // header of shard 1 is the file's own identity and must override it.
      archForModelType: () => undefined,
    }));
    const realFetch = globalThis.fetch;
    let configReads = 0;
    let headerReads = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/config.json')) {
        configReads += 1;
        return new Response(JSON.stringify({ model_type: 'qwen3_moe' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      headerReads += 1;
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
      ])), { status: 206 });
    }) as typeof fetch;
    try {
      resetHfCache();
      const compat = await fetchHfEngineCompat('example/header-wins', [file('config.json'), file('model.gguf')]);
      expect(configReads).toBe(1);
      expect(headerReads).toBe(1);
      expect(compat!.engines[id]).toBe('verified');
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });
});

describe('fetchHfEngineCompat — evidence reads stay bounded', () => {
  test('a tree without config.json never asks the Hub for one', async () => {
    const id = 'compat-no-config-stub';
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      familyArches: ['qwen3moe'],
      archForModelType: () => 'qwen3moe',
    }));
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
      ])), { status: 206 });
    }) as typeof fetch;
    try {
      resetHfCache();
      const compat = await fetchHfEngineCompat('example/no-config', [file('model.gguf')]);
      expect(urls.some((url) => url.includes('/config.json'))).toBe(false);
      expect(compat!.engines[id]).toBe('verified');
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });

  test('the shared budget cuts a stalled header probe instead of holding the expand', async () => {
    const id = 'compat-budget-stub';
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      familyArches: ['qwen3moe'],
    }));
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
    try {
      resetHfCache();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50);
      const started = Date.now();
      const compat = await fetchHfEngineCompat('example/budget', [file('model.gguf')], controller.signal);
      clearTimeout(timer);
      // Tree-local evidence still answers; the cut header probe proves nothing.
      expect(compat?.engines[id]).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });
});

describe('catalog-declared architectures', () => {
  test('a GGUF header matching a declared arch is verified, and an undeclared one is not', async () => {
    const id = 'compat-arch-catalog-stub';
    // The catalog's own `architectures` list is the ONLY vocabulary the header
    // probe consults (`engineServedArches` reads `familyArches` plus every
    // family's `architectures`), so this block drives the probe through a
    // catalog instead of a runtime list. The catalog is built inline: a unit
    // test never imports a `plugins/` tree, because that tree is gitignored and a
    // dependency on one turned this file red on a clean checkout.
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      catalog: () => ({
        families: [{
          id: 'arch-family',
          title: 'Arch Family',
          by: 'example',
          about: 'test double',
          architectures: ['qwen35moe'],
          layout: { kind: 'gguf-pack' },
          models: [],
        }],
      }),
    }));
    const realFetch = globalThis.fetch;
    let arch = 'qwen35moe';
    globalThis.fetch = (async () => new Response(new Uint8Array(buildGguf([
      { key: 'general.architecture', type: 'string', value: arch },
    ])), { status: 206 })) as typeof fetch;
    try {
      resetHfCache();
      const declared = await fetchHfEngineCompat('example/arch-declared', [file('model.gguf')]);
      expect(declared!.engines[id]).toBe('verified');
      // A header the catalog does NOT declare is `unsupported`, never a guess:
      // the same probe, one architecture over.
      resetHfCache();
      arch = 'qwen3moe';
      const undeclared = await fetchHfEngineCompat('example/arch-undeclared', [file('model.gguf')]);
      expect(undeclared!.engines[id]).toBe('unsupported');
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });
});

describe('enginePackSuffixesFor — only the declared pack is native evidence', () => {
  test('sidecar and tokenizer members do not claim every GGUF/JSON repo', async () => {
    const id = 'compat-shape-gguf-stub';
    registerEngine(engineDef(id, {
      placement: 'engine',
      accepts: { ngl: false, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      catalog: () => ({
        families: [{
          id: 'mixed-family',
          title: 'Mixed Family',
          by: 'example',
          about: 'test double',
          layout: { kind: 'shape-pack', roles: ['pack'], component: 'shape-test' },
          models: [{
            id: 'pack',
            about: 'test double',
            repo: 'example/mixed',
            files: [
              { path: 'pack.strata', size: 1, sha256: '0'.repeat(64), role: 'pack' },
              { path: 'base.gguf', size: 1, sha256: '0'.repeat(64), role: 'ple' },
              { path: 'tokenizer/tokenizer.json', size: 1, sha256: '0'.repeat(64), role: 'tokenizer' },
            ],
            downloadBytes: 1,
          }],
        }],
      }),
    }));
    try {
      resetHfCache();
      // Only the `.strata` pack is native evidence: a `.gguf` input and the
      // tokenizer recipe are not, and before the fix they marked every GGUF
      // repo (and every JSON-bearing repo) native.
      const compat = await fetchHfEngineCompat('example/mixed-gguf', [
        file('other.gguf'),
        file('config.json'),
      ]);
      expect(compat?.engines[id]).toBeUndefined();
    } finally {
      unregisterEngine(id);
      resetHfCache();
    }
  });
});

describe('fetchHfEngineCompat — arch probe windows', () => {
  test('a window the mirror cut short is retried larger instead of answering unknown', async () => {
    const id = 'compat-probe-window-stub';
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      familyArches: ['qwen35moe'],
    }));
    const realFetch = globalThis.fetch;
    const ranges: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      ranges.push(new Headers(init?.headers).get('range') ?? '');
      // First window: magic + version + tensor count only, so the metadata walk
      // reports `truncated`; second: the real header.
      if (ranges.length === 1) {
        const cut = new Uint8Array(16);
        cut.set([0x47, 0x47, 0x55, 0x46], 0); // "GGUF"
        new DataView(cut.buffer).setUint32(4, 3, true);
        return new Response(cut, { status: 206 });
      }
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.architecture', type: 'string', value: 'qwen35moe' },
      ])), { status: 206 });
    }) as typeof fetch;
    try {
      resetHfCache();
      const compat = await fetchHfEngineCompat('example/probe-window', [file('model.gguf')]);
      expect(ranges).toEqual(['bytes=0-262143', 'bytes=0-2097151']);
      expect(compat!.engines[id]).toBe('verified');
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });
});

describe('fetchHfEngineCompat — checkpoint repos', () => {
  test('a config-only repo answers from model_type without any GGUF file', async () => {
    const id = 'compat-checkpoint-stub';
    registerEngine(engineDef(id, {
      placement: 'gateway',
      accepts: { ngl: true, kv: false, spec: false, vision: false },
      serves: () => ({ serves: true, family: true }),
      spawnPlan: async () => ({ error: 'test double never launches' }),
      familyArches: ['qwen4exp'],
      archForModelType: (modelType) => (modelType === 'qwen4_moe' ? 'qwen4exp' : undefined),
    }));
    const realFetch = globalThis.fetch;
    let modelType = 'qwen4_moe';
    globalThis.fetch = (async () => new Response(JSON.stringify({ model_type: modelType }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    try {
      resetHfCache();
      const possible = await fetchHfEngineCompat('example/checkpoint', [
        file('config.json'),
        file('model.safetensors'),
      ]);
      expect(possible?.engines[id]).toBe('possible');
      resetHfCache();
      modelType = 'llama';
      const unsupported = await fetchHfEngineCompat('example/checkpoint', [
        file('config.json'),
        file('model.safetensors'),
      ]);
      expect(unsupported?.engines[id]).toBe('unsupported');
    } finally {
      globalThis.fetch = realFetch;
      unregisterEngine(id);
      resetHfCache();
    }
  });
});
