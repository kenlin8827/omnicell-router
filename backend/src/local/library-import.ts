/**
 * Known on-disk model libraries (HuggingFace cache, LM Studio, Ollama).
 *
 * These are DISCOVERY helpers for the existing in-place GGUF import
 * (`importLocalModels` / `importLocalModelEntries`) — they never dial a
 * product's HTTP API and never copy weights. A missing library is a soft
 * "not present" answer, never an error that blocks the Path source.
 *
 * HuggingFace here means the local hub cache (Unsloth / `hf download` /
 * transformers share it). The Marketplace remains the download path.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileLooksLikeGguf, isGgufFileEntry } from './gguf.js';
import {
  importLocalModelEntries,
  importLocalModels,
  type ImportModelSource,
  type ImportLocalResult,
} from './model-store.js';
import { resolveModelsDir } from './settings.js';

/** Sources the import dialog can pick. `path` is the escape hatch. */
export type LibrarySourceId = ImportModelSource;

export interface LibrarySourceInfo {
  id: Exclude<LibrarySourceId, 'path'>;
  /** Absolute library root when the product's folder exists. */
  root?: string;
  present: boolean;
  /** Importable GGUF units visible without registering anything. */
  modelCount: number;
}

/** One resolvable GGUF unit ready for `importLocalModelEntries`. */
export interface LibraryModelEntry {
  path: string;
  /** Display / registry filename (always ends in `.gguf`). */
  filename: string;
}

function dirExists(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** Count `.gguf` files under `root` (depth ≤ 4, 200-file cap) — same bounds as import. */
function countGgufFiles(root: string): number {
  let count = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || count >= 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= 200) return;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child, depth + 1);
      else if (isGgufFileEntry(dir, entry)) count += 1;
    }
  };
  walk(root, 0);
  return count;
}

/**
 * Local HuggingFace hub cache (`HF_HUB_CACHE` → `$HF_HOME/hub` →
 * `$XDG_CACHE_HOME/huggingface/hub` → `~/.cache/huggingface/hub`).
 * Covers Unsloth and any other tool that uses the hub cache — not a Hub dial.
 */
export function resolveHuggingFaceHubRoot(): string | null {
  const hubCache = process.env.HF_HUB_CACHE?.trim();
  if (hubCache) {
    const abs = path.resolve(hubCache);
    if (dirExists(abs)) return abs;
  }
  const hfHome = process.env.HF_HOME?.trim();
  if (hfHome) {
    const hub = path.join(path.resolve(hfHome), 'hub');
    if (dirExists(hub)) return hub;
  }
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  if (xdg) {
    const hub = path.join(path.resolve(xdg), 'huggingface', 'hub');
    if (dirExists(hub)) return hub;
  }
  const fallback = path.join(os.homedir(), '.cache', 'huggingface', 'hub');
  return dirExists(fallback) ? fallback : null;
}

/**
 * LM Studio's downloads folder: settings.json `downloadsFolder` when it is an
 * existing directory, else `~/.lmstudio/models`.
 */
export function resolveLmStudioRoot(): string | null {
  const home = os.homedir();
  const settingsPath = path.join(home, '.lmstudio', 'settings.json');
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { downloadsFolder?: unknown };
    if (typeof raw.downloadsFolder === 'string') {
      const folder = raw.downloadsFolder.trim();
      if (folder && dirExists(folder)) return path.resolve(folder);
    }
  } catch {
    // Missing or malformed settings — fall through to the default root.
  }
  const fallback = path.join(home, '.lmstudio', 'models');
  return dirExists(fallback) ? fallback : null;
}

/**
 * Ollama models directory: `$OLLAMA_MODELS` when set and present, else
 * `~/.ollama/models`.
 */
export function resolveOllamaModelsRoot(): string | null {
  const env = process.env.OLLAMA_MODELS?.trim();
  if (env) {
    const abs = path.resolve(env);
    if (dirExists(abs)) return abs;
  }
  const fallback = path.join(os.homedir(), '.ollama', 'models');
  return dirExists(fallback) ? fallback : null;
}

/**
 * Which known library an on-disk path belongs to. This is the evidence used
 * ONCE at boot for records written before `source` existed (ADR-0043); rows
 * created now carry the source the import was made with, so a later move of a
 * library never rewrites their history. Windows paths fold case — the same
 * folder is routinely spelled two ways.
 */
export function importSourceForPath(filePath: string): ImportModelSource {
  const fold = (p: string): string => {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const under = (root: string | null): boolean => {
    if (!root) return false;
    const base = fold(root);
    const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
    return fold(filePath).startsWith(prefix);
  };
  if (under(resolveHuggingFaceHubRoot())) return 'huggingface';
  if (under(resolveLmStudioRoot())) return 'lmstudio';
  if (under(resolveOllamaModelsRoot())) return 'ollama';
  return 'path';
}

function blobPathForDigest(modelsRoot: string, digest: string): string | null {
  const trimmed = digest.trim();
  if (!trimmed.startsWith('sha256:') && !trimmed.startsWith('sha256-')) return null;
  const name = trimmed.replace(':', '-');
  return path.join(modelsRoot, 'blobs', name);
}

/**
 * Walk Ollama manifests and resolve layers whose blob opens with the GGUF
 * magic. Non-GGUF layers (license, template, adapters, safetensors) are
 * skipped. Each unit gets a stable `name-tag.gguf` filename from the
 * manifest's relative path.
 */
export function resolveOllamaGgufEntries(modelsRoot: string): LibraryModelEntry[] {
  const manifestsRoot = path.join(modelsRoot, 'manifests');
  if (!dirExists(manifestsRoot)) return [];
  const entries: LibraryModelEntry[] = [];
  const seen = new Set<string>();

  const walk = (dir: string): void => {
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      const abs = path.join(dir, child.name);
      if (child.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!child.isFile()) continue;
      let parsed: { layers?: Array<{ digest?: unknown; mediaType?: unknown }> };
      try {
        parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as typeof parsed;
      } catch {
        continue;
      }
      const layers = Array.isArray(parsed.layers) ? parsed.layers : [];
      // Prefer the model-weight layer when tagged; otherwise try every layer
      // and keep those that are actually GGUF.
      const ordered = [
        ...layers.filter((l) => typeof l.mediaType === 'string' && /image\.model\b/i.test(l.mediaType)),
        ...layers.filter((l) => !(typeof l.mediaType === 'string' && /image\.model\b/i.test(l.mediaType))),
      ];
      for (const layer of ordered) {
        if (typeof layer.digest !== 'string') continue;
        const blob = blobPathForDigest(modelsRoot, layer.digest);
        if (!blob || seen.has(blob)) continue;
        if (!fileLooksLikeGguf(blob)) continue;
        seen.add(blob);
        const rel = path.relative(manifestsRoot, abs).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        // registry…/library/<name>/<tag> → name-tag; keep the last two segments.
        const leaf = parts.slice(-2).join('-') || child.name;
        const filename = `${leaf.replace(/[^A-Za-z0-9._-]+/g, '-')}.gguf`;
        entries.push({ path: blob, filename });
        // One GGUF weight set per manifest is enough — extra GGUF layers on
        // the same tag are unusual and would duplicate the row.
        break;
      }
    }
  };
  walk(manifestsRoot);
  return entries;
}

/**
 * One quick-jump place for the console file picker sidebar. Opaque to the
 * UI: any future root is just another `{ id, path, labelKey }` — not a
 * product enum the console has to learn.
 */
export interface FsPlace {
  id: string;
  path: string;
  /** i18n key the console renders as the row label. */
  labelKey: string;
}

/**
 * Present on-disk places the picker can jump to — no GGUF walk. Built-in
 * contributors today: OCR models dir, HuggingFace hub cache, LM Studio,
 * Ollama. Adding a place is appending a row here; the wire shape does not
 * change.
 */
export function listFsPlaces(): FsPlace[] {
  const out: FsPlace[] = [];
  const modelsDir = resolveModelsDir().dir;
  if (dirExists(modelsDir)) {
    out.push({ id: 'models', path: modelsDir, labelKey: 'localModels.pickerModelsDir' });
  }
  const hfRoot = resolveHuggingFaceHubRoot();
  if (hfRoot) {
    out.push({ id: 'huggingface', path: hfRoot, labelKey: 'localModels.importSourceHuggingFace' });
  }
  const lmRoot = resolveLmStudioRoot();
  if (lmRoot) {
    out.push({ id: 'lmstudio', path: lmRoot, labelKey: 'localModels.importSourceLmStudio' });
  }
  const olRoot = resolveOllamaModelsRoot();
  if (olRoot) {
    out.push({ id: 'ollama', path: olRoot, labelKey: 'localModels.importSourceOllama' });
  }
  return out;
}

/** Soft probe for the console's import source switch. */
export function listLibrarySources(): LibrarySourceInfo[] {
  const hfRoot = resolveHuggingFaceHubRoot();
  const lmRoot = resolveLmStudioRoot();
  const olRoot = resolveOllamaModelsRoot();
  return [
    {
      id: 'huggingface',
      ...(hfRoot ? { root: hfRoot } : {}),
      present: hfRoot != null,
      modelCount: hfRoot ? countGgufFiles(hfRoot) : 0,
    },
    {
      id: 'lmstudio',
      ...(lmRoot ? { root: lmRoot } : {}),
      present: lmRoot != null,
      modelCount: lmRoot ? countGgufFiles(lmRoot) : 0,
    },
    {
      id: 'ollama',
      ...(olRoot ? { root: olRoot } : {}),
      present: olRoot != null,
      modelCount: olRoot ? resolveOllamaGgufEntries(olRoot).length : 0,
    },
  ];
}

/**
 * Import every GGUF unit visible under a known library. `path` is refused —
 * the Path source keeps calling `importLocalModels` directly. A root that
 * exists but holds no GGUF is a CLEAN zero-result: the probe already says
 * "found, no models", and a background beat must not raise an error badge on
 * a fresh install (only a missing root or real read failure is an error).
 */
export function importFromLibrary(source: Exclude<LibrarySourceId, 'path'>): ImportLocalResult {
  if (source === 'huggingface') {
    const root = resolveHuggingFaceHubRoot();
    if (!root) return { imported: [], skipped: 0, errors: ['HuggingFace hub cache not found on this machine'] };
    return withoutEmptyTreeError(importLocalModels(root, 'huggingface'), root);
  }
  if (source === 'lmstudio') {
    const root = resolveLmStudioRoot();
    if (!root) return { imported: [], skipped: 0, errors: ['LM Studio library not found on this machine'] };
    return withoutEmptyTreeError(importLocalModels(root, 'lmstudio'), root);
  }
  const root = resolveOllamaModelsRoot();
  if (!root) return { imported: [], skipped: 0, errors: ['Ollama library not found on this machine'] };
  const entries = resolveOllamaGgufEntries(root);
  if (entries.length === 0) return { imported: [], skipped: 0, errors: [] };
  return importLocalModelEntries(entries, 'ollama');
}

/** Fold `importLocalModels`'s "no .gguf files found" into a clean empty run.
 *  Any other error (a read failure, a broken shard group) still surfaces. */
function withoutEmptyTreeError(result: ImportLocalResult, root: string): ImportLocalResult {
  const emptyTree =
    result.imported.length === 0 &&
    result.skipped === 0 &&
    result.errors.length === 1 &&
    result.errors[0] === `${root}: no .gguf files found`;
  return emptyTree ? { imported: [], skipped: 0, errors: [] } : result;
}
