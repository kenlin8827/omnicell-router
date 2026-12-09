/**
 * The adapter table — the ONLY place a `StrataLayoutKind` is matched.
 *
 * `resolveStrataLayout` resolves the workspace, the catalog family and the
 * profile once, then hands the same context to the adapter for that family's
 * kind. `strataEngineArgs` does the same for argv, and owns the shared tail
 * (expert cache / ctx / kv / reserve / operator argv) so four adapters never
 * grow four copies of it.
 */
import type { EngineCatalogFamily } from '../../../backend/src/local/engine-runtime.js';
import { STRATA_FRONT_ASSET_ID, STRATA_FRONT_ENTRY, STRATA_FRONT_LABEL } from './strata-shapes.js';
import {
  asProfile,
  catalogFamilyFor,
  nativeIqPack,
  resolveWorkspaceParts,
} from './helpers.js';
import { INPLACE_ADAPTER } from './adapters/inplace.js';
import { PACKED_ADAPTER } from './adapters/packed.js';
import { READY_ADAPTER } from './adapters/ready.js';
import { SHAPE_ADAPTER } from './adapters/shape.js';
import type {
  StrataArgPlan,
  StrataKv,
  StrataLayoutAdapter,
  StrataLayoutContext,
  StrataLayoutKind,
  StrataLayoutResult,
  StrataProfile,
} from './types.js';

export const STRATA_ADAPTERS: Record<StrataLayoutKind, StrataLayoutAdapter> = {
  'gguf-pack': PACKED_ADAPTER,
  'gguf-inplace': INPLACE_ADAPTER,
  'ready-pack': READY_ADAPTER,
  'shape-pack': SHAPE_ADAPTER,
};

/** The mechanism a family (or an unmatched file) launches through. */
export function adapterFor(kind: StrataLayoutKind): StrataLayoutAdapter {
  return STRATA_ADAPTERS[kind];
}

/** The kind a model launches through, from its catalog family. */
export function layoutKindFor(family: EngineCatalogFamily | undefined): StrataLayoutKind {
  return family?.layout.kind ?? 'gguf-pack';
}

/** Resolve every artefact one launch needs. The owned data directory is created
 *  if it is missing; everything else is a read. */
export function resolveStrataLayout(input: {
  modelPath: string;
  profile?: unknown;
  /** The engine binary this gateway installed. It is the exe that runs. */
  binary?: string;
  /** The GGUF architecture, when the caller already parsed it. Without it the
   *  family falls back to reading the header again — one file open per call, and
   *  the serve gate calls this for every model on every console list. */
  arch?: string;
}): StrataLayoutResult {
  const profile = asProfile(input.profile) ?? {};
  const parts = resolveWorkspaceParts();
  if (!parts.ok) {
    return {
      ok: false,
      missing: parts.missing,
      code: 'front-end-required',
      part: { asset: STRATA_FRONT_ASSET_ID, name: STRATA_FRONT_ENTRY, label: STRATA_FRONT_LABEL },
      reason: `Strata's front-end runtime is missing or incomplete: ${parts.missing.join('; ')}. Install or repair it from the Strata card on the Inference Engines page.`,
    };
  }
  const family = catalogFamilyFor(input.modelPath, input.arch);
  const ctx: StrataLayoutContext = {
    ...parts.parts,
    family,
    profile,
    modelPath: input.modelPath,
    ...(input.arch ? { arch: input.arch } : {}),
    ...(input.binary ? { binary: input.binary } : {}),
  };
  return adapterFor(layoutKindFor(family)).resolve(ctx);
}

/**
 * The engine argv one launch passes (`strata-*.json`'s `args`, built here).
 * `layout.pack` is the prepared directory either way, but only a PACKED model is
 * launched with `--pack` and a shard as its `--native`: a family on the engine's
 * own path is read from the GGUF itself (the vendor's `install_own_path` writes
 * `--native <gguf> --mtp N` and no `--pack`), and a ready-made pack names its
 * dense / PLE / embedding files by ROLE (the vendor's `ready` branch). The argv
 * is therefore chosen from the family's layout, never from one fixed template.
 */
export function strataEngineArgs(input: {
  layout: import('./types.js').StrataLayout;
  modelPath: string;
  ctx: number;
  kv: StrataKv;
  /** How this model's family reaches the engine (catalog `layout.kind`). */
  kind?: StrataLayoutKind;
  /** `--mtp N` for an in-place family: the vendor's own drafting depth. */
  mtpDrafts?: number;
  /** `--vram-reserve-mib` from the console's resource switch (resources.ts). */
  reserveMib?: number;
  extraArgs?: string[];
}): string[] {
  const { layout, ctx, kv } = input;
  const family = catalogFamilyFor(input.modelPath);
  const plan: StrataArgPlan = adapterFor(input.kind ?? layoutKindFor(family)).args(layout, family, {
    modelPath: input.modelPath,
    ctx,
    kv,
    ...(input.mtpDrafts != null ? { mtpDrafts: input.mtpDrafts } : {}),
  });
  const args = [...plan.args];
  // Packed / ready layouts take expert-cache. In-place and shape families skip
  // it: their own front-end kind module adds the draft layer, tier flags and
  // whatever else that engine knows, and the pack floor is not theirs.
  if (plan.expertCache) {
    if (layout.expertProfile) args.push('--expert-profile', layout.expertProfile);
    args.push('--expert-cache', 'auto', '--prefill', 'auto');
    // `--spec` here is only the floor a native IQ pack refuses to start without
    // (exit 2 when T < 2). The front-end owns the real choice (`drafting` on
    // the config): it picks DFlash2, MTP or none from this GPU, this model and
    // whichever drafter file is actually on disk, and replaces this window
    // when it picks DFlash2. A pack that is not native does not get a window
    // invented here. `--mtp` is the layer, named only when its runtime exists.
    if (nativeIqPack(layout.pack) || layout.mtp) args.push('--spec', '4');
    if (layout.mtp) args.push('--spec-min-p', '0.5', '--mtp', layout.mtp);
  } else if (plan.mtpDrafts != null) {
    // Its own path keeps every expert it can on the card and drafts with the
    // block inside the file; there is no pack to give a `--spec` window to.
    args.push('--mtp', String(plan.mtpDrafts));
  }
  // No `--pool-workers`: the engine's own default (0) is "every physical core
  // except the host's", which is exactly what a hand-written 15 meant. Pinning
  // a count here would be a machine fact frozen into every launch.
  if (plan.ctxFlag) args.push(plan.ctxFlag, String(ctx));
  if (plan.kv) args.push('--kv', kv);
  // The resource switch: VRAM kept free so the Windows driver never pages the
  // expert cache out to system RAM (below ~1-1.5 GiB free, decode collapses).
  if (input.reserveMib != null) args.push('--vram-reserve-mib', String(input.reserveMib));
  args.push(...(input.extraArgs ?? []));
  return args;
}

/** The profile a caller resolved, or the empty record. */
export function profileOf(profile: unknown): StrataProfile {
  return asProfile(profile) ?? {};
}
