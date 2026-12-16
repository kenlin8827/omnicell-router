/**
 * The content index behind `downloadCatalogModel` (ADR-0045 §14).
 *
 * An engine catalog routinely pins ONE file into several models — Strata's two
 * NVFP4 repositories share a 51 GB n-gram table and a 1.3 GB embedding — and
 * the vendor links them instead of downloading twice. Without the index the
 * second size costs another 52 GB of disk for bytes that are already on it.
 *
 * What is pinned here: a second install of the same digest performs NO transfer,
 * the bytes are really there, and a digest the index has never seen still
 * downloads (the index is an optimisation, never a source of truth).
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { downloadCatalogModel, modelsRoot } from '../../src/local/model-store.js';

const PAYLOAD = new TextEncoder().encode('omnicell-router content index payload');
const SHA = new Bun.CryptoHasher('sha256').update(PAYLOAD).digest('hex');

const realFetch = globalThis.fetch;
let requests = 0;

function stubFetch(bytes: Uint8Array): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests += 1;
    void input;
    return new Response(bytes, {
      status: 200,
      headers: { 'content-length': String(bytes.byteLength), 'content-type': 'application/octet-stream' },
    });
  }) as typeof fetch;
}

beforeEach(() => {
  requests = 0;
  stubFetch(PAYLOAD);
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('catalog content index (shared files across models)', () => {
  test('the same digest under a second repo is linked, not downloaded', async () => {
    const first = await downloadCatalogModel({
      repo: 'owner/first-pack',
      files: [{ path: 'ple-fp8.gguf', size: PAYLOAD.byteLength, sha256: SHA }],
    });
    expect(first.ok).toBe(true);
    expect(requests).toBe(1);

    const second = await downloadCatalogModel({
      repo: 'owner/second-pack',
      files: [{ path: 'ple-fp8.gguf', size: PAYLOAD.byteLength, sha256: SHA }],
    });
    expect(second.ok).toBe(true);
    // The whole point: no second transfer of the same bytes.
    expect(requests).toBe(1);
    if (!first.ok || !second.ok) return;
    expect(first.installed.filePath).not.toBe(second.installed.filePath);
    for (const row of [first.installed, second.installed]) {
      expect(fs.readFileSync(row.filePath)).toEqual(Buffer.from(PAYLOAD));
    }
  });

  test('an anchor that is not one of the pinned files is refused, not replaced', async () => {
    // The anchor IS the launch argument (`--native` / `--pack`). Falling back to
    // `files[0]` would hand the engine a different file than the catalog chose.
    requests = 0;
    const result = await downloadCatalogModel({
      repo: 'owner/bad-anchor',
      anchor: 'missing.gguf',
      files: [{ path: 'present.gguf', size: 10, sha256: 'c'.repeat(64) }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid-file');
    expect(result.error).toContain('missing.gguf');
    // Refused before any transfer started.
    expect(requests).toBe(0);
  });

  test('a digest with no index entry still downloads', async () => {
    const other = new TextEncoder().encode('a different weight file');
    const sha = new Bun.CryptoHasher('sha256').update(other).digest('hex');
    stubFetch(other);
    const result = await downloadCatalogModel({
      repo: 'owner/third-pack',
      files: [{ path: 'dense.gguf', size: other.byteLength, sha256: sha }],
    });
    expect(result.ok).toBe(true);
    expect(requests).toBe(1);
  });

  test('a stale index entry (file deleted) falls back to the network', async () => {
    const payload = new TextEncoder().encode('evicted bytes');
    const sha = new Bun.CryptoHasher('sha256').update(payload).digest('hex');
    stubFetch(payload);
    const first = await downloadCatalogModel({
      repo: 'owner/evict-me',
      files: [{ path: 'w.bin', size: payload.byteLength, sha256: sha }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // The operator removed the model by hand: the bytes are gone, the index row
    // is not. The next install must re-fetch instead of linking a ghost.
    fs.rmSync(path.dirname(first.installed.filePath), { recursive: true, force: true });
    requests = 0;
    const again = await downloadCatalogModel({
      repo: 'owner/evict-me-2',
      files: [{ path: 'w.bin', size: payload.byteLength, sha256: sha }],
    });
    expect(again.ok).toBe(true);
    expect(requests).toBe(1);
    // The index lives beside the models, never inside the vendor tree.
    expect(fs.existsSync(path.join(modelsRoot(), 'catalog-files.json'))).toBe(true);
  });

  test('a same-size file with no verification mark is NOT trusted', async () => {
    // Size alone used to be enough to skip a transfer — and the skipped file was
    // then remembered in the content index and hard-linked into other models as
    // "verified bytes". A corrupted or foreign file of the right length must be
    // replaced instead of propagated.
    const bytes = new TextEncoder().encode('the real weights');
    const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    stubFetch(bytes);
    const first = await downloadCatalogModel({
      repo: 'owner/tamper',
      files: [{ path: 'w.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // Overwrite with a same-length impostor AND drop the proof.
    fs.writeFileSync(first.installed.filePath, Buffer.alloc(bytes.byteLength, 0x7a));
    fs.rmSync(`${first.installed.filePath}.sha256`, { force: true });

    requests = 0;
    const again = await downloadCatalogModel({
      repo: 'owner/tamper',
      files: [{ path: 'w.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(again.ok).toBe(true);
    // The transfer happened and the bytes are the real ones again.
    expect(requests).toBe(1);
    expect(fs.readFileSync(again.installed.filePath)).toEqual(Buffer.from(bytes));
  });

  test('an index entry whose verification mark is gone is not trusted', async () => {
    // The index is a convenience record; the `.sha256` sidecar is the claim that
    // THIS path was verified. A file that lost its proof (restored from a backup,
    // copied in by hand) must be re-fetched, never hard-linked into another model
    // as "verified bytes".
    const bytes = new TextEncoder().encode('unproven bytes');
    const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    stubFetch(bytes);
    const first = await downloadCatalogModel({
      repo: 'owner/unproven',
      files: [{ path: 'u.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    fs.rmSync(`${first.installed.filePath}.sha256`, { force: true });

    requests = 0;
    const second = await downloadCatalogModel({
      repo: 'owner/unproven-copy',
      files: [{ path: 'u.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(second.ok).toBe(true);
    expect(requests).toBe(1);
    if (!second.ok) return;
    expect(fs.readFileSync(second.installed.filePath)).toEqual(Buffer.from(bytes));
  });

  test('a verified re-run needs no transfer at all', async () => {
    const bytes = new TextEncoder().encode('stable weights');
    const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    stubFetch(bytes);
    const first = await downloadCatalogModel({
      repo: 'owner/stable',
      files: [{ path: 'w2.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(first.ok).toBe(true);
    expect(requests).toBe(1);
    requests = 0;
    const second = await downloadCatalogModel({
      repo: 'owner/stable',
      files: [{ path: 'w2.gguf', size: bytes.byteLength, sha256: sha }],
    });
    expect(second.ok).toBe(true);
    expect(requests).toBe(0);
  });

  test('a projector pinned in another repository downloads from its own revision and is recorded', async () => {
    const weights = new TextEncoder().encode('weights payload');
    const projector = new TextEncoder().encode('projector payload');
    const sha = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
    const weightsRev = 'a'.repeat(40);
    const projectorRev = 'b'.repeat(40);
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      const bytes = url.includes('mmproj') ? projector : weights;
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
    }) as typeof fetch;
    try {
      const result = await downloadCatalogModel({
        repo: 'owner/unsloth-weights',
        revision: weightsRev,
        files: [{ path: 'UD-Q4/model.gguf', size: weights.byteLength, sha256: sha(weights) }],
        mmproj: {
          repo: 'base/projector-pack',
          revision: projectorRev,
          path: 'mmproj-BF16.gguf',
          size: projector.byteLength,
          sha256: sha(projector),
        },
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(urls).toEqual([
        expect.stringContaining(`/owner/unsloth-weights/resolve/${weightsRev}/UD-Q4/model.gguf`),
        expect.stringContaining(`/base/projector-pack/resolve/${projectorRev}/mmproj-BF16.gguf`),
      ]);
      expect(result.installed.companions).toEqual([
        { role: 'projector', repo: 'base/projector-pack', path: 'base/projector-pack/mmproj-BF16.gguf', size: projector.byteLength },
      ]);
      expect(new Set(result.installed.files)).toEqual(
        new Set(['owner/unsloth-weights/UD-Q4/model.gguf', 'base/projector-pack/mmproj-BF16.gguf']),
      );
      expect(fs.readFileSync(path.join(modelsRoot(), 'base', 'projector-pack', 'mmproj-BF16.gguf'))).toEqual(Buffer.from(projector));
    } finally {
      globalThis.fetch = realFetch;
      stubFetch(PAYLOAD);
    }
  });

  test('an invalid projector repository is refused before any transfer', async () => {
    requests = 0;
    const result = await downloadCatalogModel({
      repo: 'owner/missing-projector',
      files: [{ path: 'model.gguf', size: PAYLOAD.byteLength, sha256: SHA }],
      mmproj: { repo: 'not a repo', path: 'mmproj.gguf' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid-model');
    expect(requests).toBe(0);
  });

  test('removing a model reclaims EVERY file the install wrote', async () => {
    // A ready-made pack is not one file: the anchor is its dense GGUF, and the
    // weights it actually runs from live in `pack/` beside a PLE table and an
    // embedding. Deleting only the anchor freed 6 GB of a 128 GB install and
    // left the rest on disk with no row pointing at it — space the operator
    // could never reclaim except by hand.
    const dense = new TextEncoder().encode('dense half');
    const experts = new TextEncoder().encode('experts.bin payload');
    const ple = new TextEncoder().encode('n-gram table');
    const sha = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
    const fetchAll = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const bytes = url.endsWith('dense.gguf') ? dense : url.endsWith('experts.bin') ? experts : ple;
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
    }) as typeof fetch;
    globalThis.fetch = fetchAll;
    try {
      const result = await downloadCatalogModel({
        repo: 'owner/pack-model',
        anchor: 'dense.gguf',
        files: [
          { path: 'pack/experts.bin', size: experts.byteLength, sha256: sha(experts) },
          { path: 'dense.gguf', size: dense.byteLength, sha256: sha(dense) },
          { path: 'ple-fp8.gguf', size: ple.byteLength, sha256: sha(ple) },
        ],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The row records the whole set, not just the launch anchor, relative to
      // the models root with `/` separators.
      expect(new Set(result.installed.files)).toEqual(
        new Set([
          'owner/pack-model/pack/experts.bin',
          'owner/pack-model/dense.gguf',
          'owner/pack-model/ple-fp8.gguf',
        ])
      );
      const { removeHfModel, readInstalledModels } = await import('../../src/local/model-store.js');
      const removed = removeHfModel(result.installed.id);
      expect(removed.ok).toBe(true);
      expect(readInstalledModels()[result.installed.id]).toBeUndefined();
      // Nothing of it survives: no weight file, and the emptied `pack/` shell
      // is pruned too.
      expect(fs.existsSync(path.join(modelsRoot(), 'owner', 'pack-model'))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      stubFetch(PAYLOAD);
    }
  });
});
