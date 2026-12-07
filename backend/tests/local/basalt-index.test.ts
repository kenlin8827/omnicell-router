/**
 * Basalt's committed catalog + machine gate (ADR-0048).
 *
 * The packs are Hub LFS files, so every row must carry the size and sha256 the
 * download verifies. A row without them would install an unverifiable
 * multi-hundred-GB transfer. No network is read here.
 */
import { describe, expect, test } from 'bun:test';
import { BASALT_CATALOG, basaltFamilyFor } from '../../src/local/basalt/index.js';
import { catalogModelGate, engineById, gateBlocksDownload } from '../../src/local/engines.js';

const blackwellMachine = {
  platform: 'win32',
  arch: 'x64',
  nvidia: true,
  cudaMajor: 13,
  blackwell: true,
  amdRocm: false,
  vulkan: false,
};

describe('basalt catalog', () => {
  test('every row is a pinned, verifiable pack', () => {
    expect(BASALT_CATALOG.families.length).toBeGreaterThan(8);
    for (const family of BASALT_CATALOG.families) {
      expect(family.layout).toEqual({ kind: 'ready-pack', roles: ['pack'] });
      const ids = new Set<string>();
      for (const model of family.models) {
        expect(ids.has(model.id)).toBe(false);
        ids.add(model.id);
        expect(model.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
        expect(model.revision).toHaveLength(40);
        expect(model.anchor).toBe(model.files[0]?.path);
        expect(model.downloadBytes).toBe(model.files[0]?.size);
        expect(model.files[0]?.sha256).toHaveLength(64);
        expect(model.files[0]?.size).toBeGreaterThan(1_000_000);
        expect(model.files[0]?.role).toBe('pack');
        expect(model.requires).toContain('nvidia-blackwell');
        expect(basaltFamilyFor(model.files[0].path)?.id).toBe(family.id);
      }
    }
  });

  test('the engine def carries one CUDA 13 target per supported platform only', () => {
    const engine = engineById('basalt');
    expect(engine).not.toBeNull();
    expect(engine?.binaryNames).toEqual(['basalt']);
    expect(engine?.targets('win32', 'x64').map((row) => row.id)).toEqual(['cuda13']);
    expect(engine?.targets('win32', 'arm64')).toEqual([]);
    expect(engine?.targets('linux', 'arm64').map((row) => row.id)).toEqual(['cuda13']);
    expect(engine?.targets('darwin', 'arm64')).toEqual([]);
    expect(engine?.recommendTarget?.(blackwellMachine)).toBe('cuda13');
    expect(engine?.recommendTarget?.({ ...blackwellMachine, blackwell: false })).toBeNull();
    expect(engine?.recommendTarget?.({ ...blackwellMachine, cudaMajor: 12 })).toBeNull();
  });

  test('the release matcher refuses a target that only ships for another OS', () => {
    const engine = engineById('basalt')!;
    const win = engine.matchAssets({
      platform: 'win32',
      arch: 'x64',
      targetId: 'cuda13',
      tag: 'v0.7.1',
      assets: ['basalt-v0.7.1-windows-x64.zip', 'basalt-v0.7.1-linux-x64.tar.gz'],
    });
    expect(win?.version).toBe('0.7.1');
    expect(win?.assets).toEqual(['basalt-v0.7.1-windows-x64.zip']);
    expect(win?.digests?.['basalt-v0.7.1-windows-x64.zip']).toHaveLength(64);

    const mac = engine.matchAssets({
      platform: 'darwin',
      arch: 'arm64',
      targetId: 'cuda13',
      tag: 'v0.7.1',
      assets: ['basalt-v0.7.1-windows-x64.zip'],
    });
    expect(mac).toBeNull();
  });

  test('the release lookup dials the SAME repository the download names', async () => {
    // These disagreed once (`jesdga/basalt` for the API, `jesdga95/basalt` for
    // the archive), and every install died at the version read with a 404
    // before a byte moved. The engine's `repo` is the one truth.
    const engine = engineById('basalt')!;
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(
        JSON.stringify({ tag_name: 'v0.7.1', assets: [{ name: 'basalt-v0.7.1-windows-x64.zip' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as Parameters<NonNullable<typeof engine.resolveRelease>>[0];
    await engine.resolveRelease!(fetchImpl);
    expect(urls[0]).toBe(`https://api.github.com/repos/${engine.repo}/releases/latest`);
  });
});

describe('basalt machine gate', () => {
  test('a Blackwell requirement blocks the download on an older NVIDIA GPU', () => {
    const gate = catalogModelGate(
      { requires: ['nvidia', 'nvidia-blackwell'] },
      { machine: { ...blackwellMachine, blackwell: false } },
    );
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('needs-blackwell');
    expect(gateBlocksDownload(gate)).toBe(true);
    expect(catalogModelGate({ requires: ['nvidia', 'nvidia-blackwell'] }, { machine: blackwellMachine }).ok).toBe(true);
  });

  test('a machine without NVIDIA reports the driver, not the architecture', () => {
    const gate = catalogModelGate(
      { requires: ['nvidia', 'nvidia-blackwell'] },
      { machine: { ...blackwellMachine, nvidia: false, blackwell: false } },
    );
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(gate.code).toBe('needs-nvidia');
  });
});
