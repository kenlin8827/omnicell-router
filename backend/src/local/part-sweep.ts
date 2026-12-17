/**
 * Reclaim the staged `.part` files an ABANDONED transfer leaves behind.
 *
 * The asset pipeline (`egress-proxy/asset-download`) deliberately KEEPS a
 * partial file when a transfer is cancelled or dropped (ADR-0022): the next
 * click resumes from it instead of re-downloading tens of gigabytes. But that
 * keep is conditional on a RETRY — `PART_TTL_MS` only decides whether a stored
 * prefix may be spliced into a new attempt, and nothing deletes a part whose
 * file is never fetched again. Such a part has no registry row, so neither
 * `removeHfModel` nor the engine uninstall can reach it: it sits in
 * `models/<owner>/<repo>/<file>.part` or `engines/downloads/<asset>.part`
 * forever. This sweep is the missing other half.
 *
 * Two properties make it safe without consulting the downloader's state:
 *
 * - **Age, never a lock.** `withAssetLock` keys differ per caller (the model
 *   store locks the FINAL path, the engine installer locks a directory), so a
 *   lock probe would be wrong for at least one of them. A part whose mtime is
 *   older than the window cannot be mid-transfer — the write stream touches
 *   mtime on every chunk.
 * - **Longer than the resume TTL.** `PART_TTL_MS` is 24 h: a part older than
 *   that is refused by the resume path and the next attempt deletes it anyway
 *   (`cleanupAssetPart` at `resumeFrom === 0`). Sweeping later than the TTL can
 *   never remove a prefix a retry would have used, so the sweep is a reclaimer,
 *   not a policy change.
 *
 * Deletion goes through `cleanupAssetPart`, so the `.part.json` sidecar travels
 * with the file it describes and is never left behind alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cleanupAssetPart } from '../egress-proxy/asset-download.js';
import { engineInstallRoot } from './engines.js';
import { modelsRoot } from './model-store.js';

/**
 * A staged part older than this is reclaimed. Deliberately longer than the
 * 24 h resume TTL: past the TTL the prefix is already unusable, so reclaiming
 * it is never a re-download the operator did not already pay for.
 */
export const ABANDONED_PART_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Boot sweep plus one pass an hour — the same reader-free beat the other
 *  retention sweeps use; a stale part costs nothing while it waits. */
const PART_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The models tree nests `<owner>/<repo>/…`; a ready-made pack adds `pack/`. */
const MAX_WALK_DEPTH = 6;

export interface PartSweepStats {
  removed: number;
  bytes: number;
}

/** Both places the asset pipeline stages a transfer under this gateway. */
export function downloadStageDirs(): string[] {
  return [modelsRoot(), path.join(engineInstallRoot(), 'downloads')];
}

function safeStat(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

/** Every staged part file and its sidecar: `.part`/`.part.json` from the
 *  sequential downloader and `.parallel`/`.parallel.json` from the ranged one
 *  (ADR-0059). The sidecar suffix is matched first so `.part.json` is never
 *  mistaken for a part. */
function collectParts(dir: string, depth: number, parts: string[], sidecars: string[]): void {
  if (depth > MAX_WALK_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectParts(abs, depth + 1, parts, sidecars);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.part.json') || entry.name.endsWith('.parallel.json')) sidecars.push(abs);
    else if (entry.name.endsWith('.part') || entry.name.endsWith('.parallel')) parts.push(abs);
  }
}

/**
 * Delete staged parts under `dirs` older than `maxAgeMs`, plus the sidecars
 * whose part is already gone (an orphan validator would make the next attempt
 * look like a resume). Never throws: an unreadable directory is skipped, since
 * a reclaimer must not break boot.
 */
export function sweepAbandonedParts(opts: {
  dirs?: string[];
  now?: number;
  maxAgeMs?: number;
} = {}): PartSweepStats {
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? ABANDONED_PART_AGE_MS;
  const stats: PartSweepStats = { removed: 0, bytes: 0 };
  partBytesCache.clear();
  for (const dir of opts.dirs ?? downloadStageDirs()) {
    const parts: string[] = [];
    const sidecars: string[] = [];
    collectParts(dir, 0, parts, sidecars);
    for (const part of parts) {
      const stat = safeStat(part);
      if (!stat || now - stat.mtimeMs <= maxAgeMs) continue;
      stats.bytes += stat.size;
      stats.removed += 1;
      cleanupAssetPart(part);
    }
    for (const sidecar of sidecars) {
      // The part it described is gone (a finished rename, a manual delete, or
      // the pass above): the validator alone can only mislead a retry.
      if (safeStat(sidecar.slice(0, -'.json'.length))) continue;
      const stat = safeStat(sidecar);
      if (!stat || now - stat.mtimeMs <= maxAgeMs) continue;
      try {
        fs.rmSync(sidecar, { force: true });
      } catch {
        // Nothing to reclaim.
      }
    }
  }
  return stats;
}

/** Staged bytes under `dirs` — what the sweep below would eventually reclaim. */
export function partBytesIn(dirs: string[]): number {
  let total = 0;
  for (const dir of dirs) {
    const parts: string[] = [];
    collectParts(dir, 0, parts, []);
    for (const part of parts) {
      const stat = safeStat(part);
      if (stat) total += stat.size;
    }
  }
  return total;
}

/**
 * The console polls `/models` and `/engines` every few seconds; each read used
 * to re-walk the whole models tree just for this display-only figure. A short
 * TTL keeps it cheap; the sweep and a finished transfer reset it.
 */
const PART_BYTES_TTL_MS = 15_000;
const partBytesCache = new Map<string, { at: number; total: number }>();

function cachedPartBytes(dir: string): number {
  const hit = partBytesCache.get(dir);
  if (hit && Date.now() - hit.at < PART_BYTES_TTL_MS) return hit.total;
  const total = partBytesIn([dir]);
  partBytesCache.set(dir, { at: Date.now(), total });
  return total;
}

export function invalidatePartBytes(): void {
  partBytesCache.clear();
}

/** Unfinished downloads staged inside the models tree (the market's card). */
export function modelPartBytes(): number {
  return cachedPartBytes(modelsRoot());
}

/** Engine archives staged under `engines/downloads` (the engines card). */
export function engineDownloadPartBytes(): number {
  return cachedPartBytes(path.join(engineInstallRoot(), 'downloads'));
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Boot pass plus the hourly beat; idempotent so a second registration (tests,
 *  a re-mounted router) does not stack timers. */
export function startAbandonedPartSweep(): void {
  sweepAbandonedParts();
  if (timer) return;
  timer = setInterval(() => {
    sweepAbandonedParts();
  }, PART_SWEEP_INTERVAL_MS);
  timer.unref?.();
}
