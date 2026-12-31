import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { TraceTracker, USAGE_ANONYMOUS_FILTER, type ExecutionTrace, type UsageGroupBy } from '../../src/trace/tracker.js';

let seq = 0;
const mkTrace = (over: { sessionId: string; timestamp: number } & Partial<ExecutionTrace>): ExecutionTrace => ({
  requestId: `trace_persist_test_${++seq}`,
  sessionId: over.sessionId,
  requestNumber: 1,
  timestamp: over.timestamp,
  request: {
    model: 'auto',
    userPromptSummary: 'hello',
    messageCount: 1,
    hasSystemPrompt: false,
    hasToolsOrSchema: false,
  },
  routing: {
    decisionSource: 'default',
    targetTier: 'lite',
    confidence: 0.5,
    reason: 'test',
    sessionRatchetApplied: false,
  },
  execution: {
    modelUsed: 'm-1',
    provider: 'p-1',
    tierUsed: 'lite',
    latencyMs: 10,
    fallbackOccurred: false,
  },
  finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 },
  ...over,
});

const PERSIST = { enabled: true, retentionDays: 7, maxTotalMB: 50 };

/** Close all connections, then best-effort remove the temp dir (Windows may hold locks briefly). */
async function cleanup(dir: string, trackers: TraceTracker[]): Promise<void> {
  for (const t of trackers) {
    try {
      t.close();
    } catch {
      // already closed
    }
  }
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  console.warn(`[trace-persistence.test] temp dir cleanup skipped (locked): ${dir}`);
}

describe('TraceTracker SQLite persistence (write-through + boot replay)', () => {
  it('traces survive a tracker restart; deleteBySession also purges disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      // Tracker A: the "first process lifetime". Boot replay must happen at
      // construction, so every later tracker is created lazily AFTER the
      // records it is supposed to see (production opens exactly one tracker).
      const a = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return; // runtime without bun:sqlite — nothing to assert

      // NOTE: timestamps must be near "now" — the boot sweep applies the
      // 7-day retention, so epoch-near-zero stamps would be legitimately
      // swept (that is the cleanup mechanism working, not a bug).
      const now = Date.now();
      a.record(mkTrace({ sessionId: 's1', timestamp: now - 2000 }));
      a.record(
        mkTrace({
          sessionId: 's1',
          timestamp: now - 1000,
          execution: { modelUsed: 'm-2', provider: 'p-2', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
        })
      );
      a.record(mkTrace({ sessionId: 's2', timestamp: now }));

      // Tracker B: "the gateway restarted" — replays A's rows from disk.
      const b = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;
      assert.equal(b.getTracesBySession('s1').length, 2, 'boot replay should restore s1 traces');
      assert.equal(b.getSessionAggregates('s1').traceCount, 2);
      assert.equal(b.getSessionAggregates('s1').switchCount, 1, 'model change m-1 -> m-2 counts as a switch');
      assert.deepEqual([...b.getSessionIds()].sort(), ['s1', 's2']);

      b.deleteBySession('s1');
      assert.equal(b.getTracesBySession('s1').length, 0, 'memory cleared');

      // Tracker C: boots from the post-delete store.
      const c = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(c);
      await c.whenReady;
      assert.deepEqual([...c.getSessionIds()].sort(), ['s2'], 'deleted session must not survive on disk');
      assert.equal(c.getTracesBySession('s1').length, 0);
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('thinking-effort observability fields survive the disk round-trip', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return; // runtime without bun:sqlite — nothing to assert

      a.record(
        mkTrace({
          sessionId: 'effort-s',
          timestamp: Date.now(),
          execution: {
            modelUsed: 'm-1',
            provider: 'p-1',
            tierUsed: 'pro',
            latencyMs: 10,
            fallbackOccurred: false,
            requestedEffort: 'xhigh',
            actualEffort: 'high',
            reasoningDegraded: true,
            effortSource: 'judge',
          },
        })
      );

      // Tracker B: "the gateway restarted" — the replayed trace must carry
      // the effort columns verbatim (the store keeps the whole JSON blob).
      const b = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;
      const [tr] = b.getTracesBySession('effort-s');
      assert.ok(tr, 'boot replay should restore the trace');
      assert.strictEqual(tr.execution.requestedEffort, 'xhigh');
      assert.strictEqual(tr.execution.actualEffort, 'high');
      assert.strictEqual(tr.execution.reasoningDegraded, true);
      assert.strictEqual(tr.execution.effortSource, 'judge');
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('dropped tool definitions survive a restart and aggregate by tool', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      const now = Date.now();
      const baseRequest = {
        model: 'auto',
        userPromptSummary: 'hello',
        messageCount: 1,
        hasSystemPrompt: false,
        hasToolsOrSchema: true,
      };
      a.record(
        mkTrace({
          sessionId: 'dropped-s',
          timestamp: now - 1000,
          request: {
            ...baseRequest,
            droppedToolDefs: 2,
            droppedTools: [
              { type: 'custom', name: 'apply_patch' },
              { type: 'builtin', name: 'web_search' },
            ],
          },
        })
      );
      a.record(
        mkTrace({
          sessionId: 'dropped-s',
          timestamp: now,
          request: {
            ...baseRequest,
            droppedToolDefs: 1,
            droppedTools: [{ type: 'builtin', name: 'web_search' }],
          },
        })
      );

      const b = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;
      const replayed = b.getTracesBySession('dropped-s');
      assert.equal(replayed.length, 2);
      assert.deepEqual(replayed[0]!.request.droppedTools, [
        { type: 'custom', name: 'apply_patch' },
        { type: 'builtin', name: 'web_search' },
      ]);

      const agg = b.getSessionAggregates('dropped-s');
      assert.equal(agg.droppedToolDefs, 3);
      assert.equal(agg.droppedToolTurns, 2);
      assert.deepEqual(agg.droppedTools, [
        { type: 'builtin', name: 'web_search', count: 2 },
        { type: 'custom', name: 'apply_patch', count: 1 },
      ]);
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('an unpriced turn stays unpriced across a restart (absent costUsd is not laundered to 0)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      const now = Date.now();
      // Two models so the replayed aggregates also emit a per-model split.
      a.record(
        mkTrace({
          sessionId: 'unpriced-s',
          timestamp: now - 1000,
          execution: { modelUsed: 'p/priced', provider: 'p', tierUsed: 'pro', latencyMs: 10, fallbackOccurred: false },
          finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.02 },
        })
      );
      a.record(
        mkTrace({
          sessionId: 'unpriced-s',
          timestamp: now,
          execution: { modelUsed: 'p/free', provider: 'p', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
          finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
        })
      );

      // Tracker B: "the gateway restarted" — replay must preserve absence.
      const b = new TraceTracker(100, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;
      const replayed = b.getTracesBySession('unpriced-s');
      assert.equal(replayed.length, 2);
      assert.equal(replayed[1].finops.costUsd, undefined, 'absent costUsd must replay as absent, never 0');

      const agg = b.getSessionAggregates('unpriced-s');
      assert.equal(agg.unpricedTurns, 1, 'the unpriced turn is still counted as unpriced after replay');
      assert.equal(agg.costUsd, 0.02, 'only the priced model contributes to the sum');
      assert.ok(agg.byModel, 'two models emit the per-model split');
      const free = agg.byModel!.find(r => r.model === 'p/free');
      assert.ok(free);
      assert.equal(free.costUsd, 0);
      assert.equal(free.unpricedRequests, 1);
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('retention sweep drops rows older than the cutoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(100, { ...PERSIST, retentionDays: 1, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      a.record(mkTrace({ sessionId: 'old', timestamp: Date.now() - 10 * 86_400_000 }));
      a.record(mkTrace({ sessionId: 'fresh', timestamp: Date.now() }));

      // B boots after the records: replays both, then its init sweep deletes
      // the aged-out row. C boots from the post-sweep store.
      const b = new TraceTracker(100, { ...PERSIST, retentionDays: 1, dir });
      opened.push(b);
      await b.whenReady;
      const c = new TraceTracker(100, { ...PERSIST, retentionDays: 1, dir });
      opened.push(c);
      await c.whenReady;
      assert.deepEqual([...c.getSessionIds()].sort(), ['fresh'], 'aged-out rows must be swept from disk');
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('size-budget sweep trims the oldest rows when the database exceeds maxTotalMB', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(100, { ...PERSIST, maxTotalMB: 1, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      const ids: string[] = [];
      const now = Date.now();
      for (let i = 0; i < 4000; i++) {
        const t = mkTrace({ sessionId: `budget-${i % 20}`, timestamp: now - (4000 - i) });
        ids.push(t.requestId);
        a.record(t);
      }
      assert.equal(a.getRecentTraces({ limit: 1 }).total, 4000);

      // B boots over the same file: the init sweep trims oldest rows until the
      // database's allocated bytes fit the 1 MB budget.
      const b = new TraceTracker(100, { ...PERSIST, maxTotalMB: 1, dir });
      opened.push(b);
      await b.whenReady;
      const remaining = b.getRecentTraces({ limit: 1 }).total;
      assert.ok(remaining < 4000, 'over-budget rows must be trimmed');
      assert.ok(remaining > 0, 'the newest rows survive the trim');
      assert.equal(b.getTrace(ids[0]), undefined, 'oldest row is trimmed first');
      assert.ok(b.getTrace(ids[ids.length - 1]), 'newest row survives');
    } finally {
      await cleanup(dir, opened);
    }
  });
});

describe('TraceTracker durable history beyond the ring replay window', () => {
  const execWith = (modelUsed: string, credentialKeyHashPrefix?: string): ExecutionTrace['execution'] => ({
    modelUsed,
    provider: 'p-1',
    tierUsed: 'lite',
    latencyMs: 10,
    fallbackOccurred: false,
    ...(credentialKeyHashPrefix ? { credentialKeyHashPrefix } : {}),
  });

  it('serves cold sessions, aggregates and whole-history reads after a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(3, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return; // runtime without bun:sqlite — nothing to assert

      const now = Date.now();
      const s1a = mkTrace({ sessionId: 's1', timestamp: now - 5000, execution: execWith('m-1', 'keyA') });
      const s1b = mkTrace({ sessionId: 's1', timestamp: now - 4000, execution: execWith('m-2', 'keyA') });
      const s2a = mkTrace({ sessionId: 's2', timestamp: now - 3000 });
      const s2b = mkTrace({ sessionId: 's2', timestamp: now - 2000 });
      const s3a = mkTrace({ sessionId: 's3', timestamp: now - 1000 });
      for (const t of [s1a, s1b, s2a, s2b, s3a]) a.record(t);

      // Capacity 3 replays only the newest three rows: s1 is a cold session
      // whose history lives in the store alone.
      const b = new TraceTracker(3, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;

      assert.deepEqual([...b.getSessionIds()].sort(), ['s1', 's2', 's3'], 'roster keeps sessions outside the ring window');
      assert.equal(b.hasSession('s1'), true);
      assert.deepEqual(
        b.getTracesBySession('s1').map(t => t.requestId),
        [s1a.requestId, s1b.requestId],
        'cold session history is chronological'
      );
      assert.equal(b.getSessionAggregates('s1').traceCount, 2);
      assert.equal(b.getSessionAggregates('s1').switchCount, 1);
      assert.equal(b.getSessionAggregates('s1').inputTokens, 20);

      const recent = b.getRecentTraces({ limit: 2 });
      assert.equal(recent.total, 5, 'paged history counts rows evicted from the ring');
      assert.deepEqual(recent.data.map(t => t.requestId), [s3a.requestId, s2b.requestId]);
      const scoped = b.getRecentTraces({ sessionId: 's1' });
      assert.equal(scoped.total, 2);
      assert.deepEqual(scoped.data.map(t => t.requestId), [s1b.requestId, s1a.requestId]);
      const byModel = b.getRecentTraces({ modelId: 'm-2' });
      assert.equal(byModel.total, 1, 'model filter reads the durable history');
      assert.equal(byModel.data[0].requestId, s1b.requestId);
      assert.equal(b.getTrace(s1a.requestId)?.sessionId, 's1', 'single-trace lookup reaches the durable row');

      // A session filter leaves the hourly rollup for the session's history.
      const usage = b.getUsageStats({ filters: { session: 's1' } });
      assert.equal(usage.totals.requests, 2);
      assert.equal(usage.totals.inputTokens, 20);
      // Unaligned window: whole-history scan instead of the hourly rollup.
      const windowed = b.getUsageStats({ sinceTs: now - 4500, untilTs: now - 2500 });
      assert.equal(windowed.totals.requests, 2, 's1b and s2a fall inside the window');
      // Per-credential attribution spans the store, not the ring.
      const creds = b.getProviderCredentialUsageStats();
      assert.equal(creds.find(r => r.keyHashPrefix === 'keyA')?.requests, 2);
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('record, delete and clear invalidate the cached history and durable roster', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(1, { ...PERSIST, dir });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      const now = Date.now();
      const s1a = mkTrace({ sessionId: 's1', timestamp: now - 3000 });
      const s1b = mkTrace({ sessionId: 's1', timestamp: now - 2000 });
      const s2a = mkTrace({ sessionId: 's2', timestamp: now - 1000 });
      for (const t of [s1a, s1b, s2a]) a.record(t);

      const b = new TraceTracker(1, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;

      // First read populates the cold-session cache; a later record must
      // extend it rather than leave a stale snapshot behind.
      assert.equal(b.getTracesBySession('s1').length, 2);
      const added = mkTrace({ sessionId: 's1', timestamp: now + 1000 });
      b.record(added);
      assert.deepEqual(
        b.getTracesBySession('s1').map(t => t.requestId),
        [s1a.requestId, s1b.requestId, added.requestId]
      );
      assert.equal(b.getSessionAggregates('s1').traceCount, 3);

      const s3 = mkTrace({ sessionId: 's3', timestamp: now + 2000 });
      b.record(s3);
      assert.ok(b.getSessionIds().includes('s3'), 'a session born after boot joins the roster');

      b.deleteBySession('s1');
      assert.equal(b.getTracesBySession('s1').length, 0);
      assert.ok(!b.getSessionIds().includes('s1'), 'deleted session leaves the roster');
      assert.equal(b.getRecentTraces({ sessionId: 's1' }).total, 0);

      // The deletion reached the store, not only the cache.
      const c = new TraceTracker(1, { ...PERSIST, dir });
      opened.push(c);
      await c.whenReady;
      assert.ok(!c.getSessionIds().includes('s1'));
      assert.equal(c.getTrace(s1a.requestId), undefined);

      c.clearAll();
      assert.deepEqual(c.getSessionIds(), [], 'clear all empties the roster');
      assert.equal(c.getRecentTraces().total, 0, 'clear all empties the durable query source');
    } finally {
      await cleanup(dir, opened);
    }
  });

  it('traces recorded while the store is still opening survive the boot flush', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-'));
    const opened: TraceTracker[] = [];
    try {
      const a = new TraceTracker(2, { ...PERSIST, dir });
      opened.push(a);
      const early = mkTrace({ sessionId: 'boot', timestamp: Date.now() });
      a.record(early); // buffered while the store opens, also in the ring
      await a.whenReady;
      if (!a.isPersisted()) return;

      assert.equal(a.getRecentTraces({ sessionId: 'boot' }).total, 1);
      assert.equal(a.getTracesBySession('boot').length, 1);

      const b = new TraceTracker(2, { ...PERSIST, dir });
      opened.push(b);
      await b.whenReady;
      assert.equal(b.getTrace(early.requestId)?.requestId, early.requestId);
    } finally {
      await cleanup(dir, opened);
    }
  });
});

describe('TraceTracker.getUsageStats / getSessionAggregates — raw token aggregates', () => {
  it('groups by API key, buckets unattributed turns as anonymous, and honors sinceTs', () => {
    const tracker = new TraceTracker(500); // memory-only
    const now = Date.now();
    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: now - 1000,
        apiKey: { id: 'k1', name: 'App One' },
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 20, fallbackOccurred: false },
        finops: { inputTokens: 100, outputTokens: 10, cachedTokens: 40, costUsd: 0.002 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: now - 500,
        apiKey: { id: 'k1', name: 'App One' },
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 30, fallbackOccurred: false },
        finops: { inputTokens: 50, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 's2',
        timestamp: now,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'plus', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 25, outputTokens: 2, cachedTokens: 0, costUsd: 0.0005 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 's3',
        timestamp: now - 2 * 3_600_000, // 2h ago — outside the narrow window below
        apiKey: { id: 'k9', name: 'Old App' },
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 5, fallbackOccurred: false },
        finops: { inputTokens: 7, outputTokens: 1, cachedTokens: 0, costUsd: 0.0001 },
      })
    );

    const full = tracker.getUsageStats();
    assert.equal(full.totals.requests, 4);
    assert.equal(full.totals.inputTokens, 182);
    assert.equal(full.totals.cachedTokens, 40);
    assert.equal(full.totals.avgLatencyMs, Math.round(65 / 4));
    assert.equal(full.totals.costUsd, 0.0036);
    const k1 = full.keys.find((r) => r.id === 'k1');
    assert.ok(k1);
    assert.equal(k1.requests, 2);
    assert.equal(k1.inputTokens, 150);
    assert.equal(k1.latencyMsSum, 50);
    const anon = full.keys.find((r) => r.id === '');
    assert.ok(anon, 'unattributed turns must share the anonymous bucket');
    assert.equal(anon.requests, 1);

    const windowed = tracker.getUsageStats({ sinceTs: now - 3_600_000 });
    assert.equal(windowed.totals.requests, 3, 'sinceTs must drop older traces');
    assert.equal(windowed.keys.find((r) => r.id === 'k9'), undefined);

    const agg = tracker.getSessionAggregates('s1');
    assert.equal(agg.traceCount, 2);
    assert.equal(agg.inputTokens, 150);
    assert.equal(agg.outputTokens, 15);
    assert.equal(agg.cachedTokens, 40);
    assert.equal(agg.costUsd, 0.003);
    assert.equal(agg.totalLatencyMs, 50, '20ms + 30ms summed across the session traces');
    assert.equal(agg.ttftSamples, 0, 'buffered fixtures carry no ttftMs');
    assert.equal(agg.ttftP50Ms, undefined, 'no samples, no percentile — the console renders "—"');
    assert.equal(agg.ttftP95Ms, undefined);
    assert.equal(agg.genMsSum, 0);
    assert.equal(agg.genOutputTokens, 0);
  });

  it('aggregates every dimension, filters before totals, and keeps unknown buckets', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: now - 400,
        apiKey: { id: 'k1', name: 'App One' },
        request: {
          model: 'auto',
          userPromptSummary: 'hello',
          messageCount: 1,
          hasSystemPrompt: false,
          hasToolsOrSchema: false,
          inboundWire: 'anthropic-messages',
          clientHeaders: { clientHint: 'claude-code/1.0' },
        },
        routing: {
          decisionSource: 'default',
          targetTier: 'pro',
          confidence: 0.5,
          reason: 'test',
          sessionRatchetApplied: false,
        },
        execution: {
          modelUsed: 'anthropic/claude-sonnet',
          provider: 'anthropic',
          tierUsed: 'pro',
          actualEffort: 'medium',
          requestedEffort: 'high',
          egress: 'direct',
          latencyMs: 20,
          fallbackOccurred: true,
        },
        finops: { inputTokens: 100, outputTokens: 10, cachedTokens: 40, costUsd: 0.002 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 's2',
        timestamp: now - 200,
        apiKey: { id: 'k1', name: 'App One' },
        request: {
          model: 'auto',
          userPromptSummary: 'hello',
          messageCount: 1,
          hasSystemPrompt: false,
          hasToolsOrSchema: false,
          inboundWire: 'openai-chat',
          clientHeaders: { userAgent: 'opencode/1.2.3' },
        },
        routing: {
          decisionSource: 'default',
          targetTier: 'plus',
          confidence: 0.5,
          reason: 'test',
          sessionRatchetApplied: false,
        },
        execution: {
          modelUsed: 'anthropic/claude-sonnet',
          provider: 'anthropic',
          tierUsed: 'plus',
          actualEffort: 'low',
          requestedEffort: 'low',
          egress: 'proxy',
          latencyMs: 30,
          fallbackOccurred: false,
        },
        finops: { inputTokens: 50, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 },
      })
    );
    // Every optional dimension is absent here: it must land in the unknown
    // bucket, never disappear and never be inferred as a concrete value
    // (egress in particular must not read as direct).
    tracker.record(
      mkTrace({
        sessionId: 's2',
        timestamp: now,
        execution: {
          modelUsed: 'openai/gpt-5',
          provider: 'openai',
          tierUsed: 'lite',
          latencyMs: 10,
          fallbackOccurred: false,
          failoverOccurred: true,
        },
        finops: { inputTokens: 25, outputTokens: 2, cachedTokens: 0 },
      })
    );

    const byModel = tracker.getUsageStats({ groupBy: 'model' });
    const claude = byModel.rows.find((r) => r.id === 'claude-sonnet');
    assert.ok(claude);
    assert.equal(claude.requests, 2);
    assert.equal(claude.inputTokens, 150);
    assert.equal(claude.degradedRequests, 1);
    assert.equal(claude.costUsd, 0.003);
    const unknownModel = byModel.rows.find((r) => r.id === 'unknown');
    assert.equal(unknownModel, undefined, 'all three traces name a model');

    assert.equal(tracker.getUsageStats({ groupBy: 'provider' }).rows.find((r) => r.id === 'openai')?.requests, 1);
    assert.equal(tracker.getUsageStats({ groupBy: 'tier' }).rows.find((r) => r.id === 'pro')?.requests, 1);

    const byEffort = tracker.getUsageStats({ groupBy: 'effort' });
    assert.equal(byEffort.rows.find((r) => r.id === 'medium')?.requests, 1, 'actualEffort wins over requestedEffort');
    assert.equal(byEffort.rows.find((r) => r.id === 'low')?.requests, 1);
    const unknownEffort = byEffort.rows.find((r) => r.id === 'unknown');
    assert.ok(unknownEffort, 'absent effort must land in the explicit unknown bucket');
    assert.equal(unknownEffort.requests, 1);
    assert.equal(unknownEffort.degradedRequests, 1);

    const byWire = tracker.getUsageStats({ groupBy: 'wire' });
    assert.equal(byWire.rows.find((r) => r.id === 'anthropic-messages')?.requests, 1);
    assert.equal(byWire.rows.find((r) => r.id === 'openai-chat')?.requests, 1);
    assert.equal(byWire.rows.find((r) => r.id === 'unknown')?.requests, 1);

    const byClient = tracker.getUsageStats({ groupBy: 'client' });
    assert.equal(byClient.rows.find((r) => r.id === 'claude-code')?.requests, 1, 'hint wins over UA');
    assert.equal(byClient.rows.find((r) => r.id === 'opencode')?.requests, 1);
    assert.equal(byClient.rows.find((r) => r.id === 'unknown')?.requests, 1);

    const byEgress = tracker.getUsageStats({ groupBy: 'egress' });
    assert.equal(byEgress.rows.find((r) => r.id === 'direct')?.requests, 1);
    assert.equal(byEgress.rows.find((r) => r.id === 'proxy')?.requests, 1);
    assert.equal(byEgress.rows.find((r) => r.id === 'unknown')?.requests, 1, 'absent egress is unknown, never direct');

    // Filters narrow totals, rows and buckets before any aggregation.
    const providerScoped = tracker.getUsageStats({
      groupBy: 'model',
      filters: { provider: 'anthropic' },
      bucketMs: 60_000,
    });
    assert.equal(providerScoped.totals.requests, 2);
    assert.equal(providerScoped.rows.length, 1);
    assert.equal(providerScoped.rows[0].id, 'claude-sonnet');
    assert.equal(providerScoped.totals.degradedRequests, 1);

    const sessionScoped = tracker.getUsageStats({ filters: { session: 's2' } });
    assert.equal(sessionScoped.totals.requests, 2);
    assert.equal(sessionScoped.totals.degradedRequests, 1);

    const anonymousScoped = tracker.getUsageStats({ filters: { key: USAGE_ANONYMOUS_FILTER } });
    assert.equal(anonymousScoped.totals.requests, 1);
    assert.equal(anonymousScoped.rows[0].id, '');

    const combined = tracker.getUsageStats({
      groupBy: 'model',
      filters: { provider: 'anthropic', model: 'anthropic/claude-sonnet', wire: 'openai-chat' },
    });
    assert.equal(combined.totals.requests, 1);

    // Every grouping axis reconciles with the totals over the same population.
    for (const groupBy of ['key', 'model', 'provider', 'tier', 'effort', 'wire', 'client', 'egress'] as UsageGroupBy[]) {
      const stats = tracker.getUsageStats({ groupBy });
      const sum = (pick: (r: (typeof stats.rows)[number]) => number) => stats.rows.reduce((s, r) => s + pick(r), 0);
      assert.equal(sum((r) => r.requests), stats.totals.requests, groupBy + ' requests');
      assert.equal(sum((r) => r.inputTokens), stats.totals.inputTokens, groupBy + ' input');
      assert.equal(sum((r) => r.outputTokens), stats.totals.outputTokens, groupBy + ' output');
      assert.equal(sum((r) => r.cachedTokens), stats.totals.cachedTokens, groupBy + ' cached');
      assert.equal(sum((r) => r.degradedRequests), stats.totals.degradedRequests, groupBy + ' degraded');
      assert.ok(Math.abs(sum((r) => r.costUsd) - stats.totals.costUsd) < 1e-5, groupBy + ' cost');
    }
  });

  it('builds a zero-filled oldest-first bucket series and counts degraded requests', () => {
    const tracker = new TraceTracker(500); // memory-only
    const now = Date.now();
    const hour = 3_600_000;
    const bucketStart = (hoursBeforeNowBucket: number) => (Math.floor(now / hour) - hoursBeforeNowBucket) * hour;
    // Two degraded turns in the same hour bucket (fallback + failover), one
    // clean turn now, and the series anchored three hours back.
    tracker.record(
      mkTrace({
        sessionId: 'b1',
        timestamp: now - 2 * hour,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 20, fallbackOccurred: true },
        finops: { inputTokens: 100, outputTokens: 10, cachedTokens: 40, costUsd: 0.002 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'b1',
        timestamp: now - 2 * hour + 60_000,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 30, failoverOccurred: true },
        finops: { inputTokens: 50, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'b2',
        timestamp: now,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 25, outputTokens: 2, cachedTokens: 0, costUsd: 0.0005 },
      })
    );

    const withBuckets = tracker.getUsageStats({ sinceTs: now - 3 * hour, bucketMs: hour });

    assert.equal(withBuckets.totals.requests, 3);
    assert.equal(withBuckets.totals.degradedRequests, 2, 'fallback + failover, not the clean turn');

    const buckets = withBuckets.buckets;
    assert.ok(buckets, 'bucketMs must yield a series');
    // The anchor is the window edge floored to the bucket, so an exactly-3h
    // window spans 4 hourly buckets (the test clock may add one more).
    assert.ok(buckets.length >= 4 && buckets.length <= 5, `expected 4-5 hourly buckets, got ${buckets.length}`);
    assert.equal(buckets[0].bucketStartMs, bucketStart(3), 'series starts at the window anchor bucket');
    for (let i = 1; i < buckets.length; i++) {
      assert.equal(buckets[i].bucketStartMs - buckets[i - 1].bucketStartMs, hour, 'oldest-first, evenly spaced');
    }

    // First hour: pure zero-fill — idle, not missing data.
    assert.deepEqual(
      buckets[0],
      { bucketStartMs: bucketStart(3), requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, latencyMsSum: 0, degraded: 0 },
    );
    // The degraded hour aggregates both turns, degraded flag included.
    const degradedBucket = buckets.find((b) => b.bucketStartMs === bucketStart(2));
    assert.ok(degradedBucket, 'bucket holding the two degraded turns must exist');
    assert.equal(degradedBucket.requests, 2);
    assert.equal(degradedBucket.degraded, 2);
    assert.equal(degradedBucket.inputTokens, 150);
    assert.equal(degradedBucket.cachedTokens, 40);
    assert.equal(degradedBucket.latencyMsSum, 50);
    // The current-hour bucket holds the clean turn.
    const currentBucket = buckets.find((b) => b.bucketStartMs === bucketStart(0));
    assert.ok(currentBucket, 'current-hour bucket must exist');
    assert.equal(currentBucket.requests, 1);
    assert.equal(currentBucket.degraded, 0);

    // Bucket sums must reconcile with the window totals.
    assert.equal(buckets.reduce((s, b) => s + b.requests, 0), withBuckets.totals.requests);
    assert.equal(buckets.reduce((s, b) => s + b.degraded, 0), withBuckets.totals.degradedRequests);

    // Without bucketMs the series is absent; an empty ring still yields one
    // zero row for the current bucket so a sparkline never renders empty.
    assert.equal(tracker.getUsageStats({ sinceTs: now - hour }).buckets, undefined);
    const empty = new TraceTracker(500).getUsageStats({ bucketMs: hour });
    assert.ok(empty.buckets && empty.buckets.length === 1);
    assert.equal(empty.buckets[0].requests, 0);
  });

  it('splits session cost per model only when more than one model served', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    // Two priced models, plus one unpriced request on the cheaper model.
    tracker.record(
      mkTrace({
        sessionId: 'mixed',
        timestamp: now - 300,
        execution: { modelUsed: 'p/pro', provider: 'p', tierUsed: 'pro', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.03 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'mixed',
        timestamp: now - 200,
        execution: { modelUsed: 'p/lite', provider: 'p', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'mixed',
        timestamp: now - 100,
        execution: { modelUsed: 'p/lite', provider: 'p', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 }, // unpriced
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'solo',
        timestamp: now,
        execution: { modelUsed: 'p/lite', provider: 'p', tierUsed: 'lite', latencyMs: 10, fallbackOccurred: false },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.002 },
      })
    );

    const mixed = tracker.getSessionAggregates('mixed');
    assert.ok(mixed.byModel, 'multi-model session carries the split');
    assert.deepEqual(mixed.byModel!.map((r) => r.model), ['p/pro', 'p/lite'], 'priced cost descending');
    assert.deepEqual(mixed.byModel!.map((r) => r.requests), [1, 2]);
    assert.equal(mixed.byModel![0].costUsd, 0.03);
    assert.equal(mixed.byModel![1].costUsd, 0.001, 'unpriced request excluded from the model sum');
    assert.equal(mixed.byModel![1].unpricedRequests, 1);
    assert.equal(
      Number(mixed.byModel!.reduce((n, r) => n + r.costUsd, 0).toFixed(6)),
      mixed.costUsd,
      'the split sums to the session total'
    );
    assert.equal(
      mixed.byModel!.reduce((n, r) => n + r.unpricedRequests, 0),
      mixed.unpricedTurns,
      'per-model unpriced counts sum to the session count'
    );
    assert.equal(mixed.switchCount, 1, 'pro -> lite is one adjacent model change');

    assert.equal(
      tracker.getSessionAggregates('solo').byModel,
      undefined,
      'single-model session omits the split so the polled list stays lean'
    );
  });

  it('does not count a helper trace between turns as a model switch', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    tracker.record(
      mkTrace({
        sessionId: 'cc_helper_switch',
        timestamp: now - 3000,
        turnIndex: 1,
        execution: { modelUsed: 'p/pro', provider: 'p', tierUsed: 'pro', latencyMs: 10, fallbackOccurred: false },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'cc_helper_switch',
        timestamp: now - 2000,
        turnIndex: null,
        execution: { modelUsed: 'p/plus', provider: 'p', tierUsed: 'plus', latencyMs: 10, fallbackOccurred: false },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'cc_helper_switch',
        timestamp: now - 1000,
        turnIndex: 2,
        execution: { modelUsed: 'p/pro', provider: 'p', tierUsed: 'pro', latencyMs: 10, fallbackOccurred: false },
      })
    );

    const agg = tracker.getSessionAggregates('cc_helper_switch');
    assert.equal(agg.traceCount, 3, 'helper traces still count as requests');
    assert.equal(agg.switchCount, 0, 'a helper between two pro turns is not a conversation switch');
    assert.ok(agg.byModel?.some((r) => r.model === 'p/plus'), 'helper cost/model remains accounted');
  });

  it('sums TTFT / decode windows only over streamed turns', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    tracker.record(
      mkTrace({
        sessionId: 'streamed',
        timestamp: now - 200,
        execution: {
          modelUsed: 'm',
          provider: 'p',
          tierUsed: 'lite',
          latencyMs: 120,
          fallbackOccurred: false,
          ttftMs: 40,
          genMs: 80,
        },
        finops: { inputTokens: 10, outputTokens: 20, cachedTokens: 0, costUsd: 0 },
      })
    );
    tracker.record(
      mkTrace({
        sessionId: 'streamed',
        timestamp: now - 100,
        execution: {
          modelUsed: 'm',
          provider: 'p',
          tierUsed: 'lite',
          latencyMs: 200,
          fallbackOccurred: false,
          ttftMs: 60,
          genMs: 140,
        },
        finops: { inputTokens: 10, outputTokens: 30, cachedTokens: 0, costUsd: 0 },
      })
    );
    // Buffered turn: no ttft/gen — must not dilute the streamed averages.
    tracker.record(
      mkTrace({
        sessionId: 'streamed',
        timestamp: now,
        execution: {
          modelUsed: 'm',
          provider: 'p',
          tierUsed: 'lite',
          latencyMs: 50,
          fallbackOccurred: false,
        },
        finops: { inputTokens: 5, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );

    const agg = tracker.getSessionAggregates('streamed');
    assert.equal(agg.ttftSamples, 2, 'only the two streamed turns carry a ttftMs');
    assert.equal(agg.ttftP50Ms, 50, 'median of [40, 60]');
    assert.equal(agg.ttftP95Ms, 59, 'linear interpolation toward the tail');
    assert.equal(agg.genMsSum, 220);
    assert.equal(agg.genOutputTokens, 50, 'only the two streamed turns contribute output to output speed');
    assert.equal(agg.totalLatencyMs, 370);
  });

  it('TTFT percentiles surface the tail instead of being dragged by a mean', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    // Nine ordinary turns plus one cold start: the mean would land near 3.6s,
    // a value NO turn experienced, while P50 stays at the typical 200ms.
    [200, 210, 220, 230, 240, 250, 260, 270, 280].forEach((ttftMs, i) => {
      tracker.record(
        mkTrace({
          sessionId: 'tail',
          timestamp: now - 10_000 + i,
          execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: ttftMs + 50, fallbackOccurred: false, ttftMs, genMs: 50 },
          finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
        })
      );
    });
    tracker.record(
      mkTrace({
        sessionId: 'tail',
        timestamp: now,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 31_000, fallbackOccurred: false, ttftMs: 30_000, genMs: 1000 },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );

    const agg = tracker.getSessionAggregates('tail');
    assert.equal(agg.ttftSamples, 10);
    assert.ok(agg.ttftP50Ms! < 300, `P50 stays at the typical turn, got ${agg.ttftP50Ms}`);
    assert.ok(agg.ttftP95Ms! > 10_000, `P95 surfaces the cold start, got ${agg.ttftP95Ms}`);
  });

  it('stallRatio weighs every felt pause against the whole decode window', () => {
    const tracker = new TraceTracker(500);
    const now = Date.now();
    // Nine measured-smooth turns (no gap reached 1 s) plus one turn that froze
    // for 8 s inside a 8.8 s decode window. A maximum would report 8000 ms and
    // ignore that 8/10.6 s of the session's streaming time was healthy; the
    // ratio reports the actual stalled fraction.
    Array.from({ length: 9 }, (_, i) => i).forEach((i) => {
      tracker.record(
        mkTrace({
          sessionId: 'freeze',
          timestamp: now - 5000 + i,
          execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 400, fallbackOccurred: false, ttftMs: 200, genMs: 200, stalledMs: 0 },
          finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
        })
      );
    });
    tracker.record(
      mkTrace({
        sessionId: 'freeze',
        timestamp: now,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 9000, fallbackOccurred: false, ttftMs: 200, genMs: 8800, stalledMs: 8000 },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );
    // A buffered turn carries no stalledMs/genMs pair — it must neither clear
    // nor dilute the ratio.
    tracker.record(
      mkTrace({
        sessionId: 'freeze',
        timestamp: now + 1,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 50, fallbackOccurred: false },
        finops: { inputTokens: 5, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );

    const agg = tracker.getSessionAggregates('freeze');
    const expected = 8000 / (9 * 200 + 8800);
    assert.ok(
      typeof agg.stallRatio === 'number' && Math.abs(agg.stallRatio - expected) < 1e-9,
      `stall ratio must be 8000 summed ms over 10600 summed decode ms, got ${agg.stallRatio}`
    );
  });

  it('stallRatio is undefined without a measured gap, and 0 when measured smooth', () => {
    const tracker = new TraceTracker(500);
    tracker.record(
      mkTrace({
        sessionId: 'nosilent',
        timestamp: Date.now(),
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 100, fallbackOccurred: false, ttftMs: 50, genMs: 50 },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );
    // A single visible chunk yields no gap — '—', never 0.
    assert.equal(tracker.getSessionAggregates('nosilent').stallRatio, undefined);
    // A measured stream whose gaps all stayed under 1 s is a real 0 — smooth,
    // not unmeasured.
    tracker.record(
      mkTrace({
        sessionId: 'nosilent',
        timestamp: Date.now() + 1,
        execution: { modelUsed: 'm', provider: 'p', tierUsed: 'lite', latencyMs: 300, fallbackOccurred: false, ttftMs: 50, genMs: 250, stalledMs: 0 },
        finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
      })
    );
    assert.equal(tracker.getSessionAggregates('nosilent').stallRatio, 0);
  });
});

describe('traces.db v1 → v2 migration (ADR-0021)', () => {
  it('re-keys legacy trace-id rows under the same value and keeps them readable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-mig-'));
    const legacyTraceId = 'a'.repeat(32);
    // v1 shape: primary key was the CALLER's trace id, no request column.
    const db = new Database(path.join(dir, 'traces.db'), { create: true });
    db.run(`CREATE TABLE traces (
      trace_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      data TEXT NOT NULL
    )`);
    const legacyRow = mkTrace({ sessionId: 'sess_legacy', timestamp: 1000 });
    const legacyJson = { ...legacyRow } as Record<string, unknown>;
    delete legacyJson.requestId;
    legacyJson.traceId = legacyTraceId;
    db.run('INSERT INTO traces (trace_id, session_id, ts, data) VALUES (?, ?, ?, ?)', [
      legacyTraceId,
      'sess_legacy',
      1000,
      JSON.stringify(legacyJson),
    ]);
    db.close();

    const reopened: TraceTracker[] = [];
    try {
      const tracker = new TraceTracker(10, { ...PERSIST, dir });
      reopened.push(tracker);
      await tracker.whenReady;
      const rows = tracker.getTracesBySession('sess_legacy');
      assert.equal(rows.length, 1, 'the legacy row is replayed');
      assert.equal(rows[0].requestId, legacyTraceId, 'key = its old (unique) trace id');
      assert.equal(tracker.getTrace(legacyTraceId)?.sessionId, 'sess_legacy');
      // A NEW write keeps both rows distinct even when a caller reuses that value.
      tracker.record(mkTrace({ sessionId: 'sess_legacy', timestamp: 2000, clientRequestId: legacyTraceId }));
      assert.equal(tracker.getTracesBySession('sess_legacy').length, 2);
    } finally {
      await cleanup(dir, reopened);
    }
  });

  it('reads a NEWER file version as-is instead of down-migrating it', async () => {
    // A downgraded binary must never rewrite a file a newer build owns: the
    // row shape it needs (`data` JSON) is stable, so it replays and keeps
    // writing. Guard: version > DB_VERSION skips the migration branch.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-newer-'));
    const seeded = mkTrace({ sessionId: 'sess_newer', timestamp: 1000 });
    const seed = new Database(path.join(dir, 'traces.db'), { create: true });
    seed.run(`CREATE TABLE traces (
      request_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      data TEXT NOT NULL,
      future_column TEXT
    )`);
    seed.run('INSERT INTO traces (request_id, session_id, ts, data, future_column) VALUES (?, ?, ?, ?, ?)', [
      seeded.requestId,
      'sess_newer',
      1000,
      JSON.stringify(seeded),
      'keep-me',
    ]);
    seed.run('PRAGMA user_version = 99');
    seed.close();

    const reopened: TraceTracker[] = [];
    try {
      const tracker = new TraceTracker(10, { ...PERSIST, dir });
      reopened.push(tracker);
      await tracker.whenReady;
      assert.equal(tracker.getTrace(seeded.requestId)?.sessionId, 'sess_newer');
      // Still writable, and the unknown column survives (no rebuild happened).
      tracker.record(mkTrace({ sessionId: 'sess_newer', timestamp: 2000 }));
      const check = new Database(path.join(dir, 'traces.db'), { create: true });
      // bun:sqlite returns untyped rows; these two pragmas are the only
      // untrusted reads here and both are asserted below.
      const info = check.query('PRAGMA table_info(traces)').all() as Array<{ name: string }>;
      const versionRow = check.query('PRAGMA user_version').get() as { user_version?: number } | null;
      const version = Number(versionRow?.user_version);
      check.close();
      assert.ok(info.some(c => c.name === 'future_column'), 'schema untouched');
      assert.equal(version, 99, 'user_version untouched');
    } finally {
      await cleanup(dir, reopened);
    }
  });

  it('rebuilds a v2-numbered file whose SHAPE is wrong (request_id PK + NOT NULL trace_id)', async () => {
    // Observed in a real deployment: an intermediate build left this shape
    // behind. The version said 2, so a version-only gate skipped the rebuild
    // and every later write failed the `trace_id NOT NULL` constraint — a
    // silent no-op for the whole trace store. The gate now checks the shape.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-mixed-'));
    // Recent ts: the boot sweep deletes rows older than the retention window,
    // and this test is about the SHAPE migration, not retention.
    const seededAt = Date.now();
    const mixed = mkTrace({ sessionId: 'sess_mixed', timestamp: seededAt, requestId: 'req_keep_me' });
    const seed = new Database(path.join(dir, 'traces.db'), { create: true });
    seed.run(`CREATE TABLE traces (
      request_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      data TEXT NOT NULL
    )`);
    seed.run('INSERT INTO traces (request_id, trace_id, session_id, ts, data) VALUES (?, ?, ?, ?, ?)', [
      'req_keep_me',
      'b'.repeat(32),
      'sess_mixed',
      seededAt,
      JSON.stringify(mixed),
    ]);
    seed.run('PRAGMA user_version = 2');
    seed.close();

    const reopened: TraceTracker[] = [];
    try {
      const tracker = new TraceTracker(10, { ...PERSIST, dir });
      reopened.push(tracker);
      await tracker.whenReady;
      // The gateway key survives; the caller value does NOT replace it.
      assert.equal(tracker.getTrace('req_keep_me')?.sessionId, 'sess_mixed');
      // And new writes now land (they were silently dropped before).
      tracker.record(mkTrace({ sessionId: 'sess_mixed', timestamp: 2000 }));
      const check = new Database(path.join(dir, 'traces.db'), { create: true });
      const info = check.query('PRAGMA table_info(traces)').all() as Array<{ name: string; pk: number }>;
      const count = check.query('SELECT COUNT(*) AS c FROM traces').get() as { c: number };
      check.close();
      assert.deepEqual(info.map(c => c.name), ['request_id', 'session_id', 'ts', 'data']);
      assert.equal(info.find(c => c.name === 'request_id')?.pk, 1);
      assert.equal(count.c, 2, 'the migrated row plus the new one');
    } finally {
      await cleanup(dir, reopened);
    }
  });

  it('normalizes legacy inboundWire and wireKind aliases when replaying from SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-traces-legacy-'));
    const trackers: TraceTracker[] = [];
    const legacy = mkTrace({
      requestId: 'req_legacy_wire',
      sessionId: 'sess_legacy_wire',
      timestamp: Date.now(),
      request: {
        model: 'auto',
        userPromptSummary: 'hello',
        messageCount: 1,
        hasSystemPrompt: false,
        hasToolsOrSchema: false,
        inboundWire: 'chat' as unknown as 'openai-chat',
      },
      execution: {
        modelUsed: 'm',
        provider: 'p',
        tierUsed: 'lite',
        latencyMs: 50,
        fallbackOccurred: false,
        wireKind: 'openai-compatible',
      },
    });
    const db = new Database(path.join(dir, 'traces.db'), { create: true });
    db.run(`CREATE TABLE traces (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL)`);
    db.run('INSERT INTO traces (request_id, session_id, ts, data) VALUES (?, ?, ?, ?)', [
      legacy.requestId,
      legacy.sessionId,
      legacy.timestamp,
      JSON.stringify(legacy),
    ]);
    db.run('PRAGMA user_version = 3');
    db.close();

    try {
      const tracker = new TraceTracker(10, { ...PERSIST, dir });
      trackers.push(tracker);
      await tracker.whenReady;
      const replayed = tracker.getTrace('req_legacy_wire');
      assert.equal(replayed?.request.inboundWire, 'openai-chat');
      assert.equal(replayed?.execution.wireKind, 'openai-chat');
    } finally {
      await cleanup(dir, trackers);
    }
  });

});
