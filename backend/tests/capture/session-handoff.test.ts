import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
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
import { writeOpencodeSession } from '../../src/snapshot/handoff/opencode-writer.js';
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
