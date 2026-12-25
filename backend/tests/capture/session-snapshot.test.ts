import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalRequest, CanonicalResponse } from '../../src/ir/types.js';
import { SessionSnapshotStore } from '../../src/snapshot/store.js';
import { snapshotRequestViewOf } from '../../src/snapshot/view.js';
import { SNAPSHOT_MEDIA_REF_PREFIX } from '../../src/snapshot/types.js';
import { buildSessionBundle, parseSessionBundle, SessionBundleError } from '../../src/snapshot/bundle.js';
import { sessionFileName } from '../../src/utils/session-file.js';
import { inspectSessionArchives } from '../../src/session/archive-ownership.js';
import { buildMessageTree } from '../../src/snapshot/tree.js';
import { buildHandoffTranscript } from '../../src/snapshot/handoff/transcript.js';

/**
 * Session snapshot handoff plane (ADR-0038).
 *
 * These pin the decisions that are silent when broken:
 *  - system instructions, system/developer messages, tool DEFINITIONS, toolChoice
 *    and reasoning signatures survive the round trip (drop any and the replayed
 *    conversation either 400s or silently changes meaning);
 *  - carrier cache controls / vendor bags are stripped (a KV prefix cache can
 *    never hit on another account);
 *  - base64 media is offloaded once and re-referenced (a resubmitted screenshot
 *    lands one file, not one per turn);
 *  - a request record over the per-request cap HALTS the session and
 *    export/resume refuse it;
 *  - a bundle is refused WHOLE on a bad checksum, an undeclared entry, or a
 *    truncated transcript — never half-imported.
 *
 * Writes are assembled off the request path (the write worker, or the inline
 * chain as its fallback), so every test `await store.flush()` before reading
 * back.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-snapshot-'));
afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows may hold handles briefly */
    }
  }
});

let counter = 0;
const newDir = (): string => path.join(sandbox, `store-${counter++}`);

function store(opts: { maxTurnMB?: number } = {}): SessionSnapshotStore {
  return new SessionSnapshotStore({ enabled: true, dir: newDir(), retentionDays: 30, maxTotalMB: 128, maxTurnMB: opts.maxTurnMB ?? 8 });
}

const PNG = Buffer.from('fake-png-bytes-for-snapshot-test', 'utf8');

function requestWith(opts: { image?: boolean } = {}): CanonicalRequest {
  const input: CanonicalRequest['input'] = [
    { type: 'message', role: 'system', content: [{ type: 'text', text: 'you are terse' }] },
    { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ];
  if (opts.image) {
    input.push({
      type: 'message',
      role: 'user',
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: PNG.toString('base64') } },
      ],
    });
  }
  return {
    model: 'auto',
    stream: false,
    instructions: 'top-level system instruction',
    input,
    tools: [
      {
        type: 'function',
        function: { name: 'read_file', description: 'read a file', parameters: { type: 'object' }, strict: true },
      },
    ],
    toolChoice: { type: 'auto' },
    parallelToolCalls: true,
    reasoning: { effort: 'high' },
  };
}

function responseWith(): CanonicalResponse {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'done', cache: { type: 'ephemeral' } }],
      },
      { type: 'reasoning', text: 'thought', signature: 'sig-abc', encrypted: 'enc-xyz' },
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
    ],
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

describe('snapshot turn round trip', () => {
  it('refuses mixed-owner replay and invalidates a deletion check on concurrent append', async () => {
    const s = store();
    const id = 'shared-snapshot';
    const append = async (apiKeyId: string) => {
      s.recordTurn({
        sessionId: id, apiKeyId, turnIndex: 1, requestId: apiKeyId, ts: 1000,
        servedModel: 'test', request: snapshotRequestViewOf(requestWith()), response: responseWith(),
      });
      await s.flush();
    };
    await append('one');
    const check = () => inspectSessionArchives(id, 'one', s.transcriptFile(id), () => []);
    const initial = await check();
    expect(initial()).toBe(true);
    expect(s.read(id)?.turns[0]).not.toHaveProperty('ownerHash');
    await append('two');
    expect(initial()).toBe(false);
    expect((await check())()).toBe(false);
    expect(s.read(id)).toBeNull();
    expect(s.resumeView(id)).toBeNull();
    expect(() => buildSessionBundle(s, id)).toThrow();
  });

  it('keeps an unowned (imported / pre-upgrade) transcript readable after an owned turn lands', async () => {
    const s = store();
    const id = 'legacy-snapshot';
    // Turn 1 predates ownership: no apiKeyId at all.
    s.recordTurn({
      sessionId: id, turnIndex: 1, requestId: 'legacy', ts: 1000,
      servedModel: 'test', request: snapshotRequestViewOf(requestWith()), response: responseWith(),
    });
    await s.flush();
    // Turn 2 arrives after the upgrade, owned by a real key.
    s.recordTurn({
      sessionId: id, apiKeyId: 'app-1', turnIndex: 2, requestId: 'owned', ts: 2000,
      servedModel: 'test', request: snapshotRequestViewOf(requestWith()), response: responseWith(),
    });
    await s.flush();
    const snap = s.read(id);
    expect(snap?.turns.length).toBe(2);
    expect(snap?.turns[0]).not.toHaveProperty('ownerHash');
    expect(s.resumeView(id)).not.toBeNull();
    // The deletion gate reads the whole file: an unowned record never blocks,
    // and the owned records must still match the requesting principal.
    expect((await inspectSessionArchives(id, 'app-1', s.transcriptFile(id), () => []))()).toBe(true);
    expect((await inspectSessionArchives(id, 'app-2', s.transcriptFile(id), () => []))()).toBe(false);
  });

  it('preserves instructions, system messages, tools, toolChoice and reasoning signatures', async () => {
    const s = store();
    s.recordTurn({
      sessionId: 'sess_a',
      turnIndex: 1,
      requestId: 'req_1',
      ts: 1000,
      servedModel: 'anthropic/claude-x',
      request: snapshotRequestViewOf(requestWith()),
      response: responseWith(),
    });
    await s.flush();
    const snap = s.read('sess_a')!;
    expect(snap.turns.length).toBe(1);
    const t = snap.turns[0]!;
    // The whole prompt surface survives.
    expect(t.request.instructions).toBe('top-level system instruction');
    expect(t.request.input.some((i) => i.type === 'message' && i.role === 'system')).toBe(true);
    expect(t.request.tools?.[0]?.type).toBe('function');
    expect((t.request.tools?.[0] as { function?: { strict?: boolean } }).function?.strict).toBe(true);
    expect(t.request.toolChoice).toEqual({ type: 'auto' });
    expect(t.request.parallelToolCalls).toBe(true);
    expect(t.request.reasoning?.effort).toBe('high');
    // Reasoning signature MUST survive — it cannot be reconstructed.
    const reasoning = t.response.output.find((o) => o.type === 'reasoning') as { signature?: string; encrypted?: string };
    expect(reasoning.signature).toBe('sig-abc');
    expect(reasoning.encrypted).toBe('enc-xyz');
    // Tool call correlation id survives.
    const call = t.response.output.find((o) => o.type === 'tool_call') as { callId?: string };
    expect(call.callId).toBe('call_1');
    // Carrier cache controls are stripped, even inside output parts.
    const msg = t.response.output.find((o) => o.type === 'message') as { content: Array<Record<string, unknown>> };
    expect(msg.content[0]!.cache).toBeUndefined();
  });

  it('strips cache breakpoints and vendor bags from the frozen request view', () => {
    const req = requestWith();
    // Slide a breakpoint onto a part and a tool, and a vendor bag onto an item.
    (req.input[0] as unknown as Record<string, unknown>).cache = { type: 'ephemeral' };
    ((req.input[0] as unknown as { content: Array<Record<string, unknown>> }).content[0]!).cache = { type: 'ephemeral' };
    (req.input[0] as unknown as Record<string, unknown>).vendor = { anthropic: { x: 1 } };
    (req.tools![0] as unknown as Record<string, unknown>).cache = { type: 'ephemeral' };
    (req.tools![0] as { function: Record<string, unknown> }).function.cache = { type: 'ephemeral' };
    const view = snapshotRequestViewOf(req);
    const first = view.input[0] as unknown as { cache?: unknown; vendor?: unknown; content: Array<Record<string, unknown>> };
    expect(first.cache).toBeUndefined();
    expect(first.vendor).toBeUndefined();
    expect(first.content[0]!.cache).toBeUndefined();
    const tool = view.tools![0] as unknown as { cache?: unknown; function: Record<string, unknown> };
    expect(tool.cache).toBeUndefined();
    expect(tool.function.cache).toBeUndefined();
    // The LIVE request is untouched (the store mutates its own clone).
    expect((req.input[0] as unknown as Record<string, unknown>).cache).toBeDefined();
  });

  it('preserves video and nested document media through tree, bundle and resume', async () => {
    const s = store();
    const req = requestWith();
    const video = Buffer.from('video-fixture').toString('base64');
    req.input.push({ type: 'message', role: 'user', content: [
      { type: 'file', context: 'source notes', source: { kind: 'content', parts: [
        { type: 'text', text: 'before' },
        { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: PNG.toString('base64') } },
      ] } },
      { type: 'video', source: { kind: 'base64', mediaType: 'video/mp4', data: video } },
    ] });
    s.recordTurn({ sessionId: 'nested', turnIndex: 1, requestId: 'n', ts: 1000, servedModel: 'm',
      request: snapshotRequestViewOf(req), response: { status: 'completed', output: [] } });
    await s.flush();
    const turns = s.read('nested')!.turns;
    const tree = buildMessageTree('nested', turns);
    expect(Object.values(tree.nodes).flatMap(n => n.media ?? []).map(k => k.slice(-4))).toEqual(['.png', '.mp4']);
    const projection = buildHandoffTranscript(turns, () => ({ data: PNG.toString('base64'), mimeType: 'image/png' }));
    expect(projection.unresolvedMedia[0]).toMatch(/\.mp4$/);
    const bundle = parseSessionBundle(buildSessionBundle(s, 'nested'));
    const other = store();
    other.importBundle(bundle.turns, bundle.media, 'imported');
    expect(other.resumeView('imported')!.input.at(-1)).toEqual(req.input.at(-1));
  });

  it('offloads base64 media once and references it by digest', async () => {
    const s = store();
    for (let i = 1; i <= 3; i++) {
      s.recordTurn({
        sessionId: 'sess_m',
        turnIndex: i,
        requestId: `req_${i}`,
        ts: 1000 + i,
        servedModel: 'm',
        request: snapshotRequestViewOf(requestWith({ image: true })),
        response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
      });
    }
    await s.flush();
    const snap = s.read('sess_m')!;
    expect(snap.turns.length).toBe(3);
    const sha = crypto.createHash('sha256').update(PNG).digest('hex');
    // Every turn references the same digest, no base64 blobs remain.
    const mediaDir = path.join(s.getDir(), 'media');
    const files = fs.readdirSync(mediaDir);
    expect(files).toEqual([`${sha}.png`]);
    for (const t of snap.turns) {
      expect(Object.keys(t.media ?? {})).toEqual([`${sha}.png`]);
      const img = t.request.input
        .flatMap((it) => (it.type === 'message' ? it.content : []))
        .find((p) => p.type === 'image') as { source: { data: string } };
      expect(img.source.data.startsWith(SNAPSHOT_MEDIA_REF_PREFIX)).toBe(true);
    }
    // Resume rehydrates the base64 bytes from the one stored file.
    const resume = s.resumeView('sess_m')!;
    const rehydrated = resume.input
      .flatMap((it) => (it.type === 'message' ? it.content : []))
      .find((p) => p.type === 'image') as { source: { data: string } };
    expect(Buffer.from(rehydrated.source.data, 'base64').equals(PNG)).toBe(true);
  });
});

describe('snapshot incomplete handling', () => {
  it('halts the session on an oversized turn and refuses resume', async () => {
    const s = store({ maxTurnMB: 1 });
    // A >1 MB text turn.
    const big = 'x'.repeat(1.5 * 1024 * 1024);
    const req = requestWith();
    req.input.push({ type: 'message', role: 'user', content: [{ type: 'text', text: big }] });
    s.recordTurn({
      sessionId: 'sess_big',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(req),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await s.flush();
    const snap = s.read('sess_big')!;
    expect(snap.turns.length).toBe(0);
    expect(snap.incomplete?.reason).toBe('turn-cap');
    expect(s.resumeView('sess_big')).toBeNull();
    // Export refuses an incomplete session with a 409-class error.
    expect(() => buildSessionBundle(s, 'sess_big')).toThrow(SessionBundleError);
  });
});

describe('snapshot bundle', () => {
  it('round-trips a transcript through export and import', async () => {
    const src = store();
    src.recordTurn({
      sessionId: 'sess_x',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'anthropic/claude-x',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: responseWith(),
    });
    await src.flush();
    const bytes = buildSessionBundle(src, 'sess_x');
    const parsed = parseSessionBundle(bytes);
    expect(parsed.turns.length).toBe(1);
    expect(parsed.turns[0]!.request.tools?.[0]?.type).toBe('function');
    expect(parsed.media.size).toBe(1);

    const dst = store();
    // Target store has no such session, so import under a fresh id.
    const result = dst.importBundle(parsed.turns, parsed.media, 'sess_imported');
    expect(result.turns).toBe(1);
    const imported = dst.read('sess_imported')!;
    expect(imported.turns[0]!.sessionId).toBe('sess_imported');
    expect(imported.turns[0]!.request.instructions).toBe('top-level system instruction');
  });

  it('refuses a tampered bundle whole', async () => {
    const src = store();
    src.recordTurn({
      sessionId: 'sess_t',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith()),
      response: responseWith(),
    });
    await src.flush();
    const bytes = buildSessionBundle(src, 'sess_t');
    // Flip a byte in the middle — the checksum over transcript/manifest must fail.
    const corrupted = new Uint8Array(bytes);
    corrupted[Math.floor(corrupted.length / 2)] ^= 0xff;
    expect(() => parseSessionBundle(corrupted)).toThrow();
  });
});

describe('snapshot retention sweep', () => {
  // Media GC honours a grace window (a payload written for an append that is
  // still in flight must not be collected), so age files past it.
  const age = (fp: string): void => {
    const old = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(fp, old, old);
  };
  const mediaFiles = (s: SessionSnapshotStore): string[] => {
    try {
      return fs.readdirSync(path.join(s.getDir(), 'media')).sort();
    } catch {
      return [];
    }
  };
  const sha = crypto.createHash('sha256').update(PNG).digest('hex');

  it('collects media no surviving transcript references, keeps the referenced', async () => {
    const s = store();
    s.recordTurn({
      sessionId: 'sess_gc',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await s.flush();
    const mediaDir = path.join(s.getDir(), 'media');
    // An orphan payload: on disk, referenced by nothing (e.g. the appending
    // session was deleted before this digest could be shared).
    const orphan = `${'ab'.repeat(32)}.png`;
    fs.writeFileSync(path.join(mediaDir, orphan), Buffer.from('orphan'));
    age(path.join(mediaDir, orphan));
    age(path.join(mediaDir, `${sha}.png`));
    s.sweep();
    expect(mediaFiles(s)).toEqual([`${sha}.png`]);
    // The surviving transcript still rehydrates from the kept file.
    expect(s.resumeView('sess_gc')).not.toBeNull();
  });

  it('leaves deleteSession media to the sweep and keeps a digest another session references', async () => {
    const s = store();
    // One screenshot in two sessions → ONE shared digest on disk.
    for (const id of ['sess_a', 'sess_b']) {
      s.recordTurn({
        sessionId: id,
        turnIndex: 1,
        requestId: `r_${id}`,
        ts: 1,
        servedModel: 'm',
        request: snapshotRequestViewOf(requestWith({ image: true })),
        response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
      });
    }
    await s.flush();
    expect(s.deleteSession('sess_a')).toBe(true);
    age(path.join(s.getDir(), 'media', `${sha}.png`));
    s.sweep();
    // Still referenced by sess_b — collecting it here would corrupt that resume.
    expect(mediaFiles(s)).toEqual([`${sha}.png`]);
    s.deleteSession('sess_b');
    s.sweep();
    expect(mediaFiles(s)).toEqual([]);
  });

  it('keeps media whose turn line is still queued (clock jump past the grace)', async () => {
    const s = store();
    // The write worker registers the digest guard on this thread BEFORE it
    // creates the payload, so by the time the payload is observable a clock
    // jump (system sleep) landing while the line append is still pending can
    // no longer make the sweep treat it as an orphan. Age it the moment it
    // appears and sweep before the line is guaranteed durable.
    s.recordTurn({
      sessionId: 'sess_queued',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const payload = path.join(s.getDir(), 'media', `${sha}.png`);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(payload) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    age(payload);
    s.sweep();
    expect(mediaFiles(s)).toEqual([`${sha}.png`]);
    await s.flush();
    // The landed transcript now references the payload; resume works.
    expect(s.resumeView('sess_queued')).not.toBeNull();
  });

  it('releases the queued-payload guard once the append settles', async () => {
    const s = store();
    s.recordTurn({
      sessionId: 'sess_settled',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await s.flush();
    // Once the line is durable the guard must be gone: deleting the transcript
    // makes the digest a real orphan, which the next sweep collects.
    expect(s.deleteSession('sess_settled')).toBe(true);
    age(path.join(s.getDir(), 'media', `${sha}.png`));
    s.sweep();
    expect(mediaFiles(s)).toEqual([]);
  });

  it('falls back to the inline chain when the write worker is gone', async () => {
    const s = store();
    // Force the production fallback: a worker error/exit permanently disables
    // it for the lifetime of the store. Every later turn must still land.
    (s as unknown as { abandonWorker: () => void }).abandonWorker();
    s.recordTurn({
      sessionId: 'sess_fallback',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await s.flush();
    expect(s.read('sess_fallback')?.turns.length).toBe(1);
    expect(mediaFiles(s)).toEqual([`${sha}.png`]);
    expect(s.resumeView('sess_fallback')).not.toBeNull();
  });

  it('an unparseable transcript aborts collection for the pass (fail safe)', async () => {
    const s = store();
    s.recordTurn({
      sessionId: 'sess_torn',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: 'm',
      request: snapshotRequestViewOf(requestWith({ image: true })),
      response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await s.flush();
    // A torn trailing line (crash mid-append): its media references are
    // unknowable, so the pass must delete nothing rather than guess.
    fs.appendFileSync(path.join(s.getDir(), sessionFileName('sess_torn')), '{"kind":"turn","media":{"');
    age(path.join(s.getDir(), 'media', `${sha}.png`));
    s.sweep();
    expect(mediaFiles(s)).toEqual([`${sha}.png`]);
  });
});

describe('session file naming', () => {
  it('hashes unsafe ids and keeps the digest namespace reserved', () => {
    expect(sessionFileName('sess_abc123')).toBe('sess_abc123.jsonl');
    expect(sessionFileName('../escape')).toMatch(/^h_[0-9a-f]{16}\.jsonl$/);
    // A literal h_<16hex> is hashed to itself's hash, never verbatim.
    expect(sessionFileName('h_0123456789abcdef')).toMatch(/^h_[0-9a-f]{16}\.jsonl$/);
    expect(sessionFileName('h_0123456789abcdef')).not.toBe('h_0123456789abcdef.jsonl');
  });
});

describe('snapshot HTTP media prefix and delete routes', () => {
  it('serves a 16-char hex prefix scoped to the session transcript and deletes an imported snapshot-only session', async () => {
    const { loadConfig } = await import('../../src/config/index.js');
    const { createServer } = await import('../../src/server.js');
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    cfg.adminKey = undefined;
    const { app, orchestrator } = createServer(cfg, true);
    await app.ready();
    try {
      const s = orchestrator.getSnapshotStore();
      const mediaBytes = PNG;
      const mediaSha = crypto.createHash('sha256').update(mediaBytes).digest('hex');
      const srcId = 'sess_http_prefix_src';
      s.recordTurn({
        sessionId: srcId,
        turnIndex: 1,
        requestId: 'req-http-1',
        ts: Date.now(),
        servedModel: 'm',
        request: snapshotRequestViewOf(requestWith({ image: true })),
        response: { status: 'completed', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
      });
      await s.flush();

      const prefix = mediaSha.slice(0, 16);
      const mediaRes = await app.inject({
        method: 'GET',
        url: `/api/admin/sessions/${srcId}/snapshot/media/${prefix}`,
      });
      expect(mediaRes.statusCode).toBe(200);
      expect(mediaRes.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(mediaRes.rawPayload, mediaBytes)).toBe(0);

      // Export and import into a fresh snapshot-only session id, then delete it.
      const bundle = buildSessionBundle(s, srcId);
      const targetId = 'sess_http_imported_only';
      const imp = await app.inject({
        method: 'POST',
        url: `/api/admin/sessions/import?sessionId=${targetId}`,
        headers: { 'content-type': 'application/octet-stream' },
        payload: Buffer.from(bundle),
      });
      expect(imp.statusCode).toBe(200);
      expect(s.hasTranscript(targetId)).toBe(true);

      const del = await app.inject({ method: 'DELETE', url: `/api/admin/sessions/${targetId}` });
      expect(del.statusCode).toBe(200);
      expect(s.hasTranscript(targetId)).toBe(false);
    } finally {
      await app.close();
    }
  });
});
