import fs from 'node:fs';
import path from 'node:path';
import { getEnvPaths } from '../config/env.js';

/**
 * Routing ledger - the append-only audit trail for routing decisions. One
 * JSONL line per experience-table lifecycle event
 * (entry hit, entry write) and per `@ocr-*` directive outcome (applied,
 * ignored, unknown), plus judge effort-floor clamps. The directive events exist
 * so a non-effect is auditable too — an ignored directive (explicit client
 * choice) or a typo'd token would otherwise leave the operator staring at
 * "nothing happened" with no trace. Pure
 * observability: nothing reads it back for routing, rows
 * carry prompt HASHES only (never prompt text), and every write failure
 * degrades to a warn — the ledger must never touch a live request.
 *
 * Size cap: 64 MB, deliberately INDEPENDENT of the judge decision sink's
 * ceiling — this file stores prompt HASHES only and is NOT an environment-
 * archive payload, so it carries no transport bound. Past the cap writes pause
 * with a single warn per process; deleting/rotating the file resumes them.
 */

export type RoutingLedgerKind =
  | 'entry_hit'
  | 'entry_write'
  | 'directive_applied'
  | 'directive_ignored'
  | 'directive_unknown'
  | 'effort_change'
  | 'ratchet_reset';

export interface RoutingLedgerEvent {
  kind: RoutingLedgerKind;
  ts: string;
  sessionId?: string;
  /** 16-hex prompt hash — no prompt text ever enters the ledger. */
  promptHash?: string;
  detail?: Record<string, unknown>;
}

const MAX_LEDGER_BYTES = 64 * 1024 * 1024;
/** Re-stat cadence for the cap check; our own appends are counted in between. */
const SIZE_RECHECK_MS = 2000;
let capWarned = false;
let ledgerPath: string | null = null;
let dirEnsured = false;
/** Approximate live size: refreshed by one `stat` per SIZE_RECHECK_MS and grown
 *  by each enqueued line, so a per-event append costs no synchronous stat. */
let ledgerBytes = 0;
let bytesCheckedAt = 0;
/** FIFO write chain: fire-and-forget appendFile promises complete out of
 *  order under load, which would scramble the audit trail's event order
 *  (e.g. a directive event racing the entry write it fed). Chaining serializes
 *  completion to call order while keeping appends off the request path. */
let writeChain: Promise<void> = Promise.resolve();

function path_(): string {
  if (!ledgerPath) ledgerPath = path.join(getEnvPaths().dataDir, 'routing-ledger.jsonl');
  return ledgerPath;
}

/** Test seam. */
export function resetRoutingLedgerForTests(): void {
  ledgerPath = null;
  capWarned = false;
  dirEnsured = false;
  ledgerBytes = 0;
  bytesCheckedAt = 0;
  writeChain = Promise.resolve();
}

/** Test seam: resolves when every append issued so far has hit the disk.
 *  A blind sleep cannot bound the chain tail under load (fresh-dir creation
 *  + AV scanning on Windows routinely exceeds 60ms) — await this instead. */
export function flushRoutingLedgerForTests(): Promise<void> {
  return writeChain;
}

export function appendRoutingLedger(event: Omit<RoutingLedgerEvent, 'ts'>): void {
  try {
    const file = path_();
    // The data/ dir may not exist yet on a fresh environment — create it once
    // per process (decision-capture does the same before its sink writes).
    if (!dirEnsured) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      dirEnsured = true;
      ledgerBytes = 0;
      bytesCheckedAt = 0;
    }
    const now = Date.now();
    if (now - bytesCheckedAt >= SIZE_RECHECK_MS) {
      try {
        ledgerBytes = fs.statSync(file).size;
      } catch {
        ledgerBytes = 0; // absent/rotated elsewhere
      }
      bytesCheckedAt = now;
    }
    if (ledgerBytes > MAX_LEDGER_BYTES) {
      if (!capWarned) {
        capWarned = true;
        console.warn(
          '[routing-ledger] 64MB cap reached, audit paused — delete or rotate data/routing-ledger.jsonl to resume (warns once per process).'
        );
      }
      return;
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event } satisfies RoutingLedgerEvent) + '\n';
    ledgerBytes += Buffer.byteLength(line, 'utf8');
    writeChain = writeChain
      .then(() => fs.promises.appendFile(file, line, 'utf8'))
      .catch(() => {
        /* append failures are swallowed — observability never breaks routing */
      });
  } catch {
    /* stat/exists failures ditto */
  }
}
