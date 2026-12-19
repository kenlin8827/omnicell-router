/**
 * In-memory ring of the proxy core's own stdout/stderr (ADR-0022).
 *
 * The core is spawned with piped stdio and every line lands here, so the
 * console's Logs section can answer "why did it refuse to start / die" — the
 * evidence the controller cannot provide once the process is gone. The ring
 * outlives a crashed core on purpose and is memory-only: nothing is written to
 * disk, and neither the controller secret nor a subscription URL can appear
 * (the core prints neither; the generated config holds them).
 */
import {
  EventRing,
  MIHOMO_DNS_LOG_RING_CAPACITY,
  MIHOMO_LOG_RING_CAPACITY,
  nextRingEventId,
} from '../utils/event-ring.js';

/** `gateway` marks lines this process writes itself (spawn/exit markers), not core output. */
export type MihomoLogStream = 'stdout' | 'stderr' | 'gateway';

export interface MihomoCoreLogLine {
  id: string;
  ts: number;
  stream: MihomoLogStream;
  text: string;
}

/** One captured line is a diagnostic sample, not a log archive. */
const LINE_MAX_CHARS = 2000;
/** A stream that never emits a newline must not grow the pending buffer forever. */
const PENDING_MAX_CHARS = 8192;

/** Colour codes are terminal decoration; a captured line must not carry them. */
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const ring = new EventRing<MihomoCoreLogLine>(undefined, MIHOMO_LOG_RING_CAPACITY);

export type MihomoDnsLogLevel = 'debug' | 'info' | 'warning' | 'error';

export interface MihomoDnsLogLine {
  id: string;
  ts: number;
  level: MihomoDnsLogLevel;
  text: string;
}

export interface MihomoDnsLogSlice {
  lines: MihomoDnsLogLine[];
  reset: boolean;
}

const dnsRing = new EventRing<MihomoDnsLogLine>(undefined, MIHOMO_DNS_LOG_RING_CAPACITY);

/** logrus text format: `time="..." level=debug msg="..."` (values quoted when needed). */
const LOGRUS_RE = /^time=(?:"([^"]*)"|(\S+))\s+level=(\w+)\s+msg=(?:"((?:[^"\\]|\\.)*)"|(.*))$/;

interface ParsedLogLine {
  level: MihomoDnsLogLevel;
  msg: string;
}

function unescapeLogrus(value: string): string {
  return value.replace(/\\(.)/g, (_m, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    return ch;
  });
}

function parseLogrusLine(text: string): ParsedLogLine | null {
  const m = LOGRUS_RE.exec(text);
  if (!m) return null;
  const rawLevel = m[3];
  const level: MihomoDnsLogLevel =
    rawLevel === 'trace' ? 'debug'
      : rawLevel === 'debug' ? 'debug'
        : rawLevel === 'info' ? 'info'
          : rawLevel === 'warning' || rawLevel === 'warn' ? 'warning'
            : rawLevel === 'error' || rawLevel === 'fatal' || rawLevel === 'panic' ? 'error'
              : 'info';
  const msg = m[4] != null ? unescapeLogrus(m[4]) : (m[5] ?? '');
  return { level, msg };
}

/** Mihomo's DNS resolver and DNS server log under these three prefixes. */
function isDnsMessage(msg: string): boolean {
  return msg.startsWith('[DNS]') || msg.startsWith('[DNS Server]') || msg.startsWith('DNS [');
}

function appendDnsLog(level: MihomoDnsLogLevel, raw: string): void {
  const text = raw.trim();
  if (!text) return;
  const ts = Date.now();
  dnsRing.append({
    id: nextRingEventId('d-', ts),
    ts,
    level,
    text: text.length > LINE_MAX_CHARS ? `${text.slice(0, LINE_MAX_CHARS)}…` : text,
  });
}

export function appendMihomoCoreLog(stream: MihomoLogStream, raw: string): void {
  const text = raw.replace(ANSI_RE, '').replace(/\r$/, '');
  if (!text.trim()) return;
  if (stream !== 'gateway') {
    const parsed = parseLogrusLine(text.trim());
    if (parsed) {
      if (parsed.level === 'debug') {
        // Debug is only raised for DNS capture: keep DNS lines out of the core
        // ring and drop the rest of the debug chatter entirely.
        if (isDnsMessage(parsed.msg)) appendDnsLog(parsed.level, parsed.msg);
        return;
      }
      if (isDnsMessage(parsed.msg)) appendDnsLog(parsed.level, parsed.msg);
    }
  }
  const ts = Date.now();
  ring.append({
    id: nextRingEventId('l-', ts),
    ts,
    stream,
    text: text.length > LINE_MAX_CHARS ? `${text.slice(0, LINE_MAX_CHARS)}…` : text,
  });
}

/** Oldest first; `limit` keeps the newest N. */
export function mihomoCoreLogs(limit?: number): MihomoCoreLogLine[] {
  const rows = ring.rows();
  if (limit == null || limit >= rows.length) return rows;
  return limit > 0 ? rows.slice(rows.length - limit) : [];
}

export interface MihomoLogSlice {
  /** Rows newer than the cursor, oldest first. */
  lines: MihomoCoreLogLine[];
  /**
   * True when the cursor is no longer in the ring (evicted or cleared): the
   * caller must REPLACE its copy with `lines` instead of appending. Also true
   * for a missing cursor, so the first poll always primes the view.
   */
  reset: boolean;
}

/**
 * Incremental tail for the console's 2 s poll. The dashboard polls while the
 * logs tab is open; returning the whole ring every tick re-sends up to 500
 * lines of text that never changed. `id` is the last row the client holds.
 */
export function mihomoCoreLogsSince(after?: string): MihomoLogSlice {
  const rows = ring.rows();
  if (!after) return { lines: rows, reset: true };
  const idx = rows.findIndex((r) => r.id === after);
  if (idx < 0) return { lines: rows, reset: true };
  return { lines: rows.slice(idx + 1), reset: false };
}

export function clearMihomoCoreLogs(): void {
  ring.clear();
}

/** DNS lookup lines parsed out of the core's debug output, oldest first. */
export function mihomoDnsLogs(limit?: number): MihomoDnsLogLine[] {
  const rows = dnsRing.rows();
  if (limit == null || limit >= rows.length) return rows;
  return limit > 0 ? rows.slice(rows.length - limit) : [];
}

export function mihomoDnsLogsSince(after?: string): MihomoDnsLogSlice {
  const rows = dnsRing.rows();
  if (!after) return { lines: rows, reset: true };
  const idx = rows.findIndex((r) => r.id === after);
  if (idx < 0) return { lines: rows, reset: true };
  return { lines: rows.slice(idx + 1), reset: false };
}

export function clearMihomoDnsLogs(): void {
  dnsRing.clear();
}

/** The slice of a spawned child this module consumes (structural, so tests and
 *  the sidecar's `MihomoChildLike` both fit without importing each other). */
export interface MihomoLogSource {
  stdout?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
  stderr?: { on(event: string, listener: (chunk: unknown) => void): void } | null;
}

/** Split both pipes into lines as they arrive. Partial lines are held until
 *  their newline shows up (mihomo writes one record per line). `sink` receives
 *  the same cleaned text the ring stores — the sidecar uses it to tell a bind
 *  failure apart from a slow start while the process is still its own. */
export function attachMihomoCoreLog(
  source: MihomoLogSource,
  sink?: (line: string) => void,
): void {
  const streams: Array<[MihomoLogStream, MihomoLogSource['stdout']]> = [
    ['stdout', source.stdout],
    ['stderr', source.stderr],
  ];
  const emit = (stream: MihomoLogStream, line: string): void => {
    appendMihomoCoreLog(stream, line);
    sink?.(line.replace(ANSI_RE, '').replace(/\r$/, ''));
  };
  for (const [stream, pipe] of streams) {
    if (!pipe) continue;
    let pending = '';
    pipe.on('data', (chunk) => {
      pending += typeof chunk === 'string' ? chunk : String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) emit(stream, line);
      if (pending.length > PENDING_MAX_CHARS) {
        emit(stream, pending);
        pending = '';
      }
    });
  }
}