import { describe, expect, it } from 'bun:test';
import { serve } from 'bun';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { chatRequestToIR } from '../../src/ir/adapters/openai-chat.js';
import { applyCompression } from '../../src/compression/index.js';
import { compressWithHeadroom } from '../../src/compression/headroom.js';
import { injectCaveman } from '../../src/compression/caveman.js';
import { compressToolOutputs } from '../../src/compression/tool-output.js';
import { compressBuildLog, compressGeneric, compressGitDiff, compressGrepHits } from '../../src/compression/compressors.js';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { emitClientRequest } from '../../src/observability/http-exchange.js';
import { UpstreamEventContext } from '../../src/observability/upstream-events.js';

const model: ModelRegistration = {
  id: 'p/m', provider: 'p', upstreamModel: 'upstream-m', tier: 'plus',
  pricing: { input: 1, output: 1, cacheRead: 0.1 },
};

function toolRequest(text: string): CanonicalRequest {
  return {
    model: 'auto', stream: false,
    input: [
      { type: 'message', role: 'system', cache: { type: 'ephemeral' }, content: [{ type: 'text', text: 'system', cache: { type: 'ephemeral' } }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'inspect' }] },
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'run', arguments: '{"command":"git status"}', signature: 'signed-call' },
      { type: 'tool_result', callId: 'call_1', content: [
        { type: 'text', text },
        { type: 'extension', protocol: 'fixture', payload: { opaque: true } },
      ] },
    ],
    tools: [{ type: 'function', function: {
      name: 'run', description: text, parameters: { type: 'object' }, cache: { type: 'ephemeral' },
    } }],
  };
}

describe('compression integrity and cache-prefix stability', () => {
  it('RTK changes only tool_result text parts', () => {
    const text = 'On branch main\nChanges not staged for commit:\n  modified:   a.ts\n'.repeat(40);
    const request = toolRequest(text);
    const before = structuredClone(request);
    const stats = compressToolOutputs(request, true);
    expect(stats!.hits.length).toBeGreaterThan(0);
    expect(request.input.slice(0, 3)).toEqual(before.input.slice(0, 3));
    expect(request.tools).toEqual(before.tools);
    const result = request.input[3];
    expect(result).toMatchObject({ type: 'tool_result' });
    if (result?.type !== 'tool_result') throw new Error('tool result missing');
    expect(result.content[1]).toEqual(before.input[3].type === 'tool_result' ? before.input[3].content[1] : undefined);
    expect(result.content[0].type === 'text' ? result.content[0].text : '').toContain('[token-saver: git-status');
  });

  it('RTK leaves cached, signed, annotated and logprob text parts untouched', () => {
    const longOutput = 'On branch main\nChanges not staged for commit:\n  modified:   a.ts\n'.repeat(40);
    const protectedParts: Array<Record<string, unknown>> = [
      { cache: { type: 'ephemeral' } },
      { signature: 'part-signature' },
      { annotations: [{ type: 'file_path', fileId: 'f1' }] },
      { logprobs: [{ token: 'a', logprob: -0.1 }] },
    ];
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'tool_call', id: 'c1', callId: 'c1', name: 'run', arguments: '{}' },
        { type: 'tool_result', callId: 'c1', content: [
          ...protectedParts.map((marker) => ({ type: 'text' as const, text: longOutput, ...marker })),
          { type: 'text', text: longOutput },
        ] },
      ],
    };
    const before = structuredClone(request);
    const stats = compressToolOutputs(request, true);
    const result = request.input[1];
    if (result?.type !== 'tool_result') throw new Error('tool result missing');
    const original = before.input[1];
    if (original?.type !== 'tool_result') throw new Error('original missing');
    expect(stats!.hits).toHaveLength(1);
    expect(result.content.slice(0, protectedParts.length)).toEqual(original.content.slice(0, protectedParts.length));
    expect(result.content[protectedParts.length]).toMatchObject({ type: 'text', text: expect.stringContaining('[token-saver: git-status') });

    const cachedItem: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'tool_call', id: 'c2', callId: 'c2', name: 'run', arguments: '{}' },
        { type: 'tool_result', callId: 'c2', cache: { type: 'ephemeral' }, content: [{ type: 'text', text: longOutput }] },
      ],
    };
    const cachedBefore = structuredClone(cachedItem);
    expect(compressToolOutputs(cachedItem, true)!.hits).toHaveLength(0);
    expect(cachedItem).toEqual(cachedBefore);
  });

  it('RTK never crosses or rewrites a compaction barrier', async () => {
    const longOutput = 'On branch main\nChanges not staged for commit:\n  modified:   a.ts\n'.repeat(40);
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'tool_result', callId: 'pre', content: [{ type: 'text', text: longOutput }] },
        { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque', payload: { keep: true } },
        { type: 'tool_result', callId: 'post', content: [{ type: 'text', text: longOutput }] },
      ],
    };
    const before = structuredClone(request);
    const outcome = await applyCompression(request, { rtk: { enabled: true } });
    expect(outcome.rtk?.hits).toHaveLength(1);
    expect(request.input[0]).toEqual(before.input[0]);
    expect(request.input[1]).toEqual(before.input[1]);
    const post = request.input[2];
    expect(post?.type === 'tool_result' && post.content[0]?.type === 'text' ? post.content[0].text : '').toContain(
      '[token-saver: git-status',
    );
  });

  it('Headroom skips opaque context without calling the sidecar', async () => {
    let calls = 0;
    const server = serve({
      port: 0,
      fetch: () => {
        calls++;
        return Response.json({ messages: [] });
      },
    });
    try {
      const request: CanonicalRequest = {
        model: 'auto', stream: false,
        input: [
          { type: 'extension', protocol: 'openai-responses', wireExact: true, payload: { type: 'compaction' } },
          { type: 'message', role: 'user', content: [{ type: 'text', text: 'latest turn' }] },
        ],
      };
      const before = structuredClone(request);
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      expect(calls).toBe(0);
      expect(outcome.headroom).toBeNull();
      expect(outcome.headroomSkippedReason).toBe('opaque context');
      expect(request).toEqual(before);
    } finally {
      server.stop(true);
    }
  });

  it('Caveman appends without reordering the existing prefix and stays idempotent', () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'message', role: 'system', content: [{ type: 'text', text: 'original-system' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'original-user' }] },
      ],
    };
    expect(injectCaveman(request, 'full')).toBe(true);
    const first = canonicalToAnthropicPayload(request, model);
    const second = canonicalToAnthropicPayload(request, model);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.system[0].text.startsWith('original-system')).toBe(true);
    expect(first.messages[0].content[0].text).toBe('original-user');
    const snapshot = JSON.stringify(request);
    expect(injectCaveman(request, 'full')).toBe(false);
    expect(JSON.stringify(request)).toBe(snapshot);
  });

  it('Headroom leaves the canonical request untouched when no item can be projected', async () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [{ type: 'item_reference', id: 'stored_item' }],
    };
    const before = JSON.stringify(request);
    const outcome = await applyCompression(request, {
      headroom: { enabled: true, url: 'http://127.0.0.1:9', timeoutMs: 10 },
    });
    expect(JSON.stringify(request)).toBe(before);
    expect(outcome.headroom).toBeNull();
    expect(outcome.headroomSkippedReason).toMatch(/projectable/);
  });

  it('Headroom keeps instructions and system/developer items verbatim while compressing the body', async () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      instructions: 'be brief',
      input: [
        { type: 'message', role: 'system', content: [{ type: 'text', text: 'house rules' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'rule A' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'old conversation body' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'old answer body' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'rule B' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'latest question' }] },
      ],
    };
    const server = serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: { role: string; content: string }[] };
        const messages = body.messages.map((message, index) => {
          if (message.role === 'system') return { ...message, content: `rewritten system ${index}` };
          return message.content === 'old conversation body'
            ? { ...message, content: 'compressed conversation body' }
            : message;
        });
        return Response.json({
          messages, tokens_before: 20, tokens_after: 12, tokens_saved: 8, compression_ratio: 0.6,
        });
      },
    });
    try {
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      expect(outcome.headroom?.tokensSaved).toBe(8);
      expect(request.instructions).toBe('be brief');
      expect(request.input).toEqual([
        { type: 'message', role: 'system', content: [{ type: 'text', text: 'house rules' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'rule A' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'compressed conversation body' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'old answer body' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'rule B' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'latest question' }] },
      ]);
      const anthropic = canonicalToAnthropicPayload(request, model);
      expect(anthropic.system[0].text).toBe('be brief\n\nhouse rules\n\nrule A');
    } finally {
      server.stop(true);
    }
  });

  it('Headroom compresses plain text while preserving opaque state, cache, tool and multimodal structure', async () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      instructions: 'verbatim policy',
      input: [
        {
          type: 'message', role: 'system', cache: { type: 'ephemeral' },
          content: [{ type: 'text', text: 'house rules', cache: { type: 'ephemeral' } }],
        },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'first user message' }] },
        { type: 'reasoning', id: 'r1', text: 'thought', signature: 'signed-thought', issuer: 'anthropic' },
        {
          type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'run',
          arguments: '{"command":"git status"}', signature: 'signed-call', issuer: 'google',
        },
        {
          type: 'tool_result', callId: 'call_1', cache: { type: 'ephemeral' }, content: [
            { type: 'text', text: 'cached output', cache: { type: 'ephemeral' } },
            { type: 'image', source: { kind: 'url', url: 'https://example.test/x.png' } },
            { type: 'extension', protocol: 'fixture', payload: { opaque: true } },
          ],
        },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'signed part', signature: 'part-sig' }] },
        { type: 'tool_call', id: 'call_2', callId: 'call_2', name: 'echo', arguments: '{"x":1}' },
        { type: 'tool_result', callId: 'call_2', isError: true, content: [{ type: 'text', text: 'failed output' }] },
        { type: 'item_reference', id: 'stored_item' },
      ],
    };
    const original = structuredClone(request);
    const server = serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: { role: string; content: unknown }[] };
        const messages = body.messages.map((message, index) =>
          message.role === 'user' && index === 1
            ? { role: message.role, content: 'compressed first user message' }
            : { role: message.role, content: message.content });
        return Response.json({
          messages, tokens_before: 30, tokens_after: 20, tokens_saved: 10, compression_ratio: 0.66,
        });
      },
    });
    try {
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      expect(outcome.headroom?.tokensSaved).toBe(10);
      expect(request.instructions).toBe(original.instructions);
      expect(request.input[0]).toEqual(original.input[0]);
      expect(request.input[1]).toEqual({
        type: 'message', role: 'user', content: [{ type: 'text', text: 'compressed first user message' }],
      });
      expect(request.input.slice(2)).toEqual(original.input.slice(2));
    } finally {
      server.stop(true);
    }
  });

  it('Headroom keeps inline media read-only even when the sidecar rewrites it', async () => {
    const data = 'A'.repeat(4000);
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'message', role: 'user', content: [
          { type: 'text', text: 'describe this' },
          { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data } },
        ] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'older text' }] },
      ],
    };
    const original = structuredClone(request);
    let projected: any;
    const server = serve({
      port: 0,
      async fetch(req) {
        projected = await req.json();
        return Response.json({
          messages: [
            { role: 'user', content: 'rewritten multimodal message' },
            { role: 'user', content: 'compressed text' },
          ],
          tokens_before: 20, tokens_after: 10, tokens_saved: 10, compression_ratio: 0.5,
        });
      },
    });
    try {
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      expect(outcome.headroom?.tokensSaved).toBe(10);
      expect(projected.messages[0].content).toEqual([
        { type: 'text', text: 'describe this' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
      ]);
      expect(request.input[0]).toEqual(original.input[0]);
      expect(request.input[1]).toEqual({
        type: 'message', role: 'user', content: [{ type: 'text', text: 'compressed text' }],
      });
    } finally {
      server.stop(true);
    }
  });

  it('Headroom compresses older tool-loop history when one user prompt precedes protected recent turns', async () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'task prompt' }] },
        { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '{"path":"a"}' },
        { type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'old result one' }] },
        { type: 'tool_call', id: 'c2', callId: 'c2', name: 'read', arguments: '{"path":"b"}' },
        { type: 'tool_result', callId: 'c2', content: [{ type: 'text', text: 'recent result two' }] },
        { type: 'tool_call', id: 'c3', callId: 'c3', name: 'read', arguments: '{"path":"c"}' },
        { type: 'tool_result', callId: 'c3', content: [{ type: 'text', text: 'recent result three' }] },
      ],
    };
    let seenMessages: { role: string }[] = [];
    const server = serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: { role: string; content: string }[] };
        seenMessages = body.messages;
        return Response.json({
          messages: body.messages.map((message) =>
            message.role === 'tool' && message.content === 'old result one'
              ? { ...message, content: 'compressed old result' }
              : message),
          tokens_before: 20, tokens_after: 10, tokens_saved: 10, compression_ratio: 0.5,
        });
      },
    });
    try {
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      }, undefined, { protectRecentTail: true });
      expect(outcome.headroom?.tokensSaved).toBe(10);
      expect(seenMessages.length).toBeGreaterThan(0);
      expect(request.input[2]).toEqual({
        type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'compressed old result' }],
      });
      expect(request.input[4]).toEqual({
        type: 'tool_result', callId: 'c2', content: [{ type: 'text', text: 'recent result two' }],
      });
      expect(request.input[6]).toEqual({
        type: 'tool_result', callId: 'c3', content: [{ type: 'text', text: 'recent result three' }],
      });
    } finally {
      server.stop(true);
    }
  });

  it('Headroom ignores sidecar system rewrites while keeping mid-conversation placement', async () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false, instructions: 'policy',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'A' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'second' }] },
        { type: 'message', role: 'developer', content: [{ type: 'text', text: 'B' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'third' }] },
      ],
    };
    const original = structuredClone(request);
    const server = serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        const { messages } = await req.json() as { messages: { role: string; content: string }[] };
        messages[0]!.content = 'rewritten policy';
        messages.find(item => item.role === 'system' && item.content === 'A')!.content = 'rewritten A';
        return Response.json({ messages });
      },
    });
    try {
      const outcome = await applyCompression(request, {
        headroom: { enabled: true, url: 'http://127.0.0.1:' + server.port },
      });
      expect(outcome.headroom).not.toBeNull();
      expect(outcome.headroomSkippedReason).toBeUndefined();
      expect(request).toEqual(original);
    } finally {
      server.stop(true);
    }
  });

  it('Headroom non-200, malformed messages and compression_skipped all fail open', async () => {
    const original = [{ role: 'user' as const, content: 'keep this exact message' }];
    const cases = [
      { status: 503, body: { messages: [] }, reason: 'http 503' },
      { status: 200, body: { messages: [] }, reason: 'malformed response' },
      { status: 200, body: { messages: original, compression_skipped: true }, reason: 'compression skipped' },
    ];
    for (const fixture of cases) {
      const server = serve({ port: 0, fetch: () => Response.json(fixture.body, { status: fixture.status }) });
      try {
        const messages = structuredClone(original);
        const meta = {};
        const result = await compressWithHeadroom(messages, 'm', {
          enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000,
        }, undefined, meta as { failureReason?: string });
        expect(result).toBeNull();
        expect(meta).toEqual({ failureReason: fixture.reason });
        expect(messages).toEqual(original);
      } finally {
        server.stop(true);
      }
    }
  });

  it('lossy tool summaries are explicitly marked and preserve their documented critical lines', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts', '@@ -1,2 +1,2 @@', '-const oldPath = "C:\\\\old";',
      '+const newPath = "C:\\\\new";', ...Array.from({ length: 100 }, () => ' context'),
    ].join('\n');
    expect(compressGitDiff(diff)).toContain('-const oldPath');
    expect(compressGitDiff(diff)).toContain('+const newPath');

    const build = [...Array.from({ length: 30 }, (_, index) => `npm warn deprecated pkg${index}`),
      'npm error code ERESOLVE', 'src/a.ts: error TS2304: Cannot find name.'].join('\n');
    expect(compressBuildLog(build)).toContain('npm error code ERESOLVE');
    expect(compressBuildLog(build)).toContain('error TS2304');

    const grep = 'C:\\src\\a.ts:12:const quoted = "value";\n'.repeat(20);
    expect(compressGrepHits(grep)).toContain('C:\\src\\a.ts (20)');
    expect(compressGeneric('same "quoted" line\nsame "quoted" line')).toContain('(×2)');

    const samples = [
      JSON.stringify({ command: 'printf "a b"', path: 'C:\\work\\a.ts', rows: Array.from({ length: 100 }, (_, i) => ({ i, value: `row-${i}` })) }, null, 2),
      Array.from({ length: 80 }, (_, i) => `printf "value ${i}" && test -f "C:\\work\\file-${i}.txt"`).join('\n'),
      Array.from({ length: 100 }, () => 'duplicate log line').join('\n'),
    ];
    for (const sample of samples) {
      const request = toolRequest(sample);
      compressToolOutputs(request, true);
      const result = request.input[3];
      const text = result?.type === 'tool_result' && result.content[0]?.type === 'text' ? result.content[0].text : '';
      if (text !== sample) expect(text.startsWith('[token-saver:')).toBe(true);
      expect(text.length).toBeLessThanOrEqual(sample.length);
    }
  });
});

describe('capture remains on the two original protocol wires', () => {
  it('client capture predates compression while upstream capture is the actual compressed Chat payload', async () => {
    const longOutput = 'On branch main\nChanges not staged for commit:\n  modified:   a.ts\n'.repeat(40);
    const clientBody = {
      model: 'auto', stream: false,
      messages: [
        { role: 'user', content: 'status' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: longOutput },
      ],
      client_extension: { preserved: true },
      router_options: { force_tier: 'pro' },
    };
    const events: any[] = [];
    const recorder = { recordEvent: async (event: any) => { events.push(structuredClone(event)); } } as any;
    emitClientRequest({
      recorder,
      req: { method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer client-secret' } },
      body: clientBody, sessionId: 'sess_wire', requestId: 'req_wire', model: 'auto',
    });
    const request = chatRequestToIR(clientBody as any);
    await applyCompression(request, { rtk: { enabled: true } });

    let received: any;
    const responseBody = JSON.stringify({
      id: 'chatcmpl_wire', object: 'chat.completion', created: 1, model: 'upstream-m',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    });
    const server = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return new Response(responseBody, { headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      const provider = new OpenAIChatProvider({
        name: 'p', type: 'openai-chat', baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-upstream-secret',
      });
      await provider.createCompletion(request, model, new UpstreamEventContext({
        recorder, sessionId: 'sess_wire', requestId: 'req_wire', model: 'auto',
      }));
      expect(events.map((event) => `${event.direction}/${event.phase}`)).toEqual([
        'client/request', 'upstream/request', 'upstream/response',
      ]);
      const client = events[0];
      const upstream = events[1];
      const clientWire = JSON.parse(client.wire.requestBody);
      const upstreamWire = JSON.parse(upstream.wire.requestBody);
      expect(client.wire.requestBody).toBe(JSON.stringify(clientBody));
      expect(clientWire.client_extension).toEqual({ preserved: true });
      expect(clientWire.messages[2].content).toBe(longOutput);
      expect(clientWire.input).toBeUndefined();
      expect(client.wire.requestHeaders.authorization).toBe('[REDACTED]');
      expect(upstreamWire.messages[2].content).toContain('[token-saver: git-status');
      expect(upstreamWire.messages[2].content).not.toBe(longOutput);
      expect(upstreamWire.client_extension).toBeUndefined();
      expect(upstreamWire.router_options).toBeUndefined();
      expect(upstream.wire.requestHeaders.authorization).toBe('[REDACTED]');
      expect(received).toEqual(upstreamWire);
      expect(events[2].wire.responseBody).toBe(responseBody);
    } finally {
      server.stop(true);
    }
  });
});

