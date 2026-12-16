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
 *   - `serves()` is TRUE only for a DEDICATED pack family whose layout
 *     resolves (a ready-made pack or a shape-engine pack). A generic GGUF is
 *     refused by name — it belongs to the PolyStrata engine or llama.cpp — and
 *     the retired `gguf-inplace` / `gguf-pack` routes do not exist here.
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
import { missingCompanionBinaries, ramKeepHostFor, strataDataDir, strataDefaultCtx, strataDraftLayerPresent } from './helpers.js';

function isFile(path: string): boolean {
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}
import {
  asProfile,
  catalogFamilyFor,
  catalogModelFor,
  draftingOf,
  kvFor,
  pinnedRolePath,
  projectorChoicesForModel,
  readPackExpertBytes,
  resolveWorkspaceParts,
  strataCatalog,
  } from './helpers.js';
import { installedShapeLaunchRows, shapeAssetItems, shapeBinaryFor } from './strata-shapes.js';
import { installStrataAsset, removeStrataAsset, strataFrontEndAsset } from './assets.js';
import { strataConfigPath, buildStrataConfig, writeStrataConfig } from './config.js';
import { shapeComponentsEnv } from './components.js';
import { acceptsFor, fieldsFor, STRATA_PROFILE, STRATA_SETUP } from './profile.js';
import { strataShapeFit } from './fit.js';
import { strataEstimateDetail } from './locale.js';
import { adapterFor, layoutKindFor, resolveStrataLayout, strataDedicatedPackReason } from './registry.js';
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

/**
 * The ctx an AUTO pick resolves to when the weights do not fit the card (the
 * launch is hybrid by necessity): half the gateway default, which halves the KV
 * cache the card still has to hold. Only ever a DEFAULT — a ladder pick or a
 * stored `maxContext` overrides it.
 */
const STRATA_HYBRID_AUTO_CTX = 16384;
/** Weights above this share of total VRAM leave no room for a wide window's KV
 *  beside them, so the AUTO pick takes the hybrid default. The total file size
 *  is the honest proxy the header can offer: the dense half, the KV and the
 *  runtime overhead all compete for the same card. */
const STRATA_HYBRID_FIT_RATIO = 0.9;

export const STRATA_RUNTIME: EngineRuntime = {
  // `--expert-cache auto` owns placement; there is no `-ngl` to fill in.
  placement: 'engine',
  // A Hub tree that carries `pack/native_experts.txt` already ships a FINISHED
  // pack — the marker is the completion file the packer publishes LAST (the
  // same proof `looksLikePack` requires on disk), so a half-built tree can
  // never read as `native`. The core's compat probe reads this DECLARATION.
  hubNativePackMarker: 'pack/native_experts.txt',
  // The engine-card default. The run form's truth is `acceptsFor` below: a
  // shape family may take no `--kv`, and only a family with a drafter has a
  // drafting choice, so one global answer would offer controls that do nothing.
  accepts: { ngl: false, kv: false, spec: true, vision: true, resources: true },
  acceptsFor: ({ modelPath }) => acceptsFor({ modelPath }),

  serves: ({ modelPath, profile }) => {
    // The policy gate is the layout resolution itself: it answers the
    // `dedicated-pack-required` refusal for a file no dedicated family pins
    // (a generic GGUF included), naming PolyStrata / llama.cpp — so this
    // module holds no header gate and no per-kind branch of its own.
    const family = catalogFamilyFor(modelPath);
    const resolved = resolveStrataLayout({ modelPath, profile });
    const typed = asProfile(profile) ?? {};
    if (resolved.ok) {
      const capabilities = layoutCapabilities(resolved.layout);
      return {
        serves: true,
        family: true,
        ...(capabilities.length > 0 ? { capabilities } : {}),
        // The draft layer is the one thing a RUNNABLE model can still lack,
        // and its absence is a silent 2× in decode speed — so it is reported
        // as work the engine can do, not as a difference the operator cannot
        // see. A shape family drafts from a pinned sidecar (nothing to build).
        ...(adapterFor(resolved.layout.kind).drafts.buildable(contextOf(resolved.layout, modelPath, family, typed))
          ? { preparable: true }
          : {}),
      };
    }
    return {
      serves: false,
      family: family != null,
      reason: resolved.reason,
      // A fixable-by-installing refusal names its part, so the console can
      // translate it and link to that part's row instead of showing prose only.
      ...(resolved.code ? { code: resolved.code } : {}),
      ...(resolved.part ? { part: resolved.part } : {}),
      // A derived input the gateway can build (a shape family's tokenizer
      // included) is an OFFER, not a dead end: without this the console had a
      // reason and no button.
      ...(resolved.buildable ? { buildable: true } : {}),
    };
  },

  /**
   * The host-RAM plan the gateway's launch gate compares with the machine's
   * total (ADR-0055). The vendor's own `ramGb` is the number — it is the
   * engine's declared resident set for exactly these weights, not a gateway
   * estimate. A file the table does not pin falls back to the header's own
   * verdict: a MoE load keeps its expert arena in host RAM by design (there is
   * no option that moves it), so the weights' size IS the plan.
   */
  hostRamPlanMb: ({ modelPath, meta, sizeBytes }) => {
    const entry = catalogModelFor(modelPath);
    if (entry?.ramGb != null) return entry.ramGb * 1024;
    if ((meta?.experts ?? 0) > 0) return sizeBytes / (1024 * 1024);
    return undefined;
  },

  /**
   * Package-owned resource projection for the dedicated shape families
   * (ADR-0045): the card side is the vendor fit model's VRAM occupancy and
   * the host side is its resident need. A ready-made pack has no shape fit
   * table and answers null — its budget stays the pack declaration.
   */
  estimateResources: async (input) => {
    const family = catalogFamilyFor(input.modelPath);
    const model = catalogModelFor(input.modelPath);
    if (!family || family.layout.kind !== 'shape-pack' || !model) return null;
    const profile = asProfile(input.profile) ?? {};
    const resolved = resolveStrataLayout({
      modelPath: input.modelPath,
      profile,
      ...(input.binary ? { binary: input.binary } : {}),
    });
    const layout = family.layout;
    const mtp = resolved.ok
      ? Boolean(resolved.layout.mtp)
      : draftingOf(profile) !== 'off' && Boolean(layout.flags?.mtp && layout.roles.includes('mtp'));
    const vision = resolved.ok
      ? Boolean(resolved.layout.mmproj)
      : profile.mmproj !== 'off' && layout.roles.includes('vision');
    const fit = strataShapeFit({
      familyId: family.id,
      modelId: model.id,
      ctx: input.ctx,
      ...(input.vramMb != null ? { vramMb: input.vramMb } : {}),
      ramBytes: input.ramBytes ?? os.totalmem(),
      profile,
      mtp,
      vision,
    });
    if (!fit || !Number.isFinite(fit.vramBytes) || fit.vramBytes <= 0) return null;
    return { vramBytes: fit.vramBytes, detail: strataEstimateDetail };
  },

  recommendLaunch: (input) => {
    const headroom = input.mode === 'balanced';
    const ceiling = input.meta?.maxCtx && input.meta.maxCtx >= 256 ? input.meta.maxCtx : undefined;
    const baseCtx = ceiling ? Math.min(strataDefaultCtx(), ceiling) : strataDefaultCtx();
    const isHybrid = input.vramMb != null && input.vramMb > 0 && input.sizeBytes > input.vramMb * 1024 * 1024 * STRATA_HYBRID_FIT_RATIO;
    const ctx = isHybrid && headroom ? Math.min(baseCtx, STRATA_HYBRID_AUTO_CTX) : baseCtx;
    const supportsKv = fieldsFor({ modelPath: input.modelPath }).some((f) => f.key === 'kv');
    const kv = input.mode === 'performance' && input.vramMb != null && input.vramMb >= 24 * 1024 ? 'fp16' : 'int8';
    const resourceMode = input.mode === 'performance' ? 'performance' : 'work';
    const profile: Record<string, unknown> = {
      drafting: 'auto',
      ...(supportsKv ? { kv } : {}),
      resourceMode,
    };
    const ctxLabel = ctx >= 1024 ? `${Math.round(ctx / 1024)}K` : String(ctx);
    return {
      options: { ctx, headroom, extraArgs: [] },
      profile,
      summary: {
        'zh-CN': `MoE 专用引擎 · ${ctxLabel} 上下文${supportsKv ? ` · ${kv.toUpperCase()} KV` : ''} · ${resourceMode === 'performance' ? '全力性能' : '留出余量'}`,
        'en-US': `Dedicated MoE · ${ctxLabel} ctx${supportsKv ? ` · ${kv.toUpperCase()} KV` : ''} · ${resourceMode === 'performance' ? 'Performance' : 'Balanced'}`,
      },
    };
  },

  resolveCtx: ({ requested, profile, meta, sizeBytes, vramMb }) => {
    // The config is generated per launch, so the ctx the operator picked IS the
    // truth — it is what `--max-context` will say. A stored `maxContext` answers
    // the `auto` pick only (the value a previous launch or Tune left behind);
    // letting it win over an explicit pick turned the run page's ladder into a
    // dead control AND collapsed every Tune candidate onto one context.
    const overrides = asProfile(profile);
    const ceiling = meta?.maxCtx && meta.maxCtx >= 256 ? meta.maxCtx : undefined;
    const picked = Number.isFinite(requested) && requested >= 256;
    const chosen = picked
      ? Math.floor(requested)
      : (overrides?.maxContext ?? strataDefaultCtx());
    const capped = ceiling ? Math.min(chosen, ceiling) : chosen;
    // AUTO pick on a card the weights do not fit: the launch is necessarily
    // hybrid — the expert arena spills to host RAM while the KV cache still
    // comes off the card — and a wide window's KV is VRAM this class of
    // machine cannot spare (the vendor's own setup guidance keeps a modest
    // window on a 24 GB card for exactly this reason). Half the gateway
    // default is the one lever that buys headroom without changing what the
    // model IS; an explicit pick or a stored pin always wins, so the ladder
    // stays a real control.
    if (!picked && overrides?.maxContext == null && sizeBytes != null && vramMb != null && vramMb > 0) {
      if (sizeBytes > vramMb * 1024 * 1024 * STRATA_HYBRID_FIT_RATIO) {
        return Math.min(capped, STRATA_HYBRID_AUTO_CTX);
      }
    }
    return capped;
  },

  spawnPlan: async (facts) => {
    const profile = asProfile(facts.profile) ?? {};
    const resolved = resolveStrataLayout({ modelPath: facts.modelPath, profile, binary: facts.binary });
    if (!resolved.ok) return { error: resolved.reason };
    const { layout } = resolved;
    // The family's own adapter decides how the engine is told to load these
    // weights: a ready-made pack names its role files, a shape family names
    // its pack plus its own flag spellings. The kind rides on the layout the
    // resolution returned, so nothing is re-derived here.
    const family = catalogFamilyFor(facts.modelPath);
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
      // The adapter contributes the keys its engine cannot start without: a
      // shape family's `arch`.
      ...adapterFor(layout.kind).configExtras(family, drafting),
      ...(facts.servedName ? { servedName: facts.servedName } : {}),
      resources: resourcePlan({
        host: ramKeepHostFor(family),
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

    // A shape family's version-gated flags (`--ram-reserve-mib`) are kept by
    // the front-end only when its components scan can read the installed
    // engine — the gateway's own store is invisible to it (components.ts).
    const componentsEnv = ramKeepHostFor(family) === 'q4-lite' ? shapeComponentsEnv(layout.engineExe ?? facts.binary) : undefined;

    // ONE process. The vision encoder is `server.py`'s child (its config's `vision`
    // block), not the gateway's: `strata-vision.exe` reads `ENC` lines from
    // stdin, so a second process listening on a port would never be reachable.
    const spec: EngineSpawnSpec = { cmd: layout.python, args, cwd: layout.workspace, key: facts.runId, aux: false, port: facts.port, name: 'engine', ...(componentsEnv ? { env: componentsEnv } : {}), ...(derived ? { derived } : {}) };
    return [spec];
  },

  /**
   * Prepare the launch input this family needs, with the workspace's OWN tooling
   * (ADR-0045 §9). WHICH tool is the family's adapter, not a guess: the shape
   * layout builds the tokenizer its files do not carry, and the ready-made
   * layout has nothing to pack — only its own MTP draft layer.
   *
   * The MTP draft layer follows the layout that USES it (ready-made), never a
   * shape family whose drafter is a pinned sidecar file — a layer the engine
   * would not read must not be offered as work. `skipIf` is the vendor's own
   * rule ("nothing already prepared is done again") applied per step, so a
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
    const kind = layoutKindFor(family);
    if (!kind) {
      // The policy gate again, on the build path: a generic GGUF is never
      // prepared for THIS engine (the console offers PolyStrata / llama.cpp).
      return { error: `cannot prepare this model — ${strataDedicatedPackReason()}` };
    }
    const profile = asProfile(input.profile) ?? {};
    const adapter = adapterFor(kind);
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
    // means its weights input exists (a ready-made pack's roles, a shape
    // family's files and tokenizer). This is what lets a build that only wants
    // the draft layer skip the rest.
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
  // model, only that model's geometry is answered; the ready-made family has no
  // declared rows at all, because it runs the general engine this gateway
  // installs (and therefore DOES need its record).
  launchTargets: (query) => {
    const rows = installedShapeLaunchRows();
    const modelPath = query?.modelPath;
    let component: string | null = null;
    if (modelPath) {
      const family = catalogFamilyFor(modelPath);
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
   * Which drafting modes this model can use. A ready-made layout answers from
   * THIS machine's artefacts (MTP needs the runtime tensors, DFlash2 the
   * packed drafter). A shape family drafts from its OWN pinned sidecar (a
   * catalog role file): the run form's select is scan-driven whenever this
   * engine answers a hook, so an empty answer would leave the form with no
   * MTP row — the operator could never pick the drafter. The pinned path is
   * answered even when the file is not on disk, which renders as a disabled
   * "missing file" row naming what to download instead of a silently
   * text-only launch.
   */
  draftChoices: ({ filePath }) => {
    const family = catalogFamilyFor(filePath);
    const kind = layoutKindFor(family);
    if (kind === 'shape-pack' && family) {
      const sidecar = pinnedRolePath(family, filePath, 'mtp');
      if (!sidecar) return [];
      return [{ value: 'mtp', label: 'MTP', source: 'artifact', filePath: sidecar }];
    }
    if (kind !== 'ready-pack') return [];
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
  /**
   * Projector files this model's layout can read: a shape pack's pinned
   * `vision` role, or (for the ready-made layout) the model's companions, the
   * catalog pin and the `mmproj-*.gguf` scan. Discovery only — the launch still
   * resolves through `resolveMmproj`'s fixed order.
   */
  projectorChoices: ({ filePath, companions }) => projectorChoicesForModel({
    modelPath: filePath,
    companions,
  }),
  /**
   * The disk facts this engine derives launch inputs from change WITHOUT a
   * header change: a draft layer landing (or vanishing), the front-end
   * repaired. `serves()`'s verdict is a cache, and this hook is the honest
   * re-check the store asks per runnable row — one cheap probe, never a full
   * header re-walk (ADR-0045 §13).
   */
  verdictStale: ({ filePath, verdict, profile }: { filePath: string; verdict: EngineServeVerdict; profile: unknown; meta: unknown }) => {
    // A code-carrying refusal comes from a SHORT-CIRCUIT branch of `serves()`
    // (the policy gate, a layout component, the front-end probe) that never
    // consulted a layout the verdict could re-resolve — re-deriving here would
    // answer a layout the verdict never used, disagree with it, and re-derive
    // the row on EVERY list call. A code names an installation fact the
    // engines page fixes, and every fix path already calls
    // `rescanInstalledModels()`.
    if (verdict.code) return false;
    if (verdict.serves === true) {
      // A serving row's one disk-derived offer is the draft layer: `preparable`
      // is TRUE while the layer is missing and the workspace can build it, so
      // the store must see the layer land (build done) and vanish (deleted).
      // Shape families derive nothing here — their drafter is a pinned sidecar,
      // and a deleted one is a launch failure the health plane reports.
      if (layoutKindFor(catalogFamilyFor(filePath)) !== 'ready-pack') return false;
      const drafting = draftingOf(asProfile(profile) ?? {});
      if (drafting === 'off' || drafting === 'dflash2') return false;
      return strataDraftLayerPresent(profile) === (verdict.preparable === true);
    }
    const again = resolveStrataLayout({ modelPath: filePath, profile });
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
