/**
 * Known-library discovery (HuggingFace cache / LM Studio / Ollama) for
 * in-place GGUF import.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, it, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  importFromLibrary,
  importSourceForPath,
  listLibrarySources,
  resolveHuggingFaceHubRoot,
  resolveLmStudioRoot,
  resolveOllamaGgufEntries,
  resolveOllamaModelsRoot,
} from '../../src/local/library-import.js';
import {
  IMPORT_REPO,
  backfillModelSources,
  importLocalModels,
  modelsRoot,
  readInstalledModels,
} from '../../src/local/model-store.js';
import { buildGguf } from '../helpers/gguf-builder.js';

/** Minimal file that `fileLooksLikeGguf` accepts (magic only). */
function writeFakeGguf(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(16);
  Buffer.from('GGUF', 'ascii').copy(buf, 0);
  fs.writeFileSync(filePath, buf);
}

/** File symlinks need Developer Mode / elevation on Windows, always work on
 *  POSIX. Probe once so the snapshot test runs wherever the OS supports it. */
function supportsFileSymlinks(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'target'), 'x');
    fs.symlinkSync('target', path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const hasFileSymlinks = supportsFileSymlinks();

const scratchDirs: string[] = [];
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalOllamaModels = process.env.OLLAMA_MODELS;
const originalHfHubCache = process.env.HF_HUB_CACHE;
const originalHfHome = process.env.HF_HOME;
const originalXdgCache = process.env.XDG_CACHE_HOME;

function makeScratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-lib-import-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalOllamaModels === undefined) delete process.env.OLLAMA_MODELS;
  else process.env.OLLAMA_MODELS = originalOllamaModels;
  if (originalHfHubCache === undefined) delete process.env.HF_HUB_CACHE;
  else process.env.HF_HUB_CACHE = originalHfHubCache;
  if (originalHfHome === undefined) delete process.env.HF_HOME;
  else process.env.HF_HOME = originalHfHome;
  if (originalXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalXdgCache;
  for (const dir of scratchDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('HuggingFace hub cache', () => {
  test('prefers HF_HUB_CACHE over HF_HOME/hub', () => {
    const home = makeScratch();
    const hubCache = path.join(home, 'explicit-hub');
    const hfHomeHub = path.join(home, 'hf-home', 'hub');
    fs.mkdirSync(hubCache, { recursive: true });
    fs.mkdirSync(hfHomeHub, { recursive: true });
    process.env.HF_HUB_CACHE = hubCache;
    process.env.HF_HOME = path.join(home, 'hf-home');
    expect(resolveHuggingFaceHubRoot()).toBe(path.resolve(hubCache));
  });

  test('falls back to $HF_HOME/hub', () => {
    const home = makeScratch();
    const hub = path.join(home, 'hf-home', 'hub');
    fs.mkdirSync(hub, { recursive: true });
    delete process.env.HF_HUB_CACHE;
    process.env.HF_HOME = path.join(home, 'hf-home');
    expect(resolveHuggingFaceHubRoot()).toBe(path.resolve(hub));
  });

  test('importFromLibrary registers snapshot GGUFs in place', () => {
    const home = makeScratch();
    const hub = path.join(home, 'hub');
    const gguf = path.join(
      hub,
      'models--unsloth--Tiny-GGUF',
      'snapshots',
      'abc123',
      'tiny-Q4_K_M.gguf',
    );
    writeFakeGguf(gguf);
    delete process.env.HF_HOME;
    process.env.HF_HUB_CACHE = hub;
    const result = importFromLibrary('huggingface');
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].filePath).toBe(path.resolve(gguf));
    expect(result.imported[0].source).toBe('huggingface');
  });

  // HF hub snapshots are symlinks into `blobs/`. `Dirent.isFile()` is false
  // for a link, so a count/import that trusts it reports a healthy cache as
  // empty. The probe above skips this on a host that cannot mint file links.
  it.skipIf(!hasFileSymlinks)('counts and imports a symlinked snapshot', () => {
    const home = makeScratch();
    const hub = path.join(home, 'hub');
    const blob = path.join(hub, 'blobs', 'sha256-abc');
    writeFakeGguf(blob);
    const snapshot = path.join(hub, 'models--owner--repo', 'snapshots', 'rev', 'tiny-Q4_K_M.gguf');
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(snapshot), blob), snapshot);
    delete process.env.HF_HOME;
    process.env.HF_HUB_CACHE = hub;

    const lib = listLibrarySources().find((entry) => entry.id === 'huggingface');
    expect(lib).toMatchObject({ present: true, modelCount: 1 });

    const result = importFromLibrary('huggingface');
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].filePath).toBe(path.resolve(snapshot));
  });
});

describe('LM Studio library root', () => {
  test('reads downloadsFolder from settings.json when present', () => {
    const home = makeScratch();
    const models = path.join(home, 'CustomModels');
    fs.mkdirSync(models, { recursive: true });
    fs.mkdirSync(path.join(home, '.lmstudio'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.lmstudio', 'settings.json'),
      JSON.stringify({ downloadsFolder: models }),
    );
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    expect(resolveLmStudioRoot()).toBe(path.resolve(models));
  });

  test('falls back to ~/.lmstudio/models', () => {
    const home = makeScratch();
    const models = path.join(home, '.lmstudio', 'models');
    fs.mkdirSync(models, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    expect(resolveLmStudioRoot()).toBe(path.resolve(models));
  });

  test('importFromLibrary registers GGUF files in place', () => {
    const home = makeScratch();
    const models = path.join(home, '.lmstudio', 'models', 'owner', 'repo');
    const gguf = path.join(models, 'weights-Q4_K_M.gguf');
    writeFakeGguf(gguf);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const result = importFromLibrary('lmstudio');
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].repo).toBe(IMPORT_REPO);
    expect(result.imported[0].filePath).toBe(path.resolve(gguf));
    expect(readInstalledModels()[result.imported[0].id]?.filePath).toBe(path.resolve(gguf));
    expect(result.imported[0].source).toBe('lmstudio');
  });

  test('an existing but empty library is a clean zero-result', () => {
    const home = makeScratch();
    fs.mkdirSync(path.join(home, '.lmstudio', 'models'), { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    expect(importFromLibrary('lmstudio')).toEqual({ imported: [], skipped: 0, errors: [] });
  });
});

describe('Ollama library', () => {
  test('resolves GGUF blobs from manifests with a human filename', () => {
    const root = makeScratch();
    const digest = 'sha256:' + 'ab'.repeat(32);
    const blob = path.join(root, 'blobs', digest.replace(':', '-'));
    writeFakeGguf(blob);
    // Non-GGUF sibling layer must be ignored.
    const other = path.join(root, 'blobs', 'sha256-' + 'cd'.repeat(32));
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, Buffer.from('not-gguf-content-here'));
    const manifestDir = path.join(root, 'manifests', 'registry.ollama.ai', 'library', 'llama-demo');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'latest'),
      JSON.stringify({
        layers: [
          { mediaType: 'application/vnd.ollama.image.license', digest: 'sha256-' + 'cd'.repeat(32) },
          { mediaType: 'application/vnd.ollama.image.model', digest },
        ],
      }),
    );
    const entries = resolveOllamaGgufEntries(root);
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe(blob);
    expect(entries[0].filename).toBe('llama-demo-latest.gguf');
  });

  test('OLLAMA_MODELS overrides the default root', () => {
    const root = makeScratch();
    fs.mkdirSync(root, { recursive: true });
    process.env.OLLAMA_MODELS = root;
    expect(resolveOllamaModelsRoot()).toBe(path.resolve(root));
  });

  test('importFromLibrary stamps the resolved blob with the Ollama source', () => {
    const root = makeScratch();
    const digest = 'sha256:' + '12'.repeat(32);
    writeFakeGguf(path.join(root, 'blobs', digest.replace(':', '-')));
    const manifestDir = path.join(root, 'manifests', 'registry.ollama.ai', 'library', 'demo');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'latest'),
      JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest }] }),
    );
    process.env.OLLAMA_MODELS = root;
    const result = importFromLibrary('ollama');
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].filename).toBe('demo-latest.gguf');
    expect(result.imported[0].source).toBe('ollama');
  });

  test('listLibrarySources reports present + counts without registering', () => {
    const home = makeScratch();
    const lm = path.join(home, '.lmstudio', 'models', 'a');
    writeFakeGguf(path.join(lm, 'one.gguf'));
    const ol = path.join(home, 'ollama-models');
    const digest = 'sha256:' + 'ef'.repeat(32);
    writeFakeGguf(path.join(ol, 'blobs', digest.replace(':', '-')));
    const manifestDir = path.join(ol, 'manifests', 'registry.ollama.ai', 'library', 'tiny');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'latest'),
      JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest }] }),
    );
    const hub = path.join(home, 'hf-hub');
    writeFakeGguf(path.join(hub, 'models--owner--repo', 'snapshots', 'rev', 'w.gguf'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OLLAMA_MODELS = ol;
    process.env.HF_HUB_CACHE = hub;
    const before = Object.keys(readInstalledModels()).length;
    const libs = listLibrarySources();
    expect(libs.find((l) => l.id === 'huggingface')).toMatchObject({ present: true, modelCount: 1 });
    expect(libs.find((l) => l.id === 'lmstudio')).toMatchObject({ present: true, modelCount: 1 });
    expect(libs.find((l) => l.id === 'ollama')).toMatchObject({ present: true, modelCount: 1 });
    expect(Object.keys(readInstalledModels()).length).toBe(before);
  });
});

describe('sibling draft pairing', () => {
  test('importing the target alone still pairs a drafter in the same folder', () => {
    // The normal landing place for a downloaded drafter is beside its target.
    // Importing the TARGET used to leave Auto with nothing to pair, because the
    // scan saw only the installation registry — the drafter was invisible until
    // imported by hand. A directory read (never a download) now supplies the
    // candidate, and the same token/size match still decides.
    const dir = makeScratch();
    const target = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
    fs.writeFileSync(target, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'qwen3' },
      { key: 'general.name', type: 'string', value: 'Qwen3-8B' },
    ]));
    const draft = path.join(dir, 'Qwen3-8B-eagle3-Q8_0.gguf');
    fs.writeFileSync(draft, buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));

    const result = importLocalModels(target);
    expect(result.errors).toEqual([]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].draftMatch?.files['draft-eagle3']).toBe(path.resolve(draft));
    expect(result.imported[0].source).toBe('path');
    // Only the target became a library row: a sibling is a candidate, not an install.
    const paths = Object.values(readInstalledModels()).map((row) => row.filePath);
    expect(paths).toContain(path.resolve(target));
    expect(paths).not.toContain(path.resolve(draft));
  });
});

describe('provenance backfill', () => {
  test('classifies legacy rows by library path and repo marker, once', () => {
    const home = makeScratch();
    const hub = path.join(home, 'hub');
    const gguf = path.join(hub, 'models--owner--repo', 'snapshots', 'rev', 'legacy-Q4_K_M.gguf');
    writeFakeGguf(gguf);
    process.env.HF_HUB_CACHE = hub;
    const base = { size: 16, downloadedAt: 1 };
    const legacy = {
      [`${IMPORT_REPO}/legacy-Q4_K_M.gguf`]: {
        id: `${IMPORT_REPO}/legacy-Q4_K_M.gguf`,
        repo: IMPORT_REPO,
        filename: 'legacy-Q4_K_M.gguf',
        filePath: path.resolve(gguf),
        ...base,
      },
      'owner/repo/download-Q4_K_M.gguf': {
        id: 'owner/repo/download-Q4_K_M.gguf',
        repo: 'owner/repo',
        filename: 'download-Q4_K_M.gguf',
        filePath: path.join(home, 'models', 'owner', 'repo', 'download-Q4_K_M.gguf'),
        ...base,
      },
    };
    fs.mkdirSync(modelsRoot(), { recursive: true });
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), JSON.stringify(legacy));

    expect(backfillModelSources(importSourceForPath)).toEqual({ stamped: 2 });
    const state = readInstalledModels();
    expect(state[`${IMPORT_REPO}/legacy-Q4_K_M.gguf`]?.source).toBe('huggingface');
    expect(state['owner/repo/download-Q4_K_M.gguf']?.source).toBe('download');
    // Idempotent: a stamped registry is left untouched.
    expect(backfillModelSources(importSourceForPath)).toEqual({ stamped: 0 });
  });
});

