import { describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import {
  ChatEventEncoder,
  ChatStreamDecoder,
  type ChatStreamErrorEnvelope,
} from '../../src/ir/adapters/openai-chat-stream.js';
import { AnthropicMessagesEventEncoder } from '../../src/ir/adapters/anthropic-messages.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';
import { GoogleGeminiEventEncoder } from '../../src/ir/adapters/google-gemini-compat.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import { OpenAIResponsesEventEncoder, newResponseStreamSequence } from '../../src/ir/adapters/openai-responses-output.js';
import { OpenAIResponsesStreamDecoder } from '../../src/ir/adapters/openai-responses-stream.js';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { FailureEventLog, getFailureEventLog, setFailureEventLogForTests } from '../../src/observability/failure-events.js';
import { chatSurface } from '../../src/surfaces/chat.js';
import { anthropicSurface } from '../../src/surfaces/anthropic.js';
import { responsesSurface, __resetResponsesSurfaceForTests, hasResponseChainForSession } from '../../src/surfaces/responses.js';
import { canonicalResponseToEvents } from '../../src/ir/stream.js';
import type { CanonicalResponse, StreamEvent } from '../../src/ir/types.js';
import type { RouterConfig } from '../../src/config/types.js';

/**
 * A mid-stream failure crosses every wire with an upstream error CODE, and the
 * client branches on it: Claude Code retries a `rate_limit_error` /
 * `overloaded_error` differently, a Gemini client backs off on
 * `RESOURCE_EXHAUSTED`, an OpenAI-compatible client parses `{"error": {...}}`.
 * Flattening every code into one generic server error — or dropping the frame
 * entirely — is silent: the request still ends, the reason is gone.
 */
describe('stream error fidelity — canonical error code survives every wire', () => {
  describe('openai-chat inbound (SSE error frame)', () => {
    test('an in-band {"error":...} frame becomes a canonical error event, not an empty response.created', () => {
      const decoder = new ChatStreamDecoder();
      const frame = {
        error: { message: 'Rate limit reached for model', code: 'rate_limit_exceeded', type: 'requests' },
      } as ChatStreamErrorEnvelope;

      const events = decoder.push(frame);

      expect(events).toEqual([
        { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached for model' },
      ]);
      // The error terminates the turn: a later chunk and finish() add nothing.
      expect(decoder.finish()).toEqual([]);
    });

    test('a numeric code and a missing message still decode without fabricating a response', () => {
      const decoder = new ChatStreamDecoder();
      const events = decoder.push({ error: { code: 429 } } as ChatStreamErrorEnvelope);
      expect(events).toEqual([{ type: 'error', code: '429', message: 'Upstream stream failed.' }]);
    });

    test('a real chunk is unaffected by the error branch', () => {
      const decoder = new ChatStreamDecoder();
      const events = decoder.push({
        id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5',
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
      });
      expect(events.some((e) => e.type === 'response.created')).toBe(true);
      expect(events.some((e) => e.type === 'error')).toBe(false);
    });
  });

  describe('openai-chat outbound', () => {
    test('an error event with a rate-limit code renders as an error frame, not a chunk', () => {
      const encoder = new ChatEventEncoder({ deferUsage: true });
      encoder.encode({ type: 'response.created', id: 'chatcmpl-1', model: 'gpt-5' }, 'gpt-5');

      const frame = encoder.encode({ type: 'error', code: 'rate_limit_exceeded', message: 'slow down' }, 'gpt-5');

      expect(frame).toEqual({
        error: { message: 'slow down', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
      });
      // Terminal: nothing may follow the failure, and a second error is dropped.
      expect(encoder.encode({ type: 'error', message: 'again' }, 'gpt-5')).toBeNull();
      expect(encoder.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'late' }, 'gpt-5')).toBeNull();
    });

    test('a response.failed event carries its canonical error code and message', () => {
      const encoder = new ChatEventEncoder({ deferUsage: true });
      const frame = encoder.encode({
        type: 'response.failed',
        reason: 'upstream stream failed',
        error: { code: '503', message: 'engine overloaded' },
      }, 'gpt-5');
      expect(frame).toEqual({
        error: { message: 'engine overloaded', type: 'api_error', code: '503' },
      });
    });

    test('an unknown or absent code stays api_error', () => {
      const encoder = new ChatEventEncoder({ deferUsage: true });
      expect(encoder.encode({ type: 'error', message: 'boom' }, 'gpt-5')).toEqual({
        error: { message: 'boom', type: 'api_error' },
      });
    });
  });

  describe('anthropic-messages outbound', () => {
    test('error.type follows the canonical code instead of always api_error', () => {
      const cases: Array<[string | undefined, string]> = [
        ['rate_limit_error', 'rate_limit_error'],
        ['insufficient_quota', 'rate_limit_error'],
        ['429', 'rate_limit_error'],
        ['overloaded_error', 'overloaded_error'],
        ['529', 'overloaded_error'],
        ['authentication_error', 'authentication_error'],
        ['permission_denied', 'permission_error'],
        ['not_found', 'not_found_error'],
        ['request_too_large', 'request_too_large'],
        ['invalid_request_error', 'invalid_request_error'],
        ['something_else', 'api_error'],
        [undefined, 'api_error'],
      ];
      for (const [code, expected] of cases) {
        const encoder = new AnthropicMessagesEventEncoder();
        const frames = encoder.encode(
          { type: 'error', ...(code !== undefined ? { code } : {}), message: 'upstream said no' },
          'claude-sonnet-4-5',
        );
        expect(frames).toEqual([{ type: 'error', error: { type: expected, message: 'upstream said no' } }]);
      }
    });

    test('a response.failed event keeps the canonical error code in error.type', () => {
      const encoder = new AnthropicMessagesEventEncoder();
      const frames = encoder.encode({
        type: 'response.failed',
        reason: 'upstream stream failed',
        error: { code: 'overloaded_error', message: 'engine overloaded' },
      }, 'claude-sonnet-4-5');
      expect(frames).toEqual([{
        type: 'error',
        error: { type: 'overloaded_error', message: 'engine overloaded' },
      }]);
    });
  });

  describe('google-gemini outbound', () => {
    test('the gRPC status follows the canonical code instead of always INTERNAL', () => {
      const cases: Array<[string | undefined, number, string]> = [
        ['RESOURCE_EXHAUSTED', 429, 'RESOURCE_EXHAUSTED'],
        ['rate_limit_exceeded', 429, 'RESOURCE_EXHAUSTED'],
        ['UNAVAILABLE', 503, 'UNAVAILABLE'],
        ['overloaded_error', 503, 'UNAVAILABLE'],
        ['UNAUTHENTICATED', 401, 'UNAUTHENTICATED'],
        ['PERMISSION_DENIED', 403, 'PERMISSION_DENIED'],
        ['NOT_FOUND', 404, 'NOT_FOUND'],
        ['INVALID_ARGUMENT', 400, 'INVALID_ARGUMENT'],
        ['boom', 500, 'INTERNAL'],
        [undefined, 500, 'INTERNAL'],
      ];
      for (const [code, expectedCode, expectedStatus] of cases) {
        const encoder = new GoogleGeminiEventEncoder();
        const frames = encoder.encode(
          { type: 'error', ...(code !== undefined ? { code } : {}), message: 'upstream said no' },
          'gemini-2.5-pro',
        );
        expect(frames).toEqual([{
          error: { code: expectedCode, message: 'upstream said no', status: expectedStatus },
        }]);
      }
    });
  });

  describe('buffered canonical folding', () => {
    test('a folded error event keeps its code on the terminal response', () => {
      const response: CanonicalResponse = { status: 'failed', output: [], error: { code: 'rate_limit_exceeded', message: 'slow down' } };
      const events = canonicalResponseToEvents(response);
      const folded = events.find((e) => e.type === 'response.failed');
      expect(folded && folded.type === 'response.failed' ? folded.error?.code : undefined).toBe('rate_limit_exceeded');
    });
  });

  describe('end-to-end terminal discipline and error-first safety', () => {
    test('OpenAIChatProvider + postProviderStream terminates cleanly on in-band SSE error without EOF throw', async () => {
      const server = serve({
        port: 0,
        fetch() {
          const body = `data: ${JSON.stringify({ error: { code: 'overloaded_error', message: 'busy' } })}\n\n`;
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      try {
        const provider = new OpenAIChatProvider({
          name: 'sse-err',
          type: 'openai-chat',
          baseUrl: `http://127.0.0.1:${server.port}`,
          apiKey: 'sk-test',
        });
        const stream = await provider.createStream(
          { model: 'm1', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
          { id: 'sse-err/m1', provider: 'sse-err', upstreamModel: 'm1', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } },
        );
        const events: StreamEvent[] = [];
        for await (const ev of stream) events.push(ev);
        expect(events).toEqual([{ type: 'error', code: 'overloaded_error', message: 'busy' }]);
      } finally {
        server.stop(true);
      }
    });

    test('chatSurface.streamEnd emits error frame on response.failed and suppresses [DONE] after error', () => {
      const parsed = chatSurface.parse({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] });
      if ('error' in parsed) throw new Error(parsed.error);
      const endFailed = chatSurface.streamEnd!(
        {
          modelUsed: 'm1',
          provider: 'p',
          tierUsed: 'plus',
          latencyMs: 1,
          failoverOccurred: false,
          failoverAttempts: 1,
          inplaceRetries: 0,
          response: { status: 'failed', output: [], error: { code: 'rate_limit_exceeded', message: 'slow down' } },
        } as any,
        parsed.state,
      );
      const joinedFailed = endFailed.join('');
      expect(joinedFailed).toContain('"rate_limit_error"');
      expect(joinedFailed).not.toContain('content_filter');
      expect(joinedFailed).not.toContain('[DONE]');

      // Post-error streamEnd: error frame already emitted via encodeChunk.
      const parsed2 = chatSurface.parse({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] });
      if ('error' in parsed2) throw new Error(parsed2.error);
      chatSurface.encodeChunk!(
        { type: 'error', code: 'rate_limit_exceeded', message: 'mid-stream fail' },
        { model: 'm1', includeUsage: true, state: parsed2.state },
      );
      const endAfterErr = chatSurface.streamEnd!(
        {
          modelUsed: 'm1',
          provider: 'p',
          tierUsed: 'plus',
          latencyMs: 1,
          failoverOccurred: false,
          failoverAttempts: 1,
          inplaceRetries: 0,
          response: { status: 'completed', output: [] },
        } as any,
        parsed2.state,
      );
      const joinedAfterErr = endAfterErr.join('');
      expect(joinedAfterErr).not.toContain('finish_reason');
      expect(joinedAfterErr).not.toContain('[DONE]');
    });

    test('GoogleGeminiEventEncoder emits error on response.failed & failed encodeTerminal, never finishReason OTHER', () => {
      const enc1 = new GoogleGeminiEventEncoder();
      const failedFrames = enc1.encode(
        { type: 'response.failed', error: { code: 'UNAVAILABLE', message: 'down' } },
        'gemini-2.5-pro',
      );
      expect(failedFrames).toEqual([{ error: { code: 503, status: 'UNAVAILABLE', message: 'down' } }]);
      expect(enc1.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'late' }, 'gemini-2.5-pro')).toEqual([]);

      const enc2 = new GoogleGeminiEventEncoder();
      const termFrames = enc2.encodeTerminal(
        { status: 'failed', output: [], error: { code: 'RESOURCE_EXHAUSTED', message: 'quota hit' } },
        'gemini-2.5-pro',
      );
      expect(termFrames).toEqual([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota hit' } }]);
      expect(JSON.stringify(termFrames)).not.toContain('OTHER');
    });

    test('GoogleGeminiStreamDecoder emits no synthetic response.created on error-first frame and handles numeric error.code', () => {
      const dec = new GoogleGeminiStreamDecoder();
      const events = dec.push({ error: { code: 429, message: 'rate limited' } });
      expect(events).toEqual([{ type: 'error', code: '429', message: 'rate limited' }]);
      expect(dec.push({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'late' }] } }] })).toEqual([]);
      expect(dec.finish()).toEqual([]);
    });

    test('Anthropic and Responses encoders suppress chunks after terminal error', () => {
      const antEnc = new AnthropicMessagesEventEncoder();
      expect(antEnc.encode({ type: 'error', code: 'overloaded_error', message: 'busy' }, 'claude-sonnet-4-5')).toHaveLength(1);
      expect(antEnc.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'late' }, 'claude-sonnet-4-5')).toEqual([]);

      const respEnc = new OpenAIResponsesEventEncoder('resp_1', 'msg_1', newResponseStreamSequence(), false);
      expect(respEnc.encode({ type: 'error', code: 'rate_limit_exceeded', message: 'slow' }, 'gpt-5')).toHaveLength(1);
      expect(respEnc.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'late' }, 'gpt-5')).toEqual([]);
    });

    test('all stream decoders drop trailing frames after terminalSent', () => {
      const chatDec = new ChatStreamDecoder();
      expect(chatDec.push({ error: { code: 'rate_limit_exceeded', message: 'stop' } })).toHaveLength(1);
      expect(chatDec.push({
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5',
        choices: [{ index: 0, delta: { content: 'late' }, finish_reason: null }],
      })).toEqual([]);

      const antDec = new AnthropicMessagesStreamDecoder();
      expect(antDec.push({ type: 'error', error: { type: 'overloaded_error', message: 'stop' } })).toHaveLength(1);
      expect(antDec.push({ type: 'not_a_real_event' })).toEqual([]);
      expect(antDec.push({ type: 'message_stop' })).toEqual([]);

      const respDec = new OpenAIResponsesStreamDecoder();
      expect(respDec.push({ type: 'error', code: 'rate_limit_exceeded', message: 'stop' })).toHaveLength(1);
      expect(respDec.push({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'late' })).toEqual([]);
      expect(respDec.push({ type: 'response.completed', response: { status: 'completed' } })).toEqual([]);
    });

    test('anthropicSurface.streamEnd and responsesSurface.streamEnd preserve response.error.code', () => {
      const antParsed = anthropicSurface.parse({ model: 'm1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
      if ('error' in antParsed) throw new Error(antParsed.error);
      const antFrames = anthropicSurface.streamEnd!(
        {
          modelUsed: 'm1',
          provider: 'p',
          tierUsed: 'plus',
          latencyMs: 1,
          failoverOccurred: false,
          failoverAttempts: 1,
          inplaceRetries: 0,
          response: { status: 'failed', output: [], reason: 'busy', error: { code: 'overloaded_error', message: 'overloaded' } },
        } as any,
        antParsed.state,
      ).join('');
      expect(antFrames).toContain('"type":"overloaded_error"');

      const respParsed = responsesSurface.parse({ model: 'm1', input: 'hi' });
      if ('error' in respParsed) throw new Error(respParsed.error);
      const respFrames = responsesSurface.streamEnd!(
        {
          modelUsed: 'm1',
          provider: 'p',
          tierUsed: 'plus',
          latencyMs: 1,
          failoverOccurred: false,
          failoverAttempts: 1,
          inplaceRetries: 0,
          response: { status: 'failed', output: [], reason: 'slow', error: { code: 'rate_limit_exceeded', message: 'slow down' } },
        } as any,
        respParsed.state,
      ).join('');
      expect(respFrames).toContain('"code":"rate_limit_exceeded"');
    });

    test('responsesSurface.afterResult does not persist failed responses into RespStore', () => {
      __resetResponsesSurfaceForTests();
      const parsed = responsesSurface.parse({ model: 'm1', input: 'hi', store: true });
      if ('error' in parsed) throw new Error(parsed.error);
      responsesSurface.afterResult!(
        {
          sessionId: 'sess-failed-resp',
          modelUsed: 'm1',
          provider: 'p',
          tierUsed: 'plus',
          latencyMs: 1,
          failoverOccurred: false,
          failoverAttempts: 1,
          inplaceRetries: 0,
          response: { status: 'failed', output: [], error: { code: 'overloaded_error', message: 'failed' } },
        } as any,
        parsed.state,
      );
      expect(hasResponseChainForSession('sess-failed-resp')).toBe(false);
    });

    test('orchestrator records failure (never success or affinity bind) for in-band failed SSE response', async () => {
      const prevLog = setFailureEventLogForTests(new FailureEventLog());
      try {
        const config: RouterConfig = {
          port: 3000,
          host: '127.0.0.1',
          baselineModel: 'sse-p/m1',
          fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
          circuitBreaker: { enabled: true, failureThreshold: 5 },
          models: [
            { id: 'sse-p/m1', provider: 'sse-p', upstreamModel: 'm1', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 0, output: 0, cacheRead: 0 } },
          ],
        };
        const registry = new ProviderRegistry(config, false);
        registry.registerProvider(
          'sse-p',
          {
            name: 'sse-p',
            async createCompletion() {
              return { status: 'failed', output: [], error: { code: 'rate_limit_exceeded', message: 'in-band limit' } };
            },
            async createStream() {
              return {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'error', code: 'rate_limit_exceeded', message: 'in-band limit' } satisfies StreamEvent;
                },
              };
            },
          } as never,
          [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }],
        );
        const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
        const res = await orchestrator.process(
          { model: 'sse-p/m1', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
          { headers: { 'x-session-id': 'sess-inband-fail' } },
          { stageRouting: () => {}, onChunk: () => {}, get committed() { return true; } },
        );
        expect(res.response?.status).toBe('failed');
        const snap = registry.getCircuitBreakerManager().getModelCredentialBreaker('sse-p/m1', 'aa11bb22')?.getSnapshot();
        expect(snap?.totalSuccesses ?? 0).toBe(0);
        expect(snap?.totalFailures).toBe(1);
        const session = orchestrator.getSessionManager().getSession('sess-inband-fail');
        expect(session?.boundKeyHashPrefix).toBeUndefined();
        expect(session?.lastServedDeployment).toBeUndefined();
        const rows = getFailureEventLog().list().filter((r) => r.model === 'sse-p/m1');
        expect(rows.length).toBe(1);
        expect(rows[0].errorClass).toBe('RATE_LIMITED');
        expect(rows[0].status).toBe(429);
      } finally {
        setFailureEventLogForTests(prevLog);
      }
    });
  });
});
