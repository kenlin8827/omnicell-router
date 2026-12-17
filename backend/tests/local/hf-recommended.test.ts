import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  evolveRecommended,
  HF_RECOMMENDED_TTL_MS,
  readHfRecommended,
  recommendedFamilyKey,
  recommendedFromSummaries,
  resetHfRecommendedForTests,
  resetHfRecommendedMemoryForTests,
  type HfRecommendedItem,
  type HfRecommendedSnapshot,
} from '../../src/local/hf-recommended.js';
import type { HfModelSummary } from '../../src/local/hf.js';

const summary = (id: string, overrides: Partial<HfModelSummary> = {}): HfModelSummary => ({
  id,
  likes: 0,
  downloads: 0,
  tags: ['gguf', 'text-generation'],
  pipelineTag: 'text-generation',
  ...overrides,
});

const item = (repo: string, overrides: Partial<HfRecommendedItem> = {}): HfRecommendedItem => ({
  repo,
  name: repo.split('/').pop() ?? repo,
  vendor: repo.split('/')[0] ?? '',
  cats: ['chat'],
  downloads: 0,
  likes: 0,
  ...overrides,
});

afterEach(() => {
  resetHfRecommendedForTests();
});

describe('recommended family identity', () => {
  test('quant/format decoration does not create a second card', () => {
    expect(recommendedFamilyKey('unsloth/Qwen3-8B-GGUF')).toBe('qwen3-8b');
    expect(recommendedFamilyKey('unsloth/Qwen3-8B-UD-GGUF')).toBe('qwen3-8b');
    expect(recommendedFamilyKey('bartowski/Qwen3-8B-IQ4_XS-GGUF')).toBe('qwen3-8b');
    expect(recommendedFamilyKey('ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF')).toBe('qwen4-35b-a3b');
    expect(recommendedFamilyKey('unsloth/Qwen4-35B-A3B-GGUF')).toBe('qwen4-35b-a3b');
  });
});

describe('recommended candidate mapping', () => {
  test('one card per family, publisher chosen by downloads, in trending slots', () => {
    const rows = [
      summary('unsloth/Qwen3-8B-GGUF', { downloads: 100 }),
      summary('bartowski/Qwen3-8B-GGUF', { downloads: 200 }),
      summary('google/gemma-3-4b-it-GGUF', { downloads: 50, pipelineTag: 'image-text-to-text', tags: ['gguf'] }),
      summary('Qwen/Qwen3-Coder-30B-A3B-Instruct-GGUF', { downloads: 40, tags: ['gguf', 'code'] }),
      summary('audio.cpp-gguf', { pipelineTag: 'text-to-speech', tags: ['gguf'] }),
    ];
    const items = recommendedFromSummaries(rows);
    expect(items.map((entry) => entry.repo)).toEqual([
      'bartowski/Qwen3-8B-GGUF',
      'google/gemma-3-4b-it-GGUF',
      'Qwen/Qwen3-Coder-30B-A3B-Instruct-GGUF',
    ]);
    expect(items[1].cats).toContain('vision');
    expect(items[2].cats).toContain('code');
  });

  test('gated is carried through and an empty answer stays empty', () => {
    expect(recommendedFromSummaries([summary('unsloth/gpt-oss-20b-GGUF', { gated: true })])[0].gated).toBe(true);
    expect(recommendedFromSummaries([])).toEqual([]);
  });

  test('ranks by trendingScore first, then downloads, independent of input order', () => {
    const items = recommendedFromSummaries([
      summary('acme/cold', { trendingScore: 1, downloads: 999 }),
      summary('acme/warm-a', { trendingScore: 5, downloads: 20 }),
      summary('acme/hot', { trendingScore: 10, downloads: 1 }),
      summary('acme/warm-b', { trendingScore: 5, downloads: 60 }),
    ]);
    expect(items.map((entry) => entry.repo)).toEqual([
      'acme/hot',
      'acme/warm-b',
      'acme/warm-a',
      'acme/cold',
    ]);
    expect(items[0].trendingScore).toBe(10);
  });
});

describe('recommended hysteresis', () => {
  test('a new repo joins on its second read; a missing repo leaves on its second', () => {
    const first = evolveRecommended(null, [item('owner/a'), item('owner/b')], 1_000);
    expect(first.items.map((entry) => entry.repo)).toEqual(['owner/a', 'owner/b']);

    const second = evolveRecommended(first, [item('owner/a'), item('owner/c')], 2_000);
    expect(second.items.map((entry) => entry.repo)).toEqual(['owner/a', 'owner/b']);
    expect(second.misses).toEqual({ 'owner/b': 1 });

    const third = evolveRecommended(second, [item('owner/a'), item('owner/c')], 3_000);
    expect(third.items.map((entry) => entry.repo)).toEqual(['owner/a', 'owner/c']);
    expect(third.misses).toEqual({});
  });

  test('bootstraps from a persisted snapshot with no items', () => {
    const empty: HfRecommendedSnapshot = {
      version: 1,
      fetchedAt: 0,
      items: [],
      seen: [],
      misses: {},
    };
    const next = evolveRecommended(empty, [item('owner/a')], 1_000);
    expect(next.items.map((entry) => entry.repo)).toEqual(['owner/a']);
  });
});

describe('recommended SWR', () => {
  test('first read waits, then a fresh disk snapshot paints without an upstream call', async () => {
    let calls = 0;
    const first = await readHfRecommended({
      wait: true,
      ttlMs: HF_RECOMMENDED_TTL_MS,
      fetchCandidates: async () => {
        calls += 1;
        return [summary('unsloth/Qwen3-8B-GGUF', { downloads: 10 })];
      },
    });
    expect(calls).toBe(1);
    expect(first.items.map((entry) => entry.repo)).toEqual(['unsloth/Qwen3-8B-GGUF']);
    expect(first.meta.source).toBe('live');
    expect(first.meta.stale).toBe(false);

    resetHfRecommendedMemoryForTests();
    const disk = await readHfRecommended({
      ttlMs: HF_RECOMMENDED_TTL_MS,
      fetchCandidates: async () => {
        calls += 1;
        throw new Error('fresh disk snapshot must not reach the Hub');
      },
    });
    expect(calls).toBe(1);
    expect(disk.items.map((entry) => entry.repo)).toEqual(['unsloth/Qwen3-8B-GGUF']);
    expect(disk.meta.source).toBe('disk');
    expect(disk.meta.stale).toBe(false);
  });

  test('a failed refresh keeps the snapshot and arms a backoff; force bypasses it', async () => {
    let calls = 0;
    await readHfRecommended({
      wait: true,
      ttlMs: HF_RECOMMENDED_TTL_MS,
      fetchCandidates: async () => {
        calls += 1;
        return [summary('unsloth/Qwen3-8B-GGUF')];
      },
    });
    resetHfRecommendedMemoryForTests();

    const failed = await readHfRecommended({
      wait: true,
      refresh: true,
      ttlMs: 1,
      fetchCandidates: async () => {
        calls += 1;
        throw new Error('hub down');
      },
    });
    expect(calls).toBe(2);
    expect(failed.items.map((entry) => entry.repo)).toEqual(['unsloth/Qwen3-8B-GGUF']);
    expect(failed.meta.source).toBe('disk');
    expect(failed.meta.stale).toBe(true);
    expect(failed.meta.lastError).toBe('hub down');

    const blocked = await readHfRecommended({
      wait: true,
      refresh: true,
      ttlMs: 1,
      fetchCandidates: async () => {
        calls += 1;
        return [summary('unsloth/Qwen3-8B-GGUF')];
      },
    });
    expect(calls).toBe(2);
    expect(blocked.items.map((entry) => entry.repo)).toEqual(['unsloth/Qwen3-8B-GGUF']);

    const forced = await readHfRecommended({
      wait: true,
      refresh: true,
      force: true,
      ttlMs: 1,
      fetchCandidates: async () => {
        calls += 1;
        return [summary('unsloth/Qwen3-8B-GGUF')];
      },
    });
    expect(calls).toBe(3);
    expect(forced.meta.source).toBe('live');
    expect(forced.meta.lastError).toBeUndefined();
  });
});
