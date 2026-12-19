/**
 * HuggingFace Hub client for the Local Models marketplace.
 *
 * Three read shapes against the public Hub API (no SDK, fetch only):
 * - search: `GET /api/models?search=&filter=gguf` → the model cards the
 *   marketplace list renders (downloads/likes ordering is done server-side).
 * - files:  `GET /api/models/<repo>/tree/main?recursive=true` → every file
 *   with its real byte size (LFS pointers report `lfs.size`, and `lfs.oid`
 *   is the file's sha256 — that is the download verifier).
 * - download URL: `https://huggingface.co/<repo>/resolve/main/<path>` — the
 *   Hub serves these through its CDN with `Range` support, so the same
 *   resumable downloader the engine installer uses applies unchanged.
 *
 * GGUF filenames carry the metadata the UI shows for free (`Model-Q4_K_M.gguf`,
 * `Qwen3-30B-A3B-UD-Q4_K_XL-00001-of-00002.gguf`): the quant tag and the
 * parameter count are parsed here so every caller sees the same fields.
 * A repo behind a gate needs a token; `HF_TOKEN` (or `OCR_HF_TOKEN`) in the
 * gateway environment is forwarded as a bearer header when present.
 *
 * Both metadata reads pass through a short read-through window (below): the
 * marketplace probes every curated repo on each visit, and the Hub's anonymous
 * quota is the scarce resource, not this process's memory.
 */

import { resolveEngineEnabled, resolveHfEndpoint, resolveHfToken, resolveLocalEgress } from './settings.js';

import path from 'node:path';
import { readGgufMetaFromBytes, ggufFileTypeTag } from './gguf.js';
import { localTransport } from './transport.js';
import { launchableEngines, engineDeclaresHubCompat, enginePackSuffixesFor, engineServedArches } from './engines.js';
import { effectiveCatalog } from './engine-catalog-store.js';
import { draftKindOf, isControlVectorName, isLoraName, isProjectorName } from './draft-kind.js';

const USER_AGENT = 'omnicell-router';

/**
 * Hub base URL: console setting first (the local-models settings page), then
 * `HF_ENDPOINT` / `OCR_HF_ENDPOINT` (the huggingface-cli spellings) pointing
 * at a mirror — hf-mirror.com is the common choice where the hub is not
 * directly reachable; the API surface (`/api/models`, `resolve/main`) matches.
 */
export function hfEndpoint(): string {
  return resolveHfEndpoint().url;
}

/** Search + tree responses share this subset of the Hub's model shape. */
export interface HfModelSummary {
  id: string;
  likes: number;
  downloads: number;
  /** Hugging Face's trending score when the listing asked for it; higher is
   *  hotter. Absent on search reads that sort by downloads instead. */
  trendingScore?: number;
  tags: string[];
  pipelineTag?: string;
  lastModified?: string;
  gated?: boolean;
}

export interface HfFileEntry {
  path: string;
  size: number;
  /** sha256 when the file is LFS-backed (every GGUF above the pointer limit is). */
  sha256?: string;
  /** Parsed quant tag (`Q4_K_M`), absent for non-GGUF files. */
  quant?: string;
  /** Parsed parameter count in billions (8 → 8B), absent when unparseable. */
  paramsB?: number;
}

/** Optional bearer token for gated repos (console setting, then `HF_TOKEN`). */
function hfHeaders(): Record<string, string> {
  const token = resolveHfToken().token;
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Hard deadline on ONE Hub metadata request. The marketplace fires a dozen
 * reads on mount (one tree per curated repo + the default search); without a
 * deadline an unreachable hub or a stalled mirror leaves `Promise.all` pending
 * forever and the console spins with no error to render. The read fails at this
 * deadline instead, so the page paints an error row/notice and stays usable.
 * Export for the timeout test only — callers never pass this.
 */
export const HF_READ_TIMEOUT_MS = 15_000;

/** Transient-failure policy for one Hub metadata read: the initial attempt
 *  plus two retries, bounded by the same overall deadline. Mirrors rate-limit
 *  anonymous traffic with 429 (often with Retry-After) and fail over with
 *  502/503/504; a 500 or 404 is not retried — a repeat will not fix it. */
export const HF_READ_ATTEMPTS = 3;
const HF_RETRY_BASE_MS = 250;
const HF_RETRY_MAX_WAIT_MS = 3_000;
const HF_RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/** Retry-After as milliseconds, capped so one header can never eat the whole
 *  read deadline. Accepts delta-seconds and an HTTP date. */
function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, HF_RETRY_MAX_WAIT_MS);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(at - Date.now(), 0), HF_RETRY_MAX_WAIT_MS);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hfStatusError(status: number): Error {
  if (status === 429) return new Error('HuggingFace rate limited this gateway (429); retry later');
  if (status === 401 || status === 403) return new Error(`HuggingFace refused the request (${status}); a gated repo needs HF_TOKEN`);
  if (status === 404) return new Error('model not found on HuggingFace');
  return new Error(`HuggingFace request failed (${status})`);
}

/** Exported for the deadline test; every production read reaches it via
 *  {@link hfJson}, which applies the cache/in-flight window first. */
export async function fetchHfJson<T>(url: string, signal?: AbortSignal, timeoutMs = HF_READ_TIMEOUT_MS): Promise<T> {
  // The deadline is combined with a caller-supplied abort rather than replacing
  // it: a cancelled download must still cancel immediately.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('hf read deadline'));
  }, timeoutMs);
  const onCallerAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onCallerAbort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    for (let attempt = 1; ; attempt += 1) {
      let retryDelayMs: number | null = null;
      let res: Response | null = null;
      try {
        // The market's egress, resolved at call time: `direct` or the operator's
        // outbound proxy (a proxy-only setup must never leak a direct Hub read).
        res = await localTransport()(url, { headers: hfHeaders(), signal: controller.signal });
      } catch (err) {
        if (timedOut || controller.signal.aborted || attempt >= HF_READ_ATTEMPTS) throw err;
        // A transport failure (reset, DNS blip, mirror timeout) is worth one
        // more try inside the same deadline.
        retryDelayMs = HF_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
      }
      if (res) {
        if (res.ok) return (await res.json()) as T;
        const retryAfter = retryAfterMs(res);
        const retryable = HF_RETRYABLE_STATUS.has(res.status);
        await res.body?.cancel().catch(() => undefined);
        if (!retryable || attempt >= HF_READ_ATTEMPTS) throw hfStatusError(res.status);
        retryDelayMs = retryAfter ?? HF_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
      }
      await abortableSleep(retryDelayMs ?? 0, controller.signal);
    }
  } catch (err) {
    if (timedOut) {
      throw new Error(`HuggingFace did not answer within ${Math.round(timeoutMs / 1000)} s (${hfEndpoint()}) — check the endpoint or the market's proxy setting`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Read-through windows for the public Hub, keyed by the full request URL (so
 * the mirror in effect is part of the key). The marketplace probes every
 * curated repo on each page visit; without a window that is a burst of Hub
 * requests per navigation and a rate-limit risk on an anonymous quota.
 *
 * - Search ranks by downloads, which moves over hours: 60 s is plenty.
 * - A repo tree only changes on an upstream re-upload, and the console's
 *   "probed live" promise still holds inside 10 minutes.
 *
 * Failures are never cached — a 401 fixed by saving a token, or a 429, must
 * be retryable on the next click. Only the in-memory tier exists: a gateway
 * restart re-reads the Hub, which is the correct "fresh start" contract.
 */
export const HF_SEARCH_TTL_MS = 60_000;
export const HF_TREE_TTL_MS = 10 * 60_000;

/** Exact per-repo metadata moves on a re-upload's cadence, not a search's:
 *  ten minutes matches the tree window and keeps pinned picks current. */
export const HF_MODEL_TTL_MS = 10 * 60_000;

/** Bounded so an operator searching all day cannot grow the map forever. */
const HF_CACHE_MAX_ENTRIES = 200;

const hfCache = new Map<string, { at: number; data: unknown }>();
const hfInFlight = new Map<string, Promise<unknown>>();

/** ONE writer for the cache map: every insert re-inserts at the tail and then
 *  trims the least-recently-used entries past the bound, so the guarantee
 *  "the map never grows past 200" holds no matter which reader wrote. */
function hfCacheSet(key: string, entry: { at: number; data: unknown }): void {
  hfCache.delete(key);
  hfCache.set(key, entry);
  while (hfCache.size > HF_CACHE_MAX_ENTRIES) {
    const oldest = hfCache.keys().next().value;
    if (oldest === undefined) break;
    hfCache.delete(oldest);
  }
}

/** Drop every cached Hub read (tests). */
export function resetHfCache(): void {
  hfCache.clear();
  hfInFlight.clear();
}

/** Current cache entry count (tests). */
export function hfCacheSizeForTests(): number {
  return hfCache.size;
}

function hfJson<T>(url: string, ttlMs: number, signal?: AbortSignal): Promise<T> {
  // The EGRESS is part of the key: the same URL read over the proxy and over a
  // direct dial are not interchangeable answers once the operator flips the
  // switch, and a shared entry would make the switch look like it did nothing.
  const key = `${resolveLocalEgress().egress}|${url}`;
  const now = Date.now();
  const hit = hfCache.get(key);
  if (hit && now - hit.at < ttlMs) {
    // Re-insert so the LRU bound evicts the least recently READ entry. A
    // fresh cache hit answers even a caller that carries an abort signal:
    // cancelling a UI request is no reason to re-dial the Hub.
    hfCacheSet(key, hit);
    return Promise.resolve(hit.data as T);
  }
  // The REFRESH below dials WITHOUT the caller's signal: an aborted flight
  // would poison the cache window for every other reader. The signal's only
  // role is the deadline contract of the caller's own await, and every Hub
  // read already carries its own internal deadline, so the shared flight is
  // bounded regardless.
  const pending = hfInFlight.get(key);
  if (pending) return pending as Promise<T>;
  const request = fetchHfJson<T>(url)
    .then((data) => {
      hfCacheSet(key, { at: Date.now(), data });
      return data;
    })
    .catch((err) => {
      // Stale-while-error: an expired entry is the last known-good answer and
      // beats a blank list or a 502 while the mirror is rate-limited. A read
      // with no prior success still fails loudly — failures are never cached.
      if (hit) {
        hfCacheSet(key, { at: hit.at, data: hit.data });
        return hit.data as T;
      }
      throw err;
    })
    .finally(() => {
      if (hfInFlight.get(key) === request) hfInFlight.delete(key);
    });
  hfInFlight.set(key, request);
  return request;
}

/** One row of the Hub's model shape → the console's summary. Shared by the
 *  search list and the exact per-repo read so both carry the same fields. */
function hfSummaryFromRow(row: Record<string, unknown>): HfModelSummary | null {
  if (typeof row.id !== 'string' || row.id.length === 0) return null;
  return {
    id: row.id,
    likes: typeof row.likes === 'number' ? row.likes : 0,
    downloads: typeof row.downloads === 'number' ? row.downloads : 0,
    ...(typeof row.trendingScore === 'number' ? { trendingScore: row.trendingScore } : {}),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 8) : [],
    ...(typeof row.pipeline_tag === 'string' ? { pipelineTag: row.pipeline_tag } : {}),
    ...(typeof row.lastModified === 'string' ? { lastModified: row.lastModified } : {}),
    ...(row.gated === true || (typeof row.gated === 'string' && row.gated !== 'false') ? { gated: true } : {}),
  };
}

/** Search GGUF-serving model cards, most-downloaded first. */
export async function searchHfModels(query: string, limit = 24, signal?: AbortSignal): Promise<HfModelSummary[]> {
  const q = query.trim();
  const url = new URL(`${hfEndpoint()}/api/models`);
  url.searchParams.set('limit', String(Math.min(Math.max(limit, 1), 50)));
  if (q) url.searchParams.set('search', q);
  // Tag filter: only repos that actually serve GGUF weights. Without it the
  // Hub returns every name match (original safetensors repos included) and the
  // expanded rows dead-end at "no GGUF files".
  url.searchParams.set('filter', 'gguf');
  url.searchParams.set('sort', 'downloads');
  url.searchParams.set('direction', '-1');
  const raw = await hfJson<Array<Record<string, unknown>>>(url.toString(), HF_SEARCH_TTL_MS, signal);
  if (!Array.isArray(raw)) return [];
  return raw
    .map(hfSummaryFromRow)
    .filter((model): model is HfModelSummary => model !== null);
}

/** Repo id guard: `owner/name`, nothing else reaches the URL path. */
export function isValidRepoId(repo: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\/[A-Za-z0-9][A-Za-z0-9._-]{0,94}$/.test(repo);
}

/**
 * Exact metadata for one repo (`GET /api/models/<repo>`). The Recommended
 * tab's pinned picks are editorial, so the trending snapshot need not carry
 * them; this read is what gives those cards their downloads/likes.
 */
export async function fetchHfModelSummary(repo: string, signal?: AbortSignal): Promise<HfModelSummary> {
  if (!isValidRepoId(repo)) throw new Error('invalid model id');
  const raw = await hfJson<Record<string, unknown>>(
    `${hfEndpoint()}/api/models/${repo.split('/').map(encodeURIComponent).join('/')}`,
    HF_MODEL_TTL_MS,
    signal,
  );
  const summary = raw && typeof raw === 'object' ? hfSummaryFromRow(raw) : null;
  if (!summary) throw new Error('model not found on HuggingFace');
  return summary;
}

const QUANT_RE = /\b(I?Q[2-8]_[A-Z0-9_]+|UD-I?Q[2-8]_[A-Z0-9_]+|BF16|F16|FP16|FP32|F32|IQ[1-4]_[A-Z]+)\b/i;

/** llama.cpp split weights: `…-00001-of-00002.gguf` (exactly 5 digits). */
export const SHARD_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;

/** One downloadable unit: a plain file, or a complete split-weight set. */
export interface HfShardGroup {
  /** Shard 1 — the entry the registry row and llama-server anchor at. */
  primary: HfFileEntry;
  /** Every shard, primary first; length 1 for plain single-file models. */
  parts: HfFileEntry[];
  /** Sum of all parts' bytes (what the fit/speed hints should read). */
  totalSize: number;
}

/**
 * Collapse a repo tree's split weights into one unit per group, keyed by
 * directory + base name + shard count. llama-server is handed shard 1 and
 * discovers the siblings itself, so a group downloads and registers as ONE
 * model. Incomplete groups are NOT collapsed: the partial files stay
 * individual entries so the operator sees exactly what the Hub serves.
 *
 * On top of that, the ladder must name each quant ONCE: see `collapseReruns`.
 */
export function groupHfShards(files: HfFileEntry[]): HfShardGroup[] {
  const singles: HfFileEntry[] = [];
  const groups = new Map<string, { total: number; parts: Map<number, HfFileEntry> }>();
  for (const file of files) {
    const base = file.path.slice(file.path.lastIndexOf('/') + 1);
    const match = SHARD_RE.exec(base);
    if (!match) {
      singles.push(file);
      continue;
    }
    const dir = file.path.slice(0, file.path.length - base.length).toLowerCase();
    const key = `${dir}::${match[1].toLowerCase()}::${match[3]}`;
    let group = groups.get(key);
    if (!group) {
      group = { total: Number(match[3]), parts: new Map() };
      groups.set(key, group);
    }
    group.parts.set(Number(match[2]), file);
  }
  const out: HfShardGroup[] = singles.map((file) => ({ primary: file, parts: [file], totalSize: file.size }));
  for (const group of groups.values()) {
    const parts: HfFileEntry[] = [];
    for (let part = 1; part <= group.total; part += 1) {
      const entry = group.parts.get(part);
      if (!entry) {
        // Incomplete: surface every present shard as its own row instead.
        for (const partial of group.parts.values()) out.push({ primary: partial, parts: [partial], totalSize: partial.size });
        parts.length = 0;
        break;
      }
      parts.push(entry);
    }
    if (parts.length === 0) continue;
    out.push({ primary: parts[0], parts, totalSize: parts.reduce((sum, part) => sum + part.size, 0) });
  }
  return collapseReruns(out);
}

/** How far a repo path sits below the root (`gguf/x.gguf` → 1). */
const pathDepth = (path: string): number => path.split('/').length - 1;

/** A row's identity: the file stem without `.gguf` or the `-00001-of-00002`
 *  tail, so a re-upload under another folder maps onto the row the operator
 *  already sees instead of drawing a second one. */
const rowStem = (path: string): string => {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '').toLowerCase();
};

/**
 * One quant, ONE row. A maintainer re-uploading weights parks them in a dated
 * folder (`recompute-20261205/gguf/…`): the copy differs from the root upload
 * by a few hundred bytes of padding, so a name+size key would still let two
 * rows through — and the deeper copy is almost never the one being clicked.
 * The shallowest path wins, then the shorter path, then the larger set.
 *
 * Incomplete shard sets are exempt: there the shard index IS the identity, so
 * a partial upload stays visible file by file, and never shadows (or is
 * shadowed by) a complete set of the same name.
 */
function collapseReruns(groups: HfShardGroup[]): HfShardGroup[] {
  const baseOf = (group: HfShardGroup): string => group.primary.path.slice(group.primary.path.lastIndexOf('/') + 1);
  const isPartial = (group: HfShardGroup): boolean => group.parts.length === 1 && SHARD_RE.test(baseOf(group));

  const winners = new Map<string, HfShardGroup>();
  for (const group of groups) {
    if (isPartial(group)) continue;
    const stem = rowStem(group.primary.path);
    const current = winners.get(stem);
    if (
      !current
      || pathDepth(group.primary.path) < pathDepth(current.primary.path)
      || (pathDepth(group.primary.path) === pathDepth(current.primary.path)
        && (group.primary.path.length < current.primary.path.length
          || (group.primary.path.length === current.primary.path.length && group.parts.length > current.parts.length)))
    ) {
      winners.set(stem, group);
    }
  }

  const partialSeen = new Set<string>();
  return groups.filter((group) => {
    if (!isPartial(group)) return winners.get(rowStem(group.primary.path)) === group;
    if (winners.has(rowStem(group.primary.path))) return false;
    const base = baseOf(group).toLowerCase();
    if (partialSeen.has(base)) return false;
    partialSeen.add(base);
    return true;
  });
}

export type HfCompanionRole = 'drafter' | 'projector' | 'lora' | 'control';

/** A companion GGUF, grouped like weights when it is split. */
export interface HfCompanionGroup extends HfShardGroup {
  role: HfCompanionRole;
  /** llama.cpp `--spec-type` value, for a drafter. */
  kind?: string;
}

/** A repo that exists to SHIP steering data names itself (`…-control-vectors`,
 *  `cvec-…`). Its files are named for the effect (`character_focus`,
 *  `beta-long:35b-style__debias`), so the per-file rule can never see them and
 *  every one would draw as an empty "(other)" quant row. */
const CONTROL_VECTOR_REPO = /(^|[^a-z0-9])(cvec|cvecs|control[-_ .]?vectors?|steering[-_ .]?vectors?|controlvector)([^a-z0-9]|$)/i;

/** Files that are NOT target weights: a projector, a control vector, a LoRA
 *  adapter, or a drafter (by name). Order matters only for ambiguous names:
 *  a projector prefix wins, then a control-vector marker (a steering file may
 *  also carry `lora` in its name), then the adapter. */
export function hfCompanionRole(path: string, repo?: string): { role: HfCompanionRole; kind?: string } | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (isProjectorName(base)) return { role: 'projector' };
  // A control vector is steering data (`--control-vector`). It is a `.gguf`
  // carrying NO weights: left in the ladder it becomes an "(other)" row that
  // installs as a "model" no engine can serve.
  if (isControlVectorName(base)) return { role: 'control' };
  // Some steering repos name their files for the EFFECT (`character_focus`,
  // `debias`), which no filename rule can read as a control vector — but the
  // REPOSITORY says what it ships. A file that still carries a quant tag is
  // weights (a few repos bundle both) and stays in the ladder.
  if (repo != null && CONTROL_VECTOR_REPO.test(repo) && !QUANT_RE.test(base)) return { role: 'control' };
  // A LoRA is a patch llama.cpp applies with `--lora`: download it WITH the
  // weights, never as a size of its own.
  if (isLoraName(base)) return { role: 'lora' };
  const kind = draftKindOf(base);
  return kind ? { role: 'drafter', kind } : null;
}

/** A quantizer's calibration data (`imatrix`, `calibration …`) is input to a
 *  quantization job, never weights to run: it has no quant tag and no launch
 *  profile, so the ladder could only draw it as an unlabeled "other" row. */
const CALIBRATION_GGUF = /(^|[^a-z0-9])(imatrix|calibrat)/i;

export function isCalibrationGguf(text: string): boolean {
  return CALIBRATION_GGUF.test(text);
}

/** Split a repo tree into launchable weights and companion artifacts. The
 *  download panel used to hide every non-weight GGUF behind the quant picker;
 *  now the operator sees drafters, projectors and LoRA adapters as separate
 *  multi-selects. Calibration dumps (`imatrix …`) belong to neither list: they
 *  are input to a quantization job, and no launcher reads them. */
export function splitHfArtifacts(groups: HfShardGroup[], repo?: string): {
  weights: HfShardGroup[];
  companions: HfCompanionGroup[];
} {
  const weights: HfShardGroup[] = [];
  const companions: HfCompanionGroup[] = [];
  for (const group of groups) {
    // Calibration data serves a quantizer, not a run: dropping it here keeps
    // it out of BOTH lists, so it never becomes a quant-less "other" row.
    if (isCalibrationGguf(group.primary.path)) continue;
    const fact = hfCompanionRole(group.primary.path, repo);
    if (!fact) {
      weights.push(group);
      continue;
    }
    companions.push({
      ...group,
      role: fact.role,
      ...(fact.kind ? { kind: fact.kind } : {}),
    });
  }
  return { weights, companions };
}

/**
 * Tokenizer artifacts a repo may ship beside its weights (HF snapshot layout):
 * chat template files plus tokenizer vocab/config files. Only names on this
 * list are fetched automatically with a model download — never unrelated JSON
 * or large data files that happen to share a repo.
 */
const TOKENIZER_FILE_ORDER = [
  'chat_template.jinja',
  'chat_template.json',
  'tokenizer_config.json',
  'tokenizer.json',
  'special_tokens_map.json',
  'added_tokens.json',
  'tokenizer.model',
  'tokenizer.model.v3',
  'sentencepiece.bpe.model',
  'spiece.model',
  'vocab.json',
  'merges.txt',
  'vocab.txt',
];
const TOKENIZER_PRIORITY = new Map(TOKENIZER_FILE_ORDER.map((name, index) => [name, index]));
const TOKENIZER_FILE_MAX_BYTES = 128 * 1024 * 1024;
const TOKENIZER_TOTAL_MAX_BYTES = 256 * 1024 * 1024;
const TOKENIZER_FILE_MAX_COUNT = 16;

/**
 * Pick the tokenizer files of a repo to download alongside the weights.
 *
 * The tree endpoint lists every file; only known tokenizer basenames qualify,
 * one file per basename (the shallowest path wins when a repo carries copies
 * under subfolders), ordered template-first and bounded in count/size so a
 * stray multi-gigabyte file can never ride along. The result is best-effort
 * at call sites: a repo without tokenizer files returns an empty list.
 */
export function selectTokenizerFiles(files: HfFileEntry[]): HfFileEntry[] {
  const picked = new Map<string, { entry: HfFileEntry; depth: number }>();
  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/');
    const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
    if (!TOKENIZER_PRIORITY.has(base)) continue;
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > TOKENIZER_FILE_MAX_BYTES) continue;
    const depth = normalized.split('/').length - 1;
    const current = picked.get(base);
    if (!current || depth < current.depth || (depth === current.depth && normalized < current.entry.path)) {
      picked.set(base, { entry: { ...file, path: normalized }, depth });
    }
  }
  const ordered = [...picked.entries()]
    .sort(([baseA, a], [baseB, b]) => {
      const priority = (TOKENIZER_PRIORITY.get(baseA) ?? 0) - (TOKENIZER_PRIORITY.get(baseB) ?? 0);
      return priority !== 0 ? priority : a.depth - b.depth || a.entry.path.localeCompare(b.entry.path);
    })
    .map(([, value]) => value.entry);
  const out: HfFileEntry[] = [];
  let total = 0;
  for (const entry of ordered) {
    if (out.length >= TOKENIZER_FILE_MAX_COUNT) break;
    if (total + entry.size > TOKENIZER_TOTAL_MAX_BYTES) continue;
    out.push(entry);
    total += entry.size;
  }
  return out;
}

/** The label fill is best-effort enrichment, not a read the page waits on by
 *  design: ONE shared deadline bounds the whole pass so expanding a card never
 *  stacks a network window per unlabeled row. */
const HF_QUANT_FILL_BUDGET_MS = 8_000;
const HF_QUANT_FILL_CONCURRENCY = 4;

/**
 * Label the weight rows the filename could not name. Custom spellings
 * (`…-AD-IQ2-Quality-v3.gguf`) miss `QUANT_RE`, but the GGUF header still
 * declares `general.file_type`, and the same cached Range probe the compat
 * read uses answers it — one request per shard 1, shared with the arch read.
 * A failed or typeless header leaves the row unlabeled ("other" in the
 * console), never guessed.
 */
export async function withHfQuantTags(repo: string, groups: HfShardGroup[]): Promise<HfShardGroup[]> {
  const queue = groups.filter((group) => group.primary.quant == null);
  if (queue.length === 0) return groups;
  const deadline = AbortSignal.timeout(HF_QUANT_FILL_BUDGET_MS);
  const tags = new Map<string, string>();
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      const probe = await probeGgufMeta(hfFileUrl(repo, group.primary.path), deadline);
      const tag = probe ? ggufFileTypeTag(probe.fileType) : null;
      if (tag) tags.set(group.primary.path, tag);
    }
  };
  await Promise.all(Array.from({ length: Math.min(HF_QUANT_FILL_CONCURRENCY, queue.length) }, worker));
  if (tags.size === 0) return groups;
  return groups.map((group) => {
    const tag = tags.get(group.primary.path);
    return tag ? { ...group, primary: { ...group.primary, quant: tag } } : group;
  });
}

/** The quant tag in a GGUF filename (`Model-Q4_K_M.gguf` → `Q4_K_M`). */
export function parseGgufQuant(filename: string): string | undefined {
  const match = QUANT_RE.exec(filename);
  return match ? match[1].toUpperCase() : undefined;
}

/**
 * Parameter count in billions from any name segment (`30B-A3B` → 30,
 * `0.6B` → 0.6, `135M` → 0.135). The B form wins over M when both appear.
 */
export function parseParamsB(name: string): number | undefined {
  for (const match of name.matchAll(/[._-](\d+(?:\.\d+)?)B\b/gi)) {
    const value = Number(match[1]);
    if (value > 0 && value < 2000) return value;
  }
  for (const match of name.matchAll(/[._-](\d+)M\b/g)) {
    const value = Number(match[1]);
    if (value > 0) return value / 1000;
  }
  return undefined;
}

/** The Hub's tree endpoint, flattened: only files, GGUF entries annotated. */
export async function fetchHfModelFiles(repo: string, signal?: AbortSignal): Promise<HfFileEntry[]> {
  if (!isValidRepoId(repo)) throw new Error('invalid model id');
  const raw = await hfJson<Array<Record<string, unknown>>>(`${hfEndpoint()}/api/models/${repo}/tree/main?recursive=true`, HF_TREE_TTL_MS, signal);
  if (!Array.isArray(raw)) return [];
  const files: HfFileEntry[] = [];
  for (const row of raw) {
    if (row.type !== 'file' || typeof row.path !== 'string') continue;
    const lfs = (row.lfs ?? null) as { size?: unknown; oid?: unknown } | null;
    const size = typeof lfs?.size === 'number' ? lfs.size : typeof row.size === 'number' ? row.size : 0;
    const oid = typeof lfs?.oid === 'string' && /^[0-9a-f]{64}$/.test(lfs.oid) ? lfs.oid : undefined;
    const isGguf = row.path.toLowerCase().endsWith('.gguf');
    files.push({
      path: row.path,
      size,
      ...(oid ? { sha256: oid } : {}),
      ...(isGguf ? { quant: parseGgufQuant(row.path) } : {}),
      ...(isGguf ? { paramsB: parseParamsB(row.path) ?? parseParamsB(repo) } : {}),
    });
  }
  return files;
}

/**
 * Hub compatibility the LOADED engines can prove for a repo tree BEFORE any
 * download, attributed per engine. The vocabulary is each engine's own
 * DECLARED compat set (`runtime.familyArches` / `archForModelType` /
 * `catalog()` — ADR-0049 §4); this function holds no engine name. Evidence
 * tiers, strongest first:
 *  - `native` — the tree ships the engine's own single-file packs (the
 *    extension a `shape-pack` family anchors on, or its declared
 *    finished-pack marker).
 *  - `inplace` — the tree matches a catalog `gguf-inplace` family's pinned
 *    files: the engine reads those GGUFs directly, no split/pack step, no
 *    merged-tensor risk.
 *  - `verified` — the shard's GGUF header declares an arch inside that
 *    engine's `familyArches` (the engine parses exactly this string), so the
 *    only step left is the pack build; no "maybe" about it running.
 *  - `possible` — the repo's `config.json` `model_type` maps into that
 *    engine's family arches. WEAK evidence: one model_type spelling covers
 *    several engines' arches (qwen3_moe is both the served Qwen3.6 line and
 *    the plain Qwen3-30B arch no compile exists for), so the real arch is
 *    known only when the serve gate reads the header.
 *  - `unsupported` — a readable model_type or header arch maps outside that
 *    engine's set (a decidable NO).
 * A tier is absent for an engine that proved nothing: silence, never a guess.
 */
export type HfEngineCompatTier = 'native' | 'inplace' | 'verified' | 'possible' | 'unsupported';

export interface HfEngineCompat {
  /** The strongest evidence ANY loaded engine proved (native wins, then
   *  inplace, verified, possible, unsupported). */
  tier: HfEngineCompatTier;
  /** Per-engine evidence keyed by engine id — the console filters on ONE
   *  engine's tier instead of a union that silently mixes them. An engine
   *  that proved nothing is absent; engines with no declared Hub-compat
   *  vocabulary (llama.cpp serves any GGUF without declaring arches) never
   *  appear at all. */
  engines: Record<string, HfEngineCompatTier>;
}

/** Which tier wins when one repo is described as a single aggregate. */
const COMPAT_RANK: Record<HfEngineCompatTier, number> = {
  native: 4,
  inplace: 3,
  verified: 2,
  possible: 1,
  unsupported: 0,
};

/** The config read rides the tree's window: one Hub quota, one cache. */
const HF_COMPAT_TTL_MS = HF_TREE_TTL_MS;

/**
 * Remote GGUF header probe. Many quant repos strip `config.json` (the GSQ/
 * RCO community uploads do), so the only pre-download evidence left is the
 * GGUF header itself — `general.architecture` and `general.file_type` sit in
 * the metadata section of shard 1, and the Hub honors Range reads. The bytes
 * are parsed by `readGgufMetaFromBytes` (gguf.ts — the ONE GGUF format
 * implementation, proven against every local model scan), never a second
 * hand-rolled walk. ONE probe answers both questions (compat tier and market
 * label), because they read the same bytes.
 */
const GGUF_PROBE_WINDOWS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];

/** What one cached header read proved: the arch a compat tier reads and the
 *  file type a market row renders. */
interface HfGgufProbe {
  arch?: string;
  fileType?: number;
}

async function probeGgufMeta(url: string, signal?: AbortSignal): Promise<HfGgufProbe | null> {
  const key = `${resolveLocalEgress().egress}|gguf|${url}`;
  const now = Date.now();
  const hit = hfCache.get(key);
  if (hit && now - hit.at < HF_COMPAT_TTL_MS) return hit.data as HfGgufProbe | null;
  // The arch key sits near the top of the metadata; the tokenizer arrays that
  // follow it are the bulk. One 16 MB read therefore wasted the whole 15 s
  // deadline on a slow mirror and answered "unknown" for EVERY repo — so the
  // window starts small and only grows when the parser says it was cut off.
  for (const windowSize of GGUF_PROBE_WINDOWS) {
    let window: Buffer;
    try {
      const res = await localTransport()(url, {
        headers: { 'User-Agent': USER_AGENT, Range: `bytes=0-${windowSize - 1}` },
        signal: signal ?? AbortSignal.timeout(HF_READ_TIMEOUT_MS),
      });
      if (!res.ok && res.status !== 206) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      // Read AT MOST the window, so a mirror that ignores Range cannot pull a
      // multi-GB body while the deadline runs out.
      const chunks: Uint8Array[] = [];
      let received = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (received < windowSize) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.length;
          }
        }
        await reader.cancel().catch(() => undefined);
        window = Buffer.concat(chunks);
      } else {
        window = Buffer.from(await res.arrayBuffer());
      }
    } catch {
      // A timeout/abort is not evidence about the file; a bigger window would
      // only be slower, so this probe reports "unknown" for this read.
      return null;
    }
    const meta = readGgufMetaFromBytes(window, { fileType: true });
    if (meta.ok) {
      const probe: HfGgufProbe = {
        ...(typeof meta.arch === 'string' ? { arch: meta.arch } : {}),
        ...(meta.fileType != null ? { fileType: meta.fileType } : {}),
      };
      hfCacheSet(key, { at: now, data: probe });
      return probe;
    }
    // Only a short window is retryable; `not-gguf` / a bad version is final.
    if (meta.reason !== 'truncated') {
      hfCacheSet(key, { at: now, data: null });
      return null;
    }
  }
  return null;
}

async function probeGgufArch(url: string, signal?: AbortSignal): Promise<string | null> {
  return (await probeGgufMeta(url, signal))?.arch ?? null;
}

export async function fetchHfEngineCompat(repo: string, files: HfFileEntry[], signal?: AbortSignal): Promise<HfEngineCompat | null> {
  const lower = (p: string) => p.toLowerCase();
  // Only engines that DECLARE what they serve can answer this question; an
  // engine that accepts every GGUF proves nothing before the file is read,
  // so it contributes no tier and no marketplace filter entry. A DISABLED
  // engine (the per-engine console switch, ADR-0045 §10) is equally out: its
  // rows refuse every install, so evidence for it would be a filter entry
  // whose clicks all fail — the same rule the catalog tabs follow.
  const engines = launchableEngines().filter((engine) =>
    engineDeclaresHubCompat(engine) && resolveEngineEnabled(engine.id, engine.enabledByDefault));
  if (engines.length === 0) return null;
  const tiers: Record<string, HfEngineCompatTier> = {};
  const hasGguf = files.some((file) => lower(file.path).endsWith('.gguf'));
  const lowerPaths = files.map((file) => path.basename(file.path).toLowerCase());

  // Native + inplace evidence is tree-local and strongest. Both shapes are
  // DERIVED from the engine's own declarations — this function names no
  // vendor:
  //  - a single-file native pack, recognized by the extension its
  //    `shape-pack` catalog family anchors on;
  //  - the engine's DECLARED finished-pack marker (its packer publishes it
  //    LAST, so a half-built pack cannot match — the marker is the proof);
  //  - a gguf-inplace family's PINNED file names (the same matcher the serve
  //    gate uses against the catalog's own file lists).
  for (const engine of engines) {
    const suffixes = enginePackSuffixesFor(engine);
    const marker = engine.runtime?.hubNativePackMarker?.toLowerCase();
    if (suffixes.some((suffix) => files.some((file) => lower(file.path).endsWith(suffix))) ||
        (marker !== undefined && files.some((file) => lower(file.path) === marker))) {
      tiers[engine.id] = 'native';
      continue;
    }
    if (!hasGguf) continue;
    const catalog = effectiveCatalog(engine);
    const inplace = catalog?.families.some((family) =>
      family.layout.kind === 'gguf-inplace' &&
      family.models.some((model) => model.files.some((pinned) => lowerPaths.includes(path.basename(pinned.path).toLowerCase())))
    );
    if (inplace) tiers[engine.id] = 'inplace';
  }

  const pending = engines.filter((engine) => tiers[engine.id] === undefined && (hasGguf || lowerPaths.includes('config.json')));
  // Both evidence reads are independent and the header outranks a config
  // hint: a config `model_type` means something to an engine declaring the
  // map, the GGUF header to one declaring its arch set. An engine with a map
  // AND an arch set (Strata) used to stop at the weaker `possible` verdict
  // whenever config.json existed, and an engine with arches only (Magnitude)
  // got NO verdict at all then — the header read must not be gated on the
  // config read's absence.
  const usesConfig = pending.some((engine) => typeof engine.runtime?.archForModelType === 'function');
  const usesArches = pending.some((engine) => engineServedArches(engine).length > 0);
  let config: Record<string, unknown> | null = null;
  if (usesConfig) {
    try {
      config = await hfJson<Record<string, unknown>>(`${hfEndpoint()}/${repo}/resolve/main/config.json`, HF_COMPAT_TTL_MS, signal);
    } catch {
      config = null;
    }
  }
  if (config) {
    const modelType = config.model_type;
    for (const engine of pending) {
      const mapArch = engine.runtime?.archForModelType;
      if (typeof mapArch !== 'function') continue;
      // The config's model_type is WEAK evidence: several engines' files share
      // one spelling (qwen3_moe covers both the served Qwen3.6 line and the
      // plain Qwen3-30B arch no engine compile exists for), so it says
      // "possible" — the serve gate's own arch read stays the decider. A
      // readable config whose model_type maps outside this engine's set is its
      // decidable no; an unreadable/gated config stays unknown (absent).
      if (typeof modelType !== 'string') continue;
      tiers[engine.id] = mapArch(modelType) ? 'possible' : 'unsupported';
    }
  }
  if (usesArches) {
    // The GGUF header of shard 1 is the physical evidence — the arch string
    // llama.cpp wrote, read over a Range probe, not a name guess. It runs even
    // when config.json existed, because the header IS the file's identity and
    // overrides the weaker `possible` / `unsupported` config hint.
    // Shard 1 of the MODEL, not the smallest GGUF — an imatrix or calibration
    // dump is smaller than any weight shard and its header proves nothing
    // about the model. The `-00001-of-` name is the writer's own shard mark.
    const ggufs = files.filter((file) => lower(file.path).endsWith('.gguf'));
    const shard1 = ggufs.find((file) => /-00001-of-\d+\.gguf$/i.test(file.path))
      ?? ggufs.find((file) => !/-\d+-of-\d+\.gguf$/i.test(file.path) && !isCalibrationGguf(file.path))
      ?? ggufs[0];
    const arch = shard1 ? await probeGgufArch(hfFileUrl(repo, shard1.path), signal) : null;
    if (arch) {
      for (const engine of pending) {
        const arches = engineServedArches(engine);
        if (arches.length === 0) continue;
        // The header arch IS the file's own identity: the engine parses
        // exactly this string, so a whitelisted arch here is VERIFIED — the
        // pack build is the only step left, never a "maybe it runs".
        tiers[engine.id] = arches.includes(arch) ? 'verified' : 'unsupported';
      }
    }
  }

  const values = Object.values(tiers);
  if (values.length === 0) return null;
  const tier = values.reduce((best, next) => (COMPAT_RANK[next] > COMPAT_RANK[best] ? next : best));
  return { tier, engines: tiers };
}

/**
 * Resumable download URL for one repo file (the Hub honors Range). `revision`
 * is a pinned commit: an engine catalog names one so the bytes installed are
 * the bytes it validated, not whatever `main` holds today.
 */
export function hfFileUrl(repo: string, filename: string, revision?: string): string {
  const ref = revision && /^[0-9a-f]{7,40}$/i.test(revision) ? revision : 'main';
  return `${hfEndpoint()}/${repo}/resolve/${ref}/${filename.split('/').map(encodeURIComponent).join('/')}`;
}

/** Format helpers the console and the marketplace rows share. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
