/**
 * Per-run request accounting (ADR-0046 §2–3).
 *
 * The seam is the `local` provider decorator: it is the one place that knows
 * WHICH run answers and what the request cost. These tests drive the decorator
 * itself — not the stats module in isolation — because the contract that
 * matters is "a request through the gateway lands as exactly one counted
 * request on the right run, on BOTH the buffered and the streamed path".
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test, beforeEach } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../src/ir/types.js';
import { LocalDialProvider } from '../../src/local/local-provider.js';
import {
  allStats,
  beginRequest,
  completeRequest,
  countersSince,
  failRequest,
  markGeneratedDelta,
  resetStatsForTests,
  statsFor,
} from '../../src/local/run-stats.js';

const RUN_ID = 'run-test-1';

/** A model registration shaped the way the local pool builds it. */
const MODEL: ModelRegistration = {
  id: `local/${RUN_ID}`,
  provider: 'local',
  upstreamModel: RUN_ID,
  pricing: { input: 0, output: 0, cacheRead: 0 },
  wire: 'openai-chat',
};

function responseWith(usage: Partial<CanonicalResponse['usage']>): CanonicalResponse {
  return {
    status: 'completed',
    output: [],
    usage: { inputTokens: 0, outputTokens: 0, ...usage },
  };
}

describe('run-stats counters', () => {
  beforeEach(() => resetStatsForTests());

  test('a run this process never observed answers null, not a zero row', () => {
    // Null ≠ zero (ADR-0046 §4). A record adopted from an earlier boot may have
    // served plenty; rendering it as "0 requests" states the opposite of the
    // truth, so absence is its own answer.
    expect(statsFor('never-served')).toBeNull();
  });

  test('countersSince dates the counting window', () => {
    const since = countersSince();
    expect(since).toBeGreaterThan(0);
    expect(Date.now() - since).toBeLessThan(60 * 60 * 1000);
  });

  test('in-flight rises on entry and falls on completion', () => {
    const mark = beginRequest(RUN_ID);
    expect(statsFor(RUN_ID)!.inFlight).toBe(1);
    completeRequest(RUN_ID, mark, { inputTokens: 10, outputTokens: 20 }, { streamed: true });
    expect(statsFor(RUN_ID)!.inFlight).toBe(0);
    expect(statsFor(RUN_ID)!.requests).toBe(1);
  });

  test('a failed request releases its slot — a leaked gauge would climb forever', () => {
    const mark = beginRequest(RUN_ID);
    failRequest(RUN_ID, mark, new Error('upstream died'));
    const row = statsFor(RUN_ID)!;
    expect(row.inFlight).toBe(0);
    expect(row.errors).toBe(1);
    expect(row.requests).toBe(0);
  });

  test('a stream that settles inside its wrapper is not counted twice', async () => {
    // The streamed path settles in the wrapper AND the caller rethrows into a
    // second settle; only the first may count, or every streaming failure
    // inflates the monitor's error total.
    const mark = beginRequest(RUN_ID);
    failRequest(RUN_ID, mark, new Error('upstream died'));
    failRequest(RUN_ID, mark, new Error('upstream died'));
    expect(statsFor(RUN_ID)!.errors).toBe(1);
    expect(statsFor(RUN_ID)!.inFlight).toBe(0);
  });

  test('token totals accumulate across requests', () => {
    completeRequest(RUN_ID, beginRequest(RUN_ID), { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20 }, { streamed: true });
    completeRequest(RUN_ID, beginRequest(RUN_ID), { inputTokens: 200, outputTokens: 70, cachedInputTokens: 0 }, { streamed: true });
    const row = statsFor(RUN_ID)!;
    expect(row.inputTokens).toBe(300);
    expect(row.outputTokens).toBe(120);
    expect(row.cachedInputTokens).toBe(20);
    expect(row.requests).toBe(2);
  });

  test('a buffered path flags itself instead of passing its TTFT off as a first-token wait', () => {
    completeRequest(RUN_ID, beginRequest(RUN_ID), { outputTokens: 5 }, { streamed: false });
    const row = statsFor(RUN_ID)!;
    expect(row.bufferedOnly).toBe(true);
    expect(row.ttftMs?.samples).toBe(1);
    // No decode window without a first delta — no fabricated rate.
    expect(row.decodeTps).toBeNull();
  });

  test('a streamed path that relayed no generated delta folds no TTFT at all', () => {
    // An answer truncated during prefill streams nothing, and its whole duration
    // is not a time-to-first-token. Folding it made an 18-second empty stream
    // read as an 18-second TTFT.
    const mark = beginRequest(RUN_ID);
    completeRequest(RUN_ID, mark, { outputTokens: 40 }, { streamed: true });
    expect(statsFor(RUN_ID)!.ttftMs).toBeNull();
    expect(statsFor(RUN_ID)!.decodeTps).toBeNull();
  });

  test('a single generated delta cannot bound a rate', () => {
    // One chunk (or a coalesced response) has no interval: dividing its tokens
    // by the relay latency reports a figure no engine can reach.
    const mark = beginRequest(RUN_ID);
    markGeneratedDelta(mark);
    completeRequest(RUN_ID, mark, { outputTokens: 300 }, { streamed: true });
    expect(statsFor(RUN_ID)!.ttftMs?.samples).toBe(1);
    expect(statsFor(RUN_ID)!.decodeTps).toBeNull();
  });

  test('the decode window opens on the first generated delta, reasoning included', async () => {
    // Reasoning tokens are counted in `outputTokens`, so the window has to span
    // them too — otherwise a thinking model's rate reads several times too high.
    const mark = beginRequest(RUN_ID);
    markGeneratedDelta(mark);
    await new Promise((resolve) => setTimeout(resolve, 15));
    markGeneratedDelta(mark);
    completeRequest(RUN_ID, mark, { outputTokens: 20 }, { streamed: true });
    const row = statsFor(RUN_ID)!;
    expect(row.ttftMs?.samples).toBe(1);
    expect(row.decodeTps?.samples).toBe(1);
    expect(row.decodeTps!.last).toBeGreaterThan(0);
  });

  test('concurrent requests on one run settle to zero, never negative', () => {
    const a = beginRequest(RUN_ID);
    const b = beginRequest(RUN_ID);
    expect(statsFor(RUN_ID)!.inFlight).toBe(2);
    completeRequest(RUN_ID, a, { outputTokens: 1 }, { streamed: true });
    // Settling the same mark twice must not double-decrement.
    completeRequest(RUN_ID, a, { outputTokens: 1 }, { streamed: true });
    expect(statsFor(RUN_ID)!.inFlight).toBe(1);
    failRequest(RUN_ID, b);
    expect(statsFor(RUN_ID)!.inFlight).toBe(0);
  });
});

describe('the decorator is the accounting seam', () => {
  beforeEach(() => resetStatsForTests());

  test('both paths report to the same counters (one accounting plane)', async () => {
    const provider = new LocalDialProvider();
    const inner = {
      createCompletion: async (): Promise<CanonicalResponse> =>
        responseWith({ inputTokens: 7, outputTokens: 11 }),
      createStream: async (): Promise<AsyncIterable<StreamEvent>> =>
        (async function* () {
          yield { type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'hi' } as StreamEvent;
          yield { type: 'response.usage', usage: { inputTokens: 3, outputTokens: 4 } } as StreamEvent;
        })(),
    };
    (provider as unknown as { innerAt: () => typeof inner }).innerAt = () => inner;
    // The decorator resolves its inner executor from the run's base; stub the
    // resolution seam so this test exercises accounting, not dialing.
    (provider as unknown as { resolve: () => { base: string; upstream: typeof MODEL } }).resolve =
      () => ({ base: 'http://127.0.0.1:1/v1', upstream: MODEL });

    const request = { messages: [] } as unknown as CanonicalRequest;

    const buffered = await provider.createCompletion(request, MODEL);
    expect(buffered.usage.outputTokens).toBe(11);

    const stream = await provider.createStream(request, MODEL);
    for await (const _event of stream) {
      // drain
    }

    // Both paths landed on the SAME run id's counters.
    const rows = [...allStats().values()];
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.requests).toBe(2);
    expect(row.outputTokens).toBe(15);
    expect(row.inFlight).toBe(0);
  });

  test('a reasoning-only stream still opens the TTFT and decode windows', async () => {
    // A thinking model emits `response.reasoning.delta` and only later (maybe
    // never) answer text, while `usage.outputTokens` counts every one of those
    // tokens. Opening the windows on answer text alone reported a TTFT of the
    // whole stream and a rate several times the engine's real one.
    const provider = new LocalDialProvider();
    const inner = {
      createStream: async (): Promise<AsyncIterable<StreamEvent>> =>
        (async function* () {
          yield { type: 'response.reasoning.delta', index: 0, text: 'Think' } as StreamEvent;
          await new Promise((resolve) => setTimeout(resolve, 15));
          yield { type: 'response.reasoning.delta', index: 0, text: 'ing' } as StreamEvent;
          yield { type: 'response.usage', usage: { inputTokens: 9, outputTokens: 120 } } as StreamEvent;
        })(),
    };
    (provider as unknown as { innerAt: () => typeof inner }).innerAt = () => inner;
    (provider as unknown as { resolve: () => { base: string; upstream: typeof MODEL } }).resolve =
      () => ({ base: 'http://127.0.0.1:1/v1', upstream: MODEL });

    const stream = await provider.createStream({ messages: [] } as unknown as CanonicalRequest, MODEL);
    for await (const _event of stream) {
      // drain
    }

    const row = [...allStats().values()][0]!;
    expect(row.ttftMs?.samples).toBe(1);
    expect(row.decodeTps?.samples).toBe(1);
  });

  test('an aborted stream still settles its gauge', async () => {
    const provider = new LocalDialProvider();
    const inner = {
      createStream: async (): Promise<AsyncIterable<StreamEvent>> =>
        (async function* () {
          yield { type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'a' } as StreamEvent;
          yield { type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'b' } as StreamEvent;
        })(),
    };
    (provider as unknown as { innerAt: () => typeof inner }).innerAt = () => inner;
    (provider as unknown as { resolve: () => { base: string; upstream: typeof MODEL } }).resolve =
      () => ({ base: 'http://127.0.0.1:1/v1', upstream: MODEL });

    const stream = await provider.createStream({ messages: [] } as unknown as CanonicalRequest, MODEL);
    // Break out early — the consumer went away mid-stream.
    for await (const _event of stream) break;

    const row = [...allStats().values()][0]!;
    expect(row.inFlight).toBe(0);
    expect(row.requests).toBe(1);
  });

  test('a failing request counts as an error, not as traffic', async () => {
    const provider = new LocalDialProvider();
    const inner = {
      createCompletion: async (): Promise<CanonicalResponse> => {
        throw new Error('engine said no');
      },
    };
    (provider as unknown as { innerAt: () => typeof inner }).innerAt = () => inner;
    (provider as unknown as { resolve: () => { base: string; upstream: typeof MODEL } }).resolve =
      () => ({ base: 'http://127.0.0.1:1/v1', upstream: MODEL });

    await expect(provider.createCompletion({ messages: [] } as unknown as CanonicalRequest, MODEL)).rejects.toThrow(
      'engine said no'
    );
    const row = [...allStats().values()][0]!;
    expect(row.errors).toBe(1);
    expect(row.requests).toBe(0);
    expect(row.inFlight).toBe(0);
  });

  test('a stopped run (503 local_run_inactive) is NOT counted at all', async () => {
    // ADR-0046 §2: an operator's deliberate stop is a state, not a failure. The
    // decorator used to run the refusal through `failRequest`, so every attempt
    // against a stopped model inflated the monitor's error count and the page
    // blamed the engine for something the operator chose.
    const provider = new LocalDialProvider();
    const { LocalRunInactiveError } = await import('../../src/local/local-provider.js');
    (provider as unknown as { resolve: () => { base: string; upstream: typeof MODEL } }).resolve = () => {
      throw new LocalRunInactiveError(MODEL.id, null);
    };
    await expect(
      provider.createCompletion({ messages: [] } as unknown as CanonicalRequest, MODEL)
    ).rejects.toBeInstanceOf(LocalRunInactiveError);
    // No row survives: nothing was served, nothing failed, nothing is in flight.
    expect([...allStats().values()].filter((row) => row.requests > 0 || row.errors > 0 || row.inFlight > 0)).toHaveLength(0);
  });
});