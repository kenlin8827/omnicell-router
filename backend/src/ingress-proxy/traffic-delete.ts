import { Worker } from 'node:worker_threads';
import { compiledSnapshotExe } from '../cli/paths.js';
import type { HistoryDeleteResult, HistoryDeleteTarget } from './traffic-delete.worker.js';

/**
 * Single-flight singleton for the persisted history delete (ADR-0017 §5).
 *
 * The console asks; the gateway runs AT MOST ONE rewrite at a time, in a
 * worker thread, and reports it through one status record. There is no job id
 * and no queue: a second request while one is in flight is answered `busy`,
 * which is the whole duplicate-submission guard the UI needs.
 */

export interface HistoryDeleteStatus {
  state: 'idle' | 'running' | 'done' | 'failed';
  startedAt?: number;
  finishedAt?: number;
  filesDone: number;
  filesTotal: number;
  deleted: HistoryDeleteResult;
  error?: string;
}

let status: HistoryDeleteStatus = { state: 'idle', filesDone: 0, filesTotal: 0, deleted: { proxy: 0, plugins: {} } };

export function historyDeleteStatus(): HistoryDeleteStatus {
  return status;
}

/**
 * Compiled sidecar: a plain path, resolved against the compiled ENTRY ROOT —
 * a snapshot cannot resolve a worker through `import.meta.url` (Bun issue
 * #16869), so the worker ships as a SECOND entrypoint (`build-sidecar.ts`),
 * and the root is the entries' common directory (`backend/src`).
 * Dev / `node dist`: the URL form, which Bun maps `.js` → `.ts`.
 */
function createWorker(target: HistoryDeleteTarget): Worker {
  if (compiledSnapshotExe()) return new Worker('./ingress-proxy/traffic-delete.worker.ts', { workerData: target });
  return new Worker(new URL('./traffic-delete.worker.js', import.meta.url), { workerData: target });
}

/** Start the one allowed run; false means a run is already in flight. */
export function startHistoryDelete(target: HistoryDeleteTarget): boolean {
  if (status.state === 'running') return false;
  status = { state: 'running', startedAt: Date.now(), filesDone: 0, filesTotal: 0, deleted: { proxy: 0, plugins: {} } };
  let worker: Worker;
  try {
    worker = createWorker(target);
  } catch (err) {
    status = { ...status, state: 'failed', finishedAt: Date.now(), error: err instanceof Error ? err.message : String(err) };
    return true;
  }
  worker.on('message', (msg: unknown) => {
    if (status.state !== 'running') return;
    const m = msg as { type?: string; filesDone?: number; filesTotal?: number; deleted?: HistoryDeleteResult; message?: string };
    if (m?.type === 'progress') {
      status = { ...status, filesDone: m.filesDone ?? 0, filesTotal: m.filesTotal ?? 0, deleted: m.deleted ?? status.deleted };
    } else if (m?.type === 'done') {
      status = {
        ...status,
        state: 'done',
        finishedAt: Date.now(),
        filesDone: m.filesTotal ?? status.filesDone,
        filesTotal: m.filesTotal ?? status.filesTotal,
        deleted: m.deleted ?? status.deleted,
      };
    } else if (m?.type === 'error') {
      status = { ...status, state: 'failed', finishedAt: Date.now(), error: m.message ?? 'delete worker failed' };
    }
  });
  worker.on('error', (err) => {
    if (status.state !== 'running') return;
    status = { ...status, state: 'failed', finishedAt: Date.now(), error: err instanceof Error ? err.message : String(err) };
  });
  worker.on('exit', (code) => {
    if (status.state !== 'running') return;
    status = { ...status, state: 'failed', finishedAt: Date.now(), error: `delete worker exited with code ${code}` };
  });
  return true;
}
