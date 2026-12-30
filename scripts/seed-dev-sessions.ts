/**
 * Seed the DEV environment with realistic conversation data so the console
 * Sessions page (and its context breakdown dialog) can be verified end to end:
 *
 *   sess_seed_tree_ui (root: 4 user prompts + 1 compaction handover; the
 *                      console Turns column counts prompt starts, so it shows 5)
 *   ├── subagent "reviewer"      (2 turns)
 *   │     └── grandchild branch  (2 turns, depth-2 guide rails)
 *   └── subagent "test-runner"   (2 turns)
 *   sess_seed_api_docs (root, 3 turns)
 *   └── subagent "doc-writer"    (1 turn)
 *   sess_seed_quickfix  (root, 2 turns, no children)
 *   sess_seed_oneshot   (single turn — exercises the one-shot filter)
 *
 * Every request goes through the REAL pipeline in mock mode: a catalog model
 * id is registered for mock execution so the model/window columns resolve,
 * requests carry a real system prompt, tool definitions, tool-call/tool-result
 * history and reasoning, and compaction/compression counts come from the
 * gateway's own turn-boundary and compression code (compression is enabled in
 * this process only; the env config on disk is not modified).
 *
 * Usage:  bun --no-env-file scripts/seed-dev-sessions.ts
 * The dev gateway must NOT be running (SQLite write lock). Idempotent: a
 * previous seed run's rows are purged first, so counts always come out exact.
 */
import type { FastifyInstance } from 'fastify';
import { createServer } from '../backend/src/server.js';
import { loadConfig } from '../backend/src/config/index.js';
import { getEnvPaths } from '../backend/src/config/env.js';
import type { RouterConfig, ModelRegistration } from '../backend/src/config/types.js';
import { PROMPT_BYTES_PER_TOKEN } from '../backend/src/config/defaults.js';
import type { SessionRow } from '../backend/src/session/session-row.js';
import {
  COMPACTION_PREAMBLE,
  MAIN_SYSTEM,
  MAIN_TOOLS,
  REVIEWER_SYSTEM,
  REVIEWER_TOOLS,
  TEST_RUNNER_SYSTEM,
  TEST_RUNNER_TOOLS,
  NOTE_TAKER_SYSTEM,
  NOTE_TAKER_TOOLS,
  DOC_WRITER_SYSTEM,
  DOC_WRITER_TOOLS,
  buildTreeUiPrompts,
  buildTreeUiCompaction,
  buildTreeUiReviewPrompts,
  buildTreeUiTestPrompts,
  buildTreeUiNotePrompts,
  buildApiDocsPrompts,
  buildDocWriterPrompts,
  buildQuickfixPrompts,
  buildOneshotPrompts,
  type SeedFunctionTool,
  type SeedPrompt,
  type SeedCompaction,
} from './seed-dev-fixtures.js';

// One shared config: the seed sends many turns, far past any client key's
// inbound sliding window, so the key limits are stripped IN MEMORY only
// (loadConfig returns a fresh object; saveConfig is never called here).
const config = loadConfig();
for (const key of config.apiKeys || []) key.limits = [];

const authHeaders = (): Record<string, string> => {
  const keys = (config.apiKeys || []).filter(k => k.enabled !== false && k.key);
  return keys.length > 0 ? { authorization: `Bearer ${keys[0].key}` } : {};
};

interface ToolCallSpec {
  id: string;
  name: string;
  arguments: string;
}

interface ModelResponseSpec {
  content?: string;
  reasoning?: string;
  toolCalls?: ToolCallSpec[];
}

interface SeedChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  reasoning_content?: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

interface RequestBase {
  model: string;
  /** Client-named conversation id (x-session-id). */
  sessionId?: string;
  /** Subagent name (x-agent-id) — with `sessionId` = PARENT id, derives the branch. */
  agentId?: string;
  /** Explicit parent declaration (x-parent-session-id) — for a client-named branch. */
  parentSessionId?: string;
  tools: SeedFunctionTool[];
}

interface TurnSpec extends RequestBase {
  /** FULL message history so far (client style). */
  messages: SeedChatMessage[];
  response: ModelResponseSpec;
}

/** Pick a concrete model id from the active env config so the live console resolves its window. */
function pickSeedModel(cfg: RouterConfig): string {
  const override = process.env.OCR_SEED_MODEL?.trim();
  if (override) return override;
  for (const tier of ['plus', 'lite', 'pro', 'ultra'] as const) {
    const members = cfg.tiers?.[tier]?.members;
    if (!Array.isArray(members)) continue;
    for (const member of members) {
      const pattern = typeof member === 'object' && 'pattern' in member && typeof member.pattern === 'string'
        ? member.pattern
        : '';
      if (pattern && !/[*?]/.test(pattern)) return pattern;
    }
  }
  return 'mock-plus';
}

function seedModelRegistration(modelId: string): ModelRegistration {
  const slash = modelId.indexOf('/');
  return {
    id: modelId,
    provider: slash > 0 ? modelId.slice(0, slash) : 'mock',
    upstreamModel: modelId,
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    tier: 'plus',
    toolCall: true,
    structuredOutput: true,
    supportsPromptCaching: true,
    pricing: { input: 0.075, cacheRead: 0.015, output: 0.25 },
  };
}

/** Seed-only: enable gateway compression so the seeded traces carry real stage counts. */
function enableSeedCompression(cfg: RouterConfig): void {
  const current = cfg.compression;
  cfg.compression = {
    ...(current ?? {}),
    rtk: { ...(current?.rtk ?? {}), enabled: true },
    caveman: { ...(current?.caveman ?? {}), enabled: true, level: current?.caveman?.level ?? 'full' },
  };
}

let toolCallSeq = 0;

function nextToolCallId(): string {
  toolCallSeq += 1;
  return `call_${String(toolCallSeq).padStart(4, '0')}`;
}

function assistantMessageOf(response: ModelResponseSpec): SeedChatMessage {
  return {
    role: 'assistant',
    content: response.content ?? null,
    ...(response.reasoning ? { reasoning_content: response.reasoning } : {}),
    ...(response.toolCalls?.length
      ? {
        tool_calls: response.toolCalls.map(call => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      }
      : {}),
  };
}

/** One injected request through the real pipeline. Returns the resolved gateway session id. */
async function sendTurn(app: FastifyInstance, spec: TurnSpec): Promise<string> {
  const headers: Record<string, string> = { ...authHeaders() };
  if (spec.sessionId) headers['x-session-id'] = spec.sessionId;
  if (spec.agentId) headers['x-agent-id'] = spec.agentId;
  if (spec.parentSessionId) headers['x-parent-session-id'] = spec.parentSessionId;
  const payload: Record<string, unknown> = {
    model: spec.model,
    messages: spec.messages,
    ...(spec.tools.length > 0 ? { tools: spec.tools } : {}),
    __simulate_usage__: true,
  };
  if (spec.response.content !== undefined) payload.__simulate_content__ = spec.response.content;
  if (spec.response.reasoning !== undefined) payload.__simulate_reasoning__ = spec.response.reasoning;
  if (spec.response.toolCalls?.length) payload.__simulate_tool_calls__ = spec.response.toolCalls;
  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers,
    payload,
  });
  if (res.statusCode !== 200) {
    const tail = spec.messages.at(-1);
    const preview = typeof tail?.content === 'string' ? tail.content.slice(0, 60) : 'tool result';
    throw new Error(`turn failed (HTTP ${res.statusCode}) for "${preview}": ${res.body.slice(0, 300)}`);
  }
  return String(res.headers['x-ocr-session-id'] ?? spec.sessionId ?? '');
}

async function runPrompt(
  app: FastifyInstance,
  base: RequestBase & { system: string },
  history: SeedChatMessage[],
  prompt: Pick<SeedPrompt, 'toolRounds' | 'reply'>,
): Promise<string> {
  let id = base.sessionId ?? '';
  for (const round of prompt.toolRounds ?? []) {
    const call: ToolCallSpec = {
      id: nextToolCallId(),
      name: round.call.name,
      arguments: JSON.stringify(round.call.arguments),
    };
    const response: ModelResponseSpec = { content: round.say, reasoning: round.reasoning, toolCalls: [call] };
    id = await sendTurn(app, { ...base, messages: history, response });
    history.push(assistantMessageOf(response));
    history.push({ role: 'tool', tool_call_id: call.id, content: round.result });
  }
  const reply: ModelResponseSpec = { content: prompt.reply.content, reasoning: prompt.reply.reasoning };
  id = await sendTurn(app, { ...base, messages: history, response: reply });
  history.push(assistantMessageOf(reply));
  return id;
}

/**
 * Drive a multi-turn conversation the way a real client does: every request
 * re-sends the FULL history (system prompt + previous turns + tool calls and
 * results + the new user prompt). Tool rounds issue continuation requests
 * inside the same turn; the final reply closes it.
 */
async function converse(
  app: FastifyInstance,
  base: RequestBase & { system: string },
  prompts: SeedPrompt[],
): Promise<string> {
  const history: SeedChatMessage[] = [{ role: 'system', content: base.system }];
  let id = base.sessionId ?? '';
  for (const prompt of prompts) {
    history.push({ role: 'user', content: prompt.text });
    id = await runPrompt(app, base, history, prompt);
  }
  return id;
}

/**
 * A compaction hand-over replaces the accumulated history with a short summary
 * request (smaller message count than the previous turn -> the session manager
 * records a compaction_handover trace). Its tool loop then continues in the
 * resumed turn without minting a new turn.
 */
async function compactedContinuation(
  app: FastifyInstance,
  base: RequestBase & { system: string },
  compaction: SeedCompaction,
): Promise<string> {
  const history: SeedChatMessage[] = [
    { role: 'system', content: base.system },
    { role: 'user', content: `${COMPACTION_PREAMBLE}\n\n${compaction.summary}` },
    {
      role: 'assistant',
      content: 'Understood. I will check how the table view renders the guide rail at depth 2 and report what remains before closing out the task.',
      reasoning_content:
        'The compacted summary lists the files already changed and the one open item: the table view rail join at depth 2. I should acknowledge the handover, then re-check SessionCardList and the depth handling before answering.',
    },
    { role: 'user', content: 'Continue with the table-view rail check.' },
  ];
  return runPrompt(app, base, history, {
    toolRounds: compaction.toolRounds,
    reply: compaction.reply,
  });
}

async function seedSessions(app: FastifyInstance, model: string): Promise<void> {
  const mainBase: RequestBase & { system: string } = {
    model,
    system: MAIN_SYSTEM,
    tools: MAIN_TOOLS,
  };

  // ---- Root A: the session-tree UI refactor (the conversation the user is verifying)
  const rootA = 'sess_seed_tree_ui';
  await converse(app, { ...mainBase, sessionId: rootA }, buildTreeUiPrompts());

  // ---- Root A children: deterministic branches of the parent (x-agent-id)
  const childA1 = await converse(
    app,
    { model, system: REVIEWER_SYSTEM, tools: REVIEWER_TOOLS, sessionId: rootA, agentId: 'reviewer' },
    buildTreeUiReviewPrompts(),
  );

  await converse(
    app,
    { model, system: TEST_RUNNER_SYSTEM, tools: TEST_RUNNER_TOOLS, sessionId: rootA, agentId: 'test-runner' },
    buildTreeUiTestPrompts(),
  );

  // ---- Depth-2 grandchild: a client-named branch of the reviewer child
  await converse(
    app,
    {
      model,
      system: NOTE_TAKER_SYSTEM,
      tools: NOTE_TAKER_TOOLS,
      sessionId: 'sess_seed_tree_ui_note',
      parentSessionId: childA1,
      agentId: 'note-taker',
    },
    buildTreeUiNotePrompts(),
  );

  // ---- Root A compaction hand-over: resumes the same turn with a compacted summary
  await compactedContinuation(app, { ...mainBase, sessionId: rootA }, buildTreeUiCompaction());

  // ---- Root B: API docs work, one shallow child
  const rootB = 'sess_seed_api_docs';
  await converse(app, { ...mainBase, sessionId: rootB }, buildApiDocsPrompts());
  await converse(
    app,
    { model, system: DOC_WRITER_SYSTEM, tools: DOC_WRITER_TOOLS, sessionId: rootB, agentId: 'doc-writer' },
    buildDocWriterPrompts(),
  );

  // ---- Root C: a quick standalone fix, no children
  await converse(app, { ...mainBase, sessionId: 'sess_seed_quickfix' }, buildQuickfixPrompts());

  // ---- Root D: single-turn one-shot (exercises hideOneShot filtering)
  await converse(app, { ...mainBase, sessionId: 'sess_seed_oneshot' }, buildOneshotPrompts());
}

const SEED_ROOTS: Record<string, true> = {
  sess_seed_tree_ui: true,
  sess_seed_api_docs: true,
  sess_seed_quickfix: true,
  sess_seed_oneshot: true,
};

/**
 * Seed-owned rows only: root ids start with `sess_seed_` and their subagent
 * branches cascade from them. Never purge from a broad text search ("seed"
 * also matches unrelated sessions whose prompt mentions the word).
 */
async function seededRows(app: FastifyInstance): Promise<SessionRow[]> {
  const res = await app.inject({
    headers: authHeaders(),
    method: 'GET',
    url: '/api/admin/sessions?q=sess_seed_',
  });
  if (res.statusCode !== 200) {
    console.error(`[seed] verification list failed: HTTP ${res.statusCode} ${res.body.slice(0, 200)}`);
    return [];
  }
  const rows = (JSON.parse(res.body) as { data: SessionRow[] }).data;
  const byId = new Map(rows.map(r => [r.id, r]));
  const belongsToSeed = (row: SessionRow): boolean => {
    let current: SessionRow | undefined = row;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      if (SEED_ROOTS[current.id] || current.id.startsWith('sess_seed_')) return true;
      seen.add(current.id);
      current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined;
    }
    return false;
  };
  return rows.filter(belongsToSeed);
}

async function printTree(app: FastifyInstance): Promise<void> {
  const rows = await seededRows(app);
  const byId = new Map(rows.map(r => [r.id, r]));
  const roots = rows.filter(r => !r.parentSessionId || !byId.has(r.parentSessionId));
  const line = (r: SessionRow, depth: number): void => {
    const indent = '  '.repeat(depth);
    const branch = depth > 0 ? `└─ agent:${r.agentId ?? '?'} ` : '';
    console.log(
      `${indent}${branch}${r.id}  turns=${r.turnCount} tier=${r.maxTier}` +
      `${r.agentRole === 'subagent' ? ' [subagent]' : ''}`,
    );
    for (const child of rows.filter(c => c.parentSessionId === r.id)) line(child, depth + 1);
  };
  console.log(`\n[seed] ${rows.length} seeded rows visible via /api/admin/sessions?q=sess_seed_:`);
  for (const root of roots) line(root, 0);
}

interface ContextCheck {
  model: string;
  usedTokens: number | null;
  windowTokens: number | null;
  usedPercent: number | null;
  estimatedTokens: number;
  compactionCount: number;
  compressed: boolean;
  gatewayCompression: {
    compressedTurns: number;
    rtkTurns: number;
    headroomTurns: number;
    cavemanTurns: number;
  };
  categories: { key: string; bytes: number; tokens: number; items: number }[];
}

async function printContextSummary(app: FastifyInstance): Promise<void> {
  const rows = await seededRows(app);
  const mismatches: string[] = [];
  console.log('\n[seed] context breakdown check (last request per session):');
  for (const row of rows) {
    const res = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/api/admin/sessions/${encodeURIComponent(row.id)}/context`,
    });
    if (res.statusCode !== 200) {
      console.log(`  ${row.id}: HTTP ${res.statusCode} ${res.body.slice(0, 120)}`);
      mismatches.push(row.id);
      continue;
    }
    const data = JSON.parse(res.body) as ContextCheck;
    const sectionBytes = data.categories.reduce((sum, c) => sum + c.bytes, 0);
    const sectionSum = data.categories.reduce((sum, c) => sum + c.tokens, 0);
    const expectedEstimate = Math.round(sectionBytes / PROMPT_BYTES_PER_TOKEN);
    const expectedPercent =
      data.usedTokens !== null && data.windowTokens !== null
        ? Math.round((data.usedTokens / data.windowTokens) * 1000) / 10
        : null;
    const consistent =
      expectedEstimate === data.estimatedTokens &&
      expectedPercent === data.usedPercent &&
      (data.windowTokens === null || data.usedTokens === null ||
        data.freeTokens === Math.max(0, data.windowTokens - data.usedTokens));
    if (!consistent) mismatches.push(row.id);
    const sections = data.categories
      .filter(c => c.items > 0)
      .map(c => `${c.key}=${c.tokens}(${c.items})`)
      .join(' ');
    const pct = data.usedPercent === null ? 'n/a' : `${data.usedPercent}%`;
    console.log(
      `  ${row.id}: model=${data.model} used=${data.usedTokens ?? '?'}/${data.windowTokens ?? '?'} (${pct})` +
      ` est=${data.estimatedTokens} sections=${sectionSum} compactions=${data.compactionCount}` +
      ` compressed=${data.compressed} rounds=[rtk=${data.gatewayCompression.rtkTurns} caveman=${data.gatewayCompression.cavemanTurns}]` +
      ` consistent=${consistent ? 'yes' : 'NO'}` +
      ` :: ${sections}`,
    );
  }
  if (mismatches.length > 0) {
    throw new Error(`context breakdown self-check failed for: ${mismatches.join(', ')}`);
  }
  console.log('[seed] context breakdown self-check: all seeded sessions consistent');
}

/**
 * Wipe any previous seed run. The session entities and their turn counters
 * persist in the env's sessions.json snapshot keyed by the SAME session ids
 * this script re-sends, so a stale counter would misread this run's first
 * prompt as a continuation (off-by-one turn counts). The admin DELETE clears
 * entity, traces, chain nodes and counters in one cascade.
 */
async function purgePreviousSeed(app: FastifyInstance): Promise<void> {
  const rows = await seededRows(app);
  const byId = new Map(rows.map(r => [r.id, r]));
  const depthOf = (row: SessionRow): number => {
    let depth = 0;
    let current: SessionRow | undefined = row;
    while (current?.parentSessionId && byId.has(current.parentSessionId) && depth < rows.length) {
      depth++;
      current = byId.get(current.parentSessionId);
    }
    return depth;
  };
  // Delete leaves before their parents: the admin DELETE cascades a subagent
  // branch and demands a deletion-revision header only when descendants remain,
  // so bottom-up removal keeps the existing-row curls header-free.
  const ordered = [...rows].sort((a, b) => depthOf(b) - depthOf(a));
  for (const row of ordered) {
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
  const seedModel = pickSeedModel(config);
  enableSeedCompression(config);
  console.log(`[seed] env dir:        ${paths.dataDir}`);
  console.log(`[seed] trace store:    ${paths.tracesDir}`);
  console.log(`[seed] seed model:     ${seedModel} (mock execution, real catalog id)`);

  const bundle = createServer(config, true);
  const { app } = bundle;
  await app.ready();

  try {
    const registry = bundle.orchestrator.getRegistry();
    if (!registry.getModel(seedModel)) {
      registry.registerModel(seedModelRegistration(seedModel), true);
    }
    await purgePreviousSeed(app);
    await seedSessions(app, seedModel);
    // Snapshot writes flush asynchronously in the store's worker.
    await Bun.sleep(500);
    await printTree(app);
    await printContextSummary(app);
    console.log('\n[seed] done. Start `bun run dev` and open the console Sessions page.');
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('[seed] failed:', err);
  process.exit(1);
});
