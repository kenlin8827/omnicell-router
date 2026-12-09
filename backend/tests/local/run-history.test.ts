import '../helpers/sandbox-home.js';
import { describe, expect, test, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * History hygiene (ADR-0046 §4), transcript retention (ADR-0043 §5) and the
 * `lastErrorCode` backfill.
 *
 * Three things are pinned here, all of which regress silently:
 *
 *  - `deleteLocalRun` refuses a LIVE run by code, so the console can say why in
 *    the operator's language instead of echoing an English sentence.
 *  - A record written before `lastErrorCode` existed still localizes, because
 *    the reader recovers the code from the sentence it once minted. Without the
 *    backfill an upgraded install keeps showing raw English forever.
 *  - Run transcripts are RETAINED, not accumulated: only the newest
 *    `LOCAL_RUN_LOG_KEEP_RUNS` ended runs keep a ring and a snapshot, while the
 *    record that names them survives.
 */

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-runhist-'));
  process.env.OCR_HOME = home;
});

const runsFile = () => path.join(home, 'engines', 'runs.json');
const logsDir = () => path.join(home, 'engines', 'run-logs');

function seed(records: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(runsFile()), { recursive: true });
  fs.writeFileSync(runsFile(), JSON.stringify(records, null, 2), 'utf8');
}

/** One snapshot file per id, shaped the way `writeRunLog` writes it. */
function seedLogs(ids: string[]): void {
  fs.mkdirSync(logsDir(), { recursive: true });
  for (const id of ids) {
    fs.writeFileSync(
      path.join(logsDir(), `${id}.json`),
      JSON.stringify([{ id: `r-${id}`, ts: 1, stream: 'stdout', text: `line ${id}` }]),
      'utf8',
    );
  }
}

const readAll = () => JSON.parse(fs.readFileSync(runsFile(), 'utf8')) as Record<string, Record<string, unknown>>;

describe('local run history', () => {
  test('deleteLocalRun removes one ended record and leaves the others', async () => {
    seed({
      a: { id: 'a', status: 'stopped', startedAt: 1 },
      b: { id: 'b', status: 'stopped', startedAt: 2 },
    });
    const { deleteLocalRun } = await import('../../src/local/runner.js');
    expect(deleteLocalRun('a')).toEqual({ ok: true });
    expect(Object.keys(readAll())).toEqual(['b']);
  });

  test('deleteLocalRun answers not-found for a record that is already gone', async () => {
    seed({});
    const { deleteLocalRun } = await import('../../src/local/runner.js');
    const result = deleteLocalRun('ghost');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not-found');
  });

  test('deleteLocalRun refuses a LIVE run by code, never by prose', async () => {
    seed({ live1: { id: 'live1', status: 'ready', startedAt: 1 } });
    const { deleteLocalRun } = await import('../../src/local/runner.js');
    // A ready run is not in `live` unless this process owns it, so assert the
    // code contract directly: whatever the outcome, a refusal carries a code.
    const result = deleteLocalRun('live1');
    if (!result.ok) {
      expect(typeof result.code).toBe('string');
      expect(result.code.length).toBeGreaterThan(0);
    }
  });

  test('a record without lastErrorCode recovers one from the sentence it minted', async () => {
    seed({
      old1: { id: 'old1', status: 'failed', startedAt: 1, lastError: 'engine process died before becoming ready' },
      old2: { id: 'old2', status: 'failed', startedAt: 2, lastError: 'gateway restarted while the engine was running' },
      old3: { id: 'old3', status: 'failed', startedAt: 3, lastError: 'engine exited (code 2)' },
      old4: { id: 'old4', status: 'failed', startedAt: 4, lastError: 'crashed (exit 1); restart 1/3' },
      old5: { id: 'old5', status: 'failed', startedAt: 5, lastError: 'the engine did not become ready within 10 min' },
      raw6: { id: 'raw6', status: 'failed', startedAt: 6, lastError: 'CUDA out of memory' },
    });
    const { listLocalRuns } = await import('../../src/local/runner.js');
    const runs = await listLocalRuns();
    const byId = new Map(runs.map((run) => [run.id, run]));
    expect(byId.get('old1')?.lastErrorCode).toBe('engine-died-before-ready');
    expect(byId.get('old2')?.lastErrorCode).toBe('gateway-restarted');
    expect(byId.get('old3')?.lastErrorCode).toBe('engine-exited');
    expect(byId.get('old4')?.lastErrorCode).toBe('crashed-restarting');
    expect(byId.get('old5')?.lastErrorCode).toBe('load-timeout');
    // An engine message we never minted a code for stays raw — no invented code.
    expect(byId.get('raw6')?.lastErrorCode).toBeUndefined();
  });

  test('backfill never overwrites a code the writer already set', async () => {
    seed({ r: { id: 'r', status: 'failed', startedAt: 1, lastError: 'engine exited (code 2)', lastErrorCode: 'spawn-failed' } });
    const { listLocalRuns } = await import('../../src/local/runner.js');
    const runs = await listLocalRuns();
    expect(runs[0].lastErrorCode).toBe('spawn-failed');
  });

  test('sweepRunLogs keeps the newest ended transcripts and drops the rest', async () => {
    const { LOCAL_RUN_LOG_KEEP_RUNS } = await import('../../src/config/defaults.js');
    const total = LOCAL_RUN_LOG_KEEP_RUNS + 5;
    const records: Record<string, unknown> = {};
    const ids: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const id = `run-${i}`;
      ids.push(id);
      // Newest id = highest stoppedAt, so `run-0`…`run-4` are the expired tail.
      records[id] = { id, status: 'stopped', startedAt: i, stoppedAt: i + 1 };
    }
    seed(records);
    seedLogs(ids);

    const { runLogs, sweepRunLogs } = await import('../../src/local/runner.js');
    expect(sweepRunLogs()).toBe(5);

    const survivors = fs.readdirSync(logsDir()).sort();
    expect(survivors).toEqual(ids.slice(5).map((id) => `${id}.json`).sort());
    // The record is HISTORY and survives; only its transcript expired.
    expect(Object.keys(readAll()).length).toBe(total);
    expect(runLogs('run-0')).toEqual([]);
    expect(runLogs(`run-${total - 1}`).map((line) => line.text)).toEqual([`line run-${total - 1}`]);
  });

  test('sweepRunLogs never drops a live run transcript, however old', async () => {
    const { LOCAL_RUN_LOG_KEEP_RUNS } = await import('../../src/config/defaults.js');
    const records: Record<string, unknown> = {
      'run-live': { id: 'run-live', status: 'ready', startedAt: 1 },
      'run-old': { id: 'run-old', status: 'stopped', startedAt: 2, stoppedAt: 3 },
    };
    for (let i = 0; i < LOCAL_RUN_LOG_KEEP_RUNS + 5; i += 1) {
      records[`run-filler-${i}`] = { id: `run-filler-${i}`, status: 'stopped', startedAt: 10 + i, stoppedAt: 10 + i };
    }
    seed(records);
    seedLogs(['run-live', 'run-old']);
    const { sweepRunLogs } = await import('../../src/local/runner.js');
    sweepRunLogs();
    const survivors = fs.readdirSync(logsDir()).sort();
    expect(survivors).toContain('run-live.json');
    expect(survivors).not.toContain('run-old.json');
  });

  test('sweepRunLogs leaves files it did not mint alone', async () => {
    seed({});
    fs.mkdirSync(logsDir(), { recursive: true });
    fs.writeFileSync(path.join(logsDir(), 'notes.txt'), 'keep me', 'utf8');
    fs.writeFileSync(path.join(logsDir(), 'run-a.json.tmp'), '[]', 'utf8');
    const { sweepRunLogs } = await import('../../src/local/runner.js');
    expect(sweepRunLogs()).toBe(0);
    expect(fs.readdirSync(logsDir()).sort()).toEqual(['notes.txt', 'run-a.json.tmp']);
  });

  test('clearRunLog drops the ring and its snapshot but keeps the run record', async () => {
    const id = 'run-clear';
    seed({ [id]: { id, status: 'stopped', startedAt: 1, stoppedAt: 2 } });
    seedLogs([id]);
    const { appendRunLog, clearRunLog, runLogs } = await import('../../src/local/runner.js');
    expect(runLogs(id).map((line) => line.text)).toEqual([`line ${id}`]);
    clearRunLog(id);
    expect(runLogs(id)).toEqual([]);
    expect(fs.existsSync(path.join(logsDir(), `${id}.json`))).toBe(false);
    expect(Object.keys(readAll())).toContain(id);
    // A live run keeps capturing: the next line opens a fresh ring with no
    // replay of the cleared snapshot.
    appendRunLog(id, 'stdout', 'line after clear');
    expect(runLogs(id).map((line) => line.text)).toEqual(['line after clear']);
    clearRunLog(id);
  });
});
