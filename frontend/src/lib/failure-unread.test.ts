import { describe, expect, it } from 'vitest';
import {
  FAILURE_SEEN_CAP,
  countUnreadFailures,
  emptyFailureSeen,
  failureSeenStorageKey,
  formatUnreadBadge,
  isFailureUnread,
  markFailuresSeen,
  parseFailureSeen,
  sameFailureSeen,
} from './failure-unread';

const row = (id: string, lastTs: number) => ({ id, lastTs });

describe('failure unread watermark', () => {
  it('treats every live row as unread until the operator has opened Failures', () => {
    const seen = emptyFailureSeen();
    expect(countUnreadFailures([row('a', 10), row('b', 20)], seen)).toBe(2);
  });

  it('stays quiet after a read until a new id appears', () => {
    const seen = markFailuresSeen([row('a', 10)], emptyFailureSeen());
    expect(countUnreadFailures([row('a', 10)], seen)).toBe(0);
    expect(countUnreadFailures([row('a', 10), row('b', 30)], seen)).toBe(1);
    expect(isFailureUnread(row('b', 30), seen)).toBe(true);
  });

  it('reopens a coalesced row when lastTs advances after the read', () => {
    const seen = markFailuresSeen([row('storm', 10)], emptyFailureSeen());
    expect(countUnreadFailures([row('storm', 10)], seen)).toBe(0);
    expect(countUnreadFailures([row('storm', 11)], seen)).toBe(1);
  });

  it('drops ids that left the ring so a later replay of the same id is unread', () => {
    const seen = markFailuresSeen([row('gone', 10), row('kept', 20)], emptyFailureSeen());
    const afterClear = markFailuresSeen([row('kept', 20)], seen);
    expect(afterClear.lastTsById).toEqual({ kept: 20 });
    expect(countUnreadFailures([row('gone', 40)], afterClear)).toBe(1);
  });

  it('ignores a corrupt store rather than badging forever', () => {
    expect(parseFailureSeen('not-json')).toEqual(emptyFailureSeen());
    expect(parseFailureSeen('{"lastTsById":{"a":"nope"}}')).toEqual(emptyFailureSeen());
  });

  it('caps the painted badge at 99+', () => {
    expect(formatUnreadBadge(0)).toBeUndefined();
    expect(formatUnreadBadge(3)).toBe('3');
    expect(formatUnreadBadge(100)).toBe('99+');
  });

  it('scopes storage keys by book-set name and caps retained marks at FAILURE_SEEN_CAP', () => {
    expect(failureSeenStorageKey('prod')).toBe('ocr_failure_seen:prod');
    expect(failureSeenStorageKey('  ')).toBe('ocr_failure_seen:default');
    expect(failureSeenStorageKey(undefined)).toBe('ocr_failure_seen:default');

    const overflow = Array.from({ length: FAILURE_SEEN_CAP + 25 }, (_, i) => row(`id_${i}`, i + 1));
    const seen = markFailuresSeen(overflow, emptyFailureSeen());
    const kept = Object.keys(seen.lastTsById);
    expect(kept.length).toBe(FAILURE_SEEN_CAP);
    // Newest stamps win when trimming to the ring cap.
    expect(seen.lastTsById[`id_${FAILURE_SEEN_CAP + 24}`]).toBe(FAILURE_SEEN_CAP + 25);
    expect(seen.lastTsById.id_0).toBeUndefined();
    expect(sameFailureSeen(seen, { lastTsById: { ...seen.lastTsById } })).toBe(true);
    expect(sameFailureSeen(seen, emptyFailureSeen())).toBe(false);
  });
});
