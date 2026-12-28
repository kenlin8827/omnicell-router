import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import type { SessionRow } from '../../src/session/session-row.js';

/**
 * Summary mode on GET /api/admin/sessions (`summary=1`), the data source for
 * the sessions-page chronology rail.
 *
 * Contract under test:
 *   • the response carries `summaries` (not `data`) with EXACTLY the minimal
 *     projection the rail renders — no cost / token / model fields leak;
 *   • `total` matches the paged route's total for the same selectors, because
 *     summary mode reuses the full filter pipeline and skips only the slice;
 *   • the same selectors (`hideSubagents`, `q`, `activeAfter`) shape the summary
 *     set identically to the paged set (same ids, same order, same count);
 *   • summaries are sorted `lastActiveAt` desc, so index→page math is exact.
 */

const authHeaders = (): Record<string, string> => {
  const diskKeys = (loadConfig().apiKeys || []).filter(k => k.enabled !== false && k.key);
  return diskKeys.length > 0 ? { authorization: `Bearer ${diskKeys[0].key}` } : {};
};

interface SummaryRow {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  maxTier: unknown;
  internal: boolean;
  agentRole: string | null;
  parentSessionId: string | null;
  firstUserMessage: string | null;
  clientFamilies: { id: string; label: string }[];
}
interface SummaryBody {
  total: number;
  summaries: SummaryRow[];
}
interface PagedBody {
  total: number;
  data: SessionRow[];
}

const SUMMARY_KEYS = ['id', 'createdAt', 'lastActiveAt', 'maxTier', 'internal', 'agentRole', 'parentSessionId', 'firstUserMessage', 'clientFamilies'];

describe('sessions summary mode (chronology rail)', () => {
  const rootId = 'sess_summary_root';
  const standaloneId = 'sess_summary_standalone';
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

    await turn({ 'x-session-id': rootId, 'x-ocr-client': 'claude-code' }, 'Seed the chronology rail root turn.');
    await turn({ 'x-session-id': standaloneId }, 'Seed a standalone chronology session.');
    // A subagent child of the root so `hideSubagents` shapes the summary set.
    const childRes = await app.inject({
      headers: { ...authHeaders(), 'x-session-id': rootId, 'x-agent-id': 'reviewer' },
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'auto', messages: [{ role: 'user', content: 'Review the summary branch.' }] },
    });
    assert.strictEqual(childRes.statusCode, 200);
    childId = String(childRes.headers['x-ocr-session-id']);
    assert.notStrictEqual(childId, rootId);
  });

  after(async () => {
    await app.close();
  });

  const summary = async (qs = ''): Promise<SummaryBody> => {
    const res = await app.inject({ headers: authHeaders(), method: 'GET', url: `/api/admin/sessions?summary=1${qs}` });
    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.body) as SummaryBody;
    assert.ok(Array.isArray(body.summaries), 'summary mode returns a summaries array');
    return body;
  };
  const paged = async (qs = ''): Promise<PagedBody> => {
    const res = await app.inject({ headers: authHeaders(), method: 'GET', url: `/api/admin/sessions${qs}` });
    assert.strictEqual(res.statusCode, 200);
    return JSON.parse(res.body) as PagedBody;
  };

  it('projects exactly the minimal fields the rail renders', async () => {
    const body = await summary();
    assert.ok(body.summaries.length > 0, 'seeded sessions appear in the summary set');
    for (const s of body.summaries) {
      assert.deepStrictEqual(Object.keys(s).sort(), [...SUMMARY_KEYS].sort(), 'no cost/token/model fields leak into the summary');
      assert.equal(typeof s.id, 'string');
      assert.equal(typeof s.createdAt, 'number');
      assert.equal(typeof s.lastActiveAt, 'number');
    }
  });

  it('includes the client family without raw fingerprints', async () => {
    const row = (await summary()).summaries.find(s => s.id === rootId);
    assert.deepEqual(row?.clientFamilies, [{ id: 'claude-code', label: 'Claude Code' }]);
  });

  it('total matches the paged route for the same selectors', async () => {
    const sBody = await summary();
    const pBody = await paged();
    assert.equal(sBody.total, pBody.total);
  });

  it('applies hideSubagents identically to the paged set', async () => {
    const sBody = await summary('&hideSubagents=1');
    const pBody = await paged('?hideSubagents=1');
    assert.equal(sBody.total, pBody.total);
    const sIds = sBody.summaries.map(s => s.id);
    const pIds = pBody.data.map(s => s.id);
    // Same set and same order (both sorted lastActiveAt desc over the same `all`).
    assert.deepEqual(sIds, pIds, 'summary and paged sets match under hideSubagents');
    assert.ok(sIds.includes(rootId), 'root survives the subagent fold');
    assert.ok(!sIds.includes(childId), 'subagent child is folded out of the summary set');
  });

  it('sorts summaries lastActiveAt desc so index→page math is exact', async () => {
    const body = await summary('&hideSubagents=1');
    const times = body.summaries.map(s => s.lastActiveAt);
    const sorted = [...times].sort((a, b) => b - a);
    assert.deepEqual(times, sorted, 'summaries arrive in lastActiveAt-desc order');
  });

  it('applies a free-text q filter to the summary set', async () => {
    const sBody = await summary('&q=chronology');
    const pBody = await paged('?q=chronology');
    assert.equal(sBody.total, pBody.total);
    assert.ok(sBody.summaries.length > 0, 'the seeded message matches the q filter');
    assert.deepEqual(
      sBody.summaries.map(s => s.id),
      pBody.data.map(s => s.id),
    );
  });
});
