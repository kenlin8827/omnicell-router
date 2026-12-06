import { describe, expect, test } from 'bun:test';
import {
  draftKindOf,
  llamaDraftChoiceUsable,
  matchDrafts,
  strataDraftingUsable,
} from '../../src/local/draft-match.js';

describe('draft match', () => {
  test('a named draft GGUF pairs only with a target that shares its name', () => {
    expect(draftKindOf('Qwen3-8B-eagle3-Q8.gguf')).toBe('draft-eagle3');
    expect(draftKindOf('qwen3.8-flash-next-dflash2.gguf')).toBe('draft-dflash2');
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' },
      others: [
        { filePath: '/drafts/qwen3-8b-eagle3.gguf', filename: 'qwen3-8b-eagle3.gguf', meta: { ok: true, name: 'Qwen3-8B EAGLE3' } },
        { filePath: '/drafts/llama-eagle3.gguf', filename: 'llama-3.1-eagle3.gguf', meta: { ok: true, name: 'Llama 3.1 EAGLE3' } },
      ],
      strata: { dflash2: true, mtp: true },
    });
    expect(match.choices.llamacpp).toContain('draft-eagle3');
    expect(match.choices.llamacpp).toContain('ngram-simple');
    expect(match.choices.llamacpp).not.toContain('draft-mtp');
    expect(match.files['draft-eagle3']).toBe('/drafts/qwen3-8b-eagle3.gguf');
    expect(match.choices.strata).toEqual([]);
  });

  test('MTP metadata and a Strata family with artefacts on disk are usable', () => {
    const match = matchDrafts({
      filename: 'flash.gguf',
      meta: { ok: true, arch: 'qwen4exp', hasNextn: true, name: 'Qwen3.8 Flash Next' },
      others: [],
      strata: { dflash2: true, mtp: false },
    });
    expect(match.choices.llamacpp).toContain('draft-mtp');
    expect(match.choices.strata).toEqual(['dflash2']);
  });

  test('a stored choice is "usable" from the PROFILE, not from what a scan found', () => {
    // `choices` answers "what is on disk" (what the picker offers). The profile
    // may keep a choice the scan cannot see: a draft GGUF outside the models
    // root, or a drafting mode whose layer has not been fetched yet. Conflating
    // the two deleted the operator's choice on the next unrelated download, and
    // the launch silently stopped drafting.
    expect(llamaDraftChoiceUsable('draft-eagle3', 'D:/drafts/eagle.gguf')).toBe(true);
    expect(llamaDraftChoiceUsable('draft-simple', '/shared/small.gguf')).toBe(true);
    // MTP and n-gram need no file at all.
    expect(llamaDraftChoiceUsable('draft-mtp', undefined)).toBe(true);
    expect(llamaDraftChoiceUsable('ngram-cache', undefined)).toBe(true);
    // Provably unusable: a type that needs a file and has none, a type this
    // build does not offer, or nothing stored.
    expect(llamaDraftChoiceUsable('draft-eagle3', '')).toBe(false);
    expect(llamaDraftChoiceUsable('draft-eagle3', undefined)).toBe(false);
    expect(llamaDraftChoiceUsable('draft-dspine', '/x.gguf')).toBe(false);
    expect(llamaDraftChoiceUsable(undefined, undefined)).toBe(true);

    // Strata: the vocabulary is the test; artefact presence is the verdict's job
    // (and a typed `mtp` path is honoured by `findMtp`).
    expect(strataDraftingUsable('mtp')).toBe(true);
    expect(strataDraftingUsable('dflash2')).toBe(true);
    expect(strataDraftingUsable('off')).toBe(true);
    expect(strataDraftingUsable(undefined)).toBe(true);
    expect(strataDraftingUsable('llama')).toBe(false);
  });
});
