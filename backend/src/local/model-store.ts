/**
 * Local GGUF model registry + downloader (Local Models marketplace).
 *
 * A "model" here is one downloaded file from a HuggingFace repo — the unit
 * llama-server actually loads. Files live at
 * `<ocrHome>/models/<owner>/<name>/<filename>.gguf` and the registry at
 * `<ocrHome>/models/installed.json` mirrors the engine registry's shape.
 *
 * Downloads reuse the engine asset pipeline (`proxy/asset-download`): a
 * `.part` file plus a validator sidecar survive a cancel or a crash, the
 * next attempt resumes with `Range`/`If-Range`, and an LFS sha256 (the Hub
 * publishes it in the tree API) is verified before a record is written —
 * resume is never a way to serve spliced weights.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanupAssetPart,
  downloadAssetToFile,
  withAssetLock,
} from '../egress-proxy/asset-download.js';
import { hfFileUrl, isValidRepoId, parseGgufQuant, parseParamsB, SHARD_RE } from './hf.js';
import { engineById, enginePackSuffixes, engineSupportFor, launchableEngines } from './engines.js';
import { resolveEngineEnabled } from './settings.js';
import type { EngineServeVerdict } from './engine-runtime.js';
import { isGgufFileEntry, readGgufMetaCached, type GgufMeta } from './gguf.js';
import {
  draftCandidateFiles,
  llamaDraftChoiceUsable,
  matchDraftsOnDisk,
  type DraftMatch,
} from './draft-match.js';
import { resolveHfToken, resolveModelsDir } from './settings.js';
import { localTransport } from './transport.js';

/** Model weights run far past engine archives; 512GB is a sanity ceiling. */
const MAX_MODEL_BYTES = 512 * 1024 * 1024 * 1024;
/** Where an installed row came from (ADR-0043). `download` is the gateway's
 *  own Hub download into the models tree; every other value is an in-place
 *  import — the known on-disk library it was picked from, or the operator's
 *  own path. Stamped when the row is created, so moving a library later never
 *  rewrites history. */
export type ModelSource = 'download' | 'huggingface' | 'lmstudio' | 'ollama' | 'path';

/** The subset an import can stamp (`download` belongs to the downloader). */
export type ImportModelSource = Exclude<ModelSource, 'download'>;

/** Header facts cached on a model record after the first GGUF scan (the
 *  engine badges and the run planner read these without re-parsing). */
export interface InstalledModelMeta {
  /** When the header was read (ms epoch). */
  at: number;
  arch?: string;
  name?: string;
  layers?: number;
  maxCtx?: number;
  experts?: number;
  expertsUsed?: number;
  /** Attention geometry for the KV estimate (heads/kvHeads/headDim). */
  heads?: number;
  kvHeads?: number;
  headDim?: number;
  embedding?: number;
  /** Engines that can serve the file through the runner (ADR-0045). */
  runnable: string[];
  moe: boolean;
  /** Per-engine verdicts (serves / family / needsSetup / reason), so the
   *  console can explain a blocked engine without hardcoding its id. */
  engines?: Record<string, EngineServeVerdict>;
  /** Header-scan generation. Bumped whenever a gate's ANSWER can change for an
   *  unchanged file (a new engine, a widened family list, a new verdict field),
   *  so cached rows re-derive once instead of showing a stale "unsupported". */
  scanVersion?: number;
}

export interface InstalledModel {
  /** Registry key: `<repo>/<filename>` — unique, and the delete route's id. */
  id: string;
  /**
   * The model's short name (ADR-0044 §7) — ALWAYS present on a record written
   * by this build: assigned automatically from the file stem at install/import
   * (`deriveModelName`) and backfilled for older records at boot
   * (`migrateModelNames`). The gateway registration id is `local/<name>`, the
   * console's display name is the same token, and it is the name the launched
   * server answers as (`servedNameFor`) — one name, three planes.
   *
   * Optional on the TYPE only because a registry file written by an older
   * build (or hand-edited) can still lack it before the next boot backfill;
   * that window still routes through the legacy `local/<repo>/<filename>`
   * spelling. The registry key above never changes — runs, profiles and the
   * file on disk stay anchored to it, so a rename touches only the
   * gateway-visible id.
   */
  name?: string;
  repo: string;
  filename: string;
  /**
   * Where this row came from (ADR-0043). Absent only on records written before
   * the field existed; `backfillModelSources` stamps those once at boot.
   */
  source?: ModelSource;
  /**
   * Operator enable/disable switch. A disabled model is a registry row, not a
   * routable address: it stays installed on disk (downloads and storage are
   * untouched) but it is excluded from the `local` provider's registrations
   * (`localModelRegistrations`), so `/v1/models` omits it, no client request
   * can reach it, and the run page does not offer it. `false` means disabled —
   * the field is absent by default because an older build reading an entry
   * written before this feature must treat the model as enabled. Re-enabling
   * restores the registration through the same pool refresh as a rename.
   */
  enabled?: boolean;
  /** Absolute path of the stored file. */
  filePath: string;
  /**
   * EVERY file this install wrote, relative to the models root — shard
   * siblings, a ready-made pack's `pack/*.bin`, its PLE table and embedding.
   * `filePath` alone is the LAUNCH anchor, so deleting a row by it left the
   * rest on disk: a removed NVFP4 size reclaimed 6 GB of 128 GB. Absent on rows
   * written before this field (and on imports, whose files are the operator's),
   * where removal falls back to the anchor alone.
   */
  files?: string[];
  size: number;
  quant?: string;
  paramsB?: number;
  /** Bytes an interrupted earlier attempt had already fetched. */
  resumedFrom?: number;
  downloadedAt: number;
  meta?: InstalledModelMeta;
  /** Drafters this file can run, filled on import, download, and Detect. */
  draftMatch?: DraftMatch;
  /**
   * Operator-supplied launch profiles, keyed by engine id (ADR-0045 — the
   * generalised form of ADR-0044 §4). A profile lives on the RECORD, not in a
   * global setting, because its inputs are per-model build artifacts: the
   * profile is exactly as portable as the model it describes. Presence is what
   * lets that engine claim the file as runnable.
   */
  profiles?: Record<string, unknown>;
  /**
   * Host-side last-successful-launch form, keyed by engine id (ADR-0045).
   * Distinct from `profiles`: an engine profile is engine-owned shape (draft
   * choice, pack paths, …); these are the gateway launch-form knobs (ctx,
   * resource mode, ngl, …) so a gateway-placement engine that keeps no ctx in
   * its profile still reopens the form where the last Start / tune left it.
   */
  launchDefaults?: Record<string, LaunchDefaults>;
  /**
   * Recent successful launches, newest first, LRU-capped (LAUNCH_HISTORY_MAX).
   * Each entry is one (engine, target) + the submitted form, so an operator can
   * look back at parameter combinations that worked. Display/restore data
   * only: nothing in routing or the planner reads it, and `launchDefaults`
   * stays the single form-seeding source.
   */
  launchHistory?: LaunchHistoryEntry[];
  /**
   * The last Speed / Tune reading per engine, measured on this host. Display
   * only: nothing in routing or the planner reads it, and a header re-scan
   * leaves it alone (it is not a `meta` fact).
   */
  benchmarks?: Record<string, ModelBenchmark>;
}

/**
 * The run-page form slice remembered across visits. Same field names as
 * `LocalRunOptions` so a Start can round-trip without a translation table;
 * defined here so the store does not import the runner. Engine-private launch
 * knobs (flash attention, CPU threads, reasoning parsing) are NOT here: they
 * live in that engine's profile.
 */
export interface LaunchDefaults {
  ctx: number;
  ngl: number;
  kvCacheQ8: boolean;
  autoRestart: boolean;
  headroom: boolean;
  extraArgs: string[];
}

/** LRU cap for `launchHistory` — at most this many remembered launches per model. */
export const LAUNCH_HISTORY_MAX = 100;

/** One remembered successful launch: engine + target + the submitted form. */
export interface LaunchHistoryEntry extends LaunchDefaults {
  engine: string;
  target: string;
  /** Wall-clock when the launch succeeded (ms epoch). LRU recency field. */
  at: number;
}

export function modelsRoot(): string {
  return resolveModelsDir().dir;
}

function modelsStateFile(): string {
  return path.join(modelsRoot(), 'installed.json');
}

export function readInstalledModels(): Record<string, InstalledModel> {
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsStateFile(), 'utf8')) as Record<string, InstalledModel>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeInstalledModels(state: Record<string, InstalledModel>): void {
  fs.mkdirSync(modelsRoot(), { recursive: true });
  fs.writeFileSync(modelsStateFile(), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Every stored profile for one model. The single read path; the boot
 * migration re-keys the retired single-engine field into `profiles` first.
 * A migration whose WRITE failed leaves that field on disk, so the read still
 * folds it in: otherwise a disk-full/read-only boot would hide a live profile
 * for the whole process, which is worse than the inert data it would be if
 * nothing read it.
 */
export function profilesOf(row: InstalledModel): Record<string, unknown> {
  const profiles = row.profiles && typeof row.profiles === 'object' ? { ...row.profiles } : {};
  const legacy = (row as unknown as Record<string, unknown>).strata;
  if (profiles.strata === undefined && legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    profiles.strata = legacy;
  }
  return profiles;
}

/** The stored profile of one engine, or undefined when unset. */
export function profileFor(row: InstalledModel, engineId: string): unknown {
  return profilesOf(row)[engineId];
}

/**
 * Last-successful-launch form for one engine, or undefined when unset.
 */
export function launchDefaultsFor(row: InstalledModel, engineId: string): LaunchDefaults | undefined {
  const raw = row.launchDefaults?.[engineId];
  return raw ? normalizeLaunchDefaults(raw) ?? undefined : undefined;
}

/**
 * One real decode reading on THIS host — what the Speed button and Tune
 * measure. A measurement is a HOST fact (ADR-0045: the catalog carries no
 * machine-specific numbers), so it lives on the registry row, keyed by engine:
 * two engines can launch the same file at different speeds, and a header
 * re-scan (`metaFor`) never rewrites this field.
 */
export interface ModelBenchmark {
  tokPerSec: number;
  tokens: number;
  ms: number;
  /** The ctx the reading was taken at — a number out of a different ctx is not
   *  a prediction for this launch, and the card says which one it is. */
  ctx: number;
  /** The resource mode it was taken in. */
  headroom: boolean;
  /** Sample spread of the timed runs, when the reading was repeated. A mean
   *  without this is a single sample presented as a fact; the console renders
   *  it beside the number so the reading keeps its honesty after the job that
   *  took it is gone. Absent = one request. */
  stddev?: number;
  at: number;
}

/** The reading one engine has measured for this model, when one exists. */
export function benchmarkFor(row: InstalledModel, engineId: string): ModelBenchmark | undefined {
  const raw = row.benchmarks?.[engineId];
  return raw && typeof raw.tokPerSec === 'number' && Number.isFinite(raw.tokPerSec) && raw.tokPerSec > 0
    ? raw
    : undefined;
}

/**
 * Remember one measurement. Write failures are reported, never thrown: a Speed
 * reading the console cannot persist is still a valid answer on screen.
 */
export function recordModelBenchmark(
  modelId: string,
  engineId: string,
  value: { tokPerSec: number; tokens: number; ms: number; ctx: number; headroom: boolean; stddev?: number; at?: number },
): { ok: true } | { ok: false; error: string } {
  if (!Number.isFinite(value.tokPerSec) || value.tokPerSec <= 0) {
    return { ok: false, error: 'the reading has no valid tok/s value' };
  }
  const state = readInstalledModels();
  const record = state[modelId];
  if (!record) return { ok: false, error: `model '${modelId}' is not installed` };
  record.benchmarks = {
    ...(record.benchmarks ?? {}),
    [engineId]: {
      tokPerSec: value.tokPerSec,
      tokens: value.tokens,
      ms: value.ms,
      ctx: value.ctx,
      headroom: value.headroom,
      ...(Number.isFinite(value.stddev) && (value.stddev as number) >= 0 ? { stddev: value.stddev } : {}),
      at: value.at ?? Date.now(),
    },
  };
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'could not persist the measurement' };
  }
  return { ok: true };
}

/** Clamp one stored launch-defaults blob into a form the run page can seed. */
export function normalizeLaunchDefaults(raw: unknown): LaunchDefaults | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  const bool = (v: unknown, fallback: boolean): boolean =>
    typeof v === 'boolean' ? v : fallback;
  const ctx = Math.max(0, num(src.ctx, 0));
  const ngl = Math.max(-1, num(src.ngl, -1));
  const extraArgs = Array.isArray(src.extraArgs)
    ? src.extraArgs.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).slice(0, 32)
    : [];
  return {
    ctx,
    ngl,
    kvCacheQ8: bool(src.kvCacheQ8, true),
    autoRestart: bool(src.autoRestart, true),
    headroom: bool(src.headroom, true),
    extraArgs,
  };
}

/**
 * Set (or, with `null`, clear) the host-side launch form remembered for one
 * model × engine. Does not touch `profiles` or re-derive meta — these knobs
 * never change whether an engine can serve the file.
 */
export function setLaunchDefaults(
  id: string,
  engineId: string,
  raw: unknown
): { ok: true; model: InstalledModel } | { ok: false; code: string; error: string } {
  if (!engineById(engineId)) return { ok: false, code: 'unknown-engine', error: `unknown engine '${engineId}'` };
  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, code: 'model-missing', error: 'model is not installed' };

  const next: Record<string, LaunchDefaults> = { ...(record.launchDefaults ?? {}) };
  if (raw === null) {
    delete next[engineId];
  } else {
    const normalized = normalizeLaunchDefaults(raw);
    if (!normalized) return { ok: false, code: 'launch-defaults-invalid', error: 'launch defaults must be an object' };
    next[engineId] = normalized;
  }
  if (Object.keys(next).length === 0) delete record.launchDefaults;
  else record.launchDefaults = next;
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, code: 'write-failed', error: err instanceof Error ? err.message : 'could not persist launch defaults' };
  }
  return { ok: true, model: record };
}

/**
 * Remember one successful launch in the model's LRU history: an existing entry
 * with the same (engine, target) and identical form is touched to the front,
 * a differing one is re-inserted, and the list is trimmed to LAUNCH_HISTORY_MAX
 * (LRU — the least recently used entry is evicted first). Best-effort: a write
 * failure is reported, never thrown — the launch itself already succeeded.
 */
export function recordLaunchHistory(
  id: string,
  engineId: string,
  target: string,
  raw: unknown,
  at = Date.now()
): { ok: true } | { ok: false; error: string } {
  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, error: `model '${id}' is not installed` };
  const form = normalizeLaunchDefaults(raw);
  if (!form) return { ok: false, error: 'launch form is not a valid object' };

  const rest = (record.launchHistory ?? []).filter(
    (e) => !(e.engine === engineId && e.target === target && deepEqual(normalizeLaunchDefaults(e) ?? {}, form))
  );
  record.launchHistory = [{ engine: engineId, target, at, ...form }, ...rest].slice(0, LAUNCH_HISTORY_MAX);
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'could not persist launch history' };
  }
  return { ok: true };
}

/**
 * Current header-scan generation; see `InstalledModelMeta.scanVersion`.
 *
 * 3: a package engine's verdict stopped depending on a stored profile and
 * started depending on whether its workspace resolves on disk (ADR-0045 §8). A cached
 * row from generation 2 answers a question this build no longer asks, so it is
 * re-derived once rather than leaving the console on a stale "needs setup".
 *
 * 4: verdicts gained `buildable` (ADR-0045 §9 — the missing pack is one the
 * engine can build itself). A generation-3 row carries a pack refusal WITHOUT
 * the flag, so the console would never offer the build action until the row
 * was re-derived for another reason.
 *
 * 5: the engine's layout moved under the gateway home (ADR-0045 §13). A generation-4
 * row can say `serves: true` because the model file sat inside a developer
 * checkout the gateway no longer consults, and it never carries `buildable`
 * for a model whose only gap is the pack under the engine's data directory.
 *
 * Generation 5 is not a disk clock. A row scanned before the engine's
 * front-end landed still says it is missing after the file exists.
 * `verdictStale` re-derives that row on the next list; an engine install
 * rescans the registry outright (ADR-0045 §13).
 *
 * 6: a ready-made pack (NVFP4) became servable — its anchor is the DENSE half,
 * so the generation-5 MoE-header gate refuses it — and the projector scan
 * widened to the catalog download's `<owner>/<repo>` folders. A row cached
 * under generation 5 carries a refusal (or a text-only launch) this build no
 * longer gives.
 *
 * 7: a runnable model reports `preparable` (the draft layer it can still
 * build). Generation 6 was written by builds that predate the flag, so their
 * rows would never offer that build until something else re-derived them.
 *
 * 8: a refusal whose fix is an installation part carries `code` (+ the part it
 * clears), so the console translates it and links to the engines page. A
 * generation-7 row holds the same refusal as English prose only — the console
 * would fall back to an untranslated sentence and offer no jump until the row
 * was re-derived.
 *
 * 9: a shape family's tokenizer became a launch precondition (ADR-0045 §9 —
 * its files carry no vocabulary, so the gateway builds one). A generation-8 row
 * says `serves: true` for a model whose launch exits 2, and `verdictStale`
 * never re-resolves a serving row, so those rows would keep offering a launch
 * that cannot work until something else re-derived them.
 *
 * 10: a file another engine's catalog declares as a layout COMPONENT is no
 * longer a model for anybody else (`layoutComponentFor`). A generation-9 row
 * for a ready-made pack's dense half lists llama.cpp as runnable, and that
 * membership is what the row's own Run button and badges read.
 *
 * 11: the engine registry gained a registered engine ahead of llama.cpp (same
 * set, new order), so a cached `runnable` array keeps the old llama.cpp-first
 * order that
 * the Installed Models badges render. Re-derive once so the row matches the
 * picker's ordering.
 *
 * 12: the part a refusal clears became `part: { asset, name }` — the console
 * links by the asset id the engines page installs rather than rebuilding it from
 * `param`, and a code it has no copy for renders the generic part sentence with
 * the same jump. A generation-11 row carries `param` only, so an engine the
 * console never heard of would show prose with no way to install its fix.
 *
 * 13: a serving verdict may declare `capabilities` (ADR-0045) — the console
 * chips a provider from the union over the engines that serve it, and a cached
 * generation-12 verdict has the fact but not the field.
 *
 * 14: engines whose catalog declares `architectures` (ADR-0049) refuse an
 * unknown GGUF arch at the serve gate instead of at engine load time. A
 * generation-13 row still says `serves: true` for a file the engine will
 * reject mid-launch — the run picker keeps offering the engine for it.
 */
export const META_SCAN_VERSION = 16;

/**
 * A family match that does not serve is a function of the runtime on disk,
 * not of the GGUF header. Re-resolve it. A dense refusal is not: layout
 * resolution would disagree with the expert check and rescan forever.
 *
 * A SERVING row is normally final, with one exception: `preparable` is a disk
 * fact too (the draft layer either exists or it does not), and the layer can
 * appear without the gateway (the vendor's own installer, a copied folder).
 * Left alone, the row would keep offering a Pack that answers `nothing-to-do`
 * forever — the dead button this module exists to avoid.
 */
/** Whether any stored verdict's switch-refusal disagrees with the CURRENT
 *  switch state. A verdict that says "disabled" for an engine now enabled
 *  (or the reverse) is stale by definition — the switch is the one verdict
 *  input that changes without touching the disk, so it is checked live. */
function engineSwitchStale(engines: NonNullable<InstalledModelMeta['engines']>): boolean {
  for (const [engineId, verdict] of Object.entries(engines)) {
    if (!engineById(engineId)) continue;
    if (Boolean(verdict.switchRefused) === resolveEngineEnabled(engineId, engineById(engineId)?.enabledByDefault)) return true;
  }
  return false;
}

function engineVerdictStale(row: InstalledModel): boolean {
  const verdicts = row.meta?.engines;
  if (!verdicts) return false;
  for (const engine of launchableEngines()) {
    const verdict = verdicts[engine.id];
    // A missing verdict means this row was scanned BEFORE the engine was
    // registered — a fresh install, or an engine id that moved (the
    // `strata-engine` package registering engine `strata`, ADR-0049 §2). The
    // console resolves this block by the registry's id, so an absent key is a
    // model no engine can launch even though every engine is installed and
    // enabled; re-derive the block so the key set follows the registry.
    if (!verdict) return true;
    if (verdict.family !== true || verdict.code) continue;
    // An engine that derives launch inputs from disk facts declares the honest
    // check (a pack, the MTP layer). One cheap probe per runnable
    // row, never a full header re-walk.
    if (engine.runtime?.verdictStale?.({
      filePath: row.filePath,
      verdict,
      profile: profileFor(row, engine.id),
      meta: row.meta ?? null,
    })) return true;
  }
  return false;
}
/**
 * Whether a registry row's meta block can be derived (and re-derived).
 *
 * A `.gguf` is the ordinary case. A shape-pack family anchors on a
 * native pack (or a shape GGUF) that the engine reads DIRECTLY — the
 * engine's `serves()` resolves it from the layout, and the pinned catalog name
 * is what proves the file is that family's anchor. Gating the scan on `.gguf`
 * alone left those rows with NO verdict at all, so the console showed
 * "no engine can run this model" for a model the engine serves.
 */
function metaScannable(filePath: string): boolean {
  if (filePath.toLowerCase().endsWith('.gguf')) return true;
  // A shape-family anchor is scannable when a launchable engine's catalog
  // names its file. The old spelling compared the FULL path against the
  // catalog's basenames and only matched root-level files.
  const name = path.basename(filePath).toLowerCase();
  return launchableEngines().some((engine) =>
    engine.runtime?.catalog?.()?.families.some((family) =>
      family.models.some((model) => model.files.some((file) => path.basename(file.path).toLowerCase() === name))
    ) ?? false
  );
}

/** Read + cache the GGUF header facts for one record (badges, planner). */
function metaFor(row: InstalledModel): InstalledModelMeta {
  // The merged-tensor walk costs one extra header pass and gates a package
  // engine's Build Pack offer; no other engine reads this field.
  // Cached read: the cache is keyed by path + size + mtime, so a replaced or
  // grown file is re-read instead of answering a stale header. The rescan
  // paths below call this for EVERY installed model while the header itself
  // has not changed — without the cache a toggle flip re-walks every tensor
  // directory on the event loop (the /local-settings switch hang).
  const parsed = readGgufMetaCached(row.filePath, { mergedTensors: true });
  const support = engineSupportFor(row.filePath, parsed.ok ? parsed : null, profilesOf(row));
  return {
    at: Date.now(),
    scanVersion: META_SCAN_VERSION,
    ...(parsed.arch ? { arch: parsed.arch } : {}),
    ...(parsed.name ? { name: parsed.name } : {}),
    ...(parsed.layers != null ? { layers: parsed.layers } : {}),
    ...(parsed.maxCtx != null ? { maxCtx: parsed.maxCtx } : {}),
    ...(parsed.experts != null ? { experts: parsed.experts } : {}),
    ...(parsed.expertsUsed != null ? { expertsUsed: parsed.expertsUsed } : {}),
    ...(parsed.heads != null ? { heads: parsed.heads } : {}),
    ...(parsed.kvHeads != null ? { kvHeads: parsed.kvHeads } : {}),
    ...(parsed.headDim != null ? { headDim: parsed.headDim } : {}),
    ...(parsed.embedding != null ? { embedding: parsed.embedding } : {}),
    runnable: support.runnable,
    moe: support.moe,
    engines: support.engines,
    // The deprecated family flag is deliberately not re-derived: every family claim now
    // lives in the per-engine verdict, so no shared field names an engine.
  };
}

/** Whether two meta blocks differ in any fact that matters. The `at` stamp is
 *  bookkeeping, not a fact — comparing everything else lets a rescan skip a
 *  row whose verdicts the new scan re-derived identically. */
function metaDiffers(a: InstalledModelMeta | undefined, b: InstalledModelMeta): boolean {
  if (!a) return true;
  if (a.scanVersion !== b.scanVersion) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof InstalledModelMeta>;
  for (const key of keys) {
    if (key === 'at') continue;
    if (!deepEqual(a[key], b[key])) return true;
  }
  return false;
}

function deepEqual(x: unknown, y: unknown): boolean {
  if (x === y) return true;
  if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
  const ak = Object.keys(x as object);
  const bk = Object.keys(y as object);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => k in (y as object) && deepEqual((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
}

/** Drop registry rows whose file vanished (manual cleanup keeps the list honest). */
export function listInstalledModels(): InstalledModel[] {
  const state = readInstalledModels();
  let dirty = false;
  const rows = Object.values(state).filter((row) => {
    try {
      return fs.statSync(row.filePath).isFile();
    } catch {
      delete state[row.id];
      dirty = true;
      return false;
    }
  });
  // Lazy header scan: a record without meta gets one, persisted back so the
  // next list call is a pure registry read. Downloads are sha-verified, so a
  // cached header cannot go stale under the same path for downloaded rows.
  // `engines` is the ADR-0045 verdict block and `scanVersion` its generation —
  // a row cached before either existed, or by a gate that has since widened
  // (ADR-0045 §6), is re-derived once, so an upgrade never leaves the console
  // showing a verdict the current code would no longer give.
  for (const row of rows) {
    const stale = !row.meta || !row.meta.engines || row.meta.scanVersion !== META_SCAN_VERSION || engineVerdictStale(row)
      // A switch-refused verdict is a fact about the switch state AT SCAN TIME,
      // not about the disk: a flip never rescans, so the lazy scan re-derives
      // any row whose stored verdicts disagree with the CURRENT switch state.
      // (Without this, a verdict written while an engine was disabled pins that
      // refusal forever — the engine is re-enabled, the backend would serve,
      // and the console picker still reads the frozen "disabled".)
      || engineSwitchStale(row.meta.engines);
    if (stale && metaScannable(row.filePath)) {
      row.meta = metaFor(row);
      state[row.id] = row;
      dirty = true;
    }
  }
  if (dirty) {
    try {
      writeInstalledModels(state);
    } catch {
      // A failed write only re-runs the scan next time.
    }
  }
  // Newest first: the displayed date IS the sort key, so the card order and
  // the tertiary meta line never disagree (a download sorts by fetch time, an
  // import by the file's own mtime). Registry id is the stable tiebreak.
  return rows.sort((a, b) => b.downloadedAt - a.downloadedAt || a.id.localeCompare(b.id));
}

/** Storage used by the models directory, best effort (the card footer). */
export function modelsDiskUsage(): number {
  let total = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, depth + 1);
      else if (entry.isFile() && !entry.name.endsWith('.json')) {
        try {
          total += fs.statSync(abs).size;
        } catch {
          // A file that vanished mid-walk contributes nothing.
        }
      }
    }
  };
  walk(modelsRoot(), 0);
  return total;
}

export type ModelDownloadStage = 'download' | 'finalize';

export type ModelDownloadEvent =
  | { type: 'stage'; stage: ModelDownloadStage; asset: string }
  | { type: 'download-start'; asset: string; total: number }
  | { type: 'progress'; asset: string; downloaded: number; total: number }
  | { type: 'stage'; stage: 'finalize' };

export interface DownloadModelOptions {
  repo: string;
  filename: string;
  /** Pinned commit (`resolve/<sha>` instead of `resolve/main`). */
  revision?: string;
  /** Expected total size + digest from the tree API (drive the verifier). */
  size?: number;
  sha256?: string;
  signal?: AbortSignal;
  onEvent?: (event: ModelDownloadEvent) => void;
}

export type DownloadModelResult =
  | { ok: true; installed: InstalledModel; resumedFrom: number }
  | { ok: false; code: string; error: string };

/** One filename segment relative to the repo root — no traversal, no absolute. */
function validRepoFile(filename: string): boolean {
  const normalized = filename.replace(/\\/g, '/');
  return !!normalized && !normalized.startsWith('/') && !normalized.split('/').some((seg) => seg === '..' || seg === '');
}

type DownloadFileOutcome =
  | { ok: true; filePath: string; size: number; resumedFrom: number }
  | { ok: false; code: string; error: string };

/**
 * The content index: sha256 → the file already on disk that carries it.
 *
 * An engine catalog routinely pins ONE file into several models (vendor repos
 * may share a 51 GB n-gram table and a 1.3 GB embedding; the vendor links them
 * instead of downloading twice). Without this, the second size of a
 * family costs another 52 GB of disk for bytes that are already there. Entries
 * are written ONLY after a download verified its digest, so an index hit is a
 * verified file, never a guess.
 */
interface ContentIndexEntry {
  /** Path relative to the models root. */
  rel: string;
  size: number;
}

function contentIndexFile(): string {
  return path.join(modelsRoot(), 'catalog-files.json');
}

function readContentIndex(): Record<string, ContentIndexEntry> {
  try {
    const parsed = JSON.parse(fs.readFileSync(contentIndexFile(), 'utf8')) as Record<string, ContentIndexEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Record one verified file, keyed by its digest. Best effort: a failed write
 *  only costs a future re-download. Written to a temp file and renamed, so a
 *  crash mid-write cannot leave a truncated index (a torn JSON would silently
 *  switch deduplication off until the next install rewrote it). */
function rememberContent(sha256: string, filePath: string, size: number): void {
  const target = contentIndexFile();
  try {
    const index = readContentIndex();
    index[sha256] = { rel: path.relative(modelsRoot(), filePath), size };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(index, null, 2)}\n`);
    fs.renameSync(temp, target);
  } catch {
    // The download itself succeeded; the index is an optimisation.
    try {
      fs.rmSync(`${target}.${process.pid}.tmp`, { force: true });
    } catch {
      // an orphan temp file is harmless
    }
  }
}

/** The on-disk copy of a digest, when it is still there, the right size, AND
 *  still carries that digest's verification mark.
 *
 *  The mark is what makes this safe to hard-link into another model: the index
 *  is a convenience record written after a verified download, while the `.sha256`
 *  sidecar is the per-file claim that THIS path was verified. Requiring it means
 *  a file the gateway never verified (copied in by hand, restored from a backup
 *  without its sidecar, written by another tool) is never propagated as
 *  "verified bytes". Neither record is a live hash — re-reading a 51 GB file on
 *  every install would defeat the dedupe — so this detects an unproven file, not
 *  a same-length rewrite that keeps its mark. */
function contentHit(sha256: string, size?: number): string | undefined {
  const entry = readContentIndex()[sha256];
  if (!entry) return undefined;
  if (size != null && entry.size !== size) return undefined;
  const abs = path.join(modelsRoot(), entry.rel);
  if (!verifiedAs(abs, sha256, size ?? entry.size)) return undefined;
  return abs;
}

/** The files one install wrote, as paths relative to the models root, always with
 *  `/` separators (a record is portable text; Windows separators would differ
 *  from the `repo/file` spelling everywhere else). A path outside the root is
 *  dropped: removal only ever deletes inside it, and a record must not carry an
 *  entry the delete path would refuse anyway. */
function repoRelativeFiles(done: Array<{ filePath: string }>): string[] {
  const root = path.resolve(modelsRoot());
  const out: string[] = [];
  for (const entry of done) {
    const abs = path.resolve(entry.filePath);
    if (!abs.startsWith(root + path.sep)) continue;
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (rel && !out.includes(rel)) out.push(rel);
  }
  return out;
}

/**
 * Download one repo file into the models tree WITHOUT registering it.
 * Concurrent calls for the SAME destination serialise on the final path
 * (two tabs must not interleave `.part` writes); different files download
 * side by side. Split-weight shards land as plain files here — the caller
 * registers once it has the whole group (or, for one file, right away).
 */
/** Sidecar a verified file carries: the digest that was actually checked against
 *  its bytes. It is what lets a re-run skip a multi-GB file WITHOUT trusting its
 *  size alone — and what stops a corrupted file from being hard-linked into
 *  another model as "verified bytes" (the dedupe chain's whole premise). Written
 *  only after `downloadAssetToFile` verified the digest. */
function verifiedMarkPath(filePath: string): string {
  return `${filePath}.sha256`;
}

function writeVerifiedMark(filePath: string, sha256: string): void {
  try {
    fs.writeFileSync(verifiedMarkPath(filePath), `${sha256}\n`);
  } catch {
    // A missing mark only costs one re-download later.
  }
}

/** True when this exact file was verified against `sha256` (a mark, no rehash). */
function verifiedAs(filePath: string, sha256: string, size?: number): boolean {
  try {
    if (size != null && fs.statSync(filePath).size !== size) return false;
    const mark = fs.readFileSync(verifiedMarkPath(filePath), 'utf8').trim().toLowerCase();
    return mark === sha256.toLowerCase();
  } catch {
    return false;
  }
}

async function downloadRepoFile(
  repo: string,
  filename: string,
  opts: { revision?: string; size?: number; sha256?: string; signal?: AbortSignal; onEvent?: (event: ModelDownloadEvent) => void },
): Promise<DownloadFileOutcome> {
  const emit = (event: ModelDownloadEvent) => opts.onEvent?.(event);
  const [owner, name] = repo.split('/');
  const finalPath = path.join(modelsRoot(), owner, name, filename);
  const partPath = `${finalPath}.part`;

  return withAssetLock(finalPath, async () => {
    // 1. Already here and PROVEN: a file of the pinned size whose verification
    //    mark carries the pinned digest needs no transfer. Size alone is not
    //    enough — a truncated or foreign file of the same byte count would be
    //    accepted here and then hard-linked into other models as "verified".
    //    Without a digest (a Hub download re-run) the old size check still
    //    applies, because there is nothing better to compare against.
    if (opts.size != null) {
      try {
        if (fs.statSync(finalPath).isFile() && fs.statSync(finalPath).size === opts.size) {
          const proven = opts.sha256 ? verifiedAs(finalPath, opts.sha256, opts.size) : false;
          if (proven) {
            rememberContent(opts.sha256!, finalPath, opts.size);
            return { ok: true, filePath: finalPath, size: opts.size, resumedFrom: 0 };
          }
          if (!opts.sha256) {
            return { ok: true, filePath: finalPath, size: opts.size, resumedFrom: 0 };
          }
          // Size matches but the mark does not: re-download over it (the
          // downloader verifies the digest and replaces the file).
        }
      } catch {
        // absent — download it
      }
    }
    // 2. Another model in this tree already holds these exact bytes (the
    //    engine catalog pins one file into several sizes): LINK it. A hard
    //    link costs no bytes and keeps both models independently removable,
    //    because the inode survives either unlink.
    if (opts.sha256) {
      const shared = contentHit(opts.sha256, opts.size);
      if (shared && path.resolve(shared) !== path.resolve(finalPath)) {
        emit({ type: 'stage', stage: 'finalize' });
        try {
          fs.mkdirSync(path.dirname(finalPath), { recursive: true });
          fs.linkSync(shared, finalPath);
          const size = fs.statSync(finalPath).size;
          // The source was verified, and the inode is the same bytes: the mark
          // is carried over so this copy is provably verified too.
          writeVerifiedMark(finalPath, opts.sha256);
          rememberContent(opts.sha256, finalPath, size);
          return { ok: true, filePath: finalPath, size, resumedFrom: 0 };
        } catch {
          // A different volume, or no hard links on this filesystem: fall
          // through and download normally. Correctness never depends on it.
        }
      }
    }
    emit({ type: 'stage', stage: 'download', asset: filename });
    let result;
    try {
      result = await downloadAssetToFile({
        url: hfFileUrl(repo, filename, opts.revision),
        partPath,
        // The market's egress, not a bare `fetch`: a download that dialed direct
        // while the list went through the proxy would be the same leak with a
        // nicer UI. Resolved per attempt, so a console flip applies to the
        // next file without a restart.
        fetchImpl: localTransport(),
        maxBytes: MAX_MODEL_BYTES,
        headers: {
          'User-Agent': 'omnicell-router',
          // The console-configured token (settings chain) is what unlocks a
          // gated repo — the env var alone used to leave page-set tokens dead.
          ...(resolveHfToken().token ? { Authorization: `Bearer ${resolveHfToken().token}` } : {}),
        },
        ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        onProgress: (downloaded, total) => {
          emit({ type: 'progress', asset: filename, downloaded, total });
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'download failed';
      return { ok: false, code: 'download-failed', error: message };
    }
    if (!result.ok) return { ok: false, code: result.code, error: result.error };

    emit({ type: 'stage', stage: 'finalize' });
    try {
      // A catalog file may live in a per-model subfolder of the repo.
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      // Rename, don't copy: a finished 20GB part must not be written twice.
      fs.renameSync(partPath, finalPath);
      cleanupAssetPart(partPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'move failed';
      return { ok: false, code: 'install-failed', error: `could not move the download into place (${message})` };
    }
    // Verified bytes only: `downloadAssetToFile` checked the digest above.
    if (opts.sha256) {
      writeVerifiedMark(finalPath, opts.sha256);
      rememberContent(opts.sha256, finalPath, result.size);
    }
    return { ok: true, filePath: finalPath, size: result.size, resumedFrom: result.resumedFrom };
  });
}

/**
 * Drop a stored draft choice only when it is PROVABLY unusable (see the two
 * predicates in `draft-match.ts`). What is on disk decides what the picker
 * offers, never what the profile keeps: a draft GGUF outside the models root and
 * a drafting mode whose layer has not been fetched yet are both legitimate, and
 * a re-scan must not erase either (ADR-0045: Detect "does not remove a choice").
 */
function pruneDraftChoice(row: InstalledModel): boolean {
  let pruned = false;
  const llama = row.profiles?.llamacpp;
  if (llama && typeof llama === 'object' && !Array.isArray(llama)) {
    const profile = llama as Record<string, unknown>;
    if (!llamaDraftChoiceUsable(profile.specType, profile.draftModel)) {
      delete profile.specType;
      pruned = true;
    }
  }
  for (const engine of launchableEngines()) {
    const prune = engine.runtime?.pruneProfile;
    if (!prune) continue;
    const raw = (row.profiles?.[engine.id] ?? (row as unknown as Record<string, unknown>)[engine.id]) as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object') continue;
    for (const key of prune(raw)) {
      delete raw[key];
      pruned = true;
    }
  }
  return pruned;
}

/** Where drafters that belong to no single model are kept (ADR-0045): a
 *  `drafts/` folder beside the models root, read ONE level deep on every
 *  pairing pass. A recursive walk of the models tree would stat every shard of
 *  every install to find one head file. */
export function draftsDir(): string {
  return path.join(resolveModelsDir().dir, 'drafts');
}

/** Header facts for one candidate file. A registered file answers from the
 *  registry's cached meta (no disk read); anything else goes through the
 *  bounded header memo, so the console's plan refresh never re-parses a
 *  multi-megabyte tokenizer section. */
function draftMetaOf(filePath: string, byPath: Map<string, GgufMeta>, registryName?: string): GgufMeta {
  const key = path.resolve(filePath);
  const cached = byPath.get(key);
  if (cached) return cached;
  const meta = registryName ? { ok: true, name: registryName } : readGgufMetaCached(filePath);
  byPath.set(key, meta);
  return meta;
}

/** The pairing for ONE row: the registry, the drafter-looking files beside it,
 *  and the shared `drafts/` folder. */
function pairDraftMatch(
  row: InstalledModel,
  rows: InstalledModel[],
  byPath: Map<string, GgufMeta>,
  registered: ReadonlySet<string>,
): DraftMatch {
  const others = [
    ...rows.filter((other) => other.id !== row.id).map((other) => ({
      filePath: other.filePath,
      filename: other.filename,
      meta: draftMetaOf(other.filePath, byPath, other.meta?.name),
    })),
    ...draftCandidateFiles(row.filePath, registered, { extraDirs: [draftsDir()] }).map((file) => ({
      filePath: file.filePath,
      filename: file.filename,
      meta: draftMetaOf(file.filePath, byPath),
    })),
  ];
  return matchDraftsOnDisk({
    filename: row.filename,
    meta: draftMetaOf(row.filePath, byPath),
    others,
  });
}

function sameDraftMatch(a: DraftMatch, b: DraftMatch): boolean {
  const sameList = (x: string[] = [], y: string[] = []): boolean =>
    x.length === y.length && x.every((value, index) => value === y[index]);
  const engines = new Set([...Object.keys(a.choices), ...Object.keys(b.choices)]);
  for (const engine of engines) {
    if (!sameList(a.choices[engine], b.choices[engine])) return false;
  }
  const kinds = new Set([...Object.keys(a.files), ...Object.keys(b.files)]);
  for (const kind of kinds) {
    if (a.files[kind] !== b.files[kind]) return false;
  }
  return true;
}

/** Re-pair every installed model with the drafters currently on disk.
 *  Does not write a draft choice into the profile: absent `specType` is
 *  AUTO and resolves from `draftMatch` at launch (ADR-0045). */
export function refreshDraftMatches(): InstalledModel[] {
  const state = readInstalledModels();
  const rows = Object.values(state);
  // One header read per FILE, shared by every pairing pass: the same draft next
  // to two models (or the same file listed twice) is parsed once.
  const byPath = new Map<string, GgufMeta>();
  const registered = new Set(rows.map((row) => path.resolve(row.filePath)));
  for (const row of rows) {
    const match = pairDraftMatch(row, rows, byPath, registered);
    pruneDraftChoice(row);
    row.draftMatch = match;
  }
  writeInstalledModels(state);
  return Object.values(state);
}

/**
 * Re-pair ONE row — the cheap scan the console's plan and a launch ask for.
 *
 * A drafter is normally downloaded AFTER its target, and the pairing used to
 * refresh only on import/download/Detect: until the operator pressed Rescan, a
 * launch in Auto mode silently drafted nothing. This repeats the same scan for
 * one model on the request path (registry meta is cached, unregistered
 * candidates go through the header memo), and writes the registry ONLY when the
 * pairing actually changed — so a plan refresh does not rewrite the file.
 */
export function refreshDraftMatchFor(modelId: string): InstalledModel | null {
  const state = readInstalledModels();
  const row = state[modelId];
  if (!row) return null;
  const rows = Object.values(state);
  const registered = new Set(rows.map((other) => path.resolve(other.filePath)));
  const match = pairDraftMatch(row, rows, new Map<string, GgufMeta>(), registered);
  const pruned = pruneDraftChoice(row);
  if (!pruned && row.draftMatch && sameDraftMatch(row.draftMatch, match)) return row;
  row.draftMatch = match;
  writeInstalledModels(state);
  return row;
}

/** Write one registry row; the files on disk are the caller's responsibility. */
function registerInstalled(model: Omit<InstalledModel, 'downloadedAt'>): DownloadModelResult {
  const installed: InstalledModel = { ...model, source: model.source ?? 'download', downloadedAt: Date.now() };
  try {
    const state = readInstalledModels();
    const previous = state[installed.id];
    // A re-install (resume, upgrade) keeps the name the operator already sees
    // — only a record that never had one is named here.
    if (previous?.name !== undefined) installed.name = previous.name;
    state[installed.id] = installed;
    if (installed.name === undefined) deriveModelName(state, installed);
    writeInstalledModels(state);
    try {
      const refreshed = refreshDraftMatches().find((row) => row.id === installed.id);
      if (refreshed) Object.assign(installed, refreshed);
    } catch {
      // The row is already stored. A pairing failure leaves it unmatched.
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'state write failed';
    return { ok: false, code: 'install-failed', error: `model downloaded but the record write failed (${message})` };
  }
  return { ok: true, installed, resumedFrom: installed.resumedFrom ?? 0 };
}

/**
 * Download one repo file into the models tree and register it. Concurrent
 * calls for the SAME destination serialise on the final path (two tabs must
 * not interleave `.part` writes); different files download side by side.
 */
export async function downloadHfModel(opts: DownloadModelOptions): Promise<DownloadModelResult> {
  if (!isValidRepoId(opts.repo)) return { ok: false, code: 'invalid-model', error: `invalid model id '${opts.repo}'` };
  if (!validRepoFile(opts.filename)) return { ok: false, code: 'invalid-file', error: `invalid file name '${opts.filename}'` };
  const filename = opts.filename.replace(/\\/g, '/');
  const guarded = diskGuardFor(opts.repo, [{ path: filename, ...(opts.size != null ? { size: opts.size } : {}), ...(opts.sha256 ? { sha256: opts.sha256 } : {}) }]);
  if (guarded) return guarded;
  const result = await downloadRepoFile(opts.repo, filename, {
    ...(opts.revision ? { revision: opts.revision } : {}),
    ...(opts.size != null ? { size: opts.size } : {}),
    ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  });
  if (!result.ok) return result;
  return registerInstalled({
    id: `${opts.repo}/${filename}`,
    repo: opts.repo,
    filename,
    filePath: result.filePath,
    size: result.size,
    ...(parseGgufQuant(filename) ? { quant: parseGgufQuant(filename) } : {}),
    ...(parseParamsB(filename) ?? parseParamsB(opts.repo)
      ? { paramsB: parseParamsB(filename) ?? parseParamsB(opts.repo) }
      : {}),
    ...(result.resumedFrom > 0 ? { resumedFrom: result.resumedFrom } : {}),
  });
}

export interface DownloadModelGroupOptions {
  repo: string;
  /** Ordered shard parts, shard 1 first; each `{path, size?, sha256?}`. */
  parts: Array<{ path: string; size?: number; sha256?: string }>;
  /** Pinned commit (`resolve/<sha>` instead of `resolve/main`). */
  revision?: string;
  signal?: AbortSignal;
  onEvent?: (event: ModelDownloadEvent) => void;
}

/**
 * Download a split-weight group (…-00001-of-00002.gguf …) and register ONE
 * model anchored at shard 1 — llama-server handed that path discovers the
 * siblings itself. Shards fetch sequentially (one `.part` stream at a time);
 * a mid-group failure keeps every staged part on disk, so the next attempt
 * resumes each shard where it stopped. Progress reports cumulative bytes
 * against the whole group.
 */
export async function downloadHfModelGroup(opts: DownloadModelGroupOptions): Promise<DownloadModelResult> {
  if (!isValidRepoId(opts.repo)) return { ok: false, code: 'invalid-model', error: `invalid model id '${opts.repo}'` };
  const parts = opts.parts.filter((part) => validRepoFile(part.path));
  if (parts.length < 2) return { ok: false, code: 'invalid-file', error: 'a split group needs at least two shard parts' };
  const firstMatch = SHARD_RE.exec(path.basename(parts[0].path));
  if (!firstMatch || Number(firstMatch[2]) !== 1) {
    return { ok: false, code: 'invalid-file', error: `group must be ordered with shard 1 first ('${parts[0].path}')` };
  }
  const baseName = firstMatch[1];
  // The group key: same base name and shard count on every part.
  for (const part of parts) {
    const match = SHARD_RE.exec(path.basename(part.path));
    if (!match || match[1].toLowerCase() !== baseName.toLowerCase() || Number(match[3]) !== parts.length) {
      return { ok: false, code: 'invalid-file', error: `inconsistent shard group ('${part.path}')` };
    }
  }

  // Check the WHOLE group, not shard 1: a 3-shard 119.9 GiB install must be
  // refused up front even when shard 1 alone would fit on the volume.
  const guarded = diskGuardFor(opts.repo, parts);
  if (guarded) return guarded;

  const emit = (event: ModelDownloadEvent) => opts.onEvent?.(event);
  const groupTotal = parts.reduce((sum, part) => sum + (part.size ?? 0), 0);
  const doneFiles: Array<{ filePath: string; size: number; resumedFrom: number }> = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const completedBefore = doneFiles.reduce((sum, done) => sum + done.size, 0);
    const result = await downloadRepoFile(opts.repo, part.path.replace(/\\/g, '/'), {
      ...(opts.revision ? { revision: opts.revision } : {}),
      ...(part.size != null ? { size: part.size } : {}),
      ...(part.sha256 ? { sha256: part.sha256 } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      onEvent: (event) => {
        // Rewrite per-part progress into group-cumulative bytes so the bar
        // climbs monotonically to the real total instead of resetting per shard.
        if (event.type === 'progress') {
          emit({
            type: 'progress',
            asset: part.path,
            downloaded: completedBefore + event.downloaded,
            total: groupTotal > 0 ? groupTotal : event.total,
          });
        } else {
          emit(event);
        }
      },
    });
    if (!result.ok) {
      return { ok: false, code: result.code, error: `${part.path}: ${result.error}` };
    }
    doneFiles.push(result);
  }

  const primary = parts[0].path.replace(/\\/g, '/');
  const size = doneFiles.reduce((sum, done) => sum + done.size, 0);
  const resumedFrom = doneFiles.reduce((sum, done) => sum + done.resumedFrom, 0);
  return registerInstalled({
    id: `${opts.repo}/${primary}`,
    repo: opts.repo,
    filename: primary,
    filePath: doneFiles[0].filePath,
    // Every shard: removing a split model must reclaim all of it, not just the
    // anchor llama-server is handed.
    files: repoRelativeFiles(doneFiles),
    size,
    ...(parseGgufQuant(baseName) ? { quant: parseGgufQuant(baseName) } : {}),
    ...(parseParamsB(baseName) ?? parseParamsB(opts.repo)
      ? { paramsB: parseParamsB(baseName) ?? parseParamsB(opts.repo) }
      : {}),
    ...(resumedFrom > 0 ? { resumedFrom } : {}),
  });
}

/**
 * Bytes available on the volume holding `dir` (the nearest existing ancestor is
 * measured for a directory that does not exist yet). `undefined` when the
 * platform cannot answer — a missing reading must never refuse an install.
 */
export function freeDiskBytes(dir: string): number | undefined {
  let probe = path.resolve(dir);
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const stats = fs.statfsSync(probe);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return undefined;
      probe = parent;
    }
  }
  return undefined;
}

/** Disk headroom kept free beyond the bytes an install writes: a full volume
 *  makes every unrelated write (registry, logs, captures) fail too. */
export const INSTALL_DISK_MARGIN_BYTES = 1024 * 1024 * 1024;

/** Bytes that still have to be written for a set of files a download is about
 *  to place under `repo`. A file already on disk at the pinned size counts only
 *  when its digest is proven (or none was pinned); a resumed `.part` contributes
 *  only its remaining tail. The three download entry points share this so an
 *  install refused on one cannot slip through another. */
function bytesStillNeeded(
  repo: string,
  wanted: Array<{ path: string; size?: number; sha256?: string }>,
): number {
  return wanted.reduce((sum, file) => {
    if (file.size == null) return sum;
    const rel = file.path.replace(/\\/g, '/');
    const finalPath = path.join(modelsRoot(), ...repo.split('/'), ...rel.split('/'));
    try {
      if (fs.statSync(finalPath).size === file.size) {
        // A size match counts only when the file was PROVEN (or when the
        // download pins no digest): a half-written file of the right length
        // must not make this install look complete.
        if (!file.sha256 || verifiedAs(finalPath, file.sha256, file.size)) return sum;
      }
    } catch {
      // not on disk
    }
    if (file.sha256 && contentHit(file.sha256, file.size)) return sum;
    // A resumed install already holds part of the file: count only the tail,
    // or a 129 GB download stopped at 90% is refused on a volume that has room
    // for the last 13 GB.
    let resumedBytes = 0;
    try {
      resumedBytes = fs.statSync(`${finalPath}.part`).size;
    } catch {
      resumedBytes = 0;
    }
    return sum + Math.max(0, file.size - Math.max(0, resumedBytes));
  }, 0);
}

/** GiB with one decimal — the SAME unit label the console uses (`fmtGiB`).
 *  A decimal-GB figure here made a 119.9 GiB row read as "needs 130 GB" and
 *  look like a false alarm. */
const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * Refuse an install up front when the volume cannot hold the bytes still to
 * write. Every download entry point (HF single file, HF shard group, engine
 * catalog) calls this BEFORE moving a byte; a missing disk reading never
 * refuses. The message names the file count so a multi-shard install is not
 * mistaken for the size of the shard-1 file shown on the Hub page.
 */
export function diskGuardFor(
  repo: string,
  wanted: Array<{ path: string; size?: number; sha256?: string }>,
): DownloadModelResult | null {
  const stillNeeded = bytesStillNeeded(repo, wanted);
  if (stillNeeded <= 0) return null;
  const free = freeDiskBytes(modelsRoot());
  const needed = stillNeeded + INSTALL_DISK_MARGIN_BYTES;
  if (free == null || free >= needed) return null;
  return {
    ok: false,
    code: 'insufficient-disk',
    error: `not enough space in ${modelsRoot()}: this install needs ${gib(needed)} (${wanted.length} files, ${gib(stillNeeded)} + 1 GiB headroom), only ${gib(free)} free`,
  };
}

/**
 * Install one model from an engine's OWN catalog (ADR-0045 §5): every file the
 * engine pinned, at the engine's commit, verified against the engine's digests,
 * registered as ONE model anchored at shard 1. An engine catalog answers an
 * exact file list, so this path does no tree lookup and no guesswork — what the
 * engine would have downloaded is what lands here, and a mismatch fails the
 * install instead of producing a model the engine would refuse.
 */
export interface CatalogModelDownloadOptions {
  repo: string;
  revision?: string;
  /** The pinned files, shard 1 first. */
  files: Array<{ path: string; size?: number; sha256?: string }>;
  /** The file the registry row is anchored at (a ready-made pack anchors its
   *  dense GGUF; everything else anchors shard 1). Absent = the first file. */
  anchor?: string;
  /** The vision projector the engine pairs with the model, when it has one. */
  mmproj?: { path: string; size?: number; sha256?: string };
  signal?: AbortSignal;
  onEvent?: (event: ModelDownloadEvent) => void;
}

export async function downloadCatalogModel(opts: CatalogModelDownloadOptions): Promise<DownloadModelResult> {
  if (!isValidRepoId(opts.repo)) return { ok: false, code: 'invalid-model', error: `invalid model id '${opts.repo}'` };
  const files = opts.files.filter((file) => validRepoFile(file.path));
  if (files.length === 0) return { ok: false, code: 'invalid-file', error: 'the catalog entry names no downloadable file' };
  // The declared anchor IS the launch argument (`--native` / `--pack`), so a
  // value that is not one of the pinned files is refused — falling back to
  // `files[0]` would hand the engine a different file than the catalog chose.
  const declaredAnchor = opts.anchor?.replace(/\\/g, '/');
  if (declaredAnchor && !files.some((file) => file.path.replace(/\\/g, '/') === declaredAnchor)) {
    return { ok: false, code: 'invalid-file', error: `the declared anchor '${opts.anchor}' is not one of the pinned files` };
  }
  const wanted = opts.mmproj && validRepoFile(opts.mmproj.path) ? [...files, opts.mmproj] : files;
  const total = wanted.reduce((sum, file) => sum + (file.size ?? 0), 0);
  // A 129 GB install on a fuller disk fails at 90% and leaves the operator with
  // nothing but a `.part` and a full volume. Refuse up front — same guard the
  // HF single-file and shard-group paths use.
  const guarded = diskGuardFor(opts.repo, wanted);
  if (guarded) return guarded;

  const doneFiles: Array<{ filePath: string; size: number; resumedFrom: number }> = [];
  for (let index = 0; index < wanted.length; index += 1) {
    const file = wanted[index];
    const completedBefore = doneFiles.reduce((sum, done) => sum + done.size, 0);
    const result = await downloadRepoFile(opts.repo, file.path.replace(/\\/g, '/'), {
      ...(opts.revision ? { revision: opts.revision } : {}),
      ...(file.size != null ? { size: file.size } : {}),
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      onEvent: (event) => {
        // One bar for the whole install: per-file progress arrives reset, and a
        // row that jumps backwards reads as a failed restart.
        if (event.type === 'progress') {
          opts.onEvent?.({
            type: 'progress',
            asset: file.path,
            downloaded: completedBefore + event.downloaded,
            total: total > 0 ? total : event.total,
          });
        } else {
          opts.onEvent?.(event);
        }
      },
    });
    if (!result.ok) return { ok: false, code: result.code, error: `${file.path}: ${result.error}` };
    doneFiles.push(result);
  }

  const primary = declaredAnchor ?? files[0].path.replace(/\\/g, '/');
  const anchorIndex = Math.max(0, files.findIndex((file) => file.path.replace(/\\/g, '/') === primary));
  const size = doneFiles.slice(0, files.length).reduce((sum, done) => sum + done.size, 0);
  const resumedFrom = doneFiles.reduce((sum, done) => sum + done.resumedFrom, 0);
  const baseName = path.basename(primary);
  const quant = parseGgufQuant(baseName);
  const paramsB = parseParamsB(baseName) ?? parseParamsB(opts.repo);
  return registerInstalled({
    id: `${opts.repo}/${primary}`,
    repo: opts.repo,
    filename: primary,
    filePath: doneFiles[anchorIndex].filePath,
    // The whole install, so removing the row reclaims every byte it wrote
    // (shards, a ready pack's pack/, PLE table, embedding, projector).
    files: repoRelativeFiles(doneFiles),
    size,
    ...(quant ? { quant } : {}),
    ...(paramsB ? { paramsB } : {}),
    ...(resumedFrom > 0 ? { resumedFrom } : {}),
  });
}

/**
 * Set (or, with `null`, clear) one model's launch profile for one engine.
 *
 * The shape is the ENGINE's: normalization comes from its runtime, so this
 * function never learns a field name. The meta block is re-derived in the same
 * write because `runnable` is a FUNCTION of the profiles (ADR-0045) — a profile
 * change that did not refresh it would leave the console claiming an engine
 * the runner would refuse.
 */
export function setEngineProfile(
  id: string,
  engineId: string,
  raw: unknown
): { ok: true; model: InstalledModel } | { ok: false; code: string; error: string } {
  const engine = engineById(engineId);
  if (!engine) return { ok: false, code: 'unknown-engine', error: `unknown engine '${engineId}'` };
  const spec = engine.runtime?.profile;
  if (!spec) return { ok: false, code: 'engine-has-no-profile', error: `${engine.name} takes no launch profile` };

  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, code: 'model-missing', error: 'model is not installed' };

  const profiles = profilesOf(record);
  if (raw === null) {
    delete profiles[engineId];
  } else {
    const normalized = spec.normalize(raw);
    if (!normalized.ok) return normalized;
    profiles[engineId] = normalized.profile;
  }
  record.profiles = profiles;
  record.meta = metaFor(record);
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, code: 'write-failed', error: err instanceof Error ? err.message : 'could not persist the profile' };
  }
  return { ok: true, model: record };
}

/**
 * The shape of a model name (ADR-0044 §7): a single URL- and config-safe token
 * — it becomes the tail of the gateway id (`local/<name>`) AND the console's
 * row title, so slashes, whitespace and shell-ish characters are out. Starts
 * with a letter or digit; 1-64 chars.
 */
export const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The base token an automatically assigned name is derived from: the file stem
 * with its transport suffix removed. A split model registers anchored at shard
 * one, so `-00001-of-00002` is transport detail, not identity; a shape-pack
 * row anchors on a native pack file whose name is the family variant
 * (`Qwen4-35B-A3B-Compact`), not the extension.
 */
function nameBaseFor(filename: string): string {
  // The strip set is the registry's own: `.gguf` (the ordinary checkpoint)
  // plus every pack extension an engine's catalog anchors a family on — never
  // a vendor extension literal in core.
  const extensions = ['.gguf', ...enginePackSuffixes()]
    .map((suffix) => suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return path.basename(filename).replace(SHARD_RE, '$1').replace(new RegExp(`(${extensions})$`, 'i'), '');
}

/**
 * Coerce an arbitrary file stem into a `MODEL_NAME_RE` token. Anything outside
 * the allowed alphabet collapses to one `-`, a leading run of punctuation is
 * trimmed (the RE demands an alphanumeric head), and the token is capped at 64
 * chars. A stem with no ASCII alphanumerics at all (a pure-CJK filename) falls
 * back to the literal `model` — a record is never left nameless, and the
 * `-2`/`-3` dedup suffix keeps even that fallback unique.
 */
export function sanitizeModelNameBase(raw: string): string {
  const trimmed = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  return trimmed.length > 0 ? trimmed : 'model';
}

/**
 * Assign one record its automatically derived name (install, import and the
 * boot backfill all come through here), mutating the record — the caller owns
 * persistence. Uniqueness is case-insensitive across the registry, the same
 * rule `setModelName` enforces: the name is a gateway-visible id tail, and two
 * tails differing only by case would route differently per surface. A clash
 * appends `-2`, `-3`, … (the base is truncated so the token stays ≤64).
 * Because the name is PERSISTED once assigned, the suffix never moves again —
 * deleting the model that caused the clash leaves this one's name alone.
 */
export function deriveModelName(state: Record<string, InstalledModel>, record: InstalledModel): string {
  const base = sanitizeModelNameBase(nameBaseFor(record.filename));
  let candidate = base;
  for (let n = 2; ; n += 1) {
    const taken = Object.values(state).some(
      (row) => row.id !== record.id && row.name !== undefined && row.name.toLowerCase() === candidate.toLowerCase()
    );
    if (!taken) break;
    const suffix = `-${n}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  record.name = candidate;
  return candidate;
}

/**
 * One-shot boot migration for records written before the engine became a
 * package (ADR-0049): the retired single-engine profile field moves into
 * `profiles` under the engine's own registry id, and the retired
 * retired per-engine family flag is dropped (the engine's verdict re-derives it
 * from its catalog on the next scan). Idempotent: a record without either
 * field is untouched. A failed write is reported, never fatal — an unmigrated
 * field is inert data, not a wrong answer, because nothing reads it.
 */
export function migrateLegacyModelFields(): { migrated: number; error?: string } {
  const state = readInstalledModels();
  let migrated = 0;
  for (const record of Object.values(state)) {
    // The literal legacy field names on disk records — data, not vocabulary:
    // the migration reads what older builds wrote and nothing else does.
    const legacy = (record as unknown as Record<string, unknown>).strata;
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      record.profiles = { ...(record.profiles ?? {}), strata: legacy };
      delete (record as unknown as Record<string, unknown>).strata;
      migrated++;
    }
    const meta = record.meta as unknown as Record<string, unknown> | undefined;
    if (meta?.strataFamily !== undefined) {
      delete meta.strataFamily;
      migrated++;
    }
  }
  if (migrated === 0) return { migrated };
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { migrated: 0, error: err instanceof Error ? err.message : 'state write failed' };
  }
  return { migrated };
}
/**
 * One-shot boot backfill for records written before provenance existed
 * (ADR-0043): a row whose repo id is the import marker is classified by where
 * its file lives (`sourceForPath`, supplied by the library module so this one
 * never resolves product roots), and every other row is a gateway download.
 * Idempotent; a failed write leaves the rows untouched and is reported, never
 * fatal — the console falls back to the repo marker for an unstamped row.
 */
export function backfillModelSources(
  sourceForPath: (filePath: string) => ImportModelSource
): { stamped: number; error?: string } {
  const state = readInstalledModels();
  let stamped = 0;
  for (const record of Object.values(state)) {
    if (record.source) continue;
    record.source = record.repo === IMPORT_REPO ? sourceForPath(record.filePath) : 'download';
    stamped += 1;
  }
  if (stamped === 0) return { stamped };
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { stamped: 0, error: err instanceof Error ? err.message : 'state write failed' };
  }
  return { stamped };
}

/**
 * Backfill a name for every record that predates automatic naming (ADR-0044
 * §7). Runs ONCE at gateway boot, before the pool is built: from then on every
 * record carries a name, so `local/<name>` is the only registration shape and
 * the console's display name and the registered id cannot disagree.
 *
 * Deliberately a LOUD migration, not a compatibility alias: the retired id
 * (`local/<repo>/<filename>`) stops being registered, so a stale client config
 * fails visibly instead of silently routing. Each assignment is returned for
 * the boot log; a write failure leaves the records on their old ids (the
 * legacy spelling still routes) rather than losing the operator's registry.
 */
export function migrateModelNames(): {
  assigned: Array<{ id: string; name: string }>;
  /** Present when the backfill could not be persisted; the records keep their
   *  current (legacy) ids, which still route — a failed write never costs the
   *  operator a registry. */
  error?: string;
} {
  const state = readInstalledModels();
  const assigned: Array<{ id: string; name: string }> = [];
  for (const record of Object.values(state)) {
    if (record.name?.trim()) continue;
    assigned.push({ id: record.id, name: deriveModelName(state, record) });
  }
  if (assigned.length === 0) return { assigned };
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { assigned: [], error: err instanceof Error ? err.message : 'state write failed' };
  }
  return { assigned };
}

/**
 * Set (or, with an empty string / null, RESET to the automatically derived
 * name) one model's name. A record is never left nameless: the name is what the
 * console shows and what a client addresses.
 *
 * Uniqueness is case-insensitive across the registry: the name becomes a
 * gateway-visible id tail, and two ids differing only by case would route
 * differently per surface. The registry KEY (`<repo>/<file>`) never changes —
 * a rename moves only the `local/<…>` spelling, so the caller is responsible
 * for reporting which config references the old id orphaned (the route scans
 * and warns; nothing is silently rewritten).
 */
export function setModelName(
  id: string,
  raw: unknown
): { ok: true; model: InstalledModel; previousName?: string } | { ok: false; code: string; error: string } {
  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, code: 'model-missing', error: 'model is not installed' };

  const name = typeof raw === 'string' ? raw.trim() : '';
  const previousName = record.name;
  if (!name) {
    // An empty value RESETS to the automatically derived name rather than
    // clearing it: a record always carries a name (ADR-0044 §7), so the
    // display name and the registered id can never drift apart.
    record.name = deriveModelName(state, record);
    if (record.name === previousName) return { ok: true, model: record };
  } else {
    if (!MODEL_NAME_RE.test(name)) {
      return {
        ok: false,
        code: 'invalid-name',
        error: `invalid model name '${name}': use 1-64 chars of letters, digits, '.', '_' or '-', starting with a letter or digit`,
      };
    }
    const clash = Object.values(state).find(
      (row) => row.id !== id && row.name !== undefined && row.name.toLowerCase() === name.toLowerCase()
    );
    if (clash) {
      return { ok: false, code: 'name-taken', error: `the name '${name}' already belongs to ${clash.id}` };
    }
    if (record.name === name) return { ok: true, model: record };
    record.name = name;
  }
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, code: 'write-failed', error: err instanceof Error ? err.message : 'could not persist the name' };
  }
  return { ok: true, model: record, ...(previousName !== undefined ? { previousName } : {}) };
}

/**
 * Enable / disable one model (the console's status toggle). The registry key,
 * profile and file on disk never change — `enabled: false` only retires the
 * gateway-visible id until re-enabled, which is why a disabled model cannot be
 * launched in the meantime.
 */
export function setModelEnabled(
  id: string,
  enabled: boolean
): { ok: true; model: InstalledModel } | { ok: false; code: string; error: string } {
  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, code: 'model-missing', error: 'model is not installed' };
  if (enabled) {
    if (record.enabled !== false) return { ok: true, model: record };
    delete record.enabled;
  } else {
    record.enabled = false;
  }
  try {
    writeInstalledModels(state);
  } catch (err) {
    return { ok: false, code: 'write-failed', error: err instanceof Error ? err.message : 'could not persist the toggle' };
  }
  return { ok: true, model: record };
}

/**
 * Re-derive and persist ONE record's meta block out of band. The verdicts are
 * a function of the DISK (ADR-0045 §8), and an engine build (ADR-0045 §9) is
 * exactly such a change: the pack it wrote flips `serves` without any profile
 * or registry edit, and only a rescan lets the console see it.
 */
export function rescanModelMeta(id: string): void {
  const state = readInstalledModels();
  const record = state[id];
  if (!record || !metaScannable(record.filePath)) return;
  record.meta = metaFor(record);
  try {
    writeInstalledModels(state);
  } catch {
    // A failed write only re-runs the scan on the next list.
  }
}

/** Re-derive every scannable row (a GGUF, or a shape-pack anchor). An
 *  engine install changes the disk the verdicts read (the control bundle, the
 *  binary, a shape component) without touching the model files.
 *
 *  Rows whose re-derived meta is factually unchanged are skipped: the rescan
 *  is a background refresh, not a compulsory rewrite — the caller (an engine
 *  toggle) may flip nothing at all, and rewriting every row would both dirty
 *  `installed.json` for nothing and force every reader off their cache. */
export function rescanInstalledModels(): void {
  const state = readInstalledModels();
  let dirty = false;
  for (const record of Object.values(state)) {
    if (!metaScannable(record.filePath)) continue;
    const next = metaFor(record);
    if (!metaDiffers(record.meta, next)) continue;
    record.meta = next;
    dirty = true;
  }
  if (!dirty) return;
  try {
    writeInstalledModels(state);
  } catch {
    // The next list retries a row whose verdict still disagrees with disk.
  }
}

/** Delete one model file and its registry row. */
export function removeHfModel(id: string): { ok: boolean; error?: string } {
  const state = readInstalledModels();
  const record = state[id];
  if (!record) return { ok: false, error: 'model is not installed' };
  if (record.repo === IMPORT_REPO) {
    // Imported rows point at the user's own files: unregister only — the
    // file on disk is the user's and is never touched.
    delete state[id];
    try {
      writeInstalledModels(state);
    } catch {
      // File stays; a failed state write only leaves a stale row.
    }
    return { ok: true };
  }
  // Only ever delete inside the models root — same containment rule the
  // engine uninstall applies to a corrupt record.
  const root = path.resolve(modelsRoot());
  // Every file the install wrote, not just the launch anchor: a split-weight
  // model keeps its shards beside the anchor, and a ready-made pack keeps its
  // `pack/*.bin`, PLE table and embedding under the repo's own layout. A file
  // that is HARD-LINKED into a sibling model costs nothing to unlink here — the
  // shared inode survives through the other model's path.
  const targets = new Set<string>([path.resolve(record.filePath)]);
  for (const rel of record.files ?? []) {
    targets.add(path.resolve(root, rel));
  }
  const inside = [...targets].filter((target) => target.startsWith(root + path.sep));
  if (inside.length === 0) {
    return { ok: false, error: 'model record points outside the models root; remove it manually' };
  }
  for (const file of inside) {
    try {
      fs.rmSync(file, { force: true, maxRetries: 2 });
      // Its verification mark and any staged residue belong to it: left behind,
      // they keep the emptied folder alive and outlive the row they describe.
      for (const sidecar of [`${file}.sha256`, `${file}.part`, `${file}.part.json`]) {
        fs.rmSync(sidecar, { force: true });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'delete failed';
      return { ok: false, error: `could not delete the model file (${message})` };
    }
  }
  // A ready pack leaves `pack/` and the repo folder behind as empty shells.
  // Prune upward, but never past the models root and never a folder that still
  // holds another model's files.
  for (const file of inside) {
    let dir = path.dirname(file);
    while (dir.startsWith(root + path.sep)) {
      try {
        if (fs.readdirSync(dir).length > 0) break;
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
  delete state[id];
  try {
    writeInstalledModels(state);
  } catch {
    // File gone; a failed state write only leaves a stale row.
  }
  return { ok: true };
}

/**
 * Repo marker for rows imported from the local disk. Such rows register the
 * file where it lies (multi-GB weights are never copied) and deleting them
 * only drops the registry entry.
 */
export const IMPORT_REPO = 'local-import';

export interface ImportLocalResult {
  imported: InstalledModel[];
  skipped: number;
  errors: string[];
}

type ImportOne =
  | { kind: 'imported'; model: InstalledModel }
  | { kind: 'duplicate' }
  | { kind: 'error'; error: string };

/**
 * Collapse split weights into one registrable unit per group: llama-server
 * is handed the FIRST shard and discovers the siblings itself, so only that
 * path may enter the registry — registering every shard would list one
 * model N times and each row would under-report the real weight size.
 * Groups are keyed by directory + base name + shard count; an incomplete
 * group is an error, never a partial registration that cannot run.
 */
function resolveShardGroups(files: string[], errors: string[]): Array<{ primary: string; parts: string[] }> {
  const singles: string[] = [];
  const groups = new Map<string, { total: number; parts: Map<number, string> }>();
  for (const file of files) {
    const match = SHARD_RE.exec(path.basename(file));
    if (!match) {
      singles.push(file);
      continue;
    }
    const key = `${path.dirname(file).toLowerCase()}::${match[1].toLowerCase()}::${match[3]}`;
    let group = groups.get(key);
    if (!group) {
      group = { total: Number(match[3]), parts: new Map() };
      groups.set(key, group);
    }
    group.parts.set(Number(match[2]), file);
  }
  const resolved: Array<{ primary: string; parts: string[] }> = singles.map((file) => ({ primary: file, parts: [file] }));
  for (const group of groups.values()) {
    const missing: number[] = [];
    for (let part = 1; part <= group.total; part += 1) {
      if (!group.parts.has(part)) missing.push(part);
    }
    const primary = group.parts.get(1);
    if (missing.length > 0 || !primary) {
      const name = primary ? path.basename(primary) : `…-of-${String(group.total).padStart(5, '0')}.gguf`;
      errors.push(`${name}: incomplete split model, missing shard(s) ${missing.map((n) => String(n).padStart(5, '0')).join(', ')}`);
      continue;
    }
    resolved.push({ primary, parts: Array.from({ length: group.total }, (_, i) => group.parts.get(i + 1)!) });
  }
  return resolved;
}

/** Register one on-disk .gguf file into `state` (not persisted here).
 *  `filenameOverride` lets content-addressed blobs (Ollama) register under a
 *  human name that still ends in `.gguf`. */
function importLocalFile(
  absPath: string,
  state: Record<string, InstalledModel>,
  source: ImportModelSource = 'path',
  sizeOverride?: number,
  filenameOverride?: string,
): ImportOne {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return { kind: 'error', error: `${absPath}: not a file` };
    const size = sizeOverride ?? stat.size;
    if (size > MAX_MODEL_BYTES) return { kind: 'error', error: `${absPath}: exceeds the 512GB ceiling` };
    if (Object.values(state).some((row) => path.resolve(row.filePath) === path.resolve(absPath))) {
      return { kind: 'duplicate' };
    }
    const filename = (filenameOverride?.trim() || path.basename(absPath));
    if (!filename.toLowerCase().endsWith('.gguf')) return { kind: 'error', error: `${absPath}: not a .gguf file` };
    // Quant/params live in the base name; the shard suffix is noise for both.
    const baseName = filename.replace(SHARD_RE, '$1');
    // Unique key even when two folders hold the same filename.
    let id = `${IMPORT_REPO}/${filename}`;
    let n = 2;
    while (state[id]) id = `${IMPORT_REPO}/${filename.replace(/\.gguf$/i, '')}-${n++}.gguf`;
    const model: InstalledModel = {
      id,
      repo: IMPORT_REPO,
      source,
      filename,
      filePath: path.resolve(absPath),
      size,
      ...(parseGgufQuant(baseName) ? { quant: parseGgufQuant(baseName) } : {}),
      ...(parseParamsB(baseName) ? { paramsB: parseParamsB(baseName) } : {}),
      // For an imported file the honest timestamp is the file's own mtime —
      // the import moment says nothing about when the weights were produced,
      // while a downloaded row records its fetch time (registerInstalled).
      downloadedAt: Math.round(stat.mtimeMs),
    };
    state[model.id] = model;
    deriveModelName(state, model);
    return { kind: 'imported', model };
  } catch (err) {
    return { kind: 'error', error: `${absPath}: ${err instanceof Error ? err.message : 'stat failed'}` };
  }
}

/**
 * Import .gguf files that already exist on this machine. `target` may be one
 * file or a directory (walked up to depth 4, 200-file cap). Records point at
 * the original paths — nothing is copied or moved. Split weights
 * (`-00001-of-00002.gguf` …) collapse into ONE row anchored at the first
 * shard, with the size of all shards combined.
 */
export function importLocalModels(target: string, source: ImportModelSource = 'path'): ImportLocalResult {
  const abs = path.resolve(target);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    return { imported: [], skipped: 0, errors: [err instanceof Error ? err.message : 'path not found'] };
  }
  const state = readInstalledModels();
  const imported: InstalledModel[] = [];
  const errors: string[] = [];
  let skipped = 0;

  const files: string[] = [];
  if (stat.isFile()) {
    files.push(abs);
    // Picking one shard of a split model imports the whole set: scan the
    // sibling shards in the same directory so a group stays a group.
    const shardMatch = SHARD_RE.exec(path.basename(abs));
    if (shardMatch) {
      try {
        for (const entry of fs.readdirSync(path.dirname(abs), { withFileTypes: true })) {
          if (!isGgufFileEntry(path.dirname(abs), entry)) continue;
          const sibling = path.join(path.dirname(abs), entry.name);
          if (path.resolve(sibling) === path.resolve(abs)) continue;
          const siblingMatch = SHARD_RE.exec(entry.name);
          if (siblingMatch && siblingMatch[1].toLowerCase() === shardMatch[1].toLowerCase() && siblingMatch[3] === shardMatch[3]) {
            files.push(sibling);
          }
        }
      } catch {
        // Sibling scan is best effort; the single file still imports.
      }
    }
  } else if (stat.isDirectory()) {
    const walk = (dir: string, depth: number): void => {
      if (depth > 4 || files.length >= 200) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        errors.push(`${dir}: ${err instanceof Error ? err.message : 'read failed'}`);
        return;
      }
      for (const entry of entries) {
        if (files.length >= 200) return;
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(child, depth + 1);
        else if (isGgufFileEntry(dir, entry)) files.push(child);
      }
    };
    walk(abs, 0);
  }
  if (files.length === 0) {
    errors.push(`${abs}: no .gguf files found`);
    return { imported, skipped, errors };
  }

  for (const group of resolveShardGroups(files, errors)) {
    // The size a planner sees is the whole weight set, not one shard.
    let size: number | undefined;
    if (group.parts.length > 1) {
      try {
        size = group.parts.reduce((sum, part) => sum + fs.statSync(part).size, 0);
      } catch (err) {
        errors.push(`${group.primary}: ${err instanceof Error ? err.message : 'shard size failed'}`);
        continue;
      }
    }
    const outcome = importLocalFile(group.primary, state, source, size);
    if (outcome.kind === 'imported') imported.push(outcome.model);
    else if (outcome.kind === 'duplicate') skipped += 1;
    else errors.push(outcome.error);
  }
  if (imported.length > 0) {
    try {
      writeInstalledModels(state);
      try {
        const refreshed = new Map(refreshDraftMatches().map((row) => [row.id, row]));
        for (let i = 0; i < imported.length; i += 1) {
          const again = refreshed.get(imported[i].id);
          if (again) imported[i] = again;
        }
      } catch {
        // Rows are stored. Pairing can be repeated from Detect.
      }
    } catch (err) {
      return { imported: [], skipped, errors: [`record write failed: ${err instanceof Error ? err.message : 'unknown'}`] };
    }
  }
  return { imported, skipped, errors };
}

/**
 * Register an explicit list of on-disk GGUF units (path + display filename).
 * Used by library importers that resolve content-addressed blobs — same
 * in-place / no-copy contract as `importLocalModels`.
 */
export function importLocalModelEntries(
  entries: Array<{ path: string; filename?: string; size?: number }>,
  source: ImportModelSource = 'path',
): ImportLocalResult {
  const state = readInstalledModels();
  const imported: InstalledModel[] = [];
  const errors: string[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const abs = path.resolve(entry.path);
    const outcome = importLocalFile(abs, state, source, entry.size, entry.filename);
    if (outcome.kind === 'imported') imported.push(outcome.model);
    else if (outcome.kind === 'duplicate') skipped += 1;
    else errors.push(outcome.error);
  }
  if (imported.length > 0) {
    try {
      writeInstalledModels(state);
      try {
        const refreshed = new Map(refreshDraftMatches().map((row) => [row.id, row]));
        for (let i = 0; i < imported.length; i += 1) {
          const again = refreshed.get(imported[i].id);
          if (again) imported[i] = again;
        }
      } catch {
        // Rows are stored. Pairing can be repeated from Detect.
      }
    } catch (err) {
      return { imported: [], skipped, errors: [`record write failed: ${err instanceof Error ? err.message : 'unknown'}`] };
    }
  }
  return { imported, skipped, errors };
}
