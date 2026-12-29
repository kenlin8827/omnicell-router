import { describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import {
  ChatEventEncoder,
  ChatStreamDecoder,
  type ChatStreamErrorEnvelope,
} from '../../src/ir/adapters/openai-chat-stream.js';
import { AnthropicMessagesEventEncoder } from '../../src/ir/adapters/anthropic-messages.js';
import { GoogleGeminiEventEncoder } from '../../src/ir/adapters/google-gemini-compat.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import { OpenAIResponsesEventEncoder, newResponseStreamSequence } from '../../src/ir/adapters/openai-responses-output.js';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { chatSurface } from '../../src/surfaces/chat.js';
import { canonicalResponseToEvents } from '../../src/ir/stream.js';
import type { CanonicalResponse, StreamEvent } from '../../src/ir/types.js';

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
  });
});
