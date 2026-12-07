import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../cli/paths.js';
import type { EngineCatalogFamily } from '../engine-runtime.js';
import { BASALT_CATALOG } from './catalog.js';

/** The pack header magic, stored in the first eight bytes of every `.basalt`. */
export const BASALT_MAGIC = 'BASALTMF';
export const BASALT_DEFAULT_CTX = 32_768;
export const BASALT_MAX_CTX = 262_144;
export const BASALT_VENV_DIR = '.venv';

/**
 * The run-profile fields Basalt accepts. Everything is optional: a `.basalt`
 * pack already carries its quantisation and draft layers, so the launch needs
 * no paths and an empty profile is the normal case (ADR-0045 §8).
 */
export interface BasaltProfile {
  /** Comma-separated GPU indices (`0`, `0,1`). */
  gpu?: string;
  /** How multiple GPUs share the model. */
  gpuMode?: 'peer' | 'split';
  /** KV-cache quantisation. DeepSeek also accepts `fp8`. */
  kv?: 'fp16' | 'int8' | 'nvfp4' | 'q4_0' | 'k8v4' | 'k8v5' | 'fp8';
  /** Concurrent request slots (the engine's `max-running`, 1-64). */
  maxRunning?: number;
  /** Image input handling. `off` never starts the vision path. */
  vision?: 'off' | 'dynamic' | 'cpu';
}

const KV_VALUES = new Set<NonNullable<BasaltProfile['kv']>>(['fp16', 'int8', 'nvfp4', 'q4_0', 'k8v4', 'k8v5', 'fp8']);
const VISION_VALUES = new Set<NonNullable<BasaltProfile['vision']>>(['off', 'dynamic', 'cpu']);

/** `undefined` / `null` is a valid empty profile; anything else must be an object. */
export function asBasaltProfile(raw: unknown): BasaltProfile {
  return raw != null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as BasaltProfile) : {};
}

export function normalizeBasaltProfile(raw: unknown): { ok: true; profile: BasaltProfile } | { ok: false; code: string; error: string } {
  if (raw == null) return { ok: true, profile: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: 'profile-invalid', error: 'the Basalt profile must be an object' };
  const input = raw as Record<string, unknown>;
  const profile: BasaltProfile = {};
  if (input.gpu !== undefined && input.gpu !== null && input.gpu !== '') {
    if (typeof input.gpu !== 'string' || !/^[0-9]+(?:,[0-9]+)*$/.test(input.gpu.trim())) {
      return { ok: false, code: 'profile-invalid', error: 'gpu must be a comma-separated list of GPU indices (for example 0 or 0,1)' };
    }
    profile.gpu = input.gpu.trim();
  }
  if (input.gpuMode !== undefined && input.gpuMode !== null && input.gpuMode !== '') {
    if (input.gpuMode !== 'peer' && input.gpuMode !== 'split') {
      return { ok: false, code: 'profile-invalid', error: 'gpuMode must be peer or split' };
    }
    profile.gpuMode = input.gpuMode;
  }
  if (input.kv !== undefined && input.kv !== null && input.kv !== '') {
    if (typeof input.kv !== 'string' || !KV_VALUES.has(input.kv as NonNullable<BasaltProfile['kv']>)) {
      return { ok: false, code: 'profile-invalid', error: 'kv must be one of fp16, int8, nvfp4, q4_0, k8v4, k8v5, fp8' };
    }
    profile.kv = input.kv as NonNullable<BasaltProfile['kv']>;
  }
  if (input.maxRunning !== undefined && input.maxRunning !== null && input.maxRunning !== '') {
    const value = Number(input.maxRunning);
    if (!Number.isInteger(value) || value < 1 || value > 64) {
      return { ok: false, code: 'profile-invalid', error: 'maxRunning must be an integer between 1 and 64' };
    }
    profile.maxRunning = value;
  }
  if (input.vision !== undefined && input.vision !== null && input.vision !== '') {
    if (typeof input.vision !== 'string' || !VISION_VALUES.has(input.vision as NonNullable<BasaltProfile['vision']>)) {
      return { ok: false, code: 'profile-invalid', error: 'vision must be off, dynamic or cpu' };
    }
    profile.vision = input.vision as NonNullable<BasaltProfile['vision']>;
  }
  return { ok: true, profile };
}

/** `<ocrHome>/basalt/runtime` — the Python front-end's own tree. */
export function basaltRuntimeDir(): string {
  return path.join(getOcrHomeDir(), 'basalt', 'runtime');
}

/** `<ocrHome>/basalt/configs` — generated `basalt_config.json` per run. */
export function basaltConfigDir(): string {
  return path.join(getOcrHomeDir(), 'basalt', 'configs');
}

export function basaltVenvDir(): string {
  return path.join(basaltRuntimeDir(), BASALT_VENV_DIR);
}

/** The venv interpreter, when the front-end asset is installed. */
export function basaltPython(): string | undefined {
  return basaltVenvPython(basaltVenvDir());
}

export function basaltVenvPython(venvDir: string): string | undefined {
  const candidates = process.platform === 'win32'
    ? [path.join(venvDir, 'Scripts', 'python.exe'), path.join(venvDir, 'Scripts', 'python')]
    : [path.join(venvDir, 'bin', 'python3'), path.join(venvDir, 'bin', 'python')];
  return candidates.find((candidate) => isFile(candidate));
}

/** The DLL the CUDA 13 runtime rides on; cuBLAS sits beside it. */
const CUDA_RUNTIME_PROBE = process.platform === 'win32' ? 'cudart64_13.dll' : 'libcudart.so.13';

/**
 * A directory holding the CUDA 13 runtime libraries, when one is reachable.
 * The release archive carries no CUDA libraries (the vendor's platforms doc:
 * "on the library path (PATH on Windows)"), so a machine without them dies at
 * the engine's first CUDA call with a bare DLL-not-found. Searched in order:
 * the operator's pin (`OCR_BASALT_CUDA` / `BASALT_CUDA`), every PATH entry,
 * then the toolkit's default install roots. `undefined` = not found, which the
 * runtime reports as a launch refusal instead of a crash-restart loop.
 */
export function basaltCudaRuntimeDir(): string | undefined {
  const pinned = process.env.OCR_BASALT_CUDA?.trim() || process.env.BASALT_CUDA?.trim();
  const candidates: string[] = [];
  if (pinned) candidates.push(pinned);
  candidates.push(...(process.env.Path ?? process.env.PATH ?? '').split(path.delimiter).filter(Boolean));
  if (process.platform === 'win32') {
    const roots = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    candidates.push(
      path.join(roots, 'NVIDIA GPU Computing Toolkit', 'CUDA', 'v13', 'bin'),
      path.join(roots, 'NVIDIA GPU Computing Toolkit', 'CUDA', 'v13.9', 'bin'),
    );
  } else {
    candidates.push('/usr/local/cuda/lib64', '/usr/local/cuda13/lib64');
  }
  return candidates.find((dir) => isFile(path.join(dir, CUDA_RUNTIME_PROBE)));
}

/** Read the eight-byte magic; a `.basalt` name alone is not proof. */
export function isBasaltPack(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(BASALT_MAGIC.length);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return read === head.length && head.toString('latin1') === BASALT_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The probe already answered; a failed close cannot change it.
      }
    }
  }
}

/** The catalog family whose pack is this file, matched by basename. */
export function basaltFamilyFor(filePath: string): EngineCatalogFamily | undefined {
  const name = path.basename(filePath).toLowerCase();
  return BASALT_CATALOG.families.find((family) =>
    family.models.some((model) => model.files.some((file) => path.basename(file.path).toLowerCase() === name)),
  );
}

/** The stem a generated config / alias derives from (`X.basalt` → `X`). */
export function basaltModelName(filePath: string): string {
  const stem = path.basename(filePath).replace(/\.basalt$/i, '');
  return stem || 'model';
}

/** A config-file-safe stem; never a path component the OS refuses. */
export function basaltConfigStem(name: string): string {
  const stem = name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 64);
  return stem || 'model';
}

export function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
