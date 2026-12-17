/**
 * Opt-in background import from known on-disk libraries (ADR-0043).
 *
 * The beat is one synchronous pass: it registers new GGUF files in place,
 * skips rows already in the registry, records a missing library as a
 * zero-result scan, and never removes anything.
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { librarySyncState, syncLibraries } from '../../src/local/library-sync.js';
import { modelsRoot, readInstalledModels } from '../../src/local/model-store.js';

beforeEach(() => {
  // The sandbox registry is shared across test FILES in one process; these
  // cases assert absolute row counts, so they start from an empty registry.
  const file = path.join(modelsRoot(), 'installed.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
});

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalHfHubCache = process.env.HF_HUB_CACHE;
const originalHfHome = process.env.HF_HOME;
const originalXdgCache = process.env.XDG_CACHE_HOME;
const originalOllamaModels = process.env.OLLAMA_MODELS;

const scratchDirs: string[] = [];

function makeScratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-lib-sync-'));
  scratchDirs.push(dir);
  return dir;
}

/** Minimal file the GGUF magic check accepts. */
function writeFakeGguf(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(16);
  Buffer.from('GGUF', 'ascii').copy(buf, 0);
  fs.writeFileSync(filePath, buf);
}

/** Point every library root resolver at this scratch home. */
function useHome(home: string): void {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.HF_HUB_CACHE;
  delete process.env.HF_HOME;
  delete process.env.XDG_CACHE_HOME;
  delete process.env.OLLAMA_MODELS;
}

afterEach(() => {
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore('HOME', originalHome);
  restore('USERPROFILE', originalUserProfile);
  restore('HF_HUB_CACHE', originalHfHubCache);
  restore('HF_HOME', originalHfHome);
  restore('XDG_CACHE_HOME', originalXdgCache);
  restore('OLLAMA_MODELS', originalOllamaModels);
  for (const dir of scratchDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('library sync beat', () => {
  test('no enabled source is a no-op, not a scan', () => {
    const before = librarySyncState();
    expect(before.lastRunAt).toBeNull();
    expect(before.sources).toEqual({});
    const after = syncLibraries([]);
    expect(after.lastRunAt).toBeNull();
    expect(after.sources).toEqual({});
  });

  test('registers new files in place and skips them on the next pass', () => {
    const home = makeScratch();
    useHome(home);
    const file = path.join(home, '.lmstudio', 'models', 'owner', 'repo', 'tiny-Q4_K_M.gguf');
    writeFakeGguf(file);

    const first = syncLibraries(['lmstudio']);
    expect(first.sources.lmstudio).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(first.lastRunAt).not.toBeNull();
    const rows = Object.values(readInstalledModels());
    expect(rows).toHaveLength(1);
    expect(rows[0].filePath).toBe(path.resolve(file));
    expect(rows[0].source).toBe('lmstudio');

    const second = syncLibraries(['lmstudio']);
    expect(second.sources.lmstudio).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    expect(Object.keys(readInstalledModels())).toHaveLength(1);
  });

  test('a library that is not on this machine is a zero-result scan', () => {
    useHome(makeScratch());
    const before = Object.keys(readInstalledModels()).length;
    const state = syncLibraries(['huggingface']);
    expect(state.sources.huggingface).toMatchObject({ imported: 0, skipped: 0, errors: [] });
    expect(state.lastRunAt).not.toBeNull();
    expect(Object.keys(readInstalledModels())).toHaveLength(before);
  });
});
