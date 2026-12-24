import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RespNode, RespStore } from '../../src/session/resp-store.js';

/**
 * L2 recovery-log tests for RespStore:
 * restart round-trip, TTL/malformed replay filters, oversized-node chain
 * integrity, fail-soft writes, compaction budgets, clear non-resurrection. Every store here is a
 * standalone instance — the surface singleton is untouched.
 */

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-resp-persist-'));
}

function node(id: string, parent: string | null, content: string, createdAt = Date.now(), sessionId = 'sess_t'): RespNode {
  return {
    v: 2,
    id,
    parent,
    sessionId,
    model: 'mock-model',
    input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: content }] }],
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: `a-${content}` }] }],
    createdAt,
  };
}

function texts(items: RespNode['input']): string[] {
  return items.map((item) => item.type === 'message'
    ? item.content.map((part) => part.type === 'text' ? part.text : '').join('')
    : '');
}

describe('RespStore L2 recovery log', () => {
  it('survives a simulated restart: chain + tree branches rebuild', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const a = new RespStore();
    a.enablePersistence({ filePath: file });
    a.append(node('r1', null, 'one'));
    a.append(node('r2', 'r1', 'two'));
    a.append(node('r3', 'r1', 'two-alt')); // branch from the same parent
    await a.flushPersistence();

    const b = new RespStore();
    const stats = b.enablePersistence({ filePath: file });
    assert.strictEqual(stats.loaded, 3);
    assert.strictEqual(stats.malformed, 0);

    const rebuilt = b.buildInput('r2');
    assert.ok(rebuilt);
    // The rebuilt canonical input includes the parent's delta and assistant output.
    assert.deepStrictEqual(texts(rebuilt.input), ['one', 'a-one', 'two', 'a-two']);
    const alt = b.buildInput('r3');
    assert.ok(alt);
    assert.strictEqual(alt.input.length, 4); // tree branch intact
    assert.strictEqual(texts(alt.input)[2], 'two-alt');
  });

  it('replay drops TTL-expired nodes', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const fresh = JSON.stringify(node('r1', null, 'ok'));
    // A different session: retention is judged per session activity, so an idle
    // conversation expires as a whole.
    const stale = JSON.stringify(node('r2', null, 'old', Date.now() - 8 * 24 * 60 * 60 * 1000, 'sess_idle'));
    fs.writeFileSync(file, `${fresh}\n${stale}\n`);

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file });
    assert.strictEqual(stats.loaded, 1);
    assert.strictEqual(stats.expired, 1);
    assert.strictEqual(s.get('r2'), undefined);
  });

  it('warms the latest 100 nodes and replays cold ancestors after log compaction', async () => {
    const filePath = path.join(tmpDir(), 'chain.jsonl');
    const old = Date.now() - 6 * 24 * 60 * 60 * 1000;
    const records = Array.from({ length: 105 }, (_, index) =>
      node(`r${index}`, index === 0 ? null : `r${index - 1}`, `第 ${index} 条`, old + index));
    fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    const store = new RespStore();
    assert.equal(store.enablePersistence({ filePath }).loaded, 105);
    assert.equal(store.size, 100);
    await store.compact();
    const rebuilt = store.buildInput('r104');
    assert.ok(rebuilt);
    assert.equal(rebuilt.input.length, 210);
    assert.equal(texts(rebuilt.input)[0], '第 0 条');
    // Resolving a chain makes it resident: the cold ancestors are not evicted
    // the moment the rebuild finishes.
    assert.equal(store.size, 105);
    assert.equal(store.deleteBySession('sess_t'), 105);
    await store.flushPersistence();
    assert.equal(new RespStore().enablePersistence({ filePath }).loaded, 0);
  });

  it('keeps a resolved chain resident: continuations stop reading the log', async () => {
    const filePath = path.join(tmpDir(), 'chain.jsonl');
    const count = 260;
    const records = Array.from({ length: count }, (_, index) =>
      node(`r${index}`, index === 0 ? null : `r${index - 1}`, `turn ${index}`, Date.now() - 60_000 + index));
    fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    const store = new RespStore();
    store.enablePersistence({ filePath });

    const mutableFs = fs as unknown as { openSync: (...args: any[]) => number };
    const origOpen = mutableFs.openSync;
    let opens = 0;
    mutableFs.openSync = (...args: any[]) => {
      opens += 1;
      return origOpen(...args);
    };
    try {
      assert.ok(store.buildInput(`r${count - 1}`));
      assert.ok(opens > 0, 'boot warms only the newest window, so the first rebuild reads cold ancestors');
      opens = 0;
      assert.ok(store.buildInput(`r${count - 1}`));
      assert.equal(opens, 0, 'a resolved chain must stay resident instead of being re-read every turn');
      store.append(node(`r${count}`, `r${count - 1}`, 'next turn'));
      assert.ok(store.buildInput(`r${count}`));
      assert.equal(opens, 0);
    } finally {
      mutableFs.openSync = origOpen;
    }
  });

  it('cuts a failed append back to the last published boundary', async () => {
    const filePath = path.join(tmpDir(), 'chain.jsonl');
    const store = new RespStore();
    store.enablePersistence({ filePath });

    const promisesFs = fs.promises as unknown as {
      appendFile: (...args: any[]) => Promise<void>;
    };
    const origAppend = promisesFs.appendFile;
    let torn = true;
    promisesFs.appendFile = async (target: any, data: any, opts: any) => {
      if (!torn) return origAppend(target, data, opts);
      torn = false;
      await origAppend(target, String(data).slice(0, 40), opts);
      throw new Error('simulated partial write');
    };
    try {
      store.append(node('r1', null, 'torn'));
      await store.flushPersistence();
      store.append(node('r2', 'r1', 'kept'));
      await store.flushPersistence();
    } finally {
      promisesFs.appendFile = origAppend;
    }

    const restarted = new RespStore();
    const stats = restarted.enablePersistence({ filePath });
    assert.equal(stats.malformed, 0, 'the partial line is cut back, never merged into the next record');
    assert.equal(stats.loaded, 1);
    assert.equal(restarted.get('r2')?.id, 'r2');
  });

  it('an unreadable log disables persistence instead of appending behind a blind index', async () => {
    const store = new RespStore();
    const boot = store.enablePersistence({ filePath: tmpDir() });
    assert.equal(boot.recoveryDisabled, true);

    const promisesFs = fs.promises as unknown as {
      appendFile: (...args: any[]) => Promise<void>;
    };
    const origAppend = promisesFs.appendFile;
    let appends = 0;
    promisesFs.appendFile = (...args: any[]) => {
      appends += 1;
      return origAppend(...args);
    };
    try {
      store.append(node('r1', null, 'memory only'));
      await store.flushPersistence();
    } finally {
      promisesFs.appendFile = origAppend;
    }
    assert.equal(appends, 0);
    assert.equal(store.get('r1')?.id, 'r1');
  });

  it('torn or corrupt lines are skipped, never block boot', () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const good = JSON.stringify(node('r1', null, 'ok'));
    fs.writeFileSync(file, [good, 'not json at all', '{"id":"ra'].join('\n') + '\n'); // torn tail (crash mid-append)

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file });
    assert.strictEqual(stats.loaded, 1);
    assert.strictEqual(stats.malformed, 2);
    assert.ok(s.get('r1'));
  });

  it('oversized nodes are persisted: a restart keeps the chain intact (ADR-0050 §5)', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const s = new RespStore();
    s.enablePersistence({ filePath: file, maxNodeBytes: 400 });
    s.append(node('small', null, 'fits'));
    s.append(node('big', 'small', 'x'.repeat(5000)));
    await s.flushPersistence();

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"small"'));
    assert.ok(raw.includes('"big"'), 'the oversized node is written, never skipped');
    assert.ok(s.buildInput('small')); // L1 unaffected

    const t = new RespStore();
    const stats = t.enablePersistence({ filePath: file, maxNodeBytes: 400 });
    assert.strictEqual(stats.loaded, 2);
    assert.strictEqual(stats.oversized, 1, 'counted as a stat, not filtered');
    const rebuilt = t.buildInput('big');
    assert.ok(rebuilt, 'the chain survives the restart');
    assert.strictEqual(texts(rebuilt.input)[2], 'x'.repeat(5000));
  });

  it('compaction never empties the log over one node larger than the whole budget', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const s = new RespStore();
    // Budget far below the single node's serialized size.
    s.enablePersistence({ filePath: file, maxTotalMB: 0.0001 });
    s.append(node('big', null, 'y'.repeat(5000)));
    await s.flushPersistence();
    await s.compact();

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"big"'), 'chain integrity beats the budget trim');
  });

  it('a failing disk write never fails the request path', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'chain.jsonl');
    fs.mkdirSync(file); // path occupied by a DIRECTORY: reads and appends both fail

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file }); // must not throw
    assert.strictEqual(stats.loaded, 0);
    s.append(node('r1', null, 'ok')); // must not throw
    await s.flushPersistence(); // must resolve despite the failed write
    assert.ok(s.buildInput('r1')); // L1 is the authority
  });

  it('compaction trims to the byte budget (oldest first)', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const s = new RespStore();
    // Older than the 24 h protection window, so the budget is strict.
    const createdAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
    // Three sessions: the unit of eviction is the whole session, never a node
    // from the middle of a live chain.
    const first = node('r1', null, 'one', createdAt, 'sess_a');
    const second = node('r2', null, 'two', createdAt + 1, 'sess_b');
    const third = node('r3', null, 'three', createdAt + 2, 'sess_c');
    const retainedBytes = [second, third]
      .reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry) + '\n'), 0);
    // Fit exactly the newest two records, independent of canonical field sizes.
    s.enablePersistence({ filePath: file, maxTotalMB: retainedBytes / (1024 * 1024) });
    s.append(first);
    s.append(second);
    s.append(third);
    await s.flushPersistence();
    await s.compact();

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"id":"r3"'), 'newest survives the budget trim');
    assert.ok(!raw.includes('"id":"r1"'), 'oldest is trimmed first');

    const t = new RespStore();
    assert.strictEqual(t.enablePersistence({ filePath: file }).loaded, 2);
  });

  it('clear() does not resurrect conversations on the next boot', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const s = new RespStore();
    s.enablePersistence({ filePath: file });
    s.append(node('r1', null, 'one'));
    await s.flushPersistence();
    s.clear();
    await s.compact(); // joins the clear-triggered rewrite deterministically

    const t = new RespStore();
    assert.strictEqual(t.enablePersistence({ filePath: file }).loaded, 0);
  });

  it('deleteBySession purges ONE session (memory + recovery log), leaving other chains intact', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const s = new RespStore();
    s.enablePersistence({ filePath: file });
    s.append(node('r1', null, 'one', Date.now(), 'sess_a'));
    s.append(node('r2', 'r1', 'two', Date.now(), 'sess_a'));
    s.append(node('r9', null, 'other', Date.now(), 'sess_b'));
    await s.flushPersistence();

    assert.strictEqual(s.deleteBySession('sess_a'), 2);
    assert.strictEqual(s.size, 1);
    assert.equal(s.buildInput('r2'), null, 'the purged chain cannot resolve a parent');
    assert.ok(s.buildInput('r9'), 'another session\'s chain is untouched');
    assert.strictEqual(s.deleteBySession('sess_a'), 0, 'idempotent');

    // The purge compacts fire-and-forget; `compact()` joins the in-flight run
    // deterministically (it awaits the same promise the purge started).
    await s.compact();

    const t = new RespStore();
    assert.deepStrictEqual(
      [t.enablePersistence({ filePath: file }).loaded, t.get('r9')?.id],
      [1, 'r9'],
      'the purged conversation is not replayed on the next boot',
    );
  });
});

describe('RespStore compaction boundaries', () => {
  it('rejects idle expired history and removes it from the recovery log', async () => {
    const filePath = path.join(tmpDir(), 'expires-idle.jsonl');
    const store = new RespStore();
    store.enablePersistence({ filePath });
    const now = Date.now();
    store.append(node('expiring', null, 'expired secret', now - 7 * 24 * 60 * 60 * 1000 + 20_000));
    await store.flushPersistence();
    const realNow = Date.now;
    try {
      Date.now = () => now + 21_000;
      assert.equal(store.get('expiring'), undefined);
      assert.equal(store.buildInput('expiring'), null);
      store.purgeExpired();
    } finally {
      Date.now = realNow;
    }
    await store.flushPersistence();
    assert.equal(fs.readFileSync(filePath, 'utf8'), '');
  });

  it('refuses a retained tail whose ancestor is missing', () => {
    const store = new RespStore();
    store.append(node('tail', 'evicted', 'tail'));
    assert.equal(store.buildInput('tail'), null);
  });

  it('keeps a foreign extension whose payload happens to be called compaction', () => {
    const store = new RespStore();
    const root = node('root', null, 'before');
    root.input.push({ type: 'extension', protocol: 'anthropic-messages', payload: { type: 'compaction' } });
    store.append(root);
    assert.deepEqual(store.buildInput('root')?.input, [...root.input, ...root.output]);
  });

  it('restores encrypted compaction provenance through the recovery log', async () => {
    const filePath = path.join(tmpDir(), 'origins.jsonl');
    const origin = { model: 'model', provider: 'original', upstreamModel: 'deployment', credentialPrefix: 'key' };
    const first = new RespStore();
    first.enablePersistence({ filePath });
    const root = node('secure-root', null, 'old');
    root.output = [{ type: 'compaction', encrypted_content: 'test-opaque', payload: {} }];
    root.compactionOrigin = origin;
    first.append(root);
    first.append(node('secure-tail', root.id, 'new'));
    await first.flushPersistence();
    const restarted = new RespStore();
    restarted.enablePersistence({ filePath });
    const chain = restarted.buildInput('secure-tail');
    assert.deepEqual(chain?.compactionOrigin, origin);
    assert.deepEqual(restarted.compactionOriginOf(root.output), origin);
  });

  it('rebuilds from a retained compaction without reading older ancestors', () => {
    const store = new RespStore();
    const compacted = node('compacted', 'evicted', 'old');
    compacted.output = [{ type: 'compaction', id: 'checkpoint', payload: {} }];
    store.append(compacted);
    store.append(node('tail', 'compacted', 'new'));
    const rebuilt = store.buildInput('tail');
    assert.deepEqual(rebuilt?.input.map(item => item.type), ['compaction', 'message', 'message']);
    assert.deepEqual(texts(rebuilt!.input), ['', 'new', 'a-new']);
  });
});

describe('RespStore session-scoped retention and eviction', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('keeps the early nodes of a live chain past the idle window', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    // Root is 10 days old (past the default 7-day window) but the same session
    // appended a node 1 hour ago: the whole chain must stay resolvable.
    fs.writeFileSync(file, [
      JSON.stringify(node('r1', null, 'root', now - 10 * DAY, 'sess_live')),
      JSON.stringify(node('r2', 'r1', 'tail', now - 3_600_000, 'sess_live')),
    ].join('\n') + '\n');

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file });
    assert.strictEqual(stats.expired, 0);
    assert.deepStrictEqual(texts(s.buildInput('r2')!.input), ['root', 'a-root', 'tail', 'a-tail']);
  });

  it('expires an idle session as a whole and honours retentionDays', () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    fs.writeFileSync(file, [
      JSON.stringify(node('i1', null, 'idle-root', now - 4 * DAY, 'sess_idle')),
      JSON.stringify(node('i2', 'i1', 'idle-tail', now - 3 * DAY, 'sess_idle')),
      JSON.stringify(node('k1', null, 'kept', now - 3_600_000, 'sess_kept')),
    ].join('\n') + '\n');

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file, retentionDays: 2 });
    assert.strictEqual(stats.expired, 2);
    assert.strictEqual(s.get('i1'), undefined);
    assert.strictEqual(s.get('i2'), undefined);
    assert.ok(s.get('k1'));
  });

  it('evicts the least recently active session whole when over budget', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const chainA = [node('a1', null, 'a-one', now - 5000, 'sess_a'), node('a2', 'a1', 'a-two', now - 4000, 'sess_a')];
    const chainB = [node('b1', null, 'b-one', now - 3000, 'sess_b'), node('b2', 'b1', 'b-two', now - 2000, 'sess_b')];
    const bytesOf = (items: RespNode[]): number =>
      items.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry) + '\n'), 0);
    const s = new RespStore();
    s.enablePersistence({ filePath: file, maxTotalMB: bytesOf(chainB) / (1024 * 1024) });
    for (const entry of [...chainA, ...chainB]) s.append(entry);
    await s.flushPersistence();
    await s.compact();

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"id":"b1"') && raw.includes('"id":"b2"'), 'recent session survives intact');
    assert.ok(!raw.includes('"id":"a1"') && !raw.includes('"id":"a2"'), 'older session goes as a whole, no orphaned tail');

    const t = new RespStore();
    t.enablePersistence({ filePath: file });
    assert.ok(t.buildInput('b2'), 'surviving chain still rebuilds after restart');
  });

  it('boots from a log larger than one scan chunk', () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const filler = 'x'.repeat(256 * 1024);
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines.push(JSON.stringify(node(`n${i}`, i === 0 ? null : `n${i - 1}`, `${i}-${filler}`, Date.now() - (40 - i), 'sess_big')));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n'); // ~10 MB, spans more than one 8 MB chunk

    const s = new RespStore();
    const stats = s.enablePersistence({ filePath: file });
    assert.strictEqual(stats.loaded, 40);
    assert.strictEqual(stats.malformed, 0);
    assert.strictEqual(s.buildInput('n39')!.input.length, 80);
  });
});

describe('RespStore active-session protection and barrier pruning', () => {
  const HOUR = 60 * 60 * 1000;
  const bytesOf = (items: RespNode[]): number =>
    items.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry) + '\n'), 0);

  it('never evicts a session active within 24 h while under the hard cap', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const a = [node('a1', null, 'a-one', now - 2 * HOUR, 'sess_a'), node('a2', 'a1', 'a-two', now - 2 * HOUR + 1, 'sess_a')];
    const b = [node('b1', null, 'b-one', now - HOUR, 'sess_b'), node('b2', 'b1', 'b-two', now - HOUR + 1, 'sess_b')];
    const s = new RespStore();
    // Budget (1.4 sessions) is exceeded by two live sessions; the hard cap (2.1) is not.
    s.enablePersistence({ filePath: file, maxTotalMB: bytesOf(b) * 1.4 / (1024 * 1024) });
    for (const entry of [...a, ...b]) s.append(entry);
    await s.flushPersistence();
    await s.compact();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"id":"a2"') && raw.includes('"id":"b2"'), 'both live sessions survive a soft overrun');
  });

  it('past the hard cap the least recently active session goes, whole', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const sessions = ['a', 'b', 'c'].map((id, i) => [
      node(`${id}1`, null, `${id}-one`, now - (3 - i) * HOUR, `sess_${id}`),
      node(`${id}2`, `${id}1`, `${id}-two`, now - (3 - i) * HOUR + 1, `sess_${id}`),
    ]);
    const s = new RespStore();
    s.enablePersistence({ filePath: file, maxTotalMB: bytesOf(sessions[0]!) * 0.8 / (1024 * 1024) });
    for (const entry of sessions.flat()) s.append(entry);
    await s.flushPersistence();
    await s.compact();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"id":"c2"'), 'newest session kept');
    assert.ok(!raw.includes('"id":"a1"') && !raw.includes('"id":"a2"'), 'oldest evicted whole');
    assert.ok((s.persistenceStats()?.evictedSessions ?? 0) >= 1);
  });

  it('drops nodes behind the latest compaction barrier and keeps the rest rebuildable', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const barrier = node('r3', 'r2', 'barrier', now - 1000, 'sess_c');
    barrier.output = [{ type: 'compaction', encrypted_content: 'blob' } as RespNode['output'][number]];
    const chain = [
      node('r1', null, 'old-one', now - 3000, 'sess_c'),
      node('r2', 'r1', 'old-two', now - 2000, 'sess_c'),
      barrier,
      node('r4', 'r3', 'after', now - 500, 'sess_c'),
    ];
    const s = new RespStore();
    s.enablePersistence({ filePath: file });
    for (const entry of chain) s.append(entry);
    await s.flushPersistence();
    await s.compact();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('"id":"r1"') && !raw.includes('"id":"r2"'), 'pre-barrier nodes are unreachable and dropped');
    assert.equal(s.persistenceStats()?.prunedBehindBarrier, 2);

    const t = new RespStore();
    t.enablePersistence({ filePath: file });
    const rebuilt = t.buildInput('r4');
    assert.ok(rebuilt, 'chain from the live tip still rebuilds after restart');
    assert.ok(!texts(rebuilt.input).includes('old-one'));
  });

  it('keeps every node of a chain without a barrier', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const s = new RespStore();
    s.enablePersistence({ filePath: file });
    for (const entry of [node('p1', null, 'one', now - 30, 's'), node('p2', 'p1', 'two', now - 20, 's'), node('p3', 'p2', 'three', now - 10, 's')]) s.append(entry);
    await s.flushPersistence();
    await s.compact();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.includes('"id":"p1"') && raw.includes('"id":"p2"') && raw.includes('"id":"p3"'));
    assert.equal(s.persistenceStats()?.prunedBehindBarrier, 0);
  });
});

describe('RespStore 256-concurrent-session scale architecture', () => {
  it('keeps 256 concurrent multi-turn chains resident in memory with zero cold reads and 1 slot per linear chain', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const store = new RespStore();
    store.enablePersistence({ filePath: file });

    const tails = new Map<number, string>();
    // Round 0: 256 concurrent conversations start simultaneously.
    for (let s = 0; s < 256; s++) {
      const id = `s${s}_t0`;
      store.append(node(id, null, `hello-${s}`, Date.now(), `sess_${s}`));
      tails.set(s, id);
    }
    await store.flushPersistence();

    const mutableFs = fs as unknown as { openSync: (...args: any[]) => number };
    const origOpen = mutableFs.openSync;
    let coldOpens = 0;
    mutableFs.openSync = (...args: any[]) => {
      coldOpens += 1;
      return origOpen(...args);
    };
    try {
      // Rounds 1..4: all 256 sessions interleave continuations.
      for (let turn = 1; turn <= 4; turn++) {
        for (let s = 0; s < 256; s++) {
          const prev = tails.get(s)!;
          const built = store.buildInput(prev);
          assert.ok(built);
          assert.equal(built.input.length, turn * 2);
          const next = `s${s}_t${turn}`;
          store.append(node(next, prev, `turn-${turn}`, Date.now(), `sess_${s}`));
          tails.set(s, next);
        }
      }
      assert.equal(coldOpens, 0, 'all 256 concurrent chains stay resident with zero disk cold opens');
      const stats = store.persistenceStats()!;
      // Linear extension supersedes the previous tail in place: 256 sessions = 256 slots, not 256 * 4.
      assert.equal(stats.pinnedChains, 256);
    } finally {
      mutableFs.openSync = origOpen;
    }
    await store.flushPersistence();
  });

  it('reuses a single file descriptor across an entire cold chain rebuild', () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const depth = 180;
    const lines = Array.from({ length: depth }, (_, i) =>
      JSON.stringify(node(`c${i}`, i === 0 ? null : `c${i - 1}`, `step-${i}`, Date.now() + i, 'sess_cold')),
    );
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const store = new RespStore();
    store.enablePersistence({ filePath: file }); // warms latest 100; 80 ancestors stay cold

    const mutableFs = fs as unknown as { openSync: (...args: any[]) => number };
    const origOpen = mutableFs.openSync;
    let opens = 0;
    mutableFs.openSync = (...args: any[]) => {
      opens += 1;
      return origOpen(...args);
    };
    try {
      const rebuilt = store.buildInput(`c${depth - 1}`);
      assert.ok(rebuilt);
      assert.equal(rebuilt.input.length, depth * 2);
      assert.equal(opens, 1, '80 cold ancestors share one openSync handle instead of 80');
    } finally {
      mutableFs.openSync = origOpen;
    }
  });

  it('enforces maxMemoryMB by LRU-unpinning older chains while still serving them from disk', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const store = new RespStore();
    store.enablePersistence({ filePath: file, maxMemoryMB: 1, maxPinnedChains: 256 });

    const bigPayload = 'p'.repeat(120 * 1024); // ~120 KiB per node -> ~240 KiB per node(input+output)
    const tails: string[] = [];
    for (let s = 0; s < 12; s++) {
      const r1 = `m${s}_1`;
      const r2 = `m${s}_2`;
      store.append(node(r1, null, `${s}-${bigPayload}`, Date.now(), `mem_${s}`));
      store.append(node(r2, r1, `${s}-${bigPayload}`, Date.now() + 1, `mem_${s}`));
      assert.ok(store.buildInput(r2));
      tails.push(r2);
    }
    await store.flushPersistence();

    const stats = store.persistenceStats()!;
    assert.ok(stats.residentBytes <= 1024 * 1024, `residentBytes (${stats.residentBytes}) must honor 1 MiB cap`);
    assert.ok(stats.pinnedChains < 12, 'older chains were unpinned to fit memory budget');
    // Unpinned cold chain still rebuilds cleanly from disk on demand.
    const oldest = store.buildInput(tails[0]!);
    assert.ok(oldest);
    assert.equal(oldest.input.length, 4);
  });

  it('reconciles resident nodes and pinned chains when compaction or expiry drops records', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const now = Date.now();
    const store = new RespStore();
    store.enablePersistence({ filePath: file });

    // Barrier chain: pre-barrier nodes b1, b2 are pinned on buildInput, then
    // compaction prunes them from disk AND from resident RAM / pin refs.
    const b1 = node('b1', null, 'pre-1', now - 3000, 'sess_bar');
    const b2 = node('b2', 'b1', 'pre-2', now - 2000, 'sess_bar');
    assert.ok(store.append(b1) === undefined);
    store.append(b2);
    assert.ok(store.buildInput('b2'));

    const b3 = node('b3', 'b2', 'barrier', now - 1000, 'sess_bar');
    b3.output = [{ type: 'compaction', encrypted_content: 'blob' } as RespNode['output'][number]];
    const b4 = node('b4', 'b3', 'post', now - 500, 'sess_bar');
    store.append(b3);
    store.append(b4);
    await store.flushPersistence();
    await store.compact();

    assert.equal(store.get('b1'), undefined, 'pruned pre-barrier ancestor is dropped from RAM too');
    assert.equal(store.get('b2'), undefined);
    assert.ok(store.buildInput('b4'));
    assert.equal(store.persistenceStats()?.residentNodes, 2);
  });

  it('protects in-flight pending appends from premature RAM eviction on transient write failure and hot-applies budget reductions', async () => {
    const file = path.join(tmpDir(), 'chain.jsonl');
    const store = new RespStore();
    store.enablePersistence({ filePath: file, maxMemoryMB: 1, maxPinnedChains: 16 });

    const promisesFs = fs.promises as unknown as { appendFile: (...args: any[]) => Promise<void> };
    const origAppend = promisesFs.appendFile;
    let failWrites = true;
    promisesFs.appendFile = async (...args: any[]) => {
      if (failWrites) {
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('ENOSPC simulated');
      }
      return origAppend(...args);
    };
    try {
      const big = 'z'.repeat(200 * 1024);
      // Enqueue 4 big nodes (~1.6 MiB > 1 MiB cap) while async writes are failing in flight.
      store.append(node('p1', null, big, Date.now(), 's_pend1'));
      store.append(node('p2', 'p1', big, Date.now() + 1, 's_pend1'));
      store.append(node('p3', null, big, Date.now() + 2, 's_pend2'));
      store.append(node('p4', 'p3', big, Date.now() + 3, 's_pend2'));
      await store.flushPersistence();
      // Even though disk writes failed and total exceeded 1 MiB during in-flight pending,
      // pending protection kept p1..p4 in memory so neither chain broke!
      assert.ok(store.buildInput('p2'), 'first chain survives write failure in memory');
      assert.ok(store.buildInput('p4'), 'second chain survives write failure in memory');
    } finally {
      failWrites = false;
      promisesFs.appendFile = origAppend;
    }

    // Hot-apply smaller maxPinnedChains & maxTotalMB on the live store.
    store.applyConfig({ maxPinnedChains: 1, maxMemoryMB: 1, maxTotalMB: 2 });
    const stats = store.persistenceStats()!;
    assert.equal(stats.maxPinnedChains, 1);
    assert.equal(stats.pinnedChains, 1);
    assert.equal(stats.maxTotalBytes, 2 * 1024 * 1024);
  });
});
