import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../utils/atomic-write.js';

/**
 * Content-addressed media write, shared by the main-thread store and its
 * write worker so the two can never disagree about layout or dedup.
 *
 * Deduped by `existsSync`: a screenshot resent across 20 turns lands once.
 * Atomic tmp+rename so a crash never leaves a half-written payload under a
 * valid digest name.
 */
export function storeMediaPayload(rootDir: string, raw: Buffer, sha256: string, ext: string): boolean {
  const dir = path.join(rootDir, 'media');
  const name = `${sha256}.${ext}`;
  const fp = path.join(dir, name);
  try {
    if (fs.existsSync(fp)) return true;
    ensureDirSync(dir);
    const tmp = `${fp}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.writeFileSync(tmp, raw);
      renameWithRetry(tmp, fp);
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // tmp already gone
      }
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[snapshot] media store error for ${name}: ${(err as Error).message}`);
    return false;
  }
}

export function ensureDirSync(dir: string): void {
  if (fs.existsSync(dir)) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // the append that follows fails open with a warn
  }
}
