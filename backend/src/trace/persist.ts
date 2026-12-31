import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalProtocol } from '../providers/protocol.js';
import type { ExecutionTrace } from './tracker.js';

/**
 * Durable store for execution traces: a single SQLite database written
 * through on every record(). The in-memory ring replays the newest rows at
 * boot as a hot cache; the store itself is the read source for history beyond
 * that window (session roster, per-session histories, paged queries and
 * whole-history aggregates), so a restart never shrinks what the console sees.
 *
 * bun:sqlite is imported dynamically so a node fallback runtime (no bun
 * builtins) degrades gracefully to memory-only instead of crashing at import
 * time. Every method fails open — an observability write must never break
 * the inference hot path.
 */
/**
 * Store schema version (PRAGMA user_version). v3 = ADR-0024 write-time turn
 * identity (`turnIndex` / `isPromptStart` / `turnDecision`, `requestNumber`);
 * v2 keyed by the gateway's own `requestId`; v1 keyed by the CALLER's trace
 * id, which collapsed distinct requests of one distributed trace onto a
 * single row (ADR-0021).
 */
const DB_VERSION = 3;

/**
 * Normalize a legacy persisted trace (written before the 2026-10 observability
 * rework) into the current ExecutionTrace shape: old prompt/completion field
 * names map to input/output/cached, the derived `savedCostUsd` is dropped.
 * `costUsd` (actual cost at request time) is KEPT — it is a historical fact
 * that catalog price changes make impossible to recompute. Removable once
 * every legacy row has aged past the trace retention window.
 */
function normalizeReplayedTrace(raw: unknown): ExecutionTrace | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  // Rows written before request identity existed carry no `requestId`; the
  // migration stored them under their trace id, so replay keeps that key.
  // A row with NEITHER id is corrupt (or from a foreign writer): skip it —
  // keying it on '' would make every such row collapse onto one entry.
  if (typeof record.requestId !== 'string' || !record.requestId) {
    record.requestId = String(record.traceId ?? '');
  }
  if (!record.requestId) return null;
  const f = record.finops;
  if (f && typeof f === 'object') {
    const fin = f as Record<string, unknown>;
    if (fin.inputTokens === undefined && fin.promptTokens !== undefined) {
      fin.inputTokens = Number(fin.promptTokens) || 0;
      fin.outputTokens = Number(fin.completionTokens) || 0;
      fin.cachedTokens = Number(fin.cachedPromptTokens) || 0;
      delete fin.promptTokens;
      delete fin.completionTokens;
      delete fin.cachedPromptTokens;
    }
    delete fin.savedCostUsd;
    // `costUsd` is OPTIONAL — absent means the price was unknown at request
    // time, and every aggregate counts it as an unpriced turn. Coerce only a
    // value that IS present: `Number(undefined) || 0` laundered an unpriced
    // turn into a confident $0 the next time the process booted.
    if (fin.costUsd !== undefined) {
      const cost = Number(fin.costUsd);
      if (Number.isFinite(cost)) fin.costUsd = cost;
      else delete fin.costUsd;
    }
  }
  const req = record.request;
  if (req && typeof req === 'object') {
    const r = req as Record<string, unknown>;
    if (typeof r.inboundWire === 'string' && r.inboundWire) {
      r.inboundWire = canonicalProtocol(r.inboundWire);
    }
  }
  const exec = record.execution;
  if (exec && typeof exec === 'object') {
    const e = exec as Record<string, unknown>;
    if (typeof e.wireKind === 'string' && e.wireKind) {
      e.wireKind = canonicalProtocol(e.wireKind);
    }
  }
  return record as unknown as ExecutionTrace;
}

/** Filtered, paged read over the persisted trace history (`GET /api/admin/traces`). */
export interface TraceQuery {
  sessionId?: string;
  modelId?: string;
  /** Inclusive lower bound on `ts`. */
  sinceTs?: number;
  /** Exclusive upper bound on `ts`. */
  untilTs?: number;
  limit: number;
  offset: number;
}

export interface TraceStore {
  insert(trace: ExecutionTrace): void;
  /** Most recent `limit` traces, oldest first (ready for ring replay). */
  loadRecent(limit: number): ExecutionTrace[];
  /**
   * Distinct session ids holding at least one persisted row — the durable
   * half of the tracker's session roster (the ring only holds the newest
   * replay window).
   */
  listSessionIds(): string[];
  /** Every persisted trace of one session, oldest first. */
  loadSession(sessionId: string): ExecutionTrace[];
  /** Exact row by the gateway-owned request id. */
  loadTrace(requestId: string): ExecutionTrace | undefined;
  /** Filtered newest-first page; `total` counts every matching row. */
  queryTraces(query: TraceQuery): { total: number; data: ExecutionTrace[] };
  /**
   * Stream every row of the half-open `ts` window to `visit`, oldest first
   * (whole-history aggregates without materializing the table).
   */
  scanTraces(range: { sinceTs?: number; untilTs?: number }, visit: (trace: ExecutionTrace) => void): void;
  /** Include traces evicted from the memory ring when checking a deletion. */
  hasOtherOwner(sessionId: string, keyId: string): boolean;
  /** Distinct non-empty `apiKey.id` values persisted for this session (throws on query error). */
  distinctOwners(sessionId: string): Set<string>;
  /** Whether any trace row exists on disk for this session. */
  hasSession(sessionId: string): boolean;
  deleteBySession(sessionId: string): void;
  /** Delete every trace (console "clear sessions" — must match the in-memory clear). */
  clearAll(): void;
  /** Age-based deletion, then oldest-first deletion until the database's allocated bytes fit the budget. Returns rows removed. */
  sweep(retentionMs: number, maxTotalBytes: number): number;
  close(): void;
}

async function tryOpenTraceStore(dir: string): Promise<TraceStore | null> {
  let Database: typeof import('bun:sqlite').Database;
  try {
    ({ Database } = await import('bun:sqlite'));
  } catch {
    return null; // non-bun runtime — memory-only mode
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, 'traces.db'), { create: true });
    db.run('PRAGMA journal_mode = WAL;');
    // The file is shared with the FinOps / failure-event / quota / ratelimit
    // stores (each with its own handle), so contend politely and keep the
    // schema switch atomic.
    db.run('PRAGMA busy_timeout = 5000;');
    // The write-through path fires once per completed request, so the default
    // FULL (an fsync per commit) sits on the inference hot path. WAL + NORMAL
    // keeps the file crash-consistent and only risks losing the most recent
    // commits on power loss — acceptable for observability, which fails open
    // by contract. `synchronous` is per-connection: every hot-path handle sets
    // its own (see openFinOpsStore).
    db.run('PRAGMA synchronous = NORMAL;');
    const version = Number(
      (db.query('PRAGMA user_version').get() as { user_version?: number } | null)?.user_version ?? 0
    );
    // `user_version` is FILE-wide (SQLite has no per-table version): this store
    // is its sole owner — every other store on the file only runs
    // `CREATE TABLE IF NOT EXISTS` and must never touch it.
    //
    // The VERSION alone is not trusted: a file written by an intermediate
    // build can carry the v2 number with a different shape (observed in the
    // wild: `request_id` PK plus a NOT NULL `trace_id`, which makes every
    // write fail the NOT NULL constraint — silently, because writes fail
    // open). The rebuild below is therefore gated on the SHAPE as well.
    const cols = db
      .query('PRAGMA table_info(traces)')
      .all() as { name: string; pk: number }[];
    const byName = new Map(cols.map(c => [c.name, c]));
    const shapeIsV2 =
      cols.length === 4 &&
      byName.get('request_id')?.pk === 1 &&
      ['request_id', 'session_id', 'ts', 'data'].every(c => byName.has(c));
    if (version > DB_VERSION) {
      // A newer build already migrated this file. Forward-compat: read it as
      // it is, do not attempt a down-migration (the columns we need — data is
      // a JSON blob — are stable across versions).
    } else if (!shapeIsV2) {
      // v1 keyed records by the CALLER's trace id (PK trace_id), so a client
      // reusing one traceparent collapsed distinct requests onto one row
      // (ADR-0021). v2 keys on the gateway request id and has no trace-id
      // column at all. SQLite cannot drop a PRIMARY KEY column, hence the
      // rebuild; the whole switch runs in ONE transaction so a crash can
      // never strand half a table (a killed process leaves user_version
      // untouched and re-runs).
      //
      // Key precedence: a row that already carries a gateway `request_id`
      // keeps it (an intermediate build may have written one); only rows
      // that have none fall back to the caller value — the same value replay
      // normalization would derive.
      const migrate = db.transaction(() => {
        const hasRequestId = byName.has('request_id');
        const hasTraceId = byName.has('trace_id');
        const keyExpr =
          hasRequestId && hasTraceId
            ? "CASE WHEN request_id IS NOT NULL AND request_id <> '' THEN request_id ELSE trace_id END"
            : hasRequestId
              ? 'request_id'
              : hasTraceId
                ? 'trace_id'
                : '';
        db.run('DROP TABLE IF EXISTS traces_v2');
        db.run(`CREATE TABLE traces_v2 (
          request_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          ts INTEGER NOT NULL,
          data TEXT NOT NULL
        )`);
        if (
          keyExpr &&
          ['session_id', 'ts', 'data'].every(c => byName.has(c))
        ) {
          db.run(`INSERT OR IGNORE INTO traces_v2 (request_id, session_id, ts, data)
                  SELECT ${keyExpr}, session_id, ts, data FROM traces`);
        }
        db.run('DROP TABLE IF EXISTS traces');
        db.run('ALTER TABLE traces_v2 RENAME TO traces');
        db.run(`PRAGMA user_version = ${DB_VERSION}`);
      });
      migrate();
    }

    // v3 (ADR-0024): one-shot normalization of stored trace blobs. The old
    // `turnNumber` is renamed to `requestNumber`, and every row is stamped
    // with an explicit write-time turn identity. Before this build the only
    // boundary signal was `request.userPromptSummary` (blanked on tool-result
    // continuations), so the migration replays it into the structured fields
    // ONCE. Runtime readers stay strictly single-shaped: no dual-field
    // fallback and no text heuristic on the hot path.
    if (version < 3) {
      db.run(`UPDATE traces SET data = REPLACE(data, '"turnNumber":', '"requestNumber":')
              WHERE data LIKE '%"turnNumber":%'`);
      const rows = db
        .query('SELECT request_id, session_id, data FROM traces ORDER BY ts ASC, request_id ASC')
        .all() as { request_id: string; session_id: string; data: string }[];
      const update = db.query('UPDATE traces SET data = ? WHERE request_id = ?');
      const highWater = new Map<string, number>();
      db.transaction(() => {
        for (const row of rows) {
          let trace: Record<string, any>;
          try {
            trace = JSON.parse(row.data);
          } catch {
            continue;
          }
          if (!trace || typeof trace !== 'object' || trace.turnIndex !== undefined) continue;
          const isPromptStart = Boolean(trace.request?.userPromptSummary);
          const key = String(trace.sessionId ?? row.session_id ?? '');
          const next = (highWater.get(key) ?? 0) + (isPromptStart ? 1 : 0);
          highWater.set(key, next);
          trace.turnIndex = next > 0 ? next : null;
          trace.isPromptStart = isPromptStart;
          trace.turnDecision = isPromptStart
            ? 'new_prompt'
            : next > 0 ? 'continuation' : 'no_prompt';
          update.run([JSON.stringify(trace), row.request_id]);
        }
        db.run('PRAGMA user_version = 3');
      })();
    }
    db.run('CREATE INDEX IF NOT EXISTS idx_traces_session ON traces(session_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_traces_ts ON traces(ts)');

    const decodeTrace = (data: string): ExecutionTrace | null => {
      try {
        return normalizeReplayedTrace(JSON.parse(data));
      } catch {
        return null; // skip corrupted rows
      }
    };
    const decodeRows = (rows: { data: string }[]): ExecutionTrace[] => {
      const out: ExecutionTrace[] = [];
      for (const row of rows) {
        const trace = decodeTrace(row.data);
        if (trace) out.push(trace);
      }
      return out;
    };
    /** Allocated database bytes (page_count − freelist_count) — O(1) page counters. */
    const allocatedBytes = (): number => {
      const pages = (db.query('PRAGMA page_count').get() as { page_count?: number } | null)?.page_count ?? 0;
      const free = (db.query('PRAGMA freelist_count').get() as { freelist_count?: number } | null)?.freelist_count ?? 0;
      const size = (db.query('PRAGMA page_size').get() as { page_size?: number } | null)?.page_size ?? 0;
      return Math.max(0, pages - free) * size;
    };

    // A storage failure must stay off the hot path, but it must not be
    // INVISIBLE either: a schema drift used to turn every write into a silent
    // no-op. One warning per process makes that state visible.
    let insertWarned = false;
    return {
      insert(trace) {
        try {
          db.query('INSERT OR REPLACE INTO traces (request_id, session_id, ts, data) VALUES (?, ?, ?, ?)').run([
            trace.requestId,
            trace.sessionId,
            trace.timestamp,
            JSON.stringify(trace),
          ]);
        } catch (err) {
          // storage hiccup must not break the hot path
          if (!insertWarned) {
            insertWarned = true;
            console.warn('[trace] persist write failed — traces are NOT being stored:', err);
          }
        }
      },

      loadRecent(limit) {
        try {
          const rows = db.query('SELECT data FROM traces ORDER BY ts DESC LIMIT ?').all([limit]) as {
            data: string;
          }[];
          return decodeRows(rows).reverse();
        } catch {
          return [];
        }
      },

      listSessionIds() {
        try {
          const rows = db.query('SELECT DISTINCT session_id FROM traces').all() as { session_id: string }[];
          return rows.map(r => r.session_id).filter(Boolean);
        } catch {
          return [];
        }
      },

      loadSession(sessionId) {
        try {
          const rows = db
            .query('SELECT data FROM traces WHERE session_id = ? ORDER BY ts ASC, request_id ASC')
            .all([sessionId]) as { data: string }[];
          return decodeRows(rows);
        } catch {
          return [];
        }
      },

      loadTrace(requestId) {
        try {
          const row = db.query('SELECT data FROM traces WHERE request_id = ?').get([requestId]) as {
            data: string;
          } | null;
          return row ? (decodeTrace(row.data) ?? undefined) : undefined;
        } catch {
          return undefined;
        }
      },

      queryTraces(query) {
        try {
          const where: string[] = [];
          const params: (string | number)[] = [];
          if (query.sessionId !== undefined) {
            where.push('session_id = ?');
            params.push(query.sessionId);
          }
          if (query.sinceTs !== undefined) {
            where.push('ts >= ?');
            params.push(query.sinceTs);
          }
          if (query.untilTs !== undefined) {
            where.push('ts < ?');
            params.push(query.untilTs);
          }
          if (query.modelId !== undefined) {
            where.push("json_extract(data, '$.execution.modelUsed') = ?");
            params.push(query.modelId);
          }
          const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
          const total =
            (db.query(`SELECT COUNT(*) AS c FROM traces ${clause}`).get(params) as { c?: number } | null)?.c ?? 0;
          const rows = db
            .query(`SELECT data FROM traces ${clause} ORDER BY ts DESC, request_id DESC LIMIT ? OFFSET ?`)
            .all([...params, query.limit, query.offset]) as { data: string }[];
          return { total, data: decodeRows(rows) };
        } catch {
          return { total: 0, data: [] };
        }
      },

      scanTraces(range, visit) {
        const where: string[] = [];
        const params: number[] = [];
        if (range.sinceTs !== undefined) {
          where.push('ts >= ?');
          params.push(range.sinceTs);
        }
        if (range.untilTs !== undefined) {
          where.push('ts < ?');
          params.push(range.untilTs);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        try {
          const stmt = db.query(`SELECT data FROM traces ${clause} ORDER BY ts ASC`);
          for (const row of stmt.iterate(...params) as IterableIterator<{ data: string }>) {
            const trace = decodeTrace(row.data);
            if (trace) visit(trace);
          }
        } catch {
          // Fail open: an unreadable store contributes nothing to the aggregate.
        }
      },

      /**
       * Only a trace that POSITIVELY names another principal blocks a delete;
       * a row with no recorded key (pre-ownership data) never blocks. Fails
       * CLOSED on a query error: an unreadable store must never authorize
       * deleting another owner's traces, and the console surfaces the conflict.
       */
      hasOtherOwner(sessionId, keyId) {
        try {
          return Boolean(db.query(`SELECT 1 FROM traces WHERE session_id = ?
            AND COALESCE(json_extract(data, '$.apiKey.id'), '') <> ''
            AND COALESCE(json_extract(data, '$.apiKey.id'), '') <> ? LIMIT 1`).get([sessionId, keyId]));
        } catch {
          return true;
        }
      },

      distinctOwners(sessionId) {
        const rows = db.query(`SELECT DISTINCT json_extract(data, '$.apiKey.id') AS owner
          FROM traces WHERE session_id = ?
            AND COALESCE(json_extract(data, '$.apiKey.id'), '') <> ''`).all([sessionId]) as { owner: string }[];
        return new Set(rows.map(r => r.owner).filter(Boolean));
      },

      hasSession(sessionId) {
        try {
          return Boolean(db.query('SELECT 1 FROM traces WHERE session_id = ? LIMIT 1').get([sessionId]));
        } catch {
          return true;
        }
      },

      deleteBySession(sessionId) {
        try {
          db.query('DELETE FROM traces WHERE session_id = ?').run([sessionId]);
        } catch {
          // ignore
        }
      },

      clearAll() {
        try {
          db.query('DELETE FROM traces').run();
        } catch {
          // ignore
        }
      },

      sweep(retentionMs, maxTotalBytes) {
        let deleted = 0;
        try {
          deleted += db.query('DELETE FROM traces WHERE ts < ?').run([Date.now() - retentionMs]).changes;
          // Size budget: gauge the database's allocated bytes (O(1) page
          // counters) instead of SUM(LENGTH(data)) — a full payload scan costs
          // seconds at a GiB-scale budget and ran once per batch. The shared
          // file also holds the rollup/ledger tables, so the budget covers the
          // whole database. Drop the oldest trace rows in batches until usage
          // fits.
          for (let i = 0; i < 200; i++) {
            if (allocatedBytes() <= maxTotalBytes) break;
            const changes = db
              .query('DELETE FROM traces WHERE request_id IN (SELECT request_id FROM traces ORDER BY ts ASC LIMIT 500)')
              .run().changes;
            if (changes === 0) break;
            deleted += changes;
          }
        } catch {
          // ignore
        }
        return deleted;
      },

      close() {
        try {
          db.close();
        } catch {
          // ignore
        }
      },
    };
  } catch (err) {
    // Logged, never silent: a failed open (lock contention during the
    // v1→v2 rebuild, corrupt file, permissions) degrades the store to
    // memory-only, and that state must be visible — otherwise "traces
    // stopped persisting" looks exactly like "no traffic".
    console.warn('[trace] store open failed:', err);
    return null;
  }
}

/**
 * Open the durable trace store, retrying ONCE. The first attempt can lose a
 * lock race with the OUTGOING process during a hot restart (the schema
 * rebuild needs the write lock; `busy_timeout` absorbs 5s of contention).
 */
export async function openTraceStore(dir: string): Promise<TraceStore | null> {
  const first = await tryOpenTraceStore(dir);
  if (first) return first;
  await delay(1000);
  return tryOpenTraceStore(dir);
}

/**
 * Open the FinOps cumulative-totals store on the SAME on-disk file the
 * trace store uses (`<dir>/traces.db`) but with an independent `bun:sqlite`
 * handle. The two stores never need cross-table transactions — the trace
 * store only writes the `traces` table and the FinOps store only writes
 * `finops_totals` / `finops_meta` — so separate handles give us fault
 * isolation (one handle's WAL contention can never block the other) and
 * let the trace store's `db` stay a private implementation detail.
 *
 * Schema (idempotent CREATE):
 *   finops_totals(key TEXT PK, value REAL) — only 2 rows: totalRequests,
 *                                            fallbackCount (cumulative
 *                                            counters that must survive
 *                                            restart; per-request tier /
 *                                            token / cost / latency
 *                                            numbers stay in process
 *                                            memory and reset to zero
 *                                            on restart)
 *   finops_meta(key TEXT PK, value TEXT)   — since / lastWriteTs
 *
 * The store is fail-open: every write is in a try/catch and an SQLite
 * error must never break the inference hot path. Hydration reports back
 * the snapshot so the caller can mark `getStats().persistence.persistent`
 * accurately for the console UI.
 */
export interface FinOpsStore {
  /** Load the current totals snapshot (returns {} when the table is empty). */
  hydrate(): { totals: Record<string, number>; meta: { since: number; lastWriteTs: number | null } };
  /**
   * Increment totalRequests by 1; if `fallback` is true also increment
   * fallbackCount by 1. Always bumps `lastWriteTs` to `ts`. One UPSERT
   * pair + one meta UPDATE, all in a single transaction.
   */
  bumpRequestCount(fallback: boolean, ts: number): void;
  /** Clear all counters; reset `since` to now; remove `lastWriteTs`. */
  reset(now: number): void;
  close(): void;
}

export async function openFinOpsStore(dir: string): Promise<FinOpsStore | null> {
  let Database: typeof import('bun:sqlite').Database;
  try {
    ({ Database } = await import('bun:sqlite'));
  } catch {
    return null; // non-bun runtime — caller falls back to memory-only mode
  }

  let db: import('bun:sqlite').Database;
  try {
    fs.mkdirSync(dir, { recursive: true });
    db = new Database(path.join(dir, 'traces.db'), { create: true });
    db.run('PRAGMA journal_mode = WAL;');
    // Same hot-path rationale as tryOpenTraceStore: one counter transaction per
    // completed request must not pay an fsync.
    db.run('PRAGMA synchronous = NORMAL;');
    db.run(`CREATE TABLE IF NOT EXISTS finops_totals (
      key TEXT PRIMARY KEY,
      value REAL NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS finops_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  } catch {
    return null; // db open/init failed — caller falls back to memory-only mode
  }

  return {
    hydrate() {
      const totals: Record<string, number> = {};
      try {
        const rows = db
          .query('SELECT key, value FROM finops_totals')
          .all() as { key: string; value: number }[];
        for (const r of rows) totals[r.key] = r.value;
      } catch {
        // ignore — start from zero
      }
      const meta = { since: 0, lastWriteTs: null as number | null };
      try {
        const rows = db
          .query("SELECT key, value FROM finops_meta WHERE key IN ('since','lastWriteTs')")
          .all() as { key: string; value: string }[];
        for (const r of rows) {
          const n = Number(r.value);
          if (r.key === 'since') meta.since = Number.isFinite(n) ? n : 0;
          else if (r.key === 'lastWriteTs') meta.lastWriteTs = Number.isFinite(n) ? n : null;
        }
      } catch {
        // ignore
      }
      // First-boot marker: if `since` is missing (fresh install or a
      // previous run never wrote it), write one now so the value is
      // stable across subsequent `record()` calls. INSERT OR IGNORE is
      // safe — if `since` already exists we leave it alone. This means
      // the very first `record()` of a fresh gateway seeds `since` to
      // roughly the construction time, which is what the console
      // surfaces as the "accumulated since X" banner.
      if (meta.since === 0) {
        const now = Date.now();
        try {
          db.query(
            'INSERT OR IGNORE INTO finops_meta(key,value) VALUES(?, ?)'
          ).run(['since', String(now)]);
          meta.since = now;
        } catch {
          // ignore — caller will fall back to in-memory construction time
        }
      }
      return { totals, meta };
    },

    bumpRequestCount(fallback, ts) {
      try {
        const txn = db.transaction(() => {
          // totalRequests — always +1
          db.query(
            'INSERT INTO finops_totals(key, value) VALUES(?, 1) ' +
              'ON CONFLICT(key) DO UPDATE SET value = value + 1'
          ).run(['totalRequests']);
          // fallbackCount — +1 only when this request fell back
          if (fallback) {
            db.query(
              'INSERT INTO finops_totals(key, value) VALUES(?, 1) ' +
                'ON CONFLICT(key) DO UPDATE SET value = value + 1'
            ).run(['fallbackCount']);
          }
          // lastWriteTs — bump to the current wall clock
          db.query(
            'INSERT INTO finops_meta(key,value) VALUES(?,?) ' +
              'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
          ).run(['lastWriteTs', String(ts)]);
        });
        txn();
      } catch {
        // fail open — observability must not break the hot path
      }
    },

    reset(now) {
      try {
        const txn = db.transaction(() => {
          db.run('DELETE FROM finops_totals');
          db.run('DELETE FROM finops_meta WHERE key = ?', ['lastWriteTs']);
          db.query(
            'INSERT INTO finops_meta(key,value) VALUES(?,?) ' +
              'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
          ).run(['since', String(now)]);
        });
        txn();
      } catch {
        // ignore
      }
    },

    close() {
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * One hourly rollup delta/row keyed by `(hourTs, apiKeyId, model, provider,
 * tier, effort, wire, clientId, egress)`. All dimension ids are non-null
 * normalized strings (`''` for anonymous API key, `'unknown'` for absent
 * dimensions), matching `TraceTracker`'s live grouping vocabulary — except
 * `model`, which stores the raw registered id (`provider/model`) and is
 * normalized to the provider-less model-axis id at READ time, so no stored
 * rollup row needs rewriting.
 */
export interface UsageRollupRow {
  hourTs: number;
  apiKeyId: string;
  apiKeyName: string;
  /** Raw registered model id (`provider/model` or a bare hand-configured id). */
  model: string;
  provider: string;
  tier: string;
  effort: string;
  wire: string;
  clientId: string;
  clientName: string;
  egress: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unpricedRequests: number;
  latencyMsSum: number;
  genOutputTokens: number;
  genMsSum: number;
  degradedRequests: number;
}

/**
 * Durable hourly usage rollup store on the shared `<dir>/traces.db` file with
 * its own independent `bun:sqlite` handle (same fault-isolation contract as
 * `openFinOpsStore`: only `CREATE TABLE IF NOT EXISTS`, never touches
 * `PRAGMA user_version`, and every write fails open so observability never
 * interrupts the inference hot path).
 *
 * Keeps compact hourly aggregates for up to a year so the calendar heatmap and
 * historical stacked timelines survive both the in-memory ring eviction and
 * the 30-day per-request trace sweep.
 */
export interface UsageRollupStore {
  /** Accumulate one request's metrics into its UTC-hour bucket. */
  record(delta: UsageRollupRow): void;
  /**
   * Query hourly rollup rows in `[sinceHourTs, untilHourTs)` (either bound
   * optional; inclusive lower bound, exclusive upper bound).
   */
  queryRange(sinceHourTs?: number, untilHourTs?: number): UsageRollupRow[];
  /** Drop hourly buckets older than `retentionMs`. */
  sweep(retentionMs: number): void;
  /** Clear every rollup row (used by tests / explicit operator reset). */
  clearAll(): void;
  close(): void;
}

const ROLLUP_UPSERT_SQL = `
  INSERT INTO usage_hourly_rollup (
    hour_ts, api_key_id, api_key_name, model, provider, tier, effort, wire,
    client_id, client_name, egress,
    requests, input_tokens, output_tokens, cached_tokens, cost_usd,
    unpriced_requests, latency_ms_sum, gen_output_tokens, gen_ms_sum, degraded_requests
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(hour_ts, api_key_id, model, provider, tier, effort, wire, client_id, egress)
  DO UPDATE SET
    api_key_name = CASE WHEN excluded.api_key_name <> '' THEN excluded.api_key_name ELSE usage_hourly_rollup.api_key_name END,
    client_name = CASE WHEN excluded.client_name <> '' THEN excluded.client_name ELSE usage_hourly_rollup.client_name END,
    requests = usage_hourly_rollup.requests + excluded.requests,
    input_tokens = usage_hourly_rollup.input_tokens + excluded.input_tokens,
    output_tokens = usage_hourly_rollup.output_tokens + excluded.output_tokens,
    cached_tokens = usage_hourly_rollup.cached_tokens + excluded.cached_tokens,
    cost_usd = usage_hourly_rollup.cost_usd + excluded.cost_usd,
    unpriced_requests = usage_hourly_rollup.unpriced_requests + excluded.unpriced_requests,
    latency_ms_sum = usage_hourly_rollup.latency_ms_sum + excluded.latency_ms_sum,
    gen_output_tokens = usage_hourly_rollup.gen_output_tokens + excluded.gen_output_tokens,
    gen_ms_sum = usage_hourly_rollup.gen_ms_sum + excluded.gen_ms_sum,
    degraded_requests = usage_hourly_rollup.degraded_requests + excluded.degraded_requests
`;

function rollupRowParams(d: UsageRollupRow): (string | number)[] {
  return [
    d.hourTs,
    d.apiKeyId,
    d.apiKeyName,
    d.model,
    d.provider,
    d.tier,
    d.effort,
    d.wire,
    d.clientId,
    d.clientName,
    d.egress,
    d.requests,
    d.inputTokens,
    d.outputTokens,
    d.cachedTokens,
    d.costUsd,
    d.unpricedRequests,
    d.latencyMsSum,
    d.genOutputTokens,
    d.genMsSum,
    d.degradedRequests,
  ];
}

async function tryOpenUsageRollupStore(
  dir: string,
  extractDelta: (trace: ExecutionTrace) => UsageRollupRow,
): Promise<UsageRollupStore | null> {
  let Database: typeof import('bun:sqlite').Database;
  try {
    ({ Database } = await import('bun:sqlite'));
  } catch {
    return null; // non-bun runtime — memory-only fallback
  }

  let db: import('bun:sqlite').Database;
  try {
    fs.mkdirSync(dir, { recursive: true });
    db = new Database(path.join(dir, 'traces.db'), { create: true });
    db.run('PRAGMA journal_mode = WAL;');
    db.run('PRAGMA busy_timeout = 5000;');
    db.run('PRAGMA synchronous = NORMAL;');
    db.run(`CREATE TABLE IF NOT EXISTS usage_hourly_rollup (
      hour_ts INTEGER NOT NULL,
      api_key_id TEXT NOT NULL,
      api_key_name TEXT NOT NULL,
      model TEXT NOT NULL,
      provider TEXT NOT NULL,
      tier TEXT NOT NULL,
      effort TEXT NOT NULL,
      wire TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL,
      egress TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      unpriced_requests INTEGER NOT NULL DEFAULT 0,
      latency_ms_sum REAL NOT NULL DEFAULT 0,
      gen_output_tokens INTEGER NOT NULL DEFAULT 0,
      gen_ms_sum REAL NOT NULL DEFAULT 0,
      degraded_requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_ts, api_key_id, model, provider, tier, effort, wire, client_id, egress)
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_usage_rollup_hour ON usage_hourly_rollup(hour_ts)');
    db.run(`CREATE TABLE IF NOT EXISTS usage_rollup_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);

    // One-shot backfill from existing `traces` rows on first upgrade so users
    // immediately see their persisted trace history in the heatmap & timeline.
    const backfilled = db
      .query("SELECT value FROM usage_rollup_meta WHERE key = 'backfilled_v1'")
      .get() as { value?: string } | null;
    if (!backfilled) {
      const hasTracesTable = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'traces'")
        .get() as { name?: string } | null;
      const upsert = db.query(ROLLUP_UPSERT_SQL);
      db.transaction(() => {
        if (hasTracesTable) {
          const rows = db.query('SELECT data FROM traces ORDER BY ts ASC').all() as { data: string }[];
          for (const r of rows) {
            try {
              const trace = normalizeReplayedTrace(JSON.parse(r.data));
              if (!trace) continue;
              upsert.run(rollupRowParams(extractDelta(trace)));
            } catch {
              // skip corrupted trace payload
            }
          }
        }
        db.query('INSERT OR REPLACE INTO usage_rollup_meta (key, value) VALUES (?, ?)').run([
          'backfilled_v1',
          String(Date.now()),
        ]);
      })();
    }
  } catch (err) {
    console.warn('[trace] usage rollup store open failed:', err);
    return null;
  }

  let writeWarned = false;
  const upsertStmt = db.query(ROLLUP_UPSERT_SQL);

  return {
    record(delta) {
      try {
        upsertStmt.run(rollupRowParams(delta));
      } catch (err) {
        if (!writeWarned) {
          writeWarned = true;
          console.warn('[trace] usage rollup write failed:', err);
        }
      }
    },

    queryRange(sinceHourTs, untilHourTs) {
      try {
        const clauses: string[] = [];
        const params: number[] = [];
        if (typeof sinceHourTs === 'number' && Number.isFinite(sinceHourTs)) {
          clauses.push('hour_ts >= ?');
          params.push(Math.floor(sinceHourTs));
        }
        if (typeof untilHourTs === 'number' && Number.isFinite(untilHourTs)) {
          clauses.push('hour_ts < ?');
          params.push(Math.floor(untilHourTs));
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const rows = db
          .query(
            `SELECT
              hour_ts, api_key_id, api_key_name, model, provider, tier, effort, wire,
              client_id, client_name, egress,
              requests, input_tokens, output_tokens, cached_tokens, cost_usd,
              unpriced_requests, latency_ms_sum, gen_output_tokens, gen_ms_sum, degraded_requests
             FROM usage_hourly_rollup
             ${where}
             ORDER BY hour_ts ASC`,
          )
          .all(params) as Array<{
            hour_ts: number;
            api_key_id: string;
            api_key_name: string;
            model: string;
            provider: string;
            tier: string;
            effort: string;
            wire: string;
            client_id: string;
            client_name: string;
            egress: string;
            requests: number;
            input_tokens: number;
            output_tokens: number;
            cached_tokens: number;
            cost_usd: number;
            unpriced_requests: number;
            latency_ms_sum: number;
            gen_output_tokens: number;
            gen_ms_sum: number;
            degraded_requests: number;
          }>;
        return rows.map((r) => ({
          hourTs: Number(r.hour_ts) || 0,
          apiKeyId: r.api_key_id,
          apiKeyName: r.api_key_name,
          model: r.model,
          provider: r.provider,
          tier: r.tier,
          effort: r.effort,
          wire: r.wire,
          clientId: r.client_id,
          clientName: r.client_name,
          egress: r.egress,
          requests: Number(r.requests) || 0,
          inputTokens: Number(r.input_tokens) || 0,
          outputTokens: Number(r.output_tokens) || 0,
          cachedTokens: Number(r.cached_tokens) || 0,
          costUsd: Number(r.cost_usd) || 0,
          unpricedRequests: Number(r.unpriced_requests) || 0,
          latencyMsSum: Number(r.latency_ms_sum) || 0,
          genOutputTokens: Number(r.gen_output_tokens) || 0,
          genMsSum: Number(r.gen_ms_sum) || 0,
          degradedRequests: Number(r.degraded_requests) || 0,
        }));
      } catch {
        return [];
      }
    },

    sweep(retentionMs) {
      try {
        const cutoff = Math.floor((Date.now() - retentionMs) / 3_600_000) * 3_600_000;
        db.query('DELETE FROM usage_hourly_rollup WHERE hour_ts < ?').run([cutoff]);
      } catch {
        // ignore
      }
    },

    clearAll() {
      try {
        db.query('DELETE FROM usage_hourly_rollup').run();
      } catch {
        // ignore
      }
    },

    close() {
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Open the durable hourly usage rollup store, retrying once across hot-restart
 * lock contention (matches `openTraceStore`).
 */
export async function openUsageRollupStore(
  dir: string,
  extractDelta: (trace: ExecutionTrace) => UsageRollupRow,
): Promise<UsageRollupStore | null> {
  const first = await tryOpenUsageRollupStore(dir, extractDelta);
  if (first) return first;
  await delay(1000);
  return tryOpenUsageRollupStore(dir, extractDelta);
}
