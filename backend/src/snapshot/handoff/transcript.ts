import type { ContentPart, InputItem, OutputItem } from '../../ir/types.js';
import { mediaRefOf, type SnapshotTurn } from '../types.js';

/**
 * Target-neutral handoff message list (ADR-0039).
 *
 * The supported clients disagree on their on-disk shapes, but they agree
 * on the SEMANTICS: a linear transcript of user turns, assistant turns carrying
 * text/thinking/tool-calls, and tool results. This module builds that neutral
 * list once from the snapshot plane; each writer then renders it into its own
 * format. Building it once is what keeps the targets from drifting.
 *
 * The neutral parts deliberately mirror pi/omp's `content[]` vocabulary
 * (`text` / `thinking` / `toolCall` / `image`) because that is the richest of
 * the file-backed clients; opencode's flatter shape is a projection of it,
 * never the reverse.
 */

export type HandoffPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; thinkingSignature?: string }
  | { type: 'toolCall'; id: string; name: string; arguments: unknown }
  | { type: 'image'; data: string; mimeType: string };

export interface HandoffMessage {
  role: 'user' | 'assistant' | 'toolResult' | 'system';
  content: HandoffPart[];
  /** toolResult only: the call it answers. */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Original timestamp (ms) when known. */
  ts: number;
}

export interface HandoffTranscript {
  /** First user text — the client's session title seed. */
  title: string;
  messages: HandoffMessage[];
  /** Model refs actually served, in order (first = initial model). */
  models: string[];
  /** Offloaded media still referenced by an unresolved ref (writer must inline it). */
  unresolvedMedia: string[];
}

/** A media resolver supplied by the store (sha.ext -> raw base64). */
export type MediaResolver = (key: string) => { data: string; mimeType: string } | null;

const REF_PREFIX = 'ocr-snapshot-media:';

function inlineMedia(part: ContentPart, resolve: MediaResolver, missing: Set<string>): HandoffPart | null {
  const source = (part as { source?: { kind?: string; mediaType?: string; data?: string; url?: string } }).source;
  if (!source) return null;
  if (source.kind === 'base64' && typeof source.data === 'string') {
    const raw = source.data.startsWith(REF_PREFIX) ? source.data.slice(REF_PREFIX.length) : null;
    if (raw) {
      const hit = resolve(raw);
      if (!hit) {
        missing.add(raw);
        return null;
      }
      return { type: 'image', data: hit.data, mimeType: hit.mimeType };
    }
    return { type: 'image', data: source.data, mimeType: source.mediaType ?? 'application/octet-stream' };
  }
  // A remote URL cannot be inlined offline; drop it rather than write a dangling
  // link into another client's history.
  if (source.kind === 'url') return null;
  return null;
}

function partsOf(content: ContentPart[], resolve: MediaResolver, missing: Set<string>): HandoffPart[] {
  const out: HandoffPart[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) out.push({ type: 'text', text: part.text });
    } else if (part.type === 'refusal') {
      if (part.text) out.push({ type: 'text', text: `[refusal] ${part.text}` });
    } else if (part.type === 'file' && (part as { source?: { kind?: string } }).source?.kind === 'content') {
      const nested = (part.source as { parts: ContentPart[] }).parts;
      if (part.context) out.push({ type: 'text', text: part.context });
      if (Array.isArray(nested)) out.push(...partsOf(nested, resolve, missing));
    } else if (part.type === 'video' || part.type === 'audio' || part.type === 'file') {
      // The portable client formats have no faithful slot for these payloads.
      missing.add(mediaRefOf(part) ?? part.type);
    } else if (part.type === 'image') {
      const media = inlineMedia(part, resolve, missing);
      if (media) out.push(media);
    }
  }
  return out;
}

function parseArgs(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

/** Convert one canonical item into zero or more neutral messages. */
function messageFromItem(item: InputItem | OutputItem, resolve: MediaResolver, missing: Set<string>): HandoffMessage | null {
  switch (item.type) {
    case 'message': {
      const content = partsOf(item.content, resolve, missing);
      if (!content.length) return null;
      const role: HandoffMessage['role'] =
        item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : 'system';
      return { role, content, ts: 0 };
    }
    case 'tool_call':
      return {
        role: 'assistant',
        content: [{ type: 'toolCall', id: item.callId ?? item.id, name: item.name, arguments: parseArgs(item.arguments) }],
        ts: 0,
      };
    case 'tool_result': {
      const content = partsOf(item.content, resolve, missing);
      return {
        role: 'toolResult',
        content: content.length ? content : [{ type: 'text', text: '' }],
        toolCallId: item.callId,
        isError: item.isError === true,
        ts: 0,
      };
    }
    case 'reasoning': {
      const text = item.text ?? (item.summary ?? []).join('\n');
      if (!text) return null;
      // The handoff transcript is Anthropic-shaped (`thinking`), so only an
      // Anthropic-minted signature is legal in `thinkingSignature`; another
      // vendor's bytes would be refused by the client that reads this back.
      const signature = item.issuer === undefined || item.issuer === 'anthropic' ? item.signature : undefined;
      return {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: text, ...(signature ? { thinkingSignature: signature } : {}) }],
        ts: 0,
      };
    }
    default:
      // item_reference / extension: not portable to another client's history.
      return null;
  }
}

/** Tool names by call id, so a toolResult can name the tool it answers. */
function toolNamesById(input: InputItem[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of input) {
    if (item.type === 'tool_call') names.set(item.callId ?? item.id, item.name);
  }
  return names;
}

/**
 * Flatten the last COMPLETED record's accumulated history plus its own output
 * into a neutral transcript. That record already carries the FULL prior history
 * (the client resent it), so nothing is folded across records — this is the
 * same discipline as `resumeView`, applied to every target.
 *
 * ABORTED / FAILED records are excluded as the migration ANCHOR (ADR-0040):
 * their output is a fragment the model never finished, so handing it to another
 * client would present an unfinished answer as history. The anchor is the last
 * COMPLETED record; a session with none has nothing to migrate. (Aborted
 * records remain visible in the console — this only governs what LEAVES the
 * gateway.)
 */
export function buildHandoffTranscript(
  turns: readonly SnapshotTurn[],
  resolve: MediaResolver
): HandoffTranscript {
  const completed = turns.filter((t) => (t.outcome ?? 'completed') === 'completed');
  if (!completed.length) return { title: '', messages: [], models: [], unresolvedMedia: [] };
  const last = completed[completed.length - 1]!;
  const missing = new Set<string>();
  const toolNames = toolNamesById(last.request.input);
  const messages: HandoffMessage[] = [];

  // Input items, in canonical order. `reasoning` is skipped on the INPUT side:
  // clients do not resend prior thinking, and re-inserting it as a new message
  // would duplicate what the assistant turn already carries.
  for (const item of last.request.input) {
    if (item.type === 'reasoning') continue;
    const msg = messageFromItem(item, resolve, missing);
    if (msg) messages.push({ ...msg, ts: last.ts });
  }
  // This turn's output, appended as the assistant reply.
  const outputToolNames = new Map<string, string>();
  for (const item of last.response.output) {
    if (item.type === 'tool_call') outputToolNames.set(item.callId ?? item.id, item.name);
    const msg = messageFromItem(item, resolve, missing);
    if (!msg) continue;
    if (msg.role === 'toolResult' && msg.toolCallId) {
      msg.toolName = outputToolNames.get(msg.toolCallId) ?? toolNames.get(msg.toolCallId);
    }
    messages.push({ ...msg, ts: last.ts });
  }

  // Title = first user text across the whole session (fall back to the last turn).
  let title = '';
  for (const turn of turns) {
    for (const item of turn.request.input) {
      if (item.type === 'message' && item.role === 'user') {
        const text = item.content.map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
        if (text) {
          title = text;
          break;
        }
      }
    }
    if (title) break;
  }

  const models = [...new Set(completed.map((t) => t.servedModel).filter(Boolean))];
  return { title, messages, models, unresolvedMedia: [...missing] };
}

/** Short title for a client's session header. */
export function clipTitle(text: string, max = 80): string {
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}
