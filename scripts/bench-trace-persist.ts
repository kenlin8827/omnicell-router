/**
 * Local, deterministic baseline for the observability write path (traces.db).
 * No network and no gateway boot: it isolates the SYNCHRONOUS SQLite commits
 * that sit on the request-completion path, so a change can be measured
 * before/after instead of argued about.
 *
 * One simulated request performs exactly what production does: a trace row
 * INSERT through one handle, plus the FinOps counter transaction through a
 * second handle, both against the same traces.db file.
 *
 *   bun run bench:trace
 *   OCR_BENCH_TRACE_N=400 OCR_BENCH_TRACE_STREAM_MS=20 bun run bench:trace
 *
 * Timings are measurements on THIS machine, not portable CI budgets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Database } from 'bun:sqlite';
import { TraceTracker, type ExecutionTrace } from '../backend/src/trace/tracker.js';

const requests = positiveInt('OCR_BENCH_TRACE_N', 500);
const payloadBytes = positiveInt('OCR_BENCH_TRACE_BYTES', 4096);
const concurrency = positiveInt('OCR_BENCH_TRACE_CONCURRENCY', 16);
const streamMs = positiveInt('OCR_BENCH_TRACE_STREAM_MS', 20);
const batchSize = positiveInt('OCR_BENCH_TRACE_BATCH', 32);
/** Async-workload requests: enough to see lag spikes without a long run. */
const lagRequests = Math.min(requests, 400);

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function fmt(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function row(cols: string[], widths: number[]): string {
  return cols.map((c, i) => c.padEnd(widths[i])).join('  ');
}

function summary(samples: number[]): { p50: number; p95: number; p99: number; max: number } {
  return {
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    p99: percentile(samples, 99),
    max: samples.length ? Math.max(...samples) : NaN,
  };
}

/** Realistic trace metadata (~4 KB with the default payload). */
function mkTrace(i: number, payload: string): ExecutionTrace {
  return {
    requestId: `bench-${i}`,
    sessionId: `bench-session-${i % 8}`,
    requestNumber: i % 40,
    timestamp: Date.now(),
    request: {
      model: 'auto',
      userPromptSummary: payload,
      messageCount: 12,
      hasSystemPrompt: true,
      hasToolsOrSchema: true,
    },
    routing: {
      decisionSource: 'default',
      targetTier: 'lite',
      confidence: 0.5,
      reason: 'bench',
      sessionRatchetApplied: false,
    },
    execution: {
      modelUsed: 'bench-model',
      provider: 'bench-provider',
      tierUsed: 'lite',
      latencyMs: 900,
      fallbackOccurred: false,
      ttftMs: 200,
      genMs: 700,
    },
    finops: { inputTokens: 1200, outputTokens: 300, cachedTokens: 800, costUsd: 0.0042 },
  };
}

const TRACE_DDL =
  'CREATE TABLE IF NOT EXISTS traces (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL)';
const FINOPS_DDL = 'CREATE TABLE IF NOT EXISTS finops_totals (key TEXT PRIMARY KEY, value INTEGER NOT NULL)';

interface Harness {
  /** Mirror of production: trace INSERT (handle A) + FinOps txn (handle B). */
  record(trace: ExecutionTrace): void;
  flush(): void;
  close(): void;
  traceRows(): number;
  writePragma(): number;
}

/**
 * Storage harness for one variant. `batch > 1` queues rows and commits them in
 * ONE transaction, which is the proposal under test.
 */
function createHarness(dir: string, synchronous: 'FULL' | 'NORMAL', batch: number): Harness {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'traces.db');
  const open = (): Database => {
    const db = new Database(file, { create: true });
    db.run('PRAGMA journal_mode = WAL;');
    db.run('PRAGMA busy_timeout = 5000;');
    db.run(`PRAGMA synchronous = ${synchronous};`);
    return db;
  };
  const traceDb = open();
  traceDb.run(TRACE_DDL);
  const finopsDb = open();
  finopsDb.run(FINOPS_DDL);

  let queued: ExecutionTrace[] = [];
  const insertTrace = (trace: ExecutionTrace): void => {
    traceDb
      .query('INSERT OR REPLACE INTO traces (request_id, session_id, ts, data) VALUES (?, ?, ?, ?)')
      .run([trace.requestId, trace.sessionId, trace.timestamp, JSON.stringify(trace)]);
  };
  const bumpFinops = (count: number): void => {
    const txn = finopsDb.transaction(() => {
      finopsDb
        .query(
          'INSERT INTO finops_totals(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value'
        )
        .run(['totalRequests', count]);
    });
    txn();
  };

  const flush = (): void => {
    if (queued.length === 0) return;
    const pending = queued;
    queued = [];
    const txn = traceDb.transaction(() => {
      for (const trace of pending) insertTrace(trace);
    });
    txn();
    bumpFinops(pending.length);
  };

  return {
    record(trace) {
      if (batch <= 1) {
        insertTrace(trace);
        bumpFinops(1);
        return;
      }
      queued.push(trace);
      if (queued.length >= batch) flush();
    },
    flush,
    close() {
      flush();
      traceDb.close();
      finopsDb.close();
    },
    traceRows() {
      const r = traceDb.query('SELECT COUNT(*) AS c FROM traces').get() as { c: number };
      return Number(r.c);
    },
    writePragma() {
      return Number((traceDb.query('PRAGMA synchronous').get() as { synchronous: number }).synchronous);
    },
  };
}

/** Back-to-back writes: worst case for event-loop blocking. */
function runRawVariant(
  dir: string,
  synchronous: 'FULL' | 'NORMAL',
  batch: number
): { totalMs: number; opsPerSec: number; perOp: ReturnType<typeof summary>; rows: number; pragma: number } {
  const harness = createHarness(dir, synchronous, batch);
  const payload = 'x'.repeat(payloadBytes);
  const samples: number[] = [];
  const start = performance.now();
  for (let i = 0; i < requests; i++) {
    const t0 = performance.now();
    harness.record(mkTrace(i, payload));
    samples.push(performance.now() - t0);
  }
  harness.flush();
  const totalMs = performance.now() - start;
  const rows = harness.traceRows();
  const pragma = harness.writePragma();
  harness.close();
  if (rows !== requests) throw new Error(`bench harness lost rows: ${rows} of ${requests}`);
  return { totalMs, opsPerSec: (requests / totalMs) * 1000, perOp: summary(samples), rows, pragma };
}

interface LagStats {
  p50: number;
  p99: number;
  max: number;
}

async function measureLag(work: () => Promise<void>): Promise<LagStats> {
  const h = monitorEventLoopDelay({ resolution: 5 });
  h.enable();
  h.reset();
  await work();
  h.disable();
  try {
    return {
      p50: Number(h.percentile(50)) / 1e6,
      p99: Number(h.percentile(99)) / 1e6,
      max: Number(h.max) / 1e6,
    };
  } finally {
    // TimerHistogram keeps no handle once disabled.
  }
}

/** Simulated streams: async "LLM" wait, then the synchronous write lands. */
async function asyncWorkload(record: (i: number) => void): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= lagRequests) return;
      await sleep(streamMs + (i % 5));
      record(i);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function lagVariant(
  dir: string,
  synchronous: 'FULL' | 'NORMAL',
  batch: number
): Promise<LagStats> {
  const harness = createHarness(dir, synchronous, batch);
  const payload = 'x'.repeat(payloadBytes);
  const lag = await measureLag(() => asyncWorkload(i => harness.record(mkTrace(i, payload))));
  harness.close();
  return lag;
}

async function lagBaseline(): Promise<LagStats> {
  return measureLag(() => asyncWorkload(() => {}));
}

function printHeader(): void {
  const osName = `${os.platform()}/${os.arch()}`;
  console.log(
    `[bench] bun ${process.versions.bun ?? 'n/a'} ${osName} — N=${requests}, payload=${payloadBytes}B, ` +
      `concurrency=${concurrency}, stream=${streamMs}ms, batch=${batchSize}`
  );
  const probe = new Database(':memory:');
  const journal = probe.query('PRAGMA journal_mode').get() as { journal_mode: string };
  const sync = probe.query('PRAGMA synchronous').get() as { synchronous: number };
  probe.close();
  console.log(
    `[bench] SQLite defaults on a fresh handle: journal_mode=${journal.journal_mode}, ` +
      `synchronous=${sync.synchronous} (2=FULL) — the trace store overrides synchronous to NORMAL`
  );
}

function printRawTable(rows: Array<{ label: string; r: ReturnType<typeof runRawVariant> }>): void {
  const widths = [18, 11, 10, 9, 9, 9, 9, 8, 8];
  console.log('\n[bench] raw store — trace INSERT (handle A) + FinOps txn (handle B) per request');
  console.log(row(['variant', 'total(ms)', 'ops/s', 'p50(ms)', 'p95(ms)', 'p99(ms)', 'max(ms)', 'rows', 'sync'], widths));
  for (const { label, r } of rows) {
    console.log(
      row(
        [
          label,
          fmt(r.totalMs, 1),
          fmt(r.opsPerSec, 0),
          fmt(r.perOp.p50, 3),
          fmt(r.perOp.p95, 3),
          fmt(r.perOp.p99, 3),
          fmt(r.perOp.max, 3),
          String(r.rows),
          String(r.pragma),
        ],
        widths
      )
    );
  }
}

function printLagTable(rows: Array<{ label: string; lag: LagStats }>): void {
  const widths = [18, 9, 9, 9];
  console.log(`\n[bench] event-loop lag under ${concurrency}-way simulated streams (ms)`);
  console.log(row(['variant', 'p50', 'p99', 'max'], widths));
  for (const { label, lag } of rows) {
    console.log(row([label, fmt(lag.p50, 2), fmt(lag.p99, 2), fmt(lag.max, 2)], widths));
  }
}

async function trackerVariant(dir: string, persist: boolean): Promise<{ perOp: ReturnType<typeof summary>; totalMs: number }> {
  const tracker = new TraceTracker(requests * 2, persist ? { enabled: true, retentionDays: 7, maxTotalMB: 50, dir } : undefined);
  await tracker.whenReady;
  if (persist && !tracker.isPersisted()) {
    throw new Error('bun:sqlite unavailable — the persisted variant cannot be measured on this runtime');
  }
  const payload = 'x'.repeat(payloadBytes);
  const samples: number[] = [];
  const start = performance.now();
  for (let i = 0; i < requests; i++) {
    const t0 = performance.now();
    tracker.record(mkTrace(i, payload));
    samples.push(performance.now() - t0);
  }
  const totalMs = performance.now() - start;
  tracker.close();
  return { perOp: summary(samples), totalMs };
}

async function main(): Promise<void> {
  printHeader();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-bench-trace-'));

  const rawRows = [
    { label: 'full (current)', r: runRawVariant(path.join(root, 'full'), 'FULL', 1) },
    { label: 'normal', r: runRawVariant(path.join(root, 'normal'), 'NORMAL', 1) },
    { label: `normal + batch-${batchSize}`, r: runRawVariant(path.join(root, 'batch'), 'NORMAL', batchSize) },
  ];
  printRawTable(rawRows);

  const lagRows = [
    { label: 'no writes', lag: await lagBaseline() },
    { label: 'full (current)', lag: await lagVariant(path.join(root, 'lag-full'), 'FULL', 1) },
    { label: 'normal', lag: await lagVariant(path.join(root, 'lag-normal'), 'NORMAL', 1) },
    { label: `normal + batch-${batchSize}`, lag: await lagVariant(path.join(root, 'lag-batch'), 'NORMAL', batchSize) },
  ];
  printLagTable(lagRows);

  console.log('\n[bench] TraceTracker.record() end-to-end (memory ring + optional SQLite write-through)');
  const widths = [18, 11, 9, 9, 9, 9];
  console.log(row(['variant', 'total(ms)', 'p50(ms)', 'p95(ms)', 'p99(ms)', 'max(ms)'], widths));
  for (const [label, persist] of [
    ['memory-only', false],
    ['persisted', true],
  ] as const) {
    const r = await trackerVariant(path.join(root, `tracker-${label}`), persist);
    console.log(
      row(
        [
          label,
          fmt(r.totalMs, 1),
          fmt(r.perOp.p50, 3),
          fmt(r.perOp.p95, 3),
          fmt(r.perOp.p99, 3),
          fmt(r.perOp.max, 3),
        ],
        widths
      )
    );
  }

  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    console.warn(`[bench] temp dir left behind (locked): ${root}`);
  }
}

await main();
