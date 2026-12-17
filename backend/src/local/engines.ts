/**
 * Engine registry for the Local Models console (llama.cpp / engine packages).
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
 * - Package engines: an engine publishing through a vendor APP release
 *   (installers, control bundles, per-model builds pinned independently)
 *   declares its release facts as a TABLE its package generates, never an
 *   online resolve — a vendor feed one release-asset behind a redirect chain
 *   left an install with no answer. Per-engine asset realities live in the
 *   engine's own package (ADR-0049 Amendment A).
 */
import fs from 'node:fs';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { migrateEngineStorage } from './engine-storage.js';
import { githubHeaders } from '../harness/common/github.js';
import { readLocalModelSettings, resolveEngineEnabled } from './settings.js';
import { effectiveCatalog } from './engine-catalog-store.js';
import type {
  EngineAsset,
  EngineCatalog,
  EngineProfileSpec,
  EngineSetupSpec,
  EngineRefusalCode,
  EngineRefusalPart,
  EngineRunControls,
  EngineRuntime,
  EngineServeVerdict,
} from './engine-runtime.js';
import type { GgufMeta } from './gguf.js';
import { LLAMACPP_RUNTIME } from './llamacpp.js';
import { localGitHubTransport } from './transport.js';

/**
 * Registry ids are open strings (ADR-0049 §2): a tree module registers at
 * boot, a package engine registers at plugin load, and neither may require
 * editing a union in three files. The registry below is the single source
 * of truth; the autocomplete-friendly members are gone because a closed
 * list was exactly the drift twin ADR-0045 removed.
 */
export type EngineId = string;

/**
 * Where a registered engine's module came from (ADR-0049 §2). Display-only
 * (the console's engine-card origin chip); nothing branches on it. Absent
 * on a raw `EngineDef` means `'core'` — only the plugin host sets
 * `'plugin'`, at registration.
 */
export type EngineSource = 'core' | 'plugin';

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
}

/** Where a dependency check's result came from. */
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
  /** Engine-declared chip tooltip: an i18n KEY or a locale MAP (ADR-0049) —
   *  a one-line fact about THIS target the console cannot derive (e.g. one
   *  archive covers every backend, devices pooled at run time). Optional. */
  note?: string | Record<string, string>;
}

export interface EngineDef {
  id: EngineId;
  name: string;
  /**
   * Where this definition was loaded from (ADR-0049 §2). Display-only: the
   * console's engine-card origin chip. Set by the LOADER — boot registration
   * stamps `'core'`, the plugin host stamps `'plugin'` — never by the engine
   * module itself, which cannot know how it was loaded.
   */
  source?: EngineSource;
  /**
   * Optional logo URL or bundled asset path for console display.
   * For `local-engine` plugins, the plugin host populates this from the
   * package manifest's `logo` (`/api/admin/plugins/<pluginId>/logo`).
   * Core engines may declare a bundled asset path relative to the console's
   * base URL (e.g. `engine-logos/llamacpp.svg`).
   */
  logo?: string;
  repo: string;
  /** One-line description the console shows on the engine card. */
  description: string;
  /**
   * Engine-declared card text: an i18n KEY (core engines — the console's
   * dictionary translates it) or a locale MAP (plugin engines — ADR-0049: the
   * package carries its own copy). The engine supplies it, so the console
   * never picks a sentence by engine NAME.
   */
  descriptionKey?: string | Record<string, string>;
  /** Main server binary names to look for after unpacking. */
  binaryNames: string[];
  /**
   * Files every build of this engine ships BESIDE its server binary that a
   * DECLARED FEATURE needs (a vision encoder beside the server binary). A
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
   * How this engine is LAUNCHED: file gate, placement authority, argv, and the
   * operator profile it needs. Absent means the engine is install-only (the
   * console lists it but the run page never offers it).
   */
  runtime?: EngineRuntime;
  /** Default build target for this machine; null = nothing detected. */
  recommendTarget?: (detect: EngineDetectSummary) => string | null;
  /**
   * Out-of-box switch state for the console's per-engine toggle (ADR-0045
   * §10). Absent = enabled. A package engine states its own default here; core
   * keeps no engine-id list — the operator's stored row always wins.
   */
  enabledByDefault?: boolean;
  /** Former directory basename under <ocrHome>; migrate into engines/<id> on registration. */
  legacyHomeDirectory?: string;
  /**
   * The engine's position in the CONSOLE's engine list, lower = earlier
   * (ADR-0049 §2: a package engine registers at plugin load, AFTER the tree
   * modules, so registry order can no longer express display order). Absent =
   * last. DISPLAY order only — the registry order stays the RANKING that
   * decides which engine a model defaults to, and a specialized engine that
   * must outrank the permissive fallback declares it there by registering
   * FIRST (the plugin host inserts package engines before core rows with a
   * runtime, preserving the specialized-over-fallback rule).
   */
  consoleRank?: number;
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
   * Archives extracted somewhere other than the engine install directory
   * a Python front-end lands in the gateway's runtime directory, once,
   * shared by every build target).
   */
  companions?: { asset: string; dest: string }[];
}

export interface ResolvedRelease {
  /** Source pins retain their full identity but are not published releases. */
  kind?: 'release' | 'source';
  /** Release tag the console shows (`b12722`, `v0.2.27`). */
  tag: string;
  assets: string[];
  /**
   * Full download URL per asset name, when the archive lives on a DIFFERENT
   * release than `tag` (a package engine's archives can be pinned to the
   * releases that built them, while `tag` is the newest app tag). Absent
   * entries fall
   * back to the canonical `releases/download/<tag>/<asset>` URL.
   */
  assetUrls?: Record<string, string>;
  /** Published sha256 per asset name (a package engine's table carries
   *  them). A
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

const LLAMACPP: EngineDef = {
  id: 'llamacpp',
  name: 'llama.cpp',
  logo: 'engine-logos/llamacpp.svg',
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
  // llama.cpp is the default, every-platform engine: first in the console
  // list. Every other engine declares its own `consoleRank`.
  consoleRank: 0,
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
const ENGINE_REGISTRY: EngineDef[] = [LLAMACPP];
/** The registry as the catalog endpoint reads it. A PROXY so the `source`
 *  stamp never spreads the runtime getter at module-evaluation time (the
 *  getter is deferred past the lazy `runtime` getters; spreading the row
 *  eagerly re-introduced the TDZ those getters guard against). Consumers that
 *  mutate `registerEngine` still see every row through this view. */
export const ENGINES: EngineDef[] = new Proxy(ENGINE_REGISTRY, {
  get(target, prop, receiver) {
    const row = Reflect.get(target, prop, receiver) as unknown;
    if (typeof row === 'object' && row !== null && (row as EngineDef).source === undefined) {
      return { ...(row as EngineDef), source: 'core' as const };
    }
    return row;
  },
});

/**
 * Add (or replace by id) one engine definition — THE extension point for both
 * loading forms (ADR-0049 §2). The caller stamps `source` before handing the
 * definition over: boot registers the tree modules as `'core'`, the plugin
 * host registers a `local-engine` part as `'plugin'`. A definition that
 * carries its own `source` is kept verbatim (tests), one without is stamped
 * `'core'` (a tree module registering itself).
 */
export function registerEngine(engine: EngineDef): void {
  if (engine.legacyHomeDirectory) migrateEngineStorage(getOcrHomeDir(), engine.id, engine.legacyHomeDirectory);
  const row: EngineDef = engine.source === undefined ? { ...engine, source: 'core' } : engine;
  const at = ENGINE_REGISTRY.findIndex((existing) => existing.id === engine.id);
  if (at >= 0) {
    ENGINE_REGISTRY[at] = row;
    return;
  }
  // A package engine registers AFTER boot, so push order would put it behind
  // every core row. Registry order is the RANKING (the console's list reads
  // `consoleRank`), and a specialized engine must stay ahead of the permissive
  // llama.cpp fallback — insert before the first core row that has a runtime.
  if (engine.source === 'plugin') {
    const first = ENGINE_REGISTRY.findIndex((existing) => existing.source !== 'plugin' && !!existing.runtime);
    if (first >= 0) {
      ENGINE_REGISTRY.splice(first, 0, row);
      return;
    }
  }
  ENGINE_REGISTRY.push(row);
}

/** Drop one engine from the registry (test teardown; no route exposes this). */
export function unregisterEngine(id: string): boolean {
  const at = ENGINE_REGISTRY.findIndex((engine) => engine.id === id);
  if (at < 0) return false;
  ENGINE_REGISTRY.splice(at, 1);
  return true;
}

/** Console display order (ADR-0049 §2): each engine declares `consoleRank` on
 *  its own EngineDef (a package engine cannot rely on registration order — it
 *  registers after boot), lower first, absent last. This is the DEFAULT list
 *  order; `sortEnginesByOperatorOrder` re-ranks it when the operator saved an
 *  `engineOrder`. Registry order stays the fallback RANKING for default picks
 *  (a specialized engine must stay ahead of the permissive llama.cpp
 *  fallback), and must never be used to paint lists. */
export function sortEnginesForConsole<T extends { id: string; consoleRank?: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.consoleRank ?? Number.MAX_SAFE_INTEGER) - (b.consoleRank ?? Number.MAX_SAFE_INTEGER));
}

/**
 * Operator preference order (`engineOrder` in local-settings, ADR-0045
 * amendment 2026-12-13): the engines the operator listed first, in that
 * order; every other row keeps the INPUT order after them. The catalog paints
 * this and the default picks (`/plan`, `POST /runs`) resolve through it, so
 * "the order in the engine card" and "what the gateway picks by default"
 * cannot drift. It never filters and never changes a verdict — capability
 * scans keep their own order.
 */
export function sortEnginesByOperatorOrder<T extends { id: string }>(rows: T[]): T[] {
  const order = readLocalModelSettings().engineOrder;
  if (!order || order.length === 0) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out: T[] = [];
  for (const id of order) {
    const row = byId.get(id);
    if (!row) continue;
    out.push(row);
    byId.delete(id);
  }
  for (const row of rows) {
    if (byId.has(row.id)) out.push(row);
  }
  return out;
}

export function engineById(id: string): EngineDef | null {
  return ENGINE_REGISTRY.find((engine) => engine.id === id) ?? null;
}
/** Every engine the gateway can launch (install-only entries excluded). */
/**
 * The process-identity hint the runner's adoption/stop guard matches a pid's
 * command line against (ADR-0045 §11: a pid is not an identity). Each engine
 * contributes the patterns its own servers answer to — the runner cannot know
 * a vendor's binary names, and a package engine must not grow a core list.
 */
export function engineProcessHintSource(): RegExp {
  const names = new Set<string>(['llama-server', 'llama.exe']);
  for (const engine of ENGINE_REGISTRY) {
    for (const name of engine.binaryNames) names.add(name);
  }
  // Each name matches as a path-safe WORD: `vela` must not match `velation`,
  // while an installed `.exe` tail still matches (`vela` in `vela.exe` ends at
  // a dot, which the trailing boundary allows). A substring match here makes
  // the runner adopt or kill a foreign process.
  const alternatives = [...names].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\w-])(?:${alternatives.join('|')})(?![\\w-])`, 'i');
}

export function launchableEngines(): EngineDef[] {
  return ENGINE_REGISTRY.filter((engine) => !!engine.runtime);
}

/**
 * The GGUF architectures this engine DECLARES it serves: its runtime
 * `familyArches` list plus every catalog family's `architectures`. Both are
 * engine-owned declarations — the gateway holds no list of its own.
 */
export function engineServedArches(engine: EngineDef): string[] {
  const arches = new Set(engine.runtime?.familyArches ?? []);
  for (const family of effectiveCatalog(engine)?.families ?? []) {
    for (const arch of family.architectures ?? []) arches.add(arch);
  }
  return [...arches];
}

/**
 * True when this engine DECLARES any Hub-compat vocabulary — the arches it
 * serves (`familyArches` / catalog `architectures`), the Hub `model_type` map
 * it recognizes (`archForModelType`), a finished-native-pack tree marker, or a
 * catalog family laid out as `shape-pack` / `gguf-inplace`. Only such an
 * engine can answer the marketplace's pre-download compat question; an engine
 * that merely serves every GGUF (llama.cpp) proves nothing before the file is
 * read, so it contributes neither a tier nor a filter entry.
 */
export function engineDeclaresHubCompat(engine: EngineDef): boolean {
  const runtime = engine.runtime;
  if (!runtime) return false;
  if (runtime.archForModelType || runtime.hubNativePackMarker) return true;
  if (engineServedArches(engine).length > 0) return true;
  return (effectiveCatalog(engine)?.families ?? []).some(
    (family) => family.layout.kind === 'shape-pack' || family.layout.kind === 'gguf-inplace',
  );
}

/** One engine's shape-pack extensions — the vendor-native single-file pack
 *  format its own catalog anchors on. The Hub-compat probe reads this per
 *  engine for its `native` tier, never a vendor extension literal in core.
 *  A family that declares file roles says WHICH file is the pack; its other
 *  members are sidecars (mtp / vision / ple) and the tokenizer recipe, and a
 *  `tokenizer.json` suffix would mark every Hub repo native. A `.gguf` is an
 *  input the engine still packs, or the inplace family's own model, so it is
 *  never a finished shape pack either. */
export function enginePackSuffixesFor(engine: EngineDef): string[] {
  const suffixes = new Set<string>();
  for (const family of effectiveCatalog(engine)?.families ?? []) {
    if (family.layout.kind !== 'shape-pack') continue;
    for (const model of family.models) {
      const rolesDeclared = model.files.some((file) => file.role !== undefined);
      for (const file of model.files) {
        if (rolesDeclared && file.role !== 'pack') continue;
        const dot = file.path.lastIndexOf('.');
        if (dot === -1 || dot < file.path.lastIndexOf('/')) continue;
        const suffix = file.path.slice(dot).toLowerCase();
        if (suffix === '.gguf') continue;
        suffixes.add(suffix);
      }
    }
  }
  return [...suffixes];
}

/** The union of every engine's shape-pack extensions (the local model scan's
 *  recognized-file set). An engine without a catalog, or without such a family,
 *  contributes nothing. */
export function enginePackSuffixes(): string[] {
  const suffixes = new Set<string>();
  for (const engine of launchableEngines()) {
    for (const suffix of enginePackSuffixesFor(engine)) suffixes.add(suffix);
  }
  return [...suffixes];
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
 * definition: a shape family's native pack, or the GGUF shard a `.gguf`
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
  const catalog = effectiveCatalog(engine);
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
  // A `.gguf` can be an ADAPTER or a STEERING file rather than a checkpoint:
  // both are loaded BESIDE weights (`--lora` / `--control-vector`) and neither
  // can serve on its own. Answering from the header fact beats letting an engine
  // fail later with an architecture complaint the operator cannot act on.
  const notAModel: 'adapter-file' | 'control-vector-file' | null = meta?.adapter
    ? 'adapter-file'
    : meta?.control
      ? 'control-vector-file'
      : null;
  for (const engine of launchableEngines()) {
    // The role of the FILE outranks every engine's opinion: an adapter or a
    // vector is never a launchable checkpoint, whatever the arch says.
    if (notAModel) {
      verdicts[engine.id] = {
        serves: false,
        family: false,
        code: notAModel,
        reason: notAModel === 'adapter-file'
          ? 'this file is a LoRA adapter, not weights: it is applied with --lora beside a model and cannot run on its own'
          : 'this file is a control vector, not weights: it is applied with --control-vector beside a model and cannot run on its own',
      };
      continue;
    }
    // The per-engine console switch (ADR-0045 §10) is asked BEFORE the engine's
    // own answer: a disabled engine answers like any other cannot-serve, so it
    // never lands in `runnable` and the console's verdict list still shows WHY
    // it said no. The refusal names the switch, not the architecture.
    if (!resolveEngineEnabled(engine.id, engine.enabledByDefault)) {
      verdicts[engine.id] = {
        serves: false,
        family: false,
        reason: `${engine.name} is disabled in local settings — enable it there to run this file`,
        switchRefused: true,
      };
      continue;
    }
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
  /** Whether the shared context ladder reaches this launch: a gateway
   *  placement plans ctx, and an engine-owned placement maps the request
   *  through `resolveCtx`. Absent hook = the engine resolves the window itself
   *  and no per-launch ctx input exists — DERIVED from the runtime, never
   *  declared, so an engine cannot ship a ladder its spawn plan never reads. */
  ctxInput: boolean;
  /** Which shared run controls this engine takes. */
  accepts: EngineRunControls;
  /** Operator profile inputs; null = this engine needs none. The wire copy
   *  carries the TEXT and field shapes only — never the engine's callbacks. */
  profile: Pick<EngineProfileSpec, 'intro' | 'groups'> | null;
  /** Installation-level setup inputs (ADR-0045 §10); absent = nothing to set up. */
  setup?: Pick<EngineSetupSpec, 'intro' | 'fields'>;
  /** This engine ships its own model catalog (read via `/engines/:id/catalog`);
   *  absent = it does not, and the console shows no catalog tab. */
  catalog?: boolean;
  /** This engine runs on an optional drafter the gateway can fetch (the
   *  `/local-models/settings/drafter` row). Declared so the console never
   *  matches an engine id. */
  drafter?: boolean;
  /** This engine declares Hub-compat vocabulary (arches, a model_type map, a
   *  native-pack marker, or a pack/inplace catalog family), so the
   *  marketplace's engine filter can ask it what a repo proves BEFORE any
   *  download. Absent = the engine serves files without declaring what it
   *  serves, and it is neither a filter entry nor a per-engine tier. */
  hubCompat?: boolean;
}

export function engineRuntimeInfo(engine: EngineDef): EngineRuntimeInfo | null {
  const runtime = engine.runtime;
  if (!runtime) return null;
  return {
    placement: runtime.placement,
    ctxInput: runtime.placement === 'gateway' || typeof runtime.resolveCtx === 'function',
    accepts: runtime.accepts,
    // The wire copy is INTENTIONALLY the full spec shape minus the callbacks:
    // the console needs the text fields and field kinds, never `normalize`.
    profile: runtime.profile ? { intro: runtime.profile.intro, groups: runtime.profile.groups } : null,
    ...(runtime.setup ? { setup: { intro: runtime.setup.intro, fields: runtime.setup.fields } } : {}),
    ...(runtime.catalog ? { catalog: true } : {}),
    ...(runtime.drafter ? { drafter: true } : {}),
    ...(engineDeclaresHubCompat(engine) ? { hubCompat: true } : {}),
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
 * failure it prevents is expensive: a launch refused only when it tries to
 * start spends minutes of setup on a verdict a sentence could have given.
 *
 * EVERY gate is a MESSAGE, never a download veto (the 2026-12-08 amendment):
 * the engine couples to the PLATFORM (its target table decides what installs),
 * and the model's compatibility with THIS machine is the runtime launch
 * verdict's business. The weights are engine-agnostic bytes — a GGUF row
 * downloaded here runs under another engine (llama.cpp on CPU) or on another
 * machine — so the catalog read annotates the gated rows (`gates`) and the
 * download route accepts every click. What differs per code is only the note:
 *
 * - a MISSING PART or a stale one — `front-end-required`,
 *   `shape-engine-required`, `engine-not-installed`, `engine-too-old` — names
 *   something the engines page installs or updates, and the console links to
 *   that install button.
 * - a MACHINE fact — `needs-nvidia`, and `unknown-requirement`, where the
 *   catalog named something this build cannot verify (fail closed: the
 *   requirement exists because the model breaks without it) — names a host
 *   property no click changes; the note says so and offers no jump.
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
export type CatalogPartFacts = Pick<EngineAsset, 'id' | 'kind' | 'name' | 'label' | 'component' | 'installed'>;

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
        ...(part ? { part: { asset: part.id, name: component, label: part.label } } : {}),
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
    return { ok: false, code: 'front-end-required', part: { asset: frontEnd.id, name: frontEnd.name, label: frontEnd.label } };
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

/** The version this gateway installed for one engine, when it did. */
export function installedEngineVersion(engineId: string): string | undefined {
  const rows = Object.values(readInstalledEngines()).filter((row) => row.engine === engineId);
  return rows.map((row) => row.version).sort((a, b) => compareVersions(b, a))[0];
}

/** Availability of one build target in the engine's current release. */
export interface EngineTargetAvailability {
  available: boolean;
  /** Engine version parsed from the matched asset (≠ the release tag). */
  version?: string;
}

/** The release probe the console renders per engine card. */
export interface EngineAvailability {
  kind?: 'release' | 'source';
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
    release = await engine.resolveRelease(fetchImpl ?? localGitHubTransport(), releaseDeadline());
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
  return { id: engine.id, tag: release.tag, targets, ...(release.kind ? { kind: release.kind } : {}) };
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
      const missing = missingCompanionBinaries(engineById(engineId)?.companionBinaries ?? [], record.binaries[0]);
      return missing.length > 0 ? { ...record, missing } : record;
    });
}

/**
 * Whether the catalog gate treats an engine as installed on this host.
 *
 * A release install record is the usual proof. An asset-only engine — one
 * that declares NO release targets for this host and ships downloadable
 * assets instead (a source-built runtime plugin) — can never have such a
 * record: its parts ARE the installation. Answer `true` for it so the gate's
 * own front-end check names the missing runtime (with a link to its asset
 * row) instead of the release-install gate, which has no button for it.
 */
export function catalogEngineInstalled(engine: EngineDef, assets: readonly EngineAsset[]): boolean {
  if (installedEnginesFor(engine.id).length > 0) return true;
  return engine.targets(process.platform, process.arch).length === 0
    && assets.some(asset => asset.offered !== undefined && !asset.derived);
}

/**
 * Declared companion files a build is missing, from a READ-TIME stat beside
 * `binary` — the same directory every adapter resolves its auxiliaries from
 * (`path.dirname(engineExe)`), so the console's answer and the launch's answer
 * cannot disagree. Empty = the build is whole, or `names` is empty. The NAMES
 * are passed in (ADR-0049 §1): which files matter is the engine's own fact,
 * and a module must not have to import the registry to stat its own binaries.
 */
export function missingCompanionBinaries(names: string[], binary: string | undefined): string[] {
  if (!names.length || !binary) return [];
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
