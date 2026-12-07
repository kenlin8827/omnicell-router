/**
 * The run page's draft select must not hide the only path to a draft GGUF
 * (ADR-0045). `draftMatch` answers what the scan PAIRED, not what the operator
 * may pick: a needsModel type is always offered, because its file is chosen by
 * hand. Only types that need no file stay scan-limited.
 */
import { describe, expect, it } from 'vitest';
import { draftOptionOffered, offeredDraftValues } from './local-draft';

describe('draftOptionOffered', () => {
  it('always offers a type that needs an operator-supplied draft file', () => {
    expect(draftOptionOffered({ value: 'draft-eagle3', needsModel: true }, new Set(['ngram-simple', 'off']))).toBe(true);
  });

  it('still hides an unmatched type that needs no file', () => {
    expect(draftOptionOffered({ value: 'draft-mtp' }, new Set(['ngram-simple', 'off']))).toBe(false);
  });

  it('offers every type before a scan produced a match', () => {
    expect(draftOptionOffered({ value: 'draft-mtp' }, null)).toBe(true);
  });
});

describe('offeredDraftValues', () => {
  it('collapses n-gram variants to one row and keeps the current pick', () => {
    const offered = offeredDraftValues(
      'llamacpp',
      { at: 1, choices: { llamacpp: ['ngram-cache', 'ngram-mod'] }, files: {} },
      'draft-eagle3',
    );
    expect(offered?.has('ngram-simple')).toBe(true);
    expect(offered?.has('draft-eagle3')).toBe(true);
    expect(offered?.has('off')).toBe(true);
  });
});
