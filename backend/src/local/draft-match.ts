/**
 * Which drafters a local model can actually run (ADR-0045).
 *
 * The run console hides the rest. A choice is "usable" only from facts on
 * this machine: n-gram needs nothing, MTP needs `nextn` metadata in the
 * file, a named drafter (EAGLE-3, DFlash, …) needs another installed GGUF
 * whose name shares the target's, and Strata's MTP / DFlash2 need the
 * artefact already under the gateway data directory. Nothing is downloaded
 * here.
 *
 * llama.cpp's empty profile is AUTO (same shape as Strata's absent
 * `drafting`): see `pickLlamaAutoDraft` / `resolveLlamaDraft` in
 * `llamacpp.ts`. Explicit `off` disables drafting. Auto never picks n-gram.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { GgufMeta } from './gguf.js';
import { LLAMA_SPEC_TYPES } from './llamacpp.js';
import { STRATA_FAMILY_ARCHES, strataDataDir } from './strata/index.js';

export interface DraftMatch {
  at: number;
  /** Usable select values per engine. `off` and the empty placeholder stay
   *  available even when a list is empty. */
  choices: Record<string, string[]>;
  /** Paired draft GGUF for a llama.cpp type, when one installed file matched. */
  files: Record<string, string>;
}

const NGRAM = LLAMA_SPEC_TYPES.filter((row) => row.value.startsWith('ngram-')).map((row) => row.value);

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

/** The llama.cpp spec type a draft file's name announces, if any. */
export function draftKindOf(text: string): string | null {
  const name = text.toLowerCase();
  if (name.includes('eagle3') || name.includes('eagle-3')) return 'draft-eagle3';
  if (name.includes('lilicorr')) return 'draft-lilicorr';
  if (name.includes('dspark')) return 'draft-dspark';
  if (name.includes('dflash2') || name.includes('dflash-2')) return 'draft-dflash2';
  if (name.includes('dflash')) return 'draft-dflash';
  // A separately exported MTP head (`…-mtp.gguf`, `…-MTP-head.gguf`). The
  // token is delimited so a model whose NAME merely contains "mtp"-like text
  // (`Next`) does not match; the delimiters also keep `nextn` out.
  if (/(^|[^a-z0-9])mtp([^a-z0-9]|$)/.test(name)) return 'draft-mtp';
  return null;
}

/** Filenames that can plausibly BE a drafter. A models folder can hold dozens
 *  of GGUFs; reading every header to find one draft head is I/O the run page
 *  would pay for on every install and every Detect. */
const DRAFT_HINT = /eagle|dflash|dspark|lilicorr|mtp|draft|speculator|head/i;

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

function strataArtefacts(): { dflash2: boolean; mtp: boolean } {
  const data = strataDataDir();
  let dflash2 = false;
  try {
    dflash2 = fs.readdirSync(path.join(data, 'dflash2')).some((name) => name.endsWith('.pack'));
  } catch {
    dflash2 = false;
  }
  const rt = path.join(data, 'mtp', 'rt');
  const mtp = fs.existsSync(path.join(rt, 'experts.bin')) || fs.existsSync(path.join(rt, 'dense.bin'));
  return { dflash2, mtp };
}

export function matchDrafts(input: {
  filename: string;
  meta: GgufMeta;
  /** Other installed GGUFs. A file is never matched against itself. */
  others: Array<{ filePath: string; filename: string; meta: GgufMeta }>;
  strata?: { dflash2: boolean; mtp: boolean };
}): DraftMatch {
  const mine = tokens(`${input.filename} ${input.meta.name ?? ''}`);
  const llama = new Set<string>(NGRAM);
  const files: Record<string, string> = {};
  if (input.meta.hasNextn) llama.add('draft-mtp');

  for (const other of input.others) {
    const kind = draftKindOf(`${other.filename} ${other.meta.name ?? ''}`);
    if (!kind) continue;
    const theirs = tokens(`${other.filename} ${other.meta.name ?? ''}`);
    if (!sizesAgree(mine, theirs)) continue;
    if (shared(mine, theirs) < 2) continue;
    llama.add(kind);
    if (!files[kind]) files[kind] = other.filePath;
  }

  const strataChoices: string[] = [];
  const artefacts = input.strata ?? { dflash2: false, mtp: false };
  if (input.meta.arch && STRATA_FAMILY_ARCHES.has(input.meta.arch)) {
    if (artefacts.dflash2) strataChoices.push('dflash2');
    if (artefacts.mtp) strataChoices.push('mtp');
  }

  return {
    at: Date.now(),
    choices: { llamacpp: [...llama], strata: strataChoices },
    files,
  };
}

/** Disk check for the Strata artefacts. Tests pass `strata` in and skip this. */
export function matchDraftsOnDisk(input: {
  filename: string;
  meta: GgufMeta;
  others: Array<{ filePath: string; filename: string; meta: GgufMeta }>;
}): DraftMatch {
  return matchDrafts({ ...input, strata: strataArtefacts() });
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

/** Is a stored Strata drafting mode still one this engine accepts? The artefact
 *  a mode needs is reported by the verdict (`buildable` / `preparable`), and a
 *  typed `mtp` path is honoured by `findMtp`, so presence on disk is NOT the
 *  test — the vocabulary is. */
export function strataDraftingUsable(mode: unknown): boolean {
  return mode === undefined || mode === 'mtp' || mode === 'dflash2' || mode === 'off';
}
