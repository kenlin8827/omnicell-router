import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { registerLocalModelRoutes } from '../../src/routes/local-models.js';
import {
  fetchHfModelFiles,
  loadHfModelPayload,
  resetHfCache,
  searchHfModels,
} from '../../src/local/hf.js';

const realFetch = globalThis.fetch;

beforeEach(() => {
  resetHfCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.HF_ENDPOINT;
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('the shared Hub metadata rate gate', () => {
  test('a long 429 cooldown stops interactive and background reads from reaching upstream', async () => {
    let calls = 0;
    let phase: 'cooldown' | 'recovered' = 'cooldown';
    globalThis.fetch = (async () => {
      calls += 1;
      if (phase === 'cooldown') {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
      }
      return json([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]);
    }) as typeof fetch;

    const first = await searchHfModels('qwen').catch((err: unknown) => err);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/rate limited/);
    expect((first as { code?: string }).code).toBe('rate_limited');
    expect((first as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThan(100_000);
    expect(calls).toBe(1);

    phase = 'recovered';
    const second = await searchHfModels('other').catch((err: unknown) => err);
    expect((second as Error).message).toMatch(/rate limited/);
    expect((second as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThan(0);
    const tree = await fetchHfModelFiles('acme/Model-GGUF').catch((err: unknown) => err);
    expect((tree as Error).message).toMatch(/rate limited/);
    const background = await loadHfModelPayload('acme/Model-GGUF', { background: true }).catch((err: unknown) => err);
    expect((background as Error).message).toMatch(/rate limited/);
    expect(calls).toBe(1);
  });

  test('the search and repo-files endpoints fail fast with structured cooldown fields', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
    }) as typeof fetch;

    const app = Fastify();
    registerLocalModelRoutes(app);
    await app.ready();
    try {
      const search = await app.inject({ method: 'GET', url: '/api/admin/local-models/hf/search?q=qwen' });
      expect(search.statusCode).toBe(200);
      const searchBody = JSON.parse(search.body);
      expect(searchBody.message).toMatch(/rate limited/);
      expect(searchBody.code).toBe('rate_limited');
      expect(searchBody.retryAfterMs).toBeGreaterThan(100_000);
      expect(calls).toBe(1);

      const model = await app.inject({
        method: 'GET',
        url: '/api/admin/local-models/hf/model?id=acme/Model-GGUF',
      });
      expect(model.statusCode).toBe(429);
      const modelBody = JSON.parse(model.body);
      expect(modelBody.message).toMatch(/rate limited/);
      expect(modelBody.code).toBe('rate_limited');
      expect(modelBody.retryAfterMs).toBeGreaterThan(100_000);
      expect(calls).toBe(1);
    } finally {
      await app.close();
    }
  });

  test('a cooldown on one mirror does not block reads to another mirror', async () => {
    let calledHost = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calledHost = new URL(url).host;
      if (calledHost === 'mirror-a.test') {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
      }
      return json([{ id: 'acme/Result-GGUF', likes: 1, downloads: 1, tags: [] }]);
    }) as typeof fetch;

    process.env.HF_ENDPOINT = 'https://mirror-a.test';
    const blocked = await searchHfModels('qwen').catch((err: unknown) => err);
    expect((blocked as { code?: string }).code).toBe('rate_limited');
    expect(calledHost).toBe('mirror-a.test');

    process.env.HF_ENDPOINT = 'https://mirror-b.test';
    const onB = await searchHfModels('qwen');
    expect(onB.map((model) => model.id)).toEqual(['acme/Result-GGUF']);
    expect(calledHost).toBe('mirror-b.test');

    process.env.HF_ENDPOINT = 'https://mirror-a.test';
    const backOnA = await searchHfModels('other').catch((err: unknown) => err);
    expect((backOnA as { code?: string }).code).toBe('rate_limited');
    expect(calledHost).toBe('mirror-b.test');
  });

  test('a late 429 from the old mirror is charged to the old mirror after a switch', async () => {
    let releaseA: (() => void) | null = null;
    const seenHosts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      const host = new URL(url).host;
      seenHosts.push(host);
      if (host === 'mirror-a.test') {
        await new Promise<void>((resolve) => { releaseA = resolve; });
        return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
      }
      return json([{ id: 'acme/Result-GGUF', likes: 1, downloads: 1, tags: [] }]);
    }) as typeof fetch;

    process.env.HF_ENDPOINT = 'https://mirror-a.test';
    const inFlightA = searchHfModels('slow');
    for (let i = 0; i < 200 && releaseA === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(releaseA).not.toBeNull();
    process.env.HF_ENDPOINT = 'https://mirror-b.test';
    releaseA!();
    const failedA = await inFlightA.catch((err: unknown) => err);
    expect((failedA as { code?: string }).code).toBe('rate_limited');

    const onB = await searchHfModels('fast');
    expect(onB).toHaveLength(1);
    expect(seenHosts).toEqual(['mirror-a.test', 'mirror-b.test']);

    process.env.HF_ENDPOINT = 'https://mirror-a.test';
    const backOnA = await searchHfModels('again').catch((err: unknown) => err);
    expect((backOnA as { code?: string }).code).toBe('rate_limited');
  });

  test('a short remaining cooldown is waited out inside the interactive request', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls <= 3) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '0.15' } });
      }
      return json([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]);
    }) as typeof fetch;

    await expect(fetchHfModelFiles('acme/Short-GGUF')).rejects.toThrow(/rate limited/);
    expect(calls).toBe(3);
    const started = Date.now();
    const files = await fetchHfModelFiles('acme/Short-GGUF');
    expect(files.map((file) => file.path)).toEqual(['Model-Q4_K_M.gguf']);
    expect(calls).toBe(4);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  test('an interactive read jumps ahead of queued background reads', async () => {
    const order: string[] = [];
    const releases: Array<() => void> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/tree/')) {
        const repo = /\/models\/(.+?)\/tree\//.exec(url)?.[1] ?? 'unknown';
        order.push(repo);
        if (repo === 'acme/Bg1-GGUF' || repo === 'acme/Bg2-GGUF') {
          await new Promise<void>((resolve) => { releases.push(resolve); });
        }
        return json([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]);
      }
      order.push('search');
      return json([{ id: 'acme/Result-GGUF', likes: 1, downloads: 1, tags: [] }]);
    }) as typeof fetch;

    const bg1 = loadHfModelPayload('acme/Bg1-GGUF', { background: true });
    const bg2 = loadHfModelPayload('acme/Bg2-GGUF', { background: true });
    let bg3: Promise<Record<string, unknown>> | null = null;
    try {
      for (let i = 0; i < 200 && order.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(order.slice(0, 2).sort()).toEqual(['acme/Bg1-GGUF', 'acme/Bg2-GGUF']);

      bg3 = loadHfModelPayload('acme/Bg3-GGUF', { background: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(order).not.toContain('acme/Bg3-GGUF');

      const search = searchHfModels('interactive');
      await new Promise((resolve) => setTimeout(resolve, 20));
      releases.shift()?.();
      await search;
      while (releases.length > 0) releases.shift()?.();
      await Promise.all([bg1, bg2, bg3]);
      expect(order.indexOf('search')).toBeLessThan(order.indexOf('acme/Bg3-GGUF'));
    } finally {
      while (releases.length > 0) releases.shift()?.();
      await Promise.allSettled([bg1, bg2, bg3].filter(Boolean));
    }
  });

  test('aborting a queued caller removes it before it reaches upstream', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      const query = new URL(url).searchParams.get('search') ?? '';
      started.push(query);
      if (query === 'one' || query === 'two') {
        await new Promise<void>((resolve) => { releases.push(resolve); });
      }
      return json([{ id: 'acme/Result-GGUF', likes: 1, downloads: 1, tags: [] }]);
    }) as typeof fetch;

    const first = searchHfModels('one');
    const second = searchHfModels('two');
    try {
      for (let i = 0; i < 200 && started.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const controller = new AbortController();
      const queued = searchHfModels('cancelled', 24, undefined, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort(new Error('operator cancelled'));
      await expect(queued).rejects.toThrow(/operator cancelled/);

      while (releases.length > 0) releases.shift()?.();
      await Promise.all([first, second]);
      expect(started).not.toContain('cancelled');
    } finally {
      while (releases.length > 0) releases.shift()?.();
      await Promise.allSettled([first, second]);
    }
  });

  test('concurrent search and tree reads share bounded upstream concurrency and pacing', async () => {
    let active = 0;
    let peak = 0;
    const starts: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      starts.push(Date.now());
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
      const url = String(input instanceof Request ? input.url : input);
      const body = url.includes('/tree/')
        ? [{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]
        : [{ id: 'acme/Model-GGUF', likes: 1, downloads: 1, tags: [] }];
      return json(body);
    }) as typeof fetch;

    await Promise.all([
      searchHfModels('one'),
      searchHfModels('two'),
      searchHfModels('three'),
      fetchHfModelFiles('acme/One-GGUF'),
      fetchHfModelFiles('acme/Two-GGUF'),
      fetchHfModelFiles('acme/Three-GGUF'),
    ]);

    expect(peak).toBeLessThanOrEqual(2);
    starts.sort((a, b) => a - b);
    expect(starts.length).toBe(6);
    for (let i = 1; i < starts.length; i += 1) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(80);
    }
  });

  test('a 429 without Retry-After fails fast on the default cooldown and blocks follow-up reads', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('slow down', { status: 429 });
    }) as typeof fetch;

    const first = await searchHfModels('qwen').catch((err: unknown) => err);
    expect(first).toBeInstanceOf(Error);
    expect((first as { code?: string }).code).toBe('rate_limited');
    expect((first as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThan(20_000);
    expect(calls).toBe(1);

    const followUp = await fetchHfModelFiles('acme/Model-GGUF').catch((err: unknown) => err);
    expect((followUp as { code?: string }).code).toBe('rate_limited');
    expect(calls).toBe(1);
  });
});
