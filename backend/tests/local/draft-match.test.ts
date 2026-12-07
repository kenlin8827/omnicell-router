import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  draftCandidateFiles,
  draftKindOf,
  llamaDraftChoiceUsable,
  matchDrafts,
  strataDraftingUsable,
} from '../../src/local/draft-match.js';
import { pickLlamaAutoDraft, resolveLlamaDraft } from '../../src/local/llamacpp.js';
import { buildGguf } from '../helpers/gguf-builder.js';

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

  test('a sibling drafter is found without importing it', () => {
    // A drafter downloaded next to its target is the normal landing place, and
    // importing the TARGET alone used to leave Auto with nothing to pair: the
    // scan saw only the installation registry. The candidate set now includes
    // drafter-looking GGUFs in the same folder — a directory read, never a
    // download, and still gated by the same token/size match.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sibling-draft-'));
    const target = path.join(dir, 'Qwen3-8B-Q4_K_M.gguf');
    fs.writeFileSync(target, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'qwen3' },
      { key: 'general.name', type: 'string', value: 'Qwen3-8B' },
    ]));
    const draft = path.join(dir, 'Qwen3-8B-eagle3-Q8_0.gguf');
    fs.writeFileSync(draft, buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    const head = path.join(dir, 'Qwen3-8B-MTP-Q8_0.gguf');
    fs.writeFileSync(head, buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    // Neighbours that are not drafters, and a folder that holds one.
    fs.writeFileSync(path.join(dir, 'Llama-3-70B-Q4_K_M.gguf'), buildGguf([{ key: 'general.architecture', type: 'string', value: 'llama' }]));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a model');
    fs.mkdirSync(path.join(dir, 'drafts'));
    fs.writeFileSync(path.join(dir, 'drafts', 'Qwen3-8B-dflash.gguf'), buildGguf([{ key: 'general.architecture', type: 'string', value: 'dflash' }]));

    const found = draftCandidateFiles(target, new Set());
    expect(found.map((file) => file.filename).sort()).toEqual(['Qwen3-8B-MTP-Q8_0.gguf', 'Qwen3-8B-eagle3-Q8_0.gguf']);

    // A registered file is not offered twice.
    expect(draftCandidateFiles(target, new Set([path.resolve(draft)])).map((file) => file.filename))
      .toEqual(['Qwen3-8B-MTP-Q8_0.gguf']);

    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' },
      others: found.map((file) => ({ ...file, meta: { ok: true, name: path.basename(file.filePath, '.gguf') } })),
      strata: { dflash2: false, mtp: false },
    });
    expect(match.files['draft-eagle3']).toBe(draft);
    // A separately exported head file pairs as MTP, which then launches `-md`.
    expect(match.files['draft-mtp']).toBe(head);
  });

  test('a drafter in the shared drafts folder pairs too', () => {
    // Operators keep drafters in one place instead of beside every target, so
    // the candidate set names `<modelsRoot>/drafts` explicitly. ONE level deep:
    // a recursive walk of the models tree would stat every shard of every
    // install to find one head file.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-drafts-dir-'));
    const models = path.join(root, 'models');
    const targetDir = path.join(models, 'org', 'Qwen3-8B');
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, 'Qwen3-8B-Q4_K_M.gguf');
    fs.writeFileSync(target, buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    const drafts = path.join(models, 'drafts');
    fs.mkdirSync(drafts);
    fs.writeFileSync(path.join(drafts, 'Qwen3-8B-eagle3.gguf'), buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    fs.writeFileSync(path.join(drafts, 'Qwen3-8B-Q4_K_M.gguf'), buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    // A nested folder is NOT walked, and neither is a non-drafter name.
    fs.mkdirSync(path.join(drafts, 'nested'));
    fs.writeFileSync(path.join(drafts, 'nested', 'Qwen3-8B-dflash.gguf'), buildGguf([{ key: 'general.architecture', type: 'string', value: 'qwen3' }]));
    fs.writeFileSync(path.join(drafts, 'readme.txt'), 'not a model');

    const found = draftCandidateFiles(target, new Set(), { extraDirs: [drafts] });
    expect(found.map((file) => file.filename).sort()).toEqual(['Qwen3-8B-eagle3.gguf']);

    // A file the registry already lists is not offered twice, whichever folder
    // it was found in.
    const registered = new Set([path.resolve(path.join(drafts, 'Qwen3-8B-eagle3.gguf'))]);
    expect(draftCandidateFiles(target, registered, { extraDirs: [drafts] })).toEqual([]);

    // The candidate really pairs: name + size agree, so the launch gets `-md`.
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' },
      others: found.map((file) => ({ ...file, meta: { ok: true, name: path.basename(file.filePath, '.gguf') } })),
      strata: { dflash2: false, mtp: false },
    });
    expect(match.files['draft-eagle3']).toBe(path.join(drafts, 'Qwen3-8B-eagle3.gguf'));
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

    // Another quant of the SAME target shares every token and the size, so a
    // "looks compatible" rule would pair it as a plain draft model — a wasted
    // draft that reads the wrong file. Auto infers no `draft-simple`; the
    // choice stays manual.
    const quant = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' },
      others: [
        { filePath: '/models/Qwen3-8B-Q8_0.gguf', filename: 'Qwen3-8B-Q8_0.gguf', meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' } },
      ],
      strata: { dflash2: false, mtp: false },
    });
    expect(quant.choices.llamacpp).not.toContain('draft-simple');
    expect(quant.files['draft-simple']).toBeUndefined();
    expect(pickLlamaAutoDraft(quant)).toBeNull();
  });
});
