/**
 * Plugin activity log — job-level observations a package wants the operator
 * to find later (daily check-in, catalog refresh, login finish), NOT request
 * traffic and NOT a second gateway.log.
 *
 * Layout: `<ocrHome>/plugins/activity/<pluginId>/YYYY-MM-DD.jsonl`
 * (local calendar day). Core owns the directory the way it owns
 * `plugins/traffic/<id>/`; uninstall sweeps it. Retention is a hard day
 * count: every write prunes older day files (fail-open).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_PLUGIN_ACTIVITY_MESSAGE_MAX_CHARS,
  DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS,
} from '../config/defaults.js';
import { getOcrHomeDir } from '../cli/paths.js';

export type PluginActivityLevel = 'info' | 'warn' | 'error';

export interface PluginActivityInput {
  /** Stable machine kind, e.g. `checkin.sweep` — never free prose. */
  kind: string;
  message: string;
  level?: PluginActivityLevel;
  /** Small structured facts only — never tokens or bodies. */
  detail?: Record<string, unknown>;
}

export interface PluginActivityEvent extends PluginActivityInput {
  ts: string;
  level: PluginActivityLevel;
}

const DAY_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

export function pluginActivityDir(pluginId: string, home = getOcrHomeDir()): string {
  return join(home, 'plugins', 'activity', pluginId);
}

function localDayStamp(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function clampMessage(message: string): string {
  const t = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= DEFAULT_PLUGIN_ACTIVITY_MESSAGE_MAX_CHARS) return t;
  return `${t.slice(0, DEFAULT_PLUGIN_ACTIVITY_MESSAGE_MAX_CHARS - 1)}…`;
}

function sanitizeDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!detail || typeof detail !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 119)}…` : v;
      continue;
    }
    // Nested objects stay out — keep the row skim-able and secret-hostile.
  }
  return Object.keys(out).length ? out : undefined;
}

/** Drop day files older than the retention window. Returns how many files went. */
export function prunePluginActivity(
  pluginId: string,
  opts: { retentionDays?: number; now?: Date; home?: string } = {}
): number {
  const retention = Math.max(1, opts.retentionDays ?? DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS);
  const now = opts.now ?? new Date();
  const dir = pluginActivityDir(pluginId, opts.home);
  if (!existsSync(dir)) return 0;
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (retention - 1));
  const cutoffStamp = localDayStamp(cutoff);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const m = DAY_FILE_RE.exec(name);
    if (!m) {
      // Foreign junk under a core-owned tree — delete so a stray file cannot
      // grow forever beside the day JSONL.
      try {
        rmSync(join(dir, name), { recursive: true, force: true });
        removed++;
      } catch {
        /* fail-open */
      }
      continue;
    }
    const stamp = `${m[1]}-${m[2]}-${m[3]}`;
    if (stamp < cutoffStamp) {
      try {
        rmSync(join(dir, name), { force: true });
        removed++;
      } catch {
        /* fail-open */
      }
    }
  }
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* fail-open */
  }
  return removed;
}

/** Append one activity row. Never throws — observation must not break the job. */
export function appendPluginActivity(pluginId: string, input: PluginActivityInput, home = getOcrHomeDir()): void {
  try {
    if (!pluginId || typeof input?.kind !== 'string' || !input.kind.trim()) return;
    const event: PluginActivityEvent = {
      ts: new Date().toISOString(),
      kind: input.kind.trim().slice(0, 80),
      level: input.level === 'warn' || input.level === 'error' ? input.level : 'info',
      message: clampMessage(input.message),
      detail: sanitizeDetail(input.detail),
    };
    const dir = pluginActivityDir(pluginId, home);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${localDayStamp()}.jsonl`);
    appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
    prunePluginActivity(pluginId, { home });
  } catch {
    /* fail-open */
  }
}

/** Newest `limit` events across recent day files (newest first). */
export function readPluginActivity(
  pluginId: string,
  opts: { limit?: number; home?: string } = {}
): PluginActivityEvent[] {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const dir = pluginActivityDir(pluginId, opts.home);
  if (!existsSync(dir)) return [];
  const days = readdirSync(dir)
    .filter((n) => DAY_FILE_RE.test(n))
    .sort()
    .reverse();
  const out: PluginActivityEvent[] = [];
  for (const name of days) {
    if (out.length >= limit) break;
    let text = '';
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        const row = JSON.parse(lines[i]!) as PluginActivityEvent;
        if (row && typeof row.ts === 'string' && typeof row.kind === 'string' && typeof row.message === 'string') {
          out.push(row);
        }
      } catch {
        /* skip bad line */
      }
    }
  }
  return out;
}

/** Absolute path used by uninstall — same tree as traffic feeds. */
export function pluginActivityStatePath(pluginId: string): string {
  return join('plugins', 'activity', pluginId);
}

/** Test helper: size of today's file, or 0. */
export function pluginActivityTodayBytes(pluginId: string, home = getOcrHomeDir()): number {
  const file = join(pluginActivityDir(pluginId, home), `${localDayStamp()}.jsonl`);
  try {
    return existsSync(file) ? statSync(file).size : 0;
  } catch {
    return 0;
  }
}
