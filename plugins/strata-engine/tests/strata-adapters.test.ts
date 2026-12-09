/**
 * The Strata layout-adapter table (ADR-0045 §6–§8).
 *
 * One engine id serves four load mechanisms, and the run parameters differ per
 * mechanism: a shape family may take no `--kv`, only a family with a sidecar has
 * a drafting choice, an own-path family drafts from its own file. The runtime
 * answers through its ADAPTER, so these tests pin the table — kind dispatch plus
 * the capability/field answer the run form renders — instead of the one global
 * form that used to offer dead controls.
 */
import './sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from '../test-boot.js';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { EngineCatalog } from '../../../backend/src/local/engine-runtime.js';
import {
  STRATA_ADAPTERS,
  STRATA_RUNTIME,
  acceptsFor,
  adapterFor,
  fieldsFor,
  layoutKindFor,
  normalizeStrataProfile,
  setStrataCatalogForTests,
} from '../src/index.js';

const sha = (c: string) => c.repeat(64);

function catalog(): EngineCatalog {
  return {
    families: [
      {
        id: 'q4-lite',
        title: 'Q4-lite line',
        by: 'vendor',
        about: '',
        layout: {
          kind: 'shape-pack',
          roles: ['pack', 'ple'],
          component: 'strata-q4-lite',
          flags: { model: '--native', ple: '--ple-gguf', ctx: '--max-context', kv: true },
        },
        models: [
          { id: 'lite', about: '', repo: 'vendor/q4', downloadBytes: 1, files: [{ path: 'pack/Lite.strata', size: 1, sha256: sha('a'), role: 'pack' }] },
        ],
      },
      {
        id: 'hy4',
        title: 'Hy4 line',
        by: 'vendor',
        about: '',
        layout: {
          kind: 'shape-pack',
          roles: ['pack', 'ple', 'vision', 'mtp'],
          component: 'strata-hy4',
          flags: { model: '--native', ple: '--engram', ctx: '--max-context', mtp: '--mtp', spec: '--spec', vision: '--vision' },
          mtpSpec: 2,
        },
        models: [
          { id: 'hy4', about: '', repo: 'vendor/hy4', downloadBytes: 1, files: [{ path: 'pack/Hy4.strata', size: 1, sha256: sha('b'), role: 'pack' }] },
        ],
      },
      {
        id: 'own-path',
        title: 'Own-path line',
        by: 'vendor',
        about: '',
        layout: { kind: 'gguf-inplace', arch: 'qwen35moe', mtp: 3 },
        models: [
          { id: 'native', about: '', repo: 'vendor/own', downloadBytes: 1, files: [{ path: 'Own-Q4_K_XL.gguf', size: 1, sha256: sha('c') }] },
        ],
      },
      {
        id: 'packed',
        title: 'Packed line',
        by: 'vendor',
        about: '',
        layout: { kind: 'gguf-pack' },
        models: [
          { id: 'iq2', about: '', repo: 'vendor/packed', downloadBytes: 1, files: [{ path: 'Packed-IQ2_XS-00001-of-00002.gguf', size: 1, sha256: sha('d') }] },
        ],
      },
    ],
  };
}

afterEach(() => setStrataCatalogForTests(undefined));

beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

describe('strata adapter table', () => {
  test('every layout kind has exactly one adapter, and the table answers by kind', () => {
    expect(Object.keys(STRATA_ADAPTERS).sort()).toEqual(['gguf-inplace', 'gguf-pack', 'ready-pack', 'shape-pack']);
    for (const [kind, adapter] of Object.entries(STRATA_ADAPTERS)) expect(adapter.kind).toBe(kind as never);
    expect(adapterFor('shape-pack')).toBe(STRATA_ADAPTERS['shape-pack']);
    expect(adapterFor('gguf-pack')).toBe(STRATA_ADAPTERS['gguf-pack']);
  });

  test('no family means the default packed mechanism', () => {
    expect(layoutKindFor(undefined)).toBe('gguf-pack');
    expect(acceptsFor({ modelPath: 'D:\\models\\unknown.gguf' }).kv).toBe(false);
  });
});

describe('per-model capability truth', () => {
  test('a shape family without a vision role declines the shared kv switch and offers no vision or draft', () => {
    setStrataCatalogForTests(catalog());
    const accepts = acceptsFor({ modelPath: '/models/Lite.strata' });
    expect(accepts).toMatchObject({ kv: false, spec: false, vision: false });

    const fields = fieldsFor({ modelPath: '/models/Lite.strata' });
    const keys = fields.map((field) => field.key);
    expect(keys).toContain('kv');
    // No projector field: this family ships no `vision` role for one to feed.
    expect(keys).not.toContain('mmproj');
    // No drafting row: this family publishes no MTP sidecar.
    expect(keys).not.toContain('drafting');
  });

  test('a shape family with a vision role offers the SWITCH, never a projector path', () => {
    setStrataCatalogForTests(catalog());
    const accepts = acceptsFor({ modelPath: '/models/Hy4.strata' });
    expect(accepts).toMatchObject({ kv: false, spec: true, vision: true });

    const fields = fieldsFor({ modelPath: '/models/Hy4.strata' });
    const keys = fields.map((field) => field.key);
    // The role file is a pinned catalog artefact (path + digest), and this
    // engine reads nothing else: a form row for a path would be a value the
    // launch ignores (or, for a `.gguf`, one it cannot read). The switch stays.
    expect(keys).not.toContain('mmproj');
    const drafting = fields.find((field) => field.key === 'drafting');
    // `dflash2` is the general engine's drafter; this engine reads its sidecar.
    expect(drafting?.options?.map((option) => option.value)).toEqual(['mtp', 'off']);
    // No `--kv` flag on this engine, so no kv row.
    expect(keys).not.toContain('kv');
  });

  test('an own-path family has no drafter to pick: only off is offered', () => {
    setStrataCatalogForTests(catalog());
    const where = { modelPath: 'D:\\models\\renamed.gguf', meta: { ok: true, arch: 'qwen35moe' } };
    const accepts = acceptsFor({ modelPath: where.modelPath, arch: 'qwen35moe' });
    expect(accepts).toMatchObject({ kv: false, spec: true, vision: true });

    const fields = fieldsFor(where);
    const keys = fields.map((field) => field.key);
    expect(keys).toContain('mmproj');
    expect(keys).toContain('kv');
    const drafting = fields.find((field) => field.key === 'drafting');
    expect(drafting?.options?.map((option) => option.value)).toEqual(['off']);
  });

  test('a packed family keeps the full drafter ladder', () => {
    setStrataCatalogForTests(catalog());
    const fields = fieldsFor({ modelPath: 'D:\\models\\Packed-IQ2_XS-00001-of-00002.gguf' });
    const drafting = fields.find((field) => field.key === 'drafting');
    expect(drafting?.options?.map((option) => option.value)).toEqual(['mtp', 'dflash2', 'off']);
  });

  test('every field the run form offers is one the profile can keep', () => {
    // The form (`fieldsFor`) and the writer (`normalizeStrataProfile`) are two
    // spellings of ONE set. A key the form renders but normalize drops is a
    // control the operator can set and the launch never sees — the dead-setting
    // class this table exists to prevent, one layer down.
    setStrataCatalogForTests(catalog());
    const samples: Record<string, unknown> = {
      drafting: 'off',
      mmproj: 'D:\\models\\projector.mmproj',
      maxContext: 8192,
      kv: 'int8',
      parallel: 4,
    };
    for (const modelPath of [
      '/models/Hy4.strata',
      'D:\\models\\own-path.gguf',
      'D:\\models\\Packed-IQ2_XS-00001-of-00002.gguf',
    ]) {
      for (const field of fieldsFor({ modelPath })) {
        expect(samples, `no sample value for field '${field.key}'`).toHaveProperty(field.key);
        const normalized = normalizeStrataProfile({ [field.key]: samples[field.key] });
        expect(normalized.ok).toBe(true);
        if (!normalized.ok) continue;
        expect(
          (normalized.profile as Record<string, unknown>)[field.key],
          `'${field.key}' is offered for ${modelPath} but dropped by normalize`,
        ).toBe(samples[field.key]);
      }
    }
  });

  test('the runtime answers acceptsFor with the same table as acceptsFor()', () => {
    setStrataCatalogForTests(catalog());
    const input = { modelPath: '/models/Lite.strata', meta: null, profile: undefined };
    expect(STRATA_RUNTIME.acceptsFor?.(input)).toEqual(acceptsFor({ modelPath: input.modelPath }));
  });
});
