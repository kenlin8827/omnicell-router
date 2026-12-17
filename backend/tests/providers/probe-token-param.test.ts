import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { probeProvider } from '../../src/opencode/probe.js';
import { initProxyConfig } from '../../src/utils/proxy.js';

/**
 * The probe must send the token cap the gateway itself would send: o1/o3/o4/
 * gpt-5 models reject `max_tokens`, so a probe that hardcodes it reports a
 * healthy provider as broken. Both sides share `usesMaxCompletionTokensParam`.
 */

let server: ReturnType<typeof Bun.serve> | null = null;
let base = '';
const bodies: Record<string, Record<string, unknown>> = {};

beforeAll(() => {
  initProxyConfig(undefined);
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      bodies[String(body.model)] = body;
      return Response.json({
        id: 'c1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop();
  initProxyConfig(undefined);
});

describe('probe token-cap parameter', () => {
  it('uses max_completion_tokens for o1/o3/o4/gpt-5 and max_tokens for everything else', async () => {
    for (const model of ['o3-mini', 'gpt-5.1', 'openai/gpt-4o', 'deepseek-chat']) {
      const res = await probeProvider({
        baseURL: `${base}/v1`,
        apiKey: 'sk-test',
        model,
        kind: 'openai-chat',
        provider: 'p1',
      });
      expect(res.ok).toBe(true);
    }

    for (const model of ['o3-mini', 'gpt-5.1']) {
      expect(bodies[model]?.max_completion_tokens).toBe(16);
      expect(bodies[model]?.max_tokens).toBeUndefined();
    }
    expect(bodies['openai/gpt-4o']?.max_tokens).toBe(16);
    expect(bodies['openai/gpt-4o']?.max_completion_tokens).toBeUndefined();
    expect(bodies['deepseek-chat']?.max_tokens).toBe(16);
    expect(bodies['deepseek-chat']?.max_completion_tokens).toBeUndefined();
  });
});
