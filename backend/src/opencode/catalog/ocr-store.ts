import fs from 'node:fs';
import path from 'node:path';
import type { CatalogProviderRecord } from './types.js';
import { getEnvPaths } from '../../config/env.js';
import { renameWithRetry } from '../../utils/atomic-write.js';

/**
 * Static OCR catalog store (<env.catalog>/ocr.json — default env binds to
 * ~/.omnicell-router/catalog/ocr.json).
 *
 * This is the LOCAL DATABASE of the catalog: the full aggregated view
 * (catalogRepository.list()) materialized to disk. The repository loads this
 * file at boot when its signature matches, and rewrites it whenever the
 * aggregation is rebuilt (source sync, config/defs-file changes).
 * Writes are atomic (tmp + rename), mirroring cache.ts.
 */

export interface OcrCatalogStore {
  /** Bump to invalidate every on-disk snapshot when the aggregation semantics
   *  change in code (the signature only covers defs/config mtimes + source
   *  defs + locked ids — code-level changes cannot drift it). Monotonic only —
   *  never reuse or step back: 1–5 are burned (2 was the pre-rename snapshot
   *  with `builtin` source ids; 3 the custom-store 'custom' source, retired
   *  when model books unified into providers.json; 4 still stored SDK package
   *  strings in the `npm` slot; 5 stored singular protocol ids under `npm`).
   *  Version 6 stores `protocols: string[]` (ADR-0010). A stale 1–5 file stays
   *  invalid forever. */
  version: 6;
  /** aggregation signature — defs/config.yaml mtimes + source defs + locked ids */
  sig: string;
  /** when this snapshot was aggregated (epoch ms) */
  builtAt: number;
  providers: CatalogProviderRecord[];
}

export function getOcrStorePath(): string {
  const override = process.env.OCR_CATALOG_PATH;
  if (override) return override;
  return path.join(getEnvPaths().catalogDir, 'ocr.json');
}

export function readOcrStore(): OcrCatalogStore | null {
  try {
    const file = getOcrStorePath();
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as OcrCatalogStore;
    if (parsed?.version !== 6) return null;
    if (typeof parsed.sig !== 'string' || typeof parsed.builtAt !== 'number') return null;
    if (!Array.isArray(parsed.providers)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeOcrStore(sig: string, providers: CatalogProviderRecord[]): void {
  try {
    const file = getOcrStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const store: OcrCatalogStore = { version: 6, sig, builtAt: Date.now(), providers };
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    renameWithRetry(tmp, file);
  } catch {
    // best effort — the in-memory copy still serves; next rebuild retries
  }
}
