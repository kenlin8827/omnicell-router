/**
 * Opt-in background import from known on-disk model libraries (ADR-0043).
 *
 * The console's import dialog is the explicit, one-shot surface; this module
 * is the same discovery path on a timer, for operators who want new GGUF
 * files to appear without clicking Import. The rules are deliberately narrow:
 *
 * - Only sources the operator switched ON are scanned, read from
 *   `local-settings.json` on every beat (no restart, no cached copy).
 * - Registration is ADD-ONLY. A file the other tool deleted leaves its row in
 *   place — the row may carry the operator's name/profile/enabled state, and a
 *   temporary unmount must not mass-delete registry entries.
 * - Nothing is copied; rows keep pointing at the library file. Provenance is
 *   the import source, stamped by the same helper the dialog uses.
 * - Sources are serialized by one `running` flag: a beat that lands while a
 *   scan is in flight is skipped, and a manual Sync Now answers "already
 *   running" instead of stacking walks.
 *
 * The walk itself is synchronous (the registry write API is), so the interval
 * is a background convenience, never part of the request path. Every scan
 * reuses the import walk's bounds (depth ≤ 4, 200 GGUF files).
 */
import {
  importFromLibrary,
  resolveHuggingFaceHubRoot,
  resolveLmStudioRoot,
  resolveOllamaModelsRoot,
} from './library-import.js';
import {
  resolveLibrarySyncSources,
  type LibrarySyncSourceId,
} from './settings.js';
import { requestPoolRefresh } from '../providers/pool-refresh.js';

/** How often enabled sources are rescanned. */
export const LIBRARY_SYNC_INTERVAL_MS = 10 * 60 * 1000;
/** Let boot finish (routes, registry, listener) before the first cache walk. */
const LIBRARY_SYNC_BOOT_DELAY_MS = 5 * 1000;

export interface LibrarySyncSourceResult {
  /** When this source was last scanned (ms epoch). */
  at: number;
  imported: number;
  skipped: number;
  errors: string[];
}

export interface LibrarySyncState {
  running: boolean;
  lastRunAt: number | null;
  lastRunMs: number | null;
  /** Last result per source; absent = never scanned in this process. */
  sources: Partial<Record<LibrarySyncSourceId, LibrarySyncSourceResult>>;
}

const state: LibrarySyncState = {
  running: false,
  lastRunAt: null,
  lastRunMs: null,
  sources: {},
};

let timer: ReturnType<typeof setInterval> | undefined;

/** The filesystem root an import source resolves to, or null when the product
 *  is not present on this machine. Ollama's root may exist with no GGUF
 *  manifests; the importer reports that case as an ordinary result. */
function rootFor(source: LibrarySyncSourceId): string | null {
  if (source === 'huggingface') return resolveHuggingFaceHubRoot();
  if (source === 'lmstudio') return resolveLmStudioRoot();
  return resolveOllamaModelsRoot();
}

function snapshot(): LibrarySyncState {
  return {
    running: state.running,
    lastRunAt: state.lastRunAt,
    lastRunMs: state.lastRunMs,
    sources: Object.fromEntries(
      Object.entries(state.sources).map(([source, result]) => [
        source,
        result ? { ...result, errors: [...result.errors] } : result,
      ])
    ) as LibrarySyncState['sources'],
  };
}

/** The last completed run's state, safe to serialize. */
export function librarySyncState(): LibrarySyncState {
  return snapshot();
}

/**
 * Scan every named source once. A source that is not present is recorded as
 * a zero-result scan (the console already shows the library as missing), not
 * as an error. Returns the state after the run; a call made while another run
 * is in flight returns the current state unchanged.
 */
export function syncLibraries(sources: readonly LibrarySyncSourceId[]): LibrarySyncState {
  if (state.running) return snapshot();
  const scanned = [...new Set(sources)].filter(
    (source): source is LibrarySyncSourceId => source === 'huggingface' || source === 'lmstudio' || source === 'ollama'
  );
  if (scanned.length === 0) return snapshot();

  state.running = true;
  const started = Date.now();
  let added = 0;
  try {
    for (const source of scanned) {
      const at = Date.now();
      if (!rootFor(source)) {
        state.sources[source] = { at, imported: 0, skipped: 0, errors: [] };
        continue;
      }
      try {
        const result = importFromLibrary(source);
        state.sources[source] = {
          at,
          imported: result.imported.length,
          skipped: result.skipped,
          errors: result.errors,
        };
        added += result.imported.length;
      } catch (err) {
        state.sources[source] = {
          at,
          imported: 0,
          skipped: 0,
          errors: [err instanceof Error ? err.message : String(err)],
        };
      }
    }
    state.lastRunAt = Date.now();
    state.lastRunMs = state.lastRunAt - started;
  } finally {
    state.running = false;
  }

  if (added > 0) {
    // New rows are new routable `local/<name>` ids (ADR-0044 §6) — resync the
    // pool now instead of at the next restart.
    requestPoolRefresh();
    console.log(`[OCR] library sync: ${added} new model(s) from ${scanned.join(', ')}`);
  }
  return snapshot();
}

/** Start the boot pass and the periodic beat. Idempotent (tests, a re-mounted
 *  router) and unref'd so the gateway's lifetime never depends on it. */
export function startLibrarySync(): void {
  if (timer) return;
  const run = (): void => {
    const sources = resolveLibrarySyncSources();
    if (sources.length === 0) return;
    syncLibraries(sources);
  };
  const boot = setTimeout(run, LIBRARY_SYNC_BOOT_DELAY_MS);
  boot.unref?.();
  timer = setInterval(run, LIBRARY_SYNC_INTERVAL_MS);
  timer.unref?.();
}
