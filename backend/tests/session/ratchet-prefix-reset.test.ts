import { describe, it, beforeEach } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { loadConfig } from '../../src/config/index.js';
import { getEnvPaths } from '../../src/config/env.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import type { LLMProvider } from '../../src/providers/base.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { getRouteEntryStore, promptHashOf } from '../../src/router/route-entries.js';
import { flushRoutingLedgerForTests } from '../../src/router/routing-ledger.js';
import { projectSessionEntity } from '../../src/session/session-row.js';
import { responseIR, processIR } from '../helpers/ir.js';
import type { ChatCompletionRequest, ChatCompletionMessage } from '../../src/types/openai.js';

const mkModel = (id: string, tier: 'lite' | 'plus' | 'pro' | 'ultra', isDefault = true): ModelRegistration => ({
  id,
  provider: 'p1',
  upstreamModel: id.split('/')[1]!,
  tier,
  isDefaultInTier: isDefault,
  autoTier: true,
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
});

function makeHarness() {
  const base = loadConfig();
  const config = {
    ...base,
    models: [],
    tiers: base.tiers ?? {},
    combos: [],
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const provider: LLMProvider = {
    name: 'p1',
    async createCompletion(req, model) {
      return responseIR(`reply from ${model.id}`, { id: `resp-${Date.now()}`, model: model.upstreamModel });
    },
  };
  registry.registerProvider('p1', provider);
  const plusModel = mkModel('p1/plus-m', 'plus');
  const proModel = mkModel('p1/pro-m', 'pro');
  const proRespModel: ModelRegistration = {
    ...mkModel('p1/pro-resp', 'pro', false),
    wire: 'openai-responses',
  };
  const ultraModel = mkModel('p1/ultra-m', 'ultra');
  registry.registerModel(plusModel, true);
  registry.registerModel(proModel, true);
  registry.registerModel(proRespModel);
  registry.registerModel(ultraModel, true);
  registry.reclassifyTiers({
    lite: [],
    plus: [{ pattern: 'p1/plus-m' }],
    pro: [{ pattern: 'p1/pro-m' }, { pattern: 'p1/pro-resp' }],
    ultra: [{ pattern: 'p1/ultra-m' }],
  });
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { orchestrator, registry };
}

const user = (content: string): ChatCompletionMessage => ({ role: 'user', content });
const assistant = (content: string): ChatCompletionMessage => ({ role: 'assistant', content });

describe('PipelineOrchestrator — prefix-based monotonic ratchet reset', () => {
  beforeEach(() => {
    fs.rmSync(path.join(getEnvPaths().dataDir, 'routing-ledger.jsonl'), { force: true });
    getRouteEntryStore().resetForTests();
  });

  it('escalates -> holds -> resets on compaction handover -> re-locks -> re-escalates, without polluting route-entries or SessionRow', async () => {
    const { orchestrator } = makeHarness();
    const sessionId = 'sess-e2e-compact-reset';
    const ctx = { headers: { 'x-session-id': sessionId, 'user-agent': 'claude-cli/2.1.325' } };

    // Stub judge behavior per turn
    let nextJudgeTier: 'lite' | 'plus' | 'pro' | 'ultra' = 'ultra';
    let judgeCallCount = 0;
    (orchestrator as unknown as {
      routeAutoDecision: (
        req: CanonicalRequest,
        dec: unknown,
        sid: string,
        ph: string | undefined,
        mt: unknown,
        context: { isPrimary: boolean; sessionTier?: string },
      ) => Promise<unknown>;
    }).routeAutoDecision = async (_req, _dec, _sid, _ph, _mt, context) => {
      judgeCallCount += 1;
      if (!context.isPrimary) {
        return {
          targetTier: context.sessionTier ?? 'plus',
          confidence: 1,
          reason: 'Continuation',
          reasonCode: 'session.continuation',
          decisionSource: 'session_pinned',
          needsSchemaValidation: false,
        };
      }
      return {
        targetTier: nextJudgeTier,
        confidence: 0.95,
        reason: `Judge chose ${nextJudgeTier}`,
        reasonCode: 'judge.system_one',
        decisionSource: 'judge_prior',
        needsSchemaValidation: false,
      };
    };

    // Turn 1: hard prompt -> ultra
    const t1 = await processIR(orchestrator, {
      model: 'auto',
      messages: [user('Design distributed transaction protocol')],
    } as ChatCompletionRequest, ctx);
    assert.equal(t1.tierUsed, 'ultra');
    assert.equal(t1.modelUsed, 'p1/ultra-m');

    // Verify SessionRow projection never leaks recentPrefixes
    const session = orchestrator.getSessionManager().getSession(sessionId)!;
    assert.ok((session.recentPrefixes?.length ?? 0) >= 1);
    const projected = projectSessionEntity(session) as Record<string, unknown>;
    assert.equal('recentPrefixes' in projected, false, 'SessionRow whitelist must not expose recentPrefixes');

    // Turn 2: simple follow-up -> ratchet keeps ultra
    nextJudgeTier = 'plus';
    const t2 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user('Design distributed transaction protocol'),
        assistant('reply from p1/ultra-m'),
        user('ok thanks'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(t2.tierUsed, 'ultra');
    assert.equal(t2.sessionRatchetApplied, true);

    // Compaction summarizer helper call (purpose: compaction) stays stateless and leaves ratchet intact
    const helperRes = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user('Design distributed transaction protocol'),
        assistant('reply from p1/ultra-m'),
        user('Respond with text only. Do not call any tools. Summarize the conversation.'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(helperRes.sessionRatchetApplied, false);
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'ultra');

    // Turn 3: post-compaction handover resume -> misses recent prefixes, resets back to plus
    nextJudgeTier = 'plus';
    const handoverText = 'This session is being continued from a previous conversation that ran out of context. Summary: built protocol.';
    const t3 = await processIR(orchestrator, {
      model: 'auto',
      messages: [user(handoverText)],
    } as ChatCompletionRequest, ctx);
    assert.equal(t3.tierUsed, 'plus');
    assert.equal(t3.modelUsed, 'p1/plus-m');
    assert.equal(t3.sessionRatchetApplied, false);

    const tracesAfterT3 = orchestrator.getTraceTracker().getTracesBySession(sessionId);
    const resetTrace = tracesAfterT3[tracesAfterT3.length - 1]!;
    assert.equal(resetTrace.routing.reasonCode, 'session.ratchet_reset');
    assert.deepEqual(resetTrace.routing.reasonParams, {
      from: 'ultra',
      to: 'plus',
      fromModel: 'p1/ultra-m',
      toModel: 'p1/plus-m',
    });

    // Compaction handover preamble must NOT pollute route-entries
    assert.equal(getRouteEntryStore().peek(promptHashOf(handoverText)), undefined);

    // Audit ledger contains ratchet_reset
    await flushRoutingLedgerForTests();
    const ledgerRaw = fs.readFileSync(path.join(getEnvPaths().dataDir, 'routing-ledger.jsonl'), 'utf8');
    const ledgerKinds = ledgerRaw.trim().split('\n').map((l) => JSON.parse(l).kind);
    assert.ok(ledgerKinds.includes('ratchet_reset'), `expected ratchet_reset in ${ledgerKinds.join(',')}`);

    // Turn 4: simple follow-up in new epoch -> locked at plus
    nextJudgeTier = 'lite';
    const t4 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user(handoverText),
        assistant('reply from p1/plus-m'),
        user('format this line'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(t4.tierUsed, 'plus');
    assert.equal(t4.sessionRatchetApplied, true);

    // Turn 5: complex task in new epoch -> can escalate cleanly to pro AND still
    // writes to route-entries (regression: messages[0] still holds the compaction
    // handover preamble, which must NOT keep route-entries disabled on later turns)
    nextJudgeTier = 'pro';
    const t5Prompt = 'Now prove linearizability of the recovery path';
    const t5 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user(handoverText),
        assistant('reply from p1/plus-m'),
        user('format this line'),
        assistant('reply from p1/plus-m'),
        user(t5Prompt),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(t5.tierUsed, 'pro');
    assert.equal(t5.modelUsed, 'p1/pro-m');
    assert.equal(
      getRouteEntryStore().peek(promptHashOf(t5Prompt))?.tier,
      'pro',
      'post-compaction non-handover turns must remain learnable in route-entries',
    );
    assert.ok(judgeCallCount >= 5);

    // Turn 6: directive-carrying turn (@ocr-tier-down) + @ocr-continue on same epoch
    // must NOT trigger false reset
    const t6 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user(handoverText),
        assistant('reply from p1/plus-m'),
        user('format this line'),
        assistant('reply from p1/plus-m'),
        user(t5Prompt),
        assistant('reply from p1/pro-m'),
        user('@ocr-tier-down quick check'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(t6.tierUsed, 'plus');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'pro');

    const t6Continue = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        user(handoverText),
        assistant('reply from p1/plus-m'),
        user('format this line'),
        assistant('reply from p1/plus-m'),
        user(t5Prompt),
        assistant('reply from p1/pro-m'),
        user('@ocr-continue'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(t6Continue.tierUsed, 'pro');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'pro');

    // Turn 7: Second compaction cycle resets pro -> plus again
    nextJudgeTier = 'plus';
    const handover2 = 'This session is being continued from a previous conversation. Summary cycle 2.';
    const t7 = await processIR(orchestrator, {
      model: 'auto',
      messages: [user(handover2)],
    } as ChatCompletionRequest, ctx);
    assert.equal(t7.tierUsed, 'plus');
    assert.equal(t7.modelUsed, 'p1/plus-m');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'plus');
    assert.equal(getRouteEntryStore().peek(promptHashOf(handover2)), undefined);
  });

  it('forces isPrimary=true on equal-length topic replacement so Judge re-evaluates instead of returning session.continuation', async () => {
    const { orchestrator } = makeHarness();
    const sessionId = 'sess-e2e-equal-length-reset';
    const ctx = { headers: { 'x-session-id': sessionId } };

    let nextJudgeTier: 'plus' | 'pro' = 'pro';
    const seenPrimaryFlags: boolean[] = [];
    (orchestrator as unknown as {
      routeAutoDecision: (
        req: CanonicalRequest,
        dec: unknown,
        sid: string,
        ph: string | undefined,
        mt: unknown,
        context: { isPrimary: boolean; sessionTier?: string },
      ) => Promise<unknown>;
    }).routeAutoDecision = async (_req, _dec, _sid, _ph, _mt, context) => {
      seenPrimaryFlags.push(context.isPrimary);
      if (!context.isPrimary) {
        return {
          targetTier: context.sessionTier ?? 'plus',
          confidence: 1,
          reason: 'Continuation',
          reasonCode: 'session.continuation',
          decisionSource: 'session_pinned',
          needsSchemaValidation: false,
        };
      }
      return {
        targetTier: nextJudgeTier,
        confidence: 0.95,
        reason: `Judge chose ${nextJudgeTier}`,
        reasonCode: 'judge.system_one',
        decisionSource: 'judge_prior',
        needsSchemaValidation: false,
      };
    };

    // Turn 1: [system, user] length 2 -> escalates to pro
    const r1 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        { role: 'system', content: 'Sys' },
        user('First hard task'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.equal(r1.tierUsed, 'pro');

    // Turn 2: client replaces topic on the SAME sessionId with equal length 2 ([system, user_new]).
    // Without shouldResetRatchet forcing isPrimary=true, classifyTurnBoundary(len=2, prev=2) sees
    // lastUserIndex (1) < prevMessageCount (2) and returns continuation!
    nextJudgeTier = 'plus';
    const r2 = await processIR(orchestrator, {
      model: 'auto',
      messages: [
        { role: 'system', content: 'Sys' },
        user('Completely unrelated new simple task'),
      ],
    } as ChatCompletionRequest, ctx);
    assert.deepEqual(seenPrimaryFlags, [true, true]);
    assert.equal(r2.tierUsed, 'plus');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)?.maxTier, 'plus');
  });

  it('never resets mid-tool-loop (trailing tool_result) and preserves Responses encrypted compaction origin pinning', async () => {
    const { orchestrator } = makeHarness();
    const sessionId = 'sess-e2e-exemptions';
    const ctx = { headers: { 'x-session-id': sessionId } };

    await processIR(orchestrator, {
      model: 'auto',
      messages: [user('Initial prompt')],
    } as ChatCompletionRequest, ctx);
    // Raise ceiling to pro
    const session = orchestrator.getSessionManager().getSession(sessionId)!;
    session.maxTier = 'pro';
    session.pinnedModel = 'p1/pro-m';

    // Trailing tool_result with a synthetic mismatched history: must NEVER reset mid-tool-loop
    const midLoopReq: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'Rewritten preamble' }] },
        { type: 'tool_call', id: 'tc_loop', callId: 'tc_loop', name: 'read_file', arguments: '{}' },
        { type: 'tool_result', callId: 'tc_loop', content: [{ type: 'text', text: 'file contents' }] },
      ] satisfies InputItem[],
    };
    const midLoopRes = await orchestrator.process(midLoopReq, ctx);
    assert.equal(midLoopRes.tierUsed, 'pro');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'pro');

    // Responses encrypted compaction origin pins back to original deployment even if input prefix changed
    const encryptedReq: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        { type: 'compaction', id: 'cmp_1', encrypted_content: 'SECRET_BLOB', payload: {} },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'Continue after encrypted compaction' }] },
      ],
      responsesCompactionOrigin: {
        model: 'p1/pro-resp',
        provider: 'p1',
        upstreamModel: 'pro-resp',
      },
    };
    const encryptedRes = await orchestrator.process(encryptedReq, { ...ctx, wire: 'openai-responses' });
    assert.equal(encryptedRes.modelUsed, 'p1/pro-resp');
    assert.equal(orchestrator.getSessionManager().getSession(sessionId)!.maxTier, 'pro');
  });
});
