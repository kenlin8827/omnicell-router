/**
 * Fresh-machine install seams (ADR-0045 §14).
 *
 * Two things a brand-new environment hits that a developer machine never does:
 *
 * 1. The vendor's front-end archive may be wrapped in ONE top-level folder
 *    (`strata-terminal-0.1.69/…` — their own installer hoists exactly that
 *    case), and nothing downstream looks one level down: the runtime checks
 *    `serve/server.py` at the root of `<ocrHome>/engines/strata/runtime`.
 * 2. A catalog install can be larger than the volume. Refusing after 90% of a
 *    129 GB transfer wastes the operator's evening and fills the disk.
 */
import '../helpers/sandbox-home.js';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { hoistSingleRoot, installEngine } from '../../src/local/install.js';
import { downloadCatalogModel, downloadHfModel, downloadHfModelGroup, freeDiskBytes, INSTALL_DISK_MARGIN_BYTES, modelsRoot } from '../../src/local/model-store.js';
import { installedEnginesFor } from '../../src/local/engines.js';

let resolveStrataLayout: typeof import('../../../plugins/strata-engine/src/index.js').resolveStrataLayout;
let strataRuntimeDir: typeof import('../../../plugins/strata-engine/src/index.js').strataRuntimeDir;
let setStrataPackagesForTests: typeof import('../../../plugins/strata-engine/src/strata-assets.js').setStrataPackagesForTests = () => {};

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-fresh-'));
}

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  if (!strataPluginAvailable()) return;
  ({ resolveStrataLayout, strataRuntimeDir } = await import('../../../plugins/strata-engine/src/index.js'));
  ({ setStrataPackagesForTests } = await import('../../../plugins/strata-engine/src/strata-assets.js'));
});
afterAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
});

describe('hoistSingleRoot', () => {
  test('unwraps a bundle stored under one top-level folder', () => {
    const dest = scratch();
    fs.mkdirSync(path.join(dest, 'strata-terminal-0.1.69', 'serve'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'strata-terminal-0.1.69', 'serve', 'server.py'), '');
    fs.writeFileSync(path.join(dest, 'strata-terminal-0.1.69', 'setup.py'), '');
    hoistSingleRoot(dest);
    expect(fs.existsSync(path.join(dest, 'serve', 'server.py'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'setup.py'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'strata-terminal-0.1.69'))).toBe(false);
  });

  test('leaves a bundle that is already rooted at the destination alone', () => {
    const dest = scratch();
    fs.mkdirSync(path.join(dest, 'serve'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'serve', 'server.py'), '');
    hoistSingleRoot(dest);
    expect(fs.existsSync(path.join(dest, 'serve', 'server.py'))).toBe(true);
  });

  test('never hoists a lone directory that is not a bundle', () => {
    const dest = scratch();
    fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'bin', 'strata.exe'), '');
    hoistSingleRoot(dest);
    expect(fs.existsSync(path.join(dest, 'bin', 'strata.exe'))).toBe(true);
  });

  test('ignores a destination with several entries', () => {
    const dest = scratch();
    fs.mkdirSync(path.join(dest, 'a', 'serve'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'b.txt'), '');
    hoistSingleRoot(dest);
    expect(fs.existsSync(path.join(dest, 'a', 'serve'))).toBe(true);
  });
});

describe('the disk guard before a catalog transfer', () => {
  test('freeDiskBytes answers for a directory that does not exist yet', () => {
    const free = freeDiskBytes(path.join(modelsRoot(), 'not', 'created', 'yet'));
    expect(typeof free).toBe('number');
    expect(free).toBeGreaterThan(0);
  });

  test('a size larger than the volume is refused before any byte moves', async () => {
    const free = freeDiskBytes(modelsRoot());
    if (free == null) return; // platform cannot answer: the guard is skipped
    const result = await downloadCatalogModel({
      repo: 'owner/too-big',
      files: [{ path: 'huge.gguf', size: free + INSTALL_DISK_MARGIN_BYTES + 1 }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('insufficient-disk');
    expect(result.error).toContain('free');
    // Same unit as the console's `fmtGiB`: a decimal-GB figure here read as
    // "needs 130 GB" next to a 119.9 GiB row and looked like a false alarm.
    // The message must also name the file count so a multi-shard install is
    // never mistaken for the size of the shard-1 file on the Hub page.
    expect(result.error).toContain('GiB');
    expect(result.error).not.toMatch(/\bGB\b/);
    expect(result.error).toContain('1 files');
    expect(result.error).toContain('1 GiB headroom');
    // Nothing was staged: a refusal must not leave a `.part` behind.
    expect(fs.existsSync(path.join(modelsRoot(), 'owner', 'too-big'))).toBe(false);
  });

  test('the HF single-file path uses the same guard before any byte moves', async () => {
    const free = freeDiskBytes(modelsRoot());
    if (free == null) return;
    const result = await downloadHfModel({
      repo: 'owner/hf-too-big',
      filename: 'huge.gguf',
      size: free + INSTALL_DISK_MARGIN_BYTES + 1,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('insufficient-disk');
    expect(result.error).toContain('GiB');
    expect(result.error).not.toMatch(/\bGB\b/);
    expect(result.error).toContain('1 files');
    expect(result.error).toContain('1 GiB headroom');
    expect(fs.existsSync(path.join(modelsRoot(), 'owner', 'hf-too-big'))).toBe(false);
  });

  test('the HF shard group is checked as a whole, not shard by shard', async () => {
    const free = freeDiskBytes(modelsRoot());
    if (free == null) return;
    // Each shard fits on its own; only the SUM overflows the volume. Guarding
    // per part would let this through and fill the disk mid-group.
    const each = Math.floor((free + INSTALL_DISK_MARGIN_BYTES) / 2);
    const result = await downloadHfModelGroup({
      repo: 'owner/hf-shards-too-big',
      parts: [
        { path: 'group-00001-of-00002.gguf', size: each },
        { path: 'group-00002-of-00002.gguf', size: each },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('insufficient-disk');
    expect(result.error).toContain('2 files');
    expect(result.error).toContain('GiB');
    expect(result.error).not.toMatch(/\bGB\b/);
    expect(fs.existsSync(path.join(modelsRoot(), 'owner', 'hf-shards-too-big'))).toBe(false);
  });
});

/* ------------------------------------------------------------------------- *
 * A whole engine install from a release, against a stubbed network. This is
 * the fresh-machine path: nothing is on disk, the release names the assets,
 * and the control bundle has to end up rooted where the runtime looks for it.
 * ------------------------------------------------------------------------- */

const BLOCK = 512;

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function tarEntry(name: string, data: string): Buffer {
  const bytes = Buffer.from(data);
  const padded = bytes.length + ((BLOCK - (bytes.length % BLOCK)) % BLOCK);
  return Buffer.concat([tarHeader(name, bytes.length), bytes, Buffer.alloc(padded - bytes.length)]);
}

function tarGz(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]));
}

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  setStrataPackagesForTests(null);
});

describe.skipIf(!strataPluginAvailable())('a fresh machine installs an engine and its front-end from one release', () => {
  test('the control bundle lands rooted at serve/server.py even when wrapped', async () => {
    const isWin = process.platform === 'win32';
    const osTag = isWin ? 'windows-x86_64' : process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64';
    const targetId = isWin ? 'cuda13' : 'cuda12';
    const assetTail = isWin ? 'cuda-cuda13' : 'cuda12-noavx2-experimental';
    const version = '0.1.70';
    const engineAsset = `strata-engine-${version}-${osTag}-${assetTail}.tar.gz`;

    const engineArchive = tarGz([
      tarEntry(isWin ? 'strata.exe' : 'strata', 'binary'),
      tarEntry('BUILD.json', '{}'),
    ]);
    // The vendor's terminal-era archives are wrap root in ONE folder; the
    // gateway must hoist it or `serve/server.py` is never found.
    const wrapper = `strata-control-${version}`;
    const controlFiles: Record<string, Uint8Array> = {
      [`${wrapper}/BUNDLE.json`]: new TextEncoder().encode('{"component":"strata-control"}'),
      [`${wrapper}/setup.py`]: new Uint8Array(),
      [`${wrapper}/serve/server.py`]: new Uint8Array(),
      [`${wrapper}/tools/mtp_fetch.py`]: new Uint8Array(),
      [`${wrapper}/${isWin ? 'python/python.exe' : 'python/bin/python3'}`]: new Uint8Array(),
    };
    // Windows ships the front-end as a ZIP (the vendor's own installer unpacks
    // it with bsdtar); every other platform gets a tar.gz.
    const controlAsset = `strata-control-${version}-${osTag}.${isWin ? 'zip' : 'tar.gz'}`;
    const controlArchive: Uint8Array = isWin
      ? zipSync(controlFiles)
      : tarGz(Object.entries(controlFiles).map(([name, bytes]) => {
          const padded = bytes.length + ((BLOCK - (bytes.length % BLOCK)) % BLOCK);
          return Buffer.concat([tarHeader(name, bytes.length), Buffer.from(bytes), Buffer.alloc(padded - bytes.length)]);
        }));

    // The pinned table keeps the engine archive on the release that built it
    // (v0.2.22) while the app release itself (v0.2.23) carries only the
    // front-end. The installer must use each row's own URL, never
    // releases/download/<app tag>. The two tags MUST differ: matching tags
    // would make that bug invisible. The rows carry the digest of the bytes
    // this test serves, so the verification step is exercised too.
    const appVersion = '0.2.23';
    const engineTag = 'v0.2.22';
    const engineUrl = `https://github.com/Niko1221/Strata/releases/download/${engineTag}/${engineAsset}`;
    const controlUrl = `https://github.com/Niko1221/Strata/releases/download/v${appVersion}/${controlAsset}`;
    const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    setStrataPackagesForTests([
      {
        kind: 'engine', version, tag: engineTag, asset: engineAsset, platform: osTag, variant: assetTail,
        size: engineArchive.length, sha256: digest(engineArchive),
      },
      {
        kind: 'control', version, tag: `v${appVersion}`, asset: controlAsset, platform: osTag, variant: '',
        size: controlArchive.length, sha256: digest(controlArchive),
      },
    ]);
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url === engineUrl) {
        return new Response(engineArchive, { status: 200, headers: { 'content-length': String(engineArchive.length) } });
      }
      if (url === controlUrl) {
        return new Response(controlArchive, { status: 200, headers: { 'content-length': String(controlArchive.length) } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const result = await installEngine({ engineId: 'strata', target: targetId });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(requested).toContain(engineUrl);
    expect(requested).toContain(controlUrl);
    expect(result.installed.version).toBe(version);
    expect(result.installed.binaries.length).toBeGreaterThan(0);

    // The runtime the launch needs is exactly where the gateway looks.
    const runtime = strataRuntimeDir();
    expect(fs.existsSync(path.join(runtime, 'serve', 'server.py'))).toBe(true);
    expect(fs.existsSync(path.join(runtime, 'setup.py'))).toBe(true);
    expect(fs.existsSync(path.join(runtime, wrapper))).toBe(false);
    expect(installedEnginesFor('strata')).toHaveLength(1);

    // And a launch resolves its workspace + interpreter from that tree.
    const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-fresh-model-'));
    const model = path.join(modelDir, 'model.gguf');
    fs.writeFileSync(model, '');
    const layout = resolveStrataLayout({ modelPath: model, profile: { drafting: 'off' } });
    // The fixture model has no pack, so the layout refuses the PACK — but the
    // refusal must name a pack, never a missing front-end: the workspace and
    // interpreter resolved.
    expect(layout.ok).toBe(false);
    if (layout.ok) return;
    expect(layout.reason).not.toContain('serve/server.py');
    expect(layout.reason).toContain('pack');
  });
});
