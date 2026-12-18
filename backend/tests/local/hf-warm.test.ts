import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  HF_MODEL_WARM_GAP_MS,
  loadHfModelPayload,
  peekHfModelPayload,
  resetHfCache,
  warmHfModelPayloads,
} from '../../src/local/hf.js';
import { resetHfRecommendedForTests } from '../../src/local/hf-recommended.js';
import { warmHotHfRepos } from '../../src/local/hf-warm.js';

const realFetch = globalThis.fetch;
let fetches: string[] = [];

beforeEach(() => {
  resetHfCache();
  resetHfRecommendedForTests();
  fetches = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetches.push(url);
    if (url.includes('/api/models?')) {
      return new Response(JSON.stringify([
        { id: 'acme/Hot-GGUF', likes: 2, downloads: 50, tags: ['gguf', 'text-generation'], pipeline_tag: 'text-generation', trendingScore: 9 },
        { id: 'acme/Warm-GGUF', likes: 1, downloads: 20, tags: ['gguf', 'text-generation'], pipeline_tag: 'text-generation', trendingScore: 4 },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/tree/')) {
      return new Response(JSON.stringify([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('unexpected', { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetHfRecommendedForTests();
});

describe('the marketplace hot-repo warm loop', () => {
  test('refreshes the trending snapshot and fills the repo-keyed payload cache', async () => {
    await warmHotHfRepos();
    expect(fetches.some((url) => url.includes('/api/models?'))).toBe(true);
    expect(peekHfModelPayload('acme/Hot-GGUF')?.stale).toBe(false);
    expect(peekHfModelPayload('acme/Warm-GGUF')?.stale).toBe(false);
    expect((peekHfModelPayload('acme/Hot-GGUF')?.data.files as Array<{ quant?: string }>)[0]?.quant).toBe('Q4_K_M');
  });

  test('paces the warm pass one build at a time with a gap between builds', async () => {
    let activeTrees = 0;
    let peakTrees = 0;
    const starts: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      fetches.push(url);
      if (url.includes('/tree/')) {
        starts.push(Date.now());
        activeTrees += 1;
        peakTrees = Math.max(peakTrees, activeTrees);
        await new Promise((resolve) => setTimeout(resolve, 20));
        activeTrees -= 1;
        return new Response(JSON.stringify([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 404 });
    }) as typeof fetch;

    await warmHfModelPayloads(['acme/One-GGUF', 'acme/Two-GGUF']);

    expect(peakTrees).toBe(1);
    expect(starts.length).toBe(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(HF_MODEL_WARM_GAP_MS);
  });

  test('parks the warm queue while a user-triggered payload read is in flight', async () => {
    let releaseTree!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTree = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      fetches.push(url);
      if (url.includes('/tree/')) {
        await gate;
        return new Response(JSON.stringify([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 404 });
    }) as typeof fetch;

    const foreground = loadHfModelPayload('acme/Fg-GGUF');
    const warm = warmHfModelPayloads(['acme/Bg-GGUF']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches.some((url) => url.includes('Bg-GGUF'))).toBe(false);

    releaseTree();
    await Promise.all([foreground, warm]);
    expect(fetches.some((url) => url.includes('Bg-GGUF'))).toBe(true);
  });
});
