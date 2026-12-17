/**
 * Model names (ADR-0044 §7, 2026-12): a record ALWAYS carries a name, so
 * `setModelName` validates the token shape, enforces case-insensitive
 * uniqueness across the registry, and persists the value without touching the
 * registry key — an EMPTY value resets to the automatically derived name
 * instead of clearing, because the name is also what the console shows and
 * what a client addresses.
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test, beforeAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  MODEL_NAME_RE,
  modelsRoot,
  readInstalledModels,
  refreshCompanionMatches,
  setModelName,
} from '../../src/local/model-store.js';

const FIRST_ID = 'local-import/first.gguf';
const SECOND_ID = 'local-import/second.gguf';

beforeAll(() => {
  const dir = modelsRoot();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'first.gguf'), '');
  fs.writeFileSync(path.join(dir, 'second.gguf'), '');
  const state: Record<string, unknown> = {};
  for (const [id, file] of [
    [FIRST_ID, 'first.gguf'],
    [SECOND_ID, 'second.gguf'],
  ] as const) {
    state[id] = {
      id,
      repo: 'local-import',
      filename: file,
      filePath: path.join(dir, file),
      size: 0,
      downloadedAt: Date.now(),
    };
  }
  fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
});

describe('MODEL_NAME_RE', () => {
  test('accepts URL- and config-safe tokens', () => {
    for (const ok of ['qwen3', 'My_Model', 'a.b-c', '0', 'x'.repeat(64)]) {
      expect(MODEL_NAME_RE.test(ok)).toBe(true);
    }
  });

  test('rejects slashes, whitespace, punctuation and overlong names', () => {
    for (const bad of ['', 'a/b', 'a b', '-lead', '.dot', '_under', 'naïve', '名字', 'x'.repeat(65)]) {
      expect(MODEL_NAME_RE.test(bad)).toBe(false);
    }
  });
});

describe('setModelName', () => {
  test('sets a valid name and persists it', () => {
    const result = setModelName(FIRST_ID, 'tiny');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.name).toBe('tiny');
    expect(readInstalledModels()[FIRST_ID]?.name).toBe('tiny');
  });

  test('the registry key never moves with a rename', () => {
    const result = setModelName(FIRST_ID, 'tiny-2');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.previousName).toBe('tiny');
    const state = readInstalledModels();
    expect(state[FIRST_ID]?.name).toBe('tiny-2');
    expect(state['tiny-2']).toBeUndefined();
  });

  test('surrounding whitespace is trimmed before validation', () => {
    const result = setModelName(FIRST_ID, '  padded  ');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.name).toBe('padded');
  });

  test('an invalid token is refused without touching the record', () => {
    const result = setModelName(FIRST_ID, 'bad name');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid-name');
    expect(readInstalledModels()[FIRST_ID]?.name).toBe('padded');
  });

  test('name uniqueness is case-insensitive across records', () => {
    const result = setModelName(SECOND_ID, 'PADDED');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('name-taken');
    expect(readInstalledModels()[SECOND_ID]?.name).toBeUndefined();
  });

  test('re-setting the identical name is a no-op success', () => {
    const result = setModelName(FIRST_ID, 'padded');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.name).toBe('padded');
  });

  test('an empty value resets to the automatically derived name', () => {
    const result = setModelName(FIRST_ID, '');
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Derived from the file stem (`first.gguf` → `first`), never a name-less
      // record: the display name and the registered id can never drift apart.
      expect(result.model.name).toBe('first');
      expect(result.previousName).toBe('padded');
    }
    expect(readInstalledModels()[FIRST_ID]?.name).toBe('first');
  });

  test('resetting an already-derived name is a no-op success', () => {
    const result = setModelName(FIRST_ID, null);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.name).toBe('first');
  });

  test('a missing model is reported, never created', () => {
    const result = setModelName('local-import/ghost.gguf', 'ghost');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('model-missing');
  });
});

describe('a re-scan keeps the draft choice the operator made', () => {
  // `refreshCompanionMatches` runs on every download/import and on Detect. It used
  // to prune any `specType` that was not in the on-disk match list — which is
  // NOT the same set the picker offers. A draft GGUF kept outside the models
  // root (a shared drafts folder, a hand-typed path) therefore lost its choice
  // on the next unrelated download, and the launch silently stopped drafting.
  const CHOICE_ID = 'local-import/choice.gguf';

  beforeAll(() => {
    const dir = modelsRoot();
    fs.writeFileSync(path.join(dir, 'choice.gguf'), '');
    const state = readInstalledModels();
    state[CHOICE_ID] = {
      id: CHOICE_ID,
      repo: 'local-import',
      filename: 'choice.gguf',
      filePath: path.join(dir, 'choice.gguf'),
      size: 0,
      downloadedAt: Date.now(),
      profiles: { llamacpp: { specType: 'draft-eagle3', draftModel: 'D:/drafts/eagle.gguf' } },
      draftMatch: { at: 1, choices: { llamacpp: [] }, files: {} },
    } as never;
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
  });

  test('the outside-the-tree drafter survives', () => {
    const rows = refreshCompanionMatches();
    const row = rows.find((r) => r.id === CHOICE_ID);
    const llama = row?.profiles?.llamacpp as { specType?: string; draftModel?: string } | undefined;
    expect(llama?.specType).toBe('draft-eagle3');
    expect(llama?.draftModel).toBe('D:/drafts/eagle.gguf');
    // And it is on DISK, not just in the returned snapshot.
    const stored = readInstalledModels()[CHOICE_ID]?.profiles?.llamacpp as { specType?: string } | undefined;
    expect(stored?.specType).toBe('draft-eagle3');
  });

  test('a type that needs a file and has none is still dropped', () => {
    const state = readInstalledModels();
    (state[CHOICE_ID].profiles as Record<string, unknown>).llamacpp = { specType: 'draft-dflash2' };
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    const row = refreshCompanionMatches().find((r) => r.id === CHOICE_ID);
    expect((row?.profiles?.llamacpp as { specType?: string } | undefined)?.specType).toBeUndefined();
  });
});
