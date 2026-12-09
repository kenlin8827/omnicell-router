/**
 * Catalog install lookup (ADR-0045 §5).
 *
 * A size id is a short quant label, not a key: a runtime catalog ships the
 * same `NVFP4` id for several repositories inside ONE family. The install
 * route used to `find(id)` and take the first row, so a click on a 41.7 GiB
 * Qwen4-35B-A3B NVFP4 downloaded the 119.9 GiB Qwen3.8-Flash-Next NVFP4
 * instead — the console showed one number and the disk guard reported the
 * other. `repo` must select the row, and an ambiguous id must be refused,
 * never silently resolved to the first match.
 */
import { describe, expect, test } from 'bun:test';
import { resolveCatalogModel, type EngineCatalog, type EngineCatalogFile, type EngineCatalogModel } from '../../src/local/engine-runtime.js';

const file = (name: string, size: number): EngineCatalogFile => ({ path: name, size });

const row = (id: string, repo: string, size: number): EngineCatalogModel => ({
  id,
  about: '',
  repo,
  files: [file(`${id}-00001-of-00001.gguf`, size)],
  downloadBytes: size,
});

const catalog: EngineCatalog = {
  families: [
    {
      id: 'alibaba',
      title: 'Qwen',
      by: 'Alibaba',
      about: '',
      layout: { kind: 'gguf-inplace' },
      models: [
        // The real shape: two NVFP4 rows, small one SECOND. `find()` would
        // have returned the 119.9 GiB first row for a click on the second.
        row('NVFP4', 'magnitudedev/Qwen3.8-Flash-Next-NVFP4-GGUF', 128_735_204_448),
        row('NVFP4', 'magnitudedev/Qwen4-35B-A3B-GGUF', 44_790_217_184),
        row('DFLASH', 'magnitudedev/Qwen4-35B-A3B-GGUF', 790_364_160),
      ],
    },
  ],
};

describe('resolveCatalogModel', () => {
  test('a unique id resolves without a repo (curated tables, older clients)', () => {
    const result = resolveCatalogModel(catalog, 'alibaba', 'DFLASH');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.repo).toBe('magnitudedev/Qwen4-35B-A3B-GGUF');
  });

  test('repo selects the exact row when a size id repeats', () => {
    const result = resolveCatalogModel(catalog, 'alibaba', 'NVFP4', 'magnitudedev/Qwen4-35B-A3B-GGUF');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.downloadBytes).toBe(44_790_217_184);
    expect(result.model.repo).toBe('magnitudedev/Qwen4-35B-A3B-GGUF');
  });

  test('the large sibling is still reachable by its own repo', () => {
    const result = resolveCatalogModel(catalog, 'alibaba', 'NVFP4', 'magnitudedev/Qwen3.8-Flash-Next-NVFP4-GGUF');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.downloadBytes).toBe(128_735_204_448);
  });

  test('an ambiguous id with no repo is REFUSED, never silently downgraded to the first row', () => {
    const result = resolveCatalogModel(catalog, 'alibaba', 'NVFP4');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ambiguous-model');
  });

  test('a repo that matches nothing is refused with its own reason, not the first row', () => {
    const result = resolveCatalogModel(catalog, 'alibaba', 'NVFP4', 'someone/else');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unknown-repo');
  });

  test('unknown family / unknown id keep their distinct reasons', () => {
    expect(resolveCatalogModel(catalog, 'nope', 'NVFP4')).toMatchObject({ ok: false, reason: 'unknown-family' });
    expect(resolveCatalogModel(catalog, 'alibaba', 'NOPE')).toMatchObject({ ok: false, reason: 'unknown-model' });
  });
});
