import crypto from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from '../../utils/atomic-write.js';
import type { HandoffMessage, HandoffTranscript } from './transcript.js';

/**
 * Claude Code session writer (ADR-0039).
 *
 * Claude Code stores each conversation as a JSONL file under
 * `<configDir>/projects/<slug>/<sessionId>.jsonl`: one `type: user|assistant`
 * line per message, chained by `parentUuid` → `uuid`. The session id IS the
 * file's base name; `claude --resume <sessionId>` rebuilds the conversation
 * from that chain. Measured against Claude Code 2.1.358 (2026-12-30):
 *   - the projects slug is the resolved working directory with EVERY
 *     non-alphanumeric character replaced by one `-`
 *     (`D:\OpenHub\omnicell-router` → `D--OpenHub-omnicell-router`);
 *   - a user line's `message.content` is a string for a text-only turn and an
 *     Anthropic block array for images / a `tool_result`;
 *   - an assistant line carries the Anthropic Message object (`text` /
 *     `tool_use` / signed `thinking` blocks, zeroed `usage`).
 * Resuming a file written this way replayed every user text, image, tool_use
 * and tool_result into the outgoing request (verified against the real CLI
 * pointed at a local capture endpoint). Claude Code itself strips unsigned
 * thinking, so only signed thinking is written; system prompts have no
 * per-message slot in the file (the client supplies its own) and are dropped,
 * as opencode does.
 */

type ContentBlock = Record<string, unknown>;

const randomHex = (chars: number): string => crypto.randomBytes(Math.ceil(chars / 2)).toString('hex').slice(0, chars);

/** The `projects/` directory slug Claude Code derives from the working directory. */
export function claudeProjectSlug(workingDir: string): string {
  return path.resolve(workingDir).replace(/[^a-zA-Z0-9]/g, '-');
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
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'thinking') {
      // Anthropic only replays thinking with its own signature; unsigned
      // thinking is dropped here (Claude Code would strip it on read anyway).
      if (part.thinking && part.thinkingSignature) {
        blocks.push({ type: 'thinking', thinking: part.thinking, signature: part.thinkingSignature });
      }
    } else if (part.type === 'toolCall') {
      const input =
        part.arguments !== null && typeof part.arguments === 'object' && !Array.isArray(part.arguments)
          ? part.arguments
          : { value: part.arguments };
      blocks.push({ type: 'tool_use', id: part.id, name: part.name, input });
    }
    // Images have no assistant-content slot in Anthropic Messages (same as opencode).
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

export interface RenderClaudeOptions {
  /** Working directory the session is filed under (embedded as `cwd`). */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export interface RenderedClaude {
  /** `<sessionId>.jsonl` — Claude Code names the session file by its UUID. */
  fileName: string;
  sessionId: string;
  /** The complete file body (newline-terminated). */
  body: string;
  messages: number;
  skippedMedia: string[];
}

/**
 * Render one Claude Code session JSONL body WITHOUT touching the client
 * directory — the export route hands these bytes to the browser, and
 * `writeClaudeSession` files them under the client's projects tree. One
 * generator serves both.
 */
export function renderClaudeSession(opts: RenderClaudeOptions): RenderedClaude {
  const now = opts.now ?? Date.now();
  const iso = new Date(now).toISOString();
  const sessionId = crypto.randomUUID();
  const model = opts.transcript.models[0] || 'omnicell-router/auto';

  const lines: Record<string, unknown>[] = [];
  let parentUuid: string | null = null;
  let messageCount = 0;

  const push = (type: 'user' | 'assistant', message: Record<string, unknown>): void => {
    const uuid = crypto.randomUUID();
    lines.push({
      parentUuid,
      isSidechain: false,
      userType: 'external',
      cwd: opts.workingDir,
      sessionId,
      type,
      message,
      uuid,
      timestamp: iso,
    });
    parentUuid = uuid;
    messageCount++;
  };

  for (const msg of opts.transcript.messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'toolResult') {
      if (!msg.toolCallId) continue;
      push('user', {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.toolCallId,
            content: toolResultContent(msg.content),
            is_error: msg.isError === true,
          },
        ],
      });
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks = assistantBlocks(msg);
      if (!blocks.length) continue;
      push('assistant', {
        id: `msg_${randomHex(24)}`,
        type: 'message',
        role: 'assistant',
        model,
        content: blocks,
        stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
      continue;
    }
    const blocks = userBlocks(msg);
    if (!blocks.length) continue;
    // Text-only user turns are a plain string in real files; anything with an
    // image is the block array.
    const content = blocks.length === 1 && blocks[0]!.type === 'text' ? blocks[0]!.text : blocks;
    push('user', { role: 'user', content });
  }

  const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  return { fileName: `${sessionId}.jsonl`, sessionId, body, messages: messageCount, skippedMedia: opts.transcript.unresolvedMedia };
}

export interface WriteClaudeOptions extends RenderClaudeOptions {
  /** Claude config dir (`~/.claude`); the writer files under `<agentDir>/projects/`. */
  agentDir: string;
}

export interface WriteClaudeResult {
  file: string;
  sessionId: string;
  messages: number;
  skippedMedia: string[];
}

/** Write one session JSONL under `<agentDir>/projects/<slug>/<sessionId>.jsonl`. */
export function writeClaudeSession(opts: WriteClaudeOptions): WriteClaudeResult {
  const rendered = renderClaudeSession(opts);
  const file = path.join(opts.agentDir, 'projects', claudeProjectSlug(opts.workingDir), rendered.fileName);
  writeFileAtomic(file, rendered.body);
  return { file, sessionId: rendered.sessionId, messages: rendered.messages, skippedMedia: rendered.skippedMedia };
}
