import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clipTitle, type HandoffMessage, type HandoffPart, type HandoffTranscript } from './transcript.js';

/**
 * opencode session writer (ADR-0039).
 *
 * opencode has NO writable session file: its sessions live in a daemon-held
 * sqlite db (`<share>/opencode.db`, `session_v2` / `session_message` /
 * `session_part`), so writing files — or touching the db from outside — would
 * fight a live process and couple us to an internal schema. It DOES ship a
 * first-class transfer verb, `opencode session import <file.json>`, which takes
 * exactly the shape `opencode session export` produces. We therefore
 * synthesize that shape and hand it to the CLI.
 *
 * TWO CONSTRAINTS, both measured against a live install (2026-12-02):
 *  - `session_message.id` is a GLOBAL primary key. Re-importing an export that
 *    keeps its ids fails with `UNIQUE constraint failed: session_message.id`,
 *    so every message id (and the session id) is regenerated.
 *  - an import whose `info.id` already exists prints "Session already exists"
 *    and is a no-op, which is why a fresh session id is minted every time.
 *
 * Message content is a FLAT projection of the neutral transcript: user turns
 * carry `text`, assistant turns carry `content[]` with `text` / `reasoning` /
 * `tool` parts. opencode's tool part carries its own `state` (input + content),
 * which is how a historical tool result is represented without a re-execution.
 */

export interface WriteOpencodeOptions {
  /** Share dir that holds `opencode.db` (the caller resolves it, or passes the default). */
  shareDir: string;
  workingDir: string;
  transcript: HandoffTranscript;
  now?: number;
  /** Injectable runner so tests can assert the argv without a live daemon. */
  run?: (args: string[]) => { code: number; stdout: string; stderr: string };
}

export interface WriteOpencodeResult {
  sessionId: string;
  file: string;
  messages: number;
  skippedMedia: string[];
}

const randomChars = (n: number): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
};

/** Default opencode share dir, matching its own XDG-on-Windows layout. */
export function defaultOpencodeShareDir(): string {
  const home = os.homedir();
  const xdg = process.env.XDG_DATA_HOME;
  return xdg ? path.join(xdg, 'opencode') : path.join(home, '.local', 'share', 'opencode');
}

function renderAssistantParts(msg: HandoffMessage, modelRef: { id: string; providerID: string }, now: number): unknown[] {
  const parts: unknown[] = [];
  let index = 0;
  const nextId = (): string => `prt_${randomChars(18)}${(index++).toString(36)}`;
  for (const part of msg.content as HandoffPart[]) {
    if (part.type === 'text') {
      parts.push({ id: nextId(), type: 'text', text: part.text });
    } else if (part.type === 'thinking') {
      parts.push({ id: nextId(), type: 'reasoning', text: part.thinking });
    } else if (part.type === 'toolCall') {
      // opencode's tool part folds the call AND its (already historical) result
      // into `state`; `executed: false` marks it as replayed, not live. `time`
      // is REQUIRED by the import schema (absent → 400 `Missing key
      // at ["messages"][N]["content"][I]["time"]`, measured on v2.4.3).
      parts.push({
        id: part.id,
        type: 'tool',
        name: part.name,
        executed: false,
        state: { status: 'completed', input: part.arguments, content: [] },
        time: { created: now, ran: now, completed: now },
      });
    } else if (part.type === 'image') {
      // v2.4.3's assistant content union is `text | reasoning | tool` only —
      // there is NO assistant file part (schema rejection measured on import),
      // so an assistant image has no representation in this target. User-side
      // images travel in the user message's `files[]` instead (see buildExport).
    }
  }
  void modelRef;
  return parts;
}

/** Attach a toolResult's output to the matching tool part already emitted. */
function attachToolResults(parts: unknown[], results: Map<string, HandoffMessage>): void {
  for (const part of parts as Array<Record<string, any>>) {
    if (part.type !== 'tool' || !part.id) continue;
    const result = results.get(String(part.id));
    if (!result) continue;
    const text = result.content
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    part.state = {
      status: result.isError ? 'error' : 'completed',
      input: part.state?.input ?? {},
      content: text ? [{ type: 'text', text }] : [],
    };
  }
}

function buildExport(sessionId: string, opts: WriteOpencodeOptions, model: { id: string; providerID: string }) {
  const now = opts.now ?? Date.now();
  const iso = now;
  const title = clipTitle(opts.transcript.title) || 'Imported conversation';
  // The importer REQUIRES `projectID` and `location` (measured: omitting either
  // fails with a bare "Bad Request"; the value itself is not validated against
  // a directory hash — any stable id is accepted). We derive it deterministically
  // from the working directory so repeated migrations into one project converge
  // on one project row instead of spraying a new one per session.
  const projectID = crypto.createHash('sha1').update(path.resolve(opts.workingDir)).digest('hex');

  // opencode messages are a FLAT sequence: user text turns, then assistant turns
  // whose parts may include tool calls; a toolResult is folded into the tool
  // part of the assistant turn it answers.
  const messages: Array<Record<string, unknown>> = [];
  const pending: HandoffMessage[] = [];
  const results = new Map<string, HandoffMessage>();

  const flushAssistant = (): void => {
    if (!pending.length) return;
    // Split into one assistant message per contiguous run so opencode's
    // "one assistant message, many parts" model lines up with our turns.
    const parts: unknown[] = [];
    for (const msg of pending) parts.push(...renderAssistantParts(msg, model, now));
    attachToolResults(parts, results);
    if (parts.length) {
      messages.push({
        id: `msg_${randomChars(20)}`,
        time: { created: now, completed: now },
        type: 'assistant',
        agent: 'build',
        model: { id: model.id, providerID: model.providerID, variant: 'default' },
        content: parts,
        finish: parts.some((p) => (p as Record<string, unknown>).type === 'tool') ? 'tool-calls' : 'stop',
      });
    }
    pending.length = 0;
  };

  for (const msg of opts.transcript.messages) {
    if (msg.role === 'user') {
      flushAssistant();
      const text = msg.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n').trim();
      // A user attachment is `{data, mime, source:{type:'inline'}, name}` —
      // the shape a native `--file` attachment exports (measured). A
      // `{type,url}` file part is rejected with `Missing key at
      // ["files"][N]["data"]`.
      const files = msg.content
        .filter((p): p is { type: 'image'; data: string; mimeType: string } => p.type === 'image')
        .map((p, i) => ({
          data: p.data,
          mime: p.mimeType,
          source: { type: 'inline' },
          name: `image-${i + 1}.${(p.mimeType.split('/')[1] ?? 'bin').split('+')[0]}`,
        }));
      messages.push({
        id: `msg_${randomChars(20)}`,
        time: { created: now },
        type: 'user',
        text,
        ...(files.length ? { files } : { files: [] }),
        agents: [],
      });
    } else if (msg.role === 'toolResult') {
      if (msg.toolCallId) results.set(msg.toolCallId, msg);
    } else if (msg.role === 'assistant') {
      pending.push(msg);
    }
    // system: opencode has a `system` message type, but the gateway's system
    // prompt is per-request; omitting it avoids a stale prompt in the new session.
  }
  flushAssistant();

  return {
    info: {
      id: sessionId,
      // REQUIRED by the importer (see the note on `projectID` above).
      projectID,
      agent: 'build',
      model: { id: model.id, providerID: model.providerID, variant: 'default' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: 'succeeded',
      time: { created: iso, updated: iso },
      title,
      location: { directory: opts.workingDir },
    },
    messages,
  };
}

function defaultRun(args: string[]): { code: number; stdout: string; stderr: string } {
  // Node's spawnSync: the gateway runs on both Bun and Node, and the opencode
  // CLI is an external binary either way. A non-zero status or a spawn error
  // both surface as a failure the caller reports verbatim.
  const proc = spawnSync('opencode', args, { encoding: 'utf8', timeout: 120_000 });
  return {
    code: proc.status ?? (proc.error ? 1 : 0),
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? (proc.error ? String(proc.error.message) : ''),
  };
}

/**
 * Write the session by generating the export shape and importing it. Throws with
 * the CLI's own message when the import is refused, so the console can show the
 * real cause instead of a generic failure.
 */
export function writeOpencodeSession(opts: WriteOpencodeOptions): WriteOpencodeResult {
  const ref = opts.transcript.models[0] || 'omnicell-router/auto';
  const slash = ref.indexOf('/');
  const model = {
    providerID: slash > 0 ? ref.slice(0, slash) : 'omnicell-router',
    id: slash > 0 ? ref.slice(slash + 1) : ref,
  };
  const sessionId = `ses_${randomChars(20)}`;
  const payload = buildExport(sessionId, opts, model);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-oc-import-'));
  const file = path.join(tmpDir, `${sessionId}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');

  const run = opts.run ?? defaultRun;
  const dir = path.resolve(opts.workingDir);
  fs.mkdirSync(dir, { recursive: true });
  const result = run(['session', 'import', file, '--directory', dir]);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 0 || /Failed to import|already exists/i.test(output)) {
    throw new Error(`opencode import failed: ${output.trim().split('\n').slice(0, 3).join(' ')}`);
  }
  return {
    sessionId,
    file: path.join(opts.shareDir, 'opencode.db'),
    messages: payload.messages.length,
    skippedMedia: opts.transcript.unresolvedMedia,
  };
}
