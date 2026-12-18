/**
 * The marketplace's Recommended tab: a persisted, stale-while-revalidate
 * snapshot of what the Hub is trending among GGUF repos.
 *
 * The curated list in the console is the PINNED seed and the copy overrides;
 * membership comes from here. A repo must appear in TWO consecutive successful
 * reads before it joins, and it leaves after two consecutive absences, so the
 * list cannot reshuffle on one trending fluctuation. The snapshot survives a
 * gateway restart: a restart during a Hub outage still paints the last good
 * answer instead of an empty tab.
 *
 * The Hub read is one request (`filter=gguf`, `sort=trendingScore`). Family
 * variants (`Qwen3-8B-GGUF`, `Qwen3-8B-UD-GGUF`, ...) collapse to one card,
 * keeping the variant with the most downloads — the trending order alone would
 * hand the slot to whichever uploader happened to spike.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fetchHfJson, hfCredentialKey, hfEndpoint, type HfModelSummary } from './hf.js';
import { modelsRoot } from './model-store.js';
import { renameWithRetry } from '../utils/atomic-write.js';

export type HfRecommendedCat = 'chat' | 'code' | 'vision' | 'reasoning';

export interface HfRecommendedItem {
  repo: string;
  name: string;
  vendor: string;
  cats: HfRecommendedCat[];
  downloads: number;
  likes: number;
  /** Hub trending score at the read that last saw this repo — the heat axis
   *  the Recommended tab is sorted on. Absent on snapshots written before the
   *  field existed (their stored order is still heat order). */
  trendingScore?: number;
  lastModified?: string;
  gated?: boolean;
}

export interface HfRecommendedSnapshot {
  version: 1;
  fetchedAt: number;
  items: HfRecommendedItem[];
  /** Repo ids the last successful upstream read returned (deduped). */
  seen: string[];
  /** Consecutive absences, per currently shown repo. */
  misses: Record<string, number>;
  failures?: number;
  lastError?: string;
  nextRetryAt?: number;
}

export interface HfRecommendedMeta {
  fetchedAt: number;
  stale: boolean;
  source: 'live' | 'disk' | 'fallback';
  lastError?: string;
  nextRetryAt?: number;
}

export interface HfRecommendedAnswer {
  items: HfRecommendedItem[];
  meta: HfRecommendedMeta;
}

/** One upstream read per ten minutes; requested ±1 min so many gateways do not
 *  synchronize their Hub calls. */
export const HF_RECOMMENDED_TTL_MS = 10 * 60_000;
const TTL_JITTER_MS = 60_000;
const CANDIDATE_LIMIT = 100;
const MAX_ITEMS = 30;
/** A repo joins on its second consecutive appearance and leaves on its second
 *  consecutive absence. */
const MAX_ABSENT_READS = 2;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;

export interface HfRecommendedReadOptions {
  /** Force an upstream read even when the snapshot is fresh. Also bypasses the
   *  failure backoff, for an explicit operator retry. */
  refresh?: boolean;
  /** Wait for the read instead of returning the current snapshot. */
  wait?: boolean;
  /** Ignore the failure backoff. */
  force?: boolean;
  /** Injectable clock (tests). */
  now?: number;
  /** Injectable TTL (tests). */
  ttlMs?: number;
  /** Injectable candidate source (tests). */
  fetchCandidates?: () => Promise<HfModelSummary[]>;
}

let memory: HfRecommendedSnapshot | null = null;
let memoryLoaded = false;
let credential: string | undefined;
let generation = 0;
let origin: HfRecommendedMeta['source'] = 'fallback';
let inflight: Promise<void> | null = null;
let ttlJitter = Math.round((Math.random() * 2 - 1) * TTL_JITTER_MS);


function snapshotFile(): string {
  return path.join(modelsRoot(), 'hf-recommended.json');
}

function isSnapshot(value: unknown): value is HfRecommendedSnapshot {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<HfRecommendedSnapshot>;
  return (
    row.version === 1 &&
    typeof row.fetchedAt === 'number' &&
    Array.isArray(row.items) &&
    Array.isArray(row.seen) &&
    row.misses != null &&
    typeof row.misses === 'object' &&
    !Array.isArray(row.misses)
  );
}

function loadSnapshot(): HfRecommendedSnapshot | null {
  if (memoryLoaded) return memory;
  memoryLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotFile(), 'utf8')) as unknown;
    if (isSnapshot(parsed) && 'credential' in parsed && parsed.credential === credential) {
      memory = parsed;
      origin = 'disk';
      return memory;
    }
  } catch {
    // No snapshot, a torn write, or a different schema: the seed is the answer.
  }
  memory = null;
  origin = 'fallback';
  return null;
}

function saveSnapshot(snapshot: HfRecommendedSnapshot): void {
  memory = snapshot;
  memoryLoaded = true;
  try {
    fs.mkdirSync(modelsRoot(), { recursive: true });
    const target = snapshotFile();
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ ...snapshot, credential }, null, 2)}\n`, 'utf8');
    renameWithRetry(temp, target);
  } catch {
    // The snapshot is a cache; the in-memory copy still serves this process.
  }
}

const OWNER_LABELS: Record<string, string> = {
  qwen: 'Qwen',
  google: 'Google',
  'meta-llama': 'Meta',
  'deepseek-ai': 'DeepSeek',
  openai: 'OpenAI',
  mistralai: 'Mistral',
  'zai-org': 'Zhipu',
  zhipuai: 'Zhipu',
  huggingfacetb: 'HuggingFace',
  unsloth: 'Unsloth',
  bartowski: 'Bartowski',
  thebloke: 'TheBloke',
  mradermacher: 'mradermacher',
};

/** The pipelines that produce weights a local chat/vision engine can run.
 *  Diffusion and audio repos are GGUF-tagged too, but a download from here
 *  would dead-end at launch. An absent pipeline tag stays (the Hub omits it on
 *  some community uploads). */
const TEXT_PIPELINES: Record<string, true> = {
  'text-generation': true,
  'image-text-to-text': true,
  'text2text-generation': true,
};

const FORMAT_PARTS: Record<string, true> = {
  gguf: true,
  gsq: true,
  rco: true,
  ud: true,
  i1: true,
  // Quant-tag sub-parts (`Q4_K_M`, `IQ4_XS`, `UD-Q4_K_XL`).
  k: true,
  m: true,
  l: true,
  s: true,
  xl: true,
  xs: true,
  xxs: true,
  n: true,
};

/** Family key for dedupe: repo basename without the quant/format decoration.
 *  Owner is deliberately ignored — `unsloth/Qwen3-8B-GGUF` and
 *  `bartowski/Qwen3-8B-GGUF` are the same model. */
export function recommendedFamilyKey(repo: string): string {
  const base = (repo.split('/').pop() ?? repo).toLowerCase();
  const parts = base.split(/[^a-z0-9]+/).filter(Boolean);
  const kept = parts.filter((part, index) => {
    if (index === 0) return true;
    if (FORMAT_PARTS[part] === true) return false;
    // Quant widths (`q4`, `iq2`, `bf16`, ...) are format, not model identity.
    if (/^(?:bf16|f16|f32|fp16|fp32|iq\d+|q\d+.*)$/.test(part)) return false;
    return true;
  });
  return kept.join('-');
}

function nameFromRepo(repo: string): string {
  const base = repo.split('/').pop() ?? repo;
  return base
    .replace(/[-_.]gguf$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || base;
}


function catsFor(repo: string, tags: string[], pipelineTag: string | undefined): HfRecommendedCat[] {
  const haystack = `${repo} ${tags.join(' ')}`.toLowerCase();
  const cats: HfRecommendedCat[] = [];
  const token = (word: string) => new RegExp(`(?:^|[^a-z])${word}(?:[^a-z]|$)`).test(haystack);
  if (pipelineTag === 'image-text-to-text'
    || tags.some((tag) => /^(?:image-text-to-text|vision|multimodal)$/i.test(tag))
    || token('vl') || token('vision') || token('multimodal') || token('omni')) {
    cats.push('vision');
  }
  if (token('coder') || token('code') || token('codex')) cats.push('code');
  if (token('reasoning') || token('reasoner') || token('r1') || token('thinking')) cats.push('reasoning');
  return cats.length > 0 ? cats : ['chat'];
}

function recommendedItem(row: HfModelSummary): HfRecommendedItem | null {
  if (!row.id || row.id.split('/').length !== 2) return null;
  if (row.pipelineTag && TEXT_PIPELINES[row.pipelineTag] !== true) return null;
  const owner = row.id.split('/')[0] ?? '';
  return {
    repo: row.id,
    name: nameFromRepo(row.id),
    vendor: OWNER_LABELS[owner.toLowerCase()] ?? owner,
    cats: catsFor(row.id, row.tags, row.pipelineTag),
    downloads: row.downloads,
    likes: row.likes,
    ...(row.trendingScore != null ? { trendingScore: row.trendingScore } : {}),
    ...(row.lastModified ? { lastModified: row.lastModified } : {}),
    ...(row.gated ? { gated: true } : {}),
  };
}

/** Heat order for the Recommended tab: higher Hub trendingScore first, then
 *  downloads, then likes, then the repo id for a deterministic tie-break. A
 *  snapshot written without `trendingScore` returns 0 so its stored order is
 *  preserved by the caller's rank fallback. */
export function compareRecommendedHeat(a: HfRecommendedItem, b: HfRecommendedItem): number {
  if (a.trendingScore == null && b.trendingScore == null) return 0;
  const scoreA = a.trendingScore ?? Number.NEGATIVE_INFINITY;
  const scoreB = b.trendingScore ?? Number.NEGATIVE_INFINITY;
  if (scoreA !== scoreB) return scoreB - scoreA;
  if (a.downloads !== b.downloads) return b.downloads - a.downloads;
  if (a.likes !== b.likes) return b.likes - a.likes;
  return a.repo.localeCompare(b.repo);
}

/** Dedupe one upstream answer into the list the tab shows: one card per model
 *  family, most-downloaded publisher wins, capped and kept in trending order. */
export function recommendedFromSummaries(rows: HfModelSummary[]): HfRecommendedItem[] {
  const picked = new Map<string, { item: HfRecommendedItem; rank: number }>();
  for (let rank = 0; rank < rows.length; rank += 1) {
    const item = recommendedItem(rows[rank]);
    if (!item) continue;
    const key = recommendedFamilyKey(item.repo);
    const previous = picked.get(key);
    if (
      !previous
      || item.downloads > previous.item.downloads
      || (item.downloads === previous.item.downloads && rank < previous.rank)
    ) {
      picked.set(key, { item, rank: previous ? previous.rank : rank });
    }
  }
  return [...picked.values()]
    .sort((a, b) => compareRecommendedHeat(a.item, b.item) || a.rank - b.rank)
    .slice(0, MAX_ITEMS)
    .map((entry) => entry.item);
}

/** Apply the two-read hysteresis to one upstream answer. Exported for tests. */
export function evolveRecommended(
  previous: HfRecommendedSnapshot | null,
  candidates: HfRecommendedItem[],
  fetchedAt: number,
): HfRecommendedSnapshot {
  const seen = candidates.map((item) => item.repo);
  if (!previous || previous.items.length === 0) {
    return { version: 1, fetchedAt, items: candidates, seen, misses: {}, failures: 0 };
  }
  const oldByRepo = new Map(previous.items.map((item) => [item.repo, item]));
  const candidateRepos = new Set(seen);
  const seenLastRead = new Set(previous.seen);
  const items: HfRecommendedItem[] = [];
  for (const item of candidates) {
    // A repo already on screen refreshes its metrics immediately; a brand-new
    // repo waits until it has survived two consecutive upstream reads.
    if (oldByRepo.has(item.repo) || seenLastRead.has(item.repo)) items.push(item);
  }
  const misses: Record<string, number> = {};
  for (const item of previous.items) {
    if (candidateRepos.has(item.repo)) continue;
    const count = (previous.misses[item.repo] ?? 0) + 1;
    if (count < MAX_ABSENT_READS) {
      misses[item.repo] = count;
      // Retained rows go last: they are on their way out and must not push a
      // currently trending model down the page.
      items.push(item);
    }
  }
  return { version: 1, fetchedAt, items, seen, misses, failures: 0 };
}


function recordFailure(err: unknown, now: number): void {
  const previous = loadSnapshot();
  const failures = (previous?.failures ?? 0) + 1;
  saveSnapshot({
    version: 1,
    fetchedAt: previous?.fetchedAt ?? 0,
    items: previous?.items ?? [],
    seen: previous?.seen ?? [],
    misses: previous?.misses ?? {},
    failures,
    lastError: err instanceof Error ? err.message : String(err),
    nextRetryAt: now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1)),
  });
}

async function fetchRecommendedCandidates(): Promise<HfModelSummary[]> {
  const url = new URL(`${hfEndpoint()}/api/models`);
  url.searchParams.set('filter', 'gguf');
  url.searchParams.set('sort', 'trendingScore');
  url.searchParams.set('direction', '-1');
  url.searchParams.set('limit', String(CANDIDATE_LIMIT));
  const raw = await fetchHfJson<Array<Record<string, unknown>>>(url.toString());
  if (!Array.isArray(raw)) return [];
  return raw.map((row) => ({
    id: typeof row.id === 'string' ? row.id : '',
    likes: typeof row.likes === 'number' ? row.likes : 0,
    downloads: typeof row.downloads === 'number' ? row.downloads : 0,
    ...(typeof row.trendingScore === 'number' ? { trendingScore: row.trendingScore } : {}),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    ...(typeof row.pipeline_tag === 'string' ? { pipelineTag: row.pipeline_tag } : {}),
    ...(typeof row.lastModified === 'string' ? { lastModified: row.lastModified } : {}),
    ...(row.gated === true || (typeof row.gated === 'string' && row.gated !== 'false') ? { gated: true } : {}),
  })).filter((row) => row.id);
}

function startRefresh(fetchCandidates: () => Promise<HfModelSummary[]>): Promise<void> {
  if (inflight) return inflight;
  const now = Date.now();
  const startedGeneration = generation;
  const isCurrent = () => startedGeneration === generation && credential === hfCredentialKey();
  inflight = (async () => {
    try {
      const candidates = recommendedFromSummaries(await fetchCandidates());
      if (!isCurrent()) return;
      saveSnapshot(evolveRecommended(loadSnapshot(), candidates, Date.now()));
      origin = 'live';
    } catch (err) {
      if (isCurrent()) recordFailure(err, now);
      throw err;
    } finally {
      if (startedGeneration === generation) inflight = null;
    }
  })();
  return inflight;
}

function answerFrom(snapshot: HfRecommendedSnapshot | null, now: number, ttlMs: number): HfRecommendedAnswer {
  const fetchedAt = snapshot?.fetchedAt ?? 0;
  const source: HfRecommendedMeta['source'] = snapshot && snapshot.items.length > 0
    ? (origin === 'live' ? 'live' : 'disk')
    : 'fallback';
  return {
    items: snapshot?.items ?? [],
    meta: {
      fetchedAt,
      stale: fetchedAt === 0 || now - fetchedAt >= ttlMs,
      source,
      ...(snapshot?.lastError ? { lastError: snapshot.lastError } : {}),
      ...(snapshot?.nextRetryAt ? { nextRetryAt: snapshot.nextRetryAt } : {}),
    },
  };
}

/**
 * Read the recommended snapshot, refreshing it according to SWR:
 *  - no snapshot: wait for the read (the tab has nothing to show);
 *  - stale: return the snapshot now, refresh in the background;
 *  - `refresh`: re-read now (background unless `wait`), unless the failure
 *    backoff is armed; `force` bypasses that arm.
 */
export async function readHfRecommended(options: HfRecommendedReadOptions = {}): Promise<HfRecommendedAnswer> {
  const currentCredential = hfCredentialKey();
  if (credential !== currentCredential) {
    credential = currentCredential;
    generation += 1;
    memory = null;
    memoryLoaded = false;
    inflight = null;
  }
  const before = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? HF_RECOMMENDED_TTL_MS + ttlJitter;
  const snapshot = loadSnapshot();
  const stale = !snapshot || before - snapshot.fetchedAt >= ttlMs;
  const blocked = options.force !== true && before < (snapshot?.nextRetryAt ?? 0);
  const shouldRefresh = !blocked && (options.refresh === true || stale);
  if (shouldRefresh) {
    const pending = startRefresh(options.fetchCandidates ?? fetchRecommendedCandidates);
    if (!snapshot || options.wait) await pending.catch(() => undefined);
    else void pending.catch(() => undefined);
  } else if (options.wait && inflight) {
    await inflight.catch(() => undefined);
  }
  const after = currentCredential === hfCredentialKey() && currentCredential === credential ? loadSnapshot() : null;
  return answerFrom(after, options.now ?? Date.now(), ttlMs);
}

/** Test hook: drop the in-memory copy and the persisted snapshot. */
export function resetHfRecommendedForTests(): void {
  credential = undefined;
  generation += 1;
  memory = null;
  memoryLoaded = false;
  origin = 'fallback';
  inflight = null;
  ttlJitter = 0;
  try {
    fs.rmSync(snapshotFile(), { force: true });
  } catch {
    // nothing to remove
  }
}

/** Test hook: keep the persisted snapshot, forget the process-local copy (a
 *  simulated restart). */
export function resetHfRecommendedMemoryForTests(): void {
  credential = undefined;
  generation += 1;
  memory = null;
  memoryLoaded = false;
  origin = 'fallback';
  inflight = null;
}
