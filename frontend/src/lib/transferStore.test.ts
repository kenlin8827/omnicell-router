/**
 * Behavior tests for `lib/transferStore` — the module-scope transfer registry
 * that keeps local-model downloads alive across route changes.
 *
 * Runs in the plain node environment (no jsdom needed): the store only touches
 * React via useSyncExternalStore on the page side; here we exercise the raw
 * subscribe/snapshot/start/cancel contract.
 */
import { describe, expect, it, vi } from 'vitest';
import { api } from './api';
import {
  cancelTransfer,
  getTransferSnapshot,
  hasTransferDescriptor,
  pauseTransfer,
  restartTransfer,
  resumeTransfer,
  startTransfer,
  subscribeTransfers,
} from './transferStore';

const TRANSFER_KEY = 'model:test/repo/file.gguf';

/** Wait until `pred()` holds (the store settles asynchronously). */
async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('transferStore', () => {
  it('runs a transfer to completion and exposes progress via the snapshot', async () => {
    let released!: (v: { status: string }) => void;
    const gate = new Promise<{ status: string }>((r) => { released = r; });
    void startTransfer(TRANSFER_KEY, {
      initial: { stage: 'download', asset: 'file.gguf', downloaded: 0, total: 100, assetIndex: 1, assetTotal: 1 },
      request: async (_signal, onEvent) => {
        onEvent({ stage: 'download', downloaded: 40, total: 100 });
        return gate;
      },
    });
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'active');
    expect(getTransferSnapshot()[TRANSFER_KEY].run?.downloaded).toBe(40);
    released({ status: 'ok' });
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'ok');
    // The finished entry self-clears so the download button comes back.
    await until(() => getTransferSnapshot()[TRANSFER_KEY] === undefined, 6000);
  });

  it('cancelTransfer aborts the stream and reports the transfer to the gateway', async () => {
    const abortSpy = vi.fn();
    void startTransfer(TRANSFER_KEY, {
      request: (signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => abortSpy(signal.reason?.message ?? ''), { once: true });
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
      onCancelled: () => undefined,
    });
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'active');
    cancelTransfer(TRANSFER_KEY);
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'cancelled');
    expect(abortSpy).toHaveBeenCalled();
    expect(String(abortSpy.mock.calls[0][0])).toContain('cancelled by the operator');
  });

  it('pauseTransfer keeps the progress and resumeTransfer re-runs the same plan', async () => {
    const cancelRemote = vi.fn(async () => ({ status: 'ok' }));
    const onCancelled = vi.fn();
    const onOk = vi.fn();
    const reasons: string[] = [];
    let calls = 0;
    void startTransfer(TRANSFER_KEY, {
      initial: { stage: 'download', asset: 'file.gguf', downloaded: 0, total: 100, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent) => {
        calls += 1;
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            onEvent({ stage: 'download', downloaded: 40, total: 100 });
            signal.addEventListener('abort', () => {
              reasons.push(signal.reason?.message ?? '');
              reject(new DOMException('paused', 'AbortError'));
            }, { once: true });
          });
        }
        onEvent({ stage: 'download', downloaded: 45, total: 100 });
        return Promise.resolve({ status: 'ok' });
      },
      cancelRemote,
      onCancelled,
      onOk,
    });
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.run?.downloaded === 40);
    pauseTransfer(TRANSFER_KEY);
    expect(getTransferSnapshot()[TRANSFER_KEY]?.phase).toBe('paused');
    expect(getTransferSnapshot()[TRANSFER_KEY]?.run?.downloaded).toBe(40);
    expect(cancelRemote).toHaveBeenCalledTimes(1);
    await until(() => reasons.length === 1);
    expect(String(reasons[0])).toContain('paused by the operator');
    // Let the aborted run's finally release `live` before resuming.
    await new Promise((r) => setTimeout(r, 20));
    expect(getTransferSnapshot()[TRANSFER_KEY]?.phase).toBe('paused');
    expect(onCancelled).not.toHaveBeenCalled();

    expect(resumeTransfer(TRANSFER_KEY)).toBe(true);
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'ok');
    expect(calls).toBe(2);
    expect(onOk).toHaveBeenCalledWith({ status: 'ok' });
  });

  it('cancelTransfer drops a paused transfer and its resume plan', async () => {
    void startTransfer(TRANSFER_KEY, {
      request: (signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
    });
    await until(() => getTransferSnapshot()[TRANSFER_KEY]?.phase === 'active');
    pauseTransfer(TRANSFER_KEY);
    expect(getTransferSnapshot()[TRANSFER_KEY]?.phase).toBe('paused');
    await new Promise((r) => setTimeout(r, 20));
    cancelTransfer(TRANSFER_KEY);
    expect(getTransferSnapshot()[TRANSFER_KEY]).toBeUndefined();
    expect(resumeTransfer(TRANSFER_KEY)).toBe(false);
  });

  it('cancelTransfer drops a paused transfer even before its aborted run unwinds', async () => {
    const key = 'model:test/repo/paused-cancel.gguf';
    const cancelRemote = vi.fn(async () => ({ status: 'ok' }));
    void startTransfer(key, {
      request: (signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
      cancelRemote,
    });
    await until(() => getTransferSnapshot()[key]?.phase === 'active');
    pauseTransfer(key);
    // Immediately — the aborted request's catch/finally has not run yet.
    cancelTransfer(key);
    expect(getTransferSnapshot()[key]).toBeUndefined();
    expect(resumeTransfer(key)).toBe(false);
    expect(cancelRemote).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 20));
  });

  it('resumeTransfer right after pause does not post a second gateway cancel', async () => {
    const key = 'model:test/repo/paused-resume.gguf';
    const cancelRemote = vi.fn(async () => ({ status: 'ok' }));
    let calls = 0;
    void startTransfer(key, {
      initial: { stage: 'download', asset: 'file.gguf', downloaded: 0, total: 100, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent) => {
        calls += 1;
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            onEvent({ stage: 'download', downloaded: 40, total: 100 });
            signal.addEventListener('abort', () => reject(new DOMException('paused', 'AbortError')), { once: true });
          });
        }
        return Promise.resolve({ status: 'ok' });
      },
      cancelRemote,
    });
    await until(() => getTransferSnapshot()[key]?.run?.downloaded === 40);
    pauseTransfer(key);
    // Resume before the aborted run has settled `live`.
    expect(resumeTransfer(key)).toBe(true);
    await until(() => getTransferSnapshot()[key]?.phase === 'ok');
    expect(cancelRemote).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
  });

  it('restartTransfer resumes a paused transfer with restart and resets progress to zero', async () => {
    const key = 'model:test/repo/paused-restart.gguf';
    const cancelRemote = vi.fn(async () => ({ status: 'ok' }));
    const seen: Array<{ restart?: boolean } | undefined> = [];
    let calls = 0;
    let release!: (v: { status: string }) => void;
    void startTransfer(key, {
      initial: { stage: 'download', asset: 'file.gguf', downloaded: 0, total: 100, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent, runOpts) => {
        calls += 1;
        seen.push(runOpts);
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            onEvent({ stage: 'download', downloaded: 40, total: 100 });
            signal.addEventListener('abort', () => reject(new DOMException('paused', 'AbortError')), { once: true });
          });
        }
        return new Promise((resolve) => { release = resolve; });
      },
      cancelRemote,
    });
    await until(() => getTransferSnapshot()[key]?.run?.downloaded === 40);
    pauseTransfer(key);
    await new Promise((r) => setTimeout(r, 20));
    expect(restartTransfer(key)).toBe(true);
    await until(() => calls === 2);
    expect(seen[1]).toEqual({ restart: true });
    expect(getTransferSnapshot()[key]?.run?.downloaded).toBe(0);
    release({ status: 'ok' });
    await until(() => getTransferSnapshot()[key]?.phase === 'ok');
  });

  it('restartTransfer supersedes an active run and asks the gateway for a fresh start', async () => {
    const key = 'model:test/repo/active-restart.gguf';
    const cancelRemote = vi.fn(async () => ({ status: 'ok' }));
    const seen: Array<{ restart?: boolean } | undefined> = [];
    let calls = 0;
    let release!: (v: { status: string }) => void;
    void startTransfer(key, {
      initial: { stage: 'download', asset: 'file.gguf', downloaded: 0, total: 100, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent, runOpts) => {
        calls += 1;
        seen.push(runOpts);
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            onEvent({ stage: 'download', downloaded: 30, total: 100 });
            signal.addEventListener('abort', () => reject(new DOMException('superseded', 'AbortError')), { once: true });
          });
        }
        return new Promise((resolve) => { release = resolve; });
      },
      cancelRemote,
    });
    await until(() => getTransferSnapshot()[key]?.run?.downloaded === 30);
    expect(restartTransfer(key)).toBe(true);
    await until(() => calls === 2);
    // The active run was cancelled at the gateway once, and the replacement
    // request carried the restart flag (discard staged partials).
    await until(() => cancelRemote.mock.calls.length === 1);
    expect(seen[1]).toEqual({ restart: true });
    expect(getTransferSnapshot()[key]?.run?.downloaded).toBe(0);
    release({ status: 'ok' });
    await until(() => getTransferSnapshot()[key]?.phase === 'ok');
  });

  it('keeps subscribers informed on every transition', async () => {
    const seen: string[] = [];
    const unsub = subscribeTransfers(() => {
      seen.push(getTransferSnapshot()[TRANSFER_KEY]?.phase ?? 'gone');
    });
    void startTransfer(TRANSFER_KEY, {
      request: async () => ({ status: 'ok' }),
    });
    await until(() => seen.includes('ok') || seen.includes('gone'), 3000);
    unsub();
    expect(seen.length).toBeGreaterThan(0);
  });

  it('settles a resolved gateway failure as error and keeps its descriptor for restart', async () => {
    const key = 'model:test/repo/failed.gguf';
    const descriptor = { kind: 'hf-model', repo: 'test/repo', filename: 'failed.gguf' } as const;
    void startTransfer(key, {
      descriptor,
      request: async () => ({ status: 'error', ok: false, error: 'disk full' }),
    });
    await until(() => getTransferSnapshot()[key]?.phase === 'error');
    expect(getTransferSnapshot()[key]?.error).toBe('disk full');
    expect(hasTransferDescriptor(key)).toBe(true);
    // A descriptor restart settles the same way when the gateway rejects it.
    expect(restartTransfer(key)).toBe(true);
    await until(() => getTransferSnapshot()[key]?.phase === 'error');
    expect(hasTransferDescriptor(key)).toBe(true);
  });

  it('dispatches ocr:transfer-settled when the poller finishes a reattached transfer', async () => {
    const id = 'model:demo/repo/polled.gguf';
    const target = new EventTarget();
    const settled: Array<{ transferId?: string; phase?: string }> = [];
    target.addEventListener('ocr:transfer-settled', (event) => {
      settled.push((event as CustomEvent<{ transferId?: string; phase?: string }>).detail);
    });
    vi.stubGlobal('window', target);
    const spy = vi.spyOn(api, 'activeLocalTransfers')
      .mockResolvedValueOnce({
        status: 'ok',
        transfers: [{
          transferId: id,
          phase: 'active',
          run: { stage: 'download', asset: 'polled.gguf', downloaded: 10, total: 100, assetIndex: 1, assetTotal: 1 },
        }],
        finished: [],
      })
      .mockResolvedValue({
        status: 'ok',
        transfers: [],
        finished: [{ transferId: id, phase: 'ok' }],
      } as never);
    const unsub = subscribeTransfers(() => undefined);
    try {
      await until(() => settled.some((event) => event.transferId === id && event.phase === 'ok'), 4000);
      expect(getTransferSnapshot()[id]?.phase).toBe('ok');
    } finally {
      unsub();
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('rebuilds an active entry from the gateway snapshot', async () => {
    const spy = vi.spyOn(api, 'activeLocalTransfers').mockResolvedValue({
      status: 'ok',
      transfers: [{
        transferId: 'model:demo/repo/demo.gguf',
        phase: 'active',
        run: { stage: 'download', asset: 'demo.gguf', downloaded: 1234, total: 9999, assetIndex: 1, assetTotal: 1 },
      }],
      finished: [],
    });
    const unsub = subscribeTransfers(() => undefined);
    try {
      await until(() => getTransferSnapshot()['model:demo/repo/demo.gguf']?.reattached === true);
      const entry = getTransferSnapshot()['model:demo/repo/demo.gguf'];
      expect(entry?.phase).toBe('active');
      expect(entry?.run?.downloaded).toBe(1234);
    } finally {
      unsub();
      spy.mockRestore();
    }
  });
});
