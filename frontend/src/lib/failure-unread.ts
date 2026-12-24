/**
 * Unread watermark for the failure-events ledger.
 *
 * The console reminds the operator of NEW failures and then stays quiet: after
 * the Failures page has been opened, already-seen rows do not badge again
 * unless that row advances (`lastTs` moves when a coalesced ×N grows) or a
 * fresh id appears. The mark lives in localStorage, scoped by book-set name,
 * so a restart does not resurrect a reminder the operator already read.
 */

export const FAILURE_SEEN_KEY_PREFIX = 'ocr_failure_seen:';
export const FAILURE_SEEN_CHANGED_EVENT = 'ocr-failure-seen-changed';
/** Matches the ledger ring: a seen map larger than this is a leak, not history. */
export const FAILURE_SEEN_CAP = 500;

export interface FailureUnreadEvent {
  id: string;
  lastTs: number;
}

export interface FailureSeenMark {
  lastTsById: Record<string, number>;
}

export function failureSeenStorageKey(envName: string | undefined): string {
  const scope = (envName ?? '').trim() || 'default';
  return `${FAILURE_SEEN_KEY_PREFIX}${scope}`;
}

export function emptyFailureSeen(): FailureSeenMark {
  return { lastTsById: {} };
}

export function parseFailureSeen(raw: string | null): FailureSeenMark {
  if (!raw) return emptyFailureSeen();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyFailureSeen();
    const src = (parsed as { lastTsById?: unknown }).lastTsById;
    if (!src || typeof src !== 'object' || Array.isArray(src)) return emptyFailureSeen();
    const lastTsById: Record<string, number> = {};
    for (const [id, ts] of Object.entries(src as Record<string, unknown>)) {
      if (!id || typeof ts !== 'number' || !Number.isFinite(ts)) continue;
      lastTsById[id] = ts;
    }
    return { lastTsById };
  } catch {
    return emptyFailureSeen();
  }
}

export function readFailureSeen(envName: string | undefined): FailureSeenMark {
  try {
    return parseFailureSeen(localStorage.getItem(failureSeenStorageKey(envName)));
  } catch {
    return emptyFailureSeen();
  }
}

export function writeFailureSeen(envName: string | undefined, mark: FailureSeenMark): void {
  try {
    localStorage.setItem(failureSeenStorageKey(envName), JSON.stringify(mark));
  } catch {
    // Persistence is best-effort; a private window still hides the badge for this mount.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(FAILURE_SEEN_CHANGED_EVENT));
  }
}

/** A row is unread when it was never marked, or its coalesced stamp moved on. */
export function isFailureUnread(event: FailureUnreadEvent, seen: FailureSeenMark): boolean {
  const marked = seen.lastTsById[event.id];
  return marked === undefined || event.lastTs > marked;
}

export function countUnreadFailures(events: readonly FailureUnreadEvent[], seen: FailureSeenMark): number {
  let n = 0;
  for (const event of events) {
    if (isFailureUnread(event, seen)) n += 1;
  }
  return n;
}

/**
 * Record every live row as read at its current `lastTs`. Ids that left the
 * ring are dropped so the map stays bounded; a later replay of the same id
 * with a newer stamp is unread again.
 */
export function markFailuresSeen(
  events: readonly FailureUnreadEvent[],
  previous: FailureSeenMark,
): FailureSeenMark {
  const lastTsById: Record<string, number> = {};
  for (const event of events) {
    const prev = previous.lastTsById[event.id] ?? 0;
    lastTsById[event.id] = Math.max(prev, event.lastTs);
  }
  const ids = Object.keys(lastTsById);
  if (ids.length <= FAILURE_SEEN_CAP) return { lastTsById };
  ids.sort((a, b) => (lastTsById[b] ?? 0) - (lastTsById[a] ?? 0));
  const trimmed: Record<string, number> = {};
  for (const id of ids.slice(0, FAILURE_SEEN_CAP)) trimmed[id] = lastTsById[id]!;
  return { lastTsById: trimmed };
}

export function formatUnreadBadge(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count > 99 ? '99+' : String(count);
}

export function sameFailureSeen(a: FailureSeenMark, b: FailureSeenMark): boolean {
  const aKeys = Object.keys(a.lastTsById);
  const bKeys = Object.keys(b.lastTsById);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((id) => a.lastTsById[id] === b.lastTsById[id]);
}
