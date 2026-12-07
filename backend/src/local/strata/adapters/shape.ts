/**
 * `shape-pack` — a vendor pack that needs ITS OWN compiled engine
 * (`strata-q4-lite`, `strata-hy4`, `strata-inkling`, `strata-ling32`).
 *
 * The four families are four engines, not options of one binary, so every
 * family declares its own flag spellings (`--native` / `--model`,
 * `--max-context` / `--max-ctx` / `--ctx`, `--ple-gguf` / `--engram`) and the
 * adapter writes only what the family declared — an unknown flag ends these
 * binaries' start (ADR-0045 §6, §7).
 *
 * Their only derived input is the tokenizer: a shape pack's Section 0 carries
 * the chat template, not the vocabulary, so the gateway builds the per-model
 * tokenizer directory with the vendor's own converter (ADR-0045 §9). The
 * drafter, when a family has one, is a pinned `.strata` sidecar file — never a
 * build.
 */
import path from 'node:path';
import type { EngineCatalogFamily } from '../../engine-runtime.js';
import { controlsFor, profileFields } from '../fields.js';
import {
  EXTRACT_HF_SCRIPT,
  draftingOf,
  findLibDirs,
  isDir,
  isFile,
  preparedTokenizer,
  shapeRolePaths,
  shapeTokenizerDir,
  shapeTokenizerInputs,
} from '../helpers.js';
import { shapeAssetId, shapeBinaryFor } from '../../strata-shapes.js';
import type { StrataArgPlan, StrataBuildStep, StrataLayoutAdapter, StrataLayoutContext, StrataLayoutResult } from '../types.js';

/** The family's shape layout, or undefined when this model is not one. */
function shapeLayout(family: EngineCatalogFamily | undefined): Extract<EngineCatalogFamily['layout'], { kind: 'shape-pack' }> | undefined {
  return family?.layout.kind === 'shape-pack' ? family.layout : undefined;
}

/** Whether this family's own engine binary takes a drafter sidecar. */
function draftsFromSidecar(family: EngineCatalogFamily | undefined): boolean {
  const layout = shapeLayout(family);
  return Boolean(layout?.flags?.mtp && layout.roles.includes('mtp'));
}

function resolve(ctx: StrataLayoutContext): StrataLayoutResult {
  const { workspace, entry, python, dataRoot, modelPath, profile } = ctx;
  const family = ctx.family;
  const shape = shapeLayout(family);
  if (!family || !shape) {
    return { ok: false, missing: ['a shape-pack family'], reason: 'this model is not in a shape-engine family' };
  }
  const roles = shapeRolePaths(family, modelPath);
  if (!roles.ok) {
    return {
      ok: false,
      missing: roles.missing,
      reason: `This family needs the ${shape.component} shape engine; its role files are incomplete at ${path.dirname(modelPath)}: ${roles.missing.join('; ')}.`,
    };
  }
  const engineExe = shapeBinaryFor(shape.component) ?? ctx.binary;
  if (!engineExe) {
    return {
      ok: false,
      missing: [`the ${shape.component} shape engine`],
      code: 'shape-engine-required',
      part: { asset: shapeAssetId(shape.component), name: shape.component },
      reason: `This family needs the ${shape.component} shape engine (not the general Strata engine). Install it from the Strata card on the Inference Engines page.`,
    };
  }
  // A shape family drafts from ITS OWN sidecar file (a catalog role), never
  // from the general engine's `mtp/rt` folder — that runtime belongs to the
  // GGUF build and this engine would not read it. The console's draft switch
  // is still the operator's say: `off` drops it.
  const mtp = draftingOf(profile) === 'off' ? undefined : roles.mtpFile;
  // The projector is a ROLE file here (`.strata`), pinned by the catalog with
  // its path and digest — the same class of artefact as the pack and the
  // drafter sidecar. This engine reads nothing else: a `mmproj-*.gguf` is
  // unreadable by it (so discovery is never an option), and another `.strata`
  // would be a reader that does not match these weights. `profile.mmproj` is
  // therefore NOT consulted; only the switch's `off` sentinel survives, which
  // is why the run form offers a toggle and no path.
  const mmproj = profile.mmproj === 'off' ? undefined : roles.vision;
  const visionExe = path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision');
  // WHICH PROGRAM is this — the geometry-named shape engine, or the general
  // `strata` program a component can also ship? The two take pictures
  // differently, and the binary's own name is the only fact that says which
  // runs: `strata-hy4` / `-inkling` / `-ling32` (and q4-lite on NVIDIA/AMD)
  // read the projector THEMSELVES from `--vision <file>` and ship no encoder;
  // q4-lite on macOS ships `strata` + `strata-vision` because its tiers are
  // converted for Metal, and there the reader is the config's `vision` block.
  const engineProgram = path.basename(engineExe).replace(/\.(exe|bin)$/i, '').toLowerCase();
  const runsGeneralProgram = engineProgram === 'strata' || engineProgram === 'strata-engine';
  // The tokenizer is a launch precondition, not a nicety: the front-end exits
  // 2 on a missing `vocab.json`. A shipped tokenizer folder wins; otherwise a
  // family whose files carry no vocabulary of their own gets the one the
  // gateway BUILT (or can build) at the per-model home.
  const packTokenizer = isDir(roles.pack) ? path.join(roles.pack, 'tokenizer') : undefined;
  const tokenizerHome = shapeTokenizerDir(dataRoot, modelPath);
  let tokenizer = packTokenizer && preparedTokenizer(packTokenizer) ? packTokenizer : undefined;
  if (!tokenizer && shape.tokenizer) {
    if (!preparedTokenizer(tokenizerHome)) {
      const recipe = shape.tokenizer;
      const toolPath = path.join(workspace, 'tools', recipe.tool);
      const inputs = shapeTokenizerInputs(modelPath);
      const missing: string[] = [];
      if (!inputs) {
        // The fix differs: a size whose entry lists the companion only needs a
        // reinstall, one whose entry lists none cannot be repaired by the
        // catalog at all (the files live in a different repository).
        missing.push(roles.declaresTokenizer
          ? 'the Hugging Face tokenizer.json the converter reads (reinstall this size so the catalog fetches it)'
          : 'the Hugging Face tokenizer.json the converter reads (this size\'s files carry none, so nothing can be converted)');
      }
      if (!isFile(toolPath)) missing.push(`the ${recipe.tool} converter (repair the front-end on the Inference Engines page)`);
      missing.push(`a tokenizer built at ${tokenizerHome}`);
      return {
        ok: false,
        missing,
        // The gateway derives this input itself (ADR-0045 §9), so the console
        // offers the build rather than a form — but only when the two inputs
        // that build needs are really on disk.
        ...(inputs && isFile(toolPath) ? { buildable: true } : {}),
        reason: `This family's files carry no tokenizer of their own, and none has been built yet: ${missing.join('; ')}.`,
      };
    }
    tokenizer = tokenizerHome;
  }
  const modelName = (path.basename(roles.repoRoot) || path.basename(roles.pack, path.extname(roles.pack))).toLowerCase();
  return {
    ok: true,
    layout: {
      workspace,
      entry,
      python,
      dataRoot,
      pack: roles.pack,
      modelName,
      libDirs: findLibDirs(workspace),
      shapeRoles: {
        pack: roles.pack,
        ...(roles.ple ? { ple: roles.ple } : {}),
        ...(roles.dense ? { dense: roles.dense } : {}),
        ...(roles.embd ? { embd: roles.embd } : {}),
      },
      ...(shape.flags ? { shapeFlags: shape.flags } : {}),
      ...(tokenizer ? { tokenizer } : {}),
      ...(mtp ? { mtp } : {}),
      ...(mtp && shape.mtpSpec != null ? { mtpSpec: shape.mtpSpec } : {}),
      ...(mmproj ? { mmproj } : {}),
      engineExe,
      ...(mmproj && !runsGeneralProgram ? { visionInEngine: true } : {}),
      ...(mmproj && runsGeneralProgram && isFile(visionExe) ? { visionExe } : {}),
    },
  };
}

export const SHAPE_ADAPTER: StrataLayoutAdapter = {
  kind: 'shape-pack',
  resolve,
  args: (layout): StrataArgPlan => {
    const shape = layout.shapeRoles;
    const flags = layout.shapeFlags;
    if (!shape) return { args: [], kv: false };
    const shapeGguf = !shape.dense && shape.pack.toLowerCase().endsWith('.gguf');
    return {
      args: [
        ...(shape.dense
          ? ['--pack', shape.pack, flags?.model ?? '--native', shape.dense, '--native-dense-gguf', shape.dense]
          : [flags?.model ?? '--native', shape.pack, ...(shapeGguf ? ['--prefill', 'auto'] : [])]),
        ...(shape.ple && flags?.ple ? [flags.ple, shape.ple] : []),
        // Drafting is opt-in by FILE here: the sidecar is a catalog artefact,
        // and a family that publishes none keeps the plain launch (a flag the
        // engine's build does not take ends its start). The depth is the
        // family's own measured K, written beside the sidecar it belongs to.
        ...(flags?.mtp && layout.mtp
          ? [flags.mtp, layout.mtp, ...(flags.spec && layout.mtpSpec != null ? [flags.spec, String(layout.mtpSpec)] : [])]
          : []),
        // The projector is the shape ENGINE's own input: no sibling encoder
        // exists beside a geometry-named binary (a reinstall cannot create
        // one), so an unwritten flag here is a vision switch that does nothing.
        // The general `strata` program keeps its config `vision` block instead.
        ...(flags?.vision && layout.visionInEngine && layout.mmproj ? [flags.vision, layout.mmproj] : []),
      ],
      ctxFlag: flags?.ctx,
      kv: flags?.kv === true,
    };
  },
  // The pack role IS the launch input; only the tokenizer below is derived.
  weightsStep: () => null,
  prepared: () => false,
  tokenizerStep: (ctx, jobId): StrataBuildStep | null => {
    const family = ctx.family;
    const shape = shapeLayout(family);
    if (!shape?.tokenizer) return null;
    const recipe = shape.tokenizer;
    const toolPath = path.join(ctx.workspace, 'tools', recipe.tool);
    const inputs = shapeTokenizerInputs(ctx.modelPath);
    if (!isFile(toolPath)) return { error: `cannot prepare this model's tokenizer — the converter is missing: ${toolPath}` };
    if (!inputs) {
      return {
        error: `cannot prepare this model's tokenizer — ${path.join(path.dirname(ctx.modelPath), 'tokenizer.json')} is not beside the weights, so there is nothing to convert`,
      };
    }
    const home = shapeTokenizerDir(ctx.dataRoot, ctx.modelPath);
    const done = () => preparedTokenizer(home);
    if (recipe.via === 'manifest') {
      // The converter's own CLI reads the template from Section 0 and the
      // vocabulary from the companion `tokenizer.json`.
      return {
        cmd: ctx.python,
        args: [toolPath, '--strata', ctx.modelPath, '--hf-json', inputs.tokenizerJson, '--out', home],
        cwd: ctx.workspace,
        key: `${jobId}:tokenizer`,
        aux: false,
        name: 'tokenizer',
        skipIf: done,
      };
    }
    if (!recipe.pre) return { error: 'cannot prepare this model\'s tokenizer — the catalog declares no pre-tokenizer name for this family' };
    // Its CLI converts a GGUF only, so its `extract_hf` is called directly
    // (the same entry the vendor's own setup calls), which writes
    // `<out>/tokenizer`.
    return {
      cmd: ctx.python,
      args: ['-u', '-c', EXTRACT_HF_SCRIPT, path.dirname(toolPath), path.basename(toolPath, '.py'), inputs.hfDir, path.dirname(home), recipe.pre],
      cwd: ctx.workspace,
      key: `${jobId}:tokenizer`,
      aux: false,
      name: 'tokenizer',
      skipIf: done,
    };
  },
  drafts: {
    // A shape family drafts from a pinned sidecar file, never from the general
    // engine's `mtp/rt` build: fetching that layer would spend ~5 GB on weights
    // this engine does not read.
    buildable: () => false,
    steps: () => [],
  },
  controls: (family) => {
    const shape = shapeLayout(family);
    return controlsFor({
      kv: shape?.flags?.kv === true,
      spec: draftsFromSidecar(family),
      vision: Boolean(shape?.roles.includes('vision')),
    });
  },
  fields: (family) => {
    const shape = shapeLayout(family);
    return profileFields({
      // `dflash2` is the general engine's drafter; a shape engine takes its own
      // sidecar at the family's depth, so the mode is not this engine's.
      drafting: draftsFromSidecar(family) ? ['mtp', 'off'] : [],
      kv: shape?.flags?.kv === true,
      // No projector PATH row: the family's `vision` role file is a pinned
      // catalog artefact, so the form offers the switch only. A path field here
      // would be a control whose value the launch ignores (see `resolve`).
      vision: false,
    });
  },
  configExtras: (family) => {
    const shape = shapeLayout(family);
    // The vendor dispatches a shape family's start by `arch` (and by the
    // program's name); naming it here keeps the config the engine's own.
    return shape?.arch ? { arch: shape.arch } : {};
  },
};
