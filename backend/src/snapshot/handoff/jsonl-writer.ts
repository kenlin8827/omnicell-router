import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../../utils/atomic-write.js';
import { clipTitle, type HandoffMessage, type HandoffPart, type HandoffTranscript } from './transcript.js';

/**
 * pi / omp session writers (ADR-0039).
 *
 * Both read `~/.<client>/agent/sessions/<slug>/<ISO>_<uuid>.jsonl`: one JSON
 * object per line, linked by `id` / `parentId` into a TREE. They differ in only
 * two places, both verified against real session files on disk:
 *   - omp writes a `title` header line BEFORE `session`; pi does not;
 *   - pi's `model_change` names `{provider, modelId}` while omp names a single
 *     `{model: "provider/model"}` string.
 * Everything else (message roles, `content[]` part kinds, toolCall arguments as
 * a JSON OBJECT, toolResult carrying `toolCallId` + `toolName`, image parts as
 * `{type, data, mimeType}` with raw base64) is identical, so one writer body
 * serves both with a small per-client `profile`.
 *
 * WHY WRITE THE FILE DIRECTLY instead of scripting the interactive CLI: the
 * clients expose no "import a transcript" verb (pi/omp only have `--from-claude`
 * / `--from-codex`), and driving a TUI to replay a conversation would consume
 * real model tokens and could not reproduce historical tool results. The file
 * IS the session; writing it is the same thing the client does.
 */

export type JsonlTarget = 'pi' | 'omp';

interface Profile {
  /** omp emits a `title` node before `session`. */
  writesTitleNode: boolean;
  /** `model_change` payload shape differs between the two. */
  modelChange: (ref: string) => Record<string, unknown>;
}

const PROFILES: Record<JsonlTarget, Profile> = {
  pi: {
    writesTitleNode: false,
    modelChange: (ref) => {
      const slash = ref.indexOf('/');
      return slash > 0
        ? { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) }
        : { provider: ref, modelId: ref };
    },
  },
  omp: {
    writesTitleNode: true,
    modelChange: (ref) => ({ model: ref }),
  },
};

/**
 * Session directory slug for a working directory — the clients' OWN encoder.
 *
 * Measured against real pi/omp session trees on Windows: `:` and each separator
 * each become ONE `-`, wrapped in `--`
 * (`D:\OpenHub\omnicell-router` → `--D--OpenHub-omnicell-router--`,
 *  `C:\WINDOWS\system32` → `--C--WINDOWS--system32--`).
 * Getting this wrong files the session where the client never looks.
 */
export function sessionDirSlug(workingDir: string): string {
  return '--' + path.resolve(workingDir).replace(/[:\\/]/g, '-') + '--';
}

/** `<ISO with '-' instead of ':'>_<uuid>` — the file name half of a session. */
export function jsonlSessionFileName(ts: number, uuid: string): string {
  return `${new Date(ts).toISOString().replace(/:/g, '-')}_${uuid}.jsonl`;
}

const randomHex = (chars: number): string => crypto.randomBytes(Math.ceil(chars / 2)).toString('hex').slice(0, chars);

function renderPart(part: HandoffPart): Record<string, unknown> | null {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'thinking':
      return {
        type: 'thinking',
        thinking: part.thinking,
        ...(part.thinkingSignature ? { thinkingSignature: part.thinkingSignature } : {}),
      };
    case 'toolCall':
      return {
        type: 'toolCall',
        id: part.id,
        name: part.name,
        // pi/omp store arguments as a JSON OBJECT, not a string.
        arguments: part.arguments,
      };
    case 'image':
      return { type: 'image', data: part.data, mimeType: part.mimeType };
    default:
      return null;
  }
}

interface RenderedNode {
  role: string;
  content: Array<Record<string, unknown>>;
  extra?: Record<string, unknown>;
}

function renderMessage(msg: HandoffMessage, model: string): RenderedNode | null {
  const content = msg.content.map(renderPart).filter((p): p is Record<string, unknown> => p !== null);
  if (!content.length) return null;
  if (msg.role === 'toolResult') {
    return {
      role: 'toolResult',
      content,
      extra: {
        ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
        ...(msg.toolName ? { toolName: msg.toolName } : {}),
        isError: msg.isError === true,
      },
    };
  }
  if (msg.role === 'assistant') {
    const slash = model.indexOf('/');
    const provider = slash > 0 ? model.slice(0, slash) : 'omnicell-router';
    const modelId = slash > 0 ? model.slice(slash + 1) : model;
    return {
      role: 'assistant',
      content,
      extra: {
        api: 'openai-completions',
        provider,
        model: modelId,
        // `cost` is REQUIRED even though every migrated token count is 0: pi's
        // footer stats sum `usage.cost.total` unconditionally and crash on a
        // usage object without it (`Cannot read properties of undefined
        // (reading 'total')`). This mirrors the clients' own empty-usage shape.
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: content.some((p) => p.type === 'toolCall') ? 'toolUse' : 'stop',
      },
    };
  }
  if (msg.role === 'system') {
    return { role: 'system', content, extra: {} };
  }
  return { role: 'user', content, extra: {} };
}

export interface RenderJsonlOptions {
  target: JsonlTarget;
  /** Working directory the session is filed under (embedded as `cwd`). */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export interface RenderedJsonl {
  /** The clients' own name convention: `<ISO with '-' instead of ':'>_<uuid>.jsonl`. */
  fileName: string;
  sessionId: string;
  /** The complete file body (newline-terminated). */
  body: string;
  nodes: number;
  messages: number;
  skippedMedia: string[];
}

/**
 * Render one session JSONL body WITHOUT touching any client directory — the
 * export route hands these bytes straight to the browser, and the writer below
 * files them under the client's session tree. One generator serves both so a
 * downloaded file and a migrated one can never drift apart.
 */
export function renderJsonlSession(opts: RenderJsonlOptions): RenderedJsonl {
  const profile = PROFILES[opts.target];
  const now = opts.now ?? Date.now();
  const uuid = crypto.randomUUID();
  const fileName = jsonlSessionFileName(now, uuid);
  const iso = new Date(now).toISOString();
  const ref = opts.transcript.models[0] || 'omnicell-router/auto';
  const title = clipTitle(opts.transcript.title) || 'Imported conversation';

  const lines: Record<string, unknown>[] = [];
  let seq = 0;
  const nextId = (): string => `n${(++seq).toString(36).padStart(6, '0')}${randomHex(2)}`;
  let parent: string | null = null;
  const push = (node: Record<string, unknown>): string => {
    const id = nextId();
    lines.push({ ...node, id, parentId: parent, timestamp: iso });
    parent = id;
    return id;
  };

  if (profile.writesTitleNode) {
    lines.push({ type: 'title', v: 1, title, updatedAt: iso, pad: ' '.repeat(110) });
  }
  lines.push({ type: 'session', version: 3, id: uuid, timestamp: iso, cwd: opts.workingDir });
  // model_change carries NO parentId in real files (it roots the chain).
  lines.push({ type: 'model_change', id: nextId(), parentId: null, timestamp: iso, ...profile.modelChange(ref) });
  parent = lines[lines.length - 1]!.id as string;

  let messageCount = 0;
  for (const msg of opts.transcript.messages) {
    const rendered = renderMessage(msg, ref);
    if (!rendered) continue;
    push({
      type: 'message',
      message: {
        role: rendered.role,
        content: rendered.content,
        ...(rendered.extra ?? {}),
        ...(msg.ts ? { timestamp: msg.ts } : {}),
      },
    });
    messageCount++;
  }

  const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  return { fileName, sessionId: uuid, body, nodes: lines.length, messages: messageCount, skippedMedia: opts.transcript.unresolvedMedia };
}

export interface WriteJsonlOptions {
  target: JsonlTarget;
  /** Client home dir (e.g. `~/.pi/agent` — the caller passes the AGENT dir). */
  agentDir: string;
  /** Working directory the session is filed under. */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export interface WriteJsonlResult {
  file: string;
  sessionId: string;
  nodes: number;
  messages: number;
  skippedMedia: string[];
}

/** Write one session JSONL under `<agentDir>/sessions/<slug>/`. */
export function writeJsonlSession(opts: WriteJsonlOptions): WriteJsonlResult {
  const rendered = renderJsonlSession(opts);
  const dir = path.join(opts.agentDir, 'sessions', sessionDirSlug(opts.workingDir));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, rendered.fileName);
  const tmp = `${file}.${process.pid}.${randomHex(8)}.tmp`;
  fs.writeFileSync(tmp, rendered.body, 'utf8');
  renameWithRetry(tmp, file);

  return {
    file,
    sessionId: rendered.sessionId,
    nodes: rendered.nodes,
    messages: rendered.messages,
    skippedMedia: rendered.skippedMedia,
  };
}
