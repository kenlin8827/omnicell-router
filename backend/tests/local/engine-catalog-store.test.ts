/**
 * ADR-0056: the engine catalog is a stale-while-revalidate snapshot, not a
 * button-triggered reread. These cases pin the store's contract — seed vs
 * snapshot, single-flight, stale-beats-empty, failure containment, snapshot
 * persistence and seed invalidation — because a regression here is silent:
 * the console keeps rendering a table, it is simply no longer the table the
 * engine verified.
 */
import '../helpers/sandbox-home.js';
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import {
  catalogMetaFor,
  effectiveCatalog,
  noteCatalogRead,
  refreshCatalogNow,
  resetEngineCatalogStore,
} from '../../src/local/engine-catalog-store.js';
import type { EngineCatalog } from '../../src/local/engine-runtime.js';
import type { EngineDef } from '../../src/local/engines.js';

const table = (version: string, repo: string, sha: string): EngineCatalog => ({
  version,
  families: [{
    id: 'family',
    title: 'Family',
    by: 'test',
    layout: { kind: 'gguf-inplace' },
    models: [{
      id: 'Q2_0',
      about: 'test row',
      repo,
      revision: 'a'.repeat(40),
      files: [{ path: 'w.gguf', size: 16, sha256: sha }],
      anchor: 'w.gguf',
      downloadBytes: 16,
    }],
  }],
});

const SEED = table('seed', 'author/seed-repo', '1'.repeat(64));

interface RefreshBehavior {
  readonly seed: EngineCatalog;
  readonly refresh?: (signal?: AbortSignal) => Promise<EngineCatalog | null>;
  readonly calls?: { count: number };
}

const fakeEngine = (id: string, behavior: RefreshBehavior): EngineDef => ({
  id,
  runtime: {
    catalog: () => behavior.seed,
    ...(behavior.refresh
      ? {
        catalogRefresh: async ({ signal }: { signal?: AbortSignal }) => {
          if (behavior.calls) behavior.calls.count += 1;
          return behavior.refresh!(signal);
        },
      }
      : {}),
  },
}) as unknown as EngineDef;

const snapshotPath = (id: string) => path.join(getOcrHomeDir(), 'engines', 'catalogs', `${id}.json`);

afterAll(() => resetEngineCatalogStore());

describe('engine catalog store (ADR-0056)', () => {
  test('serves the seed with no snapshot; meta says so', () => {
    const engine = fakeEngine('swr-seed-only', { seed: SEED });
    resetEngineCatalogStore();
    expect(effectiveCatalog(engine)).toBe(SEED);
    const meta = catalogMetaFor(engine);
    expect(meta).not.toBeNull();
    expect(meta!.source).toBe('seed');
    expect(meta!.generatedAt).toBeNull();
    expect(meta!.stale).toBe(true);
    expect(meta!.refreshing).toBe(false);
    expect(meta!.lastError).toBeNull();
    // No refresh hook = nothing can ever change: an explicit refresh is a
    // plain read, never a fabricated pass.
    expect(refreshCatalogNow(engine)).resolves.toBe(SEED);
  });

  test('a successful pass hot-swaps the served table and persists it', async () => {
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    let calls = 0;
    const engine = fakeEngine('swr-success', { seed: SEED, calls: { count: 0 }, refresh: async () => { calls += 1; return fresh; } });
    resetEngineCatalogStore();
    expect(effectiveCatalog(engine)).toBe(SEED);
    expect(await refreshCatalogNow(engine)).toBe(fresh);
    expect(calls).toBe(1);
    expect(effectiveCatalog(engine)).toBe(fresh);
    const meta = catalogMetaFor(engine)!;
    expect(meta.source).toBe('snapshot');
    expect(meta.stale).toBe(false);
    expect(meta.lastError).toBeNull();
    expect(typeof meta.generatedAt).toBe('number');
    const persisted = JSON.parse(fs.readFileSync(snapshotPath('swr-success'), 'utf8'));
    expect(persisted.engineId).toBe('swr-success');
    expect(persisted.catalog.version).toBe('live');
  });

  test('the snapshot survives a store reset (a gateway restart)', async () => {
    resetEngineCatalogStore();
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const runtime = { catalog: () => SEED, catalogRefresh: async () => fresh };
    const engine = { id: 'swr-success', runtime } as unknown as EngineDef;
    const served = effectiveCatalog(engine);
    expect(served).not.toBe(SEED);
    expect(served!.version).toBe('live');
    expect(catalogMetaFor(engine)!.source).toBe('snapshot');
  });

  test('a failed pass keeps the previous table and records the error', async () => {
    resetEngineCatalogStore();
    let mode: 'ok' | 'throw' | 'empty' = 'ok';
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const engine = fakeEngine('swr-failure', {
      seed: SEED,
      refresh: async () => {
        if (mode === 'throw') throw new Error('hub unreachable');
        if (mode === 'empty') return { families: [] };
        return fresh;
      },
    });
    await refreshCatalogNow(engine);
    expect(effectiveCatalog(engine)).toBe(fresh);

    mode = 'throw';
    expect(await refreshCatalogNow(engine)).toBeNull();
    expect(effectiveCatalog(engine)).toBe(fresh);
    expect(catalogMetaFor(engine)!.lastError).toBe('hub unreachable');

    // An empty table is "no usable table", not "the engine now has none".
    mode = 'empty';
    expect(await refreshCatalogNow(engine)).toBeNull();
    expect(effectiveCatalog(engine)).toBe(fresh);
    expect(catalogMetaFor(engine)!.lastError).toContain('no usable table');

    // A structurally broken refresh answer (a row a download could never pin)
    // is rejected the same way.
    mode = 'ok';
    const broken = table('broken', 'author/broken', '3'.repeat(64));
    delete (broken.families[0]!.models[0]!.files[0] as { sha256?: string }).sha256;
    const engine2 = fakeEngine('swr-broken', { seed: SEED, refresh: async () => broken });
    expect(await refreshCatalogNow(engine2)).toBeNull();
    expect(effectiveCatalog(engine2)).toBe(SEED);
  });

  test('concurrent reads share ONE pass (single-flight)', async () => {
    resetEngineCatalogStore();
    let count = 0;
    let release!: (value: EngineCatalog) => void;
    const gate = new Promise<EngineCatalog>((resolve) => { release = resolve; });
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const engine = fakeEngine('swr-flight', { seed: SEED, refresh: async () => { count += 1; return gate; } });
    const a = refreshCatalogNow(engine);
    const b = refreshCatalogNow(engine);
    release(fresh);
    expect(await a).toBe(fresh);
    expect(await b).toBe(fresh);
    expect(count).toBe(1);
  });

  test('noteCatalogRead starts a background pass on a stale table, then backs off after a failure', async () => {
    resetEngineCatalogStore();
    const calls = { count: 0 };
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const engine = fakeEngine('swr-auto', { seed: SEED, calls, refresh: async () => fresh });
    // The kick is fire-and-forget; an explicit refresh joins the same pass.
    noteCatalogRead(engine);
    expect(await refreshCatalogNow(engine)).toBe(fresh);
    expect(calls.count).toBe(1);
    expect(effectiveCatalog(engine)).toBe(fresh);

    // Fresh snapshot: a read kicks nothing.
    noteCatalogRead(engine);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.count).toBe(1);

    // A failure starts the retry window: reads do not re-dial every time.
    resetEngineCatalogStore();
    const failing = { count: 0 };
    const engine2 = fakeEngine('swr-auto-fail', { seed: SEED, calls: failing, refresh: async () => { throw new Error('offline'); } });
    noteCatalogRead(engine2);
    expect(await refreshCatalogNow(engine2)).toBeNull();
    expect(failing.count).toBe(1);
    noteCatalogRead(engine2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(failing.count).toBe(1);
    expect(catalogMetaFor(engine2)!.lastError).toBe('offline');
  });

  test('a changed seed object (plugin reload) discards a snapshot refined from the old one', async () => {
    resetEngineCatalogStore();
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const engine = fakeEngine('swr-reload', { seed: SEED, refresh: async () => fresh });
    await refreshCatalogNow(engine);
    expect(effectiveCatalog(engine)).toBe(fresh);
    // The same engine id re-registered with a DIFFERENT committed table: the
    // old snapshot must not keep describing the old skeleton.
    const reseeded = table('seed-2', 'author/seed-repo', '4'.repeat(64));
    const reloaded = fakeEngine('swr-reload', { seed: reseeded });
    expect(effectiveCatalog(reloaded)).toBe(reseeded);
    expect(catalogMetaFor(reloaded)!.source).toBe('seed');
  });

  test('refresh succeeds when runtime.catalog() returns a fresh equal object on every call', async () => {
    resetEngineCatalogStore();
    const fresh = table('live', 'author/live-repo', '2'.repeat(64));
    const base = fakeEngine('swr-fresh-obj', { seed: SEED, refresh: async () => fresh });
    const engine: EngineDef = {
      ...base,
      runtime: {
        ...base.runtime!,
        catalog: () => table('seed', 'author/seed-repo', '1'.repeat(64)),
      },
    };
    expect(await refreshCatalogNow(engine)).toBe(fresh);
    expect(effectiveCatalog(engine)).toBe(fresh);
    expect(catalogMetaFor(engine)!.source).toBe('snapshot');
  });
});
