import {
  loadMarket,
  readPluginSources,
  type MarketDeps,
  type PluginMarketRow,
  type PluginSourceRecord,
} from './market.js';
import { compareVersions } from '../utils/semver.js';
import { listInstalledPlugins } from './host.js';
import type { PluginView } from './types.js';

/**
 * Plugin VERSION MONITORING and UPGRADES (ADR-0037 §7).
 *
 * The market answers "what could I install"; this module answers "what did I
 * install, and has its repository moved?". The two questions share every read
 * (one registry, one cache, one transport), so this is a thin projection of
 * `loadMarket` rather than a second reader — two readers would mean two caches
 * and two opinions about whether a plugin is up to date.
 *
 * "Up to date" is a comparison of TWO VERSIONS, and the market's side is the
 * repository's current manifest version. For a `release` row that is the tag of
 * the published asset; for a `code` row it is whatever `plugin.json` says on the
 * ref being read (the default branch, or the entry's pin).
 */

export interface PluginUpdate {
  /** The installed plugin id. */
  id: string;
  name: string;
  installedVersion: string;
  /** The repository's current version. */
  availableVersion: string;
  repo: string;
  subdir?: string;
  method: PluginMarketRow['method'];
  /** `code` only: the ref an upgrade would rebuild from. */
  ref?: string;
  /** `code` only: whether a rebuild can run here (git + bun present). */
  buildReady?: boolean;
  /** A repository listed in the registry that describes this installed plugin. */
  row: PluginMarketRow;
}

export interface PluginUpdateSnapshot {
  updates: PluginUpdate[];
  /** Installed plugins whose version IS current (or newer than the market). */
  upToDate: Array<{ id: string; name: string; version: string; repo?: string }>;
  /** Installed plugins no registry entry describes — they cannot be monitored. */
  unmonitored: Array<{ id: string; name: string; version: string }>;
  /** Set when the market itself could not be read (empty registry, egress, …). */
  problem?: { code: string; message: string };
  /** True when at least one row came from the disk cache after a failed read. */
  stale: boolean;
  checkedAt: number;
}

/** The registry row that describes one installed plugin, if any. Repository
 *  provenance from the ledger first, then the plugin's own manifest id. */
export function rowForInstalled(
  me: Pick<PluginView, 'id' | 'version'>,
  rows: readonly PluginMarketRow[],
  sources: Record<string, PluginSourceRecord>
): PluginMarketRow | undefined {
  const record = sources[me.id];
  if (record) {
    const byRepo = rows.find((row) => row.repo === record.repo && (row.subdir ?? '') === (record.subdir ?? ''));
    if (byRepo) return byRepo;
  }
  return rows.find((row) => row.id === me.id);
}

/**
 * Compare every installed plugin against the registry.
 *
 * A registry row whose own read failed (`row.error`) or that belongs to no
 * installed plugin is skipped: "could not read" is not "up to date", and the
 * page must not claim either.
 */
export async function checkPluginUpdates(deps: MarketDeps & { refresh?: boolean } = {}): Promise<PluginUpdateSnapshot> {
  const snapshot = await loadMarket(deps);
  const installed = listInstalledPlugins();
  const sources = readPluginSources();
  const updates: PluginUpdate[] = [];
  const upToDate: PluginUpdateSnapshot['upToDate'] = [];
  const unmonitored: PluginUpdateSnapshot['unmonitored'] = [];
  const checkedAt = Date.now();

  const readProblem = snapshot.problem;
  // A broken OFFICIAL registry is not a broken update check: the scanned half
  // is still in `snapshot.rows` (ADR-0037 §9), so an install a source points at
  // keeps being compared. The problem travels with the answer for the page to
  // state; only an EMPTY union leaves every install unmonitored for that reason.
  if (readProblem && snapshot.rows.length === 0) {
    // Every installed plugin is unmonitored when nothing can be read — the page
    // shows the reason once, and the rows below say why they are not listed as
    // having an update.
    return {
      updates: [],
      upToDate: [],
      unmonitored: installed.map((view) => ({ id: view.id, name: view.name, version: view.version })),
      problem: { code: readProblem.code, message: readProblem.message },
      stale: false,
      checkedAt,
    };
  }

  for (const view of installed) {
    const row = rowForInstalled(view, snapshot.rows, sources);
    if (!row) {
      unmonitored.push({ id: view.id, name: view.name, version: view.version });
      continue;
    }
    if (row.error) {
      // The repository is in the registry but its manifest could not be read:
      // that is "unknown", never "up to date".
      unmonitored.push({ id: view.id, name: view.name, version: view.version });
      continue;
    }
    // What an UPGRADE would land, which for a pinned `code` entry is the tip,
    // not the pin the card describes.
    const available = row.upgradeVersion ?? row.version;
    const current = view.version;
    if (available && compareVersions(available, current) > 0) {
      updates.push({
        id: view.id,
        name: view.name || row.name || view.id,
        installedVersion: current,
        availableVersion: available,
        repo: row.repo,
        ...(row.subdir ? { subdir: row.subdir } : {}),
        method: row.method,
        // An unpinned `code` upgrade follows the branch; a pinned one keeps
        // rebuilding its pin, so the ref travels only when the CARD has one.
        ...(row.ref ? { ref: row.ref } : {}),
        ...(row.method === 'code' ? { buildReady: row.buildReady } : {}),
        row,
      });
    } else {
      upToDate.push({
        id: view.id,
        name: view.name || row.name || view.id,
        version: current,
        repo: row.repo,
      });
    }
  }

  return {
    updates,
    upToDate,
    unmonitored,
    stale: snapshot.stale,
    checkedAt,
    ...(readProblem ? { problem: { code: readProblem.code, message: readProblem.message } } : {}),
  };
}
