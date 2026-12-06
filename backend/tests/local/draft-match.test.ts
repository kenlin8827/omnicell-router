import { describe, expect, test } from 'bun:test';
import {
  draftKindOf,
  llamaDraftChoiceUsable,
  matchDrafts,
  strataDraftingUsable,
} from '../../src/local/draft-match.js';
import { pickLlamaAutoDraft, resolveLlamaDraft } from '../../src/local/llamacpp.js';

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

  test('same-family drafts of a different size do not pair', () => {
    // Brand tokens alone (`deepseek`, `r1`, `distill`, `qwen`) clear the
    // shared>=2 threshold; without a size gate Auto would launch `-md` with
    // the 32B eagle against a 7B target.
    const match = matchDrafts({
      filename: 'DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen2', name: 'DeepSeek-R1-Distill-Qwen-7B' },
      others: [
        {
          filePath: '/drafts/deepseek-r1-distill-qwen-32b-eagle3.gguf',
          filename: 'deepseek-r1-distill-qwen-32b-eagle3.gguf',
          meta: { ok: true, name: 'DeepSeek-R1-Distill-Qwen-32B EAGLE3' },
        },
        {
          filePath: '/drafts/deepseek-r1-distill-qwen-7b-eagle3.gguf',
          filename: 'deepseek-r1-distill-qwen-7b-eagle3.gguf',
          meta: { ok: true, name: 'DeepSeek-R1-Distill-Qwen-7B EAGLE3' },
        },
      ],
      strata: { dflash2: false, mtp: false },
    });
    expect(match.files['draft-eagle3']).toBe('/drafts/deepseek-r1-distill-qwen-7b-eagle3.gguf');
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
    expect(llamaDraftChoiceUsable('off', undefined)).toBe(true);
  });

  test('llama auto prefers a trained drafter over MTP and never picks n-gram', () => {
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B', hasNextn: true },
      others: [
        { filePath: '/drafts/qwen3-8b-dflash2.gguf', filename: 'qwen3-8b-dflash2.gguf', meta: { ok: true, name: 'Qwen3-8B DFlash2' } },
      ],
      strata: { dflash2: false, mtp: false },
    });
    const picked = pickLlamaAutoDraft(match);
    expect(picked?.specType).toBe('draft-dflash2');
    expect(picked?.draftModel).toBe('/drafts/qwen3-8b-dflash2.gguf');

    // Explicit off wins over a rich match.
    expect(resolveLlamaDraft({ specType: 'off' }, match)).toEqual({});
    // Absent = auto.
    expect(resolveLlamaDraft({}, match)).toEqual({
      specType: 'draft-dflash2',
      draftModel: '/drafts/qwen3-8b-dflash2.gguf',
    });
    // Forced type keeps the stored path.
    expect(resolveLlamaDraft({ specType: 'draft-mtp' }, match)).toEqual({ specType: 'draft-mtp' });

    // No trained file and no MTP → auto drafts nothing (n-gram stays offered, not default).
    const bare = matchDrafts({
      filename: 'tiny.gguf',
      meta: { ok: true, name: 'tiny' },
      others: [],
      strata: { dflash2: false, mtp: false },
    });
    expect(pickLlamaAutoDraft(bare)).toBeNull();
    expect(resolveLlamaDraft({}, bare)).toEqual({});
  });
});
