import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../utils/atomic-write.js';
import { probePathDirs, runCommand } from '../../utils/run-command.js';
import { resolveRuntimeCliCommand } from '../../runtime/metadata.js';
import type { HandoffPart, HandoffTranscript } from './transcript.js';

/**
 * Codex CLI session writer (ADR-0039).
 *
 * Codex CLI stores each conversation as a rollout JSONL under
 * `<CODEX_HOME>/sessions/<YYYY>/<MM>/<DD>/rollout-<local timestamp>-<uuid>.jsonl`:
 * a `session_meta` line, then `response_item` lines (model-visible history:
 * `message` / `function_call` / `function_call_output`) and `event_msg` lines
 * (the TUI transcript). Measured against codex-cli 0.166.0 (2026-12-30):
 *   - `codex exec resume <id>` and `--last` discover the session from the
 *     rollout file ALONE — no `state_*.sqlite` `threads` row and no
 *     `session_index.jsonl` entry are needed, so the writer never touches a
 *     live sqlite db;
 *   - resuming a rollout written this way replayed user text, images,
 *     assistant text, `function_call` arguments, `function_call_output`
 *     (including image output) and mid-conversation developer messages into
 *     the outgoing request (verified against a local capture endpoint);
 *   - the file name's timestamp is LOCAL time with `:` replaced by `-`, and
 *     `session_meta.cli_version` / `originator` / `source` / `thread_source`
 *     must be present (omitting them made resume fail/hang);
 *   - `session_meta.model_provider` selects the provider on resume, so the
 *     writer reads the user's top-level `model_provider` from
 *     `<CODEX_HOME>/config.toml` (Codex's own default is `openai`).
 * Thinking parts are not written: Codex `reasoning` items require the
 * provider's encrypted content; foreign plain text is not replayable.
 */

/** Last Codex CLI version whose rollout resume contract was verified first-hand. */
export const CODEX_VERIFIED_CLI_VERSION = '0.166.0';

const randomHex = (chars: number): string => crypto.randomBytes(Math.ceil(chars / 2)).toString('hex').slice(0, chars);
const zeroPad = (n: number): string => String(n).padStart(2, '0');
const isTextPart = (part: HandoffPart): part is Extract<HandoffPart, { type: 'text' }> => part.type === 'text';
const isToolCallPart = (part: HandoffPart): part is Extract<HandoffPart, { type: 'toolCall' }> => part.type === 'toolCall';

/** Date segments + file name Codex writes for a rollout at `ts` (local time). */
export function codexRolloutLocation(ts: number, uuid: string): { dirSegments: [string, string, string]; fileName: string } {
  const d = new Date(ts);
  const y = String(d.getFullYear());
  const mo = zeroPad(d.getMonth() + 1);
  const da = zeroPad(d.getDate());
  const stamp = `${y}-${mo}-${da}T${zeroPad(d.getHours())}-${zeroPad(d.getMinutes())}-${zeroPad(d.getSeconds())}`;
  return { dirSegments: [y, mo, da], fileName: `rollout-${stamp}-${uuid}.jsonl` };
}

/** Top-level `model_provider` from the user's Codex config (default `openai`). */
export function readCodexModelProvider(agentDir: string): string {
  try {
    const config = fs.readFileSync(path.join(agentDir, 'config.toml'), 'utf8');
    const topLevel = config.split(/^\s*\[/m)[0] ?? '';
    const match = /^\s*model_provider\s*=\s*["']([^"']+)["']/m.exec(topLevel);
    return match?.[1] ?? 'openai';
  } catch {
    return 'openai';
  }
}

/**
 * Installed CLI version via `codex --version`, falling back to the verified
 * constant. Async on purpose: the handoff routes run inside the gateway's
 * request path, so a synchronous child would stall every in-flight proxied
 * request and stream. `runCommand` also resolves Windows `.cmd` shims and
 * installer dirs off PATH through the shared runtime table.
 */
export async function detectCodexCliVersion(): Promise<string> {
  const executable = resolveRuntimeCliCommand('codex') ?? 'codex';
  const { ok, stdout } = await runCommand(executable, ['--version'], 3000, { pathDirs: probePathDirs() });
  const match = ok ? /(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(stdout) : null;
  return match?.[1] ?? CODEX_VERIFIED_CLI_VERSION;
}

export interface RenderCodexOptions {
  /** Working directory the session is filed under (embedded as `cwd`). */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
  /** Defaults to `openai`; `writeCodexSession` reads the user's config. */
  modelProvider?: string;
  /** Defaults to `detectCodexCliVersion()`. */
  cliVersion?: string;
}

export interface RenderedCodex {
  /** `rollout-<local timestamp>-<uuid>.jsonl`. */
  fileName: string;
  /** Local date segments (`YYYY`, `MM`, `DD`) under `sessions/`. */
  dirSegments: [string, string, string];
  sessionId: string;
  /** The complete file body (newline-terminated). */
  body: string;
  messages: number;
  skippedMedia: string[];
}

/**
 * Render one Codex rollout JSONL body WITHOUT touching the client directory —
 * the export route hands these bytes to the browser, and `writeCodexSession`
 * files them under the client's sessions tree. One generator serves both.
 */
export async function renderCodexSession(opts: RenderCodexOptions): Promise<RenderedCodex> {
  const now = opts.now ?? Date.now();
  const iso = new Date(now).toISOString();
  const sessionId = crypto.randomUUID();
  const { dirSegments, fileName } = codexRolloutLocation(now, sessionId);
  const modelProvider = opts.modelProvider ?? 'openai';
  const cliVersion = opts.cliVersion ?? (await detectCodexCliVersion());

  const lines: Record<string, unknown>[] = [
    {
      timestamp: iso,
      type: 'session_meta',
      payload: {
        id: sessionId,
        timestamp: iso,
        cwd: opts.workingDir,
        originator: 'codex-tui',
        cli_version: cliVersion,
        source: 'cli',
        thread_source: 'user',
        model_provider: modelProvider,
      },
    },
  ];
  const dataUrl = (part: { mimeType: string; data: string }): string => `data:${part.mimeType};base64,${part.data}`;
  let messageCount = 0;

  for (const msg of opts.transcript.messages) {
    const timestamp = iso;
    if (msg.role === 'system') {
      const text = msg.content.filter(isTextPart).map((p) => p.text).join('\n');
      if (!text) continue;
      lines.push({ timestamp, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] } });
      messageCount++;
      continue;
    }
    if (msg.role === 'user') {
      const content: Record<string, unknown>[] = [];
      const texts: string[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') {
          content.push({ type: 'input_text', text: part.text });
          texts.push(part.text);
        } else if (part.type === 'image') {
          content.push({ type: 'input_image', image_url: dataUrl(part) });
        }
      }
      if (!content.length) continue;
      lines.push({ timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content } });
      lines.push({
        timestamp,
        type: 'event_msg',
        payload: { type: 'user_message', message: texts.join('\n'), images: [], local_images: [], text_elements: [] },
      });
      messageCount++;
      continue;
    }
    if (msg.role === 'assistant') {
      const text = msg.content.filter(isTextPart).map((p) => p.text).join('\n');
      const toolCalls = msg.content.filter(isToolCallPart);
      let emitted = false;
      if (text) {
        const phase = toolCalls.length ? 'commentary' : 'final_answer';
        lines.push({
          timestamp,
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }], phase },
        });
        lines.push({ timestamp, type: 'event_msg', payload: { type: 'agent_message', message: text, phase, memory_citation: null } });
        emitted = true;
      }
      for (const call of toolCalls) {
        lines.push({
          timestamp,
          type: 'response_item',
          payload: {
            type: 'function_call',
            id: `fc_${randomHex(24)}`,
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
            call_id: call.id,
            status: 'completed',
          },
        });
        emitted = true;
      }
      if (emitted) messageCount++;
      continue;
    }
    if (msg.role === 'toolResult') {
      if (!msg.toolCallId) continue;
      const texts: string[] = [];
      const images: Record<string, unknown>[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') texts.push(part.text);
        else if (part.type === 'image') images.push({ type: 'input_image', image_url: dataUrl(part) });
      }
      const output: unknown = images.length
        ? [...texts.map((text) => ({ type: 'input_text', text })), ...images]
        : texts.join('\n');
      lines.push({
        timestamp,
        type: 'response_item',
        payload: { type: 'function_call_output', id: `fco_${randomHex(24)}`, call_id: msg.toolCallId, output },
      });
      messageCount++;
    }
  }

  const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  return { fileName, dirSegments, sessionId, body, messages: messageCount, skippedMedia: opts.transcript.unresolvedMedia };
}

export interface WriteCodexOptions extends RenderCodexOptions {
  /** Codex home (`~/.codex`); the writer files under `<agentDir>/sessions/`. */
  agentDir: string;
}

export interface WriteCodexResult {
  file: string;
  sessionId: string;
  messages: number;
  skippedMedia: string[];
}

/** Write one rollout under `<agentDir>/sessions/<YYYY>/<MM>/<DD>/`. */
export async function writeCodexSession(opts: WriteCodexOptions): Promise<WriteCodexResult> {
  const rendered = await renderCodexSession({
    ...opts,
    modelProvider: opts.modelProvider ?? readCodexModelProvider(opts.agentDir),
  });
  const file = path.join(opts.agentDir, 'sessions', ...rendered.dirSegments, rendered.fileName);
  writeFileAtomic(file, rendered.body);
  return { file, sessionId: rendered.sessionId, messages: rendered.messages, skippedMedia: rendered.skippedMedia };
}
