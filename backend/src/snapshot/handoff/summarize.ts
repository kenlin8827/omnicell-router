import { defaultGatewayPort } from '../../cli/clients/base.js';
import { firstEnabledKey } from '../../translation/index.js';
import { INTERNAL_SESSION_PREFIX } from '../../session/session-manager.js';
import { compressTranscript } from './compress.js';
import type { HandoffMessage, HandoffTranscript } from './transcript.js';

/**
 * Model-driven compaction (ADR-0039 §8, `compact` mode).
 *
 * This is the agent-client semantics Ken named the mode after: a model READS
 * the conversation and writes a structured handoff summary that REPLACES it —
 * deterministic trimming is only the input bound, never the summary itself.
 * The call goes through the gateway's own chat surface (the translation
 * plane's loopback pattern): the operator picks the summarizer model, cost and
 * traces land under a reserved internal session, and no vendor credential ever
 * reaches this module.
 */

/** Reserved loopback session id — hidden from the sessions list by default. */
export const COMPACTION_SESSION = `${INTERNAL_SESSION_PREFIX}handoff-compact`;

const COMPACT_TIMEOUT_MS = 180_000;

/** Summarizer input keeps more tool detail than the trim mode's file output. */
const INPUT_TOOL_RESULT_LIMIT = 2000;

const SYSTEM_PROMPT = `You are compacting a conversation so another agent session, in a different client, can continue it without seeing the original history. Write a faithful, self-contained handoff summary.

Cover, in this order, skipping a section only when the conversation truly has nothing for it:
1. Primary intent and goals — what the user is trying to accomplish.
2. Key technical concepts and decisions — with the reasons behind each decision.
3. Files, code, commands and artifacts touched — exact paths, identifiers and values when known.
4. Errors encountered and the fixes applied.
5. The user's explicit requests and preferences — quote them when they constrain behavior.
6. Pending tasks and the current state of the work.
7. The exact next step the conversation was about to take.

Rules:
- Be exhaustive on substance (paths, names, numbers, decisions) and compress prose, never facts.
- Do not invent anything that is not present in the history.
- Write the summary in the language the conversation was conducted in.
- Output only the summary, no preamble.`;

/** Errors travel as values — `index.ts` owns the HTTP-status mapping. */
export interface SummarizeError {
  error: string;
  status: number;
}

/**
 * The gateway call seam. `index.ts` receives this through `HandoffRequest`
 * (server wires the real implementation; tests inject a fake), the same
 * dependency-injection shape the opencode writer uses for its CLI runner.
 */
export type HandoffSummarizer = (opts: {
  history: string;
  model: string;
}) => Promise<{ summary: string } | SummarizeError>;

/** Render one trimmed message as the plain text the summarizer reads. */
function renderMessage(msg: HandoffMessage): string | null {
  const lines: string[] = [];
  for (const part of msg.content) {
    if (part.type === 'text') {
      if (part.text) lines.push(part.text);
    } else if (part.type === 'toolCall') {
      const args = typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? {});
      lines.push(`→ tool call: ${part.name} ${args}`);
    }
    // thinking / image never reach here: the input trim removed/placeholder-ed them.
  }
  if (!lines.length) return null;
  const header =
    msg.role === 'toolResult'
      ? `### TOOL RESULT (${msg.toolName ?? 'unknown'}${msg.isError ? ', error' : ''})`
      : `### ${msg.role.toUpperCase()}`;
  return `${header}\n${lines.join('\n')}`;
}

/**
 * The summarizer's view of the conversation: the mechanically trimmed
 * transcript rendered as readable text. Trimming here bounds the INPUT (drop
 * thinking, placeholder images, cap tool results) — the compression that
 * matters is the model's summary.
 */
export function renderHistory(transcript: HandoffTranscript): string {
  const { transcript: bounded } = compressTranscript(transcript, { toolResultLimit: INPUT_TOOL_RESULT_LIMIT });
  return bounded.messages
    .map(renderMessage)
    .filter((s): s is string => Boolean(s))
    .join('\n\n');
}

/** The real summarizer: one chat call through the gateway loopback. */
export const summarizeHandoff: HandoffSummarizer = async ({ history, model }) => {
  const key = firstEnabledKey();
  if (!key) {
    return { error: 'compaction needs an enabled gateway API key — create one in the console first', status: 503 };
  }
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${defaultGatewayPort()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: history },
        ],
        // Pin the trace under the reserved internal session so the operator can
        // find (and price) compactions without them polluting the sessions list.
        router_options: { session_id: COMPACTION_SESSION },
      }),
      signal: AbortSignal.timeout(COMPACT_TIMEOUT_MS),
    });
  } catch (err) {
    return { error: `compaction call to '${model}' failed: ${(err as Error).message}`, status: 502 };
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500) || response.statusText;
    return { error: `compaction model '${model}' returned HTTP ${response.status} — ${detail}`, status: 502 };
  }
  let data: { choices?: { message?: { content?: unknown }; finish_reason?: string }[] };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    return { error: `compaction model '${model}' returned a non-JSON body`, status: 502 };
  }
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    return { error: `compaction model '${model}' returned an empty summary`, status: 502 };
  }
  if (data.choices?.[0]?.finish_reason === 'length') {
    return { error: `compaction model '${model}' hit its output limit — the summary is truncated`, status: 502 };
  }
  return { summary: text.trim() };
};
