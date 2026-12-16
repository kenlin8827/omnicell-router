/**
 * Companion launch lists. A row's adapters and control vectors are launch
 * inputs, and the launch reads them in REGISTRY ORDER: `--lora a --lora b` and
 * `--control-vector v1` must fire in the order the operator selected them, and
 * a role must never leak into the wrong list (sending a `.gguf` steering file to
 * `--lora` fails the launch; sending a LoRA to `--control-vector` is skipped).
 */
import '../helpers/sandbox-home.js';

import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { controlCompanionPaths, loraCompanionPaths, modelsRoot, type InstalledModel } from '../../src/local/model-store.js';

function row(companions: Array<{ path: string; role: 'drafter' | 'projector' | 'lora' | 'control' }>): InstalledModel {
  return {
    id: 'acme/Model-Q4_K_M.gguf',
    name: 'Model-Q4_K_M',
    filename: 'Model-Q4_K_M.gguf',
    filePath: path.join(modelsRoot(), 'acme', 'Model-Q4_K_M.gguf'),
    repo: 'acme/model-gguf',
    size: 1024,
    installedAt: '2026-12-13T00:00:00.000Z',
    source: 'hf',
    companions: companions.map((companion) => ({
      repo: 'acme/model-gguf',
      path: companion.path,
      role: companion.role,
      parts: [{ path: companion.path, size: 8 }],
      ...(companion.role === 'drafter' ? { kind: 'draft-simple' } : {}),
    })),
  } as InstalledModel;
}

describe('companion launch lists', () => {
  test('adapters and control vectors stay in their own lists, in record order', () => {
    const model = row([
      { path: 'adapters/second.gguf', role: 'lora' },
      { path: 'vectors/style.gguf', role: 'control' },
      { path: 'adapters/first.gguf', role: 'lora' },
      { path: 'mmproj-model-f16.gguf', role: 'projector' },
    ]);
    expect(loraCompanionPaths(model).map((file) => path.basename(file))).toEqual(['second.gguf', 'first.gguf']);
    expect(controlCompanionPaths(model).map((file) => path.basename(file))).toEqual(['style.gguf']);
  });

  test('paths are absolute, inside the models root', () => {
    const model = row([{ path: 'vectors/style.gguf', role: 'control' }]);
    const [file] = controlCompanionPaths(model);
    expect(path.isAbsolute(file)).toBe(true);
    expect(file).toBe(path.join(modelsRoot(), 'vectors', 'style.gguf'));
  });

  test('a row with no companions yields empty lists, never undefined', () => {
    expect(loraCompanionPaths(row([]))).toEqual([]);
    expect(controlCompanionPaths(row([]))).toEqual([]);
    expect(controlCompanionPaths({ ...row([]), companions: undefined })).toEqual([]);
  });
});
