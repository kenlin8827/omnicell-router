/**
 * `gguf-pack` — the general engine's own path for MoE GGUFs (ADR-0045 §6).
 *
 * The install downloads the pinned shards and the gateway runs the workspace's
 * `iq_pack.py`; the launch names the built pack, the shard as its `--native`
 * and its PLE table. Placement is `--expert-cache auto`'s, and the draft layer
 * is the general engine's `mtp/rt` runtime.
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
  looksLikePack,
  matchPack,
  resolveMmproj,
  strataPackTarget,
  workspaceExpertProfile,
} from '../helpers.js';
import type { StrataArgPlan, StrataBuildStep, StrataLayoutAdapter, StrataLayoutContext, StrataLayoutResult } from '../types.js';

function resolve(ctx: StrataLayoutContext): StrataLayoutResult {
  const { workspace, entry, python, dataRoot, modelPath, profile } = ctx;
  const family = ctx.family;
  // The pack is ALWAYS the matcher's answer — there is no profile override.
  // A tie is refused below and the operator breaks it on disk (rename or
  // remove the stray candidate), never in a form (ADR-0045 §11): a field that
  // exists only for the once-ever collision reads as "you must configure the
  // pack" to everyone else.
  const matched = matchPack(path.join(dataRoot, 'packs'), modelPath);
  const pack = matched.pack;
  const ambiguity = matched.ambiguous;
  if (!pack) {
    const missing = [
      ambiguity
        ? `a single pack for this model (candidates: ${ambiguity.map((dir) => path.basename(dir)).join(', ')} — rename or remove all but the one built from this model)`
        : 'a built pack for this model (packs/<model>)',
    ];
    // The pack is the ONE input the gateway can produce itself — but only when
    // the workspace it builds from resolves whole and the packer is there. A
    // tie is an operator decision, never a build trigger: building would
    // publish under the exact-match name and silently pick a winner.
    const packer = path.join(workspace, 'tools', 'iq_pack.py');
    const buildable = !ambiguity && isFile(packer);
    return {
      ok: false,
      missing,
      ...(buildable ? { buildable: true } : {}),
      reason: `Strata needs a pack for this model, but none is usable: ${missing.join('; ')}. Packs live under ${dataRoot}.`,
    };
  }

  const mtp = findMtp(dataRoot, profile);
  // A packed GGUF is read by a GGUF engine, so discovery may answer; the
  // operator's typed path and `off` still win (see `resolveMmproj`).
  const mmproj = resolveMmproj({ dataRoot, profile, modelPath, discover: true });
  // The exe is the one this gateway installed. A binary sitting inside the
  // runtime tree is not a second engine and is never preferred (ADR-0045 §13).
  const engineExe = ctx.binary;
  const visionExe = engineExe
    ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
    : undefined;
  const tokenizer = path.join(pack, 'tokenizer');
  // The engine's catalog names a per-family expert profile (the Coder keeps
  // half of each layer's experts). It is a workspace artefact, and the family's
  // own key is what selects it — `data/expert-profile.bin` stays the fallback.
  const familyProfile = family?.layout.kind === 'gguf-pack' ? family.layout.packProfile : undefined;
  const expertProfile = workspaceExpertProfile(workspace, familyProfile);

  return {
    ok: true,
    layout: {
      workspace,
      entry,
      python,
      dataRoot,
      pack,
      modelName: path.basename(pack).toLowerCase(),
      libDirs: findLibDirs(workspace),
      // `tokenizer` is declared only when the pack actually ships one: the
      // profile's `paths()` gates a launch, so naming a folder that a legacy or
      // third-party pack never wrote would refuse a model that used to start
      // (the engine's own default resolves `<pack>/tokenizer`).
      ...(isDir(tokenizer) ? { tokenizer } : {}),
      ...(mtp ? { mtp } : {}),
      ...(expertProfile ? { expertProfile } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(engineExe ? { engineExe } : {}),
      ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
    },
  };
}

export const PACKED_ADAPTER: StrataLayoutAdapter = {
  kind: 'gguf-pack',
  resolve,
  args: (layout, _family, opts): StrataArgPlan => ({
    args: ['--pack', layout.pack, '--native', opts.modelPath, '--ple-gguf', opts.modelPath],
    expertCache: true,
    ctxFlag: '--max-context',
    kv: true,
  }),
  weightsStep: (ctx, jobId, prepared): StrataBuildStep | null => {
    const out = strataPackTarget(ctx.dataRoot, ctx.modelPath);
    const toolPath = path.join(ctx.workspace, 'tools', 'iq_pack.py');
    if (!isFile(toolPath)) return { error: `cannot prepare this model — the tool is missing: ${toolPath}` };
    const packArgs = ctx.family?.layout.kind === 'gguf-pack' ? (ctx.family.layout.packArgs ?? []) : [];
    return {
      cmd: ctx.python,
      args: [toolPath, '--gguf', ctx.modelPath, '--out', out, ...packArgs],
      cwd: ctx.workspace,
      key: `${jobId}:pack`,
      aux: false,
      name: 'pack',
      skipIf: prepared,
    };
  },
  prepared: (ctx) => looksLikePack(strataPackTarget(ctx.dataRoot, ctx.modelPath)),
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
  controls: () => controlsFor({ kv: true, spec: true, vision: true }),
  fields: () => profileFields({ drafting: ['mtp', 'dflash2', 'off'], kv: true, vision: true }),
  configExtras: () => ({}),
};
