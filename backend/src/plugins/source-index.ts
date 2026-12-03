import fs from 'node:fs';
import path from 'node:path';

import { getOcrHomeDir } from '../cli/paths.js';
import { safeWriteJson } from '../cli/clients/base.js';
import type { NormalizedRegistryEntry } from './market.js';

/**
 * The index built from the operator's SOURCES (ADR-0037 §9/§10).
 *
 * The market has exactly ONE kind of entry and two ways one gets there:
 *
 *  - **official** — a repository in the committed `plugins/registry.json`;
 *  - **source**   — a repository discovered by scanning a configured source
 *                   (`owner`, `owner/repo`, `owner/pattern*`).
 *
 * There is no "private plugin" concept: a source may point at public or private
 * repositories, and which one it is, is the operator's business rather than a
 * category the product invents. The index is simply the RESULT of a scan.
 *
 * Discovery is N+1 by construction (`GET /users/<owner>/repos` returns
 * repository metadata, never file contents), so the result is written to
 * `<ocrHome>/plugins/source-index.json` and re-used until the operator asks for
 * a sync.
 */

const SOURCE_INDEX_FILE = 'source-index.json';
/** The retired spelling (§9 shipped as `private-index.json`). Read once for
 *  migration, then left alone — a read must not delete an operator artifact. */
const LEGACY_PRIVATE_INDEX_FILE = 'private-index.json';

export interface SourceIndexEntry {
  repo: string;
  /** The id the repository's manifest declares — proof it IS a plugin. */
  id: string;
  name?: string;
  version?: string;
  description?: string | Record<string, string>;
  /** Still readable with the token that built the index. */
  ok: boolean;
  /** The SOURCE that found it (its label, else its target). The console shows
   *  this instead of a generic category — "which of my sources" is the useful
   *  question. Absent on an index written before this field existed. */
  via?: string;
}

/**
 * What ONE source did on the last scan. Persisted WITH the index (not just
 * returned by the refresh verb) because reachability is a property of a SOURCE
 * ROW: the console shows it on the row the operator can then fix, and it must
 * still be there after a reload, not only in the second that followed a sync.
 *
 * This is why no separate "test this repository" probe is needed for sources —
 * the scan already asks GitHub once per source and knows WHY a source failed
 * (`401` expired, `404` not visible to this token).
 */
export interface SourceScanOutcome {
  target: string;
  label?: string;
  /** Whether the row carried its own token (else anonymous). */
  authenticated: boolean;
  /** Repositories listed (or the one literal target) — the scan's denominator. */
  scanned: number;
  /** Repositories whose manifest validated: the scan's numerator. */
  found: number;
  /** Visible, readable, but no usable `plugin.json`. */
  notPlugins: number;
  /**
   * Visible in the listing but NOT readable: GitHub answered 403 to the manifest
   * read. That is a PERMISSION answer, not "not a plugin" — a fine-grained token
   * can list a repository's name while `Contents` stays at No access — so it is
   * counted separately and named, or the operator is told a repository that may
   * well be a plugin "has no plugin.json".
   */
  forbidden?: number;
  /** A source-level failure (listing refused, token rejected). */
  error?: string;
  /** The repositories that answered 403 — named so the operator can grant
   *  `Contents: Read-only` on exactly those, instead of hunting a count. */
  forbiddenRepos?: string[];
}

export interface SourceIndex {
  /** Which token tier contributed most (`file` / `env` / `none`). */
  source: 'file' | 'env' | 'none';
  label?: string;
  /** How many sources the union was built from. */
  sourceCount?: number;
  /** When the scan ran. */
  builtAt: string;
  /** Every repository the sources could see, whether or not it is a plugin —
   *  so a sync can report "checked 34, found 5 plugins" honestly. */
  scanned: number;
  entries: SourceIndexEntry[];
  /** Repositories that could not be read at all (rate limit, network). */
  skipped: number;
  /**
   * Visible repositories that ARE readable but carry no valid `plugin.json`.
   * Reported so "I added a whole owner, why is the list short?" has an answer.
   */
  notPlugins?: number;
  /** Visible but NOT readable (`403` on the manifest read) — a permission answer,
   *  never "not a plugin". */
  forbidden?: number;
  /** Per-source outcome of the scan that wrote this index (ADR-0037 §10).
   *  Absent on an index written before per-source reporting existed. */
  sources?: SourceScanOutcome[];
}

export function sourceIndexPath(): string {
  return path.join(getOcrHomeDir(), 'plugins', SOURCE_INDEX_FILE);
}

function legacyPrivateIndexPath(): string {
  return path.join(getOcrHomeDir(), 'plugins', LEGACY_PRIVATE_INDEX_FILE);
}

/** The index, or undefined when none was ever built. A corrupt file degrades to
 *  "no scanned plugins" rather than throwing — the market is a read surface. */
export function readSourceIndex(): SourceIndex | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(sourceIndexPath(), 'utf8')) as SourceIndex;
    if (!raw || !Array.isArray(raw.entries)) return undefined;
    return raw;
  } catch {
    return readLegacyPrivateIndex();
  }
}

/** The retired `private-index.json`, accepted once so an install that already
 *  synced does not have to sync again after the rename. */
function readLegacyPrivateIndex(): SourceIndex | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(legacyPrivateIndexPath(), 'utf8')) as SourceIndex;
    if (!raw || !Array.isArray(raw.entries)) return undefined;
    return { ...raw, source: raw.source ?? 'file' };
  } catch {
    return undefined;
  }
}

/** Replace the index wholesale — a scan is the only writer that BUILDS it;
 *  the removal prune (`pruneSourceIndexForRemovedSource`) only drops entries in
 *  place and never re-stamps `builtAt`. */
export function writeSourceIndex(index: Omit<SourceIndex, 'builtAt'>): SourceIndex {
  const withStamp: SourceIndex = { ...index, builtAt: new Date().toISOString() };
  try {
    safeWriteJson(sourceIndexPath(), withStamp);
    // The retired file goes once its successor exists: two live copies of one
    // index would drift, and the reader already prefers the new name.
    fs.rmSync(legacyPrivateIndexPath(), { force: true });
  } catch {
    // A write failure must not fail discovery: the rows are still returned.
  }
  return withStamp;
}

/**
 * Drop the entries a predicate rejects, keeping everything else (ADR-0037 §9).
 *
 * The removal prune is the one caller today: a deleted source takes the cards
 * no remaining scope can reach with it. `builtAt` is NOT re-stamped — no scan
 * ran — and an index that loses every entry is removed entirely, so the state
 * reads `not-built` instead of `ready` with a zero count. The retired
 * `private-index.json` goes once its successor is rewritten, same rule as
 * `writeSourceIndex`.
 */
export function filterSourceIndex(keep: (entry: SourceIndexEntry) => boolean): void {
  const index = readSourceIndex();
  if (!index?.entries?.length) return;
  const kept = index.entries.filter(keep);
  if (kept.length === index.entries.length) return;
  if (kept.length === 0) {
    clearSourceIndex();
    return;
  }
  try {
    safeWriteJson(sourceIndexPath(), { ...index, entries: kept });
    fs.rmSync(legacyPrivateIndexPath(), { force: true });
  } catch {
    // best effort, same rule as every other index write.
  }
}

/** Drop the index — an operator clearing their sources expects the list gone,
 *  not merely unreadable. */
export function clearSourceIndex(): void {
  try {
    fs.rmSync(sourceIndexPath(), { force: true });
    fs.rmSync(legacyPrivateIndexPath(), { force: true });
  } catch {
    // best effort, same rule as every other plugin artifact.
  }
}

/**
 * Forget ONE row's scan verdict, keeping the index's ENTRIES.
 *
 * A verdict describes the field values the scan ran with (`token`, and the scope
 * it named). After an EDIT replaces a token or its SCOPE, or a REMOVE
 * deletes the row, the stored verdict is a claim about state that no longer
 * exists — painted on the row it would read as "this new token works",
 * which is exactly the reassurance an operator must not get for free. `builtAt`
 * is deliberately NOT re-stamped: no scan ran, and a fresh timestamp would be a
 * second lie.
 *
 * The ENTRIES stay HERE: they are the repositories a scan actually saw, and a
 * scope EDIT only stops future scans (ADR-0037 §9). Dropping them from this
 * function would also delete cards another overlapping source still justifies.
 * A REMOVE is different and is handled by `pruneSourceIndexForRemovedSource`
 * in `market.ts`, which keeps every entry a remaining scope can still reach.
 */
export function forgetSourceOutcome(target: string): void {
  const index = readSourceIndex();
  if (!index?.sources?.length) return;
  const next = index.sources.filter((row) => row.target.toLowerCase() !== target.toLowerCase());
  if (next.length === index.sources.length) return;
  try {
    safeWriteJson(sourceIndexPath(), { ...index, sources: next });
  } catch {
    // Same rule as `writeSourceIndex`: a failed write must not fail the caller.
  }
}

/**
 * Re-label the entries one source claimed, after its display name changed.
 *
 * `via` is stamped at scan time as `label ?? target`, and the console prints it
 * on the card — so a LABEL edit that left it alone would keep a name the
 * operator just changed. This rewrites only the label, never the entries
 * themselves: the repositories a scan found do not change because a row was
 * renamed.
 *
 * A caller must skip this when the old name is AMBIGUOUS (two sources sharing a
 * label): `via` cannot say which of them claimed an entry, and attributing it to
 * the wrong row is worse than a stale badge — the next Sync re-derives it.
 */
export function relabelSourceEntries(from: string, to: string): void {
  if (from === to) return;
  const index = readSourceIndex();
  if (!index?.entries?.length) return;
  let changed = false;
  const entries = index.entries.map((entry) => {
    if (entry.via !== from) return entry;
    changed = true;
    return { ...entry, via: to };
  });
  if (!changed) return;
  try {
    safeWriteJson(sourceIndexPath(), { ...index, entries });
  } catch {
    // best effort, same rule as every other index write.
  }
}

/** Index entries as registry entries, tagged `source`. Kept HERE so the merge
 *  order lives in one place. */
export function sourceEntriesOf(index: SourceIndex | undefined): NormalizedRegistryEntry[] {
  if (!index) return [];
  return index.entries
    .filter((entry) => entry.ok)
    .map((entry) => ({
      repo: entry.repo,
      // `auto`, not `code`: a scan knows the repository has a manifest, never
      // whether it also publishes a release zip. Hard-coding `code` here forced
      // git + bun onto every scanned plugin and made one repository install
      // differently depending on whether a registry or a source named it.
      // `resolvePackage` decides — a released asset first, `code` as fallback.
      method: 'auto' as const,
      origin: 'source' as const,
      ...(entry.via ? { originLabel: entry.via } : {}),
    }));
}

/** A locale-neutral summary the console maps to its own sentence. */
export type SourceIndexState =
  | {
      state: 'ready';
      builtAt: string;
      count: number;
      scanned: number;
      skipped: number;
      /** Visible but NOT a plugin (readable, no usable plugin.json). */
      notPlugins?: number;
      /** Visible but NOT READABLE (`403`) — a permission answer, never "not a
       *  plugin". Kept apart so the console can name the fix. */
      forbidden?: number;
      label?: string;
      source: 'file' | 'env' | 'none';
      /** How many sources the union was built from. */
      sourceCount?: number;
      /** Per-source outcome, so an unusable row is legible without a new probe. */
      sources?: SourceScanOutcome[];
    }
  | { state: 'not-built' };

export function sourceIndexState(): SourceIndexState {
  const index = readSourceIndex();
  if (!index) return { state: 'not-built' };
  return {
    state: 'ready',
    builtAt: index.builtAt,
    count: index.entries.filter((entry) => entry.ok).length,
    scanned: index.scanned,
    skipped: index.skipped,
    ...(index.notPlugins !== undefined ? { notPlugins: index.notPlugins } : {}),
    ...(index.forbidden !== undefined ? { forbidden: index.forbidden } : {}),
    ...(index.label ? { label: index.label } : {}),
    ...(index.sourceCount ? { sourceCount: index.sourceCount } : {}),
    ...(index.sources && index.sources.length > 0 ? { sources: index.sources } : {}),
    source: index.source,
  };
}
