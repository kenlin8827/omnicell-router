import { beforeEach, describe, expect, it } from 'vitest';
import type { LocalEngineCatalogFamily, LocalEngineCatalogModel } from '../../lib/api';
import {
  firstCatalogModelRepo,
  groupCatalogByFamily,
  persistCatalogEngines,
  readPersistedCatalogEngines,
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
    expect(firstCatalogModelRepo([{ family: qwen2, models: [model('2.5-7B-Q4_K_M', 'bartowski/Qwen2.5-7B-Instruct-GGUF')] }])).toBe('qwen2');
  });
});
