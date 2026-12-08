/**
 * Engine registry for the Local Models console (llama.cpp / Strata).
 *
 * An ENGINE is a locally-installed inference server the gateway can reach over
 * its OpenAI-compatible HTTP API. This module owns the per-engine catalog:
 * which build targets exist for the running platform/arch, how a target maps
 * onto GitHub release assets, and how the newest usable release is resolved.
 * The download/unpack/state half lives in `install.ts`.
 *
 * Asset realities this is written against (checked 2026-11):
 * - llama.cpp (`ggml-org/llama.cpp`): binaries ride PRERELEASE tags (`b12722`);
 *   the stable `v*` tags (`v1.1.0`) carry ONLY a `nightly-tag.txt` pointer
 *   file and no binaries at all. A release therefore counts only when it
 *   ships a `llama-<tag>-bin-*` asset — a fresh stable tag sits at the TOP of
 *   the release list and would otherwise shadow every `b*` build behind its
 *   pointer file. A target resolves by exact asset name `llama-<tag>-bin-<asset>`
 *   over the release list, first binary release wins. CUDA targets need a
 *   SECOND asset (`cudart-*`) downloaded alongside the main one; its Windows
 *   spelling has no tag while the Ubuntu one does.
 * - Strata (`Niko1221/Strata`): the app release (v0.2.28) is NOT the engine
 *   release. App tags carry installers, the control bundle and per-model shape
 *   engines only; the general engine archives stay pinned to the release that
 *   built them (the `strata-engine` channel on v0.2.25, `strata-hy4` on
 *   v0.2.21 …). Which tag holds which archive is therefore a TABLE
 *   (`strata-assets.ts`, generated), not something to resolve online: the
 *   vendor's feed was one more release asset behind a redirect chain and a
 *   failed read left an install with no answer. Engine assets are
 *   `strata-engine-<engineVer>-<os>-<arch>-<backend>[-<variant>].tar.gz` where
 *   the engine version is INDEPENDENT of both the app tag and the release the
 *   asset lives on — it is parsed out of the matched asset name. The control
 *   bundle (`strata-control-<controlVer>-<os>-<arch>`) is the front-end and is
 *   installed beside the engine, not into the engine directory; its version is
 *   independent of the engine build too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { githubHeaders } from '../harness/common/github.js';
import { buildLlmAsmSource, LLM_ASM_TARGET_SPECS } from './llmasm/install.js';
import { LLM_ASM_RUNTIME, llmAsmTargetForGpu, llmAsmTargetTable } from './llmasm/runtime.js';
import type {
  EngineAsset,
  EngineCatalog,
  EngineFieldSpec,
  EngineProfileGroup,
  EngineRefusalCode,
  EngineRefusalPart,
  EngineRunControls,
  EngineRuntime,
  EngineServeVerdict,
} from './engine-runtime.js';
import type { GgufMeta } from './gguf.js';
import { LLAMACPP_RUNTIME } from './llamacpp.js';
import { STRATA_RUNTIME, strataRuntimeDir } from './strata/index.js';
import { strataPackages, strataPackageUrl, strataReleaseTag } from './strata-assets.js';
import { localTransport } from './transport.js';
import type { InstallEvent } from './install.js';
/**
 * Known engine ids keep their autocomplete, but any registry id is accepted:
 * adding an engine must not require editing a union in three files (catalog,
 * routes, console). The registry below is the single source of truth.
 */
export type EngineId = 'llamacpp' | 'strata' | (string & {});

/** The machine facts a target recommendation reads (detect.ts builds it). */
export interface EngineDetectSummary {
  platform: string;
  arch: string;
  /** An NVIDIA driver answered nvidia-smi. */
  nvidia: boolean;
  /** Driver-reported CUDA major version (0 without an NVIDIA stack). */
  cudaMajor: number;
  /** A ROCm/HIP userspace was found. */
  amdRocm: boolean;
  /** A Vulkan loader was found. */
  vulkan: boolean;
  /** Driver-reported GPU names (nvidia-smi), for engines whose kernels are
   *  silicon-EXACT (hand-assembled SASS is not portable the way PTX is) and
   *  must recommend by GPU family, not merely by vendor presence. */
  gpuNames: string[];
}

/**
 * One row of an engine's FULL target table — the vendor's own target list,
 * ordered as the vendor presents it, each with a per-machine verdict. Rows the
 * vendor cannot build are DECLARED, not hidden: the console can say WHY a
 * mainstream card or a CPU-only box is unsupported instead of showing nothing.
 * Display-only — what can actually be installed stays gated by `targets()`.
 */
export interface EngineTargetTable {
  /** The vendor's target id (an install record's `target` when buildable). */
  id: string;
  label: string;
  /** `installable` — this machine can build AND run it. `unusable` — the
   *  vendor ships it, but it cannot serve HERE (platform, no matching GPU).
   *  `no-kernels` — the vendor has not written the pack for it. */
  state: 'installable' | 'unusable' | 'no-kernels';
  reason: string;
}

export type EngineDep = 'nvidia-driver' | 'vulkan' | 'amd-rocm' | 'intel-sycl' | 'apple-metal' | 'cpu';

export interface EngineTarget {
  /** Stable id the console sends back (`vulkan-x64`, `cuda12`, `hip-rdna3`). */
  id: string;
  /** Backend family, for grouping and dep detection (`cuda`, `vulkan`, …). */
  backend: string;
  label: string;
  /** Dependency ids that must check OK before this target is recommended. */
  requires: EngineDep[];
  /** Approximate download size in bytes, 0 when unknown (console display only). */
  approxBytes: number;
}

export interface EngineDef {
  id: EngineId;
  name: string;
  repo: string;
  /** One-line description the console shows on the engine card. */
  description: string;
  /**
   * i18n key of that description, when the console should translate it. The
   * engine supplies it, so the console never picks a sentence by engine NAME —
   * a new engine gets its own card text by declaring it here (ADR-0045).
   */
  descriptionKey?: string;
  /** Main server binary names to look for after unpacking. */
  binaryNames: string[];
  /**
   * Files every build of this engine ships BESIDE its server binary that a
   * DECLARED FEATURE needs (`strata-vision` runs Strata's vision sidecar). A
   * missing one must never refuse a launch — it costs the feature, not the run —
   * which is exactly why it has to be reported: without this a deleted file
   * turned into a silent text-only launch. Names are extension-less; the check
   * is a stat at READ time (`missingCompanionBinaries`), so the answer follows
   * the disk rather than the install record.
   */
  companionBinaries?: string[];
  targets: (platform: NodeJS.Platform, arch: string) => EngineTarget[];
  /**
   * Match the release assets for one target. `assets` are the release's asset
   * names; returns the download URLs' asset names (main first) plus the
   * engine version, or null when the target has no asset in this release.
   */
  matchAssets: (ctx: AssetMatchContext) => MatchedAssets | null;
  /** Release listing shape differs per engine (prerelease stream vs latest). */
  resolveRelease: (fetchImpl: typeof fetch, signal?: AbortSignal) => Promise<ResolvedRelease>;
  /**
   * Tags the console's version picker offers, newest first. Optional: a single
   * stable channel needs nothing but `resolveRelease`. Present where the tag
   * IS the version choice (llama.cpp's nightly `b*` stream) — the route must
   * not know which engines those are.
   */
  listTags?: (fetchImpl: typeof fetch, signal?: AbortSignal) => Promise<string[]>;
  /**
   * The engine's own build, run ONCE on the unpacked install directory before
   * any binary is looked for (ADR-0045 §5). Some engines ship as SOURCE — a
   * release with no binaries for any target — and compile with their own
   * toolchain (`nasm`, `make`) at install time. Absent = the release carries
   * ready binaries, and nothing runs between unpack and the record write. A
   * refusal aborts the install with the engine's own code; progress lines go
   * out as `build-log` events on the same stream the download ticks use.
   */
  postInstall?: (ctx: {
    installDir: string;
    version: string;
    target: string;
    emit: (event: InstallEvent) => void;
    signal?: AbortSignal;
  }) => Promise<{ ok: true } | { ok: false; code: string; error: string }>;
  /**
   * How this engine is LAUNCHED: file gate, placement authority, argv, and the
   * operator profile it needs. Absent means the engine is install-only (the
   * console lists it but the run page never offers it).
   */
  runtime?: EngineRuntime;
  /** Default build target for this machine; null = nothing detected. */
  recommendTarget?: (detect: EngineDetectSummary) => string | null;
  /** The vendor's FULL target table with a per-machine verdict (see
   *  EngineTargetTable). Absent = the `targets()` list is the whole story. */
  targetTable?: (detect: EngineDetectSummary) => EngineTargetTable[];
}

export interface AssetMatchContext {
  platform: NodeJS.Platform;
  arch: string;
  targetId: string;
  /** Release tag (`b12722`, `v0.2.21`). */
  tag: string;
  /** Asset names present in the release. */
  assets: string[];
}

export interface MatchedAssets {
  /** Asset names to download, main binary archive first. */
  assets: string[];
  /** Engine version to record (`b12722`, `0.1.67`). */
  version: string;
  /**
   * Archives extracted somewhere other than the engine install directory.
   * Strata's control bundle (the Python front-end) lands in the gateway's
   * runtime directory, once, shared by every build target.
   */
  companions?: { asset: string; dest: string }[];
}

export interface ResolvedRelease {
  /** Release tag the console shows (`b12722`, `v0.2.27`). */
  tag: string;
  assets: string[];
  /**
   * Full download URL per asset name, when the archive lives on a DIFFERENT
   * release than `tag` (Strata's engine archives are pinned to the releases
   * that built them, while `tag` is the newest app tag). Absent entries fall
   * back to the canonical `releases/download/<tag>/<asset>` URL.
   */
  assetUrls?: Record<string, string>;
  /** Published sha256 per asset name (Strata's table carries them). A
   *  download with a digest is verified before it is unpacked. */
  digests?: Record<string, string>;
}

const MB = 1024 * 1024;

/**
 * A llama.cpp release only counts when it carries real binaries: the stable
 * `v*` tags ship ONLY a `nightly-tag.txt` pointer, and a mid-upload release
 * may have no asset yet — either would otherwise win the release walk over
 * the `b*` build every target matcher needs.
 */
const llamaReleaseHasBinaries = (tag: string, assets: string[]): boolean =>
  tag !== '' && assets.some((name) => name.startsWith(`llama-${tag}-bin-`));

const LLAMACPP_ASSET_BYTES: Record<string, number> = {
  // Measured sizes of recent nightly assets; refreshed targets fall back to 0.
  'win-cpu-x64.zip': 24 * MB,
  'win-cpu-arm64.zip': 12 * MB,
  'win-vulkan-x64.zip': 37 * MB,
  'win-vulkan-arm64.zip': 25 * MB,
  'win-cuda-12.4-x64.zip': 342 * MB,
  'win-cuda-13.5-x64.zip': 215 * MB,
  'win-cuda-13.5-arm64.zip': 203 * MB,
  'win-rocm-10.0-x64.zip': 272 * MB,
  'win-sycl-x64.zip': 165 * MB,
  'ubuntu-x64.tar.gz': 22 * MB,
  'ubuntu-arm64.tar.gz': 18 * MB,
  'ubuntu-vulkan-x64.tar.gz': 35 * MB,
  'ubuntu-vulkan-arm64.tar.gz': 28 * MB,
  'ubuntu-cuda-12.8-x64.tar.gz': 210 * MB,
  'ubuntu-cuda-13.5-x64.tar.gz': 214 * MB,
  'ubuntu-cuda-13.5-arm64.tar.gz': 209 * MB,
  'ubuntu-rocm-10.0-x64.tar.gz': 264 * MB,
  'ubuntu-sycl-fp16-x64.tar.gz': 66 * MB,
  'macos-arm64.tar.gz': 16 * MB,
  'macos-x64.tar.gz': 11 * MB,
};

/** Measured size of the pinned engine archive for one platform + target tail.
 *  The table carries the vendor's real byte count, so the card needs no second
 *  copy of it (a drift twin is exactly how an "approximate" size goes stale). */
function strataEngineBytes(platform: string, variant: string): number {
  return strataPackages().find(
    (row) => row.kind === 'engine' && row.platform === platform && row.variant === variant,
  )?.size ?? 0;
}

const LLAMACPP: EngineDef = {
  id: 'llamacpp',
  name: 'llama.cpp',
  repo: 'ggml-org/llama.cpp',
  description: 'llama-server speaks the OpenAI-compatible API; CPU/Vulkan/CUDA/ROCm/SYCL/Metal backends',
  descriptionKey: 'localModels.descLlamacpp',
  binaryNames: ['llama-server', 'llama-cli'],
  targets: (platform, arch) => {
    if (platform === 'win32') {
      const targets: EngineTarget[] = [
        { id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: LLAMACPP_ASSET_BYTES[`win-cpu-${arch}.zip`] ?? 0 },
        { id: 'vulkan', backend: 'vulkan', label: 'Vulkan', requires: ['vulkan'], approxBytes: LLAMACPP_ASSET_BYTES[`win-vulkan-${arch}.zip`] ?? 0 },
      ];
      if (arch === 'x64') {
        targets.push(
          { id: 'cuda-12.4', backend: 'cuda', label: 'CUDA 12.4', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['win-cuda-12.4-x64.zip'] ?? 0 },
          { id: 'cuda-13.5', backend: 'cuda', label: 'CUDA 13.5', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['win-cuda-13.5-x64.zip'] ?? 0 },
          { id: 'rocm-10.0', backend: 'rocm', label: 'ROCm 10.0 (AMD)', requires: ['amd-rocm'], approxBytes: LLAMACPP_ASSET_BYTES['win-rocm-10.0-x64.zip'] ?? 0 },
          { id: 'sycl', backend: 'sycl', label: 'SYCL (Intel)', requires: ['intel-sycl'], approxBytes: LLAMACPP_ASSET_BYTES['win-sycl-x64.zip'] ?? 0 },
        );
      } else {
        targets.push(
          { id: 'cuda-13.5', backend: 'cuda', label: 'CUDA 13.5', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['win-cuda-13.5-arm64.zip'] ?? 0 },
        );
      }
      return targets;
    }
    if (platform === 'linux') {
      const targets: EngineTarget[] = [
        { id: 'cpu', backend: 'cpu', label: 'CPU', requires: ['cpu'], approxBytes: LLAMACPP_ASSET_BYTES[`ubuntu-${arch}.tar.gz`] ?? 0 },
        { id: 'vulkan', backend: 'vulkan', label: 'Vulkan', requires: ['vulkan'], approxBytes: LLAMACPP_ASSET_BYTES[`ubuntu-vulkan-${arch}.tar.gz`] ?? 0 },
      ];
      if (arch === 'x64') {
        targets.push(
          { id: 'cuda-12.8', backend: 'cuda', label: 'CUDA 12.8', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['ubuntu-cuda-12.8-x64.tar.gz'] ?? 0 },
          { id: 'cuda-13.5', backend: 'cuda', label: 'CUDA 13.5', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['ubuntu-cuda-13.5-x64.tar.gz'] ?? 0 },
          { id: 'rocm-10.0', backend: 'rocm', label: 'ROCm 10.0 (AMD)', requires: ['amd-rocm'], approxBytes: LLAMACPP_ASSET_BYTES['ubuntu-rocm-10.0-x64.tar.gz'] ?? 0 },
          { id: 'sycl', backend: 'sycl', label: 'SYCL (Intel)', requires: ['intel-sycl'], approxBytes: LLAMACPP_ASSET_BYTES['ubuntu-sycl-fp16-x64.tar.gz'] ?? 0 },
        );
      } else {
        targets.push(
          { id: 'cuda-13.5', backend: 'cuda', label: 'CUDA 13.5', requires: ['nvidia-driver'], approxBytes: LLAMACPP_ASSET_BYTES['ubuntu-cuda-13.5-arm64.tar.gz'] ?? 0 },
        );
      }
      return targets;
    }
    if (platform === 'darwin') {
      return [
        { id: 'metal', backend: 'metal', label: 'Metal (Apple Silicon / AMD)', requires: ['apple-metal'], approxBytes: LLAMACPP_ASSET_BYTES[`macos-${arch}.tar.gz`] ?? 0 },
      ];
    }
    return [];
  },
  matchAssets: ({ platform, arch, targetId, tag, assets }) => {
    const asset = llamaAssetFor(platform, arch, targetId);
    if (!asset) return null;
    const main = `llama-${tag}-bin-${asset.file}`;
    if (!assets.includes(main)) return null;
    const downloads = [main];
    if (asset.cudart) {
      // Windows cudart assets have no tag in the name; Ubuntu ones do.
      const cudart = platform === 'win32' ? asset.cudart : asset.cudart.replace('{tag}', tag);
      if (assets.includes(cudart)) downloads.push(cudart);
    }
    return { assets: downloads, version: tag };
  },
  resolveRelease: async (fetchImpl, signal) => {
    // The binaries ride prerelease `b*` tags; `/releases/latest` points at the
    // stable tag, which ships only a nightly pointer file. Walk the list and
    // take the first release carrying REAL binaries — a pointer-only (or
    // still-uploading) release is skipped, and the target matcher rejects any
    // target the picked release has no asset for.
    const res = await fetchImpl('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30', {
      headers: githubHeaders(),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`llama.cpp release lookup failed (${res.status})`);
    }
    const list = (await res.json()) as Array<{ tag_name?: unknown; assets?: Array<{ name?: unknown }> }>;
    for (const release of Array.isArray(list) ? list : []) {
      const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
      const assets = Array.isArray(release.assets)
        ? release.assets.map((a) => (typeof a.name === 'string' ? a.name : '')).filter(Boolean)
        : [];
      if (llamaReleaseHasBinaries(tag, assets)) return { tag, assets };
    }
    throw new Error('llama.cpp release list has no binary release');
  },
  listTags: async (fetchImpl, signal) => {
    // Nightly `b*` tags ARE the version choice here, so the picker offers the
    // recent stream — minus any tag no target could install from (a stable
    // `v*` tag ships only the nightly pointer file). Asset availability per
    // tag is re-checked on install.
    try {
      const res = await fetchImpl('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15', {
        headers: githubHeaders(),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) return [];
      const list = (await res.json()) as Array<{ tag_name?: unknown; assets?: Array<{ name?: unknown }> }>;
      return (Array.isArray(list) ? list : [])
        .filter((release) => {
          const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
          const assets = Array.isArray(release.assets)
            ? release.assets.map((a) => (typeof a.name === 'string' ? a.name : '')).filter(Boolean)
            : [];
          return llamaReleaseHasBinaries(tag, assets);
        })
        .map((release) => release.tag_name as string);
    } catch {
      return [];
    }
  },
  runtime: LLAMACPP_RUNTIME,
  recommendTarget: ({ platform, arch, nvidia, cudaMajor, amdRocm, vulkan }) => {
    if (platform === 'darwin') return 'metal';
    if (nvidia) {
      // CUDA 13 drivers run the 13.5 builds; older drivers get the 12.x pair.
      if (arch === 'arm64') return 'cuda-13.5';
      return cudaMajor >= 13 ? 'cuda-13.5' : `cuda-${platform === 'win32' ? '12.4' : '12.8'}`;
    }
    if (amdRocm) return 'rocm-10.0';
    if (vulkan) return 'vulkan';
    return 'cpu';
  },
};

/** llama.cpp asset spelling for one platform/arch/target; null = unsupported. */
function llamaAssetFor(platform: NodeJS.Platform, arch: string, targetId: string): { file: string; cudart?: string } | null {
  if (platform === 'win32') {
    if (targetId === 'cpu') return { file: `win-cpu-${arch}.zip` };
    if (targetId === 'vulkan') return { file: `win-vulkan-${arch}.zip` };
    if (arch === 'x64' && targetId === 'cuda-12.4') return { file: 'win-cuda-12.4-x64.zip', cudart: 'cudart-llama-bin-win-cuda-12.4-x64.zip' };
    if (targetId === 'cuda-13.5') return { file: `win-cuda-13.5-${arch}.zip`, cudart: `cudart-llama-bin-win-cuda-13.5-${arch}.zip` };
    if (arch === 'x64' && targetId === 'rocm-10.0') return { file: 'win-rocm-10.0-x64.zip' };
    if (arch === 'x64' && targetId === 'sycl') return { file: 'win-sycl-x64.zip' };
    return null;
  }
  if (platform === 'linux') {
    if (targetId === 'cpu') return { file: `ubuntu-${arch}.tar.gz` };
    if (targetId === 'vulkan') return { file: `ubuntu-vulkan-${arch}.tar.gz` };
    if (arch === 'x64' && targetId === 'cuda-12.8') return { file: 'ubuntu-cuda-12.8-x64.tar.gz', cudart: 'cudart-llama-b{tag}-bin-ubuntu-cuda-12.8-x64.tar.gz' };
    if (targetId === 'cuda-13.5') return { file: `ubuntu-cuda-13.5-${arch}.tar.gz`, cudart: `cudart-llama-b{tag}-bin-ubuntu-cuda-13.5-${arch}.tar.gz` };
    if (arch === 'x64' && targetId === 'rocm-10.0') return { file: 'ubuntu-rocm-10.0-x64.tar.gz' };
    if (arch === 'x64' && targetId === 'sycl') return { file: 'ubuntu-sycl-fp16-x64.tar.gz' };
    return null;
  }
  if (platform === 'darwin') {
    if (targetId === 'metal') return { file: `macos-${arch}.tar.gz` };
    return null;
  }
  return null;
}

/**
 * One release resolution may need a feed read AND the fallback release walk,
 * so both share one deadline. Without it a stalled GitHub socket held the
 * availability probe (and the install click) open forever — the local-model
 * plane must fail visibly instead.
 */
export const ENGINE_RELEASE_TIMEOUT_MS = 25_000;

function releaseDeadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ENGINE_RELEASE_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Release archives this installer may read: the engine channel and the
 *  front-end. Shape components (`strata-q4-lite` / `strata-hy4` / …) are
 *  installed by `strata-shapes.ts`, never here. */
const strataReleaseAsset = (name: string): boolean =>
  name.startsWith('strata-engine-') || name.startsWith('strata-control-') || name.startsWith('strata-terminal-');



const STRATA: EngineDef = {
  id: 'strata',
  name: 'Strata',
  repo: 'Niko1221/Strata',
  description: 'MoE expert-offload engine that runs huge models on small VRAM; OpenAI/Anthropic-compatible API',
  descriptionKey: 'localModels.descStrata',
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
      return { id, backend, label: strataTargetLabel(id), requires, approxBytes: strataEngineBytes(osTag, tail) };
    });
  },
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
  // Lazy on purpose. The `strata` module sits in a load-time cycle with this
  // module (strata → strata-shapes → engines → strata), so READing the binding
  // while this object literal is evaluated throws `Cannot access
  // 'STRATA_RUNTIME' before initialization` whenever a `strata/*` module is the
  // entry. A getter defers the read to first use, after both modules have
  // finished evaluating.
  get runtime() {
    return STRATA_RUNTIME;
  },
  recommendTarget: ({ platform, arch, nvidia, cudaMajor }) => {
    if (platform === 'darwin') return arch === 'arm64' ? 'metal' : null;
    if (!nvidia) return null;
    // Strata's arm64 Linux build only exists for CUDA 13.
    return arch === 'arm64' ? (cudaMajor >= 13 ? 'cuda13' : null) : cudaMajor >= 13 ? 'cuda13' : 'cuda12';
  },
};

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

/* ------------------------------------------------------------------------- *
 * llm.asm — pure-assembly SM86 engine, installed as SOURCE (ADR-0045 §5)
 * ------------------------------------------------------------------------- */

/**
 * The repository IS the distribution: no GitHub releases, so `resolveRelease`
 * pins the current `main` commit and `postInstall` runs the engine's own
 * `make`. The commit-pinned codeload URL keeps every install reproducible
 * from the displayed version (the short sha).
 */
const LLMASM: EngineDef = {
  id: 'llm-asm',
  name: 'llm.asm',
  repo: 'alesha-pro/llm.asm',
  description: 'Pure x86-64 NASM + hand-written NVIDIA SASS inference engine (Ampere SM86 production, Blackwell SM120 dense); Linux static ELF with an OpenAI-compatible HTTP/SSE endpoint.',
  descriptionKey: 'localModels.descLlmAsm',
  binaryNames: ['llm-asm'],
  companionBinaries: [], // the build's own output set is target-scoped (see llmasm/install.ts)
  targets: (platform, arch) => platform === 'linux' && arch === 'x64'
    ? Object.values(LLM_ASM_TARGET_SPECS).map((spec) => ({
        id: spec.id,
        backend: 'cuda' as const,
        label: spec.id === 'sm86' ? 'NVIDIA Ampere (SM86, source build)' : 'NVIDIA Blackwell (SM120, source build)',
        requires: ['nvidia-driver'],
        approxBytes: 0,
      }))
    : [],
  matchAssets: ({ platform, arch, targetId, tag }) => {
    if (platform !== 'linux' || arch !== 'x64' || !(targetId in LLM_ASM_TARGET_SPECS)) return null;
    // ONE declared asset: the source archive itself. The binaries do not
    // exist until postInstall runs; there is nothing else to match.
    return { assets: [`llm-asm-${tag}-source.tar.gz`], version: tag };
  },
  resolveRelease: async (fetchImpl, signal) => {
    const res = await fetchImpl('https://api.github.com/repos/alesha-pro/llm.asm/commits/main', {
      headers: githubHeaders(),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`llm.asm commit lookup failed (${res.status})`);
    }
    const commit = (await res.json()) as { sha?: unknown };
    const sha = typeof commit.sha === 'string' ? commit.sha : '';
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('llm.asm commit lookup returned no commit sha');
    const tag = sha.slice(0, 7);
    const asset = `llm-asm-${tag}-source.tar.gz`;
    return { tag, assets: [asset], assetUrls: { [asset]: `https://codeload.github.com/alesha-pro/llm.asm/tar.gz/${sha}` } };
  },
  postInstall: ({ installDir, emit, signal, target }) => buildLlmAsmSource({ installDir, target, emit, ...(signal ? { signal } : {}) }),
  get runtime() {
    return LLM_ASM_RUNTIME;
  },
  recommendTarget: ({ platform, arch, nvidia, gpuNames }) => {
    if (platform !== 'linux' || arch !== 'x64' || !nvidia) return null;
    // SASS is silicon-exact: the GPU NAME decides the ISA. A card matching
    // neither table is present but cannot run any target — recommend nothing
    // rather than an install that can never serve.
    for (const name of gpuNames) {
      const target = llmAsmTargetForGpu(name);
      if (target) return target;
    }
    return null;
  },
  // The FULL vendor table — production, bring-up, scaffolds and the CPU
  // phase — each with this machine's verdict, rendered on the engines page.
  targetTable: llmAsmTargetTable,
};

/* ------------------------------------------------------------------------- *
 * The registry
 * ------------------------------------------------------------------------- */

/**
 * Live engine registry, in console order. Core engines are registered at import
 * time; a new engine (in-tree, a plugin, or a test double) calls
 * `registerEngine` and EVERY consumer — file gating, the run console, the plan
 * endpoint, target recommendations — picks it up without another edit. That is
 * the whole point of ADR-0045.
 */
// Strata FIRST on purpose: it only enters a model's choices when its layout
// resolves, so when both engines serve a MoE checkpoint the run page defaults to
// the specialized engine and llama.cpp (the permissive fallback) sits behind it.
// llm-asm is the same idea one step down: its serves() gates on the GGUF
// architecture AND a built install, so it only competes for the arches its
// kernels were written for. Order is the only ranking knob the console reads —
// never an engine-id branch.
const ENGINE_REGISTRY: EngineDef[] = [STRATA, LLMASM, LLAMACPP];

/** The registry as the catalog endpoint reads it. Mutated by `registerEngine`. */
export const ENGINES: EngineDef[] = ENGINE_REGISTRY;

export function engineById(id: string): EngineDef | null {
  return ENGINE_REGISTRY.find((engine) => engine.id === id) ?? null;
}

/** Add (or replace by id) one engine definition. */
export function registerEngine(engine: EngineDef): void {
  const at = ENGINE_REGISTRY.findIndex((existing) => existing.id === engine.id);
  if (at >= 0) ENGINE_REGISTRY[at] = engine;
  else ENGINE_REGISTRY.push(engine);
}

/** Drop one engine from the registry (test teardown; no route exposes this). */
export function unregisterEngine(id: string): boolean {
  const at = ENGINE_REGISTRY.findIndex((engine) => engine.id === id);
  if (at < 0) return false;
  ENGINE_REGISTRY.splice(at, 1);
  return true;
}

/** Every engine the gateway can launch (install-only entries excluded). */
export function launchableEngines(): EngineDef[] {
  return ENGINE_REGISTRY.filter((engine) => !!engine.runtime);
}

/* ------------------------------------------------------------------------- *
 * File → engine support
 * ------------------------------------------------------------------------- */

/** Who declares a file as PART of a model rather than a model of its own. */
export interface LayoutComponentOwner {
  /** The engine whose catalog declares the layout this part belongs to. */
  engineId: string;
  /** The family's title, for the operator-facing sentence. */
  family: string;
  /** The role the file plays in that layout (`dense`, `ple`, `vision`, …). */
  role: string;
}

/**
 * Catalog roles that ARE the model's own weights. `pack` is the anchor by
 * definition: a shape family's `.strata` pack, or the GGUF shard a `.gguf`
 * layout reads in place. Every other role names a part an engine assembles
 * into a model — a dense half whose experts live in `pack/experts.bin`, a PLE
 * table, a projector, a draft sidecar, a tokenizer — so such a file is never
 * a loadable checkpoint, for its own engine or any other.
 */
const ANCHOR_ROLES: ReadonlySet<string> = new Set(['pack']);

/** Basename of a catalog path, independent of the separator it was written with. */
function catalogBaseName(filePath: string): string {
  const at = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return (at >= 0 ? filePath.slice(at + 1) : filePath).toLowerCase();
}

/**
 * One engine's components, keyed by basename. Memoised by the CATALOG OBJECT,
 * not by engine id: an engine override (tests) hands back a fresh table, and
 * the cache must follow the table it was built from.
 */
const componentIndexes = new WeakMap<EngineCatalog, Map<string, LayoutComponentOwner>>();
const NO_COMPONENTS: Map<string, LayoutComponentOwner> = new Map();

function componentIndexFor(engine: EngineDef): Map<string, LayoutComponentOwner> {
  const catalog = engine.runtime?.catalog?.() ?? null;
  if (!catalog) return NO_COMPONENTS;
  const cached = componentIndexes.get(catalog);
  if (cached) return cached;
  const index = new Map<string, LayoutComponentOwner>();
  for (const family of catalog.families) {
    for (const model of family.models) {
      for (const file of model.files) {
        if (file.role === undefined || ANCHOR_ROLES.has(file.role)) continue;
        index.set(catalogBaseName(file.path), { engineId: engine.id, family: family.title, role: file.role });
      }
      // The projector a family pins is a component too, and it is a `.gguf`
      // like any other — a row for it would otherwise read as a model.
      if (model.mmproj) {
        index.set(catalogBaseName(model.mmproj.path), { engineId: engine.id, family: family.title, role: 'mmproj' });
      }
    }
  }
  componentIndexes.set(catalog, index);
  return index;
}

/**
 * The layout component this file is, when any engine's catalog declares it as
 * one (ADR-0045 §5).
 *
 * A ready-made pack anchors on its DENSE half, and that file is a `.gguf` — so
 * every other engine's `serves()` would happily claim it and the console would
 * offer a launch that loads half a model (no experts, no quality, no error).
 * The fact that settles it is the DECLARING catalog's role, not a filesystem
 * sniff inside another engine: an engine knows its own layout, never a
 * neighbour's directory conventions.
 */
export function layoutComponentFor(filePath: string): LayoutComponentOwner | undefined {
  const name = catalogBaseName(filePath);
  for (const engine of launchableEngines()) {
    const owner = componentIndexFor(engine).get(name);
    if (owner) return owner;
  }
  return undefined;
}

/** One engine's verdict about one file, plus the aggregate `runnable` list. */
export interface EngineSupport {
  /** Engines that can serve this file through the gateway's runner. */
  runnable: string[];
  /** True when the checkpoint declares routed experts (MoE). */
  moe: boolean;
  /**
   * Per-engine verdict, keyed by engine id — the console reads `serves`,
   * `family` and `reason` here, so no shared shape has to name an engine.
   */
  engines: Record<string, EngineServeVerdict>;
}

/**
 * Which engines can run one local file, given its parsed header and the
 * operator's stored profiles. Every answer comes from the engine's own
 * `runtime.serves()` — this function holds NO engine names, so a newly
 * registered engine (or a StubEngine test double) participates automatically.
 *
 * The one fact asked of every engine BEFORE its own answer: is this file a part
 * of some engine's declared model rather than a model? A part is only the
 * declaring engine's to launch, so every other engine is refused before its
 * extension-based `serves()` can claim a dense half as a runnable checkpoint.
 */
export function engineSupportFor(
  filePath: string,
  meta: GgufMeta | null,
  profiles: Record<string, unknown> = {}
): EngineSupport {
  const verdicts: Record<string, EngineServeVerdict> = {};
  const runnable: string[] = [];
  const component = layoutComponentFor(filePath);
  for (const engine of launchableEngines()) {
    if (component && component.engineId !== engine.id) {
      const owner = engineById(component.engineId)?.name ?? component.engineId;
      verdicts[engine.id] = {
        serves: false,
        family: false,
        reason: `this file is only the ${component.role} component of "${component.family}", which ${owner} launches together with the rest of that model — on its own it is not a loadable checkpoint`,
      };
      continue;
    }
    const verdict = engine.runtime!.serves({ modelPath: filePath, meta, profile: profiles[engine.id] });
    verdicts[engine.id] = verdict;
    if (verdict.serves) runnable.push(engine.id);
  }
  return {
    runnable,
    moe: (meta?.experts ?? 0) > 0,
    engines: verdicts,
  };
}

/** The serialisable half of a runtime the console renders (functions stripped). */
export interface EngineRuntimeInfo {
  /** Who resolves ctx/ngl: the gateway planner or the engine itself. */
  placement: 'gateway' | 'engine';
  /** Which shared run controls this engine takes. */
  accepts: EngineRunControls;
  /** Operator profile inputs; null = this engine needs none. */
  profile: { intro: string; groups: EngineProfileGroup[] } | null;
  /** Installation-level setup inputs (ADR-0045 §10); absent = nothing to set up. */
  setup?: { intro: string; fields: EngineFieldSpec[] };
  /** This engine ships its own model catalog (read via `/engines/:id/catalog`);
   *  absent = it does not, and the console shows no catalog tab. */
  catalog?: boolean;
  /** This engine runs on an optional drafter the gateway can fetch (the
   *  `/local-models/settings/drafter` row). Declared so the console never
   *  matches an engine id. */
  drafter?: boolean;
}

export function engineRuntimeInfo(engine: EngineDef): EngineRuntimeInfo | null {
  const runtime = engine.runtime;
  if (!runtime) return null;
  return {
    placement: runtime.placement,
    accepts: runtime.accepts,
    profile: runtime.profile ? { intro: runtime.profile.intro, groups: runtime.profile.groups } : null,
    ...(runtime.setup ? { setup: { intro: runtime.setup.intro, fields: runtime.setup.fields } } : {}),
    ...(runtime.catalog ? { catalog: true } : {}),
    ...(runtime.drafter ? { drafter: true } : {}),
  };
}

/** Default build target per engine for this machine. Keys ARE the registry's. */
export function recommendTargets(detect: EngineDetectSummary): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const engine of ENGINES) {
    out[engine.id] = engine.recommendTarget ? engine.recommendTarget(detect) : null;
  }
  return out;
}

/**
 * Why one catalog entry cannot RUN on this machine as it stands, in the
 * catalog's own vocabulary — or `ok`. Resolved before the click, because the
 * failure it prevents is expensive: an NVFP4 size is a 129 GB download that an
 * AMD or SYCL engine refuses only when it tries to start.
 *
 * The codes fall into two classes, and the difference decides whether a
 * DOWNLOAD is offered (`gateBlocksDownload`):
 *
 * - a MACHINE fact — `needs-nvidia`, and `unknown-requirement`, where the
 *   catalog named something this build cannot verify (fail closed) — describes
 *   weights that could never run here, so the transfer is refused.
 * - a MISSING PART or a stale one — `front-end-required`,
 *   `shape-engine-required`, `engine-not-installed`, `engine-too-old` — is
 *   something the engines page installs or updates. Those weights are still
 *   worth having (they are the expensive half), so the download is offered and
 *   the gate is a note beside it; the runtime verdict is what keeps the model
 *   unlaunchable until the part is there.
 *
 * The tokens are MACHINE facts (the same ones target recommendation reads),
 * never engine names, and the engine version floor is the catalog's own
 * `minEngine` — so a new engine participates by declaring its catalog, not by
 * a branch here.
 */
export type CatalogGate =
  | { ok: true }
  | {
    ok: false;
    code: EngineRefusalCode;
    /** What the two codes that name no installable part answer with: an engine
     *  version floor, or a requirement token this build cannot verify. */
    param?: string;
    /** The part that clears this gate, read off the engine's own asset table.
     *  The console renders the generic part note and links to `part.asset` for
     *  ANY code it does not know, so a new refusal needs no console edit. */
    part?: EngineRefusalPart;
  };

/** The two questions a gate asks of one installation part. A full `EngineAsset`
 *  satisfies it, so a caller passes the engine's `assets()` answer unchanged. */
export type CatalogPartFacts = Pick<EngineAsset, 'id' | 'kind' | 'name' | 'component' | 'installed'>;

/** `0.1.44` vs `0.1.69`; a missing side is 0, so `0.2` > `0.2.0`. */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/).map((piece) => Number.parseInt(piece, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function catalogModelGate(
  model: { minEngine?: string; requires?: string[] },
  opts: {
    engineVersion?: string;
    machine: EngineDetectSummary;
    /** The component this family's layout names, when it names one: the file is
     *  launched by that separate part, so the component is a peer of this
     *  engine and its install is what the gate asks for. Read from the layout
     *  by the caller (`launchedBy`), never matched by mechanism name here. */
    component?: string | undefined;
    engineInstalled?: boolean;
    /** The parts this engine declares, straight from its `assets()` table. The
     *  gate asks two questions of one row each — is the layout's component
     *  installed, is the front-end runtime on disk — and takes the asset ID to
     *  link from the SAME row, so no vendor id spelling lives in this module. */
    assets?: readonly CatalogPartFacts[];
  },
): CatalogGate {
  const parts = opts.assets ?? [];
  // A layout that names its own COMPONENT launches through a separate installed
  // engine, so it needs that part and NOT this engine's record: the component is
  // a peer. The trigger is the component (what the file IS), never a layout
  // `kind` — a fifth mechanism participates by declaring one, with no branch
  // here. The asset row that installs it carries the id the console links to.
  const component = opts.component;
  if (component !== undefined) {
    const part = parts.find((row) => row.component === component);
    if (!part?.installed) {
      return {
        ok: false,
        code: 'shape-engine-required',
        ...(part ? { part: { asset: part.id, name: component } } : {}),
      };
    }
  } else if (opts.engineInstalled === false) {
    return { ok: false, code: 'engine-not-installed' };
  }
  // EVERY launch of an engine that declares a front-end runtime goes THROUGH
  // it — a component-launched family as much as a general one, since the
  // front-end is what spawns the binary. No declaration = nothing to gate; the
  // engine-not-installed verdict above covers the whole installation being absent.
  const frontEnd = parts.find((row) => row.kind === 'front-end');
  if (frontEnd && !frontEnd.installed) {
    return { ok: false, code: 'front-end-required', part: { asset: frontEnd.id, name: frontEnd.name } };
  }
  if (model.minEngine && opts.engineVersion && compareVersions(opts.engineVersion, model.minEngine) < 0) {
    return { ok: false, code: 'engine-too-old', param: model.minEngine };
  }
  for (const token of model.requires ?? []) {
    if (token === 'nvidia') {
      if (!opts.machine.nvidia) return { ok: false, code: 'needs-nvidia' };
      continue;
    }
    // Fail CLOSED on a token this build cannot verify: the requirement exists
    // because the model breaks without it, so guessing "probably fine" would
    // reinstate exactly the silent failure the field prevents.
    return { ok: false, code: 'unknown-requirement', param: token };
  }
  return { ok: true };
}

/**
 * Whether a gate should refuse a DOWNLOAD, not merely annotate it.
 *
 * Only a machine fact does: no NVIDIA driver, or a requirement this build
 * cannot verify. Every other code names a part the engines page installs (or a
 * build it updates) — the weights do not need it, only the LAUNCH does, and the
 * runtime verdict already says so.
 */
export function gateBlocksDownload(gate: CatalogGate): boolean {
  return !gate.ok && (gate.code === 'needs-nvidia' || gate.code === 'unknown-requirement');
}

/** The version this gateway installed for one engine, when it did. */
export function installedEngineVersion(engineId: string): string | undefined {
  const rows = Object.values(readInstalledEngines()).filter((row) => row.engine === engineId);
  return rows.map((row) => row.version).sort((a, b) => compareVersions(b, a))[0];
}

/** Availability of one build target in the engine's current release. */
export interface EngineTargetAvailability {
  available: boolean;
  /** Engine version parsed from the matched asset (Strata ≠ release tag). */
  version?: string;
}

/** The release probe the console renders per engine card. */
export interface EngineAvailability {
  id: EngineId;
  /** Resolved release tag (`b12728`, `v0.2.22`); absent when the lookup failed. */
  tag?: string;
  /** Per catalog target of THIS platform; absent when the lookup failed. */
  targets?: Record<string, EngineTargetAvailability>;
  error?: string;
}

/**
 * Resolve the engine's current release and report which catalog targets it
 * actually ships — a target chip whose asset is missing is rendered disabled
 * instead of failing the install click after the operator committed to it.
 *
 * The default egress is the market's own (`localTransport`), so a proxy-only setup
 * probes over the proxy instead of leaking a direct GitHub dial. Both the
 * transport refusal and the release deadline come back as this row's `error`,
 * which the engine card renders — a probe that cannot run must SAY why.
 */
export async function probeEngineAvailability(engine: EngineDef, fetchImpl?: typeof fetch): Promise<EngineAvailability> {
  let release: ResolvedRelease;
  try {
    release = await engine.resolveRelease(fetchImpl ?? localTransport(), releaseDeadline());
  } catch (err) {
    return { id: engine.id, error: err instanceof Error ? err.message : 'release lookup failed' };
  }
  const targets: Record<string, EngineTargetAvailability> = {};
  for (const target of engine.targets(process.platform, process.arch)) {
    const matched = engine.matchAssets({
      platform: process.platform,
      arch: process.arch,
      targetId: target.id,
      tag: release.tag,
      assets: release.assets,
    });
    targets[target.id] = matched
      ? { available: true, ...(matched.version !== release.tag ? { version: matched.version } : {}) }
      : { available: false };
  }
  return { id: engine.id, tag: release.tag, targets };
}

/** Install root: `<ocrHome>/engines/<engineId>/<version>/`. */
export function engineInstallRoot(): string {
  return path.join(getOcrHomeDir(), 'engines');
}

/** The persisted per-install record (`engines/installed.json`). */
export interface InstalledEngine {
  engine: EngineId;
  version: string;
  target: string;
  installDir: string;
  /** Absolute paths of usable server binaries found after unpacking. */
  binaries: string[];
  installedAt: number;
  /**
   * Declared companion files this build is missing, derived at READ time and
   * never written back (`installedEnginesFor` adds it; the disk record has no
   * such key). Absent = the build is whole.
   */
  missing?: string[];
}

/**
 * State key for one install: `<engineId>:<target>` — an engine may keep
 * several build targets side by side (a CPU fallback next to the GPU build),
 * and the run console picks among them at launch time. Legacy rows keyed by
 * the bare engine id are normalised on READ (`record.engine + ':' + record.target`
 * is the same key their install wrote).
 */
export function engineInstallKey(engineId: string, target: string): string {
  return `${engineId}:${target}`;
}

export function engineStateFile(): string {
  return path.join(engineInstallRoot(), 'installed.json');
}

export function readInstalledEngines(): Record<string, InstalledEngine> {
  try {
    const parsed = JSON.parse(fs.readFileSync(engineStateFile(), 'utf8')) as Record<string, InstalledEngine>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, InstalledEngine> = {};
    for (const [key, record] of Object.entries(parsed)) {
      if (!record || typeof record !== 'object' || !record.engine || !record.target) continue;
      out[key.includes(':') ? key : engineInstallKey(record.engine, record.target)] = record;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeInstalledEngines(state: Record<string, InstalledEngine>): void {
  fs.mkdirSync(engineInstallRoot(), { recursive: true });
  fs.writeFileSync(engineStateFile(), `${JSON.stringify(state, null, 2)}\n`);
}

/** Installs of one engine (every target), sorted by target id. */
export function installedEnginesFor(engineId: string): InstalledEngine[] {
  return Object.values(readInstalledEngines())
    .filter((record) => record.engine === engineId)
    .sort((a, b) => a.target.localeCompare(b.target))
    .map((record) => {
      const missing = missingCompanionBinaries(engineId, record.binaries[0]);
      return missing.length > 0 ? { ...record, missing } : record;
    });
}

/**
 * Declared companion files a build is missing, from a READ-TIME stat beside
 * `binary` — the same directory every adapter resolves its auxiliaries from
 * (`path.dirname(engineExe)`), so the console's answer and the launch's answer
 * cannot disagree. Empty = the build is whole, or the engine declares none.
 */
export function missingCompanionBinaries(engineId: string, binary: string | undefined): string[] {
  const names = engineById(engineId)?.companionBinaries;
  if (!names?.length || !binary) return [];
  const dir = path.dirname(binary);
  return names
    .map((name) => (process.platform === 'win32' ? `${name}.exe` : name))
    .filter((file) => {
      try {
        return !fs.statSync(path.join(dir, file)).isFile();
      } catch {
        return true;
      }
    });
}

/** One install by engine + target, when present. */
export function installedEngineFor(engineId: string, target: string): InstalledEngine | null {
  return readInstalledEngines()[engineInstallKey(engineId, target)] ?? null;
}
