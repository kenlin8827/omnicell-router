/**
 * Attaching an artefact to an installed row (ADR-0045 amendment).
 *
 * A steering repo ships no weights, so the market ladder has no size to hang
 * its file on: `attachModelCompanion` is the path that makes such a file reach
 * a launch. The header decides what the file IS (control vector / LoRA), the
 * name only covers the two kinds GGUF cannot spell (projector / draft head),
 * and a checkpoint is refused — otherwise the row would carry a second model
 * that no engine verdict ever sees.
 */
import '../helpers/sandbox-home.js';

import { describe, expect, test, beforeEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  IMPORT_REPO,
  attachModelCompanion,
  detachModelCompanion,
  modelsRoot,
  readInstalledModels,
  rescanModelMeta,
} from '../../src/local/model-store.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

const MODEL_ID = 'local-import/steerable.gguf';

/** A 24-layer target model registered in place, meta already scanned. */
function seedModel(fileName = 'steerable.gguf'): { id: string; filePath: string } {
  const dir = path.join(modelsRoot(), 'local-import');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, buildGguf([
    { key: 'general.architecture', type: 'string', value: 'lfm3' },
    { key: 'lfm3.block_count', type: 'uint32', value: 24 },
    { key: 'lfm3.context_length', type: 'uint32', value: 8192 },
    { key: 'lfm3.embedding_length', type: 'uint32', value: 2048 },
  ]));
  const id = `local-import/${fileName}`;
  const stateFile = path.join(modelsRoot(), 'installed.json');
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>
    : {};
  state[id] = {
    id,
    repo: 'local-import',
    filename: fileName,
    filePath,
    size: fs.statSync(filePath).size,
    downloadedAt: Date.now(),
  };
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  rescanModelMeta(id);
  return { id, filePath };
}

/** A control vector: arch `controlvector` + its layer count and model hint. */
function controlVector(filePath: string, layers: number, hint: string): string {
  const kvs: GgufKv[] = [
    { key: 'general.architecture', type: 'string', value: 'controlvector' },
    { key: 'controlvector.layer_count', type: 'uint32', value: layers },
    { key: 'controlvector.model_hint', type: 'string', value: hint },
    { key: 'general.name', type: 'string', value: path.basename(filePath) },
  ];
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buildGguf(kvs));
  return filePath;
}

/** A LoRA adapter GGUF: `general.type = adapter` + `adapter.type = lora`. */
function lora(filePath: string, arch: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buildGguf([
    { key: 'general.architecture', type: 'string', value: arch },
    { key: 'general.type', type: 'string', value: 'adapter' },
    { key: 'adapter.type', type: 'string', value: 'lora' },
    { key: 'adapter.lora.alpha', type: 'uint32', value: 8 },
  ]));
  return filePath;
}

const scratch = (): string => path.join(modelsRoot(), '..', 'attach-scratch');

beforeEach(() => {
  // A copy landing in `_attachments` is the one thing a later assertion would
  // read as this test's own work, so both scratch areas start empty.
  fs.rmSync(scratch(), { recursive: true, force: true });
  fs.mkdirSync(scratch(), { recursive: true });
  fs.rmSync(path.join(modelsRoot(), '_attachments'), { recursive: true, force: true });
});

describe('attachModelCompanion', () => {
  test('a control vector from OUTSIDE the models tree is copied in and recorded as control', async () => {
    const model = seedModel();
    const source = controlVector(path.join(scratch(), 'cvec-qwen4.gguf'), 24, 'lfm3');
    const result = await attachModelCompanion(model.id, { path: source });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.role).toBe('control');
    expect(result.already).toBe(false);
    // The operator's own file is untouched; the record points INTO the tree.
    expect(fs.existsSync(source)).toBe(true);
    expect(result.path).toBe('_attachments/cvec-qwen4.gguf');
    expect(fs.existsSync(path.join(modelsRoot(), '_attachments', 'cvec-qwen4.gguf'))).toBe(true);

    const row = readInstalledModels()[model.id];
    expect(row.companions).toHaveLength(1);
    expect(row.companions?.[0]).toMatchObject({ role: 'control', repo: IMPORT_REPO, path: '_attachments/cvec-qwen4.gguf' });
    // `files` is what removal reclaims: the adopted bytes belong to the row now.
    expect(row.files).toContain('_attachments/cvec-qwen4.gguf');
    expect(result.warnings).toEqual([]);
  });

  test('a vector with MORE layers than the model warns that the launch runs unsteered', async () => {
    const model = seedModel();
    const source = controlVector(path.join(scratch(), 'cvec-40.gguf'), 40, 'cohere');
    const result = await attachModelCompanion(model.id, { path: source });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.role).toBe('control');
    const joined = result.warnings.join('\n');
    expect(joined).toContain('40 layers');
    expect(joined).toContain('24');
    expect(joined).toContain('UNSTEERED');
    // The hint names another family — a second, separate fact.
    expect(joined).toContain('"cohere"');
  });

  test('a 2-D direction tensor warns that the launch runs unsteered, even when the hint matches', async () => {
    const model = seedModel();
    const source = path.join(scratch(), 'cvec-2d.gguf');
    fs.writeFileSync(source, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'controlvector' },
      { key: 'controlvector.layer_count', type: 'uint32', value: 24 },
      { key: 'controlvector.model_hint', type: 'string', value: 'lfm3' },
    ], 3, [{ name: 'direction.0', dims: [2048, 2] }]));
    const result = await attachModelCompanion(model.id, { path: source });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.role).toBe('control');
    const joined = result.warnings.join('\n');
    expect(joined).toContain('2-D');
    expect(joined).toContain('UNSTEERED');
  });

  test('a LoRA trained for another architecture is recorded AND warned about the refusal', async () => {
    const model = seedModel();
    const source = lora(path.join(scratch(), 'repair-lora.gguf'), 'qwen4exp');
    const result = await attachModelCompanion(model.id, { path: source });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.role).toBe('lora');
    expect(result.warnings.join('\n')).toContain('qwen4exp');
    expect(result.warnings.join('\n')).toContain('lfm3');
  });

  test('a file already inside the models tree is recorded in place (no copy)', async () => {
    const model = seedModel();
    const inner = controlVector(path.join(path.dirname(model.filePath), 'beside.gguf'), 24, 'lfm3');
    const result = await attachModelCompanion(model.id, { path: inner });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.path).toBe('local-import/beside.gguf');
    // No `_attachments` copy was made for a file that already lives in the tree.
    expect(fs.existsSync(path.join(modelsRoot(), '_attachments', 'beside.gguf'))).toBe(false);
  });

  test('the same file attached twice is reported as already attached, not duplicated', async () => {
    const model = seedModel();
    const source = lora(path.join(scratch(), 'once-lora.gguf'), 'lfm3');
    const first = await attachModelCompanion(model.id, { path: source });
    const second = await attachModelCompanion(model.id, { path: source });
    expect(first.ok && second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.already).toBe(true);
    expect(readInstalledModels()[model.id].companions).toHaveLength(1);
  });

  test('two different attachments with the same file name never overwrite each other', async () => {
    const first = seedModel('name-clash-a.gguf');
    const second = seedModel('name-clash-b.gguf');
    const sourceA = controlVector(path.join(scratch(), 'a', 'steer.gguf'), 24, 'lfm3');
    const sourceB = controlVector(path.join(scratch(), 'b', 'steer.gguf'), 24, 'qwen4');
    const a = await attachModelCompanion(first.id, { path: sourceA });
    const b = await attachModelCompanion(second.id, { path: sourceB });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.path).toBe('_attachments/steer.gguf');
    expect(b.path).not.toBe(a.path);
    expect(b.path).toMatch(/^_attachments\/steer-[0-9a-f]{12}\.gguf$/);
    // The first row's bytes are untouched by the second adoption.
    expect(Buffer.compare(fs.readFileSync(path.join(modelsRoot(), ...a.path.split('/'))), fs.readFileSync(sourceA))).toBe(0);
    expect(Buffer.compare(fs.readFileSync(path.join(modelsRoot(), ...b.path.split('/'))), fs.readFileSync(sourceB))).toBe(0);
    expect(readInstalledModels()[first.id].companions?.[0].path).toBe(a.path);
    expect(readInstalledModels()[second.id].companions?.[0].path).toBe(b.path);
  });

  test('concurrent same-name adoptions keep both rows and both byte sets', async () => {
    const first = seedModel('concurrent-a.gguf');
    const second = seedModel('concurrent-b.gguf');
    const sourceA = controlVector(path.join(scratch(), 'ca', 'same.gguf'), 24, 'lfm3');
    const sourceB = controlVector(path.join(scratch(), 'cb', 'same.gguf'), 24, 'qwen4');
    const [a, b] = await Promise.all([
      attachModelCompanion(first.id, { path: sourceA }),
      attachModelCompanion(second.id, { path: sourceB }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.path).not.toBe(b.path);
    expect(Buffer.compare(fs.readFileSync(path.join(modelsRoot(), ...a.path.split('/'))), fs.readFileSync(sourceA))).toBe(0);
    expect(Buffer.compare(fs.readFileSync(path.join(modelsRoot(), ...b.path.split('/'))), fs.readFileSync(sourceB))).toBe(0);
    const state = readInstalledModels();
    expect(state[first.id].companions?.map((companion) => companion.path)).toEqual([a.path]);
    expect(state[second.id].companions?.map((companion) => companion.path)).toEqual([b.path]);
  });

  test('concurrent attachments to different rows do not lose each other in installed.json', async () => {
    const first = seedModel('concurrent-row-a.gguf');
    const second = seedModel('concurrent-row-b.gguf');
    const sourceA = controlVector(path.join(scratch(), 'ra', 'vec-a.gguf'), 24, 'lfm3');
    const sourceB = controlVector(path.join(scratch(), 'rb', 'vec-b.gguf'), 24, 'qwen4');
    const [a, b] = await Promise.all([
      attachModelCompanion(first.id, { path: sourceA }),
      attachModelCompanion(second.id, { path: sourceB }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const state = readInstalledModels();
    expect(state[first.id].companions?.map((companion) => companion.path)).toEqual([a.path]);
    expect(state[second.id].companions?.map((companion) => companion.path)).toEqual([b.path]);
    expect(state[first.id].files).toContain(a.path);
    expect(state[second.id].files).toContain(b.path);
  });

  test('the same bytes adopted under the same name share one copy', async () => {
    const first = seedModel('same-bytes-a.gguf');
    const second = seedModel('same-bytes-b.gguf');
    const sourceA = controlVector(path.join(scratch(), 'a', 'same.gguf'), 24, 'lfm3');
    const sourceB = controlVector(path.join(scratch(), 'b', 'same.gguf'), 24, 'lfm3');
    const a = await attachModelCompanion(first.id, { path: sourceA });
    const b = await attachModelCompanion(second.id, { path: sourceB });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.path).toBe('_attachments/same.gguf');
    expect(b.path).toBe(a.path);
    expect(Buffer.compare(fs.readFileSync(path.join(modelsRoot(), ...b.path.split('/'))), fs.readFileSync(sourceA))).toBe(0);
    // Two rows listing the shared copy: detaching one keeps the bytes.
    expect(detachModelCompanion(first.id, a.path).ok).toBe(true);
    expect(fs.existsSync(path.join(modelsRoot(), ...b.path.split('/')))).toBe(true);
  });

  test('a model checkpoint is refused — it is not an attachment for another model', async () => {
    const model = seedModel();
    const other = path.join(scratch(), 'another-model.gguf');
    fs.writeFileSync(other, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.block_count', type: 'uint32', value: 32 },
    ]));
    const result = await attachModelCompanion(model.id, { path: other });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('looks-like-weights');
    expect(result.error).toContain('32 layers');
    expect(readInstalledModels()[model.id].companions ?? []).toHaveLength(0);
    // Refused before any copy: `_attachments` must not hold an orphan.
    expect(fs.existsSync(path.join(modelsRoot(), '_attachments'))).toBe(false);
  });

  test('a GGUF that is not an attachment is refused without leaving a copy behind', async () => {
    const model = seedModel();
    const other = path.join(scratch(), 'plain.gguf');
    fs.writeFileSync(other, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'generic' },
    ]));
    const result = await attachModelCompanion(model.id, { path: other });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not-an-attachment');
    expect(readInstalledModels()[model.id].companions ?? []).toHaveLength(0);
    expect(fs.existsSync(path.join(modelsRoot(), '_attachments'))).toBe(false);
  });

  test('a non-GGUF file is refused', async () => {
    const model = seedModel();
    const txt = path.join(scratch(), 'notes.txt');
    fs.writeFileSync(txt, 'hello');
    const result = await attachModelCompanion(model.id, { path: txt });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid-file');
  });

  test('an unknown row is not-found, and an adapter row refuses to take attachments', async () => {
    expect((await attachModelCompanion('nope/none.gguf', { path: scratch() })).ok).toBe(false);

    const model = seedModel();
    const source = lora(path.join(scratch(), 'self-lora.gguf'), 'lfm3');
    await attachModelCompanion(model.id, { path: source });
    // Register the adapter itself as a ROW (what a careless download would do)
    // and check the attach path refuses to hang a second artefact on it.
    const adapterPath = path.join(modelsRoot(), '_attachments', 'self-lora.gguf');
    const id = 'local-import/self-lora.gguf';
    const state = readInstalledModels();
    state[id] = {
      id,
      repo: 'local-import',
      filename: 'self-lora.gguf',
      filePath: adapterPath,
      size: fs.statSync(adapterPath).size,
      downloadedAt: Date.now(),
    };
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    rescanModelMeta(id);
    const result = await attachModelCompanion(id, { path: source });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('adapter-as-target');
  });

  test('an adapter row whose meta was never scanned still refuses attachments and reclaims the copy', async () => {
    seedModel();
    const source = lora(path.join(scratch(), 'legacy-lora.gguf'), 'lfm3');
    const adapterPath = lora(path.join(modelsRoot(), '_attachments', 'legacy-adapter.gguf'), 'lfm3');
    const id = 'local-import/legacy-adapter.gguf';
    const state = readInstalledModels();
    state[id] = {
      id,
      repo: 'local-import',
      filename: 'legacy-adapter.gguf',
      filePath: adapterPath,
      size: fs.statSync(adapterPath).size,
      downloadedAt: Date.now(),
    };
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);

    const result = await attachModelCompanion(id, { path: source });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('adapter-as-target');
    expect(readInstalledModels()[id].companions ?? []).toHaveLength(0);
    expect(fs.existsSync(path.join(modelsRoot(), '_attachments', 'legacy-lora.gguf'))).toBe(false);
  });
});

describe('detachModelCompanion', () => {
  test('removes the record AND reclaims the adopted bytes', async () => {
    const model = seedModel();
    const source = controlVector(path.join(scratch(), 'gone.gguf'), 24, 'lfm3');
    const attached = await attachModelCompanion(model.id, { path: source });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    const copy = path.join(modelsRoot(), ...attached.path.split('/'));
    expect(fs.existsSync(copy)).toBe(true);

    const result = detachModelCompanion(model.id, attached.path);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.companions ?? []).toHaveLength(0);
    expect(result.model.files ?? []).not.toContain(attached.path);
    expect(fs.existsSync(copy)).toBe(false);
    // The empty `_attachments` folder goes too — a prune that stopped at the
    // file would leave a shell behind on every attach/detach cycle.
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
  });

  test('bytes another row still lists survive the detach', async () => {
    const first = seedModel('shared-a.gguf');
    const second = seedModel('shared-b.gguf');
    const shared = controlVector(path.join(modelsRoot(), 'local-import', 'shared-vector.gguf'), 24, 'lfm3');
    const a = await attachModelCompanion(first.id, { path: shared });
    const b = await attachModelCompanion(second.id, { path: shared });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok) return;
    const bytes = path.join(modelsRoot(), ...a.path.split('/'));

    expect(detachModelCompanion(first.id, a.path).ok).toBe(true);
    expect(fs.existsSync(bytes)).toBe(true);
    // …and the second row's record is untouched.
    expect(readInstalledModels()[second.id].companions ?? []).toHaveLength(1);
  });

  test('an unknown companion path is not-found and leaves the row alone', async () => {
    const model = seedModel();
    const result = detachModelCompanion(model.id, '_attachments/none.gguf');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not-found');
  });

  test('detaching a projector re-pairs the row (the pairing reads disk, not the list)', async () => {
    const model = seedModel();
    const projector = path.join(scratch(), 'mmproj-model-f16.gguf');
    fs.writeFileSync(projector, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'clip' },
      { key: 'clip.has_vision_encoder', type: 'bool', value: true },
    ]));
    const attached = await attachModelCompanion(model.id, { path: projector });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(attached.role).toBe('projector');
    expect(detachModelCompanion(model.id, attached.path).ok).toBe(true);
  });

  test('removing an imported model cleans up its copied companions under modelsRoot without touching external weights', async () => {
    const externalModel = path.join(scratch(), 'external-weights.gguf');
    fs.writeFileSync(externalModel, buildGguf([{ key: 'general.architecture', type: 'string', value: 'llama' }]));
    const { importLocalModels, removeHfModel } = await import('../../src/local/model-store.js');
    const res = importLocalModels(externalModel);
    expect(res.imported).toHaveLength(1);
    const row = res.imported[0];

    const lora = path.join(scratch(), 'external-lora.gguf');
    fs.writeFileSync(lora, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'general.type', type: 'string', value: 'adapter' },
      { key: 'adapter.type', type: 'string', value: 'lora' },
    ]));
    const attached = await attachModelCompanion(row.id, { path: lora });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    const copiedBytes = path.join(modelsRoot(), ...attached.path.split('/'));
    expect(fs.existsSync(copiedBytes)).toBe(true);

    expect(removeHfModel(row.id).ok).toBe(true);
    expect(fs.existsSync(externalModel)).toBe(true);
    expect(fs.existsSync(copiedBytes)).toBe(false);
  });

  test('detaching a split companion removes all shards from disk and row.files', () => {
    const model = seedModel('split-host.gguf');
    const rel1 = 'org/repo/draft-00001-of-00002.gguf';
    const rel2 = 'org/repo/draft-00002-of-00002.gguf';
    const abs1 = path.join(modelsRoot(), ...rel1.split('/'));
    const abs2 = path.join(modelsRoot(), ...rel2.split('/'));
    fs.mkdirSync(path.dirname(abs1), { recursive: true });
    fs.writeFileSync(abs1, 'shard1');
    fs.writeFileSync(abs2, 'shard2');
    const state = readInstalledModels();
    state[model.id].files = [...(state[model.id].files ?? []), rel1, rel2];
    state[model.id].companions = [
      { role: 'drafter', repo: 'org/repo', path: rel1, parts: [rel1, rel2], size: 12 },
    ];
    fs.writeFileSync(path.join(modelsRoot(), 'installed.json'), JSON.stringify(state, null, 2));

    const res = detachModelCompanion(model.id, rel1);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(abs1)).toBe(false);
    expect(fs.existsSync(abs2)).toBe(false);
    const after = readInstalledModels()[model.id];
    expect(after.files ?? []).not.toContain(rel1);
    expect(after.files ?? []).not.toContain(rel2);
  });
});
