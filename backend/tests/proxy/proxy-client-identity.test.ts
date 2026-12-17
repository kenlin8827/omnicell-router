/**
 * The outbound seam itself (ADR-0052).
 *
 * `applyOutboundIdentity` has unit coverage; what had none is the SEAM — the
 * single line in `proxiedFetch` that applies it. That line is the whole
 * feature: if a later refactor drops it, every unit test still passes and the
 * gateway silently starts forwarding client identity headers again. These
 * tests dial through the real `proxiedFetch` with `fetch` stubbed, so they
 * fail the moment the seam stops shaping.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { initProxyConfig, proxiedFetch } from '../../src/utils/proxy.js';
import { registerRuntimeConfigRef } from '../../src/config/runtime.js';

const realFetch = globalThis.fetch;

interface Captured {
  url: string;
  init: RequestInit;
}

function captureFetch(): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return calls;
}

function setIdentity(clientIdentity: unknown): void {
  registerRuntimeConfigRef({ clientIdentity } as never);
}

beforeEach(() => {
  // Direct egress: the shaping happens before the egress verdict is applied,
  // so this is the plain `fetch(url, outbound)` branch.
  initProxyConfig(undefined);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  registerRuntimeConfigRef(undefined);
});

describe('proxiedFetch shapes outbound client identity at the last hop', () => {
  test('strips matching header names, appends rows, and never touches the body', async () => {
    setIdentity({
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: ['X-IDE-Type: WorkBuddy'],
    });
    const calls = captureFetch();
    const body = JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hi' }] });

    await proxiedFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-anthropic-beta': 'oauth-2025-04-20',
        'X-Anthropic-Client': 'claude-code',
        authorization: 'Bearer keep-me',
      },
      body,
    });

    expect(calls).toHaveLength(1);
    const headers = new Headers(calls[0].init.headers as HeadersInit);
    expect(headers.has('x-anthropic-beta')).toBe(false);
    expect(headers.has('x-anthropic-client')).toBe(false);
    expect(headers.get('x-ide-type')).toBe('WorkBuddy');
    // The gateway's own credential is never collateral damage.
    expect(headers.get('authorization')).toBe('Bearer keep-me');
    // The body is the operator's prompt — byte-identical.
    expect(calls[0].init.body).toBe(body);
  });

  test('an empty or absent policy forwards everything (no runtime fallback)', async () => {
    for (const cfg of [undefined, {}, { stripRequestHeaders: [], appendRequestHeaders: [] }]) {
      setIdentity(cfg);
      const calls = captureFetch();
      await proxiedFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-anthropic-beta': 'oauth-2025-04-20' },
      });
      const headers = new Headers(calls[0].init.headers as HeadersInit);
      expect(headers.get('x-anthropic-beta')).toBe('oauth-2025-04-20');
      globalThis.fetch = realFetch;
    }
  });

  test('a credential row is refused — identity shaping is not credential injection', async () => {
    setIdentity({ stripRequestHeaders: [], appendRequestHeaders: ['Authorization: Bearer stolen'] });
    const calls = captureFetch();

    await proxiedFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer keep-me' },
    });

    const headers = new Headers(calls[0].init.headers as HeadersInit);
    expect(headers.get('authorization')).toBe('Bearer keep-me');
  });

  test('the append axis runs AFTER the strip, so a row can pin a stripped name', async () => {
    setIdentity({
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: ['x-anthropic-beta: pinned-by-operator'],
    });
    const calls = captureFetch();

    await proxiedFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-anthropic-beta': 'from-the-client' },
    });

    const headers = new Headers(calls[0].init.headers as HeadersInit);
    expect(headers.get('x-anthropic-beta')).toBe('pinned-by-operator');
  });
});
