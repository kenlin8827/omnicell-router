/**
 * Automatic model names (ADR-0044 §7, 2026-12): every record gets a name
 * derived from its file stem, and the boot backfill names the records that
 * predate the rule. The invariants under test: a name always matches
 * `MODEL_NAME_RE`, it is unique case-insensitively, it is derived once and
 * then persists, and (through `migrateModelNames`) no record is left nameless
 * — the console's display name, the registered id tail and the served alias
 * are one token.
 */
import '../helpers/sandbox-home.js';
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  MODEL_NAME_RE,
  deriveModelName,
  migrateModelNames,
  modelsRoot,
  readInstalledModels,
  sanitizeModelNameBase,
  type InstalledModel,
} from '../../src/local/model-store.js';

function recordOf(over: Partial<InstalledModel> & { id: string }): InstalledModel {
  return {
    repo: 'local-import',
    filename: over.id.split('/').pop() ?? over.id,
    filePath: path.join(modelsRoot(), over.filename ?? 'model.gguf'),
    size: 0,
    downloadedAt: 0,
    ...over,
  } as InstalledModel;
}

describe('sanitizeModelNameBase', () => {
  test('a stem that is already a valid token passes through', () => {
    expect(sanitizeModelNameBase('Qwen3-32B-Q4_K_M')).toBe('Qwen3-32B-Q4_K_M');
    expect(sanitizeModelNameBase('3B-model')).toBe('3B-model');
  });

  test('illegal runs collapse to one dash and a punctuation head is trimmed', () => {
    expect(sanitizeModelNameBase('My Model (v2)')).toBe('My-Model-v2-');
    expect(sanitizeModelNameBase('.hidden')).toBe('hidden');
    expect(sanitizeModelNameBase('--foo')).toBe('foo');
  });

  test('a stem with no ASCII alphanumerics falls back to model', () => {
    expect(sanitizeModelNameBase('我的模型')).toBe('model');
    expect(sanitizeModelNameBase('  ()  ')).toBe('model');
  });

  test('the token is capped at 64 chars and always matches MODEL_NAME_RE', () => {
    expect(sanitizeModelNameBase('a'.repeat(100))).toHaveLength(64);
    for (const raw of ['My Model (v2)', '.hidden', '--foo', '我的模型', 'a'.repeat(100), '3B-model']) {
      expect(MODEL_NAME_RE.test(sanitizeModelNameBase(raw))).toBe(true);
    }
  });
});

describe('deriveModelName', () => {
  test('uses the file stem and strips the split-weight suffix', () => {
    const state: Record<string, InstalledModel> = {};
    const split = recordOf({ id: 'repo/llama.gguf', filename: 'Llama-3-8B-Q4_K_M-00001-of-00002.gguf' });
    state[split.id] = split;
    // `-00001-of-00002` is transport detail, not identity.
    expect(deriveModelName(state, split)).toBe('Llama-3-8B-Q4_K_M');
    expect(split.name).toBe('Llama-3-8B-Q4_K_M');
  });

  test.skipIf(!strataPluginAvailable())('a shape-pack anchor drops the extension too', async () => {
    const strata = await loadStrataTestBoot();
    strata?.installStrataForTests();
    const state: Record<string, InstalledModel> = {};
    const pack = recordOf({ id: 'repo/Qwen4-35B-A3B-Compact.strata', filename: 'Qwen4-35B-A3B-Compact.strata' });
    state[pack.id] = pack;
    expect(deriveModelName(state, pack)).toBe('Qwen4-35B-A3B-Compact');
    strata?.uninstallStrataForTests();
  });

  test('a clash appends -2 and the result stays unique case-insensitively', () => {
    const state: Record<string, InstalledModel> = {};
    const first = recordOf({ id: 'repo/a.gguf', filename: 'same-name.gguf' });
    state[first.id] = first;
    expect(deriveModelName(state, first)).toBe('same-name');
    // A different owner publishing the same filename is the COMMON case for
    // GGUF quants, and it must still register.
    const second = recordOf({ id: 'other/a.gguf', filename: 'SAME-NAME.gguf' });
    state[second.id] = second;
    // The clash is detected case-insensitively, while the token keeps the
    // casing of ITS OWN stem (the suffix is appended, the base is not lowercased).
    expect(deriveModelName(state, second)).toBe('SAME-NAME-2');
    const third = recordOf({ id: 'third/a.gguf', filename: 'same-name.gguf' });
    state[third.id] = third;
    expect(deriveModelName(state, third)).toBe('same-name-3');
  });
});

describe('migrateModelNames (boot backfill)', () => {
  const NAMED_ID = 'repo/legacy-b.gguf';

  beforeAll(() => {
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const base = (id: string, filename: string) => ({
      id,
      repo: id.split('/')[0] ?? 'repo',
      filename,
      filePath: path.join(dir, filename),
      size: 0,
      downloadedAt: 1,
    });
    // Written in insertion order: the FIRST record of a clashing stem keeps the
    // base token and the later one takes the suffix.
    const state: Record<string, unknown> = {
      'repo/legacy-a.gguf': base('repo/legacy-a.gguf', 'legacy-a.gguf'),
      'other/legacy-a.gguf': base('other/legacy-a.gguf', 'legacy-a.gguf'),
      [NAMED_ID]: { ...base(NAMED_ID, 'legacy-b.gguf'), name: 'already-named' },
    };
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
  });

  test('every record ends up named; an existing name is never touched', () => {
    const result = migrateModelNames();
    expect(result.error).toBeUndefined();
    expect(result.assigned).toEqual([
      { id: 'repo/legacy-a.gguf', name: 'legacy-a' },
      { id: 'other/legacy-a.gguf', name: 'legacy-a-2' },
    ]);
    const state = readInstalledModels();
    expect(state['repo/legacy-a.gguf']?.name).toBe('legacy-a');
    expect(state['other/legacy-a.gguf']?.name).toBe('legacy-a-2');
    expect(state[NAMED_ID]?.name).toBe('already-named');
  });

  test('a second boot has nothing to do', () => {
    expect(migrateModelNames().assigned).toEqual([]);
  });
});
