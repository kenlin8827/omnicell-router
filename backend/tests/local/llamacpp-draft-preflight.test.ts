/**
 * The draft preflight: what llama.cpp's profile RESOLVES, what it PREFLIGHTS,
 * and what the planner is told to charge. `auto` is not a stored path, so a
 * check that only reads the profile record would miss the file the launch
 * actually loads — these tests pin the resolved view (ADR-0045).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLAMACPP_RUNTIME, llamaDraftProblems } from '../../src/local/llamacpp.js';
import { buildGguf } from '../helpers/gguf-builder.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-draft-preflight-'));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function gguf(name: string, opts: { vocab?: number; layers?: number } = {}): string {
  const file = path.join(root, name);
  const kvs = [
    { key: 'general.architecture', type: 'string' as const, value: 'qwen3' },
    { key: 'qwen3.block_count', type: 'uint32' as const, value: opts.layers ?? 32 },
  ];
  if (opts.vocab != null) {
    // The writer order llama.cpp uses: the model id BEFORE the token array.
    kvs.push({ key: 'tokenizer.ggml.model', type: 'string' as const, value: 'gpt2' });
    kvs.push({
      key: 'tokenizer.ggml.tokens',
      type: 'array-string' as const,
      value: Array.from({ length: opts.vocab }, (_, i) => `t${i}`),
    });
  }
  fs.writeFileSync(file, buildGguf(kvs));
  return file;
}

const profile = LLAMACPP_RUNTIME.profile;
if (!profile) throw new Error('llama.cpp must declare a profile');

const MATCH = (draftPath: string) => ({
  choices: { llamacpp: ['draft-eagle3'], strata: [] },
  files: { 'draft-eagle3': draftPath },
});

describe('llama.cpp draft preflight', () => {
  test('auto names the paired file for the preflight, not just a stored path', () => {
    const target = gguf('t-auto.gguf');
    const draft = gguf('t-auto-eagle3.gguf');
    // An empty profile record and no stored path: only the pairing knows.
    expect(profile.paths({}, target, { modelPath: target, draftMatch: MATCH(draft) })).toEqual([draft]);
    // Without the pairing the answer is "nothing to check" — never a guess.
    expect(profile.paths({}, target)).toEqual([]);
  });

  test('a forced type still names its stored file; a fileless type names none', () => {
    const target = gguf('t-forced.gguf');
    expect(profile.paths({ specType: 'draft-eagle3', draftModel: '/drafts/x.gguf' }, target))
      .toEqual(['/drafts/x.gguf']);
    // MTP reads heads inside the target and n-gram reads nothing at all.
    expect(profile.paths({ specType: 'draft-mtp' }, target)).toEqual([]);
    expect(profile.paths({ specType: 'ngram-simple' }, target)).toEqual([]);
  });

  test('the attachment carries the file, its size and its header', () => {
    const target = gguf('t-att.gguf', { vocab: 8 });
    const draft = gguf('t-att-eagle3.gguf', { vocab: 8, layers: 1 });
    const attachment = profile.attachment?.({}, target, { modelPath: target, draftMatch: MATCH(draft) });
    expect(attachment?.role).toBe('draft');
    expect(attachment?.path).toBe(draft);
    expect(attachment?.sizeBytes).toBe(fs.statSync(draft).size);
    expect(attachment?.meta?.layers).toBe(1);
    expect(attachment?.problem).toBeUndefined();
    // No draft type selected at all → nothing for the planner to charge.
    expect(profile.attachment?.({ specType: 'off' }, target, { modelPath: target, draftMatch: MATCH(draft) })).toBeNull();
  });

  test('a vocabulary that does not match is named before the launch', () => {
    const target = gguf('t-vocab.gguf', { vocab: 16 });
    const draft = gguf('t-vocab-eagle3.gguf', { vocab: 12, layers: 1 });
    const attachment = profile.attachment?.({}, target, { modelPath: target, draftMatch: MATCH(draft) });
    expect(attachment?.problem).toContain('vocabulary does not match');
    expect(attachment?.problem).toContain('12');
    expect(attachment?.problem).toContain('16');
    // The same rule is the spawn-time refusal, so preview and launch agree.
    const problems = llamaDraftProblems({ specType: 'draft-eagle3', draftModel: draft }, target);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('vocabulary does not match');
  });

  test('an unknown vocabulary is not a mismatch', () => {
    // The draft declares no tokenizer; the gateway cannot judge it.
    const target = gguf('t-unknown.gguf', { vocab: 16 });
    const draft = gguf('t-unknown-eagle3.gguf', { layers: 1 });
    const attachment = profile.attachment?.({}, target, { modelPath: target, draftMatch: MATCH(draft) });
    expect(attachment?.problem).toBeUndefined();
    expect(llamaDraftProblems({ specType: 'draft-eagle3', draftModel: draft }, target)).toEqual([]);
  });

  test('a paired file that vanished is named by the preflight', () => {
    const target = gguf('t-gone.gguf', { vocab: 8 });
    const gone = path.join(root, 'gone-eagle3.gguf');
    const attachment = profile.attachment?.({}, target, { modelPath: target, draftMatch: MATCH(gone) });
    expect(attachment?.sizeBytes).toBe(0);
    expect(attachment?.problem).toContain('not on disk');
    // `paths()` returns it, so the runner's existence preflight refuses it with
    // `profile-path-missing` before any spawn.
    expect(profile.paths({}, target, { modelPath: target, draftMatch: MATCH(gone) })).toEqual([gone]);
  });

  test('a fileless draft type reports no problem and no attachment', () => {
    const target = gguf('t-mtp.gguf');
    expect(llamaDraftProblems({ specType: 'draft-mtp' }, target)).toEqual([]);
    expect(profile.attachment?.({ specType: 'draft-mtp' }, target)).toBeNull();
  });
});

/**
 * The form ROWS follow the pick: a draft-* type reads a draft context and an
 * n-gram family reads geometry, and neither reads the other's flags. Painting
 * both offered knobs the argv ignores, with nothing on screen saying which is
 * live (ADR-0045).
 */
describe('llama.cpp draft form rows', () => {
  const keys = (where: Parameters<NonNullable<typeof profile.fieldsFor>>[0]): string[] =>
    (profile.fieldsFor?.(where) ?? [])
      .find((group) => group.id === 'draft')
      ?.fields.map((field) => field.key) ?? [];

  test('the group is titled as tuning, not as the picker the run page owns', () => {
    const groups = profile.fieldsFor?.({ modelPath: '/m/a.gguf', profile: {} }) ?? [];
    const draft = groups.find((group) => group.id === 'draft');
    expect(draft?.label).toBe('localModels.runSpecTuning');
    // The run page paints the select and the file; the drawer must not.
    expect(draft?.fields.filter((field) => field.runPageOwned === true).map((field) => field.key))
      .toEqual(['specType', 'draftModel']);
  });

  test("this launch's private knobs are profile rows with their defaults", () => {
    const launch = profile.fieldsFor?.({ modelPath: '/m/a.gguf', profile: {} })
      .find((group) => group.id === 'launch');
    expect(launch?.fields.map((field) => field.key)).toEqual(['reasoning', 'flashAttn', 'threads']);
    expect(launch?.fields.find((field) => field.key === 'flashAttn')?.defaultValue).toBe(true);
  });

  test('off offers no knobs at all', () => {
    expect(keys({ modelPath: '/m/a.gguf', profile: { specType: 'off' } })).toEqual(['specType', 'draftModel']);
  });

  test('a draft-model type offers its own context, never n-gram geometry', () => {
    const rows = keys({ modelPath: '/m/a.gguf', profile: { specType: 'draft-eagle3', draftModel: '/d/x.gguf' } });
    expect(rows).toContain('draftNgl');
    expect(rows).toContain('draftCacheQ8');
    expect(rows).toContain('extraSpecTypes');
    expect(rows).not.toContain('ngramSizeN');
    expect(rows).not.toContain('ngramMinHits');
  });

  test('an n-gram family offers geometry, never a draft context', () => {
    const rows = keys({ modelPath: '/m/a.gguf', profile: { specType: 'ngram-simple' } });
    expect(rows).toEqual(expect.arrayContaining(['ngramSizeN', 'ngramSizeM', 'ngramMinHits', 'extraSpecTypes']));
    expect(rows).not.toContain('draftNgl');
    expect(rows).not.toContain('draftCacheQ8');
    // `ngram-cache` reads none of the three, so even its own family shows none.
    const cache = keys({ modelPath: '/m/a.gguf', profile: { specType: 'ngram-cache' } });
    expect(cache).toEqual(['specType', 'draftModel', 'extraSpecTypes']);
  });

  test('a combined pick offers both groups', () => {
    const rows = keys({
      modelPath: '/m/a.gguf',
      profile: { specType: 'draft-eagle3', draftModel: '/d/x.gguf', extraSpecTypes: ['ngram-simple'] },
    });
    expect(rows).toContain('draftNgl');
    expect(rows).toContain('ngramSizeN');
  });

  test('auto answers for the type it resolves, and nothing when nothing pairs', () => {
    const target = gguf('t-rows.gguf');
    const draft = gguf('t-rows-eagle3.gguf', { layers: 1 });
    // Empty record + a pairing: auto runs EAGLE-3, so its knobs are live.
    expect(keys({ modelPath: target, profile: {}, draftMatch: MATCH(draft) })).toContain('draftNgl');
    // No pairing → auto loads nothing, and no knob would be read.
    expect(keys({ modelPath: target, profile: {} })).toEqual(['specType', 'draftModel']);
  });
});
