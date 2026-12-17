/**
 * The adapter table — the ONLY place a `StrataLayoutKind` is matched.
 *
 * `resolveStrataLayout` resolves the workspace, the catalog family and the
 * profile once, then hands the same context to the adapter for that family's
 * kind. `strataEngineArgs` does the same for argv, and owns the shared tail
 * (expert cache / ctx / kv / reserve / operator argv) so two adapters never
 * grow two copies of it.
 *
 * This engine serves its DEDICATED packs only (a ready-made pack or a
 * shape-engine pack). A file no family pins is refused here, once, with the
 * code the console translates — the generic GGUF routes belong to the
 * PolyStrata engine and llama.cpp.
 */
import type { EngineCatalogFamily } from '../../../backend/src/local/engine-runtime.js';
import { STRATA_FRONT_ASSET_ID, STRATA_FRONT_ENTRY, STRATA_FRONT_LABEL } from './strata-shapes.js';
import {
  asProfile,
  catalogFamilyFor,
  nativeIqPack,
  resolveWorkspaceParts,
} from './helpers.js';
import { READY_ADAPTER } from './adapters/ready.js';
import { SHAPE_ADAPTER } from './adapters/shape.js';
import type { ResourcePlan } from './resources.js';
import type {
  StrataArgPlan,
  StrataKv,
  StrataLayoutAdapter,
  StrataLayoutContext,
  StrataLayoutKind,
  StrataLayoutResult,
} from './types.js';

export const STRATA_ADAPTERS: Record<StrataLayoutKind, StrataLayoutAdapter> = {
  'ready-pack': READY_ADAPTER,
  'shape-pack': SHAPE_ADAPTER,
};

/** The refusal code + prose for a file this engine no longer serves. */
export const STRATA_DEDICATED_PACK_CODE = 'dedicated-pack-required';

export function strataDedicatedPackReason(): string {
  return 'the Strata engine serves only its dedicated packs (a ready-made pack or a shape-engine pack), and this file is not one — generic GGUF models run on the PolyStrata engine or llama.cpp';
}

/** The mechanism a family (or an unmatched file) launches through. */
export function adapterFor(kind: StrataLayoutKind): StrataLayoutAdapter {
  return STRATA_ADAPTERS[kind];
}

/** The kind a model launches through, from its catalog family. `undefined` =
 *  a file this engine refuses (no family, or a retired generic-GGUF kind). */
export function layoutKindFor(family: EngineCatalogFamily | undefined): StrataLayoutKind | undefined {
  const kind = family?.layout.kind;
  return kind === 'ready-pack' || kind === 'shape-pack' ? kind : undefined;
}

/** Resolve every artefact one launch needs. The owned data directory is created
 *  if it is missing; everything else is a read. */
export function resolveStrataLayout(input: {
  modelPath: string;
  profile?: unknown;
  /** The engine binary this gateway installed. It is the exe that runs. */
  binary?: string;
}): StrataLayoutResult {
  const profile = asProfile(input.profile) ?? {};
  // The policy gate comes FIRST: a file this engine does not serve answers
  // the same refusal whether or not the front-end is installed — naming an
  // install part would send the operator to fix a machine that is not the
  // problem.
  const family = catalogFamilyFor(input.modelPath);
  const kind = layoutKindFor(family);
  if (!kind) {
    return {
      ok: false,
      missing: [`a dedicated Strata pack family for this file (${family ? 'a retired generic-GGUF family' : 'no catalog family pins it'})`],
      code: STRATA_DEDICATED_PACK_CODE,
      reason: strataDedicatedPackReason(),
    };
  }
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
  const ctx: StrataLayoutContext = {
    ...parts.parts,
    family,
    profile,
    modelPath: input.modelPath,
    ...(input.binary ? { binary: input.binary } : {}),
  };
  return adapterFor(kind).resolve(ctx);
}

/**
 * The engine argv one launch passes (`strata-*.json`'s `args`, built here).
 * The argv is chosen from the family's layout, never from one fixed template:
 * a ready-made pack names its dense / PLE / embedding files by ROLE (the
 * vendor's `ready` branch), and a shape family writes only the flag spellings
 * its own binary declared.
 */
export function strataEngineArgs(input: {
  layout: import('./types.js').StrataLayout;
  modelPath: string;
  ctx: number;
  kv: StrataKv;
  /** The launch's resource plan (resources.ts); absent = no plan, and no
   *  reserve flag is invented. */
  resources?: ResourcePlan | null;
  extraArgs?: string[];
}): string[] {
  const { layout, ctx, kv } = input;
  const family = catalogFamilyFor(input.modelPath);
  const plan: StrataArgPlan = adapterFor(layout.kind).args(layout, family, {
    modelPath: input.modelPath,
    ctx,
    kv,
  });
  const args = [...plan.args];
  // A ready-made pack takes the general engine's expert-cache block. A shape
  // family skips it: its own front-end kind module adds the tier flags, and
  // the pack floor is not its own.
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
  }
  // No `--pool-workers`: the engine's own default (0) is "every physical core
  // except the host's", which is exactly what a hand-written 15 meant. Pinning
  // a count here would be a machine fact frozen into every launch.
  if (plan.ctxFlag) args.push(plan.ctxFlag, String(ctx));
  if (plan.kv) args.push('--kv', kv);
  // The resource switch's VRAM reserve, written only where the engine takes
  // one, with ITS OWN spelling: a ready-made pack keeps the general engine's
  // `--vram-reserve-mib`; a shape family declares its own argument (q4-lite
  // `--vram-reserve`, Flash-Next `--vram-reserve-mib`), and a family that
  // declares none (Ling, Inkling) is never given one — these binaries end
  // their start on a flag they do not know. A shape family also gets it only
  // in "leave room" mode: with "full performance" the vendor's own front-end
  // applies its display-card floor itself (q4-lite: WDDM 1536, engine default
  // 640), so a number written here would only override it.
  const reserveMib = input.resources?.reserveMib;
  if (reserveMib != null) {
    const reserveFlag = layout.kind === 'shape-pack' ? layout.shapeFlags?.reserve : '--vram-reserve-mib';
    if (reserveFlag && (layout.kind !== 'shape-pack' || input.resources?.mode === 'work')) {
      args.push(reserveFlag, String(reserveMib));
    }
  }
  // The q4-lite host reads its RAM-keep as an engine FLAG (`--ram-reserve-mib`,
  // MiB) — the vendor's own channel for this family; the general engine reads
  // the same figure from the environment instead (`resourceEnv` in config.ts),
  // so the flag is scoped to the host that takes it. Written in BOTH modes:
  // "full performance" is the vendor's fixed 2 GiB, not the engine's default.
  // The front-end keeps the flag only when its components scan can read this
  // engine's version — `components.ts` supplies that view at spawn time.
  if (input.resources?.host === 'q4-lite' && input.resources.ramKeepGib != null) {
    args.push('--ram-reserve-mib', String(Math.round(input.resources.ramKeepGib * 1024)));
  }
  args.push(...(input.extraArgs ?? []));
  return args;
}
