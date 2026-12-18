import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import {
  ENGINE_CATALOG_RETRY_MS,
  ENGINE_CATALOG_REFRESH_TIMEOUT_MS,
  ENGINE_CATALOG_TTL_MS,
} from '../config/defaults.js';
import type { EngineCatalog } from './engine-runtime.js';
import type { EngineDef } from './engines.js';

/**
 * Engine model catalogs, stale-while-revalidate (ADR-0056).
 *
 * An engine ships a committed catalog table (`runtime.catalog()`) — the seed —
 * and MAY declare a `catalogRefresh()` hook that revalidates it against the
 * engine's upstream sources. This module is the ONE place that decides which
 * of the two an engine currently serves:
 *
 *   effectiveCatalog(engine) = persisted snapshot ?? committed seed
 *
 * A console read of a stale catalog (`noteCatalogRead`) fires a BACKGROUND
 * refresh — at most one pass in flight per engine, never on the read's own
 * latency. A successful pass hot-swaps the snapshot (in memory + persisted
 * atomically under `<ocrHome>/engines/catalogs/`); a failed pass keeps the
 * previous catalog serving and records `lastError` for the console line.
 * Stale beats empty: the catalog is never emptied, never downgraded by a
 * failure, and an offline box keeps working from its last good snapshot.
 *
 * Snapshots carry the fingerprint of the seed they refined, so a plugin
 * update that changes the committed skeleton discards a stale snapshot
 * instead of serving rows for a table that no longer exists.
 */

export interface EngineCatalogMeta {
  source: 'seed' | 'snapshot';
  generatedAt: number | null;
  stale: boolean;
  refreshing: boolean;
  lastError: string | null;
}

interface CatalogSnapshot {
  seed: string;
  generatedAt: number;
  catalog: EngineCatalog;
}

interface CatalogState {
  loaded: boolean;
  seedRef: EngineCatalog | null;
  snapshot: CatalogSnapshot | null;
  lastError: string | null;
  lastAttemptAt: number | null;
  inflight: Promise<EngineCatalog | null> | null;
}

const states = new Map<string, CatalogState>();

function stateFor(engineId: string): CatalogState {
  let state = states.get(engineId);
  if (!state) {
    state = { loaded: false, seedRef: null, snapshot: null, lastError: null, lastAttemptAt: null, inflight: null };
    states.set(engineId, state);
  }
  return state;
}

const seedPrints = new WeakMap<EngineCatalog, string>();

function seedFingerprint(seed: EngineCatalog): string {
  const cached = seedPrints.get(seed);
  if (cached) return cached;
  const print = createHash('sha256').update(JSON.stringify(seed)).digest('hex');
  seedPrints.set(seed, print);
  return print;
}

function snapshotFile(engineId: string): string {
  const safe = engineId.replace(/[^\w.-]/g, '_');
  return path.join(getOcrHomeDir(), 'engines', 'catalogs', `${safe}.json`);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * Keep a snapshot only when every row still carries the pins a download
 * needs. The snapshot lives on disk across boots — a hand-edited or truncated
 * file must answer "not a catalog" instead of feeding a malformed row to the
 * installer.
 */
function sanitizeCatalog(raw: unknown): EngineCatalog | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const table = raw as { families?: unknown };
  if (!Array.isArray(table.families) || table.families.length === 0) return null;
  for (const family of table.families) {
    if (!family || typeof family !== 'object') return null;
    const f = family as Record<string, unknown>;
    if (!isText(f.id) || !isText(f.title) || !f.layout || typeof f.layout !== 'object') return null;
    if (!Array.isArray(f.models) || f.models.length === 0) return null;
    for (const model of f.models) {
      if (!model || typeof model !== 'object') return null;
      const m = model as Record<string, unknown>;
      if (!isText(m.id) || !isText(m.repo) || !isSize(m.downloadBytes)) return null;
      if (!Array.isArray(m.files) || m.files.length === 0) return null;
      for (const file of m.files) {
        if (!file || typeof file !== 'object') return null;
        const e = file as Record<string, unknown>;
        if (!isText(e.path) || !isSize(e.size) || !isText(e.sha256)) return null;
      }
      if (m.tokenizer != null) {
        if (typeof m.tokenizer !== 'object') return null;
        const tok = m.tokenizer as Record<string, unknown>;
        if (!isText(tok.repo) || !isText(tok.path) || !isSize(tok.size) || !isText(tok.sha256)) {
          return null;
        }
      }
      if (m.mmproj != null) {
        if (typeof m.mmproj !== 'object') return null;
        const mm = m.mmproj as Record<string, unknown>;
        if (!isText(mm.path)) return null;
        if (mm.size != null && !isSize(mm.size)) return null;
        if (mm.sha256 != null && !isText(mm.sha256)) return null;
        if (mm.repo != null && !isText(mm.repo)) return null;
        if (mm.revision != null && !isText(mm.revision)) return null;
      }
    }
  }
  return raw as EngineCatalog;
}

function seedOf(engine: EngineDef): EngineCatalog | null {
  return engine.runtime?.catalog ? engine.runtime.catalog() : null;
}

function loadSnapshot(engine: EngineDef): CatalogSnapshot | null {
  let text: string;
  try {
    text = fs.readFileSync(snapshotFile(engine.id), 'utf-8');
  } catch {
    return null;
  }
  let record: { engineId?: unknown; seed?: unknown; generatedAt?: unknown; catalog?: unknown };
  try {
    record = JSON.parse(text);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object' || record.engineId !== engine.id) return null;
  const seed = seedOf(engine);
  if (!seed || typeof record.seed !== 'string' || record.seed !== seedFingerprint(seed)) return null;
  if (typeof record.generatedAt !== 'number' || !Number.isFinite(record.generatedAt)) return null;
  const catalog = sanitizeCatalog(record.catalog);
  if (!catalog) return null;
  return { seed: record.seed, generatedAt: record.generatedAt, catalog };
}

function loadedState(engine: EngineDef): CatalogState {
  const state = stateFor(engine.id);
  if (!state.loaded) {
    state.loaded = true;
    state.seedRef = seedOf(engine);
    state.snapshot = loadSnapshot(engine);
  } else {
    // A plugin reload can re-register the SAME engine id with a new committed
    // table without a process restart; a snapshot refined from the old seed
    // must fall away the moment the seed object changes (the fingerprint
    // comparison is memoised by object, so this stays a reference check).
    const seed = seedOf(engine);
    if (seed !== state.seedRef) {
      state.seedRef = seed;
      if (state.snapshot && (!seed || state.snapshot.seed !== seedFingerprint(seed))) {
        state.snapshot = null;
      }
    }
  }
  return state;
}

function persistSnapshot(engineId: string, snapshot: CatalogSnapshot): void {
  try {
    const file = snapshotFile(engineId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ engineId, ...snapshot }));
    renameWithRetry(tmp, file);
  } catch {
    // A cache write that fails never costs the in-memory refresh.
  }
}

function isStale(snapshot: CatalogSnapshot | null): boolean {
  return !snapshot || Date.now() - snapshot.generatedAt > ENGINE_CATALOG_TTL_MS;
}

/**
 * The catalog every consumer resolves against — routes, engine posture
 * helpers, model scanning and the Hub compatibility probe all read THIS, so
 * a hot-swapped snapshot takes effect everywhere at once.
 */
export function effectiveCatalog(engine: EngineDef): EngineCatalog | null {
  if (!engine.runtime?.catalog && !engine.runtime?.catalogRefresh) return null;
  const state = loadedState(engine);
  return state.snapshot?.catalog ?? seedOf(engine);
}

/** Lightweight version stamp for cache keys depending on an engine's catalog. */
export function catalogVersionFor(engine: EngineDef): string {
  if (!engine.runtime?.catalog && !engine.runtime?.catalogRefresh) return 'none';
  const state = loadedState(engine);
  if (state.snapshot) return `s:${state.snapshot.generatedAt}`;
  const seed = seedOf(engine);
  return seed ? `d:${seedFingerprint(seed).slice(0, 12)}` : 'none';
}

export function catalogMetaFor(engine: EngineDef): EngineCatalogMeta | null {
  const seed = seedOf(engine);
  if (!seed) return null;
  const state = loadedState(engine);
  return {
    source: state.snapshot ? 'snapshot' : 'seed',
    generatedAt: state.snapshot?.generatedAt ?? null,
    stale: isStale(state.snapshot),
    refreshing: state.inflight !== null,
    lastError: state.lastError,
  };
}

function startRefresh(engine: EngineDef, state: CatalogState): Promise<EngineCatalog | null> {
  const runtime = engine.runtime;
  if (!runtime?.catalogRefresh) return Promise.resolve(effectiveCatalog(engine));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ENGINE_CATALOG_REFRESH_TIMEOUT_MS);
  state.lastAttemptAt = Date.now();
  const initialSeed = seedOf(engine);
  const initialSeedFp = initialSeed ? seedFingerprint(initialSeed) : '';
  const run = (async (): Promise<EngineCatalog | null> => {
    try {
      const fresh = await runtime.catalogRefresh!({ signal: controller.signal });
      const catalog = fresh ? sanitizeCatalog(fresh) : null;
      if (!catalog) throw new Error('catalog refresh answered no usable table');
      const currentSeed = seedOf(engine);
      const currentSeedFp = currentSeed ? seedFingerprint(currentSeed) : '';
      if (currentSeedFp !== initialSeedFp) {
        // Plugin reloaded with a new committed seed while this refresh was in flight;
        // do not stamp the superseded refresh onto the new seed.
        return null;
      }
      const snapshot: CatalogSnapshot = {
        seed: currentSeedFp,
        generatedAt: Date.now(),
        catalog,
      };
      state.snapshot = snapshot;
      state.lastError = null;
      persistSnapshot(engine.id, snapshot);
      return catalog;
    } catch (err) {
      state.lastError = controller.signal.aborted
        ? `refresh timed out after ${ENGINE_CATALOG_REFRESH_TIMEOUT_MS} ms`
        : err instanceof Error
          ? err.message
          : String(err);
      return null;
    } finally {
      clearTimeout(timer);
      state.inflight = null;
    }
  })();
  state.inflight = run;
  return run;
}

/**
 * A console read of this engine's catalog. Fires nothing on a fresh snapshot,
 * joins an in-flight pass, and otherwise starts ONE background pass — after a
 * failed pass, not again until the retry window has passed.
 */
export function noteCatalogRead(engine: EngineDef): void {
  if (!engine.runtime?.catalogRefresh) return;
  const state = loadedState(engine);
  if (state.inflight || !isStale(state.snapshot)) return;
  if (state.lastError && Date.now() - (state.lastAttemptAt ?? 0) < ENGINE_CATALOG_RETRY_MS) return;
  void startRefresh(engine, state);
}

/**
 * The console's explicit refresh (`?refresh=1`): ALWAYS runs a pass and awaits
 * it. On failure the previous catalog keeps serving and the caller reads
 * `lastError` from `catalogMetaFor`.
 */
export async function refreshCatalogNow(engine: EngineDef): Promise<EngineCatalog | null> {
  const state = loadedState(engine);
  if (state.inflight) return state.inflight;
  return startRefresh(engine, state);
}

/** Test hook: forget every in-memory state (loaded snapshots come back from disk). */
export function resetEngineCatalogStore(): void {
  states.clear();
}
