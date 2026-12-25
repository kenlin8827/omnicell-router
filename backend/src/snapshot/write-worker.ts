import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import { ensureDirSync, storeMediaPayload } from './media-fs.js';
import { offloadInputMedia, offloadOutputMedia } from './media.js';
import { SNAPSHOT_SCHEMA, type SnapshotIncompleteMarker, type SnapshotTurn } from './types.js';

/**
 * Snapshot write WORKER — the per-request assembly that used to run on the
 * gateway's main thread now runs here.
 *
 * What it takes off the loop: base64 decode + sha256 for every inline image,
 * the content-addressed media write (`writeFileSync` + `renameWithRetry`,
 * which busy-waits through Windows AV contention), `JSON.stringify` of the
 * whole turn, and `Buffer.byteLength`. For a 4 MB agent transcript those were
 * 4–30 ms of event-loop time per completed request — paid AFTER the client's
 * last chunk, so it stalled every other in-flight stream instead of that one.
 *
 * Ordering: the worker writes the media payloads BEFORE the transcript line
 * lands (a line must never reference a payload that is not durable yet), and
 * asks the main thread to register the digests first — `pendingMedia` lives
 * there because it guards the hourly sweep, which also lives there. Turns and
 * flush calls are processed strictly in arrival order, so `flush()` observing
 * a `flushed` reply means every turn posted before it is on disk.
 */

export interface SnapshotWorkerConfig {
  type: 'config';
  rootDir: string;
  maxTurnBytes: number;
}

export interface SnapshotWorkerTurn {
  type: 'turn';
  id: number;
  sessionId: string;
  file: string;
  turn: SnapshotTurn;
}

export interface SnapshotWorkerFlush {
  type: 'flush';
  id: number;
}

/** Main -> worker: the digests are registered, the payloads may be referenced. */
export interface SnapshotWorkerMediaAck {
  type: 'media-ack';
  id: number;
}

/** Main -> worker: clear halted session state after delete, import, or dir switch. */
export interface SnapshotWorkerUnhalt {
  type: 'unhalt';
  sessionId?: string;
}

export type SnapshotWorkerRequest =
  | SnapshotWorkerConfig
  | SnapshotWorkerTurn
  | SnapshotWorkerFlush
  | SnapshotWorkerMediaAck
  | SnapshotWorkerUnhalt;

export interface SnapshotWorkerMedia {
  type: 'media';
  id: number;
  keys: string[];
}

export interface SnapshotWorkerWritten {
  type: 'written';
  id: number;
}

export interface SnapshotWorkerHalt {
  type: 'halt';
  id: number;
  sessionId: string;
  refusedBytes: number;
  limitBytes: number;
}

export interface SnapshotWorkerFailed {
  type: 'failed';
  id: number;
  message: string;
}

export interface SnapshotWorkerFlushed {
  type: 'flushed';
  id: number;
}

export type SnapshotWorkerResponse =
  | SnapshotWorkerMedia
  | SnapshotWorkerWritten
  | SnapshotWorkerHalt
  | SnapshotWorkerFailed
  | SnapshotWorkerFlushed;

let rootDir = '';
let maxTurnBytes = Number.POSITIVE_INFINITY;
const halted = new Set<string>();
const mediaAcks = new Map<number, () => void>();

function post(message: SnapshotWorkerResponse): void {
  parentPort?.postMessage(message);
}

function appendMarker(file: string, turn: SnapshotTurn, refusedBytes: number): void {
  const marker: SnapshotIncompleteMarker = {
    schema: SNAPSHOT_SCHEMA,
    kind: 'incomplete',
    ownerHash: turn.ownerHash,
    reason: 'turn-cap',
    turnIndex: turn.turnIndex,
    requestId: turn.requestId,
    ts: turn.ts,
    refusedBytes,
    limitBytes: maxTurnBytes,
  };
  try {
    ensureDirSync(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(marker) + '\n', 'utf8');
  } catch {
    // Already halted in memory; the marker is best-effort.
  }
  console.warn(
    `[snapshot] session ${turn.sessionId} halted (turn-cap): ` +
      `turn ${turn.turnIndex ?? 'none'} needs ${refusedBytes} bytes, limit ${maxTurnBytes} — export will refuse`
  );
}

async function handleTurn(message: SnapshotWorkerTurn): Promise<void> {
  const { id, file, turn } = message;
  if (halted.has(message.sessionId)) {
    post({ type: 'written', id });
    return;
  }

  // Pass 1 — PROBE: a sink that returns false keeps `media.ts` from rewriting
  // the payload in place, so this pass only discovers digests. They are
  // registered on the main thread BEFORE any payload file exists, which is
  // what makes the sweep guard airtight for the whole media-write window.
  const probed = new Set<string>();
  const probe = (_raw: Buffer, sha: string, ext: string): boolean => {
    probed.add(`${sha}.${ext}`);
    return false;
  };
  offloadInputMedia(turn.request.input, probe);
  offloadOutputMedia(turn.response.output, probe);
  if (probed.size) {
    post({ type: 'media', id, keys: [...probed] });
    await new Promise<void>((resolve) => mediaAcks.set(id, resolve));
  }

  // Pass 2 — OFFLOAD: writes the payloads and rewrites the sources in place,
  // exactly as the inline path does (a failed write keeps the inline bytes).
  const media = {
    ...offloadInputMedia(turn.request.input, (raw, sha, ext) => storeMediaPayload(rootDir, raw, sha, ext)).entries,
    ...offloadOutputMedia(turn.response.output, (raw, sha, ext) => storeMediaPayload(rootDir, raw, sha, ext)).entries,
  };
  if (Object.keys(media).length) turn.media = media;

  let line: string;
  let bytes: number;
  try {
    line = JSON.stringify(turn) + '\n';
    bytes = Buffer.byteLength(line, 'utf8');
  } catch (err) {
    post({ type: 'failed', id, message: (err as Error).message });
    return;
  }

  if (bytes > maxTurnBytes) {
    // Too big to hand over faithfully; halt the session instead of storing a
    // giant line (ADR-0038 §4).
    halted.add(message.sessionId);
    appendMarker(file, turn, bytes);
    post({ type: 'halt', id, sessionId: message.sessionId, refusedBytes: bytes, limitBytes: maxTurnBytes });
    return;
  }

  try {
    ensureDirSync(path.dirname(file));
    fs.appendFileSync(file, line, 'utf8');
  } catch (err) {
    post({ type: 'failed', id, message: (err as Error).message });
    return;
  }
  post({ type: 'written', id });
}

const queue: SnapshotWorkerRequest[] = [];
let pumping = false;

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  while (queue.length) {
    const message = queue.shift()!;
    if (message.type === 'media-ack') {
      // Answered inline, never queued; kept here for exhaustiveness.
      mediaAcks.get(message.id)?.();
      mediaAcks.delete(message.id);
    } else if (message.type === 'config') {
      if (message.rootDir !== rootDir) halted.clear();
      rootDir = message.rootDir;
      maxTurnBytes = message.maxTurnBytes;
    } else if (message.type === 'unhalt') {
      if (message.sessionId) halted.delete(message.sessionId);
      else halted.clear();
    } else if (message.type === 'flush') {
      post({ type: 'flushed', id: message.id });
    } else {
      await handleTurn(message);
    }
  }
  pumping = false;
}

if (!isMainThread && parentPort) {
  parentPort.on('message', (message: SnapshotWorkerRequest) => {
    if (message.type === 'media-ack') {
      // Resolve outside the queue: the queue is parked awaiting this exact ack.
      mediaAcks.get(message.id)?.();
      mediaAcks.delete(message.id);
      return;
    }
    queue.push(message);
    void pump();
  });
}
