import fs from 'node:fs';
import path from 'node:path';

/**
 * `renameSync` with the house retry policy — the ONLY way a tmp→final atomic persist lands.
 *
 * Why a retry exists at all: on Windows, an antivirus or the search indexer briefly holds a handle
 * on a just-written file, so the rename of a fresh tmp file intermittently fails with EPERM. The
 * window is tens of milliseconds; five attempts with a 10/20/30/40 ms backoff ride through it.
 *
 * Apply this to every persist whose failure surfaces as a user-visible error (config writes, state
 * journals, manifests). Best-effort renames stay bare: a `.corrupt.<ts>` quarantine or a daemon log
 * rotation losing one rename is not a data-loss event.
 */
export function renameWithRetry(src: string, dest: string): void {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (e) {
      lastError = e;
      if (attempt < 4) {
        const until = Date.now() + (attempt + 1) * 10;
        while (Date.now() < until) {}
      }
    }
  }
  throw lastError;
}

/**
 * Write a whole file through the house recipe: tmp in the same directory →
 * `renameWithRetry`. Creates the directory and removes the tmp when the rename
 * fails, so a failed persist leaves neither a stray tmp nor a truncated file.
 *
 * Binary payloads (logo uploads) write verbatim — no encoding is applied.
 *
 * `mode` is best-effort (Windows maps it to read-only); the tmp name carries
 * pid and time so two processes cannot collide on it.
 */
export function writeFileAtomic(file: string, text: string | Uint8Array, opts?: { mode?: number }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    if (typeof text === 'string') fs.writeFileSync(tmp, text, { encoding: 'utf8', ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
    else fs.writeFileSync(tmp, text, opts?.mode !== undefined ? { mode: opts.mode } : undefined);
    renameWithRetry(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // the tmp may never have landed, or the rename may have taken it
    }
    throw error;
  }
}

/**
 * Async sibling for callers that must not spin the event loop (capture media
 * offload): same five attempts and 10/20/30/40 ms backoff, but the wait yields
 * to the timer phase.
 */
export async function renameWithRetryAsync(src: string, dest: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.promises.rename(src, dest);
      return;
    } catch (e) {
      lastError = e;
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 10));
      }
    }
  }
  throw lastError;
}
