import crypto from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from '../../utils/atomic-write.js';
import { clipTitle, type HandoffMessage, type HandoffTranscript } from './transcript.js';

/**
 * Qwen Code session writer (ADR-0039).
 *
 * Qwen Code 1.0 stores each conversation as a JSONL file under
 * `<configDir>/projects/<slug>/<sessionId>.jsonl` (the older `chats/` layout
 * is not written). The session id IS the file's base name;
 * `qwen --resume <sessionId>` rebuilds the conversation from that file, and
 * `qwen --list-sessions` reads its `ai-title` line. Measured against Qwen Code
 * 1.0.0-preview.1 (2026-12-30, Windows):
 *   - the projects slug is `path.resolve(cwd)` with every non-alphanumeric
 *     character replaced by one `-`; when that exceeds 200 chars it keeps the
 *     first 200 plus `-` and `Math.abs(djb2(resolved)).toString(36)`;
 *   - metadata records (`workspace-directories`, `runtime-config`,
 *     `worktree-state`) precede the message chain, and an `active-leaf` record
 *     follows every message record, naming its `leafUuid`;
 *   - human turns are `type: user` records (`uuid: "user:<id>"`, `origin`,
 *     `humanInput`, `promptId`, `businessModelKey`) whose `message.content` is
 *     a plain string for text-only turns and Anthropic blocks for images;
 *   - assistant turns are `type: assistant` records carrying an Anthropic-
 *     shaped Message (`text` / `thinking` / `tool_use` blocks);
 *   - tool results are `type: user` records with a `tool_result` block and
 *     `sourceToolAssistantUUID` pointing at the assistant record that issued
 *     the matching `tool_use`;
 *   - `last-prompt` and `ai-title` records at the end seed the session list.
 * Resuming a file written this way replayed every user text, user image,
 * tool_use and tool_result into the outgoing request (verified against the
 * real CLI pointed at a local capture endpoint); a thinking block is folded
 * into the assistant text for a plain OpenAI-compatible provider. System
 * prompts have no per-message slot in the file (the client supplies its own)
 * and are dropped, as claude does.
 */

/** Qwen Code CLI version whose session layout this writer targets. */
export const QWEN_CLI_VERSION = '1.0.0-preview.1';

type ContentBlock = Record<string, unknown>;
type SessionLine = Record<string, unknown>;

const randomHex = (chars: number): string => crypto.randomBytes(Math.ceil(chars / 2)).toString('hex').slice(0, chars);

/**
 * The `projects/` directory slug Qwen Code derives from the working directory.
 * Mirrors Qwen Code's `Ro(cwd)`: non-alphanumerics become `-`, and a slug over
 * 200 chars is truncated with a djb2 suffix.
 */
export function qwenProjectSlug(workingDir: string): string {
  const resolved = path.resolve(workingDir);
  const slug = resolved.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 5381;
  for (let i = 0; i < resolved.length; i++) {
    hash = ((hash * 33) ^ resolved.charCodeAt(i)) | 0;
  }
  return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function imageBlock(part: { mimeType: string; data: string }): ContentBlock {
  return { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.data } };
}

function userBlocks(msg: HandoffMessage): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of msg.content) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      blocks.push(imageBlock(part));
    }
  }
  return blocks;
}

function assistantBlocks(msg: HandoffMessage): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of msg.content) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text, citations: null });
    } else if (part.type === 'thinking') {
      if (part.thinking) {
        blocks.push({
          type: 'thinking',
          thinking: part.thinking,
          signature: part.thinkingSignature ?? '',
        });
      }
    } else if (part.type === 'toolCall') {
      const input =
        part.arguments !== null && typeof part.arguments === 'object' && !Array.isArray(part.arguments)
          ? part.arguments
          : { value: part.arguments };
      blocks.push({ type: 'tool_use', id: part.id, name: part.name, input });
    }
    // Images have no assistant-content slot in Anthropic Messages (same as claude).
  }
  return blocks;
}

function toolResultContent(content: HandoffMessage['content']): string | ContentBlock[] {
  const texts: string[] = [];
  const blocks: ContentBlock[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      texts.push(part.text);
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      blocks.push(imageBlock(part));
    }
  }
  return blocks.every((b) => b.type === 'text') ? texts.join('\n') : blocks;
}

function userText(msg: HandoffMessage): string {
  const texts: string[] = [];
  for (const part of msg.content) {
    if (part.type === 'text' && part.text) texts.push(part.text);
  }
  return texts.join('\n');
}

export interface RenderQwenOptions {
  /** Working directory the session is filed under (embedded as `cwd`). */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export interface RenderedQwen {
  /** `<sessionId>.jsonl` — Qwen Code names the session file by its UUID. */
  fileName: string;
  sessionId: string;
  /** The complete file body (newline-terminated). */
  body: string;
  messages: number;
  skippedMedia: string[];
}

/**
 * Render one Qwen Code session JSONL body WITHOUT touching the client
 * directory — the export route hands these bytes to the browser, and
 * `writeQwenSession` files them under the client's projects tree. One
 * generator serves both.
 */
export function renderQwenSession(opts: RenderQwenOptions): RenderedQwen {
  const now = opts.now ?? Date.now();
  const iso = new Date(now).toISOString();
  const sessionId = crypto.randomUUID();
  const workingDir = path.resolve(opts.workingDir);
  const model = opts.transcript.models[0] || 'omnicell-router/auto';

  const base = {
    isSidechain: false,
    cwd: workingDir,
    sessionId,
    userType: 'external',
    entrypoint: 'cli',
    version: QWEN_CLI_VERSION,
  };

  const lines: SessionLine[] = [
    { type: 'workspace-directories', sessionId, directories: [workingDir] },
    {
      type: 'runtime-config',
      sessionId,
      model,
      reasoningEffort: null,
      contextWindow: null,
      generation: null,
      timestamp: now,
    },
    { type: 'worktree-state', sessionId, worktreeSession: null },
  ];
  let parentUuid: string | null = null;
  let messageCount = 0;
  let lastAssistantUuid: string | null = null;
  const toolUseOwners = new Map<string, string>();
  let lastPrompt = '';

  const push = (type: 'user' | 'assistant', uuid: string, message: Record<string, unknown>, extra: SessionLine = {}): void => {
    lines.push({
      type,
      uuid,
      timestamp: iso,
      message,
      parentUuid,
      ...base,
      ...extra,
    });
    lines.push({ type: 'active-leaf', sessionId, leafUuid: uuid, explicit: false, timestamp: now });
    parentUuid = uuid;
    messageCount++;
  };

  for (const msg of opts.transcript.messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'toolResult') {
      if (!msg.toolCallId) continue;
      const sourceUuid = toolUseOwners.get(msg.toolCallId) ?? lastAssistantUuid;
      push(
        'user',
        crypto.randomUUID(),
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.toolCallId,
              content: toolResultContent(msg.content),
              is_error: msg.isError === true,
            },
          ],
        },
        sourceUuid ? { sourceToolAssistantUUID: sourceUuid } : {}
      );
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks = assistantBlocks(msg);
      if (!blocks.length) continue;
      const uuid = crypto.randomUUID();
      push('assistant', uuid, {
        id: `resp_${randomHex(24)}`,
        type: 'message',
        role: 'assistant',
        model,
        stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        container: null,
        context_management: null,
        content: blocks,
      });
      lastAssistantUuid = uuid;
      for (const block of blocks) {
        if (block.type === 'tool_use' && typeof block.id === 'string') toolUseOwners.set(block.id, uuid);
      }
      continue;
    }
    const blocks = userBlocks(msg);
    if (!blocks.length) continue;
    const text = userText(msg);
    if (text) lastPrompt = text;
    // Text-only user turns are a plain string in real files; anything with an
    // image is the block array.
    const content = blocks.length === 1 && blocks[0]!.type === 'text' ? String(blocks[0]!.text) : blocks;
    push('user', `user:${crypto.randomUUID()}`, { role: 'user', content }, {
      permissionMode: 'auto',
      origin: { kind: 'human' },
      promptId: crypto.randomUUID(),
      humanInput: { text, mode: 'prompt' },
      requestSetId: crypto.randomUUID(),
      businessModelKey: model,
    });
  }

  const title = clipTitle(opts.transcript.title) || 'Imported conversation';
  lines.push({ type: 'last-prompt', sessionId, lastPrompt: clipTitle(lastPrompt || opts.transcript.title) || title });
  lines.push({ type: 'ai-title', sessionId, aiTitle: title });

  const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  return { fileName: `${sessionId}.jsonl`, sessionId, body, messages: messageCount, skippedMedia: opts.transcript.unresolvedMedia };
}

export interface WriteQwenOptions extends RenderQwenOptions {
  /** Qwen Code config dir (`~/.qwen`); the writer files under `<agentDir>/projects/`. */
  agentDir: string;
}

export interface WriteQwenResult {
  file: string;
  sessionId: string;
  messages: number;
  skippedMedia: string[];
}

/** Write one session JSONL under `<agentDir>/projects/<slug>/<sessionId>.jsonl`. */
export function writeQwenSession(opts: WriteQwenOptions): WriteQwenResult {
  const rendered = renderQwenSession(opts);
  const file = path.join(opts.agentDir, 'projects', qwenProjectSlug(opts.workingDir), rendered.fileName);
  writeFileAtomic(file, rendered.body);
  return { file, sessionId: rendered.sessionId, messages: rendered.messages, skippedMedia: rendered.skippedMedia };
}
