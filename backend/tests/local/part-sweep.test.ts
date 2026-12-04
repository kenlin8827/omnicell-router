/**
 * An interrupted download keeps its `.part` so the next click resumes
 * (ADR-0022). Nothing, however, reclaims a part whose model is never fetched
 * again — it has no registry row, so neither the model delete nor the engine
 * uninstall can reach it. `sweepAbandonedParts` is that missing half, and the
 * boundaries pinned here are the ones that make it safe: the age window (never
 * shorter than the resume TTL), the sidecar travelling with its part, and the
 * orphan sidecar a finished rename leaves behind.
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { modelsRoot } from '../../src/local/model-store.js';
import { ABANDONED_PART_AGE_MS, partBytesIn, sweepAbandonedParts } from '../../src/local/part-sweep.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A staging directory under the REAL models root, so the walk sees the
 *  production nesting (`<repo>/<sub>/<file>.part`). */
function stagingDir(name: string): string {
  const dir = path.join(modelsRoot(), 'part-sweep-test', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeStaged(dir: string, name: string, bytes: number, ageMs: number): string {
  const part = path.join(dir, name);
  fs.mkdirSync(path.dirname(part), { recursive: true });
  fs.writeFileSync(part, 'x'.repeat(bytes));
  fs.writeFileSync(`${part}.json`, '{"url":"https://example.invalid/a"}');
  const at = (Date.now() - ageMs) / 1000;
  fs.utimesSync(part, at, at);
  fs.utimesSync(`${part}.json`, at, at);
  return part;
}

describe('sweepAbandonedParts', () => {
  test('reclaims a part past the window together with its sidecar', () => {
    const dir = stagingDir('abandoned');
    const part = writeStaged(dir, 'Model-Q4_K_M.gguf.part', 128, ABANDONED_PART_AGE_MS + DAY_MS);
    const stats = sweepAbandonedParts({ dirs: [dir] });
    expect(stats.removed).toBe(1);
    expect(stats.bytes).toBe(128);
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(`${part}.json`)).toBe(false);
  });

  test('keeps a part inside the window — it is resumable', () => {
    const dir = stagingDir('fresh');
    const part = writeStaged(dir, 'Model-Q5_K_M.gguf.part', 64, ABANDONED_PART_AGE_MS - DAY_MS);
    expect(sweepAbandonedParts({ dirs: [dir] })).toEqual({ removed: 0, bytes: 0 });
    expect(fs.existsSync(part)).toBe(true);
    expect(fs.existsSync(`${part}.json`)).toBe(true);
  });

  test('an orphan sidecar goes once it is stale, and stays while fresh', () => {
    const dir = stagingDir('orphan-sidecar');
    // The part was renamed into place: only the validator is left behind.
    const stale = path.join(dir, 'stale.gguf.part.json');
    const fresh = path.join(dir, 'fresh.gguf.part.json');
    fs.writeFileSync(stale, '{}');
    fs.writeFileSync(fresh, '{}');
    const old = (Date.now() - ABANDONED_PART_AGE_MS - DAY_MS) / 1000;
    fs.utimesSync(stale, old, old);
    sweepAbandonedParts({ dirs: [dir] });
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  test('never touches a finished model or its verification mark', () => {
    const dir = stagingDir('finished');
    const model = path.join(dir, 'Model.gguf');
    fs.writeFileSync(model, 'weights');
    fs.writeFileSync(`${model}.sha256`, 'abc\n');
    const old = (Date.now() - ABANDONED_PART_AGE_MS - DAY_MS) / 1000;
    fs.utimesSync(model, old, old);
    fs.utimesSync(`${model}.sha256`, old, old);
    sweepAbandonedParts({ dirs: [dir] });
    expect(fs.existsSync(model)).toBe(true);
    expect(fs.existsSync(`${model}.sha256`)).toBe(true);
  });

  test('a missing staging directory is a no-op, not a throw', () => {
    const missing = path.join(modelsRoot(), 'part-sweep-test', 'never-existed');
    expect(sweepAbandonedParts({ dirs: [missing] })).toEqual({ removed: 0, bytes: 0 });
  });

  test('partBytesIn reports what the sweep would reclaim', () => {
    const dir = stagingDir('bytes');
    writeStaged(dir, 'a.gguf.part', 10, DAY_MS);
    writeStaged(dir, 'b.gguf.part', 32, 30 * DAY_MS);
    expect(partBytesIn([dir])).toBe(42);
  });
});
