/**
 * The local-engine RUNTIME contract — the one interface an inference engine
 * implements to become launchable by the gateway.
 *
 * ADR-0045 generalises ADR-0044's Strata finding: installing an engine and
 * RUNNING it are different facts, and the second one is per-engine behaviour
 * the gateway must not know about by name. Before this module every such
 * behaviour was a branch on `engine === 'strata'` spread across gguf.ts,
 * runner.ts, routes/local-models.ts and the console — adding a third engine
 * meant touching all of them. Now each engine ships a `EngineRuntime` and the
 * gateway only asks the questions below:
 *
 *   serves()      can you load THIS file?              (gating + badges)
 *   placement     who owns ctx/ngl, the planner or you?
 *   legs()        what exactly do we spawn?
 *   profile       what must the operator supply, and how is it validated?
 *
 * Nothing here imports the runner, the routes or the model store — the
 * contract is data in, data out, so a runtime is unit-testable on its own and
 * a new engine (vLLM, SGLang, MLX, …) lands as ONE module plus one catalog
 * entry, with zero edits to the runner, the routes or the console.
 */
import type { GgufMeta } from './gguf.js';

/** What a runtime is asked about a file before anything is spawned. */
export interface EngineServeInput {
  /** Registry path of the weights (shard 1 for a split file). */
  modelPath: string;
  /** Parsed GGUF header, or null when the file is not a readable GGUF. */
  meta: GgufMeta | null;
  /** The operator's stored profile for THIS engine, when there is one. */
  profile: unknown;
}

/**
 * One engine's answer about one file. `serves` is the launch gate; `reason` is
 * operator-facing text (it is shown verbatim) and must name WHICH piece is
 * missing — "cannot serve this model" once sent operators hunting for a broken
 * file when the real answer was "you never built a pack".
 */
export interface EngineServeVerdict {
  serves: boolean;
  /** The file IS in this engine's family (badge material), independent of setup. */
  family?: boolean;
  /** Family matched, but an operator-supplied launch input is missing/partial. */
  needsSetup?: boolean;
  /** The missing launch input is one the ENGINE can build itself (Strata: the
   *  pack, via the workspace's own tooling) — the console offers a build
   *  action instead of a form. Only meaningful when `serves` is false. */
  buildable?: boolean;
  /** The model ALREADY serves, but the engine can derive an artefact that makes
   *  it better (Strata: the MTP draft layer, roughly 2× decode). The console
   *  offers the build and a catalog install starts it, exactly as it does for a
   *  missing pack — so "works, but unfinished" is a state the operator can see
   *  and finish instead of a silent difference in speed. */
  preparable?: boolean;
  /** Operator-facing refusal; required when `serves` is false. */
  reason?: string;
}

/** One spawnable process of a run. The engine leg is first, aux legs follow. */
export interface EngineLeg {
  /** `children` map key: the run id for the engine, `<runId>#<name>` for aux. */
  key: string;
  cmd: string;
  args: string[];
  /** Working directory — the binary's own, so its DLLs/runtimes resolve. */
  cwd: string;
  /** True for a sidecar process whose failure is reported, never fatal. */
  aux: boolean;
  /** Short name for logs and status rows (`vision`); defaults to the key tail. */
  name?: string;
  /** The port this leg listens on, when it has one (shown, and stop-relevant). */
  port?: number;
  /** Extra environment for this leg only (a build tool that reads a mirror or
   *  a token from the environment). Merged over the inherited environment. */
  env?: Record<string, string>;
  /** This leg DIALS the internet (a model-host fetch from a spawned tool), so
   *  the model market's egress env is merged into its environment — a build
   *  that fetched its weights through the proxy must fetch its draft layer the
   *  same way. Absent = local-only tooling, no proxy env is added. */
  network?: boolean;
  /** A build step that is already satisfied needs no process. Evaluated right
   *  before the spawn, so a restart mid-chain resumes where it stopped and a
   *  re-run never repacks finished work (the vendor's own rule: "nothing that
   *  is already prepared is done again"). */
  skipIf?: () => boolean;
}

/**
 * The run-option slice a runtime may read. Structural on purpose: the runner
 * passes its own `LocalRunOptions`, and the runtime never needs the rest
 * (`autoRestart` is the supervisor's, not the engine's).
 */
export interface EngineRunOptions {
  flashAttn: boolean;
  kvCacheQ8: boolean;
  reasoning: boolean;
  threads: number;
  /** The console's resource switch ("leave room" vs "full performance") —
   *  an engine that maps it (Strata: pool workers / VRAM reserve / RAM
   *  keep-free) reads it; the rest simply do not. */
  headroom: boolean;
  /** Raw argv from the launch-parameter drawer, applied verbatim to the engine leg. */
  extraArgs: string[];
}

/** Facts one launch hands to a runtime — already resolved, never re-derived. */
export interface EngineRunFacts {
  /** Run id: the engine leg's key, and the prefix of every aux key. */
  runId: string;
  /** Registry weights path. */
  modelPath: string;
  /** Stored profile for this engine (engine-owned shape). */
  profile: unknown;
  /**
   * The operator-chosen model name (ADR-0044 §7), when one is set. An engine
   * that can name its served model (llama.cpp's `--alias`, Strata's
   * `model_name`) honors it, so the name the server answers as IS the tail of
   * the gateway id — a client and the console never disagree. Absent = the
   * engine's own default naming.
   */
  servedName?: string;
  port: number;
  host: string;
  /** Resolved context. */
  ctx: number;
  /** Resolved GPU layer count; -1 when placement is not the gateway's. */
  ngl: number;
  options: EngineRunOptions;
  backend: string;
  target: string;
  binary: string;
  /** Detected total VRAM (MiB) — the machine fact an engine-owned resource
   *  rule (Strata's reserve floor) reads. Absent = no reading. */
  vramMb?: number;
  /** Drafters currently paired with this model (ADR-0045). llama.cpp reads
   *  it when the profile's draft choice is auto (absent). Absent = no pairing
   *  yet, so auto drafts nothing. */
  draftMatch?: { choices: Record<string, string[]>; files: Record<string, string> };
}

/** Port allocation for auxiliary legs (never a fixed port — ADR-0043 §5). */
export interface EngineLegServices {
  allocatePort(): Promise<number>;
}

/** A build the runtime declines. `code` is `nothing-to-do` when every step the
 *  runtime would run is already satisfied (the caller then reports no work),
 *  and anything else is a failure the operator must see. */
export interface EngineBuildRefusal {
  error: string;
  code?: 'nothing-to-do' | string;
}

/**
 * Facts one build job hands to a runtime (ADR-0045 §9) — already resolved,
 * never re-derived. A build produces the launch input the engine DERIVES:
 * Strata packs the GGUF with the workspace's own tooling, so the operator
 * never runs `iq_pack.py` by hand.
 */
export interface EngineBuildInput {
  /** Job id: the build leg's key and the log ring's. */
  jobId: string;
  /** Registry weights path (shard 1 for a split file). */
  modelPath: string;
  /** Stored profile for this engine (engine-owned shape). */
  profile: unknown;
  /** The installed engine binary, when one is installed (discovery fallback). */
  binary?: string;
}

/**
 * How a family's weights become a launch — the engine's own declaration, one
 * variant per mechanism the engine actually implements. This is NOT "can we
 * install it": a variant says what the install and the launch DO, so the gateway
 * has one path per kind instead of a family allowlist. The three shapes were all
 * read off the vendor's `setup.py`, which is why they are modelled as data.
 */
export type EngineCatalogLayout =
  /**
   * GGUF shards the engine's packer turns into an internal pack (`iq_pack.py`):
   * the Flash-Next families. Install = download the pinned shards, then pack;
   * launch = `--pack <p> --native <shard1> --ple-gguf <shard1>`.
   */
  | {
    kind: 'gguf-pack';
    /** argv the packer needs for these files (`--compat-bf16`). */
    packArgs?: string[];
    /** A per-family expert profile under the workspace's `data/`. */
    packProfile?: string;
  }
  /**
   * A GGUF the engine reads AS IT IS (its own engine path, no pack): only the
   * tokenizer is prepared. Install = download the GGUF, then run the bundle's
   * `strata_tokenizer.py`; launch = `--native <gguf> --mtp <n>` with the
   * architecture named on the config, and NO `--pack`.
   */
  | {
    kind: 'gguf-inplace';
    /** GGUF architecture the engine switches its path on (`qwen35moe`). */
    arch?: string;
    /** Drafts per step the vendor's own setup writes (`--mtp`). */
    mtp?: number;
  }
  /**
   * The weights ARE the engine's internal format already (NVFP4): nothing is
   * packed here, each file is fetched into the role it plays, and the launch
   * names the pack dir plus the dense / PLE / embedding GGUFs separately.
   */
  | {
    kind: 'ready-pack';
    /** Roles present in this family (`pack`, `dense`, `ple`, `embd`). */
    roles: string[];
  };

export interface EngineCatalogFile {
  /** Repo-relative path (a repo may keep its sizes in per-model folders). */
  path: string;
  size: number;
  sha256: string;
  /** What this file IS to the engine (`pack` / `dense` / `ple` / `embd`).
   *  A ready-pack family is launched from these roles, so dropping them would
   *  leave the launch guessing which GGUF is the dense half. */
  role?: string;
}

/**
 * The machine facts an engine's catalog projection may read. A catalog that
 * answers "how much of the card does this size take, and does it spill to the
 * SSD" needs the machine — and the ENGINE computes that, never the console
 * (its fit rules are the vendor's, `gpu_fit.py`).
 */
export interface EngineCatalogMachine {
  /** Physical system RAM, GB. */
  ramGb?: number;
  /** Total discrete VRAM of the card the engine would use, GB. */
  vramGb?: number;
}

/**
 * One model an engine's own catalog offers (ADR-0045 §5: the catalog is the
 * ENGINE's declared data — the console renders it and names no engine).
 */
export interface EngineCatalogModel {
  /** The engine's id for the size (`UD-Q4_K_XL`, `IQ3_S`). */
  id: string;
  about: string;
  /** Hub repository the weights are fetched from. */
  repo: string;
  /** Pinned commit; absent = the repository's default branch. */
  revision?: string;
  /** Shard 1 first; the first entry is the registry anchor. */
  files: EngineCatalogFile[];
  /**
   * The file the registry row anchors at, resolved ONCE here so the install
   * route and the console cannot disagree: a ready-made pack has no GGUF of its
   * own, so its DENSE half is the anchor; every other layout anchors shard 1.
   */
  anchor?: string;
  /** The vision projector the engine pairs with this model, when it has one. */
  mmproj?: EngineCatalogFile;
  /** Total download of `files` + `mmproj`, bytes. */
  downloadBytes: number;
  /** System RAM the ENGINE plans for, GB (its own number, not a gateway guess). */
  ramGb?: number;
  /** VRAM this size would occupy on THIS machine, GB — the engine's own
   *  placement (`gpu_fit.fit`). Absent = the machine was not named. */
  vramGb?: number;
  /** The engine's fit verdict for this machine. */
  fit?: 'fits' | 'tight' | 'spills' | 'unknown';
  /** The first engine version that reads it. */
  minEngine?: string;
  /**
   * Machine capabilities this size needs, in the same vocabulary the engine
   * targets use (`nvidia`). Declared by the catalog and resolved by the
   * gateway against detected machine facts — a 129 GB download refused at
   * engine start instead of at the click is the failure this prevents.
   */
  requires?: string[];
}

/** One family (a model line) of an engine catalog. */
export interface EngineCatalogFamily {
  id: string;
  title: string;
  by: string;
  about: string;
  license?: string;
  /** HOW this family's weights become a launch (pack the GGUFs / read them in
   *  place / they are the engine's format already). Every install and launch
   *  path is chosen from this — there is no family allowlist. */
  layout: EngineCatalogLayout;
  models: EngineCatalogModel[];
}

/** An engine's model catalog, read from its own installed bundle. */
export interface EngineCatalog {
  /** The bundle version the catalog came from. */
  version?: string;
  families: EngineCatalogFamily[];
}

/** What a launch will declare, for the console's plan panel. */
export interface EngineDeclaration {
  /** Flags the launch passes, as the operator would read them. */
  argv: string[];
  /** Capability rows the profile switches on or off (MTP / PLE / vision …). */
  features: Array<{ label: string; on: boolean }>;
  /** Rough decode speed (tokens/s) from the ENGINE'S OWN load model (Strata:
   *  dense half resident, experts streamed) — the console shows it exactly as
   *  it shows the gateway planner's estimate. Absent = no estimate. */
  estTokPerSec?: number;
  /** Bytes the engine maps EAGERLY at load (Strata: the pack's dense half +
   *  index, not the whole GGUF). A fact, not a display number: the console
   *  turns it into the first-load readout with its own rate, so the estimate
   *  base is never a duplicated heuristic. */
  firstLoadBytes?: number;
}

/** One choice of a `select` field. */
export interface EngineFieldOption {
  /** The stored value (`int8`) — never translated: it is a flag value. */
  value: string;
  /** Literal label; flag values are not prose, so they carry no i18n key. */
  label: string;
  /** i18n key of the label — for prose choices like "off"; wins over `label`. */
  labelKey?: string;
  /** This choice needs the profile's `draftModel` path (llama.cpp `draft-*`). */
  needsModel?: boolean;
}

/**
 * One operator-supplied profile input the console renders.
 *
 * The kinds are the WIRE SHAPES a profile can hold, not llama.cpp's needs: a
 * new engine whose profile has an enum, a toggle or an argv list expresses it
 * here and the console renders it without an edit (ADR-0045). `list` splits on
 * whitespace and stores `string[]` — the same convention as the run drawer's
 * extra-arguments field, so one engine's argv and the shared argv never
 * disagree.
 */
export interface EngineFieldSpec {
  /** Dotted path into the profile (`vision.exe`), used as the form key. */
  key: string;
  /** i18n key of the label. */
  label: string;
  /** i18n key of the hint line. */
  hint?: string;
  kind: 'text' | 'number' | 'select' | 'boolean' | 'list';
  /** Choices (kind `select`). */
  options?: EngineFieldOption[];
  /** A select that also accepts a typed value (a path override): the console
   *  appends a "custom…" entry that swaps the dropdown for the text input, so
   *  the common case is a pick and the rare override stays possible. */
  customizable?: boolean;
  /** Ghost text that is a literal (a number, a path example). Not translated. */
  placeholder?: string;
  /** i18n key of the ghost text. Wins over `placeholder` — the empty select
   *  option and the input's placeholder are product copy, not a flag value. */
  placeholderKey?: string;
  /** A path typed in mono — engines take filesystem paths here. */
  mono?: boolean;
  /** The value is a filesystem location the console can offer a picker for
   *  (the server-side FilePickerModal); the stored shape stays a text path. */
  picker?: 'directory' | 'file';
  /** The resolved value FOLLOWS another setting (Strata: python ← the
   *  runtime directory's interpreter). The console shows it as a ghost
   *  placeholder and never pins it unedited — pinning a derived value only
   *  makes it stale when the field it follows moves. */
  derived?: boolean;
  /** The RUN PAGE renders this field (the draft picker with its paired model,
   *  the vision-projector path), so the profile drawer must not render a second
   *  copy of it: two controls for one stored value save on different clicks, and
   *  the copy that looks authoritative is whichever was painted last. Declared
   *  here so the console filters on data, never on a field key or label. */
  runPageOwned?: boolean;
  /** Blocks saving while empty. */
  required?: boolean;
  /** Number bounds (kind `number`). */
  min?: number;
  max?: number;
  step?: number;
}

/** A titled block of inputs in the run page's launch-parameter drawer. */
export interface EngineProfileGroup {
  id: string;
  /** i18n key of the section title. */
  label: string;
  fields: EngineFieldSpec[];
}

/**
 * What a profile summary may read about the run it belongs to. An engine that
 * DERIVES its launch inputs (Strata writes the config from the gateway's own
 * runtime directory) needs the model path to answer at all —
 * an empty profile is a valid answer there, so `profile` alone is not enough
 * (ADR-0045 §8).
 */
export interface EngineProfileWhere {
  /** Registry path of the weights (shard 1 for a split file). */
  modelPath: string;
  /** The installed engine binary, when the launch already picked one. */
  binary?: string;
  /** Parsed GGUF header + total weights size — the inputs an engine-owned
   *  estimate (speed, eager load) is computed from. Absent only where the
   *  caller genuinely has neither. */
  meta?: GgufMeta | null;
  sizeBytes?: number;
  /** The console's resource switch — an engine whose declared summary shows
   *  the resource split (Strata) reads it; absent = not known. */
  headroom?: boolean;
  /** Detected total VRAM (MiB), same call. */
  vramMb?: number;
}

/**
 * The operator-supplied half of a run: a schema the console renders, a
 * validator the routes call, a path list the runner preflights, and a summary
 * the plan panel shows. Every part is engine-owned.
 *
 * `groups` may be EMPTY. That is not a broken form: it says the engine needs
 * nothing from the operator (its launch inputs are derived), and the console
 * must render no profile block at all rather than an empty one.
 */
export interface EngineProfileSpec {
  /** i18n key of the drawer's intro paragraph. */
  intro: string;
  groups: EngineProfileGroup[];
  /** Validate + normalise one raw blob. Unknown keys are dropped, not folded. */
  normalize(raw: unknown): { ok: true; profile: unknown } | { ok: false; code: string; error: string };
  /** Every path the profile names; the runner preflights existence for all of
   *  them at once (one failed launch per typo is not a UX). */
  paths(profile: unknown, modelPath: string): string[];
  /** The declared summary for a launch (engine-owned placement only). */
  describe(profile: unknown, ctx: number, kvCacheQ8: boolean, where?: EngineProfileWhere): EngineDeclaration;
  /** The `model` name the server answers as, when the profile owns it. */
  servedName?(profile: unknown, where?: EngineProfileWhere): string | undefined;
}

/**
 * Placement authority. `gateway` = plan.ts computes the layer split and the
 * engine merely receives it; `engine` = the engine's own cache policy decides,
 * so the console prints a DECLARED summary instead of previewing a decision it
 * does not make (ADR-0044 §5).
 */
export type EnginePlacementMode = 'gateway' | 'engine';

/** Which of the shared run controls this engine's binary actually takes. */
export interface EngineRunControls {
  ngl: boolean;
  threads: boolean;
  flashAttn: boolean;
  kv: boolean;
  reasoning: boolean;
  /** Speculative-decoding draft control. The engine's profile select labeled
   *  `localModels.runSpec` lists the choices; the console renders that list. */
  spec: boolean;
  /** Vision-leg control (auto/off) — same ownership rule as `spec`. */
  vision: boolean;
  /** The console's resource switch reaches this engine's launch input as real
   *  numbers (`resources.ts`). An engine-owned placement normally hides the
   *  switch (it budgets itself); an engine that maps the switch to its own
   *  flags says so here so the switch stays visible. */
  resources?: boolean;
}

/**
 * Engine-level setup: facts of the INSTALLATION (one per machine), declared
 * like the profile but stored per ENGINE, not per model (ADR-0045 §10). Strata
 * declares workspace / dataRoot / python — optional pins over the directories
 * the gateway owns under its home. An empty value uses those directories.
 * Stored under `engineSetup[engineId]` in local-settings.json.
 */
export interface EngineSetupSpec {
  /** i18n key of the section intro line. */
  intro: string;
  fields: EngineFieldSpec[];
  /** Validate + normalise one raw blob into string values; unknown keys dropped. */
  normalize(raw: unknown): { ok: true; setup: Record<string, string> } | { ok: false; error: string };
  /**
   * The paths the console shows when nothing is pinned (ADR-0045 §13). Stored
   * settings are NOT consulted here (the console already shows them, and a
   * stale override must not echo back as the default).
   */
  resolve?(ctx: { binary?: string }): Record<string, string>;
}

/** The whole runtime an engine ships. */
export interface EngineRuntime {
  placement: EnginePlacementMode;
  accepts: EngineRunControls;
  /** Can this runtime load the file? Asked for every registered engine. */
  serves(input: EngineServeInput): EngineServeVerdict;
  /** Context for an engine-owned placement, and for the plan preview. */
  resolveCtx?(input: { requested: number; profile: unknown; meta: GgufMeta | null }): number;
  /** argv legs for one launch: engine first, auxiliary legs after. */
  legs(facts: EngineRunFacts, services: EngineLegServices): Promise<EngineLeg[] | { error: string }>;
  /** Build the launch input this engine derives (Strata: the pack), as legs
   *  for the build supervisor. Absent = the engine has nothing to build, and
   *  its verdicts never carry `buildable`. A refusal may carry `code`, so the
   *  caller can tell "nothing left to do" (`nothing-to-do`) from a real failure
   *  (`build-refused`) instead of promising a preparation that will not happen. */
  build?(input: EngineBuildInput): Promise<EngineLeg[] | EngineBuildRefusal>;
  profile?: EngineProfileSpec;
  /** Installation-level settings (ADR-0045 §10); absent = nothing to set up. */
  setup?: EngineSetupSpec;
  /**
   * The models this engine officially offers, read from its own installed
   * bundle (Strata: `setup.py`'s family tables). Absent = the engine ships no
   * catalog and the console shows no catalog tab. Blocking: it runs the
   * bundle's interpreter once, cached by the bundle's mtime and the machine.
   * `machine` lets the engine project its own placement for this host (VRAM use
   * and the fits/tight/spills verdict); omit it and those fields are absent.
   */
  catalog?(machine?: EngineCatalogMachine): EngineCatalog | null;
  /**
   * This engine runs on an optional drafter artefact the gateway can fetch for
   * it (Strata: the DFlash2 pack). `true` makes the console offer the drafter
   * row on the engine card, fed by the engine-agnostic
   * `/local-models/settings/drafter` routes — so the console renders a declared
   * capability instead of matching an engine id.
   */
  drafter?: boolean;
}
