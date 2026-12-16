/**
 * The Strata engine as a `local-engine` plugin (ADR-0049 §2, package form).
 *
 * The engine is the vendor's MoE expert-offload build (`strata-engine` + the
 * Python control bundle every launch goes through): it serves its DEDICATED
 * packs only (a ready-made pack or a shape-engine pack), and the launch inputs
 * it still derives — a shape family's tokenizer, the MTP draft layer — are
 * built through its own tooling. The plugin contributes the WHOLE engine
 * surface — the pinned release table, asset match, serve gate, spawn plan,
 * operator profile, installation parts, drafter fetch — and no core module
 * learns the engine's name: every question the gateway asks crosses the
 * `EngineDef`/`EngineRuntime` contract, and every core fact the engine reads
 * crosses the injected host (ADR-0049 §4).
 *
 * Vendor facts (binary names, flags, the `serve/server.py` front-end, the MTP
 * tool chain, the drafting fetch script) were verified against the vendor's
 * sources at integration time.
 */
import type { EngineDef, EngineDep, EngineTarget } from '../../../backend/src/local/engines.js';
import { compareVersions } from './version-compare.js';
import {
  STRATA_REPO,
  strataPackages,
  strataPackageUrl,
  strataReleaseTag,
} from './strata-assets.js';
import { strataRuntimeDir } from './helpers.js';
import { STRATA_RUNTIME } from './runtime.js';
import { setStrataEngineRef } from './host-ref.js';
import { setStrataHost, type StrataPluginHost } from './host.js';

/** Release archives this installer may read: the engine channel and the
 *  front-end. Shape components (`strata-q4-lite` / `strata-hy4` / …) are
 *  installed by the shape module, never here. */
const strataReleaseAsset = (name: string): boolean =>
  name.startsWith('strata-engine-') || name.startsWith('strata-control-') || name.startsWith('strata-terminal-');

/** Measured size of the pinned engine archive for one platform + target tail.
 *  The table carries the vendor's real byte count, so the card needs no second
 *  copy of it (a drift twin is exactly how an "approximate" size goes stale). */
function strataEngineBytes(platform: string, variant: string): number {
  return strataPackages().find(
    (row) => row.kind === 'engine' && row.platform === platform && row.variant === variant,
  )?.size ?? 0;
}

function strataTargetLabel(id: string): string {
  if (id === 'cuda12') return 'CUDA 12';
  if (id === 'cuda13') return 'CUDA 13';
  if (id === 'sycl') return 'SYCL (Intel Arc)';
  if (id === 'hip-halo') return 'ROCm (Strix Halo)';
  if (id === 'hip-rdna2') return 'ROCm (RDNA2)';
  if (id === 'hip-rdna3') return 'ROCm (RDNA3)';
  if (id.startsWith('hip-')) return `ROCm (${id.slice(4).toUpperCase()})`;
  return id;
}

/** The engine definition, engine-owned: target table, asset match, release
 *  listing. Assembled once at module load; `createPlugin` stamps the loader's
 *  source and hands the ref to the shape installer. */
const STRATA_DEF: EngineDef = {
    id: 'strata',
    legacyHomeDirectory: 'strata',
    name: 'Strata',
    repo: STRATA_REPO,
    description: 'MoE expert-offload engine that runs huge models on small VRAM; OpenAI/Anthropic-compatible API',
    binaryNames: ['strata-engine', 'strata', 'strata-control'],
    // The vision encoder rides every build but is not a server binary: the
    // front-end spawns it as a child only when the generated config has a vision
    // block, and the layout refuses to write one without this file (ADR-0045 §12).
    // Absent, the run is text-only with no error — so the console reports it.
    companionBinaries: ['strata-vision'],
    targets: (platform, arch) => {
      if (platform === 'darwin') {
        if (arch !== 'arm64') return [];
        return [
          { id: 'metal', backend: 'metal', label: 'Metal (Apple Silicon)', requires: ['apple-metal'], approxBytes: strataEngineBytes('macos-arm64', 'metal') },
        ];
      }
      const osTag = platform === 'win32' ? 'windows-x86_64' : arch === 'x64' ? 'linux-x86_64' : arch === 'arm64' ? 'linux-aarch64' : null;
      if (!osTag) return [];
      const ids: string[] = platform === 'win32'
        ? ['cuda12', 'cuda13', 'hip-rdna2', 'hip-rdna3', 'hip-rx9070']
        : arch === 'x64'
          ? ['cuda12', 'cuda13', 'hip-halo', 'hip-rx6000', 'hip-rx7900', 'hip-rx9070', 'sycl']
          : ['cuda13'];
      return ids.map((id) => {
        const backend = id.startsWith('cuda') ? 'cuda' : id.startsWith('hip') ? 'rocm' : 'sycl';
        const requires: EngineDep[] = backend === 'cuda' ? ['nvidia-driver'] : backend === 'rocm' ? ['amd-rocm'] : ['intel-sycl'];
        // Table variants spell the asset tail (`cuda-cuda13`), not the target id.
        const tail = id.startsWith('cuda') ? `cuda-${id}` : id;
        return { id, backend, label: strataTargetLabel(id), requires, approxBytes: strataEngineBytes(osTag, tail) } satisfies EngineTarget;
      });
    },
    /** Console display order: directly behind llama.cpp (which declares 0). */
    consoleRank: 1,
    matchAssets: ({ platform, arch, targetId, assets }) => {
      const osTag = platform === 'win32' ? 'windows-x86_64' : platform === 'darwin' ? (arch === 'arm64' ? 'macos-arm64' : null) : arch === 'x64' ? 'linux-x86_64' : arch === 'arm64' ? 'linux-aarch64' : null;
      if (!osTag) return null;
      // Asset tail is `<backend>[-<variant>][-<build variant>]`: Windows CUDA ids
      // carry BOTH (`cuda-cuda12` for target `cuda12`), the Linux CUDA build
      // drops the duplication (`cuda12`), and a release may ship only a build
      // variant of it (`cuda12-noavx2-experimental`). Matching on the exact
      // suffix refused releases that ARE installable — the fresh-machine bug
      // this tolerant match fixes — so the tail is compared by its leading
      // token and an extra `-<variant>` suffix is accepted, exact spelling first.
      const tail = targetId.startsWith('cuda') ? `cuda-${targetId}` : targetId;
      // A CUDA target has two spellings on the release: `cuda-<id>` (Windows) and
      // `<id>` (Linux). Both name the same backend.
      const spellings = targetId.startsWith('cuda') ? [tail, targetId] : [tail];
      const prefix = 'strata-engine-';
      const middle = `-${osTag}-`;
      const candidates: { name: string; version: string; exact: boolean }[] = [];
      for (const asset of assets) {
        if (!asset.startsWith(prefix) || !asset.endsWith('.tar.gz')) continue;
        const at = asset.indexOf(middle, prefix.length);
        if (at < 0) continue;
        const version = asset.slice(prefix.length, at);
        const variant = asset.slice(at + middle.length, -'.tar.gz'.length);
        const exact = spellings.includes(variant);
        // `<spelling>`, or `<spelling>-<build variant>` (noavx2-experimental).
        const buildVariant = !exact && spellings.some((spelling) => variant.startsWith(`${spelling}-`));
        if (!exact && !buildVariant) continue;
        candidates.push({ name: asset, version, exact });
      }
      if (candidates.length === 0) return null;
      // Newest engine build wins, then the exact spelling over a build variant.
      candidates.sort((a, b) => compareVersions(b.version, a.version) || Number(b.exact) - Number(a.exact));
      const matched = candidates[0];
      // The front-end is a separate archive from the engine, but its version
      // does NOT track the engine build: the vendor pairs a 0.1.73 engine with
      // control 0.1.75.2, so an exact-version lookup would leave every fresh
      // install with an engine and no front-end. Windows ships a zip; every
      // other target a tar.gz. The vendor has used BOTH `strata-control-`
      // (current) and `strata-terminal-` (the 0.1.69 line), so both spellings
      // are probed — a rename must not leave a fresh install without a
      // front-end. Prefer an exact engine-version match when the release has
      // one, otherwise take the newest matching archive. Absent → the engine
      // still installs, and launch names the missing front-end.
      const controlExt = osTag.startsWith('windows') ? 'zip' : 'tar.gz';
      const controlSuffix = `-${osTag}.${controlExt}`;
      const controls: { asset: string; version: string }[] = [];
      for (const asset of assets) {
        for (const family of ['strata-control-', 'strata-terminal-']) {
          if (!asset.startsWith(family) || !asset.endsWith(controlSuffix)) continue;
          const version = asset.slice(family.length, -controlSuffix.length);
          if (version) controls.push({ asset, version });
        }
      }
      controls.sort((a, b) => compareVersions(b.version, a.version));
      const control = (controls.find((row) => row.version === matched.version) ?? controls[0])?.asset;
      return {
        assets: [matched.name],
        version: matched.version,
        ...(control ? { companions: [{ asset: control, dest: strataRuntimeDir() }] } : {}),
      };
    },
    resolveRelease: async () => {
      // A TABLE read, not a network call. The app tag carries installers, the
      // front-end and per-model shape engines, while each engine archive stays
      // on the release that built it (general `strata-engine` 0.1.73 on v0.2.25,
      // `strata-q4-lite` 0.1.75.1 on v0.2.28, `strata-hy4` 0.1.67 on v0.2.21) —
      // only a per-asset table can name those tags, and the vendor's feed that
      // used to is one more release asset behind a redirect chain. `--write` on
      // the generator refreshes the table; nothing here can time out.
      const assets: string[] = [];
      const assetUrls: Record<string, string> = {};
      const digests: Record<string, string> = {};
      for (const row of strataPackages()) {
        if (!strataReleaseAsset(row.asset) || assets.includes(row.asset)) continue;
        assets.push(row.asset);
        assetUrls[row.asset] = strataPackageUrl(row);
        digests[row.asset] = row.sha256;
      }
      if (!assets.some((name) => name.startsWith('strata-engine-'))) {
        throw new Error('the pinned Strata table carries no engine archive; run `bun run models:index --write`');
      }
      return { tag: strataReleaseTag(), assets, assetUrls, digests };
    },
    runtime: STRATA_RUNTIME,
    recommendTarget: ({ platform, arch, nvidia, cudaMajor }) => {
      if (platform === 'darwin') return arch === 'arm64' ? 'metal' : null;
      if (!nvidia) return null;
      // Strata's arm64 Linux build only exists for CUDA 13.
      return arch === 'arm64' ? (cudaMajor >= 13 ? 'cuda13' : null) : cudaMajor >= 13 ? 'cuda13' : 'cuda12';
  },
};

export { STRATA_DEF };

