import os from 'node:os';
import path from 'node:path';
import { EXT_TO_MIME } from '../../ir/media.js';
import type { SessionSnapshotStore } from '../store.js';
import { SNAPSHOT_MEDIA_REF_PREFIX, type SnapshotMediaEntry } from '../types.js';
import { buildHandoffTranscript, type HandoffTranscript, type MediaResolver } from './transcript.js';
import { compressTranscript, type CompressionStats, type HandoffMode } from './compress.js';
export type { HandoffMode } from './compress.js';
import { renderHistory, type HandoffSummarizer } from './summarize.js';
import { renderJsonlSession, writeJsonlSession, type JsonlTarget } from './jsonl-writer.js';
import { renderClaudeSession, writeClaudeSession } from './claude-writer.js';
import { readCodexModelProvider, renderCodexSession, writeCodexSession } from './codex-writer.js';
import { defaultOpencodeShareDir, writeOpencodeSession } from './opencode-writer.js';
import { renderGeminiSession, writeGeminiSession } from './gemini-writer.js';
import { renderQwenSession, writeQwenSession } from './qwen-writer.js';

/**
 * Conversation handoff service (ADR-0039) — turn a stored snapshot into a NEW
 * session in another client, without ever mutating the gateway's own state.
 *
 * Every target shares one pipeline:
 *   snapshot turns → neutral transcript → mode preparation → per-client writer.
 * The only per-target differences are where the client keeps its sessions and
 * how it spells a session file, both isolated in the writers.
 *
 * Three modes (ADR-0039 §8):
 *   fork    — the transcript verbatim (a true branch of the conversation).
 *   compact — a MODEL summarizes it agent-style; the summary replaces the
 *             transcript as ONE user message. Mechanical trimming bounds the
 *             summarizer's input only.
 *   trim    — mechanical trimming (no model calls, deterministic): thinking
 *             and images dropped, tool results truncated.
 *
 * FAIL-VISIBLE, NEVER PARTIAL: a migration either creates a complete session or
 * throws with the target's own message. There is no "imported 8 of 12 turns"
 * state — that would be a conversation the user believes is whole.
 */

/** Every target the console can migrate into. */
export type HandoffTarget = 'pi' | 'omp' | 'opencode' | 'claude' | 'codex' | 'gemini-cli' | 'qwen-code';

export const HANDOFF_TARGETS: readonly HandoffTarget[] = ['pi', 'omp', 'opencode', 'claude', 'codex', 'gemini-cli', 'qwen-code'];

/** Targets whose session is a JSONL file that can be rendered as a download. */
export type JsonlExportTarget = JsonlTarget | 'claude' | 'codex' | 'gemini-cli' | 'qwen-code';

export const JSONL_EXPORT_TARGETS: readonly JsonlExportTarget[] = ['pi', 'omp', 'claude', 'codex', 'gemini-cli', 'qwen-code'];

/** The three migration modes (ADR-0039 §8). */
export const HANDOFF_MODES: readonly HandoffMode[] = ['fork', 'compact', 'trim'];

/** What a non-fork mode did; `null` on fork. Discriminated by `kind`. */
export type HandoffCompression =
  | ({ kind: 'trim' } & CompressionStats)
  | { kind: 'compact'; model: string; messagesBefore: number; charsBefore: number; charsAfter: number };

/** Where each client keeps its agent data (override for tests / non-default homes). */
export function defaultAgentDir(target: JsonlExportTarget): string {
  switch (target) {
    case 'pi':
      return path.join(os.homedir(), '.pi', 'agent');
    case 'omp':
      return path.join(os.homedir(), '.omp', 'agent');
    case 'claude':
      return path.join(os.homedir(), '.claude');
    case 'codex':
      return path.join(os.homedir(), '.codex');
    case 'gemini-cli':
      return path.join(os.homedir(), '.gemini');
    case 'qwen-code':
      return path.join(os.homedir(), '.qwen');
  }
}

export interface HandoffRequest {
  sessionId: string;
  target: HandoffTarget;
  /**
   * Working directory the new session is filed under: pi/omp bucket by cwd
   * slug, claude/codex embed it, gemini-cli registers and files it under a
   * project slug, qwen-code files it under its cwd-derived project slug,
   * opencode records it in the session row. The gateway never sees the
   * client's cwd, so the operator picks it.
   */
  workingDir: string;
  /** Override the client's home/session dir (pi/omp agent dir, claude/qwen config dir, codex home, gemini dir, opencode share dir). */
  agentDir?: string;
  /** `fork` (default) keeps every part verbatim; see the mode table above. */
  mode?: HandoffMode;
  /** `compact` only: the model ref the operator picked to write the summary. */
  model?: string;
  /** `compact` only: the gateway call seam (server wires the real one; tests inject a fake). */
  summarize?: HandoffSummarizer;
  /** Injectable for opencode — lets a test assert the argv without a daemon. */
  run?: (args: string[]) => { code: number; stdout: string; stderr: string };
}

export interface HandoffResult {
  target: HandoffTarget;
  mode: HandoffMode;
  sessionId: string;
  /** The path a human can open (the JSONL file, or the opencode db). */
  location: string;
  messages: number;
  /** Media the transcript referenced but the store could not resolve. */
  skippedMedia: string[];
  /** What the mode changed; `null` on fork. */
  compression: HandoffCompression | null;
}

/** First line the compacted conversation opens with — the model must not re-ask. */
const COMPACT_FRAMING =
  'This session was compacted when it was handed off from OmniCellRouter. The summary below replaces the original conversation — continue from it without asking the user to repeat anything it covers.';

/** Resolve a `sha.ext` key to base64 for the writers to inline. */
function makeResolver(store: SessionSnapshotStore, media: Record<string, SnapshotMediaEntry> | undefined): MediaResolver {
  void media;
  return (key: string) => {
    const raw = store.readMediaByKey(key);
    if (!raw) return null;
    const ext = key.slice(key.lastIndexOf('.') + 1);
    // ONE MIME table for the whole gateway (`ir/media.ts`): a second, hand-written
    // copy here would drift from the capture archive's — the two planes name the
    // same payloads and must agree on what `png` means.
    const mime = EXT_TO_MIME[ext] ?? 'application/octet-stream';
    return { data: Buffer.from(raw).toString('base64'), mimeType: mime };
  };
}

/**
 * Load a session's neutral transcript, applying every snapshot gate the
 * migration and the export share. Throws `HandoffError` on any refusal.
 *
 * `trim` is the ONE mode that may carry unresolved media: it exists to drop
 * media, so refusing it for a payload the target cannot replay would leave no
 * way to migrate the conversation at all. Every other mode stays fail-visible.
 */
function loadTranscript(store: SessionSnapshotStore, sessionId: string, mode: HandoffMode = 'fork'): HandoffTranscript {
  const snap = store.read(sessionId);
  if (!snap) {
    throw new HandoffError(`Session '${sessionId}' has no snapshot transcript — enable sessionSnapshots and run a turn first`, 404);
  }
  if (snap.incomplete) {
    // A halted session may have ZERO stored turns (the very turn that overflowed
    // was refused), so this check must precede any "has turns" test — otherwise
    // a truncated conversation would be reported as merely missing.
    throw new HandoffError(
      `Session '${sessionId}' is incomplete (${snap.incomplete.reason}) — a truncated transcript cannot be migrated`,
      409
    );
  }
  if (!snap.turns.length) {
    throw new HandoffError(`Session '${sessionId}' has no snapshot turns yet`, 404);
  }
  const transcript = buildHandoffTranscript(snap.turns, makeResolver(store, snap.turns[snap.turns.length - 1]!.media));
  if (transcript.unresolvedMedia.length && mode !== 'trim') {
    throw new HandoffError(
      'The target cannot replay all media. Use the portable session bundle instead, or migrate with mode=trim to drop the media.',
      422
    );
  }
  if (!transcript.messages.length) {
    throw new HandoffError(`Session '${sessionId}' produced no migratable messages`, 422);
  }
  return transcript;
}

/**
 * Apply the chosen mode to the neutral transcript. `compact` REPLACES the
 * messages with one user message (framing + model summary); the title stays the
 * original first user text so the target client still files the session under
 * the conversation's own name.
 */
async function applyHandoffMode(
  transcript: HandoffTranscript,
  mode: HandoffMode,
  opts: { model?: string; summarize?: HandoffSummarizer }
): Promise<{ transcript: HandoffTranscript; compression: HandoffCompression | null }> {
  if (mode === 'fork') return { transcript, compression: null };
  if (mode === 'trim') {
    const { transcript: trimmed, stats } = compressTranscript(transcript);
    return { transcript: trimmed, compression: { kind: 'trim', ...stats } };
  }
  const model = opts.model?.trim();
  if (!model) {
    throw new HandoffError('compact mode needs a summarizer model (model)', 400);
  }
  if (!opts.summarize) {
    throw new HandoffError('compact mode is not wired to a summarizer', 500);
  }
  const charsBefore = JSON.stringify(transcript.messages).length;
  const out = await opts.summarize({ history: renderHistory(transcript), model });
  if ('error' in out) {
    throw new HandoffError(out.error, out.status);
  }
  const text = `${COMPACT_FRAMING}\n\n${out.summary}`;
  return {
    transcript: {
      ...transcript,
      messages: [{ role: 'user', content: [{ type: 'text', text }], ts: Date.now() }],
    },
    compression: { kind: 'compact', model, messagesBefore: transcript.messages.length, charsBefore, charsAfter: text.length },
  };
}

/**
 * Migrate one stored session into a target client. Throws `HandoffError` with a
 * user-facing message on any refusal (missing/incomplete transcript, target
 * write failure, compaction failure) — the route maps it to a status code.
 */
export async function migrateSession(store: SessionSnapshotStore, req: HandoffRequest): Promise<HandoffResult> {
  if (!req.workingDir || !path.isAbsolute(req.workingDir)) {
    throw new HandoffError('workingDir must be an absolute path (the gateway cannot infer the client\'s working directory)', 400);
  }
  const mode = req.mode ?? 'fork';
  const { transcript, compression } = await applyHandoffMode(loadTranscript(store, req.sessionId, mode), mode, {
    model: req.model,
    summarize: req.summarize,
  });

  if (req.target === 'opencode') {
    const out = writeOpencodeSession({
      shareDir: req.agentDir ?? defaultOpencodeShareDir(),
      workingDir: req.workingDir,
      transcript,
      ...(req.run ? { run: req.run } : {}),
    });
    return { target: 'opencode', mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
  }

  if (req.target === 'claude') {
    const out = writeClaudeSession({
      agentDir: req.agentDir ?? defaultAgentDir('claude'),
      workingDir: req.workingDir,
      transcript,
    });
    return { target: 'claude', mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
  }
  if (req.target === 'codex') {
    const out = await writeCodexSession({
      agentDir: req.agentDir ?? defaultAgentDir('codex'),
      workingDir: req.workingDir,
      transcript,
    });
    return { target: 'codex', mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
  }
  if (req.target === 'gemini-cli') {
    const out = writeGeminiSession({
      agentDir: req.agentDir ?? defaultAgentDir('gemini-cli'),
      workingDir: req.workingDir,
      transcript,
    });
    return { target: 'gemini-cli', mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
  }
  if (req.target === 'qwen-code') {
    const out = writeQwenSession({
      agentDir: req.agentDir ?? defaultAgentDir('qwen-code'),
      workingDir: req.workingDir,
      transcript,
    });
    return { target: 'qwen-code', mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
  }
  const out = writeJsonlSession({
    target: req.target,
    agentDir: req.agentDir ?? defaultAgentDir(req.target),
    workingDir: req.workingDir,
    transcript,
  });
  return { target: req.target, mode, sessionId: out.sessionId, location: out.file, messages: out.messages, skippedMedia: out.skippedMedia, compression };
}

/** A refusal the route can turn into an HTTP status + message. */
export class HandoffError extends Error {
  readonly code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

export interface JsonlExportRequest {
  sessionId: string;
  target: JsonlExportTarget;
  /** Embedded as the session `cwd`; defaults to the gateway's own cwd. */
  workingDir?: string;
  /** `fork` (default) keeps every part verbatim; see the mode table above. */
  mode?: HandoffMode;
  /** `compact` only: the model ref the operator picked to write the summary. */
  model?: string;
  /** `compact` only: the gateway call seam. */
  summarize?: HandoffSummarizer;
}

export interface JsonlExportResult {
  fileName: string;
  body: string;
  messages: number;
  skippedMedia: string[];
  compression: HandoffCompression | null;
}

/**
 * Render a session as the target client's session JSONL a migration would
 * write and hand the bytes back instead of filing them under the client's
 * home. Same snapshot gates (and the same mode preparation) as the migration
 * itself — an export of a truncated conversation would be a file the operator
 * believes is whole.
 */
export async function exportJsonlSession(store: SessionSnapshotStore, req: JsonlExportRequest): Promise<JsonlExportResult> {
  const mode = req.mode ?? 'fork';
  const { transcript, compression } = await applyHandoffMode(loadTranscript(store, req.sessionId, mode), mode, {
    model: req.model,
    summarize: req.summarize,
  });
  const workingDir = req.workingDir?.trim() || process.cwd();
  const rendered =
    req.target === 'claude'
      ? renderClaudeSession({ workingDir, transcript })
      : req.target === 'codex'
        ? await renderCodexSession({
            workingDir,
            transcript,
            modelProvider: readCodexModelProvider(defaultAgentDir('codex')),
          })
        : req.target === 'gemini-cli'
          ? renderGeminiSession({ workingDir, transcript })
          : req.target === 'qwen-code'
            ? renderQwenSession({ workingDir, transcript })
            : renderJsonlSession({ target: req.target, workingDir, transcript });
  return {
    fileName: rendered.fileName,
    body: rendered.body,
    messages: rendered.messages,
    skippedMedia: rendered.skippedMedia,
    compression,
  };
}

/** Whether a media ref is one the writers will resolve (used by the preview route). */
export function isMediaRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SNAPSHOT_MEDIA_REF_PREFIX);
}
