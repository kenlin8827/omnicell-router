import { beforeEach, describe, expect, it } from 'vitest';
import type { LocalEngineCatalogFamily, LocalEngineCatalogModel, LocalHfRecommendedItem } from '../../lib/api';
import {
  CURATED,
  catalogRoleGroups,
  cooldownSecondsLeft,
  hfRateLimitScopeKey,
  rateLimitMatches,
  mergeRecommended,
  compareCatalogModelsBySize,
  filterCatalogFamilies,
  fitBucket,
  fitBucketFits,
  firstCatalogModelRepo,
  groupCatalogByFamily,
  groupCatalogByModel,
  persistCatalogEngines,
  readPersistedCatalogEngines,
  rememberRepoFilesIn,
  REPO_FILES_MEMORY_MAX_ENTRIES,
  HF_SEARCH_MEMORY_MAX_ENTRIES,
  isRepoFilesSettled,
  normalizeHfSearchKey,
  rememberHfSearchIn,
  sanitizeRememberedRepoFiles,
  type RepoFilesMemoryEntry,
} from './shared';

const KEY = 'ocr.modelMarket.catalogEngines.v1';

describe('persisted catalog engines', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('round-trips the display list with only id and name kept', () => {
    persistCatalogEngines([
      { id: 'llamacpp', name: 'llama.cpp', stale: true } as { id: string; name: string },
      { id: 'strata', name: 'Strata' },
    ]);
    expect(readPersistedCatalogEngines()).toEqual([
      { id: 'llamacpp', name: 'llama.cpp' },
      { id: 'strata', name: 'Strata' },
    ]);
  });

  it('drops malformed rows and duplicate ids', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([
        { id: 'a', name: 'A' },
        null,
        { id: 'a', name: 'A again' },
        { id: 'b' },
        { name: 'C' },
        { id: 7, name: 'D' },
        { id: 'c', name: 'C' },
      ]),
    );
    expect(readPersistedCatalogEngines()).toEqual([
      { id: 'a', name: 'A' },
      { id: 'c', name: 'C' },
    ]);
  });

  it('answers empty for missing, non-array or corrupt storage', () => {
    expect(readPersistedCatalogEngines()).toEqual([]);
    localStorage.setItem(KEY, '{"id":"a","name":"A"}');
    expect(readPersistedCatalogEngines()).toEqual([]);
    localStorage.setItem(KEY, '{broken');
    expect(readPersistedCatalogEngines()).toEqual([]);
  });

  it('removes the key when the registry reports no catalog engines', () => {
    persistCatalogEngines([{ id: 'a', name: 'A' }]);
    persistCatalogEngines([]);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(readPersistedCatalogEngines()).toEqual([]);
  });
});

describe('groupCatalogByFamily', () => {
  const family = (id: string, title: string): LocalEngineCatalogFamily => ({
    id,
    title,
    by: 'Qwen',
    about: `${title} family`,
    layout: { kind: 'gguf-inplace', arch: id },
    models: [],
  });
  const model = (id: string, repo: string): LocalEngineCatalogModel => ({
    id,
    about: id,
    repo,
    files: [{ path: `${id}.gguf`, size: 1000, sha256: 'a'.repeat(64) }],
    downloadBytes: 1000,
  });

  it('keeps different repos of the same family in ONE card', () => {
    const qwen2 = family('qwen2', 'Qwen2.5');
    const qwen3 = family('qwen3', 'Qwen3');
    const groups = groupCatalogByFamily([
      {
        family: qwen2,
        models: [
          model('2.5-7B-Q4_K_M', 'bartowski/Qwen2.5-7B-Instruct-GGUF'),
          model('2.5-14B-Q4_K_M', 'bartowski/Qwen2.5-14B-Instruct-GGUF'),
          model('2.5-32B-Q4_K_M', 'bartowski/Qwen2.5-32B-Instruct-GGUF'),
        ],
      },
      {
        family: qwen3,
        models: [model('0.6B-Q8_0', 'Qwen/Qwen3-0.6B-GGUF')],
      },
    ]);
    expect(groups.map((g) => g.key)).toEqual(['qwen2', 'qwen3']);
    expect(groups[0].rows).toHaveLength(3);
    expect(groups[0].repos).toEqual([
      'bartowski/Qwen2.5-7B-Instruct-GGUF',
      'bartowski/Qwen2.5-14B-Instruct-GGUF',
      'bartowski/Qwen2.5-32B-Instruct-GGUF',
    ]);
    expect(firstCatalogModelRepo([{ family: qwen2, models: [model('2.5-7B-Q4_K_M', 'bartowski/Qwen2.5-7B-Instruct-GGUF')] }])).toBe('bartowski/Qwen2.5-7B-Instruct-GGUF');
  });

  it('groups catalog rows into one card per model repo, advanced cards first with quant sizes ascending inside each card', () => {
    const sized = (id: string, repo: string, downloadBytes: number): LocalEngineCatalogModel => ({
      ...model(id, repo),
      downloadBytes,
    });
    const qwen4 = family('qwen4', 'Qwen4');
    const qwen3 = family('qwen3', 'Qwen3');
    const groups = groupCatalogByModel([
      {
        family: qwen4,
        models: [
          sized('35B-A3B-UD-Q8_K_XL', 'unsloth/Qwen4-35B-A3B-GGUF', 52050428192),
          sized('35B-A3B-UD-IQ4_XS', 'unsloth/Qwen4-35B-A3B-GGUF', 32036540704),
          sized('35B-A3B-UD-Q4_K_M', 'unsloth/Qwen4-35B-A3B-GGUF', 35184587040),
        ],
      },
      {
        family: qwen3,
        models: [
          sized('8B-Q8_0', 'Qwen/Qwen3-8B-GGUF', 8709518112),
          sized('8B-Q4_K_M', 'Qwen/Qwen3-8B-GGUF', 5027783488),
          sized('0.6B-Q8_0', 'Qwen/Qwen3-0.6B-GGUF', 639446688),
        ],
      },
    ]);
    // Family order leads (Qwen4 before Qwen3), then cards most-advanced-first
    // (8B before 0.6B); each card holds only its repo's quant sizes, ascending.
    expect(groups.map((group) => group.repo)).toEqual([
      'unsloth/Qwen4-35B-A3B-GGUF',
      'Qwen/Qwen3-8B-GGUF',
      'Qwen/Qwen3-0.6B-GGUF',
    ]);
    expect(groups[0].rows.map(({ model: entry }) => entry.id)).toEqual([
      '35B-A3B-UD-IQ4_XS',
      '35B-A3B-UD-Q4_K_M',
      '35B-A3B-UD-Q8_K_XL',
    ]);
    expect(groups[1].rows.map(({ model: entry }) => entry.id)).toEqual(['8B-Q4_K_M', '8B-Q8_0']);
    expect(groups[2].rows.map(({ model: entry }) => entry.id)).toEqual(['0.6B-Q8_0']);
    expect(groups[0].rows.every(({ model: entry }) => entry.repo === 'unsloth/Qwen4-35B-A3B-GGUF')).toBe(true);
    expect(firstCatalogModelRepo([{ family: qwen3, models: [sized('0.6B-Q8_0', 'Qwen/Qwen3-0.6B-GGUF', 639446688)] }])).toBe('Qwen/Qwen3-0.6B-GGUF');
  });

  it('orders cards by family generation before parameter size, and by newest release within equal scale', () => {
    const sized = (id: string, repo: string, downloadBytes: number, createdAt: string): LocalEngineCatalogModel => ({
      ...model(id, repo),
      downloadBytes,
      createdAt,
    });
    const qwen35 = family('qwen35', 'Qwen3.5');
    qwen35.models = [sized('0.8B-Q8_0', 'unsloth/Qwen3.5-0.8B-GGUF', 811843840, '2026-03-01T14:38:35.000Z')];
    const llama = family('llama', 'Llama 3');
    llama.models = [sized('3.1-8B-Q8_0', 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', 8540775840, '2024-07-23T15:36:34.000Z')];
    const rows = filterCatalogFamilies([qwen35, llama], '');
    expect(rows.map(({ models }) => models[0].repo)).toEqual([
      'unsloth/Qwen3.5-0.8B-GGUF',
      'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF',
    ]);

    const qwen3moe = family('qwen3moe', 'Qwen3 MoE');
    qwen3moe.models = [
      sized('30B-A3B-Q4_K_M', 'Qwen/Qwen3-30B-A3B-GGUF', 18556685824, '2025-05-05T08:38:52.000Z'),
      sized('Coder-30B-A3B-Q4_K_M', 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', 18556689568, '2025-07-31T10:27:38.000Z'),
      sized('30B-A3B-2507-Q4_K_M', 'unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF', 18556686752, '2025-07-29T10:05:12.000Z'),
    ];
    const moeRows = filterCatalogFamilies([qwen3moe], '');
    expect(moeRows[0].models.map((entry) => entry.repo)).toEqual([
      'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF',
      'unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF',
      'Qwen/Qwen3-30B-A3B-GGUF',
    ]);
  });

  it('orders filtered rows as advanced cards first with sizes ascending inside every card', () => {
    const qwen3 = family('qwen3', 'Qwen3');
    qwen3.models = [
      { ...model('8B-Q8_0', 'Qwen/Qwen3-8B-GGUF'), downloadBytes: 8709518112 },
      { ...model('8B-Q4_K_M', 'Qwen/Qwen3-8B-GGUF'), downloadBytes: 5027783488 },
      { ...model('14B-Q4_K_M', 'Qwen/Qwen3-14B-GGUF'), downloadBytes: 9001752960 },
    ];
    const rows = filterCatalogFamilies([qwen3], '');
    expect(rows[0].models.map((entry) => entry.id)).toEqual(['14B-Q4_K_M', '8B-Q4_K_M', '8B-Q8_0']);
    expect(rows[0].models.filter((entry) => entry.repo === 'Qwen/Qwen3-8B-GGUF').map((entry) => entry.id)).toEqual([
      '8B-Q4_K_M',
      '8B-Q8_0',
    ]);
    expect([...qwen3.models].sort(compareCatalogModelsBySize).map((entry) => entry.id)).toEqual([
      '8B-Q4_K_M',
      '8B-Q8_0',
      '14B-Q4_K_M',
    ]);
  });
});

describe('catalogRoleGroups', () => {
  const file = (path: string, role?: string) => ({ path, size: 10, sha256: 'a'.repeat(64), ...(role ? { role } : {}) });
  const model = (files: ReturnType<typeof file>[]): LocalEngineCatalogModel => ({
    id: 'qwen4',
    about: 'flagship',
    repo: 'unsloth/Qwen4-35B-A3B-GGUF',
    files,
    downloadBytes: 20,
  });

  it('groups files by role in the declared order and keeps the PLE sidecar separate from the anchor shard', () => {
    const groups = catalogRoleGroups(model([
      file('UD-IQ4_XS/model-00001-of-00002.gguf'),
      file('UD-IQ4_XS/model-00002-of-00002.gguf', 'ple'),
    ]));
    expect(groups.map((group) => [group.role, group.files.map((entry) => entry.path), group.key])).toEqual([
      ['ple', ['UD-IQ4_XS/model-00002-of-00002.gguf'], 'catalogPleBadge'],
    ]);
  });

  it('groups every role a ready pack declares, counting repeated pack files and keeping unknown roles', () => {
    const groups = catalogRoleGroups(model([
      file('pack/index.txt', 'pack'),
      file('pack/dense.bin', 'pack'),
      file('dense.gguf', 'dense'),
      file('ple.gguf', 'ple'),
      file('embd.gguf', 'embd'),
      file('mtp.gguf', 'mtp'),
      file('vision.gguf', 'vision'),
      file('tokenizer.json', 'tokenizer'),
      file('template.jinja', 'template'),
      file('future.bin', 'future-role'),
    ]));
    expect(groups.map((group) => group.role)).toEqual([
      'pack', 'dense', 'ple', 'embd', 'mtp', 'vision', 'tokenizer', 'template', 'future-role',
    ]);
    expect(groups[0].files).toHaveLength(2);
    expect(groups.at(-1)?.key).toBeUndefined();
  });

  it('is empty for a model whose files carry no roles', () => {
    expect(catalogRoleGroups(model([file('model-Q4_K_M.gguf')]))).toEqual([]);
  });
});

describe('mergeRecommended ordering', () => {
  const live = (repo: string, overrides: Partial<LocalHfRecommendedItem> = {}): LocalHfRecommendedItem => ({
    repo,
    name: repo,
    vendor: 'acme',
    cats: ['chat'],
    downloads: 0,
    likes: 0,
    ...overrides,
  });

  it('leads with pinned curated picks in declaration order, then live rows by heat descending', () => {
    const rows = mergeRecommended([
      live('acme/cold', { trendingScore: 1, downloads: 999 }),
      live('acme/warm-a', { trendingScore: 5, downloads: 20 }),
      live('acme/hot', { trendingScore: 10, downloads: 1 }),
      live('acme/warm-b', { trendingScore: 5, downloads: 60 }),
    ]);
    const pinned = CURATED.filter((row) => row.pinned && !row.hidden).map((row) => row.repo);
    expect(rows.slice(0, pinned.length).map((row) => row.repo)).toEqual(pinned);
    expect(rows.slice(pinned.length).map((row) => row.repo)).toEqual([
      'acme/hot',
      'acme/warm-b',
      'acme/warm-a',
      'acme/cold',
    ]);
  });

  it('keeps the snapshot order for rows written before trendingScore existed', () => {
    const rows = mergeRecommended([
      live('acme/first', { downloads: 1 }),
      live('acme/second', { downloads: 999 }),
    ]);
    const pinnedLength = CURATED.filter((row) => row.pinned && !row.hidden).length;
    expect(rows.slice(pinnedLength).map((row) => row.repo)).toEqual(['acme/first', 'acme/second']);
  });

  it('falls back to the curated declaration order when the Hub answer is empty', () => {
    expect(mergeRecommended([]).map((row) => row.repo)).toEqual(
      CURATED.filter((row) => !row.hidden).map((row) => row.repo),
    );
  });
});

describe('rememberRepoFilesIn', () => {
  it('caps the repo tree memory and keeps the most recently touched entries', () => {
    let map: Record<string, string> = {};
    for (let i = 0; i < REPO_FILES_MEMORY_MAX_ENTRIES + 5; i += 1) {
      map = rememberRepoFilesIn(map, `acme/repo-${i}`, `v${i}`);
    }
    expect(Object.keys(map)).toHaveLength(REPO_FILES_MEMORY_MAX_ENTRIES);
    expect(map['acme/repo-0']).toBeUndefined();
    map = rememberRepoFilesIn(map, 'acme/repo-5', 'touched');
    map = rememberRepoFilesIn(map, 'acme/new', 'vnew');
    expect(map['acme/repo-5']).toBe('touched');
    expect(map['acme/repo-6']).toBeUndefined();
  });
});

describe('cooldownSecondsLeft', () => {
  it('rounds up to whole seconds and reaches zero at expiry', () => {
    const now = 1_000_000;
    expect(cooldownSecondsLeft(now + 1, now)).toBe(1);
    expect(cooldownSecondsLeft(now + 1_001, now)).toBe(2);
    expect(cooldownSecondsLeft(now, now)).toBe(0);
    expect(cooldownSecondsLeft(null, now)).toBe(0);
  });
});

describe('rate limit scoping', () => {
  it('binds a cooldown to the egress and mirror that produced it', () => {
    const a = hfRateLimitScopeKey('direct', 'https://huggingface.co');
    const b = hfRateLimitScopeKey('direct', 'https://hf-mirror.com');
    expect(a).not.toBe(b);
    expect(rateLimitMatches(a, 0, a, 1)).toBe(true);
    expect(rateLimitMatches(a, 0, b, 0)).toBe(false);
    expect(rateLimitMatches(a, 0, hfRateLimitScopeKey('proxy', 'https://huggingface.co'), 0)).toBe(false);
  });

  it('keeps an unknown-settings cooldown only until a settings switch commits', () => {
    expect(rateLimitMatches(null, 0, null, 0)).toBe(true);
    expect(rateLimitMatches(null, 0, 'direct|https://huggingface.co', 0)).toBe(true);
    expect(rateLimitMatches(null, 0, 'direct|https://hf-mirror.com', 1)).toBe(false);
  });
});

describe('fitBucket', () => {
  const GB = 1_073_741_824;
  const vram = 8 * GB;
  const ram = 24 * GB;

  it('classifies GPU, split, RAM and too-big placements when VRAM is known', () => {
    expect(fitBucket(4 * GB, vram, ram)).toBe('gpu');
    expect(fitBucket(12 * GB, vram, ram)).toBe('split');
    expect(fitBucket(20 * GB, vram, ram)).toBe('ram');
    expect(fitBucket(30 * GB, vram, ram)).toBe('toobig');
  });

  it('falls back to the RAM budget when the probe reported no VRAM', () => {
    expect(fitBucket(4 * GB, null, ram)).toBe('ram');
    expect(fitBucket(30 * GB, null, ram)).toBe('toobig');
    expect(fitBucket(4 * GB, null, null)).toBeNull();
  });

  it('counts RAM placements as fits only on a RAM-only machine', () => {
    expect(fitBucketFits('ram', null)).toBe(true);
    expect(fitBucketFits('ram', vram)).toBe(false);
    expect(fitBucketFits('gpu', vram)).toBe(true);
    expect(fitBucketFits('split', vram)).toBe(true);
    expect(fitBucketFits('toobig', null)).toBe(false);
    expect(fitBucketFits(null, null)).toBe(true);
  });
});

describe('HF browse memory helpers', () => {
  it('normalizes search query keys by trimming, collapsing spaces and lowercasing', () => {
    expect(normalizeHfSearchKey('  Qwen   3.5  ')).toBe('qwen 3.5');
    expect(normalizeHfSearchKey('')).toBe('');
  });

  it('caps remembered searches with LRU eviction and recency touch', () => {
    let map: Record<string, string> = {};
    for (let i = 0; i < HF_SEARCH_MEMORY_MAX_ENTRIES + 3; i += 1) {
      map = rememberHfSearchIn(map, `query-${i}`, `r${i}`);
    }
    expect(Object.keys(map)).toHaveLength(HF_SEARCH_MEMORY_MAX_ENTRIES);
    expect(map['query-0']).toBeUndefined();
    map = rememberHfSearchIn(map, '  QUERY-3  ', 'touched');
    map = rememberHfSearchIn(map, 'fresh', 'vfresh');
    expect(map['query-3']).toBe('touched');
    expect(map['query-4']).toBeUndefined();
  });

  it('identifies settled repo entries and sanitizes transient loading states', () => {
    const settled: RepoFilesMemoryEntry = { loading: false, files: [] };
    const loading: RepoFilesMemoryEntry = { loading: true, files: [] };
    const errored: RepoFilesMemoryEntry = { loading: false, files: [], error: '502' };
    const emptyLoading: RepoFilesMemoryEntry = { loading: true };

    expect(isRepoFilesSettled(undefined)).toBe(false);
    expect(isRepoFilesSettled(loading)).toBe(false);
    expect(isRepoFilesSettled(errored)).toBe(false);
    expect(isRepoFilesSettled(settled)).toBe(true);

    const sanitized = sanitizeRememberedRepoFiles({
      'acme/ok': settled,
      'acme/loading-with-files': loading,
      'acme/loading-empty': emptyLoading,
    });
    expect(sanitized['acme/ok']).toEqual(settled);
    expect(sanitized['acme/loading-with-files']).toEqual({ loading: false, files: [] });
    expect(sanitized['acme/loading-empty']).toBeUndefined();
  });
});
