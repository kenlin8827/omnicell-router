import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore, openJsonStore } from '../../src/kv/json-store.js';

/**
 * L1 document store (ADR-0061).
 *
 * Contracts under test — the ones the migrated stores depend on:
 *   A. load() never throws: absent file → `absent`, unparseable / malformed →
 *      `corrupt`, valid → `ok`.
 *   B. write() is atomic (no tmp left behind), 0600, and quarantines a corrupt
 *      document aside BEFORE the first write can clobber it.
 *   C. a persist failure never reaches the caller (unless the store opted in),
 *      cleans up its tmp file, and re-arms the pending snapshot so the next
 *      flush retries.
 *   D. debounced saves coalesce and read the caller's latest state at flush.
 */

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-kv-json-'));
  file = path.join(dir, 'doc.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (): { version: number; data: string } => JSON.parse(fs.readFileSync(file, 'utf8'));
const validate = (parsed: unknown): { version: number; data: string } | null => {
  const doc = parsed as { version?: unknown; data?: unknown };
  if (doc?.version !== 1 || typeof doc.data !== 'string') return null;
  return { version: 1, data: doc.data };
};

describe('JsonStore — load', () => {
  it('reports an absent file without creating it', () => {
    const store = openJsonStore({ filePath: file });
    expect(store.load(validate)).toEqual({ status: 'absent' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reports unparseable content as corrupt and creates nothing', () => {
    fs.writeFileSync(file, '{not json', 'utf8');
    const store = openJsonStore({ filePath: file });
    expect(store.load(validate)).toEqual({ status: 'corrupt', reason: 'unparseable' });
    // load alone must not quarantine or clobber — that happens on the first write.
    expect(fs.readFileSync(file, 'utf8')).toBe('{not json');
  });

  it('reports a well-formed but wrong-shaped document as corrupt', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 2, data: 'x' }), 'utf8');
    const store = openJsonStore({ filePath: file });
    expect(store.load(validate)).toEqual({ status: 'corrupt', reason: 'shape' });
  });

  it('returns the validated value for a good document', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, data: 'hello' }), 'utf8');
    const store = openJsonStore({ filePath: file });
    const outcome = store.load(validate);
    expect(outcome.status).toBe('ok');
    expect(outcome.status === 'ok' ? outcome.value : undefined).toEqual({ version: 1, data: 'hello' });
  });

  it('resolves a lazy path exactly once', () => {
    let asked = 0;
    const store = openJsonStore({
      filePath: () => {
        asked += 1;
        return file;
      },
    });
    expect(asked).toBe(0);
    store.load(validate);
    store.load(validate);
    expect(asked).toBe(1);
  });
});

describe('JsonStore — write', () => {
  it('writes the document with a trailing newline, 0600, and leaves no tmp file', () => {
    const store = openJsonStore({ filePath: file });
    expect(store.write({ version: 1, data: 'a' })).toBe(true);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const mode = fs.statSync(file).mode & 0o777;
    // POSIX honours the mode; Windows maps it to read-only semantics.
    if (process.platform !== 'win32') expect(mode).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['doc.json']);
    expect(read().data).toBe('a');
  });

  it('creates missing parent directories', () => {
    const nested = path.join(dir, 'a', 'b', 'doc.json');
    const store = openJsonStore({ filePath: nested });
    expect(store.write({ version: 1, data: 'nested' })).toBe(true);
    expect(JSON.parse(fs.readFileSync(nested, 'utf8')).data).toBe('nested');
  });

  it('quarantines a corrupt file aside on the first write instead of clobbering it', () => {
    fs.writeFileSync(file, '{not json', 'utf8');
    const store = openJsonStore({ filePath: file, now: () => 4242 });
    expect(store.load(validate).status).toBe('corrupt');
    store.write({ version: 1, data: 'fresh' });
    const aside = `${file}.corrupt.4242`;
    expect(fs.existsSync(aside)).toBe(true);
    expect(fs.readFileSync(aside, 'utf8')).toBe('{not json');
    expect(read().data).toBe('fresh');
  });

  it('quarantines once, not on every write', () => {
    fs.writeFileSync(file, '{not json', 'utf8');
    const store = openJsonStore({ filePath: file, now: () => 7 });
    store.load(validate);
    store.write({ version: 1, data: 'one' });
    store.write({ version: 1, data: 'two' });
    expect(fs.readdirSync(dir).filter((n) => n.includes('.corrupt.')).length).toBe(1);
    expect(read().data).toBe('two');
  });
});

describe('JsonStore — failure semantics', () => {
  it('swallows a persist failure, reports it, and leaves no tmp behind', () => {
    // A directory where the file should be makes the final rename fail.
    fs.mkdirSync(file, { recursive: true });
    const errors: unknown[] = [];
    const store = openJsonStore({ filePath: file, onPersistError: (e) => errors.push(e) });
    expect(store.write({ version: 1, data: 'x' })).toBe(false);
    expect(errors.length).toBe(1);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.tmp.'))).toEqual([]);
  });

  it('rethrows when the store opted in (takedown: the operator must see it)', () => {
    fs.mkdirSync(file, { recursive: true });
    const store = openJsonStore({ filePath: file, throwOnPersistError: true });
    expect(() => store.write({ version: 1, data: 'x' })).toThrow();
  });

  it('retries a failed debounced snapshot on the next flush', async () => {
    let fail = true;
    const store = openJsonStore({
      filePath: file,
      debounceMs: 5,
      onPersistError: () => {},
    });
    // Fail the first attempt by making the destination a directory, then repair.
    fs.mkdirSync(file, { recursive: true });
    store.requestSave(() => ({ version: 1, data: 'retry' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(store.flush()).toBe(false);
    fs.rmdirSync(file);
    expect(store.flush()).toBe(true);
    expect(read().data).toBe('retry');
    expect(fail).toBe(true); // the flag is only a local control, kept for readability
  });
});

describe('JsonStore — debounce', () => {
  it('coalesces rapidly requested saves into one write of the latest state', async () => {
    const store = openJsonStore({ filePath: file, debounceMs: 20 });
    let value = 'a';
    store.requestSave(() => ({ version: 1, data: value }));
    value = 'b';
    store.requestSave(() => ({ version: 1, data: value }));
    value = 'c';
    store.requestSave(() => ({ version: 1, data: value }));
    expect(fs.existsSync(file)).toBe(false); // nothing written yet
    await new Promise((r) => setTimeout(r, 60));
    expect(read().data).toBe('c');
    const written = fs.readdirSync(dir);
    expect(written).toEqual(['doc.json']);
  });

  it('writes synchronously when no debounce is configured', () => {
    const store = openJsonStore({ filePath: file });
    store.requestSave(() => ({ version: 1, data: 'now' }));
    expect(read().data).toBe('now');
  });

  it('drops a pending snapshot on cancel', async () => {
    const store = openJsonStore({ filePath: file, debounceMs: 10 });
    store.requestSave(() => ({ version: 1, data: 'never' }));
    store.cancelPending();
    await new Promise((r) => setTimeout(r, 40));
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('JsonStore — one file per store, no shared state', () => {
  it('two instances over one file see each other’s writes', () => {
    const a = new JsonStore({ filePath: file });
    a.write({ version: 1, data: 'from-a' });
    const b = new JsonStore({ filePath: file });
    const outcome = b.load(validate);
    expect(outcome.status === 'ok' ? outcome.value.data : undefined).toBe('from-a');
  });

  it('recovers from ENOENT on quarantine rename when the corrupt file was deleted externally', () => {
    fs.writeFileSync(file, '{corrupt', 'utf8');
    const store = openJsonStore({ filePath: file, onPersistError: () => {} });
    expect(store.load(validate).status).toBe('corrupt');
    fs.unlinkSync(file);
    expect(store.write({ version: 1, data: 'recovered' })).toBe(true);
    expect(read().data).toBe('recovered');
  });
});
