import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAccessTap,
  listProxyAccessEvents,
  readProxyAccessHistory,
  readProxyAccessBodyFile,
  setProxyAccessLogPersistDir,
  setProxyAccessLogSettingsReader,
  clearProxyAccessLog,
  forgetProxyAccessRingEvents,
  flushProxyAccessLogPersistence,
  initProxyAccessLogPersistence,
  proxyAccessLogSettings,
} from '../../src/ingress-proxy/access-log.js';
import { runTrafficDelete } from '../../src/ingress-proxy/traffic-delete.worker.js';
import { DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES } from '../../src/config/defaults.js';

/**
 * Bounded body capture for the ingress-proxy access log.
 *
 * The ledger is fed by a FULL-CAPTURE proxy, so an uncapped body buffer means
 * whole downloads in the heap. These tests pin the three regimes: spill to a
 * raw body file (persisting, nothing lost), truncation at the cap (no disk
 * sink), and the finite default cap when the config omits `bodyBytes`.
 */

const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-pa-'));

async function tapFor(cap: number | undefined, persist: boolean): Promise<NonNullable<ReturnType<typeof createAccessTap>>> {
  // Drain the previous test's batch before wiping: a queued line must not
  // land in the day file after the clear.
  await flushProxyAccessLogPersistence();
  setProxyAccessLogPersistDir(persistDir);
  setProxyAccessLogSettingsReader(() => ({ enabled: true, bodyBytes: cap, persist, persistDays: 7 }));
  clearProxyAccessLog();
  const tap = createAccessTap({
    host: 'h.test',
    port: 443,
    method: 'GET',
    path: '/body',
    requestHeaders: { host: 'h.test' },
  });
  assert.ok(tap, 'the tap exists while the log is enabled');
  return tap;
}

/** Push `body` in small chunks so the cap boundary lands mid-chunk. */
function pushInChunks(tap: { onResChunk(chunk: Buffer): void }, body: Buffer): void {
  for (let i = 0; i < body.length; i += 7) tap.onResChunk(body.subarray(i, i + 7));
}

describe('ingress-proxy access log: bounded body capture', () => {
  it('spills an over-cap body to a raw file — full bytes, nothing dropped, no inline copy', async () => {
    const tap = await tapFor(16, true);
    const body = Buffer.from('0123456789'.repeat(6)); // 60 bytes, cap 16
    pushInChunks(tap, body);
    await tap.finish(200, { 'content-type': 'text/plain' });

    const [ev] = listProxyAccessEvents();
    assert.equal(ev.truncated, false, 'spilling keeps every byte — the row is not truncated');
    assert.equal(ev.respBytes, body.length);
    assert.equal(ev.responseBody, undefined, 'an inline rendering would defeat the cap');
    assert.ok(ev.resBodyFile, 'the whole body lives in a body file');
    const stored = readProxyAccessBodyFile(ev.resBodyFile!);
    assert.ok(stored, 'the body file is readable through the console ref');
    assert.deepEqual(Buffer.from(stored!), body, 'the spill file holds the complete body');
  });

  it('truncates at the cap when there is no disk sink (bounded heap, no file)', async () => {
    const tap = await tapFor(16, false);
    const body = Buffer.from('0123456789'.repeat(6));
    pushInChunks(tap, body);
    await tap.finish(200, { 'content-type': 'text/plain' });

    const [ev] = listProxyAccessEvents();
    assert.equal(ev.truncated, true, 'dropped bytes must be visible on the row');
    assert.equal(ev.resBodyFile, undefined, 'persistence off means no body file');
    assert.equal(ev.respBytes, body.length, 'byte counters still report the real wire size');
    assert.equal(ev.responseBody, '0123456789'.repeat(2).slice(0, 16), 'the in-cap prefix is kept');
  });

  it('falls back to the finite default cap when the config omits bodyBytes', async () => {
    const tap = await tapFor(undefined, false);
    assert.equal(proxyAccessLogSettings().bodyBytes, DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES);
    const body = Buffer.alloc(DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES + 1, 0x61);
    pushInChunks(tap, body);
    await tap.finish(200, { 'content-type': 'text/plain' });

    const [ev] = listProxyAccessEvents();
    assert.equal(ev.truncated, true, 'the default cap is finite — an unbounded buffer is the bug');
    assert.equal(ev.responseBody?.length, DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES);
  });

  it('keeps headers-only capture (bodyBytes 0) free of bodies and truncation', async () => {
    const tap = await tapFor(0, true);
    pushInChunks(tap, Buffer.from('ignored-body'));
    await tap.finish(204, { 'content-type': 'text/plain' });

    const [ev] = listProxyAccessEvents();
    assert.equal(ev.truncated, false, 'headers-only is a deliberate choice, not truncation');
    assert.equal(ev.responseBody, undefined);
    assert.equal(ev.resBodyFile, undefined);
    assert.equal(ev.respBytes, 'ignored-body'.length);
  });
});

describe('scoped deletion: persisted-only vs ring-only', () => {
  /** A tap that does NOT reset the ledger — these tests need several rows. */
  const nextTap = (): NonNullable<ReturnType<typeof createAccessTap>> => {
    setProxyAccessLogPersistDir(persistDir);
    setProxyAccessLogSettingsReader(() => ({ enabled: true, bodyBytes: 1024, persist: true, persistDays: 7 }));
    const tap = createAccessTap({ host: 'h.test', port: 443, method: 'GET', path: '/row', requestHeaders: { host: 'h.test' } });
    assert.ok(tap);
    return tap;
  };
  const persistedIds = (): string[] =>
    fs.readdirSync(persistDir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => fs.readFileSync(path.join(persistDir, f), 'utf8').split('\n').filter(Boolean))
      .map((l) => (JSON.parse(l) as { id: string }).id);

  it('persisted delete drops the day line + sidecar but leaves the live ring', async () => {
    await flushProxyAccessLogPersistence();
    clearProxyAccessLog();
    const keep = nextTap();
    // Past the cap so the bytes really live in a sidecar (that is what gets deleted).
    keep.onResChunk(Buffer.alloc(2048, 0x4b));
    await keep.finish(200, {});
    const drop = nextTap();
    drop.onResChunk(Buffer.alloc(2048, 0x44));
    await drop.finish(500, {});
    await flushProxyAccessLogPersistence();

    const [dropEv, keepEv] = listProxyAccessEvents();
    assert.ok(dropEv && keepEv);
    // The worker's filter is the console's own vocabulary; status tells the
    // two rows apart (the delete itself never sees the ring).
    const dropped = runTrafficDelete({ proxyDir: persistDir, pluginDirs: [], filters: { status: '500' } });
    assert.equal(dropped.proxy, 1, 'one persisted row matched the filter');

    const left = listProxyAccessEvents().map((e) => e.id);
    assert.deepEqual(left, [dropEv.id, keepEv.id], 'history is a scope over the files — the ring is untouched');
    // Its sidecar went with it; the survivor's bytes are untouched.
    assert.ok(dropEv.resBodyFile, 'the dropped row had a sidecar');
    assert.equal(readProxyAccessBodyFile(dropEv.resBodyFile!), null);
    assert.ok(readProxyAccessBodyFile(keepEv.resBodyFile!), 'neighbour bodies survive');
    assert.deepEqual(persistedIds(), [keepEv.id], 'the day file no longer holds the deleted copy');
  });

  it('ring delete hides the live row but keeps the day line + sidecar', async () => {
    await flushProxyAccessLogPersistence();
    clearProxyAccessLog();
    const keep = nextTap();
    keep.onResChunk(Buffer.alloc(2048, 0x4b));
    await keep.finish(200, {});
    const drop = nextTap();
    drop.onResChunk(Buffer.alloc(2048, 0x44));
    await drop.finish(200, {});
    await flushProxyAccessLogPersistence();

    const [dropEv, keepEv] = listProxyAccessEvents();
    assert.ok(dropEv && keepEv);
    assert.equal(forgetProxyAccessRingEvents([dropEv.id]), 1, 'the live row is gone');

    assert.deepEqual(listProxyAccessEvents().map((e) => e.id), [keepEv.id]);
    assert.deepEqual(persistedIds().sort(), [keepEv.id, dropEv.id].sort(), 'the persisted scope keeps both rows');
    assert.ok(readProxyAccessBodyFile(dropEv.resBodyFile!), 'history still owns the dropped row bytes');
  });

  it('drops the sidecar of a persisted row the ring no longer holds', async () => {
    await flushProxyAccessLogPersistence();
    clearProxyAccessLog();
    const day = '20261113';
    const ref = `${day}/pa-evicted-req.bin`;
    fs.mkdirSync(path.join(persistDir, 'bodies', day), { recursive: true });
    fs.writeFileSync(path.join(persistDir, 'bodies', day, 'pa-evicted-req.bin'), 'evicted-bytes');
    fs.writeFileSync(
      path.join(persistDir, `access-log-${day}.jsonl`),
      JSON.stringify({
        id: 'pa-evicted', ts: Date.now(), kind: 'http', host: 'h.test', port: 443,
        method: 'GET', path: '/gone', reqBytes: 13, respBytes: 0, reqBodyFile: ref,
      }) + '\n'
    );

    const ids = (await readProxyAccessHistory()).map((e) => e.id);
    assert.deepEqual(ids, ['pa-evicted'], 'the ring is empty — the row exists only on disk');
    const dropped = runTrafficDelete({ proxyDir: persistDir, pluginDirs: [], filters: { host: 'h.test' } });
    assert.equal(dropped.proxy, 1, 'the persisted row is counted as deleted');
    assert.equal((await readProxyAccessHistory()).length, 0, 'its day line is gone');
    assert.equal(readProxyAccessBodyFile(ref), null, 'its sidecar goes with it, never orphaned');
  });
});

describe('persisted history: filtered newest-first scan', () => {
  it('materializes the full day-JSONL history for the federated merge', async () => {
    await flushProxyAccessLogPersistence();
    setProxyAccessLogPersistDir(persistDir);
    setProxyAccessLogSettingsReader(() => ({ enabled: true, bodyBytes: 64, persist: true, persistDays: 7 }));
    clearProxyAccessLog();
    // One tap per exchange — finish() retires it; each row gets a distinct status.
    // (tapFor clears the ledger, so this suite drives createAccessTap directly.)
    for (let i = 0; i < 5; i++) {
      const t = createAccessTap({
        host: 'h.test',
        port: 443,
        method: 'GET',
        path: '/body',
        requestHeaders: { host: 'h.test' },
      });
      assert.ok(t, 'the tap exists while the log is enabled');
      t.onResChunk(Buffer.from(`resp-${i}`));
      await t.finish(200 + i, { 'content-type': 'text/plain' });
    }

    const all = await readProxyAccessHistory();
    assert.equal(all.length, 5);
    for (let i = 1; i < all.length; i++) {
      assert.ok(all[i - 1].ts >= all[i].ts, 'newest first');
    }

    // Server-side filters prune rows the same way the live view does.
    const f = await readProxyAccessHistory({ status: '204' });
    assert.equal(f.length, 1);
    assert.equal(f[0].status, 204);
    const none = await readProxyAccessHistory({ host: 'nope.invalid' });
    assert.equal(none.length, 0);
  });
});

describe('retention sweep: day files and body sidecars', () => {
  const DAY_MS = 86_400_000;
  const stampOf = (ts: number): string => new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');
  const midnightOf = (stamp: string): number =>
    Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T00:00:00Z`);

  it('sweeps expired day files AND their bodies/<day>/ sidecars, one day behind', async () => {
    await flushProxyAccessLogPersistence();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-pa-sweep-'));
    setProxyAccessLogPersistDir(dir);
    setProxyAccessLogSettingsReader(() => ({ enabled: true, persist: true, persistDays: 7 }));
    clearProxyAccessLog();

    const seed = (daysAgo: number): string => {
      const day = stampOf(Date.now() - daysAgo * DAY_MS);
      fs.writeFileSync(path.join(dir, `access-log-${day}.jsonl`), '');
      fs.mkdirSync(path.join(dir, 'bodies', day), { recursive: true });
      fs.writeFileSync(path.join(dir, 'bodies', day, `pa-seed-${day}-req.bin`), 'seed');
      return day;
    };
    const expired = seed(10);
    const grace = seed(7);
    const recent = seed(2);
    const today = seed(0);

    initProxyAccessLogPersistence();

    assert.equal(fs.existsSync(path.join(dir, `access-log-${expired}.jsonl`)), false, 'expired day file is swept');
    assert.equal(fs.existsSync(path.join(dir, 'bodies', expired)), false, 'its body sidecars never outlive the day file');

    const cutoff = Date.now() - 7 * DAY_MS;
    assert.equal(
      fs.existsSync(path.join(dir, `access-log-${grace}.jsonl`)),
      midnightOf(grace) >= cutoff,
      'the boundary day file follows the persistDays cutoff'
    );
    assert.equal(fs.existsSync(path.join(dir, 'bodies', grace)), true, 'bodies trail the day-file cutoff by one day (cross-midnight refs)');

    for (const day of [recent, today]) {
      assert.equal(fs.existsSync(path.join(dir, `access-log-${day}.jsonl`)), true);
      assert.equal(fs.existsSync(path.join(dir, 'bodies', day)), true);
    }
  });
});
