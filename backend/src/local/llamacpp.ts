/**
 * llama.cpp runtime — the reference implementation of `EngineRuntime`.
 *
 * llama-server is the permissive engine: any GGUF, gateway-owned placement
 * (`-ngl N` is literally the plan made literal), and every shared run control
 * maps onto a flag. It therefore declares `placement: 'gateway'` and one spawn spec.
 * The only profile it keeps is the draft choice: `--spec-type` plus, for a
 * `draft-*` type, `--spec-draft-model`. The list is what build b12728's
 * `--help` prints. `draft-dspine` is not in that list.
 */
import path from 'node:path';
import type { EngineFieldOption, EngineSpawnSpec, EngineProfileSpec, EngineRuntime } from './engine-runtime.js';

/** The run-option slice llama.cpp's argv reads. */
export interface LlamaRunOptionsLike {
  flashAttn: boolean;
  kvCacheQ8: boolean;
  reasoning: boolean;
  threads: number;
  extraArgs: string[];
}

export interface LlamaLaunchFacts {
  port: number;
  host: string;
  ctx: number;
  ngl: number;
  /** The model's registered name (ADR-0044 §7) — served as `--alias`. */
  servedName?: string;
  options: LlamaRunOptionsLike;
  /** Already validated (`llamaDraftArgs`). Empty when the draft is off. */
  draftArgs?: string[];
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
  if (run.options.flashAttn) args.push('--flash-attn', 'on');
  if (run.options.kvCacheQ8) args.push('--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0');
  if (run.options.reasoning) args.push('--jinja', '--reasoning-format', 'auto');
  if (run.options.threads > 0) args.push('-t', String(run.options.threads));
  if (run.draftArgs) args.push(...run.draftArgs);
  args.push(...run.options.extraArgs);
  return args;
}

/** `--spec-type` values this build accepts, minus `none`.
 *  Names match llama.cpp's speculative doc. A separate GGUF is required for
 *  every drafter except MTP (heads inside the main file) and n-gram.
 *  `draft-dspine` is not in this build.
 *  The empty profile choice is AUTO (resolved at launch from `draftMatch`);
 *  explicit `off` disables drafting — same shape as Strata's `drafting`. */
export const LLAMA_SPEC_TYPES: ReadonlyArray<{ value: string; label: string; labelKey?: string; needsModel: boolean }> = [
  { value: 'draft-simple', label: 'draft-simple', labelKey: 'localModels.runSpecDraftSimple', needsModel: true },
  { value: 'draft-eagle3', label: 'EAGLE-3', needsModel: true },
  { value: 'draft-mtp', label: 'MTP', needsModel: false },
  { value: 'draft-dflash', label: 'DFlash', needsModel: true },
  { value: 'draft-dflash2', label: 'DFlash2', needsModel: true },
  { value: 'draft-dspark', label: 'DSpark', needsModel: true },
  { value: 'draft-lilicorr', label: 'LiliCorr', needsModel: true },
  { value: 'ngram-simple', label: 'ngram-simple', labelKey: 'localModels.runSpecNgramSimple', needsModel: false },
  { value: 'ngram-cache', label: 'ngram-cache', labelKey: 'localModels.runSpecNgramCache', needsModel: false },
  { value: 'ngram-map-k', label: 'ngram-map-k', labelKey: 'localModels.runSpecNgramMapK', needsModel: false },
  { value: 'ngram-map-k4v', label: 'ngram-map-k4v', labelKey: 'localModels.runSpecNgramMapK4v', needsModel: false },
  { value: 'ngram-mod', label: 'ngram-mod', labelKey: 'localModels.runSpecNgramMod', needsModel: false },
];

const LLAMA_SPEC_VALUES: ReadonlySet<string> = new Set(LLAMA_SPEC_TYPES.map((row) => row.value));

/** Trained drafters first, then MTP. Never n-gram (small gain, not a default). */
export const LLAMA_AUTO_PRIORITY: readonly string[] = [
  'draft-dflash2',
  'draft-eagle3',
  'draft-dflash',
  'draft-dspark',
  'draft-lilicorr',
  'draft-simple',
  'draft-mtp',
];

export interface LlamaProfile {
  /** Absent = auto. `off` = none. Otherwise a `--spec-type` value. */
  specType?: string;
  draftModel?: string;
}

/** The draftMatch slice auto reads — kept local so this file does not import
 *  `draft-match.ts` (that module imports `LLAMA_SPEC_TYPES` from here). */
export interface LlamaDraftMatchSlice {
  choices: Record<string, string[]>;
  files: Record<string, string>;
}

function llamaStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeLlamaProfile(raw: unknown): { ok: true; profile: LlamaProfile } | { ok: false; code: string; error: string } {
  if (raw === undefined || raw === null) return { ok: true, profile: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'profile-invalid', error: 'llama.cpp profile must be an object' };
  }
  const src = raw as Record<string, unknown>;
  const profile: LlamaProfile = {};
  const specType = llamaStr(src.specType);
  if (specType === 'off' || (specType && LLAMA_SPEC_VALUES.has(specType))) profile.specType = specType;
  const draftModel = llamaStr(src.draftModel);
  if (draftModel) profile.draftModel = draftModel;
  return { ok: true, profile };
}

/** What llama.cpp auto will launch, or null when drafting stays off. */
export function pickLlamaAutoDraft(match: LlamaDraftMatchSlice): { specType: string; draftModel?: string } | null {
  const choices = new Set(match.choices.llamacpp ?? []);
  for (const kind of LLAMA_AUTO_PRIORITY) {
    if (!choices.has(kind)) continue;
    const row = LLAMA_SPEC_TYPES.find((item) => item.value === kind);
    if (!row) continue;
    if (row.needsModel) {
      const file = match.files[kind];
      if (!file) continue;
      return { specType: kind, draftModel: file };
    }
    return { specType: kind };
  }
  return null;
}

/** Absent `specType` = auto; `off` = none; anything else is forced. */
export function resolveLlamaDraft(
  profile: LlamaProfile,
  match?: LlamaDraftMatchSlice | null,
): LlamaProfile {
  if (profile.specType === 'off') return {};
  if (profile.specType) {
    return {
      specType: profile.specType,
      ...(profile.draftModel ? { draftModel: profile.draftModel } : {}),
    };
  }
  if (!match) return {};
  const picked = pickLlamaAutoDraft(match);
  if (!picked) return {};
  return {
    specType: picked.specType,
    ...(picked.draftModel
      ? { draftModel: picked.draftModel }
      : profile.draftModel
        ? { draftModel: profile.draftModel }
        : {}),
  };
}

/** Flags for one draft choice. A `draft-*` type with no file is a launch error.
 *  Call after `resolveLlamaDraft` so auto/`off` are already collapsed. */
export function llamaDraftArgs(profile: LlamaProfile): { ok: true; args: string[] } | { ok: false; error: string } {
  if (!profile.specType || profile.specType === 'off') return { ok: true, args: [] };
  const row = LLAMA_SPEC_TYPES.find((item) => item.value === profile.specType);
  if (!row) return { ok: true, args: [] };
  if (row.needsModel && !profile.draftModel) {
    return { ok: false, error: `spec-type ${row.value} needs a draft GGUF (the draft-model path)` };
  }
  const args = ['--spec-type', row.value];
  if (row.needsModel && profile.draftModel) args.push('-md', profile.draftModel);
  return { ok: true, args };
}

const LLAMA_PROFILE: EngineProfileSpec = {
  intro: 'localModels.llamacppProfileIntro',
  groups: [{
    id: 'draft',
    label: 'localModels.runSpec',
    fields: [
      {
        key: 'specType',
        label: 'localModels.runSpec',
        hint: 'localModels.runSpecLlamaHint',
        kind: 'select',
        // The run page owns the draft select (it is where the paired draft GGUF
        // is picked alongside it); the drawer must not paint a second copy.
        runPageOwned: true,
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
    ],
  }],
  normalize: (raw) => normalizeLlamaProfile(raw),
  paths: (raw) => {
    const profile = normalizeLlamaProfile(raw);
    if (!profile.ok || !profile.profile.draftModel) return [];
    if (profile.profile.specType === 'off' || !profile.profile.specType) return [];
    const row = LLAMA_SPEC_TYPES.find((item) => item.value === profile.profile.specType);
    return row?.needsModel ? [profile.profile.draftModel] : [];
  },
  describe: () => ({ argv: [], features: [] }),
};

export const LLAMACPP_RUNTIME: EngineRuntime = {
  // The layer planner computes the split; `-ngl` is how it is handed over.
  placement: 'gateway',
  accepts: { ngl: true, threads: true, flashAttn: true, kv: true, reasoning: true, spec: true, vision: false },
  profile: LLAMA_PROFILE,
  serves: ({ modelPath }) => (
    modelPath.toLowerCase().endsWith('.gguf')
      ? { serves: true, family: true }
      : { serves: false, reason: 'llama.cpp loads GGUF checkpoints; this file is not one, so this engine cannot serve it' }
  ),
  spawnPlan: async (facts) => {
    const normalized = normalizeLlamaProfile(facts.profile);
    if (!normalized.ok) return { error: normalized.error };
    // Auto resolves from the model's draftMatch (runner stamps it on facts).
    const resolved = resolveLlamaDraft(normalized.profile, facts.draftMatch);
    const draft = llamaDraftArgs(resolved);
    if (!draft.ok) return { error: draft.error };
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
          options: facts.options,
          ...(draft.args.length > 0 ? { draftArgs: draft.args } : {}),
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
