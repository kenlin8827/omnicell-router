import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateEngineStorage } from '../../src/local/engine-storage.js';
import { engineById, registerEngine, unregisterEngine } from '../../src/local/engines.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-engine-storage-'));
  homes.push(home);
  return { home, old: path.join(home, 'example'), next: path.join(home, 'engines', 'example') };
}
function write(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}
function json(file: string, body: unknown) { write(file, JSON.stringify(body)); }
function read(file: string) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

describe('engine home migration', () => {
  test('registration migrates the package-declared old directory into its engine id', () => {
    const { home, old } = fixture();
    write(path.join(old, 'runtime', 'server'), 'runtime');
    const previous = process.env.OCR_HOME;
    process.env.OCR_HOME = home;
    try {
      registerEngine({ ...engineById('llamacpp')!, id: 'storage-example', legacyHomeDirectory: 'example' });
      expect(fs.readFileSync(path.join(home, 'engines', 'storage-example', 'runtime', 'server'), 'utf8')).toBe('runtime');
      expect(fs.existsSync(old)).toBe(false);
    } finally {
      unregisterEngine('storage-example');
      if (previous === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = previous;
    }
  });

  test('merges shared runtime/data with versioned builds and preserves empty directories', () => {
    const { home, old, next } = fixture();
    write(path.join(old, 'runtime', 'serve', 'server.py'), 'runtime');
    write(path.join(old, 'data', 'pack'), 'weights');
    fs.mkdirSync(path.join(old, 'cache'), { recursive: true });
    write(path.join(next, 'v1-cpu', 'server'), 'binary');
    migrateEngineStorage(home, 'example');
    expect(fs.readFileSync(path.join(next, 'data', 'pack'), 'utf8')).toBe('weights');
    expect(fs.readFileSync(path.join(next, 'runtime', 'serve', 'server.py'), 'utf8')).toBe('runtime');
    expect(fs.readFileSync(path.join(next, 'v1-cpu', 'server'), 'utf8')).toBe('binary');
    expect(fs.statSync(path.join(next, 'cache')).isDirectory()).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
    migrateEngineStorage(home, 'example');
    expect(fs.existsSync(old)).toBe(false);
  });

  test('rebases setup pins, model paths, profiles and generated configs, preserving external paths', () => {
    const { home, old, next } = fixture();
    const external = path.join(home, 'example-other', 'model.gguf');
    const settings = path.join(home, 'local-settings.json');
    json(settings, { engineSetup: { example: { workspace: path.join(old, 'runtime'), python: path.join(old, 'runtime', 'python') }, other: { workspace: external } }, hfToken: 'kept' });
    json(path.join(home, 'models', 'installed.json'), { stableId: { filePath: path.join(old, 'data', 'model.gguf'), profiles: { example: { pack: path.join(old, 'data') } } } });
    json(path.join(old, 'configs', 'run.json'), { executable: path.join(next, 'v1', 'exe'), model: path.join(old, 'data', 'model.gguf'), external });
    write(path.join(old, 'data', 'model.gguf'), 'weights');
    migrateEngineStorage(home, 'example');
    expect(read(settings)).toEqual({ engineSetup: { example: { workspace: path.join(next, 'runtime'), python: path.join(next, 'runtime', 'python') }, other: { workspace: external } }, hfToken: 'kept' });
    expect(read(path.join(home, 'models', 'installed.json')).stableId).toEqual({ filePath: path.join(next, 'data', 'model.gguf'), profiles: { example: { pack: path.join(next, 'data') } } });
    expect(read(path.join(next, 'configs', 'run.json'))).toEqual({ executable: path.join(next, 'v1', 'exe'), model: path.join(next, 'data', 'model.gguf'), external });
  });

  test('refuses conflicts before moving any data and never overwrites either file', () => {
    const { home, old, next } = fixture();
    write(path.join(old, 'a'), 'first');
    write(path.join(old, 'z'), 'old');
    write(path.join(next, 'z'), 'new');
    expect(() => migrateEngineStorage(home, 'example')).toThrow('conflict');
    expect(fs.readFileSync(path.join(old, 'a'), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(old, 'z'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(next, 'z'), 'utf8')).toBe('new');
  });

  test('refuses a live engine before moving its runtime', () => {
    const { home, old } = fixture();
    write(path.join(old, 'runtime', 'server'), 'runtime');
    json(path.join(home, 'engines', 'runs.json'), { run: { engine: 'example', pid: process.pid, status: 'ready' } });
    expect(() => migrateEngineStorage(home, 'example')).toThrow('Stop engine');
    expect(fs.existsSync(path.join(old, 'runtime', 'server'))).toBe(true);
  });

  test('damaged metadata refuses before moving files', () => {
    const { home, old } = fixture();
    write(path.join(old, 'runtime', 'server'), 'runtime');
    write(path.join(home, 'models', 'installed.json'), '{');
    expect(() => migrateEngineStorage(home, 'example')).toThrow();
    expect(fs.existsSync(path.join(old, 'runtime', 'server'))).toBe(true);
  });

  test('resumes after files moved, including a model registry inside the moved data', () => {
    const { home, old, next } = fixture();
    json(path.join(next, '.home-migration.json'), {});
    json(path.join(home, 'local-settings.json'), { modelsDir: path.join(old, 'data') });
    json(path.join(next, 'data', 'installed.json'), { id: { filePath: path.join(old, 'data', 'model') } });
    json(path.join(next, 'run-configs', 'run.json'), { store: path.join(old, 'model-store') });
    migrateEngineStorage(home, 'example');
    expect(read(path.join(home, 'local-settings.json')).modelsDir).toBe(path.join(next, 'data'));
    expect(read(path.join(next, 'data', 'installed.json')).id.filePath).toBe(path.join(next, 'data', 'model'));
    expect(read(path.join(next, 'run-configs', 'run.json')).store).toBe(path.join(next, 'model-store'));
    expect(fs.existsSync(path.join(next, '.home-migration.json'))).toBe(false);
  });

  test('fresh installation creates no legacy or empty runtime directory', () => {
    const { home, old, next } = fixture();
    migrateEngineStorage(home, 'example');
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(next)).toBe(false);
  });

  test('rejects traversal and reserved roots', () => {
    const { home } = fixture();
    for (const id of ['../outside', 'engines', 'models', 'plugins', 'envs']) {
      expect(() => migrateEngineStorage(home, id)).toThrow('Invalid legacy engine directory');
    }
  });
});
