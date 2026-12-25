import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config/index.js';
import { getEnvRootDir } from '../config/env.js';
import type { JudgeConfig } from '../config/types.js';
import type { CriteriaProfile } from '../types/router.js';

/**
 * Decision-capture SINK for the routing judge System One decision call. Nothing else
 * records what the judge decided, which is exactly the raw material two
 * future capabilities need:
 *   - distilling converted chat-model judgments into a routing judge model
 *   - calibrating the "uncalibrated self-report" confidence
 *
 * Deferred data cannot be recovered, so the sink exists from day one — but it
 * is OPT-IN behind a SINGLE-KEY gate: `judge.collectEnabled`. The
 * old capture-tree gates (the audit log's master/sub switches) are gone
 * entirely — the audit log is single-master now, and it never involves this
 * sink; the capture page never shows these rows either. `state` carries user
 * conversation content, so the default stays OFF. Nothing consumes the file
 * yet by design; the trainer for routing judge models is deliberately out
 * of scope until real traffic exists to train on.
 *
 * Size cap: the dataset is MACHINE-LOCAL training material, NOT an
 * environment-archive payload entry (ADR-0007) — it never rides an export, so
 * its ceiling is a corpus bound, not a portability one. 512 MB is ample to
 * distill from (≈100k+ triples at the digest's 12 KB worst case / 1–4 KB
 * typical) while still bounding an opt-in file that carries user conversation
 * content. The capacity check carries each record's own bytes. At the cap
 * writes PAUSE (one warn per process); the console archives the file aside
 * (never truncates), which resumes collection.
 *
 * Gating lives HERE, not in the judge: callers stay dumb and just hand over
 * the decided row. Console config saves hot-apply via applyConfig (called
 * beside CaptureRecorder.applyConfig in routes/console.ts, fed the
 * judge node) — no restart.
 *
 * Correlation note: rows carry no requestId (the judge call has none in scope).
 * Join with trace records by timestamp proximity when an
 * accuracy evaluation is built — or thread requestId through routeAsync in a
 * future change.
 */

export interface DecisionCaptureRecord {
  v: 1;
  ts: string;
  source: 'judge_decision';
  model: string;
  provider: string;
  /** Which path served the judge call ('native' passthrough or 'converted'). */
  upstreamKind: 'converted' | 'native';
  /** The exact System One state the judge evaluated (user content — opt-in). */
  state: unknown;
  tier: string;
  confidence: number;
  /**
   * Which criteria variant the tier question carried (ADR-0001 §4a). A
   * distillation corpus that mixes variants without saying so trains the wrong
   * thing, so the row always records it — `balanced` included.
   */
  criteriaProfile: CriteriaProfile;
  latencyMs: number;
}

// Fixed dataset path, relative to the ACTIVE ENVIRONMENT's root (see
// applyConfig): the trainer-side contract reads this exact file, so unlike
// the retired decisionCapture block it is no longer a config knob. The path
// resolves against the env root (env.ts getEnvPaths). Upgrade path if it ever
// must move: add a judge.collectDatasetPath key next to the gate.
const DATASET_PATH = './data/judge-decisions.jsonl';
/** Pre-rename dataset name, moved in place on first use so samples survive. */
const LEGACY_DATASET_PATH = './data/layer2-decisions.jsonl';

// Corpus ceiling — a TRAINING bound, not the archive's per-entry cap: this file
// is machine-local (import-only key, never exported — ADR-0007), so no archive
// guard refuses it by size. 512 MB ≈ 100k+ triples at the judge digest budgets.
const MAX_DATASET_BYTES = 512 * 1024 * 1024;

let captureConfig: { enabled: boolean; datasetPath: string } | null = null;
let capWarned = false;
/** Re-stat cadence for the sink's cap check; enqueued records are counted in
 *  between, so a decision write costs no synchronous stat. */
const STAT_RECHECK_MS = 2000;
let datasetBytesCache: { path: string; bytes: number; checkedAt: number } | null = null;

/** Cached dataset size: one `stat` per STAT_RECHECK_MS (external archive/rotation
 *  is picked up on the next refresh). */
function datasetBytesCached(datasetPath: string): number {
  const now = Date.now();
  if (!datasetBytesCache || datasetBytesCache.path !== datasetPath || now - datasetBytesCache.checkedAt >= STAT_RECHECK_MS) {
    let bytes = 0;
    try {
      bytes = fs.statSync(datasetPath).size;
    } catch {
      bytes = 0; // absent = fresh
    }
    datasetBytesCache = { path: datasetPath, bytes, checkedAt: now };
  }
  return datasetBytesCache.bytes;
}

/**
 * Derive the gate from the judge config node: the sink writes
 * only when `collectEnabled` is literally true (single key; absent/false =
 * closed). Called by the console save paths and lazily to seed from disk
 * config.
 */
export function applyConfig(cfg?: JudgeConfig): { enabled: boolean; datasetPath: string } {
  const enabled = cfg?.collectEnabled === true;
  const datasetPath = path.resolve(getEnvRootDir(), DATASET_PATH);
  const legacyPath = path.resolve(getEnvRootDir(), LEGACY_DATASET_PATH);
  try {
    if (!fs.existsSync(datasetPath) && fs.existsSync(legacyPath)) fs.renameSync(legacyPath, datasetPath);
  } catch {
    // A rename failure leaves the old file inert; sampling still appends to
    // the new path once the directory exists.
  }
  captureConfig = { enabled, datasetPath };
  if (enabled) {
    const dir = path.dirname(datasetPath);
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        // Sink failures must never touch routing — handled at append time too.
      }
    }
  }
  return captureConfig;
}

/**
 * Pure capacity check (exported as the test seam — no 512 MB fixtures).
 * A missing file counts as empty. `incomingBytes` is the record about to be
 * written, so the file never crosses the ceiling; under concurrency a few
 * already-in-flight appends can still overshoot by one line each — this is a
 * disk/portability bound, not a record ledger. The first caller past the cap
 * warns ONCE per process and every later caller is told "no capacity" until the
 * file shrinks (console archive, delete or rotate) or the process restarts.
 */
export function datasetHasCapacity(
  datasetPath: string,
  incomingBytes: number,
  maxBytes: number = MAX_DATASET_BYTES,
  knownSize?: number
): boolean {
  let size = knownSize;
  if (size === undefined) {
    try {
      size = fs.statSync(datasetPath).size;
    } catch {
      size = 0; // absent = fresh
    }
  }
  if (size + incomingBytes > maxBytes) {
    if (!capWarned) {
      capWarned = true;
      console.warn(
        '[judge-decisions] dataset cap reached, sampling paused — archive data/judge-decisions.jsonl in the console (or delete/rotate it) to resume (warns once per process).'
      );
    }
    return false;
  }
  return true;
}

/** Current gate state; seeded from the disk config until a hot apply lands. */
function getConfig(): { enabled: boolean; datasetPath: string } {
  return captureConfig ?? applyConfig(loadConfig().judge);
}

/** Append one decided decision. Fire-and-forget: capture is observability, so
 *  every failure degrades to a warn, never an error thrown into routing. */
export function captureDecision(record: Omit<DecisionCaptureRecord, 'v' | 'ts' | 'source'>): void {
  const config = getConfig();
  if (!config.enabled) return;
  const line =
    JSON.stringify({ v: 1, ts: new Date().toISOString(), source: 'judge_decision', ...record } satisfies DecisionCaptureRecord) + '\n';
  // The check carries this record's bytes: the corpus never crosses its own
  // ceiling, and no archive size gate applies (the file is machine-local).
  const incomingBytes = Buffer.byteLength(line, 'utf8');
  const size = datasetBytesCached(config.datasetPath);
  if (!datasetHasCapacity(config.datasetPath, incomingBytes, MAX_DATASET_BYTES, size)) return;
  // Optimistic bookkeeping: the append below is fire-and-forget, so count the
  // record now; a failed write only pauses sampling slightly early.
  if (datasetBytesCache && datasetBytesCache.path === config.datasetPath) {
    datasetBytesCache.bytes += incomingBytes;
  }
  fs.promises
    .appendFile(config.datasetPath, line, 'utf8')
    .catch((err: unknown) =>
      console.warn(`[RoutingJudge] decision capture write failed: ${err instanceof Error ? err.message : String(err)}`)
    );
}

/** Test seam: drop the cached gate so the next call re-seeds from disk, and
 *  allow the once-per-process cap warning to fire again. */
export function resetDecisionCaptureConfig(): void {
  captureConfig = null;
  capWarned = false;
  datasetBytesCache = null;
}

export interface DecisionDatasetStats {
  enabled: boolean;
  /** Environment-relative dataset path — never an absolute home path. */
  path: string;
  sizeBytes: number;
  capBytes: number;
  /** True when not even one more record fits: writes are stopped. */
  paused: boolean;
}

/** Read-only sink state for the console — one stat, no scan. */
export function datasetStats(): DecisionDatasetStats {
  const config = getConfig();
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(config.datasetPath).size;
  } catch {
    sizeBytes = 0;
  }
  return {
    enabled: config.enabled,
    path: DATASET_PATH.replace(/^\.\//, ''),
    sizeBytes,
    capBytes: MAX_DATASET_BYTES,
    paused: sizeBytes >= MAX_DATASET_BYTES,
  };
}

/**
 * Move the dataset aside so sampling resumes WITHOUT destroying one sample.
 * Truncation is never offered: every row carries user conversation content and
 * the file is the operator's distillation corpus. The archived name is outside
 * the archive's import whitelist (ADR-0007), so it can never be imported by
 * accident; copy the file yourself to take the corpus to another machine.
 */
export function archiveDataset(): { ok: boolean; archivedAs?: string; error?: string } {
  const config = getConfig();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${config.datasetPath}.archived.${stamp}`;
  try {
    if (!fs.existsSync(config.datasetPath)) {
      datasetBytesCache = null;
      return { ok: true };
    }
    fs.renameSync(config.datasetPath, target);
    capWarned = false; // a fresh file can reach the cap again later
    datasetBytesCache = null; // the archived file no longer sizes the live one
    return { ok: true, archivedAs: path.basename(target) };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
