/**
 * Asset matching against the REAL Strata v0.2.22 release shape: the CUDA tail
 * is `<backend>-<variant>` (`cuda-cuda13`), hip/sycl/metal tails equal the
 * target id. Also pins the release-availability probe the console's target
 * chips read.
 */
import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { catalogModelGate, compareVersions, engineById, probeEngineAvailability } from '../../src/local/engines.js';

const STRATA = engineById('strata')!;
const LLAMACPP = engineById('llamacpp')!;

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

const match = (platform: NodeJS.Platform, arch: string, targetId: string, assets: string[], tag = 'v0.2.22') =>
  STRATA.matchAssets({ platform, arch, targetId, tag, assets });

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
      { asset: 'strata-control-0.1.69-windows-x86_64.zip', dest: path.join(getOcrHomeDir(), 'strata', 'runtime') },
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

/**
 * Strata resolves through the vendor feed (`strata-feed.json`, schema_version
 * 1) with the release walk as fallback. This stub serves both: a feed built
 * from `packages`, and a release list (empty unless a test forces the walk).
 */
const feedFetch = (
  appVersion: string,
  packages: Array<{ name: string; url: string }> = [],
  releases: Array<{ tag: string; assets: string[] }> = [],
) =>
  (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('strata-feed.json')) {
      return new Response(JSON.stringify({
        schema_version: 1,
        app: { version: appVersion },
        engine: { packages: packages.filter((pkg) => pkg.name.startsWith('strata-engine-')).map((pkg) => ({ url: pkg.url })) },
        control: { packages: packages.filter((pkg) => !pkg.name.startsWith('strata-engine-')).map((pkg) => ({ url: pkg.url })) },
      }), { status: 200 });
    }
    if (url.includes('/releases?')) {
      return new Response(
        JSON.stringify(releases.map((r) => ({ tag_name: r.tag, assets: r.assets.map((name) => ({ name })) }))),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

describe('probeEngineAvailability', () => {
  const fakeFetch = (assets: string[]) =>
    feedFetch(
      '0.2.22',
      assets.map((name) => ({ name, url: `https://github.com/Niko1221/Strata/releases/download/v0.2.22/${name}` })),
    );

  test('every catalog target of this platform is reported, available or not', async () => {
    const row = await probeEngineAvailability(STRATA, fakeFetch(STRATA_V0222_ASSETS));
    expect(row.id).toBe('strata');
    expect(row.tag).toBe('v0.2.22');
    const catalog = STRATA.targets(process.platform, process.arch);
    expect(Object.keys(row.targets ?? {}).sort()).toEqual(catalog.map((t) => t.id).sort());
    for (const target of catalog) {
      // The v0.2.22 asset list above ships every catalogued Windows target.
      if (process.platform === 'win32') expect(row.targets?.[target.id]?.available).toBe(true);
    }
  });

  test('a missing asset marks exactly that target unavailable', async () => {
    const withoutCuda13 = STRATA_V0222_ASSETS.filter((a) => !a.includes('cuda-cuda13'));
    const row = await probeEngineAvailability(STRATA, fakeFetch(withoutCuda13));
    if (row.targets && 'cuda13' in row.targets) {
      expect(row.targets.cuda13).toEqual({ available: false });
    }
  });

  test('a failed release lookup yields an error row, never a throw', async () => {
    const failing = (async () => new Response('nope', { status: 403 })) as typeof fetch;
    const row = await probeEngineAvailability(STRATA, failing);
    expect(row.error).toBeTruthy();
    expect(row.targets).toBeUndefined();
  });

  test('llama.cpp targets match by exact asset name against the release tag', async () => {
    const tag = 'b12728';
    const cpuAssets = [`llama-${tag}-bin-win-cpu-x64.zip`];
    const fetchImpl = (async () =>
      new Response(JSON.stringify([{ tag_name: tag, assets: cpuAssets.map((name) => ({ name })) }]), { status: 200 })) as typeof fetch;
    const row = await probeEngineAvailability(LLAMACPP, fetchImpl);
    if (process.platform === 'win32') {
      expect(row.targets?.cpu?.available).toBe(true);
      expect(row.targets?.vulkan?.available).toBe(false);
    }
  });

  test('every catalogued target has a measured size (no zero-byte rows)', () => {
    for (const engine of [LLAMACPP, STRATA]) {
      for (const platform of ['win32', 'linux', 'darwin'] as const) {
        for (const arch of ['x64', 'arm64']) {
          for (const target of engine.targets(platform, arch)) {
            expect(target.approxBytes, `${engine.id} ${platform}/${arch} ${target.id}`).toBeGreaterThan(0);
          }
        }
      }
    }
  });
});

/**
 * The v0.2.27 incident (2026-12-05): the app release stopped carrying
 * `strata-engine-` archives — they stay pinned to the releases that built
 * them — so resolving `/releases/latest` and matching that release's own
 * assets reported every target unavailable. The feed names each package's
 * exact URL; the release walk is the fallback.
 */
describe('strata release resolution (the feed pins packages across releases)', () => {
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
  const appUrl = (name: string) => `https://github.com/Niko1221/Strata/releases/download/v0.2.27/${name}`;
  const feedPackages = () => [
    ...ENGINE_ASSETS.map((name) => ({ name, url: engineUrl(name) })),
    ...CONTROL_ASSETS.map((name) => ({ name, url: appUrl(name) })),
  ];

  test('the feed names the v0.2.25 engine archives; the tag is the v0.2.27 app release', async () => {
    const release = await STRATA.resolveRelease(feedFetch('0.2.27', feedPackages()));
    expect(release.tag).toBe('v0.2.27');
    expect(release.assets).toEqual(expect.arrayContaining([...ENGINE_ASSETS, ...CONTROL_ASSETS]));
    // Every package keeps the URL the feed named, not releases/download/v0.2.27.
    for (const { name, url } of feedPackages()) expect(release.assetUrls?.[name]).toBe(url);
  });

  test('the availability probe reports the engine version under the app tag', async () => {
    const row = await probeEngineAvailability(STRATA, feedFetch('0.2.27', feedPackages()));
    expect(row.tag).toBe('v0.2.27');
    expect(row.targets).toBeDefined();
    const covered = process.platform === 'win32' || (process.platform === 'linux' && process.arch === 'x64');
    for (const [targetId, target] of Object.entries(row.targets ?? {})) {
      if (!covered) continue;
      expect(target.available, targetId).toBe(true);
      expect(target.version).toBe('0.1.73');
    }
  });

  test('the control bundle may carry its own version beside the engine', () => {
    // Feed pairing: engine 0.1.73 with control 0.1.74.4. The front-end is
    // still installed, and an exact-version control archive still wins when a
    // release happens to carry one.
    const matched = match('win32', 'x64', 'cuda13', [...ENGINE_ASSETS, ...CONTROL_ASSETS], 'v0.2.27');
    expect(matched?.version).toBe('0.1.73');
    expect(matched?.companions?.[0]?.asset).toBe('strata-control-0.1.74.4-windows-x86_64.zip');

    const exact = match('win32', 'x64', 'cuda13', [...ENGINE_ASSETS, ...CONTROL_ASSETS, 'strata-control-0.1.73-windows-x86_64.zip']);
    expect(exact?.companions?.[0]?.asset).toBe('strata-control-0.1.73-windows-x86_64.zip');
  });

  test('without a usable feed the walk skips control-only and q4-lite-only releases', async () => {
    // The real list shape after v0.2.27: the newest app tag carries only the
    // installers/control/feed, v0.2.26 only the Qwen4 `strata-q4-lite` family,
    // and the general engine channel last shipped on v0.2.25.
    const release = await STRATA.resolveRelease(feedFetch('0.2.27', [], [
      { tag: 'v0.2.27', assets: [...CONTROL_ASSETS, 'strata-feed.json', 'install.ps1'] },
      { tag: 'v0.2.26', assets: ['strata-q4-lite-0.1.74-windows-x86_64-cuda-cuda13.tar.gz'] },
      { tag: 'v0.2.25', assets: ENGINE_ASSETS },
    ]));
    expect(release.tag).toBe('v0.2.25');
    expect(release.assets).toEqual(ENGINE_ASSETS);
  });

  test('a malformed feed falls back to the release walk', async () => {
    const malformed = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('strata-feed.json')) {
        return new Response(JSON.stringify({ schema_version: 2, app: { version: '0.2.27' } }), { status: 200 });
      }
      if (url.includes('/releases?')) {
        return new Response(JSON.stringify([
          { tag_name: 'v0.2.25', assets: [{ name: 'strata-engine-0.1.73-windows-x86_64-cuda-cuda13.tar.gz' }] },
        ]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const release = await STRATA.resolveRelease(malformed);
    expect(release.tag).toBe('v0.2.25');
  });
});

describe('llama.cpp release resolution (pointer-only stable tags)', () => {
  const releaseListFetch = (releases: Array<{ tag: string; assets: string[] }>) =>
    (async () =>
      new Response(
        JSON.stringify(releases.map((r) => ({ tag_name: r.tag, assets: r.assets.map((name) => ({ name })) }))),
        { status: 200 },
      )) as typeof fetch;

  test('resolveRelease skips a pointer-only stable tag and lands on the b* build', async () => {
    // The 2026-11-26 regression: stable v1.1.0 shipped ONLY nightly-tag.txt,
    // sat at the top of the release list, and shadowed every b* binary build —
    // the console read it as "the current release ships no build target".
    const release = await LLAMACPP.resolveRelease(releaseListFetch([
      { tag: 'v1.1.0', assets: ['nightly-tag.txt'] },
      { tag: 'b12774', assets: ['llama-b12774-bin-win-cpu-x64.zip'] },
    ]));
    expect(release.tag).toBe('b12774');
  });

  test('resolveRelease skips a still-uploading release with no assets at all', async () => {
    const release = await LLAMACPP.resolveRelease(releaseListFetch([
      { tag: 'b12775', assets: [] },
      { tag: 'b12774', assets: ['llama-b12774-bin-win-cpu-x64.zip'] },
    ]));
    expect(release.tag).toBe('b12774');
  });

  test('resolveRelease throws when no listed release carries binaries', async () => {
    await expect(
      LLAMACPP.resolveRelease(releaseListFetch([{ tag: 'v1.1.0', assets: ['nightly-tag.txt'] }])),
    ).rejects.toThrow('no binary release');
  });

  test('listTags never offers a binary-less tag', async () => {
    const tags = await LLAMACPP.listTags!(releaseListFetch([
      { tag: 'v1.1.0', assets: ['nightly-tag.txt'] },
      { tag: 'b12774', assets: ['llama-b12774-bin-win-cpu-x64.zip'] },
    ]));
    expect(tags).toEqual(['b12774']);
  });

  test('the availability probe resolves past a pointer-only stable tag', async () => {
    const tag = 'b12774';
    const row = await probeEngineAvailability(LLAMACPP, releaseListFetch([
      { tag: 'v1.1.0', assets: ['nightly-tag.txt'] },
      { tag, assets: [`llama-${tag}-bin-win-cpu-x64.zip`] },
    ]));
    expect(row.tag).toBe(tag);
    if (process.platform === 'win32') {
      expect(row.targets?.cpu?.available).toBe(true);
    }
  });
});

/**
 * The catalog install gate (ADR-0045 §14): what a size needs is the ENGINE's
 * declaration, checked against this host before a transfer starts. The failure
 * it prevents is a 129 GB download an AMD box would refuse only at launch.
 */
describe('catalog install gate', () => {
  const cudaBox = { platform: 'win32', arch: 'x64', nvidia: true, cudaMajor: 13, amdRocm: false, vulkan: false };
  const amdBox = { platform: 'win32', arch: 'x64', nvidia: false, cudaMajor: 0, amdRocm: true, vulkan: true };

  test('compares dotted versions numerically, not lexically', () => {
    expect(compareVersions('0.1.69', '0.1.44')).toBe(1);
    expect(compareVersions('0.1.9', '0.1.44')).toBe(-1);
    expect(compareVersions('0.2', '0.2.0')).toBe(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBe(1);
  });

  test('an NVIDIA-only size is refused on a machine without one', () => {
    const model = { requires: ['nvidia'] };
    expect(catalogModelGate(model, { machine: cudaBox }).ok).toBe(true);
    const gate = catalogModelGate(model, { machine: amdBox });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('needs-nvidia');
  });

  test('a size is refused when the installed engine is older than its floor', () => {
    const model = { minEngine: '0.1.44' };
    expect(catalogModelGate(model, { engineVersion: '0.1.69', machine: cudaBox }).ok).toBe(true);
    const gate = catalogModelGate(model, { engineVersion: '0.1.40', machine: cudaBox });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('engine-too-old');
    expect(gate.param).toBe('0.1.44');
    // No installed engine at all: the floor cannot be met, so it is not a veto
    // by itself — the install flow must still be able to fetch the engine.
    expect(catalogModelGate(model, { machine: cudaBox }).ok).toBe(true);
  });

  test('a requirement this build cannot verify is refused, never assumed', () => {
    const gate = catalogModelGate({ requires: ['npu'] }, { machine: cudaBox });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('unknown-requirement');
    expect(gate.param).toBe('npu');
  });
});
