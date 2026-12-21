import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  draftCandidateFiles,
  draftKindOf,
  inspectDraftCandidate,
  llamaDraftChoiceUsable,
  matchDrafts,
  matchProjectors,
} from '../../src/local/draft-match.js';
import { registerEngine, unregisterEngine } from '../../src/local/engines.js';
import { pickLlamaAutoDraft, resolveLlamaDraft } from '../../src/local/llamacpp.js';
import { buildGguf } from '../helpers/gguf-builder.js';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';

/** Candidate availability is a disk fact; fixtures must be real files. */
let fixtureDir = '';
function fixture(name: string): string {
  const filePath = path.join(fixtureDir, name);
  fs.writeFileSync(filePath, '');
  return filePath;
}

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-match-'));
});
afterAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

describe('draft match', () => {
  test('a named draft GGUF pairs only with a target that shares its name', () => {
    expect(draftKindOf('Qwen3-8B-eagle3-Q8.gguf')).toBe('draft-eagle3');
    expect(draftKindOf('qwen3.8-flash-next-dflash2.gguf')).toBe('draft-dflash2');
    const qwen = fixture('qwen3-8b-eagle3.gguf');
    const llama = fixture('llama-3.1-eagle3.gguf');
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B' },
      others: [
        { filePath: qwen, filename: path.basename(qwen), meta: { ok: true, name: 'Qwen3-8B EAGLE3' } },
        { filePath: llama, filename: path.basename(llama), meta: { ok: true, name: 'Llama 3.1 EAGLE3' } },
      ],
      artefacts: { strata: [] },
    });
    expect(match.choices.llamacpp).toContain('draft-eagle3');
    expect(match.choices.llamacpp).toContain('ngram-simple');
    expect(match.choices.llamacpp).not.toContain('draft-mtp');
    expect(match.files['draft-eagle3']).toBe(qwen);
    if (strataPluginAvailable()) expect(match.choices.strata).toEqual([]);
  });

  test('same-family drafts of a different size do not pair', () => {
    // Brand tokens alone (`deepseek`, `r1`, `distill`, `qwen`) clear the
    // shared>=2 threshold; without a size gate Auto would launch `-md` with
    // the 32B eagle against a 7B target.
    const wrongSize = fixture('deepseek-r1-distill-qwen-32b-eagle3.gguf');
    const rightSize = fixture('deepseek-r1-distill-qwen-7b-eagle3.gguf');
    const match = matchDrafts({
      filename: 'DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen2', name: 'DeepSeek-R1-Distill-Qwen-7B' },
      others: [
        {
          filePath: wrongSize,
          filename: path.basename(wrongSize),
          meta: { ok: true, name: 'DeepSeek-R1-Distill-Qwen-32B EAGLE3' },
        },
        {
          filePath: rightSize,
          filename: path.basename(rightSize),
          meta: { ok: true, name: 'DeepSeek-R1-Distill-Qwen-7B EAGLE3' },
        },
      ],
      artefacts: { strata: [] },
    });
    expect(match.files['draft-eagle3']).toBe(rightSize);
  });

  test('MTP metadata and injected drafting artefacts are usable', () => {
    const match = matchDrafts({
      filename: 'flash.gguf',
      meta: { ok: true, arch: 'qwen4exp', hasNextn: true, name: 'Qwen3.8 Flash Next' },
      others: [],
      artefacts: { strata: ['dflash2'] },
    });
    expect(match.choices.llamacpp).toContain('draft-mtp');
    if (strataPluginAvailable()) expect(match.choices.strata).toEqual(['dflash2']);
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
      artefacts: { strata: [] },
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
      artefacts: { strata: [] },
    });
    expect(match.files['draft-eagle3']).toBe(path.join(drafts, 'Qwen3-8B-eagle3.gguf'));
  });

  test('llama auto prefers a trained drafter over MTP and never picks n-gram', () => {
    const dflash = fixture('qwen3-8b-dflash2.gguf');
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, arch: 'qwen3', name: 'Qwen3-8B', hasNextn: true },
      others: [
        { filePath: dflash, filename: path.basename(dflash), meta: { ok: true, name: 'Qwen3-8B DFlash2' } },
      ],
      artefacts: { strata: [] },
    });
    const picked = pickLlamaAutoDraft(match);
    expect(picked?.specType).toBe('draft-dflash2');
    expect(picked?.draftModel).toBe(dflash);

    // Explicit off wins over a rich match.
    expect(resolveLlamaDraft({ specType: 'off' }, match)).toEqual({});
    // Absent = auto.
    expect(resolveLlamaDraft({}, match)).toEqual({
      specType: 'draft-dflash2',
      draftModel: dflash,
    });
    // Forced type keeps the stored path.
    expect(resolveLlamaDraft({ specType: 'draft-mtp' }, match)).toEqual({ specType: 'draft-mtp' });

    // No trained file and no MTP → auto drafts nothing (n-gram stays offered, not default).
    const bare = matchDrafts({
      filename: 'tiny.gguf',
      meta: { ok: true, name: 'tiny' },
      others: [],
      artefacts: { strata: [] },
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
      artefacts: { strata: [] },
    });
    expect(quant.choices.llamacpp).not.toContain('draft-simple');
    expect(quant.files['draft-simple']).toBeUndefined();
    expect(pickLlamaAutoDraft(quant)).toBeNull();
  });

  test('a known tokenizer mismatch disqualifies a drafter from Auto', () => {
    const wrong = fixture('Qwen3-8B-dflash2.gguf');
    const right = fixture('Qwen3-8B-eagle3.gguf');
    const match = matchDrafts({
      filename: 'Qwen3-8B-Q4_K_M.gguf',
      meta: { ok: true, name: 'Qwen3-8B', vocab: 128 },
      others: [
        { filePath: wrong, filename: path.basename(wrong), meta: { ok: true, name: 'Qwen3-8B DFlash2', vocab: 96 } },
        { filePath: right, filename: path.basename(right), meta: { ok: true, name: 'Qwen3-8B EAGLE3', vocab: 128 } },
      ],
      artefacts: { strata: [] },
    });
    const rejected = match.candidates.llamacpp.find((candidate) => candidate.filePath === wrong);
    expect(rejected?.auto).toBe(false);
    expect(rejected?.available).toBe(false);
    expect(rejected?.reasonCode).toBe('vocabulary-mismatch');
    expect(match.choices.llamacpp).not.toContain('draft-dflash2');
    expect(pickLlamaAutoDraft(match)).toEqual({ specType: 'draft-eagle3', draftModel: right });
    // The same resolution the plan and Tune read: the rejected file is gone.
    expect(resolveLlamaDraft({}, match)).toEqual({ specType: 'draft-eagle3', draftModel: right });
  });

  test('a legacy record keeps a separately exported MTP head path', () => {
    const head = '/models/Qwen3-8B-mtp.gguf';
    expect(pickLlamaAutoDraft({
      choices: { llamacpp: ['draft-mtp'] },
      files: { 'draft-mtp': head },
    })).toEqual({ specType: 'draft-mtp', draftModel: head });
  });

  test('a custom MTP head is an artifact that still reads its file', () => {
    const head = fixture('Model-mtp.gguf');
    const candidate = inspectDraftCandidate({ filePath: head, specTypes: ['draft-mtp'] });
    expect(candidate.kind).toBe('draft-mtp');
    expect(candidate.source).toBe('artifact');
    expect(candidate.needsFile).toBe(true);
    expect(candidate.available).toBe(true);
    // A build without MTP must report it as unsupported, not merely missing.
    const unsupported = inspectDraftCandidate({ filePath: head, specTypes: ['draft-eagle3'] });
    expect(unsupported.available).toBe(false);
    expect(unsupported.reasonCode).toBe('unsupported-by-build');
  });

  test('an engine-declared drafter keeps its source, file and label', () => {
    // Plugin engines answer `draftChoices` with rich rows: a head inside the
    // weights (builtin — Auto may pick it), an artefact the engine proved on
    // disk (artifact — the operator picks it, path included), and a mode the
    // engine owns. The scan must carry all three into the same candidate
    // shape llama.cpp's rows use, because the console renders ONE list.
    const STUB = 'draft-stub';
    const pack = fixture('Inkling-2-Mini-DFlash2-mix.safetensors');
    registerEngine({
      id: STUB as never,
      name: 'Draft stub',
      repo: 'test/draft-stub',
      description: 'test double',
      binaryNames: [],
      targets: () => [],
      matchAssets: () => null,
      resolveRelease: async () => ({ tag: 'v0', assets: [] }),
      runtime: {
        draftChoices: () => [
          { value: 'mtp', source: 'builtin' as const, label: 'MTP' },
          { value: 'dflash2', filePath: pack, source: 'artifact' as const, label: 'DFlash2' },
          { value: 'ghost', filePath: path.join(fixtureDir, 'nope.safetensors'), source: 'artifact' as const },
          'engine-mode',
        ],
      } as never,
    });
    try {
      const match = matchDrafts({
        filename: 'Inkling-2-Mini-Q4_K_M.gguf',
        meta: { ok: true, name: 'Inkling 2 Mini' },
        others: [],
      });
      const rows = match.candidates[STUB];
      expect(rows[0]).toMatchObject({
        id: 'builtin:mtp', source: 'builtin', kind: 'mtp', label: 'MTP',
        needsFile: false, auto: true, available: true,
      });
      expect(rows[1]).toMatchObject({
        id: `artifact:${path.resolve(pack)}`, source: 'artifact', kind: 'dflash2', label: 'DFlash2',
        filePath: path.resolve(pack), filename: 'Inkling-2-Mini-DFlash2-mix.safetensors',
        needsFile: true, auto: false, available: true,
      });
      // An artefact the engine listed but the disk lacks stays visible as
      // missing instead of silently disappearing.
      expect(rows[2]).toMatchObject({ available: false, reasonCode: 'missing-file' });
      // A bare string stays the file-free engine mode it always was.
      expect(rows[3]).toMatchObject({ id: 'engine:engine-mode', source: 'engine', auto: false, available: true });
      // Only proven rows reach `choices`; the derived file map carries the path.
      expect(match.choices[STUB]).toEqual(['mtp', 'dflash2', 'engine-mode']);
      expect(match.files.dflash2).toBe(path.resolve(pack));
    } finally {
      unregisterEngine(STUB);
    }
  });
});

describe('projector match', () => {
  const STUB = 'projector-stub';
  beforeAll(() => {
    registerEngine({
      id: STUB as never,
      name: 'Projector stub',
      repo: 'test/projector-stub',
      description: 'test double',
      binaryNames: [],
      targets: () => [],
      matchAssets: () => null,
      resolveRelease: async () => ({ tag: 'v0', assets: [] }),
      runtime: {
        projectorChoices: ({ companions }) => {
          const found = fixture('mmproj-stub.gguf');
          return [
            { filePath: found, source: 'model' as const },
            { filePath: path.join(fixtureDir, 'missing-mmproj.gguf'), source: 'catalog' as const },
            // The same file via another spelling must not render twice.
            { filePath: path.join(fixtureDir, '.', 'mmproj-stub.gguf'), source: 'scan' as const },
            ...companions.map((filePath) => ({ filePath, source: 'model' as const })),
          ];
        },
      } as never,
    });
  });
  afterAll(() => unregisterEngine(STUB));

  test('asks only engines that declare the hook and scans only the weights folder', () => {
    const projector = fixture('mmproj-stub.gguf');
    const target = fixture('projector-target.gguf');
    // A projector in a SIBLING model's folder is not evidence it can read this
    // model: llama.cpp pairs only companions and files beside the weights.
    const sibling = fs.mkdtempSync(path.join(fixtureDir, 'sibling-'));
    fs.writeFileSync(path.join(sibling, 'mmproj-other.gguf'), '');
    const match = matchProjectors({ filePath: target, meta: null, companions: [] });
    expect(match.candidates.llamacpp?.map((row) => row.filePath)).toEqual([path.resolve(projector)]);
    const rows = match.candidates[STUB];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ source: 'model', filename: 'mmproj-stub.gguf', available: true, size: 0 });
    expect(rows[1]).toMatchObject({ source: 'catalog', available: false, reasonCode: 'missing-file' });
    if (strataPluginAvailable()) expect(match.candidates.strata).toEqual([]);
  });
});
