/**
 * Seed the DEV environment with mock conversation data so the console
 * Sessions page can be verified with a realistic session tree:
 *
 *   sess_seed_tree_ui (root, 4 turns)
 *   ├── subagent "reviewer"      (2 turns)
 *   │     └── grandchild branch  (2 turns, depth-2 guide rails)
 *   └── subagent "test-runner"   (2 turns)
 *   sess_seed_api_docs (root, 3 turns)
 *   └── subagent "doc-writer"    (1 turn)
 *   sess_seed_quickfix  (root, 2 turns, no children)
 *   sess_seed_oneshot   (single turn — exercises the one-shot filter)
 *
 * It boots the gateway in MOCK mode (no network, no real provider calls) and
 * injects `/v1/chat/completions` requests with the session/agent headers the
 * wire contract defines, so the traces and session entities land through the
 * REAL pipeline into the active env (`~/.omnicell-router/envs/<OCR_ENV>`) —
 * exactly the data `bun run dev` replays at boot.
 *
 * Usage:  bun --no-env-file scripts/seed-dev-sessions.ts
 * The dev gateway must NOT be running (SQLite write lock). Idempotent: a
 * previous seed run's rows are purged first, so counts always come out exact.
 */
import type { FastifyInstance } from 'fastify';
import { createServer } from '../backend/src/server.js';
import { loadConfig } from '../backend/src/config/index.js';
import { getEnvPaths } from '../backend/src/config/env.js';
import type { SessionRow } from '../backend/src/session/session-row.js';

// One shared config: the seed sends ~15 quick turns, far past any client
// key's inbound sliding window, so the key limits are stripped IN MEMORY
// only (loadConfig returns a fresh object; saveConfig is never called here).
const config = loadConfig();
for (const key of config.apiKeys || []) key.limits = [];

const authHeaders = (): Record<string, string> => {
  const keys = (config.apiKeys || []).filter(k => k.enabled !== false && k.key);
  return keys.length > 0 ? { authorization: `Bearer ${keys[0].key}` } : {};
};

interface TurnSpec {
  /** Client-named conversation id (x-session-id). */
  sessionId?: string;
  /** Subagent name (x-agent-id) — with `sessionId` = PARENT id, derives the branch. */
  agentId?: string;
  /** Explicit parent declaration (x-parent-session-id) — for a client-named branch. */
  parentSessionId?: string;
  /** FULL message history so far (client style): the last item is the new user prompt. */
  messages: { role: 'user' | 'assistant'; content: string }[];
}

/** One injected turn through the real pipeline. Returns the resolved gateway session id. */
async function sendTurn(app: FastifyInstance, spec: TurnSpec): Promise<string> {
  const headers: Record<string, string> = { ...authHeaders() };
  if (spec.sessionId) headers['x-session-id'] = spec.sessionId;
  if (spec.agentId) headers['x-agent-id'] = spec.agentId;
  if (spec.parentSessionId) headers['x-parent-session-id'] = spec.parentSessionId;
  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers,
    payload: { model: 'auto', messages: spec.messages },
  });
  if (res.statusCode !== 200) {
    throw new Error(`turn failed (HTTP ${res.statusCode}) for "${spec.messages.at(-1)?.content.slice(0, 60)}": ${res.body.slice(0, 300)}`);
  }
  return String(res.headers['x-ocr-session-id'] ?? spec.sessionId ?? '');
}

/**
 * Drive a multi-turn conversation the way a real client does: every request
 * re-sends the FULL history (previous user turns + assistant replies + the new
 * user prompt). A single-message POST would read as a continuation of the
 * previous turn (`lastUserIndex < prevMessageCount` in classifyTurnBoundary)
 * and the session would show one turn no matter how many prompts were sent.
 */
async function converse(
  app: FastifyInstance,
  spec: Omit<TurnSpec, 'messages'>,
  prompts: string[]
): Promise<string> {
  const history: { role: 'user' | 'assistant'; content: string }[] = [];
  let id = spec.sessionId ?? '';
  for (const prompt of prompts) {
    history.push({ role: 'user', content: prompt });
    id = await sendTurn(app, { ...spec, messages: history });
    history.push({ role: 'assistant', content: `This is a standard mock response from mock-plus.` });
  }
  return id;
}

async function seedSessions(app: FastifyInstance): Promise<void> {
  // ---- Root A: the session-tree UI refactor (the conversation the user is verifying)
  const rootA = 'sess_seed_tree_ui';
  await converse(app, { sessionId: rootA }, [
    'Subagent sessions should render inside the parent session card on the Sessions page — look at how the card list folds rows.',
    'The table view has the same problem — children sit at the same indent level as roots.',
    'Add 20px indent steps per depth level plus accent guide rails that join sibling rows.',
    'Build passed — summarize what changed in SessionsPage.tsx for the review notes.',
  ]);

  // ---- Root A children: deterministic branches of the parent (x-agent-id)
  const childA1 = await converse(app, { sessionId: rootA, agentId: 'reviewer' }, [
    'Review the tree indent implementation in SessionsPage.tsx — check the guide-rail stripe positioning.',
    'Follow-up: confirm the rail bleeds past the cell padding so adjacent rows join.',
  ]);

  await converse(app, { sessionId: rootA, agentId: 'test-runner' }, [
    'Run the frontend build and report the output size for the tree change.',
    'Re-run after the rail fix and compare.',
  ]);

  // ---- Depth-2 grandchild: a client-named branch of the reviewer child
  await converse(app, { sessionId: 'sess_seed_tree_ui_note', parentSessionId: childA1, agentId: 'note-taker' }, [
    'Write the review verdict into the session notes: rails verified at depth 2.',
    'Append the table-view screenshot reference.',
  ]);

  // ---- Root B: API docs work, one shallow child
  const rootB = 'sess_seed_api_docs';
  await converse(app, { sessionId: rootB }, [
    'Draft the ADR for client-abort-cancels-the-upstream-dial.',
    'Mirror the ADR into docs/adr/zh-CN/ with the same section numbering.',
    'Update both ADR README indexes with the new entry.',
  ]);
  await converse(app, { sessionId: rootB, agentId: 'doc-writer' }, [
    'Polish the ADR abstract: one sentence, no hedging.',
  ]);

  // ---- Root C: a quick standalone fix, no children
  await converse(app, { sessionId: 'sess_seed_quickfix' }, [
    'The env selector shows a stale env name after switching — where does the pointer file get read?',
    'Patch env.ts to invalidate the cached paths when the pointer file changes.',
  ]);

  // ---- Root D: single-turn one-shot (exercises hideOneShot filtering)
  await converse(app, { sessionId: 'sess_seed_oneshot' }, [
    'What is the DEFAULT_DEV_PORT in this repo?',
  ]);
}

async function printTree(app: FastifyInstance): Promise<void> {
  const res = await app.inject({
    headers: authHeaders(),
    method: 'GET',
    url: '/api/admin/sessions?q=seed',
  });
  if (res.statusCode !== 200) {
    console.error(`[seed] verification list failed: HTTP ${res.statusCode} ${res.body.slice(0, 200)}`);
    return;
  }
  const rows = (JSON.parse(res.body) as { data: SessionRow[] }).data;
  const byId = new Map(rows.map(r => [r.id, r]));
  const roots = rows.filter(r => !r.parentSessionId || !byId.has(r.parentSessionId));
  const line = (r: SessionRow, depth: number): void => {
    const indent = '  '.repeat(depth);
    const branch = depth > 0 ? `└─ agent:${r.agentId ?? '?'} ` : '';
    console.log(
      `${indent}${branch}${r.id}  turns=${r.turnCount} tier=${r.maxTier}` +
      `${r.agentRole === 'subagent' ? ' [subagent]' : ''}`
    );
    for (const child of rows.filter(c => c.parentSessionId === r.id)) line(child, depth + 1);
  };
  console.log(`\n[seed] ${rows.length} seeded rows visible via /api/admin/sessions?q=seed:`);
  for (const root of roots) line(root, 0);
}

/**
 * Wipe any previous seed run. The session entities and their turn counters
 * persist in the env's sessions.json snapshot keyed by the SAME session ids
 * this script re-sends, so a stale counter would misread this run's first
 * prompt as a continuation (off-by-one turn counts). The admin DELETE clears
 * entity, traces, chain nodes and counters in one cascade.
 */
async function purgePreviousSeed(app: FastifyInstance): Promise<void> {
  const res = await app.inject({
    headers: authHeaders(),
    method: 'GET',
    url: '/api/admin/sessions?q=seed',
  });
  if (res.statusCode !== 200) return;
  const rows = (JSON.parse(res.body) as { data: SessionRow[] }).data;
  for (const row of rows) {
    const del = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/api/admin/sessions/${encodeURIComponent(row.id)}`,
    });
    if (del.statusCode !== 200) {
      console.warn(`[seed] purge of ${row.id} returned HTTP ${del.statusCode}`);
    }
  }
  if (rows.length) console.log(`[seed] purged ${rows.length} row(s) from a previous run`);
}

async function main(): Promise<void> {
  const paths = getEnvPaths();
  console.log(`[seed] env dir:        ${paths.dataDir}`);
  console.log(`[seed] trace store:    ${paths.tracesDir}`);

  const bundle = createServer(config, true);
  const { app } = bundle;
  await app.ready();

  try {
    await purgePreviousSeed(app);
    await seedSessions(app);
    await printTree(app);
    console.log('\n[seed] done. Start `bun run dev` and open the console Sessions page.');
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('[seed] failed:', err);
  process.exit(1);
});
