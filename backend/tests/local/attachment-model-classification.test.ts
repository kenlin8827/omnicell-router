import '../helpers/sandbox-home.js';
import { beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildGguf } from '../helpers/gguf-builder.js';
import {
  importLocalModels, importLocalModelEntries, listInstalledModels,
  modelsRoot, readInstalledModels, refreshCompanionMatches,
} from '../../src/local/model-store.js';
import { previewLocalLaunch } from '../../src/local/runner.js';

beforeEach(() => {
  fs.mkdirSync(modelsRoot(), { recursive: true });
  fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), '{}');
});

function file(name: string, arch = 'llama'): string {
  const target = path.join(modelsRoot(), name);
  fs.writeFileSync(target, buildGguf([
    { key: 'general.architecture', type: 'string', value: arch },
    { key: `${arch}.block_count`, type: 'uint32', value: 24 },
  ]));
  return target;
}

test('directory import registers weights and leaves projector bytes available', () => {
  const weights = file('StartLux-Q4_K_M.gguf');
  const projector = file('mmproj-StartLux-F16.gguf', 'clip');
  const result = importLocalModels(modelsRoot());
  expect(result.imported.map((row) => row.filePath)).toEqual([weights]);
  expect(result.errors.some((error) => error.includes('model attachment'))).toBe(true);
  expect(fs.existsSync(projector)).toBe(true);
});

test('library display names and header-identified control vectors cannot become models', () => {
  const blob = file('sha256-123');
  const result = importLocalModelEntries([
    { path: blob, filename: 'mmproj-StartLux-F16.gguf' },
    { path: file('steering.gguf', 'controlvector') },
  ]);
  expect(result.imported).toHaveLength(0);
  expect(result.errors).toHaveLength(2);
});

test('legacy projector rows are neither listed nor launchable; registry and file survive', async () => {
  const filePath = file('mmproj-legacy.gguf', 'clip');
  const id = 'local-import/mmproj-legacy.gguf';
  fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), JSON.stringify({
    [id]: { id, repo: 'local-import', filename: path.basename(filePath), filePath, size: 128, downloadedAt: 1 },
  }));
  expect(listInstalledModels()).toHaveLength(0);
  expect(refreshCompanionMatches()).toHaveLength(0);
  const launch = await previewLocalLaunch({ modelId: id, engine: 'llamacpp' });
  expect(launch.ok).toBe(false);
  if (!launch.ok) expect(launch.code).toBe('invalid-model');
  expect(readInstalledModels()[id]).toBeDefined();
  expect(fs.existsSync(filePath)).toBe(true);
});
