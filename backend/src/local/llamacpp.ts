/**
 * llama.cpp runtime — the reference implementation of `EngineRuntime`.
 *
 * llama-server is the permissive engine: any GGUF, gateway-owned placement
 * (`-ngl N` is literally the plan made literal), and every shared run control
 * maps onto a flag. It therefore declares `placement: 'gateway'` and one spawn spec.
 * The only profile it keeps is the draft choice: `--spec-type` plus the draft
 * GGUF (`-md`) and the draft model's tuning flags.
 *
 * The spec types are llama.cpp's own token map (`common/speculative.cpp`,
 * `common_speculative_type_from_name_map`). EAGLE-2, Medusa and `draft-dspine`
 * have no token in this build, so the console cannot offer them: a Medusa head
 * is not a GGUF this engine can load, and EAGLE-2 checkpoints are not the
 * `LlamaForCausalLMEagle3` shape the converter writes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineAttachment, EngineFieldOption, EngineFieldSpec, EngineLaunchRecommendation, EngineProjectorMatch, EngineRecommendInput, EngineSpawnSpec, EngineProfileGroup, EngineProfileSpec, EngineRuntime } from './engine-runtime.js';
import { readGgufMetaCached, type GgufMeta } from './gguf.js';
import { draftKindOf } from './draft-kind.js';
import { specTypesForBinary } from './engine-capabilities.js';
import { autoCtx, KV_ELEM_Q8_0, planPlacement } from './plan.js';
import { discoverProjectorChoices } from './mmproj.js';

/** The common run-option slice llama.cpp's argv reads. Its engine-private
 *  launch knobs (flash attention, threads, reasoning parsing) live in
 *  `LlamaProfile`, not in the shared request body. */
export interface LlamaRunOptionsLike {
  kvCacheQ8: boolean;
  extraArgs: string[];
}

export interface LlamaLaunchFacts {
  port: number;
  host: string;
  ctx: number;
  ngl: number;
  /** The model's registered name (ADR-0044 §7) — served as `--alias`. */
  servedName?: string;
  /** Already normalised: an absent knob means the launch's default. */
  profile: LlamaProfile;
  options: LlamaRunOptionsLike;
  /** Already validated (`llamaDraftArgs`). Empty when the draft is off. */
  draftArgs?: string[];
  /** Resolved `--mmproj` (a stored override or the scan's first usable file). */
  mmproj?: string;
  /** LoRA adapters to patch the weights with (`--lora`, one flag per adapter,
   *  applied in list order). Empty = the model runs unpatched. */
  loras?: string[];
  /** Control vectors to steer the activations with (`--control-vector`, one
   *  flag per file). A file that does not fit the model is NOT fatal here —
   *  llama-server skips it and serves anyway — so the launch reports it first. */
  controls?: string[];
}

/** llama-server argument list for one launch — the plan made literal. */
export function llamaServerArgs(run: LlamaLaunchFacts, modelPath: string): string[] {
  const args = [
    '-m', modelPath,
    '--host', run.host,
    '--port', String(run.port),
    '-c', String(run.ctx),
    '-ngl', String(run.ngl),
    // Verbosity 4 keeps the device enumeration and memory breakdown in the
    // log ring (recent llama.cpp builds print them only at -lv ≥ 4); the
    // console's log viewer is how operators verify GPU offload.
    '-lv', '4',
  ];
  // The server answers as the operator's name, so its /v1/models and the
  // gateway's `local/<name>` registration never disagree.
  if (run.servedName) args.push('--alias', run.servedName);
  // The three launch knobs below are this engine's own profile fields: the
  // shared run body carries no control an engine might ignore.
  if (run.profile.flashAttn !== false) args.push('--flash-attn', 'on');
  if (run.options.kvCacheQ8) args.push('--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0');
  if (run.profile.reasoning === true) args.push('--jinja', '--reasoning-format', 'auto');
  const threads = run.profile.threads ?? 0;
  if (threads > 0) args.push('-t', String(threads));
  if (run.draftArgs) args.push(...run.draftArgs);
  if (run.mmproj) args.push('--mmproj', run.mmproj);
  // A LoRA the operator downloaded WITH this model is applied here, after the
  // weights: `--lora` is repeatable and llama-server applies them in order.
  for (const lora of run.loras ?? []) args.push('--lora', lora);
  // Control vectors steer activations rather than patch weights; the flag is
  // repeatable and each file is validated against the model by llama-server.
  for (const control of run.controls ?? []) args.push('--control-vector', control);
  args.push(...run.options.extraArgs);
  return args;
}

/** `--spec-type` values this build accepts, minus `none`.
 *
 *  Ordered by what operators actually run — MTP first (the head ships inside
 *  the model, so a DeepSeek / Qwen3-Next user turns it on and nothing else),
 *  then EAGLE-3 (the best general-purpose acceptance), then prompt lookup
 *  (`ngram-simple`), then a plain small draft model, then the DFlash family,
 *  then the exotic n-gram variants. The first rows are the ones a reader sees.
 *
 *  A separate GGUF is required for every drafter except MTP (heads inside the
 *  main file, or a separately exported head file) and n-gram. */
export const LLAMA_SPEC_TYPES: ReadonlyArray<{ value: string; label: string; labelKey?: string; needsModel: boolean }> = [
  { value: 'draft-mtp', label: 'MTP', needsModel: false },
  { value: 'draft-eagle3', label: 'EAGLE-3', needsModel: true },
  { value: 'ngram-simple', label: 'ngram-simple', labelKey: 'localModels.runSpecNgramSimple', needsModel: false },
  { value: 'draft-simple', label: 'draft-simple', labelKey: 'localModels.runSpecDraftSimple', needsModel: true },
  { value: 'draft-dflash', label: 'DFlash', needsModel: true },
  { value: 'draft-dflash2', label: 'DFlash2', needsModel: true },
  { value: 'draft-dspark', label: 'DSpark', needsModel: true },
  { value: 'draft-lilicorr', label: 'LiliCorr', needsModel: true },
  { value: 'ngram-cache', label: 'ngram-cache', labelKey: 'localModels.runSpecNgramCache', needsModel: false },
  { value: 'ngram-map-k', label: 'ngram-map-k', labelKey: 'localModels.runSpecNgramMapK', needsModel: false },
  { value: 'ngram-map-k4v', label: 'ngram-map-k4v', labelKey: 'localModels.runSpecNgramMapK4v', needsModel: false },
  { value: 'ngram-mod', label: 'ngram-mod', labelKey: 'localModels.runSpecNgramMod', needsModel: false },
];

const LLAMA_SPEC_VALUES: ReadonlySet<string> = new Set(LLAMA_SPEC_TYPES.map((row) => row.value));

/** Trained drafters first, then MTP heads that ship inside the model. Never
 *  n-gram: llama.cpp gives n-gram the highest precedence when it rides beside
 *  a draft, but Auto does not attach a drafter that needs no file. Never
 *  `draft-simple` either: a filename scan cannot tell a plain draft GGUF from
 *  another quant of the target (`Qwen3-8B-Q8_0` beside `Qwen3-8B-Q4_K_M`), so
 *  auto-pairing one would as often pair the wrong file — the operator picks a
 *  plain draft model by hand. Selecting it explicitly is still supported. */
export const LLAMA_AUTO_PRIORITY: readonly string[] = [
  'draft-dflash2',
  'draft-eagle3',
  'draft-dflash',
  'draft-dspark',
  'draft-lilicorr',
  'draft-mtp',
];

export interface LlamaProfile {
  /** Absent = auto. `off` = none. Otherwise the primary `--spec-type` value. */
  specType?: string;
  /** Additional `--spec-type` values. llama.cpp takes a comma-separated list,
   *  so an n-gram variant can ride beside a trained drafter (ADR-0045). Only
   *  ONE draft-model type may be selected — `llamaDraftArgs` refuses two. */
  extraSpecTypes?: string[];
  draftModel?: string;
  /** Draft model tuning; absent = llama.cpp's own default. */
  draftNgl?: number;
  draftThreads?: number;
  draftNMax?: number;
  draftNMin?: number;
  draftPMin?: number;
  /** Physical batch ceiling of the draft context (`--spec-draft-n-ubatch`):
   *  the lever that trades draft speed for VRAM. */
  draftNubatch?: number;
  /** Keep the draft model's KV cache in q8_0 — the same trade the run option
   *  `kvCacheQ8` makes for the target, applied to the drafter's own context. */
  draftCacheQ8?: boolean;
  /** n-gram lookup geometry, in the vocabulary llama.cpp itself uses: the
   *  lookup n-gram length (N), the drafted m-gram length (M) and how many hits
   *  a candidate needs. Written for whichever n-gram family the profile
   *  selects; `ngram-cache` reads none of them. */
  ngramSizeN?: number;
  ngramSizeM?: number;
  ngramMinHits?: number;
  /** Flash attention (`--flash-attn on`); absent = on. */
  flashAttn?: boolean;
  /** CPU thread override (`-t`); absent/0 = llama.cpp's own default. */
  threads?: number;
  /** Reasoning parsing (`--jinja --reasoning-format auto`); absent = off. */
  reasoning?: boolean;
  /** Projector file (`--mmproj`). `off` = vision disabled; absent = auto from
   *  the model's projector match. */
  mmproj?: string;
}

/** The draftMatch slice auto reads — kept local so this file does not import
 *  `draft-match.ts` (that module imports `LLAMA_SPEC_TYPES` from here). */
export interface LlamaDraftMatchSlice {
  choices: Record<string, string[]>;
  files: Record<string, string>;
  /** Rich list from `matchDrafts`; older records carry only choices/files. */
  candidates?: Record<string, Array<{
    kind: string;
    available: boolean;
    auto: boolean;
    filePath?: string;
  }>>;
}

function llamaStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Raw spec-type tokens from a stored value. Comma and whitespace both
 *  separate: the profile drawer's `list` field types whitespace, while a
 *  hand-edited JSON profile may use the flag's own comma syntax. */
function llamaSpecTokens(value: unknown): string[] {
  const raw = typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  return raw.flatMap((item) => item.split(/[,\s]+/)).map((item) => item.trim()).filter(Boolean);
}

function knownSpecTypes(tokens: string[]): string[] {
  return [...new Set(tokens.filter((token) => LLAMA_SPEC_VALUES.has(token)))];
}

function llamaInt(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return undefined;
  const rounded = Math.round(n);
  return rounded >= min && rounded <= max ? rounded : undefined;
}

function llamaFloat(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

function llamaBool(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}
export function normalizeLlamaProfile(raw: unknown): { ok: true; profile: LlamaProfile } | { ok: false; code: string; error: string } {
  if (raw === undefined || raw === null) return { ok: true, profile: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'profile-invalid', error: 'llama.cpp profile must be an object' };
  }
  const src = raw as Record<string, unknown>;
  const profile: LlamaProfile = {};
  const primaryTokens = llamaSpecTokens(src.specType);
  const extraTokens = llamaSpecTokens(src.extraSpecTypes);
  // `off` disables drafting outright and cannot sit beside a type.
  if (primaryTokens.includes('off') || extraTokens.includes('off')) {
    profile.specType = 'off';
  } else {
    const [first, ...rest] = knownSpecTypes(primaryTokens);
    if (first) profile.specType = first;
    const more = [...new Set([...rest, ...knownSpecTypes(extraTokens)])].filter((value) => value !== first);
    if (more.length > 0) profile.extraSpecTypes = more;
  }
  const draftModel = llamaStr(src.draftModel);
  if (draftModel) profile.draftModel = draftModel;
  const draftNgl = llamaInt(src.draftNgl, 0, 999);
  if (draftNgl !== undefined) profile.draftNgl = draftNgl;
  const draftThreads = llamaInt(src.draftThreads, 1, 512);
  if (draftThreads !== undefined) profile.draftThreads = draftThreads;
  const draftNMax = llamaInt(src.draftNMax, 1, 256);
  if (draftNMax !== undefined) profile.draftNMax = draftNMax;
  const draftNMin = llamaInt(src.draftNMin, 0, 256);
  if (draftNMin !== undefined) profile.draftNMin = draftNMin;
  const draftPMin = llamaFloat(src.draftPMin, 0, 1);
  if (draftPMin !== undefined) profile.draftPMin = draftPMin;
  const draftNubatch = llamaInt(src.draftNubatch, 1, 16384);
  if (draftNubatch !== undefined) profile.draftNubatch = draftNubatch;
  if (src.draftCacheQ8 === true || src.draftCacheQ8 === 'true') profile.draftCacheQ8 = true;
  const ngramSizeN = llamaInt(src.ngramSizeN, 1, 1024);
  if (ngramSizeN !== undefined) profile.ngramSizeN = ngramSizeN;
  const ngramSizeM = llamaInt(src.ngramSizeM, 1, 1024);
  if (ngramSizeM !== undefined) profile.ngramSizeM = ngramSizeM;
  const ngramMinHits = llamaInt(src.ngramMinHits, 1, 1024);
  if (ngramMinHits !== undefined) profile.ngramMinHits = ngramMinHits;
  // Engine-private launch knobs. Absent keeps the launch default (`flashAttn`
  // on, `threads` engine-managed, `reasoning` off), which the form mirrors
  // through each field's `defaultValue`.
  const flashAttn = llamaBool(src.flashAttn);
  if (flashAttn !== undefined) profile.flashAttn = flashAttn;
  const threads = llamaInt(src.threads, 0, 512);
  if (threads !== undefined) profile.threads = threads;
  const reasoning = llamaBool(src.reasoning);
  if (reasoning !== undefined) profile.reasoning = reasoning;
  const mmproj = llamaStr(src.mmproj);
  if (mmproj) profile.mmproj = mmproj;
  return { ok: true, profile };
}

/** Every `--spec-type` the profile selects, primary first. */
export function llamaSpecTypes(profile: LlamaProfile): string[] {
  const out: string[] = [];
  if (profile.specType && profile.specType !== 'off' && LLAMA_SPEC_VALUES.has(profile.specType)) {
    out.push(profile.specType);
  }
  for (const type of profile.extraSpecTypes ?? []) {
    if (type !== 'off' && LLAMA_SPEC_VALUES.has(type) && !out.includes(type)) out.push(type);
  }
  return out;
}

/** The projector this launch reads: a stored path, `off`, or the scan's first
 *  usable file. The run page's Auto label resolves the same way. */
export function resolveLlamaProjector(
  profile: LlamaProfile,
  match?: EngineProjectorMatch,
  engineId?: string,
): string | undefined {
  if (profile.mmproj === 'off') return undefined;
  if (profile.mmproj) return profile.mmproj;
  const rows = engineId ? match?.candidates?.[engineId] ?? [] : [];
  return rows.find((row) => row.available)?.filePath;
}

function llamaTuning(profile: LlamaProfile): Partial<LlamaProfile> {
  return {
    ...(profile.draftNgl !== undefined ? { draftNgl: profile.draftNgl } : {}),
    ...(profile.draftThreads !== undefined ? { draftThreads: profile.draftThreads } : {}),
    ...(profile.draftNMax !== undefined ? { draftNMax: profile.draftNMax } : {}),
    ...(profile.draftNMin !== undefined ? { draftNMin: profile.draftNMin } : {}),
    ...(profile.draftPMin !== undefined ? { draftPMin: profile.draftPMin } : {}),
    ...(profile.draftNubatch !== undefined ? { draftNubatch: profile.draftNubatch } : {}),
    ...(profile.draftCacheQ8 ? { draftCacheQ8: true } : {}),
    ...(profile.ngramSizeN !== undefined ? { ngramSizeN: profile.ngramSizeN } : {}),
    ...(profile.ngramSizeM !== undefined ? { ngramSizeM: profile.ngramSizeM } : {}),
    ...(profile.ngramMinHits !== undefined ? { ngramMinHits: profile.ngramMinHits } : {}),
  };
}

/**
 * The knobs each n-gram family reads, spelled as llama.cpp's own argv
 * (`common/arg.cpp`). N is the lookup n-gram length and M the drafted m-gram
 * length everywhere except `ngram-mod`, which calls them `n-match` and `n-max`
 * and has no hit counter; `ngram-cache` reads none of them, so it is absent.
 */
const NGRAM_KNOBS: Record<string, { n?: string; m?: string; minHits?: string }> = {
  'ngram-simple': { n: '--spec-ngram-simple-size-n', m: '--spec-ngram-simple-size-m', minHits: '--spec-ngram-simple-min-hits' },
  'ngram-map-k': { n: '--spec-ngram-map-k-size-n', m: '--spec-ngram-map-k-size-m', minHits: '--spec-ngram-map-k-min-hits' },
  'ngram-map-k4v': { n: '--spec-ngram-map-k4v-size-n', m: '--spec-ngram-map-k4v-size-m', minHits: '--spec-ngram-map-k4v-min-hits' },
  'ngram-mod': { n: '--spec-ngram-mod-n-match', m: '--spec-ngram-mod-n-max' },
};

/** The `--spec-ngram-*` flags for the families this profile selects. */
function llamaNgramArgs(profile: LlamaProfile, types: string[]): string[] {
  const args: string[] = [];
  for (const type of types) {
    const knobs = NGRAM_KNOBS[type];
    if (!knobs) continue;
    if (profile.ngramSizeN !== undefined && knobs.n) args.push(knobs.n, String(profile.ngramSizeN));
    if (profile.ngramSizeM !== undefined && knobs.m) args.push(knobs.m, String(profile.ngramSizeM));
    if (profile.ngramMinHits !== undefined && knobs.minHits) args.push(knobs.minHits, String(profile.ngramMinHits));
  }
  return args;
}

/** What llama.cpp auto will launch, or null when drafting stays off. */
export function pickLlamaAutoDraft(match: LlamaDraftMatchSlice): { specType: string; draftModel?: string } | null {
  const candidates = match.candidates?.llamacpp;
  if (candidates) {
    const picked = candidates.find((candidate) => candidate.available && candidate.auto);
    if (!picked) return null;
    return { specType: picked.kind, ...(picked.filePath ? { draftModel: picked.filePath } : {}) };
  }
  const choices = new Set(match.choices.llamacpp ?? []);
  for (const kind of LLAMA_AUTO_PRIORITY) {
    if (!choices.has(kind)) continue;
    const row = LLAMA_SPEC_TYPES.find((item) => item.value === kind);
    if (!row) continue;
    // A separately exported MTP head is a file the launch must receive even
    // though the type normally needs none; a builtin head has no file entry.
    const file = match.files[kind];
    if (row.needsModel && !file) continue;
    return { specType: kind, ...(file ? { draftModel: file } : {}) };
  }
  return null;
}

/** Absent `specType` = auto; `off` = none; anything else is forced. */
export function resolveLlamaDraft(
  profile: LlamaProfile,
  match?: LlamaDraftMatchSlice | null,
): LlamaProfile {
  if (profile.specType === 'off') return {};
  const extras = profile.extraSpecTypes ?? [];
  const tuning = llamaTuning(profile);
  if (profile.specType) {
    return {
      specType: profile.specType,
      ...(extras.length > 0 ? { extraSpecTypes: extras } : {}),
      ...(profile.draftModel ? { draftModel: profile.draftModel } : {}),
      ...tuning,
    };
  }
  if (!match) {
    // No primary and no pairing: an extra type on its own still drafts.
    return extras.length > 0
      ? { extraSpecTypes: extras, ...(profile.draftModel ? { draftModel: profile.draftModel } : {}), ...tuning }
      : {};
  }
  const picked = pickLlamaAutoDraft(match);
  if (!picked) {
    return extras.length > 0
      ? { extraSpecTypes: extras, ...(profile.draftModel ? { draftModel: profile.draftModel } : {}), ...tuning }
      : {};
  }
  const extraList = extras.filter((type) => type !== picked.specType);
  return {
    specType: picked.specType,
    ...(extraList.length > 0 ? { extraSpecTypes: extraList } : {}),
    ...(picked.draftModel
      ? { draftModel: picked.draftModel }
      : profile.draftModel
        ? { draftModel: profile.draftModel }
        : {}),
    ...tuning,
  };
}

/** Flags for one draft selection. A `draft-*` type with no file is a launch
 *  error. Call after `resolveLlamaDraft` so auto/`off` are already collapsed. */
export function llamaDraftArgs(profile: LlamaProfile): { ok: true; args: string[] } | { ok: false; error: string } {
  const types = llamaSpecTypes(profile);
  if (types.length === 0) return { ok: true, args: [] };
  // One draft CONTEXT per launch: every type that reads a draft model (or the
  // target's own MTP heads) shares it, so llama.cpp cannot run two. n-gram is
  // draftless and may ride alongside. Refuse here instead of letting llama.cpp
  // throw at init — the console shows this as the launch error.
  const draftTypes = types.filter((type) => !type.startsWith('ngram-'));
  if (draftTypes.length > 1) {
    return {
      ok: false,
      error: `spec-type ${draftTypes.join(', ')} cannot be combined: llama.cpp runs one draft-model type per launch (n-gram types may ride alongside)`,
    };
  }
  const needsModel = draftTypes.filter(
    (type) => LLAMA_SPEC_TYPES.find((row) => row.value === type)?.needsModel,
  );
  if (needsModel.length > 0 && !profile.draftModel) {
    return { ok: false, error: `spec-type ${needsModel.join(', ')} needs a draft GGUF (the draft-model path)` };
  }
  const args = ['--spec-type', types.join(',')];
  // A supplied draft GGUF always rides: EAGLE-3 / DFlash / draft-simple require
  // one, and MTP may read a separately exported head file instead of the heads
  // inside the target model.
  if (draftTypes.length > 0 && profile.draftModel) args.push('-md', profile.draftModel);
  // n-gram variants read their own `--spec-ngram-*` knobs; the draft model's
  // knobs are meaningful only when a trained / MTP type is selected.
  if (draftTypes.length > 0) {
    if (profile.draftNgl !== undefined) args.push('--spec-draft-ngl', String(profile.draftNgl));
    if (profile.draftThreads !== undefined) args.push('--spec-draft-threads', String(profile.draftThreads));
    if (profile.draftNMax !== undefined) args.push('--spec-draft-n-max', String(profile.draftNMax));
    if (profile.draftNMin !== undefined) args.push('--spec-draft-n-min', String(profile.draftNMin));
    if (profile.draftPMin !== undefined) args.push('--spec-draft-p-min', String(profile.draftPMin));
    if (profile.draftNubatch !== undefined) args.push('--spec-draft-n-ubatch', String(profile.draftNubatch));
    if (profile.draftCacheQ8) args.push('--spec-draft-type-k', 'q8_0', '--spec-draft-type-v', 'q8_0');
  }
  args.push(...llamaNgramArgs(profile, types));
  return { ok: true, args };
}

/** The tokenizer gate the pairing scan and the launch preflight share. Null
 *  means compatible OR unknown: an unreadable header is never a mismatch. */
export function draftVocabMismatch(
  draftVocab: number | null | undefined,
  targetVocab: number | null | undefined,
): string | null {
  if (draftVocab == null || targetVocab == null || draftVocab === targetVocab) return null;
  return `the draft model's vocabulary does not match this model (${draftVocab} vs ${targetVocab} tokens): a drafter trained for a different tokenizer cannot draft it`;
}

/** Why the RESOLVED draft would not load, in this engine's own words. Called
 *  with the same resolution the spawn plan uses, so an auto pick is checked
 *  too — not just a path a stored profile spells out. Empty = no known
 *  problem; a header the gateway cannot read is unknown, never a mismatch. */
export function llamaDraftProblems(
  resolved: LlamaProfile,
  targetPath: string,
  targetMeta?: GgufMeta | null,
): string[] {
  const draftTypes = llamaSpecTypes(resolved).filter((type) => !type.startsWith('ngram-'));
  if (draftTypes.length === 0 || !resolved.draftModel) return [];
  const draftPath = resolved.draftModel;
  let size: number;
  try {
    size = fs.statSync(draftPath).size;
  } catch {
    return [`the draft model is not on disk: ${draftPath} (${draftTypes.join(', ')} reads it)`];
  }
  if (size <= 0) return [`the draft model is empty: ${draftPath}`];
  const draftMeta = readGgufMetaCached(draftPath, { vocab: true });
  const target = targetMeta ?? readGgufMetaCached(targetPath, { vocab: true });
  // llama.cpp would refuse this at load with an init error that names neither
  // file. The number is the crispest test: same tokenizer or no draft.
  const mismatch = draftVocabMismatch(
    draftMeta.ok ? draftMeta.vocab : null,
    target.ok ? target.vocab : null,
  );
  return mismatch ? [mismatch] : [];
}

/** The draft this launch loads, resolved as the spawn plan resolves it. */
function llamaResolvedDraft(
  raw: unknown,
  where?: { draftMatch?: { choices: Record<string, string[]>; files: Record<string, string> } },
): { resolved: LlamaProfile; readsFile: boolean } | null {
  const normalized = normalizeLlamaProfile(raw);
  if (!normalized.ok) return null;
  const resolved = resolveLlamaDraft(normalized.profile, where?.draftMatch ?? null);
  const readsFile = llamaSpecTypes(resolved).some((type) => !type.startsWith('ngram-'));
  return { resolved, readsFile };
}

/** The draft select and the file it may read. The run page renders both
 *  (`runPageOwned`), so the drawer filters them out; they live here because
 *  the select's option list and the fallback form share one schema. */
const SPEC_FIELDS: EngineFieldSpec[] = [
  {
    key: 'specType',
    label: 'localModels.runSpec',
    hint: 'localModels.runSpecLlamaHint',
    kind: 'select',
    // The run page owns the draft select (it is where the paired draft GGUF
    // is picked alongside it); the drawer must not paint a second copy.
    runPageOwned: true,
    // `-md` takes any drafter GGUF the operator points at, scanned or not.
    draftFile: true,
    placeholderKey: 'localModels.runSpecAuto',
    options: [
      ...LLAMA_SPEC_TYPES.map((row): EngineFieldOption => ({
        value: row.value,
        label: row.label,
        ...(row.labelKey ? { labelKey: row.labelKey } : {}),
        ...(row.needsModel ? { needsModel: true } : {}),
      })),
      { value: 'off', label: 'off', labelKey: 'localModels.runSpecOff' },
    ],
  },
  {
    key: 'draftModel',
    label: 'localModels.runDraftModel',
    hint: 'localModels.runDraftModelHint',
    kind: 'text',
    runPageOwned: true,
    mono: true,
    picker: 'file',
  },
];

/** The knobs a `draft-*` type reads — its own context, not the target's. */
const DRAFT_MODEL_FIELDS: EngineFieldSpec[] = [
  {
    key: 'draftNgl',
    label: 'localModels.runDraftNgl',
    hint: 'localModels.runDraftNglHint',
    kind: 'number',
    min: 0,
    max: 999,
    step: 1,
  },
  {
    key: 'draftThreads',
    label: 'localModels.runDraftThreads',
    hint: 'localModels.runDraftThreadsHint',
    kind: 'number',
    min: 1,
    max: 512,
    step: 1,
  },
  {
    key: 'draftNMax',
    label: 'localModels.runDraftNMax',
    hint: 'localModels.runDraftNMaxHint',
    kind: 'number',
    min: 1,
    max: 256,
    step: 1,
  },
  {
    key: 'draftNMin',
    label: 'localModels.runDraftNMin',
    hint: 'localModels.runDraftNMinHint',
    kind: 'number',
    min: 0,
    max: 256,
    step: 1,
  },
  {
    key: 'draftPMin',
    label: 'localModels.runDraftPMin',
    hint: 'localModels.runDraftPMinHint',
    kind: 'number',
    min: 0,
    max: 1,
    step: 0.05,
  },
  {
    key: 'draftNubatch',
    label: 'localModels.runDraftNubatch',
    hint: 'localModels.runDraftNubatchHint',
    kind: 'number',
    min: 1,
    max: 16384,
    step: 64,
  },
  {
    key: 'draftCacheQ8',
    label: 'localModels.runDraftCacheQ8',
    hint: 'localModels.runDraftCacheQ8Hint',
    kind: 'boolean',
  },
];

/** The geometry an n-gram family reads. `ngram-cache` reads none of it, so a
 *  cache-only launch must not offer these rows. */
const NGRAM_FIELDS: EngineFieldSpec[] = [
  {
    key: 'ngramSizeN',
    label: 'localModels.runNgramSizeN',
    hint: 'localModels.runNgramSizeNHint',
    kind: 'number',
    min: 1,
    max: 1024,
    step: 1,
  },
  {
    key: 'ngramSizeM',
    label: 'localModels.runNgramSizeM',
    hint: 'localModels.runNgramSizeMHint',
    kind: 'number',
    min: 1,
    max: 1024,
    step: 1,
  },
  {
    key: 'ngramMinHits',
    label: 'localModels.runNgramMinHits',
    hint: 'localModels.runNgramMinHitsHint',
    kind: 'number',
    min: 1,
    max: 1024,
    step: 1,
  },
];

/** This launch's own knobs, declared as profile rows so the console renders
 *  them where they belong (the engine form) instead of the shared run body. */
const LAUNCH_FIELDS: EngineFieldSpec[] = [
  {
    key: 'reasoning',
    label: 'localModels.runThinking',
    hint: 'localModels.runThinkingHint',
    kind: 'boolean',
    defaultValue: false,
  },
  {
    key: 'flashAttn',
    label: 'localModels.runFlashAttn',
    kind: 'boolean',
    defaultValue: true,
  },
  {
    key: 'threads',
    label: 'localModels.runThreads',
    kind: 'number',
    min: 0,
    max: 512,
    step: 1,
    defaultValue: 0,
  },
];

/** The run page owns the projector picker (the vision pane); the drawer must
 *  not paint a second copy of the same stored value. */
const MMPROJ_FIELD: EngineFieldSpec = {
  key: 'mmproj',
  label: 'localModels.runVision',
  hint: 'localModels.runMmprojHint',
  kind: 'text',
  mono: true,
  picker: 'file',
  runPageOwned: true,
};

/**
 * The rows this launch actually READS, decided by the pick it resolved.
 *
 * One engine, two disjoint knob sets: a `draft-*` type reads no n-gram
 * geometry and an n-gram family reads no draft context, so a form that painted
 * both offered controls the argv ignores — and the operator had no way to tell
 * which of them was live. `off` leaves only the select (the drawer filters the
 * `runPageOwned` rows out, so the block disappears with them). Auto is resolved
 * against the pairing the plan carries, because that is the type it will run.
 */
function llamaFields(where: { profile?: unknown; draftMatch?: { choices: Record<string, string[]>; files: Record<string, string> } }): EngineProfileGroup[] {
  const normalized = normalizeLlamaProfile(where.profile);
  if (!normalized.ok) return [];
  const off = normalized.profile.specType === 'off';
  const types = off ? [] : llamaSpecTypes(resolveLlamaDraft(normalized.profile, where.draftMatch ?? null));
  const readsModel = types.some((type) => !type.startsWith('ngram-'));
  // One source of truth: the geometry rows exist exactly when `llamaNgramArgs`
  // would write a flag — `ngram-cache` is in neither.
  const readsNgram = types.some((type) => NGRAM_KNOBS[type] !== undefined);
  return [{
    id: 'draft',
    label: 'localModels.runSpecTuning',
    fields: [
      ...SPEC_FIELDS,
      ...(readsModel ? DRAFT_MODEL_FIELDS : []),
      ...(readsNgram ? NGRAM_FIELDS : []),
    ],
  }, {
    id: 'launch',
    label: 'localModels.runLaunchParams',
    fields: [...LAUNCH_FIELDS, MMPROJ_FIELD],
  }];
}

const LLAMA_PROFILE: EngineProfileSpec = {
  intro: 'localModels.llamacppProfileIntro',
  // The union of every group: what a caller with no stored profile sees, and
  // the source of the select's options.
  groups: [{
    id: 'draft',
    label: 'localModels.runSpecTuning',
    fields: [...SPEC_FIELDS, ...DRAFT_MODEL_FIELDS, ...NGRAM_FIELDS],
  }, {
    id: 'launch',
    label: 'localModels.runLaunchParams',
    fields: [...LAUNCH_FIELDS, MMPROJ_FIELD],
  }],
  fieldsFor: llamaFields,
  normalize: (raw) => normalizeLlamaProfile(raw),
  paths: (raw, _modelPath, where) => {
    const draft = llamaResolvedDraft(raw, where);
    const out = draft?.readsFile && draft.resolved.draftModel ? [draft.resolved.draftModel] : [];
    // A STORED projector is preflighted by name; auto resolves from the scan
    // at spawn, where the match is available.
    const normalized = normalizeLlamaProfile(raw);
    if (normalized.ok && normalized.profile.mmproj && normalized.profile.mmproj !== 'off') {
      out.push(normalized.profile.mmproj);
    }
    return out;
  },
  attachment: (raw, modelPath, where): EngineAttachment | null => {
    const draft = llamaResolvedDraft(raw, where);
    if (!draft || !draft.readsFile || !draft.resolved.draftModel) return null;
    const draftPath = draft.resolved.draftModel;
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(draftPath).size;
    } catch {
      // Missing on disk: `llamaDraftProblems` names it as the problem.
    }
    const meta = readGgufMetaCached(draftPath, { vocab: true });
    const problems = llamaDraftProblems(draft.resolved, modelPath);
    return {
      role: 'draft',
      path: draftPath,
      sizeBytes,
      meta: meta.ok ? meta : null,
      // Undefined = llama.cpp's own default, which offloads the whole draft.
      ...(draft.resolved.draftNgl !== undefined ? { ngl: draft.resolved.draftNgl } : {}),
      // A q8_0 draft cache is half the f16 footprint; the planner charges the
      // same element size the launch asks llama.cpp for.
      ...(draft.resolved.draftCacheQ8 ? { kvElemBytes: KV_ELEM_Q8_0 } : {}),
      ...(problems.length > 0 ? { problem: problems[0] } : {}),
    };
  },
  describe: (profile, _ctx, _kvq8, where) => {
    const normalized = normalizeLlamaProfile(profile);
    const mmproj = normalized.ok
      ? resolveLlamaProjector(normalized.profile, where?.projectorMatch, where?.engineId)
      : undefined;
    return {
      argv: mmproj ? ['--mmproj', mmproj] : [],
      features: [{ label: 'Vision', on: mmproj != null }],
      ...(mmproj ? { resolved: { mmproj } } : {}),
    };
  },
};

export const LLAMACPP_RUNTIME: EngineRuntime = {
  // The layer planner computes the split; `-ngl` is how it is handed over.
  placement: 'gateway',
  accepts: { ngl: true, kv: true, spec: true, vision: true, loras: true, controls: true },
  profile: LLAMA_PROFILE,
  serves: ({ modelPath }) => (
    modelPath.toLowerCase().endsWith('.gguf')
      ? { serves: true, family: true }
      : { serves: false, reason: 'llama.cpp loads GGUF checkpoints; this file is not one, so this engine cannot serve it' }
  ),
  projectorChoices: ({ filePath, companions }) => discoverProjectorChoices({
    modelPath: filePath,
    companions,
  }),
  inspectDraftFile: ({ filePath, modelPath, binary }) => {
    const abs = path.resolve(filePath);
    const kind = draftKindOf(path.basename(abs)) ?? 'draft-simple';
    const buildTypes = binary ? specTypesForBinary(binary) : null;
    const supported = buildTypes === null || buildTypes.includes(kind);
    let exists = false;
    let size: number | undefined;
    try {
      const st = fs.statSync(abs);
      exists = st.isFile();
      if (exists) size = st.size;
    } catch {
      exists = false;
    }
    const meta = exists ? readGgufMetaCached(abs, { vocab: true }) : null;
    const isGguf = meta ? meta.ok : false;
    const available = supported && exists && isGguf;
    const reasonCode = !supported ? 'unsupported-spec-type' : !exists ? 'missing-file' : !isGguf ? 'not-gguf' : undefined;
    const reason = !supported
      ? `${kind} is not supported by the installed llama.cpp build`
      : !exists
        ? 'the drafter file is not on disk'
        : !isGguf
          ? 'the file is not a GGUF checkpoint'
          : undefined;
    const candidate = {
      id: `artifact:${abs}`,
      source: 'artifact' as const,
      kind,
      filePath: abs,
      filename: path.basename(abs),
      ...(size !== undefined ? { size } : {}),
      ...(meta?.ok && meta.arch ? { arch: meta.arch } : {}),
      ...(meta?.ok && meta.vocab ? { vocabCount: meta.vocab } : {}),
      needsFile: true,
      auto: false,
      available,
      ...(reasonCode ? { reasonCode } : {}),
      ...(reason ? { reason } : {}),
    };
    if (!available) {
      return {
        ok: false,
        code: reasonCode ?? 'draft-unusable',
        error: reason ?? 'this drafter cannot run',
        candidate,
      };
    }
    const problems = llamaDraftProblems({ specType: kind, draftModel: filePath }, modelPath);
    if (problems.length > 0) {
      return {
        ok: false,
        code: 'draft-unusable',
        error: problems[0],
        candidate,
      };
    }
    return {
      ok: true,
      patch: { specType: kind, draftModel: abs, extraSpecTypes: null },
      candidate,
    };
  },
  recommendLaunch: (input: EngineRecommendInput): EngineLaunchRecommendation => {
    const headroom = input.mode === 'balanced';
    const isCpu = input.backend === 'cpu' || !input.vramMb || input.vramMb <= 0;
    const basePlanInput = {
      sizeBytes: input.sizeBytes,
      meta: input.meta,
      ...(input.vramMb != null ? { vramMb: input.vramMb } : {}),
      ramBytes: input.ramBytes,
      backend: input.backend,
      headroom,
    };
    const ctxQ8 = autoCtx({ ...basePlanInput, kvElemBytes: KV_ELEM_Q8_0 });
    const planQ8 = planPlacement({ ...basePlanInput, ctx: ctxQ8, kvElemBytes: KV_ELEM_Q8_0 });

    let kvCacheQ8 = true;
    let ctx = ctxQ8;
    let chosenPlan = planQ8;
    if (!isCpu && input.mode === 'performance') {
      const planFp16 = planPlacement({ ...basePlanInput, ctx: ctxQ8, kvElemBytes: 2 });
      const vramCap = planFp16.vramTotalBytes * 0.9;
      if (planFp16.fullGpu && !planFp16.diskStreamed && planFp16.vramBytes <= vramCap) {
        kvCacheQ8 = false;
        chosenPlan = planFp16;
      }
    }

    const existing = normalizeLlamaProfile(input.profile);
    const prev = existing.ok ? existing.profile : {};
    const profile: Record<string, unknown> = {
      flashAttn: true,
    };
    if (prev.mmproj && prev.mmproj !== 'off') {
      profile.mmproj = prev.mmproj;
    }
    const baseName = path.basename(input.modelPath);
    if (/(?:^|[-_.])(r1|qwq|qwen3|thinking|think|gpt-oss|reason)(?:[-_.]|$)/i.test(baseName)) {
      profile.reasoning = true;
    }
    if (isCpu || !chosenPlan.fullGpu) {
      const logical = os.cpus().length || 4;
      const optimalThreads = Math.max(1, Math.min(16, Math.floor(logical / 2) || 1));
      profile.threads = optimalThreads;
    }
    // Preserve an explicitly configured drafter or auto-detect tight-VRAM draft KV compression.
    if (prev.draftModel && prev.specType && prev.specType !== 'off') {
      profile.specType = prev.specType;
      profile.draftModel = prev.draftModel;
      if (!isCpu && chosenPlan.vramTotalBytes > 0 && chosenPlan.vramBytes / chosenPlan.vramTotalBytes > 0.72) {
        profile.draftCacheQ8 = true;
      }
    } else if (input.draftMatch) {
      const autoDraft = resolveLlamaDraft({}, input.draftMatch);
      if (autoDraft.draftModel && llamaDraftProblems(autoDraft, input.modelPath).length === 0) {
        if (!isCpu && chosenPlan.vramTotalBytes > 0 && chosenPlan.vramBytes / chosenPlan.vramTotalBytes > 0.72) {
          profile.draftCacheQ8 = true;
        }
      }
    }

    const ctxLabel = ctx >= 1024 ? `${Math.round(ctx / 1024)}K` : String(ctx);
    const placementZh = isCpu
      ? `CPU 推理`
      : chosenPlan.fullGpu
        ? `全 GPU 卸载`
        : `混合卸载 (${chosenPlan.gpuLayers}/${chosenPlan.layers} 层)`;
    const placementEn = isCpu
      ? `CPU inference`
      : chosenPlan.fullGpu
        ? `Full GPU offload`
        : `Hybrid offload (${chosenPlan.gpuLayers}/${chosenPlan.layers} layers)`;
    const extrasZh: string[] = [placementZh, `${ctxLabel} 上下文`, kvCacheQ8 ? 'Q8 KV 缓存' : 'FP16 KV 缓存', 'Flash Attention'];
    const extrasEn: string[] = [placementEn, `${ctxLabel} ctx`, kvCacheQ8 ? 'Q8 KV cache' : 'FP16 KV cache', 'Flash Attention'];
    if (profile.threads) {
      extrasZh.push(`${profile.threads} 线程`);
      extrasEn.push(`${profile.threads} threads`);
    }
    if (profile.reasoning) {
      extrasZh.push('推理标签解析');
      extrasEn.push('Reasoning parser');
    }

    return {
      options: {
        ctx,
        ngl: -1,
        kvCacheQ8,
        headroom,
        extraArgs: [],
      },
      profile,
      summary: {
        'zh-CN': extrasZh.join(' · '),
        'en-US': extrasEn.join(' · '),
      },
    };
  },
  spawnPlan: async (facts) => {
    const normalized = normalizeLlamaProfile(facts.profile);
    if (!normalized.ok) return { error: normalized.error };
    // Auto resolves from the model's draftMatch (runner stamps it on facts).
    const resolved = resolveLlamaDraft(normalized.profile, facts.draftMatch);
    const draft = llamaDraftArgs(resolved);
    if (!draft.ok) return { error: draft.error };
    // A draft that is gone, or trained for another tokenizer, is refused HERE
    // with both sides named — llama.cpp's own load error names neither file.
    const problems = llamaDraftProblems(resolved, facts.modelPath);
    if (problems.length > 0) return { error: problems[0] };
    // Auto resolves from the model's projector match; a stored path wins. A
    // file the operator picked but deleted is named HERE, before llama.cpp
    // answers with an init error that mentions neither the repository nor why.
    const mmproj = resolveLlamaProjector(normalized.profile, facts.projectorMatch, facts.engineId);
    if (mmproj) {
      let onDisk = false;
      try {
        onDisk = fs.statSync(mmproj).isFile();
      } catch {
        // fall through to the error
      }
      if (!onDisk) return { error: `the vision projector is not on disk: ${mmproj}` };
    }
    // Same rule for adapters: a LoRA deleted from the models tree is named
    // HERE, not by llama-server's "failed to load lora" after the weights spent
    // a minute loading.
    for (const lora of facts.loras ?? []) {
      if (!fs.existsSync(lora)) return { error: `a LoRA adapter is not on disk: ${lora}` };
    }
    // A control vector is not fatal when missing (llama-server would just log
    // "no valid control vector files passed" and serve unsteered), which is
    // exactly why the launch names it instead of letting the operator believe
    // the vector is in effect.
    for (const control of facts.controls ?? []) {
      if (!fs.existsSync(control)) return { error: `a control vector is not on disk: ${control}` };
    }
    const spec: EngineSpawnSpec = {
      key: facts.runId,
      cmd: facts.binary,
      args: llamaServerArgs(
        {
          port: facts.port,
          host: facts.host,
          ctx: facts.ctx,
          ngl: facts.ngl,
          ...(facts.servedName ? { servedName: facts.servedName } : {}),
          profile: normalized.profile,
          options: facts.options,
          ...(draft.args.length > 0 ? { draftArgs: draft.args } : {}),
          ...(mmproj ? { mmproj } : {}),
          ...(facts.loras && facts.loras.length > 0 ? { loras: facts.loras } : {}),
          ...(facts.controls && facts.controls.length > 0 ? { controls: facts.controls } : {}),
        },
        facts.modelPath,
      ),
      cwd: path.dirname(facts.binary),
      aux: false,
    };
    return [spec];
  },
};

/** Directory a llama.cpp binary's runtime DLLs live in. */
export function llamacppCwd(binary: string): string {
  return path.dirname(binary);
}
