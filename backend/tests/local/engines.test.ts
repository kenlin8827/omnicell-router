/**
 * Asset matching against the REAL Strata release shape: the CUDA tail is
 * `<backend>-<variant>` (`cuda-cuda13`), hip/sycl/metal tails equal the target
 * id. Also pins the release resolution that reads the generated archive table
 * (`strata-assets.ts`) and the availability probe the console's target chips
 * read.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { catalogModelGate, compareVersions, engineById, gateBlocksDownload, missingCompanionBinaries, probeEngineAvailability } from '../../src/local/engines.js';
import type { CatalogGate, CatalogPartFacts } from '../../src/local/engines.js';
import { localTransport } from '../../src/local/transport.js';

const STRATA = engineById('strata')!;
const LLAMACPP = engineById('llamacpp')!;

/** The parts a Strata-shaped engine declares, as the catalog gate reads them. */
const frontEndPart = (installed: boolean): CatalogPartFacts => ({
  id: 'front-end',
  kind: 'front-end',
  name: 'serve/server.py',
  ...(installed ? { installed: { installDir: '/tmp/strata', managed: true } } : {}),
});
const shapePart = (component: string, installed: boolean): CatalogPartFacts => ({
  id: `shape:${component}`,
  kind: 'shape',
  name: component,
  component,
  ...(installed ? { installed: { installDir: `/tmp/${component}`, managed: true } } : {}),
});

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

/**
 * Strata resolves from the generated archive table (no network at read time):
 * each archive stays pinned to the release that built it, the row carries the
 * vendor's published digest, and the install step verifies it.
 */
describe('probeEngineAvailability', () => {
  const covered = process.platform === 'win32'
    || process.platform === 'darwin'
    || (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64'));

  test('every catalog target of this platform is reported from the pinned table', async () => {
    const row = await probeEngineAvailability(STRATA);
    expect(row.id).toBe('strata');
    const catalog = STRATA.targets(process.platform, process.arch);
    expect(Object.keys(row.targets ?? {}).sort()).toEqual(catalog.map((t) => t.id).sort());
    for (const target of catalog) {
      if (!covered) continue;
      // The table ships every catalogued target of every supported platform.
      expect(row.targets?.[target.id], target.id).toEqual({ available: true, version: '0.1.73' });
    }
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
 * assets reported every target unavailable. The generated table therefore
 * records each archive's OWN tag, and the app tag only labels the row.
 */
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
    const release = await STRATA.resolveRelease(localTransport());
    expect(release.assets).toEqual(expect.arrayContaining(ENGINE_ASSETS));
    expect(release.assets.some((name) => name.startsWith('strata-control-'))).toBe(true);
    // Every engine row keeps its own tag; the row tag is the app release.
    for (const name of ENGINE_ASSETS) expect(release.assetUrls?.[name]).toBe(engineUrl(name));
    for (const name of release.assets) {
      expect(release.digests?.[name], name).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('the availability probe reports the engine version under the app tag', async () => {
    const release = await STRATA.resolveRelease(localTransport());
    const row = await probeEngineAvailability(STRATA);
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

  test('a size whose layout names a component is refused until that component is installed', () => {
    // The trigger is the COMPONENT, not the kind: what the file is decides
    // whether a peer engine must be installed, and the gate never reads the
    // layout's mechanism name.
    const component = 'strata-q4-lite';
    const gate = catalogModelGate({}, { machine: cudaBox, component, engineInstalled: false, assets: [shapePart(component, false)] });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('shape-engine-required');
    // The jump target is the asset id the engine's own table installs — the
    // console never rebuilds it from a component spelling.
    expect(gate.part).toEqual({ asset: 'shape:strata-q4-lite', name: 'strata-q4-lite' });
    expect(catalogModelGate({}, {
      machine: cudaBox,
      component,
      engineInstalled: false,
      assets: [shapePart(component, true), frontEndPart(true)],
    }).ok).toBe(true);
  });

  test('a component gate names no part when the engine declares no row for it', () => {
    // Nothing on any page installs this, so the console must not be handed a
    // jump target that 404s — the refusal stays prose.
    const gate = catalogModelGate({}, { machine: cudaBox, component: 'nobody-installs-me' });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('shape-engine-required');
    expect(gate.part).toBeUndefined();
  });

  test('a component-launched size needs the Python front-end even with the general engine absent', () => {
    const component = 'strata-q4-lite';
    // The component is present, so the component gate clears; the front-end is
    // the piece a fresh machine lacks, and it is what SPAWNS the binary.
    const gate = catalogModelGate({}, {
      machine: cudaBox,
      component,
      engineInstalled: false,
      assets: [shapePart(component, true), frontEndPart(false)],
    });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('front-end-required');
    expect(gate.part).toEqual({ asset: 'front-end', name: 'serve/server.py' });
    // A missing component is reported first: it is the bigger download, and the
    // row should send the operator to the card that installs both.
    const both = catalogModelGate({}, {
      machine: cudaBox,
      component,
      engineInstalled: false,
      assets: [shapePart(component, false), frontEndPart(false)],
    });
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.code).toBe('shape-engine-required');
  });

  test('a non-shape catalog row still requires the general engine to download', () => {
    const gate = catalogModelGate({}, { machine: cudaBox, engineInstalled: false });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('engine-not-installed');
  });

  test('every layout an engine that declares a front-end can install needs that front-end', () => {
    // A general Strata family launches through the same Python tree as a shape
    // pack, so a gate that asked only the shape branch let a gguf-pack row
    // download weights into a machine that could not start them.
    const gate = catalogModelGate({}, {
      machine: cudaBox,
      engineInstalled: true,
      assets: [frontEndPart(false)],
    });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('front-end-required');
    // No declared front-end row = this engine's launches do not go through one,
    // so the gate does not ask.
    expect(catalogModelGate({}, {
      machine: cudaBox,
      engineInstalled: true,
      assets: [],
    }).ok).toBe(true);
  });
});

/**
 * A gate is a MESSAGE, not always a veto. Only a machine fact (no NVIDIA
 * driver, a requirement this build cannot verify) refuses the download: the
 * bytes could never run on this host. Everything the engines page installs or
 * updates is a note beside an offered download — the weights do not need the
 * part, only the LAUNCH does.
 */
describe('catalog gate download classification', () => {
  const cases: Array<[CatalogGate, boolean]> = [
    [{ ok: false, code: 'front-end-required' }, false],
    [{ ok: false, code: 'shape-engine-required', part: { asset: 'shape:strata-q4-lite', name: 'strata-q4-lite' } }, false],
    [{ ok: false, code: 'engine-not-installed' }, false],
    [{ ok: false, code: 'engine-too-old', param: '0.1.44' }, false],
    [{ ok: false, code: 'needs-nvidia' }, true],
    [{ ok: false, code: 'unknown-requirement', param: 'npu' }, true],
    [{ ok: true }, false],
  ];

  test('only a machine fact refuses the transfer', () => {
    for (const [gate, blocks] of cases) {
      expect(gateBlocksDownload(gate)).toBe(blocks);
    }
  });
});

/**
 * The encoder rides every Strata build but is not a server binary: the
 * front-end spawns it only when the generated config has a vision block, and
 * that block is written only when the file is there. So its absence costs the
 * feature silently — the build row has to say it (ADR-0045).
 */
describe('build companions', () => {
  test('a declared companion missing from the build is reported; present is not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-engine-build-'));
    try {
      const binary = path.join(dir, process.platform === 'win32' ? 'strata.exe' : 'strata');
      const encoder = path.join(dir, process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision');
      fs.writeFileSync(binary, '');

      expect(missingCompanionBinaries('strata', binary)).toEqual([path.basename(encoder)]);
      fs.writeFileSync(encoder, '');
      expect(missingCompanionBinaries('strata', binary)).toEqual([]);

      // An engine that declares no companions never reports (llama.cpp has no
      // encoder side), and a record with no binary has nothing to read beside.
      expect(missingCompanionBinaries('llamacpp', binary)).toEqual([]);
      expect(missingCompanionBinaries('strata', undefined)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
