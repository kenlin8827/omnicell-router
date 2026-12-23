import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CatalogSourceState } from './types.js';
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * Per-source disk cache under ~/.cache/omnicell-router/ (XDG_CACHE_HOME aware).
 * Reads return even-stale payloads so callers can degrade gracefully offline.
 */

function getCacheDir(): string {
  const xdgCache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(xdgCache, 'omnicell-router');
}

function cachePath(name: string): string {
  return path.join(getCacheDir(), `${name}.json`);
}

export function readCacheFile<T>(name: string): CatalogSourceState<T> | null {
  try {
    const file = cachePath(name);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CatalogSourceState<T>;
    if (!parsed || typeof parsed.fetchedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeCacheFile<T>(name: string, data: T): void {
  try {
    const file = cachePath(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: Date.now(), data }), 'utf8');
    renameWithRetry(tmp, file);
  } catch {
    // best effort
  }
}

/**
 * Drop a cache file written under an OLD name, once its payload has been copied to
 * `newName`. A one-shot read-and-rename would otherwise leave a multi-MB payload
 * nobody can ever read again on every upgraded install (the catalog cache is keyed by
 * the RESOLVED source row id, so a renamed row orphans its old file).
 *
 * The successor must READ BACK as a payload, not merely exist, because `writeCacheFile` is
 * best effort and its failure is swallowed: an unwritable cache directory, or a successor
 * that is a half-written file or a stray directory, leaves `existsSync` true while this
 * build holds nothing readable — and `unlink`ing the orphan then destroys the only copy
 * (Windows `rename` onto a locked or read-only target fails with EPERM, see
 * `utils/atomic-write.ts`). A leftover file costs disk; that costs the offline catalog.
 */
export function retireCacheFile(oldName: string, newName: string): void {
  try {
    if (!readCacheFile(newName)) return;
    fs.rmSync(cachePath(oldName), { force: true });
  } catch {
    // best effort — a leftover file costs disk, never correctness
  }
}
