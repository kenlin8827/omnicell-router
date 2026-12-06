/**
 * The engine-catalog reader (ADR-0045 §5, §14). The extractor itself calls the
 * vendor's python tables, so what is testable here is the WIRE normalization —
 * the half that decides what the console may offer, and the half whose mistakes
 * are silent (a duplicate file downloads twice, a dropped pin installs
 * unverified bytes, a role dropped leaves the launch guessing which GGUF is the
 * dense half).
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeStrataCatalog, readStrataCatalog, SENTINEL, setCatalogExtractorForTests } from '../../src/local/strata-catalog.js';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

function payload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: '0.1.63',
    families: [
      {
        id: 'unsloth',
        title: 'Qwen3.8-Flash-Next (Unsloth)',
        by: 'Unsloth',
        about: 'quantizations',
        layout: { kind: 'gguf-pack', packArgs: ['--compat-bf16'] },
        models: [
          {
            id: 'UD-Q4_K_XL',
            about: '4-bit',
            repo: 'unsloth/Qwen3.8-Flash-Next-GGUF',
            revision: '38bb39ee97821de2c9009abb7e93950eec396e66',
            files: [
              { path: 'UD-Q4_K_XL/q-00001-of-00002.gguf', size: 10, sha256: SHA },
              { path: 'UD-Q4_K_XL/q-00002-of-00002.gguf', size: 20, sha256: OTHER_SHA },
            ],
            mmproj: { path: 'mmproj.gguf', size: 5, sha256: SHA },
            downloadBytes: 999, // recomputed from the files
            ramGb: 48,
            minEngine: '0.1.44',
          },
        ],
      },
      {
        id: 'nvfp4',
        title: 'NVFP4',
        by: 'sergqwer',
        about: 'ready packs',
        layout: { kind: 'ready-pack', roles: ['pack', 'dense', 'ple', 'embd'] },
        models: [
          {
            id: 'NVFP4',
            about: 'strata own conversion',
            repo: 'Maximilian228/Qwen3.8-Flash-Next-NVFP4-GPTQ-Strata',
            revision: '640a1db97446ddd5e89d2b70ecd0297987192c93',
            files: [
              { path: 'pack/index.txt', size: 93_663, sha256: SHA, role: 'pack' },
              { path: 'qwen-nvfp4-gptq-dense.gguf', size: 5_991_569_472, sha256: OTHER_SHA, role: 'dense' },
            ],
            downloadBytes: 5_991_663_135,
            ramGb: 80,
          },
        ],
      },
      {
        id: 'qwen36',
        title: 'Qwen3.6-35B-A3B',
        by: 'Qwen',
        about: 'own engine path',
        layout: { kind: 'gguf-inplace', arch: 'qwen35moe', mtp: 2 },
        models: [
          {
            id: 'UD-Q4_K_XL',
            about: '',
            repo: 'unsloth/Qwen3.6-35B-A3B-MTP-GGUF',
            revision: '5bc3e238d916f48a861bac2f8a1990a0e9b7e98d',
            files: [{ path: 'Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf', size: 22_853_663_008, sha256: SHA }],
            downloadBytes: 22_853_663_008,
            ramGb: 32,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('engine catalog normalization', () => {
  test('keeps the pins, the commit and the family layout', () => {
    const catalog = normalizeStrataCatalog(payload());
    expect(catalog?.version).toBe('0.1.63');
    const family = catalog?.families[0];
    // The install mechanism is DATA: the packer's argv rides the layout, so a
    // build and a launch can never disagree about which family this is.
    expect(family?.layout).toEqual({ kind: 'gguf-pack', packArgs: ['--compat-bf16'] });
    const model = family?.models[0];
    expect(model?.revision).toBe('38bb39ee97821de2c9009abb7e93950eec396e66');
    expect(model?.files.map((file) => file.path)).toEqual([
      'UD-Q4_K_XL/q-00001-of-00002.gguf',
      'UD-Q4_K_XL/q-00002-of-00002.gguf',
    ]);
    expect(model?.mmproj?.sha256).toBe(SHA);
    // The download total is the FILES' sum, not a vendor display number: the
    // strip and the fit badge must agree with what will be written to disk.
    expect(model?.downloadBytes).toBe(35);
    expect(model?.ramGb).toBe(48);
    expect(model?.minEngine).toBe('0.1.44');
  });

  test('a ready-pack family keeps its file ROLES and its models', () => {
    const catalog = normalizeStrataCatalog(payload());
    const ready = catalog?.families.find((family) => family.id === 'nvfp4');
    expect(ready?.layout).toEqual({ kind: 'ready-pack', roles: ['dense', 'embd', 'pack', 'ple'] });
    expect(ready?.models).toHaveLength(1);
    // The role is how the launch knows which GGUF is the dense half; dropping it
    // would leave the argv guessing.
    expect(ready?.models[0].files.map((file) => file.role)).toEqual(['pack', 'dense']);
  });

  test('an in-place family carries its architecture and drafting depth', () => {
    const catalog = normalizeStrataCatalog(payload());
    const own = catalog?.families.find((family) => family.id === 'qwen36');
    expect(own?.layout).toEqual({ kind: 'gguf-inplace', arch: 'qwen35moe', mtp: 2 });
  });

  test('an unknown layout is dropped instead of rendered without a path', () => {
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    families.push({ id: 'mystery', title: 'Mystery', layout: { kind: 'magic' }, models: [
      { id: 'x', repo: 'a/b', files: [{ path: 'x.gguf', size: 1, sha256: SHA }] },
    ] });
    const catalog = normalizeStrataCatalog(raw);
    expect(catalog?.families.map((family) => family.id)).not.toContain('mystery');
  });

  test('an unpinned file is dropped, not installed unverified', () => {
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    const models = families[0].models as Array<Record<string, unknown>>;
    const files = models[0].files as Array<Record<string, unknown>>;
    files.push({ path: 'UD-Q4_K_XL/extra.gguf', size: 1, sha256: 'not-a-digest' });
    const catalog = normalizeStrataCatalog(raw);
    expect(catalog?.families[0].models[0].files).toHaveLength(2);
  });

  test('a vendor shard list that repeats one file yields one file', () => {
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    const models = families[0].models as Array<Record<string, unknown>>;
    const files = models[0].files as Array<Record<string, unknown>>;
    files.push({ ...files[0] });
    const catalog = normalizeStrataCatalog(raw);
    expect(catalog?.families[0].models[0].files).toHaveLength(2);
  });

  test('a family with nothing to install is dropped, not shown without a path', () => {
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    families.push({ id: 'empty', title: 'Empty', by: '', about: '', layout: { kind: 'gguf-pack' }, models: [] });
    const catalog = normalizeStrataCatalog(raw);
    expect(catalog?.families.map((family) => family.id)).toEqual(['unsloth', 'nvfp4', 'qwen36']);
  });

  test('the engine’s own placement rides the model when the machine is named', () => {
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    const models = families[0].models as Array<Record<string, unknown>>;
    models[0].vramGb = 11.4;
    models[0].fit = 'spills';
    const catalog = normalizeStrataCatalog(raw);
    const model = catalog?.families[0].models[0];
    expect(model?.vramGb).toBe(11.4);
    expect(model?.fit).toBe('spills');
    // An unrecognised verdict is dropped rather than rendered as a claim.
    models[0].fit = 'maybe';
    expect(normalizeStrataCatalog(raw)?.families[0].models[0].fit).toBeUndefined();
  });

  test('the projector the family pins is carried into the READY entry too', () => {
    // A ready pack keeps Qwen's vision tower unquantized and reads pictures
    // through the family's own projector (`fam.mmproj_hf`). Dropping it on the
    // ready branch made every NVFP4 install text-only.
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    const readyFamily = families.find((family) => family.id === 'nvfp4') as Record<string, unknown>;
    readyFamily.mmproj = 'mmproj-Qwen3.8-Flash-Next-BF16.gguf';
    readyFamily.mmproj_hf = 'https://huggingface.co/ISTA-DASLab/Flash-Next/resolve/abc123/';
    readyFamily.mmproj_sha256 = [907_543_008, SHA];
    const models = readyFamily.models as Array<Record<string, unknown>>;
    // The extractor is what normally attaches it; simulate its output.
    models[0].mmproj = { path: 'mmproj-Qwen3.8-Flash-Next-BF16.gguf', size: 907_543_008, sha256: SHA };
    models[0].downloadBytes = 5_991_569_472 + 907_543_008;
    const catalog = normalizeStrataCatalog(raw);
    const ready = catalog?.families.find((family) => family.id === 'nvfp4')?.models[0];
    expect(ready?.mmproj?.path).toBe('mmproj-Qwen3.8-Flash-Next-BF16.gguf');
    expect(ready?.mmproj?.sha256).toBe(SHA);
  });

  test('the ANCHOR and the machine requirements are resolved by the reader', () => {
    const catalog = normalizeStrataCatalog(payload());
    // A ready-made pack has no GGUF of its own: its dense half anchors the row,
    // and the route + the console read the same field (no drift twin).
    const ready = catalog?.families.find((family) => family.id === 'nvfp4')?.models[0];
    expect(ready?.anchor).toBe('qwen-nvfp4-gptq-dense.gguf');
    // Everything else anchors shard 1.
    const packed = catalog?.families.find((family) => family.id === 'unsloth')?.models[0];
    expect(packed?.anchor).toBe('UD-Q4_K_XL/q-00001-of-00002.gguf');

    // `requires` is passed through as the machine vocabulary it is; a malformed
    // token is dropped rather than rendered as a requirement nobody can meet.
    const raw = payload();
    const families = raw.families as Array<Record<string, unknown>>;
    const models = ((families.find((family) => family.id === 'nvfp4') as Record<string, unknown>).models) as Array<Record<string, unknown>>;
    models[0].requires = ['nvidia', 'not a token'];
    const gated = normalizeStrataCatalog(raw)?.families.find((family) => family.id === 'nvfp4')?.models[0];
    expect(gated?.requires).toEqual(['nvidia']);
  });

  test('a payload without families is null, never an empty tab', () => {
    expect(normalizeStrataCatalog(null)).toBeNull();
    expect(normalizeStrataCatalog({})).toBeNull();
    expect(normalizeStrataCatalog({ families: [] })).toBeNull();
  });
});

/**
 * The read window: the extraction SPAWNS the bundle's interpreter, so a cache
 * miss is seconds. The console reads with this host's numbers while a launch /
 * pack resolves a model's family with none — the two must not evict each other.
 */
describe('the catalog read window', () => {
  const roots: string[] = [];

  const bundleRoot = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-catalog-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'setup.py'), '# fixture\n', 'utf8');
    fs.writeFileSync(path.join(root, 'VERSION'), '0.1.63\n', 'utf8');
    return root;
  };

  const line = (fit: string): string =>
    `noise\n${SENTINEL}${JSON.stringify({
      version: '0.1.63',
      families: [{
        id: 'unsloth',
        title: 'Qwen',
        layout: { kind: 'gguf-pack' },
        models: [{
          id: 'UD-Q4_K_XL',
          about: fit,
          repo: 'unsloth/Qwen-GGUF',
          files: [{ path: 'UD-Q4_K_XL/q-00001-of-00001.gguf', size: 10, sha256: SHA }],
          fit,
        }],
      }],
    })}\n`;

  afterEach(() => {
    setCatalogExtractorForTests(undefined);
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  test('a machine-free read does not evict the console answer', () => {
    const root = bundleRoot();
    const calls: number[] = [];
    setCatalogExtractorForTests((input) => {
      calls.push(input.ramGb);
      return line(input.ramGb > 0 ? 'fits' : 'unknown');
    });
    const consoleRead = () => readStrataCatalog({ root, python: 'python', machine: { ramGb: 64, vramGb: 12 } });
    const familyRead = () => readStrataCatalog({ root, python: 'python' });

    expect(consoleRead()?.families[0].models[0].fit).toBe('fits');
    // The launch / pack path asks without machine facts; its own answer is
    // machine-free, and the console's cached answer must survive it.
    expect(familyRead()?.families[0].models[0].fit).toBe('unknown');
    expect(consoleRead()?.families[0].models[0].fit).toBe('fits');
    expect(calls).toEqual([64, 0]);
  });

  test('a vendor release re-reads, a repeat read does not', () => {
    const root = bundleRoot();
    let calls = 0;
    setCatalogExtractorForTests(() => {
      calls += 1;
      return line('fits');
    });
    expect(readStrataCatalog({ root, python: 'python' })?.version).toBe('0.1.63');
    expect(readStrataCatalog({ root, python: 'python' })?.version).toBe('0.1.63');
    expect(calls).toBe(1);
    // A release rewrites the bundle's own files; the signature is the clock.
    const stamp = new Date(Date.now() + 5_000);
    fs.writeFileSync(path.join(root, 'setup.py'), '# fixture v2\n', 'utf8');
    fs.utimesSync(path.join(root, 'setup.py'), stamp, stamp);
    expect(readStrataCatalog({ root, python: 'python' })?.version).toBe('0.1.63');
    expect(calls).toBe(2);
  });

  test('a failed extraction is retried after the window, not cached forever', () => {
    const root = bundleRoot();
    let calls = 0;
    let healthy = false;
    setCatalogExtractorForTests(() => {
      calls += 1;
      return healthy ? line('fits') : null;
    });
    // Two reads inside the window share the failure: a broken bundle must not
    // spawn a doomed interpreter on every poll.
    expect(readStrataCatalog({ root, python: 'python' })).toBeNull();
    expect(readStrataCatalog({ root, python: 'python' })).toBeNull();
    expect(calls).toBe(1);
    // Past the window a transient failure (a 60 s extraction timing out under
    // load) must heal itself — otherwise the engine shows "no catalog" until
    // the operator reinstalls it.
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      healthy = true;
      expect(readStrataCatalog({ root, python: 'python' })?.version).toBe('0.1.63');
      expect(calls).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test('a SUCCESS is never re-read while the bundle is unchanged', () => {
    const root = bundleRoot();
    let calls = 0;
    setCatalogExtractorForTests(() => {
      calls += 1;
      return line('fits');
    });
    const realNow = Date.now;
    Date.now = () => realNow() + 3_600_000;
    try {
      expect(readStrataCatalog({ root, python: 'python' })?.version).toBe('0.1.63');
      expect(calls).toBe(1);
    } finally {
      Date.now = realNow;
    }
  });

  test('no bundle on disk is null without running anything', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-empty-'));
    roots.push(root);
    let calls = 0;
    setCatalogExtractorForTests(() => {
      calls += 1;
      return line('fits');
    });
    expect(readStrataCatalog({ root, python: 'python' })).toBeNull();
    expect(calls).toBe(0);
  });
});
