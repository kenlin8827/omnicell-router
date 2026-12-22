import { describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { ModelRegistration, ProviderConfig } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { ChatCompletionRequest } from '../../src/types/openai.js';
import { toIR } from '../helpers/ir.js';

function makeModel(): ModelRegistration {
  return {
    id: 'test-provider/test-model',
    provider: 'test-provider',
    upstreamModel: 'upstream-model-id',
    tier: 'plus',
    isDefaultInTier: false,
    wire: 'openai-chat',
    pricing: { input: 1, output: 2, cacheRead: 0.25 },
  };
}

/**
 * Regression: `createCompletion` is the BUFFERED path (a wire with no streaming
 * executor, the schema-assertion cascade, mock mode, or a client that did not
 * ask for a stream), so a client-sent `stream_options` must be stripped — strict
 * upstreams (e.g. Alibaba) reject stream_options without stream:true with a 400.
 * A streamed client is served by `createStream` instead, which sets both.
 */
describe('OpenAIChatProvider payload shaping', () => {
  test('createCompletion strips stream_options from a non-streaming payload', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      } as ChatCompletionRequest;

      const res = await provider.createCompletion(toIR(request), makeModel());
      expect(res.status).toBe('completed');
      expect(res.output[0]).toMatchObject({ type: 'message', content: [{ type: 'text', text: 'ok' }] });
      expect(received).not.toBeNull();
      expect(received.stream).toBe(false);
      expect(received.stream_options).toBeUndefined();
      expect(received.router_options).toBeUndefined();
      expect(received.model).toBe('upstream-model-id');
    } finally {
      server.stop(true);
    }
  });

  test('createCompletion strips temperature when model.temperature === false (models.dev tri-state)', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 1,
        top_p: 0.9,
      } as ChatCompletionRequest;

      // false → strip temperature (top_p has no capability flag, so it still passes through)
      const stripped = { ...makeModel(), temperature: false as const };
      await provider.createCompletion(toIR(request), stripped);
      expect(received.temperature).toBeUndefined();
      expect(received.top_p).toBe(0.9);

      // true / undefined → passed through unchanged
      await provider.createCompletion(toIR(request), { ...makeModel(), temperature: true });
      expect(received.temperature).toBe(1);
      await provider.createCompletion(toIR(request), makeModel());
      expect(received.temperature).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test('createStream sets stream and stream_options together', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        const body = `data: ${JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
        })}\n\ndata: [DONE]\n\n`;
        return new Response(body, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
      };

      const stream = await provider.createStream(toIR(request), makeModel());
      const events = [];
      for await (const event of stream) events.push(event);
      expect(events.some((event) => event.type === 'response.output_text.delta' && event.text === 'ok')).toBe(true);
      expect(events.at(-1)?.type).toBe('response.completed');
      expect(received.stream).toBe(true);
      expect(received.stream_options).toEqual({ include_usage: true });
    } finally {
      server.stop(true);
    }
  });

  test('createCompletion forwards reasoning_effort to upstream', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
      } as ChatCompletionRequest;

      await provider.createCompletion(toIR(request), makeModel());
      expect(received.reasoning_effort).toBe('high');
    } finally {
      server.stop(true);
    }
  });

  test('createStream forwards reasoning_effort to upstream', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return new Response(
          `data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n` +
            `data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n` +
            `data: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        );
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'medium',
      } as ChatCompletionRequest;

      const stream = await provider.createStream(toIR(request), makeModel());
      for await (const _ of stream) { /* drain */ }
      expect(received.reasoning_effort).toBe('medium');
    } finally {
      server.stop(true);
    }
  });

  // P1.3 regression removed: the openai-chat provider used to
  // translate `max` → `xhigh` here, but the orchestrator's downgrade step
  // already collapses `max` to the model's highest supported tier before
  // reaching this provider. A `max` that survives is a config error and
  // should surface as an upstream 400, not be silently masked.
  test('createCompletion forwards reasoning_effort verbatim', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
      } as ChatCompletionRequest;

      await provider.createCompletion(toIR(request), makeModel());
      expect(received.reasoning_effort).toBe('high');
    } finally {
      server.stop(true);
    }
  });

  /**
   * The OpenAI `developer` role (o1-era) is 400-rejected by the long tail of
   * OpenAI-compatible servers. The IR -> Chat projection now folds all
   * system/developer blocks into ONE system message (text preserved), so the
   * `supportsDeveloperRole` opt-out is inert; see the assertions below.
   */
  test('createCompletion rewrites developer role to system and keeps a mid-conversation instruction in place', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [
          { role: 'developer', content: 'instructions' },
          { role: 'user', content: 'hi' },
          { role: 'developer', content: 'more instructions' },
        ],
      } as ChatCompletionRequest;

      // Each developer block reaches the wire where the client sent it: the one before
      // the first user turn becomes the head system message, and one sent AFTER it
      // stays in that position (relocating it would promote a turn-scoped rule to a
      // permanent one, and the prompt bytes of earlier turns must not change).
      // developer → system is the role this wire understands: supportsDeveloperRole is
      // documented INERT (src/config/types.ts), so no host is promised that role.
      await provider.createCompletion(toIR(request), makeModel());
      expect(received.messages).toEqual([
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'more instructions' },
      ]);

      await provider.createCompletion(toIR(request), { ...makeModel(), supportsDeveloperRole: true });
      expect(received.messages).toEqual([
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'more instructions' },
      ]);

      // The declared opt-out restores the single-message fold for a host that rejects
      // a system message anywhere but index 0 — the text survives either way.
      await provider.createCompletion(toIR(request), {
        ...makeModel(),
        compatibility: { foldMidConversationSystem: true },
      });
      expect(received.messages).toEqual([
        { role: 'system', content: 'instructions\n\nmore instructions' },
        { role: 'user', content: 'hi' },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test('createStream rewrites developer role to system by default', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        const body = `data: ${JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
        })}\n\ndata: [DONE]\n\n`;
        return new Response(body, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const request: ChatCompletionRequest = {
        model: 'test-provider/test-model',
        messages: [{ role: 'developer', content: 'instructions' }],
      } as ChatCompletionRequest;

      const stream = await provider.createStream(toIR(request), makeModel());
      for await (const _ of stream) { /* drain */ }
      expect(received.messages).toEqual([{ role: 'system', content: 'instructions' }]);
    } finally {
      server.stop(true);
    }
  });

  test('drops builtin/custom tool definitions the portable Chat wire cannot carry', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const config: ProviderConfig = {
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      };
      const provider = new OpenAIChatProvider(config);
      const ir: CanonicalRequest = {
        model: 'test-provider/test-model',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [
          { type: 'function', function: { name: 'exec_command', parameters: { type: 'object', properties: {} } } },
          { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
          { type: 'builtin', kind: 'web_search', config: {} },
        ],
        toolChoice: { type: 'required' },
      };

      const res = await provider.createCompletion(ir, makeModel());
      expect(res.status).toBe('completed');
      expect(received.tools).toEqual([
        {
          type: 'function',
          function: { name: 'exec_command', parameters: { type: 'object', properties: {} } },
        },
      ]);
      expect(received.tool_choice).toBe('required');
    } finally {
      server.stop(true);
    }
  });

  test('createCompletion folds a reasoning history summary into reasoning_content instead of refusing (reported deepseek-flash 400)', async () => {
    let received: any = null;
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'upstream-model-id',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });

    try {
      const provider = new OpenAIChatProvider({
        name: 'test-provider',
        type: 'openai-chat',
        baseUrl: `http://localhost:${server.port}`,
        apiKey: 'sk-test',
      });
      const ir: CanonicalRequest = {
        model: 'test-provider/test-model',
        stream: false,
        input: [
          { type: 'reasoning', text: 'plan', summary: ['headline', 'detail'] },
          { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
        ],
        include: ['reasoning.encrypted_content'],
        text: { verbosity: 'high' },
        reasoning: { effort: 'high', summary: 'auto' },
      };

      const res = await provider.createCompletion(ir, makeModel());
      expect(res.status).toBe('completed');
      expect(received).not.toBeNull();
      expect(received.include).toBeUndefined();
      expect(received.verbosity).toBeUndefined();
      expect(received.reasoning).toBeUndefined();
      const assistant = received.messages.find((m: any) => m.role === 'assistant');
      expect(assistant.reasoning_content).toBe('plan\nheadline\ndetail');
      expect(JSON.stringify(received)).not.toContain('summary');
    } finally {
      server.stop(true);
    }
  });
});
