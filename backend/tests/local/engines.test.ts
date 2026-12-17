/**
 * Engine-registry probes that stay engine-agnostic (ADR-0049 §5): llama.cpp's
 * release shapes, the catalog install gate, build companions and the generic
 * availability probe. Each package's own release-table spellings live in its
 * tests (`plugins/<id>/`).
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { catalogEngineInstalled, catalogModelGate, compareVersions, engineById, missingCompanionBinaries, probeEngineAvailability } from '../../src/local/engines.js';
import type { CatalogPartFacts } from '../../src/local/engines.js';
import type { EngineDef } from '../../src/local/engines.js';
import { localTransport } from '../../src/local/transport.js';

const LLAMACPP = engineById('llamacpp')!;
/** The parts a Strata-shaped engine declares, as the catalog gate reads them. */
const frontEndPart = (installed: boolean): CatalogPartFacts => ({
  id: 'front-end',
  kind: 'front-end',
  name: 'serve/server.py',
  label: 'localModels.assetFrontEnd',
  ...(installed ? { installed: { installDir: '/tmp/strata', managed: true } } : {}),
});
const shapePart = (component: string, installed: boolean): CatalogPartFacts => ({
  id: `shape:${component}`,
  kind: 'shape',
  name: component,
  component,
  ...(installed ? { installed: { installDir: `/tmp/${component}`, managed: true } } : {}),
});


describe('probeEngineAvailability', () => {
  test('source pins retain their kind and full identity without release assets', async () => {
    const tag = 'a'.repeat(40);
    const engine = { ...LLAMACPP, targets: () => [], resolveRelease: async () => ({ kind: 'source' as const, tag, assets: [] }) };
    expect(await probeEngineAvailability(engine)).toEqual({ id: engine.id, kind: 'source', tag, targets: {} });
  });
  const covered = process.platform === 'win32'
    || process.platform === 'darwin'
    || (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64'));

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
    for (const engine of [LLAMACPP]) {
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
    expect(gate.part).toEqual({
      asset: 'front-end',
      name: 'serve/server.py',
      label: 'localModels.assetFrontEnd',
    });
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

  test('an asset-only engine is governed by its front-end asset, not a release install record', () => {
    const base = { ...LLAMACPP, id: 'asset-only-probe', targets: () => [] };
    const engine = base as unknown as EngineDef;
    const runtime = {
      id: 'runtime', kind: 'front-end' as const, name: '/tmp/runtime',
      label: { 'en-US': 'Runtime', 'zh-CN': '运行时' },
      offered: { version: 'abc' },
    };
    // No release target exists, so no install record can ever land: the
    // downloadable runtime asset is the engine's installation.
    expect(catalogEngineInstalled(engine, [runtime])).toBe(true);
    // A release engine with the same asset still needs its install record.
    const withTarget = { ...LLAMACPP, id: 'asset-only-probe-target', targets: () => [{ id: 'cpu', backend: 'cpu', label: 'CPU', requires: [], approxBytes: 0 }] } as unknown as EngineDef;
    expect(catalogEngineInstalled(withTarget, [runtime])).toBe(false);
    // No offered part to install: nothing makes this engine installed.
    expect(catalogEngineInstalled(engine, [])).toBe(false);
    expect(catalogEngineInstalled(engine, [{ ...runtime, offered: undefined }])).toBe(false);
  });

  test('every layout an engine that declares a front-end can install needs that front-end', () => {
    // A general family (a GGUF the engine reads in place) launches through the
    // same Python tree as a shape pack, so a gate that asked only the shape
    // branch let such a row download weights into a machine that could not
    // start them.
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

  test('a second engine\'s front-end part carries ITS OWN label, not Strata\'s', () => {
    // Magnitude declares `installation.json` as its front-end asset. The gate
    // is code-based (no engine branch), so the ONLY way the console can name
    // the part correctly is for the part to carry the asset's declared label.
    const gate = catalogModelGate({}, {
      machine: cudaBox,
      engineInstalled: true,
      assets: [{
        id: 'installation',
        kind: 'front-end',
        name: 'installation.json',
        label: 'localModels.magnitudeDeclaration',
      }],
    });
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('front-end-required');
    expect(gate.part).toEqual({
      asset: 'installation',
      name: 'installation.json',
      label: 'localModels.magnitudeDeclaration',
    });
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

      expect(missingCompanionBinaries(['strata-vision'], binary)).toEqual([path.basename(encoder)]);
      fs.writeFileSync(encoder, '');
      expect(missingCompanionBinaries(['strata-vision'], binary)).toEqual([]);

      // An engine that declares no companions never reports (llama.cpp has no
      // encoder side), and a record with no binary has nothing to read beside.
      expect(missingCompanionBinaries([], binary)).toEqual([]);
      expect(missingCompanionBinaries(['strata-vision'], undefined)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
