/**
 * The run page renders the backend's candidate list (ADR-0045): built-in
 * heads, engine modes and files are one list, and Auto is the first item the
 * scan marked `auto`. Old records carry only `choices`/`files`; they must
 * still produce a usable picker before the first Detect rewrites them.
 */
import { describe, expect, it } from 'vitest';
import { draftCandidatesFor, drafterPossibleFor, draftFileLabel, pickAutoDraft } from './local-draft';
import type { LocalInstalledModel } from './api';

type Match = NonNullable<LocalInstalledModel['draftMatch']>;

describe('draftCandidatesFor', () => {
  it('returns the backend list untouched when candidates exist', () => {
    const match: Match = {
      at: 1,
      choices: { llamacpp: ['draft-dflash2'] },
      files: { 'draft-dflash2': '/models/dflash.gguf' },
      candidates: {
        llamacpp: [
          { id: 'builtin:draft-mtp', source: 'builtin', kind: 'draft-mtp', needsFile: false, auto: false, available: true },
          { id: 'artifact:/models/dflash.gguf', source: 'artifact', kind: 'draft-dflash2', filePath: '/models/dflash.gguf', filename: 'dflash.gguf', needsFile: true, auto: true, available: true },
        ],
      },
    };
    expect(draftCandidatesFor('llamacpp', match).map((row) => row.id)).toEqual([
      'builtin:draft-mtp',
      'artifact:/models/dflash.gguf',
    ]);
    expect(draftCandidatesFor('other', match)).toEqual([]);
  });

  it('synthesizes the derived view for a record written before candidates', () => {
    const match: Match = {
      at: 1,
      choices: { llamacpp: ['ngram-cache', 'draft-mtp', 'draft-eagle3'] },
      files: { 'draft-eagle3': '/models/eagle3.gguf' },
    };
    const rows = draftCandidatesFor('llamacpp', match);
    // Auto priority puts EAGLE-3 ahead of MTP; n-gram is never auto.
    expect(rows.map((row) => row.kind)).toEqual(['draft-eagle3', 'draft-mtp', 'ngram-cache']);
    expect(rows.find((row) => row.kind === 'draft-eagle3')).toMatchObject({
      source: 'artifact',
      filePath: '/models/eagle3.gguf',
      needsFile: true,
      auto: true,
    });
    expect(rows.find((row) => row.kind === 'draft-mtp')).toMatchObject({
      source: 'builtin',
      needsFile: false,
      auto: true,
    });
    expect(rows.find((row) => row.kind === 'ngram-cache')).toMatchObject({
      source: 'engine',
      needsFile: false,
      auto: false,
    });
  });

  it('marks a legacy file-backed kind without a paired file unavailable, so Auto skips it', () => {
    const match: Match = {
      at: 1,
      choices: { llamacpp: ['draft-eagle3', 'draft-mtp'] },
      files: {},
    };
    const rows = draftCandidatesFor('llamacpp', match);
    expect(rows.find((row) => row.kind === 'draft-eagle3')).toMatchObject({
      needsFile: true,
      available: false,
    });
    expect(rows.find((row) => row.kind === 'draft-eagle3')?.filePath).toBeUndefined();
    expect(rows.find((row) => row.kind === 'draft-mtp')).toMatchObject({
      needsFile: false,
      available: true,
    });
    expect(pickAutoDraft('llamacpp', match)?.kind).toBe('draft-mtp');
  });

  it('returns no rows before a scan produced a match', () => {
    expect(draftCandidatesFor('llamacpp', undefined)).toEqual([]);
  });
});

describe('pickAutoDraft', () => {
  it('skips an unavailable auto row and picks the next usable one', () => {
    const match: Match = {
      at: 1,
      choices: {},
      files: {},
      candidates: {
        llamacpp: [
          { id: 'artifact:/models/missing.gguf', source: 'artifact', kind: 'draft-eagle3', needsFile: true, auto: true, available: false, reasonCode: 'file-missing' },
          { id: 'builtin:draft-mtp', source: 'builtin', kind: 'draft-mtp', needsFile: false, auto: true, available: true },
          { id: 'engine:ngram-simple', source: 'engine', kind: 'ngram-simple', needsFile: false, auto: false, available: true },
        ],
      },
    };
    expect(pickAutoDraft('llamacpp', match)?.kind).toBe('draft-mtp');
  });

  it('returns null when Auto has nothing usable', () => {
    const match: Match = {
      at: 1,
      choices: { llamacpp: ['draft-mtp'] },
      files: {},
      candidates: {
        llamacpp: [
          { id: 'builtin:draft-mtp', source: 'builtin', kind: 'draft-mtp', needsFile: false, auto: true, available: false, reasonCode: 'no-nextn' },
        ],
      },
    };
    expect(pickAutoDraft('llamacpp', match)).toBeNull();
  });
});

describe('drafterPossibleFor', () => {
  const base = {
    acceptsSpec: true,
    effectiveSpec: '',
    scanDriven: true,
    hasCandidate: false,
    storedDraftModel: '',
    extraSpecTypes: [],
    llamaSpec: false,
  };

  it('keeps a stored custom drafter file possible without a scan candidate', () => {
    expect(drafterPossibleFor({ ...base, storedDraftModel: '/models/mtp-sidecar.gguf' })).toBe(true);
  });

  it('keeps llama.cpp extra spec types possible without a primary candidate', () => {
    expect(drafterPossibleFor({ ...base, llamaSpec: true, extraSpecTypes: ['ngram-cache'] })).toBe(true);
  });

  it('keeps a stored llama.cpp spec type even before a scan candidate exists', () => {
    expect(drafterPossibleFor({ ...base, llamaSpec: true, effectiveSpec: 'draft-mtp' })).toBe(true);
  });

  it('does not count a stray llama.cpp draftModel without a spec type', () => {
    expect(drafterPossibleFor({ ...base, llamaSpec: true, storedDraftModel: '/models/mtp-sidecar.gguf' })).toBe(false);
  });

  it('refuses auto with nothing usable, an explicit off, or an engine without spec', () => {
    expect(drafterPossibleFor(base)).toBe(false);
    expect(drafterPossibleFor({ ...base, hasCandidate: true })).toBe(true);
    expect(drafterPossibleFor({ ...base, effectiveSpec: 'off', storedDraftModel: '/models/x.gguf' })).toBe(false);
    expect(drafterPossibleFor({ ...base, acceptsSpec: false, hasCandidate: true })).toBe(false);
  });

  it('keeps the static-option behavior for engines without a scan', () => {
    expect(drafterPossibleFor({ ...base, scanDriven: false })).toBe(true);
    expect(drafterPossibleFor({ ...base, scanDriven: false, effectiveSpec: 'off' })).toBe(false);
  });
});

describe('draftFileLabel', () => {
  it('prints the basename for either path separator', () => {
    expect(draftFileLabel('/models/draft.gguf')).toBe('draft.gguf');
    expect(draftFileLabel('C:\\models\\draft.gguf')).toBe('draft.gguf');
    expect(draftFileLabel('')).toBe('');
  });
});
