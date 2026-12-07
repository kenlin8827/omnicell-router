/**
 * Basalt's launch contract (ADR-0048).
 *
 * The vendor front-end is `serve/server.py`; the `.basalt` pack is the only
 * weights input, and the run config is generated under the gateway home. No
 * GPU is needed to pin the data: config shape, argv, readiness, and the
 * front-end refusal are all disk facts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import {
  BASALT_RUNTIME,
  basaltConfigPath,
  basaltFamilyFor,
  basaltPython,
  basaltVenvDir,
  basaltVenvPython,
  buildBasaltConfig,
  normalizeBasaltProfile,
} from '../../src/local/basalt/index.js';
import { engineSupportFor } from '../../src/local/engines.js';
import { importLocalModels, modelsRoot } from '../../src/local/model-store.js';

let home = '';
const previousHome = process.env.OCR_HOME;
const previousCudaPin = process.env.OCR_BASALT_CUDA;
const previousCudaPinAlt = process.env.BASALT_CUDA;
const roots: string[] = [];
let cudaDir = '';

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'basalt-home-'));
  process.env.OCR_HOME = home;
  // Pin a CUDA 13 runtime for the suite: the probe scans the real machine's
  // PATH and toolkit roots, which differ per host, so the serving tests would
  // otherwise be machine-dependent. The pinned dir only needs the probe file.
  // It is cleaned up in afterAll — afterEach would rm it after the first test.
  cudaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'basalt-cuda-'));
  fs.writeFileSync(
    path.join(cudaDir, process.platform === 'win32' ? 'cudart64_13.dll' : 'libcudart.so.13'),
    '',
  );
  process.env.OCR_BASALT_CUDA = cudaDir;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = previousHome;
  if (previousCudaPin === undefined) delete process.env.OCR_BASALT_CUDA;
  else process.env.OCR_BASALT_CUDA = previousCudaPin;
  if (previousCudaPinAlt === undefined) delete process.env.BASALT_CUDA;
  else process.env.BASALT_CUDA = previousCudaPinAlt;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cudaDir, { recursive: true, force: true });
});

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** A pack file with the real magic; the probe reads eight bytes only. */
function writePack(dir: string, name = 'Test-Model-NVFP4.basalt'): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, 'BASALTMF' + 'x'.repeat(64));
  return filePath;
}

/** Install dir + venv interpreter, without a real Python. */
function makeEngineInstall(): { installDir: string; binary: string; server: string } {
  const installDir = path.join(tempDir('basalt-install-'), 'basalt');
  const binary = path.join(installDir, 'bin', process.platform === 'win32' ? 'basalt.exe' : 'basalt');
  const server = path.join(installDir, 'serve', 'server.py');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.mkdirSync(path.dirname(server), { recursive: true });
  fs.writeFileSync(binary, '');
  fs.writeFileSync(server, '# front-end');
  const python = basaltVenvPython(basaltVenvDir());
  if (!python) {
    const candidate = process.platform === 'win32'
      ? path.join(basaltVenvDir(), 'Scripts', 'python.exe')
      : path.join(basaltVenvDir(), 'bin', 'python3');
    fs.mkdirSync(path.dirname(candidate), { recursive: true });
    fs.writeFileSync(candidate, '');
  }
  return { installDir, binary, server };
}

describe('basalt profile', () => {
  test('an empty profile is valid; unknown values are refused, not passed to the engine', () => {
    const empty = normalizeBasaltProfile(undefined);
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.profile).toEqual({});

    const full = normalizeBasaltProfile({ gpu: '0,1', gpuMode: 'split', kv: 'fp8', maxRunning: 4, vision: 'dynamic', extra: 'x' });
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.profile).toEqual({ gpu: '0,1', gpuMode: 'split', kv: 'fp8', maxRunning: 4, vision: 'dynamic' });

    for (const bad of [{ gpu: 'a' }, { gpuMode: 'both' }, { kv: 'q2' }, { maxRunning: 65 }, { vision: 'gpu' }]) {
      const result = normalizeBasaltProfile(bad);
      expect(result.ok).toBe(false);
    }
  });
});

describe('basalt config', () => {
  test('writes the v2 shape the front-end reads', () => {
    const config = buildBasaltConfig({
      modelPath: 'C:\\models\\Qwen.basalt',
      servedName: 'qwen-test',
      ctx: 131072,
      profile: { kv: 'int8', maxRunning: 4, gpu: '0,1', gpuMode: 'peer', vision: 'off' },
      host: '127.0.0.1',
      port: 8099,
    });
    expect(config.version).toBe(2);
    expect(config.models[0]).toMatchObject({
      alias: 'qwen-test',
      'max-context': 131072,
      kv: 'int8',
      'max-running': 4,
      gpu: '0,1',
      'gpu-mode': 'peer',
      vision: 'off',
    });
    expect(config.server).toEqual({ host: '127.0.0.1', port: 8099 });
    expect(config.engine).toEqual({ 'resident-experts': true });
  });
});

describe('basalt serving', () => {
  test('refuses a non-pack, a missing CUDA runtime, and a missing front-end, in that order', () => {
    const dir = tempDir('basalt-pack-');
    const gguf = path.join(dir, 'model.gguf');
    fs.writeFileSync(gguf, 'GGUF');
    expect(BASALT_RUNTIME.serves({ modelPath: gguf, meta: null, profile: {} }).serves).toBe(false);

    // Without the CUDA pin the runtime refuses before the front-end is even
    // asked about — the archive ships no libraries, and the front-end would
    // start an engine that dies on its first CUDA call.
    const savedPin = process.env.OCR_BASALT_CUDA;
    delete process.env.OCR_BASALT_CUDA;
    delete process.env.BASALT_CUDA;
    try {
      const pack = writePack(dir);
      const noCuda = BASALT_RUNTIME.serves({ modelPath: pack, meta: null, profile: {} });
      expect(noCuda.serves).toBe(false);
      expect(noCuda.family).toBe(true);
      expect(noCuda.code).toBe('cuda-runtime-required');
    } finally {
      if (savedPin === undefined) delete process.env.OCR_BASALT_CUDA;
      else process.env.OCR_BASALT_CUDA = savedPin;
    }

    // Remove the venv a previous case may have created.
    fs.rmSync(basaltVenvDir(), { recursive: true, force: true });
    const pack = writePack(dir);
    const missing = BASALT_RUNTIME.serves({ modelPath: pack, meta: null, profile: {} });
    expect(missing.serves).toBe(false);
    expect(missing.family).toBe(true);
    expect(missing.code).toBe('front-end-required');
    expect(missing.part).toEqual({ asset: 'python', name: '.venv' });
  });

  test('a pack with the front-end installed is runnable, and reaches the registry gate', () => {
    const install = makeEngineInstall();
    const dir = tempDir('basalt-pack-');
    const pack = writePack(dir);
    expect(basaltPython()).toBeDefined();
    const verdict = BASALT_RUNTIME.serves({ modelPath: pack, meta: null, profile: {} });
    expect(verdict.serves).toBe(true);
    expect(verdict.family).toBe(true);
    expect(verdict.capabilities).toBeUndefined();
    const support = engineSupportFor(pack, null);
    expect(support.runnable).toContain('basalt');
    expect(install.server.endsWith(path.join('serve', 'server.py'))).toBe(true);
  });
});

describe('basalt spawn plan', () => {
  test('spawns the vendor front-end with the generated config, and previews without writing it', async () => {
    const install = makeEngineInstall();
    const dir = tempDir('basalt-pack-');
    const pack = writePack(dir);
    const facts = {
      runId: 'run-basalt',
      modelPath: pack,
      profile: { kv: 'int8', maxRunning: 2 },
      servedName: 'basalt-test',
      port: 8099,
      host: '127.0.0.1',
      ctx: 32768,
      ngl: -1,
      options: { flashAttn: false, kvCacheQ8: false, reasoning: false, threads: 0, headroom: false, extraArgs: ['--debug'] },
      backend: 'cuda',
      target: 'cuda13',
      binary: install.binary,
    };
    const configPath = basaltConfigPath('basalt-test', 32768);

    const preview = await BASALT_RUNTIME.spawnPlan({ ...facts, preview: true }, { allocatePort: async () => 0 });
    expect(Array.isArray(preview)).toBe(true);
    if (!Array.isArray(preview)) return;
    expect(fs.existsSync(configPath)).toBe(false);
    expect(preview[0].derived?.[0].path).toBe(configPath);
    expect(preview[0].derived?.[0].content).toContain('"version": 2');

    const plan = await BASALT_RUNTIME.spawnPlan(facts, { allocatePort: async () => 0 });
    expect(Array.isArray(plan)).toBe(true);
    if (!Array.isArray(plan)) return;
    expect(fs.existsSync(configPath)).toBe(true);
    const spec = plan[0];
    expect(spec.cmd).toBe(basaltPython());
    expect(spec.args[0]).toBe(install.server);
    expect(spec.args).toContain('--config');
    expect(spec.args).toContain(configPath);
    expect(spec.args).toContain('--engine-bin');
    expect(spec.args).toContain(install.binary);
    expect(spec.args).toContain('--debug');
    expect(spec.cwd).toBe(install.installDir);
    expect(spec.port).toBe(8099);
    // The pinned CUDA runtime rides the spawn env: the archive carries no
    // libraries, so a toolkit that is not on the operator's PATH must still
    // launch.
    const cudaDir = process.env.OCR_BASALT_CUDA;
    expect(cudaDir).toBeDefined();
    expect(spec.env.PATH?.startsWith(`${cudaDir}${path.delimiter}`)).toBe(true);
    const written = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { models: Array<Record<string, unknown>> };
    expect(written.models[0]).toMatchObject({ alias: 'basalt-test', 'max-context': 32768, kv: 'int8', 'max-running': 2 });

    // The pack is not a catalog row; family lookup stays undefined but the
    // runtime still serves it.
    expect(basaltFamilyFor(pack)).toBeUndefined();
  });

  test('readiness waits for the model behind the page-up', () => {
    expect(BASALT_RUNTIME.ready?.({ status: 'ok', loading: true, loaded: false })).toBe(false);
    expect(BASALT_RUNTIME.ready?.({ status: 'ok', loading: false, loaded: false })).toBe(true);
    expect(BASALT_RUNTIME.ready?.({ status: 'ok', loaded: true })).toBe(true);
  });
});

describe('basalt import', () => {
  test('an on-disk pack imports under its derived name', () => {
    const dir = tempDir('basalt-import-');
    const pack = writePack(dir, 'Imported-Pack-NVFP4.basalt');
    const result = importLocalModels(pack);
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].filePath).toBe(path.resolve(pack));
    expect(result.imported[0].name).toBe('Imported-Pack-NVFP4');
    expect(fs.existsSync(path.join(modelsRoot(), 'installed.json'))).toBe(true);
    expect(path.resolve(getOcrHomeDir())).toBe(path.resolve(home));
  });
});
