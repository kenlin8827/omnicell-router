/**
 * Shape components resolve from the pinned archive table (ADR-0045): a
 * normalized shape name + platform + variant picks ONE row, the download is
 * verified against that row's digest, and the component records itself beside
 * the general engine. The table replaced the vendor's feed, so these cases are
 * what a flaky read used to break.
 */
import './sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from '../test-boot.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { engineInstallRoot } from '../../../backend/src/local/engines.js';
import { getOcrHomeDir } from '../../../backend/src/cli/paths.js';
import {
  ensureControlBundle,
  ensureShapeComponent,
  installedShapeComponents,
  installedShapeFor,
  installedShapeLaunchRows,
  preferredShapeTarget,
  removeShapeComponent,
  shapeAssetItems,
  strataControlPackage,
} from '../src/strata-shapes.js';
import {
  STRATA_RUNTIME,
  setStrataCatalogForTests,
  strataFrontEndAsset,
  strataRuntimeDir,
  removeStrataAsset,
} from '../src/index.js';
import { setStrataPackagesForTests, type StrataPackage } from '../src/strata-assets.js';

const BLOCK = 512;

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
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

function hostTarget(): { platform: string; variant: string; target: string } {
  if (process.platform === 'win32') return { platform: 'windows-x86_64', variant: 'cuda-cuda13', target: 'cuda13' };
  if (process.platform === 'darwin') return { platform: 'macos-arm64', variant: 'metal', target: 'metal' };
  if (process.arch === 'x64') return { platform: 'linux-x86_64', variant: 'cuda-cuda12', target: 'cuda12' };
  return { platform: 'linux-aarch64', variant: 'cuda-cuda13', target: 'cuda13' };
}

const host = hostTarget();
const binaryName = process.platform === 'win32' ? 'strata.exe' : 'strata';
const archive = gzipSync(Buffer.concat([tarEntry(binaryName, 'binary'), Buffer.alloc(BLOCK * 2)]));
const asset = `strata-q4-lite-0.1.75.1-${host.platform}-${host.variant}.tar.gz`;
const assetUrl = `https://github.com/Niko1221/Strata/releases/download/v0.2.26/${asset}`;

function row(sha256: string, target: string = host.target): StrataPackage {
  return {
    kind: 'shape',
    shape: 'q4-lite',
    version: '0.1.75.1',
    tag: 'v0.2.26',
    asset,
    platform: host.platform,
    // The console's preferred target can differ from the fixture's default on
    // Windows (cuda12 is the first table row), so the variant follows the
    // target the test asks for.
    variant: target.startsWith('cuda') ? `cuda-${target}` : target,
    size: archive.length,
    sha256,
  };
}

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  setStrataPackagesForTests(null);
});

function stubFetch(): string[] {
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url === assetUrl) {
      return new Response(archive, { status: 200, headers: { 'content-length': String(archive.length) } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return requested;
}

// The archive extension drives extraction, so the fixture is a tar on every
// platform (Windows ships a zip for real; `installArchiveToDest` does not care
// about the host, only the suffix).
const controlAsset = `strata-control-0.1.75.2-${host.platform}.tar.gz`;
const controlUrl = `https://github.com/Niko1221/Strata/releases/download/v0.2.28/${controlAsset}`;
// A front-end tree is recognised by `serve/server.py`; the Python it carries is
// not needed for the install check.
const controlArchive = gzipSync(
  Buffer.concat([tarEntry('serve/server.py', 'print("front-end")'), Buffer.alloc(BLOCK * 2)]),
);

function controlRow(sha256: string): StrataPackage {
  return {
    kind: 'control',
    version: '0.1.75.2',
    tag: 'v0.2.28',
    asset: controlAsset,
    platform: host.platform,
    variant: '',
    size: controlArchive.length,
    sha256,
  };
}

beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

describe('the front-end bundle installs beside the shape engine', () => {
  test('a machine with no front-end fetches it, and a second call is a no-op', async () => {
    const digest = createHash('sha256').update(controlArchive).digest('hex');
    setStrataPackagesForTests([controlRow(digest)]);
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url === controlUrl) {
        return new Response(controlArchive, {
          status: 200,
          headers: { 'content-length': String(controlArchive.length) },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const dest = strataRuntimeDir();
    const first = await ensureControlBundle({ dest });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.fetched).toBe(true);
    expect(first.version).toBe('0.1.75.2');
    expect(requested).toEqual([controlUrl]);
    expect(fs.existsSync(path.join(dest, 'serve', 'server.py'))).toBe(true);
    // The installer CLEARS its destination before extracting, so a re-run must
    // not touch a working tree — otherwise a retried weight download wipes it.
    const second = await ensureControlBundle({ dest });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.fetched).toBe(false);
    expect(requested).toEqual([controlUrl]);
  });

  test('a host the table has no front-end for says so by name', async () => {
    setStrataPackagesForTests([]);
    const result = await ensureControlBundle({ dest: path.join(strataRuntimeDir(), '..', 'runtime-empty') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('unsupported-platform');
    expect(result.error).toContain(host.platform);
  });
});

describe('shape components resolve from the pinned table', () => {
  test('the archive spelling and the catalog component id agree', async () => {
    const digest = createHash('sha256').update(archive).digest('hex');
    setStrataPackagesForTests([row(digest)]);
    const requested = stubFetch();
    const result = await ensureShapeComponent({ component: 'strata-q4-lite', target: host.target, force: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.installed.version).toBe('0.1.75.1');
    expect(requested).toEqual([assetUrl]);
    expect(fs.existsSync(path.join(result.installed.installDir, binaryName))).toBe(true);
    expect(installedShapeComponents().has('strata-q4-lite')).toBe(true);
    expect(installedShapeFor('strata-q4-lite', host.target)?.version).toBe('0.1.75.1');
  });

  test('an installed component is a LAUNCH ROW, not an engine install record', () => {
    // Strata compiles one engine per model geometry and unpacks it beside the
    // general engine, so `installed-engines.json` has no row for it. The run
    // console and the runner read these rows instead — a shape-only machine is
    // launchable without pretending the general engine is installed.
    const rows = installedShapeLaunchRows();
    const q4 = rows.find((row) => row.component === 'strata-q4-lite');
    expect(q4?.target).toBe(host.target);
    expect(path.basename(q4?.binaries[0] ?? '')).toBe(binaryName);
  });

  test('the Strata runtime declares them as launch targets', () => {
    const rows = STRATA_RUNTIME.launchTargets?.() ?? [];
    const q4 = rows.find((row) => row.component === 'strata-q4-lite');
    expect(q4?.target).toBe(host.target);
    expect(q4?.binaries.length).toBeGreaterThan(0);
  });

  test('asked for one model, only its own geometry is answered', () => {
    // Two shape families installed must not offer each other's component: the
    // engine resolves the family from the model, exactly as the launch does.
    const catalog = STRATA_RUNTIME.catalog?.();
    const family = (catalog?.families ?? []).find(
      (item) => item.layout.kind === 'shape-pack' && item.layout.component === 'strata-q4-lite',
    );
    const file = family?.models[0]?.files[0]?.path;
    expect(file).toBeTruthy();
    const rows = STRATA_RUNTIME.launchTargets?.({ modelPath: file ?? '' }) ?? [];
    expect(rows.map((row) => row.component)).toEqual(['strata-q4-lite']);
  });

  test('a model of no shape family is offered none of them', () => {
    // A general family runs the general engine, which DOES need its install
    // record — falling back to an installed component would launch the wrong
    // geometry instead of saying the engine is missing.
    const rows = STRATA_RUNTIME.launchTargets?.({ modelPath: 'unrelated-model.gguf', arch: 'llama' }) ?? [];
    expect(rows).toEqual([]);
  });

  test('a digest that does not match the bytes refuses the install', async () => {
    setStrataPackagesForTests([row('0'.repeat(64))]);
    stubFetch();
    const result = await ensureShapeComponent({ component: 'strata-q4-lite', target: host.target, force: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('checksum-failed');
  });

  test('a component the table does not pin answers asset-missing', async () => {
    setStrataPackagesForTests([]);
    const result = await ensureShapeComponent({ component: 'strata-hy4', target: host.target });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('asset-missing');
    expect(result.error).toContain('strata-hy4');
  });
});

describe('the engines page sees, installs and removes every part (ADR-0045 §7)', () => {
  const shapesRoot = path.join(engineInstallRoot(), 'strata', 'shapes');
  const stateFile = path.join(engineInstallRoot(), 'shape-components.json');

  function resetShapes(): void {
    fs.rmSync(shapesRoot, { recursive: true, force: true });
    fs.rmSync(stateFile, { force: true });
  }

  /** Serve the control and shape archives the same way the real installer
   *  reaches them, so the install path is the production one. */
  function stubArchives(): string[] {
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const body = url === controlUrl ? controlArchive : url === assetUrl ? archive : null;
      if (!body) return new Response('not found', { status: 404 });
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
    }) as typeof fetch;
    return requested;
  }

  function writePython(workspace: string): void {
    const python = process.platform === 'win32'
      ? path.join(workspace, 'python', 'python.exe')
      : path.join(workspace, 'python', 'bin', 'python3');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');
  }

  test('a pinned component is offered before anything is on disk', () => {
    resetShapes();
    const target = preferredShapeTarget() ?? host.target;
    const digest = createHash('sha256').update(archive).digest('hex');
    setStrataPackagesForTests([row(digest, target)]);
    const item = shapeAssetItems().find((entry) => entry.id === 'shape:strata-q4-lite');
    // The table decides what this host can install, so the row is actionable
    // before the first download — that is what makes the card's Install button
    // possible at all.
    expect(item?.offered?.version).toBe('0.1.75.1');
    expect(item?.offered?.target).toBe(target);
    expect(item?.offered?.bytes).toBe(archive.length);
    expect(item?.installed).toBeUndefined();
  });

  test('an installed component reports version, target and directory', async () => {
    const target = preferredShapeTarget() ?? host.target;
    const digest = createHash('sha256').update(archive).digest('hex');
    setStrataPackagesForTests([row(digest, target)]);
    stubArchives();
    const installed = await ensureShapeComponent({ component: 'strata-q4-lite', target, force: true });
    expect(installed.ok).toBe(true);
    const item = shapeAssetItems().find((entry) => entry.id === 'shape:strata-q4-lite');
    expect(item?.installed?.version).toBe('0.1.75.1');
    expect(item?.installed?.target).toBe(target);
    // Unpacked by the gateway, so the console may offer reinstall and remove.
    expect(item?.installed?.managed).toBe(true);
    expect(fs.existsSync(item!.installed!.installDir)).toBe(true);
    // Installing is a declared asset, not a hidden side effect of the table.
    const again = await STRATA_RUNTIME.installAsset?.('shape:strata-q4-lite', {});
    expect(again).toEqual({ ok: true, fetched: true });
  });

  test('the encoder row follows the PROGRAM a component ships', async () => {
    const target = preferredShapeTarget() ?? host.target;
    const digest = createHash('sha256').update(archive).digest('hex');
    setStrataPackagesForTests([row(digest, target)]);
    stubFetch();
    const installed = await ensureShapeComponent({ component: 'strata-q4-lite', target, force: true });
    expect(installed.ok).toBe(true);

    // With no catalog loaded, no family claims a `vision` role, so a flagged
    // row would be noise the operator can never act on.
    setStrataCatalogForTests(null);
    const quiet = STRATA_RUNTIME.assets!().find((entry) => entry.id === 'shape:strata-q4-lite');
    expect(quiet?.missing).toBeUndefined();

    // The fixture's component ships the generic `strata` program (on macOS
    // q4-lite does exactly that: its `.strata` tiers are converted for Metal,
    // and the reader is the config's `vision` block). That program spawns the
    // sibling encoder, so a vision family's row names it and Reinstall restores
    // it.
    setStrataCatalogForTests({
      families: [
        {
          id: 'q4',
          title: 'Q4-lite line',
          by: 'vendor',
          about: '',
          layout: { kind: 'shape-pack', roles: ['pack', 'vision'], component: 'strata-q4-lite' },
          models: [],
        },
      ],
    } as never);
    const general = STRATA_RUNTIME.assets!().find((entry) => entry.id === 'shape:strata-q4-lite');
    expect(general?.missing).toEqual([process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision']);

    // A geometry-named binary (`strata-hy4`, `-inkling`, `-ling32`) reads the
    // projector ITSELF (`--vision <file>`) and ships no encoder at all — a
    // reinstall cannot create one, so flagging it would be an amber row with no
    // cure.
    const ownName = process.platform === 'win32' ? 'strata-hy4.exe' : 'strata-hy4';
    const hy4Archive = gzipSync(Buffer.concat([tarEntry(ownName, 'binary'), Buffer.alloc(BLOCK * 2)]));
    const hy4Asset = `strata-hy4-0.1.67-${host.platform}-${target.startsWith('cuda') ? `cuda-${target}` : target}.tar.gz`;
    const hy4Digest = createHash('sha256').update(hy4Archive).digest('hex');
    setStrataPackagesForTests([{
      kind: 'shape',
      shape: 'hy4',
      version: '0.1.67',
      tag: 'v0.2.26',
      asset: hy4Asset,
      platform: host.platform,
      variant: target.startsWith('cuda') ? `cuda-${target}` : target,
      size: hy4Archive.length,
      sha256: hy4Digest,
    }]);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith(hy4Asset)) {
        return new Response(hy4Archive, { status: 200, headers: { 'content-length': String(hy4Archive.length) } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    expect((await ensureShapeComponent({ component: 'strata-hy4', target, force: true })).ok).toBe(true);
    setStrataCatalogForTests({
      families: [
        {
          id: 'hy4',
          title: 'Hy4 line',
          by: 'vendor',
          about: '',
          layout: { kind: 'shape-pack', roles: ['pack', 'vision'], component: 'strata-hy4' },
          models: [],
        },
      ],
    } as never);
    const own = STRATA_RUNTIME.assets!().find((entry) => entry.id === 'shape:strata-hy4');
    expect(own).toBeDefined();
    expect(own?.missing).toBeUndefined();
    setStrataCatalogForTests(undefined);
  });

  test('removing a component deletes its tree and its state row', async () => {
    expect(installedShapeComponents().has('strata-q4-lite')).toBe(true);
    const removed = removeShapeComponent('strata-q4-lite');
    expect(removed).toEqual({ ok: true });
    expect(fs.existsSync(path.join(shapesRoot, 'strata-q4-lite'))).toBe(false);
    expect(installedShapeComponents().has('strata-q4-lite')).toBe(false);
    // A second removal has nothing left to delete and says so instead of
    // pretending it succeeded.
    const again = removeShapeComponent('strata-q4-lite');
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.code).toBe('asset-missing');
    // The runtime wrapper refuses an id it never declared, rather than passing
    // it through to the installer.
    const unknown = await STRATA_RUNTIME.removeAsset?.('bogus');
    expect(unknown).toEqual({ ok: false, code: 'unknown-asset', error: "unknown asset 'bogus'" });
  });

  test('a shape id the table does not offer is refused, never installed', async () => {
    resetShapes();
    setStrataPackagesForTests([]);
    const result = await STRATA_RUNTIME.installAsset?.('shape:strata-hy4', {});
    expect(result?.ok).toBe(false);
    if (!result || result.ok) return;
    expect(result.code).toBe('unknown-asset');
  });

  test('the front-end row is offered, then reports the pinned version it unpacked', async () => {
    fs.rmSync(strataRuntimeDir(), { recursive: true, force: true });
    const digest = createHash('sha256').update(controlArchive).digest('hex');
    setStrataPackagesForTests([controlRow(digest)]);
    expect(strataControlPackage()?.version).toBe('0.1.75.2');
    const before = strataFrontEndAsset();
    expect(before.installed).toBeUndefined();
    expect(before.offered?.version).toBe('0.1.75.2');
    expect(before.offered?.bytes).toBe(controlArchive.length);

    const requested = stubArchives();
    const result = await STRATA_RUNTIME.installAsset?.('front-end', {});
    expect(result).toEqual({ ok: true, fetched: true });
    expect(requested).toEqual([controlUrl]);
    // The real bundle ships its interpreter; the fixture's python is written
    // beside `serve/server.py` so readiness matches what a real unpack gives.
    writePython(strataRuntimeDir());

    const after = strataFrontEndAsset();
    expect(after.installed?.version).toBe('0.1.75.2');
    expect(after.installed?.installDir).toBe(strataRuntimeDir());
    expect(after.installed?.managed).toBe(true);
  });

  test('removing the front-end deletes the tree the gateway unpacked', () => {
    const result = removeStrataAsset('front-end');
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(strataRuntimeDir(), 'serve', 'server.py'))).toBe(false);
    expect(strataFrontEndAsset().installed).toBeUndefined();
  });

  test('a pinned front-end workspace is unmanaged: no version claimed, no delete, no download', async () => {
    const pin = fs.mkdtempSync(path.join(getOcrHomeDir(), 'pin-front-end-'));
    const pinWs = path.join(pin, 'runtime');
    const entry = path.join(pinWs, 'serve', 'server.py');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '');
    writePython(pinWs);
    const settingsFile = path.join(getOcrHomeDir(), 'local-settings.json');
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ engineSetup: { strata: { workspace: pinWs } } }), 'utf8');
    try {
      const asset = strataFrontEndAsset();
      expect(asset.installed?.installDir).toBe(pinWs);
      // Not ours, so no `.ocr-install.json` — the console says "installed", not
      // a version it cannot know.
      expect(asset.installed?.version).toBeUndefined();
      expect(asset.installed?.managed).toBe(false);

      const refused = removeStrataAsset('front-end');
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.code).toBe('pinned-workspace');
      expect(fs.existsSync(entry)).toBe(true);

      // Install is a no-op too: unpacking a second tree the launcher never
      // reads would be a 60 MB download for nothing.
      const digest = createHash('sha256').update(controlArchive).digest('hex');
      setStrataPackagesForTests([controlRow(digest)]);
      const requested = stubArchives();
      const result = await STRATA_RUNTIME.installAsset?.('front-end', {});
      expect(result).toEqual({ ok: true, fetched: false });
      expect(requested).toEqual([]);
    } finally {
      fs.rmSync(settingsFile, { force: true });
    }
  });
});
