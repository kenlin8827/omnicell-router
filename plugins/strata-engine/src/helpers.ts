/**
 * Strata's disk and catalog helpers — everything a layout adapter needs to
 * answer "what is on this machine, and what does the engine's own table say".
 *
 * Nothing here imports an adapter (the dependency runs helpers ← adapters), so
 * the two mechanisms can share one answer about the workspace, the tokenizer
 * recipe and the discovered projector.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  EngineCatalog,
  EngineCatalogFamily,
  EngineCatalogModel,
  EngineSpawnSpec,
} from '../../../backend/src/local/engine-runtime.js';
import { STRATA_INDEX } from './strata-index.js';
import { STRATA_FRONT_ENTRY } from './strata-shapes.js';
import type { StrataKv, StrataProfile, StrataProfileResult, StrataWorkspaceParts } from './types.js';

import { strataHost, strataHomeDir } from './host.js';
import { missingCompanionBinaries as coreMissingCompanions } from './companion-stat.js';

/** The engine's own context default when its config names none. */
/** The engine's own context default when its config names none (host-injected, ADR-0049 §4). */
export function strataDefaultCtx(): number {
  return strataHost().defaultCtx();
}

/** Companion files a Strata build ships beside its server binary
 *  (`strata-vision` for a vision pack). ADR-0049 §1: the engine's own fact,
 *  declared here — not read back from the registry this engine registers into. */
export const STRATA_COMPANION_BINARIES = ['strata-vision'];

/** Missing companions beside one binary: a READ-TIME stat in the binary's own
 *  directory, so the console's answer and the launch's answer cannot disagree.
 *  The generic stat walk lives in `engines.ts`; this wrapper names the files. */
export function missingCompanionBinaries(binary: string | undefined): string[] {
  return coreMissingCompanions(STRATA_COMPANION_BINARIES, binary);
}

/** A non-empty string, trimmed. */
export function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Immediate child directories, capped — a scan must not walk a whole drive. */
export function childDirs(dir: string, limit: number): string[] {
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

// Referenced inside function bodies only: `strata-shapes` is on this module's
// import cycle (it imports `engines`, which imports this file), so reading the
// constant at module scope would hit its TDZ on a fresh load.
export function looksLikeWorkspace(dir: string): boolean {
  return isFile(path.join(dir, STRATA_FRONT_ENTRY));
}

/**
 * Engine-level setup values (ADR-0045 §10): an optional pin on the engines
 * page. A pin that does not look like the thing it names is ignored — a stale
 * path must not hide the directory the gateway owns.
 */
export function engineSetup(): Record<string, string> {
  return strataHost().readLocalModelSettings().engineSetup?.strata ?? {};
}

/** The control bundle: `serve/server.py` and the Python that runs it. */
export function strataRuntimeDir(): string {
  return path.join(strataHomeDir(), 'runtime');
}

/**
 * Whether the Python front-end is on disk (`serve/server.py` plus an
 * interpreter). Every Strata launch goes THROUGH it — a shape engine included,
 * since the front-end spawns the shape binary as its child — so a catalog gate
 * and the install path both need this answer, and neither may guess it.
 */
export function strataFrontEndReady(): boolean {
  return resolveWorkspaceParts().ok;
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
  const dir = path.join(strataHomeDir(), 'data');
  fs.mkdirSync(path.join(dir, 'packs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
  return dir;
}

/** Test seam: the market reads the static table, so tests inject the family
 *  table they want to exercise instead of editing the shipped index. */
let catalogOverride: EngineCatalog | null | undefined;
export function setStrataCatalogForTests(catalog: EngineCatalog | null | undefined): void {
  catalogOverride = catalog;
}

/**
 * Official catalog (sync): the committed table (`strata-index.ts`). It is a
 * memory read — independent of the local `runtime/`, of a GPU engine install and
 * of any network call. The pinned archive table (`strata-assets.ts`) is for
 * packaging only (engine / control / shape-engine archives) and never carries
 * model rows.
 */
export function strataCatalog(): EngineCatalog | null {
  if (catalogOverride !== undefined) return catalogOverride;
  return STRATA_INDEX;
}

/**
 * The catalog family a model file belongs to, matched by the PINNED FILE NAME.
 *
 * Only dedicated pack families are listed (`ready-pack` / `shape-pack`), and
 * their files are the vendor's own artefacts with exact names, so a match is
 * evidence and nothing else is: a file the table does not pin — a renamed
 * import, a generic GGUF — belongs to no family, and the serve gate refuses it
 * on that answer. There is deliberately no architecture fallback: the arch
 * routes (`gguf-inplace` / `gguf-pack`) were retired to the PolyStrata engine.
 */
export function catalogFamilyFor(modelPath: string): EngineCatalogFamily | undefined {
  const catalog = strataCatalog();
  const families = catalog?.families ?? [];
  const name = path.basename(modelPath).toLowerCase();
  for (const family of families) {
    for (const model of family.models) {
      if (model.files.some((file) => path.basename(file.path).toLowerCase() === name)) return family;
    }
  }
  return undefined;
}

/**
 * Which RAM-keep rule a launch follows. The q4-lite host keeps its Qwen4
 * family's own figures (a fifth of the machine at "leave room", a fixed 2 GiB
 * at "full performance" — resources.ts); every other host answers the
 * launch-budget rule.
 */
export function ramKeepHostFor(family: EngineCatalogFamily | undefined): 'q4-lite' | 'general' {
  return family?.layout.kind === 'shape-pack' && family.layout.component === 'strata-q4-lite' ? 'q4-lite' : 'general';
}

/** The catalog ENTRY (not just its family) a model file belongs to, matched by
 *  the pinned file name the vendor's table states. Row-level facts without a
 *  family-wide answer — the vendor's `ramGb` plan — are read here; a file the
 *  table does not pin (a renamed or self-imported copy) answers undefined and
 *  the caller falls back to what the header itself proves. */
export function catalogModelFor(modelPath: string): EngineCatalogModel | undefined {
  const families = strataCatalog()?.families ?? [];
  const name = path.basename(modelPath).toLowerCase();
  for (const family of families) {
    for (const model of family.models) {
      if (model.files.some((file) => path.basename(file.path).toLowerCase() === name)) return model;
    }
  }
  return undefined;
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
export function readyRolePaths(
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

/**
 * The catalog entry one model file belongs to, plus the repo root its pinned
 * sibling paths join to. `undefined` = no entry of this family pins the file.
 */
function catalogEntryFor(
  family: EngineCatalogFamily,
  modelPath: string,
): { entry: EngineCatalogModel; repoRoot: string } | undefined {
  const normalized = modelPath.replace(/\\/g, '/');
  for (const model of family.models) {
    const hit = model.files.find((file) => {
      const rel = file.path.replace(/\\/g, '/');
      return normalized.toLowerCase().endsWith(`/${rel.toLowerCase()}`)
        || normalized.toLowerCase().endsWith(rel.toLowerCase());
    });
    if (!hit) continue;
    const anchorPath = hit.path.replace(/\\/g, '/');
    const repoRoot = anchorPath.includes('/')
      ? normalized.slice(0, normalized.length - anchorPath.length - (normalized.length > anchorPath.length ? 1 : 0))
      : path.dirname(modelPath);
    return { entry: model, repoRoot };
  }
  return undefined;
}

/** The path a family PINS for one role, whether or not the file is on disk.
 *  `shapeRolePaths` only answers files it can prove (a launch resolves through
 *  existence); the console's draft scan needs the expected path so a missing
 *  sidecar is a visible "download it" row instead of a silently absent
 *  option. */
export function pinnedRolePath(family: EngineCatalogFamily, modelPath: string, role: string): string | undefined {
  const found = catalogEntryFor(family, modelPath);
  if (!found) return undefined;
  const file = found.entry.files.find((row) => row.role === role);
  return file ? path.join(found.repoRoot, ...file.path.replace(/\\/g, '/').split('/')) : undefined;
}

/**
 * Role files of a shape-pack family. Unlike ready-pack, the anchor is often
 * the `.strata` / pack file itself (no `pack/index.txt`), and dense is
 * optional — the shape engine reads the pack role directly.
 */
export function shapeRolePaths(
  family: EngineCatalogFamily,
  modelPath: string,
): {
  ok: true;
  repoRoot: string;
  pack: string;
  ple?: string;
  dense?: string;
  embd?: string;
  mmproj?: string;
  /** The family's vision projector, when the entry pins a `vision` role file
   *  (Hy4 / Inkling / Q4-lite / Ling ship `<name>-Vision.strata`). */
  vision?: string;
  /** The family's speculative sidecar (`--mtp`), when the entry pins one. */
  mtpFile?: string;
  /** Whether this size's entry lists a Hugging Face tokenizer companion, i.e.
   *  whether a reinstall of THIS size can put the converter's input on disk. */
  declaresTokenizer: boolean;
} | { ok: false; missing: string[] } {
  const found = catalogEntryFor(family, modelPath);
  if (!found) {
    return { ok: false, missing: [`this file's pinned entry in ${family.title}'s catalog`] };
  }
  const { entry, repoRoot } = found;
  const at = (role: string): string | undefined => {
    const file = entry.files.find((row) => row.role === role);
    return file ? path.join(repoRoot, ...file.path.replace(/\\/g, '/').split('/')) : undefined;
  };
  const packFile = at('pack');
  const dense = at('dense');
  const ple = at('ple');
  const embd = at('embd');
  const mtpFile = at('mtp');
  // The family's own vision projector is a ROLE, not a per-model pin: a shape
  // family ships it beside the pack (`Hy4-Flash-Vision.strata`), and nothing
  // else on disk names it (the generic `mmproj-*.gguf` scan cannot match a
  // `.strata` file). Reading it here is what turns the console's vision switch
  // into the engine's own `--vision <file>` instead of a silent text-only run.
  const vision = at('vision');
  const pinnedMmproj = entry.mmproj
    ? path.join(repoRoot, ...entry.mmproj.path.replace(/\\/g, '/').split('/'))
    : undefined;
  // Prefer a ready-style pack folder when the entry ships index.txt; otherwise
  // the pack role file itself is the launch input (`.strata` or a GGUF shard).
  const index = entry.files.find((file) => file.role === 'pack' && path.basename(file.path).toLowerCase() === 'index.txt');
  const packDir = index ? path.dirname(path.join(repoRoot, ...index.path.replace(/\\/g, '/').split('/'))) : undefined;
  const pack = (packDir && looksLikePack(packDir) ? packDir : undefined) ?? packFile;
  const declaresTokenizer = entry.files.some((file) => file.role === 'tokenizer');
  const missing: string[] = [];
  if (!pack || (!isFile(pack) && !isDir(pack))) missing.push(`the shape pack (role pack)`);
  if (ple && !isFile(ple)) missing.push('the PLE table (role ple)');
  if (dense && !isFile(dense)) missing.push('the dense GGUF (role dense)');
  if (embd && !isFile(embd)) missing.push('the token embedding GGUF (role embd)');
  if (missing.length > 0 || !pack) return { ok: false, missing };
  return {
    ok: true,
    repoRoot,
    pack,
    ...(ple ? { ple } : {}),
    ...(dense ? { dense } : {}),
    ...(embd ? { embd } : {}),
    ...(pinnedMmproj && isFile(pinnedMmproj) ? { mmproj: pinnedMmproj } : {}),
    // Optional by nature: a text-only launch is legitimate, so a missing
    // projector costs the capability, never the launch.
    ...(vision && isFile(vision) ? { vision } : {}),
    // Optional by nature: a missing sidecar costs speed, not the launch, so it
    // is never part of `missing` (the vendor's own launcher drops `--mtp`).
    ...(mtpFile && isFile(mtpFile) ? { mtpFile } : {}),
    declaresTokenizer,
  };
}

/**
 * What one COMPLETE tokenizer run leaves behind (the vendor's own done-test):
 * `vocab.json` alone is written first, so requiring the template too is what
 * makes "prepared" mean prepared.
 */
export const TOKENIZER_OUTPUTS = ['vocab.json', 'chat_template.jinja'] as const;

/** A tokenizer directory a launch can read: both outputs of a finished run. */
export function preparedTokenizer(dir: string): boolean {
  return isDir(dir) && TOKENIZER_OUTPUTS.every((name) => isFile(path.join(dir, name)));
}

/**
 * The vendor converters whose CLI reads a GGUF only are driven through their
 * module instead: `<module>.extract_hf(hfDir, outDir, pre)` writes
 * `<outDir>/tokenizer`. It exits non-zero when that directory is incomplete, so
 * a silent no-op can never mark the build done.
 */
export const EXTRACT_HF_SCRIPT = [
  'import importlib, pathlib, sys',
  'tool_dir, module, hf_dir, out_dir, pre = sys.argv[1:6]',
  'sys.path.insert(0, tool_dir)',
  'importlib.import_module(module).extract_hf(hf_dir, out_dir, pre)',
  'made = pathlib.Path(out_dir) / "tokenizer"',
  'raise SystemExit(0 if (made / "vocab.json").is_file() and (made / "chat_template.jinja").is_file() else 1)',
].join('\n');

/**
 * The per-model tokenizer directory a shape family's launch reads. The vendor's
 * own layout is `<data>/packs/<tag>/tokenizer`, and OUR pack target is
 * `packs/<model folder>` — one model, one prepared-tokenizer home, whether the
 * weights are a `.strata` file or a shape pack folder.
 */
export function shapeTokenizerDir(dataRoot: string, modelPath: string): string {
  return path.join(strataPackTarget(dataRoot, modelPath), 'tokenizer');
}

/**
 * Where the Hugging Face files a shape family's converter READS sit: beside the
 * weights (Inkling-2-Mini publishes them at the repo root) or in the repo's own
 * `tokenizer/` folder (Qwen4-35B-A3B). Both are the vendor's own search order;
 * an install that fetched neither has nothing to convert.
 */
export function shapeTokenizerInputs(modelPath: string): { hfDir: string; tokenizerJson: string } | undefined {
  for (const dir of [path.dirname(modelPath), path.join(path.dirname(modelPath), 'tokenizer')]) {
    const json = path.join(dir, 'tokenizer.json');
    if (isFile(json)) return { hfDir: dir, tokenizerJson: json };
  }
  return undefined;
}

/** The front-end. A setup pin wins when it really holds `serve/server.py`;
 *  otherwise the gateway's own runtime directory. A checkout beside a model
 *  file is not a candidate (ADR-0045 §13). */
export function findWorkspace(): string | undefined {
  const explicit = engineSetup().workspace;
  if (explicit && looksLikeWorkspace(explicit)) return explicit;
  const ours = strataRuntimeDir();
  return looksLikeWorkspace(ours) ? ours : undefined;
}

/** A data root is the directory carrying both `packs/` and `models/`. */
function looksLikeDataRoot(dir: string): boolean {
  return isDir(path.join(dir, 'packs')) && isDir(path.join(dir, 'models'));
}

export function findDataRoot(): string {
  const explicit = engineSetup().dataRoot;
  if (explicit && looksLikeDataRoot(explicit)) return explicit;
  return strataDataDir();
}

/** The front-end's engine family (`drafting.hardware_for`). The planner says
 *  `rocm` for an HIP install; the front-end's name for that family is `hip`.
 *  An unknown family is omitted so detection is left unchanged. */
export function strataDraftBackend(backend: string): 'cuda' | 'hip' | 'sycl' | 'metal' | undefined {
  if (backend === 'cuda' || backend === 'sycl' || backend === 'metal') return backend;
  if (backend === 'rocm' || backend === 'hip') return 'hip';
  return undefined;
}

/** The engine's own words: a directory with `native_experts.txt` is a native
 *  IQ pack, and that pack will not start without `--spec`. */
export function nativeIqPack(dir: string): boolean {
  return isFile(path.join(dir, 'native_experts.txt'));
}

/**
 * The expert bytes a launch of this pack must keep RESIDENT in RAM — the
 * packer states it on the header line it writes first
 * (`# strata native experts v3: … total 35454976000; …`), so this is the
 * engine's own arena figure read from the disk, not a heuristic over the file
 * size (which also carries the n-gram table, the dense half and the embedding).
 * Absent = an older/unfinished pack: the caller then estimates from the GGUF.
 */
export function readPackExpertBytes(pack: string): number | undefined {
  try {
    const fd = fs.openSync(path.join(pack, 'native_experts.txt'), 'r');
    try {
      const head = Buffer.alloc(512);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      const m = /total\s+(\d+)/.exec(head.subarray(0, read).toString('utf8'));
      const total = m ? Number(m[1]) : 0;
      return Number.isFinite(total) && total > 0 ? total : undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * A pack is a directory a packer FINISHED: the weights or index beside
 * `native_experts.txt`, the completion marker the vendor's packer publishes
 * LAST ("a pack without it is not finished"). Requiring the marker is what
 * makes a pack safe to trust: a half-written tree (an interrupted vendor
 * build, a Ctrl-C'd manual one) never matches, so the engine can never load a
 * truncated weight set and fail 40 GB into the read. (The gateway no longer
 * packs anything itself — a pack arrives as a download.)
 */
export function looksLikePack(dir: string): boolean {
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

/** The drafter the generated config names. Absent on the profile is `auto`. */
export function draftingOf(profile: StrataProfile): 'auto' | 'mtp' | 'dflash2' | 'off' {
  return profile.drafting ?? 'auto';
}

/** The MTP draft runtime: the directory `--mtp` accepts. DFlash2 and off do
 *  not take that folder; the front-end strips `--mtp` for those modes. */
export function findMtp(dataRoot: string, profile: StrataProfile): string | undefined {
  const drafting = draftingOf(profile);
  if (drafting === 'off' || drafting === 'dflash2') return undefined;
  if (profile.mtp && isDir(profile.mtp)) return profile.mtp;
  const rt = path.join(dataRoot, 'mtp', 'rt');
  if (isFile(path.join(rt, 'experts.bin')) || isFile(path.join(rt, 'dense.bin'))) return rt;
  return undefined;
}

/** The directories the generic projector scan reads, in precedence order.
 *  Only the model's OWN neighbourhood: the cross-repo fallback is cached. */
function mmprojDirsNear(dataRoot: string, modelPath: string): string[] {
  return [
    path.join(dataRoot, 'models'),
    path.dirname(modelPath),
    // A vendor tree keeps one folder per model (`<models>/<MODEL>/<shard>`), so
    // the projector that belongs to it is a SIBLING of that folder — one hop up
    // from the model's own directory. Without it an in-place import beside the
    // vendor's weights never sees `mmproj-*.gguf` and the run is silently
    // text-only.
    path.dirname(path.dirname(modelPath)),
  ];
}

/** Identity words in a model name. `7b`, `q4_k_m` fragments, `a3b` and `bf16`
 *  are shared by every family at that size/quant, so pairing by them pairs a
 *  stranger's projector (`mmproj-Falcon-7B` scored a match for Zephyr-7B). */
function identityTokens(text: string): Set<string> {
  return new Set(tokensOf(text).filter((token) =>
    token.length > 1
    && !/^[a-z]?\d+[a-z]?$/i.test(token)
    && !/^i?q\d+$/i.test(token)
    && !/^b?f\d+$/i.test(token)
  ));
}

/** Every `mmproj-*.gguf` in a catalog `<modelsRoot>/<owner>/<repo>` folder.
 *  A catalog download flattens the repo into its own directory, so a projector
 *  downloaded for an in-place import lives here, not beside the weights.
 *  Weights already INSIDE the tree are answered by `mmprojDirsNear` (their own
 *  repo folder is a neighbour by then); from there a machine-wide scan only
 *  contributes strangers' projectors — the 2026-12 Ornith launch was handed
 *  magnitudedev's d1-2B file. So the sibling scan belongs to imports whose
 *  weights live OUTSIDE the tree, where the install's own repo folder is the
 *  only other place its projector can have landed. */
function repoMmprojFiles(modelPath: string): string[] {
  const root = path.resolve(strataHost().modelsDir());
  const modelDir = path.resolve(path.dirname(modelPath));
  const rel = path.relative(root, modelDir);
  const inside = rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  if (inside) return [];
  const files: string[] = [];
  for (const owner of childDirs(root, 32)) {
    for (const dir of childDirs(owner, 32)) {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (/^mmproj.*\.gguf$/i.test(name)) files.push(path.resolve(dir, name));
      }
    }
  }
  return files;
}

/** Every `mmproj-*.gguf` the generic scan can see (deduped, first dir wins). */
export function discoverMmprojFiles(dataRoot: string, modelPath: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (file: string): void => {
    const abs = path.resolve(file);
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  for (const dir of mmprojDirsNear(dataRoot, modelPath)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (/^mmproj.*\.gguf$/i.test(name)) add(path.join(dir, name));
    }
  }
  for (const file of repoMmprojFiles(modelPath)) add(file);
  return out;
}

/** Discovery only: the ONE `mmproj-*.gguf` the launch pairs by default.
 *  Called solely by `resolveMmproj`, which owns the order (`off` / typed / pin
 *  / role first). */
function discoverMmproj(dataRoot: string, modelPath: string): string | undefined {
  const candidates = discoverMmprojFiles(dataRoot, modelPath);
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const wanted = identityTokens(path.basename(modelPath));
  const scored = candidates
    .map((file) => ({ file, score: [...identityTokens(path.basename(file))].filter((token) => wanted.has(token)).length }))
    .sort((a, b) => b.score - a.score);
  // Several projectors and none names this model: the "best" of them is a
  // stranger's file that would fail (or silently garble vision) at load.
  // Text-only is the honest answer; a typed path in the run form still wins.
  if (scored[0].score === 0) return undefined;
  return scored[0].file;
}

/** The catalog entry's per-model `mmproj` pin, joined to its repo root. */
function pinnedMmprojFor(family: EngineCatalogFamily | undefined, modelPath: string): string | undefined {
  if (!family) return undefined;
  const normalized = modelPath.replace(/\\/g, '/');
  for (const model of family.models) {
    const hit = model.files.find((file) => {
      const rel = file.path.replace(/\\/g, '/');
      return normalized.toLowerCase().endsWith(`/${rel.toLowerCase()}`);
    });
    if (!hit) continue;
    if (!model.mmproj) return undefined;
    const anchor = hit.path.replace(/\\/g, '/');
    const repoRoot = anchor.includes('/')
      ? normalized.slice(0, normalized.length - anchor.length - 1)
      : path.dirname(modelPath);
    return path.join(repoRoot, ...model.mmproj.path.replace(/\\/g, '/').split('/'));
  }
  return undefined;
}

/**
 * Projector files THIS model's layout can actually read, for the run page's
 * picker. A shape pack reads only its pinned `vision` role (`profile.mmproj`
 * there is the on/off switch, never a path); a ready-made pack may take the
 * model's own companion, the catalog pin, and the generic scan. The LAUNCH
 * still resolves through `resolveMmproj`'s fixed order — this list only says
 * what is on disk, so Detect must never overwrite a stored choice.
 */
export function projectorChoicesForModel(input: {
  modelPath: string;
  companions?: readonly string[];
}): Array<{ filePath: string; source: 'model' | 'catalog' | 'scan' }> {
  const family = catalogFamilyFor(input.modelPath);
  if (!family) return [];
  const kind = family.layout.kind;
  const out: Array<{ filePath: string; source: 'model' | 'catalog' | 'scan' }> = [];
  const seen = new Set<string>();
  const push = (filePath: string, source: 'model' | 'catalog' | 'scan'): void => {
    const abs = path.resolve(filePath);
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({ filePath: abs, source });
  };
  if (kind === 'shape-pack') {
    const roles = shapeRolePaths(family, input.modelPath);
    if (roles.ok && roles.vision) push(roles.vision, 'catalog');
    return out;
  }
  for (const file of input.companions ?? []) push(file, 'model');
  const pinned = pinnedMmprojFor(family, input.modelPath);
  if (pinned) push(pinned, 'catalog');
  for (const file of discoverMmprojFiles(findDataRoot(), input.modelPath)) push(file, 'scan');
  return out;
}

/**
 * The projector ONE launch uses, in the order the contract fixes:
 *
 * 1. the console's `off` sentinel — a capability the operator dropped;
 * 2. an operator's typed `profile.mmproj` path, when it is on disk — the form
 *    is an override, so it must not be shadowed by a catalog pin (a field that
 *    renders but cannot win is a dead control);
 * 3. the catalog's per-model pin (`entry.mmproj`);
 * 4. the family's own role file (`<name>-Vision.strata`);
 * 5. discovery, ONLY where a GGUF layout can read one. A `.strata` family must
 *    never be handed a `mmproj-*.gguf` that belongs to some other model on this
 *    machine: the shape engine cannot read it, and pairing the wrong projector
 *    silently garbles vision output instead of failing.
 *
 * A typed path that is NOT on disk falls through to the layers below, but the
 * launch still cannot silently use a different projector: `paths()` names the
 * `mmproj` the layout carries, so a missing typed file is refused with
 * `profile-path-missing` BEFORE the launch. The fall-through only keeps the
 * resolution answer usable for `serves()` / previews.
 */
export function resolveMmproj(opts: {
  dataRoot: string;
  profile: StrataProfile;
  modelPath: string;
  /** The catalog's per-model pin, already joined to the model's repo root. */
  pinned?: string;
  /** The family's own role file. */
  role?: string;
  /** Whether a generic `mmproj-*.gguf` scan may answer. */
  discover: boolean;
}): string | undefined {
  if (opts.profile.mmproj === 'off') return undefined;
  const typed = opts.profile.mmproj;
  if (typed && isFile(typed)) return typed;
  if (opts.pinned) return opts.pinned;
  if (opts.role) return opts.role;
  return opts.discover ? discoverMmproj(opts.dataRoot, opts.modelPath) : undefined;
}

/** The CUDA library FILES a runtime's pip wheels install — cuBLAS and, for the
 *  CUDA 12 wheels, the runtime: the vendor's `cuda_lib_dirs()` names, which
 *  `findLibDirs` turns into parent directories exactly as setup.py does. */
const CUDA_LIB_FILES_WIN = ['cublas64_13.dll', 'cudart64_13.dll', 'cublas64_12.dll', 'cudart64_12.dll'] as const;
const CUDA_LIB_SO_PREFIXES = ['libcublas.so.13', 'libcudart.so.13', 'libcublas.so.12', 'libcudart.so.12'] as const;

function isCudaLibFile(name: string): boolean {
  if (process.platform === 'win32') {
    const lower = name.toLowerCase();
    return CUDA_LIB_FILES_WIN.some((file) => lower === file);
  }
  return CUDA_LIB_SO_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** The parent directories of the CUDA library files under `root`, depth-first
 *  (the vendor's rglob; symlinked dirs are not descended into). */
function cudaDirsUnder(root: string, depth: number, found: Set<string>): void {
  if (depth > 6) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      cudaDirsUnder(path.join(root, entry.name), depth + 1, found);
    } else if (isCudaLibFile(entry.name)) {
      found.add(root);
    }
  }
}

/** The dirs holding the runtime's CUDA libraries — the engine's DLLs. Located
 *  by FILE NAME from the vendor's own list (`cuda_lib_dirs()`): the cu13 wheels
 *  keep them one level below `bin` (`nvidia/cu13/bin/x86_64` on Windows,
 *  `nvidia/cu13/lib` on Linux), the cu12 wheels in `nvidia/<pkg>/bin|lib`; the
 *  old fixed `.../<pkg>/bin` guess missed the cu13 layout entirely. Both the
 *  control bundle's `python/` and a `.venv` (the older layout), plus a pinned
 *  interpreter's prefix, are scanned. */
export function findLibDirs(workspace: string): string[] {
  const prefixes = new Set<string>([
    path.join(workspace, 'python'),
    path.join(workspace, '.venv'),
    path.join(workspace, 'venv'),
  ]);
  const pinned = engineSetup().python?.trim();
  if (pinned && path.isAbsolute(pinned)) prefixes.add(path.dirname(path.dirname(pinned)));
  const sitePackages: string[] = [];
  for (const prefix of prefixes) {
    if (process.platform === 'win32') {
      const dir = path.join(prefix, 'Lib', 'site-packages');
      if (isDir(dir)) sitePackages.push(dir);
    } else {
      for (const lib of childDirs(path.join(prefix, 'lib'), 8)) {
        const candidate = path.join(lib, 'site-packages');
        if (isDir(candidate)) sitePackages.push(candidate);
      }
    }
  }
  const found = new Set<string>();
  for (const base of sitePackages) cudaDirsUnder(path.join(base, 'nvidia'), 0, found);
  return [...found];
}

/** Interpreters the control bundle ships, then a venv in the same directory. */
export function pythonCandidates(workspace: string): string[] {
  return process.platform === 'win32'
    ? [path.join(workspace, 'python', 'python.exe'), path.join(workspace, '.venv', 'Scripts', 'python.exe')]
    : [
        path.join(workspace, 'python', 'bin', 'python3'),
        path.join(workspace, 'python', 'bin', 'python'),
        path.join(workspace, '.venv', 'bin', 'python3'),
        path.join(workspace, '.venv', 'bin', 'python'),
      ];
}

export function findPython(workspace: string): string | undefined {
  const explicit = engineSetup().python;
  const candidates = explicit ? [explicit, ...pythonCandidates(workspace)] : pythonCandidates(workspace);
  return candidates.find((candidate) => isFile(candidate));
}

export function resolveWorkspaceParts(): { ok: true; parts: StrataWorkspaceParts } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const workspace = findWorkspace();
  if (!workspace) missing.push(`serve/server.py under ${strataRuntimeDir()}`);
  // `findWorkspace()` only answers when `serve/server.py` is inside it, so this
  // is a join, never a second check.
  const entry = workspace ? path.join(workspace, STRATA_FRONT_ENTRY) : undefined;
  const python = workspace ? findPython(workspace) : undefined;
  if (workspace && !python) missing.push(`a Python interpreter for the front-end (${pythonCandidates(workspace)[0]})`);
  const dataRoot = findDataRoot();
  if (!workspace || !entry || !python || !dataRoot) return { ok: false, missing };
  return { ok: true, parts: { workspace, entry, python, dataRoot } };
}

/**
 * The expert HOTNESS profile a launch names. The vendor's own argv always
 * carries one (`--expert-profile … --expert-cache auto`, for ready-made packs
 * too — without it `auto` has no profile to drive); a family may pin its own
 * (the Coder keeps half of each layer's experts), and the workspace's generic
 * `data/expert-profile.bin` is the fallback.
 */
export function workspaceExpertProfile(workspace: string, familyProfile?: string): string | undefined {
  const specific = familyProfile ? path.join(workspace, 'data', familyProfile) : undefined;
  if (specific && isFile(specific)) return specific;
  const generic = path.join(workspace, 'data', 'expert-profile.bin');
  return isFile(generic) ? generic : undefined;
}

/** What one launch writes into the engine's `--kv` flag. */
export function kvFor(profile: StrataProfile): StrataKv {
  return profile.kv ?? 'int8';
}

/** The five tools the draft-layer chain runs. */
const DRAFT_TOOLS = ['mtp_fetch.py', 'mtp_pack.py', 'mtp_rt.py'] as const;

/** Whether this workspace can build the general engine's draft layer at all. */
export function draftToolsPresent(workspace: string): boolean {
  return DRAFT_TOOLS.every((tool) => isFile(path.join(workspace, 'tools', tool)));
}

/**
 * The MTP draft layer, prepared the way the vendor's own setup prepares it:
 * `mtp_fetch.py fetch` pulls the ~5 GB of tensors the original checkpoint's
 * draft head needs, `mtp_pack.py` packs them, `mtp_rt.py` builds the runtime
 * directory `--mtp` takes.
 *
 * `off` / `dflash2` are the operator's answers to the same question (no MTP
 * folder is used, so none is built), and a finished layer costs no process.
 * The mirror and token the gateway already holds are passed through, so a
 * machine that can download the model can also fetch its draft layer.
 */
export function draftLayerSteps(
  jobId: string,
  workspace: string,
  python: string,
  dataRoot: string,
  drafting: 'auto' | 'mtp' | 'dflash2' | 'off',
): EngineSpawnSpec[] {
  if (drafting === 'off' || drafting === 'dflash2') return [];
  const mtpDir = path.join(dataRoot, 'mtp');
  const packed = path.join(mtpDir, 'mtp-q2_0.gguf');
  const rt = path.join(mtpDir, 'rt');
  const tool = (name: string) => path.join(workspace, 'tools', name);
  const missing = DRAFT_TOOLS.map(tool).filter((file) => !isFile(file));
  // A bundle that does not ship these tools can still RUN the model: the draft
  // layer is an optional drafter, and the generated config's `drafting: auto`
  // picks whatever is on disk (nothing, here). Refusing the whole prepare over an
  // optional sidecar would block a model that works — the same class of gate
  // ADR-0045 §6 forbids. Skipping is the honest answer; the launch simply has no
  // `--mtp`.
  if (missing.length > 0) return [];
  const creds = strataHost().hfCredentials();
  const token = creds.token;
  const env: Record<string, string> = { HF_ENDPOINT: creds.endpoint };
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
      // egress (a proxy market must fetch the draft layer over the same path the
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

/**
 * The model's own folder name, lowercased — the vendor's pack-folder convention
 * (`abl-IQ2_XS` → `abl-iq2_xs`). A path whose folder component is empty, `.` or
 * `..` (a model file sitting at a drive root, or an operator-imported path like
 * `…/x/../m.gguf`) has no usable name: `path.join(packs, '..')` IS the data
 * root, so the build would write INTO the directory that holds every pack. The
 * file's stem is the honest fallback, and it never leaves `packs/`.
 */
export function packFolderName(modelPath: string): string {
  const dir = path.basename(path.dirname(modelPath)).toLowerCase();
  if (dir && dir !== '.' && dir !== '..') return dir;
  const stem = path.basename(modelPath).replace(/\.gguf$/i, '').toLowerCase();
  return stem || 'model';
}

/**
 * The per-model home under the engine's data directory: the model's own folder
 * name, lowercased, under `packs/` — what the shape families' tokenizer build
 * writes into (`<pack target>/tokenizer`, ADR-0045 §9). Building there means a
 * prepared tokenizer is found by convention with zero configuration.
 */
export function strataPackTarget(dataRoot: string, modelPath: string): string {
  return path.join(dataRoot, 'packs', packFolderName(modelPath));
}

/**
 * Cheap disk probe (no directory scans): does the draft layer exist NOW? Used
 * by the model store to re-derive a cached `preparable` verdict — the layer can
 * appear without the gateway (the vendor's own installer, a copied folder), and
 * a stale `true` would keep offering a build that answers `nothing-to-do`.
 */
export function strataDraftLayerPresent(profile: unknown): boolean {
  const normalized = normalizeStrataProfile(profile);
  return Boolean(findMtp(findDataRoot(), normalized.ok ? normalized.profile : {}));
}

/** Normalise one raw blob. Unknown keys are dropped rather than rejected: a
 *  record written by an older build stored `root`/`workspace`/`dataRoot`/
 *  `python` (installation facts — engine setup owns them since §10), `pack`
 *  (a tie is refused on disk, never overridden — §11) or `config`, and a hard
 *  failure there would make an existing model unlaunchable. Those keys are
 *  simply ignored here. */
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

const KV_VALUES: ReadonlySet<string> = new Set(['int8', 'fp16', 'q4_0', 'k8v4']);

/** Typed view of a stored blob, or null when it is not a usable profile. */
export function asProfile(raw: unknown): StrataProfile | null {
  const normalized = normalizeStrataProfile(raw);
  return normalized.ok ? normalized.profile : null;
}
