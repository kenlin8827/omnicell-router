import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalResponse } from '../../src/ir/types.js';
import { SessionSnapshotStore } from '../../src/snapshot/store.js';
import { snapshotRequestViewOf } from '../../src/snapshot/view.js';
import { buildMessageTree } from '../../src/snapshot/tree.js';
import { buildHandoffTranscript } from '../../src/snapshot/handoff/transcript.js';
import type { HandoffTranscript } from '../../src/snapshot/handoff/transcript.js';
import { compressTranscript } from '../../src/snapshot/handoff/compress.js';
import { sessionDirSlug, writeJsonlSession } from '../../src/snapshot/handoff/jsonl-writer.js';
import { claudeProjectSlug, writeClaudeSession } from '../../src/snapshot/handoff/claude-writer.js';
import { CODEX_VERIFIED_CLI_VERSION, codexRolloutLocation, readCodexModelProvider, writeCodexSession } from '../../src/snapshot/handoff/codex-writer.js';
import {
  geminiProjectHash,
  geminiProjectRootMarker,
  geminiSessionFileName,
  writeGeminiSession,
} from '../../src/snapshot/handoff/gemini-writer.js';
import { writeOpencodeSession } from '../../src/snapshot/handoff/opencode-writer.js';
import { qwenProjectSlug, writeQwenSession } from '../../src/snapshot/handoff/qwen-writer.js';
import { exportJsonlSession, migrateSession, HandoffError, type HandoffCompression } from '../../src/snapshot/handoff/index.js';
import type { SnapshotTurn } from '../../src/snapshot/types.js';

/**
 * Conversation handoff + message tree (ADR-0039).
 *
 * Pins the decisions that are silent when broken:
 *  - a LINEAR conversation derives one root and a spine of commits;
 *  - a BRANCH (a turn whose history is not an extension of the previous one)
 *    is detected and marked, never silently spliced into one transcript;
 *  - pi/omp get a valid JSONL tree (parent chain intact, title line only for omp,
 *    model_change spelled per target) and the file path follows the client's own
 *    directory slug;
 *  - opencode gets the export/import JSON shape with freshly minted ids;
 *  - migration refuses an incomplete transcript and writes nothing partial.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-handoff-'));
afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows may hold handles */
    }
  }
});

let n = 0;
const newStore = (): SessionSnapshotStore =>
  new SessionSnapshotStore({ enabled: true, dir: path.join(sandbox, `s${n++}`) });

const resp = (text: string): CanonicalResponse => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text }] }],
  usage: { inputTokens: 1, outputTokens: 1 },
});

/** A linear 3-turn conversation: user, assistant, user(+prev), assistant... */
async function seedLinear(store: SessionSnapshotStore, sessionId = 'sess_lin'): Promise<void> {
  const u1 = { type: 'message', role: 'user', content: [{ type: 'text', text: 'first question' }] } as const;
  const a1 = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } as const;
  const u2 = { type: 'message', role: 'user', content: [{ type: 'text', text: 'second question' }] } as const;

  store.recordTurn({
    sessionId,
    turnIndex: 1,
    requestId: 'r1',
    ts: 1000,
    servedModel: 'anthropic/claude-x',
    request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [u1] }),
    response: resp('first answer'),
  });
  store.recordTurn({
    sessionId,
    turnIndex: 2,
    requestId: 'r2',
    ts: 2000,
    servedModel: 'anthropic/claude-x',
    request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [u1, a1, u2] }),
    response: resp('second answer'),
  });
  await store.flush();
}

describe('message tree derivation', () => {
  it('linear conversation: one root, commits extend each other', async () => {
    const store = newStore();
    await seedLinear(store);
    const snap = store.read('sess_lin')!;
    const tree = buildMessageTree('sess_lin', snap.turns);
    expect(tree.branched).toBe(false);
    expect(tree.roots.length).toBe(1);
    expect(tree.commits.every((c, i) => i === 0 || c.extendsPrevious)).toBe(true);
    // A chained parent relation exists for every non-root node.
    const nonRoot = Object.values(tree.nodes).filter((x) => x.parentId !== null);
    expect(nonRoot.length).toBeGreaterThan(0);
  });

  it('a divergent history is flagged as a branch, not spliced', async () => {
    const store = newStore();
    const u1 = { type: 'message', role: 'user', content: [{ type: 'text', text: 'q' }] } as const;
    const a1 = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'a' }] } as const;
    store.recordTurn({
      sessionId: 'sess_br',
      turnIndex: 1,
      requestId: 'b1',
      ts: 1000,
      servedModel: 'm',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [u1] }),
      response: resp('a'),
    });
    // Second record keeps a DIFFERENT root (does not extend the first chain).
    const alt = { type: 'message', role: 'user', content: [{ type: 'text', text: 'other root' }] } as const;
    store.recordTurn({
      sessionId: 'sess_br',
      turnIndex: 2,
      requestId: 'b2',
      ts: 2000,
      servedModel: 'm',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [alt] }),
      response: resp('b'),
    });
    await store.flush();
    const tree = buildMessageTree('sess_br', store.read('sess_br')!.turns);
    expect(tree.branched).toBe(true);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.roots.length).toBeGreaterThan(1);
  });
});

describe('jsonl writer (pi / omp)', () => {
  it('pi: no title line, provider/modelId model_change, chained parentIds', async () => {
    const store = newStore();
    await seedLinear(store);
    const snap = store.read('sess_lin')!;
    const transcript = buildHandoffTranscript(snap.turns, () => null);
    const agentDir = path.join(sandbox, 'pi-agent');
    const out = writeJsonlSession({ target: 'pi', agentDir, workingDir: 'D:\\OpenHub\\omnicell-router', transcript });
    const lines = fs.readFileSync(out.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0].type).toBe('session');
    expect(lines[0].id).toBe(out.sessionId);
    const mc = lines.find((l) => l.type === 'model_change');
    expect(mc.provider).toBe('anthropic');
    expect(mc.modelId).toBe('claude-x');
    // Parent chain: every node after the session header has a parentId.
    for (const node of lines.filter((l) => l.type === 'message')) {
      expect(typeof node.parentId).toBe('string');
    }
    // pi's footer stats dereference `usage.cost.total` unconditionally on every
    // resumed assistant message — an assistant node without `cost` crashes the
    // TUI on resume (`Cannot read properties of undefined (reading 'total')`).
    for (const node of lines.filter((l) => l.type === 'message' && l.message.role === 'assistant')) {
      expect(node.message.usage.cost.total).toBe(0);
      expect(typeof node.message.usage.totalTokens).toBe('number');
    }
    // File lands under the client's own slug directory.
    expect(out.file).toContain(sessionDirSlug('D:\\OpenHub\\omnicell-router'));
  });

  it('omp: title header present, single-string model_change', async () => {
    const store = newStore();
    await seedLinear(store);
    const snap = store.read('sess_lin')!;
    const transcript = buildHandoffTranscript(snap.turns, () => null);
    const out = writeJsonlSession({
      target: 'omp',
      agentDir: path.join(sandbox, 'omp-agent'),
      workingDir: 'D:\\OpenHub\\omnicell-router',
      transcript,
    });
    const lines = fs.readFileSync(out.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0].type).toBe('title');
    expect(lines[1].type).toBe('session');
    const mc = lines.find((l) => l.type === 'model_change');
    expect(mc.model).toBe('anthropic/claude-x');
    // Same shared writer as pi: the footer stats sum `usage.cost.total`
    // unconditionally, so every assistant node must carry the zeroed cost block.
    for (const node of lines.filter((l) => l.type === 'message' && l.message.role === 'assistant')) {
      expect(node.message.usage.cost.total).toBe(0);
    }
  });

  it('slug matches the clients own directory naming (measured on real pi/omp trees)', () => {
    // Observed on disk: `C:\Users\kings\.pi\agent\sessions\--C--WINDOWS-system32--`.
    // Both `:` and `\` become ONE `-`; the leading `--` is the path-less root
    // prefix, not an escape of the colon.
    expect(sessionDirSlug('D:\\OpenHub\\omnicell-router')).toBe('--D--OpenHub-omnicell-router--');
    expect(sessionDirSlug('C:\\WINDOWS\\system32')).toBe('--C--WINDOWS-system32--');
  });
});

describe('opencode writer (via injected runner)', () => {
  it('emits the export shape the importer requires (projectID + location) with fresh ids', async () => {
    const store = newStore();
    await seedLinear(store);
    let captured: { file: string; payload: any } | null = null;
    const result = await migrateSession(store, {
      sessionId: 'sess_lin',
      target: 'opencode',
      workingDir: path.join(sandbox, 'oc-proj'),
      run: (args) => {
        const file = args[2]!;
        captured = { file, payload: JSON.parse(fs.readFileSync(file, 'utf8')) };
        return { code: 0, stdout: `Imported session: ${captured.payload.info.id}`, stderr: '' };
      },
    });
    expect(result.target).toBe('opencode');
    expect(result.messages).toBeGreaterThan(0);
    expect(captured).not.toBeNull();
    const payload = captured!.payload;
    expect(payload.info.id.startsWith('ses_')).toBe(true);
    // The importer 400s without these two; projectID is derived from the dir.
    expect(typeof payload.info.projectID).toBe('string');
    expect(payload.info.projectID.length).toBe(40);
    expect(payload.info.location.directory).toBe(path.resolve(path.join(sandbox, 'oc-proj')));
    for (const m of payload.messages) {
      expect(typeof m.id).toBe('string');
      expect(m.id.startsWith('msg_')).toBe(true);
    }
    expect(payload.messages.some((m: any) => m.type === 'user')).toBe(true);
    expect(payload.messages.some((m: any) => m.type === 'assistant')).toBe(true);
  });

  it('errors surface verbatim when the import is refused', async () => {
    const store = newStore();
    await seedLinear(store);
    let threw: unknown = null;
    try {
      await migrateSession(store, {
        sessionId: 'sess_lin',
        target: 'opencode',
        workingDir: path.join(sandbox, 'oc-proj2'),
        run: () => ({ code: 1, stdout: '', stderr: 'Failed to import session: Bad Request' }),
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(Error);
    expect((threw as Error).message).toContain('Bad Request');
  });

  it('a tool part carries the `time` key the import schema requires', () => {
    // The import schema REQUIRES `time` on every tool part: omitting it 400s
    // with `Missing key at ["messages"][N]["content"][I]["time"]` (measured on
    // opencode v2.4.3). Text-only transcripts never produce a tool part, so
    // this needs its own transcript — the shared seed above cannot catch it.
    let captured: any = null;
    const transcript: HandoffTranscript = {
      title: 'tool turn',
      models: ['anthropic/claude-x'],
      unresolvedMedia: [],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read it' }], ts: 1 },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call_t1', name: 'read_file', arguments: { path: 'a' } }], ts: 1 },
        {
          role: 'toolResult',
          content: [{ type: 'text', text: 'contents' }],
          toolCallId: 'call_t1',
          isError: false,
          ts: 1,
        },
      ],
    };
    writeOpencodeSession({
      shareDir: path.join(sandbox, 'oc-share'),
      workingDir: path.join(sandbox, 'oc-proj3'),
      transcript,
      run: (args) => {
        captured = JSON.parse(fs.readFileSync(args[2]!, 'utf8'));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    const tool = captured.messages
      .filter((m: any) => m.type === 'assistant')
      .flatMap((m: any) => m.content)
      .find((p: any) => p.type === 'tool');
    expect(tool).toBeTruthy();
    expect(typeof tool.time).toBe('object');
    expect(typeof tool.time.created).toBe('number');
    // The recorded result still folds into the same part.
    expect(tool.state.content[0].text).toBe('contents');
  });

  it('user images ride in files[] with the native inline shape; assistant images are dropped', () => {
    // v2.4.3 measures: a user attachment is `{data, mime, source:{type:'inline'},
    // name}` (from a native `--file` export), and the assistant content union is
    // `text | reasoning | tool` only — an assistant image has no representation.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    let captured: any = null;
    const transcript: HandoffTranscript = {
      title: 'image turn',
      models: ['anthropic/claude-x'],
      unresolvedMedia: [],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see this' },
            { type: 'image', data: png, mimeType: 'image/png' },
          ],
          ts: 1,
        },
        { role: 'assistant', content: [{ type: 'image', data: png, mimeType: 'image/png' }], ts: 1 },
      ],
    };
    writeOpencodeSession({
      shareDir: path.join(sandbox, 'oc-share2'),
      workingDir: path.join(sandbox, 'oc-proj4'),
      transcript,
      run: (args) => {
        captured = JSON.parse(fs.readFileSync(args[2]!, 'utf8'));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    const user = captured.messages.find((m: any) => m.type === 'user');
    expect(user.files.length).toBe(1);
    expect(user.files[0].data).toBe(png);
    expect(user.files[0].mime).toBe('image/png');
    expect(user.files[0].source).toEqual({ type: 'inline' });
    expect(user.files[0].name).toBe('image-1.png');
    // The image-only assistant turn produces no content and is not emitted.
    const assistants = captured.messages.filter((m: any) => m.type === 'assistant');
    expect(assistants.every((m: any) => m.content.every((p: any) => p.type !== 'file'))).toBe(true);
  });
});

type JsonLine = Record<string, unknown>;
const parseJsonl = (text: string): JsonLine[] => text.trim().split('\n').map((l) => JSON.parse(l) as JsonLine);
const messageOf = (line: JsonLine): Record<string, unknown> => line.message as Record<string, unknown>;
const contentOf = (line: JsonLine): JsonLine[] => messageOf(line).content as JsonLine[];

const codexNow = new Date(2026, 11, 30, 10, 0, 0).getTime();
const geminiNow = Date.UTC(2026, 11, 30, 10, 0, 0);

describe('claude writer', () => {
  it('files under the Claude projects slug with a chained uuid/parentUuid tree', async () => {
    const store = newStore();
    await seedLinear(store);
    const transcript = buildHandoffTranscript(store.read('sess_lin')!.turns, () => null);
    const agentDir = path.join(sandbox, 'claude-home');
    const out = writeClaudeSession({ agentDir, workingDir: 'D:\\OpenHub\\omnicell-router', transcript });
    expect(out.file).toBe(path.join(agentDir, 'projects', 'D--OpenHub-omnicell-router', `${out.sessionId}.jsonl`));
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0]!.parentUuid).toBeNull();
    expect(lines[0]!.sessionId).toBe(out.sessionId);
    expect(lines[0]!.cwd).toBe('D:\\OpenHub\\omnicell-router');
    expect(lines[0]!.type).toBe('user');
    expect(messageOf(lines[0]!).content).toBe('first question');
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.parentUuid).toBe(lines[i - 1]!.uuid);
    const assistant = lines.find((l) => l.type === 'assistant')!;
    expect(contentOf(assistant)[0]).toEqual({ type: 'text', text: 'first answer' });
    expect(messageOf(assistant).model).toBe('anthropic/claude-x');
    expect(out.messages).toBe(lines.length);
  });

  it('slug matches measured Claude projects directories', () => {
    expect(claudeProjectSlug('D:\\OpenHub\\omnicell-router')).toBe('D--OpenHub-omnicell-router');
    expect(claudeProjectSlug('C:\\Users\\kings\\.mirasim\\assistants')).toBe('C--Users-kings--mirasim-assistants');
  });

  it('maps tool_use/tool_result and user images; drops system and unsigned thinking', () => {
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['anthropic/claude-x'],
      unresolvedMedia: [],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }], ts: 1 },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 2,
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'calling' },
            { type: 'toolCall', id: 'call_1', name: 'search', arguments: { q: 'x' } },
          ],
          ts: 3,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'search',
          isError: true,
          content: [
            { type: 'text', text: 'found' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 4,
        },
      ],
    };
    const agentDir = path.join(sandbox, 'claude-blocks');
    const out = writeClaudeSession({ agentDir, workingDir: sandbox, transcript });
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    expect(lines.map((l) => l.type)).toEqual(['user', 'assistant', 'user']);
    const userContent = contentOf(lines[0]!);
    expect(userContent[0]).toEqual({ type: 'text', text: 'look' });
    expect(userContent[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
    });
    const assistantContent = contentOf(lines[1]!);
    expect(assistantContent.some((b) => b.type === 'thinking')).toBe(false);
    expect(assistantContent).toContainEqual({ type: 'tool_use', id: 'call_1', name: 'search', input: { q: 'x' } });
    expect(messageOf(lines[1]!).stop_reason).toBe('tool_use');
    const toolResult = contentOf(lines[2]!)[0]!;
    expect(toolResult.type).toBe('tool_result');
    expect(toolResult.tool_use_id).toBe('call_1');
    expect(toolResult.is_error).toBe(true);
    const toolBlocks = toolResult.content as JsonLine[];
    expect(toolBlocks[0]).toEqual({ type: 'text', text: 'found' });
    expect(toolBlocks[1]!.type).toBe('image');
  });
});

describe('codex writer', () => {
  it('writes a rollout under local date segments with the verified session_meta', async () => {
    const store = newStore();
    await seedLinear(store);
    const transcript = buildHandoffTranscript(store.read('sess_lin')!.turns, () => null);
    const agentDir = path.join(sandbox, 'codex-home');
    const out = await writeCodexSession({
      agentDir,
      workingDir: 'D:\\OpenHub\\omnicell-router',
      transcript,
      now: codexNow,
      modelProvider: 'openai',
      cliVersion: '0.166.0',
    });
    expect(out.file).toBe(
      path.join(agentDir, 'sessions', '2026', '12', '30', `rollout-2026-12-30T10-00-00-${out.sessionId}.jsonl`)
    );
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    expect(lines[0]!.type).toBe('session_meta');
    expect(lines[0]!.payload).toEqual({
      id: out.sessionId,
      timestamp: new Date(codexNow).toISOString(),
      cwd: 'D:\\OpenHub\\omnicell-router',
      originator: 'codex-tui',
      cli_version: '0.166.0',
      source: 'cli',
      thread_source: 'user',
      model_provider: 'openai',
    });
    const items = lines.filter((l) => l.type === 'response_item').map((l) => l.payload as JsonLine);
    expect(items[0]).toEqual({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first question' }] });
    expect(items.some((p) => p.type === 'message' && p.role === 'assistant')).toBe(true);
    expect(lines.some((l) => l.type === 'event_msg' && (l.payload as JsonLine).type === 'user_message')).toBe(true);
  });

  it('maps developer messages, function calls, tool outputs with images and drops thinking', async () => {
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['m'],
      unresolvedMedia: [],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'be brief' }], ts: 1 },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 2,
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'calling' },
            { type: 'toolCall', id: 'call_1', name: 'search', arguments: { q: 'x' } },
          ],
          ts: 3,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'search',
          isError: false,
          content: [
            { type: 'text', text: 'found' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 4,
        },
      ],
    };
    const agentDir = path.join(sandbox, 'codex-blocks');
    const out = await writeCodexSession({
      agentDir,
      workingDir: sandbox,
      transcript,
      now: codexNow,
      modelProvider: 'capture',
      cliVersion: '0.166.0',
    });
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    const items = lines.filter((l) => l.type === 'response_item').map((l) => l.payload as JsonLine);
    expect(items[0]).toEqual({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'be brief' }] });
    expect(items[1]).toEqual({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'look' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
      ],
    });
    expect(items[2]!.type).toBe('message');
    expect(items[2]!.phase).toBe('commentary');
    expect(items[2]!.content).toEqual([{ type: 'output_text', text: 'calling' }]);
    expect(items[3]!.type).toBe('function_call');
    expect(items[3]!.name).toBe('search');
    expect(items[3]!.call_id).toBe('call_1');
    expect(JSON.parse(items[3]!.arguments as string)).toEqual({ q: 'x' });
    expect(items[4]!.type).toBe('function_call_output');
    expect(items[4]!.call_id).toBe('call_1');
    expect(items[4]!.output).toEqual([
      { type: 'input_text', text: 'found' },
      { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
    ]);
    expect(items.some((p) => p.type === 'reasoning')).toBe(false);
  });

  it('reads the top-level model_provider from config.toml and defaults to openai', () => {
    const dir = path.join(sandbox, 'codex-config');
    fs.mkdirSync(dir, { recursive: true });
    expect(readCodexModelProvider(dir)).toBe('openai');
    fs.writeFileSync(
      path.join(dir, 'config.toml'),
      'model = "m"\nmodel_provider = "capture"\n\n[model_providers.capture]\nbase_url = "http://x"\n'
    );
    expect(readCodexModelProvider(dir)).toBe('capture');
    fs.writeFileSync(path.join(dir, 'config.toml'), '[model_providers.capture]\nmodel_provider = "nested"\n');
    expect(readCodexModelProvider(dir)).toBe('openai');
  });

  it('derives the local-time rollout name and exposes the verified CLI fallback version', () => {
    expect(codexRolloutLocation(new Date(2026, 0, 2, 3, 4, 5).getTime(), 'abc')).toEqual({
      dirSegments: ['2026', '01', '02'],
      fileName: 'rollout-2026-01-02T03-04-05-abc.jsonl',
    });
    expect(CODEX_VERIFIED_CLI_VERSION).toBe('0.166.0');
  });
});

describe('gemini writer', () => {
  it('files under the registered project slug with the metadata header and resume-ready lines', async () => {
    const store = newStore();
    await seedLinear(store);
    const transcript = buildHandoffTranscript(store.read('sess_lin')!.turns, () => null);
    const agentDir = path.join(sandbox, 'gemini-home');
    const workingDir = path.join(sandbox, 'gemini-ws');
    const out = writeGeminiSession({ agentDir, workingDir, transcript, now: geminiNow });
    const normalized = geminiProjectRootMarker(workingDir);
    expect(out.file).toBe(
      path.join(agentDir, 'tmp', 'gemini-ws', 'chats', `session-2026-12-30T10-00-${out.sessionId.slice(0, 8)}.jsonl`)
    );
    expect(fs.readFileSync(path.join(agentDir, 'tmp', 'gemini-ws', '.project_root'), 'utf8')).toBe(normalized);
    expect(fs.readFileSync(path.join(agentDir, 'history', 'gemini-ws', '.project_root'), 'utf8')).toBe(normalized);
    const registry = JSON.parse(fs.readFileSync(path.join(agentDir, 'projects.json'), 'utf8')) as {
      projects: Record<string, string>;
    };
    expect(registry.projects[normalized]).toBe('gemini-ws');
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    expect(lines[0]).toEqual({
      sessionId: out.sessionId,
      projectHash: crypto.createHash('sha256').update(path.resolve(workingDir)).digest('hex'),
      startTime: '2026-12-30T10:00:00.000Z',
      lastUpdated: '2026-12-30T10:00:00.000Z',
      kind: 'main',
    });
    expect(lines.slice(1).map((l) => l.type)).toEqual(['user', 'gemini', 'user', 'gemini']);
    expect(lines[1]!.content).toEqual([{ text: 'first question' }]);
    expect(lines[2]!.content).toBe('first answer');
    expect(out.messages).toBe(lines.length - 1);
  });

  it('maps tool calls and function responses, inline images, and drops system/thinking', () => {
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['gemini-2.5-flash'],
      unresolvedMedia: [],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }], ts: 1 },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 2,
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'calling' },
            { type: 'toolCall', id: 'call_1', name: 'search', arguments: { q: 'x' } },
          ],
          ts: 3,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'search',
          isError: true,
          content: [
            { type: 'text', text: 'found' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 4,
        },
      ],
    };
    const agentDir = path.join(sandbox, 'gemini-blocks');
    const out = writeGeminiSession({
      agentDir,
      workingDir: path.join(sandbox, 'gemini-blocks-ws'),
      transcript,
      now: geminiNow,
    });
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    expect(lines.slice(1).map((l) => l.type)).toEqual(['user', 'gemini', 'user']);
    expect(lines[1]!.content).toEqual([
      { text: 'look' },
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);
    const geminiLine = lines[2]!;
    expect(geminiLine.content).toBe('calling');
    expect(geminiLine.thoughts).toEqual([]);
    const calls = geminiLine.toolCalls as JsonLine[];
    expect(calls[0]!.id).toBe('call_1');
    expect(calls[0]!.name).toBe('search');
    expect(calls[0]!.args).toEqual({ q: 'x' });
    expect(calls[0]!.status).toBe('error');
    expect(calls[0]!.result).toEqual([
      { functionResponse: { id: 'call_1', name: 'search', response: { error: 'found' } } },
    ]);
    expect(lines[3]!.content).toEqual([
      { functionResponse: { id: 'call_1', name: 'search', response: { error: 'found' } } },
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);
  });

  it('reuses a registered slug and claims a suffixed slug for a different project with the same basename', () => {
    const agentDir = path.join(sandbox, 'gemini-slugs');
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['m'],
      unresolvedMedia: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], ts: 1 }],
    };
    const projectA = path.join(sandbox, 'one', 'repo');
    const projectB = path.join(sandbox, 'two', 'repo');
    const first = writeGeminiSession({ agentDir, workingDir: projectA, transcript, now: geminiNow });
    const again = writeGeminiSession({ agentDir, workingDir: projectA, transcript, now: geminiNow });
    const other = writeGeminiSession({ agentDir, workingDir: projectB, transcript, now: geminiNow });
    const slugOf = (file: string): string => path.basename(path.dirname(path.dirname(file)));
    expect(slugOf(first.file)).toBe('repo');
    expect(slugOf(again.file)).toBe('repo');
    expect(slugOf(other.file)).toBe('repo-1');
    const registry = JSON.parse(fs.readFileSync(path.join(agentDir, 'projects.json'), 'utf8')) as {
      projects: Record<string, string>;
    };
    expect(registry.projects[geminiProjectRootMarker(projectA)]).toBe('repo');
    expect(registry.projects[geminiProjectRootMarker(projectB)]).toBe('repo-1');
  });

  it('merges projects.json instead of replacing it: unrelated keys and unknown entries survive', () => {
    const agentDir = path.join(sandbox, 'gemini-preserve');
    fs.mkdirSync(agentDir, { recursive: true });
    const workingDir = path.join(sandbox, 'gemini-preserve-ws');
    const normalized = geminiProjectRootMarker(workingDir);
    fs.writeFileSync(
      path.join(agentDir, 'projects.json'),
      JSON.stringify({
        settings: { keep: true },
        projects: {
          'c:/other/project': 'other',
          [normalized]: { unknown: 'shape' },
          'c:/legacy/project': 'legacy-slug',
        },
      }),
      'utf8'
    );
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['m'],
      unresolvedMedia: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], ts: 1 }],
    };
    writeGeminiSession({ agentDir, workingDir, transcript, now: geminiNow });
    const registry = JSON.parse(fs.readFileSync(path.join(agentDir, 'projects.json'), 'utf8')) as {
      settings: Record<string, unknown>;
      projects: Record<string, unknown>;
    };
    expect(registry.settings).toEqual({ keep: true });
    expect(registry.projects['c:/other/project']).toBe('other');
    expect(registry.projects['c:/legacy/project']).toBe('legacy-slug');
    expect(registry.projects[normalized]).toBe('gemini-preserve-ws');
  });

  it('refuses to overwrite an unparseable projects.json', () => {
    const agentDir = path.join(sandbox, 'gemini-broken');
    fs.mkdirSync(agentDir, { recursive: true });
    const registryPath = path.join(agentDir, 'projects.json');
    fs.writeFileSync(registryPath, '{ not json', 'utf8');
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['m'],
      unresolvedMedia: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], ts: 1 }],
    };
    expect(() =>
      writeGeminiSession({
        agentDir,
        workingDir: path.join(sandbox, 'gemini-broken-ws'),
        transcript,
        now: geminiNow,
      })
    ).toThrow(/Could not parse Gemini CLI project registry/);
    expect(fs.readFileSync(registryPath, 'utf8')).toBe('{ not json');
  });

  it('derives the UTC session file name and sha256 project hash', () => {
    expect(geminiSessionFileName(geminiNow, 'abc12345-0000-4000-8000-000000000000')).toBe(
      'session-2026-12-30T10-00-abc12345.jsonl'
    );
    expect(geminiProjectHash(sandbox)).toBe(crypto.createHash('sha256').update(path.resolve(sandbox)).digest('hex'));
  });
});

describe('qwen writer', () => {
  const qwenNow = Date.UTC(2026, 11, 30, 10, 0, 0);

  it('files under the Qwen project slug with metadata, active-leaf records and resume-ready lines', async () => {
    const store = newStore();
    await seedLinear(store);
    const transcript = buildHandoffTranscript(store.read('sess_lin')!.turns, () => null);
    const agentDir = path.join(sandbox, 'qwen-home');
    const workingDir = path.join(sandbox, 'qwen-ws');
    const out = writeQwenSession({ agentDir, workingDir, transcript, now: qwenNow });
    expect(out.file).toBe(path.join(agentDir, 'projects', qwenProjectSlug(workingDir), `${out.sessionId}.jsonl`));
    expect(fs.existsSync(out.file)).toBe(true);
    const raw = fs.readFileSync(out.file, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const lines = parseJsonl(raw);
    expect(lines.slice(0, 3).map((l) => l.type)).toEqual(['workspace-directories', 'runtime-config', 'worktree-state']);
    expect(lines[0]!.sessionId).toBe(out.sessionId);
    expect(lines[1]!.model).toBe('anthropic/claude-x');
    expect(lines.filter((l) => l.type === 'user' || l.type === 'assistant').map((l) => l.type)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(out.messages).toBe(4);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.type !== 'user' && line.type !== 'assistant') continue;
      const leaf = lines[i + 1]!;
      expect(leaf.type).toBe('active-leaf');
      expect(leaf.leafUuid).toBe(line.uuid);
      expect(leaf.explicit).toBe(false);
    }
    const firstUser = lines[3]!;
    expect(String(firstUser.uuid).startsWith('user:')).toBe(true);
    expect(firstUser.parentUuid).toBeNull();
    expect(firstUser.timestamp).toBe('2026-12-30T10:00:00.000Z');
    expect(firstUser.cwd).toBe(path.resolve(workingDir));
    expect(firstUser.message).toEqual({ role: 'user', content: 'first question' });
    const firstAssistant = lines[5]!;
    expect(firstAssistant.type).toBe('assistant');
    expect(firstAssistant.parentUuid).toBe(firstUser.uuid);
    const a1 = firstAssistant.message as JsonLine;
    expect(a1.content).toEqual([{ type: 'text', text: 'first answer', citations: null }]);
    expect(a1.stop_reason).toBe('end_turn');
    expect(lines.slice(-2).map((l) => l.type)).toEqual(['last-prompt', 'ai-title']);
    expect(lines[lines.length - 1]!.aiTitle).toBe('first question');
  });

  it('maps tool calls, tool results, images and thinking, dropping system prompts', () => {
    const transcript: HandoffTranscript = {
      title: 't',
      models: ['m'],
      unresolvedMedia: [],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }], ts: 1 },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 2,
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'text', text: 'calling' },
            { type: 'toolCall', id: 'call_1', name: 'search', arguments: { q: 'x' } },
          ],
          ts: 3,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'search',
          isError: true,
          content: [
            { type: 'text', text: 'found' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
          ts: 4,
        },
      ],
    };
    const agentDir = path.join(sandbox, 'qwen-blocks');
    const out = writeQwenSession({
      agentDir,
      workingDir: path.join(sandbox, 'qwen-blocks-ws'),
      transcript,
      now: qwenNow,
    });
    const lines = parseJsonl(fs.readFileSync(out.file, 'utf8'));
    const userLines = lines.filter((l) => l.type === 'user');
    const assistantLines = lines.filter((l) => l.type === 'assistant');
    expect(out.messages).toBe(3);
    expect(userLines).toHaveLength(2);
    expect(assistantLines).toHaveLength(1);
    expect(userLines[0]!.message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    });
    const assistantMessage = assistantLines[0]!.message as JsonLine;
    expect(assistantMessage.stop_reason).toBe('tool_use');
    expect(assistantMessage.content).toEqual([
      { type: 'thinking', thinking: 'hmm', signature: '' },
      { type: 'text', text: 'calling', citations: null },
      { type: 'tool_use', id: 'call_1', name: 'search', input: { q: 'x' } },
    ]);
    const toolUser = userLines[1]!;
    expect(toolUser.sourceToolAssistantUUID).toBe(assistantLines[0]!.uuid);
    expect(toolUser.message).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: [
            { type: 'text', text: 'found' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
          is_error: true,
        },
      ],
    });
  });

  it('derives the Qwen project slug from the working directory, including the >200-char suffix', () => {
    const ws = path.join(sandbox, 'qwen', 'ws');
    const expected = path.resolve(ws).replace(/[^a-zA-Z0-9]/g, '-');
    expect(qwenProjectSlug(ws)).toBe(expected);
    const head = path.join(sandbox, 'long');
    const longA = path.join(head, 'a'.repeat(220), 'repo-a');
    const longB = path.join(head, 'a'.repeat(220), 'repo-b');
    const resolvedA = path.resolve(longA).replace(/[^a-zA-Z0-9]/g, '-');
    const slugA = qwenProjectSlug(longA);
    expect(slugA.startsWith(`${resolvedA.slice(0, 200)}-`)).toBe(true);
    expect(slugA.slice(201)).toMatch(/^[0-9a-z]+$/);
    expect(qwenProjectSlug(longB)).not.toBe(slugA);
  });
});

describe('trim mode (mechanical compression, ADR-0039 §8)', () => {
  const longResult = 'x'.repeat(1200);
  const buildFixture = (): HandoffTranscript => ({
    title: 't',
    models: ['p/m'],
    unresolvedMedia: [],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'question' },
          { type: 'image', data: 'AAA', mimeType: 'image/png' },
        ],
        ts: 1,
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'answer' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } },
        ],
        ts: 1,
      },
      { role: 'toolResult', content: [{ type: 'text', text: longResult }], toolCallId: 'c1', toolName: 'read', isError: false, ts: 1 },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'only thinking' }], ts: 1 },
    ],
  });

  it('drops thinking, placeholder-images and truncates tool results — deterministically', () => {
    const { transcript: out, stats } = compressTranscript(buildFixture());
    expect(stats.thinkingParts).toBe(2);
    expect(stats.imageParts).toBe(1);
    expect(stats.truncatedToolResults).toBe(1);
    expect(stats.charsAfter).toBeLessThan(stats.charsBefore);
    // The thinking-only assistant turn vanishes entirely.
    expect(out.messages.length).toBe(3);
    expect(out.messages.flatMap((m) => m.content).some((p) => p.type === 'thinking')).toBe(false);
    const user = out.messages.find((m) => m.role === 'user')!;
    expect(user.content.some((p) => p.type === 'text' && p.text === '[image omitted]')).toBe(true);
    const result = out.messages.find((m) => m.role === 'toolResult')!;
    expect((result.content[0] as { text: string }).text).toContain('[truncated, 1200 chars total]');
    // The pairing fields survive so the target client can still link call → result.
    expect(result.toolCallId).toBe('c1');
    expect(result.toolName).toBe('read');
    // The narrative (user/assistant text, tool calls) is untouched.
    const assistant = out.messages.find((m) => m.role === 'assistant')!;
    expect(assistant.content.some((p) => p.type === 'text' && p.text === 'answer')).toBe(true);
    expect(assistant.content.some((p) => p.type === 'toolCall')).toBe(true);
    // Determinism: the same input compresses to byte-identical output.
    expect(JSON.stringify(compressTranscript(buildFixture()).transcript)).toBe(JSON.stringify(out));
  });

  it('migration in trim mode writes the trimmed file and reports stats', async () => {
    const store = newStore();
    const long = 'y'.repeat(1500);
    store.recordTurn({
      sessionId: 'sess_mode',
      turnIndex: 1,
      requestId: 'rk',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({
        model: 'auto',
        stream: false,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'text', text: 'run it' }] },
          { type: 'tool_call', id: 'c9', callId: 'c9', name: 'sh', arguments: '{}' },
          { type: 'tool_result', callId: 'c9', content: [{ type: 'text', text: long }] },
        ],
      }),
      response: {
        status: 'completed',
        output: [
          { type: 'reasoning', id: 'rd', text: 'deep thought' },
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    });
    await store.flush();

    const forkOut = await migrateSession(store, { sessionId: 'sess_mode', target: 'pi', workingDir: sandbox });
    expect(forkOut.mode).toBe('fork');
    expect(forkOut.compression).toBeNull();
    expect(fs.readFileSync(forkOut.location, 'utf8')).toContain('deep thought');

    const out = await migrateSession(store, { sessionId: 'sess_mode', target: 'pi', workingDir: sandbox, mode: 'trim' });
    expect(out.mode).toBe('trim');
    const comp = out.compression as Extract<HandoffCompression, { kind: 'trim' }>;
    expect(comp.kind).toBe('trim');
    expect(comp.thinkingParts).toBe(1);
    expect(comp.truncatedToolResults).toBe(1);
    const file = fs.readFileSync(out.location, 'utf8');
    expect(file).not.toContain('deep thought');
    expect(file).toContain('[truncated, 1500 chars total]');
    expect(file).toContain('"text":"done"');
  });

  it('trim mode is the one mode that may carry media the target cannot replay', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 'sess_video',
      turnIndex: 1,
      requestId: 'rk',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({
        model: 'auto',
        stream: false,
        input: [
          { type: 'message', role: 'user', content: [
            { type: 'text', text: 'watch this' },
            { type: 'video', source: { kind: 'base64', mediaType: 'video/mp4', data: Buffer.from('clip').toString('base64') } },
          ] },
        ],
      }),
      response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] },
    });
    await store.flush();

    // fork / compact stay fail-visible: the target cannot replay the payload.
    await expect(migrateSession(store, { sessionId: 'sess_video', target: 'pi', workingDir: sandbox }))
      .rejects.toThrow(/cannot replay all media/);
    // trim exists to drop media, so refusing it would leave no way to migrate.
    const out = await migrateSession(store, { sessionId: 'sess_video', target: 'pi', workingDir: sandbox, mode: 'trim' });
    expect(out.mode).toBe('trim');
    expect(fs.readFileSync(out.location, 'utf8')).toContain('watch this');
  });
});

describe('compact mode (model-driven compaction, ADR-0039 §8)', () => {
  /** A session whose transcript has thinking, a long tool result, and a reply. */
  async function seedCompactable(store: SessionSnapshotStore, sessionId = 'sess_compact'): Promise<void> {
    store.recordTurn({
      sessionId,
      turnIndex: 1,
      requestId: 'c1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({
        model: 'auto',
        stream: false,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'text', text: 'build the parser' }] },
          { type: 'tool_call', id: 'c9', callId: 'c9', name: 'sh', arguments: '{}' },
          { type: 'tool_result', callId: 'c9', content: [{ type: 'text', text: 'z'.repeat(3000) }] },
        ],
      }),
      response: {
        status: 'completed',
        output: [
          { type: 'reasoning', id: 'rd', text: 'secret chain of thought' },
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'parser built' }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    });
    await store.flush();
  }

  it('feeds a bounded history to the picked model and writes ONE framing+summary user message', async () => {
    const store = newStore();
    await seedCompactable(store);
    let seen: { history: string; model: string } | null = null;
    const out = await migrateSession(store, {
      sessionId: 'sess_compact',
      target: 'omp',
      workingDir: sandbox,
      mode: 'compact',
      model: 'p/summarizer',
      summarize: async (opts) => {
        seen = opts;
        return { summary: 'THE-SUMMARY' };
      },
    });

    // The model was the operator's pick, and its INPUT carried the narrative...
    expect(seen!.model).toBe('p/summarizer');
    expect(seen!.history).toContain('build the parser');
    expect(seen!.history).toContain('parser built');
    expect(seen!.history).toContain('→ tool call: sh');
    // ...with the trim bound applied: thinking never travels, long results are
    // capped at the summarizer-input limit (not the trim mode's file limit).
    expect(seen!.history).not.toContain('secret chain of thought');
    expect(seen!.history).toContain('[truncated, 3000 chars total]');
    expect(seen!.history.length).toBeLessThan(3000 + 2000);

    expect(out.mode).toBe('compact');
    const comp = out.compression as Extract<HandoffCompression, { kind: 'compact' }>;
    expect(comp.kind).toBe('compact');
    expect(comp.model).toBe('p/summarizer');
    expect(comp.charsAfter).toBeLessThan(comp.charsBefore);

    const lines = fs.readFileSync(out.location, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    // Title still seeds from the original conversation (omp's title node).
    expect(lines[0].type).toBe('title');
    expect(lines[0].title).toBe('build the parser');
    const users = lines.filter((l) => l.type === 'message' && l.message.role === 'user');
    expect(users.length).toBe(1);
    const text = users[0].message.content[0].text as string;
    expect(text).toContain('compacted');
    expect(text).toContain('THE-SUMMARY');
    expect(text).not.toContain('z'.repeat(2500));
  });

  it('refuses compact mode without a chosen model', async () => {
    const store = newStore();
    await seedCompactable(store, 'sess_nomodel');
    let threw: unknown = null;
    try {
      await migrateSession(store, {
        sessionId: 'sess_nomodel',
        target: 'pi',
        workingDir: sandbox,
        mode: 'compact',
        summarize: async () => ({ summary: 's' }),
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(HandoffError);
    expect((threw as HandoffError).code).toBe(400);
    expect((threw as HandoffError).message).toContain('model');
  });

  it('a summarizer failure surfaces as the HandoffError the route maps (no partial file)', async () => {
    const store = newStore();
    await seedCompactable(store, 'sess_fail');
    const agentDir = path.join(sandbox, 'fail-agent');
    let threw: unknown = null;
    try {
      await migrateSession(store, {
        sessionId: 'sess_fail',
        target: 'pi',
        workingDir: sandbox,
        agentDir,
        mode: 'compact',
        model: 'p/summarizer',
        summarize: async () => ({ error: 'model exploded', status: 502 }),
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(HandoffError);
    expect((threw as HandoffError).code).toBe(502);
    expect((threw as HandoffError).message).toContain('model exploded');
    // Nothing was filed under the client's home by the failed run.
    expect(fs.existsSync(agentDir)).toBe(false);
  });

  it('export in compact mode renders the same single-message session', async () => {
    const store = newStore();
    await seedCompactable(store, 'sess_export_compact');
    const out = await exportJsonlSession(store, {
      sessionId: 'sess_export_compact',
      target: 'pi',
      workingDir: 'D:\\OpenHub\\omnicell-router',
      mode: 'compact',
      model: 'p/summarizer',
      summarize: async () => ({ summary: 'EXPORTED-SUMMARY' }),
    });
    const lines = out.body.trim().split('\n').map((l) => JSON.parse(l));
    const users = lines.filter((l) => l.type === 'message' && l.message.role === 'user');
    expect(users.length).toBe(1);
    expect(users[0].message.content[0].text).toContain('EXPORTED-SUMMARY');
    // The summary call still ran through the export path (stats report it).
    expect((out.compression as Extract<HandoffCompression, { kind: 'compact' }>).model).toBe('p/summarizer');
  });
});

describe('jsonl export (download path)', () => {
  it('renders the same session JSONL a migration would write, without touching any client dir', async () => {
    const store = newStore();
    await seedLinear(store);
    const out = await exportJsonlSession(store, { sessionId: 'sess_lin', target: 'pi', workingDir: 'D:\\OpenHub\\omnicell-router' });
    const lines = out.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0].type).toBe('session');
    // The file name carries the same uuid the session header names — that is
    // what lets the download be dropped into a client's sessions dir as-is.
    expect(typeof lines[0].id).toBe('string');
    expect(out.fileName.includes(lines[0].id)).toBe(true);
    expect(lines[0].cwd).toBe('D:\\OpenHub\\omnicell-router');
    expect(out.fileName.endsWith('.jsonl')).toBe(true);
    expect(out.messages).toBeGreaterThan(0);
    // Same parent-chain discipline as the migration writer (one generator).
    for (const node of lines.filter((l) => l.type === 'message')) {
      expect(typeof node.parentId).toBe('string');
    }
    // Every export mints a fresh file name — two downloads never collide.
    const again = await exportJsonlSession(store, { sessionId: 'sess_lin', target: 'pi' });
    expect(again.fileName).not.toBe(out.fileName);
    // Omitted workingDir embeds the gateway's own cwd (the console always
    // sends one, but the field is optional at the API boundary).
    const bare = await exportJsonlSession(store, { sessionId: 'sess_lin', target: 'omp' });
    const bareLines = bare.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(bareLines.find((l) => l.type === 'session').cwd).toBe(process.cwd());
  });

  it('refuses an incomplete transcript with the same 409 as migration', async () => {
    const store = new SessionSnapshotStore({ enabled: true, dir: path.join(sandbox, 'cap-export'), maxTurnMB: 1 });
    const big = 'x'.repeat(1.5 * 1024 * 1024);
    store.recordTurn({
      sessionId: 'sess_big_export',
      turnIndex: 1,
      requestId: 'r',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: big }] }] }),
      response: resp('a'),
    });
    await store.flush();
    let threw: unknown = null;
    try {
      await exportJsonlSession(store, { sessionId: 'sess_big_export', target: 'pi' });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(HandoffError);
    expect((threw as HandoffError).code).toBe(409);
  });

  it('exports claude, codex, gemini-cli and qwen-code session JSONL bodies under fresh ids', async () => {
    const store = newStore();
    await seedLinear(store);
    const claude = await exportJsonlSession(store, {
      sessionId: 'sess_lin',
      target: 'claude',
      workingDir: 'D:\\OpenHub\\omnicell-router',
    });
    const claudeLines = parseJsonl(claude.body);
    expect(claude.fileName).toBe(`${claudeLines[0]!.sessionId}.jsonl`);
    expect(claudeLines[0]!.cwd).toBe('D:\\OpenHub\\omnicell-router');
    expect(claudeLines[0]!.parentUuid).toBeNull();

    const codex = await exportJsonlSession(store, {
      sessionId: 'sess_lin',
      target: 'codex',
      workingDir: 'D:\\OpenHub\\omnicell-router',
    });
    const codexLines = parseJsonl(codex.body);
    expect(codexLines[0]!.type).toBe('session_meta');
    const meta = codexLines[0]!.payload as JsonLine;
    expect(meta.cwd).toBe('D:\\OpenHub\\omnicell-router');
    expect(codex.fileName.startsWith('rollout-')).toBe(true);
    expect(codex.fileName.endsWith(`-${meta.id}.jsonl`)).toBe(true);
    // One renderer serves migration and export: the exported rollout reads the
    // same `~/.codex/config.toml` model_provider as a migrated one.
    expect(meta.model_provider).toBe(readCodexModelProvider(path.join(os.homedir(), '.codex')));

    const gemini = await exportJsonlSession(store, {
      sessionId: 'sess_lin',
      target: 'gemini-cli',
      workingDir: 'D:\\OpenHub\\omnicell-router',
    });
    const geminiLines = parseJsonl(gemini.body);
    expect(geminiLines[0]!.kind).toBe('main');
    expect(gemini.fileName.startsWith('session-')).toBe(true);
    expect(gemini.fileName.endsWith(`-${String(geminiLines[0]!.sessionId).slice(0, 8)}.jsonl`)).toBe(true);
    expect(geminiLines.some((l) => l.type === 'gemini')).toBe(true);

    const qwen = await exportJsonlSession(store, {
      sessionId: 'sess_lin',
      target: 'qwen-code',
      workingDir: 'D:\\OpenHub\\omnicell-router',
    });
    const qwenLines = parseJsonl(qwen.body);
    expect(qwenLines[0]!.type).toBe('workspace-directories');
    expect(qwenLines[0]!.sessionId).toBeDefined();
    expect(qwen.fileName).toBe(`${String(qwenLines[0]!.sessionId)}.jsonl`);
    expect(qwenLines.some((l) => l.type === 'ai-title')).toBe(true);

    const again = await exportJsonlSession(store, { sessionId: 'sess_lin', target: 'claude' });
    expect(again.fileName).not.toBe(claude.fileName);
  });
});

describe('migration guards', () => {
  it('refuses an incomplete transcript', async () => {
    const store = new SessionSnapshotStore({ enabled: true, dir: path.join(sandbox, 'cap'), maxTurnMB: 1 });
    const big = 'x'.repeat(1.5 * 1024 * 1024);
    store.recordTurn({
      sessionId: 'sess_big',
      turnIndex: 1,
      requestId: 'r',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: big }] }] }),
      response: resp('a'),
    });
    await store.flush();
    let threw: unknown = null;
    try {
      await migrateSession(store, { sessionId: 'sess_big', target: 'pi', workingDir: sandbox });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(HandoffError);
    expect((threw as HandoffError).code).toBe(409);
  });

  it('refuses a missing transcript and a relative working dir', async () => {
    const store = newStore();
    await expect(migrateSession(store, { sessionId: 'nope', target: 'pi', workingDir: sandbox })).rejects.toThrow(HandoffError);
    await seedLinear(store);
    await expect(migrateSession(store, { sessionId: 'sess_lin', target: 'pi', workingDir: 'relative/dir' })).rejects.toThrow(HandoffError);
  });
});

describe('migrateSession dispatch (claude / codex / gemini-cli / qwen-code)', () => {
  it('writes a Claude session under the given agentDir', async () => {
    const store = newStore();
    await seedLinear(store);
    const agentDir = path.join(sandbox, 'migrate-claude');
    const out = await migrateSession(store, {
      sessionId: 'sess_lin',
      target: 'claude',
      workingDir: 'D:\\OpenHub\\omnicell-router',
      agentDir,
    });
    expect(out.target).toBe('claude');
    expect(out.mode).toBe('fork');
    expect(out.location).toBe(path.join(agentDir, 'projects', 'D--OpenHub-omnicell-router', `${out.sessionId}.jsonl`));
    expect(fs.existsSync(out.location)).toBe(true);
  });

  it('writes a Codex rollout under the given agentDir', async () => {
    const store = newStore();
    await seedLinear(store);
    const agentDir = path.join(sandbox, 'migrate-codex');
    const out = await migrateSession(store, {
      sessionId: 'sess_lin',
      target: 'codex',
      workingDir: 'D:\\OpenHub\\omnicell-router',
      agentDir,
    });
    expect(out.target).toBe('codex');
    expect(out.location.startsWith(path.join(agentDir, 'sessions'))).toBe(true);
    expect(path.basename(out.location).endsWith(`-${out.sessionId}.jsonl`)).toBe(true);
    expect(fs.existsSync(out.location)).toBe(true);
  });

  it('writes a Gemini CLI session under the given agentDir', async () => {
    const store = newStore();
    await seedLinear(store);
    const agentDir = path.join(sandbox, 'migrate-gemini');
    const projectDir = path.join(sandbox, 'migrate-gemini-project');
    const out = await migrateSession(store, {
      sessionId: 'sess_lin',
      target: 'gemini-cli',
      workingDir: projectDir,
      agentDir,
    });
    expect(out.target).toBe('gemini-cli');
    expect(out.mode).toBe('fork');
    expect(out.location.startsWith(path.join(agentDir, 'tmp', 'migrate-gemini-project', 'chats'))).toBe(true);
    expect(path.basename(out.location).startsWith('session-')).toBe(true);
    expect(fs.existsSync(out.location)).toBe(true);
    expect(fs.existsSync(path.join(agentDir, 'projects.json'))).toBe(true);
  });

  it('writes a Qwen Code session under the given agentDir', async () => {
    const store = newStore();
    await seedLinear(store);
    const agentDir = path.join(sandbox, 'migrate-qwen');
    const projectDir = path.join(sandbox, 'migrate-qwen-project');
    const out = await migrateSession(store, {
      sessionId: 'sess_lin',
      target: 'qwen-code',
      workingDir: projectDir,
      agentDir,
    });
    expect(out.target).toBe('qwen-code');
    expect(out.mode).toBe('fork');
    expect(out.location).toBe(path.join(agentDir, 'projects', qwenProjectSlug(projectDir), `${out.sessionId}.jsonl`));
    expect(fs.existsSync(out.location)).toBe(true);
  });
});

describe('handoff transcript', () => {
  it('carries an offloaded image into the neutral list as inline base64', async () => {
    const store = newStore();
    const png = Buffer.from('png-bytes-for-media-test', 'utf8');
    store.recordTurn({
      sessionId: 'sess_img',
      turnIndex: 1,
      requestId: 'm1',
      ts: 1,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({
        model: 'auto',
        stream: false,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: png.toString('base64') } },
            ],
          },
        ],
      }),
      response: resp('seen'),
    });
    await store.flush();

    // The tree exposes the media key so a reader can build the serve URL.
    const tree = buildMessageTree('sess_img', store.read('sess_img')!.turns);
    const keys = Object.values(tree.nodes).flatMap((n) => n.media ?? []);
    expect(keys.length).toBe(1);
    expect(keys[0]!.endsWith('.png')).toBe(true);

    // Every target writer re-inlines it (a dangling ref would be a broken image).
    const snap = store.read('sess_img')!;
    const transcript = buildHandoffTranscript(snap.turns, (key) => {
      const raw = store.readMediaByKey(key);
      return raw ? { data: Buffer.from(raw).toString('base64'), mimeType: 'image/png' } : null;
    });
    const image = transcript.messages.flatMap((m) => m.content).find((p) => p.type === 'image') as
      | { data: string; mimeType: string }
      | undefined;
    expect(image).toBeDefined();
    expect(image!.mimeType).toBe('image/png');
    expect(Buffer.from(image!.data, 'base64').equals(png)).toBe(true);
    expect(transcript.unresolvedMedia).toEqual([]);

    const out = writeJsonlSession({
      target: 'pi',
      agentDir: path.join(sandbox, 'pi-media'),
      workingDir: 'D:\\OpenHub\\omnicell-router',
      transcript,
    });
    const raw = fs.readFileSync(out.file, 'utf8');
    expect(raw).toContain('"type":"image"');
    expect(raw).toContain('image/png');
  });

  it('carries system messages, tool calls and results into the neutral list', () => {
    const input = [
      { type: 'message', role: 'system', content: [{ type: 'text', text: 'be terse' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' },
      { type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'contents' }] },
    ] as const;
    const turn: SnapshotTurn = {
      schema: 1,
      kind: 'turn',
      sessionId: 's',
      turnIndex: 1,
      requestId: 'r',
      ts: 1,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [...input] }),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    };
    const t = buildHandoffTranscript([turn], () => null);
    expect(t.messages.some((m) => m.role === 'system')).toBe(true);
    expect(t.messages.some((m) => m.role === 'toolResult' && m.toolCallId === 'c1')).toBe(true);
    const call = t.messages.find((m) => m.content.some((p) => p.type === 'toolCall'));
    expect(call).toBeTruthy();
    expect(t.title).toBe('read it');
  });
});
