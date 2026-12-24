import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { TraceTracker, type ExecutionTrace } from '../../src/trace/tracker.js';

let seq = 0;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const mkTrace = (over: { sessionId: string; timestamp: number } & Partial<ExecutionTrace>): ExecutionTrace => ({
  requestId: `usage_analytics_${++seq}`,
  sessionId: over.sessionId,
  requestNumber: 1,
  turnIndex: 1,
  isPromptStart: true,
  turnDecision: 'new_prompt',
  timestamp: over.timestamp,
  request: {
    model: 'auto',
    userPromptSummary: 'hello',
    messageCount: 1,
    hasSystemPrompt: false,
    hasToolsOrSchema: false,
    inboundWire: 'openai-chat',
    clientHeaders: { clientHint: 'claude-code' },
  },
  routing: {
    decisionSource: 'default',
    targetTier: 'pro',
    confidence: 0.9,
    reason: 'test',
    sessionRatchetApplied: false,
  },
  execution: {
    modelUsed: 'minimax/MiniMax-M4',
    provider: 'minimax',
    tierUsed: 'pro',
    latencyMs: 120,
    genMs: 100,
    fallbackOccurred: false,
    egress: 'direct',
  },
  finops: { inputTokens: 1000, outputTokens: 200, cachedTokens: 800, costUsd: 0.01 },
  ...over,
});

async function cleanup(dir: string, trackers: TraceTracker[]): Promise<void> {
  for (const t of trackers) {
    try {
      t.close();
    } catch {
      // ignore
    }
  }
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

describe('Usage analytics: stacked series, untilTs bounds, heatmap & durable rollup', () => {
  it('computes untilTs bounds, per-bucket seriesBy breakdown and sorted legend in memory mode', () => {
    const tracker = new TraceTracker(100);
    const dayStart = Date.UTC(2026, 11, 20, 0, 0, 0); // 2026-12-20 00:00 UTC

    // Hour 06:00 — two models
    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: dayStart + 6 * HOUR_MS + 10_000,
        execution: { modelUsed: 'deepseek-flash', provider: 'ds', tierUsed: 'lite', latencyMs: 80, fallbackOccurred: false },
        finops: { inputTokens: 5000, outputTokens: 1000, cachedTokens: 4000, costUsd: 0.02 },
      }),
    );
    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: dayStart + 6 * HOUR_MS + 20_000,
        execution: { modelUsed: 'minimax-m4', provider: 'mm', tierUsed: 'pro', latencyMs: 100, fallbackOccurred: false },
        finops: { inputTokens: 2000, outputTokens: 500, cachedTokens: 1500, costUsd: 0.05 },
      }),
    );
    // Hour 08:00 — one model
    tracker.record(
      mkTrace({
        sessionId: 's2',
        timestamp: dayStart + 8 * HOUR_MS + 5_000,
        execution: { modelUsed: 'minimax-m4', provider: 'mm', tierUsed: 'pro', latencyMs: 150, fallbackOccurred: false },
        finops: { inputTokens: 1000, outputTokens: 200, cachedTokens: 0, costUsd: 0.01 },
      }),
    );
    // Next day 00:00 — must be excluded by exclusive `untilTs`
    tracker.record(
      mkTrace({
        sessionId: 's3',
        timestamp: dayStart + DAY_MS,
        execution: { modelUsed: 'outside-model', provider: 'other', tierUsed: 'lite', latencyMs: 50, fallbackOccurred: false },
        finops: { inputTokens: 99999, outputTokens: 99999, cachedTokens: 0, costUsd: 9 },
      }),
    );

    const res = tracker.getUsageStats({
      sinceTs: dayStart,
      untilTs: dayStart + DAY_MS,
      bucketMs: HOUR_MS,
      groupBy: 'model',
      seriesBy: 'model',
      tzOffsetMin: 0,
    });

    assert.equal(res.buckets?.length, 24, '24 hourly buckets for one full day');
    assert.equal(res.totals.requests, 3);
    assert.equal(res.totals.inputTokens, 8000);
    assert.equal(res.totals.outputTokens, 1700);
    assert.equal(res.dimensionCounts.model, 2);
    assert.equal(res.dimensionCounts.provider, 2);
    assert.equal(res.dimensionCounts.tier, 1);
    assert.equal(res.seriesBy, 'model');
    assert.deepEqual(
      res.series?.map((s) => s.id),
      ['deepseek-flash', 'minimax-m4'],
      'legend sorted by total tokens descending',
    );

    const h6 = res.buckets![6];
    assert.equal(h6.bucketStartMs, dayStart + 6 * HOUR_MS);
    assert.equal(h6.requests, 2);
    assert.equal(h6.breakdown?.length, 2);
    assert.equal(h6.breakdown![0].id, 'deepseek-flash');
    assert.equal(h6.breakdown![1].id, 'minimax-m4');

    // Narrow to just the 06:00 hour
    const hourOnly = tracker.getUsageStats({
      sinceTs: dayStart + 6 * HOUR_MS,
      untilTs: dayStart + 7 * HOUR_MS,
      groupBy: 'model',
    });
    assert.equal(hourOnly.totals.requests, 2);
    assert.equal(hourOnly.totals.inputTokens, 7000);
  });

  it('aligns heatmap to local timezone and never double-counts cached tokens', () => {
    const tracker = new TraceTracker(100);
    // UTC+8 -> tzOffsetMin = -480.
    // 2026-12-23 17:00 UTC == 2026-12-24 01:00 UTC+8 (local Dec 24).
    const tsDec24Local = Date.UTC(2026, 11, 23, 17, 0, 0);
    // 2026-12-22 10:00 UTC == 2026-12-22 18:00 UTC+8 (local Dec 22).
    const tsDec22Local = Date.UTC(2026, 11, 22, 10, 0, 0);

    tracker.record(
      mkTrace({
        sessionId: 's1',
        timestamp: tsDec24Local,
        finops: { inputTokens: 1000, outputTokens: 300, cachedTokens: 900, costUsd: 0.02 },
      }),
    );
    tracker.record(
      mkTrace({
        sessionId: 's2',
        timestamp: tsDec22Local,
        finops: { inputTokens: 4000, outputTokens: 500, cachedTokens: 3000, costUsd: 0.08 },
      }),
    );

    const hm = tracker.getUsageHeatmap({
      days: 14,
      tzOffsetMin: -480,
      nowMs: Date.UTC(2026, 11, 24, 4, 0, 0), // 2026-12-24 12:00 UTC+8
    });

    assert.equal(hm.spanDays, 14);
    assert.equal(hm.endDate, '2026-12-24');
    assert.equal(hm.activeDays, 2);
    // totalTokens = input + output (cachedTokens is a subset of inputTokens)
    assert.equal(hm.totalTokens, 1000 + 300 + 4000 + 500);
    assert.equal(hm.dailyPeakDate, '2026-12-22');
    assert.equal(hm.dailyPeakTokens, 4500);

    const dec24 = hm.days.find((d) => d.date === '2026-12-24');
    assert.ok(dec24);
    assert.equal(dec24.totalTokens, 1300);
    assert.equal(dec24.cachedTokens, 900);
  });

  it('persists hourly rollups, backfills legacy traces once, and survives raw-trace sweep', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-usage-rollup-'));
    const opened: TraceTracker[] = [];
    try {
      const now = Date.now();
      const recentHour = Math.floor(now / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
      const oldDay = Math.floor(now / DAY_MS) * DAY_MS - 45 * DAY_MS; // 45 days ago (older than 7d trace retention)

      // Seed a legacy `traces` table BEFORE opening TraceTracker (simulates upgrading an existing installation).
      const seedDb = new Database(path.join(dir, 'traces.db'), { create: true });
      seedDb.run('PRAGMA user_version = 3');
      seedDb.run(`CREATE TABLE traces (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        data TEXT NOT NULL
      )`);
      const legacyTrace = mkTrace({
        sessionId: 'legacy-session',
        timestamp: recentHour + 5000,
        execution: { modelUsed: 'legacy-model', provider: 'p1', tierUsed: 'pro', latencyMs: 90, fallbackOccurred: false },
        finops: { inputTokens: 3000, outputTokens: 600, cachedTokens: 1000, costUsd: 0.03 },
      });
      seedDb
        .query('INSERT INTO traces (request_id, session_id, ts, data) VALUES (?, ?, ?, ?)')
        .run([legacyTrace.requestId, legacyTrace.sessionId, legacyTrace.timestamp, JSON.stringify(legacyTrace)]);
      seedDb.close();

      // Open tracker A: should backfill legacyTrace into usage_hourly_rollup once.
      const a = new TraceTracker(10, { enabled: true, dir, retentionDays: 7, maxTotalMB: 50 });
      opened.push(a);
      await a.whenReady;
      if (!a.isPersisted()) return;

      // Record an old trace (45d ago) + a new trace (same recentHour).
      a.record(
        mkTrace({
          sessionId: 'old-session',
          timestamp: oldDay + 3 * HOUR_MS + 1000,
          execution: { modelUsed: 'old-model', provider: 'p2', tierUsed: 'lite', latencyMs: 60, fallbackOccurred: false },
          finops: { inputTokens: 2000, outputTokens: 400, cachedTokens: 500, costUsd: 0.01 },
        }),
      );
      a.record(
        mkTrace({
          sessionId: 'live-session',
          timestamp: recentHour + 15000,
          execution: { modelUsed: 'live-model', provider: 'p1', tierUsed: 'pro', latencyMs: 110, fallbackOccurred: false },
          finops: { inputTokens: 4000, outputTokens: 800, cachedTokens: 2000, costUsd: 0.04 },
        }),
      );
      a.close();

      // Restart tracker B with 7-day raw-trace retention: the 45-day raw trace is
      // swept out of `traces`, yet the rollup retains it for the 180-day heatmap!
      const b = new TraceTracker(10, { enabled: true, dir, retentionDays: 7, maxTotalMB: 50 });
      opened.push(b);
      await b.whenReady;

      // Verify backfill did NOT double-count legacyTrace across restart.
      const recentStats = b.getUsageStats({
        sinceTs: recentHour,
        untilTs: recentHour + HOUR_MS,
        groupBy: 'model',
        seriesBy: 'model',
      });
      assert.equal(recentStats.totals.requests, 2, 'legacy (backfilled once) + live = 2 requests');
      assert.equal(recentStats.totals.inputTokens, 7000);
      assert.equal(recentStats.totals.outputTokens, 1400);

      // Verify the 45-day-old trace survived in the heatmap & rollup query.
      const hm = b.getUsageHeatmap({ days: 90, tzOffsetMin: 0, nowMs: now });
      assert.equal(hm.totalTokens, 3600 + 4800 + 2400);
      assert.equal(hm.totalRequests, 3);
      assert.ok(hm.activeDays >= 2);
    } finally {
      await cleanup(dir, opened);
    }
  });
});
