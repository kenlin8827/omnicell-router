/**
 * Which drafters a local model can actually run (ADR-0045).
 *
 * The run console hides the rest. A candidate is "usable" only from facts on
 * this machine: an installed build advertises the type, and a file exists where
 * the type needs one. Candidates come from three places — the model's own MTP
 * heads (built-in), the engine's own file-free modes such as n-gram (engine),
 * and actual GGUFs beside the target, in the shared `drafts/` folder, or
 * shipped with the installed model (artifact). The picker offers exactly those;
 * the old static type list is a label table, not an option list.
 *
 * Nothing is downloaded here. `choices`/`files` stay as the derived
 * engine-agnostic view auto and older records read; `candidates` is the rich
 * list the console renders.
 */
import { launchableEngines } from './engines.js';


import fs from 'node:fs';
import path from 'node:path';
import type { GgufMeta } from './gguf.js';
import type { EngineDraftChoice, EngineProjectorSource } from './engine-runtime.js';
import { DRAFT_HINT, draftKindOf } from './draft-kind.js';
import { draftVocabMismatch, LLAMA_AUTO_PRIORITY, LLAMA_SPEC_TYPES } from './llamacpp.js';

export { draftKindOf } from './draft-kind.js';

/** Auto may pick this kind. The pairing scan clears a kind whose file is
 *  known to use another tokenizer, so this is also the set that gate covers. */
export function isAutoDraftKind(kind: string | null | undefined): boolean {
  return kind != null && LLAMA_AUTO_PRIORITY.includes(kind);
}

export type DraftCandidateSource = 'builtin' | 'engine' | 'artifact';

/** One option the console may offer for a model. */
export interface DraftCandidate {
  /** Stable select value: `builtin:mtp`, `engine:ngram-simple`, `artifact:<path>`. */
  id: string;
  source: DraftCandidateSource;
  /** The engine's `--spec-type` value (or another engine's drafting mode). */
  kind: string;
  label?: string;
  labelKey?: string;
  /** Absolute path of the artefact this candidate launches, when it has one. */
  filePath?: string;
  filename?: string;
  size?: number;
  /** The type requires a separate file (`draft-eagle3`), unlike MTP/ngram. */
  needsFile: boolean;
  /** Auto may choose this candidate (a known tokenizer mismatch clears it). */
  auto: boolean;
  /** The build advertises the type, its file (when needed) is on disk, and a
   *  known tokenizer mismatch does not rule it out. */
  available: boolean;
  /** i18n-ready code: `unsupported-by-build`, `missing-file`. */
  reasonCode?: string;
  /** English fallback for logs/tests; the console maps `reasonCode`. */
  reason?: string;
}

/** Schema of the pairing scan. Bump when a scan's ANSWER SET widens (an engine
 *  hook starts naming artefacts it used to omit): a stored row below this
 *  version is re-paired once — the same rule `META_SCAN_VERSION` applies to
 *  model meta — or the cached pairing keeps the old, narrower answer. v2: the
 *  strata engine's `draftChoices` answers a shape family's pinned MTP sidecar. */
export const DRAFT_SCAN_VERSION = 2;

export interface DraftMatch {
  at: number;
  /** The scan schema that produced this pairing (`DRAFT_SCAN_VERSION`). */
  scan: number;
  /** Every option per engine, in Auto priority order. */
  candidates: Record<string, DraftCandidate[]>;
  /** Usable kind values per engine; derived from `candidates`. `off` and the
   *  empty placeholder stay available even when a list is empty. */
  choices: Record<string, string[]>;
  /** First usable draft GGUF per kind; derived from `candidates`. */
  files: Record<string, string>;
}

/** Where a projector candidate came from (`model` = shipped with the weights,
 *  `catalog` = an engine's pin/role file, `scan` = found on disk). */
export type ProjectorSource = EngineProjectorSource;

/** One projector file an engine can read for a model. */
export interface ProjectorCandidate {
  /** Stable select value: `projector:<absolute path>`. */
  id: string;
  source: ProjectorSource;
  filePath: string;
  filename: string;
  size?: number;
  /** The file is on disk. A missing catalog pin stays listed so the operator
   *  sees what the engine would pair and can fetch it. */
  available: boolean;
  reasonCode?: 'missing-file';
}

export interface ProjectorMatch {
  at: number;
  /** Every projector an engine can read for this model, best first. */
  candidates: Record<string, ProjectorCandidate[]>;
}

const QUANT = /^(q\d.*|iq\d.*|gguf|imatrix|hf|of|\d{4,})$/;
/** Parameter-count tokens (`7b`, `32b`, `70b`). When BOTH names advertise one,
 *  they must agree — otherwise same-family different-size pairs
 *  (`…-7B-Instruct` ↔ `…-32B-eagle3`) share enough brand tokens to clear the
 *  threshold and Auto launches `-md` with the wrong draft. */
const SIZE = /^\d+b$/;

function tokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 2 && !QUANT.test(token));
}

function shared(a: string[], b: string[]): number {
  const have = new Set(a);
  let n = 0;
  for (const token of b) if (have.has(token)) n += 1;
  return n;
}

function sizeTokens(list: string[]): string[] {
  return list.filter((token) => SIZE.test(token));
}

/** True when at least one side has no size token, or they share one. */
function sizesAgree(a: string[], b: string[]): boolean {
  const mine = sizeTokens(a);
  const theirs = sizeTokens(b);
  if (mine.length === 0 || theirs.length === 0) return true;
  const have = new Set(mine);
  return theirs.some((token) => have.has(token));
}

function specRow(kind: string) {
  return LLAMA_SPEC_TYPES.find((row) => row.value === kind);
}

function fileFacts(filePath: string): { exists: boolean; size?: number } {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? { exists: true, size: stat.size } : { exists: false };
  } catch {
    return { exists: false };
  }
}

function artifactCandidate(kind: string, filePath: string, supported: boolean): DraftCandidate {
  const row = specRow(kind);
  const facts = fileFacts(filePath);
  const available = supported && facts.exists;
  return {
    id: `artifact:${filePath}`,
    source: 'artifact',
    kind,
    ...(row?.label ? { label: row.label } : {}),
    ...(row?.labelKey ? { labelKey: row.labelKey } : {}),
    filePath,
    filename: path.basename(filePath),
    ...(facts.size !== undefined ? { size: facts.size } : {}),
    needsFile: true,
    auto: LLAMA_AUTO_PRIORITY.includes(kind),
    available,
    ...(!supported
      ? { reasonCode: 'unsupported-by-build', reason: `this llama.cpp build does not advertise ${kind}` }
      : !facts.exists
        ? { reasonCode: 'missing-file', reason: 'the drafter file is not on disk' }
        : {}),
  };
}

function builtinCandidate(kind: string, supported: boolean): DraftCandidate {
  const row = specRow(kind);
  return {
    id: `builtin:${kind}`,
    source: 'builtin',
    kind,
    ...(row?.label ? { label: row.label } : {}),
    ...(row?.labelKey ? { labelKey: row.labelKey } : {}),
    needsFile: false,
    auto: true,
    available: supported,
    ...(!supported
      ? { reasonCode: 'unsupported-by-build', reason: `this llama.cpp build does not advertise ${kind}` }
      : {}),
  };
}

function engineCandidate(kind: string): DraftCandidate {
  const row = specRow(kind);
  return {
    id: `engine:${kind}`,
    source: 'engine',
    kind,
    ...(row?.label ? { label: row.label } : {}),
    ...(row?.labelKey ? { labelKey: row.labelKey } : {}),
    needsFile: false,
    auto: false,
    available: true,
  };
}

/** One engine-declared choice: a file-free mode (a `builtin`/`engine` row) or
 *  an external draft artefact the engine proved on disk (an `artifact` row). */
function engineChoiceCandidate(choice: EngineDraftChoice): DraftCandidate {
  const source = choice.source ?? (choice.filePath ? 'artifact' : 'engine');
  if (!choice.filePath) {
    return {
      ...engineCandidate(choice.value),
      id: `${source}:${choice.value}`,
      source,
      ...(!choice.label ? {} : { label: choice.label }),
      // A head INSIDE the weights (llama.cpp's MTP, PolyStrata's own draft
      // layer) is something Auto may pick; an engine-owned mode is the
      // engine's own resolution and is never auto-picked here.
      auto: source === 'builtin',
    };
  }
  const abs = path.resolve(choice.filePath);
  const facts = fileFacts(abs);
  return {
    id: `${source}:${abs}`,
    source,
    kind: choice.value,
    ...(choice.label ? { label: choice.label } : {}),
    filePath: abs,
    filename: path.basename(abs),
    ...(facts.size !== undefined ? { size: facts.size } : {}),
    needsFile: true,
    auto: false,
    available: facts.exists,
    ...(facts.exists ? {} : { reasonCode: 'missing-file', reason: 'the draft file is not on disk' }),
  };
}
/** Drafter-looking GGUFs in ONE directory, minus the target and the registry. */
function scanDraftDir(
  dir: string,
  self: string,
  registered: ReadonlySet<string>,
  limit: number,
): Array<{ filePath: string; filename: string }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ filePath: string; filename: string }> = [];
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.gguf')) continue;
    const abs = path.resolve(dir, entry.name);
    if (abs === self || registered.has(abs)) continue;
    if (!DRAFT_HINT.test(entry.name)) continue;
    out.push({ filePath: abs, filename: entry.name });
  }
  return out;
}

/**
 * Every drafter candidate for one target: the files beside it plus the shared
 * `drafts/` folders the caller names (ADR-0045 — `<modelsRoot>/drafts`).
 *
 * The pairing scan used to see only the installation registry, so a draft head
 * dropped next to its target — the normal way a downloaded drafter lands — was
 * invisible until the operator imported it by hand, and Auto silently had
 * nothing to pair. Now operators may also keep drafters in one place instead
 * of beside every target, and a target can live in a folder it shares with
 * nothing.
 *
 * This is a DIRECTORY read, never a download: the library is still the only
 * place a model can be started from, and a candidate is only a name suggestion
 * until `matchDrafts` agrees on tokens and size. Every location is read ONE
 * level deep (a recursive walk of the models root would stat every shard of
 * every install), and the `DRAFT_HINT` name filter keeps the header reads
 * bounded.
 */
export function draftCandidateFiles(
  modelPath: string,
  registered: ReadonlySet<string>,
  opts?: { extraDirs?: readonly string[]; limit?: number },
): Array<{ filePath: string; filename: string }> {
  const limit = opts?.limit ?? 64;
  const self = path.resolve(modelPath);
  const found = scanDraftDir(path.dirname(modelPath), self, registered, limit);
  const seen = new Set(found.map((file) => path.resolve(file.filePath)));
  for (const dir of opts?.extraDirs ?? []) {
    if (found.length >= limit) break;
    for (const file of scanDraftDir(dir, self, registered, limit - found.length)) {
      const abs = path.resolve(file.filePath);
      if (seen.has(abs)) continue;
      seen.add(abs);
      found.push(file);
    }
  }
  return found;
}

export function matchDrafts(input: {
  filename: string;
  /** The model's absolute path, when the caller has one: engine hooks scan
   *  beside the weights, and a bare basename cannot name a directory. */
  modelPath?: string;
  meta: GgufMeta;
  /** Other installed GGUFs. A file is never matched against itself.
   *  `companion` marks a file the installed model ships with (an explicit
   *  download choice): it pairs without the filename heuristic. */
  others: Array<{ filePath: string; filename: string; meta: GgufMeta; kind?: string; companion?: boolean }>;
  /** Pre-resolved drafting artefacts per engine id, for a caller that already
   *  scanned the engine's own disk facts (tests). The engine's `draftChoices`
   *  hook is the production answer; an injected list wins for its engine. */
  artefacts?: Record<string, string[]>;
  /** The installed llama.cpp build's `--spec-type` values. `null`/absent when
   *  no build is installed (the static table is the fallback); an empty array
   *  means the build advertises none. */
  specTypes?: readonly string[] | null;
}): DraftMatch {
  const mine = tokens(`${input.filename} ${input.meta.name ?? ''}`);
  const buildTypes = input.specTypes ?? null;
  const supported = (kind: string): boolean => buildTypes === null || buildTypes.includes(kind);
  const artifacts = new Map<string, DraftCandidate[]>();
  const seen = new Set<string>();

  // Explicit companions first: the operator chose this file for this model,
  // so it does not need to win a filename-token contest.
  for (const other of input.others) {
    const key = path.resolve(other.filePath);
    if (seen.has(key)) continue;
    const kind = other.kind ?? draftKindOf(`${other.filename} ${other.meta.name ?? ''}`);
    if (!kind) continue;
    if (!other.companion) {
      const theirs = tokens(`${other.filename} ${other.meta.name ?? ''}`);
      if (!sizesAgree(mine, theirs)) continue;
      if (shared(mine, theirs) < 2) continue;
    }
    seen.add(key);
    const list = artifacts.get(kind) ?? [];
    const candidate = artifactCandidate(kind, other.filePath, supported(kind));
    // A known tokenizer mismatch is decisive: llama.cpp refuses the pair at
    // load, so Auto must not pick it and the picker must not offer it as
    // runnable. Unknown vocab is never a mismatch; a stored choice still goes
    // to the launch preflight, which names both counts.
    const mismatch = candidate.available && candidate.auto
      ? draftVocabMismatch(other.meta.vocab, input.meta.vocab)
      : null;
    if (mismatch) {
      candidate.auto = false;
      candidate.available = false;
      candidate.reasonCode = 'vocabulary-mismatch';
      candidate.reason = mismatch;
    }
    list.push(candidate);
    artifacts.set(kind, list);
  }

  const candidates: DraftCandidate[] = [];
  const pushKind = (kind: string): void => {
    if (kind === 'draft-mtp' && input.meta.hasNextn) {
      candidates.push(builtinCandidate(kind, supported(kind)));
    } else if (kind.startsWith('ngram-')) {
      // File-free and engine-owned: only a build that advertises it gets an
      // option at all. Listing the variants a build lacks would be the old
      // preset-the-table bug this scan exists to remove.
      if (supported(kind)) candidates.push(engineCandidate(kind));
      return;
    }
    for (const candidate of artifacts.get(kind) ?? []) candidates.push(candidate);
  };

  // Auto priority first, so the derived `files` map and the candidates list
  // both put the same first file in front.
  for (const kind of LLAMA_AUTO_PRIORITY) pushKind(kind);
  for (const kind of artifacts.keys()) {
    if (!LLAMA_AUTO_PRIORITY.includes(kind)) pushKind(kind);
  }
  for (const row of LLAMA_SPEC_TYPES) {
    if (row.value.startsWith('ngram-')) pushKind(row.value);
  }

  const all: Record<string, DraftCandidate[]> = { llamacpp: candidates };
  for (const engine of launchableEngines()) {
    if (engine.id === 'llamacpp') continue; // assembled above
    // The engine's own hook answers from ITS disk facts when the engine is
    // loaded; an injected artefact list stands in for a caller that knows
    // the facts better (tests). Either presence registers the key even when
    // the answer is empty — the picker reads `choices.<engine>` as "this
    // engine offers drafting" and an absent key would hide the select.
    const extra = input.artefacts?.[engine.id]
      ?? engine.runtime?.draftChoices?.({ filePath: input.modelPath ?? input.filename, meta: input.meta });
    if (engine.runtime?.draftChoices || input.artefacts) {
      all[engine.id] = (extra ?? []).map((choice) =>
        typeof choice === 'string' ? engineCandidate(choice) : engineChoiceCandidate(choice),
      );
    }
  }

  const choices: Record<string, string[]> = {};
  const files: Record<string, string> = {};
  for (const [engineId, list] of Object.entries(all)) {
    choices[engineId] = [...new Set(list.filter((candidate) => candidate.available).map((candidate) => candidate.kind))];
    for (const candidate of list) {
      if (candidate.available && candidate.filePath && !files[candidate.kind]) files[candidate.kind] = candidate.filePath;
    }
  }

  return { at: Date.now(), scan: DRAFT_SCAN_VERSION, candidates: all, choices, files };
}

export function matchDraftsOnDisk(input: {
  filename: string;
  modelPath?: string;
  meta: GgufMeta;
  others: Array<{ filePath: string; filename: string; meta: GgufMeta; kind?: string; companion?: boolean }>;
  specTypes?: readonly string[] | null;
}): DraftMatch {
  return matchDrafts(input);
}

/**
 * The projector scan for ONE model: ask every engine that declares projector
 * support which files THIS model's layout can read. An engine answers from disk
 * facts (its own companions, a catalog pin/role, the `mmproj-*.gguf` scan), so
 * a shape pack never sees a GGUF projector it cannot load. Core only records
 * existence; the launch still resolves through the engine's own precedence.
 */
export function matchProjectors(input: {
  /** Absolute path of the installed weights. */
  filePath: string;
  meta: GgufMeta | null;
  /** Absolute paths of projector companions the model shipped with. */
  companions: readonly string[];
  /** The gateway's models root, for an engine that scans catalog folders. */
  modelsRoot?: string;
}): ProjectorMatch {
  const candidates: Record<string, ProjectorCandidate[]> = {};
  for (const engine of launchableEngines()) {
    const hook = engine.runtime?.projectorChoices;
    if (!hook) continue;
    const seen = new Set<string>();
    const list: ProjectorCandidate[] = [];
    for (const choice of hook(input)) {
      const abs = path.resolve(choice.filePath);
      if (seen.has(abs)) continue;
      seen.add(abs);
      const facts = fileFacts(abs);
      list.push({
        id: `projector:${abs}`,
        source: choice.source,
        filePath: abs,
        filename: path.basename(abs),
        ...(facts.size !== undefined ? { size: facts.size } : {}),
        available: facts.exists,
        ...(facts.exists ? {} : { reasonCode: 'missing-file' as const }),
      });
    }
    candidates[engine.id] = list;
  }
  return { at: Date.now(), candidates };
}

/**
 * Inspect an operator-picked file for the run page's custom path. Pure facts:
 * the name announces a type, the build must advertise it, and the file must
 * exist. Vocabulary validation stays in `llamaDraftProblems` at plan time.
 */
export function inspectDraftCandidate(input: {
  filePath: string;
  specTypes?: readonly string[] | null;
}): DraftCandidate {
  const kind = draftKindOf(path.basename(input.filePath)) ?? 'draft-simple';
  const buildTypes = input.specTypes ?? null;
  const supported = buildTypes === null || buildTypes.includes(kind);
  return artifactCandidate(kind, input.filePath, supported);
}

/**
 * Is a STORED llama.cpp draft choice still usable?
 *
 * `choices` above answers "what is on disk", which is what the picker OFFERS —
 * not what the profile may keep. The two are different questions, and conflating
 * them silently erased the operator's choice: the spec select offers every type
 * this build knows, so picking EAGLE-3 and pointing it at a draft GGUF kept
 * outside the models root (a shared drafts folder, a hand-typed path) is a
 * legitimate setup. Any later re-scan — which every unrelated download triggers —
 * then deleted `specType` because no matching file was installed, and the next
 * launch quietly stopped drafting. Found by reading the prune against the
 * dropdown; ADR-0045 already says Detect "does not remove a choice".
 *
 * Usable therefore means: a type THIS BUILD offers, and a file where the type
 * needs one. Whether that file exists is the launcher's check (`llamaDraftArgs`
 * refuses by name), not a scan's.
 */
export function llamaDraftChoiceUsable(specType: unknown, draftModel: unknown): boolean {
  if (typeof specType !== 'string' || specType.trim() === '') return true;
  if (specType === 'off') return true;
  const row = LLAMA_SPEC_TYPES.find((item) => item.value === specType);
  if (!row) return false; // a flag this build dropped (e.g. a retired draft type)
  if (!row.needsModel) return true; // MTP is valid with no file (heads inside the model); n-gram needs none
  return typeof draftModel === 'string' && draftModel.trim().length > 0;
}
