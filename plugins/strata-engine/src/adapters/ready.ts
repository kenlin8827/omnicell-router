/**
 * `ready-pack` — the weights ARE the engine's internal format (NVFP4 packs).
 *
 * Nothing is built: each file was fetched into the role it plays, and the
 * vendor's own `ready` branch names the pack folder plus the dense / PLE /
 * embedding GGUFs separately. The draft layer is the general engine's
 * `mtp/rt` runtime, built by `draftLayerSteps` when the workspace ships the
 * tools for it.
 */
import path from 'node:path';
import { controlsFor, profileFields } from '../fields.js';
import {
  draftLayerSteps,
  draftToolsPresent,
  draftingOf,
  findLibDirs,
  findMtp,
  isDir,
  isFile,
  readyRolePaths,
  resolveMmproj,
  workspaceExpertProfile,
} from '../helpers.js';
import type { StrataArgPlan, StrataLayoutAdapter, StrataLayoutContext, StrataLayoutResult } from '../types.js';

function resolve(ctx: StrataLayoutContext): StrataLayoutResult {
  const { workspace, entry, python, dataRoot, modelPath, profile } = ctx;
  const family = ctx.family;
  if (!family || family.layout.kind !== 'ready-pack') {
    return { ok: false, missing: ['a ready-made pack family'], reason: 'this model is not in a ready-made Strata pack family' };
  }
  const roles = readyRolePaths(family, modelPath);
  if (!roles.ok) {
    return {
      ok: false,
      missing: roles.missing,
      reason: `This family ships as a ready-made Strata pack; its role files are incomplete at ${path.dirname(modelPath)}: ${roles.missing.join('; ')}.`,
    };
  }
  const mtp = findMtp(dataRoot, profile);
  // The family's own pinned projector is the default; the generic scan is the
  // fallback for a family whose catalog names none, and the operator's typed
  // path overrides both (ready packs ARE GGUF, so a scan can answer here).
  const mmproj = resolveMmproj({
    dataRoot,
    profile,
    modelPath,
    ...(roles.mmproj ? { pinned: roles.mmproj } : {}),
    discover: true,
  });
  // The vendor's own argv ALWAYS names an expert profile (`config_for`:
  // `--expert-profile … --expert-cache auto`), ready-made packs included —
  // without it `--expert-cache auto` has no profile to drive.
  const expertProfile = workspaceExpertProfile(workspace);
  const engineExe = ctx.binary;
  const visionExe = engineExe
    ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
    : undefined;
  const readyTokenizer = path.join(roles.pack, 'tokenizer');
  return {
    ok: true,
    layout: {
      kind: 'ready-pack',
      workspace,
      entry,
      python,
      dataRoot,
      pack: roles.pack,
      modelName: path.basename(roles.repoRoot).toLowerCase(),
      libDirs: findLibDirs(workspace),
      // Named only when it really ships: the profile's `paths()` is the launch
      // precondition check, so an unconditional value here would turn a pack
      // without a tokenizer folder into a false "profile points at missing
      // paths" refusal (the engine's own default covers that case).
      ...(isDir(readyTokenizer) ? { tokenizer: readyTokenizer } : {}),
      ready: { dense: roles.dense, ple: roles.ple, ...(roles.embd ? { embd: roles.embd } : {}) },
      ...(mtp ? { mtp } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(expertProfile ? { expertProfile } : {}),
      ...(engineExe ? { engineExe } : {}),
      ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
    },
  };
}

export const READY_ADAPTER: StrataLayoutAdapter = {
  kind: 'ready-pack',
  resolve,
  args: (layout, _family, opts): StrataArgPlan => {
    const ready = layout.ready;
    return {
      args: ready
        ? [
            '--pack', layout.pack,
            '--native', ready.dense,
            // The dense GGUF is ONE shard despite its name: without this the engine
            // looks for a second shard beside it (the vendor's own comment).
            '--native-dense-gguf', ready.dense,
            '--ple-gguf', ready.ple,
            ...(ready.embd ? ['--embd-gguf', ready.embd] : []),
          ]
        : ['--pack', layout.pack, '--native', opts.modelPath, '--ple-gguf', opts.modelPath],
      expertCache: true,
      ctxFlag: '--max-context',
      kv: true,
    };
  },
  // The role files ARE the launch input — nothing to pack. Only the draft layer
  // below applies.
  weightsStep: () => null,
  prepared: () => false,
  tokenizerStep: () => null,
  drafts: {
    buildable: (ctx) => {
      if (findMtp(ctx.dataRoot, ctx.profile)) return false;
      const drafting = draftingOf(ctx.profile);
      if (drafting === 'off' || drafting === 'dflash2') return false;
      return draftToolsPresent(ctx.workspace);
    },
    steps: (ctx, jobId) => draftLayerSteps(jobId, ctx.workspace, ctx.python, ctx.dataRoot, draftingOf(ctx.profile)),
  },
  controls: () => controlsFor({ spec: true, vision: true }),
  fields: () => profileFields({ drafting: ['mtp', 'dflash2', 'off'], kv: true, vision: true }),
  configExtras: () => ({}),
};
