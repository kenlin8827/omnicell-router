import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getEnvPaths } from '../../src/config/env.js';
import { sha256Hex } from '../../src/native-chain/scope.js';
import { snapshotOwnerHash } from '../../src/session/archive-ownership.js';
import { __resetResponsesSurfaceForTests } from '../../src/surfaces/responses.js';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import type { SessionRow } from '../../src/session/session-row.js';

/**
 * Deleting a session cascades its whole subagent branch (ADR-0002): a child
 * session is a branch of its parent conversation, so leaving it behind turns
 * it into an orphan root row in the console forest. The cascade walks live
 * entities AND trace `sessionTree` facts, so it still collapses a branch after
 * a gateway restart, and it never walks upward (deleting a branch leaves its
 * parent intact).
 */

const TEST_KEY = 'sk-ocr-subagent-delete-cascade';
const AUTH = { authorization: `Bearer ${TEST_KEY}` };

interface TraceListBody {
  total: number;
}

describe('subagent branch delete cascade', () => {
  let app: FastifyInstance;

  const withAuthConfig = () => {
    const config = loadConfig();
    config.host = '127.0.0.1';
    config.webAuth = { enabled: false };
    config.apiKeys = [
      {
        id: 'key-subagent-delete-cascade',
        name: 'subagent delete cascade fixture',
        key: TEST_KEY,
        role: 'user',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ];
    config.apiKeys.push({ ...config.apiKeys[0]!, id: 'second-key', key: TEST_KEY + '-second' });
    return config;
  };

  const turn = async (target: FastifyInstance, payload: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const res = await target.inject({
      headers: { ...AUTH, ...headers },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'delete cascade fixture turn' }],
        ...payload,
      },
    });
    assert.strictEqual(res.statusCode, 200);
    return String(res.headers['x-ocr-session-id']);
  };

  const createRoot = (target: FastifyInstance, id: string, turns = 1) =>
    (async () => {
      for (let i = 0; i < turns; i++) {
        const sent = await turn(target, {}, { 'x-session-id': id });
        assert.strictEqual(sent, id);
      }
    })();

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

  const list = async (target: FastifyInstance): Promise<SessionRow[]> => {
    const res = await target.inject({ headers: AUTH, method: 'GET', url: '/api/admin/sessions' });
    assert.strictEqual(res.statusCode, 200);
    return (JSON.parse(res.body) as { data: SessionRow[] }).data;
  };

  const traceTotal = async (target: FastifyInstance, id: string): Promise<number> => {
    const res = await target.inject({ headers: AUTH, method: 'GET', url: `/api/admin/sessions/${id}/traces` });
    assert.strictEqual(res.statusCode, 200);
    return (JSON.parse(res.body) as TraceListBody).total;
  };

  const plan = async (target: FastifyInstance, id: string) =>
    (await target.inject({ headers: AUTH, method: 'GET', url: '/api/admin/sessions/' + id + '/deletion-plan' })).json();

  const remove = async (target: FastifyInstance, id: string, revision?: string) =>
    target.inject({ headers: { ...AUTH, 'x-ocr-deletion-revision': revision ?? (await plan(target, id)).revision },
      method: 'DELETE', url: '/api/admin/sessions/' + id });

  before(async () => {
    app = createServer(withAuthConfig(), true).app;
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it('refuses deletion when the Responses recovery index could not be read', async () => {
    const id = 'recovery-index-unavailable';
    await createRoot(app, id);
    const directory = path.join(getEnvPaths().dataDir, 'unreadable-log-fixture');
    fs.mkdirSync(directory, { recursive: true });
    __resetResponsesSurfaceForTests(directory);
    try {
      for (const sessionId of [id, 'cold-only']) {
        assert.equal((await plan(app, sessionId)).conflict, true);
        assert.equal((await remove(app, sessionId)).statusCode, 409);
      }
      assert.equal(await traceTotal(app, id), 1);
    } finally {
      __resetResponsesSurfaceForTests();
    }
  });

  it('reconciles cold snapshot and native owners before deleting either archive', async () => {
    const { app: coldApp, orchestrator } = createServer(withAuthConfig(), true);
    try {
      await coldApp.ready();
      for (const [id, snapshotKey, nativeKey, conflict] of [
        ['matching-cold-owners', 'second-key', 'second-key', false],
        ['different-cold-owners', 'second-key', 'another-key', true],
        ['unknown-cold-owners', 'removed-key', 'another-key', true],
      ] as const) {
        const transcript = orchestrator.getSnapshotStore().transcriptFile(id);
        fs.mkdirSync(path.dirname(transcript), { recursive: true });
        fs.writeFileSync(transcript, JSON.stringify({ kind: 'turn', sessionId: id, ownerHash: snapshotOwnerHash(snapshotKey) }) + '\n');
        const chain = path.join(getEnvPaths().dataDir, 'native-chain', sha256Hex('principal:' + nativeKey), sha256Hex('session:' + id));
        fs.mkdirSync(chain, { recursive: true });
        assert.equal((await plan(coldApp, id)).conflict, conflict);
        assert.equal((await remove(coldApp, id)).statusCode, conflict ? 409 : 200);
        assert.equal(fs.existsSync(chain), conflict);
        assert.equal(fs.existsSync(transcript), conflict);
      }
    } finally {
      await coldApp.close();
    }
  });

  it('rejects stale plans and shared child ids before deleting anything', async () => {
    const root = 'shared-test-root';
    const child = 'duplicated-child';
    await createRoot(app, root);
    const original = await plan(app, root);
    await createChild(app, child, root, 'reviewer');
    assert.equal((await remove(app, root, original.revision)).statusCode, 409);
    await turn(app, {}, { authorization: AUTH.authorization + '-second', 'x-session-id': child });
    assert.equal((await remove(app, root)).statusCode, 409);
    assert.equal((await remove(app, child)).statusCode, 409);
    assert.equal(await traceTotal(app, root), 1);
    assert.equal(await traceTotal(app, child), 2);
    const rows = (await app.inject({ headers: AUTH, method: 'GET', url: '/api/admin/sessions?q=' + root })).json().data;
    assert.ok(!rows.some((r: SessionRow) => r.id === child));
  });

  it('deletes the whole branch (child + grandchild) and leaves unrelated sessions alone', async () => {
    const parentId = 'sess_cascade_branch_root';
    const childId = 'sess_cascade_branch_child';
    const grandchildId = 'sess_cascade_branch_grandchild';
    const otherId = 'sess_cascade_branch_other';
    await createRoot(app, parentId);
    await createChild(app, childId, parentId, 'reviewer-1');
    await createChild(app, grandchildId, childId, 'worker-1');
    await createRoot(app, otherId, 2);

    const del = await remove(app, parentId);
    assert.strictEqual(del.statusCode, 200);
    const body = del.json() as { status: string; message: string; cascadedSessions: number };
    assert.strictEqual(body.status, 'ok');
    assert.match(body.message, /successfully cleared/);
    assert.strictEqual(body.cascadedSessions, 2, 'child and grandchild cascade together');

    const ids = (await list(app)).map((s) => s.id);
    assert.ok(!ids.includes(parentId), 'parent gone');
    assert.ok(!ids.includes(childId), 'child gone');
    assert.ok(!ids.includes(grandchildId), 'grandchild gone');
    assert.ok(ids.includes(otherId), 'unrelated root survives');

    for (const gone of [parentId, childId, grandchildId]) {
      assert.strictEqual(await traceTotal(app, gone), 0, `${gone} traces gone`);
    }
    assert.ok((await traceTotal(app, otherId)) > 0, 'unrelated root keeps its traces');

    const again = await remove(app, parentId);
    assert.strictEqual(again.statusCode, 404, 'second delete is still 404');
  });

  it('deleting a branch session removes only its own subtree and keeps the parent', async () => {
    const parentId = 'sess_cascade_mid_root';
    const childId = 'sess_cascade_mid_child';
    const grandchildId = 'sess_cascade_mid_grandchild';
    await createRoot(app, parentId, 2);
    await createChild(app, childId, parentId, 'reviewer-2');
    await createChild(app, grandchildId, childId, 'worker-2');

    const del = await remove(app, childId);
    assert.strictEqual(del.statusCode, 200);
    assert.strictEqual((del.json() as { cascadedSessions: number }).cascadedSessions, 1);

    const ids = (await list(app)).map((s) => s.id);
    assert.ok(ids.includes(parentId), 'parent survives a branch delete');
    assert.ok(!ids.includes(childId), 'branch child gone');
    assert.ok(!ids.includes(grandchildId), 'branch grandchild gone');
    assert.ok((await traceTotal(app, parentId)) > 0, 'parent keeps its traces');
  });

  it('collapses a branch after a gateway restart (trace-reconstructed rows)', async () => {
    const parentId = 'sess_cascade_restart_root';
    const childId = 'sess_cascade_restart_child';
    await createRoot(app, parentId);
    await createChild(app, childId, parentId, 'reviewer-3');

    await app.close();
    app = createServer(withAuthConfig(), true).app;
    await app.ready();

    const del = await remove(app, parentId);
    assert.strictEqual(del.statusCode, 200);
    assert.strictEqual((del.json() as { cascadedSessions: number }).cascadedSessions, 1);

    const ids = (await list(app)).map((s) => s.id);
    assert.ok(!ids.includes(parentId), 'reconstructed parent gone');
    assert.ok(!ids.includes(childId), 'reconstructed child gone');
    assert.strictEqual(await traceTotal(app, childId), 0, 'reconstructed child traces gone');
  });
});
