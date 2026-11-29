/**
 * Strata's OWN model catalog (ADR-0039 §5: the console renders an engine's
 * declared data and names no engine).
 *
 * The vendor ships two catalogs. The signed feed (`strata-feed.json`) carries
 * models ADDED after a release and is EMPTY today; the release's own tables —
 * `setup.py`'s `FAMILIES` / `OWN_PATH_FAMILIES` / `MODELS`, pinned by
 * `HF_REVISIONS`, `REPO_PINS` and `REV_PINS` — are the official list every
 * Strata install offers. This module reads those tables by executing the
 * installed bundle with its OWN interpreter: a restatement here would drift on
 * the first vendor release, and the pins (size + sha256 per file) are exactly
 * what makes an install "officially tuned" rather than "the same repo name".
 *
 * Three facts the extraction preserves, each of which silently changes what
 * gets installed when dropped:
 *
 * - the COMMIT, not just the repo (a bag of files at `main` is not the pin);
 * - the per-model file list, including the family's Hub SUBFOLDER (Unsloth
 *   keeps one folder per quant) and its shard count (`UD-Q4_K_XL` has four,
 *   the pinned `UD-IQ4_XS` three);
 * - the family's pack argv (`--compat-bf16` for the Unsloth and Gyro sets):
 *   `iq_pack.py` without it writes a pack the vendor never validated.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  EngineCatalog,
  EngineCatalogFamily,
  EngineCatalogFile,
  EngineCatalogLayout,
  EngineCatalogMachine,
  EngineCatalogModel,
} from './engine-runtime.js';

/** Printed by the extractor so vendor chatter on stdout cannot break parsing. */
export const SENTINEL = '##strata-catalog##';

/**
 * The extraction, run by the bundle's interpreter with the bundle as cwd:
 * `python -c EXTRACTOR <bundleRoot> <ramGb> <vramGb>` (0 = unknown). It calls
 * the vendor's OWN helpers (`model_hf`, `model_file`, `model_shards`,
 * `REPO_PINS`, `gpu_fit.fit`) rather than re-deriving file names or fit rules,
 * and emits one JSON line.
 */
const EXTRACTOR = String.raw`
import json, sys, pathlib, importlib.util

root = pathlib.Path(sys.argv[1])
ram_gb = float(sys.argv[2] or 0)
vram_gb = float(sys.argv[3] or 0)
spec = importlib.util.spec_from_file_location("strata_setup_extract", root / "setup.py")
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

try:
    from strata_control import gpu_fit
except Exception:
    gpu_fit = None

try:
    from strata_control.models import SUPPORTED_SELECTIONS as SEL
except Exception:
    SEL = frozenset()

def split_hf(url):
    """A family's Hub URL -> (repo, commit, subfolder). A mirror endpoint keeps
    its own path, so the repo is the last two segments before /resolve/."""
    marker = "/resolve/"
    at = url.find(marker)
    if at < 0:
        return None
    head = url[:at].rstrip("/")
    rest = url[at + len(marker):]
    commit, _, sub = rest.partition("/")
    repo = "/".join(head.split("/")[-2:])
    return repo, commit, sub

def pins_for(repo, revision):
    pins = dict(S.REPO_PINS.get(repo, {}))
    if revision:
        pins.update(S.REV_PINS.get((repo, revision), {}))
    return pins

def file_entry(folder, name, pins, role=None):
    size_sha = pins.get(name)
    if not size_sha:
        return None
    out = {"path": folder + name, "size": int(size_sha[0]), "sha256": str(size_sha[1])}
    if role:
        out["role"] = role
    return out

def mmproj_entry(fam):
    """The family's vision projector, pinned in the repository that SERVES it
    (Swift's own repo, not ISTA's), so the pins come from that repo's table. A
    ready-made pack keeps Qwen's vision tower unquantized, so it reads pictures
    through the SAME projector as every Flash-Next model."""
    mm = fam.get("mmproj")
    if not mm:
        return None
    mm_where = split_hf(fam.get("mmproj_hf") or "")
    if not mm_where:
        return None
    mm_repo, mm_commit, mm_folder = mm_where
    pin = S.REPO_PINS.get(mm_repo, {}).get(mm) or S.ISTA_FILES.get(mm) or (fam.get("mmproj_sha256") or (None, None))
    if pin[0] and pin[1]:
        return {"path": mm_folder + mm, "size": int(pin[0]), "sha256": str(pin[1])}
    return None

def model_entry(fam, model):
    shards = S.model_shards(fam, model)
    base = S.model_hf(fam, model)
    where = split_hf(base)
    if not where:
        return None
    repo, commit, folder = where
    pins = pins_for(repo, commit)
    files = []
    for i in range(1, shards + 1):
        got = file_entry(folder, S.model_file(fam, model, i), pins)
        if got:
            files.append(got)
    if not files:
        return None
    out = {"id": model, "about": "", "repo": repo, "revision": commit, "files": files}
    detail = (fam.get("models") or {}).get(model) or S.MODELS.get(model) or {}
    if detail.get("about"):
        out["about"] = detail["about"]
    engine = detail.get("engine")
    if engine:
        out["minEngine"] = ".".join(str(x) for x in engine)
    if detail.get("ram_gb"):
        out["ramGb"] = float(detail["ram_gb"])
    mm = mmproj_entry(fam)
    if mm:
        out["mmproj"] = mm
    out["downloadBytes"] = sum(f["size"] for f in files) + (out.get("mmproj") or {}).get("size", 0)
    # The engine's OWN placement for this machine (gpu_fit.fit): how much of the
    # card the size takes, and whether the rest of the experts spill to the SSD.
    #
    # The need is the vendor's MEMORY figure, never the download: a Flash-Next
    # download carries the n-gram table (28.8 GB) that is read from the SSD per
    # token and never resident, so feeding the download size counted it as RAM the
    # model does not use and marked every size "spills". gpu_fit.memory_needed's
    # own precedence, in order: a total figure (Gyro's mem_total), the experts'
    # bytes (arena_gb, which fit() adds the dense extra to), the plan.
    d = detail
    if d.get("mem_total") and d.get("ram_gb"):
        need = float(d["ram_gb"])
    elif d.get("arena_gb"):
        need = float(d["arena_gb"])
    elif d.get("ram_gb"):
        need = float(d["ram_gb"])
    else:
        need = out["downloadBytes"] / 1e9
    if gpu_fit is not None and ram_gb > 0 and vram_gb > 0:
        try:
            f = gpu_fit.fit(need, ram_gb, vram_gb)
            out["vramGb"] = f["vram_use_gb"]
            out["fit"] = gpu_fit.verdict(f)
        except Exception:
            pass
    return out

def ready_model_entry(fam, model):
    """A ready-made pack: the repository IS the launch layout, so every file
    keeps its repo path and its role (pack/ dense ple embd). A model whose entry
    names a prepare step (NVIDIA's QAD checkpoint) is NOT ready-made: it is
    converted on this PC and has no finished pack to fetch."""
    detail = S.MODELS.get(model) or {}
    if detail.get("prepare"):
        return None
    repo = detail.get("repo")
    if not repo:
        return None
    info = S.NVFP4_REPOS.get(repo)
    if not info:
        return None
    files = []
    for path_, (role, size, sha) in info["files"].items():
        files.append({"path": path_, "size": int(size), "sha256": str(sha), "role": str(role)})
    out = {"id": model, "about": "", "repo": repo, "revision": info["revision"], "files": files}
    if detail.get("about"):
        out["about"] = detail["about"]
    if detail.get("ram_gb"):
        out["ramGb"] = float(detail["ram_gb"])
    if detail.get("engine"):
        out["minEngine"] = ".".join(str(x) for x in detail["engine"])
    if detail.get("nvidia_only"):
        out["requires"] = ["nvidia"]
    mm = mmproj_entry(fam)
    if mm:
        out["mmproj"] = mm
    out["downloadBytes"] = sum(f["size"] for f in files) + (out.get("mmproj") or {}).get("size", 0)
    return out

def family_entry(fid, fam, own_path):
    selections = {m for (f, m) in (s.split("/", 1) for s in SEL) if f == fid}
    if own_path or not selections:
        ids = list((fam.get("models") or {}).keys())
    else:
        ids = [m for m in S.MODELS if m in selections]
    out = {
        "id": fid,
        "title": fam.get("title", fid),
        "by": fam.get("by", ""),
        "about": fam.get("about", ""),
        "models": [],
    }
    if fam.get("license"):
        out["license"] = fam["license"]

    # The LAYOUT is what the install and the launch do, read off the vendor's own
    # tables: ready-made packs have no GGUF to pack, an own-path family is read in
    # place, everything else is GGUF -> pack.
    if fam.get("ready"):
        # A ready family carries no model table of its own: each size is a
        # MODELS entry naming its own repository, tagged with this family.
        ids = [m for m, d in S.MODELS.items() if fid in (d.get("families") or ())]
        roles = sorted({
            role for m in ids
            for (_p, (role, _s, _h)) in (S.NVFP4_REPOS.get((S.MODELS.get(m) or {}).get("repo"), {}).get("files") or {}).items()
        })
        out["layout"] = {"kind": "ready-pack", "roles": roles}
        for model in ids:
            got = ready_model_entry(fam, model)
            if got:
                out["models"].append(got)
        return out

    if own_path:
        layout = {"kind": "gguf-inplace"}
        if fam.get("arch"):
            layout["arch"] = fam["arch"]
        if fam.get("mtp"):
            layout["mtp"] = int(fam["mtp"])
    else:
        layout = {"kind": "gguf-pack"}
        if fam.get("pack_args"):
            layout["packArgs"] = list(fam["pack_args"])
        if fam.get("profile"):
            layout["packProfile"] = fam["profile"]
    out["layout"] = layout

    for model in ids:
        got = model_entry(fam, model)
        if got:
            out["models"].append(got)
    return out

families = []
for fid, fam in S.FAMILIES.items():
    families.append(family_entry(fid, fam, False))
for fid, fam in S.OWN_PATH_FAMILIES.items():
    families.append(family_entry(fid, fam, True))

version = ""
try:
    version = (root / "VERSION").read_text(encoding="utf-8").strip()
except Exception:
    pass

print('` + SENTINEL + `' + json.dumps({"version": version, "families": families}))
`;

/**
 * Answers keyed by `signature | ramGb | vramGb` — a MAP, not one slot: the
 * console reads the catalog WITH this host's numbers while a launch / pack
 * resolves a model's family with none (`catalogFamilyFor`), so one slot
 * re-ran the bundle's interpreter on every console visit that followed an
 * install. The machine is part of the key because the fit verdict is a
 * function of this host; the cap bounds a machine whose readings jitter.
 *
 * A SUCCESS is valid until the bundle changes (the signature is the clock). A
 * FAILURE is not: the extraction shells out to the bundle's interpreter with a
 * 60 s ceiling, so a machine under load can time out once and — without this
 * window — the console would show "no catalog" for that engine until the
 * operator reinstalled it. Failures are therefore re-tried after
 * `FAILURE_RETRY_MS`, which still keeps a permanently broken bundle from
 * spawning a doomed interpreter on every poll.
 */
const cache = new Map<string, { at: number; catalog: EngineCatalog | null }>();
const CACHE_LIMIT = 4;
const FAILURE_RETRY_MS = 60_000;

/** The bundle files this module's answer depends on: a release changes them. */
function signatureOf(root: string): string {
  const stamp = (file: string): string => {
    try {
      const stat = fs.statSync(path.join(root, file));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return '-';
    }
  };
  return `${root}|${stamp('setup.py')}|${stamp('VERSION')}`;
}

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const HEX64 = /^[0-9a-f]{64}$/i;

/** Roles a ready-pack family is launched from. Anything else is ignored: the
 *  launch names dense / PLE / embedding explicitly, so an unknown role can only
 *  add noise. */
const READY_ROLES = new Set(['pack', 'dense', 'ple', 'embd']);

/** Defensive read of one extracted file entry; malformed entries are dropped. */
function readFile(raw: unknown): EngineCatalogFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.path !== 'string' || !src.path || src.path.includes('..')) return null;
  if (typeof src.size !== 'number' || !Number.isFinite(src.size) || src.size <= 0) return null;
  if (typeof src.sha256 !== 'string' || !HEX64.test(src.sha256)) return null;
  const role = typeof src.role === 'string' && READY_ROLES.has(src.role) ? src.role : undefined;
  return {
    path: src.path,
    size: Math.floor(src.size),
    sha256: src.sha256.toLowerCase(),
    ...(role ? { role } : {}),
  };
}

function readModel(raw: unknown): EngineCatalogModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.id !== 'string' || !src.id) return null;
  if (typeof src.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(src.repo)) return null;
  const rawFiles = Array.isArray(src.files) ? src.files : [];
  // A no-pack family's vendor table repeats its one file (the "shard list" of a
  // single-file model); the console must not offer it twice.
  const seen = new Set<string>();
  const files: EngineCatalogFile[] = [];
  for (const entry of rawFiles) {
    const file = readFile(entry);
    if (!file || seen.has(file.path)) continue;
    seen.add(file.path);
    files.push(file);
  }
  if (files.length === 0) return null;
  const mmproj = readFile(src.mmproj) ?? undefined;
  const revision = typeof src.revision === 'string' && /^[0-9a-f]{7,40}$/i.test(src.revision)
    ? src.revision
    : undefined;
  const downloadBytes = files.reduce((sum, file) => sum + file.size, mmproj?.size ?? 0);
  const fit = src.fit === 'fits' || src.fit === 'tight' || src.fit === 'spills' || src.fit === 'unknown'
    ? src.fit
    : undefined;
  // The anchor is resolved HERE, once: the route registers it and the console
  // shows its transfer under it, so the two cannot drift (a ready-made pack's
  // dense half is its only GGUF; everything else anchors shard 1).
  const anchor = (files.find((file) => file.role === 'dense') ?? files[0]).path;
  const requires = Array.isArray(src.requires)
    ? [...new Set(src.requires.filter((token): token is string => typeof token === 'string' && /^[a-z][a-z0-9-]*$/i.test(token)))]
    : [];
  return {
    id: src.id,
    about: typeof src.about === 'string' ? src.about : '',
    repo: src.repo,
    ...(revision ? { revision } : {}),
    files,
    anchor,
    ...(mmproj ? { mmproj } : {}),
    downloadBytes,
    ...(typeof src.ramGb === 'number' && Number.isFinite(src.ramGb) ? { ramGb: src.ramGb } : {}),
    ...(typeof src.vramGb === 'number' && Number.isFinite(src.vramGb) ? { vramGb: src.vramGb } : {}),
    ...(fit ? { fit } : {}),
    ...(typeof src.minEngine === 'string' && src.minEngine ? { minEngine: src.minEngine } : {}),
    ...(requires.length > 0 ? { requires } : {}),
  };
}

/** Read one family's layout descriptor; `null` = an unknown kind (the family is
 *  then dropped rather than rendered as a row with no install path). */
function readLayout(raw: unknown): EngineCatalogLayout | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (src.kind === 'gguf-pack') {
    const packArgs = Array.isArray(src.packArgs)
      ? src.packArgs.filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('-'))
      : [];
    return {
      kind: 'gguf-pack',
      ...(packArgs.length > 0 ? { packArgs } : {}),
      ...(typeof src.packProfile === 'string' && src.packProfile ? { packProfile: src.packProfile } : {}),
    };
  }
  if (src.kind === 'gguf-inplace') {
    const mtp = Number(src.mtp);
    return {
      kind: 'gguf-inplace',
      ...(typeof src.arch === 'string' && src.arch ? { arch: src.arch } : {}),
      ...(Number.isInteger(mtp) && mtp > 0 ? { mtp } : {}),
    };
  }
  if (src.kind === 'ready-pack') {
    const roles = Array.isArray(src.roles)
      ? src.roles.filter((role): role is string => typeof role === 'string' && READY_ROLES.has(role))
      : [];
    return { kind: 'ready-pack', roles: [...new Set(roles)].sort() };
  }
  return null;
}

function readFamily(raw: unknown): EngineCatalogFamily | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.id !== 'string' || !src.id) return null;
  const layout = readLayout(src.layout);
  if (!layout) return null;
  const models = Array.isArray(src.models)
    ? src.models.map(readModel).filter((model): model is EngineCatalogModel => model !== null)
    : [];
  // A family with nothing to install and nothing to say is noise; a ready-pack
  // family with no model is a half-written table, not an answer.
  if (models.length === 0) return null;
  return {
    id: src.id,
    title: typeof src.title === 'string' && src.title ? src.title : src.id,
    by: typeof src.by === 'string' ? src.by : '',
    about: typeof src.about === 'string' ? src.about : '',
    ...(typeof src.license === 'string' && src.license ? { license: src.license } : {}),
    layout,
    models,
  };
}

/** Pure: the extractor's JSON -> the wire catalog. Exported for the tests. */
export function normalizeStrataCatalog(raw: unknown): EngineCatalog | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  if (!Array.isArray(src.families)) return null;
  const families = src.families.map(readFamily).filter((family): family is EngineCatalogFamily => family !== null);
  if (families.length === 0) return null;
  return {
    ...(typeof src.version === 'string' && src.version ? { version: src.version } : {}),
    families,
  };
}

/**
 * Run the bundle's extractor and return its stdout, or `null` when the
 * interpreter failed. The seam exists because a sandbox has no bundle to
 * execute (same pattern as the runtime's catalog override).
 */
type CatalogExtractor = (input: { root: string; python: string; ramGb: number; vramGb: number }) => string | null;

const runBundle: CatalogExtractor = (input) => {
  try {
    return execFileSync(input.python, ['-c', EXTRACTOR, input.root, String(input.ramGb), String(input.vramGb)], {
      cwd: input.root,
      timeout: 60_000,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PYTHONPATH: input.root, PYTHONIOENCODING: 'utf-8' },
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
};

let extractor: CatalogExtractor = runBundle;

/** Test seam: swap the bundle execution and drop every cached answer, so each
 *  test starts from a cold read. */
export function setCatalogExtractorForTests(fn?: CatalogExtractor): void {
  extractor = fn ?? runBundle;
  cache.clear();
}

/**
 * Read the installed bundle's catalog. `null` when the engine is not installed
 * (no bundle, no interpreter, no `setup.py`) or the extraction failed — the
 * console then shows no catalog tab, which is the truthful answer.
 */
export function readStrataCatalog(input: { root: string; python?: string; machine?: EngineCatalogMachine }): EngineCatalog | null {
  const setup = path.join(input.root, 'setup.py');
  if (!isFile(setup) || !input.python) return null;
  // The fit verdict is a function of THIS host, so the machine rides in the
  // cache key — a memory upgrade must re-read, not serve the old verdict.
  const ramGb = Number.isFinite(input.machine?.ramGb ?? NaN) ? Number(input.machine?.ramGb) : 0;
  const vramGb = Number.isFinite(input.machine?.vramGb ?? NaN) ? Number(input.machine?.vramGb) : 0;
  const key = `${signatureOf(input.root)}|${ramGb}|${vramGb}`;
  const hit = cache.get(key);
  if (hit && (hit.catalog !== null || Date.now() - hit.at < FAILURE_RETRY_MS)) {
    return hit.catalog;
  }
  let catalog: EngineCatalog | null = null;
  const stdout = extractor({ root: input.root, python: input.python, ramGb, vramGb });
  if (stdout != null) {
    const line = stdout.split(/\r?\n/).reverse().find((row) => row.startsWith(SENTINEL));
    if (line) {
      try {
        catalog = normalizeStrataCatalog(JSON.parse(line.slice(SENTINEL.length)));
      } catch {
        catalog = null;
      }
    }
  }
  // Insertion order is the eviction order (the retired bundle's signature goes
  // first after a vendor release); re-inserting moves this key to the tail so a
  // live entry is not evicted while it is in use.
  cache.delete(key);
  cache.set(key, { at: Date.now(), catalog });
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  return catalog;
}
