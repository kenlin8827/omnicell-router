/**
 * Release-table and availability tests for THIS package (ADR-0049 §5): the
 * pinned-table spellings, the per-release digests and the availability probe
 * the console's target chips read. The core `engines.test.ts` keeps the
 * engine-agnostic probe shapes.
 */
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import path from 'node:path';
import { getOcrHomeDir } from '../../backend/src/cli/paths.js';
import './tests/sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from './test-boot.js';
import { probeEngineAvailability, compareVersions, engineById } from '../../backend/src/local/engines.js';
import { localTransport } from '../../backend/src/local/transport.js';

/** Resolved AFTER the boot installs the engine (beforeAll), never at module
 *  load — a package engine registers through createPlugin, not at import. */
const engine = () => engineById('strata')!;
const match = (platform: NodeJS.Platform, arch: string, targetId: string, assets: string[], tag = 'v0.2.22') =>
  engine().matchAssets({ platform, arch, targetId, tag, assets });

// Names verbatim from Niko1221/Strata v0.2.22 (2026-11).
const STRATA_V0222_ASSETS = [
  'strata-engine-0.1.69-linux-aarch64-cuda-cuda13.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-cuda-cuda12.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-cuda-cuda13.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-hip-halo.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-hip-rx6000.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-hip-rx7900.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-hip-rx9070.tar.gz',
  'strata-engine-0.1.69-linux-x86_64-sycl.tar.gz',
  'strata-engine-0.1.69-macos-arm64-metal.tar.gz',
  'strata-engine-0.1.69-windows-x86_64-cuda-cuda12.tar.gz',
  'strata-engine-0.1.69-windows-x86_64-cuda-cuda13.tar.gz',
  'strata-engine-0.1.69-windows-x86_64-hip-rdna2.tar.gz',
  'strata-engine-0.1.69-windows-x86_64-hip-rdna3.tar.gz',
  'strata-engine-0.1.69-windows-x86_64-hip-rx9070.tar.gz',
];


beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

/**
 * Strata resolves from the generated archive table (no network at read time):
 * each archive stays pinned to the release that built it, the row carries the
 * vendor's published digest, and the install step verifies it.
 */
describe('strata matchAssets (release v0.2.22 shape)', () => {
  test('windows cuda targets map onto the cuda-<variant> tail', () => {
    expect(match('win32', 'x64', 'cuda13', STRATA_V0222_ASSETS)).toEqual({
      assets: ['strata-engine-0.1.69-windows-x86_64-cuda-cuda13.tar.gz'],
      version: '0.1.69',
    });
    expect(match('win32', 'x64', 'cuda12', STRATA_V0222_ASSETS)).toEqual({
      assets: ['strata-engine-0.1.69-windows-x86_64-cuda-cuda12.tar.gz'],
      version: '0.1.69',
    });
  });

  test('hip and metal tails equal the target id', () => {
    expect(match('win32', 'x64', 'hip-rdna3', STRATA_V0222_ASSETS)?.assets[0]).toBe(
      'strata-engine-0.1.69-windows-x86_64-hip-rdna3.tar.gz',
    );
    expect(match('darwin', 'arm64', 'metal', STRATA_V0222_ASSETS)?.version).toBe('0.1.69');
    expect(match('linux', 'x64', 'sycl', STRATA_V0222_ASSETS)?.assets[0]).toBe(
      'strata-engine-0.1.69-linux-x86_64-sycl.tar.gz',
    );
  });

  test('the control bundle installs beside the engine, into the gateway runtime', () => {
    const assets = [
      ...STRATA_V0222_ASSETS,
      'strata-control-0.1.69-windows-x86_64.zip',
      'strata-control-0.1.69-linux-x86_64.tar.gz',
    ];
    expect(match('win32', 'x64', 'cuda13', assets)?.companions).toEqual([
      { asset: 'strata-control-0.1.69-windows-x86_64.zip', dest: path.join(getOcrHomeDir(), 'engines', 'strata', 'runtime') },
    ]);
    expect(match('linux', 'x64', 'cuda13', assets)?.companions?.[0]?.asset).toBe(
      'strata-control-0.1.69-linux-x86_64.tar.gz',
    );
    // v0.2.22 has no control archive: the engine still matches, with no companion.
    expect(match('win32', 'x64', 'cuda13', STRATA_V0222_ASSETS)?.companions).toBeUndefined();
  });

  test('a target with no asset in the release returns null', () => {
    expect(match('win32', 'x64', 'cuda13', STRATA_V0222_ASSETS.filter((a) => !a.includes('cuda-cuda13')))).toBeNull();
  });

  /**
   * The real v0.2.23 asset list. Two things in it broke a fresh install and
   * are pinned here: the Linux CUDA build spells its tail `cuda12` (no
   * duplicated `cuda-`) and ships ONLY a `-noavx2-experimental` variant, and
   * the front-end archive was renamed `strata-terminal-` on the 0.1.69 line.
   */
  const STRATA_V0223_ASSETS = [
    'install.ps1',
    'latest.json',
    'SHA256SUMS.txt',
    'strata-control-0.1.70-linux-aarch64.tar.gz',
    'strata-control-0.1.70-linux-x86_64.tar.gz',
    'strata-control-0.1.70-macos-arm64.tar.gz',
    'strata-control-0.1.70-windows-x86_64.zip',
    'strata-engine-0.1.70-linux-x86_64-cuda12-noavx2-experimental.tar.gz',
    'strata-engine-0.1.70-macos-arm64-metal.tar.gz',
    'strata-engine-0.1.70-windows-x86_64-cuda-cuda12.tar.gz',
    'strata-engine-0.1.70-windows-x86_64-cuda-cuda13.tar.gz',
    'strata-engine-0.1.70-windows-x86_64-hip-rdna2.tar.gz',
    'strata-engine-0.1.70-windows-x86_64-hip-rdna3.tar.gz',
    'strata-engine-0.1.70-windows-x86_64-hip-rx9070.tar.gz',
    // A second engine family on the same release: never matched as ours.
    'strata-inkling-0.1.71-linux-x86_64-cuda-cuda13.tar.gz',
    'strata-inkling-0.1.71-windows-x86_64-cuda-cuda13.tar.gz',
    // A release-side JSON (the retired feed's artifact). The gateway no longer
    // reads it, but this release really carried it, so the matcher must ignore it.
    'strata-feed.json',
  ];

  test('the real v0.2.23 layout: a Linux build variant still matches its target', () => {
    const linux = match('linux', 'x64', 'cuda12', STRATA_V0223_ASSETS);
    expect(linux?.assets).toEqual(['strata-engine-0.1.70-linux-x86_64-cuda12-noavx2-experimental.tar.gz']);
    expect(linux?.version).toBe('0.1.70');
    expect(linux?.companions?.[0]?.asset).toBe('strata-control-0.1.70-linux-x86_64.tar.gz');
    // The duplicate spelling still matches where the release uses it.
    expect(match('win32', 'x64', 'cuda13', STRATA_V0223_ASSETS)?.assets).toEqual([
      'strata-engine-0.1.70-windows-x86_64-cuda-cuda13.tar.gz',
    ]);
    // `cuda12` must not match `cuda1`, and another engine's archive is ignored.
    expect(match('linux', 'x64', 'cuda1', STRATA_V0223_ASSETS)).toBeNull();
    expect(match('win32', 'x64', 'cuda13', STRATA_V0223_ASSETS)?.assets[0]).not.toContain('inkling');
  });

  test('the front-end archive is found under either vendor spelling', () => {
    const legacy = [
      'strata-terminal-0.1.69-windows-x86_64.zip',
      ...STRATA_V0222_ASSETS,
    ];
    expect(match('win32', 'x64', 'cuda13', legacy)?.companions?.[0]?.asset).toBe(
      'strata-terminal-0.1.69-windows-x86_64.zip',
    );
  });
});

describe('strata release resolution (the pinned table spans releases)', () => {
  const ENGINE_ASSETS = [
    'strata-engine-0.1.73-windows-x86_64-cuda-cuda12.tar.gz',
    'strata-engine-0.1.73-windows-x86_64-cuda-cuda13.tar.gz',
    'strata-engine-0.1.73-windows-x86_64-hip-rdna2.tar.gz',
    'strata-engine-0.1.73-windows-x86_64-hip-rdna3.tar.gz',
    'strata-engine-0.1.73-windows-x86_64-hip-rx9070.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-cuda-cuda12.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-cuda-cuda13.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-hip-halo.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-hip-rx6000.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-hip-rx7900.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-hip-rx9070.tar.gz',
    'strata-engine-0.1.73-linux-x86_64-sycl.tar.gz',
    'strata-engine-0.1.73-macos-arm64-metal.tar.gz',
  ];
  const CONTROL_ASSETS = [
    'strata-control-0.1.74.4-windows-x86_64.zip',
    'strata-control-0.1.74.4-linux-x86_64.tar.gz',
  ];
  const engineUrl = (name: string) => `https://github.com/Niko1221/Strata/releases/download/v0.2.25/${name}`;

  test('the table names each engine archive on the release that built it, with a digest', async () => {
    const release = await engine().resolveRelease(localTransport());
    expect(release.assets).toEqual(expect.arrayContaining(ENGINE_ASSETS));
    expect(release.assets.some((name) => name.startsWith('strata-control-'))).toBe(true);
    // Every engine row keeps its own tag; the row tag is the app release.
    for (const name of ENGINE_ASSETS) expect(release.assetUrls?.[name]).toBe(engineUrl(name));
    for (const name of release.assets) {
      expect(release.digests?.[name], name).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('the availability probe reports the engine version under the app tag', async () => {
    const release = await engine().resolveRelease(localTransport());
    const row = await probeEngineAvailability(engine());
    expect(row.tag).toBe(release.tag);
    expect(row.targets).toBeDefined();
    const covered = process.platform === 'win32' || (process.platform === 'linux' && process.arch === 'x64');
    for (const [targetId, target] of Object.entries(row.targets ?? {})) {
      if (!covered) continue;
      expect(target.available, targetId).toBe(true);
      expect(target.version).toBe('0.1.73');
    }
  });

  test('the control bundle may carry its own version beside the engine', () => {
    // Table pairing: engine 0.1.73 with control 0.1.75.2. The front-end is
    // still installed, and an exact-version control archive still wins when a
    // release happens to carry one.
    const matched = match('win32', 'x64', 'cuda13', [...ENGINE_ASSETS, ...CONTROL_ASSETS], 'v0.2.28');
    expect(matched?.version).toBe('0.1.73');
    expect(matched?.companions?.[0]?.asset).toBe('strata-control-0.1.74.4-windows-x86_64.zip');

    const exact = match('win32', 'x64', 'cuda13', [...ENGINE_ASSETS, ...CONTROL_ASSETS, 'strata-control-0.1.73-windows-x86_64.zip']);
    expect(exact?.companions?.[0]?.asset).toBe('strata-control-0.1.73-windows-x86_64.zip');
  });
});
