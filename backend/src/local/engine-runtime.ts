/**
 * The local-engine RUNTIME contract — the one interface an inference engine
 * implements to become launchable by the gateway.
 *
 * ADR-0045 generalises the finding that motivated it: installing an engine and
 * RUNNING it are different facts, and the second one is per-engine behaviour
 * the gateway must not know about by name. Before this module every such
 * behaviour was an engine-name branch spread across gguf.ts,
 * runner.ts, routes/local-models.ts and the console — adding an engine
 * meant touching all of them. Now each engine ships a `EngineRuntime` and the
 * gateway only asks the questions below:
 *
 *   serves()      can you load THIS file?              (gating + badges)
 *   placement     who owns ctx/ngl, the planner or you?
 *   spawnPlan() what exactly do we spawn?
 *   profile       what must the operator supply, and how is it validated?
 *
 * Nothing here imports the runner, the routes or the model store — the
 * contract is data in, data out, so a runtime is unit-testable on its own and
 * a new engine (vLLM, SGLang, MLX, …) lands as ONE module plus one catalog
 * entry, with zero edits to the runner, the routes or the console.
 */
import type { GgufMeta } from './gguf.js';
import type { EngineDetectSummary } from './engines.js';
import type { InstallEvent } from './install.js';
import type { CanonicalRequest } from '../ir/types.js';

// Type vocabulary the contract's own shapes name; re-exported so an engine
// module in package form (no backend import of gguf/install) types them.
export type { InstallEvent, GgufMeta, EngineDetectSummary };


/** One engine drafter-fetch job's live state (ADR-0045 §13). Structural on
 *  purpose: the console renders it verbatim and the engine owns the process. */
export interface EngineDrafterJob {
  status: 'fetching' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  /** Child pid, so a poll can notice the process died without an exit event. */
  pid?: number;
  step?: string;
  done?: number;
  total?: number;
  error?: string;
  /** `cancelled` when the operator stopped it. The partial file stays. */
  errorCode?: string;
}

export interface EngineDrafterStatus {
  /** The engine's fetch prerequisites are on disk, so a start can succeed. */
  available: boolean;
  /** A packed drafter is already under the engine's data directory. */
  present: boolean;
  /** Where the pack lands, for the console's path display. */
  dir: string;
  job: EngineDrafterJob | null;
}


/**
 * The LOCAL-ENGINE host SDK (ADR-0049 §4): the core capabilities a package
 * engine reads, injected — never imported. Facts cross as data (paths,
 * settings, GGUF headers); execution crosses as the shared pump/spawn/kill
 * the runner already owns, so a package engine cancels children with the SAME
 * identity-checked kill and never grows a second one. The plugin host builds
 * one per local-engine part and hands it to `createPlugin`.
 */
export interface EngineHostSdk {
  /** The gateway home (`OCR_HOME` aware, created on demand). */
  ocrHome(): string;
  /** The engine's default context window (core config default, ADR-0007). */
  defaultCtx(): number;
  /** Parsed GGUF header for a local file, or null when unreadable. */
  readGgufMeta(path: string): GgufMeta | null;
  /** Local-model settings: engine setup pins, the HF mirror endpoint and the
   *  console-stored pip index. */
  readLocalModelSettings(): {
    engineSetup?: Record<string, Record<string, string>>;
    hfMirror?: string;
    pipIndex?: string;
  };
  /** Hub credentials: mirror endpoint (setting / env) + optional token. */
  hfCredentials(): { token?: string; endpoint: string };
  /** The models root (setting or default) — where sibling projector scans look. */
  modelsDir(): string;
  /** Egress proxy env for a spawned helper that dials the Hub (ADR-0018). */
  proxyEnv(): Record<string, string>;
  /** Engine install records for one id (a target preference reads them). */
  installedEngines(engineId: string): Array<{ target: string }>;
  /** The engines install root (`<ocrHome>/engines`) — install state lives beside it. */
  engineInstallRoot(): string;
  /** Install one pinned archive to a destination (download + sha256 + unpack). */
  installArchive(input: {
    url: string;
    dest: string;
    sha256?: string;
    size?: number;
    signal?: AbortSignal;
    /** Discard the staged partial and download from byte zero. */
    restart?: boolean;
    onEvent?: (event: { phase: string; done?: number; total?: number; message?: string }) => void;
  }): Promise<{ ok: true; dir: string } | { ok: false; code: string; error: string }>;
  /** Drain one child pipe into whole lines (one spelling for every spawner). */
  pipeChildLines(pipe: LocalRunChildLike['stdout'], onLine: (line: string) => void): void;
  /** Spawn one helper child (a drafting fetch, a build step). */
  spawnChild(cmd: string, args: string[], opts: Record<string, unknown>): LocalRunChildLike;
  /** Kill a child WE spawned (identity-checked on the caller's side). */
  killChild(child: { pid?: number; exitCode?: number | null }): void;
}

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
  /** The missing launch input is one the ENGINE can build itself (a pack, via
   *  the workspace's own tooling) — the console offers a build action instead
   *  of a form. Only meaningful when `serves` is false. */
  buildable?: boolean;
  /** The model ALREADY serves, but the engine can derive an artefact that makes
   *  it better (a draft layer, roughly 2× decode). The console
   *  offers the build and a catalog install starts it, exactly as it does for a
   *  missing pack — so "works, but unfinished" is a state the operator can see
   *  and finish instead of a silent difference in speed. */
  preparable?: boolean;
  /**
   * Capability tags the ENGINE declares for THIS model when it serves it, in an
   * open vocabulary the console renders as chips (`vision` today). A tag is a
   * claim about the model, not about the engine in general: `vision` means a
   * projector the engine can pair with these weights is part of the resolved
   * launch input (a catalog `vision` role file, a pinned `mmproj`, a discovered
   * `mmproj-*.gguf`) — never "this engine's build has an encoder". The console
   * skips a tag it has no copy for, so a newer engine may declare more without
   * an edit here.
   */
  capabilities?: string[];
  /** A refusal the operator CLEARS by installing a declared part. The console
   *  translates a code it knows and falls back to the generic `part` sentence
   *  for one it does not; `reason` stays the English prose every other reader
   *  uses (logs, tests, a console older than the code). */
  code?: EngineRefusalCode;
  /** The installation part `code` clears — the ONE field that makes the refusal
   *  actionable. The console links to `part.asset` on the engines page, so a
   *  refusal from an engine the console has never heard of still carries its
   *  fix; a refusal without a part is prose only. */
  part?: EngineRefusalPart;
  /** Operator-facing refusal; required when `serves` is false. */
  reason?: string;
  /** The refusal IS the per-engine console switch (ADR-0045 §10): the engine
   *  never gave its own answer — the gate refused before asking. A cached
   *  verdict carrying this flag is a DISPLAY fact about a switch state that
   *  may have moved since the scan (a flip never rescans), so the lazy scan
   *  re-derives any row whose stored verdicts disagree with the CURRENT
   *  switch state instead of trusting a frozen refusal. */
  switchRefused?: boolean;
}

/**
 * A refusal code. The gateway mints two (`front-end-required`,
 * `shape-engine-required`) that the console translates into its own copy; the
 * type stays OPEN on purpose — a second engine (or a new core gate) names its
 * own refusal without editing this contract or the console, and an unknown code
 * renders the generic `part` sentence with the same install jump.
 */
export type EngineRefusalCode = string;

/**
 * The installation part one refusal names. `asset` is an `EngineAsset.id` from
 * the install route; `name` is the literal identifier shown when the console
 * has no better word for the part (a component id, a front-end path) — never
 * a translated string.
 */
export interface EngineRefusalPart {
  asset: string;
  name: string;
  /** This part's row title, straight from the engine's `assets()` declaration:
   *  an i18n KEY or a locale MAP (ADR-0049). The console prefers this title
   *  when it renders a refusal, so TWO engines declaring a `front-end` part
   *  never share one hardcoded noun. Absent = the console falls back to `name`. */
  label?: EngineText;
}

/**
 * A file the launch DERIVES at spawn time — a generated run config IS the
 * engine command line (ADR-0045 §2, §8). A preview reports the path AND the
 * content it would write, so the console can expand a plan whose argv is only
 * `--config <file>`; a real launch writes it and reports the path alone.
 */
export interface EngineDerivedInput {
  path: string;
  /** The exact bytes the launch writes (JSON as it lands on disk). */
  content: string;
}

/** One spawnable process of a run. The engine's own process is first, its
 *  auxiliary sidecars follow. */
export interface EngineSpawnSpec {
  /** Effective request defaults installed in this process, for console display. */
  requestDefaults?: { temperature?: number };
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
  /** The port this process listens on, when it has one (shown, and stop-relevant). */
  port?: number;
  /** Extra environment for this process only (a build tool that reads a mirror or
   *  a token from the environment). Merged over the inherited environment. */
  env?: Record<string, string>;
  /** This process DIALS the internet (a model-host fetch from a spawned tool), so
   *  the model market's egress env is merged into its environment — a build
   *  that fetched its weights through the proxy must fetch its draft layer the
   *  same way. Absent = local-only tooling, no proxy env is added. */
  network?: boolean;
  /** A build step that is already satisfied needs no process. Evaluated right
   *  before the spawn, so a restart mid-chain resumes where it stopped and a
   *  re-run never repacks finished work (the vendor's own rule: "nothing that
   *  is already prepared is done again"). */
  skipIf?: () => boolean;
  /** Inputs this process is handed as a FILE the launch writes (a preview
   *  answers the content instead of touching the disk). Absent for an argv that
   *  is complete on its own. */
  derived?: EngineDerivedInput[];
}

/**
 * The run-option slice a runtime may read. Structural on purpose: the runner
 * passes its own `LocalRunOptions`, and the runtime never needs the rest
 * (`autoRestart` is the supervisor's, not the engine's). Engine-private launch
 * knobs (flash attention, CPU threads, reasoning parsing) live in the engine's
 * own profile, so an engine is never handed a control it does not map.
 */
export interface EngineRunOptions {
  /** KV cache quantised to q8_0. The planner reads this same field for its
   *  KV budget; an engine whose own config owns the KV type ignores it. */
  kvCacheQ8: boolean;
  /** The console's resource switch ("leave room" vs "full performance") —
   *  an engine that maps it (pool workers / VRAM reserve / RAM keep-free)
   *  reads it; the rest simply do not. */
  headroom: boolean;
  /** Raw argv from the launch-parameter drawer, applied verbatim to the engine process. */
  extraArgs: string[];
}

export type EngineStorageMedia = 'ssd' | 'hdd' | 'network' | 'unknown';

/** Storage hardware classification for the drive holding the weights file. */
export interface EngineStorageInfo {
  media: EngineStorageMedia;
  /** Lowercase bus/protocol token when known (`nvme`, `sata`, `usb`, `sas`, `scsi`, `apple`, `network`). */
  bus?: string;
  /** Drive letter or mount anchor (`D:`, `/mnt/data`, `\\\\server\\share`). */
  mount?: string;
  /** Disk model or friendly name when known (e.g. `ST4000DM004-2U9104`). */
  device?: string;
}

/** Facts one launch hands to a runtime — already resolved, never re-derived. */
export interface EngineRunFacts {
  /** Run id: the engine process's key, and the prefix of every aux key. */
  runId: string;
  /** Registry weights path. */
  modelPath: string;
  /** Stored profile for this engine (engine-owned shape). */
  profile: unknown;
  /**
   * The model's registered name (ADR-0044 §7) — always present. An engine that
   * can name its served model (llama.cpp's `--alias`, a `model_name` flag)
   * honors it, so the name the server answers as IS the tail of the gateway id
   * and the console's row title: a client and the console never disagree.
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
   *  rule (a reserve floor) reads. Absent = no reading. */
  vramMb?: number;
  /** Total system RAM in bytes — the machine fact resource-aware launches read. */
  ramBytes?: number;
  /** Currently free system RAM in bytes — paired with total RAM for resident checks. */
  ramAvailableBytes?: number;
  /** Storage hardware holding the model file (`ssd`, `hdd`, `network`, `unknown`). */
  storage?: EngineStorageInfo;
  /** The gateway's models root (ADR-0044) — where downloads and imports land.
   *  An engine that scans its OWN store needs the gateway's tree pointed at
   *  it, or its inventory is empty and every launch serves no model. Absent =
   *  the engine scans nothing extra. */
  modelsRoot?: string;
  /** Drafters currently paired with this model (ADR-0045). llama.cpp reads
   *  it when the profile's draft choice is auto (absent). Absent = no pairing
   *  yet, so auto drafts nothing. */
  draftMatch?: { choices: Record<string, string[]>; files: Record<string, string> };
  /** Projector files scanned for this model, keyed by engine id. llama.cpp
   *  reads its own slice when the profile's `mmproj` is auto (absent). */
  projectorMatch?: EngineProjectorMatch;
  /** LoRA adapters installed WITH this model (absolute paths, record order).
   *  An engine that can patch its weights at load (llama.cpp's `--lora`)
   *  applies them; one that cannot ignores the field — the download dialog
   *  already labels adapters as engine-dependent. */
  loras?: string[];
  /** Control vectors installed WITH this model (absolute paths, record order).
   *  Applied with `--control-vector`, repeatable. Unlike a LoRA, llama.cpp does
   *  NOT fail a launch over one that does not fit: it skips the file and starts
   *  the server, so the compatibility check has to happen before the spawn. */
  controls?: string[];
  /** The engine being launched. A match carries every engine's candidates, so
   *  the runtime needs its own id to read the right slice. */
  engineId?: string;
  /**
   * The caller wants the spawn plan as DATA (the console's launch-command
   * panel), not a run. The runtime must not write files or reserve anything:
   * a derived input (a generated run config) is named by the path the
   * real spawn would write, never written here. Absent on a real launch.
   */
  preview?: boolean;
}

/** Port allocation for auxiliary sidecars (never a fixed port — ADR-0043 §5). */
export interface EnginePortAllocator {
  allocatePort(): Promise<number>;
}

/**
 * Facts one run hands to an engine AFTER its endpoint answers healthy and
 * BEFORE the run is reported ready: launch state only the RUNNING engine can
 * accept — an attachment keyed by an id the engine itself computes (a
 * content-hash model id), applied through its own HTTP API. Called once per
 * spawned process; adopted runs (launched by a previous gateway) never call
 * it, because their configuration was applied by the process that spawned
 * them.
 */
export interface EngineAfterReadyInput {
  runId: string;
  /** The engine this launch runs (`facts.engineId` at spawn). */
  engineId: string;
  /** Registry weights path — the same file the spawn plan was given. */
  modelPath: string;
  /** The SAME profile the spawn plan received (overrides included). */
  profile: unknown;
  host: string;
  port: number;
  /** The gateway's models root, when the launch had one. */
  modelsRoot?: string;
  /** Aborted when the gateway's deadline passes or the run stops; pass it to
   *  fetches so a timeout does not leave a dial running. */
  signal?: AbortSignal;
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
 * never re-derived. A build produces the launch input the engine DERIVES (a
 * tokenizer pack, a linked shard, a draft layer) with the workspace's own
 * tooling, so the operator never runs that tooling by hand.
 */
export interface EngineBuildInput {
  /** Job id: the build step's key and the log ring's. */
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
 * has one path per kind instead of a family allowlist. Every kind was read off
 * a vendor's own install docs, which is why they are modelled as data.
 */
export type EngineCatalogLayout =
  /**
   * A GGUF the engine reads AS IT IS (its own engine path, no pack): only the
   * tokenizer is prepared. Install = download the GGUF, then run the bundle's
   * tokenizer tool; launch = `--native <gguf> --mtp <n>` with the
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
  }
  /**
   * A vendor-native pack that needs a SHAPE engine component (one compiled
   * engine per model geometry) — not the general engine this gateway installs.
   * Browseable; download gated until that component lands.
   */
  | {
    kind: 'shape-pack';
    roles: string[];
    /** Feed/component id the launch needs, as the vendor names it. */
    component: string;
    /** The vendor's own architecture name for the run config (`hy4flash`). */
    arch?: string;
    /** The engine's own flag spellings, read from its vendor module. */
    flags?: ShapeEngineFlags;
    /** Set when the family's files carry no tokenizer of their own, so the run's
     *  tokenizer directory has to be BUILT from the Hugging Face files shipped
     *  beside the weights. Absent = the files ship a tokenizer folder. */
    tokenizer?: EngineTokenizerRecipe;
    /** Speculative depth for this family's MTP sidecar (`--spec N`), when the
     *  family publishes one as a catalog file (role `mtp`). The number is the
     *  vendor's own measured K for that build, never a gateway default. */
    mtpSpec?: number;
  }
  /**
   * A Hugging Face checkpoint (config.json + tokenizer.json + safetensors
   * shards) the engine CONVERTS with its own exporter into its runtime
   * format — the anchor is the checkpoint's `config.json`, a container file
   * no launch reads; the build job produces the launch input exactly as a
   * `gguf-inplace` family's prepare does. Pinned files land as one directory.
   */
  | {
    kind: 'checkpoint';
  };

/**
 * How a shape family's tokenizer directory is built (ADR-0045 §9): the
 * vendor's own converter, driven the way that converter is written. The
 * declaration is the family's, never a gateway heuristic — the two families
 * whose Section 0 carries no vocabulary need two different entry points.
 */
export interface EngineTokenizerRecipe {
  /** `tools/<tool>` under the workspace (the vendor's converter). */
  tool: string;
  /**
   * - `manifest`: the tool's own CLI takes
   *   the engine's model flag, `--hf-json <tokenizer.json> --out <dir>`, and
   *   the chat
   *   template comes from Section 0 (Inkling).
   * - `hf`: the module's `extract_hf(<hf dir>, <pack dir>, <pre>)` is called
   *   directly, because its CLI reads a GGUF only (Qwen4).
   */
  via: 'manifest' | 'hf';
  /** The converter's own pre-tokenizer name (`hf` only; `qwen35`). */
  pre?: string;
}

/**
 * Per-family flag vocabulary of a shape engine: the families are separate
 * compiled engines, not options of one binary, and their command lines differ
 * one family takes `--model`/`--max-ctx`, another `--model`/`--ctx`, a third
 * calls the PLE `--engram`). The extractor reads them from the vendor
 * modules; a missing field means the engine is not given that option.
 */
export interface ShapeEngineFlags {
  /** The model/pack argument (`--native` / `--model`). */
  model?: string;
  /** The PLE / engram table argument, when the family has one. */
  ple?: string;
  /** The context-window argument (`--max-context` / `--max-ctx` / `--ctx`). */
  ctx?: string;
  /** Whether this engine takes `--kv <word>` today. */
  kv?: boolean;
  /** The speculative sidecar argument (`--mtp`), when this engine takes one. */
  mtp?: string;
  /** The speculative-depth argument (`--spec`); written only beside a sidecar. */
  spec?: string;
  /** The picture-projector argument (`--vision`), when this engine reads
   *  images itself. Never a sibling encoder: a shape build has none. */
  vision?: string;
  /** The VRAM kept free for the desktop/driver argument, when this engine
   *  takes one. The spellings differ the way every other flag here does
   *  (`--vram-reserve` on q4-lite, `--vram-reserve-mib` on Flash-Next), and a
   *  family that declares none has no such flag — the engines end their start
   *  on an option they do not know, so nothing may be guessed in. */
  reserve?: string;
}

export interface EngineCatalogFile {
  /** Repo-relative path (a repo may keep its sizes in per-model folders). */
  path: string;
  size: number;
  sha256: string;
  /** What this file IS to the engine (`pack` / `dense` / `ple` / `embd`).
   *  A ready-pack family is launched from these roles, so dropping them would
   *  leave the launch guessing which GGUF is the dense half. */
  role?: string;
  /** Hub repository override for an ATTACHED projector whose file lives in
   *  another repository than the weights (ignored on `files` entries). */
  repo?: string;
  /** Pinned commit of that projector repository; absent = its default branch. */
  revision?: string;
}

/**
 * A tokenizer file a catalog pins in ANOTHER repository than the weights (the
 * base model's unpacked snapshot). It is installed beside the anchor file —
 * the weights repo does not carry it, so there is nothing to fetch from the
 * model's own repo — and every byte is verified against the digest pin the
 * same way the weights are.
 */
export interface EngineCatalogTokenizer {
  /** Hub repository that ships the tokenizer. */
  repo: string;
  /** Pinned commit of THAT repository; absent = its default branch. */
  revision?: string;
  /** Repo-relative path of the tokenizer file. */
  path: string;
  size: number;
  sha256: string;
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
  /**
   * The tokenizer this layout reads BESIDE the weights, when the weights
   * repository does not ship it (a GGUF-only repo whose base model lives in
   * an unpacked sibling repository). Fetched at the pinned digest and placed
   * next to the anchor file, because the engine's own tokenizer default is
   * the anchor's sibling `tokenizer.json`.
   */
  tokenizer?: EngineCatalogTokenizer;
  /** Total download of `files` + `mmproj` + `tokenizer`, bytes. */
  downloadBytes: number;
  /** System RAM the ENGINE plans for, GB (its own number, not a gateway guess). */
  ramGb?: number;
  /** The ENGINE's own rough decode estimate for this catalog entry, tokens/s.
   *  Absent = the engine publishes no pre-download estimate; the console shows
   *  an em dash instead of borrowing another engine's model. */
  estTokPerSec?: number;
  /** The first engine version that reads it. */
  minEngine?: string;
  /**
   * Machine capabilities this size needs, in the same vocabulary the engine
   * targets use (`nvidia`). Declared by the catalog and resolved by the
   * gateway against detected machine facts — a 129 GB download refused at
   * engine start instead of at the click is the failure this prevents.
   */
  requires?: string[];
  /**
   * Provenance: `false` = the vendor's curated catalog does not declare this
   * row; it was discovered by scanning the vendor's Hub organization. The
   * console marks it as such and no other declaration (drafter, projector,
   * quant semantics) is implied. Absent (or `true`) = vendor-curated.
   */
  vendor?: boolean;
  /**
   * Hub repository creation time (ISO 8601, from the Hub API at generation /
   * refresh time). Purely a DISPLAY key: the console sorts model cards newest
   * first. Not a release date of the weights — a repo may be updated long after
   * it was created — and absent on engines that ship no such datum.
   */
  createdAt?: string;
}

/**
 * What a catalog family is FOR, in the console's own use-case vocabulary.
 * `vision` is deliberately absent: it is not copy but a mechanical fact about
 * the artefacts (a pinned `mmproj`, a `vision` role file), so the console
 * DERIVES it per model — a family whose copy says "reads pictures" can never
 * wear a badge its download set cannot honour.
 */
export type EngineCatalogTag = 'chat' | 'code' | 'reasoning';

/** One family (a model line) of an engine catalog. */
export interface EngineCatalogFamily {
  id: string;
  title: string;
  by: string;
  about: string;
  license?: string;
  /** Use-case tags the table declares for the whole family (see
   *  `EngineCatalogTag`); absent = nothing to say beyond what `about` does. */
  tags?: EngineCatalogTag[];
  /** GGUF `general.architecture` values this family's engine build runs.
   *  Declared by the engine's own catalog (the vendor's family table). The
   *  serve gate reads the union BEFORE any launch, so a file whose arch the
   *  engine will refuse at load time is refused at the button instead —
   *  absent (Hub-discovered rows, engines without the vocabulary) = no gate
   *  from this field. */
  architectures?: string[];
  /** HOW this family's weights become a launch (pack the GGUFs / read them in
   *  place / they are the engine's format already). Every install and launch
   *  path is chosen from this — there is no family allowlist. */
  layout: EngineCatalogLayout;
  models: EngineCatalogModel[];
}

/** An engine's model catalog (a package engine ships its table inside its package; not a runtime read). */
export interface EngineCatalog {
  /** The bundle version the catalog came from. */
  version?: string;
  families: EngineCatalogFamily[];
}

/**
 * Resolve ONE catalog row for an install request.
 *
 * A size id (`NVFP4`, `Q4`, `DFLASH` …) is a short quant label and is NOT
 * unique inside a family: a runtime catalog routinely declares the same label
 * for several repositories. Matching on `family` + `id` alone used to return
 * the FIRST match, so clicking a 41.7 GiB row could install a 119.9 GiB model
 * from a different repo — the console and the transfer disagreed. `repo`
 * disambiguates; when the id is ambiguous and no repo was supplied, refuse
 * rather than silently picking the wrong weights. A single match still works
 * without a repo, so older clients and curated tables are unaffected.
 */
export type CatalogModelLookup =
  | { ok: true; model: EngineCatalogModel }
  | { ok: false; reason: 'unknown-family' | 'unknown-model' | 'ambiguous-model' | 'unknown-repo' };

export function resolveCatalogModel(
  catalog: EngineCatalog,
  familyId: string,
  modelId: string,
  repo?: string,
): CatalogModelLookup {
  const family = catalog.families.find((row) => row.id === familyId);
  if (!family) return { ok: false, reason: 'unknown-family' };
  const matches = family.models.filter((row) => row.id === modelId);
  if (matches.length === 0) return { ok: false, reason: 'unknown-model' };
  if (matches.length === 1) return { ok: true, model: matches[0] };
  const picked = repo ? matches.filter((row) => row.repo === repo) : [];
  if (picked.length === 1) return { ok: true, model: picked[0] };
  // Either no repo was sent, the named repo declares no such size, or the repo
  // itself is still ambiguous. NEVER fall back to `matches[0]` — that is
  // exactly the silent wrong-model install this guards against.
  if (!repo) return { ok: false, reason: 'ambiguous-model' };
  return { ok: false, reason: picked.length === 0 ? 'unknown-repo' : 'ambiguous-model' };
}

/** Engine-declared preflight warning or advisory shown in the run plan card. */
export interface EngineDeclarationWarning {
  code: string;
  severity: 'warning' | 'info';
  message: EngineText;
}

/** What a launch will declare, for the console's plan panel. */
export interface EngineDeclaration {
  /** Flags the launch passes, as the operator would read them. */
  argv: string[];
  /** Capability rows the profile switches on or off (MTP / PLE / vision …). */
  features: Array<{ label: string; on: boolean }>;
  /** Rough decode speed (tokens/s) from the ENGINE'S OWN load model (dense
   *  half resident, experts streamed) — the console shows it exactly as
   *  it shows the gateway planner's estimate. Absent = no estimate. */
  estTokPerSec?: number;
  /** Bytes the engine maps EAGERLY at load (a pack's dense half + index, not
   *  the whole GGUF). A fact, not a display number: the console
   *  turns it into the first-load readout with its own rate, so the estimate
   *  base is never a duplicated heuristic. */
  firstLoadBytes?: number;
  /** Bytes this launch must keep RESIDENT in system RAM, and whether the
   *  machine has room. An expert-offload engine needs its whole expert arena
   *  in RAM; when it does not fit, every expert the cache misses comes off the drive, which is a
   *  different product (minutes per long prompt, a fraction of the speed) and
   *  has to be legible BEFORE the launch, not from a log line 400 s in. */
  ramResident?: EngineRamResident;
  /** Values the launch DERIVES for profile fields, keyed by field key. Lets the
   *  console echo what a blank override will actually use (the projector
   *  `resolveMmproj` picked) instead of rendering an empty box that
   *  reads as a mandatory choice. */
  resolved?: Record<string, string>;
  /** Engine-specific advisories for this host + configuration (e.g. direct I/O on an HDD). */
  warnings?: EngineDeclarationWarning[];
}

/** Engine-declared UI text: an i18n KEY (core engines — the console's
 *  dictionary translates it) or a locale MAP (plugin engines — ADR-0049: the
 *  package carries its own copy, the console picks the active language). */
export type EngineText = string | Record<string, string>;

/** One choice of a `select` field. */
export interface EngineFieldOption {
  /** The stored value (`int8`) — never translated: it is a flag value. */
  value: string;
  /** Literal label; flag values are not prose, so they carry no i18n key. */
  label: string;
  /** i18n key (core) or locale map (plugin) of the label — for prose choices like "off"; wins over `label`. */
  labelKey?: EngineText;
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
  /** Label, as an i18n KEY or a locale MAP (ADR-0049). */
  label: EngineText;
  /** Hint line, as an i18n KEY or a locale MAP. */
  hint?: EngineText;
  kind: 'text' | 'number' | 'select' | 'boolean' | 'list';
  /** Choices (kind `select`). */
  options?: EngineFieldOption[];
  /** A select that also accepts a typed value (a path override): the console
   *  appends a "custom…" entry that swaps the dropdown for the text input, so
   *  the common case is a pick and the rare override stays possible. */
  customizable?: boolean;
  /** Ghost text that is a literal (a number, a path example). Not translated. */
  placeholder?: string;
  /** i18n key (core) or locale map (plugin) of the ghost text. Wins over
   *  `placeholder` — the empty select option and the input's placeholder are
   *  product copy, not a flag value. */
  placeholderKey?: EngineText;
  /** A path typed in mono — engines take filesystem paths here. */
  mono?: boolean;
  /** The value is a filesystem location the console can offer a picker for
   *  (the server-side FilePickerModal); the stored shape stays a text path. */
  picker?: 'directory' | 'file';
  /** The model-file role this file field reads (`ple`, `projector`, …): the
   *  picker annotates files by role and narrows the listing to it. */
  pickerRole?: string;
  /** The resolved value FOLLOWS another setting (a python interpreter ← the
   *  runtime directory). The console shows it as a ghost
   *  placeholder and never pins it unedited — pinning a derived value only
   *  makes it stale when the field it follows moves. */
  derived?: boolean;
  /** The RUN PAGE renders this field (the draft picker with its paired model,
   *  the vision-projector path), so the profile drawer must not render a second
   *  copy of it: two controls for one stored value save on different clicks, and
   *  the copy that looks authoritative is whichever was painted last. Declared
   *  here so the console filters on data, never on a field key or label. */
  runPageOwned?: boolean;
  /** This select's engine ALSO takes an operator-picked drafter file (llama.cpp's
   *  `-md`, PolyStrata's `--draft-model`): the console appends a "custom" row
   *  that opens the file picker, and the picked path is validated through the
   *  engine's `inspectDraftFile` before it is stored. */
  draftFile?: boolean;
  /** Blocks saving while empty. */
  required?: boolean;
  /** Number bounds (kind `number`). */
  min?: number;
  max?: number;
  step?: number;
  /** The value an unset field starts from (the launch's default). Seeds the
   *  form so a stored profile that omits the key still shows what will run. */
  defaultValue?: string | number | boolean;
}
/** A titled block of inputs in the run page's launch-parameter drawer. */
export interface EngineProfileGroup {
  id: string;
  /** Section title, as an i18n KEY or a locale MAP (ADR-0049). */
  label: EngineText;
  fields: EngineFieldSpec[];
}

/**
 * What a profile summary may read about the run it belongs to. An engine that
 * DERIVES its launch inputs (writes the config from the gateway's own runtime
 * directory) needs the model path to answer at all —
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
  /** The drafter pairing the registry holds for this model. An engine whose
   *  profile says "auto" resolves the pick from it (llama.cpp), so the
   *  preflight, the plan and the spawn all name the SAME file. */
  draftMatch?: EngineDraftMatch;
  /** Projector files scanned for this model. An engine whose profile says
   *  "auto" resolves its `mmproj` row from them. */
  projectorMatch?: EngineProjectorMatch;
  /** The engine these facts describe; selects the projector slice. */
  engineId?: string;
  /** The stored profile this form is for. An engine whose ROWS depend on a
   *  stored choice answers `fieldsFor` from it (llama.cpp: the selected draft
   *  type decides which knobs the launch reads), so the drawer never paints a
   *  control the argv ignores. Absent = no record yet (the engine's static
   *  groups are the form). */
  profile?: unknown;
  /** The console's resource switch — an engine whose declared summary shows
   *  the resource split) reads it; absent = not known. */
  headroom?: boolean;
  /** Detected total VRAM (MiB), same call. */
  vramMb?: number;
  /** The resolved execution target (`cuda`, `hip`, `cpu`, ...). An engine whose
   *  derived summary depends on whether a GPU launch is possible reads it;
   *  absent = no target was chosen yet. */
  target?: string;
  /** Total system RAM in bytes — the machine fact an engine's resident-set
   *  check budgets with. Absent = read the host. */
  ramBytes?: number;
  /** RAM available right now, in bytes. A resident set has to fit in what is
   *  free, not in the machine's total. Absent = read the host. */
  ramAvailableBytes?: number;
  /** Storage hardware holding the model file (`ssd`, `hdd`, `network`, `unknown`). */
  storage?: EngineStorageInfo;
}

/**
 * A launch's RESIDENT set — bytes that must stay in RAM for the whole run —
 * and whether this machine holds them. A set that does not fit is not a slower
 * launch, it is a different one: the engine streams the set off the drive.
 */
export interface EngineRamResident {
  bytes: number;
  /** What the launch can actually spend, after "leave room" and what is
   *  already in use — the number the console shows next to `bytes`. */
  availableBytes: number;
  fits: boolean;
}

/**
 * The drafter pairing the registry stores for a model (ADR-0045). Structural
 * on purpose: this contract must not import the engine that produces it.
 */
export interface EngineDraftMatch {
  choices: Record<string, string[]>;
  files: Record<string, string>;
}

/** Where a projector candidate came from, in the operator's terms. */
export type EngineProjectorSource = 'model' | 'catalog' | 'scan';

/** Projector files scanned for THIS model, keyed by engine id. The scan
 *  records what is on disk; it never downloads or pins anything. */
export interface EngineProjectorMatch {
  candidates: Record<string, Array<{ filePath: string; available: boolean }>>;
}

/** One projector file an engine can read for THIS model. */
export interface EngineProjectorChoice {
  filePath: string;
  source: EngineProjectorSource;
}

/** One drafting choice an engine adds for a model, from ITS disk facts. */
export interface EngineDraftChoice {
  /** The stored select value: the profile's drafting word (`mtp`, `auto`). */
  value: string;
  /** The external draft artefact this choice launches (the profile's
   *  `draftModel` path); absent = a file-free mode. */
  filePath?: string;
  /** How the console labels the row's origin. Default: `filePath ?
   *  'artifact' : 'engine'`. */
  source?: 'builtin' | 'engine' | 'artifact';
  /** Literal row label when the value is a brand word (`MTP`). */
  label?: string;
}

/**
 * An EXTRA weights file a launch loads beside the model — a speculative
 * drafter today. Resolved by the engine exactly as the spawn plan resolves it
 * (auto picks included), so the planner can charge it against the same
 * budgets: a preview that says "fits" must not OOM when the extra model loads.
 */
export interface EngineAttachment {
  /** Role word the console labels it with (`draft`). */
  role: string;
  path: string;
  /** Bytes on disk; 0 when the file could not be read. */
  sizeBytes: number;
  /** Header facts — the layer count scales its KV, the vocab gates a mismatch. */
  meta: GgufMeta | null;
  /** GPU layers the launch offloads it with. Absent = the engine's own
   *  default, which this contract reads as "the whole file on the GPU". */
  ngl?: number;
  /** KV cache element size the launch asks for (bytes per value). Absent =
   *  f16, the engine default; an engine that can quantize the attachment's
   *  cache states it here so the planner charges what is really allocated. */
  kvElemBytes?: number;
  /** Why this attachment would fail to load, in the engine's own words (a
   *  missing file, a vocabulary that does not match). Absent = no known
   *  problem; a fact the gateway does not know is never reported as one. */
  problem?: string;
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
  /** Drawer intro paragraph, as an i18n KEY or a locale MAP (ADR-0049). */
  intro: EngineText;
  groups: EngineProfileGroup[];
  /** Per-model groups, when one engine serves several load mechanisms whose
   *  inputs differ (a packed family may have no tokenizer fields, a shape
   *  family no draft-depth field). Absent, or answering `null`, means the
   *  static `groups` are the whole form. */
  fieldsFor?(where: EngineProfileWhere): EngineProfileGroup[] | null;
  /** Validate + normalise one raw blob. Unknown keys are dropped, not folded. */
  normalize(raw: unknown): { ok: true; profile: unknown } | { ok: false; code: string; error: string };
  /** Every path the profile names; the runner preflights existence for all of
   *  them at once (one failed launch per typo is not a UX). `where` carries the
   *  drafter pairing, so an "auto" choice names the file it will actually load
   *  instead of only the paths a stored profile spells out. */
  paths(profile: unknown, modelPath: string, where?: EngineProfileWhere): string[];
  /** Extra weights this launch loads beside the model, resolved exactly as the
   *  spawn plan resolves them. The planner charges them; `null` = this launch
   *  reads no extra weights. */
  attachment?(profile: unknown, modelPath: string, where?: EngineProfileWhere): EngineAttachment | null;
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
  kv: boolean;
  /** Speculative-decoding draft control. The engine's profile select labeled
   *  `localModels.runSpec` lists the choices; the console renders that list. */
  spec: boolean;
  /** Vision-sidecar control (auto/off) — same ownership rule as `spec`. */
  vision: boolean;
  /** LoRA adapters the row shipped with are a LAUNCH INPUT this engine reads
   *  (`--lora`-style). Declared, never probed: a runtime that cannot patch its
   *  weights leaves it false, and the launch names the adapters it is about to
   *  ignore in the run log instead of loading them into a process that never
   *  reads them. */
  loras?: boolean;
  /** Control vectors the row shipped with are a LAUNCH INPUT this engine reads
   *  (`--control-vector`-style). Declared, never probed, exactly like `loras`. */
  controls?: boolean;
  /** The console's resource switch reaches this engine's launch input as real
   *  numbers (`resources.ts`). An engine-owned placement normally hides the
   *  switch (it budgets itself); an engine that maps the switch to its own
   *  flags says so here so the switch stays visible. */
  resources?: boolean;
}

/**
 * Engine-level setup: facts of the INSTALLATION (one per machine), declared
 * like the profile but stored per ENGINE, not per model (ADR-0045 §10):
 * workspace / dataRoot / python — optional pins over the directories the
 * gateway owns under its home. An empty value uses those directories.
 * Stored under `engineSetup[engineId]` in local-settings.json.
 */
export interface EngineSetupSpec {
  /** Section intro line, as an i18n KEY or a locale MAP (ADR-0049). */
  intro: EngineText;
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

/**
 * A launch row the engine itself can start WITHOUT owning an entry in
 * `installed-engines.json`. An engine may compile one build per model geometry
 * and unpack them beside the general engine, so a machine that installed only
 * shape components has no general record — the run console and the runner read these rows instead of
 * reporting "not installed" (ADR-0045 §7).
 */
export interface EngineLaunchTarget {
  /** Target id the launch reports (`cuda13`), same vocabulary as `targets()`. */
  target: string;
  version: string;
  installDir: string;
  binaries: string[];
  installedAt: number;
  /** The component/slot this row is; absent = the engine itself. */
  component?: string;
}

/**
 * An artefact an engine keeps BESIDE its install records and manages on its own
 * terms. Two kinds exist:
 *
 * - `front-end` — ONE runtime every launch of this engine goes through
 *   (a vendor front-end script). Without it the engine cannot start at all.
 * - `shape` — a peer engine compiled for one model geometry, unpacked beside
 *   the general engine. Any number may be
 *   present, and a model family names the one it needs.
 *
 * The console renders this list generically (install / update / remove per
 * row), so a new engine ships its parts by declaring them — the console never
 * learns an engine id. Nothing here is a model: sizes and versions come from
 * the engine's own pinned table.
 */
export interface EngineAsset {
  /** Package-owned installation and execution guidance. */
  description?: EngineText;
  /** Stable id the console sends back on install/remove (`front-end`,
   *  `shape:<component>`). Opaque to the console beyond being echoed. */
  id: string;
  kind: 'front-end' | 'shape';
  /** Row title, as an i18n KEY or a locale MAP (ADR-0049). */
  label: EngineText;
  /** Literal name shown beside the title (a front-end path, a component id) —
   *  a path or a component id, never translated. */
  name: string;
  /** The catalog component whose gate this asset clears (shapes only). */
  component?: string;
  /** Absent = not on disk. */
  installed?: EngineAssetInstallation;
  /**
   * Declared companion files this installation is MISSING (derived at read
   * time, never stored). A companion is a file the engine ships beside its
   * server binary that a declared feature needs; nothing about a launch is
   * refused for its absence, so the only place the gap can surface is here —
   * beside the install, with the reinstall action that puts it back.
   */
  missing?: string[];
  /** What this host can install from the engine's pinned table; absent = no
   *  archive matches this platform/target, so no install action is offered. */
  offered?: EngineAssetOffer;
  /**
   * True = this asset is DERIVED from the engine's own install (e.g. an
   * identity declaration written beside the binary by `afterInstall`), not a
   * separately downloadable component. The console shows its presence but
   * offers NO install/remove action: it is an internal detail of installing
   * the engine, and reinstalling the engine is how it is restored. Absent =
   * a regular installable component.
   */
  derived?: boolean;
}

/** One asset's presence on disk, as the console shows it. */
export interface EngineAssetInstallation {
  /** Version the archive stated at install time; absent for a tree the gateway
   *  did not unpack (an operator's own checkout, or a pre-state install). */
  version?: string;
  /** Build target it was unpacked for (`cuda13`); absent when target-less. */
  target?: string;
  /** Absolute directory on the gateway machine. */
  installDir: string;
  installedAt?: number;
  /**
   * False = the operator's own tree (a setup pin). The gateway will neither
   * reinstall nor delete it: it did not create that directory and cannot know
   * what else lives there.
   */
  managed: boolean;
}

/** The pinned archive this host could install for one asset. */
export interface EngineAssetOffer {
  version: string;
  /** Build target the archive is compiled for, when the table states one. */
  target?: string;
  /** Archive size, bytes. */
  bytes?: number;
}

export type EngineAssetResult =
  | { ok: true; fetched: boolean }
  | { ok: false; code: string; error: string };

/**
 * The tune declaration one engine makes (ADR-0049 §3). Exactly one member:
 * `candidates` proposes launchable variations, `unsupportedReason` states
 * why tuning does not apply. A spec with neither is invalid.
 */
export interface EngineTuneSpec {
  /**
   * The engine proposes the candidate set; core measures each as a real
   * launch, compares with the noise-band tie policy and writes the winner.
   * Every candidate must be a launch `spawnPlan` would accept anyway — the
   * engine proposes, it does not measure. An empty array means "nothing to
   * search" and the job reports that rather than measuring one
   * configuration N times.
   */
  candidates?(input: EngineTuneCandidatesInput): EngineTuneCandidate[];
  /** Operator-facing sentence for why this engine has no per-launch knobs
   *  to search ("kernels are compiled per machine at download"). The console
   *  hides the tune entry and shows this verbatim. */
  unsupportedReason?: string;
}

/** What a `tune.candidates()` hook is told. All fields are resolved facts. */
export interface EngineTuneCandidatesInput {
  /** The operator's stored profile for this engine on this model. */
  profile: unknown;
  /** Parsed GGUF header, or null when unreadable. */
  meta: GgufMeta | null;
  /** Registry weights path, when known. */
  modelPath?: string;
  /** Baseline context length the launch resolves to. */
  ctx?: number;
  /** Baseline leave-room resource mode. */
  headroom?: boolean;
  /** Selected build target (`cuda13`, ...). */
  target?: string;
  /** Installed engine binary path, when known. */
  binary?: string;
  /** Detected total VRAM (MiB). */
  vramMb?: number;
  /** Total system RAM in bytes. */
  ramBytes?: number;
  /** Currently free system RAM in bytes. */
  ramAvailableBytes?: number;
  /** Storage hardware holding the model file (`ssd`, `hdd`, `network`, `unknown`). */
  storage?: EngineStorageInfo;
  /** Scanned projector files for this model. */
  projectorMatch?: EngineProjectorMatch;
  /** Optional search axes requested by the operator. */
  axes?: { drafting?: boolean };
}

/** One tune candidate an engine proposes (ADR-0049 §3). A patch the engine's
 *  own `profile.normalize` would DROP is refused before any load — measuring
 *  the same configuration twice under two labels is a wrong answer the
 *  operator cannot see through (the drafting-axis rule, generalized). */
export interface EngineTuneCandidate {
  /** The profile patch this candidate runs with (e.g. a drafter switch). */
  patch?: Record<string, unknown>;
  /** One-line transcript label ("drafter off", "mtp drafting"). */
  label: string;
  /** Optional context override for this candidate (absent = baseline auto ctx). */
  ctx?: number;
  /** Optional leave-room override for this candidate (absent = baseline headroom). */
  headroom?: boolean;
}

/** A registered engine row's origin (ADR-0049 §2). Display-only: the console's
 *  origin chip. Nothing branches on it — it is not a behavior switch. */
export type EngineSource = 'core' | 'plugin';

/** Strategy preference for smart launch recommendation. */
export type EngineRecommendMode = 'balanced' | 'performance';

/** Machine + model facts handed to an engine's smart-launch recommender. */
export interface EngineRecommendInput {
  modelPath: string;
  meta: GgufMeta | null;
  sizeBytes: number;
  target: string;
  backend: string;
  binary?: string;
  mode: EngineRecommendMode;
  /** Detected total VRAM in MiB (absent = no discrete GPU). */
  vramMb?: number;
  /** Total system RAM in bytes. */
  ramBytes: number;
  /** Storage hardware holding the model weights. */
  storage?: EngineStorageInfo;
  /** Existing stored profile for this engine, so required user-supplied paths
   *  (e.g. a PLE GGUF) can be preserved instead of wiped. */
  profile?: unknown;
  /** Paired drafters scanned for this model. */
  draftMatch?: { choices: Record<string, string[]>; files: Record<string, string> };
  /** Paired projectors scanned for this model. */
  projectorMatch?: EngineProjectorMatch;
  /** Gateway models root directory. */
  modelsRoot?: string;
}

/** Recommended launch configuration produced by an engine without starting it. */
export interface EngineLaunchRecommendation {
  /** Shared run options (omit any key to keep the default / auto value). */
  options?: {
    /** Recommended context length (`0` = auto). */
    ctx?: number;
    /** Recommended GPU layers (`-1` = auto, gateway placement only). */
    ngl?: number;
    /** Recommended KV cache q8_0 quantization. */
    kvCacheQ8?: boolean;
    /** Resource headroom mode (`true` = leave room, `false` = full performance). */
    headroom?: boolean;
    /** Extra CLI args (usually empty). */
    extraArgs?: string[];
  };
  /** Recommended engine-private profile object; normalized by `profile.normalize`. */
  profile?: Record<string, unknown>;
  /** Short human-readable rationale shown in the console. */
  summary?: EngineText;
}

/** The whole runtime an engine ships. */
export interface EngineRuntime {
  /** Smart launch parameter recommender: returns optimal inference options and
   *  engine-private profile fields for this model + machine + strategy without
   *  spawning a process or mutating disk state. Absent = gateway uses defaults. */
  recommendLaunch?(input: EngineRecommendInput):
    EngineLaunchRecommendation | null | Promise<EngineLaunchRecommendation | null>;
  /** Package-owned resource estimate; null means no supported estimate.
   *  Receives the same `where` facts the declared plan hands `describe`
   *  (including the detected VRAM and RAM readings) plus the resolved context
   *  length, so the budget describes the machine that will host the launch. */
  estimateResources?(input: EngineProfileWhere & { ctx: number }): Promise<{ vramBytes: number; detail: EngineText } | null>;
  placement: EnginePlacementMode;
  /** The runtime may have a narrower HTTP surface than the generic chat wire.
   * Refuse unsupported semantics before either streaming or buffered execution.
   * Return data only; core turns it into the surface's unsupported-parameter error. */
  validateRequest?(request: CanonicalRequest, context?: EngineServeInput & { base: string; runId: string }):
    { parameter: string; reason: string } | null | Promise<{ parameter: string; reason: string } | null>;
  /**
   * The engine's served model id for a registered model (ADR-0049 §3).
   * Built-ins alias at spawn (llama.cpp `--alias`, a `model_name` flag), so
   * `local/<name>` needs no translation and this member stays ABSENT there.
   * An engine whose served ids are its own vocabulary (a content-hash id,
   * say) declares the mapping; the dial layer consumes it and no core module
   * learns an engine name. Absent = the spawn alias IS the mapping.
   *
   * `base` is the LIVE run's base URL, when one is serving — an engine whose
   * served id carries content identity it alone computes (the hash) can only
   * answer from its own inventory, so the dial layer asks the running server.
   * Offline (no live run) the engine may answer from a local scan or return
   * undefined; the dial layer falls back to the registered name.
   */
  resolveModelId?(input: { modelId: string; modelPath: string; profile: unknown; base?: string }): Promise<string | undefined>;
  /**
   * Whether this engine can be TUNED, and what the honest candidate space is
   * (ADR-0049 §3). The tune machine — candidates are real launches, the
   * llama-bench measurement discipline, the winner written back to the
   * engine's profile — is core and engine-agnostic. Absent = the default
   * grid (ctx ladder × headroom) applies, which is both built-ins' behavior.
   */
  tune?: EngineTuneSpec;
  accepts: EngineRunControls;
  /** The controls for THIS model, when one engine serves several load
   *  mechanisms (`--kv` and drafting only where the layout has them).
   *  The console asks this per model; the static `accepts` is the engine card's
   *  default. Absent = `accepts` answers for every model. */
  acceptsFor?(input: EngineServeInput): EngineRunControls;
  /**
   * Is a STORED verdict for this row still true on disk? The store asks every
   * engine on its list sweep; `true` = stale, re-derive the row. Absent = the
   * store's generic answer (a family verdict whose served layout still
   * resolves stays fresh) — an engine that derives launch inputs from disk
   * facts (the pack, the MTP layer) declares the honest check.
   */
  verdictStale?(input: { filePath: string; verdict: EngineServeVerdict; profile: unknown; meta: unknown }): boolean;
  /**
   * Prune a stored profile in place before it is served back or launched:
   * return the fields to DELETE (values the engine no longer honours — a
   * drafting mode whose build no longer exists). Absent = no pruning.
   */
  pruneProfile?(profile: Record<string, unknown>): string[];
  /**
   * EXTRA draft select values this engine offers for one model, from DISK
   * facts (`dflash2` / `mtp` when the artefact sits in the engine's
   * data dir; an external draft file when one lies beside the weights).
   * `filePath` is the model's own file, so the hook can scan beside it.
   * A bare string is a file-free mode; an object may name the `filePath` it
   * launches. `off` and the empty placeholder are the console's own and are
   * never listed here. Absent = the engine adds no drafting choices beyond
   * llama.cpp's spec-type vocabulary the pairing scan produces.
   */
  draftChoices?(input: { filePath: string; meta: GgufMeta | null }): Array<string | EngineDraftChoice>;
  /**
   * Validate an operator-picked drafter FILE for one model (the run page's
   * "custom" source) and answer the profile patch that stores it — the vendor
   * decides how a picked file is named in the profile. Delegated by
   * `POST …/drafts/inspect` for every engine except the first-party llama.cpp
   * check. Absent = the engine takes no custom drafter file, and the route
   * answers `no-custom-drafter` instead of saving a path the launch ignores.
   */
  inspectDraftFile?(input: {
    filePath: string;
    modelPath: string;
    meta: GgufMeta | null;
    binary?: string | null;
  }): { ok: true; patch: Record<string, string | null>; label?: string; candidate?: Record<string, unknown> } | { ok: false; code: string; error: string; candidate?: Record<string, unknown> };
  /**
   * Projector files this engine can read for one model, from DISK facts: the
   * model's own companions, a catalog pin/role file, and the `mmproj-*.gguf`
   * scan — whichever THIS layout can actually load. An engine that reads no
   * operator-picked projector (a shape pack) returns only its pinned role.
   * The console renders the union with availability; resolution stays the
   * engine's (`profile.mmproj` / the fixed precedence at launch). Absent = the
   * engine has no projector capability at all.
   */
  projectorChoices?(input: {
    /** Absolute path of the installed weights. */
    filePath: string;
    meta: GgufMeta | null;
    /** Absolute paths of projector companions the model shipped with. */
    companions: readonly string[];
    /** The gateway's models root: an engine that scans for an mmproj beside
     *  a catalog download needs the tree, not only the model's own folder. */
    modelsRoot?: string;
  }): EngineProjectorChoice[];
  /**
   * The engine's OWN drafter fetch (a drafter pack, driven by the
   * control bundle's CLI). The console's engine-agnostic
   * `/local-models/settings/drafter` routes delegate to the engine that
   * declares this; an engine without it never offers the row. Job state is
   * the engine's own module state — ONE fetch at a time, like the core
   * build jobs.
   */
  drafterFetch?: {
    status(): EngineDrafterStatus;
    start(): { ok: true; job: EngineDrafterJob } | { ok: false; code: string; error: string };
    cancel(): EngineDrafterJob | null;
  };
  /** Can this runtime load the file? Asked for every registered engine. */
  serves(input: EngineServeInput): EngineServeVerdict;
  /** Context for an engine-owned placement, and for the plan preview.
   *  `sizeBytes` / `vramMb` are machine facts a ctx ADVICE may read (an engine
   *  whose experts spill to host RAM prices a large window in VRAM it does not
   *  have); absent = the caller holds no reading, and the resolver must answer
   *  the declared default rather than treat absence as zero. */
  resolveCtx?(input: { requested: number; profile: unknown; meta: GgufMeta | null; sizeBytes?: number; vramMb?: number }): number;
  /**
   * System RAM this launch must keep resident, MB — the engine's own plan
   * (ADR-0055), same sources a catalog `ramGb` states. The runner refuses a
   * launch whose plan does not fit the machine's TOTAL RAM plus
   * LOCAL_HOST_RAM_HEADROOM_MB, with an explicit force override. Absent = the
   * engine declares no resident plan (mmap-based loaders page on demand), and
   * the gate never refuses.
   */
  hostRamPlanMb?(input: { modelPath: string; meta: GgufMeta | null; sizeBytes: number }): number | undefined;
  /** The spawn plan for one launch: the engine's process first, auxiliary
   *  sidecars after. */
  spawnPlan(facts: EngineRunFacts, services: EnginePortAllocator): Promise<EngineSpawnSpec[] | { error: string }>;
  /**
   * Launch state only the RUNNING engine accepts (ADR-0045): served-id-keyed
   * attachments, inventory configuration — anything the engine resolves
   * through its own vocabulary after it can answer HTTP. Called once per
   * spawned process, after the endpoint probes healthy and BEFORE the run
   * reports ready: clients route to the run the moment it is ready, and the
   * engine loads models lazily on the first chat request, so this window is
   * where that first request would otherwise load without the state.
   *
   * A failure or deadline is logged in the run log and the run still serves
   * (the engine's defaults are a working configuration) — return `warning`
   * for a soft refusal the operator should read. Absent = the engine takes
   * all its launch state at spawn. Adopted runs never call this hook.
   */
  afterReady?(input: EngineAfterReadyInput): Promise<{ warning?: string } | void>;
  /** Build the launch input this engine derives (the pack), as spawn
   *  specs for the build supervisor. Absent = the engine has nothing to build, and
   *  its verdicts never carry `buildable`. A refusal may carry `code`, so the
   *  caller can tell "nothing left to do" (`nothing-to-do`) from a real failure
   *  (`build-refused`) instead of promising a preparation that will not happen. */
  build?(input: EngineBuildInput): Promise<EngineSpawnSpec[] | EngineBuildRefusal>;
  profile?: EngineProfileSpec;
  /** Installation-level settings (ADR-0045 §10); absent = nothing to set up. */
  setup?: EngineSetupSpec;
  /**
   * The models this engine officially offers. Absent = the engine ships no
   * catalog and the console shows no catalog tab. A package engine's table is
   * committed inside its own package, so a read is synchronous and never touches the
   * network. This is the SEED: the engine-side half of the stale-while-
   * revalidate store (ADR-0056) — consumers resolve against the stored
   * snapshot when one exists, and this table is what a snapshot refines.
   */
  catalog?(): EngineCatalog | null;
  /**
   * Revalidate the table against its live sources and answer with the fresh
   * one — the engine-side half of the SWR store (ADR-0056). The store calls
   * this on a background pass when a read finds the served catalog older than
   * `ENGINE_CATALOG_TTL_MS`, and awaited for the console's explicit refresh.
   * The answer REPLACES the served table whole: it must carry the rows the
   * engine intends to keep (a revalidation that only answers "new rows" would
   * drop the committed seed). Keep every row pinned — repo + revision + file
   * digests — and gate-verified by the same rules the engine serves by; a row
   * that could never run or could never be verified must not be answered.
   * The store bounds ONE pass with `ENGINE_CATALOG_REFRESH_TIMEOUT_MS` and
   * aborts `signal` on expiry. A failure (throw, abort, malformed table) is
   * contained by the store: the previous snapshot keeps serving and the
   * message is reported as `catalogMeta.lastError`. `null`, a throw or an
   * empty table all mean "no usable table this pass" — stale beats empty.
   * Absent = the table is committed and there is nothing to revalidate.
   */
  catalogRefresh?(input: { signal?: AbortSignal }): Promise<EngineCatalog | null>;
  /**
   * This engine runs on an optional drafter artefact the gateway can fetch for
   * it (the drafter pack). `true` makes the console offer the drafter
   * row on the engine card, fed by the engine-agnostic
   * `/local-models/settings/drafter` routes — so the console renders a declared
   * capability instead of matching an engine id.
   */
  drafter?: boolean;
  /**
   * The architecture strings THIS engine's models declare (ADR-0049 §4: a
   * package engine cannot be read by name, so the vocabulary it owns is
   * DECLARED). `familyArches` is the strong set — an arch here that a repo's
   * GGUF header carries means the engine can run it, pack build aside.
   * `archForModelType` maps a Hub `config.json` `model_type` to one arch
   * string, answering WEAK "possible" evidence. Both absent = the engine
   * publishes no Hub-compat vocabulary and every compat tier answer for it is
   * null.
   */
  familyArches?: readonly string[];
  archForModelType?(modelType: unknown): string | undefined;
  /**
   * A repo-tree path whose presence proves the tree already ships the
   * engine's FINISHED native pack — a pre-download fact the Hub-compat
   * probe reports as the `native` tier. The engine owns the spelling (the
   * packer publishes its completion marker LAST, so a half-built pack
   * cannot match — the proof is the marker, not the directory). Absent =
   * the engine has no finished-pack tree shape and contributes no
   * `native` evidence.
   */
  hubNativePackMarker?: string;
  /**
   * Launch rows this engine provides outside its install records (the
   * per-geometry shape components). They are offered in the console's engine
   * picker and resolved by the runner exactly like an install once the engine's
   * own record for that target is absent. Read synchronously, and only from
   * disk — never a network call.
   *
   * A caller that knows WHICH model it is launching passes it, so the engine
   * answers with the rows for that model's geometry only (a machine with two
   * shape families installed must not offer the other family's component); the
   * console's engine list asks without a model and gets every row.
   */
  launchTargets?(query?: { modelPath?: string; arch?: string }): EngineLaunchTarget[];
  /**
   * Artefacts this engine keeps beside its installs: a front-end runtime every
   * launch goes through, and per-geometry engines unpacked beside the general
   * one. Read synchronously, and only from disk + the pinned table — never a
   * network call. Absent = the engine has none, and the console renders no
   * asset block for it.
   */
  assets?(): EngineAsset[];
  /**
   * Install (or reinstall) one asset. `detect` is the machine summary the
   * caller already resolved, so an engine that picks a build target does not
   * run the vendor probes a second time.
   */
  installAsset?(assetId: string, opts: {
    signal?: AbortSignal;
    onEvent?: (event: InstallEvent) => void;
    detect?: EngineDetectSummary;
    /** Discard any staged partial and download from byte zero. */
    restart?: boolean;
  }): Promise<EngineAssetResult>;
  /**
   * Derive install-local artefacts from the build core just unpacked, BEFORE
   * the install record is written (ADR-0045). `installDir` is the exact
   * directory core extracted — an engine must use it, never re-derive one
   * from a record that does not exist yet. Use this for metadata COMPUTED
   * from the binary (an identity declaration written beside the executable),
   * not for archives: those still go through `installAsset`. Absent = the
   * engine needs no post-install derivation.
   *
   * A failure aborts the install: a build that cannot derive its own metadata
   * must not be recorded as installed, or the catalog's front-end gate would
   * stay red over a build that looks finished on the engines card.
   */
  afterInstall?(input: {
    installDir: string;
    version: string;
    target: string;
  }): Promise<{ ok: true } | { ok: false; code: string; error: string }>;
  /**
   * Delete one asset from disk. Callers refuse this while the engine has a live
   * run (the route answers 409 before getting here); an engine must still
   * refuse a directory it does not own (a setup pin).
   */
  removeAsset?(assetId: string): Promise<EngineAssetResult>;
}

/** The slice of a spawned child the runner and engine build steps consume
 *  (structural; tests fake it). Lives on the contract so an engine module
 *  that spawns its own helpers (a drafter fetch, a build job) types its pipes
 *  without importing the runner. */
export interface LocalRunChildLike {
  pid?: number;
  on?(event: string, listener: (...args: any[]) => void): void;
  stdout?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
}

export type LocalRunSpawnLike = (cmd: string, args: string[], opts: Record<string, unknown>) => LocalRunChildLike;

/**
 * Drain one child pipe into whole lines (an undrained pipe can block the
 * child). Shared by the runner, the build supervisor and engine modules that
 * spawn helper processes — one spelling so a blocked pipe never becomes a
 * silent hang.
 */
export function pipeChildLines(pipe: LocalRunChildLike['stdout'], onLine: (line: string) => void): void {
  if (!pipe) return;
  let pending = '';
  pipe.on('data', (chunk) => {
    pending += typeof chunk === 'string' ? chunk : String(chunk);
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const line of lines) onLine(line);
    if (pending.length > 8192) {
      onLine(pending);
      pending = '';
    }
  });
}
