/**
 * Strata's `EngineRuntime` — the one engine id the gateway registers, with the
 * per-layout mechanisms delegated to the adapter table (ADR-0045 §6–§9).
 *
 * Three facts shape this module.
 *
 * 1. `strata.exe` is NOT an HTTP server. It is a resident stdin worker: `--serve`
 *    makes it read `GEN <max_new> <ids>` / `GENI …` lines and stream `T <id>`
 *    back, it has no tokenizer ("this build has no tokenizer"), and its argv
 *    parser treats ANY unknown flag as fatal (`unknown argument: --port` → exit
 *    2). The HTTP/OpenAI surface is the vendor's `serve/server.py`, which owns
 *    the port, spawns `strata … --serve`, and spawns the `strata-vision` encoder
 *    when its config has a `vision` block.
 *
 * 2. The thing the front-end reads is a run config (`strata-*.json`) that IS the
 *    engine command line: pack, native shard, PLE table, expert binary, MTP
 *    head, ctx, kv, pool workers, CUDA DLL dirs. The gateway writes that file.
 *    The operator supplies nothing.
 *
 * 3. The layout is OURS, under the gateway home (ADR-0045 §13). A source
 *    checkout next to a model file is not an install and is never consulted.
 *
 * Consequences the rest of the gateway reads off this module:
 *   - `serves()` is TRUE whenever the layout resolves: there is no operator
 *     setup step left to gate on.
 *   - `placement: 'engine'` — the engine's `--expert-cache` owns the split.
 *   - `acceptsFor()` answers the run controls for THIS model's layout; the
 *     static `accepts` is the engine-card default.
 *   - NO vision SIDECAR: a shape engine takes its projector as its own `--vision
 *     <file>`; the general `strata` program starts `strata-vision` from the
 *     config's `vision` block. Either way `server.py` owns the process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resourcePlan } from './resources.js';
import type { EngineAsset, EngineCatalogFamily, EngineServeVerdict, EngineSpawnSpec, EngineRuntime } from '../../../backend/src/local/engine-runtime.js';
import type { GgufMeta } from '../../../backend/src/local/gguf.js';
import { missingCompanionBinaries, strataDataDir, strataDefaultCtx, strataDraftLayerPresent, strataPackTarget } from './helpers.js';

function isFile(path: string): boolean {
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}
import {
  asProfile,
  catalogFamilyFor,
  draftingOf,
  kvFor,
  readPackExpertBytes,
  resolveWorkspaceParts,
  strataCatalog,
  } from './helpers.js';
import { STRATA_FAMILY_ARCHES } from './family-arches.js';
import { installedShapeLaunchRows, shapeAssetItems, shapeBinaryFor } from './strata-shapes.js';
import { installStrataAsset, removeStrataAsset, strataFrontEndAsset } from './assets.js';
import { strataConfigPath, buildStrataConfig, writeStrataConfig } from './config.js';
import { acceptsFor, STRATA_PROFILE, STRATA_SETUP } from './profile.js';
import { adapterFor, layoutKindFor, resolveStrataLayout } from './registry.js';
import type { StrataLayout, StrataLayoutContext, StrataProfile } from './types.js';

/** A layout-context view of a launch that already resolved. */
function contextOf(
  layout: StrataLayout,
  modelPath: string,
  family: EngineCatalogFamily | undefined,
  profile: StrataProfile,
  binary?: string,
): StrataLayoutContext {
  return {
    workspace: layout.workspace,
    entry: layout.entry,
    python: layout.python,
    dataRoot: layout.dataRoot,
    family,
    profile,
    modelPath,
    ...(binary ? { binary } : {}),
  };
}

/**
 * Capability tags one resolved layout carries (ADR-0045). `vision` means the
 * layout pairs a projector this engine can read with these weights — the role
 * file, pinned `mmproj` or discovered `mmproj-*.gguf` that `resolveMmproj`
 * accepted. The encoder binary is an INSTALLATION asset (`strata-vision`
 * beside the engine, resolved at launch), so a model whose projector is on disk
 * still badges vision while the front-end is being repaired.
 */
function layoutCapabilities(layout: StrataLayout): string[] {
  return layout.mmproj ? ['vision'] : [];
}

/**
 * Components whose installed program reads pictures through a sibling
 * `strata-vision` encoder. A geometry-named shape engine reads the projector
 * itself (`--vision <file>`) and ships no such binary, so reporting one missing
 * there would be an amber row the operator can never clear. The exception is a
 * component that ships the general `strata` program (q4-lite on macOS, whose
 * `.strata` tiers are converted for Metal) — that one runs the program the
 * encoder belongs to, and the row's Reinstall restores it.
 */
function shapesPairingAVisionModel(): Set<string> {
  const out = new Set<string>();
  for (const family of strataCatalog()?.families ?? []) {
    const layout = family.layout;
    if (layout.kind !== 'shape-pack' || !layout.roles.includes('vision')) continue;
    const exe = shapeBinaryFor(layout.component);
    if (!exe) continue;
    const program = path.basename(exe).replace(/\.(exe|bin)$/i, '').toLowerCase();
    if (program === 'strata' || program === 'strata-engine') out.add(layout.component);
  }
  return out;
}

/**
 * A shape asset row reports the companion files its build is missing
 * (`strata-vision` beside the `strata` program, which a GGUF pack runs). The
 * row's own Reinstall action restores them, because a reinstall wipes and
 * re-extracts the build.
 */
function withBuildCompanions(asset: EngineAsset): EngineAsset {
  const component = asset.component;
  const target = asset.installed?.target;
  if (!component || !target || !shapesPairingAVisionModel().has(component)) return asset;
  const missing = missingCompanionBinaries(shapeBinaryFor(component, target));
  return missing.length > 0 ? { ...asset, missing } : asset;
}

export const STRATA_RUNTIME: EngineRuntime = {
  // `--expert-cache auto` owns placement; there is no `-ngl` to fill in.
  placement: 'engine',
  // The family gate's strong set (ADR-0045 §6): the arches this engine serves.
  // Core aggregates it (`engineFamilyArches`); a tree-less caller (draft
  // fallback) reads it instead of importing this package.
  familyArches: [...STRATA_FAMILY_ARCHES],
  // A Hub tree that carries `pack/native_experts.txt` already ships a FINISHED
  // pack — the marker is the completion file the packer publishes LAST (the
  // same proof `looksLikePack` requires on disk), so a half-built tree can
  // never read as `native`. The core's compat probe reads this DECLARATION.
  hubNativePackMarker: 'pack/native_experts.txt',
  // The engine-card default. The run form's truth is `acceptsFor` below: a
  // shape family may take no `--kv`, and only a family with a drafter has a
  // drafting choice, so one global answer would offer controls that do nothing.
  accepts: { ngl: false, kv: false, spec: true, vision: true, resources: true },
  acceptsFor: ({ modelPath, meta }) => acceptsFor({ modelPath, ...(meta && typeof meta === 'object' && 'arch' in meta && (meta as { arch?: string }).arch ? { arch: (meta as { arch: string }).arch } : {}) }),

  serves: ({ modelPath, meta, profile }) => {
    // A shape family's anchor is often a `.strata` pack, which the shape engine
    // reads DIRECTLY — refusing it as "not a GGUF shard" would make every such
    // family unservable before its role files were even looked at.
    const family = catalogFamilyFor(modelPath, meta?.arch);
    const shapeAnchor = family?.layout.kind === 'shape-pack';
    if (!shapeAnchor && !modelPath.toLowerCase().endsWith('.gguf')) {
      return { serves: false, family: false, reason: 'Strata loads GGUF shards; this file is not one, so its engine cannot serve it' };
    }
    // A ready-made / shape pack is the engine's OWN format: its anchor may be
    // dense BY DESIGN (experts live in `pack/`) or a `.strata` file the shape
    // engine reads, so the expert-count gate below would refuse a perfectly
    // runnable model. The layout's role files (and the shape binary) are the
    // assertion here.
    if (family?.layout.kind === 'ready-pack' || shapeAnchor) {
      const resolved = resolveStrataLayout({ modelPath, profile, ...(meta && typeof meta === 'object' && 'arch' in meta && (meta as { arch?: string }).arch ? { arch: (meta as { arch: string }).arch } : {}) });
      const kind = family.layout.kind;
      const typed = asProfile(profile) ?? {};
      if (resolved.ok) {
        const capabilities = layoutCapabilities(resolved.layout);
        return {
          serves: true,
          family: true,
          ...(capabilities.length > 0 ? { capabilities } : {}),
          ...(adapterFor(kind).drafts.buildable(contextOf(resolved.layout, modelPath, family, typed)) ? { preparable: true } : {}),
        };
      }
      return {
        serves: false,
        family: true,
        reason: resolved.reason,
        ...(resolved.code ? { code: resolved.code } : {}),
        ...(resolved.part ? { part: resolved.part } : {}),
        // A derived input the gateway can build (a shape family's tokenizer
        // included) is an OFFER, not a dead end: without this the console
        // had a reason and no button.
        ...(resolved.buildable ? { buildable: true } : {}),
      };
    }
    // An UNREADABLE header is not a dense model. Reporting "no routed experts"
    // for a truncated shard or a foreign file sent the operator looking for a
    // different model instead of the real cause (the wrong shard, or a failed
    // scan), so that answer is stated on its own.
    if (!meta || meta.ok === false) {
      const why = meta?.reason ? ` (${meta.reason})` : '';
      return {
        serves: false,
        family: false,
        reason: `this file's GGUF header could not be read${why}, so the engine's layout for it cannot be resolved — check that it is shard 1 of the model`,
      };
    }
    // llama.cpp's merged tensors (attn_qkv_gate / ssm_beta_alpha /
    // hc_*_down_inject) cannot become a pack: the trunk-view split cuts the
    // gate/up rows out of a concatenated quant row, and every K-family slice
    // starts mid super-block — the engine's layout loader refuses the result
    // ("expert geometry is not whole blocks", measured on AD-Q5_K_M). The
    // packer itself accepts the file, so without this gate the console offered
    // a Build Pack button whose build ended in engine refusal after minutes.
    // A published file with independent expert tensors (every catalog family)
    // never reaches this branch: mergedTensors is false there.
    if (meta.mergedTensors === true) {
      return {
        serves: false,
        family: true,
        code: 'merged-tensors',
        reason: 'this file uses llama.cpp\'s merged tensors (attn_qkv_gate and friends); their expert rows cannot be packed for Strata — the quant super-blocks do not survive the split. Serve it with llama.cpp.',
      };
    }
    const experts = meta.experts ?? 0;
    const arch = meta.arch ?? '';
    if (experts <= 0) {
      return {
        serves: false,
        family: false,
        reason: 'this checkpoint declares no routed experts (it is dense), and Strata only serves Mixture-of-Experts models',
      };
    }
    // No operator setup step gates this: the front-end and the data directory
    // are the gateway's. `needsSetup` is never set (ADR-0045 §8, §13).
    const resolved = resolveStrataLayout({ modelPath, profile, ...(arch ? { arch } : {}) });
    if (resolved.ok) {
      const kind = family?.layout.kind ?? 'gguf-pack';
      const typed = asProfile(profile) ?? {};
      const capabilities = layoutCapabilities(resolved.layout);
      return {
        serves: true,
        family: true,
        ...(capabilities.length > 0 ? { capabilities } : {}),
        // The draft layer is the one thing a RUNNABLE model can still lack,
        // and its absence is a silent 2× in decode speed — so it is reported
        // as work the engine can do, not as a difference the operator cannot
        // see. An own-path family has no separate layer to build.
        ...(adapterFor(kind).drafts.buildable(contextOf(resolved.layout, modelPath, family, typed)) ? { preparable: true } : {}),
      };
    }
    // Unresolvable, and the reason names the missing artefact.
    return {
      serves: false,
      family: arch ? STRATA_FAMILY_ARCHES.has(arch) : false,
      reason: resolved.reason,
      // A fixable-by-installing refusal names its part, so the console can
      // translate it and link to that part's row instead of showing prose only.
      ...(resolved.code ? { code: resolved.code } : {}),
      ...(resolved.part ? { part: resolved.part } : {}),
      // The pack is the one input the gateway can produce itself (ADR-0045 §9):
      // when the layout says so, the console offers a build, not a form.
      ...(resolved.buildable ? { buildable: true } : {}),
    };
  },

  resolveCtx: ({ requested, profile, meta }) => {
    // The config is generated per launch, so the ctx the operator picked IS the
    // truth — it is what `--max-context` will say. A stored `maxContext` answers
    // the `auto` pick only (the value a previous launch or Tune left behind);
    // letting it win over an explicit pick turned the run page's ladder into a
    // dead control AND collapsed every Tune candidate onto one context.
    const overrides = asProfile(profile);
    const ceiling = meta?.maxCtx && meta.maxCtx >= 256 ? meta.maxCtx : undefined;
    const chosen = Number.isFinite(requested) && requested >= 256
      ? Math.floor(requested)
      : (overrides?.maxContext ?? strataDefaultCtx());
    return ceiling ? Math.min(chosen, ceiling) : chosen;
  },

  spawnPlan: async (facts) => {
    const profile = asProfile(facts.profile) ?? {};
    const resolved = resolveStrataLayout({ modelPath: facts.modelPath, profile, binary: facts.binary });
    if (!resolved.ok) return { error: resolved.reason };
    const { layout } = resolved;
    // The family's layout decides how the engine is told to load these weights
    // (a built pack, the GGUF itself with its architecture named, or the
    // ready-made role files).
    const family = catalogFamilyFor(facts.modelPath);
    const kind = layoutKindFor(family);
    const drafting = draftingOf(profile);
    // What this launch cannot give up: the arena the pack declares.
    const ramNeed = readPackExpertBytes(layout.pack);
    // Everything the generated config is built from, resolved ONCE: the launch
    // writes this object and the preview reports the same bytes, so the panel
    // and the spawn can never disagree.
    const configInput = {
      layout,
      modelPath: facts.modelPath,
      engineExe: layout.engineExe ?? facts.binary,
      ctx: facts.ctx,
      kv: kvFor(profile),
      ...(profile.parallel !== undefined ? { parallel: profile.parallel } : {}),
      drafting,
      engineBackend: facts.backend,
      layoutKind: kind,
      // The adapter contributes the keys its engine cannot start without: a
      // shape family's `arch`, an own-path family's `arch` + `--mtp N` depth.
      ...adapterFor(kind).configExtras(family, drafting),
      ...(facts.servedName ? { servedName: facts.servedName } : {}),
      resources: resourcePlan({
        headroom: facts.options.headroom,
        ...(facts.vramMb != null ? { vramMb: facts.vramMb } : {}),
        ramBytes: os.totalmem(),
        // The arena has to land in what is FREE now, not in the machine's
        // total: this is the launch's own budget, so it reads the same figure
        // (os.freemem) the engine measured its shortfall against.
        ramAvailableBytes: os.freemem(),
        ...(ramNeed != null ? { ramNeedBytes: ramNeed } : {}),
      }),
      extraArgs: facts.options.extraArgs,
    };
    // The config path is stable for this (model, ctx) pair, so the preview
    // names exactly the file the launch writes without touching the disk — and
    // carries the CONTENT, because this argv is only `--config <file>`: without
    // it the console shows a path and hides the engine command line inside it.
    let configPath: string;
    let derived: EngineSpawnSpec['derived'];
    if (facts.preview) {
      configPath = strataConfigPath(layout, facts.ctx);
      derived = [{ path: configPath, content: JSON.stringify(buildStrataConfig(configInput), null, 1) }];
    } else {
      const config = writeStrataConfig(configInput);
      if (!config.ok) return { error: config.error };
      configPath = config.path;
    }

    const args = [layout.entry, '--engine', 'strata', '--config', configPath, '--port', String(facts.port)];
    if (facts.host && facts.host !== '127.0.0.1') args.push('--host', facts.host);

    // ONE process. The vision encoder is `server.py`'s child (its config's `vision`
    // block), not the gateway's: `strata-vision.exe` reads `ENC` lines from
    // stdin, so a second process listening on a port would never be reachable.
    const spec: EngineSpawnSpec = { cmd: layout.python, args, cwd: layout.workspace, key: facts.runId, aux: false, port: facts.port, name: 'engine', ...(derived ? { derived } : {}) };
    return [spec];
  },

  /**
   * Prepare the launch input this family needs, with the workspace's OWN tooling
   * (ADR-0045 §9). WHICH tool is the family's adapter, not a guess: the packed
   * layout runs `iq_pack.py`, the in-place layout runs `strata_tokenizer.py`,
   * the shape layout builds the tokenizer its files do not carry, and the
   * ready-made layout has nothing to pack.
   *
   * The MTP draft layer follows the layouts that USE it (packed / ready-made),
   * never a shape family whose drafter is a pinned sidecar file — a layer the
   * engine would not read must not be offered as work. `skipIf` is the vendor's
   * own rule ("nothing already prepared is done again") applied per step, so a
   * finished layer costs no process and a restart resumes mid-chain.
   *
   * No build step has a port: a build serves nothing.
   */
  build: async (input) => {
    const parts = resolveWorkspaceParts();
    if (!parts.ok) {
      return {
        error: `cannot prepare this model — Strata's front-end runtime is missing or incomplete: ${parts.missing.join('; ')}. Install or repair it from the Strata card on the Inference Engines page.`,
      };
    }
    const family = catalogFamilyFor(input.modelPath);
    const profile = asProfile(input.profile) ?? {};
    const adapter = adapterFor(layoutKindFor(family));
    const ctx: StrataLayoutContext = {
      ...parts.parts,
      family,
      profile,
      modelPath: input.modelPath,
      ...(input.binary ? { binary: input.binary } : {}),
    };
    const steps: EngineSpawnSpec[] = [];

    const tokenizer = adapter.tokenizerStep(ctx, input.jobId);
    if (tokenizer) {
      if ('error' in tokenizer) return tokenizer;
      steps.push(tokenizer);
    }

    // Already prepared is not re-prepared: the model's layout resolving at all
    // means its weights input exists (whatever directory the matcher chose or
    // whichever tokenizer files are complete). This is what lets a build that
    // only wants the draft layer skip a 60 GB repack.
    const prepared = () =>
      resolveStrataLayout({
        modelPath: input.modelPath,
        profile: input.profile,
        ...(input.binary ? { binary: input.binary } : {}),
      }).ok || adapter.prepared(ctx);
    const weights = adapter.weightsStep(ctx, input.jobId, prepared);
    if (weights) {
      if ('error' in weights) return weights;
      steps.push(weights);
    }

    // The draft layer is optional: it never blocks the weights' step.
    steps.push(...adapter.drafts.steps(ctx, input.jobId));

    // Nothing missing means nothing to do — and saying so is better than a job
    // that finishes instantly with no explanation.
    if (steps.every((step) => step.skipIf?.() === true)) {
      return { error: 'nothing to prepare: this model is already complete for this engine', code: 'nothing-to-do' };
    }
    return steps;
  },

  profile: STRATA_PROFILE,
  setup: STRATA_SETUP,
  catalog: strataCatalog,
  // The DFlash2 drafter is this engine's optional artefact (fetched through the
  // control bundle); the console renders that row from this declaration.
  drafter: true,
  // A shape family runs the component compiled for ITS geometry, unpacked
  // beside the general engine — the general install record cannot name it, so
  // the launch rows come from the shape state (ADR-0045 §7). Asked for one
  // model, only that model's geometry is answered; the general families have no
  // declared rows at all, because they run the general engine this gateway
  // installs (and therefore DO need its record).
  launchTargets: (query) => {
    const rows = installedShapeLaunchRows();
    const modelPath = query?.modelPath;
    let component: string | null = null;
    if (modelPath) {
      const family = catalogFamilyFor(modelPath, query?.arch);
      component = family && family.layout.kind === 'shape-pack' ? family.layout.component : null;
    }
    return rows
      .filter((row) => !modelPath || row.component === component)
      .map((row) => ({
        target: row.target,
        version: row.version,
        installDir: row.installDir,
        binaries: row.binaries,
        installedAt: row.installedAt,
        component: row.component,
      }));
  },
  /**
   * The disk facts this engine derives launch inputs from change WITHOUT a
   * header change: a pack deleted (an operator cleanup), a draft layer
   * landing, the front-end repaired. `serves()`'s verdict is a cache, and this
   * hook is the honest re-check the store asks per runnable row — one cheap
   * probe, never a full header re-walk (ADR-0045 §13).
   */
  /**
   * Which drafting modes this model can use, from artefacts on THIS machine
   * (`choices` answers "what is on disk" — what the picker offers; a stored
   * choice may outlive a scan). MTP needs the runtime tensors, DFlash2 the
   * packed drafter; both only apply to a family arch (ADR-0045).
   */
  draftChoices: ({ meta }: { filePath: string; meta: GgufMeta | null }) => {
    const arch = meta?.arch;
    if (!arch || !STRATA_FAMILY_ARCHES.has(arch)) return [];
    const data = strataDataDir();
    const choices: string[] = [];
    try {
      if (fs.readdirSync(path.join(data, 'dflash2')).some((name) => name.endsWith('.pack'))) choices.push('dflash2');
    } catch {
      // no drafter dir
    }
    const rt = path.join(data, 'mtp', 'rt');
    if (isFile(path.join(rt, 'experts.bin')) || isFile(path.join(rt, 'dense.bin'))) choices.push('mtp');
    return choices;
  },
  verdictStale: ({ filePath, verdict, profile, meta }: { filePath: string; verdict: EngineServeVerdict; profile: unknown; meta: unknown }) => {
    // A code-carrying refusal comes from a SHORT-CIRCUIT branch of `serves()`
    // (merged tensors, a layout component, the front-end probe) that never
    // consulted `resolveStrataLayout` — re-resolving here would answer a layout
    // the verdict never used, disagree with it, and re-derive the row on EVERY
    // list call. A code names an installation fact the engines page fixes, and
    // every fix path already calls `rescanInstalledModels()`.
    if (verdict.code) return false;
    if (verdict.serves === true) {
      // The pack IS the launch input for a packed row: deleting it on disk
      // leaves a serving row whose next launch answers local_run_inactive.
      if (isDir(strataPackTarget(strataDataDir(), filePath))) return false;
      if (verdict.preparable !== true) return true;
      // One cheap probe (a few stats), never a full lookahead: this runs on
      // every list call for every runnable model.
      return strataDraftLayerPresent(profile);
    }
    const again = resolveStrataLayout({ modelPath: filePath, profile, ...(meta && typeof meta === 'object' && 'arch' in meta && (meta as { arch?: string }).arch ? { arch: (meta as { arch: string }).arch } : {}) });
    if (again.ok) return true;
    if (Boolean(again.buildable) !== Boolean(verdict.buildable)) return true;
    return again.reason !== verdict.reason;
  },
  // The front-end runtime and the shape engines are parts of the INSTALLATION,
  // not of any model: the engines page lists, installs and removes them here so
  // nothing this engine needs can sit on disk invisible (ADR-0045 §7).
  assets: () => [strataFrontEndAsset(), ...shapeAssetItems().map(withBuildCompanions)],
  installAsset: installStrataAsset,
  removeAsset: async (assetId) => removeStrataAsset(assetId),
};
