/** The market tree is split into target weights and companions the operator
 *  chooses separately. A drafter that leaked into weights would show up as a
 *  second quant row; a split drafter that lost its shards would download only
 *  shard 1 and fail to load. */
import { describe, expect, test } from 'bun:test';
import { groupHfShards, hfCompanionRole, isCalibrationGguf, selectTokenizerFiles, splitHfArtifacts, type HfFileEntry } from '../../src/local/hf.js';
import { isLoraName } from '../../src/local/draft-kind.js';

function file(path: string, size = 100): HfFileEntry {
  return { path, size };
}

describe('HF companion split', () => {
  test('a plain target quant stays weights', () => {
    expect(hfCompanionRole('Qwen3-8B-Q4_K_M.gguf')).toBeNull();
    const split = splitHfArtifacts(groupHfShards([file('Qwen3-8B-Q4_K_M.gguf')]));
    expect(split.weights.map((group) => group.primary.path)).toEqual(['Qwen3-8B-Q4_K_M.gguf']);
    expect(split.companions).toEqual([]);
  });

  test('a drafter beside the weights becomes a selectable companion', () => {
    const split = splitHfArtifacts(groupHfShards([
      file('Qwen3-8B-Q4_K_M.gguf', 900),
      file('Qwen3-8B-eagle3-Q8_0.gguf', 100),
      file('mmproj-Qwen3-vision.gguf', 50),
    ]));
    expect(split.weights.map((group) => group.primary.path)).toEqual(['Qwen3-8B-Q4_K_M.gguf']);
    expect(split.companions.map((group) => [group.primary.path, group.role, group.kind])).toEqual([
      ['Qwen3-8B-eagle3-Q8_0.gguf', 'drafter', 'draft-eagle3'],
      ['mmproj-Qwen3-vision.gguf', 'projector', undefined],
    ]);
  });

  test('a split drafter keeps every shard in one companion', () => {
    const split = splitHfArtifacts(groupHfShards([
      file('Qwen3-8B-Q4_K_M.gguf'),
      file('Qwen3-8B-eagle3-Q8_0-00001-of-00002.gguf', 30),
      file('Qwen3-8B-eagle3-Q8_0-00002-of-00002.gguf', 40),
    ]));
    expect(split.companions).toHaveLength(1);
    expect(split.companions[0].parts.map((part) => part.path)).toEqual([
      'Qwen3-8B-eagle3-Q8_0-00001-of-00002.gguf',
      'Qwen3-8B-eagle3-Q8_0-00002-of-00002.gguf',
    ]);
    expect(split.companions[0].totalSize).toBe(70);
  });

  test('an imatrix calibration dump is neither weights nor a companion', () => {
    expect(isCalibrationGguf('imatrix_unsloth.gguf')).toBe(true);
    expect(isCalibrationGguf('Qwen3-8B-Q4_K_M.gguf')).toBe(false);
    const split = splitHfArtifacts(groupHfShards([
      file('Qwen3.8-27B-Q4_K_M.gguf', 900),
      file('imatrix_unsloth.gguf', 10),
    ]));
    expect(split.weights.map((group) => group.primary.path)).toEqual(['Qwen3.8-27B-Q4_K_M.gguf']);
    expect(split.companions).toEqual([]);
  });

  test('a LoRA adapter beside the weights becomes a selectable companion', () => {
    // llama.cpp applies it with `--lora`; it is never a size of its own.
    expect(isLoraName('Qwen4-35B-A3B-Uncensored-LoRA.gguf')).toBe(true);
    expect(isLoraName('Qwen4-35B-A3B-Uncensored-Repair-LoRA.gguf')).toBe(true);
    expect(isLoraName('recompute-20261205/Qwen4-35B-A3B-Uncensored-LoRA.gguf')).toBe(true);
    // A model whose name merely CONTAINS the letters is still a model.
    expect(isLoraName('Delora-8B-Q4_K_M.gguf')).toBe(false);
    expect(hfCompanionRole('Qwen4-35B-A3B-Uncensored-LoRA.gguf')).toEqual({ role: 'lora' });
    const split = splitHfArtifacts(groupHfShards([
      file('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf', 900),
      file('Qwen4-35B-A3B-Uncensored-LoRA.gguf', 10),
    ]));
    expect(split.weights.map((group) => group.primary.path)).toEqual(['Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf']);
    expect(split.companions.map((group) => [group.primary.path, group.role])).toEqual([
      ['Qwen4-35B-A3B-Uncensored-LoRA.gguf', 'lora'],
    ]);
  });

  test('a control vector is a companion, never a size in the ladder', () => {
    // A steering file is a .gguf with no weights geometry: offered as a quant it
    // would download and then be unservable (llama.cpp skips it, model missing).
    expect(hfCompanionRole('control-vector.gguf')).toEqual({ role: 'control' });
    expect(hfCompanionRole('cvec-qwen4-35b.gguf')).toEqual({ role: 'control' });
    expect(hfCompanionRole('steering-vector-happy.gguf')).toEqual({ role: 'control' });
    // A weights name that merely mentions steering is still weights.
    expect(hfCompanionRole('Qwen4-35B-A3B-Control-Q4_K_M.gguf')).toBeNull();
    const split = splitHfArtifacts(groupHfShards([
      file('Qwen4-35B-A3B-AD-Q4_K_M.gguf', 900),
      file('control-vector.gguf', 7),
    ]));
    expect(split.weights.map((group) => group.primary.path)).toEqual(['Qwen4-35B-A3B-AD-Q4_K_M.gguf']);
    expect(split.companions.map((group) => [group.primary.path, group.role])).toEqual([
      ['control-vector.gguf', 'control'],
    ]);
  });

  test('a steering repo names the EFFECT, so the repo decides', () => {
    // jukofyork/creative-writing-control-vectors-v3.0 ships 924 files named
    // `beta-long:35b-character_focus__debias.gguf`: no per-file rule can read
    // those as steering data, and as ladder rows they install as models that
    // nothing can serve.
    const repo = 'jukofyork/creative-writing-control-vectors-v3.0';
    expect(hfCompanionRole('35b-beta-long/beta-long:35b-character_focus__debias.gguf', repo)).toEqual({ role: 'control' });
    // A quant tag still means weights, even inside such a repo.
    expect(hfCompanionRole('35b-beta-long/beta-long-Q4_K_M.gguf', repo)).toBeNull();
    // The same file outside a steering repo is left alone.
    expect(hfCompanionRole('35b-beta-long/beta-long:35b-character_focus__debias.gguf')).toBeNull();
  });

  test('a repo of control vectors only has no weights at all', () => {
    const split = splitHfArtifacts(groupHfShards([
      file('35b-beta-long/beta-long:35b-character_focus__debias.gguf', 7),
      file('35b-beta-long/beta-long:35b-style__debias.gguf', 7),
    ]), 'jukofyork/creative-writing-control-vectors-v3.0');
    expect(split.weights).toEqual([]);
    expect(split.companions.map((group) => group.role)).toEqual(['control', 'control']);
  });
});

describe('HF rerun collapse', () => {
  test('the same quant re-uploaded in a dated folder keeps ONE row', () => {
    // The re-upload differs by a few hundred bytes of padding, so a name+size
    // key alone would still draw two rows.
    const groups = groupHfShards([
      file('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf', 19568091424),
      file('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf', 11520258240),
      file('recompute-20261205/gguf/Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf', 19568091840),
      file('recompute-20261205/gguf/Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf', 11520258240),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].primary.path).toBe('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf');
    expect(groups[0].parts).toHaveLength(2);
  });

  test('a split upload at the root beats a single-file rerun of the same quant', () => {
    const groups = groupHfShards([
      file('recompute-20261205/gguf/Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf', 38576714432),
      file('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00001-of-00002.gguf', 24496398624),
      file('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00002-of-00002.gguf', 14080315584),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].primary.path).toBe('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00001-of-00002.gguf');
  });

  test('different quants are left alone', () => {
    const groups = groupHfShards([
      file('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf', 100),
      file('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf', 100),
      file('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00001-of-00002.gguf', 100),
      file('Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00002-of-00002.gguf', 100),
    ]);
    expect(groups.map((group) => group.primary.path.split('/').pop())).toEqual([
      'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf',
      'Qwen4-35B-A3B-Uncensored-AD-Q4_K_M-00001-of-00002.gguf',
    ]);
  });

  test('an incomplete upload keeps every shard it does have', () => {
    // The file-by-file view IS the point here: shard 1 must not swallow shard 2.
    const groups = groupHfShards([
      file('Qwen3-8B-Q4_K_M-00001-of-00002.gguf', 100),
      file('Qwen3-8B-Q4_K_M-00002-of-00003.gguf', 100),
    ]);
    expect(groups.map((group) => group.primary.path)).toEqual([
      'Qwen3-8B-Q4_K_M-00001-of-00002.gguf',
      'Qwen3-8B-Q4_K_M-00002-of-00003.gguf',
    ]);
  });
});

describe('HF tokenizer companion selection', () => {
  test('selects known tokenizer artifacts, template-first, shallowest copy per name', () => {
    const picked = selectTokenizerFiles([
      file('Qwen4-35B/Qwen4-Q4.gguf', 900),
      file('sub/tokenizer.json', 20),
      file('tokenizer.json', 10),
      file('tokenizer_config.json', 3),
      file('chat_template.jinja', 2),
      file('README.md', 5),
      file('config.json', 1),
      file('nested/tokenizer.model', 200 * 1024 * 1024),
    ]);
    expect(picked.map((entry) => entry.path)).toEqual([
      'chat_template.jinja',
      'tokenizer_config.json',
      'tokenizer.json',
    ]);
    expect(picked[2].size).toBe(10);
  });

  test('a repo without tokenizer files picks nothing', () => {
    expect(selectTokenizerFiles([
      file('Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf', 900),
      file('README.md', 5),
    ])).toEqual([]);
  });
});
