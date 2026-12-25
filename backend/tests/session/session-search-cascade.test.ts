import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import type { SessionRow } from '../../src/session/session-row.js';

/**
 * Searching a parent session id cascade-displays its subagent branch
 * (ADR-0002): the parent, its children and grandchildren come back together so
 * the console forest nests the whole run. A hit on any session field carries
 * that session's branch; deleting a branch still never walks upward.
 */

const TEST_KEY = 'sk-ocr-session-search-cascade';
const AUTH = { authorization: `Bearer ${TEST_KEY}` };

interface SessionsListBody {
  data: SessionRow[];
  total: number;
}

describe('session search branch cascade', () => {
  let app: FastifyInstance;

  const testConfig = () => {
    const config = loadConfig();
    config.host = '127.0.0.1';
    config.webAuth = { enabled: false };
    config.apiKeys = [
      {
        id: 'key-session-search-cascade',
        name: 'session search cascade fixture',
        key: TEST_KEY,
        role: 'user',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ];
    return config;
  };

  const turn = async (
    target: FastifyInstance,
    payload: Record<string, unknown>,
    headers: Record<string, string> = {},
    content = 'search cascade fixture turn'
  ) => {
    const res = await target.inject({
      headers: { ...AUTH, ...headers },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content }],
        ...payload,
      },
    });
    assert.strictEqual(res.statusCode, 200);
    return String(res.headers['x-ocr-session-id']);
  };

  const createRoot = async (target: FastifyInstance, id: string, content: string) => {
    const sent = await turn(target, {}, { 'x-session-id': id }, content);
    assert.strictEqual(sent, id);
  };

  const createChild = async (target: FastifyInstance, id: string, parentId: string, agentId: string) => {
    const sent = await turn(target, {
      router_options: {
        session_id: id,
        parent_session_id: parentId,
        agent_id: agentId,
        agent_role: 'subagent',
      },
    });
    assert.strictEqual(sent, id);
  };

  const search = async (target: FastifyInstance, q: string, extra = ''): Promise<SessionRow[]> => {
    const res = await target.inject({
      headers: AUTH,
      method: 'GET',
      url: `/api/admin/sessions?q=${encodeURIComponent(q)}${extra}`,
    });
    assert.strictEqual(res.statusCode, 200);
    return (JSON.parse(res.body) as SessionsListBody).data;
  };

  before(async () => {
    app = createServer(testConfig(), true).app;
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it('searching a parent id shows the whole branch (child + grandchild)', async () => {
    const parentId = 'sess_search_cascade_root';
    const childId = 'sess_search_cascade_child';
    const grandchildId = 'sess_search_cascade_grandchild';
    const otherId = 'sess_search_cascade_other';
    await createRoot(app, parentId, 'search cascade parent prompt');
    await createChild(app, childId, parentId, 'reviewer-s1');
    await createChild(app, grandchildId, childId, 'worker-s1');
    await createRoot(app, otherId, 'unrelated prompt');

    const ids = (await search(app, parentId)).map((s) => s.id);
    assert.ok(ids.includes(parentId), 'parent hit');
    assert.ok(ids.includes(childId), 'child cascades');
    assert.ok(ids.includes(grandchildId), 'grandchild cascades');
    assert.ok(!ids.includes(otherId), 'unrelated row excluded');
  });

  it('a hit on a parent title also carries its branch, while a child id stays scoped to its subtree', async () => {
    const parentId = 'sess_search_title_root';
    const childId = 'sess_search_title_child';
    const grandchildId = 'sess_search_title_grandchild';
    await createRoot(app, parentId, 'zebra-branch-title-marker');
    await createChild(app, childId, parentId, 'reviewer-s2');
    await createChild(app, grandchildId, childId, 'worker-s2');

    const byTitle = (await search(app, 'zebra-branch-title-marker')).map((s) => s.id);
    assert.ok(byTitle.includes(parentId), 'title hit');
    assert.ok(byTitle.includes(childId), 'branch child shown for a parent hit');
    assert.ok(byTitle.includes(grandchildId), 'branch grandchild shown for a parent hit');

    const byChild = (await search(app, childId)).map((s) => s.id);
    assert.ok(byChild.includes(childId), 'child hit');
    assert.ok(byChild.includes(grandchildId), 'grandchild cascades from a child hit');
    assert.ok(!byChild.includes(parentId), 'search does not walk upward to the parent');
  });

  it('still cascades after a gateway restart (trace-reconstructed rows)', async () => {
    const parentId = 'sess_search_restart_root';
    const childId = 'sess_search_restart_child';
    await createRoot(app, parentId, 'restart search prompt');
    await createChild(app, childId, parentId, 'reviewer-s3');

    await app.close();
    app = createServer(testConfig(), true).app;
    await app.ready();

    const ids = (await search(app, parentId)).map((s) => s.id);
    assert.ok(ids.includes(parentId), 'reconstructed parent hit');
    assert.ok(ids.includes(childId), 'reconstructed child cascades');
  });

  it('an explicit hideSubagents filter still wins over the search cascade', async () => {
    const parentId = 'sess_search_hidden_root';
    const childId = 'sess_search_hidden_child';
    await createRoot(app, parentId, 'hidden toggle search prompt');
    await createChild(app, childId, parentId, 'reviewer-s4');

    const ids = (await search(app, parentId, '&hideSubagents=1')).map((s) => s.id);
    assert.ok(ids.includes(parentId), 'root still listed');
    assert.ok(!ids.includes(childId), 'root-only view hides the branch');
  });
});
