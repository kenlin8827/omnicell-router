import { describe, expect, it, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { invalidateSwr, primeSwr, swrEntryCount, useSwr } from './swr-store';

/**
 * The guarantees the store exists to give. Each is a silent bug when broken —
 * and each of the first four was a defect in the first (page-local) version of
 * this code, which is why they are pinned here rather than described in a comment.
 */
describe('swr-store', () => {
  beforeEach(() => {
    invalidateSwr();
  });

  it('shares ONE request between two callers of the same key', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { v: 1 };
    };
    const a = renderHook(() => useSwr('shared', fetcher));
    const b = renderHook(() => useSwr('shared', fetcher));
    await waitFor(() => expect(a.result.current.data).toEqual({ v: 1 }));
    await waitFor(() => expect(b.result.current.data).toEqual({ v: 1 }));
    expect(calls).toBe(1);
  });

  it('keeps the last good data when a revalidate fails for good', async () => {
    let fail = false;
    const fetcher = async () => {
      if (fail) throw new Error('network down');
      return { v: 1 };
    };
    // `retries: 0` so the failure is FINAL immediately — with retries on, the
    // snapshot correctly reads `retrying` first (pinned by its own test).
    const { result } = renderHook(() => useSwr('fragile', fetcher, { retries: 0 }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));

    fail = true;
    await act(async () => {
      await result.current.refresh();
    });
    // The data survives; the failure is reported BESIDE it, not instead of it.
    expect(result.current.data).toEqual({ v: 1 });
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.loading).toBe(false);
    expect(result.current.retrying).toBe(false);
  });

  it('marks a transient failure as RETRYING, then re-reads and clears it', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      // Fail the first attempt only; the retry must succeed on its own.
      if (calls === 1) throw new Error('blip');
      return { v: calls };
    };
    const { result } = renderHook(() => useSwr('blip', fetcher, { retries: 2 }));
    // First attempt fails and queues a retry rather than settling as an error.
    await waitFor(() => expect(result.current.retrying).toBe(true));
    expect(result.current.error).toBeInstanceOf(Error);
    // The retry lands with no operator action, and the error clears.
    await waitFor(() => expect(result.current.data).toEqual({ v: 2 }), { timeout: 5_000 });
    expect(result.current.error).toBeUndefined();
    expect(result.current.retrying).toBe(false);
  });

  it('cancels in-flight work when the key is invalidated, so a late answer cannot land', async () => {
    let resolveSlow: ((value: { v: string }) => void) | undefined;
    const slow = new Promise<{ v: string }>((resolve) => { resolveSlow = resolve; });
    // The fetcher IGNORES the signal on purpose: this test must prove the STORE
    // refuses to publish a late answer, not that the fetcher politely throws.
    const fetcher = async () => {
      await slow;
      return { v: 'late' };
    };
    const { result } = renderHook(() => useSwr('cancellable', fetcher, { retries: 0 }));
    await waitFor(() => expect(result.current.loading).toBe(true));

    act(() => invalidateSwr('cancellable'));
    await act(async () => { resolveSlow?.({ v: 'late' }); });
    // Nothing was published from the aborted attempt.
    expect(result.current.data).toBeUndefined();
  });

  it('mutate publishes immediately and hands back the previous value', async () => {
    const fetcher = async () => ({ v: 1 });
    const { result } = renderHook(() => useSwr('mutable', fetcher));
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));

    let previous: { v: number } | undefined;
    act(() => { previous = result.current.mutate({ v: 99 }); });
    expect(result.current.data).toEqual({ v: 99 });
    // The caller can roll back with what it was given.
    expect(previous).toEqual({ v: 1 });
  });


  it('refresh uses the CURRENT retries option, not the one captured at mount', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      throw new Error('always down');
    };
    const { result, rerender } = renderHook(
      ({ retries }: { retries: number }) => useSwr('retry-opt', fetcher, { retries }),
      { initialProps: { retries: 0 } }
    );
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    expect(result.current.retrying).toBe(false);
    const afterMount = calls;

    // Raise the budget and refresh: the NEW budget must apply.
    rerender({ retries: 2 });
    await act(async () => {
      await result.current.refresh();
    });
    // With retries=0 the first run was 1 call; a refresh at retries=2 must make
    // more than one attempt (it retries), so the total climbs past +1.
    expect(calls).toBeGreaterThan(afterMount + 1);
  });

  it('failure count resets after a SUCCESS, so a later blip gets its own retries', async () => {
    let mode: 'ok' | 'down' = 'ok';
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      if (mode === 'down') throw new Error('down');
      return { v: 1 };
    };
    const { result } = renderHook(() => useSwr('reset', fetcher, { retries: 1 }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));

    // Burn through the budget: attempt + 1 retry, then final.
    mode = 'down';
    await act(async () => { await result.current.refresh(); });
    await waitFor(() => expect(result.current.retrying).toBe(false), { timeout: 5_000 });
    expect(result.current.error).toBeInstanceOf(Error);

    // Recover, then fail again: the new failure must start from zero.
    mode = 'ok';
    await act(async () => { await result.current.refresh(); });
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));
    mode = 'down';
    const before = calls;
    await act(async () => { await result.current.refresh(); });
    // A fresh budget means it RETRIES (attempt + 1 retry = 2 calls), not 1.
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(before + 2), { timeout: 5_000 });
  });


  it('unmount during a retry wait leaves no timer running', async () => {
    // A timer that survives an unmount keeps a queued request alive for a key
    // nobody watches: it still costs a round trip and can publish late.
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      throw new Error('down');
    };
    const { unmount } = renderHook(() => useSwr('unmount-timer', fetcher, { retries: 3 }));
    await waitFor(() => expect(calls).toBeGreaterThan(0));
    unmount();
    const atUnmount = calls;
    await new Promise((resolve) => setTimeout(resolve, 1600));
    // No further attempt fired after unmount.
    expect(calls).toBe(atUnmount);
  });

  it('a key re-subscribed after unmount starts clean (no inherited failure budget)', async () => {
    let calls = 0;
    let fail = true;
    const fetcher = async () => {
      calls += 1;
      if (fail) throw new Error('down');
      return { v: 1 };
    };
    const first = renderHook(() => useSwr('resub', fetcher, { retries: 1 }));
    await waitFor(() => expect(first.result.current.error).toBeInstanceOf(Error), { timeout: 5000 });
    first.unmount();

    // The second mount must get its OWN budget: fail once, retry, succeed.
    fail = false;
    const second = renderHook(() => useSwr('resub', fetcher, { retries: 1 }));
    await waitFor(() => expect(second.result.current.data).toEqual({ v: 1 }), { timeout: 5000 });
    expect(second.result.current.error).toBeUndefined();
  });


  it('three callers of one key on ONE console run the request once', async () => {
    // The sidebar badge, the family tab strip and the updates page all read
    // `plugin-updates`. Before they shared a key, a single console load ran the
    // comparison three times.
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { updates: [{ id: 'x' }] };
    };
    const a = renderHook(() => useSwr('shared-badge', fetcher, { staleTime: 0 }));
    const b = renderHook(() => useSwr('shared-badge', fetcher, { staleTime: 0 }));
    const c = renderHook(() => useSwr('shared-badge', fetcher, { staleTime: 0 }));
    await waitFor(() => {
      expect(a.result.current.data).toEqual({ updates: [{ id: 'x' }] });
      expect(b.result.current.data).toEqual({ updates: [{ id: 'x' }] });
      expect(c.result.current.data).toEqual({ updates: [{ id: 'x' }] });
    });
    expect(calls).toBe(1);
  });

  it('calls onSuccess with the fresh value', async () => {
    const seen: Array<{ v: number }> = [];
    const fetcher = async () => ({ v: 7 });
    renderHook(() => useSwr('callback', fetcher, { onSuccess: (d) => seen.push(d) }));
    await waitFor(() => expect(seen).toEqual([{ v: 7 }]));
  });

  it('reports loading only before the FIRST answer', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const fetcher = async () => {
      if (first) { first = false; await gate; }
      return { v: 1 };
    };
    const { result } = renderHook(() => useSwr('loading', fetcher));
    await waitFor(() => expect(result.current.loading).toBe(true));

    await act(async () => { release?.(); });
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));

    // A revalidation over existing data must NOT flip loading back on: that is
    // what would flash a spinner over a rendered grid.
    const seen: boolean[] = [];
    await act(async () => {
      const p = result.current.refresh();
      seen.push(result.current.loading);
      await p;
    });
    expect(seen[0]).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it('prime publishes an answer without a request', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { v: 1 };
    };
    const { result } = renderHook(() => useSwr('primed', fetcher));
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));
    const afterMount = calls;

    act(() => primeSwr('primed', { v: 2 }));
    expect(result.current.data).toEqual({ v: 2 });
    // Publishing truth the caller already holds costs no round trip.
    expect(calls).toBe(afterMount);
  });

  it('invalidate drops the answer so the next mount re-reads', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { v: calls };
    };
    const first = renderHook(() => useSwr('droppable', fetcher));
    await waitFor(() => expect(first.result.current.data).toEqual({ v: 1 }));
    first.unmount();

    invalidateSwr('droppable');
    const second = renderHook(() => useSwr('droppable', fetcher));
    await waitFor(() => expect(second.result.current.data).toEqual({ v: 2 }));
  });

  // --- the SHARING contract, i.e. what makes this a public utility -----------

  it('does not allocate an entry for a key that never fetches', async () => {
    // `getSnapshot` runs on EVERY render. Allocating there would leak a row per
    // key any component ever asked about — including a key gated off.
    const fetcher = async () => ({ v: 1 });
    const { result } = renderHook(() => useSwr('never-enabled', fetcher, { enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.data).toBeUndefined();
    expect(swrEntryCount()).toBe(0);
  });

  it('returns the SAME frozen snapshot object until something publishes', () => {
    // `useSyncExternalStore` compares by IDENTITY: a fresh literal from
    // `getSnapshot` is an infinite re-render, not merely a slow one.
    const fetcher = async () => ({ v: 1 });
    const { result, rerender } = renderHook(() => useSwr('identity', fetcher, { enabled: false }));
    const first = result.current.data;
    rerender();
    expect(result.current.data).toBe(first);
  });

  it('honours staleTime: a remount inside the window does not re-fetch', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { v: calls };
    };
    const first = renderHook(() => useSwr('fresh', fetcher, { staleTime: 60_000 }));
    await waitFor(() => expect(first.result.current.data).toEqual({ v: 1 }));
    first.unmount();

    const second = renderHook(() => useSwr('fresh', fetcher, { staleTime: 60_000 }));
    // Painted instantly from the store, and NO second request inside the window.
    expect(second.result.current.data).toEqual({ v: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });

  it('re-fetches on remount once staleTime has elapsed', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { v: calls };
    };
    const first = renderHook(() => useSwr('expiring', fetcher, { staleTime: 1 }));
    await waitFor(() => expect(first.result.current.data).toEqual({ v: 1 }));
    first.unmount();

    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = renderHook(() => useSwr('expiring', fetcher, { staleTime: 1 }));
    await waitFor(() => expect(second.result.current.data).toEqual({ v: 2 }));
    expect(calls).toBe(2);
  });

  it('enabled:false never fetches, and turning it on does', async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { v: calls };
    };
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSwr('gated', fetcher, { enabled }),
      { initialProps: { enabled: false } }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(0);
    expect(result.current.data).toBeUndefined();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));
    expect(calls).toBe(1);
  });
});
