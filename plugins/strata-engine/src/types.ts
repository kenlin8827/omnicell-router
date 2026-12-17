/**
 * The shapes the Strata runtime is built from, and the adapter contract that
 * separates its two dedicated-pack mechanisms (ADR-0045 §6–§9).
 *
 * A `layout.kind` is not a file extension: a ready-made pack ships the
 * engine's internal format directly, and a shape family ships vendor `.strata`
 * packs for its own compiled engine. What the kind DOES decide is the whole
 * launch contract — which artefacts must exist, which argv the engine takes,
 * which build the gateway runs and which run controls mean anything. Each kind
 * is therefore one adapter (`adapters/*.ts`), and the rest of the module only
 * ever asks the table, never `kind === …`.
 *
 * The generic GGUF routes (`gguf-pack` packing a hub GGUF, `gguf-inplace`
 * reading one as it is) were RETIRED: the in-place route keeps every expert
 * resident in host RAM, and both now belong to the PolyStrata engine. This
 * engine serves its dedicated packs only.
 */
import type {
  EngineCatalogFamily,
  EngineFieldSpec,
  EngineRefusalCode,
  EngineRefusalPart,
  EngineRunControls,
  EngineSpawnSpec,
  ShapeEngineFlags,
} from '../../../backend/src/local/engine-runtime.js';

/** `--kv` values this engine accepts (`strata --help`, plan v0.3 P7 + PR #21). */
export type StrataKv = 'int8' | 'fp16' | 'q4_0' | 'k8v4';

/**
 * Optional per-model knobs. Every field is fillable ONLY when discovery cannot
 * see the artefact — the normal record is `undefined`, and the console shows
 * no required input at all (ADR-0045 §8). The front-end, data directory and
 * interpreter live under the gateway home (§13); engine setup (§10) can pin
 * a different path, and the pack is never a field at all (§11).
 */
export interface StrataProfile {
  /** The MTP draft runtime (`…/mtp/rt`). Auto-discovered. A directory the
   *  operator typed still wins; the drafter choice itself is `drafting`. */
  mtp?: string;
  /** Which drafter this run asks for. Absent is `auto`. `off` is the spec
   *  switch. The vendor front-end applies the choice (`drafting.py` MODES). */
  drafting?: 'mtp' | 'dflash2' | 'off';
  /** The resource mode the last tune measured fastest for this model. The run
   *  page seeds its switch from it; absent = the console's own default. */
  resourceMode?: 'work' | 'performance';
  /** The vision projector. Auto-discovered under `<data>/models/mmproj-*.gguf`;
   *  `'off'` (the run console's vision switch) launches text-only. */
  mmproj?: string;
  /** Context ceiling written into the generated config. */
  maxContext?: number;
  /** KV storage type written into the generated config (engine default int8). */
  kv?: StrataKv;
  /**
   * Requests decoded together (the config's `parallel` → the engine's
   * `--batch N`), 2-8. Absent = one at a time, the vendor default and the
   * right one for a card whose experts mostly stream from RAM.
   */
  parallel?: number;
}

export type StrataProfileResult =
  | { ok: true; profile: StrataProfile }
  | { ok: false; code: string; error: string };

/**
 * How a model's family reaches this engine, as the engine's catalog declares it
 * (`EngineCatalogLayout.kind`). The launch argv and the install path are chosen
 * from this — the gateway never names a family. A family in any other kind is
 * refused: this engine serves its dedicated packs only.
 */
export type StrataLayoutKind = 'ready-pack' | 'shape-pack';

export interface StrataLayout {
  /** The kind this layout resolved through (the adapter that built it). */
  kind: StrataLayoutKind;
  /** The tree holding `serve/` and `.venv/`. */
  workspace: string;
  /** `serve/server.py` — the front-end the gateway spawns. */
  entry: string;
  /** The interpreter that runs the front-end. */
  python: string;
  /** The directory holding `packs/`, `models/`, `mtp/`. */
  dataRoot: string;
  /** The built pack for this model. */
  pack: string;
  /**
   * A ready-made pack's role files (NVFP4): the dense GGUF is both `--native`
   * and `--native-dense-gguf`, and the PLE / embedding GGUFs are separate
   * files. Present only when the family's layout IS the engine's own format.
   */
  ready?: { dense: string; ple: string; embd?: string };
  /**
   * A shape-pack family's role files (`.strata` / shape GGUF + PLE). The
   * binary is a shape component (`strata-q4-lite`, …), not the general engine.
   */
  shapeRoles?: { pack: string; ple?: string; dense?: string; embd?: string };
  /** The shape engine's own flag spellings (per family, from its vendor module). */
  shapeFlags?: ShapeEngineFlags;
  /**
   * The tokenizer directory the front-end reads (`vocab.json` + the chat
   * template). A pack that ships one carries it at `<pack>/tokenizer`; a shape
   * family's files carry none, so the gateway builds it at
   * `<packs>/<model folder>/tokenizer` (ADR-0045 §9).
   */
  tokenizer?: string;
  /** The MTP draft runtime: the general engine's `mtp/rt` folder, or (a shape
   *  family) its own `.strata` sidecar file. */
  mtp?: string;
  /** The speculative depth that goes with a shape family's sidecar (`--spec N`). */
  mtpSpec?: number;
  /** `expert-profile.bin` — what makes `--expert-cache auto` profile-driven. */
  expertProfile?: string;
  /** The vision projector. */
  mmproj?: string;
  /** The engine build this launch runs. */
  engineExe?: string;
  /** The encoder binary beside `engineExe`, when that build ships one (the
   *  general `strata` program; a geometry-named shape engine has no encoder). */
  visionExe?: string;
  /**
   * The projector is read by the ENGINE ITSELF, passed as `--vision <mmproj>`
   * in its argv — true for a geometry-named shape binary (`strata-hy4` /
   * `-inkling` / `-ling32`, and q4-lite on NVIDIA/AMD). Such a build ships no
   * `strata-vision` companion. A component that instead ships the general
   * `strata` program (q4-lite on macOS) uses `visionExe` + the config block.
   */
  visionInEngine?: boolean;
  /** CUDA runtime dirs the venv provides; the engine's DLL loader needs them. */
  libDirs: string[];
  /** The name the HTTP surface answers as. */
  modelName: string;
}

export type StrataLayoutResult =
  | { ok: true; layout: StrataLayout }
  | {
      ok: false;
      missing: string[];
      reason: string;
      buildable?: boolean;
      /** Set only when the fix is an installation part the engines page lists —
       *  the console translates the code and links to `part.asset`. `reason`
       *  stays the English sentence every other reader uses. */
      code?: EngineRefusalCode;
      part?: EngineRefusalPart;
    };

/** The workspace half of the layout — everything except the pack. */
export interface StrataWorkspaceParts {
  workspace: string;
  entry: string;
  python: string;
  dataRoot: string;
}

/**
 * One launch, resolved as far as it can be without touching the weights' own
 * layout: the workspace parts, the catalog family (absent = no family — a model
 * this engine refuses) and the operator profile.
 */
export interface StrataLayoutContext extends StrataWorkspaceParts {
  family: EngineCatalogFamily | undefined;
  profile: StrataProfile;
  modelPath: string;
  binary?: string;
}

/**
 * The argv one launch's engine command line gets, as the adapter sees it: its
 * own flags plus the SHARED tail's inputs. `strataEngineArgs` owns the tail
 * (ctx / kv / reserve / extra), so two adapters never grow two copies of it.
 */
export interface StrataArgPlan {
  /** The adapter's own flags, in order. */
  args: string[];
  /** The family takes the general engine's expert-cache block
   *  (`--expert-profile … --expert-cache auto --prefill auto` plus the draft
   *  window). Only the ready-made layout does. */
  expertCache?: boolean;
  /** The family's ctx flag spelling; absent = the binary takes no ctx flag. */
  ctxFlag?: string;
  /** Whether `--kv <word>` is written at all (a shape engine may not take it). */
  kv: boolean;
}

/**
 * The drafter half of one layout. `buildable` answers whether the gateway can
 * produce the layer with the workspace's tools; `steps` is that build. A shape
 * family drafts from a pinned sidecar file (nothing to build), so it answers
 * false/none; only the ready-made layout builds the general engine's `mtp/rt`.
 */
export interface StrataDraftPlan {
  buildable(ctx: StrataLayoutContext): boolean;
  steps(ctx: StrataLayoutContext, jobId: string): EngineSpawnSpec[];
}

/** One build step, or the failure that stops the build before it spawns. */
export type StrataBuildStep = EngineSpawnSpec | { error: string };

/**
 * One load mechanism. The table in `adapters.ts` is the ONLY place a
 * `StrataLayoutKind` is matched; everything else asks the adapter.
 */
export interface StrataLayoutAdapter {
  kind: StrataLayoutKind;
  /** Resolve every artefact this kind's launch needs, or name what is missing. */
  resolve(ctx: StrataLayoutContext): StrataLayoutResult;
  /** This kind's own engine flags. */
  args(
    layout: StrataLayout,
    family: EngineCatalogFamily | undefined,
    opts: { modelPath: string; ctx: number; kv: StrataKv },
  ): StrataArgPlan;
  /** The weights' launch input, when this kind DERIVES one (else null). The
   *  caller's `prepared` ORs "the layout resolves" with the download-side
   *  check, so a build that only wants the draft layer never repacks. */
  weightsStep(ctx: StrataLayoutContext, jobId: string, prepared: () => boolean): StrataBuildStep | null;
  /**
   * The disk half of `weightsStep`'s skip test. The build caller ORs it with
   * "the layout resolves" (a pack matched under any name counts as prepared),
   * so a build that only wants the draft layer never repacks.
   */
  prepared(ctx: StrataLayoutContext): boolean;
  /** A tokenizer the kind's files do not carry, when the kind builds one. */
  tokenizerStep(ctx: StrataLayoutContext, jobId: string): StrataBuildStep | null;
  drafts: StrataDraftPlan;
  /** The run controls that MEAN something for this kind's launch. */
  controls(family: EngineCatalogFamily | undefined): EngineRunControls;
  /** The profile fields this kind's launch reads (the run form's schema). */
  fields(family: EngineCatalogFamily | undefined): EngineFieldSpec[];
  /** Config keys the kind's launch cannot be written without. */
  configExtras(family: EngineCatalogFamily | undefined, drafting: 'auto' | 'mtp' | 'dflash2' | 'off'): Record<string, unknown>;
}
