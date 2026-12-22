import path from 'node:path';
import { getOcrHomeDir } from '../../cli/paths.js';
import { JsonStore } from '../../kv/json-store.js';
import {
  EventRing,
  EVENT_MESSAGE_MAX_CHARS,
  nextRingEventId,
  truncateEventMessage,
  type RingEventStore,
} from '../../utils/event-ring.js';

/**
 * Harness apply ledger (ADR-0015) — one row per install/remove apply, on the shared
 * event-ring skeleton (ADR-0013 precedent). The row is an OBSERVATION: what was touched, how it
 * went, the exact subprocess command (gate 3) — never an archive of payloads or secrets.
 *
 * Durable mirror is a bounded JSON file under `<ocrHome>/harness/applies.json`, fail-open like every
 * observability write: a ledger failure must never break an apply.
 */

export type HarnessApplyAction = 'install' | 'remove' | 'edit';
export type HarnessApplyOutcome = 'ok' | 'partial' | 'failed';

export interface HarnessApplyEvent {
  /** Boot-epoch row key (`ha-…`), collision-free across restarts. */
  id: string;
  ts: number;
  action: HarnessApplyAction;
  kind: string;
  artifactId: string;
  name: string;
  /** Comma-joined host ids touched. */
  hosts: string;
  /** Exact command for subprocess installs (gate 3 echo), else ''. */
  command: string;
  outcome: HarnessApplyOutcome;
  message: string;
}

const CAP = 500;

function appliesPath(): string {
  return path.join(getOcrHomeDir(), 'harness', 'applies.json');
}

/** Fail-open durable mirror: bounded array of rows, upsert-by-id, newest-kept trim. */
class AppliesFileStore implements RingEventStore<HarnessApplyEvent> {
  /**
   * One document handle per operation. `appliesPath()` reads `OCR_HOME` at every
   * touch (never memoised), which is what lets a test switch environments while
   * the ring singleton stays module-level; the quarantine arm lives on the
   * handle, so a read and the write that follows it must share one.
   */
  private doc(): JsonStore {
    return new JsonStore({ filePath: appliesPath(), logTag: '[harness] applies' });
  }

  private rowsOf(doc: JsonStore): HarnessApplyEvent[] {
    const outcome = doc.load((parsed) => (Array.isArray(parsed) ? (parsed as HarnessApplyEvent[]) : null));
    return outcome.status === 'ok' ? outcome.value : [];
  }

  upsert(ev: HarnessApplyEvent): void {
    try {
      const doc = this.doc();
      const rows = this.rowsOf(doc).filter((r) => r.id !== ev.id);
      rows.push(ev);
      doc.write(rows.slice(-CAP));
    } catch {
      // fail-open — an observability write never breaks the apply path
    }
  }

  loadRecent(limit: number): HarnessApplyEvent[] {
    try {
      return this.rowsOf(this.doc()).slice(-limit);
    } catch {
      return [];
    }
  }

  trim(keep: number): void {
    try {
      const doc = this.doc();
      const rows = this.rowsOf(doc);
      if (rows.length > keep) doc.write(rows.slice(-keep));
    } catch {
      // fail-open
    }
  }

  clearAll(): void {
    try {
      this.doc().write([]);
    } catch {
      // fail-open
    }
  }
}

const ring = new EventRing<HarnessApplyEvent>(new AppliesFileStore());

export interface ApplyEventInput {
  action: HarnessApplyAction;
  kind: string;
  artifactId: string;
  name: string;
  hosts: string[];
  command?: string;
  outcome: HarnessApplyOutcome;
  message: string;
}

/** Append one apply row; returns the row id. Never throws. */
export function recordApply(input: ApplyEventInput): string {
  const now = Date.now();
  const ev: HarnessApplyEvent = {
    id: nextRingEventId('ha-', now),
    ts: now,
    action: input.action,
    kind: input.kind,
    artifactId: input.artifactId,
    name: input.name,
    hosts: input.hosts.join(','),
    command: input.command ?? '',
    outcome: input.outcome,
    message: truncateEventMessage(input.message, EVENT_MESSAGE_MAX_CHARS),
  };
  try {
    ring.append(ev);
  } catch {
    // fail-open
  }
  return ev.id;
}

/** Newest-first rows (display order). */
export function recentApplies(limit = 100): HarnessApplyEvent[] {
  try {
    return ring.rows().reverse().slice(0, limit);
  } catch {
    return [];
  }
}
