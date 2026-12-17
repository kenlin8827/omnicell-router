/**
 * `selectCatalogFiles` — a catalog download's pinned file set filtered to the
 * operator's ticked attachments. A drafter sidecar and a vision pack are
 * features; the pack, the PLE table and the tokenizer are launch
 * preconditions and are never skippable.
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test } from 'bun:test';
import { OPTIONAL_CATALOG_ROLES, selectCatalogFiles } from '../../src/local/model-store.js';

const FILES = [
  { path: 'Qwen4-Compact.strata', size: 10, sha256: 'a'.repeat(64), role: 'pack' },
  { path: 'Qwen4-MTP.strata', size: 2, sha256: 'b'.repeat(64), role: 'mtp' },
  { path: 'Qwen4-PLE-Q4.gguf', size: 8, sha256: 'c'.repeat(64), role: 'ple' },
  { path: 'Qwen4-Vision.strata', size: 3, sha256: 'd'.repeat(64), role: 'vision' },
  { path: 'tokenizer/tokenizer.json', size: 1, sha256: 'e'.repeat(64), role: 'tokenizer' },
];

describe('selectCatalogFiles', () => {
  test('an absent selection keeps the historical full set', () => {
    expect(selectCatalogFiles(FILES)).toEqual(FILES);
    expect(selectCatalogFiles(FILES, undefined)).toHaveLength(FILES.length);
  });

  test('a selection drops only the optional roles it leaves out', () => {
    const kept = selectCatalogFiles(FILES, ['Qwen4-Vision.strata']);
    expect(kept.map((file) => file.path)).toEqual([
      'Qwen4-Compact.strata',
      'Qwen4-PLE-Q4.gguf',
      'Qwen4-Vision.strata',
      'tokenizer/tokenizer.json',
    ]);
  });

  test('required roles are never skippable, even when absent from the selection', () => {
    const kept = selectCatalogFiles(FILES, []);
    expect(kept.map((file) => file.role)).toEqual(['pack', 'ple', 'tokenizer']);
  });

  test('backslash spellings match the pinned forward-slash paths', () => {
    const kept = selectCatalogFiles(FILES, ['Qwen4-MTP.strata', 'tokenizer\\tokenizer.json']);
    expect(kept.some((file) => file.role === 'mtp')).toBe(true);
    // An unknown path is a no-op, never an error.
    expect(selectCatalogFiles(FILES, ['not-pinned.bin']).some((file) => file.role === 'mtp')).toBe(false);
  });

  test('the optional vocabulary is exactly the drafter sidecar and the vision pack', () => {
    expect([...OPTIONAL_CATALOG_ROLES].sort()).toEqual(['mtp', 'vision']);
  });
});
