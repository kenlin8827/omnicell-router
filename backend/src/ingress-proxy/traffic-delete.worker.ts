import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { PLUGIN_DAY_FILE_RE, PROXY_BODY_REF_RE, PROXY_DAY_FILE_RE } from './traffic-files.js';

/**
 * History-delete WORKER — the persisted-scope rewrite runs off the event loop.
 *
 * Deleting a filter's rows means parsing and rewriting every retained day file
 * (hundreds of thousands of lines), which must never happen on the gateway's
 * main thread: the HTTP exchange that asked for it would stall every in-flight
 * proxy request behind it. The orchestrator (`traffic-delete.ts`) passes the
 * absolute directories through `workerData` because the worker is a separate
 * thread with its own module instances — the persist dir and the gateway
 * registry are main-thread state.
 *
 * Layout grammars live in `traffic-files.ts`; filter semantics mirror the
 * console's federated history read exactly (a predicate copy in another
 * spelling would delete a different row set than the table shows).
 */

export interface HistoryDeleteFilters {
  kind?: string;
  method?: string;
  status?: string;
  /** Already lowercased by the route — proxy rows compare verbatim, plugin
   *  rows via their lowercased `authority` (the history read's asymmetry). */
  host?: string;
}

export interface HistoryDeleteTarget {
  /** `<ocrHome>/ingress-proxy/access-log/`; null when persistence is off. */
  proxyDir: string | null;
  /** One feed dir per registered dissector gateway. */
  pluginDirs: { id: string; dir: string }[];
  filters: HistoryDeleteFilters;
}

export interface HistoryDeleteResult {
  proxy: number;
  plugins: Record<string, number>;
}

export type HistoryDeleteProgress = (filesDone: number, filesTotal: number, deleted: HistoryDeleteResult) => void;

interface ProxyRow {
  kind?: string;
  host?: string;
  method?: string;
  status?: number;
  reqBodyFile?: unknown;
  resBodyFile?: unknown;
}

interface FeedRow {
  id?: unknown;
  authority?: string;
  method?: string;
  status?: number;
}

const listFiles = (dir: string, re: RegExp): string[] => {
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).sort();
  } catch {
    return []; // missing dir = nothing to delete
  }
};

const statOrNull = (file: string): fs.Stats | null => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

const unlinkQuiet = (file: string): void => {
  try {
    fs.unlinkSync(file);
  } catch {
    // Best effort: a locked file leaves the row deleted and a stray blob.
  }
};

/**
 * Rewrite one JSONL file without the rows `shouldDrop` accepts; returns them.
 *
 * Writers on the MAIN thread (the proxy persistence queue) and in other
 * processes (plugin feeds) keep appending to the same path, so the rewrite
 * lands through `<file>.ocr-delete-tmp` + rename. The byte count read must
 * equal the size on disk immediately before the rename; a file that grew
 * while it was read is re-read (bounded) so an append that raced the read is
 * judged instead of replaced. Only an append that opens the old path inside
 * the stat→rename window can be lost — one syscall wide.
 *
 * A line that does not parse is a torn tail (crash mid-append) and is kept:
 * it is not ours to judge.
 */
function rewriteJsonl<T>(file: string, shouldDrop: (row: T) => boolean): T[] {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = statOrNull(file);
    if (!before) return [];
    let buf: Buffer;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return [];
    }
    const after = statOrNull(file);
    if (!after || after.size !== buf.length || after.mtimeMs !== before.mtimeMs) continue;
    const kept: string[] = [];
    const dropped: T[] = [];
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!line) continue;
      let row: T;
      try {
        row = JSON.parse(line) as T;
      } catch {
        kept.push(line);
        continue;
      }
      if (shouldDrop(row)) dropped.push(row);
      else kept.push(line);
    }
    if (dropped.length === 0) return dropped;
    const tmp = `${file}.ocr-delete-tmp`;
    try {
      if (kept.length > 0) fs.writeFileSync(tmp, kept.join('\n') + '\n');
      const final = statOrNull(file);
      if (!final || final.size !== buf.length || final.mtimeMs !== after.mtimeMs) {
        unlinkQuiet(tmp);
        continue;
      }
      if (kept.length > 0) fs.renameSync(tmp, file);
      else fs.unlinkSync(file);
      return dropped;
    } catch {
      unlinkQuiet(tmp);
      return []; // locked file (Windows) — the row survives; the operator retries
    }
  }
  return [];
}

const matchesProxyFilter = (row: ProxyRow, f: HistoryDeleteFilters): boolean => {
  if (f.kind && row.kind !== f.kind) return false;
  if (f.method && row.method !== f.method) return false;
  if (f.status && String(row.status ?? '') !== f.status) return false;
  if (f.host && row.host !== f.host) return false;
  return true;
};

const matchesFeedFilter = (row: FeedRow, f: HistoryDeleteFilters): boolean => {
  if (f.method && row.method !== f.method) return false;
  if (f.host && (row.authority ?? '').toLowerCase() !== f.host) return false;
  if (f.status && String(row.status ?? '') !== f.status) return false;
  return true;
};

/** Drop the sidecars of deleted plugin rows: `<bodies>/<day>/<id>-<side>.bin`. */
function removePluginBodyFiles(dir: string, ids: Set<string>): void {
  const bodiesRoot = path.join(dir, 'bodies');
  let days: string[];
  try {
    days = fs.readdirSync(bodiesRoot);
  } catch {
    return;
  }
  for (const day of days) {
    const dayDir = path.join(bodiesRoot, day);
    let names: string[];
    try {
      names = fs.readdirSync(dayDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/-(?:req|res)\.bin$/.test(name)) continue;
      if (ids.has(name.replace(/-(?:req|res)\.bin$/, ''))) unlinkQuiet(path.join(dayDir, name));
    }
  }
}

/**
 * The whole persisted rewrite, synchronously (the caller is already off the
 * event loop). Exported so tests drive the real rewrite in-process instead of
 * spawning a thread for every case.
 */
export function runTrafficDelete(target: HistoryDeleteTarget, onProgress?: HistoryDeleteProgress): HistoryDeleteResult {
  const { proxyDir, pluginDirs, filters } = target;
  const jobs: { pluginId: string | null; file: string }[] = [];
  if (proxyDir) {
    for (const f of listFiles(proxyDir, PROXY_DAY_FILE_RE)) jobs.push({ pluginId: null, file: path.join(proxyDir, f) });
  }
  // Plugin rows are ALWAYS `http` (the console's kindOf): a CONNECT/WS filter
  // cannot match them, while the default http filter must.
  if (!filters.kind || filters.kind === 'http') {
    for (const p of pluginDirs) {
      for (const f of listFiles(p.dir, PLUGIN_DAY_FILE_RE)) jobs.push({ pluginId: p.id, file: path.join(p.dir, f) });
    }
  }

  const deleted: HistoryDeleteResult = { proxy: 0, plugins: {} };
  const bodyRefs = new Set<string>();
  const pluginBodyIds = new Map<string, Set<string>>();
  let filesDone = 0;

  for (const job of jobs) {
    if (job.pluginId === null) {
      for (const row of rewriteJsonl<ProxyRow>(job.file, (r) => matchesProxyFilter(r, filters))) {
        deleted.proxy++;
        if (typeof row.reqBodyFile === 'string') bodyRefs.add(row.reqBodyFile);
        if (typeof row.resBodyFile === 'string') bodyRefs.add(row.resBodyFile);
      }
      for (const ref of bodyRefs) {
        const m = PROXY_BODY_REF_RE.exec(ref);
        if (!m) continue;
        unlinkQuiet(path.join(proxyDir!, 'bodies', m[1], `${m[2]}.bin`));
      }
      bodyRefs.clear();
    } else {
      for (const row of rewriteJsonl<FeedRow>(job.file, (r) => matchesFeedFilter(r, filters))) {
        deleted.plugins[job.pluginId] = (deleted.plugins[job.pluginId] ?? 0) + 1;
        if (typeof row.id === 'string' && row.id) {
          let ids = pluginBodyIds.get(job.pluginId);
          if (!ids) pluginBodyIds.set(job.pluginId, (ids = new Set()));
          ids.add(row.id);
        }
      }
    }
    filesDone++;
    onProgress?.(filesDone, jobs.length, { proxy: deleted.proxy, plugins: { ...deleted.plugins } });
  }

  for (const [pluginId, ids] of pluginBodyIds) {
    const plugin = pluginDirs.find((p) => p.id === pluginId);
    if (plugin) removePluginBodyFiles(plugin.dir, ids);
  }
  return deleted;
}

// Worker entry. Imported in-process (tests) this is inert; the main thread
// must never run the rewrite inline — that is the whole point of the thread.
if (!isMainThread && parentPort) {
  const port = parentPort;
  const target = workerData as HistoryDeleteTarget;
  let filesTotal = 0;
  try {
    const deleted = runTrafficDelete(target, (filesDone, total, snapshot) => {
      filesTotal = total;
      port.postMessage({ type: 'progress', filesDone, filesTotal, deleted: snapshot });
    });
    port.postMessage({ type: 'done', filesDone: filesTotal, filesTotal, deleted });
  } catch (err) {
    port.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    port.close();
  }
}
