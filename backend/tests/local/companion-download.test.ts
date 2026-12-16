/**
 * `downloadHfCompanions` — the extra files downloaded ALONE (the market's
 * footer button): no weights, no registry row, and the bytes land where a
 * later weights install fetches them so that install reuses them.
 *
 * Only refusals and the verified-mark short-circuit are exercised here; a
 * happy path would dial the Hub, which these tests never do.
 */
import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { companionLocalStates, downloadHfCompanions, INSTALL_DISK_MARGIN_BYTES, modelsRoot, readInstalledModels, freeDiskBytes } from '../../src/local/model-store.js';

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

beforeEach(() => {
  // The sandbox registry is shared across test FILES in one process; these
  // cases assert absolute row counts, so they start from an empty registry.
  const file = path.join(modelsRoot(), 'installed.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
});

describe('downloadHfCompanions refusals', () => {
  test('an empty selection is refused before any byte moves', async () => {
    const result = await downloadHfCompanions({ repo: 'owner/repo', companions: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid-file');
    expect(result.error).toContain('no companion files');
  });

  test('traversal paths and bad repo ids are refused', async () => {
    const badPath = await downloadHfCompanions({ repo: 'owner/repo', companions: [{ path: '../escape.gguf' }] });
    expect(badPath.ok).toBe(false);
    if (!badPath.ok) expect(badPath.code).toBe('invalid-file');

    const badRepo = await downloadHfCompanions({ repo: 'not a repo', companions: [{ path: 'mmproj-a.gguf' }] });
    expect(badRepo.ok).toBe(false);
    if (!badRepo.ok) expect(badRepo.code).toBe('invalid-model');
  });

  test('the disk guard runs before staging and leaves nothing behind', async () => {
    const free = freeDiskBytes(modelsRoot());
    if (free == null) return; // platform cannot answer: the guard is skipped
    const result = await downloadHfCompanions({
      repo: 'owner/toobig-extras',
      companions: [{ path: 'mmproj-huge.gguf', size: free + INSTALL_DISK_MARGIN_BYTES + 1, role: 'projector' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('insufficient-disk');
    expect(fs.existsSync(path.join(modelsRoot(), 'owner', 'toobig-extras'))).toBe(false);
  });
});

describe('companionLocalStates', () => {
  test('a proven file answers downloaded, everything else does not', () => {
    const bytes = Buffer.from('GGUF-local-state-fixture');
    const digest = sha256(bytes);
    const dir = path.join(modelsRoot(), 'owner', 'state-repo');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mmproj-state.gguf');
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(`${file}.sha256`, `${digest}\n`);
    fs.writeFileSync(path.join(dir, 'mmproj-unmarked.gguf'), bytes);
    fs.writeFileSync(path.join(dir, 'mmproj-wrong-size.gguf'), bytes.subarray(0, 4));

    const states = companionLocalStates('owner/state-repo', [
      { path: 'mmproj-state.gguf', size: bytes.length, sha256: digest },
      { path: 'mmproj-unmarked.gguf', size: bytes.length, sha256: digest },
      { path: 'mmproj-unmarked.gguf', size: bytes.length },
      { path: 'mmproj-wrong-size.gguf', size: bytes.length, sha256: digest },
      { path: 'mmproj-absent.gguf', size: bytes.length, sha256: digest },
      { path: 'mmproj-state.gguf' },
    ]);
    expect(states.map((state) => state.downloaded)).toEqual([true, false, true, false, false, false]);
    expect(states.map((state) => state.path)).toEqual([
      'mmproj-state.gguf',
      'mmproj-unmarked.gguf',
      'mmproj-unmarked.gguf',
      'mmproj-wrong-size.gguf',
      'mmproj-absent.gguf',
      'mmproj-state.gguf',
    ]);
  });
});

describe('downloadHfCompanions verified reuse', () => {
  test('a file already proven on disk is reused and NO registry row is written', async () => {
    const bytes = Buffer.from('GGUF-companion-bytes-fixture');
    const digest = sha256(bytes);
    const dir = path.join(modelsRoot(), 'owner', 'reuse-repo');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mmproj-reuse.gguf');
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(`${file}.sha256`, `${digest}\n`);

    const result = await downloadHfCompanions({
      repo: 'owner/reuse-repo',
      companions: [{ path: 'mmproj-reuse.gguf', size: bytes.length, sha256: digest }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.path).toBe('owner/reuse-repo/mmproj-reuse.gguf');
    expect(result.files[0]?.size).toBe(bytes.length);
    // No transfer happened: the result says so, which the console turns into
    // an "already on disk" answer instead of a download report.
    expect(result.files[0]?.skipped).toBe(true);
    // A companion has no row of its own: it belongs to the model that owns it.
    expect(readInstalledModels()['owner/reuse-repo/mmproj-reuse.gguf']).toBeUndefined();
    expect(Object.keys(readInstalledModels())).toHaveLength(0);
  });
});
