import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../utils/atomic-write.js';
import type { HandoffTranscript } from './transcript.js';

/**
 * Gemini CLI session writer (ADR-0039).
 *
 * Gemini CLI stores each conversation as a JSONL file under
 * `<GEMINI_DIR>/tmp/<project-slug>/chats/session-<UTC timestamp>-<shortId>.jsonl`:
 * a metadata line `{sessionId, projectHash, startTime, lastUpdated, kind}` followed
 * by one line per message (`type: 'user' | 'gemini'`, `id`, `timestamp`, `content`,
 * optional `toolCalls`). Measured against @google/gemini-cli 0.74.1 (2026-12-30):
 *   - the project directory is NOT a cwd hash: `<GEMINI_DIR>/projects.json` maps
 *     the lower-cased resolved cwd to a slug (lower-cased basename, non-alphanumeric
 *     runs collapsed to one `-`, outer `-` trimmed), and
 *     `<GEMINI_DIR>/tmp/<slug>/.project_root` + `<GEMINI_DIR>/history/<slug>/.project_root`
 *     carry the ownership marker Gemini validates before reusing the slug;
 *   - `projectHash` is sha256 of the case-preserving resolved cwd;
 *   - `gemini --resume <sessionId>` (also accepts `--resume latest` / an index)
 *     discovers the session from the chats directory alone — no index file and no
 *     sqlite state are needed;
 *   - a `gemini` line with `toolCalls` replays as `functionCall` parts (Gemini
 *     CLI injects `skip_thought_signature_validator` for historical calls) and
 *     the following `user` line's `functionResponse` parts replay as the result;
 *     `response.error` marks an error result, `response.output` a success;
 *   - a user image is an `{inlineData: {mimeType, data}}` part;
 *   - resuming a file written this way replayed the full history into the
 *     outgoing request (verified against the real CLI pointed at a local capture
 *     endpoint).
 * Thinking is dropped: the stored `thoughts` field carries Gemini's own thought
 * records and the transcript has no signed replayable form for another vendor's
 * reasoning. System prompts have no per-message slot in the file (the client
 * supplies its own) and are dropped, as claude/codex do.
 */

const PROJECT_ROOT_FILE = '.project_root';

function normalizeProjectPath(projectPath: string): string {
  const resolved = path.resolve(projectPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function slugifyProjectName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'project';
}

/** Ownership marker content Gemini expects in `<tmp|history>/<slug>/.project_root`. */
export function geminiProjectRootMarker(workingDir: string): string {
  return normalizeProjectPath(workingDir);
}

/** `projectHash` Gemini stores in the session header: sha256 of the resolved cwd (case preserved). */
export function geminiProjectHash(workingDir: string): string {
  return crypto.createHash('sha256').update(path.resolve(workingDir)).digest('hex');
}

function geminiSessionStamp(now: number): string {
  return new Date(now).toISOString().slice(0, 16).replace(/:/g, '-');
}

/** `session-<UTC minute>-<shortId>.jsonl` — Gemini CLI's session file name. */
export function geminiSessionFileName(now: number, sessionId: string): string {
  return `session-${geminiSessionStamp(now)}-${sessionId.slice(0, 8)}.jsonl`;
}

interface ProjectRegistry {
  /** The whole parsed `projects.json` object — unrelated top-level keys survive a write. */
  raw: Record<string, unknown>;
  /** The `projects` map (cwd → slug); entries this build does not recognize stay as-is. */
  projects: Record<string, unknown>;
}

function readProjectRegistry(agentDir: string): ProjectRegistry {
  const file = path.join(agentDir, 'projects.json');
  if (!fs.existsSync(file)) return { raw: {}, projects: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Never overwrite a registry we cannot read: the operator's other projects would be lost.
    throw new Error(`Could not parse Gemini CLI project registry at ${file} — fix it manually, then retry`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Gemini CLI project registry at ${file} is not a JSON object — fix it manually, then retry`);
  }
  const raw = parsed as Record<string, unknown>;
  const existing = raw.projects;
  const projects = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  return { raw, projects };
}

/** Write the registry back keeping every unrelated top-level key and project entry. */
function writeProjectRegistry(agentDir: string, registry: ProjectRegistry): void {
  writeFileAtomic(
    path.join(agentDir, 'projects.json'),
    JSON.stringify({ ...registry.raw, projects: registry.projects }, null, 2)
  );
}

function readMarkerOwner(baseDir: string, slug: string): string | null {
  const markerPath = path.join(baseDir, slug, PROJECT_ROOT_FILE);
  try {
    return fs.readFileSync(markerPath, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return '\u0000';
  }
}

/** Whether an existing slug directory may be reused for this project (missing markers are fine). */
function slugOwnershipAccepts(agentDir: string, slug: string, normalized: string): boolean {
  for (const baseDir of [path.join(agentDir, 'tmp'), path.join(agentDir, 'history')]) {
    const owner = readMarkerOwner(baseDir, slug);
    if (owner === null) continue;
    if (owner === '\u0000' || normalizeProjectPath(owner) !== normalized) return false;
  }
  return true;
}

function slugDirCollides(agentDir: string, slug: string, normalized: string): boolean {
  for (const baseDir of [path.join(agentDir, 'tmp'), path.join(agentDir, 'history')]) {
    const owner = readMarkerOwner(baseDir, slug);
    if (owner === null) continue;
    if (owner === '\u0000' || normalizeProjectPath(owner) !== normalized) return true;
  }
  return false;
}

function writeProjectMarkers(agentDir: string, slug: string, normalized: string): void {
  for (const baseDir of [path.join(agentDir, 'tmp'), path.join(agentDir, 'history')]) {
    const dir = path.join(baseDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    const markerPath = path.join(dir, PROJECT_ROOT_FILE);
    const owner = readMarkerOwner(baseDir, slug);
    if (owner === null) writeFileAtomic(markerPath, normalized);
    else if (owner === '\u0000' || normalizeProjectPath(owner) !== normalized) {
      throw new Error(`Gemini CLI project slug '${slug}' is already owned by another directory`);
    }
  }
}

/**
 * Resolve (and register when new) the Gemini CLI project slug for `workingDir`,
 * mirroring Gemini's own `ProjectRegistry`: reuse the registry mapping when its
 * ownership markers still verify, else scan the tmp/history marker files, else
 * claim `slugify(basename)` with `-1`, `-2` … on collisions.
 */
export function resolveGeminiProjectSlug(agentDir: string, workingDir: string): string {
  const normalized = normalizeProjectPath(workingDir);
  const registry = readProjectRegistry(agentDir);
  const mappedRaw = registry.projects[normalized];
  const mapped = typeof mappedRaw === 'string' && /^[a-z0-9-]+$/.test(mappedRaw) ? mappedRaw : undefined;
  if (mapped && slugOwnershipAccepts(agentDir, mapped, normalized)) {
    writeProjectMarkers(agentDir, mapped, normalized);
    return mapped;
  }
  if (mapped) delete registry.projects[normalized];

  for (const baseDir of [path.join(agentDir, 'tmp'), path.join(agentDir, 'history')]) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(baseDir);
    } catch {
      continue;
    }
    for (const candidate of entries) {
      const owner = readMarkerOwner(baseDir, candidate);
      if (owner !== null && owner !== '\u0000' && normalizeProjectPath(owner) === normalized && slugOwnershipAccepts(agentDir, candidate, normalized)) {
        registry.projects[normalized] = candidate;
        writeProjectMarkers(agentDir, candidate, normalized);
        writeProjectRegistry(agentDir, registry);
        return candidate;
      }
    }
  }

  const base = slugifyProjectName(path.basename(path.resolve(workingDir)) || 'project');
  const taken = new Set(Object.values(registry.projects).filter((v): v is string => typeof v === 'string'));
  let slug = base;
  for (let counter = 1; taken.has(slug) || slugDirCollides(agentDir, slug, normalized); counter++) {
    slug = `${base}-${counter}`;
  }
  writeProjectMarkers(agentDir, slug, normalized);
  registry.projects[normalized] = slug;
  writeProjectRegistry(agentDir, registry);
  return slug;
}

interface GeminiPart extends Record<string, unknown> {}

interface FunctionResponseRecord {
  id: string;
  name: string;
  response: Record<string, unknown>;
}

interface GeminiToolCall {
  id: string;
  name: string;
  args: unknown;
  status: 'success' | 'error';
  timestamp: string;
  result: { functionResponse: FunctionResponseRecord }[];
  resultDisplay?: string;
}

function argsObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function toolResponseOf(isError: boolean | undefined, text: string): Record<string, unknown> {
  return isError ? { error: text } : { output: text };
}

function inlineDataPart(part: { mimeType: string; data: string }): GeminiPart {
  return { inlineData: { mimeType: part.mimeType, data: part.data } };
}

export interface RenderGeminiOptions {
  /** Working directory the session is filed under (embedded in `projectHash`). */
  workingDir: string;
  transcript: HandoffTranscript;
  /** Epoch ms; defaults to now. */
  now?: number;
}

export interface RenderedGemini {
  /** `session-<UTC timestamp>-<shortId>.jsonl`. */
  fileName: string;
  sessionId: string;
  /** The complete file body (newline-terminated). */
  body: string;
  messages: number;
  skippedMedia: string[];
}

/**
 * Render one Gemini CLI session JSONL body WITHOUT touching the client
 * directory — the export route hands these bytes to the browser, and
 * `writeGeminiSession` files them under the client's project chats tree. One
 * generator serves both.
 */
export function renderGeminiSession(opts: RenderGeminiOptions): RenderedGemini {
  const now = opts.now ?? Date.now();
  const iso = new Date(now).toISOString();
  const sessionId = crypto.randomUUID();
  const model = opts.transcript.models[0] || 'gemini-2.5-flash';

  // Tool results are indexed up front: Gemini stores a tool call's result BOTH
  // on the `gemini` line (`toolCalls[].result`, what the UI renders) and as the
  // following `user` line's `functionResponse` part (what the model replays).
  const toolNames = new Map<string, string>();
  const toolResults = new Map<string, { name: string; isError: boolean; text: string; images: { mimeType: string; data: string }[] }>();
  for (const msg of opts.transcript.messages) {
    for (const part of msg.content) {
      if (part.type === 'toolCall') toolNames.set(part.id, part.name);
    }
  }
  for (const msg of opts.transcript.messages) {
    if (msg.role !== 'toolResult' || !msg.toolCallId) continue;
    const texts: string[] = [];
    const images: { mimeType: string; data: string }[] = [];
    for (const part of msg.content) {
      if (part.type === 'text') texts.push(part.text);
      else if (part.type === 'image') images.push({ mimeType: part.mimeType, data: part.data });
    }
    toolResults.set(msg.toolCallId, {
      name: msg.toolName ?? toolNames.get(msg.toolCallId) ?? 'tool',
      isError: msg.isError === true,
      text: texts.join('\n'),
      images,
    });
  }

  const records: Record<string, unknown>[] = [];
  let pendingAssistant: { text: string[]; toolCalls: GeminiToolCall[] } | null = null;

  const flushAssistant = (): void => {
    if (!pendingAssistant) return;
    const text = pendingAssistant.text.filter(Boolean).join('\n');
    const toolCalls = pendingAssistant.toolCalls;
    pendingAssistant = null;
    if (!text && !toolCalls.length) return;
    const record: Record<string, unknown> = {
      id: crypto.randomUUID(),
      timestamp: iso,
      type: 'gemini',
      content: text,
      thoughts: [],
      model,
    };
    if (toolCalls.length) record.toolCalls = toolCalls;
    records.push(record);
  };

  const pushAssistant = (text: string[], toolCalls: GeminiToolCall[]): void => {
    if (!pendingAssistant) pendingAssistant = { text: [], toolCalls: [] };
    pendingAssistant.text.push(...text);
    pendingAssistant.toolCalls.push(...toolCalls);
  };

  for (const msg of opts.transcript.messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      const parts: GeminiPart[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') {
          if (part.text) parts.push({ text: part.text });
        } else if (part.type === 'image') {
          parts.push(inlineDataPart(part));
        }
      }
      if (!parts.length) continue;
      flushAssistant();
      records.push({ id: crypto.randomUUID(), timestamp: iso, type: 'user', content: parts });
      continue;
    }
    if (msg.role === 'assistant') {
      const texts: string[] = [];
      const calls: GeminiToolCall[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') {
          if (part.text) texts.push(part.text);
        } else if (part.type === 'toolCall') {
          const result = toolResults.get(part.id);
          const toolCall: GeminiToolCall = {
            id: part.id,
            name: part.name,
            args: argsObject(part.arguments),
            status: result?.isError ? 'error' : 'success',
            timestamp: iso,
            result: result
              ? [
                  {
                    functionResponse: {
                      id: part.id,
                      name: result.name,
                      response: toolResponseOf(result.isError, result.text),
                    },
                  },
                ]
              : [],
          };
          if (result?.text) toolCall.resultDisplay = result.text;
          calls.push(toolCall);
        }
      }
      if (texts.length || calls.length) pushAssistant(texts, calls);
      continue;
    }
    if (msg.role === 'toolResult') {
      if (!msg.toolCallId) continue;
      const result = toolResults.get(msg.toolCallId);
      const name = msg.toolName ?? result?.name ?? toolNames.get(msg.toolCallId) ?? 'tool';
      const texts: string[] = [];
      const images: { mimeType: string; data: string }[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') texts.push(part.text);
        else if (part.type === 'image') images.push({ mimeType: part.mimeType, data: part.data });
      }
      const content: GeminiPart[] = [
        {
          functionResponse: {
            id: msg.toolCallId,
            name,
            response: toolResponseOf(msg.isError === true, texts.join('\n')),
          },
        },
        ...images.map(inlineDataPart),
      ];
      flushAssistant();
      records.push({ id: crypto.randomUUID(), timestamp: iso, type: 'user', content });
    }
  }
  flushAssistant();

  const header = {
    sessionId,
    projectHash: geminiProjectHash(opts.workingDir),
    startTime: iso,
    lastUpdated: iso,
    kind: 'main',
  };
  const body = [header, ...records].map((l) => JSON.stringify(l)).join('\n') + '\n';
  return {
    fileName: geminiSessionFileName(now, sessionId),
    sessionId,
    body,
    messages: records.length,
    skippedMedia: opts.transcript.unresolvedMedia,
  };
}

export interface WriteGeminiOptions extends RenderGeminiOptions {
  /** Gemini dir (`~/.gemini`); the writer files under `<agentDir>/tmp/`. */
  agentDir: string;
}

export interface WriteGeminiResult {
  file: string;
  sessionId: string;
  messages: number;
  skippedMedia: string[];
}

/** Write one session under `<agentDir>/tmp/<project-slug>/chats/`. */
export function writeGeminiSession(opts: WriteGeminiOptions): WriteGeminiResult {
  const now = opts.now ?? Date.now();
  const rendered = renderGeminiSession({ ...opts, now });
  const slug = resolveGeminiProjectSlug(opts.agentDir, opts.workingDir);
  const chatsDir = path.join(opts.agentDir, 'tmp', slug, 'chats');
  // Mirror Gemini's collision suffix (`session-<stamp>-1-<shortId>.jsonl`) so
  // two sessions created in the same minute never overwrite each other.
  let fileName = rendered.fileName;
  const shortId = rendered.sessionId.slice(0, 8);
  const stamp = geminiSessionStamp(now);
  let collision = 1;
  while (fs.existsSync(path.join(chatsDir, fileName))) {
    fileName = `session-${stamp}-${collision++}-${shortId}.jsonl`;
  }
  const file = path.join(chatsDir, fileName);
  writeFileAtomic(file, rendered.body);
  return { file, sessionId: rendered.sessionId, messages: rendered.messages, skippedMedia: rendered.skippedMedia };
}
