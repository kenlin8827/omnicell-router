import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { UpstreamEventContext, emitUpstreamRequestOnce } from '../../src/observability/upstream-events.js';
import { SessionManager } from '../../src/session/session-manager.js';
import type { LLMProvider } from '../../src/providers/base.js';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { processIR, responseIR } from '../helpers/ir.js';

/**
 * The conversation is resolved at admission. Request capture copies it and
 * cannot be the thing that creates it.
 */

const model: ModelRegistration = {
  id: 'p1/alpha',
  provider: 'p1',
  upstreamModel: 'alpha',
  tier: 'plus',
  isDefaultInTier: true,
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

function makeOrchestrator(capture: boolean) {
  const base = loadConfig();
  const config = {
    ...base,
    models: [],
    requestCapture: { ...base.requestCapture, enabled: capture },
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const seen: { sessionId?: string; ctx?: UpstreamEventContext }[] = [];
  const provider = {
    name: 'p1',
    async createCompletion(
      _req: unknown,
      served: ModelRegistration,
      ctx?: UpstreamEventContext,
      _credential?: unknown,
      sessionId?: string,
    ) {
      seen.push({ sessionId, ctx });
      return responseIR('ok', { id: 'ok', model: served.upstreamModel });
    },
  } as LLMProvider;
  registry.registerProvider('p1', provider);
  registry.registerModel(model, true);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { orchestrator, seen };
}

const turn = { model: 'p1/alpha', messages: [{ role: 'user' as const, content: 'hello' }] };

describe('admission owns the conversation', () => {
  it('delivers the caller session id when capture is off', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    await processIR(orchestrator, turn, { headers: { 'x-session-id': 'pg_abd354d1ea624eab' } });
    expect(seen[0]?.sessionId).toBe('pg_abd354d1ea624eab');
    expect(seen[0]?.ctx).toBeUndefined();
    expect(orchestrator.getCaptureRecorder().isEnabled()).toBe(false);
    expect(orchestrator.getSessionManager().getSession('pg_abd354d1ea624eab')).toBeDefined();
  });

  it('does not open a session when the addressed variant does not exist', async () => {
    const { orchestrator, seen } = makeOrchestrator(true);
    const id = 'pg_rejected';
    await expect(
      processIR(
        orchestrator,
        { model: 'p1/alpha#missing', messages: [{ role: 'user', content: 'hello' }] },
        { headers: { 'x-session-id': id } },
      ),
    ).rejects.toThrow(/not found/);
    expect(seen).toHaveLength(0);
    expect(orchestrator.getSessionManager().turnHighWaterOf(id)).toBe(0);
    expect(orchestrator.getSessionManager().getSession(id)).toBeUndefined();
  });

  it('delivers the same session id when capture is on, without putting it on the capture handle', async () => {
    const { orchestrator, seen } = makeOrchestrator(true);
    await processIR(orchestrator, turn, { headers: { 'x-session-id': 'pg_abd354d1ea624eab' } });
    expect(seen[0]?.sessionId).toBe('pg_abd354d1ea624eab');
    const ctx = seen[0]?.ctx;
    expect(ctx).toBeInstanceOf(UpstreamEventContext);
    expect(ctx && 'sessionId' in ctx).toBe(false);
  });

describe('helper calls and subagents', () => {
  const helper = {
    model: 'p1/alpha',
    messages: [
      { role: 'system' as const, content: 'Generate a concise sentence-case title for this conversation.' },
      { role: 'user' as const, content: 'fix the cache bug' },
    ],
  };

  // The Playground's auto-title call: same key and wire, deliberately no
  // `x-session-id`, so it must stay out of session state instead of minting a
  // second one-shot row beside the conversation it names.
  const playgroundTitle = {
    model: 'p1/alpha',
    messages: [
      {
        role: 'system' as const,
        content: 'You name chat conversations. Reply with ONLY a title for the conversation: '
          + 'one line, at most 8 words, in the conversation\'s own language.',
      },
      { role: 'user' as const, content: 'User: fix the cache bug\nAssistant: Done.' },
    ],
  };

  it('attaches a helper call to an existing session WITHOUT touching ratchet, turns or anchors', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    const sid = 'cc_helper-parent';
    await processIR(orchestrator, turn, { headers: { 'x-session-id': sid } });
    const manager = orchestrator.getSessionManager();
    const before = manager.getSession(sid);
    expect(before?.requestCount).toBe(1);
    expect(manager.turnHighWaterOf(sid)).toBe(1);

    await processIR(orchestrator, helper, {
      headers: {
        'x-session-id': sid,
        'user-agent': 'claude-cli/2.1.317',
      },
    });


    expect(seen[1]?.sessionId).toBe(sid);
    expect(manager.getSession(sid)?.requestCount).toBe(1, 'helper call is not a ratchet turn');
    expect(manager.turnHighWaterOf(sid)).toBe(1, 'helper call allocates no turn');
    expect(manager.getAllSessions()).toHaveLength(1);
  });

  it('mints a request-scoped helper id instead of a session when nothing can be attached', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    await processIR(orchestrator, helper, {
      headers: { 'user-agent': 'claude-cli/2.1.317' },
    });

    expect(seen[0]?.sessionId).toMatch(/^sess_util_/);
    expect(orchestrator.getSessionManager().getAllSessions()).toHaveLength(0);
  });

  // OMP stamps every helper call with a FRESH request-scoped ULID in
  // x-session-id: the template classifies it stateless, and the unknown claim
  // must never be adopted as a phantom session.
  const ompHelper = {
    model: 'p1/alpha',
    messages: [
      {
        role: 'system' as const,
        content: 'You explain one background shell command to a person glancing at a list of running jobs.',
      },
      { role: 'user' as const, content: '<job>\nWhy it was started: Running the full test suite\n</job>' },
    ],
  };

  it('never adopts an omp helper fresh x-session-id claim as a session', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    const freshClaim = '01a2c5c9-9159-741f-9f76-18332c3728dd';
    await processIR(orchestrator, ompHelper, {
      headers: { 'user-agent': 'omp/19.8.16', 'x-session-id': freshClaim },
    });
    expect(seen[0]?.sessionId).toMatch(/^sess_util_/);
    expect(seen[0]?.sessionId).not.toBe(freshClaim);
    expect(orchestrator.getSessionManager().getAllSessions()).toHaveLength(0);
    expect(orchestrator.getSessionManager().getSession(freshClaim)).toBeUndefined();
  });

  it('attaches an omp helper to an existing conversation named by the same header', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    const sid = '01a2c5c9-61ac-70e0-bdff-95bdbc9add14';
    await processIR(orchestrator, turn, { headers: { 'user-agent': 'omp/19.8.16', 'x-session-id': sid } });
    await processIR(orchestrator, ompHelper, { headers: { 'user-agent': 'omp/19.8.16', 'x-session-id': sid } });
    expect(seen[0]?.sessionId).toBe(sid);
    expect(seen[1]?.sessionId).toBe(sid);
    expect(orchestrator.getSessionManager().getAllSessions()).toHaveLength(1);
    expect(orchestrator.getSessionManager().getSession(sid)?.requestCount).toBe(1);
  });

  it('keeps the playground title call stateless when it claims its purpose', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    await processIR(orchestrator, playgroundTitle, {
      headers: {
        'x-ocr-client': 'OmniCellRouter-Playground/0.9.0',
        'x-ocr-purpose': 'title',
      },
    });

    expect(seen[0]?.sessionId).toMatch(/^sess_util_/);
    expect(orchestrator.getSessionManager().getAllSessions()).toHaveLength(0);
  });

  it('keeps the playground title call stateless without the claim (template fallback)', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    await processIR(orchestrator, playgroundTitle, {
      headers: { 'x-ocr-client': 'OmniCellRouter-Playground/0.9.0' },
    });

    expect(seen[0]?.sessionId).toMatch(/^sess_util_/);
    expect(orchestrator.getSessionManager().getAllSessions()).toHaveLength(0);
  });

  it('gives a subagent its own session and links the parent placeholder', async () => {
    const { orchestrator, seen } = makeOrchestrator(false);
    await processIR(orchestrator, turn, {
      headers: {
        'x-session-id': 'cc_parent-tree',
        'x-agent-id': 'reviewer-1',
      },
    });
    const manager = orchestrator.getSessionManager();
    const childId = seen[0]?.sessionId;
    expect(childId).toMatch(/^sess_[0-9a-f]{16}$/);
    expect(childId).not.toBe('cc_parent-tree');
    const child = manager.getSession(childId!);
    expect(child?.agentRole).toBe('subagent');
    expect(child?.parentSessionId).toBe('cc_parent-tree');
    expect(manager.getSession('cc_parent-tree')?.placeholder).toBe(true);
  });
});
});

describe('capture writes only a real handle', () => {
  it('copies the sealed id and ignores a plain object', () => {
    const events: { sessionId?: string }[] = [];
    const recorder = { isEnabled: () => true, recordEvent: (event: { sessionId?: string }) => { events.push(event); } };
    const ctx = new UpstreamEventContext({
      recorder: recorder as never,
      sessionId: 'pg_abd354d1ea624eab',
      requestId: 'req_1',
      model: 'p1/alpha',
    });
    const wire = { url: 'http://127.0.0.1/v1', method: 'POST', requestHeaders: {}, requestBody: '{}' };
    emitUpstreamRequestOnce(ctx, wire);
    expect(events[0]?.sessionId).toBe('pg_abd354d1ea624eab');
    expect(emitUpstreamRequestOnce({ recorder, requestId: 'req_1', model: 'p1/alpha', sessionId: 'stolen' } as never, wire)).toBeUndefined();
    expect(events).toHaveLength(1);
  });

  it('reads an explicit session header and does not invent one', () => {
    expect(SessionManager.explicitSessionId({ 'x-session-id': 'pg_abd354d1ea624eab' })).toBe('pg_abd354d1ea624eab');
    expect(SessionManager.explicitSessionId({ 'x-session-id': '   ' })).toBeUndefined();
    expect(SessionManager.explicitSessionId(undefined)).toBeUndefined();

    // pi sends its conversation id under the affinity spellings; a blank
    // earlier name must fall through, not mask them.
    expect(SessionManager.explicitSessionId({ 'x-session-affinity': 'pi-conv-1' })).toBe('pi-conv-1');
    expect(SessionManager.explicitSessionId({ session_id: 'pi-conv-2' })).toBe('pi-conv-2');
    expect(SessionManager.explicitSessionId({ 'x-session-id': '  ', session_id: 'pi-conv-3' })).toBe('pi-conv-3');

    // Per-request ids never name a conversation: pi's Codex websocket transport
    // stamps session-id with the request id, so that pairing is ignored.
    expect(SessionManager.explicitSessionId({ 'session-id': 'req-9', 'x-client-request-id': 'req-9' })).toBeUndefined();
    // A session-id that is NOT the request id stays a conversation header.
    expect(SessionManager.explicitSessionId({ 'session-id': 'conv-9', 'x-client-request-id': 'req-9' })).toBe('conv-9');
    // x-client-request-id alone is never a session key.
    expect(SessionManager.explicitSessionId({ 'x-client-request-id': 'req-9' })).toBeUndefined();
  });
});
