/**
 * Extract the human user prompts of one session from its snapshot message tree
 * (`GET /api/admin/sessions/:id/snapshot/tree`), for the playground's session
 * replay.
 *
 * The snapshot plane stores each request's full canonical history, so the
 * conversation is read, not guessed: the LAST commit's `inputNodes` is the
 * history the client actually sent most recently, in order. Prompt order and
 * repetition are preserved verbatim (iterating `inputNodes` in sequence rather
 * than deduping by text).
 *
 * Skipped on purpose:
 *  - every non-`user` kind (assistant text, tool calls/results, reasoning);
 *  - harness-injected user messages (system reminders, project instructions,
 *    runtime context) — the client's transport wrapper, not something the
 *    operator typed;
 *  - empty text (image-only turns): replay sends text only.
 */
import type { SessionMessageTree, SessionTreeNode } from './api';
import { isHarnessInjectionText, unwrapHarnessText } from './transcript';
import {
  CHAT_PROTOCOL_BY_ID,
  mergeUsage,
  wireHistoryFromTurns,
  type ChatProtocolId,
  type WireAnswer,
  type WireHistoryTurn,
  type WireUsage,
} from './playground-protocols';
import { HDR_CLIENT_HINT, PG_CLIENT_ID } from './playground-client';
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from './defaults';

/** Flatten a canonical message item's text parts (same rule SessionMessageView
 *  renders: `content` array parts with `text`, else a bare `text` field). */
const itemText = (item: Record<string, unknown>): string => {
  const content = item.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return typeof item.text === 'string' ? item.text : '';
  const out: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
      out.push((part as { text: string }).text);
    }
  }
  return out.join('\n');
};

const bySeq = (tree: SessionMessageTree, ids: string[]): string[] =>
  [...ids].sort((a, b) => (tree.nodes[a]?.seq ?? 0) - (tree.nodes[b]?.seq ?? 0));

/** The prompt-opening user texts of one session, in sent order. */
export function userPromptsFromTree(tree: SessionMessageTree): string[] {
  const lastCommit = tree.commits[tree.commits.length - 1];
  // An empty input is a reset: the last commit opened a new root and carried
  // none of the earlier prompts. Falling back to the whole tree would replay
  // history the client had already dropped. Seq order is only for a tree that
  // has no commit at all.
  const orderedIds = lastCommit
    ? lastCommit.inputNodes
    : bySeq(tree, Object.keys(tree.nodes));

  const prompts: string[] = [];
  for (const id of orderedIds) {
    const node: SessionTreeNode | undefined = tree.nodes[id];
    if (!node || node.kind !== 'user') continue;
    const text = unwrapHarnessText(itemText(node.item)).trim();
    if (!text || isHarnessInjectionText(text)) continue;
    prompts.push(text);
  }
  return prompts;
}

/** Everything one run needs beyond the prompts themselves. */
export interface SessionReplayPlan {
  prompts: string[];
  /** Plaintext gateway key (one-shot reveal of the picked row). */
  key: string;
  /** Addressable model id; empty addresses `auto`. */
  model: string;
  protocol: ChatProtocolId;
  /** Gateway session id every request carries — the replay conversation's own,
   *  so the run groups under one Sessions row and the replayed session stays
   *  untouched. */
  sessionId: string;
}

/** Transcript side effects of a run. The runner never touches page state: the
 *  caller decides where a turn lands, which is what keeps this loop usable
 *  from a sidecar without the playground's send/stream machinery. */
export interface SessionReplayHooks {
  /** About to send this prompt (the user turn lands here). */
  onUser(prompt: string): void;
  /** The answer is being awaited; returns the assistant row id the follow-up
   *  hooks address. */
  onAssistantStart(): number;
  /** A streamed frame arrived; `answer` holds the values so far (never a
   *  delta), so the caller patches the turn instead of merging fragments. */
  onAssistantDelta(rowId: number, answer: WireAnswer): void;
  onAssistantDone(rowId: number, answer: WireAnswer): void;
  /** The request failed — the turn carries the reason. */
  onAssistantError(rowId: number, error: string): void;
  /** Aborted while waiting: drop the placeholder turn (the conversation ends
   *  on the user turn, which is a valid history on every wire). */
  onAssistantCancel(rowId: number): void;
  onProgress(done: number, total: number): void;
}

export interface SessionReplayResult {
  outcome: 'completed' | 'stopped' | 'failed';
  done: number;
  total: number;
  error?: string;
}

/** Client-side watchdog width, matching the playground's send path: the
 *  gateway owns normal timeouts; this only catches a half-open connection. */
const IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_MS + 15_000;

/**
 * Replay one session's prompts, ONE AT A TIME: the next request is sent only
 * after the previous answer's SSE stream has ENDED. The stream end is the
 * turn-end signal — each wire's terminal event (`[DONE]`, `message_stop`,
 * `response.completed`) or Gemini's closed `alt=sse` response body ends the
 * reader loop, so no extra protocol hook is needed: the answer is folded, the
 * next prompt goes.
 *
 * Streaming (not a buffered exchange) is what lets the caller render the
 * answer as it arrives and lets Stop cut generation mid-flight. The history
 * mirror is LOCAL: the next body is built from `history`, never from the
 * caller's transcript state, so a caller that renders turns asynchronously
 * (React) cannot feed a stale prefix back to the model.
 */
export async function runSessionReplay(
  plan: SessionReplayPlan,
  hooks: SessionReplayHooks,
  signal: AbortSignal,
): Promise<SessionReplayResult> {
  const total = plan.prompts.length;
  const wire = CHAT_PROTOCOL_BY_ID[plan.protocol];
  const history: WireHistoryTurn[] = [];
  let done = 0;

  for (const prompt of plan.prompts) {
    if (signal.aborted) return { outcome: 'stopped', done, total };

    const modelId = plan.model.trim() || 'auto';
    const body = wire.buildBody(
      wireHistoryFromTurns(history, { role: 'user', content: prompt }),
      '',
      { model: modelId, stream: true },
    );
    history.push({ role: 'user', content: prompt });
    hooks.onUser(prompt);
    const rowId = hooks.onAssistantStart();

    // One controller per request: the caller's Stop aborts the run's signal,
    // and the idle watchdog aborts THIS dial without claiming the user stopped.
    const request = new AbortController();
    const onOuterAbort = () => request.abort();
    signal.addEventListener('abort', onOuterAbort, { once: true });
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const beat = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        request.abort();
      }, IDLE_TIMEOUT_MS);
    };

    let content = '';
    let reasoning = '';
    let usage: WireUsage | undefined;
    let failure: string | undefined;

    try {
      beat();
      const res = await fetch(wire.pathFor(modelId, true), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': PG_CLIENT_ID,
          [HDR_CLIENT_HINT]: PG_CLIENT_ID,
          Authorization: `Bearer ${plan.key}`,
          'x-session-id': plan.sessionId,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const error = `HTTP ${res.status}${text ? `\n${text.slice(0, 2000)}` : ''}`;
        hooks.onAssistantError(rowId, error);
        return { outcome: 'failed', done, total, error };
      }

      if (!res.body) {
        // No readable stream (a polyfilled fetch): accept a buffered body.
        const answer = wire.decodeJson(await res.json());
        content = answer.content;
        reasoning = answer.reasoning ?? '';
        usage = answer.usage;
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const handleFrame = (frame: string) => {
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(payload) as Record<string, unknown>;
            } catch {
              continue; // partial/non-JSON frame — SSE parsers ignore it too
            }
            const frame_ = wire.decodeFrame(parsed);
            if (!frame_) continue;
            if (frame_.text) content += frame_.text;
            if (frame_.reasoning) reasoning += frame_.reasoning;
            if (frame_.usage) usage = mergeUsage(usage, frame_.usage);
            if (frame_.error) failure = frame_.error;
            hooks.onAssistantDelta(rowId, { content, reasoning: reasoning || undefined, usage });
          }
        };
        for (;;) {
          const { value, done: streamEnded } = await reader.read();
          if (streamEnded) break;
          beat();
          // Normalize CRLF on the concatenated buffer so a `\r\n\r\n` boundary
          // split across chunks (`...\r\n\r` + `\n`) stays intact.
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            handleFrame(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 2);
            idx = buffer.indexOf('\n\n');
          }
        }
        buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
        if (buffer.trim()) handleFrame(buffer);
      }
    } catch (err) {
      if (signal.aborted) {
        hooks.onAssistantCancel(rowId);
        return { outcome: 'stopped', done, total };
      }
      const error = timedOut
        ? `Request idle timeout (${Math.round(IDLE_TIMEOUT_MS / 1000)}s)`
        : err instanceof Error
          ? err.message
          : String(err);
      hooks.onAssistantError(rowId, error);
      return { outcome: 'failed', done, total, error };
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      signal.removeEventListener('abort', onOuterAbort);
    }

    if (failure) {
      hooks.onAssistantError(rowId, failure);
      return { outcome: 'failed', done, total, error: failure };
    }
    const answer: WireAnswer = { content, reasoning: reasoning || undefined, usage };
    history.push({ role: 'assistant', content });
    hooks.onAssistantDone(rowId, answer);
    done += 1;
    hooks.onProgress(done, total);
  }

  return { outcome: 'completed', done, total };
}
