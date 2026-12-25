import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ExecutionResult } from '../../src/types/router.js';
import { buildChatOcrHeaders, buildChatOcrRoutingHeaders, buildChatOcrCompletionFacts, buildSystemoneOcrHeaders } from '../../src/surfaces/ocr-headers.js';

/**
 * Unit coverage for the frozen X-OCR header sink (ProtocolSurface contract
 * §1.4). The header set is the wire protocol: key list, value formatting,
 * conditional semantics and the `?? / ||` stub defaults are all pinned here
 * so a future edit cannot silently drift a surface again.
 */

/** Full-but-default ExecutionResult fixture; only what the test varies is overridden. */
function chatResult(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    response: {} as ExecutionResult['response'],
    tierUsed: 'lite',
    modelUsed: 'mock-model',
    fallbackOccurred: false,
    latencyMs: 42,
    ...overrides,
  };
}

const BASE_15 = [
  'X-OCR-Tier',
  'X-OCR-Routing-Source',
  'X-OCR-Model',
  'X-OCR-Protocol',
  'X-OCR-Failover',
  'X-OCR-Failover-Attempts',
  'X-OCR-Failover-Path',
  'X-OCR-InPlace-Retries',
  'X-OCR-Breaker-State',
  'X-OCR-Session-ID',
  'X-OCR-Session-Ratchet',
  'X-OCR-Session-Lookup',
  'X-OCR-Request-ID',
  'X-OCR-Latency-MS',
  'X-OCR-Upstream-Stream',
];

describe('buildChatOcrHeaders — frozen base set', () => {
  it('1. plain result emits exactly the 15 base headers, in contract order', () => {
    const headers = buildChatOcrHeaders(chatResult(), 'auto');
    assert.deepStrictEqual(Object.keys(headers), BASE_15);
  });

  it('2. base values follow the frozen formatting rules', () => {
    const headers = buildChatOcrHeaders(
      chatResult({
        fallbackOccurred: true,
        decisionSource: 'judge_prior',
        failoverOccurred: true,
        failoverAttempts: 3,
        failoverPath: ['a/1', 'b/2', 'c/3'],
        inplaceRetries: 2,
        breakerState: 'HALF_OPEN',
        sessionId: 'sess-7',
        sessionRatchetApplied: true,
        sessionLookupType: 'prefix_chain',
        requestId: 'trace-7',
      }),
      'lite'
    );
    assert.equal(headers['X-OCR-Tier'], 'lite-escalated');
    assert.equal(headers['X-OCR-Routing-Source'], 'judge_prior');
    assert.equal(headers['X-OCR-Model'], 'mock-model');
    // Empty (stub result carries no protocol) — never a guessed id.
    assert.equal(headers['X-OCR-Protocol'], '');
    assert.equal(headers['X-OCR-Failover'], 'true');
    assert.equal(headers['X-OCR-Failover-Attempts'], '3');
    assert.equal(headers['X-OCR-Failover-Path'], 'a/1 -> b/2 -> c/3');
    assert.equal(headers['X-OCR-InPlace-Retries'], '2');
    assert.equal(headers['X-OCR-Breaker-State'], 'HALF_OPEN');
    assert.equal(headers['X-OCR-Session-ID'], 'sess-7');
    assert.equal(headers['X-OCR-Session-Ratchet'], 'true');
    assert.equal(headers['X-OCR-Session-Lookup'], 'prefix_chain');
    assert.equal(headers['X-OCR-Request-ID'], 'trace-7');
    assert.equal(headers['X-OCR-Latency-MS'], '42');
  });

  it('3. X-OCR-Model chain is modelUsed || fallbackModel || auto (C-4)', () => {
    assert.equal(buildChatOcrHeaders(chatResult(), 'gate-model')['X-OCR-Model'], 'mock-model');
    assert.equal(
      buildChatOcrHeaders(chatResult({ modelUsed: '' }), 'gate-model')['X-OCR-Model'],
      'gate-model'
    );
    assert.equal(
      buildChatOcrHeaders(chatResult({ modelUsed: '' }), '')['X-OCR-Model'],
      'auto'
    );
  });

  it('3b. X-OCR-Protocol carries the OUTBOUND protocol id verbatim', () => {
    assert.equal(
      buildChatOcrHeaders(chatResult({ modelUsed: 'x/y', protocolUsed: 'openai-chat' }), 'auto')[
        'X-OCR-Protocol'
      ],
      'openai-chat'
    );
  });
});

describe('buildChatOcrHeaders — conditional Thinking-* / Variant', () => {
  it('4. requestedEffort none-or-undefined suppresses the Thinking headers', () => {
    for (const effort of ['none', undefined] as const) {
      const headers = buildChatOcrHeaders(
        chatResult({ requestedEffort: effort, actualEffort: effort, reasoningDegraded: true }),
        'auto'
      );
      assert.equal('X-OCR-Thinking-Requested' in headers, false, `requested=${effort}`);
      assert.equal('X-OCR-Thinking-Actual' in headers, false, `requested=${effort}`);
      assert.equal('X-OCR-Thinking-Degraded' in headers, false, `requested=${effort}`);
    }
  });

  it('4b. a none ask that was NOT served as none still reports the pair', () => {
    // ADR-0035 floor / a member effortMap can serve a real level on a `none`
    // ask; suppressing the block with the ask hid that serve entirely.
    const floored = buildChatOcrHeaders(
      chatResult({ requestedEffort: 'none', actualEffort: 'low', effortSource: 'directive' }),
      'auto'
    );
    assert.equal(floored['X-OCR-Thinking-Requested'], 'none');
    assert.equal(floored['X-OCR-Thinking-Actual'], 'low');
    assert.equal(floored['X-OCR-Thinking-Degraded'], 'false', 'an up-floor is not a degradation');
    assert.equal(floored['X-OCR-Thinking-Source'], 'directive');
    // The streaming path carries the same block in the completion summary.
    const facts = buildChatOcrCompletionFacts(
      chatResult({ requestedEffort: 'none', actualEffort: 'low', effortSource: 'directive' })
    );
    assert.equal(facts['X-OCR-Thinking-Requested'], 'none');
    assert.equal(facts['X-OCR-Thinking-Actual'], 'low');
  });

  it('5. requested effort adds exactly the three Thinking headers after the base set', () => {
    const headers = buildChatOcrHeaders(
      chatResult({ requestedEffort: 'low', actualEffort: 'medium', reasoningDegraded: true }),
      'auto'
    );
    assert.deepStrictEqual(Object.keys(headers).slice(BASE_15.length), [
      'X-OCR-Thinking-Requested',
      'X-OCR-Thinking-Actual',
      'X-OCR-Thinking-Degraded',
    ]);
    assert.equal(headers['X-OCR-Thinking-Requested'], 'low');
    assert.equal(headers['X-OCR-Thinking-Actual'], 'medium');
    assert.equal(headers['X-OCR-Thinking-Degraded'], 'true');
  });

  it('6. actualEffort falls back to requestedEffort; degraded defaults to false', () => {
    const headers = buildChatOcrHeaders(chatResult({ requestedEffort: 'high' }), 'auto');
    assert.equal(headers['X-OCR-Thinking-Actual'], 'high');
    assert.equal(headers['X-OCR-Thinking-Degraded'], 'false');
  });

  it('6b. effortSource appends X-OCR-Thinking-Source only when known (ADR-0012)', () => {
    const withSource = buildChatOcrHeaders(
      chatResult({ requestedEffort: 'high', actualEffort: 'high', effortSource: 'judge' }),
      'auto'
    );
    assert.equal(withSource['X-OCR-Thinking-Source'], 'judge');
    // No source knowledge → no header (pre-ADR executions stay byte-identical).
    const without = buildChatOcrHeaders(chatResult({ requestedEffort: 'high' }), 'auto');
    assert.equal('X-OCR-Thinking-Source' in without, false);
  });

  it('7. variantUsed appends X-OCR-Variant last; absent otherwise', () => {
    const withVariant = buildChatOcrHeaders(chatResult({ variantUsed: 'strong' }), 'auto');
    assert.equal(withVariant['X-OCR-Variant'], 'strong');
    assert.deepStrictEqual(Object.keys(withVariant).at(-1), 'X-OCR-Variant');
    assert.equal('X-OCR-Variant' in buildChatOcrHeaders(chatResult(), 'auto'), false);
  });

  it('7b. streamed turns append the TTFT / decode-window pair; buffered turns omit both', () => {
    const streamed = buildChatOcrHeaders(chatResult({ ttftMs: 1234, genMs: 500 }), 'auto');
    assert.equal(streamed['X-OCR-TTFT-MS'], '1234');
    assert.equal(streamed['X-OCR-Gen-MS'], '500');
    // The decode window is the token-rate denominator: no stream, no window.
    const buffered = buildChatOcrHeaders(chatResult(), 'auto');
    assert.equal('X-OCR-TTFT-MS' in buffered, false);
    assert.equal('X-OCR-Gen-MS' in buffered, false);
  });

  it('7c. a leaked tool-call markup count rides X-OCR-Tool-Markup-Leak (ADR-0034)', () => {
    const leaked = buildChatOcrHeaders(
      chatResult({
        response: { toolMarkupLeak: { calls: 3 } } as unknown as ExecutionResult['response'],
      }),
      'auto',
    );
    assert.equal(leaked['X-OCR-Tool-Markup-Leak'], '3');
    assert.equal('X-OCR-Tool-Markup-Leak' in buildChatOcrHeaders(chatResult(), 'auto'), false);
  });

  it('7d. scoped recovery and residual leakage have distinct headers (ADR-0034)', () => {
    const headers = buildChatOcrHeaders(
      chatResult({
        response: {
          toolMarkupLeak: { calls: 1 },
          toolTextRecovery: { kind: 'dsml', calls: 2 },
        } as unknown as ExecutionResult['response'],
      }),
      'auto',
    );
    assert.equal(headers['X-OCR-Tool-Markup-Leak'], '1');
    assert.equal(headers['X-OCR-Recovered-Tool-Calls'], '2');
    assert.equal('X-OCR-Recovered-Tool-Calls' in buildChatOcrHeaders(chatResult(), 'auto'), false);
  });

  it('7e. stripped signed items ride X-OCR-Stripped-Signatures (ADR-0033 amendment)', () => {
    const stripped = buildChatOcrHeaders(chatResult({ strippedSignatures: 2 }), 'auto');
    assert.equal(stripped['X-OCR-Stripped-Signatures'], '2');
    assert.equal('X-OCR-Stripped-Signatures' in buildChatOcrHeaders(chatResult(), 'auto'), false);
    assert.equal('X-OCR-Stripped-Signatures' in buildChatOcrHeaders(chatResult({ strippedSignatures: 0 }), 'auto'), false);
  });

  it('7f. native-chain outcome and counts ride X-OCR headers (ADR-0062)', () => {
    const attached = buildChatOcrHeaders(
      chatResult({
        nativeChain: {
          outcome: 'attached',
          protocol: 'anthropic-messages',
          restoredItems: 4,
          droppedNativeItems: 1,
          committed: true,
          cleanupScopes: 1,
        },
      }),
      'auto',
    );
    assert.equal(attached['X-OCR-Native-Chain-Outcome'], 'attached');
    assert.equal(attached['X-OCR-Native-Chain-Protocol'], 'anthropic-messages');
    assert.equal(attached['X-OCR-Native-Chain-Restored'], '4');
    assert.equal(attached['X-OCR-Native-Chain-Dropped'], '1');
    assert.equal(attached['X-OCR-Native-Chain-Committed'], 'true');
    assert.equal(attached['X-OCR-Native-Chain-Cleanup'], '1');
    const none = buildChatOcrHeaders(chatResult(), 'auto');
    assert.equal('X-OCR-Native-Chain-Outcome' in none, false);
  });

  it('8. thinking + variant combine: 19 keys total', () => {
    const headers = buildChatOcrHeaders(
      chatResult({ requestedEffort: 'low', actualEffort: 'low', variantUsed: 'quick' }),
      'auto'
    );
    assert.equal(Object.keys(headers).length, 19);
  });
});

describe('buildChatOcrHeaders — stub tolerance (frozen ?? / || defaults)', () => {
  it('9. partial stub result never throws and lands on contract defaults', () => {
    // Mirrors ingress-proxy test stubs: fields beyond tier/model absent.
    const stub = { response: {}, tierUsed: 'plus', fallbackOccurred: false } as unknown as ExecutionResult;
    const headers = buildChatOcrHeaders(stub, 'stub-fallback');
    assert.equal(headers['X-OCR-Tier'], 'plus');
    assert.equal(headers['X-OCR-Routing-Source'], 'default');
    assert.equal(headers['X-OCR-Model'], 'stub-fallback');
    assert.equal(headers['X-OCR-Failover'], 'false');
    assert.equal(headers['X-OCR-Failover-Attempts'], '1');
    assert.equal(headers['X-OCR-Failover-Path'], '');
    assert.equal(headers['X-OCR-InPlace-Retries'], '0');
    assert.equal(headers['X-OCR-Breaker-State'], 'CLOSED');
    assert.equal(headers['X-OCR-Session-ID'], '');
    assert.equal(headers['X-OCR-Session-Ratchet'], 'false');
    assert.equal(headers['X-OCR-Session-Lookup'], '');
    assert.equal(headers['X-OCR-Request-ID'], '');
    assert.equal(headers['X-OCR-Latency-MS'], '0');
    assert.equal(headers['X-OCR-Upstream-Stream'], 'buffered');
    assert.equal(headers['X-OCR-Protocol'], '');
  });

  it('10. nearly-empty object still produces the 15 base keys without throwing', () => {
    const headers = buildChatOcrHeaders({} as unknown as ExecutionResult, 'gate');
    assert.deepStrictEqual(Object.keys(headers), BASE_15);
    assert.equal(headers['X-OCR-Model'], 'gate');
  });
});

describe('buildSystemoneOcrHeaders', () => {
  it('11. emits exactly the three decision-surface headers', () => {
    assert.deepStrictEqual(buildSystemoneOcrHeaders('native/plus-b', 'converted', 17), {
      'X-OCR-Model': 'native/plus-b',
      'X-OCR-Systemone-Upstream': 'converted',
      'X-OCR-Latency-MS': '17',
    });
    const converted = buildSystemoneOcrHeaders('chat/x', 'converted', 0);
    assert.deepStrictEqual(Object.keys(converted), [
      'X-OCR-Model',
      'X-OCR-Systemone-Upstream',
      'X-OCR-Latency-MS',
    ]);
    assert.equal(converted['X-OCR-Systemone-Upstream'], 'converted');
    assert.equal(converted['X-OCR-Latency-MS'], '0');
  });
});

describe('X-OCR-Degraded-Media header parity (ADR-0064)', () => {
  it('emits on buffered and SSE routing headers, deduplicates completion facts, and omits when zero', () => {
    const degraded = chatResult({ degradedMediaParts: 2, degradedMediaKinds: ['input:audio', 'input:image'] });
    const buffered = buildChatOcrHeaders(degraded, 'auto');
    assert.equal(buffered['X-OCR-Degraded-Media'], 'input:audio,input:image:2');

    const routing = buildChatOcrRoutingHeaders(degraded, 'auto');
    assert.equal(routing['X-OCR-Degraded-Media'], 'input:audio,input:image:2');

    const completion = buildChatOcrCompletionFacts(degraded);
    assert.equal('X-OCR-Degraded-Media' in completion, false);

    const clean = chatResult({ degradedMediaParts: 0, degradedMediaKinds: [] });
    assert.equal('X-OCR-Degraded-Media' in buildChatOcrHeaders(clean, 'auto'), false);
    assert.equal('X-OCR-Degraded-Media' in buildChatOcrRoutingHeaders(clean, 'auto'), false);
    assert.equal('X-OCR-Degraded-Media' in buildChatOcrCompletionFacts(clean), false);
  });
});
