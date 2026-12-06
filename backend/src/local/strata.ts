/**
 * Strata runtime — `EngineRuntime` + the run-config generator (ADR-0045, §7–§8).
 *
 * Three facts shape this file.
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
 *    checkout next to a model file is not an install and is never consulted:
 *    `<ocrHome>/strata/runtime` is the control bundle (`serve/server.py` plus
 *    the Python it ships), `<ocrHome>/strata/data` holds `packs/`, `models/`
 *    and `mtp/`, and the `strata.exe` that runs is the one this gateway
 *    installed. The model file stays wherever the registry put it. Pack
 *    matching is still by the model's folder name, under OUR data directory —
 *    a guess that silently picks the wrong pack would load the wrong weights.
 *
 * Consequences the rest of the gateway reads off this module:
 *   - `serves()` is TRUE whenever the layout resolves: there is no operator
 *     setup step left to gate on, so a supported model is never shown as
 *     "needs setup" again.
 *   - `placement: 'engine'` — the engine's `--expert-cache` owns the split.
 *   - `accepts`: no `-ngl`, no `--threads`, no `--kv` — the config owns them.
 *   - `resolveCtx` honours the requested ctx, because the config is ours now.
 *   - NO vision leg: `server.py` starts the encoder from the config's `vision`
 *     block. A gateway-spawned `strata-vision.exe` on a port could never be
 *     used — that binary speaks `ENC <image> <out>` on stdin.
 *
 * What the profile still carries: the per-launch knobs (`kv`, `maxContext`)
 * and optional `mtp`/`mmproj` overrides for a layout discovery cannot see.
 * Nothing there is required, and an empty profile is the normal case. The
 * pack is NOT among them (§11): it is matched by the model's folder name or
 * built by the gateway, and a match tie is refused, never overridden.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { LOCAL_DEFAULT_CTX } from '../config/defaults.js';
import { CTX_LADDER } from './plan.js';
import { readGgufMeta } from './gguf.js';
import { hfEndpoint } from './hf.js';
import { resourceEnv, resourcePlan, resourceReserves, type ResourcePlan } from './resources.js';
import { readLocalModelSettings, resolveHfToken, resolveModelsDir } from './settings.js';
import type { EngineCatalog, EngineCatalogFamily, EngineCatalogLayout, EngineCatalogMachine, EngineCatalogModel, EngineDeclaration, EngineFieldSpec, EngineLeg, EngineProfileSpec, EngineProfileWhere, EngineRuntime, EngineSetupSpec } from './engine-runtime.js';
import { readStrataCatalog } from './strata-catalog.js';

/** `--kv` values this engine accepts (`strata --help`, plan v0.3 P7 + PR #21). */
export type StrataKv = 'int8' | 'fp16' | 'q4_0' | 'k8v4';

/** The engine's own context default when its config names none. */
export const STRATA_DEFAULT_CTX = LOCAL_DEFAULT_CTX;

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
   * right one for a card whose experts mostly stream from RAM (batch slots
   * cost the expert cache ~0.56 GiB VRAM each at 32K, 10-25% per-request
   * speed there — BATCHING.md). The engine clamps to what fits, never
   * refuses; the vendor's recommendation rule lives in ITS setup, so the
   * gateway offers the knob and computes no number of its own.
   */
  parallel?: number;
}

export type StrataProfileResult =
  | { ok: true; profile: StrataProfile }
  | { ok: false; code: string; error: string };

/** A non-empty string, trimmed. */
function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

const KV_VALUES: ReadonlySet<string> = new Set(['int8', 'fp16', 'q4_0', 'k8v4']);

/**
 * Normalise one raw blob. Unknown keys are dropped rather than rejected: a
 * record written by an older build stored `root`/`workspace`/`dataRoot`/
 * `python` (installation facts — engine setup owns them since §10), `pack`
 * (a tie is refused on disk, never overridden — §11) or `config`, and a hard
 * failure there would make an existing model unlaunchable. Those keys are
 * simply ignored here.
 */
export function normalizeStrataProfile(raw: unknown): StrataProfileResult {
  if (raw === undefined || raw === null) return { ok: true, profile: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'profile-invalid', error: 'strata profile must be an object' };
  }
  const src = raw as Record<string, unknown>;
  const profile: StrataProfile = {};
  const mtp = str(src.mtp);
  // `'off'` is the old spec switch, stored on this key before `drafting`
  // existed. Fold it over and drop the sentinel so a later "auto" can stick.
  if (mtp && mtp !== 'off') profile.mtp = mtp;
  const drafting = str(src.drafting);
  if (drafting === 'mtp' || drafting === 'dflash2' || drafting === 'off') profile.drafting = drafting;
  else if (mtp === 'off') profile.drafting = 'off';
  const mmproj = str(src.mmproj);
  if (mmproj) profile.mmproj = mmproj;
  const resourceMode = str(src.resourceMode);
  if (resourceMode === 'work' || resourceMode === 'performance') profile.resourceMode = resourceMode;
  const ctx = Number(src.maxContext);
  if (Number.isFinite(ctx) && ctx >= 256) profile.maxContext = Math.floor(ctx);
  const kv = str(src.kv);
  if (kv && KV_VALUES.has(kv)) profile.kv = kv as StrataKv;
  const parallel = Number(src.parallel);
  if (Number.isInteger(parallel) && parallel >= 2 && parallel <= 8) profile.parallel = parallel;
  return { ok: true, profile };
}

/** Typed view of a stored blob, or null when it is not a usable profile. */
function asProfile(raw: unknown): StrataProfile | null {
  const normalized = normalizeStrataProfile(raw);
  return normalized.ok ? normalized.profile : null;
}

/* ------------------------------------------------------------------------- *
 * Layout discovery — the model path is the anchor
 * ------------------------------------------------------------------------- */

/**
 * How a model's family reaches this engine, as the engine's catalog declares it
 * (`EngineCatalogLayout.kind`). The launch argv and the install path are chosen
 * from this — the gateway never names a family.
 */
export type StrataLayoutKind = 'gguf-pack' | 'gguf-inplace' | 'ready-pack';

export interface StrataLayout {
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
  /** `<pack>/tokenizer`, when the pack ships one (it always does in practice). */
  tokenizer?: string;
  /** The MTP draft runtime. */
  mtp?: string;
  /** `expert-profile.bin` — what makes `--expert-cache auto` profile-driven. */
  expertProfile?: string;
  /** The vision projector. */
  mmproj?: string;
  /** The engine build this launch runs. */
  engineExe?: string;
  /** The encoder binary beside `engineExe`, when that build ships one. */
  visionExe?: string;
  /** CUDA runtime dirs the venv provides; the engine's DLL loader needs them. */
  libDirs: string[];
  /** The name the HTTP surface answers as. */
  modelName: string;
}

export type StrataLayoutResult =
  | { ok: true; layout: StrataLayout }
  | { ok: false; missing: string[]; reason: string; buildable?: boolean };

/**
 * The workspace half of the layout — everything except the pack. A build only
 * needs these (the pack is what the build PRODUCES), so this resolution never
 * looks at `packs/`.
 */
interface StrataWorkspaceParts {
  workspace: string;
  entry: string;
  python: string;
  dataRoot: string;
}

function resolveWorkspaceParts(): { ok: true; parts: StrataWorkspaceParts } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const workspace = findWorkspace();
  if (!workspace) missing.push(`serve/server.py in ${strataRuntimeDir()}`);
  // `findWorkspace()` only answers when `serve/server.py` is inside it, so this
  // is a join, never a second check.
  const entry = workspace ? path.join(workspace, SERVE_ENTRY) : undefined;
  const python = workspace ? findPython(workspace) : undefined;
  if (workspace && !python) missing.push(`a Python interpreter for the front-end (${pythonCandidates(workspace)[0]})`);
  const dataRoot = findDataRoot();
  if (!workspace || !entry || !python || !dataRoot) return { ok: false, missing };
  return { ok: true, parts: { workspace, entry, python, dataRoot } };
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Immediate child directories, capped — a scan must not walk a whole drive. */
function childDirs(dir: string, limit: number): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .slice(0, limit)
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

const SERVE_ENTRY = path.join('serve', 'server.py');

function looksLikeWorkspace(dir: string): boolean {
  return isFile(path.join(dir, SERVE_ENTRY));
}

/**
 * Engine-level setup values (ADR-0045 §10): an optional pin on the engines
 * page. A pin that does not look like the thing it names is ignored — a stale
 * path must not hide the directory the gateway owns.
 */
function engineSetup(): Record<string, string> {
  return readLocalModelSettings().engineSetup?.strata ?? {};
}

/** The control bundle: `serve/server.py` and the Python that runs it. */
export function strataRuntimeDir(): string {
  return path.join(getOcrHomeDir(), 'strata', 'runtime');
}

/** The interpreter the control bundle runs with: a setup pin, else the bundle's own. */
export function strataPython(): string | undefined {
  return findPython(strataControlRoot());
}

/** The control bundle that actually holds `strata_cli`. A setup pin wins when
 *  it looks like a workspace; otherwise the gateway's runtime directory. */
export function strataControlRoot(): string {
  return findWorkspace() ?? strataRuntimeDir();
}

/** `packs/`, `models/`, `mtp/`. Created on demand — this directory is ours. */
export function strataDataDir(): string {
  const dir = path.join(getOcrHomeDir(), 'strata', 'data');
  fs.mkdirSync(path.join(dir, 'packs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
  return dir;
}

/** Test seam: the catalog read executes the installed bundle, which a sandbox
 *  does not have. Tests inject the family table they want to exercise instead
 *  of shipping a fake Python tree (same pattern as the runner's dep seam). */
let catalogOverride: EngineCatalog | null | undefined;
export function setStrataCatalogForTests(catalog: EngineCatalog | null | undefined): void {
  catalogOverride = catalog;
}

/** The engine's own model catalog, read from the installed control bundle.
 *  `machine` lets the vendor's own fit rules project VRAM use for this host. */
export function strataCatalog(machine?: EngineCatalogMachine): EngineCatalog | null {
  if (catalogOverride !== undefined) return catalogOverride;
  return readStrataCatalog({ root: strataControlRoot(), python: strataPython(), ...(machine ? { machine } : {}) });
}

/**
 * The catalog family a model file belongs to.
 *
 * The PINNED FILE NAME is the first answer: the vendor's table says exactly which
 * bytes it pinned, so a match is evidence. When the name does not match (the
 * operator renamed the file, or imported their own copy) the ARCHITECTURE decides
 * — that is the vendor's OWN rule ("strata switches to it from the file's
 * architecture"), and it matters because the two layouts launch differently:
 * without it a renamed qwen35moe file would fall back to `gguf-pack` and get
 * packed by `iq_pack.py`, which that family has no use for.
 */
export function catalogFamilyFor(modelPath: string, archHint?: string): EngineCatalogFamily | undefined {
  const catalog = strataCatalog();
  const families = catalog?.families ?? [];
  const name = path.basename(modelPath).toLowerCase();
  for (const family of families) {
    for (const model of family.models) {
      if (model.files.some((file) => path.basename(file.path).toLowerCase() === name)) return family;
    }
  }
  if (!modelPath.toLowerCase().endsWith('.gguf')) return undefined;
  // `archHint` is the caller's already-parsed header (the serve gate has one):
  // re-reading it here meant one extra file open per model on every console
  // list, for an answer the caller already held.
  const arch = archHint ?? readGgufMeta(modelPath).arch;
  if (!arch) return undefined;
  return families.find((family) => family.layout.kind === 'gguf-inplace' && family.layout.arch === arch);
}

/**
 * The role files of a ready-made pack, read off the catalog entry the engine
 * pinned. The repository IS the launch layout — every file keeps its repo path
 * (`pack/…`, `ple-fp8.gguf`, …) — so the anchor's own relative path locates
 * its siblings: the repo root is the anchor minus that path, and each role's
 * file is the root plus the entry's own path. Nothing is guessed from names,
 * and a missing role is named rather than left to fail at engine start.
 *
 * The projector is the entry's own too: a ready pack keeps Qwen's vision tower
 * unquantized, so it reads pictures through the SAME pinned `mmproj` every
 * Flash-Next model uses. Resolving it here means an install is never silently
 * text-only, and a machine with several such models can never pair the wrong
 * projector (they are byte-identical today, but that is a coincidence, not a
 * contract).
 */
function readyRolePaths(
  family: EngineCatalogFamily,
  modelPath: string,
): { ok: true; repoRoot: string; pack: string; dense: string; ple: string; embd?: string; mmproj?: string } | { ok: false; missing: string[] } {
  const normalized = modelPath.replace(/\\/g, '/');
  let entry: EngineCatalogModel | undefined;
  let anchorPath = '';
  for (const model of family.models) {
    const hit = model.files.find((file) => {
      const rel = file.path.replace(/\\/g, '/');
      return normalized.toLowerCase().endsWith(`/${rel.toLowerCase()}`);
    });
    if (hit) {
      entry = model;
      anchorPath = hit.path.replace(/\\/g, '/');
      break;
    }
  }
  if (!entry) {
    return { ok: false, missing: [`this file's pinned entry in ${family.title}'s catalog`] };
  }
  const repoRoot = normalized.slice(0, normalized.length - anchorPath.length - 1);
  const at = (role: string): string | undefined => {
    const file = entry.files.find((row) => row.role === role);
    return file ? path.join(repoRoot, ...file.path.replace(/\\/g, '/').split('/')) : undefined;
  };
  // The pack folder is the directory holding the entry's `index.txt` (the
  // vendor's own `ready_paths` anchors on exactly that name); a repository
  // that names no index is not a ready pack, whatever its roles say.
  const index = entry.files.find((file) => file.role === 'pack' && path.basename(file.path).toLowerCase() === 'index.txt');
  const pack = index ? path.dirname(path.join(repoRoot, ...index.path.replace(/\\/g, '/').split('/'))) : undefined;
  const dense = at('dense');
  const ple = at('ple');
  const embd = at('embd');
  const pinnedMmproj = entry.mmproj
    ? path.join(repoRoot, ...entry.mmproj.path.replace(/\\/g, '/').split('/'))
    : undefined;
  const missing: string[] = [];
  if (!pack || !looksLikePack(pack)) missing.push(`the complete pack folder (${family.title}: pack/index.txt + native_experts.txt)`);
  if (!dense || !isFile(dense)) missing.push('the dense GGUF (role dense)');
  if (!ple || !isFile(ple)) missing.push('the n-gram PLE table (role ple)');
  if (embd && !isFile(embd)) missing.push('the token embedding GGUF (role embd)');
  if (missing.length > 0 || !pack || !dense || !ple) return { ok: false, missing };
  return {
    ok: true,
    repoRoot,
    pack,
    dense,
    ple,
    ...(embd ? { embd } : {}),
    ...(pinnedMmproj && isFile(pinnedMmproj) ? { mmproj: pinnedMmproj } : {}),
  };
}

/** The front-end. A setup pin wins when it really holds `serve/server.py`;
 *  otherwise the gateway's own runtime directory. A checkout beside a model
 *  file is not a candidate (ADR-0045 §13). */
function findWorkspace(): string | undefined {
  const explicit = engineSetup().workspace;
  if (explicit && looksLikeWorkspace(explicit)) return explicit;
  const ours = strataRuntimeDir();
  return looksLikeWorkspace(ours) ? ours : undefined;
}

/** A data root is the directory carrying both `packs/` and `models/`. */
function looksLikeDataRoot(dir: string): boolean {
  return isDir(path.join(dir, 'packs')) && isDir(path.join(dir, 'models'));
}

function findDataRoot(): string {
  const explicit = engineSetup().dataRoot;
  if (explicit && looksLikeDataRoot(explicit)) return explicit;
  return strataDataDir();
}

/** The front-end's engine family (`drafting.hardware_for`). The planner says
 *  `rocm` for an HIP install; the front-end's name for that family is `hip`.
 *  An unknown family is omitted so detection is left unchanged. */
function strataDraftBackend(backend: string): 'cuda' | 'hip' | 'sycl' | 'metal' | undefined {
  if (backend === 'cuda' || backend === 'sycl' || backend === 'metal') return backend;
  if (backend === 'rocm' || backend === 'hip') return 'hip';
  return undefined;
}

/** The engine's own words: a directory with `native_experts.txt` is a native
 *  IQ pack, and that pack will not start without `--spec`. */
function nativeIqPack(dir: string): boolean {
  return isFile(path.join(dir, 'native_experts.txt'));
}

/**
 * A pack is a directory the packer FINISHED: the weights or index beside
 * `native_experts.txt`, the completion marker `iq_pack.py` publishes LAST
 * ("a pack without it is not finished"). Requiring the marker is what makes a
 * build interruptible: a half-written pack (an interrupted gateway build, a
 * Ctrl-C'd manual one) never matches, so the engine can never load a
 * truncated weight set and fail 40 GB into the read.
 */
function looksLikePack(dir: string): boolean {
  return (
    isDir(dir) &&
    (isFile(path.join(dir, 'dense.bin')) || isFile(path.join(dir, 'index.txt'))) &&
    isFile(path.join(dir, 'native_experts.txt'))
  );
}

function tokensOf(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((token) => token.length > 0 && !/^\d+$/.test(token) && token !== 'gguf');
}

/**
 * Match a pack to a model. Exact name match first (`abl-IQ2_XS` → `abl-iq2_xs`,
 * the vendor's own convention), then shared non-numeric tokens. A tie is
 * reported, never broken arbitrarily: loading the wrong pack would run the
 * wrong weights and look like a model bug.
 */
export function matchPack(packsDir: string, modelPath: string): { pack?: string; ambiguous?: string[] } {
  const modelDir = packFolderName(modelPath);
  const modelFile = path.basename(modelPath).replace(/\.gguf$/i, '').toLowerCase();
  const direct = path.join(packsDir, modelDir);
  if (looksLikePack(direct)) return { pack: direct };
  const directFile = path.join(packsDir, modelFile);
  if (looksLikePack(directFile)) return { pack: directFile };

  const wanted = new Set([...tokensOf(modelDir), ...tokensOf(modelFile)]);
  const scored = childDirs(packsDir, 64)
    .filter(looksLikePack)
    .map((dir) => {
      const name = path.basename(dir).toLowerCase();
      const score = tokensOf(name).filter((token) => wanted.has(token)).length;
      return { dir, name, score };
    })
    .filter((row) => row.score >= 2)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return {};
  if (scored.length > 1 && scored[0].score === scored[1].score) {
    return { ambiguous: scored.filter((row) => row.score === scored[0].score).map((row) => row.dir) };
  }
  return { pack: scored[0].dir };
}

/** The drafter the generated config names. Absent on the profile is `auto`. */
function draftingOf(profile: StrataProfile): 'auto' | 'mtp' | 'dflash2' | 'off' {
  return profile.drafting ?? 'auto';
}

/**
 * The `--mtp N` depth an in-place family launches with, or undefined for none.
 *
 * An own-path family drafts from the MTP block INSIDE its own file, so the depth
 * is the catalog's declaration — except when the operator turned drafting off:
 * the spec switch answers the same question, and leaving the depth in place
 * would keep the engine drafting after "off". Exported because that rule is the
 * one thing about this layout an operator can observe.
 */
export function inplaceMtpDrafts(
  layout: EngineCatalogLayout,
  drafting: 'auto' | 'mtp' | 'dflash2' | 'off',
): number | undefined {
  if (layout.kind !== 'gguf-inplace') return undefined;
  if (drafting === 'off') return undefined;
  return layout.mtp;
}

/** The MTP draft runtime: the directory `--mtp` accepts. DFlash2 and off do
 *  not take that folder; the front-end strips `--mtp` for those modes. */
function findMtp(dataRoot: string, profile: StrataProfile): string | undefined {
  const drafting = draftingOf(profile);
  if (drafting === 'off' || drafting === 'dflash2') return undefined;
  if (profile.mtp && isDir(profile.mtp)) return profile.mtp;
  const rt = path.join(dataRoot, 'mtp', 'rt');
  if (isFile(path.join(rt, 'experts.bin')) || isFile(path.join(rt, 'dense.bin'))) return rt;
  return undefined;
}

/** The vision projector: one `mmproj-*.gguf` beside the model folders. The
 *  profile's `'off'` sentinel (the console's vision switch) skips the leg. */
function findMmproj(dataRoot: string, profile: StrataProfile, modelPath: string): string | undefined {
  if (profile.mmproj === 'off') return undefined;
  if (profile.mmproj && isFile(profile.mmproj)) return profile.mmproj;
  const dirs = [path.join(dataRoot, 'models'), path.dirname(modelPath)];
  // A catalog download lands under `<modelsRoot>/<owner>/<repo>/<file>` (the
  // vendor's own `<owner>--<repo>` layout, one level apart), so the projector
  // it fetches is a SIBLING directory of the model's — never the same folder.
  // Without this scan a downloaded projector is invisible to discovery.
  const modelsRoot = resolveModelsDir().dir;
  for (const owner of childDirs(modelsRoot, 32)) {
    dirs.push(...childDirs(owner, 32));
  }
  const candidates: string[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (/^mmproj.*\.gguf$/i.test(name)) candidates.push(path.join(dir, name));
    }
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const wanted = new Set(tokensOf(path.basename(modelPath)));
  const scored = candidates
    .map((file) => ({ file, score: tokensOf(path.basename(file)).filter((token) => wanted.has(token)).length }))
    .sort((a, b) => b.score - a.score);
  return scored[0].file;
}

/** The `bin` dirs under the runtime's `nvidia` packages — the engine's DLLs.
 *  The control bundle installs them into its own Python; a `.venv` is the
 *  older layout of the same directory. */
function findLibDirs(workspace: string): string[] {
  const sitePackages: string[] = [];
  const roots = [
    path.join(workspace, 'python', 'Lib', 'site-packages'),
    path.join(workspace, '.venv', 'Lib', 'site-packages'),
  ];
  for (const dir of roots) {
    if (isDir(dir)) sitePackages.push(dir);
  }
  for (const lib of [path.join(workspace, 'python', 'lib'), path.join(workspace, '.venv', 'lib')]) {
    for (const dir of childDirs(lib, 8)) {
      const candidate = path.join(dir, 'site-packages');
      if (isDir(candidate)) sitePackages.push(candidate);
    }
  }
  const out: string[] = [];
  for (const base of sitePackages) {
    for (const pkg of childDirs(path.join(base, 'nvidia'), 16)) {
      const bin = path.join(pkg, 'bin');
      if (isDir(bin)) out.push(bin);
    }
  }
  return out;
}

/** Interpreters the control bundle ships, then a venv in the same directory. */
function pythonCandidates(workspace: string): string[] {
  return process.platform === 'win32'
    ? [path.join(workspace, 'python', 'python.exe'), path.join(workspace, '.venv', 'Scripts', 'python.exe')]
    : [
        path.join(workspace, 'python', 'bin', 'python3'),
        path.join(workspace, 'python', 'bin', 'python'),
        path.join(workspace, '.venv', 'bin', 'python3'),
        path.join(workspace, '.venv', 'bin', 'python'),
      ];
}

function findPython(workspace: string): string | undefined {
  const explicit = engineSetup().python;
  const candidates = explicit ? [explicit, ...pythonCandidates(workspace)] : pythonCandidates(workspace);
  return candidates.find((candidate) => isFile(candidate));
}

/** Resolve every artefact one launch needs. The owned data directory is created
 *  if it is missing; everything else is a read. */
export function resolveStrataLayout(input: {
  modelPath: string;
  profile?: unknown;
  /** The engine binary this gateway installed. It is the exe that runs. */
  binary?: string;
  /** The GGUF architecture, when the caller already parsed it. Without it the
   *  family falls back to reading the header again — one file open per call, and
   *  the serve gate calls this for every model on every console list. */
  arch?: string;
}): StrataLayoutResult {
  const profile = asProfile(input.profile) ?? {};
  const parts = resolveWorkspaceParts();
  if (!parts.ok) {
    return {
      ok: false,
      missing: parts.missing,
      reason: `Strata's run config is generated here, but its inputs are missing: ${parts.missing.join('; ')}.`,
    };
  }
  const { workspace, entry, python, dataRoot } = parts.parts;

  const family = catalogFamilyFor(input.modelPath, input.arch);
  const kind = family?.layout.kind ?? 'gguf-pack';

  // A ready-made pack IS the engine's internal format: nothing is built, the
  // repository's own layout is the launch layout, and the four roles are named
  // on the engine's command line separately. Resolving it here (rather than a
  // refusal) is the whole point: the files are pinned, so their presence is
  // the assertion that this model was installed the vendor's way.
  if (kind === 'ready-pack' && family) {
    const roles = readyRolePaths(family, input.modelPath);
    if (!roles.ok) {
      return {
        ok: false,
        missing: roles.missing,
        reason: `This family ships as a ready-made Strata pack; its role files are incomplete at ${path.dirname(input.modelPath)}: ${roles.missing.join('; ')}.`,
      };
    }
    const mtp = findMtp(dataRoot, profile);
    // The family's own pinned projector wins; the generic scan is the fallback
    // for a family whose catalog names none.
    const mmproj = profile.mmproj === 'off' ? undefined : (roles.mmproj ?? findMmproj(dataRoot, profile, input.modelPath));
    // The vendor's own argv ALWAYS names an expert profile (`config_for`:
    // `--expert-profile … --expert-cache auto`), ready-made packs included —
    // without it `--expert-cache auto` has no profile to drive.
    const expertProfile = workspaceExpertProfile(workspace);
    const engineExe = input.binary;
    const visionExe = engineExe
      ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
      : undefined;
    const readyTokenizer = path.join(roles.pack, 'tokenizer');
    const layout: StrataLayout = {
      workspace,
      entry,
      python,
      dataRoot,
      pack: roles.pack,
      modelName: path.basename(roles.repoRoot).toLowerCase(),
      libDirs: findLibDirs(workspace),
      // Named only when it really ships: the profile's `paths()` is the launch
      // precondition check, so an unconditional value here would turn a pack
      // without a tokenizer folder into a false "profile points at missing
      // paths" refusal (the engine's own default covers that case).
      ...(isDir(readyTokenizer) ? { tokenizer: readyTokenizer } : {}),
      ready: { dense: roles.dense, ple: roles.ple, ...(roles.embd ? { embd: roles.embd } : {}) },
      ...(mtp ? { mtp } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(expertProfile ? { expertProfile } : {}),
      ...(engineExe ? { engineExe } : {}),
      ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
    };
    return { ok: true, layout };
  }
  // A GGUF the engine reads IN PLACE is launched from the FILE, and the only
  // thing prepared for it is its tokenizer (the vendor's own own-path install
  // runs `strata_tokenizer.py` and writes no weights). Requiring a pack here
  // would refuse a family the engine runs natively — the mistake this branch
  // exists to undo.
  if (kind === 'gguf-inplace') {
    const packDir = strataPackTarget(dataRoot, input.modelPath);
    const tokenizer = path.join(packDir, 'tokenizer');
    // The vendor's tool writes vocab.json FIRST and then the rest, so a run
    // interrupted after the first write leaves a directory its own presence gate
    // would accept while the engine still lacks merges/types. All four are what
    // one complete run produces (chat_template.jinja is conditional, so it is
    // not required), and requiring them is what makes "prepared" mean prepared.
    const parts = ['vocab.json', 'merges.txt', 'token_type.json', 'tokenizer.json'];
    const absent = parts.filter((name) => !isFile(path.join(tokenizer, name)));
    if (absent.length > 0) {
      const tokenizerTool = path.join(workspace, 'tools', 'strata_tokenizer.py');
      return {
        ok: false,
        missing: [`the tokenizer prepared from this GGUF (packs/<model>/tokenizer: ${absent.join(', ')})`],
        ...(isFile(tokenizerTool) ? { buildable: true } : {}),
        reason: `This model runs on Strata's own engine path (no pack), and its tokenizer is incomplete in ${tokenizer}: ${absent.join(', ')}.`,
      };
    }
    const mtp = findMtp(dataRoot, profile);
    const mmproj = findMmproj(dataRoot, profile, input.modelPath);
    const engineExe = input.binary;
    const visionExe = engineExe
      ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
      : undefined;
    const layout: StrataLayout = {
      workspace,
      entry,
      python,
      dataRoot,
      pack: packDir,
      modelName: path.basename(packDir).toLowerCase(),
      libDirs: findLibDirs(workspace),
      tokenizer,
      ...(mtp ? { mtp } : {}),
      ...(mmproj ? { mmproj } : {}),
      ...(engineExe ? { engineExe } : {}),
      ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
    };
    return { ok: true, layout };
  }

  // The pack is ALWAYS the matcher's answer — there is no profile override.
  // A tie is refused below and the operator breaks it on disk (rename or
  // remove the stray candidate), never in a form (ADR-0045 §11): a field that
  // exists only for the once-ever collision reads as "you must configure the
  // pack" to everyone else.
  const matched = matchPack(path.join(dataRoot, 'packs'), input.modelPath);
  const pack = matched.pack;
  const ambiguity = matched.ambiguous;
  if (!pack) {
    const missing = [
      ambiguity
        ? `a single pack for this model (candidates: ${ambiguity.map((dir) => path.basename(dir)).join(', ')} — rename or remove all but the one built from this model)`
        : 'a built pack for this model (packs/<model>)',
    ];
    // The pack is the ONE input the gateway can produce itself — but only when
    // the workspace it builds from resolves whole and the packer is there. A
    // tie is an operator decision, never a build trigger: building would
    // publish under the exact-match name and silently pick a winner.
    const packer = path.join(workspace, 'tools', 'iq_pack.py');
    const buildable = !ambiguity && isFile(packer);
    return {
      ok: false,
      missing,
      ...(buildable ? { buildable: true } : {}),
      reason: `Strata's run config is generated here, but its inputs are missing: ${missing.join('; ')}. Packs live under ${dataRoot}.`,
    };
  }

  const mtp = findMtp(dataRoot, profile);
  const mmproj = findMmproj(dataRoot, profile, input.modelPath);
  // The exe is the one this gateway installed. A binary sitting inside the
  // runtime tree is not a second engine and is never preferred (ADR-0045 §13).
  const engineExe = input.binary;
  const visionExe = engineExe
    ? path.join(path.dirname(engineExe), process.platform === 'win32' ? 'strata-vision.exe' : 'strata-vision')
    : undefined;
  const tokenizer = path.join(pack, 'tokenizer');
  // The engine's catalog names a per-family expert profile (the Coder keeps
  // half of each layer's experts). It is a workspace artefact, and the family's
  // own key is what selects it — `data/expert-profile.bin` stays the fallback.
  const familyProfile = family?.layout.kind === 'gguf-pack' ? family.layout.packProfile : undefined;
  const expertProfile = workspaceExpertProfile(workspace, familyProfile);

  const layout: StrataLayout = {
    workspace,
    entry,
    python,
    dataRoot,
    pack,
    modelName: path.basename(pack).toLowerCase(),
    libDirs: findLibDirs(workspace),
    // `tokenizer` is declared only when the pack actually ships one: the
    // profile's `paths()` gates a launch, so naming a folder that a legacy or
    // third-party pack never wrote would refuse a model that used to start
    // (the engine's own default resolves `<pack>/tokenizer`).
    ...(isDir(tokenizer) ? { tokenizer } : {}),
    ...(mtp ? { mtp } : {}),
    ...(expertProfile ? { expertProfile } : {}),
    ...(mmproj ? { mmproj } : {}),
    ...(engineExe ? { engineExe } : {}),
    ...(visionExe && isFile(visionExe) ? { visionExe } : {}),
  };
  return { ok: true, layout };
}

/* ------------------------------------------------------------------------- *
 * The generated run config
 * ------------------------------------------------------------------------- */

/**
 * The engine argv one launch passes (`strata-*.json`'s `args`, built here).
 * `layout.pack` is the prepared directory either way, but only a PACKED model is
 * launched with `--pack` and a shard as its `--native`: a family on the engine's
 * own path is read from the GGUF itself (the vendor's `install_own_path` writes
 * `--native <gguf> --mtp N` and no `--pack`), and a ready-made pack names its
 * dense / PLE / embedding files by ROLE (the vendor's `ready` branch). The argv
 * is therefore chosen from the family's layout, never from one fixed template.
 */
export function strataEngineArgs(input: {
  layout: StrataLayout;
  modelPath: string;
  ctx: number;
  kv: StrataKv;
  /** How this model's family reaches the engine (catalog `layout.kind`). */
  kind?: StrataLayoutKind;
  /** `--mtp N` for an in-place family: the vendor's own drafting depth. */
  mtpDrafts?: number;
  /** `--vram-reserve-mib` from the console's resource switch (resources.ts). */
  reserveMib?: number;
  extraArgs?: string[];
}): string[] {
  const { layout, modelPath, ctx, kv } = input;
  const inplace = input.kind === 'gguf-inplace';
  const ready = input.kind === 'ready-pack' ? layout.ready : undefined;
  const args = ready
    ? [
        '--pack', layout.pack,
        '--native', ready.dense,
        // The dense GGUF is ONE shard despite its name: without this the engine
        // looks for a second shard beside it (the vendor's own comment).
        '--native-dense-gguf', ready.dense,
        '--ple-gguf', ready.ple,
        ...(ready.embd ? ['--embd-gguf', ready.embd] : []),
      ]
    : inplace
      ? ['--native', modelPath, '--prefill', 'auto']
      : ['--pack', layout.pack, '--native', modelPath, '--ple-gguf', modelPath];
  if (ready || !inplace) {
    if (layout.expertProfile) args.push('--expert-profile', layout.expertProfile);
    args.push('--expert-cache', 'auto', '--prefill', 'auto');
    // `--spec` here is only the floor a native IQ pack refuses to start without
    // (exit 2 when T < 2). The front-end owns the real choice (`drafting` on
    // the config): it picks DFlash2, MTP or none from this GPU, this model and
    // whichever drafter file is actually on disk, and replaces this window
    // when it picks DFlash2. A pack that is not native does not get a window
    // invented here. `--mtp` is the layer, named only when its runtime exists.
    if (nativeIqPack(layout.pack) || layout.mtp) args.push('--spec', '4');
    if (layout.mtp) args.push('--spec-min-p', '0.5', '--mtp', layout.mtp);
  } else if (input.mtpDrafts != null) {
    // Its own path keeps every expert it can on the card and drafts with the
    // block inside the file; there is no pack to give a `--spec` window to.
    args.push('--mtp', String(input.mtpDrafts));
  }
  // No `--pool-workers`: the engine's own default (0) is "every physical core
  // except the host's", which is exactly what a hand-written 15 meant. Pinning
  // a count here would be a machine fact frozen into every launch.
  args.push('--max-context', String(ctx), '--kv', kv);
  // The resource switch: VRAM kept free so the Windows driver never pages the
  // expert cache out to system RAM (below ~1-1.5 GiB free, decode collapses).
  if (input.reserveMib != null) args.push('--vram-reserve-mib', String(input.reserveMib));
  args.push(...(input.extraArgs ?? []));
  return args;
}

/** Where the generated configs live — our home, never inside the vendor tree. */
export function strataConfigDir(): string {
  return path.join(getOcrHomeDir(), 'strata', 'configs');
}

/**
 * Where a gateway-driven build writes the pack (ADR-0045 §9): the exact-name
 * candidate `matchPack` tries first — the model's own folder, lowercased, the
 * vendor's own convention (`abl-IQ2_XS` → `packs/abl-iq2_xs`). Building here
 * means the finished pack resolves with zero configuration, and the packer's
 * completion marker (`native_experts.txt`, published last) keeps a half-built
 * directory invisible to `looksLikePack` until the rename lands.
 */
export function strataPackTarget(dataRoot: string, modelPath: string): string {
  return path.join(dataRoot, 'packs', packFolderName(modelPath));
}

/**
 * The model's own folder name, lowercased — the vendor's pack-folder convention
 * (`abl-IQ2_XS` → `abl-iq2_xs`). A path whose folder component is empty, `.` or
 * `..` (a model file sitting at a drive root, or an operator-imported path like
 * `…/x/../m.gguf`) has no usable name: `path.join(packs, '..')` IS the data
 * root, so the build would pack INTO the directory that holds every pack. The
 * file's stem is the honest fallback, and it never leaves `packs/`.
 */
function packFolderName(modelPath: string): string {
  const dir = path.basename(path.dirname(modelPath)).toLowerCase();
  if (dir && dir !== '.' && dir !== '..') return dir;
  const stem = path.basename(modelPath).replace(/\.gguf$/i, '').toLowerCase();
  return stem || 'model';
}

/** The config path for one (model, ctx) pair — stable, so a re-launch reuses it. */
export function strataConfigPath(layout: StrataLayout, ctx: number): string {
  return path.join(strataConfigDir(), `${layout.modelName}-ctx${ctx}.json`);
}

/**
 * Build the vendor config object. Everything the old console asked for is
 * derived here. `exe` is the engine binary this gateway installed.
 */
export function buildStrataConfig(input: {
  layout: StrataLayout;
  modelPath: string;
  /** The engine binary this gateway installed. */
  engineExe: string;
  ctx: number;
  kv: StrataKv;
  /** The config's `parallel` (2-8); absent = one request at a time. */
  parallel?: number;
  /** The operator-chosen served name (ADR-0044 §7); absent = the pack's name. */
  servedName?: string;
  /** `auto` lets the front-end pick. `mtp` / `dflash2` name that drafter.
   *  `off` is the operator's spec switch. */
  drafting?: 'auto' | 'mtp' | 'dflash2' | 'off';
  /** Planner backend of the installed build (`cuda` / `rocm` / `sycl`). */
  engineBackend?: string;
  /** The console's resource switch, as the numbers it writes (resources.ts). */
  resources?: ResourcePlan | null;
  /** How this model's family reaches the engine (`layout.kind`). An in-place
   *  family is launched from the GGUF and its architecture must be named on the
   *  config — the vendor's own setup writes `arch` for exactly that reason. */
  layoutKind?: StrataLayoutKind;
  /** `arch` for an in-place family (`qwen35moe`). */
  arch?: string;
  /** `--mtp N` for an in-place family. */
  mtpDrafts?: number;
  extraArgs?: string[];
}): Record<string, unknown> {
  const { layout, modelPath } = input;
  const servedName = input.servedName ?? layout.modelName;
  const drafting = input.drafting ?? 'auto';
  const family = input.engineBackend ? strataDraftBackend(input.engineBackend) : undefined;
  const config: Record<string, unknown> = {
    exe: layout.engineExe ?? input.engineExe,
    args: strataEngineArgs({
      layout,
      modelPath,
      ctx: input.ctx,
      kv: input.kv,
      ...(input.layoutKind ? { kind: input.layoutKind } : {}),
      ...(input.mtpDrafts != null ? { mtpDrafts: input.mtpDrafts } : {}),
      ...(input.resources ? { reserveMib: input.resources.reserveMib } : {}),
      extraArgs: input.extraArgs,
    }),
    cwd: layout.workspace,
    model_name: servedName,
    // The front-end reads this at every start and rewrites the drafter flags
    // for this GPU, this file and the drafter packs that exist. Absent, it
    // still defaults to auto; writing it keeps the operator's "off" from
    // being ignored.
    drafting,
    // An in-place family switches the engine's PATH on this key; without it the
    // engine reads a qwen35moe file as Flash-Next and refuses it.
    ...(input.arch ? { arch: input.arch } : {}),
    // Which engine this build is. On a machine with two vendors' cards, the
    // front-end otherwise scores the idle card and picks the drafter for it.
    ...(family ? { backend: family } : {}),
    log: path.join(strataConfigDir(), `${layout.modelName}.log`),
    lib_dirs: layout.libDirs,
  };
  if (drafting === 'off') config.mtp = false;
  // The engine reads `env` from its run config (server.py merges it into the
  // engine's environment), so the RAM-keep figure needs no second file.
  const env = resourceEnv(input.resources ?? null);
  if (Object.keys(env).length > 0) config.env = env;
  // `parallel` is a SERVER-level key: server.py translates it into the
  // engine's `--batch N` itself (and says when the engine clamps it). Writing
  // --batch into args directly would bypass the server's own bookkeeping
  // (#465, parallel_args()).
  if (input.parallel !== undefined) config.parallel = input.parallel;
  if (layout.tokenizer) config.tokenizer = layout.tokenizer;
  // The encoder is `server.py`'s child; without a projector there is no vision
  // block at all, so a text-only model never pays for the encoder.
  if (layout.visionExe && layout.mmproj) {
    config.vision = { exe: layout.visionExe, mmproj: layout.mmproj, model: modelPath };
  }
  return config;
}

/** Write the config and return its path. Errors surface as the launch error. */
export function writeStrataConfig(input: {
  layout: StrataLayout;
  modelPath: string;
  engineExe: string;
  ctx: number;
  kv: StrataKv;
  parallel?: number;
  /** The operator-chosen served name (ADR-0044 §7); absent = the pack's name. */
  servedName?: string;
  drafting?: 'auto' | 'mtp' | 'dflash2' | 'off';
  engineBackend?: string;
  /** The console's resource switch, as the numbers it writes (resources.ts). */
  resources?: ResourcePlan | null;
  /** How this model's family reaches the engine (`layout.kind`). */
  layoutKind?: StrataLayoutKind;
  /** `arch` for an in-place family (`qwen35moe`). */
  arch?: string;
  /** `--mtp N` for an in-place family. */
  mtpDrafts?: number;
  extraArgs?: string[];
}): { ok: true; path: string } | { ok: false; error: string } {
  const target = strataConfigPath(input.layout, input.ctx);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(buildStrataConfig(input), null, 1), 'utf8');
  } catch (err) {
    return { ok: false, error: `cannot write the generated Strata config at ${target}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, path: target };
}

/* ------------------------------------------------------------------------- *
 * Runtime descriptor
 * ------------------------------------------------------------------------- */

/**
 * Architectures Strata's engine serves (its curated MoE families' GGUF arch
 * strings). Strata is family-locked — it does not serve arbitrary GGUF files —
 * so the family gate lives HERE, in the engine's own runtime, never in the
 * header parser or the runner.
 */
export const STRATA_FAMILY_ARCHES: ReadonlySet<string> = new Set([
  // `qwen4exp` is what "Qwen3.8-Flash-Next" MoE checkpoints report in their
  // GGUF header (48 layers / 512 experts in the field), and Strata runs them —
  // the list is evidence-driven, not derived from a family name.
  'qwen3moe',
  'qwen3next',
  'qwen4exp',
  // Qwen3.6-35B-A3B (and Ornith-1.5-35B-A3B, the same architecture): the engine
  // reads these GGUFs on its own path, so the arch is served here as well.
  'qwen35moe',
  'deepseek2',
  'glm4moe',
  'gpt-oss',
]);

const PROFILE_FIELDS: EngineFieldSpec[] = [
  // The same four the run page offers, and the vendor's own list
  // (`drafting.py` MODES): auto / MTP / DFlash2 / off.
  {
    key: 'drafting',
    label: 'localModels.runSpec',
    hint: 'localModels.runSpecHint',
    kind: 'select',
    runPageOwned: true,
    placeholderKey: 'localModels.runSpecAuto',
    options: [
      { value: 'mtp', label: 'MTP' },
      { value: 'dflash2', label: 'DFlash2' },
      { value: 'off', label: 'off', labelKey: 'localModels.runSpecOff' },
    ],
  },
  {
    key: 'mmproj',
    label: 'localModels.strataMmproj',
    hint: 'localModels.strataMmprojHint',
    kind: 'text',
    mono: true,
    picker: 'file',
    runPageOwned: true,
  },
  {
    key: 'kv',
    label: 'localModels.strataKv',
    hint: 'localModels.strataKvHint',
    kind: 'select',
    options: [
      { value: 'int8', label: 'int8' },
      { value: 'fp16', label: 'fp16' },
      { value: 'q4_0', label: 'q4_0' },
      { value: 'k8v4', label: 'k8v4' },
    ],
  },
  {
    key: 'maxContext',
    label: 'localModels.strataMaxContext',
    hint: 'localModels.strataMaxContextHint',
    kind: 'select',
    placeholderKey: 'localModels.runSpecAuto',
    // The same ladder the run page's ctx picker shows — one source, one climb.
    options: CTX_LADDER.map((step) => ({ value: String(step), label: step >= 1024 ? `${Math.round(step / 1024)}K` : String(step) })),
  },
  { key: 'parallel', label: 'localModels.strataParallel', hint: 'localModels.strataParallelHint', kind: 'number', min: 2, max: 8, step: 1, placeholder: '1' },
];

/**
 * What the engines-page card shows when nothing is pinned (ADR-0045 §13).
 * These are the gateway's own directories, whether or not the files are
 * there yet — an empty box that says "auto" hides the path the install uses.
 * Stored overrides are not consulted: the card shows those itself.
 */
function resolveSetupDiscovery(): Record<string, string> {
  const workspace = strataRuntimeDir();
  return {
    workspace,
    dataRoot: path.join(getOcrHomeDir(), 'strata', 'data'),
    python: pythonCandidates(workspace).find(isFile) ?? pythonCandidates(workspace)[0],
  };
}

const SETUP: EngineSetupSpec = {
  intro: 'localModels.strataSetupIntro',
  fields: [
    { key: 'workspace', label: 'localModels.strataWorkspace', hint: 'localModels.strataWorkspaceHint', kind: 'text', mono: true, placeholder: 'auto', picker: 'directory' },
    { key: 'dataRoot', label: 'localModels.strataDataRoot', hint: 'localModels.strataDataRootHint', kind: 'text', mono: true, placeholder: 'auto', picker: 'directory' },
    { key: 'python', label: 'localModels.strataPython', hint: 'localModels.strataPythonHint', kind: 'text', mono: true, placeholder: 'auto', derived: true },
  ],
  resolve: () => resolveSetupDiscovery(),
  normalize: (raw) => {
    if (raw === undefined || raw === null) return { ok: true, setup: {} };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'strata setup must be an object' };
    const src = raw as Record<string, unknown>;
    const setup: Record<string, string> = {};
    for (const key of ['workspace', 'dataRoot', 'python'] as const) {
      const value = str(src[key]);
      if (value) setup[key] = value;
    }
    return { ok: true, setup };
  },
};

/**
 * The engine's own load model for the plan panel's estimate cards (ADR-0045:
 * the console renders the declaration; it never estimates an engine-owned
 * placement itself). The dense half rides the GPU at VRAM bandwidth; one
 * token pulls `expertsUsed / experts` of the expert mass through the pack
 * index at page-cache bandwidth (cold-cache disk reads are the pessimistic
 * tail, not the estimate).
 */
const DENSE_GB_PER_SEC = 250;
const EXPERT_STREAM_GB_PER_SEC = 50;

/** Bytes a launch maps EAGERLY: the pack's dense half and its index. */
function eagerPackBytes(pack: string): number | undefined {
  const dense = path.join(pack, 'dense.bin');
  if (!isFile(dense)) return undefined;
  let total = fs.statSync(dense).size;
  const index = path.join(pack, 'index.txt');
  if (isFile(index)) total += fs.statSync(index).size;
  return total;
}

/** The estimate half of the declaration, from facts the caller resolved. */
function estimateStrataRun(layout: StrataLayout, where: EngineProfileWhere): Pick<EngineDeclaration, 'estTokPerSec' | 'firstLoadBytes'> {
  const eager = eagerPackBytes(layout.pack);
  if (eager == null) return {};
  const experts = where.meta?.experts ?? 0;
  const used = where.meta?.expertsUsed ?? 0;
  const total = where.sizeBytes ?? 0;
  if (experts <= 0 || used <= 0 || total <= eager) return { firstLoadBytes: eager };
  const expertBytesPerToken = (total - eager) * Math.min(1, used / experts);
  const secondsPerToken = eager / 1e9 / DENSE_GB_PER_SEC + expertBytesPerToken / 1e9 / EXPERT_STREAM_GB_PER_SEC;
  return { estTokPerSec: Math.max(1, Math.round(1 / Math.max(1e-6, secondsPerToken))), firstLoadBytes: eager };
}

const PROFILE: EngineProfileSpec = {
  intro: 'localModels.strataProfileIntro',
  // No core group: there is nothing to fill in. The rows below are OVERRIDES
  // for a workspace the layout cannot infer, and an empty record is normal.
  groups: [{ id: 'advanced', label: 'localModels.strataSectionAdvanced', fields: [...PROFILE_FIELDS] }],
  normalize: (raw) => normalizeStrataProfile(raw),
  paths: (raw, modelPath) => {
    const resolved = resolveStrataLayout({ modelPath, profile: raw });
    if (!resolved.ok) return [];
    const { layout } = resolved;
    return [
      layout.workspace,
      layout.entry,
      layout.python,
      layout.pack,
      ...(layout.ready ? [layout.ready.dense, layout.ready.ple, ...(layout.ready.embd ? [layout.ready.embd] : [])] : []),
      ...(layout.engineExe ? [layout.engineExe] : []),
      ...(layout.tokenizer ? [layout.tokenizer] : []),
      ...(layout.mtp ? [layout.mtp] : []),
      ...(layout.expertProfile ? [layout.expertProfile] : []),
      ...(layout.mmproj ? [layout.mmproj] : []),
    ];
  },
  describe: (raw, ctx, _kvCacheQ8, where) => {
    if (!where?.modelPath) return { argv: [], features: [] };
    const resolved = resolveStrataLayout({ modelPath: where.modelPath, profile: raw, ...(where.binary ? { binary: where.binary } : {}) });
    if (!resolved.ok) return { argv: [], features: [] };
    const { layout } = resolved;
    // ONE line: the process the gateway actually spawns. The engine argv
    // (--pack/--native/--max-context) lives INSIDE the generated config — the
    // operator never typed it and never will, so echoing it here would dress a
    // derived fact up as a knob (and duplicate what the config filename already
    // says: pack name + ctx). The curious open the JSON; the chips carry the
    // capability readout.
    const parallel = (asProfile(raw) ?? {}).parallel ?? 1;
    // The resource switch's numbers are a launch fact the operator should see
    // next to MTP/Vision — the plan panel is where a switch and its effect meet.
    const reserves = resourceReserves({ vramMb: where.vramMb });
    const reserve = where.headroom === false ? reserves.performance : reserves.work;
    return {
      argv: [`--engine strata --config ${strataConfigPath(layout, ctx)}`],
      features: [
        { label: 'MTP', on: !!layout.mtp },
        { label: 'PLE', on: true },
        { label: 'Vision', on: !!(layout.visionExe && layout.mmproj) },
        { label: `VRAM −${reserve} MiB`, on: true },
        // One-at-a-time is the default and says nothing; a batch the operator
        // asked for is a fact worth seeing next to MTP/Vision.
        ...(parallel >= 2 ? [{ label: `Parallel ×${parallel}`, on: true }] : []),
      ],
      ...estimateStrataRun(layout, where),
    };
  },
  // The HTTP surface answers as the pack's name — the same string the generated
  // config's `model_name` carries, so a client and the console never disagree.
  servedName: (raw, where) => {
    if (!where?.modelPath) return undefined;
    const resolved = resolveStrataLayout({ modelPath: where.modelPath, profile: raw, ...(where.binary ? { binary: where.binary } : {}) });
    return resolved.ok ? resolved.layout.modelName : undefined;
  },
};

/**
 * Cheap disk probe (no directory scans): does the draft layer exist NOW? Used
 * by the model store to re-derive a cached `preparable` verdict — the layer can
 * appear without the gateway (the vendor's own installer, a copied folder), and
 * a stale `true` would keep offering a build that answers `nothing-to-do`.
 */
export function strataDraftLayerPresent(profile: unknown): boolean {
  return Boolean(findMtp(findDataRoot(), asProfile(profile) ?? {}));
}

/**
 * The expert HOTNESS profile a launch names. The vendor's own argv always
 * carries one (`--expert-profile … --expert-cache auto`, for ready-made packs
 * too — without it `auto` has no profile to drive); a family may pin its own
 * (the Coder keeps half of each layer's experts), and the workspace's generic
 * `data/expert-profile.bin` is the fallback.
 */
function workspaceExpertProfile(workspace: string, familyProfile?: string): string | undefined {
  const specific = familyProfile ? path.join(workspace, 'data', familyProfile) : undefined;
  if (specific && isFile(specific)) return specific;
  const generic = path.join(workspace, 'data', 'expert-profile.bin');
  return isFile(generic) ? generic : undefined;
}

/**
 * The MTP draft layer is missing AND this workspace can build it.
 *
 * Only the Qwen3.8-Flash-Next families take it: the vendor's own comment says
 * an own-path family (`qwen36`) has "no separate MTP draft layer … drafts with
 * the file's own MTP block", so fetching the Flash-Next drafter for it would
 * spend ~5 GB on weights the launch never reads.
 */
function canBuildDraftLayer(workspace: string, dataRoot: string, profile: unknown, kind: StrataLayoutKind): boolean {
  if (kind === 'gguf-inplace') return false;
  const typed = asProfile(profile) ?? {};
  if (findMtp(dataRoot, typed)) return false;
  if (draftingOf(typed) === 'off' || draftingOf(typed) === 'dflash2') return false;
  return ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py'].every((tool) => isFile(path.join(workspace, 'tools', tool)));
}

/** What one launch writes into the engine's `--kv` flag. */
function kvFor(profile: StrataProfile): StrataKv {
  return profile.kv ?? 'int8';
}

/**
 * The MTP draft layer, prepared the way the vendor's own setup prepares it:
 * `mtp_fetch.py fetch` pulls the ~5 GB of tensors the original checkpoint's
 * draft head needs, `mtp_pack.py` packs them, `mtp_rt.py` builds the runtime
 * directory `--mtp` takes. It is the ONE launch input this engine derives that
 * does not depend on the weights' layout, which is why every family gets it —
 * a ready-made pack included.
 *
 * `off` / `dflash2` are the operator's answers to the same question (no MTP
 * folder is used, so none is built), and an own-path family has no separate
 * layer at all; a finished layer costs no process. The mirror and token the
 * gateway already holds are passed through, so a machine that can download the
 * model can also fetch its draft layer.
 */
function draftLayerLegs(
  jobId: string,
  workspace: string,
  python: string,
  dataRoot: string,
  drafting: 'auto' | 'mtp' | 'dflash2' | 'off',
  kind: StrataLayoutKind,
): EngineLeg[] {
  // The drafter is the FLASH-NEXT head; an own-path family drafts from the
  // block inside its own file, so this chain does not apply to it.
  if (kind === 'gguf-inplace') return [];
  if (drafting === 'off' || drafting === 'dflash2') return [];
  const mtpDir = path.join(dataRoot, 'mtp');
  const packed = path.join(mtpDir, 'mtp-q2_0.gguf');
  const rt = path.join(mtpDir, 'rt');
  const tool = (name: string) => path.join(workspace, 'tools', name);
  const missing = ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py'].map(tool).filter((file) => !isFile(file));
  // A bundle that does not ship these tools can still RUN the model: the draft
  // layer is an optional drafter, and the generated config's `drafting: auto`
  // picks whatever is on disk (nothing, here). Refusing the whole prepare over an
  // optional sidecar would block a model that works — the same class of gate
  // ADR-0045 §6 forbids. Skipping is the honest answer; the launch simply has no
  // `--mtp`.
  if (missing.length > 0) return [];
  const token = resolveHfToken().token;
  const env: Record<string, string> = { HF_ENDPOINT: hfEndpoint() };
  if (token) env.HF_TOKEN = token;
  const layerDone = () => isFile(path.join(rt, 'experts.bin')) || isFile(path.join(rt, 'dense.bin'));
  return [
    {
      cmd: python,
      args: [tool('mtp_fetch.py'), 'fetch', '--out', mtpDir],
      cwd: workspace,
      key: `${jobId}:mtp-fetch`,
      aux: false,
      name: 'mtp-fetch',
      env,
      // This is the one build step that DIALS the hub: it inherits the market's
      // egress (a proxy market must fetch the draft layer over the same leg the
      // weights came through), not the ambient process environment.
      network: true,
      // The packed GGUF is the last thing the fetch leaves behind, and `rt`
      // supersedes it entirely: either one means the tensors are already here.
      skipIf: () => layerDone() || isFile(packed),
    },
    {
      cmd: python,
      args: [tool('mtp_pack.py'), '--src', mtpDir, '--experts', 'q2_0', '--out', packed],
      cwd: workspace,
      key: `${jobId}:mtp-pack`,
      aux: false,
      name: 'mtp-pack',
      skipIf: () => layerDone() || isFile(packed),
    },
    {
      cmd: python,
      args: [tool('mtp_rt.py'), '--gguf', packed, '--out', rt],
      cwd: workspace,
      key: `${jobId}:mtp-rt`,
      aux: false,
      name: 'mtp-rt',
      skipIf: layerDone,
    },
  ];
}

export const STRATA_RUNTIME: EngineRuntime = {
  // `--expert-cache auto` owns placement; there is no `-ngl` to fill in.
  placement: 'engine',
  // Every shared knob that would otherwise be a dead control: the pool, the
  // ctx ceiling and the KV type are the generated config's, and the front-end
  // takes none of them on its own command line. A control that changes nothing
  // is the bug ADR-0043 names.
  accepts: { ngl: false, threads: false, flashAttn: false, kv: false, reasoning: false, spec: true, vision: true, resources: true },

  serves: ({ modelPath, meta, profile }) => {
    if (!modelPath.toLowerCase().endsWith('.gguf')) {
      return { serves: false, family: false, reason: 'Strata loads GGUF shards; this file is not one, so its engine cannot serve it' };
    }
    // A ready-made pack is the engine's OWN format: its anchor is the DENSE
    // half, which is dense BY DESIGN (the routed experts live in `pack/`), so
    // the expert-count gate below would refuse a perfectly runnable model. The
    // layout's role files are the assertion here.
    const family = catalogFamilyFor(modelPath, meta?.arch);
    if (family?.layout.kind === 'ready-pack') {
      const resolved = resolveStrataLayout({ modelPath, profile, ...(meta?.arch ? { arch: meta.arch } : {}) });
      return resolved.ok
        ? {
            serves: true,
            family: true,
            ...(canBuildDraftLayer(resolved.layout.workspace, resolved.layout.dataRoot, profile, 'ready-pack') ? { preparable: true } : {}),
          }
        : { serves: false, family: true, reason: resolved.reason };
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
      const kind: StrataLayoutKind = family?.layout.kind ?? 'gguf-pack';
      return {
        serves: true,
        family: true,
        // The draft layer is the one thing a RUNNABLE model can still lack,
        // and its absence is a silent 2× in decode speed — so it is reported
        // as work the engine can do, not as a difference the operator cannot
        // see. An own-path family has no separate layer to build.
        ...(canBuildDraftLayer(resolved.layout.workspace, resolved.layout.dataRoot, profile, kind) ? { preparable: true } : {}),
      };
    }
    // Unresolvable, and the reason names the missing artefact.
    return {
      serves: false,
      family: arch ? STRATA_FAMILY_ARCHES.has(arch) : false,
      reason: resolved.reason,
      // The pack is the one input the gateway can produce itself (ADR-0045 §9):
      // when the layout says so, the console offers a build, not a form.
      ...(resolved.buildable ? { buildable: true } : {}),
    };
  },

  resolveCtx: ({ requested, profile, meta }) => {
    // The config is generated per launch, so the requested ctx IS the truth —
    // it is what `--max-context` will say. The ceiling is the model's trained
    // context, and the floor is the engine's own default.
    const overrides = asProfile(profile);
    const ceiling = meta?.maxCtx && meta.maxCtx >= 256 ? meta.maxCtx : undefined;
    const wanted = Number.isFinite(requested) && requested >= 256 ? Math.floor(requested) : (overrides?.maxContext ?? STRATA_DEFAULT_CTX);
    const chosen = overrides?.maxContext ?? wanted;
    return ceiling ? Math.min(chosen, ceiling) : chosen;
  },

  legs: async (facts) => {
    const profile = asProfile(facts.profile) ?? {};
    const resolved = resolveStrataLayout({ modelPath: facts.modelPath, profile, binary: facts.binary });
    if (!resolved.ok) return { error: resolved.reason };
    const { layout } = resolved;
    // The family's layout decides how the engine is told to load these weights
    // (a built pack, the GGUF itself with its architecture named, or the
    // ready-made role files).
    const family = catalogFamilyFor(facts.modelPath);
    const layoutKind: StrataLayoutKind = family?.layout.kind ?? 'gguf-pack';
    const drafting = draftingOf(profile);
    // An own-path family drafts from the MTP block inside its own file; the
    // depth is the catalog's, unless the operator's spec switch says off.
    const mtpDrafts = family && layoutKind === 'gguf-inplace' ? inplaceMtpDrafts(family.layout, drafting) : undefined;
    const config = writeStrataConfig({
      layout,
      modelPath: facts.modelPath,
      engineExe: layout.engineExe ?? facts.binary,
      ctx: facts.ctx,
      kv: kvFor(profile),
      ...(profile.parallel !== undefined ? { parallel: profile.parallel } : {}),
      drafting,
      engineBackend: facts.backend,
      layoutKind,
      ...(layoutKind === 'gguf-inplace' && family?.layout.kind === 'gguf-inplace'
        ? {
            ...(family.layout.arch ? { arch: family.layout.arch } : {}),
            ...(mtpDrafts != null ? { mtpDrafts } : {}),
          }
        : {}),
      ...(facts.servedName ? { servedName: facts.servedName } : {}),
      resources: resourcePlan({
        headroom: facts.options.headroom,
        ...(facts.vramMb != null ? { vramMb: facts.vramMb } : {}),
        ramBytes: os.totalmem(),
      }),
      extraArgs: facts.options.extraArgs,
    });
    if (!config.ok) return { error: config.error };

    const args = [layout.entry, '--engine', 'strata', '--config', config.path, '--port', String(facts.port)];
    if (facts.host && facts.host !== '127.0.0.1') args.push('--host', facts.host);

    // ONE leg. The vision encoder is `server.py`'s child (its config's `vision`
    // block), not the gateway's: `strata-vision.exe` reads `ENC` lines from
    // stdin, so a second process listening on a port would never be reachable.
    const leg: EngineLeg = { cmd: layout.python, args, cwd: layout.workspace, key: facts.runId, aux: false, port: facts.port, name: 'engine' };
    return [leg];
  },

  /**
   * Prepare the launch input this family needs, with the workspace's OWN tooling
   * (ADR-0045 §9). WHICH tool is the family's layout, not a guess:
   *
   * - `gguf-pack` → `iq_pack.py --gguf <shard 1> --out packs/<model>` plus the
   *   argv the catalog declares for this family (`--compat-bf16` for the Unsloth
   *   and Gyro sets); the engine then loads `--pack`.
   * - `gguf-inplace` → `strata_tokenizer.py --gguf <shard 1> --out packs/<model>`,
   *   exactly what the vendor's own-path install runs: the weights are read from
   *   the GGUF, and only the tokenizer is prepared.
   * - `ready-pack` → nothing to pack; only the draft layer below applies.
   *
   * The MTP draft layer follows EVERY family in the vendor's own setup (its
   * ~5 GB of tensors from the original checkpoint → `mtp_pack.py` → `mtp_rt.py`),
   * so it is a second, INDEPENDENT chain of legs rather than part of the pack
   * branch: a ready-made pack has no pack step but still benefits from it, and a
   * pack that is already on disk still needs it. `skipIf` is the vendor's own
   * rule ("nothing already prepared is done again") applied per step, so a
   * finished layer costs no process and a restart resumes mid-chain.
   *
   * No leg has a port: a build serves nothing.
   */
  build: async (input) => {
    const parts = resolveWorkspaceParts();
    if (!parts.ok) {
      return {
        error: `cannot prepare this model — the Strata runtime is incomplete: ${parts.missing.join(', ')}.`,
      };
    }
    const { workspace, python, dataRoot } = parts.parts;
    const family = catalogFamilyFor(input.modelPath);
    const profile = asProfile(input.profile) ?? {};
    const legs: EngineLeg[] = [];

    // ---- 1. the weights' launch input (skip for a ready-made pack)
    if (family?.layout.kind !== 'ready-pack') {
      const out = strataPackTarget(dataRoot, input.modelPath);
      const inplace = family?.layout.kind === 'gguf-inplace';
      const tool = inplace ? 'strata_tokenizer.py' : 'iq_pack.py';
      const toolPath = path.join(workspace, 'tools', tool);
      if (!isFile(toolPath)) {
        return { error: `cannot prepare this model — the tool is missing: ${toolPath}` };
      }
      // Already prepared is not re-prepared: the model's layout resolving at
      // all means its weights input exists (whatever directory the matcher
      // chose), an in-place family counts as done when its four tokenizer
      // files are all there (the vendor's own rule), and a packed one when the
      // packer's completion marker is. This is what lets a build that only
      // wants the draft layer skip a 60 GB repack.
      const existing = resolveStrataLayout({
        modelPath: input.modelPath,
        profile: input.profile,
        ...(input.binary ? { binary: input.binary } : {}),
      });
      const prepared = () =>
        existing.ok ||
        (inplace
          ? ['vocab.json', 'merges.txt', 'token_type.json', 'tokenizer.json'].every((name) => isFile(path.join(out, 'tokenizer', name)))
          : looksLikePack(out));
      legs.push({
        cmd: python,
        args: [toolPath, '--gguf', input.modelPath, '--out', out, ...(inplace ? [] : family?.layout.kind === 'gguf-pack' ? (family.layout.packArgs ?? []) : [])],
        cwd: workspace,
        key: `${input.jobId}:${inplace ? 'tokenizer' : 'pack'}`,
        aux: false,
        name: inplace ? 'tokenizer' : 'pack',
        skipIf: prepared,
      });
    }

    // ---- 2. the MTP draft layer (optional: never blocks step 1)
    legs.push(...draftLayerLegs(input.jobId, workspace, python, dataRoot, draftingOf(profile), family?.layout.kind ?? 'gguf-pack'));

    // Nothing missing means nothing to do — and saying so is better than a job
    // that finishes instantly with no explanation.
    if (legs.every((leg) => leg.skipIf?.() === true)) {
      return { error: 'nothing to prepare: this model is already complete for this engine', code: 'nothing-to-do' };
    }
    return legs;
  },

  profile: PROFILE,
  setup: SETUP,
  catalog: strataCatalog,
  // The DFlash2 drafter is this engine's optional artefact (fetched through the
  // control bundle); the console renders that row from this declaration.
  drafter: true,
};
