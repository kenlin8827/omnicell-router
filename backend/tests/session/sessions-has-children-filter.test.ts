import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import type { SessionRow } from '../../src/session/session-row.js';

/**
 * Subagent-tree view on GET /api/admin/sessions (`hasChildren=1`).
 *
 * Contract under test:
 *   • sessions that own at least one subagent branch survive together with
 *     their whole descendant branch (children and cascaded grandchildren alike);
 *   • a session without children is dropped;
 *   • the owner set comes from the whole session list, so it does not depend
 *     on which child rows happen to pass the other filters;
 *   • the filter runs BEFORE pagination (`total` stays truthful);
 *   • it composes with `hideSubagents=1` (roots with branches stay, their
 *     branches are dropped).
 */

const authHeaders = (): Record<string, string> => {
  const diskKeys = (loadConfig().apiKeys || []).filter(k => k.enabled !== false && k.key);
  return diskKeys.length > 0 ? { authorization: `Bearer ${diskKeys[0].key}` } : {};
};

interface SessionsListBody {
  data: SessionRow[];
  total: number;
}

describe('subagent-tree session filter (hasChildren)', () => {
  const rootId = 'sess_haschildren_root';
  const standaloneId = 'sess_haschildren_standalone';
  const grandchildId = 'sess_haschildren_note';
  let app: FastifyInstance;
  let childId = '';

  const turn = async (headers: Record<string, string>, content: string): Promise<void> => {
    const res = await app.inject({
      headers: { ...authHeaders(), ...headers },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'auto', messages: [{ role: 'user', content }] },
    });
    assert.strictEqual(res.statusCode, 200);
  };

  before(async () => {
    const bundle = createServer(loadConfig(), true);
    app = bundle.app;
    await app.ready();

    // Two ordinary conversations, one of which spawns a child branch.
    await turn({ 'x-session-id': rootId }, 'Start the root conversation.');
    await turn({ 'x-session-id': rootId }, 'Continue the root conversation.');
    await turn({ 'x-session-id': standaloneId }, 'Standalone first turn.');
    await turn({ 'x-session-id': standaloneId }, 'Standalone second turn.');

    const childRes = await app.inject({
      headers: { ...authHeaders(), 'x-session-id': rootId, 'x-agent-id': 'reviewer' },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'auto', messages: [{ role: 'user', content: 'Review the parent tree.' }] },
    });
    assert.strictEqual(childRes.statusCode, 200);
    childId = String(childRes.headers['x-ocr-session-id']);
    assert.notStrictEqual(childId, rootId);

    // A grandchild makes `childId` a parent too and must come back with the
    // branch: cascaded children stay visible under the qualifying tree.
    await turn(
      { 'x-session-id': grandchildId, 'x-parent-session-id': childId, 'x-agent-id': 'note-taker' },
      'Write the grandchild note.'
    );
  });

  after(async () => {
    await app.close();
  });

  const list = async (qs = ''): Promise<SessionsListBody> => {
    const res = await app.inject({ headers: authHeaders(), method: 'GET', url: `/api/admin/sessions${qs}` });
    assert.strictEqual(res.statusCode, 200);
    return JSON.parse(res.body) as SessionsListBody;
  };

  it('lists every session by default', async () => {
    const body = await list();
    const ids = body.data.map(s => s.id);
    for (const id of [rootId, standaloneId, childId, grandchildId]) {
      assert.ok(ids.includes(id), `${id} is listed without the filter`);
    }
  });

  it('hasChildren=1 keeps every qualifying tree with its whole branch', async () => {
    const body = await list('?hasChildren=1');
    const ids = body.data.map(s => s.id);
    assert.ok(ids.includes(rootId), 'root with a child stays');
    assert.ok(ids.includes(childId), 'child that owns a grandchild stays');
    assert.ok(ids.includes(grandchildId), 'cascaded grandchild stays with its branch');
    assert.ok(!ids.includes(standaloneId), 'session without children is dropped');
    assert.ok(body.data.every(s => s.id === rootId || s.id === childId || s.id === grandchildId));
    assert.strictEqual(body.total, body.data.length);
  });

  it('filters before pagination and accepts an explicit hasChildren=0', async () => {
    const filtered = await list('?hasChildren=1');
    const page = await list('?hasChildren=1&limit=1&offset=0');
    assert.strictEqual(page.total, filtered.total);
    assert.strictEqual(page.data.length, 1);
    assert.ok(
      page.data[0]!.id === rootId || page.data[0]!.id === childId || page.data[0]!.id === grandchildId
    );

    const bare = await list();
    const explicit = await list('?hasChildren=0');
    assert.strictEqual(explicit.total, bare.total);
  });

  it('composes with hideSubagents=1', async () => {
    const body = await list('?hasChildren=1&hideSubagents=1');
    assert.deepStrictEqual(
      body.data.map(s => s.id),
      [rootId],
      'the root with a branch remains while its branch rows are hidden'
    );
  });
});
