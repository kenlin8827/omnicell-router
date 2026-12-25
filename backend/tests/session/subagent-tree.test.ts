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

  it('links plugin-channel subagents via router_options.parent_client_ref and handles parent-less subagents in list filters', async () => {
    const mainRes = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Cursor main conversation' }],
        router_options: { client_ref: { kind: 'cursor', id: 'cursor-e2e-main' } },
      },
    });
    assert.strictEqual(mainRes.statusCode, 200);
    const mainSessionId = String(mainRes.headers['x-ocr-session-id']);

    const childRes = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Cursor linked subagent' }],
        router_options: {
          client_ref: { kind: 'cursor', id: 'cursor-e2e-sub' },
          parent_client_ref: { kind: 'cursor', id: 'cursor-e2e-main' },
          agent_role: 'subagent',
          subagent_id: 'explore',
        },
      },
    });
    assert.strictEqual(childRes.statusCode, 200);
    const linkedSubId = String(childRes.headers['x-ocr-session-id']);
    assert.notStrictEqual(linkedSubId, mainSessionId);

    const orphanRes = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Cursor parent-less subagent' }],
        router_options: {
          client_ref: { kind: 'cursor', id: 'cursor-e2e-orphan-sub' },
          parent_client_ref: { kind: 'cursor', id: 'cursor-e2e-relayed-parent' },
          agent_role: 'subagent',
          subagent_id: 'generalPurpose',
        },
      },
    });
    assert.strictEqual(orphanRes.statusCode, 200);
    const orphanSubId = String(orphanRes.headers['x-ocr-session-id']);

    // The 1-request parent that spawned a subagent AND both subagents survive hideOneShot=1.
    const visible = await list(app);
    const parentRow = visible.find((s) => s.id === mainSessionId);
    assert.ok(parentRow, '1-request parent with spawned subagents must not be hidden by hideOneShot=1');
    const linkedRow = visible.find((s) => s.id === linkedSubId);
    assert.ok(linkedRow, 'linked plugin subagent must be visible');
    assert.strictEqual(linkedRow.agentRole, 'subagent');
    assert.strictEqual(linkedRow.parentSessionId, mainSessionId);
    assert.strictEqual(linkedRow.agentId, 'explore');

    const orphanRow = visible.find((s) => s.id === orphanSubId);
    assert.ok(orphanRow, 'parent-less one-turn subagent must not be dropped by hideOneShot=1');
    assert.strictEqual(orphanRow.agentRole, 'subagent');
    assert.strictEqual(orphanRow.parentSessionId, undefined);
    assert.strictEqual(orphanRow.agentId, 'generalPurpose');

    // hideSubagents=1 hides BOTH linked and parent-less subagents.
    const rootsOnly = await list(app, '&hideSubagents=1');
    assert.ok(!rootsOnly.some((s) => s.id === linkedSubId), 'linked subagent hidden');
    assert.ok(!rootsOnly.some((s) => s.id === orphanSubId), 'parent-less subagent hidden');

    // Follow-up on the same child client_ref without repeated parent fields
    // keeps its live parent link.
    const followRes = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Follow-up turn without repeated parent fields' }],
        router_options: { client_ref: { kind: 'cursor', id: 'cursor-e2e-sub' } },
      },
    });
    assert.strictEqual(followRes.statusCode, 200);
    assert.strictEqual(String(followRes.headers['x-ocr-session-id']), linkedSubId);

    // Simulate a REAL restart: flush session state + create a fresh server whose
    // live `sessions` map is empty while persisted `sessions.json` + `traces.db`
    // survive. Resume the child via `client_ref` WITHOUT parent_client_ref /
    // agent_role — its newly created live entity must NOT erase the parent link
    // or subagent role recorded on pre-restart traces (`treeBackfill`).
    const fresh = createServer(loadConfig(), true);
    await fresh.app.ready();
    try {
      const resumedRes = await fresh.app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: '/v1/chat/completions',
        payload: {
          model: 'auto',
          messages: [{ role: 'user', content: 'Post-restart resumed turn without parent hints' }],
          router_options: { session_id: linkedSubId },
        },
      });
      assert.strictEqual(resumedRes.statusCode, 200);
      assert.strictEqual(String(resumedRes.headers['x-ocr-session-id']), linkedSubId);
      const afterRestart = await list(fresh.app);
      const resumedRow = afterRestart.find((s) => s.id === linkedSubId);
      assert.ok(resumedRow, 'post-restart resumed subagent stays visible');
      assert.strictEqual(resumedRow.parentSessionId, mainSessionId, 'live row retains pre-restart trace parentSessionId');
      assert.strictEqual(resumedRow.agentRole, 'subagent', 'live row retains pre-restart trace agentRole');
      assert.strictEqual(resumedRow.agentId, 'explore', 'live row retains pre-restart trace agentId');
    } finally {
      await fresh.app.close();
    }

    // Survives gateway restart via persisted trace sessionTree.
    await app.close();
    app = createServer(loadConfig(), true).app;
    await app.ready();
    const afterRestart = await list(app);
    const restartedLinked = afterRestart.find((s) => s.id === linkedSubId);
    assert.strictEqual(restartedLinked?.parentSessionId, mainSessionId);
    assert.strictEqual(restartedLinked?.agentRole, 'subagent');
    const restartedOrphan = afterRestart.find((s) => s.id === orphanSubId);
    assert.strictEqual(restartedOrphan?.agentRole, 'subagent');
    assert.strictEqual(restartedOrphan?.agentId, 'generalPurpose');
  });
});
