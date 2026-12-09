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
import { readGgufMetaFromBytes } from './gguf.js';
import { localTransport } from './transport.js';
import { launchableEngines, engineDeclaresHubCompat, enginePackSuffixesFor, engineServedArches } from './engines.js';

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
    // The market's egress, resolved at call time: `direct` or the operator's
    // outbound proxy (a proxy-only setup must never leak a direct Hub read).
    const res = await localTransport()(url, { headers: hfHeaders(), signal: controller.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 429) throw new Error('HuggingFace rate limited this gateway (429); retry later');
      if (res.status === 401 || res.status === 403) throw new Error(`HuggingFace refused the request (${res.status}); a gated repo needs HF_TOKEN`);
      if (res.status === 404) throw new Error('model not found on HuggingFace');
      throw new Error(`HuggingFace request failed (${res.status})`);
    }
    return (await res.json()) as T;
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
/** Bounded so an operator searching all day cannot grow the map forever. */
const HF_CACHE_MAX_ENTRIES = 200;

const hfCache = new Map<string, { at: number; data: unknown }>();
const hfInFlight = new Map<string, Promise<unknown>>();

/** Drop every cached Hub read (tests). */
export function resetHfCache(): void {
  hfCache.clear();
  hfInFlight.clear();
}

function hfJson<T>(url: string, ttlMs: number, signal?: AbortSignal): Promise<T> {
  // A caller-supplied abort must not cancel a shareable read, so an aborted
  // egress stays a direct, uncached fetch.
  if (signal) return fetchHfJson<T>(url, signal);
  // The EGRESS is part of the key: the same URL read over the proxy and over a
  // direct dial are not interchangeable answers once the operator flips the
  // switch, and a shared entry would make the switch look like it did nothing.
  const key = `${resolveLocalEgress().egress}|${url}`;
  const now = Date.now();
  const hit = hfCache.get(key);
  if (hit && now - hit.at < ttlMs) {
    // Re-insert so the LRU bound evicts the least recently READ entry.
    hfCache.delete(key);
    hfCache.set(key, hit);
    return Promise.resolve(hit.data as T);
  }
  const pending = hfInFlight.get(key);
  if (pending) return pending as Promise<T>;
  const request = fetchHfJson<T>(url)
    .then((data) => {
      hfCache.delete(key);
      hfCache.set(key, { at: Date.now(), data });
      while (hfCache.size > HF_CACHE_MAX_ENTRIES) {
        const oldest = hfCache.keys().next().value;
        if (oldest === undefined) break;
        hfCache.delete(oldest);
      }
      return data;
    })
    .finally(() => {
      if (hfInFlight.get(key) === request) hfInFlight.delete(key);
    });
  hfInFlight.set(key, request);
  return request;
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
  return raw.map((row) => ({
    id: typeof row.id === 'string' ? row.id : '',
    likes: typeof row.likes === 'number' ? row.likes : 0,
    downloads: typeof row.downloads === 'number' ? row.downloads : 0,
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 8) : [],
    ...(typeof row.pipeline_tag === 'string' ? { pipelineTag: row.pipeline_tag } : {}),
    ...(typeof row.lastModified === 'string' ? { lastModified: row.lastModified } : {}),
    ...(row.gated === true ? { gated: true } : {}),
  })).filter((model) => model.id);
}

/** Repo id guard: `owner/name`, nothing else reaches the URL path. */
export function isValidRepoId(repo: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\/[A-Za-z0-9][A-Za-z0-9._-]{0,94}$/.test(repo);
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
  return out;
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
 * `catalog()` — ADR-0048 §4); this function holds no engine name. Evidence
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
 * Remote GGUF arch probe. Many quant repos strip `config.json` (the GSQ/
 * RCO community uploads do), so the only pre-download arch evidence left is
 * the GGUF header itself — `general.architecture` sits in the metadata
 * section of shard 1, and the Hub honors Range reads. The bytes are parsed
 * by `readGgufMetaFromBytes` (gguf.ts — the ONE GGUF format implementation,
 * proven against every local model scan), never a second hand-rolled walk.
 */
const GGUF_PROBE_WINDOWS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];

async function probeGgufArch(url: string, signal?: AbortSignal): Promise<string | null> {
  const key = `${resolveLocalEgress().egress}|arch|${url}`;
  const now = Date.now();
  const hit = hfCache.get(key);
  if (hit && now - hit.at < HF_COMPAT_TTL_MS) return (hit.data as string) || null;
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
    const meta = readGgufMetaFromBytes(window);
    if (meta.ok) {
      const arch = typeof meta.arch === 'string' ? meta.arch : null;
      hfCache.set(key, { at: now, data: arch ?? '' });
      return arch;
    }
    // Only a short window is retryable; `not-gguf` / a bad version is final.
    if (meta.reason !== 'truncated') {
      hfCache.set(key, { at: now, data: '' });
      return null;
    }
  }
  return null;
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
    const catalog = engine.runtime?.catalog?.();
    const inplace = catalog?.families.some((family) =>
      family.layout.kind === 'gguf-inplace' &&
      family.models.some((model) => model.files.some((pinned) => lowerPaths.includes(path.basename(pinned.path).toLowerCase())))
    );
    if (inplace) tiers[engine.id] = 'inplace';
  }

  const pending = engines.filter((engine) => tiers[engine.id] === undefined && hasGguf);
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
      ?? ggufs.find((file) => !/-\d+-of-\d+\.gguf$/i.test(file.path) && !/imatrix|calibrat/i.test(file.path))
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
