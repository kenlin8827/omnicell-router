import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import type { SessionRow } from '../../src/session/session-row.js';

/**
 * A `gen_ai.agent.id` request is a BRANCH of its parent conversation, not a
 * new root: it gets a deterministic child session with its own routing state,
 * and the trace records the tree so the link survives a gateway restart even
 * though the live entity does not.
 */

const authHeaders = (): Record<string, string> => {
  const diskKeys = (loadConfig().apiKeys || []).filter(k => k.enabled !== false && k.key);
  return diskKeys.length > 0 ? { authorization: `Bearer ${diskKeys[0].key}` } : {};
};

interface SessionsListBody {
  data: SessionRow[];
}

describe('subagent session tree', () => {
  const parentId = 'sess_tree_parent';
  const agentId = 'reviewer-1';
  let app: FastifyInstance;
  let childId = '';

  const list = async (target: FastifyInstance, extra = ''): Promise<SessionRow[]> => {
    const res = await target.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/api/admin/sessions?hideOneShot=1${extra}`,
    });
    assert.strictEqual(res.statusCode, 200);
    return (JSON.parse(res.body) as SessionsListBody).data;
  };

  const childRow = async (target: FastifyInstance): Promise<SessionRow> => {
    const row = (await list(target)).find(s => s.id === childId);
    assert.ok(row, 'a one-turn subagent branch is never hidden as a one-shot row');
    return row;
  };

  before(async () => {
    const bundle = createServer(loadConfig(), true);
    app = bundle.app;
    await app.ready();
    const res = await app.inject({
      headers: {
        ...authHeaders(),
        'x-session-id': parentId,
        'x-agent-id': agentId,
      },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Review the session tree implementation.' }],
      },
    });
    assert.strictEqual(res.statusCode, 200);
    childId = String(res.headers['x-ocr-session-id']);
    assert.notStrictEqual(childId, parentId, 'the branch gets its own session');
  });

  after(async () => {
    await app.close();
  });

  it('a live child row names its parent, root and agent', async () => {
    const row = await childRow(app);
    assert.strictEqual(row.parentSessionId, parentId);
    assert.strictEqual(row.rootSessionId, parentId);
    assert.strictEqual(row.agentId, agentId);
    assert.strictEqual(row.agentRole, 'subagent');
  });

  it('reconstructs the same link from traces after a restart', async () => {
    await app.close();
    app = createServer(loadConfig(), true).app;
    await app.ready();
    const row = await childRow(app);
    assert.strictEqual(row.parentSessionId, parentId);
    assert.strictEqual(row.rootSessionId, parentId);
    assert.strictEqual(row.agentId, agentId);
    assert.strictEqual(row.agentRole, 'subagent');
  });

  it('hideSubagents folds branches away without hiding the root', async () => {
    const rows = await list(app, '&hideSubagents=1');
    assert.ok(rows.every((s) => !s.parentSessionId), 'only root conversations remain');
  });

  it('search matches the branch through its parent and agent ids', async () => {
    assert.ok((await list(app, `&q=${parentId}`)).some((s) => s.id === childId), 'parent id');
    assert.ok((await list(app, `&q=${agentId}`)).some((s) => s.id === childId), 'agent id');
  });
});
